// 文書の機械的な食いちがいを探す（要件定義書の Q-771）。使い方：node .github/scripts/check-docs.mjs [リポジトリの場所]
// 見るもの：① README の一覧表の漏れ ② 切れたリンク ③ 同じ番号が 2 回 ④ 表に行のない番号 ⑤ もうないコードのファイル
// 決まりの意味のずれ（前の決まりが残っているなど）は機械では分からないので、レビューで見る。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const REQUIREMENTS = 'docs/requirements.md'
// 要件定義書の表に行がなくてよい番号と、その理由。ここに足すのは、行を消した・取りやめた・ほかの PR で書く物だけ。
export const NO_ROW = {
  'L-40': '済んで、Q-289 に移した',
  'L-46': '済んで、Q-270 に移した',
  'L-47': '済んで、行を消した',
  'L-48': '済んで、Q-274 に移した',
  'L-51': '選ばなかった案の中に出てくるだけ',
  'Q-399': '取りやめた分かれ道（Q-450）',
  'Q-421': '取りやめた分かれ道（Q-450）',
  'Q-423': '取りやめた分かれ道（Q-450）',
  'Q-430': '取りやめた分かれ道（Q-450）',
  'Q-638': 'L-123 の PR で書く（Q-648）',
  'Q-647': 'L-123 の PR で書く（Q-648）',
  'Q-699': '番号の割り当ての終わりを書いた所に出てくるだけ',
}

// コードの枠（```）と `…` の中は、書き方の例なので、リンクとして読まない。
// ` を 2 つ以上並べて囲む書き方（中に ` を書くため）もあるので、同じ数で閉じる所までを 1 つと見る。
const blank = (m) => m.replace(/[^\n]/g, ' ')
const plain = (s) => s.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, blank).replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, blank)
const lineOf = (s, at) => s.slice(0, at).split('\n').length

function walk(root, dir, out = []) {
  for (const e of fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir), { withFileTypes: true }) : []) {
    if (['node_modules', 'dist', '.git'].includes(e.name)) continue
    const p = path.posix.join(dir, e.name)
    if (e.isDirectory()) walk(root, p, out)
    else out.push(p)
  }
  return out
}

export function check(root, noRow = NO_ROW) {
  const bad = []
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8')
  const docs = walk(root, 'docs').filter((f) => f.endsWith('.md'))
  const files = ['README.md', ...docs]
  const text = Object.fromEntries(files.map((f) => [f, read(f)]))

  // ① 一覧表の行（行頭が「| [」）だけを見る。本文のリンクだけで「載っている」にしない。
  const table = text['README.md'].split('\n').filter((l) => l.startsWith('| [')).join('\n')
  for (const f of docs) if (!table.includes(`](${f})`)) bad.push(`① README.md の一覧表にない：${f}`)

  // ② 相対リンクの先
  for (const f of files) {
    const s = plain(text[f])
    for (const m of s.matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)) {
      if (/^([a-z]+:|\/)/.test(m[1])) continue // よそのサイトと、アプリの中のページ
      if (!fs.existsSync(path.join(root, path.dirname(f), decodeURIComponent(m[1])))) bad.push(`② リンクの先がない：${f}:${lineOf(s, m.index)} → ${m[1]}`)
    }
  }

  // ③ 番号の行は、要件定義書の表だけにある。番号の欄には番号だけを書く（ほかの字があると、その行を数えられないため）。
  const rows = new Map()
  for (const m of text[REQUIREMENTS].matchAll(/^\|[ *]*[QL]-\d+(?!\d)(?! \|).*/gm)) bad.push(`③ 番号の欄の形がちがう：${REQUIREMENTS}:${lineOf(text[REQUIREMENTS], m.index)} ${m[0].slice(0, 40)}`)
  for (const m of text[REQUIREMENTS].matchAll(/^\| ([QL]-\d+) \|/gm)) {
    const at = lineOf(text[REQUIREMENTS], m.index)
    if (rows.has(m[1])) bad.push(`③ 同じ番号が 2 回：${m[1]}（${REQUIREMENTS}:${rows.get(m[1])} と ${at}）`)
    else rows.set(m[1], at)
  }

  // ④ 番号を指す所（文書とコード）。「Q-1〜Q-5」のような範囲は、両端だけを見る。
  const code = [...walk(root, 'web/src'), ...walk(root, 'server')].filter((f) => /\.(tsx?|go|css|sql)$/.test(f))
  const missing = new Map()
  for (const f of [...files, ...code]) for (const m of (text[f] ?? read(f)).matchAll(/(?<![A-Za-z0-9-])[QL]-\d+(?!\d)/g)) {
    if (!rows.has(m[0]) && !(m[0] in noRow) && !missing.has(m[0])) missing.set(m[0], f)
  }
  for (const [id, f] of missing) bad.push(`④ 表に行のない番号：${id}（${f}）`)
  for (const id of Object.keys(noRow)) if (rows.has(id)) bad.push(`④ 行があるのに「行がなくてよい番号」に入っている：${id}`)

  // ⑤ 今の決まりを書く文書の `…` に入れたコードのファイル。要件定義書と場面の表（matrix-*）は、その時の記録なので見ない。
  // 消したファイルの名前を書きたい時は、` で囲まずに書く。
  const known = [...code, ...walk(root, 'web').filter((f) => /\.(ts|mjs)$/.test(f)), ...walk(root, '.github')]
  for (const f of files.filter((f) => !path.basename(f).startsWith('matrix-') && f !== REQUIREMENTS)) {
    for (const m of text[f].matchAll(/`([\w./-]*\w\.(?:tsx?|go|css|sql|mjs|sh))`/g)) {
      // フォルダーも書いてあれば、フォルダーまで合うかを見る。
      const name = m[1].replace(/^(\.*\/)+/, '')
      if (!name.startsWith('_') && !known.some((k) => k === name || k.endsWith('/' + name))) bad.push(`⑤ コードのファイルがない：${f}:${lineOf(text[f], m.index)} → ${m[1]}`)
    }
  }
  return bad
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const bad = check(process.argv[2] ?? '.')
  console.log(bad.length ? bad.join('\n') + `\n文書のずれ：${bad.length} 件` : '文書のずれ：なし')
  process.exit(bad.length ? 1 : 0)
}
