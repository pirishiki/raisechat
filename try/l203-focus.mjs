// L-203 の段 4：枠に隠れたフォーカスを「閉じる」へ移し、閉じたら戻す（A1・I8・残55・残105）。node try/l203-focus.mjs <ブラウザー>
import { finish, judge, open, rect, sleep, test } from './l203-world.mjs'

const onClose = (p) => p.evaluate(() => document.activeElement?.matches('.away-notice > button') === true)
// フォーカスのある物の真ん中が、枠の下か。
const under = (p) => p.evaluate(() => {
  const a = document.activeElement, f = document.querySelector('.away-notices')
  if (!f || f.contains(a)) return false
  const r = a.getBoundingClientRect(), g = f.getBoundingClientRect(), y = (r.top + r.bottom) / 2
  return y >= g.top && y <= g.bottom
})

await test('隠れたら移す・戻す', async () => {
  const { cx, p, release, count } = await open({ fails: 1 })
  const button = p.locator('.ws-main-actions button').first()
  await button.focus()
  const label = await p.evaluate(() => document.activeElement.textContent)
  await release()
  judge('枠が出て隠れたら「閉じる」へ（Q-1054）', await onClose(p))
  judge('枠の下に残らない（I8）', !(await under(p)))
  await p.keyboard.press('Enter'); await sleep(50)
  judge('移した直後の Enter では閉じない（A1・Q-1072）', (await count()) === 1)
  await sleep(700)
  await p.keyboard.press('Enter'); await sleep(100)
  judge('0.5 秒たつと Enter で閉じる', (await count()) === 0)
  judge('もとのボタンへ戻る', (await p.evaluate(() => document.activeElement.textContent)) === label, await p.evaluate(() => document.activeElement.textContent))
  await cx.close()
})

await test('打つ欄', async () => {
  const { cx, p, release } = await open({ fails: 1 })
  await p.locator('.composer textarea').focus()
  await release()
  await p.keyboard.type('打ち続ける')
  judge('打つ欄からは移さない（A2）', (await p.locator('.composer textarea').inputValue()).includes('打ち続ける'))
  await cx.close()
})

await test('一部だけ隠れる（残55）', async () => {
  const { cx, p, release } = await open({ fails: 2 })
  await release(); await sleep(700)
  const h = (await rect(p, '.away-notices')).h
  await p.locator('.away-notice > button').click(); await sleep(700)
  for (const [what, top, want] of [['半分より多く', h - 25, true]]) {
    await p.evaluate((y) => {
      const b = document.createElement('button'); b.textContent = '印'; b.id = 'half'
      Object.assign(b.style, { position: 'fixed', left: '500px', top: `${y}px`, width: '100px', height: '40px' })
      document.querySelector('.signed-in-body').append(b); b.focus()
    }, top)
    await release()
    judge(`${what}隠れたら移す`, (await onClose(p)) === want)
  }
  await cx.close()
})

await test('Tab', async () => {
  const { cx, p, release } = await open({ fails: 1 })
  await release(); await sleep(700)
  await p.evaluate(() => document.querySelector('.away-notice > button').focus())
  const seen = new Set()
  for (let i = 0; i < 12; i++) { await p.keyboard.press('Tab'); seen.add(await p.evaluate(() => document.activeElement.textContent.slice(0, 20) + document.activeElement.className)) }
  judge('Tab で枠から出て、先へ進める（「閉じる」に引き戻さない）', seen.size > 5, [...seen])
  await cx.close()
})
finish()
