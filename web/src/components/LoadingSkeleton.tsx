// 読み込み中の薄い仮の行（L-24。画面設計書「2. 見た目の決まり」の「読み込み中の薄い仮の行」）。
// 仮の行は飾りなので読み上げから隠し（aria-hidden）、読み上げには見えない文「読み込んでいます…」を 1 回だけ伝える（Q-400）。
// 見えない文は仮の行の入れ物の外に置く（aria-hidden の中に入れると、読み上げに届かなくなるため）。
// 光の動きと「動きを減らす」で止める決まりは index.css（Q-402）。数と長さは決めうちで、件数を待たない。

export type SkeletonKind = 'conversation' | 'thread' | 'list'

// 会話の列の 1 行：アバターの場所と、名前の短い棒・本文の棒（1〜2 本）。棒の長さは、行ごとに変えて本物らしく見せる。
const CONVERSATION_ROWS: readonly (readonly string[])[] = [
  ['w90', 'w55'],
  ['w70'],
  ['w90', 'w70'],
]

// スレッドの列：親の場所に 1 つ、区切りの線、返信の場所に 2 つ。
const THREAD_PARENT: readonly string[] = ['w90']
const THREAD_REPLIES: readonly (readonly string[])[] = [['w70'], ['w55']]

// 一覧の場所の棒（長さの違う 5 本）。
const LIST_BARS: readonly string[] = ['w55', 'w40', 'w62', 'w35', 'w48']

function Row({ lines }: { lines: readonly string[] }) {
  return (
    <div className="skeleton-row">
      <div className="skeleton-avatar skeleton-bar" />
      <div className="skeleton-lines">
        <div className="skeleton-bar skeleton-name" />
        {lines.map((width, i) => (
          <div key={i} className={`skeleton-bar skeleton-line ${width}`} />
        ))}
      </div>
    </div>
  )
}

export function LoadingSkeleton({ kind }: { kind: SkeletonKind }) {
  let rows
  if (kind === 'conversation') {
    rows = CONVERSATION_ROWS.map((lines, i) => <Row key={i} lines={lines} />)
  } else if (kind === 'thread') {
    rows = (
      <>
        <Row lines={THREAD_PARENT} />
        <div className="skeleton-divider" />
        {THREAD_REPLIES.map((lines, i) => (
          <Row key={i} lines={lines} />
        ))}
      </>
    )
  } else {
    rows = LIST_BARS.map((width, i) => <div key={i} className={`skeleton-bar skeleton-list-bar ${width}`} />)
  }
  return (
    <>
      <p role="status" className="visually-hidden">
        読み込んでいます…
      </p>
      <div className={`skeleton skeleton-${kind}`} data-skeleton={kind} aria-hidden="true">
        {rows}
      </div>
    </>
  )
}
