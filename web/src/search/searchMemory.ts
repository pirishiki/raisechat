// 検索の結果を「戻る」で戻すための覚え（画面設計書 S-06「戻ったとき」・Q-238）。
//
// 結果から会話へ移るときに、その履歴の場所（location.key）ごとに、出ていた結果・続きの印・押した札などを、
// このタブ（sessionStorage）に、人ごとに覚える。名前は「raisechat:search-results:人の番号」（ログアウトで消す。tabMemory.ts）。
//
// 覚えるのは、直近の 10 か所まで。読み込み直したあと（このページを開き直したあと）は使わず、条件で探し直す
// （Q-248。sessionStorage は読み込み直しても残るので、ページを開くたびに変わる印 PAGE_ID を一緒に書き、違えば使わない）。

import type { SearchConditions, SearchHit } from '../api/search.ts'
import { isClosed, noteWritten } from '../lib/tabGuard.ts'

export const SEARCH_MEMORY_LIMIT = 10

// このページを開いた印（読み込み直すと変わる）。
function newPageId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}
let PAGE_ID = newPageId()

// テスト用：ページを読み込み直したのと同じにする（モジュールは読み込み直されないので、印だけ作り直す）。
export function startNewPageForTest(): void {
  PAGE_ID = newPageId()
}

export type SearchMemoryEntry = {
  // 履歴の場所の印（location.key）。
  locationKey: string
  workspaceId: number
  conditions: SearchConditions
  // 色をつける言葉（結果を探したときの言葉）。
  words: string[]
  hits: SearchHit[]
  hasMore: boolean
  cursor: string
  // 押した札のメッセージの番号と、そのとき札が、結果の枠の上から何 px の高さにあったか。
  clickedId: number
  clickedTop: number
}

type Stored = { page: string; entries: SearchMemoryEntry[] }

function storageKey(userId: number): string {
  return `raisechat:search-results:${userId}`
}

function readStored(userId: number): Stored | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId))
    if (raw === null) {
      return null
    }
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null || !Array.isArray((data as Stored).entries)) {
      return null
    }
    return data as Stored
  } catch {
    return null
  }
}

// 覚えを読む。このページで書いたもので、場所とワークスペースが合うものだけ（なければ null）。
export function readSearchMemory(userId: number, workspaceId: number, locationKey: string): SearchMemoryEntry | null {
  if (isClosed(userId)) {
    return null
  }
  const stored = readStored(userId)
  if (stored === null || stored.page !== PAGE_ID) {
    return null
  }
  const entry = stored.entries.find((e) => e.locationKey === locationKey && e.workspaceId === workspaceId)
  return entry ?? null
}

// 覚えを書く。同じ場所の古い覚えは置き換え、10 か所をこえたら古いものから消す。
// 書けなかった（入れ物がいっぱい）ときは、古いものから半分消して 1 回だけ書き直し、それでもだめなら覚えない（S-06「戻ったとき」）。
export function writeSearchMemory(userId: number, entry: SearchMemoryEntry): boolean {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67）。
  if (isClosed(userId)) {
    return false
  }
  const stored = readStored(userId)
  const kept = stored !== null && stored.page === PAGE_ID ? stored.entries.filter((e) => e.locationKey !== entry.locationKey) : []
  let entries = [...kept, entry].slice(-SEARCH_MEMORY_LIMIT)
  const write = () => {
    window.sessionStorage.setItem(storageKey(userId), JSON.stringify({ page: PAGE_ID, entries } satisfies Stored))
    // 書いたときのログアウトの回数を覚える（ほかのタブでログアウトしたら、その前に書いた分を消す。Q-73）。
    noteWritten(userId, storageKey(userId))
  }
  try {
    write()
    return true
  } catch {
    // 入れ物がいっぱい：古いものから半分消して（今のもの＝最後の 1 つは必ず残す）、1 回だけ書き直す。
    // 1 つだけのときは消すものがない（今のものまで消して空を書き、「書けた」と返さない）。同じものをもう一度試し、だめなら false。
    entries = entries.slice(Math.min(entries.length - 1, Math.floor(entries.length / 2)))
    try {
      write()
      return true
    } catch {
      try {
        window.sessionStorage.removeItem(storageKey(userId))
      } catch {
        // 消せなくても、読むときに使えなければ探し直すだけ。
      }
      return false
    }
  }
}
