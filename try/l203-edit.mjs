// L-203 の段 19：編集の欄。返事・ぶつかり・添付の結果が出ても「保存」「キャンセル」が動かない（表⑪・Q-1059〜1063・1067・1068・1071・1074）。
// node try/l203-edit.mjs <ブラウザー> <大きさの始まりの字>。写真は TRY_OUT。1 回の上限が 5 分なので、大きさごとに分けて流す。
// 大きさ：「スマホ 375」「360」「スマホ・文字」「低い」「狭い」「PC」。「離れて戻る」は、スマホ 375 と PC の時に流れる。
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, people, screen } from './l203-people.mjs'

const picked = (label) => label.startsWith(process.argv[3] ?? '')
const w = await people()
const ALL = { 'スマホ 375×667': SIZES['スマホ 375×667'], '360×640': { width: 360, height: 640 }, 'スマホ・文字 2 倍': SIZES['スマホ・文字 2 倍'], '低い 375×300': { width: 375, height: 300 }, '狭い 320×568': { width: 320, height: 568 }, 'PC 1280×800': SIZES['PC 1280×800'] }
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAF0lEQVR42mP8z8Dwn4EIwESMolGF1FcIAD2cAhCPwB6TAAAAAElFTkSuQmCC', 'base64')
const NG = { status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'x' }) }
const BIG = { status: 413, contentType: 'application/json', body: JSON.stringify({ code: 'attachment_too_large', message: '大きすぎます' }) }
const LONG = Array.from({ length: 30 }, (_, i) => `ほかの画面で直した ${i + 1} 行目。とても長い文なので、折り返しもします。`).join('\n')
let id = 800000
const done = () => ({ status: 201, contentType: 'application/json', body: JSON.stringify({ attachment: { id: id++, kind: 'image', content_type: 'image/png', size_bytes: 80, file_name: 'a.png', width: 8, height: 8 } }) })
const url = `/api/workspaces/${w.ws}/conversations`
const key = () => crypto.randomUUID()

// 直す文を 1 つ置く。after：そのあとに足す文の数（0 なら一番下）。返すのは、ほかの画面として直す関数。
async function put(conv, body, after) {
  const m = (await w.owner.post(`${url}/${conv}/messages`, { body, client_key: key() })).message
  for (let i = 1; i <= after; i++) await w.owner.post(`${url}/${conv}/messages`, { body: `あとの ${i} 行目の文です。`, client_key: key() })
  let base = m.change_seq
  return { id: m.id, other: async (text) => { base = (await w.owner.post(`${url}/${conv}/messages/${m.id}/edit`, { body: text, base })).message.change_seq } }
}

const at = (p) => p.evaluate(() => Object.fromEntries([...document.querySelectorAll('.msg-edit-buttons button')].filter((e) => !e.matches('.composer-attach')).map((e, i) => { const r = e.getBoundingClientRect(); return [i === 0 ? '保存' : 'キャンセル', [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10)] })))
const same = (what, a, b) => judge(what, JSON.stringify(a) === JSON.stringify(b), { 前: a, 後: b })
// 「保存」のまん中を押すと、本当に「保存」に当たるか（入力欄・枠・重なりの裏に隠れていない）。
const reach = (p) => p.evaluate(() => { const b = document.querySelector('.msg-edit-buttons .primary'), r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) })

async function edit(size, conv, target, up) {
  const s = await screen(w, `/w/${w.ws}/c/${conv}`, { size, hold: new RegExp(`/messages/${target.id}/edit$`) })
  const ups = []
  await s.cx.route(/\/attachments\?/, (r) => void ups.push(r))
  const li = s.p.locator(`[data-msg-id="${target.id}"]`).first()
  // 上を読んでいる形：直す文を枠の上のほうに出し、人がスクロールしたあとの静かな所から始める。
  if (up) {
    await s.p.locator('.msg-scroll, .messages-frame, .msg-list-frame').first().hover().catch(() => {})
    await li.evaluate((e) => { let f = e.parentElement; while (f !== null && !(f.scrollHeight > f.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(f).overflowY))) f = f.parentElement; f.scrollTop += e.getBoundingClientRect().top - f.getBoundingClientRect().top - 20 })
    await sleep(900)
  }
  if (size.width <= 767) { await li.locator('.row-dots').click(); await s.p.getByRole('menuitem', { name: '編集' }).click() } else { await li.hover(); await li.locator('[data-action=edit]').click() }
  await s.p.locator('.msg-edit textarea').first().waitFor(); await sleep(600)
  const box = s.p.getByRole('textbox', { name: 'メッセージを編集' })
  const save = s.p.locator('.msg-edit-buttons .primary')
  const clear = async () => { for (const b of await s.p.locator('.away-notices').getByRole('button', { name: '閉じる' }).all()) await b.click().catch(() => {}); await sleep(700) }
  const shot = (what) => s.p.screenshot({ path: `${OUT}/edit-${name}-${what}.png` })
  return { ...s, ups, box, save, shot, clear }
}

// 会話の枠があふれる長さにしておく（あふれない短い会話は、下の「短い会話」で別に見る）。
for (let i = 1; i <= 30; i++) await w.owner.post(`${url}/${w.kou}/messages`, { body: `前の ${i} 行目の文です。`, client_key: key() })
for (const [label, size] of Object.entries(ALL).filter(([k]) => picked(k))) {
  const tag = label.replace(/[ ・×]/g, '')
  for (const up of [false, true]) {
    const where = `${label}・${up ? '上' : '下'}を読む`
    await test(where, async () => {
      const t = await put(w.kou, '直す前の文です。', up ? 14 : 0)
      const s = await edit(size, w.kou, t, up)
      await s.box.fill('直した文です。'); await sleep(300)
      if (!await reach(s.p)) { await s.save.scrollIntoViewIfNeeded(); await sleep(900) } // 低い画面では、人が「保存」まで送ってから押す
      const a = await at(s.p)
      judge(`${where}：ボタンは画面の中で、横にはみ出さない`, a['キャンセル'][0] >= 0 && a['キャンセル'][0] + a['キャンセル'][2] <= size.width && await reach(s.p), a)
      if (size.width >= 360 && size.text === undefined) judge(`${where}：ボタンは 1 行`, a['保存'][1] === a['キャンセル'][1], a)
      await s.save.click(); await sleep(200)
      judge(`${where}：「保存中…」が見える`, /保存中…/.test(await s.save.evaluate((e) => e.innerText)))
      same(`${where}：「保存中…」で 0px`, a, await at(s.p))
      await s.release(NG); await sleep(300)
      same(`${where}：失敗の理由が出ても 0px`, a, await at(s.p))
      await s.shot(`${tag}-${up ? '上' : '下'}-失敗`)
      if (!await reach(s.p)) console.log('測り', where, '上の知らせの枠が「保存」に重なった')
      await s.clear()
      same(`${where}：枠を閉じても 0px`, a, await at(s.p))
      judge(`${where}：「保存」に指が届く（失敗のあと、枠を閉じて）`, await reach(s.p))
      await t.other(up ? LONG : 'ほかの画面で直した文です。'); await sleep(500)
      const b = await at(s.p)
      await s.save.click(); await sleep(150)
      const c = await at(s.p)
      await s.release('go'); await sleep(700)
      const d = await at(s.p)
      judge(`${where}：ぶつかりの案内が出た`, await s.p.getByText('ほかの画面で、この文に直されています').count() === 1)
      same(`${where}：案内が出ても 0px`, c, d)
      if (JSON.stringify(b) !== JSON.stringify(c)) console.log('測り', where, '頼み直しで理由が消えた分', b['保存'][1], '→', c['保存'][1])
      judge(`${where}：「保存」に指が届く（案内のあと）`, await reach(s.p))
      await s.shot(`${tag}-${up ? '上' : '下'}-案内`)
      const pressed = (await at(s.p))['保存']
      await s.save.click(); await sleep(250)
      const dlg = s.p.getByRole('alertdialog')
      const r = await dlg.getByRole('button', { name: '置き換える' }).evaluate((e) => { const q = e.getBoundingClientRect(); return [q.x, q.y, q.width, q.height] })
      const q = await dlg.getByRole('button', { name: 'やめる' }).evaluate((e) => { const k = e.getBoundingClientRect(); return [k.x, k.y, k.width, k.height] })
      const over = r[0] < pressed[0] + pressed[2] && pressed[0] < r[0] + r[2] && r[1] < pressed[1] + pressed[3] && pressed[1] < r[1] + r[3]
      judge(`${where}：「置き換える」は、押した「保存」と重ならない`, !over, { 置き換える: r, 保存: pressed })
      judge(`${where}：「置き換える」「やめる」は画面の中`, [r, q].every((k) => k[1] >= 0 && k[1] + k[3] <= size.height && k[0] >= 0 && k[0] + k[2] <= size.width), { r, q })
      await s.shot(`${tag}-${up ? '上' : '下'}-窓`)
      // 開いて 0.5 秒は受けない（上の 250ms のあと）。そのあと 1 回だけ送る。
      await sleep(500)
      const n = s.held.length
      await dlg.getByRole('button', { name: '置き換える' }).click(); await sleep(200)
      judge(`${where}：窓が閉じ、1 回送り、フォーカスは欄`, await dlg.count() === 0 && s.held.length === n + 1 && await s.box.evaluate((e) => e === document.activeElement), s.held.length)
      await s.release('go'); await sleep(600)
      judge(`${where}：保存できて、欄が閉じた`, await s.p.locator('.msg-edit').count() === 0 && await s.p.locator(`[data-msg-id="${t.id}"]`).first().getByText('直した文です。').count() === 1)
      await s.cx.close()
    })
    await test(`添付 ${where}`, async () => {
      const t = await put(w.kou, '添付を足す文です。', up ? 14 : 0)
      const s = await edit(size, w.kou, t, up)
      await s.p.locator('.msg-edit input[type=file]').setInputFiles(['a.png', 'b.png', 'c.png'].map((n) => ({ name: n, mimeType: 'image/png', buffer: PNG }))); await sleep(700)
      if (!await reach(s.p)) { await s.save.scrollIntoViewIfNeeded(); await sleep(900) }
      const a = await at(s.p)
      judge(`${where}：帯が見本の並びの中に出る`, await s.p.evaluate(() => { const b = document.querySelector('.msg-edit .attach-band').getBoundingClientRect(), k = document.querySelector('.msg-edit .attach-tray').getBoundingClientRect(); return b.left >= k.left - 0.5 && b.right <= k.right + 0.5 && b.height > 0 }))
      await s.shot(`${tag}-${up ? '上' : '下'}-帯`)
      await s.ups.shift().fulfill(NG); await sleep(500)
      same(`${where}：見本が失敗しても 0px`, a, await at(s.p))
      await s.ups.shift().fulfill(BIG); await sleep(500)
      same(`${where}：断られた行が出ても 0px`, a, await at(s.p))
      await s.ups.shift().fulfill(done()); await sleep(500)
      same(`${where}：終わって帯が消えても 0px`, a, await at(s.p))
      await s.shot(`${tag}-${up ? '上' : '下'}-添付の終わり`)
      const k = await s.p.evaluate(() => [...document.querySelectorAll('.msg-edit .composer-emoji, .msg-edit .composer-attach')].map((e) => { const r = e.getBoundingClientRect(); return [r.width, r.height] }))
      const min = size.width <= 767 ? 44 : 36
      judge(`${where}：絵文字とクリップは ${min}px 四方以上`, k.length === 2 && k.every(([x, y]) => x >= min && y >= min), k)
      await s.cx.close()
    })
  }
  await test(`長い文 ${label}`, async () => {
    const t = await put(w.kou, 'この文は 1 行目がとても長くて、幅の狭い画面では何回も折り返します。\n2 行目の文です。\n3 行目の文です。', 0)
    const s = await edit(size, w.kou, t, false)
    const m = await s.box.evaluate((e) => ({ 中身: e.scrollHeight, 枠: e.clientHeight }))
    judge(`長い文 ${label}：開いた時から、全部の行が欄の中に出ている（上限 240px まで）`, m.中身 <= m.枠 + 1 || m.枠 >= 236, m)
    await s.shot(`${tag}-長い文`)
    // 書きかけで読み込み直しても、同じ高さ。
    await s.box.press('End'); await s.box.pressSequentially('あ'); await sleep(500)
    await s.p.reload(); await s.p.locator('.msg-edit textarea').first().waitFor(); await sleep(1500)
    const n = await s.p.getByRole('textbox', { name: 'メッセージを編集' }).evaluate((e) => ({ 中身: e.scrollHeight, 枠: e.clientHeight }))
    judge(`長い文 ${label}：読み込み直しても同じ`, n.中身 <= n.枠 + 1 || n.枠 >= 236, n)
    await s.cx.close()
  })
  await test(`短い会話 ${label}`, async () => {
    const conv = (await w.owner.post(`/api/workspaces/${w.ws}/channels`, { name: `s${Date.now().toString(36)}`, description: '', is_private: true, client_key: key() })).conversation.id
    const t = await put(conv, '直す前の文です。', 0)
    const s = await edit(size, conv, t, false)
    await s.box.fill('直した文です。'); await sleep(300)
    if (!await reach(s.p)) { await s.save.scrollIntoViewIfNeeded(); await sleep(900) }
    const a = await at(s.p)
    await s.save.click(); await sleep(200); await s.release(NG); await sleep(300)
    const b = await at(s.p)
    await t.other('ほかの画面で直した文です。'); await sleep(400)
    await s.save.click(); await sleep(150); const c = await at(s.p); await s.release('go'); await sleep(600)
    const d = await at(s.p)
    console.log('測り', `短い会話 ${label}`, '失敗で', Math.round(b['保存'][1] - a['保存'][1]), 'px ／ 案内で', Math.round(d['保存'][1] - c['保存'][1]), 'px')
    judge(`短い会話 ${label}：案内のあとも「保存」に指が届く`, await reach(s.p), d)
    await s.shot(`${tag}-短い会話-案内`)
    await s.cx.close()
  })
}
// 保存の返事を待つ間に離れて戻る（列が作り直される）：返事で理由が出ても、ボタンは動かない。
for (const label of ['スマホ 375×667', 'PC 1280×800'].filter(picked)) await test(`離れて戻る ${label}`, async () => {
  const t = await put(w.kou, '直す前の文です。', 14)
  const s = await edit(ALL[label], w.kou, t, true)
  await s.box.fill('直した文です。'); await sleep(300)
  await s.save.click(); await sleep(200)
  const move = async (c) => { await s.p.evaluate((x) => { history.pushState(null, '', x); dispatchEvent(new PopStateEvent('popstate', { state: null })) }, `/w/${w.ws}/c/${c}`); await sleep(700) }
  await move(w.tei); await move(w.kou)
  await s.p.locator('.msg-edit').waitFor()
  await s.p.locator('.msg-edit-buttons').evaluate((e) => { let f = e.parentElement; while (!(f.scrollHeight > f.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(f).overflowY))) f = f.parentElement; f.scrollTop += e.getBoundingClientRect().top - f.getBoundingClientRect().top - 200 }); await sleep(900)
  const a = await at(s.p)
  await s.release(NG); await sleep(400)
  judge(`離れて戻る ${label}：理由が出た`, await s.p.locator('.msg-edit .field-error').count() === 1)
  same(`離れて戻る ${label}：0px`, a, await at(s.p))
  await s.cx.close()
})
finish()
