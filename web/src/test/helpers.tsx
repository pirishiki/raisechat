import { act, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { vi } from 'vitest'
import App from '../App.tsx'
import { appRoutes } from '../appRoutes.tsx'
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
    // 未読（かたまり 12）の読み込みと既読も、決めていないときは「未読なし」「済んだ」と答える
    // （ログインしたあとの画面が必ず読むので、未読に関わらないテストが、毎回決めなくてよいように）。
    if (handler === undefined && key === 'GET /api/unread') {
      return json(200, { workspaces: [] })
    }
    if (handler === undefined && /^POST \/api\/workspaces\/\d+\/conversations\/\d+\/read$/.test(key)) {
      return new Response(null, { status: 204 })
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

// strict：開発中の画面（main.tsx）と同じく StrictMode で包む。StrictMode は、部品をいったん外したことにして付け直す
// （ref を null で呼ぶ・効果を 2 回動かす）。その間にフォーカスを取り上げないかを確かめるときに使う。
// ふだんは包まない（サーバーを 2 回呼ぶので、呼んだ回数を数えるテストが合わなくなる）。
// 本物（main.tsx）と同じく、データのルーター（移る前に止められる useBlocker が使える。Q-226）で包む。
export function renderApp(path: string, opts: { strict?: boolean } = {}) {
  // 行き先と ErrorBoundary の包み方は、本物と同じ appRoutes.tsx を使う。
  const router = createMemoryRouter(
    appRoutes(
      <>
        <App />
        <LocationProbe />
      </>,
    ),
    { initialEntries: [path] },
  )
  lastRouter = router
  const app = <RouterProvider router={router} />

  return render(opts.strict === true ? <StrictMode>{app}</StrictMode> : app)
}

let lastRouter: ReturnType<typeof createMemoryRouter> | null = null

// ブラウザの「戻る」を押したのと同じ移動（履歴を 1 つ戻る）を起こす。
export async function browserBack(): Promise<void> {
  const router = lastRouter
  if (router === null) {
    throw new Error('renderApp で画面を出してから使ってください')
  }
  await act(async () => {
    await router.navigate(-1)
  })
}

// アプリのボタンを通らずに、ほかの場所へ移る（履歴を足す。通知を押したのと同じ移り方）。
// 同じ場所へ移っても、場所の札（location.key）は新しくなる＝画面ごと移った（U-05 ④）。
export async function browserPush(path: string): Promise<void> {
  const router = lastRouter
  if (router === null) {
    throw new Error('renderApp で画面を出してから使ってください')
  }
  await act(async () => {
    await router.navigate(path)
  })
}

export function currentLocation(): string {
  return screen.getByTestId('location').textContent ?? ''
}

// ---- このタブに戻ってきた ----

// このタブに戻ってきた（ウィンドウが focus を受けた）、を起こす。
// 画面は「戻ってきたら読み直す」の受け取りを、表示が変わった少しあと（effect）に準備する
// （たとえば、「サーバーに届きません」になってから、戻ってきたら読み直す受け取りを付ける画面がある）。
// 表示が出た直後に合図を出すと、準備が間に合わずに聞きのがすことがある（全部のテストを同時に動かして重いと、まれに起きた）。
// なので、先に、待っている準備（effect）を済ませてから合図を出す。
export async function returnToTab(): Promise<void> {
  await act(async () => {})
  window.dispatchEvent(new Event('focus'))
}

// ---- ほかのタブ ----

// 同じブラウザのほかのタブで、userId の人が自分で「ログアウト」を押してログアウトできた、を起こす（Q-69）。
// ほかのタブは、ブラウザ全体（localStorage）の「その人がログアウトした回数」を 1 増やし、
// ブラウザがこのタブに storage の知らせを送る（Q-69・Q-73）。
export function simulateLogoutInOtherTab(userId: number): void {
  const key = `raisechat:logged-out:${userId}`
  const value = String(Number(window.localStorage.getItem(key) ?? '0') + 1)
  window.localStorage.setItem(key, value)
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value, storageArea: window.localStorage }))
  })
}

// このタブが閉じていた・止まっていた間に、ほかのタブで userId の人が自分でログアウトした、を起こす（知らせは届かない）。
// 回数だけが増える。このタブが次に開いたとき・ログインの状態を確かめ直したときに気づく。
export function simulateLogoutWhileAway(userId: number): void {
  const key = `raisechat:logged-out:${userId}`
  window.localStorage.setItem(key, String(Number(window.localStorage.getItem(key) ?? '0') + 1))
}

// ---- 後ろを暗くした窓（U-05 ⑥・Q-336） ----

// 窓を開いている間、窓の外の「読める文字」と「押せるもの」が、全部 inert の中にあるか（読み上げ・Tab・押しで後ろへ届かない）。
// 窓の外で inert の外に残ったものを返す（空なら、後ろは全部止まっている）。
export function reachableOutside(dialog: HTMLElement): string[] {
  const found: string[] = []
  // 窓そのものや、窓へ続く道（窓を中に含む入れ物）が inert だと、窓の中まで押せなくなる（押しても何も起きない）。
  if (dialog.closest('[inert]') !== null) {
    found.push('窓そのもの・窓へ続く道が inert（窓の中が押せない）')
  }
  const outside = (node: Node) => !dialog.contains(node) && (node.parentElement?.closest('[inert]') ?? null) === null
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent?.trim() ?? ''
    if (text !== '' && outside(node) && node.parentElement?.closest('script, style') == null) {
      found.push(`文字「${text.slice(0, 20)}」`)
    }
  }
  // 押せるもの・読み上げで名前を読むもの（文字のない画像・名前だけの部品も）。
  const reachable =
    'button, a[href], input, textarea, select, summary, iframe, video[controls], audio[controls], [contenteditable], [tabindex], [aria-label], img[alt]'
  for (const el of document.body.querySelectorAll<HTMLElement>(reachable)) {
    if (dialog.contains(el) || el.closest('[inert]') !== null) {
      continue
    }
    if (el.contains(dialog)) {
      // 窓へ続く道の入れ物は inert にできない。Tab で止まる（tabindex が 0 以上）ものだけを漏れとする
      // （tabindex -1 はプログラムからだけ置ける所で、窓の暗い幕が前にあるので、押しても届かない）。
      if (el.tabIndex >= 0 && el.hasAttribute('tabindex')) {
        found.push(`窓へ続く道の Tab で止まるもの <${el.tagName.toLowerCase()}>`)
      }
      continue
    }
    found.push(`押せるもの <${el.tagName.toLowerCase()}> ${el.getAttribute('aria-label') ?? el.getAttribute('alt') ?? el.textContent?.trim().slice(0, 20) ?? ''}`)
  }
  return found
}

// 窓を閉じたあと、inert が 1 つも残っていないか（閉じたのに後ろが押せない、を防ぐ）。
export function inertLeft(): number {
  return document.querySelectorAll('[inert]').length
}
