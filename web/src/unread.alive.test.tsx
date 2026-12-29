import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { noteFieldFocused } from './lib/insertRange.ts'
import { useAliveRef } from './lib/useAliveRef.ts'
import { RealtimeContext, type RealtimeContextValue, type RealtimeListener } from './realtime/context.ts'
import { makeWorld } from './test/unreadWorld.tsx'
import { UnreadProvider } from './unread/UnreadProvider.tsx'

// 実行のテスト（Q-457・Q-459。画面設計書「機械の検査（rules.test.ts。…）」の最後の箇条）。静的な検査は reactAssumptions.test.ts。
//   ① 知らせを配っている最中に、「部品がまだあるか」の印（useAliveRef）が外れない
//   ② 親を何度描き直しても、未読の知らせの受け付けは 1 回（StrictMode の付け直しを除く）
// 根拠は設計書だけ。UnreadProvider の中身には合わせず、「付けたら受け付ける・外したらやめる」の数だけを見る。

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

type Bus = {
  subscribed: number
  unsubscribed: number
  subscribe: (listener: RealtimeListener) => () => void
  deliver: () => void
}

// 知らせを、受け取る側の順に、同じ手の中で配る（本物の RealtimeProvider が、1 つの知らせを全部の受け取り手へ配るのと同じ形）。
function makeBus(): Bus {
  const listeners: RealtimeListener[] = []
  const bus: Bus = {
    subscribed: 0,
    unsubscribed: 0,
    subscribe(listener) {
      bus.subscribed += 1
      listeners.push(listener)
      return () => {
        bus.unsubscribed += 1
        const at = listeners.indexOf(listener)
        if (at >= 0) {
          listeners.splice(at, 1)
        }
      }
    },
    // いまの受け取り手の写しを、前から順に呼ぶ（配っている最中に、受け取り手が減っても、この配達は最後まで回る）。
    deliver() {
      for (const listener of [...listeners]) {
        listener({ type: 'resync' })
      }
    },
  }
  return bus
}

// ======================================================================
// ① 知らせを配っている最中に、印が外れない
// ======================================================================

// 受け取り手が 2 つ。A は、配られたとき、親の状態を変えて B を外させる（本物でも、ある画面が知らせで移ると、別の画面が外れる）。
// B は、同じ配達の中で、自分の印を読む。印が外れるのは、配達が終わってから（画面が書きかわるとき）でなければならない。
function Listener({ name, bus, seen, onEvent }: { name: string; bus: Bus; seen: string[]; onEvent?: () => void }): ReactNode {
  const alive = useAliveRef()
  useEffect(
    () =>
      bus.subscribe(() => {
        onEvent?.()
        // 配達の中で見た印を残す（A が先に呼ばれ、そのあと B が、同じ配達の中で呼ばれる）。
        seen.push(`${name}:${String(alive.current)}`)
      }),
    [bus, name, onEvent, seen, alive],
  )
  return <span>{name}</span>
}

function Rig({ bus, seen, sync = false }: { bus: Bus; seen: string[]; sync?: boolean }) {
  const [showB, setShowB] = useState(true)
  const removeB = useCallback(() => {
    if (sync) {
      // その場で書きかえる（flushSync）。検査の検査にだけ使う。
      flushSync(() => setShowB(false))
    } else {
      setShowB(false)
    }
  }, [sync])
  return (
    <>
      <Listener name="A" bus={bus} seen={seen} onEvent={removeB} />
      {showB ? <Listener name="B" bus={bus} seen={seen} /> : null}
    </>
  )
}

describe('知らせを配っている最中に、「部品がまだあるか」の印（useAliveRef）が外れない（Q-457）', () => {
  it('act の外（本物と同じ、遅れて書きかわる）で配っても、B は配達の中では true のまま。書きかわったあとに外れる', async () => {
    const flag = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const bus = makeBus()
    const seen: string[] = []
    render(<Rig bus={bus} seen={seen} />)
    flag.IS_REACT_ACT_ENVIRONMENT = false
    try {
      bus.deliver()
    } finally {
      flag.IS_REACT_ACT_ENVIRONMENT = true
    }
    expect(seen, 'A も B も、配達の中では、印が true').toEqual(['A:true', 'B:true'])
    // 書きかわるのを待つ（時間では待たず、B が外れるまで見る）。
    await waitFor(() => expect(screen.queryByText('B'), '配達のあと、B は外れた').toBeNull())
  })

  it('act の中で配っても、同じ', () => {
    const bus = makeBus()
    const seen: string[] = []
    render(<Rig bus={bus} seen={seen} />)
    act(() => {
      bus.deliver()
    })
    expect(seen).toEqual(['A:true', 'B:true'])
    expect(screen.queryByText('B')).toBeNull()
  })

  it('React のボタンの押し（click の処理）の中で配っても、同じ', () => {
    const bus = makeBus()
    const seen: string[] = []
    render(
      <>
        <Rig bus={bus} seen={seen} />
        <button type="button" onClick={() => bus.deliver()}>
          配る
        </button>
      </>,
    )
    fireEvent.click(screen.getByRole('button', { name: '配る' }))
    expect(seen).toEqual(['A:true', 'B:true'])
    expect(screen.queryByText('B')).toBeNull()
  })

  // 入力欄に戻った時のしくみ（lib/insertRange.ts）は、flushSync を使ってよいファイルの 1 つ。配達の中でフォーカスが移っても、その場では描き直さない。
  it('配達の中で入力欄へフォーカスを移しても、同じ。欄に戻った合図は、配達のあとに届く', async () => {
    const flag = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const bus = makeBus()
    const seen: string[] = []
    function FieldRig() {
      const [showB, setShowB] = useState(true)
      const [entered, setEntered] = useState(false)
      const input = useRef<HTMLTextAreaElement>(null)
      const move = useCallback(() => {
        setShowB(false)
        input.current?.focus()
      }, [])
      return (
        <>
          <textarea ref={input} aria-label="欄" onFocus={(e) => noteFieldFocused(e.currentTarget, () => setEntered(true))} />
          {entered ? <span>戻った</span> : null}
          <Listener name="A" bus={bus} seen={seen} onEvent={move} />
          {showB ? <Listener name="B" bus={bus} seen={seen} /> : null}
        </>
      )
    }
    render(<FieldRig />)
    flag.IS_REACT_ACT_ENVIRONMENT = false
    try {
      bus.deliver()
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '欄' }))
      expect(seen).toEqual(['A:true', 'B:true'])
      expect(screen.queryByText('戻った')).toBeNull()
      await waitFor(() => expect(screen.getByText('戻った')).toBeInTheDocument())
      expect(screen.queryByText('B')).toBeNull()
    } finally {
      flag.IS_REACT_ACT_ENVIRONMENT = true
    }
  })

  it('画面を片づけたあとは、受け付けを全部やめている（片づけのあとの配達は、誰にも届かない）', () => {
    const bus = makeBus()
    const seen: string[] = []
    const view = render(<Rig bus={bus} seen={seen} />)
    view.unmount()
    expect(bus.subscribed).toBe(bus.unsubscribed)
    bus.deliver()
    expect(seen).toEqual([])
  })

  // 検査の検査：その場で書きかえる flushSync を配達の中で使うと、印は配達の途中で外れる。この道具が、それを見つけられること
  // （見つけられなければ、上の 3 つの「外れない」が何も確かめていないことになる）。flushSync を本番のコードで止める理由（Q-459）でもある。
  it('検査の検査：flushSync で配達の中で B を外すと、B は印が false のまま配達を受ける（道具が見つけられる）', () => {
    const bus = makeBus()
    const seen: string[] = []
    render(<Rig bus={bus} seen={seen} sync />)
    act(() => {
      bus.deliver()
    })
    expect(seen).toEqual(['A:true', 'B:false'])
  })
})

// ======================================================================
// ② 親を何度描き直しても、知らせの受け付けは 1 回
// ======================================================================

describe('親を何度描き直しても、未読の知らせの受け付けが 1 回（StrictMode の付け直しを除く）（Q-457）', () => {
  // 親（SignedInShell に当たるもの）が、状態の変化で何度も描き直される。知らせの入れ物（値）は、同じものを使い続ける。
  function Parent({ value, onBump }: { value: RealtimeContextValue; onBump: (bump: () => void) => void }) {
    const [, setCount] = useState(0)
    // 描き直しの引き金を、テストへ渡す（引数を描画の中で書きかえず、付けたあとに 1 回だけ渡す）。
    useEffect(() => {
      onBump(() => setCount((n) => n + 1))
    }, [onBump])
    return (
      <RealtimeContext.Provider value={value}>
        <UnreadProvider>
          <span>中身</span>
        </UnreadProvider>
      </RealtimeContext.Provider>
    )
  }

  function valueOf(bus: Bus): RealtimeContextValue {
    return { status: 'open', subscribe: (listener) => bus.subscribe(listener) }
  }

  it('20 回描き直しても、受け付けは 1 回（やめた回数を引いて 1 つ）', async () => {
    makeWorld()
    const bus = makeBus()
    const handle = { bump: () => {} }
    render(<Parent value={valueOf(bus)} onBump={(b) => { handle.bump = b }} />)
    await act(async () => {})
    for (let i = 0; i < 20; i += 1) {
      act(() => {
        handle.bump()
      })
    }
    expect(bus.subscribed - bus.unsubscribed, '今、受け付けているのは 1 つ').toBe(1)
    expect(bus.subscribed, '描き直しで、受け付けを付け直していない（1 回だけ受け付けた）').toBe(1)
  })

  it('StrictMode では、付ける・外す・付け直すで、受け付けは 2 回（最初のものはやめる）。描き直しでは増えない', async () => {
    makeWorld()
    const bus = makeBus()
    const handle = { bump: () => {} }
    render(
      <StrictMode>
        <Parent value={valueOf(bus)} onBump={(b) => { handle.bump = b }} />
      </StrictMode>,
    )
    await act(async () => {})
    for (let i = 0; i < 20; i += 1) {
      act(() => {
        handle.bump()
      })
    }
    expect(bus.subscribed - bus.unsubscribed, '今、受け付けているのは 1 つ').toBe(1)
    expect(bus.subscribed, 'StrictMode の付け直しの 2 回だけ').toBe(2)
  })

  it('窓の見張り（focus・visibilitychange）も、描き直しで増えない（付けた数 − 外した数 ＝ 1）', async () => {
    makeWorld()
    const bus = makeBus()
    const handle = { bump: () => {} }
    const adds: string[] = []
    const removes: string[] = []
    const addWindow = window.addEventListener.bind(window)
    const removeWindow = window.removeEventListener.bind(window)
    const addDocument = document.addEventListener.bind(document)
    const removeDocument = document.removeEventListener.bind(document)
    vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, ...rest: unknown[]) => {
      adds.push(`window:${type}`)
      return (addWindow as (...a: unknown[]) => void)(type, ...rest)
    }) as typeof window.addEventListener)
    vi.spyOn(window, 'removeEventListener').mockImplementation(((type: string, ...rest: unknown[]) => {
      removes.push(`window:${type}`)
      return (removeWindow as (...a: unknown[]) => void)(type, ...rest)
    }) as typeof window.removeEventListener)
    vi.spyOn(document, 'addEventListener').mockImplementation(((type: string, ...rest: unknown[]) => {
      adds.push(`document:${type}`)
      return (addDocument as (...a: unknown[]) => void)(type, ...rest)
    }) as typeof document.addEventListener)
    vi.spyOn(document, 'removeEventListener').mockImplementation(((type: string, ...rest: unknown[]) => {
      removes.push(`document:${type}`)
      return (removeDocument as (...a: unknown[]) => void)(type, ...rest)
    }) as typeof document.removeEventListener)
    render(<Parent value={valueOf(bus)} onBump={(b) => { handle.bump = b }} />)
    await act(async () => {})
    for (let i = 0; i < 20; i += 1) {
      act(() => {
        handle.bump()
      })
    }
    const live = (name: string) => adds.filter((a) => a === name).length - removes.filter((r) => r === name).length
    expect(live('window:focus'), '窓のフォーカスの見張りは 1 つ').toBe(1)
    expect(live('document:visibilitychange'), 'タブの見え方の見張りは 1 つ').toBe(1)
  })
})
