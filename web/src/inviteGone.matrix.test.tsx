import { act, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { announceInvitesChanged } from './lib/invite.ts'
import { expectNoFrame, expectTexts, failWith, noticeTexts, OPS, startAndLeave } from './test/awayOps.tsx'
import { currentLocation, json, pending } from './test/helpers.tsx'
import { pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'

// 招待リンクを「無効にする」で「見つかりません」が返った時（L-184。表は docs/matrix-inline-failure.md の N21〜N26）。
// もう無効だったのか、オーナーでなくなったのかは、この返事だけでは分からず、次に一覧を読めた時に分かる。
setupMobileSuite()
const op = OPS.find((o) => o.name === '招待リンクを無効にする') as (typeof OPS)[number]
const LIST = 'GET /api/workspaces/3/invites'
const rows = () => screen.queryAllByRole('button', { name: '無効にする' }).length
const notFound = () => failWith('見つかりません。', 404, 'not_found')
const NG = '『開発チーム』の招待リンクを無効にできませんでした。'
describe('招待リンクを無効にする：「見つかりません」が返った', () => {
  for (const [id, order] of [['N21', '1 が失敗 → 2 が「見つかりません」'], ['N22', '2 が「見つかりません」 → 1 が失敗']] as const)
    it(`${order}：もう無効だったと分かったら、枠に失敗を残さない /${id}`, async () => {
      const r = await op.make(); const home = currentLocation()
      await startAndLeave(r)
      const p2 = pending(); r.s.on(r.key, p2.handler)
      await pushTo(home); await r.start()
      await waitFor(() => expect(r.s.count(r.key)).toBe(2))
      const one = async () => { await act(async () => { r.p.resolve(json(500, { code: 'internal', message: '' })) }); await settleFor(60) }
      const two = async () => { r.s.on(LIST, () => json(200, { invites: [] })); await act(async () => { p2.resolve(notFound()) }); await settleFor(60) }
      if (id === 'N21') { await one(); await expectTexts([`${NG}少ししてから、もう一度試してください。`]); await two() } else { await two(); await one() }
      expect(rows()).toBe(0)
      await expectNoFrame()
    }, 15000)
  it('オーナーでなくなっていた：本当の失敗なので、枠に残す /N23', async () => {
    const r = await op.make(); const home = currentLocation()
    await startAndLeave(r)
    const p2 = pending(); r.s.on(r.key, p2.handler)
    await pushTo(home); await r.start()
    await act(async () => { r.p.resolve(json(500, { code: 'internal', message: '' })) })
    r.s.on(LIST, notFound)
    await act(async () => { p2.resolve(notFound()) }); await settleFor(60)
    expect(noticeTexts()).toEqual([`${NG}少ししてから、もう一度試してください。`])
  }, 15000)
  for (const [id, left] of [['N24', false], ['N25', true]] as const)
    it(`${left ? '画面を離れて戻った' : '部品が残ったまま別の履歴へ移った'}あとに届いた：枠に出し、一覧からも消す /${id}`, async () => {
      const r = await op.make(); const home = currentLocation()
      await r.start(); await waitFor(() => expect(r.s.count(r.key)).toBe(1))
      if (left) await pushTo('/w/3/c/7')
      await pushTo(home); await settleFor(60)
      r.s.on(LIST, () => json(200, { invites: [] }))
      const before = r.s.count(LIST)
      await act(async () => { r.p.resolve(notFound()) }); await settleFor(100)
      expect([rows(), r.s.count(LIST) - before]).toEqual([0, 1])
      await expectTexts([`${NG}見つかりません。`])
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
