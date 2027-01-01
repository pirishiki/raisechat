// L-203 の段 6：窓の形と、窓の下の置き場（K3〜K5・K16・K25・残2・残25・残49）。node try/l203-dialog.mjs <ブラウザー>
import { OUT, finish, judge, name, sleep, test } from './l203-world.mjs'
import { SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
const look = (p) => p.evaluate(() => {
  const r = (e) => { const b = e?.getBoundingClientRect(); return b && { top: b.top, bottom: b.bottom, left: b.left, right: b.right, h: b.height } }
  const d = document.querySelector('.dialog'), t = document.querySelector('.dialog-tray')
  return { d: r(d), t: r(t), last: r(t?.querySelector('.away-notice:last-child')), list: r(document.querySelector('.dialog-list')), vh: innerHeight, vw: innerWidth, over: d.scrollHeight - d.clientHeight, side: d.scrollWidth - d.clientWidth }
})
const WINDOWS = {
  招待: { conv: 'kou', hold: '**/conversations/*/members', open: (p) => p.getByRole('button', { name: /メンバー/ }).first().click(), rows: '.dialog .person-row button', many: true },
  DM: { conv: 'otsu', hold: '**/dms', open: async (p) => { const b = p.getByRole('button', { name: 'DM を始める' }); if (!(await b.isVisible())) await p.getByRole('button', { name: /一覧/ }).first().click(); await b.click() }, rows: '.dialog .person-pick', many: false },
  削除の確かめ: { conv: 'otsu', hold: '**/delete', open: async (p) => { const m = p.locator('[data-msg-id]').last(); await m.hover(); const more = m.getByRole('button', { name: /その他|操作/ }); if (await more.count() > 0 && await more.first().isVisible()) await more.first().click(); await p.getByRole(/* メニューか、行の上のボタン */ 'button', { name: '削除' }).or(p.getByRole('menuitem', { name: '削除' })).last().click() }, rows: '.dialog .dialog-buttons button >> nth=0', many: false },
}
for (const [kind, win] of Object.entries(WINDOWS))
  for (const [at, size] of Object.entries(SIZES))
    await test(`${kind} ${at}`, async () => {
      const { cx, p, release } = await screen(w, `/w/${w.ws}/c/${w[win.conv]}`, { size, hold: win.hold })
      const say = (what, good, more) => judge(`${kind} ${at}：${what}`, good, more)
      await win.open(p)
      await p.locator(win.rows).first().waitFor(); await sleep(700)
      const start = await look(p)
      say('上に寄せる・画面からはみ出さない', Math.abs(start.d.top - 16) < 1 && start.d.bottom <= start.vh - 15 && start.side <= 0, start)
      const times = win.many ? 3 : 1
      for (let i = 0; i < times; i++) { await p.locator(win.rows).nth(win.many ? i : 0).click(); await sleep(600) }
      const inside = () => boxes(p, '.dialog')
      const before = await inside()
      for (let i = 0; i < times; i++) { await release(); await sleep(650) }
      const now = await look(p)
      // 窓の「閉じる」だけは、文の分だけ下がってよい（K2②）。窓全体を送る低い窓は、文を見せるために送る。
      const rest = (list) => (kind === '削除の確かめ' ? list : list.slice(0, -1))
      if (now.over <= 0) say('失敗が出ても、押す物は 0px', shifted(rest(before), rest(await inside())).length === 0, shifted(rest(before), rest(await inside())))
      else console.log(`（${kind} ${at}：窓全体を送る低い窓。中身が ${Math.round(now.over)}px はみ出す）`)
      say('窓の上の端は動かず、下も画面の中', Math.abs(now.d.top - start.d.top) < 0.5 && now.d.bottom <= now.vh - 15, now)
      const squashed = await p.evaluate(() => [...document.querySelectorAll('.dialog button, .dialog h2')].filter((e) => e.scrollHeight > e.clientHeight + 1).map((e) => e.textContent))
      say('ボタンと見出しの文が切れない', squashed.length === 0, squashed)
      say('置き場は画面の 3 割まで', now.t.h <= now.vh * 0.3 + 1, now.t)
      const shown = Math.min(now.last.bottom, now.t.bottom, now.d.bottom) - Math.max(now.last.top, now.t.top, now.d.top)
      say('いちばん新しい文が見えている（残25）', shown > 20 && now.last.bottom <= Math.min(now.t.bottom, now.d.bottom) + 1, { shown, now })
      await p.screenshot({ path: `${OUT}/dialog-${name}-${kind}-${at.replace(/[ ・×%]/g, '')}.png` })
      // Tab を回す：置き場の中を送る時は置き場に止まり、どの大きさでも「閉じる」（やめる）に届き、窓の外へ出ない（残49）。
      const stops = []
      for (let i = 0; i < 30; i++) {
        await p.keyboard.press('Tab')
        stops.push(await p.evaluate(() => { const e = document.activeElement, r = e.getBoundingClientRect(); return { what: e.matches('.dialog-tray') ? '置き場' : e.matches('.dialog-list') ? '一覧' : e.closest('.dialog-tray') ? '文の閉じる' : e.closest('.dialog') ? e.textContent.trim().slice(0, 8) : '外', seen: r.top >= -1 && r.top < innerHeight } }))
      }
      const names = stops.map((s) => s.what)
      const scrolls = await p.evaluate(() => { const t = document.querySelector('.dialog-tray'); return t.scrollHeight > t.clientHeight + 1 })
      say('Tab が窓の外へ出ない', !names.includes('外'), names)
      say('「閉じる」に届く', names.some((n) => n === '閉じる' || n === 'やめる') && names.includes('文の閉じる'), names)
      if (scrolls) say('中を送る置き場に止まる', names.includes('置き場'), names)
      say('止まった所は、いつも画面の中', stops.every((s) => s.seen), stops.filter((s) => !s.seen))
      await cx.close()
    })
finish()
