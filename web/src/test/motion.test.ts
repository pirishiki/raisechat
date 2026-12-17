// CSS のファイルを、文字のまま読む（contrast.test.ts と同じ理由：テストの道具は CSS を読み込みの対象から外す）。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 「読み込み中の薄い仮の行」（L-24・Q-402）の、CSS の決まりを、CSS のファイルを読んで確かめるテスト。
// 根拠は、画面設計書「2. 見た目の決まり」の「動き（Q-402）」と「読み込み中の薄い仮の行」の 2 行だけ。
//   (a) CSS の動き（animation・transition）は、どれも、「動きを減らす」の決まり
//       （@media (prefers-reduced-motion: reduce)）の中で止めている。これから動きを足して止め忘れたら、このテストが落ちる。
//   (b) Windows のハイコントラスト（@media (forced-colors: active)）では、仮の行の棒を枠線（border か outline）で描く。
// jsdom は CSS の効き目（動いているか・色）を測れない。だから、文字として読む。

// ---- CSS の読み方（決まりを 1 つずつに分ける、小さな読み取り器） ----

type CssRule = {
  // 選び方（セレクター）。カンマで分けて、空白をそろえたもの。
  selectors: string[]
  // 宣言（プロパティ → 値）。値の !important は外す。
  decls: Map<string, string>
  // この決まりを包んでいる @ のもの（@media など）。外側から順に。
  context: string[]
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim()

// 丸かっこの外にある区切り（, や ;）で分ける（:is(a, b) や url(data:…;base64,…) の中では分けない）。
function splitOutsideParens(text: string, sep: string): string[] {
  const parts: string[] = []
  let depth = 0
  let buf = ''
  for (const ch of text) {
    if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth--
    }
    if (ch === sep && depth === 0) {
      parts.push(buf)
      buf = ''
    } else {
      buf += ch
    }
  }
  parts.push(buf)
  return parts
}

// 宣言（プロパティ: 値;）だけが並ぶ中身を読む。入れ子の決まり（{ を含むもの）は、読めないので、わざと落とす。
function parseDecls(body: string): Map<string, string> {
  if (body.includes('{')) {
    throw new Error('CSS の入れ子の決まりは、このテストの読み取り器が未対応。読み取り器を直すか、入れ子をやめる')
  }
  const decls = new Map<string, string>()
  for (const piece of splitOutsideParens(body, ';')) {
    const at = piece.indexOf(':')
    if (at < 0) {
      continue
    }
    const prop = piece.slice(0, at).trim().toLowerCase()
    const value = norm(piece.slice(at + 1).replace(/!important/i, ''))
    if (prop !== '') {
      decls.set(prop, value)
    }
  }
  return decls
}

// { の位置から、対応する } の位置を探す。
function matchingBrace(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') {
      depth++
    } else if (text[i] === '}') {
      depth--
      if (depth === 0) {
        return i
      }
    }
  }
  throw new Error('CSS の { に対応する } がない')
}

export function parseCss(source: string): CssRule[] {
  const rules: CssRule[] = []
  const walk = (text: string, context: string[]): void => {
    let buf = ''
    let paren = 0
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === '(') {
        paren++
      } else if (ch === ')') {
        paren--
      }
      if (ch === ';' && paren === 0) {
        // 「@import …;」のような、中身のない @ の文。
        buf = ''
        continue
      }
      if (ch === '{' && paren === 0) {
        const end = matchingBrace(text, i)
        const prelude = norm(buf)
        const inner = text.slice(i + 1, end)
        if (prelude.startsWith('@')) {
          // @keyframes・@font-face の中身は、「決まり」ではない（動きを使う側ではない）ので読まない。
          if (!/^@(-\w+-)?(keyframes|font-face)\b/.test(prelude)) {
            walk(inner, [...context, prelude])
          }
        } else {
          rules.push({
            selectors: splitOutsideParens(prelude, ',').map(norm),
            decls: parseDecls(inner),
            context,
          })
        }
        buf = ''
        i = end
        continue
      }
      buf += ch
    }
  }
  walk(source.replace(/\/\*[\s\S]*?\*\//g, ''), [])
  return rules
}

// ---- 動きの決まりと、止める決まり ----

const REDUCE = /prefers-reduced-motion\s*:\s*reduce/
const FORCED = /forced-colors\s*:\s*active/

type Kind = 'animation' | 'transition'

const inReduce = (r: CssRule): boolean => r.context.some((c) => REDUCE.test(c))

// その決まりが、kind の動きを「使っている」か（none でない）。
function usesMotion(r: CssRule, kind: Kind): boolean {
  const names = kind === 'animation' ? ['animation', 'animation-name'] : ['transition', 'transition-property']
  return names.some((n) => {
    const v = r.decls.get(n)
    return v !== undefined && !/^none\b/.test(v)
  })
}

// その決まりが、kind の動きを「止めている」か（animation: none / transition: none。個別の -name・-property の none もよい）。
function stopsMotion(r: CssRule, kind: Kind): boolean {
  const names = kind === 'animation' ? ['animation', 'animation-name'] : ['transition', 'transition-property']
  return names.some((n) => /^none\b/.test(r.decls.get(n) ?? ''))
}

// 止める側の選び方 stop が、動く側の選び方 motion をおおうか。同じ選び方、または「*」系（* は ::before / ::after をおおわない）。
function covers(stop: string, motion: string): boolean {
  if (stop === motion) {
    return true
  }
  const hasPseudoElement = /::(before|after)\b|:(before|after)\b/.test(motion)
  if (stop === '*') {
    return !hasPseudoElement
  }
  if (stop === '*::before' || stop === '*:before') {
    return /::?before\b/.test(motion)
  }
  if (stop === '*::after' || stop === '*:after') {
    return /::?after\b/.test(motion)
  }
  return false
}

// 「動きを減らす」で止めていない動きを、全部、文にして返す（なければ空）。
export function unstoppedMotions(rules: CssRule[]): string[] {
  const stoppers = rules.filter(inReduce)
  const problems: string[] = []
  for (const rule of rules.filter((r) => !inReduce(r))) {
    for (const kind of ['animation', 'transition'] as const) {
      if (!usesMotion(rule, kind)) {
        continue
      }
      for (const selector of rule.selectors) {
        const stopped = stoppers.some((s) => stopsMotion(s, kind) && s.selectors.some((sel) => covers(sel, selector)))
        if (!stopped) {
          problems.push(`${kind}：「${selector}」を、@media (prefers-reduced-motion: reduce) の中で ${kind}: none にしていない`)
        }
      }
    }
  }
  return problems
}

// ハイコントラストの中で、仮の行（data-skeleton）の棒を枠線で描く決まりがあるか。
export function skeletonForcedColorsBorders(rules: CssRule[]): CssRule[] {
  return rules.filter((r) => {
    if (!r.context.some((c) => FORCED.test(c))) {
      return false
    }
    if (!r.selectors.some((s) => s.includes('data-skeleton'))) {
      return false
    }
    return [...r.decls].some(([prop, value]) => /^(border|outline)(-|$)/.test(prop) && !/^(none|0|0px)\b/.test(value) && !/^(none|0|0px)$/.test(value))
  })
}

const rules = parseCss(readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8'))

describe('読み取り器の確かめ（これが壊れると、下の 2 つが空振りになる）', () => {
  it('index.css から、決まりを 50 個以上読めている（0 個のまま「止めていない動きなし」にならない）', () => {
    expect(rules.length).toBeGreaterThan(50)
    expect(rules.some((r) => r.selectors.includes(':root'))).toBe(true)
  })

  it('動きを足して止め忘れたら、見つかる（animation）', () => {
    const css = `.bar { animation: shimmer 1.4s infinite; } @keyframes shimmer { from { opacity: .5 } to { opacity: 1 } }`
    expect(unstoppedMotions(parseCss(css))).toHaveLength(1)
  })

  it('動きを足して止め忘れたら、見つかる（transition）', () => {
    expect(unstoppedMotions(parseCss(`.a { transition: opacity .2s; }`))).toHaveLength(1)
  })

  it('動きを減らす決まりの中で止めていれば、見つからない（animation・transition の両方）', () => {
    const css = `.bar { animation: shimmer 1s infinite; transition: color .2s }
      @media (prefers-reduced-motion: reduce) { .bar { animation: none; transition: none } }`
    expect(unstoppedMotions(parseCss(css))).toEqual([])
  })

  it('止めたのが animation だけで transition を止め忘れたら、見つかる', () => {
    const css = `.bar { animation: shimmer 1s infinite; transition: color .2s }
      @media (prefers-reduced-motion: reduce) { .bar { animation: none } }`
    const problems = unstoppedMotions(parseCss(css))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('transition')
  })

  it('別の選び方で止めても、止めたことにならない（.other だけ止めて .bar は止め忘れ）', () => {
    const css = `.bar { animation: a 1s } .other { animation: a 1s }
      @media (prefers-reduced-motion: reduce) { .other { animation: none } }`
    const problems = unstoppedMotions(parseCss(css))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('.bar')
  })

  it('@media (prefers-reduced-motion: reduce) の外の none では、止めたことにならない（no-preference や幅の @media の中も同じ）', () => {
    const css = `.bar { animation: a 1s }
      @media (max-width: 767px) { .bar { animation: none } }
      @media (prefers-reduced-motion: no-preference) { .bar { animation: none } }`
    expect(unstoppedMotions(parseCss(css))).toHaveLength(1)
  })

  it('幅の @media の中に足した動きも、見つける（止めていなければ）', () => {
    const css = `@media (max-width: 767px) { .bar::after { animation: a 1s } }
      @media (prefers-reduced-motion: reduce) { .bar { animation: none } }`
    expect(unstoppedMotions(parseCss(css))).toHaveLength(1)
  })

  it('「* { animation: none !important }」と「*::before」「*::after」の止め方でも、止めたことになる', () => {
    const css = `.a { animation: x 1s } .b::before { transition: all .1s }
      @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important } }`
    expect(unstoppedMotions(parseCss(css))).toEqual([])
  })

  it('animation-name だけ書いた動きも、見つける。animation: none は動きとして数えない', () => {
    expect(unstoppedMotions(parseCss(`.a { animation-name: x }`))).toHaveLength(1)
    expect(unstoppedMotions(parseCss(`.a { animation: none; transition: none }`))).toEqual([])
  })

  it('ハイコントラストの中の、data-skeleton の枠線を見つける。ほかの決まり・outline: none は数えない', () => {
    const ok = `@media (forced-colors: active) { [data-skeleton] .bar { border: 1px solid CanvasText } }`
    expect(skeletonForcedColorsBorders(parseCss(ok))).toHaveLength(1)
    const outline = `@media (forced-colors: active) { [data-skeleton="list"] i { outline: 1px solid CanvasText } }`
    expect(skeletonForcedColorsBorders(parseCss(outline))).toHaveLength(1)
    const noneOnly = `@media (forced-colors: active) { [data-skeleton] .bar { outline: none } }`
    expect(skeletonForcedColorsBorders(parseCss(noneOnly))).toHaveLength(0)
    const outside = `[data-skeleton] .bar { border: 1px solid red }`
    expect(skeletonForcedColorsBorders(parseCss(outside))).toHaveLength(0)
    const other = `@media (forced-colors: active) { .button { border: 1px solid ButtonText } }`
    expect(skeletonForcedColorsBorders(parseCss(other))).toHaveLength(0)
  })
})

describe('動き（Q-402）', () => {
  it('(a) 画面で動かすのは、読み込み中の薄い仮の行の光。CSS の動き（animation か transition）が 1 つ以上ある（今は 1 つもない＝仮の行が未作成）', () => {
    const motions = rules.filter((r) => !inReduce(r) && (usesMotion(r, 'animation') || usesMotion(r, 'transition')))
    expect(motions.length).toBeGreaterThan(0)
  })

  it('(a) 動き（animation・transition）は、どれも、@media (prefers-reduced-motion: reduce) の中で、同じ選び方で none にしている', () => {
    expect(unstoppedMotions(rules)).toEqual([])
  })
})

describe('ハイコントラスト（forced-colors）', () => {
  it('(b) @media (forced-colors: active) の中に、仮の行（data-skeleton の中）の棒を、枠線（border か outline）で描く決まりがある', () => {
    expect(skeletonForcedColorsBorders(rules).length).toBeGreaterThan(0)
  })
})
