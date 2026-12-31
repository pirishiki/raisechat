import { act, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { announceInvitesChanged } from './lib/invite.ts'
import { expectTexts, failWith, noticeTexts, OPS, startAndLeave } from './test/awayOps.tsx'
import { currentLocation, json, pending } from './test/helpers.tsx'
import { pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'

// 招待リンクを「無効にする」で「見つかりません」が返った時（L-184。表は docs/matrix-inline-failure.md の N21〜N26）。
// サーバーがこう返すのは、オーナーでなくなっていた時だけ（もう無効・期限切れのリンクには「できた」と返す。
// server/internal/invite/service.go の Revoke）。リンクはまだ使えるので、失敗として扱う。
setupMobileSuite()
const op = OPS.find((o) => o.name === '招待リンクを無効にする') as (typeof OPS)[number]
const LIST = 'GET /api/workspaces/3/invites'
const rows = () => screen.queryAllByRole('button', { name: '無効にする' }).length
const notFound = () => failWith('見つかりません', 404, 'not_found') // 文は writeNotFound（server/internal/httpapi/workspace.go）と同じ
const LOST = 'オーナーではなくなったため、この画面は使えません。'
const DONE = 'リンクを無効にしました。'
const HERE = '招待リンク（…bCdE）を無効にできませんでした。'
const NG = `『開発チーム』の${HERE}`
describe('招待リンクを無効にする：「見つかりません」が返った', () => {
  it('画面にいる：無効にしたとは言わず、「オーナーではなくなった」の画面に替わる /N21', async () => {
    const r = await op.make(); await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    const list = pending(); r.s.on(LIST, list.handler); r.s.mw.owner = false
    await act(async () => { r.p.resolve(notFound()) }); await settleFor(60)
    // 読み直しの答えを待つ間も、うその「無効にしました」を出さない。
    expect(screen.queryByText(DONE)).toBeNull()
    expect(screen.getByText(`${HERE}見つかりません`)).toBeInTheDocument()
    await act(async () => { list.resolve(notFound()) }); await settleFor(60)
    expect(screen.getByText(LOST)).toBeInTheDocument()
    expect(screen.queryByText(DONE)).toBeNull()
    // 文の場所（招待リンクのまとまり）がなくなったので、枠へ移る（L-191 の T9）。
    await expectTexts([`${NG}見つかりません`])
  }, 15000)
  for (const [id, order] of [['N22', '1 が失敗 → 2 が「見つかりません」'], ['N23', '2 が「見つかりません」 → 1 が失敗']] as const)
    it(`${order}：どちらもできていないので、あとに頼んだ 2 の失敗を枠に残す（L-191 の T3。1 つの頼みに文は 1 つ）/${id}`, async () => {
      const r = await op.make(); const home = currentLocation()
      await startAndLeave(r)
      const p2 = pending(); r.s.on(r.key, p2.handler)
      await pushTo(home); await r.start()
      await waitFor(() => expect(r.s.count(r.key)).toBe(2))
      r.s.on(LIST, notFound); r.s.mw.owner = false
      const one = async () => { await act(async () => { r.p.resolve(json(500, { code: 'internal', message: '' })) }); await settleFor(60) }
      const two = async () => { await act(async () => { p2.resolve(notFound()) }); await settleFor(60) }
      if (id === 'N22') { await one(); await two() } else { await two(); await one() }
      expect(noticeTexts()).toEqual([`${NG}見つかりません`])
      expect(screen.getByText(LOST)).toBeInTheDocument()
    }, 15000)
  for (const [id, left] of [['N24', false], ['N25', true]] as const)
    it(`${left ? '画面を離れて戻った' : '部品が残ったまま別の履歴へ移った'}あとに届いた：画面の中に出し（L-191 の T9。前は枠）、一覧からは消さない /${id}`, async () => {
      const r = await op.make(); const home = currentLocation()
      await r.start(); await waitFor(() => expect(r.s.count(r.key)).toBe(1))
      if (left) await pushTo('/w/3/c/7')
      await pushTo(home); await settleFor(60)
      await act(async () => { r.p.resolve(notFound()) }); await settleFor(100)
      expect(rows()).toBe(1)
      expect(screen.queryByText(DONE)).toBeNull()
      expect(screen.getByText(`${HERE}見つかりません`)).toBeInTheDocument()
      expect(noticeTexts()).toEqual([])
    }, 15000)
  it('ちがうワークスペースのリンクが変わった知らせでは、読み直さない /N26', async () => {
    const r = await op.make(); await settleFor(60)
    await screen.findAllByRole('button', { name: '無効にする' })
    const before = r.s.count(LIST)
    act(() => announceInvitesChanged(4)); await settleFor(60)
    expect(r.s.count(LIST) - before).toBe(0)
    act(() => announceInvitesChanged(3)); await settleFor(60)
    expect(r.s.count(LIST) - before).toBe(1)
  }, 15000)
})
