import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { markAutoJoin } from './lib/invite.ts'
import { DONE, E0, expectNoFrame, expectTexts, failWith, fullMsg, innermostRow, inPlaceText, memberList, noContent, noticeTexts, ONCE, open, OPS, ORDERS, OUT, OWN_TEXT, OWNER, pressConfirmOk, REASON_A, REASON_B, SETTINGS_HANDLERS, settle, startAndLeave, TOKEN, type Pending, type Run, type S } from './test/awayOps.tsx'
import { currentLocation, json, pending } from './test/helpers.tsx'
import { connect, jiro, mk, openDmDialog, push, pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'
import { findThreadColumn } from './test/threadWorld.tsx'

// 同じことを 2 回頼み、返事が前後して届いたときの「画面の中の赤い文」（画面設計書 4.8・L-184）の組み合わせのテスト。
// 表は docs/matrix-inline-failure.md。名前の終わりの /G1/O1・/T1/O1・/N1 が、表の行と列。
// 1 は先に頼んだもの、2 はあとに頼んだもの。2 の返事は、画面にいる間に届く。
// 赤い文だけを動かすテストは inlineModel.matrix.test.tsx。
setupMobileSuite()

// 画面の中の赤い文（共通の枠の中のものは除く）。
const reds = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll('[role="alert"]'))
    .filter((a) => a.closest('.away-notices') === null)
    .map((a) => a.textContent ?? '')

// 成功したときに、サーバーの様子も変える（一覧の読み直しで、本物と同じ中身が返るように）。
const EFFECT: Record<string, (s: S) => void | Promise<void>> = {
  ログイン: (s) => void (s.mw.loggedIn = true),
  // 本物のサーバーは、返事より先に members の知らせを送る。譲った人の設定の画面は「オーナーではない」に替わる（Q-87）。
  オーナーを譲る: async (s) => {
    s.mw.owner = false
    s.on('GET /api/workspaces/3/members', () => json(200, { members: memberList.map((m) => ({ ...m, is_owner: m.id === 2 })) }))
    await act(async () => { push({ type: 'members', workspace_id: 3 }) })
    await settleFor(300)
  },
  チャンネルから抜ける: (s) => void Object.assign(s.mw.w.channels.find((c) => c.id === 8) as object, { joined: false }),
  チャンネルに入る: (s) => void Object.assign(s.mw.w.channels.find((c) => c.id === 10) as object, { joined: true }),
  招待リンクを無効にする: (s) => s.on('GET /api/workspaces/3/invites', () => json(200, { invites: [] })),
  ワークスペースをやめる: (s) => void s.mw.w.workspaces.splice(0, 9, { id: 3, name: '開発チーム', is_owner: false }),
}
// 1 が成功すると、赤い文の場所ごと消えるもの。文は消えず、枠へ移る（L-191 の T2・T7。前は、先に出ていた文は場所と一緒に消えた）。
// 「招待リンクを無効にする」は、行が消えても文は行の外にあるので残る（L-191 の問 3。前は、行と一緒に消していた）。
const VANISHES = ['チャンネルに入る', 'オーナーを譲る']

async function answer(r: Run, p: Pending, name: string, what: 'ok' | 'ng', reason: string): Promise<void> {
  if (what === 'ok') await EFFECT[name]?.(r.s)
  await settle(p, r, what, reason)
  await settleFor(60)
}

describe('1 を頼んで離れ、戻って 2 を頼み、画面にいる間に返事が届く', () => {
  OPS.forEach((op, k) => {
    // 返事を待つ間は 2 回目を頼めないもの（awayOrder.matrix で、押しても送らないことを確かめている）。
    if (ONCE[op.name] !== undefined) return
    for (const [col, label, order, away] of ORDERS) {
      it(`${op.name}：${label} /G${k + 1}/${col}`, async () => {
        const r = await op.make()
        const home = currentLocation()
        if (op.name === 'オーナーを譲る') connect()
        await startAndLeave(r)
        const p2 = pending()
        r.s.on(r.key, p2.handler)
        // 自分の画面では、プロフィールの読み込みも答える（読めない時の赤い文を混ぜない）。
        r.s.on('GET /api/me/profile', () => json(200, { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 }))
        await pushTo(home)
        await settleFor(60)
        await r.start()
        await waitFor(() => expect(r.s.count(r.key)).toBe(2))
        for (const [who, what] of order) await answer(r, who === 1 ? r.p : p2, op.name, what, who === 1 ? REASON_A : REASON_B)
        const success = away === null || away.endsWith(DONE)
        // 成功すると画面が替わるもの（ログアウトなど）と、赤い文の場所ごと消えるものは、1 が成功したら、画面の中には何も出ない。
        const moved = away !== null && away.endsWith(DONE) && VANISHES.includes(op.name)
        const none = away === null || moved || (away.endsWith(DONE) && OUT.includes(op.name))
        const own = OWN_TEXT.includes(op.name)
        // リアクションの失敗は、画面にいても枠だけに出す（L-203 の Q-938）。
        const framed = op.name.startsWith('リアクション')
        await waitFor(() => expect(reds()).toEqual(none || framed ? [] : [own ? away : inPlaceText(r.text(away))]))
        // 2 とも失敗したら、あとに頼んだ 2 の文だけ（L-191 の T1・T3。1 つの頼みに文は 1 つ。前は、1 の文が枠にも出た）。
        // 自分の文で出すもの（決 13）は、今までどおり、1 の失敗が枠に出る。
        if (moved) await expectTexts([r.text(REASON_B + DONE)])
        else if (framed && away !== null) await expectTexts([r.text(away)])
        else if (own && !success) await expectTexts([r.text(REASON_A)])
        else await expectNoFrame()
        // ログアウト・ログイン・登録は、できたら画面が替わる。
        if (OUT.includes(op.name) && success) expect(currentLocation()).not.toBe(home)
      }, 15000)
    }
  })
})

// ---- 同じ画面の 2 つの場所（離れなくても、2 回頼める） ----

type Two = { s: S; key: string; press1: () => Promise<void>; press2: () => Promise<void>; ok: () => Response; effect?: () => void; at1: () => ParentNode; at2: () => ParentNode }
const THREAD = { pathname: '/w/3/c/8', search: '?thread=2' }
const mainColumn = () => screen.getByRole('region', { name: '会話のメッセージ' })
const PARENT = { ...mk(2, jiro), reply_count: 2, last_reply_at: new Date().toISOString(), body: '親の文' }
const thumb = (mine: boolean) => [{ emoji: '👍', count: 1, mine, users: [mine ? { id: 1, display_name: '山田 太郎' } : { id: 2, display_name: '鈴木 次郎' }] }]
const press = async (s: S, root: HTMLElement) => s.user.click(await within(root).findByRole('button', { name: /^👍/ }))

// 本流とスレッドの親に、同じメッセージのリアクションが出ている。
async function twoReactions(mine: boolean, narrow = false): Promise<Two> {
  const s = open(THREAD, {
    narrow,
    prepare: (mw) => {
      const parent = { ...PARENT, reactions: thumb(mine) } as never
      mw.w.msgs[8] = [parent]
      if (mw.w.thread !== null) mw.w.thread.parent = parent
    },
  })
  const thread = await findThreadColumn()
  await within(thread).findByRole('button', { name: /^👍/ })
  return {
    s,
    key: `POST /api/workspaces/3/conversations/8/messages/2/reactions/${mine ? 'remove' : 'add'}`,
    press1: () => press(s, mainColumn()),
    press2: () => press(s, thread),
    ok: () => json(200, { message: fullMsg({ ...PARENT, change_seq: 5, reactions: mine ? [] : [{ emoji: '👍', count: 2, mine: true, users: [{ id: 2, display_name: '鈴木 次郎' }, { id: 1, display_name: '山田 太郎' }] }] }), changed: true }),
    at1: mainColumn,
    at2: () => thread,
  }
}
const TWO: [string, string, () => Promise<Two>][] = [
  ['T1', 'リアクション（付ける）：本流で 1、スレッドの親で 2', () => twoReactions(false)],
  ['T2', 'リアクション（外す）：本流で 1、スレッドの親で 2', () => twoReactions(true)],
  [
    'T3',
    'チャンネルに入る：本流の「参加する」で 1、スレッドの「参加する」で 2',
    async () => {
      const s = open({ pathname: '/w/3/c/10', search: '?thread=2' }, { prepare: (mw) => { mw.w.msgs[10] = [PARENT as never] } })
      const thread = await findThreadColumn()
      await waitFor(() => expect(screen.getAllByRole('button', { name: '参加する' })).toHaveLength(2))
      const box2 = within(thread).getByRole('button', { name: '参加する' }).closest('.join-box') as HTMLElement
      const box1 = screen.getAllByRole('button', { name: '参加する' }).map((b) => b.closest('.join-box') as HTMLElement).find((b) => b !== box2) as HTMLElement
      const click = (box: HTMLElement) => s.user.click(within(box).getByRole('button', { name: '参加する' }))
      return { s, key: 'POST /api/workspaces/3/conversations/10/join', press1: () => click(box1), press2: () => click(box2), ok: noContent, effect: () => EFFECT['チャンネルに入る']?.(s), at1: () => box1, at2: () => box2 }
    },
  ],
]
async function pressBoth(t: Two): Promise<[Pending, Pending]> {
  const p1 = pending()
  t.s.on(t.key, p1.handler)
  await t.press1()
  await waitFor(() => expect(t.s.count(t.key)).toBe(1))
  const p2 = pending()
  t.s.on(t.key, p2.handler)
  await t.press2()
  await waitFor(() => expect(t.s.count(t.key)).toBe(2))
  return [p1, p2]
}
const reply = async (t: Two, p: Pending, what: 'ok' | 'ng', reason: string) => {
  if (what === 'ok') t.effect?.()
  await act(async () => { p.resolve(what === 'ok' ? t.ok() : failWith(reason)) })
  await settleFor(60)
}
describe('同じ画面の 2 つの場所で、続けて頼む', () => {
  for (const [row, name, make] of TWO)
    for (const [col, label, order, away] of ORDERS)
      it(`${name}：${label} /${row}/${col}`, async () => {
        const t = await make()
        const ps = await pressBoth(t)
        for (const [who, what] of order) await reply(t, ps[who - 1] as Pending, what, who === 1 ? REASON_A : REASON_B)
        // 同じ頼みの場所が 2 つ見えているので、両方に同じ文が出る（L-191 の T9。前は、押した場所ごとに別の文だった）。
        const head = { T1: '👍 を付けられませんでした。', T2: '👍 を外せませんでした。', T3: '#lounge に入れませんでした。' }[row] ?? ''
        // リアクションは、画面の中には出さず、枠に 1 つ（L-203 の Q-938）。
        const framed = away !== null && row !== 'T3'
        const gone = away !== null && away.endsWith(DONE) && row === 'T3'
        if (away === null || gone || framed) {
          await waitFor(() => expect(reds()).toEqual([]))
        } else {
          await waitFor(() => expect(reds(t.at2())).toEqual([head + away]))
          expect(reds(t.at1())).toEqual([head + away])
        }
        // 入れて「参加する」ごと消えたら、文は枠へ（T7）。
        if (framed) await expectTexts([`#random の ${head}${away}`])
        else if (gone) await expectTexts([head + (away ?? '')])
        else await expectNoFrame()
      }, 15000)
})

describe('そのほかの場面', () => {
  const opOf = (name: string) => OPS.find((o) => o.name === name) as (typeof OPS)[number]
  it('リアクション：本流で失敗が出たあと（重なっていない）、スレッドの親で押し直してできた：枠の文が消える /N1', async () => {
    const t = await twoReactions(false)
    const p1 = pending()
    t.s.on(t.key, p1.handler)
    await t.press1()
    await reply(t, p1, 'ng', REASON_A)
    // 同じ頼みの場所が 2 つ見えていても、枠に 1 つ（L-203 の Q-938）。
    await expectTexts([`#random の 👍 を付けられませんでした。${REASON_A}`])
    expect(reds()).toEqual([])
    const p2 = pending()
    t.s.on(t.key, p2.handler)
    await t.press2()
    await waitFor(() => expect(t.s.count(t.key)).toBe(2))
    // 頼み直しの始めに、前の文は消える（L-191 の T3）。
    expect(noticeTexts()).toEqual([])
    await reply(t, p2, 'ok', '')
    await expectNoFrame()
  }, 15000)
  it('リアクション：消えたあとに、もう一度押して失敗したら、また出る /N2', async () => {
    const t = await twoReactions(false)
    const [p1, p2] = await pressBoth(t)
    await reply(t, p1, 'ng', REASON_A)
    await reply(t, p2, 'ok', '')
    await expectNoFrame()
    const p3 = pending()
    const remove = t.key.replace('/add', '/remove')
    t.s.on(remove, p3.handler)
    await t.press1()
    await waitFor(() => expect(t.s.count(remove)).toBe(1))
    await reply(t, p3, 'ng', REASON_B)
    await expectTexts([`#random の 👍 を外せませんでした。${REASON_B}`])
    expect(reds()).toEqual([])
  }, 15000)
  it('リアクション：幅を狭めて本流が隠れている間に失敗（枠に 1 つ）→ スレッドの親でできた：消える /N3', async () => {
    const t = await twoReactions(false)
    const [p1, p2] = await pressBoth(t)
    await t.s.vp.setNarrow(true)
    await reply(t, p1, 'ng', REASON_A)
    await expectTexts([`#random の 👍 を付けられませんでした。${REASON_A}`])
    expect(reds()).toEqual([])
    await reply(t, p2, 'ok', '')
    await expectNoFrame()
    await t.s.vp.setNarrow(false)
    await waitFor(() => expect(reds()).toEqual([]))
  }, 15000)
  it('DM を始める：窓で頼んで閉じ、名前の札で頼む。札で失敗したあと、窓の分ができた：札の文に足す /N4', async () => {
    const s = open(E0)
    const key = 'POST /api/workspaces/3/dms'
    const p1 = pending()
    s.on(key, p1.handler)
    const dialog = await openDmDialog(s)
    await s.user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))
    await waitFor(() => expect(s.count(key)).toBe(1))
    await pushTo('/w/3/c/8')
    await pushTo(E0)
    const p2 = pending()
    s.on(key, p2.handler)
    await s.user.click((await screen.findAllByRole('button', { name: '鈴木 次郎さんの札を開く' }))[0] as HTMLElement)
    await s.user.click(await screen.findByRole('button', { name: 'メッセージを送る' }))
    await waitFor(() => expect(s.count(key)).toBe(2))
    await act(async () => { p2.resolve(failWith(REASON_B)) })
    const text = `鈴木 次郎（@jiro）さんとの DM を始められませんでした。${REASON_B}`
    await waitFor(() => expect(reds()).toEqual([text]))
    await act(async () => { p1.resolve(json(200, { conversation_id: 21 })) })
    await waitFor(() => expect(reds()).toEqual([text + DONE]))
    await expectNoFrame()
  }, 15000)
  it('招待リンクを無効にする：頼んで離れ、戻っただけの画面でも、できたら一覧から消える /N5', async () => {
    const r = await opOf('招待リンクを無効にする').make()
    const home = currentLocation()
    await startAndLeave(r)
    await pushTo(home)
    await screen.findByRole('button', { name: '無効にする' })
    await answer(r, r.p, '招待リンクを無効にする', 'ok', '')
    await waitFor(() => expect(screen.queryByRole('button', { name: '無効にする' })).toBeNull())
  }, 15000)
  it('ちがう相手の成功では、赤い文は変わらない（退出させる） /N6', async () => {
    const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
    const kick = async (name: string) => {
      await screen.findByText(/（\s*3 人\s*）/)
      await s.user.click(within(innermostRow(name)).getAllByRole('button', { name: '退出させる' })[0] as HTMLElement)
      await pressConfirmOk(s, `${name}さんを退出させますか？`)
    }
    const p1 = pending()
    s.on('POST /api/workspaces/3/members/5/kick', p1.handler)
    await kick('佐藤 三郎')
    await waitFor(() => expect(s.count('POST /api/workspaces/3/members/5/kick')).toBe(1))
    await pushTo(E0)
    await pushTo('/w/3/settings')
    s.on('POST /api/workspaces/3/members/2/kick', () => failWith(REASON_B))
    await kick('鈴木 次郎')
    const text = `鈴木 次郎（@jiro）さん を退出させられませんでした。${REASON_B}`
    await waitFor(() => expect(reds()).toEqual([text]))
    await act(async () => { p1.resolve(json(200, {})) })
    await settleFor(60)
    expect(reds()).toEqual([text])
    expect(noticeTexts()).toEqual([])
  }, 15000)
  it('招待から参加：1 を待つ間に戻ると、押さなくても 2 が送られる。2 が失敗 → 1 が成功：文を足す /N7', async () => {
    const r = await opOf('招待から参加').make()
    const home = currentLocation()
    await startAndLeave(r)
    markAutoJoin(TOKEN, 1)
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo(home)
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await settle(p2, r, 'ng', REASON_B)
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B))]))
    await settle(r.p, r, 'ok', '')
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B + DONE))]))
  }, 15000)
  it('メッセージの削除：文が足されたあとも、窓は「やめる」で閉じられ、もう一度押せばできる /N8', async () => {
    const r = await opOf('メッセージの削除').make()
    const home = currentLocation()
    await startAndLeave(r)
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo(home)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await settle(p2, r, 'ng', REASON_B)
    await settle(r.p, r, 'ok', '')
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B + DONE))]))
    await r.s.user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'やめる' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(reds()).toEqual([])
    // 窓を閉じても、文は消えずに枠へ移る（L-191 の T2・表 2 の L13/H1。前は、窓と一緒に消えた）。
    await expectTexts([r.text(REASON_B + DONE)])
    r.s.on(r.key, noContent)
    await r.start()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(reds()).toEqual([])
    await expectNoFrame()
  }, 15000)
  for (const col of ['O2', 'O4'])
    it(`プライベートチャンネルから抜ける：${col} /N16`, async () => {
      const s = open('/w/3/c/13')
      const key = 'POST /api/workspaces/3/conversations/13/leave'
      const start = async () => {
        await s.user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
        await settleFor(600)
        await pressConfirmOk(s, /#secret から抜けますか/)
      }
      const [p1, p2] = [pending(), pending()]
      s.on(key, p1.handler)
      await start()
      await waitFor(() => expect(s.count(key)).toBe(1))
      await pushTo(E0)
      s.on(key, p2.handler)
      await pushTo('/w/3/c/13')
      await start()
      await waitFor(() => expect(s.count(key)).toBe(2))
      const one = async () => {
        s.mw.w.channels = s.mw.w.channels.filter((c) => c.id !== 13)
        await act(async () => { p1.resolve(json(200, {})) })
        await settleFor(300)
      }
      const two = async () => { await act(async () => { p2.resolve(failWith(REASON_B)) }); await settleFor(60) }
      if (col === 'O2') { await one(); await two() } else { await two(); expect(reds()).toEqual([`#secret から抜けられませんでした。${REASON_B}`]); await one() }
      expect(screen.queryByRole('button', { name: 'チャンネルから抜ける' })).toBeNull()
      expect(reds()).toEqual([])
      // 出ていた文も、場所がなくなったら枠へ移る（L-191 の T7。前は、O4 では場所と一緒に消えた）。
      await expectTexts([`#secret から抜けられませんでした。${REASON_B}${DONE}`])
    }, 15000)
  it('招待リンクを無効にする：部品が残ったまま、同じ設定の画面の別の履歴へ移ったあとに、できた：一覧から消える /N17', async () => {
    const r = await opOf('招待リンクを無効にする').make()
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    const list = document.querySelector('.invite-list')
    await pushTo(currentLocation())
    await settleFor(60)
    expect(list).not.toBeNull()
    expect(document.querySelector('.invite-list')).toBe(list)
    await answer(r, r.p, '招待リンクを無効にする', 'ok', '')
    await waitFor(() => expect(screen.queryByRole('button', { name: '無効にする' })).toBeNull())
  }, 15000)
  it('オーナーを譲る：2 が失敗 → 1 が成功したが、知らせの線が切れている：画面は替わらず、文を足す /N18', async () => {
    const r = await opOf('オーナーを譲る').make()
    const home = currentLocation()
    await startAndLeave(r)
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo(home)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await settle(p2, r, 'ng', REASON_B)
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B))]))
    await settle(r.p, r, 'ok', '')
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B + DONE))]))
  }, 15000)
  it('メッセージの削除：文が足されたあと、窓を開いたまま、もう一度押せばできる /N8', async () => {
    const r = await opOf('メッセージの削除').make()
    const home = currentLocation()
    await startAndLeave(r)
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo(home)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await settle(p2, r, 'ng', REASON_B)
    await settle(r.p, r, 'ok', '')
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B + DONE))]))
    r.s.on(r.key, noContent)
    await r.s.user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(reds()).toEqual([])
  }, 15000)
  it('チャンネルに入る：本流で失敗 → スレッドの列でできたが、一覧の読み直しは届かない：箱は残っても、本流の赤い文は消える /N9', async () => {
    const t = await (TWO[2] as (typeof TWO)[number])[2]()
    const [p1, p2] = await pressBoth(t)
    await reply(t, p1, 'ng', REASON_A)
    expect(reds(t.at1())).toEqual([`#lounge に入れませんでした。${REASON_A}`])
    t.s.on('GET /api/workspaces/3', () => json(500, { code: 'internal', message: '' }))
    await act(async () => { p2.resolve(noContent()) })
    await waitFor(() => expect(reds(t.at1())).toEqual([]))
    expect(screen.getAllByRole('button', { name: '参加する' })).toHaveLength(2)
  }, 15000)
  it('招待リンクを無効にする：2 が失敗 → 1 が成功したが、一覧の読み直しは届かない：行は残り、文を足す /N10', async () => {
    const r = await opOf('招待リンクを無効にする').make()
    const home = currentLocation()
    await startAndLeave(r)
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo(home)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await settle(p2, r, 'ng', REASON_B)
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B))]))
    r.s.on('GET /api/workspaces/3/invites', () => json(500, { code: 'internal', message: '' }))
    await settle(r.p, r, 'ok', '')
    await waitFor(() => expect(reds()).toEqual([inPlaceText(r.text(REASON_B + DONE))]))
  }, 15000)
})
