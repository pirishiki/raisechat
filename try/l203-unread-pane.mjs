// L-203 の段 11（L-244・残8・残108）：会話を読めない時の理由と「もう一度試す」が、低い画面でも全部見える。
// node try/l203-unread-pane.mjs <ブラウザー>。全部は入らない大きさがあれば NG で出る（Q-1034：その時はユーザーにもう一度聞く）。
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { people, screen } from './l203-people.mjs'

const w = await people()
const GET = /\/conversations\/\d+\/messages(\?.*)?$/
const POST_BODY = JSON.stringify({ code: 'not_allowed', message: 'いまは操作できません。' })
const input = (p) => p.getByRole('textbox', { name: 'メッセージ' })
// 画面の中の移動（読み込み直さないので、覚え・止めた頼みが残る）。
const move = async (p, path) => { await p.evaluate((x) => { history.pushState(null, '', x); dispatchEvent(new PopStateEvent('popstate', { state: null })) }, path); await sleep(500) }

// 読めない列になる前に、下の状態を作る。
const STATES = {
  '薄いなし': async () => {},
  '送っている': async (p) => { await p.route('**/messages', (r) => (r.request().method() === 'POST' ? undefined : r.fallback())); await input(p).fill('送っている文'); await input(p).press('Enter') },
  '送れなかった': async (p) => { await p.route('**/messages', (r) => (r.request().method() === 'POST' ? r.abort() : r.fallback())); for (const t of ['一つ目', '二つ目']) { await input(p).fill(t); await input(p).press('Enter'); await sleep(300) } },
  '断られた': async (p) => { await p.route('**/messages', (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 403, contentType: 'application/json', body: POST_BODY }) : r.fallback())); await input(p).fill('断られる文'); await input(p).press('Enter') },
  '編集中': async (p) => { const row = p.locator('[data-msg-id]').last(); await row.hover(); if (await row.locator('[data-action="more"]').isVisible()) { await row.locator('[data-action="more"]').click(); await sleep(600); await p.locator('[data-menu="edit"]').click() } else await row.locator('[data-action="edit"]').click(); await row.locator('textarea').fill('直している途中の文\n2 行目\n3 行目') },
}

const seen = (p) => p.evaluate(() => {
  const box = document.querySelector('.ws-main .load-failed')
  if (!box) return null
  const whole = (e) => { const r = e.getBoundingClientRect(); const at = (x, y) => box.contains(document.elementFromPoint(x, y)); return r.top >= 0 && r.bottom <= innerHeight + 0.5 && at(r.left + 2, r.top + 2) && at(r.right - 2, r.bottom - 2) }
  return { reason: whole(box.querySelector('[role="alert"]')), retry: whole(box.querySelector('button')), box: Math.round(box.getBoundingClientRect().height), pane: Math.round(document.querySelector('.ws-main .ws-messages').getBoundingClientRect().height) }
})

for (const height of [667, 360, 300]) {
  for (const [what, prepare] of Object.entries(STATES)) {
    const at = `375×${height} ${what}`
    await test(at, async () => {
      const { cx, p } = await screen(w, `/w/${w.ws}/c/${w.kou}`, { size: { width: 375, height: 667 } })
      await p.locator('[data-msg-id]').first().waitFor()
      await prepare(p)
      await sleep(400)
      await move(p, `/w/${w.ws}/c/${w.tei}`)
      await p.route(GET, (r) => (r.request().method() === 'GET' ? r.abort() : r.fallback()))
      await move(p, `/w/${w.ws}/c/${w.kou}`)
      await p.locator('.load-failed').waitFor()
      await p.setViewportSize({ width: 375, height }); await sleep(500)
      const got = await seen(p)
      judge(`${at} 理由と「もう一度試す」が全部見える`, got !== null && got.reason && got.retry, got)
      await p.screenshot({ path: `${OUT}/unread-${name}-${height}-${what}.png` })
      await cx.close()
    })
  }
}
finish()
