import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './attachmentUploads.ts'
import { hasLeftover, hasReturnable, leftoverFiles, leftoverText, writeKnownChannels, type KnownChannel } from './channelNotices.ts'
import { collectLeftovers } from './leftDrafts.ts'
import { writeMessageDraft } from './messageDrafts.ts'
import { resetTabGuard } from './tabGuard.ts'

// 残りを集める処理は、送った割合が届くたび・書きかけが変わるたびに呼ばれる。返信の書きかけの数だけ覚えを読み直すと、
// 200 件で 1 回 0.1 秒かかった。時間は PC で変わるので、書きかけの全部を読んだ回数で見張る。

const USER = 5
const KEY = `raisechat:message-drafts:${USER}`
const CHANNELS = [7, 8, 9]
const channel = (name: string): KnownChannel => ({ name, isPrivate: false, joined: true })

// run の間に、書きかけの全部を読んだ回数。
function readsOf(run: () => unknown): number {
  const spy = vi.spyOn(Storage.prototype, 'getItem')
  run()
  const count = spy.mock.calls.filter(([key]) => key === KEY).length
  spy.mockRestore()
  return count
}

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  resetTabGuard()
  resetAttachmentUploadsForTest()
  // どの返信にも、欄に戻らない文（行き場のなくなった文）だけがある：途中で「ある」と決まらず、最後まで見る。
  for (const conversationId of CHANNELS) {
    for (const parentId of [30, 4, 100]) {
      writeMessageDraft(USER, { conversationId, parentId }, {
        body: '',
        pending: null,
        lostEdits: [{ messageId: parentId + 1, body: `${conversationId}-${parentId}`, fileNames: [`${parentId}.png`] }],
      })
    }
  }
  writeKnownChannels(USER, 3, new Map(CHANNELS.map((id) => [id, channel(`c${id}`)])))
  // 添付の入れ物は、ページを開いて最初の 1 回だけ読む。数えるのは、そのあと。
  hasLeftover(USER, 7)
})

describe('残りを集める時に、書きかけの全部を読むのは 1 回だけ', () => {
  it('参加する枠の手がかり', () => {
    expect(hasReturnable(USER, 7, [])).toBe(false)
    expect(readsOf(() => hasReturnable(USER, 7, []))).toBe(1)
  })
  it('1 つの会話の文と添付（並びは、親の番号の順）', () => {
    expect(leftoverText(USER, 7)).toBe('7-4\n7-30\n7-100')
    expect(leftoverFiles(USER, 7).names).toEqual(['4.png', '30.png', '100.png'])
    expect(readsOf(() => leftoverText(USER, 7))).toBe(1)
    expect(readsOf(() => leftoverFiles(USER, 7))).toBe(1)
    expect(readsOf(() => hasLeftover(USER, 7))).toBe(1)
  })
  it('ワークスペースの全部の会話', () => {
    expect(collectLeftovers(USER, 3).talks.map((t) => t.text)).toEqual(CHANNELS.map((id) => `${id}-4\n${id}-30\n${id}-100`))
    expect(readsOf(() => collectLeftovers(USER, 3))).toBe(1)
  })
})
