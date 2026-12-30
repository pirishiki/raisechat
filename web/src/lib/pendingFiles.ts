// 薄いメッセージ（送って、まだ「送れた」と分かっていない送信）が持っている添付の番号を、覚え（sessionStorage）から読む。
//
// なぜ別のファイルか：添付の見本（attachmentUploads.ts）が、開き直した時に「同じ添付が薄いメッセージにもないか」を見るため。
// 書きかけの覚え（messageDrafts.ts）は添付の見本を読んでいるので、逆からも読むと、2 つのファイルが輪になる。

import { fromStoredAttachments } from '../api/attachments.ts'

// 書きかけの覚えの名前（書くのは messageDrafts.ts）。
export function draftsStorageKey(userId: number): string {
  return `raisechat:message-drafts:${userId}`
}

// slot は添付の入れ物の名前（入力欄の分は、書きかけの場所の鍵と同じ形。attachmentUploads.ts の composeSlot）。
// ページを開いて最初に見本を読む時だけ使う（そのあとの覚えは、ページの中にしかないことがあるので、messageDrafts.ts で読む）。
export function storedPendingFileIds(userId: number, slot: string): number[] {
  try {
    const data = JSON.parse(window.sessionStorage.getItem(draftsStorageKey(userId)) ?? '{}') as Record<string, { pending?: { attachments?: unknown } | null } | null> | null
    return fromStoredAttachments(data?.[slot]?.pending?.attachments).map((a) => a.id)
  } catch {
    // 読めないときは、薄いメッセージはないものとして扱う。
    return []
  }
}
