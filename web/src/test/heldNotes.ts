// L-204：前のメッセージが片づいていない間に「送信」・Enter を押した時に出る理由（K7・K9）を、画面から読む手伝い。
//   送っている間：入力欄の上に浮かぶ知らせ（.send-held-note）。
//   止まっている間：欄の下の文（いつも出ている）が、枠と明るい文字で目立つ。となりに、目に見えない読み上げの箱が出る（Q-956）。

export const SENDING = '前のメッセージを送っています。届いたら送れます。'
export const LEFT = '送れなかったメッセージがあります。片づけると、次のメッセージを送れます。'

type Box = Element | Document | null
const all = (box: Box, selector: string) => (box === null ? [] : [...box.querySelectorAll<HTMLElement>(selector)])

export const floats = (box: Box = document) => all(box, '.send-held-note')
export const lefts = (box: Box = document) => all(box, '.composer p[role="status"]').filter((p) => p.textContent === LEFT)
export const frames = (box: Box = document) => all(box, '.held-frame')
export const says = (box: Box = document) => all(box, '.held-left > .visually-hidden')
// 押した時の理由の、読み上げの箱（浮かぶ知らせは、それ自体が箱）。
export const heldNotes = (box: Box = document) => [...floats(box), ...says(box)]
export const heldNote = (box: Box = document) => heldNotes(box)[0] ?? null

// いまの出方。決めた形のどれでもなければ、数を並べて返す（同時に出た・枠だけ残った、などが落ちる）。
export function heldShape(box: Box = document): string {
  const now = [floats(box).length, says(box).length, frames(box).length, lefts(box).filter((p) => p.classList.contains('held-on')).length].join(' ')
  return ({ '0 0 0 0': 'なし', '1 0 0 0': '浮く', '0 1 1 1': '目立つ', '0 1 0 1': '目立つ（枠は付け直し中）' } as Record<string, string>)[now] ?? `崩れ：浮く 箱 枠 明るい＝${now}`
}
