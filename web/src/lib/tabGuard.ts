// ログアウトした人の分を、このページの中で「もう書かせない」ための印（機能定義書の F-02「ログアウトのあとに届いた返事」・Q-67）。
//
// なぜ要るか：ログアウトで、タブに覚えた書きかけなどを消しても、そのあとに
//   - 送信の返事が遅れて届く（返事に合わせて、書きかけを書き戻す）
//   - 画面が消えるときの片づけが、最後の入力を書く
// と、消したものが生き返る。なので、消した人には印を付け、書く部品（lib の write… の関数）は、
// 印のある人の分を書かない。
//
// 印は、同じ人がこのページでまたログインしたと分かったとき（AuthProvider）に外す。
// ログインし直したあとに「ログアウトの前に出した送信」の返事が届くこともあるので、
// 印とは別に「この人の分を何回消したか」（世代）を数える。送信は、送ったときの世代を覚えておき、
// 返事のときに世代が変わっていたら、書かない（messages/outbox.ts）。
//
// ほかのファイルに依存しない（書く部品のどれからも読むので、ここが何かを読むと、読み込みが輪になる）。

const closed = new Set<number>()
const generations = new Map<number, number>()

// この人の分を、書かせない印が付いているか。
export function isClosed(userId: number): boolean {
  return closed.has(userId)
}

// この人の分を消した回数。消すたびに 1 増える。
export function generation(userId: number): number {
  return generations.get(userId) ?? 0
}

// 消すときに呼ぶ：印を付けて、世代を進める。
export function closeUser(userId: number): void {
  closed.add(userId)
  generations.set(userId, generation(userId) + 1)
}

// 同じ人がまたログインしたと分かったときに呼ぶ：印を外す（世代はそのまま）。
export function reopenUser(userId: number): void {
  closed.delete(userId)
}

// ログアウトを送っている最中の人（このページで「ログアウト」を押して、返事を待っている人）。いなければ null。
// この間は、その人のメッセージを送らせない（Q-72。押したあとに送った文が、確かめなしで消えないように）。
// 画面の表示は AuthContext の loggingOutUserId を使う。送る直前の確かめは、画面の書き換えを待たずに、こちらを読む。
let loggingOutUser: number | null = null
// ログアウトの返事を待っている処理（whenLogoutEnds）。
let logoutWaiters: (() => void)[] = []

export function markLoggingOut(userId: number, inFlight: boolean): void {
  if (inFlight) {
    loggingOutUser = userId
  } else if (loggingOutUser === userId) {
    loggingOutUser = null
    const waiters = logoutWaiters
    logoutWaiters = []
    for (const done of waiters) {
      done()
    }
  }
}

export function isLoggingOut(userId: number): boolean {
  return loggingOutUser === userId
}

// その人のログアウトの返事が出るまで待つ。送っていなければ、すぐ終わる（返事は、長くて 20 秒で必ず決まる。api/client.ts）。
export function whenLogoutEnds(userId: number): Promise<void> {
  return isLoggingOut(userId) ? new Promise((resolve) => logoutWaiters.push(resolve)) : Promise.resolve()
}

// テストが、前のテストの印を持ちこさないために使う。
export function resetTabGuard(): void {
  closed.clear()
  generations.clear()
  loggingOutUser = null
  logoutWaiters = []
  unsaved.clear()
  clearedAt.clear()
}

// ---- ログアウトした回数と、書いたときの回数（Q-69・Q-73）----
//
// 同じブラウザのどこかのタブで、その人が自分でログアウトした回数を、ブラウザ全体（localStorage）に数える。
// タブに覚えるものには、1 つずつ「書いたときの回数」を付ける。ほかのタブで回数が増えたら、
// 増える前の回数で書いたものだけを消す（ログアウトのあとに書いたものは残す）。
// 時刻で比べないのは、PC の時計が戻ると、比べる向きが逆になるため。

export function logoutMarkKey(userId: number): string {
  return `raisechat:logged-out:${userId}`
}

// その人が自分でログアウトした回数（どのタブでも同じ）。読めない・ないときは 0。
export function logoutCount(userId: number): number {
  try {
    const n = Number(window.localStorage.getItem(logoutMarkKey(userId)) ?? '0')
    return Number.isSafeInteger(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

// このタブが、ログアウトの回数がいくつの時まで片づけたか（人ごと。ページの中だけ）。書くのは tabMemory.ts の consumeLogoutMark。
// tabMemory.ts に置かないのは、添付・書きかけの部品が下の hasUnknownLogout を読むため（あちらは、その 2 つを読みこんでいる）。
const clearedAt = new Map<number, number>()

// 回数 count までの片づけを始める時に呼ぶ。前に片づけた時より増えていたら true。
export function noteLogoutCleared(userId: number, count: number): boolean {
  if (count <= (clearedAt.get(userId) ?? 0)) {
    return false
  }
  clearedAt.set(userId, count)
  return true
}

// ほかのタブでログアウトしたのに、このタブがまだ片づけていない間か。
// この間に「書いたときの回数」を今の回数に書き直すと、ログアウトより前の物が、片づけで消えずに残る（R21）。
export function hasUnknownLogout(userId: number): boolean {
  return logoutCount(userId) > (clearedAt.get(userId) ?? 0)
}

function writtenKey(userId: number): string {
  return `raisechat:written:${userId}`
}

// 表を sessionStorage に書けなかったときの控え（ページの中だけ）。
// これがないと、「回数 0 で書いたもの」と見なされ、一度でもログアウトしたことのある人は、
// このタブに戻っただけで、覚えた入力が消える（tabMemory.ts の consumeLogoutMark）。
const unsaved = new Map<number, Map<string, number>>()

// その人の、名前ごとの「書いたときの回数」の表を読む。
export function readWritten(userId: number): Map<string, number> {
  const copy = unsaved.get(userId)
  if (copy !== undefined) {
    return new Map(copy)
  }
  const map = new Map<string, number>()
  try {
    const data: unknown = JSON.parse(window.sessionStorage.getItem(writtenKey(userId)) ?? '{}')
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      for (const [name, n] of Object.entries(data as Record<string, unknown>)) {
        if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
          map.set(name, n)
        }
      }
    }
  } catch {
    // 読めないときは、どれも回数 0 で書いたものとして扱う（ログアウトがあれば消す側に倒れる）。
  }
  return map
}

// その人の表を書き直す（tabMemory.ts が、消した名前を表から外すのに使う）。空なら表ごと消す。
// sessionStorage に書けたら true。書けなかったら、ページの中に控えて false。
export function writeWritten(userId: number, map: Map<string, number>): boolean {
  try {
    if (map.size === 0) {
      window.sessionStorage.removeItem(writtenKey(userId))
    } else {
      window.sessionStorage.setItem(writtenKey(userId), JSON.stringify(Object.fromEntries(map)))
    }
    unsaved.delete(userId)
    return true
  } catch {
    unsaved.set(userId, new Map(map))
    return false
  }
}

// その人の、名前 name のものを、今の回数で書いた、と覚える（書く部品が、sessionStorage に書いたあとに呼ぶ）。
// メッセージの書きかけは、会話ごとに回数を中身の中に持つので、ここは使わない（messageDrafts.ts）。
export function noteWritten(userId: number, name: string): boolean {
  const map = readWritten(userId)
  map.set(name, logoutCount(userId))
  return writeWritten(userId, map)
}
