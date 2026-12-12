import { usePerson } from '../lib/roster.tsx'

// 名簿から、その人の今の表示名を出す（F-03「反映」）。名簿にまだいなければ、返事の名前（displayName）で名簿に入れる。
export function PersonName({ userId, displayName, loginId = '' }: { userId: number; displayName: string; loginId?: string }) {
  const p = usePerson(userId, { displayName, loginId })
  return <>{p.displayName}</>
}
