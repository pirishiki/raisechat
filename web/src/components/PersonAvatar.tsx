import { usePerson } from '../lib/roster.tsx'
import { Avatar, type AvatarSize } from './Avatar.tsx'

// 名簿から、その人のアバターを出す（F-03「反映」）。名簿にまだいなければ、返事の名前（fallback）で名簿に入れる。
export function PersonAvatar({
  userId,
  displayName,
  loginId = '',
  size,
}: {
  userId: number
  // ほかの呼び出しの返事に入っていた表示名（仮の名前）。
  displayName: string
  loginId?: string
  size: AvatarSize
}) {
  const p = usePerson(userId, { displayName, loginId })
  return <Avatar userId={userId} displayName={p.displayName} avatarUrl={p.avatarUrl} size={size} />
}
