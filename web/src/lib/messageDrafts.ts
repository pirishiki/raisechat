// メッセージの書きかけ（入力欄の文と、送信の合言葉）を、タブの中に、人ごと・会話ごとに覚える（機能定義書の F-11・Q-30）。
//
// なぜ覚えるか：
//   - ほかの会話に移って戻ったとき・読みこみ直したとき・ログインし直したときに、書きかけを残すため。
//   - 送ったのに返事が届かず、読みこみ直してから送り直したときも、同じ合言葉を使うため
//     （合言葉が変わると、サーバーは別の送信と見て、同じメッセージが 2 つできる。C-04）。
//
// 覚える場所は sessionStorage（このタブだけ・タブを閉じると消える）。人ごとに名前を分け、別の人には出さない。
// 読めない・書けないときは、覚えていないものとして動く（そのときは、この画面を開いている間だけ有効）。

import { CLIENT_KEY_PATTERN } from './newWorkspaceDraft.ts'

export type MessageDraft = {
  // 入力欄に入っている文（入れたまま）。
  body: string
  // 送ろうとして、まだ「送れた」と分かっていない送信。body は、送った文を直したもの（cleanBody）。
  // 同じ文で送り直すときは、この合言葉をもう一度使う。文を書きかえたら、別の送信として新しい合言葉にする。
  pending: { body: string; clientKey: string } | null
}

const EMPTY: MessageDraft = { body: '', pending: null }

function storageKey(userId: number): string {
  return `raisechat:message-drafts:${userId}`
}

// 本文を、サーバーが保存するときと同じ形に直す（サーバーの message.CleanBody と同じ決まり）。
// 改行の書き方を 1 つ（LF）にそろえ、前後の空白（改行も含む）を取る。
//
// 空白の集まりは、サーバー（Go の strings.TrimSpace）と同じ Unicode の White_Space にする。
// JavaScript の trim() は、集まりが少し違う（「次の行」U+0085 を取らず、「幅のない空白」U+FEFF を取る）。
// 違うままだと、サーバーには同じ本文なのに、画面が別の送信と見て別の合言葉を付けることがある。
export function cleanBody(body: string): string {
  return body
    .replace(/\r\n?/g, '\n')
    .replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// 覚えてある 1 つ分を、使える形に直す。形の違うところは、ないものとして扱う。
function toDraft(v: unknown): MessageDraft {
  if (!isRecord(v)) {
    return EMPTY
  }
  const body = typeof v.body === 'string' ? v.body : ''
  let pending: MessageDraft['pending'] = null
  if (
    isRecord(v.pending) &&
    typeof v.pending.body === 'string' &&
    typeof v.pending.clientKey === 'string' &&
    CLIENT_KEY_PATTERN.test(v.pending.clientKey)
  ) {
    pending = { body: v.pending.body, clientKey: v.pending.clientKey }
  }
  return { body, pending }
}

// その人の、全部の会話の書きかけを読む。会話の番号（文字）から引く表で返す。
// 表は Map で持つ（ふつうのオブジェクトだと、もとからある名前を引いたときに、関数が出てくることがある）。
function readAll(userId: number): Map<string, MessageDraft> {
  const all = new Map<string, MessageDraft>()
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId))
    if (raw === null) {
      return all
    }
    const data: unknown = JSON.parse(raw)
    if (!isRecord(data)) {
      return all
    }
    for (const [key, value] of Object.entries(data)) {
      if (/^[1-9]\d*$/.test(key)) {
        const draft = toDraft(value)
        if (draft.body !== '' || draft.pending !== null) {
          all.set(key, draft)
        }
      }
    }
  } catch {
    // 読めないときは、覚えていないものとして扱う。
  }
  return all
}

export function readMessageDraft(userId: number, conversationId: number): MessageDraft {
  return readAll(userId).get(String(conversationId)) ?? EMPTY
}

// 書きかけを覚える。覚えられたら true、覚えられなかったら false を返す
// （呼ぶ側は、false のとき、画面に知らせを出す）。
export function writeMessageDraft(userId: number, conversationId: number, draft: MessageDraft): boolean {
  try {
    // ほかの会話の分（ほかの画面が書いた分も）を消さないように、書く直前に読み直して、そこへ足す。
    const all = readAll(userId)
    if (draft.body === '' && draft.pending === null) {
      // 何も残っていない会話の分は、持たない。
      all.delete(String(conversationId))
    } else {
      all.set(String(conversationId), draft)
    }
    if (all.size === 0) {
      window.sessionStorage.removeItem(storageKey(userId))
    } else {
      window.sessionStorage.setItem(storageKey(userId), JSON.stringify(Object.fromEntries(all)))
    }
    return true
  } catch {
    // 書けなかった（入れ物がいっぱい・ブラウザの設定で止められている）。
    return false
  }
}

// 送れた送信の分だけを、覚えてある書きかけから消す。
// 覚えてある合言葉が、送れた合言葉と違うときは、何もしない（返事を待っている間に書いた、別の書きかけ。消さない）。
// 同じときは、合言葉を忘れる。文は、送った文のままなら消し、書きかえてあれば残す。
export function forgetSentMessage(userId: number, conversationId: number, clientKey: string): void {
  const draft = readMessageDraft(userId, conversationId)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return
  }
  const body = cleanBody(draft.body) === draft.pending.body ? '' : draft.body
  writeMessageDraft(userId, conversationId, { body, pending: null })
}

// その会話の書きかけを、全部消す。
export function clearMessageDraft(userId: number, conversationId: number): void {
  writeMessageDraft(userId, conversationId, EMPTY)
}
