import { useCallback, type ComponentProps } from 'react'
import { RouterProvider } from 'react-router'
import { LiveLocationContext } from './lib/liveLocation.ts'

// ルーターを画面につなぐ部品。本物（main.tsx）とテスト（test/helpers.tsx など）が同じものを使う。
//
// useTransitions={false}：場所が変わったら、ふつうの優先度で描き直す（Q-668）。
// 何も書かないと、ルーターは「急がない描き直し」（startTransition）にする。すると、一覧は新しいのにアドレスは古い、という間が長くなり、
// その間に押した「戻る」「閉じる」が、古い場所をもとに動く。
export function AppRouter({ router }: { router: ComponentProps<typeof RouterProvider>['router'] }) {
  const read = useCallback(() => router.state.location, [router])
  return (
    <LiveLocationContext value={read}>
      <RouterProvider router={router} useTransitions={false} />
    </LiveLocationContext>
  )
}
