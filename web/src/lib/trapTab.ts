import type { KeyboardEvent } from 'react'

// 後ろを暗くした窓の中で、Tab が窓の外（後ろの画面）へ出ないようにする。最後の次は最初へ、最初の前は最後へ回す。
// 止まり場所は、ボタンと、中を縦に送れる所（lib/useScrollStop.ts が tabindex="0" を付けた箱。キーだけでも中を送れるように。L-203 の K16）。
export function trapTab(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab') {
    return
  }
  const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('button, [tabindex="0"]')]
  if (stops.length === 0) {
    event.preventDefault()
    return
  }
  const first = stops[0]
  const last = stops[stops.length - 1]
  const active = document.activeElement
  // 見出し（tabIndex -1）にいるときの Shift+Tab も、最後へ回す。
  if (event.shiftKey && (active === first || !stops.includes(active as HTMLElement))) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
  }
}
