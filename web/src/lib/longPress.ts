import { useEffect, useRef, type RefObject } from 'react'
import { partWasOpenAt } from './outsidePress.ts'
import { isPointerClick } from './pointerClick.ts'
import {
  holdOnClick,
  holdOnKeyDown,
  holdOnPointerDown,
  holdOnPointerEnd,
  holdOnPointerMove,
  holdOnWheel,
  holdOnWindowBlur,
  isActionsHeld,
  resetPressHoldForTest,
} from './pressHold.ts'
import {
  dropMenuIfOnTip,
  forgetTipPress,
  isPressOnTip,
  resetTipInputForTest,
  tipOnClick,
  tipOnClickDropped,
  tipOnFocusIn,
  tipOnKeyDown,
  tipOnLongPressShown,
  tipOnMouseDown,
  tipOnPointerOut,
  tipOnPointerCancel,
  tipOnPointerDown,
  tipOnPointerMove,
  tipOnPointerOver,
  tipOnPointerUp,
  tipOnWindowBlur,
  tipOnWindowFocus,
} from './tipInput.ts'

// 指（とペン）の長押し（画面設計書「4.10 長押し」。Q-406〜Q-416・L-20・L-28）。
// マウスは長押しにしない（乗せると出る、の今の形のまま。Q-407）。

// 長押しと見なす時間（Q-406）。0.5 秒ちょうどは長押しに入れる。
export const LONG_PRESS_MS = 500
// 置いた所からこれ以上動いたら、長押しをやめる（10px ちょうどでやめる。Q-406）。
export const LONG_PRESS_MOVE_PX = 10
// 長押しのあと指を離してから、離しの click を待つ長さ。これを過ぎた click は、ふつうの押しとして通す
// （click が来ないブラウザで、ずっとあとの別の押しを捨てないように）。
export const SWALLOW_AFTER_UP_MS = 1000

// 長押しした所の種類（4.10「どこを長押ししたか」）。
export type PressTarget =
  // メッセージの行（本文・名前と時刻の行・アバター・余白）。メッセージの操作を出す。
  | { kind: 'row'; messageId: number; element: HTMLElement }
  // リアクションの絵文字のボタン。誰が付けたかの札を出す。
  | { kind: 'reaction'; messageId: number; emoji: string; element: HTMLElement }
  // 長押ししても何もしない所（ブラウザのメニューも出さない）。表示名のボタン・「返信 〇〇 件」・操作のボタン・送信中の行など。
  | { kind: 'quiet' }
  // ブラウザに任せる所。media はリンク・画像・動画（長押しのあとの click は捨てる。ブラウザのメニューのあとに開かないように）、
  // text は編集の欄・入力欄（文字を選ぶ長押しのあとの click は、そのまま通す）。
  | { kind: 'browser'; media: boolean }

// 押した要素から、長押しした所の種類を決める。メッセージの外なら null（何もしない・ブラウザのまま）。
// 上から順に見る（リンクの中の画像なども、先に当たったものに決める）。
export function pressTargetOf(el: Element): PressTarget | null {
  // ブラウザに任せる：文字を打つ所・選ぶ所（編集の欄・入力欄）と、リンク・画像・動画（Q-408・Q-409）。
  if (el.closest('textarea, input, select, [contenteditable="true"], .msg-edit') !== null) {
    return { kind: 'browser', media: false }
  }
  if (el.closest('a[href], img, video, .msg-attachment-open') !== null) {
    return { kind: 'browser', media: true }
  }
  // 日付の線・「ここから未読」の線は、会話の区切りで、そのメッセージのものではない。何もしない（Q-415）。
  if (el.closest('.msg-date, .msg-unread-line') !== null) {
    return { kind: 'quiet' }
  }
  const message = el.closest<HTMLElement>('[data-msg-id], [data-parent-msg-id]')
  const pending = el.closest('.msg-pending')
  if (message === null) {
    // 送信中・送れなかった行は、番号がないので、ここで拾う（何もしない。4.10）。
    return pending !== null ? { kind: 'quiet' } : null
  }
  // 編集中の行は、欄の外（名前・時刻・余白）を長押ししても何も出さない（Q-413）。
  if (message.querySelector('.msg-edit') !== null) {
    return { kind: 'quiet' }
  }
  const messageId = Number(message.dataset.msgId ?? message.dataset.parentMsgId)
  // リアクションの絵文字のボタン（「+」は data-reaction を持たないので、下の「ボタン」で quiet になる）。
  const reaction = el.closest<HTMLElement>('button[data-reaction]')
  if (reaction !== null) {
    return { kind: 'reaction', messageId, emoji: reaction.dataset.reaction ?? '', element: reaction }
  }
  // それぞれの役目がある所（Q-409）と、ほかのボタン（操作のボタン・添付の「もう一度」など）。
  if (el.closest('button, .msg-name-button, .member-card, .msg-replies, .reactions-box, .msg-actions') !== null) {
    return { kind: 'quiet' }
  }
  // スレッドの列の親は、メッセージの操作を出さない（Q-119）＝出る操作がないので何もしない。
  if (message.dataset.parentMsgId !== undefined) {
    return { kind: 'quiet' }
  }
  return { kind: 'row', messageId, element: message }
}

// ---- 画面全体で 1 つだけ持つもの（本流とスレッドの列の 2 つの一覧が、同じものを見る） ----

// 長押しを見張っている一覧（本流・スレッドの列）。出せるのは画面全体で 1 つなので、片方で出したら、もう片方を閉じる（4.10）。
type Watcher = {
  onOtherClick: (target: EventTarget | null) => void
  onShownElsewhere: () => void
}
const watchers = new Set<Watcher>()

// 長押しのあとの、指の離しの click を 1 回だけ捨てる印（4.10。どちらの列の長押しでも、画面全体で 1 つ）。
// until が null の間は、まだ指を置いたまま。離したら until に「ここまでに来た click だけ捨てる」時刻を入れる。
let swallow: { pointerId: number; pointerType: string; until: number | null } | null = null
// 押している指・ペンの番号（2 本目の指を数える。一覧の外の指も数える。Q-406）。
const pointersDown = new Set<number>()
// 最後に使ったのが指（ペン）か、マウスか（Q-414）。右クリックのメニューを止めるか・乗せると出すかに使う。
let lastPointer: 'touch' | 'mouse' | 'key' | null = null
// 指を置いた瞬間に、外を押すと閉じる部品・窓が開いていたか（4.10 の表の状態 5）。
// いちばん先（window の capture）で覚える。部品は document の capture の pointerdown で閉じ、本物のブラウザでは、
// 一覧の枠の見張りが動く前に描き直しまで済むことがある（リスナーごとに小さい仕事が流れるため）。
let partOpenAtDown = false
// マウスの最後の場所（窓の外へ出たら null）。マウスもある画面で、乗せて見えている操作のボタンを指で押したとき、
// 見えていたかを、指を置いた瞬間の配置で決め直すのに使う（行を覚える形では、スクロール・新しいメッセージで行がずれると
// 古い行を指したままになる。:hover は、カーソルが止まっていても、その場所の今の行に移る。Q-414）。
let lastMouse: { x: number; y: number } | null = null
// マウスで見えている操作のボタンを指で押した：指の印は、その押しの click が済んでから付ける（下の onGlobalPointerDown）。
let touchMarkLater: ReturnType<typeof setTimeout> | null = null

function setInputMark(kind: 'touch' | 'mouse') {
  // CSS の :root[data-input='touch']。指で触ったあとは、マウスもある画面でも、指でつく :hover・押して入ったフォーカスで出さない（Q-414）。
  const root = document.documentElement
  if (root.dataset.input !== kind) {
    root.dataset.input = kind
  }
}

const onGlobalPointerDown = (e: PointerEvent) => {
  // 押した瞬間に出ていた行の操作を覚える（下で入力の種類の印を書きかえると、消えることがあるので、いちばん先に）。
  holdOnPointerDown(e)
  tipOnPointerDown(e)
  partOpenAtDown = partWasOpenAt(e)
  if (touchMarkLater !== null) {
    clearTimeout(touchMarkLater)
    touchMarkLater = null
  }
  // 指を置く前の入力の種類（下で指に書きかえる前に読む）。
  const before = document.documentElement.dataset.input
  // 指を置いたままの長押し（until が null）の 2 本目の指でなければ、捨てる印は消す（次のふつうの押しを捨てない）。
  // 同じ番号の指をまた置いたなら、前の指はもう離れている（離した合図が届かなかった）ので、これも消す（Q-722）。
  // ペンと指の番号は重なることがあるので、種類も合わせて見る。
  if (swallow !== null) {
    const putAgain = swallow.pointerId === e.pointerId && swallow.pointerType === e.pointerType
    if (putAgain || swallow.until !== null || !pointersDown.has(swallow.pointerId)) {
      swallow = null
    }
  }
  if (e.pointerType === 'mouse') {
    lastPointer = 'mouse'
    lastMouse = { x: e.clientX, y: e.clientY }
    setInputMark('mouse')
    return
  }
  lastPointer = 'touch'
  // 1 本目の指（isPrimary）なら、前の数え（離しを取りこぼした指）を捨てて数え直す（数えが残って、長押しが二度と効かなくならないように）。
  if (e.isPrimary) {
    pointersDown.clear()
  }
  pointersDown.add(e.pointerId)
  // マウスもある画面で、まだ出ていない（見えない）操作のボタンを指で押したときは、その click を捨てる
  // （見えない所のボタンが動かないように。CSS の pointer-events でも押せなくしてあり、これは二重の守り。Q-414）。
  const box = e.target instanceof Element ? e.target.closest('.msg-actions') : null
  const li = box?.closest('.msg') ?? null
  if (box !== null && li !== null && !actionsShown(li, before)) {
    swallow = { pointerId: e.pointerId, pointerType: e.pointerType, until: null }
  }
  if (box !== null && li !== null && before !== 'touch' && actionsShown(li, before)) {
    // マウスで見えている操作のボタンを指で押した。今ここで指の印を付けると、CSS が箱を消して（pointer-events: none）、
    // ブラウザの click が下の本文へ当たり、押したボタンが動かない。印は、この押しの click のあとに付ける
    // （click が来ないときのために、遅くとも 1 秒あとに付ける。次に指・マウスを置いたときも、そこで決め直す）。
    scheduleTouchMark(1000)
  } else {
    setInputMark('touch')
  }
}

function scheduleTouchMark(ms: number) {
  if (touchMarkLater !== null) {
    clearTimeout(touchMarkLater)
  }
  touchMarkLater = setTimeout(() => {
    touchMarkLater = null
    setInputMark('touch')
  }, ms)
}

// マウスの最後の場所に、今ある行（なければ null）。
function mouseRowNow(): Element | null {
  if (lastMouse === null || typeof document.elementFromPoint !== 'function') {
    return null
  }
  return document.elementFromPoint(lastMouse.x, lastMouse.y)?.closest('.msg') ?? null
}

// 行の操作が、指を置く前に見えていたか。CSS の「操作を出す」と同じ条件：長押しで出した・キーボードで入った、
// それに、指を置く前がマウスだったときは、マウスを乗せていた・中にフォーカスがあった（:hover・:focus-within）。
// :hover は、指を置いた時点でもう指の場所に移っているので、マウスが最後に乗っていた行で見る。
function actionsShown(li: Element, before: string | undefined): boolean {
  if (isActionsHeld(li) || li.classList.contains('msg-active') || li.matches(':focus-visible')) {
    return true
  }
  if (before !== 'touch' && (mouseRowNow() === li || li.matches(':focus-within'))) {
    return true
  }
  try {
    return li.querySelector(':focus-visible') !== null
  } catch {
    return false
  }
}

const onGlobalPointerMove = (e: PointerEvent) => {
  holdOnPointerMove(e)
  tipOnPointerMove(e)
  // マウスを動かしたら、また「乗せると出る」に戻す（Q-414）。
  if (e.pointerType === 'mouse') {
    if (touchMarkLater !== null) {
      clearTimeout(touchMarkLater)
      touchMarkLater = null
    }
    setInputMark('mouse')
    lastMouse = { x: e.clientX, y: e.clientY }
  }
}

// マウスが窓の外へ出た（行き先がない）：どの行にも乗っていない。
const onGlobalPointerOut = (e: PointerEvent) => {
  if (e.pointerType === 'mouse' && e.relatedTarget === null) {
    lastMouse = null
  }
}

// マウスの番号は、指の番号と重なることがある（どちらも 1 など）。マウスの合図では、指の数え・捨てる印・長押しにさわらない。
const onGlobalPointerUp = (e: PointerEvent) => {
  holdOnPointerEnd(e)
  tipOnPointerUp(e)
  if (e.pointerType === 'mouse') {
    return
  }
  pointersDown.delete(e.pointerId)
  if (swallow !== null && swallow.pointerId === e.pointerId && swallow.until === null) {
    swallow.until = Date.now() + SWALLOW_AFTER_UP_MS
  }
}

const onGlobalPointerCancel = (e: PointerEvent) => {
  holdOnPointerEnd(e)
  tipOnPointerCancel(e)
  if (e.pointerType === 'mouse') {
    return
  }
  pointersDown.delete(e.pointerId)
  // スクロールになった指には click が来ないので、待っている指の印は、すぐ付ける（1 秒の間、古いマウスの印のまま次の押しを判断しない）。
  if (touchMarkLater !== null) {
    clearTimeout(touchMarkLater)
    touchMarkLater = null
    setInputMark('touch')
  }
  // やめになった指には click が来ない。捨てる印を残すと、次のふつうの押しを捨てるので消す。
  if (swallow !== null && swallow.pointerId === e.pointerId) {
    swallow = null
  }
}

const onGlobalKeyDown = (e: KeyboardEvent) => {
  holdOnKeyDown(e)
  tipOnKeyDown(e)
  // 捨てる印は消さない（指を置いたままキーを押しても、離しの click は捨てる）。Enter・Space の click は、下の onGlobalClick が見分ける。
  lastPointer = 'key'
}

// 画面全体の click を、いちばん先（document の capture）で見る。
const onGlobalClick = (e: MouseEvent) => {
  holdOnClick()
  // 指・マウスで押した click か。ちがうのは、読み上げの道具・キーの Enter など（lib/pointerClick.ts。指の離しを待つ印は、使わずに残す）。
  const byPointer = isPointerClick(e)
  // 待っている指の印は、この click の仕事が済んでから付ける。
  if (byPointer && touchMarkLater !== null) {
    scheduleTouchMark(0)
  }
  if (byPointer && swallow !== null && swallow.until !== null) {
    const fresh = Date.now() <= swallow.until
    swallow = null
    tipOnClickDropped()
    if (fresh) {
      // 長押しのあとの離し：付ける・取り消す、リンクを開く、などを動かさない。
      e.preventDefault()
      e.stopPropagation()
      return
    }
  }
  if (tipOnClick(e)) {
    return
  }
  for (const w of watchers) {
    w.onOtherClick(e.target)
  }
}

// 画面全体の見張りは、最初の一覧が付いたときに 1 度だけ付け、外さない（入力の種類の印を、一覧のない画面へ移っても保つため）。
let installed = false
function install() {
  if (installed) {
    return
  }
  installed = true
  // 外を押して閉じる処理ではない：長押しの見張りそのもの（開いていた部品は lib/outsidePress.ts に聞く）
  window.addEventListener('pointerdown', onGlobalPointerDown, true)
  window.addEventListener('pointermove', onGlobalPointerMove, true)
  window.addEventListener('pointerout', onGlobalPointerOut, true)
  window.addEventListener('pointerup', onGlobalPointerUp, true)
  window.addEventListener('pointercancel', onGlobalPointerCancel, true)
  window.addEventListener('keydown', onGlobalKeyDown, true)
  window.addEventListener('focusin', tipOnFocusIn, true)
  // 札の上の中クリック・右クリックでも、下に隠れたリンクを開かない・メニューを出さない。
  window.addEventListener('auxclick', dropMenuIfOnTip, true)
  window.addEventListener('contextmenu', dropMenuIfOnTip, true)
  window.addEventListener('mousedown', tipOnMouseDown, true)
  window.addEventListener('pointerover', tipOnPointerOver, true)
  window.addEventListener('pointerout', tipOnPointerOut, true)
  window.addEventListener('blur', tipOnWindowBlur)
  // 「戻る」「進む」で画面が替わったら、札を押した覚えを持ちこさない。
  window.addEventListener('popstate', forgetTipPress)
  window.addEventListener('focus', tipOnWindowFocus)
  document.addEventListener('click', onGlobalClick, true)
  window.addEventListener('blur', holdOnWindowBlur)
  window.addEventListener('wheel', holdOnWheel, { capture: true, passive: true })
}

// テストの間で、前のテストの覚え（入力の種類・マウスの場所・捨てる印など）を持ちこさない（test/setup.ts の afterEach）。
export function resetLongPressForTest(): void {
  resetPressHoldForTest()
  resetTipInputForTest()
  forgetPresses()
  lastPointer = null
  lastMouse = null
  delete document.documentElement.dataset.input
}

// 見張る一覧がなくなったら、長押しの覚え（捨てる印・指の数え）を捨てる（次に開いた画面へ持ちこまない）。
// 最後に使ったのが指かマウスか（lastPointer・data-input）は残す（一覧のない画面を通って戻っても、Q-414 を守る）。
function forgetPresses() {
  if (touchMarkLater !== null) {
    clearTimeout(touchMarkLater)
    touchMarkLater = null
  }
  swallow = null
  pointersDown.clear()
  partOpenAtDown = false
}


type Press = {
  pointerId: number
  x: number
  y: number
  target: PressTarget
  timer: ReturnType<typeof setTimeout>
}

// 一覧の枠（container）の中の長押しを見張る。
// onLongPress：長押しが効いたとき（行・リアクションだけ）。onOtherClick：長押しのあとの離し「でない」押し（click）が、
// 画面のどこかで起きたとき（出した操作・札・知らせを閉じるため。4.10「閉じるとき」）。
// onShownElsewhere：もう一方の一覧で、長押しが効いたとき（出せるのは全部で 1 つ。こちらを閉じる）。
// もう一方の一覧の「本文をコピー」などのボタンを押したときは、こちらには onOtherClick（ほかの所の押し）として届く。
// スクロール・ほかの部品の「外を押したら閉じる」を止めないよう、pointerdown では preventDefault しない。
// 削除の確かめの窓が開いている間は、後ろが inert なので、一覧に指が届かない（4.10 の表の状態 5）。
export function useLongPress(
  containerRef: RefObject<HTMLElement | null>,
  // 戻り値：何かを出したか（出る操作がない行・返事待ちの絵文字では false。そのときは、もう一方の列も閉じない）。
  onLongPress: (target: Extract<PressTarget, { kind: 'row' | 'reaction' }>) => boolean,
  onOtherClick: (target: EventTarget | null) => void,
  onShownElsewhere: () => void,
): void {
  // 毎回の描き直しで見張りを付け直さないよう、最新の関数は ref で持つ。
  const onLongPressRef = useRef(onLongPress)
  const onOtherClickRef = useRef(onOtherClick)
  const onShownElsewhereRef = useRef(onShownElsewhere)
  useEffect(() => {
    onLongPressRef.current = onLongPress
    onOtherClickRef.current = onOtherClick
    onShownElsewhereRef.current = onShownElsewhere
  })

  useEffect(() => {
    const container = containerRef.current
    if (container === null) {
      return
    }
    const me: Watcher = {
      onOtherClick: (t) => onOtherClickRef.current(t),
      onShownElsewhere: () => onShownElsewhereRef.current(),
    }
    install()
    watchers.add(me)
    let press: Press | null = null

    const stop = () => {
      if (press !== null) {
        clearTimeout(press.timer)
        press = null
      }
      delete container.dataset.touching
    }

    // 画面全体の見張り（install）が、先に（window の capture で）指を数えてから、ここへ来る。
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') {
        return
      }
      if (pointersDown.size > 1) {
        // 2 本目の指：長押しをやめる。
        stop()
        return
      }
      if (!(e.target instanceof Element)) {
        return
      }
      // 窓・部品が開いている間の指は、それを閉じるための押し（絵文字の部品は外を押すと閉じる）。長押しにしない。
      // 開いていたかは、いちばん先の見張りが、指を置いた瞬間に覚えた値で決める（部品はここより先に閉じることがある）。
      if (partOpenAtDown) {
        return
      }
      const target: PressTarget | null = isPressOnTip() ? { kind: 'quiet' } : pressTargetOf(e.target)
      if (target === null || (target.kind === 'browser' && !target.media)) {
        return
      }
      // 押している間は、行の文字を選ばせない（ブラウザの長押しの選択とぶつからないように。CSS の [data-touching]。Q-408）。
      // リンク・画像・動画は、ブラウザのメニュー（リンクのコピー・画像の保存）に任せるので付けない。
      if (target.kind !== 'browser') {
        container.dataset.touching = ''
      }
      const { pointerId, pointerType } = e
      press = {
        pointerId,
        x: e.clientX,
        y: e.clientY,
        target,
        timer: setTimeout(() => {
          press = null
          // 0.5 秒押したので、離しの click は、どこに当たっても捨てる（押している間に行が消えて、
          // ずれて来た別の行のボタンに当たっても動かさない。Q-416）。
          swallow = { pointerId, pointerType, until: null }
          // 押している間に、行が一覧から消えた（ほかの人が消した）ときは、何も出さない。
          if ((target.kind === 'row' || target.kind === 'reaction') && target.element.isConnected && onLongPressRef.current(target)) {
            tipOnLongPressShown()
            // 出せるのは全部で 1 つ：何かを出したときは、もう一方の一覧で出していたものを閉じる（何も出さなかった長押しは、どの列も閉じない）。
            for (const w of watchers) {
              if (w !== me) {
                w.onShownElsewhere()
              }
            }
          }
        }, LONG_PRESS_MS),
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      if (press === null || e.pointerType === 'mouse' || e.pointerId !== press.pointerId) {
        return
      }
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) >= LONG_PRESS_MOVE_PX) {
        stop()
      }
    }

    const onPointerEnd = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') {
        return
      }
      if (press !== null && e.pointerId === press.pointerId) {
        stop()
      }
      // 全部の指が離れたら、文字を選ばせない印を外す（画面全体の数えは、もう消してあるとは限らないので、この指は除いて数える）。
      if ([...pointersDown].every((id) => id === e.pointerId)) {
        delete container.dataset.touching
      }
    }

    // ブラウザの長押しのメニュー（Android の contextmenu）を、メッセージの行の上では止める（Q-408）。
    // 止めるのは、最後に使ったのが指・ペンのときだけ（マウスの右クリック・キーボードのメニューキーは今までどおり。4.10）。
    // リンク・画像・動画・入力欄（browser）と、メッセージの外（null）では止めない（Q-409）。
    const onContextMenu = (e: MouseEvent) => {
      if (lastPointer !== 'touch' || !(e.target instanceof Element)) {
        return
      }
      const target = pressTargetOf(e.target)
      if (target !== null && target.kind !== 'browser') {
        e.preventDefault()
      }
    }

    // 外を押して閉じる処理ではない：長押しの見張りそのもの（枠の中の押しと、その離し）
    container.addEventListener('pointerdown', onPointerDown)
    container.addEventListener('pointermove', onPointerMove)
    // 離す・やめるは、枠の外で起きても数える（指を置いたまま枠の外へ動かした、など）。
    window.addEventListener('pointerup', onPointerEnd, true)
    window.addEventListener('pointercancel', onPointerEnd, true)
    container.addEventListener('contextmenu', onContextMenu)
    return () => {
      stop()
      container.removeEventListener('pointerdown', onPointerDown)
      container.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerEnd, true)
      window.removeEventListener('pointercancel', onPointerEnd, true)
      container.removeEventListener('contextmenu', onContextMenu)
      watchers.delete(me)
      if (watchers.size === 0) {
        forgetPresses()
      }
    }
  }, [containerRef])
}
