import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DONE, E0, expectNoFrame, expectTexts, failWith, fillLogin, fullMsg, noContent, open, OPS, REASON_B, type S } from './test/awayOps.tsx'
import { currentLocation, json, pending, returnToTab } from './test/helpers.tsx'
import { jiro, mk, openDmDialog, pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'
import { findThreadColumn } from './test/threadWorld.tsx'

// 画面は離れず、窓・名前の札・スレッドの列だけを閉じて開き直し、同じことをもう一度頼んだときの赤い文（L-184）。
// 表は docs/matrix-inline-failure.md の表 3。
setupMobileSuite()

const reds = () =>
  Array.from(document.querySelectorAll('[role="alert"]'))
    .filter((a) => a.closest('.away-notices') === null)
    .map((a) => a.textContent ?? '')

const DMS = 'POST /api/workspaces/3/dms'
const DM_TEXT = '鈴木 次郎（@jiro）さんとの DM を始められませんでした。'
const dmOk = () => json(200, { conversation_id: 21 })
const byCard = async (s: S) => {
  await s.user.click((await screen.findAllByRole('button', { name: '鈴木 次郎さんの札を開く' }))[0] as HTMLElement)
  await s.user.click(await screen.findByRole('button', { name: 'メッセージを送る' }))
}
const byDialog = async (s: S) => {
  const dialog = await openDmDialog(s)
  await s.user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))
}
const esc = (s: S) => s.user.keyboard('{Escape}')
// 返事を待つ間、札は Esc では閉じない（U-05 ①）。札の外を押すと閉じる。
const pressOutside = async (s: S) => {
  await s.user.click(screen.getByRole('region', { name: '会話のメッセージ' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'メッセージを送る' })).toBeNull())
}
const PARENT = { ...mk(2, jiro), reply_count: 2, last_reply_at: new Date().toISOString(), body: '親の文' }
const thumbs = (mine: boolean) => ({ emoji: '👍', count: mine ? 2 : 1, mine, users: [{ id: 2, display_name: '鈴木 次郎' }, ...(mine ? [{ id: 1, display_name: '山田 太郎' }] : [])] })

// text は、画面の中に出る文の頭（L-191 の T5。どの相手の・何が）。
type Case = { s: S; key: string; text: string; first: () => Promise<void>; close: () => Promise<void>; second: () => Promise<void>; ok: () => Response }
const CASES: [string, string, () => Promise<Case>][] = [
  ['N11', '名前の札で頼み、札を閉じ、同じ人の札を開き直して頼む', async () => {
    const s = open(E0)
    return { s, key: DMS, text: DM_TEXT, first: () => byCard(s), close: () => pressOutside(s), second: () => byCard(s), ok: dmOk }
  }],
  ['N12', '名前の札で頼み、札を閉じ、「DM を始める」の窓で頼む', async () => {
    const s = open(E0)
    return { s, key: DMS, text: DM_TEXT, first: () => byCard(s), close: () => pressOutside(s), second: () => byDialog(s), ok: dmOk }
  }],
  ['N13', 'メンバーの窓で招待し、窓を閉じ、開き直して同じ人を招待する', async () => {
    const r = await (OPS.find((o) => o.name === 'チャンネルに招待') as (typeof OPS)[number]).make()
    return { s: r.s, key: r.key, text: '佐藤 三郎（@saburo）さん を招待できませんでした。', first: r.start, close: () => esc(r.s), second: r.start, ok: noContent }
  }],
  ['N14', '「DM を始める」の窓で頼み、窓を閉じ、開き直して頼む', async () => {
    const s = open(E0)
    return { s, key: DMS, text: DM_TEXT, first: () => byDialog(s), close: () => esc(s), second: () => byDialog(s), ok: dmOk }
  }],
  ['N15', 'スレッドの親にリアクションを付け、列を閉じ、開き直して付ける', async () => {
    const s = open({ pathname: '/w/3/c/8', search: '?thread=2' }, {
      prepare: (mw) => {
        const parent = { ...PARENT, reactions: [thumbs(false)] } as never
        mw.w.msgs[8] = [parent]
        if (mw.w.thread !== null) mw.w.thread.parent = parent
      },
    })
    const press = async () => s.user.click(await within(await findThreadColumn()).findByRole('button', { name: /^👍/ }))
    return {
      s,
      key: 'POST /api/workspaces/3/conversations/8/messages/2/reactions/add',
      text: '👍 を付けられませんでした。',
      first: press,
      close: async () => {
        await s.user.click(screen.getByRole('button', { name: 'スレッドを閉じる' }))
        await waitFor(() => expect(screen.queryByRole('button', { name: 'スレッドを閉じる' })).toBeNull())
        await s.user.click(await screen.findByRole('button', { name: /返信 2 件|2 件の返信/ }))
      },
      second: press,
      ok: () => json(200, { message: fullMsg({ ...PARENT, change_seq: 5, reactions: [thumbs(true)] }), changed: true }),
    }
  }],
]

// 窓の中で頼んだ分は、窓の下の置き場に出る。N11（名前の札）と N15（リアクション）は、いつも上の枠（L-203 の K23・K24）。
const FRAMED: Record<string, string> = { N11: '', N15: '#random の ' }
const shows = (text: string) => waitFor(() => expect([...new Set(reds())]).toEqual([text]))
describe('画面は離れず、部品だけ閉じて開き直し、もう一度頼む', () => {
  for (const [id, name, make] of CASES)
    for (const order of ['1 が成功 → 2 が失敗', '2 が失敗 → 1 が成功'])
      it(`${name}：${order} /${id}`, async () => {
        const c = await make()
        const [p1, p2] = [pending(), pending()]
        c.s.on(c.key, p1.handler)
        await c.first()
        await waitFor(() => expect(c.s.count(c.key)).toBe(1))
        await c.close()
        c.s.on(c.key, p2.handler)
        await c.second()
        await waitFor(() => expect(c.s.count(c.key)).toBe(2))
        const one = async () => { await act(async () => { p1.resolve(c.ok()) }); await settleFor(60) }
        const two = async () => { await act(async () => { p2.resolve(failWith(REASON_B)) }); await settleFor(60) }
        const place = FRAMED[id]
        const shown = place !== undefined ? (text: string) => expectTexts([place + text]) : shows
        if (order.startsWith('1')) { await one(); await two() } else { await two(); await shown(c.text + REASON_B); await one() }
        await shown(c.text + REASON_B + DONE)
        if (place !== undefined) expect(reds()).toEqual([])
        else await expectNoFrame()
      }, 15000)
})

// 成功の覚えはログインごと（前の人の成功を、次の人に数えないため。枠と同じ）。同じ人でも、入り直したあとは足さない。
describe('1 の返事を待つ間にログアウトし、同じ人がログインし直して、2 を頼む', () => {
  {
    const name = '退出させる'
    it(`${name}：2 が失敗 → 1 が成功：2 の理由だけを出す /N19`, async () => {
      const r = await (OPS.find((o) => o.name === name) as (typeof OPS)[number]).make()
      const home = currentLocation()
      await r.start()
      await waitFor(() => expect(r.s.count(r.key)).toBe(1))
      await pushTo('/me')
      r.s.on('POST /api/logout', () => { r.s.mw.loggedIn = false; return noContent() })
      await r.s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
      await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
      await fillLogin(r.s)
      await r.s.user.click(screen.getByRole('button', { name: 'ログイン' }))
      await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
      await settleFor(80)
      const p2 = pending()
      r.s.on(r.key, p2.handler)
      await pushTo(home)
      await settleFor(100)
      await r.start()
      await waitFor(() => expect(r.s.count(r.key)).toBe(2))
      await act(async () => { p2.resolve(failWith(REASON_B)) })
      await expectTexts([r.text(REASON_B)])
      await act(async () => { r.p.resolve(r.ok()) })
      await settleFor(100)
      await expectTexts([r.text(REASON_B)])
      expect(reds()).toEqual([])
    }, 25000)
  }

  // 1 の結果が出るまでは、2 を頼めない（Q-1003）。だから、2 の失敗と 1 の成功が入れ替わる形は起きない。
  it('プロフィールの保存：保存の間は移れないので、ログイン切れで起こす。1 の結果が出るまで 2 は押せず、1 の成功は上の枠に出る /N20', async () => {
    const r = await (OPS.find((o) => o.name === 'プロフィールの保存') as (typeof OPS)[number]).make()
    const home = currentLocation()
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    r.s.mw.expireLogin()
    await returnToTab()
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await fillLogin(r.s)
    await r.s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await pushTo(home)
    await settleFor(100)
    const button = await screen.findByRole('button', { name: '保存しています…' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    await r.s.user.click(button)
    await settleFor(60)
    expect(r.s.count(r.key)).toBe(1)
    await act(async () => { r.p.resolve(r.ok()) })
    expect(await screen.findByText('プロフィールは保存されていました。')).toBeInTheDocument()
    expect(reds()).toEqual([])
  }, 25000)
})
