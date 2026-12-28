import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { currentLocation, json, returnToTab } from './test/helpers.tsx'
import { rowAct } from './test/rowAct.ts'
import {
  backToConv,
  backToList,
  begin,
  browserBack,
  channelNav,
  connect,
  gate,
  jiro,
  lastAction,
  listLink,
  mk,
  mustBackToConv,
  mustBackToList,
  notFound404,
  pickButton,
  switchButton,
  push,
  pushTo,
  reloadWith,
  routerOf,
  setupMobileSuite,
  settleFor,
  waitKind,
  wsItem,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'
import type { ApiMsg } from './test/unreadWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト（表 1 の続きと、「スレッドの親が消えた／2 回押し／返事が遅れて届く」の表）。
// 根拠は、画面設計書の「4.8 組み合わせの表」の次の 2 つの表だけ（作りのコードは読んでいない）：
//   ・「上の表の行 × 次の出来事（表 1 の続き）」（15 行 × 6 列 ＝ 90 マス）
//   ・そのすぐ下の「スレッドの親が消えた／2 回押し／返事が遅れて届く」（7 行 × 3 列。1 つのマスが複数の行をまとめているので、行ごとに数えると 18 行 × 3 列 ＝ 54 マス）
// テストの名前は「（行の名前） × （列の名前）：（マスの文）」。表のマス 1 つにつき it を 1 本（1 つのマスが複数の行・複数の動きをまとめているときは、1 つずつ）。
// 「（起きない：…）」のマスは、ファイルの最後の表の中に、コメントで理由を 1 行ずつ書いた（it の数と、マスの数を突き合わせるため）。

setupMobileSuite()

const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))
const locMatch = (re: RegExp) => waitFor(() => expect(currentLocation()).toMatch(re))

// ---- 画面を出す手伝い（行ごとに、その画面まで進める） ----

// 履歴の 1 件目。「ブラウザの戻る」で戻る先を、はっきり別の場所にしておく。
const E0 = '/w/3/c/7'
const SEARCH_URL = '/w/3/search?q=会議'
const NOTICE_8 = '#random は削除されました'
const WAIT_TEXT = '読み込んでいます…'

type Held = Scene & { release: () => void }

// 会話 name を、一覧の行から押して開く（「一覧から来た」の印が付く）。
async function openFromList(s: Scene, name = 'random', id = 8) {
  await waitKind('list')
  await s.user.click(listLink(name))
  await loc(`/w/3/c/${id}`)
  await waitKind('conversation')
}

// 一覧の画面の DM の行。
function dmLink(): HTMLElement {
  return within(screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })).getByRole('link', { name: /鈴木 次郎/ })
}

// DM 20 にも、返信 2 件のスレッドの親（2 番）を置く。
function dmWithParent(mw: MobileWorld) {
  mw.w.msgs[20] = [mk(1, jiro), { ...mk(2, jiro), reply_count: 2, last_reply_at: new Date(2026, 11, 9, 12, 0).toISOString() } as ApiMsg]
}

// 見つからない会話：一覧にはあるが、読み込みが 404 になる会話 9。
const missing9 = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/workspaces/3/conversations/9/messages'] = notFound404
}
// 消されたチャンネルの場所（読み込みは 410。一覧にもない）。
const deleted11 = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/workspaces/3/conversations/11/messages'] = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
}

const unauthenticated = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })

// 返事を止める門。open を呼ぶまで返さない。そのあとの返事は ok が決める（ログインが切れていたら 401）。
function hold(mw: MobileWorld, key: string, ok: () => Response) {
  const g = gate()
  mw.w.overrides[key] = async () => {
    await g.promise
    return mw.loggedIn ? ok() : unauthenticated()
  }
  return g
}
const holdWs = (mw: MobileWorld) => hold(mw, 'GET /api/workspaces/3', () => mw.detail3())
const hold100 = (mw: MobileWorld) => hold(mw, 'GET /api/workspaces/3/conversations/100/messages', () => mw.w.openPage(100))
const KEY_100 = 'GET /api/workspaces/3/conversations/100/messages'
const fail100 = (mw: MobileWorld) => {
  mw.w.overrides[KEY_100] = () => json(500, { code: 'internal', message: 'x' })
}

// 1 回目は first、2 回目からは second（止めたいときは hold の返事を second に入れる）。
function firstThen(first: () => Response | Promise<Response>, second: () => Response | Promise<Response>) {
  let n = 0
  return () => (++n === 1 ? first() : second())
}

// 「返信 2 件」を押して、スレッドの画面を出す。
async function openThreadByCount(s: Scene, id = 8) {
  await waitKind('conversation')
  await s.user.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
  await loc(`/w/3/c/${id}?thread=2`)
  await waitKind('thread')
}

// 行の操作（マウスを乗せる・キーボードでメッセージの中に入ると出る）から、名前のボタンを探す。
async function rowAction(s: Scene, bodyText: string, name: string): Promise<HTMLElement | null> {
  const text = await screen.findByText(bodyText)
  const row = (text.closest('li') ?? text.parentElement) as HTMLElement
  await s.user.hover(row)
  act(() => row.focus())
  return rowAct(s.user, row, name).catch(() => null)
}

// 「スレッドで返信」を押して、スレッドの画面を出す（親は 2 番）。
async function openThreadByReplyButton(s: Scene, id = 8) {
  await waitKind('conversation')
  const button = await rowAction(s, '本文2', 'スレッドで返信')
  expect(button, '「スレッドで返信」が出ていない').not.toBeNull()
  await s.user.click(button as HTMLElement)
  await loc(`/w/3/c/${id}?thread=2`)
  await waitKind('thread')
}

// 一覧の検索の入力から探して、検索の結果の画面を出す。
async function searchFromList(s: Scene, text = '会議') {
  await waitKind('list')
  await s.user.type(screen.getByLabelText('メッセージを探す'), `${text}{Enter}`)
  await locMatch(/^\/w\/3\/search\?/)
  await waitKind('search')
}

// 検索の結果の札のリンクを押す。
async function clickSearchCard(s: Scene) {
  const card = await waitFor(() => {
    const li = [...document.querySelectorAll('li')].reverse().find((el) => (el.textContent ?? '').includes('会議の件') && el.querySelector('a') !== null)
    if (li === undefined) {
      throw new Error('検索の結果の札がない')
    }
    return li
  })
  await s.user.click(card.querySelector('a') as HTMLElement)
}

async function startList(o: Parameters<typeof begin>[1] = {}): Promise<Scene> {
  return begin([E0, '/w/3'], { ...o, index: 1 })
}

function withRelease(s: Scene, g: ReturnType<typeof gate>): Held {
  return Object.assign(s, { release: () => g.open() })
}

const ROWS = {
  一覧: async () => {
    const s = await startList()
    await waitKind('list')
    return s
  },
  会話一覧から: async () => {
    const s = await startList()
    await openFromList(s)
    return s
  },
  会話ほかから: async () => {
    const s = begin([E0, '/w/3/c/8'], { index: 1 })
    await waitKind('conversation')
    return s
  },
  スレッド会話から: async () => {
    const s = await ROWS.会話一覧から()
    await openThreadByCount(s)
    return s
  },
  スレッド直接: async () => {
    const s = begin([E0, '/w/3/c/8?thread=2'], { index: 1 })
    await waitKind('thread')
    return s
  },
  検索の結果: async () => {
    const s = await startList()
    await searchFromList(s)
    return s
  },
  見つからない会話: async () => {
    const s = await startList({ prepare: missing9 })
    await openFromList(s, 'dev', 9)
    expect((await screen.findAllByText(/見つかりません。/)).length).toBeGreaterThan(0)
    return s
  },
  消されたチャンネルの場所: async () => {
    const s = begin([E0, '/w/3/c/11'], { index: 1, prepare: deleted11 })
    await waitKind('conversation')
    expect(await screen.findByText('このチャンネルは削除されました。')).toBeInTheDocument()
    return s
  },
  退出: async () => {
    const s = begin([E0, '/w/3'], { index: 1, prepare: (mw) => mw.kick(3) })
    await waitKind('exit')
    return s
  },
  読み込めない: async () => {
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = () => json(500, { code: 'internal', message: 'x' })
      },
    })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    return s
  },
  見つからないワークスペース: async () => {
    const s = begin([E0, '/w/99'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/99'] = notFound404
      },
    })
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    return s
  },
  読み込み中: async (): Promise<Held> => {
    let g: ReturnType<typeof gate> | undefined
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        g = holdWs(mw)
      },
    })
    await screen.findByRole('button', { name: 'ワークスペースを選ぶ' })
    await screen.findAllByText(WAIT_TEXT)
    return withRelease(s, g as ReturnType<typeof gate>)
  },
  検索の読み込み途中: async (): Promise<Held> => {
    let g: ReturnType<typeof gate> | undefined
    const s = begin([E0, SEARCH_URL], {
      index: 1,
      prepare: (mw) => {
        g = holdWs(mw)
      },
    })
    await screen.findByRole('heading', { name: '検索の結果' })
    await screen.findAllByText(WAIT_TEXT)
    return withRelease(s, g as ReturnType<typeof gate>)
  },
  確かめの途中: async (): Promise<Held> => {
    let g: ReturnType<typeof gate> | undefined
    const s = begin([E0, '/w/3/c/100'], {
      index: 1,
      prepare: (mw) => {
        g = hold100(mw)
      },
    })
    await waitFor(() => mustBackToList())
    await screen.findAllByText(WAIT_TEXT)
    return withRelease(s, g as ReturnType<typeof gate>)
  },
  確かめの失敗: async () => {
    const s = begin([E0, '/w/3/c/100'], { index: 1, prepare: fail100 })
    await waitFor(() => mustBackToList())
    await screen.findByRole('button', { name: 'もう一度試す' })
    return s
  },
  DM一覧から: async () => {
    const s = await startList({ prepare: dmWithParent })
    await waitKind('list')
    await s.user.click(dmLink())
    await loc('/w/3/c/20')
    await waitKind('conversation')
    return s
  },
  設定S07: async () => {
    const s = begin([E0, '/w/3/settings'], { index: 1, world: { owner: true } })
    await screen.findByRole('link', { name: '戻る' })
    return s
  },
  自分の設定S08: async () => {
    const s = begin([E0, '/me'], { index: 1, world: { owner: true } })
    await screen.findByRole('heading', { name: '自分の設定' })
    return s
  },
}

// ---- 履歴・通信の手伝い ----

async function browserForward(): Promise<void> {
  await act(async () => {
    await routerOf().navigate(1)
  })
}

// 「←」を押して、置き換えになったことを確かめる。
async function expectBackReplaces(s: Scene, listPath = '/w/3') {
  await s.user.click(mustBackToList())
  await loc(listPath)
  expect(lastAction()).toBe('REPLACE')
}

// 「←」を押して、履歴を 1 つ戻ったことを確かめる。
async function expectBackPops(s: Scene, listPath = '/w/3') {
  await s.user.click(mustBackToList())
  await loc(listPath)
  expect(lastAction()).toBe('POP')
}

// fetch の呼び出しを数える（「METHOD URL」の形で、正規表現に合うもの）。
function fetchCount(re: RegExp): number {
  return vi.mocked(globalThis.fetch).mock.calls.filter((c) => re.test(`${(c[1] as RequestInit | undefined)?.method ?? 'GET'} ${String(c[0])}`)).length
}

// 線が切れた（つなぎ直しの前の本数を返す）。
async function cutLine(): Promise<number> {
  await connect()
  act(() => {
    lastSocket().serverClose(1006)
  })
  await screen.findByText(/接続が切れています/)
  return FakeWebSocket.instances.length
}

// 通信が戻った合図で、すぐつなぎ直し、hello を届ける。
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

// ログインの画面で、ログインし直す。
async function loginAgain(s: Scene) {
  const id = await screen.findByLabelText('ユーザー ID')
  await locMatch(/^\/login/)
  await s.user.type(id, 'taro')
  await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
  await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
}

// 書きかけの文を入れて、知らせの枠（Q-66）を出せる状態にする（会話 8）。
async function typeDraft(s: Scene, text = '書きかけの文です') {
  await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), text)
}

// 会話 8 に書きかけを入れたところから始める。
async function draft8(o: Parameters<typeof begin>[1] = {}): Promise<Scene> {
  const s = begin('/w/3/c/8', o)
  await typeDraft(s)
  return s
}

// 会話 8 が消された知らせ（今の画面の上に枠が出る）。
async function deleteChannel8(s: Scene): Promise<HTMLElement> {
  await connect()
  s.mw.deleteChannelAndNotify(8)
  return screen.findByText(NOTICE_8)
}

// 知らせの枠の「閉じる」を押して、枠が消えるのを待つ。
async function closeNotice(s: Scene) {
  await s.user.click(screen.getByRole('button', { name: '閉じる' }))
  await waitFor(() => expect(screen.queryByText(NOTICE_8)).toBeNull())
}

// 会話の列（見出しのない画面の、フォーカスの行き先）。
function expectMainColumnFocus() {
  return waitFor(() => {
    const active = document.activeElement
    expect(active?.matches('section.ws-main'), `フォーカスが会話の列にない（今は ${active?.tagName}.${active?.className}）`).toBe(true)
  })
}
const expectHeadingFocus = (name: string | RegExp) => waitFor(() => expect(screen.getByRole('heading', { name })).toHaveFocus())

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
    // 新しい人（番号 2）のつもりで送った呼び出し。
    newPersonCalls: () => wrapped.mock.calls.filter((c) => new Headers((c[1] as RequestInit | undefined)?.headers).get('x-raisechat-user') === '2').length,
  }
}

// 返事を止めたい呼び出しだけを止める fetch（url の正規表現に合うもの）。
function holdFetch(re: RegExp) {
  const inner = globalThis.fetch
  const g = gate()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (re.test(String(input))) {
        await g.promise
      }
      return inner(input, init)
    }),
  )
  return g
}

const NEXT = '/w/3/c/7'

// 検索の札は、当たった言葉を囲むので、文字が分かれる。画面全体の文字で見る。
const bodyHas = (text: string) => (document.body.textContent ?? '').includes(text)

// 「ブラウザの進む」の共通の確かめ：次の 1 件へ進む。進んだ先の印は、その 1 件のもの（印のない会話なら、「←」は置き換え）。
async function forwardGoesToNext(s: Scene, next: 'conversation' | 'exit' | 'loading') {
  const here = currentLocation()
  const showsNext = async () => {
    if (next === 'conversation') {
      await waitKind('conversation')
    } else if (next === 'exit') {
      await waitKind('exit')
    } else {
      await screen.findAllByText(WAIT_TEXT)
    }
  }
  await pushTo(NEXT)
  await loc(NEXT)
  await showsNext()
  await browserBack()
  await loc(here)
  await browserForward()
  await loc(NEXT)
  await showsNext()
  if (next === 'conversation') {
    // 進んだ先の 1 件には、前の画面の印は付いていない：「←」は置き換え。
    await expectBackReplaces(s)
  }
}

// =====================================================================
// 列 1：ブラウザの「進む」
// =====================================================================

describe('4.8 表 1 の続き：ブラウザの「進む」', () => {
  it('一覧 × ブラウザの「進む」：次の 1 件の画面（印もその 1 件のもの）', async () => {
    const s = await ROWS.一覧()
    await s.user.click(listLink('dev'))
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await s.user.click(mustBackToList())
    await loc('/w/3')
    await waitKind('list')
    await browserForward()
    await loc('/w/3/c/9')
    await waitKind('conversation')
    // 一覧から押した 1 件の印がその 1 件のものなら、「←」は履歴を 1 つ戻る。
    await expectBackPops(s)
  })

  it('会話（一覧から） × ブラウザの「進む」：（同じ）次の 1 件の画面（前の画面の印は引きつがない）', async () => {
    const s = await ROWS.会話一覧から()
    await forwardGoesToNext(s, 'conversation')
  })

  it('会話（ほかから） × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.会話ほかから()
    await forwardGoesToNext(s, 'conversation')
  })

  it('スレッド（会話から開いた） × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.スレッド会話から()
    await forwardGoesToNext(s, 'conversation')
  })

  it('スレッド（URL・通知から直接） × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.スレッド直接()
    await forwardGoesToNext(s, 'conversation')
  })

  it('検索の結果 × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.検索の結果()
    await forwardGoesToNext(s, 'conversation')
  })

  it('見つからない会話・消されたチャンネルの場所 × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.見つからない会話()
    await forwardGoesToNext(s, 'conversation')
  })

  it('退出・読み込めない・見つからないワークスペース × ブラウザの「進む」：（同じ）次の 1 件の画面（退出の画面）', async () => {
    const s = await ROWS.退出()
    await forwardGoesToNext(s, 'exit')
  })

  it('読み込み中のワークスペース × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.読み込み中()
    await forwardGoesToNext(s, 'loading')
    s.release()
  })

  it('検索の読み込み途中 × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.検索の読み込み途中()
    await forwardGoesToNext(s, 'loading')
    s.release()
  })

  it('会話の確かめの途中 × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.確かめの途中()
    await forwardGoesToNext(s, 'conversation')
    s.release()
  })

  it('会話の確かめの失敗 × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.確かめの失敗()
    await forwardGoesToNext(s, 'conversation')
  })

  it('DM の会話 × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.DM一覧から()
    await forwardGoesToNext(s, 'conversation')
  })

  it('ワークスペースの設定（S-07） × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.設定S07()
    await forwardGoesToNext(s, 'conversation')
  })

  it('自分の設定（S-08） × ブラウザの「進む」：（同じ）次の 1 件の画面', async () => {
    const s = await ROWS.自分の設定S08()
    await forwardGoesToNext(s, 'conversation')
  })
})

// =====================================================================
// 列 2：中へ進む操作
// =====================================================================

describe('4.8 表 1 の続き：中へ進む操作', () => {
  it('一覧 × 中へ進む操作：行を押す → 会話（一覧から）。「←」は履歴を 1 つ戻る', async () => {
    const s = await ROWS.一覧()
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await expectBackPops(s)
  })

  it('一覧 × 中へ進む操作：検索する → 検索の結果（一覧の検索から）。「←」は履歴を 1 つ戻る', async () => {
    const s = await ROWS.一覧()
    await searchFromList(s)
    await expectBackPops(s)
    await waitKind('list')
  })

  it('会話（一覧から） × 中へ進む操作：「スレッドで返信」 → スレッド（会話から開いた）', async () => {
    const s = await ROWS.会話一覧から()
    await openThreadByReplyButton(s)
    // 足した 1 件を、「←」で 1 つ戻る。
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
  })

  it('会話（ほかから） × 中へ進む操作：会話（一覧から）と同じ（「スレッドで返信」 → スレッド）', async () => {
    const s = await ROWS.会話ほかから()
    await openThreadByReplyButton(s)
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
  })

  it('スレッド（会話から開いた） × 中へ進む操作：（なし：スレッドの中に、さらに進む先はない）「スレッドで返信」が出ない', async () => {
    const s = await ROWS.スレッド会話から()
    for (const body of ['返信1', '本文2']) {
      for (const el of screen.queryAllByText(body)) {
        const row = (el.closest('li') ?? el.parentElement) as HTMLElement
        await s.user.hover(row)
        act(() => row.focus())
      }
    }
    expect(screen.queryByRole('button', { name: 'スレッドで返信' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^返信 2 件/ })).toBeNull()
  })

  it('スレッド（URL・通知から直接） × 中へ進む操作：（なし）「スレッドで返信」が出ない', async () => {
    const s = await ROWS.スレッド直接()
    for (const body of ['返信1', '本文2']) {
      for (const el of screen.queryAllByText(body)) {
        const row = (el.closest('li') ?? el.parentElement) as HTMLElement
        await s.user.hover(row)
        act(() => row.focus())
      }
    }
    expect(screen.queryByRole('button', { name: 'スレッドで返信' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^返信 2 件/ })).toBeNull()
  })

  it('検索の結果 × 中へ進む操作：結果を押す → 会話（ほかから。「←」は一覧へ置き換え。Q-298）', async () => {
    const s = await ROWS.検索の結果()
    await clickSearchCard(s)
    await locMatch(/^\/w\/3\/c\/8/)
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('見つからない会話・消されたチャンネルの場所 × 中へ進む操作：「#〇〇 へ」 → 会話（ほかから）', async () => {
    const s = await ROWS.消されたチャンネルの場所()
    await s.user.click(await screen.findByText(/#general へ/))
    await loc('/w/3/c/7')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('退出・読み込めない・見つからないワークスペース × 中へ進む操作：「〇〇へ移る」 → その一覧', async () => {
    const s = await ROWS.退出()
    await s.user.click(await screen.findByRole('link', { name: '「デザイン」へ移る' }))
    await loc('/w/4')
    await waitKind('list')
  })

  it('退出・読み込めない・見つからないワークスペース × 中へ進む操作：「もう一度試す」 → 読み込み中', async () => {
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
    await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    expect((await screen.findAllByText(WAIT_TEXT)).length).toBeGreaterThan(0)
    expect(channelNav()).toBeNull()
    g.open()
    await waitKind('list')
  })

  it('読み込み中のワークスペース × 中へ進む操作：（なし）進む先がない（一覧も会話も出ていない。上の「ワークスペースを選ぶ」だけ）', async () => {
    const s = await ROWS.読み込み中()
    expect(channelNav()).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
    expect(screen.queryByRole('link', { name: /random/ })).toBeNull()
    expect(pickButton()).not.toBeNull()
    s.release()
  })

  it('検索の読み込み途中 × 中へ進む操作：検索の結果と同じ（結果を押す → 会話（ほかから））', async () => {
    const s = await ROWS.検索の読み込み途中()
    await clickSearchCard(s)
    await locMatch(/^\/w\/3\/c\/8/)
    // 一覧を待っている間は、会話の場所も「読み込み中のワークスペース」の形（「←」はなく、上に「ワークスペースを選ぶ」）。読めたら会話の画面。
    expect(pickButton()).not.toBeNull()
    s.release()
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('会話の確かめの途中 × 中へ進む操作：（なし）進む先がない（メッセージの入力欄も、メッセージの行も、スレッドへの入り口もない）', async () => {
    const s = await ROWS.確かめの途中()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'スレッドで返信' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^返信 \d+ 件/ })).toBeNull()
    s.release()
  })

  it('会話の確かめの失敗 × 中へ進む操作：「もう一度試す」 → 確かめの途中', async () => {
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
    await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    expect((await screen.findAllByText(WAIT_TEXT)).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull()
    g.open()
  })

  it('DM の会話 × 中へ進む操作：会話（一覧から）と同じ（「スレッドで返信」 → スレッド）', async () => {
    const s = await ROWS.DM一覧から()
    await openThreadByReplyButton(s, 20)
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/20')
    expect(lastAction()).toBe('POP')
  })

  it('ワークスペースの設定（S-07） × 中へ進む操作：（なし。ここから進む先は「戻る」だけ）戻ると一覧の画面。「←」は出ない', async () => {
    const s = await ROWS.設定S07()
    expect(backToList()).toBeNull()
    expect(backToConv()).toBeNull()
    await s.user.click(screen.getByRole('link', { name: '戻る' }))
    await loc('/w/3')
    await waitKind('list')
  })

  it('自分の設定（S-08） × 中へ進む操作：「設定」 → そのワークスペースの設定（S-07）', async () => {
    const s = await ROWS.自分の設定S08()
    await s.user.click((await screen.findAllByRole('link', { name: /^設定/ }))[0] as HTMLElement)
    await loc('/w/3/settings')
    expect(await screen.findByRole('link', { name: '戻る' })).toBeInTheDocument()
  })
})

// =====================================================================
// 列 3：知らせの「閉じる」
// =====================================================================

describe('4.8 表 1 の続き：知らせの「閉じる」', () => {
  it('一覧 × 知らせの「閉じる」：枠が消え、フォーカスはワークスペースの名前の見出し（4.4）', async () => {
    const s = await draft8()
    await s.user.click(mustBackToList())
    await loc('/w/3')
    await waitKind('list')
    // 「←」で着いた行（#random）は、これから消える。ほかの行にフォーカスを置いておく（行の消える場面は、この表にない）。
    act(() => (switchButton() as HTMLElement).focus())
    await deleteChannel8(s)
    await closeNotice(s)
    await expectHeadingFocus(/開発チーム/)
  })

  it('会話（一覧から） × 知らせの「閉じる」：枠が消え、フォーカスは会話の名前', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await typeDraft(s)
    await s.user.click(mustBackToList())
    await openFromList(s, 'dev', 9)
    await deleteChannel8(s)
    await closeNotice(s)
    await expectHeadingFocus('# dev')
  })

  it('会話（ほかから） × 知らせの「閉じる」：会話（一覧から）と同じ（枠が消え、フォーカスは会話の名前）', async () => {
    const s = await draft8()
    await pushTo('/w/3/c/9')
    await screen.findByRole('heading', { name: '# dev' })
    await deleteChannel8(s)
    await closeNotice(s)
    await expectHeadingFocus('# dev')
  })

  it('スレッド（会話から開いた） × 知らせの「閉じる」：枠が消え、フォーカスはスレッドの見出し', async () => {
    const s = await draft8()
    await pushTo('/w/3/c/9')
    await openThreadByCount(s, 9)
    await deleteChannel8(s)
    await closeNotice(s)
    await expectHeadingFocus('スレッド')
  })

  it('スレッド（URL・通知から直接） × 知らせの「閉じる」：スレッド（会話から開いた）と同じ', async () => {
    const s = await draft8()
    await pushTo('/w/3/c/9?thread=2')
    await waitKind('thread')
    await deleteChannel8(s)
    await closeNotice(s)
    await expectHeadingFocus('スレッド')
  })

  it('検索の結果 × 知らせの「閉じる」：枠が消え、フォーカスは会話の列（見出しのない画面。4.6 と同じ）', async () => {
    const s = await draft8()
    await pushTo(SEARCH_URL)
    await waitKind('search')
    await deleteChannel8(s)
    await closeNotice(s)
    await expectMainColumnFocus()
  })

  it('見つからない会話（一覧にあるのに読み込みが「見つかりません」） × 知らせの「閉じる」：枠が消え、フォーカスは会話の名前', async () => {
    const s = await draft8({ prepare: missing9 })
    await pushTo('/w/3/c/9')
    expect((await screen.findAllByText(/見つかりません。/)).length).toBeGreaterThan(0)
    await deleteChannel8(s)
    await closeNotice(s)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: '# dev' })))
  })

  it('見つからない会話（ない番号。「見つかりません」だけの画面） × 知らせ：枠を出さず、一覧に戻ったときに出す（Q-302）', async () => {
    const s = await draft8()
    await pushTo('/w/3/c/999')
    expect((await screen.findAllByText(/見つかりません。/)).length).toBeGreaterThan(0)
    await connect()
    s.mw.deleteChannelAndNotify(8)
    // 知らせを受けて一覧を読み直し終えるまで待ってから、枠が出ていないことを見る。
    await settleFor(300)
    expect(screen.queryByText(NOTICE_8)).toBeNull()
    await s.user.click(screen.getByRole('button', { name: '一覧へ戻る' }))
    await waitKind('list')
    // 知らせは捨てずに持っていて、一覧で出る（書きかけも残る）。
    expect(await screen.findByText(NOTICE_8)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '書きかけの文' })).toHaveValue('書きかけの文です')
  })

  it('消されたチャンネルの場所 × 知らせの「閉じる」：枠が消え、フォーカスは会話の列（会話の名前のない場所）', async () => {
    const s = await draft8({ prepare: deleted11 })
    await pushTo('/w/3/c/11')
    expect(await screen.findByText('このチャンネルは削除されました。')).toBeInTheDocument()
    await deleteChannel8(s)
    await closeNotice(s)
    await expectMainColumnFocus()
  })

  it('退出・読み込めない・見つからないワークスペース × 知らせの「閉じる」：（枠は出さない）退出の画面にチャンネルの知らせの枠は出ない', async () => {
    const s = await draft8()
    await deleteChannel8(s)
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    await settleFor(80)
    expect(screen.queryByText(NOTICE_8)).toBeNull()
  })

  it('読み込み中のワークスペース × 知らせの「閉じる」：（枠は出さない）読み込み中の画面に知らせの枠は出ない', async () => {
    const s = await draft8()
    await deleteChannel8(s)
    const g = holdWs(s.mw)
    reloadWith(['/w/3'])
    await screen.findAllByText(WAIT_TEXT)
    await settleFor(80)
    expect(screen.queryByText(NOTICE_8)).toBeNull()
    expect(screen.queryByRole('button', { name: '閉じる' })).toBeNull()
    g.open()
  })

  it('検索の読み込み途中 × 知らせの「閉じる」：検索の結果と同じ（枠が消え、フォーカスは会話の列）', async () => {
    const s = await draft8()
    await deleteChannel8(s)
    const g = holdWs(s.mw)
    reloadWith([SEARCH_URL])
    await screen.findAllByText(WAIT_TEXT)
    await screen.findByText(NOTICE_8)
    await closeNotice(s)
    await expectMainColumnFocus()
    g.open()
  })

  it('会話の確かめの途中 × 知らせの「閉じる」：枠が消え、フォーカスは会話の列', async () => {
    const s = await draft8({ prepare: (mw) => void hold100(mw) })
    await pushTo('/w/3/c/100')
    await screen.findAllByText(WAIT_TEXT)
    await deleteChannel8(s)
    await closeNotice(s)
    await expectMainColumnFocus()
  })

  it('会話の確かめの失敗 × 知らせの「閉じる」：会話の確かめの途中と同じ', async () => {
    const s = await draft8({ prepare: fail100 })
    await pushTo('/w/3/c/100')
    await screen.findByRole('button', { name: 'もう一度試す' })
    await deleteChannel8(s)
    await closeNotice(s)
    await expectMainColumnFocus()
  })

  it('DM の会話 × 知らせの「閉じる」：会話（一覧から）と同じ（枠が消え、フォーカスは会話の名前）', async () => {
    const s = await draft8({ prepare: dmWithParent })
    await pushTo('/w/3/c/20')
    await screen.findByRole('heading', { name: /鈴木 次郎/ })
    await deleteChannel8(s)
    await closeNotice(s)
    await expectHeadingFocus(/鈴木 次郎/)
  })

  it('ワークスペースの設定（S-07） × 知らせの「閉じる」：（枠は出さない）設定の画面に知らせの枠は出ない', async () => {
    const s = await draft8({ world: { owner: true } })
    await pushTo('/w/3/settings')
    await screen.findByRole('link', { name: '戻る' })
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await settleFor(120)
    expect(screen.queryByText(NOTICE_8)).toBeNull()
    expect(screen.queryByRole('button', { name: '閉じる' })).toBeNull()
  })

  it('自分の設定（S-08） × 知らせの「閉じる」：（枠は出さない）自分の設定の画面に知らせの枠は出ない', async () => {
    const s = await draft8()
    await pushTo('/me')
    await screen.findByRole('heading', { name: '自分の設定' })
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await settleFor(120)
    expect(screen.queryByText(NOTICE_8)).toBeNull()
    expect(screen.queryByRole('button', { name: '閉じる' })).toBeNull()
  })
})

// =====================================================================
// 列 4：ログイン切れ（Q-299：ログインのあと、同じ場所・同じ印で戻る）
// =====================================================================

// ログインの期限が切れて、ログインの画面へ移り、ログインし直して、同じ場所に戻るまで。
// release があれば、止めておいた返事を（401 で）返して切れたことに気づかせる。なければ、一覧を読み直させる知らせを送る。
async function expireAndLogin(s: Scene, o: { release?: () => void } = {}) {
  const here = currentLocation()
  await connect()
  s.mw.expireLogin()
  if (o.release !== undefined) {
    o.release()
  } else {
    push({ type: 'channels', workspace_id: 3 })
    push({ type: 'members', workspace_id: 3 })
  }
  await loginAgain(s)
  // 場所の言葉は、ログインのあとに、記号を崩さない形（%E4…）になることがある。読み戻した形で比べる。
  await waitFor(() => expect(decodeURIComponent(currentLocation())).toBe(decodeURIComponent(here)))
}

describe('4.8 表 1 の続き：ログイン切れ', () => {
  it('一覧 × ログイン切れ：ログインの画面へ。ログインのあと、同じ場所・同じ印で戻る（Q-299）', async () => {
    const s = await ROWS.一覧()
    await expireAndLogin(s)
    await waitKind('list')
    // 履歴が増えていない：「戻る」で、最初の 1 件に戻る。
    await browserBack()
    await loc(E0)
  })

  it('会話（一覧から） × ログイン切れ：（同じ）ログインのあと、同じ場所・「一覧から来た」の印も戻る（Q-299）', async () => {
    const s = await ROWS.会話一覧から()
    await expireAndLogin(s)
    await waitKind('conversation')
    // 印が戻っていれば、「←」は履歴を 1 つ戻り、そのあとのブラウザの「戻る」は最初の 1 件に着く。
    await expectBackPops(s)
    await browserBack()
    await loc(E0)
  })

  it('会話（ほかから） × ログイン切れ：（同じ）ログインのあと、同じ場所。印は付かない（「←」は置き換え。Q-299）', async () => {
    const s = await ROWS.会話ほかから()
    await expireAndLogin(s)
    await waitKind('conversation')
    await expectBackReplaces(s)
    await browserBack()
    await loc(E0)
  })

  it('スレッド（会話から開いた） × ログイン切れ：（同じ。閉じるときも 1 つ戻る）足した 1 件の印も戻る（Q-299）', async () => {
    const s = await ROWS.スレッド会話から()
    await expireAndLogin(s)
    await waitKind('thread')
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
    // 会話の「一覧から来た」の印も、そのまま残っている。
    await expectBackPops(s)
    await browserBack()
    await loc(E0)
  })

  it('スレッド（URL・通知から直接） × ログイン切れ：（同じ）ログインのあと、同じ場所。「←」は会話に置き換え', async () => {
    const s = await ROWS.スレッド直接()
    await expireAndLogin(s)
    await waitKind('thread')
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('REPLACE')
    await browserBack()
    await loc(E0)
  })

  it('検索の結果 × ログイン切れ：（同じ）ログインのあと、同じ場所・「一覧の検索から来た」の印も戻る（Q-299）', async () => {
    const s = await ROWS.検索の結果()
    await expireAndLogin(s)
    await waitKind('search')
    await expectBackPops(s)
    await browserBack()
    await loc(E0)
  })

  it('見つからない会話・消されたチャンネルの場所 × ログイン切れ：（同じ）ログインのあと、同じ場所・印も戻る（Q-299）', async () => {
    const s = await ROWS.見つからない会話()
    await expireAndLogin(s)
    await waitKind('conversation')
    await expectBackPops(s)
    await browserBack()
    await loc(E0)
  })

  it('退出・読み込めない・見つからないワークスペース × ログイン切れ：（同じ）ログインのあと、同じ場所（退出の画面）', async () => {
    const s = await ROWS.退出()
    await expireAndLogin(s)
    await waitKind('exit')
    await browserBack()
    await loc(E0)
  })

  it('読み込み中のワークスペース × ログイン切れ：（同じ）読み込みの返事が 401 で、ログインのあと、同じ場所', async () => {
    const s = await ROWS.読み込み中()
    await expireAndLogin(s, { release: s.release })
    await waitKind('list')
    await browserBack()
    await loc(E0)
  })

  it('検索の読み込み途中 × ログイン切れ：（同じ）ログインのあと、同じ場所（検索の結果）', async () => {
    const s = await ROWS.検索の読み込み途中()
    await expireAndLogin(s, { release: s.release })
    await waitKind('search')
    await browserBack()
    await loc(E0)
  })

  it('会話の確かめの途中 × ログイン切れ：（同じ）確かめの返事が 401 で、ログインのあと、同じ場所', async () => {
    const s = await ROWS.確かめの途中()
    await expireAndLogin(s, { release: s.release })
    await waitKind('conversation')
    await browserBack()
    await loc(E0)
  })

  it('会話の確かめの失敗 × ログイン切れ：（同じ）ログインのあと、同じ場所', async () => {
    const s = await ROWS.確かめの失敗()
    await expireAndLogin(s)
    await waitKind('conversation')
    await browserBack()
    await loc(E0)
  })

  it('DM の会話 × ログイン切れ：（同じ）ログインのあと、同じ場所・印も戻る（Q-299）', async () => {
    const s = await ROWS.DM一覧から()
    await expireAndLogin(s)
    await waitKind('conversation')
    await expectBackPops(s)
    await browserBack()
    await loc(E0)
  })

  it('ワークスペースの設定（S-07） × ログイン切れ：（同じ）ログインのあと、同じ場所', async () => {
    const s = await ROWS.設定S07()
    await expireAndLogin(s)
    expect(await screen.findByRole('link', { name: '戻る' })).toBeInTheDocument()
    await browserBack()
    await loc(E0)
  })

  it('自分の設定（S-08） × ログイン切れ：（同じ）ログインのあと、同じ場所', async () => {
    const s = await ROWS.自分の設定S08()
    await expireAndLogin(s)
    expect(await screen.findByRole('heading', { name: '自分の設定' })).toBeInTheDocument()
    await browserBack()
    await loc(E0)
  })
})

// =====================================================================
// 列 5：つながり直し
// =====================================================================

const newRoom = { id: 12, kind: 'channel', name: 'newroom', is_private: false, is_general: false, joined: true, member_count: 2 } as const

describe('4.8 表 1 の続き：つながり直し', () => {
  it('一覧 × つながり直し：その場で一覧を読み直す', async () => {
    const s = await ROWS.一覧()
    const before = await cutLine()
    const reads = fetchCount(/^GET \/api\/workspaces\/3$/)
    s.mw.w.channels = [...s.mw.w.channels, { ...newRoom }]
    await restoreLine(before)
    expect(await screen.findByRole('link', { name: /newroom/ })).toBeInTheDocument()
    expect(fetchCount(/^GET \/api\/workspaces\/3$/)).toBeGreaterThan(reads)
    await loc('/w/3')
  })

  it('会話（一覧から） × つながり直し：その場で取り直す（C-06）', async () => {
    const s = await ROWS.会話一覧から()
    const before = await cutLine()
    s.mw.w.msgs[8]?.push(mk(5, jiro))
    await restoreLine(before)
    expect(await screen.findByText('本文5')).toBeInTheDocument()
    await loc('/w/3/c/8')
  })

  it('会話（ほかから） × つながり直し：（同じ）その場で取り直す', async () => {
    const s = await ROWS.会話ほかから()
    const before = await cutLine()
    s.mw.w.msgs[8]?.push(mk(5, jiro))
    await restoreLine(before)
    expect(await screen.findByText('本文5')).toBeInTheDocument()
    await loc('/w/3/c/8')
  })

  async function threadReconnect(s: Scene) {
    const before = await cutLine()
    const mainReads = fetchCount(/^GET \/api\/workspaces\/3\/conversations\/8\/messages(\?|$)/)
    const replyReads = fetchCount(/\/messages\/2\/replies/)
    s.mw.w.msgs[8]?.push(mk(5, jiro))
    const t = s.mw.w.thread
    if (t !== null) {
      t.replies = [...t.replies, { ...mk(3, jiro), id: 1003, parent_id: 2, body: '返信3' }]
      t.lastSeq = 3
    }
    await restoreLine(before)
    // スレッドの返信と、本流の両方を取り直す。
    expect(await screen.findByText('返信3')).toBeInTheDocument()
    expect(await screen.findByText('本文5')).toBeInTheDocument()
    expect(fetchCount(/^GET \/api\/workspaces\/3\/conversations\/8\/messages(\?|$)/)).toBeGreaterThan(mainReads)
    expect(fetchCount(/\/messages\/2\/replies/)).toBeGreaterThan(replyReads)
    await loc('/w/3/c/8?thread=2')
  }

  it('スレッド（会話から開いた） × つながり直し：スレッドと本流の両方を取り直す', async () => {
    await threadReconnect(await ROWS.スレッド会話から())
  })

  it('スレッド（URL・通知から直接） × つながり直し：（同じ）スレッドと本流の両方を取り直す', async () => {
    await threadReconnect(await ROWS.スレッド直接())
  })

  const searchHit = { conv: { id: 8, kind: 'channel', name: 'random', is_private: false }, msg: { ...mk(12, jiro), id: 12, body: '会議の追加' } }

  it('検索の結果 × つながり直し：結果は変えない（探し直すのは人が押したときだけ。S-06）', async () => {
    const s = await ROWS.検索の結果()
    await waitFor(() => expect(bodyHas('会議の件')).toBe(true))
    const before = await cutLine()
    const searches = fetchCount(/^GET \/api\/workspaces\/3\/search/)
    s.mw.searchItems.push(searchHit)
    await restoreLine(before)
    await settleFor(150)
    expect(bodyHas('会議の件')).toBe(true)
    expect(bodyHas('会議の追加')).toBe(false)
    expect(fetchCount(/^GET \/api\/workspaces\/3\/search/)).toBe(searches)
  })

  it('見つからない会話・消されたチャンネルの場所 × つながり直し：（同じ）結果は変えない（同じ画面のまま）', async () => {
    await ROWS.見つからない会話()
    const before = await cutLine()
    await restoreLine(before)
    await settleFor(150)
    expect((await screen.findAllByText(/見つかりません。/)).length).toBeGreaterThan(0)
    await loc('/w/3/c/9')
    await waitKind('conversation')
  })

  it('退出・読み込めない・見つからないワークスペース × つながり直し：読めなかった画面は読み直す', async () => {
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = firstThen(
          () => json(500, { code: 'internal', message: 'x' }),
          () => mw.detail3(),
        )
      },
    })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    const before = await cutLine()
    await restoreLine(before)
    await waitKind('list')
    expect(s.vp.narrow).toBe(true)
  })

  it('退出・読み込めない・見つからないワークスペース × つながり直し：退出の画面は変えない', async () => {
    await ROWS.退出()
    const before = await cutLine()
    await restoreLine(before)
    await settleFor(150)
    await waitKind('exit')
    expect(screen.getAllByRole('heading', { name: /退出になりました/ })).toHaveLength(1)
    await loc('/w/3')
  })

  it('読み込み中のワークスペース × つながり直し：前の読みを捨てて読み直す（Q-654）。「読み込んでいます」のまま', async () => {
    const s = await ROWS.読み込み中()
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.getAllByText(WAIT_TEXT).length).toBeGreaterThan(0)
    expect(screen.queryByRole('alert')).toBeNull()
    s.release()
    await waitKind('list')
  })

  it('検索の読み込み途中 × つながり直し：一覧は前の読みを捨てて読み直す（Q-654）。結果は変えない', async () => {
    const s = await ROWS.検索の読み込み途中()
    await waitFor(() => expect(bodyHas('会議の件')).toBe(true))
    const before = await cutLine()
    s.mw.searchItems.push(searchHit)
    await restoreLine(before)
    await settleFor(120)
    expect(screen.getAllByText(WAIT_TEXT).length).toBeGreaterThan(0)
    expect(bodyHas('会議の追加')).toBe(false)
    s.release()
    await waitKind('search')
    expect(bodyHas('会議の追加')).toBe(false)
  })

  it('会話の確かめの途中 × つながり直し：確かめを続ける', async () => {
    const s = await ROWS.確かめの途中()
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.getAllByText(WAIT_TEXT).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull()
    s.release()
    await waitFor(() => expect(screen.queryAllByText(WAIT_TEXT)).toHaveLength(0))
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull()
  })

  it('会話の確かめの失敗 × つながり直し：確かめ直す', async () => {
    const s = begin([E0, '/w/3/c/100'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides[KEY_100] = firstThen(
          () => json(500, { code: 'internal', message: 'x' }),
          () => mw.w.openPage(100),
        )
      },
    })
    await screen.findByRole('button', { name: 'もう一度試す' })
    const before = await cutLine()
    await restoreLine(before)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull())
    expect(s.mw.w.count(/conversations\/100\/messages/)).toBeGreaterThan(1)
  })

  it('DM の会話 × つながり直し：（同じ）その場で取り直す', async () => {
    const s = await ROWS.DM一覧から()
    const before = await cutLine()
    s.mw.w.msgs[20]?.push(mk(3, jiro))
    await restoreLine(before)
    expect(await screen.findByText('本文3')).toBeInTheDocument()
    await loc('/w/3/c/20')
  })

  it('ワークスペースの設定（S-07） × つながり直し：その場で一覧を読み直す（S-07）', async () => {
    const s = await ROWS.設定S07()
    const before = await cutLine()
    s.mw.w.channels = [...s.mw.w.channels, { ...newRoom }]
    await restoreLine(before)
    expect(await screen.findByText(/newroom/)).toBeInTheDocument()
    await loc('/w/3/settings')
  })

  it('自分の設定（S-08） × つながり直し：その場で読み直す（S-08）', async () => {
    const s = await ROWS.自分の設定S08()
    const before = await cutLine()
    s.mw.w.workspaces = [...s.mw.w.workspaces, { id: 5, name: '営業', is_owner: false }]
    await restoreLine(before)
    expect(await screen.findByText(/営業/)).toBeInTheDocument()
    await loc('/me')
  })
})

// =====================================================================
// 列 6：ほかのタブで、ログアウト・別の人がログイン
// =====================================================================

// ほかのタブでログアウトした（サーバーの札が消えた）。このタブは、画面に戻ったときにログインの画面へ。
async function logoutElsewhere(s: Scene) {
  s.mw.expireLogin()
  await returnToTab()
  await locMatch(/^\/login/)
  expect(await screen.findByLabelText('ユーザー ID')).toBeInTheDocument()
}

// ほかのタブで別の人（次郎）がログインした。このタブは、画面に戻ったときに、その人の画面に作り直す。
async function otherPersonElsewhere() {
  const sw = userSwitch()
  sw.switchToJiro()
  await returnToTab()
  // 作り直したあとの呼び出しには、新しい人の番号（2）が付く。ログインの画面には移らない。
  await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
  expect(currentLocation()).not.toMatch(/^\/login/)
}

const ROW6: [string, () => Promise<Scene>][] = [
  ['一覧', ROWS.一覧],
  ['会話（一覧から）', ROWS.会話一覧から],
  ['会話（ほかから）', ROWS.会話ほかから],
  ['スレッド（会話から開いた）', ROWS.スレッド会話から],
  ['スレッド（URL・通知から直接）', ROWS.スレッド直接],
  ['検索の結果', ROWS.検索の結果],
  ['見つからない会話・消されたチャンネルの場所', ROWS.見つからない会話],
  ['退出・読み込めない・見つからないワークスペース', ROWS.退出],
  ['読み込み中のワークスペース', ROWS.読み込み中],
  ['検索の読み込み途中', ROWS.検索の読み込み途中],
  ['会話の確かめの途中', ROWS.確かめの途中],
  ['会話の確かめの失敗', ROWS.確かめの失敗],
  ['DM の会話', ROWS.DM一覧から],
  ['ワークスペースの設定（S-07）', ROWS.設定S07],
  ['自分の設定（S-08）', ROWS.自分の設定S08],
]

describe('4.8 表 1 の続き：ほかのタブで、ログアウト・別の人がログイン', () => {
  for (const [name, build] of ROW6) {
    const same = name === '一覧' ? '' : '（同じ）'
    it(`${name} × ほかのタブで、ログアウト・別の人がログイン：${same}ログアウト → 次に画面へ戻ったときにログインの画面へ`, async () => {
      const s = await build()
      await logoutElsewhere(s)
    })

    it(`${name} × ほかのタブで、ログアウト・別の人がログイン：${same}別の人 → その人の画面に作り直す（C-11）`, async () => {
      await build()
      await otherPersonElsewhere()
    })
  }
})

// =====================================================================
// 表 3：スレッドの親が消えた／2 回押し／返事が遅れて届く
// =====================================================================

// 「←」を押した直後に、続けてもう 1 回押す（同じ要素への 2 回目の押す操作）。
function pressTwice(el: HTMLElement) {
  act(() => {
    fireEvent.click(el)
    fireEvent.click(el)
  })
}

// 2 回押しの共通の確かめ：行き先に着いて、少し待っても、そこから動かない。
async function staysAt(path: string) {
  await loc(path)
  await settleFor(120)
  await loc(path)
}

describe('4.8 表 3：スレッドの親が消えた', () => {
  // 親が消えた（返信 0 件で消えた）とき。スレッドを開いている行だけ、確かめられる。
  const parentGone = {
    id: 2,
    seq: 2,
    user: jiro,
    body: '',
    created_at: new Date(2026, 11, 9, 10, 20).toISOString(),
    edited_at: null,
    change_seq: 1,
    deleted: true,
    parent_id: null,
    reply_count: 0,
    last_reply_at: null,
    reactions: [],
    attachments: [],
    mentions: [],
    mentions_channel: false,
    reply_mentions_me: false,
  }

  // 親が消えたあとの、スレッドの読み込みの返事。
  function parentDeletedReplies(): Response {
    return json(200, { parent: parentGone, messages: [], has_older: false, has_newer: false, last_change: 1, last_seq: 0 })
  }

  it('スレッド（会話から開いた） × スレッドの親が消えた：スレッドの列に「このメッセージは削除されました」（F-14）。「←」はいつもどおり', async () => {
    const s = await ROWS.スレッド会話から()
    await connect()
    // 親が消えた：これから先のスレッドの読み込みは、消された親を返す。本流の変化にも、消された親が入る。
    s.mw.w.overrides['GET /api/workspaces/3/conversations/8/messages/2/replies'] = parentDeletedReplies
    s.mw.w.overrides['GET /api/workspaces/3/conversations/8/messages?changed_after=0'] = () =>
      json(200, { messages: [parentGone], has_more: false, last_change: 1, last_seq: 4 })
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 })
    expect(await screen.findByText(/このメッセージは削除されました。?$/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '返信' })).toBeNull()
    // 「←」はいつもどおり、足した 1 件を 1 つ戻る。
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
  })

  it('スレッド（URL・通知から直接） × スレッドの親が消えた：（同じ）スレッドの列に「このメッセージは削除されました」。「←」は会話に置き換え', async () => {
    const s = begin([E0, '/w/3/c/8?thread=2'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/8/messages/2/replies'] = parentDeletedReplies
      },
    })
    await waitKind('thread')
    expect(await screen.findByText('このメッセージは削除されました。')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '返信' })).toBeNull()
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('REPLACE')
  })
})

describe('4.8 表 3：2 回押し', () => {
  it('一覧 × 2 回押し：行を続けて 2 回：移るのは 1 回（4.2）', async () => {
    const s = await ROWS.一覧()
    pressTwice(listLink('random'))
    await loc('/w/3/c/8')
    await waitKind('conversation')
    // 履歴に積んだのが 1 つなら、「←」で一覧に戻る（同じ会話には戻らない）。
    await s.user.click(mustBackToList())
    await staysAt('/w/3')
    await waitKind('list')
  })

  it('会話（一覧から） × 2 回押し：「←」を続けて 2 回：戻るのは 1 回', async () => {
    const s = await ROWS.会話一覧から()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
    expect(s.vp.narrow).toBe(true)
  })

  it('会話（ほかから） × 2 回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    await ROWS.会話ほかから()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('REPLACE')
    await waitKind('list')
  })

  it('DM の会話 × 2 回押し：「←」を続けて 2 回：戻るのは 1 回', async () => {
    await ROWS.DM一覧から()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('スレッド（会話から開いた） × 2 回押し：「←」を続けて 2 回：戻るのは 1 回', async () => {
    await ROWS.スレッド会話から()
    pressTwice(mustBackToConv())
    await staysAt('/w/3/c/8')
    expect(lastAction()).toBe('POP')
    await waitKind('conversation')
  })

  it('スレッド（URL・通知から直接） × 2 回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    await ROWS.スレッド直接()
    pressTwice(mustBackToConv())
    await staysAt('/w/3/c/8')
    expect(lastAction()).toBe('REPLACE')
    await waitKind('conversation')
  })

  it('検索の結果 × 2 回押し：「←」を続けて 2 回：戻るのは 1 回', async () => {
    await ROWS.検索の結果()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('検索の読み込み途中 × 2 回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    const s = await ROWS.検索の読み込み途中()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('REPLACE')
    s.release()
  })

  it('見つからない会話 × 2 回押し：「←」を続けて 2 回：戻るのは 1 回', async () => {
    await ROWS.見つからない会話()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('消されたチャンネルの場所 × 2 回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    await ROWS.消されたチャンネルの場所()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('REPLACE')
    await waitKind('list')
  })

  it('会話の確かめの途中 × 2 回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    const s = await ROWS.確かめの途中()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('REPLACE')
    s.release()
  })

  it('会話の確かめの失敗 × 2 回押し：「←」を続けて 2 回：戻る（置き換える）のは 1 回', async () => {
    await ROWS.確かめの失敗()
    pressTwice(mustBackToList())
    await staysAt('/w/3')
    expect(lastAction()).toBe('REPLACE')
    await waitKind('list')
  })

  // ワークスペースの一覧の行を続けて 2 回：移るのは 1 回（4.3）。移ったあとの「戻る」で、元の場所に着く。
  async function pickTwice(s: Scene, from: string) {
    await s.user.click(pickButton() as HTMLElement)
    await waitFor(() => expect(wsItem('ワークスペースを作る')).not.toBeNull())
    pressTwice(wsItem(/^デザイン/) as HTMLElement)
    await loc('/w/4')
    await waitKind('list')
    await browserBack()
    await staysAt(from)
  }

  it('退出の画面 × 2 回押し：ワークスペースの一覧の行を続けて 2 回：移るのは 1 回（4.3）', async () => {
    const s = await ROWS.退出()
    await pickTwice(s, '/w/3')
  })

  it('読み込めないワークスペース × 2 回押し：ワークスペースの一覧の行を続けて 2 回：移るのは 1 回（4.3）', async () => {
    const s = await ROWS.読み込めない()
    await pickTwice(s, '/w/3')
  })

  it('見つからないワークスペース × 2 回押し：ワークスペースの一覧の行を続けて 2 回：移るのは 1 回（4.3）', async () => {
    const s = await ROWS.見つからないワークスペース()
    await pickTwice(s, '/w/99')
  })

  it('読み込み中のワークスペース × 2 回押し：ワークスペースの一覧の行を続けて 2 回：移るのは 1 回（4.3）', async () => {
    const s = await ROWS.読み込み中()
    await pickTwice(s, '/w/3')
    s.release()
  })

  it('ワークスペースの設定（S-07） × 2 回押し：「戻る」を続けて 2 回：戻るのは 1 回（Q-300：一覧から来たときは履歴を 1 つ戻る）', async () => {
    const s = begin([E0, '/w/3'], { index: 1, world: { owner: true } })
    await waitKind('list')
    await s.user.click(await screen.findByRole('link', { name: /^設定/ }))
    await loc('/w/3/settings')
    pressTwice(await screen.findByRole('link', { name: '戻る' }))
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('自分の設定（S-08） × 2 回押し：「戻る」を続けて 2 回：戻るのは 1 回（Q-300：一覧から来たときは履歴を 1 つ戻る）', async () => {
    const s = await ROWS.一覧()
    await s.user.click(screen.getByRole('link', { name: /^自分の設定/ }))
    await loc('/me')
    pressTwice(await screen.findByRole('link', { name: '戻る' }))
    await staysAt('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })
})

describe('4.8 表 3：返事が遅れて届く', () => {
  it('一覧 × 返事が遅れて届く：読み直しの返事が遅れても、一覧の画面のまま（会話へ移さない）', async () => {
    const s = await ROWS.一覧()
    await connect()
    const g = gate()
    s.mw.w.overrides['GET /api/workspaces/3'] = firstThen(
      async () => {
        await g.promise
        return s.mw.detail3()
      },
      () => s.mw.detail3(),
    )
    push({ type: 'channels', workspace_id: 3 })
    await settleFor(60)
    g.open()
    await staysAt('/w/3')
    await waitKind('list')
  })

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

  it('会話（一覧から） × 返事が遅れて届く：読み込みの途中で「←」を押したあとに届いても、既読にしない・フォーカスを動かさない（4.5）', async () => {
    let release: () => void = () => {}
    const s = begin('/w/3', {
      prepare: (mw) => {
        release = mw.holdMessages(8).release
      },
    })
    await waitKind('list')
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await leaveBeforeReply(s, 8, () => listLink('random'), () => release())
  })

  it('会話（ほかから） × 返事が遅れて届く：読み込みの途中で「←」を押したあとに届いても、既読にしない・フォーカスを動かさない（4.5）', async () => {
    let release: () => void = () => {}
    const s = begin('/w/3/c/8', {
      prepare: (mw) => {
        release = mw.holdMessages(8).release
      },
    })
    await leaveBeforeReply(s, 8, () => listLink('random'), () => release())
  })

  it('DM の会話 × 返事が遅れて届く：読み込みの途中で「←」を押したあとに届いても、既読にしない・フォーカスを動かさない（4.5）', async () => {
    let release: () => void = () => {}
    const s = begin('/w/3', {
      prepare: (mw) => {
        dmWithParent(mw)
        release = mw.holdMessages(20).release
      },
    })
    await waitKind('list')
    await s.user.click(dmLink())
    await loc('/w/3/c/20')
    await leaveBeforeReply(s, 20, dmLink, () => release())
  })

  // スレッドの読み込みを止めておく（返事は、open を呼ぶまで返さない）。
  function holdReplies(mw: MobileWorld) {
    const g = gate()
    mw.w.overrides['GET /api/workspaces/3/conversations/8/messages/2/replies'] = async () => {
      await g.promise
      const t = mw.w.thread
      return json(200, { parent: t?.parent, messages: t?.replies ?? [], has_older: false, has_newer: false, last_change: 0, last_seq: 99 })
    }
    return g
  }

  it('スレッド（会話から開いた） × 返事が遅れて届く：読み込みの途中で「←」を押したあとに届いても、既読にしない・フォーカスを動かさない', async () => {
    let g: ReturnType<typeof gate> | undefined
    const s = begin('/w/3/c/8', {
      prepare: (mw) => {
        g = holdReplies(mw)
      },
    })
    await waitKind('conversation')
    await s.user.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
    await waitKind('thread')
    await s.user.click(mustBackToConv())
    await waitKind('conversation')
    const reads = s.mw.w.reads(8).length
    g?.open()
    await settleFor(150)
    expect(s.mw.w.reads(8)).toHaveLength(reads)
    expect(screen.queryByRole('textbox', { name: '返信' })).toBeNull()
    expect(await screen.findByRole('button', { name: /^返信 2 件/ })).toHaveFocus()
  })

  it('スレッド（URL・通知から直接） × 返事が遅れて届く：読み込みの途中で「←」を押したあとに届いても、既読にしない・フォーカスを動かさない', async () => {
    let g: ReturnType<typeof gate> | undefined
    const s = begin('/w/3/c/8?thread=2', {
      prepare: (mw) => {
        g = holdReplies(mw)
      },
    })
    await waitKind('thread')
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    await waitKind('conversation')
    const heading = await screen.findByRole('heading', { name: '# random' })
    act(() => heading.focus())
    const reads = s.mw.w.reads(8).length
    g?.open()
    await settleFor(150)
    expect(s.mw.w.reads(8)).toHaveLength(reads)
    expect(screen.queryByRole('textbox', { name: '返信' })).toBeNull()
    expect(heading).toHaveFocus()
  })

  // 前の条件の結果を、止めておく（'q=会議' の呼び出しだけを止める）。
  async function searchAnotherWhileHeld(s: Scene) {
    s.mw.searchItems.push({ conv: { id: 8, kind: 'channel', name: 'random', is_private: false }, msg: { ...mk(13, jiro), id: 13, body: '予定の件' } })
    // 探している間は「検索」を押せないので、場所の条件を変える（戻る・進むと同じ。S-06「探している間は」）。
    await pushTo('/w/3/search?q=%E4%BA%88%E5%AE%9A')
    await waitFor(() => expect(bodyHas('予定の件')).toBe(true))
  }

  it('検索の結果 × 返事が遅れて届く：前の条件の結果が遅れて届いても、今の条件の結果に混ぜない（S-06）', async () => {
    const s = await ROWS.一覧()
    const g = holdFetch(/search\?q=%E4%BC%9A%E8%AD%B0/)
    await s.user.type(screen.getByLabelText('メッセージを探す'), '会議{Enter}')
    await locMatch(/^\/w\/3\/search\?/)
    await screen.findByRole('heading', { name: '検索の結果' })
    await searchAnotherWhileHeld(s)
    g.open()
    await settleFor(150)
    expect(bodyHas('会議の件')).toBe(false)
    expect(bodyHas('予定の件')).toBe(true)
  })

  it('検索の読み込み途中 × 返事が遅れて届く：前の条件の結果が遅れて届いても、今の条件の結果に混ぜない（S-06）', async () => {
    const s = await ROWS.検索の読み込み途中()
    const g = holdFetch(/search\?q=%E4%BC%9A%E8%AD%B0/)
    await searchAnotherWhileHeld(s)
    g.open()
    await settleFor(150)
    expect(bodyHas('会議の件')).toBe(false)
    expect(bodyHas('予定の件')).toBe(true)
    s.release()
  })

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

  it('見つからない会話 × 返事が遅れて届く：確かめの返事が、「←」で離れたあとに届いても、画面を変えない', async () => {
    const g = gate()
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/9/messages'] = async () => {
          await g.promise
          return notFound404(undefined)
        }
      },
    })
    await openFromList(s, 'dev', 9)
    await leaveThenAnswer(s, () => g.open())
  })

  it('消されたチャンネルの場所 × 返事が遅れて届く：確かめの返事が、「←」で離れたあとに届いても、画面を変えない', async () => {
    const g = gate()
    const s = begin([E0, '/w/3/c/11'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/11/messages'] = async () => {
          await g.promise
          return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
        }
      },
    })
    await waitKind('conversation')
    await leaveThenAnswer(s, () => g.open())
  })

  it('会話の確かめの途中 × 返事が遅れて届く：確かめの返事が、「←」で離れたあとに届いても、画面を変えない', async () => {
    const s = await ROWS.確かめの途中()
    await leaveThenAnswer(s, s.release)
  })

  it('会話の確かめの失敗 × 返事が遅れて届く：確かめの返事が、「←」で離れたあとに届いても、画面を変えない', async () => {
    const g = gate()
    const s = begin([E0, '/w/3/c/100'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides[KEY_100] = async () => {
          await g.promise
          return json(500, { code: 'internal', message: 'x' })
        }
      },
    })
    await waitFor(() => mustBackToList())
    await leaveThenAnswer(s, () => g.open())
  })

  // 切り替えた直後に、前のワークスペースの返事が届いても、前の一覧を出さない（4.5）。
  async function switchThenLateAnswer(s: Scene, g: ReturnType<typeof gate>) {
    await s.user.click(pickButton() as HTMLElement)
    await waitFor(() => expect(wsItem('ワークスペースを作る')).not.toBeNull())
    await s.user.click(wsItem(/^デザイン/) as HTMLElement)
    await loc('/w/4')
    await waitKind('list')
    g.open()
    await settleFor(150)
    await loc('/w/4')
    expect(within(channelNav() as HTMLElement).queryByRole('link', { name: /random/ })).toBeNull()
  }

  it('退出の画面 × 返事が遅れて届く：切り替えた直後に前のワークスペースの返事が届いても、前の一覧を出さない（4.5）', async () => {
    const g = gate()
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = firstThen(
          () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' }),
          async () => {
            await g.promise
            return mw.detail3()
          },
        )
      },
    })
    await waitKind('exit')
    await connect()
    push({ type: 'members', workspace_id: 3 })
    await settleFor(60)
    await switchThenLateAnswer(s, g)
  })

  it('読み込めないワークスペース × 返事が遅れて届く：切り替えた直後に前のワークスペースの返事が届いても、前の一覧を出さない（4.5）', async () => {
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
    await s.user.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    await screen.findAllByText(WAIT_TEXT)
    await switchThenLateAnswer(s, g)
  })

  it('見つからないワークスペース × 返事が遅れて届く：切り替えた直後に前のワークスペースの返事が届いても、前の一覧を出さない（4.5）', async () => {
    const g = gate()
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = firstThen(() => notFound404(undefined), async () => {
          await g.promise
          return mw.detail3()
        })
      },
    })
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    await connect()
    push({ type: 'members', workspace_id: 3 })
    await settleFor(60)
    await switchThenLateAnswer(s, g)
  })

  it('読み込み中のワークスペース × 返事が遅れて届く：切り替えた直後に前のワークスペースの返事が届いても、前の一覧を出さない（4.5）', async () => {
    let g: ReturnType<typeof gate> | undefined
    const s = begin([E0, '/w/3'], {
      index: 1,
      prepare: (mw) => {
        g = holdWs(mw)
      },
    })
    await screen.findAllByText(WAIT_TEXT)
    await switchThenLateAnswer(s, g as ReturnType<typeof gate>)
  })

  it('ワークスペースの設定（S-07） × 返事が遅れて届く：離れたあとに届いた返事で、画面を変えない', async () => {
    const s = begin([E0, '/w/3'], { index: 1, world: { owner: true } })
    await waitKind('list')
    await s.user.click(await screen.findByRole('link', { name: /^設定/ }))
    await loc('/w/3/settings')
    await screen.findByRole('link', { name: '戻る' })
    await connect()
    const g = gate()
    s.mw.w.overrides['GET /api/workspaces/3'] = firstThen(
      async () => {
        await g.promise
        return s.mw.detail3()
      },
      () => s.mw.detail3(),
    )
    push({ type: 'channels', workspace_id: 3 })
    await settleFor(60)
    await s.user.click(screen.getByRole('link', { name: '戻る' }))
    await loc('/w/3')
    await waitKind('list')
    g.open()
    await staysAt('/w/3')
    await waitKind('list')
  })

  it('自分の設定（S-08） × 返事が遅れて届く：離れたあとに届いた返事で、画面を変えない', async () => {
    const s = await ROWS.一覧()
    await s.user.click(screen.getByRole('link', { name: /^自分の設定/ }))
    await loc('/me')
    await screen.findByRole('link', { name: '戻る' })
    await connect()
    const g = gate()
    const inner = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/workspaces' && (init?.method ?? 'GET') === 'GET') {
          await g.promise
        }
        return inner(input, init)
      }),
    )
    push({ type: 'members', workspace_id: 3 })
    await settleFor(60)
    await s.user.click(screen.getByRole('link', { name: '戻る' }))
    await loc('/w/3')
    await waitKind('list')
    g.open()
    await staysAt('/w/3')
    await waitKind('list')
  })
})

// =====================================================================
// 「（起きない：…）」のマス（it にしない。理由だけを、行ごとに 1 行ずつ書く。マスの数と突き合わせるため）
// 表：スレッドの親が消えた
//   一覧 × スレッドの親が消えた：起きない（スレッドを開いていない。開いていない親が消えても、一覧の画面には何も出ない）
//   会話（一覧から） × スレッドの親が消えた：起きない（スレッドを開いていない。本流の親には「削除されました」と出る＝F-14 の表示で、画面は変わらない）
//   会話（ほかから） × スレッドの親が消えた：起きない（同上）
//   DM の会話 × スレッドの親が消えた：起きない（同上）
//   検索の結果 × スレッドの親が消えた：起きない（検索の結果の画面には、スレッドを開く列がない）
//   検索の読み込み途中 × スレッドの親が消えた：起きない（同上）
//   見つからない会話 × スレッドの親が消えた：起きない（開いている会話がなく、スレッドもない）
//   消されたチャンネルの場所 × スレッドの親が消えた：起きない（同上）
//   会話の確かめの途中 × スレッドの親が消えた：起きない（同上）
//   会話の確かめの失敗 × スレッドの親が消えた：起きない（同上）
//   退出の画面 × スレッドの親が消えた：起きない（ワークスペースの中身を出していない）
//   読み込めないワークスペース × スレッドの親が消えた：起きない（同上）
//   見つからないワークスペース × スレッドの親が消えた：起きない（同上）
//   読み込み中のワークスペース × スレッドの親が消えた：起きない（同上）
//   ワークスペースの設定（S-07） × スレッドの親が消えた：起きない（会話もスレッドも出していない）
//   自分の設定（S-08） × スレッドの親が消えた：起きない（同上）
// =====================================================================
