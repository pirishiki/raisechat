// L-203 の Q-1095：失敗し、相手がもういなかった行に、自分がしたような文（〜しました）を出さず、今の様子を出すか。行は動かないか。写真も撮る。
// 本物のサーバーで、返事を止めている間に、ほかの所で先に済ませる。node try/l203-rows.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { NG, SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
const leaver = w.others[5]
const mine = []
for (const n of ['ほかの場所 1', 'ほかの場所 2', 'ほかの場所 3', 'ほかの場所 4', 'ほかの場所 5', 'ほかの場所 6']) {
  const id = (await w.owner.post('/api/workspaces', { name: n, client_key: crypto.randomUUID() })).workspace.id
  const token = (await w.owner.post(`/api/workspaces/${id}/invites`, { client_key: crypto.randomUUID() })).invite.token
  await leaver.post(`/api/invites/${token}/join`); mine.push(id)
}
for (let i = 0; i < 4; i++) {
  const list = await w.owner.cx.pages()[0].evaluate(async (ws) => (await (await fetch(`/api/workspaces/${ws}/invites`)).json()).invites, w.ws)
  await w.owner.post(`/api/workspaces/${w.ws}/invites`, { client_key: crypto.randomUUID(), after_id: Math.max(...list.map((l) => l.id)) })
}
const byId = Object.fromEntries(w.others.map((o) => [o.me, o]))
const LISTS = [
  { what: '招待リンク', path: `/w/${w.ws}/settings`, li: 'li[data-invite-id]', open: '無効にする', now: '無効です', answer: NG, gone: (id) => w.owner.post(`/api/workspaces/${w.ws}/invites/${id}/revoke`) },
  { what: 'メンバー', path: `/w/${w.ws}/settings`, li: 'li[data-member-id]:has(button)', open: '退出させる', now: 'もういません', answer: 'go', gone: (id) => byId[id].post(`/api/workspaces/${w.ws}/leave`, { client_key: crypto.randomUUID() }) },
  { what: 'チャンネル', path: `/w/${w.ws}/settings`, li: 'li[data-channel-id]:has(button)', open: '削除', now: '削除済み', answer: NG, gone: (id) => w.owner.post(`/api/workspaces/${w.ws}/conversations/${id}/delete`) },
  { what: 'やめる', path: '/me', li: 'li[data-workspace-id]:has(button)', open: 'やめる', now: '外されました', answer: 'go', state: leaver.state, gone: (id) => w.owner.post(`/api/workspaces/${id}/members/${leaver.me}/kick`, { client_key: crypto.randomUUID() }) },
]
const fromTop = (list) => { const y = Number(list.find((b) => b.what.startsWith('H1')).at.split(',')[1]); return list.map((b) => { const [x, t, ww, h] = b.at.split(',').map(Number); return { what: b.what, at: [x, Math.round((t - y) * 10) / 10, ww, h].join() } }) }
for (const at of ['スマホ 375×667', 'スマホ・文字 2 倍']) {
  for (const l of LISTS) {
    await test(`${l.what} ${at}`, async () => {
      const { cx, p, release } = await screen(w, l.path, { size: SIZES[at], hold: '**/api/**', state: l.state })
      await p.locator(l.li).nth(1).waitFor(); await sleep(400)
      const found = await p.locator(l.li).first().evaluate((e) => { const a = [...e.attributes].find((x) => /^data-.*-id$/.test(x.name)); return [a.name, a.value] })
      const row = p.locator(`li[${found[0]}="${found[1]}"]`)
      await row.scrollIntoViewIfNeeded(); await sleep(200)
      const closed = fromTop(await boxes(p))
      await row.getByRole('button', { name: l.open, exact: true }).click(); await sleep(700)
      await row.locator('.invite-confirm button').first().click(); await sleep(200)
      await l.gone(Number(found[1])); await sleep(500)
      await release(l.answer); await sleep(700)
      // タブに戻った形にして、一覧を読み直させる（できなかったあとで一覧から消えた、が分かる）。
      await p.evaluate(() => { dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')) }); await sleep(1200)
      const button = row.getByRole('button', { name: l.now, exact: true })
      const text = await p.locator('.away-notice').allInnerTexts()
      judge(`${l.what} ${at} 行は「${l.now}」で押せない`, await button.count() === 1 && await button.getAttribute('aria-disabled') === 'true', await row.innerText().catch(() => '行がない'))
      judge(`${l.what} ${at} 行に「しました」がない・枠の文と食いちがわない`, !(await row.innerText()).includes('しました') && text.length === 1, [await row.innerText(), text])
      judge(`${l.what} ${at} 押す前と同じ場所（0px）`, shifted(closed, fromTop(await boxes(p))).length === 0, shifted(closed, fromTop(await boxes(p))))
      await row.scrollIntoViewIfNeeded()
      await p.screenshot({ path: `${OUT}/rows-${name}-${l.what}-${at.replaceAll(/[^\p{L}\p{N}]/gu, '')}.png` })
      await cx.close()
    })
  }
}
finish()
