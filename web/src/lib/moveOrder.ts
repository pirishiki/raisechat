import { createBrowserRouter, createPath, resolvePath, type RouteObject } from 'react-router'

// ブラウザの履歴が動いている途中に、アプリがほかの場所へ移った時の順番を守る部品（U-01・L-126・L-127）。
// アプリの移動は、どれも最後にルーターの navigate を通るので、ここ 1 か所で見る。
//
// ① アプリの「戻る」を頼んだあと、着く前にほかの場所へ移った（L-126）：
//    すぐ移る。あとから着いた「戻る」は、ルーターに見せずに、移った 1 件へ帰す（最後に押したものが勝つ）。
//    待ってから移ると、押した時と違う場所から移ることになり、「1 つ前は会話」などの印が履歴と合わなくなる。
// ② ブラウザが、画面の場所と違う 1 件にいる（止めた「戻る」を戻している・①で帰している途中。L-127）：
//    元の 1 件に着くまで待ってから移る。途中で移ると、ほかの 1 件をつぶして、アドレスと画面が食いちがう。
//
// 着いた知らせが来ないことがあっても（ページごと離れて戻ってきた、など）、時間で打ち切る。

// 移動を待たせる長さの上限（押したことが、いつまでも効かないままにしない）。
const WAIT_MS = 1000
// 頼んだ「戻る」を覚えておく長さの上限（ほかへ移ったあとは WAIT_MS。Firefox は移ると取りやめるので、長く残すと、人が選んだ「戻る」まで帰してしまう）。
const MOVE_MS = 5000

// 履歴の 1 件。key：ブラウザが付けた名前（置き換えても変わらない。名指しできないブラウザーでは null）。
// idx：ルーターが付けた順番の番号（アプリを開いた 1 件が 0）。
export type HistoryEntry = { key: string | null; idx: number }

type RouterMark = { key?: string; idx?: number } | null
const browserMark = () => window.history.state as RouterMark
const historyEntries = () => window.navigation as Navigation | undefined

export function currentEntry(): HistoryEntry {
  return { key: historyEntries()?.currentEntry?.key ?? null, idx: browserMark()?.idx ?? 0 }
}

export const sameEntry = (a: HistoryEntry, b: HistoryEntry) => a.key === b.key && a.idx === b.idx

// ブラウザの 1 件と、ルーターの場所が食いちがっているか（移動を止めたルーターが、元の 1 件へ戻している途中など）。
export function isReturning(routerKey: string): boolean {
  return (browserMark()?.key ?? 'default') !== routerKey
}

type Router = ReturnType<typeof createBrowserRouter>
// アプリが頼んで、まだ着いていない「戻る」。to：行き先（名指しできないブラウザーでは null＝次に着いた所）。from：頼んだ時の 1 件。
// by：数で頼んだ時の数（名指しなら null）。
type Move = { to: string | null; from: HistoryEntry; by: number | null }
let router: Router | null = null
let moving: Move | null = null
// moving のあとに移った 1 件。
let moved: HistoryEntry | null = null
// moved へ帰している途中。
let homing = false
// 待たせている移動。back：戻る（「移る」もふくむ）、add：履歴に足す、swap：今の 1 件を置き換える。
type Waiting = { run: () => void; kind: 'back' | 'add' | 'swap' }
let waiting: Waiting[] = []
let timer: ReturnType<typeof setTimeout> | undefined

const returning = () => router !== null && isReturning(router.state.location.key)
// 頼んだ「戻る」が着く前に、もうほかへ移っている。
const overtaken = () => moving !== null && moved !== null

function reset() {
  unanswered.clear()
  moving = null
  moved = null
  homing = false
  waiting = []
  clearTimeout(timer)
  timer = undefined
}

function runWaiting() {
  while (waiting.length > 0 && !returning() && !(waiting[0]?.kind === 'back' && overtaken())) {
    waiting.shift()?.run()
  }
  // 食いちがっているのに、続きの知らせが来ない時のために、時計で合わせる（ふつうは、すぐ元の 1 件に着く）。
  // 前の移動の時計が残っていても、ここで始め直すので、動きの途中で鳴らない。
  if (moving === null && !homing && waiting.length === 0 && returning()) {
    watch(WAIT_MS)
  }
}

// 食いちがったまま、もう動かない（帰せない知らせ・時間切れ）。画面が出している場所を足し直して、アドレスを画面に合わせる。
// 待たせていた移動は、そのあとで行う。
function settleNow() {
  clearTimeout(timer)
  timer = undefined
  moving = null
  moved = null
  homing = false
  const all = waiting
  waiting = []
  overdue = true
  try {
    if (router !== null && returning()) {
      const { location } = router.state
      void router.navigate(createPath(location), { state: location.state as unknown })
    }
    for (const { run } of all) {
      run()
    }
  } finally {
    overdue = false
  }
}

function watch(ms: number) {
  clearTimeout(timer)
  timer = setTimeout(() => {
    // 画面が固まっていた時は、「着いた」の知らせもたまっている。それを先に受け取ってから打ち切る。
    timer = setTimeout(settleNow)
  }, ms)
}
// 時間切れの分を行っている間（食いちがっていても、待たせない）。
let overdue = false

// 画面の人が替わった・ログアウトした。前の人が押して、待たせてある移動を捨てる（U-03）。ログインの画面へ送る置き換えは、このあとに頼まれる。
let person: number | null = null
export function setMovePerson(id: number | null): void {
  if (person !== null && person !== id) {
    waiting = []
  }
  person = id
}

// 画面の場所の 1 件（帰している途中は、ブラウザはまだ別の 1 件にいる）。
export function placeEntry(): HistoryEntry {
  return homing && moved !== null && returning() ? moved : currentEntry()
}

function wait(run: () => void, kind: Waiting['kind'], at = waiting.length) {
  waiting.splice(at, 0, { run, kind })
  // 続けて待たせても、数え直さない（1 つ目から 1 秒）。
  if (waiting.length === 1) {
    watch(WAIT_MS)
  }
}

// ブラウザが画面の場所の 1 件にいる時に、「戻る」を行う（いなければ、着いてから）。
// 前に頼んだ「戻る」が着く前にほかへ移っていたら、それが片づくまで待つ。重ねると、前の「戻る」を隠せずに 1 つ前の画面が出る。
export function whenInPlace(run: () => void): void {
  if (overdue || (!returning() && !overtaken())) {
    run()
    return
  }
  // 先にほかの場所へ移る操作が待っていれば、行わない（待たない時も、もう移ったあとの古い画面の「戻る」は何もしない）。
  if (!waiting.some((w) => w.kind === 'add')) {
    wait(run, 'back')
  }
}

// アプリが「戻る」を頼む。返す関数は、失敗の知らせが来た時に呼ぶ。
export function beginMove(to: string | null, by: number | null = null): () => void {
  const mine: Move = { to, from: currentEntry(), by }
  moving = mine
  moved = null
  homing = false
  // 待たせている移動があれば、その時計のまま（1 つ目から 1 秒）。
  if (waiting.length === 0) {
    watch(MOVE_MS)
  }
  return () => {
    // もうほかへ移っていたら、覚えたままにする。Firefox は、移ると「取り消した」と知らせるが、そのあとで着くことがある（来なければ、時計で捨てる）。
    if (moving === mine && moved === null) {
      moving = null
      runWaiting()
    }
  }
}

// 名指しで頼んで、まだ着いた・失敗の知らせが来ていない 1 件。
// Firefox は、途中にほかの移動が入ると、名指しの「戻る」を知らせなしで取りやめ、そのあと同じ 1 件を名指ししても動かない。
const unanswered = new Set<string>()

// その 1 件へ名指しで移る。
export function traverse(entries: Navigation, key: string): NavigationResult {
  const going = entries.traverseTo(key)
  unanswered.add(key)
  const answered = () => void unanswered.delete(key)
  going.committed?.then(answered, answered)
  going.finished?.catch(() => {})
  return going
}

// もう名指しでは動かない 1 件か（知らせが来ないまま、その「戻る」は終わっている）。
export const isStuck = (key: string) => unanswered.has(key) && moving?.to !== key

function goHome(home: HistoryEntry) {
  homing = true
  // 待たせている移動があれば、その時計のまま（1 つ目から 1 秒）。
  if (waiting.length === 0) {
    watch(WAIT_MS)
  }
  const entries = historyEntries()
  if (entries === undefined || home.key === null || isStuck(home.key)) {
    window.history.go(home.idx - currentEntry().idx)
    return
  }
  // 失敗と知らされても、着くことがある（Firefox）。別の動きを重ねず、来なければ時計で合わせる。
  traverse(entries, home.key).committed?.catch(() => {})
}

// ルーターより先に受け取る。見せないものは、ここで止める。
function onPopFirst(event: PopStateEvent) {
  const at = currentEntry()
  if (homing) {
    if (moved !== null && sameEntry(at, moved)) {
      homing = false
      moved = null
      // 途中でほかの 1 件に着いて、画面が替わっていたら、ルーターに見せて画面も戻す。
      if (!returning()) {
        event.stopImmediatePropagation()
        runWaiting()
      }
    }
    return
  }
  if (moving === null) {
    return
  }
  // 移った先から人が「戻る」で、頼んだ時の 1 件に着いた（頼んだ「戻る」は、ブラウザが取りやめていた。Firefox）。覚えを捨てる。
  if (moved !== null && sameEntry(at, moving.from)) {
    moving = null
    moved = null
    // 移った先で押して待たせていた「戻る」も、これで済んだ（重ねると 2 つ戻る）。
    waiting = waiting.filter((w) => w.kind !== 'back')
    return
  }
  if (moving.to !== null && moving.to !== at.key) {
    return
  }
  moving = null
  if (moved !== null) {
    event.stopImmediatePropagation()
    goHome(moved)
  }
}

// 本物（main.tsx）のルーター。画面のテスト（test/browserHistory.tsx）も同じものを使う。
export function createAppRouter(routes: RouteObject[]): Router {
  reset()
  window.removeEventListener('popstate', onPopFirst, true)
  window.removeEventListener('popstate', runWaiting)
  window.addEventListener('popstate', onPopFirst, true)
  const made = createBrowserRouter(routes)
  window.addEventListener('popstate', runWaiting)
  router = made

  const real = made.navigate as (to: unknown, opts?: unknown) => Promise<void>
  const move = (to: unknown, opts?: { replace?: boolean }) => {
    const done = real(to, opts)
    // 書きかえ（置き換え）は、頼んだ「戻る」を取り消さない。
    // 足す移動は、保存していない変更の確かめで止まった時も「あとから押した」と数える（確かめの行き先を、おくれて着いた「戻る」に替えさせない）。
    if (moving !== null && opts?.replace !== true) {
      moved = currentEntry()
      watch(WAIT_MS)
    }
    // ルーターが場所を替え終える前に頼まれた移動（待たせてある）を、ここで行う。
    runWaiting()
    return done
  }
  made.navigate = ((to: unknown, opts?: { replace?: boolean }) => {
    if (typeof to === 'number') {
      // 同じ 1 件から同じ数だけ動く頼みが、まだ着いていない（名指しできないブラウザーで「戻る」を 2 回）。重ねると 2 つ戻る（U-01）。
      if (moving !== null && moved === null && moving.by === to && sameEntry(moving.from, currentEntry())) {
        return Promise.resolve()
      }
      beginMove(null, to)
      return real(to)
    }
    const adds = opts?.replace !== true
    // 待っている「戻る」より先に移ると、押した順が入れ替わる。
    if (!overdue && (returning() || (adds && waiting.length > 0))) {
      // 行き先は、頼まれた時の場所から決めておく。
      const target = to === null ? to : resolvePath(to as unknown as string, made.state.location.pathname)
      // 書きかえは今の 1 件に行うものなので、先に待っている「足す」より前に入れる（あとに行うと、足した 1 件をつぶす）。
      const next = waiting.findIndex((w) => w.kind === 'add')
      wait(() => void move(target, opts), adds ? 'add' : 'swap', adds || next < 0 ? undefined : next)
      return Promise.resolve()
    }
    return move(to, opts)
  }) as typeof made.navigate
  return made
}
