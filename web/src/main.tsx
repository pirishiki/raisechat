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
import { installDropGuard } from './lib/dropGuard.ts'
import { installEnterRepeatGuard } from './lib/enterRepeat.ts'
import { installKeepInput } from './lib/keepInput.ts'
import { installTabStart } from './lib/tabStart.ts'
import { createAppRouter } from './lib/moveOrder.ts'
import { installPressNotice, showPressNotice } from './lib/pressNotice.ts'
import { installRepeatPress } from './lib/repeatPress.ts'
import { installViewportHeight } from './lib/viewportHeight.ts'

// Safari で、入力した文がサーバーの返事と重なると消えるのを防ぐ（L-128・L-210。lib/keepInput.ts）。
// import のあとの最初の文にする：input を先に聞く物が 1 つでもあると効かないので、画面を作る前・どの見張りより前に付ける。
// 聞くのは input だけで、下の見張り（押し・引きずり・Tab・落とす）とは重ならないので、下の順番の決まりは変わらない。
installKeepInput()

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

// 続けて押した 2 回目・押している間に画面が変わった押しを止めて、押した所のすぐ上に知らせる（L-189）。この順番を変えない：
// - 上の 2 つより後：Safari の補った合図を受け取り、押し続けのキーを数えないため。
// - 知らせは見張りより前：見張りが捨てる押しでも、前の知らせを消すため（lib/pressNotice.ts）。
installPressNotice()
installRepeatPress(showPressNotice)

// Firefox で、文を押したあとの Tab がページの先頭へ飛ぶのを防ぐ（L-171）。
installTabStart()

// 入力欄の外にファイル・リンクを落としても、画面から離れないようにする（L-204・Q-864）。
// 見るのは「運ぶ・落とす」の合図だけなので、上のどれとも順番は関係しない。
installDropGuard()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <AppRouter router={router} />
    </ErrorBoundary>
  </StrictMode>,
)
