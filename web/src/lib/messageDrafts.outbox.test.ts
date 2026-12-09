import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearMessageDraft,
  discardPending,
  readMessageDraft,
  returnPendingToDraft,
  writeMessageDraft,
  type MessageDraft,
} from './messageDrafts.ts'

// かたまり 4 で足した、送った文（薄いメッセージ）の扱いのテスト（F-11「直さないと送れない断り」「取り消す」「書きかけを覚える場所（Q-30）」）。
// 形は今までどおり { body（書きかけ）, pending: { body（送った文）, clientKey（合言葉）} | null }。
// 約束：returnPendingToDraft は、合言葉が違えば何も変えず、戻したあとの書きかけを返す。discardPending は、合言葉が違えば何も変えない。

const EMPTY: MessageDraft = { body: '', pending: null }
const KEY_A = 'key-aaaaaaaaaaaaaaaa'
const KEY_B = 'key-bbbbbbbbbbbbbbbb'

beforeEach(() => {
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})

describe('returnPendingToDraft：送った文を、書きかけに戻す（直さないと送れない断り）', () => {
  it('書きかけが空なら、書きかけが「送った文」になり、pending は null。戻したあとの書きかけを返す', () => {
    writeMessageDraft(1, 7, { body: '', pending: { body: '送った文', clientKey: KEY_A } })

    const returned = returnPendingToDraft(1, 7, KEY_A)

    expect(returned).toEqual({ body: '送った文', pending: null })
    expect(readMessageDraft(1, 7)).toEqual({ body: '送った文', pending: null })
  })

  it('書きかけに別の文があれば、「送った文 + 改行 + 書きかけ」にする（どちらの文も捨てない）', () => {
    writeMessageDraft(1, 7, { body: 'あとから書いた文', pending: { body: '送った文', clientKey: KEY_A } })

    const returned = returnPendingToDraft(1, 7, KEY_A)

    expect(returned).toEqual({ body: '送った文\nあとから書いた文', pending: null })
    expect(readMessageDraft(1, 7)).toEqual({ body: '送った文\nあとから書いた文', pending: null })
  })

  it('送った文に改行や前後の空白があっても、そのまま戻す', () => {
    writeMessageDraft(1, 7, { body: '', pending: { body: '  一行目\n二行目  ', clientKey: KEY_A } })

    expect(returnPendingToDraft(1, 7, KEY_A).body).toBe('  一行目\n二行目  ')
  })

  it('合言葉が違えば、何も変えない。今の書きかけを、そのまま返す', () => {
    const draft: MessageDraft = { body: '書きかけ', pending: { body: '送った文', clientKey: KEY_A } }
    writeMessageDraft(1, 7, draft)

    const returned = returnPendingToDraft(1, 7, KEY_B)

    expect(returned).toEqual(draft)
    expect(readMessageDraft(1, 7)).toEqual(draft)
  })

  it('送っている最中の記録がなければ、何も変えない', () => {
    writeMessageDraft(1, 7, { body: '書きかけ', pending: null })

    const returned = returnPendingToDraft(1, 7, KEY_A)

    expect(returned).toEqual({ body: '書きかけ', pending: null })
    expect(readMessageDraft(1, 7)).toEqual({ body: '書きかけ', pending: null })
  })

  it('何も覚えていない会話でも、例外を出さず、空の書きかけを返す', () => {
    expect(() => returnPendingToDraft(1, 7, KEY_A)).not.toThrow()
    expect(returnPendingToDraft(1, 7, KEY_A)).toEqual(EMPTY)
    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
  })

  it('ほかの会話・ほかの人の記録には触らない', () => {
    writeMessageDraft(1, 7, { body: '', pending: { body: '七番の文', clientKey: KEY_A } })
    writeMessageDraft(1, 8, { body: '', pending: { body: '八番の文', clientKey: KEY_A } })
    writeMessageDraft(2, 7, { body: '', pending: { body: '次郎の文', clientKey: KEY_A } })

    returnPendingToDraft(1, 7, KEY_A)

    expect(readMessageDraft(1, 8)).toEqual({ body: '', pending: { body: '八番の文', clientKey: KEY_A } })
    expect(readMessageDraft(2, 7)).toEqual({ body: '', pending: { body: '次郎の文', clientKey: KEY_A } })
  })
})

describe('discardPending：薄いメッセージを捨てる（取り消す）', () => {
  it('pending だけが消え、書きかけ（body）は残る', () => {
    writeMessageDraft(1, 7, { body: '書きかけ', pending: { body: '送った文', clientKey: KEY_A } })

    discardPending(1, 7, KEY_A)

    expect(readMessageDraft(1, 7)).toEqual({ body: '書きかけ', pending: null })
  })

  it('書きかけが空なら、その会話の記録は、空の書きかけとして読める', () => {
    writeMessageDraft(1, 7, { body: '', pending: { body: '送った文', clientKey: KEY_A } })

    discardPending(1, 7, KEY_A)

    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
  })

  it('合言葉が違えば、何も変えない', () => {
    const draft: MessageDraft = { body: '書きかけ', pending: { body: '送った文', clientKey: KEY_A } }
    writeMessageDraft(1, 7, draft)

    discardPending(1, 7, KEY_B)

    expect(readMessageDraft(1, 7)).toEqual(draft)
  })

  it('何も覚えていない会話でも、例外を出さない', () => {
    expect(() => discardPending(1, 7, KEY_A)).not.toThrow()
    expect(readMessageDraft(1, 7)).toEqual(EMPTY)
  })

  it('ほかの会話・ほかの人の記録には触らない', () => {
    writeMessageDraft(1, 7, { body: '', pending: { body: '七番の文', clientKey: KEY_A } })
    writeMessageDraft(1, 8, { body: '', pending: { body: '八番の文', clientKey: KEY_A } })
    writeMessageDraft(2, 7, { body: '', pending: { body: '次郎の文', clientKey: KEY_A } })

    discardPending(1, 7, KEY_A)

    expect(readMessageDraft(1, 8).pending).toEqual({ body: '八番の文', clientKey: KEY_A })
    expect(readMessageDraft(2, 7).pending).toEqual({ body: '次郎の文', clientKey: KEY_A })
  })
})

describe('sessionStorage に書けないとき（ページの中＝メモリーに覚える）', () => {
  // メモリーは、テストのあいだ消えずに残るかもしれないので、このブロックのテストは、ほかと重ならない番号の人・会話を使う。
  // 最後に、clearMessageDraft で自分の分を片づける。
  const touched: [number, number][] = []

  function failSetItem() {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱい', 'QuotaExceededError')
    })
  }

  function use(userId: number, conversationId: number): [number, number] {
    touched.push([userId, conversationId])
    return [userId, conversationId]
  }

  afterEach(() => {
    vi.restoreAllMocks()
    for (const [userId, conversationId] of touched.splice(0)) {
      clearMessageDraft(userId, conversationId)
    }
  })

  it('setItem が失敗しても、writeMessageDraft は false を返し、readMessageDraft で同じ中身が読める', () => {
    failSetItem()
    const [userId, conversationId] = use(901, 701)
    const draft: MessageDraft = { body: '書きかけ', pending: { body: '送った文', clientKey: KEY_A } }

    expect(writeMessageDraft(userId, conversationId, draft)).toBe(false)

    expect(readMessageDraft(userId, conversationId)).toEqual(draft)
  })

  it('書き直せば、新しいほうが読める', () => {
    failSetItem()
    const [userId, conversationId] = use(902, 702)
    writeMessageDraft(userId, conversationId, { body: '前', pending: null })

    writeMessageDraft(userId, conversationId, { body: '後', pending: { body: '送った文', clientKey: KEY_A } })

    expect(readMessageDraft(userId, conversationId)).toEqual({ body: '後', pending: { body: '送った文', clientKey: KEY_A } })
  })

  it('人ごと・会話ごとに分かれている。別の人・別の会話には出ない', () => {
    failSetItem()
    const [taro, general] = use(903, 703)
    const [jiro] = use(904, 703)
    const [, random] = use(903, 704)
    writeMessageDraft(taro, general, { body: '太郎の七番', pending: null })

    expect(readMessageDraft(jiro, general)).toEqual(EMPTY)
    expect(readMessageDraft(taro, random)).toEqual(EMPTY)

    writeMessageDraft(jiro, general, { body: '次郎の七番', pending: null })
    writeMessageDraft(taro, random, { body: '太郎の八番', pending: null })

    expect(readMessageDraft(taro, general).body).toBe('太郎の七番')
    expect(readMessageDraft(jiro, general).body).toBe('次郎の七番')
    expect(readMessageDraft(taro, random).body).toBe('太郎の八番')
  })

  it('空の書きかけ（pending もなし）を書くと、その会話の記録は消える', () => {
    failSetItem()
    const [userId, conversationId] = use(905, 705)
    writeMessageDraft(userId, conversationId, { body: '消える', pending: null })

    writeMessageDraft(userId, conversationId, { body: '', pending: null })

    expect(readMessageDraft(userId, conversationId)).toEqual(EMPTY)
  })

  it('returnPendingToDraft・discardPending も、メモリーの記録に効く', () => {
    failSetItem()
    const [userId, conversationId] = use(906, 706)
    writeMessageDraft(userId, conversationId, { body: '', pending: { body: '送った文', clientKey: KEY_A } })

    expect(returnPendingToDraft(userId, conversationId, KEY_A)).toEqual({ body: '送った文', pending: null })
    expect(readMessageDraft(userId, conversationId)).toEqual({ body: '送った文', pending: null })

    writeMessageDraft(userId, conversationId, { body: '', pending: { body: '次の送った文', clientKey: KEY_B } })
    discardPending(userId, conversationId, KEY_B)
    expect(readMessageDraft(userId, conversationId)).toEqual(EMPTY)
  })

  it('合言葉が違えば、メモリーの記録も変えない', () => {
    failSetItem()
    const [userId, conversationId] = use(907, 707)
    const draft: MessageDraft = { body: '書きかけ', pending: { body: '送った文', clientKey: KEY_A } }
    writeMessageDraft(userId, conversationId, draft)

    returnPendingToDraft(userId, conversationId, KEY_B)
    discardPending(userId, conversationId, KEY_B)

    expect(readMessageDraft(userId, conversationId)).toEqual(draft)
  })

  it('clearMessageDraft で、メモリーの記録も消える（ほかの会話は残る）', () => {
    failSetItem()
    const [userId, conversationId] = use(908, 708)
    const [, other] = use(908, 709)
    writeMessageDraft(userId, conversationId, { body: '消す', pending: null })
    writeMessageDraft(userId, other, { body: '残す', pending: null })

    clearMessageDraft(userId, conversationId)

    expect(readMessageDraft(userId, conversationId)).toEqual(EMPTY)
    expect(readMessageDraft(userId, other).body).toBe('残す')
  })
})
