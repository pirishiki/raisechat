import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useLayoutEffect, useRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult } from '../api/client.ts'
import type { ChannelMembers, Person } from '../api/channels.ts'
import { AuthContext, type AuthContextValue } from '../auth/context.ts'
import { AwayNoticeFrame } from '../awayNotice/AwayNoticeProvider.tsx'
import { AwayNoticeContext } from '../awayNotice/context.ts'
import { NoticeStore } from '../awayNotice/store.ts'
import { RealtimeContext, type RealtimeListener } from '../realtime/context.ts'
import { ARM_MS, setArmMsForTest } from '../lib/useArmed.ts'
import { seeded } from '../test/seeded.ts'
import { MembersDialog } from './MembersDialog.tsx'

// 招待の窓の、順番を混ぜるテスト（L-203 の段 5 の I。K3・K6・K7・Q-1070・Q-1080）。
// 窓・下の置き場・枠は本物。サーバーは手で返事を出す偽物で、「サーバーで済んだ時」と「返事が届いた時」を分ける。
// 表①②のマスごとの確かめは、下の「決まった順番」。行の並びだけの確かめは lib/keptRows.test.ts。
// 偽物の答えの根拠：server/internal/httpapi/channel.go の invite（もう入っている人は 200・相手がワークスペースにいないと 409 target_not_member・
// 自分が入っていない／会話がないと 404 not_found）。回数の断りは 429 rate_limited。

type Answer = ApiResult<void>
type Invite = { id: number; start: number; win: number; answer: Answer | null; resolve: (a: Answer) => void }
type Read = { signal: AbortSignal | undefined; snap: ChannelMembers | null; resolve: (r: ApiResult<ChannelMembers>) => void }
const api = vi.hoisted(() => ({ read: null as unknown, invite: null as unknown }))
vi.mock('../api/channels.ts', () => ({
  fetchChannelMembers: (_w: number, _c: number, signal?: AbortSignal) => (api.read as (s?: AbortSignal) => unknown)(signal),
  inviteToChannel: (_w: number, _c: number, id: number) => (api.invite as (id: number) => unknown)(id),
}))

const PEOPLE: Person[] = [1, 2, 3, 4, 5, 6].map((id) => ({ id, loginId: `u${id}`, displayName: `人${id}` }))

const ng = (code: string, status = 403): Answer => ({ ok: false, error: { kind: 'http', status, code, message: 'できません。' } }) as Answer
const AUTH = { state: { status: 'authenticated', user: { id: 1 } }, recheck: () => Promise.resolve('same') } as unknown as AuthContextValue
const OK = { ok: true, data: undefined } as Answer

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

// 窓を開くボタン。窓がなくなったら、フォーカスを受ける（本物は WorkspacePage がする）。
function Opener({ open }: { open: boolean }) {
  const ref = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    if (wasOpen.current && !open) ref.current?.focus()
    wasOpen.current = open
  }, [open])
  return <button type="button" ref={ref}>メンバー</button>
}

async function start() {
  // 前の列の画面を片づける（終わりではなく始めに：テストの終わりの、フォーカスの迷子の見張りに、片づけを迷子と数えさせない）。
  cleanup()
  // サーバーの今。
  const inChannel = new Set([1])
  const inWorkspace = new Set(PEOPLE.map((p) => p.id))
  const list = (): ChannelMembers => ({
    members: PEOPLE.filter((p) => inChannel.has(p.id) && inWorkspace.has(p.id)),
    candidates: PEOPLE.filter((p) => !inChannel.has(p.id) && inWorkspace.has(p.id)),
  })
  const invites: Invite[] = []
  const reads: Read[] = []
  const sent: number[] = []
  let win = 0
  let clock = 0
  let isOpen = false
  api.read = (signal?: AbortSignal) => new Promise((resolve) => void reads.push({ signal, snap: null, resolve }))
  api.invite = (id: number) =>
    new Promise((resolve) => {
      sent.push(id)
      invites.push({ id, start: ++clock, win, answer: null, resolve })
    })
  const store = new NoticeStore()
  const listeners = new Set<RealtimeListener>()
  const realtime = { status: 'connected' as never, subscribe: (l: RealtimeListener) => { listeners.add(l); return () => void listeners.delete(l) } }
  const tree = () => (
    <MemoryRouter>
      <AuthContext.Provider value={AUTH}>
      <RealtimeContext.Provider value={realtime}>
        <AwayNoticeContext.Provider value={store}>
          <AwayNoticeFrame />
          <h1 tabIndex={-1}>画面</h1>
          <Opener open={isOpen} />
          {isOpen && <MembersDialog key={win} workspaceId={3} conversationId={8} channelName="甲" onClose={close} onMoved={close} onChanged={() => {}} />}
        </AwayNoticeContext.Provider>
      </RealtimeContext.Provider>
      </AuthContext.Provider>
    </MemoryRouter>
  )
  const view = render(tree())
  function close() {
    isOpen = false
    view.rerender(tree())
  }
  const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
  const rows = () => Array.from(dialog()?.querySelectorAll<HTMLElement>('ul[aria-labelledby="members-candidates-heading"] > li') ?? [])
  const idOf = (row: HTMLElement) => Number(/@u(\d)/.exec(row.textContent ?? '')?.[1])
  const button = (row: HTMLElement) => row.querySelector('button') as HTMLButtonElement
  const shown = () => rows().map((r) => ({ id: idOf(r), text: button(r).querySelector('.steady > span')?.textContent ?? '', locked: button(r).getAttribute('aria-disabled') === 'true' }))
  const alerts = (root: ParentNode | null | undefined) => Array.from(root?.querySelectorAll('[role="alert"]') ?? []).map((a) => a.textContent ?? '')
  const live = () => reads.filter((r) => r.signal?.aborted !== true)
  const s = {
    inChannel, inWorkspace, invites, reads, sent, list, dialog, rows, shown, live, flush,
    isOpen: () => isOpen,
    win: () => win,
    tray: () => alerts(dialog()?.querySelector('.dialog-tray')),
    frame: () => alerts(document.querySelector('.away-notices')),
    open: async () => { isOpen = true; win++; await act(async () => view.rerender(tree())) },
    close: async () => { await act(async () => close()) },
    press: async (id: number, times = 1) => {
      const row = rows().find((r) => idOf(r) === id)
      if (row === undefined) throw new Error(`人${id} の行がない`)
      await act(async () => {
        button(row).focus()
        for (let i = 0; i < times; i++) fireEvent.click(button(row))
      })
    },
    // サーバーで済む（返事はまだ）。lost は、できたのに届かない・できずに断られた形。
    settle: (inv: Invite, how: 'real' | 'lost' | 'refused' | 'gone') => {
      if (inv.answer !== null) return
      if (how === 'refused') inv.answer = ng('rate_limited', 429)
      else if (how === 'gone') inv.answer = ng('not_found', 404)
      else if (!inWorkspace.has(inv.id)) inv.answer = ng('target_not_member', 409)
      else {
        inChannel.add(inv.id)
        inv.answer = how === 'real' ? OK : ({ ok: false, error: { kind: 'network' } } as Answer)
      }
    },
    reply: async (inv: Invite) => {
      invites.splice(invites.indexOf(inv), 1)
      await act(async () => { inv.resolve(inv.answer as Answer); await vi.advanceTimersByTimeAsync(0) })
    },
    // 読みの返事。snap を先に撮っておくと、古い返事になる。
    answer: async (r: Read, fail = false) => {
      reads.splice(reads.indexOf(r), 1)
      await act(async () => {
        r.resolve(fail ? { ok: false, error: { kind: 'network' } as never } : { ok: true, data: r.snap ?? list() })
        await vi.advanceTimersByTimeAsync(0)
      })
    },
    notify: () => act(async () => { listeners.forEach((l) => l({ type: 'members', workspaceId: 3 } as never)) }),
    pass: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) }),
    // 指・マウスの押し。
    tap: () => act(async () => void fireEvent.click(document.querySelector('.away-notice button') as HTMLElement, { detail: 1 })),
    closeText: async (i: number) => {
      const b = document.querySelectorAll<HTMLElement>('.dialog-tray .away-notice button, .away-notices .away-notice button')[i]
      await act(async () => { b?.focus(); if (b !== undefined) fireEvent.click(b) })
    },
  }
  return s
}
type World = Awaited<ReturnType<typeof start>>
// 開いて、1 回読む。
async function ready(): Promise<World> {
  const s = await start()
  await s.open()
  await s.answer(s.live()[0] as Read)
  return s
}
// 知らせを届けて、読み直しが終わるまで進める。
async function reread(s: World): Promise<void> {
  await s.notify()
  await s.pass(300)
  for (const r of s.live()) await s.answer(r)
}
const textOf = (s: World, id: number) => s.shown().find((r) => r.id === id)?.text
const order = (s: World) => s.shown().map((r) => r.id)
const failText = (id: number) => `人${id}（@u${id}）さん を招待できませんでした。`
const inDialog = (s: World) => s.dialog()?.contains(document.activeElement) === true

describe('決まった順番（表①②）', () => {
  it('[残27・①b] 押すと、行は同じ場所のまま「招待しています…」になり、もう 1 回押しても送らない', async () => {
    const s = await ready()
    await s.press(3, 2)
    await s.press(3)
    expect(s.sent).toEqual([3])
    expect(order(s)).toEqual([2, 3, 4, 5, 6])
    expect(textOf(s, 3)).toBe('招待しています…')
  })

  it('[①b 成功・①c・②成功] 「招待しました」に替わり、行もフォーカスも動かず、押しても送らない', async () => {
    const s = await ready()
    await s.press(3)
    const focused = document.activeElement
    const inv = s.invites[0] as Invite
    s.settle(inv, 'real')
    await s.reply(inv)
    expect(textOf(s, 3)).toBe('招待しました')
    expect(order(s)).toEqual([2, 3, 4, 5, 6])
    expect(document.activeElement).toBe(focused)
    expect(s.dialog()?.querySelector('[role="status"]')?.textContent).toBe('人3 を招待しました。')
    await s.press(3)
    expect(s.sent).toEqual([3])
    expect(s.tray()).toEqual([])
    await reread(s)
    expect(order(s)).toEqual([2, 3, 4, 5, 6])
  })

  it('[残6・①b 読み直し・①j] 知らせが返事より先でも、返事までは「招待しています…」、返事のあと「招待しました」で、行は同じ場所', async () => {
    const s = await ready()
    await s.press(3)
    const inv = s.invites[0] as Invite
    s.settle(inv, 'real')
    await reread(s)
    expect(textOf(s, 3)).toBe('招待しています…')
    expect(order(s)).toEqual([2, 3, 4, 5, 6])
    await s.reply(inv)
    expect(textOf(s, 3)).toBe('招待しました')
    expect(order(s)).toEqual([2, 3, 4, 5, 6])
  })

  it('[残101・①b 失敗・①d・②赤い文0・1・2 以上] 失敗は下の置き場に足され、行は同じ場所で「招待する」に戻る', async () => {
    const s = await ready()
    for (const id of [2, 3, 4]) await s.press(id)
    for (const inv of [...s.invites]) {
      s.settle(inv, 'refused')
      await s.reply(inv)
    }
    expect(s.tray().map((t) => t.slice(0, 2))).toEqual(['人2', '人3', '人4'])
    expect(s.frame()).toEqual([])
    expect(s.shown()).toEqual([2, 3, 4, 5, 6].map((id) => ({ id, text: '招待する', locked: false })))
    // 頼み直すと、その人の文だけ消える（I17）。
    await s.press(3)
    expect(s.tray().map((t) => t.slice(0, 2))).toEqual(['人2', '人4'])
    await s.closeText(0)
    expect(s.tray().map((t) => t.slice(0, 2))).toEqual(['人4'])
    expect(order(s)).toEqual([2, 3, 4, 5, 6])
    expect(inDialog(s)).toBe(true)
  })

  it('[①d・①i 読み直し・ほかの人] 失敗した人が、読み直したら入っていた：「入っています」の押せない形で、赤い文は残る（Q-1070・Q-1095）', async () => {
    const s = await ready()
    await s.press(3)
    const inv = s.invites[0] as Invite
    s.settle(inv, 'lost')
    await s.reply(inv)
    expect(textOf(s, 3)).toBe('招待する')
    await reread(s)
    expect(textOf(s, 3)).toBe('入っています')
    expect(s.tray()).toHaveLength(1)
    await s.press(3)
    expect(s.sent).toEqual([3])
  })

  it('[①i 押す] 入っていると知らずに押し直すと、成功（already_member）が返り「招待しました」になる', async () => {
    const s = await ready()
    await s.press(3)
    s.settle(s.invites[0] as Invite, 'lost')
    await s.reply(s.invites[0] as Invite)
    await s.press(3)
    s.settle(s.invites[0] as Invite, 'real')
    await s.reply(s.invites[0] as Invite)
    expect(s.tray()).toEqual([])
    expect(textOf(s, 3)).toBe('招待しました')
  })

  it('[①b 相手がいない・①e] 「招待できません」で残り、押しても送らない。戻ってきた人は「招待する」に戻る', async () => {
    const s = await ready()
    s.inWorkspace.delete(3)
    await s.press(3)
    const inv = s.invites[0] as Invite
    s.settle(inv, 'real')
    await s.reply(inv)
    expect(textOf(s, 3)).toBe('招待できません')
    expect(s.tray()).toHaveLength(1)
    for (const r of s.live()) await s.answer(r)
    await reread(s)
    expect(s.shown().find((r) => r.id === 3)).toEqual({ id: 3, text: '招待できません', locked: true })
    await s.press(3)
    expect(s.sent).toEqual([3])
    s.inWorkspace.add(3)
    await reread(s)
    expect(textOf(s, 3)).toBe('招待する')
    expect(order(s)).toEqual([2, 3, 4, 5, 6])
  })

  it('[①c 読み直し・①f] 成功より前に始めた読みでは戻さず、成功のあとに外されたら「招待する」に戻る', async () => {
    const s = await ready()
    await s.press(3)
    await s.notify()
    await s.pass(300)
    const old = s.live()[0] as Read
    old.snap = s.list()
    const inv = s.invites[0] as Invite
    s.settle(inv, 'real')
    await s.reply(inv)
    await s.answer(old)
    expect(textOf(s, 3)).toBe('招待しました')
    for (const r of s.live()) await s.answer(r)
    s.inChannel.delete(3)
    await reread(s)
    expect(textOf(s, 3)).toBe('招待する')
    await s.press(3)
    expect(s.sent).toEqual([3, 3])
  })

  it('[①g] 招待したあとワークスペースから消えても「招待しました」のまま。人数はサーバーのとおり', async () => {
    const s = await ready()
    await s.press(3)
    s.settle(s.invites[0] as Invite, 'real')
    await s.reply(s.invites[0] as Invite)
    expect(s.dialog()?.textContent).toContain('入っている人（2 人）')
    s.inWorkspace.delete(3)
    await reread(s)
    expect(textOf(s, 3)).toBe('招待しました')
    expect(s.dialog()?.textContent).toContain('入っている人（1 人）')
  })

  it('[①h・②候補 0 人] 返事待ちのまま候補が 0 人になっても、行が残る間は「いません」を出さない', async () => {
    const s = await ready()
    await s.press(3)
    for (const id of [2, 3, 4, 5, 6]) s.inWorkspace.delete(id)
    await reread(s)
    expect(s.shown()).toEqual([{ id: 3, text: '招待しています…', locked: true }])
    expect(s.dialog()?.textContent).not.toContain('招待できる人はいません。')
    await s.press(3)
    expect(s.sent).toEqual([3])
  })

  it('[残3・①開き直し・②読み込み中・押せる行がない] 閉じると枠へ移り、開き直すと窓の下に戻って、行は「招待する」', async () => {
    const s = await ready()
    await s.press(3)
    s.settle(s.invites[0] as Invite, 'refused')
    await s.reply(s.invites[0] as Invite)
    await s.close()
    expect(s.frame()).toHaveLength(1)
    expect(s.frame()[0]).toContain(`#甲 に ${failText(3)}`)
    await s.open()
    expect(s.frame()).toEqual([])
    expect(s.tray()).toHaveLength(1)
    await s.answer(s.live()[0] as Read)
    expect(textOf(s, 3)).toBe('招待する')
    // ページを読み込み直した時（置き場ごと新しい）は、文もない。
    const fresh = await ready()
    expect(fresh.tray()).toEqual([])
    expect(textOf(fresh, 3)).toBe('招待する')
  })

  for (const phase of ['読み込み中', '読めた', '読めなかった'] as const)
    it(`[①a・②${phase}] 前の窓で押した頼みの返事が、開き直した窓に届く：失敗は下の置き場、成功は読み直しのとおり`, async () => {
      const s = await ready()
      await s.press(3)
      await s.press(4)
      const [bad, good] = s.invites as [Invite, Invite]
      await s.close()
      await s.open()
      if (phase !== '読み込み中') await s.answer(s.live()[0] as Read, phase === '読めなかった')
      s.settle(bad, 'refused')
      await s.reply(bad)
      expect(s.tray()).toHaveLength(1)
      s.settle(good, 'real')
      await s.reply(good)
      if (phase === '読めた') {
        expect(textOf(s, 4)).toBe('招待する')
        await reread(s)
        // この窓では押していないので、「入っている人」へ移る（今のまま。L-209）。
        expect(order(s)).toEqual([2, 3, 5, 6])
      } else expect(s.rows()).toHaveLength(0)
      await s.closeText(0)
      expect(s.tray()).toEqual([])
      expect(inDialog(s)).toBe(true)
    })

  it('[①b not_found・②移る・読めない] 自分がもう入っていない時は、窓が閉じて枠に出る', async () => {
    const s = await ready()
    await s.press(3)
    s.settle(s.invites[0] as Invite, 'gone')
    await s.reply(s.invites[0] as Invite)
    expect(s.dialog()).toBeNull()
    expect(s.frame()).toHaveLength(1)
  })
})

describe('続けて着く返事・0.5 秒', () => {
  for (const first of ['招待', '読み'] as const)
    it(`[①c 読み直し] 成功と、その前に始めた読みが、描き直しをはさまずに続けて着く（${first}が先）：「招待しました」のまま`, async () => {
      const s = await ready()
      await s.press(3)
      await s.notify()
      await s.pass(300)
      const old = s.live()[0] as Read
      const snap = s.list()
      const inv = s.invites[0] as Invite
      s.settle(inv, 'real')
      const done = () => inv.resolve(inv.answer as Answer)
      const read = () => old.resolve({ ok: true, data: snap })
      await act(async () => {
        for (const f of first === '招待' ? [done, read] : [read, done]) f()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(textOf(s, 3)).toBe('招待しました')
      expect(order(s)).toEqual([2, 3, 4, 5, 6])
    })

  it('2 人の失敗が、描き直しをはさまずに続けて着いても、2 つとも置き場に出る', async () => {
    const s = await ready()
    await s.press(3)
    await s.press(4)
    await act(async () => {
      for (const inv of s.invites) inv.resolve(ng('rate_limited', 429))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(s.tray()).toHaveLength(2)
    expect([textOf(s, 3), textOf(s, 4)]).toEqual(['招待する', '招待する'])
  })

  it('[E3] 文が出る道の全部で 0.5 秒待つ：失敗した・窓を閉じて枠に移った・開き直して置き場に戻った', async () => {
    setArmMsForTest(ARM_MS)
    const s = await ready()
    await s.press(3)
    s.settle(s.invites[0] as Invite, 'refused')
    const texts = () => [...s.tray(), ...s.frame()].length
    const waits = () => document.querySelector('.away-notice')?.className.match(/away-notice-(held|fresh)/)?.[1]
    // 出てすぐは閉じない。0.5 秒ちょうどで受ける。
    const guarded = async (kind: string) => {
      expect(waits()).toBe(kind)
      await s.pass(ARM_MS - 1)
      await s.tap()
      expect(texts()).toBe(1)
      expect(waits()).toBe(kind)
      await s.pass(1)
      expect(waits()).toBeUndefined()
    }
    await s.reply(s.invites[0] as Invite)
    await guarded('held')
    await s.close()
    await guarded('fresh')
    await s.open()
    await guarded('held')
    await s.tap()
    expect(texts()).toBe(0)
  })
})

// ---- 順番を混ぜる ----

// 1 列。出来事を並べながら、毎回、守る決まりを確かめる。
async function runSeed(seed: number, steps: number, seen: Set<string>, looked: Record<string, number>): Promise<void> {
  const r = seeded(seed)
  const s = await start()
  const log: string[] = []
  // 置き場の手本：人ごとに、出ている失敗の番号・いちばん新しく出した番号・成功の番号。
  const failed = new Map<number, number>()
  const latest = new Map<number, number>()
  const ok = new Map<number, number>()
  const say = (what: string) => `種 ${seed}：${what}\n${log.join('\n')}`
  await s.open()
  for (let i = 0; i < steps; i++) {
    const win = s.win()
    const before = order(s)
    const sentBefore = s.sent.length
    const pressable = s.shown()
    const live = s.live()
    const kinds = ['knock', 'others', 'others', 'pass', 'notify']
    if (pressable.length > 0) kinds.push('press', 'press', 'press', 'press')
    if (live.length > 0) kinds.push('read', 'read', 'snap')
    if (s.invites.length > 0) kinds.push('settle', 'reply', 'reply', 'reply')
    if (failed.size > 0) kinds.push('closeText')
    if (s.isOpen()) { if (r.int(4) === 0) kinds.push('close') } else kinds.push('open', 'open', 'open', 'open')
    const kind = r.pick(kinds)
    let may: number[] = []
    if (kind === 'press') {
      const row = r.pick(pressable)
      const times = 1 + r.int(2)
      log.push(`press ${row.id} ×${times}（${row.text}）`)
      if (!row.locked) {
        may = [row.id]
        failed.delete(row.id)
      }
      seen.add(`press ${row.text}`)
      await s.press(row.id, times)
      expect(s.sent.slice(sentBefore), say('押して送る数（I3・I4）')).toEqual(may)
    } else if (kind === 'read' || kind === 'snap') {
      const read = r.pick(live)
      const fail = kind === 'read' && r.int(5) === 0
      log.push(`${kind} ${fail ? '失敗' : ''}`)
      if (kind === 'snap') read.snap ??= s.list()
      else await s.answer(read, fail)
    } else if (kind === 'settle' || kind === 'reply') {
      const inv = r.pick(s.invites)
      const how = r.pick(['real', 'real', 'real', 'lost', 'refused', 'refused', r.int(6) === 0 ? 'gone' : 'real'] as const)
      s.settle(inv, how)
      log.push(`${kind} ${inv.id}（${JSON.stringify(inv.answer)}）`)
      if (kind === 'reply') {
        const good = (inv.answer as Answer).ok
        seen.add(good ? '成功' : inv.win === win ? '失敗' : '前の窓の失敗')
        if (good) {
          ok.set(inv.id, Math.max(ok.get(inv.id) ?? 0, inv.start))
          if ((failed.get(inv.id) ?? Infinity) < inv.start) failed.delete(inv.id)
        } else if ((ok.get(inv.id) ?? 0) < inv.start && (latest.get(inv.id) ?? 0) <= inv.start) {
          failed.set(inv.id, inv.start)
          latest.set(inv.id, inv.start)
        }
        await s.reply(inv)
      }
    } else if (kind === 'others') {
      const id = 2 + r.int(5)
      const what = r.pick(['招待', '外す', '退出', '戻る'])
      log.push(`ほかの人：${id} を${what}`)
      if (what === '招待' && s.inWorkspace.has(id)) s.inChannel.add(id)
      if (what === '外す') s.inChannel.delete(id)
      if (what === '退出') { s.inChannel.delete(id); s.inWorkspace.delete(id) }
      if (what === '戻る') s.inWorkspace.add(id)
      await s.notify()
    } else if (kind === 'closeText') {
      const at = r.int(failed.size)
      const texts = s.isOpen() ? s.tray() : s.frame()
      const id = Number(/@u(\d)/.exec(texts[at] ?? '')?.[1])
      log.push(`赤い文を閉じる ${id}`)
      failed.delete(id)
      await s.closeText(at)
    } else if (kind === 'close') {
      log.push('窓を閉じる')
      await s.close()
    } else if (kind === 'open') {
      log.push('窓を開く')
      await s.open()
    } else if (kind === 'notify') {
      log.push('知らせ')
      await s.notify()
    } else {
      const ms = r.pick([0, 100, 250, 2500])
      log.push(`${ms}ms`)
      await s.pass(ms)
    }
    // 決まりごとに、本当に見た回数（0 なら、この混ぜたテストは何も確かめていない）。
    const look = (rule: string, really: boolean) => void (looked[rule] = (looked[rule] ?? 0) + (really ? 1 : 0))
    // 前からある行の順が同じ（I15）。同じ窓で、前後の両方にある行だけを比べる。
    if (s.win() === win && s.isOpen()) {
      const after = order(s)
      look('行の順：一覧が替わった', after.join() !== before.join() && after.filter((id) => before.includes(id)).length > 1)
      expect(after.filter((id) => before.includes(id)), say('行の順（I15）')).toEqual(before.filter((id) => after.includes(id)))
    }
    // この窓で返事を待っている人の行は、必ずあって「招待しています…」（Q-1070）。ほかの行は、そうならない。
    if (s.isOpen() && s.dialog()?.querySelector('#members-candidates-heading') != null) {
      const waiting = s.invites.filter((v) => v.win === s.win()).map((v) => v.id).sort()
      expect(s.shown().filter((x) => x.text === '招待しています…').map((x) => x.id).sort(), say('返事待ちの行')).toEqual(waiting)
      look('返事待ちの行がある', waiting.length > 0)
      look('残した行：一覧にいない', s.shown().some((x) => !s.list().candidates.some((c) => c.id === x.id)))
      for (const x of s.shown()) expect(x.locked, say('押せるのは「招待する」だけ')).toBe(x.text !== '招待する')
    }
    // 失敗は、窓が開いていれば下の置き場に、なければ枠に、1 人に 1 つずつある（I1）。
    const [here, there] = s.isOpen() ? [s.tray(), s.frame()] : [s.frame(), s.tray()]
    expect(here.map((t) => Number(/@u(\d)/.exec(t)?.[1])).sort(), say('失敗の文（I1）')).toEqual([...failed.keys()].sort())
    expect(there, say('失敗の文が 2 か所')).toEqual([])
    look('失敗の文：置き場', s.isOpen() && here.length > 0)
    look('失敗の文：枠', !s.isOpen() && here.length > 0)
    look('フォーカス：押した物が消えた', s.isOpen() && document.activeElement?.tagName === 'H2' && kind !== 'open')
    // フォーカスは窓の中（I5）。窓がない時も、body には落ちない。
    expect(document.activeElement, say('フォーカス（I5）')).not.toBe(document.body)
    if (s.isOpen()) expect(inDialog(s), say('フォーカスが窓の外（I5）')).toBe(true)
  }
}

describe('順番を混ぜる（500 列 × 30 出来事）', () => {
  const seen = new Set<string>()
  const looked: Record<string, number> = {}
  for (let part = 0; part < 10; part++)
    it(`種 ${part * 50}〜${part * 50 + 49}`, async () => {
      for (let seed = part * 50; seed < part * 50 + 50; seed++) await runSeed(seed, 30, seen, looked)
    }, 120_000)
  it('ねらった場面が、本当に起きている', () => {
    expect([...seen].sort()).toEqual(['press 招待しました', 'press 招待しています…', 'press 招待する', 'press 招待できません', 'press 入っています', '失敗', '成功', '前の窓の失敗'].sort())
    expect(Object.keys(looked)).toHaveLength(6)
    expect(Object.entries(looked).filter(([, n]) => n < 100)).toEqual([])
  })
})
