import { markWorkspaceGone } from '../lib/goneWorkspaces.ts'

// サーバーを呼ぶ、一番下の部品。どの呼び出しも、ここを通す。

// 呼び出しの失敗。
// network: サーバーに届かなかった（通信が切れている・サーバーが止まっている）
// http: サーバーが「できない」と答えた（code に種類、message に画面に出せる文）
export type ApiError =
  | { kind: 'network' }
  | {
      kind: 'http'
      status: number
      code: string
      message: string
      // 入力ごとの理由（code が validation のとき）
      fields?: Record<string, string>
      // また試せるようになるまでの秒数（code が locked のとき）
      retryAfterSeconds?: number
      // 返事の中身そのもの（エラーごとに足した中身を読むとき。編集の edit_conflict の current など）。
      raw?: Record<string, unknown>
    }

// 呼び出しの結果。失敗しても例外を投げず、結果として返す
// （呼ぶ側が、失敗の扱いを書き忘れたまま動いてしまわないように）。
// status は、成功の番号（200・201 など）。「作る」の応答が、新しく作った（201）のか、前に作ったもの（200）かを見分けるために使う。
export type ApiResult<T> = { ok: true; data: T; status?: number } | { ok: false; error: ApiError }

// 「作る」の応答が、新しく作らずに、前に作ったものを返したものか（同じ合言葉が 2 回届いた。C-04・Q-601）。
export function isReplayed(result: ApiResult<unknown>): boolean {
  return result.ok && result.status === 200
}

// 「ログインしていない」とサーバーが答えたときに、画面全体に知らせる合図の名前。
// ほかのタブでログアウトしたあと、開いたままの画面で操作したときに届く（F-02）。
export const UNAUTHENTICATED_EVENT = 'raisechat:unauthenticated'

// この画面が「自分は、この人としてログインしているつもり」という人の番号。ログインしていなければ null。
// ログインの状態を持つ部品（AuthProvider）が、状態が変わるたびに入れる。
//
// どの呼び出しにも、この番号を付けて送る。ログインの札（Cookie）は、ブラウザの全部のタブで 1 つなので、
// 別のタブでログアウトして別の人でログインすると、開いたままのこの画面は前の人のままなのに、
// 呼び出しには新しい人の札が付く。サーバーは、番号と札の人が違えば断る（code が user_changed）。
// こうしないと、前の人が入れた名前・文が、新しい人のものとして作られてしまう。
let expectedUserId: number | null = null

export function setExpectedUser(userId: number | null): void {
  expectedUserId = userId
}

// 今の「この人のつもり」の番号（ログインしていなければ null）。fetch を使わない呼び出し
// （アップロードの XHR・画像の URL の ?user=）が、同じ番号を付けるために読む。
export function expectedUser(): number | null {
  return expectedUserId
}

// 上の番号を入れるヘッダーの名前（サーバーと同じ）。
export const EXPECTED_USER_HEADER = 'X-RaiseChat-User'

// 「自分で呼び出しをやめた」ときのエラーかどうか。
// エラーの種類（instanceof）ではなく名前で見分ける。動かす環境によって、同じ名前でも別の種類として作られることがあるため。
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// サーバーの返事から、入力ごとの理由を取り出す。文字でないものは捨てる。
function readFields(v: unknown): Record<string, string> | undefined {
  if (!isRecord(v)) {
    return undefined
  }
  const fields: Record<string, string> = {}
  for (const [key, value] of Object.entries(v)) {
    if (typeof value === 'string') {
      fields[key] = value
    }
  }
  return fields
}

// 返事を待つ長さ。これをこえたら、届かなかったものとして扱う。
// 上限がないと、サーバーが返事をしないとき、ボタンが「送っています…」のまま、いつまでも押せなくなる。
export const REQUEST_TIMEOUT_MS = 20_000

// サーバーを呼ぶ。body があれば JSON で送る。
// 呼び出しをやめたとき（signal）だけは、例外（AbortError）をそのまま投げる。
// 返事が来ないまま時間切れになったときは、届かなかったとき（network）と同じ結果を返す。
export async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<ApiResult<T>> {
  // 「呼ぶ側がやめた」と「時間切れ」のどちらでも止められるように、止める合図を 1 つにまとめる。
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, REQUEST_TIMEOUT_MS)
  const onCallerAbort = () => controller.abort()
  if (signal?.aborted) {
    controller.abort()
  } else {
    signal?.addEventListener('abort', onCallerAbort)
  }

  try {
    return await send<T>(method, path, body, controller.signal)
  } catch (err) {
    // 時間切れで止めたときだけ、結果として返す。呼ぶ側がやめたときは、そのまま知らせる。
    if (timedOut && isAbortError(err)) {
      return { ok: false, error: { kind: 'network' } }
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}

async function send<T>(
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  signal: AbortSignal,
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {}
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  if (expectedUserId !== null) {
    headers[EXPECTED_USER_HEADER] = String(expectedUserId)
  }

  // 誰のつもりで聞いたか（返事が届いた時には、画面の人が替わっていることがある）。
  const askedBy = expectedUserId
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // ログインの札（Cookie）を付けて送る。同じ場所への呼び出しにだけ付く。
      credentials: 'same-origin',
      signal,
    })
  } catch (err) {
    if (isAbortError(err)) {
      throw err
    }
    return { ok: false, error: { kind: 'network' } }
  }

  // 返事の中身を読む。中身がない（204）・JSON でない（あいだの仕組みのエラーの画面など）ときは undefined。
  let data: unknown
  try {
    const text = await res.text()
    data = text === '' ? undefined : JSON.parse(text)
  } catch (err) {
    if (isAbortError(err)) {
      throw err
    }
    data = undefined
  }

  if (res.ok) {
    if (!isServerSuccess(res)) {
      return { ok: false, error: { kind: 'network' } }
    }
    return { ok: true, data: data as T, status: res.status }
  }
  return { ok: false, error: errorFromResponse(res.status, data, path, askedBy) }
}

// 成功の番号（2xx）の返事が、サーバーのプログラムが書いたものか。
// あいだの仕組み（本番の入り口など）が、サーバーの代わりに HTML の 200 を返すことがある。これを成功にすると、
// サーバーは何もしていないのに「ログアウトしました」「削除しました」と出てしまうので、届かなかったものとして扱う。
// request() で呼ぶ受け口の成功は、204（中身なし）・JSON・画像の 3 つだけ（動画の添付は、request() を通らない）。
// ほかの種類で成功を返す受け口を足すときは、ここにも足す（足さないと「届かない」になる。サーバーの success_shape_test.go が気づかせる）。
// 中身が読めたかでは決めない：途中で切れた 200 は、サーバーでは済んでいる（保存したあとで見出しを書くため）。
function isServerSuccess(res: Response): boolean {
  return res.status === 204 || /^(application\/json\s*(;|$)|image\/)/i.test(res.headers.get('Content-Type') ?? '')
}

// 失敗の返事（状態の番号と、読んだ中身）を、呼び出しの失敗の形に直す。fetch を使わない呼び出し（XHR）も、これを使う。
// askedBy は、聞いた時の人（今の画面の人ではない）。
export function errorFromResponse(status: number, data: unknown, path: string, askedBy: number | null): ApiError {
  // サーバーのプログラムが書いたエラーには、必ず code がある。
  // ないものは、あいだの仕組み（手元の Vite や、本番の入り口）がサーバーに届かなかったときの返事。
  if (!isRecord(data) || typeof data.code !== 'string') {
    return { kind: 'network' }
  }

  // 「ログインしていない」と言われたことを、画面全体に知らせる。
  // /api/me は、その知らせを受けて確かめ直すための呼び出しなので、ここからは知らせない（知らせ合って回り続けないように）。
  // 「ログインしている人が変わっている」（user_changed）と言われたときも、同じように知らせて、確かめ直してもらう。
  const loggedOut = status === 401 && data.code === 'unauthenticated'
  const userChanged = status === 409 && data.code === 'user_changed'
  if ((loggedOut || userChanged) && path !== '/api/me') {
    window.dispatchEvent(new Event(UNAUTHENTICATED_EVENT))
  }

  // 自分がキックされた・やめたワークスペースだと断られた（kicked・left は、どの呼び出しでも、聞いた本人のこと。Q-85）。
  // どの画面のどの操作で分かっても、ここで印を付ける（lib/goneWorkspaces.ts。L-191 の問 63）。
  const workspace = /^\/api\/workspaces\/(\d+)(?=[/?]|$)/.exec(path)
  if ((data.code === 'kicked' || data.code === 'left') && workspace !== null && askedBy !== null) {
    markWorkspaceGone(askedBy, Number(workspace[1]))
  }

  return {
    kind: 'http',
    status,
    code: data.code,
    message: typeof data.message === 'string' ? data.message : '',
    fields: readFields(data.fields),
    retryAfterSeconds: typeof data.retry_after_seconds === 'number' ? data.retry_after_seconds : undefined,
    raw: data,
  }
}
