import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// index.css の、メッセージの行の操作の箱（.msg-actions）と、「…」のメニューを開いている行の色（画面設計書 4.10）。
const plain = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const rules = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
  body: m[2],
}))

describe('操作の箱：見えないときは押しを受けない（スレッドの列では 1 つ上の行に重なる）', () => {
  const box = rules.filter((r) => r.selectors.some((s) => s.endsWith('.msg-actions')))

  it('もとの決まりは、見えず・押しを受けない', () => {
    const base = box.filter((r) => r.selectors.includes('.msg-actions') && /opacity:\s*0/.test(r.body))
    expect(base).toHaveLength(1)
    expect(base[0].body).toMatch(/pointer-events:\s*none/)
  })

  it('見せる決まりは、どれも押せるようにもする。見せない決まりは、押せるようにしない', () => {
    expect(box.filter((r) => /opacity:\s*1/.test(r.body)).length).toBeGreaterThanOrEqual(2)
    expect(box.filter((r) => /opacity:\s*1/.test(r.body) !== /pointer-events:\s*auto/.test(r.body)).map((r) => r.selectors)).toEqual([])
  })
})

describe('「…」のメニューを開いている行の色', () => {
  // ふつうの行の色が勝つと、自分宛ての色・検索で移った先の色が消える（F-18・F-19）。
  const open = ':has(.row-dots[data-popup-open])'
  const bodyOf = (selector: string) => rules.filter((r) => r.selectors.includes(selector)).map((r) => r.body.trim().replace(/\s+/g, ' '))

  it('スレッドの列の親も、ふつうの行と同じ色', () => {
    expect(bodyOf('.msg-thread-parent' + open)).toEqual(bodyOf('.msg' + open))
    expect(bodyOf('.msg' + open)).toHaveLength(1)
  })

  it.each([
    ['自分宛ての行は、キーで入った時と同じ濃いオレンジ', '.msg-mention-me', '.msg-mention-me:focus-visible'],
    ['検索で移った先の行は、移った先の色のまま', '.msg.msg-jump', '.msg.msg-jump'],
  ])('%s', (_, row, same) => {
    expect(bodyOf(row + open)).toHaveLength(1)
    expect(bodyOf(row + open)).toEqual(bodyOf(same))
  })

  it('自分宛ての決まりは、同じ強さのふつうの行の決まりより、あとに書く', () => {
    const at = (selector: string) => rules.findIndex((r) => r.selectors.includes(selector))
    expect(at('.msg' + open)).toBeGreaterThanOrEqual(0)
    expect(at('.msg-mention-me' + open)).toBeGreaterThan(at('.msg' + open))
  })
})
