import { useState } from 'react'
import { Menu } from '@base-ui/react/menu'

// 行ごとの「…」と、列に 1 つだけのメニューの箱（RowMenu.tsx）をつなぐ物。
export type RowMenuHandle = ReturnType<typeof Menu.createHandle>

export function useRowMenuHandle(): RowMenuHandle {
  const [handle] = useState(() => Menu.createHandle())
  return handle
}
