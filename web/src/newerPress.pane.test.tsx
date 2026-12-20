import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AFTER, J, LATEST_URL, down, mainButton, mainIds } from './test/jumpWorld.tsx'
import { unreadLines } from './test/unreadWorld.tsx'
import {
  STOPPED,
  allStatusText,
  announced,
  deferred,
  humanTo,
  inertiaTo,
  installKit,
  openMiddle,
  settleFor,
  statusAfter,
  type Kit,
} from './test/hideWorld.tsx'
import type { FakeFrame } from './test/fakeFrame.ts'

// 「かたまり 18 ③ の 3 つ目」の、新しい分のボタン（newerPress・Q-485・Q-487）の画面のテスト。
// 根拠：font-d/spec-k10.md の「新しい分のボタン」・a-v25.md の「読み足し」の節・fixlist-v25.md の 7。
// 状態 × 出来事の表（hideNotice.pane.test.tsx）の E10 の列（状態 S4：途中を出している）は、ここで見る。見出しの [S4×E10a〜d] はその印。
//
// 内部の newerPress は外から見えないので、見えるもので確かめる：
//   立っているか → 「押したあとに新しい入力＋自分のでない scroll が来ると、返事を捨てる」が起きるか（立っていなければ起きない）
//   消えているか → 前の押しの「新しい入力」が、次の押しに持ちこされないこと
//
// 仕様で決まっていなくて、このテストが決めた読み：
//   R8 最新への読み直し中に新しい分のボタンを押せない時の「理由」は、role="status" の文字に「最新」を含むもの（文面は仕様にない）。
//   R9 「新しい入力」は、枠への wheel（前に wheel がなかったので、新しい入力になる）。そのあとの自分のでない scroll は userScrollTo＋flushScroll。
//   R10 捨てる時、返事が失敗でも（失敗の返事より前に見る＝fixlist 7）、「もう一度試す」の失敗の出し方にはせず、ボタンを押せる形に戻す。

let kit: Kit | null = null

beforeEach(() => {
  kit = installKit()
})

afterEach(() => {
  kit?.off()
  kit = null
})

// 人が動かす：新しい入力（wheel）→ 位置が変わる scroll の出来事。
function nudge(f: FakeFrame): void {
  const now = f.fromBottom()
  humanTo(f, now > 120 ? now - 60 : now + 60)
}

const afterQueries = (w: { queries: () => string[] }) => w.queries().filter((q) => q.startsWith('after='))
const pressNewer = () => fireEvent.click(mainButton(J.NEWER))

describe('新しい分のボタン：届く・捨てる・失敗・最新への読み直し', () => {
  it('[S4×E10a] 押すと、新しい分を 1 回読んで、行が足される。ボタンは「読み込んでいます…」を経て元に戻る', async () => {
    const { w } = await openMiddle(150, 75)
    pressNewer()
    await waitFor(() => expect(mainIds()).toContain(100), { timeout: 8000 })
    expect(afterQueries(w)).toHaveLength(1)
    expect(announced(STOPPED)).toBe(false)
  }, 30000)

  it('[S4×E10a] 押す前からの慣性だけ（押したあとの新しい入力なし）なら、返事は捨てずに一覧に入れる', async () => {
    const { w, f } = await openMiddle(150, 75)
    nudge(f) // 押す前の人の動き（待ちが始まる）
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    // 慣性：入力はなく、scroll の出来事だけ
    inertiaTo(f, f.fromBottom() + 30)
    await settleFor(30)
    hold.open()
    await waitFor(() => expect(mainIds()).toContain(100), { timeout: 8000 })
    expect(announced(STOPPED)).toBe(false)
  }, 30000)

  it('[S4×E10b] 返事が届く前に、新しい入力に続いて自分のでない scroll が来たら、返事を捨てる：一覧に入れず、ボタンを押せる形に戻し、読み上げで知らせる', async () => {
    const { w, f } = await openMiddle(150, 75)
    const before = mainIds()
    const readsBefore = w.readSeqs()
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    nudge(f)
    await settleFor(30)
    hold.open()
    await waitFor(() => expect(announced(STOPPED)).toBe(true), { timeout: 5000 })
    // 副作用が何も走っていない：行は足されず、既読も未読の線も増えず、ボタンは元の名前で押せる。
    expect(mainIds()).toEqual(before)
    expect(w.readSeqs()).toEqual(readsBefore)
    expect(unreadLines()).toHaveLength(0)
    const btn = mainButton(J.NEWER)
    expect(btn.textContent).toBe(J.NEWER)
    expect(btn).not.toHaveAttribute('aria-disabled', 'true')
    // 次に押すと、同じ範囲（同じ after=）を読み直す（抜けも二重もない）。読めたら足される。
    pressNewer()
    await waitFor(() => expect(mainIds()).toContain(100), { timeout: 8000 })
    const queries = afterQueries(w)
    expect(queries).toHaveLength(2)
    expect(queries[1]).toBe(queries[0])
  }, 30000)

  it('[S4×E10b] 読み上げの場所（role="status"）が、捨てた時の文を読む。場所はいつも DOM にある', async () => {
    const { w, f } = await openMiddle(150, 75)
    const region = statusAfter(f)
    expect(region, '押す前から読み上げの場所がある').not.toBeNull()
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    nudge(f)
    hold.open()
    await waitFor(() => expect(region?.textContent ?? '').toContain(STOPPED), { timeout: 5000 })
    expect(statusAfter(f)).toBe(region)
  }, 30000)

  it('[S4×E10b] 返事が失敗でも、先に「捨てる」を見る：失敗の出し方（「もう一度試す」）にはせず、押せる形に戻す（R10）', async () => {
    const { w, f } = await openMiddle(150, 75)
    const gate = deferred()
    w.when(
      AFTER,
      async () => {
        await gate.wait
        return down(undefined)
      },
      1,
    )
    pressNewer()
    await waitFor(() => expect(w.afterCount()).toBe(1))
    nudge(f)
    await settleFor(30)
    gate.open()
    await waitFor(() => expect(announced(STOPPED)).toBe(true), { timeout: 5000 })
    expect(screen.queryByText(J.NEWER_FAILED)).toBeNull()
    expect(mainButton(J.NEWER).textContent).toBe(J.NEWER)
  }, 30000)

  it('[S4×E10b] 押したあとに動かしたのは、押す前の newerPress に持ちこさない：終わった押し（届いた）のあとの入力は、次の押しを捨てない', async () => {
    const { w, f } = await openMiddle(150, 75)
    pressNewer()
    await waitFor(() => expect(mainIds()).toContain(100), { timeout: 8000 })
    // 押しが終わったあとの人の動き（立っている newerPress はない）
    nudge(f)
    await settleFor(30)
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    hold.open()
    await waitFor(() => expect(mainIds()).toContain(149), { timeout: 8000 })
    expect(announced(STOPPED)).toBe(false)
  }, 40000)

  it('[S4×E10c] 失敗した時は、今の出し方のまま：「新しいメッセージを読み込めませんでした。」と「もう一度試す」。読み上げの「やめました」は出ない', async () => {
    const { w } = await openMiddle(150, 75)
    w.when(AFTER, down, 1)
    pressNewer()
    await screen.findByText(J.NEWER_FAILED)
    expect(mainButton(J.RETRY)).toBeInTheDocument()
    expect(announced(STOPPED)).toBe(false)
    fireEvent.click(mainButton(J.RETRY))
    await waitFor(() => expect(mainIds()).toContain(100), { timeout: 8000 })
    expect(announced(STOPPED)).toBe(false)
  }, 30000)

  it('[S4×E10c] 失敗のあとに人が動かしたものは、次の押しに持ちこされない（失敗でも newerPress は finally で消える）', async () => {
    const { w, f } = await openMiddle(150, 75)
    w.when(AFTER, down, 1)
    pressNewer()
    await screen.findByText(J.NEWER_FAILED)
    nudge(f)
    await settleFor(30)
    const hold = w.hold(AFTER, 1)
    fireEvent.click(mainButton(J.RETRY))
    await waitFor(() => expect(hold.held.count).toBe(1))
    hold.open()
    await waitFor(() => expect(mainIds()).toContain(100), { timeout: 8000 })
    expect(announced(STOPPED)).toBe(false)
  }, 30000)

  it('[S4×E10d] 押した読み込みの途中で「最新のメッセージへ」を押したら（世代が進む）、新しい分の返事は使わず、newerPress も消える', async () => {
    const { w, f } = await openMiddle(150, 75)
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    fireEvent.click(mainButton(J.LATEST))
    await waitFor(() => expect(mainIds().at(-1)).toBe(150), { timeout: 8000 })
    const latestIds = mainIds()
    hold.open()
    await settleFor(120)
    expect(mainIds()).toEqual(latestIds)
    expect(new Set(mainIds()).size).toBe(mainIds().length)
    // 新しい入力のあとでも、消えた newerPress は何もしない。
    nudge(f)
    await settleFor(40)
    expect(announced(STOPPED)).toBe(false)
  }, 40000)

  it('[S4×E10d] 最新への読み直し中は、新しい分のボタンを aria-disabled にして理由を出す。押しても読み込みを始めず、newerPress は立たない（R8）', async () => {
    const { w, f } = await openMiddle(150, 75)
    const hold = w.hold(LATEST_URL, 1)
    fireEvent.click(mainButton(J.LATEST))
    await waitFor(() => expect(hold.held.count).toBe(1))
    const btn = mainButton(J.NEWER)
    expect(btn).toHaveAttribute('aria-disabled', 'true')
    expect(allStatusText().some((t) => /最新/.test(t)), '理由が読み上げの場所に出ている').toBe(true)
    const calls = w.afterCount()
    fireEvent.click(btn)
    await settleFor(60)
    expect(w.afterCount(), '読み込みを始めない').toBe(calls)
    // 立っていない：このあと人が動かしても、読み直しの返事は捨てられない。
    nudge(f)
    await settleFor(30)
    hold.open()
    await waitFor(() => expect(mainIds().at(-1)).toBe(150), { timeout: 8000 })
    expect(announced(STOPPED)).toBe(false)
  }, 40000)

  it('二重押し止め：読み込み中にもう一度押しても、読み込みは 1 回。2 回目で newerPress を立て直さない（押したあとの動きで捨てる）', async () => {
    const { w, f } = await openMiddle(150, 75)
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    nudge(f)
    await settleFor(20)
    // 読み込み中の 2 回目の押し（二重押し止めの出口）：ownAction も newerPress の立て直しもしない。
    fireEvent.click(mainButton(J.LOADING))
    await settleFor(30)
    expect(afterQueries(w)).toHaveLength(1)
    hold.open()
    await waitFor(() => expect(announced(STOPPED)).toBe(true), { timeout: 5000 })
  }, 30000)

  it('最新まで読み足すと、新しい分のボタンは消えて、フォーカスは枠へ移る。もう押せない', async () => {
    const { f } = await openMiddle(150, 75)
    for (let i = 0; i < 4 && screen.queryByRole('button', { name: J.NEWER }) !== null; i++) {
      const btn = mainButton(J.NEWER)
      btn.focus()
      fireEvent.click(btn)
      await waitFor(() => expect(screen.queryByRole('button', { name: /読み込んでいます/ })).toBeNull(), { timeout: 8000 })
      await settleFor(60)
    }
    expect(screen.queryByRole('button', { name: J.NEWER })).toBeNull()
    expect(mainIds().at(-1)).toBe(150)
    expect(f.frame).toHaveFocus()
  }, 60000)
})

// PR 前のレビューの指摘 2・3：捨てた知らせ（「読み込みをやめました…」）が、途中を出し終えたあとに読まれる・残る形を作らない。
describe('捨てた知らせは、途中を出している間だけ（レビューの指摘 2・3）', () => {
  it('押した → 動かした（捨てる印）→「最新のメッセージへ」で世代が進んだ → 古い返事が届いても、「読み込みをやめました」は読まない', async () => {
    const { w, f } = await openMiddle(150, 75)
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    nudge(f)
    fireEvent.click(mainButton(J.LATEST))
    await waitFor(() => expect(mainIds().at(-1)).toBe(150), { timeout: 8000 })
    hold.open()
    await settleFor(120)
    expect(announced(STOPPED)).toBe(false)
  }, 40000)

  it('捨てて「読み込みをやめました」を読んだあと、「最新のメッセージへ」で途中を出し終えたら、その文は読み上げの場所に残らない', async () => {
    const { w, f } = await openMiddle(150, 75)
    const hold = w.hold(AFTER, 1)
    pressNewer()
    await waitFor(() => expect(hold.held.count).toBe(1))
    nudge(f)
    hold.open()
    await waitFor(() => expect(statusAfter(f)?.textContent ?? '').toContain(STOPPED), { timeout: 8000 })
    fireEvent.click(mainButton(J.LATEST))
    await waitFor(() => expect(mainIds().at(-1)).toBe(150), { timeout: 8000 })
    await settleFor(40)
    expect(statusAfter(f)?.textContent ?? '').not.toContain(STOPPED)
  }, 40000)
})
