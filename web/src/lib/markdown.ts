// メッセージの本文をマークダウンとして読むときの、このアプリだけの決まり（機能定義書の F-15）。
// 読み取りそのものは部品（react-markdown と remark 系）に任せ、ここでは
// 「使わない記法を止める」「書いた文字を消さない」「URL をリンクにする」「入れ子を 10 段までにする」
// 「空行・番号を書いたとおりに出す」「重い本文で画面を止めない」を足す。
import type { Element, ElementContent, Root as HastRoot, RootContent as HastRootContent } from 'hast'
import type { InlineCode, Link, Nodes, Paragraph, Parent, PhrasingContent, Root, RootContent, Text } from 'mdast'
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough'
import remarkBreaks from 'remark-breaks'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkCjkFriendlyStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'

// 本文を読み取る部品の並び（表示の MessageBody と、メンションを見つける findMentions で同じものを使う）。
// 読み取りの順番：使わない記法を止める → 日本語の太字・打ち消し → \ を残す
// → このアプリの直し（置きかえた仮の文字を戻す・空白・番号・URL のリンクなど）→ extra（メンション）→ 改行をそのまま改行に。
// source は、置きかえる前の本文。
export function bodyRemarkPlugins(source: string, extra?: unknown): unknown[] {
  return [
    remarkDisableConstructs,
    remarkCjkFriendly,
    // 「~」1 つは「10~20」のように文の中で使うので、打ち消しは「~~」だけにする。
    [remarkCjkFriendlyStrikethrough, { singleTilde: false }],
    remarkStrikethroughTree,
    remarkKeepEscapes,
    [remarkRaiseChat, { source }],
    ...(extra === undefined ? [] : [extra]),
    remarkBreaks,
  ]
}

// remark の部品は「this.data()」に、読み取りの決まりを足していく形で書く。
type Processor = { data(): Record<string, unknown> }

function pushData(processor: Processor, key: string, value: unknown) {
  const data = processor.data()
  const list = (data[key] as unknown[] | undefined) ?? []
  list.push(value)
  data[key] = list
}

// 使わない記法の読み取りを止める（Q-100）。
// 読み取ってから消すと、書いた記号まで消えてしまう。読み取らなければ、記号は文字のまま残る。
// 名前は、読み取りの部品（micromark：マイクロマーク）の中の、それぞれの記法の名前。
// 区切り線（---）は止めない：止めると「- - -」が 3 段の空の箇条書きになり、文字が消えるため。
// 区切り線として読んだものは、あとで書いたとおりの文字に戻す（rawOutsideRules）。
const disabledConstructs = [
  'headingAtx', // # 見出し
  'setextUnderline', // 文の次の行の --- や === で見出しになるもの
  'codeIndented', // 空白 4 つで下げた行のコード
  'htmlFlow', // HTML（行ごと）
  'htmlText', // HTML（文の中）
  'definition', // [名前]: URL の、あとから使うリンクの定義（書くと文が消えて見える）
  'characterReference', // &lt; などを < に置きかえるもの（書いたとおりに出す）
  'autolink', // <https://…> の形（URL のリンクは、下の linkifyUrls でまとめて作る）
  'hardBreakEscape', // 行の最後の \ で改行にするもの（\ が消えるため。改行は remark-breaks が作る）
]

export function remarkDisableConstructs(this: Processor) {
  pushData(this, 'micromarkExtensions', { disable: { null: disabledConstructs } })
}

// 打ち消し（~~）を、読み取った木の中で「打ち消し」の形にする。
// 読み取る側（~~ を見つける）は、日本語向けの部品（remark-cjk-friendly-gfm-strikethrough）が受け持つ。
export function remarkStrikethroughTree(this: Processor) {
  pushData(this, 'fromMarkdownExtensions', gfmStrikethroughFromMarkdown())
}

// 記号の前の \ を消さない（Q-109）。
// 「\*」と書くと * は効かなくなる（記号のまま）が、\ そのものも見せる（\\server や C:\Users\_x が化けないように）。
// 部品は「\ のあとの 1 文字」だけを文字として受け取るので、受け取る所を差しかえて、\ を前に足す。
type DataToken = { start: TokenPoint; end: TokenPoint }
type TokenPoint = { line: number; column: number; offset: number }
type CompileContext = {
  stack: { type: string; value: string; position: { end: TokenPoint } }[]
  data: Record<string, unknown>
  sliceSerialize(token: DataToken): string
}

// リンク先の URL・説明文を読んでいる間の印。部品はこの 2 つ（外側の名前）を使っていないので、
// 入る・出るに印を付け外しできる（リンクの文字と、リンク先は、部品の中では同じ入れ物に読むため、印で見分ける）。
const readingDestination = 'raisechatReadingDestination'

function enterDestination(this: CompileContext) {
  this.data[readingDestination] = true
}

function exitDestination(this: CompileContext) {
  this.data[readingDestination] = false
}

export function remarkKeepEscapes(this: Processor) {
  pushData(this, 'fromMarkdownExtensions', {
    enter: { resourceDestination: enterDestination, resourceTitle: enterDestination },
    exit: {
      resourceDestination: exitDestination,
      resourceTitle: exitDestination,
      characterEscapeValue(this: CompileContext, token: DataToken) {
        // リンク先の URL・説明文を読んでいる間は、\ を足さない。
        // 足すと、リンク先が別の URL（a\_b → a%5C_b）になってしまう。足すのは、見える文字（リンクの文字もふくむ）だけ。
        const inDestination = this.data[readingDestination] === true
        const tail = this.stack.pop()!
        tail.value += (inDestination ? '' : '\\') + this.sliceSerialize(token)
        tail.position.end = { line: token.end.line, column: token.end.column, offset: token.end.offset }
      },
    },
  })
}

// 引用・箇条書きの入れ子の上限（Q-106）。
export const maxNesting = 10

// 強調の記号（* _ ~）がこれ以上ある本文は、マークダウンとして読まず、書いたとおりの文字で出す（Q-106）。
// 読み取りの部品は、強調の記号の組み合わせを探すのに、記号の数の 2 乗に近い時間がかかるため。
export const maxEmphasisMarks = 500

// 読み取る前の置きかえに使う「仮の文字」。ふだん使わない私用の文字（U+E000〜U+E07F）に、
// 半角の記号を 1 対 1 で写す（長さが変わらないので、元の文の場所の数字がずれない）。
const placeholderBase = 0xe000
const placeholderPattern = /[\uE000-\uE07F]/

function toPlaceholder(char: string): string {
  return String.fromCharCode(placeholderBase + char.charCodeAt(0))
}

function fromPlaceholders(text: string): string {
  return text.replace(/[\uE000-\uE07F]/g, (c) => String.fromCharCode(c.charCodeAt(0) - placeholderBase))
}

// 本文を、読み取りに渡す前に整える。
// ・URL の中の強調・コードの記号を仮の文字にする（Q-112：URL を強調より先に見つける）。
// ・1 行の頭に並んだ入れ子の記号（> - * + 1. 1)）は、11 個目からを仮の文字にする（Q-106：
//   深い入れ子は、読み取りに入れ子の深さの 2 乗の時間がかかるため、読む前に打ち切る）。
// 仮の文字は、読み取ったあとに remarkRaiseChat が元の記号に戻す（記号は文字として見える）。
// raw が true のときは、マークダウンとして読まずに、書いたとおりの文字で出す
// （仮の文字そのものが本文に入っている・強調の記号が多すぎる）。
export function prepareSource(body: string): { text: string; raw: boolean } {
  if (placeholderPattern.test(body)) {
    return { text: body, raw: true }
  }
  let marks = 0
  for (const c of body) {
    if (c === '*' || c === '_' || c === '~') marks++
  }
  if (marks >= maxEmphasisMarks) {
    return { text: body, raw: true }
  }
  // 文字の場所（UTF-16 の位置）で置きかえるため、元の文字列を 1 単位ずつに分けて書きかえる。
  const out = body.split('')
  for (const match of body.matchAll(urlPattern)) {
    // 「](」から先は、リンクの文字の終わりと、リンク先の始まり。そこより前だけを URL とみなす
    // （[**https://a.com/x**](https://b.com) の ** を、太字として効かせるため）。
    const cut = match[0].indexOf('](')
    const url = trimUrl(cut === -1 ? match[0] : match[0].slice(0, cut))
    for (let i = match.index; i < match.index + url.length; i++) {
      if (urlProtected.has(out[i])) {
        out[i] = toPlaceholder(out[i])
      }
    }
  }
  let lineStart = 0
  for (const line of body.split('\n')) {
    const lead = /^(?:[ \t]*(?:>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$)))+/.exec(line)
    if (lead !== null) {
      // 頭の記号を 1 つずつ数え、11 個目から仮の文字にする。
      const markerPattern = /[ \t]*(>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))/y
      let count = 0
      let index = 0
      for (;;) {
        markerPattern.lastIndex = index
        const m = markerPattern.exec(lead[0])
        if (m === null) break
        count++
        if (count > maxNesting) {
          // 11 個目の記号から行の終わりまで、半角の記号を全部仮の文字にする（Q-106）。
          // 入れ子の記号だけでなく、その行の強調・リンク・コードの記号も効かせず、書いたとおりの文字で出す。
          for (let at = lineStart + index; at < lineStart + line.length; at++) {
            if (/[!-/:-@[-`{-~]/.test(out[at])) {
              out[at] = toPlaceholder(out[at])
            }
          }
          break
        }
        index += m[0].length
      }
    }
    lineStart += line.length + 1
  }
  return { text: out.join(''), raw: false }
}

// 読み取ったあとの木を、このアプリの決まりに合わせて直す。source は、置きかえる前の本文。
export function remarkRaiseChat(options: { source: string }) {
  return (tree: Root) => {
    const source = options.source
    const lines = source.split('\n')
    restorePlaceholders(tree)
    keepLeadingSpaces(tree, lines)
    rawOutsideRules(tree, source, lines)
    markListNumbers(tree, source)
    markCodeInfo(tree, source)
    linkifyUrls(tree)
    markGaps(tree)
  }
}

// 木を、入れ物（親）の列つきで順に見ていく。入れ子がとても深い木でも、関数の呼び出しを積み重ねない
// （ブラウザの上限で止まらない）よう、自分で持つ「これから見る点の一覧」で順に見ていく。
type Visit = { node: Parent; ancestors: Parent[] }

function walk(tree: Root, visit: (child: RootContent, index: number, parent: Parent, ancestors: Parent[]) => void) {
  const stack: Visit[] = [{ node: tree, ancestors: [] }]
  while (stack.length > 0) {
    const { node: parent, ancestors } = stack.pop()!
    const children = parent.children as RootContent[]
    for (let i = 0; i < children.length; i++) {
      visit(children[i], i, parent, ancestors)
      const child = children[i]
      if ('children' in child) {
        stack.push({ node: child, ancestors: [...ancestors, parent] })
      }
    }
  }
}

// 仮の文字を、元の記号に戻す（文字・コード・リンクの URL）。
function restorePlaceholders(tree: Root) {
  walk(tree, (child) => {
    if ((child.type === 'text' || child.type === 'inlineCode' || child.type === 'code') && placeholderPattern.test(child.value)) {
      child.value = fromPlaceholders(child.value)
    }
    if ((child.type === 'link' || child.type === 'image') && placeholderPattern.test(child.url)) {
      child.url = fromPlaceholders(child.url)
    }
    if (child.type === 'code' && child.lang && placeholderPattern.test(child.lang)) {
      child.lang = fromPlaceholders(child.lang)
    }
  })
}

// 行の頭の、入れ物の記号（引用の >、箇条書きの記号と下げ）の分を飛ばした場所（at）を返す。
// ancestors は外側から順の入れ物。入れ物の記号がない行（続きの行で > を省いたもの）では、そこで止める。
// pad は、最後に飛ばしたタブが、入れ物の下げより右まで進んだ分の列の数（その分は、空白として出す）。
function skipContainers(line: string, lineNo: number, ancestors: Parent[], lines: string[]): { at: number; pad: number } {
  let i = 0
  let pad = 0
  for (const container of ancestors) {
    pad = 0
    if (container.type === 'blockquote') {
      let j = i
      while (j < i + 3 && line[j] === ' ') j++
      if (line[j] !== '>') return { at: i, pad }
      i = j + 1
      if (line[i] === ' ' || line[i] === '\t') i++
    } else if (container.type === 'listItem') {
      const start = container.position?.start
      if (start === undefined) return { at: i, pad }
      if (start.line === lineNo) {
        // 箇条書きの記号がある行：記号と、そのあとの空白 1 つを飛ばす。
        // 箇条書きの記号がある行：記号と、そのあとの区切りの空白を飛ばす（Q-111）。
        // 区切りは、続きの行と同じ決まり：空白が 1〜4 つなら全部、5 つ以上なら 1 つだけ（残りは書いたとおり見せる）。
        const marker = /^[-*+]|^\d{1,9}[.)]/.exec(line.slice(start.column - 1))
        if (marker === null) return { at: i, pad }
        const markerEnd = start.column - 1 + marker[0].length
        // 記号のあとの空白が、何列ぶんあるか（タブは次の 4 の倍数の列まで）。
        const after = advance(line, markerEnd, Number.POSITIVE_INFINITY).column - markerEnd
        const target = after >= 1 && after <= 4 ? markerEnd + after : markerEnd + 1
        const moved = advance(line, markerEnd, target)
        i = moved.at
        pad = Math.max(moved.column - target, 0)      } else {
        // 続きの行：項目の中身が始まる列まで、下げを飛ばす（足りなければ、そこまで）。
        // 中身が始まる列は、マークダウンの決まりどおり、記号のあとの空白が 1〜4 つならその後ろ、
        // それ以外（5 つ以上・記号の行に中身がない）は、記号の幅＋1。記号の前の下げも数に入る。
        const markerLine = lines[start.line - 1] ?? ''
        const marker = /^[-*+]|^\d{1,9}[.)]/.exec(markerLine.slice(start.column - 1))
        const markerEnd = start.column - 1 + (marker?.[0].length ?? 1)
        const first = (container as Parent).children[0]?.position?.start
        const after = first !== undefined && first.line === start.line ? first.column - 1 - markerEnd : 0
        const target = after >= 1 && after <= 4 ? markerEnd + after : markerEnd + 1
        const moved = advance(line, i, target)
        i = moved.at
        pad = Math.max(moved.column - target, 0)
      }
    }
  }
  return { at: i, pad }
}

// line の from の文字から、空白とタブを、列 target に届くまで進む。
// 返すのは、止まった文字の場所（at）と、そこまでの列（column）。
// タブは、次の 4 の倍数の列まで進むものとして数える（そのため column は target を越えることがある）。
// from の文字は、列 from にあるものとして数える（呼び出し側は、文字の場所と列を同じに扱っている）。
function advance(line: string, from: number, target: number): { at: number; column: number } {
  let column = from
  let at = from
  while (column < target && (line[at] === ' ' || line[at] === '\t')) {
    column = line[at] === '\t' ? column + 4 - (column % 4) : column + 1
    at++
  }
  return { at, column }
}

// その行の、入れ物の記号のあとの空白（行の頭の下げ）。
// 仮の文字にして返す：HTML にする部品が、改行の印のすぐあとの空白を削るため。
// HTML になったあとで、rehypeDropBlockNewlines が空白に戻す。
function leadingSpaces(lines: string[], lineNo: number, ancestors: Parent[]): string {
  const line = lines[lineNo - 1] ?? ''
  const { at, pad } = skipContainers(line, lineNo, ancestors, lines)
  return (' '.repeat(pad) + /^[ \t]*/.exec(line.slice(at))![0]).replace(/[ \t]/g, toPlaceholder)
}

// 行の頭の空白を残す（Q-111）。部品は、段落の各行の頭の空白を捨てるので、元の文から数えて戻す。
// 段落の 1 行目は段落の頭に、2 行目からは、文字の中の改行のすぐあとに足す。
function keepLeadingSpaces(tree: Root, lines: string[]) {
  walk(tree, (child, _index, parent, ancestors) => {
    if (child.type !== 'paragraph' || child.position === undefined) return
    // すぐ外側の入れ物（parent）も入れる。
    const containers = [...ancestors, parent].filter((a) => a.type === 'blockquote' || a.type === 'listItem')
    const paragraph = child as Paragraph
    const firstLine = child.position.start.line
    const first = leadingSpaces(lines, firstLine, containers)
    const spacesOf = (lineNo: number) => leadingSpaces(lines, lineNo, containers)
    // 段落の中の文字を順に見て、改行のあとに、次の行の空白を足す。
    // 行の最後の空白 2 つで改行したとき（改行の印 break）は、次の文字の頭に足す。
    const fixList = (nodes: PhrasingContent[]) => {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]
        if (node.type === 'text' && node.position !== undefined) {
          let lineNo = node.position.start.line
          node.value = node.value.replace(/\n/g, () => {
            lineNo++
            return '\n' + spacesOf(lineNo)
          })
        } else if ('children' in node) {
          fixList(node.children as PhrasingContent[])
        }
        const next = nodes[i + 1]
        if (node.type === 'break' && next?.position !== undefined) {
          const spaces = spacesOf(next.position.start.line)
          if (spaces === '') continue
          if (next.type === 'text') {
            next.value = spaces + next.value
          } else {
            nodes.splice(i + 1, 0, { type: 'text', value: spaces })
          }
        }
      }
    }
    fixList(paragraph.children)
    if (first !== '') {
      const head = paragraph.children[0]
      if (head?.type === 'text') {
        head.value = first + head.value
      } else {
        paragraph.children.unshift({ type: 'text', value: first })
      }
    }
  })
}

// 木の 1 つの点が、元の文のどこからどこまでだったかを使って、書いたとおりの文字を取り出す。
// 2 行目からは、外側の入れ物の記号（引用の > など）を取る（取らないと、> が線と文字の両方で出る）。
function rawText(node: Nodes, source: string, lines: string[], ancestors: Parent[]): string {
  const start = node.position?.start
  const end = node.position?.end
  if (start === undefined || end === undefined || start.offset === undefined || end.offset === undefined) {
    return ''
  }
  const containers = ancestors.filter((a) => a.type === 'blockquote' || a.type === 'listItem')
  const parts = source.slice(start.offset, end.offset).split('\n')
  return parts
    .map((part, i) => {
      if (i === 0) return part
      const lineNo = start.line + i
      const line = lines[lineNo - 1] ?? part
      // part は、その行の頭から、点の終わりまで。入れ物の記号の分（at）だけ頭を取る
      // （行の残り＝点のあとの文字まで取ると、そこが二重に出る）。
      const { at, pad } = skipContainers(line, lineNo, containers, lines)
      return ' '.repeat(pad) + line.slice(Math.min(at, part.length), part.length)
    })
    .join('\n')
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

// 決まりの外のものを、書いたとおりの文字に戻す。
// ・画像（Q-105）：読み込むと、見た人の情報が外へ送られるので、文字で出す。
// ・http・https 以外のリンク（javascript: など）と、説明文（title）つきのリンク（Q-110）：リンクにせず、文字で出す。
// ・区切り線（---・* * *）と、中身のない項目だけの箇条書き（「-」だけの行）：文字で出す。
// ・11 段目より深い引用・箇条書き（Q-106）：まとめて 1 つの文として出す。
function rawOutsideRules(tree: Root, source: string, lines: string[]) {
  const stack: { node: Parent; depth: number; ancestors: Parent[] }[] = [{ node: tree, depth: 0, ancestors: [] }]
  while (stack.length > 0) {
    const { node: parent, depth, ancestors } = stack.pop()!
    const inside = [...ancestors, parent]
    const children = parent.children as RootContent[]
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child.type === 'image' || (child.type === 'link' && (!isHttpUrl(child.url) || child.title != null))) {
        children[i] = { type: 'text', value: rawText(child, source, lines, inside), position: child.position }
        continue
      }
      const emptyList = child.type === 'list' && child.children.every((item) => item.children.length === 0)
      const nests = child.type === 'blockquote' || child.type === 'list'
      const childDepth = nests ? depth + 1 : depth
      if (child.type === 'thematicBreak' || emptyList || (nests && childDepth > maxNesting)) {
        // 書いたとおりの文で出す（記号も消さない）。
        children[i] = {
          type: 'paragraph',
          children: [{ type: 'text', value: rawText(child, source, lines, inside) }],
          position: child.position,
        }
        continue
      }
      if ('children' in child) {
        stack.push({ node: child, depth: childDepth, ancestors: inside })
      }
    }
  }
}

// 番号つきの番号を、書いたとおりに出す（Q-107）。
// マークダウンのふつうの決まりでは、2 つ目からの番号は無視して数え直す（「1. 2. 2026.」が 1・2・3 になる）。
// 書いた数字が別の数字に変わらないよう、項目ごとに、元の文の番号と記号（「2026.」「1)」）を印として付ける。
// 見た目は CSS が、この印を行の頭に出す（ブラウザの自動の番号は使わない）。
function markListNumbers(tree: Root, source: string) {
  walk(tree, (child) => {
    if (child.type !== 'list' || !child.ordered) return
    for (const item of child.children) {
      const offset = item.position?.start.offset
      const match = offset === undefined ? null : /^(\d{1,9})([.)])/.exec(source.slice(offset, offset + 12))
      if (match !== null) {
        item.data = {
          ...item.data,
          hProperties: { ...item.data?.hProperties, value: match[1], dataMarker: match[0] },
        }
      }
    }
  })
}

// コードの囲み（``` や ~~~）の行に、記号のあとに書いた文字（「js」「ここに貼ります」など）を、
// 枠の上に出すための印を付ける（Q-108）。部品は、最初の言葉を「言語の名前」として扱い、見せないため。
function markCodeInfo(tree: Root, source: string) {
  walk(tree, (child) => {
    if (child.type !== 'code') return
    const offset = child.position?.start.offset
    if (offset === undefined) return
    const firstLine = source.slice(offset).split('\n', 1)[0]
    const info = firstLine.replace(/^(`{3,}|~{3,})/, '').trim()
    child.data = {
      ...child.data,
      hProperties: { ...child.data?.hProperties, dataInfo: info, dataEmpty: child.value === '' ? 'true' : undefined },
    }
  })
}

// そのまま書いた URL を見つける（Q-102）。
// http:// か https:// のあとに、URL に使える半角の文字が続く所まで。全角の文字・空白で止まる。
const urlPattern = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi
// 最後に付いていたら、URL には入れない記号（文の終わりの句読点と、URL を囲んだ強調の記号）。
const trailingPunctuation = new Set(['.', ',', ':', ';', '!', '?', "'", '"', '*', '_', '~'])
// URL の中では、強調・コードとして効かせない記号（Q-112）。
const urlProtected = new Set(['*', '_', '~', '`'])

function count(text: string, char: string): number {
  let n = 0
  for (const c of text) {
    if (c === char) n++
  }
  return n
}

// URL の後ろから、文の記号と、対になっていない閉じかっこを外す。
// 例：「(https://example.com/a_(b))」の最後の ) は、開きかっこがないので外す。中の (b) は残す。
export function trimUrl(url: string): string {
  let result = url
  for (;;) {
    const last = result.at(-1)
    if (last === undefined) {
      return result
    }
    if (trailingPunctuation.has(last)) {
      result = result.slice(0, -1)
    } else if (last === ')' && count(result, ')') > count(result, '(')) {
      result = result.slice(0, -1)
    } else if (last === ']' && count(result, ']') > count(result, '[')) {
      result = result.slice(0, -1)
    } else {
      return result
    }
  }
}

// 1 つの文字の点を、「文字」「リンク」「文字」…に分ける。URL がなければ null。
function splitUrls(text: string): PhrasingContent[] | null {
  const parts: PhrasingContent[] = []
  let rest = 0
  for (const match of text.matchAll(urlPattern)) {
    // 「](」から先は URL に入れない（Q-112。生の文字に戻した深い行の中でも、ふつうの行と同じ行き先にする）。
    const cut = match[0].indexOf('](')
    const url = trimUrl(cut === -1 ? match[0] : match[0].slice(0, cut))
    // 「https://」だけで、そのあとが何もないものは、リンクにしない。
    if (!/^https?:\/\/[^/]/i.test(url)) {
      continue
    }
    const start = match.index
    if (start > rest) {
      parts.push({ type: 'text', value: text.slice(rest, start) })
    }
    const link: Link = { type: 'link', url, children: [{ type: 'text', value: url }] }
    parts.push(link)
    rest = start + url.length
  }
  if (parts.length === 0) {
    return null
  }
  if (rest < text.length) {
    parts.push({ type: 'text', value: text.slice(rest) })
  }
  return parts
}

// 文字の点の中の URL を、リンクにする。リンクの中（[文字](URL) の文字）と、コードの中は見ない
// （コードは「文字の点」ではないので、もともと見ない）。
function linkifyUrls(tree: Root) {
  const stack: Parent[] = [tree]
  while (stack.length > 0) {
    const parent = stack.pop()!
    const children = parent.children as RootContent[]
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child.type === 'text') {
        const parts = splitUrls((child as Text).value)
        if (parts !== null) {
          children.splice(i, 1, ...(parts as RootContent[]))
          i += parts.length - 1
        }
      } else if (child.type !== 'link' && 'children' in child) {
        stack.push(child)
      }
    }
  }
}

// 空行を書いた数だけあける（Q-101）。
// マークダウンのふつうの決まりでは、何行あけても段落の区切り 1 つになる。
// 並んだかたまり（段落・引用・箇条書きなど）の間に、元の文で何行あいていたかを数え、
// 次のかたまりに「n 行あける」印を付ける（見た目は CSS の md-gap）。
function markGaps(tree: Root) {
  walk(tree, (child, index, parent) => {
    const before = (parent.children as RootContent[])[index - 1]
    const end = before?.position?.end.line
    const start = child.position?.start.line
    if (end === undefined || start === undefined) return
    const gap = start - end - 1
    if (gap > 0) {
      // 部品が付けた印（コードの言語の名前など）を消さないよう、置きかえずに足す。
      const before = child.data?.hProperties?.className
      const classes = Array.isArray(before) ? before.map(String) : typeof before === 'string' ? [before] : []
      child.data = {
        ...child.data,
        hProperties: { ...child.data?.hProperties, className: [...classes, 'md-gap'], style: `--md-gap: ${gap}` },
      }
    }
  })
}

// 1 行のコードの中の改行を、空白に変えずに残す（Q-111）。部品の「1 行のコードを HTML にする所」の差しかえ。
export function inlineCodeKeepingNewlines(
  state: { patch(from: Nodes, to: Element | ElementContent): void; applyData(from: Nodes, to: Element): Element },
  node: InlineCode,
): Element {
  const text: ElementContent = { type: 'text', value: node.value }
  state.patch(node, text)
  const result: Element = { type: 'element', tagName: 'code', properties: {}, children: [text] }
  state.patch(node, result)
  return state.applyData(node, result)
}

// 複数行のコードの印（空行の md-gap・``` のあとの文字・中身が空か）を、中の code から外の pre へ移す。
// 部品は、印を中の code に付けるが、空行をあけるのも、枠の上に文字を出すのも、外の枠の仕事のため。
function liftCodeProperties(pre: Element) {
  const code = pre.children.find((child): child is Element => child.type === 'element' && child.tagName === 'code')
  if (code === undefined) return
  const props = code.properties
  const classes = Array.isArray(props.className) ? props.className.map(String) : []
  if (classes.includes('md-gap')) {
    pre.properties.className = ['md-gap']
    // 中の code には、言語の名前（language-js など）の印だけを残す。
    pre.properties.style = props.style
    props.className = classes.filter((name) => name !== 'md-gap')
    delete props.style
  }
  for (const key of ['dataInfo', 'dataEmpty']) {
    if (props[key] !== undefined) {
      pre.properties[key] = props[key]
      delete props[key]
    }
  }
}

const blockTags = new Set(['p', 'ul', 'ol', 'li', 'blockquote', 'pre', 'div'])

// HTML にしたあとの木から、かたまりの間と、改行の印（br）のあとに入る改行だけの文字を消す。
// 本文は、続いた空白を出すために「書いたとおりに空白を出す」CSS にしているので、
// これが残ると、余計な空行が出てしまう（br のあとに残ると、改行 1 つが空行に見える）。
export function rehypeDropBlockNewlines() {
  return (tree: HastRoot) => {
    const stack: (HastRoot | Element)[] = [tree]
    while (stack.length > 0) {
      const parent = stack.pop()!
      const children = parent.children as (HastRootContent | ElementContent)[]
      const isBlock = (node: HastRootContent | ElementContent | undefined) =>
        node !== undefined && node.type === 'element' && blockTags.has(node.tagName)
      const isBreak = (node: HastRootContent | ElementContent | undefined) =>
        node !== undefined && node.type === 'element' && node.tagName === 'br'
      const kept: (HastRootContent | ElementContent)[] = []
      for (let i = 0; i < children.length; i++) {
        const node = children[i]
        if (node.type === 'text') {
          if (/^\n+$/.test(node.value) && (isBlock(children[i - 1]) || isBlock(children[i + 1]) || parent.type === 'root')) {
            continue
          }
          // br のあとの改行の文字は、1 つだけ取る（部品が br と一緒に入れるもの。書いた文字ではない）。
          if (isBreak(children[i - 1]) && node.value.startsWith('\n')) {
            const rest = node.value.slice(1)
            if (rest !== '') {
              kept.push({ ...node, value: rest })
            }
            continue
          }
        }
        kept.push(node)
      }
      parent.children = kept as typeof parent.children
      for (const child of parent.children) {
        if (child.type === 'text' && placeholderPattern.test(child.value)) {
          // 行の頭の空白（keepLeadingSpaces が仮の文字にしたもの）を、空白に戻す。
          child.value = fromPlaceholders(child.value)
        }
        if (child.type === 'element') {
          if (child.tagName === 'pre') {
            liftCodeProperties(child)
          }
          stack.push(child)
        }
      }
    }
  }
}
