import { screen } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'

// 会話の見出しの「…」（画面設計書の S-05）。読み上げの名前は「#〇〇 の操作」（行の「…」は「〇〇さんのメッセージの操作」で、別の物）。
export const CHANNEL_MENU = /^#.+ の操作$/
export const findChannelDots = () => screen.findByRole('button', { name: CHANNEL_MENU })
export const queryChannelDots = () => screen.queryByRole('button', { name: CHANNEL_MENU })

export async function openChannelMenu(user: UserEvent): Promise<void> {
  await user.click(await findChannelDots())
  await screen.findByRole('menu')
}

// 「…」を開いて「チャンネルから抜ける」を選ぶ。
export async function chooseLeave(user: UserEvent): Promise<void> {
  await openChannelMenu(user)
  await user.click(await screen.findByRole('menuitem', { name: 'チャンネルから抜ける' }))
}
