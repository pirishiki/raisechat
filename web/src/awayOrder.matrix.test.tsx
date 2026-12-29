import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, json, pending, returnToTab, taro, type Handler } from './test/helpers.tsx'
import { begin, jiro, mk, openDmDialog, pushTo, setupMobileSuite, settleFor, type Entry, type MobileOptions, type MobileWorld, type Scene } from './test/mobileWorld.tsx'
import type { ApiMsg } from './test/unreadWorld.tsx'

// 同じことを 2 回頼み、返事が前後して届いたときの「離れたあとの知らせの枠」（画面設計書 4.8・L-181）の組み合わせのテスト。
// 表は docs/matrix-away-order.md。名前の終わりの /P1/O1・/B1 が、表の行と列。
// 操作を起こす手順は awayNotice.matrix.test.tsx の「操作の表」と同じ。枠だけを動かすテストは awayModel.matrix.test.tsx。
setupMobileSuite()

// ---- 場所・文・定数 ----

const E0 = '/w/3/c/7'
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const REASON_A = 'いまは操作できません。'
const REASON_B = 'もう少し待ってください。'
const FRAME_NAME = '離れたあとの知らせ'

const CHANNEL_NAME: Record<number, string> = { 8: 'random', 9: 'dev', 11: 'ideas', 12: 'plans', 10: 'lounge', 13: 'secret' }
const leaveText = (conv: number, reason: string) => `#${CHANNEL_NAME[conv]} から抜けられませんでした。${reason}`

const failWith = (reason: string, status = 403, code = 'not_allowed'): Response => json(status, { code, message: reason })
const noContent = (): Response => new Response(null, { status: 204 })

// ---- 偽物のサーバーの上に、呼び出しごとの返事を差しこむ層 ----

type Pending = ReturnType<typeof pending>

type S = Scene & {
  // 「METHOD URL」（またはクエリを除いた URL）ごとに、返事を決める（あとからも差しかえられる）。
  on: (key: string, handler: Handler) => void
  calls: string[]
  count: (key: string | RegExp) => number
}

type OpenOpts = {
  narrow?: boolean
  world?: MobileOptions
  handlers?: Record<string, Handler>
  prepare?: (mw: MobileWorld) => void
  index?: number
}

const person = (id: number, login: string, name: string) => ({ id, login_id: login, display_name: name })
const extraChannel = (id: number, name: string, isPrivate = false) => ({
  id,
  kind: 'channel' as const,
  name,
  is_private: isPrivate,
  is_general: false,
  joined: true,
  member_count: 3,
})

// 画面を出す（既定は PC の幅）。チャンネル 11・12・13（プライベート）と、会話 20（DM）の自分のメッセージ、会話 8 の自分のリアクション付きメッセージを足す。
function open(path: Entry | Entry[], o: OpenOpts = {}): S {
  const hs: Record<string, Handler> = { ...o.handlers }
  const calls: string[] = []
  const s = begin(path, {
    narrow: o.narrow ?? false,
    world: o.world,
    index: o.index,
    prepare: (mw) => {
      mw.w.channels.push(extraChannel(11, 'ideas'), extraChannel(12, 'plans'), extraChannel(13, 'secret', true))
      mw.w.msgs[11] = [mk(1, jiro)]
      mw.w.msgs[12] = [mk(1, jiro)]
      mw.w.msgs[13] = [mk(1, jiro)]
      mw.w.msgs[20] = [mk(1, jiro), { ...mk(4, taro), body: '自分の本文' } as ApiMsg]
      const withReaction = {
        ...mk(5, taro),
        body: 'リアクション付き',
        reactions: [{ emoji: '👍', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }],
      } as unknown as ApiMsg
      mw.w.msgs[8] = [...(mw.w.msgs[8] ?? []), withReaction]
      o.prepare?.(mw)
      const inner = globalThis.fetch
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method ?? 'GET'
          const url = String(input)
          calls.push(`${method} ${url}`)
          const h = hs[`${method} ${url}`] ?? hs[`${method} ${url.split('?')[0]}`]
          if (h !== undefined) {
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
            return h(body, init?.signal)
          }
          return inner(input, init)
        }),
      )
    },
  })
  return Object.assign(s, {
    on: (key: string, handler: Handler) => {
      hs[key] = handler
    },
    calls,
    count: (key: string | RegExp) => calls.filter((c) => (typeof key === 'string' ? c === key : key.test(c))).length,
  })
}

// ---- 枠を見る ----

const frameOf = () => screen.queryByRole('region', { name: FRAME_NAME })

// 枠の中の文（role=alert）。「閉じる」の字は除く。上から順。
function noticeTexts(): string[] {
  const f = frameOf()
  if (f === null) {
    return []
  }
  return within(f)
    .queryAllByRole('alert')
    .map((a) => (a.textContent ?? '').replace('閉じる', '').trim())
}

// 「閉じる」は、ほかの部品にもあるので、必ず枠の中に絞って探す。
const closeButtons = () => {
  const f = frameOf()
  return f === null ? [] : within(f).queryAllByRole('button', { name: '閉じる' })
}

async function expectTexts(expected: string[]): Promise<void> {
  // 失敗したとき、出ている文が読めるように、改行でつないだ文字で比べる。
  await waitFor(() => expect(noticeTexts().join('\n')).toBe(expected.join('\n')))
  expect(closeButtons()).toHaveLength(expected.length)
}

async function expectNoFrame(): Promise<void> {
  await settleFor(40)
  expect(frameOf()).toBeNull()
}

type Run = {
  s: S
  // 返事を待たせる呼び出し（METHOD URL）と、待たせた返事。
  key: string
  p: Pending
  // 操作を始める（返事を待つところまで）。
  start: () => Promise<void>
  // 画面ごと移る。
  leave: () => Promise<void>
  // 成功の返事。
  ok: () => Response
  // 枠に出る文（〇〇は理由）。
  text: (reason: string) => string
}
const LEAVE_8 = 'POST /api/workspaces/3/conversations/8/leave'
async function fillLogin(s: S, id = 'taro'): Promise<void> {
  await s.user.type(await screen.findByLabelText('ユーザー ID'), id)
  await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
}
type Op = {
  name: string
  make: () => Promise<Run>
}

const fullMsg = (over: Record<string, unknown> = {}) => ({
  ...mk(4, taro),
  body: '自分の本文',
  change_seq: 1,
  parent_id: null,
  reply_count: 0,
  last_reply_at: null,
  reactions: [],
  attachments: [],
  mentions: [],
  mentions_channel: false,
  reply_mentions_me: false,
  ...over,
})

async function rowWith(text: string): Promise<HTMLElement> {
  return waitFor(() => {
    const hit = screen.getAllByRole('listitem').find((li) => (li.textContent ?? '').includes(text) && li.querySelector('time') !== null)
    if (hit === undefined) {
      throw new Error(`「${text}」の行がない`)
    }
    return hit
  })
}

// 操作の部品を組み立てる手伝い。
function run(s: S, key: string, p: Pending, start: () => Promise<void>, ok: () => Response, text: (r: string) => string, leave?: () => Promise<void>): Run {
  s.on(key, p.handler)
  return { s, key, p, start, leave: leave ?? (() => pushTo(E0)), ok, text }
}

// 設定の画面（S-07）の手伝い。
const OWNER = { owner: true } satisfies MobileOptions
const memberList = [
  { id: 1, login_id: 'taro', display_name: '山田 太郎', is_owner: true },
  { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false },
  { id: 5, login_id: 'saburo', display_name: '佐藤 三郎', is_owner: false },
]
const inviteRow = { id: 1, token: TOKEN, expires_at: '2027-01-01T00:00:00.000Z', remaining_seconds: 604800 }

function innermostRow(name: string | RegExp, extra?: RegExp): HTMLElement {
  const re = typeof name === 'string' ? new RegExp(name) : name
  const rows = screen
    .getAllByRole('listitem')
    .filter((li) => re.test(li.textContent ?? '') && (extra === undefined || extra.test(li.textContent ?? '')))
    .filter((li) => within(li).queryAllByRole('listitem').length === 0)
  if (rows.length === 0) {
    throw new Error(`「${String(name)}」の行が見つかりません`)
  }
  return rows[0] as HTMLElement
}

// 確かめの文から、決める側のボタン（取り消す側「やめる」のすぐ前）を探して押す。
async function pressConfirmOk(s: S, text: string | RegExp, cancelLabel = 'やめる'): Promise<void> {
  const textNode = await screen.findByText(text)
  let node: HTMLElement | null = textNode
  while (node !== null) {
    const buttons = Array.from(node.querySelectorAll('button'))
    const cancel = buttons.findIndex((b) => b.textContent === cancelLabel)
    if (cancel > 0) {
      await s.user.click(buttons[cancel - 1] as HTMLElement)
      return
    }
    node = node.parentElement
  }
  throw new Error('確かめの行が見つかりません')
}

const SETTINGS_HANDLERS = (): Record<string, Handler> => ({
  'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
  'GET /api/workspaces/3/members': () => json(200, { members: memberList }),
})

const OPS: Op[] = [
  {
    name: 'チャンネルから抜ける',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        LEAVE_8,
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
        },
        () => json(200, {}),
        (r) => leaveText(8, r),
      )
    },
  },
  {
    name: 'メッセージの削除',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        `POST /api/workspaces/3/conversations/8/messages/4/delete`,
        pending(),
        async () => {
          const row = await rowWith('自分の本文')
          await s.user.hover(row)
          await s.user.click(await within(row).findByRole('button', { name: '削除' }))
          const dialog = await screen.findByRole('alertdialog')
          await s.user.click(within(dialog).getByRole('button', { name: '削除する' }))
        },
        noContent,
        (r) => `#random のメッセージを削除できませんでした。${r}`,
      )
    },
  },
  {
    name: 'メッセージの編集',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        `POST /api/workspaces/3/conversations/8/messages/4/edit`,
        pending(),
        async () => {
          const row = await rowWith('自分の本文')
          await s.user.hover(row)
          await s.user.click(await within(row).findByRole('button', { name: '編集' }))
          const box = await within(row).findByRole('textbox')
          await s.user.clear(box)
          await s.user.type(box, '直した文')
          await s.user.click(within(row).getByRole('button', { name: '保存' }))
        },
        () => json(200, { message: fullMsg({ body: '直した文', edited_at: new Date().toISOString() }), changed: true }),
        (r) => `#random のメッセージを編集できませんでした。${r} 書きかけは、その会話を開くと残っています。`,
      )
    },
  },
  {
    name: 'リアクション（付ける）',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        `POST /api/workspaces/3/conversations/8/messages/4/reactions/add`,
        pending(),
        async () => {
          const row = await rowWith('自分の本文')
          await s.user.hover(row)
          await s.user.click(await within(row).findByRole('button', { name: 'リアクションを付ける' }))
          const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
          const group = await within(dialog).findByRole('group', { name: 'スマイリーと感情' })
          await s.user.click(group.querySelector('button') as HTMLElement)
        },
        () => json(200, { message: fullMsg({ reactions: [{ emoji: '😀', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }] }), changed: true }),
        (r) => `#random のリアクションを付けられませんでした。${r}`,
      )
    },
  },
  {
    name: 'リアクション（外す）',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        'POST /api/workspaces/3/conversations/8/messages/5/reactions/remove',
        pending(),
        async () => {
          const row = await rowWith('リアクション付き')
          await s.user.click(within(within(row).getByLabelText('リアクション')).getByRole('button', { name: '👍 1 人' }))
        },
        () => json(200, { message: fullMsg({ id: 5, seq: 5, body: 'リアクション付き', reactions: [] }), changed: true }),
        (r) => `#random のリアクションを外せませんでした。${r}`,
      )
    },
  },
  {
    name: 'チャンネルに入る',
    make: async () => {
      const s = open('/w/3/c/10')
      return run(
        s,
        'POST /api/workspaces/3/conversations/10/join',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: '参加する' }))
        },
        noContent,
        (r) => `#lounge に入れませんでした。${r}`,
      )
    },
  },
  {
    name: 'チャンネルに招待',
    make: async () => {
      const s = open('/w/3/c/13', {
        handlers: {
          'GET /api/workspaces/3/conversations/13/members': () =>
            json(200, {
              members: [person(1, 'taro', '山田 太郎'), person(2, 'jiro', '鈴木 次郎')],
              candidates: [person(5, 'saburo', '佐藤 三郎')],
            }),
        },
      })
      return run(
        s,
        'POST /api/workspaces/3/conversations/13/members',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: /^メンバー\s*\d+\s*人/ }))
          const dialog = await screen.findByRole('dialog')
          await within(dialog).findByText(/佐藤 三郎/)
          await s.user.click(within(dialog).getByRole('button', { name: '招待する' }))
        },
        noContent,
        (r) => `#secret に 佐藤 三郎さん を招待できませんでした。${r}`,
      )
    },
  },
  {
    name: 'DM を始める',
    make: async () => {
      const s = open(E0)
      return run(
        s,
        'POST /api/workspaces/3/dms',
        pending(),
        async () => {
          const dialog = await openDmDialog(s)
          await s.user.click(await within(dialog).findByRole('button', { name: /佐藤 三郎/ }))
        },
        () => json(200, { conversation_id: 21 }),
        (r) => `佐藤 三郎さんとの DM を始められませんでした。${r}`,
      )
    },
  },
  {
    name: 'チャンネルを作る',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/channels',
        pending(),
        async () => {
          await screen.findByRole('heading', { name: '開発チーム の設定' })
          await s.user.type(await screen.findByRole('textbox', { name: /^名前/ }), 'planning')
          await s.user.click(screen.getByRole('button', { name: '作る' }))
        },
        () => json(201, { conversation: { ...extraChannel(20, 'planning'), description: '', member_count: 1 } }),
        (r) => `#planning を作れませんでした。${r} 入力は、作る画面を開くと残っています。`,
      )
    },
  },
  {
    name: 'チャンネルの削除',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/conversations/8/delete',
        pending(),
        async () => {
          await screen.findByRole('heading', { name: '開発チーム の設定' })
          const row = await waitFor(() => innermostRow(/(^|[^A-Za-z0-9_-])random($|[^A-Za-z0-9_-])/, /パブリック|プライベート/))
          await s.user.click(within(row).getByRole('button', { name: '削除' }))
          await pressConfirmOk(s, /を削除しますか？/)
        },
        noContent,
        (r) => `#random を削除できませんでした。${r}`,
      )
    },
  },
  {
    name: '招待リンクを作る',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/invites',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: '新しいリンクを作る' }))
        },
        () => json(201, { invite: inviteRow }),
        (r) => `『開発チーム』の招待リンクを作れませんでした。${r}`,
      )
    },
  },
  {
    name: '招待リンクを無効にする',
    make: async () => {
      const s = open('/w/3/settings', {
        world: OWNER,
        handlers: { ...SETTINGS_HANDLERS(), 'GET /api/workspaces/3/invites': () => json(200, { invites: [inviteRow] }) },
      })
      return run(
        s,
        'POST /api/workspaces/3/invites/1/revoke',
        pending(),
        async () => {
          await s.user.click((await screen.findAllByRole('button', { name: '無効にする' }))[0] as HTMLElement)
          await pressConfirmOk(s, 'このリンクを無効にしますか？ 渡した相手は入れなくなります。')
        },
        noContent,
        (r) => `『開発チーム』の招待リンクを無効にできませんでした。${r}`,
      )
    },
  },
  {
    name: '退出させる',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/members/2/kick',
        pending(),
        async () => {
          await screen.findByText(/（\s*3 人\s*）/)
          await s.user.click(within(innermostRow('鈴木 次郎')).getAllByRole('button', { name: '退出させる' })[0] as HTMLElement)
          await pressConfirmOk(s, '鈴木 次郎さんを退出させますか？')
        },
        () => json(200, {}),
        (r) => `『開発チーム』から 鈴木 次郎さん を退出させられませんでした。${r}`,
      )
    },
  },
  {
    name: 'オーナーを譲る',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/owner',
        pending(),
        async () => {
          await screen.findByText(/（\s*3 人\s*）/)
          await s.user.click(within(innermostRow('鈴木 次郎')).getByRole('button', { name: 'オーナーを譲る' }))
          await pressConfirmOk(s, '鈴木 次郎さんにオーナーを譲りますか？ あなたはオーナーではなくなります')
        },
        () => json(200, {}),
        (r) => `『開発チーム』のオーナーを 鈴木 次郎さん に譲れませんでした。${r}`,
      )
    },
  },
  {
    name: 'ワークスペースをやめる',
    make: async () => {
      const s = open('/me')
      return run(
        s,
        'POST /api/workspaces/4/leave',
        pending(),
        async () => {
          await screen.findByRole('heading', { name: '自分の設定' })
          await waitFor(() => expect(screen.queryByText('読み込んでいます…')).toBeNull())
          await s.user.click(within(innermostRow('デザイン')).getByRole('button', { name: 'やめる' }))
          // 決める側の「やめる」と取り消す側の「キャンセル」（members.test.tsx と同じ並び）。
          await pressConfirmOk(s, 'デザイン をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。', 'キャンセル')
        },
        () => json(200, {}),
        (r) => `『デザイン』をやめられませんでした。${r}`,
      )
    },
  },
  {
    name: 'ワークスペースを作る',
    make: async () => {
      const s = open('/workspaces/new')
      return run(
        s,
        'POST /api/workspaces',
        pending(),
        async () => {
          await s.user.type(await screen.findByLabelText('ワークスペースの名前'), 'テスト工房')
          await s.user.click(screen.getByRole('button', { name: '作る' }))
        },
        () => json(201, { workspace: { id: 5, name: 'テスト工房' }, general_conversation_id: 50 }),
        (r) => `『テスト工房』を作れませんでした。${r}`,
      )
    },
  },
  {
    name: '招待から参加',
    make: async () => {
      const s = open(`/invite/${TOKEN}`, {
        handlers: { [`GET /api/invites/${TOKEN}`]: () => json(200, { workspace_name: '開発チーム', status: 'joinable' }) },
      })
      return run(
        s,
        `POST /api/invites/${TOKEN}/join`,
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: '参加する' }))
        },
        () => json(200, { workspace: { id: 3, name: '開発チーム' }, general_conversation_id: 7, already_member: false }),
        (r) => `『開発チーム』に参加できませんでした。${r}`,
      )
    },
  },
  {
    // 保存を待つ間のアプリの中の移動は、保存が終わるまで待つ（useBlocker）。部品が消えるのは、ログイン切れ・別の人のときだけ（操作の表）。
    // そこで「離れた」は、ログイン切れでログインの画面へ移ったこと。成功の返事は、ログインの画面を動かさない。
    name: 'プロフィールの保存',
    make: async () => {
      const profile = { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 }
      const s = open('/me', { handlers: { 'GET /api/me/profile': () => json(200, profile) } })
      return run(
        s,
        'POST /api/me/profile',
        pending(),
        async () => {
          const heading = await screen.findByRole('heading', { name: 'プロフィール' })
          const section = heading.closest('section') as HTMLElement
          const box = await within(section).findByRole('textbox', { name: '表示名' })
          await s.user.clear(box)
          await s.user.type(box, '山田 新太郎')
          await s.user.click(within(section).getByRole('button', { name: /^保存(する|しています…)$/ }))
        },
        () => json(200, { ...profile, display_name: '山田 新太郎', version: 2 }),
        (r) => `プロフィールを保存できませんでした。${r}`,
        async () => {
          s.mw.expireLogin()
          await returnToTab()
          await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
        },
      )
    },
  },
  {
    name: 'ログアウト',
    make: async () => {
      const s = open('/me')
      const r = run(
        s,
        'POST /api/logout',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
        },
        noContent,
        (reason) => `ログアウトできませんでした。${reason}`,
      )
      return r
    },
  },
  {
    name: 'ログイン',
    make: async () => {
      const s = open('/login', { world: { loggedIn: false } })
      return run(
        s,
        'POST /api/login',
        pending(),
        async () => {
          await fillLogin(s)
          await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
        },
        () => json(200, { user: taro }),
        (r) => `ログインできませんでした。${r}`,
        () => pushTo('/signup'),
      )
    },
  },
  {
    name: '登録',
    make: async () => {
      const s = open('/signup', { world: { loggedIn: false } })
      return run(
        s,
        'POST /api/signup',
        pending(),
        async () => {
          await s.user.type(await screen.findByLabelText('ユーザー ID'), 'hanako')
          await s.user.type(screen.getByLabelText('表示名'), '花子')
          await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
          await s.user.click(screen.getByRole('button', { name: '登録する' }))
        },
        () => json(201, { user: person(9, 'hanako', '花子') }),
        (r) => `登録できませんでした。${r}`,
        () => pushTo('/login'),
      )
    },
  },
]

// 操作を始め、返事を待たせたまま離れる。
async function startAndLeave(r: Run): Promise<void> {
  await r.start()
  await waitFor(() => expect(r.s.count(r.key)).toBe(1))
  await r.leave()
}

// 同じことを 2 回頼み、返事が前後して届いたとき（L-181）。1 は先に頼んだもの、2 はあとに頼んだもの。
const DONE = '先に押した分はできたので、今の様子を確かめてください。'
const ORDERS: [string, string, [1 | 2, 'ok' | 'ng'][], string | null][] = [
  ['O1', '2 が成功 → 1 が失敗', [[2, 'ok'], [1, 'ng']], null],
  ['O2', '1 が成功 → 2 が失敗', [[1, 'ok'], [2, 'ng']], REASON_B + DONE],
  ['O3', '1 が失敗 → 2 が成功', [[1, 'ng'], [2, 'ok']], null],
  ['O4', '2 が失敗 → 1 が成功', [[2, 'ng'], [1, 'ok']], REASON_B + DONE],
  ['O5', '1 が失敗 → 2 が失敗', [[1, 'ng'], [2, 'ng']], REASON_B],
  ['O6', '2 が失敗 → 1 が失敗', [[2, 'ng'], [1, 'ng']], REASON_B],
]
// 返事を待つ間は、もう一度は頼めないものと、その間のボタンの名前。
const ONCE: Record<string, string> = { 'チャンネルを作る': '作っています…', 'メッセージの編集': '保存しています…', 'ワークスペースを作る': '作っています…', '招待リンクを作る': '作っています…', 'プロフィールの保存': '保存しています…' }
// 成功すると、枠の持ち主が替わるもの。
const OUT = ['ログアウト', 'ログイン', '登録']
const settle = (p: Pending, r: Run, what: 'ok' | 'ng', reason: string) => act(async () => { p.resolve(what === 'ok' ? r.ok() : failWith(reason)) })

describe('返事を待つ間は、離れて戻っても、2 回目を頼めない（表の「起きない」）', () => {
  OPS.forEach((op, k) => {
    const busy = ONCE[op.name]
    if (busy === undefined) return
    it(`${op.name}：押しても送らない ${ORDERS.map(([col]) => `/P${k + 1}/${col}/`).join(' ')}`, async () => {
      const r = await op.make()
      const home = currentLocation()
      await r.start()
      await waitFor(() => expect(r.s.count(r.key)).toBe(1))
      if (op.name === 'プロフィールの保存') {
        // 保存の間は、押せず、この画面からも移れない。
        await r.s.user.click(await screen.findByRole('button', { name: busy }))
        await pushTo(E0)
        await settleFor(60)
        await waitFor(() => expect(currentLocation()).toBe(home))
      } else {
        await r.leave()
        await pushTo(home)
        await settleFor(60)
        await r.s.user.click(await screen.findByRole('button', { name: busy }))
        await settleFor(60)
      }
      expect(screen.getByRole('button', { name: busy })).toBeTruthy()
      expect(r.s.count(r.key)).toBe(1)
    }, 15000)
  })
})

describe('同じことを 2 回頼んだ', () => {
  OPS.forEach((op, k) => {
    if (ONCE[op.name] !== undefined) return
    for (const [col, label, order, reason] of ORDERS) {
      it(`${op.name}：${label} /P${k + 1}/${col}`, async () => {
        const r = await op.make()
        const home = currentLocation()
        await startAndLeave(r)
        const p2 = pending()
        r.s.on(r.key, p2.handler)
        await pushTo(home)
        await settleFor(60)
        await r.start()
        await waitFor(() => expect(r.s.count(r.key)).toBe(2))
        await r.leave()
        for (const [who, what] of order) {
          await settle(who === 1 ? r.p : p2, r, what, who === 1 ? REASON_A : REASON_B)
          await settleFor(40)
        }
        if (reason === null || (OUT.includes(op.name) && reason.endsWith(DONE))) await expectNoFrame()
        else await expectTexts([r.text(reason)])
      }, 15000)
    }
  })
})

describe('そのほかの場面', () => {
  const opOf = (name: string) => OPS.find((o) => o.name === name) as Op
  // 1 の断りがログイン切れ：待ちの印は先に外れ、知らせは、ログインの確かめ直しを待ってから出る。その間に、もう一度頼めて、できた。
  // again は、戻った画面でもう一度頼む手順。after は、できたあとにすること。
  const AGAIN: [string, string, (r: Run) => Promise<void>, ((r: Run) => Promise<void>)?, (() => Response)?][] = [
    ['K8a', 'メッセージの編集',
      async (r) => { await r.s.user.click(await screen.findByRole('button', { name: '保存' })) },
      // 保存できたあと、同じメッセージの編集をまた開く（編集の文があると、枠は「まだ当てはまる」と見る）。
      async (r) => {
        const row = await rowWith('直した文')
        await r.s.user.hover(row)
        await r.s.user.click(await within(row).findByRole('button', { name: '編集' }))
        await within(row).findByRole('textbox')
      }],
    ['K8b', 'チャンネルを作る', async (r) => { await r.s.user.click(await screen.findByRole('button', { name: '作る' })) }],
    ['K8c', '招待リンクを作る', async (r) => { await r.s.user.click(await screen.findByRole('button', { name: '新しいリンクを作る' })) }],
    ['K8d', 'ワークスペースを作る', async (r) => { await r.s.user.click(await screen.findByRole('button', { name: '作る' })) },
      // 1 回目で作れていたので、「前に作ったものです」が出る。それを閉じる。
      async (r) => { await r.s.user.click((await waitFor(() => { const b = closeButtons(); if (b.length === 0) throw new Error('まだ'); return b }))[0] as HTMLElement) },
      () => json(200, { workspace: { id: 5, name: 'テスト工房' }, general_conversation_id: 50, replayed: true })],
  ]
  for (const [id, name, again, after, ok] of AGAIN)
    it(`${name}：1 の断りがログイン切れで、確かめ直しの間に 2 ができた：出ない /${id}`, async () => {
      const r = await opOf(name).make()
      const home = currentLocation()
      await startAndLeave(r)
      const me = pending()
      r.s.on('GET /api/me', me.handler)
      await act(async () => { r.p.resolve(failWith('', 401, 'unauthenticated')) })
      await waitFor(() => expect(r.s.count('GET /api/me')).toBeGreaterThan(0))
      await expectNoFrame()
      const p2 = pending()
      r.s.on(r.key, p2.handler)
      await pushTo(home)
      await again(r)
      await waitFor(() => expect(r.s.count(r.key)).toBe(2))
      await act(async () => { p2.resolve((ok ?? r.ok)()) })
      await settleFor(60)
      await after?.(r)
      // 確かめ直しは届かず、ログインの状態は変わらない。
      await act(async () => { me.resolve(json(500, { code: 'internal', message: '' })) })
      await expectNoFrame()
    }, 15000)
  // 同じ鍵の失敗と、ほかの知らせが並んでいる時に「前に作ったものです」が返った：その場で差しかわる（いちばん下に足し直さない）。
  it('ワークスペースを作る：失敗の下にほかの知らせがある時、「前に作ったもの」は同じ場所で差しかわる /K10a', async () => {
    const r = await opOf('ワークスペースを作る').make()
    const home = currentLocation()
    await startAndLeave(r)
    await settle(r.p, r, 'ng', REASON_A)
    // 別の名前（別の鍵）の失敗を、下に足す。
    const send = async (name: string) => {
      await pushTo(home)
      const field = await screen.findByLabelText('ワークスペースの名前')
      await r.s.user.clear(field)
      await r.s.user.type(field, name)
      const before = r.s.count(r.key)
      await r.s.user.click(screen.getByRole('button', { name: '作る' }))
      await waitFor(() => expect(r.s.count(r.key)).toBe(before + 1))
      await r.leave()
    }
    const other = pending()
    r.s.on(r.key, other.handler)
    await send('べつの工房')
    await settle(other, r, 'ng', REASON_B)
    const below = `『べつの工房』を作れませんでした。${REASON_B}`
    await expectTexts([r.text(REASON_A), below])
    const again = pending()
    r.s.on(r.key, again.handler)
    await send('テスト工房')
    await act(async () => { again.resolve(json(200, { workspace: { id: 5, name: 'テスト工房' }, general_conversation_id: 50, replayed: true })) })
    await waitFor(() => expect(noticeTexts()[0]).toContain('『テスト工房』は、前に作ったものです。'))
    expect(noticeTexts().slice(1)).toEqual([below])
  }, 20000)
  it('招待リンクを作る：同じ形 /K10b', async () => {
    const r = await opOf('招待リンクを作る').make()
    const home = currentLocation()
    await startAndLeave(r)
    await settle(r.p, r, 'ng', REASON_A)
    // 別の操作（チャンネルから抜ける）の失敗を、下に足す。
    const other = pending()
    r.s.on(LEAVE_8, other.handler)
    await pushTo('/w/3/c/8')
    await r.s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await waitFor(() => expect(r.s.count(LEAVE_8)).toBe(1))
    await r.leave()
    await settle(other, r, 'ng', REASON_B)
    await expectTexts([r.text(REASON_A), leaveText(8, REASON_B)])
    const again = pending()
    r.s.on(r.key, again.handler)
    await pushTo(home)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await r.leave()
    await act(async () => { again.resolve(json(200, { invite: inviteRow, replayed: true })) })
    await expectTexts(['『開発チーム』の招待リンクは、前に作ったものです。新しくは作っていません。', leaveText(8, REASON_B)])
  }, 20000)
  it('抜けられたあと、もう一度頼んだ本当の失敗は、出る /B1', async () => {
    const r = await opOf('チャンネルから抜ける').make()
    await startAndLeave(r)
    await settle(r.p, r, 'ok', '')
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo('/w/3/c/8')
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await r.leave()
    await settle(p2, r, 'ng', REASON_B)
    await expectTexts([r.text(REASON_B)])
  }, 15000)
  // 入る・抜けるを交互に。サーバーではすぐに反映され、最初の「抜ける」の返事だけが遅い。
  async function reversal(): Promise<{ r: Run; p2: Pending }> {
    const r = await opOf('チャンネルから抜ける').make()
    await startAndLeave(r)
    const ch = r.s.mw.w.channels.find((c) => c.id === 8) as { joined: boolean }
    ch.joined = false
    r.s.on('POST /api/workspaces/3/conversations/8/join', () => { ch.joined = true; return noContent() })
    await returnToTab()
    await pushTo('/w/3/c/8')
    await r.s.user.click(await screen.findByRole('button', { name: '参加する' }))
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await r.leave()
    return { r, p2 }
  }
  it('抜ける → 入る → 抜ける：最初の「抜ける」の成功が遅れて届いても、最後の失敗は出る /B2', async () => {
    const { r, p2 } = await reversal()
    await settle(r.p, r, 'ok', '')
    await settle(p2, r, 'ng', REASON_B)
    await expectTexts([r.text(REASON_B) + DONE])
  }, 15000)
  it('抜ける → 入る → 抜ける：最後の「抜ける」が成功したら、最初の失敗は出ない /B3', async () => {
    const { r, p2 } = await reversal()
    await settle(p2, r, 'ok', '')
    await settle(r.p, r, 'ng', REASON_A)
    await expectNoFrame()
  }, 15000)
  // 外す → 付ける。
  async function removeThenAdd(): Promise<{ remove: Run; p2: Pending; addOk: () => Response }> {
    const remove = await opOf('リアクション（外す）').make()
    await startAndLeave(remove)
    const msg = (remove.s.mw.w.msgs[8] ?? []).find((m) => m.id === 5) as unknown as { reactions: unknown[] }
    msg.reactions = [{ emoji: '👍', count: 1, mine: false, users: [{ id: 2, display_name: '鈴木 次郎' }] }]
    const p2 = pending()
    const key = remove.key.replace('/remove', '/add')
    remove.s.on(key, p2.handler)
    await pushTo('/w/3/c/8')
    const row = await rowWith('リアクション付き')
    await remove.s.user.click(within(within(row).getByLabelText('リアクション')).getByRole('button', { name: '👍 1 人' }))
    await waitFor(() => expect(remove.s.count(key)).toBe(1))
    await remove.leave()
    return { remove, p2, addOk: () => json(200, { message: fullMsg({ id: 5, seq: 5, body: 'リアクション付き', reactions: [] }), changed: true }) }
  }
  it('外す → 付ける：「外す」の成功が遅れて届いても、「付ける」の失敗は出る /B4', async () => {
    const { remove, p2 } = await removeThenAdd()
    await settle(remove.p, remove, 'ok', '')
    await settle(p2, remove, 'ng', REASON_B)
    await expectTexts([`#random のリアクションを付けられませんでした。${REASON_B}`])
  }, 15000)
  it('外す → 付ける：「付ける」の失敗が出ているところへ「外す」の成功が届いても、消さない /B5', async () => {
    const { remove, p2 } = await removeThenAdd()
    await settle(p2, remove, 'ng', REASON_B)
    await settle(remove.p, remove, 'ok', '')
    await expectTexts([`#random のリアクションを付けられませんでした。${REASON_B}`])
  }, 15000)
  it('外す → 付ける：「付ける」が成功したら、「外す」の失敗は出ない /B6', async () => {
    const { remove, p2, addOk } = await removeThenAdd()
    await act(async () => { p2.resolve(addOk()) })
    await settle(remove.p, remove, 'ng', REASON_A)
    await expectNoFrame()
  }, 15000)
  it('DM を始める：2 回目が成功して DM が開き、そこにいる間に、1 回目の失敗が届いても、出ない /B7', async () => {
    const r = await opOf('DM を始める').make()
    await startAndLeave(r)
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo('/w/3/c/7')
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await settle(p2, r, 'ok', '')
    await settleFor(60)
    await settle(r.p, r, 'ng', REASON_A)
    await expectNoFrame()
  }, 15000)
})
