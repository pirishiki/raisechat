// L-203 の段 9：リアクションの返事待ち・失敗・断りで、会話の行も押す物も動かない（K8・K23・残1 の行の分・残102）。node try/l203-react.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
const frame = (p) => p.locator('.away-notice').allInnerTexts()
for (const at of ['PC 1280×800', 'スマホ 375×667', 'スマホ・文字 2 倍']) {
  const same = (what, a, b) => judge(`${at} ${what}`, shifted(a, b).length === 0, shifted(a, b))
  await test(`付いている絵文字 ${at}`, async () => {
    const { cx, p, release } = await screen(w, `/w/${w.ws}/c/${w.otsu}`, { size: SIZES[at], hold: '**/reactions/*' })
    await p.locator('.reaction-mine').nth(5).waitFor(); await sleep(300)
    const before = await boxes(p)
    // 真ん中の行の 2 つを続けて押す。下の行と入力欄が動かないこと。
    await p.locator('.reaction-mine').nth(2).click(); await p.mouse.move(2, 2); await sleep(600)
    same('返事待ちでも 0px（残1・K8）', before, await boxes(p))
    await p.locator('.reaction-mine').nth(3).click(); await p.mouse.move(2, 2); await sleep(600)
    await release(); await sleep(600)
    same('失敗しても 0px（K23）', before, await boxes(p))
    await release(); await sleep(600)
    same('2 つ失敗しても 0px（残102）', before, await boxes(p))
    const texts = await frame(p)
    judge(`${at} 枠に、どの会話の何かが出る`, texts.length === 2 && texts[0].includes('#otsu の 👍 を外せませんでした。') && texts[1].includes('#otsu の 🎉 を外せませんでした。'), texts)
    await p.screenshot({ path: `${OUT}/react-${name}-${at.replace(/[ ・×]/g, '')}.png` })
    await p.locator('.away-notice button').first().click(); await sleep(300)
    same('枠の文を閉じても 0px', before, await boxes(p))
    await cx.close()
  })
  await test(`入っていない ${at}`, async () => {
    const { cx, p, held } = await screen(w, `/w/${w.ws}/c/${w.hei}`, { size: SIZES[at], hold: '**/reactions/*' })
    await p.locator('.reaction').nth(2).waitFor(); await sleep(300)
    const before = await boxes(p)
    await p.locator('.reaction').nth(1).click(); await p.mouse.move(2, 2); await sleep(700)
    await p.locator('.reaction').nth(1).click(); await p.mouse.move(2, 2); await sleep(700)
    same('断りが出ても 0px（Q-1030）', before, await boxes(p))
    const texts = await frame(p)
    judge(`${at} 断りは 1 つ・サーバーに頼まない`, texts.length === 1 && texts[0].includes('#hei のメッセージにリアクションを付けられませんでした。このチャンネルに入っていません') && held.length === 0, { texts, held: held.length })
    await cx.close()
  })
}
finish()
