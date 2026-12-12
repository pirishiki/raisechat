// メインの画面の、会話の列の上に出す知らせ（「#〇〇 は削除されました」「#〇〇 から抜けました」）を、
// タブの中に、人ごと・ワークスペースごとに覚える（機能定義書の F-33・A-06、Q-65）。
//
// なぜ覚えるか：
//   削除されたチャンネルに書きかけの文があったとき、その文は、この知らせの中にだけ出る。
//   知らせを画面の中だけで持つと、読み込み直したとき・ほかのワークスペースへ移ったときに、
//   「閉じる」を押していないのに知らせが消え、書いた文を取り出せなくなる（C-05）。
//
// 覚える場所は sessionStorage（このタブだけ）。書けないときは、画面が手元に持っている分だけで動く。

import { conversationFileNames } from './attachmentUploads.ts'
import { draftBodyApartFromPending, readMessageDraft, threadPlacesOf, type DraftPlace } from './messageDrafts.ts'
import { isClosed, noteWritten } from './tabGuard.ts'

export type ChannelNotice = {
  // deleted：開いていたチャンネルが削除された。left：プライベートチャンネルから抜けた。
  kind: 'deleted' | 'left'
  // チャンネルの番号と、画面が知っていた名前。
  conversationId: number
  name: string
}

function storageKey(userId: number, workspaceId: number): string {
  return `raisechat:channel-notices:${userId}:${workspaceId}`
}

function toNotice(v: unknown): ChannelNotice | null {
  if (typeof v !== 'object' || v === null) {
    return null
  }
  const record = v as Record<string, unknown>
  if (
    (record.kind !== 'deleted' && record.kind !== 'left') ||
    typeof record.conversationId !== 'number' ||
    !Number.isSafeInteger(record.conversationId) ||
    record.conversationId <= 0 ||
    typeof record.name !== 'string'
  ) {
    return null
  }
  return { kind: record.kind, conversationId: record.conversationId, name: record.name }
}

export function readChannelNotices(userId: number, workspaceId: number): ChannelNotice[] {
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId, workspaceId))
    const data: unknown = raw === null ? null : JSON.parse(raw)
    if (!Array.isArray(data)) {
      return []
    }
    const list: ChannelNotice[] = []
    for (const item of data as unknown[]) {
      const notice = toNotice(item)
      if (notice !== null) {
        list.push(notice)
      }
    }
    return list
  } catch {
    return []
  }
}

export function writeChannelNotices(userId: number, workspaceId: number, notices: ChannelNotice[]): void {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67・tabGuard.ts）。
  if (isClosed(userId)) {
    return
  }
  try {
    if (notices.length === 0) {
      window.sessionStorage.removeItem(storageKey(userId, workspaceId))
    } else {
      window.sessionStorage.setItem(storageKey(userId, workspaceId), JSON.stringify(notices))
      // 書いたときのログアウトの回数を覚える（Q-73）。
      noteWritten(userId, storageKey(userId, workspaceId))
    }
  } catch {
    // 書けなくても、画面は、手元に持っている分を出し続ける。
  }
}

// ---- 見たことのあるチャンネル ----
//
// 一覧に出ていたチャンネルの名前などを、タブの中に、人ごと・ワークスペースごとに覚える。
// チャンネルが一覧から消えたあと（削除された・プライベートから抜けた）に、
//   - 「#〇〇 は…」と、名前を付けて知らせるため（サーバーは、削除されたチャンネルの名前を返さない。Q-61）
//   - 書きかけが残っているチャンネルを、開いていなかったとき・読み込み直したあとでも、見つけるため
//     （書きかけは会話の番号で覚えてあり、どのワークスペースのものかは、この覚え書きで分かる）
// に使う。

// dm が true なら DM（name は相手の表示名。退出の画面で「〇〇さんとの DM」と出す。F-12）。
export type KnownChannel = { name: string; isPrivate: boolean; joined: boolean; dm?: true }

// 覚え書きの名前の頭。この後ろに「人の番号:ワークスペースの番号」が付く（leftDrafts が、どのワークスペースの分があるかを拾うのに使う）。
export const KNOWN_CHANNELS_PREFIX = 'raisechat:known-channels:'

function knownKey(userId: number, workspaceId: number): string {
  return `${KNOWN_CHANNELS_PREFIX}${userId}:${workspaceId}`
}

// そのワークスペースの、見たことのあるチャンネルと、チャンネルの知らせの覚え書きを消す
// （もう入っていないワークスペースの残りを「閉じる」で捨てたとき。leftDrafts）。
export function forgetChannelMemory(userId: number, workspaceId: number): void {
  try {
    window.sessionStorage.removeItem(knownKey(userId, workspaceId))
    window.sessionStorage.removeItem(storageKey(userId, workspaceId))
  } catch {
    // 消せなくても、書きかけは別に消してあるので、残りの枠は二度と出ない（残りがなければ出さないため）。
  }
}

export function readKnownChannels(userId: number, workspaceId: number): Map<number, KnownChannel> {
  const known = new Map<number, KnownChannel>()
  try {
    const raw = window.sessionStorage.getItem(knownKey(userId, workspaceId))
    const data: unknown = raw === null ? null : JSON.parse(raw)
    if (!Array.isArray(data)) {
      return known
    }
    // 保存するときは [番号, 中身] の組の並びにしてある。形の合う組だけを拾う。
    for (const entry of data as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        continue
      }
      const [id, value] = entry as [unknown, unknown]
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof value !== 'object' || value === null) {
        continue
      }
      const record = value as Record<string, unknown>
      if (typeof record.name === 'string' && typeof record.isPrivate === 'boolean' && typeof record.joined === 'boolean') {
        known.set(id, {
          name: record.name,
          isPrivate: record.isPrivate,
          joined: record.joined,
          ...(record.dm === true ? { dm: true as const } : {}),
        })
      }
    }
  } catch {
    // 読めないときは、覚えていないものとして扱う。
  }
  return known
}

export function writeKnownChannels(userId: number, workspaceId: number, known: Map<number, KnownChannel>): void {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67・tabGuard.ts）。
  if (isClosed(userId)) {
    return
  }
  try {
    window.sessionStorage.setItem(knownKey(userId, workspaceId), JSON.stringify([...known]))
    // 書いたときのログアウトの回数を覚える（Q-73）。
    noteWritten(userId, knownKey(userId, workspaceId))
  } catch {
    // 書けなくても、画面は、手元に持っている分で動く（読み込み直すと、名前は分からなくなる）。
  }
}

// 同じ知らせ（同じ種類・同じチャンネル）が、もうあるか。
export function hasChannelNotice(notices: ChannelNotice[], notice: ChannelNotice): boolean {
  return notices.some((n) => n.kind === notice.kind && n.conversationId === notice.conversationId)
}

// その会話に残っている文（送って、まだ「送れた」と分かっていない文・入力欄の書きかけ・編集中の文・
// 編集中にメッセージが消されて行き場のなくなった文。F-13・Q-95）。なければ空の文字。
// いくつもあるときは、その順に、改行でつなぐ（どれも捨てない）。
// その会話のスレッドに残っている文も、本流の分のあとに、親の番号の順でつなぐ（F-14「会話が使えなくなったとき」）。
// その会話の、もう送れない書きかけに付けていた添付の名前（F-16「もう送れない書きかけの添付」）。
// 送っていた添付・行き場のなくなった文の添付・入力欄と編集の欄の見本。
export function leftoverFileNames(userId: number, conversationId: number): string[] {
  const places: DraftPlace[] = [conversationId, ...threadPlacesOf(userId, conversationId)]
  const fromDrafts = places.flatMap((place) => {
    const draft = readMessageDraft(userId, place)
    return [
      ...(draft.pending?.attachments ?? []).map((a) => a.fileName),
      ...(draft.lostEdits ?? []).flatMap((l) => l.fileNames ?? []),
    ]
  })
  return [...fromDrafts, ...conversationFileNames(userId, conversationId)]
}

// 文か添付の、どちらかが残っているか（添付だけの書きかけも、知らせを出す。F-16）。
export function hasLeftover(userId: number, conversationId: number): boolean {
  return leftoverText(userId, conversationId) !== '' || leftoverFileNames(userId, conversationId).length > 0
}

export function leftoverText(userId: number, conversationId: number): string {
  const places: DraftPlace[] = [conversationId, ...threadPlacesOf(userId, conversationId)]
  return places
    .flatMap((place) => {
      const draft = readMessageDraft(userId, place)
      const rest = draftBodyApartFromPending(draft)
      return [draft.pending?.body ?? '', rest, draft.edit?.body ?? '', ...(draft.lostEdits ?? []).map((l) => l.body)]
    })
    .filter((part) => part !== '')
    .join('\n')
}
