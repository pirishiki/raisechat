// 「ワークスペースを作る」画面の、作りかけ（入れた名前と、送信の合言葉）を、タブの中に覚える。
//
// なぜ覚えるか：
//   - ログインが切れていて、ログインの画面に移ったあと、戻ってきたときに名前を残すため（機能定義書の F-21）。
//   - 送ったのに返事が届かず、画面を読み込み直してからやり直したときも、同じ合言葉を使うため
//     （合言葉が変わると、サーバーは別の送信と見て、同じ名前のワークスペースが 2 つできる。C-04）。
//
// 覚える場所は sessionStorage（このタブだけ・タブを閉じると消える）。人ごとに名前を分け、別の人には出さない。
// 読めない・書けないときは、覚えていないものとして動く（そのときは、このページを開いている間だけ有効）。

import { isClosed, noteWritten } from './tabGuard.ts'

export type Draft = {
  // 入力に入っている名前（入れたまま）。
  name: string
  // 名前ごとの合言葉。同じ名前で送り直すときは、同じ合言葉を使う。
  // 表は Map で持つ。普通のオブジェクト（{}）で持つと、「constructor」「toString」のような名前を引いたときに、
  // オブジェクトにもとからある関数が出てきて、「この名前の合言葉はもうある」と間違える。
  keys: Map<string, string>
}

function storageKey(userId: number): string {
  return `raisechat:new-workspace-draft:${userId}`
}

// サーバーが受け付ける合言葉の形。
export const CLIENT_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/

export function readDraft(userId: number): Draft {
  const empty: Draft = { name: '', keys: new Map() }
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId))
    if (raw === null) {
      return empty
    }
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return empty
    }
    const record = data as Record<string, unknown>
    const keys = new Map<string, string>()
    // 保存するときは [名前, 合言葉] の組の並びにしてある（下の writeDraft）。形の合う組だけを拾う。
    if (Array.isArray(record.keys)) {
      for (const entry of record.keys as unknown[]) {
        if (
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === 'string' &&
          typeof entry[1] === 'string' &&
          CLIENT_KEY_PATTERN.test(entry[1])
        ) {
          keys.set(entry[0], entry[1])
        }
      }
    }
    return { name: typeof record.name === 'string' ? record.name : '', keys }
  } catch {
    return empty
  }
}

// 作りかけを覚える。覚えられたら true、覚えられなかったら false を返す
// （呼ぶ側は、false のとき、画面に知らせを出す）。
export function writeDraft(userId: number, draft: Draft): boolean {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67・tabGuard.ts）。
  // 画面はもう消えるところなので、「覚えられませんでした」の知らせは出さない（true を返す）。
  if (isClosed(userId)) {
    return true
  }
  try {
    // Map はそのままでは JSON にならないので、[名前, 合言葉] の組の並びにして保存する。
    window.sessionStorage.setItem(storageKey(userId), JSON.stringify({ name: draft.name, keys: [...draft.keys] }))
    // 書いたときのログアウトの回数を覚える（ほかのタブでログアウトしたら、その前に書いた分だけ消す。Q-73）。
    noteWritten(userId, storageKey(userId))
    return true
  } catch {
    // 書けなかった（入れ物がいっぱい・ブラウザの設定で止められている）。
    // このページを開いている間は、合言葉を手元に持っているので守れる。読み込み直すと守れない。
    return false
  }
}

// 作れたら、作りかけを消す。
export function clearDraft(userId: number): void {
  try {
    window.sessionStorage.removeItem(storageKey(userId))
  } catch {
    // 消せなくても、動きは変えない。
  }
}

// 合言葉を引くときの名前の形。サーバーと同じように、前後の空白を取り、文字の形をそろえてから比べる
// （「 開発 」と「開発」を、別の送信にしないため）。
//
// 空白の取り方は、サーバー（Go の strings.TrimSpace）と同じ文字の集まり（Unicode の White_Space）にする。
// JavaScript の trim() は、集まりが少し違う（「次の行」U+0085 を取らず、「幅のない空白」U+FEFF を取る）。
// 違うままだと、サーバーには同じ名前なのに、画面が別の送信と見て別の合言葉を付け、2 つできることがある。
// 同じ決まりを、サーバー側は names_test.go、こちらは newWorkspaceDraft.test.ts で、同じ文字で確かめている。
export function draftKeyName(name: string): string {
  return name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC')
}

// 新しい合言葉を作る。当てられない乱数で、サーバーの受け付ける形（英数字と - で 36 文字か 32 文字）。
export function newClientKey(): string {
  // randomUUID は、HTTPS か localhost でだけ使える。使えない場所では、乱数から自分で作る。
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
