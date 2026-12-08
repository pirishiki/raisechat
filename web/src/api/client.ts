// サーバーを呼ぶ、いちばん下の部品。どの呼び出しも、ここを通す。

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
    }

// 呼び出しの結果。失敗しても例外を投げず、結果として返す
// （呼ぶ側が、失敗の扱いを書き忘れたまま動いてしまわないように）。
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError }

// 「ログインしていない」とサーバーが答えたときに、画面全体に知らせる合図の名前。
// ほかのタブでログアウトしたあと、開いたままの画面で操作したときに届く（F-02）。
export const UNAUTHENTICATED_EVENT = 'raisechat:unauthenticated'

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
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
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
    return { ok: true, data: data as T }
  }

  // サーバーのプログラムが書いたエラーには、必ず code がある。
  // ないものは、あいだの仕組み（手元の Vite や、本番の入り口）がサーバーに届かなかったときの返事。
  if (!isRecord(data) || typeof data.code !== 'string') {
    return { ok: false, error: { kind: 'network' } }
  }

  // 「ログインしていない」と言われたことを、画面全体に知らせる。
  // /api/me は、その知らせを受けて確かめ直すための呼び出しなので、ここからは知らせない（知らせ合って回り続けないように）。
  if (res.status === 401 && data.code === 'unauthenticated' && path !== '/api/me') {
    window.dispatchEvent(new Event(UNAUTHENTICATED_EVENT))
  }

  return {
    ok: false,
    error: {
      kind: 'http',
      status: res.status,
      code: data.code,
      message: typeof data.message === 'string' ? data.message : '',
      fields: readFields(data.fields),
      retryAfterSeconds: typeof data.retry_after_seconds === 'number' ? data.retry_after_seconds : undefined,
    },
  }
}
