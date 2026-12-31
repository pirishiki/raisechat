// 書きかけの文（messageDrafts.ts）と添付（attachmentUploads.ts）の、両方が使う物。
//   - 薄いメッセージ（送って、まだ「送れた」と分かっていない送信）が持っている添付の番号を、覚え（sessionStorage）から読む。
//   - 書きかけの覚えを書く、ただ 1 つの所（storeDrafts）。
//
// なぜ別のファイルか：添付の見本（attachmentUploads.ts）が、開き直した時に「同じ添付が薄いメッセージにもないか」を見るため。
// 書きかけの覚え（messageDrafts.ts）は添付の見本を読んでいるので、逆からも読むと、2 つのファイルが輪になる。

import { fromStoredAttachments } from '../api/attachments.ts'

// 書きかけの覚えの名前（書くのは messageDrafts.ts）。
export function draftsStorageKey(userId: number): string {
  return `raisechat:message-drafts:${userId}`
}

// 書きかけの覚え（文・添付）の表を、sessionStorage に書く。空なら消す。書けたら true。
// 書けないのは、入れ物がいっぱいか、ブラウザの設定で止められている時。呼ぶ側は、書けなかった分をページの中に持ち続け、
// 次に書ける時に書き直す。画面の知らせは messageDrafts.ts の isAllRemembered を見て出る。
export function storeDrafts(name: string, table: ReadonlyMap<string, unknown>): boolean {
  try {
    if (table.size === 0) {
      window.sessionStorage.removeItem(name)
    } else {
      window.sessionStorage.setItem(name, JSON.stringify(Object.fromEntries(table)))
    }
    return true
  } catch {
    return false
  }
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
