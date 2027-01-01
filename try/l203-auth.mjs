// L-203 の段 12・14：ログイン・登録・ワークスペースを作る・招待の画面で、失敗や欄の断りが枠に出ても、欄とボタンが動かず、直す欄が枠に隠れないか。node try/l203-auth.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { NG, SIZES, boxes, madeReady, people, screen, shifted } from './l203-people.mjs'

const w = await people()
// 調べる時だけ使う：AUTH_ONLY＝画面の名前を 1 つに絞る。AUTH_SLOW＝ワークスペースの一覧の返事を遅らせるミリ秒（遅い機械のまね）。
const { AUTH_ONLY = '', AUTH_SLOW = '0' } = process.env
const NOBODY = { cookies: [], origins: [] }
const refuse = (fields) => ({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'validation', message: '入力を見直してください。', fields }) })
const WRONG = { status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'invalid_credentials', message: 'ユーザー ID かパスワードが違います。' }) }
const long = await w.owner.post('/api/workspaces', { name: 'とても長いワークスペースの名前を付けた時も枠に収まるかを見るための名前です。', client_key: crypto.randomUUID() })
const longToken = (await w.owner.post(`/api/workspaces/${long.workspace.id}/invites`, { client_key: crypto.randomUUID() })).invite.token

const PAGES = [
  { what: 'ログイン', path: '/login', state: NOBODY, fill: [['#login-id', 'nobody_here'], ['#login-password', 'Frame-check-2027-one']], send: 'ログイン', lead: 'ログインできませんでした。', refusals: [['違う', WRONG, '#login-password']] },
  { what: '登録', path: '/signup', state: NOBODY, fill: [['#signup-login-id', 'nobody_here'], ['#signup-display-name', '枠の人'], ['#signup-password', 'Frame-check-2027-one']], send: '登録する', lead: '登録できませんでした。',
    refusals: [['上の欄', refuse({ login_id: 'この ID は使われています。' }), '#signup-login-id'], ['下の欄', refuse({ password: 'よく使われるパスワードです。ほかの物にしてください。' }), '#signup-password'], ['3 つの欄', refuse({ login_id: 'この ID は使われています。', display_name: '表示名は 1〜30 文字にしてください。', password: 'よく使われるパスワードです。ほかの物にしてください。' }), '#signup-login-id']] },
  { what: 'ワークスペースを作る', path: '/workspaces/new', ready: madeReady, fill: [['main input[type="text"]', '新しい場所']], send: '作る', lead: '作れませんでした。', refusals: [['名前', refuse({ name: '名前は 1〜50 文字にしてください。' }), 'main input[type="text"]']] },
  { what: '招待から参加', path: `/invite/${longToken}`, state: w.others[0].state, fill: [], send: '参加する', lead: '参加できませんでした。', refusals: [] },
]
// 画面の送りは引いて比べる（欄を見せるために送るのは、決まりどおり。送っても、物どうしの間は変わらない）。
const fromTop = (list) => { const y = Number(list.find((b) => b.what.startsWith('H1')).at.split(',')[1]); return list.map((b) => { const [x, t, w2, h] = b.at.split(',').map(Number); return { what: b.what, at: [x, Math.round((t - y) * 10) / 10, w2, h].join() } }) }
// 欄の上の端と下の端が、画面の中にあり、枠の下に入っていないか。
// half：3 つの欄の断りが 1 つの枠に並ぶ時は、枠が高くなる。直す欄の下側（打つ字が見える所）が見えていればよい（Q-1094。ユーザーが決めた）。
const uncovered = (p, sel, half = false) => p.locator(sel).first().evaluate((e, half) => {
  const r = e.getBoundingClientRect()
  const at = (half ? [r.bottom - 2] : [r.top + 2, r.bottom - 2]).map((y) => document.elementFromPoint(r.x + 20, y))
  return { ok: at.every((x) => x !== null && (x === e || e.contains(x) || x.contains(e)) && x.closest('.away-notices') === null), focused: document.activeElement === e, top: r.top, bottom: r.bottom, high: innerHeight }
}, half)

for (const at of ['PC 1280×800', 'スマホ 375×667', '低い 375×360', 'スマホ・文字 2 倍']) {
  const pic = (what) => `${OUT}/auth-${name}-${`${what}-${at}`.replaceAll(/[^\p{L}\p{N}-]/gu, '')}.png`
  for (const g of PAGES.filter((x) => AUTH_ONLY === '' || x.what === AUTH_ONLY)) {
    for (const [how, answer, field] of [['失敗', NG, null], ...g.refusals]) {
      await test(`${g.what} ${how} ${at}`, async () => {
        const { cx, p, held, release } = await screen(w, g.path, { size: SIZES[at], hold: '**/api/**', ...(g.state ? { state: g.state } : {}) })
        if (AUTH_SLOW !== '0') { await cx.route('**/api/workspaces', async (r) => { if (r.request().method() === 'GET') await sleep(Number(AUTH_SLOW)); await r.fallback().catch(() => {}) }); await p.reload() }
        const button = p.locator('main').getByRole('button', { name: g.send, exact: true })
        await button.waitFor(); await g.ready?.(p)
        for (const [sel, text] of g.fill) await p.locator(sel).first().fill(text)
        await button.scrollIntoViewIfNeeded(); await sleep(300)
        const raw = await boxes(p), before = fromTop(raw)
        await button.click(); await sleep(250)
        judge(`${g.what} ${how} ${at} 頼みは 1 つ`, held.length === 1, held.map((r) => r.request().url()))
        judge(`${g.what} ${how} ${at} 返事を待つ間 0px`, shifted(raw, await boxes(p)).length === 0, shifted(raw, await boxes(p)))
        await release(answer); await sleep(400)
        const text = await p.locator('.away-notice').allInnerTexts()
        judge(`${g.what} ${how} ${at} 枠に 1 件だけ出る`, text.length === 1 && text[0].includes(g.lead) && await p.locator('main [role="alert"]:not(:empty)').count() === 0, text)
        judge(`${g.what} ${how} ${at} 出て 0px`, shifted(before, fromTop(await boxes(p))).length === 0, shifted(before, fromTop(await boxes(p))))
        if (field === null) judge(`${g.what} ${how} ${at} 画面も送らない`, shifted(raw, await boxes(p)).length === 0, shifted(raw, await boxes(p)))
        else {
          const seen = await uncovered(p, field, how === '3 つの欄')
          judge(`${g.what} ${how} ${at} 直す欄にフォーカスがあり、枠に隠れない`, seen.ok && seen.focused, seen)
        }
        await p.screenshot({ path: pic(`${g.what}-${how}`) })
        if (field !== null) {
          // 打ち直すと、その欄の分が消える。消えても 0px。
          const shown = fromTop(await boxes(p))
          await sleep(600); await p.locator(field).first().press('End'); await p.keyboard.type('x'); await sleep(200)
          const left = await p.locator('.away-notice').count()
          judge(`${g.what} ${how} ${at} 打ち直すと消える・0px`, left === (how === '3 つの欄' ? 1 : 0) && shifted(shown, fromTop(await boxes(p))).length === 0, [left, ...shifted(shown, fromTop(await boxes(p)))])
        }
        await cx.close()
      })
    }
  }
}
finish()
