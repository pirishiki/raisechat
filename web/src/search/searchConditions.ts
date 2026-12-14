import { searchQuery, type SearchConditions } from '../api/search.ts'

// 場所（/w/…/search?q=…&conversation=…&user=…）から、検索の条件を読む（画面設計書 S-06「場所と入り口」・Q-248）。
//
// conversation・user は、検索の結果から移る場所の at と同じ形だけを受け付ける：0 で始まらない数字だけで 16 けたまで、
// かつ画面が数として正しく扱える大きさ（9007199254740991）まで。
// 形の合わない条件と、同じ名前が 2 つある条件（q も）は、ないものとして外す。外したときは cleaned に、置き換える場所の後ろを返す。
const ID_PATTERN = /^[1-9][0-9]{0,15}$/

function readId(params: URLSearchParams, name: string): { value: number | null; bad: boolean } {
  const all = params.getAll(name)
  if (all.length === 0) {
    return { value: null, bad: false }
  }
  if (all.length !== 1 || !ID_PATTERN.test(all[0])) {
    return { value: null, bad: true }
  }
  const value = Number(all[0])
  return Number.isSafeInteger(value) ? { value, bad: false } : { value: null, bad: true }
}

export function parseSearchConditions(params: URLSearchParams): { conditions: SearchConditions; cleaned: string | null } {
  const qs = params.getAll('q')
  const qBad = qs.length > 1
  // q は形を見ずにそのまま使う（長すぎる・読めない文字は、サーバーの断りで出す）。
  const q = qs.length === 1 ? qs[0] : ''
  const conversation = readId(params, 'conversation')
  const user = readId(params, 'user')
  const conditions: SearchConditions = { q, conversation: conversation.value, user: user.value }
  if (!qBad && !conversation.bad && !user.bad) {
    return { conditions, cleaned: null }
  }
  return { conditions, cleaned: searchQuery(conditions) }
}
