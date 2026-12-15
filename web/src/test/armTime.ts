import { beforeEach } from 'vitest'
import { ARM_MS, setArmMsForTest } from '../lib/useArmed.ts'

// 確かめを開いて 0.5 秒の待ち（U-05 ②・Q-316）を、本物の 0.5 秒に戻す（Q-331 ⑤）。
// テストの準備（setup.ts）は、ふだん 0 にしている（ほかのテストが「開いてすぐ押す」ため）。
// 0.5 秒を確かめる describe の中で呼ぶ：その describe のテストだけ、本物の 0.5 秒になる。
// （次のテストの前に setup.ts がまた 0 に戻すので、ほかのテストには持ちこさない。）
export function realArmTime(): void {
  beforeEach(() => {
    setArmMsForTest(ARM_MS)
  })
}
