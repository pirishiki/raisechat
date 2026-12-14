import type { Element, ElementContent, Root, RootContent, Text } from 'hast'
import { findHits } from './searchWords.ts'

// 検索の結果の本文で、当たった言葉を <mark> で囲む rehype の部品（画面設計書 S-06「当たった言葉に色をつける」）。
//
// マークダウンを HTML の木にしたあとで動くので、見えている文字（メンションは「@表示名」になったあと）だけを比べる。
// 「**会**議」のように、太字などの区切りをまたいで当たるときは、まとまり（段落・一覧の 1 行・コードの枠など）の中の
// 文字をつないで比べ、当たった所を、文字の切れ目ごとに別の <mark> で囲む（見た目は続いた 1 つの囲みになる）。

// 文の中に置く要素（中の文字は、外側のまとまりの文字とつないで比べる）。これ以外の要素は、まとまりの区切りにする。
const INLINE = new Set(['a', 'strong', 'em', 'del', 's', 'code', 'span', 'b', 'i', 'mark', 'sub', 'sup', 'kbd'])

type Piece = { node: Text; parent: Root | Element }

// 木を順に見て、まとまりごとの文字の切れ端を集める。
function collectRuns(tree: Root): Piece[][] {
  const runs: Piece[][] = []
  let run: Piece[] = []
  const cut = () => {
    if (run.length > 0) {
      runs.push(run)
      run = []
    }
  }
  const visit = (parent: Root | Element) => {
    for (const child of parent.children as (RootContent | ElementContent)[]) {
      if (child.type === 'text') {
        run.push({ node: child, parent })
      } else if (child.type === 'element') {
        // 改行（br）と、まとまりの要素は区切り。中も見る。
        const inline = INLINE.has(child.tagName)
        if (!inline) cut()
        visit(child)
        if (!inline) cut()
      }
    }
  }
  visit(tree)
  cut()
  return runs
}

// まとまり 1 つの中で当たった所を囲む。
function markRun(run: Piece[], words: readonly string[]) {
  const text = run.map((p) => p.node.value).join('')
  const hits = findHits(text, words)
  if (hits.length === 0) {
    return
  }
  let offset = 0
  for (const piece of run) {
    const value = piece.node.value
    const from = offset
    const to = offset + value.length
    offset = to
    // この切れ端にかかる範囲だけを、切れ端の中の位置にして集める。
    const local = hits
      .filter((h) => h.start < to && h.end > from)
      .map((h) => ({ start: Math.max(h.start, from) - from, end: Math.min(h.end, to) - from }))
    if (local.length === 0) {
      continue
    }
    const parts: ElementContent[] = []
    let at = 0
    for (const h of local) {
      if (h.start > at) {
        parts.push({ type: 'text', value: value.slice(at, h.start) })
      }
      parts.push({
        type: 'element',
        tagName: 'mark',
        properties: { className: ['search-hit'] },
        children: [{ type: 'text', value: value.slice(h.start, h.end) }],
      })
      at = h.end
    }
    if (at < value.length) {
      parts.push({ type: 'text', value: value.slice(at) })
    }
    const siblings = piece.parent.children as (RootContent | ElementContent)[]
    const index = siblings.indexOf(piece.node)
    siblings.splice(index, 1, ...parts)
  }
}

// rehype の部品。words が空なら何もしない。
export function rehypeSearchMarks(options: { words: readonly string[] }) {
  return (tree: Root) => {
    if (options.words.length === 0) {
      return
    }
    // 先に全部のまとまりを集めてから囲む（囲みながら木を見ると、足した <mark> の中をもう一度見てしまう）。
    for (const run of collectRuns(tree)) {
      markRun(run, options.words)
    }
  }
}
