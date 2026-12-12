// メッセージの一覧の、見せ方の計算（画面設計書の S-05「メッセージ 1 つの形」）。
//   - 同じ人が 5 分以内に続けて書いたものは、アバターと名前を省いてまとめる。
//   - 日付が変わるところに、日付の線を入れる。
// 日付と時刻は、見ている人の時計（ブラウザの設定の場所）で決める。

export type MessageLike = {
  id: number
  seq: number
  userId: number
  // 書いた時刻（ISO の形の文字）。
  createdAt: string
  // 消されたが返信が残っている親か（あれば）。まとめにも日付の線にも入れない（Q-120）。
  deleted?: boolean
}

export type Row<T> = {
  message: T
  // アバターと名前を出すか（まとめられた続きなら false）。
  showHeader: boolean
  // このメッセージの前に入れる日付の線の文字。入れないときは null。
  dateLine: string | null
  // このメッセージの前に「ここから未読」の線を入れるか（入れるときだけ true が付く。Q-159）。
  unreadLine?: boolean
}

// まとめる長さ。前のメッセージから、これをこえて空いたら、名前を出し直す（ちょうど 5 分はまとめる）。
const GROUP_WINDOW_MS = 5 * 60 * 1000

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

// 24 時間の「14:05」「09:03」の形。
export function formatTime(iso: string): string {
  const d = new Date(iso)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

// 「2026年12月9日（水）」の形。
export function formatDateLine(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WEEKDAYS[d.getDay()]}）`
}

// 同じ日（見ている人の時計で）かどうか。
function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

// 最後の返信の時刻（F-14「最後の返信の時刻」）。見ている人の時計で、今日なら「14:05」、
// ほかの日なら「12月9日 14:05」、ほかの年なら「2025年12月9日 14:05」。
export function formatLastReply(iso: string, now: Date = new Date()): string {
  const d = new Date(iso)
  const time = formatTime(iso)
  if (sameDay(d, now)) {
    return time
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${time}`
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${time}`
}

// 古い順に並んだメッセージに、「名前を出すか」「前に日付の線を入れるか」を付ける。
// 消された親（deleted が true。返信が残っているので「削除されました」と出すもの）は、名前も日付の線も出さず、
// 前後のまとめは、それがないものとして決める（誰のメッセージだったかを残さない。Q-120）。
//
// unreadLineBefore を渡すと、その番号のメッセージの前に「ここから未読」の線を入れる（unreadLine が true。Q-159）。
// 線のすぐ下のメッセージは、同じ人の続きでも、名前を出す（画面設計書 S-05。日付の線と同じ）。
export function toRows<T extends MessageLike>(messages: T[], unreadLineBefore: number | null = null): Row<T>[] {
  const rows: Row<T>[] = []
  let prev: T | null = null
  for (const message of messages) {
    const unreadLine = unreadLineBefore !== null && message.id === unreadLineBefore
    if (message.deleted === true) {
      rows.push({ message, showHeader: false, dateLine: null, ...(unreadLine ? { unreadLine } : {}) })
      continue
    }
    const at = new Date(message.createdAt)
    if (prev === null) {
      rows.push({ message, showHeader: true, dateLine: formatDateLine(message.createdAt), ...(unreadLine ? { unreadLine } : {}) })
    } else {
      const prevAt = new Date(prev.createdAt)
      const newDay = !sameDay(prevAt, at)
      const gap = at.getTime() - prevAt.getTime()
      // 人が違う・日付が変わった・5 分をこえて空いた（時計が戻って前より古い時刻になっているときも）・
      // 「ここから未読」の線のすぐ下なら、名前を出し直す。
      const showHeader = newDay || unreadLine || prev.userId !== message.userId || gap > GROUP_WINDOW_MS || gap < 0
      rows.push({
        message,
        showHeader,
        dateLine: newDay ? formatDateLine(message.createdAt) : null,
        ...(unreadLine ? { unreadLine } : {}),
      })
    }
    prev = message
  }
  return rows
}
