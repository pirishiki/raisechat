import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router'
import './index.css'
import App from './App.tsx'
import { appRoutes } from './appRoutes.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { installViewportHeight } from './lib/viewportHeight.ts'

// 行き先の切り替えは、データのルーター（createBrowserRouter）で包む。保存していない変更があるとき、
// ブラウザの「戻る」もふくめて、移る前に止められる（useBlocker。F-03「保存しないで離れるとき」・Q-226）。
// 行き先と ErrorBoundary の包み方は appRoutes.tsx（テストと同じもの）。
const router = createBrowserRouter(appRoutes(<App />))

// 画面の高さを、今見えている高さ（キーボードを除いた高さ）に合わせ続ける（画面設計書 4.7。iPhone の Safari のため）。
installViewportHeight()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <RouterProvider router={router} />
    </ErrorBoundary>
  </StrictMode>,
)
