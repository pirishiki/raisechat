/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { createFakeFrame, installFakeLayout, setAutoFrame, type FakeFrame } from './fakeFrame.ts'
import { fireResize, installFakeResizeObserver } from './fakeResizeObserver.ts'
import { frame, makeJumpWorld, mainIds, openAt, replyIds, settleFor, type JumpWorld, waitMainRow } from './jumpWorld.tsx'
import { jiroUser, noticeOf, rep, taroUser, threadColumn, tmk, trange } from './threadWorld.tsx'
import { connect, installWatch, push, removeWatch } from './unreadWorld.tsx'
import { expect, vi } from 'vitest'

// 「かたまり 18 ③ の 3 つ目：隠して知らせる（K10・L-69）と、新しい分のボタン（newerPress・Q-487）」のテストの道具。
// 根拠：font-d/spec-k10.md・a-v25.md の K10 の節と「読み足し」の節・fixlist-v25.md。作った側のコードは見ていない（K5 までの今のコードの形だけ読んだ）。
//
// このテストの道具が決めた読み（仕様が文字にしていないところ）：
//   - 知らせのボタンの名前は「新しいメッセージ ↓」そのまま（件数なし。Q-486）。
//   - 読み上げの場所（role="status"）は、会話の枠（.ws-messages）のあと・入力欄（.composer）より前にある 1 つ。
//     見つけ方：枠を包む入れ物（枠の親）の中の [role=status] のうち、枠の外・入力欄の外で、枠より後ろにある最初のもの。
//   - 知らせの文（STOPPED）は、その読み上げの場所の文字として出る。

export const NOTICE = '新しいメッセージ ↓'
export const STOPPED = '読み込みをやめました。もう一度押せます'

// ---- 偽の道具（beforeEach / afterEach に使う） ----

export type Kit = { off: () => void }

export function installKit(): Kit {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
  const uninstallLayout = installFakeLayout()
  // 枠は、最初から窓 500px・一番下（scrollTop 0）として登録する。
  setAutoFrame({ clientHeight: 500 })
  const uninstallRO = installFakeResizeObserver()
  return {
    off: () => {
      uninstallRO()
      uninstallLayout()
      removeWatch()
      vi.useRealTimers()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      localStorage.clear()
      sessionStorage.clear()
    },
  }
}

// ---- 枠と人の動き ----

export function adoptFrame(el: HTMLElement = frame()): FakeFrame {
  return createFakeFrame({ adopt: el })
}

// 人が動かした：入力 → 位置 → scroll の出来事。
// 人が動かす前に、アプリが書いた分の scroll の出来事を届けておく（本物のブラウザーは、書いた次の描画の前に出す。
// 届けないと、書く前と同じ位置へ人が戻した時に「値が変わっていない」として出来事が出ず、人の動きを見落とす）。
export function humanTo(f: FakeFrame, fromBottom: number): void {
  f.flushScroll()
  fireEvent.wheel(f.frame, { deltaY: -100 })
  f.userScrollTo(fromBottom)
  f.flushScroll()
}

// 人が下へ戻った（一番下まで）。
export function humanBottom(f: FakeFrame): void {
  f.flushScroll()
  fireEvent.wheel(f.frame, { deltaY: 100 })
  f.userScrollTo(0)
  f.flushScroll()
}

// 押す前からの慣性のまね：入力なしの scroll の出来事だけ。
export function inertiaTo(f: FakeFrame, fromBottom: number): void {
  f.userScrollTo(fromBottom)
  f.flushScroll()
}

// ---- 知らせ・読み上げの場所 ----

export function columnOf(f: FakeFrame | HTMLElement): HTMLElement {
  const el = f instanceof HTMLElement ? f : f.frame
  const col = el.parentElement
  if (col === null) {
    throw new Error('枠の入れ物がない')
  }
  return col
}

// 知らせのボタン（本流の列か、スレッドの列。枠ごとに入れ物の中だけを探す）。なければ null。
export function noticeBtn(f: FakeFrame | HTMLElement): HTMLElement | null {
  return within(columnOf(f)).queryByRole('button', { name: NOTICE })
}

// 読み上げの場所（role="status"）：枠のあとの、入力欄より前の最初のもの。
export function statusAfter(f: FakeFrame | HTMLElement): HTMLElement | null {
  const el = f instanceof HTMLElement ? f : f.frame
  const hits = Array.from(columnOf(el).querySelectorAll<HTMLElement>('[role="status"]')).filter(
    (s) =>
      !el.contains(s) &&
      s.closest('.composer') === null &&
      (el.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  )
  return hits[0] ?? null
}

// 画面の読み上げの場所（role="status"）の文字の全部。
export function allStatusText(): string[] {
  return screen.queryAllByRole('status').map((s) => s.textContent ?? '')
}

export function announced(text: string): boolean {
  return allStatusText().some((t) => t.includes(text))
}

// ---- サーバー役 ----

let seqCursor = 0

// 次に使う番号の管理（テストごとに、最後の番号から始める）。
export function startSeq(last: number): void {
  seqCursor = last
}

export function nextSeq(): number {
  seqCursor += 1
  return seqCursor
}

export function afterCalls(w: JumpWorld): number {
  return w.afterCount()
}

// 新しい分の知らせ（message）。
export function pushMessage(seq: number, conversationId = 7): void {
  push({ type: 'message', workspace_id: 3, conversation_id: conversationId, seq })
}

// 取り込みを待つ（?after= の呼び出しが 1 回増え、画面が書き換わるまで）。
export async function waitFetched(w: JumpWorld, before: number, fetch = true): Promise<void> {
  if (fetch) {
    await waitFor(() => expect(w.afterCount()).toBeGreaterThan(before), { timeout: 5000 })
    await settleFor(40)
  } else {
    // 途中を出している間は、新しい分を聞かない（取り込まれないことを見るので、少し待つだけ）。
    await settleFor(120)
  }
}

// ほかの人（次郎）の新着が seq に届いた。取り込むまで待つ。
export async function arriveOther(w: JumpWorld, seq: number, fetch = true): Promise<void> {
  const before = w.afterCount()
  w.addNewer(seq, seq)
  pushMessage(seq)
  await waitFetched(w, before, fetch)
}

// 自分（太郎）が、別のタブで書いたものが seq に届いた。
export async function arriveOwnOtherTab(w: JumpWorld, seq: number, fetch = true): Promise<void> {
  const before = w.afterCount()
  w.base.msgs.push(tmk(seq))
  pushMessage(seq)
  await waitFetched(w, before, fetch)
}

// 削除済みで、返信が残っている親（Q-120 の墓標の行）が seq に届いた（書いた人は user）。
export async function arriveTombstone(w: JumpWorld, seq: number, user = jiroUser, fetch = true): Promise<void> {
  const before = w.afterCount()
  w.base.msgs.push(tmk(seq, { deleted: true, body: '', user }))
  w.base.msgs.push(rep(1000 + seq, seq))
  pushMessage(seq)
  await waitFetched(w, before, fetch)
}

// サーバーにだけ入れる（知らせは送らない。あとの resync で取り込む）。
export function addSilently(w: JumpWorld, seq: number): void {
  w.addNewer(seq, seq)
}

// 変わったものの知らせ（編集・削除）。
export async function pushChanged(w: JumpWorld): Promise<void> {
  const before = w.changedCount()
  push(noticeOf(w.base))
  await waitFor(() => expect(w.changedCount()).toBeGreaterThan(before), { timeout: 5000 })
  await settleFor(40)
}

export async function resync(w: JumpWorld, fetch = true): Promise<void> {
  const before = w.afterCount()
  push({ type: 'resync' })
  await waitFetched(w, before, fetch)
}

// 返事を待たせる（ある呼び出しの返事を open まで止めて、止めたあと fail なら失敗で返す）。
export function deferred() {
  let open: () => void = () => {}
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open: () => open() }
}

// ---- 世界を作る・開く ----

// 本流：自分（太郎）の発言 1〜count。人が動かして上を読む形を作れる。
export async function openMain(count = 80, extra: Parameters<typeof makeJumpWorld>[0] = {}): Promise<{ w: JumpWorld; f: FakeFrame }> {
  const w = makeJumpWorld({ messages: trange(1, count), ...extra })
  startSeq(count)
  await openAt('/w/3/c/7')
  await waitMainRow(count)
  await connect()
  await settleFor(40)
  const f = adoptFrame()
  fireResize()
  await settleFor(20)
  return { w, f }
}

// 上を読んでいる（一番下から離れた）形にする。
export async function startReading(f: FakeFrame, fromBottom = 300): Promise<void> {
  humanTo(f, fromBottom)
  await settleFor(20)
}

// 途中を出す会話（count 件。at のまわり 50 件）。
export async function openMiddle(count = 150, at = 75): Promise<{ w: JumpWorld; f: FakeFrame }> {
  const w = makeJumpWorld({ count })
  startSeq(count)
  await openAt(`/w/3/c/7?at=${at}`)
  await waitMainRow(at)
  await connect()
  await settleFor(40)
  const f = adoptFrame()
  fireResize()
  await settleFor(60)
  return { w, f }
}

// スレッドの列：本流は 1〜30（親 10 は太郎）、親 10 に返信 1〜30 件（次郎）。
export const THREAD_PARENT = 10
export async function openThreadWorld(replies = 30, prepare?: (w: JumpWorld) => void): Promise<{ w: JumpWorld; mainF: FakeFrame; threadF: FakeFrame }> {
  const w = makeJumpWorld({ count: 30 })
  prepare?.(w)
  for (let i = 1; i <= replies; i++) {
    w.base.msgs.push(rep(1000 + i, THREAD_PARENT))
  }
  startSeq(30)
  const { renderApp } = await import('./helpers.tsx')
  renderApp(`/w/3/c/7?thread=${THREAD_PARENT}`)
  await waitFor(() => expect(replyIds().length).toBeGreaterThan(0), { timeout: 5000 })
  await waitMainRow(30)
  await connect()
  await settleFor(40)
  const mainF = adoptFrame(frame())
  const threadFrame = within(threadColumn()).getByRole('region', { name: 'スレッドのメッセージ' })
  const threadF = adoptFrame(threadFrame)
  fireResize()
  await settleFor(30)
  return { w, mainF, threadF }
}

// スレッドの列に、ほかの人（次郎）の返信が届いた。
export async function replyArrives(w: JumpWorld, who = jiroUser): Promise<number> {
  const before = w.changedCount()
  const r = w.base.replyExt(THREAD_PARENT, '新しい返信', who)
  push(noticeOf(w.base))
  await waitFor(() => expect(w.changedCount()).toBeGreaterThan(before), { timeout: 5000 })
  await settleFor(40)
  return r.id
}

export { mainIds, replyIds, settleFor, fireResize, act, taroUser }
