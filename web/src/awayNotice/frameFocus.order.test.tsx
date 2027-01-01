import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ARM_MS } from '../lib/useArmed.ts'
import { realArmTime } from '../test/armTime.ts'
import { fakeRects, forgetFakes, pass, rectOf, startFrame } from '../test/noticeFrameWorld.tsx'
import { seeded } from '../test/seeded.ts'

// 知らせ・フォーカス・窓・時間を混ぜた順で起こす（L-203 の段 5 の I）。毎回守ること：
//   フォーカスが行き場をなくさない（I5）／打つ欄から取り上げない／アプリが移した先・枠が隠した物が、枠の下のままにならない（I8）／
//   出て 0.5 秒の知らせは指で閉じない・アプリが移した直後 0.5 秒はキーでも閉じない（I7・Q-1072）。

realArmTime()
beforeEach(() => {
  vi.useFakeTimers()
  fakeRects()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  forgetFakes()
})

const EVENTS = ['fail', 'fail', 'done', 'drop', 'tap', 'enter', 'enter', 'late', 'late', 'app', 'app', 'tab', 'field', 'dialog', 'time', 'time'] as const

// 決まりごとに、本当に見た回数（0 なら、混ぜたテストは何も確かめていない）。
const looked = { '0.5 秒の内の指': 0, '0.5 秒の内のキー': 0, '0.5 秒のあとのキー': 0, '打つ欄から取り上げない': 0, '窓の中のまま': 0, '枠の下のままにならない': 0, '「閉じる」へ移った': 0 }

async function play(seed: number) {
  const r = seeded(seed)
  const w = startFrame()
  w.appFocus(w.el('見える'))
  const log: string[] = []
  // 知らせごとの、見えた時刻。アプリが「閉じる」へ移した時刻。いまの先は、人が自分で選んだか。
  const seenAt = new Map<string, number>()
  let movedAt = -Infinity
  let byHuman = false
  let now = 0
  let dialog = false
  let count = 0
  for (let i = 0; i < 30; i++) {
    const what = r.pick(EVENTS)
    log.push(what)
    // 0.5 秒待ってから押す。
    if (what === 'late') {
      pass(ARM_MS)
      now += ARM_MS
    }
    const where = () => `種 ${seed}：${log.join(' → ')}`
    const before = document.activeElement
    const texts = w.texts() as string[]
    if (what === 'fail') {
      log[i] = `fail 文${++count}`
      w.fail(r.pick(['k1', 'k2', 'k3']), `文${count}。`)
    } else if (what === 'done') {
      act(() => w.store.done(w.store.begin(r.pick(['k1', 'k2', 'k3']), '', true)))
    } else if (what === 'drop') {
      act(() => w.store.drop(r.pick(['k1', 'k2', 'k3'])))
    } else if (what === 'tap' && !dialog && texts.length > 0) {
      const text = r.pick(texts)
      w.tap(text)
      if (now - (seenAt.get(text) ?? 0) < ARM_MS) looked['0.5 秒の内の指']++
      if (now - (seenAt.get(text) ?? 0) < ARM_MS) expect(w.texts(), where()).toContain(text)
    } else if ((what === 'enter' || what === 'late') && !dialog && before?.closest('.away-notice') != null) {
      const text = before.closest('.away-notice')?.querySelector('p')?.textContent ?? ''
      w.press(text)
      looked[now - movedAt < ARM_MS ? '0.5 秒の内のキー' : '0.5 秒のあとのキー']++
      if (now - movedAt < ARM_MS) expect(w.texts(), where()).toContain(text)
      else expect(w.texts(), where()).not.toContain(text)
    } else if (what === 'app' && !dialog) {
      w.appFocus(w.el(r.pick(['隠れる', '見える', '画面'])))
      // 枠の下の物へ移して、もといた「閉じる」へ戻された時も、そこから 0.5 秒を数え直す。
      if (document.activeElement?.closest('.away-notice') != null) movedAt = now
      // もうフォーカスのある物へ移しても、何も起きない（人が入った所のまま）。
      if (document.activeElement !== before) byHuman = false
    } else if (what === 'tab' && !dialog) {
      w.tabTo(w.el(r.pick(['隠れる', '見える'])))
      byHuman = true
    } else if (what === 'field' && !dialog) {
      w.tabTo(w.el('打つ欄'))
      byHuman = true
    } else if (what === 'dialog') {
      dialog = !dialog
      if (dialog) {
        w.appFocus(w.el('窓の中'))
        await w.setInert(true)
      } else {
        await w.setInert(false)
        w.appFocus(w.el(r.pick(['隠れる', '見える'])))
        byHuman = false
      }
    } else if (what === 'time') {
      const ms = r.pick([100, 300, ARM_MS])
      pass(ms)
      now += ms
    }
    const active = document.activeElement as HTMLElement
    const inFrame = active.closest('.away-notice') !== null
    if (!dialog) {
      for (const text of w.texts() as string[]) if (!seenAt.has(text)) seenAt.set(text, now)
    }
    if (inFrame && active !== before) {
      movedAt = now
      looked['「閉じる」へ移った']++
    }
    if (before?.matches('input') === true && !['app', 'tab', 'field', 'dialog'].includes(what)) looked['打つ欄から取り上げない']++
    if (dialog) looked['窓の中のまま']++
    expect(active, where()).not.toBe(document.body)
    if (before?.matches('input') === true && !['app', 'tab', 'field', 'dialog'].includes(what)) expect(active, where()).toBe(before)
    if (dialog) expect(active, where()).toBe(w.el('窓の中'))
    // 人が自分で枠の下へ入った時と、打つ欄のほかは、枠の下のままにならない。
    const frame = document.querySelector('.away-notices')
    if (!dialog && frame !== null && !inFrame && !byHuman && !active.matches('input')) {
      looked['枠の下のままにならない']++
      const [a, f] = [rectOf(active), rectOf(frame)]
      expect((a.top + a.bottom) / 2, where()).toBeGreaterThan(f.bottom)
    }
  }
  if (dialog) await w.setInert(false)
  cleanup()
}

describe('知らせとフォーカスを混ぜた順で起こす', () => {
  it.each([0, 1, 2, 3, 4])('種 %i00 から 40 通り', async (group) => {
    for (let seed = group * 100; seed < group * 100 + 40; seed++) await play(seed)
  }, 20_000)
  it('どの決まりも、本当に見ている', () => expect(Object.entries(looked).filter(([, n]) => n < 20)).toEqual([]))
})
