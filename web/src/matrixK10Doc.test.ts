// 設計書 docs/matrix-k10.md の「3.2 表」が、表の本体（test/hideMatrixTable.ts の TABLE）と同じかを確かめる（Q-506）。
// 文書は手で直さず、MATRIX_DOC_WRITE=1 を付けてこのテストを走らせると書き出す。
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DOC_BEGIN, DOC_END, extractMatrix, renderMatrix } from './test/matrixDoc.ts'

// jsdom の中では import.meta.url が file: でないので、policyDoc.test.ts と同じく、web から見た道で読む。
const docPath = resolve(process.cwd(), '..', 'docs', 'matrix-k10.md')

describe('設計書の K10 の表は、表の本体の写し', () => {
  it('docs/matrix-k10.md の書き出しの範囲が、TABLE から作ったものと同じ', () => {
    const doc = readFileSync(docPath, 'utf8')
    const want = renderMatrix()
    if (process.env.MATRIX_DOC_WRITE === '1') {
      const now = extractMatrix(doc)
      // 印がまだなければ「3.2 表」の見出しの下の 1 段落を置きかえる。
      const next =
        now !== null
          ? doc.replace(now, want)
          : doc.replace(/(### 3\.2 表\n\n)[^\n]*\n?/, `$1${want}\n`)
      writeFileSync(docPath, next, 'utf8')
      return
    }
    const got = extractMatrix(doc)
    expect(got, `${DOC_BEGIN} 〜 ${DOC_END} が文書にない`).not.toBeNull()
    expect(got, '文書の表が TABLE とちがう（MATRIX_DOC_WRITE=1 で書き出し直す）').toBe(want)
  })
})
