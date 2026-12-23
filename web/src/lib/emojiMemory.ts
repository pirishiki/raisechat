// 絵文字を選ぶ部品が覚えるもの：「最近使った絵文字」と肌の色（機能定義書の F-17、要件定義書の Q-527〜Q-531・Q-540・Q-607）。
//
// 置き場はブラウザ全体（localStorage）で、人ごとに名前を分ける。ログアウトで消す（書きかけと同じ扱い）。
//   - 2 つは別の名前に置く。1 つにまとめると、片方を書いたときに、ほかのタブが書いたもう片方を古い値で上書きする。
//   - 中身に、書いたときのログアウトの回数（tabGuard.ts の logoutCount）を持つ。読むときに今の回数と違えば、ないものとして扱う。
//     消し忘れたタブ・寝ていたタブがあっても、ログアウトより前の分は出ない。
//   - 書けない・読めないブラウザでは、覚えない（ページの中に控えを持たない。Q-607）。控えを持つと、ほかのタブの
//     ログアウトに気づけずに前の分が残り、また書けるようになったときに、ほかのタブの分を上書きするため。
//     覚えられないことは知らせない（なくても絵文字は選べるため。Q-531 の⑪）。
//   - どの関数も例外を投げない。覚えの失敗を、リアクションや入力の失敗と取りちがえさせない。

import { generation, isClosed, logoutCount } from './tabGuard.ts'

// 「最近」に並べる数（1 行 8 個 × 2 行。Q-529）。
export const RECENT_LIMIT = 16
// 肌の色：0 は元の色、1〜5 は薄い → 濃い。
export type EmojiTone = 0 | 1 | 2 | 3 | 4 | 5

function recentKey(userId: number): string {
  return `raisechat:recent-emojis:${userId}`
}
function toneKey(userId: number): string {
  return `raisechat:emoji-tone:${userId}`
}

// ログアウト以外の理由（ログインが切れた・別の人に替わった）で、この人がこのページを離れた回数。
const left = new Map<number, number>()
// 今このページにログインしている人。
let current: number | null = null

// 窓を開いた時（並びのボタンは押した時）の印。書く時にこれが変わっていたら書かない：
// 返事を待つ間にログアウト・ログイン切れ・人の入れ替わりがあったら、前の分を生き返らせない。
export type EmojiStamp = { userId: number; wiped: number; left: number; logouts: number }

export function takeEmojiStamp(userId: number): EmojiStamp {
  return { userId, wiped: generation(userId), left: left.get(userId) ?? 0, logouts: logoutCount(userId) }
}

function canWrite(stamp: EmojiStamp): boolean {
  if (isClosed(stamp.userId)) {
    return false
  }
  const now = takeEmojiStamp(stamp.userId)
  return now.wiped === stamp.wiped && now.left === stamp.left && now.logouts === stamp.logouts
}

// 覚えてある値を読む。ない・壊れている・ログアウトより前のものなら undefined。
function read(userId: number, name: string): unknown {
  try {
    const data: unknown = JSON.parse(window.localStorage.getItem(name) ?? 'null')
    if (typeof data !== 'object' || data === null) {
      return undefined
    }
    const record = data as Record<string, unknown>
    return record.n === logoutCount(userId) ? record.v : undefined
  } catch {
    return undefined
  }
}

function write(userId: number, name: string, value: unknown): void {
  try {
    window.localStorage.setItem(name, JSON.stringify({ n: logoutCount(userId), v: value }))
  } catch {
    // 書けないとき：覚えない。前に書けた分は、そのまま残る（Q-607）。
  }
}

// 形の正しい文字か（空でない・文字の片割れがない・サーバーの上限の 64 バイトまで）。
// 今のデータにあるかは見ない：新しい版の絵文字を、開いたままの古い画面が覚えから消さないように（描くときに外す）。
function isEmojiText(v: unknown): v is string {
  if (typeof v !== 'string' || v === '' || v.length > 64) {
    return false
  }
  const bytes = new TextEncoder().encode(v)
  // 文字の片割れは、変えて戻すと別の文字（U+FFFD）になる。
  return bytes.length <= 64 && new TextDecoder().decode(bytes) === v
}

// 「最近使った絵文字」を、新しく使った順に返す（16 個まで・同じものは 1 つ）。
export function readRecentEmojis(userId: number): string[] {
  const value = read(userId, recentKey(userId))
  return Array.isArray(value) ? [...new Set(value.filter(isEmojiText))].slice(0, RECENT_LIMIT) : []
}

// 絵文字を使った、と覚える。呼ぶのは「本当に付いた・入った」所だけ（N2）。
export function noteEmojiUsed(stamp: EmojiStamp, emoji: string): void {
  if (!canWrite(stamp) || !isEmojiText(emoji)) {
    return
  }
  // 書く直前に読み直す（窓を開いてからほかのタブで使った分を落とさない）。
  const rest = readRecentEmojis(stamp.userId).filter((e) => e !== emoji)
  write(stamp.userId, recentKey(stamp.userId), [emoji, ...rest].slice(0, RECENT_LIMIT))
}

export function readEmojiTone(userId: number): EmojiTone {
  const value = read(userId, toneKey(userId))
  return value === 1 || value === 2 || value === 3 || value === 4 || value === 5 ? value : 0
}

export function writeEmojiTone(stamp: EmojiStamp, tone: EmojiTone): void {
  if (canWrite(stamp)) {
    write(stamp.userId, toneKey(stamp.userId), tone)
  }
}

// このタブでログアウトしたとき：置き場の分を消す（tabMemory.ts の forgetUserInTab が呼ぶ）。
export function forgetEmojiMemory(userId: number): void {
  for (const name of [recentKey(userId), toneKey(userId)]) {
    try {
      window.localStorage.removeItem(name)
    } catch {
      // 消せないとき：回数が増えれば、読むときに捨てる。
    }
  }
}

// 今ログインしている人を伝える（AuthProvider。ログインしていなければ null）。替わったら、前の人の印（EmojiStamp）を
// 古くする：待っていた返事があとから届いても、数えない。
export function setEmojiUser(userId: number | null): void {
  if (current !== null && current !== userId) {
    left.set(current, (left.get(current) ?? 0) + 1)
  }
  current = userId
}

// テストが、前のテストの印を持ちこさない・ページの読み込み直しをまねるために使う。
export function resetEmojiMemory(): void {
  left.clear()
  current = null
}
