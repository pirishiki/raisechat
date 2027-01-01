// L-203 の段 7：返事を待つ間に文が替わっても、まわりの大きさ・場所が変わらない（K9・表⑯。文字 1・2 倍）。node try/l203-size.mjs <ブラウザー>
import { finish, judge, sleep, test } from './l203-world.mjs'
import { SIZES, boxes, people, screen, shifted } from './l203-people.mjs'

const w = await people()
const other = w.others[6]
const settings = `/w/${w.ws}/settings`
const fresh = { cookies: [], origins: [] }
// 場所：開く道・止める頼み・押す前の用意・押す物・待つ間の文。
const PLACES = {
  ログイン: { path: '/login', hold: '**/api/login', state: fresh, ready: async (p) => { await p.fill('#login-id', 'nobody'); await p.fill('#login-password', 'Nobody-here-2027') }, press: 'ログイン', wait: 'ログインしています…' },
  登録: { path: '/signup', hold: '**/api/signup', state: fresh, ready: async (p) => { await p.fill('#signup-login-id', `z${Date.now() % 1e8}`); await p.fill('#signup-display-name', '人'); await p.fill('#signup-password', 'Nobody-here-2027') }, press: '登録する', wait: '登録しています…' },
  参加する: { path: `/w/${w.ws}/c/${w.hei}`, hold: '**/join', press: '参加する', wait: '参加しています…' },
  ワークスペースを作る: { path: '/workspaces/new', hold: '**/api/workspaces', ready: (p) => p.fill('#workspace-name', '大きさ'), press: '作る', wait: '作っています…' },
  リンクを作る: { path: settings, hold: '**/invites', press: '新しいリンクを作る', wait: '作っています…' },
  リンクを無効に: { path: settings, hold: '**/revoke', ready: (p) => p.getByRole('button', { name: '無効にする' }).first().click(), press: '無効にする', wait: '無効にしています…' },
  退出させる: { path: settings, hold: '**/kick', ready: (p) => p.getByRole('button', { name: '退出させる' }).first().click(), sel: '.invite-confirm .danger', wait: '退出させています…' },
  譲る: { path: settings, hold: '**/owner', ready: (p) => p.getByRole('button', { name: 'オーナーを譲る' }).first().click(), press: '譲る', wait: '譲っています…' },
  チャンネルの削除: { path: settings, hold: '**/delete', ready: (p) => p.locator('button[data-delete-id]').first().click(), press: '削除する', wait: '削除しています…' },
  チャンネルを作る: { path: settings, hold: '**/channels', ready: (p) => p.fill('#channel-name', 'okisa'), press: '作る', wait: '作っています…' },
  ワークスペースをやめる: { path: '/me', hold: '**/leave', state: other.state, ready: (p) => p.getByRole('button', { name: 'やめる' }).first().click(), press: 'やめる', wait: 'やめています…' },
  プロフィールの保存: { path: '/me', hold: '**/profile', ready: (p) => p.getByLabel('表示名', { exact: true }).fill('枠の人２'), press: '保存する', wait: '保存しています…' },
  ログアウト: { path: '/me', hold: '**/logout', press: 'ログアウト', wait: 'ログアウトしています…' },
  DMの行: { path: `/w/${w.ws}/c/${w.otsu}`, hold: '**/dms', ready: async (p) => { const b = p.getByRole('button', { name: 'DM を始める' }); if (!(await b.isVisible())) await p.getByRole('button', { name: /一覧/ }).first().click(); await b.click(); await p.locator('.person-pick').first().waitFor() }, press: /とても長い/, wait: '開いています…' },
}
for (const [what, c] of Object.entries(PLACES))
  for (const at of ['スマホ 375×667', 'スマホ・文字 2 倍', 'PC 1280×800'])
    await test(`${what} ${at}`, async () => {
      const { cx, p, held, release } = await screen(w, c.path, { size: SIZES[at], hold: c.hold, state: c.state })
      await c.ready?.(p)
      await sleep(700)
      const button = (c.sel ? p.locator(c.sel) : p.getByRole('button', { name: c.press, exact: true })).last()
      await button.scrollIntoViewIfNeeded(); await sleep(100)
      const before = await boxes(p)
      await button.click()
      await p.getByText(c.wait, { exact: true }).first().waitFor(); await sleep(100)
      const now = await boxes(p)
      judge(`${what} ${at}：待つ間も、押す物・行・見出しは 0px`, shifted(before, now).length === 0, shifted(before, now))
      judge(`${what} ${at}：頼みは 1 つ`, held.length === 1, held.length)
      await release(null)
      await cx.close()
    })
finish()
