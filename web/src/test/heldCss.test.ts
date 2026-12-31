// 欄の下の文の目立ち（L-204 の K9・Q-956）の CSS の決まり。jsdom は CSS の効き目を測れないので、ファイルを読んで確かめる。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
// 名前をふくむ選び方の決まりを、全部まとめて返す（ほかの所で上書きしていても見つかる）。
function declsOf(name: string): Record<string, string> {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1]?.includes(name))
  return Object.fromEntries(
    rules.flatMap((m) => (m[2] ?? '').split(';').filter((d) => d.includes(':')).map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()])),
  )
}

describe('欄の下の文の目立ち', () => {
  it('枠：文の四角にぴったり重ね、中身を動かさず、押しも選びもじゃましない。色は contrast.test.ts で測る名前', () => {
    expect(declsOf('.held-frame')).toEqual({
      position: 'absolute',
      inset: '0',
      'box-sizing': 'border-box',
      border: '2px solid var(--accent)',
      'border-left-width': '6px',
      'border-radius': '6px',
      'pointer-events': 'none',
      '-webkit-user-select': 'none',
      'user-select': 'none',
    })
  })
  it('文：変えるのは色だけ（太さ・余白を変えると、会話の行と「送信」が動く）', () => {
    expect(declsOf('.held-on')).toEqual({ color: 'var(--text)' })
  })
  it('包む箱：枠を重ねる元になるだけ', () => {
    expect(declsOf('.held-left')).toEqual({ position: 'relative' })
  })
})
