import { readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// 「持っている情報の表」の機械の検査（機能定義書 A-20「持っている情報の表」「持っている情報の表の書き方」
// 「検査がコードから拾う名前」・Q-366・Q-369）。
// 根拠は設計書だけ：検査の本体（下の extract…・checkInventory）はこのファイルの中にあり、
// 本物の本文（docs/privacy-policy.md）と本物のコード（DB の変更・サーバー・画面）に当てる。
// さらに、わざと崩した入力を渡して、検査が本当に落ちることも確かめる（検査が効かなくなっていないかを見るため）。
//
// 決まりと、このファイルのテストの対応：
//   ① コードから拾った名前が、全部付録にある            [I1]
//   ② 付録にあってコードにない名前があれば落ちる          [I2]
//   ③ 付録の各行の「（一覧の「〇〇」）」が読む表の「何を」にある [I3]
//   ④ 読む表の行で、付録から 1 度も指されないものがあれば落ちる [I4]
//   ⑤ 拾い方が 0 個を拾ったら落ちる                      [I5]
//   ⑥ 置き場の鍵でない名前の一覧（理由つき）が、コードからなくなったら落ちる [I6]
//   書き方の決まり（列・見出し・コードの名前を読む表に書かない）[I7]
//   検査の道具そのものの確かめ（拾い方・書き方の読み取り）       [X1〜]
//   わざと崩した入力が落ちる                               [M1〜]

// テストは web/ の中で動かす（vitest の作業場所）。リポジトリの根は 1 つ上。
const root = `${resolve(process.cwd(), '..').replaceAll('\\', '/')}/`
const read = (rel: string) => readFileSync(`${root}${rel}`, 'utf8')

// ---------------------------------------------------------------------
// 置き場の鍵でない名前の一覧（機能定義書「検査がコードから拾う名前」：理由つき。コードからなくなったら ⑥ で落ちる）
// ---------------------------------------------------------------------
export const NOT_STORAGE_KEYS: Record<string, string> = {
  'raisechat:': '頭の部分だけ（tabMemory.ts が、種類と人の番号を足して、名前を作るための材料。それだけでは置き場の鍵ではない）',
  'raisechat:unauthenticated': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:invite-create-settled': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:drafts-changed': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:local-message-changes': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:outbox': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:workspaces-changed': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:edit-gone': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:edit-save': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'raisechat:tab-probe': '書けるかを試して、すぐ消す鍵（中身は何も残らない）',
}

// ---------------------------------------------------------------------
// コードから名前を拾う（機能定義書「検査がコードから拾う名前」）
// ---------------------------------------------------------------------

export type Code = {
  // 'users'（表）と 'users.id'（列）。
  db: Set<string>
  // 鍵の頭を付けたあとの形（例：raisechat:login:fail:{）。
  redis: string[]
  // raisechat:・raisechat. で始まる文字列（置き場の鍵でない名前も、まだ外す前）。
  browserRaw: string[]
  cookies: string[]
}

type SqlFile = { name: string; text: string }

// DB：各ファイルの「上げるとき」（-- +goose Up から -- +goose Down の前まで）を、ファイルの番号の順に当てる。
// CREATE TABLE の表と列・ADD COLUMN の列を足し、DROP TABLE・DROP COLUMN で消したものを引く。
export function extractDb(files: SqlFile[]): Set<string> {
  const cols = new Map<string, Set<string>>()
  const ordered = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const f of ordered) {
    const upStart = f.text.indexOf('-- +goose Up')
    const downStart = f.text.indexOf('-- +goose Down')
    let up = f.text.slice(upStart === -1 ? 0 : upStart + '-- +goose Up'.length, downStart === -1 ? undefined : downStart)
    if (upStart !== -1 && downStart !== -1 && downStart < upStart) {
      up = ''
    }
    // コメント（-- から行の終わり）を取る。
    up = up.replace(/--[^\n]*/g, '')
    type Ev = { at: number; run: () => void }
    const events: Ev[] = []
    const unq = (s: string) => s.replace(/"/g, '').toLowerCase()

    for (const m of up.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w.]+"?)\s*\(/gi)) {
      const table = unq(m[1] ?? '')
      const open = (m.index ?? 0) + m[0].length
      const body = balanced(up, open)
      events.push({
        at: m.index ?? 0,
        run: () => {
          const set = cols.get(table) ?? new Set<string>()
          cols.set(table, set)
          for (const item of splitTop(body)) {
            const first = item.trim().split(/\s+/)[0] ?? ''
            if (first === '' || /^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|EXCLUDE|LIKE)$/i.test(first)) {
              continue
            }
            set.add(unq(first))
          }
        },
      })
    }
    for (const m of up.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?("?[\w.]+"?)\s+([^;]*);/gi)) {
      const table = unq(m[1] ?? '')
      const actions = splitTop(m[2] ?? '')
      events.push({
        at: m.index ?? 0,
        run: () => {
          const set = cols.get(table) ?? new Set<string>()
          cols.set(table, set)
          // PostgreSQL では ADD・DROP のあとの COLUMN は省ける。CONSTRAINT など、列でないものは外す。
          const notColumn = /^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE|IF)$/i
          for (const a of actions) {
            const add = /^\s*ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("?\w+"?)/i.exec(a)
            if (add !== null && !notColumn.test(unq(add[1] ?? ''))) {
              set.add(unq(add[1] ?? ''))
            }
            const drop = /^\s*DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?("?\w+"?)/i.exec(a)
            if (drop !== null && !notColumn.test(unq(drop[1] ?? ''))) {
              set.delete(unq(drop[1] ?? ''))
            }
            // 列の名前を変える（RENAME [COLUMN] 古い TO 新しい）。古い名前を消し、新しい名前を足す。
            const renameCol = /^\s*RENAME\s+(?:COLUMN\s+)?("?\w+"?)\s+TO\s+("?\w+"?)/i.exec(a)
            if (renameCol !== null && !/^(CONSTRAINT|TO)$/i.test(unq(renameCol[1] ?? ''))) {
              set.delete(unq(renameCol[1] ?? ''))
              set.add(unq(renameCol[2] ?? ''))
            }
            // 表の名前を変える（RENAME TO 新しい）。列ごと新しい名前へ移す。
            const renameTable = /^\s*RENAME\s+TO\s+("?\w+"?)/i.exec(a)
            if (renameTable !== null) {
              cols.delete(table)
              cols.set(unq(renameTable[1] ?? ''), set)
            }
          }
        },
      })
    }
    for (const m of up.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([^;]*);/gi)) {
      const names = (m[1] ?? '').split(',').map((s) => unq(s.replace(/\s+(CASCADE|RESTRICT)\s*$/i, '').trim()))
      events.push({
        at: m.index ?? 0,
        run: () => {
          for (const n of names) {
            cols.delete(n)
          }
        },
      })
    }
    events.sort((a, b) => a.at - b.at)
    for (const e of events) {
      e.run()
    }
  }
  const out = new Set<string>()
  for (const [t, set] of cols) {
    out.add(t)
    for (const c of set) {
      out.add(`${t}.${c}`)
    }
  }
  return out
}

// text の open 番目（開き括弧の次）から、対応する閉じ括弧の手前までを返す。
function balanced(text: string, open: number): string {
  let depth = 1
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') {
      depth++
    } else if (text[i] === ')') {
      depth--
      if (depth === 0) {
        return text.slice(open, i)
      }
    }
  }
  return text.slice(open)
}

// 一番外側のコンマだけで分ける（括弧の中のコンマは分けない）。
function splitTop(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '(' || ch === '[') {
      depth++
    } else if (ch === ')' || ch === ']') {
      depth--
    }
    if (ch === ',' && depth === 0) {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

// Redis：テスト以外の .go で、鍵の頭を付ける prefix + "…" の文字列。
export function extractRedis(goSources: string[]): string[] {
  const all = goSources.join('\n')
  const head = /DefaultRedisPrefix\s*=\s*"([^"]*)"/.exec(all)?.[1] ?? ''
  const out: string[] = []
  for (const m of all.matchAll(/\bprefix\s*\+\s*"([^"]*)"/g)) {
    out.push(head + (m[1] ?? ''))
  }
  return out
}

// ブラウザ：テスト以外の .ts・.tsx の、raisechat:・raisechat. で始まる文字列（'…'・"…"・`…`）の、変わる所（${）の手前まで。
export function extractBrowser(sources: string[]): string[] {
  const out: string[] = []
  for (const text of sources) {
    for (const m of text.matchAll(/(['"`])(raisechat[:.][^'"`$]*)(?:\$\{|\1)/g)) {
      out.push(m[2] ?? '')
    }
  }
  return out
}

// Cookie：テスト以外の .go で、名前が CookieName で終わる定数の文字列。
export function extractCookies(goSources: string[]): string[] {
  const out: string[] = []
  for (const m of goSources.join('\n').matchAll(/\b\w*CookieName\s*=\s*"([^"]+)"/g)) {
    out.push(m[1] ?? '')
  }
  return out
}

function walk(dir: string, accept: (rel: string, name: string) => boolean, rel = ''): string[] {
  const out: string[] = []
  for (const name of readdirSync(`${dir}${rel}`)) {
    const r = rel === '' ? name : `${rel}/${name}`
    if (statSync(`${dir}${r}`).isDirectory()) {
      if (name === 'node_modules') {
        continue
      }
      out.push(...walk(dir, accept, r))
    } else if (accept(r, name)) {
      out.push(r)
    }
  }
  return out
}

// 本物のコードから拾う。
function loadRealCode(): Code {
  const migDir = `${root}server/internal/db/migrations/`
  const files = readdirSync(migDir)
    .filter((n) => n.endsWith('.sql'))
    .map((n) => ({ name: n, text: readFileSync(`${migDir}${n}`, 'utf8') }))
  // サーバーのテスト以外の .go。testredis・testlog は、テストの手伝いだけの部品（本番では動かない）なので入れない。
  const goDir = `${root}server/internal/`
  const goFiles = walk(
    goDir,
    (r, n) => n.endsWith('.go') && !n.endsWith('_test.go') && !r.startsWith('testredis/') && !r.startsWith('testlog/'),
  ).map((r) => readFileSync(`${goDir}${r}`, 'utf8'))
  // 画面のテスト以外の .ts・.tsx（web/src/test/ の中も、テストの道具なので入れない）。
  const webDir = `${root}web/src/`
  const webFiles = walk(
    webDir,
    (r, n) => /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) && !r.startsWith('test/'),
  ).map((r) => readFileSync(`${webDir}${r}`, 'utf8'))
  return {
    db: extractDb(files),
    redis: extractRedis(goFiles),
    browserRaw: extractBrowser(webFiles),
    cookies: extractCookies(goFiles),
  }
}

// ---------------------------------------------------------------------
// 本文（プライバシーポリシー）から読む
// ---------------------------------------------------------------------

// サーバーの記録（Q-375）・サーバーのメモリー（操作の回数。Q-736）は、コードから拾う名前がないので、名前の突き合わせをしない（置き場（ファイル）と同じ）。
const SECTIONS = ['DB', 'Redis', 'サーバーのメモリー', '置き場（ファイル）', 'Cookie', 'サーバーの記録', 'ブラウザ（localStorage）', 'ブラウザ（sessionStorage）'] as const
type Section = (typeof SECTIONS)[number]

type Line = { section: Section; raw: string; names: string[]; ref: string | null }

type Parsed = {
  readRows: string[]
  lines: Line[]
  format: string[]
}

export function parseInventory(text: string): Parsed {
  const format: string[] = []
  const rows = text.split('\n')

  // ① 読む表：見出し「持っている情報の一覧」のすぐ下の表 1 つ。
  const readRows: string[] = []
  const h = rows.findIndex((l) => l.trim() === '## 持っている情報の一覧')
  if (h === -1) {
    format.push('見出し「持っている情報の一覧」がない')
  } else {
    let i = h + 1
    while (i < rows.length && rows[i]?.trim() === '') {
      i++
    }
    if (!(rows[i] ?? '').startsWith('|')) {
      format.push('見出し「持っている情報の一覧」のすぐ下が表でない')
    } else {
      const table: string[] = []
      while (i < rows.length && (rows[i] ?? '').startsWith('|')) {
        table.push(rows[i] ?? '')
        i++
      }
      const cells = (l: string) =>
        l
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim())
      const header = cells(table[0] ?? '')
      if (header.join('/') !== '何を/中身/使う目的/いつまで持つか') {
        format.push(`読む表の列が「何を」「中身」「使う目的」「いつまで持つか」の 4 つでない（${header.join('・')}）`)
      }
      for (const r of table.slice(2)) {
        const c = cells(r)
        if (c.length !== 4) {
          format.push(`読む表の行が 4 列でない：${r}`)
        }
        if (r.includes('`')) {
          format.push(`読む表に、コードの名前（\`…\`）が書いてある：${r}`)
        }
        readRows.push(c[0] ?? '')
      }
    }
  }

  // ② 付録：ページの一番下の見出し「付録：細かい一覧」の下に、置き場所ごとの小見出しと箇条書き。
  const lines: Line[] = []
  const a = rows.findIndex((l) => l.trim() === '## 付録：細かい一覧')
  if (a === -1) {
    format.push('見出し「付録：細かい一覧」がない')
    return { readRows, lines, format }
  }
  if (rows.slice(a + 1).some((l) => /^## /.test(l))) {
    format.push('「付録：細かい一覧」が、ページの一番下の見出しでない（あとに ## の見出しがある）')
  }
  const found = new Set<string>()
  let section: Section | null = null
  for (const l of rows.slice(a + 1)) {
    const sub = /^### (.+)$/.exec(l)
    if (sub !== null) {
      const name = (sub[1] ?? '').trim()
      if ((SECTIONS as readonly string[]).includes(name)) {
        section = name as Section
        found.add(name)
      } else {
        section = null
        format.push(`付録の小見出し「${name}」が、決まった 8 つのどれでもない`)
      }
      continue
    }
    if (!l.startsWith('- ')) {
      continue
    }
    if (section === null) {
      format.push(`付録の箇条書きが、小見出しの下にない：${l}`)
      continue
    }
    const ref = /（一覧の「([^」]+)」）\s*$/.exec(l)?.[1] ?? null
    let names: string[] = []
    if (section === 'DB') {
      const m = /^- `([^`]+)`（([^）]*)）：/.exec(l)
      if (m === null) {
        format.push(`DB の行が「\`表\`（\`列\`・…）：」の形でない：${l}`)
      } else {
        const table = m[1] ?? ''
        names = [table, ...[...(m[2] ?? '').matchAll(/`([^`]+)`/g)].map((c) => `${table}.${c[1] ?? ''}`)]
      }
    } else if (section === 'Cookie') {
      const m = /^- ((?:`[^`]+`・?)+)：/.exec(l)
      if (m === null) {
        format.push(`Cookie の行が「\`名前\`：」の形でない：${l}`)
      } else {
        names = [...(m[1] ?? '').matchAll(/`([^`]+)`/g)].map((c) => c[1] ?? '')
      }
    } else if (section !== '置き場（ファイル）' && section !== 'サーバーの記録' && section !== 'サーバーのメモリー') {
      const m = /^- `([^`]+)`：/.exec(l)
      if (m === null) {
        format.push(`${section} の行が「\`名前\`：」の形でない：${l}`)
      } else {
        names = [m[1] ?? '']
      }
    }
    lines.push({ section, raw: l, names, ref })
  }
  for (const s of SECTIONS) {
    if (!found.has(s)) {
      format.push(`付録に小見出し「${s}」がない`)
    }
  }
  return { readRows, lines, format }
}

// ---------------------------------------------------------------------
// 突き合わせ
// ---------------------------------------------------------------------

export type Report = {
  // ① コードにあって付録にない
  missingInAppendix: string[]
  // ② 付録にあってコードにない
  staleInAppendix: string[]
  // ③ 付録の行の「（一覧の「〇〇」）」が、ないか・読む表にない
  badReference: string[]
  // ④ 読む表の行で、付録から指されないもの
  unreferencedRows: string[]
  // ⑤ 拾い方が 0 個を拾った
  zeroPick: string[]
  // ⑥ 置き場の鍵でない名前の一覧に、コードにない名前がある
  staleExclusions: string[]
  // 書き方の崩れ
  format: string[]
}

export function checkInventory(policyText: string, code: Code, exclusions: Record<string, string> = NOT_STORAGE_KEYS): Report {
  const p = parseInventory(policyText)
  const report: Report = {
    missingInAppendix: [],
    staleInAppendix: [],
    badReference: [],
    unreferencedRows: [],
    zeroPick: [],
    staleExclusions: [],
    format: [...p.format],
  }
  const names = (s: Section) => p.lines.filter((l) => l.section === s).flatMap((l) => l.names)

  // ⑤ 拾い方が 0 個
  if (code.db.size === 0) {
    report.zeroPick.push('DB')
  }
  if (code.redis.length === 0) {
    report.zeroPick.push('Redis')
  }
  if (code.browserRaw.length === 0) {
    report.zeroPick.push('ブラウザ')
  }
  if (code.cookies.length === 0) {
    report.zeroPick.push('Cookie')
  }

  // ⑥ 一覧の名前が、コードからなくなった
  for (const name of Object.keys(exclusions)) {
    if (!code.browserRaw.includes(name)) {
      report.staleExclusions.push(name)
    }
  }
  const browserCode = [...new Set(code.browserRaw.filter((n) => !(n in exclusions)))]

  // ①②
  const dbApp = new Set(names('DB'))
  for (const n of code.db) {
    if (!dbApp.has(n)) {
      report.missingInAppendix.push(`DB ${n}`)
    }
  }
  for (const n of dbApp) {
    if (!code.db.has(n)) {
      report.staleInAppendix.push(`DB ${n}`)
    }
  }
  const redisApp = names('Redis')
  for (const k of code.redis) {
    if (!redisApp.some((n) => n.startsWith(k))) {
      report.missingInAppendix.push(`Redis ${k}`)
    }
  }
  for (const n of redisApp) {
    if (!code.redis.some((k) => n.startsWith(k))) {
      report.staleInAppendix.push(`Redis ${n}`)
    }
  }
  const browserApp = [...names('ブラウザ（localStorage）'), ...names('ブラウザ（sessionStorage）')]
  for (const n of browserCode) {
    if (!browserApp.includes(n)) {
      report.missingInAppendix.push(`ブラウザ ${n}`)
    }
  }
  for (const n of browserApp) {
    if (!browserCode.includes(n)) {
      report.staleInAppendix.push(`ブラウザ ${n}`)
    }
  }
  const cookieApp = names('Cookie')
  for (const n of code.cookies) {
    if (!cookieApp.includes(n)) {
      report.missingInAppendix.push(`Cookie ${n}`)
    }
  }
  for (const n of cookieApp) {
    if (!code.cookies.includes(n)) {
      report.staleInAppendix.push(`Cookie ${n}`)
    }
  }

  // ③④
  const rowSet = new Set(p.readRows)
  const referenced = new Set<string>()
  for (const l of p.lines) {
    if (l.ref === null) {
      report.badReference.push(`（一覧の「…」）がない：${l.raw.slice(0, 40)}`)
    } else if (!rowSet.has(l.ref)) {
      report.badReference.push(`読む表にない「${l.ref}」：${l.raw.slice(0, 40)}`)
    } else {
      referenced.add(l.ref)
    }
  }
  for (const r of p.readRows) {
    if (!referenced.has(r)) {
      report.unreferencedRows.push(r)
    }
  }
  return report
}

// 前の結果になかった問題だけを数える（本物の本文が今どういう状態でも、わざと崩した分だけを見るため）。
function added(before: Report, after: Report): Report {
  const out = {} as Report
  for (const k of Object.keys(after) as (keyof Report)[]) {
    out[k] = after[k].filter((x) => !before[k].includes(x))
  }
  return out
}

// ---------------------------------------------------------------------
// 本物に当てる
// ---------------------------------------------------------------------

const realPolicy = read('docs/privacy-policy.md')
const realCode = loadRealCode()
const realReport = checkInventory(realPolicy, realCode)

describe('本物の本文と本物のコードを突き合わせる（A-20・Q-366・Q-369）', () => {
  it('[I1] ① コードから拾った名前（DB の表と列・Redis の鍵・ブラウザの鍵・Cookie）が、全部付録にある', () => {
    expect(realReport.missingInAppendix, '付録（docs/privacy-policy.md の「付録：細かい一覧」）に足す').toEqual([])
  })

  it('[I2] ② 付録にあってコードにない名前（古い行）がない', () => {
    expect(realReport.staleInAppendix, '付録から消す').toEqual([])
  })

  it('[I3] ③ 付録の各行の「（一覧の「〇〇」）」が、読む表の「何を」のどれかに当たる', () => {
    expect(realReport.badReference).toEqual([])
  })

  it('[I4] ④ 読む表の行で、付録から 1 度も指されないものがない', () => {
    expect(realReport.unreferencedRows).toEqual([])
  })

  it('[I5] ⑤ 拾い方が 0 個を拾っていない（DB・Redis・ブラウザ・Cookie のどれも 1 つ以上）', () => {
    expect(realReport.zeroPick).toEqual([])
  })

  it('[I6] ⑥ 置き場の鍵でない名前の一覧は、どの名前も今のコードにある（古い例外を残さない）。どの名前にも理由がある', () => {
    expect(realReport.staleExclusions).toEqual([])
    for (const [name, reason] of Object.entries(NOT_STORAGE_KEYS)) {
      expect(reason.trim().length, `${name} の理由が空`).toBeGreaterThan(0)
    }
  })

  it('[I8] ブラウザに置く仕組みを使うファイルは、どれも拾える形の鍵（raisechat: ・raisechat. で始まる文字）を持つ。Cookie・IndexedDB を画面から使わない（PR 前のレビュー）', () => {
    // 鍵を変数で組み立てる・別の名前で書くと、拾い方（extractBrowser）をすり抜けて、付録に書き漏れても落ちない。
    // そこで、置き場を使うファイルの側から数え、鍵を拾えないファイルがあれば落とす。
    const webDir = `${root}web/src/`
    const users = walk(webDir, (r, n) => /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) && !r.startsWith('test/')).filter((r) =>
      /\b(localStorage|sessionStorage|document\.cookie|indexedDB)\b/.test(readFileSync(`${webDir}${r}`, 'utf8')),
    )
    expect(users.length, '拾い方が壊れて 0 個になっていない').toBeGreaterThan(5)
    const noKey = users.filter((r) => extractBrowser([readFileSync(`${webDir}${r}`, 'utf8')]).length === 0)
    expect(noKey, '鍵を raisechat: ・raisechat. で始まる文字で書き、付録に足す').toEqual([])
    const otherStores = users.filter((r) => /\b(document\.cookie|indexedDB)\b/.test(readFileSync(`${webDir}${r}`, 'utf8')))
    expect(otherStores, '画面から Cookie・IndexedDB を使うなら、付録と拾い方に足す').toEqual([])
  })

  it('[I9] Redis を使う .go のファイルは、どれも拾える形の鍵（prefix + "…"）を持つ（PR 前のレビュー）', () => {
    // 鍵を別の名前の変数・fmt.Sprintf で作ると、拾い方（extractRedis）をすり抜ける。使う側のファイルから数える。
    // 鍵を持たなくてよいファイルは、理由つきでここに書く。
    const noKeyAllowed: Record<string, string> = {
      'redisconn/redisconn.go': 'つなぐだけの部品（鍵を読み書きしない）',
      'redisconn/liblog.go': 'Redis の部品が自分で書く知らせの、書き先を替えるだけ（鍵を読み書きしない）',
    }
    const goDir = `${root}server/internal/`
    const users = walk(
      goDir,
      (r, n) => n.endsWith('.go') && !n.endsWith('_test.go') && !r.startsWith('testredis/') && !r.startsWith('testlog/'),
    ).filter((r) => readFileSync(`${goDir}${r}`, 'utf8').includes('github.com/redis/go-redis'))
    expect(users.length, '拾い方が壊れて 0 個になっていない').toBeGreaterThan(0)
    const noKey = users.filter((r) => noKeyAllowed[r] === undefined && extractRedis([readFileSync(`${goDir}${r}`, 'utf8')]).length === 0)
    expect(noKey, '鍵は prefix + "…" の形で書き、付録に足す（または理由を書いて上の一覧に入れる）').toEqual([])
    expect(Object.keys(noKeyAllowed).filter((r) => !users.includes(r)), '一覧の古い行を消す').toEqual([])
  })

  it('[I10] サーバーが作る Cookie の名前は、どれも …CookieName の定数か、それを返す cookieName() から取る（PR 前のレビュー）', () => {
    // 名前を文字で直に書くと、拾い方（extractCookies）をすり抜けて、付録に書き漏れても落ちない。
    const goDir = `${root}server/internal/`
    const files = walk(goDir, (_r, n) => n.endsWith('.go') && !n.endsWith('_test.go'))
    const names: string[] = []
    for (const r of files) {
      const text = readFileSync(`${goDir}${r}`, 'utf8')
      for (const m of text.matchAll(/&http\.Cookie\{[^}]*?\bName:\s*([^,\n]+)/g)) {
        names.push(`${r}: ${(m[1] ?? '').trim()}`)
      }
    }
    expect(names.length, '拾い方が壊れて 0 個になっていない').toBeGreaterThan(0)
    expect(names.filter((n) => !/: (?:\w+\.)?(?:cookieName\(\)|\w*CookieName)$/.test(n)), 'Cookie の名前は …CookieName の定数で書き、付録に足す').toEqual([])
  })

  it('[I7] 書き方：読む表は 4 列（何を・中身・使う目的・いつまで持つか）でコードの名前がなく、付録は一番下で 8 つの小見出しがそろい、行の形が合っている', () => {
    expect(realReport.format).toEqual([])
  })

  it('[I8] 本物のコードから、名前が拾えている（今の数の下限：表 10 以上・Redis 3・Cookie 2・ブラウザ 5 以上）', () => {
    expect([...realCode.db].filter((n) => !n.includes('.')).length).toBeGreaterThanOrEqual(10)
    expect(realCode.redis.length).toBeGreaterThanOrEqual(3)
    expect(realCode.cookies).toEqual(expect.arrayContaining(['raisechat_session', '__Host-raisechat_session']))
    expect(realCode.browserRaw.filter((n) => !(n in NOT_STORAGE_KEYS)).length).toBeGreaterThanOrEqual(5)
  })
})

// ---------------------------------------------------------------------
// 検査の道具（拾い方・読み取り）が、決まりどおりか
// ---------------------------------------------------------------------

describe('DB の名前の拾い方（上げるとき・番号の順・消したものを引く）', () => {
  const f = (name: string, up: string, down = '') => ({ name, text: `-- +goose Up\n${up}\n-- +goose Down\n${down}\n` })

  it('[X1] CREATE TABLE の表と列を拾う（制約の行・コメントは列でない）', () => {
    const s = extractDb([
      f(
        '00001_a.sql',
        `CREATE TABLE users (\n  id bigint PRIMARY KEY, -- 番号\n  login_id text NOT NULL CHECK (login_id ~ '^[a-z]{3,20}$'),\n  created_at timestamptz NOT NULL DEFAULT now(),\n  UNIQUE (login_id),\n  CONSTRAINT x CHECK (id > 0)\n);`,
      ),
    ])
    expect([...s].sort()).toEqual(['users', 'users.created_at', 'users.id', 'users.login_id'])
  })

  it('[X2] ADD COLUMN の列を足し、DROP COLUMN の列を引く', () => {
    const s = extractDb([
      f('00001_a.sql', 'CREATE TABLE t (id bigint);'),
      f('00002_b.sql', 'ALTER TABLE t ADD COLUMN x text, ADD COLUMN y bigint[] NOT NULL DEFAULT \'{}\';'),
      f('00003_c.sql', 'ALTER TABLE t DROP COLUMN x;'),
    ])
    expect([...s].sort()).toEqual(['t', 't.id', 't.y'])
  })

  it('[X3] DROP TABLE で、表とその列を引く', () => {
    const s = extractDb([f('00001_a.sql', 'CREATE TABLE t (id bigint);\nCREATE TABLE u (id bigint);'), f('00002_b.sql', 'DROP TABLE t;')])
    expect([...s].sort()).toEqual(['u', 'u.id'])
  })

  it('[X3b] COLUMN を省いた ADD・DROP も拾い、ADD CONSTRAINT などは列にしない（PR 前のレビュー）', () => {
    const s = extractDb([
      f('00001_a.sql', 'CREATE TABLE t (id bigint, old text);'),
      f('00002_b.sql', 'ALTER TABLE t ADD x text, ADD CONSTRAINT c CHECK (true), ADD UNIQUE (id), DROP old;'),
    ])
    expect([...s].sort()).toEqual(['t', 't.id', 't.x'])
  })

  it('[X3c] 列・表の名前を変える（RENAME）と、古い名前を消して新しい名前を拾う。RENAME CONSTRAINT は列にしない', () => {
    const s = extractDb([
      f('00001_a.sql', 'CREATE TABLE t (id bigint, a text);'),
      f('00002_b.sql', 'ALTER TABLE t RENAME COLUMN a TO b;\nALTER TABLE t RENAME CONSTRAINT k TO k2;\nALTER TABLE t RENAME TO u;'),
    ])
    expect([...s].sort()).toEqual(['u', 'u.b', 'u.id'])
  })

  it('[X4] 下げるとき（-- +goose Down のあと）の CREATE TABLE・ADD COLUMN は数えない', () => {
    const s = extractDb([
      f('00001_a.sql', 'CREATE TABLE t (id bigint);', 'CREATE TABLE gone (id bigint);\nALTER TABLE t ADD COLUMN back text;'),
    ])
    expect([...s].sort()).toEqual(['t', 't.id'])
  })

  it('[X5] ファイルの番号の順に当てる（渡す順が逆でも、先に作って、あとで消した列は残らない）', () => {
    const s = extractDb([f('00002_b.sql', 'ALTER TABLE t DROP COLUMN x;'), f('00001_a.sql', 'CREATE TABLE t (id bigint, x text);')])
    expect([...s].sort()).toEqual(['t', 't.id'])
  })

  it('[X6] 同じファイルの中も、書いた順に当てる（作って、すぐ消した表は残らない）', () => {
    const s = extractDb([f('00001_a.sql', 'CREATE TABLE t (id bigint);\nDROP TABLE t;')])
    expect([...s]).toEqual([])
  })

  it('[X7] 本物の DB の変更からは、00006 で消した login_failures が出てこず、00012 で足した conversation_members.opened_dm は出てくる', () => {
    expect(realCode.db.has('login_failures')).toBe(false)
    expect([...realCode.db].some((n) => n.startsWith('login_failures.'))).toBe(false)
    expect(realCode.db.has('conversation_members.opened_dm')).toBe(true)
  })
})

describe('Redis・ブラウザ・Cookie の名前の拾い方', () => {
  it('[X8] Redis：鍵の頭（DefaultRedisPrefix）を付けた、prefix + "…" の文字列を拾う。ほかの文字列の足し算は拾わない', () => {
    const go = [
      'const DefaultRedisPrefix = "raisechat:"',
      'func k(f *F, id string) string { return f.prefix + "login:fail:{" + id + "}" }',
      'x := id + "}" + other',
    ]
    expect(extractRedis(go)).toEqual(['raisechat:login:fail:{'])
  })

  it("[X9] ブラウザ：raisechat: / raisechat. で始まる文字列を、変わる所（${）の手前まで拾う（'…'・\"…\"・`…`）", () => {
    const ts = [
      "const a = 'raisechat:one'",
      'const b = `raisechat:two:${id}:${x}`',
      'const c = "raisechat.three."',
      "const d = 'otherchat:no'",
      'const e = `raisechat.four.${id}`',
    ]
    expect(extractBrowser(ts)).toEqual(['raisechat:one', 'raisechat:two:', 'raisechat.three.', 'raisechat.four.'])
  })

  it('[X10] Cookie：名前が CookieName で終わる定数の文字列を拾う', () => {
    const go = ['const (\n  sessionCookieName       = "raisechat_session"\n  secureSessionCookieName = "__Host-raisechat_session"\n  other = "x"\n)']
    expect(extractCookies(go)).toEqual(['raisechat_session', '__Host-raisechat_session'])
  })
})

describe('付録の読み取り（書き方：機能定義書「持っている情報の表の書き方」）', () => {
  it('[X11] 本物の付録から、8 つの小見出しの行を読む。DB は 1 行に 1 つの表と全部の列、Cookie は名前をいくつも', () => {
    const p = parseInventory(realPolicy)
    expect(p.format).toEqual([])
    const bySection = (s: Section) => p.lines.filter((l) => l.section === s)
    for (const s of SECTIONS) {
      expect(bySection(s).length, s).toBeGreaterThan(0)
    }
    const users = bySection('DB').find((l) => l.names[0] === 'users')
    expect(users?.names).toContain('users.password_hash')
    expect(users?.names).toContain('users.avatar_upload_id')
    expect(bySection('Cookie')[0]?.names).toEqual(['raisechat_session', '__Host-raisechat_session'])
    expect(bySection('Redis').map((l) => l.names[0])).toContain('raisechat:login:fail:{ユーザー ID}')
    expect(bySection('ブラウザ（localStorage）').map((l) => l.names[0])).toContain('raisechat:last-place:')
    // 置き場（ファイル）は、名前を突き合わせない。
    expect(bySection('置き場（ファイル）').every((l) => l.names.length === 0)).toBe(true)
  })

  it('[X12] 本物の読む表の「何を」を読む（8 行ほど。付録の（一覧の「〇〇」）の元）', () => {
    const p = parseInventory(realPolicy)
    expect(p.readRows.length).toBeGreaterThanOrEqual(5)
    expect(p.readRows).toContain('アカウントとプロフィール')
    expect(p.readRows).toContain('ブラウザに置くもの')
  })

  it('[X13] 付録の行の最後の（一覧の「〇〇」）を読む。行の途中のかっこは無視する', () => {
    const p = parseInventory(realPolicy)
    const line = p.lines.find((l) => l.names[0] === 'sessions')
    expect(line?.ref).toBe('ログインの札')
  })
})

// ---------------------------------------------------------------------
// 検査そのものが、正しく通るときは通ること（いつも落ちる検査でないこと）
// ---------------------------------------------------------------------

const smallPolicy = [
  '# ポリシー',
  '',
  '## 持っている情報の一覧',
  '',
  '| 何を | 中身 | 使う目的 | いつまで持つか |',
  '| --- | --- | --- | --- |',
  '| アカウント | 名前 | 1 | ある間 |',
  '| ブラウザに置くもの | 書きかけ | 2 | 閉じるまで |',
  '',
  '## 付録：細かい一覧',
  '',
  '### DB',
  '',
  '- `users`（`id`・`name`）：アカウント。使う目的：1。いつまで：ある間（一覧の「アカウント」）',
  '',
  '### Redis',
  '',
  '- `raisechat:login:fail:{ユーザー ID}`：回数。使う目的：4。いつまで：1 時間（一覧の「アカウント」）',
  '',
  '### サーバーのメモリー',
  '',
  '- 操作の回数：人の番号ごとの回数。使う目的：5。いつまで：1 時間（一覧の「アカウント」）',
  '',
  '### 置き場（ファイル）',
  '',
  '- 添付：ファイル。使う目的：2。いつまで：ある間（一覧の「アカウント」）',
  '',
  '### Cookie',
  '',
  '- `sess`・`__Host-sess`：札。使う目的：1。いつまで：30 日（一覧の「アカウント」）',
  '',
  '### サーバーの記録',
  '',
  '- サーバーの記録：道と時刻。使う目的：5。いつまで：7 日（一覧の「アカウント」）',
  '',
  '### ブラウザ（localStorage）',
  '',
  '- `raisechat:last:`：場所。使う目的：2。いつまで：消すまで（一覧の「ブラウザに置くもの」）',
  '',
  '### ブラウザ（sessionStorage）',
  '',
  '- `raisechat:draft:`：書きかけ。使う目的：2。いつまで：閉じるまで（一覧の「ブラウザに置くもの」）',
  '',
].join('\n')

const smallCode = (): Code => ({
  db: new Set(['users', 'users.id', 'users.name']),
  redis: ['raisechat:login:fail:{'],
  browserRaw: ['raisechat:last:', 'raisechat:draft:', 'raisechat:event'],
  cookies: ['sess', '__Host-sess'],
})
const smallExclusions = { 'raisechat:event': 'ページの中の知らせの名前' }

describe('検査の道具そのもの', () => {
  it('[X14] 書き漏れも古い行もない小さな本文とコードなら、どの問題も 0 件（検査はいつも落ちるわけではない）', () => {
    const r = checkInventory(smallPolicy, smallCode(), smallExclusions)
    expect(r).toEqual({
      missingInAppendix: [],
      staleInAppendix: [],
      badReference: [],
      unreferencedRows: [],
      zeroPick: [],
      staleExclusions: [],
      format: [],
    })
  })
})

// ---------------------------------------------------------------------
// わざと崩した入力を渡して、検査が落ちる（検査が本当に効くかを確かめる）
// ---------------------------------------------------------------------

describe('わざと崩した入力で、検査が落ちる（本物の本文・本物のコードを 1 か所だけ崩す）', () => {
  const dropLine = (text: string, needle: string) =>
    text
      .split('\n')
      .filter((l) => !l.includes(needle))
      .join('\n')

  it('[M1] ① 付録から 1 行（reactions）を消すと、その表と全部の列が「付録にない」で落ちる', () => {
    const r = added(realReport, checkInventory(dropLine(realPolicy, '- `reactions`（'), realCode))
    expect(r.missingInAppendix).toEqual(expect.arrayContaining(['DB reactions', 'DB reactions.emoji', 'DB reactions.message_id']))
  })

  it('[M2] ① DB の変更に列を 1 つ足した文（ALTER TABLE users ADD COLUMN extra_x）を渡すと、その列が「付録にない」で落ちる', () => {
    const migDir = `${root}server/internal/db/migrations/`
    const files = readdirSync(migDir)
      .filter((n) => n.endsWith('.sql'))
      .map((n) => ({ name: n, text: readFileSync(`${migDir}${n}`, 'utf8') }))
    files.push({ name: '99999_extra.sql', text: '-- +goose Up\nALTER TABLE users ADD COLUMN extra_x text;\n-- +goose Down\nALTER TABLE users DROP COLUMN extra_x;\n' })
    const r = added(realReport, checkInventory(realPolicy, { ...realCode, db: extractDb(files) }))
    expect(r.missingInAppendix).toEqual(['DB users.extra_x'])
  })

  it('[M3] ① 新しい表を作る DB の変更を渡すと、その表と列が「付録にない」で落ちる', () => {
    const db = new Set(realCode.db)
    for (const n of extractDb([{ name: '99999_new.sql', text: '-- +goose Up\nCREATE TABLE brand_new (id bigint, secret text);\n-- +goose Down\nDROP TABLE brand_new;\n' }])) {
      db.add(n)
    }
    const r = added(realReport, checkInventory(realPolicy, { ...realCode, db }))
    expect(r.missingInAppendix).toEqual(['DB brand_new', 'DB brand_new.id', 'DB brand_new.secret'])
  })

  it('[M4] ② 付録の DB の行に、コードにない列を 1 つ足すと、「付録にあってコードにない」で落ちる', () => {
    const text = realPolicy.replace('- `users`（`id`・', '- `users`（`ghost_col`・`id`・')
    expect(text).not.toBe(realPolicy)
    const r = added(realReport, checkInventory(text, realCode))
    expect(r.staleInAppendix).toEqual(['DB users.ghost_col'])
  })

  it('[M5] ② コードにない表の行を付録に足すと落ちる', () => {
    const text = realPolicy.replace('### Redis', '- `ghost_table`（`id`）：ない表。使う目的：2。いつまで：ずっと（一覧の「書いたもの」）\n\n### Redis')
    const r = added(realReport, checkInventory(text, realCode))
    expect(r.staleInAppendix).toEqual(['DB ghost_table', 'DB ghost_table.id'])
  })

  it('[M6] ② DB の変更で列を消した（DROP COLUMN）のに付録に残っていると落ちる。表を消した（DROP TABLE）ときも落ちる', () => {
    const migDir = `${root}server/internal/db/migrations/`
    const files = readdirSync(migDir)
      .filter((n) => n.endsWith('.sql'))
      .map((n) => ({ name: n, text: readFileSync(`${migDir}${n}`, 'utf8') }))
    const dropCol = [...files, { name: '99998_d.sql', text: '-- +goose Up\nALTER TABLE users DROP COLUMN status_text;\n-- +goose Down\n' }]
    const r1 = added(realReport, checkInventory(realPolicy, { ...realCode, db: extractDb(dropCol) }))
    expect(r1.staleInAppendix).toEqual(['DB users.status_text'])
    const dropTable = [...files, { name: '99999_d.sql', text: '-- +goose Up\nDROP TABLE reactions;\n-- +goose Down\n' }]
    const r2 = added(realReport, checkInventory(realPolicy, { ...realCode, db: extractDb(dropTable) }))
    expect(r2.staleInAppendix).toEqual(expect.arrayContaining(['DB reactions', 'DB reactions.emoji']))
  })

  it('[M7] ③ 付録の行の（一覧の「〇〇」）を、読む表にない行へ変えると落ちる', () => {
    const text = realPolicy.replace('（一覧の「ログインの札」）', '（一覧の「ない行」）')
    expect(text).not.toBe(realPolicy)
    const r = added(realReport, checkInventory(text, realCode))
    expect(r.badReference.length).toBeGreaterThan(0)
    expect(r.badReference.join('\n')).toContain('ない行')
  })

  it('[M8] ③ 付録の行から（一覧の「〇〇」）を消すと落ちる', () => {
    const text = realPolicy.replace('（一覧の「ログインの札」）', '')
    const r = added(realReport, checkInventory(text, realCode))
    expect(r.badReference.length).toBeGreaterThan(0)
  })

  it('[M9] ④ 読む表の行を、付録のどの行からも指さないようにすると落ちる（その行を指す行を全部消す）', () => {
    const text = realPolicy
      .split('\n')
      .filter((l) => !l.includes('（一覧の「動かすための一時的な記録」）'))
      .join('\n')
    const r = added(realReport, checkInventory(text, realCode))
    expect(r.unreferencedRows).toEqual(['動かすための一時的な記録'])
  })

  it('[M10] ④ 読む表に新しい行を足して、付録から指さないと落ちる', () => {
    const text = realPolicy.replace('| 書いたもの |', '| 足した行 | 中身 | 1 | ずっと |\n| 書いたもの |')
    expect(text).not.toBe(realPolicy)
    const r = added(realReport, checkInventory(text, realCode))
    expect(r.unreferencedRows).toEqual(['足した行'])
  })

  it('[M11] ⑤ 拾い方が 0 個を拾ったら落ちる（DB・Redis・ブラウザ・Cookie のそれぞれ）', () => {
    expect(added(realReport, checkInventory(realPolicy, { ...realCode, db: new Set() })).zeroPick).toEqual(['DB'])
    expect(added(realReport, checkInventory(realPolicy, { ...realCode, redis: [] })).zeroPick).toEqual(['Redis'])
    expect(added(realReport, checkInventory(realPolicy, { ...realCode, browserRaw: [] })).zeroPick).toEqual(['ブラウザ'])
    expect(added(realReport, checkInventory(realPolicy, { ...realCode, cookies: [] })).zeroPick).toEqual(['Cookie'])
  })

  it('[M12] ⑥ 置き場の鍵でない名前の一覧に、コードにない名前があると落ちる', () => {
    const r = checkInventory(realPolicy, realCode, { ...NOT_STORAGE_KEYS, 'raisechat:no-longer-in-code': '昔の知らせの名前' })
    expect(r.staleExclusions).toEqual(['raisechat:no-longer-in-code'])
  })

  it('[M13] ⑥ 一覧から外した名前は、置き場の鍵として「付録にない」で落ちる（外すのは理由つきの一覧だけ）', () => {
    const { 'raisechat:outbox': _gone, ...rest } = NOT_STORAGE_KEYS
    const r = added(realReport, checkInventory(realPolicy, realCode, rest))
    expect(r.missingInAppendix).toEqual(['ブラウザ raisechat:outbox'])
  })

  it('[M14] ① Redis：コードに新しい鍵（prefix + "…"）が増えたのに付録にないと落ちる。付録にだけある鍵も落ちる', () => {
    const r1 = added(realReport, checkInventory(realPolicy, { ...realCode, redis: [...realCode.redis, 'raisechat:login:new:'] }))
    expect(r1.missingInAppendix).toEqual(['Redis raisechat:login:new:'])
    const r2 = added(realReport, checkInventory(dropLine(realPolicy, '- `raisechat:login:done:'), realCode))
    expect(r2.missingInAppendix.join('\n')).toContain('raisechat:login:done:')
    const r3 = added(
      realReport,
      checkInventory(realPolicy, { ...realCode, redis: realCode.redis.filter((k) => !k.startsWith('raisechat:login:turn:')) }),
    )
    expect(r3.staleInAppendix.join('\n')).toContain('raisechat:login:turn:')
  })

  it('[M15] ①② ブラウザ：コードに新しい鍵が増える／付録から localStorage の鍵を消す／付録にだけある鍵、のどれも落ちる', () => {
    const r1 = added(realReport, checkInventory(realPolicy, { ...realCode, browserRaw: [...realCode.browserRaw, 'raisechat:brand-new:'] }))
    expect(r1.missingInAppendix).toEqual(['ブラウザ raisechat:brand-new:'])
    const r2 = added(realReport, checkInventory(dropLine(realPolicy, '- `raisechat:last-place:`'), realCode))
    expect(r2.missingInAppendix).toEqual(['ブラウザ raisechat:last-place:'])
    const r3 = added(
      realReport,
      checkInventory(realPolicy, { ...realCode, browserRaw: realCode.browserRaw.filter((n) => n !== 'raisechat:search-results:') }),
    )
    expect(r3.staleInAppendix).toEqual(['ブラウザ raisechat:search-results:'])
  })

  it('[M16] ①② Cookie：コードに新しい名前が増える／付録の名前がコードにない、のどちらも落ちる', () => {
    const r1 = added(realReport, checkInventory(realPolicy, { ...realCode, cookies: [...realCode.cookies, 'new_cookie'] }))
    expect(r1.missingInAppendix).toEqual(['Cookie new_cookie'])
    const r2 = added(realReport, checkInventory(realPolicy, { ...realCode, cookies: ['raisechat_session'] }))
    expect(r2.staleInAppendix).toEqual(['Cookie __Host-raisechat_session'])
  })

  it('[M17] 書き方の崩れ：読む表に列を足す／コードの名前を書く／付録の小見出しを消す／付録のあとに ## を足す、はどれも落ちる', () => {
    const base = realReport.format
    const f = (text: string) => added({ ...realReport, format: base }, checkInventory(text, realCode)).format
    expect(f(realPolicy.replace('| 何を | 中身 | 使う目的 | いつまで持つか |', '| 何を | 中身 | 使う目的 | いつまで持つか | 余り |')).length).toBeGreaterThan(0)
    expect(f(realPolicy.replace('| アカウントとプロフィール | ユーザー ID、', '| アカウントとプロフィール | `users`、ユーザー ID、')).length).toBeGreaterThan(0)
    expect(f(realPolicy.replace('### Cookie', '### クッキー')).length).toBeGreaterThan(0)
    expect(f(`${realPolicy}\n## あとから足した見出し\n`).length).toBeGreaterThan(0)
  })

  it('[M18] 小さい本文でも、1 行消す・列を足す・指す先を変える・コードを増やす、はどれも落ちる（崩す前は 0 件）', () => {
    const ok = checkInventory(smallPolicy, smallCode(), smallExclusions)
    expect(Object.values(ok).every((v) => v.length === 0)).toBe(true)
    expect(checkInventory(dropLine(smallPolicy, '- `users`'), smallCode(), smallExclusions).missingInAppendix).toEqual(['DB users', 'DB users.id', 'DB users.name'])
    expect(checkInventory(smallPolicy.replace('`name`', '`name`・`ghost`'), smallCode(), smallExclusions).staleInAppendix).toEqual(['DB users.ghost'])
    expect(checkInventory(smallPolicy.replace('「アカウント」）\n\n### Redis', '「ない」）\n\n### Redis'), smallCode(), smallExclusions).badReference.length).toBe(1)
    const more = smallCode()
    more.db.add('users.extra')
    expect(checkInventory(smallPolicy, more, smallExclusions).missingInAppendix).toEqual(['DB users.extra'])
  })
})
