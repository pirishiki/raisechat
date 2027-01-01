import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Attachment } from '../api/attachments.ts'
import { setExpectedUser } from '../api/client.ts'
import { att, FakeXHR, file, installBrowserStubs, MB } from '../test/attachWorld.tsx'
import { simulateLogoutWhileAway } from '../test/helpers.tsx'
import {
  addFiles,
  composeSlot,
  readSlot,
  removeUpload,
  resetAttachmentUploadsForTest,
  restoreAttachments,
  retryUpload,
  slotFileNames,
  subscribeRemoved,
} from './attachmentUploads.ts'
import { moveThreadDraftToLost, readMessageDraft, writeDraftBody } from './messageDrafts.ts'
import { resetTabGuard } from './tabGuard.ts'
import { consumeLogoutMark } from './tabMemory.ts'

// L-11 の段 2：R21 の (a)(c)(d)。ほかのタブのログアウトを、このタブがまだ知らない間に起きた書き込みで、
// ログアウトより前に選んだ「断られた行」の名前と、同じ入れ物・書きかけの古い物が、片づけのあとに残らない。

const USER = 5
const PLACE = { conversationId: 7, parentId: 30 }
const SLOT = composeSlot(PLACE)
const TARGET = { userId: USER, workspaceId: 3, conversationId: 7 }
const old: Attachment = { id: 100, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: 'old.png', width: 1, height: 1 }

const names = () => slotFileNames(USER, SLOT)
const stored = () => sessionStorage.getItem(`raisechat:attachment-drafts:${USER}`) ?? ''
const idOf = (name: string) => readSlot(USER, SLOT).items.find((i) => i.fileName === name)?.localId ?? ''
const settle = () => new Promise((r) => setTimeout(r, 20))
const pick = async (name: string, size?: number) => {
  addFiles(TARGET, SLOT, [file(name, 'image/png', size)])
  await settle()
}
const pickTooBig = (name: string) => pick(name, 10 * MB + 1)
const answer = async (i: number, status: number, body: unknown) => {
  ;(FakeXHR.instances[i] as FakeXHR).respond(status, body)
  await settle()
}
// 理由の分からない断り（「もう一度」のある失敗になる）。
const unknownRefusal = (i: number) => answer(i, 400, { code: 'bad_request', message: '送られた内容を読めません' })
const reload = () => {
  resetAttachmentUploadsForTest()
  FakeXHR.instances = []
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetTabGuard()
  installBrowserStubs()
  reload()
  setExpectedUser(USER)
})
afterEach(() => setExpectedUser(null))

describe('(a) 行の回数', () => {
  it('ログアウトより前に選んだファイルが、知る前に断られても、片づけで名前が消える', async () => {
    await pick('a.png')
    simulateLogoutWhileAway(USER)
    await answer(0, 413, { code: 'attachment_too_large', message: 'x' })
    expect(names()).toEqual(['a.png'])
    expect(consumeLogoutMark(USER)).toBe(true)
    expect(names()).toEqual([])
    expect(stored()).toBe('')
  })
  it('理由の分からない断りの行も同じ', async () => {
    await pick('a.png')
    simulateLogoutWhileAway(USER)
    await unknownRefusal(0)
    expect(readSlot(USER, SLOT).items[0]).toMatchObject({ status: 'failed', error: '送られた内容を読めません' })
    consumeLogoutMark(USER)
    expect(names()).toEqual([])
  })
  it('ログアウトのあとに選んで断られた行は残す。前の行だけが消える', async () => {
    await pickTooBig('before.png')
    simulateLogoutWhileAway(USER)
    await pickTooBig('after.png')
    consumeLogoutMark(USER)
    expect(names()).toEqual(['after.png'])
    expect(stored()).not.toContain('before.png')
    // もう一度片づけても、何も消えず、true を返さない（返すと、タブに戻るたびに画面が作り直される）。
    expect(consumeLogoutMark(USER)).toBe(false)
  })
  it('読み込み直しても、行の回数は変わらない', async () => {
    await pickTooBig('before.png')
    reload()
    simulateLogoutWhileAway(USER)
    await pickTooBig('after.png')
    consumeLogoutMark(USER)
    expect(names()).toEqual(['after.png'])
  })
  it('「もう一度」で上がった行も、読み込み直したあとまで、選んだ時の回数を持つ', async () => {
    await pick('a.png')
    await unknownRefusal(0)
    retryUpload(USER, SLOT, idOf('a.png'))
    await settle()
    await answer(1, 201, { attachment: att(500, 'a.png') })
    reload()
    expect(readSlot(USER, SLOT).items.map((i) => i.status)).toEqual(['done'])
    simulateLogoutWhileAway(USER)
    await pickTooBig('after.png')
    consumeLogoutMark(USER)
    expect(names()).toEqual(['after.png'])
  })
  it('「途中だった」に変わった行も同じ', async () => {
    await pick('a.png')
    await unknownRefusal(0)
    reload()
    expect(readSlot(USER, SLOT).interrupted).toEqual([{ name: 'a.png', n: 0 }])
    simulateLogoutWhileAway(USER)
    await pickTooBig('after.png')
    consumeLogoutMark(USER)
    expect(names()).toEqual(['after.png'])
  })
  it('知る前に、行き場のなくなった文へ移す時も、前の行は移さない', async () => {
    await pickTooBig('before.png')
    simulateLogoutWhileAway(USER)
    await pickTooBig('after.png')
    moveThreadDraftToLost(USER, PLACE, 30)
    expect((readMessageDraft(USER, PLACE).lostEdits ?? []).flatMap((l) => l.fileNames ?? [])).toEqual(['after.png'])
    expect(names()).toEqual([])
  })
})

describe('(c)(d) 押した操作と、その続き', () => {
  it('知る前に断られた行の「×」を押しても、同じ入れ物の前の添付と、書きかけの文は片づく', async () => {
    writeDraftBody(USER, PLACE, '前に書いた文')
    restoreAttachments(USER, SLOT, [old])
    await pickTooBig('big.png')
    // 入力欄（MessagePane）と同じに、「×」の続きで書きかけを書き直す。
    const off = subscribeRemoved((_slotKey, keepCount) => void writeDraftBody(USER, PLACE, readMessageDraft(USER, PLACE).body, keepCount))
    simulateLogoutWhileAway(USER)
    removeUpload(USER, SLOT, idOf('big.png'))
    off()
    expect(names()).toEqual(['old.png'])
    consumeLogoutMark(USER)
    expect(names()).toEqual([])
    expect(readMessageDraft(USER, PLACE).body).toBe('')
  })
  it('知る前に「もう一度」を押し、進み具合と返事が着いても、前の添付は片づく', async () => {
    restoreAttachments(USER, SLOT, [old])
    await pick('a.png')
    await unknownRefusal(0)
    simulateLogoutWhileAway(USER)
    retryUpload(USER, SLOT, idOf('a.png'))
    await settle()
    ;(FakeXHR.instances[1] as FakeXHR).progress(1, 2)
    await answer(1, 201, { attachment: att(500, 'a.png') })
    expect(names()).toEqual(['old.png', 'a.png'])
    consumeLogoutMark(USER)
    expect(names()).toEqual([])
    expect(stored()).toBe('')
  })
  it('ログアウトより前に押した「もう一度」の返事が、知る前に着いても同じ', async () => {
    restoreAttachments(USER, SLOT, [old])
    await pick('a.png')
    await unknownRefusal(0)
    retryUpload(USER, SLOT, idOf('a.png'))
    await settle()
    simulateLogoutWhileAway(USER)
    await answer(1, 413, { code: 'attachment_too_large', message: 'x' })
    consumeLogoutMark(USER)
    expect(names()).toEqual([])
  })
})
