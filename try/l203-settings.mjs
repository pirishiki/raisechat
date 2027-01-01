// L-203 の段 12・14：設定・自分の設定・DM の窓・名前の札で、失敗しても下の物が動かず、済んだ行が同じ場所に残るか。node try/l203-settings.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { NG, SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
// 自分の設定の一覧に 3 つ並べる人（others[5]）。
const leaver = w.others[5]
for (const n of ['ほかの場所 1', 'ほかの場所 2', 'ほかの場所 3', 'ほかの場所 4']) {
  const made = (await w.owner.post('/api/workspaces', { name: n, client_key: crypto.randomUUID() })).workspace.id
  const token = (await w.owner.post(`/api/workspaces/${made}/invites`, { client_key: crypto.randomUUID() })).invite.token
  await leaver.post(`/api/invites/${token}/join`)
}
// 使えるリンクを 6 つにする（2 つ目からは「もう 1 つ作る」の番号が要る）。
for (let i = 0; i < 5; i++) {
  const list = await w.owner.cx.pages()[0].evaluate(async (ws) => (await (await fetch(`/api/workspaces/${ws}/invites`)).json()).invites, w.ws)
  await w.owner.post(`/api/workspaces/${w.ws}/invites`, { client_key: crypto.randomUUID(), after_id: Math.max(...list.map((l) => l.id)) })
}

const LISTS = [
  { what: '招待リンク', path: `/w/${w.ws}/settings`, li: 'li[data-invite-id]', open: '無効にする', act: '無効にする', done: '無効にしました', fail: 'を無効にできませんでした。' },
  { what: 'メンバー', path: `/w/${w.ws}/settings`, li: 'li[data-member-id]:has(button)', open: '退出させる', act: '退出させる', done: '退出させました', fail: 'を退出させられませんでした。' },
  { what: 'チャンネル', path: `/w/${w.ws}/settings`, li: 'li[data-channel-id]:has(button)', open: '削除', act: '削除する', done: '削除しました', fail: 'を削除できませんでした。' },
  { what: 'やめる', path: '/me', li: 'li[data-workspace-id]:has(button)', open: 'やめる', act: 'やめる', done: 'やめました', fail: 'をやめられませんでした。', state: leaver.state },
]
const hold = '**/api/**'
// 文の長さで変わる「残り」の文は見ない。押せる物・行・見出しの四角だけを比べる。
const order = (p, li) => p.locator(li).evaluateAll((els) => els.map((e) => Object.values(e.dataset)[0]))
// 画面の送りは引いて比べる（見出し h1 からの距離）。前後で押すために送った分を、ずれに数えない。
const fromTop = (list) => { const y = Number(list.find((b) => b.what.startsWith('H1')).at.split(',')[1]); return list.map((b) => { const [x, t, w2, h] = b.at.split(',').map(Number); return { what: b.what, at: [x, Math.round((t - y) * 10) / 10, w2, h].join() } }) }
const focusIn = (p, row) => row.evaluate((e) => e.contains(document.activeElement) && document.activeElement.textContent)

// 名前の札：枠と札が重なるか（残12）。札が枠を隠すなら、どれだけ隠すかを出す。
for (const at of ['PC 1280×800', 'スマホ 375×667', '低い 375×360']) {
  await test(`名前の札 ${at}`, async () => {
    const { cx, p, release } = await screen(w, `/w/${w.ws}/c/${w.hei}`, { size: SIZES[at], hold: '**/dms' })
    const names = p.getByRole('button', { name: /さんの札を開く$/ })
    await names.first().waitFor(); await names.first().scrollIntoViewIfNeeded(); await sleep(400)
    await names.first().click()
    const card = p.locator('.member-card'); await card.waitFor()
    // 低い画面では、押す前にブラウザーの道具がボタンを見える所へ送る。先に送っておき、その分を「ずれ」に数えない。
    await card.getByRole('button', { name: 'メッセージを送る' }).scrollIntoViewIfNeeded(); await sleep(300)
    const before = await boxes(p)
    await card.getByRole('button', { name: 'メッセージを送る' }).click(); await sleep(200)
    await release(); await sleep(400)
    judge(`札 ${at} 失敗して 0px・札は開いたまま`, await card.count() === 1 && shifted(before, await boxes(p)).length === 0, shifted(before, await boxes(p)))
    // 文とボタンの真ん中が、枠の物として押せる・見えるか。
    const seen = await p.evaluate(() => [...document.querySelectorAll('.away-notice [role="alert"], .away-notice button')].map((e) => { const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { what: e.tagName, top: hit?.closest('.away-notices') ? '枠' : hit?.closest('.member-card') ? '札' : hit?.className } }))
    judge(`札 ${at} 枠の文と「閉じる」が札に隠れない（残12）`, seen.length > 0 && seen.every((s) => s.top === '枠'), seen)
    await p.screenshot({ path: `${OUT}/settings-${name}-card-${at.replaceAll(/[^\p{L}\p{N}]/gu, '')}.png` })
    await cx.close()
  })
}
for (const at of ['PC 1280×800', 'スマホ 375×667', 'スマホ・文字 2 倍']) {
  for (const l of LISTS) {
    await test(`${l.what} ${at}`, async () => {
      const { cx, p, release } = await screen(w, l.path, { size: SIZES[at], hold, state: l.state })
      await p.locator(l.li).nth(1).waitFor(); await sleep(400)
      const ids = await order(p, l.li)
      // 下にまだ行がある、先頭の行を使う。
      const key = await p.locator(l.li).first().evaluate((e) => { const a = [...e.attributes].find((x) => /^data-.*-id$/.test(x.name)); return `li[${a.name}="${a.value}"]` })
      const row = p.locator(key)
      await row.scrollIntoViewIfNeeded(); await sleep(200)
      const closed = await boxes(p)
      await row.getByRole('button', { name: l.open, exact: true }).click(); await sleep(700)
      const act = row.locator('.invite-confirm button').first()
      await act.scrollIntoViewIfNeeded(); await sleep(200)
      const before = await boxes(p)
      await act.click(); await sleep(200)
      judge(`${l.what} ${at} 返事を待つ間 0px`, shifted(before, await boxes(p)).length === 0, shifted(before, await boxes(p)))
      await release(); await sleep(300)
      const text = await p.locator('.away-notice').innerText()
      judge(`${l.what} ${at} 失敗は枠だけ`, text.includes(l.fail) && await p.locator('main [role="alert"]:not(:empty)').count() === 0, text)
      judge(`${l.what} ${at} 失敗して 0px`, shifted(before, await boxes(p)).length === 0, shifted(before, await boxes(p)))
      await p.screenshot({ path: `${OUT}/settings-${name}-${l.what}-${at.replaceAll(/[^\p{L}\p{N}]/gu, '')}-fail.png` })
      // 枠が確かめに重なることがあるので、キーで押し直す（本物で済ませる）。
      await act.focus(); await sleep(600); await p.keyboard.press('Enter'); await sleep(200)
      await release('go'); await sleep(1000)
      const button = row.getByRole('button', { name: l.done, exact: true })
      judge(`${l.what} ${at} 済んだ行が押せない形で残る`, await button.getAttribute('aria-disabled') === 'true')
      judge(`${l.what} ${at} 行の順は同じ`, JSON.stringify(await order(p, l.li)) === JSON.stringify(ids), await order(p, l.li))
      judge(`${l.what} ${at} 確かめを開く前と同じ場所（0px）`, shifted(fromTop(closed), fromTop(await boxes(p))).length === 0, shifted(fromTop(closed), fromTop(await boxes(p))))
      judge(`${l.what} ${at} フォーカスは同じ行のボタン`, String(await focusIn(p, row)).includes(l.done), await focusIn(p, row))
      await p.screenshot({ path: `${OUT}/settings-${name}-${l.what}-${at.replaceAll(/[^\p{L}\p{N}]/gu, '')}-done.png` })
      await cx.close()
    })
  }
  await test(`リンクを作る ${at}`, async () => {
    const { cx, p, release } = await screen(w, `/w/${w.ws}/settings`, { size: SIZES[at], hold })
    await p.locator('li[data-invite-id]').first().waitFor(); await sleep(400)
    const before = await boxes(p)
    await p.getByRole('button', { name: '新しいリンクを作る' }).click(); await sleep(200)
    judge(`作る ${at} 返事を待つ間 0px`, shifted(before, await boxes(p)).length === 0, shifted(before, await boxes(p)))
    await release(); await sleep(300)
    judge(`作る ${at} 失敗して 0px・枠だけ`, shifted(before, await boxes(p)).length === 0 && (await p.locator('.away-notice').innerText()).includes('招待リンクを作れませんでした。'), shifted(before, await boxes(p)))
    await cx.close()
  })
}

// DM を始める：相手がもういない（本物の返事と同じ形）→ 行は「DM できません」で残る。
for (const at of ['PC 1280×800', 'スマホ 375×667', 'スマホ・文字 2 倍']) {
  await test(`DM の窓 ${at}`, async () => {
    const { cx, p, release } = await screen(w, `/w/${w.ws}${at.startsWith('PC') ? `/c/${w.kou}` : ''}`, { size: SIZES[at], hold })
    await p.getByRole('button', { name: 'DM を始める' }).click()
    const dialog = p.getByRole('dialog')
    await dialog.locator('.person-list button').nth(1).waitFor(); await sleep(500)
    const before = await boxes(p, '[role="dialog"]')
    const first = dialog.locator('.person-list button').first()
    await first.click(); await sleep(200)
    judge(`DM ${at} 返事を待つ間 0px`, shifted(before, await boxes(p, '[role="dialog"]')).length === 0, shifted(before, await boxes(p, '[role="dialog"]')))
    await release({ ...NG, status: 409, body: JSON.stringify({ code: 'target_not_member', message: 'この人は、もうワークスペースにいません。' }) }); await sleep(600)
    const rows = (list) => list.filter((b) => b.what.startsWith('LI') || b.what.startsWith('H2'))
    judge(`DM ${at} 行は 0px（窓の「閉じる」は文の分だけ下がってよい＝K2②）`, shifted(rows(before), rows(await boxes(p, '[role="dialog"]'))).length === 0, shifted(rows(before), rows(await boxes(p, '[role="dialog"]'))))
    await p.screenshot({ path: `${OUT}/settings-${name}-dm-${at.replaceAll(/[^\p{L}\p{N}]/gu, '')}.png` })
    await cx.close()
  })
}

finish()
