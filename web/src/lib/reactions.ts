import type { Reaction } from '../api/messages.ts'

// 誰が付けたかの札の文（機能定義書の F-17「誰が付けたか」。Q-144）。
// 名前は付けた順に 10 人まで（サーバーが返す分）。それより多ければ「ほか 〇〇 人」。
// nameOf を渡すと、名前を名簿の今の表示名にする（F-03「反映」）。
export function reactorsText(r: Reaction, nameOf: (id: number, fallback: string) => string = (_, n) => n): string {
  const names = r.users.map((u) => nameOf(u.id, u.displayName)).join('、')
  const rest = r.count - r.users.length
  return rest > 0 ? `${names} ほか ${rest} 人が付けました` : `${names} が付けました`
}
