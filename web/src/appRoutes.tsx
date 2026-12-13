import type { ReactNode } from 'react'
import type { RouteObject } from 'react-router'
import { ErrorBoundary } from './ErrorBoundary.tsx'

// データのルーター（本物は createBrowserRouter、テストは createMemoryRouter）に渡す行き先（Q-226）。
// 本物（main.tsx）とテスト（test/helpers.tsx の renderApp）が同じものを使い、包み方がずれないようにする。
//
// 行き先の中身は App の中の <Routes> が決めるので、ここは「どの場所も content を出す」1 つだけ。
// 画面の失敗は、ルーターの決まりの失敗の画面ではなく、これまでどおり ErrorBoundary の画面で受ける
// （ルーターの中で起きた失敗は、ルーターが先に受け取ってしまうので、content のすぐ外に置く）。
export function appRoutes(content: ReactNode): RouteObject[] {
  return [{ path: '*', element: <ErrorBoundary>{content}</ErrorBoundary> }]
}
