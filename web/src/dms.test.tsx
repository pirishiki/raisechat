import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readMessageDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { actionButton, connect, findBox, networkDown, push, rowWith, server500, settle, type Handler, type User } from './test/editWorld.tsx'
import { changedNotice, jiroUser, makeWorld as makeChannelWorld, mk as mkChannel } from './test/editWorld.tsx'
import { browserPush, currentLocation, inertLeft, json, pending, reachableOutside, renderApp, taro } from './test/helpers.tsx'

// 「かたまり 11：DM」の画面のテスト（F-12・F-32 の Q-81・Q-88・2.2 の文、画面設計書の S-05、Q-126〜Q-133）。
// 根拠は設計書の文と、サーバーの返事の形（依頼書）だけ。画面のコードの作りには合わせていない。
//
// 場面の表（出来事 × 状況 × 結果）と、このファイルのテストの対応。
//
// 一覧の列
//   L1 DM が 0 個 → 見出し「ダイレクトメッセージ」と「+」（DM を始める）だけ。一覧の項目は出ない
//   L2 DM が複数 → サーバーの並びのまま出す（表示名の順に並べ直さない）
//   L3 相手がいない DM → 読み上げの名前が「〇〇（ワークスペースにいません）」
//   L4 開いている DM → aria-current。ほかの DM・チャンネルには付かない
//   L5 URL で DM を直接開く（一覧にまだない）→ ワークスペースを読み直して出る
//   L6 `channels`・`members` の知らせ → 読み直して、増えた DM が一覧に出る
// 「DM を始める」の窓
//   D1 「+」→ 窓が開き、見出しにフォーカス。自分は出ない。1 人 1 つのボタン
//   D2 読み込み中「読み込んでいます…」／読めない「もう一度試す」／0 人「DM を送れる人はいません。」
//   D3 押す → DM を開き、窓が閉じ、入力欄にフォーカス
//   D4 返事を待つ間 → 「開いています…」・ほかのボタンは押せない見た目と理由の文・2 回押しでも 1 回だけ
//   D5 相手がいない（開くとき）→ 理由の文・一覧を読み直す・フォーカスは見出し
//   D6 そのほかの失敗 → 決まった文。もう一度押せる
//   D7 Esc・「閉じる」→ フォーカスは「+」。Tab が窓の外へ出ない
//   D8 自分がもういない → 窓を閉じて、ワークスペースを読み直す（退出の画面）
// 札（表示名のボタン）
//   C1 開く・もう一度押すと閉じる・開いたら「メッセージを送る」にフォーカス
//   C2 自分の札は「メッセージを送る」なし
//   C3 Esc・外を押す → 閉じて、フォーカスは表示名
//   C4 「メッセージを送る」→ 「開いています…」・2 回押しでも 1 回・開けたら DM へ移って入力欄にフォーカス
//   C5 失敗 → 札の中に理由／決まった文
//   C6 自分がもういない → ワークスペースを読み直す
// DM の見出し・できること
//   H1 相手の表示名と「@〇〇」。「メンバー 〇〇 人」「チャンネルから抜ける」は出ない
//   H2 オーナーでも、ほかの人のメッセージに「削除」が出ない（チャンネルでは出る）
// 相手がいない DM
//   G1 入力欄の代わりに「この人はワークスペースにいません」。書きかけがなければ説明は出ない
//   G2 書きかけがあれば説明の文と、書き換えられない「書きかけの文」
//   G3 入力欄にフォーカスがあったら、文へ移る
//   G4 送って断られる → 文は薄いメッセージに残り、読み直してこの形になる
//   G5 相手が戻る（`members` → 読み直し）→ 入力欄に文が戻り、理由が消える。フォーカスは「枠の中なら入力欄へ・外なら動かさない」
// 退出
//   Q1 退出の画面：DM の書きかけが「〇〇さんとの DM」と読み上げ「〇〇さんとの DM の書きかけの文」で出る
//   Q2 Q-88 の枠：同上

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- 文（設計書のまま） ----

const TARGET_GONE = 'この人は、もうワークスペースにいません。'
const WAITING_REASON = '返事を待っている間は、ほかの操作はできません。'
const NO_PEOPLE = 'DM を送れる人はいません。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const PARTNER_GONE_BOX = 'この人はワークスペースにいません'
const PARTNER_GONE_SEND = 'この人はワークスペースにいません。送れませんでした。'
const DRAFT_NOTE = '書きかけの文は、この人がワークスペースに戻ると入力欄に戻ります。'
const LEFT_DRAFT_HEADING = '書きかけの文がありました。もう送れないため、要るときは、コピーしてください。'
const FRAME_TAIL = 'には、もう入っていないため、書きかけの文を送れません。要るときは、コピーしてください。'

// ---- 人・ワークスペース ----

type Person = { id: number; login_id: string; display_name: string }
type Partner = Person & { active: boolean }
type Dm = { id: number; partner: Partner }

const jiroP: Person = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const saburoP: Person = { id: 5, login_id: 'saburo', display_name: '佐藤 三郎' }
const hanakoP: Person = { id: 6, login_id: 'hanako', display_name: '高橋 花子' }

function dm(id: number, p: Person, active = true): Dm {
  return { id, partner: { ...p, active } }
}

const general = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 3 }
const designGeneral = { id: 30, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 2 }

type ApiMsg = {
  id: number
  seq: number
  user: { id: number; display_name: string; login_id: string }
  body: string
  created_at: string
  edited_at: string | null
  change_seq: number
  deleted: boolean
}

const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()

// 番号 seq のメッセージ。1 件ごとに 10 分あける（同じ人の続きで、名前が省かれないように）。
function mk(seq: number, who: Person, body: string): ApiMsg {
  return {
    id: seq,
    seq,
    user: { id: who.id, display_name: who.display_name, login_id: who.login_id },
    body,
    created_at: new Date(BASE_TIME + seq * 10 * 60_000).toISOString(),
    edited_at: null,
    change_seq: 0,
    deleted: false,
  }
}

const me: Person = taro

// ---- 偽物のサーバーの「世界」 ----

type RouteHandler = Handler

type World = ReturnType<typeof makeWorld>

function makeWorld(opts: { dms?: Dm[]; people?: Person[]; msgs?: Record<number, ApiMsg[]>; isOwner?: boolean } = {}) {
  const w = {
    dms: opts.dms ?? ([] as Dm[]),
    people: opts.people ?? [me, jiroP, saburoP],
    msgs: opts.msgs ?? ({} as Record<number, ApiMsg[]>),
    isOwner: opts.isOwner ?? false,
    detail: 'ok' as 'ok' | 'kicked' | 'left',
    // 一覧（dms）には出さないが、読める DM（相手が始めた空の DM。Q-134）。
    hiddenDms: [] as Dm[],
    // 開いたときの読み込みの返事に dm_partner を付けるか。
    sendPartner: true,
    // GET /api/workspaces の答え（入っているワークスペース）。
    workspaces: [{ id: 3, name: '開発チーム', is_owner: opts.isOwner ?? false }] as { id: number; name: string; is_owner: boolean }[],
    nextConversation: 100,
    calls: [] as { method: string; url: string; path: string; body: unknown }[],
    overrides: {} as Record<string, RouteHandler>,
    on(key: string, handler: RouteHandler): void {
      w.overrides[key] = handler
    },
    count(pattern: RegExp): number {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`)).length
    },
    callsTo(pattern: RegExp): { method: string; url: string; path: string; body: unknown }[] {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`))
    },
    partnerOf(id: number): Partner {
      const found = w.dms.find((d) => d.id === id)
      if (found === undefined) {
        throw new Error(`DM ${id} がない`)
      }
      return found.partner
    },
  }

  function detailResponse(dmsToShow: Dm[] = w.dms): Response {
    if (w.detail === 'kicked') {
      return json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
    }
    if (w.detail === 'left') {
      return json(404, { code: 'left', message: 'このワークスペースをやめました' })
    }
    return json(200, {
      workspace: { id: 3, name: '開発チーム' },
      conversations: [general],
      is_owner: w.isOwner,
      dms: dmsToShow.map((d) => ({ id: d.id, partner: { ...d.partner } })),
    })
  }

  // 何も付けない読み込みか（after・before・changed_after がない）。
  function queryText0(query: URLSearchParams): boolean {
    return [...query.keys()].length === 0
  }

  function messageRoute(method: string, conversationId: number, query: URLSearchParams, body: unknown): Response {
    const list = (w.msgs[conversationId] ??= [])
    if (method === 'POST') {
      const found = w.dms.find((d) => d.id === conversationId)
      if (found !== undefined && !found.partner.active) {
        return json(409, { code: 'dm_partner_gone', message: PARTNER_GONE_SEND })
      }
      const b = body as { body: string }
      const seq = Math.max(0, ...list.map((m) => m.seq)) + 1
      const made = mk(seq, me, b.body)
      list.push(made)
      return json(201, { message: made })
    }
    if (query.get('changed_after') !== null) {
      return json(200, { messages: [], has_more: false, last_change: 0 })
    }
    const after = query.get('after')
    const rest = after === null ? list : list.filter((m) => m.seq > Number(after))
    // 開いたときの読み込み（何も付けない GET）の返事に、DM なら相手を付ける（Q-134）。一覧にない DM（hiddenDms）だけ。
    const hidden = w.hiddenDms.find((d) => d.id === conversationId)
    const extra = hidden !== undefined && w.sendPartner && queryText0(query) ? { dm_partner: { ...hidden.partner } } : {}
    return json(200, { messages: rest, has_older: false, has_newer: false, last_change: 0, ...extra })
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const [path = '', queryText = ''] = url.split('?')
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    w.calls.push({ method, url, path, body })
    const hit = w.overrides[`${method} ${url}`] ?? w.overrides[`${method} ${path}`]
    if (hit !== undefined) {
      const answer = await hit(body, init?.signal)
      if (answer !== undefined) {
        return answer
      }
    }
    const key = `${method} ${path}`
    if (key === 'GET /api/me') {
      return json(200, { user: me })
    }
    if (key === 'GET /api/workspaces') {
      return json(200, { workspaces: w.workspaces })
    }
    if (key === 'GET /api/workspaces/3') {
      return detailResponse()
    }
    if (key === 'GET /api/workspaces/4') {
      return json(200, { workspace: { id: 4, name: 'デザイン' }, conversations: [designGeneral], is_owner: false, dms: [] })
    }
    if (key === 'GET /api/workspaces/3/people') {
      if (w.detail !== 'ok') {
        return json(404, { code: w.detail, message: 'x' })
      }
      return json(200, { people: w.people })
    }
    if (key === 'POST /api/workspaces/3/dms') {
      const userId = (body as { user_id: number }).user_id
      const person = w.people.find((p) => p.id === userId)
      if (person === undefined) {
        return json(409, { code: 'target_not_member', message: TARGET_GONE })
      }
      let made = w.dms.find((d) => d.partner.id === userId)
      if (made === undefined) {
        made = dm(w.nextConversation++, person)
        w.dms.push(made)
      }
      return json(200, { conversation_id: made.id })
    }
    const m = /^\/api\/workspaces\/\d+\/conversations\/(\d+)\/messages$/.exec(path)
    if (m !== null) {
      return messageRoute(method, Number(m[1]), new URLSearchParams(queryText), body)
    }
    throw new Error(`決めていない呼び出し: ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return w
}

// ---- 画面の手伝い ----

const PEOPLE = /^GET \/api\/workspaces\/3\/people$/
const START = /^POST \/api\/workspaces\/3\/dms$/
const DETAIL = /^GET \/api\/workspaces\/3$/

function plusButton() {
  return screen.getByRole('button', { name: 'DM を始める' })
}

async function openDialog(user: User) {
  await user.click(await screen.findByRole('button', { name: 'DM を始める' }))
  return screen.findByRole('dialog', { name: 'DM を始める' })
}

function dmNav() {
  return screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })
}

// 画面を出して、一覧が出るのを待つ。
async function open(w: World, path = '/w/3/c/7') {
  renderApp(path)
  await screen.findByRole('navigation', { name: 'ダイレクトメッセージ' })
  return w
}

function isInert(button: HTMLElement): boolean {
  return button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true'
}

// ======================================================================
// 一覧の列
// ======================================================================

describe('一覧の列（S-05・F-12）', () => {
  it('L1 DM が 0 個のとき、見出し「ダイレクトメッセージ」と「+」（DM を始める）だけ。一覧の項目は出ない', async () => {
    const w = makeWorld()
    await open(w)

    const nav = dmNav()
    expect(within(nav).getByRole('heading', { name: 'ダイレクトメッセージ' })).toBeInTheDocument()
    expect(within(nav).getByRole('button', { name: 'DM を始める' })).toHaveTextContent('+')
    expect(within(nav).queryAllByRole('link')).toHaveLength(0)
    expect(within(nav).queryAllByRole('listitem')).toHaveLength(0)
  })

  it('L2 DM は、相手の表示名で、サーバーが返した順のまま並ぶ（並べ直さない）', async () => {
    // サーバーの順は、表示名の順でも番号の順でもない。
    const w = makeWorld({ dms: [dm(22, saburoP), dm(20, jiroP), dm(21, hanakoP)] })
    await open(w)

    const names = within(dmNav())
      .getAllByRole('link')
      .map((a) => a.querySelector('.ws-dm-name')?.textContent)
    expect(names).toEqual(['佐藤 三郎', '鈴木 次郎', '高橋 花子'])
  })

  it('L3 相手がやめた・キックされた DM も出したままにし、読み上げの名前は「〇〇（ワークスペースにいません）」', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP), dm(21, saburoP, false)] })
    await open(w)

    const nav = dmNav()
    expect(within(nav).getByRole('link', { name: '鈴木 次郎' })).toBeInTheDocument()
    const gone = within(nav).getByRole('link', { name: '佐藤 三郎（ワークスペースにいません）' })
    expect(gone).toHaveAttribute('href', '/w/3/c/21')
    // いる相手の DM には、この付け足しはない。
    expect(within(nav).queryByRole('link', { name: '鈴木 次郎（ワークスペースにいません）' })).not.toBeInTheDocument()
  })

  it('L4 開いている DM だけに aria-current が付く。押すと、その DM が開く', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP), dm(21, saburoP)], msgs: { 20: [mk(1, jiroP, '次郎の DM')], 21: [mk(1, saburoP, '三郎の DM')] } })
    await open(w, '/w/3/c/20')

    const nav = dmNav()
    await screen.findByText('次郎の DM')
    expect(within(nav).getByRole('link', { name: '鈴木 次郎' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: '佐藤 三郎' })).not.toHaveAttribute('aria-current')
    // チャンネルのほうには付かない。
    expect(screen.getByRole('link', { name: /general/ })).not.toHaveAttribute('aria-current', 'page')

    await user.click(within(nav).getByRole('link', { name: '佐藤 三郎' }))

    expect(await screen.findByText('三郎の DM')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/21'))
    expect(within(nav).getByRole('link', { name: '佐藤 三郎' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: '鈴木 次郎' })).not.toHaveAttribute('aria-current')
  })

  it('L5 URL で DM を直接開いたとき、一覧にまだなければ、ワークスペースを読み直して開く（「見つかりません」にしない）', async () => {
    const w = makeWorld({ dms: [dm(25, jiroP)], msgs: { 25: [mk(1, jiroP, '直接開いた DM')] } })
    // 1 回目の読み込みの時点では、一覧にまだない（DM は一覧になく、読み直したら出る）。
    let first = true
    w.on('GET /api/workspaces/3', () => {
      if (first) {
        first = false
        return json(200, { workspace: { id: 3, name: '開発チーム' }, conversations: [general], is_owner: false, dms: [] })
      }
      return undefined
    })
    renderApp('/w/3/c/25')

    expect(await screen.findByText('直接開いた DM')).toBeInTheDocument()
    expect(within(dmNav()).getByRole('link', { name: '鈴木 次郎' })).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByText(/見つかりません/)).not.toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/25'))
    expect(w.count(DETAIL)).toBeGreaterThanOrEqual(2)
  })

  it('L6 `channels` の知らせで読み直し、増えた DM が一覧に出る。`members` の知らせでも同じ', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP)] })
    await open(w)
    await connect()
    expect(within(dmNav()).queryByRole('link', { name: '佐藤 三郎' })).not.toBeInTheDocument()

    // 別のタブで DM を始めた（本人のほかのタブへの `channels`）。
    w.dms.push(dm(21, saburoP))
    push({ type: 'channels', workspace_id: 3 })
    expect(await within(dmNav()).findByRole('link', { name: '佐藤 三郎' })).toBeInTheDocument()

    // 相手が入り直した（`members`）：読み直して、もう「いない」ではなくなる。
    w.dms.push(dm(22, hanakoP, false))
    push({ type: 'members', workspace_id: 3 })
    expect(await within(dmNav()).findByRole('link', { name: '高橋 花子（ワークスペースにいません）' })).toBeInTheDocument()
    w.partnerOf(22).active = true
    push({ type: 'members', workspace_id: 3 })
    expect(await within(dmNav()).findByRole('link', { name: '高橋 花子' })).toBeInTheDocument()
  })
})

describe('一覧にない DM を URL で開いた（F-12・Q-134）', () => {
  it('L7 返事に dm_partner があれば、「見つかりません」にせず、見出し（相手の表示名と @ID）と入力欄を出す。一覧の列には出さない', async () => {
    const w = makeWorld({ msgs: { 40: [mk(1, jiroP, '相手が始めた DM')] } })
    w.hiddenDms = [dm(40, jiroP)]
    renderApp('/w/3/c/40')

    expect(await screen.findByText('相手が始めた DM')).toBeInTheDocument()
    const heading = screen.getByRole('heading', { name: /鈴木 次郎/ })
    expect(heading).toHaveTextContent('@jiro')
    expect(screen.queryByText(/見つかりません/)).not.toBeInTheDocument()
    expect(await findBox()).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /メンバー/ })).not.toBeInTheDocument()
    // 一覧の列には出さない。
    expect(within(dmNav()).queryAllByRole('link')).toHaveLength(0)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/40'))
  })

  it('L7 dm_partner の active が false なら、入力欄の代わりに「この人はワークスペースにいません」', async () => {
    const w = makeWorld({ msgs: { 40: [mk(1, jiroP, '相手が始めた DM')] } })
    w.hiddenDms = [dm(40, jiroP, false)]
    renderApp('/w/3/c/40')

    expect(await screen.findByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /鈴木 次郎/ })).toHaveTextContent('@jiro')
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
    expect(within(dmNav()).queryAllByRole('link')).toHaveLength(0)
  })

  it('L7 返事に dm_partner がなければ、今までどおり：一覧を 1 回読み直し、まだなければ「見つかりません」', async () => {
    const w = makeWorld()
    w.hiddenDms = [dm(40, jiroP)]
    w.sendPartner = false
    renderApp('/w/3/c/40')

    expect(await screen.findByText(/見つかりません/)).toBeInTheDocument()
    expect(w.count(DETAIL)).toBe(2)
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
  })
})

// ======================================================================
// 「DM を始める」の窓
// ======================================================================

describe('「DM を始める」の窓（S-05・F-12・Q-126・Q-133）', () => {
  it('D1 「+」で窓が開き、フォーカスは見出しへ。自分は出ず、今のメンバーが 1 人 1 つのボタンで並ぶ', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)

    const dialog = await openDialog(user)

    const heading = within(dialog).getByRole('heading', { name: 'DM を始める' })
    await waitFor(() => expect(heading).toHaveFocus())
    expect(await within(dialog).findByRole('button', { name: /鈴木 次郎/ })).toHaveTextContent('@jiro')
    expect(within(dialog).getByRole('button', { name: /佐藤 三郎/ })).toHaveTextContent('@saburo')
    // 自分（山田 太郎）は出ない。
    expect(within(dialog).queryByRole('button', { name: /山田 太郎/ })).not.toBeInTheDocument()
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['鈴木 次郎 @jiro', '佐藤 三郎 @saburo', '閉じる'])
    expect(w.count(PEOPLE)).toBe(1)
  })

  it('D2 読み込み中は「読み込んでいます…」。0 人なら「DM を送れる人はいません。」', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ people: [me] })
    const waiting = pending()
    w.on('GET /api/workspaces/3/people', waiting.handler)
    await open(w)

    const dialog = await openDialog(user)
    expect(within(dialog).getByText('読み込んでいます…')).toBeInTheDocument()

    waiting.resolve(json(200, { people: [me] }))

    expect(await within(dialog).findByText(NO_PEOPLE)).toBeInTheDocument()
    expect(within(dialog).queryByText('読み込んでいます…')).not.toBeInTheDocument()
    // 自分しかいないときは、人のボタンは 1 つもない（「閉じる」だけ）。
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['閉じる'])
  })

  it('D2 読めなかったら「サーバーに届きません。…」と「もう一度試す」。押すと読み直し、読めたら一覧が出る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    let n = 0
    w.on('GET /api/workspaces/3/people', () => {
      n += 1
      return n === 1 ? networkDown(undefined) : undefined
    })
    await open(w)

    const dialog = await openDialog(user)
    expect(await within(dialog).findByText(UNREACHABLE)).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'もう一度試す' }))

    expect(await within(dialog).findByRole('button', { name: /鈴木 次郎/ })).toBeInTheDocument()
    expect(within(dialog).queryByText(UNREACHABLE)).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'もう一度試す' })).not.toBeInTheDocument()
    expect(w.count(PEOPLE)).toBe(2)
    // 押した「もう一度試す」が消えたので、フォーカスは窓の中（見出し）にある。
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(within(dialog).getByRole('heading', { name: 'DM を始める' })).toHaveFocus()
  })

  it('D3 相手を押すと、DM を開き、窓が閉じ、入力欄にフォーカスが移る（一覧にもその DM が出る）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    const dialog = await openDialog(user)

    await user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(w.callsTo(START).map((c) => c.body)).toEqual([{ user_id: 2 }])
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/100'))
    expect(await within(dmNav()).findByRole('link', { name: '鈴木 次郎' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('heading', { name: /鈴木 次郎/ })).toHaveTextContent('@jiro')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('D3 もう DM がある相手を選ぶと、新しく作らず、前の DM を開く（同じ番号）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, '前からある DM')] } })
    await open(w)
    const dialog = await openDialog(user)

    await user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))

    expect(await screen.findByText('前からある DM')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/20'))
    expect(within(dmNav()).getAllByRole('link')).toHaveLength(1)
  })

  it('D4 返事を待つ間は、押したボタンが「開いています…」になり、ほかのボタンは押せない見た目で理由の文が結び付く。2 回押しても 1 回だけ送る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    const waiting = pending()
    w.on('POST /api/workspaces/3/dms', waiting.handler)
    await open(w)
    const dialog = await openDialog(user)
    const jiroButton = await within(dialog).findByRole('button', { name: /鈴木 次郎/ })
    const saburoButton = within(dialog).getByRole('button', { name: /佐藤 三郎/ })

    await user.click(jiroButton)

    await waitFor(() => expect(jiroButton).toHaveTextContent('開いています…'))
    expect(isInert(saburoButton)).toBe(true)
    expect(saburoButton).toHaveAccessibleDescription(WAITING_REASON)
    expect(within(dialog).getByText(WAITING_REASON)).toBeInTheDocument()

    // もう一度同じボタン・ほかのボタンを押しても、送るのは 1 回だけ。
    await user.click(jiroButton)
    await user.click(saburoButton)
    expect(w.count(START)).toBe(1)

    waiting.resolve(json(200, { conversation_id: 20 }))
    w.dms.push(dm(20, jiroP))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(w.count(START)).toBe(1)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('D5 相手が、もういない（窓を開いている間にやめた）→ 理由を出し、相手の一覧を読み直す。押したボタンは消え、フォーカスは見出しへ', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    // 返事を返す前に、次郎がやめて、一覧から消えた。
    w.on('POST /api/workspaces/3/dms', () => {
      w.people = w.people.filter((p) => p.id !== 2)
      return json(409, { code: 'target_not_member', message: TARGET_GONE })
    })
    await open(w)
    const dialog = await openDialog(user)

    await user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))

    expect(await within(dialog).findByText(`鈴木 次郎（@jiro）さんとの DM を始められませんでした。${TARGET_GONE}`)).toBeInTheDocument()
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: /鈴木 次郎/ })).not.toBeInTheDocument())
    expect(within(dialog).getByRole('button', { name: /佐藤 三郎/ })).toBeInTheDocument()
    expect(w.count(PEOPLE)).toBe(2)
    // 窓は開いたまま。押したボタンが消えたので、フォーカスは窓の見出しへ移る。
    expect(screen.getByRole('dialog', { name: 'DM を始める' })).toBeInTheDocument()
    expect(within(dialog).getByRole('heading', { name: 'DM を始める' })).toHaveFocus()
    // DM は開いていない。
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('D6 届かなかったとき → 窓の中に赤い文（文面は設計書で決まっていない。ほかの操作と同じ「送れませんでした。…」でも可）。窓は開いたままで、もう一度押せる', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    let n = 0
    w.on('POST /api/workspaces/3/dms', () => {
      n += 1
      return n === 1 ? networkDown(undefined) : undefined
    })
    await open(w)
    const dialog = await openDialog(user)
    const jiroButton = await within(dialog).findByRole('button', { name: /鈴木 次郎/ })

    await user.click(jiroButton)
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument()
    expect(jiroButton).toHaveTextContent('鈴木 次郎')
    expect(isInert(jiroButton)).toBe(false)

    await user.click(jiroButton)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(w.count(START)).toBe(2)
    // 「窓が消えた」で終えず、移った DM の入力欄にフォーカスが来るまで待つ（CI の遅い機械で、移る前に終わって迷子の見張りが落とした。2026-12-11 PR #22）
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('D6 サーバーの中の失敗（500）のあとも、窓は開いたままで、もう一度押せる。前の文は、押し直したら消える', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    let n = 0
    w.on('POST /api/workspaces/3/dms', () => {
      n += 1
      return n === 1 ? server500(undefined) : undefined
    })
    await open(w)
    const dialog = await openDialog(user)
    const jiroButton = await within(dialog).findByRole('button', { name: /鈴木 次郎/ })

    await user.click(jiroButton)
    await waitFor(() => expect(within(dialog).getByRole('alert')).toBeInTheDocument())
    expect(isInert(jiroButton)).toBe(false)

    await user.click(jiroButton)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(w.count(START)).toBe(2)
    // 上と同じ（移った先の入力欄まで待つ）
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('D7 「閉じる」で閉じ、フォーカスは「+」へ戻る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    const dialog = await openDialog(user)
    await within(dialog).findByRole('button', { name: /鈴木 次郎/ })

    await user.click(within(dialog).getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(plusButton()).toHaveFocus()
    expect(w.count(START)).toBe(0)
  })

  it('D7 Esc で閉じ、フォーカスは「+」へ戻る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    const dialog = await openDialog(user)
    await within(dialog).findByRole('button', { name: /鈴木 次郎/ })

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(plusButton()).toHaveFocus()
  })

  it('D7 Tab・Shift+Tab を何度押しても、フォーカスは窓の外へ出ない', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    const dialog = await openDialog(user)
    await within(dialog).findByRole('button', { name: /鈴木 次郎/ })

    for (let i = 0; i < 8; i++) {
      await user.tab()
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
    for (let i = 0; i < 8; i++) {
      await user.tab({ shift: true })
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
  })

  it('D8 自分がもうワークスペースにいなかった（相手の一覧が 404 kicked）→ 窓を閉じて、ワークスペースを読み直す（退出の画面）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    w.detail = 'kicked'
    w.workspaces = []
    const before = w.count(DETAIL)

    // 窓は、読み込みの返事が来たらすぐ閉じるので、開くのを待たずに「+」だけ押す。
    await user.click(plusButton())

    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(w.count(DETAIL)).toBeGreaterThan(before)
  })

  it('D8 相手を押したら、自分がもういなかった（やめていた）→ 窓を閉じて、ワークスペースを読み直す', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    w.on('POST /api/workspaces/3/dms', () => {
      w.detail = 'left'
      w.workspaces = []
      return json(404, { code: 'left', message: 'このワークスペースをやめました' })
    })
    await open(w)
    const dialog = await openDialog(user)

    await user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))

    expect(await screen.findByRole('heading', { name: /をやめました/ })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('D1 窓を開いている間のフォーカスの確認：窓の外（後ろの画面）は押しても窓は開いたまま閉じない（中を押したとき）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    const dialog = await openDialog(user)
    await within(dialog).findByRole('button', { name: /鈴木 次郎/ })

    // 窓の中（見出し）を押しても、閉じない。
    await user.click(within(dialog).getByRole('heading', { name: 'DM を始める' }))

    expect(screen.getByRole('dialog', { name: 'DM を始める' })).toBeInTheDocument()
  })
})

// ======================================================================
// 札
// ======================================================================

describe('札（メンバーの名前を押したとき。S-05・Q-126）', () => {
  // 次郎・太郎のメッセージがある、チャンネル general。
  function worldWithMessages(extra: Partial<Parameters<typeof makeWorld>[0]> = {}) {
    return makeWorld({
      msgs: { 7: [mk(1, jiroP, '次郎のメッセージ'), mk(2, me, '太郎のメッセージ')] },
      ...extra,
    })
  }

  async function openCard(user: User, name = '鈴木 次郎') {
    await screen.findByText('次郎のメッセージ')
    await user.click(screen.getByRole('button', { name: `${name}さんの札を開く` }))
    return screen.findByRole('group', { name: `${name}さんの札` })
  }

  it('C1 表示名のボタン（読み上げ「〇〇さんの札を開く」）を押すと札が開く。表示名と「@〇〇」・「メッセージを送る」が出て、フォーカスは「メッセージを送る」へ。もう一度押すと閉じる', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    await open(w)

    const card = await openCard(user)

    expect(within(card).getByText('鈴木 次郎')).toBeInTheDocument()
    expect(within(card).getByText('@jiro')).toBeInTheDocument()
    const send = within(card).getByRole('button', { name: 'メッセージを送る' })
    await waitFor(() => expect(send).toHaveFocus())

    await user.click(screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' }))

    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
  })

  it('C2 自分の札には「メッセージを送る」がなく、フォーカスは札そのものへ', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    await open(w)

    const card = await openCard(user, '山田 太郎')

    expect(within(card).getByText('山田 太郎')).toBeInTheDocument()
    expect(within(card).getByText('@taro')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: /メッセージを送る/ })).not.toBeInTheDocument()
    await waitFor(() => expect(card).toHaveFocus())
  })

  it('C3 Esc で札が閉じ、フォーカスは表示名のボタンへ戻る', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    await open(w)
    await openCard(user)

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' })).toHaveFocus()
  })

  it('C3 札の外を押すと札が閉じ、フォーカスは表示名のボタンへ戻る。札の中を押したときは閉じない', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    await open(w)
    const card = await openCard(user)

    // 札の中（表示名の文字）を押しても閉じない。押しは本物のブラウザと同じ順（pointerdown → mousedown）で送る。
    fireEvent.pointerDown(within(card).getByText('@jiro'), { pointerType: 'mouse' })
    fireEvent.mouseDown(within(card).getByText('@jiro'))
    expect(screen.getByRole('group', { name: '鈴木 次郎さんの札' })).toBeInTheDocument()

    // 札の外（ページのどこか）を押す。置いた瞬間に閉じる（札は重ねて出すので、閉じても行は動かない。Q-753）。
    const nameButton = screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' })
    const focusSpy = vi.spyOn(nameButton, 'focus')
    fireEvent.pointerDown(document.body, { pointerType: 'mouse' })
    expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    // 本物のブラウザーは、何もない所の押し下げでフォーカスを外す。
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    fireEvent.pointerUp(document.body, { pointerType: 'mouse' })
    fireEvent.mouseUp(document.body)
    fireEvent.click(document.body, { detail: 1 })

    // 押し終わりに、表示名へ戻す。
    await waitFor(() => expect(nameButton).toHaveFocus())
    // 外の押しで閉じたときは、戻すフォーカスで一覧を動かさない（指のスクロールの途中で引き戻さない）。
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('C3b 札の外の入力欄を押して閉じたときは、フォーカスを入力欄に残す（表示名のボタンへ取り上げない。Q-419）', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    await open(w)
    await openCard(user)
    const box = screen.getAllByRole('textbox', { name: /メッセージ/ })[0] as HTMLElement

    await user.click(box)
    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    expect(box).toHaveFocus()
  })

  it('C3c 指で札の外に置いてスクロールになっても（pointercancel）、置いた瞬間に閉じている。表示名のボタンへ戻すフォーカスで一覧を動かさない', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    await open(w)
    await openCard(user)
    const nameButton = screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' })
    const focusSpy = vi.spyOn(nameButton, 'focus')

    fireEvent.pointerDown(document.body, { pointerType: 'touch', pointerId: 7, isPrimary: true })
    expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument()
    fireEvent.pointerCancel(document.body, { pointerType: 'touch', pointerId: 7, isPrimary: true })
    fireEvent.touchEnd(document.body)

    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('C4 「メッセージを送る」を押すと、返事を待つ間は「開いています…」（フォーカスは残る）。2 回押しても 1 回だけ。開けたら札が消えて DM へ移り、入力欄にフォーカス', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    const waiting = pending()
    w.on('POST /api/workspaces/3/dms', waiting.handler)
    await open(w)
    const card = await openCard(user)
    const send = within(card).getByRole('button', { name: 'メッセージを送る' })

    await user.click(send)

    await waitFor(() => expect(send).toHaveTextContent('開いています…'))
    expect(isInert(send)).toBe(true)
    expect(send).toHaveFocus()
    await user.click(send)
    expect(w.count(START)).toBe(1)

    w.dms.push(dm(20, jiroP))
    waiting.resolve(json(200, { conversation_id: 20 }))

    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    expect(w.callsTo(START).map((c) => c.body)).toEqual([{ user_id: 2 }])
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/20'))
    expect(await within(dmNav()).findByRole('link', { name: '鈴木 次郎' })).toHaveAttribute('aria-current', 'page')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('C5 相手が、もういない → 札の中に理由（赤い文）。札は開いたまま、DM は開かない', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    w.on('POST /api/workspaces/3/dms', () => json(409, { code: 'target_not_member', message: TARGET_GONE }))
    await open(w)
    const card = await openCard(user)

    await user.click(within(card).getByRole('button', { name: 'メッセージを送る' }))

    expect(await within(card).findByText(`鈴木 次郎（@jiro）さんとの DM を始められませんでした。${TARGET_GONE}`)).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'メッセージを送る' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('C5 そのほかの失敗（届かない）→ 札の中に赤い文（文面は設計書で決まっていない）。もう一度押せる', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    let n = 0
    w.on('POST /api/workspaces/3/dms', () => {
      n += 1
      return n === 1 ? networkDown(undefined) : undefined
    })
    await open(w)
    const card = await openCard(user)

    await user.click(within(card).getByRole('button', { name: 'メッセージを送る' }))

    expect(await within(card).findByRole('alert')).toBeInTheDocument()
    expect(isInert(within(card).getByRole('button', { name: 'メッセージを送る' }))).toBe(false)

    await user.click(within(card).getByRole('button', { name: 'メッセージを送る' }))

    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    expect(w.count(START)).toBe(2)
  })

  it('C6 自分がもうワークスペースにいなかった → ワークスペースを読み直す（退出の画面）', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    w.on('POST /api/workspaces/3/dms', () => {
      w.detail = 'kicked'
      w.workspaces = []
      return json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
    })
    await open(w)
    const card = await openCard(user)

    await user.click(within(card).getByRole('button', { name: 'メッセージを送る' }))

    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  it('C1 DM の中のメッセージでも、相手の札が開く（DM を開く入り口は、チャンネルと同じ）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, 'DM の中のメッセージ')] } })
    await open(w, '/w/3/c/20')
    await screen.findByText('DM の中のメッセージ')

    await user.click(screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' }))

    const card = await screen.findByRole('group', { name: '鈴木 次郎さんの札' })
    expect(within(card).getByRole('button', { name: 'メッセージを送る' })).toBeInTheDocument()
  })

  it('C6 札を開いたまま、同じ会話のまま画面ごと移った（通知・戻る）ら、閉じる。札の中にあったフォーカスは、メッセージの枠へ（U-05 ④・Q-335）', async () => {
    const user = userEvent.setup()
    const w = worldWithMessages()
    await open(w)
    const card = await openCard(user)
    await waitFor(() => expect(card.contains(document.activeElement)).toBe(true))

    await browserPush('/w/3/c/7')

    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    expect(document.activeElement).toBe(screen.getByRole('region', { name: '会話のメッセージ' }))
  })
})

// ======================================================================
// DM の見出し・できること
// ======================================================================

describe('DM の見出しとメッセージの操作（S-05・F-12・F-13）', () => {
  it('H1 DM を開くと、見出しに相手の表示名と「@〇〇」。「メンバー 〇〇 人」「チャンネルから抜ける」は出ない（チャンネルでは出る）', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, 'こんにちは')] } })
    await open(w, '/w/3/c/20')
    await screen.findByText('こんにちは')

    const heading = screen.getByRole('heading', { name: /鈴木 次郎/ })
    expect(heading).toHaveTextContent('鈴木 次郎')
    expect(heading).toHaveTextContent('@jiro')
    expect(screen.queryByRole('button', { name: /メンバー/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/メンバー\s*\d+\s*人/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'チャンネルから抜ける' })).not.toBeInTheDocument()
  })

  it('H1 （対照）チャンネルでは、「メンバー 〇〇 人」が出る', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP)] })
    await open(w, '/w/3/c/7')

    expect(await screen.findByText(/メンバー\s*3\s*人/)).toBeInTheDocument()
  })

  it('H2 DM では、オーナーでも、ほかの人のメッセージに「削除」が出ない。自分のメッセージには出る', async () => {
    const user = userEvent.setup()
    const w = makeWorld({
      isOwner: true,
      dms: [dm(20, jiroP)],
      msgs: { 20: [mk(1, jiroP, '相手のメッセージ'), mk(2, me, '自分のメッセージ')] },
    })
    await open(w, '/w/3/c/20')
    await screen.findByText('相手のメッセージ')

    const mine = rowWith('自分のメッセージ')
    expect(await actionButton(user, mine, '削除')).toBeInTheDocument()
    const theirs = rowWith('相手のメッセージ')
    await user.hover(theirs)
    await user.click(theirs)
    expect(within(theirs).queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
    expect(within(theirs).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
  })

  it('H2 （対照）チャンネルでは、オーナーはほかの人のメッセージを削除できる', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ isOwner: true, msgs: { 7: [mk(1, jiroP, 'チャンネルの相手のメッセージ')] } })
    await open(w, '/w/3/c/7')
    await screen.findByText('チャンネルの相手のメッセージ')

    expect(await actionButton(user, rowWith('チャンネルの相手のメッセージ'), '削除')).toBeInTheDocument()
  })

  it('H3 DM のメッセージの削除の返事を待つ間に、チャンネルへ移った。失敗は「〇〇さんとの DM のメッセージを削除できませんでした。…」で知らせの枠に出る（F-12・Q-333）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, me, '自分のメッセージ')] } })
    const waiting = pending()
    w.on('POST /api/workspaces/3/conversations/20/messages/1/delete', waiting.handler)
    await open(w, '/w/3/c/20')
    await screen.findByText('自分のメッセージ')

    await user.click(await actionButton(user, rowWith('自分のメッセージ'), '削除'))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(w.count(/\/messages\/1\/delete$/)).toBe(1))
    await browserPush('/w/3/c/7')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))

    waiting.resolve(json(500, { code: 'internal', message: '' }))
    expect(await screen.findByText('鈴木 次郎さんとの DM のメッセージを削除できませんでした。少ししてから、もう一度試してください。')).toBeInTheDocument()
  })
})

// ======================================================================
// 相手がいない DM
// ======================================================================

describe('相手がいない DM（F-12・Q-128・Q-131・画面設計書「DM の相手がいなくなった」）', () => {
  const DRAFT = '送るつもりだった文'

  it('G1 相手がいない DM を開くと、入力欄の代わりに「この人はワークスペースにいません」。過去のメッセージは読める。書きかけがなければ説明は出ない', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP, false)], msgs: { 20: [mk(1, jiroP, '前の会話')] } })
    await open(w, '/w/3/c/20')

    expect(await screen.findByText('前の会話')).toBeInTheDocument()
    expect(screen.getByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '送信' })).not.toBeInTheDocument()
    expect(screen.queryByText(DRAFT_NOTE)).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '書きかけの文' })).not.toBeInTheDocument()
  })

  it('G2 書きかけがあれば、「書きかけの文は、この人がワークスペースに戻ると入力欄に戻ります。」と、書き換えられない「書きかけの文」を出す', async () => {
    writeMessageDraft(1, 20, { body: DRAFT, pending: null })
    const w = makeWorld({ dms: [dm(20, jiroP, false)] })
    await open(w, '/w/3/c/20')

    expect(await screen.findByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    expect(screen.getByText(DRAFT_NOTE)).toBeInTheDocument()
    const box = screen.getByRole('textbox', { name: '書きかけの文' })
    expect(box).toHaveValue(DRAFT)
    expect(box).toHaveAttribute('readonly')
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
  })

  it('G3 入力欄にフォーカスがあるとき相手がいなくなったら、フォーカスは「この人はワークスペースにいません」の文へ移る', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, '前の会話')] } })
    await open(w, '/w/3/c/20')
    await connect()
    const box = await findBox()
    await user.click(box)
    expect(box).toHaveFocus()

    w.partnerOf(20).active = false
    push({ type: 'members', workspace_id: 3 })

    expect(await screen.findByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByText(PARTNER_GONE_BOX)).toHaveFocus())
  })

  it('G3 入力欄以外にフォーカスがあるときは、相手がいなくなっても、フォーカスを動かさない', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, '前の会話')] } })
    await open(w, '/w/3/c/20')
    await connect()
    await findBox()
    const plus = plusButton()
    plus.focus()
    expect(plus).toHaveFocus()

    w.partnerOf(20).active = false
    push({ type: 'members', workspace_id: 3 })

    expect(await screen.findByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    await settle()
    expect(plus).toHaveFocus()
    expect(user).toBeDefined()
  })

  it('G4 送ったら「この人はワークスペースにいません。送れませんでした。」と断られた → 文は薄いメッセージに残り、一覧を読み直して、入力欄が「この人はワークスペースにいません」に変わる', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, '前の会話')] } })
    await open(w, '/w/3/c/20')
    await screen.findByText('前の会話')
    // 画面は、まだ相手がいると思っている（知らせは来ていない）。サーバーでは、もういない。
    w.partnerOf(20).active = false
    const before = w.count(DETAIL)

    await user.type(await findBox(), DRAFT)
    await user.click(screen.getByRole('button', { name: '送信' }))

    expect(await screen.findByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    expect(w.count(DETAIL)).toBeGreaterThan(before)
    // 送った文は、消えずに薄いメッセージに残る（L-204）。入力欄がないので、「入力欄に戻す」の代わりに「本文をコピー」を出す。
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    expect(within(thin).getByText(DRAFT)).toBeInTheDocument()
    expect(within(thin).getAllByRole('button').map((b) => b.textContent)).toEqual(['もう一度送る', '本文をコピー', '取り消す'])
    // 入力欄の書きかけではないので、「入力欄に戻ります」とは言わない。
    expect(screen.queryByText(DRAFT_NOTE)).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
    expect(w.callsTo(/^POST \/api\/workspaces\/3\/conversations\/20\/messages$/)).toHaveLength(1)
  })

  it('G5 相手が戻ったら（`members` の知らせ → 読み直し）、入力欄に文が戻り、「この人はワークスペースにいません」と説明が消える。フォーカスが枠の中にあったときは、入力欄へ移る', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, '前の会話')] } })
    await open(w, '/w/3/c/20')
    await connect()
    await user.type(await findBox(), DRAFT)
    // 相手がいなくなる：フォーカスは「この人はワークスペースにいません」の文へ移る。
    w.partnerOf(20).active = false
    push({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(screen.getByText(PARTNER_GONE_BOX)).toHaveFocus())
    expect(screen.getByRole('textbox', { name: '書きかけの文' })).toHaveValue(DRAFT)

    // 相手が入り直した。
    w.partnerOf(20).active = true
    push({ type: 'members', workspace_id: 3 })

    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    expect(box).toHaveValue(DRAFT)
    expect(screen.queryByText(PARTNER_GONE_BOX)).not.toBeInTheDocument()
    expect(screen.queryByText(DRAFT_NOTE)).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '書きかけの文' })).not.toBeInTheDocument()
    await waitFor(() => expect(box).toHaveFocus())
  })

  it('G5 相手が戻ったとき、フォーカスが枠の外（ほかの所）にあったなら、動かさない', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP, false)], msgs: { 20: [mk(1, jiroP, '前の会話')] } })
    await open(w, '/w/3/c/20')
    await connect()
    expect(await screen.findByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    const plus = plusButton()
    plus.focus()

    w.partnerOf(20).active = true
    push({ type: 'members', workspace_id: 3 })

    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await settle()
    expect(box).not.toHaveFocus()
    expect(plus).toHaveFocus()
  })

  it('G5 自分のほかの DM の相手が戻っても、開いている DM の画面は変わらない（開いている DM の相手だけ見る）', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP, false), dm(21, saburoP, false)] })
    await open(w, '/w/3/c/20')
    await connect()
    expect(await screen.findByText(PARTNER_GONE_BOX)).toBeInTheDocument()

    w.partnerOf(21).active = true
    push({ type: 'members', workspace_id: 3 })

    expect(await within(dmNav()).findByRole('link', { name: '佐藤 三郎' })).toBeInTheDocument()
    expect(screen.getByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
  })
})

// ======================================================================
// 退出の画面・Q-88 の枠
// ======================================================================

describe('退出の画面と Q-88 の枠の、DM の書きかけ（F-32・Q-81・Q-88）', () => {
  const DRAFT = '次郎に送りかけた文'

  it('Q1 キックされた退出の画面に、DM の書きかけが「〇〇さんとの DM」と、読み上げ「〇〇さんとの DM の書きかけの文」で出る。チャンネルの書きかけと並ぶ', async () => {
    writeMessageDraft(1, 20, { body: DRAFT, pending: null })
    writeMessageDraft(1, 7, { body: 'チャンネルの書きかけ', pending: null })
    const w = makeWorld({ dms: [dm(20, jiroP)] })
    await open(w, '/w/3/c/7')
    await connect()

    w.detail = 'kicked'
    w.workspaces = []
    push({ type: 'members', workspace_id: 3 })

    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
    expect(await screen.findByText(LEFT_DRAFT_HEADING)).toBeInTheDocument()
    expect(screen.getByText('鈴木 次郎さんとの DM')).toBeInTheDocument()
    expect(screen.queryByText('#鈴木 次郎')).not.toBeInTheDocument()
    const dmBox = screen.getByRole('textbox', { name: '鈴木 次郎さんとの DM の書きかけの文' })
    expect(dmBox).toHaveValue(DRAFT)
    expect(dmBox).toHaveAttribute('readonly')
    // チャンネルの書きかけも、これまでどおり並ぶ。
    expect(screen.getByText('#general')).toBeInTheDocument()
    expect(screen.getByDisplayValue('チャンネルの書きかけ')).toHaveAttribute('readonly')
  })

  it('Q1 DM の書きかけだけのときも出る。「閉じる」で隠れる（書きかけは捨てない。L-192 の T11）', async () => {
    const user = userEvent.setup()
    writeMessageDraft(1, 20, { body: DRAFT, pending: null })
    const w = makeWorld({ dms: [dm(20, jiroP)] })
    await open(w, '/w/3/c/20')
    await connect()

    w.detail = 'kicked'
    w.workspaces = []
    push({ type: 'members', workspace_id: 3 })
    expect(await screen.findByRole('textbox', { name: '鈴木 次郎さんとの DM の書きかけの文' })).toHaveValue(DRAFT)

    await user.click(screen.getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByRole('textbox', { name: '鈴木 次郎さんとの DM の書きかけの文' })).not.toBeInTheDocument())
    expect(screen.queryByText(LEFT_DRAFT_HEADING)).not.toBeInTheDocument()
    expect(readMessageDraft(1, 20).body).toBe(DRAFT)
  })

  it('Q2 退出の画面を開かないまま次に開いたメインの画面（Q-88 の枠）にも、DM の書きかけが「〇〇さんとの DM」と読み上げ「〇〇さんとの DM の書きかけの文」で出る', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP)] })
    w.workspaces = [
      { id: 3, name: '開発チーム', is_owner: false },
      { id: 4, name: 'デザイン', is_owner: false },
    ]
    // 前に、開発チームを開いた（DM の相手の名前を、タブに覚えさせる）。
    renderApp('/w/3/c/7')
    await within(await screen.findByRole('navigation', { name: 'ダイレクトメッセージ' })).findByRole('link', { name: '鈴木 次郎' })
    cleanup()
    // 開発チームには、書きかけが残ったまま、画面を閉じた。そのあと、キックされた。
    writeMessageDraft(1, 20, { body: DRAFT, pending: null })
    w.workspaces = [{ id: 4, name: 'デザイン', is_owner: false }]
    w.detail = 'kicked'

    renderApp('/w/4/c/30')

    const frame = await screen.findByText(`「開発チーム」${FRAME_TAIL}`)
    expect(frame).toBeInTheDocument()
    expect(screen.getByText('鈴木 次郎さんとの DM')).toBeInTheDocument()
    const dmBox = screen.getByRole('textbox', { name: '鈴木 次郎さんとの DM の書きかけの文' })
    expect(dmBox).toHaveValue(DRAFT)
    expect(dmBox).toHaveAttribute('readonly')
    // 自分の操作で出たものではないので、フォーカスは移さない。
    expect(frame.contains(document.activeElement)).toBe(false)
  })
})

// ======================================================================
// PR 前のレビューで見つかったもの（フォーカスと、確かめの失敗）
// ======================================================================

describe('PR 前のレビューの直し（S-05・Q-134）', () => {
  it('R1 一覧にない DM を開いて書いている間に、一覧の読み直しのあとの確かめが届かなくても（通信の失敗・500）、エラーの枠にしない。入力欄・書きかけ・フォーカスはそのまま', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ msgs: { 40: [mk(1, jiroP, '相手が始めた DM')] } })
    w.hiddenDms = [dm(40, jiroP)]
    renderApp('/w/3/c/40')
    await screen.findByText('相手が始めた DM')
    await connect()
    const box = await findBox()
    await user.type(box, '書いている途中')
    const PROBE = /^GET \/api\/workspaces\/3\/conversations\/40\/messages$/

    for (const fail of [networkDown, server500]) {
      // ここからは、開いたときの形の読み込み（何も付けない GET）だけを失敗させる。続きの読み込み（?after= など）は通す。
      w.on('GET /api/workspaces/3/conversations/40/messages', (body, signal) => {
        const last = w.calls[w.calls.length - 1]
        return last !== undefined && last.url.includes('?') ? undefined : fail(body, signal)
      })
      const probes = w.count(PROBE)
      push({ type: 'channels', workspace_id: 3 })
      // 一覧を読み直して、確かめをやり直した（そして失敗した）。
      await waitFor(() => expect(w.count(PROBE)).toBeGreaterThan(probes))
      await settle()

      expect(screen.getByText('相手が始めた DM')).toBeInTheDocument()
      const still = screen.getByRole('textbox', { name: 'メッセージ' })
      expect(still).toHaveValue('書いている途中')
      expect(still).toHaveFocus()
    }
  })

  it('R2 窓から DM を開いた直後に、相手がいなくなっていた：フォーカスは「この人はワークスペースにいません」の文へ（窓が消えたまま、どこにも置かないにしない）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    // 開けた直後に、次郎がキックされた（一覧を読み直すと、相手がいない DM として出る）。
    w.on('POST /api/workspaces/3/dms', () => {
      w.dms.push(dm(20, jiroP, false))
      return json(200, { conversation_id: 20 })
    })
    const dialog = await openDialog(user)

    await user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))

    const text = await screen.findByText(PARTNER_GONE_BOX)
    await waitFor(() => expect(text).toHaveFocus())
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/20'))
  })

  it('R3 札を開いている間に、そのメッセージがほかの人に消された：札は閉じ、フォーカスはメッセージの枠へ（ページ全体に落とさない）', async () => {
    const user = userEvent.setup()
    const w = makeChannelWorld({ messages: [mkChannel(1, { user: jiroUser, body: '次郎の本文' }), mkChannel(2)] })
    renderApp('/w/3/c/7')
    await screen.findByText('次郎の本文')
    await connect()
    await user.click(screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' }))
    const card = await screen.findByRole('group', { name: '鈴木 次郎さんの札' })
    await waitFor(() => expect(within(card).getByRole('button', { name: 'メッセージを送る' })).toHaveFocus())

    w.deleteExt(1)
    push(changedNotice(w.lastChange))

    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('region', { name: '会話のメッセージ' })).toHaveFocus())
  })
  it('R4 一覧にある DM に新しいメッセージの知らせが届くと、一覧を読み直さずに、その DM を先頭へ動かす。チャンネル・ほかのワークスペースの知らせでは動かない（F-12・Q-129・Q-135）', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP), dm(21, saburoP), dm(22, hanakoP)] })
    await open(w)
    await connect()
    await settle()
    const names = () => within(dmNav()).getAllByRole('link').map((a) => a.querySelector('.ws-dm-name')?.textContent)
    const before = w.count(DETAIL)

    push({ type: 'message', workspace_id: 3, conversation_id: 22, seq: 2 })
    await waitFor(() => expect(names()).toEqual(['高橋 花子', '鈴木 次郎', '佐藤 三郎']))

    // チャンネルの知らせ・ほかのワークスペースの知らせ・もう先頭の DM の知らせでは、並びは変わらない。
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 9 })
    push({ type: 'message', workspace_id: 4, conversation_id: 21, seq: 3 })
    push({ type: 'message', workspace_id: 3, conversation_id: 22, seq: 3 })
    await settle()
    expect(names()).toEqual(['高橋 花子', '鈴木 次郎', '佐藤 三郎'])
    // 一覧は読み直していない（1 通ごとに通信を増やさない）。
    expect(w.count(DETAIL)).toBe(before)
  })

  it('R5 一覧の読み直しが出ている途中に DM の知らせが届いたら、届いた順に覚えて、答えにも当てる。読み直しは出し直さない（知らせが続いても答えが届く。前の様子の答えで古い順に戻さない。Q-135）', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP), dm(21, saburoP), dm(22, hanakoP)] })
    await open(w)
    await connect()
    await settle()
    const names = () => within(dmNav()).getAllByRole('link').map((a) => a.querySelector('.ws-dm-name')?.textContent)
    // 前の様子の答え（古い順）。
    const oldDetail = {
      workspace: { id: 3, name: '開発チーム' },
      conversations: [general],
      is_owner: false,
      dms: w.dms.map((d) => ({ id: d.id, partner: { ...d.partner } })),
    }
    const hold = pending()
    w.on('GET /api/workspaces/3', hold.handler)
    const before = w.count(DETAIL)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(w.count(DETAIL)).toBe(before + 1))

    // 答えを待つ間に、花子 → 三郎の順で新しいメッセージが届く。手元では、すぐ並べ替える。
    push({ type: 'message', workspace_id: 3, conversation_id: 22, seq: 2 })
    push({ type: 'message', workspace_id: 3, conversation_id: 21, seq: 2 })
    await waitFor(() => expect(names()).toEqual(['佐藤 三郎', '高橋 花子', '鈴木 次郎']))

    // 前の様子の答え（古い順）が、遅れて届く。届いた順を当てるので、古い順には戻らない。
    hold.resolve(json(200, oldDetail))
    await settle()
    expect(names()).toEqual(['佐藤 三郎', '高橋 花子', '鈴木 次郎'])
    // 読み直しは出し直していない（知らせのたびに出し直すと、知らせが続く間、答えが届かない）。
    expect(w.count(DETAIL)).toBe(before + 1)
  })

  it('R5b 読み直しが失敗（500）しても、知らせで並べ替えた手元の並びは、そのまま残る（Q-135）', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP), dm(21, saburoP), dm(22, hanakoP)] })
    await open(w)
    await connect()
    await settle()
    const names = () => within(dmNav()).getAllByRole('link').map((a) => a.querySelector('.ws-dm-name')?.textContent)
    const hold = pending()
    w.on('GET /api/workspaces/3', hold.handler)
    const before = w.count(DETAIL)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(w.count(DETAIL)).toBe(before + 1))

    push({ type: 'message', workspace_id: 3, conversation_id: 22, seq: 2 })
    await waitFor(() => expect(names()).toEqual(['高橋 花子', '鈴木 次郎', '佐藤 三郎']))

    hold.resolve(json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' }))
    await settle()
    expect(names()).toEqual(['高橋 花子', '鈴木 次郎', '佐藤 三郎'])
  })

  it('R6 一覧にない DM を開いていて、確かめで本当になくなった（not_found）と分かったら、「見つかりません」に変わる（通信の失敗のときだけ、DM のまま残す）', async () => {
    const w = makeWorld({ msgs: { 40: [mk(1, jiroP, '相手が始めた DM')] } })
    w.hiddenDms = [dm(40, jiroP)]
    renderApp('/w/3/c/40')
    await screen.findByText('相手が始めた DM')
    await connect()
    await settle()

    // ここからは、この DM を読めない（開いたときの形の読み込みは 404 not_found）。
    w.on('GET /api/workspaces/3/conversations/40/messages', () => {
      const last = w.calls[w.calls.length - 1]
      return last !== undefined && last.url.includes('?') ? undefined : json(404, { code: 'not_found', message: '見つかりません' })
    })
    push({ type: 'channels', workspace_id: 3 })

    expect(await screen.findByText(/見つかりません/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
  })

  it('R6b 一覧にない DM で「見つかりません」と断られたあと、一覧が読め、その DM をまた読めるなら、自分で読み直して書きかけが出る（L-194）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ msgs: { 40: [mk(1, jiroP, '相手が始めた DM')] } })
    w.hiddenDms = [dm(40, jiroP)]
    renderApp('/w/3/c/40')
    await screen.findByText('相手が始めた DM')
    await connect()
    await user.type(await findBox(), '書いている途中')
    let gone = true
    w.on('GET /api/workspaces/3/conversations/40/messages', () => (gone ? json(404, { code: 'not_found', message: '見つかりません' }) : undefined))
    push({ type: 'channels', workspace_id: 3 })
    expect(await screen.findByText(/見つかりません/)).toBeInTheDocument()

    gone = false
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(screen.queryByText(/見つかりません/)).not.toBeInTheDocument())
    expect(await findBox()).toHaveValue('書いている途中')
    // 断りは、読み直しを始めた時に消える。文は、その返事が届いてから出るので、出るまで待つ
    expect(await screen.findByText('相手が始めた DM')).toBeInTheDocument()
  })

  it('R7 札を開いた行が、前の行とまとまって名前が出なくなると、札は閉じる。そのあと名前の出る形に戻っても、札はひとりでに開かない', async () => {
    const user = userEvent.setup()
    // 次郎（1）・太郎（2）・次郎（3）が 1 分おき。3 は、前が太郎なので名前が出る。
    const w = makeChannelWorld({
      messages: [
        mkChannel(1, { user: jiroUser, body: '次郎の一つ目', time: new Date(BASE_TIME).toISOString() }),
        mkChannel(2, { body: '太郎の間', time: new Date(BASE_TIME + 60_000).toISOString() }),
        mkChannel(3, { user: jiroUser, body: '次郎の二つ目', time: new Date(BASE_TIME + 120_000).toISOString() }),
      ],
    })
    renderApp('/w/3/c/7')
    await screen.findByText('次郎の二つ目')
    await connect()
    const nameButtons = () => screen.getAllByRole('button', { name: '鈴木 次郎さんの札を開く' })
    expect(nameButtons()).toHaveLength(2)
    // 3（次郎の二つ目）の名前を押す。
    await user.click(nameButtons()[1] as HTMLElement)
    await screen.findByRole('group', { name: '鈴木 次郎さんの札' })

    // 間の太郎が消された：3 は 1 とまとまり、名前が出なくなる。札は閉じる。
    w.deleteExt(2)
    push(changedNotice(w.lastChange))
    await waitFor(() => expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument())
    await waitFor(() => expect(nameButtons()).toHaveLength(1))

    // 1 も消された：3 にまた名前が出る。札は、ひとりでには開かない。
    w.deleteExt(1)
    push(changedNotice(w.lastChange))
    await waitFor(() => expect(screen.queryByText('次郎の一つ目')).not.toBeInTheDocument())
    await settle()
    expect(nameButtons()).toHaveLength(1)
    expect(screen.queryByRole('group', { name: '鈴木 次郎さんの札' })).not.toBeInTheDocument()
  })

  it('R8 窓から新しい DM を開いたとき、一覧の読み直しの答えを待たずに、一覧にその DM が出て、入力欄にフォーカスが移る（閉じた窓のフォーカスを迷子にしない）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await open(w)
    const dialog = await openDialog(user)
    // DM を開けたあとの一覧の読み直しは、答えを止めておく（遅い通信）。
    const hold = pending()
    w.on('POST /api/workspaces/3/dms', () => {
      w.on('GET /api/workspaces/3', hold.handler)
      return json(200, { conversation_id: 20 })
    })

    await user.click(await within(dialog).findByRole('button', { name: /佐藤 三郎/ }))

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
    expect(within(dmNav()).getByRole('link', { name: '佐藤 三郎' })).toHaveAttribute('aria-current', 'page')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/20'))

    // 読み直しの答えが届いたら、サーバーの答え（この DM 入り）に置き換わる。
    w.dms.push(dm(20, saburoP))
    delete w.overrides['GET /api/workspaces/3']
    hold.resolve(json(200, {
      workspace: { id: 3, name: '開発チーム' },
      conversations: [general],
      is_owner: false,
      dms: [{ id: 20, partner: { ...saburoP, active: true } }],
    }))
    await settle()
    expect(within(dmNav()).getAllByRole('link').map((a) => a.querySelector('.ws-dm-name')?.textContent)).toEqual(['佐藤 三郎'])
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus()
  })
})

// ======================================================================
// DM のスレッド（かたまり 8 と 11 を合わせたとき。F-14「会話の本流」：返信は、チャンネルや DM の本流には出ない）
// ======================================================================

describe('DM のスレッド（F-14・画面設計書 S-05「スレッドの列の細かいところ」）', () => {
  const REPLIES = 'GET /api/workspaces/3/conversations/20/messages/1/replies'
  const thread = (parentText: string, replyText: string) => ({
    parent: { ...mk(1, jiroP, parentText), parent_id: null, reply_count: 1, last_reply_at: mk(2, jiroP, '').created_at },
    messages: [{ ...mk(2, jiroP, replyText), parent_id: 1, reply_count: 0, last_reply_at: null }],
    has_older: false,
    has_newer: false,
    last_change: 0,
  })

  it('DT1 DM の「スレッドで返信」で列が開く：見出しの下は相手の表示名（「#」なし）。オーナーでも相手の返信に「削除」は出ない。返信の入力欄がある', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ isOwner: true, dms: [dm(20, jiroP)], msgs: { 20: [mk(1, jiroP, 'DM の親')] } })
    w.on(REPLIES, () => json(200, thread('DM の親', 'DM の返信')))
    await open(w, '/w/3/c/20')
    await screen.findByText('DM の親')

    await user.click(await actionButton(user, rowWith('DM の親'), 'スレッドで返信'))

    const column = await screen.findByRole('complementary', { name: 'スレッド' })
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/20?thread=1'))
    expect(within(column).getByText('鈴木 次郎', { selector: '.ws-thread-channel' })).toBeInTheDocument()
    expect(within(column).queryByText(/#/)).not.toBeInTheDocument()
    const reply = await within(column).findByText('DM の返信')
    const replyRow = reply.closest('li')
    if (replyRow === null) {
      throw new Error('返信の行がない')
    }
    await user.hover(replyRow)
    await user.click(replyRow)
    expect(within(replyRow).queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
    expect(within(column).getByRole('textbox', { name: '返信' })).toBeInTheDocument()
  })

  it('DT2 相手がいない DM のスレッド：返信の入力欄の代わりに「この人はワークスペースにいません」', async () => {
    const w = makeWorld({ dms: [dm(20, jiroP, false)], msgs: { 20: [mk(1, jiroP, 'DM の親')] } })
    w.on(REPLIES, () => json(200, thread('DM の親', 'DM の返信')))
    await open(w, '/w/3/c/20?thread=1')

    const column = await screen.findByRole('complementary', { name: 'スレッド' })
    await within(column).findByText('DM の返信')
    expect(within(column).getByText(PARTNER_GONE_BOX)).toBeInTheDocument()
    expect(within(column).queryByRole('textbox', { name: '返信' })).not.toBeInTheDocument()
  })
})

// 後ろを暗くした窓を開いている間、後ろの画面は読み上げ・Tab・押しで届かない（inert）。閉じたら inert は残さない（U-05 ⑥・Q-336）。
describe('「DM を始める」の窓を開いている間、後ろの画面は inert（U-05 ⑥・Q-336）', () => {
  it('窓の外の文字と押せるもの（一覧の列・会話の画面）は、全部 inert の中。Esc で閉じたら inert は残らない', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ dms: [dm(20, jiroP)] })
    await open(w, '/w/3/c/7')
    const dialog = await openDialog(user)
    await within(dialog).findByText(/佐藤 三郎/)
    expect(reachableOutside(dialog)).toEqual([])

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'DM を始める' })).not.toBeInTheDocument())
    expect(inertLeft()).toBe(0)
    expect(screen.getByRole('button', { name: 'DM を始める' })).toHaveFocus()
  })
})
