import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { connect, networkDown, push, server500 } from './test/editWorld.tsx'
import { browserBack, currentLocation, json, renderApp, returnToTab } from './test/helpers.tsx'
import { passTime, pressOn, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import {
  CHANGED,
  REPLIES,
  T,
  actionButton,
  closeButton,
  expectReplies,
  findReplyBox,
  findReplyRowWith,
  findThreadColumn,
  gate,
  jiroUser,
  mainItems,
  mainRowWith,
  makeThreadWorld,
  noticeOf,
  openThread,
  queryThinInThread,
  queryThreadColumn,
  readonlyBoxWith,
  rep,
  replyBodies,
  replyBox,
  replyRowWith,
  replyRows,
  replySendButton,
  sendReply,
  settle,
  taroUser,
  thinInThread,
  threadColumn,
  trange,
  typeReply,
  type TMsg,
  type User,
} from './test/threadWorld.tsx'

// 「かたまり 8：スレッド（返信）」の画面のテスト（その 2：ほかの画面との行き違い・つなぎ直し・2 回押し・送れなかったとき・書きかけ・ログアウト）。
// 根拠は設計書だけ：features.md の 2.1（message_changed。Q-93・Q-114）、F-14「ほかの画面へ届ける」「返信の書きかけ」「会話が使えなくなったとき」、
// F-11「書きかけを覚える場所」「送れなかったとき」「薄いメッセージが残っている間に…」、F-13「編集中の文」、
// F-02「ログアウトで、ブラウザに覚えたものを消す（Q-67）」「送れていないメッセージがあるとき（Q-68）」「ログアウトを待っている間（Q-72）」。
// 作った側のプログラムは見ていない。全マス表は threads.test.tsx の先頭の表（SYN-* は、この中の表の記号）。
//
// 表の SYN-*（出来事 × 状況 → 結果）
//   ほかの人が返信（message_changed だけ。message の知らせなし）：列を開いている → 返信が出て本流の数も変わる／列を閉じている → 本流の数だけ変わる（スレッドは聞かない）／別の親 → 開いているスレッドは取り直さない
//   ほかで返信が直された・消された：列を開いている → 置き換わる／外れる。親の数は直しでは変わらず、消しでは減る
//   線がつながり直した（hello・resync）・タブに戻った：切れている間の返信が出る
//   取り直しに失敗：間を空けてもう一度聞く
//   2 回押し・同じ合言葉の 2 回目：返信は 1 つ
//   送れなかった返信：会話を移って戻る・読み込み直し → 「送れませんでした」の形で残る
//   書きかけ：親ごと・本流と別。ほかのスレッド・ほかの会話・読み込み直しで残る。送れたら空。ログアウトで消える
//   編集中の返信の文：親ごとに残る。ほかで直された・消された → 本流と同じ知らせ。ログアウトで消える
//   ログアウト：送れていない返信があると確かめ／待っている間は送れない
//   チャンネルが消された：書きかけの返信が、削除の知らせの枠に出る

const POST_KEY = 'POST /api/workspaces/3/conversations/7/messages'
const CONFLICT = 'ほかの画面で、この文に直されています。このまま保存すると、置き換わります。'
const LOGOUT_CONFIRM = '送れていないメッセージがあります。ログアウトすると消えます。'
const LOGOUT_BUSY = 'ログアウトしています。この間は、メッセージを送れません。'
const AFTER_MAIN = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?after=/

let scrollIntoView = vi.fn()

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  scrollIntoView = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView })
})

afterEach(() => {
  unwatchPresses()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

function base(): TMsg[] {
  return [...trange(1, 3), rep(1001, 2), rep(1002, 2)]
}

async function open(opts: { messages?: TMsg[]; path?: string; isOwner?: boolean; cid?: number } = {}) {
  const w = makeThreadWorld({ messages: opts.messages ?? base(), isOwner: opts.isOwner, cid: opts.cid })
  renderApp(opts.path ?? '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return w
}

// 開いて、線をつないで、落ち着くまで待つ。
async function openLive(user: User, opts: { messages?: TMsg[]; text?: string } = {}) {
  const w = await open({ messages: opts.messages })
  await connect()
  await settle()
  await openThread(user, mainRowWith(opts.text ?? '本文2'))
  await findThreadColumn()
  return w
}

async function reloadAt(path: string) {
  cleanup()
  resetOutboxInFlight()
  renderApp(path)
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
}

async function goTo(user: User, name: 'general' | 'random') {
  await user.click(await screen.findByRole('link', { name: new RegExp(name) }))
  await screen.findByRole('heading', { name: `# ${name}` })
}

async function closeThread(user: User) {
  await user.click(closeButton())
  await waitFor(() => expect(queryThreadColumn()).toBeNull())
}

async function startReplyEdit(user: User, row: HTMLElement) {
  await user.click(await actionButton(user, row, '編集'))
  return within(row).findByRole('textbox')
}

async function replaceText(user: User, box: HTMLElement, text: string) {
  await user.clear(box)
  await user.type(box, text)
}

// そのタブに覚えたもの（sessionStorage・localStorage）のどこかに、この文があるか。
function storedAnywhere(text: string): boolean {
  return [window.sessionStorage, window.localStorage].some((s) => Object.keys(s).some((k) => (s.getItem(k) ?? '').includes(text) || k.includes(text)))
}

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
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
}

// ---- SYN-1：ほかの画面からの返信（message_changed だけで届く） ----

describe('SYN-1：ほかの画面からの返信は message_changed だけで届く（2.1・F-14「ほかの画面へ届ける」・Q-114）', () => {
  it('列を開いている：返信が列に出て、本流の「返信 〇〇 件」も増える。本流の通し番号の取り直し（after=）は動かない', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])
    const mainReads = w.count(AFTER_MAIN)

    w.replyExt(2, 'ほかからの返信')
    push(noticeOf(w))

    expect(await findReplyRowWith('ほかからの返信')).toBeInTheDocument()
    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 3 件/ })).toBeInTheDocument())
    expect(w.count(AFTER_MAIN)).toBe(mainReads)
    // 本流には、返信の本文は出ない。
    expect(mainItems().some((li) => (li.textContent ?? '').includes('ほかからの返信'))).toBe(false)
  })

  it('列を閉じている：本流の数と「最後の返信」だけが変わる。スレッドは聞きにいかない', async () => {
    const w = await open({ messages: trange(1, 3) })
    await connect()
    await settle()
    expect(mainRowWith('本文2')).not.toHaveTextContent('最後の返信')

    w.replyExt(2, '最初の返信')
    push(noticeOf(w))

    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())
    expect(mainRowWith('本文2')).toHaveTextContent('最後の返信')
    expect(w.callsTo(REPLIES)).toHaveLength(0)
  })

  it('別の親（3 番）への返信：本流の 3 番の数だけが変わり、開いている 2 番のスレッドは取り直さない', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])
    const before = w.callsTo(REPLIES).length

    w.replyExt(3, '三番への返信')
    push(noticeOf(w))

    await waitFor(() => expect(within(mainRowWith('本文3')).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())
    await settle()
    expect(w.callsTo(REPLIES)).toHaveLength(before)
    expect(replyBodies()).toEqual(['返信1001', '返信1002'])
  })

  it('同じ知らせが 2 回届いても、返信は 1 つ', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])

    w.replyExt(2, '一度だけ')
    push(noticeOf(w))
    push(noticeOf(w))
    await findReplyRowWith('一度だけ')
    await settle()

    expect(replyRows().filter((li) => (li.textContent ?? '').includes('一度だけ'))).toHaveLength(1)
  })

  it('ほかの会話の知らせでは、何も変えない（スレッドも本流も取り直さない）', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])
    const before = { replies: w.callsTo(REPLIES).length, changed: w.callsTo(CHANGED).length }

    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 5 })
    await settle()

    expect(w.callsTo(REPLIES)).toHaveLength(before.replies)
    expect(w.callsTo(CHANGED)).toHaveLength(before.changed)
  })

  it('返信が（ほかで）直された：列の返信が置き換わり、「（編集済み）」が出る。親の「返信 2 件」は変わらない', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])

    w.editExt(1001, 'ほかで直した返信')
    push(noticeOf(w))

    expect(await findReplyRowWith('ほかで直した返信')).toHaveTextContent(T.EDITED)
    expect(replyRowWith('返信1002')).not.toHaveTextContent(T.EDITED)
    expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument()
  })

  it('返信が（ほかで）消された：列から外れ、本流の数が減る', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])

    w.deleteExt(1001)
    push(noticeOf(w))

    await expectReplies(['返信1002'])
    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())
  })
})

// ---- SYN-2：つなぎ直し・タブに戻った・取り直しの失敗 ----

describe('SYN-2：つなぎ直し・タブに戻った（2.1「知らせを受けた画面」「取り直しに失敗したとき」）', () => {
  it('resync：切れている間に入った返信が、列に出て、本流の数も変わる', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])

    w.replyExt(2, '切れている間の返信')
    push({ type: 'resync' })

    expect(await findReplyRowWith('切れている間の返信')).toBeInTheDocument()
    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 3 件/ })).toBeInTheDocument())
  })

  it('hello（つながり直し）でも同じ', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])

    w.replyExt(2, 'つなぎ直しで届く')
    await connect()

    expect(await findReplyRowWith('つなぎ直しで届く')).toBeInTheDocument()
  })

  it('タブに戻ったときも同じ', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])

    w.replyExt(2, 'タブに戻って届く')
    await returnToTab()

    expect(await findReplyRowWith('タブに戻って届く')).toBeInTheDocument()
  })

  it('取り直しに失敗しても、出ている返信は変えず、間を空けてもう一度聞いて、出る', { timeout: 15_000 }, async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])
    let failed = 0
    w.on('GET /api/workspaces/3/conversations/7/messages', () => (failed++ < 1 ? server500(undefined) : undefined))

    w.replyExt(2, 'あとから出る返信')
    push(noticeOf(w))
    await waitFor(() => expect(failed).toBeGreaterThan(0))
    expect(replyBodies()).toEqual(['返信1001', '返信1002'])

    expect(await screen.findByText('あとから出る返信', undefined, { timeout: 8000 })).toBeInTheDocument()
  })
})

// ---- SYN-3：2 回押し・同じ合言葉の 2 回目 ----

describe('SYN-3：2 回押し・同じ合言葉の 2 回目（C-04・F-14「ほかの画面へ届ける」）', () => {
  it('送った返信が、返事より先に知らせ（取り直し）で届いた：薄いメッセージは消えて返信は 1 つ。あとから返事が届いても 1 つのまま', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await connect()
    await settle()
    const g = gate()
    w.on(POST_KEY, g.handler)
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '先に届いた')
    await waitFor(() => expect(w.posts()).toHaveLength(1))

    // サーバーは、返信を入れていた（自分のものには合言葉が付く）。返事はまだ。
    const key = (w.posts()[0] as { client_key: string }).client_key
    const r = w.replyExt(2, '先に届いた', taroUser)
    ;(w.find(r.id) as TMsg).client_key = key
    push(noticeOf(w))

    await waitFor(() => expect(queryThinInThread()).toBeNull())
    expect(replyRows().filter((li) => (li.textContent ?? '').includes('先に届いた'))).toHaveLength(1)
    g.open()
    await settle()
    expect(replyRows().filter((li) => (li.textContent ?? '').includes('先に届いた'))).toHaveLength(1)
    expect(w.msgs.filter((m) => m.parent_id === 2)).toHaveLength(1)
  })

  it('じつは届いていた：返事が来ず「送れませんでした」→「もう一度送る」で、同じ合言葉の 2 回目。返信は 1 つだけ（2 つにならない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, (body) => {
      if (++n > 1) {
        return undefined
      }
      // 入れたのに、返事が届かない。
      const b = body as { body: string; client_key: string }
      const r = w.replyExt(2, b.body, taroUser)
      ;(w.find(r.id) as TMsg).client_key = b.client_key
      return networkDown(undefined)
    })
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, 'じつは届いた')
    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())

    await user.click(within(thinInThread()).getByRole('button', { name: 'もう一度送る' }))

    await findReplyRowWith('じつは届いた')
    await waitFor(() => expect(queryThinInThread()).toBeNull())
    expect(replyRows()).toHaveLength(1)
    expect(w.msgs.filter((m) => m.parent_id === 2)).toHaveLength(1)
    expect(w.posts()).toHaveLength(2)
    expect(w.posts()[1]?.client_key).toBe(w.posts()[0]?.client_key)
  })

  it('自分で送った返信の知らせが届いても、列に 2 つ並ばない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '自分の返信')
    await findReplyRowWith('自分の返信')

    push(noticeOf(w))
    push(noticeOf(w))
    await settle()

    expect(replyRows().filter((li) => (li.textContent ?? '').includes('自分の返信'))).toHaveLength(1)
    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())
  })
})

// ---- SYN-4：送れなかった返信が残る ----

describe('SYN-3b：続けて押した 2 回目の覚えは、「戻る」では忘れない（docs/matrix-double-press.md の K7）', () => {
  it('スレッドを開く →「戻る」→ 0.5 秒以内に同じ場所を押す：そこに来た別の行のスレッドは開かない。0.5 秒を過ぎたら開く', async () => {
    const PLACE = { clientX: 300, clientY: 250 }
    const replyButton = (text: string) => within(mainRowWith(text)).getByRole('button', { name: 'スレッドで返信' })
    watchPresses()
    await open()
    await pressOn(replyButton('本文2'), PLACE)
    await findThreadColumn()
    passTime(100)
    await browserBack()
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    passTime(100)
    await pressOn(replyButton('本文3'), PLACE)
    await settle()
    expect(queryThreadColumn()).toBeNull()
    expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
    passTime(501)
    await pressOn(replyButton('本文3'), PLACE)
    await findThreadColumn()
    await waitFor(() => expect(currentLocation()).toContain('thread=3'))
  })
})

describe('SYN-4：送れなかった返信は、会話を移っても読み込み直しても残る（F-11「薄いメッセージが残っている間に…」・F-14「返信の書きかけ」）', () => {
  it('ほかの会話へ移って戻り、同じスレッドを開くと、「送れなかったメッセージ」が残っている。「もう一度送る」で送れる', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, (b, s) => (++n === 1 ? networkDown(b, s) : undefined))
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '残る返信')
    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())

    await goTo(user, 'random')
    await goTo(user, 'general')
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
    await openThread(user, mainRowWith('本文2'))

    const thin = await within(threadColumn()).findByRole('listitem', { name: '送れなかったメッセージ' })
    expect(within(thin).getByText('残る返信')).toBeInTheDocument()
    await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))
    await findReplyRowWith('残る返信')
    await waitFor(() => expect(queryThinInThread()).toBeNull())
    expect(w.msgs.filter((m) => m.parent_id === 2)).toHaveLength(1)
  })

  it('読み込み直しても（?thread つきの場所を開き直しても）、「送れませんでした」の形で残り、同じ合言葉で送り直せる', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, (b, s) => (++n === 1 ? networkDown(b, s) : undefined))
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '読み込み直しても残る')
    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())
    const firstKey = w.posts()[0]?.client_key

    await reloadAt(currentLocation())
    await findThreadColumn()
    const thin = await within(threadColumn()).findByRole('listitem', { name: '送れなかったメッセージ' })
    await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))

    await findReplyRowWith('読み込み直しても残る')
    expect(w.posts()[1]?.client_key).toBe(firstKey)
    expect(w.posts()[1]?.parent_id).toBe(2)
  })

  it('別の親（3 番）のスレッドには、2 番の送れなかった返信は出ない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    w.on(POST_KEY, networkDown)
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '二番の返信')
    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())

    await openThread(user, mainRowWith('本文3'))

    await waitFor(() => expect(currentLocation()).toContain('thread=3'))
    expect(screen.queryByText('二番の返信')).not.toBeInTheDocument()
    expect(queryThinInThread()).toBeNull()
  })
})

// ---- SYN-5：書きかけは親ごと ----

describe('SYN-5：返信の書きかけは、親ごと・本流とは別に残る（F-14「返信の書きかけ」・F-11「書きかけを覚える場所」）', () => {
  it('閉じて開き直しても、同じ親のスレッドには書きかけが残っている', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '2 番の書きかけ')
    await closeThread(user)

    await openThread(user, mainRowWith('本文2'))

    expect(await findReplyBox()).toHaveValue('2 番の書きかけ')
  })

  it('別のスレッド（3 番）には出ない。それぞれの書きかけが、行き来しても混ざらない', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '二番用')
    await openThread(user, mainRowWith('本文3'))
    await waitFor(() => expect(currentLocation()).toContain('thread=3'))
    expect(await findReplyBox()).toHaveValue('')
    await typeReply(user, '三番用')

    await openThread(user, mainRowWith('本文2'))
    await waitFor(() => expect(currentLocation()).toContain('thread=2'))
    await waitFor(() => expect(replyBox()).toHaveValue('二番用'))
    await openThread(user, mainRowWith('本文3'))
    await waitFor(() => expect(replyBox()).toHaveValue('三番用'))
  })

  it('ほかの会話へ移って戻っても、読み込み直しても残る', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '移っても残る')

    await goTo(user, 'random')
    await goTo(user, 'general')
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
    await openThread(user, mainRowWith('本文2'))
    expect(await findReplyBox()).toHaveValue('移っても残る')

    await reloadAt('/w/3/c/7?thread=2')
    expect(await findReplyBox()).toHaveValue('移っても残る')
  })

  it('本流の書きかけと混ざらない：本流の入力欄と返信の入力欄は、それぞれ自分の文のまま（読み込み直しても）', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '本流の文')
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '返信の文')

    await reloadAt('/w/3/c/7?thread=2')

    expect(await findReplyBox()).toHaveValue('返信の文')
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('本流の文')
  })

  it('返信が送れたら、その親の書きかけは空になる（開き直しても出ない）', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, 'おくった')
    await findReplyRowWith('おくった')
    await closeThread(user)

    await openThread(user, mainRowWith('本文2'))

    expect(await findReplyBox()).toHaveValue('')
    expect(storedAnywhere('おくった')).toBe(false)
  })

  it('直さないと送れない断り（422）の文は、読み込み直しても理由と一緒に残り、入力欄に戻したあとも、読み込み直して残る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    let n = 0
    w.on(POST_KEY, () =>
      ++n === 1 ? json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージは 4,000 文字までにしてください' } }) : undefined,
    )
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '断られる文')
    expect(await within(threadColumn()).findByText('メッセージは 4,000 文字までにしてください')).toBeInTheDocument()

    await reloadAt('/w/3/c/7?thread=2')
    expect(await findReplyBox()).toHaveValue('')
    expect(await within(threadColumn()).findByText('メッセージは 4,000 文字までにしてください')).toBeInTheDocument()
    await user.click(within(threadColumn()).getByRole('button', { name: '入力欄に戻す' }))
    await reloadAt('/w/3/c/7?thread=2')

    expect(await findReplyBox()).toHaveValue('断られる文')
    expect(await within(threadColumn()).findByText('メッセージは 4,000 文字までにしてください')).toBeInTheDocument()
  })
})

// ---- SYN-6：編集中の返信の文 ----

describe('SYN-6：編集中の返信の文（F-13「編集中の文」・F-14「返信の書きかけ」「返信でできること」・Q-121）', () => {
  const mine = () => [...trange(1, 3), rep(1001, 2, { user: taroUser }), rep(1002, 3, { user: taroUser })]

  it('スレッドを閉じて開き直しても、読み込み直しても、編集の欄がその文のまま開く。別の親（3 番）のスレッドでは開かない', async () => {
    const user = userEvent.setup()
    await open({ messages: mine() })
    await openThread(user, mainRowWith('本文2'))
    const row = await findReplyRowWith('返信1001')
    const box = await startReplyEdit(user, row)
    await replaceText(user, box, '直している途中')
    await closeThread(user)

    await openThread(user, mainRowWith('本文2'))
    await waitFor(() => expect(within(threadColumn()).getByDisplayValue('直している途中')).toBeInTheDocument())

    await reloadAt('/w/3/c/7?thread=2')
    await waitFor(() => expect(within(threadColumn()).getByDisplayValue('直している途中')).toBeInTheDocument())

    await openThread(user, mainRowWith('本文3'))
    await findReplyRowWith('返信1002')
    expect(screen.queryByDisplayValue('直している途中')).not.toBeInTheDocument()
  })

  it('編集を始めたあと、ほかで直されていた：保存すると断られ、欄は閉じず、「ほかの画面で、この文に直されています。…」と今の本文が出る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: mine() })
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    const row = await findReplyRowWith('返信1001')
    const box = await startReplyEdit(user, row)
    await replaceText(user, box, '自分の直し')
    w.editExt(1001, 'ほかで先に直された')
    await user.click(within(row).getByRole('button', { name: '保存' }))

    expect(await within(threadColumn()).findByText(CONFLICT)).toBeInTheDocument()
    expect(readonlyBoxWith('ほかで先に直された')).toBeDefined()
    expect(box).toHaveValue('自分の直し')
  })

  it('編集中の返信が、ほかで消された：欄が閉じ、「このメッセージは削除されました。書いていた文がありました。…」と、その文と「閉じる」が出る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: mine() })
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    const box = await startReplyEdit(user, await findReplyRowWith('返信1001'))
    await replaceText(user, box, '書いていた返信の直し')
    w.deleteExt(1001)
    push(noticeOf(w))

    expect(await screen.findByText(T.DELETED_NOTICE)).toBeInTheDocument()
    expect(readonlyBoxWith('書いていた返信の直し')).toBeDefined()
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
    await expectReplies([])
  })
})

// ---- SYN-7：ログアウト ----

describe('SYN-7：ログアウトで、返信の書きかけ・編集中の文・知らせの枠が消える（F-02・Q-67・Q-68・Q-72）', () => {
  it('自分で「ログアウト」を押すと、返信の書きかけは消える。同じ人がログインし直して同じスレッドを開いても、空', async () => {
    const user = userEvent.setup()
    await open({ messages: trange(1, 3) })
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, 'ログアウトで消える返信')
    await settle()
    // 覚えていることの確かめ（覚えていなければ、下の「消えた」が意味を持たない）。
    expect(storedAnywhere('ログアウトで消える返信')).toBe(true)

    await logout(user)
    expect(storedAnywhere('ログアウトで消える返信')).toBe(false)
    await login(user, 'taro')
    await openThread(user, mainRowWith('本文2'))

    expect(await findReplyBox()).toHaveValue('')
    expect(screen.queryByDisplayValue('ログアウトで消える返信')).not.toBeInTheDocument()
  })

  it('編集中の返信の文も、ログアウトで消える', async () => {
    const user = userEvent.setup()
    await open({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })] })
    await openThread(user, mainRowWith('本文2'))
    const box = await startReplyEdit(user, await findReplyRowWith('返信1001'))
    await replaceText(user, box, 'ログアウトで消える直し')
    await settle()
    expect(storedAnywhere('ログアウトで消える直し')).toBe(true)

    await logout(user)
    await login(user, 'taro')

    expect(storedAnywhere('ログアウトで消える直し')).toBe(false)
    await openThread(user, mainRowWith('本文2'))
    await findReplyRowWith('返信1001')
    expect(screen.queryByDisplayValue('ログアウトで消える直し')).not.toBeInTheDocument()
  })

  it('「書いていた文がありました」の知らせの枠（返信の文つき）も、ログアウトで消える。ログインし直しても出ない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '枠に出る返信')
    w.deleteExt(2)
    await user.click(replySendButton())
    await screen.findByText(T.DELETED_NOTICE)
    expect(storedAnywhere('枠に出る返信')).toBe(true)

    await logout(user)
    await login(user, 'taro')
    await settle()

    expect(storedAnywhere('枠に出る返信')).toBe(false)
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
    expect(readonlyBoxWith('枠に出る返信')).toBeUndefined()
  })

  it('送れなかった返信（薄いメッセージ）があるときは、ログアウトの前に確かめる。「キャンセル」なら何もしない。「ログアウトする」で、返信は消える', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    w.on(POST_KEY, networkDown)
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '送れていない返信')
    await waitFor(() => expect(within(thinInThread()).getByRole('alert')).toBeInTheDocument())

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByText(LOGOUT_CONFIRM)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.queryByText(LOGOUT_CONFIRM)).not.toBeInTheDocument()
    expect(w.count(/^POST \/api\/logout/)).toBe(0)
    expect(thinInThread()).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'ログアウト' }))
    await user.click(await screen.findByRole('button', { name: 'ログアウトする' }))
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(storedAnywhere('送れていない返信')).toBe(false)
  })

  it('ログアウトの返事を待っている間は、返信の「送信」を押せず、理由が出る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: trange(1, 3) })
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '待っている間の返信')
    const g = gate()
    w.on('POST /api/logout', g.handler)

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    await waitFor(() => expect(screen.getAllByText(LOGOUT_BUSY).length).toBeGreaterThan(0))
    expect(replySendButton()).toBeDisabled()
    g.open()
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(w.posts()).toHaveLength(0)
  })
})

// ---- SYN-8：会話が使えなくなったとき ----

describe('SYN-8：チャンネルが削除されたとき、返信の書きかけも知らせの枠に出る（F-14「会話が使えなくなったとき」・Q-65）', () => {
  it('開いているスレッドの会話が削除された：列は閉じ、「#random は削除されました」の枠に、書きかけの返信（選んでコピーできる）が出る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [...trange(1, 3), rep(1001, 2)], cid: 8, path: '/w/3/c/8' })
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '消える前の返信')

    w.removeChannel(8)
    push({ type: 'channels', workspace_id: 3 })
    push(noticeOf(w))

    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitFor(() => expect(readonlyBoxWith('消える前の返信')).toBeDefined())
  })
})

// ---- SYN-9：親が消されたあとの行き違い ----

describe('SYN-9：親・返信の消され方の行き違い（F-14「同時」・Q-116）', () => {
  it('列を開いている間に、返信が先に入ってから親が消された：親は「削除されました」で返信が残り、入力欄も残る', async () => {
    const user = userEvent.setup()
    const w = await openLive(user, { messages: trange(1, 3) })

    w.replyExt(2, '先に入った返信')
    w.deleteExt(2)
    push(noticeOf(w))

    await findReplyRowWith('先に入った返信')
    await waitFor(() => expect(within(threadColumn()).getByText(T.PARENT_DELETED)).toBeInTheDocument())
    expect(within(threadColumn()).getByRole('textbox', { name: '返信' })).toBeInTheDocument()
    await waitFor(() => expect(within(mainRowWith(T.PARENT_DELETED)).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument())
  })

  it('親が消されたあと、残っていた最後の返信も消された：列は「このメッセージは削除されました。」になり、入力欄が消え、本流から外れる', async () => {
    const user = userEvent.setup()
    const w = await openLive(user)
    await expectReplies(['返信1001', '返信1002'])

    w.deleteExt(2)
    push(noticeOf(w))
    await waitFor(() => expect(within(threadColumn()).getByText(T.PARENT_DELETED)).toBeInTheDocument())
    w.deleteExt(1001)
    w.deleteExt(1002)
    push(noticeOf(w))

    await waitFor(() => expect(within(threadColumn()).getByText(T.PARENT_DELETED_DOT)).toBeInTheDocument())
    expect(within(threadColumn()).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
    await waitFor(() => expect(mainItems().some((li) => (li.textContent ?? '').includes(T.PARENT_DELETED))).toBe(false))
  })

  it('ほかの人（次郎）が、親の返信を送っていて、自分も同時に返信：どちらも出て、親の数は 2 つ増える', async () => {
    const user = userEvent.setup()
    const w = await openLive(user, { messages: trange(1, 3) })

    await sendReply(user, '自分の返信')
    w.replyExt(2, '次郎の返信', jiroUser)
    await findReplyRowWith('自分の返信')
    push(noticeOf(w))

    await findReplyRowWith('次郎の返信')
    await waitFor(() => expect(within(mainRowWith('本文2')).getByRole('button', { name: /^返信 2 件/ })).toBeInTheDocument())
    expect(replyBodies()).toEqual([])
    expect(replyRows()).toHaveLength(2)
  })
})
