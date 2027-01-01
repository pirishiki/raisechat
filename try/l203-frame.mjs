// L-203 の段 2：枠の出入りで押す物が動かない・重なりの順・ホイール。node try/l203-frame.mjs <ブラウザー>
import { BASE_URL, OUT, browser, finish, inFrameAt, judge, moved, name, open, places, rect, sleep, test } from './l203-world.mjs'

for (const size of [{ width: 1280, height: 800 }, { width: 375, height: 667 }]) {
  await test(`枠の出入り ${size.width}`, async () => {
    const { cx, p, release } = await open({ fails: 2, size })
    const before = await places(p)
    await release()
    judge(`${size.width} 出ても 0px（残1・K12）`, moved(before, await places(p)).length === 0, moved(before, await places(p)))
    await p.screenshot({ path: `${OUT}/frame-${name}-${size.width}.png` })
    const [frame, body] = [await rect(p, '.away-notices'), await rect(p, '.signed-in-body')]
    judge(`${size.width} 枠は画面の中身の上の端から、横いっぱい`, Math.abs(frame.y - body.y) < 1 && Math.abs(frame.w - size.width) < 1, { frame, body })
    await sleep(600)
    await release()
    judge(`${size.width} 2 件目でも 0px`, moved(before, await places(p)).length === 0, moved(before, await places(p)))
    judge(`${size.width} 高さは 3 割まで`, (await rect(p, '.away-notices')).h <= size.height * 0.3 + 18, await rect(p, '.away-notices'))
    await sleep(600)
    // 枠の上でホイールを回すと、枠の中を送り切ったあと、下の一覧が動く。
    const top = () => p.evaluate(() => document.querySelector('.ws-main .ws-messages').scrollTop)
    const from = await top()
    await p.mouse.move(size.width * 0.6, 20)
    for (let i = 0; i < 8; i++) { await p.mouse.wheel(0, -120); await sleep(250) }
    judge(`${size.width} 枠の上のホイールで一覧が動く（K15）`, (await top()) < from, { from, to: await top() })
    await cx.close()
  })
}

await test('重なりの順', async () => {
  const { cx, p, release } = await open({ fails: 2 })
  await release(); await sleep(600); await release(); await sleep(600)
  // 一番上の行の「…」を開く（一覧を上へ送って、枠のすぐ下の行）。
  const add = p.locator('.composer-emoji').first()
  await add.click()
  const picker = p.locator('.emoji-picker'); await picker.waitFor()
  const box = await picker.boundingBox(), frame = await rect(p, '.away-notices')
  if (box.y < frame.y + frame.h) judge('絵文字の部品は枠より上（残106）', !(await inFrameAt(p, box.x + box.width / 2, Math.max(box.y, frame.y) + 4)))
  else console.log('（絵文字の部品は枠と重ならなかった）')
  await p.keyboard.press('Escape'); await sleep(300)
  // どの重なる物も、番号で枠より上にあるか（残4 の札と切り替えの一覧をふくむ）を、同じ場所に置いて見る。
  for (const cls of ['ws-switcher-menu', 'reaction-tip', 'float-box', 'send-held-note', 'dialog-backdrop', 'msg-new-notice']) {
    const front = await p.evaluate((c) => {
      const el = document.createElement('div'); el.className = c
      Object.assign(el.style, { position: 'fixed', left: '0', top: '0', width: '100px', height: '30px', display: 'block', opacity: '1', visibility: 'visible', pointerEvents: 'auto' })
      document.querySelector('.signed-in-body').append(el)
      const z = getComputedStyle(el).zIndex
      const hit = document.elementFromPoint(50, 15) === el
      el.remove()
      return { z, hit }
    }, cls)
    if (front.z === 'auto') console.log(`（.${cls} に番号がない）`)
    else judge(`.${cls} は枠より${cls === 'msg-new-notice' ? '下' : '上'}（⑦）`, front.hit === (cls !== 'msg-new-notice'), front)
  }
  await cx.close()
})

await test('ログイン前の画面', async () => {
  const cx = await browser.newContext({ viewport: { width: 375, height: 500 }, colorScheme: 'dark' })
  let held = null
  await cx.route('**/api/login', (r) => void (held = r))
  const p = await cx.newPage(); p.setDefaultTimeout(10_000)
  await p.goto(BASE_URL + '/login')
  await p.fill('#login-id', 'nobody'); await p.fill('#login-password', 'Nobody-here-2027'); await p.press('#login-password', 'Enter')
  await sleep(300)
  await p.evaluate(() => { history.pushState(null, '', '/signup'); dispatchEvent(new PopStateEvent('popstate', { state: null })) })
  await p.locator('#signup-login-id').waitFor()
  const before = await places(p)
  await held.abort(); await p.locator('.away-notice').waitFor()
  judge('登録の画面：出ても 0px', moved(before, await places(p)).length === 0, moved(before, await places(p)))
  await p.evaluate(() => scrollTo(0, 9999)); await sleep(200)
  judge('登録の画面：下へ送っても枠が見える（K12）', (await rect(p, '.away-notices')).y === 0, await rect(p, '.away-notices'))
  await p.screenshot({ path: `${OUT}/frame-${name}-signup.png` })
  await cx.close()
})
finish()
