import { describe, expect, it } from 'vitest'
import { draftKeyName } from './newWorkspaceDraft.ts'

// 合言葉を引くときの名前の形は、サーバーが名前を保存する形（names.Clean：前後の空白を取り、NFC にそろえる）と同じにする。
// 食いちがうと、サーバーには同じ名前なのに、画面が別の送信と見て別の合言葉を付け、2 つできる。
// 見えない文字は、番号から作る（ファイルに直接書くと、見分けがつかないため）。
const ch = (code: number) => String.fromCodePoint(code)

describe('draftKeyName（合言葉を引くときの名前の形）', () => {
  it('前後のふつうの空白を取る', () => {
    expect(draftKeyName('  開発チーム  ')).toBe('開発チーム')
  })

  it.each([
    ['タブ', 0x09],
    ['改行', 0x0a],
    ['次の行（NEL）', 0x85],
    ['切れない空白', 0xa0],
    ['全角の空白', 0x3000],
    ['行の区切り', 0x2028],
  ])('サーバーが空白として取る文字（%s）は、前後から取る', (_name, code) => {
    expect(draftKeyName(ch(code) + '開発' + ch(code))).toBe('開発')
  })

  it.each([
    ['幅のない空白（BOM）', 0xfeff],
    ['幅ゼロの空白', 0x200b],
  ])('サーバーが空白として取らない文字（%s）は、取らない（別の名前として扱う）', (_name, code) => {
    expect(draftKeyName(ch(code) + '開発')).toBe(ch(code) + '開発')
  })

  it('中の空白は、そのまま', () => {
    expect(draftKeyName('開発  チーム')).toBe('開発  チーム')
  })

  it('同じ見た目の文字を、1 つの形（NFC）にそろえる', () => {
    // 「か」＋濁点 と、1 文字の「が」。
    expect(draftKeyName(ch(0x304b) + ch(0x3099))).toBe(ch(0x304c))
  })
})
