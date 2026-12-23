import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installEnterRepeatGuard, removeEnterRepeatGuardForTest } from './enterRepeat.ts'

beforeEach(() => {
  installEnterRepeatGuard()
  document.body.innerHTML = '<button>b</button><a href="#x">a</a><input><textarea></textarea>'
})
afterEach(() => {
  removeEnterRepeatGuardForTest()
  document.body.innerHTML = ''
})

function press(selector: string, init: KeyboardEventInit) {
  const seen = vi.fn()
  const el = document.querySelector(selector)!
  el.addEventListener('keydown', seen)
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  el.dispatchEvent(e)
  el.removeEventListener('keydown', seen)
  return { stopped: e.defaultPrevented, seen: seen.mock.calls.length }
}

describe('押し続けの Enter は、ボタン・フォームを動かさない', () => {
  it.each(['button', 'a', 'input'])('%s：押し続けは届かない。最初の 1 回は届く', (tag) => {
    expect(press(tag, { key: 'Enter', repeat: true })).toEqual({ stopped: true, seen: 0 })
    expect(press(tag, { key: 'Enter' })).toEqual({ stopped: false, seen: 1 })
  })

  it('textarea で押し始めたら通す（改行を続けられる）。ほかのキーの押し続けも通す（矢印で動ける）', () => {
    press('textarea', { key: 'Enter' })
    expect(press('textarea', { key: 'Enter', repeat: true })).toEqual({ stopped: false, seen: 1 })
    expect(press('button', { key: 'ArrowDown', repeat: true })).toEqual({ stopped: false, seen: 1 })
  })

  it('ボタンで押し始めた Enter は、移った先の textarea にも届かない（空の行を入れない）', () => {
    press('button', { key: 'Enter' })
    expect(press('textarea', { key: 'Enter', repeat: true })).toEqual({ stopped: true, seen: 0 })
  })

  it('入口（main.tsx）で動かしている', () => {
    expect(readFileSync(resolve(process.cwd(), 'src/main.tsx'), 'utf8')).toMatch(/^installEnterRepeatGuard\(\)$/m)
  })
})
