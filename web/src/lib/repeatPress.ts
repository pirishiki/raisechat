// 続けて押した 2 回目・押している間に画面が変わった押しが、その場所にいなかった別のものを動かさないようにする見張り（L-189）。
// 決まりは docs/matrix-double-press.md の K1〜K12（この部品は K2〜K5・K7・K9・K12。止めた時の知らせ K6 は lib/pressNotice.ts）。
// アプリの入口（main.tsx）で 1 回だけ付ける。同じ見張りを、ほかの所に書かない。
import { isPointerClick } from './pointerClick.ts'

export const REPEAT_MS = 500
const REPEAT_PX = 24
// まわりを覚える広さと、点のあいだ。続けて押す 24px と、指の寄せ（WebKit で 12px まで。測った）で届く隣まで入る広さ。
const LOOK_PX = 35
const STEP_PX = 5
// 押してからこれだけたって、指とマウスのもう片方で押したら、前の押しはもう終わっていると見る（離した合図が届かなかった）。
const LOST_MS = 10_000
// 「押せるもの」。ここにだけ書く。
export const PRESSABLE = 'button, a[href], select, summary, video, input, textarea, label, [role=button], [role=menuitem], [role=option], [role=tab], [data-pressable]'
// 押すと閉じるだけのもの（「誰が付けたか」の札）。閉じて下の物が見えるのは決まりどおりなので、止めても知らせない。
const CLOSES_ONLY = '[data-press-closes]'

export type Why = 'again' | 'moved'
// 止めた押し。指・マウスは押した点（bottom は y と同じ）、キー・道具は、止めた相手の上の端のまん中と、下の端（bottom）。
export type Stopped = { why: Why; x: number; y: number; bottom: number; target: Element | null }

// 時計・場所の答え・あとで動かす予約。テストだけが差しかえる。
const real = {
  now: () => performance.now(),
  at: (x: number, y: number): Element | null => document.elementFromPoint(x, y),
  rect: (el: Element): Box => el.getBoundingClientRect(),
  later: (run: () => void) => void setTimeout(run, 0),
  byHuman: (e: Event) => e.isTrusted,
  shown: (el: Element) => el.isConnected && el.getClientRects().length > 0 && el.closest('[inert]') === null && getComputedStyle(el).visibility !== 'hidden',
}
let world = real
type Box = { left: number; top: number; right: number; bottom: number }
// 押した相手。役（data-press）がちがえば、同じ要素でも別のものと数える。
type Mark = { el: Element | null; role: string }
// points は、それがいちばん手前に見えていた点。
type Seen = Mark & { box: Box; points: Array<[number, number]> }
// 覚え。end は 1 回目の処理が終わった時（まだなら null）。typed は、このあとに文字などのキーを打った印（キー・道具の 2 回目とは、もうくらべない）。
type Memory = { marks: Mark[]; x: number; y: number; seen: Seen[]; end: number | null; typed?: boolean }
// lastX・lastY は、いちばん新しい場所（離した所）。
type Press = { id: number; touch: boolean; at: number; x: number; y: number; lastX: number; lastY: number; away: boolean; finger: boolean; down: Mark; seen: Seen[]; before: Memory | null; back: Memory | null; beforeAny: Memory | null; memory: Memory | null; drop: Why | null; tell: boolean; told: boolean; heard: boolean; up: boolean; far: boolean; last: Element | null }

let placed: Memory | null = null // ア：場所のある最後の押し（指・マウスの 2 回目がくらべる）
let latest: Memory | null = null // イ：種類を問わない最後の押し（キー・道具の 2 回目がくらべる）
// 押している途中と、click を待っている押し（古い順）。click が来ないまま終わるものもある（長押し・重なった 2 本の指など）ので、
// 時計や順番で「もう来ない」と決めずに残し、持ち主は合図の時刻と場所で選ぶ（ownerAt）。数は 10（指の数）まで。
let presses: Press[] = []
let lastSign = -Infinity // 指・マウスの合図が、最後に来た時（sincePress が使う）
let echo: Element | null = null // ラベルを押すと、つながった欄にも、続けてもう 1 つ click が出る。その欄
let key: { drop: boolean; mark: Mark } | null = null
let notify: (s: Stopped) => void = () => {}

const thing = (t: EventTarget | null): Element | null => (t instanceof Element ? (t.closest(PRESSABLE) ?? t) : null)
const mark = (el: Element | null): Mark => ({ el, role: el?.getAttribute('data-press') ?? '' })
const isSame = (m: Mark, el: Element | null) => m.el === el && m.role === mark(el).role
const canPress = (el: Element | null) => el !== null && el.matches(PRESSABLE) && el.closest(':disabled, [aria-disabled=true]') === null

function lookAround(x: number, y: number): Seen[] {
  const seen: Seen[] = []
  for (let dx = -LOOK_PX; dx <= LOOK_PX; dx += STEP_PX) {
    for (let dy = -LOOK_PX; dy <= LOOK_PX; dy += STEP_PX) {
      const el = thing(world.at(x + dx, y + dy))
      if (el === null) {
        continue
      }
      const known = seen.find((s) => s.el === el)
      if (known === undefined) {
        seen.push({ ...mark(el), box: world.rect(el), points: [[x + dx, y + dy]] })
      } else {
        known.points.push([x + dx, y + dy])
      }
    }
  }
  return seen
}

const inBox = (b: Box, x: number, y: number, slack: number) => x >= b.left - slack && x <= b.right + slack && y >= b.top - slack && y <= b.bottom + slack

// 押した点にいちばん近い、相手の今の四角の中の点に、前もその相手が見えていたか（指の寄せも、座標の丸めも、これで見る）。
// 「いなかった」のは、その点が前の四角の外の時か、すぐまわりに、前は別のものが見えていて今は相手が見える点がある時（隠れていた・新しく出た）。
// 画面が何も変わっていなければ、いつも「いた」になる。
function wasHere(seen: Seen[], el: Element | null, x: number, y: number, slack: number): boolean {
  if (el === null) {
    return false
  }
  const box = world.rect(el)
  const nx = Math.min(Math.max(x, box.left), box.right)
  const ny = Math.min(Math.max(y, box.top), box.bottom)
  const old = seen.find((s) => isSame(s, el))
  if (old !== undefined && !inBox(old.box, nx, ny, slack)) {
    return false
  }
  if (old === undefined && world.at(x, y) === null) {
    return false // 画面の外で、覚えにもない相手。まわりの点でくらべられないので、「いなかった」と見る
  }
  return !seen.some((s) => s !== old && (old === undefined || inBox(s.box, nx, ny, -slack)) && s.points.some(([px, py]) =>
    Math.abs(px - nx) <= STEP_PX && Math.abs(py - ny) <= STEP_PX && (old === undefined || inBox(old.box, px, py, -1)) && thing(world.at(px, py)) === el))
}

const isNear = (x: number, y: number, px: number, py: number) => Math.abs(x - px) <= REPEAT_PX && Math.abs(y - py) <= REPEAT_PX

// 1 回目から 0.5 秒以内か。処理が終わっていなければ、以内とみなす。2 回目の時刻が 1 回目より前なら、今の時計で見る（詰まった時の押し）。
function isSoon(m: Memory, at: number): boolean {
  if (m.end === null) {
    return true
  }
  return (at >= m.end ? at : world.now()) - m.end <= REPEAT_MS
}

function finishLater(m: Memory) {
  m.end = null
  world.later(() => {
    m.end = world.now()
  })
}

// 相手を見て、捨てるかを決める。ended は、離したあとの合図か（この押しの押し始めともくらべる）。
function judge(p: Press, to: EventTarget | null, x: number, y: number, slack: number, ended: boolean) {
  const el = thing(to)
  p.tell ||= canPress(el) && p.down.el?.matches(CLOSES_ONLY) !== true
  p.last = el
  if (el === null) {
    return // 画面の端で、指が外へ出て離れた時など。何に当たるか分からないので、ここでは決めず、あとの click の相手で決める
  }
  if (p.drop !== null) {
    return
  }
  const m = p.before
  const near = m !== null && isNear(x, y, m.x, m.y)
  if (near && isSoon(m, p.at) && !m.marks.some((k) => isSame(k, el)) && !wasHere(m.seen, el, x, y, slack)) {
    p.drop = 'again'
  } else if (ended && canPress(el) && !isSame(p.down, el) && (p.down.el === el || !wasHere(p.seen, el, x, y, slack))) {
    // 押している間に、役が替わった（指・マウス）か、押した所に別のものが来た（指。マウスでは click が両方をふくむ箱に届くので、ふつう起きない）。
    p.drop = 'moved'
  }
}

function kill(e: Event) {
  if (e.type === 'mousedown' || e.type === 'click' || e.type === 'keydown' || e.type === 'keyup') {
    e.preventDefault()
  }
  e.stopImmediatePropagation()
}

// 知らせを出す所が失敗しても、捨てると決めた押しは捨てる。
function say(s: Stopped) {
  try {
    notify(s)
  } catch (error) {
    console.error(error)
  }
}
function tell(p: Press) {
  if (p.drop !== null && p.tell && !p.told) {
    p.told = true
    say({ why: p.drop, x: p.x, y: p.y, bottom: p.y, target: p.last })
  }
}

const end = (p: Press | null) => {
  presses = presses.filter((q) => q !== p)
}

// マウスどうし・ペンどうしか。
const isHand = (p: Press, e: PointerEvent) => !p.touch && p.finger === (e.pointerType !== 'mouse')

function begin(e: MouseEvent | PointerEvent): Press {
  const type = 'pointerType' in e ? e.pointerType : 'mouse' // 左の mousedown だけが来た時は、マウス
  const touch = type === 'touch', finger = type !== 'mouse', id = 'pointerId' in e ? e.pointerId : 0
  echo = null
  const alone = touch && 'isPrimary' in e && e.isPrimary
  for (const q of presses) {
    // 1 本目の指・ペンが新しく置かれたなら、前の指・ペンはもう画面にない（離した合図が届かなかった）。ちがう道具は、同時のこともあるので、時間で見る。
    q.away ||= (q.touch && alone) || (type === 'pen' && q.finger && !q.touch) || (q.touch !== touch && world.now() - q.at > LOST_MS)
  }
  // 同じ種類の、前の押しは終わっている。ただし、離した指の click は、まだこれから来るかもしれないので残す。
  // 押したままのマウス・ペンも残す：マウスとペンは同時に使え、Windows の Chromium の読み上げの道具も「マウス」として押す。
  const other = (q: Press) => (touch ? q.up || q.id !== id : !q.up && !q.away)
  presses = presses.filter((q) => q.touch !== touch || other(q)).slice(-9)
  // まわりは、ほかの処理が画面を変えるより先に覚える。
  const p: Press = { id, touch, at: e.timeStamp, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, away: false, finger, down: mark(thing(e.target)), seen: lookAround(e.clientX, e.clientY), before: placed, back: placed, beforeAny: latest, memory: null, drop: null, tell: false, told: false, heard: false, up: false, far: false, last: null }
  presses.push(p)
  judge(p, e.target, e.clientX, e.clientY, 0.5, false)
  p.heard = p.drop === null
  return p
}

// mousedown・mouseup・click の持ち主。番号では決めない（Safari の指の click はマウスの番号で来て、Firefox は指もマウスも 0。測った）。
// その場所の近くで離した指と、マウスのうち、いちばん新しい押し（指の続きの合図は、次の指の押し始めより前に来る。測った）。click の来ないまま残った古い押しは選ばれない。
// 古い押しを選ぶのは、寄せ（指が隣のボタンへ寄ると、座標も SNAP_PX まで動く。測った）では説明できないほど、古いほうが近い時だけ。
// 合図の時刻では決めない（処理が詰まると、Safari と Firefox の指では遅れて来る。測った）。
// ずらして離した時は、押した所から来ることも、離した所から来ることもある（Chromium で測った）ので、近いほうで測る。
// 近くになければ、押したままのマウス（右も一緒に押していると、左を離した合図が来ないまま click が来る。測った）。
// それもなければ、その場所で押している途中の指（いまのブラウザーでは来ない順。捨てている指の click を通さないため）。
const SNAP_PX = 15
const off = (e: MouseEvent, x: number, y: number) => Math.max(Math.abs(e.clientX - x), Math.abs(e.clientY - y))
const gapTo = (e: MouseEvent, p: Press) => Math.min(off(e, p.x, p.y), off(e, p.lastX, p.lastY)) // 押した所と離した所の、近いほうから
// 合図の場所に、いちばん近い押し（同じ近さなら新しいもの）。
const nearest = (e: MouseEvent, list: Press[]) => list.reduce<Press | null>((a, p) => (a === null || gapTo(e, p) <= gapTo(e, a) ? p : a), null)
// 離した・やめになったの持ち主。同じ道具の、まだ離していない押しから選ぶ。マウス・ペンは番号で分けられない
// （Windows の Chromium の読み上げの道具も、「マウス」として押す）ので、場所で選ぶ。
const held = (e: PointerEvent) => nearest(e, presses.filter((p) => !p.up && (e.pointerType === 'touch' ? p.touch && p.id === e.pointerId : isHand(p, e))))
function ownerAt(e: MouseEvent): Press | null {
  if (e.type !== 'mousedown' && e.buttons > 0) {
    return nearest(e, presses.filter((p) => !p.touch)) // 右などを押したまま、左を離した（離した合図は来ない。3 つのブラウザーで測った）
  }
  const near = presses.filter((p) => gapTo(e, p) <= REPEAT_PX)
  const done = near.filter((p) => p.up || (!p.touch && e.type === 'mousedown')) // まだ離していないマウスの続きは、mousedown だけ
  const newest = done.at(-1), best = Math.min(...done.map((p) => gapTo(e, p)))
  return (newest !== undefined && gapTo(e, newest) - best <= SNAP_PX ? newest : done.findLast((p) => gapTo(e, p) === best)) ?? presses.findLast((p) => !p.touch && !p.up) ?? near.at(-1) ?? null
}

function remember(p: Press, e: MouseEvent) {
  if (p.memory === null) { // 捨てた時の戻し先。押し始めてから今までに、ほかの押しがはさまったかもしれないので、書く直前に取る
    p.back = placed
    p.beforeAny = latest
  }
  p.memory ??= { marks: [p.down], x: p.x, y: p.y, seen: p.seen, end: null }
  // 大きなボタンの中で、ずらして離した：離した所を場所にする。
  if (!p.far && (Math.abs(e.clientX - p.x) > REPEAT_PX || Math.abs(e.clientY - p.y) > REPEAT_PX)) {
    p.far = true
    Object.assign(p.memory, { x: e.clientX, y: e.clientY, seen: lookAround(e.clientX, e.clientY) })
  }
  placed = p.memory
  latest = p.memory
  finishLater(p.memory)
}

const onPointerDown = (e: PointerEvent) => {
  if (e.button !== 0) {
    return
  }
  const p = begin(e)
  if (p.drop !== null) {
    kill(e)
  }
}
const onMouseDown = (e: MouseEvent) => {
  if (e.button !== 0) {
    return
  }
  // 右を先に押したまま左を押すと、押し始めは来ず、mousedown だけが来る（buttons は 3）。いつも、ここからが新しい押し。
  const p = (e.buttons > 1 ? null : ownerAt(e)) ?? begin(e)
  if (e.detail > 0 && !p.finger) {
    for (const q of presses) {
      q.away ||= q !== p && !q.finger // 本物のマウスは 1 つなので、前の押しは終わっている。読み上げの道具の mousedown は、押した回数（detail）が 0
    }
  }
  judge(p, e.target, e.clientX, e.clientY, 2, p.up)
  if (p.drop !== null) {
    kill(e)
  }
}
let sending = false
function cancel(e: PointerEvent) {
  sending = true
  const to = e.target instanceof Element && e.target.isConnected ? e.target : document
  to.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, composed: true, pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary, clientX: e.clientX, clientY: e.clientY }))
  sending = false
}
const onPointerUp = (e: PointerEvent) => {
  const p = held(e)
  if (e.button !== 0) {
    // 左と右を一緒に押して、右を最後に離した。左の click はもう来ている。click が来ないまま残っていた前の押しも、もう終わっている
    presses = presses.filter((q) => q !== p && !(q.up && isHand(q, e)))
    return
  }
  if (p === null) {
    return
  }
  Object.assign(p, { up: true, lastX: e.clientX, lastY: e.clientY })
  // 指の「離した」は、いつも押し始めた要素に届くので、いまその場所にあるものを聞き直す。
  if (p.finger && p.drop === null && isNear(e.clientX, e.clientY, p.x, p.y)) {
    judge(p, world.at(e.clientX, e.clientY), e.clientX, e.clientY, 2, true)
  }
  if (p.drop !== null) {
    kill(e)
    // 長く押したままの間に画面が変わった時は、click が来るまで知らせない（長押しでは click が来ず、もともと何も起きないため）。
    if (p.drop === 'again' || e.timeStamp - p.at <= REPEAT_MS) {
      tell(p)
    }
    if (p.drop === 'moved') {
      remember(p, e) // 前の押しがなくても、この押し始めで何かが動いたかもしれないので、1 回目として覚える
    }
    if (p.heard) {
      cancel(e) // 押し始めはもう届いている。「やめになった」と知らせて、押したままと思わせない
    }
  } else {
    remember(p, e)
  }
}
const onMouseUp = (e: MouseEvent) => {
  const p = e.button === 0 ? ownerAt(e) : null
  if (p !== null && !p.touch) {
    p.away = true // mousedown だけで始まった押しには、離した合図（pointerup）も click も来ないことがある。指の mouseup は、マウスの押しを終わらせない
  }
  if (p !== null && p.drop !== null) {
    kill(e)
  }
}
// マウスを離した合図が届かないことがある（操作つきの動画の上で離した時など）。ボタンを押さずに動いていれば、もう離している。
const onPointerMove = (e: PointerEvent) => {
  const loose = e.pointerType !== 'touch' && e.buttons === 0
  // ペンを置いたままマウスが動く（その逆も）ことがあるので、押したのと同じ道具の時だけ。
  for (const p of presses) {
    p.away ||= loose && isHand(p, e)
  }
}
const onPointerCancel = (e: PointerEvent) => {
  if (sending) {
    return
  }
  end(held(e))
}
const onClick = (e: MouseEvent) => {
  if (!world.byHuman(e)) {
    return
  }
  if (echo !== null && echo === e.target) {
    return // ラベルの、2 つ目の click
  }
  echo = (e.target instanceof Element ? e.target.closest('label')?.control : null) ?? null
  world.later(() => {
    echo = null
  })
  if (isPointerClick(e)) {
    const p = ownerAt(e)
    if (p === null) {
      return // 押し始めのない click
    }
    end(p)
    judge(p, e.target, e.clientX, e.clientY, 2, true)
    if (p.drop === null) {
      remember(p, e)
      p.memory?.marks.push(mark(thing(e.target)))
      return
    }
    kill(e)
    if (p.drop === 'again' && p.memory !== null) {
      // 2 回目として捨てた押しは、覚えを変えない（数え直さない。Q-814）。
      placed = placed === p.memory ? p.back : placed
      if (p.memory.typed && p.beforeAny !== null) {
        p.beforeAny.typed = true // 途中で打った文字は、戻した覚えのあとにも打っている
      }
      latest = latest === p.memory ? p.beforeAny : latest
      for (const q of presses) {
        // 間にはさまった別の押しも、1 回目とくらべる。
        q.before = q.before === p.memory ? p.back : q.before
        q.back = q.back === p.memory ? p.back : q.back
        q.beforeAny = q.beforeAny === p.memory ? p.beforeAny : q.beforeAny
      }
    }
    tell(p)
    return
  }
  const el = thing(e.target)
  if (key !== null && !key.drop) {
    // キーの押しの続き。Space は離した時に働くので、押している間に役が替わっていたら捨てる。
    if (key.mark.el === el && !isSame(key.mark, el)) {
      kill(e)
      tellAt(el, 'moved')
    }
    return
  }
  if (isKeyRepeat(el, e.timeStamp)) {
    kill(e)
    tellAt(el)
    return
  }
  latest = { marks: [mark(el)], x: 0, y: 0, seen: [], end: null }
  finishLater(latest)
}

// キー・道具の 2 回目：1 回目に押したものが消えた・役が替わった時だけ。
function isKeyRepeat(el: Element | null, at: number): boolean {
  const first = latest?.marks.at(-1)
  if (latest === null || latest.typed || first === undefined || !isSoon(latest, at)) {
    return false
  }
  return first.el !== null && (!world.shown(first.el) || (first.el === el && !isSame(first, el)))
}
function tellAt(el: Element | null, why: Why = 'again') {
  if (el !== null && canPress(el)) {
    const box = world.rect(el)
    say({ why, x: (box.left + box.right) / 2, y: box.top, bottom: box.bottom, target: el })
  }
}
// それだけでは何も打たないキー。1 回目の覚えも、出ている知らせ（lib/pressNotice.ts）も、このキーでは消さない。
export const MODIFIER_KEYS: readonly string[] = ['Shift', 'Control', 'Alt', 'Meta']
const isAct = (e: KeyboardEvent) => e.key === 'Enter' || e.key === ' '
// 文の欄の Space と Shift+Enter は、押すキーではなく、空白と改行を打つキー。
const isTyping = (e: KeyboardEvent) => (e.key === ' ' || e.shiftKey) && e.target instanceof Element && e.target.matches('textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=file])')
// 押すキーでないキーを打ったら、キー・道具の 2 回目とは、もうくらべない。覚えそのものは残す（数え直し recountFrom が、最後の押しを知るため）。
function forgetForKeys() {
  if (latest !== null) {
    latest.typed = true
  }
}
const onKeyDown = (e: KeyboardEvent) => {
  if (e.isComposing || e.keyCode === 229) {
    forgetForKeys() // 文を打っているので、前の押しは忘れる。変換を決めるキーは覚えない
    return
  }
  if (MODIFIER_KEYS.includes(e.key)) {
    return
  }
  if (e.repeat) {
    if (key?.drop === true) {
      kill(e)
    }
    return
  }
  if (!isAct(e) || isTyping(e)) {
    forgetForKeys()
    key = null
    return
  }
  const el = thing(e.target)
  key = { drop: isKeyRepeat(el, e.timeStamp), mark: mark(el) }
  if (key.drop) {
    kill(e)
    tellAt(el)
    return
  }
  latest = { marks: [mark(el)], x: 0, y: 0, seen: [], end: null }
  finishLater(latest)
}
const onKeyUp = (e: KeyboardEvent) => {
  if (!isAct(e) || key === null) {
    return
  }
  const k = key
  if (k.drop) {
    key = null
    kill(e)
    return
  }
  // Space は、離した時に動く。その処理が終わった時から数える。
  if (e.key === ' ' && latest !== null && !latest.typed) {
    finishLater(latest)
  }
  world.later(() => {
    if (key === k) {
      key = null
    }
  })
}
const onBlur = (e: Event) => {
  if (!(e.target instanceof Node)) {
    key = null
    for (const p of presses) {
      p.away = true // 離した合図は、もう来ないかもしれない
    }
  }
}

// 数え直し：返事のあとに消えるボタンが、消える時に呼ぶ。種類を問わない最後の押し（イ）が、このボタン（の中）の時だけ。
// そのあとに、人がほかのものを押していれば、数え直さない（その押しで消えたのかもしれず、続けて押した 2 回目ではもうない）。
// 押すキーでないキー（文字・Esc など）は、打っても数え直す：打っても消えなかったのなら、消したのは返事。
export function recountFrom(button: Element | null): void {
  const m = latest
  if (m !== null && button !== null && m.marks.some((k) => k.el !== null && (k.el === button || button.contains(k.el)))) {
    finishLater(m)
  }
}
// 押しの覚えを忘れる：画面の外の操作（OS の通知など）で人が移った時に呼ぶ。その操作が新しい 1 回目なので、前の押しからは数えない。
export function forgetPresses(): void {
  placed = latest = null
}
// 人がキー（Esc など）で画面の一部を閉じた時に、閉じる所が呼ぶ：そのあとに消えるボタンからは、数え直さない。前の押しの 0.5 秒（ア）は、そのまま。
export function closedByKey(): void {
  latest = null
}

// 見張りの中で失敗しても、人の押しは止めない。覚えを消して、はじめからやり直す。捨てると決めた押しだけは、離すまで捨てる。
function forget() {
  placed = latest = null
  key = key?.drop === true ? key : null
  presses = presses.filter((p) => p.drop !== null)
}
const safely = (type: string, run: (e: never) => void) => (e: never) => {
  try {
    if (/^(pointer|mouse|click)/.test(type) && type !== 'pointermove') {
      lastSign = world.now()
    }
    run(e)
  } catch (error) {
    forget()
    console.error(error)
  }
}
const LISTENERS: ReadonlyArray<readonly [string, (e: never) => void]> = [
  ['pointerdown', onPointerDown], ['mousedown', onMouseDown], ['pointerup', onPointerUp], ['pointercancel', onPointerCancel], ['pointermove', onPointerMove],
  ['mouseup', onMouseUp], // touchstart・touchend は止めない（アプリは、人がスクロールを始めたことを知るためだけに聞いている）
  ['click', onClick], ['keydown', onKeyDown], ['keyup', onKeyUp], ['blur', onBlur],
].map(([type, run]) => [type, safely(type as string, run as (e: never) => void)] as [string, (e: never) => void])
export function installRepeatPress(onStop: (s: Stopped) => void): void {
  notify = onStop
  for (const [type, run] of LISTENERS) {
    // 外を押して閉じる処理ではない：続けて押した 2 回目を捨てる見張り
    window.addEventListener(type, run as EventListener, true)
  }
}
// いま指・マウスを押している途中か。
export const isPressing = (): boolean => presses.some((p) => !p.up && !p.away)
// 指・マウスを最後に使ってからの時間（ミリ秒）。押している途中なら 0。離した瞬間に現れたものには、捨てたはずの押しが当たることがあるので（動画の操作）、
// 静かになってから出すのに使う。
export const sincePress = (): number => (isPressing() ? 0 : world.now() - lastSign)
export function removeRepeatPressForTest(): void {
  for (const [type, run] of LISTENERS) {
    window.removeEventListener(type, run as EventListener, true)
  }
  placed = latest = key = null
  echo = null
  lastSign = -Infinity
  presses = []
  world = real
}
export function setWorldForTest(w: Partial<typeof real>): void {
  world = { ...real, ...w }
}
const nameOf = (m: Memory | null) => (m === null ? 'なし' : ((m.marks.at(-1)?.el?.id ?? '') || '？') + (m.end === null ? '…' : ''))
export const stateForTest = () => ({ a: nameOf(placed), i: latest?.typed ? 'なし' : nameOf(latest), drop: presses.some((p) => p.drop !== null), keyDrop: key?.drop === true })
