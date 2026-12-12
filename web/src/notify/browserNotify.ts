// ブラウザの通知（F-42「ブラウザの通知」「許可」「オフにする」。画面設計書 S-08「ブラウザの通知」）。
//
// オン・オフは、このブラウザに、人ごとに覚える（Q-174）。ブラウザの許可は、アプリから取り消せないため。
// 出すのは「ブラウザが許可している」かつ「この人がアプリでオンにした」ときだけ。
// （同じブラウザで別の人がオンにしていても、自分でオンにしていない人には出さない。）
import type { NotifyContent } from '../realtime/connection.ts'

// 設定の画面に出す、今の状態（S-08 の表の 4 つ）。
//   unsupported：通知に対応していないブラウザ
//   off：まだ聞いていない・アプリでオフにした
//   on：許可されていて、オン
//   denied：ブラウザに断られている
export type NotifyState = 'unsupported' | 'off' | 'on' | 'denied'

const prefKey = (userId: number) => `raisechat.notify.on.${userId}`
const shownKey = (userId: number) => `raisechat.notify.shown.${userId}`
// 出したメッセージの番号を、いくつまで覚えるか（古いものから忘れる）。
const SHOWN_LIMIT = 200

export function notifySupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window
}

function readPref(userId: number): boolean {
  try {
    return window.localStorage.getItem(prefKey(userId)) === '1'
  } catch {
    // 覚えておく場所が使えない（ブラウザの設定）。オンにしていないものとして扱う。
    return false
  }
}

// オン・オフを覚える。覚えられなかったら false（画面でそのことを出す）。
export function writeNotifyPref(userId: number, on: boolean): boolean {
  try {
    if (on) {
      window.localStorage.setItem(prefKey(userId), '1')
    } else {
      window.localStorage.removeItem(prefKey(userId))
    }
    return true
  } catch {
    return false
  }
}

export function readNotifyState(userId: number): NotifyState {
  if (!notifySupported()) {
    return 'unsupported'
  }
  const permission = Notification.permission
  if (permission === 'denied') {
    return 'denied'
  }
  if (permission === 'granted' && readPref(userId)) {
    return 'on'
  }
  return 'off'
}

// 「通知をオンにする」を押したとき。まだ聞いていなければ、ブラウザが許可を聞く。
//   on：オンにした
//   denied：断られた
//   dismissed：聞く窓を閉じた（決めなかった）
//   unsupported：通知に対応していない
//   unsaved：許可はされたが、オンを覚えられなかった
export async function turnNotifyOn(userId: number): Promise<'on' | 'denied' | 'dismissed' | 'unsupported' | 'unsaved'> {
  if (!notifySupported()) {
    return 'unsupported'
  }
  let permission = Notification.permission
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission()
    } catch {
      // 聞けなかった。決まらなかったものとして扱う（もう一度押せば、もう一度聞く）。
      return 'dismissed'
    }
  }
  if (permission === 'denied') {
    return 'denied'
  }
  if (permission !== 'granted') {
    return 'dismissed'
  }
  return writeNotifyPref(userId, true) ? 'on' : 'unsaved'
}

// 出したメッセージの番号を読む・足す。覚える場所が使えなければ、読むのは空、足すのは何もしない。
function readShown(userId: number): number[] {
  try {
    const raw = window.localStorage.getItem(shownKey(userId))
    const data: unknown = raw === null ? [] : JSON.parse(raw)
    return Array.isArray(data) ? data.filter((v): v is number => typeof v === 'number') : []
  } catch {
    return []
  }
}

function addShown(userId: number, messageId: number) {
  const next = [...readShown(userId), messageId].slice(-SHOWN_LIMIT)
  try {
    window.localStorage.setItem(shownKey(userId), JSON.stringify(next))
  } catch {
    // 覚えられなくても、名札（tag）が同じなので、ブラウザが 1 つにまとめる。
  }
}

// 通知の見出しと本文。DM は相手の名前だけ、チャンネルは「名前（#チャンネル）」。
export function notifyTitle(content: NotifyContent): string {
  return content.conversationKind === 'dm'
    ? content.senderName
    : `${content.senderName}（#${content.conversationName}）`
}

// 1 つのメッセージの通知を、ブラウザの中で 1 回だけ出す（Q-173）。
// 見られていないタブが 2 つ以上あっても、Web Locks（タブどうしの順番待ちの札）で 1 つずつ入り、
// 出したメッセージの番号を覚えて、あとのタブは出さない。出したら、その通知を返す（出さなければ null）。
export async function showNotifyOnce(
  userId: number,
  content: NotifyContent,
  shouldShow: () => boolean,
): Promise<Notification | null> {
  const run = (): Notification | null => {
    // 順番を待っている間に、オフにした・タブを見始めたかもしれないので、札を取ってから確かめる。
    if (!shouldShow() || readShown(userId).includes(content.messageId)) {
      return null
    }
    addShown(userId, content.messageId)
    try {
      return new Notification(notifyTitle(content), {
        body: content.text,
        // 同じメッセージの通知は、ブラウザが 1 つにまとめる（念のため）。
        tag: `raisechat-message-${content.messageId}`,
      })
    } catch {
      // 出せないブラウザ（スマホの一部は、ページからは出せない）。アプリの中の印で分かる。
      return null
    }
  }
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (locks === undefined || typeof locks.request !== 'function') {
    return run()
  }
  try {
    return await locks.request(`raisechat-notify-${userId}`, () => run())
  } catch {
    return run()
  }
}
