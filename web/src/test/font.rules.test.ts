import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 文字（K9・Q-293・Q-433）：Noto Sans JP はアプリに入れて配り、外へ読みに行かない。OFL の全文を組み立てたものに入れる（N8・N9）。
// ここは、その決まりを機械で見る（書体の名前・入れた版・読み込む所・外の URL がない・OFL の全文がある）。

// テストは web のフォルダーから動かす（ほかのテストと同じ読み方）。
const web = (path: string) => resolve(process.cwd(), path)
const read = (path: string) => readFileSync(web(path), 'utf8')
const PKG = '@fontsource-variable/noto-sans-jp'
const LICENSE_OUT = 'public/licenses/noto-sans-jp-OFL.txt'

describe('文字（K9）', () => {
  it('入れる包みは @fontsource-variable/noto-sans-jp の 5.3.2（版を固定。Q-433）', () => {
    const pkg = JSON.parse(read('package.json')) as { dependencies?: Record<string, string> }
    expect(pkg.dependencies?.[PKG]).toBe('5.3.2')
    const installed = JSON.parse(read(`node_modules/${PKG}/package.json`)) as { version: string }
    expect(installed.version).toBe('5.3.2')
  })

  it('main.tsx で包みを読む（アプリの CSS より前）', () => {
    const main = read('src/main.tsx')
    const font = main.indexOf(`import '${PKG}'`)
    expect(font, `main.tsx に import '${PKG}' がある`).toBeGreaterThanOrEqual(0)
    expect(font).toBeLessThan(main.indexOf(`import './index.css'`))
  })

  it("本文の文字は 'Noto Sans JP Variable', 'Noto Sans JP', system-ui, sans-serif（入れた文字が読めなくても、端末の文字で出る＝N8）", () => {
    const css = read('src/index.css')
    const body = /:root\s*\{[^}]*?font-family:\s*([^;]+);/.exec(css)
    expect(body?.[1]).toBe(`'Noto Sans JP Variable', 'Noto Sans JP', system-ui, sans-serif`)
  })

  it('文字の CSS も、アプリの CSS も、外の URL（http・https・//）を読まない（自分のサイトからだけ読む＝N8・Q-293）', () => {
    const files = [`node_modules/${PKG}/index.css`, ...readdirSync(web('src')).filter((f) => f.endsWith('.css')).map((f) => `src/${f}`)]
    const outside = files.flatMap((f) =>
      [...read(f).matchAll(/url\(\s*['"]?((?:https?:)?\/\/[^'")\s]+)/g)].map((m) => `${f}: ${m[1]}`),
    )
    expect(outside).toEqual([])
    // 包みの CSS は、包みの中の woff2 を読む（読む先が 0 件だと、文字が入っていない）。
    expect(read(`node_modules/${PKG}/index.css`)).toMatch(/url\(\.\/files\/[^)]+\.woff2\)/)
  })

  it('OFL の全文を、組み立てたものに入る場所（public）に置く。中身は包みの LICENSE と同じ（N9）', () => {
    expect(existsSync(web(LICENSE_OUT)), `${LICENSE_OUT} がある`).toBe(true)
    const out = read(LICENSE_OUT).replace(/\r\n/g, '\n')
    const src = read(`node_modules/${PKG}/LICENSE`).replace(/\r\n/g, '\n')
    expect(out).toBe(src)
    expect(out).toContain('SIL OPEN FONT LICENSE Version 1.1')
  })
})
