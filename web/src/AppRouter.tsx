import { useCallback, useLayoutEffect, type ComponentProps } from 'react'
import { RouterProvider } from 'react-router'
import { LiveLocationContext } from './lib/liveLocation.ts'
import { firstOpenOrder } from './lib/sentJumps.ts'

// ルーターを画面につなぐ部品。本物（main.tsx）とテスト（test/helpers.tsx など）が同じものを使う。
//
// useTransitions={false}：場所が変わったら、ふつうの優先度で描き直す（Q-668）。
// 何も書かないと、ルーターは「急がない描き直し」（startTransition）にする。すると、一覧は新しいのにアドレスは古い、という間が長くなり、
// その間に押した「戻る」「閉じる」が、古い場所をもとに動く。
export function AppRouter({ router }: { router: ComponentProps<typeof RouterProvider>['router'] }) {
  const read = useCallback(() => router.state.location, [router])
  // アドレスを打って途中（?at=・thread_at=）を開いた最初の 1 件に、開いた番号を付ける（lib/sentJumps.ts・Q-669）。
  // 会話の画面で付けると、つながらずに会話の画面が出ないまま離れた時に、番号のない 1 件が残る。
  // 読み込み直した時は、印が履歴に残っているので付けない。
  useLayoutEffect(() => {
    const { pathname, search, hash, state, key } = router.state.location
    const params = new URLSearchParams(search)
    const now = state as { openedAt?: unknown } | null
    if (key === 'default' && (params.has('at') || params.has('thread_at')) && now?.openedAt === undefined) {
      const order = firstOpenOrder()
      void router.navigate({ pathname, search, hash }, { replace: true, state: { ...now, openedAt: { at: order, thread_at: order } } })
    }
  }, [router])
  return (
    <LiveLocationContext value={read}>
      <RouterProvider router={router} useTransitions={false} />
    </LiveLocationContext>
  )
}
