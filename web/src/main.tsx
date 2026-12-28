import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// 文字（K9・Q-293）：Noto Sans JP をアプリに入れて配る（外へ読みに行かない）。アプリの CSS より先に読む。
import '@fontsource-variable/noto-sans-jp'
import './index.css'
import App from './App.tsx'
import { AppRouter } from './AppRouter.tsx'
import { appRoutes } from './appRoutes.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { installDragPointer } from './lib/dragPointer.ts'
import { installEnterRepeatGuard } from './lib/enterRepeat.ts'
import { installTabStart } from './lib/tabStart.ts'
import { createAppRouter } from './lib/moveOrder.ts'
import { installViewportHeight } from './lib/viewportHeight.ts'

// 行き先の切り替えは、データのルーター（createBrowserRouter）で包む。保存していない変更があるとき、
// ブラウザの「戻る」もふくめて、移る前に止められる（useBlocker。F-03「保存しないで離れるとき」・Q-226）。
// 行き先と ErrorBoundary の包み方は appRoutes.tsx（テストと同じもの）。
const router = createAppRouter(appRoutes(<App />))

// 画面の高さを、今見えている高さ（キーボードを除いた高さ）に合わせ続ける（画面設計書 4.7。iPhone の Safari のため）。
installViewportHeight()

// Safari が引きずりのときに出しそこねる「押した」「やめになった」合図を補う（画面設計書 4.10「引きずりのあとの合図」）。
installDragPointer()

// 押し続けの Enter で、ボタンを何度も押したことにしない。
installEnterRepeatGuard()
// Firefox で、文を押したあとの Tab がページの先頭へ飛ぶのを防ぐ（L-171）。
installTabStart()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <AppRouter router={router} />
    </ErrorBoundary>
  </StrictMode>,
)
