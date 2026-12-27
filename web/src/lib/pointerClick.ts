// その click が、指・ペン・マウスで押したものか（画面設計書「4.10 長押し」・Q-719・L-144）。
// ちがうのは、読み上げの道具・キーの Enter と Space・アプリが送る click()。見分け方は 2 つ：
// - detail（押した回数）が 0：キー・click()。
// - pointerType が空：Firefox で、Windows の読み上げの道具が押したとき（detail は 1 で来る。2026-12-28 に実物で測った）。
// pointerType がない（古い Safari の click）ときは、detail だけで決める。
export function isPointerClick(e: MouseEvent): boolean {
  return e.detail !== 0 && (e as Partial<PointerEvent>).pointerType !== ''
}
