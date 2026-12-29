import { act } from '@testing-library/react'
import { vi } from 'vitest'

// ブラウザーの計測（PerformanceObserver の resource）の偽物。テストが、届いた量と大きさを自分で決めて流す（L-179 の場面の一覧）。
// jsdom には本物の画像の読みがないので、計測はすべてここから届く。
// 見張りはアプリに 1 つだけで、前のテストで作ったものが残ることがあるので、作られた見張りは全部ここに覚える。

type Callback = (list: unknown, observer: unknown) => void

export type Timing = { name: string; duration: number; description: string }

export type Entry = {
  name: string
  entryType: 'resource'
  initiatorType: string
  startTime: number
  responseEnd: number
  duration: number
  decodedBodySize: number
  encodedBodySize: number
  transferSize: number
  serverTiming: Timing[]
}

export const observers: FakeObserver[] = []

export class FakeObserver {
  static supportedEntryTypes = ['resource']
  private readonly callback: Callback
  observing = false
  constructor(callback: Callback) {
    this.callback = callback
    observers.push(this)
  }
  observe() {
    this.observing = true
  }
  disconnect() {
    this.observing = false
  }
  takeRecords() {
    return []
  }
  deliver(entries: Entry[]) {
    if (!this.observing) {
      return
    }
    this.callback(
      {
        getEntries: () => entries,
        getEntriesByType: (type: string) => (type === 'resource' ? entries : []),
        getEntriesByName: (name: string) => entries.filter((e) => e.name === name),
      },
      this,
    )
  }
}

export function installFakeObserver() {
  vi.stubGlobal('PerformanceObserver', FakeObserver)
}

export const SIZE = 1000

export function absolute(src: string): string {
  return new URL(src, document.baseURI).href
}

// size は見出しの大きさ（null は見出しなし）。got は届いた量（decodedBodySize）。
export function entry(src: string, o: { got: number; size?: number | null; start?: number; end: number; type?: string; before?: Timing[] }): Entry {
  const size = o.size === undefined ? SIZE : o.size
  const start = o.start ?? 0
  return {
    name: absolute(src),
    entryType: 'resource',
    initiatorType: o.type ?? 'img',
    startTime: start,
    responseEnd: o.end,
    duration: o.end - start,
    decodedBodySize: o.got,
    encodedBodySize: o.got,
    transferSize: o.got,
    serverTiming: [...(o.before ?? []), ...(size === null ? [] : [{ name: 'size', duration: size, description: '' }])],
  }
}

export function deliver(...entries: Entry[]) {
  act(() => {
    for (const o of [...observers]) {
      o.deliver(entries)
    }
  })
}
