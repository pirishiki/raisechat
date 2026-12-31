import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readMessageDraft, resetMessageDraftMemory, writeMessageDraft, type DraftPlace } from './lib/messageDrafts.ts'
import { OUTBOX_EVENT } from './messages/outbox.ts'
import { lastSocket } from './test/fakeWebSocket.ts'
import { breakStorage, fillStorage } from './test/fullStorage.ts'
import { browserPush, currentLocation, json, renderApp, returnToTab } from './test/helpers.tsx'
import { interruptInput } from './test/interrupt.ts'
import { composer, makeWorld as makeMentionWorld, openConversation, suggestList, suggestTexts } from './test/mentionWorld.tsx'
import { jiro, makeThreadWorld, rep, threadColumn, tmk, type ThreadWorld } from './test/threadWorld.tsx'

// 会話の入力欄・返信の欄に入れた文が、返事と重なっても消えないこと（L-128・L-210）。場面の一覧は docs/matrix-keep-input.md。
// 「返事が重なる」は test/interrupt.ts のまね：欄の合図を React が受け取る前に、React が持っている文を欄に書き戻し（描き直しと同じ）、
// 同じ時に本物の返事も頼む。テストの名前の終わりは、一覧のマスの名前。

beforeEach(() => {
  window.sessionStorage.clear()
  window.localStorage.clear()
})

const PATH = '/w/3/c/7'
const THREAD: DraftPlace = { conversationId: 7, parentId: 2 }
const POST = 'POST /api/workspaces/3/conversations/7/messages'

type Col = 'main' | 'thread'

function world(): ThreadWorld {
  return makeThreadWorld({ messages: [tmk(1, { body: '一つ目' }), tmk(2, { body: '親の文' }), rep(1001, 2, { seq: 1, body: '前の返信', change_seq: 0 })] })
}

const settle = (ms = 80) => act(async () => void (await new Promise((r) => setTimeout(r, ms))))

async function boxOf(col: Col = 'main'): Promise<HTMLTextAreaElement> {
  if (col === 'main') {
    return (await screen.findByRole('textbox', { name: 'メッセージ' })) as HTMLTextAreaElement
  }
  await screen.findByRole('textbox', { name: '返信' })
  return within(threadColumn()).getByRole('textbox', { name: '返信' }) as HTMLTextAreaElement
}

async function open(col: Col = 'main'): Promise<HTMLTextAreaElement> {
  renderApp(col === 'main' ? PATH : `${PATH}?thread=2`)
  const box = await boxOf(col)
  await settle(30)
  return box
}

// React が持っている欄の文（最後に描いた値）。
function reactValue(el: Element): unknown {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!
  return (el as unknown as Record<string, { value?: unknown }>)[key].value
}
const draft = (place: DraftPlace = 7) => readMessageDraft(1, place).body

// 欄・React・書きかけの 3 つが同じ文。
function expectAll(box: HTMLTextAreaElement, text: string, place: DraftPlace = 7) {
  expect(box.isConnected).toBe(true)
  expect(box.value).toBe(text)
  expect(reactValue(box)).toBe(text)
  expect(draft(place)).toBe(text)
}

// キーなしの挿入（予測変換・音声・絵文字パネルと同じ形：欄の文が変わって input だけが出る）。
const put = (el: Element, value: string, init: InputEventInit = {}) => fireEvent.input(el, { target: { value }, ...init })

// 返事の割りこみ：描き直し＋窓に戻った読み直し。
const answering = (times = 1) => interruptInput(() => window.dispatchEvent(new Event('focus')), times)

describe('入力欄：返事と重なる', () => {
  it('返事の割りこみと同時に入れた文は、欄・React・書きかけに残る /W1/K1', async () => {
    world()
    const box = await open()
    const cut = answering()
    put(box, '次の文')
    await settle()
    expect(cut.count()).toBe(1)
    expectAll(box, '次の文')
  })

  it('画面を開いて欄が出た直後に入れた文も残る /N14', async () => {
    world()
    renderApp(PATH)
    const box = await boxOf()
    const cut = answering()
    put(box, '早打ち')
    await settle()
    expect(cut.count()).toBe(1)
    expectAll(box, '早打ち')
  })

  it('返事の割りこみが 2 つ続いても残る /W7/K1', async () => {
    world()
    const box = await open()
    answering(2)
    put(box, '次の文')
    await settle()
    expectAll(box, '次の文')
  })

  it('線の知らせ（ほかの人の発言）を流しながら入れても残る /W4/K1', async () => {
    const w = world()
    const box = await open()
    act(() => lastSocket().serverOpen())
    let n = 2
    interruptInput(() => {
      w.msgs.push(tmk(++n, { body: `知らせ${n}`, change_seq: ++w.lastChange }))
      lastSocket().serverSend({ type: 'message', workspace_id: 3, conversation_id: 7, seq: n })
    })
    for (const text of ['あ', 'あい', 'あいう']) {
      put(box, text)
      await settle(40)
      expectAll(box, text)
    }
  })

  it('打った文が残ったまま、別の画面へ移って戻ると、書きかけから出る /W8/K1', async () => {
    world()
    const box = await open()
    answering()
    put(box, '移る前の文')
    await browserPush('/w/3/c/8')
    await settle()
    expect(box.isConnected).toBe(false)
    await browserPush(PATH)
    await settle()
    expectAll(await boxOf(), '移る前の文')
  })

  it('全部消すのと返事が重なると、空が React と書きかけに届く /L1', async () => {
    world()
    const box = await open()
    put(box, '消す文')
    answering()
    put(box, '', { inputType: 'deleteContentBackward' })
    await settle()
    expectAll(box, '')
  })

  it('同じ文に置き換えても、書きかけを書き直さない（処理は増えない） /L2', async () => {
    world()
    const box = await open()
    put(box, '同じ文')
    await settle()
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    answering()
    put(box, '同じ文')
    await settle()
    expect(spy.mock.calls.filter(([k]) => k.includes('message-drafts'))).toEqual([])
    expectAll(box, '同じ文')
  })

  it('5 万字を一度に入れても、書きかけを書くのは 1 回 /L3', async () => {
    world()
    const box = await open()
    const long = 'あ'.repeat(50_000)
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    answering()
    put(box, long)
    expect(spy.mock.calls.filter(([k]) => k.includes('message-drafts'))).toHaveLength(1)
    await settle()
    expectAll(box, long)
  })

  it('絵文字・前後の空白・改行の文は、そのまま残る /L4', async () => {
    world()
    const box = await open()
    const text = '  👨‍👩‍👧 絵文字\n\n改行と後ろの空白  '
    answering()
    put(box, text)
    await settle()
    expectAll(box, text)
  })

  it('文の途中に入れると残り、カーソルは入れた字の後ろ /L5', async () => {
    world()
    const box = await open()
    put(box, 'あいう')
    await settle()
    answering()
    box.focus()
    box.setSelectionRange(1, 1)
    await userEvent.setup().keyboard('X')
    await settle()
    expectAll(box, 'あXいう')
    expect([box.selectionStart, box.selectionEnd]).toEqual([2, 2])
  })

  it('返事の割りこみと一緒に 50 回続けて入れても、50 回とも残る /L6', async () => {
    world()
    const box = await open()
    const cut = answering()
    let text = ''
    for (let i = 0; i < 50; i++) {
      text += 'あ'
      put(box, text)
      expect(box.value).toBe(text)
    }
    await settle()
    expect(cut.count()).toBe(50)
    expectAll(box, text)
  })

  it('本物のキーで打っても、返事を流しながら全部残る /M1/K1', async () => {
    world()
    const box = await open()
    const cut = answering()
    await userEvent.setup().type(box, 'hello world')
    await settle()
    expect(cut.count()).toBe(11)
    expectAll(box, 'hello world')
  })

  it('貼り付けは 1 回だけ入り、切り取りも残る /M4/K1', async () => {
    world()
    const box = await open()
    const user = userEvent.setup()
    answering()
    await user.click(box)
    await user.paste('貼った文')
    await settle()
    expectAll(box, '貼った文')
    box.setSelectionRange(0, 2)
    await user.cut()
    await settle()
    expectAll(box, 'た文')
  })

  it('外から文を落として返事が重なっても残る /M5/K1', async () => {
    world()
    const box = await open()
    put(box, '前の文')
    await settle()
    answering()
    fireEvent.dragOver(box, { dataTransfer: { types: ['text/plain'], files: [], items: [] } })
    fireEvent.drop(box, { dataTransfer: { types: ['text/plain'], files: [], items: [], getData: () => '落とした文' } })
    // jsdom は落とした文を欄に入れないので、ブラウザーがする分（文を入れて input を出す）をここで起こす。
    put(box, '前の文落とした文', { inputType: 'insertFromDrop' })
    await settle()
    expectAll(box, '前の文落とした文')
  })

  it('拡張が、上へ伝わらない input だけを出しても、React と書きかけに届く /M7/K1', async () => {
    world()
    const box = await open()
    answering()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '拡張の文')
    act(() => void box.dispatchEvent(new InputEvent('input')))
    await settle()
    expectAll(box, '拡張の文')
  })

  it('元に戻す（Ctrl+Z）で戻った文も、React と書きかけに届く /M8/K1', async () => {
    world()
    const box = await open()
    await userEvent.setup().type(box, 'ab')
    answering()
    // jsdom は元に戻さないので、ブラウザーがする分（前の文にして historyUndo の input を出す）を起こす。
    put(box, 'a', { inputType: 'historyUndo' })
    await settle()
    expectAll(box, 'a')
  })

  it('絵文字を入れるのは画面のコードで、写しは動かず、書きかけを書くのは 1 回 /M9/K1', async () => {
    world()
    const box = await open()
    put(box, 'こんにちは')
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    await waitFor(() => expect(document.querySelectorAll('[data-cell]').length).toBeGreaterThan(0))
    const inputs = vi.fn()
    window.addEventListener('input', inputs)
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    fireEvent.click(document.querySelector('[data-cell]')!)
    await settle()
    window.removeEventListener('input', inputs)
    expect(inputs).not.toHaveBeenCalled()
    expect(spy.mock.calls.filter(([k]) => k.includes('message-drafts'))).toHaveLength(1)
    expect(box.value.startsWith('こんにちは')).toBe(true)
    expect(box.value.length).toBeGreaterThan('こんにちは'.length)
    expectAll(box, box.value)
  })

  it('入れた文のあと返事が着き、絵文字を入れると、前の文と絵文字が出る /G4', async () => {
    world()
    const box = await open()
    answering()
    put(box, '前の文')
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    await waitFor(() => expect(document.querySelectorAll('[data-cell]').length).toBeGreaterThan(0))
    const emoji = document.querySelector('[data-cell]')!.textContent!
    fireEvent.click(document.querySelector('[data-cell]')!)
    await settle()
    expectAll(box, `前の文${emoji}`)
  })

  it('@ の候補を選んだ文は、返事が着いても残る /S8', async () => {
    makeMentionWorld()
    await openConversation()
    const user = userEvent.setup()
    answering()
    await user.type(composer(), '@sab')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    await user.click(within(suggestList() as HTMLElement).getByRole('option'))
    await returnToTab()
    await settle()
    expectAll(composer(), '@saburo ')
  })

  it('打ったあと読み込み直すと、入れた文が出る /S2', async () => {
    world()
    const box = await open()
    answering()
    put(box, '覚える文')
    await settle()
    cleanup()
    resetMessageDraftMemory()
    expect((await open()).value).toBe('覚える文')
  })

  it('401 の返事と同時に入れた文は、ログインし直すと書きかけに出る /P7', async () => {
    const w = world()
    const box = await open()
    const cut = interruptInput(() => {
      w.me = null
      window.dispatchEvent(new Event('focus'))
    })
    w.on('GET /api/workspaces/3/conversations/7/messages', () => (w.me === null ? json(401, { code: 'unauthenticated', message: 'ログインしてください' }) : (undefined as unknown as Response)))
    put(box, '切れる直前の文')
    cut.stop()
    await settle(200)
    await waitFor(() => expect(currentLocation()).toContain('/login'))
    expect(draft()).toBe('切れる直前の文')
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'password123')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).toBe(PATH))
    expectAll(await boxOf(), '切れる直前の文')
  })

  it('打ったあとに別の人に替わっても、前の人の文は新しい人の欄に出ない /P3', async () => {
    const w = world()
    const box = await open()
    answering()
    put(box, '太郎の書きかけ')
    await settle()
    w.me = jiro
    await returnToTab()
    await settle(200)
    await waitFor(() => expect(box.isConnected).toBe(false))
    await browserPush(PATH)
    expect((await boxOf()).value).toBe('')
  })

  it.each<[string, () => () => void]>([
    ['全部書けない', () => breakStorage('drafts')],
    ['いっぱいに近い', () => fillStorage(3)],
  ])('タブの覚えに書けなくても（%s）、欄と React に残り、注意が出る。読み込み直すと消える /L7', async (_name, broken) => {
    world()
    const box = await open()
    const restore = broken()
    const text = '覚えられない文'.repeat(20)
    answering()
    put(box, text)
    await settle()
    expect(box.value).toBe(text)
    expect(reactValue(box)).toBe(text)
    expect(screen.getByText(/読み込み直すと消えます|覚えておけません|読み込み直すと/)).toBeInTheDocument()
    restore()
    cleanup()
    resetMessageDraftMemory()
    expect((await open()).value).toBe('')
  })

  it('画面の知らせを受け始め直しても（送っている間に打った文がある）、次の文は空にされない /G1', async () => {
    const w = world()
    w.on(POST, () => new Promise<Response>(() => {}))
    const box = await open()
    const user = userEvent.setup()
    await user.type(box, '送る文')
    await user.click(within(box.closest('form') as HTMLElement).getByRole('button', { name: '送信' }))
    await waitFor(() => expect(box).toHaveValue(''))
    answering()
    put(box, '次の文')
    await settle()
    // 画面を出し直して、知らせを受け始める直前に「送信はもう片づいている」形にする（覚えと画面を見比べる所を通る）。
    await browserPush('/w/3/c/8')
    await settle()
    let hit = 0
    const real = window.addEventListener.bind(window)
    vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, ...rest: [EventListener]) => {
      if (type === OUTBOX_EVENT && hit === 0) {
        hit++
        writeMessageDraft(1, 7, { ...readMessageDraft(1, 7), pending: null })
      }
      real(type, ...rest)
    }) as typeof window.addEventListener)
    await browserPush(PATH)
    await settle()
    expect(hit).toBe(1)
    expectAll(await boxOf(), '次の文')
  })

  it('断りの理由が出ている間に入れても、理由の片づけの処理で文は変わらない /G9', async () => {
    const w = world()
    w.on(POST, () => json(422, { code: 'validation', message: 'x', fields: { body: 'だめな文です' } }))
    const box = await open()
    const user = userEvent.setup()
    await user.type(box, '送る文')
    await user.click(within(box.closest('form') as HTMLElement).getByRole('button', { name: '送信' }))
    expect(await screen.findByText(/だめな文です/)).toBeInTheDocument()
    answering()
    put(box, '次の文')
    await settle()
    expectAll(box, '次の文')
  })

  it('直している欄に入れた文は、読み直しの返事が重なっても残る /G10', async () => {
    const w = world()
    await open()
    const user = userEvent.setup()
    await user.click(within(screen.getByText('一つ目').closest('li') as HTMLElement).getByRole('button', { name: '編集' }))
    const edit = (await screen.findByDisplayValue('一つ目')) as HTMLTextAreaElement
    interruptInput(() => {
      w.editExt(2, '親の文を直した')
      window.dispatchEvent(new Event('focus'))
    })
    put(edit, '直している途中')
    await settle(200)
    expect(edit.isConnected).toBe(true)
    expect(edit.value).toBe('直している途中')
    expect(reactValue(edit)).toBe('直している途中')
  })

  it('保存を待つ間の直す欄には打てず、写しも動かない /S4', async () => {
    const w = world()
    w.on('POST /api/workspaces/3/conversations/7/messages/1/edit', () => new Promise<Response>(() => {}))
    await open()
    const user = userEvent.setup()
    await user.click(within(screen.getByText('一つ目').closest('li') as HTMLElement).getByRole('button', { name: '編集' }))
    const edit = (await screen.findByDisplayValue('一つ目')) as HTMLTextAreaElement
    await user.type(edit, 'X')
    await user.click(within(edit.closest('li') as HTMLElement).getByRole('button', { name: /保存/ }))
    await waitFor(() => expect(edit.readOnly).toBe(true))
    const inputs = vi.fn()
    window.addEventListener('input', inputs)
    await user.type(edit, 'abc')
    window.removeEventListener('input', inputs)
    expect(inputs).not.toHaveBeenCalled()
    expect(edit.value).toBe('一つ目X')
  })
})

// ---- 送った直後に次の文を打つ（一覧の表 8）。返事の形 × 本流・返信 ----

function holdPost(w: ThreadWorld) {
  let release: (r: Response | 'fail') => void = () => {}
  const gate = new Promise<Response | 'fail'>((r) => {
    release = r
  })
  let used = false
  w.on(POST, () => {
    if (used) {
      return undefined as unknown as Response
    }
    used = true
    return gate.then((r) => {
      if (r === 'fail') {
        throw new TypeError('Failed to fetch')
      }
      return r
    })
  })
  return release
}

async function sendAndType(col: Col, next = '次の文') {
  const user = userEvent.setup()
  const box = await boxOf(col)
  await user.type(box, '送る文')
  await user.click(within(box.closest('form') as HTMLElement).getByRole('button', { name: '送信' }))
  await waitFor(() => expect(box).toHaveValue(''))
  put(box, next)
  expect(box).toHaveValue(next)
  return box
}

const sentMessage = (w: ThreadWorld, col: Col) => {
  const c = w.posts()[0]!
  return { ...tmk(3, { body: c.body, client_key: c.client_key }), parent_id: col === 'thread' ? 2 : null, id: 3000 }
}
const refused = () => json(422, { code: 'validation', message: 'x', fields: { body: 'だめな文です' } })

// [一覧の行の名前, 返事の説明, 返事を作る]。
const ANSWERS: [string, string, (w: ThreadWorld, col: Col) => Response | 'fail'][] = [
  ['O1', '成功', (w, col) => json(201, { message: sentMessage(w, col) })],
  ['O2', '通信の失敗', () => 'fail'],
  ['O2', 'サーバーの中の失敗', () => json(500, { code: 'internal', message: 'x' })],
  ['O2', 'ログイン切れ', () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })],
  ['O3', '理由つきの断り', refused],
  ['O3', '合言葉の食いちがい', () => json(409, { code: 'client_key_mismatch', message: 'x' })],
  ['O4', '届いていて消されていた', () => json(410, { code: 'message_deleted', message: 'このメッセージは削除されました' })],
  [
    'O5',
    '断られたが、文は届いていた',
    (w, col) => {
      w.msgs.push({ ...sentMessage(w, col), change_seq: ++w.lastChange })
      return refused()
    },
  ],
]

describe.each<[Col, string]>([
  ['main', '本流の欄'],
  ['thread', '返信の欄'],
])('表 8（%s）', (col, column) => {
  const place: DraftPlace = col === 'main' ? 7 : THREAD

  it.each(ANSWERS)(`送った直後に打った次の文は残る（%s %s） /%s/${column}`, async (row, name, make) => {
    void name
    const w = world()
    const release = holdPost(w)
    await open(col)
    const box = await sendAndType(col)
    if (name === 'ログイン切れ') {
      w.me = null
    }
    answering()
    put(box, '次の文です')
    release(make(w, col))
    await settle(200)
    expect(draft(place)).toBe('次の文です')
    if (name !== 'ログイン切れ') {
      expectAll(box, '次の文です', place)
    }
    expect(row).toMatch(/^O[1-5]$/)
  })

  it(`返事が来ないうちに読み込み直しても、次の文が欄に出る /O6/${column}`, async () => {
    const w = world()
    holdPost(w)
    await open(col)
    await sendAndType(col)
    cleanup()
    resetMessageDraftMemory()
    const box = await open(col)
    expectAll(box, '次の文', place)
  })

  it(`失敗の薄いメッセージがある間に打ち、ほかの読み直しが着いても残る /O7/${column}`, async () => {
    const w = world()
    const release = holdPost(w)
    await open(col)
    const box = await sendAndType(col, 'a')
    release('fail')
    await settle()
    w.replyExt(2, 'ほかの人')
    answering()
    put(box, '次の文')
    await settle(200)
    expectAll(box, '次の文', place)
  })
})

describe('画面のコードが欄を書き換える道と重なる（表 9）', () => {
  it('返信先が消えたと断られると、打った次の文と送った文が知らせの枠に出る /G2', async () => {
    const w = world()
    const release = holdPost(w)
    await open('thread')
    const box = await sendAndType('thread')
    w.deleteExt(1001)
    w.deleteExt(2)
    answering()
    put(box, '次の文です')
    release(json(409, { code: 'parent_deleted', message: '返信先のメッセージは削除されました。送れませんでした。' }))
    await settle(200)
    const texts = [...document.querySelectorAll('textarea')].map((t) => t.value)
    expect(texts).toContain('次の文です')
    expect(texts).toContain('送る文')
  })

  it('「入力欄に戻す」で、打った次の文の前に断られた文がつながる /G3', async () => {
    const w = world()
    const release = holdPost(w)
    await open()
    const box = await sendAndType('main')
    release(refused())
    await settle()
    answering()
    put(box, '次の文です')
    fireEvent.click(await screen.findByRole('button', { name: '入力欄に戻す' }))
    await settle()
    expectAll(box, '送る文\n次の文です')
  })
})

describe('写しを受けた処理で欄が外れる', () => {
  it('もとの合図が続いても、エラーは出ず、処理は 1 回 /N9', () => {
    const onChange = vi.fn()
    const errors = vi.spyOn(console, 'error')
    function Gone() {
      const [v, setV] = useState('')
      return v === ''
        ? createElement('textarea', {
            value: v,
            onChange: (e: { target: HTMLTextAreaElement }) => {
              onChange(e.target.value)
              setV(e.target.value)
            },
          })
        : createElement('p', null, '外れた')
    }
    const { container } = render(createElement(Gone))
    fireEvent.input(container.querySelector('textarea')!, { target: { value: 'a' } })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe('外れた')
    expect(errors).not.toHaveBeenCalled()
  })
})
