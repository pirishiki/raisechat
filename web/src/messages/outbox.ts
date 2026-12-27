// メッセージを 1 つ送り、結果を、ページ全体の知らせで伝える（機能定義書の F-11「送っている間」「送れなかったとき」）。
//
// なぜ、画面の部品の中で送らないか：
//   送った部品は、返事を待っている間に消えることがある（会話を移った・別の場所へ移って戻った）。
//   戻ったときには、同じ会話の新しい部品が出ている。返事は、その新しい部品に届けたい。
//   だから、送る処理は部品の外に置き、結果は「ページ全体の知らせ」で配る。受け取るのは、そのとき出ている部品。
//   出ている部品がなくても、結果は覚える場所（messageDrafts）に書くので、次に開いたときに正しく出る。

import type { ApiError } from '../api/client.ts'
import { sendMessage, type Message } from '../api/messages.ts'
import {
  forgetSentMessage,
  moveThreadDraftToLost,
  readMessageDraft,
  returnPendingToDraft,
  type DraftPlace,
  type PendingSend,
} from '../lib/messageDrafts.ts'
import { MSG_TOO_MANY, composeSlot, restoreAttachments } from '../lib/attachmentUploads.ts'
import { generation, isClosed } from '../lib/tabGuard.ts'

// 使えなくなった添付で送ったときの文（F-16）。
export const ATTACHMENT_UNAVAILABLE_MESSAGE = '送れなかった添付があります。印の付いた添付を外して、もう一度選んでください。'

// 入っていないパブリックチャンネルに送って、断られたときの文（F-22）。
// 会話の列が、「参加し直したら、この理由を消す」ために、同じ文かどうかを見る。
export const NOT_JOINED_MESSAGE = 'このチャンネルに入っていません。送れませんでした。'
// 会話そのものが見つからないと断られたときの文（プライベートチャンネルから外された・ワークスペースをやめた、など）。入り直したら消す。
export const NOT_FOUND_MESSAGE = 'この会話は見つかりません。送れませんでした。'
// DM の相手が、もうワークスペースにいない（F-12・Q-131）。相手が戻ったら、入力欄の下から消す。
export const DM_PARTNER_GONE_MESSAGE = 'この人はワークスペースにいません。送れませんでした。'

// 送った文は届いていて、そのあと消されていた（L-100・Q-687・Q-688）。文は画面に出ていないので、「この文」とは言わない。
export const SENT_THEN_DELETED_MESSAGE = '送った文は、届いたあとに削除されました。'

// 短い時間に送りすぎて断られたときの文（機能定義書の 2.6）。
export const SEND_LIMITED_MESSAGE = '短い時間に送りすぎています。少し待ってから、「もう一度送る」を押してください。'

// 送信の結果の知らせの名前。
export const OUTBOX_EVENT = 'raisechat:outbox'

// 送信の結果。
//   sent：送れた。
//   delivered：書けないので断られたが、同じ送信がもう届いていた（L-139・Q-690）。文も添付も戻さず、理由も出さない（ふつうに送れたのと同じ）。
//              返事に行の中身はないので、受けた画面が一覧を読む。
//   failed：もう一度送れば通るかもしれない失敗（届かない・時間切れ・サーバーの中の失敗）。薄いメッセージは残す。
//           error は、「もう一度送る」が、届いたか分からないまま断られたときの理由（ログイン切れなど。L-139・Q-691）と、
//           送りすぎの理由。どちらも覚えない。
//   returned：直さないと送れない断り。文は、もう書きかけに戻してある。error は、入力欄の下に出す理由。
//             reason は、チャンネルの今の様子が、画面の思っているものと違っていたときに付く
//             （入っていない・削除されていた）。受け取った画面は、チャンネルの一覧を読み直す。
//             返信先（スレッドの親）が消えていた・見つからなかったときは、parent_deleted・parent_not_found が付く。
//             このときの文は、入力欄ではなく「行き場のなくなった文」に移してある（F-14「親が消えたあとの返信」）。
//   gone：届いていたが、もう消されている。文も添付も戻さない（消した文なので）。error は、「もう一度送る」で分かったときの理由。
//         reason は、返事がチャンネルの様子の断りだったときに付く（returned と同じに、受けた画面が一覧を読み直す）。
//         消えたという知らせで先に分かったときは null（ふつうに送れた文が消されたときと同じに、何も言わない）。
export type ChannelReason = 'not_joined' | 'channel_deleted' | 'not_found' | 'dm_partner_gone'
export type ParentReason = 'parent_deleted' | 'parent_not_found'
export type OutboxResult =
  | { kind: 'sent'; message: Message }
  | { kind: 'delivered'; reason: ChannelReason }
  // unreadable：「読めない」と断られた。薄いメッセージに「本文をコピー」を出す（Q-693）。
  | { kind: 'failed'; error?: string; unreadable?: boolean }
  | { kind: 'gone'; error: string | null; reason?: ChannelReason }
  | { kind: 'returned'; error: string; reason?: ChannelReason | ParentReason }

// 会話（チャンネル・DM）の様子が違っていた断りか（外側が、会話の一覧を読み直す）。
// DM の相手がいなくなった（dm_partner_gone）も入れる（一覧の相手の表示を直す。かたまり 11）。
// 返信先の断りは、スレッドの列だけの話なので入れない。
function isChannelReason(reason: ChannelReason | ParentReason | undefined): reason is ChannelReason {
  return reason === 'not_joined' || reason === 'channel_deleted' || reason === 'not_found' || reason === 'dm_partner_gone'
}

// 送信の結果が、会話の様子が違っていた断りだったか（受けた画面が、チャンネルの一覧を読み直す合図）。
export function channelReasonOf(result: OutboxResult): ChannelReason | undefined {
  return 'reason' in result && isChannelReason(result.reason) ? result.reason : undefined
}

// 「入っていない」「見つからない」の断りを、結果に直す。同じ送信がもう届いていたという印があれば、文を戻さない
// （戻すと、入り直してから同じ文をもう 1 つ送ってしまう。L-139・Q-690）。印は、サーバーが断ると決めたあとに確かめて付ける。
function refusedByChannel(err: Extract<ApiError, { kind: 'http' }>, error: string, reason: ChannelReason): OutboxResult {
  if (err.raw?.delivered !== true) {
    return { kind: 'returned', error, reason }
  }
  // 届いたあとに消されていた：「もう一度送る」で分かったときと同じ（Q-687）。
  return err.raw.deleted === true ? { kind: 'gone', error: SENT_THEN_DELETED_MESSAGE, reason } : { kind: 'delivered', reason }
}

export type OutboxDetail = {
  userId: number
  conversationId: number
  // スレッドへの返信なら親の番号。本流なら null。
  parentId: number | null
  clientKey: string
  result: OutboxResult
}

// 送信の知らせが、その場所（本流かスレッド）のものか。
export function isOutboxFor(detail: OutboxDetail, conversationId: number, parentId: number | null): boolean {
  return detail.conversationId === conversationId && detail.parentId === parentId
}

// 今、返事を待っている送信（人の番号と合言葉）。
// 部品が作り直されたとき、覚えてある送信が「まだ返事を待っている」のか「もう待っていない」のかを見分けるのに使う。
// 読み込み直すと空になる（そのときは、もう誰も返事を待っていない）。
const inFlight = new Set<string>()

function flightKey(userId: number, clientKey: string): string {
  return `${userId}:${clientKey}`
}

export function isInFlight(userId: number, clientKey: string): boolean {
  return inFlight.has(flightKey(userId, clientKey))
}

// 「返事を待っている送信」を、全部忘れる。テストが、ページの読み込み直しをまねるために使う
// （本当の読み込み直しでは、ページの中の覚えは全部消える）。
export function resetOutboxInFlight(): void {
  inFlight.clear()
  gone.clear()
}

// 届いたあとに消されていたと分かった送信（人の番号と合言葉）。このページの間だけ覚える（L-100）。
// 消える前に作られた「送れた」の返事が、あとから届くことがある。それを使うと、消えた文を見せるために最新を読み直し、
// 途中を読んでいる人の場所が動く。だから「送れた」とは知らせない。
const gone = new Set<string>()

export function wasGone(userId: number, clientKey: string): boolean {
  return gone.has(flightKey(userId, clientKey))
}

// 「読めない」と断られて薄いメッセージが残るときに、理由の後ろに足す文（Q-693）。画面が古いと、何度押しても断られる。
// 「取り消す」は文も添付も戻さない（Q-39）ので、なくさない方法を伝える。指の画面では文を選べない（Q-408）ので、ボタンを使ってもらう。
function keepHint(pending: PendingSend): string {
  if (pending.body === '') {
    return '続くときは、「取り消す」を押して、添付を付け直してください。'
  }
  const hint = '続くときは、「本文をコピー」を押してから「取り消す」を押してください。'
  return (pending.attachments ?? []).length > 0 ? hint + '添付は、付け直してください。' : hint
}

// だれの送信かを見る前に断る返事の種類。同じ合言葉の前の送信が届いていたかは、サーバーも見ていない。
const UNKNOWN_ARRIVAL_CODES: ReadonlySet<string> = new Set(['unauthenticated', 'user_changed', 'bad_request'])

// 送る。結果は OUTBOX_EVENT で知らせる。同じ送信の返事を待っている最中なら、何もしない（2 回送らない）。
// 呼ぶ前に、呼ぶ側が、送る文と合言葉を覚える場所に書いておく（読み込み直しても、同じ合言葉で送り直せるように）。
//
// rawBody は、入力欄に入れたままの文（前後の空白を取る前）。最初に送るときに渡す。
// 文を直すのはサーバーの仕事なので、入れたままを送る（F-11「本文の直し方」）。
// 送り直すとき（again）は、覚えてある文（pending.body。空白を取ったあと）を送る。サーバーが直した結果は同じになる。
//
// 送り直しが、だれの送信かを見る前に断られた（ログイン切れ・別の人のログイン・中身を読めない）ときは、前の送信が届いていたか分からない。
// 合言葉を捨てると、届いていた文を 2 つ目として送ってしまうので、薄いメッセージのまま残す（L-139・Q-691）。
// 初めての送信なら、入っていないと言い切れるので、今までどおり入力欄に戻す。
export async function deliver(
  userId: number,
  workspaceId: number,
  place: DraftPlace,
  pending: PendingSend,
  { rawBody = pending.body, again = false }: { rawBody?: string; again?: boolean } = {},
): Promise<void> {
  const conversationId = typeof place === 'number' ? place : place.conversationId
  const parentId = typeof place === 'number' ? null : place.parentId
  const key = flightKey(userId, pending.clientKey)
  if (inFlight.has(key)) {
    return
  }
  inFlight.add(key)
  // 送ったときの「この人の分を消した回数」（世代）。返事のときに変わっていたら、その間にログアウトして消している（Q-67）。
  const sentGeneration = generation(userId)

  let result: OutboxResult
  // 使えなかった添付の番号（attachment_unavailable のとき）。
  let unavailableIds: number[] = []
  try {
    const response = await sendMessage(
      workspaceId,
      conversationId,
      rawBody,
      pending.clientKey,
      parentId ?? undefined,
      (pending.attachments ?? []).map((a) => a.id),
    )
    if (response.ok) {
      result = { kind: 'sent', message: response.data }
    } else {
      const err = response.error
      if (err.kind === 'network') {
        result = { kind: 'failed' }
      } else if (err.code === 'unauthenticated') {
        // ほかのタブでログアウトしていた。このあと、外側がログインの画面に移す。
        // 文は書きかけに戻すので、同じ人がログインし直して戻ると、入力欄に残っている。
        // この理由は、文と一緒に覚えて、ログインし直して戻ったあとにも出る。
        // だから「今切れている」ではなく、「切れていたので送れなかった」と分かる文にする。
        result = { kind: 'returned', error: 'ログインが切れていたため、送れませんでした。ログインし直して、もう一度送ってください。' }
      } else if (err.code === 'user_changed') {
        // ほかのタブで、別の人がログインしていた。サーバーは入れていない（前の人の文で、新しい人のメッセージを作らない）。
        // 理由は文と一緒に覚え、前の人が入り直したあとにも読むので、「今変わっている」ではない文にする（上のログイン切れと同じ）。
        result = {
          kind: 'returned',
          error: '別の人がログインしていたため、送れませんでした。画面が切り替わらないときは、読み込み直してください。',
        }
      } else if (err.code === 'validation') {
        result = {
          kind: 'returned',
          error: err.fields?.body ?? (err.message !== '' ? err.message : '送れませんでした。もう一度送ってください。'),
        }
      } else if (err.code === 'not_found') {
        result = refusedByChannel(err, NOT_FOUND_MESSAGE, 'not_found')
      } else if (err.code === 'not_joined') {
        // 入っていないパブリックチャンネルに送った（ほかのタブで抜けたあとの、古い画面。F-22）。
        result = refusedByChannel(err, NOT_JOINED_MESSAGE, 'not_joined')
      } else if (err.code === 'dm_partner_gone') {
        // DM の相手が、もうワークスペースにいなかった（F-12・Q-131）。文は書きかけに戻す。
        // 画面は一覧を読み直して、入力欄の場所を「この人はワークスペースにいません」に変える（Q-128）。
        result = { kind: 'returned', error: DM_PARTNER_GONE_MESSAGE, reason: 'dm_partner_gone' }
      } else if (err.code === 'attachment_unavailable') {
        // 付けた添付のどれかが、もう使えなかった（片づけで消えた・ほかで使われた。F-16「使えなくなった添付で送った」）。
        // 文と添付を入力欄に戻し、使えなかった添付に印を付ける（下の restoreAttachments）。
        const ids = Array.isArray(err.raw?.attachment_ids)
          ? err.raw.attachment_ids.filter((v): v is number => typeof v === 'number')
          : []
        unavailableIds = ids
        result = { kind: 'returned', error: ATTACHMENT_UNAVAILABLE_MESSAGE }
      } else if (err.code === 'too_many_attachments') {
        result = { kind: 'returned', error: MSG_TOO_MANY }
      } else if (err.code === 'channel_deleted') {
        // チャンネルが削除されていた（F-33）。文は書きかけに戻す。画面が、削除の知らせの中に出す（Q-65）。
        result = { kind: 'returned', error: 'このチャンネルは削除されました。送れませんでした。', reason: 'channel_deleted' }
      } else if (err.status === 413) {
        // 送ったデータ全体が、サーバーの受け付ける大きさをこえた。
        result = { kind: 'returned', error: 'メッセージのデータが大きすぎます。絵文字や記号を減らしてください' }
      } else if (err.code === 'message_deleted') {
        // 同じ合言葉の 2 回目の送信だが、届いていたメッセージはもう消されていた（Q-98）。入れ直さない。
        // 文は戻さない（戻すと、消した文をもう一度送れてしまう。Q-687）。理由だけを出す。
        result = { kind: 'gone', error: SENT_THEN_DELETED_MESSAGE }
      } else if (err.code === 'parent_deleted') {
        // 返信先が消えていて、返信も残っていなかった（Q-116）。文は、スレッドの列の知らせの枠に移す。
        result = { kind: 'returned', error: '返信先のメッセージは削除されました。送れませんでした。', reason: 'parent_deleted' }
      } else if (err.code === 'parent_not_found') {
        result = { kind: 'returned', error: '返信先のメッセージが見つかりません。送れませんでした。', reason: 'parent_not_found' }
      } else if (err.code === 'parent_is_reply') {
        // 返信への返信（画面からは送らない。古い画面など）。文は入力欄に戻して、理由を出す。
        result = { kind: 'returned', error: 'このメッセージには返信できません。送れませんでした。' }
      } else if (err.code === 'client_key_mismatch') {
        // この合言葉は、別の送信でもう使われている（Q-31）。合言葉を捨てて、文を戻す。
        result = { kind: 'returned', error: '送れませんでした。もう一度送ってください。' }
      } else if (err.code === 'bad_request') {
        // 送られた内容を、サーバーが読めなかった。サーバーの言う理由を出す
        // （理由を出さないと、同じ失敗を繰り返すことになる）。
        result = {
          kind: 'returned',
          error: err.message !== '' ? `送れませんでした。${err.message}` : '送れませんでした。もう一度送ってください。',
        }
      } else if (err.status === 429) {
        // 送りすぎ（機能定義書の 2.6）。同じ合言葉のまま残すので、1 回目がじつは届いていても、2 つにならない。
        // 自分からは送り直さない（送り直すかは本人が決める。たくさんのタブが、断られるたびに送り続ける形も作らない）。
        result = { kind: 'failed', error: SEND_LIMITED_MESSAGE }
      } else {
        // サーバーの中の失敗など。もう一度送れば、通るかもしれない。
        result = { kind: 'failed' }
      }
      // 413（データが大きすぎる）の種類も bad_request だが、残さない。大きさは中身だけで決まるので、1 回目も届いていないと
      // 言い切れる。残すと、文を短く直せないまま、何度押しても断られる。
      if (again && result.kind === 'returned' && err.kind === 'http' && err.status !== 413 && UNKNOWN_ARRIVAL_CODES.has(err.code)) {
        if (err.code === 'bad_request') {
          const sentence = result.error.endsWith('。') ? result.error : `${result.error}。`
          result = { kind: 'failed', error: sentence + keepHint(pending), unreadable: true }
        } else {
          result = { kind: 'failed', error: result.error }
        }
      }
    }
  } catch {
    result = { kind: 'failed' }
  }

  if (result.kind === 'gone') {
    gone.add(key)
  } else if (gone.has(key)) {
    // 消えたことが、返事より先に分かって、もう片づけてある。
    // 返事がチャンネルの様子の断りだったら、一覧を読み直す合図（reason）だけは残す。
    result = { kind: 'gone', error: null, reason: channelReasonOf(result) }
  }

  // 返事を待っている間に、この人の分をログアウトで消していた（このタブで押した・ほかのタブで押した）。
  // 断られた文を入力欄に書き戻すと、消した文が生き返る。なので、文は戻さない。
  if (generation(userId) !== sentGeneration) {
    inFlight.delete(key)
    // まだログインしていない（書かせない印が付いたまま）：覚える場所にも書かず、画面にも知らせない。
    if (isClosed(userId)) {
      return
    }
    // 同じ人がログインし直したあと。ほかのタブでのログアウトでは、送れていない分を残している（Q-70）。
    // その薄いメッセージは、今「送っています…」で出ている。知らせないと、そのまま止まり、入力欄も使えない。
    // 覚えてある送信が、この送信のままのときだけ知らせる（自分でログアウトしたタブでは消してあるので、知らせない）。
    const stored = readMessageDraft(userId, place).pending
    if (stored === null || stored.clientKey !== pending.clientKey) {
      return
    }
    let late: OutboxResult
    if (result.kind === 'sent' || result.kind === 'delivered') {
      // 送れていた：今までどおり、合言葉を忘れて「送れた」と知らせる（消すだけなので、生き返らせることはない）。
      forgetSentMessage(userId, place, pending.clientKey)
      late = result
    } else if (result.kind === 'gone') {
      // 届いていて、もう消されていた：これも消すだけ。理由は決まった文なので、覚えても消した文は生き返らない。
      forgetSentMessage(userId, place, pending.clientKey, result.error ?? undefined)
      late = result
    } else {
      // 断られた・届かなかった：文は戻さず、「送れなかった」として知らせる（「もう一度送る」「取り消す」が出る）。
      // もう一度送れば、そのときの返事で、直す必要があれば理由が出る。
      late = { kind: 'failed' }
    }
    window.dispatchEvent(
      new CustomEvent<OutboxDetail>(OUTBOX_EVENT, {
        detail: { userId, conversationId, parentId, clientKey: pending.clientKey, result: late },
      }),
    )
    return
  }

  // 知らせる前に、覚える場所を結果に合わせる。知らせを受ける部品が出ていなくても、次に開いたときに正しく出る。
  // 覚える場所は人ごとなので、待っている間に別の人の画面に切り替わっていても、その人のものには触れない（C-11）。
  if (result.kind === 'sent' || result.kind === 'delivered') {
    // 添付も戻さない（届いたメッセージに付いている）。
    forgetSentMessage(userId, place, pending.clientKey)
  } else if (result.kind === 'gone') {
    // 送った文と添付は捨てる（添付は、文を消したときにサーバーが消している）。理由は、戻ったときにも出せるように覚える。
    forgetSentMessage(userId, place, pending.clientKey, result.error ?? undefined)
  } else if (result.kind === 'returned' && parentId !== null && (result.reason === 'parent_deleted' || result.reason === 'parent_not_found')) {
    // 返信先がもうない。入力欄に戻しても送れないので、送った文と書きかけを「行き場のなくなった文」に移す（F-14）。
    // 覚えてある送信が、この送信のときだけ（ほかの送信の文を、知らないうちに動かさない）。
    if (readMessageDraft(userId, place).pending?.clientKey === pending.clientKey) {
      // 添付は、そのスレッドの入れ物に戻す。知らせの枠が名前を出し、「閉じる」でサーバーから消す（F-16「もう送れない書きかけの添付」）。
      if ((pending.attachments ?? []).length > 0) {
        restoreAttachments(userId, composeSlot(place), pending.attachments ?? [])
      }
      moveThreadDraftToLost(userId, place, parentId)
    }
  } else if (result.kind === 'returned') {
    // 理由も一緒に覚える。会話を開いていない間に断られても、戻ったときに「なぜ文が戻ったか」を出せる。
    // 添付も、文と一緒に入力欄へ戻す（黙って消さない。F-16）。覚えてある送信がこの送信のときだけ。
    if (readMessageDraft(userId, place).pending?.clientKey === pending.clientKey && (pending.attachments ?? []).length > 0) {
      restoreAttachments(userId, composeSlot(place), pending.attachments ?? [], unavailableIds)
    }
    returnPendingToDraft(userId, place, pending.clientKey, result.error)
  }
  // failed のときは、送った文と合言葉を覚えたままにする（「もう一度送る」で、同じ合言葉を使う）。
  inFlight.delete(key)

  window.dispatchEvent(
    new CustomEvent<OutboxDetail>(OUTBOX_EVENT, {
      detail: { userId, conversationId, parentId, clientKey: pending.clientKey, result },
    }),
  )
}

// 変わったもの（編集・削除）の読みに、まだ「送れた」と分かっていない自分の送信の、消された行があれば、片づける（L-100）。
// 合言葉つきの行があるのは、サーバーに入った送信だけなので、届いていたと言い切れる（届いていない文は消さない）。
//
// どの列（本流・スレッド）が読んでも、その行の場所の覚えを片づけ、結果の知らせで、その場所を出している列にも伝える。
// 列ごとに分担すると、スレッドを開け閉めするすき間で、どちらも片づけないことがある。
export function settleGoneSends(userId: number, conversationId: number, changed: readonly Message[]): void {
  for (const m of changed) {
    if (!m.deleted || m.clientKey === undefined) {
      continue
    }
    const place: DraftPlace = m.parentId === null ? conversationId : { conversationId, parentId: m.parentId }
    if (readMessageDraft(userId, place).pending?.clientKey !== m.clientKey) {
      continue
    }
    gone.add(flightKey(userId, m.clientKey))
    forgetSentMessage(userId, place, m.clientKey)
    window.dispatchEvent(
      new CustomEvent<OutboxDetail>(OUTBOX_EVENT, {
        detail: { userId, conversationId, parentId: m.parentId, clientKey: m.clientKey, result: { kind: 'gone', error: null } },
      }),
    )
  }
}
