// L-203 の段 2〜4 の台本（l203-frame・l203-arm・l203-focus）が使う、共通の道具。本物のサーバーと画面で動かす。
// 人を 1 人作り、チャンネル 2 つ（甲・乙）のワークスペースを用意する。甲でリアクションを押して乙へ移り、返事を切ると、乙の上の知らせの枠に 1 件出る。
import { createRequire } from 'node:module'
const pw = createRequire(import.meta.url)(process.env.TRY_PLAYWRIGHT)
const BASE = process.env.TRY_BASE
export const OUT = process.env.TRY_OUT
export const name = process.argv[2] ?? 'chromium'
let ok = 0, ng = 0
export const judge = (what, good, more = '') => { good ? ok++ : ng++; console.log(good ? 'OK' : 'NG', what, good ? '' : typeof more === 'string' ? more : JSON.stringify(more)) }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const finish = () => { console.log(`終わり OK ${ok} NG ${ng}`); process.exit(ng === 0 && ok > 0 ? 0 : 1) }
setTimeout(() => { console.log('時間の上限'); ng++; finish() }, 300_000).unref()
export const test = async (what, run) => { try { await run() } catch (e) { judge(what, false, String(e).slice(0, 600)) } }
export const browser = await pw[name].launch({ headless: true })

// 止めた要求を残したまま画面を閉じると、WebKit だけは、その要求がサーバーへ届く（Chromium では届かない。2027-01-01 に数えて確かめた）。
// すると、次の場面の前提（リアクションの数など）がくずれる。閉じる前に、まだ答えていない要求を全部切る。答えた要求への abort は断られるだけなので、受け流す。
export function abortHeldOnClose(cx) {
  const seen = new Set()
  let closing = false
  const watch = (on) => {
    const route = on.route.bind(on)
    on.route = (url, handler, ...rest) => route(url, (r, ...more) => {
      if (closing) return r.abort().catch(() => {})
      seen.add(r)
      return handler(r, ...more)
    }, ...rest)
  }
  watch(cx)
  cx.on('page', watch)
  const close = cx.close.bind(cx)
  cx.close = async () => {
    closing = true
    await Promise.all([...seen].map((r) => r.abort().catch(() => {})))
    await close()
  }
  return cx
}

let made = null
// 人・ワークスペース・チャンネル・メッセージを 1 回だけ作る。
async function make() {
  const cx = await browser.newContext()
  const p = await cx.newPage(); p.setDefaultTimeout(15_000)
  await p.goto(BASE + '/signup')
  await p.fill('#signup-login-id', 'f' + Date.now().toString(36).slice(-8))
  await p.fill('#signup-display-name', '枠の人')
  await p.fill('#signup-password', 'Frame-check-2027-one')
  await p.press('#signup-password', 'Enter')
  await p.waitForURL((u) => !u.pathname.startsWith('/signup'))
  const ids = await p.evaluate(async () => {
    const me = await (await fetch('/api/me')).json()
    const post = async (path, body) => {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-RaiseChat-User': String(me.id ?? me.user?.id) }, body: JSON.stringify(body) })
      if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`)
      return r.json()
    }
    const ws = (await post('/api/workspaces', { name: '枠の確かめ', client_key: crypto.randomUUID() })).workspace.id
    const channel = async (title) => (await post(`/api/workspaces/${ws}/channels`, { name: title, description: '', is_private: false, client_key: crypto.randomUUID() })).conversation.id
    const [a, b] = [await channel('kou'), await channel('otsu')]
    for (const c of [a, b]) {
      for (let i = 1; i <= (c === a ? 6 : 45); i++) {
        const m = (await post(`/api/workspaces/${ws}/conversations/${c}/messages`, { body: `${i} 行目の文です。`, client_key: crypto.randomUUID() })).message
        if (c === a) await post(`/api/workspaces/${ws}/conversations/${c}/messages/${m.id}/reactions/add`, { emoji: '👍' })
      }
    }
    return { ws, a, b }
  })
  made = { ids, state: await cx.storageState() }
  await cx.close()
}

// 乙を開いた画面。fails の数だけ、甲で押したリアクションの返事が止まっている。release() で 1 つずつ失敗させる。
export async function open({ fails = 1, size = { width: 1280, height: 800 } } = {}) {
  if (made === null) await make()
  const cx = abortHeldOnClose(await browser.newContext({ viewport: size, colorScheme: 'dark', storageState: made.state }))
  const held = []
  await cx.route('**/reactions/remove', (r) => void held.push(r))
  const p = await cx.newPage(); p.setDefaultTimeout(10_000)
  await p.goto(`${BASE}/w/${made.ids.ws}/c/${made.ids.a}`)
  await p.locator('.reaction-mine').nth(5).waitFor()
  for (let i = 0; i < fails; i++) {
    await p.locator('.reaction-mine').nth(5 - i).click()
    await sleep(600) // 続けた 2 回目と数えられないように
  }
  // 画面の中の移動で乙へ（読み込み直すと、止めた返事がなくなる）。
  await p.evaluate((path) => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate', { state: null })) }, `/w/${made.ids.ws}/c/${made.ids.b}`)
  await p.getByText('45 行目の文です。').waitFor()
  await sleep(800)
  return {
    cx, p,
    count: () => p.locator('.away-notice').count(),
    release: async () => { const n = await p.locator('.away-notice').count(); await held.shift().abort(); await p.waitForFunction((k) => document.querySelectorAll('.away-notice').length === k, n + 1, { polling: 'raf' }) },
  }
}
export const rect = (p, sel) => p.evaluate((s) => { const r = [...document.querySelectorAll(s)].at(-1).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }, sel)
// 枠の外の、押せる物と行の場所。
export const places = (p) => p.evaluate(() => [...document.querySelectorAll('button, a[href], textarea, input, [data-msg-id]')].filter((e) => e.closest('.away-notices') === null && e.getClientRects().length > 0).map((e) => { const r = e.getBoundingClientRect(); return [e.textContent.slice(0, 12), r.x, r.y, r.width, r.height].join() }))
export const moved = (a, b) => a.filter((x, i) => x !== b[i]).slice(0, 5)
export const inFrameAt = (p, x, y) => p.evaluate(([px, py]) => document.elementFromPoint(px, py)?.closest('.away-notices') != null, [x, y])
export const BASE_URL = BASE
