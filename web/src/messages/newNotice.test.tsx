import { act, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ARM_MS } from '../lib/useArmed.ts'
import { realArmTime } from '../test/armTime.ts'
import { ActionLabel, type ActionKind } from './ActionLabel.tsx'
import { NewNotice } from './NewNotice.tsx'

// 知らせの丸（L-109）の「出て 0.5 秒 → ふつう → 押して 0.5 秒」と、操作のボタンの絵と名前（L-110）。
// 場面の一覧は docs/matrix-notice-place.md。名前の終わりの「/B1」などは、その表のマス。置き場所と重なりは、本物のブラウザーで確かめた（同じ文書の段 4）。

const NAME = '新しいメッセージ ↓'
const dot = () => screen.queryByRole('button', { name: NAME })
const pressedDot = () => document.querySelector('.msg-new-pressed')
const isFresh = () => dot()?.classList.contains('msg-new-fresh')
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms))

function setup() {
  const onPress = vi.fn()
  const onWheel = vi.fn()
  const ui = (shown: boolean, fits = true) => <NewNotice shown={shown} fits={fits} stopped={false} buttonRef={() => {}} onPress={onPress} onWheel={onWheel} />
  const { rerender } = render(ui(false))
  return { onPress, onWheel, show: (shown: boolean, fits = true) => rerender(ui(shown, fits)) }
}

describe('知らせの丸の 0.5 秒（R7・R10）', () => {
  realArmTime()
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('出て 0.5 秒未満は薄い丸。0.5 秒ちょうどで、ふつうの丸になる /B1/B2', () => {
    const { show } = setup()
    show(true)
    pass(ARM_MS - 1)
    expect(isFresh()).toBe(true)
    pass(1)
    expect(isFresh()).toBe(false)
  })

  it('新着が重なっても（出したまま描き直しても）、数え直さない', () => {
    const { show } = setup()
    show(true)
    pass(300)
    show(true)
    pass(200)
    expect(isFresh()).toBe(false)
  })

  it('消えて出直したら、はじめから数え直す', () => {
    const { show } = setup()
    show(true)
    pass(ARM_MS)
    show(false)
    show(true)
    expect(isFresh()).toBe(true)
  })

  it('薄い間も、キー（ボタンの click）は効く', () => {
    const { show, onPress } = setup()
    show(true)
    fireEvent.click(dot() as HTMLElement)
    expect(onPress).toHaveBeenCalledTimes(1)
  })

  it('押して 0.5 秒未満は薄い丸が残り、押しても何もしない。0.5 秒ちょうどで消える /B5/B6', () => {
    const { show, onPress } = setup()
    show(true)
    pass(ARM_MS)
    fireEvent.click(dot() as HTMLElement)
    show(false)
    expect(dot()).toBeNull()
    fireEvent.click(pressedDot() as Element)
    pass(ARM_MS - 1)
    expect(pressedDot()).not.toBeNull()
    fireEvent.click(pressedDot() as Element)
    expect(onPress).toHaveBeenCalledTimes(1)
    pass(1)
    expect(pressedDot()).toBeNull()
  })

  it('押して 0.5 秒の間に、また知らせが要るときは、終わってから薄い所から始める', () => {
    const { show } = setup()
    show(true)
    pass(ARM_MS)
    fireEvent.click(dot() as HTMLElement)
    show(false)
    pass(200)
    show(true)
    expect(dot()).toBeNull()
    pass(300)
    expect(pressedDot()).toBeNull()
    expect(isFresh()).toBe(true)
    pass(ARM_MS)
    expect(isFresh()).toBe(false)
  })

  it('押して 0.5 秒の間に枠が低くなったら、薄い丸も外す。0.5 秒は数え続ける /E14/N4', () => {
    const { show } = setup()
    show(true)
    fireEvent.click(dot() as HTMLElement)
    show(false, false)
    expect(pressedDot()).toBeNull()
    pass(499)
    show(false, true)
    expect(pressedDot()).not.toBeNull()
    pass(1)
    expect(pressedDot()).toBeNull()
  })

  it('押したあとの薄い丸は、読み上げにも Tab の順番にも入らず、押してもフォーカスを外さない', () => {
    const { show } = setup()
    show(true)
    fireEvent.click(dot() as HTMLElement)
    const el = pressedDot() as HTMLElement
    expect(el.tagName).toBe('SPAN')
    expect(el).toHaveAttribute('aria-hidden', 'true')
    expect(fireEvent.mouseDown(el)).toBe(false)
  })

  it('順番を混ぜても、決まりどおりの丸が 1 つだけ出て、押した数だけ一番下へ行く', () => {
    // 種を決めた乱数（毎回同じ順番になる）。
    let seed = 20261224
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const { show, onPress } = setup()
    // 決まりから作った、あるべき姿。
    let wanted = false
    let phase: 'none' | 'fresh' | 'ready' | 'pressed' = 'none'
    let left = 0
    let presses = 0
    const steps: string[] = []
    for (let i = 0; i < 600; i++) {
      const r = rand()
      if (r < 0.25) {
        wanted = !wanted
        steps.push(wanted ? '要る' : '要らない')
        show(wanted)
        if (phase !== 'pressed') {
          phase = wanted ? 'fresh' : 'none'
          left = ARM_MS
        }
      } else if (r < 0.5) {
        steps.push('押す')
        // 薄い丸（出て 0.5 秒）への押しは、CSS で下の物へ届くので、丸には来ない。
        if (phase === 'ready') {
          fireEvent.click(dot() as HTMLElement)
          presses += 1
          phase = 'pressed'
          left = ARM_MS
        } else if (phase === 'pressed') {
          fireEvent.click(pressedDot() as Element)
        }
      } else {
        const ms = [1, 100, 250, 499, 500][Math.floor(rand() * 5)]
        steps.push(`${ms}ms`)
        // 段が変わる時をまたぐときは、そこで 1 度区切って進める（次の丸は「その時から」数え始める。
        // act の中で一気に進めると、描き直しが最後まで待たされ、本物のブラウザーとちがう順番になる）。
        let rest = ms
        while (rest > 0 && (phase === 'fresh' || phase === 'pressed')) {
          if (rest < left) {
            left -= rest
            break
          }
          pass(left)
          rest -= left
          if (phase === 'fresh') {
            phase = 'ready'
          } else {
            phase = wanted ? 'fresh' : 'none'
          }
          left = ARM_MS
        }
        pass(rest)
      }
      const seen = pressedDot() !== null ? 'pressed' : dot() === null ? 'none' : isFresh() ? 'fresh' : 'ready'
      const why = `${i} 手目：${steps.slice(-8).join(' → ')}`
      expect(seen, why).toBe(phase)
      expect(document.querySelectorAll('.msg-new-notice').length, why).toBe(phase === 'none' ? 0 : 1)
      expect(onPress, why).toHaveBeenCalledTimes(presses)
      expect(screen.getByRole('status').textContent, why).toBe(wanted ? '新しいメッセージがあります。' : '')
    }
    expect(presses).toBeGreaterThan(20)
  })
})

describe('ホイールと読み上げの名前', () => {
  realArmTime()

  it('丸の読み上げの名前は言葉のまま。ホイールは、丸でも、押したあとの薄い丸でも、枠へ渡す /B7', () => {
    const { show, onWheel } = setup()
    show(true)
    fireEvent.wheel(dot() as HTMLElement, { deltaY: 10 })
    expect(onWheel).toHaveBeenCalledTimes(1)
    fireEvent.click(dot() as HTMLElement)
    fireEvent.wheel(pressedDot() as Element, { deltaY: 10 })
    expect(onWheel).toHaveBeenCalledTimes(2)
  })
})

describe('操作のボタンの絵と名前（L-110）', () => {
  it.each<[ActionKind, string]>([
    ['react', 'リアクションを付ける'],
    ['thread', 'スレッドで返信'],
    ['copy', '本文をコピー'],
    ['edit', '編集'],
    ['delete', '削除'],
  ])('%s：絵は読み上げに入らず、読み上げの名前は「%s」', (kind, name) => {
    render(
      <button type="button">
        <ActionLabel kind={kind}>{name}</ActionLabel>
      </button>,
    )
    const btn = screen.getByRole('button', { name })
    expect(btn.querySelector('svg.act-icon')).toHaveAttribute('aria-hidden', 'true')
  })
})

describe('index.css：丸の列（右の端の 52px）を空ける決まり', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')), body: m[2] }))
  const bodies = (selector: string) => rules.filter((r) => r.selectors.includes(selector)).map((r) => r.body)

  it('重ねて出す箱は右から 52px。場所を取って出す箱（スマホの幅・長押し）は、右の余白が 52px', () => {
    expect(bodies('.msg-actions').some((b) => /right:\s*52px/.test(b))).toBe(true)
    const flows = bodies('.msg-actions').filter((b) => /position:\s*static/.test(b))
    expect(flows).toHaveLength(1)
    expect(flows[0]).toMatch(/padding:\s*0 52px 0 0/)
    // 右・余白を決めるのは、この決まりだけ（あとで書き直していない）。
    const sets = rules.filter((r) => r.selectors.some((s) => s.endsWith('.msg-actions')) && /(^|[\s;])(right|inset|padding|padding-right):/.test(r.body))
    expect(sets.filter((r) => !/52px/.test(r.body)).map((r) => r.selectors)).toEqual([])
    expect(bodies('.msg-active .msg-actions').some((b) => /padding:\s*0 52px 0 0/.test(b))).toBe(true)
  })

  it.each(['.msg-edit', '.reactions-box', '.msg-older', '.msg-newer', '.ws-messages .msg-failed'])('%s は、右を空ける', (selector) => {
    expect(bodies(selector).some((b) => /margin-right:\s*clamp\(0px, 100% - 190px, 52px\)/.test(b))).toBe(true)
  })

  it('空けた右の余白を、あとの決まりが消していない（margin をまとめて書き直さない）', () => {
    const at = (needle: string) => css.indexOf(needle)
    for (const s of ['.msg-edit', '.reactions-box', '.msg-older', '.msg-newer', '.msg-failed']) {
      const later = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => (m.index ?? 0) > at('margin-right: clamp(') && m[1].split(',').some((x) => x.trim().endsWith(s)))
      expect(later.filter((m) => /(^|[\s;])margin(-right|-inline)?:/.test(m[2])).map((m) => m[0].trim())).toEqual([])
    }
  })

  it('出て 0.5 秒と、枠を押している間は、丸が押しを取らない', () => {
    expect(bodies('.msg-new-fresh').some((b) => /pointer-events:\s*none/.test(b))).toBe(true)
    expect(bodies('.ws-messages:active + .msg-new-wrap .msg-new-notice').some((b) => /pointer-events:\s*none/.test(b))).toBe(true)
  })

  it('丸は 44×44px で、右から 20px・下から 8px（R1）', () => {
    const base = bodies('.msg-new-notice').join()
    for (const want of [/width:\s*44px/, /height:\s*44px/, /right:\s*20px/, /bottom:\s*8px/, /border-radius:\s*50%/]) {
      expect(base).toMatch(want)
    }
  })

  it('絵と名前（L-110）：ふだんは名前だけ。重ねて出す箱では絵だけで、名前はキーボード・マウスの時に出し、マウスを先にする', () => {
    expect(bodies('.act-icon')).toEqual([expect.stringMatching(/display:\s*none/)])
    const box = '.msg:not(.msg-active)'
    expect(bodies(`${box} .act-icon`)).toEqual([expect.stringMatching(/display:\s*block/)])
    expect(bodies(`${box} .act-name`)).toEqual([expect.stringMatching(/opacity:\s*0;\s*pointer-events:\s*none/)])
    const touch = ":root:not([data-input='touch'])"
    expect(bodies(`${box} .msg-actions button:focus-visible .act-name`)).toEqual([expect.stringMatching(/opacity:\s*1/)])
    expect(bodies(`${touch} ${box} .msg-actions button:hover .act-name`)).toEqual([expect.stringMatching(/opacity:\s*1/)])
    expect(bodies(`${touch}:has(.msg-actions button:hover) ${box} .msg-actions button:focus-visible:not(:hover) .act-name`)).toEqual([expect.stringMatching(/opacity:\s*0/)])
  })

  it('文を書く枠は、包みの幅まで縮む（L-111）', () => {
    expect(bodies('.grow-wrap > textarea').some((b) => /min-width:\s*0/.test(b))).toBe(true)
  })
})
