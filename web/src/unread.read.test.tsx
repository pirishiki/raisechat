import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, pending } from './test/helpers.tsx'
import { stubNarrowScreen } from './test/editWorld.tsx'
import { freezeNow, freezeWhen } from './test/frozenOpen.ts'
import { UNREAD_RETRY_STEPS_MS } from './unread/context.ts'
import {
  advance,
  becomeVisible,
  channelNav,
  connect,
  gainFocus,
  installWatch,
  jiro,
  makeWorld,
  me,
  mk,
  notice,
  openApp,
  push,
  queuedHandler,
  removeWatch,
  rowOf,
  scrollPane,
  settle,
  uc,
  unreadLines,
  uws,
  watch,
  type ApiMsg,
  type Person,
} from './test/unreadWorld.tsx'

// 「かたまり 12：未読」の画面のテスト（既読を送る・「ここから未読」の線）。
// 根拠は設計書（features.md の F-41 と 2.1、screen-design.md の S-05「メッセージ 1 つの形」、requirements.md の Q-152〜Q-162）と、
// サーバーの返事の形（依頼書）だけ。画面のコードの作りには合わせていない。
// 一覧・印・タイトル・読み直しは、unread.test.tsx。
//
// 場面の表（場面 N は、依頼書の番号）と、このファイルのテストの対応。
//   場面 4  既読を送る      S1 開いたとき・見ている／S2 送る番号は 2 つの読み込みの小さいほう（10 と 8 → 8 → 10）
//   場面 5  見ていないとき  W1 フォーカスなし／W2 タブが隠れている／W3 上を読んでいる／W4 開いたあとにフォーカスが外れた
//   場面 6  送らない        N1 スレッドの列／N2 last_seq の付かない古い返事
//   場面 7  送ったあと      O1 返事を待たずに太字が消える・送っている間の未読の答えで戻らない／O2 送れなかった（500）
//   場面 10 ここから未読    L1〜L9

const OPEN = 'GET /api/workspaces/3/conversations/7/messages'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
})

afterEach(() => {
  removeWatch()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// 番号 seqs のメッセージを who が書いた、として作る。
function by(who: Person, ...seqs: number[]): ApiMsg[] {
  return seqs.map((s) => mk(s, who))
}

const NO_CONTENT = () => new Response(null, { status: 204 })

// ======================================================================
// 場面 4：既読を送る
// ======================================================================

describe('既読を送る（F-41「既読になるとき」「既読にする範囲」・Q-152・Q-153）', () => {
  it('S1 会話を開いて、見ている（見えている・フォーカス・一番下）なら、POST …/read が出る。番号は読み込みの last_seq、本文は {"seq": 数}', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    await openApp()

    await waitFor(() => expect(w.reads()).toEqual([5]))
    const post = w.calls.find((c) => c.method === 'POST' && c.path === '/api/workspaces/3/conversations/7/read')
    expect(post?.body).toEqual({ seq: 5 })
    await settle(80)
    // 同じ番号は、何度も送らない。
    expect(w.reads()).toEqual([5])
  })

  it('S2 送る番号は、本流の読み込みと、変わったものの読み込みの last_seq の小さいほう（10 と 8 → 8。そのあと変わったものが 10 → 10）', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([5]))

    // つながって取り直したとき、新しい分の返事の last_seq は 10、変わったものの返事の last_seq は 8。
    w.lastSeqAfter = 10
    w.lastSeqChanges = 8
    await connect()
    await waitFor(() => expect(w.reads()).toEqual([5, 8]))
    await settle(80)
    // 10 は、まだ送らない（変わったものの読み込みが、まだ 8 までしか出し終えていないため）。
    expect(w.reads()).toEqual([5, 8])

    // 変わったものの読み込みも 10 になった。
    w.lastSeqChanges = 10
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    await waitFor(() => expect(w.reads()).toEqual([5, 8, 10]))
  })
})

// ======================================================================
// 場面 5：見ていないときは送らない
// ======================================================================

describe('見ていないときは送らない。見えたら送る（Q-152）', () => {
  it('W1 窓にフォーカスがない間は送らない。フォーカスが戻ると送る', async () => {
    watch.focus = false
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    await openApp()
    await screen.findByText('本文5')
    await settle(100)
    expect(w.reads()).toEqual([])

    gainFocus()
    await waitFor(() => expect(w.reads()).toEqual([5]))
  })

  it('W2 タブが隠れている間は送らない。見えるようになると送る', async () => {
    watch.visible = false
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    await openApp()
    await screen.findByText('本文5')
    await settle(100)
    expect(w.reads()).toEqual([])

    becomeVisible()
    await waitFor(() => expect(w.reads()).toEqual([5]))
  })

  it('W3 上を読んでいる（一番下ではない）間は、新しく届いたメッセージを既読にしない。一番下までスクロールすると送る', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([5]))
    await connect()
    await settle(60)

    scrollPane('up')
    w.msgs[7]?.push(mk(6, jiro))
    push(notice(6))
    // 上を読んでいる間に届いたほかの人の行は描かず、「新しいメッセージ ↓」で知らせる（K10・L-69）。
    await screen.findByRole('button', { name: '新しいメッセージ ↓' })
    expect(screen.queryByText('本文6')).toBeNull()
    await settle(100)
    expect(w.reads()).toEqual([5])

    scrollPane('bottom')
    await screen.findByText('本文6')
    await waitFor(() => expect(w.reads()).toEqual([5, 6]))
  })

  it('W4 開いたあとにフォーカスが外れた間に届いたメッセージは既読にしない。フォーカスが戻ると送る', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([5]))
    await connect()
    await settle(60)

    watch.focus = false
    w.msgs[7]?.push(mk(6, jiro))
    push(notice(6))
    await screen.findByText('本文6')
    await settle(100)
    expect(w.reads()).toEqual([5])

    gainFocus()
    await waitFor(() => expect(w.reads()).toEqual([5, 6]))
  })
})

// ======================================================================
// 場面 6：送らないもの
// ======================================================================

describe('スレッドの列・古い返事からは送らない（Q-152・Q-154）', () => {
  it('N1 スレッドの列の読み込み（last_seq 99）では、既読を送らない。送るのは本流の番号（6）だけ', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3) } })
    w.openLastSeq[7] = 6
    w.thread = {
      parent: { ...mk(2, jiro), reply_count: 1 },
      replies: [{ ...mk(6, jiro), id: 1001, parent_id: 2, body: '返信6' }],
      lastSeq: 99,
    }
    await openApp('/w/3/c/7?thread=2')
    await screen.findByRole('list', { name: '返信の一覧' })
    await waitFor(() => expect(w.reads()).toEqual([6]))
    await connect()
    gainFocus()
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    await settle(150)

    expect(w.reads()).toEqual([6])
    expect(w.reads()).not.toContain(99)
  })

  it('N2 last_seq の付かない古い返事では、送らない（どこまで出したか分からないため）', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    w.sendLastSeq = false
    await openApp()
    await screen.findByText('本文5')
    await connect()
    await settle(100)
    expect(w.reads()).toEqual([])

    w.msgs[7]?.push(mk(6, jiro))
    push(notice(6))
    await screen.findByText('本文6')
    gainFocus()
    await settle(100)
    expect(w.reads()).toEqual([])
  })
})

// ======================================================================
// 場面 7：送ったあと
// ======================================================================

describe('既読を送ったあとの太字・数字（F-41「既読を送るとき」・Q-156）', () => {
  it('O1 既読を送ると、返事を待たずに太字が消える。送っている途中に届いた読み直しの答え（まだ未読）では、太字が戻らない', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) }, unread: [uws(3, uc('channel', 7, 2, 5))] })
    w.readSeq[7] = 3
    // 開いたときの読み込みの返事を止めて、先に太字が出るのを待つ。
    const gate = pending()
    w.on(OPEN, gate.handler)
    // 既読の返事も止める（送っている途中を、作る）。
    const readReply = pending()
    w.readHandler = readReply.handler

    await openApp()
    const general = await within(channelNav()).findByRole('link', { name: /general（未読あり）$/ })
    expect(general).toHaveClass('ws-unread')
    await connect()
    await settle(60)

    gate.resolve(w.openPage(7))
    await waitFor(() => expect(w.reads()).toEqual([5]))
    // 既読の返事は、まだ来ていない。それでも太字は消えている。
    await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /general$/ })).not.toHaveClass('ws-unread'))

    // 送っている間に、未読の読み直しの答えが届く。サーバーはまだ「未読 2」と言う（既読の前の中身）。
    const slow: ReturnType<typeof pending>[] = []
    w.unreadHandler = queuedHandler(slow)
    push({ type: 'read', workspace_id: 3, conversation_id: 7, seq: 5 })
    await waitFor(() => expect(slow.length).toBeGreaterThanOrEqual(1))
    slow[0]?.resolve(json(200, { workspaces: [uws(3, uc('channel', 7, 2, 5))] }))
    await settle(80)
    // 答えには、送った既読（5）を重ねる。答えの一番新しい番号（5）まで既読にしているので、太字は戻らない（Q-156）。
    expect(within(channelNav()).getByRole('link', { name: /general$/ })).not.toHaveClass('ws-unread')
    // 既読の返事を待っている間は、聞き直しを繰り返さない（答えを捨てないので、聞き直す理由がない）。
    await settle(80)
    expect(slow).toHaveLength(1)

    // 既読の返事が来たら、1 回読み直す。そのあとの答えは「未読なし」。
    readReply.resolve(NO_CONTENT())
    await waitFor(() => expect(slow.length).toBeGreaterThanOrEqual(2))
    let answered = 1
    for (let i = 0; i < 10; i += 1) {
      await settle(30)
      if (answered >= slow.length) {
        break
      }
      while (answered < slow.length) {
        slow[answered]?.resolve(json(200, { workspaces: [] }))
        answered += 1
      }
    }
    expect(within(channelNav()).getByRole('link', { name: /general$/ })).not.toHaveClass('ws-unread')
    // 聞き直しが止まらなくなっていない。既読も 1 回だけ。
    expect(slow.length).toBeLessThan(8)
    expect(w.reads()).toEqual([5])
  })

  it('O2 送れなかった（500）：読み直しで太字が戻り、2 秒あけてもう一度送る。送れたら太字は戻らない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) }, unread: [uws(3, uc('channel', 7, 2, 5))] })
    w.readSeq[7] = 3
    const gate = pending()
    w.on(OPEN, gate.handler)
    let posts = 0
    let unreadAtFirstPost = 0
    w.readHandler = () => {
      posts += 1
      if (posts === 1) {
        unreadAtFirstPost = w.unreadCalls()
        return json(500, { code: 'internal', message: 'x' })
      }
      // 2 回目は送れた。サーバーの未読は 0 になる。
      w.unread = []
      return NO_CONTENT()
    }

    await openApp()
    await within(channelNav()).findByRole('link', { name: /general（未読あり）$/ })
    // 1 回目の既読が送れず、製品が 2 秒の待ちを置いた瞬間に印をつける。2 秒は、ここから数える（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      gate.resolve(w.openPage(7))
      await waitFor(() => expect(w.reads()).toEqual([5]))
      // 送れなかったあとの読み直しで、太字が戻る。
      await waitFor(() => expect(w.unreadCalls()).toBeGreaterThan(unreadAtFirstPost))
      await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /general（未読あり）$/ })).toHaveClass('ws-unread'))
    }, { timer: UNREAD_RETRY_STEPS_MS[0], site: 'UnreadProvider.tsx' })

    // 2 秒の 1ms 前は、まだ送り直さない。2 秒ちょうどで、もう一度送る。
    await advance(clock.left(UNREAD_RETRY_STEPS_MS[0]) - 1)
    expect(w.reads()).toEqual([5])
    await advance(1)
    expect(w.reads()).toEqual([5, 5])
    clock.resume()

    // 送れたら、太字は消えたまま。もう送らない。
    await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /general$/ })).not.toHaveClass('ws-unread'))
    await advance(60_000)
    expect(w.reads()).toEqual([5, 5])
    expect(within(channelNav()).getByRole('link', { name: /general$/ })).not.toHaveClass('ws-unread')
  })
})

// ======================================================================
// 場面 10：「ここから未読」の線
// ======================================================================

describe('「ここから未読」の線（F-41「ここから未読の線」・S-05・Q-159）', () => {
  it('L1 開いたときの read_seq より新しい、ほかの人の最初のメッセージの前に出る（自分のメッセージの前には出ない）', async () => {
    // 1〜3 は次郎、4 は自分、5・6 は次郎。read_seq は 3。
    makeWorld({ msgs: { 7: [...by(jiro, 1, 2, 3), mk(4, me), ...by(jiro, 5, 6)] } }).readSeq[7] = 3
    await openApp()
    await screen.findByText('本文6')

    const lines = unreadLines()
    expect(lines).toHaveLength(1)
    expect(rowOf(5)).toContainElement(lines[0] ?? null)
    expect(rowOf(4)).not.toContainElement(lines[0] ?? null)
  })

  it('L2 read_seq より新しいメッセージが自分のものだけなら、出ない', async () => {
    makeWorld({ msgs: { 7: [...by(jiro, 1, 2, 3), mk(4, me), mk(5, me)] } }).readSeq[7] = 3
    await openApp()
    await screen.findByText('本文5')
    await settle(60)

    expect(unreadLines()).toHaveLength(0)
  })

  it('L3 read_seq が付かない（入っていない会話）ときは、ほかの人のメッセージがあっても出ない', async () => {
    makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } }) // readSeq を決めない = 返事に read_seq が付かない
    await openApp()
    await screen.findByText('本文5')
    await settle(60)

    expect(unreadLines()).toHaveLength(0)
  })

  it('L4 見ている間に届いたメッセージでは、線は動かない・増えない', async () => {
    const w = makeWorld({ msgs: { 7: [...by(jiro, 1, 2, 3), mk(4, me), ...by(jiro, 5, 6)] } })
    w.readSeq[7] = 3
    await openApp()
    await screen.findByText('本文6')
    await waitFor(() => expect(w.reads()).toEqual([6]))
    await connect()
    await settle(60)

    w.msgs[7]?.push(mk(7, jiro))
    push(notice(7))
    await screen.findByText('本文7')
    await settle(60)

    const lines = unreadLines()
    expect(lines).toHaveLength(1)
    expect(rowOf(5)).toContainElement(lines[0] ?? null)
  })

  it('L5 開いたときに未読がなく、見ていない間（フォーカスなし）にほかの人のメッセージが届いたら、その前に出る。そのあと届いても動かない', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5, 6) } })
    w.readSeq[7] = 6
    await openApp()
    await screen.findByText('本文6')
    await waitFor(() => expect(w.reads()).toEqual([6]))
    expect(unreadLines()).toHaveLength(0)
    await connect()
    await settle(60)

    watch.focus = false
    w.msgs[7]?.push(mk(7, jiro))
    push(notice(7))
    await screen.findByText('本文7')
    await waitFor(() => expect(unreadLines()).toHaveLength(1))
    expect(rowOf(7)).toContainElement(unreadLines()[0] ?? null)

    // まだ見ていない間に、もう 1 件届く。線は 7 の前のまま、増えない。
    w.msgs[7]?.push(mk(8, jiro))
    push(notice(8))
    await screen.findByText('本文8')
    await settle(60)
    expect(unreadLines()).toHaveLength(1)
    expect(rowOf(7)).toContainElement(unreadLines()[0] ?? null)

    // フォーカスが戻って既読になっても、線は動かない（読んでいる途中で動かさない）。
    gainFocus()
    await waitFor(() => expect(w.reads()).toEqual([6, 8]))
    expect(unreadLines()).toHaveLength(1)
    expect(rowOf(7)).toContainElement(unreadLines()[0] ?? null)
  })

  it('L10 開いたときに線があり、見ていない間（フォーカスなし）にほかの人のメッセージが届いても、線は開いたときの場所のまま', async () => {
    const w = makeWorld({ msgs: { 7: [...by(jiro, 1, 2, 3), mk(4, me), ...by(jiro, 5, 6)] } })
    w.readSeq[7] = 3
    await openApp()
    await screen.findByText('本文6')
    await waitFor(() => expect(w.reads()).toEqual([6]))
    await connect()
    await settle(60)
    expect(rowOf(5)).toContainElement(unreadLines()[0] ?? null)

    watch.focus = false
    window.dispatchEvent(new Event('blur'))
    w.msgs[7]?.push(mk(7, jiro))
    push(notice(7))
    await screen.findByText('本文7')
    await settle(100)
    expect(unreadLines()).toHaveLength(1)
    expect(rowOf(5)).toContainElement(unreadLines()[0] ?? null)

    gainFocus()
    await waitFor(() => expect(w.reads()).toEqual([6, 7]))
    expect(unreadLines()).toHaveLength(1)
    expect(rowOf(5)).toContainElement(unreadLines()[0] ?? null)
  })

  it('L6 上を読んでいる間に届いたほかの人のメッセージは、描いた時に見ていなければ、その前に線が出る（K10・Q-463）', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5, 6) } })
    w.readSeq[7] = 6
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([6]))
    await connect()
    await settle(60)

    scrollPane('up')
    w.msgs[7]?.push(mk(7, jiro))
    push(notice(7))
    // 上を読んでいる間に届いた行は描かず、知らせを出す（K10・L-69）。線を引くかは、描いたあとの位置で決める（Q-463）。
    await screen.findByRole('button', { name: '新しいメッセージ ↓' })
    watch.focus = false
    scrollPane('bottom')
    await screen.findByText('本文7')
    await waitFor(() => expect(unreadLines()).toHaveLength(1))
    expect(rowOf(7)).toContainElement(unreadLines()[0] ?? null)
  })

  it('L6b 上を読んでいる間に届いた行を、見ている人が知らせを押して描いたら、線は引かない（描いたあとに見ているので既読になる。Q-463）', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5, 6) } })
    w.readSeq[7] = 6
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([6]))
    await connect()
    await settle(60)

    scrollPane('up')
    w.msgs[7]?.push(mk(7, jiro))
    push(notice(7))
    fireEvent.click(await screen.findByRole('button', { name: '新しいメッセージ ↓' }))
    await screen.findByText('本文7')
    await waitFor(() => expect(w.reads()).toEqual([6, 7]))
    expect(unreadLines()).toHaveLength(0)
  })

  // L6c〜L6e の始め：本文7 を、見ている人の一番下に描く。描いたあとの線の決め（1 回目の「見ているか」）では見ていて、
  // 既読の確かめ（2 回目）の時だけ見ていないと答える（＝描いたあと、既読を送る前に見なくなりかけた時系列）。そのあとは watch.focus のとおり。
  async function drawWhileWatchingButUnread() {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5, 6) } })
    w.readSeq[7] = 6
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([6]))
    await connect()
    await settle(60)
    let askedAfterDraw = 0
    vi.mocked(document.hasFocus).mockImplementation(() => {
      if (document.body.textContent?.includes('本文7') === true) {
        askedAfterDraw += 1
        if (askedAfterDraw === 2) {
          return false
        }
      }
      return watch.focus
    })
    w.msgs[7]?.push(mk(7, jiro))
    push(notice(7))
    await screen.findByText('本文7')
    await settle(60)
    // まだ見ているので線はない。既読も送っていない。
    expect(unreadLines()).toHaveLength(0)
    expect(w.reads()).toEqual([6])
    return w
  }

  it('L6c 描いた時は見ていたが、既読を送る前に窓のフォーカスが外れた：既読にせず、その時に線を引く（未読の行を線なし・既読なしで残さない。Q-463）', async () => {
    const w = await drawWhileWatchingButUnread()
    watch.focus = false
    fireEvent.blur(window)
    await settle(60)
    expect(w.reads()).toEqual([6])
    expect(unreadLines()).toHaveLength(1)
    expect(rowOf(7)).toContainElement(unreadLines()[0] ?? null)
  })

  it('L6d 描いた時は見ていたが、既読を送る前に上へスクロールした：既読にせず、その時に線を引く（Q-463）', async () => {
    const w = await drawWhileWatchingButUnread()
    scrollPane('up')
    await settle(60)
    expect(w.reads()).toEqual([6])
    expect(unreadLines()).toHaveLength(1)
    expect(rowOf(7)).toContainElement(unreadLines()[0] ?? null)
  })

  it('L6e 描いた時は見ていて、そのあと既読になった：あとでフォーカスが外れても、上へスクロールしても、線は引かない（Q-463）', async () => {
    const w = await drawWhileWatchingButUnread()
    // 見ているまま、既読の確かめが動く（窓にフォーカスが戻った出来事）。
    gainFocus()
    await waitFor(() => expect(w.reads()).toEqual([6, 7]))
    watch.focus = false
    fireEvent.blur(window)
    scrollPane('up')
    await settle(60)
    expect(unreadLines()).toHaveLength(0)
  })

  it('L7 線のすぐ下のメッセージは、同じ人の続き（5 分以内）でも、名前を出す。線のないところは、ふつうに名前を省く', async () => {
    // 次郎が 1 分ごとに 3 件。read_seq は 2。
    const msgs = [1, 2, 3].map((s) => mk(s, jiro, 1))
    makeWorld({ msgs: { 7: msgs } }).readSeq[7] = 2
    await openApp()
    await screen.findByText('本文3')

    expect(rowOf(1).querySelector('.msg-name')).not.toBeNull()
    // 線のない続き：名前を省く。
    expect(rowOf(2).querySelector('.msg-name')).toBeNull()
    // 線のすぐ下：名前を出す。
    expect(rowOf(3).querySelector('.msg-name')).not.toBeNull()
    expect(rowOf(3)).toContainElement(unreadLines()[0] ?? null)
  })

  it('L8 スレッドの列には出ない（本流には出る）', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3) } })
    w.readSeq[7] = 1
    w.openLastSeq[7] = 8
    w.thread = {
      parent: { ...mk(2, jiro), reply_count: 2 },
      replies: [
        { ...mk(7, jiro), id: 1007, parent_id: 2, body: '返信7' },
        { ...mk(8, jiro), id: 1008, parent_id: 2, body: '返信8' },
      ],
      lastSeq: 8,
      readSeq: 1,
    }
    await openApp('/w/3/c/7?thread=2')
    const replies = await screen.findByRole('list', { name: '返信の一覧' })
    await screen.findByText('返信8')
    await screen.findByText('本文3')

    // 本流には 1 本（次郎の最初のメッセージ 2 の前）、スレッドの列にはない。
    expect(unreadLines()).toHaveLength(1)
    expect(rowOf(2)).toContainElement(unreadLines()[0] ?? null)
    expect(unreadLines(replies)).toHaveLength(0)
  })

  it('L9 ほかの会話に移って戻ると、そのときの read_seq で引き直す（読み終えていれば出ない）', async () => {
    const w = makeWorld({ msgs: { 7: [...by(jiro, 1, 2, 3), mk(4, me), ...by(jiro, 5, 6)] } })
    w.readSeq[7] = 3
    const user = userEvent.setup()
    await openApp()
    await screen.findByText('本文6')
    expect(unreadLines()).toHaveLength(1)
    await waitFor(() => expect(w.reads()).toEqual([6]))

    // random（8）へ移り、また general（7）へ戻る。その間に、サーバーの「どこまで読んだか」は 6 になっている。
    await user.click(within(channelNav()).getByRole('link', { name: /random/ }))
    await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /random/ })).toHaveAttribute('aria-current', 'page'))
    w.readSeq[7] = 6
    await user.click(within(channelNav()).getByRole('link', { name: /general/ }))
    await screen.findByText('本文6')
    await settle(80)

    expect(unreadLines()).toHaveLength(0)
  })
})

// ======================================================================
// レビューのあとの直し 4 か所（かたまり 12 の追加のテスト）
// ======================================================================

describe('スマホの幅でスレッドの列を出している間は、本流を既読にしない（Q-152・concealed）', () => {
  it('R1 狭い幅でスレッドを開いている間は、本流に新しいメッセージが届いても送らない。スレッドを閉じて本流が見えたら送る', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    w.thread = {
      parent: { ...mk(2, jiro), reply_count: 1 },
      replies: [{ ...mk(4, jiro), id: 1004, parent_id: 2, body: '返信4' }],
      lastSeq: 5,
    }
    await openApp('/w/3/c/7?thread=2')
    await screen.findByRole('list', { name: '返信の一覧' })
    await connect()
    // スレッドの列が本流の代わりに出ている：本流の一番新しいところは見えていないので、送らない。
    await settle(100)
    expect(w.reads()).toEqual([])

    // 見ていない本流に新しいメッセージが届いても、送らない。
    w.msgs[7]?.push(mk(6, jiro))
    w.thread.lastSeq = 6
    push(notice(6))
    await screen.findByText('本文6')
    await settle(100)
    expect(w.reads()).toEqual([])

    // スレッドを閉じて本流が見えたら、送る（スマホの幅の閉じるボタンは「←」。読み上げは「会話へ戻る」。画面設計書 4.2）。
    await user.click(screen.getByRole('button', { name: '会話へ戻る' }))
    await waitFor(() => expect(w.reads()).toEqual([6]))
  })
})

describe('返信だけが入った知らせで、本流の番号が進む（Q-153・Q-154）', () => {
  it('R2 changed_after の last_seq が 6、after の last_seq も 6 のとき、message_changed だけの知らせで POST …/read が seq 6 で出る', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([5]))
    await connect()
    await settle(60)

    // 自分の親に返信が入った（通し番号 6）。本流の新しいメッセージはなく、知らせは message_changed だけ。
    w.lastSeqChanges = 6
    w.lastSeqAfter = 6
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    await waitFor(() => expect(w.reads()).toEqual([5, 6]))
  })
})

describe('「ここから未読」の線は、古い分がまだあるとき、まちがった場所に引かない（Q-159）', () => {
  const BEFORE = 'GET /api/workspaces/3/conversations/7/messages?before=3'

  // 開いたときの読み込みが 3〜6（次郎）、read_seq は 2。古い分（1・2）があるかどうかを選ぶ。
  function setup(hasOlder: boolean) {
    const w = makeWorld({ msgs: { 7: by(jiro, 3, 4, 5, 6) } })
    w.readSeq[7] = 2
    w.on(OPEN, () =>
      json(200, {
        messages: by(jiro, 3, 4, 5, 6),
        has_older: hasOlder,
        has_newer: false,
        last_change: 0,
        last_seq: 6,
        read_seq: 2,
      }),
    )
    w.on(BEFORE, () =>
      json(200, { messages: by(jiro, 1, 2), has_older: false, has_newer: false, last_change: 0, last_seq: 6 }),
    )
    return w
  }

  it('H1 古い分があり、未読が 1 件目から始まるときは、線を出さない。ボタンで古い分を読むと、最初の未読の前（3）に出る', async () => {
    const user = userEvent.setup()
    setup(true)
    await openApp()
    await screen.findByText('本文6')
    await settle(60)
    expect(unreadLines()).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'さらに古いメッセージを読み込む' }))
    await screen.findByText('本文1')
    await waitFor(() => expect(unreadLines()).toHaveLength(1))
    expect(rowOf(3)).toContainElement(unreadLines()[0] ?? null)
    expect(rowOf(2)).not.toContainElement(unreadLines()[0] ?? null)
  })

  it('H2 古い分がない（has_older false）なら、1 件目（3）の上に出る', async () => {
    setup(false)
    await openApp()
    await screen.findByText('本文6')

    const lines = unreadLines()
    expect(lines).toHaveLength(1)
    expect(rowOf(3)).toContainElement(lines[0] ?? null)
  })
})

describe('既読を送れなかったとき、読み直しの答えを待たずに太字が戻る（Q-156）', () => {
  it('R4 POST が 500 で、未読の読み直しの返事が止まったままでも、太字がすぐ戻る。間を空ける前には送り直さない', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) }, unread: [uws(3, uc('channel', 7, 2, 5))] })
    w.readSeq[7] = 3
    const gate = pending()
    w.on(OPEN, gate.handler)
    w.readHandler = () => json(500, { code: 'internal', message: 'x' })

    await openApp()
    await within(channelNav()).findByRole('link', { name: /general（未読あり）$/ })
    // ここから先の未読の読み直しは、返事を止めたままにする。
    const slow: ReturnType<typeof pending>[] = []
    w.unreadHandler = queuedHandler(slow)
    gate.resolve(w.openPage(7))
    await waitFor(() => expect(w.reads()).toEqual([5]))

    // 読み直しの返事が来ていなくても、送れなかった時点で太字が戻る。
    await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /general（未読あり）$/ })).toHaveClass('ws-unread'))
    expect(slow.length).toBeGreaterThanOrEqual(1)
    // 間を空ける前（2 秒より前）には、送り直さない。
    await settle(100)
    expect(w.reads()).toEqual([5])
  })

  it('R5 5 を送っている間に 6 を送り、5 が 500・6 が送れた：6 は既読になっているので間を空けず、次に届いた 7 もすぐ送る', async () => {
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    // 1 回目（5）の返事は止めておき、あとで 500 を返す。2 回目からは送れる。
    const first = pending()
    let posts = 0
    w.readHandler = (...args) => {
      posts += 1
      return posts === 1 ? first.handler(...args) : NO_CONTENT()
    }
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([5]))
    await connect()
    await settle(60)

    w.msgs[7]?.push(mk(6, jiro))
    push(notice(6))
    await waitFor(() => expect(w.reads()).toEqual([5, 6]))
    await settle(60)
    // 古い 5 が送れなかった。6 はもう送れているので、この会話の既読は止めない。
    first.resolve(json(500, { code: 'internal', message: 'x' }))
    await settle(60)

    w.msgs[7]?.push(mk(7, jiro))
    push(notice(7))
    await screen.findByText('本文7')
    // 間を空けず（2 秒を待たず）に送る。
    await waitFor(() => expect(w.reads()).toEqual([5, 6, 7]), { timeout: 1000 })
  })

  it('R6 同じ会話の既読が続けて 2 回送れなくても、待ちは 1 つだけ。2 秒あけて送り直し、それも送れなければ 4 秒あける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    // 1 回目（5）・2 回目（6）は止めておき、どちらも 500 にする。3 回目（送り直し）も 500。4 回目からは送れる。
    const first = pending()
    const second = pending()
    let posts = 0
    w.readHandler = (...args) => {
      posts += 1
      if (posts === 1) {
        return first.handler(...args)
      }
      if (posts === 2) {
        return second.handler(...args)
      }
      if (posts === 3) {
        return json(500, { code: 'internal', message: 'x' })
      }
      return NO_CONTENT()
    }
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([5]))
    await connect()
    await settle(60)
    w.msgs[7]?.push(mk(6, jiro))
    push(notice(6))
    await waitFor(() => expect(w.reads()).toEqual([5, 6]))

    // 新しい 6 が先に失敗し、そのあと古い 5 も失敗する。6 の失敗で製品が 2 秒の待ちを置いた瞬間に印をつける
    // （画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      second.resolve(json(500, { code: 'internal', message: 'x' }))
    }, { timer: UNREAD_RETRY_STEPS_MS[0], site: 'UnreadProvider.tsx' })
    await advance(0)
    first.resolve(json(500, { code: 'internal', message: 'x' }))
    await advance(0)

    // 待ちは 1 回目の失敗の長さ（2 秒）。古い 5 の失敗では、待ちを足さない・長くしない。
    await advance(clock.left(UNREAD_RETRY_STEPS_MS[0]) - 1)
    expect(w.reads()).toEqual([5, 6])
    await advance(1)
    expect(w.reads()).toEqual([5, 6, 6])
    // 送り直しも送れなかった。次の待ちは 4 秒（2 回目の失敗の長さ）。それより早くは送らない。
    await advance(UNREAD_RETRY_STEPS_MS[1] - 1)
    expect(w.reads()).toEqual([5, 6, 6])
    await advance(1)
    expect(w.reads()).toEqual([5, 6, 6, 6])
    clock.resume()
    await advance(60_000)
    expect(w.reads()).toEqual([5, 6, 6, 6])
  })

  it('R7 新しい 6 が送れず、間が切れたあと（送り直す前）に古い 5 の失敗が届いても、間を空け直さない。見えたらすぐ 6 を送る', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeWorld({ msgs: { 7: by(jiro, 1, 2, 3, 4, 5) } })
    // 1 回目（5）は止めておき、あとで 500。2 回目（6）はすぐ 500。3 回目からは送れる。
    const first = pending()
    let posts = 0
    w.readHandler = (...args) => {
      posts += 1
      if (posts === 1) {
        return first.handler(...args)
      }
      if (posts === 2) {
        return json(500, { code: 'internal', message: 'x' })
      }
      return NO_CONTENT()
    }
    await openApp()
    await waitFor(() => expect(w.reads()).toEqual([5]))
    await connect()
    await settle(60)
    w.msgs[7]?.push(mk(6, jiro))
    push(notice(6))
    await waitFor(() => expect(w.reads()).toEqual([5, 6]))
    await settle(30)

    // 送り直しが出ないよう、フォーカスを外しておく。その間に 2 秒の間が切れる。
    watch.focus = false
    await advance(2500)
    expect(w.reads()).toEqual([5, 6])
    // 古い 5 の失敗が、いまごろ届く。届いた瞬間に印をつけて時計を止める（L-73・画面設計書 5）。
    // まちがった作り（古い失敗で 2 秒の間を空け直す）は、この瞬間から 2 秒の待ちを置く。本物の時間で待つと、
    // CI が重いときにその 2 秒が切れて、まちがった作りでも通ってしまうので、止めた時計の上で確かめる。
    const unreadBefore = w.unreadCalls()
    const clock = await freezeWhen(async () => {
      first.resolve(json(500, { code: 'internal', message: 'x' }))
      freezeNow()
    })
    // 失敗の処理を流す（2 秒より十分短い）。
    await advance(30)
    // 古い失敗の処理が終わったことを、その場で確かめる（製品は失敗を扱ったあと、finally で一覧を読み直す）。
    // 終わる前にフォーカスを戻すと、まちがった作り（古い失敗で間を空け直す）でも先に送ってしまい、通ってしまう。
    expect(w.unreadCalls()).toBeGreaterThan(unreadBefore)

    // フォーカスが戻ったら、間を空けずに 6 を送る（偽の時計を進めずに、その場で送っている）。
    gainFocus()
    await advance(0)
    expect(w.reads()).toEqual([5, 6, 6])
    clock.resume()
  })
})
