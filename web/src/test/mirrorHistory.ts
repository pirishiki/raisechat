import type { createMemoryRouter } from 'react-router'

type Router = ReturnType<typeof createMemoryRouter>

// テストのルーター（createMemoryRouter）は、ブラウザの履歴を使わない。「戻る」の部品（lib/stepBack.ts）が読む 2 つを、
// 本物のブラウザ（createBrowserRouter）と同じ形で用意する。作ってすぐ（画面を出す前に）呼ぶ。
//   ・window.history.state：ルーターが履歴の 1 件ごとに書く印（場所の札 key と、順番の番号 idx）
//   ・window.navigation：履歴の一覧と、1 件を名指しして移る traverseTo（名指しできない古いブラウザーのテストは、これを消して使う）
// 重なり（戻り終わる前の次の操作）は、ここではまねない（stepBack.matrix.test.tsx が、本物のルーターで見る）。
export function mirrorHistory(router: Router, firstIndex: number): void {
  let index = firstIndex
  // 順番の番号ごとの、場所の札（まだ着いていない 1 件は分からない）。
  const keys: (string | undefined)[] = []
  const note = (key: string) => {
    keys[index] = key
    window.history.replaceState(key === 'default' ? { idx: index } : { key, idx: index }, '')
  }
  note(router.state.location.key)

  // 「戻る」「進む」：止められる（useBlocker）あいだ、ブラウザはもう行き先の 1 件にいる。止められたら、元へ戻る。
  const real = router.navigate
  router.navigate = ((to: unknown, opts?: never) => {
    if (typeof to !== 'number') {
      return real(to as string, opts)
    }
    const before = { index, key: router.state.location.key }
    index = Math.max(0, index + to)
    const done = real(to)
    if (router.state.location.key === before.key) {
      index = before.index
    }
    return done
  }) as Router['navigate']

  router.subscribe((state) => {
    const { key } = state.location
    if (keys[index] === key) {
      // 前にいた 1 件へ戻った（進んだ）。本物のブラウザと同じく、印もその 1 件のものに替わる。
      note(key)
      return
    }
    if (state.historyAction === 'PUSH') {
      index += 1
      keys.length = index
    } else if (state.historyAction === 'POP' && keys.includes(key)) {
      // 止めた移動を、ルーターが自分で進めた（blocker.proceed）。
      index = keys.indexOf(key)
    }
    note(key)
  })

  const entry = (i: number) => ({ key: `entry-${i}`, index: i })
  Object.defineProperty(window, 'navigation', {
    configurable: true,
    value: {
      get currentEntry() {
        return entry(index)
      },
      entries: () => Array.from({ length: Math.max(index + 1, keys.length) }, (_, i) => entry(i)),
      traverseTo: (key: string) => {
        const done = Promise.resolve(router.navigate(Number(key.slice('entry-'.length)) - index))
        return { committed: done, finished: done }
      },
    },
  })
}

// 1 つの window で「ほかのタブ」をまねる時に使う。今のタブの履歴を覚え、呼ぶと、元に戻す（履歴は、本物ではタブごとに別）。
export function keepThisTab(): () => void {
  const state: unknown = window.history.state
  const { navigation } = window
  return () => {
    window.history.replaceState(state, '')
    Object.defineProperty(window, 'navigation', { configurable: true, value: navigation })
  }
}
