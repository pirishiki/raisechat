import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { connect, networkDown, push, server500 } from './test/editWorld.tsx'
import { allowFocusLoss } from './test/focusWatch.ts'
import { currentLocation, json, renderApp } from './test/helpers.tsx'
import { freezeNow, freezeWhen } from './test/frozenOpen.ts'
import { jumpTo, pressBack } from './test/LocationProbe.tsx'
import {
  T,
  actionButton,
  closeButton,
  findMainRowWith,
  findReplyBox,
  findReplyRowWith,
  gate,
  mainItems,
  mainRowWith,
  makeThreadWorld,
  mainSeqs,
  noticeOf,
  openThread,
  openThreadByCount,
  queryThreadColumn,
  readonlyBoxWith,
  rep,
  replyBox,
  replyRows,
  sendReply,
  settle,
  taroUser,
  trange,
  typeReply,
  type TMsg,
  type User,
} from './test/threadWorld.tsx'

// 「かたまり 8：スレッド（返信）」の画面のテスト（レビューで見つかった行き違いの分）。
// 根拠は設計書だけ：features.md の F-14「親が消えたあとの返信（Q-116・Q-125）」「スレッドの列を開いたまま、読み込み直したとき（Q-117）」、
// screen-design.md の S-05「スレッドの列の細かいところ」、requirements.md の Q-113〜Q-125。作った側のプログラムは見ていない。
//
// 場面（RV-*）
//   RV-1 閉じたスレッドに書きかけ → 親（返信 0 件）が消された知らせ → 会話の列の上に知らせの枠。「閉じる」で消え、読み込み直しても出ない
//   RV-2 知らせなしで消されていた → 会話を開いたとき枠が出る。親が残る（または返信が残る）なら出ない
//   RV-3 閉じている間に送った返信が parent_deleted で断られた → 枠に出る
//   RV-4 返事待ちの返信は、親が消えた知らせでは枠に移らない。断られたとき（409）に出る。届いていた（返事が来た）なら出ず、2 つ並ばない
//   RV-5 自分で親を消した直前に、ほかの人の返信が入っていた → 本流に「削除されました」の形で戻り、列の入力欄・書きかけは動かない
//   RV-6 ブラウザの履歴（「閉じる」のあとの「戻る」で開き直さない）
//   RV-7 ?thread= の値が正の整数でないとき、列は開かず、本流はふつうに出る

const POST_KEY = 'POST /api/workspaces/3/conversations/7/messages'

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

async function open(opts: { messages?: TMsg[]; path?: string } = {}) {
  const w = makeThreadWorld({ messages: opts.messages ?? trange(1, 3) })
  renderApp(opts.path ?? '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return w
}

async function reloadAt(path: string) {
  cleanup()
  resetOutboxInFlight()
  renderApp(path)
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
}

async function closeThread(user: User) {
  await user.click(closeButton())
  await waitFor(() => expect(queryThreadColumn()).toBeNull())
}

// 閉じたあとフォーカスは「スレッドで返信」に戻る。その行がほかの人の操作で消えたときの行き先は RV-1c で確かめる。
// ほかの場面は知らせの枠を確かめたいので、先に本流の入力欄へ移しておく（フォーカスの動きを混ぜない）。
async function leaveFocus(user: User) {
  await user.click(screen.getByRole('textbox', { name: 'メッセージ' }))
}

async function goTo(user: User, name: 'general' | 'random') {
  await user.click(await screen.findByRole('link', { name: new RegExp(name) }))
  await screen.findByRole('heading', { name: `# ${name}` })
}

// 2 番のスレッドを開いて、返信を書きかけにして（送らない）、閉じる。
async function draftThenClose(user: User, text: string, textOfParent = '本文2') {
  await openThread(user, mainRowWith(textOfParent))
  await typeReply(user, text)
  await closeThread(user)
  await leaveFocus(user)
}

// 会話の列の上の知らせの枠（「このメッセージは削除されました。書いていた文がありました。…」）が、その文つきで出ている。
async function expectNoticeWith(text: string) {
  expect(await screen.findByText(T.DELETED_NOTICE)).toBeInTheDocument()
  await waitFor(() => expect(readonlyBoxWith(text)).toBeDefined())
  expect(readonlyBoxWith(text)).toHaveAccessibleName('書いていた文')
  expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
  // スレッドの列は閉じたまま（枠は会話の列の上に出る）。
  expect(queryThreadColumn()).toBeNull()
}

function expectNoNotice(text: string) {
  expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
  expect(readonlyBoxWith(text)).toBeUndefined()
}

// ---- RV-1：閉じたスレッドの書きかけが、親が消えた知らせで会話の列の枠に出る ----

describe('RV-1 閉じたスレッドの書きかけ × 親（返信 0 件）が消えた知らせ（F-14「親が消えたあとの返信」・Q-125）', () => {
  it('RV-1 書きかけのまま閉じる → ほかの人が親を消し、知らせが届く：会話の列の上に枠と文と「閉じる」。「閉じる」で消え、読み込み直しても出ない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    await draftThenClose(user, '閉じたあとの書きかけ')
    expectNoNotice('閉じたあとの書きかけ')

    w.deleteExt(2)
    push(noticeOf(w))

    await expectNoticeWith('閉じたあとの書きかけ')
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expectNoNotice('閉じたあとの書きかけ')

    await reloadAt('/w/3/c/7')
    await settle()
    expectNoNotice('閉じたあとの書きかけ')
  })

  // 作った側が足した場面（担当の報告で見つかった。F-13「押したものが消えるとき」の順：メッセージの枠 → 入力欄 → 会話の名前）。
  it('RV-1c 閉じてフォーカスが「スレッドで返信」に戻ったあと、その行がほかの人の操作で消えたら、フォーカスはメッセージの枠へ（迷子にしない）', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    await closeThread(user)
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('スレッドで返信'))

    w.deleteExt(2)
    push(noticeOf(w))

    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
    await waitFor(() => expect(screen.getByRole('region', { name: '会話のメッセージ' })).toHaveFocus())
  })

  it('RV-1b 書きかけがなければ（開いて閉じただけ）、親が消えても枠は出ない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    await closeThread(user)
    await leaveFocus(user)

    w.deleteExt(2)
    push(noticeOf(w))

    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
    expect(screen.queryByText(T.DELETED_NOTICE)).not.toBeInTheDocument()
  })
})

// ---- RV-2：知らせなしで消されていた（会話を開いたときに確かめる） ----

describe('RV-2 知らせなしで親が消されていた：会話を開いたときに確かめる（F-14・Q-125）', () => {
  it('RV-2a 読み込み直したとき：親が返信 0 件で消えていれば、同じ枠が会話の列の上に出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await draftThenClose(user, '知らせなしの書きかけ')

    // この会話を開いていない間に消された（知らせは届かない）。
    w.deleteExt(2)
    await reloadAt('/w/3/c/7')

    await expectNoticeWith('知らせなしの書きかけ')
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
  })

  it('RV-2b ほかの会話へ移っている間に消されて、戻ったとき：同じ枠が出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await draftThenClose(user, '移っている間に消された')
    await goTo(user, 'random')

    w.deleteExt(2)
    await goTo(user, 'general')
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))

    await expectNoticeWith('移っている間に消された')
  })

  it('RV-2c 親が消されていない：枠は出ず、スレッドを開くと書きかけが入力欄に残っている', async () => {
    const user = userEvent.setup()
    await open()
    await draftThenClose(user, 'まだある親の書きかけ')

    await reloadAt('/w/3/c/7')
    await settle()
    expectNoNotice('まだある親の書きかけ')

    await openThread(user, mainRowWith('本文2'))
    expect(await findReplyBox()).toHaveValue('まだある親の書きかけ')
  })

  it('RV-2d 親は消されたが返信が残っている：枠は出ず、「削除されました」の親の「返信 1 件」から開くと書きかけが残っている', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [...trange(1, 3), rep(1001, 2)] })
    await draftThenClose(user, '返信が残る親の書きかけ')

    w.deleteExt(2)
    await reloadAt('/w/3/c/7')
    await settle()
    expectNoNotice('返信が残る親の書きかけ')

    const row = await findMainRowWith(T.PARENT_DELETED)
    await openThreadByCount(user, row, 1)
    expect(await findReplyBox()).toHaveValue('返信が残る親の書きかけ')
  })
})

// ---- RV-3：閉じている間に送った返信が parent_deleted で断られた ----

describe('RV-3 閉じている間に送った返信が parent_deleted で断られた（F-14・Q-125）', () => {
  it('RV-3 返事を待つ間にスレッドを閉じ、親が消され、断られたら、その文が会話の列の枠に出る（黙って消えない）', async () => {
    const user = userEvent.setup()
    const w = await open()
    const g = gate()
    w.on(POST_KEY, g.handler)
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '断られる返信')
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    await closeThread(user)

    // 知らせは届かない。サーバーでは、返信が入る前に親が消された。
    w.deleteExt(2)
    g.open()

    await expectNoticeWith('断られる返信')
  })
})

// ---- RV-4：返事を待っている返信は、知らせでは枠に移らない ----

describe('RV-4 返事を待っている返信は、親が消えた知らせでは枠に移らない（F-14「返事を待っている送信は動かさず、送信の結果を待つ」）', () => {
  it('RV-4a 知らせが届いても枠は出ない。そのあと断られた（parent_deleted）とき、枠に出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    const g = gate()
    w.on(POST_KEY, g.handler)
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '返事待ちの返信')
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    await closeThread(user)
    await leaveFocus(user)

    w.deleteExt(2)
    push(noticeOf(w))
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
    await settle()
    // 返事待ちの間は、文は枠に移らない。
    expectNoNotice('返事待ちの返信')

    g.open()

    await expectNoticeWith('返事待ちの返信')
  })

  it('RV-4b 返事が来て送れていた：枠は出ず、同じ文が 2 つ並ばない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    const g = gate()
    // 先にサーバーは返信を入れ、そのあと親が消された（返信が残る）。返事だけが遅れる。
    w.on(POST_KEY, (body) => {
      const b = body as { body: string; client_key: string }
      const r = w.replyExt(2, b.body, taroUser)
      ;(w.find(r.id) as TMsg).client_key = b.client_key
      w.deleteExt(2)
      return g.handler(body)
    })
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '届いていた返信')
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    await closeThread(user)
    await leaveFocus(user)

    push(noticeOf(w))
    await settle()
    expectNoNotice('届いていた返信')

    g.open()
    await settle()
    expectNoNotice('届いていた返信')

    // 親は「削除されました」で返信が残る。開くと、同じ文は 1 つ。
    const row = await findMainRowWith(T.PARENT_DELETED)
    await openThreadByCount(user, row, 1)
    await findReplyRowWith('届いていた返信')
    expect(replyRows().filter((li) => (li.textContent ?? '').includes('届いていた返信'))).toHaveLength(1)
    expect(w.msgs.filter((m) => m.parent_id === 2)).toHaveLength(1)
    expect(replyBox()).toHaveValue('')
  })
})

// ---- RV-5：自分で消した直前に、ほかの人の返信が入っていた ----

describe('RV-5 自分で親を消した直前に、ほかの人の返信が入っていた（F-14「自分で消した直後の画面の形は…サーバーから届いた形で決める」）', () => {
  it('RV-5a 本流：消したあと、サーバーの形が届くと「削除されました」の行で残り、「返信 1 件」から開ける', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    // 自分の画面はまだ知らない返信が入っていた。
    w.replyExt(2, '直前に入った返信')

    await user.click(await actionButton(user, mainRowWith('本文2'), '削除'))
    await user.click(await screen.findByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.find(2)?.deleted).toBe(true))
    push(noticeOf(w))

    const row = await findMainRowWith(T.PARENT_DELETED)
    expect(within(row).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument()
    expect(mainSeqs()).toEqual([1, 3])

    await openThreadByCount(user, row, 1)
    await findReplyRowWith('直前に入った返信')
  })

  it('RV-5b スレッドの列を開いていた：入力欄は消えず、書きかけも知らせの枠に移らない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    await typeReply(user, '列の書きかけ')
    w.replyExt(2, '直前に入った返信')

    await user.click(await actionButton(user, mainRowWith('本文2'), '削除'))
    await user.click(await screen.findByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.find(2)?.deleted).toBe(true))
    push(noticeOf(w))

    await findMainRowWith(T.PARENT_DELETED)
    await findReplyRowWith('直前に入った返信')
    await settle()
    expect(replyBox()).toHaveValue('列の書きかけ')
    expectNoNotice('列の書きかけ')
    expect(queryThreadColumn()).not.toBeNull()
  })
})

// ---- RV-6：ブラウザの履歴 ----

describe('RV-6 ブラウザの履歴（F-14 スレッドの列を開いたまま、読み込み直したとき・Q-117）', () => {
  it('RV-6a 「スレッドで返信」で開く →「閉じる」→「戻る」：スレッドは開き直さない（場所に ?thread= が付かない）', async () => {
    const user = userEvent.setup()
    await open()
    await openThread(user, mainRowWith('本文2'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=2'))

    await closeThread(user)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    act(() => pressBack())
    await settle()

    expect(queryThreadColumn()).toBeNull()
    expect(currentLocation()).not.toContain('thread=')
  })

  it('RV-6b 開いたまま別の親のスレッドへ移る →「閉じる」→「戻る」：前のスレッドは開かない', async () => {
    const user = userEvent.setup()
    await open()
    await openThread(user, mainRowWith('本文2'))
    await openThread(user, mainRowWith('本文3'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=3'))

    await closeThread(user)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    act(() => pressBack())
    await settle()

    expect(queryThreadColumn()).toBeNull()
    expect(currentLocation()).not.toContain('thread=')
  })

  it('RV-6c リンク（?thread=2 の場所）から開いて「閉じる」：場所は /w/3/c/7 になる', async () => {
    const user = userEvent.setup()
    await open({ path: '/w/3/c/7?thread=2' })
    await screen.findByRole('heading', { name: 'スレッド' })

    await closeThread(user)

    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })
})

// ---- RV-8：差分の再レビューで見つかった場面（作った側が足した。F-14「スレッドの列を閉じているとき」・Q-117 の履歴） ----

describe('RV-8 閉じたスレッドの文が隠れたままにならない・履歴で飛んだあとの「閉じる」', () => {
  const REPLIES_2 = 'GET /api/workspaces/3/conversations/7/messages/2/replies'

  it('RV-8a スレッドを開いている間（列が読み込めずにいる）に親が消され、閉じたら、文が会話の列の枠に出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    await draftThenClose(user, '列が読めない間の書きかけ')
    let failing = true
    w.on(REPLIES_2, (b, s) => (failing ? server500(b, s) : undefined))
    await openThread(user, mainRowWith('本文2'))
    await screen.findByText(T.LOAD_FAILED)

    w.deleteExt(2)
    push(noticeOf(w))
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
    failing = false
    await closeThread(user)

    await expectNoticeWith('列が読めない間の書きかけ')
  })

  it('RV-8b 開いたときの確かめが聞けなかった（通信）：間を空けてもう一度聞き、消えていれば枠が出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await draftThenClose(user, '確かめが失敗した書きかけ')
    w.deleteExt(2)
    let n = 0
    w.on(REPLIES_2, (b, s) => (++n === 1 ? networkDown(b, s) : undefined))

    await reloadAt('/w/3/c/7')

    await waitFor(() => expect(n).toBeGreaterThanOrEqual(2), { timeout: 5000 })
    await expectNoticeWith('確かめが失敗した書きかけ')
  })

  it('RV-8c 閉じたスレッドへの返事待ちの送信が、届かずに終わり、親は消えていた：その文が枠に出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    let release: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    w.on(POST_KEY, async () => {
      await wait
      throw new TypeError('Failed to fetch')
    })
    await openThread(user, mainRowWith('本文2'))
    await sendReply(user, '届かなかった返信')
    await waitFor(() => expect(w.posts()).toHaveLength(1))
    await closeThread(user)
    await leaveFocus(user)

    w.deleteExt(2)
    push(noticeOf(w))
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
    await settle()
    expectNoNotice('届かなかった返信')

    release()

    await expectNoticeWith('届かなかった返信')
  })

  it('RV-8d 開いたあと、履歴のメニューで別のスレッドの場所へ直接飛んでから「閉じる」：前のスレッドへ戻らず、会話の場所になる', async () => {
    const user = userEvent.setup()
    await open()
    await openThread(user, mainRowWith('本文2'))
    act(() => jumpTo('/w/3/c/7?thread=3'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=3'))
    await screen.findByRole('heading', { name: 'スレッド' })

    await closeThread(user)

    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(queryThreadColumn()).toBeNull()
  })

  it('RV-8e 何もない所を押して一覧を離れたあと、前にフォーカスのあった行がほかの人の操作で消えても、フォーカスを一覧へ取り戻さない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    await openThread(user, mainRowWith('本文2'))
    await closeThread(user)
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('スレッドで返信'))
    // 何もない所を押す（フォーカスはページ全体へ落ちる）。人が自分で外したので、見張りの迷子には数えない（focusScenes の表）。
    allowFocusLoss('人が自分でフォーカスを外したあとに、その行がほかの人の操作で消えた（再レビュー N-3）')
    await user.click(document.body)
    ;(document.activeElement as HTMLElement | null)?.blur()

    w.deleteExt(2)
    push(noticeOf(w))
    await waitFor(() => expect(mainSeqs()).toEqual([1, 3]))
    await settle()

    expect(screen.getByRole('region', { name: '会話のメッセージ' })).not.toHaveFocus()
  })

  // ---- 再レビュー 2 回目で見つかった場面（A・B・C） ----

  it('RV-8f 聞き直しを待っている間に、同じ親をもう一度確かめても、聞き直しは 1 本だけ（通信が切れたまま増えない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = await open()
    await draftThenClose(user, '聞き直しが増えない書きかけ')
    let n = 0
    // 最初の確かめの失敗は、本流の行が出るまで返さずにおく（失敗の瞬間からスレッドを開いて閉じ終えるまでを、
    // 止めたまま行うため。読み込みの途中で止めると、読み込みの 1ms 以上の待ちが流れずに止まる）。
    let release: () => void = () => {}
    const firstHeld = new Promise<void>((resolve) => {
      release = resolve
    })
    w.on(REPLIES_2, async (b, s) => {
      n++
      if (n === 1) {
        await firstHeld
        // 最初の確かめが失敗した瞬間に印をつける（画面設計書 5・L-73）。
        freezeNow()
      }
      return networkDown(b, s)
    })
    // 開いたときの確かめが聞けず、聞き直しを待つ（1 本目）。
    await reloadAt('/w/3/c/7')
    await waitFor(() => expect(n).toBe(1))
    const row = await waitFor(() => mainRowWith('本文2'))
    // 失敗を返す。手順はすぐ終わり、印がついた瞬間に止まる（印から止めるまでに時間がたたない）。
    const clock = await freezeWhen(async () => {
      release()
    })
    // 待っている間に、止めたまま、スレッドを開いて閉じる（閉じたときに、同じ親をもう一度確かめる）。
    // 止めないと、開いて閉じる間に本物の時間で 2 秒が過ぎ、待っていた 1 本目が先に動いてしまう。
    await clock.run(async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await openThread(user, row)
      await closeThread(user)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
    })
    const before = n

    // 最初の聞き直しの間（2 秒）を過ぎても、聞くのは 1 回だけ（待っていた 1 本目はやめている）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(2_100))
    })
    expect(n - before).toBe(1)
    clock.resume()
  })

  it('RV-8g 確かめが、聞き直しても変わらない断り（403）だった：聞き直さない。枠も出ない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = await open()
    await draftThenClose(user, '断られた確かめの書きかけ')
    let n = 0
    w.on(REPLIES_2, () => {
      n++
      return json(403, { code: 'forbidden', message: 'この会話には入っていません。' })
    })
    await reloadAt('/w/3/c/7')
    await waitFor(() => expect(n).toBe(1))

    // 聞き直しの一番長い間（1 分）を過ぎても、もう聞かない。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(70_000)
    })
    expect(n).toBe(1)
    expectNoNotice('断られた確かめの書きかけ')
  })

  it('RV-8h 開いたあと、同じスレッドの場所がもう 1 つ履歴に足され、そこで「閉じる」：1 つ戻っても同じスレッドのまま、にならない', async () => {
    const user = userEvent.setup()
    await open()
    await openThread(user, mainRowWith('本文2'))
    // 同じ場所（?thread=2）を、履歴にもう 1 件足す（履歴のメニューで飛んだのと同じく、開いたときに足した 1 件とは別の 1 件）。
    act(() => jumpTo('/w/3/c/7?thread=2'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=2'))
    await screen.findByRole('heading', { name: 'スレッド' })

    await closeThread(user)

    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })
})

// ---- RV-7：正しくない ?thread= ----

describe('RV-7 ?thread= が正の整数でない：スレッドの列は開かず、本流はふつうに出る（F-14・Q-117）', () => {
  it.each(['abc', '0', '-1', '2.5'])('RV-7 ?thread=%s', async (value) => {
    await open({ path: `/w/3/c/7?thread=${value}` })
    await settle()

    expect(queryThreadColumn()).toBeNull()
    expect(screen.queryByRole('heading', { name: 'スレッド' })).not.toBeInTheDocument()
    expect(screen.queryByText(T.NOT_FOUND)).not.toBeInTheDocument()
    expect(mainSeqs()).toEqual([1, 2, 3])
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })
})
