// K10（上を読んでいる間の新着を隠す）の「出来事を乱数で並べて、続けて起こす」テスト（D の段 5）。
//
// 1 マスずつの表のテスト（hideMatrix.s*.pane.test.tsx）は「1 つの状態で 1 つの出来事」だけを見る。
// ここでは、本流（S1 の形：80 件・自分の発言・一番下）から始めて、出来事を種つきの乱数で 10 個ほど続けて起こし、
// 出来事のたびに「守る決まり」（docs/matrix-k10.md の 0.2）が破れていないかを機械で確かめる。
// 失敗の文には、種と、そこまでの出来事の並びを入れる（同じ種を流し直せば同じ並びになる。HM_SEED=種 で 1 つだけ流せる）。
//
// ■ 毎回確かめる決まり（出来事のあと、必ず）
//   N1  描いた行は先頭からの続き（穴・二重がない）        expectNoGaps
//   N2  一度描いた行は、消された以外は消えない／一番下へ戻した直後は、サーバーの行が全部描かれる
//   N4  送った既読は、描いた行の一番大きい番号（Q-520 の消された続きをふくむ）を越えない
//   N5  自分の行は、落ち着いたとき描かれている（隠れていない）
//   N7  フォーカスは消えた要素に残らない（出来事の前にフォーカスを置けたときだけ）
//   N8  薄いメッセージは 1 つまで。送っている間は消えず、返事を返したら消える
//   N9  未読の線は 1 本まで
//   N12 送った既読の番号は戻らない
//   N13 ほかの会話の新着では、描いた行・知らせ・既読が変わらない（その出来事のときに前後をくらべる）
// ■ 落ち着いたとき（人が動かしている最中でない・取り直しの待ちがない）だけ確かめる決まり
//   N3  知らせは「後ろに隠している本物の行がある・枠が見えている」ときだけ出て、そのときは必ず出る
//   N10 墓標だけを隠しているときは、知らせを出さない（N3 の「本物の行」の数え方に入っている）
// ■ 絞って確かめる決まり
//   N6  見ている物の位置：「一番下から 2px より上にいる（覚えている）・枠が見えている・時計が止まっていない」ときの、
//       人が動かしたのでも、クランプでも、削除・一番下へ行く操作でもない出来事（新着・取り直し・古い分・大きさの変化・編集・
//       リアクション・窓の戻り・既読の知らせ…）のあとだけ、1px 以上動かないことを見る。
//       絞った理由：人の操作と一番下へ行く操作は動いてよい（決まり）。削除は見ている行そのものが消えうる／下の端からはみ出した
//       行が消えると、ブラウザーが一番下へ寄せる（表の S3×E19 の pB）。クランプはブラウザーが動かす（Q-525）。
//       人が動かしている最中（時計を止めた間）の変化は L-75 で動いてよい。
// ■ このファイルでは確かめない決まり（理由）
//   N11 一覧が読み込み中・失敗の間：この世界（本流を開いたまま）では、読み込み中・失敗の状態に入れない
//       （入れるのは「ほかの会話へ移って戻る」直後だけで、表の S14・S15 が受け持つ）。
//   N14 境目より前の番号の行があとから届く：取り直しの返事の途中に行を差しこむ細工が要る。hideNotice.pane.test.tsx のくり返しが受け持つ。
//   N15 本流とスレッドの列の別々：スレッドの列の世界（openThreadWorld）が別。hideNotice.pane.test.tsx の N15 のくり返しが受け持つ。
//   N3 を「人が動かしている最中」に確かめない：その間は一番下へ行く頼み（{bottom}）が待っていて、知らせを出さないのが決まり（N3 の「頼みを待っていない」）。
//       最中の出来事は、最後に時計を進めて待ちを終わらせてから、全部の決まりを確かめる。
//
// 出来事は、表の EVENTS（hideMatrixTable.ts）のうち、この世界で本流のまま起こせるものから選ぶ。
//   使う：E1 E2 E3 E4 E5（ランダムな行を消す）E6 E7 E8 E11 E12 E13 E14 E15 E16 E17 E23 E24 E25 E28 E29 E30 E34 E36
//         ＋ 自分で足した出来事（枠が隠れる／出る・送って返事を止める／返事を返す・人が動かし始めて止まる・ほかの会話の新着）。
//   使わない：E9（E8 と同じ）E10a〜d（途中を出している時だけ）E18（失敗が要る。送信の失敗は薄いメッセージの別の表）
//            E19（E5 と同じ形）E20（最中の待ちを終える出来事は、自分で足した「止まる」が受け持つ）E21 E22（途中を出す＝別の状態に変わり、
//            この世界の決まり（一番下まで全部描く）が当てはまらなくなる）E26 E27（失敗した文が要る）E32 E35（画面ごと替わって終わる）E37（既読の失敗が要る）。
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
  advanceClock,
  clk,
  doClamp,
  expectNoGaps,
  fire,
  flushMotion,
  freezeClock,
  installHooks,
  linesNow,
  movedOf,
  pickProbe,
  placeFocus,
  refreshFrame,
  runHeld,
  setupState,
  typeAndSend,
  type Ctx,
  type Pos,
} from './test/hideMatrix.tsx'
import { J, frame, mainIds, queryMainRow, settleFor } from './test/jumpWorld.tsx'
import { deferred, humanBottom, humanTo, noticeBtn, pushChanged, pushMessage, startSeq } from './test/hideWorld.tsx'
import { fireResize } from './test/fakeResizeObserver.ts'
import { POST_MSGS } from './test/threadWorld.tsx'
import type { EventId } from './test/hideMatrixTable.ts'

installHooks()

// 種つきの乱数（mulberry32）。同じ種なら同じ並びになる。
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SEEDS = process.env.HM_SEED ? process.env.HM_SEED.split(',').map(Number) : [3, 7, 11, 19, 23, 31, 37, 41, 53, 61, 71, 97]
const STEPS = Number(process.env.HM_STEPS ?? '10')

// 出来事の名前（失敗の文に入れる）と、選ぶ重み。
type Step =
  | EventId
  | 'hide' // 枠が隠れる（出るまで続く）
  | 'show' // 枠が出る
  | 'send-hold' // 送って、サーバーの返事を止める（薄いメッセージ「送っています…」）
  | 'send-release' // 止めていた返事を返す
  | 'motion-start' // 人が動かし始める（時計を止める＝最中）
  | 'other-conv' // ほかの会話の新着
  | 'delete-random' // ランダムな 1 行が消される（E5 の一般形）

const WEIGHTS: [Step, number][] = [
  ['E1', 7],
  ['E3', 2],
  ['E4', 2],
  ['delete-random', 3],
  ['E6', 2],
  ['E7', 3],
  ['E8', 4],
  ['E11', 1],
  ['hide', 1],
  ['show', 1],
  ['E12', 1],
  ['E13', 1],
  ['E14', 1],
  ['E15', 1],
  ['E16', 1],
  ['E17', 2],
  ['E23', 1],
  ['E24', 1],
  ['E25', 1],
  ['E28', 1],
  ['E29', 4],
  ['E30', 1],
  ['E34', 1],
  ['E36', 1],
  ['E2', 2],
  ['send-hold', 2],
  ['send-release', 2],
  ['motion-start', 2],
  ['other-conv', 1],
]

function pick(rand: () => number): Step {
  const total = WEIGHTS.reduce((s, [, w]) => s + w, 0)
  let r = rand() * total
  for (const [s, w] of WEIGHTS) {
    r -= w
    if (r < 0) {
      return s
    }
  }
  return 'E1'
}

// N6 を見る出来事（動かしてよいもの・動くのが決まりのものを除く）。
const N6_EVENTS = new Set<Step>(['E1', 'E3', 'E4', 'E6', 'E12', 'E13', 'E15', 'E16', 'E23', 'E24', 'E25', 'E30', 'E34', 'E36', 'other-conv', 'send-release'])

// 一番上の行（返信でない）。
const topRows = (ctx: Ctx) => ctx.w.base.msgs.filter((m) => m.parent_id === null)
const aliveRows = (ctx: Ctx) => topRows(ctx).filter((m) => !m.deleted || ctx.w.base.liveReplies(m.id).length > 0)

describe('くり返し（K10）：出来事を乱数で並べて、守る決まりを毎回確かめる', () => {
  for (const seed of SEEDS) {
    it(`種 ${seed}：${STEPS} 手`, async () => {
      const rand = rng(seed)
      const ctx = await setupState('S1', 'E1')
      refreshFrame(ctx)
      fireResize()
      advanceClock(500)
      await settleFor(100)
      const log: string[] = []
      const where = () => `種 ${seed} / 並び：${log.join(' → ')}`
      let everDrawn = new Set<number>(mainIds())

      // ---- 毎回の確かめ ----
      // light：落ち着いていなくても成り立つ決まり。full：落ち着いたとき（最中でない）だけ成り立つ決まり。
      const verify = async (step: string, o: { full: boolean; n13?: { drawn: string; notice: boolean; reads: number[] } }): Promise<void> => {
        const at = `${where()} / ${step}`
        // 取り直しの待ちが残っていたら鳴らす（本物の時間が進んだことにする。送信の 20 秒の打ち切りは鳴らさない）。
        if (o.full) {
          await runHeld((ms) => ms === 2000)
          await settleFor(60)
        }
        refreshFrame(ctx)
        const ids = mainIds()
        // N1
        try {
          expectNoGaps(ctx.w)
        } catch (e) {
          throw new Error(`N1 穴・二重：${at}\n${(e as Error).message}`)
        }
        // N2 一度描いた行は、消された以外は消えない
        const alive = aliveRows(ctx).map((m) => m.seq)
        for (const id of everDrawn) {
          if (alive.includes(id)) {
            expect(ids, `N2 描いた行 ${id} が落ちた：${at}`).toContain(id)
          }
        }
        ids.forEach((id) => everDrawn.add(id))
        // N4・N12 既読
        const reads = ctx.w.readSeqs()
        const drawnMax = Math.max(0, ...ids)
        // Q-520：描いた一番大きい番号の次から続く、消された行（描かない行）の番号まで、既読を送ってよい。
        let readCap = drawnMax
        for (;;) {
          const next = ctx.w.base.msgs.find((m) => m.parent_id === null && m.seq === readCap + 1)
          if (next === undefined || !next.deleted || ctx.w.base.liveReplies(next.id).length > 0) {
            break
          }
          readCap += 1
        }
        if (reads.length > 0 && ids.length > 0) {
          expect(Math.max(...reads), `N4 既読が描いた行（${drawnMax}・消された続きまで ${readCap}）を越えた：${at}`).toBeLessThanOrEqual(readCap)
        }
        reads.reduce((p, c) => {
          expect(c, `N12 既読の番号が戻った：${at}`).toBeGreaterThanOrEqual(p)
          return Math.max(p, c)
        }, 0)
        // N9 線は 1 本まで
        expect(linesNow().length, `N9 未読の線が 2 本以上：${at}`).toBeLessThanOrEqual(1)
        // N8 薄いメッセージ
        const sending = screen.queryAllByText(J.SENDING).length
        const failed = screen.queryAllByText(J.FAILED).length
        expect(sending + failed, `N8 薄いメッセージが 2 つ以上：${at}`).toBeLessThanOrEqual(1)
        expect({ sending, failed }, `N8 薄いメッセージ（送っている間は消えず、返事のあとは消える）：${at}`).toEqual({ sending: ctx.hold !== undefined ? 1 : 0, failed: 0 })
        // N13 ほかの会話の新着
        if (o.n13 !== undefined) {
          expect(ids.join(','), `N13 ほかの会話の新着で描いた行が変わった：${at}`).toBe(o.n13.drawn)
          expect(noticeBtn(ctx.f) !== null, `N13 ほかの会話の新着で知らせが変わった：${at}`).toBe(o.n13.notice)
          expect(reads, `N13 ほかの会話の新着で既読が変わった：${at}`).toEqual(o.n13.reads)
          expect(ctx.w.readSeqs(8), `N13 ほかの会話の既読を送った：${at}`).toEqual([])
        }
        if (!o.full) {
          return
        }
        // N3・N10・N5（落ち着いたとき）
        const maxDrawn = drawnMax
        // 後ろに隠している本物の行（削除済みでない。墓標は本物に数えない）
        const hiddenReal = topRows(ctx).filter((m) => !m.deleted && m.seq > maxDrawn)
        const shouldShow = hiddenReal.length > 0 && !ctx.f.isHidden()
        await waitFor(() => expect(noticeBtn(ctx.f) !== null, `N3 知らせ ${shouldShow ? '出るはず' : '出ないはず'}（隠している本物の行 ${hiddenReal.map((m) => m.seq).join(',')}・枠 ${ctx.f.isHidden() ? '隠れ' : '見え'}）：${at}`).toBe(shouldShow), { timeout: 3000 })
        // N5 自分の行は隠れていない
        const ownHidden = hiddenReal.filter((m) => m.user.id === 1)
        expect(ownHidden.map((m) => m.seq), `N5 自分の行が隠れている：${at}`).toEqual([])
      }

      // 送った文は、返事を返したときにサーバーが次の番号（その時の一番大きい番号 + 1）で入れる。
      // 道具の番号の数え（nextSeq）をそこへ揃える（揃えないと、次の新着が、送った文と同じ番号になってしまう＝道具のまちがい）。
      const syncSeq = (): void => {
        startSeq(Math.max(0, ...topRows(ctx).map((m) => m.seq)))
      }

      // ---- 出来事を 1 つ起こす ----
      let paused = false // 人が動かしている最中（時計を止めた）
      let frozenSteps = 0
      const doStep = async (s: Step): Promise<boolean> => {
        const hidden = ctx.f.isHidden()
        const pending = ctx.hold !== undefined
        const rows = topRows(ctx)
        // この世界で起こせない・意味のない出来事は飛ばす（飛ばしたことは並びに入れない）。
        if (hidden && ['E7', 'E8', 'E11', 'E13', 'E14', 'E17', 'E23', 'E28', 'E29', 'E34', 'hide', 'motion-start'].includes(s)) {
          return false
        }
        if (!hidden && s === 'show') {
          return false
        }
        if ((pending && (s === 'E2' || s === 'send-hold')) || (!pending && s === 'send-release')) {
          return false
        }
        if (paused && ['E14', 'E28', 'E25', 'motion-start'].includes(s)) {
          return false
        }
        if (s === 'E8' && noticeBtn(ctx.f) === null) {
          return false
        }
        if (s === 'E13' && screen.queryAllByRole('button', { name: J.OLDER }).filter((b) => frame().contains(b)).length === 0) {
          return false
        }
        if ((s === 'E12' || s === 'E24') && rows.find((m) => m.seq === 70)?.deleted !== false) {
          return false
        }
        // 見ている物の位置（N6）を測る元。
        const remembering = ctx.f.fromBottom() > 2 && !hidden && clk.frozen === null
        const pre: Pos = remembering && N6_EVENTS.has(s) ? pickProbe(ctx.f) : null
        const preNotice = noticeBtn(ctx.f) !== null
        const preInfo = `一番下から ${ctx.f.fromBottom()}・高さ ${ctx.f.scrollHeight()}・描いた ${mainIds().length} 行`
        ctx.f.clearRecords()
        const preDrawn = mainIds().join(',')
        const preReads = ctx.w.readSeqs()
        // フォーカスを置いてから起こす（3.1）。置けたときだけ N7 を見る。
        ctx.focusOverride = undefined
        placeFocus(ctx)
        const focusPlaced = document.activeElement !== document.body
        let label: string = s
        switch (s) {
          case 'E2': {
            await fire(ctx, 'E2')
            humanBottom(ctx.f) // 送ると一番下へ行く（人の操作）。位置が一番下になった印を揃える
            break
          }
          case 'E7': {
            await fire(ctx, 'E7')
            break
          }
          case 'delete-random': {
            const cands = rows.filter((m) => !m.deleted && ctx.w.base.liveReplies(m.id).length === 0 && m.seq >= 31)
            const target = cands[Math.floor(rand() * cands.length)]
            if (target === undefined) {
              return false
            }
            label = `delete(${target.seq})`
            ctx.w.base.deleteExt(target.seq)
            await pushChanged(ctx.w)
            break
          }
          case 'hide': {
            ctx.f.hide()
            fireResize()
            await settleFor(40)
            break
          }
          case 'show': {
            ctx.f.show()
            fireResize()
            advanceClock(600)
            await settleFor(150)
            break
          }
          case 'send-hold': {
            ctx.hold = deferred()
            const posts = ctx.w.base.count(POST_MSGS)
            typeAndSend('送る文')
            // 2 回目以降の送信でも、新しい送信の呼び出しが出たことを待つ（合言葉は前のものが残るので使わない）。
            await waitFor(() => expect(ctx.w.base.count(POST_MSGS)).toBeGreaterThan(posts), { timeout: 5000 })
            await settleFor(40)
            break
          }
          case 'send-release': {
            ctx.hold?.open()
            ctx.hold = undefined
            await settleFor(200)
            syncSeq()
            break
          }
          case 'motion-start': {
            // 人が動かし始めた（S21 の作り方）：時計を止め、ホイールと位置の変更を出す。
            // 人が動かす前に、アプリが書いた分の scroll の出来事を届けておく（humanTo と同じ。届けないと、人の動きを見落とす＝道具のまちがい）。
            ctx.f.flushScroll()
            freezeClock()
            fireEvent.wheel(ctx.f.frame, { deltaY: -100 })
            ctx.f.userScrollTo(ctx.f.fromBottom() + 40)
            ctx.f.flushScroll()
            await settleFor(20)
            paused = true
            frozenSteps = 0
            break
          }
          case 'other-conv': {
            pushMessage(5000, 8)
            await settleFor(80)
            break
          }
          case 'E14': {
            // 縮んで一番下へ寄せられ、そのあと縮んだ分が戻る（画像が読めた形）。戻すとアプリは見ていた所へ戻る。
            await doClamp(ctx.f, mainIds, queryMainRow, { form: 'common', restore: true })
            break
          }
          case 'E17': {
            humanTo(ctx.f, 20)
            await settleFor(60)
            break
          }
          default: {
            // ctx.hidden に、今隠している本物の行を入れる（表の fire の E5 などが使う）。
            ctx.hidden = []
            await fire(ctx, s as EventId)
            if (s === 'E25') {
              // 取り直しの失敗：間を空けて聞き直す。
              await ctx.release?.()
              ctx.release = undefined
            }
            break
          }
        }
        log.push(label)
        if (s === 'E28') {
          // 開き直すと、新しい 50 件だけ描く（古い行は描かれていなくてよい）。
          everDrawn = new Set(mainIds())
        }
        if (s === 'E28' || s === 'show') {
          refreshFrame(ctx)
        }
        fireResize()
        // 人が動かしている最中は、時計を止めたまま続ける。ほかは、時計を進めて待ちを終わらせる（表のテストの runCell と同じ）。
        if (paused) {
          frozenSteps += 1
          if (frozenSteps >= 2 || rand() < 0.4 || s === 'E28') {
            await flushMotion()
            paused = false
            log.push('止まる')
          }
        } else {
          advanceClock(500)
        }
        await settleFor(60)
        refreshFrame(ctx)
        // N7 フォーカスは消えた要素に残らない
        if (focusPlaced) {
          const active = document.activeElement
          expect(active, `N7 フォーカスがページの頭に落ちた：${where()}`).not.toBe(document.body)
          expect(active?.isConnected, `N7 フォーカスが消えた要素に残った：${where()}`).toBe(true)
        }
        const full = !paused
        if (process.env.HM_TRACE === '1') {
          process.stderr.write(`STEP 種 ${seed} ${label}：一番下から ${ctx.f.fromBottom()}・描いた最大 ${Math.max(0, ...mainIds())}・サーバー最大 ${Math.max(0, ...topRows(ctx).map((m) => m.seq))}・知らせ ${noticeBtn(ctx.f) !== null}・止めた時計 ${clk.frozen !== null}\n`)
        }
        await verify(`${label} のあと`, {
          full,
          n13: s === 'other-conv' ? { drawn: preDrawn, notice: preNotice, reads: preReads } : undefined,
        })
        // N2（一番下へ戻したら全部描かれる）：一番下へ戻す出来事の直後
        if (full && (s === 'E7' || s === 'E8') && !ctx.f.isHidden()) {
          const alive = aliveRows(ctx).map((m) => m.seq)
          const ids = mainIds()
          const lo = Math.min(...ids)
          expect(ids, `N2 一番下へ戻したのに、サーバーの行が全部は描かれていない：${where()}`).toEqual(alive.filter((x) => x >= lo))
          expect(ctx.f.fromBottom(), `一番下に着いている：${where()}`).toBeLessThanOrEqual(2)
        }
        // N6 見ている物が動かない
        if (pre !== null && full && !ctx.f.isHidden()) {
          const el = queryMainRow(pre.id)
          if (el !== null) {
            const moved = movedOf(ctx.f, el, pre)
            expect(Math.abs(moved), `N6 見ている物（行 ${pre.id}）が動いた（前 ${pre.text ?? pre.top}・動き ${moved}。前：${preInfo}／今：一番下から ${ctx.f.fromBottom()}・高さ ${ctx.f.scrollHeight()}・描いた ${mainIds().length} 行・書き込み ${JSON.stringify(ctx.f.writes)}）：${where()}`).toBeLessThan(1)
          }
        }
        return true
      }

      // ---- 流す ----
      // 初め：上を読んでいる形（7 割）か、ついていく形（3 割）から始める。
      await verify('初め', { full: true })
      if (rand() < 0.7) {
        humanTo(ctx.f, 300)
        log.push('上へ(300)')
        advanceClock(500)
        await settleFor(40)
      }
      let done = 0
      let guard = 0
      while (done < STEPS && guard < STEPS * 6) {
        guard += 1
        const s = pick(rand)
        try {
          if (await doStep(s)) {
            done += 1
          }
        } catch (e) {
          // どの出来事の最中に止まったかを、並びといっしょに残す（種を流し直せば同じ並びになる）。
          throw new Error(`出来事 ${s} の最中に失敗：${where()}\n${(e as Error).message.slice(0, 1500)}`, { cause: e })
        }
      }
      // 終わり：返事を返し・枠を出し・最中を終わらせ、一番下へ戻す。隠した行は 1 つも落ちず、全部描かれる。
      if (ctx.hold !== undefined) {
        ctx.hold.open()
        ctx.hold = undefined
        await settleFor(200)
        syncSeq()
      }
      if (ctx.f.isHidden()) {
        ctx.f.show()
        fireResize()
      }
      if (paused) {
        await flushMotion()
        paused = false
      }
      advanceClock(600)
      await settleFor(150)
      refreshFrame(ctx)
      await verify('終わり前', { full: true })
      humanBottom(ctx.f)
      log.push('終わりに下へ')
      if (process.env.HM_TRACE === '1') {
        process.stderr.write(`RANDOM 種 ${seed} 並び：${log.join(' → ')}\n`)
      }
      advanceClock(600)
      await settleFor(100)
      await verify('終わり', { full: true })
      const alive = aliveRows(ctx).map((m) => m.seq)
      const ids = mainIds()
      expect(ids, `N2 終わりに一番下へ戻したら、サーバーの行が全部描かれる：${where()}`).toEqual(alive.filter((x) => x >= Math.min(...ids)))
      expect(ids.at(-1), `N2 一番新しい行まで描かれる：${where()}`).toBe(alive.at(-1))
      expect(noticeBtn(ctx.f), `N3 一番下へ戻したら知らせは出ない：${where()}`).toBeNull()
    }, 300000)
  }
})

