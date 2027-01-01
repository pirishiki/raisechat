import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  composeSlot,
  conversationFileNames,
  editSlot,
  MSG_UNAVAILABLE,
  readSlot,
  resetAttachmentUploadsForTest,
  restoreAttachments,
  takeAll,
  takeSlotFiles,
} from './attachmentUploads.ts'

// 設計書：features.md の F-16「書きかけの添付」（アップロードの途中だったファイルは、読み込み直したあとに
// 「アップロードの途中だったファイルがあります」と出す。黙って消さない）と「もう送れない書きかけの添付」。

const USER = 5

// 前のページで、その入れ物のアップロードが途中だった（読み込み直しをまねる）。
function storeInflight(slot: string, names: string[]) {
  const key = `raisechat:attachment-drafts:${USER}`
  const raw = sessionStorage.getItem(key)
  const all = raw === null ? {} : (JSON.parse(raw) as Record<string, unknown>)
  all[slot] = { done: [], inflight: names, interrupted: [], n: 0 }
  sessionStorage.setItem(key, JSON.stringify(all))
}

beforeEach(() => {
  sessionStorage.clear()
  resetAttachmentUploadsForTest()
})

afterEach(() => {
  sessionStorage.clear()
})

it('[I1] 読み込み直すと、編集の欄の入れ物でも、途中だったファイルが「途中だった」として残る', () => {
  storeInflight(editSlot(7, 40), ['e.png'])
  expect(readSlot(USER, editSlot(7, 40)).interrupted).toEqual([{ name: 'e.png' }])
})

it('[I2] もう送れない書きかけの知らせに出す名前に、途中だったファイルも入る', () => {
  storeInflight(composeSlot(7), ['a.png'])
  storeInflight(editSlot(7, 40), ['b.png'])
  expect(conversationFileNames(USER, 7).sort()).toEqual(['a.png', 'b.png'])
})

it('[I3] 行き場のなくなった文へ移すとき、途中だったファイルの名前も移し、入れ物からは消える', () => {
  storeInflight(editSlot(7, 40), ['c.png'])
  expect(takeSlotFiles(USER, editSlot(7, 40))).toEqual({ names: ['c.png'], ids: [], reasons: [] })
  expect(readSlot(USER, editSlot(7, 40)).interrupted).toEqual([])
})

it('[I5] 「使えなくなりました」の印は、読み込み直しても残る（印だけ消えて、送れない理由の分からない見本にしない）', () => {
  const a = { id: 100, kind: 'image' as const, contentType: 'image/png', sizeBytes: 10, fileName: 'ok.png', width: 1, height: 1 }
  const b = { ...a, id: 101, fileName: 'gone.png' }
  restoreAttachments(USER, composeSlot(7), [a, b], [101])
  // 読み込み直しをまねる（ページの中の覚えだけを消す。sessionStorage は残る）。
  resetAttachmentUploadsForTest()

  const items = readSlot(USER, composeSlot(7)).items
  expect(items.map((i) => [i.fileName, i.status, i.error])).toEqual([
    ['ok.png', 'done', null],
    ['gone.png', 'unavailable', MSG_UNAVAILABLE],
  ])
})

it('[I4]送ったあと：入力欄の「途中だった」は「閉じる」まで残し、編集の欄は保存で片づける', () => {
  storeInflight(composeSlot(7), ['m.png'])
  storeInflight(editSlot(7, 40), ['n.png'])
  takeAll(USER, composeSlot(7))
  takeAll(USER, editSlot(7, 40))
  expect(readSlot(USER, composeSlot(7)).interrupted).toEqual([{ name: 'm.png' }])
  expect(readSlot(USER, editSlot(7, 40)).interrupted).toEqual([])
})
