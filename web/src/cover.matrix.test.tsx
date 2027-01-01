import { chooseLeave } from './test/channelMenu.ts'
import { act, configure, fireEvent, getConfig, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { isCovered } from './lib/cover.ts'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { json, taro } from './test/helpers.tsx'
import { installBrowserStubs } from './test/attachWorld.tsx'
import { begin, browserBack, notFound404, connect, jiro, me, mk, openDmDialog, pushTo, saburo, setupMobileSuite, type MobileWorld, type Scene } from './test/mobileWorld.tsx'
import { becomeVisible, gainFocus, notice, push, scrollPane, settle, uc, unreadLines, uws, watch } from './test/unreadWorld.tsx'

// 会話の上に重なるもの（窓・絵文字を選ぶ部品）を開いている間に届いた新着を、既読にしない（F-41・Q-701〜Q-704）。
// 場面の表は docs/matrix-cover.md。名前の終わりの E1/S1・B1 が、表のマス。
setupMobileSuite()
// 閉じてから 1 秒たって既読になる（Q-707）ので、待つ長さをのばす。
const waits = getConfig().asyncUtilTimeout
configure({ asyncUtilTimeout: 4000 })
afterAll(() => configure({ asyncUtilTimeout: waits }))

const CONV = 11
const READ = `/api/workspaces/3/conversations/${CONV}/read`

// 会話 11（プライベート。メンバーの窓があるため）に、自分の 4・画像つきの 5 をふくむ 5 件。
function prepare(mw: MobileWorld) {
  installBrowserStubs()
  const extra = { parent_id: null, reply_count: 0, last_reply_at: null, reactions: [], mentions: [], mentions_channel: false, reply_mentions_me: false }
  const image = { id: 101, kind: 'image', content_type: 'image/png', size_bytes: 1234, file_name: 'photo.png', width: 640, height: 360 }
  const video = { id: 102, kind: 'video', content_type: 'video/mp4', size_bytes: 1234, file_name: 'movie.mp4', width: null, height: null }
  mw.w.msgs[CONV] = [mk(1, jiro), mk(2, jiro), { ...mk(3, jiro), ...extra, attachments: [video] } as ReturnType<typeof mk>, { ...mk(4, me), body: '自分の本文' }, { ...mk(5, jiro), ...extra, attachments: [image] } as ReturnType<typeof mk>]
  mw.w.readSeq[CONV] = 5
  mw.w.channels = [...mw.w.channels, { id: CONV, kind: 'channel', name: 'secret', is_private: true, is_general: false, joined: true, member_count: 2 }]
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith(`/api/workspaces/3/conversations/${CONV}/members`) ? Promise.resolve(membersGone ? json(404, { code: 'not_found', message: 'x' }) : json(200, { members: [taro, jiro], candidates: [saburo] })) : inner(input, init))
}

type Cover = { key: string; name: string; open: (s: Scene) => Promise<void>; shown: () => Element | null; close?: () => void }
const row = () => screen.getByText('自分の本文').closest('li') as HTMLElement
async function onRow(s: Scene, button: string) {
  // 前に編集の欄を開いたままなら、やめてから（開いている間は、行の操作のボタンが出ない）。
  const field = document.querySelector('[data-msg-id] textarea')
  if (field !== null) { fireEvent.keyDown(field, { key: 'Escape' }); await waitFor(() => expect(document.querySelector('[data-msg-id] textarea')).toBeNull()) }
  await s.user.hover(row())
  act(() => row().focus())
  await s.user.click(await within(row()).findByRole('button', { name: button }))
}
const dialog = (name: string | RegExp) => () => screen.queryByRole('dialog', { name })
// 動画の全画面：本物と同じく、動画が画面から消えたら、ひとりでに終わる。
let full: Element | null = null
Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => (full?.isConnected === true ? full : null) })
const setFull = (el: Element | null) => act(() => { full = el; document.dispatchEvent(new Event('fullscreenchange')) })
afterEach(() => { full = null })
// 編集の欄（開いていなければ開く）の「絵文字を入れる」。
async function editPicker(s: Scene) {
  const field = () => document.querySelector('[data-msg-id] textarea')
  if (field() === null) await onRow(s, '編集')
  await waitFor(() => expect(field()).not.toBeNull())
  await s.user.click(within(field()?.closest('li') as HTMLElement).getByRole('button', { name: '絵文字を入れる' }))
}
const covers: Cover[] = [
  { key: 'S1', name: '画像を大きく見る', open: async (s) => s.user.click(screen.getByRole('button', { name: 'photo.png を大きく見る' })), shown: dialog(/^photo\.png/) },
  { key: 'S2', name: 'メンバーの窓', open: async (s) => s.user.click(screen.getByRole('button', { name: /^メンバー \d+ 人/ })), shown: dialog(/のメンバー/) },
  { key: 'S3', name: '「DM を始める」の窓', open: async (s) => void (await openDmDialog(s)), shown: dialog('DM を始める') },
  { key: 'S4', name: '削除の確かめの窓', open: (s) => onRow(s, '削除'), shown: () => screen.queryByRole('heading', { name: 'メッセージを削除しますか？' }) },
  { key: 'S5', name: '絵文字の部品（入力欄）', open: async (s) => s.user.click(screen.getByRole('button', { name: '絵文字を入れる' })), shown: dialog('絵文字を選ぶ') },
  { key: 'S6', name: '絵文字の部品（リアクション）', open: (s) => onRow(s, 'リアクションを付ける'), shown: dialog('絵文字を選ぶ') },
  { key: 'S7', name: '動画の全画面', open: async () => setFull(document.querySelector('video')), shown: () => document.fullscreenElement, close: () => setFull(null) },
  { key: 'S8', name: '絵文字の部品（編集の欄）', open: editPicker, shown: dialog('絵文字を選ぶ') },
]
const none: Cover = { key: 'S0', name: '何も開いていない', open: async () => {}, shown: () => null }

const reads = (s: Scene) => s.mw.w.reads(CONV)
const arrive = (s: Scene, seq: number, who = jiro) => {
  s.mw.w.msgs[CONV] = [...(s.mw.w.msgs[CONV] ?? []), mk(seq, who)]
  push(notice(seq, CONV))
}
const drawn = (seq: number) => screen.findByText(new RegExp(`本文${seq}(?!\\d)`))

// 会話 random から secret へ移った所（「戻る」で random へ戻れる）で、重なるものを開く。
async function start(c: Cover, before?: (s: Scene) => void): Promise<Scene> {
  const s = begin(['/w/3/c/8', `/w/3/c/${CONV}`], { narrow: false, index: 1, prepare: (mw) => { prepare(mw) } })
  before?.(s)
  await drawn(5)
  await connect()
  await waitFor(() => expect(s.mw.w.count(new RegExp(`POST ${READ}`))).toBeGreaterThan(0))
  await settle(60)
  await c.open(s)
  if (c !== none) await waitFor(() => expect(c.shown()).not.toBeNull())
  await settle(20)
  return s
}
async function close(c: Cover) {
  if (c.close !== undefined) c.close()
  else fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  await waitFor(() => expect(c.shown()).toBeNull())
  await settle(30)
}
const lineBefore = (seq: number) => {
  const line = unreadLines()
  expect(line).toHaveLength(1)
  const rows = [...document.querySelectorAll('[role="separator"], .msg-body')].map((e) => e.textContent)
  expect(rows[rows.indexOf('ここから未読') + 1]).toContain(`本文${seq}`)
}

type Ev = { key: string; name: string; run: (c: Cover) => Promise<void> }
const open = (c: Cover) => c !== none
const events: Ev[] = [
  { key: 'E1', name: 'ほかの人の新着が届く', run: async (c) => {
    const s = await start(c); arrive(s, 6); await drawn(6); await settle(80)
    if (open(c)) { expect(reads(s)).toEqual([5]); lineBefore(6); expect(c.shown()).not.toBeNull() } else { expect(reads(s)).toEqual([5, 6]); expect(unreadLines()).toHaveLength(0) }
  } },
  { key: 'E2', name: '新着のあと閉じる（何も開いていない時は Esc を押すだけ）', run: async (c) => {
    const s = await start(c); arrive(s, 6); await drawn(6); await settle(60); await close(c)
    await waitFor(() => expect(reads(s)).toEqual([5, 6])); if (open(c)) lineBefore(6); else expect(unreadLines()).toHaveLength(0)
    arrive(s, 7); await waitFor(() => expect(reads(s)).toEqual([5, 6, 7]))
  } },
  { key: 'E3', name: '何も届かないまま閉じる', run: async (c) => {
    const s = await start(c); await close(c); await settle(60); expect(reads(s)).toEqual([5]); expect(unreadLines()).toHaveLength(0)
  } },
  { key: 'E4', name: '新着のあと「戻る」でほかの会話へ', run: async (c) => {
    const s = await start(c); arrive(s, 6); await drawn(6); await settle(60)
    await browserBack(); await waitFor(() => expect(s.mw.w.reads(8).length).toBeGreaterThan(0)); await settle(60)
    expect(reads(s)).toEqual(open(c) ? [5] : [5, 6]); expect(c.shown()).toBeNull()
  } },
  { key: 'E5', name: '窓のフォーカスが外れて戻る', run: async (c) => {
    const s = await start(c); watch.focus = false; act(() => void window.dispatchEvent(new Event('blur')))
    arrive(s, 6); await drawn(6); await settle(40); gainFocus(); await settle(60)
    expect(reads(s)).toEqual(open(c) ? [5] : [5, 6]); lineBefore(6)
  } },
  { key: 'E6', name: 'タブが隠れて見える', run: async (c) => {
    const s = await start(c); watch.visible = false; act(() => void document.dispatchEvent(new Event('visibilitychange')))
    arrive(s, 6); await drawn(6); await settle(40); becomeVisible(); await settle(60)
    expect(reads(s)).toEqual(open(c) ? [5] : [5, 6]); lineBefore(6)
  } },
  { key: 'E7', name: '線が切れてつなぎ直す（その間の新着を取り直す）', run: async (c) => {
    const s = await start(c); const n = FakeWebSocket.instances.length
    act(() => lastSocket().serverClose(1006))
    s.mw.w.msgs[CONV] = [...(s.mw.w.msgs[CONV] ?? []), mk(6, jiro)]
    act(() => void window.dispatchEvent(new Event('online')))
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(n))
    act(() => lastSocket().serverHello()); await drawn(6); await settle(80)
    expect(reads(s)).toEqual(open(c) ? [5] : [5, 6]); expect(unreadLines()).toHaveLength(open(c) ? 1 : 0)
  } },
  { key: 'E8', name: '送れなかった既読の、送り直しの時が来る', run: async (c) => {
    const s = await start(c, (x) => { x.mw.w.readHandler = () => json(500, { code: 'internal', message: 'x' }) })
    const n = reads(s).length; s.mw.w.readHandler = null
    // 失敗のあと 2 秒（次の失敗なら 4 秒）あけて送り直す（F-41）。
    if (!open(c)) { await waitFor(() => expect(reads(s).length).toBeGreaterThan(n), { timeout: 6000 }); return }
    await settle(2300); expect(reads(s)).toHaveLength(n); await close(c); await waitFor(() => expect(reads(s)).toHaveLength(n + 1), { timeout: 6000 })
  } },
  { key: 'E9', name: '新着のあと、一番下で scroll の出来事が来る', run: async (c) => {
    const s = await start(c); arrive(s, 6); await drawn(6); scrollPane('bottom'); await settle(60); expect(reads(s)).toEqual(open(c) ? [5] : [5, 6])
  } },
  { key: 'E10', name: '返信・編集の知らせで番号だけ進む', run: async (c) => {
    const s = await start(c); s.mw.w.lastSeqAfter = 6; s.mw.w.lastSeqChanges = 6
    push({ type: 'message_changed', workspace_id: 3, conversation_id: CONV, change: 1 }); await settle(150)
    expect(reads(s)).toEqual(open(c) ? [5] : [5, 6]); expect(unreadLines()).toHaveLength(0)
  } },
  { key: 'E11', name: '自分の別のタブで書いた文が届く', run: async (c) => {
    const s = await start(c); arrive(s, 6, me); await drawn(6); await settle(60)
    expect(reads(s)).toEqual(open(c) ? [5] : [5, 6]); expect(unreadLines()).toHaveLength(0)
  } },
  { key: 'E12', name: '新着が続けて届いてから閉じる', run: async (c) => {
    const s = await start(c); arrive(s, 6); await drawn(6); arrive(s, 7); await drawn(7); arrive(s, 8, saburo); await drawn(8); await settle(60)
    if (!open(c)) { expect(Math.max(...reads(s))).toBe(8); expect(unreadLines()).toHaveLength(0); return }
    expect(reads(s)).toEqual([5]); lineBefore(6); await close(c); await waitFor(() => expect(reads(s)).toEqual([5, 8])); lineBefore(6)
  } },
  { key: 'E13', name: '新着のあとログインが切れる', run: async (c) => {
    const s = await start(c); arrive(s, 6); await drawn(6); await settle(60); s.mw.expireLogin()
    push({ type: 'channels', workspace_id: 3 }); await screen.findByRole('button', { name: 'ログイン' }); await settle(40)
    expect(reads(s)).toEqual(open(c) ? [5] : [5, 6]); expect(c.shown()).toBeNull()
  } },
  { key: 'E14', name: '幅がスマホの幅に変わったあと新着', run: async (c) => {
    const s = await start(c); await s.vp.setNarrow(true); await settle(40)
    const still = c.shown() !== null; if (open(c)) expect(still).toBe(true)
    arrive(s, 6); await drawn(6); await settle(80); expect(reads(s)).toEqual(open(c) ? [5] : [5, 6])
  } },
  { key: 'E15', name: '新着のあと、同じ会話のまま画面ごと移る（スレッドが開く）', run: async (c) => {
    const s = await start(c); arrive(s, 6); await drawn(6); await settle(60); await pushTo(`/w/3/c/${CONV}?thread=1`); await settle(80)
    // 全画面だけは、動画が残るので続く。ほかは、移ると閉じる（U-05）。
    expect(c.shown() !== null).toBe(c.key === 'S7')
    if (c.shown() !== null) { expect(reads(s)).toEqual([5]); await close(c) }
    await waitFor(() => expect(reads(s)).toEqual([5, 6])); arrive(s, 7); await waitFor(() => expect(reads(s)).toEqual([5, 6, 7]))
  } },
  { key: 'E16', name: '閉じて、もう一度開いた時の新着', run: async (c) => {
    const s = await start(c); if (!open(c)) { arrive(s, 6); await close(c); arrive(s, 7); await waitFor(() => expect(Math.max(...reads(s))).toBe(7)); expect(unreadLines()).toHaveLength(0); return }
    arrive(s, 6); await drawn(6); await settle(40); await close(c); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
    await c.open(s); await waitFor(() => expect(c.shown()).not.toBeNull()); arrive(s, 7); await drawn(7); await settle(60)
    expect(reads(s)).toEqual([5, 6]); lineBefore(6); await close(c); await waitFor(() => expect(reads(s)).toEqual([5, 6, 7])); lineBefore(6)
  } },
]
// 本人が閉じたのではない理由で、重なるものが消えうる出来事（ほかの人・自分の別のタブ）。target は、その部品が相手にしているメッセージ（相手のない部品は 4 番を消す）。
const target: Record<string, number> = { S1: 5, S4: 4, S6: 4, S7: 3, S8: 4 }
const outside: { key: string; name: string; end: 'here' | 'away'; run: (s: Scene, c: Cover) => void }[] = [
  { key: 'K1', name: 'ほかの人・別のタブがメッセージを消した', end: 'here', run: (s, c) => {
    const m = (s.mw.w.msgs[CONV] ?? []).find((x) => x.seq === (target[c.key] ?? 4)) as ReturnType<typeof mk>
    s.mw.w.on(`GET /api/workspaces/3/conversations/${CONV}/messages?changed_after=0`, () => json(200, { messages: [{ ...m, body: '', attachments: [], deleted: true, change_seq: 1 }], has_more: false, last_change: 1, last_seq: 6 }))
    push({ type: 'message_changed', workspace_id: 3, conversation_id: CONV, change: 1 })
  } },
  { key: 'K2', name: 'ほかの人がチャンネルを削除した', end: 'away', run: (s) => s.mw.deleteChannelAndNotify(CONV) },
  { key: 'K3', name: '自分の別のタブでチャンネルを抜けた（名簿も読めなくなる）', end: 'away', run: (s) => {
    s.mw.w.channels = s.mw.w.channels.filter((x) => x.id !== CONV); s.mw.w.overrides[`GET /api/workspaces/3/conversations/${CONV}/messages`] = notFound404; membersGone = true
    push({ type: 'channels', workspace_id: 3 }); push({ type: 'members', workspace_id: 3 })
  } },
  { key: 'K4', name: 'ワークスペースからキックされた', end: 'away', run: (s) => { membersGone = true; s.mw.kickAndNotify() } },
]
// 残るはずのマス（ほかは、消えるはず）。
const stays = ['K1/S2', 'K1/S3', 'K1/S4', 'K1/S5', 'K2/S3', 'K3/S3']
let membersGone = false
afterEach(() => { membersGone = false })

describe('重なるもの × 出来事（docs/matrix-cover.md）', () => {
  for (const e of events) for (const c of [none, ...covers]) {
    it(`${e.name} × ${c.name}：/${e.key}/${c.key}`, () => e.run(c), 15000)
  }
})

describe('表 3：外からの理由で消える（docs/matrix-cover.md）', () => {
  for (const e of outside) for (const c of covers) {
    it(`${e.name} × ${c.name}：/${e.key}/${c.key}`, async () => {
      const s = await start(c); arrive(s, 6); await drawn(6); await settle(60); expect(reads(s)).toEqual([5]); expect(isCovered()).toBe(true)
      e.run(s, c); await settle(700)
      // どう消えても、数は「画面に出ているか」と同じ（I3）。まだ出ているなら、閉じて確かめる。
      const still = c.shown() !== null; expect(still).toBe(stays.includes(`${e.key}/${c.key}`)); expect(isCovered()).toBe(still)
      if (still) { expect(reads(s)).toEqual([5]); await close(c); expect(isCovered()).toBe(false) }
      if (e.end === 'here') { await waitFor(() => expect(reads(s)).toEqual([5, 6])); lineBefore(6); arrive(s, 7); await waitFor(() => expect(reads(s)).toEqual([5, 6, 7])) }
      else { expect(reads(s)).toEqual([5]); expect(document.querySelector('.msg-body')?.textContent ?? '').not.toContain('本文6') }
    }, 15000)
  }
})

describe('表 2：重なりの部品と、境目（docs/matrix-cover.md）', () => {
  it('「チャンネルから抜ける」の確かめ（行の中の形）は重ならない：開いていても、見えている新着は既読になる：/B1', async () => {
    const s = await start(none); await chooseLeave(s.user); await screen.findByText(/から抜けますか/)
    arrive(s, 6); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('@ の候補は重ねて出す：開いている間は既読にしない。閉じると既読になる：/B2', async () => {
    const s = await start(none); await s.user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '@'); await screen.findByRole('listbox', { name: 'メンションの候補' })
    arrive(s, 6); await drawn(6); await settle(80); expect(reads(s)).toEqual([5])
    await s.user.keyboard('{Escape}'); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('スレッドの列の絵文字の部品でも、横に見えている会話を既読にしない（どこから開いても 1 つの決まり）：/B3', async () => {
    const s = begin('/w/3/c/8?thread=2', { narrow: false }); await screen.findByText('返信2'); await connect()
    await waitFor(() => expect(s.mw.w.reads(8)).toEqual([4])); await settle(40)
    const buttons = screen.getAllByRole('button', { name: '絵文字を入れる' }); await s.user.click(buttons.at(-1) as HTMLElement); await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    s.mw.w.msgs[8] = [...(s.mw.w.msgs[8] ?? []), mk(6, jiro)]; push(notice(6, 8)); await drawn(6); await settle(80); expect(s.mw.w.reads(8)).toEqual([4])
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }); await waitFor(() => expect(s.mw.w.reads(8)).toEqual([4, 6]))
  })
  it('開いている間に上を読んでいた人：閉じても一番下でなければ既読にしない。一番下へ戻ると既読になる：/B4', async () => {
    const s = await start(none); scrollPane('up'); await covers[4].open(s); arrive(s, 6); await settle(80); await close(covers[4]); await settle(60)
    expect(reads(s)).toEqual([5]); scrollPane('bottom'); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('部品の外を押して閉じる：閉じたら既読になる：/B5', async () => {
    const s = await start(covers[4]); arrive(s, 6); await drawn(6); await settle(40); await s.user.click(screen.getByText('本文1'))
    await waitFor(() => expect(covers[4].shown()).toBeNull()); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('開く・閉じるを 3 回くり返しても、数が残らない：最後に閉じたあとの新着は、すぐ既読になる：/B6', async () => {
    const s = await start(none); for (let i = 0; i < 3; i += 1) for (const c of covers) { await c.open(s); await waitFor(() => expect(c.shown()).not.toBeNull()); await close(c) }
    arrive(s, 6); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  }, 30000)
  it('開いたままほかの会話へ移った：移った先の新着は、すぐ既読になる（前の画面の数が残らない）：/B7', async () => {
    const s = await start(covers[4]); await pushTo('/w/3/c/7'); await waitFor(() => expect(s.mw.w.reads(7)).toEqual([5])); await settle(30)
    s.mw.w.msgs[7] = [...(s.mw.w.msgs[7] ?? []), mk(6, jiro)]; push(notice(6, 7)); await waitFor(() => expect(s.mw.w.reads(7)).toEqual([5, 6]))
  })
  it('画像が外されて幕が勝手に消えた（編集）：消えたら既読になる：/B8', async () => {
    const s = await start(covers[0]); arrive(s, 6); await drawn(6); await settle(40); expect(reads(s)).toEqual([5])
    const list = s.mw.w.msgs[CONV] ?? []; const m = list.find((x) => x.seq === 5) as ReturnType<typeof mk> & { attachments: unknown[] }
    s.mw.w.on(`GET /api/workspaces/3/conversations/${CONV}/messages?changed_after=0`, () => json(200, { messages: [{ ...m, attachments: [], edited_at: m.created_at, change_seq: 1 }], has_more: false, last_change: 1, last_seq: 6 }))
    push({ type: 'message_changed', workspace_id: 3, conversation_id: CONV, change: 1 })
    await waitFor(() => expect(covers[0].shown()).toBeNull()); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('削除を確かめて消し、窓が閉じた：閉じたら既読になる：/B9', async () => {
    const s = await start(covers[3]); arrive(s, 6); await drawn(6); await settle(600)
    const list = s.mw.w.msgs[CONV] ?? []; s.mw.w.on(`POST /api/workspaces/3/conversations/${CONV}/messages/4/delete`, () => json(200, { message: { ...list[3], body: '', deleted: true, change_seq: 1 } }))
    expect(reads(s)).toEqual([5]); await s.user.click(screen.getByRole('button', { name: '削除する' })); await waitFor(() => expect(covers[3].shown()).toBeNull()); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('描いた時は見ていて、既読を送る前に重なるものを開いた：既読にせず、その時に線を引く（Q-463）：/B13', async () => {
    const s = await start(none); let asked = 0
    // 描いたあとの線の決め（1 回目）では見ていて、既読の確かめ（2 回目）の時だけ見ていないと答える（unread.read.test.tsx の L6c と同じ形）。
    vi.mocked(document.hasFocus).mockImplementation(() => { if (document.body.textContent?.includes('本文6') === true) { asked += 1; if (asked === 2) return false } return watch.focus })
    arrive(s, 6); await drawn(6); await settle(60); expect(unreadLines()).toHaveLength(0); expect(reads(s)).toEqual([5])
    act(() => { (screen.getByRole('button', { name: '絵文字を入れる' })).click() }); await waitFor(() => expect(covers[4].shown()).not.toBeNull()); await settle(60)
    expect(reads(s)).toEqual([5]); lineBefore(6)
  })
  it('スマホの幅のスレッドで絵文字の部品を開いたまま広げた（隠れていた会話が出る）：開いている間は既読にしない。閉じたら既読になる：/B15', async () => {
    const s = begin('/w/3/c/8?thread=2', { narrow: true }); await screen.findByText('返信2'); await connect(); await settle(60)
    await s.user.click(screen.getAllByRole('button', { name: '絵文字を入れる' }).at(-1) as HTMLElement); await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    s.mw.w.msgs[8] = [...(s.mw.w.msgs[8] ?? []), mk(6, jiro)]; push(notice(6, 8)); await settle(80)
    await s.vp.setNarrow(false); await settle(100); expect(screen.getByText('本文6')).toBeVisible(); expect(s.mw.w.reads(8)).toEqual([])
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }); await waitFor(() => expect(s.mw.w.reads(8)).toEqual([6]))
  })
  it('会話を読み込んでいる間に「DM を始める」を開いた：読み込めても既読にせず、線は「どこまで読んだか」のあとに出る。閉じたら既読になる：/B16', async () => {
    let hold: { release: () => void } | null = null
    const s = begin(`/w/3/c/${CONV}`, { narrow: false, prepare: (mw) => { prepare(mw); mw.w.readSeq[CONV] = 3; hold = mw.holdMessages(CONV) } })
    await openDmDialog(s); (hold as { release: () => void } | null)?.release(); await drawn(5); await settle(80)
    expect(reads(s)).toEqual([]); lineBefore(5); await close(covers[2]); await waitFor(() => expect(reads(s)).toEqual([5]))
  })
  it('上を読んでいて新着を隠している人が部品を開いている間に、自分の別のタブの文が届いて全部描かれた：既読にしない：/B17', async () => {
    const s = await start(none); scrollPane('up'); arrive(s, 6); await settle(80); expect(screen.queryByText('本文6')).toBeNull()
    await covers[4].open(s); arrive(s, 7, me); await drawn(6); await settle(80); expect(reads(s)).toEqual([5])
    await close(covers[4]); await settle(60); expect(reads(s)).toEqual([5]); scrollPane('bottom'); await waitFor(() => expect(reads(s)).toEqual([5, 7]))
  })
  it('開いている間は、一覧の名前に未読の印が出る。閉じたらすぐ消える：/B18', async () => {
    const s = await start(covers[0]); const item = () => document.querySelector(`a[href="/w/3/c/${CONV}"]`)?.closest('li') as HTMLElement
    const plain = item().innerHTML; s.mw.w.unread = [uws(3, uc('channel', CONV, 1, 6))]; arrive(s, 6); await drawn(6)
    await waitFor(() => expect(item().innerHTML).not.toBe(plain)); await close(covers[0]); await waitFor(() => expect(item().textContent).not.toContain('未読'))
  })
  it('iPhone の全画面（document は何も知らせない）：始まったら既読にせず、終わったら既読になる：/B20', async () => {
    const s = await start(none); const v = document.querySelector('video') as HTMLVideoElement; act(() => void v.dispatchEvent(new Event('webkitbeginfullscreen')))
    arrive(s, 6); await drawn(6); await settle(80); expect(reads(s)).toEqual([5]); lineBefore(6)
    act(() => void v.dispatchEvent(new Event('webkitendfullscreen'))); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('iPhone の全画面のままほかの会話へ移った（終わりの知らせが来ない）：数が残らない：/B21', async () => {
    const s = await start(none); act(() => void document.querySelector('video')?.dispatchEvent(new Event('webkitbeginfullscreen'))); expect(isCovered()).toBe(true)
    await pushTo('/w/3/c/7'); await waitFor(() => expect(s.mw.w.reads(7)).toEqual([5])); expect(isCovered()).toBe(false)
  })
  for (const how of ['選ぶ', '同じボタンを押す', 'フォーカスが外へ出る']) for (const i of [4, 5, 7]) it(`絵文字の部品を閉じる（${how}） × ${covers[i].name}：閉じたら既読になる：/B22`, async () => {
    const s = await start(covers[i]); arrive(s, 6); await drawn(6); await settle(60); expect(reads(s)).toEqual([5])
    if (how === '選ぶ') await s.user.click(await waitFor(() => { const e = document.querySelector('.emoji-cell'); expect(e).not.toBeNull(); return e as HTMLElement }))
    else if (how === '同じボタンを押す') await s.user.click(document.querySelector('[aria-expanded="true"]') as HTMLElement)
    else act(() => screen.getByRole('textbox', { name: 'メッセージ' }).focus())
    await waitFor(() => expect(covers[i].shown()).toBeNull()); await waitFor(() => expect(Math.max(...reads(s))).toBe(6)); lineBefore(6); expect(isCovered()).toBe(false)
  })
  // 指を置いた瞬間に部品は消えるが、閉じてから 1 秒は「見ていない」（Q-707）。
  for (const i of [4, 5, 7]) it(`部品を開いたまま、一覧のほかの会話を押して離れた × ${covers[i].name}：前の会話は未読のまま：/B25`, async () => {
    const s = await start(covers[i]); arrive(s, 6); await drawn(6); await settle(60); expect(reads(s)).toEqual([5])
    await s.user.click(document.querySelector('a[href="/w/3/c/8"]') as HTMLElement); await waitFor(() => expect(s.mw.w.reads(8).length).toBeGreaterThan(0)); await settle(1200)
    expect(reads(s)).toEqual([5]); expect(isCovered()).toBe(false)
  })
  it('部品を開いたまま、「メンバー」を押した（部品から窓へ入れかわる）：間で既読にしない：/B26', async () => {
    const s = await start(covers[4]); arrive(s, 6); await drawn(6); await settle(60); await covers[1].open(s); await waitFor(() => expect(covers[1].shown()).not.toBeNull()); await settle(80)
    expect(reads(s)).toEqual([5]); await close(covers[1]); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('スマホの幅で部品を開いたまま、「←」を押して一覧へ戻った：未読のまま：/B27', async () => {
    const s = begin(['/w/3', `/w/3/c/${CONV}`], { narrow: true, index: 1, prepare }); await drawn(5); await connect(); await waitFor(() => expect(reads(s)).toEqual([5])); await settle(40)
    await covers[4].open(s); await waitFor(() => expect(covers[4].shown()).not.toBeNull()); arrive(s, 6); await drawn(6); await settle(60)
    await s.user.click(screen.getByRole('button', { name: /戻る/ })); await waitFor(() => expect(screen.queryByText('本文6')).toBeNull()); await settle(1200); expect(reads(s)).toEqual([5]); expect(isCovered()).toBe(false)
  })
  it('閉じてから、移り終わるまでに 0.5 秒かかった（本物の「戻る」は、あとから届く）：前の会話は未読のまま：/B30', async () => {
    const s = await start(covers[4]); arrive(s, 6); await drawn(6); await settle(60)
    fireEvent.pointerDown(document.querySelector('a[href="/w/3/c/8"]') as HTMLElement); await waitFor(() => expect(covers[4].shown()).toBeNull())
    await settle(500); expect(reads(s)).toEqual([5]); await browserBack(); await waitFor(() => expect(s.mw.w.reads(8).length).toBeGreaterThan(0)); await settle(1200); expect(reads(s)).toEqual([5])
  })
  it('閉じて 1 秒たつ前に、また開いた：既読にしない。閉じ直して 1 秒で既読になる：/B31', async () => {
    const s = await start(covers[4]); arrive(s, 6); await drawn(6); await settle(60); await close(covers[4]); await settle(400)
    await covers[4].open(s); await waitFor(() => expect(covers[4].shown()).not.toBeNull()); await settle(1300); expect(reads(s)).toEqual([5])
    await close(covers[4]); await settle(300); expect(reads(s)).toEqual([5]); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
  it('部品の外に指を置いて閉じ、どこへも移らなかった：1 秒は未読のまま、そのあと既読になる：/B28', async () => {
    const s = await start(covers[4]); arrive(s, 6); await drawn(6); await settle(60); const at = screen.getByText('本文1')
    fireEvent.pointerDown(at); await waitFor(() => expect(covers[4].shown()).toBeNull()); await settle(400); expect(reads(s)).toEqual([5]); lineBefore(6)
    fireEvent.pointerUp(at); await waitFor(() => expect(reads(s)).toEqual([5, 6])); lineBefore(6)
  })
  it('閉じて 1 秒たつ前に、次の新着が届いた・窓にフォーカスが戻った：まだ既読にしない。1 秒たったらまとめて既読になる：/B32', async () => {
    const s = await start(covers[4]); arrive(s, 6); await drawn(6); await settle(60); await close(covers[4])
    arrive(s, 7); await drawn(7); gainFocus(); await settle(200); expect(reads(s)).toEqual([5])
    await waitFor(() => expect(reads(s)).toEqual([5, 7])); lineBefore(6)
  })
  it('のぞいている人（入っていない）：開いている間は送らず、線も引かない。閉じたら送る：/B23', async () => {
    const s = begin(['/w/3/c/10'], { narrow: false, prepare: (mw) => { prepare(mw); mw.w.msgs[10] = [mk(1, jiro)] } }); await drawn(1); await connect(); await settle(80)
    const n = s.mw.w.reads(10).length; await covers[2].open(s); s.mw.w.msgs[10] = [mk(1, jiro), mk(2, jiro)]; push(notice(2, 10)); await drawn(2); await settle(80)
    expect(s.mw.w.reads(10)).toHaveLength(n); expect(unreadLines()).toHaveLength(0); await close(covers[2]); await waitFor(() => expect(s.mw.w.reads(10).at(-1)).toBe(2))
  })
  it('開いている間に、ほかの人が新着を消した：既読にせず、消えた文のための線は残さない：/B19', async () => {
    const s = await start(covers[4]); arrive(s, 6); await drawn(6); await settle(40); lineBefore(6)
    const gone = { ...mk(6, jiro), body: '', deleted: true, change_seq: 1 }
    s.mw.w.on(`GET /api/workspaces/3/conversations/${CONV}/messages?changed_after=0`, () => json(200, { messages: [gone], has_more: false, last_change: 1, last_seq: 6 }))
    push({ type: 'message_changed', workspace_id: 3, conversation_id: CONV, change: 1 }); await waitFor(() => expect(screen.queryByText('本文6')).toBeNull()); await settle(40)
    expect(reads(s)).toEqual([5]); expect(unreadLines()).toHaveLength(0); await close(covers[4]); await waitFor(() => expect(reads(s)).toEqual([5, 6]))
  })
})

// 順番を混ぜる：種ごとに同じ並び。毎回、守る決まりを確かめる。
describe('順番を混ぜる', () => {
  const run = async (seed: number) => {
    let x = seed * 7919 + 13; const rnd = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * n) }
    const s = await start(none); let seq = 5, now: Cover | null = null, noImage = false
    for (let i = 0; i < 14; i += 1) {
      const before = reads(s).length, wasOpen = now !== null, blind = !watch.focus || !watch.visible
      const k = rnd(9)
      if (k <= 1) { seq += 1; arrive(s, seq); await drawn(seq); await settle(40) }
      else if (k === 2 && now === null) { now = covers[rnd(covers.length)]; if (noImage && now.key === 'S1') now = covers[4]; await now.open(s); const c = now; await waitFor(() => expect(c.shown()).not.toBeNull()) }
      else if (k === 3 && now !== null) { await close(now); now = null }
      else if (k === 4) { watch.focus = false; act(() => void window.dispatchEvent(new Event('blur'))) }
      else if (k === 5) gainFocus()
      else if (k === 6) { if (watch.visible) { watch.visible = false; act(() => void document.dispatchEvent(new Event('visibilitychange'))) } else becomeVisible() }
      else if (k === 7) act(() => lastSocket().serverSend({ type: 'resync' }))
      else if (k === 8 && now !== null && now.key === 'S1') { // ほかの人が画像を外した＝勝手に消える
        const m = (s.mw.w.msgs[CONV] ?? []).find((x) => x.seq === 5) as ReturnType<typeof mk>
        s.mw.w.on(`GET /api/workspaces/3/conversations/${CONV}/messages?changed_after=0`, () => json(200, { messages: [{ ...m, attachments: [], edited_at: m.created_at, change_seq: 1 }], has_more: false, last_change: 1, last_seq: seq }))
        push({ type: 'message_changed', workspace_id: 3, conversation_id: CONV, change: 1 }); await waitFor(() => expect(covers[0].shown()).toBeNull()); now = null; noImage = true
      }
      await settle(25)
      expect(isCovered()).toBe(now !== null)
      expect(unreadLines().length).toBeLessThanOrEqual(1)
      // 開いたまま（始めも終わりも開いている）なら、既読は 1 つも増えない。
      if (wasOpen && now !== null) expect(reads(s).length).toBe(before)
      if (blind && (!watch.focus || !watch.visible)) expect(reads(s).length).toBe(before)
      // 見ている（何も開いていない・フォーカスがある）なら、届いた分は全部既読になっている。
      if (now === null && watch.focus && watch.visible) await waitFor(() => expect(Math.max(...reads(s))).toBe(seq))
    }
  }
  for (let seed = 1; seed <= Number(process.env.SEEDS ?? 12); seed += 1) it(`種 ${seed}`, () => run(seed), 20000)
})
