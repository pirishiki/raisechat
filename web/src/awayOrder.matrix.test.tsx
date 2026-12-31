import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { LOGGED_OUT_MESSAGE } from './lib/messages.ts'
import { E0, REASON_A, REASON_B, leaveText, failWith, noContent, type Pending, noticeTexts, closeButtons, expectTexts, expectNoFrame, type Run, LEAVE_8, type Op, fullMsg, rowWith, inviteRow, OPS, startAndLeave, DONE, ORDERS, ONCE, OUT, settle } from './test/awayOps.tsx'
import { currentLocation, json, pending, returnToTab } from './test/helpers.tsx'
import { pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'

// 同じことを 2 回頼み、返事が前後して届いたときの「離れたあとの知らせの枠」（画面設計書 4.8・L-181）の組み合わせのテスト。
// 表は docs/matrix-away-order.md。名前の終わりの /P1/O1・/B1 が、表の行と列。
// 操作を起こす手順は awayNotice.matrix.test.tsx の「操作の表」と同じ。枠だけを動かすテストは awayModel.matrix.test.tsx。
setupMobileSuite()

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
        else if (op.name === 'ログアウト') {
          // 移った先（会話の画面）にも「ログアウト」があるので、枠ではなく、そのボタンのそばに出る（L-191 の T9）。
          await waitFor(() => expect([...document.querySelectorAll('[role="alert"]')].map((a) => a.textContent)).toEqual([r.text(reason)]))
          await expectNoFrame()
        } else await expectTexts([r.text(reason)])
      }, 15000)
    }
  })
})

describe('そのほかの場面', () => {
  const opOf = (name: string) => OPS.find((o) => o.name === name) as Op
  // 1 の断りがログイン切れ：待ちの印は先に外れ、知らせは、ログインの確かめ直しを待たずに出る。その間に、もう一度頼めて、できた。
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
      // 確かめ直しの結果を待たずに、すぐ出ている（L-191 の Q-966）。このあと 2 ができたら消え、結果が出ても戻らない。
      await expectTexts([r.text(LOGGED_OUT_MESSAGE)])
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
  // 同じ鍵の失敗と、ほかの知らせが並んでいる時に「前に作ったものです」が返った：失敗は頼み直した時に消え、知らせは終わりに足す
  // （L-191 の T3。前は、失敗の場所で差しかわった）。
  it('ワークスペースを作る：失敗の下にほかの知らせがある時、「前に作ったもの」は終わりに足す /K10a', async () => {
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
    await waitFor(() => expect(noticeTexts()[1]).toContain('『テスト工房』は、前に作ったものです。'))
    expect(noticeTexts()).toEqual([below, noticeTexts()[1]])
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
    await expectTexts([leaveText(8, REASON_B), '『開発チーム』の招待リンクは、前に作ったものです。新しくは作っていません。'])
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
    await expectTexts([`#random の 👍 を付けられませんでした。${REASON_B}`])
  }, 15000)
  it('外す → 付ける：「付ける」の失敗が出ているところへ「外す」の成功が届いても、消さない /B5', async () => {
    const { remove, p2 } = await removeThenAdd()
    await settle(p2, remove, 'ng', REASON_B)
    await settle(remove.p, remove, 'ok', '')
    await expectTexts([`#random の 👍 を付けられませんでした。${REASON_B}`])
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
