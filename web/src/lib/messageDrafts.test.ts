import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanBody,
  clearMessageDraft,
  readMessageDraft,
  writeMessageDraft,
  type MessageDraft,
} from './messageDrafts.ts'

// 書きかけ（F-11・Q-30）を、そのタブの中（sessionStorage）に、人ごと・会話ごとに覚える部品のテスト。
// 中の形は実装が決める。ここでは、決まりだけを見る（決まった名前の入れ物の「中身」を壊すテストだけは、名前が約束なので使う）。

const EMPTY: MessageDraft = { body: '', pending: null }
const KEY_A = 'abcdefghijklmnop' // 16 文字
const ch = (code: number) => String.fromCodePoint(code)

function storageKeyOf(userId: number): string {
  return `raisechat:message-drafts:${userId}`
}

beforeEach(() => {
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})

describe('書きかけの読み書き', () => {
  it('何も覚えていないときは、空の書きかけ', () => {
    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
  })

  it('書いたものを、そのまま読める', () => {
    const draft: MessageDraft = { body: '書きかけ', pending: null }
    expect(writeMessageDraft(1, 7, draft)).toBe(true)
    expect(readMessageDraft(1, 7)).toEqual(draft)
  })

  it('送っている最中の記録（pending）も、本文と一緒に読める', () => {
    const draft: MessageDraft = { body: '書きかけ', pending: { body: '送った文', clientKey: KEY_A } }
    expect(writeMessageDraft(1, 7, draft)).toBe(true)
    expect(readMessageDraft(1, 7)).toEqual(draft)
  })

  it('改行や空白をふくむ本文も、入れたまま読める', () => {
    const draft: MessageDraft = { body: '  一行目\n二行目\t\n', pending: null }
    writeMessageDraft(1, 7, draft)
    expect(readMessageDraft(1, 7)).toEqual(draft)
  })

  it('同じ会話に書き直したら、新しいほうになる', () => {
    writeMessageDraft(1, 7, { body: '前', pending: null })
    writeMessageDraft(1, 7, { body: '後', pending: null })
    expect(readMessageDraft(1, 7).body).toBe('後')
  })
})

describe('人ごと・会話ごとに分かれる', () => {
  it('会話がちがえば、別の書きかけ', () => {
    writeMessageDraft(1, 7, { body: '七番', pending: null })
    writeMessageDraft(1, 8, { body: '八番', pending: null })
    expect(readMessageDraft(1, 7).body).toBe('七番')
    expect(readMessageDraft(1, 8).body).toBe('八番')
    expect(readMessageDraft(1, 9)).toEqual(EMPTY)
  })

  it('人がちがえば、同じ会話でも別の書きかけ。ほかの人の分は読めない', () => {
    writeMessageDraft(1, 7, { body: '太郎の分', pending: null })
    expect(readMessageDraft(2, 7)).toEqual(EMPTY)
    writeMessageDraft(2, 7, { body: '次郎の分', pending: null })
    expect(readMessageDraft(1, 7).body).toBe('太郎の分')
    expect(readMessageDraft(2, 7).body).toBe('次郎の分')
  })

  it('消すのは、その人のその会話だけ。ほかの会話・ほかの人の分は残る', () => {
    writeMessageDraft(1, 7, { body: '七番', pending: null })
    writeMessageDraft(1, 8, { body: '八番', pending: null })
    writeMessageDraft(2, 7, { body: '次郎の分', pending: null })

    clearMessageDraft(1, 7)

    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
    expect(readMessageDraft(1, 8).body).toBe('八番')
    expect(readMessageDraft(2, 7).body).toBe('次郎の分')
  })

  it('何も覚えていない会話を消しても、何も起きない', () => {
    expect(() => clearMessageDraft(1, 7)).not.toThrow()
    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
  })

  it('本文が空で、送っている最中の記録もないものを書くと、その会話の記録は消える。ほかの会話は残る', () => {
    writeMessageDraft(1, 7, { body: '消える', pending: null })
    writeMessageDraft(1, 8, { body: '残る', pending: null })

    writeMessageDraft(1, 7, { body: '', pending: null })

    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
    expect(readMessageDraft(1, 8).body).toBe('残る')
  })

  it('本文が空でも、送っている最中の記録があれば、残す（合言葉を忘れない）', () => {
    const draft: MessageDraft = { body: '', pending: { body: '送った文', clientKey: KEY_A } }
    writeMessageDraft(1, 7, draft)
    expect(readMessageDraft(1, 7)).toEqual(draft)
  })
})

describe('合言葉（clientKey）の形', () => {
  it.each([
    ['16 文字（いちばん短い）', 'a'.repeat(16)],
    ['64 文字（いちばん長い）', 'B'.repeat(64)],
    ['英数字と _ と -', 'Ab09_-Ab09_-Ab09_-'],
  ])('%s は、使える', (_name, key) => {
    writeMessageDraft(1, 7, { body: 'あ', pending: { body: 'い', clientKey: key } })
    expect(readMessageDraft(1, 7).pending).toEqual({ body: 'い', clientKey: key })
  })

  it.each([
    ['15 文字（短すぎる）', 'a'.repeat(15)],
    ['65 文字（長すぎる）', 'a'.repeat(65)],
    ['使えない記号をふくむ', 'abcdefghijklmno!pqr'],
    ['空白をふくむ', 'abcdefgh ijklmnop'],
    ['日本語をふくむ', 'abcdefghijklmnop合言葉'],
    ['空', ''],
  ])('%s 合言葉の記録は、送っている最中の記録なしとして読む（本文は残る）', (_name, key) => {
    writeMessageDraft(1, 7, { body: '本文', pending: { body: '送った文', clientKey: key } })
    const read = readMessageDraft(1, 7)
    expect(read.pending).toBeNull()
    expect(read.body).toBe('本文')
  })
})

describe('こわれた記録・覚えられない入れ物', () => {
  it.each([
    ['JSON として読めない', '{こわれた'],
    ['null', 'null'],
    ['数字', '123'],
    ['文字列', '"あ"'],
    ['配列', '[1,2]'],
    ['空の文字', ''],
  ])('記録が「%s」でも、例外を出さず、空の書きかけとして読む', (_name, raw) => {
    writeMessageDraft(1, 7, { body: 'あ', pending: null })
    sessionStorage.setItem(storageKeyOf(1), raw)
    expect(() => readMessageDraft(1, 7)).not.toThrow()
    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
  })

  it('こわれた記録のあとでも、新しく書けて、読める。ほかの人の記録には影響しない', () => {
    writeMessageDraft(2, 7, { body: '次郎の分', pending: null })
    sessionStorage.setItem(storageKeyOf(1), '{こわれた')

    expect(writeMessageDraft(1, 7, { body: '新しい', pending: null })).toBe(true)
    expect(readMessageDraft(1, 7).body).toBe('新しい')
    expect(readMessageDraft(2, 7).body).toBe('次郎の分')
  })

  it('書けない入れ物（setItem が投げる）では、false を返し、例外は外に出さない', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱい', 'QuotaExceededError')
    })
    let result: boolean | undefined
    expect(() => {
      result = writeMessageDraft(1, 7, { body: 'あ', pending: null })
    }).not.toThrow()
    expect(result).toBe(false)
  })

  it('読めない入れ物（getItem が投げる）では、空の書きかけとして読む。例外は外に出さない', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('使えません', 'SecurityError')
    })
    expect(() => readMessageDraft(1, 7)).not.toThrow()
    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
  })

  it('消せない入れ物（removeItem・setItem が投げる）でも、消す操作は例外を外に出さない', () => {
    writeMessageDraft(1, 7, { body: 'あ', pending: null })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('使えません', 'SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('使えません', 'SecurityError')
    })
    expect(() => clearMessageDraft(1, 7)).not.toThrow()
  })
})

describe('cleanBody（サーバーと同じ本文の直しかた）', () => {
  it('CRLF と CR を LF にする', () => {
    expect(cleanBody('あ\r\nい\rう\nえ')).toBe('あ\nい\nう\nえ')
  })

  it('前後の空白と改行を取る', () => {
    expect(cleanBody('  \n\t あいう \n\n')).toBe('あいう')
    expect(cleanBody('\r\nあ\r\n')).toBe('あ')
  })

  it.each([
    ['タブ', 0x09],
    ['改行', 0x0a],
    ['次の行（NEL）', 0x85],
    ['切れない空白', 0xa0],
    ['全角の空白', 0x3000],
    ['行の区切り', 0x2028],
    ['段落の区切り', 0x2029],
  ])('Unicode の空白（%s）も、前後から取る', (_name, code) => {
    expect(cleanBody(ch(code) + 'あ' + ch(code))).toBe('あ')
  })

  it.each([
    ['幅のない空白（BOM）', 0xfeff],
    ['幅ゼロの空白', 0x200b],
  ])('空白ではない文字（%s）は、取らない', (_name, code) => {
    expect(cleanBody(ch(code) + 'あ')).toBe(ch(code) + 'あ')
  })

  it('中の空白・改行・連続した改行は、そのまま', () => {
    expect(cleanBody('あ  い\n\n\nう')).toBe('あ  い\n\n\nう')
  })

  it('文字の形はそろえ直さない（「か」＋濁点は、そのまま）', () => {
    const decomposed = ch(0x304b) + ch(0x3099)
    expect(cleanBody(decomposed)).toBe(decomposed)
  })

  it('空白だけなら、空', () => {
    expect(cleanBody('  \r\n\t　')).toBe('')
    expect(cleanBody('')).toBe('')
  })
})
