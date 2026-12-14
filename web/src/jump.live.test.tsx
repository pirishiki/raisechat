import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { currentLocation, renderApp, returnToTab } from './test/helpers.tsx'
import { ch } from './test/editWorld.tsx'
import {
  J,
  isAbove,
  isBelow,
  POST_MSG,
  PANE,
  expectIds,
  frame,
  humanScroll,
  mainButton,
  mainIds,
  mainRow,
  makeJumpWorld,
  notFound404,
  openAt,
  pageText,
  queryMainButton,
  queryMainRow,
  settleFor,
  span,
  tmk,
  toBottom,
  setupJumpSuite,
  waitMainRow,
  waitNoParam,
} from './test/jumpWorld.tsx'
import { actionButton, gate, jiroUser, noticeOf } from './test/threadWorld.tsx'
import { becomeVisible, connect, gainFocus, push, unreadLines, watch } from './test/unreadWorld.tsx'

// 「かたまり 16 画面①」のテスト：途中を出している間の出来事（D）。
// 根拠は features.md の F-19「途中を出している会話の列の細かいところ」・F-11・F-41・2.1 と、約束の形だけ。
//   D 途中を出している間の出来事  J40〜J55（J44 は、リアクションの偽物の道具がないので、編集と削除だけ）

const ctx = setupJumpSuite()

const MSG_POST = 'POST /api/workspaces/3/conversations/7/messages'

// 途中（150 のまわり）を出して、知らせの線をつなぐ。
async function openMiddle(count = 300, readSeq?: number) {
  const w = makeJumpWorld({ count, readSeq })
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
  await connect()
  await settleFor(40)
  return w
}

// 途中のまま、新しい読み込み（after=・最新）が増えていない。
function noFollow(w: ReturnType<typeof makeJumpWorld>) {
  expect(w.afterCount()).toBe(0)
  expect(w.latestCount()).toBe(0)
}

describe('D 途中を出している間の出来事', () => {
  it('J40 ほかの人の新しい発言の知らせ：足さない・動かさない・既読にしない', async () => {
    const w = await openMiddle()
    w.addNewer(301, 301)
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 301 })
    await settleFor(100)
    await expectIds(span(125, 174))
    noFollow(w)
    toBottom(frame())
    await settleFor(60)
    expect(w.readSeqs()).toEqual([])
    // 数えるのは、いま出ている会話の列への書き込みだけ（先に開いた別の会話の列は、ふつうに一番下を見せてよい）。
    expect(ctx.guard.tops.filter((t) => t.el === frame()).every((t) => t.value < PANE.bottom)).toBe(true)
    expect(mainButton(J.LATEST)).toBeInTheDocument()
  })

  it('J41 出ている発言の編集・削除・返信の数：直す（changed_after）。新しい発言は足さない・出ていないものの変化も足さない', async () => {
    const w = await openMiddle()
    w.base.editExt(150, '直した本文')
    w.base.deleteExt(160)
    w.base.replyExt(155, '返信')
    w.base.editExt(290, '遠くの直し')
    w.addNewer(301, 301)
    push(noticeOf(w.base))
    await waitFor(() => expect(mainRow(150).textContent).toContain('直した本文'))
    expect(queryMainRow(160)).toBeNull()
    expect(within(mainRow(155)).getByRole('button', { name: /^返信 1 件/ })).toBeInTheDocument()
    expect(queryMainRow(290)).toBeNull()
    expect(queryMainRow(301)).toBeNull()
    expect(w.changedCount()).toBeGreaterThan(0)
    noFollow(w)
    await expectIds([...span(125, 159), ...span(161, 174)])
  })

  it('J42 つなぎ直し・「取り直して」：変わったものだけ聞き直す。最新まで追いかけない', async () => {
    const w = await openMiddle()
    w.addNewer(301, 305)
    w.base.editExt(140, '直した')
    push({ type: 'resync' })
    await waitFor(() => expect(mainRow(140).textContent).toContain('直した'))
    push({ type: 'hello' })
    await settleFor(80)
    noFollow(w)
    await expectIds(span(125, 174))
  })

  it('J42 つなぎ直した（新しい線で hello）あとも、最新まで追いかけない', async () => {
    const w = await openMiddle()
    const { FakeWebSocket } = await import('./test/fakeWebSocket.ts')
    const first = FakeWebSocket.instances.at(-1)
    first?.serverClose(1006)
    await settleFor(1500)
    await connect()
    await settleFor(80)
    noFollow(w)
    await expectIds(span(125, 174))
  })

  it('J43 タブに戻った・窓にフォーカスが戻った：既読にしない・追いかけない', async () => {
    const w = await openMiddle()
    w.addNewer(301, 301)
    watch.focus = false
    // 位置だけを一番下にする（人のスクロールの出来事は出さない）。人が一番下から 80px 以内まで動かすと、
    // J20 のとおり読み足すのが正しいので、ここでは「タブに戻った」だけを確かめる。
    Object.defineProperty(frame(), 'scrollTop', { configurable: true, writable: true, value: PANE.bottom })
    await returnToTab()
    gainFocus()
    becomeVisible()
    await settleFor(100)
    noFollow(w)
    expect(w.readSeqs()).toEqual([])
    await expectIds(span(125, 174))
  })

  it('J44 自分の編集・削除のあと：変わったものだけ。追いかけない', async () => {
    const msgs = span(1, 300).map((n) => (n === 150 || n === 151 ? tmk(n) : tmk(n, { user: jiroUser })))
    const w = makeJumpWorld({ messages: msgs })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const edit = await actionButton(user, mainRow(150), '編集')
    await user.click(edit)
    const box = await screen.findByRole('textbox', { name: 'メッセージを編集' })
    await user.clear(box)
    await user.type(box, '直しました')
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(mainRow(150).textContent).toContain('直しました'))
    const del = await actionButton(user, mainRow(151), '削除')
    await user.click(del)
    await user.click(await screen.findByRole('button', { name: '削除する' }))
    await waitFor(() => expect(queryMainRow(151)).toBeNull())
    await settleFor(100)
    noFollow(w)
    await expectIds([...span(125, 150), ...span(152, 174)])
  })

  it('J45 一番下まで見えている（新しい側にまだある）：既読にしない', async () => {
    const w = await openMiddle(300, 100)
    toBottom(frame())
    await settleFor(100)
    expect(w.readSeqs()).toEqual([])
    humanScroll(frame(), 0)
    await settleFor(60)
    expect(w.readSeqs()).toEqual([])
  })

  it('J46 自分がその場で送って送れた：最新を読み直し、送った発言を出す・at を外す', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'ここから送る')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.latestCount()).toBe(1))
    await waitFor(() => expect(mainRow(301).textContent).toContain('ここから送る'))
    await waitNoParam('at')
    expect(queryMainButton(J.LATEST)).toBeNull()
    expect(mainIds().at(-1)).toBe(301)
  })

  it('J47 移る前に送った文が、途中の間に送れた：J46 と同じ', async () => {
    const w = makeJumpWorld({ count: 300 })
    const hold = gate()
    w.base.on(MSG_POST, hold.handler)
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await user.type(box, '先に送った')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
    const { goTo } = await import('./test/jumpWorld.tsx')
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
    const before = w.latestCount()
    hold.open()
    await waitFor(() => expect(w.latestCount()).toBe(before + 1))
    await waitFor(() => expect(mainIds().at(-1)).toBe(301))
    await waitNoParam('at')
  })

  it('J48 「もう一度送る」で送れた：J46 と同じ', async () => {
    const w = makeJumpWorld({ count: 300 })
    let n = 0
    w.base.on(MSG_POST, () => {
      n += 1
      return n === 1 ? Promise.reject(new TypeError('Failed to fetch')) : undefined
    })
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await user.type(box, '失敗する')
    await user.click(screen.getByRole('button', { name: '送信' }))
    const retry = await screen.findByRole('button', { name: 'もう一度送る' })
    const { goTo } = await import('./test/jumpWorld.tsx')
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
    const before = w.latestCount()
    await user.click(await screen.findByRole('button', { name: 'もう一度送る' }))
    void retry
    await waitFor(() => expect(w.latestCount()).toBe(before + 1))
    await waitFor(() => expect(mainIds().at(-1)).toBe(301))
    await waitNoParam('at')
  })

  it('J49 「取り消す」を押した：最新を読み直す（届いていたら出る）', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.base.on(MSG_POST, () => Promise.reject(new TypeError('Failed to fetch')))
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await user.type(box, '届いたかも')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('button', { name: '取り消す' })
    const { goTo } = await import('./test/jumpWorld.tsx')
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
    // じつは届いていた：サーバーに入っている。
    w.addNewer(301, 301)
    const before = w.latestCount()
    await user.click(screen.getByRole('button', { name: '取り消す' }))
    await waitFor(() => expect(w.latestCount()).toBe(before + 1))
    await waitFor(() => expect(mainIds().at(-1)).toBe(301))
    // 二重に書かせない：入力欄は空のまま。
    expect((screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement).value).toBe('')
  })

  it('J50 送っている途中・送れなかった文：一覧の一番下（読み足しボタンの下）に出す', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.base.on(MSG_POST, () => Promise.reject(new TypeError('Failed to fetch')))
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await user.type(box, '送れない')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('button', { name: 'もう一度送る' })
    const { goTo } = await import('./test/jumpWorld.tsx')
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    const newer = mainButton(J.NEWER)
    expect(newer.compareDocumentPosition(thin) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(mainRow(174).compareDocumentPosition(thin) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('J51 同じ人が別のタブで送った：J40 と同じ（足さない・既読にしない）', async () => {
    const w = await openMiddle()
    w.base.msgs.push(tmk(301))
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 301 })
    await settleFor(100)
    noFollow(w)
    await expectIds(span(125, 174))
    toBottom(frame())
    await settleFor(60)
    expect(w.readSeqs()).toEqual([])
  })

  it('J52 編集中の文が覚えてあるメッセージが範囲の外：今の決まり（Q-95）と同じ。そのメッセージ 1 つをサーバーに聞く', async () => {
    const msgs = span(1, 300).map((n) => (n === 260 ? tmk(n) : tmk(n, { user: jiroUser })))
    const w = makeJumpWorld({ messages: msgs })
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    await waitMainRow(260)
    const edit = await actionButton(user, mainRow(260), '編集')
    await user.click(edit)
    const box = await screen.findByRole('textbox', { name: 'メッセージを編集' })
    await user.type(box, '書きかけ')
    // 別の会話へ移ってから、途中（260 の範囲の外）を開く。
    const { goTo } = await import('./test/jumpWorld.tsx')
    await goTo('/w/3/c/8')
    await settleFor(60)
    await goTo('/w/3/c/7?at=10')
    await waitMainRow(10)
    await waitFor(() => expect(w.count(/^GET \/api\/workspaces\/3\/conversations\/7\/messages\/260$/)).toBe(1))
    // 入力した文は、黙って消えない（編集の欄か、知らせの枠のどちらかに文が残っている）。
    await settleFor(100)
    const kept = document.body.innerHTML.includes('書きかけ') || Array.from(document.querySelectorAll('textarea,input')).some((el) => (el as HTMLInputElement).value.includes('書きかけ'))
    expect(kept).toBe(true)
  })

  it('J53 途中の間にチャンネルが削除された：途中でないときと同じ出し方', async () => {
    const a = makeJumpWorld({ count: 300 })
    renderApp('/w/3/c/7')
    await screen.findByRole('region', { name: '会話のメッセージ' })
    await connect()
    a.base.removeChannel(7)
    push({ type: 'channels', workspace_id: 3 })
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    await settleFor(200)
    const plain = pageText()
    cleanup()
    const b = makeJumpWorld({ count: 300 })
    renderApp('/w/3/c/7?at=150')
    await waitMainRow(150)
    await connect()
    b.base.removeChannel(7)
    push({ type: 'channels', workspace_id: 3 })
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    await settleFor(200)
    expect(pageText()).toBe(plain)
  })

  it('J53 途中の間にキックされた（ワークスペースが読めなくなった）：途中でないときと同じ出し方', async () => {
    const a = makeJumpWorld({ count: 300 })
    renderApp('/w/3/c/7')
    await screen.findByRole('region', { name: '会話のメッセージ' })
    await connect()
    a.when(/^GET \/api\/workspaces\/3$/, notFound404)
    a.when(/^GET \/api\/workspaces$/, () => new Response(JSON.stringify({ workspaces: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    push({ type: 'members', workspace_id: 3 })
    await settleFor(250)
    const plain = pageText()
    cleanup()
    const b = makeJumpWorld({ count: 300 })
    renderApp('/w/3/c/7?at=150')
    await waitMainRow(150)
    await connect()
    b.when(/^GET \/api\/workspaces\/3$/, notFound404)
    b.when(/^GET \/api\/workspaces$/, () => new Response(JSON.stringify({ workspaces: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    push({ type: 'members', workspace_id: 3 })
    await settleFor(250)
    expect(pageText()).toBe(plain)
  })

  it('J54 入っていないパブリックで「参加する」：途中のまま', async () => {
    const w = makeJumpWorld({ count: 300, cid: 10, channels: [ch(7, 'general', { general: true }), ch(10, 'lounge', { joined: false })] })
    const user = userEvent.setup()
    renderApp('/w/3/c/10?at=150')
    await waitMainRow(150)
    await user.click(screen.getByRole('button', { name: J.JOIN }))
    await screen.findByRole('textbox', { name: 'メッセージ' })
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/10?at=150'))
    await expectIds(span(125, 174))
    expect(mainButton(J.LATEST)).toBeInTheDocument()
    expect(w.count(/^GET \/api\/workspaces\/3\/conversations\/10\/messages$/)).toBe(0)
  })

  it('J55 ほかのタブでこの会話を既読にした（read の知らせ）：線は動かさない', async () => {
    await openMiddle(300, 130)
    const before = unreadLines()
    expect(before).toHaveLength(1)
    expect(isAbove(before[0] as HTMLElement, 131)).toBe(true)
    push({ type: 'read', workspace_id: 3, conversation_id: 7, seq: 200 })
    await settleFor(100)
    const after = unreadLines()
    expect(after).toHaveLength(1)
    expect(isAbove(after[0] as HTMLElement, 131)).toBe(true)
    expect(isBelow(after[0] as HTMLElement, 130)).toBe(true)
  })
})
