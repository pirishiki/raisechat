// メッセージの書きかけ（入力欄の文と、送信の合言葉）を、タブの中に、人ごと・会話ごとに覚える（機能定義書の F-11・Q-30）。
//
// なぜ覚えるか：
//   - ほかの会話に移って戻ったとき・読み込み直したとき・ログインし直したときに、書きかけを残すため。
//   - 送ったのに返事が届かず、読み込み直してから送り直したときも、同じ合言葉を使うため
//     （合言葉が変わると、サーバーは別の送信と見て、同じメッセージが 2 つできる。C-04）。
//
// 覚える場所は sessionStorage（このタブだけ・タブを閉じると消える）。人ごとに名前を分け、別の人には出さない。
// sessionStorage に書けないとき（入れ物がいっぱい・ブラウザの設定で止められている）は、ページの中（下の memory）に覚える。
// このときは、会話を移って戻っても残るが、読み込み直すと消える。

import { CLIENT_KEY_PATTERN } from './newWorkspaceDraft.ts'

export type MessageDraft = {
  // 入力欄に入っている文（入れたまま）。
  body: string
  // 送って、まだ「送れた」と分かっていない送信（画面には、薄いメッセージとして出す。C-07）。
  // body は、送った文を直したもの（cleanBody）。送り直すときは、この合言葉をもう一度使う。
  // 入力欄の文（上の body）とは別に持つ。送ったとき、文は入力欄からこちらへ移る。
  pending: { body: string; clientKey: string } | null
  // 送った文が「直さないと送れない」と断られて、入力欄に戻ってきたときの理由。
  // 文と一緒に覚える。返事が届いたときにその会話を開いていなくても、戻ったときに理由を出せるように
  // （文だけが黙って入力欄に戻ると、送れたのか、なぜ戻ったのかが分からない）。
  // 入力欄を書き換えたとき・次に送ったときに消える（そのときの書き込みが、これを付けない）。
  returnedError?: string
}

const EMPTY: MessageDraft = { body: '', pending: null }

// 書きかけを作る。理由（returnedError）は、あるときだけ付ける。
function makeDraft(body: string, pending: MessageDraft['pending'], returnedError?: string): MessageDraft {
  return returnedError !== undefined && returnedError !== '' ? { body, pending, returnedError } : { body, pending }
}

// sessionStorage に書けなかった分を、ページの中に覚えておく場所。人の番号 → 会話の番号（文字）→ 書きかけ。
// 「消した」も、空の書きかけとして覚える（sessionStorage に古い分が残っていても、消したほうを使うため）。
// 次に sessionStorage に書けたら、その人の分は sessionStorage に全部入るので、ここからは消す。
const memory = new Map<number, Map<string, MessageDraft>>()

// ページの中に覚えた分を、全部忘れる。テストが、前のテストの分を持ちこさないために使う。
export function resetMessageDraftMemory(): void {
  memory.clear()
}

function isEmpty(draft: MessageDraft): boolean {
  return draft.body === '' && draft.pending === null
}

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
  // 理由は、戻ってきた文（body）があるときだけ意味がある。
  return makeDraft(body, pending, typeof v.returnedError === 'string' && body !== '' ? v.returnedError : undefined)
}

// その人の、全部の会話の書きかけを読む。会話の番号（文字）から引く表で返す。
// 表は Map で持つ（普通のオブジェクトだと、もとからある名前を引いたときに、関数が出てくることがある）。
function readAll(userId: number): Map<string, MessageDraft> {
  const all = new Map<string, MessageDraft>()
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId))
    const data: unknown = raw === null ? null : JSON.parse(raw)
    if (isRecord(data)) {
      for (const [key, value] of Object.entries(data)) {
        if (/^[1-9]\d*$/.test(key)) {
          const draft = toDraft(value)
          if (!isEmpty(draft)) {
            all.set(key, draft)
          }
        }
      }
    }
  } catch {
    // 読めないときは、sessionStorage には覚えていないものとして扱う。
  }
  // ページの中に覚えた分（sessionStorage に書けなかった分）を、上から重ねる。こちらのほうが新しい。
  for (const [key, draft] of memory.get(userId) ?? []) {
    if (isEmpty(draft)) {
      all.delete(key)
    } else {
      all.set(key, draft)
    }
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
    // 読んだ分には、ページの中に覚えた分も重なっている。書けたら、全部が sessionStorage に入る。
    const all = readAll(userId)
    if (isEmpty(draft)) {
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
    memory.delete(userId)
    return true
  } catch {
    // 書けなかった（入れ物がいっぱい・ブラウザの設定で止められている）。ページの中に覚える。
    // 覚えないと、送っている途中で会話を移ったときに、送った文がどこにも残らない。
    let mine = memory.get(userId)
    if (mine === undefined) {
      mine = new Map()
      memory.set(userId, mine)
    }
    mine.set(String(conversationId), makeDraft(draft.body, draft.pending, draft.returnedError))
    return false
  }
}

// 入力欄の文のうち、「送った文」とは別の書きかけ。
// かたまり 3 までは、送った文を入力欄に残したまま覚えていた（body と pending.body が同じ文）。
// その形で覚えてあるときは、入力欄の文は「送った文そのもの」なので、別の書きかけはないものとして扱う。
export function draftBodyApartFromPending(draft: MessageDraft): string {
  if (draft.pending !== null && cleanBody(draft.body) === draft.pending.body) {
    return ''
  }
  return draft.body
}

// 送った文（薄いメッセージ）を、書きかけに戻す（直さないと送れない、とサーバーに断られたとき）。
// 覚えてある合言葉が違うときは、何もしない（もう別の送信になっている）。戻したあとの書きかけを返す。
// 入力欄に別の文が残っていたら、戻す文のあとに改行を入れて続ける（どちらの文も捨てない）。
// error は、断られた理由。文と一緒に覚えて、その会話を次に開いたときにも出せるようにする。
export function returnPendingToDraft(userId: number, conversationId: number, clientKey: string, error?: string): MessageDraft {
  const draft = readMessageDraft(userId, conversationId)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return draft
  }
  const rest = draftBodyApartFromPending(draft)
  const next = makeDraft(rest === '' ? draft.pending.body : `${draft.pending.body}\n${rest}`, null, error)
  writeMessageDraft(userId, conversationId, next)
  return next
}

// 送った文（薄いメッセージ）を捨てる（「取り消す」を押したとき。Q-39）。入力欄の書きかけは残す。
// 覚えてある合言葉が違うときは、何もしない。
export function discardPending(userId: number, conversationId: number, clientKey: string): void {
  const draft = readMessageDraft(userId, conversationId)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return
  }
  writeMessageDraft(userId, conversationId, { body: draftBodyApartFromPending(draft), pending: null })
}

// 送れた送信の分だけを、覚えてある書きかけから消す。
// 覚えてある合言葉が、送れた合言葉と違うときは、何もしない（返事を待っている間に書いた、別の書きかけ。消さない）。
// 同じときは、合言葉を忘れる。文は、送った文のままなら消し、書き換えてあれば残す。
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
