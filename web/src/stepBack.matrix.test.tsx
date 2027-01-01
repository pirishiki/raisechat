import { findChannelDots } from './test/channelMenu.ts'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { lastSocket } from './test/fakeWebSocket.ts'
import { currentLocation, json, returnToTab, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { closeBrowserApp, installBrowser, openBrowserApp, quiet, resetBrowser, type BrowserRouter, type FakeBrowser } from './test/browserHistory.tsx'
import { connect, installViewport, makeMobileWorld, setupMobileSuite, type MobileOptions, type MobileWorld, type Viewport } from './test/mobileWorld.tsx'

// 「戻る」が重なるときの表（docs/matrix-step-back.md）のテスト。表 1（状態 S × 出来事 E）は 1 マス 1 本、表 2（単独の場面 B）は 1 行 1 本。
// 本物のブラウザーでしか見られない行（見ていた所のずれ・ログイン切れ・自分で抜ける返事の順番、など）は、表 2 の「確かめ方」に書いた。

setupMobileSuite()
// 行き先を名指しできない古いブラウザーで開くか（open が見る）。
let old = false
afterEach(() => {
  old = false
  closeBrowserApp()
  resetBrowser()
})

// 全員のチャンネル・ふつうの会話・消える会話・ほかの会話・一覧
const G = '/w/3/c/7'
const C = '/w/3/c/9'
const D = '/w/3/c/8'
const O = '/w/3/c/20'
const W = '/w/3'
const OUT = '/soto'

type Page = { b: FakeBrowser; r: BrowserRouter; mw: MobileWorld; vp: Viewport }

const profile = (over: object = {}) => ({ id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1, ...over })

async function open(url: string, o: { narrow?: boolean; world?: MobileOptions; outside?: boolean } = {}): Promise<Page> {
  const vp = installViewport(o.narrow ?? false)
  const mw = makeMobileWorld({ owner: true, ...o.world })
  mw.w.overrides['GET /api/me/profile'] = () => json(200, profile())
  const b = installBrowser(o.outside === true ? OUT : url)
  if (o.outside === true) {
    window.history.pushState(null, '', url)
  }
  if (old) {
    vi.stubGlobal('navigation', undefined)
  }
  const page = { b, r: openBrowserApp(), mw, vp }
  await quiet(b)
  return page
}

const until = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))
const find = (selector: string) =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(selector)
    expect(el, selector).not.toBeNull()
    return el as HTMLElement
  })
async function click(selector: string, to: string, p: Page) {
  fireEvent.click(await find(selector))
  await until(to)
  await quiet(p.b)
}
const link = (p: Page, path: string) => click(`a[href="${path}"]`, path, p)
async function push(p: Page, path: string) {
  await act(async () => {
    await p.r.navigate(path)
  })
  await until(path)
  await quiet(p.b)
}
async function openThread(p: Page, conv: string) {
  fireEvent.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
  await until(`${conv}?thread=2`)
  await quiet(p.b)
}
const closeButton = () => screen.findByRole('button', { name: /スレッドを閉じる|^閉じる|^会話へ戻る/ })
const arrow = () => screen.findByRole('button', { name: /^一覧へ戻る/ })
const backLink = () => screen.findByRole('link', { name: '戻る' })

// ---- 状態（S）：prev＝1 つ前、prev2＝2 つ前、mark＝1 つ戻る印があるか、to＝置き換える先 ----
type State = {
  name: string
  mark: boolean
  gone?: boolean
  prev: string
  prev2: string
  to: string
  button?: () => Promise<HTMLElement>
  setup: () => Promise<Page>
}
const S: Record<string, State> = {
  S1: { name: '会話から開いたスレッドの「閉じる」', mark: true, prev: C, prev2: G, to: '', button: closeButton, setup: async () => { const p = await open(G); await link(p, C); await openThread(p, C); return p } },
  S2: { name: '通知やリンクで開いたスレッドの「閉じる」', mark: false, prev: O, prev2: G, to: C, button: closeButton, setup: async () => { const p = await open(G); await link(p, O); await push(p, `${C}?thread=2`); return p } },
  S3: { name: '一覧から押して来た会話の「←」', mark: true, prev: W, prev2: '/me', to: '', button: arrow, setup: async () => { const p = await open('/me', { narrow: true }); await push(p, W); await link(p, C); return p } },
  S4: { name: '通知などで開いた会話の「←」', mark: false, prev: O, prev2: '/me', to: W, button: arrow, setup: async () => { const p = await open('/me', { narrow: true }); await push(p, O); await push(p, C); return p } },
  S5: { name: 'ワークスペースの設定（ワークスペースの画面から）の「戻る」', mark: true, prev: C, prev2: G, to: '', button: backLink, setup: async () => { const p = await open(G); await link(p, C); await click('.ws-settings-link', `${W}/settings`, p); return p } },
  S6: { name: 'ワークスペースの設定（自分の設定から）の「戻る」', mark: false, prev: '/me', prev2: G, to: G, button: backLink, setup: async () => { const p = await open(G); await push(p, '/me'); await push(p, `${W}/settings`); return p } },
  S7: { name: 'ワークスペースを作る画面（「+」から）の「戻る」', mark: true, prev: C, prev2: G, to: '', button: backLink, setup: async () => { const p = await open(G); await link(p, C); await click('a[href="/workspaces/new"]', '/workspaces/new', p); return p } },
  S8: { name: 'ワークスペースを作る画面（ほかの画面から）の「戻る」', mark: false, prev: '/me', prev2: G, to: G, button: backLink, setup: async () => { const p = await open(G); await push(p, '/me'); await push(p, '/workspaces/new'); return p } },
  S9: { name: '自分の設定（ワークスペースの画面から）の「戻る」', mark: true, prev: C, prev2: G, to: '', button: backLink, setup: () => settings() },
  S10: { name: '自分の設定（直接開いた）の「戻る」', mark: false, prev: C, prev2: G, to: C, button: backLink, setup: async () => { const p = await open(G); await link(p, C); closeBrowserApp(); window.history.pushState(null, '', '/me'); p.r = openBrowserApp(); await quiet(p.b); return p } },
  S11: { name: '自分の設定（ログインしていない人が開いてログインした）の「戻る」', mark: false, prev: OUT, prev2: OUT, to: G, button: backLink, setup: async () => { const p = await open('/me', { outside: true, world: { loggedIn: false } }); await login(); await quiet(p.b); return p } },
  S12: { name: 'スレッドを開いていたチャンネルが消えた', mark: true, gone: true, prev: G, prev2: C, to: '', setup: async () => { const p = await open(G); await link(p, C); await link(p, D); await openThread(p, D); await connect(); await quiet(p.b); return p } },
  S13: { name: 'スレッドなしで開いていたチャンネルが消えた', mark: false, gone: true, prev: C, prev2: O, to: G, setup: async () => { const p = await open(O); await link(p, C); await link(p, D); await connect(); await quiet(p.b); return p } },
  S14: { name: '通知などで開いたスレッドのチャンネルが消えた', mark: false, gone: true, prev: C, prev2: O, to: G, setup: async () => { const p = await open(O); await link(p, C); await push(p, `${D}?thread=2`); await connect(); await quiet(p.b); return p } },
  S15: { name: '一覧から探した検索の結果の「←」', mark: true, prev: W, prev2: '/me', to: '', button: arrow, setup: async () => { const p = await open('/me', { narrow: true }); await push(p, W); const box = await find('.ws-search input'); fireEvent.change(box, { target: { value: '会議' } }); const form = box.closest('form'); if (form !== null) { fireEvent.submit(form) } else { fireEvent.keyDown(box, { key: 'Enter' }) } await waitFor(() => expect(currentLocation()).toContain('/search')); await quiet(p.b); return p } },
}

async function settings(): Promise<Page> {
  const p = await open(G)
  await link(p, C)
  await click('.ws-me-name', '/me', p)
  return p
}
async function login() {
  fireEvent.change(await screen.findByLabelText('ユーザー ID'), { target: { value: 'taro' } })
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password1234' } })
  fireEvent.click(screen.getByRole('button', { name: 'ログイン' }))
  await until('/me')
}

// ---- 出来事（E） ----
// [動いた数, 着いた場所]。1 つ前＝-1、置き換え＝0、2 つ前＝-2、ほかの会話を押した・進んだ先＝1。
type End = [number, string]
type Happening = { name: string; pre?: (p: Page) => void; post?: (p: Page) => void; twice?: boolean; forward?: boolean; reload?: boolean; old?: boolean; want: (s: State) => End[] }
const one = (s: State): End => [-1, s.prev]
const two = (s: State): End => [-2, s.prev2]
const swap = (s: State): End => [0, s.to]
const next: End = [1, O]
const own = (s: State): End[] => [s.mark ? one(s) : swap(s)]
const back = () => window.history.back()

const E: Record<string, Happening> = {
  E1: { name: '押すだけ', want: own },
  E2: { name: 'ブラウザの「戻る」を押し、戻り終わる前に押す', pre: back, want: (s) => (s.mark ? [one(s)] : [one(s), swap(s)]) },
  E3: { name: '押して、戻り終わる前にブラウザの「戻る」を押す', post: back, want: (s) => (s.mark ? [one(s), two(s)] : [one(s)]) },
  E4: { name: '続けて 2 回押す', twice: true, want: own },
  E5: { name: '履歴のメニューで 2 つ戻り、戻り終わる前に押す', pre: () => window.history.go(-2), want: (s) => (s.mark ? [one(s)] : [two(s), swap(s)]) },
  E6: { name: 'ブラウザの「進む」を押し、進み終わる前に押す', forward: true, pre: () => window.history.forward(), want: (s) => (s.mark ? [one(s)] : [next, swap(s)]) },
  E7: { name: '読み込み直してから押す', reload: true, want: own },
  E8: {
    name: '押した直後に、アプリが今の場所を書きかえる',
    post: (p) => { const l = p.r.state.location; void p.r.navigate({ pathname: l.pathname, search: l.search }, { replace: true, state: l.state as unknown }) },
    want: own,
  },
  E9: { name: '押した直後に、ほかの会話へ移る', post: (p) => void p.r.navigate(O), want: () => [next] },
  E10: { name: '古いブラウザーで、押すだけ', old: true, want: own },
  E11: { name: '古いブラウザーで、「戻る」と重ねる', old: true, pre: back, want: (s) => (s.mark ? [one(s), two(s)] : [one(s), swap(s)]) },
}

// 起きないマス（理由は表に書いた）。
const NEVER = new Set(['S12/E4', 'S13/E4', 'S14/E4', 'S13/E8', 'S14/E8'])

// アプリが履歴を動かす最初の瞬間に、before → 動かす → after の順で起こす。
function atFirstMove(before: () => void, after: () => void) {
  let done = false
  const wrap = (o: object, name: string) => {
    const target = o as Record<string, (...args: unknown[]) => unknown>
    const real = target[name]!.bind(o)
    target[name] = (...args) => {
      if (done) {
        return real(...args)
      }
      done = true
      before()
      const result = real(...args)
      // 書きかえの処理の中からは、人は動かせない。処理が終わった直後に起こす。
      queueMicrotask(() => act(after))
      return result
    }
  }
  wrap(window.history, 'go')
  wrap(window.history, 'replaceState')
  if (window.navigation as unknown) {
    wrap(window.navigation, 'traverseTo')
  }
}

describe('表 1：状態 × 出来事', () => {
  for (const [si, s] of Object.entries(S)) {
    for (const [ei, e] of Object.entries(E)) {
      const cell = `${si}/${ei}`
      if (NEVER.has(cell)) {
        continue
      }
      it(`${cell}：${s.name} × ${e.name}`, async () => {
        old = e.old === true
        const p = await s.setup()
        if (e.forward === true) {
          await push(p, O)
          act(() => back())
          await quiet(p.b)
        }
        if (e.reload === true) {
          p.r = openBrowserApp()
          await quiet(p.b)
          if (s.gone === true) {
            await connect()
            await quiet(p.b)
          }
        }
        const start = p.b.at
        const before = () => e.pre?.(p)
        const after = () => e.post?.(p)
        if (s.gone === true) {
          atFirstMove(before, after)
          p.mw.deleteChannelAndNotify(8)
          await waitFor(() => expect(currentLocation()).not.toContain(D))
        } else {
          const button = await s.button!()
          act(() => {
            before()
            button.click()
            if (e.twice === true) {
              button.click()
            }
            after()
          })
        }
        await quiet(p.b)
        const end = `${p.b.at - start} ${window.location.pathname}${window.location.search}`
        expect(e.want(s).map(([n, path]) => `${n} ${path}`)).toContain(end)
        // アドレスと画面が合っている（アプリの外に出たマスは、人の「戻る」だけ）。
        if (window.location.pathname !== OUT) {
          await until(window.location.pathname + window.location.search)
        }
        if (s.gone === true && ei !== 'E9' && ei !== 'E11') {
          // 消えた会話が、今の 1 件より前に残っていない（X5）。
          expect(p.b.urls.slice(0, p.b.at + 1).filter((u) => u.startsWith(D))).toEqual([])
        }
        if (s.gone === true && ei === 'E9') {
          // 人が選んだ会話の 1 件を、つぶしていない。
          expect(p.b.urls.at(-1)).toBe(O)
        }
      })
    }
  }
})

// ---- 表 2：単独の場面 ----
const LEAVE = '保存していない変更があります。移ると消えます。'
const nameBox = () => screen.findByLabelText<HTMLInputElement>(/^表示名/)
const type = async (value: string) => fireEvent.change(await nameBox(), { target: { value } })
const box = () => screen.findByText(LEAVE)
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
const noBox = () => expect(screen.queryByText(LEAVE)).toBeNull()
// 確かめの窓は、開いてから 0.5 秒未満の押しを受けない（U-05）。
const wait = (ms = 550) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
const drafts = () => JSON.stringify({ ...sessionStorage })

async function dirty(): Promise<Page & { start: number }> {
  const p = await settings()
  await type('かえた名前')
  return { ...p, start: p.b.at }
}
function overlap(button: HTMLElement) {
  act(() => {
    back()
    button.click()
  })
}
// 1 つ前の会話に着いた。
function isBack(p: Page & { start: number }) {
  expect(`${p.b.at - p.start} ${window.location.pathname}`).toBe(`-1 ${C}`)
}
async function stays(value = 'かえた名前') {
  expect(window.location.pathname).toBe('/me')
  expect(await nameBox()).toHaveValue(value)
}
async function leaveBox(p: Page) {
  await press('移る')
  await quiet(p.b)
}
// 「保存する」の返事を止める。
function holdSave(p: Page) {
  let release = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  p.mw.w.overrides['POST /api/me/profile'] = async (body) => {
    await gate
    return json(200, profile({ display_name: (body as { display_name?: string }).display_name, version: 2 }))
  }
  return () => release()
}
const failNaming = (name: string, times = Infinity) => {
  const real = window.navigation.traverseTo.bind(window.navigation)
  let n = 0
  Object.assign(window.navigation, {
    traverseTo: (key: string) => {
      if (n++ >= times) {
        return real(key)
      }
      const failed = Promise.reject(new DOMException('x', name))
      return { committed: failed, finished: failed }
    },
  })
}
// 名指しの失敗（捨てられていた）の知らせが、少し遅れて届く。
const failLater = () => {
  Object.assign(window.navigation, {
    traverseTo: () => {
      const failed = new Promise<never>((_, reject) => setTimeout(() => reject(new DOMException('x', 'InvalidStateError')), 80))
      return { committed: failed, finished: failed }
    },
  })
}
const onPop = (f: () => void) => window.addEventListener('popstate', f, { once: true })
// 2 回目の popstate で f を呼ぶ（1 回目は止めた「戻る」、2 回目はルーターが「戻し終わった」と取りちがえる分）。
const onSecondPop = (f: () => void) => onPop(() => onPop(f))
const deleteD = async (p: Page) => {
  p.mw.deleteChannelAndNotify(8)
  await waitFor(() => expect(currentLocation()).not.toContain(D))
  await quiet(p.b)
}
// PC の幅で一覧の場所から会話を開き（もとは一覧の場所の 1 件）、スレッドを開いて、狭める。
async function narrowThread(conv = C) {
  const p = await open(conv)
  closeBrowserApp()
  window.history.pushState(null, '', W)
  p.r = openBrowserApp()
  await until(conv)
  await quiet(p.b)
  await openThread(p, conv)
  await p.vp.setNarrow(true)
  await quiet(p.b)
  return { ...p, start: p.b.at }
}

// ---- 自分でプライベートチャンネルを抜ける ----
const LEAVE_D = 'POST /api/workspaces/3/conversations/8/leave'
const pushEvent = (data: unknown) => lastSocket().serverSend(data)
async function privateThread(owner = true): Promise<Page & { start: number }> {
  const p = await open(G, { world: { owner } })
  p.mw.w.channels = p.mw.w.channels.map((c) => (c.id === 8 ? { ...c, is_private: true } : c))
  p.mw.w.overrides[LEAVE_D] = () => {
    p.mw.deleteChannel(8)
    if (owner) {
      // オーナーには、入っていないプライベートの名前も届く。
      p.mw.w.channels = [...p.mw.w.channels, { ...SECRET, joined: false }]
    }
    p.mw.w.overrides[MESSAGES_D] = () => json(404, { code: 'not_found', message: '見つかりません' })
    return new Response(null, { status: 204 })
  }
  await connect()
  await quiet(p.b)
  await link(p, C)
  await link(p, D)
  await openThread(p, D)
  return { ...p, start: p.b.at }
}
const SECRET = { id: 8, kind: 'channel' as const, name: 'random', is_private: true, is_general: false, joined: true, member_count: 3 }
const MESSAGES_D = 'GET /api/workspaces/3/conversations/8/messages'
async function pressLeave() {
  fireEvent.click(await findChannelDots())
  fireEvent.click(await screen.findByRole('menuitem', { name: 'チャンネルから抜ける' }))
  await wait()
  await press('抜ける')
}
function inviteAgain(p: Page) {
  Reflect.deleteProperty(p.mw.w.overrides, MESSAGES_D)
  p.mw.w.channels = [...p.mw.w.channels.filter((c) => c.id !== 8), SECRET]
}
// 移る頼みが、人の移動で取り消された（Firefox。知らせは来ない）。
function cancelNaming(p: Page) {
  Object.assign(window.navigation, {
    traverseTo: () => {
      queueMicrotask(() => act(() => void p.r.navigate(O)))
      const never = new Promise<never>(() => {})
      return { committed: never, finished: never }
    },
  })
}
async function leftCleanly(p: Page & { start: number }) {
  await until(G)
  await quiet(p.b)
  expect(p.b.at).toBe(p.start - 1)
  expect(p.b.urls.slice(0, p.b.at + 1).filter((u) => u.startsWith(D))).toEqual([])
}

describe('表 2：単独の場面', () => {
  it('B1：変えて「戻る」→「残る」→ もう一度「戻る」で、また確かめが出る', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await press('残る')
    await quiet(p.b)
    await stays()
    fireEvent.click(await backLink())
    await box()
  })

  it('B2：変えて「戻る」→「移る」で、1 つ前に着く', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
  })

  it('B3：重ねて押しても確かめは 1 回で、「移る」で 1 つ前に着く', async () => {
    const p = await dirty()
    overlap(await backLink())
    await box()
    await quiet(p.b)
    await stays()
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
  })

  it('B4：重ねて押す →「残る」→ もう一度「戻る」→「移る」', async () => {
    const p = await dirty()
    overlap(await backLink())
    await box()
    await quiet(p.b)
    await press('残る')
    await quiet(p.b)
    await stays()
    fireEvent.click(await backLink())
    await box()
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
  })

  it('B5：1 つ前の 1 件が捨てられていたら、置き換えて閉じる', async () => {
    const p = await S.S1!.setup()
    const start = p.b.at
    p.b.drop(start - 1)
    fireEvent.click(await closeButton())
    await until(C)
    expect(p.b.at).toBe(start)
    expect(p.b.urls).toEqual([G, C, C])
  })

  it('B6：消えたチャンネルから移る時に重なっても、そのあとの「戻る」で消えた会話に着かない', async () => {
    const p = await S.S12!.setup()
    atFirstMove(back, () => {})
    await deleteD(p)
    await until(G)
    expect(p.b.urls.slice(0, 2)).toEqual([G, C])
    act(() => back())
    await quiet(p.b)
    await until(C)
  })

  it('B7：重なって閉じ、「進む」でスレッドに戻ると、また閉じられる', async () => {
    const p = await S.S1!.setup()
    overlap(await closeButton())
    await until(C)
    await quiet(p.b)
    act(() => window.history.forward())
    await until(`${C}?thread=2`)
    await quiet(p.b)
    fireEvent.click(await closeButton())
    await until(C)
    await quiet(p.b)
    expect(p.b.at).toBe(1)
  })

  it('B8：重なって閉じても、フォーカスは、重ならない時と同じ所へ戻る', async () => {
    const p = await S.S1!.setup()
    const name = () => `${document.activeElement?.tagName} ${document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent}`
    fireEvent.click(await closeButton())
    await until(C)
    await quiet(p.b)
    const normal = name()
    expect(normal).not.toMatch(/^BODY/)
    await openThread(p, C)
    overlap(await closeButton())
    await until(C)
    await quiet(p.b)
    expect(name()).toBe(normal)
  })

  it('B9：自分の設定でログインが切れ、入り直して「戻る」で、1 つ前に着く', async () => {
    const p = await settings()
    const start = p.b.at
    await connect()
    await quiet(p.b)
    p.mw.expireLogin()
    await type('かえた名前')
    await press('保存する')
    await login()
    await quiet(p.b)
    // 変えていた欄は、戻っている（Q-320）。
    await waitFor(async () => expect(await nameBox()).toHaveValue('かえた名前'))
    fireEvent.click(await backLink())
    await box()
    await quiet(p.b)
    await wait()
    await leaveBox(p)
    isBack({ ...p, start })
  })

  it('B10：自分の設定を読み込み直した時にログインが切れていて、入り直して「戻る」で、1 つ前に着く', async () => {
    const p = await settings()
    const start = p.b.at
    p.mw.expireLogin()
    p.r = openBrowserApp()
    await login()
    await quiet(p.b)
    fireEvent.click(await backLink())
    await quiet(p.b)
    isBack({ ...p, start })
  })

  it('B12：移る途中にほかの会話へ移り、招待し直された会話を一覧から開くと、その会話が開く', async () => {
    const p = await privateThread()
    cancelNaming(p)
    await pressLeave()
    await until(O)
    await quiet(p.b)
    inviteAgain(p)
    act(() => pushEvent({ type: 'channels', workspace_id: 3 }))
    await link(p, D)
    await wait(200)
    await until(D)
  })

  it('B13：確かめの「移る」と、ブラウザの「戻る」が重なっても、1 つ前に着く', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    overlap(await screen.findByRole('button', { name: '移る' }))
    await quiet(p.b)
    isBack(p)
  })

  it('B14：ブラウザの「戻る」を止めて元へ戻している間に「戻る」を押しても、確かめが出る', async () => {
    const p = await dirty()
    const button = await backLink()
    window.addEventListener('popstate', () => button.click(), { once: true })
    act(() => back())
    await box()
    await quiet(p.b)
    await stays()
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
  })

  it('B15：保存の返事を待つ間に重なったら、保存が済むまで待ち、済んだら 1 つ前に着く', async () => {
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    overlap(await backLink())
    await quiet(p.b)
    expect(window.location.pathname).toBe('/me')
    noBox()
    release()
    await until(C)
    await quiet(p.b)
    isBack(p)
  })

  it('B16：PC の幅で一覧の場所から開いた会話のスレッドを、狭めてから閉じると、会話が出る（Q-674）', async () => {
    const p = await narrowThread()
    fireEvent.click(await closeButton())
    await quiet(p.b)
    isBack(p)
    await until(C)
  })

  it('B19：止めた移動が元へ戻り終わる前に、保存の返事が届いても、1 つ前に着く', async () => {
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    let early = false
    window.addEventListener('popstate', () => { early = window.location.pathname === C; release() }, { once: true })
    fireEvent.click(await backLink())
    await until(C)
    // 返事は、元の 1 件へ戻り終わる前に出した。
    expect(early).toBe(true)
    await quiet(p.b)
    isBack(p)
  })

  it('B20：止めた移動が元へ戻り終わる前に「移る」を押しても、1 つ前に着く', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    const button = await screen.findByRole('button', { name: '移る' })
    window.addEventListener('popstate', () => button.click(), { once: true })
    act(() => back())
    await until(C)
    await quiet(p.b)
    isBack(p)
  })

  it('B21：古いブラウザーで、止めて元へ戻している間に押しても、入力は残り、確かめが出る（Q-676）', async () => {
    old = true
    const p = await dirty()
    const button = await backLink()
    window.addEventListener('popstate', () => button.click(), { once: true })
    act(() => back())
    await box()
    await quiet(p.b)
    await stays()
    await wait()
    await leaveBox(p)
    expect(currentLocation()).not.toBe('/me')
    await until(C)
  })

  it('B22：古いブラウザーで、保存の返事を待つ間に打ち直して重なっても、打ち直した欄の確かめが出る', async () => {
    old = true
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    await type('うちなおし')
    overlap(await backLink())
    await quiet(p.b)
    await stays('うちなおし')
    release()
    await box()
    await stays('うちなおし')
  })

  it('B23：スレッドを開いたままプライベートチャンネルを抜けると、1 つ前を全員のチャンネルに置き換える', async () => {
    const p = await privateThread()
    await pressLeave()
    await leftCleanly(p)
  })

  for (const [name, legacy] of [['B24', false], ['B25', true]] as const) {
    it(`${name}：一覧の読み直しが先に届いて移り始め、その途中に抜けた返事が届いても、移るのは 1 回${legacy ? '（古いブラウザー）' : ''}`, async () => {
      old = legacy
      const p = await privateThread()
      let answer = () => {}
      const gate = new Promise<void>((resolve) => { answer = resolve })
      const leave = p.mw.w.overrides[LEAVE_D]!
      p.mw.w.overrides[LEAVE_D] = async (body, signal) => {
        const res = await leave(body, signal)
        await gate
        return res
      }
      p.b.hold()
      await pressLeave()
      await wait(50)
      act(() => pushEvent({ type: 'channels', workspace_id: 3 }))
      await wait(200)
      answer()
      await wait(100)
      p.b.release()
      await leftCleanly(p)
    })
  }

  it('B26：抜けて戻る途中に、抜ける前の一覧（まだその会話がある）が届いても、招待し直されたと取りちがえない', async () => {
    const p = await privateThread()
    const left = p.mw.w.overrides[LEAVE_D]!
    const before = [...p.mw.w.channels]
    p.b.hold()
    let after = before
    p.mw.w.overrides[LEAVE_D] = async (body, signal) => {
      const res = await left(body, signal)
      after = p.mw.w.channels
      p.mw.w.channels = before
      return res
    }
    await pressLeave()
    await wait(100)
    // 古い一覧が届く（ほかのチャンネルの名前が変わった分で、一覧が新しい物に替わったことを確かめる）。
    p.mw.w.channels = before.map((c) => (c.id === 9 ? { ...c, name: 'dev2' } : c))
    act(() => pushEvent({ type: 'channels', workspace_id: 3 }))
    await waitFor(() => expect(document.querySelector(`a[href="${C}"]`)?.textContent).toContain('dev2'))
    p.mw.w.channels = after
    p.b.release()
    await leftCleanly(p)
  })

  it('B33：移る途中にほかの会話へ移り、招待し直された会話を、一覧が届く前に通知から開くと、その会話が開く', async () => {
    const p = await privateThread()
    cancelNaming(p)
    await pressLeave()
    await until(O)
    await quiet(p.b)
    inviteAgain(p)
    act(() => void p.r.navigate(D))
    await wait(300)
    await until(D)
  })

  it('B27：「移る」の行き先が捨てられていたら、「/」へ移る', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    failNaming('InvalidStateError')
    await leaveBox(p)
    expect(window.location.pathname).toBe(C)
    expect(p.b.at).toBe(p.start)
  })

  it('B28：確かめの間に行き先が替わったら、最後に押した行き先へ移る（Q-321）', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await quiet(p.b)
    act(() => void p.r.navigate('/workspaces/new'))
    await wait()
    await leaveBox(p)
    expect(`${p.b.at - p.start} ${window.location.pathname}`).toBe('1 /workspaces/new')
  })

  it('B29：「新規登録」と「ログイン」を行き来しても、履歴は増えない（Q-675）', async () => {
    const p = await open('/me', { outside: true, world: { loggedIn: false } })
    const start = p.b.at
    fireEvent.click(await screen.findByRole('link', { name: '新規登録' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/signup/))
    fireEvent.click(await screen.findByRole('link', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    expect(p.b.at).toBe(start)
    await login()
    await quiet(p.b)
    fireEvent.click(await backLink())
    await quiet(p.b)
    expect(`${p.b.at - start} ${window.location.pathname}`).toBe(`0 ${G}`)
  })

  it('B30：消えたチャンネルから移る途中に「閉じる」を押しても、1 つだけ戻る', async () => {
    const p = await S.S12!.setup()
    const start = p.b.at
    const button = await closeButton()
    atFirstMove(() => {}, () => button.click())
    await deleteD(p)
    expect(`${p.b.at - start} ${currentLocation()}`).toBe(`-1 ${G}`)
  })

  it('B31：もうほかの会話へ移っているのに「戻る」を押しても、移った先のまま', async () => {
    const p = await settings()
    const start = p.b.at
    const button = await backLink()
    act(() => {
      void p.r.navigate(O)
      button.click()
    })
    await quiet(p.b)
    expect(`${p.b.at - start} ${currentLocation()}`).toBe(`1 ${O}`)
  })

  it('B32：名指しの失敗の知らせを待つ間に人が移ったら、移った先をつぶさない', async () => {
    const p = await S.S1!.setup()
    const start = p.b.at
    failNaming('InvalidStateError')
    const button = await closeButton()
    act(() => {
      button.click()
      void p.r.navigate(O)
    })
    await quiet(p.b)
    expect(`${p.b.at - start} ${currentLocation()}`).toBe(`1 ${O}`)
    expect(p.b.urls[start]).toBe(`${C}?thread=2`)
  })

  it('B35：「移る」のあと、移り終わる前にまた変えたら、もう一度確かめる', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    const [button, input] = [await screen.findByRole('button', { name: '移る' }), await nameBox()]
    fireEvent.click(button)
    fireEvent.change(input, { target: { value: 'またかえた' } })
    await quiet(p.b)
    await stays('またかえた')
    await box()
  })

  it('B36：古いブラウザーで、変えた欄があり、同時に押しても、確かめが出て入力が残る（Q-676）', async () => {
    old = true
    const p = await dirty()
    overlap(await backLink())
    await box()
    await quiet(p.b)
    await stays()
    await press('残る')
    await wait()
    // 重ならない時の「戻る」は、1 つ戻らずに「/」へ置き換える（D10）。今の 1 件の場所だけが替わる。
    fireEvent.click(await backLink())
    await box()
    await wait()
    await leaveBox(p)
    await until(C)
    await quiet(p.b)
    expect(p.b.at).toBe(2)
    expect(p.b.urls).toEqual([G, C, C])
  })

  it('B37：古いブラウザーで、保存の返事を待つ間に同時に押しても、保存が済むまで待つ', async () => {
    old = true
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    overlap(await backLink())
    await quiet(p.b)
    expect(window.location.pathname).toBe('/me')
    release()
    await until(C)
  })

  it('B38：「移る」が取り消されたら、入力と控えが残り、もう一度「移る」で 1 つ前に着く', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    failNaming('AbortError', 1)
    await leaveBox(p)
    await stays()
    expect(drafts()).toContain('かえた名前')
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
    expect(drafts()).not.toContain('かえた名前')
  })

  it('B39：B16 の形で、ブラウザの「戻る」でスレッドを閉じても、会話が出る', async () => {
    const p = await narrowThread()
    act(() => back())
    await quiet(p.b)
    isBack(p)
    await until(C)
  })

  it('B40：B16 のあとの「←」は、一覧に置き換わる', async () => {
    const p = await narrowThread()
    fireEvent.click(await closeButton())
    await quiet(p.b)
    fireEvent.click(await arrow())
    await until(W)
    expect(p.b.at).toBe(p.start - 1)
  })

  it('B41：一覧の場所から開いた会話から、ほかの会話へ移って狭め、「戻る」を押すと、一覧に着く（前からの決まり）', async () => {
    const p = await narrowThread()
    await p.vp.setNarrow(false)
    fireEvent.click(await closeButton())
    await quiet(p.b)
    await link(p, O)
    await p.vp.setNarrow(true)
    act(() => back())
    await quiet(p.b)
    await until(W)
  })

  it('B42：B16 の形で、スレッドを閉じずにチャンネルが消えたら、1 つ前を全員のチャンネルに置き換える', async () => {
    const p = await narrowThread(D)
    await connect()
    await quiet(p.b)
    await deleteD(p)
    expect(p.b.at).toBe(p.start - 1)
    await until(G)
  })

  it('B43：戻り終わるのを待つ間に「移る」を押し、また変えたら、もう一度確かめる', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    const [button, input] = [await screen.findByRole('button', { name: '移る' }), await nameBox()]
    onPop(() => {
      button.click()
      fireEvent.change(input, { target: { value: 'またかえた' } })
    })
    act(() => back())
    await quiet(p.b)
    await stays('またかえた')
    await box()
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
    expect(drafts()).not.toContain('またかえた')
  })

  it('B44：「移る」のあと、移り終わる前に「保存する」を押したら、保存が済むまで待つ', async () => {
    const p = await dirty()
    const release = holdSave(p)
    fireEvent.click(await backLink())
    await box()
    await wait()
    const [button, save] = [await screen.findByRole('button', { name: '移る' }), await screen.findByRole('button', { name: '保存する' })]
    p.b.hold()
    fireEvent.click(button)
    fireEvent.click(save)
    p.b.release()
    await quiet(p.b)
    expect(window.location.pathname).toBe('/me')
    release()
    await until(C)
    await quiet(p.b)
    isBack(p)
  })

  it('B45：「移る」のあと、移り終わる前に画像を選んだら、もう一度確かめる', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    const [button, input] = [await screen.findByRole('button', { name: '移る' }), await find('input[type="file"]')]
    fireEvent.click(button)
    fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } })
    await quiet(p.b)
    await stays()
    await box()
  })

  for (const [name, legacy] of [['B46', false], ['B47', true]] as const) {
    it(`${name}：欄を変えてブラウザの「戻る」を続けて 2 回押しても、「移る」で移れる${legacy ? '（古いブラウザー）' : ''}`, async () => {
      old = legacy
      const p = await dirty()
      act(() => {
        back()
        back()
      })
      await box()
      await quiet(p.b)
      // ブラウザの 1 件と、画面が合っている。
      expect(p.b.at).toBe(p.start)
      await stays()
      await wait()
      await leaveBox(p)
      await quiet(p.b)
      expect([C, G]).toContain(window.location.pathname)
      // 置き換えでなく、前の 1 件へ戻っている。
      expect(p.b.at).toBeLessThan(p.start)
      await until(window.location.pathname)
    })
  }

  it('B48：同じく 2 回押してから「残る」→「戻る」で、また確かめが出て、「移る」で 1 つ前に着く', async () => {
    const p = await dirty()
    act(() => {
      back()
      back()
    })
    await box()
    await quiet(p.b)
    await press('残る')
    await quiet(p.b)
    await stays()
    fireEvent.click(await backLink())
    await box()
    await quiet(p.b)
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
  })

  it('B49：自分の設定が履歴の 2 番目でも、戻している途中の「戻る」→「移る」で、1 つ前に着く', async () => {
    const p0 = await open(C)
    await click('.ws-me-name', '/me', p0)
    await type('かえた名前')
    const p = { ...p0, start: p0.b.at }
    const button = await backLink()
    onPop(() => button.click())
    act(() => back())
    await box()
    await quiet(p.b)
    await wait()
    await leaveBox(p)
    await quiet(p.b)
    isBack(p)
    expect(p.b.urls).toEqual([C, '/me'])
  })

  it('B50：「移る」の失敗の知らせを待つ間に人が移ったら、移った先をつぶさない', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    failLater()
    fireEvent.click(await screen.findByRole('button', { name: '移る' }))
    act(() => void p.r.navigate(O))
    await wait(200)
    await until(O)
    expect(p.b.urls).toEqual([G, C, '/me', O])
  })

  it('B61：「移る」の失敗の知らせを待つ間に「残る」を押したら、知らせが届いても移らない', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    failLater()
    fireEvent.click(await screen.findByRole('button', { name: '移る' }))
    await press('残る')
    await wait(200)
    await quiet(p.b)
    await stays()
    // 確かめも、勝手に出ない。
    noBox()
    expect(p.b.urls).toEqual([G, C, '/me'])
  })

  for (const [name, owner] of [['B51', true], ['B52', false]] as const) {
    it(`${name}：${owner ? 'オーナー' : 'メンバー'}が抜けて移る途中にほかへ移り、招待し直されたあと「戻る」で着くと、その会話が開く`, async () => {
      const p = await privateThread(owner)
      const native = window.navigation.traverseTo
      cancelNaming(p)
      await pressLeave()
      await until(O)
      await quiet(p.b)
      Object.assign(window.navigation, { traverseTo: native })
      act(() => pushEvent({ type: 'channels', workspace_id: 3 }))
      await wait(200)
      inviteAgain(p)
      act(() => pushEvent({ type: 'channels', workspace_id: 3 }))
      await waitFor(() => expect(document.querySelector(`a[href="${D}"]`)).not.toBeNull())
      act(() => back())
      await quiet(p.b)
      act(() => back())
      await quiet(p.b)
      await wait(200)
      await until(D)
    })
  }

  it('B53：1 つ前が捨てられていて、知らせの前にアプリが場所を書きかえても、「閉じる」で閉じる', async () => {
    const p = await open(G)
    await link(p, C)
    await openThread(p, C)
    failLater()
    fireEvent.click(await closeButton())
    act(() => {
      const l = p.r.state.location
      void p.r.navigate({ pathname: l.pathname, search: l.search }, { replace: true, state: l.state as unknown })
    })
    await wait(200)
    await until(C)
  })

  it('B54：保存のあとの自動の移動が取り消されたら、この画面に残り、次に欄を打っても確かめは勝手に出ない', async () => {
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    fireEvent.click(await backLink())
    await quiet(p.b)
    failNaming('AbortError', 1)
    release()
    await wait(200)
    await type('つぎの名前')
    await quiet(p.b)
    noBox()
    await stays('つぎの名前')
    // 「戻る」は、また押せる。
    fireEvent.click(await backLink())
    await box()
  })

  it('B55：古いブラウザーで、戻している途中に「戻る」を押し、すぐ保存の返事が届いても、1 つ前の 1 件をつぶさない', async () => {
    old = true
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    const button = await backLink()
    onPop(() => {
      button.click()
      release()
    })
    act(() => back())
    await until(C)
    await quiet(p.b)
    isBack(p)
    expect(p.b.urls[1]).toBe(C)
  })

  it('B56：欄を変え、ブラウザの「戻る」を止めて戻している途中にリンクを押したら、「移る」でリンクの先に着き、履歴は崩れない', async () => {
    const p = await dirty()
    onPop(() => void p.r.navigate('/workspaces/new'))
    act(() => back())
    await box()
    await quiet(p.b)
    await stays()
    await wait()
    await leaveBox(p)
    await until('/workspaces/new')
    expect(p.b.urls).toEqual([G, C, '/me', '/workspaces/new'])
  })

  it('B57：保存が済んだ瞬間にリンクを押しても、戻り終わるのを待って移り、履歴は崩れない', async () => {
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    onPop(() => {
      p.b.hold()
      release()
    })
    act(() => back())
    // 保存は済み、ブラウザは止めた「戻る」の先（1 つ前）にいるまま。
    await wait(200)
    expect(window.location.pathname).toBe(C)
    act(() => void p.r.navigate('/workspaces/new'))
    await wait(50)
    p.b.release()
    await until('/workspaces/new')
    await quiet(p.b)
    expect(p.b.urls).toEqual([G, C, '/me', '/workspaces/new'])
  })

  it('B58：検索の結果から条件を変えて探し、「戻る」の描き直しの前に「←」を押しても、1 つだけ戻る', async () => {
    const p = await S.S15!.setup()
    const first = currentLocation()
    await act(async () => {
      await p.r.navigate(`${W}/search?q=${encodeURIComponent('件')}`, { state: { fromList: true } })
    })
    await quiet(p.b)
    const start = p.b.at
    const button = await arrow()
    onPop(() => button.click())
    act(() => back())
    await quiet(p.b)
    expect(p.b.at).toBe(start - 1)
    await until(first)
  })

  it('B59：履歴のメニューで、離れた「もとは一覧の場所」の 1 件へ飛んだ時は、一覧を出す', async () => {
    const p = await narrowThread()
    await p.vp.setNarrow(false)
    fireEvent.click(await closeButton())
    await quiet(p.b)
    await link(p, O)
    await push(p, `${C}?thread=2`)
    await p.vp.setNarrow(true)
    await quiet(p.b)
    act(() => window.history.go(-2))
    await quiet(p.b)
    await until(W)
  })

  it('B60：「閉じる」が取り消されたあと、ほかの所を使っていてブラウザの「戻る」で閉じても、フォーカスを奪わない', async () => {
    const p = await S.S1!.setup()
    failNaming('AbortError', 1)
    fireEvent.click(await closeButton())
    await quiet(p.b)
    await until(`${C}?thread=2`)
    const search = await find('.ws-search input')
    act(() => search.focus())
    act(() => back())
    await until(C)
    await quiet(p.b)
    expect(document.activeElement).toBe(search)
    // もう一度開いて、また閉じられる。
    await openThread(p, C)
    fireEvent.click(await closeButton())
    await until(C)
  })

  it('B62：「戻る」を続けて 2 回押し、戻している途中に「移る」を押しても、自分の設定に戻ってこない', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    const button = await screen.findByRole('button', { name: '移る' })
    onSecondPop(() => button.click())
    act(() => {
      back()
      back()
    })
    await quiet(p.b)
    await quiet(p.b)
    expect(p.b.at).toBeLessThan(p.start)
    await until(window.location.pathname)
    expect(drafts()).not.toContain('かえた名前')
  })

  it('B63：保存の返事を待つ間に「戻る」を続けて 2 回押し、戻している途中に返事が届いても、自分の設定に戻ってこない', async () => {
    const p = await dirty()
    const release = holdSave(p)
    await press('保存する')
    onSecondPop(() => {
      p.b.hold()
      release()
    })
    act(() => {
      back()
      back()
    })
    await wait(200)
    p.b.release()
    await quiet(p.b)
    await quiet(p.b)
    expect(p.b.at).toBeLessThan(p.start)
    await until(window.location.pathname)
  })

  // 返事が届いてから描き直すまでのどこで移っても（待つ数を変えて、間を少しずつずらす）。
  for (let k = 0; k <= 20; k++) {
    it(`B64-${k}：保存中に元の値へ打ち直した欄は、返事が届いた瞬間に移っても、確かめなしに消えない`, async () => {
      const p = await dirty()
      const release = holdSave(p)
      await press('保存する')
      await type('山田 太郎')
      release()
      for (let i = 0; i < k; i++) {
        await Promise.resolve()
      }
      void p.r.navigate('/workspaces/new')
      await box()
      await quiet(p.b)
      await stays('山田 太郎')
    })
  }

  it('B68：保存中に元の値へ打ち直した欄は、返事より先に自分の知らせで読み直しても、保存した値で上書きされない', async () => {
    const p = await dirty()
    await connect()
    await quiet(p.b)
    const release = holdSave(p)
    await press('保存する')
    await type('山田 太郎')
    const reads = vi.fn(() => json(200, profile({ display_name: 'かえた名前', version: 2 })))
    p.mw.w.overrides['GET /api/me/profile'] = reads
    act(() => pushEvent({ type: 'profile', user_id: 1 }))
    await waitFor(() => expect(reads).toHaveBeenCalled())
    await wait(100)
    await stays('山田 太郎')
    release()
    await wait(100)
    await stays('山田 太郎')
    // 保存していない変更として、確かめが出る。
    fireEvent.click(await backLink())
    await box()
  })

  it('B69：消えたチャンネルから移る名指しが、人の「戻る」で取り消されても（Safari）、消えた会話に着かない', async () => {
    const p = await S.S12!.setup()
    Object.assign(window.navigation, {
      traverseTo: () => {
        back()
        const failed = Promise.reject(new DOMException('x', 'AbortError'))
        return { committed: failed, finished: failed }
      },
    })
    p.mw.deleteChannelAndNotify(8)
    await until(G)
    await quiet(p.b)
    await wait(100)
    await until(G)
    expect(p.b.urls.slice(0, p.b.at + 1).some((u) => u.includes(D))).toBe(false)
  })

  it('B65：消えたチャンネルから移る名指しが取り消されたら、全員のチャンネルに置き換える', async () => {
    const p = await S.S12!.setup()
    failNaming('AbortError', 1)
    p.mw.deleteChannelAndNotify(8)
    await until(G)
    await quiet(p.b)
    expect(window.location.pathname + window.location.search).toBe(G)
  })

  for (const [name, legacy] of [['B66', false], ['B67', true]] as const) {
    it(`${name}：止めて戻している途中に「残る」を押し、すぐ「戻る」を押したら、また確かめが出る${legacy ? '（古いブラウザー）' : ''}`, async () => {
      old = legacy
      const p = await dirty()
      onPop(() => p.b.hold())
      act(() => back())
      await box()
      await press('残る')
      noBox()
      fireEvent.click(await backLink())
      await box()
      p.b.release()
      await quiet(p.b)
      await stays()
      await wait()
      await leaveBox(p)
      await until(C)
      await quiet(p.b)
      // 古いブラウザーでは、置き換える（D10）。
      expect(`${p.b.at - p.start} ${window.location.pathname}`).toBe(`${legacy ? 0 : -1} ${C}`)
    })
  }
})

describe('表 4：履歴が動いている途中に、アプリが移る（L-126・L-127）', () => {
  // 履歴を止めて、戻る途中を長くする。
  // 移った先へ帰す動き（2 つ目の名指し）を頼んだ所で止める。
  const holdWhenHoming = (p: Page) => {
    const native = window.navigation.traverseTo.bind(window.navigation)
    let n = 0
    Object.assign(window.navigation, { traverseTo: (key: string) => { n += 1; if (n === 2) { p.b.hold() } return native(key) } })
  }
  // 画面は移った先のまま、アドレスだけが 1 つ前にある。
  const expectHoming = (p: Page) => expect([window.location.pathname + window.location.search, p.r.state.location.pathname]).toEqual([C, D])
  const slowly = async (p: Page, f: () => void | Promise<void>) => { p.b.hold(); await f(); await wait(60); p.b.release(); await quiet(p.b) }
  const addressFits = () => waitFor(() => expect(currentLocation()).toBe(window.location.pathname + window.location.search))

  it('N1：「閉じる」の途中に左の列の会話を押すと、その会話が開き、「戻る」で押す前の画面（スレッド）に戻る', async () => {
    const p = await S.S1!.setup()
    const [button, to] = [await closeButton(), await find(`a[href="${O}"]`)]
    await slowly(p, () => { fireEvent.click(button); fireEvent.click(to) })
    await until(O)
    await addressFits()
    expect(p.b.urls).toEqual([G, C, `${C}?thread=2`, O])
    act(() => back())
    await quiet(p.b)
    await until(`${C}?thread=2`)
  })
  it('N2：「閉じる」の途中に、左の列の会話を続けて 2 つ押すと、後に押した会話が開く', async () => {
    const p = await S.S1!.setup()
    const [button, one1, two2] = [await closeButton(), await find(`a[href="${O}"]`), await find(`a[href="${D}"]`)]
    await slowly(p, () => { fireEvent.click(button); fireEvent.click(one1); fireEvent.click(two2) })
    await until(D)
    await addressFits()
  })
  it('N3：「作る」の返事を待つ間に「戻る」を押し、戻り終わる前に返事が届くと、作った先が開く', async () => {
    const p = await S.S7!.setup()
    let release = () => {}
    const gate = new Promise<void>((ok) => { release = ok })
    p.mw.w.overrides['POST /api/workspaces'] = async () => { await gate; return json(201, { workspace: { id: 3, name: 'つくる', icon_url: null }, general_conversation_id: 7, replayed: false }) }
    fireEvent.change(document.querySelector('form input')!, { target: { value: 'つくる' } })
    fireEvent.submit(document.querySelector('form')!)
    await wait(30)
    const link1 = await backLink()
    await slowly(p, async () => { fireEvent.click(link1); await act(async () => { release(); await gate }) })
    await until(G)
    await addressFits()
    expect(p.b.urls).toEqual([G, C, '/workspaces/new', G])
  })
  const logout = () => simulateLogoutInOtherTab(1)
  it('N4：止めた「戻る」を戻している途中に、ほかのタブでログアウトすると、ログインの画面とアドレスが合い、履歴の 1 つ前は残る', async () => {
    const p = await dirty()
    onPop(() => { p.b.hold(); logout() })
    act(() => back())
    await wait(60)
    p.b.release()
    await quiet(p.b)
    await screen.findByRole('button', { name: 'ログイン' })
    await until('/login')
    await addressFits()
    expect(p.b.urls).toEqual([G, C, '/login'])
  })
  it('N5：止めた「戻る」を戻している途中に、ログインが切れると、ログインの画面とアドレスが合う', async () => {
    const p = await dirty()
    p.mw.w.overrides['GET /api/me'] = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
    p.mw.w.overrides['GET /api/workspaces'] = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
    onPop(() => { p.b.hold(); window.dispatchEvent(new Event('focus')); pushEvent({ type: 'workspaces' }) })
    act(() => back())
    await wait(200)
    p.b.release()
    await quiet(p.b)
    await waitFor(() => expect(window.location.pathname).toBe('/login'))
    expect(currentLocation().split('?')[0]).toBe('/login')
    // /me の 1 件だけが、ログインの画面に置き換わる。前の 2 件はそのまま。
    expect(p.b.urls.map((u) => u.split('?')[0])).toEqual([G, C, '/login'])
  })
  it('N6：「戻る」が 2 つ重なって戻している途中に、ほかのタブでログアウトすると、ログインの画面とアドレスが合う', async () => {
    const p = await dirty()
    onSecondPop(logout)
    act(() => { back(); back() })
    await wait(1200)
    await quiet(p.b)
    await screen.findByRole('button', { name: 'ログイン' })
    expect(window.location.pathname).toBe('/login')
    await until('/login')
  })
  it('N7：「戻る」が 2 つ重なって戻している途中にリンクを押すと、確かめが出て、入力は残り、「移る」でリンクの先か 1 つ前に着く', async () => {
    const p = await dirty()
    onSecondPop(() => void p.r.navigate('/workspaces/new'))
    act(() => { back(); back() })
    await box()
    await quiet(p.b)
    await stays()
    await wait()
    await leaveBox(p)
    expect([C, '/workspaces/new']).toContain(window.location.pathname)
    await addressFits()
  })
  it('N26：「戻る」が 2 つ重なって戻している途中にリンクが待っていて、先に「移る」を押しても、押しっぱなしのまま残らず、どちらかの先に着く', async () => {
    const p = await dirty()
    onSecondPop(() => { p.b.hold(); void p.r.navigate('/workspaces/new') })
    act(() => { back(); back() })
    await box()
    fireEvent.click(await screen.findByRole('button', { name: '移る' }))
    // まだ戻している途中（リンクは待っている）。
    expect([p.b.idle, p.r.state.location.pathname]).toEqual([false, '/me'])
    p.b.release()
    await wait(1200)
    await quiet(p.b)
    expect([C, '/workspaces/new']).toContain(window.location.pathname)
    await addressFits()
  })
  it('N8：「移る」で戻っている途中にリンクを押すと、確かめは済んでいるので、リンクの先が開く', async () => {
    const p = await dirty()
    fireEvent.click(await backLink())
    await box()
    await wait()
    const go = await screen.findByRole('button', { name: '移る' })
    await slowly(p, () => { fireEvent.click(go); act(() => void p.r.navigate(O)) })
    await until(O)
    await addressFits()
    expect(p.b.urls).toEqual([G, C, '/me', O])
  })
  it('N9：「閉じる」の途中に会話を押しても、フォーカスは迷子にならない（押したリンクか、開いた会話の中）', async () => {
    const p = await S.S1!.setup()
    const [button, to] = [await closeButton(), await find(`a[href="${O}"]`)]
    await slowly(p, () => { fireEvent.click(button); to.focus(); fireEvent.click(to) })
    await until(O)
    await wait(50)
    const at = document.activeElement
    expect(at).not.toBeNull()
    expect(at === to || at?.closest('main, .ws-main') !== null, at?.outerHTML.slice(0, 80)).toBe(true)
    expect(at).not.toBe(document.body)
  })
  it('N10：「戻る」が終わる知らせが来なくても、押した会話はすぐ開き、1 秒より後の「戻る」も 1 つずつ効く', async () => {
    const p = await S.S1!.setup()
    const never = new Promise<never>(() => {})
    Object.assign(window.navigation, { traverseTo: () => ({ committed: never, finished: never }) })
    const [button, to] = [await closeButton(), await find(`a[href="${O}"]`)]
    fireEvent.click(button)
    fireEvent.click(to)
    await until(O)
    await wait(1500)
    act(() => back())
    await quiet(p.b)
    await until(`${C}?thread=2`)
    await addressFits()
  })
  it('N11：消えたチャンネルから移る途中に会話を押すと、その会話が開き、「戻る」を続けると、消えた会話の所で全員のチャンネルになる', async () => {
    const p = await S.S12!.setup()
    const to = await find(`a[href="${O}"]`)
    p.b.hold()
    p.mw.deleteChannelAndNotify(8)
    await wait(200)
    fireEvent.click(to)
    p.b.release()
    await quiet(p.b)
    await until(O)
    await addressFits()
    act(() => back())
    await quiet(p.b)
    // スレッドの 1 件は残る（matrix-step-back.md の X5）。もう 1 つ戻ると、全員のチャンネルになる。
    act(() => back())
    await quiet(p.b)
    await until(G)
  })
  it('N13：スマホの「←」の途中に「返信」を押すと、スレッドが開き、「閉じる」で会話に戻り、「←」で一覧に戻る', async () => {
    const p = await S.S3!.setup()
    const [button, reply] = [await arrow(), await screen.findByRole('button', { name: /^返信 2 件/ })]
    await slowly(p, () => { fireEvent.click(button); fireEvent.click(reply) })
    await until(`${C}?thread=2`)
    await addressFits()
    fireEvent.click(await closeButton())
    await quiet(p.b)
    await until(C)
    fireEvent.click(await arrow())
    await quiet(p.b)
    await until(W)
  })
  it('N14：「作る」の返事を待つ間に「戻る」と、ほかの場所への移動が続き、そのあと返事が届いても、押した場所のまま', async () => {
    const p = await S.S7!.setup()
    let release = () => {}
    const gate = new Promise<void>((ok) => { release = ok })
    p.mw.w.overrides['POST /api/workspaces'] = async () => { await gate; return json(201, { workspace: { id: 3, name: 'つくる', icon_url: null }, general_conversation_id: 7, replayed: false }) }
    fireEvent.change(document.querySelector('form input')!, { target: { value: 'つくる' } })
    fireEvent.submit(document.querySelector('form')!)
    await wait(30)
    const link1 = await backLink()
    await slowly(p, async () => { fireEvent.click(link1); act(() => void p.r.navigate(O)); await act(async () => { release(); await gate }) })
    await until(O)
    await addressFits()
  })
  it('N15：「閉じる」の途中に別のスレッドの場所へ移り、帰している途中に、その「閉じる」を押しても、効く（着いてから戻る）', async () => {
    const p = await S.S1!.setup()
    const button = await closeButton()
    const D2 = `${D}?thread=2`
    holdWhenHoming(p)
    act(() => { button.click(); void p.r.navigate(D2, { state: { threadPushed: true } }) })
    await until(D2)
    await wait(60)
    expectHoming(p)
    fireEvent.click(await closeButton())
    p.b.release()
    await quiet(p.b)
    // 履歴の 1 つ前（押す前のスレッド）へ 1 つ戻る。
    await until(`${C}?thread=2`)
    await addressFits()
    expect(p.b.at).toBe(2)
  })
  it('N16：変えた欄がないまま「戻る」を押し、着く前に欄を変えたら、確かめが出て、入力は残る', async () => {
    const p = await settings()
    const [button, input] = [await backLink(), await nameBox()]
    await slowly(p, () => { fireEvent.click(button); fireEvent.change(input, { target: { value: 'かえた名前' } }) })
    await box()
    await stays()
    await addressFits()
  })
  it('N17：Firefox：「閉じる」の途中にほかの会話へ移り、「戻る」でスレッドに帰ったあと、「閉じる」がまた効く', async () => {
    const p = await S.S1!.setup()
    p.b.swallow()
    const button = await closeButton()
    await slowly(p, () => { fireEvent.click(button); act(() => void p.r.navigate(O)) })
    await until(O)
    act(() => back())
    await quiet(p.b)
    await until(`${C}?thread=2`)
    fireEvent.click(await closeButton())
    await quiet(p.b)
    await until(C)
    await addressFits()
    // 1 つだけ戻っている（元の会話の 1 件にいる）。
    expect(p.b.at).toBe(p.b.urls.lastIndexOf(C))
  })
  it('N18：「閉じる」の途中にほかの会話のリンクを押すと、フォーカスは押したリンクに残る（会話の枠に奪われない）', async () => {
    const p = await S.S1!.setup()
    const button = await closeButton()
    const link = document.querySelector<HTMLElement>(`a[href="${O}"]`)!
    await slowly(p, () => { fireEvent.click(button); link.focus(); fireEvent.click(link) })
    await until(O)
    expect(document.activeElement?.getAttribute('href')).toBe(O)
  })
  it('N19：戻している途中にリンクを押し、続けてほかのタブでログアウトすると、ログインの画面とアドレスが合う', async () => {
    const p = await dirty()
    onPop(() => { p.b.hold(); void p.r.navigate(O); logout() })
    act(() => back())
    await wait(60)
    p.b.release()
    await quiet(p.b)
    await screen.findByRole('button', { name: 'ログイン' })
    await waitFor(() => expect(window.location.pathname).toBe('/login'))
    expect(currentLocation().split('?')[0]).toBe('/login')
  })
  it('N20：戻し終わる知らせが、「移る」を押したあとにおくれて届いても、移る', async () => {
    const p = await dirty()
    onPop(() => p.b.hold())
    act(() => back())
    await box()
    await wait()
    fireEvent.click(await screen.findByRole('button', { name: '移る' }))
    await wait(100)
    p.b.release()
    await quiet(p.b)
    await until(C)
    await addressFits()
  })
  it('N22：戻し終わる知らせがずっと来なくても、アドレスと画面は合い、「残る」で入力が残る', async () => {
    const p = await dirty()
    onPop(() => p.b.hold())
    act(() => back())
    await box()
    await wait(1350)
    await addressFits()
    p.b.release()
    await quiet(p.b)
    await press('残る')
    await stays()
    await addressFits()
  })
  it('N21：帰している途中に会話を押し、続けて古い画面の「閉じる」を押しても、押した会話が開く', async () => {
    const p = await S.S1!.setup()
    const button = await closeButton()
    holdWhenHoming(p)
    act(() => { button.click(); void p.r.navigate(`${D}?thread=2`, { state: { threadPushed: true } }) })
    await until(`${D}?thread=2`)
    await wait(60)
    expectHoming(p)
    const close = await closeButton()
    fireEvent.click(await find(`a[href="${O}"]`))
    fireEvent.click(close)
    p.b.release()
    await quiet(p.b)
    await until(O)
    await addressFits()
  })
  it('N12：途中で押した会話で送る文は、その会話へ行く（入力欄は押した会話のもの）', async () => {
    const p = await S.S1!.setup()
    const [button, to] = [await closeButton(), await find(`a[href="${O}"]`)]
    await slowly(p, () => { fireEvent.click(button); fireEvent.click(to) })
    await until(O)
    expect(document.querySelector('.ws-thread')).toBeNull()
    expect(document.querySelector(`a[href="${O}"]`)?.getAttribute('aria-current')).toBe('page')
    const asked: string[] = []
    const real = window.fetch
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'POST') { asked.push(String(input)) } return real(input, init) }) as typeof fetch
    try {
      const text = await find('.composer textarea')
      fireEvent.change(text, { target: { value: 'やあ' } })
      fireEvent.click(await screen.findByRole('button', { name: '送信' }))
      await waitFor(() => expect(asked.some((u) => u.includes('/conversations/20/messages'))).toBe(true))
    } finally {
      window.fetch = real
    }
  })
  it('N28：「戻る」が着く前に欄を変えてほかへ移ると、確かめの「移る」で、あとから移ろうとした先に着く', async () => {
    const p = await settings()
    const [button, input] = [await backLink(), await nameBox()]
    await slowly(p, () => { fireEvent.click(button); fireEvent.change(input, { target: { value: 'かえた名前' } }); act(() => void p.r.navigate('/workspaces/new')) })
    await box()
    await stays()
    await addressFits()
    fireEvent.click(await screen.findByRole('button', { name: '移る' }))
    await until('/workspaces/new')
    await quiet(p.b)
    await until('/workspaces/new')
  })
  it('N23：「閉じる」の途中に、ほかのタブでログアウトすると、ログインの画面とアドレスが合う', async () => {
    const p = await S.S1!.setup()
    const button = await closeButton()
    await slowly(p, () => { fireEvent.click(button); logout() })
    await screen.findByRole('button', { name: 'ログイン' })
    await waitFor(() => expect(window.location.pathname).toBe('/login'))
    expect(currentLocation().split('?')[0]).toBe('/login')
  })
  it('N24：「閉じる」の途中にチャンネルが消えると、全員のチャンネルになり、消えた会話は残らない', async () => {
    const p = await open(O)
    await link(p, D)
    await openThread(p, D)
    await connect()
    const button = await closeButton()
    await slowly(p, async () => { fireEvent.click(button); p.mw.deleteChannelAndNotify(8); await wait(60) })
    await until(G)
    await addressFits()
    expect(p.b.urls.slice(0, p.b.at + 1).some((u) => u.startsWith(D))).toBe(false)
  })
  it('N25：戻している途中にリンクを押し、着く前に別の人の画面に替わったら、前の人が押した場所へは移らない', async () => {
    const p = await dirty()
    onPop(() => { p.b.hold(); void p.r.navigate(O) })
    act(() => back())
    await wait(60)
    p.mw.w.overrides['GET /api/me'] = () => json(200, { user: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' } })
    await returnToTab()
    const shown = () => document.body.textContent + [...document.querySelectorAll('input')].map((i) => i.value).join()
    await waitFor(() => expect(shown()).toContain('次郎'))
    p.b.release()
    await quiet(p.b)
    await wait(100)
    expect(p.b.urls).not.toContain(O)
    await addressFits()
  })
})

// 順番を混ぜて、いつも守ること（docs/matrix-step-back.md の X1〜X4）を見る。種は決まっているので、落ちたら同じ順番でもう一度流せる。
describe('表 3：自分の設定で、順番を混ぜる', () => {
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
  for (const legacy of [false, true]) {
    for (let seed = 1; seed <= 20; seed++) {
      it(`種 ${seed}${legacy ? '（古いブラウザー）' : ''}：変えた欄は確かめなしに消えず、アドレスと画面が合う`, async () => {
        old = legacy
        const r = random(seed * 7919)
        const p = await dirty()
        fireEvent.click(await backLink())
        await box()
        await wait()
        const trace: string[] = []
        let left = false
        const log: string[] = []
        window.addEventListener('popstate', () => log.push(`${p.b.at}${window.location.pathname}`))
        const button = (name: string) => screen.queryByRole('button', { name })
        const ops: [number, string, () => void][] = [
          [0.45, '戻る', () => back()],
          // 「移る」のあとの「進む」は、人が自分の設定を開き直しただけなので、混ぜない。
          [0.55, '進む', () => { if (!left) { window.history.forward() } }],
          [0.65, 'リンク', () => void p.r.navigate('/workspaces/new')],
          [0.75, '画面の戻る', () => screen.queryByRole('link', { name: '戻る' })?.click()],
          [0.9, '移る', () => { const b = button('移る'); if (b !== null) { left = true; b.click() } }],
          [1, '残る', () => { const b = button('残る'); if (b !== null) { left = false; b.click() } }],
        ]
        for (let i = 0; i < 6; i++) {
          const x = r()
          const [, name, run] = ops.find(([limit]) => x < limit)!
          if (name === '移る') {
            await quiet(p.b)
          }
          trace.push(name)
          act(run)
          if (r() < 0.6) {
            await wait(Math.floor(r() * 5))
          }
        }
        for (let i = 0; i < 3; i++) {
          await quiet(p.b)
        }
        const note = `${trace.join('→')}｜${p.b.at} ${p.b.urls.join(' ')}｜${log.join(' ')}`
        expect(p.b.idle, note).toBe(true)
        // アドレスと、描いた画面が合う。
        expect(currentLocation(), note).toBe(window.location.pathname)
        if (window.location.pathname === '/me') {
          expect((await nameBox()).value, note).toBe('かえた名前')
          // 「移る」を押したあとに自分の設定にいるなら、控えも残っている。
          expect(drafts(), note).toContain('かえた名前')
        } else {
          expect(left, note).toBe(true)
        }
      }, 20_000)
    }
  }
})
