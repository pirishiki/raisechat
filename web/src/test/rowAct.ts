import { screen, waitFor, within } from '@testing-library/react'
import type userEvent from '@testing-library/user-event'

// 行の操作を探す。指の画面・スマホの幅では「…」を押してメニューの項目を、マウスの画面では箱のボタンを返す（画面設計書 4.10）。
export async function rowAct(user: ReturnType<typeof userEvent.setup>, row: HTMLElement, name: string | RegExp): Promise<HTMLElement> {
  const found = await waitFor(() => {
    const el = row.querySelector<HTMLElement>('.row-dots') ?? within(row).queryByRole('button', { name })
    if (el === null) {
      throw new Error(`行の操作「${String(name)}」がない`)
    }
    return el
  })
  if (!found.matches('.row-dots')) {
    return found
  }
  if (document.querySelector('.row-menu') === null) {
    await user.click(found)
  }
  return screen.findByRole('menuitem', { name })
}

// その行の、操作の入口（操作をやめた時に、フォーカスが戻る所）。
export const rowOpener = (row: HTMLElement, name: string): HTMLElement | null => row.querySelector<HTMLElement>('.row-dots') ?? within(row).queryByRole('button', { name })
