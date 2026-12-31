import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { findCells, loadEmojiData, searchEmojis, TONE_NAMES, withTone, type EmojiCell, type EmojiData } from './emojiData.ts'
import type { PickerCloseReason } from './pickerClose.ts'
import { moveVertical, type Section } from './pickerNav.ts'
import { isComposingKey } from '../lib/composing.ts'
import { readEmojiTone, readRecentEmojis, takeEmojiStamp, writeEmojiTone, type EmojiStamp, type EmojiTone } from '../lib/emojiMemory.ts'
import { useCover } from '../lib/cover.ts'
import { holdFocus } from '../lib/holdFocus.ts'
import { isNarrowNow } from '../lib/narrow.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { useClosesOnOutside } from '../lib/outsidePress.ts'
import { useOpenerHiddenRescue } from '../lib/useOpenerHiddenRescue.ts'
import { visibleArea } from '../lib/viewportHeight.ts'

// 絵文字を選ぶ部品（画面設計書の「小さい部品」の「絵文字を選ぶ部品」、要件定義書の Q-139）。
//
// 開いたボタン（anchor）の近くに出す小さい窓。選ぶ・閉じるのあとのフォーカスの行き先は、呼ぶ側が決める
// （リアクションなら開いたボタン、入力欄の絵文字なら入力欄。F-17・S-05）。

// 広い幅での窓の大きさ（画面設計書）。
const WIDTH_PX = 320
const HEIGHT_PX = 360
// 開いたボタンとの間。
const GAP_PX = 4
// 「最近使った絵文字」の見出し。
const RECENT_NAME = '最近使った絵文字'
// 肌の色の見本（✋ とその変種）。
const TONE_SAMPLES = ['✋', '✋🏻', '✋🏼', '✋🏽', '✋🏾', '✋🏿'] as const
const TONES: readonly EmojiTone[] = [0, 1, 2, 3, 4, 5]

// スマホの幅かは、lib/narrow.ts の 1 つの決まりで見る。
const isNarrow = isNarrowNow

// 開いたボタンの近くの、見えている範囲（キーボードを除いた範囲）からはみ出さない場所を決める。下に入らなければ上に出す。
// 開いたボタンが画面から消えた（大きさが 0）ときは null（今の場所のまま動かさない）。
function placeNear(anchor: HTMLElement): CSSProperties | null {
  const area = visibleArea()
  if (isNarrow()) {
    // スマホの幅は、画面の下に横いっぱい・高さは画面の半分（CSS の .emoji-picker-narrow）。
    // キーボードが画面に重なる時は、その上に出す。1px 以下の差は、高さの端数なので動かさない。
    // 高さの上限はいつも付ける：見ている場所が下の端までずれると、覆われた高さは 0 でも、見える範囲は狭い（横向き）。
    const covered = document.documentElement.clientHeight - area.bottom
    return { bottom: covered > 1 ? covered : 0, maxHeight: area.bottom - area.top - 2 * GAP_PX }
  }
  const rect = anchor.getBoundingClientRect()
  if (!anchor.isConnected || (rect.width === 0 && rect.height === 0)) {
    return null
  }
  const vw = window.innerWidth
  // 低い画面では、CSS が窓を同じだけ縮める（.emoji-picker:not(.emoji-picker-narrow)）。
  const height = Math.min(HEIGHT_PX, area.bottom - area.top - 2 * GAP_PX)
  const left = Math.max(GAP_PX, Math.min(rect.left, vw - WIDTH_PX - GAP_PX))
  const below = rect.bottom + GAP_PX
  const above = rect.top - GAP_PX - height
  const top = below + height <= area.bottom || above < area.top ? below : above
  return { left, top: Math.max(area.top + GAP_PX, Math.min(top, area.bottom - height - GAP_PX)) }
}

const samePlace = (a: CSSProperties, b: CSSProperties): boolean =>
  a.left === b.left && a.top === b.top && a.bottom === b.bottom && a.maxHeight === b.maxHeight

type LoadState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: EmojiData }

// 絵文字のボタン 1 つ。矢印で動くたびに全部（約 1,900 個）を書き直さないよう、変わったものだけ書き直す。
const Cell = memo(function Cell({
  entry,
  index,
  active,
  onPickRef,
  onFocusCell,
}: {
  entry: EmojiCell
  index: number
  active: boolean
  onPickRef: { current: (emoji: string) => void }
  onFocusCell: (index: number) => void
}) {
  return (
    <button
      type="button"
      className="emoji-cell"
      data-cell={index}
      tabIndex={active ? 0 : -1}
      aria-label={entry.name}
      title={entry.name}
      onClick={() => onPickRef.current(entry.emoji)}
      onFocus={() => onFocusCell(index)}
    >
      {entry.emoji}
    </button>
  )
})

export function EmojiPicker({
  userId,
  anchor,
  onPick,
  onClose,
  onVanish,
}: {
  // 画面の人（「最近使った絵文字」と肌の色は、人ごとに覚える）。
  userId: number
  anchor: HTMLElement
  // 選んだ。stamp は窓を開いた時の印で、使う側が「本当に付いた・入った」所で noteEmojiUsed に渡す（窓は数えない。F-17）。
  onPick: (emoji: string, stamp: EmojiStamp) => void
  // 選んだ・閉じたの知らせを出さないまま、窓ごと消えた（入れ先のメッセージ・欄がなくなった）。中にフォーカスがあったときだけ呼ぶ。
  // 呼ぶのは消した書き直しの中なので、使う側は、行き先を覚えておき、書き直しのあとで移す。
  // gone が false なのは、消えていなかったとき（下の setBox）。覚えた行き先を取り消す。
  onVanish?: (gone: boolean) => void
  // Esc・窓の外を押した・フォーカスが、窓でも開いたボタンでもない物に入った（画面設計書）。
  onClose: (reason: PickerCloseReason) => void
}) {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [query, setQuery] = useState('')
  // 並びの中で Tab の止まる 1 つ（並びの中の番号）。
  const [active, setActive] = useState(0)
  // 開いた時に 1 回だけ読む：「最近」は、開いている間は動かさない（押そうとした絵文字が、押す直前にずれないように。Q-531 の⑩）。
  const [stamp] = useState(() => takeEmojiStamp(userId))
  const [recent] = useState(() => readRecentEmojis(userId))
  const [tone, setTone] = useState<EmojiTone>(() => readEmojiTone(userId))
  const toneName = useId()
  const [style, setStyle] = useState<CSSProperties>(() => placeNear(anchor) ?? {})
  const boxRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const gridRef = useRef<HTMLDivElement | null>(null)
  // 選んだ・閉じたの知らせを出したか。出したあとに消えるのは、ふつうの閉じ方（行き先は使う側が決めている）。
  // 2 回続けて選んだときに、2 つ入れない見張りも兼ねる。
  const toldRef = useRef(false)
  // 閉じる・選ぶの関数は、いつも最新のものを使う（見張りやボタンを、書き換えのたびに付け直さないため）。
  const onCloseRef = useRef(onClose)
  const onPickRef = useRef((emoji: string) => onPick(emoji, stamp))
  const onVanishRef = useRef(onVanish)
  useLayoutEffect(() => {
    onCloseRef.current = (reason) => {
      toldRef.current = true
      onClose(reason)
    }
    onPickRef.current = (emoji) => {
      if (toldRef.current) {
        return
      }
      toldRef.current = true
      onPick(emoji, stamp)
    }
    onVanishRef.current = onVanish
  })
  // 窓が消えることに、窓そのものが気づく。React は、画面から外す前に ref を null で呼ぶので、
  // そのときはまだフォーカスが窓の中にある（外したあとでは、body に落ちていて分からない）。
  // 開発用の画面（StrictMode）では、開いた直後に「外す → 同じものを付け直す」をお試しで行う。同じものが戻ったら、
  // 消えていなかったと知らせ直す（印が残ると、あとの書き直しで、人が移した先からフォーカスを取り上げる）。
  const vanishedRef = useRef<HTMLDivElement | null>(null)
  const setBox = useCallback((node: HTMLDivElement | null) => {
    if (node === null && !toldRef.current && boxRef.current?.contains(document.activeElement) === true) {
      vanishedRef.current = boxRef.current
      onVanishRef.current?.(true)
    } else if (node !== null && vanishedRef.current === node) {
      vanishedRef.current = null
      onVanishRef.current?.(false)
    }
    boxRef.current = node
  }, [])

  // 開いている間は、下に隠れた新着を既読にしない（どの幅でも。Q-702・Q-703）。
  useCover()
  // 閉じたとき、開いた所のある列が隠れていたら、フォーカスは今出ている画面の見出しへ（4.12・Q-605）。
  useOpenerHiddenRescue(() => anchor)
  // 画面ごと移ったら閉じる（U-05 ④）。
  useCloseOnMove(() => onCloseRef.current('move'))

  // 「もう一度試す」。押したボタンは消えるので、フォーカスを探す欄へ移す（開いたときと同じ場所。行き場をなくさない）。
  function startLoad() {
    setLoad({ status: 'loading' })
    searchRef.current?.focus()
    loadEmojiData().then(
      (data) => setLoad({ status: 'ready', data }),
      () => setLoad({ status: 'error' }),
    )
  }

  useEffect(() => {
    let alive = true
    loadEmojiData().then(
      (data) => alive && setLoad({ status: 'ready', data }),
      () => alive && setLoad({ status: 'error' }),
    )
    return () => {
      alive = false
    }
  }, [])

  // 開いたら探す欄へ（画面設計書）。
  useEffect(() => {
    searchRef.current?.focus()
  }, [])

  // 画面の大きさが変わったら、置き場を決め直す（開いたボタンが消えていたら、今の場所のまま）。
  useLayoutEffect(() => {
    const onResize = () => {
      const next = placeNear(anchor)
      if (next !== null) {
        // 場所が同じなら、前の物を返して書き直さない（キーボードを出したまま画面を動かすと、続けて何度も来る）。
        setStyle((prev) => (samePlace(prev, next) ? prev : next))
      }
    }
    // 見えている高さが変わると、会話の並びは次の描画のあとに送りの位置を直し、開いたボタンが動く。
    // そこで、すぐと、2 つあとの描画の、2 回決め直す。
    let frame = 0
    const onViewport = () => {
      onResize()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(onResize)
      })
    }
    const viewport = window.visualViewport
    window.addEventListener('resize', onViewport)
    // iPhone・iPad のキーボードは画面の上に重なり、window の resize は来ない。見えている高さと位置だけが変わる。
    viewport?.addEventListener('resize', onViewport)
    viewport?.addEventListener('scroll', onViewport)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', onViewport)
      viewport?.removeEventListener('resize', onViewport)
      viewport?.removeEventListener('scroll', onViewport)
    }
  }, [anchor])

  // 窓の外を押したら閉じる（共通の部品。lib/outsidePress.ts）。開いたボタンそのものは「中」に入れ、ボタンの側で閉じる
  // （ここで閉じると、押したあとに開き直してしまう）。
  // 開いている間だけ描かれる：呼ぶ側は開いているときだけ描く（MessagePane の picker・emojiAnchor、ProfileSection の pickerAnchor）。
  useClosesOnOutside(true, () => [boxRef.current, anchor], () => onCloseRef.current('outside'))

  // 窓と開いたボタンのほかの物にフォーカスが入ったら閉じる（Tab で外へ出た窓が、開いたまま重なって残らないように）。
  // 「出た時」でなく「入った時」を見る：画面の端から Tab で出ると、行き先が分からないまま出る（窓が残る）ため。
  // どこにもない（body に落ちた）だけなら閉じない：窓の中のボタンが消えただけのことがある（探すたびに並びが変わる）。
  // 閉じる・選ぶを知らせたあと（toldRef）と、窓がもう外された時（boxRef が null）は何もしない（知らせを重ねない）。
  useEffect(() => {
    const onFocusIn = (e: globalThis.FocusEvent) => {
      const next = e.target
      const box = boxRef.current
      if (toldRef.current || box === null || !(next instanceof Node) || box.contains(next) || anchor.contains(next)) {
        return
      }
      onCloseRef.current('blur')
    }
    // 外を押して閉じる処理ではない：フォーカスが、窓と開いたボタンのほかの物に入ったのを見る
    document.addEventListener('focusin', onFocusIn, true)
    return () => document.removeEventListener('focusin', onFocusIn, true)
  }, [anchor])

  // 開いている間の、開いたボタンの押しと Esc。
  useEffect(() => {
    const onAnchorDown = (e: MouseEvent) => holdFocus(e, anchor)
    // フォーカスが開いたボタンにある時の Esc も、窓だけを閉じる。スレッド・編集の欄・確かめの窓には届けない（Q-318）。
    const onAnchorKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !isComposingKey({ keyCode: e.keyCode, nativeEvent: e })) {
        e.preventDefault()
        e.stopPropagation()
        onCloseRef.current('esc')
      }
    }
    // 外を押して閉じる処理ではない：開いたボタンそのものの押しで、フォーカスをボタンに置く
    anchor.addEventListener('mousedown', onAnchorDown)
    anchor.addEventListener('keydown', onAnchorKey)
    return () => {
      anchor.removeEventListener('mousedown', onAnchorDown)
      anchor.removeEventListener('keydown', onAnchorKey)
    }
  }, [anchor])

  const data = load.status === 'ready' ? load.data : null
  const found = useMemo(() => (data === null ? null : searchEmojis(data, query)), [data, query])
  // 出しているまとまり。探しているときは、見出しのない 1 つのまとまり。
  const sections: Section[] = useMemo(() => {
    if (data === null) {
      return []
    }
    if (found !== null) {
      return [{ name: null, start: 0, members: found.map((e) => withTone(e, tone)) }]
    }
    const out: Section[] = []
    let start = 0
    const add = (name: string, members: EmojiCell[]) => {
      if (members.length > 0) {
        out.push({ name, start, members })
        start += members.length
      }
    }
    // 「最近」は、種類の 1 つ目のまとまりとして並べる（キーの動きは、ほかの種類と同じ）。
    add(RECENT_NAME, findCells(data, recent))
    data.groups.forEach((name, g) => {
      add(
        name,
        data.emojis.filter((e) => e.group === g).map((e) => withTone(e, tone)),
      )
    })
    return out
  }, [data, found, recent, tone])
  const total = sections.reduce((n, s) => n + s.members.length, 0)
  const activeIndex = Math.min(active, Math.max(total - 1, 0))

  function focusCell(i: number) {
    const next = Math.max(0, Math.min(i, total - 1))
    setActive(next)
    gridRef.current?.querySelector<HTMLElement>(`[data-cell="${next}"]`)?.focus()
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // 変換中の Esc は、変換を取り消すのに使う。
    if (e.key === 'Escape' && !isComposingKey(e)) {
      e.preventDefault()
      e.stopPropagation()
      onCloseRef.current('esc')
    }
  }

  function handleSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    // 変換中の ↓ は、変換の候補を選ぶのに使う。
    if (e.key === 'ArrowDown' && !isComposingKey(e) && total > 0) {
      e.preventDefault()
      focusCell(activeIndex)
    }
  }

  function pickTone(next: EmojiTone) {
    setTone(next)
    writeEmojiTone(stamp, next)
  }

  function handleGridKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // 矢印の決まりは、絵文字のボタンの上だけに当てる（肌の色のラジオの ←→ は、ブラウザーの動きのまま。「もう一度試す」では何もしない）。
    if (!(e.target instanceof Element) || e.target.closest('[data-cell]') === null) {
      return
    }
    let next: number | null = null
    if (e.key === 'ArrowRight') {
      next = activeIndex + 1
    } else if (e.key === 'ArrowLeft') {
      next = activeIndex - 1
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      next = moveVertical(sections, activeIndex, e.key === 'ArrowDown')
      if (next === null && e.key === 'ArrowUp') {
        // 一番上の行で ↑ を押したら、探す欄へ戻る。
        e.preventDefault()
        searchRef.current?.focus()
        return
      }
    } else if (e.key === 'Home') {
      next = 0
    } else if (e.key === 'End') {
      next = total - 1
    } else {
      return
    }
    e.preventDefault()
    if (next !== null) {
      focusCell(next)
    }
  }

  let body
  if (load.status === 'loading') {
    body = (
      <p role="status" className="sub">
        読み込んでいます…
      </p>
    )
  } else if (load.status === 'error') {
    body = (
      <div>
        <p role="alert" className="field-error">
          絵文字を読み込めませんでした。
        </p>
        <button type="button" className="secondary" onClick={startLoad}>
          もう一度試す
        </button>
      </div>
    )
  } else if (found !== null && found.length === 0) {
    body = (
      <p role="status" className="sub">
        当てはまる絵文字はありません。
      </p>
    )
  } else {
    body = sections.map(({ name, start, members }) => {
      const cells = members.map((entry, k) => (
        <Cell
          key={start + k}
          entry={entry}
          index={start + k}
          active={start + k === activeIndex}
          onPickRef={onPickRef}
          onFocusCell={setActive}
        />
      ))
      // 探しているときは、種類の見出しなしで並べる。
      return name === null ? (
        <div key="found" className="emoji-cells" role="group" aria-label="見つかった絵文字">
          {cells}
        </div>
      ) : (
        <div key={name} className="emoji-group" role="group" aria-label={name}>
          <p className="emoji-group-title" aria-hidden="true">
            {name}
          </p>
          <div className="emoji-cells">{cells}</div>
        </div>
      )
    })
  }

  return createPortal(
    <div
      ref={setBox}
      className={isNarrow() ? 'emoji-picker emoji-picker-narrow' : 'emoji-picker'}
      style={style}
      role="dialog"
      aria-label="絵文字を選ぶ"
      // 中の余白・種類の見出しを押したときに、窓そのものがフォーカスを取る（取らないと body に落ちて、Esc が届かなくなる）。
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <input
        ref={searchRef}
        type="search"
        className="emoji-search"
        aria-label="絵文字を探す"
        placeholder="絵文字を探す"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setActive(0)
        }}
        onKeyDown={handleSearchKeyDown}
      />
      {/* tabIndex -1：Firefox は、スクロールする枠そのものにも Tab で止まるため（止まるのは、肌の色と並びの 1 つずつだけにする）。 */}
      <div className="emoji-grid" ref={gridRef} tabIndex={-1} onKeyDown={handleGridKeyDown}>
        {data !== null && (
          // 肌の色。並びと一緒にスクロールする（固定すると、横向きのスマホで並びが見えなくなる。Q-531 の⑥）。
          <div className="emoji-tones" role="radiogroup" aria-label="肌の色">
            {TONES.map((t) => (
              <label key={t} className="emoji-tone" title={TONE_NAMES[t]}>
                <input
                  type="radio"
                  name={toneName}
                  aria-label={TONE_NAMES[t]}
                  checked={tone === t}
                  onChange={() => pickTone(t)}
                  // ラジオは React が click で受けるので、keepInput が届かない。コピーの知らせを消す描き直しが押しに重なると
                  // 色が戻るので、onClick にも同じ処理を付ける（L-128。test/radio.rules.test.ts）。
                  onClick={() => pickTone(t)}
                />
                <span aria-hidden="true">{TONE_SAMPLES[t]}</span>
              </label>
            ))}
          </div>
        )}
        {body}
      </div>
    </div>,
    document.body,
  )
}
