import type { ReactNode } from 'react'

// メッセージの操作のボタンの中身：絵と名前（L-110・Q-618・Q-619）。
// 広い幅で行に重ねて出すときは絵だけを見せ、名前はカーソルを合わせるか、キーボードで移ったときに箱の左の横に出す。
// 場所を取って出すとき（スマホの幅・長押し）は、名前だけを見せる。どちらを見せるかは CSS（.act-icon・.act-name）で決める。
// 名前の文字はいつも置いておく（読み上げの名前は、どの見せ方でも同じ）。
export type ActionKind = 'react' | 'thread' | 'copy' | 'edit' | 'delete'

const ICONS: Record<ActionKind, ReactNode> = {
  // 笑った顔と「＋」
  react: (
    <>
      <path d="M20.5 11.5a8.5 8.5 0 1 1-8-8" />
      <path d="M8.5 14c.8 1.2 2 1.8 3.5 1.8s2.7-.6 3.5-1.8" />
      <path d="M9 9.5v.01M15 9.5v.01" strokeWidth="2.6" />
      <path d="M19 2.5v6M16 5.5h6" />
    </>
  ),
  // 吹き出し
  thread: <path d="M4 5h16v11h-9l-4.5 4V16H4zM8 9h8M8 12h5" />,
  // 重なった 2 枚の紙
  copy: <path d="M9 9h11v11H9zM5 15H4V4h11v1" />,
  // えんぴつ
  edit: <path d="M4 20l1-4.5L16.5 4l3.5 3.5L8.5 19zM14 6.5l3.5 3.5" />,
  // ごみ箱
  delete: <path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5" />,
}

export function ActionLabel({ kind, children }: { kind: ActionKind; children: string }) {
  return (
    <>
      <svg
        className="act-icon"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {ICONS[kind]}
      </svg>
      <span className="act-name">{children}</span>
    </>
  )
}
