// L-203 の段 5〜9 の台本（l203-read・dialog・size・invite・react）が使う、人が何人かいるワークスペース。本物のサーバーで作る。
// 甲（非公開。自分だけ）・乙（公開。自分とほか 1 人）・丙（公開。自分は入っていない）・丁（公開。まだ 0 件）。
import { BASE_URL, abortHeldOnClose, browser, sleep } from './l203-world.mjs'

const NAMES = ['鈴木 次郎', '佐藤 三郎', 'とても長い表示名を付けている高橋 四郎左衛門さん', '田中 五郎', '伊藤 六郎', '渡辺 七子', '山本 八重']
export const NG = { status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'not_allowed', message: 'いまは操作できません。' }) }

// 1 人作る。返すのは、その人として頼む関数と、ログインの覚え。
let serial = 0
async function person(displayName) {
  const cx = await browser.newContext()
  const p = await cx.newPage()
  await p.goto(BASE_URL + '/login')
  const login = `q${serial++}${Date.now().toString(36).slice(-8)}`
  const me = await p.evaluate(async ([id, name]) => {
    const r = await fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login_id: id, display_name: name, password: 'Frame-check-2027-one' }) })
    if (!r.ok) throw new Error(`signup ${r.status} ${await r.text()}`)
    const b = await r.json()
    return b.id ?? b.user.id
  }, [login, displayName])
  const post = (path, body) => p.evaluate(async ([path, body, me]) => {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-RaiseChat-User': String(me) }, body: JSON.stringify(body ?? {}) })
    if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`)
    const text = await r.text()
    return text === '' ? null : JSON.parse(text)
  }, [path, body, me])
  return { cx, me, post, login, state: await cx.storageState() }
}

const key = () => crypto.randomUUID()
export async function people() {
  const owner = await person('枠の人')
  const ws = (await owner.post('/api/workspaces', { name: '窓の確かめ', client_key: key() })).workspace.id
  const token = (await owner.post(`/api/workspaces/${ws}/invites`, { client_key: key() })).invite.token
  const others = []
  for (const n of NAMES) {
    const o = await person(n)
    await o.post(`/api/invites/${token}/join`)
    others.push(o)
  }
  const channel = async (by, name, secret = false) => (await by.post(`/api/workspaces/${ws}/channels`, { name, description: '', is_private: secret, client_key: key() })).conversation.id
  const say = async (by, conv, body) => (await by.post(`/api/workspaces/${ws}/conversations/${conv}/messages`, { body, client_key: key() })).message.id
  const kou = await channel(owner, 'kou', true), otsu = await channel(owner, 'otsu'), hei = await channel(owner, 'hei'), tei = await channel(owner, 'tei')
  await others[0].post(`/api/workspaces/${ws}/conversations/${otsu}/join`)
  await others[0].post(`/api/workspaces/${ws}/conversations/${tei}/join`)
  // 丙は、ほかの人が入ってから自分は抜ける（チャンネルを作れるのはオーナーだけ）。
  await others[0].post(`/api/workspaces/${ws}/conversations/${hei}/join`)
  await owner.post(`/api/workspaces/${ws}/conversations/${hei}/leave`)
  const react = (by, conv, id, emoji) => by.post(`/api/workspaces/${ws}/conversations/${conv}/messages/${id}/reactions/add`, { emoji })
  for (let i = 1; i <= 6; i++) {
    const id = await say(owner, otsu, `${i} 行目の文です。`)
    if (i % 2 === 0) for (const e of ['👍', '🎉']) await react(owner, otsu, id, e)
  }
  for (let i = 1; i <= 3; i++) await react(others[0], hei, await say(others[0], hei, `丙の ${i} 行目です。`), '👍')
  await say(owner, kou, '甲の文です。')
  return { ws, kou, otsu, hei, tei, owner, others, say, token }
}

// 画面の大きさの組。text2 は文字だけ 2 倍、zoom2 は画面の拡大 200%（1280×800 の窓）。
export const SIZES = {
  'スマホ 375×667': { width: 375, height: 667 },
  '低い 375×360': { width: 375, height: 360 },
  '横 667×375': { width: 667, height: 375 },
  '拡大 200%': { width: 640, height: 400, zoom: 2 },
  'スマホ・文字 2 倍': { width: 375, height: 667, text: 2 },
  'PC 1280×800': { width: 1280, height: 800 },
}

// 画面を開く。hold に当てはまる頼みは止め、release(返事) で 1 つずつ返す（返事がなければ切る）。
export async function screen(w, path, { size = SIZES['PC 1280×800'], hold = null, state = w.owner.state } = {}) {
  const cx = abortHeldOnClose(await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: size.zoom ?? 1, colorScheme: 'dark', storageState: state }))
  const held = []
  if (hold !== null) await cx.route(hold, (r) => (r.request().method() === 'POST' ? void held.push(r) : r.continue()))
  const p = await cx.newPage(); p.setDefaultTimeout(20_000)
  await p.goto(BASE_URL + path)
  await p.locator('h1:visible, h2:visible').first().waitFor()
  if (size.text !== undefined) await p.evaluate((k) => {
    // 文字の大きさだけを k 倍にする（CSS の font-size の px を書きかえる。あとから出る物にも効く）。
    const grow = (rules) => { for (const r of rules) { if (r.cssRules?.length > 0) grow(r.cssRules); const f = r.style?.fontSize; if (f?.endsWith('px')) r.style.fontSize = `${parseFloat(f) * k}px` } }
    for (const s of document.styleSheets) grow(s.cssRules)
    if (getComputedStyle(document.body).fontSize === '16px') document.documentElement.style.fontSize = `${16 * k}px`
  }, size.text)
  await sleep(500)
  return {
    cx, p, held,
    release: async (answer = NG) => { const r = held.shift(); await (answer === null ? r.abort() : answer === 'go' ? r.continue() : r.fulfill(answer)); await sleep(250) },
  }
}

// 「ワークスペースを作る」の画面は、ワークスペースの一覧を読み終えてから「戻る」（1 つもなければ、招待リンクの案内の文）が足され、下の「ログアウト」が下がる
// （開いた直後の分は、今回は直さない。Q-1039・L-209）。返事で動いたかを測る前に、それが出るまで待つ（遅い機械では、開いて 1 秒では足りない）。
export const madeReady = (p) => p.locator('main').getByText(/^(戻る|招待リンクをもらった人は、.*)$/).first().waitFor()

// 押せる物・行・見出しの四角（窓が開いていれば窓の中だけ）。文は入れない（待つ間に替わるため）。
export const boxes = (p, root = 'body', skip = '.dialog-tray, .away-notices') => p.evaluate(([root, skip]) => [...document.querySelectorAll(root)].at(-1) && [...[...document.querySelectorAll(root)].at(-1).querySelectorAll('button, a[href], textarea, input, select, li, h1, h2, h3, [data-msg-id]')]
  .filter((e) => e.closest(skip) === null && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden')
  .map((e) => { const r = e.getBoundingClientRect(); return { what: `${e.tagName} ${(e.getAttribute('aria-label') ?? e.textContent).trim().slice(0, 16)}`, at: [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10).join() } }), [root, skip])
export const shifted = (a, b) => (a.length !== b.length ? [`数が ${a.length} → ${b.length}`] : a.filter((x, i) => x.at !== b[i].at).map((x) => `${x.what} ${x.at} → ${b[a.indexOf(x)].at}`)).slice(0, 4)
