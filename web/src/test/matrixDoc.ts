// 設計書 docs/matrix-k10.md の「3.2 表」を、表の本体（hideMatrixTable.ts の TABLE）から書き出す（テストの道具）。
// 表の本体は 1 か所（TABLE）にして、文書はその写しにする。写しが本体と同じかは matrixK10Doc.test.ts が確かめる。
import { EVENTS, STATES, TABLE } from './hideMatrixTable.ts'

export const DOC_BEGIN = '<!-- 表の書き出し：ここから（手で直さない。web で MATRIX_DOC_WRITE=1 npx vitest run src/matrixK10Doc.test.ts） -->'
export const DOC_END = '<!-- 表の書き出し：ここまで -->'

// 表の中の「|」と改行は、マークダウンの表をこわすので置きかえる。
function cellText(raw: string): string {
  return raw.replace(/\|/g, '｜').replace(/\r?\n/g, ' ')
}

export function renderMatrix(): string {
  const out: string[] = [DOC_BEGIN, '']
  for (const s of STATES) {
    out.push(`#### ${s.id} ${s.name}`, '', '| 出来事 | マス |', '| --- | --- |')
    for (const e of EVENTS) {
      const raw = TABLE[s.id][e.id]
      out.push(`| ${e.id} ${e.name} | ${cellText(raw)} |`)
    }
    out.push('')
  }
  out.push(DOC_END)
  return out.join('\n')
}

// 文書から、書き出しの範囲（印から印まで）を取り出す。なければ null。
export function extractMatrix(doc: string): string | null {
  const b = doc.indexOf(DOC_BEGIN)
  const e = doc.indexOf(DOC_END)
  if (b < 0 || e < 0 || e < b) {
    return null
  }
  return doc.slice(b, e + DOC_END.length)
}
