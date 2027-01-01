// L-203 の段 5：枠に隠れた新着は既読にしない。閉じて 1 秒ほどで既読にする（K17・I10・Q-1031・残103）。node try/l203-read.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { people, screen } from './l203-people.mjs'

const w = await people()
await test('短い会話', async () => {
  // 低い窓で、乙の失敗 3 件を枠に出したまま、まだ 0 件の丁を見る：1 つ目の新着が、上の端＝枠の下に入る。
  const { cx, p, release } = await screen(w, `/w/${w.ws}/c/${w.otsu}`, { size: { width: 1280, height: 420 }, hold: '**/reactions/*' })
  const reads = []
  p.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith(`/conversations/${w.tei}/read`)) reads.push(r.postData()) })
  await p.locator('.reaction-mine').nth(5).waitFor()
  for (const i of [5, 4, 3]) { await p.locator('.reaction-mine').nth(i).click(); await sleep(600) }
  await p.evaluate((path) => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate', { state: null })) }, `/w/${w.ws}/c/${w.tei}`)
  await p.getByRole('heading', { name: /tei/ }).first().waitFor(); await sleep(1500)
  for (let i = 0; i < 3; i++) { await release(); await sleep(600) }
  const count = reads.length
  await w.say(w.others[0], w.tei, '隠れる新着')
  await p.getByText('隠れる新着').waitFor(); await sleep(1500)
  const over = await p.evaluate(() => { const f = document.querySelector('.away-notices').getBoundingClientRect(), m = [...document.querySelectorAll('[data-msg-id]')].at(-1).getBoundingClientRect(); return { frame: f.bottom, top: m.top, bottom: m.bottom } })
  judge('新着が枠に重なっている（この場面の前提）', over.top < over.frame, over)
  judge('重なる間は既読を送らない', reads.length === count, reads)
  await p.screenshot({ path: `${OUT}/read-${name}.png` })
  while ((await p.locator('.away-notice button').count()) > 0) { await p.locator('.away-notice button').first().click(); await sleep(650) }
  const closed = Date.now()
  while (reads.length === count && Date.now() - closed < 5000) await sleep(50)
  judge('全部閉じると既読を送る', reads.length > count, reads)
  await w.say(w.others[0], w.tei, '見える新着')
  const n = reads.length
  await p.getByText('見える新着').waitFor(); await sleep(1500)
  judge('枠がなければ、新着はすぐ既読', reads.length > n, reads)
  await cx.close()
})
finish()
