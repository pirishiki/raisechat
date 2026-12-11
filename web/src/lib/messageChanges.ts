// メッセージの編集・削除を、出ている一覧に当てる計算（機能定義書の 2.1 の message_changed・F-13。Q-93）。
//
// 変化は、いろいろな道から、いろいろな順で届く：
//   - 変わったものを聞いた返事（?changed_after=N）
//   - 自分の「保存」「削除」の返事
//   - 新しい分・古い分の読み込み（読んだ瞬間の形で届く。読み込みが遅いと、その間の変化より古い形のことがある）
// そこで、この会話を開いている間に知った変化を、メッセージごとに「一番新しい形」（changeSeq が一番大きいもの）として覚えておき、
// どの道で一覧が変わったときも、覚えた形を当て直す。こうすると、届く順に関係なく、いつも一番新しい形が出る
// （古い分の読み込みが、あとから古い形を持ってきても、消したメッセージが戻ったり、直す前の文に戻ったりしない）。

import type { Message } from '../api/messages.ts'

// メッセージの番号 → 知った中で一番新しい形（消されたものは deleted が true）。
export type KnownChanges = Map<number, Message>

// 自分で消したときに使う、どの番号よりも大きい版。サーバーの本当の番号が、あとから届いても上書きしない。
export const DELETED_BY_ME = Number.MAX_SAFE_INTEGER

// 変化を覚える。同じメッセージは、版（changeSeq）の大きいほうだけを残す。
// 覚えた形が変わったら true を返す。
//
// 自分で消した印（DELETED_BY_ME）は、サーバーから届いた「消された」形で置き換える（本当の版に戻す）。
// 消された親でも、返信が入る・消えると版が進み、「返信 n 件」が変わる（F-14・Q-114）。印のままだと、
// そのあとの変化を全部はねてしまい、最後の返信が消えても「削除されました」が残り続ける。
export function rememberChanges(known: KnownChanges, incoming: Message[]): boolean {
  let changed = false
  for (const m of incoming) {
    const prev = known.get(m.id)
    if (prev === undefined || m.changeSeq > prev.changeSeq || (prev.changeSeq === DELETED_BY_ME && m.deleted)) {
      known.set(m.id, m)
      changed = true
    }
  }
  return changed
}

// 一覧に、覚えた変化を当てる。消されたものは外し、新しい版のものは置き換える。
// ただし、消されていない返信が残っている本流の親は、外さずに「削除されました」の形（deleted が true）で残す（F-14・Q-120）。
// 何も変わらなければ、渡された並びをそのまま返す（画面を書き換えさせないため）。
export function applyKnownChanges(messages: Message[], known: KnownChanges): Message[] {
  if (known.size === 0) {
    return messages
  }
  let changed = false
  const out: Message[] = []
  for (const m of messages) {
    const k = known.get(m.id)
    if (k === undefined || k.changeSeq <= m.changeSeq) {
      out.push(m)
      continue
    }
    changed = true
    if (k.deleted && !isTombstone(k)) {
      continue
    }
    // 合言葉は、自分のメッセージにだけ付く。変わったものの返事に付いていなくても、前の分を残す
    // （送っている途中の薄いメッセージと見分けるのに使う）。
    out.push(k.clientKey === undefined && m.clientKey !== undefined ? { ...k, clientKey: m.clientKey } : k)
  }
  return changed ? out : messages
}

// 消されたが、消されていない返信が残っている本流の親か（「このメッセージは削除されました」と出して残す。F-14）。
export function isTombstone(m: Message): boolean {
  return m.deleted && m.parentId === null && m.replyCount > 0
}

// スレッドの親が消えて、消されていない返信も 0 件になった（もう返信を書けない。F-14・Q-116）と分かったか。
// 自分で消した印（DELETED_BY_ME）の形は、消す前に読んだ「返信 〇〇 件」のままなので、決め手にしない
// （その間にほかの人の返信が入っていたら、本当は「削除されました」の形で残る）。サーバーから本当の形が届くのを待つ。
export function isGoneParent(m: Message): boolean {
  return m.deleted && m.replyCount === 0 && m.changeSeq !== DELETED_BY_ME
}

// そのメッセージが、消されたと分かっているか。
export function isKnownDeleted(known: KnownChanges, messageId: number): boolean {
  return known.get(messageId)?.deleted === true
}
