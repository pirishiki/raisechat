// もう入っていないワークスペース（キックされた・やめた）に残っている書きかけを、集める・隠す
// （機能定義書の F-32「退出の画面の書きかけ」「ほかの画面で気づいた書きかけ」、Q-81・Q-88、L-192）。
//
// 書きかけは会話の番号ごとに覚えてある（messageDrafts）。どのワークスペースのチャンネルかは、
// 「見たことのあるチャンネル」の覚え書き（channelNotices の known-channels）で分かる。
// この 2 つに「チャンネルを作る」の書きかけ（newChannelDraft）を合わせて、ワークスペースごとの残りを出す。
//
// 「閉じる」は、消さずに「閉じた印」を付けて隠すだけ（L-192 の T11）。消さなければ、入り直し・遅れた返事・別のタブの
// どれと重なっても、書きかけは消えない。印は、打てる画面がまた出た時に外れ、書きかけは入力欄に戻る。
//
// どれも sessionStorage（このタブだけ）。読めない・書けないときは、覚えていないものとして扱う
// （閉じた印と「作る」の書きかけは、書けなくても、ページの中に控えがある。tabStore.ts）。

import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { subscribeUploads, type LeftFiles } from './attachmentUploads.ts'
import { KNOWN_CHANNELS_PREFIX, leftoverFiles, leftoverText, readKnownChannels, type KnownChannel } from './channelNotices.ts'
import { closeWorkspaceGone, openWorkspaceGone } from './goneWorkspaces.ts'
import { DRAFTS_CHANGED_EVENT, readDraftTable } from './messageDrafts.ts'
import { CHANNEL_DRAFT_PREFIX, channelDraftText, readChannelDraft } from './newChannelDraft.ts'
import { isClosed, noteWritten } from './tabGuard.ts'
import { readTab, removeTab, subscribeTab, tabNames, useTabValue, writeTab } from './tabStore.ts'

export type Leftover = {
  conversationId: number
  // 画面が知っていたチャンネルの名前（DM なら相手の表示名）。
  name: string
  // DM の書きかけか（名前を「#〇〇」ではなく「〇〇さんとの DM」で出す。F-12）。
  dm: boolean
  // 残っている文（送れたと分かっていない文と、入力欄の書きかけ）。
  text: string
  // 付けていた添付の名前と、断られた理由（F-16「もう送れない書きかけの添付」）。
  files: LeftFiles
}

// そのワークスペースに残っている物の全部。channelText は「チャンネルを作る」に入れてあった文（なければ空の文字）。
export type Leftovers = { talks: Leftover[]; channelText: string }

export function hasLeftovers({ talks, channelText }: Leftovers): boolean {
  return talks.length > 0 || channelText !== ''
}

// ---- 見たことのあるワークスペースの名前 ----
// 退出の画面・知らせの枠で「「〇〇」から退出になりました」と名前を出すために覚える
// （キックされたあとは、サーバーは名前を返さない）。

function namesKey(userId: number): string {
  return `raisechat:known-workspaces:${userId}`
}

function readNames(userId: number): Record<string, string> {
  try {
    const raw = window.sessionStorage.getItem(namesKey(userId))
    const data: unknown = raw === null ? null : JSON.parse(raw)
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return {}
    }
    const names: Record<string, string> = {}
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (/^[1-9]\d*$/.test(key) && typeof value === 'string') {
        names[key] = value
      }
    }
    return names
  } catch {
    return {}
  }
}

function writeNames(userId: number, names: Record<string, string>): void {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67・tabGuard.ts）。
  if (isClosed(userId)) {
    return
  }
  try {
    window.sessionStorage.setItem(namesKey(userId), JSON.stringify(names))
    // 書いたときのログアウトの回数を覚える（Q-73）。
    noteWritten(userId, namesKey(userId))
  } catch {
    // 書けなくても、名前なしの文で動く。
  }
}

export function rememberWorkspaceName(userId: number, workspaceId: number, name: string): void {
  const names = readNames(userId)
  if (names[String(workspaceId)] === name) {
    return
  }
  writeNames(userId, { ...names, [String(workspaceId)]: name })
}

// 覚えている名前。知らなければ null。
export function knownWorkspaceName(userId: number, workspaceId: number): string | null {
  return readNames(userId)[String(workspaceId)] ?? null
}

// 文の中での呼び方。名前を知らない時は「前に入っていたワークスペース」。
export function workspaceLabel(name: string | null): string {
  return name === null ? '前に入っていたワークスペース' : `「${name}」`
}

// ---- 閉じた印 ----

function closedName(userId: number, workspaceId: number): string {
  return `raisechat:closed-leftovers:${userId}:${workspaceId}`
}

// 「閉じる」。退出の画面（会話の画面から・設定の画面から）と書きかけの知らせの、3 つの場所が呼ぶ。
// 書きかけ・添付・見たことのあるチャンネル・名前は、どれも消さない。
export function closeLeftovers(userId: number, workspaceId: number): void {
  writeTab(userId, closedName(userId, workspaceId), '1')
  // ファイルを選ぶ窓の答えが遅れて届いても、隠した書きかけに入れない（messages/AttachmentTray.tsx。T22）。
  closeWorkspaceGone(userId, workspaceId)
}

export function useLeftoversClosed(userId: number, workspaceId: number): boolean {
  return useTabValue(closedName(userId, workspaceId)) !== null
}

// 閉じた印を外す、ただ 1 つの所（T20）。会話の画面と設定の画面に 1 行ずつ置く。open は「打てる画面が出ているか」。
//   ① 打てる画面が出た書き直しと同じ瞬間（描く前）。読めた答えが届いた時には外さない：
//      答えと書き直しの間に「閉じる」が押されると、印が付いたまま打てる画面になる。
//   ② 打てる画面のまま、ブラウザーの一時保存から戻った時（眠っている間に、同じタブの別のページが付けたことがある）。
export function useOpenLeftovers(userId: number, workspaceId: number, open: boolean): void {
  useLayoutEffect(() => {
    if (!open) {
      return
    }
    const clear = () => {
      // 「閉じる」が一緒に付けた「外された」の印も外す（残ると、そのあと届いたファイルが入らない）。
      openWorkspaceGone(userId, workspaceId)
      if (readTab(closedName(userId, workspaceId)) !== null) {
        removeTab(closedName(userId, workspaceId))
      }
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clear()
      }
    }
    clear()
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [userId, workspaceId, open])
}

// ---- 残りを集める ----

// 残りが変わったかもしれない時の知らせ（会話の書きかけ・添付・タブの覚え〔「作る」の書きかけと閉じた印〕）。
export function subscribeLeftovers(listener: () => void): () => void {
  window.addEventListener(DRAFTS_CHANGED_EVENT, listener)
  const offUploads = subscribeUploads(listener)
  const offTab = subscribeTab(listener)
  return () => {
    window.removeEventListener(DRAFTS_CHANGED_EVENT, listener)
    offUploads()
    offTab()
  }
}

// 残っている物を読んで、変わるたびに描き直す（R1）。入力欄のない所は、どこもこれで読み、写しを持たない：
// 開いたあとに届いた添付の断り・足されたファイル・消えた薄いメッセージも、開いたままの画面に出る。
// read は、覚えと入れ物の今の中身を返す関数。毎回新しい物を作って返すので、文字にして比べ、同じなら描き直さない。
export function useLeftover<T>(read: () => T): T {
  const text = useSyncExternalStore(
    subscribeLeftovers,
    useCallback(() => JSON.stringify(read()), [read]),
  )
  return useMemo(() => JSON.parse(text) as T, [text])
}

// このタブに、残りがあるかもしれないワークスペースの番号（覚え書きの名前から拾う）。
// 「見たことのあるチャンネル」がなくても、「チャンネルを作る」の書きかけがあれば拾う（T12）。
export function workspacesInTab(userId: number): number[] {
  const ids = new Set<number>()
  for (const prefix of [`${KNOWN_CHANNELS_PREFIX}${userId}:`, `${CHANNEL_DRAFT_PREFIX}${userId}:`]) {
    for (const name of tabNames(prefix)) {
      const rest = name.slice(prefix.length)
      if (/^[1-9]\d{0,14}$/.test(rest)) {
        ids.add(Number(rest))
      }
    }
  }
  return [...ids].sort((a, b) => a - b)
}

// そのワークスペースに残っている物の全部。会話の分は、チャンネルの名前の順。
// 閉じた印があれば「なし」と答える：印を見るのはここだけなので、画面も見回りも同じ答えになる（T11）。
// extra は、画面が手元に持っている「見たことのあるチャンネル」（タブに書けなかったときの分も拾うため）。
export function collectLeftovers(
  userId: number,
  workspaceId: number,
  extra?: ReadonlyMap<number, KnownChannel>,
): Leftovers {
  if (readTab(closedName(userId, workspaceId)) !== null) {
    return { talks: [], channelText: '' }
  }
  const known = new Map(readKnownChannels(userId, workspaceId))
  for (const [id, channel] of extra ?? []) {
    known.set(id, channel)
  }
  const list: Leftover[] = []
  const table = readDraftTable(userId)
  for (const [conversationId, channel] of known) {
    const text = leftoverText(userId, conversationId, table)
    const files = leftoverFiles(userId, conversationId, table)
    // 添付だけの書きかけも出す（F-16）。
    if (text !== '' || files.names.length > 0) {
      list.push({ conversationId, name: channel.name, dm: channel.dm === true, text, files })
    }
  }
  // チャンネルを先に、DM をあとに並べる。それぞれの中は、名前の順。
  list.sort((a, b) => Number(a.dm) - Number(b.dm) || a.name.localeCompare(b.name) || a.conversationId - b.conversationId)
  return { talks: list, channelText: channelDraftText(readChannelDraft(userId, workspaceId)) }
}
