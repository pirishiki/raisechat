import { AwayNoticeFrame } from '../awayNotice/AwayNoticeProvider.tsx'
import { AwayNoticeContext } from '../awayNotice/context.ts'
import type { NoticeStore } from '../awayNotice/store.ts'

// 重ねた知らせの枠と、その下の画面だけ（使い方は noticeFrameWorld.tsx）。data-y は、偽物の四角の上の端。
// page を替えると、画面ごと移って外側が作り直された形になる（置き場は同じ）。
export function NoticeScreen({ store, page = 'a' }: { store: NoticeStore; page?: string }) {
  return (
    <AwayNoticeContext.Provider value={store}>
      <div key={page} data-testid="screen">
        <AwayNoticeFrame />
        <h1 data-y="5">画面</h1>
        <button type="button" data-y="40">隠れる</button>
        <button type="button" data-y="300">見える</button>
        <input aria-label="打つ欄" data-y="45" />
      </div>
      <div data-testid="dialog">
        <button type="button" data-y="400">窓の中</button>
      </div>
    </AwayNoticeContext.Provider>
  )
}
