// つなぎっぱなしの通信（WebSocket：ウェブソケット）の線を 1 本持ち、切れたらつなぎ直す
// （機能定義書の「2.1 すぐ届く仕組み」）。
//
// 線で受け取るのは「知らせ」だけ。メッセージの中身は、知らせを受けた画面が、今までの読み方で取り直す（Q-36）。
// この画面から線に送るものはない。

import { UNAUTHENTICATED_EVENT } from '../api/client.ts'

// 画面の部品に渡す知らせ。
//   resync：開いている会話を取り直す（つながった・サーバーが「何か変わったかもしれない」と言った）。
//     reconnected は、つなぎ直した時（最初のつなぎに失敗してからの時も）だけ付く。切れている間に出した読みは、
//     返事がもう来ないことがあるので、受けた画面が捨てて読み直す（Q-654）。サーバーが送る resync には付けない。
//   message：会話に新しいメッセージが入った
//   channels：ワークスペースの、チャンネルの一覧か人数が変わった（作った・削除した・入った・抜けた・招待した）
//   members：ワークスペースの、メンバーかオーナーが変わった（キック・やめる・譲る。Q-84）
export type RealtimeEvent =
  | { type: 'resync'; reconnected?: true }
  | { type: 'message'; workspaceId: number; conversationId: number; seq: number }
  // 会話のメッセージが編集・削除された。change は、進んだ「変わった回数」の番号（Q-93）。
  | { type: 'message_changed'; workspaceId: number; conversationId: number; change: number }
  | { type: 'channels'; workspaceId: number }
  | { type: 'members'; workspaceId: number }
  // 本人が、ほかのタブ・端末で会話を既読にした（F-41。Q-157）。seq は、読んだ通し番号。
  | { type: 'read'; workspaceId: number; conversationId: number; seq: number }
  // 本人宛てのメンション・DM が届いた（F-42「ブラウザの通知」。Q-165）。中身つきの、ただ 1 つの知らせ。
  | { type: 'notify'; workspaceId: number; conversationId: number; notify: NotifyContent }
  // ある人のプロフィールが変わった（F-03。Q-199）。画面は、その人を名簿に持っていれば、その人だけ読み直す。
  | { type: 'profile'; userId: number }

// つなぎ直した合図か（読んでいる途中の読みを、捨ててよいか）。
export function isReconnect(event: RealtimeEvent): boolean {
  return event.type === 'resync' && event.reconnected === true
}

// ブラウザの通知に出す中身（サーバーの realtime.NotifyPayload と同じ）。
export type NotifyContent = {
  messageId: number
  // 返信なら親の番号（押したらスレッドも開く）。本流なら null。
  parentId: number | null
  conversationKind: 'channel' | 'dm'
  // チャンネルの名前。DM なら相手（書いた人）の表示名。
  conversationName: string
  senderName: string
  text: string
  reason: 'mention' | 'channel' | 'dm'
}

function parseNotifyContent(v: unknown): NotifyContent | null {
  if (!isRecord(v)) {
    return null
  }
  const kind = v.conversation_kind
  const reason = v.reason
  if (
    !isId(v.message_id) ||
    (v.parent_id !== undefined && !isId(v.parent_id)) ||
    (kind !== 'channel' && kind !== 'dm') ||
    typeof v.conversation_name !== 'string' ||
    typeof v.sender_name !== 'string' ||
    typeof v.text !== 'string' ||
    (reason !== 'mention' && reason !== 'channel' && reason !== 'dm')
  ) {
    return null
  }
  return {
    messageId: v.message_id,
    parentId: isId(v.parent_id) ? v.parent_id : null,
    conversationKind: kind,
    conversationName: v.conversation_name,
    senderName: v.sender_name,
    text: v.text,
    reason,
  }
}

// 線の状態。
//   connecting：最初につないでいる途中（帯は出さない）
//   open：つながっている
//   reconnecting：切れて、つなぎ直している（黄色い帯を出す）
//   tooMany：同じ人のタブが多すぎて断られた。つなぎ直しは続ける（ほかのタブを閉じれば、つながる）。帯の文だけが違う
export type RealtimeStatus = 'connecting' | 'open' | 'reconnecting' | 'tooMany'

// つなぎ直すまでに待つ長さの目安。失敗が続くたびに、次の段へ進む（最後の段が上限）。
// すぐに何度もつなぎに行くと、サーバーが立ち上がり直した瞬間に、全員が一度に押し寄せる。
export const RECONNECT_STEPS_MS = [1000, 2000, 4000, 8000, 16000, 30000]
// つなぎ始めてから、hello が届くまで待つ長さ。こえたら、つながらなかったものとして、つなぎ直す。
export const HELLO_TIMEOUT_MS = 20_000
// つながったあと、何も届かないまま待つ長さ。サーバーは 10 秒ごとに ping を送るので、1 回逃しても、次の 1 回（20 秒）が届けば間に合う長さにする。
// これだけ何も来なければ、「つながっているように見えて、じつは切れている」ものとして扱う。
export const SILENCE_TIMEOUT_MS = 25_000

// サーバーが線を閉じるときの番号（サーバーの httpapi/realtime.go と同じ）。
const CLOSE_UNAUTHENTICATED = 4401 // ログインしていない・ログアウトした
const CLOSE_USER_CHANGED = 4409 // ログインしている人が、この画面の人と違う（C-11）
const CLOSE_TOO_MANY = 4429 // 同じ人の線が多すぎる（1 人 30 本まで）

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0
}

// サーバーから届いた文字を読む。形の違うものは null（サーバーを信じきらず、ここで確かめる）。
type ServerEvent = { type: 'hello' } | { type: 'ping' } | RealtimeEvent

function parseServerEvent(raw: unknown): ServerEvent | null {
  if (typeof raw !== 'string') {
    return null
  }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(data)) {
    return null
  }
  switch (data.type) {
    case 'hello':
      return { type: 'hello' }
    case 'ping':
      return { type: 'ping' }
    case 'resync':
      return { type: 'resync' }
    case 'message':
      if (!isId(data.workspace_id) || !isId(data.conversation_id) || !isId(data.seq)) {
        return null
      }
      return { type: 'message', workspaceId: data.workspace_id, conversationId: data.conversation_id, seq: data.seq }
    case 'message_changed':
      if (!isId(data.workspace_id) || !isId(data.conversation_id) || !isId(data.change)) {
        return null
      }
      return {
        type: 'message_changed',
        workspaceId: data.workspace_id,
        conversationId: data.conversation_id,
        change: data.change,
      }
    case 'channels':
      if (!isId(data.workspace_id)) {
        return null
      }
      return { type: 'channels', workspaceId: data.workspace_id }
    case 'members':
      if (!isId(data.workspace_id)) {
        return null
      }
      return { type: 'members', workspaceId: data.workspace_id }
    case 'read':
      if (!isId(data.workspace_id) || !isId(data.conversation_id) || !isId(data.seq)) {
        return null
      }
      return { type: 'read', workspaceId: data.workspace_id, conversationId: data.conversation_id, seq: data.seq }
    case 'notify': {
      const notify = parseNotifyContent(data.notify)
      if (!isId(data.workspace_id) || !isId(data.conversation_id) || notify === null) {
        return null
      }
      return { type: 'notify', workspaceId: data.workspace_id, conversationId: data.conversation_id, notify }
    }
    case 'profile':
      if (!isId(data.user_id)) {
        return null
      }
      return { type: 'profile', userId: data.user_id }
    default:
      return null
  }
}

// つなぐ先。ページと同じ場所の /ws。ページが https なら、線も暗号つき（wss）にする。
// user は「この画面は、この人のつもり」という番号。サーバーが、ログインの札の人と比べる（C-11）。
// 普通の呼び出しではヘッダーに入れているが、ブラウザの WebSocket はヘッダーを足せないので、URL に入れる。
export function realtimeUrl(userId: number): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${window.location.host}/ws?user=${userId}`
}

// つなぎ始める。返る関数を呼ぶと、止める（線を閉じ、タイマーを全部消す）。
//   onStatus：状態が変わったときだけ呼ぶ（最初の connecting では呼ばない）
//   onEvent：知らせが届いたとき。hello が届いたときは、resync として渡す
export function startRealtime(
  userId: number,
  handlers: { onStatus: (status: RealtimeStatus) => void; onEvent: (event: RealtimeEvent) => void },
): () => void {
  let stopped = false
  let status: RealtimeStatus = 'connecting'
  // 今使っている線。つなぎ直しを待っている間は null。
  let socket: WebSocket | null = null
  // 今の線で、hello がもう届いたか。
  let helloed = false
  // 続けて失敗した回数（待つ長さの段を決める）。
  let failures = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let silenceTimer: ReturnType<typeof setTimeout> | null = null

  function setStatus(next: RealtimeStatus) {
    if (status !== next) {
      status = next
      handlers.onStatus(next)
    }
  }

  function clearSilenceTimer() {
    if (silenceTimer !== null) {
      clearTimeout(silenceTimer)
      silenceTimer = null
    }
  }

  // 今の線を手放す。手放した線から、あとで合図（閉じた・知らせ）が届いても、何もしないようにする。
  function release(ws: WebSocket) {
    ws.onopen = null
    ws.onmessage = null
    ws.onclose = null
    ws.onerror = null
    if (socket === ws) {
      socket = null
    }
    clearSilenceTimer()
  }

  // 少し待ってから、つなぎ直す。待っている間の状態は next（切れた・タブが多すぎる）。
  function scheduleReconnect(next: 'reconnecting' | 'tooMany' = 'reconnecting') {
    if (stopped || reconnectTimer !== null) {
      return
    }
    setStatus(next)
    const base = RECONNECT_STEPS_MS[Math.min(failures, RECONNECT_STEPS_MS.length - 1)]
    failures += 1
    // 目安の 50〜100% の間で、毎回ばらつかせる（全員が同じ瞬間につなぎに来ないように）。
    const wait = base * (0.5 + Math.random() * 0.5)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, wait)
  }

  // 何も届かないまま、決めた長さがたった。この線をあきらめて、つなぎ直す。
  function giveUp(ws: WebSocket) {
    release(ws)
    try {
      ws.close()
    } catch {
      // 閉じられなくても、もうこの線は使わない。
    }
    scheduleReconnect()
  }

  function armSilenceTimer(ws: WebSocket, ms: number) {
    clearSilenceTimer()
    silenceTimer = setTimeout(() => giveUp(ws), ms)
  }

  function connect() {
    if (stopped || socket !== null) {
      return
    }
    let ws: WebSocket
    try {
      ws = new WebSocket(realtimeUrl(userId))
    } catch {
      // 線を作れなかった（古いブラウザ・ブラウザの設定で止められている）。間を空けて、もう一度試す。
      scheduleReconnect()
      return
    }
    socket = ws
    helloed = false
    armSilenceTimer(ws, HELLO_TIMEOUT_MS)

    ws.onmessage = (message) => {
      if (socket !== ws) {
        return
      }
      const event = parseServerEvent(message.data)
      if (event === null) {
        // 形の違う知らせは、使わない。
        return
      }
      if (event.type === 'hello') {
        // つながった。サーバーは、この線を登録してから hello を送る。
        // ここで取り直せば、切れていた間の分は取り直しで、このあとの分は知らせで、もれなく届く。
        helloed = true
        failures = 0
        armSilenceTimer(ws, SILENCE_TIMEOUT_MS)
        // 状態を「つながっている」に変える前に見る（変えたあとでは、つなぎ直しかどうかが分からない）。
        // タブが多すぎて断られていた間も、知らせは届いていないので、つなぎ直しに入れる。
        const reconnected = status === 'reconnecting' || status === 'tooMany'
        setStatus('open')
        handlers.onEvent(reconnected ? { type: 'resync', reconnected: true } : { type: 'resync' })
        return
      }
      if (!helloed) {
        // hello の前に届いたものは、使わない（つながったと決める合図は、hello だけ）。
        return
      }
      // 何か届いた。線は生きている。
      armSilenceTimer(ws, SILENCE_TIMEOUT_MS)
      if (event.type === 'ping') {
        return
      }
      handlers.onEvent(event)
    }

    ws.onclose = (close) => {
      if (socket !== ws) {
        return
      }
      release(ws)
      if (close.code === CLOSE_UNAUTHENTICATED || close.code === CLOSE_USER_CHANGED) {
        // サーバーが「ログインしていない」「人が違う」と言って閉じた。ログインの状態を確かめ直してもらう
        // （ほかのタブでログアウトした・別の人でログインし直した）。本当に変わっていれば、
        // 外側がこの線ごと作り直す。変わっていなければ、下のつなぎ直しで元に戻る。
        window.dispatchEvent(new Event(UNAUTHENTICATED_EVENT))
      }
      scheduleReconnect(close.code === CLOSE_TOO_MANY ? 'tooMany' : 'reconnecting')
    }
    // 失敗の合図（error）のあとには、必ず「閉じた」（close）が届く。つなぎ直しは、そちらで行う。
    ws.onerror = () => {}
  }

  // 待たずに、今すぐつなぐ（通信が戻った・タブに戻ってきた）。待っている最中でなければ、何もしない。
  function connectNow() {
    if (stopped || reconnectTimer === null) {
      return
    }
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    connect()
  }
  function onVisible() {
    if (document.visibilityState === 'visible') {
      connectNow()
    }
  }
  window.addEventListener('online', connectNow)
  document.addEventListener('visibilitychange', onVisible)

  connect()

  return () => {
    stopped = true
    window.removeEventListener('online', connectNow)
    document.removeEventListener('visibilitychange', onVisible)
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    const ws = socket
    if (ws !== null) {
      release(ws)
      try {
        ws.close()
      } catch {
        // 閉じられなくても、もうこの線は使わない。
      }
    }
    clearSilenceTimer()
  }
}
