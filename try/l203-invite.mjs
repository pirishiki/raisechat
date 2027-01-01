// L-203 の段 8：招待の窓で、返事・失敗・知らせが来ても行が動かない（表①②・残27・残101・E1・E2・A7）。node try/l203-invite.mjs <ブラウザー>
import { OUT, finish, judge, name, rect, sleep, test } from './l203-world.mjs'
import { SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
const same = (what, a, b) => judge(what, shifted(a, b).length === 0, shifted(a, b))
for (const at of ['PC 1280×800', 'スマホ 375×667', 'スマホ・文字 2 倍']) {
  await test(at, async () => {
    const { cx, p, held, release } = await screen(w, `/w/${w.ws}/c/${w.kou}`, { size: SIZES[at], hold: '**/conversations/*/members' })
    await p.getByRole('button', { name: /メンバー/ }).first().click()
    const row = (n) => p.locator('.dialog .person-row', { hasText: n })
    await row('鈴木 次郎').waitFor(); await sleep(600)
    const list = () => boxes(p, '.dialog-list')
    const top = () => p.evaluate(() => document.querySelector('.dialog-list').scrollTop)
    const lines = await p.evaluate(() => [...document.querySelectorAll('.dialog .person-row > button .steady > span:first-child')].map((e) => e.getClientRects().length))
    judge(`${at} 「招待する」が途中で折れない`, lines.every((n) => n === 1), lines)
    const count = await row('').count()
    for (const n of ['鈴木 次郎', '佐藤 三郎', 'とても長い']) {
      await row(n).getByRole('button').scrollIntoViewIfNeeded()
      const before = await list()
      await row(n).getByRole('button').click(); await sleep(550)
      same(`${at} 「招待しています…」でも行は 0px（${n}）`, before, await list())
    }
    judge(`${at} 3 人とも頼んだ`, held.length === 3, held.length)
    for (const i of [1, 2, 3]) {
      const before = await list(), pos = await top()
      await release()
      judge(`${at} 失敗 ${i} 件`, (await p.locator('.dialog-tray .away-notice').count()) === i)
      same(`${at} 失敗 ${i} 件目で行は 0px（残101）`, before, await list())
      judge(`${at} 一覧の送りの位置も同じ`, (await top()) === pos, [pos, await top()])
      await sleep(600)
    }
    await p.screenshot({ path: `${OUT}/invite-${name}-${at.replace(/[ ・×]/g, '')}.png` })
    const tray = await rect(p, '.dialog-tray'), texts = await p.evaluate(() => { const t = document.querySelector('.dialog-tray').getBoundingClientRect(), l = document.querySelector('.dialog-tray .away-notice:last-child').getBoundingClientRect(); return [t.top, t.bottom, l.top, l.bottom] })
    judge(`${at} 3 つ目の文の終わりが置き場の中に見える（残25）`, texts[3] <= texts[1] + 1 && texts[3] > texts[0], texts)
    // 赤い文を閉じても、下の「閉じる」と行は動かない。2 回押しで 2 つ閉じない（E2）。
    const close = p.locator('.dialog > button.secondary').last()
    const [listBefore, endBefore] = [await list(), await close.boundingBox()]
    await p.locator('.dialog-tray .away-notice button').last().dblclick({ delay: 20 }); await sleep(300)
    judge(`${at} 「閉じる」の 2 回押しで 1 つだけ消える（E2）`, (await p.locator('.dialog-tray .away-notice').count()) === 2)
    same(`${at} 文を閉じても行は 0px`, listBefore, await list())
    judge(`${at} 文を閉じても、窓の「閉じる」は 0px（縮めない）`, Math.abs((await close.boundingBox()).y - endBefore.y) < 0.5, { endBefore, now: await close.boundingBox() })
    judge(`${at} 置き場は縮まない`, Math.abs((await rect(p, '.dialog-tray')).h - tray.h) < 0.5)
    // 成功：本物の返事。
    await sleep(600)
    await row('田中 五郎').getByRole('button').scrollIntoViewIfNeeded()
    await row('田中 五郎').getByRole('button').click(); await sleep(550)
    const before = await list()
    await release('go'); await sleep(600)
    judge(`${at} 「招待しました」に替わる`, (await row('田中 五郎').getByRole('button').innerText()).includes('招待しました'), await row('田中 五郎').innerText())
    same(`${at} 成功と読み直しのあとも行は 0px（残27）`, before, await list())
    judge(`${at} フォーカスは押したボタンのまま（Q-1080）`, await p.evaluate(() => document.activeElement.textContent.includes('招待しました')))
    judge(`${at} 行の数は同じ`, (await row('').count()) === count, [count, await row('').count()])
    await cx.close()
    // 次の大きさのために、外へ戻す（チャンネルから抜ける）。
    const five = w.others[3]
    await five.post(`/api/workspaces/${w.ws}/conversations/${w.kou}/leave`)
  })
}

await test('E1・A7', async () => {
  // 置き場が開いて、下の行のあった所に赤い文の「閉じる」が来ても、すぐの押しでは閉じない。
  const { cx, p, release } = await screen(w, `/w/${w.ws}/c/${w.kou}`, { size: SIZES['低い 375×360'], hold: '**/conversations/*/members' })
  await p.getByRole('button', { name: /メンバー/ }).first().click()
  const first = p.locator('.dialog .person-row', { hasText: '鈴木 次郎' }).getByRole('button')
  await first.waitFor(); await sleep(600)
  await first.click(); await sleep(600)
  await release()
  const b = await p.locator('.dialog-tray .away-notice button').boundingBox()
  await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2); await sleep(100)
  judge('出てすぐ（0.5 秒の内）の押しでは閉じない（E1）', (await p.locator('.dialog-tray .away-notice').count()) === 1)
  await sleep(700)
  await p.locator('.dialog-tray .away-notice button').click(); await sleep(100)
  judge('0.5 秒たてば閉じる', (await p.locator('.dialog-tray .away-notice').count()) === 0)
  await cx.close()
})
finish()
