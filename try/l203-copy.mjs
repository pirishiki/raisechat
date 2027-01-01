// L-203 の段 17：コピーの札が、行を動かさず、画面の中に収まり、押しを下へ通すか（残40・H2）。node try/l203-copy.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
for (let i = 7; i <= 30; i++) await w.say(w.owner, w.otsu, `${i} 行目の文です。`)
// コピーできたことにする（本物の書きこみは、ブラウザーごとに許しの形がちがう）。
const allow = (p) => p.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.resolve() }, configurable: true }))
// 札の四角。中に全部入っているか。
const note = (p) => p.evaluate(() => {
  const all = [...document.querySelectorAll('.copy-note')]
  if (all.length !== 1) return { n: all.length }
  const r = all[0].getBoundingClientRect()
  const under = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
  return { n: 1, text: all[0].textContent, inside: r.left >= 7.5 && r.top >= 7.5 && r.right <= innerWidth - 7.5 && r.bottom <= innerHeight - 7.5, pass: under !== null && under.closest('.copy-note') === null, at: [r.x, r.y, r.width, r.height].map(Math.round) }
})
const pic = (what, at) => `${OUT}/copy-${name}-${`${what}-${at}`.replaceAll(/[^\p{L}\p{N}-]/gu, '')}.png`

for (const at of ['スマホ 375×667', '低い 375×360', 'スマホ・文字 2 倍', 'PC 1280×800']) {
  await test(`本文 ${at}`, async () => {
    const { cx, p } = await screen(w, `/w/${w.ws}/c/${w.otsu}`, { size: SIZES[at] })
    await p.getByText('30 行目の文です。').waitFor(); await allow(p); await sleep(600)
    // 一番下の行（右下の端）と、見えている一番上の行。
    for (const where of ['下の端', '上の端']) {
      const id = await p.evaluate((w2) => {
        const list = document.querySelector('.ws-messages').getBoundingClientRect()
        const seen = [...document.querySelectorAll('li[data-msg-id]')].filter((e) => { const r = e.getBoundingClientRect(); return r.top >= list.top && r.bottom <= list.bottom + 1 })
        return (w2 === '下の端' ? seen.at(-1) : seen[0]).dataset.msgId
      }, where)
      const row = p.locator(`li[data-msg-id="${id}"]`)
      if (at.startsWith('PC')) { await row.hover(); await sleep(200) }
      const before = await boxes(p, '.ws-messages')
      if (at.startsWith('PC')) await row.locator('[data-action="copy"]').click()
      else { await row.locator('.row-dots').click(); await sleep(500); await p.getByRole('menuitem', { name: '本文をコピー' }).click() }
      await sleep(350)
      const n = await note(p)
      judge(`本文 ${at} ${where} 札が 1 つ・画面の中・押しは下へ通る`, n.n === 1 && n.text === '本文をコピーしました。' && n.inside && n.pass, n)
      const after = await boxes(p, '.ws-messages')
      judge(`本文 ${at} ${where} 行は 0px`, shifted(before, after).length === 0, shifted(before, after))
      await p.screenshot({ path: pic(where, at) })
      await sleep(2100)
      judge(`本文 ${at} ${where} 少しで消える`, (await note(p)).n === 0, await note(p))
    }
    await cx.close()
  })
  await test(`リンク ${at}`, async () => {
    const { cx, p } = await screen(w, `/w/${w.ws}/settings`, { size: SIZES[at] })
    const button = p.locator('button[data-copy]').first(); await button.waitFor(); await allow(p)
    await button.scrollIntoViewIfNeeded(); await sleep(400)
    const before = await boxes(p)
    await button.click(); await sleep(350)
    const n = await note(p)
    judge(`リンク ${at} 札が 1 つ・画面の中・押しは下へ通る`, n.n === 1 && n.text === 'コピーしました' && n.inside && n.pass, n)
    judge(`リンク ${at} 0px`, shifted(before, await boxes(p)).length === 0, shifted(before, await boxes(p)))
    await p.screenshot({ path: pic('リンク', at) })
    // 札の真ん中を押す：下の物に届く。
    const got = await p.evaluate(([x, y, ww, h]) => new Promise((done) => { addEventListener('click', (e) => done(e.target.closest('.copy-note') === null), { once: true, capture: true }); document.elementFromPoint(x + ww / 2, y + h / 2).click() }), n.at)
    judge(`リンク ${at} 札の上を押すと、下の物に届く（H2）`, got)
    await cx.close()
  })
}
finish()
