// 会話の枠で「見ている物」を保つしくみ（かたまり 18 ③・設計 K5。React に頼らない作り）。
// 状態は 2 つ：
//   「ついていく」：column-reverse の起点が一番下を保つ。アプリは書かない（出た時だけ一番下へ）。
//   「覚えている」：枠の上の端をまたぐ部品と、その前後の行の距離を覚え、中身が変わったら差だけ戻す。
// 人（かブラウザー）が動かしている最中（自分のでない scroll から MOTION_IDLE_MS）は書かない（Q-467・Q-469）。
// 書くのは toBottom・手順 2（頼みの行を出す）・手順 4（戻す）だけで、どれも canWrite() を見てから書く。
import {
  INPUT_HOLD_MS,
  MIN_FIX_PX,
  innerCanScrollDown,
  outOfRange,
  rangeOf,
  NOTICE_MIN_FRAME,
  MOTION_IDLE_MS,
  TIMER_MIN_MS,
  TEXT,
  TEXT_END,
  TEXT_START,
  TOP_ROUND_PX,
  atBottom,
  movedBy,
  pointsOf,
  type Point,
  fromTop,
  isShown,
  pickPart,
  readTop,
  rowCandidates,
  scrollFieldToEnd,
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
  // 枠が低くて知らせの丸が入らなくなった（true）・入るようになった（false）。隠れている間（高さ 0）は onHidden のほうで知らせる。
  onLow?: (low: boolean) => void
}

export type KeepView = ReturnType<typeof createKeepView>

// 覚えた 1 つの要素と、場所を計る点。
type Mark = { el: Element; points: Point[] }

type Rec = {
  part: Mark | null
  // 部品が入っている行の文（部品がなくなった時に使う：本文が作り直された・薄い行が本物に替わった・札が閉じた、など）。
  // 覚えた時に、文が枠の上の端より下まで続いていれば（文を読んでいた）文の始まりの場所、
  // もう通りすぎて文の下（添付など）を見ていれば文の終わりの場所。
  row: Mark | null
  next: Mark | null
  prev: Mark | null
  // 覚えた時の scrollTop（書いたら読み返した値に取り直す＝N18）。
  base: number
  // 覚えた時の、動ける長さ（中身の高さ − 枠の高さ）。ごく小さい寄せを、人の動きと見分けるのに使う（isClamp の (b)）。
  range: number
  // 頼みで出した行そのものを保っているか（N3）。
  kept: boolean
  // 人が一番下に着いて、そのままそこにいるか：途中を出している間に動かして着いた・押した物を見せて着いた（reveal）。
  // 途中を出していなければ（終わったら）、手順 6 で「ついていく」にする。
  // 寄せられた・縮んだ・隠れて出た、で一番下にいるのは、人が着いたのではないので、偽のまま（Q-489 ア・Q-525・L-116）。
  arrived: boolean
}

// スクロールを起こすキー。
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

// 入力欄の中のキーは数えない。押す部品の上の Space・Enter も数えない。
// 指で「下へ進めようとした」と読むまでの動き（px）。出だしのぶれを数えないため（Q-532）。
const TOUCH_SLOP_PX = 10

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
  let lastWheel: { sign: number; t: number } | null = null
  // 指で動かし始めた所の高さ（Q-532）。下へ進めようとしたかを、始めた所からの向きで見る。
  let dragStartY: number | null = null
  // 枠が隠れていた印（手順 1 で立て、出た最初の settle で消す＝N35）。
  let hiddenFlag = false
  // 押した新しい分の頼み（Q-485・Q-487）。読み込みが始まった時に立て、その世代の終わりに消す。
  // newInput：押したあとに新しい入力が来た。drop：そのあとに自分のでない scroll が来た（返事を使わない）。
  let newer: { gen: number; newInput: boolean; drop: boolean } | null = null
  let disposed = false
  // 枠が低くて知らせの丸が入らない間か（onLow で知らせたもの）。
  let lowFlag = false
  // 中身が枠より短い会話で、押す物（編集の欄のボタンの列）を動かさないための余白（holdPart。Q-1098）。
  // below：押す物の下の端から、中身の下の端（余白もふくむ）までの、保ちたい長さ。frameHeight：それを決めた時の枠の高さ。
  let spot: { el: HTMLElement; below: number; frameHeight: number } | null = null
  // 今付けている余白（CSS の --edit-room）。
  let room = 0

  const bump = () => deps.onVersion()
  // 待ちが終わっているか。ここでは時計を見ない：期限が来たかを決めて待ちを終えるのは、settle の手順 0 と onTimer だけ（L-131）。
  // ここでも時計を見ると、整えている途中で期限をまたいだ時に、待ちが残ったまま書く。すると、自分の書き込みを人の動きと読んで待ちを延ばす。
  const canWrite = () => holdUntil === 0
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

  // 行を見せられる高さ。上に知らせの枠が重なっている間は、その分（scroll-padding-top。index.css の --notice-cover）を除く。
  const roomOf = () => frame.clientHeight - (parseFloat(getComputedStyle(frame).getPropertyValue('scroll-padding-top')) || 0)
  const tallerThanFrame = (el: Element) => el.getBoundingClientRect().height > roomOf()

  // 行を見える所へ出す。枠より背の高い行は全部は見せられないので、どこを見せるかを決める：
  //   center（移った先）：上の端に合わせる。真ん中に合わせると、名前と文の始まりが上に隠れるため（L-106）。
  //   nearest（編集を開いた行）：行ではなく編集の欄を見せる。欄も枠より高ければ、欄の下の端（文の終わり）に合わせる。
  //   カーソルを文の最後に置くので、打つ所が見えるように（Q-613）。編集の欄がない行は、ふつうの nearest のまま。
  // 高さは、行の外の余白（scroll-margin。スレッドの列の 34px）を足さずに比べる：余白を足すと、枠に収まる行まで上に寄せて、
  // 下を切ってしまうため。余白を足した時だけ枠を超える行は、下の端に合わせる（真ん中だと、余白の半分だけ下が切れる）。
  function intoView(el: Element, how: 'center' | 'nearest') {
    let target = el
    let block: ScrollLogicalPosition = how
    if (tallerThanFrame(el)) {
      if (how === 'center') {
        block = 'start'
      } else {
        // el が欄そのもの（確かめを閉じて欄へ戻す時）でも、同じ見せ方にする。
        const field = el.closest('.msg-edit-row') ?? el.querySelector('.msg-edit-row')
        if (field !== null) {
          target = field
          block = 'nearest'
          if (tallerThanFrame(field)) {
            block = 'end'
            // 開いた・開き直した時は、欄の中も文の終わりへ。欄へ戻しただけ（el が欄の中）なら、人が見ていた所のまま。
            if (field.contains(el) === false) {
              scrollFieldToEnd(field)
            }
          }
        }
      }
    } else if (how === 'center') {
      const margin = parseFloat(getComputedStyle(el).getPropertyValue('scroll-margin-top')) || 0
      if (el.getBoundingClientRect().height + margin > roomOf()) {
        block = 'end'
      }
    }
    // scrollIntoView のない環境（テストの道具）でも止まらないように（ChannelSettings と同じ書き方）。
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block })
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

  // shift：いまの場所が、保ちたい場所からずれている分。距離は、いつも保ちたい場所の値で持つ。
  function measure(el: Element, shift: number, spots?: Parameters<typeof pointsOf>[2]): Mark {
    return { el, points: pointsOf(frame, el, spots).map((p) => ({ ...p, dist: p.dist - shift })) }
  }

  function markOf(el: Element | null, shift = 0): Mark | null {
    return el === null ? null : measure(el, shift)
  }

  // 部品が入っている行の文（Q-628・L-116）。文のない行（「削除されました」・ボタンの行など）なら null。
  // 本文は、編集されるたびに別の要素に作り直される（MessageBody の key）。読んでいた部品はなくなるが、文は同じ行に残っている。
  function rowOf(part: Element, shift = 0): Mark | null {
    const el = rowCandidates(body).find((r) => r.contains(part))
    if (el === undefined || el.querySelector(TEXT) === null) {
      return null
    }
    const start = measure(el, shift, TEXT_START)
    return textReaches(start) ? start : measure(el, shift, TEXT_END)
  }

  // 覚えた所に戻した時に、文の終わりが、枠の上の端より下にあるか。覚える時と使う時の両方で見る。
  // 短く直されて、読んでいた所が文の外になったら、すぐ下の行を保つ（始まりを保つと、見えている下の行が大きく上へ動くため）。
  function textReaches({ el, points }: Mark): boolean {
    const text = el.querySelector(TEXT)
    return text !== null && isShown(text) && text.getBoundingClientRect().bottom - frame.getBoundingClientRect().top - movedBy(frame, el, points) > 0
  }

  // 部品。文と添付の間の余白で止まっていると、文をふくむ入れ物が部品になる。文を通りすぎて下を見ているので、
  // 文の終わりを先に計る（L-116）。始まりで計ると、文が伸びた時に、見えている添付が動く。
  // 文がない行（添付だけ。本文の箱は高さ 0）は、通りすぎたとは言えないので、ふつうの点で計る（名前を押して札が開いても、名前が動かない）。
  function partOf(el: Element | null, shift = 0): Mark | null {
    const mark = markOf(el, shift)
    const text = mark === null ? null : mark.el.querySelector(TEXT)
    if (mark === null || text === null || !isShown(text) || textReaches(measure(mark.el, shift, TEXT_START))) {
      return mark
    }
    return { ...mark, points: [...measure(mark.el, shift, TEXT_END).points, ...mark.points] }
  }

  // 薄いメッセージ（送信中）は、送れると、同じ合言葉の本物の行に替わる。覚えた行がそれなら、本物の行で計る（L-116）。
  function followSent<T extends Mark>(mark: T | null): T | null {
    const key = mark === null || mark.el.isConnected ? null : mark.el.getAttribute('data-client-key')
    const el = key === null ? undefined : rowCandidates(body).find((r) => r.getAttribute('data-client-key') === key)
    return mark === null || el === undefined ? mark : { ...mark, el }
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
      part: partOf(part),
      row: part === null ? null : rowOf(part),
      next: markOf(nb.next),
      prev: markOf(nb.prev),
      base: readTop(frame),
      range: rangeOf(frame),
      kept,
      arrived: false,
    }
  }

  // 保っている部品はそのままで、ほかの点と前後の行を、今の並びで覚え直す（L-114）。
  // 覚えた時のままだと、間が伸び縮みしたあと（名前の札が閉じた・文が伸びた）で、名前の行や部品が消えて次の点・次の行で
  // 計る時に、伸び縮みした分だけ飛ぶ。いま計るのに使っている点の「保ちたい場所」は変えない（shift）。
  // 変えると、1px 未満の残りが整えるたびに積もり、待っている間（書けない）の戻す分も消える。
  function freshen() {
    if (rec === null || rec.part === null || !isShown(rec.part.el)) {
      return
    }
    const { el, points } = rec.part
    const shift = movedBy(frame, el, points)
    const nb = neighbors(el)
    rec.part = partOf(el, shift)
    rec.row = rowOf(el, shift)
    rec.next = markOf(nb.next, shift)
    rec.prev = markOf(nb.prev, shift)
    rec.range = rangeOf(frame)
  }

  // 選び直し：一番下で（途中を出していないか、今ついていくなら）ついていく。そうでなければ今の部品を覚える。
  // 人が動かしたのでない選び直し（human が偽）は、一番下でも「ついていく」にせず、今の部品を覚える（Q-489 ア・L-116）。
  // 端に寄せられた・覚えていた部品がなくなった・隠れて出た所がちょうど一番下だった、などで「ついていく」になり、
  // 隠した行を描いて既読にしてしまわないため。
  function repick(human = true) {
    if (human && atBottom(frame) && (!deps.isMiddle() || following)) {
      rec = null
      setFollowing(true)
      return
    }
    const arrived = rec !== null && rec.arrived
    remember(pickPart(frame, body), false)
    if (rec !== null) {
      // 人が着いた一番下に、そのままいる間は、覚え直しても残す（途中の終わりに、読む新しい分が 0 件だった、など）。
      rec.arrived = (human || arrived) && atBottom(frame)
    }
    setFollowing(false)
  }

  // ブラウザーが端に寄せた（クランプ）か：次の 2 つがそろった時（L-116）。
  //   ① 寄せられる理由がある。次のどちらか：
  //      (a) 覚えた時の位置が、今の中身と枠の高さではもう取れない（丸めの分は外と数えない）
  //      (b) 丸めの分（1.5px）しか動いていなくて、動ける長さが縮んでいる。(a) だけだと、1〜1.5px の寄せを人の動きと読み、
  //          中身が枠とほぼ同じ高さの会話で「ついていく」になる。「縮んだ」も見るのは、人が 1px ずつ動かした時と分けるため
  //   ② 今、上の端にいる（丸めの分のゆとりをつける）＝寄せられた先。枠は下から積むので、寄せられる先はいつも上の端
  //      （中身が枠より低くなった時は、上の端と一番下が同じ所になる）
  // 「縮んだ」と「端にいる」だけで決めると、人が一番下へ動かした直後に中身が縮んだ時も、寄せられたと読みまちがえる。
  // 人の入力のすぐあと（1 秒以内）でも、クランプと読む（Q-523）。前は入力から 1 秒は人の動きと読んだため、
  // ホイールのすぐあとに中身が縮むと「人が一番下に着いた」になり、隠した行を描いて既読にした。
  // 人が下へ行きたかったなら、もう一度下へ動かせば着く（Q-512）。
  function isClamp(): boolean {
    const st = readTop(frame)
    // 今の位置が範囲の外なら、寄せられたのではなく、端の跳ね返り（Safari で、端を越えて引いた時の動き）の最中。
    if (rec === null || fromTop(frame) > TOP_ROUND_PX || outOfRange(frame, st)) {
      return false
    }
    const nudged = st > rec.base && st - rec.base <= TOP_ROUND_PX && rangeOf(frame) < rec.range
    return outOfRange(frame, rec.base) || nudged
  }

  const heightOf = (el: Element) => el.getBoundingClientRect().height
  // 押す物の下の端から、中身の下の端まで（余白は除く）。
  const belowOf = (el: Element) => body.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom - room

  function setRoom(px: number) {
    // ブラウザーが長さを持つ細かさ（1/64px）に切り捨てる。切り上げると、中身が枠をわずかにこえて、スクロールバーが出る。
    const next = Math.floor(px * 64) / 64
    if (next === room) {
      return
    }
    room = next
    if (room === 0) {
      body.style.removeProperty('--edit-room')
    } else {
      body.style.setProperty('--edit-room', `${room}px`)
    }
  }

  // 短い会話は上に寄せて並べ、余りは下に置く。上に足されると余りが減るだけで、枠は送れないので、押す物が下がる（scrollTop では戻せない）。
  // そこで、余りの分を先に中身の下の余白にしておく。すると中身がちょうど枠の高さになり、上に足された分だけあふれて、
  // 下から積む枠（column-reverse）が、上を逃がす。長い会話（もうあふれている）では、もともと動かないので、何もしない。
  function holdSpot(el: HTMLElement) {
    const frameHeight = heightOf(frame)
    const free = frameHeight - heightOf(body)
    if (free <= 0 && room === 0) {
      spot = null
      return
    }
    spot = { el, below: belowOf(el) + room + Math.max(0, free), frameHeight }
    fitRoom()
  }

  // 余白を、今の中身に合わせ直す。押す物の下に何か足されたら（新着・押した瞬間の断り）、その分だけ余白を減らす。
  // 枠の高さが変わったら、差の分を直す（枠の上の端からの所を保つ）。押す物がなくなったら（欄が閉じた）、余白もなくす。
  function fitRoom() {
    if (spot === null) {
      return
    }
    if (!isShown(spot.el)) {
      spot = null
      setRoom(0)
      return
    }
    const frameHeight = heightOf(frame)
    spot = { ...spot, below: spot.below + frameHeight - spot.frameHeight, frameHeight }
    setRoom(Math.max(0, spot.below - belowOf(spot.el)))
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
    const low = frame.clientHeight < NOTICE_MIN_FRAME
    if (low !== lowFlag) {
      lowFlag = low
      deps.onLow?.(low)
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
    fitRoom()
    placeAndRestore(opts, shown)
    // 出た時の既読の確かめは、頼み・戻すが済んで、本当の位置になってから（Q-518）。
    // 戻す前に確かめると、隠れている間に一番下になっていた位置を「見ている」と読み、見ていない行まで既読にする。
    if (shown) {
      deps.onShown()
    }
  }

  // settle の 2〜6（頼み・出た時のついていく・戻す・選び直し・一番下に着いた）。
  function placeAndRestore(opts: { human?: boolean; clamp?: boolean }, shown: boolean) {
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
    // 3. 出た：ついていくなら一番下へ（既読の確かめは、settle の最後＝戻したあと）。
    if (shown && following && canWrite()) {
      toBottom()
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
    // クランプかどうかは、書ける・書けない（人の入力の直後の待ち）に関係なく先に決める（Q-523）。
    // 決めないと、手順 5 の選び直しが「人が動かして一番下に着いた」と読み、隠していた行を描いてしまうため。
    if (!needRepick && rec !== null && (opts.clamp === true || isClamp())) {
      // クランプ：寄せられた分を「人が動かした」と読まないよう、計る前に base を今に取り直す。
      rec.base = readTop(frame)
      clampHit = true
      // あとから来る、寄せられた分の scroll の出来事も、人が動かしたと読まない（L-116）。読むと、中身が枠より低くなった時に、
      // 人が一番下に着いたことになり、隠していた新着を描いて既読にする。
      noteOwnMove()
    }
    // 位置が変わったのに、scroll の出来事がまだ届いていない＝人が動かしている最中（入力の出来事が来ないスクロールバーなど）。
    // ここで書くと、人が動かした分を前の所へ戻してしまう。すぐあとに来る出来事が、人の動きとして整える（L-116）。
    if (Math.abs(readTop(frame) - (ownMark ?? lastKnown)) >= 1) {
      return
    }
    if (!needRepick && rec !== null && canWrite()) {
      rec.row = followSent(rec.row)
      rec.next = followSent(rec.next)
      const row = rec.row !== null && rec.row.el.querySelector(TEXT) !== null ? rec.row : null
      const text = row !== null && textReaches(row) ? row : null
      // 使う順：部品 → 読んでいた文 → すぐ下の行 → 部品があった行の文 → すぐ上の行（L-116）。
      // 一番下の行を読んでいて、すぐ下の行がない時に、上の行より先に同じ行の文を使う：上の行だと、間の札や名前の行の分だけ動くため。
      const use = [rec.part, text, rec.next, row, rec.prev].find((m) => m !== null && isShown(m.el)) ?? null
      if (use === null) {
        needRepick = true
      } else {
        const dy = movedBy(frame, use.el, use.points) - (rec.base - readTop(frame))
        if (Math.abs(dy) >= MIN_FIX_PX) {
          const read = writeScroll(readTop(frame) + dy)
          rec.base = read
          const left = movedBy(frame, use.el, use.points)
          if (Math.abs(left) >= MIN_FIX_PX || atBottom(frame)) {
            // 端で止まって戻しきれなかった＝寄せられた：止まった所を新しい「見ている所」として覚え直す（Q-525）。
            // 戻した先が一番下の 2px 以内だった時も同じに扱う：人が下へ動かしたのではないので、「ついていく」にしない
            // （すると、隠していた新着を描いて既読にする）。
            clampHit = true
            needRepick = true
          }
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
    // 待ちの間（書けない）に寄せられた時も、寄せられた所で覚え直す（書ける時の「戻しきれなかった」と同じ結果。Q-525）。
    if (clampHit && !canWrite()) {
      needRepick = true
    }
    if (!needRepick) {
      freshen()
    }
    // 5. 選び直し（待っている間は、人の scroll のたびに毎回）。「ついていく」になるのは、人が動かした時だけ。
    if (needRepick) {
      repick(opts.human === true && !clampHit)
    }
    // 6. 人が一番下に着いていて、途中を出すのが終わった。下に行が足されて一番下でなくなったら、着いた印は消す。
    if (rec !== null && rec.arrived && !atBottom(frame)) {
      rec.arrived = false
    }
    if (rec !== null && rec.arrived && !deps.isMiddle()) {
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

  // 指の高さ。1 本の指のときだけ（2 本指はピンチなので、動かす向きを読まない）。取れなければ null。
  function touchY(e: Event): number | null {
    const touches = (e as TouchEvent).touches
    return touches !== undefined && touches.length === 1 ? touches[0].clientY : null
  }

  // もう一番下にいる人が、下へのホイール・↓ などのキー・指で下へ進めようとした・スクロールバーを押した（Q-512・Q-532）：
  // 位置は動かないので scroll の出来事は来ないが、「手で一番下に着いた」に入れて「ついていく」にする
  // （寄せられて一番下にいる間〔Q-525〕も、人が下へ行こうとした操作に従う）。
  // 頼みで出した行を保っている間（kept）と、途中を出している間は、着いたことにしない。
  function downAtBottom() {
    if (following || rec === null || rec.kept || deps.isMiddle() || !atBottom(frame)) {
      return
    }
    rec = null
    setFollowing(true)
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
      holdForInput()
      // 枠の中の、まだ下へ動ける別のスクロールする物（編集中の長い文の欄など）の上で回したら、枠への操作ではない。
      if (dy > 0 && !innerCanScrollDown(frame, e.target)) {
        downAtBottom()
      }
      return
    }
    if (e.type === 'keydown') {
      const k = e as KeyboardEvent
      if (isScrollKey(k)) {
        markNewInput()
        holdForInput()
        if (k.key === 'ArrowDown' || k.key === 'PageDown' || k.key === 'End' || (k.key === ' ' && !k.shiftKey)) {
          downAtBottom()
        }
      }
      return
    }
    if (e.type === 'touchstart' || e.type === 'pointerdown') {
      const pt = (e as PointerEvent).pointerType
      // 新しい入力にするのは：枠そのものを押した（＝スクロールバー。行の中の文やボタンを押しただけではスクロールしない）・
      // 指・ペン（触れたら動かし始める）。マウスで行の中を押した・選んだだけは、スクロールの始まりにしない。
      if (e.target === frame || e.type === 'touchstart' || pt === 'touch' || pt === 'pen') {
        markNewInput()
      }
      // 指は、動かし始めた高さを覚える（touchmove で向きを見る）。
      if (e.type === 'touchstart') {
        dragStartY = touchY(e)
      }
      // マウスでスクロールバー（枠そのもの）を押した：もう一番下なら「着いた」（Q-532）。
      // つまみを引いている間は、ブラウザーがページへ pointermove を渡さないので、押した時に決める。
      // 上へ引いて動かせば、そのあとの scroll で、ふつうの「人が動かした」になる。
      if (e.type === 'pointerdown' && e.target === frame && pt === 'mouse') {
        downAtBottom()
      }
      return
    }
    if (e.type === 'touchmove') {
      holdForInput()
      // 指を上へ動かした＝中身を下（新しい側）へ進めようとした。もう一番下なら「着いた」（Q-532）。
      const y = touchY(e)
      // 指のぶれ（上へ戻ろうとした出だしに少し上へ動く）を数えないよう、TOUCH_SLOP_PX より動いた時だけ。
      if (dragStartY !== null && y !== null && dragStartY - y >= TOUCH_SLOP_PX && !innerCanScrollDown(frame, e.target)) {
        downAtBottom()
      }
      return
    }
    if (e.type === 'pointermove') {
      const p = e as PointerEvent
      if (p.buttons !== 0) {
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

  // 人が押した結果（編集を開いた・閉じて元へ戻した、など）を、見える所まで出す。
  // whole：el を含む、まとめて見せたい物（確かめの枠など）。枠に収まらないほど高ければ、el だけを見せる。
  function reveal(el: HTMLElement, whole: HTMLElement = el) {
    ownAction()
    // 先に、描き直しで伸び縮みした分を整える（L-107）。整える前に動かすと、次の settle が「動かした分」と
    // 「縮んだ分」を足して戻し、見せたい物が枠の外へ出る（長い行の編集を開くと、行が 1,000px ほど縮む）。
    settle()
    const from = ownMark ?? lastKnown
    intoView(tallerThanFrame(whole) ? el : whole, 'nearest')
    // 押した結果で動いたか（先にブラウザーの focus が動かした分もふくむ）。動いて一番下に着いたのは、人が着いたのと同じ（L-116）。
    const moved = Math.abs(readTop(frame) - from) >= 1
    noteOwnMove()
    // 動かしたあとの場所を、新しい「見ている所」として覚え直す（L-114）。動かす前の場所のままだと、
    // 次に中身が縮んで端に寄せられた時に、動かす前の場所へ戻してしまう。
    // 枠が隠れている間（スレッドだけを出している、など）は覚え直さない：どこも 0 に見え、出た時に飛ぶため。
    if (rec !== null && rec.part !== null && frame.clientHeight !== 0) {
      const arrived = rec.arrived || (moved && !rec.kept)
      remember(rec.part.el, rec.kept)
      rec.arrived = arrived && atBottom(frame)
    }
    // 「ついていく」のまま一番下から離れたら「覚えている」にする。そうしないと、次の新着で画面が動き、知らせも出ない。
    // 上の intoView が動かなくても見る：先にブラウザーの focus が枠を動かしていることがあるため。
    if (following && !atBottom(frame)) {
      repick()
    }
    settle()
  }

  // 返事で、この行の上の物が伸び縮みする直前に呼ぶ：これから押す物（編集の欄のボタンの列）を、見ている所として覚える。
  // 覚えないと、枠の上の端の行を保つので、間に案内や理由が足された分だけ、押そうとしていたボタンが下がる（L-203 の K1）。
  // 一番下についている間は、下の端が起点なので何もしない。ほかへ移る頼みがある間・見えていない時も、何もしない。
  // 人が動かしたすぐあと（待ちの間）は、覚えるだけで書かない。送ってすぐ「保存」を押し、待ちの間に返事が来ると、覚えていなければ、
  // 待ちの終わりに枠の上の端の行が保たれ、ボタンが動くため。人がまだ動かし続けていれば、次の scroll で、見ている行を覚え直す。
  // 覚えたあとは、頼みで出した行（kept）と同じ：人がスクロールするまで、見えている間は同じ所に保つ。
  function holdPart(el: HTMLElement | null) {
    if (disposed || el === null || frame.clientHeight === 0 || !isShown(el)) {
      return
    }
    // 短い会話の分。「ついていく」でも要る（一番下と一番上が同じ所なので、下の端が起点でも下がる）。
    holdSpot(el)
    if (following || pending !== null) {
      return
    }
    settle()
    const r = el.getBoundingClientRect()
    const f = frame.getBoundingClientRect()
    if (following || r.bottom <= f.top || r.top >= f.bottom) {
      return
    }
    const arrived = rec !== null && rec.arrived
    remember(el, true)
    if (rec !== null) {
      rec.arrived = arrived
    }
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
    setRoom(0)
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
    holdPart,
    pressNewer,
    newerDropped,
    beforeNewerInsert,
    clearNewer,
    dispose,
  }
}
