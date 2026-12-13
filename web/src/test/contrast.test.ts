// CSS のファイルを、文字のまま読む。テストの道具は CSS を読み込みの対象から外す（Vite の ?raw でも空になる）ので、
// Node の部品で読む。Node の型は、このテストのファイルにだけ足す（画面のプログラムには入れない）。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

// 画面設計書 2 章「文字と地の明るさの差は、どれも 4.5 以上（テストで測る）」と、
// 「読み上げだけの文は、コピーしたときに入らないよう、選べないようにする」のテスト。

// :root の中の「--名前: #色;」を読む。
function rootColor(name: string): [number, number, number] {
  const m = css.match(new RegExp(`${name}:\\s*#([0-9a-fA-F]{6})\\s*;`))
  if (!m) throw new Error(`${name} が 6 桁の #色 で見つからない`)
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

// WCAG の「相対輝度」と「明るさの差」の計算。
function luminance([r, g, b]: [number, number, number]): number {
  const f = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
function ratio(a: string, b: string): number {
  const la = luminance(rootColor(a))
  const lb = luminance(rootColor(b))
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

describe('G. 明るさの差（4.5 以上）', () => {
  const pairs: Array<[string, string, string]> = [
    ['本文の文字／地（--bg）', '--text', '--bg'],
    ['本文の文字／地（--panel）', '--text', '--panel'],
    ['文字／コードの地（--line）', '--text', '--line'],
    ['薄い文字／コードの地（--line）', '--text-sub', '--line'],
    ['リンク／地（--bg）', '--link', '--bg'],
    ['リンク／地（--panel）', '--link', '--panel'],
    ['リンク／地（--line）', '--link', '--line'],
    // チャンネルの未読の丸（Q-163）。ふつうの行の地と、開いている行の地の両方で見えること。
    ['未読の丸／地（--panel）', '--accent', '--panel'],
    ['未読の丸／開いている行の地（--line）', '--accent', '--line'],
    // 検索の結果から移った先の地（F-19）。本文・薄い文字・リンクが読めること。
    ['本文の文字／移った先の地（--jump-bg）', '--text', '--jump-bg'],
    ['薄い文字／移った先の地（--jump-bg）', '--text-sub', '--jump-bg'],
    ['リンク／移った先の地（--jump-bg）', '--link', '--jump-bg'],
  ]
  for (const [name, fg, bg] of pairs) {
    it(`G ${name} は 4.5 以上`, () => {
      expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5)
    })
  }
})

describe('H. コピー', () => {
  it('H .visually-hidden に user-select: none がある', () => {
    const m = css.match(/\.visually-hidden\s*\{([^}]*)\}/)
    expect(m).not.toBeNull()
    expect(m?.[1]).toMatch(/user-select:\s*none/)
  })
})
