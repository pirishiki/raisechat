// プロフィールの呼び出し（機能定義書の F-03。Q-199〜Q-211）。
//
// アバターのアップロードだけは、添付と同じく XMLHttpRequest を使う（送っている途中の進み具合を出すため）。
// アップロードしただけでは、サーバーはほかの画像を消さない（Q-908）。画面が、手放した画像の番号を「消して」と頼む。
// 返事が届かなかったアップロードは番号が分からないので頼めず、24 時間の片づけが消す。

import {
  EXPECTED_USER_HEADER,
  errorFromResponse,
  expectedUser,
  request,
  type ApiError,
  type ApiResult,
} from './client.ts'

// 1 人のプロフィール（サーバーの返事の形を、画面で使う形に直したもの）。
export type Profile = {
  id: number
  loginId: string
  displayName: string
  // アバターの画像の場所（?v= つき）。ないときは null（頭文字の丸を出す）。
  avatarUrl: string | null
  // ステータスの絵文字。なしは ''。
  statusEmoji: string
  statusText: string
  // 版の番号。名簿は、これが大きいときだけ書き換える（Q-208）。
  version: number
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0
}

// サーバーの返事の 1 つを、プロフィールの形に直す。形が違えば null。
export function toProfile(v: unknown): Profile | null {
  if (
    !isRecord(v) ||
    !isId(v.id) ||
    typeof v.login_id !== 'string' ||
    typeof v.display_name !== 'string' ||
    (v.avatar_url !== null && typeof v.avatar_url !== 'string') ||
    typeof v.status_emoji !== 'string' ||
    typeof v.status_text !== 'string' ||
    !isId(v.version)
  ) {
    return null
  }
  return {
    id: v.id,
    loginId: v.login_id,
    displayName: v.display_name,
    avatarUrl: v.avatar_url,
    statusEmoji: v.status_emoji,
    statusText: v.status_text,
    version: v.version,
  }
}

const badShape: ApiError = { kind: 'http', status: 500, code: 'internal', message: '' }

// 自分のプロフィール。
export async function getMyProfile(signal?: AbortSignal): Promise<ApiResult<Profile>> {
  const res = await request<unknown>('GET', '/api/me/profile', undefined, signal)
  if (!res.ok) {
    return res
  }
  const p = toProfile(res.data)
  return p === null ? { ok: false, error: badShape } : { ok: true, data: p }
}

// 名簿の読み直し（1 回に 100 人まで。見られない人は返ってこない）。
export async function listProfiles(ids: number[], signal?: AbortSignal): Promise<ApiResult<Profile[]>> {
  const res = await request<unknown>('GET', `/api/users/profiles?ids=${ids.join(',')}`, undefined, signal)
  if (!res.ok) {
    return res
  }
  if (!isRecord(res.data) || !Array.isArray(res.data.profiles)) {
    return { ok: false, error: badShape }
  }
  const list: Profile[] = []
  for (const v of res.data.profiles) {
    const p = toProfile(v)
    // 形の違う 1 人は使わない（ほかの人は使う）。
    if (p !== null) {
      list.push(p)
    }
  }
  return { ok: true, data: list }
}

// 保存で送るもの（変えた欄だけ。Q-200）。
export type ProfileChanges = {
  displayName?: string
  statusEmoji?: string
  statusText?: string
  avatar?: { uploadId: number } | { remove: true }
}

// 保存と締めの本文（同じ形）。baseVersion は、画面が見ている版（L-245）。
function saveBody(changes: ProfileChanges, baseVersion: number): Record<string, unknown> {
  const body: Record<string, unknown> = { base_version: baseVersion }
  if (changes.displayName !== undefined) {
    body.display_name = changes.displayName
  }
  if (changes.statusEmoji !== undefined) {
    body.status_emoji = changes.statusEmoji
  }
  if (changes.statusText !== undefined) {
    body.status_text = changes.statusText
  }
  if (changes.avatar !== undefined) {
    body.avatar = 'remove' in changes.avatar ? { remove: true } : { upload_id: changes.avatar.uploadId }
  }
  return body
}

// 保存する。版が古ければ断られる（staleProfileOf）。呼ぶのは lib/profileSave.ts だけ。
export async function saveProfile(changes: ProfileChanges, baseVersion: number): Promise<ApiResult<Profile>> {
  const res = await request<unknown>('POST', '/api/me/profile', saveBody(changes, baseVersion))
  if (!res.ok) {
    return res
  }
  const p = toProfile(res.data)
  return p === null ? { ok: false, error: badShape } : { ok: true, data: p }
}

// 「版が古い」（409）で断られた時の、サーバーの今の値。ほかの断りなら null。
export function staleProfileOf(error: ApiError): Profile | null {
  return error.kind === 'http' && error.code === 'profile_stale' ? toProfile(error.raw?.profile) : null
}

export type SettleAnswer = 'not_saved' | 'saved' | 'unknown'

// 返事の来なかった保存が入ったかを聞き、まだなら、もう入らないようにする（締め。Q-998）。渡すのは、その保存と同じ物。
export async function settleProfile(
  changes: ProfileChanges,
  baseVersion: number,
): Promise<ApiResult<{ answer: SettleAnswer; profile: Profile }>> {
  const res = await request<unknown>('POST', '/api/me/profile/settle', saveBody(changes, baseVersion))
  if (!res.ok) {
    return res
  }
  const v = res.data
  const profile = isRecord(v) ? toProfile(v.profile) : null
  const answer = isRecord(v) ? v.answer : undefined
  return profile === null || (answer !== 'not_saved' && answer !== 'saved' && answer !== 'unknown')
    ? { ok: false, error: badShape }
    : { ok: true, data: { answer, profile } }
}

// 使わなくなった保存前のアバターを消すよう頼む（失敗しても、あとの画像の保存か 24 時間の片づけで消えるので、結果は見ない）。
export function deleteAvatarUpload(uploadId: number): void {
  void request('POST', `/api/me/avatar-uploads/${uploadId}/delete`).catch(() => {})
}

// タブを閉じるときに、保存前のアバターを消すよう頼む。ページが消えたあとも送り切るよう keepalive を付ける
// （ふつうの呼び出しは、ページが消えると止まるため）。結果は見ない。
export function deleteAvatarUploadOnUnload(uploadId: number): void {
  const headers: Record<string, string> = {}
  const user = expectedUser()
  if (user !== null) {
    headers[EXPECTED_USER_HEADER] = String(user)
  }
  try {
    void fetch(`/api/me/avatar-uploads/${uploadId}/delete`, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      keepalive: true,
    }).catch(() => {})
  } catch {
    // 送れなくても、あとの画像の保存か 24 時間の片づけで消える（Q-909）。
  }
}

// 保存前のアバターが、まだサーバーにあるかを確かめる（Q-286）。
// ほかのタブで、あとから選んだ画像を保存した・24 時間たった、のあとは、見本は出ているのに、その画像はもうない（Q-909）。
// 画面はこれで早めに気づき、選び直してもらう。もう保存されて今のアバターになっている番号は「ある」と答える。
// 'present'＝ある、'gone'＝ない（サーバーが「見つかりません」not_found の 404 で答えた）、
// 'unknown'＝分からない（通信の失敗・あいだの仕組みの返事・ほかの断り）。
// 分からないときは画面は何もしない（保存のときに「使えなくなりました」で断られて戻る。Q-232）。
// ほかの呼び出しと同じ入り口（request）で GET する。そうすると、あいだの仕組みの 404（code がない）を「ない」と
// まちがえず、ログインが切れた・人が変わった（C-11）ときも画面全体に知らせる。画像は 256×256 なので、中身ごと読んでも軽い。
export async function checkAvatarUpload(uploadId: number): Promise<'present' | 'gone' | 'unknown'> {
  try {
    const res = await request<unknown>('GET', `/api/me/avatar-uploads/${uploadId}`)
    if (res.ok) {
      return 'present'
    }
    const err = res.error
    return err.kind === 'http' && err.status === 404 && err.code === 'not_found' ? 'gone' : 'unknown'
  } catch {
    return 'unknown'
  }
}

// 画像の場所に「この画面は誰のつもりか」を付ける（画像の部品はヘッダーを付けられないため。C-11）。
export function withUser(url: string): string {
  const user = expectedUser()
  if (user === null) {
    return url
  }
  return url + (url.includes('?') ? '&' : '?') + `user=${user}`
}

// アップロードの結果。
export type AvatarUpload = { id: number; previewUrl: string }

// 送っている途中で 30 秒のあいだ少しも進まなければ、届かないものとして扱う（F-03「アップロードの失敗」）。
export const AVATAR_UPLOAD_STALL_MS = 30_000
// 送り終えてから返事を待つ長さ（F-03「アップロードの失敗」）。サーバーはアバターを 1 枚ずつ作るので、
// 送り終えたあとに順番を待ち、大きな絵を開いて縮める間は、進み具合の知らせが来ない。30 秒で切ると、作っている途中で失敗にしてしまう。
export const AVATAR_RESPONSE_WAIT_MS = 120_000

// アップロードの持ち手。abort で送るのをやめる。
export type AvatarUploadHandle = {
  result: Promise<ApiResult<AvatarUpload> | { aborted: true }>
  abort: () => void
}

// アバターの画像を送る。onProgress は 0〜1。
export function uploadAvatar(file: File, onProgress: (ratio: number) => void): AvatarUploadHandle {
  const xhr = new XMLHttpRequest()
  let settled = false
  let aborted = false
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  let resolveResult: (value: ApiResult<AvatarUpload> | { aborted: true }) => void = () => {}
  const finish = (value: ApiResult<AvatarUpload> | { aborted: true }) => {
    if (settled) {
      return
    }
    settled = true
    if (stallTimer !== null) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
    resolveResult(value)
  }
  // 進んだら、止まったと見るまでの時計を巻き直す。送り終えたあとは、返事を待つ長い時計にする。
  // 時間が来たら xhr をやめる（添付とちがい、返事は捨ててよい：新しい画像ができても、前の保存前のアバターは消えない。Q-908）。
  const rearm = (ms: number) => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer)
    }
    stallTimer = setTimeout(() => {
      finish({ ok: false, error: { kind: 'network' } })
      xhr.abort()
    }, ms)
  }

  const result = new Promise<ApiResult<AvatarUpload> | { aborted: true }>((resolve) => {
    resolveResult = resolve
    xhr.upload.onprogress = (event) => {
      rearm(AVATAR_UPLOAD_STALL_MS)
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(1, event.loaded / event.total))
      }
    }
    // 送り終えた：ここからは返事を待つ時計（進み具合の知らせはもう来ない）。
    xhr.upload.onload = () => {
      onProgress(1)
      rearm(AVATAR_RESPONSE_WAIT_MS)
    }
    xhr.onload = () => {
      let data: unknown = null
      try {
        data = xhr.responseText === '' ? null : JSON.parse(xhr.responseText)
      } catch {
        data = null
      }
      if (xhr.status === 201 && isRecord(data) && isId(data.id) && typeof data.preview_url === 'string') {
        finish({ ok: true, data: { id: data.id, previewUrl: data.preview_url } })
        return
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        // サーバーのものでない成功の返事は、届かなかったものとして扱う（C-14）。
        finish({ ok: false, error: { kind: 'network' } })
        return
      }
      finish({ ok: false, error: errorFromResponse(xhr.status, data, '/api/me/avatar-uploads', null) })
    }
    xhr.onerror = () => finish({ ok: false, error: { kind: 'network' } })
    xhr.onabort = () => finish(aborted ? { aborted: true } : { ok: false, error: { kind: 'network' } })
    xhr.open('POST', '/api/me/avatar-uploads')
    xhr.withCredentials = true
    const user = expectedUser()
    if (user !== null) {
      xhr.setRequestHeader(EXPECTED_USER_HEADER, String(user))
    }
    if (file.type !== '') {
      xhr.setRequestHeader('Content-Type', file.type)
    }
    rearm(AVATAR_UPLOAD_STALL_MS)
    xhr.send(file)
  })

  return {
    result,
    abort: () => {
      aborted = true
      finish({ aborted: true })
      xhr.abort()
    },
  }
}
