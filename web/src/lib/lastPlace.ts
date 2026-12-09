// 最後に開いていた場所（ワークスペースと会話）を、ブラウザに、人ごとに覚える（機能定義書の F-02・Q-24）。
//
// 覚えるのは便利のためだけで、なくても動く。読めない・書けない（ブラウザの設定で止められている・
// 入れ物がいっぱい・中身がこわれている）ときは、「覚えていない」として扱い、エラーにしない。
// そのときの行き先は決まっている（いちばん前に入ったワークスペース・全員のチャンネル）。

export type LastPlace = {
  // 最後に開いていたワークスペース。
  workspaceId: number | null
  // ワークスペースごとの、最後に開いていた会話。
  conversations: Record<string, number>
}

const EMPTY: LastPlace = { workspaceId: null, conversations: {} }

// 人ごとに名前を分ける。同じブラウザで別の人がログインしても、前の人の場所には送らない。
function storageKey(userId: number): string {
  return `raisechat:last-place:${userId}`
}

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0
}

export function readLastPlace(userId: number): LastPlace {
  try {
    const raw = window.localStorage.getItem(storageKey(userId))
    if (raw === null) {
      return EMPTY
    }
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return EMPTY
    }
    const record = data as Record<string, unknown>
    const conversations: Record<string, number> = {}
    const rawConversations = record.conversations
    // 入れ物の形そのものがちがう記録は、このアプリが書いたものではない。全部を使わない。
    if (typeof rawConversations !== 'object' || rawConversations === null || Array.isArray(rawConversations)) {
      return EMPTY
    }
    // 中の 1 つずつは、形の合うものだけを拾う（1 つこわれていても、ほかは使う）。
    for (const [key, value] of Object.entries(rawConversations)) {
      if (/^[1-9]\d*$/.test(key) && isId(value)) {
        conversations[key] = value
      }
    }
    return { workspaceId: isId(record.workspaceId) ? record.workspaceId : null, conversations }
  } catch {
    return EMPTY
  }
}

// 開けなくなったワークスペース（やめた・キックされた・ない）を、覚えた場所から消す。
// 残しておくと、「最初の画面へ」を押すたびに、同じ開けない場所へ送り続けてしまう。
export function forgetWorkspace(userId: number, workspaceId: number): void {
  try {
    const current = readLastPlace(userId)
    const conversations = { ...current.conversations }
    delete conversations[String(workspaceId)]
    const next: LastPlace = {
      workspaceId: current.workspaceId === workspaceId ? null : current.workspaceId,
      conversations,
    }
    window.localStorage.setItem(storageKey(userId), JSON.stringify(next))
  } catch {
    // 書けなくても、動きは変えない（上の説明のとおり）。
  }
}

// いま開いている場所を覚える。
export function rememberPlace(userId: number, workspaceId: number, conversationId: number): void {
  try {
    // ほかのタブが書いた分を消さないように、書く直前に読み直して、そこへ足す。
    const current = readLastPlace(userId)
    const next: LastPlace = {
      workspaceId,
      conversations: { ...current.conversations, [String(workspaceId)]: conversationId },
    }
    window.localStorage.setItem(storageKey(userId), JSON.stringify(next))
  } catch {
    // 書けなくても、動きは変えない（上の説明のとおり）。
  }
}
