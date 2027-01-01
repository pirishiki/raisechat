import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dismissLostEdit, forgetMessageDrafts, lostFramesOf, moveEditToLost, readMessageDraft, writeEditDraft, writeMessageDraft, type DraftPlace, type LostEdit } from './lib/messageDrafts.ts'
import { REFRESH_RETRY_STEPS_MS } from './messages/useMiddleView.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { resetEditSaves } from './messages/editSaves.ts'
import { freezeWhen } from './test/frozenOpen.ts'
import {
  CHANGED,
  EDIT,
  T,
  actionButton,
  at,
  changedNotice,
  connect,
  editBoxOf,
  editingRow,
  expectSeqs,
  findBox,
  findRowWith,
  makeWorld,
  mk,
  push,
  range,
  readonlyBoxWith,
  replaceText,
  rowWith,
  rows,
  acceptReplace,
  saveButton,
  seqsShown,
  server500,
  settle,
  startEdit,
  type User,
} from './test/editWorld.tsx'
import { allowFocusLoss } from './test/focusWatch.ts'
import { json, renderApp, returnToTab } from './test/helpers.tsx'
import { passTime, pressOn, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'

// 100 行を超える会話を描いて読み足すので、1 本に 2〜3 秒かかる。PC が混むと、ふつうの上限（5 秒）を超える。
vi.setConfig({ testTimeout: 20000 })

// 「かたまり 7：メッセージの編集・削除」の画面のテスト（その 2：ほかの画面との行き違い・編集中の文の覚え・ログアウト）。
// 根拠：features.md の 2.1 の `message_changed`（Q-93）、F-13 の「編集を始めたあとに、ほかで直されていた（Q-94）」
// 「編集中の文（Q-95）」「編集中のメッセージが、ほかで消された」、F-02 の「ログアウトで、…消す（Q-67）」、
// screen-design.md の「編集・削除されたメッセージ」「編集中のメッセージが、ほかで消された」「編集中の文が覚えてある会話を開いた」。
// 作った側のプログラムは見ていない。

const MSGS = 'GET /api/workspaces/3/conversations/7/messages'
const ONE = (id: number) => `${MSGS}/${id}`

// jsdom には scrollIntoView がない。画面が「見える場所まで送る」ために呼ぶので、偽物を入れて、呼ばれたかを見る（realtime.test.tsx と同じ）。
let scrollIntoView = vi.fn()

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  scrollIntoView = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

async function open(opts: { messages?: ReturnType<typeof mk>[]; n?: number; isOwner?: boolean } = {}) {
  const w = makeWorld({ messages: opts.messages ?? range(1, opts.n ?? 3), isOwner: opts.isOwner })
  renderApp('/w/3/c/7')
  await waitFor(() => expect(rows().length).toBeGreaterThan(0))
  return w
}

// 同じタブの読み込み直し（画面を消して、もう一度出す。タブに覚えたもの＝sessionStorage は残る）。
async function reload(path = '/w/3/c/7') {
  cleanup()
  resetOutboxInFlight()
  resetEditSaves()
  renderApp(path)
  await waitFor(() => expect(rows().length).toBeGreaterThan(0))
}

async function goTo(user: User, name: 'general' | 'random') {
  await user.click(await screen.findByRole('link', { name: new RegExp(name) }))
  await screen.findByRole('heading', { name: `# ${name}` })
}

function headingGeneral() {
  return screen.getByRole('heading', { name: '# general' })
}

// ---- 1. message_changed の知らせ（2.1・Q-93） ----

describe('知らせ message_changed で、出ている一覧に当てる（2.1・F-13「編集のあと」）', () => {
  it('ほかで編集された：知らせの番号が覚えた番号より大きければ、それより後の変化だけを聞き、本文を置き換えて「（編集済み）」を出す', async () => {
    const w = await open()
    await connect()
    await settle()

    w.editExt(2, 'ほかで直した文')
    push(changedNotice(1))

    expect(await findRowWith('ほかで直した文')).toHaveTextContent(T.EDITED)
    expect(w.callsTo(CHANGED).some((c) => c.url.endsWith('changed_after=0'))).toBe(true)
    expect(rowWith('本文1')).not.toHaveTextContent(T.EDITED)
  })

  it('ほかで削除された：知らせで、そのメッセージが一覧から消える', async () => {
    const w = await open()
    await connect()
    await settle()

    w.deleteExt(2)
    push(changedNotice(1))

    await expectSeqs([1, 3])
  })

  it('ほかで削除されたとき、同じ人の続きのまとまりの先頭だったなら、次のメッセージに名前を出し直す', async () => {
    const w = await open({ messages: [mk(1, { time: at(10) }), mk(2, { time: at(12) }), mk(3, { time: at(14) })] })
    await connect()
    await settle()
    expect(within(rowWith('本文2')).queryByText('山田 太郎')).not.toBeInTheDocument()

    w.deleteExt(1)
    push(changedNotice(1))

    await expectSeqs([2, 3])
    expect(within(rowWith('本文2')).getByText('山田 太郎')).toBeInTheDocument()
  })

  it('知らせの番号が覚えた番号以下なら、聞かない', async () => {
    const w = await open({ messages: [mk(1), mk(2, { change_seq: 2, edited_at: '2026-12-10T09:00:00.000Z', body: '本文2' }), mk(3)] })
    await connect()
    await settle()
    const before = w.count(CHANGED)

    push(changedNotice(2))
    push(changedNotice(1))
    await settle()

    expect(w.count(CHANGED)).toBe(before)
  })

  it('同じ知らせが続けて 2 回届いても、画面は壊れず、結果は 1 回分と同じ', async () => {
    const w = await open()
    await connect()
    await settle()

    w.editExt(2, '2 回届く')
    push(changedNotice(1))
    push(changedNotice(1))

    await findRowWith('2 回届く')
    await settle()
    expect(seqsShown()).toEqual([1, 3])
    expect(screen.getAllByText(T.EDITED)).toHaveLength(1)
  })

  it.each([
    ['別の会話の知らせ', changedNotice(5, 8)],
    ['別のワークスペースの知らせ', changedNotice(5, 7, 99)],
  ])('%s では、何も聞かず、何も変えない', async (_name, notice) => {
    const w = await open()
    await connect()
    await settle()
    const before = w.count(CHANGED)

    push(notice)
    await settle()

    expect(w.count(CHANGED)).toBe(before)
    await expectSeqs([1, 2, 3])
  })

  it.each([
    ['番号が文字', { type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 'x' }],
    ['番号がない', { type: 'message_changed', workspace_id: 3, conversation_id: 7 }],
    ['会話の番号がない', { type: 'message_changed', workspace_id: 3, change: 5 }],
    ['番号が負', { type: 'message_changed', workspace_id: 3, conversation_id: 7, change: -1 }],
  ])('形の違う知らせ（%s）は使わず、画面を壊さない', async (_name, notice) => {
    const w = await open()
    await connect()
    await settle()
    const before = w.count(CHANGED)

    push(notice)
    await settle()

    expect(w.count(CHANGED)).toBe(before)
    await expectSeqs([1, 2, 3])
  })

  it('つながったとき（hello）・「取り直して」の知らせ（resync）・タブに戻ったときも、覚えた番号より後の変化を聞いて当てる', async () => {
    const w = await open()
    await connect()
    await settle()

    w.editExt(1, 'hello で気づく')
    push({ type: 'hello' })
    await findRowWith('hello で気づく')

    w.editExt(2, 'resync で気づく')
    push({ type: 'resync' })
    await findRowWith('resync で気づく')

    w.editExt(3, 'タブに戻って気づく')
    await returnToTab()
    await findRowWith('タブに戻って気づく')
  })

  it('1 回に 50 件まで聞き、まだ先があれば、続けて聞く', async () => {
    const w = await open({ n: 60 })
    await connect()
    await settle()
    for (let i = 1; i <= 60; i++) {
      w.editExt(i, `直した${i}`)
    }

    push(changedNotice(60))

    await waitFor(() => expect(w.callsTo(CHANGED).some((c) => c.url.endsWith('changed_after=50'))).toBe(true))
    await waitFor(() => {
      const shown = rows()
      expect(shown).toHaveLength(50)
      for (const li of shown) {
        expect(li).toHaveTextContent(T.EDITED)
      }
    })
  })

  it('聞けなかったときは、出ている分は変えず、間（2 秒）を空けてもう一度聞く', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = await open()
    await connect()
    await vi.advanceTimersByTimeAsync(100)
    let attempt = 0
    w.on(`${MSGS}?changed_after=0`, () => (++attempt === 1 ? server500(undefined) : undefined))

    w.editExt(2, '2 回目で届く')
    // 失敗のあと、製品が 2 秒の待ちを置いた瞬間に印をつけ、2 秒のちょうど前後で見る（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      push(changedNotice(1))
      await waitFor(() => expect(attempt).toBe(1))
    }, { timer: REFRESH_RETRY_STEPS_MS[0], site: 'spreadReader.ts' })
    expect(seqsShown()).toEqual([1, 2, 3])

    await vi.advanceTimersByTimeAsync(clock.left(REFRESH_RETRY_STEPS_MS[0]) - 1)
    // 2 秒の 1ms 前は、まだ聞き直さない（2 秒より早く聞き直す作りを見逃さない）。
    expect(attempt).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    // 2 秒ちょうどで、聞き直す（時計を戻す前に見る）。
    expect(attempt).toBe(2)
    clock.resume()

    expect(await findRowWith('2 回目で届く')).toHaveTextContent(T.EDITED)
    expect(attempt).toBeGreaterThanOrEqual(2)
  })

  it('まだ読んでいない古い分の変化も覚えておき、あとで古い形が届いたときに当て直す（行き違い。Q-93）', async () => {
    const user = userEvent.setup()
    const w = await open({ n: 60 })
    await connect()
    await settle()
    // 古い分（1〜10）は、まだ読んでいない。そこが、ほかで消された・直された。
    w.deleteExt(5)
    w.editExt(8, '直した8')
    push(changedNotice(2))
    await waitFor(() => expect(w.callsTo(CHANGED).length).toBeGreaterThan(0))
    await settle()
    // そのあとで届く「古い分」の返事は、変化より前の形（行き違い）。8 は途中の版（番号 1）で、番号の大きい 2 のほうを使うはず。
    w.on(`${MSGS}?before=11`, () =>
      json(200, {
        messages: [...range(1, 7), mk(8, { body: '途中の8', change_seq: 1, edited_at: '2026-12-10T09:00:00.000Z' }), ...range(9, 10)],
        has_older: false,
        has_newer: false,
        last_change: 0,
      }),
    )

    await user.click(await screen.findByRole('button', { name: 'さらに古いメッセージを読み込む' }))

    await waitFor(() => expect(rows().length).toBe(59))
    // 消された 5 は出ない。直された 8 は、番号の大きい形（直した8）。
    expect(rows().some((li) => /本文5(?!\d)/.test(li.textContent ?? ''))).toBe(false)
    expect(rowWith('直した8')).toHaveTextContent(T.EDITED)
    expect(screen.queryByText('途中の8')).not.toBeInTheDocument()
  })
})

// ---- 2. 編集を始めたあとに、ほかで直された（Q-94） ----

describe('編集を始めたあとに、ほかで直されていた（F-13・Q-94）', () => {
  it('保存を断られたら、編集の欄を閉じず、書いた文を残し、欄の上に「ほかの画面で、…」と今の本文（書き換えられない入力）を出す', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '自分の直し')
    w.editExt(2, '先に直された文')
    await user.click(saveButton(row))

    expect(await screen.findByText(T.CONFLICT)).toBeInTheDocument()
    expect(readonlyBoxWith('先に直された文')).toBeDefined()
    expect(box).toHaveValue('自分の直し')
    expect(editingRow()).toBeDefined()
    // 1 回目は、編集を始めたときの版（0）で送っている。
    expect((w.callsTo(EDIT)[0] as { body: { base: number } }).body.base).toBe(0)
  })

  it('そのあとの「保存」は、今の版で送り、置き換わる', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '自分の直し')
    w.editExt(2, '先に直された文')
    await user.click(saveButton(row))
    await screen.findByText(T.CONFLICT)
    await user.click(saveButton(row))
    await acceptReplace(user)

    await waitFor(() => expect(w.count(EDIT)).toBe(2))
    expect((w.callsTo(EDIT)[1] as { body: { base: number } }).body.base).toBe(1)
    expect(await findRowWith('自分の直し')).toHaveTextContent(T.EDITED)
    expect(screen.queryByText(T.CONFLICT)).not.toBeInTheDocument()
  })

  it('さらに直されていたら、断られるたびに、今の本文を新しいものに入れ替える', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '自分の直し')
    w.editExt(2, '1 回目の先の直し')
    await user.click(saveButton(row))
    await screen.findByText(T.CONFLICT)
    w.editExt(2, '2 回目の先の直し')
    await user.click(saveButton(row))
    await acceptReplace(user)

    await waitFor(() => expect(readonlyBoxWith('2 回目の先の直し')).toBeDefined())
    expect(readonlyBoxWith('1 回目の先の直し')).toBeUndefined()
    expect(box).toHaveValue('自分の直し')
  })

  it('今の本文が、保存しようとした本文と同じなら、成功として欄を閉じる（2 回押し・返事が届かなかったあとの押し直し）', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '同じ文')
    w.editExt(2, '同じ文')
    await user.click(saveButton(row))

    await waitFor(() => expect(editingRow()).toBeUndefined())
    expect(screen.queryByText(T.CONFLICT)).not.toBeInTheDocument()
    expect(screen.queryByText(T.SAVE_FAILED)).not.toBeInTheDocument()
  })

  it('編集中に、知らせで「ほかで直された」と分かっても、欄は閉じず、書いた文も変えない（断られるのは保存したとき）', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '書いている途中')
    w.editExt(2, 'ほかで直された')
    push(changedNotice(1))
    await settle()

    expect(editingRow()).toBeDefined()
    expect(box).toHaveValue('書いている途中')
    // 保存すると、編集を始めたときの版（0）で送って、断られる。
    await user.click(saveButton(row))
    expect(await screen.findByText(T.CONFLICT)).toBeInTheDocument()
    expect((w.callsTo(EDIT)[0] as { body: { base: number } }).body.base).toBe(0)
  })
})

// ---- 3. 編集中に、ほかで消された ----

describe('編集中のメッセージが、ほかで消された（F-13・S-05）', () => {
  it('知らせで分かったら、編集の欄を閉じ、「このメッセージは削除されました。書きかけがありました。…」と、その文（書き換えられない入力）と「閉じる」を出す', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '書いていた文')
    w.deleteExt(2)
    push(changedNotice(1))

    expect(await screen.findByText(T.DELETED_NOTICE)).toBeInTheDocument()
    expect(readonlyBoxWith('書いていた文')).toBeDefined()
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
    expect(editingRow()).toBeUndefined()
    await expectSeqs([1, 3])
  })

  it('フォーカスが欄の中にあったときは、知らせの文へ移る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '書いていた文')
    expect(box).toHaveFocus()
    w.deleteExt(2)
    push(changedNotice(1))

    const noticeText = await screen.findByText(T.DELETED_NOTICE)
    await waitFor(() => expect(noticeText).toHaveFocus())
  })

  it('フォーカスが欄の外（下の入力欄）にあったときは、フォーカスを動かさない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '書いていた文')
    const input = await findBox()
    await user.click(input)
    w.deleteExt(2)
    push(changedNotice(1))

    await screen.findByText(T.DELETED_NOTICE)
    expect(input).toHaveFocus()
  })

  it('知らせの「閉じる」を押すと、枠が消えて、フォーカスは会話の名前へ移る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '書いていた文')
    w.deleteExt(2)
    push(changedNotice(1))
    await screen.findByText(T.DELETED_NOTICE)
    await user.click(screen.getByRole('button', { name: '閉じる' }))

    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
    expect(readonlyBoxWith('書いていた文')).toBeUndefined()
    await waitFor(() => expect(headingGeneral()).toHaveFocus())
  })

  it('「閉じる」を押すまで覚えておく：読み込み直しても、会話を移って戻っても、また出る。閉じたあとは、出ない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '書いていた文')
    w.deleteExt(2)
    push(changedNotice(1))
    await screen.findByText(T.DELETED_NOTICE)

    await reload()
    expect(await screen.findByText(T.DELETED_NOTICE)).toBeInTheDocument()
    expect(readonlyBoxWith('書いていた文')).toBeDefined()

    await goTo(user, 'random')
    await goTo(user, 'general')
    expect(await screen.findByText(T.DELETED_NOTICE)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    await reload()
    await settle()
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
  })

  it('保存しようとして「削除されました」（409 message_deleted）と断られたときも、同じ知らせの枠に、その文を出す', async () => {
    const user = userEvent.setup()
    const w = await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '消されたあとに保存')
    w.deleteExt(2)
    await user.click(saveButton(row))

    const noticeText = await screen.findByText(T.DELETED_NOTICE)
    expect(readonlyBoxWith('消されたあとに保存')).toBeDefined()
    expect(editingRow()).toBeUndefined()
    // 押したボタンのあった欄が閉じるので、知らせの文へ移る。
    await waitFor(() => expect(noticeText).toHaveFocus())
  })

  it('編集中でないメッセージがほかで消されても、知らせの枠は出ない（一覧から消えるだけ）', async () => {
    const w = await open()
    await connect()
    await settle()

    w.deleteExt(3)
    push(changedNotice(1))

    await expectSeqs([1, 2])
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
  })
})

// ---- 3.5 保存の返事を待つ間に会話を移った（R1・R2。X1＝B） ----

// 返事を、こちらの合図が来るまで止める（止めたあとは、偽物のサーバーの決まりのとおりに答える）。
function holdFirstEdit(w: ReturnType<typeof makeWorld>) {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let first = true
  w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', async () => {
    if (first) {
      first = false
      await gate
    }
    return undefined
  })
  return release
}

describe('保存の返事を待つ間に会話を移り、ほかで直されていた（409 edit_conflict。X1＝B）', () => {
  async function leaveWhileSaving(user: User) {
    const w = await open()
    const release = holdFirstEdit(w)
    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '自分の直し')
    await user.click(saveButton(row))
    await waitFor(() => expect(w.count(EDIT)).toBe(1))
    // 返事を待つ間に別の会話へ移り、その間にほかの画面で直され、そのあと返事（409）が届く。
    await goTo(user, 'random')
    w.editExt(2, '先に直された文')
    release()
    await waitFor(() => expect(readMessageDraft(1, 7).edit?.base).toBe(1))
    return w
  }

  it('戻ると、編集の欄に書いた文が残り、欄の上に「ほかの画面で、…」と今の本文がすぐ出る。そのあとの「保存」は新しい版で送られて成功する', async () => {
    const user = userEvent.setup()
    const w = await leaveWhileSaving(user)
    // 版だけでなく、今の本文も、覚えてある（これを覚えないと、次の保存が知らせなしに上書きする）。
    expect(readMessageDraft(1, 7).edit?.conflict).toBe('先に直された文')

    await goTo(user, 'general')

    expect(await screen.findByText(T.CONFLICT)).toBeInTheDocument()
    expect(readonlyBoxWith('先に直された文')).toBeDefined()
    const row = editingRow() as HTMLElement
    expect(editBoxOf(row)).toHaveValue('自分の直し')
    await user.click(saveButton(row))
    await acceptReplace(user)

    await waitFor(() => expect(w.count(EDIT)).toBe(2))
    expect((w.callsTo(EDIT)[1] as { body: { base: number } }).body.base).toBe(1)
    expect(await findRowWith('自分の直し')).toHaveTextContent(T.EDITED)
    expect(screen.queryByText(T.CONFLICT)).not.toBeInTheDocument()
  })

  it('読み込み直したときも、同じように「ほかの画面で、…」と今の本文がすぐ出て、保存は新しい版で成功する', async () => {
    const user = userEvent.setup()
    const w = await leaveWhileSaving(user)

    await reload('/w/3/c/7')

    expect(await screen.findByText(T.CONFLICT)).toBeInTheDocument()
    expect(readonlyBoxWith('先に直された文')).toBeDefined()
    const row = editingRow() as HTMLElement
    expect(editBoxOf(row)).toHaveValue('自分の直し')
    await user.click(saveButton(row))
    await acceptReplace(user)

    await waitFor(() => expect(w.count(EDIT)).toBe(2))
    expect((w.callsTo(EDIT)[1] as { body: { base: number } }).body.base).toBe(1)
    expect(await findRowWith('自分の直し')).toHaveTextContent(T.EDITED)
  })
})

describe('行き場のなくなった文の知らせ（C-05）：同じメッセージで別の文が行き場をなくしても、黙って消えない（R2）', () => {
  it('同じメッセージの知らせが出ているところへ、別の文が加わると、両方の知らせが出る。片方の「閉じる」を押しても、もう片方は残る', async () => {
    // 保存の返事を待つ間は書き足せなくなった（Q-541）ので、同じメッセージの別の文が 2 つになるのは、別の道だけ
    // （例：前に行き場をなくした文の枠を閉じないまま、もう一度その編集の文が行き場をなくした）。覚えを直接作り、出し方だけを確かめる。
    for (const body of ['先の文', '書き足した文']) {
      writeEditDraft(1, 7, { messageId: 2, body, base: 0 })
      moveEditToLost(1, 7, 2)
    }
    const user = userEvent.setup()
    await open()

    await waitFor(() => expect(readonlyBoxWith('書き足した文')).toBeDefined())
    expect(readonlyBoxWith('先の文')).toBeDefined()
    expect(screen.getAllByRole('button', { name: '閉じる' })).toHaveLength(2)
    expect(readMessageDraft(1, 7).lostEdits?.map((l) => l.body)).toEqual(['先の文', '書き足した文'])

    // 片方（先の文）の「閉じる」を押しても、もう片方は残る。
    const closeButtons = screen.getAllByRole('button', { name: '閉じる' })
    await user.click(closeButtons[0] as HTMLElement)
    expect(readonlyBoxWith('先の文')).toBeUndefined()
    expect(readonlyBoxWith('書き足した文')).toBeDefined()
    expect(screen.getAllByRole('button', { name: '閉じる' })).toHaveLength(1)
    expect(readMessageDraft(1, 7).lostEdits?.map((l) => l.body)).toEqual(['書き足した文'])
  })

  it('まったく同じ文（同じメッセージ・同じ本文）が 2 度行き場をなくしたときは、1 つにまとまる。本文が違えば、別々に残る', () => {
    // 覚えてある編集中の文を作り直して、行き場をなくす、を繰り返す。
    const lose = (messageId: number, body: string) => {
      writeEditDraft(1, 7, { messageId, body, base: 0 })
      return moveEditToLost(1, 7, messageId)
    }
    expect(lose(2, '同じ文')).toBe(true)
    // 2 度目：まったく同じ文は、足さない（出す文がもうあるので false）。
    expect(lose(2, '同じ文')).toBe(false)
    expect(readMessageDraft(1, 7).lostEdits).toEqual([{ messageId: 2, body: '同じ文' }])
    // 同じメッセージでも、本文が違えば足す。本文が同じでも、メッセージが違えば足す。
    expect(lose(2, '違う文')).toBe(true)
    expect(lose(3, '同じ文')).toBe(true)
    expect(readMessageDraft(1, 7).lostEdits).toEqual([
      { messageId: 2, body: '同じ文' },
      { messageId: 2, body: '違う文' },
      { messageId: 3, body: '同じ文' },
    ])
    // 閉じるのは、その文だけ。
    dismissLostEdit(1, 7, { messageId: 2, body: '同じ文' })
    expect(readMessageDraft(1, 7).lostEdits).toEqual([
      { messageId: 2, body: '違う文' },
      { messageId: 3, body: '同じ文' },
    ])
    // 空の文は、出す文がないので足さない。
    expect(lose(4, '  ')).toBe(false)
  })
})

// ---- 3-2. 「書いていた文」の枠の key と「閉じる」（docs/matrix-double-press.md の K10・Q-846） ----

describe('「書いていた文」の枠は、中身で見分け、「閉じる」1 回で 1 つだけ消える（L-189 の K10）', () => {
  const FILE = { messageId: 2, body: '', fileNames: ['写真.png'] }
  const seed = (place: DraftPlace, lostEdits: LostEdit[]) => expect(writeMessageDraft(1, place, { body: '', pending: null, lostEdits })).toBe(true)
  const kept = (place: DraftPlace = 7) => readMessageDraft(1, place).lostEdits ?? []
  const frames = (lostEdits: LostEdit[]) => lostFramesOf(1, lostEdits.map((lost) => ({ place: 7, lost })))
  const keysOf = (lostEdits: LostEdit[]) => frames(lostEdits).map((f) => f.key)
  const closeButtons = () => screen.queryAllByRole('button', { name: '閉じる' })
  afterEach(() => unwatchPresses())

  it('番号のない添付（送り終わっていない）で、名前も本文も同じ枠が 2 つ：片方を閉じると、1 つ残る', () => {
    seed(7, [FILE, { ...FILE }])
    dismissLostEdit(1, 7, FILE)
    expect(kept()).toEqual([FILE])
  })

  it('名前は同じで、添付の番号がちがう 2 つ：片方の「閉じる」で、もう片方の枠は残り、その添付は消しに行かない', async () => {
    const user = userEvent.setup()
    const one = { ...FILE, attachmentIds: [31] }
    const two = { ...FILE, attachmentIds: [32] }
    seed(7, [one, two])
    const w = await open()
    await waitFor(() => expect(closeButtons()).toHaveLength(2))
    await user.click(closeButtons()[0] as HTMLElement)
    await settle()
    expect(closeButtons()).toHaveLength(1)
    expect(kept()).toEqual([two])
    expect(w.calls.filter((c) => /\/api\/attachments\/\d+\/delete$/.test(c.path)).map((c) => c.path)).toEqual(['/api/attachments/31/delete'])
  })

  it('改行や記号で、つなげると同じ文字になる 2 つも、添付の番号だけがちがう 2 つも、別の枠と数える', () => {
    const pairs: [LostEdit, LostEdit][] = [
      [{ messageId: 2, body: 'あ\nい' }, { messageId: 2, body: 'あ', fileNames: ['い'] }],
      [{ messageId: 2, body: 'x', fileNames: ['a\nb'] }, { messageId: 2, body: 'x', fileNames: ['a', 'b'] }],
      [{ messageId: 2, body: 'x', fileNames: ['a,b'] }, { messageId: 2, body: 'x', fileNames: ['a', 'b'] }],
      [{ messageId: 2, body: '","' }, { messageId: 2, body: '', fileNames: ['', ''] }],
      [{ messageId: 2, body: '1:x' }, { messageId: 21, body: 'x' }],
      // 名前は同じで、添付の番号だけがちがう。
      [{ ...FILE, attachmentIds: [31] }, { ...FILE, attachmentIds: [32] }],
    ]
    for (const [a, b] of pairs) {
      // 同じ中身と数えると、2 つ目が「同じ中身の 2 番目」になる。
      expect(frames([a, b]).map((f) => f.at.nth)).toEqual([0, 0])
      expect(new Set(keysOf([a, b])).size).toBe(2)
      seed(7, [a, b])
      dismissLostEdit(1, 7, b)
      expect(kept()).toEqual([a])
    }
  })

  it('前の版の保存（添付の名前・番号の項目がない）を読む：枠が出て、閉じられる', async () => {
    const user = userEvent.setup()
    seed(7, [{ messageId: 2, body: '前の版の文' }])
    expect(Object.values(sessionStorage).join()).not.toMatch(/fileNames|attachmentIds/)
    await open()
    await waitFor(() => expect(readonlyBoxWith('前の版の文')).toBeDefined())
    await user.click(closeButtons()[0] as HTMLElement)
    expect(readonlyBoxWith('前の版の文')).toBeUndefined()
    expect(kept()).toEqual([])
  })

  it.each([['上', 0], ['中', 1], ['下', 2]])('同じ中身の枠が 3 つで、%sを閉じる・あとから足す：残った枠の key は変わらず、閉じた枠の key は二度と出ない', (_, i) => {
    seed(7, [FILE, FILE, FILE])
    const before = frames(kept())
    const keys = before.map((f) => f.key)
    expect(new Set(keys).size).toBe(3)
    const closed = before[i]
    dismissLostEdit(1, 7, closed.lost, closed.at)
    const left = keys.filter((k) => k !== closed.key)
    expect(keysOf(kept())).toEqual(left)
    // 同じ中身・ちがう中身を足しても、前からある枠の key は変わらない。
    seed(7, [{ messageId: 9, body: '別の文' }, ...kept(), FILE])
    const now = keysOf(kept())
    expect(now.slice(1, 3)).toEqual(left)
    expect(now).not.toContain(closed.key)
    expect(new Set(now).size).toBe(4)
    // 全部閉じてから同じ中身がまた出ても、前の key には戻らない。
    for (let f = frames(kept())[1]; f !== undefined; f = frames(kept())[1]) {
      dismissLostEdit(1, 7, f.lost, f.at)
    }
    seed(7, [FILE])
    expect(now).not.toContain(keysOf(kept())[0])
    expect(keys).not.toContain(keysOf(kept())[0])
  })

  it('ログアウトで消す（forgetMessageDrafts）と、閉じた枠の番号の覚えも消える', () => {
    const first = keysOf([FILE])
    seed(7, [FILE])
    dismissLostEdit(1, 7, FILE)
    expect(keysOf([FILE])).not.toEqual(first)
    forgetMessageDrafts(1)
    expect(keysOf([FILE])).toEqual(first)
  })

  it.each<[string, DraftPlace]>([['本流', 7], ['閉じたスレッド', { conversationId: 7, parentId: 2 }]])('%sの、同じ中身の枠 2 つで、上の「閉じる」を 0.1 秒おきに 2 回押す：1 つだけ消える。0.5 秒を過ぎたら、もう 1 つも閉じられる', async (_, place) => {
    const PLACE = { clientX: 80, clientY: 120 }
    seed(place, [FILE, { ...FILE }])
    watchPresses()
    await open()
    await waitFor(() => expect(closeButtons()).toHaveLength(2))
    await pressOn(closeButtons()[0] as HTMLElement, PLACE)
    expect(closeButtons()).toHaveLength(1)
    passTime(100)
    // 残った枠が上がって来て、同じ場所に「閉じる」がある。
    await pressOn(closeButtons()[0] as HTMLElement, PLACE)
    expect(closeButtons()).toHaveLength(1)
    expect(kept(place)).toHaveLength(1)
    expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
    passTime(501)
    await pressOn(closeButtons()[0] as HTMLElement, PLACE)
    expect(closeButtons()).toHaveLength(0)
    expect(kept(place)).toEqual([])
  })
})

// ---- 4. 編集中の文を覚える（Q-95） ----

describe('編集中の文は、タブに覚える（F-13「編集中の文」・Q-95）', () => {
  it('ほかの会話に移って戻ると、編集の欄が同じ文のまま開く', async () => {
    const user = userEvent.setup()
    await open()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '書きかけの直し')
    await goTo(user, 'random')
    await goTo(user, 'general')

    await waitFor(() => expect(editingRow()).toBeDefined())
    expect(editBoxOf(editingRow() as HTMLElement)).toHaveValue('書きかけの直し')
    expect(rows().indexOf(editingRow() as HTMLElement)).toBe(1)
  })

  it('読み込み直しても、編集の欄が同じ文のまま開く。保存は、編集を始めたときの版で送る', async () => {
    const user = userEvent.setup()
    const w = await open()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '読み込み直しても残る')
    // 画面を閉じている間に、ほかで直された。
    w.editExt(2, '閉じている間に直された')
    await reload()

    await waitFor(() => expect(editingRow()).toBeDefined())
    const row = editingRow() as HTMLElement
    expect(editBoxOf(row)).toHaveValue('読み込み直しても残る')
    await user.click(saveButton(row))
    expect(await screen.findByText(T.CONFLICT)).toBeInTheDocument()
    expect((w.callsTo(EDIT)[0] as { body: { base: number } }).body.base).toBe(0)
  })

  it('保存したら、覚えは消える：読み込み直しても、欄は開かない', async () => {
    const user = userEvent.setup()
    await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '保存した文')
    await user.click(saveButton(row))
    await findRowWith('保存した文')
    await reload()
    await settle()

    expect(editingRow()).toBeUndefined()
  })

  it('キャンセルしたら、覚えは消える：読み込み直しても、欄は開かない', async () => {
    const user = userEvent.setup()
    await open()

    const row = rowWith('本文2')
    const box = await startEdit(user, row)
    await replaceText(user, box, '捨てる文')
    await user.click(within(row).getByRole('button', { name: 'キャンセル' }))
    await reload()
    await settle()

    expect(editingRow()).toBeUndefined()
    expect(screen.queryByDisplayValue('捨てる文')).not.toBeInTheDocument()
  })

  it('変えていない保存（Q-99）でも、成功として閉じたら、覚えは消える', async () => {
    const user = userEvent.setup()
    await open()

    const row = rowWith('本文2')
    await startEdit(user, row)
    await user.click(saveButton(row))
    await waitFor(() => expect(editingRow()).toBeUndefined())
    await reload()
    await settle()

    expect(editingRow()).toBeUndefined()
  })
})

describe('まだ読み込んでいない古いメッセージの編集中の文（S-05「編集中の文が覚えてある会話を開いた」）', () => {
  // 1〜120 のメッセージ。最初は、新しい 50 件（71〜120）だけを読む。5 番を編集中にして、読み込み直す。
  async function setup(user: User) {
    const w = makeWorld({ messages: range(1, 120) })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    for (let i = 0; i < 3; i++) {
      const more = screen.queryByRole('button', { name: 'さらに古いメッセージを読み込む' })
      if (more === null) {
        break
      }
      await user.click(more)
      await waitFor(() => expect(w.count(/\?before=/)).toBe(i + 1))
      await settle()
    }
    const box = await startEdit(user, rowWith('本文5'))
    await replaceText(user, box, '古い 5 番の直し')
    return w
  }

  it('編集していたメッセージが読んだ範囲になければ、そのメッセージ 1 つをサーバーに聞き、見える場所まで古い分を読んで、欄を開く。フォーカスは動かさない', async () => {
    const user = userEvent.setup()
    const w = await setup(user)

    scrollIntoView.mockClear()
    await reload()

    await waitFor(() => expect(w.count(new RegExp(`${ONE(5).replace('GET ', '')}$`))).toBeGreaterThanOrEqual(1))
    await waitFor(() => expect(editingRow()).toBeDefined(), { timeout: 3000 })
    const row = editingRow() as HTMLElement
    expect(editBoxOf(row)).toHaveValue('古い 5 番の直し')
    expect(editBoxOf(row)).not.toHaveFocus()
    // 見える場所まで送った（フォーカスは動かさないが、画面は送る）。
    expect(scrollIntoView).toHaveBeenCalled()
  })

  it('消されていた・読めないときは、「ほかで消された」と同じ知らせの枠に、その文を出す', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    w.deleteExt(5)

    await reload()

    expect(await screen.findByText(T.DELETED_NOTICE)).toBeInTheDocument()
    expect(readonlyBoxWith('古い 5 番の直し')).toBeDefined()
    expect(editingRow()).toBeUndefined()
  })

  it('聞けなかったときは、「編集中の文がありますが、メッセージを読み込めませんでした。」と、その文と「もう一度試す」「編集をやめる」を出す', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    w.on(ONE(5), server500)

    await reload()

    expect(await screen.findByText(T.NOT_LOADED)).toBeInTheDocument()
    expect(readonlyBoxWith('古い 5 番の直し')).toBeDefined()
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '編集をやめる' })).toBeInTheDocument()
  })

  it('一番古いところまで読んでも出てこないときも、同じ「読み込めませんでした」の枠を出す', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    // メッセージ 1 つを聞くと「ある」と答えるのに、一覧には出てこない。
    w.msgs = w.msgs.filter((m) => m.id !== 5)
    w.on(ONE(5), () => json(200, { message: mk(5) }))

    await reload()

    expect(await screen.findByText(T.NOT_LOADED, undefined, { timeout: 3000 })).toBeInTheDocument()
    expect(readonlyBoxWith('古い 5 番の直し')).toBeDefined()
  })

  // 編集中のメッセージが一覧に出ていないときに、別のメッセージの「編集」を押す（R3）。
  const BUSY_LOADING =
    '編集中の文があります。そのメッセージを読み込んでいます。出てきたら、保存するかキャンセルしてから、ほかのメッセージを直してください。'
  const BUSY_FAILED = '編集中の文があります。下の「もう一度試す」か「編集をやめる」を押してから、ほかのメッセージを直してください。'

  async function pressEditOn(user: User, text: string) {
    await user.click(await actionButton(user, rowWith(text), '編集'))
  }

  it('読み込んでいる最中に別のメッセージの「編集」を押すと、知らせの枠に「編集中の文があります。…を読み込んでいます。…」が出て、フォーカスがそこへ移る。メッセージが出てきたら、フォーカスは編集の欄へ移る', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    // 編集中の 5 番を聞く返事を、こちらの合図まで止める（読み込んでいる最中を作る）。
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    w.on(ONE(5), async () => {
      await gate
      return undefined
    })
    await reload()

    await pressEditOn(user, '本文100')

    const note = await screen.findByText(BUSY_LOADING)
    await waitFor(() => expect(note).toHaveFocus())
    // 編集の欄はまだない（押しても何も起きない、にはなっていない）。
    expect(editingRow()).toBeUndefined()

    // 5 番が出てきて、知らせは消える。フォーカスは body に落ちずに、編集の欄へ移る。
    release()
    await waitFor(() => expect(editingRow()).toBeDefined(), { timeout: 3000 })
    await waitFor(() => expect(screen.queryByText(BUSY_LOADING)).not.toBeInTheDocument())
    expect(editBoxOf(editingRow() as HTMLElement)).toHaveFocus()
    expect(editBoxOf(editingRow() as HTMLElement)).toHaveValue('古い 5 番の直し')
  })

  it('知らせから人がフォーカスを外した（何もない所を押して body へ）あとに、メッセージが出てきて知らせが消えても、フォーカスを編集の欄へ取り上げない', async () => {
    // 知らせが消える前から、フォーカスは人が外して body にある。見張りの「消えて迷子」とは違うので外す（focusScenes の表にも書いた）。
    // 注：この流れでは、メッセージが出る前に描き直しが 1 回挟まり、そこで「知らせにフォーカスがあるか」を見直すので、
    // 知らせの onBlur の直しを外しても通る。直しそのものではなく、「取り上げない」という振る舞いを守るテスト。
    allowFocusLoss('人が自分でフォーカスを外したあとに、知らせが消えた（再レビュー D2）')
    const user = userEvent.setup()
    const w = await setup(user)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    w.on(ONE(5), async () => {
      await gate
      return undefined
    })
    await reload()

    await pressEditOn(user, '本文100')
    const note = await screen.findByText(BUSY_LOADING)
    await waitFor(() => expect(note).toHaveFocus())

    // 何もない所を押したのと同じ：知らせからフォーカスが外れて body へ（再描画は起きない）。
    act(() => note.blur())
    expect(document.activeElement).toBe(document.body)

    release()
    await waitFor(() => expect(editingRow()).toBeDefined(), { timeout: 3000 })
    await waitFor(() => expect(screen.queryByText(BUSY_LOADING)).not.toBeInTheDocument())
    // 編集の欄へ取り上げない。
    expect(editBoxOf(editingRow() as HTMLElement)).not.toHaveFocus()
    expect(document.activeElement).toBe(document.body)
  })

  it('読み込めなかったあとに別のメッセージの「編集」を押すと、「編集中の文があります。下の「もう一度試す」か「編集をやめる」を押してから、…」が出て、フォーカスがそこへ移る。もとの枠も残る', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    w.on(ONE(5), server500)
    await reload()
    await screen.findByText(T.NOT_LOADED)

    await pressEditOn(user, '本文100')

    const note = await screen.findByText(BUSY_FAILED)
    await waitFor(() => expect(note).toHaveFocus())
    expect(screen.getByText(T.NOT_LOADED)).toBeInTheDocument()
    expect(editingRow()).toBeUndefined()
  })

  it('知らせにフォーカスがあるうちに「編集をやめる」を押して知らせが消えても、フォーカスは body に落ちない（会話の名前へ移る）', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    w.on(ONE(5), server500)
    await reload()
    await screen.findByText(T.NOT_LOADED)
    await pressEditOn(user, '本文100')
    await waitFor(() => expect(screen.getByText(BUSY_FAILED)).toHaveFocus())

    await user.click(screen.getByRole('button', { name: '編集をやめる' }))

    expect(screen.queryByText(BUSY_FAILED)).not.toBeInTheDocument()
    await waitFor(() => expect(headingGeneral()).toHaveFocus())
  })

  it('「編集をやめる」を押すと、枠と文が消え、フォーカスは会話の名前へ移る。読み込み直しても、もう出ない', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    w.on(ONE(5), server500)
    await reload()
    await screen.findByText(T.NOT_LOADED)

    await user.click(screen.getByRole('button', { name: '編集をやめる' }))

    expect(screen.queryByText(T.NOT_LOADED)).not.toBeInTheDocument()
    expect(readonlyBoxWith('古い 5 番の直し')).toBeUndefined()
    await waitFor(() => expect(headingGeneral()).toHaveFocus())
    await reload()
    await settle()
    expect(screen.queryByText(T.NOT_LOADED)).not.toBeInTheDocument()
    expect(editingRow()).toBeUndefined()
  })

  it('「もう一度試す」を押すと、枠が消えて、フォーカスは会話の名前へ移る。聞けたら、編集の欄が開く', async () => {
    const user = userEvent.setup()
    const w = await setup(user)
    w.on(ONE(5), server500)
    await reload()
    await screen.findByText(T.NOT_LOADED)
    Reflect.deleteProperty(w.overrides, ONE(5))

    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    expect(screen.queryByText(T.NOT_LOADED)).not.toBeInTheDocument()
    await waitFor(() => expect(headingGeneral()).toHaveFocus())
    await waitFor(() => expect(editingRow()).toBeDefined(), { timeout: 3000 })
    expect(editBoxOf(editingRow() as HTMLElement)).toHaveValue('古い 5 番の直し')
  })
})

// ---- 5. ログアウト（F-02「ログアウトで、…消す」・Q-67） ----

describe('ログアウトで、編集中の文を消す（F-02・F-13「編集中の文」）', () => {
  async function logout(user: User) {
    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    const confirm = screen.queryByRole('button', { name: 'ログアウトする' })
    if (confirm !== null) {
      await user.click(confirm)
    }
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
  }

  async function login(user: User, id: string) {
    await user.type(await screen.findByLabelText('ユーザー ID'), id)
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
  }

  it('自分で「ログアウト」を押すと、編集中の文も消える。同じ人がログインし直して同じ会話を開いても、欄は開かない', async () => {
    const user = userEvent.setup()
    await open()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, 'ログアウトで消える文')
    await logout(user)
    await login(user, 'taro')

    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    await settle()
    expect(editingRow()).toBeUndefined()
    expect(screen.queryByDisplayValue('ログアウトで消える文')).not.toBeInTheDocument()
  })

  it('「ほかで消された」の知らせの枠（文つき）も、ログアウトで消える。ログインし直しても出ない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '枠に出る文')
    w.deleteExt(2)
    push(changedNotice(1))
    await screen.findByText(T.DELETED_NOTICE)
    await logout(user)
    await login(user, 'taro')

    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    await settle()
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
    expect(readonlyBoxWith('枠に出る文')).toBeUndefined()
  })

  it('「編集中の文がありますが、読み込めませんでした」の枠（文つき）も、ログアウトで消える', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ messages: range(1, 120) })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    for (let i = 0; i < 3; i++) {
      const more = screen.queryByRole('button', { name: 'さらに古いメッセージを読み込む' })
      if (more === null) {
        break
      }
      await user.click(more)
      await waitFor(() => expect(w.count(/\?before=/)).toBe(i + 1))
      await settle()
    }
    const box = await startEdit(user, rowWith('本文5'))
    await replaceText(user, box, '枠の中の古い文')
    w.on(ONE(5), server500)
    await reload()
    await screen.findByText(T.NOT_LOADED)

    await logout(user)
    w.overrides = {}
    await login(user, 'taro')

    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    await settle()
    expect(screen.queryByText(T.NOT_LOADED)).not.toBeInTheDocument()
    expect(readonlyBoxWith('枠の中の古い文')).toBeUndefined()
    expect(editingRow()).toBeUndefined()
  })

  it('自分で押していない（ログインが切れた）ときは消えない：ログインし直すと、編集中の文が残っている', async () => {
    const user = userEvent.setup()
    const w = await open()

    const box = await startEdit(user, rowWith('本文2'))
    await replaceText(user, box, '切れても残る文')
    // 別の理由でログインが切れた（サーバーが覚えていた人がいなくなった）。次の確かめで、ログインの画面になる。
    w.me = null
    await returnToTab()
    await screen.findByRole('heading', { name: 'ログイン' })
    await login(user, 'taro')

    await waitFor(() => expect(editingRow()).toBeDefined())
    expect(editBoxOf(editingRow() as HTMLElement)).toHaveValue('切れても残る文')
  })
})

