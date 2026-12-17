import { isClosed, noteWritten } from './tabGuard.ts'

// 自分の設定（S-08）の、保存していない変えた欄（表示名・ステータスの絵文字・ステータスの文）を、このタブに覚える（Q-320）。
//
// なぜ覚えるか：ログインが切れて、アプリが自分でログインの画面へ移したとき、確かめを出さずに移るので、
// そのままだと変えた欄が黙って消える。同じ人がログインし直して S-08 を開いたら、戻す（F-03「保存しないで離れるとき」）。
// ほかのタブのログアウト・自分のログアウトのときは捨てる：人ごとに覚え、ログアウトで消す（tabMemory.ts の
// USER_KEY_KINDS。書いたときのログアウトの回数を付けるので、ほかのタブのログアウトより前に書いたものも消える）。
// 人が変わったとき（別の人がこのタブでログインした）は、AuthProvider が clearOtherProfileDrafts で、前の人の分を消す。
//
// 画像（アバター）は覚えない（保存前の画像は、画面が消えたときにサーバーに消すよう頼むため。F-03）。
// 書くのは「変えた欄がある間」だけ。変えた欄がなくなった（保存できた・元に戻した）・「移る」で捨てた・タブを閉じた・
// 読み込み直したときは消す（ふだんの離れ方では、変えた欄は捨てる決まりのため）。

export type ProfileDraftFields = { displayName?: string; statusEmoji?: string; statusText?: string }

function storageKey(userId: number): string {
  return `raisechat:profile-draft:${userId}`
}

export function writeProfileDraft(userId: number, fields: ProfileDraftFields): void {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67）。
  if (isClosed(userId)) {
    return
  }
  try {
    window.sessionStorage.setItem(storageKey(userId), JSON.stringify(fields))
    noteWritten(userId, storageKey(userId))
  } catch {
    // 覚えられなくても、開いている間の画面は変えない（ログインし直したときに戻らないだけ）。
  }
}

// 覚えた欄。覚えていない・形が違うときは null。
export function readProfileDraft(userId: number): ProfileDraftFields | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId))
    if (raw === null) {
      return null
    }
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return null
    }
    const record = data as Record<string, unknown>
    const out: ProfileDraftFields = {}
    // 文字の欄だけを拾う（ほかの形は捨てる）。
    if (typeof record.displayName === 'string') {
      out.displayName = record.displayName
    }
    if (typeof record.statusEmoji === 'string') {
      out.statusEmoji = record.statusEmoji
    }
    if (typeof record.statusText === 'string') {
      out.statusText = record.statusText
    }
    return out
  } catch {
    return null
  }
}

// ほかの人の覚えを、全部消す（ログインできた人が userId のとき）。人が替わったら、前の人の変えた欄は捨てる決まり（F-03・Q-320）。
// 前の人がログイン切れのあとに、このタブで別の人がログインした・読み込み直してから別の人がログインした、のどちらでも消えるように、
// 「前は誰だったか」を覚えずに、タブの中のほかの人の分を全部探して消す。
export function clearOtherProfileDrafts(userId: number): void {
  try {
    const own = storageKey(userId)
    const prefix = 'raisechat:profile-draft:'
    const others: string[] = []
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const key = window.sessionStorage.key(i)
      if (key !== null && key.startsWith(prefix) && key !== own) {
        others.push(key)
      }
    }
    // 探しながら消すと番号がずれるので、集めてから消す。
    for (const key of others) {
      window.sessionStorage.removeItem(key)
    }
  } catch {
    // 消せなくても、動きは変えない。
  }
}

export function clearProfileDraft(userId: number): void {
  try {
    window.sessionStorage.removeItem(storageKey(userId))
  } catch {
    // 消せなくても、動きは変えない。
  }
}
