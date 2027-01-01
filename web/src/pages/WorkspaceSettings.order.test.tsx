import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { createMemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult } from '../api/client.ts'
import { AppRouter } from '../AppRouter.tsx'
import { AuthContext, type AuthContextValue } from '../auth/context.ts'
import { AwayNoticeFrame } from '../awayNotice/AwayNoticeProvider.tsx'
import { AwayNoticeContext } from '../awayNotice/context.ts'
import { NoticeStore } from '../awayNotice/store.ts'
import { StartDmDialog } from '../dms/StartDmDialog.tsx'
import { RealtimeContext, type RealtimeListener } from '../realtime/context.ts'
import { realArmTime } from '../test/armTime.ts'
import { seeded } from '../test/seeded.ts'
import { WorkspacesProvider } from '../workspaces/WorkspacesProvider.tsx'
import { MePage } from './MePage.tsx'
import { WorkspaceSettingsPage } from './WorkspaceSettingsPage.tsx'

// 押すと消える・増える行の一覧（L-203 の段 14。K27・I4・I5・I15・Q-1038・1050・1075・1080・1081。表⑬・⑬の 2）。
// 画面・枠は本物。サーバーは手で返事を出す偽物で、「サーバーで済んだ時」と「返事が届いた時」を分ける。
// 名前は [行の状態×出来事]。行の並びだけの確かめは lib/keptRows.test.ts、失敗の文の出る所は framePlace.matrix.test.tsx。
//
// 起こりえないマス（表⑬の×）：押せない形で残る×成功・失敗・相手がいない（済んでいて、返事を待っていない）。
// ほかの人の操作で消えた行（押していない）×押す・返事（行がない・頼んでいない）。新しく足した行×相手がいない（リンクに相手はいない）。
// 読み込めない×残した行（1 回読めた後の失敗は、前の一覧を出し続ける。下の「読み直しの失敗」で確かめる）。

type Answer = ApiResult<unknown>
type Op = { id: number; answer: Answer | null; resolve: (a: Answer) => void }
type Read = { signal: AbortSignal | undefined; snap: number[] | null; resolve: (r: Answer) => void }
const api = vi.hoisted(() => ({ read: {} as Record<string, unknown>, op: {} as Record<string, unknown> }))
const call = (group: 'read' | 'op', name: string) => (...args: unknown[]) => (api[group][name] as (...a: unknown[]) => unknown)(...args)
vi.mock('../api/invites.ts', async (original) => ({
  ...(await original<object>()),
  fetchInvites: (_w: number, s?: AbortSignal) => call('read', 'invites')(s),
  revokeInvite: (_w: number, id: number) => call('op', 'invites')(id),
  createInvite: (_w: number, key: string) => call('op', 'create')(key),
}))
vi.mock('../api/members.ts', async (original) => ({
  ...(await original<object>()),
  fetchMembers: (_w: number, s?: AbortSignal) => call('read', 'members')(s),
  kickMember: (_w: number, id: number) => call('op', 'members')(id),
  transferOwner: (_w: number, id: number) => call('op', 'transfer')(id),
  leaveWorkspace: (id: number) => call('op', 'workspaces')(id),
}))
vi.mock('../api/channels.ts', async (original) => ({ ...(await original<object>()), deleteChannel: (_w: number, id: number) => call('op', 'channels')(id) }))
vi.mock('../api/workspaces.ts', async (original) => ({
  ...(await original<object>()),
  fetchWorkspace: (_w: number, s?: AbortSignal) => call('read', 'channels')(s),
  fetchWorkspaces: (s?: AbortSignal) => call('read', 'workspaces')(s),
}))
vi.mock('../api/dms.ts', async (original) => ({
  ...(await original<object>()),
  fetchPeople: (_w: number, s?: AbortSignal) => call('read', 'people')(s),
  startDm: (_w: number, id: number) => call('op', 'people')(id),
}))
vi.mock('./ProfileSection.tsx', () => ({ ProfileSection: () => null }))
vi.mock('../notify/NotifySettings.tsx', () => ({ NotifySettings: () => null }))

const USER = { id: 1, loginId: 'taro', displayName: '太郎' }
const IDS = [6, 5, 4, 3, 2]
const ok = (data: unknown = undefined): Answer => ({ ok: true, data })
const ng = (code: string, status = 409): Answer => ({ ok: false, error: { kind: 'http', status, code, message: 'できません。' } }) as Answer
const LOST = { ok: false, error: { kind: 'network' } } as Answer
const AUTH = { state: { status: 'authenticated', user: USER }, recheck: () => Promise.resolve('same') } as unknown as AuthContextValue
const invite = (id: number) => ({ id, token: String(id).padStart(43, 'x'), remainingSeconds: 600_000 })
const person = (id: number) => ({ id, loginId: `u${id}`, displayName: `人${id}` })
const channel = (id: number) => ({ id, kind: 'channel' as const, name: `c${id}`, isPrivate: false, isGeneral: false, description: '', joined: true, memberCount: 2 })

// 一覧ごとの違い。act＝確かめの実行ボタン（なければ、押すとそのまま送る）、done＝押せない形の文、many＝返事を待つ間に別の行を押せるか。
type List = {
  name: string
  key: string
  attr: string
  open: string
  act: string | null
  done: string
  many: boolean
  empty: string | null
  data: (ids: number[]) => unknown
  page: () => ReactNode
}
const settings = () => <Routes><Route path="/w/:workspaceId/settings" element={<WorkspaceSettingsPage user={USER as never} />} /></Routes>
const LISTS: List[] = [
  { name: '招待リンク', key: 'invites', attr: 'data-invite-id', open: '無効にする', act: '無効にする', done: '無効にしました', many: true, empty: '使えるリンクはありません。', data: (ids) => ids.map(invite), page: settings },
  {
    name: 'メンバー', key: 'members', attr: 'data-member-id', open: '退出させる', act: '退出させる', done: '退出させました', many: false, empty: '譲れる人はいません。',
    data: (ids) => [{ ...USER, isOwner: true }, ...ids.map((id) => ({ ...person(id), isOwner: false }))],
    page: settings,
  },
  {
    name: 'チャンネル', key: 'channels', attr: 'data-channel-id', open: '削除', act: '削除する', done: '削除しました', many: true, empty: null,
    data: (ids) => ({ workspace: { id: 3, name: '甲' }, conversations: ids.map(channel), dms: [], isOwner: true, channelCount: ids.length, channelLimit: 100 }),
    page: settings,
  },
  {
    name: 'ワークスペース', key: 'workspaces', attr: 'data-workspace-id', open: 'やめる', act: 'やめる', done: 'やめました', many: false, empty: '入っているワークスペースはありません。',
    data: (ids) => ids.map((id) => ({ id, name: `w${id}`, isOwner: false })),
    page: () => <MePage user={USER as never} />,
  },
  {
    name: 'DM の相手', key: 'people', attr: '', open: '', act: null, done: 'DM できません', many: false, empty: 'DM を送れる人はいません。',
    data: (ids) => ids.map(person),
    page: () => <StartDmDialog workspaceId={3} selfId={1} onClose={() => {}} onMoved={() => {}} onStarted={() => {}} onWorkspaceStale={() => {}} opener={() => null} />,
  },
]
// 自分の操作が成功したのではない時の、押せない形の文（Q-1095）。
const NOT_MINE: Record<string, string> = { 招待リンク: '無効です', メンバー: 'もういません', チャンネル: '削除済み', ワークスペース: '入っていません', 'DM の相手': 'DM できません' }
const LOCKED_TEXTS = [...LISTS.map((l) => l.done), ...Object.values(NOT_MINE), '期限切れ', '外されました']
const byName = (name: string) => LISTS.find((l) => l.name === name) as List
const CONFIRMED = LISTS.filter((l) => l.act !== null)
const DM = byName('DM の相手')
const INVITES = byName('招待リンク')
const MEMBERS = byName('メンバー')

// 確かめは、本物と同じく、開いて 0.5 秒は受けない。
realArmTime()
beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

async function start(list: List, first: number[] = IDS) {
  cleanup()
  // サーバーの今。
  let server = [...first]
  const ops: Op[] = []
  const reads: Read[] = []
  const sent: number[] = []
  const created: ((a: Answer) => void)[] = []
  const manual = (signal?: AbortSignal) => new Promise((resolve) => void reads.push({ signal, snap: null, resolve: resolve as Read['resolve'] }))
  const send = (id: number) => new Promise((resolve) => { sent.push(id); ops.push({ id, answer: null, resolve: resolve as Op['resolve'] }) })
  // この一覧だけ手で返事をし、同じ画面のほかの一覧は、すぐ空に近い返事をする。
  for (const l of LISTS) {
    api.read[l.key] = l.key === list.key ? manual : () => Promise.resolve(ok(l.data([])))
    api.op[l.key] = send
  }
  api.op.transfer = send
  api.op.create = () => new Promise((resolve) => void created.push(resolve as (a: Answer) => void))
  const store = new NoticeStore()
  const listeners = new Set<RealtimeListener>()
  const realtime = { status: 'connected' as never, subscribe: (l: RealtimeListener) => { listeners.add(l); return () => void listeners.delete(l) } }
  const tree = (
    <AuthContext.Provider value={AUTH}>
      <RealtimeContext.Provider value={realtime}>
        <AwayNoticeContext.Provider value={store}>
          <AwayNoticeFrame />
          <WorkspacesProvider>{list.page()}</WorkspacesProvider>
        </AwayNoticeContext.Provider>
      </RealtimeContext.Provider>
    </AuthContext.Provider>
  )
  render(<AppRouter router={createMemoryRouter([{ path: '*', element: tree }], { initialEntries: ['/w/3/settings'] })} />)
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  await pass(0)
  const rowsNow = () => Array.from(document.querySelectorAll<HTMLElement>(list.attr === '' ? '.person-list > li' : `li[${list.attr}]`))
    // オーナー（自分）の行は、操作がないので数えない。
    .filter((li) => li.getAttribute('data-member-id') !== '1')
  const idOf = (li: HTMLElement) => Number(list.attr === '' ? /@u(\d+)/.exec(li.textContent ?? '')?.[1] : li.getAttribute(list.attr))
  const row = (id: number) => rowsNow().find((li) => idOf(li) === id) as HTMLElement
  const text = (b: HTMLElement) => b.querySelector('.steady > :not(.steady-other)')?.textContent ?? b.textContent ?? ''
  const buttons = (id: number) => Array.from(row(id).querySelectorAll<HTMLButtonElement>('button'))
  const mine = (id: number) => buttons(id).find((b) => list.act === null || [list.open, ...LOCKED_TEXTS].includes(text(b))) as HTMLButtonElement
  const panel = (id: number) => row(id)?.querySelector<HTMLElement>('.invite-confirm') ?? null
  const click = (b: HTMLElement) => act(async () => { b.focus(); fireEvent.click(b) })
  const s = {
    store, ops, reads, sent, created, pass, row, buttons, mine, panel, click,
    get server() { return server },
    set server(ids: number[]) { server = ids },
    order: () => rowsNow().map(idOf),
    // 行の形：確かめ・返事待ち・押せない形・押せる。
    shape: (id: number) => {
      const p = panel(id)
      if (p !== null) return p.querySelector('button')?.getAttribute('aria-disabled') === 'true' ? '返事待ち' : '確かめ'
      if (list.act === null && text(mine(id)) === '開いています…') return '返事待ち'
      const said = LOCKED_TEXTS.some((t) => text(mine(id)).includes(t))
      return said && buttons(id).every((b) => b.getAttribute('aria-disabled') === 'true') ? '押せない' : said ? '食いちがい' : '押せる'
    },
    // 行のボタンの文。
    said: (id: number) => text(mine(id)),
    live: () => reads.filter((r) => r.signal?.aborted !== true),
    // 確かめを開く。
    ask: async (id: number) => { await click(mine(id)); await pass(600) },
    // 実行（DM は行を押す）。
    run: async (id: number) => {
      if (list.act !== null) { if (panel(id) === null) await s.ask(id); await click(panel(id)?.querySelector('button') as HTMLElement) }
      else await click(mine(id))
    },
    // サーバーで済む（返事はまだ）。DM の成功は窓が閉じるので、ここでは使わない。
    settle: (op: Op, how: 'real' | 'lost' | 'refused' | 'gone' | 'kicked') => {
      if (op.answer !== null) return
      if (how === 'refused') op.answer = ng('rate_limited', 429)
      else if (how === 'gone') op.answer = ng('target_not_member')
      else if (how === 'kicked') { server = server.filter((id) => id !== op.id); op.answer = ng('kicked', 404) }
      else { server = server.filter((id) => id !== op.id); op.answer = how === 'real' ? ok() : LOST }
    },
    reply: async (op: Op) => {
      ops.splice(ops.indexOf(op), 1)
      await act(async () => { op.resolve(op.answer as Answer); await vi.advanceTimersByTimeAsync(0) })
    },
    answer: async (r: Read, fail = false) => {
      reads.splice(reads.indexOf(r), 1)
      await act(async () => { r.resolve(fail ? LOST : ok(list.data(r.snap ?? server))); await vi.advanceTimersByTimeAsync(0) })
    },
    notify: () => act(async () => { listeners.forEach((l) => l({ type: 'resync' } as never)) }),
    frame: () => Array.from(document.querySelectorAll('.away-notice [role="alert"]')).map((a) => a.textContent ?? ''),
    done: async (id: number, how: 'real' | 'lost' | 'refused' | 'gone' | 'kicked' = 'real') => {
      await s.run(id)
      const op = ops[ops.length - 1] as Op
      s.settle(op, how)
      await s.reply(op)
    },
    reread: async () => { await s.notify(); await pass(400); for (const r of s.live()) await s.answer(r) },
    flush: async () => { for (const r of s.live()) await s.answer(r) },
  }
  return s
}
type World = Awaited<ReturnType<typeof start>>
async function ready(list: List, first?: number[]): Promise<World> {
  const s = await start(list, first)
  await s.flush()
  return s
}
// 押せない形にする：確かめのある一覧は成功、DM は相手がいない。
const lock = (s: World, list: List, id: number) => {
  if (list.act === null) s.server = s.server.filter((x) => x !== id)
  return s.done(id, list.act === null ? 'gone' : 'real')
}
const statusTexts = () => Array.from(document.querySelectorAll('[role="status"]')).map((e) => e.textContent ?? '')

describe.each(LISTS.map((l) => [l.name, l] as const))('⑬ %s', (_name, list) => {
  const first = list.act !== null ? '確かめ' : '押せる'
  it('[押せる×押す] 確かめが開く。DM はそのまま送る', async () => {
    const s = await ready(list)
    expect(s.order()).toEqual(IDS)
    await s.click(s.mine(4))
    expect(s.sent).toEqual(list.act === null ? [4] : [])
    expect(s.shape(4)).toBe(list.act === null ? '返事待ち' : '返事待ち') // 確かめも、開いて 0.5 秒は押せない形。
    await s.pass(600)
    expect(s.shape(4)).toBe(list.act === null ? '返事待ち' : '確かめ')
  })
  it('[押せる×読み直し・ほかの人] 順は保つ。押していない行は、消えたら外れる（L-209）', async () => {
    const s = await ready(list)
    s.server = [2, 3, 5, 6]
    await s.reread()
    expect(s.order()).toEqual([6, 5, 3, 2])
  })
  it('[返事待ち×押す・もう一度] 2 回送らない', async () => {
    const s = await ready(list)
    await s.run(4)
    await s.click(list.act === null ? s.mine(4) : (s.panel(4)?.querySelector('button') as HTMLElement))
    expect(s.sent).toEqual([4])
    expect(s.shape(4)).toBe('返事待ち')
  })
  it('[返事待ち×別の行] 招待リンク・チャンネルは続けて送れる。ほかは待つ間押せない', async () => {
    const s = await ready(list)
    await s.run(4)
    if (list.many) {
      await s.run(3)
      expect(s.sent).toEqual([4, 3])
      return
    }
    await s.click(s.mine(3))
    await s.pass(600)
    expect(s.sent).toEqual([4])
    expect(s.panel(3)).toBeNull()
    expect(s.mine(3)).toHaveAttribute('aria-disabled', 'true')
  })
  it('[返事待ち×読み直し・ほかの人] 返事より先に一覧から消えても、行は同じ場所のまま（Q-1075）', async () => {
    const s = await ready(list)
    await s.run(4)
    s.server = s.server.filter((id) => id !== 4)
    await s.reread()
    expect(s.order()).toEqual(IDS)
    expect(s.shape(4)).toBe('返事待ち')
  })
  it('[返事待ち×結果・押せない形で残る×押す・読み直し] 同じ場所で押せない形になり、フォーカスは同じ行のボタン（Q-1080）', async () => {
    const s = await ready(list)
    await lock(s, list, 4)
    expect(s.shape(4)).toBe('押せない')
    expect(s.order()).toEqual(IDS)
    expect(document.activeElement).toBe(s.mine(4))
    for (const b of s.buttons(4)) await s.click(b)
    expect(s.sent).toEqual([4])
    expect(s.panel(4)).toBeNull()
    await s.flush()
    await s.reread()
    expect(s.order()).toEqual(IDS)
    expect(s.shape(4)).toBe('押せない')
    expect(document.activeElement).not.toBe(document.body)
  })
  it('[押せない形で残る×別の行] ほかの行は押せて、順は同じ', async () => {
    const s = await ready(list)
    await lock(s, list, 4)
    await s.flush()
    await lock(s, list, 2)
    await s.flush()
    expect(s.order()).toEqual(IDS)
    expect([s.shape(4), s.shape(2), s.shape(3)]).toEqual(['押せない', '押せない', '押せる'])
  })
  it('[残している間に別の状態×読み直し] 結果より前に始めた読みでは戻さず、後の読みで一覧にいれば押せる行に戻る（？11）', async () => {
    const s = await ready(list)
    await s.notify()
    await s.pass(400)
    const old = s.live()[0] as Read
    old.snap = [...IDS]
    await s.run(4)
    const op = s.ops[0] as Op
    if (list.act === null) s.server = s.server.filter((id) => id !== 4)
    s.settle(op, list.act === null ? 'gone' : 'real')
    // 古い読みが生きていれば（自分から読み直さない一覧）、結果のすぐあとに着かせる。
    await s.reply(op)
    if (old.signal?.aborted !== true) await s.answer(old)
    expect(s.shape(4)).toBe('押せない')
    await s.flush()
    s.server = [...IDS]
    await s.reread()
    // 削除したチャンネルは、戻らない。
    expect(s.shape(4)).toBe(list.key === 'channels' ? '押せない' : '押せる')
    expect(s.order()).toEqual(IDS)
  })
  it('[返事待ち×失敗・失敗して元のまま×読み直し・もう一度] 行は元の形で同じ場所。押し直すと成功で押せない形へ', async () => {
    const s = await ready(list)
    await s.done(4, 'refused')
    expect(s.frame()).toHaveLength(1)
    expect(s.shape(4)).toBe(first)
    await s.reread()
    expect(s.shape(4)).toBe(first)
    await lock(s, list, 4)
    expect(s.frame()).toHaveLength(list.act === null ? 1 : 0)
    expect(s.shape(4)).toBe('押せない')
    expect(s.order()).toEqual(IDS)
  })
  it('[失敗して元のまま×ほかの人] 一覧から消えたら、押せない形で同じ場所に残る。フォーカスは同じ行のボタン', async () => {
    const s = await ready(list)
    await s.done(4, 'lost')
    await s.reread()
    expect(s.order()).toEqual(IDS)
    expect(s.shape(4)).toBe('押せない')
    expect(document.activeElement).toBe(s.mine(4))
    expect(s.frame()).toHaveLength(1)
    // 上の枠は「できませんでした」なので、行に「〜しました」と書かない（Q-1095）。
    expect(s.said(4)).toContain(NOT_MINE[list.name])
  })
  it('[押せない形で残る×画面を開き直す] 覚えは消え、サーバーの一覧のとおり', async () => {
    const s = await ready(list)
    await lock(s, list, 4)
    const again = await ready(list, s.server)
    expect(again.order()).toEqual([6, 5, 3, 2])
  })
  it('[読み直しの失敗] 前の一覧と、残した行を出し続ける', async () => {
    const s = await ready(list)
    await lock(s, list, 4)
    await s.flush()
    await s.notify()
    await s.pass(400)
    await s.answer(s.live()[0] as Read, true)
    expect(s.order()).toEqual(IDS)
    expect(s.shape(4)).toBe('押せない')
  })
  it('[⑬の2 数・0 件の文] 残した行だけの間は「ありません」を出さない', async () => {
    const s = await ready(list, [2])
    await lock(s, list, 2)
    await s.flush()
    await s.reread()
    expect(s.order()).toEqual([2])
    if (list.empty !== null) expect(document.body.textContent).not.toContain(list.empty)
  })
})

describe.each(CONFIRMED.map((l) => [l.name, l] as const))('⑬ 確かめ：%s', (_name, list) => {
  it('[確かめ×押す直後] 開いて 0.5 秒は受けない', async () => {
    const s = await ready(list)
    await s.click(s.mine(4))
    await s.click(s.panel(4)?.querySelector('button') as HTMLElement)
    expect(s.sent).toEqual([])
  })
  it('[確かめ×別の行] 確かめは、別の行に替わる', async () => {
    const s = await ready(list)
    await s.ask(4)
    await s.ask(3)
    expect([s.panel(4) === null, s.panel(3) === null]).toEqual([true, false])
  })
  it('[確かめ×読み直し] 確かめは残り、行も同じ場所', async () => {
    const s = await ready(list)
    await s.ask(4)
    s.server = [7, ...IDS]
    await s.reread()
    expect(s.shape(4)).toBe('確かめ')
    expect(s.order()).toEqual([7, ...IDS])
  })
  it('[確かめ×ほかの人] 実行していない行は、消えたら確かめごと外れ、フォーカスは見出しへ', async () => {
    const s = await ready(list)
    await s.ask(4)
    s.server = [6, 5, 3, 2]
    await s.reread()
    expect(s.order()).toEqual([6, 5, 3, 2])
    expect(document.activeElement?.tagName).toMatch(/^H[23]$/)
  })
  it('[返事待ち×成功] ほかの場所へ移っていた人のフォーカスは動かさない。できたことは読み上げ', async () => {
    const s = await ready(list)
    await s.run(4)
    const op = s.ops[0] as Op
    await act(async () => s.mine(2).focus())
    s.settle(op, 'real')
    await s.reply(op)
    expect(document.activeElement).toBe(s.mine(2))
    expect(statusTexts().some((t) => t.endsWith('しました。') || t.endsWith('ました。'))).toBe(true)
  })
})

describe('⑬の 2 一覧ごと', () => {
  const createButton = () => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === '新しいリンクを作る') as HTMLElement
  const make = async (s: World, answer: Answer) => {
    await s.click(createButton())
    await act(async () => { s.created.shift()?.(answer); await vi.advanceTimersByTimeAsync(0) })
  }
  it('[招待リンク・新しい行] 一覧の一番下に足し、読み直しても並び直さない（Q-1050・残24・残113）', async () => {
    const s = await ready(INVITES)
    s.server = [7, ...IDS]
    await make(s, ok({ invite: invite(7), replayed: false }))
    expect(s.order()).toEqual([...IDS, 7])
    await s.reread()
    expect(s.order()).toEqual([...IDS, 7])
    await s.done(7)
    expect(s.order()).toEqual([...IDS, 7])
    expect(s.shape(7)).toBe('押せない')
    expect((await ready(INVITES, [7, ...IDS])).order()).toEqual([7, ...IDS])
  })
  it('[招待リンク・新しい行] 少し前に作ったリンクがあると断られて読み直した行も、一番下に足す', async () => {
    const s = await ready(INVITES)
    s.server = [7, ...IDS]
    await make(s, { ok: false, error: { kind: 'http', status: 409, code: 'recent_same', message: 'x', raw: { existing: { id: 7 } } } } as never)
    await s.flush()
    expect(s.order()).toEqual([...IDS, 7])
  })
  it('[招待リンク・押せない形] 「コピー」も押せない。残りの長さは見せず、場所だけ空けておく', async () => {
    const s = await ready(INVITES)
    const write = vi.fn(() => Promise.resolve())
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: write } }))
    await s.done(4)
    await s.click(s.buttons(4)[0] as HTMLElement)
    vi.unstubAllGlobals()
    expect(write).not.toHaveBeenCalled()
    // 文を消すと、スマホの幅では行が 1 行ぶん低くなり、下の行が上がる（本物のブラウザーで見つけた）。見えなくするだけで、文は残す。
    const left = s.row(4).querySelector<HTMLElement>('.invite-remaining')
    expect(left?.textContent).not.toBe('')
    expect(left?.style.visibility).toBe('hidden')
  })
  it('[招待リンク・時間] 残した行は期限が来ても残る（残43・Q-1081）。生きている行は今のまま消える（残17）', async () => {
    const s = await ready(INVITES)
    await s.done(4)
    await s.flush()
    await s.pass(600_000_000)
    expect(s.order()).toEqual([4])
    expect([s.shape(4), s.said(4)]).toEqual(['押せない', '無効にしました'])
  })
  it('[招待リンク・時間] 失敗した行も、期限が来たら押せない形で残る。文は「期限切れ」（Q-1095）', async () => {
    const s = await ready(INVITES)
    await s.done(4, 'refused')
    await s.pass(600_000_000)
    expect(s.order()).toEqual([4])
    expect([s.shape(4), s.said(4)]).toEqual(['押せない', '期限切れ'])
  })
  it('[ワークスペース・外された] 「外されました」。入り直して読み直すと、押せる行に戻る（Q-1095）', async () => {
    const s = await ready(byName('ワークスペース'))
    await s.done(4, 'kicked')
    expect([s.shape(4), s.said(4)]).toEqual(['押せない', '外されました'])
    expect(document.activeElement).toBe(s.mine(4))
    expect(s.frame()).toHaveLength(1)
    await s.flush()
    expect([s.order(), s.said(4)]).toEqual([IDS, '外されました'])
    s.server = [...IDS]
    await s.reread()
    expect(s.shape(4)).toBe('押せる')
  })
  it('[メンバー・数] （〇 人）はサーバーの数：退出させた分を引き、残した行は数えない', async () => {
    const s = await ready(MEMBERS)
    const count = () => document.querySelector('.limit-count')?.textContent
    expect(count()).toBe('（6 人）')
    await s.done(4)
    expect(count()).toBe('（5 人）')
    await s.flush()
    expect(count()).toBe('（5 人）')
  })
  it('[メンバー・相手がいない] 退出・譲るのどちらも「もういません」の押せない形で残る（Q-1095）', async () => {
    const s = await ready(MEMBERS)
    s.server = [6, 5, 3, 2]
    await s.done(4, 'gone')
    await s.flush()
    expect([s.order(), s.shape(4), s.said(4)]).toEqual([IDS, '押せない', 'もういません'])
    const transfer = s.buttons(3)[0] as HTMLElement
    await s.click(transfer)
    await s.pass(600)
    await s.click(s.panel(3)?.querySelector('button') as HTMLElement)
    s.server = [6, 5, 2]
    const op = s.ops[0] as Op
    s.settle(op, 'gone')
    await s.reply(op)
    await s.flush()
    expect(s.order()).toEqual(IDS)
    expect(s.said(3)).toBe('もういません')
    expect(s.buttons(3).map((b) => b.getAttribute('aria-disabled'))).toEqual(['true', 'true'])
    expect(document.activeElement).toBe(s.buttons(3)[0])
  })
  it('[チャンネル・数] 上の数は、削除した分を引いたサーバーの数', async () => {
    const s = await ready(byName('チャンネル'))
    await s.done(4)
    await s.flush()
    expect(document.body.textContent).toContain('4 / 100 個')
  })
  it('[DM・0 人] 押していなければ、今までどおり「DM を送れる人はいません。」', async () => {
    const s = await ready(DM, [2])
    s.server = []
    await s.reread()
    expect(document.body.textContent).toContain('DM を送れる人はいません。')
  })
})

// ---- 順番を混ぜる ----

const looked: Record<string, number> = {}
async function runSeed(list: List, seed: number, steps: number): Promise<void> {
  const r = seeded(seed)
  const s = await ready(list)
  const log: string[] = []
  const say = (what: string) => `${list.name} 種 ${seed}：${what}\n${log.join('\n')}`
  // この画面で実行した行（開いている間、消えない）と、出ている失敗（番号）。
  const pressed = new Set<number>()
  const failed = new Set<number>()
  // 最後の操作が成功した行。「〜しました」と書いてよいのは、ここにある行だけ（Q-1095）。
  const succeeded = new Set<number>()
  for (let i = 0; i < steps; i++) {
    const before = s.order()
    const hadFocus = document.activeElement !== document.body
    const live = s.live()
    const kinds = ['others', 'notify', 'pass', 'press', 'press', 'press', 'run', 'run', 'run']
    if (live.length > 0) kinds.push('read', 'read', 'snap')
    if (s.ops.length > 0) kinds.push('settle', 'reply', 'reply', 'reply')
    const kind = before.length === 0 ? 'others' : r.pick(kinds)
    const sentBefore = s.sent.length
    if (kind === 'press' || kind === 'run') {
      const id = r.pick(before)
      const shape = s.shape(id)
      log.push(`${kind} ${id}（${shape}）`)
      const target = s.panel(id) !== null ? (s.panel(id)?.querySelector('button') as HTMLElement) : s.mine(id)
      await s.click(target)
      if (kind === 'run' && s.panel(id) !== null && s.sent.length === sentBefore) {
        await s.pass(600)
        await s.click(s.panel(id)?.querySelector('button') as HTMLElement)
      }
      if (shape === '押せない') {
        looked['押せない行を押した'] = (looked['押せない行を押した'] ?? 0) + 1
        expect(s.sent.length, say('押せない形で送らない（I4）')).toBe(sentBefore)
        expect(s.panel(id), say('押せない形で確かめを開かない')).toBeNull()
      }
      for (const sentId of s.sent.slice(sentBefore)) { pressed.add(sentId); failed.delete(sentId); succeeded.delete(sentId) }
    } else if (kind === 'read' || kind === 'snap') {
      const read = r.pick(live)
      log.push(kind)
      if (kind === 'snap') read.snap ??= [...s.server]
      else await s.answer(read, r.int(6) === 0)
    } else if (kind === 'settle' || kind === 'reply') {
      const op = r.pick(s.ops)
      const how = list.act === null ? r.pick(['gone', 'refused'] as const) : r.pick(['real', 'real', 'lost', 'refused'] as const)
      if (op.answer === null && how === 'gone') s.server = s.server.filter((id) => id !== op.id)
      s.settle(op, how)
      log.push(`${kind} ${op.id}（${JSON.stringify(op.answer)}）`)
      if (kind === 'reply') {
        if (op.answer?.ok !== true) failed.add(op.id)
        else succeeded.add(op.id)
        await s.reply(op)
        looked[op.answer?.ok === true ? '成功' : '失敗'] = (looked[op.answer?.ok === true ? '成功' : '失敗'] ?? 0) + 1
      }
    } else if (kind === 'others') {
      const id = 2 + r.int(6)
      const back = !s.server.includes(id) && !(list.key === 'channels' && s.sent.includes(id))
      log.push(`ほかの人：${id} ${back ? '足す' : '消す'}`)
      s.server = back ? [id, ...s.server].sort((a, b) => b - a) : s.server.filter((x) => x !== id)
      await s.notify()
    } else if (kind === 'notify') {
      log.push('知らせ')
      await s.notify()
    } else {
      const ms = r.pick([0, 300, 700, 2500])
      log.push(`${ms}ms`)
      await s.pass(ms)
    }
    const after = s.order()
    expect(after.filter((id) => before.includes(id)), say('行の順（I15）')).toEqual(before.filter((id) => after.includes(id)))
    for (const id of pressed) expect(after, say(`押した行 ${id} が残る（K27）`)).toContain(id)
    for (const id of after) expect(s.shape(id), say(`行 ${id} の形`)).not.toBe('食いちがい')
    if (list.act !== null)
      for (const id of after) if (s.shape(id) === '押せない') expect(s.said(id) === list.done, say(`行 ${id} の文（Q-1095）`)).toBe(succeeded.has(id))
    // 続けて送れる一覧では、別の行の確かめを開くと、待っている行の確かめは隠れる（今のまま。L-145）。開き直すと、待っている形のまま。
    for (const op of s.ops) expect(list.many && s.panel(op.id) === null ? ['押せる'] : ['返事待ち'], say(`返事待ちの行 ${op.id}`)).toContain(s.shape(op.id))
    expect(new Set(s.ops.map((op) => op.id)).size, say('同じ行を 2 回送らない（I3）')).toBe(s.ops.length)
    if (after.some((id) => !s.server.includes(id))) looked['一覧にない行が残っている'] = (looked['一覧にない行が残っている'] ?? 0) + 1
    // 失敗の文は、どこかに 1 つずつある（I1）。
    expect(s.frame(), say('失敗の文（I1）')).toHaveLength(failed.size)
    if (hadFocus) expect(document.activeElement, say('フォーカスが行き場をなくさない（I5）')).not.toBe(document.body)
  }
  // 最後に読み直すと、残した行もサーバーと食いちがわない（I4）：一覧にない行は押せない・待っている。
  await s.pass(3000)
  // 残っている返事も、全部返す（待っている行は、別の行の確かめを開くと、ふつうの行に見えるため）。
  for (const op of [...s.ops]) { s.settle(op, list.act === null ? 'gone' : 'real'); await s.reply(op) }
  // 途中の読みは、古い中身を捨てて今の様子で返す。そのあと、もう一度読み直す。
  for (const read of s.live()) read.snap = null
  await s.flush()
  await s.reread()
  for (const id of s.order()) if (!s.server.includes(id)) expect(['押せない'], say(`一覧にない行 ${id}`)).toContain(s.shape(id))
}

describe('順番を混ぜる（一覧ごとに 60 列 × 30 出来事）', () => {
  for (const list of LISTS)
    it(list.name, async () => {
      for (let seed = 0; seed < 60; seed++) await runSeed(list, seed, 30)
    }, 240_000)
  it('ねらった場面が、本当に起きている', () => {
    expect(Object.keys(looked).sort()).toEqual(['一覧にない行が残っている', '失敗', '成功', '押せない行を押した'].sort())
    expect(Object.entries(looked).filter(([, n]) => n < 50)).toEqual([])
  })
})
