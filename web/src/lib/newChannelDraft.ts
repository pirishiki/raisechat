// 「チャンネルを作る」の、作りかけ（入れた名前・説明・種類と、送信の合言葉）を、タブの中に覚える
// （機能定義書の F-22・F-23「2 回届いたとき」）。人ごと・ワークスペースごとに分け、別の人には出さない（C-11）。
//
// なぜ覚えるか：
//   - ログインが切れていて、ログインの画面に移ったあと、戻ってきたときに入力を残すため。
//   - 送ったのに返事が届かず、画面を読み込み直してからやり直したときも、同じ合言葉を使うため
//     （合言葉が変わると、サーバーは別の送信と見る。C-04）。
//
// 流儀は newWorkspaceDraft.ts と同じ。合言葉は、「入れた内容」ごとに持つ
// （内容を変えたら別の送信、元の内容に戻したら元の合言葉）。

import { useMemo } from 'react'
import { CLIENT_KEY_PATTERN, draftKeyName } from './newWorkspaceDraft.ts'
import { readTab, removeTab, useTabValue, writeTab } from './tabStore.ts'

export type ChannelDraft = {
  name: string
  description: string
  isPrivate: boolean
  // 入れた内容（下の draftSignature）ごとの合言葉。表は Map で持つ（newWorkspaceDraft.ts と同じ理由）。
  keys: Map<string, string>
}

export function channelDraftName(userId: number, workspaceId: number): string {
  return `raisechat:new-channel-draft:${userId}:${workspaceId}`
}

export function emptyChannelDraft(): ChannelDraft {
  return { name: '', description: '', isPrivate: false, keys: new Map() }
}

// 合言葉を引くときの、入れた内容の形。サーバーと同じように、前後の空白を取り、文字の形をそろえてから比べる
// （「 開発 」と「開発」を、別の送信にしないため）。項目の区切りには、入力に入らない文字（改行）を使う。
export function draftSignature(name: string, description: string, isPrivate: boolean): string {
  return [draftKeyName(name), draftKeyName(description), isPrivate ? 'private' : 'public'].join('\n')
}

export function readChannelDraft(userId: number, workspaceId: number): ChannelDraft {
  return parseChannelDraft(readTab(channelDraftName(userId, workspaceId)))
}

// 覚えてある作りかけを、画面にそのまま映す（画面は写しを持たない。Q-547）。
export function useChannelDraft(userId: number, workspaceId: number): ChannelDraft {
  const raw = useTabValue(channelDraftName(userId, workspaceId))
  return useMemo(() => parseChannelDraft(raw), [raw])
}

function parseChannelDraft(raw: string | null): ChannelDraft {
  const empty = emptyChannelDraft()
  try {
    if (raw === null) {
      return empty
    }
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return empty
    }
    const record = data as Record<string, unknown>
    const keys = new Map<string, string>()
    // 保存するときは [内容, 合言葉] の組の並びにしてある。形の合う組だけを拾う。
    if (Array.isArray(record.keys)) {
      for (const entry of record.keys as unknown[]) {
        if (
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === 'string' &&
          typeof entry[1] === 'string' &&
          CLIENT_KEY_PATTERN.test(entry[1])
        ) {
          keys.set(entry[0], entry[1])
        }
      }
    }
    return {
      name: typeof record.name === 'string' ? record.name : '',
      description: typeof record.description === 'string' ? record.description : '',
      isPrivate: record.isPrivate === true,
      keys,
    }
  } catch {
    return empty
  }
}

// 作りかけを覚える。書けないときの控えと知らせは、tabStore.ts が受け持つ。
export function writeChannelDraft(userId: number, workspaceId: number, draft: ChannelDraft): void {
  writeTab(
    userId,
    channelDraftName(userId, workspaceId),
    JSON.stringify({
      name: draft.name,
      description: draft.description,
      isPrivate: draft.isPrivate,
      keys: [...draft.keys],
    }),
  )
}

// 「作る」の応答が届いたあとの片づけ（決まりは newWorkspaceDraft.ts の settleDraft と同じ）。
export function settleChannelDraft(userId: number, workspaceId: number, signature: string, made: boolean): void {
  const draft = readChannelDraft(userId, workspaceId)
  draft.keys.delete(signature)
  const next = made ? { ...emptyChannelDraft(), keys: draft.keys } : draft
  if (next.name === '' && next.description === '' && !next.isPrivate && next.keys.size === 0) {
    clearChannelDraft(userId, workspaceId)
  } else {
    writeChannelDraft(userId, workspaceId, next)
  }
}

// 作りかけを、合言葉ごと全部消す。
export function clearChannelDraft(userId: number, workspaceId: number): void {
  removeTab(channelDraftName(userId, workspaceId))
}
