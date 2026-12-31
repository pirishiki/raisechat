import { act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composeSlot, forgetAttachmentDrafts, hasUnsavedAttachments, readSlot, resetAttachmentUploadsForTest, restoreAttachments, takeAll } from './lib/attachmentUploads.ts'
import { forgetMessageDrafts, isAllRemembered, readMessageDraft, resetMessageDraftMemory, subscribeRemembered, writeMessageDraft } from './lib/messageDrafts.ts'
import { closeUser } from './lib/tabGuard.ts'
import type { Attachment } from './api/attachments.ts'
import { push } from './test/editWorld.tsx'
import { NAME, click, go, installGoneHooks, later, offline, openThread, setup, start, type } from './test/goneWorld.ts'
import { breakStorage, fillStorage } from './test/fullStorage.ts'
import { until } from './test/heldClock.ts'
import { BACK, CANCEL, RESEND, attachMain, composer, press, previews } from './test/thinStates.ts'
import { SENT, answers, field, queryField, reload, sent, thinButtons } from './test/thinWorld.ts'
import { noticeOf, threadColumn } from './test/threadWorld.tsx'

// L-204 の Q-988：タブの覚えに書けない時も、文と添付を、知らせずに消さない。
// 書ける時は、添付も残る。書けない時は「覚えておけません」と知らせる。書けるようになったら、書けなかった分も書き直す。
// 順番を混ぜた確かめは outbox.random.test.tsx（「覚えを書けなくなる」「覚えがいっぱいに近い」）。

installGoneHooks()
afterEach(() => vi.restoreAllMocks())

const LOSSY = 'このブラウザでは、書きかけを覚えておけません'
const told = () => (composer().textContent ?? '').includes(LOSSY)
const LONG = 'あ'.repeat(2000)

describe('いっぱいに近い：書ける時は、添付も残る', () => {
  it('「入力欄に戻す」のあと読み込み直しても、文も添付も残る', async () => {
    const x = setup()
    await start()
    await attachMain()
    await sent(x, answers.tooLong)
    const mend = fillStorage(20)
    await press(BACK)
    expect([field().value, previews(), told()]).toEqual([SENT, [NAME], false])
    mend()
    await reload()
    expect([field().value, previews()]).toEqual([SENT, [NAME]])
  })

  it('「送信」のあと読み込み直しても、薄いメッセージと添付が残る', async () => {
    const x = setup()
    await start()
    await attachMain()
    await type(field(), SENT)
    const mend = fillStorage(60)
    await sent(x, offline)
    expect(told()).toBe(false)
    mend()
    await reload()
    expect([field().value, previews(), thinButtons()]).toEqual(['', [], [RESEND, CANCEL]])
    expect(readMessageDraft(1, 7).pending?.attachments).toHaveLength(1)
  })

  it('文を消して場所が空いたら、書けなかった添付を書き直し、知らせが消える', async () => {
    setup()
    await start()
    await type(field(), LONG)
    const mend = fillStorage(20)
    await attachMain()
    expect([previews(), told()]).toEqual([[NAME], true])
    await type(field(), 'い')
    expect(told()).toBe(false)
    mend()
    await reload()
    expect([field().value, previews()]).toEqual(['い', [NAME]])
  })

  it('添付を外して場所が空いたら、書けなかった文を書き直し、知らせが消える', async () => {
    setup()
    await start()
    await attachMain()
    const mend = fillStorage(20)
    await type(field(), 'あ'.repeat(100))
    expect(told()).toBe(true)
    await click(composer().querySelector('.attach-remove') as HTMLElement)
    expect(told()).toBe(false)
    mend()
    await reload()
    expect([field().value, previews()]).toEqual(['あ'.repeat(100), []])
  })
})

describe('書けない：添付だけでも、知らせる（L-242）', () => {
  it('添付を選んだだけで知らせが出る。書けるようになったら、次に打った時に覚え直して消える', async () => {
    setup()
    await start()
    expect(told()).toBe(false)
    const mend = breakStorage()
    await attachMain()
    expect([previews(), told()]).toEqual([[NAME], true])
    mend()
    await type(field(), 'い')
    expect(told()).toBe(false)
    await reload()
    expect([field().value, previews()]).toEqual(['い', [NAME]])
  })

  it('スレッドの親が消えて、返信の文を枠へ移した時に書けなければ、本流の欄に知らせが出る', async () => {
    const x = setup()
    await start()
    await openThread(2)
    await type(threadColumn().querySelector('.composer textarea') as HTMLElement, '返信の書きかけ')
    expect(told()).toBe(false)
    breakStorage()
    x.w.deleteExt(2)
    x.w.lastChange += 1
    act(() => push(noticeOf(x.w)))
    await later(400)
    expect(document.querySelector<HTMLTextAreaElement>('.channel-notice textarea')?.value).toBe('返信の書きかけ')
    expect(told()).toBe(true)
  })

  it('開いた時に書けなければ、何も書いていなくても知らせが出る（文が残っている時）', async () => {
    setup()
    writeMessageDraft(1, 7, { body: '前の文', pending: null })
    breakStorage()
    await start()
    expect([field().value, told()]).toEqual(['前の文', true])
  })
})

// 場面の一覧の「入力欄の中身 × 覚えられない」のうち、添付が送れる形になっていない時。1 マス 1 本。
describe('片方だけ書けない：途中・失敗・使えない添付', () => {
  type Broken = 'message-drafts' | 'attachment-drafts'
  const marked = () => composer().querySelectorAll('.attach-preview-unavailable').length
  const interrupted = () => composer().querySelector('.attach-interrupted')?.textContent ?? ''
  const both = (name: string): [string, Broken][] => [
    [`文を書けない：${name}`, 'message-drafts'],
    [`添付を書けない：${name}`, 'attachment-drafts'],
  ]
  // 会話を移って戻る。覚えられていない分は、ページの中から戻る。
  const awayAndBack = async () => {
    await go(8)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
  }

  it.each([
    ...both('アップロードの途中 /X6/F6').map((r) => [...r, 'running'] as const),
    ...both('アップロードの失敗 /X6/F6').map((r) => [...r, 'failed'] as const),
  ])('%s', async (_n, broken, end) => {
    const x = setup()
    await start()
    await sent(x, offline)
    const mend = breakStorage(broken)
    await type(field(), '次の文')
    await attachMain(end)
    expect(told()).toBe(true)
    await awayAndBack()
    expect([field().value, previews(), told()]).toEqual(['次の文', [NAME], true])
    // 書けるようになって、次に打つと、両方とも覚え直す。
    mend()
    await type(field(), '次の文。')
    expect(told()).toBe(false)
    await reload()
    // 送れる形になっていないファイルは戻せないので、名前を知らせる（F-16）。
    expect([field().value, previews()]).toEqual(['次の文。', []])
    expect(interrupted()).toContain(NAME)
    expect(thinButtons()).toEqual([RESEND, CANCEL])
  })

  it.each(both('使えない印の添付 /X6/F8'))('%s', async (_n, broken) => {
    const x = setup()
    await start()
    await attachMain()
    await sent(x, answers.unavailable)
    const mend = breakStorage(broken)
    await press(BACK)
    expect(told()).toBe(true)
    await awayAndBack()
    expect([field().value, previews(), marked(), told()]).toEqual([SENT, [NAME], 1, true])
    mend()
    await type(field(), '直した')
    expect(told()).toBe(false)
    await reload()
    expect([field().value, previews(), marked(), thinButtons()]).toEqual(['直した', [NAME], 1, []])
  })
})

describe('覚えの置き場だけで見る', () => {
  const att = (id: number): Attachment => ({ id, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: `${id}.png`, width: 1, height: 1 })
  const slot = (place: number) => composeSlot(place)
  const ids = (place: number) => readSlot(1, slot(place)).items.map((i) => i.attachment?.id)
  const again = () => {
    resetMessageDraftMemory()
    resetAttachmentUploadsForTest()
  }

  it('1 つの会話の添付が大きくて書けなくても、ほかの会話の添付は書ける', () => {
    const mend = fillStorage(400)
    restoreAttachments(1, slot(8), Array.from({ length: 9 }, (_, i) => att(100 + i)))
    restoreAttachments(1, slot(9), [att(7)])
    mend()
    again()
    expect([ids(8), ids(9)]).toEqual([[], [7]])
  })

  it('ほかの会話の添付がなくなって場所が空いたら、書けなかった添付を書き直す', () => {
    restoreAttachments(1, slot(9), Array.from({ length: 9 }, (_, i) => att(100 + i)))
    const mend = fillStorage(20)
    restoreAttachments(1, slot(8), [att(7)])
    expect(hasUnsavedAttachments(1)).toBe(true)
    takeAll(1, slot(9))
    expect(hasUnsavedAttachments(1)).toBe(false)
    mend()
    again()
    expect([ids(8), ids(9)]).toEqual([[7], []])
  })

  it('覚えてある物と同じなら、書けなくても「覚えられていない」にしない', () => {
    restoreAttachments(1, slot(8), [att(7)])
    breakStorage()
    restoreAttachments(1, slot(8), [att(7)])
    takeAll(1, slot(9))
    expect(hasUnsavedAttachments(1)).toBe(false)
  })

  it('ほかのタブでのログアウトで忘れた添付は、「覚えられていない」に数えない', () => {
    breakStorage()
    restoreAttachments(1, slot(8), [att(7)])
    expect(hasUnsavedAttachments(1)).toBe(true)
    forgetAttachmentDrafts(1, 1)
    expect([ids(8), hasUnsavedAttachments(1)]).toEqual([[], false])
  })

  it('ほかのタブでのログアウトで、覚えられていない文を忘れたら、知らせる（「覚えておけません」が残らないように）', () => {
    const mend = breakStorage()
    writeMessageDraft(1, 8, { body: '書けない文', pending: null })
    mend()
    const heard: boolean[] = []
    const stop = subscribeRemembered(() => heard.push(isAllRemembered(1)))
    forgetMessageDrafts(1, 1)
    stop()
    expect([readMessageDraft(1, 8).body, isAllRemembered(1), heard]).toEqual(['', true, [true]])
  })

  it('書けなかった添付は、ほかの人の書き込みでは書かない・消えない', () => {
    const mend = breakStorage()
    restoreAttachments(1, slot(8), [att(7)])
    mend()
    writeMessageDraft(2, 7, { body: 'ほかの人', pending: null })
    expect(sessionStorage.getItem('raisechat:attachment-drafts:1')).toBeNull()
    writeMessageDraft(1, 7, { body: '自分', pending: null })
    again()
    expect(ids(8)).toEqual([7])
  })

  it('ログアウトで消した分は、あとから書き直さない', () => {
    const mend = breakStorage()
    restoreAttachments(1, slot(8), [att(7)])
    writeMessageDraft(1, 7, { body: '前の文', pending: null })
    closeUser(1)
    forgetAttachmentDrafts(1)
    mend()
    writeMessageDraft(1, 7, { body: '遅れた返事', pending: null })
    takeAll(1, slot(9))
    expect(Object.keys(sessionStorage).filter((k) => k.includes('drafts:1'))).toEqual([])
  })
})
