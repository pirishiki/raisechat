import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Attachment } from '../api/attachments.ts'
import { setExpectedUser } from '../api/client.ts'
import { att, FakeXHR, file, installBrowserStubs, MB } from '../test/attachWorld.tsx'
import { breakStorage } from '../test/fullStorage.ts'
import { simulateLogoutWhileAway } from '../test/helpers.tsx'
import {
  addFiles,
  composeSlot,
  dismissInterrupted,
  MSG_TOO_MANY,
  MSG_UPLOAD_AGAIN,
  readSlot,
  removeUpload,
  resetAttachmentUploadsForTest,
  restoreAttachments,
  retryUpload,
  slotFileNames,
  subscribeRemoved,
  subscribeUploadGone,
} from './attachmentUploads.ts'
import { forgetConversationReasons, heldReasons, moveThreadDraftToLost, readMessageDraft, writeDraftBody } from './messageDrafts.ts'
import { NOT_JOINED_MESSAGE } from './sendReasons.ts'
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

describe('(b) 終わった入れ物（R4）', () => {
  it('知らないログアウトがある間に入ったファイルは、記録へ足さない（前からある記録が、片づけのあとに残らない）', async () => {
    const lost = () => (readMessageDraft(USER, PLACE).lostEdits ?? []).map((l) => [l.body, l.fileNames ?? []])
    writeDraftBody(USER, PLACE, '古い文')
    moveThreadDraftToLost(USER, PLACE, PLACE.parentId)
    simulateLogoutWhileAway(USER)
    await pick('late.png')
    expect(names()).toEqual(['late.png'])
    expect(lost()).toEqual([['古い文', []]])
    consumeLogoutMark(USER)
    expect(lost()).toEqual([])
    // 知ったあとは、記録へ足す。
    await pick('after.png')
    expect(lost()).toEqual([['', ['after.png']]])
  })
})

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
  it('相手がいない DM の枠の「×」は、断られていない見本でも、残った前の添付と書きかけの文が片づく', async () => {
    writeDraftBody(USER, PLACE, '前に書いた文')
    restoreAttachments(USER, SLOT, [old, { ...old, id: 101, fileName: 'x.png' }])
    const off = subscribeRemoved((_slotKey, keepCount) => void writeDraftBody(USER, PLACE, readMessageDraft(USER, PLACE).body, keepCount))
    simulateLogoutWhileAway(USER)
    removeUpload(USER, SLOT, idOf('x.png'), true)
    off()
    expect(names()).toEqual(['old.png'])
    consumeLogoutMark(USER)
    expect(names()).toEqual([])
    expect(readMessageDraft(USER, PLACE).body).toBe('')
  })
  it('相手がいない DM の枠の、途中だった知らせの「閉じる」でも、前の添付は片づく', async () => {
    restoreAttachments(USER, SLOT, [old])
    await pick('a.png')
    reload()
    simulateLogoutWhileAway(USER)
    dismissInterrupted(USER, SLOT, true)
    expect(names()).toEqual(['old.png'])
    consumeLogoutMark(USER)
    expect(names()).toEqual([])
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

// Q-1090（A に決定）：このタブがログアウトを知った時に生き延びた見本は、そのあと断られても・上がっても・記録へ移っても、消さない。
describe('ログアウトを知ったあとの、生き延びた見本', () => {
  const lostNames = () => (readMessageDraft(USER, PLACE).lostEdits ?? []).flatMap((l) => l.fileNames ?? [])
  // ① アップロード中 ② 別のタブでログアウト ③ 知らせより先に進み具合が届く（入れ物が、今書いた物になる） ④ 知る。
  async function survived(name = 'a.png') {
    await pick(name)
    simulateLogoutWhileAway(USER)
    ;(FakeXHR.instances[0] as FakeXHR).progress(1, 2)
    consumeLogoutMark(USER)
    expect(names()).toEqual([name])
  }

  it('⑤ 断られた行が、⑥ タブに戻った時の確かめで消えず、画面も作り直させない', async () => {
    await survived()
    await answer(0, 413, { code: 'attachment_too_large', message: 'x' })
    expect(readSlot(USER, SLOT).items[0]).toMatchObject({ status: 'refused', n: 1 })
    expect(consumeLogoutMark(USER)).toBe(false)
    expect(names()).toEqual(['a.png'])
    expect(stored()).toContain('a.png')
    // 読み込み直したページの、最初の片づけでも残る。
    reload()
    consumeLogoutMark(USER)
    expect(names()).toEqual(['a.png'])
  })
  it('⑤ 「もう一度」で上がった添付も、消えない', async () => {
    await survived()
    await unknownRefusal(0)
    retryUpload(USER, SLOT, idOf('a.png'))
    await settle()
    await answer(1, 201, { attachment: att(500, 'a.png') })
    expect(consumeLogoutMark(USER)).toBe(false)
    expect(readSlot(USER, SLOT).items.map((i) => [i.fileName, i.status])).toEqual([['a.png', 'done']])
  })
  it('⑤ 断られた行の名前と理由が、行き場のなくなった文へ移る', async () => {
    await survived()
    await answer(0, 413, { code: 'attachment_too_large', message: 'x' })
    moveThreadDraftToLost(USER, PLACE, PLACE.parentId)
    expect(lostNames()).toEqual(['a.png'])
    expect(consumeLogoutMark(USER)).toBe(false)
    expect(lostNames()).toEqual(['a.png'])
  })
  it('そのあとの、次のログアウトでは消える（残すのは、知った分のログアウトまで）', async () => {
    await survived()
    simulateLogoutWhileAway(USER)
    await answer(0, 413, { code: 'attachment_too_large', message: 'x' })
    expect(consumeLogoutMark(USER)).toBe(true)
    expect(names()).toEqual([])
    expect(stored()).toBe('')
  })
  it('付け直すのは、片づけた人の分だけ：ほかの人の見本は、その人のログアウトより前の物のまま', async () => {
    const OTHER = 6
    await pick('a.png')
    setExpectedUser(OTHER)
    addFiles({ ...TARGET, userId: OTHER }, SLOT, [file('b.png', 'image/png')])
    await settle()
    for (const user of [USER, OTHER]) {
      simulateLogoutWhileAway(user)
    }
    for (const up of FakeXHR.instances) {
      up.progress(1, 2)
    }
    consumeLogoutMark(USER)
    await answer(1, 413, { code: 'attachment_too_large', message: 'x' })
    expect(slotFileNames(OTHER, SLOT)).toEqual(['b.png'])
    consumeLogoutMark(OTHER)
    expect(slotFileNames(OTHER, SLOT)).toEqual([])
    expect(names()).toEqual(['a.png'])
  })
  it('覚えに書けず、古い分を消せない間も、2 回目の片づけは「消した」と言わない（タブに戻るたびに作り直さない）', async () => {
    restoreAttachments(USER, SLOT, [old])
    restoreAttachments(USER, '8', [{ ...old, id: 101 }])
    simulateLogoutWhileAway(USER)
    await pickTooBig('after.png')
    const fix = breakStorage('attachment-drafts')
    expect(consumeLogoutMark(USER)).toBe(true)
    expect(consumeLogoutMark(USER)).toBe(false)
    fix()
  })
})

// 段 3：「もう書けない」と断られた行（R5・R13）と、(b) 自動の書き込み。
describe('(b) 「もう書けない」行の理由と、知らないログアウト', () => {
  const notJoined = (i: number) => answer(i, 403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
  const row = (i = 0) => readSlot(USER, SLOT).items[i]
  const lostReasons = () => (readMessageDraft(USER, PLACE).lostEdits ?? []).flatMap((l) => l.reasons ?? [])
  const gone = () => {
    let n = 0
    const off = subscribeUploadGone(() => (n += 1))
    return { count: () => n, off }
  }

  it('断られたら一覧の読み直しを頼む。知らないログアウトがある間は頼まず、理由も替えない', async () => {
    const g = gone()
    await pick('a.png')
    await notJoined(0)
    expect(g.count()).toBe(1)
    await pick('b.png')
    simulateLogoutWhileAway(USER)
    await notJoined(1)
    expect(g.count()).toBe(1)
    forgetConversationReasons(USER, 7, [NOT_JOINED_MESSAGE])
    expect([row(0)?.error, row(1)?.error]).toEqual(['このチャンネルに入っていません', 'このチャンネルに入っていません'])
    // 理由を替えていないので、入れ物の回数も変わらず、片づけで全部消える。
    consumeLogoutMark(USER)
    expect(names()).toEqual([])
    g.off()
  })
  it('知らないログアウトがある間は、行き場のない文の理由も消さず、片づけで文ごと消える', async () => {
    writeDraftBody(USER, PLACE, '前の文')
    await pick('a.png')
    await notJoined(0)
    moveThreadDraftToLost(USER, PLACE, 30)
    expect(lostReasons()).toHaveLength(1)
    simulateLogoutWhileAway(USER)
    forgetConversationReasons(USER, 7, [NOT_JOINED_MESSAGE])
    expect(lostReasons()).toHaveLength(1)
    consumeLogoutMark(USER)
    expect(readMessageDraft(USER, PLACE).lostEdits ?? []).toEqual([])
  })
  it('サーバーに聞いている間にまた断られた行の理由は、替えない', async () => {
    await pick('a.png')
    await pick('b.png')
    await notJoined(0)
    await notJoined(1)
    const forget = heldReasons(USER, 7, [NOT_JOINED_MESSAGE])
    retryUpload(USER, SLOT, idOf('a.png'))
    await settle()
    await notJoined(2)
    forget()
    expect([row(0)?.error, row(1)?.error]).toEqual(['このチャンネルに入っていません', MSG_UPLOAD_AGAIN])
  })
  it('読み込み直した「もう書けない」行は 10 個に数えず、理由を替えても名前・理由・「×」の行のまま（Q-1078）', async () => {
    await pick('a.png')
    await notJoined(0)
    forgetConversationReasons(USER, 7, [NOT_JOINED_MESSAGE])
    reload()
    expect(row()).toMatchObject({ fileName: 'a.png', status: 'refused', error: MSG_UPLOAD_AGAIN })
    for (let i = 0; i < 10; i += 1) {
      await pick(`d${i}.png`)
    }
    expect(readSlot(USER, SLOT).items.filter((i) => i.error === MSG_TOO_MANY)).toEqual([])
    await pick('over.png')
    expect(readSlot(USER, SLOT).items.at(-1)).toMatchObject({ fileName: 'over.png', status: 'refused', error: MSG_TOO_MANY })
  })
})
