import { useState } from 'react'
import { withUser } from '../api/profiles.ts'
import { firstChar } from '../lib/firstChar.ts'
import { WholeImage } from './WholeImage.tsx'

// アバター（機能定義書の F-03「頭文字の丸」、画面設計書「2. 見た目の決まり」の「アバター」）。
//   - 画像があれば丸く切って出す。読めなかったときは頭文字の丸（壊れた画像の印を出さない）。
//     画像の場所（版の番号つき）が変われば、もう一度読む。
//   - 画像がない人は、表示名の最初の 1 文字（見た目の 1 文字）を、番号から決めた 8 色の丸に出す（Q-203）。
//   - label があるとき（自分の設定の見本）だけ読み上げる。ほかの場所は、すぐ横に表示名があるので読み上げない。

export type AvatarSize = 24 | 36 | 96

// 番号から色を決める（8 で割った余り。表示名を変えても同じ色）。
function avatarColor(userId: number): number {
  return ((userId % 8) + 8) % 8
}

export function Avatar({
  userId,
  displayName,
  avatarUrl,
  size,
  label,
  src,
}: {
  userId: number
  displayName: string
  avatarUrl: string | null
  size: AvatarSize
  label?: string
  // 名簿の場所の代わりに出す画像（自分の設定の、保存前の見本）。
  src?: string | null
}) {
  const url = src !== undefined ? src : avatarUrl
  // 読めなかった画像の場所。場所が変われば、もう一度読む。
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const className = `avatar avatar-${size}`
  if (url !== null && url !== failedUrl) {
    return (
      <WholeImage
        className={className}
        src={withUser(url)}
        alt={label ?? ''}
        aria-hidden={label === undefined ? true : undefined}
        role={label === undefined ? undefined : 'img'}
        width={size}
        height={size}
        onBroken={() => setFailedUrl(url)}
      />
    )
  }
  const color = avatarColor(userId)
  return (
    <span
      className={`${className} avatar-initial avatar-c${color}`}
      data-avatar-color={color}
      role={label === undefined ? undefined : 'img'}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
    >
      {firstChar(displayName)}
    </span>
  )
}
