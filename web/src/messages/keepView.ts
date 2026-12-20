// 会話の枠で「見ている物」を保つしくみ（かたまり 18 ③・設計 K5。React に頼らない作り）。
// 状態は 2 つ：
//   「ついていく」：column-reverse の起点が一番下を保つ。アプリは書かない（出た時だけ一番下へ）。
//   「覚えている」：枠の上の端をまたぐ部品と、その前後の行の距離を覚え、中身が変わったら差だけ戻す。
// 人（かブラウザー）が動かしている最中（自分のでない scroll から MOTION_IDLE_MS）は書かない（Q-467・Q-469）。
// 書くのは toBottom・手順 2（頼みの行を出す）・手順 4（戻す）だけで、どれも canWrite() を見てから書く。
import {
  INPUT_HOLD_MS,
  INPUT_RECENT_MS,
  MIN_FIX_PX,
  MOTION_IDLE_MS,
  TIMER_MIN_MS,
  atBottom,
  distOf,
  fromBottom,
  fromTop,
  isShown,
  pickPart,
  readTop,
  rowCandidates,
  shownFrom,
  writeTop,
} from '../lib/scrollFrame.ts'
import { registerFrameRevealer } from '../lib/focusFrame.ts'

export type Cause = 'press' | 'auto'

export type Pending =
  | { kind: 'row'; id: number; how: 'center' | 'nearest'; cause: Cause; newInput: boolean }
  | { kind: 'bottom'; cause: Cause }

export type KeepViewDeps = {
  frame: HTMLElement
  body: HTMLElement
  now: () => number
  setTimer: (fn: () => void, ms: number) => number
  clearTimer: (id: number) => void
  isMiddle: () => boolean
  hasRow: (id: number) => 'ready-has' | 'ready-none' | 'not-ready'
  rowEl: (id: number) => HTMLElement | null
  onVersion: () => void
  onShown: () => void
  // 枠が隠れた（true）・出た（false）。知らせのボタンを、隠れている間は出さないために使う（K10・R6）。
  onHidden?: (hidden: boolean) => void
}

export type KeepView = ReturnType<typeof createKeepView>

// 覚えた 1 つの要素と、そのときの枠の上の端からの距離。
type Mark = { el: Element; dist: number }

type Rec = {
  part: Mark | null
  next: Mark | null
  prev: Mark | null
  // 覚えた時の scrollTop（書いたら読み返した値に取り直す＝N18）。
  base: number
  // 覚えた時の scrollHeight（クランプの見分けに使う。書くのは選んだ時と戻しきれた時だけ）。
  scrollHeight: number
  // 頼みで出した行そのものを保っているか（N3）。
  kept: boolean
}

// スクロールを起こすキー。
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

// 入力欄の中のキーは数えない。押す部品の上の Space・Enter も数えない。
function isScrollKey(e: KeyboardEvent): boolean {
  if (!SCROLL_KEYS.has(e.key)) {
    return false
  }
  const t = e.target
  if (t instanceof HTMLElement) {
    if (t.isContentEditable || t.closest('input, textarea, select') !== null) {
      return false
    }
    if (e.key === ' ' && t.closest('button, a[href], [role=button], summary, label, input[type=checkbox], input[type=radio]') !== null) {
      return false
    }
  }
  return true
}

export function createKeepView(deps: KeepViewDeps) {
  const { frame, body, now } = deps
  let following = true
  let rec: Rec | null = null
  let pending: Pending | null = null
  let holdUntil = 0
  let timer: number | null = null
  // 自分の書き込みの印（読み返した scrollTop）。次の scroll の出来事で必ず消す（N25）。
  let ownMark: number | null = null
  // 最後に知っている位置（最後の scroll の出来事で読んだ値）。
  let lastKnown = readTop(frame)
  let lastInput = -Infinity
  let lastWheel: { sign: number; t: number } | null = null
  // 枠が隠れていた印（手順 1 で立て、出た最初の settle で消す＝N35）。
  let hiddenFlag = false
  // 押した新しい分の頼み（Q-485・Q-487）。読み込みが始まった時に立て、その世代の終わりに消す。
  // newInput：押したあとに新しい入力が来た。drop：そのあとに自分のでない scroll が来た（返事を使わない）。
  let newer: { gen: number; newInput: boolean; drop: boolean } | null = null
  let disposed = false

  const bump = () => deps.onVersion()
  const canWrite = () => holdUntil === 0 || now() >= holdUntil
  const inHold = () => !canWrite()

  function readMark(st: number) {
    // 動かなかった（端で止まった・同じ値・隠れている）なら、scroll の出来事は来ないので印を消す（N33）。
    ownMark = st === lastKnown ? null : st
  }

  function writeScroll(st: number): number {
    const read = writeTop(frame, st)
    readMark(read)
    return read
  }

  // 行を見える所へ出す（scrollIntoView のない環境＝テストの道具でも止まらないように。ChannelSettings と同じ書き方）。
  function intoView(el: Element, how: 'center' | 'nearest') {
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: how })
    }
  }

  function noteOwnMove() {
    readMark(readTop(frame))
  }

  function setFollowing(v: boolean) {
    if (following !== v) {
      following = v
      bump()
    }
  }

  function setPending(p: Pending | null) {
    pending = p
    bump()
  }

  // 頼みの置きかえ：press は auto に消されない。ほかはあとが勝つ（K4）。
  function offer(p: Pending) {
    if (pending !== null && pending.cause === 'press' && p.cause === 'auto') {
      return
    }
    setPending(p)
  }

  function clearTimer() {
    if (timer !== null) {
      deps.clearTimer(timer)
      timer = null
    }
  }

  function armTimer() {
    clearTimer()
    if (disposed || holdUntil === 0) {
      return
    }
    timer = deps.setTimer(onTimer, Math.max(TIMER_MIN_MS, holdUntil - now()))
  }

  function extendMotion() {
    holdUntil = now() + MOTION_IDLE_MS
    armTimer()
  }

  function onTimer() {
    timer = null
    if (disposed) {
      return
    }
    if (frame.clientHeight === 0) {
      endHold()
      return
    }
    if (now() < holdUntil) {
      armTimer()
      return
    }
    if (readTop(frame) !== lastKnown) {
      // scroll の出来事が遅れているだけ：動いている扱いで延ばす。
      extendMotion()
      return
    }
    endHold()
  }

  // 待ちを終えてから settle（この順なので、settle の手順 0 から戻ってこない）。
  function endHold() {
    holdUntil = 0
    clearTimer()
    settle()
  }

  // 人の操作の入口：待ちを解き、それより古い auto の頼みも捨てる（press は残す）。書くのは入口の 1 回。
  function ownAction() {
    holdUntil = 0
    clearTimer()
    if (pending !== null && pending.cause === 'auto') {
      setPending(null)
    }
  }

  function toBottom() {
    following = true
    rec = null
    writeScroll(0)
    pending = null
    bump()
  }

  function markOf(el: Element | null): Mark | null {
    return el === null ? null : { el, dist: distOf(frame, el) }
  }

  // 部品の前後の行（部品が入っている行の、前と次の見える行）。
  function neighbors(part: Element): { next: Element | null; prev: Element | null } {
    // 見えるかは前後の近い行だけで調べる（全部の行の箱を計らない）。
    const rows = rowCandidates(body)
    const i = rows.findIndex((r) => r === part || r.contains(part))
    if (i < 0) {
      return { next: null, prev: null }
    }
    const n = shownFrom(rows, i + 1, 1, rows.length - 1)
    const p = shownFrom(rows, i - 1, -1, 0)
    return { next: n < 0 ? null : rows[n], prev: p < 0 ? null : rows[p] }
  }

  function remember(part: Element | null, kept: boolean) {
    const nb = part === null ? { next: null, prev: null } : neighbors(part)
    rec = {
      part: markOf(part),
      next: markOf(nb.next),
      prev: markOf(nb.prev),
      base: readTop(frame),
      scrollHeight: frame.scrollHeight,
      kept,
    }
  }

  // 選び直し：一番下で（途中を出していないか、今ついていくなら）ついていく。そうでなければ今の部品を覚える。
  function repick() {
    if (atBottom(frame) && (!deps.isMiddle() || following)) {
      rec = null
      setFollowing(true)
      return
    }
    remember(pickPart(frame, body), false)
    setFollowing(false)
  }

  // ブラウザーが端に寄せた（クランプ）か：次の 3 つがそろった時だけ。
  //   ① 人の入力が最近ない（1 秒より前）＝人が動かしたのではない
  //   ② 覚えた時より中身が縮んだ＝寄せられる理由がある
  //   ③ 今、上か下の端にいる（0.5px は丸めの分）＝寄せられた先
  function isClamp(): boolean {
    return (
      now() - lastInput > INPUT_RECENT_MS &&
      rec !== null &&
      frame.scrollHeight < rec.scrollHeight &&
      (fromTop(frame) <= 0.5 || fromBottom(frame) <= 0.5)
    )
  }

  // どこから呼んでも同じ手順（N20）。opts.human は自分のでない scroll（クランプでない）から来た時。
  function settle(opts: { human?: boolean; clamp?: boolean } = {}) {
    if (disposed) {
      return
    }
    // 0. 待ちの時刻が過ぎていたら：位置が動いていれば延ばす、動いていなければ待ちを終える。
    if (holdUntil !== 0 && now() >= holdUntil) {
      if (readTop(frame) !== lastKnown) {
        extendMotion()
      } else {
        endHold()
        return
      }
    }
    // 1. 枠が隠れている：待ちも印も外し、何もしない（頼み・rec は残す）。
    if (frame.clientHeight === 0) {
      holdUntil = 0
      clearTimer()
      ownMark = null
      if (!hiddenFlag) {
        hiddenFlag = true
        deps.onHidden?.(true)
      }
      return
    }
    let shown = false
    if (hiddenFlag) {
      // 出た最初の settle：隠れている間に scrollTop が変わっていても動きと読まない。覚えているなら base を今に取り直す。
      hiddenFlag = false
      shown = true
      deps.onHidden?.(false)
      lastKnown = readTop(frame)
      if (rec !== null) {
        rec.base = readTop(frame)
      }
    }
    // 2. 頼み。
    let placed = false
    if (pending !== null && pending.kind === 'row') {
      const p = pending
      const has = deps.hasRow(p.id)
      if (has === 'ready-none') {
        setPending({ kind: 'bottom', cause: p.cause })
      } else if (has === 'ready-has') {
        const el = deps.rowEl(p.id)
        if (el !== null && canWrite()) {
          intoView(el, p.how)
          noteOwnMove()
          pending = null
          remember(el, true)
          following = false
          placed = true
          bump()
        }
      }
    }
    if (pending !== null && pending.kind === 'bottom' && canWrite()) {
      toBottom()
    }
    // 3. 出た：ついていくなら一番下へ。どちらでも既読を確かめる。
    if (shown) {
      if (following && canWrite()) {
        toBottom()
      }
      deps.onShown()
    }
    if (following || placed) {
      if (following && opts.human && !atBottom(frame)) {
        // 人が一番下から離れた：覚える。
        repick()
      }
      return
    }
    // 4. 戻す。
    let clampHit = false
    let needRepick = rec === null || (opts.human === true && !shown)
    if (!needRepick && rec !== null && canWrite()) {
      const clamp = opts.clamp === true || isClamp()
      if (clamp) {
        // クランプ：寄せられた分を「人が動かした」と読まないよう、計る前に base を今に取り直す。
        rec.base = readTop(frame)
        clampHit = true
      }
      const use = [rec.part, rec.next, rec.prev].find((m) => m !== null && isShown(m.el)) ?? null
      if (use === null) {
        needRepick = true
      } else {
        const expected = use.dist + (rec.base - readTop(frame))
        const dy = distOf(frame, use.el) - expected
        if (Math.abs(dy) >= MIN_FIX_PX) {
          const read = writeScroll(readTop(frame) + dy)
          rec.base = read
          const left = distOf(frame, use.el) - use.dist
          if (Math.abs(left) >= MIN_FIX_PX) {
            // 端で止まって戻しきれなかった：距離も scrollHeight も前のまま残す。
            clampHit = true
          } else if (!clampHit) {
            rec.scrollHeight = frame.scrollHeight
          }
        } else if (!clampHit) {
          rec.scrollHeight = frame.scrollHeight
        }
        if (use !== rec.part) {
          needRepick = true
        } else if (!clampHit) {
          // (d) 戻しきれたあと、部品が見えなくなったら選び直す。
          const r = use.el.getBoundingClientRect()
          const f = frame.getBoundingClientRect()
          // 頼みで出した行（kept）は、枠の中に少しでも見えている間は保つ（移った先を人が動かすまで同じ所に）。
          // ふつうの部品は「枠の上の端にかかっている行」なので、上の端から外れたら選び直す（上の端の行で覚える決まり）。
          const gone = rec.kept ? r.bottom <= f.top || r.top >= f.bottom : !(r.top <= f.top + 1 && f.top - 1 < r.bottom)
          if (gone) {
            needRepick = true
          }
        }
      }
    }
    // 5. 選び直し（待っている間は、人の scroll のたびに毎回）。
    if (needRepick) {
      repick()
    }
    // 6. 一番下に着いた（クランプの回は飛ばす＝Q-489 ア）。
    if (!clampHit && !following && rec !== null && !rec.kept && !deps.isMiddle() && atBottom(frame)) {
      rec = null
      setFollowing(true)
    }
  }

  function onScroll() {
    if (disposed) {
      return
    }
    const st = readTop(frame)
    if (hiddenFlag || frame.clientHeight === 0) {
      lastKnown = st
      settle()
      return
    }
    const mark = ownMark
    ownMark = null
    const prev = lastKnown
    lastKnown = st
    // 自分が書いた値（印）の出来事か：ブラウザーは小数の位置を丸めて返すので、1px 未満の差は自分の書き込みと見る。
    if (mark !== null && Math.abs(st - mark) < 1) {
      settle()
      return
    }
    if (st === prev) {
      // 位置が変わっていない scroll の出来事は動きと読まない（Firefox は出た時に 1 回来る）。
      return
    }
    if (isClamp()) {
      settle({ clamp: true })
      return
    }
    extendMotion()
    if (newer !== null && newer.newInput) {
      // 新しい分を押したあとに人が動かし始めた：その返事は使わない。
      newer.drop = true
    }
    if (pending !== null && pending.kind === 'row' && pending.newInput) {
      // 頼んだあとに人が動かし始めた：頼みを捨てる。
      setPending(null)
    }
    settle({ human: true })
  }

  function markNewInput() {
    if (pending !== null && pending.kind === 'row' && !pending.newInput) {
      pending = { ...pending, newInput: true }
    }
    if (newer !== null) {
      newer.newInput = true
    }
  }

  function holdForInput() {
    holdUntil = Math.max(holdUntil, now() + INPUT_HOLD_MS)
    armTimer()
  }

  function onInput(e: Event) {
    if (disposed) {
      return
    }
    const t = now()
    if (e.type === 'wheel') {
      const dy = (e as WheelEvent).deltaY
      const sign = Math.sign(dy)
      const prev = lastWheel
      // 向きが逆か、間があいたか、前に wheel がなかったら「新しい入力」（慣性の続きは新しい入力にしない）。
      if (prev === null || (sign !== 0 && prev.sign !== 0 && sign !== prev.sign) || t - prev.t >= INPUT_HOLD_MS) {
        markNewInput()
      }
      lastWheel = { sign: sign === 0 ? (prev?.sign ?? 0) : sign, t }
      lastInput = t
      holdForInput()
      return
    }
    if (e.type === 'keydown') {
      if (isScrollKey(e as KeyboardEvent)) {
        lastInput = t
        markNewInput()
        holdForInput()
      }
      return
    }
    if (e.type === 'touchstart' || e.type === 'pointerdown') {
      lastInput = t
      const pt = (e as PointerEvent).pointerType
      // 新しい入力にするのは：枠そのものを押した（＝スクロールバー。行の中の文やボタンを押しただけではスクロールしない）・
      // 指・ペン（触れたら動かし始める）。マウスで行の中を押した・選んだだけは、スクロールの始まりにしない。
      if (e.target === frame || e.type === 'touchstart' || pt === 'touch' || pt === 'pen') {
        markNewInput()
      }
      return
    }
    if (e.type === 'touchmove') {
      lastInput = t
      holdForInput()
      return
    }
    if (e.type === 'pointermove') {
      if ((e as PointerEvent).buttons !== 0) {
        lastInput = t
        markNewInput()
        holdForInput()
      }
    }
  }

  function followBottom(cause: Cause) {
    if (cause === 'press') {
      ownAction()
      // もう一番下についていて頼みもない（同じ描き直しの前に 2 回押した、など）：書き直さない（1 回だけ書く）。
      if (following && pending === null && rec === null && atBottom(frame)) {
        return
      }
      toBottom()
      return
    }
    // 人が押した頼み（行へ移る・一番下へ）がまだ済んでいない間は、自動の「一番下へ」はそれを消さない（Q-482・N26）。
    if (pending !== null && pending.cause === 'press') {
      return
    }
    if (canWrite()) {
      toBottom()
    } else {
      offer({ kind: 'bottom', cause })
    }
  }

  function keepRow(id: number, how: 'center' | 'nearest', cause: Cause) {
    if (cause === 'press') {
      ownAction()
    }
    offer({ kind: 'row', id, how, cause, newInput: false })
    settle()
  }

  function reveal(el: HTMLElement) {
    ownAction()
    intoView(el, 'nearest')
    noteOwnMove()
    settle()
  }

  // 閉じて元へ戻す focus（lib/focusFrame.ts の focusAndReveal）が、この枠の中の要素を出せるように登録する。
  const unregister = registerFrameRevealer(frame, reveal)

  // 新しい分の読み込みが始まった（押した操作）：待ちを解き、今の見ている物を覚え直してから頼みを立てる。
  function pressNewer(gen: number) {
    ownAction()
    settle()
    newer = { gen, newInput: false, drop: false }
  }

  function newerDropped(gen: number): boolean {
    return newer !== null && newer.gen === gen && newer.drop
  }

  // 返事を入れる前：押す前からの慣性だけなら待ちを解く（押した操作の結果なので、慣性を止めてよい）。
  function beforeNewerInsert() {
    if (inHold()) {
      ownAction()
    }
  }

  function clearNewer(gen: number) {
    if (newer !== null && newer.gen === gen) {
      newer = null
    }
  }

  function dispose() {
    disposed = true
    clearTimer()
    unregister()
  }

  return {
    following: () => following,
    pending: () => pending,
    inHold,
    settle: () => settle(),
    onScroll,
    onInput,
    followBottom,
    keepRow,
    ownAction,
    noteOwnMove,
    reveal,
    pressNewer,
    newerDropped,
    beforeNewerInsert,
    clearNewer,
    dispose,
  }
}
