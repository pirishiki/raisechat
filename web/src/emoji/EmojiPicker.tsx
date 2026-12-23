import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { loadEmojiData, searchEmojis, type EmojiData, type EmojiEntry } from './emojiData.ts'
import type { PickerCloseReason } from './pickerClose.ts'
import { moveVertical, type Section } from './pickerNav.ts'
import { isComposingKey } from '../lib/composing.ts'
import { isNarrowNow } from '../lib/narrow.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { useClosesOnOutside } from '../lib/outsidePress.ts'
import { useOpenerHiddenRescue } from '../lib/useOpenerHiddenRescue.ts'

// 絵文字を選ぶ部品（画面設計書の「小さい部品」の「絵文字を選ぶ部品」、要件定義書の Q-139）。
//
// 開いたボタン（anchor）の近くに出す小さい窓。選ぶ・閉じるのあとのフォーカスの行き先は、呼ぶ側が決める
// （リアクションなら開いたボタン、入力欄の絵文字なら入力欄。F-17・S-05）。

// 広い幅での窓の大きさ（画面設計書）。
const WIDTH_PX = 320
const HEIGHT_PX = 360
// 開いたボタンとの間。
const GAP_PX = 4

// スマホの幅かは、lib/narrow.ts の 1 つの決まりで見る。
const isNarrow = isNarrowNow

// 開いたボタンの近くの、画面からはみ出さない場所を決める。下に入らなければ上に出す。
// 開いたボタンが画面から消えた（大きさが 0）ときは null（今の場所のまま動かさない）。
function placeNear(anchor: HTMLElement): CSSProperties | null {
  if (isNarrow()) {
    // スマホの幅は、画面の下に横いっぱい・高さは画面の半分（CSS の .emoji-picker-narrow）。
    return {}
  }
  const rect = anchor.getBoundingClientRect()
  if (!anchor.isConnected || (rect.width === 0 && rect.height === 0)) {
    return null
  }
  const vw = window.innerWidth
  const vh = window.innerHeight
  const left = Math.max(GAP_PX, Math.min(rect.left, vw - WIDTH_PX - GAP_PX))
  const below = rect.bottom + GAP_PX
  const top = below + HEIGHT_PX <= vh || rect.top - GAP_PX - HEIGHT_PX < 0 ? below : rect.top - GAP_PX - HEIGHT_PX
  return { left, top: Math.max(GAP_PX, Math.min(top, vh - HEIGHT_PX - GAP_PX)) }
}

type LoadState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: EmojiData }

// 絵文字のボタン 1 つ。矢印で動くたびに全部（約 1,900 個）を書き直さないよう、変わったものだけ書き直す。
const Cell = memo(function Cell({
  entry,
  index,
  active,
  onPickRef,
  onFocusCell,
}: {
  entry: EmojiEntry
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
  anchor,
  onPick,
  onClose,
}: {
  anchor: HTMLElement
  onPick: (emoji: string) => void
  // Esc・窓の外を押した・フォーカスが窓と開いたボタンの外へ出た（画面設計書）。
  onClose: (reason: PickerCloseReason) => void
}) {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [query, setQuery] = useState('')
  // 並びの中で Tab の止まる 1 つ（並びの中の番号）。
  const [active, setActive] = useState(0)
  const [style, setStyle] = useState<CSSProperties>(() => placeNear(anchor) ?? {})
  const boxRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const gridRef = useRef<HTMLDivElement | null>(null)
  // 閉じる・選ぶの関数は、いつも最新のものを使う（見張りやボタンを、書き換えのたびに付け直さないため）。
  const onCloseRef = useRef(onClose)
  const onPickRef = useRef(onPick)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
    onPickRef.current = onPick
  })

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
        setStyle(next)
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [anchor])

  // 窓の外を押したら閉じる（共通の部品。lib/outsidePress.ts）。開いたボタンそのものは「中」に入れ、ボタンの側で閉じる
  // （ここで閉じると、押したあとに開き直してしまう）。
  // 開いている間だけ描かれる：呼ぶ側は開いているときだけ描く（MessagePane の picker・emojiAnchor、ProfileSection の pickerAnchor）。
  useClosesOnOutside(true, () => [boxRef.current, anchor], () => onCloseRef.current('outside'))

  // フォーカスが窓と開いたボタンの外へ出たら閉じる（Tab で外へ出た窓が、開いたまま重なって残らないように）。
  // どこにもない（null）ときは、窓の中のボタンが消えただけ（探すたびに並びが変わる）なので、閉じない。
  function handleBlur(e: FocusEvent<HTMLDivElement>) {
    const next = e.relatedTarget
    if (!(next instanceof Node)) {
      return
    }
    if (boxRef.current?.contains(next) === true || anchor.contains(next)) {
      return
    }
    onClose('blur')
  }

  const data = load.status === 'ready' ? load.data : null
  const found = useMemo(() => (data === null ? null : searchEmojis(data, query)), [data, query])
  // 出しているまとまり。探しているときは、見出しのない 1 つのまとまり。
  const sections: Section[] = useMemo(() => {
    if (data === null) {
      return []
    }
    if (found !== null) {
      return [{ name: null, start: 0, members: found }]
    }
    const out: Section[] = []
    let start = 0
    data.groups.forEach((name, g) => {
      const members = data.emojis.filter((e) => e.group === g)
      if (members.length > 0) {
        out.push({ name, start, members })
        start += members.length
      }
    })
    return out
  }, [data, found])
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
      onClose('esc')
    }
  }

  function handleSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    // 変換中の ↓ は、変換の候補を選ぶのに使う。
    if (e.key === 'ArrowDown' && !isComposingKey(e) && total > 0) {
      e.preventDefault()
      focusCell(activeIndex)
    }
  }

  function handleGridKeyDown(e: KeyboardEvent<HTMLDivElement>) {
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
          key={entry.emoji}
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
      ref={boxRef}
      className={isNarrow() ? 'emoji-picker emoji-picker-narrow' : 'emoji-picker'}
      style={style}
      role="dialog"
      aria-label="絵文字を選ぶ"
      // 中の余白・種類の見出しを押したときに、窓そのものがフォーカスを取る（取らないと body に落ちて、Esc が届かなくなる）。
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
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
      <div className="emoji-grid" ref={gridRef} onKeyDown={handleGridKeyDown}>
        {body}
      </div>
    </div>,
    document.body,
  )
}
