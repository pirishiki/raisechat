import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { resetEditSaves } from './messages/editSaves.ts'
import {
  DELETE,
  EDIT,
  T,
  actionButton,
  at,
  ch,
  changedNotice,
  connect,
  editBoxOf,
  editingRow,
  expectSeqs,
  findBox,
  findRowWith,
  hangUntilAbort,
  makeWorld,
  mk,
  networkDown,
  push,
  range,
  readonlyBoxWith,
  replaceText,
  rowWith,
  rows,
  saveButton,
  seqsShown,
  server500,
  settle,
  startEdit,
  stubNarrowScreen,
  type User,
} from './test/editWorld.tsx'
import { browserBack, browserPush, currentLocation, inertLeft, json, pending, reachableOutside, renderApp, taro } from './test/helpers.tsx'

// 「かたまり 7：メッセージの編集・削除」の画面のテスト（その 1：編集・削除そのもの）。
// 設計書（features.md の F-13・F-11、screen-design.md の S-05）と、サーバーの返事の形だけを根拠に書いている。
// 作った側のプログラムは見ていない。すぐ届く仕組み・編集中の文の覚え・ログアウトは messageEdit.sync.test.tsx。
//
// 全マス表（出来事 × 状況 × 対象 × 結果）は、このファイルの各 describe の名前と、it の名前に対応している。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// 開く：メッセージ 1〜n（全部、自分のもの）の会話を開いて、出るのを待つ。
async function open(opts: { n?: number; messages?: ReturnType<typeof mk>[]; isOwner?: boolean; path?: string; cid?: number; channels?: ReturnType<typeof ch>[] } = {}) {
  const messages = opts.messages ?? range(1, opts.n ?? 3)
  const w = makeWorld({ messages, isOwner: opts.isOwner, cid: opts.cid, channels: opts.channels })
  renderApp(opts.path ?? '/w/3/c/7')
  await waitFor(() => expect(rows().length).toBeGreaterThan(0))
  return w
}

function isInert(button: HTMLElement): boolean {
  return button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true'
}

// 返事を待たせて、あとで返す。編集の成功の返事を作る。
function editedReply(base: ReturnType<typeof mk>, body: string, changeSeq = 1) {
  return json(200, { message: { ...base, body, edited_at: '2026-12-10T10:00:00.000Z', change_seq: changeSeq }, changed: true })
}

// 「削除」を押して、確かめの窓が出るのを待つ。
// 指でメッセージを長押しする（画面設計書「4.10 長押し」。0.5 秒より少し長く置いて離す。離したあとの click もブラウザと同じく送る）。
async function longPress(el: HTMLElement) {
  fireEvent.pointerDown(el, { pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: 10, clientY: 10 })
  await act(() => new Promise((resolve) => setTimeout(resolve, 550)))
  fireEvent.pointerUp(el, { pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: 10, clientY: 10 })
  fireEvent.click(el)
}

async function openConfirm(user: User, row: HTMLElement) {
  await user.click(await actionButton(user, row, '削除'))
  return screen.findByRole('alertdialog')
}

// ---- 1. 操作が出る人（F-13「編集できる人」「削除できる人」・S-05「メッセージの操作」）----

describe('操作が出る人（F-13・S-05）', () => {
  it('自分のメッセージには「編集」と「削除」が出る', async () => {
    const user = userEvent.setup()
    await open()

    const row = rowWith('本文2')
    await user.hover(row)

    expect(await within(row).findByRole('button', { name: '編集' })).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '削除' })).toBeInTheDocument()
  })

  it('ほかの人のメッセージには、オーナーでなければ「編集」も「削除」も出ない', async () => {
    const user = userEvent.setup()
    await open({ messages: range(1, 2, false), isOwner: false })

    const row = rowWith('本文1')
    await user.hover(row)
    await user.click(row)

    expect(within(row).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
  })

  it('チャンネルでオーナーが見ると、ほかの人のメッセージに「削除」だけが出る（「編集」は出ない）', async () => {
    const user = userEvent.setup()
    await open({ messages: range(1, 2, false), isOwner: true })

    const row = rowWith('本文1')
    await user.hover(row)

    expect(await within(row).findByRole('button', { name: '削除' })).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
  })

  it('オーナーが見ても、自分のメッセージには「編集」も出る', async () => {
    const user = userEvent.setup()
    await open({ n: 2, isOwner: true })

    const row = rowWith('本文1')
    await user.hover(row)

    expect(await within(row).findByRole('button', { name: '編集' })).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '削除' })).toBeInTheDocument()
  })

  it('送っている途中の薄いメッセージには、「編集」も「削除」も出ない', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 1 })
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages', waiting.handler)

    await user.type(await findBox(), '送っている途中')
    await user.click(screen.getByRole('button', { name: '送信' }))
    const thin = await screen.findByRole('listitem', { name: '送信中のメッセージ' })
    await user.hover(thin)
    await user.click(thin)

    expect(within(thin).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
    expect(within(thin).queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
    waiting.resolve(json(201, { message: mk(2, { body: '送っている途中' }) }))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: '送信中のメッセージ' })).not.toBeInTheDocument())
  })

  it('狭い画面（768px より小さい）では、メッセージを長押しすると操作が出て、編集できる（Q-292・Q-407）', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    const w = await open({ n: 2 })

    const row = rowWith('本文1')
    await longPress(within(row).getByText('本文1'))
    expect(row).toHaveClass('msg-active')
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    const box = await within(row).findByRole('textbox')
    await replaceText(user, box, '狭い画面で直した')
    await user.click(saveButton(row))

    await waitFor(() => expect(w.count(EDIT)).toBe(1))
    expect(await findRowWith('狭い画面で直した')).toBeInTheDocument()
  })

  it('抜けたパブリックチャンネルの自分のメッセージも、編集して保存できる（Q-96）', async () => {
    const user = userEvent.setup()
    const w = await open({
      n: 2,
      cid: 8,
      path: '/w/3/c/8',
      channels: [ch(7, 'general', { general: true }), ch(8, 'random', { joined: false })],
    })

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '抜けたあとに直した')
    await user.click(saveButton(row))

    await waitFor(() => expect(w.count(/^POST \/api\/workspaces\/3\/conversations\/8\/messages\/2\/edit/)).toBe(1))
    expect(await findRowWith('抜けたあとに直した')).toHaveTextContent(T.EDITED)
  })

  it('抜けたパブリックチャンネルの自分のメッセージも、削除できる（Q-96）', async () => {
    const user = userEvent.setup()
    const w = await open({
      n: 2,
      cid: 8,
      path: '/w/3/c/8',
      channels: [ch(7, 'general', { general: true }), ch(8, 'random', { joined: false })],
    })

    await openConfirm(user, rowWith('本文2'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await waitFor(() => expect(w.count(/^POST \/api\/workspaces\/3\/conversations\/8\/messages\/2\/delete/)).toBe(1))
    await expectSeqs([1])
  })
})

// ---- 2. 編集を始める・保存・キャンセル ----

describe('編集の欄（F-13「編集のあと」「編集をやめたとき」・S-05「小さい部品」の「編集」）', () => {
  it('「編集」を押すと、そのメッセージが入力欄に変わり、本文が入る。「保存」「キャンセル」が出て、フォーカスは文の最後にある', async () => {
    const user = userEvent.setup()
    await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)

    expect(box).toHaveValue('本文2')
    expect(within(row).getByRole('button', { name: '保存' })).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: 'キャンセル' })).toBeInTheDocument()
    expect(box).toHaveFocus()
    expect(box.selectionStart).toBe('本文2'.length)
    expect(box.selectionEnd).toBe('本文2'.length)
  })

  it('保存すると、直した本文と「（編集済み）」が出て、欄が閉じる。サーバーには、本文と、編集を始めたときの版を送る', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '直した文')
    await user.click(saveButton(row))

    const after = await findRowWith('直した文')
    expect(after).toHaveTextContent(T.EDITED)
    expect(within(after).queryByRole('textbox')).not.toBeInTheDocument()
    expect(w.callsTo(EDIT)).toHaveLength(1)
    expect((w.callsTo(EDIT)[0] as { body: unknown }).body).toEqual({ body: '直した文', base: 0, mentions: [], mention_channel: false })
    // 直していないほかのメッセージには、付かない。
    expect(rowWith('本文1')).not.toHaveTextContent(T.EDITED)
  })

  it('保存すると、フォーカスはそのメッセージの「編集」へ移る', async () => {
    const user = userEvent.setup()
    await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '保存で閉じる')
    await user.click(saveButton(row))

    const after = await findRowWith('保存で閉じる')
    await waitFor(() => expect(within(after).getByRole('button', { name: '編集' })).toHaveFocus())
  })

  it('前後に空白のある文を保存すると、空白を取った文が出る（空白を取るのはサーバー。F-11「本文の直し方」）', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '  前後に空白  ')
    await user.click(saveButton(row))

    await waitFor(() => expect(w.count(EDIT)).toBe(1))
    expect(((w.callsTo(EDIT)[0] as { body: { body: string } }).body.body).trim()).toBe('前後に空白')
    expect(await findRowWith('前後に空白')).toHaveTextContent(T.EDITED)
  })

  it('「キャンセル」を押すと、元のまま。サーバーには送らず、フォーカスはそのメッセージの「編集」へ移る', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '捨てる文')
    await user.click(within(row).getByRole('button', { name: 'キャンセル' }))

    const after = rowWith('本文2')
    expect(within(after).queryByRole('textbox')).not.toBeInTheDocument()
    expect(after).not.toHaveTextContent(T.EDITED)
    expect(screen.queryByText('捨てる文')).not.toBeInTheDocument()
    expect(w.count(EDIT)).toBe(0)
    await waitFor(() => expect(within(after).getByRole('button', { name: '編集' })).toHaveFocus())
  })

  it('Esc は「キャンセル」と同じ。元のままで、フォーカスはそのメッセージの「編集」へ移る', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '捨てる文')
    await user.keyboard('{Escape}')

    const after = rowWith('本文2')
    expect(within(after).queryByRole('textbox')).not.toBeInTheDocument()
    expect(w.count(EDIT)).toBe(0)
    await waitFor(() => expect(within(after).getByRole('button', { name: '編集' })).toHaveFocus())
  })

  it('保存の返事を待つ間は、ボタンが「保存しています…」になり、押せない見た目で、フォーカスは残る。続けて押しても、送るのは 1 回（2 回押し）', async () => {
    const user = userEvent.setup()
    const w = await open()
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', waiting.handler)

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '2 回押す')
    await user.click(saveButton(row))

    const busy = await within(row).findByRole('button', { name: '保存しています…' })
    expect(isInert(busy)).toBe(true)
    expect(busy).toHaveFocus()
    await user.click(busy)
    await user.keyboard('{Enter}')
    expect(w.count(EDIT)).toBe(1)

    waiting.resolve(editedReply(mk(2), '2 回押す'))
    expect(await findRowWith('2 回押す')).toHaveTextContent(T.EDITED)
    expect(w.count(EDIT)).toBe(1)
  })

  it('Enter で保存する。Shift+Enter は改行で、保存しない', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '1 行目')
    await user.keyboard('{Shift>}{Enter}{/Shift}')
    expect(box).toHaveValue('1 行目\n')
    await user.keyboard('2 行目')
    expect(w.count(EDIT)).toBe(0)

    await user.keyboard('{Enter}')
    await waitFor(() => expect(w.count(EDIT)).toBe(1))
    expect((w.callsTo(EDIT)[0] as { body: { body: string } }).body.body).toBe('1 行目\n2 行目')
  })

  it('変換中（IME）の Enter では、保存しない', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, 'へんかんちゅう')
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true })
    await settle()

    expect(w.count(EDIT)).toBe(0)
    expect(box).toBeInTheDocument()
  })

  it('狭い画面（768px より小さい）では、Enter は改行になり、保存しない。「保存」ボタンで保存する', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    await user.click(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    const box = (await within(row).findByRole('textbox')) as HTMLTextAreaElement
    await replaceText(user, box, 'あ')
    await user.keyboard('{Enter}い')
    expect(box).toHaveValue('あ\nい')
    expect(w.count(EDIT)).toBe(0)

    await user.click(saveButton(row))
    await waitFor(() => expect(w.count(EDIT)).toBe(1))
  })

  it('空・空白だけのときは「保存」を押せず、Enter でも何も起きない', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '   ')

    expect(isInert(saveButton(row))).toBe(true)
    await user.click(saveButton(row))
    await user.keyboard('{Enter}')
    await settle()
    expect(w.count(EDIT)).toBe(0)
    expect(box).toBeInTheDocument()
  })

  it('壊れた文字（対にならない半分の文字）が入っていたら、送る前に「メッセージに、使えない文字が入っています」と出し、欄の文は残す', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    fireEvent.change(box, { target: { value: 'あ\ud800い' } })
    await user.click(saveButton(row))

    expect(await screen.findByText('メッセージに、使えない文字が入っています')).toBeInTheDocument()
    expect(w.count(EDIT)).toBe(0)
    expect(box).toHaveValue('あ\ud800い')
  })

  it('4,001 文字以上は、サーバーの断り「メッセージは 4,000 文字までにしてください」を欄の下に出し、欄の文は残す', async () => {
    const user = userEvent.setup()
    const w = await open()
    const long = 'あ'.repeat(4001)

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    fireEvent.change(box, { target: { value: long } })
    await user.click(saveButton(row))

    expect(await screen.findByText('メッセージは 4,000 文字までにしてください')).toBeInTheDocument()
    expect(w.count(EDIT)).toBe(1)
    expect(box).toHaveValue(long)
  })

  it('本文が変わらない保存は、「（編集済み）」を付けずに成功として欄を閉じる（Q-99）', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '  本文2  ')
    await user.click(saveButton(row))

    await waitFor(() => expect(within(rowWith('本文2')).queryByRole('textbox')).not.toBeInTheDocument())
    expect(rowWith('本文2')).not.toHaveTextContent(T.EDITED)
    // 変えていないので、サーバーの版は進まない。
    expect(w.lastChange).toBe(0)
    expect(screen.queryByText(T.SAVE_FAILED)).not.toBeInTheDocument()
  })

  it('サーバーが「changed: false」と返したときも、（編集済み）を付けずに欄を閉じる（Q-99）', async () => {
    const user = userEvent.setup()
    const w = await open()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', () => json(200, { message: mk(2, { body: '別の文' }), changed: false }))

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '別の文')
    await user.click(saveButton(row))

    await waitFor(() => expect(editingRow()).toBeUndefined())
    expect(screen.queryByText(T.EDITED)).not.toBeInTheDocument()
  })
})

// ---- 3. 保存の失敗 ----

describe('保存できなかったとき（F-13「画面に出す文」・C-05・C-07）', () => {
  it.each([
    ['サーバーの中の失敗（500）', server500],
    ['届かない（fetch が投げる）', networkDown],
  ])('%s：「保存できませんでした。…」を出し、欄の文を残して、もう一度押せる', async (_name, failing) => {
    const user = userEvent.setup()
    const w = await open()
    let attempt = 0
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', (body, signal) => (++attempt === 1 ? failing(body, signal) : undefined))

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '失敗する文')
    await user.click(saveButton(row))

    expect(await screen.findByText(T.SAVE_FAILED)).toBeInTheDocument()
    expect(box).toHaveValue('失敗する文')
    expect(isInert(saveButton(row))).toBe(false)

    await user.click(saveButton(row))
    expect(await findRowWith('失敗する文')).toHaveTextContent(T.EDITED)
    expect(w.count(EDIT)).toBe(2)
  })

  it('20 秒返事がないときも、「保存できませんでした。…」を出し、欄の文を残して、もう一度押せる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = await open()
    let attempt = 0
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', (body, signal) => (++attempt === 1 ? freezing(hangUntilAbort)(body, signal) : undefined))

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '返事がない文')
    // 保存を送った瞬間（偽のサーバーが頼みを受けた瞬間＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
    // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
    const clock = await freezeWhen(async () => {
      await user.click(saveButton(row))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    // 20 秒の 1ms 前は、まだ失敗を出さない（20 秒より早く切れる作りを見逃さない）。
    expect(screen.queryByText(T.SAVE_FAILED)).not.toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで失敗を出す（時計を戻す前に見る）。
    expect(screen.getByText(T.SAVE_FAILED)).toBeInTheDocument()
    clock.resume()

    expect(box).toHaveValue('返事がない文')
    await user.click(saveButton(row))
    expect(await findRowWith('返事がない文')).toHaveTextContent(T.EDITED)
  })

  it('403：「このメッセージは直せません。」を出し、欄の文を残す', async () => {
    const user = userEvent.setup()
    const w = await open()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', () =>
      json(403, { code: 'not_allowed', message: 'このメッセージは直せません。' }),
    )

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '直せない文')
    await user.click(saveButton(row))

    expect(await screen.findByText(T.NOT_ALLOWED_EDIT)).toBeInTheDocument()
    expect(box).toHaveValue('直せない文')
  })

  it('422（サーバーが決まりに合わないと言った）：サーバーの言う理由を欄の下に出し、欄の文を残す', async () => {
    const user = userEvent.setup()
    const w = await open()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', () =>
      json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージに、使えない文字が入っています' } }),
    )

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '断られる文')
    await user.click(saveButton(row))

    expect(await screen.findByText('メッセージに、使えない文字が入っています')).toBeInTheDocument()
    expect(box).toHaveValue('断られる文')
  })

  it('ログインが切れていた（401）：「ログインが切れています。…」を出すか、ログインの画面へ移る。同じ人がログインし直すと、編集中の文が残っている', async () => {
    const user = userEvent.setup()
    const w = await open()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', () => {
      w.me = null
      return json(401, { code: 'unauthenticated', message: 'ログインしてください' })
    })

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '切れる前に直した文')
    await user.click(saveButton(row))

    await waitFor(() => {
      const onLoginScreen = screen.queryByRole('heading', { name: 'ログイン' }) !== null
      const showsExpired = screen.queryByText('ログインが切れています。ログインし直してください。') !== null
      expect(onLoginScreen || showsExpired).toBe(true)
    })

    if (screen.queryByRole('heading', { name: 'ログイン' }) !== null) {
      await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
      await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
      await user.click(screen.getByRole('button', { name: 'ログイン' }))
    } else {
      cleanup()
      resetOutboxInFlight()
      resetEditSaves()
      w.me = taro
      renderApp('/w/3/c/7')
    }

    await waitFor(() => expect(editingRow()).toBeDefined())
    expect(editBoxOf(editingRow() as HTMLElement)).toHaveValue('切れる前に直した文')
  })

  it('人が変わっていた（409 user_changed）で、誰かを確かめられなかったとき：理由を出し、欄の文を残す', async () => {
    const user = userEvent.setup()
    const w = await open()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', () => {
      w.on('GET /api/me', networkDown)
      return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })
    })

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '人が変わる前の文')
    await user.click(saveButton(row))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '別の人がログインしていたため、保存できませんでした。画面が切り替わらないときは、読み込み直してください。',
    )
    expect(box).toHaveValue('人が変わる前の文')
  })

  it('チャンネルが削除されていた（410）：削除の知らせの枠に、編集中の文も出る。文は黙って消えない', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 2, cid: 8, path: '/w/3/c/8' })

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, 'チャンネルが消える前の文')
    w.removeChannel(8)
    await user.click(saveButton(row))

    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    await waitFor(() => expect(readonlyBoxWith('チャンネルが消える前の文')).toBeDefined())
  })

  it('チャンネルが削除されていて「見つかりません」（404）と返ったとき：欄の文を消さずに残す', async () => {
    const user = userEvent.setup()
    const w = await open()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', () => json(404, { code: 'not_found', message: '見つかりません' }))

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '見つからないときの文')
    await user.click(saveButton(row))

    await settle()
    // どの断りでも、文は、欄か、コピーできる入力のどちらかに残る。
    const kept =
      screen.queryAllByDisplayValue('見つからないときの文').length > 0 || readonlyBoxWith('見つからないときの文') !== undefined
    expect(kept).toBe(true)
  })
})

// ---- 4. 編集は 1 つずつ ----

describe('編集は、会話の中で 1 つずつ（Q-95）', () => {
  it('編集中に別のメッセージの「編集」を押すと、今の欄の下に「編集中の文があります。…」を出し、フォーカスを今の欄へ戻す。今の文は残る', async () => {
    const user = userEvent.setup()
    await open()

    const first = rowWith('本文1')
    const box = await startEdit(user, first)
    await replaceText(user, box, '書いている途中')
    await user.click(await actionButton(user, rowWith('本文3'), '編集'))

    expect(await screen.findByText(T.BUSY_EDIT)).toBeInTheDocument()
    expect(box).toHaveValue('書いている途中')
    await waitFor(() => expect(box).toHaveFocus())
    // もう 1 つの行は、編集の欄にならない。
    expect(within(rowWith('本文3')).queryByRole('textbox')).not.toBeInTheDocument()
    expect(rows().filter((li) => within(li).queryByRole('textbox') !== null)).toHaveLength(1)
  })

  it('今の編集を保存すると、「編集中の文があります」の文は消え、別のメッセージを編集できる', async () => {
    const user = userEvent.setup()
    await open()

    const first = rowWith('本文1')
    const box = await startEdit(user, first)
    await replaceText(user, box, '先に保存する')
    await user.click(await actionButton(user, rowWith('本文3'), '編集'))
    await screen.findByText(T.BUSY_EDIT)
    await user.click(saveButton(first))
    await findRowWith('先に保存する')

    expect(screen.queryByText(T.BUSY_EDIT)).not.toBeInTheDocument()
    const box3 = await startEdit(user, rowWith('本文3'))
    expect(box3).toHaveValue('本文3')
  })
})

// ---- 5. 削除 ----

describe('削除（F-13「削除の前」「削除のあと」・S-05「削除の確かめの窓」）', () => {
  it('「削除」を押すと、確かめの窓が出る。見出し・「元に戻せません。」・赤い「削除する」と「やめる」。フォーカスは「やめる」にある', async () => {
    const user = userEvent.setup()
    const w = await open()

    const dialog = await openConfirm(user, rowWith('本文2'))

    expect(within(dialog).getByText(T.CONFIRM_HEADING)).toBeInTheDocument()
    expect(within(dialog).getByText(T.CONFIRM_TEXT)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '削除する' })).toBeInTheDocument()
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'やめる' })).toHaveFocus())
    // 押しただけでは、消さない。
    expect(w.count(DELETE)).toBe(0)
  })

  it('確かめの窓の「やめる」を押すと、閉じて、フォーカスはそのメッセージの「削除」へ戻る。消さない', async () => {
    const user = userEvent.setup()
    const w = await open()

    await openConfirm(user, rowWith('本文2'))
    await user.click(screen.getByRole('button', { name: 'やめる' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(w.count(DELETE)).toBe(0)
    await expectSeqs([1, 2, 3])
    await waitFor(() => expect(within(rowWith('本文2')).getByRole('button', { name: '削除' })).toHaveFocus())
  })

  it('確かめの窓を Esc で閉じると、フォーカスはそのメッセージの「削除」へ戻る。消さない', async () => {
    const user = userEvent.setup()
    const w = await open()

    await openConfirm(user, rowWith('本文2'))
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(w.count(DELETE)).toBe(0)
    await waitFor(() => expect(within(rowWith('本文2')).getByRole('button', { name: '削除' })).toHaveFocus())
  })

  it('「削除する」を押すと、サーバーに削除を送り、そのメッセージが一覧から消える', async () => {
    const user = userEvent.setup()
    const w = await open()

    await openConfirm(user, rowWith('本文2'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await expectSeqs([1, 3])
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(w.count(DELETE)).toBe(1)
    expect(w.callsTo(DELETE)[0]?.url).toContain('/messages/2/delete')
  })

  it('削除して消えたら、フォーカスは次のメッセージへ移る', async () => {
    const user = userEvent.setup()
    await open()

    await openConfirm(user, rowWith('本文2'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await expectSeqs([1, 3])
    await waitFor(() => expect(rowWith('本文3').contains(document.activeElement)).toBe(true))
  })

  it('一番下のメッセージを削除して消えたら、フォーカスは前のメッセージへ移る', async () => {
    const user = userEvent.setup()
    await open()

    await openConfirm(user, rowWith('本文3'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await expectSeqs([1, 2])
    await waitFor(() => expect(rowWith('本文2').contains(document.activeElement)).toBe(true))
  })

  it('返事を待つ間は、「削除しています…」になり、押せない見た目で、フォーカスは残る。続けて押しても、送るのは 1 回（2 回押し）', async () => {
    const user = userEvent.setup()
    const w = await open()
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/delete', waiting.handler)

    await openConfirm(user, rowWith('本文2'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    const busy = await screen.findByRole('button', { name: '削除しています…' })
    expect(isInert(busy)).toBe(true)
    expect(busy).toHaveFocus()
    await user.click(busy)
    await user.keyboard('{Enter}')
    expect(w.count(DELETE)).toBe(1)

    waiting.resolve(new Response(null, { status: 204 }))
    await expectSeqs([1, 3])
    expect(w.count(DELETE)).toBe(1)
  })

  it.each([
    ['サーバーの中の失敗（500）', server500],
    ['届かない（fetch が投げる）', networkDown],
  ])('%s：窓の中に「削除できませんでした。…」を出し、窓は開いたまま。メッセージは残り、もう一度押せる', async (_name, failing) => {
    const user = userEvent.setup()
    const w = await open()
    let attempt = 0
    w.on('POST /api/workspaces/3/conversations/7/messages/2/delete', (body, signal) => (++attempt === 1 ? failing(body, signal) : undefined))

    const dialog = await openConfirm(user, rowWith('本文2'))
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))

    expect(await within(dialog).findByText(T.DELETE_FAILED)).toBeInTheDocument()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    await expectSeqs([1, 2, 3])
    const again = within(screen.getByRole('alertdialog')).getByRole('button', { name: '削除する' })
    expect(isInert(again)).toBe(false)

    await user.click(again)
    await expectSeqs([1, 3])
    expect(w.count(DELETE)).toBe(2)
  })

  it('20 秒返事がないときも、窓の中に「削除できませんでした。…」を出し、もう一度押せる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = await open()
    let attempt = 0
    w.on('POST /api/workspaces/3/conversations/7/messages/2/delete', (body, signal) => (++attempt === 1 ? freezing(hangUntilAbort)(body, signal) : undefined))

    const dialog = await openConfirm(user, rowWith('本文2'))
    // 削除を送った瞬間に印をつけ、20 秒のちょうど前後で見る（上の保存と同じ形）。
    const clock = await freezeWhen(async () => {
      await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    // 20 秒の 1ms 前は、まだ失敗を出さない。
    expect(within(dialog).queryByText(T.DELETE_FAILED)).not.toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで失敗を出す（時計を戻す前に見る）。
    expect(within(dialog).getByText(T.DELETE_FAILED)).toBeInTheDocument()
    clock.resume()
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '削除する' }))
    await expectSeqs([1, 3])
  })

  it('403：窓の中に「このメッセージを削除できません。」を出す。メッセージは残る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: range(1, 2, false), isOwner: true })
    // 画面は、まだオーナーのつもり。サーバーは、もうオーナーではないと知っている。
    w.isOwner = false

    const dialog = await openConfirm(user, rowWith('本文1'))
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))

    expect(await within(dialog).findByText(T.NOT_ALLOWED_DELETE)).toBeInTheDocument()
    await expectSeqs([1, 2])
  })

  it('オーナーでなくなったと、メンバーの知らせ（members）で分かったら、ほかの人のメッセージの「削除」を出さなくなる', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: range(1, 2, false), isOwner: true })
    await connect()
    await settle()
    const row = rowWith('本文1')
    await user.hover(row)
    expect(await within(row).findByRole('button', { name: '削除' })).toBeInTheDocument()

    w.isOwner = false
    push({ type: 'members', workspace_id: 3 })

    await waitFor(async () => {
      await user.hover(rowWith('本文1'))
      expect(within(rowWith('本文1')).queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
    })
  })

  it('チャンネルが削除されていた（410）：削除の返事で、チャンネルの削除と同じ形に移る。メッセージを消した扱いにしない', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 2, cid: 8, path: '/w/3/c/8' })

    const dialog = await openConfirm(user, rowWith('本文2'))
    w.removeChannel(8)
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))

    expect(await screen.findByText(/このチャンネルは削除されました|#random は削除されました/)).toBeInTheDocument()
  })

  it('消えた行の次も前もないとき（1 件だけ）：0 件になるので、フォーカスは入力欄へ移る（ページの頭へ落とさない）', async () => {
    const user = userEvent.setup()
    await open({ n: 1 })

    await openConfirm(user, rowWith('本文1'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await waitFor(() => expect(screen.getByText(/まだメッセージがありません/)).toBeInTheDocument())
    // 0 件のときのメッセージの枠は Tab の止まり場所でないので、行き先は入力欄（F-13「押したものが消えるとき」）。
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })
})

// 返事を待つ間に、同じ会話のまま画面ごと移った（スレッドを開いた URL から「戻る」）。窓は閉じる（U-05 ④）。
// 本流の列は作り直されない。失敗は、ワークスペースの画面の知らせの枠に出す（U-02・Q-333）。
describe('削除の返事を待つ間に、同じ会話のまま画面ごと移った（U-02・Q-333・Q-335）', () => {
  async function deleteThenGoBack(user: User) {
    const w = await open()
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/delete', waiting.handler)
    // スレッドを開く（URL に ?thread=1 が足される）。
    await user.click(await actionButton(user, rowWith('本文1'), 'スレッドで返信'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=1'))
    const dialog = await openConfirm(user, rowWith('本文2'))
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.count(DELETE)).toBe(1))
    await browserBack()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    return { w, waiting }
  }
  const FAILED_AWAY = '#general のメッセージを削除できませんでした。少ししてから、もう一度試してください。'

  it('移ったとき：窓は閉じ、窓の中にあったフォーカスは、メッセージの枠へ（行き場をなくさない。Q-335）', async () => {
    const user = userEvent.setup()
    await deleteThenGoBack(user)
    await waitFor(() => expect(document.activeElement?.classList.contains('ws-messages')).toBe(true))
  })

  it('失敗：窓はもうないので、ワークスペースの画面の知らせの枠に「#general のメッセージを削除できませんでした。…」と「閉じる」を出す。フォーカスは動かさない', async () => {
    const user = userEvent.setup()
    const { waiting } = await deleteThenGoBack(user)
    const focused = document.activeElement

    waiting.resolve(json(500, { code: 'internal', message: '' }))
    expect(await screen.findByText(FAILED_AWAY)).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(focused)
    await expectSeqs([1, 2, 3])

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText(FAILED_AWAY)).not.toBeInTheDocument()
    // 押した「閉じる」は消える。今出ている画面の見出しへ（画面設計書 4.4）。
    await waitFor(() => expect(screen.getByRole('heading', { name: '# general' })).toHaveFocus())
  })

  it('成功：一覧からは消すが、フォーカスは動かさない', async () => {
    const user = userEvent.setup()
    const { waiting } = await deleteThenGoBack(user)
    const focused = document.activeElement

    waiting.resolve(new Response(null, { status: 204 }))
    await expectSeqs([1, 3])
    await settle()
    expect(document.activeElement).toBe(focused)
    expect(screen.queryByText(FAILED_AWAY)).not.toBeInTheDocument()
  })

  it('返事待ちのまま、別のメッセージの窓を開く：押せる見た目で、「やめる」で閉じられ、「削除する」で送れる（黙って受けない、にならない）', async () => {
    const user = userEvent.setup()
    const { w } = await deleteThenGoBack(user)

    const other = await openConfirm(user, rowWith('本文3'))
    expect(within(other).getByRole('button', { name: '削除する' })).not.toHaveAttribute('aria-disabled', 'true')
    await user.click(within(other).getByRole('button', { name: 'やめる' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())

    const again = await openConfirm(user, rowWith('本文3'))
    await user.click(within(again).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.count(DELETE)).toBe(2))
  })

  it('返事待ちのまま、別のメッセージの窓を開いている間に、前の削除が届いても、その窓は閉じない', async () => {
    const user = userEvent.setup()
    const { waiting } = await deleteThenGoBack(user)

    const other = await openConfirm(user, rowWith('本文3'))
    waiting.resolve(new Response(null, { status: 204 }))
    await expectSeqs([1, 3])
    expect(screen.getByRole('alertdialog')).toBe(other)
    expect(within(other).getByRole('button', { name: '削除する' })).toBeInTheDocument()
  })

  it('同じメッセージの窓を開き直すと、返事待ちのまま見せる（「削除しています…」。2 回は送らない）', async () => {
    const user = userEvent.setup()
    const { w } = await deleteThenGoBack(user)

    const dialog = await openConfirm(user, rowWith('本文2'))
    const busy = within(dialog).getByRole('button', { name: '削除しています…' })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    await user.click(busy)
    expect(w.count(DELETE)).toBe(1)
  })

  // 開き直した窓は、移った先の窓（人はそこにいる）。押した時の場所の札でなく、今その窓が開いているかで決める。
  it('開き直した窓のまま成功が届いたら、窓を閉じて、フォーカスは次のメッセージへ（消えたメッセージの確かめを残さない）', async () => {
    const user = userEvent.setup()
    const { waiting } = await deleteThenGoBack(user)
    await openConfirm(user, rowWith('本文2'))

    waiting.resolve(new Response(null, { status: 204 }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await expectSeqs([1, 3])
    await waitFor(() => expect(rowWith('本文3').contains(document.activeElement)).toBe(true))
    expect(screen.queryByText(FAILED_AWAY)).not.toBeInTheDocument()
  })

  it('開き直した窓のまま失敗が届いたら、窓の中に文を出す（知らせの枠には出さない）。もう一度押せる', async () => {
    const user = userEvent.setup()
    const { w, waiting } = await deleteThenGoBack(user)
    const dialog = await openConfirm(user, rowWith('本文2'))

    waiting.resolve(json(500, { code: 'internal', message: '' }))
    expect(await within(dialog).findByText('削除できませんでした。少ししてから、もう一度試してください。')).toBeInTheDocument()
    expect(screen.queryByText(FAILED_AWAY)).not.toBeInTheDocument()
    const again = within(dialog).getByRole('button', { name: '削除する' })
    await waitFor(() => expect(again).not.toHaveAttribute('aria-disabled', 'true'))
    await user.click(again)
    await waitFor(() => expect(w.count(DELETE)).toBe(2))
  })

  it('失敗の理由がサーバーから来たら、その理由を「#general のメッセージを削除できませんでした。」に続けて出す', async () => {
    const { waiting } = await deleteThenGoBack(userEvent.setup())

    waiting.resolve(json(403, { code: 'forbidden', message: 'このメッセージは削除できません。' }))
    expect(await screen.findByText('#general のメッセージを削除できませんでした。このメッセージは削除できません。')).toBeInTheDocument()
  })

  // 知らせの文を、上から順に読む。
  const awayNotices = () => screen.queryAllByText(/^#general のメッセージを削除できませんでした。/).map((el) => el.textContent)
  // 開いているスレッドの URL へ行き、「戻る」で同じ会話の URL に戻る（同じ会話のまま、画面ごと移る）。
  // 削除の窓を開いたまま（返事を待つ間）でも使うので、後ろの「スレッドで返信」は押さず、URL で移る
  // （窓の後ろは inert で押せない。U-05 ⑥。ブラウザーの「進む」・通知で開いた、と同じ移り方）。
  async function threadAndBack() {
    await browserPush('/w/3/c/7?thread=1')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=1'))
    await browserBack()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  }

  it('同じ会話の別々のメッセージの失敗は、知らせを 1 つずつ出す（先の知らせを差しかえて消さない）。並びは届いた順', async () => {
    const user = userEvent.setup()
    const { w, waiting } = await deleteThenGoBack(user)
    const second = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/3/delete', second.handler)
    await user.click(within(await openConfirm(user, rowWith('本文3'))).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.count(DELETE)).toBe(2))
    await threadAndBack()

    waiting.resolve(json(403, { code: 'forbidden', message: '1 つ目の理由。' }))
    second.resolve(json(403, { code: 'forbidden', message: '2 つ目の理由。' }))
    await waitFor(() =>
      expect(awayNotices()).toEqual([
        '#general のメッセージを削除できませんでした。1 つ目の理由。',
        '#general のメッセージを削除できませんでした。2 つ目の理由。',
      ]),
    )
  })

  it('同じメッセージがもう一度失敗したら、その知らせの文だけを差しかえる（並びは変えない。2 つに増やさない）', async () => {
    const user = userEvent.setup()
    const { w, waiting } = await deleteThenGoBack(user)
    const second = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/3/delete', second.handler)
    await user.click(within(await openConfirm(user, rowWith('本文3'))).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.count(DELETE)).toBe(2))
    await threadAndBack()
    waiting.resolve(json(403, { code: 'forbidden', message: '1 つ目の理由。' }))
    second.resolve(json(403, { code: 'forbidden', message: '2 つ目の理由。' }))
    await waitFor(() => expect(awayNotices()).toHaveLength(2))

    // 本文2 をもう一度消そうとして、また返事を待つ間に移り、また失敗した。
    const third = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/delete', third.handler)
    await user.click(within(await openConfirm(user, rowWith('本文2'))).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.count(DELETE)).toBe(3))
    await threadAndBack()
    third.resolve(json(403, { code: 'forbidden', message: '新しい理由。' }))

    await waitFor(() =>
      expect(awayNotices()).toEqual([
        '#general のメッセージを削除できませんでした。新しい理由。',
        '#general のメッセージを削除できませんでした。2 つ目の理由。',
      ]),
    )
  })
})

// 返事を待つ間に、別の会話へ移った。本流の列は作り直される（前の列はもうない）。失敗は知らせの枠に出す（U-02・Q-333・A1）。
describe('削除の返事を待つ間に、別の会話へ移った（U-02・Q-333・Q-335）', () => {
  async function deleteThenMoveAway(user: User) {
    const w = await open()
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/delete', waiting.handler)
    const dialog = await openConfirm(user, rowWith('本文2'))
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.count(DELETE)).toBe(1))
    await browserPush('/w/3/c/8')
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toBeInTheDocument())
    return { w, waiting }
  }

  it('移ったとき：窓は閉じ、窓の中にあったフォーカスは、移った先の画面へ（body に落ちない。Q-335）', async () => {
    await deleteThenMoveAway(userEvent.setup())
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    expect(document.activeElement?.isConnected).toBe(true)
  })

  it('失敗：前の会話の名前で「#general のメッセージを削除できませんでした。…」を知らせの枠に出す。フォーカスは動かさない', async () => {
    const { waiting } = await deleteThenMoveAway(userEvent.setup())
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    const focused = document.activeElement

    waiting.resolve(json(500, { code: 'internal', message: '' }))
    expect(await screen.findByText('#general のメッセージを削除できませんでした。少ししてから、もう一度試してください。')).toBeInTheDocument()
    expect(document.activeElement).toBe(focused)
  })

  it('成功：知らせは出さない', async () => {
    const { waiting } = await deleteThenMoveAway(userEvent.setup())

    waiting.resolve(new Response(null, { status: 204 }))
    await settle()
    expect(screen.queryByText(/のメッセージを削除できませんでした/)).not.toBeInTheDocument()
  })
})

// 確かめの窓を開いている間に、そのメッセージがほかの画面で消されて 0 件になった。窓は出したまま（今の作り）。
// 「やめる」を押すと、行き先の「削除」のメッセージはもうない → メッセージの枠 → 入力欄 → 会話の名前の順（F-13「押したものが消えるとき」）。
describe('確かめの窓を開いている間に、そのメッセージが消されて 0 件になった（F-13「押したものが消えるとき」）', () => {
  it('入力欄がある会話：「やめる」を押すと、フォーカスは入力欄へ移る（body に落ちない）', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 1 })
    await connect()
    await settle()

    await openConfirm(user, rowWith('本文1'))
    w.deleteExt(1)
    push(changedNotice(1))
    await waitFor(() => expect(screen.getByText(/まだメッセージがありません/)).toBeInTheDocument())
    // 窓は、出したまま。
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'やめる' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
    expect(document.body).not.toHaveFocus()
  })

  it('入っていないパブリックチャンネル（入力欄がない）：「やめる」を押すと、フォーカスは会話の名前へ移る', async () => {
    const user = userEvent.setup()
    const w = await open({
      n: 1,
      cid: 8,
      path: '/w/3/c/8',
      channels: [ch(7, 'general', { general: true }), ch(8, 'random', { joined: false })],
    })
    await connect()
    await settle()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()

    await openConfirm(user, rowWith('本文1'))
    w.deleteExt(1)
    push(changedNotice(1, 8))
    await waitFor(() => expect(screen.getByText(/まだメッセージがありません/)).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'やめる' }))

    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('Esc で閉じたときも同じ：フォーカスは入力欄へ移る', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 1 })
    await connect()
    await settle()

    await openConfirm(user, rowWith('本文1'))
    w.deleteExt(1)
    push(changedNotice(1))
    await waitFor(() => expect(screen.getByText(/まだメッセージがありません/)).toBeInTheDocument())
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('ほかにメッセージが残っているとき：行き先の「削除」はないが、メッセージの枠（一覧）へ移る。入力欄ではない', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 2 })
    await connect()
    await settle()

    await openConfirm(user, rowWith('本文2'))
    w.deleteExt(2)
    push(changedNotice(1))
    await expectSeqs([1])
    await user.click(screen.getByRole('button', { name: 'やめる' }))

    // 「メッセージの枠」は、スクロールする枠（読み上げの名前は「会話のメッセージ」）。
    await waitFor(() => expect(screen.getByRole('region', { name: '会話のメッセージ' })).toHaveFocus())
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).not.toHaveFocus()
  })
})

// 狭い画面で、長押しで出した操作のボタンを押したら、操作を閉じ、あとから出し直さない（4.10「閉じるとき」）。
describe('狭い画面：操作のボタンを押したあと、行に msg-active が付いたまま残らない（4.10）', () => {
  it('マウスで押すだけでは msg-active は付かない（Q-292。指の短い押しは longPress.matrix.test.tsx の表のテスト）', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    await open({ n: 2 })

    const row = rowWith('本文1')
    await user.click(row)
    expect(row).not.toHaveClass('msg-active')
  })

  it('長押しすると msg-active が付き、「編集」を押すと外れる。「キャンセル」のあとも付かない', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    await open({ n: 2 })

    const row = rowWith('本文1')
    await longPress(within(row).getByText('本文1'))
    expect(row).toHaveClass('msg-active')
    await user.click(within(row).getByRole('button', { name: '編集' }))
    expect(row).not.toHaveClass('msg-active')
    await user.click(within(row).getByRole('button', { name: 'キャンセル' }))
    expect(row).not.toHaveClass('msg-active')
  })

  it('「削除」を押すと外れる。確かめの窓の「やめる」を押しても、付かない', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    const w = await open({ n: 2 })

    const row = rowWith('本文1')
    await longPress(within(row).getByText('本文1'))
    expect(row).toHaveClass('msg-active')
    await user.click(within(row).getByRole('button', { name: '削除' }))
    await screen.findByRole('alertdialog')
    expect(row).not.toHaveClass('msg-active')
    await user.click(screen.getByRole('button', { name: 'やめる' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(row).not.toHaveClass('msg-active')
    expect(w.count(DELETE)).toBe(0)
  })

  it('確かめの窓の「削除する」を押したあと、次のメッセージの行にも msg-active は付かない', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    await open({ n: 3 })

    await longPress(within(rowWith('本文2')).getByText('本文2'))
    await user.click(within(rowWith('本文2')).getByRole('button', { name: '削除' }))
    await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await expectSeqs([1, 3])
    for (const li of rows()) {
      expect(li).not.toHaveClass('msg-active')
    }
  })
})

// ---- 6. 続きのまとまり・日付の線 ----

describe('削除のあとの、続きのまとまりと日付の線（F-13「削除のあと」）', () => {
  it('同じ人の続きのまとまりの先頭を消したら、次のメッセージにアバターと名前を出し直す', async () => {
    const user = userEvent.setup()
    await open({ messages: [mk(1, { time: at(10) }), mk(2, { time: at(12) }), mk(3, { time: at(14) })] })
    expect(within(rowWith('本文2')).queryByText('山田 太郎')).not.toBeInTheDocument()

    await openConfirm(user, rowWith('本文1'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await expectSeqs([2, 3])
    expect(within(rowWith('本文2')).getByText('山田 太郎')).toBeInTheDocument()
    expect(within(rowWith('本文3')).queryByText('山田 太郎')).not.toBeInTheDocument()
  })

  it('日付の変わり目のメッセージを消したら、次のメッセージに日付の線を出し直す', async () => {
    const user = userEvent.setup()
    await open({
      messages: [mk(1, { time: at(0) }), mk(2, { time: at(24 * 60) }), mk(3, { time: at(24 * 60 + 2) })],
    })
    expect(screen.getAllByText(/2026年12月10日（木）/)).toHaveLength(1)

    await openConfirm(user, rowWith('本文2'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await expectSeqs([1, 3])
    expect(screen.getAllByText(/2026年12月10日（木）/)).toHaveLength(1)
    expect(within(rowWith('本文3')).getByText('山田 太郎')).toBeInTheDocument()
  })

  it('その日の最後の 1 件を消したら、その日の線も消える', async () => {
    const user = userEvent.setup()
    await open({ messages: [mk(1, { time: at(0) }), mk(2, { time: at(24 * 60) })] })
    expect(screen.getByText(/2026年12月9日（水）/)).toBeInTheDocument()

    await openConfirm(user, rowWith('本文1'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    await expectSeqs([2])
    expect(screen.queryByText(/2026年12月9日（水）/)).not.toBeInTheDocument()
  })
})

// ---- 7. 送信の 2 回目で、消えていた（Q-98） ----

describe('2 回目の送信で、そのメッセージがもう消されていた（F-13「送ったときの本文」・Q-98）', () => {
  it('「このメッセージは削除されました。送れませんでした。」を出し、文は入力欄に戻る', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 1 })
    w.on('POST /api/workspaces/3/conversations/7/messages', () =>
      json(409, { code: 'message_deleted', message: 'このメッセージは削除されました。送れませんでした。' }),
    )

    const box = await findBox()
    await user.type(box, '消されたあとに送り直した文')
    await user.click(screen.getByRole('button', { name: '送信' }))

    expect(await screen.findByText('このメッセージは削除されました。送れませんでした。')).toBeInTheDocument()
    await waitFor(() => expect(box).toHaveValue('消されたあとに送り直した文'))
    expect(screen.queryByRole('listitem', { name: /^(送信中のメッセージ|送れなかったメッセージ)$/ })).not.toBeInTheDocument()
  })
})

// ---- 8. フォーカスの行き先の表（focusScenes.test.tsx）が指すテスト ----
// 表に足した行：保存・キャンセル・確かめのやめる・削除して消えた・編集中にほかで消された・知らせの「閉じる」。
// 保存・キャンセル・確かめのやめる・削除して消えたは、上のテストが指す。ほかは messageEdit.sync.test.tsx。

describe('見張りの確認（Q-71）', () => {
  it('編集の欄が閉じる出来事の全部で、フォーカスが迷子にならない（保存・キャンセル・Esc を続けて）', async () => {
    const user = userEvent.setup()
    await open()

    // 保存で閉じる → 「編集」へ。続けて編集して、キャンセル → 「編集」へ。続けて Esc。
    let row = rowWith('本文2')
    let box = await startEdit(user, row)
    await replaceText(user, box, '1 回目')
    await user.click(saveButton(row))
    row = await findRowWith('1 回目')
    await waitFor(() => expect(within(row).getByRole('button', { name: '編集' })).toHaveFocus())

    box = await startEdit(user, row)
    await user.click(within(row).getByRole('button', { name: 'キャンセル' }))
    await waitFor(() => expect(within(rowWith('1 回目')).getByRole('button', { name: '編集' })).toHaveFocus())

    box = await startEdit(user, rowWith('1 回目'))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(within(rowWith('1 回目')).getByRole('button', { name: '編集' })).toHaveFocus())
    expect(box).not.toBeInTheDocument()
    expect(seqsShown()).toEqual([1, 3])
  })
})


// 後ろを暗くした窓を開いている間、後ろの画面は読み上げ・Tab・押しで届かない（inert）。閉じたら inert は残さない（U-05 ⑥・Q-336）。
describe('メッセージの削除の窓を開いている間、後ろの画面は inert（U-05 ⑥・Q-336）', () => {
  it('窓の外の文字と押せるもの（メッセージの枠・入力欄・一覧も）は、全部 inert の中。「やめる」で閉じたら inert は残らず、開いたボタンへ戻る', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openConfirm(user, rowWith('本文2'))
    expect(reachableOutside(dialog)).toEqual([])

    await user.click(within(dialog).getByRole('button', { name: 'やめる' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(inertLeft()).toBe(0)
    expect(document.activeElement?.closest('[inert]') ?? null).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('成功して閉じたときも、inert は残らない（次のメッセージへフォーカスが移れる）', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openConfirm(user, rowWith('本文2'))
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(inertLeft()).toBe(0)
    await waitFor(() => expect(rowWith('本文3').contains(document.activeElement)).toBe(true))
  })
})
