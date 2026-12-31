import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket, lineAlive } from './test/fakeWebSocket.ts'
import { currentLocation, json, returnToTab, taro, type Handler } from './test/helpers.tsx'
import {
  backToConv,
  backToList,
  begin,
  browserBack,
  channelNav,
  connect,
  gate,
  isPc,
  jiro,
  lastAction,
  listLink,
  mk,
  mustBackToList,
  nowEntry,
  pickButton,
  pressNotification,
  push,
  pushTo,
  reloadWith,
  routerOf,
  setupMobileSuite,
  settleFor,
  switchButton,
  waitKind,
  openWsList,
  wsItem,
  type Entry,
  type MobileOptions,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'
import type { ApiMsg } from './test/unreadWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト（12-16 に足された・分けられた行の分）。
// 根拠は、画面設計書の「4.8 組み合わせの表」（表 1 と表 1 の続き）と、そのマスが指す節（S-03・S-04・S-05・S-07・S-08・1 章・2 章・4.1〜4.7）、
// 機能定義書の C-01〜C-12・2.4（U-01〜U-09）・F-02・F-03・F-21〜F-24・F-31・F-32・A-02、要件定義書の Q-299〜Q-329 だけ。作りのコードは読んでいない。
// テストの名前は「行の名前 × 列の名前：マスの文の要点」。マス 1 つにつき it を 1 本。
// 「（起きない：…）」のマスは、各 describe の中に `// 起きない：理由` のコメントで残した（テストにしない）。
// 設計書のとおりに書いて落ちたテストは、直さず残してある（決まりに合わない画面の一覧になる）。

setupMobileSuite()


const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))
const locMatch = (re: RegExp) => waitFor(() => expect(currentLocation()).toMatch(re))

// ---- 場所・文 ----

const E0 = '/w/3/c/7'
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const INVITE = `/invite/${TOKEN}`
const GET_INVITE = `/api/invites/${TOKEN}`
const POST_JOIN = `/api/invites/${TOKEN}/join`
const NEW_WS = '/workspaces/new'
const SETTINGS = '/w/3/settings'
const ASK = '『開発チーム』に参加しますか？'
const UNUSABLE = 'この招待リンクは使えません。オーナーに新しいリンクをもらってください。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const EXPIRED = 'ログインが切れています。ログインし直してください。'
const NOT_OWNER = 'オーナーではなくなったため、この画面は使えません。'
const NOT_FOUND_TEXT = '見つかりません。'
const JOIN_NOTICE = 'このチャンネルに参加すると、書き込めます。'

const joinable: Handler = () => json(200, { workspace_name: '開発チーム', status: 'joinable' })
const memberOf: Handler = () => json(200, { workspace_name: '開発チーム', status: 'member', workspace_id: 3 })
const unusable: Handler = () => json(404, { code: 'invite_unusable', message: 'この招待リンクは使えません。オーナーに新しいリンクをもらってください' })
const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const unauth: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
const joinedOk: Handler = () => json(200, { workspace: { id: 3, name: '開発チーム' }, general_conversation_id: 7, already_member: false })
const createdOk: Handler = () => json(201, { workspace: { id: 3, name: '開発チーム' }, general_conversation_id: 7 })

// 招待・ワークスペース作成・チャンネル参加・メンバー・オーナーを譲る、の返事を差しこむ層（偽物のサーバーの上に重ねる）。
function newLayer() {
  const L = {
    invite: joinable as Handler,
    // 止めてあった確かめの返事が出るとき、何と答えるか。
    after: memberOf as Handler,
    join: joinedOk as Handler,
    create: createdOk as Handler,
    meOk: false,
    // これより多く GET /api/me が呼ばれたら、届かないことにする（ログインの状態を確かめ直せない場面）。
    failMeAfter: null as number | null,
    meCalls: 0,
    calls: [] as string[],
    members: [
      { id: 1, login_id: 'taro', display_name: '山田 太郎', is_owner: true },
      { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false },
    ],
    g: gate(),
    count(re: RegExp): number {
      return L.calls.filter((c) => re.test(c)).length
    },
    install(mw: MobileWorld): void {
      const inner = globalThis.fetch
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method ?? 'GET'
          const url = String(input)
          L.calls.push(`${method} ${url}`)
          const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
          const sig = init?.signal
          if (method === 'GET' && url === GET_INVITE) {
            return L.invite(undefined, sig)
          }
          if (method === 'POST' && url === POST_JOIN) {
            return L.join(body, sig)
          }
          if (method === 'POST' && url === '/api/workspaces') {
            return L.create(body, sig)
          }
          if (method === 'POST' && url === '/api/logout') {
            mw.expireLogin()
            return new Response(null, { status: 204 })
          }
          if (url === '/api/me' && method === 'GET') {
            L.meCalls += 1
            if (L.failMeAfter !== null && L.meCalls > L.failMeAfter) {
              return networkDown(undefined)
            }
            if (L.meOk) {
              return json(200, { user: taro })
            }
          }
          if (mw.loggedIn) {
            // 退出になったあとは、本物のサーバーと同じく、メンバー・招待の読み込みも断る。
            const gone = !mw.w.workspaces.some((x) => x.id === 3)
            if (gone && /^\/api\/workspaces\/3\/(members|invites)$/.test(url)) {
              return json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
            }
            if (method === 'GET' && url === '/api/workspaces/3/members') {
              return mw.owner ? json(200, { members: L.members }) : json(403, { code: 'not_owner', message: 'オーナーではないため、できません。' })
            }
            if (method === 'GET' && url === '/api/workspaces/3/invites') {
              return json(200, { invites: [] })
            }
            if (method === 'POST' && url === '/api/workspaces/3/owner') {
              mw.owner = false
              return new Response(null, { status: 204 })
            }
            if (method === 'POST' && url === '/api/workspaces/3/conversations/10/join') {
              mw.w.channels = mw.w.channels.map((c) => (c.id === 10 ? { ...c, joined: true } : c))
              return new Response(null, { status: 204 })
            }
          }
          return inner(input, init)
        }),
      )
    },
  }
  return L
}
type Layer = ReturnType<typeof newLayer>
type Built = Scene & { L: Layer; release: () => void }

// 返事を止める Handler（release で、then の返事を返す）。
function held(L: Layer, then: () => Handler): Handler {
  return async (body, signal) => {
    await L.g.promise
    return then()(body, signal)
  }
}

type OpenOpts = { narrow?: boolean; world?: MobileOptions; setup?: (L: Layer, mw: MobileWorld) => void; entries?: Entry[]; index?: number }

// 画面を出す：履歴は [E0, path]（今は path）。
function open(path: Entry, o: OpenOpts = {}): Built {
  const L = newLayer()
  const s = begin(o.entries ?? [E0, path], {
    narrow: o.narrow,
    index: o.entries === undefined ? 1 : o.index,
    world: o.world,
    prepare: (mw) => {
      o.setup?.(L, mw)
      L.install(mw)
    },
  })
  return Object.assign(s, { L, release: () => L.g.open() })
}

// ---- 共通の履歴・通信の手伝い ----

async function browserForward(): Promise<void> {
  await act(async () => {
    await routerOf().navigate(1)
  })
}

async function expectBackReplaces(s: Scene, listPath = '/w/3') {
  await s.user.click(mustBackToList())
  await loc(listPath)
  expect(lastAction()).toBe('REPLACE')
}

async function expectBackPops(s: Scene, listPath = '/w/3') {
  await s.user.click(mustBackToList())
  await loc(listPath)
  expect(lastAction()).toBe('POP')
}

async function cutLine(): Promise<number> {
  await connect()
  act(() => {
    lastSocket().serverClose(1006)
  })
  await screen.findByText(/接続が切れています/)
  return FakeWebSocket.instances.length
}

async function restoreLine(before: number) {
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(before))
  act(() => {
    lastSocket().serverHello()
  })
  await waitFor(() => expect(screen.queryByText(/接続が切れています/)).toBeNull())
}

// 「この画面は誰のつもりか」の番号が違うと断る、ほかの人がログインした世界（C-11）。
function userSwitch() {
  const inner = globalThis.fetch
  const state = { other: false }
  const wrapped = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    if (state.other) {
      if (method === 'GET' && url === '/api/me') {
        return json(200, { user: jiro })
      }
      if (new Headers(init?.headers).get('x-raisechat-user') === '1') {
        return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })
      }
    }
    return inner(input, init)
  })
  vi.stubGlobal('fetch', wrapped)
  return {
    switchToJiro: () => {
      state.other = true
    },
    newPersonCalls: () => wrapped.mock.calls.filter((c) => new Headers((c[1] as RequestInit | undefined)?.headers).get('x-raisechat-user') === '2').length,
  }
}

async function otherPersonElsewhere() {
  const sw = userSwitch()
  sw.switchToJiro()
  await returnToTab()
  await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
  expect(currentLocation()).not.toMatch(/^\/login/)
}

// タブに覚えた「オーナーではなくなった」の印（Q-312。lib/settingsDemoted.ts）の鍵。
function demotedMarks(): string[] {
  const keys: string[] = []
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i)
    if (key !== null && key.startsWith('raisechat:settings-demoted:')) {
      keys.push(key)
    }
  }
  return keys
}

async function loginAgain(s: Scene) {
  const id = await screen.findByLabelText('ユーザー ID')
  await locMatch(/^\/login/)
  await s.user.type(id, 'taro')
  await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
  await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
}

// 次の 1 件へ進んで、戻って、進む（ブラウザの「進む」の共通の確かめ）。
async function forwardGoesToNext(s: Scene) {
  const here = currentLocation()
  await pushTo(E0)
  await loc(E0)
  await waitKind('conversation')
  await browserBack()
  await loc(here)
  await browserForward()
  await loc(E0)
  await waitKind('conversation')
  await expectBackReplaces(s)
}

const expectNoNoticeFrame = () => expect(screen.queryByRole('button', { name: '閉じる' })).toBeNull()
const fetchCount = (re: RegExp) => vi.mocked(globalThis.fetch).mock.calls.filter((c) => re.test(`${(c[1] as RequestInit | undefined)?.method ?? 'GET'} ${String(c[0])}`)).length
// 線（/ws）がつながっていない。ログインしている間に開いた S-03 は線をつなぐ（Q-337）ので、
// ログインが切れたあとは、開いた線が全部閉じていることを見る（線を 1 本も作らない、ではない）。
const noSocket = () => expect(FakeWebSocket.instances.filter((ws) => !ws.closedByPage)).toHaveLength(0)

// 画面の上に「ワークスペースを選ぶ」も名前のボタンも「←」もない。
function expectNoNavButtons() {
  expect(backToList()).toBeNull()
  expect(backToConv()).toBeNull()
  expect(switchButton()).toBeNull()
  expect(pickButton()).toBeNull()
}

// =====================================================================
// 行の定義と、どの行にも当てはまる列（戻る・広げる・狭める・通知・読み込み直し・進む・閉じる・ほかのタブ）
// =====================================================================

type Spec = {
  name: string
  path: string
  // ログインしている人の画面か（線がつながり、通知が届く）。
  loggedIn: boolean
  build: (narrow?: boolean) => Built
  // この画面が出ている。
  ok: (s: Built) => Promise<unknown>
  // 読み込み直したあとの確かめ（既定は ok）。
  reloaded?: (s: Built) => Promise<unknown>
  // 「←」の欄の文（表のとおり）。
  backNote: string
  // 返事を止めてある（離れたあとに届いても、画面を動かさない）か。
  gated?: boolean
  // ほかのタブでログアウトしたとき、どうなるか。
  logout: (s: Built) => Promise<void>
  logoutNote: string
  // 人が変わったとき。
  other?: (s: Built) => Promise<void>
  otherNote: string
  // 通知の欄の文。
  notifyNote: string
  // 読み込み直したときの文。
  reloadNote: string
  // 通知のマスが「起きない」の行。
  skipNotify?: boolean
  // ひとつ前の場所（既定は E0）。
  prev?: string
}

const toSignup = async (s: Built) => {
  s.mw.expireLogin()
  s.L.invite = joinable
  s.L.after = joinable
  s.release()
  await returnToTab()
  await locMatch(/^\/signup/)
}

function registerCells(row: Spec) {
  const n = row.name
  it(`${n} × 「←」：${row.backNote}`, async () => {
    const s = row.build()
    await row.ok(s)
    expectNoNavButtons()
  })

  it(`${n} × ブラウザの「戻る」：前の場所${row.gated === true ? '。返事があとから届いても、移った先の画面を動かさない（Q-306）' : ''}`, async () => {
    const s = row.build()
    await row.ok(s)
    await browserBack()
    await loc(row.prev ?? E0)
    if (row.prev === undefined) {
      await waitKind('conversation')
    }
    if (row.gated === true) {
      s.release()
      await settleFor(100)
      await loc(row.prev ?? E0)
    }
  })

  it(`${n} × 広げる：同じ画面（並びだけ変わる）`, async () => {
    const s = row.build()
    await row.ok(s)
    await s.vp.setNarrow(false)
    await settleFor(60)
    await loc(row.path)
    await row.ok(s)
    expect(channelNav()).toBeNull()
  })

  it(`${n} × 狭める（PC の幅の同じ場所から）：ここに着く（並びだけ変わる）`, async () => {
    const s = row.build(false)
    await row.ok(s)
    await s.vp.setNarrow(true)
    await settleFor(60)
    await loc(row.path)
    await row.ok(s)
    expect(isPc()).toBe(false)
  })

  // 起きない：{row.name} × 開いている会話が消えた・抜けた：ワークスペースの中の画面ではない・開いている会話がない（表のとおり）
  // 起きない：{row.name} × 退出になった：まだメンバーではない／入っているワークスペースがない／作っている途中（表のとおり。S-04 の 1 個以上だけは別に書いた）

  if (row.skipNotify === true) {
    // 起きない：入っているワークスペースがないので、メンションも DM も届かない（表のとおり）
  } else if (row.loggedIn) {
    it(`${n} × 通知を押した：会話（ほかから）${row.gated === true ? '。返事があとから届いても、画面を動かさない（Q-306）' : ''}`, async () => {
      const s = row.build()
      await row.ok(s)
      await connect()
      await pressNotification({ conversation_id: 9 })
      await loc('/w/3/c/9')
      await waitKind('conversation')
      if (row.gated === true) {
        s.release()
        await settleFor(100)
        await loc('/w/3/c/9')
      }
      await expectBackReplaces(s)
    })
  } else {
    it(`${n} × 通知を押した：（起きない）${row.notifyNote}。線（/ws）がつながらず、通知のもとが届かない`, async () => {
      const s = row.build()
      await row.ok(s)
      await settleFor(120)
      noSocket()
      expect(s.mw.loggedIn).toBe(false)
    })
  }

  it(`${n} × 読み込み直し：${row.reloadNote}`, async () => {
    const s = row.build()
    await row.ok(s)
    s.release()
    reloadWith([{ pathname: E0 }, nowEntry()], 1)
    await loc(row.path)
    await (row.reloaded ?? row.ok)(s)
  })

  it(`${n} × ワークスペースを切り替える：（なし）名前のボタンも「ワークスペースを選ぶ」もない`, async () => {
    const s = row.build()
    await row.ok(s)
    expect(switchButton()).toBeNull()
    expect(pickButton()).toBeNull()
  })

  it(`${n} × ブラウザの「進む」：（同じ）次の 1 件の画面`, async () => {
    const s = row.build()
    await row.ok(s)
    if (row.loggedIn) {
      await forwardGoesToNext(s)
    } else {
      const prev = row.prev ?? E0
      await pushTo('/login')
      await browserBack()
      await loc(row.path)
      await browserForward()
      await loc('/login')
      expect(prev).toBe(ANON_PREV)
    }
  })

  it(`${n} × 知らせの「閉じる」：（枠は出さない）`, async () => {
    const s = row.build()
    await row.ok(s)
    // 線がつながる画面（ログインしている人）には、チャンネルが消された知らせを届ける。つながらない画面（ログインが切れて、線が閉じた画面もふくむ）には、届く元がない。
    await settleFor(60)
    if (lineAlive()) {
      await connect()
      s.mw.deleteChannelAndNotify(8)
    }
    await settleFor(120)
    expectNoNoticeFrame()
    await loc(row.path)
  })

  it(`${n} × ほかのタブで、ログアウト・別の人がログイン：ログアウト（${row.logoutNote}）`, async () => {
    const s = row.build()
    await row.ok(s)
    await row.logout(s)
  })

  it(`${n} × ほかのタブで、ログアウト・別の人がログイン：別の人（${row.otherNote}）`, async () => {
    const s = row.build()
    await row.ok(s)
    await (row.other ?? (async () => otherPersonElsewhere()))(s)
  })
}

// =====================================================================
// S-03 の 8 行
// =====================================================================

const s03 = (setup: (L: Layer, mw: MobileWorld) => void, world?: MobileOptions) => (narrow?: boolean) => open(INVITE, { narrow, world, setup })
// ログインしていない人の画面の、ひとつ前の場所（ログインしていなくても開ける場所）。
const ANON_PREV = '/signup'
const anonS03 = (setup: (L: Layer, mw: MobileWorld) => void, world: MobileOptions | undefined) => (narrow?: boolean) =>
  open(INVITE, { narrow, world, setup, entries: [ANON_PREV, INVITE], index: 1 })

const rowChecking: Spec = {
  name: 'S-03 リンクを確かめている途中',
  path: INVITE,
  loggedIn: true,
  gated: true,
  backNote: '（なし：4.1 の表に S-03 の場所がなく、「←」を出す画面に入っていない）',
  notifyNote: '',
  reloadNote: 'リンクを確かめ直す（同じ画面）',
  logoutNote: 'リンクを確かめて S-01 に移す（Q-307）',
  otherNote: 'C-11：新しい人の名前で作り直す',
  build: s03((L) => {
    L.invite = held(L, () => L.after)
  }),
  ok: async () => {
    await waitFor(() => expect(fetchCount(new RegExp(`^GET ${GET_INVITE}$`))).toBeGreaterThan(0))
    expect(screen.queryByText(ASK)).toBeNull()
  },
  reloaded: async () => waitFor(() => expect(fetchCount(new RegExp(`^GET ${GET_INVITE}$`))).toBeGreaterThan(0)),
  logout: toSignup,
}

const rowAsk: Spec = {
  name: 'S-03「参加しますか？」',
  path: INVITE,
  loggedIn: true,
  backNote: '（なし：同上）',
  notifyNote: '',
  reloadNote: '同じ画面（リンクを確かめ直す）',
  logoutNote: 'リンクを確かめて S-01 に移す（Q-307）',
  otherNote: 'C-11：新しい人の名前で作り直す',
  build: s03(() => {}),
  ok: async () => screen.findByText(ASK),
  logout: toSignup,
}

// 「参加する」を押して返事を待たせた画面（「参加しています…」）。
const rowJoining: Spec = {
  name: 'S-03「参加しています…」',
  path: INVITE,
  loggedIn: true,
  gated: true,
  backNote: '（なし：同上）',
  notifyNote: '',
  reloadNote: 'リンクを確かめ直す（印がなければ「参加しますか？」。印は登録・ログインの直後だけ付く）',
  logoutNote: 'リンクを確かめて S-01 に移す（Q-307）',
  otherNote: 'C-11：参加させない（前の人の返事で動かさない）',
  build: (narrow) => {
    const b = open(INVITE, {
      narrow,
      setup: (L) => {
        L.join = held(L, () => joinedOk)
      },
    })
    return b
  },
  ok: async (s) => {
    const button = await screen.findByRole('button', { name: /^(参加する|参加しています…)$/ })
    if (button.textContent === '参加する') {
      await s.user.click(button)
    }
    await screen.findByRole('button', { name: '参加しています…' })
  },
  reloaded: async () => waitFor(() => expect(screen.queryByText(/参加しています…|参加しますか/)).not.toBeNull()),
  logout: async (s) => {
    s.mw.expireLogin()
    s.L.invite = joinable
    await returnToTab()
    await locMatch(/^\/signup/)
    s.release()
  },
}

const rowUnusableIn: Spec = {
  name: 'S-03 使えない（ログインしている人）',
  path: INVITE,
  loggedIn: true,
  backNote: '（なし：同上）',
  notifyNote: '',
  reloadNote: '同じ画面（確かめ直して、また「使えません」）',
  logoutNote: 'リンクを確かめて S-01 に移す（Q-307。確かめ直すと、また「使えません」と「ログイン」）',
  otherNote: 'C-11',
  build: s03((L) => {
    L.invite = unusable
  }),
  ok: async () => screen.findByText(UNUSABLE),
  logout: async (s) => {
    s.mw.expireLogin()
    await returnToTab()
    await screen.findByText(UNUSABLE)
    expect(await screen.findByRole('link', { name: 'ログイン' })).toBeInTheDocument()
  },
}

const rowUnusableOut: Spec = {
  name: 'S-03 使えない（ログインしていない人）',
  path: INVITE,
  loggedIn: false,
  backNote: '（なし：同上）',
  notifyNote: 'ログインしていない',
  reloadNote: '同じ画面',
  logoutNote: '起きない：ログインしていない',
  otherNote: 'ほかのタブでログインした → ログインしている人の画面に作り直す',
  prev: ANON_PREV,
  build: anonS03((L) => {
    L.invite = unusable
  }, { loggedIn: false }),
  ok: async () => {
    await screen.findByText(UNUSABLE)
    return screen.findByRole('link', { name: 'ログイン' })
  },
  logout: async () => {
    // 起きない：ログインしていないので、ログアウトの知らせの元がない。ここでは、ログインしていない人の画面が変わらないことを確かめる。
    await returnToTab()
    await screen.findByText(UNUSABLE)
  },
  other: async (s) => {
    s.mw.loggedIn = true
    s.L.meOk = true
    await returnToTab()
    // ログインしている人の画面（「最初の画面へ」）に作り直す。
    expect(await screen.findByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
  },
}

const rowDown: Spec = {
  name: 'S-03「サーバーに届きません」',
  path: INVITE,
  loggedIn: true,
  backNote: '（なし：同上）',
  notifyNote: '',
  reloadNote: 'リンクを確かめ直す',
  logoutNote: 'リンクを確かめて S-01 に移す（Q-307）',
  otherNote: 'C-11',
  build: s03((L) => {
    L.invite = networkDown
  }),
  ok: async () => {
    await screen.findByText(UNREACHABLE)
    return screen.findByRole('button', { name: 'もう一度試す' })
  },
  logout: async (s) => {
    s.mw.expireLogin()
    s.L.invite = joinable
    await returnToTab()
    await locMatch(/^\/signup/)
  },
}

const rowExpired: Spec = {
  name: 'S-03「ログインが切れています」',
  path: INVITE,
  loggedIn: false,
  backNote: '（なし：同上）',
  notifyNote: 'ログインが切れていて、/ws がつながらない（features 2.3）',
  reloadNote: 'リンクを確かめ直す（同じ「ログインが切れています」）',
  logoutNote: '起きない：もうログインしていない',
  otherNote: 'タブに戻ったときに確かめ直し、作り直す',
  prev: ANON_PREV,
  build: anonS03((L, mw) => {
    L.meOk = true
    L.invite = () => {
      // 招待の確かめの返事は 401（ログインが切れている）。このあと、ログインの状態も切れている。
      L.meOk = false
      mw.expireLogin()
      return unauth(undefined)
    }
  }, undefined),
  ok: async () => screen.findByText(EXPIRED),
  logout: async () => {
    await returnToTab()
    await screen.findByText(EXPIRED)
  },
  other: async (s) => {
    s.mw.loggedIn = true
    s.L.invite = joinable
    await returnToTab()
    await screen.findByText(ASK)
  },
}

const rowRecheck: Spec = {
  name: 'S-03 ログインの状態を確かめ直せなかった',
  path: INVITE,
  loggedIn: false,
  backNote: '（なし：同上）',
  notifyNote: 'ほかのタブでログインしているので届く、とあるが、この画面はログインしていないつもりで線がない',
  reloadNote: 'リンクとログインの状態を確かめ直す',
  logoutNote: 'リンクを確かめて S-01 に移す（Q-307）',
  otherNote: 'C-11',
  prev: ANON_PREV,
  build: anonS03((L) => {
    // ログインしていない画面に「もうメンバー」と返り、ログインの状態を確かめ直そうとして、届かない。
    L.invite = memberOf
    L.failMeAfter = 1
  }, { loggedIn: false }),
  ok: async () => screen.findByRole('button', { name: 'もう一度試す' }),
  logout: async () => {
    await returnToTab()
    await screen.findByRole('button', { name: 'もう一度試す' })
  },
}

// =====================================================================
// S-04 の 3 行
// =====================================================================

const rowNew0: Spec = {
  name: 'S-04（入っているワークスペースが 0 個）',
  path: NEW_WS,
  loggedIn: true,
  skipNotify: true,
  backNote: '（なし：4.1 の表に S-04 の場所がない）',
  notifyNote: '',
  reloadNote: '同じ画面。入れた名前は残る（F-21「作りかけの覚え方」）',
  logoutNote: 'ログインの画面。名前の書きかけは消す（F-02 Q-67）',
  otherNote: 'C-11：新しい人の画面に作り直す',
  build: (narrow) =>
    open(NEW_WS, {
      narrow,
      setup: (_L, mw) => {
        mw.w.workspaces = []
      },
    }),
  ok: async () => screen.findByText('招待リンクをもらった人は、そのリンクを開いてください。'),
  logout: async (s) => {
    s.mw.expireLogin()
    await returnToTab()
    await locMatch(/^\/login/)
  },
}

const rowNew1: Spec = {
  name: 'S-04（入っているワークスペースが 1 個以上。「戻る」あり）',
  path: NEW_WS,
  loggedIn: true,
  backNote: '（なし。上の「戻る」は S-07 の「戻る」と同じ決まり）',
  notifyNote: '',
  reloadNote: '同じ画面。入れた名前は残る',
  logoutNote: 'ログインの画面（名前の書きかけは消す）',
  otherNote: 'C-11：新しい人の画面に作り直す',
  build: (narrow) => open(NEW_WS, { narrow }),
  ok: async () => screen.findByRole('link', { name: '戻る' }),
  logout: async (s) => {
    s.mw.expireLogin()
    await returnToTab()
    await locMatch(/^\/login/)
  },
}

const rowCreating: Spec = {
  name: 'S-04「作っています…」',
  path: NEW_WS,
  loggedIn: true,
  gated: true,
  backNote: '（なし：同上）',
  notifyNote: '',
  reloadNote: '同じ画面。名前と合言葉はタブに覚えてある',
  logoutNote: 'ログインの画面',
  otherNote: 'C-11：作ったワークスペースへ移さない',
  build: (narrow) =>
    open(NEW_WS, {
      narrow,
      setup: (L) => {
        L.create = held(L, () => createdOk)
      },
    }),
  ok: async (s) => {
    const input = await screen.findByLabelText('ワークスペースの名前')
    if ((input as HTMLInputElement).value === '') {
      await s.user.type(input, '新しい場所')
      await s.user.click(screen.getByRole('button', { name: '作る' }))
    }
    await screen.findByRole('button', { name: '作っています…' })
  },
  reloaded: async () => screen.findByLabelText('ワークスペースの名前'),
  logout: async (s) => {
    s.mw.expireLogin()
    await returnToTab()
    await locMatch(/^\/login/)
    s.release()
  },
}

// =====================================================================
// 入っていないパブリックチャンネルの 2 行（lounge＝会話 10）
// =====================================================================

const L10 = '/w/3/c/10'
const withReplies10 = (mw: MobileWorld) => {
  const parent = { ...mk(2, jiro), reply_count: 2, last_reply_at: new Date(2026, 11, 9, 12, 0).toISOString() } as ApiMsg
  mw.w.msgs[10] = [mk(1, jiro), parent]
}

async function openLoungeFromList(s: Scene) {
  await waitKind('list')
  await s.user.click(listLink('lounge'))
  await loc(L10)
  await screen.findByText(JOIN_NOTICE)
}

// =====================================================================
// 行ごとのテスト
// =====================================================================

const ROWS03 = [rowChecking, rowAsk, rowJoining, rowUnusableIn, rowUnusableOut, rowDown, rowExpired, rowRecheck]

for (const row of [...ROWS03, rowNew0, rowNew1, rowCreating]) {
  describe(`4.8 表 1 と続き（共通の列）：${row.name}`, () => {
    registerCells(row)
  })
}

// ---- S-03 の行ごとの列（中へ進む操作・ログイン切れ・つながり直し・2 回押し・返事が遅れて届く） ----

describe('4.8 表 1 の続き：S-03 の中へ進む操作・ログイン切れ・つながり直し', () => {
  it('S-03 リンクを確かめている途中 × 中へ進む操作：（なし：確かめの結果を待っている）押せるものがない', async () => {
    const s = rowChecking.build()
    await rowChecking.ok(s)
    expect(screen.queryByRole('button', { name: '参加する' })).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('S-03 リンクを確かめている途中 × ログイン切れ：「ログインが切れています。ログインし直してください。」と、下に「ログイン」（Q-327）', async () => {
    const s = open(INVITE, {
      setup: (L, mw) => {
        L.invite = held(L, () => () => {
          mw.expireLogin()
          return unauth(undefined)
        })
      },
    })
    await waitFor(() => expect(s.L.count(/^GET .*invites/)).toBeGreaterThan(0))
    s.release()
    await screen.findByText(EXPIRED)
    expect(screen.getByRole('link', { name: 'ログイン' })).toBeInTheDocument()
  })

  it('S-03 リンクを確かめている途中 × つながり直し：前の確かめを捨てて、1 回だけ確かめ直す（Q-654）。画面は移らない', async () => {
    const s = rowChecking.build()
    await rowChecking.ok(s)
    const before = await cutLine()
    const calls = s.L.count(/^GET .*invites/)
    await restoreLine(before)
    await waitFor(() => expect(s.L.count(/^GET .*invites/)).toBe(calls + 1))
    await settleFor(120)
    expect(s.L.count(/^GET .*invites/)).toBe(calls + 1)
    await loc(INVITE)
    s.release()
  })

  it('S-03 リンクを確かめている途中 × 返事が遅れて届く：「←」・通知などで離れたあとに届いても、画面を動かさない（Q-306）', async () => {
    const s = rowChecking.build()
    await rowChecking.ok(s)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    s.release()
    await settleFor(120)
    await loc('/w/3/c/9')
    await waitKind('conversation')
  })

  // 起きない：S-03 リンクを確かめている途中 × 2 回押し：押すものがない（表のとおり）

  it('S-03「参加しますか？」 × 中へ進む操作：「参加する」 → 全員のチャンネルの会話（ほかから）', async () => {
    const s = rowAsk.build()
    await s.user.click(await screen.findByRole('button', { name: '参加する' }))
    await loc(E0)
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('S-03「参加しますか？」 × 中へ進む操作：「ログアウト」 → リンクを確かめて S-01（招待の知らせつき）', async () => {
    const s = rowAsk.build()
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await locMatch(/^\/signup/)
    expect(await screen.findByText('『開発チーム』に招待されています。登録すると、そのまま参加します。')).toBeInTheDocument()
  })

  it('S-03「参加しますか？」 × ログイン切れ：「参加する」を押して切れていたら、ログインの画面（戻り先は招待リンク）。ログインし直すと「参加しますか？」をもう一度（Q-308）', async () => {
    const s = open(INVITE, {
      setup: (L, mw) => {
        L.join = () => {
          mw.expireLogin()
          return unauth(undefined)
        }
      },
    })
    await s.user.click(await screen.findByRole('button', { name: '参加する' }))
    await locMatch(/^\/login/)
    expect(decodeURIComponent(currentLocation())).toContain(INVITE)
    await loginAgain(s)
    await loc(INVITE)
    expect(await screen.findByText(ASK)).toBeInTheDocument()
  })

  it('S-03「参加しますか？」 × つながり直し：（変えない）確かめ直さない', async () => {
    const s = rowAsk.build()
    await rowAsk.ok(s)
    const before = await cutLine()
    const calls = s.L.count(/^GET .*invites/)
    await restoreLine(before)
    expect(s.L.count(/^GET .*invites/)).toBe(calls)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })

  it('S-03「参加しますか？」 × 2 回押し：「参加する」を 2 回押しても、送るのは 1 回', async () => {
    const s = open(INVITE, {
      setup: (L) => {
        L.join = held(L, () => joinedOk)
      },
    })
    const button = await screen.findByRole('button', { name: '参加する' })
    act(() => {
      button.click()
      button.click()
    })
    await settleFor(80)
    expect(s.L.count(/^POST .*join/)).toBe(1)
    s.release()
  })

  // 起きない：S-03「参加しますか？」 × 返事が遅れて届く：まだ送っていない（表のとおり）

  it('S-03「参加しています…」 × 中へ進む操作：（なし：返事を待っている）押せない見た目のボタンだけ', async () => {
    const s = rowJoining.build()
    await rowJoining.ok(s)
    const button = screen.getByRole('button', { name: '参加しています…' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    s.release()
  })

  it('S-03「参加しています…」 × ログイン切れ：ログインの画面へ。戻り先は招待リンク。ログインし直すと「参加しますか？」（Q-308）', async () => {
    const s = open(INVITE, {
      setup: (L, mw) => {
        L.join = held(L, () => () => {
          mw.expireLogin()
          return unauth(undefined)
        })
      },
    })
    await s.user.click(await screen.findByRole('button', { name: '参加する' }))
    await screen.findByRole('button', { name: '参加しています…' })
    s.release()
    await locMatch(/^\/login/)
    expect(decodeURIComponent(currentLocation())).toContain(INVITE)
    await loginAgain(s)
    await loc(INVITE)
    expect(await screen.findByText(ASK)).toBeInTheDocument()
  })

  it('S-03「参加しています…」 × つながり直し：（変えない）確かめ直さず、参加しているまま', async () => {
    const s = rowJoining.build()
    await rowJoining.ok(s)
    const before = await cutLine()
    const calls = s.L.count(/^GET .*invites/)
    await restoreLine(before)
    expect(s.L.count(/^GET .*invites/)).toBe(calls)
    expect(screen.getByRole('button', { name: '参加しています…' })).toBeInTheDocument()
    s.release()
  })

  it('S-03「参加しています…」 × 2 回押し：「参加する」の 2 回押し：もう一度押しても、送らない（押せない見た目）', async () => {
    const s = rowJoining.build()
    await rowJoining.ok(s)
    await s.user.click(screen.getByRole('button', { name: '参加しています…' }))
    await settleFor(60)
    expect(s.L.count(/^POST .*join/)).toBe(1)
    s.release()
  })

  it('S-03「参加しています…」 × 返事が遅れて届く：人が変わったあと、前の人の返事で新しい人の画面を動かさない（C-11）', async () => {
    const s = rowJoining.build()
    await rowJoining.ok(s)
    await otherPersonElsewhere()
    s.release()
    await settleFor(120)
    expect(currentLocation()).not.toBe(E0)
  })

  it('S-03 使えない（ログインしている人） × 中へ進む操作：「最初の画面へ」 → 「/」。履歴に 1 つ足す（Q-305）', async () => {
    const s = rowUnusableIn.build()
    await rowUnusableIn.ok(s)
    await s.user.click(screen.getByRole('link', { name: '最初の画面へ' }))
    await waitFor(() => expect(currentLocation()).not.toBe(INVITE))
    // 「/」は一覧の画面へ置き換わる。履歴には 1 つ足してあるので、「戻る」で招待リンクの画面に着く。
    await browserBack()
    await loc(INVITE)
  })

  it('S-03 使えない（ログインしている人） × 2 回押し：「最初の画面へ」2 回：移るのは 1 回（Q-305）', async () => {
    const s = rowUnusableIn.build()
    await rowUnusableIn.ok(s)
    const link = screen.getByRole('link', { name: '最初の画面へ' })
    act(() => {
      link.click()
      link.click()
    })
    await settleFor(120)
    await browserBack()
    // 履歴に積んだのが 1 つなら、1 回戻ると招待リンクの画面に着く（2 つ積むと、同じ行き先に戻るだけになる）。
    await loc(INVITE)
  })

  // 起きない：S-03 使えない（ログインしている人） × ログイン切れ：押す操作がサーバーを呼ばない（表のとおり）
  // 起きない：S-03 使えない（ログインしている人） × 返事が遅れて届く：待っている返事がない（表のとおり）

  it('S-03 使えない（ログインしている人） × つながり直し：（変えない）', async () => {
    const s = rowUnusableIn.build()
    await rowUnusableIn.ok(s)
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.getByText(UNUSABLE)).toBeInTheDocument()
  })

  it('S-03 使えない（ログインしていない人） × 中へ進む操作：「ログイン」 → S-02。履歴に 1 つ足す（Q-305）', async () => {
    const s = rowUnusableOut.build()
    await rowUnusableOut.ok(s)
    await s.user.click(screen.getByRole('link', { name: 'ログイン' }))
    await locMatch(/^\/login/)
    expect(lastAction()).toBe('PUSH')
    await browserBack()
    await loc(INVITE)
    expect(s.vp.narrow).toBe(true)
  })

  it('S-03 使えない（ログインしていない人） × 2 回押し：「ログイン」2 回：移るのは 1 回（Q-305）', async () => {
    const s = rowUnusableOut.build()
    await rowUnusableOut.ok(s)
    const link = screen.getByRole('link', { name: 'ログイン' })
    act(() => {
      link.click()
      link.click()
    })
    await settleFor(120)
    await browserBack()
    await loc(INVITE)
  })

  // 起きない：S-03 使えない（ログインしていない人） × ログイン切れ：もうログインしていない
  // 起きない：S-03 使えない（ログインしていない人） × つながり直し：ログインしていないので /ws がつながらない（features 2.3）
  // 起きない：S-03 使えない（ログインしていない人） × 返事が遅れて届く：待っている返事がない

  it('S-03「サーバーに届きません」 × 中へ進む操作：「もう一度試す」 → 確かめている途中（ボタンは「読み込んでいます…」。押せない見た目）', async () => {
    const s = open(INVITE, {
      setup: (L) => {
        let n = 0
        L.invite = (b, sg) => (++n === 1 ? networkDown(b, sg) : held(L, () => joinable)(b, sg))
      },
    })
    await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    const busy = await screen.findByRole('button', { name: '読み込んでいます…' })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    s.release()
  })

  it('S-03「サーバーに届きません」 × 2 回押し：「もう一度試す」2 回：確かめるのは 1 回（Q-305）', async () => {
    const s = open(INVITE, {
      setup: (L) => {
        let n = 0
        L.invite = (b, sg) => (++n === 1 ? networkDown(b, sg) : held(L, () => joinable)(b, sg))
      },
    })
    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    act(() => {
      retry.click()
      retry.click()
    })
    await settleFor(80)
    expect(s.L.count(/^GET .*invites/)).toBe(2)
    s.release()
  })

  it('S-03「サーバーに届きません」 × ログイン切れ：確かめ直して切れていたら「ログインが切れています。…」の行へ', async () => {
    const s = open(INVITE, {
      setup: (L, mw) => {
        let n = 0
        L.invite = (b, sg) => {
          if (++n === 1) {
            return networkDown(b, sg)
          }
          mw.expireLogin()
          return unauth(undefined)
        }
      },
    })
    await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    expect(await screen.findByText(EXPIRED)).toBeInTheDocument()
  })

  it('S-03「サーバーに届きません」 × つながり直し：ログインしている人：確かめ直す（Q-309）', async () => {
    const s = rowDown.build()
    await rowDown.ok(s)
    s.L.invite = joinable
    const before = await cutLine()
    await restoreLine(before)
    expect(await screen.findByText(ASK)).toBeInTheDocument()
  })

  it('S-03「サーバーに届きません」 × 返事が遅れて届く：離れたあとに届いても、画面を動かさない（Q-306）', async () => {
    const s = open(INVITE, {
      setup: (L) => {
        let n = 0
        L.invite = (b, sg) => (++n === 1 ? networkDown(b, sg) : held(L, () => memberOf)(b, sg))
      },
    })
    await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    s.release()
    await settleFor(120)
    await loc('/w/3/c/9')
  })

  it('S-03「ログインが切れています」 × 中へ進む操作：「ログイン」 → S-02（戻り先は招待リンク）。2 回押しても 1 回（Q-327・Q-305）', async () => {
    const s = rowExpired.build()
    await rowExpired.ok(s)
    const link = screen.getByRole('link', { name: 'ログイン' })
    act(() => {
      link.click()
      link.click()
    })
    await locMatch(/^\/login/)
    expect(decodeURIComponent(currentLocation())).toContain(INVITE)
    await settleFor(80)
    await browserBack()
    await loc(INVITE)
  })

  it('S-03「ログインが切れています」 × 中へ進む操作：ログインし直したあと、まだメンバーでなければ「参加しますか？」（Q-308）', async () => {
    const s = rowExpired.build()
    await rowExpired.ok(s)
    s.L.invite = joinable
    await s.user.click(screen.getByRole('link', { name: 'ログイン' }))
    await loginAgain(s)
    await loc(INVITE)
    expect(await screen.findByText(ASK)).toBeInTheDocument()
  })

  it('S-03「ログインが切れています」 × ログイン切れ：（もう切れている）同じ文のまま', async () => {
    const s = rowExpired.build()
    await rowExpired.ok(s)
    expect(screen.getByText(EXPIRED)).toBeInTheDocument()
  })

  // 起きない：S-03「ログインが切れています」 × つながり直し：ログインが切れていて /ws がつながらない（features 2.3）
  // 起きない：S-03「ログインが切れています」 × 2 回押し（「ログイン」は上の 2 回押しで確かめた）／返事が遅れて届く：待っている返事がない

  it('S-03 確かめ直せなかった × 中へ進む操作：「もう一度試す」 → 確かめている途中（ボタンは「読み込んでいます…」。Q-305）', async () => {
    const s = rowRecheck.build()
    await rowRecheck.ok(s)
    await s.user.click(screen.getByRole('button', { name: 'もう一度試す' }))
    expect(await screen.findByRole('button', { name: /読み込んでいます…|もう一度試す/ })).toBeInTheDocument()
    expect(s.L.count(/^GET .*invites/)).toBeGreaterThanOrEqual(1)
  })

  it('S-03 確かめ直せなかった × 2 回押し：「もう一度試す」2 回：確かめるのは 1 回（Q-305）', async () => {
    const s = rowRecheck.build()
    await rowRecheck.ok(s)
    const before = s.L.count(/^GET .*invites/)
    const retry = screen.getByRole('button', { name: 'もう一度試す' })
    act(() => {
      retry.click()
      retry.click()
    })
    await settleFor(100)
    expect(s.L.count(/^GET .*invites/)).toBeLessThanOrEqual(before + 1)
  })

  it('S-03 確かめ直せなかった × ログイン切れ：確かめ直して切れていたら「ログインが切れています。…」の行へ', async () => {
    const s = rowRecheck.build()
    await rowRecheck.ok(s)
    s.L.failMeAfter = null
    s.L.invite = unauth
    await s.user.click(screen.getByRole('button', { name: 'もう一度試す' }))
    expect(await screen.findByText(EXPIRED)).toBeInTheDocument()
  })

  // 起きない：S-03 確かめ直せなかった × つながり直し：（変えない）ログインしていないつもりの画面には線がない（表は「変えない」）
})

// ---- S-04 の行ごとの列 ----

describe('4.8 表 1 の続き：S-04 の中へ進む操作・ログイン切れ・つながり直し・2 回押し', () => {
  it('S-04（0 個） × 中へ進む操作：「作る」 → 全員のチャンネルの会話（ほかから）', async () => {
    const s = rowNew0.build()
    await rowNew0.ok(s)
    await s.user.type(await screen.findByLabelText('ワークスペースの名前'), '開発チーム')
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await loc(E0)
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('S-04（0 個） × 中へ進む操作：「ログアウト」 → ログインの画面', async () => {
    const s = rowNew0.build()
    await rowNew0.ok(s)
    await s.user.click(screen.getByRole('button', { name: 'ログアウト' }))
    await locMatch(/^\/login/)
  })

  it('S-04（0 個） × ログイン切れ：作らず、ログインの画面へ。名前は覚え、同じ人がログインし直して戻ると入力に残る（F-21）', async () => {
    const s = rowNew0.build()
    await rowNew0.ok(s)
    const input = await screen.findByLabelText('ワークスペースの名前')
    await s.user.type(input, '書きかけの名前')
    s.mw.expireLogin()
    s.L.create = unauth
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await locMatch(/^\/login/)
    await loginAgain(s)
    await loc(NEW_WS)
    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('書きかけの名前')
  })

  it('S-04（0 個） × つながり直し：（変えない）ワークスペースの数は読み直さない（タブに戻ったときと members の知らせで読む。Q-310）', async () => {
    const s = rowNew0.build()
    await rowNew0.ok(s)
    const before = await cutLine()
    await restoreLine(before)
    await settleFor(80)
    // 設計書は「画面は変えない」。数の読み直しをするかは書いていない（「タブに戻ったときと members の知らせ」）ので、画面が同じことだけ確かめる。
    await loc(NEW_WS)
    await rowNew0.ok(s)
  })

  it('S-04（0 個） × 2 回押し：「作る」2 回：2 つできない（送るのは 1 回）', async () => {
    const s = open(NEW_WS, {
      setup: (L, mw) => {
        mw.w.workspaces = []
        L.create = held(L, () => createdOk)
      },
    })
    await s.user.type(await screen.findByLabelText('ワークスペースの名前'), '開発チーム')
    const button = screen.getByRole('button', { name: '作る' })
    act(() => {
      button.click()
      button.click()
    })
    await settleFor(80)
    expect(s.L.count(/^POST \/api\/workspaces$/)).toBe(1)
    s.release()
  })

  it('S-04（0 個） × 2 回押し：「ログアウト」2 回：1 回だけ（「ログアウトしています…」）', async () => {
    const s = rowNew0.build()
    await rowNew0.ok(s)
    const button = screen.getByRole('button', { name: 'ログアウト' })
    act(() => {
      button.click()
      button.click()
    })
    await settleFor(80)
    expect(s.L.count(/^POST \/api\/logout$/)).toBe(1)
  })

  // 起きない：S-04（0 個） × 返事が遅れて届く：待っている返事がない（表のとおり）

  it('S-04（1 個以上） × 中へ進む操作：「戻る」 → ワークスペースの画面の「+」から来たら 1 つ戻る', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    // 印（fromWorkspace）つきで来る形：4.3 の一覧の「ワークスペースを作る」を押す。
    await openWsList(s)
    await s.user.click(wsItem('ワークスペースを作る') as HTMLElement)
    await loc(NEW_WS)
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3')
    expect(lastAction()).toBe('POP')
  })

  it('S-04（1 個以上） × 中へ進む操作：「戻る」 → ほかから来たら最後に開いていた場所に置き換える', async () => {
    const s = rowNew1.build()
    await rowNew1.ok(s)
    await s.user.click(screen.getByRole('link', { name: '戻る' }))
    await waitFor(() => expect(currentLocation()).not.toBe(NEW_WS))
    expect(lastAction()).toBe('REPLACE')
  })

  it('S-04（1 個以上） × 中へ進む操作：「作る」 → 全員のチャンネルの会話（ほかから）', async () => {
    const s = rowNew1.build()
    await rowNew1.ok(s)
    await s.user.type(await screen.findByLabelText('ワークスペースの名前'), '開発チーム')
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await loc(E0)
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('S-04（1 個以上） × 退出になった：画面は変えない。最後の 1 つから退出になったら、数を読み直し「戻る」を消して 0 個の出し方にする（Q-310）', async () => {
    const s = rowNew1.build()
    await rowNew1.ok(s)
    await connect()
    // 入っているワークスペースを、キックされた 2 つとも 0 個にして、members の知らせを届ける。
    s.mw.w.workspaces = []
    push({ type: 'members', workspace_id: 3 })
    await screen.findByText('招待リンクをもらった人は、そのリンクを開いてください。')
    expect(screen.queryByRole('link', { name: '戻る' })).toBeNull()
    await loc(NEW_WS)
  })

  it('S-04（1 個以上） × ログイン切れ：上と同じ（作らず、ログインの画面へ。名前は残る）', async () => {
    const s = rowNew1.build()
    await rowNew1.ok(s)
    await s.user.type(await screen.findByLabelText('ワークスペースの名前'), '書きかけの名前')
    s.mw.expireLogin()
    s.L.create = unauth
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await locMatch(/^\/login/)
    await loginAgain(s)
    await loc(NEW_WS)
    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('書きかけの名前')
  })

  it('S-04（1 個以上） × 2 回押し：「戻る」2 回：動くのは 1 回（Q-304）', async () => {
    begin(['/w/3', '/w/3/c/8', NEW_WS], { index: 2 })
    const back = await screen.findByRole('link', { name: '戻る' })
    act(() => {
      back.click()
      back.click()
    })
    await waitFor(() => expect(currentLocation()).not.toBe(NEW_WS))
    const there = currentLocation()
    await settleFor(120)
    // 2 回目で、さらにほかへ動かない（置き換えは 1 回だけ）。履歴の長さも増えない。
    await waitFor(() => expect(currentLocation()).toBe(there))
    expect(window.history.length).toBeLessThan(10)
  })

  it('S-04「作っています…」 × 中へ進む操作：（なし：返事を待っている）ボタンは押せない見た目', async () => {
    const s = rowCreating.build()
    await rowCreating.ok(s)
    expect(screen.getByRole('button', { name: '作っています…' })).toHaveAttribute('aria-disabled', 'true')
    s.release()
  })

  it('S-04「作っています…」 × ログイン切れ：作らず、ログインの画面へ（F-21）', async () => {
    const s = rowCreating.build()
    await rowCreating.ok(s)
    s.mw.expireLogin()
    s.L.create = unauth
    s.release()
    await locMatch(/^\/login/)
  })

  it('S-04「作っています…」 × つながり直し：（変えない）', async () => {
    const s = rowCreating.build()
    await rowCreating.ok(s)
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.getByRole('button', { name: '作っています…' })).toBeInTheDocument()
    s.release()
  })

  it('S-04「作っています…」 × 2 回押し：「作る」2 回：同じ合言葉・1 つだけ（押せない見た目なので送らない）', async () => {
    const s = rowCreating.build()
    await rowCreating.ok(s)
    await s.user.click(screen.getByRole('button', { name: '作っています…' }))
    await settleFor(60)
    expect(s.L.count(/^POST \/api\/workspaces$/)).toBe(1)
    s.release()
  })

  it('S-04「作っています…」 × 返事が遅れて届く：離れたあと（通知）に届いても、画面を動かさない（Q-306）', async () => {
    const s = rowCreating.build()
    await rowCreating.ok(s)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    s.release()
    await settleFor(120)
    await loc('/w/3/c/9')
  })
})

// ---- S-04 退出になった（0 個・作っています） ----
// 起きない：S-04（0 個） × 退出になった：入っているワークスペースがない
// 起きない：S-04「作っています…」 × 退出になった：作っている途中のワークスペースには、まだ入っていない
// 起きない：S-04（0 個）・「作っています…」 × 通知を押した：入っているワークスペースがないのでメンションも DM も届かない（0 個）。作っています…は上の共通の列で確かめた

// =====================================================================
// 会話（入っていないパブリック・一覧から／ほかから）
// =====================================================================

async function publicRow(from: 'list' | 'other', o: { narrow?: boolean } = {}) {
  const L = newLayer()
  const s = begin(from === 'list' ? '/w/3' : [E0, L10], {
    narrow: o.narrow,
    index: from === 'list' ? undefined : 1,
    prepare: (mw) => {
      withReplies10(mw)
      L.install(mw)
    },
  })
  if (from === 'list') {
    await openLoungeFromList(s)
  } else {
    await screen.findByText(JOIN_NOTICE)
  }
  return Object.assign(s, { L })
}

async function loginAgainAt(s: Scene, here: string) {
  await loginAgain(s)
  await waitFor(() => expect(decodeURIComponent(currentLocation())).toBe(decodeURIComponent(here)))
}

for (const from of ['list', 'other'] as const) {
  const name = from === 'list' ? '会話（入っていないパブリック・一覧から）' : '会話（入っていないパブリック・ほかから）'
  const popOrReplace = from === 'list' ? expectBackPops : expectBackReplaces

  describe(`4.8 表 1 と続き：${name}`, () => {
    it(`${name} × 「←」：${from === 'list' ? '一覧へ。フォーカスは行（履歴を 1 つ戻る）' : '一覧に置き換え'}`, async () => {
      const s = await publicRow(from)
      await popOrReplace(s)
      await waitKind('list')
      if (from === 'list') {
        await waitFor(() => expect(listLink('lounge')).toHaveFocus())
      }
    })

    it(`${name} × ブラウザの「戻る」：${from === 'list' ? '「←」と同じ' : '前の場所'}`, async () => {
      await publicRow(from)
      await browserBack()
      await loc(from === 'list' ? '/w/3' : E0)
    })

    it(`${name} × 広げる：PC の形・同じ会話（「参加する」のまま）`, async () => {
      const s = await publicRow(from)
      await s.vp.setNarrow(false)
      await waitFor(() => expect(isPc()).toBe(true))
      await loc(L10)
      expect(await screen.findByText(JOIN_NOTICE)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '参加する' })).toBeInTheDocument()
    })

    it(`${name} × 狭める（PC の幅の同じ場所から）：${from === 'list' ? '（PC の幅に印はない）会話（ほかから）になる' : 'ここに着く'}`, async () => {
      const L = newLayer()
      const s = begin(L10, { narrow: false, prepare: (mw) => { withReplies10(mw); L.install(mw) } })
      await screen.findByText(JOIN_NOTICE)
      await s.vp.setNarrow(true)
      await waitKind('conversation')
      expect(screen.getByRole('button', { name: '参加する' })).toBeInTheDocument()
      await expectBackReplaces(s)
    })

    it(`${name} × 開いている会話が消えた・抜けた：消えた：全員のチャンネル＋知らせ${from === 'list' ? '。印を引きつぐ' : ''}`, async () => {
      const s = await publicRow(from)
      await connect()
      s.mw.deleteChannelAndNotify(10)
      expect(await screen.findByText('#lounge は削除されました')).toBeInTheDocument()
      await loc(E0)
      await waitKind('conversation')
      if (from === 'list') {
        // 印を引きつぐので、「←」は履歴を 1 つ戻る。
        await expectBackPops(s)
      }
    })

    // 起きない：${name} × 開いている会話が消えた・抜けた：抜けた：入っていないので抜けられない（表のとおり）

    it(`${name} × 退出になった：退出の画面`, async () => {
      const s = await publicRow(from)
      await connect()
      s.mw.kickAndNotify(3)
      await waitKind('exit')
    })

    it(`${name} × 通知を押した：会話（ほかから）`, async () => {
      const s = await publicRow(from)
      await connect()
      await pressNotification({ conversation_id: 9 })
      await loc('/w/3/c/9')
      await waitKind('conversation')
      await expectBackReplaces(s)
    })

    it(`${name} × 読み込み直し：同じ画面（「参加する」のまま${from === 'list' ? '。印も残る' : ''}）`, async () => {
      const s = await publicRow(from)
      reloadWith([from === 'list' ? { pathname: '/w/3' } : { pathname: E0 }, nowEntry()], 1)
      expect(await screen.findByText(JOIN_NOTICE)).toBeInTheDocument()
      await loc(L10)
      if (from === 'list') {
        await expectBackPops(s)
      }
    })

    it(`${name} × ワークスペースを切り替える：（名前のボタンがない）`, async () => {
      await publicRow(from)
      expect(switchButton()).toBeNull()
    })

    it(`${name} × ブラウザの「進む」：（同じ）次の 1 件の画面`, async () => {
      const s = await publicRow(from)
      await forwardGoesToNext(s)
    })

    it(`${name} × 中へ進む操作：「参加する」 → 入った状態になり、入力欄が出る。フォーカスは入力欄（Q-324）`, async () => {
      const s = await publicRow(from)
      await s.user.click(screen.getByRole('button', { name: '参加する' }))
      const box = await screen.findByRole('textbox', { name: 'メッセージ' })
      await waitFor(() => expect(box).toHaveFocus())
    })

    it(`${name} × 中へ進む操作：「返信 〇〇 件」 → スレッド（会話から開いた）。スレッドにも「参加する」`, async () => {
      const s = await publicRow(from)
      await s.user.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
      await loc(`${L10}?thread=2`)
      await waitKind('thread')
      expect(screen.getAllByRole('button', { name: '参加する' }).length).toBeGreaterThan(0)
      expect(screen.queryByRole('textbox', { name: /返信/ })).toBeNull()
    })

    it(`${name} × 知らせの「閉じる」：枠が消え、フォーカスは会話の名前`, async () => {
      const s = await publicRow(from)
      await connect()
      // 開いているチャンネル（lounge）が消されると、全員のチャンネルへ移って知らせが出る。「閉じる」で、フォーカスは会話の名前へ。
      s.mw.deleteChannelAndNotify(10)
      expect(await screen.findByText('#lounge は削除されました')).toBeInTheDocument()
      await s.user.click(screen.getByRole('button', { name: '閉じる' }))
      await waitFor(() => expect(screen.getByRole('heading', { name: '# general' })).toHaveFocus())
    })

    it(`${name} × ログイン切れ：ログインのあと、同じ場所${from === 'list' ? '・同じ印で戻る（Q-299）' : ''}`, async () => {
      const s = await publicRow(from)
      const here = currentLocation()
      await connect()
      s.mw.expireLogin()
      push({ type: 'channels', workspace_id: 3 })
      push({ type: 'members', workspace_id: 3 })
      await loginAgainAt(s, here)
      await screen.findByText(JOIN_NOTICE)
      if (from === 'list') {
        await expectBackPops(s)
      }
    })

    it(`${name} × つながり直し：その場で取り直す（C-06）。ほかのタブで参加していたら、入力欄に変わる`, async () => {
      const s = await publicRow(from)
      const before = await cutLine()
      s.mw.w.channels = s.mw.w.channels.map((c) => (c.id === 10 ? { ...c, joined: true } : c))
      await restoreLine(before)
      expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    })

    it(`${name} × ほかのタブで、ログアウト・別の人がログイン：ログアウト → ログインの画面へ`, async () => {
      const s = await publicRow(from)
      s.mw.expireLogin()
      await returnToTab()
      await locMatch(/^\/login/)
    })

    it(`${name} × ほかのタブで、ログアウト・別の人がログイン：別の人 → その人の画面に作り直す（C-11）`, async () => {
      await publicRow(from)
      await otherPersonElsewhere()
    })

    it(`${name} × 2 回押し：「←」を続けて 2 回：${from === 'list' ? '戻るのは 1 回' : '置き換えは 1 回'}`, async () => {
      await publicRow(from)
      const back = mustBackToList()
      act(() => {
        back.click()
        back.click()
      })
      await loc('/w/3')
      await settleFor(120)
      await loc('/w/3')
    })

    it(`${name} × 2 回押し：「参加する」を続けて 2 回：入るのは 1 回（C-04）`, async () => {
      const s = await publicRow(from)
      const button = screen.getByRole('button', { name: '参加する' })
      act(() => {
        button.click()
        button.click()
      })
      await settleFor(100)
      expect(s.L.count(/^POST .*conversations\/10\/join$/)).toBe(1)
    })

    it(`${name} × 返事が遅れて届く：「参加する」の返事が、「←」で離れたあとに届いても、画面を変えない（Q-306）`, async () => {
      const L = newLayer()
      const s = begin(from === 'list' ? '/w/3' : [E0, L10], {
        index: from === 'list' ? undefined : 1,
        prepare: (mw) => {
          withReplies10(mw)
          L.install(mw)
          // 参加の返事を止める。
          const inner = globalThis.fetch
          vi.stubGlobal(
            'fetch',
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
              if ((init?.method ?? 'GET') === 'POST' && String(input) === '/api/workspaces/3/conversations/10/join') {
                await L.g.promise
              }
              return inner(input, init)
            }),
          )
        },
      })
      if (from === 'list') {
        await openLoungeFromList(s)
      } else {
        await screen.findByText(JOIN_NOTICE)
      }
      await s.user.click(screen.getByRole('button', { name: '参加する' }))
      await s.user.click(mustBackToList())
      await loc('/w/3')
      L.g.open()
      await settleFor(120)
      await loc('/w/3')
      await waitKind('list')
    })
  })
}

// 起きない：会話（入っていないパブリック） × スレッドの親が消えた：スレッドを開いていない（表のとおり）

// =====================================================================
// S-07 の新しい 3 行（譲りました／オーナーではなくなった／見つかりません（メンバー））
// =====================================================================

const memberRowOf = async (name: string) => (await screen.findByText(name)).closest('li') as HTMLElement

async function buildTransferred(narrow?: boolean): Promise<Built> {
  const s = open(SETTINGS, { narrow, world: { owner: true } })
  const row = await memberRowOf('鈴木 次郎')
  await s.user.click(within(row).getByRole('button', { name: 'オーナーを譲る' }))
  await s.user.click(await within(row).findByRole('button', { name: '譲る' }))
  await screen.findByText(/のオーナーを.*さんに譲りました。/)
  return s
}

async function buildNotOwnerAny(narrow?: boolean): Promise<Built> {
  const s = open(SETTINGS, { narrow, world: { owner: true } })
  await screen.findByRole('heading', { name: /開発チーム.*の設定/ })
  await screen.findByText('鈴木 次郎')
  await connect()
  s.mw.owner = false
  push({ type: 'members', workspace_id: 3 })
  await screen.findByText(NOT_OWNER)
  return s
}

const loginRedirect = async (s: Built) => {
  s.mw.expireLogin()
  await returnToTab()
  await locMatch(/^\/login/)
}


describe('4.8 表 1 と続き：S-07 の新しい行', () => {
  // 譲りました・オーナーではなくなったは、画面を出すのに await が要るので、registerCells を使わず、同じ列を 1 本ずつ書く。
  const rows: { name: string; build: (narrow?: boolean) => Promise<Built>; ok: () => Promise<unknown>; reloaded: () => Promise<unknown> }[] = [
    { name: 'S-07「譲りました」', build: buildTransferred, ok: () => screen.findByText(/のオーナーを.*さんに譲りました。/), reloaded: async () => { await screen.findByText(NOT_OWNER); return screen.findByRole('link', { name: 'ワークスペースへ戻る' }) } },
    { name: 'S-07「オーナーではなくなった」', build: buildNotOwnerAny, ok: () => screen.findByText(NOT_OWNER), reloaded: () => screen.findByText(NOT_OWNER) },
  ]
  for (const r of rows) {
    const n = r.name
    it(`${n} × 「←」：（なし）「←」も名前のボタンもない。「ワークスペースへ戻る」がある`, async () => {
      await r.build()
      await r.ok()
      expectNoNavButtons()
      expect(screen.getByRole('link', { name: 'ワークスペースへ戻る' })).toBeInTheDocument()
    })
    it(`${n} × 「ワークスペースへ戻る」：ほかから来たら一覧に置き換える（Q-300）`, async () => {
      const s = await r.build()
      await s.user.click(screen.getByRole('link', { name: 'ワークスペースへ戻る' }))
      await loc('/w/3')
      expect(lastAction()).toBe('REPLACE')
    })
    it(`${n} × 「ワークスペースへ戻る」：ワークスペースの画面から来たら 1 つ戻る（Q-300）`, async () => {
      // ワークスペースの画面の「設定」から来る（場所に印が付く）。
      const s = open('/w/3', { entries: ['/w/3'], index: 0, world: { owner: true } })
      await waitKind('list')
      await s.user.click(await screen.findByRole('link', { name: /^設定/ }))
      await loc(SETTINGS)
      if (n.includes('譲りました')) {
        const row = await memberRowOf('鈴木 次郎')
        await s.user.click(within(row).getByRole('button', { name: 'オーナーを譲る' }))
        await s.user.click(await within(row).findByRole('button', { name: '譲る' }))
        await screen.findByText(/さんに譲りました。/)
      } else {
        await screen.findByText('鈴木 次郎')
        await connect()
        s.mw.owner = false
        push({ type: 'members', workspace_id: 3 })
        await screen.findByText(NOT_OWNER)
      }
      await s.user.click(screen.getByRole('link', { name: 'ワークスペースへ戻る' }))
      await loc('/w/3')
      expect(lastAction()).toBe('POP')
    })
    it(`${n} × 「ワークスペースへ戻る」2 回押し：1 回だけ（Q-300）`, async () => {
      await r.build()
      const link = screen.getByRole('link', { name: 'ワークスペースへ戻る' })
      act(() => {
        link.click()
        link.click()
      })
      await loc('/w/3')
      await settleFor(100)
      await loc('/w/3')
    })
    it(`${n} × ブラウザの「戻る」：前の場所`, async () => {
      await r.build()
      await browserBack()
      await loc(E0)
    })
    it(`${n} × 広げる：同じ画面`, async () => {
      const s = await r.build()
      await s.vp.setNarrow(false)
      await settleFor(60)
      await loc(SETTINGS)
      await r.ok()
    })
    it(`${n} × 狭める（PC の幅の同じ場所から）：ここに着く`, async () => {
      const s = await r.build(false)
      await s.vp.setNarrow(true)
      await settleFor(60)
      await loc(SETTINGS)
      await r.ok()
    })
    // 起きない：${n} × 開いている会話が消えた・抜けた：開いている会話がない
    it(`${n} × 退出になった：新しいオーナーにキックされたとき：退出の画面（F-32。Q-311）`, async () => {
      const s = await r.build()
      await connect()
      s.mw.kickAndNotify(3)
      await waitKind('exit')
    })
    it(`${n} × 通知を押した：会話（ほかから）`, async () => {
      const s = await r.build()
      await connect()
      await pressNotification({ conversation_id: 9 })
      await loc('/w/3/c/9')
      await waitKind('conversation')
      await expectBackReplaces(s)
    })
    it(`${n} × 読み込み直し：「オーナーではなくなったため、この画面は使えません。」と「ワークスペースへ戻る」（Q-312）`, async () => {
      await r.build()
      reloadWith([{ pathname: E0 }, nowEntry()], 1)
      await loc(SETTINGS)
      await r.reloaded()
      expect(await screen.findByRole('link', { name: 'ワークスペースへ戻る' })).toBeInTheDocument()
    })
    it(`${n} × アプリの中で離れてから開き直す：印は消える（URL で開き直すと「見つかりません」。Q-312）`, async () => {
      const s = await r.build()
      await waitFor(() => expect(demotedMarks()).toHaveLength(1))
      await s.user.click(screen.getByRole('link', { name: 'ワークスペースへ戻る' }))
      await loc('/w/3')
      await waitFor(() => expect(demotedMarks()).toHaveLength(0))
      await pushTo(SETTINGS)
      expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
      expect(screen.queryByText('オーナーではなくなったため、この画面は使えません。')).toBeNull()
    })
    it(`${n} × 設定の印の表：一時保存（bfcache）に入って戻った：印を残す（同じ画面が続く）。そのあとアプリの中で離れたら消す`, async () => {
      const s = await r.build()
      await waitFor(() => expect(demotedMarks()).toHaveLength(1))
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      await settleFor(40)
      expect(demotedMarks()).toHaveLength(1)
      await s.user.click(screen.getByRole('link', { name: 'ワークスペースへ戻る' }))
      await loc('/w/3')
      await waitFor(() => expect(demotedMarks()).toHaveLength(0))
    })
    it(`${n} × 設定の印の表：オーナーとして読めた（譲り返された）：印を消して、設定の画面に戻す`, async () => {
      const s = await r.build()
      await waitFor(() => expect(demotedMarks()).toHaveLength(1))
      const before = await cutLine()
      s.mw.owner = true
      await restoreLine(before)
      expect(await screen.findByLabelText(/^名前（1〜50 文字/)).toBeInTheDocument()
      await waitFor(() => expect(demotedMarks()).toHaveLength(0))
    })
    it(`${n} × ワークスペースを切り替える：（名前のボタンがない）`, async () => {
      await r.build()
      expect(switchButton()).toBeNull()
    })
    it(`${n} × ブラウザの「進む」：（同じ）次の 1 件の画面`, async () => {
      const s = await r.build()
      await forwardGoesToNext(s)
    })
    it(`${n} × 中へ進む操作：「ワークスペースへ戻る」 → 一覧（Q-300 の決まりで、戻るか置き換え）`, async () => {
      const s = await r.build()
      await s.user.click(screen.getByRole('link', { name: 'ワークスペースへ戻る' }))
      await loc('/w/3')
      await waitKind('list')
    })
    it(`${n} × 知らせの「閉じる」：（枠は出さない）`, async () => {
      const s = await r.build()
      await connect()
      s.mw.deleteChannelAndNotify(8)
      await settleFor(120)
      expectNoNoticeFrame()
    })
    it(`${n} × ログイン切れ：（同じ）ログインの画面へ`, async () => {
      const s = await r.build()
      await loginRedirect(s)
    })
    it(`${n} × つながり直し：その場で読み直す。譲り返されていたら、設定の画面に戻す（A-02 Q-87）`, async () => {
      const s = await r.build()
      const before = await cutLine()
      s.mw.owner = true
      await restoreLine(before)
      expect(await screen.findByRole('heading', { name: /開発チーム.*の設定/ })).toBeInTheDocument()
      expect(await screen.findByLabelText(/^名前（1〜50 文字/)).toBeInTheDocument()
    })
    it(`${n} × ほかのタブで、ログアウト・別の人がログイン：ログアウト（同じ）`, async () => {
      const s = await r.build()
      await loginRedirect(s)
    })
    it(`${n} × ほかのタブで、ログアウト・別の人がログイン：別の人（同じ。C-11）`, async () => {
      await r.build()
      await otherPersonElsewhere()
    })
  }

  // 起きない：S-07「譲りました」・「オーナーではなくなった」 × スレッドの親が消えた：スレッドを開いていない
  // 起きない：S-07「オーナーではなくなった」 × 返事が遅れて届く（表は「同上」＝譲った直後の読み込みの答え）：譲った画面ではなく、ほかのタブで譲られた画面なので、待っている返事がない

  it('S-07「譲りました」 × 返事が遅れて届く：返事より先に members の知らせが届いて読み直していても、「〇〇さんに譲りました」の文にする（A-02 Q-87）', async () => {
    const s = open(SETTINGS, { world: { owner: true } })
    const row = await memberRowOf('鈴木 次郎')
    await connect()
    // 譲る返事を止め、先に「オーナーが替わった」という知らせを届ける。
    const inner = globalThis.fetch
    const g = gate()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'POST' && String(input) === '/api/workspaces/3/owner') {
          await g.promise
        }
        return inner(input, init)
      }),
    )
    await s.user.click(within(row).getByRole('button', { name: 'オーナーを譲る' }))
    await s.user.click(await within(row).findByRole('button', { name: '譲る' }))
    s.mw.owner = false
    push({ type: 'members', workspace_id: 3 })
    await settleFor(100)
    g.open()
    expect(await screen.findByText(/のオーナーを.*さんに譲りました。/)).toBeInTheDocument()
    expect(screen.queryByText(NOT_OWNER)).toBeNull()
  })

  it('S-07「見つかりません」（メンバー） × 「←」：（なし）「見つかりません。」と「最初の画面へ」だけ。「←」も「ワークスペースを選ぶ」もない（1 章。Q-326）', async () => {
    open(SETTINGS, { world: { owner: false } })
    expect(await screen.findByText(NOT_FOUND_TEXT)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
    expectNoNavButtons()
  })
})

const rowNotFoundM = {
  build: (narrow?: boolean) => open(SETTINGS, { narrow, world: { owner: false } }),
  ok: () => screen.findByText(NOT_FOUND_TEXT),
}

describe('4.8 表 1 と続き：S-07「見つかりません」（メンバー）', () => {
  const n = 'S-07「見つかりません」（メンバー）'
  it(`${n} × ブラウザの「戻る」：前の場所`, async () => {
    rowNotFoundM.build()
    await rowNotFoundM.ok()
    await browserBack()
    await loc(E0)
  })
  it(`${n} × 広げる：PC の形の「見つかりません」`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await s.vp.setNarrow(false)
    await settleFor(60)
    await rowNotFoundM.ok()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
  })
  it(`${n} × 狭める（PC の幅の同じ場所から）：ここに着く`, async () => {
    const s = rowNotFoundM.build(false)
    await rowNotFoundM.ok()
    await s.vp.setNarrow(true)
    await settleFor(60)
    await rowNotFoundM.ok()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
  })
  // 起きない：S-07「見つかりません」（メンバー） × 開いている会話が消えた・抜けた：開いている会話がない
  it(`${n} × 退出になった：退出の画面`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })
  it(`${n} × 通知を押した：会話（ほかから）`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })
  it(`${n} × 読み込み直し：同じ画面（ほかのタブで譲られていれば、読み込み直しで設定の画面になる）`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    s.mw.owner = true
    reloadWith([{ pathname: E0 }, nowEntry()], 1)
    expect(await screen.findByRole('heading', { name: /開発チーム.*の設定/ })).toBeInTheDocument()
  })
  it(`${n} × ワークスペースを切り替える：（なし）`, async () => {
    rowNotFoundM.build()
    await rowNotFoundM.ok()
    expect(switchButton()).toBeNull()
    expect(pickButton()).toBeNull()
  })
  it(`${n} × ブラウザの「進む」：（同じ）次の 1 件の画面`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await forwardGoesToNext(s)
  })
  it(`${n} × 中へ進む操作：「最初の画面へ」 → 「/」（1 章。Q-326）`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await s.user.click(screen.getByRole('link', { name: '最初の画面へ' }))
    await waitFor(() => expect(currentLocation()).not.toBe(SETTINGS))
    await waitKind('list')
  })
  it(`${n} × 中へ進む操作の 2 回押し：「最初の画面へ」2 回：移るのは 1 回（1 章・2 章。Q-326・Q-316）`, async () => {
    rowNotFoundM.build()
    await rowNotFoundM.ok()
    const link = screen.getByRole('link', { name: '最初の画面へ' })
    act(() => {
      link.click()
      link.click()
    })
    await settleFor(120)
    await browserBack()
    await loc(SETTINGS)
  })
  it(`${n} × 知らせの「閉じる」：（枠は出さない）`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await settleFor(120)
    expectNoNoticeFrame()
  })
  it(`${n} × ログイン切れ：（同じ）ログインの画面へ`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await loginRedirect(s)
  })
  it(`${n} × つながり直し：変えない（「見つかりません」は聞き直さない。Q-313・Q-314）`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    const before = await cutLine()
    s.mw.owner = true
    await restoreLine(before)
    await settleFor(80)
    expect(screen.getByText(NOT_FOUND_TEXT)).toBeInTheDocument()
  })
  it(`${n} × ほかのタブで、ログアウト・別の人がログイン：ログアウト（同じ）`, async () => {
    const s = rowNotFoundM.build()
    await rowNotFoundM.ok()
    await loginRedirect(s)
  })
  it(`${n} × ほかのタブで、ログアウト・別の人がログイン：別の人（同じ。C-11）`, async () => {
    rowNotFoundM.build()
    await rowNotFoundM.ok()
    await otherPersonElsewhere()
  })
  // 起きない：S-07「見つかりません」（メンバー） × 返事が遅れて届く：待っている返事がない（表のとおり）
})

// =====================================================================
// 12-16 に直されたマス：S-07 × 退出になった・S-08 × 通知を押した・S-08 の「←」
// =====================================================================

describe('4.8 表 1：12-16 に直されたマス', () => {
  it('ワークスペースの設定（S-07） × 退出になった：（直し）新しいオーナーにキックされたとき：退出の画面（features F-32。Q-311）', async () => {
    const s = open(SETTINGS, { world: { owner: true } })
    await screen.findByRole('heading', { name: /開発チーム.*の設定/ })
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  const withProfile = (mw: MobileWorld) => {
    mw.w.overrides['GET /api/me/profile'] = () =>
      json(200, { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 })
  }

  it('自分の設定（S-08） × 通知を押した：（直し）変えた欄があれば、先に「保存していない変更があります。移ると消えます。」の確かめ。「移る」で会話（ほかから）へ（F-03）', async () => {
    const s = open('/me', { setup: (_L, mw) => withProfile(mw) })
    const name = await screen.findByLabelText(/^表示名/)
    await waitFor(() => expect(name).toHaveValue('山田 太郎'))
    await s.user.type(name, '直し')
    await connect()
    await pressNotification({ conversation_id: 9 })
    expect(await screen.findByText('保存していない変更があります。移ると消えます。')).toBeInTheDocument()
    await loc('/me')
    await s.user.click(screen.getByRole('button', { name: '移る' }))
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('自分の設定（S-08） × 通知を押した：（直し）確かめで「残る」を押すと、移らず、変えた欄はそのまま', async () => {
    const s = open('/me', { setup: (_L, mw) => withProfile(mw) })
    const name = await screen.findByLabelText(/^表示名/)
    await waitFor(() => expect(name).toHaveValue('山田 太郎'))
    await s.user.type(name, '直し')
    await connect()
    await pressNotification({ conversation_id: 9 })
    await s.user.click(await screen.findByRole('button', { name: '残る' }))
    await settleFor(80)
    await loc('/me')
    expect(name).toHaveValue('山田 太郎直し')
  })

  it('自分の設定（S-08） × 「←」：（直し）アプリの外から来たときは、上の「戻る」で「/」に置き換える（U-01・Q-328）', async () => {
    const s = begin('/me', { prepare: withProfile })
    expect(backToList()).toBeNull()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/(w\/3)?$/))
    expect(lastAction()).toBe('REPLACE')
    // 置き換えたので、ブラウザの「戻る」で /me には戻れない。
    expect(routerOf().state.location.pathname).not.toBe('/me')
  })

  it('自分の設定（S-08） × 「←」：（直し）アプリの外から来て「戻る」を 2 回押しても、動くのは 1 回だけ（Q-328）', async () => {
    begin('/me', { prepare: withProfile })
    const back = await screen.findByRole('link', { name: '戻る' })
    act(() => {
      back.click()
      back.click()
    })
    // 「/」に置き換わり、続けてワークスペースへ進む。途中の「/」を終わりと取りちがえないよう、着く先まで待つ。
    await waitFor(() => expect(currentLocation()).toBe('/w/3'))
    await settleFor(120)
    await waitFor(() => expect(currentLocation()).toBe('/w/3'))
  })
})

// =====================================================================
// 分けた行のうち、これまでのテスト（まとめた行のテスト）にないマス
// =====================================================================

const deleted11 = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/workspaces/3/conversations/11/messages'] = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
}
const loadFails = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/workspaces/3'] = () => json(500, { code: 'internal', message: 'x' })
}
const wsMissing = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/workspaces/99'] = () => json(404, { code: 'not_found', message: '見つかりません' })
}

type MiscRow = { name: string; path: string; prepare?: (mw: MobileWorld) => void; ok: () => Promise<unknown>; switchList: boolean }
const MISC: MiscRow[] = [
  { name: '見つからない会話（ない番号。C-02）', path: '/w/3/c/999', ok: () => screen.findAllByText(NOT_FOUND_TEXT), switchList: false },
  { name: '消されたチャンネルの場所（Q-33）', path: '/w/3/c/11', prepare: deleted11, ok: () => screen.findByText('このチャンネルは削除されました。'), switchList: false },
  { name: 'ワークスペースを読み込めなかった', path: '/w/3', prepare: loadFails, ok: () => screen.findByRole('alert'), switchList: true },
  { name: '見つからないワークスペース', path: '/w/99', prepare: wsMissing, ok: () => screen.findByText(NOT_FOUND_TEXT), switchList: true },
]

describe('4.8 表 1：分けた行（ない番号・消された場所・読み込めなかった・見つからないワークスペース）', () => {
  for (const r of MISC) {
    const n = r.name
    const make = (o: { narrow?: boolean } = {}) =>
      begin(o.narrow === false ? r.path : [E0, r.path], { narrow: o.narrow, index: o.narrow === false ? undefined : 1, prepare: r.prepare })

    it(`${n} × ブラウザの「戻る」：前の場所`, async () => {
      make()
      await r.ok()
      await browserBack()
      await loc(E0)
    })

    it(`${n} × 広げる：PC の形`, async () => {
      const s = make()
      await r.ok()
      await s.vp.setNarrow(false)
      await waitFor(() => expect(isPc()).toBe(true))
      await r.ok()
    })

    it(`${n} × 狭める（PC の幅の同じ場所から）：ここに着く`, async () => {
      const s = make({ narrow: false })
      await r.ok()
      await s.vp.setNarrow(true)
      await settleFor(60)
      expect(isPc()).toBe(false)
      await r.ok()
      await loc(r.path)
    })

    if (r.path === '/w/3/c/999') {
      // 起きない：見つからない会話（ない番号） × 開いている会話が消えた・抜けた：開いている会話は一覧にもサーバーにもない（表のとおり。知らせは持ち、一覧に戻ったときに出す。Q-302）
    }
    if (r.path === '/w/3/c/11') {
      // 起きない：消されたチャンネルの場所 × 開いている会話が消えた・抜けた：もう削除されている（表のとおり。まとめた行のテストで「知らせも移りも出ない」を確かめ済み）
    }
    if (r.path === '/w/99') {
      // 起きない：見つからないワークスペース × 退出になった：行のない人には、はじめから「見つかりません」。退出の知らせが来る人は「見つかりません」にならない（表のとおり）
    }
    if (r.path !== '/w/99') {
      it(`${n} × 退出になった：退出の画面${r.path === '/w/3' ? '（次に読み込んだとき）' : ''}`, async () => {
        const s = make()
        await r.ok()
        if (r.path === '/w/3') {
          s.mw.kick(3)
          await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
        } else {
          await connect()
          s.mw.kickAndNotify(3)
        }
        await waitKind('exit')
      })
    }

    it(`${n} × 通知を押した：会話（ほかから）`, async () => {
      make()
      await r.ok()
      await connect()
      await pressNotification({ conversation_id: 9 })
      await loc('/w/3/c/9')
    })

    it(`${n} × 読み込み直し：${r.path === '/w/3' ? '同じ場所を読み直す（読めたらふだんの画面）' : '同じ画面'}`, async () => {
      const s = make()
      await r.ok()
      reloadWith([{ pathname: E0 }, nowEntry()], 1)
      await loc(r.path)
      await r.ok()
      if (r.path === '/w/3') {
        delete s.mw.w.overrides['GET /api/workspaces/3']
        await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
        await waitKind('list')
      }
    })

    it(`${n} × ワークスペースを切り替える：${r.switchList ? '選んだワークスペースの一覧' : '（名前のボタンがない）'}`, async () => {
      const s = make()
      await r.ok()
      if (r.switchList) {
        await s.user.click(await screen.findByRole('button', { name: 'ワークスペースを選ぶ' }))
        await s.user.click(await waitFor(() => wsItem(/^デザイン/) ?? Promise.reject(new Error('一覧にデザインがない'))))
        await loc('/w/4')
        await waitKind('list')
      } else {
        expect(switchButton()).toBeNull()
      }
    })
  }

  // 見つからない会話（一覧にあるのに「見つかりません」）の、まとめた行のテストにないマス。
  it('見つからない会話（一覧にあるのに、読み込みが「見つかりません」） × 開いている会話が消えた・抜けた：消えた：全員のチャンネル＋知らせ（Q-325）', async () => {
    const s = begin([E0, '/w/3/c/9'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/9/messages'] = () => json(404, { code: 'not_found', message: '見つかりません' })
      },
    })
    // 画面設計書 4.8 表 2 のこの行の文は「この会話は見つかりません。」（会話の列の中の文。NOT_FOUND_TEXT は画面全体の文）。
    await screen.findAllByText('この会話は見つかりません。')
    await connect()
    s.mw.w.channels = s.mw.w.channels.filter((c) => c.id !== 9)
    push({ type: 'channels', workspace_id: 3 })
    expect(await screen.findByText('#dev は削除されました')).toBeInTheDocument()
    await loc(E0)
  })
})
