/* oxlint-disable react/only-export-components */
// 「離れたあとの知らせ」の組み合わせのテスト（awayOrder.matrix・inlineFailure.matrix）が使う、21 の操作を起こす手順と、枠の見方。
import { chooseLeave } from './channelMenu.ts'
import { act, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { currentLocation, json, pending, returnToTab, taro, type Handler } from './helpers.tsx'
import { begin, jiro, mk, openDmDialog, pushTo, settleFor, type Entry, type MobileOptions, type MobileWorld, type Scene } from './mobileWorld.tsx'
import type { ApiMsg } from './unreadWorld.tsx'

// ---- 場所・文・定数 ----

export const E0 = '/w/3/c/7'
export const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
export const REASON_A = 'いまは操作できません。'
export const REASON_B = 'もう少し待ってください。'
export const FRAME_NAME = '離れたあとの知らせ'

export const CHANNEL_NAME: Record<number, string> = { 8: 'random', 9: 'dev', 11: 'ideas', 12: 'plans', 10: 'lounge', 13: 'secret' }
export const leaveText = (conv: number, reason: string) => `#${CHANNEL_NAME[conv]} から抜けられませんでした。${reason}`

export const failWith = (reason: string, status = 403, code = 'not_allowed'): Response => json(status, { code, message: reason })
export const noContent = (): Response => new Response(null, { status: 204 })

// ---- 偽物のサーバーの上に、呼び出しごとの返事を差しこむ層 ----

export type Pending = ReturnType<typeof pending>

export type S = Scene & {
  // 「METHOD URL」（またはクエリを除いた URL）ごとに、返事を決める（あとからも差しかえられる）。
  on: (key: string, handler: Handler) => void
  calls: string[]
  count: (key: string | RegExp) => number
}

export type OpenOpts = {
  narrow?: boolean
  world?: MobileOptions
  handlers?: Record<string, Handler>
  prepare?: (mw: MobileWorld) => void
  index?: number
}

export const person = (id: number, login: string, name: string) => ({ id, login_id: login, display_name: name })
export const extraChannel = (id: number, name: string, isPrivate = false) => ({
  id,
  kind: 'channel' as const,
  name,
  is_private: isPrivate,
  is_general: false,
  joined: true,
  member_count: 3,
})

// 画面を出す（既定は PC の幅）。チャンネル 11・12・13（プライベート）と、会話 20（DM）の自分のメッセージ、会話 8 の自分のリアクション付きメッセージを足す。
export function open(path: Entry | Entry[], o: OpenOpts = {}): S {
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

export const frameOf = () => screen.queryByRole('region', { name: FRAME_NAME })

// 枠の中の文（role=alert）。「閉じる」の字は除く。上から順。
export function noticeTexts(): string[] {
  const f = frameOf()
  if (f === null) {
    return []
  }
  return within(f)
    .queryAllByRole('alert')
    .map((a) => (a.textContent ?? '').replace('閉じる', '').trim())
}

// 「閉じる」は、ほかの部品にもあるので、必ず枠の中に絞って探す。
export const closeButtons = () => {
  const f = frameOf()
  return f === null ? [] : within(f).queryAllByRole('button', { name: '閉じる' })
}

export async function expectTexts(expected: string[]): Promise<void> {
  // 失敗したとき、出ている文が読めるように、改行でつないだ文字で比べる。
  await waitFor(() => expect(noticeTexts().join('\n')).toBe(expected.join('\n')))
  expect(closeButtons()).toHaveLength(expected.length)
}

export async function expectNoFrame(): Promise<void> {
  await settleFor(40)
  expect(frameOf()).toBeNull()
}

export type Run = {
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
// 枠の文から、画面の中に出る文を作る（画面の中では、前の「どこの」を付けない。docs/matrix-failure-list.md の Z8）。
export const inPlaceText = (frameText: string) =>
  frameText.replace(/^(?:#\S+ に (?=佐藤)|#\S+ の (?=\S+ を)|#\S+ の(?=メッセージ)|『[^』]+』(?:から |の)(?=鈴木|招待リンク|オーナー))/, '')
// 失敗を、窓の下の置き場に出す操作（窓が開いている間だけ。L-203 の K25）。ほかは、いつも上の枠だけ（K24・Q-1036）。
export const IN_DIALOG = ['メッセージの削除', 'チャンネルに招待', 'DM を始める']
// 画面の中の赤い文を、今までどおり自分の文で出す操作（失敗の置き場は、枠だけが使う。同じ表の決 13）。
export const OWN_TEXT = ['メッセージの編集', 'プロフィールの保存']
export const LEAVE_8 = 'POST /api/workspaces/3/conversations/8/leave'
export async function fillLogin(s: S, id = 'taro'): Promise<void> {
  await s.user.type(await screen.findByLabelText('ユーザー ID'), id)
  await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
}
export type Op = {
  name: string
  make: () => Promise<Run>
}

export const fullMsg = (over: Record<string, unknown> = {}) => ({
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

export async function rowWith(text: string): Promise<HTMLElement> {
  return waitFor(() => {
    const hit = screen.getAllByRole('listitem').find((li) => (li.textContent ?? '').includes(text) && li.querySelector('time') !== null)
    if (hit === undefined) {
      throw new Error(`「${text}」の行がない`)
    }
    return hit
  })
}

// 操作の部品を組み立てる手伝い。
export function run(s: S, key: string, p: Pending, start: () => Promise<void>, ok: () => Response, text: (r: string) => string, leave?: () => Promise<void>): Run {
  s.on(key, p.handler)
  return { s, key, p, start, leave: leave ?? (() => pushTo(E0)), ok, text }
}

// 設定の画面（S-07）の手伝い。
export const OWNER = { owner: true } satisfies MobileOptions
export const memberList = [
  { id: 1, login_id: 'taro', display_name: '山田 太郎', is_owner: true },
  { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false },
  { id: 5, login_id: 'saburo', display_name: '佐藤 三郎', is_owner: false },
]
export const inviteRow = { id: 1, token: TOKEN, expires_at: '2027-01-01T00:00:00.000Z', remaining_seconds: 604800 }

export function innermostRow(name: string | RegExp, extra?: RegExp): HTMLElement {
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
export async function pressConfirmOk(s: S, text: string | RegExp, cancelLabel = 'やめる'): Promise<void> {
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

export const SETTINGS_HANDLERS = (): Record<string, Handler> => ({
  'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
  'GET /api/workspaces/3/members': () => json(200, { members: memberList }),
})

export const OPS: Op[] = [
  {
    name: 'チャンネルから抜ける',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        LEAVE_8,
        pending(),
        async () => {
          await chooseLeave(s.user)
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
        (r) => `#random の 😀 を付けられませんでした。${r}`,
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
        (r) => `#random の 👍 を外せませんでした。${r}`,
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
          // やり直す時は、前の失敗の文にも名前が入っている（L-191 の T5）ので、行のほうを待つ。
          await within(dialog).findByText('佐藤 三郎')
          await s.user.click(within(dialog).getByRole('button', { name: '招待する' }))
        },
        noContent,
        (r) => `#secret に 佐藤 三郎（@saburo）さん を招待できませんでした。${r}`,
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
        (r) => `佐藤 三郎（@saburo）さんとの DM を始められませんでした。${r}`,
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
        (r) => `『開発チーム』に #planning を作れませんでした。${r} 入力は、作る画面を開くと残っています。`,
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
        (r) => `『開発チーム』の #random を削除できませんでした。${r}`,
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
        (r) => `『開発チーム』の招待リンク（…bCdE）を無効にできませんでした。${r}`,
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
        (r) => `『開発チーム』から 鈴木 次郎（@jiro）さん を退出させられませんでした。${r}`,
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
        (r) => `『開発チーム』のオーナーを 鈴木 次郎（@jiro）さん に譲れませんでした。${r}`,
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
export async function startAndLeave(r: Run): Promise<void> {
  await r.start()
  await waitFor(() => expect(r.s.count(r.key)).toBe(1))
  await r.leave()
}

// 同じことを 2 回頼み、返事が前後して届いたとき（L-181）。1 は先に頼んだもの、2 はあとに頼んだもの。
export const DONE = '先に押した分はできたので、今の様子を確かめてください。'
export const ORDERS: [string, string, [1 | 2, 'ok' | 'ng'][], string | null][] = [
  ['O1', '2 が成功 → 1 が失敗', [[2, 'ok'], [1, 'ng']], null],
  ['O2', '1 が成功 → 2 が失敗', [[1, 'ok'], [2, 'ng']], REASON_B + DONE],
  ['O3', '1 が失敗 → 2 が成功', [[1, 'ng'], [2, 'ok']], null],
  ['O4', '2 が失敗 → 1 が成功', [[2, 'ng'], [1, 'ok']], REASON_B + DONE],
  ['O5', '1 が失敗 → 2 が失敗', [[1, 'ng'], [2, 'ng']], REASON_B],
  ['O6', '2 が失敗 → 1 が失敗', [[2, 'ng'], [1, 'ng']], REASON_B],
]
// 返事を待つ間は、もう一度は頼めないものと、その間のボタンの名前。
export const ONCE: Record<string, string> = { 'チャンネルを作る': '作っています…', 'メッセージの編集': '保存しています…', 'ワークスペースを作る': '作っています…', '招待リンクを作る': '作っています…', 'プロフィールの保存': '保存しています…', 'チャンネルから抜ける': '抜けています…' }
// 成功すると、枠の持ち主が替わるもの。
export const OUT = ['ログアウト', 'ログイン', '登録']
export const settle = (p: Pending, r: Run, what: 'ok' | 'ng', reason: string) => act(async () => { p.resolve(what === 'ok' ? r.ok() : failWith(reason)) })
