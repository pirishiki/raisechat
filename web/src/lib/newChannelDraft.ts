// 「チャンネルを作る」の、作りかけ（入れた名前・説明・種類）を、タブの中に覚える（機能定義書の F-22・F-23）。
// 人ごと・ワークスペースごとに分け、別の人には出さない（C-11）。流儀は newWorkspaceDraft.ts と同じ。
// 送信の合言葉は createKeys.ts（「入れた内容」ごとに持つ。下の draftSignature）。

import { useMemo } from 'react'
import { draftKeyName } from './newWorkspaceDraft.ts'
import { readTab, removeTab, useTabValue, writeTab } from './tabStore.ts'

export type ChannelDraft = {
  name: string
  description: string
  isPrivate: boolean
}

// 覚えの名前の頭。この後ろに「人の番号:ワークスペースの番号」が付く（leftDrafts が、どのワークスペースの分があるかを拾うのに使う）。
export const CHANNEL_DRAFT_PREFIX = 'raisechat:new-channel-draft:'

export function channelDraftName(userId: number, workspaceId: number): string {
  return `${CHANNEL_DRAFT_PREFIX}${userId}:${workspaceId}`
}

export function emptyChannelDraft(): ChannelDraft {
  return { name: '', description: '', isPrivate: false }
}

// 合言葉を引くときの、入れた内容の形。サーバーと同じように、前後の空白を取り、文字の形をそろえてから比べる
// （「 開発 」と「開発」を、別の送信にしないため）。項目の区切りには、入力に入らない文字（改行）を使う。
export function draftSignature(name: string, description: string, isPrivate: boolean): string {
  return [draftKeyName(name), draftKeyName(description), isPrivate ? 'private' : 'public'].join('\n')
}

// 覚えてある作りかけを、画面にそのまま映す（画面は写しを持たない。Q-547）。
export function useChannelDraft(userId: number, workspaceId: number): ChannelDraft {
  const raw = useTabValue(channelDraftName(userId, workspaceId))
  return useMemo(() => parseChannelDraft(raw), [raw])
}

// コピーできる形で残す時の文（名前と説明のうち、空白だけでない方）。残す物がなければ空の文字。
export function channelDraftText({ name, description }: ChannelDraft): string {
  return [name, description].filter((s) => s.trim() !== '').join('\n')
}

export function readChannelDraft(userId: number, workspaceId: number): ChannelDraft {
  return parseChannelDraft(readTab(channelDraftName(userId, workspaceId)))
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
    return {
      name: typeof record.name === 'string' ? record.name : '',
      description: typeof record.description === 'string' ? record.description : '',
      isPrivate: record.isPrivate === true,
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
    }),
  )
}

// 作りかけを消す（作れた）。
export function clearChannelDraft(userId: number, workspaceId: number): void {
  removeTab(channelDraftName(userId, workspaceId))
}
