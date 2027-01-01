// L-203 の段 15（残18）：「作る」を続けて 2 回押した時、確かめ「もう 1 つ作りますか？」が入れ替わって出た瞬間の 2 回目で、2 つできないか。
// 断りの文が枠に出入りしても、画面が動かないか。node try/l203-create.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, boxes, madeReady, people, screen, shifted } from './l203-people.mjs'

const w = await people()
const pic = (what, at) => `${OUT}/create-${name}-${`${what}-${at}`.replaceAll(/[^\p{L}\p{N}-]/gu, '')}.png`
const count = (p) => p.evaluate(async () => (await (await fetch('/api/workspaces')).json()).workspaces.length)
const links = (p) => p.evaluate(async (ws) => (await (await fetch(`/api/workspaces/${ws}/invites`)).json()).invites.length, w.ws)

// 「少し前に作った」と断られるのは、作ってから少しの間だけ。だから 1 回ごとに、本物のサーバーで先に 1 つ作っておく。
let serial = 0, made = 0, madeLink = 0, last = '', who = w.owner
const makeFirst = async (what) => {
  // ワークスペースは、大きさごとに別の人で 1 回だけ作る（作る回数の制限に当たらないように）。
  if (what === 'ワークスペース') { if (made !== serial) { made = serial; last = `先に作った ${serial}`; await who.post('/api/workspaces', { name: last, client_key: crypto.randomUUID() }) } return }
  // リンクも、大きさごとに 1 回だけ（同じわけ）。
  if (madeLink === serial) return
  madeLink = serial
  const list = await w.owner.cx.pages()[0].evaluate(async (ws) => (await (await fetch(`/api/workspaces/${ws}/invites`)).json()).invites, w.ws)
  if (list.length > 3) await w.owner.post(`/api/workspaces/${w.ws}/invites/${list[0].id}/revoke`)
  await w.owner.post(`/api/workspaces/${w.ws}/invites`, { client_key: crypto.randomUUID(), after_id: Math.max(...list.map((l) => l.id)) })
}
// 返事が画面に出たと同時（gap 0）と、少しあと。0.5 秒より前は、どれも効かない決まり。
// 確かめが開いた時は、問いの文が見えるように画面を送ることがある（押した結果）。その送りは引いて、物どうしの間だけを比べる。
// 枠の文の出入りで送られないことは、scrollY で別に見る。
const fromTop = (list) => { const y = Number(list.find((b) => b.what.startsWith('H1')).at.split(',')[1]); return list.map((b) => { const [x, t, ww, h] = b.at.split(',').map(Number); return { what: b.what, at: [x, Math.round((t - y) * 10) / 10, ww, h].join() } }) }
const scrolled = (p) => p.evaluate(() => scrollY)
const GAPS = [0, 60, 200, 400]
// 確かめが出るのを待つ。出なければ、枠の文（回数の制限など）を見せて落とす。
const asks = async (p) => { try { await p.locator('.ask-again').waitFor({ timeout: 8000 }) } catch { throw new Error(`確かめが出ない。枠：${await p.locator('.away-notice').allInnerTexts()}`) } }
// 3 つ目の引数で、大きさを 1 つに絞れる（例：低い）。
for (const at of ['PC 1280×800', 'スマホ 375×667', '低い 375×360', 'スマホ・文字 2 倍'].filter((x) => x.startsWith(process.argv[3] ?? ''))) {
  who = w.others[serial++]
  const PAGES = [
    { what: 'ワークスペース', path: '/workspaces/new', hold: '**/api/workspaces', button: '作る', howMany: count, state: () => who.state, ready: async (p) => { await madeReady(p); await p.locator('#workspace-name').fill(last) } },
    { what: '招待リンク', path: `/w/${w.ws}/settings`, hold: '**/invites', button: '新しいリンクを作る', howMany: links, ready: async (p) => p.locator('li[data-invite-id]').first().waitFor() },
  ]
  for (const g of PAGES) {
    for (const gap of GAPS) {
      await test(`${g.what} ${at} ${gap}ms`, async () => {
        await makeFirst(g.what)
        const { cx, p, held } = await screen(w, g.path, { size: SIZES[at], hold: g.hold, state: g.state?.() })
        await g.ready(p)
        const button = p.getByRole('button', { name: g.button, exact: true })
        await button.scrollIntoViewIfNeeded(); await sleep(300)
        const before = await g.howMany(p)
        const r = await button.boundingBox(), x = r.x + r.width / 2, y = r.y + r.height / 2
        await p.mouse.click(x, y)
        await sleep(300)
        judge(`${g.what} ${at} ${gap}ms 頼みは 1 つ`, held.length === 1, held.length)
        // 確かめが出たら知らせる。押すのは本物の押し（マウス）。
        const shown = asks(p)
        await held.shift().continue(); await shown
        if (gap > 0) await sleep(gap)
        const asked = await boxes(p)
        await p.mouse.click(x, y); await sleep(350)
        judge(`${g.what} ${at} ${gap}ms 2 回目で頼まない`, held.length === 0 && await g.howMany(p) === before, [held.length, await g.howMany(p), before])
        const open = await p.locator('.ask-again').count(), text = await p.locator('.away-notice').allInnerTexts()
        // 「やめる」に当たって閉じた時だけ、断りの文が枠に出る。閉じなければ、確かめがそのまま。
        judge(`${g.what} ${at} ${gap}ms 何が起きたか分かる`, open === 1 || (text.length === 1 && text[0].includes('少し前に')), [open, text])
        if (open === 1) judge(`${g.what} ${at} ${gap}ms 確かめは 0px`, shifted(asked, await boxes(p)).length === 0, shifted(asked, await boxes(p)))
        if (gap === 0) await p.screenshot({ path: pic(g.what, at) })
        for (const r2 of held) await r2.abort()
        await cx.close()
      })
    }
    await test(`${g.what} 離れて届いた文 ${at}`, async () => {
      // 枠の文の出入りで、画面の物が動かないか：0.5 秒より前の「やめる」で閉じると、代わりの文が枠に出る。
      await makeFirst(g.what)
      const { cx, p, held } = await screen(w, g.path, { size: SIZES[at], hold: g.hold, state: g.state?.() })
      await g.ready(p); await sleep(300)
      const button = p.getByRole('button', { name: g.button, exact: true })
      await button.scrollIntoViewIfNeeded(); await sleep(300)
      const before = fromTop(await boxes(p))
      await button.click(); await sleep(200)
      const shown = asks(p)
      await held.shift().continue(); await shown
      const at0 = await scrolled(p)
      await p.locator('.ask-again').getByRole('button', { name: 'やめる' }).evaluate((e) => e.click()); await sleep(300)
      const notes = await p.locator('.away-notice').count()
      if (notes === 1) {
        judge(`${g.what} ${at} 枠に出て 0px・画面も送らない`, shifted(before, fromTop(await boxes(p))).length === 0 && await scrolled(p) === at0, [at0, await scrolled(p), ...shifted(before, fromTop(await boxes(p)))])
        await p.screenshot({ path: pic(`${g.what}-枠`, at) })
        await sleep(500); await p.locator('.away-notice button').click(); await sleep(300)
        judge(`${g.what} ${at} 閉じて 0px`, await p.locator('.away-notice').count() === 0 && shifted(before, fromTop(await boxes(p))).length === 0 && await scrolled(p) === at0, [at0, await scrolled(p), ...shifted(before, fromTop(await boxes(p)))])
      } else judge(`${g.what} ${at} すぐの「やめる」は、確かめを閉じない`, await p.locator('.ask-again').count() === 1)
      await cx.close()
    })
  }
}
finish()
