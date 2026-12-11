/* oxlint-disable react/only-export-components */
// このファイルは、テストの道具（場所を見る部品と、「戻る」を押す手伝い）。部品の入れ替えの警告は、ここでは関係ない。
import { useEffect } from 'react'
import { useLocation, useNavigate, type NavigateFunction } from 'react-router'

// 今の画面の移り方。ブラウザの「戻る」をまねるのに使う（画面には何も足さない）。
let navigateNow: NavigateFunction | null = null

// 今の場所（URL）を画面の外に出して、テストから見えるようにする。
export function LocationProbe() {
  const location = useLocation()
  const navigate = useNavigate()
  useEffect(() => {
    navigateNow = navigate
    return () => {
      navigateNow = null
    }
  }, [navigate])
  return <div data-testid="location">{location.pathname + location.search}</div>
}

// ブラウザの履歴のメニューなどで、ほかの場所へ直接飛ぶ（アプリのボタンを通らずに場所が変わる）。act の中で呼ぶ。
export function jumpTo(path: string): void {
  if (navigateNow === null) {
    throw new Error('画面が出ていない')
  }
  void navigateNow(path)
}

// ブラウザの「戻る」を押す（1 つ前の場所へ）。act の中で呼ぶ。
export function pressBack(): void {
  if (navigateNow === null) {
    throw new Error('画面が出ていない')
  }
  void navigateNow(-1)
}
