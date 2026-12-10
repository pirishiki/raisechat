import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { vi } from 'vitest'
import App from '../App.tsx'
import { LocationProbe } from './LocationProbe.tsx'

// 画面のテストで、いくつものテストファイルが使う手伝いの部品。

// ---- 偽物のサーバー ----

// 第 2 引数は、呼び出しをやめる合図。返事をしないサーバーが、やめられたことを知るために使う。
export type Handler = (body: unknown, signal?: AbortSignal | null) => Response | Promise<Response>
export type Handlers = Record<string, Handler>

export const taro = { id: 1, login_id: 'taro', display_name: '山田 太郎' }

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

export const loggedIn: Handler = () => json(200, { user: taro })
export const notLoggedIn: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })

// fetch を偽物にする。「POST /api/login」のような名前ごとに、返事を決める。
// 決めていない呼び出しが来たら、テストを失敗させる（知らない呼び出しを見のがさない）。
// ただし GET /api/workspaces だけは、決めていないときは「入っているワークスペースが 0 個」と答える。
export function stubServer(handlers: Handlers) {
  const all: Handlers = { 'GET /api/workspaces': () => json(200, { workspaces: [] }), ...handlers }
  const calls: { key: string; body: unknown; headers: Record<string, string> }[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    // 送られたヘッダーも残す（「誰のつもりで送ったか」の番号を確かめるため）。
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    calls.push({ key, body, headers })
    const handler = all[key]
    // メッセージを開いたときの読み込み（何も付けない GET）は、決めていないときは「0 件」と答える
    // （メインの画面を開くと必ず呼ばれるので、メッセージに関わらないテストが、毎回決めなくてよいように）。
    if (handler === undefined && /^GET \/api\/workspaces\/\d+\/conversations\/\d+\/messages$/.test(key)) {
      return json(200, { messages: [], has_older: false, has_newer: false })
    }
    // 設定の画面の「メンバー」のまとまり（かたまり 17）が、開いたときに必ず読む一覧も、決めていないときは「0 人」と答える
    // （メンバーに関わらない、設定の画面のテストが、毎回決めなくてよいように）。
    if (handler === undefined && /^GET \/api\/workspaces\/\d+\/members$/.test(key)) {
      return json(200, { members: [] })
    }
    if (handler === undefined) {
      throw new Error(`決めていない呼び出し: ${key}`)
    }
    return handler(body, init?.signal)
  })
  vi.stubGlobal('fetch', fetchMock)
  return {
    calls,
    count: (key: string) => calls.filter((c) => c.key === key).length,
  }
}

// いつまでも返事をしないサーバー。あとで resolve を呼ぶと返事をする。
export function pending(): { handler: Handler; resolve: (res: Response) => void } {
  let resolve: (res: Response) => void = () => {}
  const promise = new Promise<Response>((r) => {
    resolve = r
  })
  // 返事の中身は 1 回しか読めないので、呼ばれるたびに写しを返す（同じ場所を 2 回呼ぶ画面でも、どちらも読める）。
  return { handler: () => promise.then((res) => res.clone()), resolve }
}

// ---- 画面を出す ----

export function renderApp(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <LocationProbe />
    </MemoryRouter>,
  )
}

export function currentLocation(): string {
  return screen.getByTestId('location').textContent ?? ''
}
