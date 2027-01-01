// L-203 の段 11・12・14：検索の画面で、失敗や欄の断りが枠に出ても、欄・ボタン・結果の見出しが動かないか。node try/l203-search.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { NG, SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
// 「さらに 20 件を表示」が出るように、同じ言葉を 25 件入れる。
for (let i = 1; i <= 25; i++) await w.say(w.owner, w.kou, `さがす言葉の ${i} 件目です。`)
const bad = (fields) => ({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'validation', message: '入力を見直してください。', fields }) })

for (const at of ['PC 1280×800', 'スマホ 375×667', '低い 375×360', 'スマホ・文字 2 倍']) {
  const pic = (what) => `${OUT}/search-${name}-${`${what}-${at}`.replaceAll(/[^\p{L}\p{N}-]/gu, '')}.png`
  await test(`検索 ${at}`, async () => {
    const { cx, p } = await screen(w, `/w/${w.ws}/search`, { size: SIZES[at] })
    const held = []
    let stop = true
    await cx.route('**/search?**', (r) => (stop ? void held.push(r) : r.continue()))
    const answer = async (a) => { for (let i = 0; held.length === 0 && i < 50; i++) await sleep(100); await (a === 'go' ? held.shift().continue() : held.shift().fulfill(a)); await sleep(500) }
    const form = p.getByRole('form', { name: '検索の条件' })
    const q = form.locator('input')
    await q.waitFor()
    // 1 つ目：探せなかった。
    await q.fill('さがす言葉'); const send = form.locator('button[type="submit"]')
    await send.scrollIntoViewIfNeeded(); await sleep(300)
    const a = await boxes(p, '.search-form')
    await send.click(); await sleep(250)
    judge(`検索 ${at} 返事を待つ間 0px`, shifted(a, await boxes(p, '.search-form')).length === 0, shifted(a, await boxes(p, '.search-form')))
    await answer(NG)
    judge(`検索 ${at} 失敗して 0px・枠に 1 件`, shifted(a, await boxes(p, '.search-form')).length === 0 && await p.locator('.away-notice').count() === 1, [await p.locator('.away-notice').allInnerTexts(), ...shifted(a, await boxes(p, '.search-form'))])
    await p.screenshot({ path: pic('失敗') })
    // 2 つ目：欄の断り。欄の下に文が出ない。フォーカスは押した「検索」のまま（S-06「フォーカスは動かさない」）なので、欄を見せるために画面を送ることもしない。
    await p.locator('.away-notice').getByRole('button', { name: '閉じる' }).click(); await sleep(600)
    await q.fill('さがす言葉 2'); await send.scrollIntoViewIfNeeded(); await send.click(); await answer(bad({ q: '探す言葉は 100 文字までにしてください。' }))
    const size = (list) => list.map((b) => ({ what: b.what, at: b.at.split(',').slice(2).join() }))
    judge(`検索 ${at} 断りで欄の大きさは同じ・枠に 1 件`, shifted(size(a), size(await boxes(p, '.search-form'))).length === 0 && await p.locator('.away-notice').count() === 1, [await p.locator('.away-notice').allInnerTexts(), ...shifted(size(a), size(await boxes(p, '.search-form')))])
    judge(`検索 ${at} 断りのあともフォーカスは「検索」`, await send.evaluate((e) => e === document.activeElement))
    await p.screenshot({ path: pic('断り') })
    // 3 つ目：見つかった分の続きが読めない。並んだ結果も「もう一度試す」も動かない。
    await sleep(600); await q.fill('さがす言葉'); await send.scrollIntoViewIfNeeded(); await send.click(); await answer('go')
    const more = p.locator('.search-more button'); await more.waitFor(); await more.scrollIntoViewIfNeeded(); await sleep(500)
    const b = await boxes(p, '.search-results-area')
    // ボタンが半分だけ見えている時、click() は押す前に一覧を送ってしまうので、送らずに押す。
    await more.evaluate((e) => e.click()); await sleep(250)
    judge(`検索の続き ${at} 返事を待つ間 0px`, shifted(b, await boxes(p, '.search-results-area')).length === 0, shifted(b, await boxes(p, '.search-results-area')))
    await answer(NG)
    const c = await boxes(p, '.search-results-area')
    judge(`検索の続き ${at} 失敗して 0px・枠に 1 件`, shifted(b, c).length === 0 && await p.locator('.away-notice').count() === 1, [await p.locator('.away-notice').allInnerTexts(), ...shifted(b, c)])
    await p.screenshot({ path: pic('続き') })
    stop = false
    await cx.close()
  })
}
finish()
