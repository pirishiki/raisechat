import { act } from '@testing-library/react'

// 偽の ResizeObserver（jsdom にはない）。観察する要素を覚えるだけで、自分では鳴らない。
// fireResize() で、観察されている要素へ「大きさが変わった」と知らせる（偽の枠で高さを変えたあとに呼ぶ）。
// 画面のテストが 1 つのファイルで入れて、afterEach で戻す（test/setup.ts には、列 2 との衝突を避けて手を入れない）。

type Callback = (entries: { target: Element }[], observer: FakeResizeObserver) => void

export class FakeResizeObserver {
  static all = new Set<FakeResizeObserver>()
  private readonly targets = new Set<Element>()
  private readonly callback: Callback
  constructor(callback: Callback) {
    this.callback = callback
    FakeResizeObserver.all.add(this)
  }
  observe(target: Element): void {
    this.targets.add(target)
  }
  unobserve(target: Element): void {
    this.targets.delete(target)
  }
  disconnect(): void {
    this.targets.clear()
    FakeResizeObserver.all.delete(this)
  }
  observed(): Element[] {
    return Array.from(this.targets)
  }
  // 観察している要素のうち、within の中にあるもの（なければ全部）を知らせる。
  fire(within?: Element): void {
    const hits = this.observed().filter((t) => within === undefined || within.contains(t) || t.contains(within))
    if (hits.length > 0) {
      this.callback(
        hits.map((target) => ({ target })),
        this,
      )
    }
  }
}

// 差しこんで、戻す関数を返す。
export function installFakeResizeObserver(): () => void {
  const g = globalThis as unknown as { ResizeObserver?: unknown }
  const saved = g.ResizeObserver
  g.ResizeObserver = FakeResizeObserver
  FakeResizeObserver.all.clear()
  return () => {
    if (saved === undefined) {
      Reflect.deleteProperty(g, 'ResizeObserver')
    } else {
      g.ResizeObserver = saved
    }
    FakeResizeObserver.all.clear()
  }
}

// 観察されている要素へ「大きさが変わった」と知らせる（React の更新も流す）。
export function fireResize(within?: Element): void {
  act(() => {
    for (const observer of Array.from(FakeResizeObserver.all)) {
      observer.fire(within)
    }
  })
}

// いま、この要素（またはその中の要素）を観察しているものがあるか。
export function isObserving(el: Element): boolean {
  return Array.from(FakeResizeObserver.all).some((o) => o.observed().some((t) => el.contains(t) || t.contains(el)))
}
