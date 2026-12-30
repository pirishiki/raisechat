import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useAskAfterList } from './messages/useAskAfterList.ts'

// L-194 の場面の一覧（docs/matrix-message-gone.md）の表 8。「会話が見つからない」のあとの聞き直しの部品だけを、1 マス 1 本で動かす。
//
// W1：断られて、頼んだ一覧を待っている／W2：一覧を見て聞き直している／W3：聞き直しも断られ、次の一覧を待っている。
// list(n)：外側の一覧が n 回目に読めて、画面に出た。stales：一覧の読み直しを頼んだ数。asks：聞き直した数。

function world() {
  const w = { stales: 0, asks: 0 }
  const staleRef = { current: () => void (w.stales += 1) }
  const askRef = { current: () => void (w.asks += 1) }
  const hook = renderHook(({ listStamp }: { listStamp: number }) => useAskAfterList(listStamp, staleRef, askRef), {
    initialProps: { listStamp: 1 },
  })
  return {
    w,
    refused: () => act(() => hook.result.current.refused()),
    settle: () => act(() => hook.result.current.settle()),
    list: (n: number) => hook.rerender({ listStamp: n }),
    gone: () => hook.unmount(),
  }
}
type W = ReturnType<typeof world>

const at = {
  W1: () => {
    const x = world()
    x.refused()
    return x
  },
  W2: () => {
    const x = at.W1()
    x.list(2)
    return x
  },
  W3: () => {
    const x = at.W2()
    x.refused()
    return x
  },
}
const seen = (x: W) => ({ stales: x.w.stales, asks: x.w.asks })

describe('表 8 聞き直しの部品', () => {
  it('始まり：どの状態も、一覧の読み直しは 1 回だけ頼んでいる', () => {
    expect(seen(at.W1())).toEqual({ stales: 1, asks: 0 })
    expect(seen(at.W2())).toEqual({ stales: 1, asks: 1 })
    expect(seen(at.W3())).toEqual({ stales: 1, asks: 1 })
  })

  it('断られる前に読めていた一覧が、断られたあとに出た：1 回聞く。それも断られても、頼んだ一覧でもう 1 回聞くので戻れる /W1/F1', () => {
    const x = at.W1()
    x.list(2)
    x.refused()
    expect(seen(x)).toEqual({ stales: 1, asks: 1 })
    x.list(3)
    expect(seen(x)).toEqual({ stales: 1, asks: 2 })
  })
  it.each([
    ['W1', 1, 0],
    ['W2', 2, 1],
    ['W3', 2, 1],
  ] as const)('同じ一覧で、もう 1 回描き直した：聞かない /%s/F1', (s, stamp, asks) => {
    const x = at[s]()
    x.list(stamp)
    expect(seen(x)).toEqual({ stales: 1, asks })
  })

  it('頼んだ一覧が、会話を載せている：1 回聞く /W1/F2', () => {
    const x = at.W1()
    x.list(2)
    expect(seen(x)).toEqual({ stales: 1, asks: 1 })
  })
  it('聞いている間に、新しい一覧が出た：重ねて聞かない。その答えが「見つからない」なら、すぐもう 1 回聞く /W2/F2', () => {
    const x = at.W2()
    x.list(3)
    expect(x.w.asks).toBe(1)
    x.refused()
    expect(seen(x)).toEqual({ stales: 1, asks: 2 })
    // 新しい一覧が出なければ、そこで止まる。
    x.refused()
    expect(seen(x)).toEqual({ stales: 1, asks: 2 })
  })
  it('次の一覧も、会話を載せている：また 1 回聞く /W3/F2', () => {
    const x = at.W3()
    x.list(3)
    expect(seen(x)).toEqual({ stales: 1, asks: 2 })
  })

  it.each(['W1', 'W2', 'W3'] as const)('一覧から会話が消えた：部品ごと消え、遅れて断りが来ても、聞かず・頼まない /%s/F3', (s) => {
    const x = at[s]()
    const before = x.w.asks
    x.gone()
    x.refused()
    expect(x.w.stales).toBe(1)
    expect(x.w.asks).toBe(before)
  })

  it.each([
    ['W1', 0],
    ['W2', 1],
    ['W3', 1],
  ] as const)('一覧が読めない：待ち、次に読めた一覧で聞く /%s/F4', (s, asks) => {
    const x = at[s]()
    expect(x.w.asks).toBe(asks) // 読めなければ、一覧の番号は変わらない
    if (s === 'W2') {
      x.refused()
    }
    x.list(5)
    expect(seen(x)).toEqual({ stales: 1, asks: asks + 1 })
  })

  it.each(['W1', 'W2', 'W3'] as const)('聞いた答えは「読めた」：終わり。次に断られたら、また一覧を頼む /%s/F5', (s) => {
    const x = at[s]()
    x.settle()
    const asks = x.w.asks
    x.list(9)
    expect(x.w.asks).toBe(asks)
    x.refused()
    expect(x.w.stales).toBe(2)
  })

  it('待っている間に、もう 1 つの読みも断られた：一覧を頼み直さない /W1/F6', () => {
    const x = at.W1()
    x.refused()
    expect(seen(x)).toEqual({ stales: 1, asks: 0 })
    x.list(2)
    expect(x.w.asks).toBe(1)
  })
  it('聞き直しも断られた：一覧を頼まず、次の一覧まで聞かない /W2/F6', () => {
    const x = at.W2()
    x.refused()
    expect(seen(x)).toEqual({ stales: 1, asks: 1 })
  })
  it('次の一覧を待っている間に、もう 1 つの読みも断られた：何もしない /W3/F6', () => {
    const x = at.W3()
    x.refused()
    expect(seen(x)).toEqual({ stales: 1, asks: 1 })
    x.list(3)
    expect(x.w.asks).toBe(2)
  })

  it.each([
    ['W1', 0],
    ['W2', 1],
    ['W3', 1],
  ] as const)('聞いた答えは「届かない」：待ちは変えない。そのあと断られても、一覧は頼み直さず、次の一覧で 1 回聞く /%s/F7', (s, asks) => {
    const x = at[s]()
    expect(seen(x)).toEqual({ stales: 1, asks }) // 届かなかった読みは、この部品に何も知らせない（知らせる列は、下の pane の W2/F7）
    x.refused() // 間を空けた聞き直しが、断られた
    expect(seen(x)).toEqual({ stales: 1, asks })
    x.list(3)
    expect(seen(x)).toEqual({ stales: 1, asks: asks + 1 })
  })

  it.each([
    ['W1', 1],
    ['W2', 1],
    ['W3', 2],
  ] as const)('つなぎ直しで、外側が一覧を読んだ：待っていれば 1 回聞く /%s/F8', (s, asks) => {
    const x = at[s]()
    x.list(3)
    expect(seen(x)).toEqual({ stales: 1, asks })
  })

  it.each(['W1', 'W2', 'W3'] as const)('列が別の理由で読み始めた：前の待ちは終わり、次の一覧では聞かない。次に断られたら、また一覧を頼む /%s/F9', (s) => {
    const x = at[s]()
    x.settle()
    const asks = x.w.asks
    x.list(9)
    expect(x.w.asks).toBe(asks)
    x.refused()
    expect(seen(x)).toEqual({ stales: 2, asks })
    x.list(10)
    expect(x.w.asks).toBe(asks + 1)
  })
})
