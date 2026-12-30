import { useLayoutEffect, useReducer, useState, useSyncExternalStore } from 'react'
import { isClosed, logoutCount, noteWritten } from './tabGuard.ts'

// タブの中に覚えるもの（作りかけ・合言葉）の置き場（Q-547）。読む・書く・消すと、変わったときの知らせを 1 つにまとめる。
//
// なぜまとめるか：
//   - 画面の部品が手元に写しを持つと、離れて戻ったときに写しが 2 つになり、片方の応答で片づけても、もう片方が書き戻す。
//     画面は写しを持たず、ここの中身をそのまま映す（useTabValue）。
//   - sessionStorage に書けないブラウザ（入れ物がいっぱい・設定で止めている）でも、ページを開いている間は覚えておく。
//     そうしないと、離れて戻っただけで合言葉が変わり、同じものが 2 つできる。

type Kept = { userId: number; raw: string; n: number; survivesLogout: boolean }
// 書けなかったときの控え（ページの中だけ。読み込み直すと消える）。n は、書いたときのログアウトの回数。
const kept = new Map<string, Kept>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export { subscribe as subscribeTab }

// ブラウザーの一時保存（bfcache）から戻った：眠っている間に、同じタブの別のページが書いた・消したことがある。受けている所の全部に 1 回知らせる。
// 「覚えてある中身をそのまま映す」のは置き場の約束なので、欄ごとには見張らない（足し忘れた所だけが古いまま残る。L-192 の T21）。
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    notify()
  }
})

export function readTab(name: string): string | null {
  const copy = kept.get(name)
  if (copy !== undefined) {
    return copy.raw
  }
  try {
    return window.sessionStorage.getItem(name)
  } catch {
    return null
  }
}

// 書く。sessionStorage に書けたら true、ページの中にしか覚えられなかったら false。
// survivesLogout：ログアウトしても消さないもの（結果の分からない・「少し前に作っています」と聞かれた「作る」の合言葉。createKeys.ts・Q-600）。
// 「書いたときの回数」は付けない。
export function writeTab(userId: number, name: string, raw: string, { survivesLogout = false } = {}): boolean {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67・tabGuard.ts）。
  // 画面はもう消えるところなので、「覚えられませんでした」の知らせは出さない（true を返す）。
  if (isClosed(userId)) {
    return true
  }
  // 本体と、「書いたときのログアウトの回数」（ほかのタブでログアウトしたら、その前に書いた分だけ消す。Q-73）の、
  // 両方を書けて、はじめて「書けた」とする。回数を書けないと 0 回と見なされ、一度でもログアウトしたことのある人の分は、
  // 読み込み直したあとに、古いものとして消える（一度もなければ、0 回のままで正しい）。
  const put = () => {
    try {
      window.sessionStorage.setItem(name, raw)
    } catch {
      return false
    }
    return survivesLogout || noteWritten(userId, name) || logoutCount(userId) === 0
  }
  const drop = () => {
    try {
      window.sessionStorage.removeItem(name)
    } catch {
      // 消せなくても、動きは変えない。
    }
  }
  let stored = put()
  if (!stored) {
    // 入れ物がいっぱいのときは、古い分を消してから、もう一度だけ書いてみる。
    drop()
    stored = put()
  }
  if (stored) {
    kept.delete(name)
  } else {
    // それでも書けないときも、古い分は残さない：読み込み直したあとに、もう作れた名前と使い終わった合言葉が戻ると、
    // 「作る」を押しても、前に作ったものが開くだけになる。
    drop()
    kept.set(name, { userId, raw, n: logoutCount(userId), survivesLogout })
  }
  notify()
  return stored
}

export function removeTab(name: string): void {
  kept.delete(name)
  try {
    window.sessionStorage.removeItem(name)
  } catch {
    // 消せなくても、動きは変えない。
  }
  notify()
}

// prefix で始まる名前の全部（ページの中だけの控えもふくむ）。
export function tabNames(prefix: string): string[] {
  const names = new Set(kept.keys())
  try {
    for (let i = 0; i < window.sessionStorage.length; i++) {
      names.add(window.sessionStorage.key(i) ?? '')
    }
  } catch {
    // 読めないときは、控えの分だけ。
  }
  return [...names].filter((name) => name.startsWith(prefix))
}

// その人の控えを消す（ログアウト。tabMemory.ts が呼ぶ。sessionStorage の分は tabMemory.ts が消す）。
// olderThan を渡したら、その回数より前に書いた分だけ。何か消したら true。
export function forgetTabCopies(userId: number, olderThan?: number): boolean {
  let removed = false
  for (const [name, copy] of [...kept]) {
    if (copy.userId === userId && !copy.survivesLogout && (olderThan === undefined || copy.n < olderThan)) {
      kept.delete(name)
      removed = true
    }
  }
  return removed
}

// ページの中の控えがある人（tabMemory.ts が、ほかのタブでログアウトした人の分を探すのに使う）。
export function usersWithCopies(): number[] {
  return [...kept.values()].map((copy) => copy.userId)
}

// 覚えてある中身を、画面にそのまま映す。ほかの部品が書いた・消したときも、描き直す。
//
// 入力の値に使うので、useSyncExternalStore は使わない：あれは、画面に出たあと、少し遅れて知らせを受け始める。
// その前に打つと、描き直されずに入力が元の文へ戻され、次の文字で上書きして、打った文字が消える。
// useLayoutEffect なら、画面に出るのと同じ瞬間に受け始める。
export function useTabValue(name: string): string | null {
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const value = readTab(name)
  useLayoutEffect(() => subscribe(redraw), [])
  // 描いてから画面に出るまでの間に変わっていたら、描き直す。
  useLayoutEffect(() => {
    if (readTab(name) !== value) {
      redraw()
    }
  })
  return value
}

// このタブの中に覚えておけるか。1 回書いてみて確かめる。
export function canRememberInTab(): boolean {
  const probe = 'raisechat:tab-probe'
  try {
    window.sessionStorage.setItem(probe, '1')
    window.sessionStorage.removeItem(probe)
    return true
  } catch {
    return false
  }
}

// 画面に「覚えておけません」を出すかどうか：開いたときに書けるかを確かめ、そのあとは、この画面が使う名前（names）の分が書けたかで見直す。
// 「:」で終わる名前は、その名前で始まるもの全部（createKeys.ts の合言葉）。
export function useCanRemember(...names: string[]): boolean {
  const [atOpen] = useState(canRememberInTab)
  const onlyInPage = useSyncExternalStore(subscribe, () => names.some((name) => (name.endsWith(':') ? [...kept.keys()].some((k) => k.startsWith(name)) : kept.has(name))))
  return atOpen && !onlyInPage
}

// テストが、前のテストの控えを持ちこさない・ページの読み込み直しをまねるために使う。
export function resetTabStore(): void {
  kept.clear()
}
