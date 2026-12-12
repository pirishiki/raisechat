// このアプリのどれかのタブが「見られている」かを、タブどうしで知らせ合う（F-42「タブが 2 つ以上のとき」。Q-173）。
//
// 「見られている」は、既読と同じく、タブが見えていて窓にフォーカスがあること（Q-152）。
// 見られているタブは、BroadcastChannel（同じサイトのタブどうしの連絡の線）で、少しごとに「見られている」と送る（心拍）。
// ほかのタブは、届いた心拍を期限つきで覚える。タブが急に閉じられて「見られていない」を送れなくても、期限が切れれば忘れる。
// 心拍に人の情報は入れない（ログインの前の画面のタブ＝招待の画面なども、見られていれば知らせる）。

// 心拍を送る間隔と、届いた心拍を覚えておく長さ。間隔の 2 回分より長くして、1 回遅れても忘れないようにする。
export const WATCH_HEARTBEAT_MS = 2000
export const WATCH_EXPIRE_MS = 5000

const CHANNEL_NAME = 'raisechat-tab-watch'

type WatchMessage = { tab: string; watched: boolean }

function isWatchMessage(v: unknown): v is WatchMessage {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as WatchMessage).tab === 'string' &&
    typeof (v as WatchMessage).watched === 'boolean'
  )
}

// このタブが、今見られているか。
export function thisTabWatched(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus()
}

// ほかのタブの心拍の期限（タブの名札 → 期限の時刻）。
const others = new Map<string, number>()
let running = 0
let stopBoard: (() => void) | null = null

// 知らせ合いを始める。返る関数で止める。何度呼んでも線は 1 本（最後の 1 つが止めたときに閉じる）。
export function startTabWatch(): () => void {
  running += 1
  if (running === 1) {
    stopBoard = openBoard()
  }
  let stopped = false
  return () => {
    if (stopped) {
      return
    }
    stopped = true
    running -= 1
    if (running === 0 && stopBoard !== null) {
      stopBoard()
      stopBoard = null
    }
  }
}

function openBoard(): () => void {
  if (typeof BroadcastChannel === 'undefined') {
    // 古いブラウザ。ほかのタブのことは分からないので、このタブのことだけで決める。
    return () => {}
  }
  const tab = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  const channel = new BroadcastChannel(CHANNEL_NAME)
  let last = false

  function post(watched: boolean) {
    try {
      channel.postMessage({ tab, watched } satisfies WatchMessage)
    } catch {
      // 送れなくても、ほかのタブが通知を出しすぎるだけ（このタブの動きは変わらない）。
    }
  }

  // 見られているかが変わったら、すぐ送る。見られている間は、心拍も送る。
  function check() {
    const now = thisTabWatched()
    if (now !== last || now) {
      post(now)
    }
    last = now
  }

  channel.onmessage = (event: MessageEvent) => {
    const data: unknown = event.data
    if (!isWatchMessage(data) || data.tab === tab) {
      return
    }
    if (data.watched) {
      others.set(data.tab, Date.now() + WATCH_EXPIRE_MS)
    } else {
      others.delete(data.tab)
    }
  }

  const onChange = () => check()
  // タブを閉じる・別のページへ移るときは、「見られていない」を送ってから離れる。
  const onLeave = () => post(false)
  document.addEventListener('visibilitychange', onChange)
  window.addEventListener('focus', onChange)
  window.addEventListener('blur', onChange)
  window.addEventListener('pagehide', onLeave)
  const timer = setInterval(() => {
    if (thisTabWatched()) {
      post(true)
      last = true
    } else if (last) {
      // フォーカスが外れた合図を受け取りそこねた場合も、ここで「見られていない」を送る。
      post(false)
      last = false
    }
  }, WATCH_HEARTBEAT_MS)
  check()

  return () => {
    clearInterval(timer)
    document.removeEventListener('visibilitychange', onChange)
    window.removeEventListener('focus', onChange)
    window.removeEventListener('blur', onChange)
    window.removeEventListener('pagehide', onLeave)
    post(false)
    channel.onmessage = null
    channel.close()
    others.clear()
  }
}

// このアプリのどれかのタブ（このタブも含む）が、今見られているか。
export function anyTabWatched(): boolean {
  if (thisTabWatched()) {
    return true
  }
  const now = Date.now()
  for (const [tab, expires] of others) {
    if (expires > now) {
      return true
    }
    others.delete(tab)
  }
  return false
}
