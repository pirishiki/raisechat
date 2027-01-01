// L-203 の段 3：出て 0.5 秒は下へ通す・動いた知らせは受けずに止める（A7・A8・残44・残50）。node try/l203-arm.mjs <ブラウザー>
import { finish, inFrameAt, judge, open, rect, sleep, test } from './l203-world.mjs'

// 押した物を覚える。枠の中なら「枠」。
const spy = (p) => p.evaluate(() => { window.hits = []; addEventListener('click', (e) => window.hits.push(e.target.closest('.away-notices') ? '枠' : '下'), true) })
const hits = (p) => p.evaluate(() => window.hits.splice(0))
const center = async (p, sel) => { const r = await rect(p, sel); return [r.x + r.w / 2, r.y + r.h / 2] }

await test('出て 0.5 秒', async () => {
  const { cx, p, release, count } = await open({ fails: 1 })
  await spy(p)
  await release()
  const [x, y] = await center(p, '.away-notice > button')
  await p.mouse.click(x, y)
  judge('すぐ押すと、「閉じる」ではなく下に届く（Q-939）', (await hits(p)).join() !== '枠' && (await count()) === 1)
  const at = await p.evaluate(() => { const r = document.querySelector('.away-notices').getBoundingClientRect(); return [r.x + 300, r.y + 3] })
  judge('余白も下へ通す（残50）', !(await inFrameAt(p, ...at)))
  await sleep(700)
  judge('0.5 秒たつと、余白も枠が受ける', await inFrameAt(p, ...at))
  await p.mouse.click(x, y); await sleep(100)
  judge('0.5 秒たつと、閉じる', (await count()) === 0)
  await cx.close()
})

await test('足されて動いた知らせ（A8）', async () => {
  // 低い窓にして、2 件目で枠の中が下まで送られ、1 件目が上へ動くようにする。
  const { cx, p, release, count } = await open({ fails: 3, size: { width: 1280, height: 420 } })
  await release(); await sleep(700)
  await spy(p)
  const old = await p.evaluate(() => { document.querySelector('.away-notice').dataset.old = '1'; return document.querySelector('.away-notice').getBoundingClientRect().y })
  await release()
  const now = await rect(p, '[data-old] > button')
  const frame = await rect(p, '.away-notices')
  judge('1 件目が動いた（この場面の前提）', (await rect(p, '[data-old]')).y !== old)
  const y = Math.max(now.y + now.h / 2, frame.y + 2)
  if (now.y + now.h > frame.y + 2) {
    await p.mouse.click(now.x + now.w / 2, Math.min(y, now.y + now.h - 2))
    judge('動いた知らせは、押しを受けず、下へも通さない（Q-1076）', (await count()) === 2 && !(await hits(p)).includes('下'))
  } else console.log('（1 件目の「閉じる」は枠の外へ出た）')
  await cx.close()
})

await test('閉じて上がった「閉じる」（A7）', async () => {
  const { cx, p, release, count } = await open({ fails: 2 })
  await release(); await sleep(700); await release(); await sleep(700)
  const first = p.locator('.away-notice > button').first()
  const b = await first.boundingBox()
  await p.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2); await sleep(200)
  judge('2 回押しても、消えるのは 1 件だけ（A7）', (await count()) === 1, String(await count()))
  await cx.close()
})

await test('画面の回転（残44）', async () => {
  const { cx, p, release, count } = await open({ fails: 1, size: { width: 360, height: 740 } })
  await release(); await sleep(700)
  await p.evaluate(() => { document.querySelector('.away-notice p').textContent += 'とても長い文にして、幅で折り返しの数が変わるようにします。'.repeat(2) })
  await p.setViewportSize({ width: 740, height: 360 })
  await spy(p)
  const [x, y] = await center(p, '.away-notice > button')
  await p.mouse.click(x, y)
  judge('回した直後は、受けず、下へも通さない（残44）', (await count()) === 1 && !(await hits(p)).includes('下'))
  await sleep(700); await p.mouse.click(x, y); await sleep(100)
  judge('0.5 秒たつと、閉じる', (await count()) === 0)
  await cx.close()
})
finish()
