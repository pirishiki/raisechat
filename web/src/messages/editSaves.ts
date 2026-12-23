// 編集の「保存」で、サーバーの返事を待っているメッセージの覚え（機能定義書の F-13「保存の返事を待つ間」・Q-541）。
//
// なぜ、会話の列の中で覚えないか：
//   返事を待つ間に、列は作り直されることがある（ほかの会話へ移って戻った・同じ会話の途中へ移った）。
//   列の中に覚えると、作り直された列は「保存中」を知らず、編集の欄が打てる形で開き、返事が来ても閉じない。
//   だから、送信（outbox.ts）と同じく、ページの中に 1 つだけ覚え、変わったら「ページ全体の知らせ」で配る。
//   読み込み直すと空になる（そのときは、もう誰も返事を待っていない）。

import { generation, logoutCount } from '../lib/tabGuard.ts'

// 保存が始まった・終わった知らせの名前。
export const EDIT_SAVE_EVENT = 'raisechat:edit-save'

export type EditSaveDetail = {
  // 知らせを出した列（自分の出した知らせで、自分を読み直さないため）。
  from: string
  userId: number
  conversationId: number
  // スレッドの返信なら親の番号。本流なら null。
  parentId: number | null
  messageId: number
}

const saving = new Set<string>()

// その人の分を消した回数の印。このタブで消した回数（世代）と、ブラウザ全体のログアウトの回数の両方を入れる。
// ほかのタブのログアウトの知らせを受け損ねたときは、世代は増えずに書きかけだけが消えるため（tabMemory.ts の consumeLogoutMark）。
function wipeStamp(userId: number): string {
  return `${generation(userId)}:${logoutCount(userId)}`
}

function keyOf(userId: number, messageId: number): string {
  return `${userId}:${wipeStamp(userId)}:${messageId}`
}

// その人の、そのメッセージの編集の保存が、返事を待っているか。
// ログアウトして入り直したあとは、回数が変わるので、前の保存は数えない。
export function isEditSaving(userId: number, messageId: number): boolean {
  return saving.has(keyOf(userId, messageId))
}

function announce(detail: EditSaveDetail): void {
  window.dispatchEvent(new CustomEvent<EditSaveDetail>(EDIT_SAVE_EVENT, { detail }))
}

// 保存を始める。返り値の stillSame は「始めたときから、その人の分を消していないか」、
// finish は「返事が来た」（2 回呼んでも、知らせるのは 1 回だけ）。
// finish は、下書きを返事に合わせて直したあとに呼ぶ（知らせを受けた列が、下書きを読み直すため）。
export function beginEditSave(detail: EditSaveDetail): { stillSame: () => boolean; finish: () => void } {
  const stamp = wipeStamp(detail.userId)
  const key = keyOf(detail.userId, detail.messageId)
  saving.add(key)
  announce(detail)
  return {
    stillSame: () => wipeStamp(detail.userId) === stamp,
    finish: () => {
      if (saving.delete(key)) {
        announce(detail)
      }
    },
  }
}

// テストが、前のテストの覚えを持ちこさない・ページの読み込み直しをまねるために使う。
export function resetEditSaves(): void {
  saving.clear()
}
