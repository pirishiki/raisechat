// プライバシーポリシー・利用規約の本文（docs/privacy-policy.md・docs/terms.md）を、画面に出す形に読み取る
// （機能定義書 A-20・画面設計書 S-09・S-10・Q-289）。
//
// 読み取るのは、決めた書き方だけ（見出し・段落・箇条書き・番号つきの箇条書き・表・太字・コードの名前・リンク）。
// それ以外の書き方や、決まりにないリンクの先は、投げずに errors に理由を 1 つずつ入れる。
// テスト（policyDoc.test.ts）が本物の本文で errors が空かを見るので、本文を直した人が、
// 画面で崩れたまま（記号がそのまま出る・リンクが外へ飛ぶ）気づかないことがない。

export type PolicyInline =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; children: PolicyInline[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; href: string; children: PolicyInline[] }

export type PolicyBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; id: string; inlines: PolicyInline[] }
  | { kind: 'paragraph'; inlines: PolicyInline[] }
  | { kind: 'list'; ordered: boolean; items: PolicyInline[][] }
  | { kind: 'table'; header: PolicyInline[][]; rows: PolicyInline[][][] }

export type PolicyPage = 'privacy' | 'terms'

// 本文の中のリンク 1 つ（ほかのページの見出しを指すかは、両方を読んだあとで crossPageErrors が見る）。
export type PolicyLink = { page: PolicyPage | null; hash: string | null; line: number }

export type PolicyDoc = {
  blocks: PolicyBlock[]
  headings: { level: 1 | 2 | 3; text: string }[]
  errors: string[]
  links: PolicyLink[]
}

// 公開するまでの仮の文の目印（機能定義書 A-20「公開のときに書くもの」）。
const RELEASE_MARKER = /【公開のときに書く：[^】\n]*】/g

// 目印を、出てきた順に全部返す（目印の文全体）。
export function findReleaseMarkers(text: string): string[] {
  return text.match(RELEASE_MARKER) ?? []
}

// 見出しの文から、印（id・URL の # のあと）を作る。決まりは「見出しの文そのもの」（画面設計書 S-09）。
export function headingId(inlines: PolicyInline[]): string {
  return plainText(inlines)
}

export function plainText(inlines: PolicyInline[]): string {
  return inlines
    .map((inline) => {
      switch (inline.kind) {
        case 'text':
        case 'code':
          return inline.text
        case 'strong':
        case 'link':
          return plainText(inline.children)
      }
    })
    .join('')
}

// 行の頭が、読まない書き方の印か（引用・別の箇条書きの印・区切り線・コードのかたまり・HTML・画像・4 段目より深い見出し・字下げ）。
const UNKNOWN_LINE_HEADS: { pattern: RegExp; reason: string }[] = [
  { pattern: /^#{4,}\s/, reason: '4 段目より深い見出し（#### 以上）' },
  { pattern: /^#[^#\s]/, reason: '# のあとに空白のない見出し' },
  { pattern: /^>/, reason: '引用（>）' },
  { pattern: /^[*+]\s/, reason: '「- 」以外の箇条書きの印（* ・+ ）' },
  { pattern: /^(-{3,}|\*{3,}|_{3,})\s*$/, reason: '区切り線（---）' },
  { pattern: /^(```|~~~)/, reason: 'コードのかたまり（```）' },
  { pattern: /^\s+\S/, reason: '字下げした行（入れ子の箇条書きなど）' },
  { pattern: /^</, reason: 'HTML のタグ' },
  { pattern: /^!\[/, reason: '画像（![…](…)）' },
  { pattern: /^\d+\)\s/, reason: '「1. 」以外の番号の印（1) ）' },
  { pattern: /^(=+|-+)\s*$/, reason: '下線の見出し（=== ・---）' },
  { pattern: /^#{1,3} .*\s#+\s*$/, reason: '見出しの終わりの #（GitHub では消える）' },
  { pattern: /^#{1,3}\s*$/, reason: '文のない見出し' },
  { pattern: /\S {2,}$/, reason: '行の終わりの空白 2 つ（GitHub では改行になる）' },
  { pattern: /<!--/, reason: 'HTML の注記（<!-- -->）' },
]

const HEADING = /^(#{1,3}) (.+)$/
const BULLET = /^- (.+)$/
const NUMBERED = /^(\d+)\. (.+)$/
const TABLE_ROW = /^\|.*\|\s*$/
const TABLE_SEPARATOR = /^\|(\s*:?-{3,}:?\s*\|)+\s*$/

type LineKind = 'blank' | 'heading' | 'bullet' | 'numbered' | 'table' | 'unknown' | 'text'

function lineKind(line: string): LineKind {
  if (line.trim() === '') {
    return 'blank'
  }
  for (const head of UNKNOWN_LINE_HEADS) {
    if (head.pattern.test(line)) {
      return 'unknown'
    }
  }
  if (HEADING.test(line)) {
    return 'heading'
  }
  if (BULLET.test(line)) {
    return 'bullet'
  }
  if (NUMBERED.test(line)) {
    return 'numbered'
  }
  if (line.startsWith('|')) {
    return 'table'
  }
  return 'text'
}

function unknownReason(line: string): string {
  return UNKNOWN_LINE_HEADS.find((head) => head.pattern.test(line))?.reason ?? '読めない書き方'
}

// 表の 1 行を、ます目に分ける（両端の | は外す）。ます目の中の | は使わない決まり（使うと列がずれ、数が合わずに落ちる）。
function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return inner.split('|').map((cell) => cell.trim())
}

export function parsePolicyDoc(text: string): PolicyDoc {
  const errors: string[] = []
  const links: PolicyLink[] = []
  const blocks: PolicyBlock[] = []
  // 改行の形（Windows の \r\n）をそろえる。
  const lines = text.replace(/\r\n?/g, '\n').split('\n')

  const inline = (source: string, lineNo: number) => parseInline(source, lineNo, errors, links)

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const lineNo = i + 1
    const kind = lineKind(line)
    switch (kind) {
      case 'blank':
        i += 1
        break
      case 'unknown':
        errors.push(`${lineNo} 行目：読めない書き方です（${unknownReason(line)}）：${line}`)
        i += 1
        break
      case 'heading': {
        const m = HEADING.exec(line)!
        const level = m[1].length as 1 | 2 | 3
        const inlines = inline(m[2].trim(), lineNo)
        // 見出しの中のリンクは、目次のリンクの中にもう 1 つリンクを入れることになる（入れ子のリンクは HTML として正しくない）。
        if (inlines.some((x) => x.kind === 'link')) {
          errors.push(`${lineNo} 行目：見出しの中にリンクは書けません：${line}`)
        }
        // % は URL の # のあとで読めない形になり、目次・リンクから移れない。
        if (headingId(inlines).includes('%')) {
          errors.push(`${lineNo} 行目：見出しに % は書けません（URL の印として読めないため）：${line}`)
        }
        blocks.push({ kind: 'heading', level, id: headingId(inlines), inlines })
        i += 1
        // 見出しのすぐ下に段落などが続いてもよい（空行は要らない）。
        break
      }
      case 'bullet':
      case 'numbered': {
        const ordered = kind === 'numbered'
        const items: PolicyInline[][] = []
        let expected = 1
        while (i < lines.length && lineKind(lines[i]) === kind) {
          if (ordered) {
            const m = NUMBERED.exec(lines[i])!
            // 画面は 1 から順に番号を振るので、本文の番号がずれていたら知らせる（本文と画面で番号が食い違わないように）。
            if (Number(m[1]) !== expected) {
              errors.push(`${i + 1} 行目：番号が ${expected} ではなく ${m[1]} です：${lines[i]}`)
            }
            items.push(inline(m[2].trim(), i + 1))
          } else {
            items.push(inline(BULLET.exec(lines[i])![1].trim(), i + 1))
          }
          expected += 1
          i += 1
        }
        // 箇条書きの直後に、空行なしでふつうの文が続くと、前の項目の続きか新しい段落か分からない。
        if (i < lines.length && lineKind(lines[i]) === 'text') {
          errors.push(`${i + 1} 行目：箇条書きのすぐあとに、空行なしで文が続いています：${lines[i]}`)
        }
        blocks.push({ kind: 'list', ordered, items })
        break
      }
      case 'table': {
        const start = i
        const rowLines: string[] = []
        while (i < lines.length && lineKind(lines[i]) === 'table') {
          rowLines.push(lines[i])
          i += 1
        }
        const broken = rowLines.find((row) => !TABLE_ROW.test(row))
        if (broken !== undefined || rowLines.length < 2 || !TABLE_SEPARATOR.test(rowLines[1])) {
          errors.push(`${start + 1} 行目：表の形が読めません（見出しの行・「| --- |」の行・各行の両端の | が要ります）`)
          break
        }
        const header = splitRow(rowLines[0])
        const separator = splitRow(rowLines[1])
        if (separator.length !== header.length) {
          errors.push(`${start + 2} 行目：表の区切りの列の数（${separator.length}）が見出しの列の数（${header.length}）と違います`)
        }
        const rows: PolicyInline[][][] = []
        rowLines.slice(2).forEach((row, k) => {
          const cells = splitRow(row)
          const rowNo = start + 3 + k
          if (cells.length !== header.length) {
            errors.push(`${rowNo} 行目：表の列の数（${cells.length}）が見出しの列の数（${header.length}）と違います`)
          }
          rows.push(cells.map((cell) => inline(cell, rowNo)))
        })
        blocks.push({ kind: 'table', header: header.map((cell) => inline(cell, start + 1)), rows })
        break
      }
      case 'text': {
        // 段落：空行・見出し・箇条書き・表の手前まで。行は空白 1 つでつなぐ（ブラウザの決まりと同じ）。
        const parts: string[] = []
        const start = i
        while (i < lines.length && lineKind(lines[i]) === 'text') {
          parts.push(lines[i].trim())
          i += 1
        }
        blocks.push({ kind: 'paragraph', inlines: inline(parts.join(' '), start + 1) })
        break
      }
    }
  }

  const headings = blocks
    .filter((block): block is Extract<PolicyBlock, { kind: 'heading' }> => block.kind === 'heading')
    .map((block) => ({ level: block.level, text: block.id }))

  // 印が重なると、目次やリンクがどちらへ移るか決まらない。
  const seen = new Set<string>()
  for (const heading of headings) {
    if (seen.has(heading.text)) {
      errors.push(`同じ文の見出しが 2 つあります（印が重なります）：${heading.text}`)
    }
    seen.add(heading.text)
  }
  if (headings.filter((heading) => heading.level === 1).length !== 1 || blocks[0]?.kind !== 'heading' || blocks[0].level !== 1) {
    errors.push('本文の最初は、ページの名前の見出し（# …）1 つにしてください')
  }

  // このページの中の見出しを指すリンク（#…）が、ある見出しを指しているか。
  for (const link of links) {
    if (link.page === null && link.hash !== null && !seen.has(link.hash)) {
      errors.push(`${link.line} 行目：ない見出しを指すリンクです：#${link.hash}`)
    }
  }

  return { blocks, headings, errors, links }
}

// もう片方のページの見出しを指すリンク（/privacy#… ・/terms#…）が、ある見出しを指しているか。
// 1 つのページを読むだけでは分からないので、両方を読んだあとで見る。
export function crossPageErrors(docs: Record<PolicyPage, PolicyDoc>): string[] {
  const errors: string[] = []
  for (const [from, doc] of Object.entries(docs) as [PolicyPage, PolicyDoc][]) {
    for (const link of doc.links) {
      if (link.page === null || link.hash === null) {
        continue
      }
      const target = docs[link.page]
      if (!target.headings.some((heading) => heading.text === link.hash)) {
        errors.push(`${from} の ${link.line} 行目：ない見出しを指すリンクです：/${link.page}#${link.hash}`)
      }
    }
  }
  return errors
}

// リンクの先の決まり（画面設計書 S-09）：ページの中（#…）・もう片方のページとその中・メール（mailto:）だけ。
function linkTarget(href: string): { ok: true; page: PolicyPage | null; hash: string | null } | { ok: false } {
  if (href.startsWith('mailto:') && href.length > 'mailto:'.length && !/\s/.test(href)) {
    return { ok: true, page: null, hash: null }
  }
  const m = /^(\/privacy|\/terms)?(?:#(.+))?$/.exec(href)
  if (m === null || (m[1] === undefined && m[2] === undefined)) {
    return { ok: false }
  }
  const page = m[1] === undefined ? null : (m[1].slice(1) as PolicyPage)
  return { ok: true, page, hash: m[2] ?? null }
}

// 1 行の中の書き方（太字・コードの名前・リンク）を読む。閉じていない印や、決まりにない印は errors に入れる。
function parseInline(source: string, lineNo: number, errors: string[], links: PolicyLink[], inStrong = false, inLink = false): PolicyInline[] {
  const out: PolicyInline[] = []
  let buffer = ''
  const flush = () => {
    if (buffer !== '') {
      out.push({ kind: 'text', text: buffer })
      buffer = ''
    }
  }
  const fail = (reason: string) => errors.push(`${lineNo} 行目：${reason}：${source}`)

  let i = 0
  while (i < source.length) {
    const rest = source.slice(i)
    if (rest.startsWith('**')) {
      if (inStrong) {
        fail('太字の中に太字があります')
        i += 2
        continue
      }
      const end = source.indexOf('**', i + 2)
      if (end < 0 || end === i + 2) {
        fail('太字（**）が閉じていません')
        i += 2
        continue
      }
      flush()
      out.push({ kind: 'strong', children: parseInline(source.slice(i + 2, end), lineNo, errors, links, true, inLink) })
      i = end + 2
      continue
    }
    const ch = source[i]
    if (ch === '`') {
      const end = source.indexOf('`', i + 1)
      if (end < 0 || end === i + 1) {
        fail('コードの名前（`）が閉じていません')
        i += 1
        continue
      }
      flush()
      out.push({ kind: 'code', text: source.slice(i + 1, end) })
      i = end + 1
      continue
    }
    if (ch === '[') {
      // [文](先) を読む。文の中の [ ] の入れ子は使わない決まり。
      const close = source.indexOf('](', i + 1)
      const end = close < 0 ? -1 : source.indexOf(')', close + 2)
      if (close < 0 || end < 0 || source.slice(i + 1, close).includes('[')) {
        fail('リンク（[文](先)）の形が読めません')
        i += 1
        continue
      }
      if (inLink) {
        fail('リンクの中にリンクがあります')
      }
      const href = source.slice(close + 2, end)
      const target = linkTarget(href)
      if (!target.ok) {
        fail(`決まりにないリンクの先です（${href}）`)
      } else {
        links.push({ page: target.page, hash: target.hash, line: lineNo })
      }
      if (source.slice(i + 1, close).trim() === '') {
        fail('文のないリンクです（読み上げの名前がなくなります）')
      }
      flush()
      out.push({ kind: 'link', href, children: parseInline(source.slice(i + 1, close), lineNo, errors, links, inStrong, true) })
      i = end + 1
      continue
    }
    if (ch === '*' || (ch === '_' && /^_[^_\s]/.test(rest) && /[\s(（]|^$/.test(source[i - 1] ?? ''))) {
      // 1 つだけの * ・単語の頭の _ は、ほかの書き方（斜体）とまちがえやすいので、読まない。
      fail(`読めない書き方です（${ch}）`)
      i += 1
      continue
    }
    if (ch === '~' && source[i + 1] === '~') {
      fail('打ち消し（~~）は使えません')
      i += 2
      continue
    }
    if (ch === '&' && /^&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/.test(rest)) {
      fail('文字の参照（&lt; など）は使えません（GitHub と画面で見え方がちがうため）')
      i += 1
      continue
    }
    if (ch === '!' && source[i + 1] === '[') {
      fail('画像（![…](…)）は使えません')
      i += 1
      continue
    }
    if (ch === '<' && /^<\/?[a-zA-Z]/.test(rest)) {
      fail('HTML のタグは使えません')
      i += 1
      continue
    }
    if (ch === ']') {
      fail('対になる [ のない ] があります')
      i += 1
      continue
    }
    buffer += ch
    i += 1
  }
  flush()
  return out
}
