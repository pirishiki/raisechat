import { afterAll, afterEach, beforeAll, expect } from 'vitest'
import { layoutMismatchCount, setLayoutCheckForTest } from './test/fakeFrame.ts'
import { registerStates, type EventId } from './test/hideMatrix.tsx'

// L-102（Q-539）：偽の枠は高さを覚える。覚えても答えが変わらないことを、CI でも毎回確かめる。
// 形のちがう 3 つの状態（S3＝本流で知らせが出ている・S10＝下の端のクランプで行を隠す・S13＝スレッドの列）の、
// DOM の変わり方がちがう出来事の列だけを、「問い合わせのたびに数え直して、覚えた高さと比べる」形でもう一度流す。
// 確かめの形は覚える前と同じだけ遅い（3 状態の全部の列だと 1 ファイルで約 4 分半かかり、CI の web の時間がこのファイルで決まってしまう）ので、列を絞る。
// 全部のマスでの確かめは、手元で FAKE_LAYOUT_CHECK=1 をつけて流す（2026-12-23 に全部流して、くいちがい 0）。
const EVENTS_CHECKED: EventId[] = [
  'E1', // ほかの人の新着（隠す行が増える）
  'E2', // 自分の新着（薄い行が出て消え、本物の行になる）
  'E11', // 枠が隠れる・出る
  'E13', // 古い分が上に足される
  'E14', // 下の端のクランプ（行を display:none にする）
  'E23', // 行の大きさが変わる（data-h）
  'E28', // ほかの会話へ移って戻る（枠が作り直される）
  'E34', // 枠の大きさが変わる
]

beforeAll(() => {
  setLayoutCheckForTest(true)
})
// アプリの側が誤りを受け止めて黙ってしまっても、くいちがいの数で落とす。
afterEach(() => {
  expect(layoutMismatchCount(), '偽の枠：覚えた高さと数え直した高さのくいちがい').toBe(0)
})
// 最後のテストの片づけ（画面を外す）の中で起きたくいちがいは、afterEach のあとに起きるので、ここで見る。
afterAll(() => {
  expect(layoutMismatchCount(), '偽の枠：最後のテストの片づけでのくいちがい').toBe(0)
  setLayoutCheckForTest(null)
})

registerStates(['S3', 'S10', 'S13'], EVENTS_CHECKED)
