// もう入っていないワークスペース（キックされた・やめた）に残っている書きかけを、集める・捨てる
// （機能定義書の F-32「退出の画面の書きかけ」「ほかの画面で気づいた書きかけ」、Q-81・Q-88）。
//
// 書きかけは会話の番号ごとに覚えてある（messageDrafts）。どのワークスペースのチャンネルかは、
// 「見たことのあるチャンネル」の覚え書き（channelNotices の known-channels）で分かる。
// この 2 つを合わせて、ワークスペースごとの残りを出す。
//
// どれも sessionStorage（このタブだけ）。読めない・書けないときは、覚えていないものとして扱う。

import {
  forgetChannelMemory,
  KNOWN_CHANNELS_PREFIX,
  leftoverFileNames,
  leftoverText,
  readKnownChannels,
  type KnownChannel,
} from './channelNotices.ts'
import { clearMessageDraft } from './messageDrafts.ts'
import { isClosed, noteWritten } from './tabGuard.ts'

export type Leftover = {
  conversationId: number
  // 画面が知っていたチャンネルの名前（DM なら相手の表示名）。
  name: string
  // DM の書きかけか（名前を「#〇〇」ではなく「〇〇さんとの DM」で出す。F-12）。
  dm: boolean
  // 残っている文（送れたと分かっていない文と、入力欄の書きかけ）。
  text: string
  // 付けていた添付の名前（F-16「もう送れない書きかけの添付」）。
  fileNames: string[]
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

// ---- 残りを集める・捨てる ----

// このタブで、チャンネルを見たことのあるワークスペースの番号（覚え書きの名前から拾う）。
export function workspacesWithKnownChannels(userId: number): number[] {
  const prefix = `${KNOWN_CHANNELS_PREFIX}${userId}:`
  const ids: number[] = []
  try {
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const key = window.sessionStorage.key(i)
      if (key === null || !key.startsWith(prefix)) {
        continue
      }
      const rest = key.slice(prefix.length)
      if (/^[1-9]\d{0,14}$/.test(rest)) {
        ids.push(Number(rest))
      }
    }
  } catch {
    // 読めないときは、ないものとして扱う。
  }
  return ids.sort((a, b) => a - b)
}

// そのワークスペースのチャンネルに残っている文を、チャンネルの名前の順で返す。
// extra は、画面が手元に持っている「見たことのあるチャンネル」（タブに書けなかったときの分も拾うため）。
export function collectLeftovers(
  userId: number,
  workspaceId: number,
  extra?: ReadonlyMap<number, KnownChannel>,
): Leftover[] {
  const known = new Map(readKnownChannels(userId, workspaceId))
  for (const [id, channel] of extra ?? []) {
    known.set(id, channel)
  }
  const list: Leftover[] = []
  for (const [conversationId, channel] of known) {
    const text = leftoverText(userId, conversationId)
    const fileNames = leftoverFileNames(userId, conversationId)
    // 添付だけの書きかけも出す（F-16）。
    if (text !== '' || fileNames.length > 0) {
      list.push({ conversationId, name: channel.name, dm: channel.dm === true, text, fileNames })
    }
  }
  // チャンネルを先に、DM をあとに並べる。それぞれの中は、名前の順。
  return list.sort(
    (a, b) => Number(a.dm) - Number(b.dm) || a.name.localeCompare(b.name) || a.conversationId - b.conversationId,
  )
}

// そのワークスペースの残りを捨てる（「閉じる」を押したとき）。書きかけ・見たことのあるチャンネル・
// チャンネルの知らせの覚え書き・名前を消し、同じ枠が二度と出ないようにする。
// extra は、collectLeftovers に渡したものと同じ（画面にだけあった分の書きかけも消すため）。
export function discardLeftovers(userId: number, workspaceId: number, extra?: ReadonlyMap<number, KnownChannel>): void {
  const ids = new Set(readKnownChannels(userId, workspaceId).keys())
  for (const id of extra?.keys() ?? []) {
    ids.add(id)
  }
  for (const id of ids) {
    clearMessageDraft(userId, id)
  }
  forgetChannelMemory(userId, workspaceId)
  const names = readNames(userId)
  if (String(workspaceId) in names) {
    const next = { ...names }
    delete next[String(workspaceId)]
    writeNames(userId, next)
  }
}
