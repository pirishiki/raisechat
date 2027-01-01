// L-203 の段 16：プロフィールの保存と画像の、返事で出る文・ボタンの出入りで、画面の物が動かないか（K2・残111）。node try/l203-profile.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) })
const BAD = json(400, { code: 'validation', message: '入力を確かめてください', fields: { display_name: '表示名は 30 文字までにしてください' } })
const DOWN = json(500, { code: 'internal', message: 'x' })
const all = { ...SIZES, '狭い 320×568': { width: 320, height: 568 } }
let serial = 0

// 画像のある人（「画像を外す」が並ぶ）。見本の画像は、偽の返事で足りる。
const withImage = async (cx) => {
  const url = '/api/me/avatar-uploads/1/preview'
  await cx.route('**' + url, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
  await cx.route('**/api/me/profile', async (r) => { if (r.request().method() !== 'GET') return r.fallback(); const headers = { ...r.request().headers() }; delete headers['if-none-match']; const res = await r.fetch({ headers }); const text = await res.text(); if (!text.startsWith('{')) return r.fulfill({ response: res }); const b = JSON.parse(text); return r.fulfill({ response: res, json: { ...b, avatar_url: url } }) })
}
for (const at of ['PC 1280×800', 'スマホ 375×667', '狭い 320×568', 'スマホ・文字 2 倍']) {
  const pic = (what) => `${OUT}/profile-${name}-${`${what}-${at}`.replaceAll(/[^\p{L}\p{N}-]/gu, '')}.png`
  // 「もう一度」は、失敗した時だけ足されるボタン。ほかの物の場所だけを比べる。画面の送りは引く（h1 からの距離）。
  const look = async (p) => {
    const list = (await boxes(p)).filter((b) => b.what !== 'BUTTON もう一度' && b.what !== 'BUTTON 画像を外す')
    const y = Number(list.find((b) => b.what.startsWith('H1')).at.split(',')[1])
    return list.map((b) => { const [x, t, ww, h] = b.at.split(',').map(Number); return { what: b.what, at: [x, Math.round((t - y) * 10) / 10, ww, h].join() } })
  }
  const still = async (p, what, before) => { const gap = shifted(before, await look(p)); judge(`${what} ${at} 0px`, gap.length === 0, gap) }
  const open = () => screen(w, '/me', { size: all[at], hold: '**/api/me/**' })
  const note = (p) => p.locator('.away-notice').allInnerTexts()
  const save = (p) => p.getByRole('button', { name: /^保存(する|しています…)$/ })

  for (const [how, answers, text] of [
    ['成功', ['go'], 'プロフィールを保存しました。'],
    ['断り', [BAD], '表示名は 30 文字までにしてください'],
    ['まだ確かめられません', [null, null], 'まだ確かめられません'],
  ]) {
    await test(`保存 ${how} ${at}`, async () => {
      const { cx, p, held, release } = await open()
      await p.getByLabel('表示名').waitFor()
      const before = await look(p)
      await p.getByLabel('表示名').fill(`枠の人 ${++serial}`); await sleep(150)
      await still(p, `保存 ${how} 直した`, before)
      await save(p).scrollIntoViewIfNeeded(); await sleep(150)
      await save(p).click(); await sleep(250)
      await still(p, `保存 ${how} 待つ間`, before)
      for (const a of answers) { for (let i = 0; i < 30 && held.length === 0; i++) await sleep(50); await release(a) }
      await sleep(300)
      judge(`保存 ${how} ${at} 枠に 1 件`, (await note(p)).length === 1 && (await note(p))[0].includes(text), await note(p))
      await still(p, `保存 ${how} 返事のあと`, before)
      await p.screenshot({ path: pic(`保存-${how}`) })
      await cx.close()
    })
  }
  for (const [who, has] of [['画像のない人', false], ['画像のある人', true]]) await test(`${who} ${at}`, async () => {
    const { cx, p, held, release } = await open()
    if (has) { await withImage(cx); await p.reload(); await p.getByRole('button', { name: '画像を外す' }).waitFor(); if (all[at].text) judge(`${who} ${at} 文字 2 倍は読み込み直しで消えるので、ふつうの大きさで見る`, true) }
    await p.getByLabel('表示名').waitFor(); await sleep(300)
    const before = await look(p)
    await p.locator('input[type="file"]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG }); await sleep(400)
    await still(p, '画像 送っている間', before)
    await p.screenshot({ path: pic(`${who}-送っている間`) })
    judge(`画像 ${at} 頼みは 1 つ`, held.length === 1, held.length)
    await release(DOWN); await sleep(300)
    judge(`画像 ${at} 失敗は枠・「もう一度」が出る`, (await note(p)).length === 1 && await p.getByRole('button', { name: 'もう一度', exact: true }).count() === 1, await note(p))
    await still(p, '画像 失敗（下の欄が動かない）', before)
    await p.screenshot({ path: pic(`${who}-失敗`) })
    await p.getByRole('button', { name: 'もう一度', exact: true }).click(); await sleep(300)
    await still(p, '画像 もう一度', before)
    // 送りが終わる：見本が替わり、「画像を外す」が出る。
    await release(json(201, { id: 1, preview_url: '/api/me/avatar-uploads/1/preview' })); await sleep(300)
    judge(`${who} ${at} 終わると「画像を外す」が出る`, await p.getByRole('button', { name: '画像を外す' }).count() === 1)
    await still(p, '画像 送り終わった', before)
    await p.screenshot({ path: pic(`${who}-終わった`) })
    await cx.close()
  })
}
finish()
