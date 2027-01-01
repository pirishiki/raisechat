// L-203 の段 10：会話の見出し（「←」・名前・メンバーの印と数・「…」）。node try/l203-head.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { people, screen, shifted, boxes } from './l203-people.mjs'

const w = await people()
const LONG = 'とても長いチャンネルの名前を付けたときの見え方を確かめるための部屋'
const long = (await w.owner.post(`/api/workspaces/${w.ws}/channels`, { name: LONG, description: '', is_private: true, client_key: crypto.randomUUID() })).conversation.id
const KINDS = { '非公開': w.kou, '公開': w.otsu, '入っていない': w.hei, '長い名前': long }

const measure = (p) => p.evaluate(() => {
  const head = document.querySelector('.ws-main-header')
  const r = (s) => { const e = head.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom } }
  const h2 = head.querySelector('h2')
  return { width: innerWidth, scroll: document.documentElement.scrollWidth, back: r('.back-button'), title: r('h2'), count: r('.ws-members-count'), dots: r('.channel-dots'), cut: h2.scrollWidth - h2.clientWidth }
})

for (const width of [320, 375, 1280]) {
  for (const text of [1, 2]) {
    const size = { width, height: width === 1280 ? 800 : 667, ...(text === 2 ? { text } : {}) }
    for (const [kind, conv] of Object.entries(KINDS)) {
      const at = `${width}・文字 ${text} 倍・${kind}`
      await test(at, async () => {
        const { cx, p } = await screen(w, `/w/${w.ws}/c/${conv}`, { size })
        await p.locator('.ws-main-header .ws-members-count').waitFor()
        const m = await measure(p)
        const items = [m.back, m.title, m.count, m.dots].filter(Boolean)
        judge(`${at} 横にはみ出さない`, m.scroll <= m.width && items.every((i) => i.x >= 0 && i.r <= m.width + 0.5), m)
        const row = [m.back, m.count, m.dots].filter(Boolean)
        judge(`${at} メンバーと「…」は名前と同じ段`, row.every((i) => i.y < m.title.b && i.b > m.title.y), m)
        judge(`${at} 名前が読める（幅がある）`, m.title.w >= 40, m)
        judge(`${at} 「…」は抜けられる時だけ`, (m.dots !== null) === (kind !== '入っていない'), m)
        if (m.dots !== null && width < 768) judge(`${at} 「…」は 44px`, m.dots.w >= 43.5 && m.dots.h >= 43.5, m.dots)
        await p.screenshot({ path: `${OUT}/head-${name}-${width}-${text}-${conv}.png`, clip: { x: 0, y: 0, width, height: 200 } })
        await cx.close()
      })
    }
  }
}

for (const [at, size] of Object.entries({ 'PC': { width: 1280, height: 800 }, 'スマホ': { width: 375, height: 667 } })) {
  await test(`「…」の開け閉め ${at}`, async () => {
    const { cx, p } = await screen(w, `/w/${w.ws}/c/${w.kou}`, { size })
    const dots = p.locator('.channel-dots')
    const menu = p.getByRole('menu')
    const b = await dots.boundingBox()
    const press = () => p.mouse.click(b.x + b.width / 2, b.y + b.height / 2)
    await press(); await menu.waitFor()
    await press(); await sleep(700)
    judge(`${at} 0.5 秒の内の 2 回目で閉じない`, await menu.count() === 1)
    const red = await p.getByRole('menuitem').evaluate((e) => getComputedStyle(e).color)
    judge(`${at} 項目は赤い`, /rgb\((2[0-5]\d|1[5-9]\d), \d{1,3}, \d{1,3}\)/.test(red), red)
    await p.screenshot({ path: `${OUT}/head-${name}-menu-${at}.png` })
    await press(); await sleep(900)
    judge(`${at} もう一度押すと閉じて、開き直さない`, await menu.count() === 0)
    judge(`${at} フォーカスは「…」`, await dots.evaluate((e) => e === document.activeElement), await p.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)))
    // 閉じてすぐ同じ所を押すと、2 回押しの守り（lib/repeatPress.ts）が受けないので、上で少し待つ。
    await press(); await menu.waitFor(); await p.keyboard.press('Escape'); await sleep(300)
    judge(`${at} Esc で閉じて「…」へ`, await menu.count() === 0 && await dots.evaluate((e) => e === document.activeElement))
    await press(); await menu.waitFor(); await sleep(600)
    await p.getByRole('menuitem').click()
    const question = p.getByText('から抜けますか')
    await question.waitFor(); await sleep(400)
    judge(`${at} 確かめの問いにフォーカス（M10）`, await question.evaluate((e) => e === document.activeElement), await p.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)))
    await p.getByRole('button', { name: 'やめる' }).click(); await sleep(300)
    judge(`${at} 「やめる」で「…」へ`, await dots.evaluate((e) => e === document.activeElement), await p.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)))
    await cx.close()
  })
  await test(`公開を抜ける返事待ち ${at}`, async () => {
    const { cx, p, held, release } = await screen(w, `/w/${w.ws}/c/${w.otsu}`, { size, hold: '**/leave' })
    await p.locator('.channel-dots').waitFor(); await sleep(300)
    const before = await boxes(p)
    await p.locator('.channel-dots').click(); await p.getByRole('menu').waitFor(); await sleep(600)
    await p.getByRole('menuitem').click(); await sleep(600)
    judge(`${at} 返事待ちでも 0px`, shifted(before, await boxes(p)).length === 0, shifted(before, await boxes(p)))
    await p.screenshot({ path: `${OUT}/head-${name}-leaving-${at}.png` })
    await p.locator('.channel-dots').click(); await p.getByRole('menu').waitFor()
    judge(`${at} 中は押せない「抜けています…」`, await p.getByRole('menuitem', { name: '抜けています…' }).getAttribute('aria-disabled') === 'true')
    await p.keyboard.press('Escape')
    await release(); await sleep(600)
    judge(`${at} 失敗しても 0px・文は枠`, held.length === 0 && shifted(before, await boxes(p)).length === 0 && (await p.locator('.away-notice').innerText()).includes('#otsu から抜けられませんでした。'), shifted(before, await boxes(p)))
    await cx.close()
  })
}
finish()
