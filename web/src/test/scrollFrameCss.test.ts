// CSS のファイルを、文字のまま読む（composerCss.test.ts と同じ理由：jsdom は CSS の効き目を測れない）。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 読み上げにだけ伝える文（.visually-hidden）が、画面の長さを変えない決まり（画面設計書 2 章「読み上げだけの文」。L-221）。
// この文は position: absolute なので、縦に送る枠に position がないと、枠の外へ抜けて、画面が何もない所まで伸びる。

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

type Rule = { sel: string; decls: [string, string][]; at: string[] }

// 決まりを、選び方・宣言の並び・まわりの @media にばらす。{ } の深さを数え、@media の中も入れ子の中も拾う。
function rulesOf(text: string): Rule[] {
  const out: Rule[] = []
  const stack: Rule[] = []
  let buf = ''
  const flush = () => {
    const m = buf.match(/^\s*([\w-]+)\s*:\s*([\s\S]+?)\s*$/)
    if (m) {
      stack.at(-1)?.decls.push([(m[1] ?? '').toLowerCase(), (m[2] ?? '').toLowerCase()])
    }
    buf = ''
  }
  for (const c of text.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (c === '{') {
      const rule: Rule = { sel: buf.trim().replace(/\s+/g, ' '), decls: [], at: stack.map((s) => s.sel) }
      stack.push(rule)
      out.push(rule)
      buf = ''
    } else if (c === '}') {
      flush()
      stack.pop()
    } else if (c === ';') {
      flush()
    } else {
      buf += c
    }
  }
  return out.filter((r) => !r.sel.startsWith('@'))
}

const SENDS = /\b(auto|scroll|overlay)\b/
// 縦に送る枠か。overflow の値が 2 つなら 2 つ目が縦、1 つなら縦横とも。
const sendsY = (r: Rule) =>
  r.decls.some(([k, v]) =>
    k === 'overflow-y' || k === 'overflow-block' ? SENDS.test(v) : k === 'overflow' && SENDS.test(v.replace(/\s*!important/, '').split(/\s+/).at(-1) ?? ''),
  )
const placed = (r: Rule) => r.decls.some(([k, v]) => k === 'position' && /^(relative|absolute|fixed|sticky)\b/.test(v))
const framesWithoutPosition = (text: string) =>
  rulesOf(text)
    .filter((r) => sendsY(r) && !placed(r))
    .map((r) => r.sel)

const isHiddenMargin = (r: Rule, k: string, v: string) => r.sel === '.visually-hidden' && k === 'margin' && /^-1px\s*!important$/.test(v)
// .visually-hidden の余白が負けない形か。ほかの決まりが余白に !important を付けると、どちらが勝つか分からなくなるので、それも止める。
function marginProblems(text: string): string[] {
  const all = rulesOf(text)
  const bad = all.some((r) => r.decls.some(([k, v]) => isHiddenMargin(r, k, v))) ? [] : ['.visually-hidden に margin: -1px !important がない']
  for (const r of all) {
    for (const [k, v] of r.decls) {
      if (k.startsWith('margin') && v.includes('!important') && !isHiddenMargin(r, k, v)) {
        bad.push(`${r.sel}：${k} に !important`)
      }
    }
  }
  return bad
}

// position を消す書き方。消してよいのは、縦に送る枠でない .ws-thread .msg-row だけ。
const undone = (text: string) =>
  rulesOf(text)
    .filter((r) => r.decls.some(([k, v]) => (k === 'position' && /^(static|initial|unset|revert|revert-layer|inherit)\b/.test(v)) || k === 'all'))
    .map((r) => r.sel)
    .filter((s) => s !== '.ws-thread .msg-row')

const FRAMES = ['.attach-refusals', '.away-notices', '.composer > .composer-above', '.dialog', '.dialog-list', '.dialog-tray', '.dm-gone', '.emoji-grid', '.float-box', '.replace-text', '.row-menu', '.search-results', '.signed-in-body', '.ws-channels', '.ws-list', '.ws-messages', '.ws-rail', '.ws-switcher-menu']

describe('読み上げにだけ伝える文が、画面の長さを変えない', () => {
  it('縦に送る枠を、全部拾えている（検査の検査）', () => {
    const rules = rulesOf(css)
    expect(rules.length).toBeGreaterThan(300)
    // 枠を足したら、ここにも足す（position を付けたかを、書く人が 1 回考えるように）。
    expect(rules.filter(sendsY).map((r) => r.sel).sort()).toEqual([...FRAMES].sort())
  })

  it('縦に送る枠は、同じ決まりに position を持つ', () => {
    expect(framesWithoutPosition(css)).toEqual([])
  })

  it('横だけに送る枠には、position を付けない（隣の行のリンクの押せる所を取るため）', () => {
    const wide = rulesOf(css).filter((r) => r.decls.some(([k, v]) => k === 'overflow-x' && SENDS.test(v)))
    expect(wide.map((r) => r.sel)).toEqual(['.msg-body pre', '.policy-table'])
    expect(wide.filter(placed)).toEqual([])
  })

  it('余白は、どの決まりにも負けない', () => {
    expect(marginProblems(css)).toEqual([])
  })

  it('position を、あとから消していない', () => {
    expect(undone(css)).toEqual([])
  })
})

describe('検査の検査：わざと壊すと見つかる', () => {
  it.each(FRAMES)('%s の position だけを忘れる', (sel) => {
    const at = css.search(new RegExp(`(^|\\n)[ \\t]*${sel.replace('.', '\\.')} \\{[^}]*overflow-y: auto`))
    const end = css.indexOf('}', at)
    const broken = css.slice(0, at) + css.slice(at, end).replace(/\n[ \t]*position: \w+;/, '') + css.slice(end)
    expect(framesWithoutPosition(broken)).toEqual([sel])
  })

  it.each([
    ['新しい枠', '.zz { overflow: auto; }', ['.zz']],
    ['縦だけ送る', '.zz { overflow: hidden auto; }', ['.zz']],
    ['@media の中', '@media (max-width: 767px) { .zz { overflow-y: scroll; } }', ['.zz']],
    ['最後の ; がない', '.zz { overflow-y: auto }', ['.zz']],
    ['論理の向き', '.zz { overflow-block: auto; }', ['.zz']],
    ['コメントの中の position', '.zz { /* position: relative; */ overflow-y: auto; }', ['.zz']],
    ['position: static', '.zz { position: static; overflow-y: auto; }', ['.zz']],
    ['横だけは対象外', '.zz { overflow-x: auto; } .yy { overflow: auto hidden; }', []],
  ])('枠：%s', (_, extra, want) => {
    expect(framesWithoutPosition(`${css}\n${extra}`)).toEqual(want)
  })

  it.each([
    ['!important を外す', css.replace('margin: -1px !important', 'margin: -1px')],
    ['0 にする', css.replace('margin: -1px !important', 'margin: 0 !important')],
    ['別の決まりが勝つ', `${css}\n.ws-messages p { margin: 0 !important; }`],
    ['別の決まりの上だけ', `${css}\n.dialog p { margin-top: 8px !important; }`],
  ])('余白：%s', (_, broken) => {
    expect(broken).not.toBe(css)
    expect(marginProblems(broken)).not.toEqual([])
  })

  it.each(['.ws-messages.zz { position: static; }', '.dialog.zz { all: unset; }', '.dialog.zz { position: revert; }'])('position を消す：%s', (extra) => {
    expect(undone(`${css}\n${extra}`)).toHaveLength(1)
  })
})

// 同じ PR で直した、置き場所の決まり。消した写しでは落ちる。
const has = (text: string, sel: string, at: string[], prop: string, value: string) =>
  rulesOf(text).some((r) => r.sel === sel && r.at.join() === at.join() && r.decls.some(([k, v]) => k === prop && v === value))

const PLACES: [string, string, string[], string, string][] = [
  ['スマホの幅の DM の一覧に、高さの上限がない（下の自分の名前・ログアウトに重ならない）', '.ws-channels.ws-dms', ['@media (max-width: 767px)'], 'max-height', 'none'],
  ['スマホの幅の名前のボタンが、本文のリンクの広げた所より上にある', '.msg-meta button.msg-name-button', ['@media (max-width: 767px)'], 'position', 'relative'],
  ['広い形の絵文字の窓が、見えている高さをこえない', '.emoji-picker:not(.emoji-picker-narrow)', [], 'max-height', 'calc(var(--app-height, 100%) - 8px)'],
]

describe.each(PLACES)('%s', (_, sel, at, prop, value) => {
  it('決まりがある・消すと見つかる', () => {
    expect(has(css, sel, at, prop, value)).toBe(true)
    // その決まりの中の 1 行だけを消す（ほかの決まりの同じ行は残す）。
    const start = css.lastIndexOf(`${sel} {`)
    const line = css.indexOf(`${prop}: ${value};`, start)
    expect(line).toBeGreaterThan(start)
    const broken = css.slice(0, line) + css.slice(line + `${prop}: ${value};`.length)
    expect(has(broken, sel, at, prop, value)).toBe(false)
  })
})
