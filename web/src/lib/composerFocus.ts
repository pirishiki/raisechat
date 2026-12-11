// DM を開いたあとに、入力欄へフォーカスを置くための覚え書き（画面設計書の S-05「DM を始める」「メンバーの名前を押したとき」）。
//
// DM を開くと、画面は移り、会話の列（MessagePane）が新しく作られる。開いた部品（窓・札）は消えるので、
// 「次に出てくる、この会話の入力欄へフォーカスを置いて」と、ここに書いておき、会話の列が出たときに読む。
// 一覧の読み直しを待つので、すぐには出ないことがある。古い頼みがずっと残って、あとで別のときに
// フォーカスを奪わないように、少しの間（10 秒）だけ有効にする。

const VALID_MS = 10_000

let pending: { conversationId: number; at: number } | null = null

// この会話の入力欄へ、フォーカスを置いてほしいと頼む。
export function requestComposerFocus(conversationId: number): void {
  pending = { conversationId, at: Date.now() }
}

// この会話の入力欄へのフォーカスが、頼まれているか。
// 10 秒を過ぎた頼みでも、今フォーカスがどこにもない（画面の地にある）ときは、まだ有効とする。
// 読み込みが遅くて 10 秒を過ぎても、窓・札が消えたあとのフォーカスを、行き場のないままにしないため
// （期限は、ほかの場所にあるフォーカスを奪わないためのもの。どこにもないなら、奪うことにならない）。
export function wantsComposerFocus(conversationId: number): boolean {
  if (pending === null || pending.conversationId !== conversationId) {
    return false
  }
  if (Date.now() - pending.at < VALID_MS) {
    return true
  }
  const active = document.activeElement
  if (active === null || active === document.body) {
    return true
  }
  // 期限が過ぎ、フォーカスはほかの所にある（人が、ほかを操作した）。もう使わないので捨てる
  // （残すと、あとでフォーカスがどこにもなくなったときに、ひとりでに入力欄へ移してしまう）。
  pending = null
  return false
}

// 今、画面に出ている会話の列の数（会話の番号ごと）。
const shown = new Map<number, number>()

// 会話の列（MessagePane）が、この会話を出し始めた。返す関数は、出すのをやめたときに呼ぶ。
// 出すのをやめて、同じ会話の列がほかに 1 つもなくなったら、その会話あての頼みを捨てる
// （読み込みが遅くて使われないまま残ると、あとでその会話に戻ったときに、ひとりでにフォーカスを動かしてしまう）。
// ほかの会話あての頼みは残す（DM を開くときは、新しい会話への頼みを書いてから画面が移るので、それを消さない）。
// 捨てるのは少しあと：開発用の画面（StrictMode）では、React が「付ける → 外す → すぐ付け直す」をお試しで行い、
// 同じ会話の列が別の部品で付け直されることもある。少し待って、まだ 1 つもないときだけ捨てる。
export function showComposerFor(conversationId: number): () => void {
  shown.set(conversationId, (shown.get(conversationId) ?? 0) + 1)
  // ほかの会話あての、期限の過ぎた頼みは捨てる（その会話が一度も出ないまま、ほかへ移った。出なかったので、上の片づけも動かない）。
  if (pending !== null && pending.conversationId !== conversationId && Date.now() - pending.at >= VALID_MS) {
    pending = null
  }
  return () => {
    const left = (shown.get(conversationId) ?? 1) - 1
    if (left > 0) {
      shown.set(conversationId, left)
    } else {
      shown.delete(conversationId)
    }
    setTimeout(() => {
      if (!shown.has(conversationId) && pending !== null && pending.conversationId === conversationId) {
        pending = null
      }
    }, 0)
  }
}

// 頼みを済ませた（フォーカスを置いた・置けなかった）。
export function clearComposerFocus(): void {
  pending = null
}
