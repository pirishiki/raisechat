// CSS のファイルを、文字のまま読む（composerCss.test.ts と同じ理由：jsdom は CSS の効き目を測れない）。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 断られた添付の行（名前・理由・「×」）の並べ方（Q-1088）。「×」は右端ではなく、文のすぐ後ろに置く。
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
  const row = bodyOf(source, '.attach-refused')
  const text = bodyOf(source, '.attach-refused .attach-error')
  const remove = bodyOf(source, '.attach-refused .attach-remove')
  const phone = /@media \(max-width: 767px\) \{\s*\.attach-refused \.attach-remove\s*\{([^}]*)\}/.exec(source)?.[1] ?? ''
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
    ['.attach-refused { justify-content: space-between; }', '行が「×」を右へ離している'],
    ['.attach-refused { justify-content: flex-end; }', '行が「×」を右へ離している'],
    ['.attach-refused .attach-error { flex: 1; }', '文が伸びて「×」を押しやる'],
    ['.attach-refused .attach-error { flex-grow: 1; }', '文が伸びて「×」を押しやる'],
    ['.attach-refused .attach-error { width: 100%; }', '文が伸びて「×」を押しやる'],
    ['.attach-refused .attach-remove { margin-left: auto; }', '「×」が余白で離れる'],
  ])('%s', (extra, why) => {
    expect(problems(`${css}\n${extra}`)).toEqual([why])
  })
  it('スマホの幅の 44px を忘れる', () => {
    expect(problems(css.replace(/(\.attach-refused \.attach-remove\s*\{\s*)min-width: 44px/, '$1min-width: 24px'))).toEqual(['スマホの幅で 44px ない'])
  })
})
