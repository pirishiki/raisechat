import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, json, returnToTab } from './test/helpers.tsx'
import { freezeNow, freezeWhen } from './test/frozenOpen.ts'
import {
  begin,
  browserBack,
  connect,
  gate,
  jiro,
  lastAction,
  listLink,
  mk,
  mustBackToList,
  notFound404,
  push,
  reloadWith,
  renderMobile,
  routerOf,
  setupMobileSuite,
  settleFor,
  waitKind,
  wsItem,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'
import { keepThisTab } from './test/mirrorHistory.ts'
import { makeProfileWorld, nameBox, profile, replaceName, saveButton, section, T, waitLoaded } from './test/profileWorld.tsx'
import { renderApp } from './test/helpers.tsx'
import { simulateLogoutInOtherTab } from './test/helpers.tsx'
import userEvent from '@testing-library/user-event'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト（4.8 のうち、まだテストがなかったマス）。
// 根拠は、画面設計書の「4.8 組み合わせの表」の次の 2 つだけ（作りのコードは読んでいない）：
//   ・「スレッドの親が消えた／2 回押し／返事が遅れて届く」の表（33 行 × 3 列）のうち、既存のテストにないマス
//   ・「時間で変わるもの」の表のうち、既存のテストにないマス
// 参照した決まり：画面設計書 S-03〜S-08・1 章・2 章・4.1〜4.7、機能定義書 C-01〜C-12・U-01〜U-09・F-21・F-24・F-31・A-02、要件定義書 Q-299〜Q-329。
// テストの名前は「（行の名前） × （列の名前）：（マスの文の要点）」。1 マス 1 本（1 つのマスに動きが複数あるときは 1 つずつ）。
// 「（起きない：…）」のマスは、ファイルの最後に、コメントで理由を 1 行ずつ書いた。

setupMobileSuite()

const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))
const E0 = '/w/3/c/7'
const KEY_100 = 'GET /api/workspaces/3/conversations/100/messages'

// ---- 手伝い ----

// 2 回押し：画面が変わる前に、続けて 2 回押す（同じ act の中。1 回目の結果が画面に出る前に 2 回目が届く）。
function pressTwice(el: HTMLElement) {
  act(() => {
    fireEvent.click(el)
    fireEvent.click(el)
  })
}

// 行き先に着いて、少し待っても、そこから動かない。
async function staysAt(path: string) {
  await loc(path)
  await settleFor(120)
  await loc(path)
}

// 移り方の記録（履歴に足した回数 PUSH を数える）。2 回押しで、履歴に同じ行き先が 2 つ積まれていないかを、直接見る。
function watchNav() {
  const log: string[] = []
  routerOf().subscribe((state) => {
    log.push(`${state.historyAction} ${state.location.pathname}${state.location.search}`)
  })
  return {
    log,
    pushes: () => log.filter((l) => l.startsWith('PUSH ')).length,
    replaces: () => log.filter((l) => l.startsWith('REPLACE ')).length,
  }
}

// 呼び出しの記録つきで、一部の呼び出しだけを自分で答える fetch に差しかえる（答えなければ、元の偽物のサーバーに任せる）。
type Hook = (key: string, url: string, body: unknown) => Response | Promise<Response> | undefined
function hook(fn: Hook) {
  const inner = globalThis.fetch
  const log: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const url = String(input)
      const key = `${method} ${url.split('?')[0]}`
      log.push(`${method} ${url}`)
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
      const hit = fn(key, url, body)
      return hit !== undefined ? hit : inner(input, init)
    }),
  )
  return { count: (re: RegExp) => log.filter((l) => re.test(l)).length }
}

const unauthenticated = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
const networkDown = () => Promise.reject(new TypeError('Failed to fetch'))

// 1 回目は first、2 回目からは second。
function firstThen(first: () => Response | Promise<Response>, second: () => Response | Promise<Response>) {
  let n = 0
  return () => (++n === 1 ? first() : second())
}

// 会話を読み込んでいる途中で「←」を押したあと、返事が届いても、既読にしない・フォーカスを動かさない（4.5）。
async function leaveBeforeReply(s: Scene, conv: number, row: () => HTMLElement, release: () => void) {
  await s.user.click(await waitFor(() => mustBackToList()))
  await loc('/w/3')
  await waitKind('list')
  act(() => row().focus())
  release()
  await settleFor(150)
  expect(s.mw.w.reads(conv)).toEqual([])
  expect(row()).toHaveFocus()
  await waitKind('list')
}

// 確かめの返事を止めたまま「←」で離れ、そのあとに返事を届ける。画面（一覧のまま）は変わらない。
async function leaveThenAnswer(s: Scene, release: () => void) {
  await s.user.click(await waitFor(() => mustBackToList()))
  await loc('/w/3')
  await waitKind('list')
  release()
  await settleFor(150)
  await loc('/w/3')
  await waitKind('list')
}

// ---- 場面を作る（行ごと） ----

// 入っていないパブリックの会話（会話 10 の lounge）。
async function openLounge(from: 'list' | 'other', o: { prepare?: (mw: MobileWorld) => void } = {}): Promise<Scene> {
  if (from === 'list') {
    const s = begin([E0, '/w/3'], { index: 1, prepare: o.prepare })
    await waitKind('list')
    await s.user.click(listLink('lounge'))
    await loc('/w/3/c/10')
    await waitKind('conversation')
    return s
  }
  const s = begin([E0, '/w/3/c/10'], { index: 1, prepare: o.prepare })
  await waitKind('conversation')
  return s
}

const joinButton = () => screen.findByRole('button', { name: '参加する' })

// 「参加する」の返事を止める（止めたあと open で、参加できた返事を返す。参加したことにして、一覧の表も直す）。
function holdJoin10(mw: MobileWorld) {
  const g = gate()
  const h = hook((key) => {
    if (key === 'POST /api/workspaces/3/conversations/10/join') {
      return (async () => {
        await g.promise
        const lounge = mw.w.channels.find((c) => c.id === 10)
        if (lounge !== undefined) {
          lounge.joined = true
        }
        return json(200, { already_member: false })
      })()
    }
    return undefined
  })
  return { g, h }
}

// ---- 設定（S-07）：オーナーと、メンバーの一覧 ----

const taroM = { id: 1, login_id: 'taro', display_name: '山田 太郎', is_owner: true }
const jiroM = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false }
const NOT_OWNER_ANY_MORE = 'オーナーではなくなったため、この画面は使えません。'
const GAVE = '「開発チーム」のオーナーを鈴木 次郎さんに譲りました。この画面は、オーナーだけが使えます。'

// 設定の画面（オーナー）を、一覧から来た形（履歴：一覧 → 設定）で出す。譲る操作をテストの世界に持たせる。
async function openSettingsAsOwner(o: { holdOwnerPost?: boolean } = {}) {
  const ownerGate = gate()
  let hh: ReturnType<typeof hook> | null = null
  const s = begin([E0, '/w/3'], {
    index: 1,
    world: { owner: true },
    prepare: (mw) => {
      let members = [taroM, jiroM]
      hh = hook((key) => {
        if (key === 'GET /api/workspaces/3/members') {
          return mw.owner ? json(200, { members }) : json(403, { code: 'not_owner', message: 'オーナーではないため、できません。' })
        }
        if (key === 'GET /api/workspaces/3/invites') {
          return json(200, { invites: [] })
        }
        if (key === 'POST /api/workspaces/3/owner') {
          // サーバーでは、呼ばれた時点で譲り終わる。返事だけを止められる。
          mw.owner = false
          members = members.map((m) => ({ ...m, is_owner: m.id === 2 }))
          return (async () => {
            if (o.holdOwnerPost === true) {
              await ownerGate.promise
            }
            return json(200, {})
          })()
        }
        return undefined
      })
    },
  })
  // 一覧の画面の「設定」から来る（場所に「ワークスペースの画面から来た」印が付く。Q-300）。
  await waitKind('list')
  await s.user.click(await screen.findByRole('link', { name: /^設定/ }))
  await loc('/w/3/settings')
  await screen.findByRole('heading', { name: '開発チーム の設定' })
  await screen.findByText(/（\s*2 人\s*）/)
  return { s, ownerGate, hh: hh as unknown as ReturnType<typeof hook> }
}

// 「鈴木 次郎」に「オーナーを譲る」を押して、確かめの「譲る」まで押す。
async function giveOwnerToJiro(s: Scene) {
  const row = screen
    .getAllByRole('listitem')
    .filter((li) => (li.textContent ?? '').includes('鈴木 次郎'))
    .filter((li) => within(li).queryAllByRole('listitem').length === 0)[0] as HTMLElement
  await s.user.click(within(row).getByRole('button', { name: 'オーナーを譲る' }))
  await screen.findByText('鈴木 次郎さんにオーナーを譲りますか？ あなたはオーナーではなくなります')
  const ok = screen.getAllByRole('button', { name: /^譲る/ })[0] as HTMLElement
  await s.user.click(ok)
}

// 「ワークスペースへ戻る」（リンクでもボタンでも、文から探す）。
const backToWorkspace = async () => {
  const text = await screen.findByText('ワークスペースへ戻る')
  return (text.closest('a, button') ?? text) as HTMLElement
}

// ---- 招待リンクの画面（S-03） ----

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const INVITE_PATH = `/invite/${TOKEN}`
const GET_INVITE = `GET /api/invites/${TOKEN}`
const JOIN = `POST /api/invites/${TOKEN}/join`
const ASK_JOIN = '『開発チーム』に参加しますか？'
const UNUSABLE = 'この招待リンクは使えません。オーナーに新しいリンクをもらってください。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const LOGGED_OUT = 'ログインが切れています。ログインし直してください。'
const team = { id: 3, name: '開発チーム' }

const joinable = () => json(200, { workspace_name: '開発チーム', status: 'joinable' })
const memberOf = () => json(200, { workspace_name: '開発チーム', status: 'member', workspace_id: 3 })
const unusable = () => json(404, { code: 'invite_unusable', message: 'この招待リンクは使えません。オーナーに新しいリンクをもらってください' })
const joinedOk = () => json(200, { workspace: team, general_conversation_id: 7, already_member: false })

type InviteOpts = {
  // 招待リンクの確かめの返事（呼ばれるたびに）。
  get: () => Response | Promise<Response>
  join?: () => Response | Promise<Response>
  // 今ログインしている人（null ならログインしていない）。GET /api/me の返事を決める。
  me?: () => Response | Promise<Response>
  loggedIn?: boolean
  entries?: string[]
}

// 招待リンクの画面を、履歴の 2 件目（1 件目は会話）に出す。
function beginInvite(o: InviteOpts) {
  let h: ReturnType<typeof hook> | null = null
  const s = begin(o.entries ?? [E0, INVITE_PATH], {
    index: (o.entries ?? [E0, INVITE_PATH]).length - 1,
    world: { loggedIn: o.loggedIn ?? true },
    prepare: () => {
      h = hook((key) => {
        if (key === GET_INVITE) {
          return o.get()
        }
        if (key === JOIN && o.join !== undefined) {
          return o.join()
        }
        if (key === 'GET /api/me' && o.me !== undefined) {
          return o.me()
        }
        return undefined
      })
    },
  })
  return { s, h: () => h as unknown as ReturnType<typeof hook> }
}

// ---- ワークスペースを作る（S-04） ----

const NEW_WORKSPACE = 'POST /api/workspaces'

// S-04。count=0 なら入っているワークスペースが 0 個。from が 'plus' なら、一覧の「ワークスペースを作る」から来た形。
async function beginNewWorkspace(o: { count: 0 | 1; post?: () => Response | Promise<Response>; logout?: () => Response | Promise<Response> }) {
  let h: ReturnType<typeof hook> | null = null
  const prepare = (mw: MobileWorld) => {
    if (o.count === 0) {
      mw.w.workspaces = []
    }
    h = hook((key) => {
      if (key === NEW_WORKSPACE && o.post !== undefined) {
        return o.post()
      }
      if (key === 'POST /api/logout' && o.logout !== undefined) {
        return o.logout()
      }
      return undefined
    })
  }
  const s = begin(o.count === 0 ? [E0, '/workspaces/new'] : [E0, '/workspaces/new'], { index: 1, prepare })
  await screen.findByRole('heading', { name: 'ワークスペースを作る' })
  return { s, h: () => h as unknown as ReturnType<typeof hook> }
}

async function typeWsName(s: Scene, text = '営業チーム') {
  await s.user.type(await screen.findByLabelText('ワークスペースの名前'), text)
}

const createdOk = () => json(201, { workspace: { id: 5, name: '営業チーム' }, general_conversation_id: 50 })

// =====================================================================
// 表 3：2 回押し（まだテストのなかったマス）
// =====================================================================

describe('4.8 表 3：2 回押し（足りなかったマス）', () => {
  it('検索の結果 × 2回押し：「さらに 20 件を表示」を 2 回：読み込み中にもう一度押しても、二重に読まない（S-06）', async () => {
    const page2 = gate()
    const msg = (n: number) => ({
      ...mk(n, jiro),
      id: n,
      body: `会議の件${n}`,
      change_seq: 0,
      parent_id: null,
      reply_count: 0,
      last_reply_at: null,
      reactions: [],
      attachments: [],
      mentions: [],
      mentions_channel: false,
      reply_mentions_me: false,
    })
    const conv = { id: 8, kind: 'channel', name: 'random', is_private: false }
    let h: ReturnType<typeof hook> | null = null
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: () => {
        h = hook((key, url) => {
          if (key === 'GET /api/workspaces/3/search') {
            if (url.includes('cursor=')) {
              return (async () => {
                await page2.promise
                return json(200, { results: [{ conversation: conv, message: msg(99) }], has_more: false, cursor: '' })
              })()
            }
            const results = Array.from({ length: 20 }, (_, i) => ({ conversation: conv, message: msg(i + 1) }))
            return json(200, { results, has_more: true, cursor: 'c20' })
          }
          return undefined
        })
      },
    })
    await waitKind('list')
    await s.user.type(screen.getByLabelText('メッセージを探す'), '会議{Enter}')
    await waitKind('search')
    const more = await screen.findByRole('button', { name: 'さらに 20 件を表示' })
    pressTwice(more)
    await settleFor(120)
    expect((h as unknown as ReturnType<typeof hook>).count(/cursor=/)).toBe(1)
    page2.open()
  })

  it('見つからない会話（ない番号） × 2回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    begin([E0, '/w/3/c/999'], { index: 1 })
    await waitKind('conversation')
    expect((await screen.findAllByText(/見つかりません。/)).length).toBeGreaterThan(0)
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('REPLACE')
    await waitKind('list')
  })

  it('消されたチャンネルの場所 × 2回押し：「#general へ」を 2 回：移るのは 1 回（2 章。Q-316）', async () => {
    begin([E0, '/w/3/c/11'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/11/messages'] = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
      },
    })
    await waitKind('conversation')
    const go = await screen.findByText(/#general へ/)
    const nav = watchNav()
    pressTwice((go.closest('a, button') ?? go) as HTMLElement)
    await loc('/w/3/c/7')
    await settleFor(120)
    // 移りの記録の中で、行き先（/w/3/c/7）に着いた回数は 1 回（履歴に同じ場所が 2 つ積まれていない）。
    expect(nav.log.filter((l) => /^(PUSH|REPLACE) \/w\/3\/c\/7$/.test(l))).toHaveLength(1)
  })

  it('会話の確かめの失敗 × 2回押し：「もう一度試す」を 2 回：確かめるのは 1 回（2 章。Q-316）', async () => {
    const g = gate()
    const s = begin([E0, '/w/3/c/100'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides[KEY_100] = firstThen(
          () => json(500, { code: 'internal', message: 'x' }),
          async () => {
            await g.promise
            return mw.w.openPage(100)
          },
        )
      },
    })
    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    expect(s.mw.w.count(/^GET \/api\/workspaces\/3\/conversations\/100\/messages$/)).toBe(1)
    pressTwice(retry)
    await settleFor(120)
    expect(s.mw.w.count(/^GET \/api\/workspaces\/3\/conversations\/100\/messages$/)).toBe(2)
    g.open()
  })

  it('退出の画面 × 2回押し：「〇〇へ移る」を 2 回：移るのは 1 回（2 章。Q-316）', async () => {
    begin([E0, '/w/3'], { index: 1, prepare: (mw) => mw.kick(3) })
    await waitKind('exit')
    const link = await screen.findByRole('link', { name: '「デザイン」へ移る' })
    const nav = watchNav()
    pressTwice(link)
    await loc('/w/4')
    await waitKind('list')
    await settleFor(120)
    // 移りの記録の中で、/w/4 に着いた回数は 1 回（履歴に同じ場所が 2 つ積まれていない）。
    expect(nav.log.filter((l) => /^(PUSH|REPLACE) \/w\/4$/.test(l))).toHaveLength(1)
  })

  it('退出の画面 × 2回押し：書きかけの「閉じる」を 2 回：1 回目で欄が隠れ、サーバーには聞かず、文は残る（L-192 の T11・W22）', async () => {
    const s = begin('/w/3/c/8')
    await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '書きかけの文です')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    const close = await screen.findByRole('button', { name: /閉じる/ })
    const before = s.mw.w.count(/^GET \/api\/workspaces\/3$/)
    pressTwice(close)
    await settleFor(150)
    expect(s.mw.w.count(/^GET \/api\/workspaces\/3$/) - before).toBe(0)
    expect(screen.queryByRole('button', { name: /閉じる/ })).toBeNull()
    expect(window.sessionStorage.getItem('raisechat:message-drafts:1')).toContain('書きかけの文です')
  })

  it('ワークスペースを読み込めなかった × 2回押し：「もう一度試す」を 2 回：読み直すのは 1 回（S-05）', async () => {
    const g = gate()
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = firstThen(
          () => json(500, { code: 'internal', message: 'x' }),
          async () => {
            await g.promise
            return mw.detail3()
          },
        )
      },
    })
    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    const before = s.mw.w.count(/^GET \/api\/workspaces\/3$/)
    pressTwice(retry)
    await settleFor(120)
    expect(s.mw.w.count(/^GET \/api\/workspaces\/3$/) - before).toBe(1)
    g.open()
  })

  it('自分の設定（S-08） × 2回押し：「保存する」を 2 回：送るのは 1 回（押せない見た目。S-08）', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld()
    renderApp('/me')
    await waitLoaded()
    const hold = gate()
    s.w.on('POST /api/me/profile', async () => {
      await hold.promise
      return undefined as unknown as Response
    })
    await replaceName(user, '新しい名前')
    pressTwice(saveButton())
    await settleFor(120)
    expect(s.w.count(/^POST \/api\/me\/profile$/)).toBe(1)
    expect(nameBox()).toHaveValue('新しい名前')
    expect(within(section()).getByRole('button', { name: T.SAVING })).toBeInTheDocument()
    hold.open()
  })

  it('ワークスペースの設定（S-07「見つかりません」） × 2回押し：「最初の画面へ」を 2 回：移るのは 1 回（1 章・2 章。Q-326・Q-316）', async () => {
    begin([E0, '/w/3/settings'], { index: 1 })
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    const go = await screen.findByRole('link', { name: '最初の画面へ' })
    const nav = watchNav()
    pressTwice(go)
    await waitFor(() => expect(currentLocation()).not.toBe('/w/3/settings'))
    await settleFor(120)
    // 「/」への移り（履歴に足す）は 1 回だけ。
    expect(nav.log.filter((l) => /^PUSH \/$/.test(l))).toHaveLength(1)
  })

  it('S-07「譲りました」 × 2回押し：「ワークスペースへ戻る」を 2 回：動くのは 1 回（Q-300）', async () => {
    const { s } = await openSettingsAsOwner()
    await giveOwnerToJiro(s)
    await screen.findByText(GAVE)
    pressTwice(await backToWorkspace())
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
  })

  it('S-07「オーナーではなくなった」 × 2回押し：「ワークスペースへ戻る」を 2 回：動くのは 1 回（Q-300）', async () => {
    const { s } = await openSettingsAsOwner()
    await connect()
    s.mw.owner = false
    push({ type: 'members', workspace_id: 3 })
    await screen.findByText(NOT_OWNER_ANY_MORE)
    pressTwice(await backToWorkspace())
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
  })

  it('会話（入っていないパブリック・一覧から） × 2回押し：「←」を続けて 2 回：戻るのは 1 回', async () => {
    await openLounge('list')
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('会話（入っていないパブリック・一覧から） × 2回押し：「参加する」を続けて 2 回：入るのは 1 回（C-04）', async () => {
    let held: ReturnType<typeof holdJoin10> | null = null
    await openLounge('list', {
      prepare: (mw) => {
        held = holdJoin10(mw)
      },
    })
    pressTwice(await joinButton())
    await settleFor(120)
    const h = held as unknown as ReturnType<typeof holdJoin10>
    expect(h.h.count(/^POST \/api\/workspaces\/3\/conversations\/10\/join/)).toBe(1)
    h.g.open()
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(h.h.count(/^POST \/api\/workspaces\/3\/conversations\/10\/join/)).toBe(1)
  })

  it('会話（入っていないパブリック・ほかから） × 2回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    await openLounge('other')
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('REPLACE')
    await waitKind('list')
  })

  it('会話（入っていないパブリック・ほかから） × 2回押し：「参加する」を続けて 2 回：入るのは 1 回（C-04）', async () => {
    let held: ReturnType<typeof holdJoin10> | null = null
    await openLounge('other', {
      prepare: (mw) => {
        held = holdJoin10(mw)
      },
    })
    pressTwice(await joinButton())
    await settleFor(120)
    const h = held as unknown as ReturnType<typeof holdJoin10>
    expect(h.h.count(/^POST \/api\/workspaces\/3\/conversations\/10\/join/)).toBe(1)
    h.g.open()
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })
})

// =====================================================================
// 表 3：2 回押し（S-03・S-04）
// =====================================================================

describe('4.8 表 3：2 回押し（S-03・S-04）', () => {
  it('S-03「参加しますか？」 × 2回押し：「参加する」を 2 回：もう一度押しても、送らない（S-03）', async () => {
    const g = gate()
    const { h } = beginInvite({
      get: joinable,
      join: async () => {
        await g.promise
        return joinedOk()
      },
    })
    await screen.findByText(ASK_JOIN)
    pressTwice(await joinButton())
    await settleFor(120)
    expect(h().count(/^POST \/api\/invites\//)).toBe(1)
    g.open()
  })

  it('S-03「参加しています…」 × 2回押し：「参加しています…」を押しても、送らない（押せない見た目。S-03）', async () => {
    const g = gate()
    const { s, h } = beginInvite({
      get: joinable,
      join: async () => {
        await g.promise
        return joinedOk()
      },
    })
    await screen.findByText(ASK_JOIN)
    await s.user.click(await joinButton())
    const sending = await screen.findByRole('button', { name: '参加しています…' })
    pressTwice(sending)
    await settleFor(120)
    expect(h().count(/^POST \/api\/invites\//)).toBe(1)
    g.open()
  })

  it('S-03 使えない（ログインしている人） × 2回押し：「最初の画面へ」を 2 回：移るのは 1 回（Q-305）', async () => {
    beginInvite({ get: unusable })
    await screen.findByText(UNUSABLE)
    const link = await screen.findByRole('link', { name: '最初の画面へ' })
    const nav = watchNav()
    pressTwice(link)
    await waitFor(() => expect(currentLocation()).not.toBe(INVITE_PATH))
    await settleFor(120)
    // 「/」への移り（履歴に足す）は 1 回だけ。
    expect(nav.log.filter((l) => /^PUSH \/$/.test(l))).toHaveLength(1)
  })

  it('S-03 使えない（ログインしていない人） × 2回押し：「ログイン」を 2 回：移るのは 1 回（Q-305）', async () => {
    beginInvite({ get: unusable, loggedIn: false })
    await screen.findByText(UNUSABLE)
    const link = await screen.findByRole('link', { name: 'ログイン' })
    const nav = watchNav()
    pressTwice(link)
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await settleFor(120)
    expect(nav.pushes()).toBe(1)
  })

  it('S-03「サーバーに届きません」 × 2回押し：「もう一度試す」を 2 回：確かめるのは 1 回（押せない見た目。Q-305）', async () => {
    const g = gate()
    let n = 0
    const { h } = beginInvite({
      get: () => {
        n += 1
        if (n === 1) {
          return networkDown()
        }
        return (async () => {
          await g.promise
          return joinable()
        })()
      },
    })
    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    await screen.findByText(UNREACHABLE)
    pressTwice(retry)
    await settleFor(120)
    expect(h().count(/^GET \/api\/invites\//)).toBe(2)
    g.open()
  })

  it('S-03「ログインが切れています」 × 2回押し：「ログイン」を 2 回：移るのは 1 回（Q-327・Q-305）', async () => {
    // ログインが切れていて（確かめも、ログインの確かめ直しも 401）、確かめられなかった。
    beginInvite({ get: unauthenticated, loggedIn: false })
    await screen.findByText(LOGGED_OUT)
    const nav = watchNav()
    pressTwice(await screen.findByRole('link', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await settleFor(120)
    expect(nav.pushes()).toBe(1)
  })

  it('S-03 確かめ直せなかった × 2回押し：「もう一度試す」を 2 回：確かめ直すのは 1 回（Q-305）', async () => {
    const g = gate()
    let meCalls = 0
    // 1 回目：ログインしていない（401）。2 回目：確かめ直しが届かない。3 回目：止める。
    const { h } = beginInvite({
      get: memberOf,
      me: () => {
        meCalls += 1
        if (meCalls === 1) {
          return unauthenticated()
        }
        if (meCalls === 2) {
          return networkDown()
        }
        return (async () => {
          await g.promise
          return json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } })
        })()
      },
    })
    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    pressTwice(retry)
    await settleFor(120)
    expect(h().count(/^GET \/api\/me$/)).toBe(3)
    g.open()
  })

  it('S-04（0 個・1 個以上） × 2回押し：「作る」を 2 回：2 つできない（F-21「2 回届いたとき」）', async () => {
    const g = gate()
    const { s, h } = await beginNewWorkspace({
      count: 0,
      post: async () => {
        await g.promise
        return createdOk()
      },
    })
    await typeWsName(s)
    pressTwice(screen.getByRole('button', { name: '作る' }))
    await settleFor(120)
    expect(h().count(/^POST \/api\/workspaces$/)).toBe(1)
    g.open()
  })

  it('S-04（0 個・1 個以上） × 2回押し：「ログアウト」を 2 回：押せるのは 1 回（「ログアウトしています…」。2 章）', async () => {
    const g = gate()
    const { h } = await beginNewWorkspace({
      count: 0,
      logout: async () => {
        await g.promise
        return new Response(null, { status: 204 })
      },
    })
    pressTwice(await screen.findByRole('button', { name: 'ログアウト' }))
    await settleFor(120)
    expect(h().count(/^POST \/api\/logout$/)).toBe(1)
    g.open()
  })

  it('S-04（0 個・1 個以上） × 2回押し：「戻る」を 2 回：動くのは 1 回（一覧の「ワークスペースを作る」から来たとき。Q-304）', async () => {
    const s = begin([E0, '/w/3'], { index: 1 })
    await waitKind('list')
    // 最後に開いていた会話を、「random」にしておく（「戻る」が置き換えなら、そちらへ行ってしまうので見分けられる）。
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await s.user.click(mustBackToList())
    await loc('/w/3')
    await waitKind('list')
    await s.user.click(await screen.findByRole('button', { name: /（ワークスペースを切り替える）/ }))
    await waitFor(() => expect(wsItem('ワークスペースを作る')).not.toBeNull())
    await s.user.click(wsItem('ワークスペースを作る') as HTMLElement)
    await loc('/workspaces/new')
    const back = await screen.findByRole('link', { name: '戻る' })
    const nav = watchNav()
    pressTwice(back)
    await staysAt('/w/3')
    // 履歴を 1 つ戻るのは 1 回だけ（2 つ戻ると、アプリの外へ出る）。置き換えは使わない（一覧から来たので）。
    expect(nav.log.filter((l) => l.startsWith('POP '))).toHaveLength(1)
    expect(nav.replaces()).toBe(0)
  })

  it('S-04「作っています…」 × 2回押し：「作る」を 2 回：作るのは 1 回（押せない見た目。F-21）', async () => {
    const g = gate()
    const { s, h } = await beginNewWorkspace({
      count: 0,
      post: async () => {
        await g.promise
        return createdOk()
      },
    })
    await typeWsName(s)
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    const working = await screen.findByRole('button', { name: '作っています…' })
    pressTwice(working)
    await settleFor(120)
    expect(h().count(/^POST \/api\/workspaces$/)).toBe(1)
    g.open()
  })
})

// =====================================================================
// 表 3：返事が遅れて届く（まだテストのなかったマス）
// =====================================================================

describe('4.8 表 3：返事が遅れて届く（足りなかったマス）', () => {
  it('見つからない会話（ない番号） × 返事が遅れて届く：読み込みの返事が「←」で離れたあとに届いても、画面を変えない（4.5）', async () => {
    const g = gate()
    const s = begin([E0, '/w/3/c/999'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/999/messages'] = async () => {
          await g.promise
          return notFound404(undefined)
        }
      },
    })
    await waitFor(() => mustBackToList())
    await leaveThenAnswer(s, () => g.open())
  })

  it('会話（入っていないパブリック・一覧から） × 返事が遅れて届く：読み込みの途中で「←」を押したあとに届いても、既読にしない・フォーカスを動かさない（4.5）', async () => {
    let release: () => void = () => {}
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        release = mw.holdMessages(10).release
      },
    })
    await waitKind('list')
    await s.user.click(listLink('lounge'))
    await loc('/w/3/c/10')
    await leaveBeforeReply(s, 10, () => listLink('lounge'), () => release())
  })

  it('会話（入っていないパブリック・一覧から） × 返事が遅れて届く：「参加する」の返事が、「←」で離れたあとに届いても、画面を変えない（Q-306）', async () => {
    let held: ReturnType<typeof holdJoin10> | null = null
    const s = await openLounge('list', {
      prepare: (mw) => {
        held = holdJoin10(mw)
      },
    })
    await s.user.click(await joinButton())
    await s.user.click(await waitFor(() => mustBackToList()))
    await loc('/w/3')
    await waitKind('list')
    ;(held as unknown as ReturnType<typeof holdJoin10>).g.open()
    await settleFor(150)
    await loc('/w/3')
    await waitKind('list')
  })

  it('会話（入っていないパブリック・ほかから） × 返事が遅れて届く：読み込みの途中で「←」を押したあとに届いても、既読にしない・フォーカスを動かさない（4.5）', async () => {
    let release: () => void = () => {}
    const s = begin([E0, '/w/3/c/10'], {
      index: 1,
      prepare: (mw) => {
        release = mw.holdMessages(10).release
      },
    })
    await leaveBeforeReply(s, 10, () => listLink('lounge'), () => release())
  })

  it('会話（入っていないパブリック・ほかから） × 返事が遅れて届く：「参加する」の返事が、「←」で離れたあとに届いても、画面を変えない（Q-306）', async () => {
    let held: ReturnType<typeof holdJoin10> | null = null
    const s = await openLounge('other', {
      prepare: (mw) => {
        held = holdJoin10(mw)
      },
    })
    await s.user.click(await joinButton())
    await s.user.click(await waitFor(() => mustBackToList()))
    await loc('/w/3')
    await waitKind('list')
    ;(held as unknown as ReturnType<typeof holdJoin10>).g.open()
    await settleFor(150)
    await loc('/w/3')
    await waitKind('list')
  })

  it('S-07「譲りました」 × 返事が遅れて届く：譲る前に始めた読み込みの答え（まだオーナー）が、あとから届いても、設定の画面には戻さない（A-02 Q-87）', async () => {
    const old = gate()
    const { s } = await openSettingsAsOwner()
    await connect()
    // 譲る前に、一覧の読み直し（答えはまだオーナー）を始めて止める。
    s.mw.w.overrides['GET /api/workspaces/3'] = firstThen(
      async () => {
        const snapshot = (await s.mw.detail3().json()) as object
        await old.promise
        return json(200, snapshot)
      },
      () => s.mw.detail3(),
    )
    push({ type: 'members', workspace_id: 3 })
    await settleFor(60)
    await giveOwnerToJiro(s)
    await screen.findByText(GAVE)
    old.open()
    await settleFor(150)
    expect(screen.getByText(GAVE)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^メンバー/ })).toBeNull()
  })

  it('S-07「譲りました」 × 返事が遅れて届く：返事より先に members の知らせが届いて読み直していても、「〇〇さんに譲りました」の文にする（A-02 Q-87）', async () => {
    const { s, ownerGate } = await openSettingsAsOwner({ holdOwnerPost: true })
    await connect()
    await giveOwnerToJiro(s)
    // 譲る返事はまだ。サーバーでは譲り終わっていて、members の知らせが先に届く。
    await settleFor(60)
    push({ type: 'members', workspace_id: 3 })
    await settleFor(120)
    ownerGate.open()
    expect(await screen.findByText(GAVE)).toBeInTheDocument()
    expect(screen.queryByText(NOT_OWNER_ANY_MORE)).toBeNull()
  })

  it('S-07「オーナーではなくなった」 × 返事が遅れて届く：譲る前に始めた読み込みの答え（まだオーナー）が、あとから届いても、設定の画面には戻さない（A-02 Q-87）', async () => {
    const old = gate()
    const { s } = await openSettingsAsOwner()
    await connect()
    s.mw.w.overrides['GET /api/workspaces/3'] = firstThen(
      async () => {
        const snapshot = (await s.mw.detail3().json()) as object
        await old.promise
        return json(200, snapshot)
      },
      () => s.mw.detail3(),
    )
    push({ type: 'members', workspace_id: 3 })
    await settleFor(60)
    // ほかのタブで譲った。2 回目の知らせの読み直しは、もうオーナーではない。
    s.mw.owner = false
    push({ type: 'members', workspace_id: 3 })
    await screen.findByText(NOT_OWNER_ANY_MORE)
    old.open()
    await settleFor(150)
    expect(screen.getByText(NOT_OWNER_ANY_MORE)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^メンバー/ })).toBeNull()
  })

  it('自分の設定（S-08） × 返事が遅れて届く：版の古い保存の返事は使わない（Q-208）', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld()
    renderApp('/me')
    await waitLoaded()
    await connect()
    let open: (res: Response) => void = () => {}
    const wait = new Promise<Response>((resolve) => {
      open = resolve
    })
    s.w.on('POST /api/me/profile', () => wait.then((r) => r.clone()))
    await replaceName(user, 'B（この画面で保存）')
    await user.click(saveButton())
    await within(section()).findByRole('button', { name: T.SAVING })
    // 保存の返事を待つ間に、ほかのタブで 2 回変わった（版は 3）。読み直しの返事が先に着く。
    s.changeExt(1, { display_name: 'C1' })
    s.changeExt(1, { display_name: 'C（ほかのタブ）' })
    const before = s.w.count(/^GET \/api\/me\/profile$/)
    push({ type: 'profile', user_id: 1 })
    await waitFor(() => expect(s.w.count(/^GET \/api\/me\/profile$/)).toBe(before + 1))
    await settleFor(120)
    // そのあとで、版が小さい（2）保存の返事が着く。
    open(json(200, profile(1, 'taro', 'B（この画面で保存）', { version: 2 })))
    await waitFor(() => expect(within(section()).queryByRole('button', { name: T.SAVING })).not.toBeInTheDocument())
    await settleFor(150)
    expect(nameBox()).toHaveValue('C（ほかのタブ）')
  })

  it('S-03 リンクを確かめている途中 × 返事が遅れて届く：「←」・通知などで離れたあとに届いても、画面を動かさない（Q-306）', async () => {
    const g = gate()
    beginInvite({
      get: async () => {
        await g.promise
        return memberOf()
      },
    })
    await settleFor(60)
    // この画面を離れる（ブラウザの「戻る」）。
    await browserBack()
    await loc(E0)
    await waitKind('conversation')
    g.open()
    await settleFor(150)
    // 「もうメンバー」の返事で、全員のチャンネルへ移してはいけない。
    await loc(E0)
  })

  it('S-03「参加しています…」 × 返事が遅れて届く：離れたあとに届いても、画面を動かさない（Q-306）', async () => {
    const g = gate()
    const { s } = beginInvite({
      get: joinable,
      join: async () => {
        await g.promise
        return joinedOk()
      },
    })
    await screen.findByText(ASK_JOIN)
    await s.user.click(await joinButton())
    await screen.findByRole('button', { name: '参加しています…' })
    await browserBack()
    await loc(E0)
    await waitKind('conversation')
    g.open()
    await settleFor(150)
    await loc(E0)
  })

  it('S-03「参加しています…」 × 返事が遅れて届く：人が変わったあとに届いた前の人の返事で、新しい人の画面を動かさない（C-11）', async () => {
    const g = gate()
    const state = { other: false }
    const { s } = beginInvite({
      get: joinable,
      join: async () => {
        await g.promise
        return joinedOk()
      },
      me: () => (state.other ? json(200, { user: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' } }) : json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } })),
    })
    await screen.findByText(ASK_JOIN)
    await s.user.click(await joinButton())
    await screen.findByRole('button', { name: '参加しています…' })
    // ほかのタブで、別の人がログインした。このタブに戻ると、新しい人の画面に作り直される。
    state.other = true
    await returnToTab()
    await settleFor(150)
    g.open()
    await settleFor(150)
    expect(currentLocation()).not.toBe('/w/3/c/7')
    expect(currentLocation()).not.toMatch(/^\/w\/3/)
  })

  it('S-03「サーバーに届きません」 × 返事が遅れて届く：離れたあとに届いても、画面を動かさない（Q-306）', async () => {
    const g = gate()
    let n = 0
    beginInvite({
      get: () => {
        n += 1
        if (n === 1) {
          return networkDown()
        }
        return (async () => {
          await g.promise
          return memberOf()
        })()
      },
    })
    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    act(() => {
      fireEvent.click(retry)
    })
    await settleFor(60)
    await browserBack()
    await loc(E0)
    g.open()
    await settleFor(150)
    await loc(E0)
  })

  it('S-03 確かめ直せなかった × 返事が遅れて届く：離れたあとに届いても、画面を動かさない（Q-306）', async () => {
    const g = gate()
    let meCalls = 0
    const taroMe = () => json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } })
    beginInvite({
      get: memberOf,
      me: () => {
        meCalls += 1
        if (meCalls === 1) {
          return unauthenticated()
        }
        if (meCalls === 2) {
          return networkDown()
        }
        // 3 回目（「もう一度試す」の確かめ直し）だけを止める。4 回目からは、すぐ答える。
        if (meCalls === 3) {
          return (async () => {
            await g.promise
            return taroMe()
          })()
        }
        return taroMe()
      },
    })
    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    act(() => {
      fireEvent.click(retry)
    })
    await waitFor(() => expect(meCalls).toBe(3))
    // 離れる（ブラウザの「戻る」）。
    await browserBack()
    await settleFor(60)
    const here = currentLocation()
    g.open()
    await settleFor(150)
    // 「もうメンバー」の返事（確かめ直しの答え）で、ワークスペースへ移してはいけない（離れた先のまま）。
    await waitFor(() => expect(currentLocation()).toBe(here))
  })

  it('S-04「作っています…」 × 返事が遅れて届く：離れたあとに届いても、画面を動かさない（作ったワークスペースへ移さない。Q-306）', async () => {
    const g = gate()
    const { s } = await beginNewWorkspace({
      count: 0,
      post: async () => {
        await g.promise
        return createdOk()
      },
    })
    await typeWsName(s)
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await screen.findByRole('button', { name: '作っています…' })
    await browserBack()
    await loc(E0)
    g.open()
    await settleFor(150)
    await loc(E0)
  })

  it('S-04「作っています…」 × 返事が遅れて届く：人が変わったあとに届いた前の人の返事で、作ったワークスペースへ移さない（C-11）', async () => {
    const g = gate()
    const state = { other: false }
    const { s } = await beginNewWorkspace({
      count: 0,
      post: async () => {
        await g.promise
        return createdOk()
      },
    })
    hook((key) => {
      if (key === 'GET /api/me') {
        return json(200, { user: state.other ? { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' } : { id: 1, login_id: 'taro', display_name: '山田 太郎' } })
      }
      return undefined
    })
    await typeWsName(s)
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await screen.findByRole('button', { name: '作っています…' })
    state.other = true
    await returnToTab()
    await settleFor(150)
    g.open()
    await settleFor(150)
    expect(currentLocation()).not.toMatch(/^\/w\/5/)
  })
})

// =====================================================================
// 時間で変わるもの（まだテストのなかったマス）
// =====================================================================

const taroUser = { id: 1, login_id: 'taro', display_name: '山田 太郎' }

// ログインの画面で、ログインし直す。
async function loginAgain(s: Scene) {
  const id = await screen.findByLabelText('ユーザー ID')
  await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  await s.user.type(id, 'taro')
  await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
  await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
}

// ほかのタブで、会話 9 を開いた（同じブラウザ。「最後に開いていた会話」が 9 に変わる）。開いたら、そのタブを閉じる。
async function otherTabOpens9() {
  const back = keepThisTab()
  const other = renderMobile('/w/3/c/9')
  await waitFor(() => expect(within(other.container).queryByRole('textbox', { name: 'メッセージ' })).not.toBeNull())
  other.unmount()
  back()
}

// 「最後に開いていた会話が変わったあと」に、会話 8 を一覧から開いているタブ。
async function conversation8ThenOtherTab() {
  const s = begin('/w/3')
  await waitKind('list')
  await s.user.click(listLink('random'))
  await loc('/w/3/c/8')
  await waitKind('conversation')
  const main = routerOf()
  await otherTabOpens9()
  return { s, main }
}

describe('4.8 時間で変わるもの（足りなかったマス）', () => {
  it('時間（ほかのタブで「最後に開いていた会話」が変わったあと、スマホの幅の会話の画面で「←」）：一覧の画面へ。覚え書きは変えない', async () => {
    const { s, main } = await conversation8ThenOtherTab()
    await s.user.click(mustBackToList())
    await loc('/w/3')
    await waitKind('list')
    // 「←」は、最後に開いていた会話（9）を使わない。覚え書きも変えない（広げると、変わったあとの 9 が開く）。
    expect(main.state.location.pathname).toBe('/w/3')
    await s.vp.setNarrow(false)
    await waitFor(() => expect(main.state.location.pathname).toBe('/w/3/c/9'))
  })

  it('時間（ほかのタブで「最後に開いていた会話」が変わったあと、同じく、ブラウザの「戻る」）：履歴の 1 つ前（一覧の画面）へ。覚え書きを使わない', async () => {
    const { main } = await conversation8ThenOtherTab()
    await act(async () => {
      await main.navigate(-1)
    })
    await loc('/w/3')
    await waitKind('list')
    expect(main.state.location.pathname).toBe('/w/3')
  })

  it('時間（ほかのタブで「最後に開いていた会話」が変わったあと、同じく、一覧の画面を読み込み直した）：一覧のまま（最後に開いていた会話へ移さない。Q-291）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await otherTabOpens9()
    reloadWith(['/w/3'])
    await waitKind('list')
    await settleFor(150)
    await loc('/w/3')
    await waitKind('list')
    expect(s.vp.narrow).toBe(true)
  })

  it('時間（ほかのタブで「最後に開いていた会話」が変わったあと、同じく、ログインし直した）：変わったあとの会話のワークスペースの一覧の画面（/w/3）へ', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await otherTabOpens9()
    // このタブのログインが切れて、ログインの画面（戻り先なし）でログインし直す。
    s.mw.expireLogin()
    reloadWith(['/login'])
    await loginAgain(s)
    await loc('/w/3')
    await waitKind('list')
  })

  it('時間（ほかのタブで「最後に開いていた会話」が変わったあと、同じく、S-04 の「戻る」を押した）：ほかから来たときは、変わったあとの場所に置き換える（Q-304）', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    const main = routerOf()
    // ワークスペースの画面の「+」を通らずに、S-04 を直接開いた（ほかから来た）。
    await act(async () => {
      await main.navigate('/workspaces/new')
    })
    await screen.findByRole('heading', { name: 'ワークスペースを作る' })
    await otherTabOpens9()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await waitFor(() => expect(main.state.location.pathname).not.toBe('/workspaces/new'))
    // 古い覚え書き（会話 8）ではなく、変わったあとの場所へ。置き換える（履歴に足さない）。
    expect(main.state.location.pathname).not.toBe('/w/3/c/8')
    expect(main.state.historyAction).toBe('REPLACE')
  })

  // S-07：招待リンクの一覧（期限が切れたら、切れたときに一覧から消す）。
  // 期限は、一覧を初めて読んだ瞬間から seconds 秒あと（画面設計書 5・L-73）。前は、開く前に期限を決めていたので、
  // 開くのに本物の時間がかかると、残りの秒が 1 つ減って期限が早まった。
  // 偽の時計は、一覧が出たあとで止める（読み込みの途中で止めると、読み込みの待ちが流れずに止まる）。
  // 境目は期限の時刻から数えるので、止めるまでにずれても正しい（ずれが 90 秒をこえる前に、テストの時間切れが来る）。
  async function settingsWithExpiringInvite(seconds: number) {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let expiresAt: number | null = null
    const view = (at: number) => {
      const remaining = Math.floor((at - Date.now()) / 1000)
      return { id: 1, token: TOKEN, expires_at: new Date(at).toISOString(), remaining_seconds: remaining }
    }
    let s: ReturnType<typeof begin> | undefined
    const clock = await freezeWhen(async () => {
      s = begin([E0, '/w/3/settings'], {
        index: 1,
        world: { owner: true },
        prepare: () => {
          hook((key) => {
            if (key === 'GET /api/workspaces/3/invites') {
              if (expiresAt === null) {
                expiresAt = Date.now() + seconds * 1000
              }
              return json(200, { invites: Date.now() < expiresAt ? [view(expiresAt)] : [] })
            }
            if (key === 'GET /api/workspaces/3/members') {
              return json(200, { members: [taroM] })
            }
            return undefined
          })
        },
      })
      await screen.findByRole('heading', { name: '開発チーム の設定' })
      await screen.findAllByRole('button', { name: '無効にする' })
      freezeNow()
    })
    return { s: s!, expiresAt: expiresAt!, clock }
  }

  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })

  it('時間（S-07 の招待リンクの期限ちょうど）：期限の 1 つ前は一覧に残り、期限ちょうどで、切れたものとして一覧から消える', async () => {
    const { expiresAt, clock } = await settingsWithExpiringInvite(90)
    // 期限の 1ms 前：まだ使えるので残る。
    await advance(expiresAt - Date.now() - 1)
    expect(screen.queryAllByRole('button', { name: '無効にする' })).toHaveLength(1)
    // 期限ちょうど：「切れたときに一覧から消す」。（時計の 1 分の刻みを 1 回またぐ分まで進めて待つ）
    await advance(1)
    await advance(60_000)
    clock.resume()
    await waitFor(() => expect(screen.queryAllByRole('button', { name: '無効にする' })).toHaveLength(0))
  })

  it('時間（S-07 の招待リンクの期限ちょうど）：確かめを出していたら、確かめも閉じる', async () => {
    const { s, expiresAt, clock } = await settingsWithExpiringInvite(90)
    // 確かめを開く間は、本物の時間でも進むに戻す（開く手順が止まらないように。ここは期限をこえた後だけを見る）。
    clock.resume()
    await s.user.click(screen.getAllByRole('button', { name: '無効にする' })[0] as HTMLElement)
    await screen.findByText('このリンクを無効にしますか？ 渡した相手は入れなくなります。')
    await advance(expiresAt - Date.now() + 60_000)
    await waitFor(() => expect(screen.queryByText('このリンクを無効にしますか？ 渡した相手は入れなくなります。')).toBeNull())
    expect(screen.queryAllByRole('button', { name: '無効にする' })).toHaveLength(0)
  })

  it('時間（S-07 で、期限ちょうどのリンクの「無効にする」を押した）：エラーにせず、そのまま無効として扱う（F-24・F-31 Q-44）', async () => {
    let revoked = false
    const s = begin([E0, '/w/3/settings'], {
      index: 1,
      world: { owner: true },
      prepare: () => {
        hook((key) => {
          if (key === 'GET /api/workspaces/3/invites') {
            return json(200, { invites: revoked ? [] : [{ id: 1, token: TOKEN, expires_at: new Date(Date.now() + 90_000).toISOString(), remaining_seconds: 90 }] })
          }
          if (key === 'GET /api/workspaces/3/members') {
            return json(200, { members: [taroM] })
          }
          if (key === 'POST /api/workspaces/3/invites/1/revoke') {
            // サーバーでは、もう切れていた（または無効だった）リンク。エラーにせず、そのまま無効として扱う（200）。
            revoked = true
            return json(200, {})
          }
          return undefined
        })
      },
    })
    await screen.findByRole('heading', { name: '開発チーム の設定' })
    await s.user.click((await screen.findAllByRole('button', { name: '無効にする' }))[0] as HTMLElement)
    await screen.findByText('このリンクを無効にしますか？ 渡した相手は入れなくなります。')
    const buttons = screen.getAllByRole('button', { name: '無効にする' })
    await s.user.click(buttons[buttons.length - 1] as HTMLElement)
    await waitFor(() => expect(screen.queryAllByRole('button', { name: '無効にする' })).toHaveLength(0))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('時間（S-03 で、期限ちょうどのリンクの「参加する」を押した）：切れていれば「この招待リンクは使えません。…」（サーバーの時計で決める）', async () => {
    const { s } = beginInvite({ get: joinable, join: unusable })
    await screen.findByText(ASK_JOIN)
    await s.user.click(await joinButton())
    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '参加する' })).toBeNull()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
  })

  // 招待リンクから登録して、参加の返事を止めたまま、時計を進めて読み込み直す（Q-45・Q-322・Q-323）。
  async function signUpFromInviteThenReload(waitMs: number, checkMark = false) {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0))
    const joinGate = gate()
    let mwRef: MobileWorld | null = null
    const s = begin(INVITE_PATH, {
      world: { loggedIn: false },
      prepare: (mw) => {
        mwRef = mw
        hook((key) => {
          if (key === GET_INVITE) {
            return joinable()
          }
          if (key === 'POST /api/signup') {
            mw.loggedIn = true
            return json(201, { user: taroUser })
          }
          if (key === JOIN) {
            return (async () => {
              await joinGate.promise
              return joinedOk()
            })()
          }
          return undefined
        })
      },
    })
    await s.user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await s.user.type(screen.getByLabelText('表示名'), '山田 太郎')
    await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await s.user.click(screen.getByRole('button', { name: '登録する' }))
    await screen.findByText('参加しています…')
    // 参加の返事が来るまで、「そのまま参加する」印は残す（Q-323）。
    if (checkMark) {
      expect(sessionStorage.getItem('raisechat:invite-auto-join'), '参加の返事が来る前に、印が消えている（Q-323）').not.toBeNull()
    }
    // 参加の返事が来ないうちに、時計が進み、画面が読み込み直された。
    vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0).getTime() + waitMs)
    reloadWith([INVITE_PATH])
    return { s, mw: mwRef as unknown as MobileWorld, joinGate }
  }

  it('時間（登録・ログインから 5 分の 1 つ前に S-03 を開いた。Q-45）：入る（確かめを出さずに、そのまま参加を続ける）', async () => {
    await signUpFromInviteThenReload(5 * 60_000 - 1)
    expect(await screen.findByText('参加しています…')).toBeInTheDocument()
    expect(screen.queryByText(ASK_JOIN)).toBeNull()
  })

  it('時間（登録・ログインから 5 分ちょうどに S-03 を開いた。Q-45・Q-322）：入る（「以内」。確かめを出さない）', async () => {
    await signUpFromInviteThenReload(5 * 60_000)
    expect(await screen.findByText('参加しています…')).toBeInTheDocument()
    expect(screen.queryByText(ASK_JOIN)).toBeNull()
  })

  it('時間（登録・ログインから 5 分の 1 つ後に S-03 を開いた。Q-45）：入らない（「参加しますか？」と確かめる）', async () => {
    await signUpFromInviteThenReload(5 * 60_000 + 1)
    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    expect(screen.queryByText('参加しています…')).toBeNull()
  })

  it('時間（S-03「参加しています…」の途中で読み込み直した。Q-45・Q-323）：印は残り、5 分以内なら、そのまま参加を続ける。確かめを出さない', async () => {
    await signUpFromInviteThenReload(60_000, true)
    expect(await screen.findByText('参加しています…')).toBeInTheDocument()
    expect(screen.queryByText(ASK_JOIN)).toBeNull()
  })

  it('時間（S-03「参加しますか？」を開いたまま、ほかのタブで同じ人が参加した）：「参加する」を押すと、もう入っているので、そのまま開く', async () => {
    const { s } = beginInvite({ get: joinable, join: () => json(200, { workspace: team, general_conversation_id: 7, already_member: true }) })
    await screen.findByText(ASK_JOIN)
    await s.user.click(await joinButton())
    await loc('/w/3/c/7')
    await waitKind('conversation')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('時間（S-03 を開いたまま、ほかのタブで自分でログアウトした）：リンクを確かめて S-01 に移し、招待の知らせを出す（Q-307）', async () => {
    const state = { out: false }
    beginInvite({
      get: joinable,
      me: () => (state.out ? unauthenticated() : json(200, { user: taroUser })),
    })
    await screen.findByText(ASK_JOIN)
    // ほかのタブで、自分でログアウトした（このタブには storage の知らせが届く）。
    state.out = true
    simulateLogoutInOtherTab(1)
    expect(await screen.findByRole('heading', { name: '新規登録' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toMatch(/^\/signup\?next=/))
    expect(screen.getByText(/招待されています/)).toBeInTheDocument()
  })

  it('時間（S-04 を開いたまま、ほかのタブで最後の 1 つをやめた。知らせ）：数を読み直し、0 個の出し方に直す。「戻る」を消す（Q-310）', async () => {
    const s = begin([E0, '/workspaces/new'], { index: 1 })
    await screen.findByRole('link', { name: '戻る' })
    await connect()
    s.mw.w.workspaces = []
    push({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(screen.queryByRole('link', { name: '戻る' })).toBeNull())
    expect(await screen.findByText('招待リンクをもらった人は、そのリンクを開いてください。')).toBeInTheDocument()
  })

  it('時間（S-04 を開いたまま、ほかのタブで最後の 1 つをやめた。タブに戻ったとき）：数を読み直し、0 個の出し方に直す。「戻る」を消す（Q-310）', async () => {
    const s = begin([E0, '/workspaces/new'], { index: 1 })
    await screen.findByRole('link', { name: '戻る' })
    s.mw.w.workspaces = []
    await returnToTab()
    await waitFor(() => expect(screen.queryByRole('link', { name: '戻る' })).toBeNull())
    expect(await screen.findByText('招待リンクをもらった人は、そのリンクを開いてください。')).toBeInTheDocument()
  })

  it('時間（S-04 を開いたまま、ほかのタブでワークスペースに入った。0 個から 1 個）：数を読み直し、「戻る」を出す（Q-310）', async () => {
    const s = begin([E0, '/workspaces/new'], {
      index: 1,
      prepare: (mw) => {
        mw.w.workspaces = []
      },
    })
    await screen.findByText('招待リンクをもらった人は、そのリンクを開いてください。')
    s.mw.w.workspaces = [{ id: 3, name: '開発チーム', is_owner: false }]
    await returnToTab()
    expect(await screen.findByRole('link', { name: '戻る' })).toBeInTheDocument()
  })

  it('時間（S-07 を開いたまま、ほかのタブで譲った）：「オーナーではなくなったため、この画面は使えません。」と「ワークスペースへ戻る」（A-02 Q-87）', async () => {
    const { s } = await openSettingsAsOwner()
    await connect()
    s.mw.owner = false
    push({ type: 'members', workspace_id: 3 })
    expect(await screen.findByText(NOT_OWNER_ANY_MORE)).toBeInTheDocument()
    expect(await backToWorkspace()).toBeInTheDocument()
    expect(screen.queryByText('見つかりません。')).toBeNull()
  })

  it('時間（入っていないパブリックの会話を開いたまま、ほかのタブで参加した）：知らせで一覧を読み直し、入力欄に変わる（F-22・F-23）', async () => {
    const s = await openLounge('list')
    await joinButton()
    await connect()
    const lounge = s.mw.w.channels.find((c) => c.id === 10)
    if (lounge !== undefined) {
      lounge.joined = true
    }
    push({ type: 'channels', workspace_id: 3 })
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '参加する' })).toBeNull()
  })

  it('時間（ログインの期限ちょうどに S-04 の「作る」を押した）：作らず、ログインの画面へ。入れた名前は覚えておき、ログインし直して戻ると入力に残る（F-21）', async () => {
    const { s } = await beginNewWorkspace({ count: 0 })
    await typeWsName(s, '営業チーム')
    // 押した瞬間に、サーバーの時計で期限が切れていた。
    s.mw.expireLogin()
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    expect(s.mw.w.count(/^POST \/api\/workspaces$/)).toBeLessThanOrEqual(1)
    await loginAgain(s)
    await loc('/workspaces/new')
    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('営業チーム')
  })

  it('時間（ログインの期限ちょうどに S-03 の「参加する」を押した）：ログインの画面へ。戻り先は招待リンク。ログインし直したあとは「参加しますか？」をもう一度出す（Q-308）', async () => {
    const joined = { n: 0 }
    const { s } = beginInvite({
      get: joinable,
      join: () => {
        joined.n += 1
        return unauthenticated()
      },
    })
    await screen.findByText(ASK_JOIN)
    s.mw.expireLogin()
    await s.user.click(await joinButton())
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await waitFor(() => expect(currentLocation()).toContain(encodeURIComponent(INVITE_PATH)))
    await loginAgain(s)
    await loc(INVITE_PATH)
    // 黙って参加させない。
    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    expect(joined.n).toBe(1)
  })
})

// =====================================================================
// 「（起きない：…）」のマス（it にしない。理由だけを、行ごとに 1 行ずつ書く。マスの数と突き合わせるため）
// 表：スレッドの親が消えた（既存の mobile.matrix.events.test.tsx が、先頭の 16 行を書いた。ここは、あとから足された行）
//   見つからない会話（ない番号） × スレッドの親が消えた：起きない（スレッドを開いていない）
//   会話（入っていないパブリック・一覧から・ほかから） × スレッドの親が消えた：起きない（同上）
//   S-07「譲りました」 × スレッドの親が消えた：起きない（同上）
//   S-07「オーナーではなくなった」 × スレッドの親が消えた：起きない（同上）
//   S-07「見つかりません」（メンバー） × スレッドの親が消えた：起きない（同上）
//   S-03 リンクを確かめている途中 × スレッドの親が消えた：起きない（スレッドがない）
//   S-03「参加しますか？」 × スレッドの親が消えた：起きない（同上）
//   S-03「参加しています…」 × スレッドの親が消えた：起きない（同上）
//   S-03 使えない（ログインしている人） × スレッドの親が消えた：起きない（同上）
//   S-03 使えない（ログインしていない人） × スレッドの親が消えた：起きない（同上）
//   S-03「サーバーに届きません」 × スレッドの親が消えた：起きない（同上）
//   S-03「ログインが切れています」 × スレッドの親が消えた：起きない（同上）
//   S-03 確かめ直せなかった × スレッドの親が消えた：起きない（同上）
//   S-04（0 個・1 個以上） × スレッドの親が消えた：起きない（同上）
//   S-04「作っています…」 × スレッドの親が消えた：起きない（同上）
// 表：2 回押し
//   S-03 リンクを確かめている途中 × 2 回押し：起きない（押すものがない）
// 表：返事が遅れて届く
//   S-07「見つかりません」（メンバー） × 返事が遅れて届く：起きない（待っている返事がない）
//   S-03「参加しますか？」 × 返事が遅れて届く：起きない（まだ送っていない）
//   S-03 使えない（ログインしている人） × 返事が遅れて届く：起きない（待っている返事がない）
//   S-03 使えない（ログインしていない人） × 返事が遅れて届く：起きない（同上）
//   S-03「ログインが切れています」 × 返事が遅れて届く：起きない（同上）
//   S-04（0 個・1 個以上） × 返事が遅れて届く：起きない（同上）
// 表：時間で変わるもの
//   日付・月をまたぐ：起きない（この節の部品と、S-03・S-04・S-07 の譲った画面・「見つかりません」には、時刻で変わる出し方がない）
// =====================================================================
