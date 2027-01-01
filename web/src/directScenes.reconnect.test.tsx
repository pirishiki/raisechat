import { act, cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeKnownChannels } from './lib/channelNotices.ts'
import { writeMessageDraft } from './lib/messageDrafts.ts'
import { reopenUser } from './lib/tabGuard.ts'
import { forgetUserInTab } from './lib/tabMemory.ts'
import { READ_RETRY_STEPS_MS, setSpreadForTest } from './lib/spreadReader.ts'
import { OUTBOX_EVENT } from './messages/outbox.ts'
import { findBox } from './test/editWorld.tsx'
import { closeButton, queryThreadColumn } from './test/threadWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { currentLocation, holdHistoryGo, json, renderApp, routerLocation, stubServer, taro } from './test/helpers.tsx'
import { jumpTo, pressBack, pressForward } from './test/LocationProbe.tsx'
import { saveReturnState } from './lib/returnState.ts'
import { nextOpenOrder } from './lib/sentJumps.ts'
import { flush, holdClock, pass } from './test/heldClock.ts'
import {
  AFTER, AROUND, CHANGED, J, LATEST_URL, POST_MSG, back as jumpBack, forward as jumpForward, down, frame, goTo, mainButton, hasParam, mainIds, param, replyIds, waitNoParam, makeJumpWorld, notFoundForever, openAt, openPushed, queryMainRow, rep, setupJumpSuite, threadButton, userChanged409,
  waitMainRow, waitReplyRow,
} from './test/jumpWorld.tsx'

// つなぎ直したあとの読み直し（L-93）で、見えるものがどう変わるか。部品ごとの場面。
// 名前の終わりは、場面の一覧（docs/matrix-direct-reads.md）の表の行の番号。
setupJumpSuite()
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

const settle = (ms = 60) => act(async () => void (await new Promise((r) => setTimeout(r, ms))))
const say = (data: unknown) => act(() => lastSocket().serverSend(data))
const focusWindow = () => act(() => void window.dispatchEvent(new Event('focus')))
async function connect() {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => lastSocket().serverHello())
  await settle()
}
const cut = () => act(() => lastSocket().serverClose(1006))
function back() {
  act(() => void window.dispatchEvent(new Event('online')))
  act(() => lastSocket().serverHello())
}

// 表を書きかえられる、小さいサーバー。
type Person = { id: number; login_id: string; display_name: string }
type Answer = 'ok' | 'down' | 'hold' | (() => Response | Promise<Response>)
const person = (id: number, login: string, name: string): Person => ({ id, login_id: login, display_name: name })
function appWorld() {
  const w = {
    me: { ...taro } as Person | null,
    invites: [] as { id: number; token: string; remaining_seconds: number }[],
    members: [taro, person(2, 'saburo', 'さぶろう'), person(5, 'shiro', 'しろう')] as Person[],
    workspaces: [{ id: 3, name: '開発チーム', is_owner: true }],
    owner: true,
    other: (() => json(404, { code: 'kicked', message: '外されました' })) as () => Response,
    // 呼び出しごとの返し方（書いていなければ ok）と、呼ばれた回数。
    mode: {} as Record<string, Answer>,
    count: {} as Record<string, number>,
    aborted: {} as Record<string, (() => boolean)[]>,
  }
  const channel = (id: number, name: string, over = {}) => ({
    id, kind: 'channel', name, is_private: false, is_general: false, joined: true, member_count: 3, ...over,
  })
  const page = () => json(200, { messages: [], has_older: false, has_newer: false })
  const detail = () => json(200, {
    workspace: { id: 3, name: '開発チーム' }, is_owner: w.owner,
    conversations: [channel(7, 'general', { is_general: true }), channel(9, 'dev', { is_private: true })],
    dms: [{ id: 11, partner: { id: 2, login_id: 'saburo', display_name: 'さぶろう', active: true } }],
  })
  const routes: Record<string, (body?: unknown) => Response> = {
    'GET /api/me': () => (w.me === null ? json(401, { code: 'unauthenticated', message: 'ログインしてください' }) : json(200, { user: w.me })),
    'GET /api/workspaces': () => json(200, { workspaces: w.workspaces }),
    'POST /api/logout': () => new Response(null, { status: 204 }),
    'GET /api/workspaces/3': detail,
    'GET /api/workspaces/3/members': () => json(200, { members: w.members.map((m) => ({ ...m, is_owner: m.id === 1 })) }),
    'GET /api/workspaces/3/invites': () => (w.owner ? json(200, { invites: w.invites }) : json(404, { code: 'not_found', message: '見つかりません' })),
    'POST /api/workspaces/3/invites/1/revoke': () => new Response(null, { status: 204 }),
    'POST /api/workspaces/3/invites': () => {
      const invite = { id: 30, token: TOKENS[2], remaining_seconds: 600_000 }
      w.invites = [invite, ...w.invites]
      return json(201, { invite })
    },
    'GET /api/workspaces/3/conversations/9/members': () => json(200, { members: w.members, candidates: [] }),
    'GET /api/workspaces/3/conversations/11/members': () => json(200, { members: w.members, candidates: [] }),
    'GET /api/workspaces/3/conversations/9/messages': page,
    'GET /api/workspaces/3/conversations/9/messages?after=0': page,
    'GET /api/workspaces/3/conversations/11/messages': page,
    'GET /api/workspaces/3/conversations/11/messages?after=0': page,
    'GET /api/workspaces/5': () => w.other(),
  }
  stubServer(Object.fromEntries(Object.entries(routes).map(([key, answer]) => [key, (body: unknown, signal?: AbortSignal | null) => {
    const mode = w.mode[key] ?? 'ok'
    w.count[key] = (w.count[key] ?? 0) + 1
    ;(w.aborted[key] ??= []).push(() => signal?.aborted === true)
    if (mode === 'down') return Promise.reject(new TypeError('Failed to fetch'))
    if (mode === 'hold') {
      // 答えは今の中身で決まり、届くのだけが止まる。
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
      })
    }
    return typeof mode === 'function' ? mode() : answer(body)
  }])))
  return w
}
const TOKENS = ['AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE', 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210-_ZyXwV', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V']
const INVITES = 'GET /api/workspaces/3/invites'
const MEMBERS = 'GET /api/workspaces/3/conversations/9/members'
const OTHER = 'GET /api/workspaces/5'
const ME = 'GET /api/me'
const link = (id: number, left = 600_000) => ({ id, token: TOKENS[id - 1], remaining_seconds: left })
const linkBoxes = () => screen.queryAllByRole('textbox', { name: '招待リンク' }).map((el) => (el as HTMLInputElement).value)

describe('招待リンクの一覧', () => {
  async function open(first: Answer = 'ok') {
    const w = appWorld()
    w.invites = [link(1)]
    w.mode[INVITES] = first
    renderApp('/w/3/settings')
    await screen.findByRole('heading', { name: '招待リンク' })
    await connect()
    if (first === 'ok') await waitFor(() => expect(linkBoxes()).toHaveLength(1))
    return w
  }

  it('切れている間に、別のタブで作ったリンクが、つなぎ直すと出る/I1', async () => {
    const w = await open()
    cut()
    w.invites = [link(2), link(1)]
    back()
    await waitFor(() => expect(linkBoxes()).toHaveLength(2))
  })

  it('確かめを開いている行が、切れている間に無効になっていた：行も確かめも消え、フォーカスは見出しへ/I2', async () => {
    const w = await open()
    await userEvent.click(screen.getByRole('button', { name: /無効にする/ }))
    await screen.findByText(/このリンクを無効にしますか？/)
    cut()
    w.invites = []
    back()
    await waitFor(() => expect(linkBoxes()).toHaveLength(0))
    expect(screen.queryByText(/このリンクを無効にしますか？/)).toBeNull()
    await waitFor(() => expect(screen.getByRole('heading', { name: '招待リンク' })).toHaveFocus())
  })

  it('読めなかったまま止まっている時は、つなぎ直すと、押さなくても出る/I3', async () => {
    const w = await open('down')
    const section = () => within(screen.getByRole('heading', { name: '招待リンク' }).closest('section') as HTMLElement)
    await section().findByRole('button', { name: 'もう一度試す' })
    w.mode[INVITES] = 'ok'
    cut()
    back()
    await waitFor(() => expect(linkBoxes()).toHaveLength(1))
  })

  it('黙った読みがある間にリンクを作れた：聞き直して、作ったリンクが残る/I4', async () => {
    const w = await open()
    let late = () => {}
    const old = json(200, { invites: w.invites })
    w.mode[INVITES] = () => new Promise<Response>((resolve) => { late = () => resolve(old) })
    focusWindow()
    await settle()
    w.mode[INVITES] = 'ok'
    await userEvent.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    await waitFor(() => expect(linkBoxes()).toHaveLength(2))
    // 作る前の一覧が、遅れて届く。
    act(() => late())
    await settle()
    expect(linkBoxes()).toHaveLength(2)
    cut()
    back()
    await settle()
    expect(linkBoxes()).toHaveLength(2)
    expect(w.aborted[INVITES].filter((a) => a())).toHaveLength(1)
  })

  it('一度読めたあとの失敗は、2 秒後に聞き直す。まだ読めていない失敗は、聞き直さない/I5', async () => {
    const w = await open()
    holdClock()
    w.mode[INVITES] = 'down'
    focusWindow()
    await flush()
    const at = w.count[INVITES]
    w.mode[INVITES] = 'ok'
    w.invites = [link(2), link(1)]
    await pass(READ_RETRY_STEPS_MS[0])
    await flush()
    expect(w.count[INVITES]).toBe(at + 1)
    expect(linkBoxes()).toHaveLength(2)
    vi.useRealTimers()
    cleanup()
    const w2 = await open('down')
    // 最初の hello の分も届かず、もう聞き直さない（「もう一度試す」が出ている）。
    const first = w2.count[INVITES]
    await settle(2300)
    expect(w2.count[INVITES]).toBe(first)
  })

  it('切れている間にオーナーを譲っていた：設定の画面ごと「オーナーではなくなった」になる/I6', async () => {
    const w = await open()
    cut()
    w.owner = false
    back()
    await screen.findByText('オーナーではなくなったため、この画面は使えません。')
  })

  it('無効にする返事を待つ間につなぎ直して、無効にする前の一覧が届いても、無効にした行は押せる形に戻らない/I8', async () => {
    const w = await open()
    let done = () => {}
    w.mode['POST /api/workspaces/3/invites/1/revoke'] = () => new Promise<Response>((resolve) => { done = () => resolve(new Response(null, { status: 204 })) })
    await userEvent.click(screen.getByRole('button', { name: /無効にする/ }))
    await settle(600)
    await userEvent.click(within(screen.getByText(/このリンクを無効にしますか？/).closest('li') as HTMLElement).getByRole('button', { name: '無効にする' }))
    await waitFor(() => expect(w.count['POST /api/workspaces/3/invites/1/revoke']).toBe(1))
    cut()
    back()
    await settle()
    expect(linkBoxes()).toHaveLength(1)
    w.invites = []
    act(() => done())
    await waitFor(() => expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true'))
    await settle()
    expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('無効にできたあとに、無効にする前の一覧が遅れて届いても、行は押せる形に戻らない/I10', async () => {
    const w = await open()
    let late = () => {}
    const old = json(200, { invites: w.invites })
    w.mode[INVITES] = () => new Promise<Response>((resolve) => { late = () => resolve(old) })
    cut()
    back()
    await settle()
    w.mode[INVITES] = 'ok'
    w.invites = []
    await userEvent.click(screen.getByRole('button', { name: /無効にする/ }))
    await settle(600)
    await userEvent.click(within(screen.getByText(/このリンクを無効にしますか？/).closest('li') as HTMLElement).getByRole('button', { name: '無効にする' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true'))
    act(() => late())
    await settle()
    expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('作る返事を待つ間につなぎ直して、作る前の一覧が届いても、作ったリンクは 1 つだけ出る/I9', async () => {
    const w = await open()
    let done = () => {}
    w.mode['POST /api/workspaces/3/invites'] = () => new Promise<Response>((resolve) => {
      done = () => {
        w.invites = [link(3), link(1)]
        resolve(json(201, { invite: link(3) }))
      }
    })
    await userEvent.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    cut()
    back()
    await settle()
    expect(linkBoxes()).toHaveLength(1)
    act(() => done())
    await waitFor(() => expect(linkBoxes()).toHaveLength(2))
    cut()
    back()
    await settle()
    expect(linkBoxes()).toHaveLength(2)
  })

  it('期限の残りが、つなぎ直した時のサーバーの答えに合う/I7', async () => {
    const w = await open()
    cut()
    w.invites = [link(1, 3600)]
    back()
    await waitFor(() => expect(screen.getByText(/残り.*(1 時間|60 分|59 分)/)).toBeInTheDocument())
  })
})

describe('@ の候補の人', () => {
  const options = () => screen.queryAllByRole('option').map((o) => o.textContent)
  const selected = () => screen.queryAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.textContent
  async function open(path = '/w/3/c/9') {
    const w = appWorld()
    renderApp(path)
    await findBox()
    await connect()
    return w
  }

  it('候補を出したまま切れて、入った人がいた：つなぎ直すと候補に出て、選んでいる人は変わらない/M1', async () => {
    const w = await open()
    const box = await findBox()
    await userEvent.type(box, '@s')
    await waitFor(() => expect(options()).toHaveLength(2))
    await userEvent.keyboard('{ArrowDown}')
    expect(selected()).toContain('しろう')
    cut()
    w.members = [...w.members, person(8, 'sachi', 'さち')]
    back()
    await waitFor(() => expect(options()).toHaveLength(3))
    expect(selected()).toContain('しろう')
    await userEvent.keyboard('{Enter}')
    expect(box).toHaveValue('@shiro ')
  })

  it('選んでいた人が、切れている間に抜けていた：選んでいる間は候補を替えない（別の人が選ばれない）。ほかの人を選ぶと、新しい候補に替わる/M2', async () => {
    const w = await open()
    await userEvent.type(await findBox(), '@s')
    await waitFor(() => expect(options()).toHaveLength(2))
    await userEvent.keyboard('{ArrowDown}')
    const at = w.count[MEMBERS]
    cut()
    w.members = w.members.filter((m) => m.id !== 5)
    back()
    await waitFor(() => expect(w.count[MEMBERS]).toBe(at + 1))
    await settle()
    expect(selected()).toContain('しろう')
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(options()).toHaveLength(1))
    expect(selected()).toContain('さぶろう')
    await userEvent.keyboard('{Enter}')
    expect(await findBox()).toHaveValue('@saburo ')
  })

  it('選んでいた人が、前に人が入って 8 人の外へ出た：候補を替えない。続きを打つと、新しい候補に替わる/M7', async () => {
    const w = await open()
    w.members = [taro, ...Array.from({ length: 8 }, (_, i) => person(20 + i, `s${i}`, `ん${i}`))]
    await userEvent.type(await findBox(), '@s')
    await waitFor(() => expect(options()).toHaveLength(8))
    await userEvent.keyboard('{ArrowUp}')
    const at = w.count[MEMBERS]
    cut()
    w.members = [...w.members, person(40, 'sachi', 'あさち')]
    back()
    await waitFor(() => expect(w.count[MEMBERS]).toBe(at + 1))
    await settle()
    expect(selected()).toContain('ん7')
    await userEvent.type(await findBox(), 'a')
    await waitFor(() => expect(options()).toHaveLength(1))
    expect(selected()).toContain('あさち')
  })

  it('選んでいた人が抜けて、当てはまる人が 0 人になった：候補は消えない（直後の Enter で、打ちかけの文が送られない）/M11', async () => {
    const w = await open()
    await userEvent.type(await findBox(), '@shi')
    await waitFor(() => expect(options()).toHaveLength(1))
    const at = w.count[MEMBERS]
    w.members = w.members.filter((m) => m.id !== 5)
    say({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(w.count[MEMBERS]).toBe(at + 1))
    await settle()
    await userEvent.keyboard('{Enter}')
    expect(await findBox()).toHaveValue('@shiro ')
    // 次に開いた時は、新しい顔ぶれ。
    await userEvent.type(await findBox(), '@shi')
    await settle()
    expect(options()).toHaveLength(0)
  })

  it('候補を出している間に、名前が変わって並びが替わった：選んだ人を追う/M12', async () => {
    await open()
    await userEvent.type(await findBox(), '@s')
    await waitFor(() => expect(options()).toHaveLength(2))
    expect(selected()).toContain('さぶろう')
    const renamed = { id: 5, login_id: 'shiro', display_name: 'あしろう', avatar_url: null, status_emoji: '', status_text: '', version: 2 }
    const real = globalThis.fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith('/api/users/profiles?') ? Promise.resolve(json(200, { profiles: [renamed] })) : real(input, init))
    say({ type: 'profile', user_id: 5 })
    await waitFor(() => expect(options()[0]).toContain('あしろう'))
    expect(selected()).toContain('さぶろう')
  })

  it('自分しかいないチャンネルで自分を選んでいる時に、前に人が入った：自分を選んだまま/M8', async () => {
    const w = await open()
    w.members = [taro]
    await userEvent.type(await findBox(), '@t')
    await waitFor(() => expect(options()).toHaveLength(1))
    cut()
    w.members = [person(41, 'tae', 'あえ'), taro]
    back()
    await waitFor(() => expect(options()).toHaveLength(2))
    expect(selected()).toContain(taro.display_name)
  })

  it('候補を出している間に「人が変わった」知らせが来たら、候補を作り直す（ほかのワークスペースの分では読まない）/M9', async () => {
    const w = await open()
    await userEvent.type(await findBox(), '@s')
    await waitFor(() => expect(options()).toHaveLength(2))
    const at = w.count[MEMBERS]
    say({ type: 'members', workspace_id: 5 })
    await settle()
    expect(w.count[MEMBERS]).toBe(at)
    w.members = [...w.members, person(8, 'sachi', 'さち')]
    say({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(options()).toHaveLength(3))
  })

  it('人をまだ 1 回も読めていない間は、仮の人を出さない。読めなければ何も出ず、読めたら一番上の人を選ぶ/M10', async () => {
    const w = await open()
    w.members = [person(8, 'ta', 'あべ'), ...w.members, person(9, 'tabata', 'たばた')]
    w.mode[MEMBERS] = 'down'
    await userEvent.type(await findBox(), '@t')
    await settle()
    expect(options()).toHaveLength(0)
    w.mode[MEMBERS] = 'ok'
    cut()
    back()
    await waitFor(() => expect(options()).toHaveLength(3))
    expect(options()[0]).not.toContain(taro.display_name)
    expect(selected()).toBe(options()[0])
  })

  it('人を読めるまでの間に、名前を途中まで打って Enter：送らず、何も入れない。読めてから Enter で入る/M13', async () => {
    const w = await open()
    w.mode[MEMBERS] = 'hold'
    await userEvent.type(await findBox(), '@ta')
    await settle()
    expect(options()).toEqual(['メンバーを読んでいます…'])
    await userEvent.keyboard('{Enter}')
    expect(await findBox()).toHaveValue('@ta')
    // 止めた読みを捨てて、つなぎ直しで読み直す。
    w.mode[MEMBERS] = 'ok'
    cut()
    back()
    await waitFor(() => expect(selected()).toContain(taro.display_name))
    await userEvent.keyboard('{Enter}')
    expect(await findBox()).toHaveValue('@taro ')
  })

  it('候補を 1 回も開いていない列・DM では、つなぎ直しても読まない/M3', async () => {
    const w = await open()
    cut()
    back()
    await settle()
    expect(w.count[MEMBERS] ?? 0).toBe(0)
    cleanup()
    const dm = await open('/w/3/c/11')
    await userEvent.type(await findBox(), '@')
    cut()
    back()
    await settle()
    expect(Object.keys(dm.count).filter((k) => /conversations\/\d+\/members$/.test(k))).toEqual([])
  })

  it('届かなければ 2 秒後に聞き直し、聞き直しても変わらない断りなら聞き直さない。前の候補は残る/M4', async () => {
    const w = await open()
    await userEvent.type(await findBox(), '@s')
    await waitFor(() => expect(options()).toHaveLength(2))
    holdClock()
    w.mode[MEMBERS] = 'down'
    cut()
    back()
    await flush()
    const at = w.count[MEMBERS]
    w.mode[MEMBERS] = () => json(403, { code: 'not_joined', message: '入っていません' })
    await pass(READ_RETRY_STEPS_MS[0])
    await flush()
    expect(w.count[MEMBERS]).toBe(at + 1)
    await pass(60_000)
    expect(w.count[MEMBERS]).toBe(at + 1)
    expect(options()).toHaveLength(2)
  })
})

describe('抜けたワークスペースに残った書きかけの見回り', () => {
  const FRAME = /には、もう入っていないため、書きかけの文を送れません。/
  async function open(first: Answer) {
    const w = appWorld()
    w.mode[OTHER] = first
    writeMessageDraft(1, 50, { body: '残った文', pending: null })
    writeKnownChannels(1, 5, new Map([[50, { name: 'general', isPrivate: false, joined: true }]]))
    renderApp('/w/3/c/9')
    await findBox()
    await waitFor(() => expect(w.count[OTHER]).toBeGreaterThan(0))
    await connect()
    return w
  }

  it('確かめの返事が来ないまま切れても、つなぎ直すと枠が出る（一覧の顔ぶれは同じ）/S1', async () => {
    const w = await open('hold')
    expect(screen.queryByText(FRAME)).toBeNull()
    w.mode[OTHER] = 'ok'
    cut()
    back()
    expect(await screen.findByText(FRAME)).toBeInTheDocument()
    expect(screen.getByDisplayValue('残った文')).toBeInTheDocument()
  })

  it('確かめが届かなかったあと、窓に戻って一覧を読めたら、聞き直して枠が出る/S2', async () => {
    const w = await open('down')
    w.mode[OTHER] = 'ok'
    focusWindow()
    expect(await screen.findByText(FRAME)).toBeInTheDocument()
  })

  it('枠が出たあとに一覧を何度読んでも、枠は 1 つのまま。「閉じる」のあとは、もう聞かない/S3', async () => {
    const w = await open('ok')
    await screen.findByText(FRAME)
    for (let i = 0; i < 3; i += 1) {
      cut()
      back()
      await settle()
    }
    expect(screen.getAllByText(FRAME)).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: '閉じる' }))
    await waitFor(() => expect(screen.queryByText(FRAME)).toBeNull())
    const at = w.count[OTHER]
    cut()
    back()
    await settle()
    expect(w.count[OTHER]).toBe(at)
  })

  it('読めた（まだ入っている）なら枠を出さず、あとで外されたら、次に一覧を読めた時に出る/S4', async () => {
    const w = await open(() => json(200, { workspace: { id: 5, name: '営業' }, conversations: [], is_owner: false, dms: [] }))
    await settle()
    expect(screen.queryByText(FRAME)).toBeNull()
    w.mode[OTHER] = 'ok'
    say({ type: 'members', workspace_id: 5 })
    expect(await screen.findByText(FRAME)).toBeInTheDocument()
  })

  it('確かめが遅い間に、同じ顔ぶれの一覧を何度読めても、確かめをやめない。答えが来たら枠が出る/S6', async () => {
    let answer = () => {}
    const w = await open(() => new Promise<Response>((resolve) => { answer = () => resolve(json(404, { code: 'kicked', message: '外されました' })) }))
    const first = answer
    const at = w.aborted[OTHER].length
    for (let i = 0; i < 3; i += 1) {
      focusWindow()
      await settle()
    }
    expect(w.aborted[OTHER][at - 1]()).toBe(false)
    act(() => first())
    expect(await screen.findByText(FRAME)).toBeInTheDocument()
  })

  it('確かめがサーバーの中の失敗で終わっても、一覧を待たずに、間を空けて聞き直す/S7', async () => {
    const w = await open(() => json(500, { code: 'internal', message: 'x' }))
    w.mode[OTHER] = 'ok'
    expect(await screen.findByText(FRAME, {}, { timeout: 6000 })).toBeInTheDocument()
  }, 10_000)

  it('枠が出たあとに入り直していたら、つなぎ直すと枠が消える/S5', async () => {
    const w = await open('ok')
    await screen.findByText(FRAME)
    cut()
    w.workspaces = [...w.workspaces, { id: 5, name: '営業', is_owner: false }]
    back()
    await waitFor(() => expect(screen.queryByText(FRAME)).toBeNull())
  })
})

describe('ログインの確かめ直し', () => {
  async function open(path = '/workspaces/new') {
    const w = appWorld()
    renderApp(path)
    await screen.findByText(taro.display_name)
    await connect()
    return w
  }
  const renamed = { ...taro, display_name: '山田 新太郎' }

  it('切れている間に別の端末で名前を変えた：つなぎ直すと、新しい名前になる/E1', async () => {
    const w = await open()
    cut()
    w.me = renamed
    back()
    expect(await screen.findByText('山田 新太郎')).toBeInTheDocument()
  })

  it('サーバーの「取り直して」だけが届いた時（profile を送る相手を調べられなかった）も、新しい名前になる/E2', async () => {
    const w = await open()
    w.me = renamed
    say({ type: 'resync' })
    expect(await screen.findByText('山田 新太郎')).toBeInTheDocument()
  })

  it('開いてから最初の hello までの間に変えた名前も、hello のあとに新しくなる/E3', async () => {
    const w = appWorld()
    renderApp('/workspaces/new')
    await screen.findByText(taro.display_name)
    w.me = renamed
    await connect()
    expect(await screen.findByText('山田 新太郎')).toBeInTheDocument()
  })

  it('確かめたらログインが切れていた：ログインの画面へ（元の画面に戻れる）/E4', async () => {
    const w = await open()
    cut()
    w.me = null
    back()
    expect(await screen.findByText('ログインが必要です。ログインすると、元の画面に戻ります。')).toBeInTheDocument()
  })

  it('確かめたら別の人だった：その人の画面に作り直す/E5', async () => {
    const w = await open()
    cut()
    w.me = person(2, 'jiro', '鈴木 次郎')
    back()
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    expect(screen.queryByText(taro.display_name)).toBeNull()
  })

  it('窓に戻った時の確かめ（部品の外）が黙ったままでも、つなぎ直すと、それをやめて確かめる/E6', async () => {
    const w = await open()
    w.mode[ME] = 'hold'
    focusWindow()
    await settle()
    const at = w.aborted[ME].length
    w.mode[ME] = 'ok'
    w.me = renamed
    cut()
    back()
    expect(await screen.findByText('山田 新太郎')).toBeInTheDocument()
    expect(w.aborted[ME][at - 1]()).toBe(true)
  })

  it('つなぎ直しの確かめが、窓に戻った確かめに取って代わられ、それも届かない：間を空けて聞き直す/E7', async () => {
    const w = await open()
    w.me = renamed
    w.mode[ME] = 'hold'
    cut()
    back()
    await settle()
    holdClock()
    w.mode[ME] = 'down'
    focusWindow()
    await flush()
    w.mode[ME] = 'ok'
    await pass(READ_RETRY_STEPS_MS[0])
    await flush()
    expect(screen.getByText('山田 新太郎')).toBeInTheDocument()
  })

  it('確かめが届かなければ、2 秒後に聞き直す/E10', async () => {
    const w = await open()
    w.mode[ME] = 'down'
    cut()
    w.me = renamed
    back()
    await settle()
    w.mode[ME] = 'ok'
    expect(await screen.findByText('山田 新太郎', {}, { timeout: 3000 })).toBeInTheDocument()
  })

  it('自分のプロフィールが変わった知らせの確かめが届かなくても、2 秒後に聞き直して、新しい名前になる/E11', async () => {
    const w = await open()
    w.mode[ME] = 'down'
    w.me = renamed
    say({ type: 'profile', user_id: 1 })
    await settle()
    w.mode[ME] = 'ok'
    expect(await screen.findByText('山田 新太郎', {}, { timeout: 3000 })).toBeInTheDocument()
  })

  it('同じ人のまま何も変わっていなければ、打っている文もフォーカスもそのまま/E8', async () => {
    await open()
    const box = screen.getByRole('textbox')
    await userEvent.type(box, '新しいチーム')
    cut()
    back()
    await settle()
    expect(screen.getByRole('textbox')).toBe(box)
    expect(box).toHaveValue('新しいチーム')
    expect(box).toHaveFocus()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })
})

describe('ログアウトを送っている途中の、ログインの確かめ直し', () => {
  it('返事の前につなぎ直して「ログインしていない」と分かっても、自分でログアウトしたものとして扱う（戻り先を付けない）/E9', async () => {
    const w = appWorld()
    w.mode['POST /api/logout'] = 'hold'
    renderApp('/workspaces/new')
    await screen.findByText(taro.display_name)
    await connect()
    await userEvent.click(screen.getByRole('button', { name: 'ログアウト' }))
    cut()
    w.me = null
    back()
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login'))
    expect(screen.queryByText('ログインが必要です。ログインすると、元の画面に戻ります。')).toBeNull()
  })
})

describe('最新のメッセージへ', () => {
  const press = () => fireEvent.click(screen.getByRole('button', { name: '最新のメッセージへ' }))
  const FAILED = /最新のメッセージを読み込めませんでした。/
  const held = (_body: unknown, signal?: AbortSignal | null) =>
    new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
    })
  async function open() {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await connect()
    return w
  }
  function sent(w: Awaited<ReturnType<typeof open>>) {
    w.addNewer(301, 301)
    const message = {
      id: 301, seq: 301, userId: 1, body: '本文301', displayName: '山田 太郎', loginId: 'taro', createdAt: '2026-12-09T01:00:00Z',
      deleted: false, editedAt: null, parentId: null, replyCount: 0, changeSeq: 0, reactions: [], attachments: [], mentions: [],
    }
    act(() => void window.dispatchEvent(new CustomEvent(OUTBOX_EVENT, {
      detail: { userId: 1, conversationId: 7, parentId: null, clientKey: 'k'.repeat(16), result: { kind: 'sent', message } },
    })))
  }

  it('押した読みを捨てて読み直しても、読めたらメッセージの枠へフォーカスする/L1', async () => {
    const w = await open()
    w.when(LATEST_URL, held, 1)
    // 押してもボタンにフォーカスが移らず、どこにもない形（Safari）。フォーカスのある物が消えた時の決まりには助けられない。
    act(() => (document.activeElement as HTMLElement).blur())
    fireEvent.pointerDown(screen.getByRole('button', { name: '最新のメッセージへ' }))
    press()
    await settle()
    cut()
    back()
    await waitMainRow(300)
    await waitFor(() => expect(frame()).toHaveFocus())
  })

  it('捨てて読み直す前に、検索の欄へ移って打っていたら、フォーカスを取り上げない/L2', async () => {
    const w = await open()
    w.when(LATEST_URL, held, 1)
    press()
    await settle()
    const box = screen.getByRole('textbox', { name: 'メッセージを探す' })
    await userEvent.click(box)
    await userEvent.type(box, 'かい')
    cut()
    back()
    await waitMainRow(300)
    await settle()
    expect(box).toHaveFocus()
  })

  it('自動の読みが失敗したあとに押して、それも失敗しても、自動の読み直しは続く/L3', async () => {
    const w = await open()
    w.when(LATEST_URL, down, 2)
    holdClock()
    sent(w)
    await flush()
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    press()
    await flush()
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    await pass(READ_RETRY_STEPS_MS[0])
    await flush()
    expect(queryMainRow(301)).not.toBeNull()
  })

  it('送れたあとの読みが「人が替わっています」で断られても、次の読み込みで、送った文が出る/L4', async () => {
    const w = await open()
    w.when(LATEST_URL, userChanged409, 1)
    sent(w)
    const around = w.aroundCount()
    await userEvent.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    await waitMainRow(301)
    expect(w.count(AROUND)).toBe(around)
  })

  it('押して読めなかったあと、読み足して読んでいる人は、つなぎ直しでも「取り直して」でも動かさない/L5', async () => {
    const w = await open()
    w.when(LATEST_URL, down, 1)
    press()
    await screen.findByText(FAILED)
    fireEvent.click(screen.getByRole('button', { name: J.NEWER }))
    await waitFor(() => expect(mainIds().at(-1)).toBeGreaterThan(200))
    const ids = mainIds()
    const latest = w.latestCount()
    cut()
    back()
    await settle()
    say({ type: 'resync' })
    await settle()
    expect(mainIds()).toEqual(ids)
    expect(w.latestCount()).toBe(latest)
  })

  it('スレッドの列でも、押した読みが黙っていたら、つなぎ直すと読み直して最新が出る。本流は動かさない/L6', async () => {
    const w = makeJumpWorld({ count: 130 })
    for (let i = 1; i <= 120; i += 1) w.base.msgs.push(rep(1000 + i, 100))
    await openAt('/w/3/c/7?thread=100&thread_at=60')
    await waitReplyRow(1060)
    await connect()
    w.when(REPLIES, held, 1)
    const at = w.count(REPLIES)
    const ids = mainIds()
    fireEvent.click(threadButton('最新のメッセージへ'))
    await settle()
    cut()
    back()
    await waitReplyRow(1120)
    expect(w.count(REPLIES)).toBe(at + 2)
    expect(mainIds()).toEqual(ids)
  })

  it('送れたあとの読みの途中に、ほかの読みで「見つかりません」と分かった：前の読みをやめ、遅い返事で一覧を出し直さない/L7', async () => {
    const w = await open()
    let aborted = false
    let late = () => {}
    const page = json(200, { messages: [w.base.msgs[298]], has_older: true, has_newer: false, last_seq: 301, read_seq: 0, last_change: 0 })
    // やめる合図を無視して、あとから届く返事。
    w.when(LATEST_URL, (_body, signal) => {
      signal?.addEventListener('abort', () => { aborted = true })
      return new Promise<Response>((resolve) => { late = () => resolve(page) })
    }, 1)
    sent(w)
    await settle()
    // あとの聞き直し（L-194）も断られる。
    w.when(CHANGED, notFoundForever, 1)
    say({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 9999 })
    expect(await screen.findByText(/この会話は見つかりません/)).toBeInTheDocument()
    expect(aborted).toBe(true)
    act(() => late())
    await settle()
    expect(screen.getByText(/この会話は見つかりません/)).toBeInTheDocument()
  })

  it('送れた分の聞き直しを待つ間に、読み足しがログイン切れで断られた：もう一度試すと、途中ではなく、送った文が出る/L8', async () => {
    const w = await open()
    w.when(LATEST_URL, down, 1)
    sent(w)
    await screen.findByText(FAILED)
    w.when(AFTER, userChanged409, 1)
    fireEvent.click(screen.getByRole('button', { name: J.NEWER }))
    const around = w.aroundCount()
    await userEvent.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    await waitMainRow(301)
    expect(w.count(AROUND)).toBe(around)
  })

  // 本物の入力欄から送る。返事は post が決める。
  // 返事が undefined なら、ふつうに送れる（301 番になる）。
  type Post = () => Promise<Response | undefined>
  async function openAndSend(post: Post) {
    const w = await open()
    w.when(POST_MSG, post as never, 1)
    await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'もどっても見える{Enter}')
    await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
    return w
  }

  it('送れたあとの読みが届く前に、ほかの会話へ移って「戻る」：途中でなく最新が開き、送った文が出る/L9', async () => {
    let go = () => {}
    const w = await openAndSend(() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) }))
    w.when(LATEST_URL, down, 1)
    act(() => go())
    await screen.findByText(FAILED)
    expect(queryMainRow(150)).not.toBeNull()
    await goTo('/w/3/c/8')
    await jumpBack()
    await waitMainRow(301)
    expect(queryMainRow(150)).toBeNull()
    await waitNoParam('at')
    // 同じ検索の結果をもう一度開いたら、今までどおり途中を出す。
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
  })

  it('送信の返事が来る前に、ほかの会話へ移り、移った先にいる間に送れた。「戻る」で、送った文が出る/L10', async () => {
    let go = () => {}
    await openAndSend(() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) }))
    expect(queryMainRow(150)).not.toBeNull()
    await goTo('/w/3/c/8')
    act(() => go())
    await settle()
    await jumpBack()
    await waitMainRow(301)
  })

  it('送れなかった：見ている所はそのまま。「もう一度送る」で送れたら、最新と送った文が出る/L11', async () => {
    await openAndSend(() => Promise.reject(new TypeError('Failed to fetch')))
    const retry = await screen.findByRole('button', { name: 'もう一度送る' })
    expect(queryMainRow(150)).not.toBeNull()
    await userEvent.click(retry)
    await waitMainRow(301)
  })

  it('送れなかった文が残ったまま途中へ移り、「もう一度送る」の返事が来る前にほかの会話へ移った。「戻る」で、送った文が出る/L13', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7')
    await connect()
    w.when(POST_MSG, () => Promise.reject(new TypeError('Failed to fetch')), 1)
    await userEvent.type(await screen.findByRole('textbox', { name: 'メッセージ' }), 'もう一度{Enter}')
    await screen.findByRole('button', { name: 'もう一度送る' })
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
    let go = () => {}
    w.when(POST_MSG, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
    await userEvent.click(screen.getByRole('button', { name: 'もう一度送る' }))
    await goTo('/w/3/c/8')
    act(() => go())
    await settle()
    await jumpBack()
    await waitMainRow(301)
  })

  it('送ってから途中へ移り、そこで送れた。最新が読める前にほかの会話へ移って「戻る」：送った文が出る/L16', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7')
    await connect()
    let go = () => {}
    w.when(POST_MSG, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
    await userEvent.type(await screen.findByRole('textbox', { name: 'メッセージ' }), 'さきに送った{Enter}')
    await goTo('/w/3/c/7?at=150')
    await waitMainRow(150)
    w.when(LATEST_URL, down, 1)
    act(() => go())
    await screen.findByText(FAILED)
    await goTo('/w/3/c/8')
    await jumpBack()
    await waitMainRow(301)
  })

  it('まわりを読み込んでいる間に、残っていた送れなかった文を「取り消す」。読める前にほかの会話へ移って「戻る」：最新が出る/L17', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7')
    await connect()
    w.when(POST_MSG, () => Promise.reject(new TypeError('Failed to fetch')), 1)
    await userEvent.type(await screen.findByRole('textbox', { name: 'メッセージ' }), 'とどいたかも{Enter}')
    await screen.findByRole('button', { name: '取り消す' })
    w.when(AROUND, held, 1)
    await goTo('/w/3/c/7?at=150')
    await userEvent.click(await screen.findByRole('button', { name: '取り消す' }))
    await goTo('/w/3/c/8')
    await jumpBack()
    await waitMainRow(300)
    expect(queryMainRow(150)).toBeNull()
  })

  it('送れなくて途中を出したまま、スレッドを開く・「閉じる」・開く・別のスレッドへ替える・「戻る」：本流は動かない。離れて「戻る」と最新が出る/L18', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.base.msgs.push(rep(1001, 150), rep(1002, 151))
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    await waitMainRow(150)
    await connect()
    w.when(POST_MSG, () => Promise.reject(new TypeError('Failed to fetch')), 1)
    await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'だめだった{Enter}')
    await screen.findByRole('button', { name: 'もう一度送る' })
    const row = queryMainRow(150)
    const openThread = async (id = 150) => {
      await userEvent.click(within(queryMainRow(id) as HTMLElement).getByRole('button', { name: /^返信 1 件/ }))
      await waitFor(() => expect(queryThreadColumn()).not.toBeNull())
      expect(queryMainRow(150)).toBe(row)
      expect(param('at')).toBe('150')
    }
    await openThread()
    await userEvent.click(closeButton())
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    expect(queryMainRow(150)).toBe(row)
    await openThread()
    await openThread(151)
    await jumpBack()
    await settle()
    expect(queryMainRow(150)).toBe(row)
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await openThread()
    const latest = w.latestCount()
    await goTo('/w/3/c/8')
    await jumpBack()
    await waitMainRow(300)
    expect(w.latestCount()).toBe(latest + 1)
    expect(queryMainRow(150)).toBeNull()
    await userEvent.click(closeButton())
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await settle()
    expect(hasParam('at')).toBe(false)
    expect(queryMainRow(300)).not.toBeNull()
  })

  it('スレッドを開いてから本流で送り、離れて「戻る」と最新。さらに「戻る」で、スレッドを開く前の 1 件へ：そこも最新が出る/L22', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.base.msgs.push(rep(1001, 150))
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    await waitMainRow(150)
    await connect()
    await userEvent.click(within(queryMainRow(150) as HTMLElement).getByRole('button', { name: /^返信 1 件/ }))
    await waitFor(() => expect(queryThreadColumn()).not.toBeNull())
    let go = () => {}
    w.when(POST_MSG, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
    await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
    await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
    await goTo('/w/3/c/8')
    act(() => go())
    await settle()
    const sentId = w.base.msgs.at(-1)?.id as number
    await jumpBack()
    await waitMainRow(sentId)
    await jumpBack()
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await waitMainRow(sentId)
    expect(queryMainRow(150)).toBeNull()
  })

  it('スレッドの途中を見ながら返信して、返事が来る前にほかの会話へ移って「戻る」：送った返信が出る/L19', async () => {
    const w = makeJumpWorld({ count: 130 })
    for (let i = 1; i <= 120; i += 1) w.base.msgs.push(rep(1000 + i, 100))
    await openAt('/w/3/c/7?thread=100&thread_at=60')
    await waitReplyRow(1060)
    await connect()
    let go = () => {}
    w.when(POST_MSG, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
    await userEvent.type(screen.getByRole('textbox', { name: '返信' }), 'へんじ{Enter}')
    await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
    await goTo('/w/3/c/8')
    act(() => go())
    await settle()
    const sentId = w.base.msgs.at(-1)?.id as number
    await jumpBack()
    await waitReplyRow(sentId)
    expect(replyIds()).not.toContain(1060)
    await waitNoParam('thread_at')
    expect(param('thread')).toBe('100')
  })

  const REPLIES = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/100\/replies$/

  it('スレッドの途中で返信が届かないまま、本流を最新にする（場所が書きかわる）→ 離れて「戻る」：スレッドは最新が出る/L26', async () => {
    const w = makeJumpWorld({ count: 300 })
    for (let i = 1; i <= 120; i += 1) w.base.msgs.push(rep(1000 + i, 100))
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150&thread=100&thread_at=60')
    await waitReplyRow(1060)
    await waitMainRow(150)
    await connect()
    // 本流が場所を書きかえると、履歴の 1 件の番号が変わる。それを「送ったあとに新しく開いた」と取りちがえないこと。
    w.when(/^POST \/api\/workspaces\/3\/conversations\/7\/messages$/, down, 1)
    await userEvent.type(screen.getByRole('textbox', { name: '返信' }), 'へんじ{Enter}')
    await screen.findByRole('button', { name: 'もう一度送る' })
    await userEvent.click(mainButton('最新のメッセージへ'))
    await waitMainRow(300)
    await waitNoParam('at')
    expect(param('thread_at')).toBe('60')
    await goTo('/w/3/c/8')
    await jumpBack()
    await waitReplyRow(1120)
    expect(replyIds()).not.toContain(1060)
    await waitNoParam('thread_at')
  })

  // 開発中の画面（main.tsx）と同じ StrictMode でも確かめる（描く計算・効果が 2 回動く）。
  describe.each([false, true])('途中を開いた 1 件と「戻る・進む」（StrictMode：%s）', (strict) => {
    beforeEach(() => configure({ reactStrictMode: strict }))
    afterEach(() => configure({ reactStrictMode: false }))

    // 途中（150 番）を開き、スレッドを開いてから「最新のメッセージへ」を押す（履歴には、at のある 1 件が残る）。
    async function latestAfterThread() {
      const w = makeJumpWorld({ count: 300 })
      w.base.msgs.push(rep(1001, 150))
      await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
      await waitMainRow(150)
      await connect()
      await userEvent.click(within(queryMainRow(150) as HTMLElement).getByRole('button', { name: /^返信 1 件/ }))
      await waitFor(() => expect(queryThreadColumn()).not.toBeNull())
      press()
      await waitMainRow(300)
      await waitNoParam('at')
      return w
    }

    it('前の検索結果（150 番）→ 次の検索結果（250 番）で送り、最新が読めないまま「戻る」：最新が開き、送った文が出る/L25', async () => {
      const w = await open()
      await goTo('/w/3/c/7?at=250')
      await waitMainRow(250)
      w.when(LATEST_URL, down, 1)
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await screen.findByText(FAILED)
      await jumpBack()
      await waitMainRow(301)
      expect(queryMainRow(150)).toBeNull()
      await waitNoParam('at')
    })

    it('スレッドでも、前の途中（60 番）→ 次の途中（40 番）で返信して「戻る」：送った返信が出る。本流の途中はそのまま/L26', async () => {
      const w = makeJumpWorld({ count: 300 })
      for (let i = 1; i <= 120; i += 1) w.base.msgs.push(rep(1000 + i, 100))
      await openPushed('/w/3/c/8', '/w/3/c/7?at=150&thread=100&thread_at=60')
      await waitReplyRow(1060)
      await connect()
      await goTo('/w/3/c/7?at=150&thread=100&thread_at=40')
      await waitReplyRow(1040)
      const replies = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/100\/replies$/
      w.when(replies, down, 1)
      await userEvent.type(screen.getByRole('textbox', { name: '返信' }), 'へんじ{Enter}')
      await screen.findByText(FAILED)
      const sentId = w.base.msgs.at(-1)?.id as number
      await jumpBack()
      await waitReplyRow(sentId)
      expect(replyIds()).not.toContain(1060)
      await waitNoParam('thread_at')
      // 離れて戻っても、本流は途中のまま。
      await goTo('/w/3/c/8')
      await jumpBack()
      await waitMainRow(150)
      expect(param('at')).toBe('150')
    })

    it('「最新のメッセージへ」を押してから送り、ほかの会話へ移って「戻る」を 2 回：どちらも、送った文が出る/L27', async () => {
      const w = await latestAfterThread()
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
      const sentId = w.base.msgs.at(-1)?.id as number
      await waitMainRow(sentId)
      await goTo('/w/3/c/8')
      await jumpBack()
      await waitMainRow(sentId)
      await jumpBack()
      await waitFor(() => expect(queryThreadColumn()).toBeNull())
      await waitMainRow(sentId)
      expect(queryMainRow(150)).toBeNull()
      await waitNoParam('at')
    })

    it('「最新のメッセージへ」を押し、送らずに「戻る」：途中が開く。「進む」「戻る」をくり返しても、アドレスと画面が合う/L28', async () => {
      await latestAfterThread()
      for (let i = 0; i < 3; i += 1) {
        await jumpBack()
        await waitMainRow(150)
        expect(param('at')).toBe('150')
        expect(queryMainRow(300)).toBeNull()
        await jumpForward()
        await waitMainRow(300)
        expect(hasParam('at')).toBe(false)
        expect(queryMainRow(150)).toBeNull()
      }
    })

    it('送ったあとに、同じ会話の検索結果を新しく開くと途中が開く。ほかの会話の途中も、途中のまま/L29', async () => {
      const w = makeJumpWorld({ count: 300 })
      await openPushed('/w/3/c/8?at=1', '/w/3/c/7?at=150')
      await waitMainRow(150)
      await connect()
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
      await waitMainRow(w.base.msgs.at(-1)?.id as number)
      await goTo('/w/3/c/7?at=250')
      await waitMainRow(250)
      expect(param('at')).toBe('250')
      await goTo('/w/3/c/7?at=150')
      await waitMainRow(150)
      expect(param('at')).toBe('150')
      // 送ったあとに開いた途中（250 番）へ「戻る」と、途中のまま。送る前に開いた 1 件まで戻ると、最新が出る。
      await jumpBack()
      await waitMainRow(250)
      expect(param('at')).toBe('250')
      await jumpBack()
      await waitMainRow(300)
      expect(queryMainRow(250)).toBeNull()
    })

    it('送ったあとにログアウトし、同じ人が入り直して「戻る」：印は消えているので、途中が開く（Q-667）/L30', async () => {
      const w = await open()
      w.when(LATEST_URL, down, 1)
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await screen.findByText(FAILED)
      await goTo('/w/3/c/8')
      act(() => {
        forgetUserInTab(1)
        reopenUser(1)
      })
      await jumpBack()
      await waitMainRow(150)
      expect(param('at')).toBe('150')
    })

    it('検索結果を続けて 2 回押し、1 つ目が画面に出ないまま 2 つ目で送って「戻る」：最新が開き、送った文が出る/L32', async () => {
      const w = makeJumpWorld({ count: 300 })
      await openPushed('/w/3/c/7', '/w/3/c/8')
      await connect()
      await act(async () => {
        jumpTo('/w/3/c/7?at=150', { openedAt: { at: nextOpenOrder(1) } })
        for (let i = 0; i < 50; i += 1) await Promise.resolve()
        jumpTo('/w/3/c/7?at=150', { openedAt: { at: nextOpenOrder(1) } })
      })
      await waitMainRow(150)
      w.when(LATEST_URL, down, 1)
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await screen.findByText(FAILED)
      await jumpBack()
      await waitMainRow(301)
      expect(queryMainRow(150)).toBeNull()
      await waitNoParam('at')
    })

    // スレッドを開いて「最新のメッセージへ」を押し、ルーターの場所から at が外れた瞬間（画面の描き直しの前）に f をする。
    async function atSettle(f: () => void) {
      const w = makeJumpWorld({ count: 300 })
      w.base.msgs.push(rep(1001, 150), rep(1002, 299))
      await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
      await waitMainRow(150)
      await connect()
      await userEvent.click(within(queryMainRow(150) as HTMLElement).getByRole('button', { name: /^返信 1 件/ }))
      await waitFor(() => expect(queryThreadColumn()).not.toBeNull())
      let go = () => {}
      w.when(LATEST_URL, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
      press()
      await settle()
      await act(async () => {
        go()
        for (let i = 0; i < 2000 && routerLocation().search.includes('at='); i += 1) await Promise.resolve()
        // ねらった間に入れている：ルーターは外したあと、画面はまだ外す前。
        expect(routerLocation().search).not.toContain('at=')
        expect(param('at')).toBe('150')
        f()
      })
      await settle(300)
      return w
    }

    it('最新が出たその瞬間に「戻る」：途中が開き、アドレスと画面が合う/L33', async () => {
      await atSettle(() => pressBack())
      await waitMainRow(150)
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=150'))
      expect(queryMainRow(300)).toBeNull()
      expect(queryThreadColumn()).toBeNull()
    })

    it('最新が出たその瞬間に、スレッドの「閉じる」：スレッドだけが閉じ、本流は最新のまま/L34', async () => {
      await atSettle(() => fireEvent.click(closeButton()))
      await waitFor(() => expect(queryThreadColumn()).toBeNull())
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
      expect(queryMainRow(300)).not.toBeNull()
      expect(queryMainRow(150)).toBeNull()
    })

    it('最新が出たその瞬間に、別のスレッドを開く：本流は作り直されない/L35', async () => {
      let latest = -1
      const w = await atSettle(() => fireEvent.click(within(queryMainRow(151) as HTMLElement).getByRole('button', { name: 'スレッドで返信' })))
      latest = w.latestCount()
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?thread=151'))
      expect(queryMainRow(300)).not.toBeNull()
      // 作り直すと、最新をもう一度読む（押した 1 回だけのはず）。
      expect(latest).toBe(1)
    })

    it('「戻る」を押した瞬間に最新の返事が届く：戻った先の会話が出る/L36', async () => {
      const w = makeJumpWorld({ count: 300 })
      await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
      await waitMainRow(150)
      await connect()
      let go = () => {}
      w.when(LATEST_URL, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
      press()
      await settle()
      const from = currentLocation()
      await act(async () => {
        pressBack()
        for (let i = 0; i < 50; i += 1) await Promise.resolve()
        // ルーターは戻ったあと、画面はまだ戻る前。
        expect(routerLocation().pathname).toBe('/w/3/c/8')
        await waitFor(() => expect(currentLocation()).toBe(from))
        go()
        for (let i = 0; i < 2000; i += 1) await Promise.resolve()
      })
      await settle(300)
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    })

    it('送ったことのある会話の検索結果を、アドレス欄に打って開く：途中が開き、読み込み直しても途中のまま/L37', async () => {
      const w = await open()
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await waitMainRow(301)
      expect(w.count(POST_MSG)).toBe(1)
      cleanup()
      await openAt('/w/3/c/7?at=150')
      await waitMainRow(150)
      await settle()
      expect(param('at')).toBe('150')
      // スレッドを開いて「戻る」（書きとめた 1 件へ戻る）：途中のまま。
      await goTo('/w/3/c/8')
      await jumpBack()
      await waitMainRow(150)
      expect(param('at')).toBe('150')
    })

    it('アドレス欄に打つ前に、端末の時計が戻っていた：新しく開いたものなので、途中が開く/L24', async () => {
      const w = await open()
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await waitMainRow(301)
      expect(w.count(POST_MSG)).toBe(1)
      cleanup()
      const now = Date.now
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now.call(Date) - 3_600_000)
      try {
        await openAt('/w/3/c/7?at=150')
        await waitMainRow(150)
        await settle()
        expect(param('at')).toBe('150')
      } finally {
        clock.mockRestore()
      }
    })

    // スレッドの途中（60 番）を開き、「最新のメッセージへ」を押す（履歴には、thread_at のある 1 件が残る）。
    it('スレッドでも、「最新のメッセージへ」を押し、送らずに「戻る」「進む」をくり返す：アドレスと画面が合う/L28', async () => {
      const w = makeJumpWorld({ count: 130 })
      for (let i = 1; i <= 120; i += 1) w.base.msgs.push(rep(1000 + i, 100))
      await openPushed('/w/3/c/7?thread=100&thread_at=60', '/w/3/c/7?at=40&thread=100&thread_at=60')
      await waitReplyRow(1060)
      await connect()
      const before = w.count(REPLIES)
      await userEvent.click(threadButton('最新のメッセージへ'))
      await waitReplyRow(1120)
      await waitNoParam('thread_at')
      await settle()
      // 列を作り直していない（作り直すと、最新をもう一度読む）。
      expect(w.count(REPLIES) - before).toBe(1)
      for (let i = 0; i < 2; i += 1) {
        await jumpBack()
        await waitReplyRow(1060)
        expect(param('thread_at')).toBe('60')
        expect(replyIds()).not.toContain(1120)
        await jumpForward()
        await waitReplyRow(1120)
        expect(hasParam('thread_at')).toBe(false)
        expect(replyIds()).not.toContain(1060)
      }
    })

    it('最新が出た時、アドレスも同じ描き直しで変わる（最新が見えているのに、アドレスが途中のまま、という間がない）/L33', async () => {
      const w = makeJumpWorld({ count: 300 })
      await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
      await waitMainRow(150)
      await connect()
      expect(w.latestCount()).toBe(0)
      const seen: string[] = []
      const watch = new MutationObserver(() => {
        if (queryMainRow(300) !== null) seen.push(currentLocation())
      })
      watch.observe(document.body, { childList: true, subtree: true, characterData: true })
      press()
      await waitMainRow(300)
      await waitNoParam('at')
      watch.disconnect()
      expect(new Set(seen)).toEqual(new Set(['/w/3/c/7']))
    })

    // 150 番の途中で送り、送れたが、最新は読めないまま（途中を出している）。
    async function sentUnread() {
      const w = makeJumpWorld({ count: 300 })
      w.base.msgs.push(rep(1001, 150))
      await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
      await waitMainRow(150)
      await connect()
      w.when(LATEST_URL, down, 1)
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await screen.findByText(FAILED)
      return { w, sentId: w.base.msgs.at(-1)?.id as number }
    }
    const openReplies = async (id: number) => {
      await userEvent.click(within(queryMainRow(id) as HTMLElement).getByRole('button', { name: /^返信 1 件/ }))
      await waitFor(() => expect(queryThreadColumn()).not.toBeNull())
    }

    it('途中で送り、最新が読めないままログインが切れて、同じ人が入り直す：最新が開き、送った文が出る/L38', async () => {
      const { sentId } = await sentUnread()
      // ログインが切れると、場所の印を覚えて、ログインの画面へ置き換わる。入り直すと、印を付けて、もとの場所へ置き換わる（App.tsx）。
      const path = '/w/3/c/7?at=150'
      saveReturnState(1, path, routerLocation().state)
      await act(async () => jumpTo(`/login?next=${encodeURIComponent(path)}&for=1`, null, true))
      await waitMainRow(sentId)
      expect(queryMainRow(150)).toBeNull()
      await waitNoParam('at')
    })

    it('送って返事が来る前に検索の結果を開き、会話を押して最新に戻ってから返事が届く。「戻る」：送った文が出る/L39', async () => {
      const w = makeJumpWorld({ count: 300 })
      await openAt('/w/3/c/7')
      await connect()
      let go = () => {}
      w.when(POST_MSG, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
      await userEvent.type(await screen.findByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await goTo('/w/3/c/7?at=150')
      await waitMainRow(150)
      await goTo('/w/3/c/7')
      await waitMainRow(300)
      act(() => go())
      await settle(200)
      const sentId = w.base.msgs.at(-1)?.id as number
      await waitMainRow(sentId)
      await jumpBack()
      await waitNoParam('at')
      await waitMainRow(sentId)
      expect(queryMainRow(150)).toBeNull()
    })

    it('途中でスレッドを開いて送り、同じ検索の結果をもう一度開く。2 つ以上まとめて戻る：最新が開き、送った文が出る/L40', async () => {
      const { w } = await sentUnread()
      await openReplies(150)
      w.when(LATEST_URL, down, 1)
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await waitFor(() => expect(w.count(POST_MSG)).toBe(2))
      await settle()
      const sentId = w.base.msgs.at(-1)?.id as number
      await goTo('/w/3/search?q=a')
      await goTo('/w/3/c/7?at=150')
      await waitMainRow(150)
      await settle()
      expect(param('at')).toBe('150')
      await act(async () => {
        pressBack()
        for (let i = 0; i < 50; i += 1) await Promise.resolve()
        pressBack()
      })
      await waitMainRow(sentId)
      expect(queryMainRow(150)).toBeNull()
      expect(queryThreadColumn()).not.toBeNull()
      await waitNoParam('at')
    })

    it('途中で送り、最新が出る前にワークスペースから外され、入り直す：最新が開き、送った文が出る/L41', async () => {
      const { w, sentId } = await sentUnread()
      // 外されるまで、最新は読めないまま（自動の聞き直しも届かない）。
      w.when(LATEST_URL, down)
      w.when(/^GET \/api\/workspaces\/3$/, () => json(404, { code: 'kicked', message: 'このワークスペースから外されました' }))
      act(() => lastSocket().serverSend({ type: 'resync' }))
      await waitFor(() => expect(document.querySelector('[data-msg-id]')).toBeNull(), { timeout: 3000 })
      expect(queryMainRow(sentId)).toBeNull()
      w.rules.length = 0
      act(() => lastSocket().serverSend({ type: 'resync' }))
      await waitFor(() => expect(queryMainRow(sentId)).not.toBeNull(), { timeout: 3000 })
      expect(queryMainRow(150)).toBeNull()
      await waitNoParam('at')
    })

    it('アドレスを打って途中を開いたが、つながらない。会話へ移ってから試し直して送り、もとの 1 件へ着く：最新が開き、送った文が出る/L42', async () => {
      const w = makeJumpWorld({ count: 300 })
      w.when(/^GET \/api\/me$/, down)
      renderApp('/w/3/c/7?at=150')
      const retry = await screen.findByRole('button', { name: 'もう一度試す' })
      w.rules.length = 0
      await goTo('/w/3/c/7')
      await userEvent.click(retry)
      await waitMainRow(300)
      await connect()
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
      const sentId = w.base.msgs.at(-1)?.id as number
      await waitMainRow(sentId)
      await jumpBack()
      await waitNoParam('at')
      await waitMainRow(sentId)
      expect(queryMainRow(150)).toBeNull()
    })

    // 途中（150 番）で「最新のメッセージへ」を押し、返事を止めておく。
    async function heldLatest() {
      const w = makeJumpWorld({ count: 300 })
      w.base.msgs.push(rep(1001, 150), rep(1002, 151))
      await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
      await waitMainRow(150)
      await connect()
      let go = () => {}
      w.when(LATEST_URL, (() => new Promise<undefined>((resolve) => { go = () => resolve(undefined) })) as never, 1)
      return { w, go: () => go() }
    }

    it('「最新のメッセージへ」を押してすぐスレッドを「閉じる」、戻り終わる前に最新が届く：本流は最新のまま/L43', async () => {
      const { w, go } = await heldLatest()
      await openReplies(150)
      press()
      await settle()
      const finish = holdHistoryGo()
      await userEvent.click(closeButton())
      act(() => go())
      await waitMainRow(300)
      await finish()
      await waitFor(() => expect(queryThreadColumn()).toBeNull())
      await waitNoParam('at')
      await settle(200)
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
      expect(queryMainRow(300)).not.toBeNull()
      expect(queryMainRow(150)).toBeNull()
      expect(w.latestCount()).toBe(1)
    })

    it('スレッドを開いた瞬間に最新が届く：最新が出て、アドレスに at が残らない。「閉じる」でスレッドだけが閉じる/L44', async () => {
      const { w, go } = await heldLatest()
      press()
      await settle()
      await act(async () => {
        // fireEvent だと、押したあとの描き直しまで済ませてしまい、ねらった間に入れない。
        within(queryMainRow(150) as HTMLElement).getByRole('button', { name: /^返信 1 件/ }).click()
        // この隙間は、押した処理が終わった直後の一瞬だけ（次の処理の番には、もう描き直している）。
        expect(routerLocation().search).toContain('thread=150')
        expect(param('thread')).toBeNull()
        go()
        for (let i = 0; i < 2000; i += 1) await Promise.resolve()
      })
      await waitMainRow(300)
      await waitNoParam('at')
      expect(param('thread')).toBe('150')
      await userEvent.click(closeButton())
      await waitFor(() => expect(queryThreadColumn()).toBeNull())
      await settle(200)
      expect(queryMainRow(300)).not.toBeNull()
      expect(hasParam('at')).toBe(false)
      expect(w.latestCount()).toBe(1)
    })

    // スレッドを開いた 1 件で「戻る」を押し、ルーターは戻ったが、画面はまだ戻る前の時に f をする。
    async function atBack(f: () => void) {
      await heldLatest()
      await openReplies(150)
      await act(async () => {
        pressBack()
        for (let i = 0; i < 50; i += 1) await Promise.resolve()
        expect(routerLocation().search).toBe('?at=150')
        expect(param('thread')).toBe('150')
        f()
      })
      await settle(200)
    }

    it('「戻る」を押した瞬間に、続けて「閉じる」：戻りすぎない/L45', async () => {
      await atBack(() => fireEvent.click(closeButton()))
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=150'))
      expect(queryThreadColumn()).toBeNull()
      expect(queryMainRow(150)).not.toBeNull()
    })

    it('スレッドを直接開いた 1 件から、別の会話へ「戻る」を押した瞬間に、続けて「閉じる」：戻った先の会話のまま/L45', async () => {
      const { w } = await heldLatest()
      expect(w.base.msgs.length).toBeGreaterThan(0)
      await goTo('/w/3/c/8')
      await goTo('/w/3/c/7?thread=150')
      await waitFor(() => expect(queryThreadColumn()).not.toBeNull())
      await act(async () => {
        pressBack()
        for (let i = 0; i < 50; i += 1) await Promise.resolve()
        expect(routerLocation().pathname).toBe('/w/3/c/8')
        expect(param('thread')).toBe('150')
        fireEvent.click(closeButton())
      })
      await settle(200)
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    })

    it('送ったあとに開いた途中でスレッドを開き、描く前に「戻る」。そのあと「進む」：途中のまま/L18', async () => {
      const w = await open()
      w.base.msgs.push(rep(1001, 150))
      await userEvent.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'みえる{Enter}')
      await waitMainRow(301)
      await goTo('/w/3/c/7?at=150')
      await waitMainRow(150)
      await settle()
      await act(async () => {
        within(queryMainRow(150) as HTMLElement).getByRole('button', { name: /^返信 1 件/ }).click()
        expect(param('thread')).toBeNull()
        // 開いた番号は、描くのを待たずに引きついでいる。
        expect(routerLocation().state).toMatchObject({ openedAt: { at: expect.any(Number) as number } })
        pressBack()
      })
      await settle(200)
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=150'))
      await act(async () => pressForward())
      await waitFor(() => expect(param('thread')).toBe('150'))
      await settle(200)
      expect(param('at')).toBe('150')
      expect(queryMainRow(150)).not.toBeNull()
    })

    it('「戻る」を押した瞬間に、続けて別のスレッド：開き、閉じると会話に戻る。戻った先の 1 件はつぶれない/L45', async () => {
      await atBack(() => fireEvent.click(within(queryMainRow(151) as HTMLElement).getByRole('button', { name: /^返信 1 件/ })))
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=150&thread=151'))
      await userEvent.click(closeButton())
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=150'))
      await jumpBack()
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    })
  })

  it('送れなくて、途中を出したままの時に、一覧の列でこの会話をもう一度押した：最新が出る/L14', async () => {
    await openAndSend(() => Promise.reject(new TypeError('Failed to fetch')))
    await screen.findByRole('button', { name: 'もう一度送る' })
    expect(queryMainRow(150)).not.toBeNull()
    await goTo('/w/3/c/7')
    await waitMainRow(300)
    expect(queryMainRow(150)).toBeNull()
  })

  it('送れて最新が出たあとは、一覧の列でこの会話をもう一度押しても、読み込み直さない/L15', async () => {
    const w = await openAndSend(() => Promise.resolve(undefined))
    await waitMainRow(301)
    await settle()
    const row = queryMainRow(301)
    const at = w.latestCount()
    await goTo('/w/3/c/7')
    await settle()
    expect(w.latestCount()).toBe(at)
    expect(queryMainRow(301)).toBe(row)
  })

  it('まわりを読み込んでいる間に送って、届かず、「取り消す」：読めたら、途中でなく最新を出す/L12', async () => {
    const w = makeJumpWorld({ count: 300 })
    let around = () => {}
    w.when(AROUND, () => new Promise<undefined>((resolve) => { around = () => resolve(undefined) }) as never, 1)
    w.when(POST_MSG, () => Promise.reject(new TypeError('Failed to fetch')))
    renderApp('/w/3/c/7?at=150')
    await connect()
    await userEvent.type(await screen.findByRole('textbox', { name: 'メッセージ' }), 'とどいたかも{Enter}')
    await userEvent.click(await screen.findByRole('button', { name: '取り消す' }))
    act(() => around())
    await waitMainRow(300)
    await waitNoParam('at')
  })

  // X1・X2・X4・X10：出来事の順番を混ぜても、送った文は最後に必ず出る・読みは 1 本・頼んでいない人は動かさない。
  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('順番を混ぜる：種 %i/T1', async (seed) => {
    let x = seed * 7919
    const rand = (n: number) => {
      x = (x * 1103515245 + 12345) % 2147483648
      return Math.floor((x / 2147483648) * n)
    }
    const w = await open()
    const live = new Set<object>()
    let settleOne: ((how: 'ok' | 'down') => void) | null = null
    let easy = false
    w.when(LATEST_URL, (_body, signal) => {
      if (easy) return undefined
      const key = {}
      live.add(key)
      return new Promise<Response | undefined>((resolve, reject) => {
        signal?.addEventListener('abort', () => { live.delete(key); reject(new DOMException('やめた', 'AbortError')) })
        settleOne = (how) => { live.delete(key); if (how === 'down') reject(new TypeError('Failed to fetch')); else resolve(undefined) }
      })
    })
    holdClock()
    // ずらす長さも混ぜる（0 だけだと、捨てる待ち・ずらす待ちの状態に入らない）。
    setSpreadForTest(() => [0, 30, 90][rand(3)])
    let didSend = false
    let didPress = false
    for (let step = 0; step < 14; step += 1) {
      const button = screen.queryByRole('button', { name: '最新のメッセージへ' })
      const what = rand(8)
      if (what === 0 && button !== null) { didPress = true; press() }
      else if (what === 1 && !didSend) { didSend = true; sent(w) }
      else if (what === 2) { cut(); back() }
      else if (what === 3) say({ type: 'resync' })
      else if (what === 4 && live.size > 0) act(() => settleOne?.('down'))
      else if (what === 5 && live.size > 0 && rand(3) === 0) act(() => settleOne?.('ok'))
      else if (what === 6) focusWindow()
      await pass([0, 50, 120, 2_100][rand(4)])
      await flush(2)
      expect(live.size).toBeLessThanOrEqual(1)
      if (!didSend && !didPress) expect(mainIds()).toContain(150)
      // 押せない見た目なのは、読んでいる間だけ。
      if (screen.queryByRole('button', { name: '最新のメッセージへ' })?.getAttribute('aria-disabled') === 'true') expect(live.size).toBe(1)
    }
    easy = true
    cut()
    back()
    await pass(31_000)
    await flush()
    if (didSend) expect(queryMainRow(301)).not.toBeNull()
    else if (!didPress) expect(mainIds()).toContain(150)
  })
})

describe('閉じたスレッドの親の確かめ', () => {
  it('会話の一覧が読めない間にスレッドを閉じても、また一覧が出た時に、親を確かめる/P1', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.base.msgs.push(rep(1001, 100))
    writeMessageDraft(1, { conversationId: 7, parentId: 100 }, { body: '残った返信', pending: null })
    await openAt('/w/3/c/7?at=150&thread=100')
    await waitMainRow(150)
    await waitReplyRow(1001)
    await connect()
    w.when(AFTER, userChanged409, 1)
    fireEvent.click(screen.getByRole('button', { name: J.NEWER }))
    const again = await screen.findByRole('button', { name: 'もう一度試す' })
    fireEvent.click(closeButton())
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await settle()
    const replies = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/100\/replies$/
    const at = w.count(replies)
    await userEvent.click(again)
    await waitMainRow(150)
    await waitFor(() => expect(w.count(replies)).toBe(at + 1))
  })
})
