// L-203：ユーザーに見せて聞く写真（375px・暗い色）と、その前に自分で確かめること。node try/l203-photos.mjs <ブラウザー>。写真は TRY_OUT。
// 2「DM できません」の行／3 プロフィールの画像を送っている間／6 読めない＋編集中（読み直せた後に書きかけが戻るか）／7 長いチャンネル名／ログインの画面の 2 つの知らせ。
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, people, screen } from './l203-people.mjs'

const w = await people()
const PHONE = SIZES['スマホ 375×667']
const shot = (p, what) => p.screenshot({ path: `${OUT}/photo-${name}-${what}.png` })
const key = () => crypto.randomUUID()
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAF0lEQVR42mP8z8Dwn4EIwESMolGF1FcIAD2cAhCPwB6TAAAAAElFTkSuQmCC', 'base64')
const GET = /\/conversations\/\d+\/messages(\?.*)?$/
const move = async (p, path) => { await p.evaluate((x) => { history.pushState(null, '', x); dispatchEvent(new PopStateEvent('popstate', { state: null })) }, path); await sleep(500) }

await test('2 DM できません', async () => {
  const { cx, p } = await screen(w, `/w/${w.ws}/c/${w.otsu}`, { size: PHONE })
  const open = p.getByRole('button', { name: 'DM を始める' })
  if (!(await open.isVisible())) { await p.getByRole('button', { name: /一覧/ }).first().click(); await sleep(300) }
  await open.click(); await p.locator('.dialog .person-pick').first().waitFor(); await sleep(600)
  // 見たいのは「退出の知らせより先に押した」時。知らせで読み直すと、まだ押していない行は消える（画面設計書 S-07「残す行」）ので、押すまで候補の読み直しを止めておく。
  // 止めないと、知らせと押しの速さ比べになる（2027-01-01 に WebKit で、知らせが先に着いて落ちた）。
  const reads = []
  let pressed = false
  await p.route('**/people', (r) => (pressed ? r.continue() : void reads.push(r)))
  await w.others[4].post(`/api/workspaces/${w.ws}/leave`, { client_key: key() })
  await p.locator('.dialog .person-pick', { hasText: '伊藤 六郎' }).click()
  pressed = true
  for (const r of reads) await r.continue().catch(() => {}) // 新しい読みに替わって、もう捨てられた分は断られる
  await sleep(900)
  judge('2 行が「DM できません」で残る', await p.locator('.dialog').getByText('DM できません').first().isVisible())
  await shot(p, '2-DMできません')
  await cx.close()
})

await test('3 プロフィールの画像を送っている間', async () => {
  const { cx, p, held } = await screen(w, '/me', { size: PHONE, hold: '**/api/me/**' })
  await p.getByLabel('表示名').waitFor(); await sleep(300)
  await p.locator('input[type="file"]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG }); await sleep(400)
  judge('3 送っている', held.length === 1, held.length)
  await shot(p, '3-画像を送っている間')
  await p.getByRole('button', { name: '保存する' }).scrollIntoViewIfNeeded(); await sleep(200)
  await shot(p, '3-保存できますの置き場')
  await cx.close()
})

for (const height of [300, 667]) await test(`6 読めない＋編集中 375×${height}`, async () => {
  const { cx, p } = await screen(w, `/w/${w.ws}/c/${w.kou}`, { size: PHONE })
  const row = p.locator('[data-msg-id]').last()
  await row.locator('.row-dots').click(); await p.getByRole('menuitem', { name: '編集' }).click()
  const text = `直している途中の文 ${height}\n2 行目\n3 行目`
  await row.getByRole('textbox', { name: 'メッセージを編集' }).fill(text); await sleep(400)
  await move(p, `/w/${w.ws}/c/${w.tei}`)
  await p.route(GET, (r) => (r.request().method() === 'GET' ? r.abort() : r.fallback()))
  await move(p, `/w/${w.ws}/c/${w.kou}`)
  await p.locator('.load-failed').waitFor()
  await p.setViewportSize({ width: 375, height }); await sleep(500)
  await shot(p, `6-読めない編集中-${height}`)
  const pane = await p.evaluate(() => { const r = document.querySelector('.ws-main .ws-messages').getBoundingClientRect(); return Math.round(r.height) })
  console.log('測り 6', height, '一覧の高さ', pane)
  await p.unroute(GET)
  await p.getByRole('button', { name: 'もう一度試す' }).click(); await sleep(1200)
  const box = p.getByRole('textbox', { name: 'メッセージを編集' })
  judge(`6 375×${height} 読み直せた後に、書きかけが編集の欄に戻る`, await box.count() === 1 && (await box.inputValue()) === text, await box.count() === 1 ? await box.inputValue() : '欄がない')
  judge(`6 375×${height} 直したい人が、欄まで行ける（見える所へ送れる）`, await box.evaluate(async (e) => { e.scrollIntoView({ block: 'center' }); await new Promise((r) => setTimeout(r, 300)); const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + 20, r.y + 12)) || e.contains(document.elementFromPoint(r.x + 20, r.bottom - 12)) }))
  await shot(p, `6-読み直せた後-${height}`)
  await cx.close()
})

await test('7 長いチャンネル名', async () => {
  const conv = (await w.owner.post(`/api/workspaces/${w.ws}/channels`, { name: 'とても長いチャンネルの名前を付けたときの見え方を確かめる部屋', description: '', is_private: true, client_key: key() })).conversation.id
  for (const [what, size] of [['320幅-文字2倍', { width: 320, height: 568, text: 2 }], ['320幅', { width: 320, height: 568 }], ['375幅-文字2倍', { ...PHONE, text: 2 }], ['375幅', PHONE]]) {
    const { cx, p } = await screen(w, `/w/${w.ws}/c/${conv}`, { size })
    await p.locator('.ws-main-header .ws-members-count').waitFor()
    await shot(p, `7-${what}`)
    await cx.close()
  }
})

await test('ログインの画面：「添付していません」と、上の知らせの枠', async () => {
  const { cx, p } = await screen(w, `/w/${w.ws}/c/${w.kou}`, { size: PHONE })
  const wait = p.waitForEvent('filechooser')
  await p.locator('.composer').getByRole('button', { name: 'ファイルを添付' }).click()
  const chooser = await wait
  // ほかで（ログインの期限などで）切れた：次の頼みが 401 になり、ログインの画面へ。
  await cx.clearCookies()
  await p.evaluate(() => { dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')) })
  await p.getByRole('heading', { name: 'ログイン' }).waitFor()
  await chooser.setFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG }).catch((e) => console.log('測り 選べなかった', String(e).slice(0, 200)))
  await sleep(400)
  const told = p.getByText('選んだファイルは添付していません')
  judge('ログインの画面に「添付していません」が出た', await told.count() === 1)
  await shot(p, 'ログイン-添付していません')
  const before = await p.locator('#login-id').boundingBox()
  await cx.route('**/api/login', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"internal","message":"x"}' }))
  await p.locator('#login-id').fill('abc'); await p.locator('input[type=password]').fill('Frame-check-2027-one')
  await p.getByRole('button', { name: 'ログイン', exact: true }).click(); await sleep(700)
  judge('ログインの失敗が、上の枠に出た', await p.locator('.away-notice').count() >= 1)
  const after = await p.locator('#login-id').boundingBox()
  judge('欄は 0px（どちらの知らせでも動かない）', Math.abs(before.y - after.y) < 0.5, { before, after })
  const over = await told.count() === 1 ? await told.evaluate((e) => { const a = e.getBoundingClientRect(), f = document.querySelector('.away-notices').getBoundingClientRect(); return { 文: [a.top, a.bottom], 枠: [f.top, f.bottom], 重なり: Math.max(0, Math.min(a.bottom, f.bottom) - Math.max(a.top, f.top)) } }) : null
  console.log('測り 重なり', JSON.stringify(over))
  await shot(p, 'ログイン-2つの知らせ')
  await cx.close()
})
finish()
