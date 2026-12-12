import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Attachment } from '../api/attachments.ts'
import { composeSlot, readSlot, resetAttachmentUploadsForTest, restoreAttachments } from './attachmentUploads.ts'
import { moveThreadDraftToLost, readMessageDraft, writeMessageDraft } from './messageDrafts.ts'

// 設計書：features.md の F-16「もう送れない書きかけの添付」と F-14「親が消えたあとの返信」。
// 送っていた添付が断られて入力欄に戻ったあと、スレッドの親が消えて行き場のなくなった文へ移すとき、
// 同じ添付の名前を 2 度出さない（番号も 2 度入れない。「閉じる」で 2 回消しに行かない）。

const USER = 5
const PLACE = { conversationId: 7, parentId: 30 }

function att(id: number, name: string): Attachment {
  return { id, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: name, width: 1, height: 1 }
}

beforeEach(() => {
  sessionStorage.clear()
  resetAttachmentUploadsForTest()
})

afterEach(() => {
  sessionStorage.clear()
})

it('[D1] 送っていた添付と、入力欄に戻った同じ添付は、知らせに 1 度だけ出る。入力欄にだけある添付も出る', () => {
  const a = att(100, 'same.png')
  const b = att(101, 'only-tray.png')
  writeMessageDraft(USER, PLACE, { body: '返信', pending: { body: '返信', clientKey: 'k1', attachments: [a] } })
  restoreAttachments(USER, composeSlot(PLACE), [a, b])

  expect(moveThreadDraftToLost(USER, PLACE, 30)).toBe(true)

  const lost = readMessageDraft(USER, PLACE).lostEdits ?? []
  const names = lost.flatMap((l) => l.fileNames ?? [])
  const ids = lost.flatMap((l) => l.attachmentIds ?? [])
  expect(names.sort()).toEqual(['only-tray.png', 'same.png'])
  expect(ids.sort()).toEqual([100, 101])
  // 入力欄の入れ物は空になる。
  expect(readSlot(USER, composeSlot(PLACE)).items).toEqual([])
})
