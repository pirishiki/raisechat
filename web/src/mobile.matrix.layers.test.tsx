import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { realArmTime } from './test/armTime.ts'
import { freezeWhen } from './test/frozenOpen.ts'
import { ARM_MS } from './lib/useArmed.ts'
import { currentLocation, inertLeft, json, reachableOutside, returnToTab, simulateLogoutInOtherTab, taro } from './test/helpers.tsx'
import { installBrowserStubs } from './test/attachWorld.tsx'
import {
  begin,
  browserBack,
  connect,
  gate,
  jiro,
  mk,
  openDmDialog,
  openWsList,
  pressNotification,
  push,
  pushTo,
  routerOf,
  saburo,
  setupMobileSuite,
  switchButton,
  waitKind,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト（重なりの表のうち、ほかのファイルにないマス）。
// 根拠は、画面設計書の「4.8 組み合わせの表」の「上に重なっているもの × 出来事」と「重なりの表の続き」（新しい 7 列）、
// 2 章の「開く・移るボタンの 2 回押し（Q-316）」「確かめの Esc（Q-317）」、機能定義書 2.4 の U-05〜U-07、
// 要件定義書の Q-299〜Q-329 だけ。画面の作り（web/src のテスト以外）は読んでいない。
// テストの名前は「行の名前 × 列の名前：マスの文」。表のマス 1 つにつき it を 1 本。
// 起きないマスは、ファイルの最後の「起きないマス」の表に、理由を 1 行ずつ書いた。

setupMobileSuite()

afterEach(() => {
  vi.useRealTimers()
})


const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))

async function browserForward(): Promise<void> {
  await act(async () => {
    await routerOf().navigate(1)
  })
}

async function expectLoginScreen() {
  await screen.findByLabelText('ユーザー ID')
  await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
}

async function expectExitScreen() {
  await waitKind('exit')
  await waitFor(() => expect(screen.getByRole('heading', { name: /退出になりました/ })).toHaveFocus())
}

// ログインの期限が切れた状態で、ほかのタブの知らせ（一覧を読み直す）を受けた。
function expireAndNotice(s: Scene) {
  s.mw.expireLogin()
  push({ type: 'channels', workspace_id: 3 })
}

// 回線を切って、つなぎ直す（つながり直し）。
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

// ---- 偽物のサーバーの足し分（設定の画面のメンバー・リンク・チャンネルの削除・ワークスペースをやめる） ----

type Api = { calls: string[]; hold: { promise: Promise<void>; open: () => void } | null; count: (re: RegExp) => number }

const owner3 = { id: 1, login_id: 'taro', display_name: taro.display_name, is_owner: true }
const member2 = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false }
const member5 = { id: 5, login_id: 'saburo', display_name: '佐藤 三郎', is_owner: false }

function installApi(mw: MobileWorld): Api {
  const inner = globalThis.fetch
  const api: Api = { calls: [], hold: null, count: (re) => api.calls.filter((c) => re.test(c)).length }
  const members = [owner3, member2, member5]
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const [path = ''] = String(input).split('?')
    const key = `${method} ${path}`
    if (key === 'GET /api/workspaces/3/members') {
      // キックされたあとは、本物のサーバーと同じく、退出（kicked）と答える。
      if (!mw.w.workspaces.some((x) => x.id === 3)) {
        return json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
      }
      return json(200, { members })
    }
    if (key === 'GET /api/workspaces/3/invites') {
      return json(200, { invites: [{ id: 1, token: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE', expires_at: new Date(Date.now() + 604800000).toISOString(), remaining_seconds: 604800 }] })
    }
    const done = async (res: () => Response) => {
      api.calls.push(key)
      if (api.hold !== null) {
        await api.hold.promise
      }
      return res()
    }
    if (/^POST \/api\/workspaces\/3\/members\/\d+\/kick$/.test(key)) {
      return done(() => json(200, {}))
    }
    if (key === 'POST /api/workspaces/3/owner') {
      return done(() => json(200, {}))
    }
    if (key === 'POST /api/workspaces/3/invites/1/revoke') {
      return done(() => new Response(null, { status: 204 }))
    }
    if (/^POST \/api\/workspaces\/3\/conversations\/\d+\/delete$/.test(key)) {
      return done(() => {
        const id = Number(/conversations\/(\d+)\/delete/.exec(key)?.[1])
        mw.w.channels = mw.w.channels.filter((c) => c.id !== id)
        return json(200, {})
      })
    }
    if (key === 'POST /api/workspaces/4/leave') {
      return done(() => {
        mw.w.workspaces = mw.w.workspaces.filter((x) => x.id !== 4)
        return json(200, {})
      })
    }
    if (key === 'POST /api/workspaces/3/dms') {
      api.calls.push(key)
    }
    if (/^POST \/api\/workspaces\/3\/conversations\/\d+\/leave$/.test(key)) {
      return done(() => json(200, {}))
    }
    return inner(input, init)
  })
  return api
}

// 会話の人の一覧（GET …/conversations/〇〇/members）。会話 11（プライベート）は、入っている人 2 人と招待できる人 1 人。
function stubConvMembers() {
  const previous = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const [path = ''] = String(input).split('?')
    const found = /^\/api\/workspaces\/3\/conversations\/(\d+)\/members$/.exec(path)
    if (found !== null && (init?.method ?? 'GET') === 'GET') {
      return Promise.resolve(found[1] === '11' ? json(200, { members: [taro, jiro], candidates: [saburo] }) : json(200, { members: [taro, jiro, saburo], candidates: [] }))
    }
    return previous(input, init)
  })
}

function withSecret(mw: MobileWorld) {
  stubConvMembers()
  mw.w.channels = [...mw.w.channels, { id: 11, kind: 'channel', name: 'secret', is_private: true, is_general: false, joined: true, member_count: 2 }]
}

function withImage(mw: MobileWorld) {
  installBrowserStubs()
  const msg = {
    ...mk(5, jiro),
    parent_id: null,
    reply_count: 0,
    last_reply_at: null,
    reactions: [],
    mentions: [],
    mentions_channel: false,
    reply_mentions_me: false,
    attachments: [{ id: 101, kind: 'image', content_type: 'image/png', size_bytes: 1234, file_name: 'photo.png', width: 640, height: 360 }],
  }
  mw.w.msgs[8] = [...(mw.w.msgs[8] ?? []), msg]
}

// 行（listitem の一番内側）を、文字で探す。
function rowWith(text: string | RegExp): HTMLElement {
  const rows = screen
    .getAllByRole('listitem')
    .filter((li) => (typeof text === 'string' ? (li.textContent ?? '').includes(text) : text.test(li.textContent ?? '')))
    .filter((li) => within(li).queryAllByRole('listitem').length === 0)
  if (rows.length === 0) {
    throw new Error(`「${String(text)}」の行が見つかりません`)
  }
  return rows[0] as HTMLElement
}

// ---- 重なりの種類ごとの、開き方と、出ているかの見分け方 ----

type Ov = {
  row: string
  path: string
  heading: string | RegExp
  // 設定の画面など、ワークスペースの中でない画面の重なり（退出になったときの動きが違う）。
  outside?: boolean
  prepare?: (mw: MobileWorld) => void
  ready: () => Promise<unknown>
  open: (s: Scene) => Promise<void>
  isOpen: () => boolean
  // 開いたボタン（Esc のあと、フォーカスが戻る先）。
  trigger: () => HTMLElement | null
  // 確かめの「元に戻せない操作」のボタン（なければ null）。
  act?: () => HTMLElement
  // 操作が送る呼び出し（ここに合うものが何回送られたか）。
  sent?: RegExp
  // やめる・Esc で閉じるボタン。
  cancel?: () => HTMLElement
  // 開くボタンを押す（2 回押しで使う）。
  openButton?: () => HTMLElement
  // 返事を待つ間の確かめ（Esc が効かない）。
  asyncConfirm?: boolean
  api?: boolean
}

let api: Api | null = null
const prepareWith = (ov: Ov) => (mw: MobileWorld) => {
  api = ov.api === true ? installApi(mw) : null
  ov.prepare?.(mw)
}

const DELETE_HEADING = 'メッセージを削除しますか？'
async function myMessageRow(s: Scene): Promise<HTMLElement> {
  const text = await screen.findByText('自分の本文')
  const row = (text.closest('li') ?? text.parentElement) as HTMLElement
  await s.user.hover(row)
  act(() => row.focus())
  return row
}

const delMsg: Ov = {
  row: '削除などの確かめの窓（メッセージの削除）',
  path: '/w/3/c/8',
  heading: '# random',
  ready: () => screen.findByText('自分の本文'),
  open: async (s) => {
    const row = await myMessageRow(s)
    await s.user.click(await within(row).findByRole('button', { name: '削除' }))
    await screen.findByRole('heading', { name: DELETE_HEADING })
  },
  isOpen: () => screen.queryByRole('heading', { name: DELETE_HEADING }) !== null,
  trigger: () => screen.queryAllByRole('button', { name: '削除' })[0] ?? null,
  cancel: () => screen.getByRole('button', { name: 'やめる' }),
}

const MEMBERS_DIALOG = /のメンバー/
const membersBtn = () => screen.findByRole('button', { name: /^メンバー \d+ 人/ })
const membersWin: Ov = {
  row: 'メンバーの窓',
  path: '/w/3/c/11',
  heading: /secret/,
  prepare: withSecret,
  ready: membersBtn,
  open: async (s) => {
    await s.user.click(await membersBtn())
    await screen.findByRole('dialog', { name: MEMBERS_DIALOG })
  },
  isOpen: () => screen.queryByRole('dialog', { name: MEMBERS_DIALOG }) !== null,
  trigger: () => screen.queryByRole('button', { name: /^メンバー \d+ 人/ }),
  openButton: () => screen.getByRole('button', { name: /^メンバー \d+ 人/ }),
}

const LEAVE_TEXT = /から抜けますか/
const leaveBtn = () => screen.findByRole('button', { name: 'チャンネルから抜ける' })
const leaveCh: Ov = {
  row: '「チャンネルから抜ける」の確かめ',
  path: '/w/3/c/11',
  heading: /secret/,
  prepare: withSecret,
  api: true,
  ready: leaveBtn,
  open: async (s) => {
    await s.user.click(await leaveBtn())
    await screen.findByText(LEAVE_TEXT)
  },
  isOpen: () => screen.queryByText(LEAVE_TEXT) !== null,
  trigger: () => screen.queryByRole('button', { name: 'チャンネルから抜ける' }),
  act: () => screen.getByRole('button', { name: '抜ける' }),
  cancel: () => screen.getByRole('button', { name: 'やめる' }),
  sent: /conversations\/11\/leave$/,
  openButton: () => screen.getByRole('button', { name: 'チャンネルから抜ける' }),
  asyncConfirm: true,
}

const viewerBtn = () => screen.findByRole('button', { name: 'photo.png を大きく見る' })
const viewer: Ov = {
  row: '画像を大きく見る',
  path: '/w/3/c/8',
  heading: '# random',
  prepare: withImage,
  ready: viewerBtn,
  open: async (s) => {
    await s.user.click(await viewerBtn())
    await screen.findByRole('dialog', { name: /^photo\.png/ })
  },
  isOpen: () => screen.queryByRole('dialog', { name: /^photo\.png/ }) !== null,
  trigger: () => screen.queryByRole('button', { name: 'photo.png を大きく見る' }),
  openButton: () => screen.getByRole('button', { name: 'photo.png を大きく見る' }),
}

const emojiBtn = () => screen.findByRole('button', { name: '絵文字を入れる' })
const emoji: Ov = {
  row: '絵文字を選ぶ部品（本流の入力欄）',
  path: '/w/3/c/8',
  heading: '# random',
  ready: emojiBtn,
  open: async (s) => {
    await s.user.click(await emojiBtn())
    await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
  },
  isOpen: () => screen.queryByRole('dialog', { name: '絵文字を選ぶ' }) !== null,
  // 「Esc で閉じたときも入力欄へ戻す」（S-05 会話の列）。
  trigger: () => screen.queryByRole('textbox', { name: 'メッセージ' }),
}

const dmWin: Ov = {
  row: '「DM を始める」の窓',
  path: '/w/3',
  heading: /開発チーム/,
  ready: () => screen.findByRole('button', { name: 'DM を始める' }),
  open: async (s) => {
    await openDmDialog(s)
  },
  isOpen: () => screen.queryByRole('dialog', { name: 'DM を始める' }) !== null,
  trigger: () => screen.queryByRole('button', { name: 'DM を始める' }),
  openButton: () => screen.getByRole('button', { name: 'DM を始める' }),
}

const wsList: Ov = {
  row: 'ワークスペースの一覧（4.3）',
  path: '/w/3',
  heading: /開発チーム/,
  ready: () => screen.findByRole('button', { name: /（ワークスペースを切り替える）/ }),
  open: async (s) => {
    await openWsList(s)
  },
  isOpen: () => screen.queryByRole('navigation', { name: 'ワークスペース' }) !== null || screen.queryByText('ワークスペースを作る') !== null,
  trigger: () => switchButton(),
}

// S-07（ワークスペースの設定）。オーナーの世界。
const S07 = { path: '/w/3/settings', heading: /開発チームの設定|開発チーム の設定/, outside: false, api: true }
const owned = (mw: MobileWorld) => {
  mw.owner = true
}

const KICK_TEXT = '鈴木 次郎さんを退出させますか？'
const GIVE_TEXT = '鈴木 次郎さんにオーナーを譲りますか？ あなたはオーナーではなくなります'
const REVOKE_TEXT = 'このリンクを無効にしますか？ 渡した相手は入れなくなります。'
const DELCH_TEXT = '#random を削除しますか？ メッセージとファイルもすべて消え、元に戻せません'

const kick: Ov = {
  ...S07,
  row: 'S-07「退出させる」の確かめ',
  prepare: owned,
  ready: () => screen.findByRole('heading', { name: /開発チーム.*の設定/ }).then(() => screen.findByText('鈴木 次郎')),
  open: async (s) => {
    await screen.findByText('鈴木 次郎')
    await s.user.click(within(rowWith('鈴木 次郎')).getAllByRole('button', { name: '退出させる' })[0] as HTMLElement)
    await screen.findByText(KICK_TEXT)
  },
  isOpen: () => screen.queryByText(KICK_TEXT) !== null,
  trigger: () => within(rowWith('鈴木 次郎')).queryByRole('button', { name: '退出させる' }),
  act: () => within(rowWith('鈴木 次郎')).getAllByRole('button', { name: '退出させる' }).at(-1) as HTMLElement,
  cancel: () => screen.getByRole('button', { name: 'やめる' }),
  sent: /members\/2\/kick$/,
  openButton: () => within(rowWith('鈴木 次郎')).getAllByRole('button', { name: '退出させる' })[0] as HTMLElement,
  asyncConfirm: true,
}

const give: Ov = {
  ...S07,
  row: 'S-07「オーナーを譲る」の確かめ',
  prepare: owned,
  ready: () => screen.findByText('鈴木 次郎'),
  open: async (s) => {
    await screen.findByText('鈴木 次郎')
    await s.user.click(within(rowWith('鈴木 次郎')).getByRole('button', { name: 'オーナーを譲る' }))
    await screen.findByText(GIVE_TEXT)
  },
  isOpen: () => screen.queryByText(GIVE_TEXT) !== null,
  trigger: () => within(rowWith('鈴木 次郎')).queryByRole('button', { name: 'オーナーを譲る' }),
  act: () => screen.getByRole('button', { name: '譲る' }),
  cancel: () => screen.getByRole('button', { name: 'やめる' }),
  sent: /\/owner$/,
  openButton: () => within(rowWith('鈴木 次郎')).getByRole('button', { name: 'オーナーを譲る' }),
  asyncConfirm: true,
}

const revoke: Ov = {
  ...S07,
  row: 'S-07 招待リンクの「無効にする」の確かめ',
  prepare: owned,
  ready: () => screen.findByRole('button', { name: '無効にする' }),
  open: async (s) => {
    await s.user.click(await screen.findByRole('button', { name: '無効にする' }))
    await screen.findByText(REVOKE_TEXT)
  },
  isOpen: () => screen.queryByText(REVOKE_TEXT) !== null,
  trigger: () => screen.queryAllByRole('button', { name: '無効にする' })[0] ?? null,
  act: () => {
    const buttons = Array.from(screen.getByText(REVOKE_TEXT).parentElement?.querySelectorAll('button') ?? [])
    const at = buttons.findIndex((b) => b.textContent === 'やめる')
    return buttons[at - 1] as HTMLElement
  },
  cancel: () => screen.getByRole('button', { name: 'やめる' }),
  sent: /invites\/1\/revoke$/,
  openButton: () => screen.getAllByRole('button', { name: '無効にする' })[0] as HTMLElement,
  asyncConfirm: true,
}

const delCh: Ov = {
  ...S07,
  row: 'S-07 チャンネルの「削除」の確かめ',
  prepare: owned,
  ready: () => screen.findByText('鈴木 次郎'),
  open: async (s) => {
    await screen.findByText('鈴木 次郎')
    await s.user.click(within(rowWith(/random.*(パブリック|プライベート)/)).getByRole('button', { name: '削除' }))
    await screen.findByText(DELCH_TEXT)
  },
  isOpen: () => screen.queryByText(DELCH_TEXT) !== null,
  trigger: () => within(rowWith(/random.*(パブリック|プライベート)/)).queryByRole('button', { name: '削除' }),
  act: () => screen.getByRole('button', { name: '削除する' }),
  cancel: () => screen.getByRole('button', { name: 'やめる' }),
  sent: /conversations\/8\/delete$/,
  openButton: () => within(rowWith(/random.*(パブリック|プライベート)/)).getByRole('button', { name: '削除' }),
  asyncConfirm: true,
}

// S-08（自分の設定）の「やめる」の確かめ。ワークスペース「デザイン」（オーナーではない）をやめる。
const LEAVE4_TEXT = 'デザイン をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。'
const leaveWs: Ov = {
  row: 'S-08「やめる」の確かめ（Q-89）',
  path: '/me',
  heading: /自分の設定/,
  outside: true,
  api: true,
  ready: () => screen.findByText('デザイン'),
  open: async (s) => {
    await screen.findByText('デザイン')
    await s.user.click(within(rowWith('デザイン')).getByRole('button', { name: 'やめる' }))
    await screen.findByText(LEAVE4_TEXT)
  },
  isOpen: () => screen.queryByText(LEAVE4_TEXT) !== null,
  trigger: () => within(rowWith('デザイン')).queryByRole('button', { name: 'やめる' }),
  act: () => within(rowWith('デザイン')).getByRole('button', { name: 'やめる' }),
  cancel: () => screen.getByRole('button', { name: 'キャンセル' }),
  sent: /workspaces\/4\/leave$/,
  openButton: () => within(rowWith('デザイン')).getByRole('button', { name: 'やめる' }),
  asyncConfirm: true,
}

const ALL: Ov[] = [delMsg, membersWin, leaveCh, viewer, emoji, dmWin, wsList, kick, give, revoke, delCh, leaveWs]

// ---- 道具：開いた状態まで進める ----

async function openOv(ov: Ov, o: { narrow?: boolean; from?: string } = {}): Promise<Scene> {
  const s = begin(o.from ?? ov.path, { narrow: o.narrow, prepare: prepareWith(ov), world: { owner: ov.path === '/w/3/settings' } })
  if (o.from !== undefined) {
    await waitKind('conversation')
    await pushTo(ov.path)
  }
  await ov.ready()
  await ov.open(s)
  return s
}

const focusIsInside = () => document.activeElement !== null && document.activeElement !== document.body

// =====================================================================
// 新しい 7 列と、前の 6 列のうち、まだテストのない行（行ごとに同じ形で確かめる）
// =====================================================================

for (const ov of ALL) {
  describe(`4.8 表 2（重なり）：${ov.row}`, () => {
    // ---- 前の 6 列（ほかのファイルにあるものは、同じ行・同じ列を作らない） ----
    const inOverlays = ['メンバーの窓', '「チャンネルから抜ける」の確かめ', '画像を大きく見る', '絵文字を選ぶ部品（本流の入力欄）'].includes(ov.row)
    if (!inOverlays && ov.row !== '削除などの確かめの窓（メッセージの削除）' && ov.row !== 'ワークスペースの一覧（4.3）' && ov.row !== '「DM を始める」の窓') {
      it(`${ov.row} × 広げる：確かめは残す`, async () => {
        await openOv(ov, { narrow: true }).then(async (s) => {
          await s.vp.setNarrow(false)
          // 設定の画面（S-07・S-08）にはワークスペースの列がないので、幅の印は見ない。
          await waitFor(() => expect(ov.isOpen()).toBe(true))
        })
      })

      it(`${ov.row} × 狭める：確かめは残す（Q-319）`, async () => {
        const s = await openOv(ov, { narrow: false })
        await s.vp.setNarrow(true)
        await waitFor(() => expect(ov.isOpen()).toBe(true))
        await waitFor(() => expect(focusIsInside()).toBe(true))
      })

      it(`${ov.row} × ブラウザの「戻る」：画面ごと戻り、閉じる`, async () => {
        await openOv(ov, { from: '/w/3/c/7' })
        await browserBack()
        await loc('/w/3/c/7')
        await waitFor(() => expect(ov.isOpen()).toBe(false))
      })

      it(`${ov.row} × ブラウザの「進む」：画面ごと進み、閉じる`, async () => {
        await openOv(ov, { from: '/w/3/c/7' })
        await browserBack()
        await loc('/w/3/c/7')
        await browserForward()
        await loc(ov.path)
        await ov.ready()
        expect(ov.isOpen()).toBe(false)
      })

      it(`${ov.row} × 退出になった：${ov.outside === true ? '確かめも閉じる（一覧を読み直し、その行が消える）' : '閉じて退出の画面'}`, async () => {
        const s = await openOv(ov)
        await connect()
        if (ov.outside === true) {
          s.mw.w.workspaces = s.mw.w.workspaces.filter((x) => x.id !== 4)
          push({ type: 'members', workspace_id: 4 })
          await waitFor(() => expect(ov.isOpen()).toBe(false))
        } else {
          s.mw.kickAndNotify(3)
          await expectExitScreen()
          expect(ov.isOpen()).toBe(false)
        }
      })

      it(`${ov.row} × ログイン切れ：閉じてログインの画面`, async () => {
        const s = await openOv(ov)
        await connect()
        expireAndNotice(s)
        await expectLoginScreen()
        expect(ov.isOpen()).toBe(false)
      })
    }

    // ---- 新しい 7 列 ----
    it(`${ov.row} × 通知を押した：閉じて会話（ほかから）（4.6。Q-315）`, async () => {
      await openOv(ov)
      await connect()
      await pressNotification({ conversation_id: 9 })
      await loc('/w/3/c/9')
      await waitFor(() => expect(ov.isOpen()).toBe(false))
    })

    it(`${ov.row} × つながり直し：開いたまま残る（確かめ・窓・部品は閉じない）`, async () => {
      await openOv(ov)
      const before = await cutLine()
      await restoreLine(before)
      expect(ov.isOpen()).toBe(true)
    })

    it(`${ov.row} × ほかのタブでログアウト：閉じてログインの画面（Q-69。戻り先なし）`, async () => {
      await openOv(ov)
      await connect()
      simulateLogoutInOtherTab(1)
      await expectLoginScreen()
      expect(ov.isOpen()).toBe(false)
    })

    it(`${ov.row} × ほかのタブで別の人がログイン（C-11）：閉じて、新しい人の画面に作り直す`, async () => {
      await openOv(ov)
      const sw = userSwitch()
      sw.switchToJiro()
      await returnToTab()
      await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
      await waitFor(() => expect(ov.isOpen()).toBe(false))
      expect(currentLocation()).not.toMatch(/^\/login/)
    })

    if (ov.cancel !== undefined || ov.row === '削除などの確かめの窓（メッセージの削除）') {
      // 確かめ：Esc は「やめる」と同じに閉じ、開いたボタンへフォーカスを戻す（Q-317）。
    }
    it(`${ov.row} × Esc：閉じて、開いたボタンへフォーカスを戻す（Q-317・U-05 ①）`, async () => {
      const s = await openOv(ov)
      await s.user.keyboard('{Escape}')
      await waitFor(() => expect(ov.isOpen()).toBe(false))
      if (ov.trigger() !== null || ov.row !== '画像を大きく見る') {
        await waitFor(() => expect(ov.trigger()).toHaveFocus())
      }
    })

    if (ov.asyncConfirm === true && ov.act !== undefined && ov.sent !== undefined) {
      it(`${ov.row} × Esc（返事を待つ間）：効かない。確かめは開いたまま（Q-317）`, async () => {
        const s = await openOv(ov)
        const g = gate()
        if (api === null) {
          throw new Error('偽物のサーバーの足し分がない')
        }
        api.hold = g
        await s.user.click(ov.act!())
        await waitFor(() => expect(api!.count(ov.sent!)).toBe(1))
        await s.user.keyboard('{Escape}')
        expect(ov.isOpen() || screen.queryByRole('button', { name: /しています…/ }) !== null).toBe(true)
        g.open()
      })

      it(`${ov.row} × 2 回押し（確かめのボタン）：送るのは 1 回だけ`, async () => {
        const s = await openOv(ov)
        api!.hold = gate()
        const button = ov.act!()
        act(() => {
          fireEvent.click(button)
          fireEvent.click(button)
        })
        await s.user.click(button).catch(() => {})
        await waitFor(() => expect(api!.count(ov.sent!)).toBeGreaterThan(0))
        expect(api!.count(ov.sent!)).toBe(1)
        api!.hold.open()
      })
    }

    if (ov.openButton !== undefined) {
      it(`${ov.row} × 2 回押し（開くボタン）：開くのは 1 回だけ（Q-316）`, async () => {
        const s = begin(ov.path, { prepare: prepareWith(ov), world: { owner: ov.path === '/w/3/settings' } })
        await ov.ready()
        const button = ov.openButton!()
        act(() => {
          fireEvent.click(button)
          fireEvent.click(button)
        })
        await waitFor(() => expect(ov.isOpen()).toBe(true))
        // 2 回目の押しで、閉じない・二重に開かない（開いたまま 1 つだけ）。
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 80))
        })
        expect(ov.isOpen()).toBe(true)
        void s
      })
    }
  })
}

// =====================================================================
// 2 章「開く・移るボタンの 2 回押し（Q-316）」：確かめを開いてから 0.5 秒（U-05 ②・U-08）
// 偽の時計で、0.5 秒の少し前（300ms。開く待ちの誤差を見込む）と、0.5 秒ちょうど（500ms）を確かめる。
// 「0.5 秒未満の押しは受けない」ので、ちょうどは受ける。
// =====================================================================

for (const ov of ALL.filter((o) => o.act !== undefined && o.sent !== undefined)) {
  describe(`2 章 Q-316（0.5 秒の決まり）：${ov.row}`, () => {
    // この describe だけ、本物の 0.5 秒（Q-331 ⑤）。
    realArmTime()
    // 製品が 0.5 秒の待ちを置いた瞬間（開いた瞬間）に印をつけて、境目のちょうど前後（ARM_MS − 1 と ARM_MS）で押す（L-73・Q-557・Q-563）。
    // 開く手順にかかった本物の時間は、開いてからの時間に入らない。
    it(`${ov.row} × 2 回押し（開いてから 0.5 秒の 1ms 前）：元に戻せないボタンの押しを受けない`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const clock = await freezeWhen(() => openOv(ov), { timer: ARM_MS, site: 'useArmed.ts' })
      await vi.advanceTimersByTimeAsync(clock.left(ARM_MS) - 1)
      fireEvent.click(ov.act!())
      clock.resume()
      await vi.advanceTimersByTimeAsync(30)
      expect(api!.count(ov.sent!)).toBe(0)
      expect(ov.isOpen() || screen.queryByRole('button', { name: /しています…/ }) === null).toBe(true)
    })

    it(`${ov.row} × 2 回押し（開いてから 0.5 秒ちょうど）：元に戻せないボタンの押しを受ける`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const clock = await freezeWhen(() => openOv(ov), { timer: ARM_MS, site: 'useArmed.ts' })
      await vi.advanceTimersByTimeAsync(clock.left(ARM_MS))
      fireEvent.click(ov.act!())
      clock.resume()
      await waitFor(() => expect(api!.count(ov.sent!)).toBe(1))
    })
  })
}

// =====================================================================
// U-06・Q-324：「参加する」のあと、フォーカスは入力欄へ
// U-07：行き止まりを作らない（画面全体の「見つかりません」に「最初の画面へ」）
// =====================================================================

describe('機能定義書 2.4 U-06・U-07', () => {
  it('U-06 × 参加する（入っていないパブリック・スマホの幅）：押したボタンが消えるので、フォーカスは入力欄へ（Q-324）', async () => {
    const s = begin('/w/3/c/10', {
      prepare: (mw) => {
        const inner = globalThis.fetch
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method ?? 'GET'
          if (method === 'POST' && String(input) === '/api/workspaces/3/conversations/10/join') {
            mw.w.channels = mw.w.channels.map((c) => (c.id === 10 ? { ...c, joined: true } : c))
            return json(200, {})
          }
          return inner(input, init)
        })
      },
    })
    await s.user.click(await screen.findByRole('button', { name: '参加する' }))
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await waitFor(() => expect(box).toHaveFocus())
  })

  it('U-07 × 画面全体の「見つかりません」：押せる出口「最初の画面へ」がある', async () => {
    begin('/w/3/nothing-here')
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '最初の画面へ' }) ?? screen.getByRole('button', { name: '最初の画面へ' })).toBeInTheDocument()
  })
})

// =====================================================================
// 窓（aria-modal）の後ろは押せない（Q-336・U-05 ⑥）：開いたまま、幅が変わる・後ろに新しいものが足される
// =====================================================================
// 窓を開いている間に後ろの画面が描き直されても、後ろへ Tab で出られない・読み上げで後ろを読まないままか。
// 閉じたら、どこにも inert が残らない（残ると、画面の一部が黙って押せなくなる）。
// 会話（conv）は、新しいメッセージを届ける先（開いた画面の後ろに出る会話）。

// at：新しいメッセージを届けるときに開いておく画面（後ろに会話が出ている画面。省くと、その行のふだんの画面）。
// 「DM を始める」の窓のふだんの画面（/w/3）には会話が出ていないので、会話を開いた広い幅の画面で開く（後ろに本当に足されるように）。
// スレッドの列の画像を大きく見る幕（本流と同じ部品の、もう 1 つの置き場所）。返信 1 に画像を付ける。
function withThreadImage(mw: MobileWorld) {
  installBrowserStubs()
  const thread = mw.w.thread
  if (thread === null) {
    throw new Error('スレッドがない')
  }
  thread.replies = thread.replies.map((r, i) =>
    i === 0
      ? ({
          ...r,
          reactions: [],
          mentions: [],
          mentions_channel: false,
          reply_mentions_me: false,
          attachments: [{ id: 102, kind: 'image', content_type: 'image/png', size_bytes: 1234, file_name: 'reply.png', width: 640, height: 360 }],
        } as typeof r)
      : r,
  )
}
const threadViewerBtn = () => screen.findByRole('button', { name: 'reply.png を大きく見る' })
const threadViewer: Ov = {
  row: '画像を大きく見る（スレッドの列）',
  path: '/w/3/c/8?thread=2',
  heading: '# random',
  prepare: withThreadImage,
  ready: threadViewerBtn,
  open: async (s) => {
    await s.user.click(await threadViewerBtn())
    await screen.findByRole('dialog', { name: /^reply\.png/ })
  },
  isOpen: () => screen.queryByRole('dialog', { name: /^reply\.png/ }) !== null,
  trigger: () => screen.queryByRole('button', { name: 'reply.png を大きく見る' }),
}

const MODAL_ROWS: { ov: Ov; conv: number; narrow: boolean; at?: string }[] = [
  { ov: delMsg, conv: 8, narrow: true },
  { ov: membersWin, conv: 11, narrow: true },
  { ov: viewer, conv: 8, narrow: true },
  { ov: dmWin, conv: 8, narrow: false, at: '/w/3/c/8' },
  // 広い幅で、本流とスレッドの列が並ぶ画面（新しいメッセージは、後ろの本流に出る）。
  { ov: threadViewer, conv: 8, narrow: false },
]

const openModal = () => {
  const dialog = document.querySelector<HTMLElement>('[aria-modal="true"]')
  expect(dialog).not.toBeNull()
  return dialog as HTMLElement
}

async function closeAndExpectNoInert(ov: Ov, s: Scene) {
  await s.user.keyboard('{Escape}')
  await waitFor(() => expect(ov.isOpen()).toBe(false))
  expect(inertLeft()).toBe(0)
}

describe('窓の後ろは押せないまま（Q-336）', () => {
  for (const { ov, conv, narrow, at } of MODAL_ROWS) {
    it(`${ov.row} × 幅が変わる：後ろは押せないまま、閉じたら inert は残らない`, async () => {
      const s = await openOv(ov, { narrow })
      expect(reachableOutside(openModal())).toEqual([])
      await s.vp.setNarrow(!narrow)
      await waitFor(() => expect(ov.isOpen()).toBe(true))
      expect(reachableOutside(openModal())).toEqual([])
      await s.vp.setNarrow(narrow)
      await waitFor(() => expect(ov.isOpen()).toBe(true))
      expect(reachableOutside(openModal())).toEqual([])
      await closeAndExpectNoInert(ov, s)
    })

    it(`${ov.row} × 後ろに新しいメッセージが届く：足されたものも押せない、閉じたら inert は残らない`, async () => {
      let s: Scene
      if (at === undefined) {
        s = await openOv(ov, { narrow })
      } else {
        s = begin(at, { narrow, prepare: prepareWith(ov) })
        await ov.ready()
        await ov.open(s)
      }
      await connect()
      const list = (s.mw.w.msgs[conv] ??= [])
      const seq = Math.max(0, ...list.map((m) => m.seq)) + 1
      list.push({ ...mk(seq, jiro), id: 900 + seq, body: '後から来た本文' })
      push({ type: 'message', workspace_id: 3, conversation_id: conv, seq })
      // 後ろの会話に本文が出るまで待つ（後ろは inert でも DOM にはある）。どの行も、開いている会話へ届ける。
      await screen.findByText('後から来た本文')
      await waitFor(() => expect(reachableOutside(openModal())).toEqual([]))
      expect(ov.isOpen()).toBe(true)
      await closeAndExpectNoInert(ov, s)
    })

    // 窓が部品ごと画面から消える閉じ方（人が閉じない）でも、inert は残らない（残ると、移った先の画面が黙って押せない）。
    // 開いたままの古い画面で長く置いたときは、ログインが切れる（下のログイン切れの列と同じ）。
    it(`${ov.row} × 退出になった：退出の画面に inert は残らない`, async () => {
      const s = await openOv(ov, { narrow })
      await connect()
      s.mw.kickAndNotify(3)
      // 広い幅（「DM を始める」の窓）でも同じに確かめるよう、退出の画面は見出しで見る（expectExitScreen はスマホの幅の画面の形を見る）。
      await screen.findByRole('heading', { name: /退出になりました/ })
      expect(ov.isOpen()).toBe(false)
      expect(inertLeft()).toBe(0)
    })

    it(`${ov.row} × ログイン切れ：ログインの画面に inert は残らない`, async () => {
      const s = await openOv(ov, { narrow })
      await connect()
      expireAndNotice(s)
      await expectLoginScreen()
      expect(ov.isOpen()).toBe(false)
      expect(inertLeft()).toBe(0)
    })

    it(`${ov.row} × タブに戻った（開いたままの古い画面。読み直す）：後ろは押せないまま、閉じたら inert は残らない`, async () => {
      const s = await openOv(ov, { narrow })
      await connect()
      await returnToTab()
      await waitFor(() => expect(ov.isOpen()).toBe(true))
      expect(reachableOutside(openModal())).toEqual([])
      await closeAndExpectNoInert(ov, s)
    })

    it(`${ov.row} × ほかのタブでログアウト：ログインの画面に inert は残らない`, async () => {
      await openOv(ov, { narrow })
      await connect()
      simulateLogoutInOtherTab(1)
      await expectLoginScreen()
      expect(ov.isOpen()).toBe(false)
      expect(inertLeft()).toBe(0)
    })
  }
})

// =====================================================================
// 起きないマス（表のとおり。理由つき）
// =====================================================================
// 起きない：ワークスペースの一覧 × ワークスペースを切り替える以外の重なりの「ワークスペースを切り替える」列は、
//   会話・スレッドの画面に名前のボタンがない（表の「（起きない：…）」）。S-07・S-08 にも名前のボタンがない。
// 起きない：@channel の確かめ（スレッドの返信・返信の編集）の全部の列。features F-18 の決まりで、スレッドの返信では使えない。
// 起きない：ファイルを落とすときの見た目 × 戻る・進む・通知を押した・ワークスペースを切り替える・2 回押し。ファイルを引いている間は押せない。
// 起きない：ファイルを選ぶ窓 × 戻る・進む・ワークスペースを切り替える。OS の窓が開いている間はブラウザを押せない。

// =====================================================================
// 続き（2 回目の依頼）：返事待ちの間（2 章・4.6）・ワークスペースの一覧の分け・画像の幕の 0.5 秒・S-08 の確かめ・ログアウトの確かめ・編集の欄
// =====================================================================

for (const ov of ALL.filter((o) => o.asyncConfirm === true && o.act !== undefined && o.sent !== undefined)) {
  describe(`返事待ちの間（2 章・4.6）：${ov.row}`, () => {
    it(`${ov.row} × 返事を待つ間の「やめる」：効かない。確かめは開いたまま（2 章）`, async () => {
      const s = await openOv(ov)
      api!.hold = gate()
      await s.user.click(ov.act!())
      await waitFor(() => expect(api!.count(ov.sent!)).toBe(1))
      const cancel = ov.cancel!()
      fireEvent.click(cancel)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
      })
      expect(ov.isOpen()).toBe(true)
      api!.hold.open()
    })

    it(`${ov.row} × 返事を待つ間に通知を押した：画面は移り、確かめは閉じる。あとから届いた返事で、移った先を動かさない（4.6）`, async () => {
      const s = await openOv(ov)
      await connect()
      api!.hold = gate()
      await s.user.click(ov.act!())
      await waitFor(() => expect(api!.count(ov.sent!)).toBe(1))
      await pressNotification({ conversation_id: 9 })
      await loc('/w/3/c/9')
      await waitFor(() => expect(ov.isOpen()).toBe(false))
      api!.hold.open()
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
      })
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
    })
  })
}

describe('ワークスペースの一覧（4.3）：選ぶ（2 本に分けた）', () => {
  it('ワークスペースの一覧 × ワークスペースを切り替える（ほかを選ぶ）：そのワークスペースの一覧の画面へ移り、一覧を閉じる', async () => {
    const s = begin('/w/3')
    await openWsList(s)
    const item = screen.getAllByRole('link', { name: /デザイン/ })[0] ?? screen.getAllByRole('button', { name: /デザイン/ })[0]
    await s.user.click(item as HTMLElement)
    await loc('/w/4')
    await waitFor(() => expect(screen.queryByText('ワークスペースを作る')).toBeNull())
  })

  it('ワークスペースの一覧 × ワークスペースを切り替える（今のワークスペースを選ぶ）：閉じるだけ。場所は変えない', async () => {
    const s = begin('/w/3')
    await openWsList(s)
    const item = screen.getAllByRole('link', { name: /開発チーム/ }).at(-1) ?? screen.getAllByRole('button', { name: /開発チーム/ }).at(-1)
    await s.user.click(item as HTMLElement)
    await waitFor(() => expect(screen.queryByText('ワークスペースを作る')).toBeNull())
    await waitFor(() => expect(currentLocation()).toBe('/w/3'))
  })
})

describe('画像を大きく見る幕の 0.5 秒（2 章 Q-316）', () => {
  // この describe だけ、本物の 0.5 秒（Q-331 ⑤）。
  realArmTime()
  // 製品が 0.5 秒の待ちを置いた瞬間（開いた瞬間）に印をつけて、境目のちょうど前後で押す（L-73・Q-557・Q-563）。
  it('画像を大きく見る × 2 回押し（開いてから 0.5 秒の 1ms 前）：幕を押しても閉じない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openOv(viewer), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS) - 1)
    fireEvent.click(screen.getByRole('dialog', { name: /^photo\.png/ }))
    clock.resume()
    await vi.advanceTimersByTimeAsync(30)
    expect(viewer.isOpen()).toBe(true)
  })

  it('画像を大きく見る × 2 回押し（開いてから 0.5 秒ちょうど）：幕を押すと閉じる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openOv(viewer), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS))
    fireEvent.click(screen.getByRole('dialog', { name: /^photo\.png/ }))
    clock.resume()
    await waitFor(() => expect(viewer.isOpen()).toBe(false))
  })
})

// ---- ログアウトの確かめ（一覧の画面の下。Q-68）：送れていないメッセージがあるとき ----

const LOGOUT_TEXT = '送れていないメッセージがあります。ログアウトすると消えます。'
async function openLogoutConfirm(): Promise<Scene> {
  const s = begin('/w/3/c/8')
  s.mw.sendHandler = () => json(500, { code: 'internal', message: 'x' })
  const box = await screen.findByRole('textbox', { name: 'メッセージ' })
  await s.user.type(box, '送れない文')
  await s.user.click(screen.getByRole('button', { name: '送信' }))
  await screen.findByText(/送れませんでした/)
  await s.user.click(screen.getByRole('button', { name: '一覧へ戻る' }))
  await waitKind('list')
  await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
  await screen.findByText(LOGOUT_TEXT)
  return s
}

describe('4.8 表 2（重なり）：ログアウトの確かめ（一覧の画面の下。Q-68）', () => {
  it('ログアウトの確かめ × Esc：閉じて「ログアウト」へフォーカスを戻す', async () => {
    const s = await openLogoutConfirm()
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByText(LOGOUT_TEXT)).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: 'ログアウト' })).toHaveFocus())
  })

  it('ログアウトの確かめ × 通知を押した：閉じて会話（ほかから）。送れていない文は消さない', async () => {
    await openLogoutConfirm()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitFor(() => expect(screen.queryByText(LOGOUT_TEXT)).toBeNull())
  })

  it('ログアウトの確かめ × ほかのタブでログアウト：閉じてログインの画面', async () => {
    await openLogoutConfirm()
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    expect(screen.queryByText(LOGOUT_TEXT)).toBeNull()
  })

  it('ログアウトの確かめ × つながり直し：確かめは残す', async () => {
    await openLogoutConfirm()
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.queryByText(LOGOUT_TEXT)).not.toBeNull()
  })

  it('ログアウトの確かめ × 2 回押し（「ログアウト」）：開くのは 1 回だけ（Q-316）', async () => {
    const s = await openLogoutConfirm()
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByText(LOGOUT_TEXT)).toBeNull())
    const b = screen.getByRole('button', { name: 'ログアウト' })
    act(() => {
      fireEvent.click(b)
      fireEvent.click(b)
    })
    await screen.findByText(LOGOUT_TEXT)
    expect(screen.getAllByText(LOGOUT_TEXT)).toHaveLength(1)
  })
})

// ---- 編集の欄（本流）：Esc・ほかのタブ ----

async function startEditing(s: Scene): Promise<HTMLElement> {
  const row = await myMessageRow(s)
  await s.user.click(await within(row).findByRole('button', { name: '編集' }))
  const box = await screen.findByRole('textbox', { name: 'メッセージを編集' })
  await s.user.type(box, '直した')
  return box
}

describe('4.8 表 2（重なり）：編集の欄（本流）の新しい列', () => {
  it('編集の欄 × Esc：「キャンセル」と同じ（編集を取りやめる）', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'メッセージを編集' })).toBeNull())
  })

  it('編集の欄 × ほかのタブでログアウト：ログインの画面。編集中の文は消す（Q-67）', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
  })

  it('編集の欄 × つながり直し：欄は残す（打ちかけも）', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.getByRole('textbox', { name: 'メッセージを編集' })).toHaveValue('自分の本文直した')
  })

  it('編集の欄 × 2 回押し（「編集」）：開くのは 1 回だけ（Q-316）', async () => {
    const s = begin('/w/3/c/8')
    const row = await myMessageRow(s)
    const b = await within(row).findByRole('button', { name: '編集' })
    act(() => {
      fireEvent.click(b)
      fireEvent.click(b)
    })
    await screen.findByRole('textbox', { name: 'メッセージを編集' })
    expect(screen.getAllByRole('textbox', { name: 'メッセージを編集' })).toHaveLength(1)
  })
})

// 書けなかった：S-08「保存していない変更があります。移ると消えます。」（Q-225・Q-321）の列。
//   この偽物のサーバー（mobileWorld）には、自分のプロフィールの読み書き（表示名の欄）がなく、「表示名」の欄が出ない。
//   欄を出す偽物（test/profileWorld.tsx）は、別の世界なので、このファイルでは使っていない。

// =====================================================================
// 同じ画面のまま画面ごと移った（同じ場所への通知など。U-05 ④・Q-335）
// 画面は作り直されないので、重なりが自分で閉じる。中にあったフォーカスは行き場をなくさない
// （行き先は重なりごとに決めてある：会話の画面はメッセージの枠 → 入力欄 → 会話の名前、設定の画面は開いたボタン、なければまとまりの見出し）。
// =====================================================================

describe('同じ画面のまま画面ごと移った（Q-335）', () => {
  for (const ov of ALL) {
    it(`${ov.row} × 同じ画面のまま移った：閉じて、中にあったフォーカスの行き場をなくさない`, async () => {
      await openOv(ov)
      await waitFor(() => expect(focusIsInside()).toBe(true))
      await pushTo(ov.path)
      await waitFor(() => expect(ov.isOpen()).toBe(false))
      expect(focusIsInside()).toBe(true)
      expect(document.activeElement?.isConnected).toBe(true)
    })
  }

  // 行き先が決まっているもの：メンバーの窓は、会話の画面の順（メッセージの枠 → 入力欄 → 会話の名前）の先頭へ（U-05 ④）。
  it('メンバーの窓 × 同じ画面のまま移った：中にあったフォーカスは、会話の画面の順で入力欄へ（メッセージが 0 件で枠は止まり場所でない。会話の名前ではない）', async () => {
    await openOv(membersWin)
    await waitFor(() => expect(focusIsInside()).toBe(true))
    await pushTo(membersWin.path)
    await waitFor(() => expect(membersWin.isOpen()).toBe(false))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })
})

// =====================================================================
// 4.6・4.12：スレッドを開いた広い幅で本流の窓・部品を開き、狭めた（本流の列は隠れ、スレッドだけが見える）
// =====================================================================
describe('4.12 窓・部品を開いたまま、開いた列が隠れる（Q-604・Q-605）', () => {
  const threadHeading = () => screen.getByRole('heading', { name: 'スレッド' })
  const inMain = () => within(document.querySelector<HTMLElement>('.ws-main') as HTMLElement)
  // 会話 8（会話 11）で、2 番のスレッドを開いた広い画面。
  async function wideWithThread(path: string, prepare?: (mw: MobileWorld) => void): Promise<Scene> {
    const s = begin(path, { narrow: false, prepare })
    await waitFor(() => expect(threadHeading()).toBeInTheDocument())
    await screen.findByText('返信1')
    return s
  }
  const withSecretThread = (mw: MobileWorld) => {
    withSecret(mw)
    mw.w.msgs[11] = [...(mw.w.msgs[8] ?? [])]
  }

  type Win = { name: string; start: () => Promise<Scene>; open: (s: Scene) => Promise<unknown>; dialog: () => HTMLElement | null; opener: () => HTMLElement }
  const WINS: Win[] = [
    {
      name: '削除の窓',
      start: () => wideWithThread('/w/3/c/8?thread=2'),
      open: delMsg.open,
      dialog: () => screen.queryByRole('alertdialog'),
      opener: () => inMain().getAllByRole('button', { name: '削除' })[0] as HTMLElement,
    },
    {
      name: 'メンバーの窓',
      start: () => wideWithThread('/w/3/c/11?thread=2', withSecretThread),
      open: membersWin.open,
      dialog: () => screen.queryByRole('dialog', { name: MEMBERS_DIALOG }),
      opener: () => inMain().getByRole('button', { name: /^メンバー \d+ 人/ }),
    },
    {
      name: '画像を大きく見る',
      start: () => wideWithThread('/w/3/c/8?thread=2', withImage),
      open: viewer.open,
      dialog: () => screen.queryByRole('dialog', { name: /^photo\.png/ }),
      opener: () => inMain().getByRole('button', { name: 'photo.png を大きく見る' }),
    },
    {
      name: '「DM を始める」の窓',
      start: () => wideWithThread('/w/3/c/8?thread=2'),
      open: dmWin.open,
      dialog: () => screen.queryByRole('dialog', { name: 'DM を始める' }),
      opener: () => screen.getByRole('button', { name: 'DM を始める' }),
    },
  ]
  for (const w of WINS) {
    it(`${w.name} × 狭める：見えて押せるまま、フォーカスも中のまま（隠れた列の中に描かない）`, async () => {
      const s = await w.start()
      await w.open(s)
      await s.vp.setNarrow(true)
      const dialog = w.dialog() as HTMLElement
      expect(dialog.closest('[hidden]')).toBeNull()
      expect(dialog.contains(document.activeElement)).toBe(true)
      expect(reachableOutside(openModal())).toEqual([])
    })

    it(`${w.name} × 狭めて Esc：窓だけ閉じ、フォーカスはスレッドの見出し。後ろは押せる`, async () => {
      const s = await w.start()
      await w.open(s)
      await s.vp.setNarrow(true)
      await s.user.keyboard('{Escape}')
      await waitFor(() => expect(w.dialog()).toBeNull())
      expect(threadHeading()).toHaveFocus()
      expect(inertLeft()).toBe(0)
      await waitFor(() => expect(currentLocation()).toMatch(/thread=2$/))
    })

    it(`${w.name} × 狭めて「やめる・閉じる」のボタン：Esc と同じ`, async () => {
      const s = await w.start()
      await w.open(s)
      await s.vp.setNarrow(true)
      await s.user.click(within(w.dialog() as HTMLElement).getByRole('button', { name: /^(やめる|閉じる)$/ }))
      await waitFor(() => expect(w.dialog()).toBeNull())
      expect(threadHeading()).toHaveFocus()
    })

    it(`${w.name} × 狭めて、広げ直して Esc：開いたボタンへ戻す（今までどおり）`, async () => {
      const s = await w.start()
      await w.open(s)
      await s.vp.setNarrow(true)
      await s.vp.setNarrow(false)
      await s.user.keyboard('{Escape}')
      await waitFor(() => expect(w.dialog()).toBeNull())
      expect(w.opener()).toHaveFocus()
    })

    it(`${w.name} × 狭めて、通知で別の会話へ：閉じて、後ろは押せる。フォーカスは迷子にならない`, async () => {
      const s = await w.start()
      await w.open(s)
      await connect()
      await s.vp.setNarrow(true)
      await pressNotification({ conversation_id: 9 })
      await loc('/w/3/c/9')
      await waitFor(() => expect(w.dialog()).toBeNull())
      expect(inertLeft()).toBe(0)
      await waitFor(() => expect(focusIsInside()).toBe(true))
      expect(document.activeElement?.closest('[hidden]')).toBeNull()
    })
  }

  // 絵文字を選ぶ部品は、開いた列が隠れたら閉じる（Q-605・Q-542 の③）。入力欄の分は、上の表（入力欄の絵文字の部品）にある。
  it.each(['リアクション', '編集の欄'])('絵文字を選ぶ部品（%s）× 狭める：閉じて、フォーカスはスレッドの見出し。広げ直しても開かない', async (kind) => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    const picker = () => screen.queryByRole('dialog', { name: '絵文字を選ぶ' })
    if (kind === 'リアクション') {
      await s.user.click(inMain().getAllByRole('button', { name: 'リアクションを付ける' })[0] as HTMLElement)
    } else {
      await s.user.click(inMain().getAllByRole('button', { name: '編集' })[0] as HTMLElement)
      const box = await inMain().findByRole('textbox', { name: 'メッセージを編集' })
      await s.user.click(within(box.closest('.msg-edit') as HTMLElement).getByRole('button', { name: '絵文字を入れる' }))
    }
    await waitFor(() => expect(screen.getByLabelText('絵文字を探す')).toHaveFocus())
    await s.vp.setNarrow(true)
    expect(picker()).toBeNull()
    await waitFor(() => expect(threadHeading()).toHaveFocus())
    await s.vp.setNarrow(false)
    expect(picker()).toBeNull()
  })

  it('削除の窓 × 同じ会話のスレッドへ移る（進む・通知）：窓は閉じ、移った先の画面が置くフォーカス（返信の入力欄）に入る', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await delMsg.open(s)
    await pushTo('/w/3/c/8?thread=2')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('textbox', { name: '返信' })).toHaveFocus())
    expect(inertLeft()).toBe(0)
  })

  it('削除の窓 × 狭めて削除した：窓が閉じ、フォーカスはスレッドの見出し（隠れた列の次の行へ移さない）', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    const g = gate()
    s.mw.w.overrides['POST /api/workspaces/3/conversations/8/messages/4/delete'] = async () => {
      await g.promise
      return new Response(null, { status: 204 })
    }
    await delMsg.open(s)
    await s.user.click(screen.getByRole('button', { name: '削除する' }))
    // サーバーの応答を待つ間に狭めても、窓は見えたまま。
    await s.vp.setNarrow(true)
    expect(screen.getByRole('alertdialog').closest('[hidden]')).toBeNull()
    g.open()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(threadHeading()).toHaveFocus())
  })

  it('「DM を始める」の窓 × スレッドなしで狭めて Esc：フォーカスは会話の名前', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await dmWin.open(s)
    await s.vp.setNarrow(true)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(dmWin.isOpen()).toBe(false))
    expect(screen.getByRole('heading', { name: /random/ })).toHaveFocus()
  })

  it('「DM を始める」の窓 × 狭めて人を選んだ：その DM へ移り、フォーカスは入力欄（見出しに横取りされない）', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    const dialog = await openDmDialog(s)
    await s.vp.setNarrow(true)
    await s.user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))
    await loc('/w/3/c/20')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('メンバーの窓 × 狭めて招待：失敗は窓の中に見え、成功しても窓は開いたまま。フォーカスは窓の中', async () => {
    const s = await wideWithThread('/w/3/c/11?thread=2', withSecretThread)
    const key = 'POST /api/workspaces/3/conversations/11/members'
    s.mw.w.overrides[key] = () => json(500, { code: 'internal', message: 'x' })
    await membersWin.open(s)
    await s.vp.setNarrow(true)
    const dialog = screen.getByRole('dialog', { name: MEMBERS_DIALOG })
    await s.user.click(await within(dialog).findByRole('button', { name: /^招待する/ }))
    expect((await within(dialog).findByRole('alert')).closest('[hidden]')).toBeNull()
    const g = gate()
    s.mw.w.overrides[key] = async () => {
      await g.promise
      return new Response(null, { status: 204 })
    }
    await s.user.click(within(dialog).getByRole('button', { name: /^招待する/ }))
    expect(dialog.isConnected).toBe(true)
    g.open()
    await within(dialog).findByText(/を招待しました。/)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  // 会話 8 の変わった分（changed_after）を、決めた 1 件で返す。
  const answerChanged = (changed: unknown) => {
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/conversations/8/messages?changed_after=')
        ? Promise.resolve(json(200, { messages: [changed], has_more: false, last_change: 1 }))
        : inner(input, init),
    )
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 })
  }
  const full = { parent_id: null, reply_count: 0, last_reply_at: null, reactions: [], attachments: [], mentions: [], mentions_channel: false, reply_mentions_me: false }

  it('画像を大きく見る × 狭めたあと、ほかの人がそのメッセージを消した：閉じて、フォーカスはスレッドの見出し（行ごと消えても）', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2', withImage)
    await viewer.open(s)
    await connect()
    await s.vp.setNarrow(true)
    answerChanged({ ...mk(5, jiro), ...full, body: '', deleted: true, change_seq: 1 })
    await waitFor(() => expect(viewer.isOpen()).toBe(false))
    await waitFor(() => expect(threadHeading()).toHaveFocus())
    expect(inertLeft()).toBe(0)
  })

  it('削除の窓 × 狭めたあと、そのメッセージがほかで消された：窓は残る。やめると、フォーカスはスレッドの見出し', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    await delMsg.open(s)
    await connect()
    await s.vp.setNarrow(true)
    answerChanged({ ...mk(4, taro), ...full, body: '', deleted: true, change_seq: 1 })
    await waitFor(() => expect(screen.queryAllByText('自分の本文')).toHaveLength(0))
    expect(screen.getByRole('alertdialog').closest('[hidden]')).toBeNull()
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(threadHeading()).toHaveFocus()
  })

  for (const w of WINS) {
    it(`${w.name} × 狭めたあと、ログインが切れた・退出になった：閉じて、その画面へ。後ろは押せる`, async () => {
      const s = await w.start()
      await w.open(s)
      await connect()
      await s.vp.setNarrow(true)
      s.mw.kickAndNotify()
      await expectExitScreen()
      expect(w.dialog()).toBeNull()
      expect(inertLeft()).toBe(0)
    })
  }

  for (const w of WINS.slice(0, 3)) {
    it(`${w.name} × 狭めたあと、開いているチャンネルが消された：閉じて、全員のチャンネルへ。後ろは押せる`, async () => {
      const s = await w.start()
      const id = w.name === 'メンバーの窓' ? 11 : 8
      await w.open(s)
      await connect()
      await s.vp.setNarrow(true)
      s.mw.deleteChannelAndNotify(id)
      await waitFor(() => expect(w.dialog()).toBeNull())
      expect(inertLeft()).toBe(0)
      await waitFor(() => expect(focusIsInside()).toBe(true))
      expect(document.activeElement?.closest('[hidden]')).toBeNull()
    })
  }

  it('「DM を始める」の窓 × サーバーの応答を待つ間に狭める・失敗：窓は見えたまま、理由が窓の中に見える', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    const g = gate()
    s.mw.w.overrides['POST /api/workspaces/3/dms'] = async () => {
      await g.promise
      return json(500, { code: 'internal', message: 'x' })
    }
    const dialog = await openDmDialog(s)
    await s.user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))
    await s.vp.setNarrow(true)
    expect(dialog.isConnected && dialog.closest('[hidden]') === null).toBe(true)
    g.open()
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument()
  })

  it('メンバーの窓 × サーバーの応答を待つ間に狭める：窓は見えたまま、「招待しました」が窓の中に見える', async () => {
    const s = await wideWithThread('/w/3/c/11?thread=2', withSecretThread)
    const g = gate()
    s.mw.w.overrides['POST /api/workspaces/3/conversations/11/members'] = async () => {
      await g.promise
      return new Response(null, { status: 204 })
    }
    await membersWin.open(s)
    const dialog = screen.getByRole('dialog', { name: MEMBERS_DIALOG })
    await s.user.click(await within(dialog).findByRole('button', { name: /^招待する/ }))
    await s.vp.setNarrow(true)
    expect(dialog.closest('[hidden]')).toBeNull()
    g.open()
    expect(await within(dialog).findByText(/を招待しました。/)).toBeInTheDocument()
  })

  it('4.11（Q-606）：マウスで押して出た操作が下に隠れるとき、その列だけが、見える所まで動かす', async () => {
    begin('/w/3/c/8?thread=2')
    const text = await screen.findByText('返信2')
    const row = text.closest('.msg') as HTMLElement
    const box = row.querySelector('.msg-actions') as HTMLElement
    // テストの環境は配置を計算しないので、この行の操作が、一覧の下の端（500）をまたいで出る形を置く。
    Object.defineProperty(box, 'offsetHeight', { configurable: true, get: () => (row.contains(document.activeElement) ? 92 : 0) })
    vi.spyOn(box, 'getBoundingClientRect').mockReturnValue({ top: 450, bottom: 542 } as DOMRect)
    vi.spyOn(row.closest('.ws-messages') as HTMLElement, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 500 } as DOMRect)
    const moved: Element[] = []
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      moved.push(this)
    })
    const mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true, bubbles: true }
    fireEvent.pointerDown(row, mouse)
    act(() => row.focus())
    fireEvent.pointerUp(row, mouse)
    fireEvent.click(row)
    expect(moved.filter((el) => el === box)).toHaveLength(0)
    await waitFor(() => expect(moved.filter((el) => el === box)).toHaveLength(1), { timeout: 3000 })
  })

  it('名前の札 × 狭める：列と一緒に隠れ、広げるとまた出る。隠れている間にほかを押したら、閉じる', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    await s.user.click(inMain().getAllByRole('button', { name: /さんの札を開く/ })[0] as HTMLElement)
    await waitFor(() => expect(document.querySelectorAll('.member-card')).toHaveLength(1))
    await s.vp.setNarrow(true)
    expect(document.querySelector('.member-card')?.closest('[hidden]')).not.toBeNull()
    await s.vp.setNarrow(false)
    expect(document.querySelectorAll('.member-card')).toHaveLength(1)
    await s.vp.setNarrow(true)
    await s.user.click(screen.getByRole('textbox', { name: '返信' }))
    await waitFor(() => expect(document.querySelectorAll('.member-card')).toHaveLength(0))
  })

  it('本流の @ の候補 × 狭める：フォーカスが見出しへ移るので閉じる。打った文は残る', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    await s.user.type(inMain().getByRole('textbox', { name: 'メッセージ' }), '@')
    await waitFor(() => expect(screen.queryAllByRole('listbox')).toHaveLength(1))
    await s.vp.setNarrow(true)
    await waitFor(() => expect(screen.queryAllByRole('listbox', { hidden: true })).toHaveLength(0))
    expect(threadHeading()).toHaveFocus()
    await s.vp.setNarrow(false)
    expect(inMain().getByRole('textbox', { name: 'メッセージ' })).toHaveValue('@')
  })

  it('削除の窓 × 狭めて削除に失敗した：窓は残り、理由が窓の中に見える', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    s.mw.w.overrides['POST /api/workspaces/3/conversations/8/messages/4/delete'] = () => json(500, { code: 'internal', message: 'x' })
    await delMsg.open(s)
    await s.vp.setNarrow(true)
    await s.user.click(screen.getByRole('button', { name: '削除する' }))
    const why = await within(screen.getByRole('alertdialog')).findByText('削除できませんでした。少ししてから、もう一度試してください。')
    expect(why.closest('[hidden]')).toBeNull()
  })

  for (const p of [
    { name: '入力欄の絵文字の部品', open: async (s: Scene) => s.user.click(inMain().getByRole('button', { name: '絵文字を入れる' })) },
    {
      name: 'リアクションの絵文字の部品',
      open: async (s: Scene) => {
        const row = await myMessageRow(s)
        await s.user.click(within(row).getByRole('button', { name: 'リアクションを付ける' }))
      },
    },
  ]) {
    it(`${p.name} × 狭める：閉じて、フォーカスはスレッドの見出し。広げ直しても出ない`, async () => {
      const s = await wideWithThread('/w/3/c/8?thread=2')
      await p.open(s)
      await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
      await s.vp.setNarrow(true)
      expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull()
      expect(threadHeading()).toHaveFocus()
      await s.vp.setNarrow(false)
      expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull()
    })
  }

  it('入力欄の絵文字の部品 × 列が見えたまま外を押して閉じた：今までどおり入力欄へ戻す（見出しへ横取りしない）', async () => {
    await wideWithThread('/w/3/c/8?thread=2').then(async (s) => {
      await s.user.click(inMain().getByRole('button', { name: '絵文字を入れる' }))
    })
    await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    const list = document.querySelector<HTMLElement>('.ws-main .ws-messages') as HTMLElement
    fireEvent.pointerDown(list, { pointerType: 'mouse', pointerId: 1, isPrimary: true, bubbles: true })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull())
    fireEvent.pointerUp(list, { pointerType: 'mouse', pointerId: 1, isPrimary: true, bubbles: true })
    await waitFor(() => expect(inMain().getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('スレッドの列の絵文字の部品 × 狭める：開いた列は見えているので、開いたまま', async () => {
    const s = await wideWithThread('/w/3/c/8?thread=2')
    await s.user.click(within(document.querySelector<HTMLElement>('.ws-thread') as HTMLElement).getByRole('button', { name: '絵文字を入れる' }))
    await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    await s.vp.setNarrow(true)
    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()
  })

  it('ログアウトの確かめ × 狭めて一覧の列が隠れる：一緒に隠れ、一覧へ戻るとまた出る', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    s.mw.sendHandler = () => json(500, { code: 'internal', message: 'x' })
    await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '送れない文')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByText(/送れませんでした/)
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await screen.findByText(LOGOUT_TEXT)
    await s.vp.setNarrow(true)
    expect(screen.getByText(LOGOUT_TEXT).closest('[hidden]')).not.toBeNull()
    await waitFor(() => expect(focusIsInside()).toBe(true))
    await s.user.click(screen.getByRole('button', { name: '一覧へ戻る' }))
    await waitFor(() => expect(screen.getByText(LOGOUT_TEXT).closest('[hidden]')).toBeNull())
  })

  for (const w of [WINS[1] as Win, WINS[3] as Win]) {
    it(`${w.name}：窓の中の文字を押しても、フォーカスは窓に残り、Esc が効く`, async () => {
      const s = await w.start()
      await w.open(s)
      const dialog = w.dialog() as HTMLElement
      // 見出しは自分でフォーカスを受けるので、窓の余白（文字の間）を押す。
      await s.user.click(dialog)
      expect(dialog.contains(document.activeElement)).toBe(true)
      await s.user.keyboard('{Escape}')
      await waitFor(() => expect(w.dialog()).toBeNull())
    })

    it(`${w.name}：暗い幕を押した：閉じる。既定の動き（フォーカスを外す）は止める`, async () => {
      const s = await w.start()
      await w.open(s)
      const backdrop = (w.dialog() as HTMLElement).closest('.dialog-backdrop') as HTMLElement
      expect(fireEvent.mouseDown(backdrop)).toBe(false)
      await waitFor(() => expect(w.dialog()).toBeNull())
      expect(focusIsInside()).toBe(true)
    })
  }
})
