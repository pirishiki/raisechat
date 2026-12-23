import { act } from '@testing-library/react'
import { vi } from 'vitest'

// 「ずらす待ちの間に何かをする」を確かめるための、手でしか進まない時計。
// 本物の時計で 100〜200ms の待ちを置くと、混んだ PC では、操作している間に待ちが切れてしまう。
//
// 偽物にするのは setTimeout / clearTimeout だけ。画面を開き終えてから holdClock() を呼ぶ。
// 呼んだあとは、findBy・waitFor・user-event は使わない（中で setTimeout を待つので、止まったままになる）。
// 代わりに until・pass と、fireEvent・act を使う。元に戻すのは、各ファイルの afterEach の vi.useRealTimers()。
export function holdClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
}

// 時計を ms だけ進める。
export async function pass(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// 時計は進めずに、たまっている処理（返事の受け取り・画面の描き直し・0ms の待ち）を 1 周流す。
async function turn(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.close()
        resolve()
      }
      channel.port2.postMessage(null)
    })
  })
}

export async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await turn()
  }
}

// check が通るまで、時計を進めずに待つ（回数で打ち切る。本物の時間には左右されない）。
export async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    try {
      check()
      return
    } catch {
      await turn()
    }
  }
  check()
}
