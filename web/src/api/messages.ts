import { toAttachments, type Attachment } from './attachments.ts'
import { findMentions } from '../lib/mentions.ts'
import { request, type ApiResult } from './client.ts'
import { convertResult, isId, isRecord, toDmPartner, toList, type DmPartner } from './workspaces.ts'

// メッセージ 1 つ。
export type Message = {
  id: number
  // 会話の中の通し番号。並びは、この番号で決める。
  seq: number
  userId: number
  // 書いた人の、今の表示名。
  userDisplayName: string
  // 書いた人のユーザー ID（表示名を押して出す小さい札の「@〇〇」。F-12）。届かないとき（かたまり 11 より前の形）は空。
  userLoginId: string
  body: string
  // 書いた時刻（ISO の形の文字）。
  createdAt: string
  // 送ったときの合言葉。サーバーは、見ている本人が書いたメッセージにだけ付ける（Q-40）。
  // 「送っている途中の薄いメッセージ」と同じ送信かどうかを、これで見分ける。
  clientKey?: string
  // 編集した時刻（ISO の形の文字）。編集していなければ null（あれば「（編集済み）」と出す）。
  editedAt: string | null
  // 最後に編集・削除したときの、会話の「変わった回数」の番号。一度も変えていなければ 0（Q-93）。
  // 編集を始めたときのこの数を「版」として、保存のときに送る（Q-94）。
  changeSeq: number
  // 消されたメッセージか（本文は空）。本流の一覧では、消されていない返信が残っている親だけが true で入る（F-14）。
  deleted: boolean
  // スレッドの親の番号。本流のメッセージは null（F-14）。
  parentId: number | null
  // 消されていない返信の数（本流のメッセージだけ。Q-113）。
  replyCount: number
  // 消されていない返信のうち、一番新しいものの書いた時刻（ISO の形の文字）。返信がなければ null。
  lastReplyAt: string | null
  // 付いた絵文字（最初に付けられた順。F-17）。届かないとき（かたまり 10 より前の形）は空。
  reactions: Reaction[]
  // 付いた画像・動画（付けた順。F-16）。届かないとき（かたまり 14 より前の形）は空。
  attachments: Attachment[]
  // 名前で呼ばれた宛先（F-18）。本文の「@ユーザー ID」のうち、ここにあって active な人だけを「@表示名」で色をつけて出す。
  // 届かないとき（かたまり 13 より前の形）は空。
  mentions: MentionUser[]
  // @channel を使ったか（チャンネルの本流のメッセージだけ。A-04）。
  mentionsChannel: boolean
  // 消されていない返信に、見ている人宛てのメンションがあるか（本流のメッセージだけ。Q-167）。
  replyMentionsMe: boolean
}

// メッセージの宛先 1 人（F-18）。active は、今そのワークスペースのメンバーか。
export type MentionUser = {
  id: number
  loginId: string
  displayName: string
  active: boolean
}

// メッセージに付いた絵文字 1 種類（F-17）。
export type Reaction = {
  emoji: string
  count: number
  // 見ている人が付けているか。
  mine: boolean
  // 付けた人（付けた順に 10 人まで。Q-144）。
  users: { id: number; displayName: string }[]
}

// 読んだメッセージのひとまとまり。messages は、いつも古い順。
export type MessagePage = {
  messages: Message[]
  // これより古いメッセージが、まだあるか（開いたとき・古い分を読んだとき）。
  hasOlder: boolean
  // これより新しいメッセージが、まだあるか（新しい分を取り直したとき）。
  hasNewer: boolean
  // 読んだ瞬間の、会話の「変わった回数」の番号（Q-93）。返事に入っていないとき（かたまり 7 より前の形）は null。
  // null のあいだ、画面は変わったものを聞かない（どこから聞けばよいかが分からないため）。
  lastChange: number | null
  // 読んだ瞬間の、会話の一番新しい通し番号（返信も入る。Q-153）。返事に入っていないとき（かたまり 12 より前の形）は null。
  // null のあいだ、この読み込みを「ここまで出し終えた」には使わない（既読にしない）。
  lastSeq: number | null
  // 開いたときの読み込みでだけ届く、自分の「どこまで読んだか」（「ここから未読」の線。Q-159）。
  // 会話に入っていない（未読を数えない）とき・ほかの読み方では null。
  readSeq: number | null
  // DM の相手（開いたときの読み込みで、DM のときだけ届く。チャンネル・届かないときは null）。
  // 一覧の列にまだない DM を URL で開いたときに、見出しと入力欄の場所を出すのに使う（Q-127）。
  dmPartner: DmPartner | null
}

// 0 以上の、安全に扱える整数か。
function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function toReaction(v: unknown): Reaction | null {
  if (!isRecord(v) || typeof v.emoji !== 'string' || v.emoji === '' || !isId(v.count) || typeof v.mine !== 'boolean') {
    return null
  }
  const users = toList(v.users, (u) =>
    isRecord(u) && isId(u.id) && typeof u.display_name === 'string' ? { id: u.id, displayName: u.display_name } : null,
  )
  if (users === null) {
    return null
  }
  return { emoji: v.emoji, count: v.count, mine: v.mine, users }
}

function toMentionUser(v: unknown): MentionUser | null {
  if (
    !isRecord(v) ||
    !isId(v.id) ||
    typeof v.login_id !== 'string' ||
    typeof v.display_name !== 'string' ||
    typeof v.active !== 'boolean'
  ) {
    return null
  }
  return { id: v.id, loginId: v.login_id, displayName: v.display_name, active: v.active }
}

export function toMessage(v: unknown): Message | null {
  // リアクションは、ないとき（かたまり 10 より前の形）は「付いていない」と読む。あって形が違うときは断る。
  const reactions = isRecord(v) && v.reactions !== undefined ? toList(v.reactions, toReaction) : []
  if (reactions === null) {
    return null
  }
  // メンションも、ないとき（かたまり 13 より前の形）は「宛先なし」と読む。あって形が違うときは断る。
  const mentions = isRecord(v) && v.mentions !== undefined ? toList(v.mentions, toMentionUser) : []
  if (mentions === null) {
    return null
  }
  if (
    isRecord(v) &&
    (!(v.mentions_channel === undefined || typeof v.mentions_channel === 'boolean') ||
      !(v.reply_mentions_me === undefined || typeof v.reply_mentions_me === 'boolean'))
  ) {
    return null
  }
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
    Number.isNaN(Date.parse(v.created_at)) ||
    // 編集・削除の項目は、ないとき（かたまり 7 より前の形）は「変えていない」と読む。あって形が違うときは断る。
    !(
      v.edited_at === undefined ||
      v.edited_at === null ||
      (typeof v.edited_at === 'string' && !Number.isNaN(Date.parse(v.edited_at)))
    ) ||
    !(v.change_seq === undefined || isCount(v.change_seq)) ||
    !(v.deleted === undefined || typeof v.deleted === 'boolean') ||
    // スレッドの項目も、ないとき（かたまり 8 より前の形）は「本流・返信なし」と読む。あって形が違うときは断る。
    !(v.parent_id === undefined || v.parent_id === null || isId(v.parent_id)) ||
    !(v.reply_count === undefined || isCount(v.reply_count)) ||
    !(
      v.last_reply_at === undefined ||
      v.last_reply_at === null ||
      (typeof v.last_reply_at === 'string' && !Number.isNaN(Date.parse(v.last_reply_at)))
    )
  ) {
    return null
  }
  return {
    id: v.id,
    seq: v.seq,
    userId: v.user.id,
    userDisplayName: v.user.display_name,
    userLoginId: typeof v.user.login_id === 'string' ? v.user.login_id : '',
    body: v.body,
    createdAt: v.created_at,
    editedAt: typeof v.edited_at === 'string' ? v.edited_at : null,
    changeSeq: isCount(v.change_seq) ? v.change_seq : 0,
    deleted: v.deleted === true,
    parentId: isId(v.parent_id) ? v.parent_id : null,
    replyCount: isCount(v.reply_count) ? v.reply_count : 0,
    lastReplyAt: typeof v.last_reply_at === 'string' ? v.last_reply_at : null,
    reactions,
    attachments: isRecord(v) ? toAttachments(v.attachments) : [],
    mentions,
    mentionsChannel: v.mentions_channel === true,
    replyMentionsMe: v.reply_mentions_me === true,
    // 合言葉は、あれば使う。形が違うもの（文字でない）は、付いていないものとして扱う。
    ...(typeof v.client_key === 'string' && v.client_key !== '' ? { clientKey: v.client_key } : {}),
  }
}

function toPage(data: unknown): MessagePage | null {
  if (
    !isRecord(data) ||
    typeof data.has_older !== 'boolean' ||
    typeof data.has_newer !== 'boolean' ||
    !(data.last_change === undefined || isCount(data.last_change)) ||
    !(data.last_seq === undefined || isCount(data.last_seq)) ||
    !(data.read_seq === undefined || isCount(data.read_seq))
  ) {
    return null
  }
  const messages = toList(data.messages, toMessage)
  // DM の相手は、ないときは null。あって形が違うときは、形の違う返事として断る。
  const dmPartner = data.dm_partner === undefined ? null : toDmPartner(data.dm_partner)
  if (messages === null || (data.dm_partner !== undefined && dmPartner === null)) {
    return null
  }
  return {
    messages,
    hasOlder: data.has_older,
    hasNewer: data.has_newer,
    lastChange: isCount(data.last_change) ? data.last_change : null,
    lastSeq: isCount(data.last_seq) ? data.last_seq : null,
    readSeq: isCount(data.read_seq) ? data.read_seq : null,
    dmPartner,
  }
}

// 変わったもの（編集・削除）を読んだひとまとまり。messages は、変わった回数の番号の小さい順。
export type ChangePage = {
  messages: Message[]
  // まだ先があるか。返った一番大きい changeSeq から、もう一度聞く。
  hasMore: boolean
  lastChange: number
  // 読んだ瞬間の、会話の一番新しい通し番号（Q-153）。返事に入っていないときは null。
  lastSeq: number | null
}

function toChangePage(data: unknown): ChangePage | null {
  if (
    !isRecord(data) ||
    typeof data.has_more !== 'boolean' ||
    !isCount(data.last_change) ||
    !(data.last_seq === undefined || isCount(data.last_seq))
  ) {
    return null
  }
  const messages = toList(data.messages, toMessage)
  if (messages === null) {
    return null
  }
  return {
    messages,
    hasMore: data.has_more,
    lastChange: data.last_change,
    lastSeq: isCount(data.last_seq) ? data.last_seq : null,
  }
}

function messagesPath(workspaceId: number, conversationId: number): string {
  return `/api/workspaces/${workspaceId}/conversations/${conversationId}/messages`
}

// どこを読むか。
//   latest：新しい 50 件（開いたとき）
//   before：通し番号 seq より古い 50 件（上にスクロールしたとき）
//   after：通し番号 seq より新しい分を、古いほうから 50 件まで（新しい分の取り直し。0 は「最初から」）
//   around：通し番号 seq より小さいもの 25 件と、seq 以上のもの 25 件（検索の結果から移ったとき。Q-214）
export type MessageRange =
  | { kind: 'latest' }
  | { kind: 'before'; seq: number }
  | { kind: 'after'; seq: number }
  | { kind: 'around'; seq: number }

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

// 本文から見つけたメンションの宛先を、送る形にする（F-18・Q-168）。サーバーは、本文にあるか・入っている人かを確かめてから使う。
function mentionFields(body: string): { mentions: string[]; mention_channel: boolean } {
  const found = findMentions(body)
  return { mentions: found.ids, mention_channel: found.channel }
}

// メッセージを送る（F-11）。clientKey は、同じ送信が 2 回届いても 1 つしか入れないための合言葉。
// parentId を付けると、そのメッセージのスレッドへの返信になる（F-14）。
export async function sendMessage(
  workspaceId: number,
  conversationId: number,
  body: string,
  clientKey: string,
  parentId?: number,
  attachmentIds: number[] = [],
): Promise<ApiResult<Message>> {
  const result = await request<unknown>('POST', messagesPath(workspaceId, conversationId), {
    body,
    client_key: clientKey,
    ...(parentId !== undefined ? { parent_id: parentId } : {}),
    // 添付は、あるときだけ付ける（同じ合言葉の送り直しでも、同じ並びを送る。Q-188）。
    ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
    // 宛先は、送るたびに、そのときの本文から見つける（送れなかったメッセージをやり直すときも同じ。Q-168）。
    ...mentionFields(body),
  })
  return convertResult(result, (data) => (isRecord(data) ? toMessage(data.message) : null))
}

// スレッドを読んだひとまとまり（F-14）。parent は親（消されていれば deleted が true）、messages は返信（古い順）。
export type ThreadPage = MessagePage & { parent: Message }

function toThreadPage(data: unknown): ThreadPage | null {
  if (!isRecord(data)) {
    return null
  }
  const page = toPage(data)
  const parent = toMessage(data.parent)
  // 親が返信のことはない（サーバーは見つかりませんで返す）。形の違う返事として扱う。
  if (page === null || parent === null || parent.parentId !== null) {
    return null
  }
  return { ...page, parent }
}

// スレッドの親と返信を聞く（F-14）。range の意味は fetchMessages と同じ（返信の通し番号で数える）。
export async function fetchThread(
  workspaceId: number,
  conversationId: number,
  parentId: number,
  range: MessageRange,
  signal?: AbortSignal,
): Promise<ApiResult<ThreadPage>> {
  const query = range.kind === 'latest' ? '' : `?${range.kind}=${range.seq}`
  const result = await request<unknown>(
    'GET',
    `${messagesPath(workspaceId, conversationId)}/${parentId}/replies${query}`,
    undefined,
    signal,
  )
  return convertResult(result, toThreadPage)
}

// 会話の「変わった回数」の番号 after より後に編集・削除されたメッセージを聞く（Q-93）。
export async function fetchChanges(
  workspaceId: number,
  conversationId: number,
  after: number,
  signal?: AbortSignal,
): Promise<ApiResult<ChangePage>> {
  const result = await request<unknown>(
    'GET',
    `${messagesPath(workspaceId, conversationId)}?changed_after=${after}`,
    undefined,
    signal,
  )
  return convertResult(result, toChangePage)
}

// 会話のメッセージ 1 つを聞く（消されていれば deleted が true）。覚えてある編集中の文のメッセージを確かめるのに使う。
export async function fetchMessage(
  workspaceId: number,
  conversationId: number,
  messageId: number,
  signal?: AbortSignal,
): Promise<ApiResult<Message>> {
  const result = await request<unknown>('GET', `${messagesPath(workspaceId, conversationId)}/${messageId}`, undefined, signal)
  return convertResult(result, (data) => (isRecord(data) ? toMessage(data.message) : null))
}

// 編集の結果。changed は、本当に書き換えたか（本文が同じで何も変えなかったときは false。Q-99）。
export type EditResult = { message: Message; changed: boolean }

// 自分のメッセージの本文を直す（F-13）。base は、編集を始めたときのメッセージの版（changeSeq。Q-94）。
export async function editMessage(
  workspaceId: number,
  conversationId: number,
  messageId: number,
  body: string,
  base: number,
  // 保存したあとの添付の組（Q-187）。省くと、添付に触れない。
  attachmentIds?: number[],
): Promise<ApiResult<EditResult>> {
  const result = await request<unknown>('POST', `${messagesPath(workspaceId, conversationId)}/${messageId}/edit`, {
    body,
    base,
    ...(attachmentIds !== undefined ? { attachment_ids: attachmentIds } : {}),
    ...mentionFields(body),
  })
  return convertResult(result, (data) => {
    if (!isRecord(data) || typeof data.changed !== 'boolean') {
      return null
    }
    const message = toMessage(data.message)
    return message === null ? null : { message, changed: data.changed }
  })
}

// 編集が「ほかの画面で直されています」（edit_conflict）と断られたときの、今のメッセージ。読めなければ null。
export function conflictCurrent(raw: Record<string, unknown> | undefined): Message | null {
  return raw === undefined ? null : toMessage(raw.current)
}

// リアクションの結果。changed は、本当に変えたか（付いているものを付けた・付いていないものを取り消したときは false）。
export type ReactResult = { message: Message; changed: boolean }

// 絵文字を付ける（add が true）か、自分の分を取り消す（F-17）。押したときの状態から決めて送る（Q-142）。
export async function reactToMessage(
  workspaceId: number,
  conversationId: number,
  messageId: number,
  emoji: string,
  add: boolean,
): Promise<ApiResult<ReactResult>> {
  const result = await request<unknown>(
    'POST',
    `${messagesPath(workspaceId, conversationId)}/${messageId}/reactions/${add ? 'add' : 'remove'}`,
    { emoji },
  )
  return convertResult(result, (data) => {
    if (!isRecord(data) || typeof data.changed !== 'boolean') {
      return null
    }
    const message = toMessage(data.message)
    return message === null ? null : { message, changed: data.changed }
  })
}

// メッセージを消す（F-13・A-01）。もう消えていても成功。
export async function deleteMessage(
  workspaceId: number,
  conversationId: number,
  messageId: number,
): Promise<ApiResult<undefined>> {
  const result = await request<unknown>('POST', `${messagesPath(workspaceId, conversationId)}/${messageId}/delete`)
  return result.ok ? { ok: true, data: undefined } : result
}
