import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, renderApp } from './test/helpers.tsx'
import {
  AFTER,
  AROUND,
  BEFORE,
  J,
  isAbove,
  isBelow,
  PANE,
  back,
  expectIds,
  frame,
  goTo,
  goToAgain,
  highlighted,
  LATEST_URL,
  mainButton,
  mainIds,
  mainRow,
  makeJumpWorld,
  openAt,
  openPushed,
  pageText,
  partner,
  queryFrame,
  queryMainButton,
  queryMainRow,
  queryNotFoundText,
  settleFor,
  span,
  tmk,
  toBottom,
  uniq,
  setupJumpSuite,
  waitMainRow,
  waitNoParam,
  down,
} from './test/jumpWorld.tsx'
import { ch } from './test/editWorld.tsx'
import { jiroUser } from './test/threadWorld.tsx'
import { connect, channelNav, push, unreadLines, advance } from './test/unreadWorld.tsx'
import { freezeWhen } from './test/frozenOpen.ts'
import { JUMP_HIGHLIGHT_MS } from './messages/jumpHighlight.ts'

// 「かたまり 16 画面①：検索の結果から会話の途中へ移る」のテスト（開いたとき・移り方・見た目）。
// 根拠は設計書（features.md の F-19「途中を出している会話の列の細かいところ」・F-11・F-14・F-41・2.1、screen-design.md の S-05、
// requirements.md の Q-214・Q-219・Q-235・Q-239〜Q-243）と、約束の形（jump-test-contract.md）だけ。
// 画面のコードの作りには合わせていない。まだ機能がないので、今は落ちてよい。
//
// 場面の表（J の番号は scenes16-jump.md）と、このファイルのテストの対応。
//   A 開いたとき     J01〜J17
//   E 移り方         J60〜J68
//   G 見た目・キー   J80・J83・J84（J81・J82 の幅・J85・J86 は it.todo）
// 新しい側の読み足し・最新へ：jump.newer.test.tsx、途中の間の出来事：jump.live.test.tsx、スレッド：jump.thread.test.tsx。

const ctx = setupJumpSuite()

// ======================================================================
// A. 開いたとき（本流）
// ======================================================================

describe('A 開いたとき（本流）', () => {
  it('J01 会話のまん中の N：?around=N を 1 回。N を真ん中あたり・フォーカス・目立たせ。上と下に読み足しのボタン、入力欄の上に「最新のメッセージへ」', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    const row = await waitMainRow(150)
    await expectIds(span(125, 174))
    expect(w.queries()).toEqual(['around=150'])
    expect(w.latestCount()).toBe(0)
    expect(ctx.guard.centered(row)).toBe(true)
    expect(row).toHaveFocus()
    expect(highlighted(row)).toBe(true)
    expect(mainButton(J.OLDER)).toBeInTheDocument()
    expect(mainButton(J.NEWER)).toBeInTheDocument()
    const latest = mainButton(J.LATEST)
    // 「最新のメッセージへ」は、入力欄のすぐ上（入力欄より前にある）。
    const box = screen.getByRole('textbox', { name: 'メッセージ' })
    expect(latest.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 場所は at を持ったまま。
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=150'))
  })

  it('J02 N が会話の最初のあたり：「さらに古い…」はない。N は出ていて、見える中でいちばん真ん中に近い位置へ', async () => {
    makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=5')
    const row = await waitMainRow(5)
    await expectIds(span(1, 29))
    expect(queryMainButton(J.OLDER)).toBeNull()
    expect(mainButton(J.NEWER)).toBeInTheDocument()
    expect(ctx.guard.centered(row)).toBe(true)
    expect(row).toHaveFocus()
  })

  it('J03 N が最新のあたり：ボタン 2 つなし・at を外す（履歴は増やさない）・開いた直後は一番下へ飛ばさず N を見える所に', async () => {
    const w = makeJumpWorld({ count: 60 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=50')
    const row = await waitMainRow(50)
    await expectIds(span(25, 60))
    expect(w.queries()).toEqual(['around=50'])
    await waitNoParam('at')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(queryMainButton(J.NEWER)).toBeNull()
    expect(queryMainButton(J.LATEST)).toBeNull()
    expect(ctx.guard.centered(row)).toBe(true)
    // 一番下へ送る書き込みはしない。
    // 数えるのは、いま出ている会話の列への書き込みだけ（先に開いた別の会話の列は、ふつうに一番下を見せてよい）。
    expect(ctx.guard.tops.filter((t) => t.el === frame()).every((t) => t.value < PANE.bottom)).toBe(true)
    // 「戻る」は、at の場所ではなく、その前の場所へ戻る（履歴を足していない）。
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J04 N が一番新しいメッセージ：J03 と同じ。見ている条件がそろい、一番下が見えていれば既読（範囲はその返事の一番新しい番号から）', async () => {
    const w = makeJumpWorld({ count: 60, readSeq: 55 })
    await openAt('/w/3/c/7?at=60')
    await waitMainRow(60)
    await expectIds(span(35, 60))
    await waitNoParam('at')
    expect(queryMainButton(J.NEWER)).toBeNull()
    toBottom(frame())
    await waitFor(() => expect(w.readSeqs()).toContain(60))
    expect(w.readSeqs().every((s) => s === 60)).toBe(true)
  })

  it('J05 N が消され、返信も残っていない：列の上に文と「閉じる」。次のメッセージを真ん中あたり。フォーカスは文', async () => {
    const w = makeJumpWorld({ count: 100 })
    w.base.deleteExt(50)
    await openAt('/w/3/c/7?at=50')
    await waitMainRow(51)
    await expectIds([...span(25, 49), ...span(51, 75)])
    const text = screen.getByText(J.NOT_FOUND)
    expect(text).toHaveFocus()
    expect(screen.getByRole('button', { name: J.CLOSE })).toBeInTheDocument()
    expect(queryMainRow(50)).toBeNull()
    expect(ctx.guard.centered(mainRow(51))).toBe(true)
    // 目立たせる行はない（消えたメッセージは出ていない）。
    expect(mainIds().some((id) => highlighted(mainRow(id)))).toBe(false)
  })

  it('J06 N が消されたが返信が残っている親：「このメッセージは削除されました」の行を真ん中・目立たせる。見つからないの文は出さない', async () => {
    const w = makeJumpWorld({ count: 100 })
    w.base.replyExt(50, '返信です')
    w.base.deleteExt(50)
    await openAt('/w/3/c/7?at=50')
    const row = await waitMainRow(50)
    expect(within(row).getByText(/このメッセージは削除されました/)).toBeInTheDocument()
    expect(highlighted(row)).toBe(true)
    expect(ctx.guard.centered(row)).toBe(true)
    expect(screen.queryByText(J.NOT_FOUND)).toBeNull()
  })

  it('J07 N が最新より大きい：前の 25 件だけ。見つからないの文。新しい側にないので at を外す', async () => {
    const w = makeJumpWorld({ count: 60 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=100')
    await expectIds(span(36, 60))
    expect(w.queries()).toEqual(['around=100'])
    expect(screen.getByText(J.NOT_FOUND)).toHaveFocus()
    await waitNoParam('at')
    expect(queryMainButton(J.NEWER)).toBeNull()
    expect(queryMainButton(J.LATEST)).toBeNull()
    // 文は、「閉じる」を押すまで出しておく（at を外しても消えない）。
    expect(screen.getByText(J.NOT_FOUND)).toBeInTheDocument()
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  const badAts: [string, string][] = [
    ['数字でない', 'abc'],
    ['0', '0'],
    ['マイナス', '-1'],
    ['小数', '1.5'],
    ['空', ''],
    ['0 で始まる', '007'],
    ['+ 付き（%2B）', '%2B5'],
    ['指数', '1e3'],
    ['前の空白', '%205'],
    ['全角の数字', encodeURIComponent('５')],
    ['17 けた', '12345678901234567'],
    ['16 けただが、数として正しく扱える大きさを超える（Q-245）', '9007199254740992'],
    ['16 けたの一番大きい数（丸まると 17 けたになる。Q-245）', '9999999999999999'],
  ]
  it.each(badAts)('J08 at の形が違う（%s）：ふつうに開く（around は呼ばない）・at を外す（履歴は増やさない）', async (_name, value) => {
    const w = makeJumpWorld({ count: 120 })
    await openPushed('/w/3/c/8', `/w/3/c/7?at=${value}`)
    await expectIds(span(71, 120))
    expect(w.aroundCount()).toBe(0)
    expect(w.latestCount()).toBe(1)
    await waitNoParam('at')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(queryMainButton(J.LATEST)).toBeNull()
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J08 at が数として正しく扱える一番大きい数（9007199254740991）なら受け付ける（Q-245）', async () => {
    const w = makeJumpWorld({ count: 60 })
    await openAt('/w/3/c/7?at=9007199254740991')
    await expectIds(span(36, 60))
    expect(w.queries()[0]).toBe('around=9007199254740991')
  })

  it('J08 at が 16 けたなら受け付ける（?around= で聞く。最新より大きいので、見つからないの文）', async () => {
    const w = makeJumpWorld({ count: 60 })
    await openAt('/w/3/c/7?at=1234567890123456')
    await expectIds(span(36, 60))
    expect(w.queries()[0]).toBe('around=1234567890123456')
    expect(screen.getByText(J.NOT_FOUND)).toBeInTheDocument()
  })

  it('J09 at が 2 つ（?at=5&at=6）：J08 と同じ（ふつうに開き、at を外す）', async () => {
    const w = makeJumpWorld({ count: 120 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=5&at=6')
    await expectIds(span(71, 120))
    expect(w.aroundCount()).toBe(0)
    await waitNoParam('at')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J10 ない会話（at つき）は、at のないときと同じ出し方', async () => {
    makeJumpWorld({ count: 10 })
    renderApp('/w/3/c/99')
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await settleFor(120)
    const plain = pageText()
    cleanup()
    makeJumpWorld({ count: 10 })
    renderApp('/w/3/c/99?at=5')
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await settleFor(120)
    expect(pageText()).toBe(plain)
    expect(screen.queryByText(J.NOT_FOUND)).toBeNull()
  })

  it('J10 読めない会話（まわりの読み込みが 404）は、at のないときと同じ出し方', async () => {
    const w1 = makeJumpWorld({ count: 100 })
    w1.when(/^GET \/api\/workspaces\/3\/conversations\/7\/messages$/, () => new Response(JSON.stringify({ code: 'not_found', message: '見つかりません' }), { status: 404, headers: { 'Content-Type': 'application/json' } }))
    renderApp('/w/3/c/7')
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await settleFor(150)
    const plain = pageText()
    cleanup()
    const w2 = makeJumpWorld({ count: 100 })
    w2.when(AROUND, () => new Response(JSON.stringify({ code: 'not_found', message: '見つかりません' }), { status: 404, headers: { 'Content-Type': 'application/json' } }))
    renderApp('/w/3/c/7?at=50')
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await settleFor(150)
    expect(pageText()).toBe(plain)
  })

  it('J10 削除されたチャンネルは、at のないときと同じ出し方', async () => {
    const w1 = makeJumpWorld({ count: 100 })
    w1.base.removeChannel(7)
    renderApp('/w/3/c/7')
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await settleFor(150)
    const plain = pageText()
    cleanup()
    const w2 = makeJumpWorld({ count: 100 })
    w2.base.removeChannel(7)
    renderApp('/w/3/c/7?at=50')
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await settleFor(150)
    expect(pageText()).toBe(plain)
  })

  it('J11 入っていないパブリック：のぞくと同じ形＋まわり。「最新のメッセージへ」は「参加する」の上', async () => {
    makeJumpWorld({ count: 100, cid: 10, readSeq: 10, channels: [ch(7, 'general', { general: true }), ch(10, 'lounge', { joined: false })] })
    renderApp('/w/3/c/10?at=50')
    await waitMainRow(50)
    await expectIds(span(25, 74))
    const join = screen.getByRole('button', { name: J.JOIN })
    const latest = mainButton(J.LATEST)
    expect(latest.compareDocumentPosition(join) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
  })

  it('J12 DM（相手がいる）：相手の名前を出す（一覧の列になくても。Q-219）', async () => {
    makeJumpWorld({ count: 100, cid: 20, dm: { hidden: true } })
    renderApp('/w/3/c/20?at=50')
    await waitMainRow(50)
    await expectIds(span(25, 74))
    expect(screen.getAllByText(partner.display_name).length).toBeGreaterThan(0)
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })

  it('J12 DM（相手がいない）：今と同じ出し方（入力欄の代わりに「この人はワークスペースにいません」）', async () => {
    makeJumpWorld({ count: 100, cid: 20, dm: { active: false } })
    renderApp('/w/3/c/20?at=50')
    await waitMainRow(50)
    expect(screen.getByText('この人はワークスペースにいません')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
  })

  it('J13 未読の線：最初の未読が範囲の中なら、その上に線', async () => {
    makeJumpWorld({ count: 300, readSeq: 140 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await expectIds(span(125, 174))
    const lines = unreadLines()
    expect(lines).toHaveLength(1)
    const line = lines[0] as HTMLElement
    expect(isAbove(line, 141)).toBe(true)
    expect(isBelow(line, 140)).toBe(true)
  })

  it('J14 未読の線：最初の未読が、まだ読んでいない新しい側なら線なし。読み足して出たら引く', async () => {
    makeJumpWorld({ count: 300, readSeq: 180 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    expect(unreadLines()).toHaveLength(0)
    await user.click(mainButton(J.NEWER))
    await waitMainRow(181)
    const lines = unreadLines()
    expect(lines).toHaveLength(1)
    expect(isAbove(lines[0] as HTMLElement, 181)).toBe(true)
    expect(isBelow(lines[0] as HTMLElement, 180)).toBe(true)
  })

  it('J15 未読の線：出ている一番古い番号が「どこまで読んだか」より大きく、古い側にまだあれば線なし。上へ読んで分かったら引く', async () => {
    makeJumpWorld({ count: 300, readSeq: 100 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    expect(unreadLines()).toHaveLength(0)
    await user.click(mainButton(J.OLDER))
    await waitMainRow(101)
    const lines = unreadLines()
    expect(lines).toHaveLength(1)
    expect(isAbove(lines[0] as HTMLElement, 101)).toBe(true)
    expect(isBelow(lines[0] as HTMLElement, 100)).toBe(true)
  })

  it('J15 ふつうに開いたときも同じ決まり（今の穴の直し）：一番古い 251 が「どこまで読んだか」100 より大きく、古い側がまだあれば線なし', async () => {
    makeJumpWorld({ count: 300, readSeq: 100 })
    await openAt('/w/3/c/7')
    await expectIds(span(251, 300))
    await settleFor(60)
    expect(unreadLines()).toHaveLength(0)
  })

  it('J15 一番古い行が自分の発言でも、同じ（線なし）', async () => {
    const msgs = span(1, 300).map((n) => (n === 125 ? { ...makeOwn(n) } : makeOther(n)))
    makeJumpWorld({ messages: msgs, readSeq: 50 })
    await openAt('/w/3/c/7?at=150')
    await expectIds(span(125, 174))
    expect(unreadLines()).toHaveLength(0)
  })

  it('J16 まわりの読み込みが通信で失敗：「サーバーに届きません…」「もう一度試す」。押すと、同じ N のまわりを読み直す（最新は読まない）', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.when(AROUND, down, 1)
    const user = userEvent.setup()
    renderApp('/w/3/c/7?at=150')
    expect(await screen.findByText(J.UNREACHABLE)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: J.RETRY }))
    await waitMainRow(150)
    expect(w.queries()).toEqual(['around=150', 'around=150'])
    expect(w.latestCount()).toBe(0)
    await expectIds(span(125, 174))
  })

  it('J16 つながった（hello）でも、同じ N のまわりを読み直す', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.when(AROUND, down, 1)
    renderApp('/w/3/c/7?at=150')
    expect(await screen.findByText(J.UNREACHABLE)).toBeInTheDocument()
    await connect()
    await waitMainRow(150)
    expect(w.queries().filter((q) => q === 'around=150').length).toBe(2)
    expect(w.latestCount()).toBe(0)
  })

  it('J16 「取り直して」（resync）の知らせでも、同じ N のまわりを読み直す', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.when(AROUND, down, 1)
    renderApp('/w/3/c/7?at=150')
    expect(await screen.findByText(J.UNREACHABLE)).toBeInTheDocument()
    await connect()
    await settleFor(40)
    push({ type: 'resync' })
    await waitMainRow(150)
    expect(w.latestCount()).toBe(0)
    expect(w.queries().every((q) => q === 'around=150' || q.startsWith('changed_after='))).toBe(true)
  })

  it('J17 メッセージが 1 件もない会話で at：0 件の出し方＋見つからないの文', async () => {
    makeJumpWorld({ count: 0 })
    renderApp('/w/3/c/7?at=5')
    expect(await screen.findByText(J.EMPTY)).toBeInTheDocument()
    expect(screen.getByText(J.NOT_FOUND)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: J.CLOSE })).toBeInTheDocument()
  })
})

function makeOwn(n: number) {
  return tmk(n)
}
function makeOther(n: number) {
  return tmk(n, { user: jiroUser })
}

// ======================================================================
// E. 移り方
// ======================================================================

describe('E 移り方', () => {
  it('J60 同じ会話の別の at：「読み込んでいます…」→ まわり → 目立たせる', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const gate = w.hold(AROUND)
    await goTo('/w/3/c/7?at=50')
    expect(await screen.findByText(J.LOADING)).toBeInTheDocument()
    gate.open()
    const row = await waitMainRow(50)
    await expectIds(span(25, 74))
    expect(highlighted(row)).toBe(true)
    expect(row).toHaveFocus()
    expect(w.aroundCount()).toBe(2)
  })

  const staleKinds: [string, string][] = [
    ['まわり', 'around'],
    ['読み足し', 'newer'],
    ['最新へ', 'latest'],
    ['古い分', 'older'],
  ]
  it.each(staleKinds)('J60 前の at の返事（%s）は、あとから届いても使わない', async (_name, kind) => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    let gate: { open: () => void }
    if (kind === 'around') {
      gate = w.hold(/around=150$/)
      renderApp('/w/3/c/7?at=150')
      await screen.findByRole('navigation', { name: 'チャンネル' })
    } else {
      await openAt('/w/3/c/7?at=150')
      await waitMainRow(150)
      gate = w.hold(kind === 'newer' ? AFTER : kind === 'latest' ? LATEST_URL : BEFORE)
      await user.click(mainButton(kind === 'newer' ? J.NEWER : kind === 'latest' ? J.LATEST : J.OLDER))
    }
    await goTo('/w/3/c/7?at=50')
    await waitMainRow(50)
    gate.open()
    await settleFor(80)
    await expectIds(span(25, 74))
    expect(uniq(mainIds())).toBe(true)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=50'))
  })

  it('J61 今の列に出ているメッセージの at：J60 と同じ（読み直す）', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const gate = w.hold(AROUND)
    await goTo('/w/3/c/7?at=160')
    expect(await screen.findByText(J.LOADING)).toBeInTheDocument()
    gate.open()
    const row = await waitMainRow(160)
    expect(w.queries()).toEqual(['around=150', 'around=160'])
    expect(highlighted(row)).toBe(true)
    expect(row).toHaveFocus()
    await expectIds(span(135, 184))
  })

  it('J62 同じ at をもう一度開く（場所が同じ）：読み直す。目立たせの 3 秒は数え直す。履歴は増やさない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeJumpWorld({ count: 300 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    await waitMainRow(150)
    await advance(2000)
    // 検索の結果をもう一度押した形（場所の印 openedAt が変わる）。印のない同じ場所への移り（スレッドを開くなど）では作り直さない。
    // 目立たせの 3 秒の待ちを製品が置き直した瞬間に印をつける（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      await goToAgain('/w/3/c/7?at=150')
      await waitMainRow(150)
    }, { timer: JUMP_HIGHLIGHT_MS, site: 'MessagePane.tsx' })
    const row = mainRow(150)
    expect(w.aroundCount()).toBe(2)
    expect(highlighted(row)).toBe(true)
    // 1 回目から数えると 3 秒をこえているが、2 回目から数え直すので、3 秒の 1ms 前までは目立たせている。
    await advance(clock.left(JUMP_HIGHLIGHT_MS) - 1)
    expect(highlighted(mainRow(150))).toBe(true)
    await advance(1)
    expect(highlighted(mainRow(150))).toBe(false)
    clock.resume()
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J63 一覧の列で同じ会話をもう一度押す：最新を読み直す・at なし', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.click(within(channelNav()).getByRole('link', { name: /general/ }))
    await expectIds(span(251, 300))
    expect(w.latestCount()).toBe(1)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(queryMainButton(J.LATEST)).toBeNull()
  })

  it('J64 戻る/進むで at ありから at なしへ：最新を読み直す', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openPushed('/w/3/c/7', '/w/3/c/7?at=150')
    await waitMainRow(150)
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await expectIds(span(251, 300))
    expect(w.latestCount()).toBeGreaterThanOrEqual(2)
  })

  it('J64 戻るで at なしから at ありへ：そのまわりを出す', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await goTo('/w/3/c/7?at=50')
    await waitMainRow(50)
    await back()
    await waitMainRow(150)
    await expectIds(span(125, 174))
    expect(w.queries().filter((q) => q === 'around=150').length).toBe(2)
  })

  it('J64b 移った行にフォーカスがあるまま「戻る」で別の会話へ：行は消える。フォーカスは会話の名前（F-11「押したものが消えるとき」）', async () => {
    makeJumpWorld({ count: 300 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    const row = await waitMainRow(150)
    expect(row).toHaveFocus()
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(row.isConnected).toBe(false)
    // どこにもない（ページの頭）にはしない。会話の名前（見出し）へ移す。
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
    expect(document.activeElement).toHaveTextContent('random')
  })

  it('J64c 一覧の列のリンクを押して別の会話へ：押したリンクにフォーカスが残る（動かさない）', async () => {
    makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const link = within(screen.getByRole('navigation', { name: 'チャンネル' })).getByRole('link', { name: /random/ })
    await user.click(link)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    await settleFor(60)
    expect(link).toHaveFocus()
  })

  it('J65 ほかの会話へ移って戻る（一覧の列）：ふつうに開く', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.click(within(channelNav()).getByRole('link', { name: /random/ }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    await user.click(within(channelNav()).getByRole('link', { name: /general/ }))
    await expectIds(span(251, 300))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(w.latestCount()).toBe(1)
  })

  it('J66 at の場所で読み込み直す：同じまわり', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    cleanup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await expectIds(span(125, 174))
    expect(w.queries()).toEqual(['around=150', 'around=150'])
  })

  it('J67 読み込み中に別の会話へ：前の返事を使わない', async () => {
    const w = makeJumpWorld({ count: 300 })
    const gate = w.hold(AROUND)
    renderApp('/w/3/c/7?at=150')
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await goTo('/w/3/c/8')
    expect(await screen.findByText(J.EMPTY)).toBeInTheDocument()
    gate.open()
    await settleFor(80)
    expect(mainIds()).toEqual([])
    expect(screen.getByText(J.EMPTY)).toBeInTheDocument()
  })

  it('J68 目立たせている間に別の at へ移る：前の目立たせは止まる（あとで別の行が光らない・消えない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    makeJumpWorld({ count: 300 })
    // 前の行の目立たせの 3 秒の待ちを置いた時刻も、印で覚える（画面設計書 5・L-73・Q-563）。
    const first = await freezeWhen(async () => {
      await openAt('/w/3/c/7?at=150')
      await waitMainRow(150)
    }, { timer: JUMP_HIGHLIGHT_MS, site: 'MessagePane.tsx' })
    // Date.now は偽の時計の時刻。
    const firstAt = Date.now() - first.elapsed()
    first.resume()
    // 新しい行の目立たせの 3 秒の待ちを製品が置いた瞬間に印をつける。
    const clock = await freezeWhen(async () => {
      await goTo('/w/3/c/7?at=50')
      await waitMainRow(50)
    }, { timer: JUMP_HIGHLIGHT_MS, site: 'MessagePane.tsx' })
    const secondAt = Date.now() - clock.elapsed()
    // 新しい待ちを置いた時点で、前の 3 秒はまだ切れていない（切れていたら、止まるかを確かめられない）。
    // 2 つの間を空けないので、前の待ちは、新しい 3 秒の間のどこかで切れる時刻にある。
    expect(secondAt - firstAt).toBeLessThan(JUMP_HIGHLIGHT_MS)
    // 前の 3 秒が生きていたら、この間に新しい目立たせを消してしまう。
    await advance(clock.left(JUMP_HIGHLIGHT_MS) - 1)
    expect(highlighted(mainRow(50))).toBe(true)
    await advance(1)
    expect(highlighted(mainRow(50))).toBe(false)
  })

  it('J68 画面を離れて（別の会話→戻る）も、前の目立たせで別の行が光らない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await advance(1000)
    await goTo('/w/3/c/8')
    await goTo('/w/3/c/7')
    await expectIds(span(251, 300))
    await advance(4000)
    expect(mainIds().some((id) => highlighted(mainRow(id)))).toBe(false)
  })
})

// ======================================================================
// G. 見た目・キーボード・読み上げ
// ======================================================================

describe('G 見た目・キーボード・読み上げ', () => {
  it('J80 3 秒たつと、背景と枠の線（data-highlight）を外す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    makeJumpWorld({ count: 300 })
    // 目立たせの 3 秒の待ちを製品が置いた瞬間に印をつけて、3 秒のちょうど前後で見る（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      await openAt('/w/3/c/7?at=150')
      await waitMainRow(150)
    }, { timer: JUMP_HIGHLIGHT_MS, site: 'MessagePane.tsx' })
    await advance(clock.left(JUMP_HIGHLIGHT_MS) - 1)
    expect(highlighted(mainRow(150))).toBe(true)
    await advance(1)
    expect(highlighted(mainRow(150))).toBe(false)
  })


  it.todo('J81 画像があとから読めて高さが変わっても、人がスクロールするまで N が見える位置を保つ（jsdom は画像を読まず、高さ・配置がない。本物のブラウザーで確かめる）')

  it('J82 狭い画面：会話の画面が出て、N が真ん中あたり（scrollIntoView が center）', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.split(', ').includes('(max-width: 767px)'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }))
    makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    const row = await waitMainRow(150)
    expect(ctx.guard.centered(row)).toBe(true)
    expect(queryFrame()).not.toBeNull()
  })

  it.todo('J82 ボタン（読み足し・最新へ・閉じる）は 44px 以上（jsdom は CSS の大きさを計算しない。本物のブラウザーで確かめる）')

  it('J83 Tab の順：メッセージの枠 → さらに新しい… → 薄いメッセージのボタン → 最新のメッセージへ → 入力欄', async () => {
    const w = makeJumpWorld({ count: 300 })
    // 送れなかった文（薄いメッセージ）を作ってから、途中へ移る。
    w.base.on('POST /api/workspaces/3/conversations/7/messages', () => Promise.reject(new TypeError('Failed to fetch')))
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await user.type(box, '送れない文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('button', { name: 'もう一度送る' })
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
    const wanted = new Map<HTMLElement, string>([
      [frame(), '枠'],
      [mainButton(J.NEWER), '新しい'],
      [screen.getByRole('button', { name: 'もう一度送る' }), 'もう一度送る'],
      [screen.getByRole('button', { name: '取り消す' }), '取り消す'],
      [mainButton(J.LATEST), '最新へ'],
      [screen.getByRole('textbox', { name: 'メッセージ' }), '入力欄'],
    ])
    // 画面のコードは正の tabIndex を使わない（使えば、この確かめ方は成り立たない）。その間、Tab の順は画面の並び（DOM の順）と同じ。
    // 1 回ずつ Tab を押すと、50 行の中の操作を全部たどるので時間がかかりすぎる。並びから、Tab で止まるものの順を取る。
    const tabbable = Array.from(
      document.querySelectorAll<HTMLElement>('a[href], button, textarea, input, select, [tabindex]'),
    ).filter((el) => el.tabIndex >= 0 && !el.hasAttribute('disabled') && el.closest('[hidden]') === null)
    expect(tabbable.some((el) => el.tabIndex > 0)).toBe(false)
    const seen = tabbable.map((el) => wanted.get(el)).filter((label) => label !== undefined)
    expect(seen).toEqual(['枠', '新しい', 'もう一度送る', '取り消す', '最新へ', '入力欄'])
    // 枠から 1 回 Tab を押すと、行の中の操作の次に「さらに新しい…」へ届く（実際のキーでも、枠が始まりになっていること）。
    frame().focus()
    await user.tab()
    expect(frame().contains(document.activeElement)).toBe(true)
  })

  it('J84 見つからないの文：読み上げは、フォーカスで 1 回だけ（知らせの役割・aria-live で二重に読まない）。「閉じる」で文が消え、フォーカスは枠', async () => {
    const w = makeJumpWorld({ count: 100 })
    w.base.deleteExt(50)
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=50')
    await waitMainRow(51)
    const text = screen.getByText(J.NOT_FOUND)
    expect(text).toHaveFocus()
    expect(text.closest('[aria-live]')).toBeNull()
    expect(text.closest('[role="alert"], [role="status"], [role="log"]')).toBeNull()
    expect(text.getAttribute('tabindex')).toBe('-1')
    await user.click(screen.getByRole('button', { name: J.CLOSE }))
    expect(queryNotFoundText()).toBeNull()
    expect(frame()).toHaveFocus()
  })


  it.todo('J86 画面の色を高いコントラストにしても、枠の線が見える（forced-colors は CSS。jsdom は計算しない。本物のブラウザーで確かめる）')
})

