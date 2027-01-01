// L-203 の段 18：入力欄。添付の見本・帯・案内が出入りしても、「送信」と、ほかの押せる物が動かない（表⑩・Q-1046・1047・1067）。
// node try/l203-composer.mjs <ブラウザー>。写真は TRY_OUT。
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, people, screen } from './l203-people.mjs'

const w = await people()
const ALL = { 'スマホ 375×667': SIZES['スマホ 375×667'], 'スマホ・文字 2 倍': SIZES['スマホ・文字 2 倍'], '低い 375×300': { width: 375, height: 300 }, '狭い 320×568': { width: 320, height: 568 }, 'PC 1280×800': SIZES['PC 1280×800'] }
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAF0lEQVR42mP8z8Dwn4EIwESMolGF1FcIAD2cAhCPwB6TAAAAAElFTkSuQmCC', 'base64')
const files = (names) => names.map((n) => ({ name: n, mimeType: n.endsWith('.mp4') ? 'video/mp4' : 'image/png', buffer: PNG }))
let id = 900000
const done = (fileName) => ({ status: 201, contentType: 'application/json', body: JSON.stringify({ attachment: { id: id++, kind: fileName.endsWith('.mp4') ? 'video' : 'image', content_type: fileName.endsWith('.mp4') ? 'video/mp4' : 'image/png', size_bytes: 80, file_name: fileName, width: 8, height: 8 } }) })
const NG = { status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'x' }) }
const BIG = { status: 413, contentType: 'application/json', body: JSON.stringify({ code: 'attachment_too_large', message: '大きすぎます' }) }

// 入力欄の中の、押せる物の場所（名前 → 四角）。
const at = (p) => p.evaluate(() => Object.fromEntries([...document.querySelectorAll('.composer button, .composer textarea')].map((e) => { const r = e.getBoundingClientRect(); return [e.getAttribute('aria-label') ?? e.textContent.trim(), [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10)] })))
// 両方にある物のうち、動いた物。
const moved = (a, b) => Object.keys(a).filter((k) => k in b && String(a[k]) !== String(b[k])).map((k) => `${k} ${a[k]} → ${b[k]}`)
const fixed = (what, a, b, only = null) => { const m = moved(a, b).filter((x) => only === null || only.test(x)); judge(what, m.length === 0, m) }
const ROW = /^(送信|絵文字|ファイルを添付|メッセージ)/

async function open(size) {
  const s = await screen(w, `/w/${w.ws}/c/${w.kou}`, { size })
  const ups = [], sends = [], outs = []
  await s.cx.route(/\/attachments\?/, (r) => void ups.push(r))
  await s.cx.route(/\/messages$/, (r) => (r.request().method() === 'POST' ? void sends.push(r) : r.continue()))
  await s.cx.route('**/api/logout', (r) => void outs.push(r))
  const pick = async (...names) => { const n = ups.length; await s.p.locator('.composer input[type=file]').setInputFiles(files(names)); for (let i = 0; i < 50 && ups.length < Math.min(3, n + names.length); i++) await sleep(100); await sleep(150) }
  // 着く順は、選んだ順とは限らない（大きさを調べ終えた順）。どのファイルに答えるかを決めたい時は、名前で選ぶ。
  const reply = async (answer, file = null) => { const i = file === null ? 0 : ups.findIndex((r) => new URL(r.request().url()).searchParams.get('name') === file); await ups.splice(i, 1)[0].fulfill(answer); await sleep(250) }
  const shot = (what) => s.p.screenshot({ path: `${OUT}/composer-${name}-${what}.png` })
  return { ...s, ups, sends, outs, pick, reply, shot, box: s.p.locator('.composer textarea') }
}

for (const [label, size] of Object.entries(ALL)) {
  const tag = label.replace(/[ ・×]/g, '')
  await test(`1 つ上げる ${label}`, async () => {
    const s = await open(size)
    await s.box.fill('次の文')
    await sleep(200)
    const empty = await at(s.p)
    await s.pick('a.png')
    const up = await at(s.p)
    fixed(`${label}：見本が出ても、ボタンの列は 0px`, empty, up, ROW)
    judge(`${label}：帯は全文が見え、「×」に重ならず、見本の並びの中`, await s.p.evaluate(() => {
      const b = document.querySelector('.attach-band').getBoundingClientRect(), t = document.querySelector('.attach-tray').getBoundingClientRect(), x = document.querySelector('.attach-remove').getBoundingClientRect(), r = document.querySelector('.composer-row').getBoundingClientRect()
      return b.top >= x.bottom && b.bottom <= r.top && b.right <= t.right + 0.5 && b.left >= t.left - 0.5
    }), await s.p.evaluate(() => ['.attach-band', '.attach-tray', '.attach-remove', '.composer-row'].map((q) => { const r = document.querySelector(q).getBoundingClientRect(); return [q, r.top, r.bottom] })))
    await s.shot(`${tag}-1つ`)
    await s.reply(done('a.png'))
    fixed(`${label}：終わって帯と線が消えても、全部 0px`, up, await at(s.p))
    await s.cx.close()
  })
  await test(`5 つ・失敗・案内 ${label}`, async () => {
    const s = await open(size)
    await s.box.fill('前の文')
    await s.p.getByRole('button', { name: '送信' }).click()
    await s.box.fill('次の文')
    await s.pick('a.png', 'とても長い名前の動画です.mp4', 'c.png', 'd.png', 'e.png')
    await sleep(600)
    await s.shot(`${tag}-5つ`)
    let b = await at(s.p)
    await s.sends.shift().abort(); await sleep(400)
    let n = await at(s.p)
    fixed(`${label}：「送れなかったメッセージがあります」が出ても、欄の押せる物は全部 0px`, b, n)
    await s.shot(`${tag}-送れなかった案内`)
    b = n; await s.reply(NG, 'a.png'); n = await at(s.p)
    fixed(`${label}：見本が失敗しても、見本の「×」も欄の押せる物も、全部 0px（Q-1099）`, b, n)
    judge(`${label}：理由と「もう一度」は、見本の並びより上の行`, await s.p.evaluate(() => {
      const row = document.querySelector('.attach-reason'), v = document.querySelector('.attach-previews').getBoundingClientRect()
      return row.querySelector('.attach-retry') !== null && /a\.png/.test(row.textContent) && row.getBoundingClientRect().bottom <= v.top && document.querySelectorAll('.attach-preview .attach-error').length === 0
    }))
    const again = 'a.png をもう一度アップロード'
    judge(`${label}：「もう一度」は ${size.width <= 767 ? 44 : 24}px 以上の高さ`, n[again]?.[3] >= (size.width <= 767 ? 44 : 24), n[again])
    await s.shot(`${tag}-失敗`)
    b = n; await s.reply(BIG, 'c.png'); n = await at(s.p)
    fixed(`${label}：返事で断られても、見本の「×」も欄の押せる物も、全部 0px（Q-1109）`, b, n)
    judge(`${label}：断られた見本は赤い枠で残り、行は名前と理由だけ`, await s.p.evaluate(() => {
      const bad = document.querySelector('.attach-preview-refused'), row = [...document.querySelectorAll('.attach-reason')].find((e) => /c\.png/.test(e.textContent))
      const red = getComputedStyle(document.querySelector('.attach-preview-failed .attach-thumb')).borderTopColor
      return bad?.querySelector('.attach-remove')?.getAttribute('aria-label') === 'c.png を外す' && getComputedStyle(bad.querySelector('.attach-thumb')).borderTopColor === red && row.querySelectorAll('button').length === 0
    }))
    await s.shot(`${tag}-断られた行`)
    judge(`${label}：「送信」は画面の中`, n['送信'][1] >= 0 && n['送信'][1] + n['送信'][3] <= size.height, n['送信'])
    b = n; await s.reply(NG); n = await at(s.p)
    fixed(`${label}：続けて失敗しても、先の行の「もう一度」「×」も、見本の「×」も、全部 0px`, b, n)
    await s.shot(`${tag}-続けて失敗`)
    while (s.ups.length > 0) { b = n; await s.reply(done('c.png')); n = await at(s.p); fixed(`${label}：残りが終わっても、全部 0px`, b, n) }
    b = n
    await s.p.getByRole('button', { name: '取り消す' }).first().evaluate((e) => e.click()); await sleep(300)
    fixed(`${label}：案内が消えても、欄の押せる物は全部 0px`, b, await at(s.p))
    await s.cx.close()
  })
  await test(`ログアウト中・大きさ ${label}`, async () => {
    const s = await open(size)
    await s.box.fill('次の文')
    await sleep(200)
    const b = await at(s.p)
    for (const k of ['絵文字を入れる', 'ファイルを添付']) {
      const min = size.width <= 767 ? 44 : 36
      judge(`${label}：${k} は ${min}px 四方以上`, b[k][2] >= min && b[k][3] >= min, b[k])
    }
    judge(`${label}：ボタンの列は折り返さず、横にはみ出さない`, b['絵文字を入れる'][0] < b['ファイルを添付'][0] && b['ファイルを添付'][0] < b['送信'][0] && b['送信'][0] + b['送信'][2] <= size.width, b)
    // 一覧の列のログアウトを、画面を移らずに押す（スマホの幅では隠れているので、じかに押す）。
    const pressed = await s.p.evaluate(() => { const x = [...document.querySelectorAll('button')].find((e) => e.textContent.startsWith('ログアウト')); x?.click(); return x !== undefined })
    await sleep(400)
    if (pressed && s.outs.length === 1) {
      const n = await at(s.p)
      judge(`${label}：「ログアウトしています」が出た`, await s.p.getByText('ログアウトしています。この間は').isVisible())
      fixed(`${label}：出ても 0px`, b, n)
      await s.outs.shift().fulfill(NG); await sleep(400)
      fixed(`${label}：消えても 0px`, n, await at(s.p))
    } else judge(`${label}：ログアウトを押せた`, false, String(pressed))
    await s.cx.close()
  })
}
finish()
