// 招待リンク（F-24・F-31）で、いくつもの画面が使う小さな部品。

import { INVITE_TOKEN_PATTERN } from '../api/invites.ts'
import { CLIENT_KEY_PATTERN } from './newWorkspaceDraft.ts'
import { safeNext } from './next.ts'
import { isClosed, logoutCount, noteWritten } from './tabGuard.ts'

// 使えないリンクのときに出す文（機能定義書の F-24・F-31）。
export const INVITE_UNUSABLE_MESSAGE = 'この招待リンクは使えません。オーナーに新しいリンクをもらってください。'

// 招待リンクを開いた画面の場所。
export function invitePath(token: string): string {
  return `/invite/${token}`
}

// 人に渡すリンクの全部（https://…/invite/…）。
export function inviteUrl(token: string): string {
  return window.location.origin + invitePath(token)
}

// 戻り先（URL の next）が招待リンクなら、そのリンクの文字を返す。違えば null。
// 登録・ログインの画面が、「招待リンクから来た人か」を知るのに使う。
export function inviteTokenFromNext(next: string | null): string | null {
  if (next === null) {
    return null
  }
  // 先に、安全な「このアプリの中の場所」に直す（外のサイトを指すものなどは、ここで / になる）。
  const match = /^\/invite\/([^/?#]+)$/.exec(safeNext(next))
  if (match === null || !INVITE_TOKEN_PATTERN.test(match[1])) {
    return null
  }
  return match[1]
}

// 残りの長さの文（F-24・F-31）。日と時間は、端数を切り上げる。
// 切り捨てにすると、作って 1 秒たっただけで「残り 6 日」になり、7 日あるリンクが 6 日に見える。
//   - 1 日（86,400 秒）より長い：日で出す（「残り 7 日」〜「残り 2 日」）
//   - 1 時間（3,600 秒）より長い：時間で出す（「残り 24 時間」〜「残り 2 時間」）
//   - それ以下：「残り 1 時間未満」
export function remainingLabel(seconds: number): string {
  if (seconds > 86400) {
    return `残り ${Math.ceil(seconds / 86400)} 日`
  }
  if (seconds > 3600) {
    return `残り ${Math.ceil(seconds / 3600)} 時間`
  }
  return '残り 1 時間未満'
}

// ---- 登録・ログインの画面に渡す覚え書き ----
//
// 招待の画面は、リンクを確かめたときにワークスペースの名前を読めている。登録の画面へ移るときに、
// それを行き先に一緒に渡す（react-router の state）と、登録の画面は、聞き直さずに、開いた瞬間から知らせを出せる。
export type InviteNoticeHint = { inviteToken: string; inviteWorkspaceName: string }

export function inviteNoticeHint(token: string, workspaceName: string): InviteNoticeHint {
  return { inviteToken: token, inviteWorkspaceName: workspaceName }
}

// 覚え書きから、このリンクのワークスペースの名前を取り出す。なければ（直接開いた・読み込み直した）null。
// 覚え書きは、どんな形で来るか分からないもの（unknown）として、形を確かめてから使う。
export function nameFromHint(hint: unknown, token: string): string | null {
  if (typeof hint !== 'object' || hint === null) {
    return null
  }
  const record = hint as Record<string, unknown>
  return record.inviteToken === token && typeof record.inviteWorkspaceName === 'string'
    ? record.inviteWorkspaceName
    : null
}

// ---- S-03 でログインが切れて、ログインし直しに行くとき（Q-308・Q-327） ----
//
// 招待リンクの画面でログインが切れたら、ログインの画面へ移す（戻り先はその招待リンク。誰のものでもない入口なので、
// 「誰の戻り先か」は付けない。U-03）。このときのログイン・登録は、S-02 の「招待リンクから来た」の入り方ではないので、
// 「そのまま参加する」の印（Q-45）を置かず、「そのまま参加します」の知らせも出さない（戻ったら「参加しますか？」をもう一度）。
// 見分けは、行き先に付ける state の印（ログインと登録の画面を行き来しても、リンクが state を持ちこす）。
export type InviteReloginState = { inviteRelogin: string }

export function inviteReloginState(token: string): InviteReloginState {
  return { inviteRelogin: token }
}

export function isInviteRelogin(state: unknown, token: string | null): boolean {
  return (
    token !== null &&
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>).inviteRelogin === token
  )
}

// S-03 の呼び出し（リンクの確かめ・「参加する」）が「ログインしていない」と断られたリンク（このタブの中だけ。読み込み直したら忘れる）。
// 断られた部品は、ログインしていない人の画面に作り直されて消えるので、作り直された側が、これを見て出し方を決める：
//   join：「参加する」を押して切れていた → ログインの画面へ移す（Q-308）
//   check：リンクを確かめている間に切れていた → 「ログインが切れています。…」と「ログイン」のリンク（Q-327）
//   なし：S-03 の呼び出しの外で気づいた（タブに戻ったときの確かめ直し・ほかのタブでのログアウト）
//         → ログインしていない人と同じく、リンクを確かめて S-01 へ（Q-307）
// 読み込み直しても同じ出し方にする（画面設計書 4.8 の S-03「ログインが切れています」 × 読み込み直し）ため、タブの中（sessionStorage）に置く。
// 誰のものでもない（ログインしていない人の画面の出し方）ので、人ごとには分けない。ログインし直したら消す。
export type InviteExpiry = 'join' | 'check'
const INVITE_EXPIRED_KEY = 'raisechat:invite-expired'

export function noteInviteExpired(token: string, how: InviteExpiry): void {
  try {
    window.sessionStorage.setItem(INVITE_EXPIRED_KEY, JSON.stringify({ token, how }))
  } catch {
    // 置けないときは、ログインしていない人と同じ出し方（リンクを確かめて S-01 へ）になる。招待リンクは捨てない。
  }
}

export function inviteExpiryOf(token: string): InviteExpiry | null {
  try {
    const raw = window.sessionStorage.getItem(INVITE_EXPIRED_KEY)
    if (raw === null) {
      return null
    }
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null) {
      return null
    }
    const record = data as Record<string, unknown>
    if (record.token !== token) {
      return null
    }
    return record.how === 'join' || record.how === 'check' ? record.how : null
  } catch {
    return null
  }
}

export function clearInviteExpired(): void {
  try {
    window.sessionStorage.removeItem(INVITE_EXPIRED_KEY)
  } catch {
    // 消せなくても、動きは変えない。
  }
}

// ---- 「そのまま参加する」の印（Q-45） ----
//
// 招待リンクから登録・ログインの画面に移り、その画面で自分で登録・ログインした人は、確かめなしで参加する。
// ほかの入り方でログインした状態になった人（ほかのタブで別の人がログインした、など）には、確かめを出す。
// この 2 つを分けるために、登録・ログインの画面が、送信に成功したときに「このリンクに、この人が、そのまま参加する」
// という印を、このタブの中（sessionStorage）に置く。招待の画面は、印がリンクと人の両方に合うときだけ、そのまま参加する。
// 印を置けない・読めないブラウザでは、確かめを出す側に倒れる（黙って参加させない）。
//
// 印には、置いた時刻も入れる。「登録・ログインした直後」だけに効かせるため。
// 使われないまま残った印（招待の画面に移る前に、ほかへ行った）が、何時間もあとに同じリンクを開いたときに
// 効いてしまうと、確かめなしで参加することになる。

const AUTO_JOIN_KEY = 'raisechat:invite-auto-join'

// 印が効く長さ。登録・ログインの返事から、招待の画面がリンクを確かめ終えるまでの時間なので、短くてよい。
export const AUTO_JOIN_TTL_MS = 5 * 60 * 1000

export function markAutoJoin(token: string, userId: number): void {
  try {
    // n は、置いたときのその人のログアウトの回数（Q-73）。ログインした直後に置く印なので、そのあとの確かめで
    // 「ログアウトより前の古い印」と間違えて消さないように、今の回数を入れておく。
    window.sessionStorage.setItem(
      AUTO_JOIN_KEY,
      JSON.stringify({ token, userId, at: Date.now(), n: logoutCount(userId) }),
    )
  } catch {
    // 置けなくても、動きは変えない（招待の画面が、確かめを出す）。
  }
}

// 今ある印を読む。形が違う・読めないときは null。
function readAutoJoin(): { token: string; userId: number; at: number } | null {
  try {
    const raw = window.sessionStorage.getItem(AUTO_JOIN_KEY)
    if (raw === null) {
      return null
    }
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null) {
      return null
    }
    const record = data as Record<string, unknown>
    if (typeof record.token !== 'string' || typeof record.userId !== 'number' || typeof record.at !== 'number') {
      return null
    }
    return { token: record.token, userId: record.userId, at: record.at }
  } catch {
    return null
  }
}

// 印が、このリンクとこの人のもので、置いてから時間がたちすぎていないか。読むだけで、消さない
// （React は、開発中、画面の最初の計算を 2 回動かす。読むときに消すと、2 回目で印がなくなる）。
export function hasAutoJoin(token: string, userId: number): boolean {
  const mark = readAutoJoin()
  if (mark === null || mark.token !== token || mark.userId !== userId) {
    return false
  }
  // 未来の時刻の印（PC の時計を戻した）も、使わない。
  const age = Date.now() - mark.at
  return age >= 0 && age <= AUTO_JOIN_TTL_MS
}

// 印を消す。消すのは、このリンクとこの人の印だけ
// （あとから置かれた、別のリンク・別の人の印を、前の画面が消してしまわないように）。
export function clearAutoJoin(token: string, userId: number): void {
  const mark = readAutoJoin()
  if (mark === null || mark.token !== token || mark.userId !== userId) {
    return
  }
  try {
    window.sessionStorage.removeItem(AUTO_JOIN_KEY)
  } catch {
    // 消せなくても、印は、リンクと人が合い、置いてから 5 分以内のときにしか使われない。
  }
}

// ---- 「新しいリンクを作る」の合言葉（C-04） ----
//
// 送ったのに返事が届かず、画面を読み込み直してからやり直したときも、同じ合言葉を使うために、
// 返事が来るまで、このタブの中に覚える（合言葉が変わると、サーバーは別の送信と見て、リンクが 2 つできる）。
// 人ごと・ワークスペースごとに分ける。

function pendingKeyName(userId: number, workspaceId: number): string {
  return `raisechat:invite-create-key:${userId}:${workspaceId}`
}

export function readPendingCreateKey(userId: number, workspaceId: number): string | null {
  try {
    const raw = window.sessionStorage.getItem(pendingKeyName(userId, workspaceId))
    return raw !== null && CLIENT_KEY_PATTERN.test(raw) ? raw : null
  } catch {
    return null
  }
}

// 合言葉を覚える。覚えられたら true、覚えられなかったら false を返す
// （呼ぶ側は、false のとき、画面に知らせを出す。newWorkspaceDraft.ts の writeDraft と同じ流儀）。
export function writePendingCreateKey(userId: number, workspaceId: number, key: string): boolean {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67・tabGuard.ts）。
  // 画面はもう消えるところなので、「覚えておけません」の知らせは出さない（true を返す。ほかの書く部品と同じ）。
  // 送っても、サーバーが「ログインしていない」と断る。
  if (isClosed(userId)) {
    return true
  }
  try {
    window.sessionStorage.setItem(pendingKeyName(userId, workspaceId), key)
    // 書いたときのログアウトの回数を覚える（Q-73）。
    noteWritten(userId, pendingKeyName(userId, workspaceId))
    return true
  } catch {
    // 書けなかった（入れ物がいっぱい・ブラウザの設定で止められている）。
    // この画面を開いている間は、合言葉を手元に持っているので守れる。読み込み直すと守れない。
    return false
  }
}

// 覚えてある合言葉が key のときだけ、消す（あとから覚えた別の合言葉を、前の送信の返事が消さないように）。
export function clearPendingCreateKey(userId: number, workspaceId: number, key: string): void {
  try {
    const name = pendingKeyName(userId, workspaceId)
    if (window.sessionStorage.getItem(name) === key) {
      window.sessionStorage.removeItem(name)
    }
  } catch {
    // 消せなくても、動きは変えない（画面は、手元の合言葉を先に使う）。
  }
}

// このタブの中に、合言葉を覚えておけるか。設定の画面を開いたときに、1 回書いてみて確かめる。
export function canRememberCreateKey(): boolean {
  const probe = 'raisechat:invite-create-key:probe'
  try {
    window.sessionStorage.setItem(probe, '1')
    window.sessionStorage.removeItem(probe)
    return true
  } catch {
    return false
  }
}

// ---- 「作る」の結果が出た、という知らせ ----
//
// 「新しいリンクを作る」の返事を待っている間に、設定の画面を離れて、また開くことがある。
// 返事は、片づけられた前の画面に届く。今出ている画面は、それを知らないので、
//   - 使い終わった合言葉を持ったまま、次の「作る」で同じ合言葉を送る（押しても、同じリンクが返るだけ）
//   - 作られたリンクが、一覧に出ない
// となる。前の画面は、結果が出たことを、ページ全体の知らせ（window のイベント）で伝える。

export const INVITE_CREATE_SETTLED_EVENT = 'raisechat:invite-create-settled'

export type InviteCreateSettled = {
  workspaceId: number
  // 使い終わった合言葉。
  clientKey: string
  // リンクが作られたか（はっきり断られたときは false）。
  created: boolean
}

export function announceInviteCreateSettled(detail: InviteCreateSettled): void {
  window.dispatchEvent(new CustomEvent<InviteCreateSettled>(INVITE_CREATE_SETTLED_EVENT, { detail }))
}

// 知らせの中身を取り出す。形が違うときは null。
export function inviteCreateSettledOf(event: Event): InviteCreateSettled | null {
  const detail: unknown = (event as CustomEvent<unknown>).detail
  if (typeof detail !== 'object' || detail === null) {
    return null
  }
  const record = detail as Record<string, unknown>
  if (
    typeof record.workspaceId !== 'number' ||
    typeof record.clientKey !== 'string' ||
    typeof record.created !== 'boolean'
  ) {
    return null
  }
  return { workspaceId: record.workspaceId, clientKey: record.clientKey, created: record.created }
}
