// ログアウトしたときに、このタブに覚えた「その人の分」を消す（機能定義書の F-02「ログアウトで、ブラウザに覚えたものを消す」・
// 「同じブラウザのほかのタブ」、Q-67・Q-69・Q-70・Q-73）。
//
// 覚えたものは、どれも sessionStorage に「raisechat:種類:人の番号[:ワークスペースの番号]」の名前で置いてある。
// 消すときは、下の USER_KEY_KINDS の種類を全部探す。新しい種類を足したら、ここにも足すこと
// （足し忘れると、ログアウトしても残る。web/src/test/rules.test.ts が、lib の中の名前と、この一覧を突き合わせる）。
//
// ほかのタブへの知らせ：
//   ブラウザ全体（localStorage）に「その人が自分でログアウトした回数」を数える（tabGuard.ts の logoutCount）。
//   ログアウトするたびに 1 増やす。ほかのタブには、ブラウザが storage という知らせを送る（AuthProvider が受け取る）。
//   タブに覚えるものには、1 つずつ「書いたときの回数」が付いている（tabGuard.ts の noteWritten・messageDrafts.ts）。
//   知らせを受けたタブ・止まっていて受けられなかったタブ（あとで確かめ直したときに気づく）は、
//   今の回数より前に書いたものだけを消す（ログアウトのあとに書いたものは消さない）。
//   時刻で比べないのは、PC の時計が戻ると、比べる向きが逆になるため。

import { clearBodyCache } from './bodyCache.ts'
import { forgetAttachmentDrafts } from './attachmentUploads.ts'
import { forgetEmojiMemory } from './emojiMemory.ts'
import { forgetMessageDrafts } from './messageDrafts.ts'
import { closeUser, logoutCount, logoutMarkKey, readWritten, writeWritten } from './tabGuard.ts'
import { forgetTabCopies, usersWithCopies } from './tabStore.ts'

// 人ごとに覚える種類。名前は「raisechat:種類:人の番号」で始まる。
// message-drafts は、会話ごとに回数を持ち、送れていない分を残すことがあるので、別に扱う（forgetMessageDrafts）。
export const USER_KEY_KINDS = [
  'message-drafts',
  // 入力欄の添付の書きかけ（かたまり 14。lib/attachmentUploads.ts）。message-drafts と同じく、入れ物ごとに回数を持ち、自分で消す。
  'attachment-drafts',
  'new-workspace-draft',
  'new-channel-draft',
  'channel-notices',
  'known-channels',
  // 見たことのあるワークスペースの名前（かたまり 17 の退出の画面で使う。lib/leftDrafts.ts）。
  'known-workspaces',
  // もう入っていないワークスペースの書きかけを「閉じる」で隠した印（lib/leftDrafts.ts。L-192）。
  'closed-leftovers',
  // 検索の結果の覚え（「戻る」で戻すため。プライベートチャンネルや DM の本文が入る。search/searchMemory.ts・S-06）。
  'search-results',
  // ログインが切れたときの、元の場所の印（lib/returnState.ts・Q-299）。
  'return-state',
  // 設定の画面の「オーナーではなくなった」の印（lib/settingsDemoted.ts・Q-312）。
  'settings-demoted',
  // 自分の設定（S-08）の、保存していない変えた欄（ログインが切れたときに覚え、ログインし直したら戻す。lib/profileDraft.ts・Q-320）。
  'profile-draft',
  // 結果を確かめているプロフィールの保存（lib/profileSave.ts・Q-1001）。
  'profile-save',
  // 送った会話・スレッドと、送った順番の番号（「戻る」で最新を出すため。lib/sentJumps.ts・Q-661）。
  'sent-jumps',
] as const

// 人ごとに、ブラウザ全体（localStorage）に覚える種類。これもログアウトで消す（消すのは lib/emojiMemory.ts の forgetEmojiMemory）。
// 中身に書いたときのログアウトの回数を持つので、ほかのタブの分は、読むときに捨てる。
export const USER_LOCAL_KEY_KINDS = [
  // 「最近使った絵文字」と肌の色（Q-527・Q-531）。
  'recent-emojis',
  'emoji-tone',
] as const

// 人ごとに分けて覚えないもの・この仕組み自身が使うもの（消す一覧に入れない理由つき）。rules.test.ts が、この一覧も使う。
export const NOT_USER_KEY_KINDS: Record<string, string> = {
  'last-place': 'localStorage に置く「最後に開いていた場所」。書いた中身ではないので、ログアウトでは消さない（Q-67）',
  'invite-auto-join': '人の番号は名前ではなく中身に入っている。このファイルが中身を読んで消す',
  'invite-expired': 'S-03 でログインが切れたことの覚え（lib/invite.ts・Q-308・Q-327）。ログインしていない人の画面の出し方で、誰のものでもない（中身はリンクの文字と切れ方だけ）。ログインし直したら S-03 が消す',
  'create-keys':
    '結果の分からない・「少し前に作っています」と聞かれた「作る」の合言葉（lib/createKeys.ts）。消すと、入り直してからのやり直しで 2 つできるので、ログアウトでは消さない（Q-600）。入れた文字は、そのままは置かない',
  'tab-probe': '書けるかを試して、すぐ消す（lib/tabStore.ts）',
  written: 'この仕組み自身が使う、書いたときのログアウトの回数の表。消すときに一緒に直す',
  'logged-out': 'この仕組み自身が使う、ログアウトした回数（localStorage）',
  'upload-cancels':
    'localStorage に置く、送れなかったアップロードの取り消しの合言葉（lib/uploadCancels.ts）。書いた中身ではなく、同じ人が入り直したときに送り直すので、ログアウトでは消さない',
  'invites-changed': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'drafts-changed': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'workspaces-changed': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
  'edit-gone': 'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない',
}

const AUTO_JOIN_KEY = 'raisechat:invite-auto-join'

// その人の、message-drafts 以外の名前を、このタブの sessionStorage から全部集める。
function userKeyNames(userId: number): string[] {
  const storage = window.sessionStorage
  const names: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i)
    if (name === null) {
      continue
    }
    for (const kind of USER_KEY_KINDS) {
      // この 2 つは、場所ごとに回数を持っていて、それぞれのファイルが消す（下の forgetMessageDrafts・forgetAttachmentDrafts）。
      if (kind === 'message-drafts' || kind === 'attachment-drafts') {
        continue
      }
      // 「raisechat:種類:12」と「raisechat:種類:12:3」は、人 12 のもの。「raisechat:種類:123」は別の人。
      const prefix = `raisechat:${kind}:${userId}`
      if (name === prefix || name.startsWith(`${prefix}:`)) {
        names.push(name)
      }
    }
  }
  return names
}

// 招待の「そのまま参加する」印が、その人のもので、回数 olderThan より前に置かれたものなら消す（なければ全部の回数で消す）。
function forgetAutoJoin(userId: number, olderThan?: number): boolean {
  const raw = window.sessionStorage.getItem(AUTO_JOIN_KEY)
  if (raw === null) {
    return false
  }
  const data: unknown = JSON.parse(raw)
  if (typeof data !== 'object' || data === null) {
    return false
  }
  const record = data as Record<string, unknown>
  if (record.userId !== userId) {
    return false
  }
  const n = typeof record.n === 'number' ? record.n : 0
  if (olderThan !== undefined && n >= olderThan) {
    return false
  }
  window.sessionStorage.removeItem(AUTO_JOIN_KEY)
  return true
}

// このタブで自分でログアウトしたとき：このタブから、その人の分を全部消し、このあと書かせない印を付ける。
// 人ごとに、本文を読んだ結果の覚えを、ログアウトの回数がいくつのときに消したか（consumeLogoutMark が使う）。
const bodyCacheClearedAt = new Map<number, number>()

export function forgetUserInTab(userId: number): void {
  // 先に印を付ける。消している途中・消したあとに来た書き込みを止めるため。
  closeUser(userId)
  // 本文を読んだ結果の覚え（メモリーの中）も消す。人ごとに分けていないので、全部消す（読み直すだけで困らない）。
  clearBodyCache()
  forgetMessageDrafts(userId)
  forgetTabCopies(userId)
  forgetAttachmentDrafts(userId)
  forgetEmojiMemory(userId)
  try {
    for (const name of userKeyNames(userId)) {
      window.sessionStorage.removeItem(name)
    }
    forgetAutoJoin(userId)
    writeWritten(userId, new Map())
  } catch {
    // 読めない・消せないとき。書かせない印は付いているので、このページの間は、新しく書かれない。
  }
}

// ほかのタブに「この人が自分でログアウトした」と知らせる：ログアウトした回数を 1 増やす。
export function announceLogout(userId: number): void {
  try {
    window.localStorage.setItem(logoutMarkKey(userId), String(logoutCount(userId) + 1))
  } catch {
    // 増やせないとき：ほかのタブは、そのタブに戻ったときにログインの画面に移る（今までどおり）が、書きかけは残る。
  }
}

// ほかのタブでの（このタブが知らないうちの）ログアウトより前に書いたものを、このタブから消す
// （送れていないメッセージは残す。Q-70）。何か消したら true。
export function consumeLogoutMark(userId: number): boolean {
  const count = logoutCount(userId)
  if (count === 0) {
    return false
  }
  // ほかのタブでログアウトした：本文を読んだ結果の覚え（メモリーの中）も全部消す。
  // ここは、タブに戻るたびの確かめでも呼ばれ、回数は一度ログアウトすると 0 に戻らないので、
  // 回数が前に消したときより増えたときだけ消す（毎回消すと、覚えが効かなくなる）。
  if (count > (bodyCacheClearedAt.get(userId) ?? 0)) {
    clearBodyCache()
    bodyCacheClearedAt.set(userId, count)
  }
  let removed = forgetMessageDrafts(userId, count)
  removed = forgetAttachmentDrafts(userId, count) || removed
  removed = forgetTabCopies(userId, count) || removed
  try {
    const written = readWritten(userId)
    for (const name of userKeyNames(userId)) {
      // 回数を覚えていないもの（前の版が書いた・書けなかった）は、0 で書いたものとして扱う。
      if ((written.get(name) ?? 0) < count) {
        window.sessionStorage.removeItem(name)
        written.delete(name)
        removed = true
      }
    }
    writeWritten(userId, written)
    removed = forgetAutoJoin(userId, count) || removed
  } catch {
    // 読めない・消せないとき：消せた分だけ。
  }
  return removed
}

// ほかのタブで、その人が自分でログアウトした知らせを受けたとき：古い分を消し、このあとの書き込みも止める
// （このタブでも、その人はもうログインしていない。遅れて届く返事で、消したものを生き返らせない）。
export function receiveLogout(userId: number): void {
  consumeLogoutMark(userId)
  closeUser(userId)
}

// このタブが覚えている人の番号を、全部集める（sessionStorage の名前から）。
function usersInTab(): Set<number> {
  // sessionStorage に書けず、ページの中に控えた分の人も入れる。
  const users = new Set<number>(usersWithCopies())
  const storage = window.sessionStorage
  for (let i = 0; i < storage.length; i++) {
    const match = /^raisechat:[a-z-]+:([1-9]\d*)(?::|$)/.exec(storage.key(i) ?? '')
    if (match !== null) {
      users.add(Number(match[1]))
    }
  }
  return users
}

// このタブが覚えている全部の人について、consumeLogoutMark をする（開いたとき・確かめ直したとき）。
export function sweepLogoutMarks(): void {
  try {
    for (const userId of usersInTab()) {
      consumeLogoutMark(userId)
    }
  } catch {
    // 読めないなら、消すものも読めない。
  }
}

// storage の知らせの名前から、ログアウトの回数の人の番号を取り出す。その名前でなければ null。
export function userIdFromLogoutMark(name: string | null): number | null {
  const match = /^raisechat:logged-out:([1-9]\d*)$/.exec(name ?? '')
  return match === null ? null : Number(match[1])
}
