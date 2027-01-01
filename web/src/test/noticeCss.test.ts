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

// 中身に重ねる知らせの枠（画面設計書 4.8。L-203 の K12〜K14・K18）。位置・地の色・高さの上限は awayNotice.place22.test.tsx が見る。
describe('重ねる知らせの枠の、重なりの順と余白', () => {
  const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({ names: (m[1] ?? '').split(',').map((s) => s.trim()), body: m[2] ?? '' }))
  const bodyOf = (selector: string) => rules.filter((r) => r.names.includes(selector)).map((r) => r.body).join(';')
  const zOf = (body: string) => Number(/(?:^|[;\s])z-index:\s*(-?\d+)/.exec(body)?.[1])

  it('枠より下の番号は、新着の丸と、添付の見本に重ねる帯だけ。ほかの重なる物は、全部枠より上（⑦・残4）', () => {
    const frame = zOf(bodyOf('.away-notices'))
    const numbered = rules.filter((r) => !Number.isNaN(zOf(r.body)))
    expect(numbered.length).toBeGreaterThan(10)
    expect(numbered.filter((r) => zOf(r.body) <= frame && !r.names.includes('.away-notices')).flatMap((r) => r.names).sort()).toEqual(['.attach-band', '.away-notices > .away-notice::before', '.msg-new-notice'])
  })
  it('流れの中の入れ物は高さ 0。ログイン前の画面では、枠を画面に固定する（K12）', () => {
    expect(bodyOf('.away-notices-spot')).toMatch(/(^|;)\s*height:\s*0\s*;/)
    expect(bodyOf('.away-notices-pinned .away-notices')).toMatch(/position:\s*fixed/)
  })
  it('素通しの間は入れ物も押しを通し、素通しでない知らせは自分で押しを止める（Q-1076・残50）', () => {
    expect(bodyOf('.away-notices-passing')).toMatch(/pointer-events:\s*none/)
    expect(bodyOf('.away-notice')).toMatch(/pointer-events:\s*auto/)
    // 同じ強さの決まりなので、あとに書いたほうが勝つ。
    expect(css.indexOf('.away-notice-fresh {')).toBeGreaterThan(css.indexOf('.away-notice {'))
  })
  it.each(['.away-notice-fresh', '.away-notice-held', '.away-notice-keys'])('%s の「閉じる」は薄い（受けない間は、見て分かる）', (name) => {
    expect(bodyOf(`${name} > button`)).toMatch(/opacity:\s*0\.5/)
  })
  it.each(['html', '.signed-in-body', '.ws-rail', '.ws-channels', '.ws-messages', '.ws-list', '.search-results'])('枠の下で縦に送る %s は、枠の高さだけ上に余白を取る（K14）', (name) => {
    expect(bodyOf(name)).toMatch(/scroll-padding-top:\s*var\(--notice-cover, 0px\)/)
  })
})
