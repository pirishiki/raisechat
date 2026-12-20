/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import type { FakeFrame } from './fakeFrame.ts'
import { J, frame, mainIds, mainRow, queryMainRow, type JumpWorld } from './jumpWorld.tsx'
import {
  NOTICE,
  arriveOther,
  arriveOwnOtherTab,
  arriveTombstone,
  addSilently,
  humanBottom,
  nextSeq,
  openMain,
  openMiddle,
  pushChanged,
  resync,
  startReading,
  noticeBtn,
  fireResize,
  settleFor,
} from './hideWorld.tsx'
import { POST_MSGS } from './threadWorld.tsx'
import { deferred } from './hideWorld.tsx'

// 「状態 × 出来事」の表（font-d/spec-k10.md「状態 × 出来事」）。1 マス 1 本のテストにする。
// 表のデータ（STATES・EVENTS・TABLE）と、マスを動かす手順（runCell）をここに置く。
// 使うテスト：hideNotice.pane.test.tsx（表の全マスと、表に空きがないことの確かめ）・newerPress.pane.test.tsx（E10 の列）。
//
// 読み方（表の 1 マスの書き方）：
//   'D-'  ＝ 見る行（probe）が描かれていて、知らせは出ていない
//   'H+'  ＝ 見る行が描かれていない（隠している）、知らせが出ていて、隠している行はそのまま
//   'H-'  ＝ 見る行が描かれていない、知らせは出ていない
//   'G-'  ＝ 見る行が一覧から消えた、知らせは出ていない
//   'U+'  ＝ 見る行の中身が新しくなった（編集）、知らせは出ている
//   'A/B' ＝ 出来事の直後は A、そのあと（待ちが終わる・枠が出る）は B
//   'T:理由' ＝ 起こりえないマス（it.todo に理由を書く）
//   'N:ファイル' ＝ 別のテストファイルで見る（そのファイルに [状態×出来事] の見出しがあることを機械で確かめる）

export const STATES = [
  { id: 'S1', name: 'ついていく（一番下）' },
  { id: 'S2', name: '覚えている・隠す間（上を読んでいる。cut あり・後ろに行なし）' },
  { id: 'S3', name: '覚えている・後ろにほかの人の行あり（知らせが出ている）' },
  { id: 'S4', name: '途中を出している（検索から移った。まだ新しい側がある）' },
  { id: 'S5a', name: '頼みあり：{row} で、その行がまだ描かれていない' },
  { id: 'S5b', name: '頼みあり：{row} で、その行は描かれている（編集の行）' },
  { id: 'S5c', name: '頼みあり：{bottom}（待ちの間に一番下へ頼んだ）' },
  { id: 'S6', name: '枠が隠れている（スマホでスレッドを出している間など。clientHeight 0）' },
] as const

export const EVENTS = [
  { id: 'E1', name: 'ほかの人の新着' },
  { id: 'E2', name: '自分の新着（このタブで送った）' },
  { id: 'E3', name: '自分の新着（別のタブで書いた）' },
  { id: 'E4', name: '削除済みで返信が残る行（墓標）が後ろに来た' },
  { id: 'E5', name: '行が消された（隠している行があればそれ。なければ描いている一番新しい行）' },
  { id: 'E6', name: 'つなぎ直し（resync。取り直しで新しい分が入る）' },
  { id: 'E7', name: '人が一番下へ戻った' },
  { id: 'E8', name: '知らせを押した' },
  { id: 'E9', name: '知らせを 2 回押した（同じ描き直しの前に 2 回）' },
  { id: 'E10a', name: '新しい分のボタンを押した：返事が届く' },
  { id: 'E10b', name: '新しい分のボタンを押した：返事の前に人が動かして捨てる' },
  { id: 'E10c', name: '新しい分のボタンを押した：失敗する' },
  { id: 'E10d', name: '新しい分のボタンを押した：最新への読み直しが重なる' },
  { id: 'E11', name: '枠が隠れる・出る' },
  { id: 'E12', name: 'ほかの人が編集した（隠さない）' },
  { id: 'E13', name: '古い分が上に足される（隠さない）' },
] as const

export type StateId = (typeof STATES)[number]['id']
export type EventId = (typeof EVENTS)[number]['id']

const S5A_REASON =
  'この MessagePane の中では、「一覧にはあるが描かれていない行」を {row} の頼みの行き先にする道がない：移った先（検索・通知）は key（mainJumpToken）で MessagePane ごと作り直すので頼みは新しい枠の中だけ、編集の行は人が押した描かれている行。時系列 ①隠している行 81 を検索結果から開く→ at が変わり key が変わって作り直し（cut は初めから無い）②81 を編集（自分の行）→ 81 は cut より後ろなので描かれず、編集ボタンも無い ③別のタブで 81 を開いて移った先にする→別のタブの画面で、この枠には届かない。keepView 単体の頼みの扱いは keepView のテストで見る'

const NO_NOTICE = '知らせが出ていない（押すものがない）：知らせが出るのは「覚えている・隠す間・後ろに本物の行がある・枠が見える」の時だけ。時系列 ①この状態で知らせの要素を探す→無い ②押せるのは知らせが出てから→この状態では押せない'
const NO_NEWER_BUTTON = '新しい分のボタン（li.msg-newer）は途中を出している時（ready かつ hasNewer）だけ出る。この状態ではボタンがないので押せない。時系列 ①hasNewer は途中の会話でだけ真 ②この状態は途中ではない→ボタンがない'
const HIDDEN_FRAME_NO_HUMAN = '枠が隠れている（display:none）間は、人が枠を動かす手段（ホイール・指・キー）が届かない。時系列 ①枠が隠れる→要素は表示されない ②ホイールの出来事は隠れた要素に届かない→人は動かせない'

type Cell = string
const NEWER = 'N:newerPress.pane.test.tsx'

// 表の中身。キーは [状態][出来事]。
export const TABLE: Record<StateId, Record<EventId, Cell>> = {
  S1: {
    E1: 'D-', E2: 'D-', E3: 'D-', E4: 'D-', E5: 'G-', E6: 'D-', E7: 'D-',
    E8: `T:${NO_NOTICE}`, E9: `T:${NO_NOTICE}`,
    E10a: `T:${NO_NEWER_BUTTON}`, E10b: `T:${NO_NEWER_BUTTON}`, E10c: `T:${NO_NEWER_BUTTON}`, E10d: `T:${NO_NEWER_BUTTON}`,
    E11: 'D-', E12: 'U-', E13: 'D-',
  },
  S2: {
    E1: 'H+', E2: 'D-', E3: 'D-', E4: 'H-', E5: 'G-', E6: 'H+', E7: 'D-',
    E8: `T:${NO_NOTICE}`, E9: `T:${NO_NOTICE}`,
    E10a: `T:${NO_NEWER_BUTTON}`, E10b: `T:${NO_NEWER_BUTTON}`, E10c: `T:${NO_NEWER_BUTTON}`, E10d: `T:${NO_NEWER_BUTTON}`,
    E11: 'D-', E12: 'U-', E13: 'D-',
  },
  S3: {
    E1: 'H+', E2: 'D-', E3: 'D-', E4: 'H+', E5: 'G-', E6: 'H+', E7: 'D-', E8: 'D-', E9: 'D-',
    E10a: `T:${NO_NEWER_BUTTON}`, E10b: `T:${NO_NEWER_BUTTON}`, E10c: `T:${NO_NEWER_BUTTON}`, E10d: `T:${NO_NEWER_BUTTON}`,
    E11: 'H+', E12: 'U+', E13: 'D+',
  },
  S4: {
    E1: 'H-', E2: 'D-', E3: 'H-', E4: 'H-', E5: 'G-', E6: 'H-', E7: 'D-',
    E8: `T:${NO_NOTICE}`, E9: `T:${NO_NOTICE}`,
    E10a: NEWER, E10b: NEWER, E10c: NEWER, E10d: NEWER,
    E11: 'D-', E12: 'U-', E13: 'D-',
  },
  S5a: {
    E1: `T:${S5A_REASON}`, E2: `T:${S5A_REASON}`, E3: `T:${S5A_REASON}`, E4: `T:${S5A_REASON}`, E5: `T:${S5A_REASON}`,
    E6: `T:${S5A_REASON}`, E7: `T:${S5A_REASON}`, E8: `T:${S5A_REASON}`, E9: `T:${S5A_REASON}`,
    E10a: `T:${S5A_REASON}`, E10b: `T:${S5A_REASON}`, E10c: `T:${S5A_REASON}`, E10d: `T:${S5A_REASON}`,
    E11: `T:${S5A_REASON}`, E12: `T:${S5A_REASON}`, E13: `T:${S5A_REASON}`,
  },
  S5b: {
    E1: 'H+', E2: 'D-', E3: 'D-', E4: 'H+', E5: 'G-', E6: 'H+', E7: 'D-', E8: 'D-', E9: 'D-',
    E10a: `T:${NO_NEWER_BUTTON}`, E10b: `T:${NO_NEWER_BUTTON}`, E10c: `T:${NO_NEWER_BUTTON}`, E10d: `T:${NO_NEWER_BUTTON}`,
    E11: 'H+', E12: 'U+', E13: 'D+',
  },
  S5c: {
    E1: 'H-/D-', E2: 'D-', E3: 'D-', E4: 'H-/D-', E5: 'G-', E6: 'H-/D-', E7: 'D-',
    E8: `T:${NO_NOTICE}`, E9: `T:${NO_NOTICE}`,
    E10a: `T:${NO_NEWER_BUTTON}`, E10b: `T:${NO_NEWER_BUTTON}`, E10c: `T:${NO_NEWER_BUTTON}`, E10d: `T:${NO_NEWER_BUTTON}`,
    E11: 'D-', E12: 'U-', E13: 'D-',
  },
  S6: {
    E1: 'H-/H+', E2: 'D-/D-', E3: 'D-/D-', E4: 'H-/H+', E5: 'G-/G-', E6: 'H-/H+',
    E7: `T:${HIDDEN_FRAME_NO_HUMAN}`,
    E8: `T:${NO_NOTICE}`, E9: `T:${NO_NOTICE}`,
    E10a: `T:${NO_NEWER_BUTTON}`, E10b: `T:${NO_NEWER_BUTTON}`, E10c: `T:${NO_NEWER_BUTTON}`, E10d: `T:${NO_NEWER_BUTTON}`,
    E11: 'H+', E12: 'U-/U+', E13: 'D-/D+',
  },
}

export type Kind = 'test' | 'todo' | 'other'
export type CellInfo = { state: StateId; event: EventId; kind: Kind; spec: string; reason: string; file: string }

export function cellTitle(s: StateId, e: EventId): string {
  return `[${s}×${e}]`
}

export function allCells(): CellInfo[] {
  const out: CellInfo[] = []
  for (const s of STATES) {
    for (const e of EVENTS) {
      const raw = TABLE[s.id][e.id]
      if (raw === undefined) {
        throw new Error(`表に空きがある：${s.id}×${e.id}`)
      }
      if (raw.startsWith('T:')) {
        out.push({ state: s.id, event: e.id, kind: 'todo', spec: '', reason: raw.slice(2), file: '' })
      } else if (raw.startsWith('N:')) {
        out.push({ state: s.id, event: e.id, kind: 'other', spec: '', reason: '', file: raw.slice(2) })
      } else {
        out.push({ state: s.id, event: e.id, kind: 'test', spec: raw, reason: '', file: 'hideNotice.pane.test.tsx' })
      }
    }
  }
  return out
}

// ---- 状態を作る ----

export type Ctx = {
  state: StateId
  w: JumpWorld
  f: FakeFrame
  // 隠している本物の行（この状態で、描かれていないもの）
  hidden: number[]
  // S5c：待ちを続けるための、人の入力のまねを止める（1 つ目の確かめのあと・失敗の時）。
  stopMotion?: () => void
}

// 一覧の行の取り込みが済んだ（?after= の呼び出しが増えた）のを待つ。
export async function setupState(state: StateId): Promise<Ctx> {
  if (state === 'S5c') {
    return setupS5c()
  }
  if (state === 'S4') {
    const { w, f } = await openMiddle(150, 75)
    return { state, w, f, hidden: [] }
  }
  const { w, f } = await openMain(80)
  const ctx: Ctx = { state, w, f, hidden: [] }
  if (state === 'S1') {
    return ctx
  }
  await startReading(f, 300)
  if (state === 'S2') {
    return ctx
  }
  if (state === 'S3' || state === 'S5b' || state === 'S6') {
    const seq = nextSeq()
    await arriveOther(w, seq)
    ctx.hidden = [seq]
    if (state === 'S5b') {
      // 描かれている自分の行（40）の「編集」を開く：編集の行（nearest・auto）の頼みが置かれる。待ちの間は残る。
      fireEvent.click(within(mainRow(40)).getByRole('button', { name: '編集' }))
      await settleFor(10)
    }
    if (state === 'S6') {
      f.hide()
      fireResize()
      await settleFor(20)
    }
    return ctx
  }
  throw new Error(`作れない状態：${state}`)
}

// S5c（頼み {bottom} が待ちの間に残っている）を作る。
// 送れた返事では一番下へ動かさない（Q-442・Q-500）ので、{bottom}（auto）が立つのは、途中を出している間に送って、
// 送れた返事で最新を読み直した時（Q-240。一覧を入れてから一番下へ＝auto）。人が動かしている最中なら頼みとして残る。
async function setupS5c(): Promise<Ctx> {
  // 80 件の会話の、10 のまわりを出す（新しい側にまだある＝途中）。最新を読み直すと 31〜81 になる。
  const { w, f } = await openMiddle(80, 10)
  const ctx: Ctx = { state: 'S5c', w, f, hidden: [] }
  const hold = deferred()
  w.base.on(`POST /api/workspaces/3/conversations/7/messages`, async () => {
    await hold.wait
    return undefined as unknown as Response
  })
  const seq = nextSeq()
  const box = screen.getByRole('textbox', { name: 'メッセージ' })
  fireEvent.change(box, { target: { value: '送る文' } })
  fireEvent.click(screen.getByRole('button', { name: '送信' }))
  await settleFor(10)
  // この世界では、描き直しが重く（jsdom で 1 回 400ms を超えることがある）、その間はタイマーも動かない。
  // 待ち（400ms）が先に終わると {bottom} が果たされて「頼みあり」の状態でなくなる（表の前提がくずれる）。
  // そこで、保つしくみが見る時計（performance.now）を、人が動かす前に止める＝人の動きから始まる「待ちの間」を確かに作る。
  // 1 つ目の確かめのあとに時計を戻す（runCell の stopMotion）。戻すと待ちが終わり、頼みが果たされる（表の「/」のあと）。
  const frozenAt = performance.now()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(frozenAt)
  const stopMotion = () => clock.mockRestore()
  // 人が動かす（待ちが始まる）。途中を出している間は、送っても一番下へは行かない（今のまま）。
  fireEvent.wheel(f.frame, { deltaY: -100 })
  f.userScrollTo(f.fromBottom() + 40)
  f.flushScroll()
  hold.open()
  try {
    // 送れた返事 → 最新を読み直す → 自分の行が出る（Q-240）。一番下へは、待ちのあいだ頼みとして残る。
    await waitFor(() => expect(mainIds()).toContain(seq), { timeout: 8000 })
  } catch (e) {
    stopMotion()
    throw e
  }
  return { ...ctx, stopMotion }
}

// ---- 出来事を起こして、見る行を返す ----

type Probe = { rows: number[]; text?: { id: number; value: string }; older?: number }

export async function fire(ctx: Ctx, event: EventId): Promise<Probe> {
  const { w, f } = ctx
  switch (event) {
    case 'E1': {
      const seq = nextSeq()
      await arriveOther(w, seq, ctx.state !== 'S4')
      return { rows: [seq] }
    }
    case 'E2': {
      const seq = nextSeq()
      const box = screen.getByRole('textbox', { name: 'メッセージ' })
      fireEvent.change(box, { target: { value: '自分の文' } })
      fireEvent.click(screen.getByRole('button', { name: '送信' }))
      await waitFor(() => expect(w.base.count(POST_MSGS)).toBeGreaterThan(0), { timeout: 5000 })
      await settleFor(60)
      return { rows: [seq, ...ctx.hidden] }
    }
    case 'E3': {
      const seq = nextSeq()
      await arriveOwnOtherTab(w, seq, ctx.state !== 'S4')
      return { rows: [seq, ...ctx.hidden] }
    }
    case 'E4': {
      const seq = nextSeq()
      await arriveTombstone(w, seq, undefined, ctx.state !== 'S4')
      return { rows: [seq] }
    }
    case 'E5': {
      const target = ctx.hidden[0] ?? (ctx.state === 'S4' ? 60 : 80)
      w.base.deleteExt(target)
      await pushChanged(w)
      return { rows: [target] }
    }
    case 'E6': {
      const seq = nextSeq()
      addSilently(w, seq)
      await resync(w, ctx.state !== 'S4')
      return { rows: [seq] }
    }
    case 'E7': {
      humanBottom(f)
      await settleFor(60)
      return { rows: [...ctx.hidden] }
    }
    case 'E8': {
      const btn = noticeBtn(f)
      if (btn === null) {
        throw new Error('知らせがない（押せない）')
      }
      fireEvent.click(btn)
      await settleFor(60)
      return { rows: [...ctx.hidden] }
    }
    case 'E9': {
      const btn = noticeBtn(f)
      if (btn === null) {
        throw new Error('知らせがない（押せない）')
      }
      f.clearRecords()
      // 同じ描き直しの前に、2 回続けて押す（2 回目は古い知らせのまま届く）。
      act(() => {
        btn.click()
        btn.click()
      })
      await settleFor(60)
      return { rows: [...ctx.hidden] }
    }
    case 'E11': {
      if (ctx.state !== 'S6') {
        f.hide()
        fireResize()
        await settleFor(30)
        // 隠れている間は知らせを出さない（枠が見えている間だけ）。
        expect(noticeBtn(f), '枠が隠れている間は知らせを出さない').toBeNull()
      }
      f.show()
      fireResize()
      await settleFor(60)
      return { rows: [...ctx.hidden] }
    }
    case 'E12': {
      const target = ctx.state === 'S4' ? 60 : 70
      w.base.editExt(target, '直した本文')
      await pushChanged(w)
      return { rows: [], text: { id: target, value: '直した本文' } }
    }
    case 'E13': {
      const first = mainIds()[0] ?? 0
      const button = screen.getAllByRole('button', { name: J.OLDER }).filter((b) => frame().contains(b))[0]
      fireEvent.click(button as HTMLElement)
      await waitFor(() => expect(mainIds()[0]).toBeLessThan(first), { timeout: 8000 })
      await settleFor(30)
      return { rows: [first - 1] }
    }
    default:
      throw new Error(`この手順では起こせない出来事：${event}`)
  }
}

// ---- 確かめる ----

// 描かれている行は、サーバーの今の行の「先頭からの続き」（途中に穴がない）。
export function expectNoGaps(w: JumpWorld): void {
  const alive = w.base.msgs
    .filter((m) => m.parent_id === null && (!m.deleted || w.base.liveReplies(m.id).length > 0))
    .map((m) => m.seq)
    .sort((a, b) => a - b)
  const ids = mainIds()
  if (ids.length === 0) {
    return
  }
  const lo = Math.min(...ids)
  const hi = Math.max(...ids)
  expect(ids, '描いた行は、一覧の先頭からの続き（途中に穴がない）').toEqual(alive.filter((s) => s >= lo && s <= hi))
}

async function check(ctx: Ctx, part: string, probe: Probe): Promise<void> {
  const kind = part[0] as string
  const plus = part[1] === '+'
  const ids = () => mainIds()
  if (kind === 'D') {
    await waitFor(() => probe.rows.forEach((id) => expect(ids()).toContain(id)), { timeout: 4000 })
  } else if (kind === 'H' || kind === 'G') {
    await settleFor(40)
    probe.rows.forEach((id) => expect(ids()).not.toContain(id))
  } else if (kind === 'U' && probe.text !== undefined) {
    const t = probe.text
    await waitFor(() => expect(queryMainRow(t.id)?.textContent ?? '').toContain(t.value), { timeout: 4000 })
  }
  // 知らせ：枠が見えている時だけ。
  if (plus) {
    await waitFor(() => expect(noticeBtn(ctx.f), '知らせが出ている').not.toBeNull(), { timeout: 3000 })
    expect(noticeBtn(ctx.f)?.textContent).toBe(NOTICE)
    // 隠している行は、そのまま隠れている。
    ctx.hidden.forEach((id) => expect(ids()).not.toContain(id))
  } else {
    expect(noticeBtn(ctx.f), '知らせが出ていない').toBeNull()
    // 枠が隠れている間（S6）は、知らせが出ないのは隠れているからで、隠した行はそのまま（出たあとに知らせが出る＝表の D-/D+）。
    if (kind === 'D' && !ctx.f.isHidden()) {
      ctx.hidden.forEach((id) => expect(ids()).toContain(id))
    }
  }
  expectNoGaps(ctx.w)
}

export async function runCell(state: StateId, event: EventId): Promise<void> {
  const raw = TABLE[state][event]
  const ctx = await setupState(state)
  const parts = raw.split('/')
  let probe: Probe
  try {
    probe = await fire(ctx, event)
    await check(ctx, parts[0] as string, probe)
  } finally {
    // 待ちを続けていた入力のまねを止める（このあと待ちが終わる＝表の「/」のあと）。
    ctx.stopMotion?.()
  }
  if (event === 'E8' || event === 'E9') {
    // 押すと一番下へ行く。2 回押しても、一番下へ書くのは 1 回（遅れて来た 2 回目は何もしない）。
    expect(ctx.f.fromBottom()).toBeLessThanOrEqual(2)
    expect(new Set(mainIds()).size, '行が二重に描かれていない').toBe(mainIds().length)
    if (event === 'E9') {
      expect(ctx.f.writes.filter((v) => v === 0).length, '一番下へ書くのは 1 回').toBe(1)
    }
  }
  if (event === 'E2' && state !== 'S4' && state !== 'S6') {
    // 送ったら、押した時に一番下へ行く（fixlist 6）。
    expect(ctx.f.fromBottom()).toBeLessThanOrEqual(2)
  }
  if (parts[1] !== undefined) {
    // そのあと：枠が出る・待ちが終わる。
    if (state === 'S6' && event !== 'E11') {
      ctx.f.show()
      fireResize()
    }
    await settleFor(500)
    await check(ctx, parts[1], probe)
  }
}
