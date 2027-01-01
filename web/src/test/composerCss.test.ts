// CSS のファイルを、文字のまま読む（motion.test.ts・contrast.test.ts と同じ理由：jsdom は CSS の効き目を測れない）。
/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 入力欄・編集欄の高さ（K7・Q-434）の、CSS の決まりを、CSS のファイルを読んで確かめるテスト。根拠は spec-k7.md だけ。
//   見えない写し（包みの ::after）を textarea と同じマスに重ねて、写しの高さを textarea の高さにする作り。
//   写しと textarea の文字の組み方（余白・枠・文字・折り返し）が 1 つでも違うと、高さが合わなくなる。

// 仕様にない名前なので、ここで決める（composerHeight.test.tsx と同じ名前）。入力欄も編集欄も同じ名前。
const WRAP = 'grow-wrap'
const COMPOSER_MAX = '200px'
const EDIT_MAX = '240px'

// ---- 小さな読み取り器：「選び方 { 宣言 }」を、入れ子の外へ平らにして、出てきた順に並べる ----

type Rule = { selector: string; decls: Map<string, string> }

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim()

export function readRules(source: string): Rule[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules: Rule[] = []
  // 中に { を含まない {…} だけを拾う（@media の外側の {…} は、中の決まりを拾ったあとの残りなので数えない）。
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const prelude = norm(m[1] ?? '')
    if (prelude.startsWith('@')) {
      continue
    }
    const decls = new Map<string, string>()
    for (const piece of (m[2] ?? '').split(/;(?![^(]*\))/)) {
      const at = piece.indexOf(':')
      if (at < 0) {
        continue
      }
      decls.set(piece.slice(0, at).trim().toLowerCase(), norm(piece.slice(at + 1).replace(/!important/i, '')))
    }
    for (const selector of prelude.split(',')) {
      // @media の中の決まりの前に付く、前の決まりの終わりの残り（例：「@media (...) .a」）は、先頭が @ なので上で落ちる。
      rules.push({ selector: norm(selector), decls })
    }
  }
  return rules
}

const SOURCE = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
const rules = readRules(SOURCE)

type Scope = 'composer' | 'edit'
// 入力欄の包みは .composer の中、編集欄の包みは .msg-edit（.msg-edit-field もふくむ）の中。
const SCOPE_CLASS: Record<Scope, RegExp> = {
  composer: /\.composer\b(?!-)/,
  edit: /\.msg-edit\b/,
}
const OTHER: Record<Scope, Scope> = { composer: 'edit', edit: 'composer' }

// その選び方が、この場所（入力欄か編集欄）に効くか：もう片方の場所の名前だけを含むものは外す。
function appliesTo(selector: string, scope: Scope): boolean {
  if (SCOPE_CLASS[OTHER[scope]].test(selector) && !SCOPE_CLASS[scope].test(selector)) {
    return false
  }
  return true
}

type Part = 'wrap' | 'textarea' | 'after'

// その選び方が、包み・textarea・写し のどれの決まりか。
function partOf(selector: string): Part | null {
  const hasWrap = selector.includes(`.${WRAP}`)
  if (/::?after$/.test(selector)) {
    return hasWrap ? 'after' : null
  }
  if (/::/.test(selector.replace(/::?after$/, ''))) {
    // ::placeholder などの、疑似要素の決まりは数えない。
    return null
  }
  if (selector.endsWith('textarea')) {
    // 包みの中の textarea、または、入力欄・編集欄の textarea 全般（今ある .composer textarea などもここに入る）。
    if (hasWrap || /\.composer\b(?!-)/.test(selector) || /\.msg-edit/.test(selector)) {
      return 'textarea'
    }
    return null
  }
  if (new RegExp(`\\.${WRAP}$`).test(selector)) {
    return 'wrap'
  }
  return null
}

// 出てきた順に重ねて、その部品に最後に効く宣言を出す。
function effective(part: Part, scope: Scope): Map<string, string> {
  const merged = new Map<string, string>()
  for (const r of rules) {
    if (partOf(r.selector) === part && appliesTo(r.selector, scope)) {
      for (const [k, v] of r.decls) {
        merged.set(k, v)
      }
    }
  }
  return merged
}

// 枠・余白のように、短い書き方と細かい書き方が混ざる決まりは、細かい書き方もまとめて文字にして比べる。
function sizing(m: Map<string, string>, prefix: 'padding' | 'border'): string | undefined {
  const entries = [...m].filter(([k]) => k === prefix || k.startsWith(`${prefix}-`)).filter(([k]) => !k.startsWith('border-radius'))
  return entries.length === 0 ? undefined : entries.map(([k, v]) => `${k}:${v}`).join(';')
}

// ---- 読み取り器の確かめ（これが壊れると、下が空振りになる） ----

describe('読み取り器の確かめ', () => {
  it('index.css から決まりを 50 個以上読めている', () => {
    expect(rules.length).toBeGreaterThan(50)
  })

  it('入れ子（@media）の中の決まりも、選び方と宣言に分けて読める', () => {
    const r = readRules(`@media (max-width: 1px) { .a .grow-wrap::after { content: attr(data-value) ' '; } } .b { color: red; }`)
    expect(r.map((x) => x.selector)).toEqual(['.a .grow-wrap::after', '.b'])
    expect(r[0]?.decls.get('content')).toBe(`attr(data-value) ' '`)
  })
})

// ---- 入力欄・編集欄のそれぞれ ----

describe.each<[Scope, string, string]>([
  ['composer', '入力欄', COMPOSER_MAX],
  ['edit', '編集欄', EDIT_MAX],
])('%s（%s）の CSS', (scope, _label, maxHeight) => {
  const wrap = () => effective('wrap', scope)
  const ta = () => effective('textarea', scope)
  const after = () => effective('after', scope)

  it('包みの ::after に、content: attr(data-value) と末尾の 1 文字がある', () => {
    const content = after().get('content')
    expect(content, `.${WRAP}::after の content がない`).toBeDefined()
    // attr(data-value) のあとに、1 文字（空白・改行・\200b など）の文字列。
    expect(content).toMatch(/^attr\(data-value\)\s+(["'])(\\[0-9a-f]{1,6}\s?|[\s\S])\1$/i)
  })

  it('写しは、見えず（visibility: hidden）・押せず（pointer-events: none）・選べない（user-select: none）', () => {
    expect(after().get('visibility')).toBe('hidden')
    expect(after().get('pointer-events')).toBe('none')
    expect(after().get('user-select')).toBe('none')
  })

  it('包みは display: grid', () => {
    expect(wrap().get('display')).toBe('grid')
  })

  it('textarea と ::after は、grid の同じ 1 マスに重ねてある（grid-area か grid-row / grid-column が同じ）', () => {
    const place = (m: Map<string, string>) => m.get('grid-area') ?? (m.has('grid-row') || m.has('grid-column') ? `${m.get('grid-row')} / ${m.get('grid-column')}` : undefined)
    expect(place(ta()), 'textarea の置き場所（grid-area か grid-row・grid-column）がない').toBeDefined()
    expect(place(after()), '::after の置き場所がない').toBeDefined()
    expect(place(after())).toBe(place(ta()))
  })

  it('余白（padding）と枠（border）が、textarea と ::after で同じ', () => {
    expect(sizing(ta(), 'padding'), 'textarea の padding がない').toBeDefined()
    expect(sizing(ta(), 'border'), 'textarea の border がない').toBeDefined()
    expect(sizing(after(), 'padding')).toBe(sizing(ta(), 'padding'))
    expect(sizing(after(), 'border')).toBe(sizing(ta(), 'border'))
  })

  it.each(['font', 'line-height', 'box-sizing', 'white-space', 'overflow-wrap'])('%s が、textarea と ::after で同じ（どちらにも書いてある）', (prop) => {
    expect(ta().get(prop), `textarea の ${prop} がない`).toBeDefined()
    expect(after().get(prop), `::after の ${prop} がない`).toBeDefined()
    expect(after().get(prop)).toBe(ta().get(prop))
  })

  it('折り返しは、どちらも white-space: pre-wrap', () => {
    expect(ta().get('white-space')).toBe('pre-wrap')
    expect(after().get('white-space')).toBe('pre-wrap')
  })

  it(`高さの上限 ${maxHeight} が、textarea と ::after の両方の max-height にある`, () => {
    expect(ta().get('max-height')).toBe(maxHeight)
    expect(after().get('max-height')).toBe(maxHeight)
  })

  it('上限を超えたら textarea の中がスクロールする（overflow が hidden のままではない）', () => {
    const overflow = ta().get('overflow') ?? ta().get('overflow-y')
    // 書いていなければ textarea の初めの値（auto）でスクロールする。hidden・clip・visible は不可。
    expect(overflow === undefined || overflow === 'auto' || overflow === 'scroll').toBe(true)
  })

  it('手で引っぱって大きさを変える印は出さない（resize: none）', () => {
    expect(ta().get('resize')).toBe('none')
  })
})

// スマホの幅では、入力欄の文字だけを 16px にしている。写しが 15px のままだと、折り返す所がずれて、最後の行が欄の中に隠れる（L-203 の段 19）。
describe('スマホの幅で、写しの文字も入力欄と同じ大きさにする', () => {
  it('入力欄を 16px にする所のすぐあとで、写し（.grow-wrap・.now-text の ::after）も 16px にしている', () => {
    const at = rules.findIndex((r) => r.selector.startsWith(':root :is(input') || r.selector === ':root :is(input')
    expect(at, '入力欄を 16px にする決まりがない').toBeGreaterThan(-1)
    const size = SOURCE.match(/:root :is\(input, textarea, select\)[^{]*\{\s*font-size: ([^;]+);/)?.[1]
    expect(size).toBe('16px')
    const block = SOURCE.slice(SOURCE.indexOf(':root :is(input, textarea, select)'))
    const copy = block.slice(0, block.indexOf('\n}\n')).match(/:root :is\(([^)]*)\)::after\s*\{\s*font-size: ([^;]+);/)
    expect(copy?.[1].split(',').map(norm).sort(), '写しの決まりがない').toEqual(['.grow-wrap', '.leftover.now-text'])
    expect(copy?.[2]).toBe(size)
  })
  it('data-value の写しを描く所は、上の 2 つだけ（足したら、上の決まりにも足す）', () => {
    const copies = rules.filter((r) => r.decls.get('content')?.startsWith('attr(data-value)')).map((r) => r.selector)
    expect(copies.sort()).toEqual(['.grow-wrap::after', '.leftover.now-text::after'])
  })
})

describe('上限は入力欄と編集欄で別の値（取りちがえない）', () => {
  it('入力欄は 200px、編集欄は 240px で、2 つは同じではない', () => {
    expect(effective('textarea', 'composer').get('max-height')).toBe(COMPOSER_MAX)
    expect(effective('textarea', 'edit').get('max-height')).toBe(EDIT_MAX)
  })
})

// ---- 機械の検査：JS が textarea の高さを書く所は 0 件 ----

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      return tsxFiles(path)
    }
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : []
  })
}

describe('JS は高さを書かない（機械の検査）', () => {
  const files = tsxFiles(resolve(process.cwd(), 'src/messages'))

  it('検査の対象が空ではない（0 件のまま「問題なし」にならない）', () => {
    expect(files.length).toBeGreaterThan(0)
    expect(files.some((f) => f.endsWith('MessagePane.tsx'))).toBe(true)
    expect(files.some((f) => f.endsWith('MessageEditParts.tsx'))).toBe(true)
  })

  it('src/messages の（テストでない）.tsx に、style.height を書く所が 0 件', () => {
    const hits = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .map((line, i) => ({ f, line: i + 1, text: line }))
        // コメントの行は数えない。
        .filter((x) => !/^\s*(\/\/|\*|\/\*)/.test(x.text) && /style\.height|style\s*=\s*\{\{[^}]*height/.test(x.text))
        .map((x) => `${x.f}:${x.line}: ${x.text.trim()}`),
    )
    expect(hits).toEqual([])
  })
})
