// 途中（検索の結果など。?at=・thread_at）を開いたあとに、その会話で自分が送ったことを覚える（Q-661・Q-665・Q-669）。
// 送ったあとで、前に開いた途中へ「戻る」（読み込み直しもふくむ）と、送った文が見えない（送れなかったと思って打ち直し、
// 同じ文が 2 つになる）。そこで、送る前に開いた 1 件を開く時は、途中でなく最新を開く。
//
// しくみ：開いた順番の番号と、送った順番の番号をくらべる。
//   開いた番号は、履歴のその 1 件（location.state の openedAt。lib/jumpTrack.ts）が持つ。履歴と一緒に動くので、
//   読み込み直し・飛ばして戻る・ログインし直しでも、どの 1 件のものかがずれない。
//   送った番号は、列（place。本流なら会話、スレッドなら会話と親）ごとに 1 つだけ、ここに覚える。
//
// 名前は「raisechat:sent-jumps:人の番号」（tabMemory.ts の USER_KEY_KINDS に入れてあり、ログアウトで消える）。
// 置き場は tabStore.ts：書けない時はページの中に控え、ログアウトした人の分は書かない。
import { readTab, writeTab } from './tabStore.ts'

const KEY = 'raisechat:sent-jumps:'
const keyOf = (userId: number) => `${KEY}${userId}`

// last：これまでに付けた・見た、いちばん大きい番号。sent：列ごとの、最後に送った番号。
// sent に上限は付けない：忘れると送った文が隠れるため。増えるのは、人が新しい会話・スレッドで送った時だけ（1 つ数十文字）。
type Orders = { last: number; sent: Record<string, number> }

const isOrder = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function load(userId: number): Orders {
  try {
    const data = JSON.parse(readTab(keyOf(userId)) ?? '{}') as { last?: unknown; sent?: unknown } | null
    const sent = typeof data?.sent === 'object' && data.sent !== null ? Object.entries(data.sent).filter((e): e is [string, number] => isOrder(e[1])) : []
    return { last: isOrder(data?.last) ? data.last : 0, sent: Object.fromEntries(sent) }
  } catch {
    // 壊れている時は、覚えがないものとして扱う（途中を開く）。
    return { last: 0, sent: {} }
  }
}

const save = (userId: number, orders: Orders) => writeTab(userId, keyOf(userId), JSON.stringify(orders))

// 次の番号。時刻を使うので、ふつうはそのまま大きくなる。端末の時計が戻っても、前の番号より必ず大きくする。
const after = (last: number) => Math.max(Date.now(), last + 1)

// 途中を新しく開く時の番号。
export function nextOpenOrder(userId: number): number {
  const orders = load(userId)
  const order = after(orders.last)
  save(userId, { ...orders, last: order })
  return order
}

// アドレスを打って開いた最初の 1 件の番号（AppRouter.tsx）。だれがログインしているかはまだ分からないので、このタブに
// 覚えのある人みんなの番号より大きくする（端末の時計が戻っていても、新しく開いたものを「送る前」とまちがえない）。
export function firstOpenOrder(): number {
  let last = 0
  try {
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const name = window.sessionStorage.key(i) ?? ''
      if (name.startsWith(KEY)) {
        last = Math.max(last, load(Number(name.slice(KEY.length))).last)
      }
    }
  } catch {
    // 読めない時は、覚えがないものとして扱う（ページを開いたばかりなので、ページの中の控えもない）。
  }
  return after(last)
}

// 履歴の 1 件が持っていた番号を見た。これより後の番号は、必ずこれより大きくする（時計が戻った・覚えが消えた時のため）。
export function noteOpenOrder(userId: number, order: number): void {
  const orders = load(userId)
  if (order > orders.last) {
    save(userId, { ...orders, last: order })
  }
}

// 列（place）で自分が送った（途中を出していない時もふくむ）。
export function noteJumpSent(userId: number, place: string): void {
  const orders = load(userId)
  const order = after(orders.last)
  save(userId, { last: order, sent: { ...orders.sent, [place]: order } })
}

// 番号 order で開いた途中は、列（place）で最後に送る前のものか。
// 番号のない 1 件（画面に出る前に離れた、など）は、いつ開いたか分からないので、送ったことがあれば送る前のものとみなす。
export function openedBeforeSend(userId: number, place: string, order: number | undefined): boolean {
  const sent = load(userId).sent[place]
  return sent !== undefined && (order === undefined || sent > order)
}
