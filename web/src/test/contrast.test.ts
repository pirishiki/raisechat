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
    // 「送信」を押した時に目立たせる、入力欄の下の文の枠と文字（L-204 の K9）。名前は heldCss.test.ts で見る。
    ['欄の下の文の枠／地（--bg）', '--accent', '--bg'],
    ['目立っている文／地（--bg）', '--text', '--bg'],
    // 検索の結果から移った先の地（F-19）。本文・薄い文字・リンクが読めること。
    ['本文の文字／移った先の地（--jump-bg）', '--text', '--jump-bg'],
    ['薄い文字／移った先の地（--jump-bg）', '--text-sub', '--jump-bg'],
    ['リンク／移った先の地（--jump-bg）', '--link', '--jump-bg'],
    // 検索の結果の言葉の強調（S-06）。強調の地は --jump-bg。メンションの色（--accent）も、その上で読めること（N4）。
    ['メンションの色／強調の地（--jump-bg）', '--accent', '--jump-bg'],
  ]
  for (const [name, fg, bg] of pairs) {
    it(`G ${name} は 4.5 以上`, () => {
      expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5)
    })
  }
})

// 自分あてのメンションの札（.msg-mention-me）の地の上で、検索の結果の強調（--jump-bg の地）と文字が読めること（N4）。
// 札の地は半透明の rgba（--accent の 0.12。マウスを乗せる・フォーカスで 0.2）。下の地（--bg・--panel）に重ねた色で測る。
describe('G3. 自分あてのメンションの札の地（検索の結果。N4）', () => {
  function blend(
    over: [number, number, number],
    alpha: number,
    under: [number, number, number],
  ): [number, number, number] {
    return [0, 1, 2].map((i) => Math.round(over[i] * alpha + under[i] * (1 - alpha))) as [number, number, number]
  }
  function lum2(a: [number, number, number], b: [number, number, number]): number {
    const la = luminance(a)
    const lb = luminance(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const alphas = [...css.matchAll(/\.msg-mention-me[^{]*\{[^}]*background:\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/g)].map(
    (m) => ({ rgb: [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number], a: Number(m[4]) }),
  )

  it('G3 .msg-mention-me の背景（rgba）を読めている', () => {
    expect(alphas.length).toBeGreaterThan(0)
  })

  for (const under of ['--bg', '--panel']) {
    for (const fg of ['--text', '--text-sub', '--link', '--accent']) {
      it(`G3 ${fg}／メンションの札の地（${under} に重ねる）は 4.5 以上`, () => {
        for (const { rgb, a } of alphas) {
          const bg = blend(rgb, a, rootColor(under))
          expect(lum2(rootColor(fg), bg)).toBeGreaterThanOrEqual(4.5)
        }
      })
    }
  }

  it('G3 強調の地（--jump-bg）の上の本文・リンクも 4.5 以上（札の地が何であっても強調は不透明）', () => {
    expect(ratio('--text', '--jump-bg')).toBeGreaterThanOrEqual(4.5)
    expect(ratio('--link', '--jump-bg')).toBeGreaterThanOrEqual(4.5)
  })
})

// 頭文字の丸の 8 色（画面設計書「2. 見た目の決まり」の「アバター」・Q-203）。どれも白い文字が読める濃さ。
describe('G2. 頭文字の丸の色（白い文字と 4.5 以上）', () => {
  function hex(h: string): [number, number, number] {
    const n = parseInt(h, 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  it('G2 丸の文字は白（#ffffff）', () => {
    const m = css.match(/\.avatar\s*\{([^}]*)\}/)
    expect(m?.[1]).toMatch(/color:\s*#ffffff\s*;/)
  })
  for (let i = 0; i < 8; i++) {
    it(`G2 .avatar-c${i} の地と白い文字は 4.5 以上`, () => {
      const m = css.match(new RegExp(`\\.avatar-c${i}\\s*\\{\\s*background:\\s*#([0-9a-fA-F]{6})\\s*;`))
      expect(m, `.avatar-c${i} の background が 6 桁の #色 で見つからない`).not.toBeNull()
      const bg = luminance(hex((m as RegExpMatchArray)[1]))
      const white = luminance([255, 255, 255])
      expect((white + 0.05) / (bg + 0.05)).toBeGreaterThanOrEqual(4.5)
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
