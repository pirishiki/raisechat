import { beforeEach, describe, expect, it } from 'vitest'
import { cleanBody, forgetSentMessage, readMessageDraft, writeMessageDraft } from './messageDrafts.ts'

// PR 前のレビューで足したテスト。

const KEY_1 = 'key-0000000000000001'
const KEY_2 = 'key-0000000000000002'

beforeEach(() => {
  window.sessionStorage.clear()
})

describe('cleanBody の空白の集まり（サーバーの CleanBody と同じ一覧）', () => {
  // 同じ文字の一覧を、サーバー側は service_review_test.go の TestCleanBodyWhitespaceSet で確かめている。
  // 見えない文字は、ソースに直接書かず、番号から作る。
  const trimmed = [
    0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f,
    0x205f, 0x3000,
  ]
  it.each(trimmed)('U+%s は前後から取る', (code) => {
    const ch = String.fromCodePoint(code)
    expect(cleanBody(`${ch}本文${ch}`)).toBe('本文')
  })

  const kept = [0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]
  it.each(kept)('U+%s は取らない', (code) => {
    const ch = String.fromCodePoint(code)
    expect(cleanBody(`${ch}本文${ch}`)).toBe(`${ch}本文${ch}`)
  })

  it('改行の書き方は LF にそろえる（CR だけのものも）', () => {
    expect(cleanBody('1 行目\r\n2 行目\r3 行目')).toBe('1 行目\n2 行目\n3 行目')
  })
})

describe('forgetSentMessage：送れた送信の分だけを消す', () => {
  it('送った文と同じ文が入力欄にあっても、合言葉だけ忘れて、文は残す（待つ間に、わざと同じ文を打った。L-204 の K6）', () => {
    writeMessageDraft(1, 7, { body: ' A ', pending: { body: 'A', clientKey: KEY_1 } })
    forgetSentMessage(1, 7, KEY_1)
    expect(readMessageDraft(1, 7)).toEqual({ body: ' A ', pending: null })
  })

  it('返事を待つ間に文を書き換えていたら、合言葉だけ忘れて、文は残す', () => {
    writeMessageDraft(1, 7, { body: 'B', pending: { body: 'A', clientKey: KEY_1 } })
    forgetSentMessage(1, 7, KEY_1)
    expect(readMessageDraft(1, 7)).toEqual({ body: 'B', pending: null })
  })

  it('覚えている合言葉が別の送信のものなら、何も消さない', () => {
    const draft = { body: 'B', pending: { body: 'B', clientKey: KEY_2 } }
    writeMessageDraft(1, 7, draft)
    forgetSentMessage(1, 7, KEY_1)
    expect(readMessageDraft(1, 7)).toEqual(draft)
  })

  it('ほかの会話・ほかの人の書きかけには触らない', () => {
    writeMessageDraft(1, 7, { body: 'A', pending: { body: 'A', clientKey: KEY_1 } })
    writeMessageDraft(1, 8, { body: '会話 8', pending: null })
    writeMessageDraft(2, 7, { body: '別の人', pending: { body: '別の人', clientKey: KEY_1 } })
    forgetSentMessage(1, 7, KEY_1)
    expect(readMessageDraft(1, 8).body).toBe('会話 8')
    expect(readMessageDraft(2, 7).body).toBe('別の人')
  })
})
