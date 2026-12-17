import { useLayoutEffect } from 'react'
import { useLocation } from 'react-router'

// 今のアプリの中の場所（URL の道の部分）を、部品の外からも読めるように覚える。
// 画面の片づけ（useEffect の後始末）のあとで、「アプリの中でほかの場所へ移ったのか、同じ場所のまま画面が作り直されただけか
// （ログインの確かめ直しで「読み込んでいます…」をはさむ、など）」を見分けるのに使う（Q-348）。
// 書くのは、いつも出ている部品（App.tsx の AppRoutes）だけ。

let current: string | null = null

export function useTrackCurrentPath(): void {
  const { pathname } = useLocation()
  // 同じ描き直しの中で、消える画面の後始末より後に動く（後始末が予約した「すぐあと」の処理からは、新しい場所が読める）。
  useLayoutEffect(() => {
    current = pathname
  }, [pathname])
}

export function currentPath(): string | null {
  return current
}

// テスト用：場所を決める（アプリを出さずに、片づけのあとの決まりを確かめるとき）。
export function setCurrentPathForTest(path: string | null): void {
  current = path
}
