// 途中（検索の結果など。?at=・thread_at）を開いたあとに、その会話で自分が送ったことを覚える（Q-661・Q-665・Q-668）。
// 送ったあとで、前に開いた途中へ「戻る」（読み込み直しもふくむ）と、送った文が見えない（送れなかったと思って打ち直し、
// 同じ文が 2 つになる）。そこで、送る前に開いた 1 件へ戻った時は、途中でなく最新を開く。
//
// 覚えるのは 2 つだけ：
//   sent：自分が送った列（place。本流なら会話、スレッドなら会話と親）。
//   fresh：その列で、最後に送ったあとに新しく開いた途中の 1 件（履歴の番号 location.key。読み込み直しても変わらない）。
// 送った列で fresh にない 1 件へ戻ったら、最新を開く。覚えがない・あふれて忘れた時は最新が出るので、送った文が隠れることはない。
//
// 名前は「raisechat:sent-jumps:人の番号」（tabMemory.ts の USER_KEY_KINDS に入れてあり、ログアウトで消える）。
// 置き場は tabStore.ts：書けない時はページの中に控え、ログアウトした人の分は書かない。
import { readTab, writeTab } from './tabStore.ts'

const keyOf = (userId: number) => `raisechat:sent-jumps:${userId}`

// fresh の数の上限（長く開いたタブで入れ物をふさがないため）。あふれたら古い順に忘れる（忘れた 1 件は、戻ると最新が出る）。
// sent には上限を付けない：忘れると送った文が隠れるため。増えるのは、人が新しい会話・スレッドで送った時だけ（1 つ十数文字）。
const MAX_FRESH = 500

type Fresh = { key: string; place: string }
type Marks = { sent: string[]; fresh: Fresh[] }

function isFresh(value: unknown): value is Fresh {
  const v = value as Partial<Fresh> | null
  return typeof v === 'object' && v !== null && typeof v.key === 'string' && typeof v.place === 'string'
}

function load(userId: number): Marks {
  try {
    const data = JSON.parse(readTab(keyOf(userId)) ?? '{}') as { sent?: unknown; fresh?: unknown } | null
    return {
      sent: Array.isArray(data?.sent) ? data.sent.filter((p): p is string => typeof p === 'string') : [],
      fresh: Array.isArray(data?.fresh) ? data.fresh.filter(isFresh) : [],
    }
  } catch {
    // 壊れている時は、覚えがないものとして扱う（途中を開く）。
    return { sent: [], fresh: [] }
  }
}

const save = (userId: number, marks: Marks) => writeTab(userId, keyOf(userId), JSON.stringify(marks))

// 列（place）で自分が送った（最新を出したあとでも）。ここまでに開いた途中は、どれも「送る前に開いたもの」になる。
export function noteJumpSent(userId: number, place: string): void {
  const { sent, fresh } = load(userId)
  save(userId, { sent: [...sent.filter((p) => p !== place), place], fresh: fresh.filter((f) => f.place !== place) })
}

// 送ったことのある列で、途中を新しく開いた（履歴の 1 件が key）。送ったことのない列なら、覚えることはない。
export function noteFreshJump(userId: number, key: string, place: string): void {
  const { sent, fresh } = load(userId)
  if (sent.includes(place) && !fresh.some((f) => f.key === key && f.place === place)) {
    save(userId, { sent, fresh: [...fresh, { key, place }].slice(-MAX_FRESH) })
  }
}

// 「戻る・進む」・読み込み直しで着いた 1 件（key）は、列（place）で最後に送る前に開いたものか。
export function openedBeforeSend(userId: number, key: string, place: string): boolean {
  const { sent, fresh } = load(userId)
  return sent.includes(place) && !fresh.some((f) => f.key === key && f.place === place)
}
