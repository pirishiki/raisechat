import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment } from '../api/attachments.ts'
import { canRestore, composeSlot, readSlot, resetAttachmentUploadsForTest, restoreAttachments } from './attachmentUploads.ts'
import {
  forgetMessageDrafts,
  forgetReasons,
  forgetReasonsEverywhere,
  forgetSentMessage,
  hasReason,
  hasUnsentMessages,
  markRefused,
  moveThreadDraftToLost,
  readMessageDraft,
  resetMessageDraftMemory,
  returnPendingToDraft,
  unmarkRefused,
  writeDraftBody,
  writeMessageDraft,
  type PendingSend,
} from './messageDrafts.ts'
import { deliver } from '../messages/outbox.ts'
import { json } from '../test/helpers.tsx'
import { closeUser, reopenUser } from './tabGuard.ts'
import { LOGIN_EXPIRED_MESSAGE, LOGIN_REASONS, NOT_JOINED_MESSAGE, SENT_THEN_DELETED_MESSAGE, reasonUnderThin } from './sendReasons.ts'

// L-204：断られた文の覚え（docs/matrix-typed-while-sending.md の K4〜K6・K12・K13・K16）。画面は typedWhileSending.matrix.test.tsx。

const USER = 5
const KEY = 'key-aaaaaaaaaaaaaaaa'
const NEW_KEY = 'key-bbbbbbbbbbbbbbbb'
const THREAD = { conversationId: 7, parentId: 30 }
const att = (id: number): Attachment => ({ id, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: `${id}.png`, width: 1, height: 1 })
const sent = (body: string, more: Partial<PendingSend> = {}): PendingSend => ({ body, clientKey: KEY, ...more })

beforeEach(() => {
  sessionStorage.clear()
  resetMessageDraftMemory()
  resetAttachmentUploadsForTest()
})
afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})

describe('断られた印（K5）', () => {
  const refused = { canResend: false, reason: '長すぎます', unavailableIds: [3] }

  it('待つ間にログアウトして入り直していても、「合言葉が別の送信のもの」なら合言葉を新しくする（古い合言葉の行が届いても、文を片づけない）', async () => {
    writeMessageDraft(USER, 7, { body: '', pending: sent('送った文') })
    let answer: (res: Response) => void = () => {}
    vi.stubGlobal('fetch', () => new Promise<Response>((r) => (answer = r)))
    const done = deliver(USER, 3, 7, sent('送った文'))
    closeUser(USER)
    reopenUser(USER)
    answer(json(409, { code: 'client_key_mismatch', message: '断り' }))
    await done
    vi.unstubAllGlobals()
    const { pending } = readMessageDraft(USER, 7)
    expect([pending?.body, pending?.refused?.canResend, pending?.clientKey === KEY]).toEqual(['送った文', false, false])
  })

  it('付けると、合言葉・文・添付・入力欄の文は変わらず、読み込み直しても残る', () => {
    writeMessageDraft(USER, 7, { body: '次の文', pending: sent('送った文', { attachments: [att(3)] }) })
    markRefused(USER, 7, KEY, refused)
    resetMessageDraftMemory()
    expect(readMessageDraft(USER, 7)).toEqual({ body: '次の文', pending: sent('送った文', { attachments: [att(3)], refused }) })
  })

  it('合言葉が違う時は、付けない', () => {
    writeMessageDraft(USER, 7, { body: '', pending: sent('送った文') })
    markRefused(USER, 7, NEW_KEY, refused)
    expect(readMessageDraft(USER, 7).pending).toEqual(sent('送った文'))
  })

  it('合言葉を新しくすると、前の合言葉の行では片づかない（D5）', () => {
    writeMessageDraft(USER, 7, { body: '', pending: sent('送った文') })
    markRefused(USER, 7, KEY, refused, NEW_KEY)
    forgetSentMessage(USER, 7, KEY)
    expect(readMessageDraft(USER, 7).pending).toEqual({ ...sent('送った文', { refused }), clientKey: NEW_KEY })
  })

  it('外すと、印だけが消える。書けなければ false を返し、ページの中では外れている', () => {
    writeMessageDraft(USER, 7, { body: '次の文', pending: sent('送った文', { refused }) })
    expect(unmarkRefused(USER, 7, KEY)).toBe(true)
    expect(readMessageDraft(USER, 7)).toEqual({ body: '次の文', pending: sent('送った文') })
    markRefused(USER, 7, KEY, refused)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('いっぱい')
    })
    expect(unmarkRefused(USER, 7, KEY)).toBe(false)
    expect(readMessageDraft(USER, 7).pending).toEqual(sent('送った文'))
  })

  it.each([
    ['canResend がない', { reason: 'x' }],
    ['文字', 'x'],
    ['空', null],
  ])('形の違う印（%s）は、ないものとして読む。文は残る', (_name, bad) => {
    sessionStorage.setItem(`raisechat:message-drafts:${USER}`, JSON.stringify({ 7: { body: '', pending: { ...sent('送った文'), refused: bad } } }))
    expect(readMessageDraft(USER, 7).pending).toEqual(sent('送った文'))
  })

  it('印の中の、形の違う理由・番号だけを捨てる', () => {
    sessionStorage.setItem(
      `raisechat:message-drafts:${USER}`,
      JSON.stringify({ 7: { body: '', pending: { ...sent('送った文'), refused: { canResend: true, reason: 3, unavailableIds: ['a', 0, 4] } } } }),
    )
    expect(readMessageDraft(USER, 7).pending?.refused).toEqual({ canResend: true, unavailableIds: [4] })
  })

  it('断られた文も「送れていないメッセージ」に数え、ほかのタブのログアウトでは、印ごと残る（Q-68・Q-70）', () => {
    writeMessageDraft(USER, 7, { body: '次の文', pending: sent('送った文', { refused }) })
    expect(hasUnsentMessages(USER)).toBe(true)
    forgetMessageDrafts(USER, 1)
    expect(readMessageDraft(USER, 7)).toEqual({ body: '', pending: sent('送った文', { refused }) })
  })
})

describe('入力欄だけを書く（K5・K16）', () => {
  it('薄いメッセージは、覚えてあるまま残る。片づいたあとは、生き返らない', () => {
    writeMessageDraft(USER, 7, { body: '', pending: sent('送った文') })
    writeDraftBody(USER, 7, '次')
    expect(readMessageDraft(USER, 7)).toEqual({ body: '次', pending: sent('送った文') })
    forgetSentMessage(USER, 7, KEY)
    writeDraftBody(USER, 7, '次の文')
    expect(readMessageDraft(USER, 7)).toEqual({ body: '次の文', pending: null })
  })

  it('入力欄の理由は消し、「届いたあとに削除されました」は残す', () => {
    writeMessageDraft(USER, 7, { body: 'a', pending: null, returnedError: '長すぎます' })
    writeDraftBody(USER, 7, 'ab')
    expect(readMessageDraft(USER, 7)).toEqual({ body: 'ab', pending: null })
    writeMessageDraft(USER, 7, { body: 'a', pending: null, returnedError: SENT_THEN_DELETED_MESSAGE })
    writeDraftBody(USER, 7, 'ab')
    expect(readMessageDraft(USER, 7).returnedError).toBe(SENT_THEN_DELETED_MESSAGE)
  })
})

describe('同じ文でも、まとめない（K6）', () => {
  it('送れた時：送った文と同じ文を打っていても、入力欄の文は残る', () => {
    writeMessageDraft(USER, 7, { body: '了解です', pending: sent('了解です') })
    forgetSentMessage(USER, 7, KEY)
    expect(readMessageDraft(USER, 7)).toEqual({ body: '了解です', pending: null })
  })

  it('枠へ移す時：同じ文が、送った分と打った分の 2 つとも出る。前からある同じ枠とも、まとめない', () => {
    writeMessageDraft(USER, THREAD, { body: '了解です', pending: sent('了解です'), lostEdits: [{ messageId: 30, body: '了解です' }] })
    expect(moveThreadDraftToLost(USER, THREAD, 30)).toBe(true)
    expect(readMessageDraft(USER, THREAD).lostEdits?.map((l) => l.body)).toEqual(['了解です', '了解です', '了解です'])
  })

  it('枠へ移しても、「届いたあとに削除されました」は残る', () => {
    writeMessageDraft(USER, THREAD, { body: '次の文', pending: null, returnedError: SENT_THEN_DELETED_MESSAGE })
    moveThreadDraftToLost(USER, THREAD, 30)
    expect(readMessageDraft(USER, THREAD)).toMatchObject({ body: '', returnedError: SENT_THEN_DELETED_MESSAGE })
  })
})

describe('入力欄に戻す（K12）', () => {
  it.each([
    ['両方に文がある', '断られた文', '次の文', '断られた文\n次の文'],
    ['入力欄が空', '断られた文', '', '断られた文'],
    ['入力欄が空白だけ', '断られた文', ' \n ', '断られた文'],
    ['断られた文が空（添付だけ）', '', '次の文', '次の文'],
    ['同じ文', '了解です', '了解です', '了解です\n了解です'],
  ])('文のつなぎ方：%s', (_name, refusedText, typed, want) => {
    writeMessageDraft(USER, 7, { body: typed, pending: sent(refusedText, { refused: { canResend: false, reason: '長すぎます' } }) })
    expect(returnPendingToDraft(USER, 7, KEY)).toEqual({ body: want, pending: null, returnedError: '長すぎます' })
  })

  it('合わせて 10 個までなら戻せる。11 個は戻せない。同じ添付は 1 つに数える', () => {
    const slot = composeSlot(7)
    restoreAttachments(USER, slot, [1, 2, 3, 4, 5, 6, 7, 8].map(att))
    expect(canRestore(USER, slot, [att(9), att(10)])).toBe(true)
    expect(canRestore(USER, slot, [att(9), att(10), att(11)])).toBe(false)
    expect(canRestore(USER, slot, [att(1), att(9), att(10)])).toBe(true)
  })

  it('途中で落ちて、薄いメッセージと見本の両方に同じ添付があれば、開き直した時に、見本から外す（I10）', () => {
    const slot = composeSlot(7)
    restoreAttachments(USER, slot, [att(1), att(2)])
    writeMessageDraft(USER, 7, { body: '', pending: sent('', { attachments: [att(1)] }) })
    writeMessageDraft(USER, 8, { body: '', pending: sent('', { attachments: [att(2)] }) })
    resetAttachmentUploadsForTest()
    // 外すのは、同じ場所の薄いメッセージにある分だけ。
    expect(readSlot(USER, slot).items.map((i) => i.attachment?.id)).toEqual([2])
    expect(readMessageDraft(USER, 7).pending?.attachments).toEqual([att(1)])
  })
})

describe('当てはまらない理由を消す（K13）', () => {
  it('印と入力欄の、両方から消す。種類・文・ほかの理由は残す', () => {
    writeMessageDraft(USER, 7, { body: 'a', pending: sent('送った文', { refused: { canResend: true, reason: NOT_JOINED_MESSAGE } }) })
    writeMessageDraft(USER, THREAD, { body: 'b', pending: null, returnedError: NOT_JOINED_MESSAGE })
    writeMessageDraft(USER, 8, { body: 'c', pending: null, returnedError: SENT_THEN_DELETED_MESSAGE })
    for (const place of [7, THREAD, 8]) {
      forgetReasons(USER, place, [NOT_JOINED_MESSAGE])
      expect(hasReason(USER, place, [NOT_JOINED_MESSAGE])).toBe(false)
    }
    expect(readMessageDraft(USER, 7)).toEqual({ body: 'a', pending: sent('送った文', { refused: { canResend: true } }) })
    expect(readMessageDraft(USER, THREAD)).toEqual({ body: 'b', pending: null })
    expect(readMessageDraft(USER, 8).returnedError).toBe(SENT_THEN_DELETED_MESSAGE)
  })

  it('その人の全部の場所から消す（ログインし直した時）。ほかの人の分は残す', () => {
    const draft = { body: '', pending: sent('送った文', { refused: { canResend: true, reason: LOGIN_EXPIRED_MESSAGE } }) }
    writeMessageDraft(USER, 7, draft)
    writeMessageDraft(USER, THREAD, draft)
    writeMessageDraft(6, 7, draft)
    forgetReasonsEverywhere(USER, LOGIN_REASONS)
    expect(hasReason(USER, 7, LOGIN_REASONS)).toBe(false)
    expect(hasReason(USER, THREAD, LOGIN_REASONS)).toBe(false)
    expect(hasReason(6, 7, LOGIN_REASONS)).toBe(true)
  })
})

it('薄いメッセージの下の文は、出ているボタンだけを指す（文の表の文 1〜文 6）', () => {
  const both = (reason: string) => [reasonUnderThin(reason, true), reasonUnderThin(reason, false)]
  expect(both('送れなかった添付があります。印の付いた添付を外して、もう一度選んでください。')).toEqual([
    '送れなかった添付があります。「入力欄に戻す」を押して、印の付いた添付を外してください。',
    '送れなかった添付があります。',
  ])
  expect(both('送れませんでした。もう一度送ってください。')).toEqual(['「入力欄に戻す」を押して、もう一度送ってください。', null])
  expect(both('メッセージのデータが大きすぎます。絵文字や記号を減らしてください')).toEqual([
    'メッセージのデータが大きすぎます。「入力欄に戻す」を押して、絵文字や記号を減らしてください。',
    'メッセージのデータが大きすぎます。',
  ])
  expect(both(NOT_JOINED_MESSAGE)).toEqual([NOT_JOINED_MESSAGE, NOT_JOINED_MESSAGE])
})
