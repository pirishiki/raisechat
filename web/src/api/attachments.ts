// 画像・動画の添付の呼び出し（機能定義書の F-16。Q-178〜Q-190）。
//
// アップロードだけは fetch ではなく XMLHttpRequest（エックス エム エル エイチ ティー ティー ピー リクエスト）を使う。
// fetch では、送っている途中の進み具合（何 % 送ったか）が分からないため（F-16「送る前」の進み具合の線）。

import {
  EXPECTED_USER_HEADER,
  REQUEST_TIMEOUT_MS,
  errorFromResponse,
  expectedUser,
  request,
  type ApiError,
  type ApiResult,
} from './client.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { beginUpload, endUpload } from '../lib/uploadCancels.ts'

// 添付 1 つ（サーバーの返事の形を、画面で使う形に直したもの）。
export type Attachment = {
  id: number
  kind: 'image' | 'video'
  contentType: string
  sizeBytes: number
  fileName: string
  // 画面に出す形の縦横。動画で測れなかったときは null（Q-183）。
  width: number | null
  height: number | null
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function toSide(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 10000 ? v : null
}

// サーバーの返事の 1 つを、添付の形に直す。形が違えば null。
export function toAttachment(v: unknown): Attachment | null {
  if (
    !isRecord(v) ||
    typeof v.id !== 'number' ||
    !Number.isSafeInteger(v.id) ||
    v.id <= 0 ||
    (v.kind !== 'image' && v.kind !== 'video') ||
    typeof v.content_type !== 'string' ||
    typeof v.size_bytes !== 'number' ||
    typeof v.file_name !== 'string'
  ) {
    return null
  }
  const width = toSide(v.width)
  const height = toSide(v.height)
  return {
    id: v.id,
    kind: v.kind,
    contentType: v.content_type,
    sizeBytes: v.size_bytes,
    fileName: v.file_name,
    // 縦横は、両方あるときだけ使う。
    width: width !== null && height !== null ? width : null,
    height: width !== null && height !== null ? height : null,
  }
}

// 添付の並びを直す。形の違うものは外す。届かないとき（かたまり 14 より前の形）は空。
export function toAttachments(v: unknown): Attachment[] {
  if (!Array.isArray(v)) {
    return []
  }
  return v.flatMap((item) => {
    const a = toAttachment(item)
    return a === null ? [] : [a]
  })
}

// タブに覚えた添付（Attachment の形のまま JSON にしたもの）を読み直す。形が違うものは外す。
// サーバーの返事とは名前の付け方が違う（contentType と content_type）ので、名前を戻してから同じ確かめを通す。
export function fromStoredAttachments(v: unknown): Attachment[] {
  if (!Array.isArray(v)) {
    return []
  }
  return toAttachments(
    v.map((a) =>
      isRecord(a)
        ? {
            id: a.id,
            kind: a.kind,
            content_type: a.contentType,
            size_bytes: a.sizeBytes,
            file_name: a.fileName,
            width: a.width,
            height: a.height,
          }
        : null,
    ),
  )
}

// 中身の種類ごとの、名前の最後（拡張子）。先頭が、足すときに使うもの（サーバーの media.DownloadName と同じ表）。
const EXTENSIONS: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg', '.jpe', '.jfif'],
  'image/png': ['.png'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
  'video/mp4': ['.mp4', '.m4v'],
  'video/webm': ['.webm'],
}

// ダウンロードさせるときのファイル名（Q-194）。名前の最後（拡張子）が中身の種類と合わなければ、中身に合わせる
// （中身が PNG なのに「a.jpg」なら「a.png」。合わない名前で保存すると、開けないファイルになるため）。
// サーバーの Content-Disposition（media.DownloadName）と同じ決まり：
//   合っている（大文字・小文字は問わない）→ そのまま／別の拡張子 → 置き換える／ない（点がない・先頭の点だけ・最後が点）→ 足す。
export function downloadName(fileName: string, contentType: string): string {
  const exts = EXTENSIONS[contentType]
  if (exts === undefined) {
    return fileName
  }
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) {
    return fileName.replace(/\.+$/, '') + exts[0]
  }
  const ext = fileName.slice(dot).toLowerCase()
  return exts.includes(ext) ? fileName : fileName.slice(0, dot) + exts[0]
}

// 添付のファイルの URL。?user= は、ほかのタブで人が変わったときに、前の人の画面に出さないための印（C-11）。
// download が true なら、元のファイル名でダウンロードさせる（画像を大きく見る画面の「保存」）。
export function attachmentUrl(id: number, download = false): string {
  const params = new URLSearchParams()
  const user = expectedUser()
  if (user !== null) {
    params.set('user', String(user))
  }
  if (download) {
    params.set('download', '1')
  }
  const query = params.toString()
  return `/api/attachments/${id}${query !== '' ? `?${query}` : ''}`
}

// 添付が読めなかった（img・video の読み込みの失敗・「保存」）ときに、理由をサーバーに聞き直す（F-16「読み込めなかったとき」）。
// img・video は、断られた理由（ログインが切れた・人が変わった）を画面に教えてくれない。そのままだと
// 「読み込めませんでした」と「もう一度」が出るだけで、押しても読めず、理由も分からない。
// そこで同じ URL を、最初の 1 バイトだけ（Range）読み直す（100MB の動画でも、全部は読まない）。
// 断りの返事は、ほかの呼び出しと同じ道（errorFromResponse）に通す。ログインが切れた・人が変わったなら、
// そこで画面全体に知らせが出て、ログインの画面へ移る・確かめ直す（F-02・C-11）。それ以外は何もしない。
export async function probeAttachment(id: number): Promise<void> {
  const path = `/api/attachments/${id}`
  const headers: Record<string, string> = { Range: 'bytes=0-0' }
  const user = expectedUser()
  if (user !== null) {
    headers[EXPECTED_USER_HEADER] = String(user)
  }
  try {
    const res = await fetch(attachmentUrl(id), {
      headers,
      credentials: 'same-origin',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (res.ok) {
      return
    }
    let data: unknown
    try {
      data = JSON.parse(await res.text())
    } catch {
      data = undefined
    }
    errorFromResponse(res.status, data, path, user)
  } catch {
    // 届かない・時間切れ。「読み込めませんでした」と「もう一度」のままでよい（通信のせいなので、押せば直りうる）。
  }
}

// アップロードが「届かない」で終わったときに、本当の理由を聞き直す（Q-195）。
// サーバーは、ログインしていない・人が変わった、のときは、残りが 256KB 以上なら本文を読まずに断る（誰でも 100MB を読ませられないように）。
// そのときブラウザは返事を読めず「届かない」になるので、同じ宛先へ、中身が空の送信をして理由を聞く。
// 空の送信は、断りの順（ログイン → 会話に書けるか → 送っていない数 → 中身）のとおりに答えが返り、行は作られない。
//   - ログインしていない・人が変わった：errorFromResponse が、画面全体に知らせる（ログインの画面・確かめ直し）
//   - 会話に書けない・30 個：その断りを返す（呼んだ側が、見本か断られた行に理由を出す）
//   - 中身の断り（空なので種類が分からない）・届かない：null（本当に通信のせいだった。「もう一度」のまま）
export async function probeUpload(userId: number, workspaceId: number, conversationId: number): Promise<ApiError | null> {
  const path = `/api/workspaces/${workspaceId}/conversations/${conversationId}/attachments`
  try {
    const res = await fetch(`${path}?name=probe`, {
      method: 'POST',
      headers: { [EXPECTED_USER_HEADER]: String(userId) },
      credentials: 'same-origin',
      body: new Blob([]),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    let data: unknown
    try {
      data = JSON.parse(await res.text())
    } catch {
      data = undefined
    }
    if (res.ok) {
      // 空のファイルが通ることはない（通ったら、その添付は使わないので消す）。
      const a = isRecord(data) ? toAttachment(data.attachment) : null
      if (a !== null) {
        void removeAttachment(a.id, userId)
      }
      return null
    }
    const error = errorFromResponse(res.status, data, path, userId)
    if (error.kind !== 'http' || error.code === 'attachment_unsupported' || error.code === 'bad_request') {
      return null
    }
    return error
  } catch {
    return null
  }
}

// アップロードの途中で、これだけの間少しも進まなければ、届かないものとして止める（F-16「アップロードの失敗」）。
// 大きい動画は全体で何分もかかることがあるので、全体の時間ではなく「進まない時間」で見る。
export const UPLOAD_STALL_MS = 30_000

export type UploadHandle = {
  // 結果。やめた（abort）ときは { aborted: true }。
  result: Promise<ApiResult<Attachment> | { aborted: true }>
  // 送るのをやめる（「×」）。
  abort: () => void
}

// ファイルをアップロードする。onProgress には、送った割合（0〜1）を渡す。
// 動画の縦横（画面が測ったもの。Q-183）は、あるときだけ付ける。
// userId は、ファイルを選んだ人。送る瞬間の「今の人」ではなく、いつもこの人のつもりで送る（C-11）。
// 待っている間にほかのタブで人が変わっていたら、サーバーが「人が変わっています」で断る（前の人のファイルを、
// 新しい人のものとして入れない）。
//
// 本文を送り終えたあと（upload.onload のあと）は、サーバーがもう確定しているかもしれない。
// そのあとの「やめる」（abort）・30 秒の待ちでは、返事を捨てずに待ち、成功が届いたらすぐ消すことを頼む
// （外したのにサーバーに残って、送っていない 30 個の枠を 24 時間ふさがない。Q-182・Q-189）。
//
// 成功が届かないまま終わったとき（届かない・30 秒・「×」・サーバーの中の失敗）は、アップロードごとに作った合言葉（?key=）で
// 取り消しも頼む（lib/uploadCancels.ts）。サーバーは受け取ったのに返事だけが届かなかった場合も、残った添付を消せる。
// 合言葉は送り始める前に覚えるので、送っている途中でタブを閉じても、次の読み込みのあとに取り消せる。
export function uploadAttachment(
  userId: number,
  workspaceId: number,
  conversationId: number,
  file: Blob,
  fileName: string,
  size: { width: number; height: number } | null,
  onProgress: (ratio: number) => void,
): UploadHandle {
  // アップロードの合言葉（取り消しに使う）。もう一度送るときは、新しく作る（このアップロードとは別のもの）。
  const uploadKey = newClientKey()
  const params = new URLSearchParams({ name: fileName, key: uploadKey })
  if (size !== null) {
    params.set('width', String(size.width))
    params.set('height', String(size.height))
  }
  const path = `/api/workspaces/${workspaceId}/conversations/${conversationId}/attachments`
  // 合言葉の札を取り、送っている途中として覚えてから送る（lib/uploadCancels.ts）。
  const ready = beginUpload(userId, uploadKey)
  const xhr = new XMLHttpRequest()
  // 送り始めたか（札を待っている間に「×」で外されたら、送らずに終える）。
  let started = false
  let aborted = false
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  let stalled = false
  // 本文を送り終えたか。送り終えたあとは xhr.abort() で返事を捨てない。
  let sentAll = false
  // 結果をもう返したか（やめた・30 秒待った）。そのあとに成功が届いたら、その添付は消す。
  let settled = false

  // 結果を返す口（下の Promise の中で受け取る。「やめる」からも使うので外に置く）。
  let resolveResult: (value: ApiResult<Attachment> | { aborted: true }) => void = () => {}
  const finish = (value: ApiResult<Attachment> | { aborted: true }) => {
    if (settled) {
      return
    }
    if (stallTimer !== null) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
    settled = true
    // 成功が届かないまま終えた（届かない・30 秒・やめた）・サーバーの中の失敗（作りかけの行を消すのにも失敗したかもしれない）は、
    // サーバーで確定していたかもしれないので、取り消しを頼む。
    // サーバーのはっきりした断り（4xx）は、行を作る前に断っているので頼まない（覚えた合言葉も忘れる）。
    // 送り始める前に終えたものは、サーバーに何も届いていないので頼まない。
    const unsure =
      started && ('aborted' in value || (!value.ok && (value.error.kind === 'network' || value.error.status >= 500)))
    void endUpload(userId, uploadKey, unsure ? 'cancel' : 'done')
    resolveResult(value)
  }

  const result = new Promise<ApiResult<Attachment> | { aborted: true }>((resolve) => {
    resolveResult = resolve
    // 進んだら、止まったと見るまでの時計を巻き直す。
    const rearm = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer)
      }
      stallTimer = setTimeout(() => {
        stalled = true
        if (sentAll) {
          // 送り終えたあと：返事は捨てない（あとで成功が届いたら消す）。ここでは届かなかったものとして返す。
          finish({ ok: false, error: { kind: 'network' } })
          return
        }
        xhr.abort()
      }, UPLOAD_STALL_MS)
    }

    xhr.upload.onprogress = (event) => {
      rearm()
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(1, event.loaded / event.total))
      }
    }
    // 送り終えて、返事を待っている間も、進まない時間として数える（サーバーが黙ったまま、いつまでも待たない）。
    xhr.upload.onload = () => {
      sentAll = true
      onProgress(1)
      rearm()
    }
    xhr.onload = () => {
      let data: unknown
      try {
        data = xhr.responseText === '' ? undefined : JSON.parse(xhr.responseText)
      } catch {
        data = undefined
      }
      if (xhr.status === 201 && isRecord(data)) {
        const a = toAttachment(data.attachment)
        if (a !== null) {
          if (settled) {
            // もうやめた・あきらめた添付が、サーバーで確定していた。すぐ消す。
            void removeAttachment(a.id, userId)
            return
          }
          finish({ ok: true, data: a })
          return
        }
      }
      if (settled) {
        return
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        // 成功なのに形が違う。届かなかったものとして扱う（もう一度で直るかもしれない）。
        finish({ ok: false, error: { kind: 'network' } })
        return
      }
      const error: ApiError = errorFromResponse(xhr.status, data, path, userId)
      finish({ ok: false, error })
    }
    xhr.onerror = () => {
      if (!settled) {
        finish({ ok: false, error: { kind: 'network' } })
      }
    }
    xhr.onabort = () => {
      if (settled) {
        return
      }
      // 自分でやめた（「×」）ときだけ「やめた」。進まなくなって止めたときは、届かなかったものとして扱う。
      finish(aborted && !stalled ? { aborted: true } : { ok: false, error: { kind: 'network' } })
    }
    void ready.then(() => {
      // 札を待っている間に「×」で外された。取れた札と、書いた「送っている途中」の印を片づける（送っていないので取り消しは要らない）。
      if (settled) {
        void endUpload(userId, uploadKey, 'done')
        return
      }
      started = true
      try {
        xhr.open('POST', `${path}?${params.toString()}`)
        xhr.withCredentials = true
        xhr.setRequestHeader(EXPECTED_USER_HEADER, String(userId))
        rearm()
        xhr.send(file)
      } catch {
        // 送り始めでブラウザが断った。届かなかったものとして終える（送れていたかもしれないので、取り消しも頼む）。
        finish({ ok: false, error: { kind: 'network' } })
      }
    })
  })

  return {
    result,
    abort: () => {
      aborted = true
      if (!started) {
        // まだ送り始めていない（札を待っている）。送らずに終える。
        finish({ aborted: true })
        return
      }
      if (sentAll) {
        // 送り終えたあと：返事を待ち、成功なら消す（上の onload）。呼んだ側には、もうやめたと返す。
        finish({ aborted: true })
        return
      }
      xhr.abort()
    },
  }
}

// まだ送っていない添付を、サーバーから消す（「×」・編集の「キャンセル」など。Q-189）。
// 失敗しても画面には出さない（24 時間の片づけで消える）。
// userId は、その添付をアップロードした人。今の画面の人と違えば頼まない（ほかのタブで人が変わった。
// 新しい人のつもりで頼んでも、その人の添付ではないので消えない。24 時間の片づけに任せる）。
export async function removeAttachment(id: number, userId: number): Promise<void> {
  if (expectedUser() !== userId) {
    return
  }
  try {
    await request<unknown>('POST', `/api/attachments/${id}/delete`)
  } catch {
    // 呼び出しをやめた・届かない。片づけに任せる。
  }
}
