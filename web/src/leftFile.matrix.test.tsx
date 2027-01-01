import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { request, setExpectedUser } from './api/client.ts'
import { leaveWorkspace } from './api/members.ts'
import { fetchWorkspace, fetchWorkspaces } from './api/workspaces.ts'
import { conversationFileNames } from './lib/attachmentUploads.ts'
import { askOrder, clearWorkspaceGone, closeWorkspaceGone, isWorkspaceGone, markWorkspaceGone, noteWorkspaceList, openWorkspaceGone, resetGoneWorkspaces } from './lib/goneWorkspaces.ts'
import { reopenUser } from './lib/tabGuard.ts'
import { expectNoFrame, frameOf, open, pressConfirmOk, SETTINGS_HANDLERS, TOKEN, type S } from './test/awayOps.tsx'
import { FakeXHR, installBrowserStubs } from './test/attachWorld.tsx'
import { currentLocation, json, pending, returnToTab } from './test/helpers.tsx'
import { connect, push, pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'

// ファイルを選ぶ窓を開いたまま画面を移り、そこでワークスペースから外された時（L-191 の問 62・問 63。Q-967・Q-968）。
// 場面は docs/matrix-failure-list.md の「問 62」「問 63」。/N3 が外されたと分かる入口、/C2 が入り直しの入口、/T1 が知らせの並び。
setupMobileSuite()
beforeEach(() => reopenUser(1))

const OTHERS = () => json(200, { workspaces: [{ id: 4, name: 'デザイン', is_owner: false }] })
const refused = (code: string) => () => json(404, { code, message: 'このワークスペースから退出になりました' })
const DETAIL = 'GET /api/workspaces/3'
const LIST = 'GET /api/workspaces'
const lateText = (...names: string[]) => `選んだファイル（${names.join('、')}）は、「開発チーム」から退出になったため、添付していません。入り直しているときは、その会話を開いて、もう一度選んでください。`

type W = { s: S; input: HTMLInputElement; detail: () => Response; list: () => Response }
// 会話 7 でファイルを選ぶ窓を開いておく。
async function world(path = '/w/3/c/7'): Promise<W> {
  const s = open(path, {
    world: { owner: true },
    handlers: {
      ...SETTINGS_HANDLERS(),
      [`GET /api/invites/${TOKEN}`]: () => json(200, { workspace_name: '営業', status: 'joinable' }),
    },
  })
  await screen.findAllByRole('button', { name: 'ファイルを添付' })
  await settleFor(60)
  const detail = (await (await fetch('/api/workspaces/3')).json()) as unknown
  const list = (await (await fetch('/api/workspaces')).json()) as unknown
  const input = await openPicker(s)
  return { s, input, detail: () => json(200, detail), list: () => json(200, list) }
}
async function openPicker(s: S): Promise<HTMLInputElement> {
  const button = (await screen.findAllByRole('button', { name: 'ファイルを添付' }))[0] as HTMLElement
  await s.user.click(button)
  return button.parentElement?.querySelector('input[type="file"]') as HTMLInputElement
}
async function choose(input: HTMLInputElement, ...names: string[]) {
  Object.defineProperty(input, 'files', { configurable: true, value: names.map((n) => new File(['a'], n, { type: 'image/png' })) })
  act(() => void fireEvent.change(input))
  await settleFor(80)
}
const notices = () => [...(frameOf()?.querySelectorAll('.away-notice') ?? [])].map((n) => (n.textContent ?? '').replace('閉じる', '').trim())
const attached = () => conversationFileNames(1, 7)
// 選んだファイルを入れず、知らせる。
async function refusedToAttach(w: W) {
  await choose(w.input, 'a.png')
  expect(attached()).toEqual([])
  expect(notices()).toEqual([lateText('a.png')])
}
async function attaches(w: W) {
  await choose(w.input, 'a.png')
  expect(attached()).toEqual(['a.png'])
  expect(notices()).toEqual([])
}
// 外された（サーバーの側）。画面はまだ知らない。
function kicked(w: W, code = 'kicked') {
  w.s.on(DETAIL, refused(code))
  w.s.on(LIST, OTHERS)
}
const rejoined = (w: W) => { w.s.on(DETAIL, w.detail); w.s.on(LIST, w.list) }
// その読み込みだけを止める（ほかの入口で気づいたことにしない）。
const block = (w: W, key: string) => w.s.on(key, () => new Promise<Response>(() => undefined))

describe('問 63 外されたと分かる入口：どこで分かっても、ファイルを入れずに知らせる', () => {
  const back = async () => { await returnToTab(); await settleFor(150) }
  const SCREENS: [string, string, string][] = [
    ['N1', '会話の画面（ほかの会話へ移ったあと）', '/w/3/c/8'],
    ['N2', '設定の画面', '/w/3/settings'],
    ['N3', '検索の画面', '/w/3/search?q=a'],
    ['N4', 'ほかのワークスペース', '/w/4'],
    ['N5', '自分の画面', '/me'],
    ['N6', 'ワークスペースを作る画面', '/workspaces/new'],
    ['N7', '招待の画面（ログインしている人）', `/invite/${TOKEN}`],
    ['N8', '「見つかりません」の画面', '/nai'],
  ]
  for (const [id, name, to] of SCREENS) {
    it(`${name}：キックされた /${id}`, async () => {
      const w = await world()
      await pushTo(to)
      await settleFor(100)
      kicked(w)
      await back()
      await refusedToAttach(w)
    }, 20000)
    it(`${name}：外されていない時は、今までどおり、開いた会話の書きかけに入れる（Q-329） /${id}`, async () => {
      const w = await world()
      await pushTo(to)
      await settleFor(100)
      await back()
      await attaches(w)
    }, 20000)
  }
  it('設定の画面：ほかのタブでやめた（left） /N2', async () => {
    const w = await world()
    await pushTo('/w/3/settings')
    kicked(w, 'left')
    block(w, LIST)
    await back()
    await refusedToAttach(w)
  })
  it('設定の画面：知らせ（members）で分かった /N2', async () => {
    const w = await world()
    await pushTo('/w/3/settings')
    await settleFor(60)
    await connect()
    kicked(w)
    block(w, LIST)
    act(() => push({ type: 'members', workspace_id: 3 }))
    await screen.findByRole('heading', { name: /退出になりました/ }, { timeout: 5000 })
    await refusedToAttach(w)
  }, 20000)
  it('設定の画面：「見つかりません」（ワークスペースごとない） /N9', async () => {
    const w = await world()
    await pushTo('/w/3/settings')
    w.s.on(DETAIL, refused('not_found'))
    block(w, LIST)
    await back()
    await refusedToAttach(w)
  })
  it('設定の画面：操作が「退出になりました」で断られた（読み直しの返事はまだ） /N10', async () => {
    const w = await world()
    await pushTo('/w/3/settings')
    const make = await screen.findByRole('button', { name: '新しいリンクを作る' })
    block(w, LIST)
    block(w, DETAIL)
    w.s.on('POST /api/workspaces/3/invites', refused('kicked'))
    await w.s.user.click(make)
    await settleFor(80)
    await choose(w.input, 'a.png')
    expect(attached()).toEqual([])
    // 作れなかった文も、枠に並ぶ（L-203 の K24）。
    expect(notices()).toEqual(['『開発チーム』の招待リンクを作れませんでした。このワークスペースから退出になりました', lateText('a.png')])
  })
  it('自分の画面：自分で「やめる」（一覧の読み直しの返事はまだ） /N11', async () => {
    const w = await world('/w/4/c/30')
    // オーナーでないワークスペース 4 の会話で窓を開いた。
    w.s.on(LIST, OTHERS)
    await pushTo('/me')
    await returnToTab()
    await screen.findByRole('heading', { name: '自分の設定' })
    w.s.on('POST /api/workspaces/4/leave', () => new Response(null, { status: 204 }))
    await w.s.user.click(await waitFor(() => within(document.querySelector('main li[data-workspace-id="4"]') as HTMLElement).getByRole('button', { name: 'やめる' })))
    block(w, LIST)
    await pressConfirmOk(w.s, 'デザイン をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。', 'キャンセル')
    await settleFor(80)
    await choose(w.input, 'a.png')
    expect(conversationFileNames(1, 30)).toEqual([])
    expect(notices().join()).toContain('退出になったため、添付していません')
  }, 20000)
})

describe('問 63 入り直した：印が残らず、また入る', () => {
  // 設定の画面で外されたと分かったあと、入り直して、もう一度どこかで分かる。
  async function goneThenRejoined(w: W) {
    await pushTo('/w/3/settings')
    kicked(w)
    await returnToTab()
    await screen.findByRole('heading', { name: /退出になりました/ })
    await waitFor(() => expect(isWorkspaceGone(1, 3)).toBe(true))
    rejoined(w)
  }
  it('会話の画面を開いた /C1', async () => {
    const w = await world()
    await goneThenRejoined(w)
    await pushTo('/w/3/c/8')
    await settleFor(150)
    await attaches(w)
  })
  it('設定の画面が、またオーナーとして出た /C2', async () => {
    const w = await world()
    await goneThenRejoined(w)
    await pushTo('/me')
    await pushTo('/w/3/settings')
    await screen.findByRole('button', { name: '新しいリンクを作る' })
    await pushTo('/me')
    await attaches(w)
  })
  it('設定の画面を、オーナーでない人として開いた（「見つかりません」でも、メンバーではある） /C3', async () => {
    const w = await world()
    await goneThenRejoined(w)
    const detail = (await w.detail().json()) as object
    w.s.on(DETAIL, () => json(200, { ...detail, is_owner: false }))
    await pushTo('/me')
    await pushTo('/w/3/settings')
    await settleFor(150)
    expect(document.body.textContent).toContain('見つかりません')
    await attaches(w)
  })
  it('自分の画面で、一覧にまた出た /C4', async () => {
    const w = await world()
    await goneThenRejoined(w)
    await pushTo('/me')
    await returnToTab()
    await settleFor(150)
    await attaches(w)
  })
})

describe('問 63 答えが前後して届く', () => {
  it('外される前に聞いた一覧（まだ入っている）が、外されたと分かったあとに届いても、印は外れない /O1', async () => {
    const w = await world()
    await pushTo('/w/3/settings')
    await settleFor(60)
    const old = pending()
    w.s.on(LIST, old.handler)
    w.s.on(DETAIL, refused('kicked'))
    await returnToTab()
    await screen.findByRole('heading', { name: /退出になりました/ })
    await act(async () => old.resolve(w.list()))
    await settleFor(60)
    await refusedToAttach(w)
  })
  it('印だけのテスト：外されたという答えは、いつ聞いた物でも印を付け、入っているという答えは、そのあとに聞いた物だけが外す /O2', () => {
    resetGoneWorkspaces()
    const early = askOrder()
    clearWorkspaceGone(1, 3, askOrder())
    const late = askOrder()
    noteWorkspaceList(1, [], early) // 先に聞いた一覧に、ない。どちらが新しいかは分からないので、外されたと見る
    expect(isWorkspaceGone(1, 3)).toBe(true)
    clearWorkspaceGone(1, 3, late) // 外されたと分かる前に聞いた答え
    expect(isWorkspaceGone(1, 3)).toBe(true)
    noteWorkspaceList(1, [3, 4], askOrder())
    expect(isWorkspaceGone(1, 3)).toBe(false)
  })
  it('印だけのテスト：見たことのないワークスペース・ほかの人の分には、一覧で印を付けない /O3', () => {
    resetGoneWorkspaces()
    clearWorkspaceGone(1, 3)
    clearWorkspaceGone(2, 3)
    noteWorkspaceList(1, [], askOrder())
    expect([isWorkspaceGone(1, 3), isWorkspaceGone(2, 3), isWorkspaceGone(1, 9)]).toEqual([true, false, false])
  })
  it('印だけのテスト：「閉じる」の印は、一覧や読み込みでは外れず、打てる画面が出た時だけ外れる（L-192 の T20） /O4', () => {
    resetGoneWorkspaces()
    markWorkspaceGone(1, 3)
    closeWorkspaceGone(1, 3)
    noteWorkspaceList(1, [3], askOrder())
    clearWorkspaceGone(1, 3)
    expect(isWorkspaceGone(1, 3)).toBe(true)
    openWorkspaceGone(1, 3)
    expect(isWorkspaceGone(1, 3)).toBe(false)
  })
})

describe('問 63 断りの返事は、聞いた時の人・聞いた順で見る', () => {
  // 聞いてから返事までの間に、何かが起きる。
  async function during(run: () => void) {
    resetGoneWorkspaces()
    const p = pending()
    vi.stubGlobal('fetch', vi.fn(p.handler as () => Promise<Response>))
    setExpectedUser(1)
    try {
      const asked = request('POST', '/api/workspaces/3/dms', {})
      run()
      p.resolve(refused('kicked')())
      await asked
    } finally {
      setExpectedUser(null)
    }
  }
  it('断られるだけなら、印が付く /O5', async () => {
    await during(() => undefined)
    expect(isWorkspaceGone(1, 3)).toBe(true)
  })
  // 断りと「入っている」の答えのどちらが新しいかは、画面からは分からない（O8 と同じ形）。外されたと見て、次に聞いた答えで直す。
  it('外されていた時の断りが、入り直して読めたあとに届いた：印が付き、次に聞いた答えで外れる /O6', async () => {
    await during(() => clearWorkspaceGone(1, 3))
    expect(isWorkspaceGone(1, 3)).toBe(true)
    clearWorkspaceGone(1, 3)
    expect(isWorkspaceGone(1, 3)).toBe(false)
  })
  it('返事を待つ間に別の人に替わった：前の人の断りで、新しい人に印を付けない /O7', async () => {
    await during(() => setExpectedUser(2))
    expect([isWorkspaceGone(1, 3), isWorkspaceGone(2, 3)]).toEqual([true, false])
  })
})

// ---- 出来事の順番を混ぜる ----

// サーバーの本当の様子（入っている・いない）を変えながら、聞く・サーバーが答えを決める・答えが届く、を全部の順に並べる。
describe('問 63 出来事の順番を混ぜる', () => {
  type Kind = 'op' | 'list' | 'detail'
  type Step = 'server' | `${'ask' | 'decide' | 'arrive'}${number}`
  const NEXT = { ask: 'decide', decide: 'arrive' } as const
  function orders(n: number, server: number): Step[][] {
    const out: Step[][] = []
    const go = (done: Step[], ready: Step[], left: number) => {
      if (ready.length === 0 && left === 0) { out.push(done); return }
      if (left > 0) go([...done, 'server'], ready, left - 1)
      for (const step of ready) {
        const [, what, i] = /^(\D+)(\d)$/.exec(step) as unknown as [string, 'ask' | 'decide' | 'arrive', string]
        go([...done, step], [...ready.filter((s) => s !== step), ...(what === 'arrive' ? [] : [`${NEXT[what]}${Number(i)}` as Step])], left)
      }
    }
    go([], Array.from({ length: n }, (_, i) => `ask${i}` as Step), server)
    return out
  }
  const ASK: Record<Kind, () => Promise<unknown>> = {
    op: () => request('POST', '/api/workspaces/3/dms', {}), list: () => fetchWorkspaces(), detail: () => fetchWorkspace(3),
  }
  const answer = (kind: Kind, member: boolean): Response => {
    if (kind === 'list') return json(200, { workspaces: member ? [{ id: 3, name: '開発チーム', is_owner: false }] : [] })
    if (!member) return refused('kicked')()
    return kind === 'op' ? json(200, {}) : json(200, { workspace: { id: 3, name: '開発チーム' }, conversations: [], dms: [], is_owner: false })
  }
  // 1 通りを流し、届くたびに守ることを見る。破れたら、その順番を返す。
  async function play(kinds: Kind[], steps: Step[]): Promise<string | null> {
    resetGoneWorkspaces()
    clearWorkspaceGone(1, 3)
    const waiting: ((r: Response) => void)[] = []
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => waiting.push(resolve)))
    let member = true
    let kickedAt = -1
    let goneArrived = -1
    let expected = false
    const asked: { at: number; send: (r: Response) => void; end: Promise<unknown> }[] = []
    const decided: { member: boolean; at: number }[] = []
    for (const [at, step] of steps.entries()) {
      const i = Number(step.at(-1))
      if (step === 'server') {
        member = !member
        if (!member) kickedAt = at
      } else if (step.startsWith('ask')) {
        const end = ASK[kinds[i] as Kind]()
        asked[i] = { at, send: waiting.at(-1) as (r: Response) => void, end }
      } else if (step.startsWith('decide')) {
        decided[i] = { member, at }
      } else {
        const d = decided[i] as { member: boolean; at: number }
        const a = asked[i] as (typeof asked)[number]
        a.send(answer(kinds[i] as Kind, d.member))
        await a.end
        if (!d.member) { goneArrived = at; expected = true }
        else if (kinds[i] !== 'op' && a.at > goneArrived) expected = false
        const shown = isWorkspaceGone(1, 3)
        const told = `${kinds.join()} ${steps.slice(0, at + 1).join(' ')}`
        // 決まりそのもの。
        if (shown !== expected) return `決まりとちがう（印=${shown}）：${told}`
        // 守ること：今も外されていて、その断りがもう届いているのに、印がない（ファイルが黙って書きかけに入る）ことはない。
        if (!member && !shown && decided.some((x, k) => !x.member && x.at > kickedAt && steps.indexOf(`arrive${k}`) <= at)) return `黙って入る：${told}`
        // 守ること：入り直したあと、最後の断りよりあとに聞いた「入っている」が届けば、印は残らない。
        if (member && shown && d.member && kinds[i] !== 'op' && a.at > goneArrived) return `印が残る：${told}`
      }
    }
    return null
  }
  const KINDS: Kind[] = ['op', 'list', 'detail']
  const PAIRS = KINDS.flatMap((a, i) => KINDS.slice(i).map((b): Kind[] => [a, b]))
  for (const [server, name] of [[1, 'キック'], [2, 'キック → 入り直し'], [3, 'キック → 入り直し → キック']] as const)
    it(`${name}：2 つの頼みの全部の順 /M${server}`, async () => {
      setExpectedUser(1)
      const bad: string[] = []
      const all = orders(2, server)
      try {
        for (const kinds of PAIRS) for (const steps of all) {
          const found = await play(kinds, steps)
          if (found !== null) bad.push(found)
        }
      } finally {
        setExpectedUser(null)
      }
      expect(all.length).toBe([0, 140, 560, 1680][server])
      expect({ 数: bad.length, 例: bad.slice(0, 3) }).toEqual({ 数: 0, 例: [] })
    }, 120000)
})

describe('問 63 レビューで足した入口', () => {
  it('先に聞いた送信の断りが、あとに聞いた（外される前に決まった）一覧・読み込みに負けない /O8', async () => {
    resetGoneWorkspaces()
    clearWorkspaceGone(1, 3)
    const waiting: ((r: Response) => void)[] = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => waiting.push(resolve))))
    setExpectedUser(1)
    try {
      const send = request('POST', '/api/workspaces/3/dms', {})
      const read = fetchWorkspaces()
      waiting[1]?.(json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: false }] }))
      await read
      waiting[0]?.(refused('kicked')())
      await send
    } finally {
      setExpectedUser(null)
    }
    expect(isWorkspaceGone(1, 3)).toBe(true)
  })
  it('やめた返事が届かず、招待で入り直したあとに、同じ「やめる」が成功扱いで届いた：次の一覧で外れる /O9', async () => {
    resetGoneWorkspaces()
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url.endsWith('/leave') ? new Response(null, { status: 204 }) : json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: false }] })))
    setExpectedUser(1)
    try {
      await leaveWorkspace(3, 'k'.repeat(36))
      expect(isWorkspaceGone(1, 3)).toBe(true)
      await fetchWorkspaces()
      expect(isWorkspaceGone(1, 3)).toBe(false)
    } finally {
      setExpectedUser(null)
    }
  })
  // 会話 7 でファイルを 1 つ選んで送り始め、自分の画面へ移る。ほかの読み込みは止めて、アップロードの返事だけで分かる形にする。
  async function uploading(): Promise<{ w: W; x: FakeXHR }> {
    const w = await world()
    installBrowserStubs()
    await choose(w.input, 'a.png')
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    // もう 1 つ選ぶために、窓を開いたままにする。
    await pushTo('/me')
    block(w, LIST)
    block(w, DETAIL)
    return { w, x: FakeXHR.instances[0] as FakeXHR }
  }
  async function secondRefused(w: W) {
    await settleFor(60)
    await choose(w.input, 'b.png')
    // 先に選んだ a.png は「もう一度」のある失敗として名前が残る（PR 1-1 の決まり。黙って消さない）。あとの b.png は入らない（Q-968）。
    expect(attached()).toEqual(['a.png'])
    expect(notices()).toEqual([lateText('b.png')])
  }
  it('アップロードの返事が「退出になりました」 /N12', async () => {
    const { w, x } = await uploading()
    x.respond(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
    await secondRefused(w)
  })
  it('アップロードが届かず、理由の聞き直しが「退出になりました」 /N13', async () => {
    const { w, x } = await uploading()
    w.s.on('POST /api/workspaces/3/conversations/7/attachments', refused('kicked'))
    x.networkError()
    await waitFor(() => expect(w.s.count(/conversations\/7\/attachments\?name=probe/)).toBe(1))
    await secondRefused(w)
  })
  it('ほかのワークスペースの画面が、残った書きかけを確かめた（left-drafts） /N14', async () => {
    const w = await world()
    await w.s.user.type(document.querySelector('textarea') as HTMLElement, '書きかけ')
    await settleFor(400)
    await pushTo('/w/4')
    await settleFor(100)
    // 一覧からは付かない形（開いたことを、まだ覚えていない）にして、確かめの返事だけで分かることを見る。
    resetGoneWorkspaces()
    kicked(w)
    await returnToTab()
    await screen.findByText(/には、もう入っていないため、書きかけを送れません/)
    await choose(w.input, 'a.png')
    expect(attached()).toEqual([])
    expect(notices()).toEqual([lateText('a.png')])
  })
  it('招待で入り直した直後：開いた会話でも、前から開いていた窓でも、ファイルを選べる /C5', async () => {
    const w = await world()
    await pushTo('/w/3/settings')
    kicked(w)
    await returnToTab()
    await screen.findByRole('heading', { name: /退出になりました/ })
    await waitFor(() => expect(isWorkspaceGone(1, 3)).toBe(true))
    rejoined(w)
    // 参加のあと、一覧は読み直されない（画面が足すだけ）。
    block(w, LIST)
    w.s.on(`POST /api/invites/${TOKEN}/join`, () => json(200, { workspace: { id: 3, name: '開発チーム' }, general_conversation_id: 7 }))
    await pushTo(`/invite/${TOKEN}`)
    await w.s.user.click(await screen.findByRole('button', { name: /参加する/ }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/7/))
    await screen.findAllByRole('button', { name: 'ファイルを添付' })
    await settleFor(100)
    await choose(w.input, 'a.png')
    await choose(await openPicker(w.s), 'b.png')
    expect(attached()).toEqual(['a.png', 'b.png'])
    expect(notices()).toEqual([])
  })
})

describe('問 62 知らせは 1 回ごとに 1 つずつ並ぶ', () => {
  async function twice(...second: string[]): Promise<W> {
    const w = await world()
    kicked(w)
    await returnToTab()
    await screen.findByRole('heading', { name: /退出になりました/ })
    await settleFor(60)
    await choose(w.input, 'a.png')
    await choose(w.input, ...second)
    return w
  }
  const closers = () => within(frameOf() as HTMLElement).getAllByRole('button', { name: '閉じる' })
  const onHeading = () => document.activeElement?.matches('h1, h2, main') === true
  it('2 回選ぶと、選んだ順に 2 つ並ぶ /T1', async () => {
    await twice('b.png')
    expect(notices()).toEqual([lateText('a.png'), lateText('b.png')])
  })
  it('1 つ目を閉じても、2 つ目が残る。フォーカスは見出しへ /T2', async () => {
    const w = await twice('b.png')
    await w.s.user.click(closers()[0] as HTMLElement)
    expect(notices()).toEqual([lateText('b.png')])
    expect(onHeading()).toBe(true)
    await settleFor(600)
    await w.s.user.click(closers()[0] as HTMLElement)
    expect(notices()).toEqual([])
    expect(onHeading()).toBe(true)
  })
  it('2 つ目を閉じても、1 つ目が残る。フォーカスは見出しへ /T3', async () => {
    const w = await twice('b.png')
    await w.s.user.click(closers()[1] as HTMLElement)
    expect(notices()).toEqual([lateText('a.png')])
    expect(onHeading()).toBe(true)
  })
  it('同じ名前のファイルを 2 回：同じ文が 2 つ並び、閉じると 1 つだけ減る /T4', async () => {
    const w = await twice('a.png')
    expect(notices()).toEqual([lateText('a.png'), lateText('a.png')])
    await w.s.user.click(closers()[0] as HTMLElement)
    expect(notices()).toEqual([lateText('a.png')])
  })
  it('1 つ目を閉じてから、もう一度選ぶと、また出る /T5', async () => {
    const w = await twice('b.png')
    await w.s.user.click(closers()[0] as HTMLElement)
    await choose(w.input, 'a.png')
    expect(notices()).toEqual([lateText('b.png'), lateText('a.png')])
  })
  it('足された時、フォーカスは動かない /T6', async () => {
    const w = await twice('b.png')
    const button = closers()[0] as HTMLElement
    act(() => button.focus())
    await choose(w.input, 'c.png')
    expect(notices()).toHaveLength(3)
    expect(document.activeElement).toBe(button)
  })
  it('画面を移っても残り、ログアウトすると消える /T7', async () => {
    const w = await twice('b.png')
    await pushTo('/me')
    expect(notices()).toHaveLength(2)
    w.s.on('POST /api/logout', () => new Response(null, { status: 204 }))
    await w.s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await expectNoFrame()
  })
})
