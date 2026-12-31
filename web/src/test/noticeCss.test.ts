// CSS のファイルを、文字のまま読む（composerCss.test.ts と同じ理由：jsdom は CSS の効き目を測れない）。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

describe('知らせの箱の、切れ目のない長い名前・ファイル名', () => {
  it.each(['.info-box', '.alert-box', '.away-notice p'])('%s は、どこでも折り返す（スマホの幅で横にはみ出さない）', (selector) => {
    // その選び方だけの決まり（中に { を含まない {…}）。
    const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g)).filter((m) => m[1]?.trim() === selector)
    expect(rules.some((m) => /(^|;)\s*overflow-wrap:\s*anywhere\s*(;|$)/.test(m[2] ?? ''))).toBe(true)
  })
})
