// CSS のファイルを、文字のまま読む（composerCss.test.ts と同じ理由：jsdom は CSS の効き目を測れない）。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 添付の理由の行（名前・理由・「×」か「もう一度」）の並べ方（Q-1088・Q-1099）。「×」は右端ではなく、文のすぐ後ろに置く。
// 右端へ離れる書き方は 4 つ：行が間を広げる・右へ寄せる、文が伸びる、「×」が余白で離れる・「×」を浮かせて右に貼る。

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

// その選び方の決まりの中身を、出てきた順に全部つなぐ（@media の中もふくむ）。
function bodyOf(source: string, selector: string): string {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => (m[1] ?? '').split(',').some((s) => s.trim().replace(/\s+/g, ' ') === selector))
    .map((m) => m[2])
    .join(';')
}

function problems(source: string): string[] {
  const row = bodyOf(source, '.attach-reason')
  const text = bodyOf(source, '.attach-reason .attach-error')
  const remove = bodyOf(source, '.attach-reason .attach-remove')
  const phone = /@media \(max-width: 767px\) \{\s*\.attach-reason \.attach-remove\s*\{([^}]*)\}/.exec(source)?.[1] ?? ''
  const bad: [string, boolean][] = [
    ['行が横に並んでいない', !/(^|;)\s*display:\s*flex/.test(row)],
    ['行が「×」を右へ離している', /justify-content:\s*(?!flex-start|start|normal)/.test(row) || /row-reverse/.test(row)],
    ['文が伸びて「×」を押しやる', /flex-grow:\s*[1-9]/.test(text) || /flex:\s*(?!0|none|initial)/.test(text) || /(^|;)\s*width:/.test(text)],
    ['長い文が縮まず「×」がはみ出す', !/min-width:\s*0/.test(text)],
    ['「×」が余白で離れる', /margin(-left|-inline-start|-inline)?:[^;]*auto/.test(remove)],
    ['「×」が浮いている', !/position:\s*relative/.test(remove) || !/right:\s*0/.test(remove)],
    ['「×」が縮む', !/flex:\s*none/.test(remove)],
    ['スマホの幅で 44px ない', !/min-width:\s*44px/.test(phone) || !/min-height:\s*44px/.test(phone)],
  ]
  return bad.filter(([, is]) => is).map(([why]) => why)
}

describe('断られた添付の行の「×」', () => {
  it('文のすぐ後ろに置き、スマホの幅では 44px ある', () => {
    expect(problems(css)).toEqual([])
  })

  // 検査の検査：わざと壊すと見つかる。
  it.each([
    ['.attach-reason { justify-content: space-between; }', '行が「×」を右へ離している'],
    ['.attach-reason { justify-content: flex-end; }', '行が「×」を右へ離している'],
    ['.attach-reason .attach-error { flex: 1; }', '文が伸びて「×」を押しやる'],
    ['.attach-reason .attach-error { flex-grow: 1; }', '文が伸びて「×」を押しやる'],
    ['.attach-reason .attach-error { width: 100%; }', '文が伸びて「×」を押しやる'],
    ['.attach-reason .attach-remove { margin-left: auto; }', '「×」が余白で離れる'],
  ])('%s', (extra, why) => {
    expect(problems(`${css}\n${extra}`)).toEqual([why])
  })
  it('スマホの幅の 44px を忘れる', () => {
    expect(problems(css.replace(/(\.attach-reason \.attach-remove\s*\{\s*)min-width: 44px/, '$1min-width: 24px'))).toEqual(['スマホの幅で 44px ない'])
  })
})

// 理由の並びは、見本の並びの上に置き、下の端から見せる（新しい行を一番上に足しても、先にあった行と見本が動かない。Q-1099）。
describe('添付の理由の並び', () => {
  const stuck = (source: string): string[] => {
    const box = bodyOf(source, '.attach-reasons')
    const bad: [string, boolean][] = [
      ['下から積んでいない', !/flex-direction:\s*column-reverse/.test(box)],
      ['高さの上限がない', !/max-height:/.test(box) || !/overflow-y:\s*auto/.test(box)],
      ['見本の段と重なる', !/grid-area:\s*1 \/ 1/.test(box) || !/grid-area:\s*3 \/ 1/.test(bodyOf(source, '.attach-tray > .attach-previews'))],
      // 枠の線の太さを変えると、中の「×」が 1px 動く。
      ['赤い枠で「×」が動く', /border(-width)?:\s*\d/.test(bodyOf(source, '.attach-preview-failed .attach-thumb') + bodyOf(source, '.attach-preview-unavailable .attach-thumb'))],
    ]
    return bad.filter(([, is]) => is).map(([why]) => why)
  }
  it('下の端から見せ、見本の段の上にある', () => {
    expect(stuck(css)).toEqual([])
  })
  it('検査の検査：わざと壊すと見つかる', () => {
    expect(stuck(css.replace(/(\.attach-reasons \{[^}]*)flex-direction: column-reverse/, '$1flex-direction: column'))).toEqual(['下から積んでいない'])
    expect(stuck(`${css}\n.attach-preview-unavailable .attach-thumb { border: 2px solid red; }`)).toEqual(['赤い枠で「×」が動く'])
  })
})
