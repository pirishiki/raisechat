import { request, type ApiResult } from './client.ts'
import { convertResult, isId, isRecord, toList } from './workspaces.ts'

// メッセージ 1 つ。
export type Message = {
  id: number
  // 会話の中の通し番号。並びは、この番号で決める。
  seq: number
  userId: number
  // 書いた人の、今の表示名。
  userDisplayName: string
  body: string
  // 書いた時刻（ISO の形の文字）。
  createdAt: string
  // 送ったときの合言葉。サーバーは、見ている本人が書いたメッセージにだけ付ける（Q-40）。
  // 「送っている途中の薄いメッセージ」と同じ送信かどうかを、これで見分ける。
  clientKey?: string
}

// 読んだメッセージのひとまとまり。messages は、いつも古い順。
export type MessagePage = {
  messages: Message[]
  // これより古いメッセージが、まだあるか（開いたとき・古い分を読んだとき）。
  hasOlder: boolean
  // これより新しいメッセージが、まだあるか（新しい分を取り直したとき）。
  hasNewer: boolean
}

function toMessage(v: unknown): Message | null {
  if (
    !isRecord(v) ||
    !isId(v.id) ||
    !isId(v.seq) ||
    !isRecord(v.user) ||
    !isId(v.user.id) ||
    typeof v.user.display_name !== 'string' ||
    typeof v.body !== 'string' ||
    typeof v.created_at !== 'string' ||
    // 時刻として読めない文字は、形の違う返事として扱う（画面に「Invalid Date」と出さない）。
    Number.isNaN(Date.parse(v.created_at))
  ) {
    return null
  }
  return {
    id: v.id,
    seq: v.seq,
    userId: v.user.id,
    userDisplayName: v.user.display_name,
    body: v.body,
    createdAt: v.created_at,
    // 合言葉は、あれば使う。形が違うもの（文字でない）は、付いていないものとして扱う。
    ...(typeof v.client_key === 'string' && v.client_key !== '' ? { clientKey: v.client_key } : {}),
  }
}

function toPage(data: unknown): MessagePage | null {
  if (!isRecord(data) || typeof data.has_older !== 'boolean' || typeof data.has_newer !== 'boolean') {
    return null
  }
  const messages = toList(data.messages, toMessage)
  if (messages === null) {
    return null
  }
  return { messages, hasOlder: data.has_older, hasNewer: data.has_newer }
}

function messagesPath(workspaceId: number, conversationId: number): string {
  return `/api/workspaces/${workspaceId}/conversations/${conversationId}/messages`
}

// どこを読むか。
//   latest：新しい 50 件（開いたとき）
//   before：通し番号 seq より古い 50 件（上にスクロールしたとき）
//   after：通し番号 seq より新しい分を、古いほうから 50 件まで（新しい分の取り直し。0 は「最初から」）
export type MessageRange = { kind: 'latest' } | { kind: 'before'; seq: number } | { kind: 'after'; seq: number }

// 会話のメッセージを聞く（F-11）。
export async function fetchMessages(
  workspaceId: number,
  conversationId: number,
  range: MessageRange,
  signal?: AbortSignal,
): Promise<ApiResult<MessagePage>> {
  const query = range.kind === 'latest' ? '' : `?${range.kind}=${range.seq}`
  const result = await request<unknown>('GET', messagesPath(workspaceId, conversationId) + query, undefined, signal)
  return convertResult(result, toPage)
}

// メッセージを送る（F-11）。clientKey は、同じ送信が 2 回届いても 1 つしか入れないための合言葉。
export async function sendMessage(
  workspaceId: number,
  conversationId: number,
  body: string,
  clientKey: string,
): Promise<ApiResult<Message>> {
  const result = await request<unknown>('POST', messagesPath(workspaceId, conversationId), {
    body,
    client_key: clientKey,
  })
  return convertResult(result, (data) => (isRecord(data) ? toMessage(data.message) : null))
}
