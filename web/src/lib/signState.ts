// ログインの状態を、React の外から読むための写しと、「ログインが切れたため、添付していません」の知らせ（機能定義書の U-02・Q-1020）。
//
// なぜ要るか：ファイルを選ぶ窓の答えは、窓を開いた画面がもうない時にも届く。その時に「誰の画面か」を見る expectedUser()（api/client.ts）は、
// 読み込み中・サーバーに届かない・ログインの画面の、どれでも null になり、見分けられない。状態を書くのは AuthProvider だけ。

import { expectedUser } from '../api/client.ts'
import { isClosed, logoutCount } from './tabGuard.ts'

// unknown は、人がまだ分からない（読み込み中・サーバーに届かない）。signedOut は、自分のログアウトでないログインの画面。
export type SignState = 'unknown' | 'signedIn' | 'signedOut' | 'loggedOut'

let current: SignState = 'unknown'
// 最後に「この人がログインしている」と分かった人と、その時のログアウトの回数。
let last: { userId: number; count: number } | null = null
// 「ログインが切れたため、選んだファイルは添付していません。」を出しているか。
let expiredPick = false
const listeners = new Set<() => void>()

function setExpiredPick(next: boolean): void {
  if (expiredPick !== next) {
    expiredPick = next
    listeners.forEach((listener) => listener())
  }
}

// 状態が替わったら、知らせも消す（ログインできた・ページを片づけた）。ログイン前の画面どうしを移っても、状態は替わらないので残る。
export function setSignState(next: SignState): void {
  current = next
  setExpiredPick(false)
}

// この人がログインしていると分かった（AuthProvider の acceptUser）。
export function noteSignedIn(userId: number): void {
  last = { userId, count: logoutCount(userId) }
}

// 窓を開いた人 userId にとって、答えが届いた今の画面は何か：
//   here：その人の画面
//   waiting：その人の画面を作り直している途中（人がまだ分からない）
//   expired：その人のログインが切れた、ログインの画面
//   gone：自分でログアウトしたあと・別の人の画面
export function pickedFor(userId: number): 'here' | 'waiting' | 'expired' | 'gone' {
  if (isClosed(userId)) {
    return 'gone'
  }
  if (expectedUser() === userId) {
    return 'here'
  }
  if (last?.userId !== userId) {
    return 'gone'
  }
  if (current === 'unknown') {
    return 'waiting'
  }
  // 固まっていたタブは、ほかのタブのログアウトの知らせを受けず、確かめ直しの「ログインしていない」だけで気づく（isClosed が付かない）。
  // 最後に確かめた時より回数が増えていれば、切れたのではなく、自分でログアウトしている。
  return current === 'signedOut' && logoutCount(userId) <= last.count ? 'expired' : 'gone'
}

export function tellExpiredPick(): void {
  setExpiredPick(true)
}

export function readExpiredPick(): boolean {
  return expiredPick
}

export function subscribeExpiredPick(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
