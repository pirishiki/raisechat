// L-203・Q-1096：検索の欄が、狭い幅・低い画面で横にはみ出さないか。node try/l203-overflow.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, people, screen } from './l203-people.mjs'

const w = await people()
const MORE = { '幅の境目 767×400': { width: 767, height: 400 }, '狭い 320×568': { width: 320, height: 568 }, '低い 667×320': { width: 667, height: 320 }, '低い・文字 2 倍 375×360': { width: 375, height: 360, text: 2 } }
for (const [at, size] of Object.entries({ ...SIZES, ...MORE })) {
  await test(`検索の欄 ${at}`, async () => {
    const { cx, p } = await screen(w, `/w/${w.ws}/search`, { size })
    await p.locator('.search-form input').first().waitFor(); await sleep(300)
    const seen = await p.evaluate(() => {
      const form = document.querySelector('.search-form'), f = form.getBoundingClientRect()
      const kids = [...form.querySelectorAll('input, select, button, label, p')].filter((e) => e.getClientRects().length > 0 && !e.classList.contains('visually-hidden'))
      const cut = kids.map((e) => ({ what: e.tagName, r: e.getBoundingClientRect() })).filter(({ r }) => r.left < f.left - 0.5 || r.right > f.right + 0.5 || r.right > innerWidth + 0.5)
      // 縦に詰めた時に、欄どうしが重ならないか（直しで、横の代わりに縦でつぶれていないかを見る）。
      const blocks = [...form.children].filter((e) => e.getClientRects().length > 0 && !e.classList.contains('visually-hidden')).map((e) => e.getBoundingClientRect())
      const over = blocks.filter((a, i) => blocks.some((b, j) => j > i && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5)).length
      // 欄が枠の下にはみ出して、下の結果に重なっていないか。
      const below = Math.max(...blocks.map((b) => b.bottom)) - f.bottom
      return { cut: cut.map((c) => [c.what, Math.round(c.r.left), Math.round(c.r.right)]), wide: form.scrollWidth - form.clientWidth, page: document.documentElement.scrollWidth - innerWidth, over, below: Math.round(below), high: Math.round(f.height) }
    })
    judge(`検索の欄 ${at} 横にはみ出さない`, seen.cut.length === 0 && seen.wide <= 0 && seen.page <= 0, seen)
    judge(`検索の欄 ${at} 欄どうし・下の結果と重ならない`, seen.over === 0 && seen.below <= 0, seen)
    await p.screenshot({ path: `${OUT}/overflow-${name}-${at.replaceAll(/[^\p{L}\p{N}]/gu, '')}.png` })
    await cx.close()
  })
}
finish()
