import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installRepeatPress, removeRepeatPressForTest, setWorldForTest } from './lib/repeatPress.ts'
import { FakeXHR } from './test/attachWorld.tsx'
import { closeBrowserApp, installBrowser, openBrowserApp, quiet, resetBrowser } from './test/browserHistory.tsx'
import { lastSocket } from './test/fakeWebSocket.ts'
import { json, simulateLogoutInOtherTab } from './test/helpers.tsx'
import {
  T,
  chooseFile,
  connect,
  imageFile,
  makeProfileWorld,
  nameBox,
  pick,
  pickButton,
  pickThumbs,
  profile,
  push,
  removeImageButton,
  saveButton,
  section,
  waitLoaded,
} from './test/profileWorld.tsx'

// 移る確かめとプロフィール画像の知らせ（docs/matrix-avatar-keep.md の表コ・表サ）。
//   n1 確かめ中／n2 保存の返事待ち／n3 移っている途中（ブラウザーに「戻る」を頼んで、まだ着いていない）。
// テストの名前の頭（m01/n1）が、表のマスの名前。1 マス 1 本。一番下の検査が、表とテストを突き合わせる。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  closeBrowserApp()
  resetBrowser()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
})

const NAME = '山田 太郎'
const ME = '/me'
const OUT = '/w/3/c/7'
const PLACE = 'プロフィール画像：'
const BAD_TYPE = 'この種類の画像は使えません（JPEG・PNG・WebP）。'

const wait = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)) })
// 確かめのボタンは、出てから 0.5 秒は押しても効かない（L-201）。
const armed = () => wait(560)

async function open(over: Parameters<typeof profile>[3] = {}, isOwner = false) {
  const s = makeProfileWorld({ me: profile(1, 'taro', NAME, over), isOwner })
  // オーナーなら、この画面に「設定へ」のリンクが出る（別のリンクを押す行で使う）。
  if (isOwner) s.w.on('GET /api/workspaces', () => json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: true }] }))
  const b = installBrowser(OUT)
  const router = openBrowserApp()
  await quiet(b)
  await act(async () => { await router.navigate(ME) })
  await waitLoaded()
  await quiet(b)
  const goTo = async (path: string) => { await act(async () => { await router.navigate(path) }); await quiet(b) }
  return { s, b, goTo, user: userEvent.setup() }
}
type O = Awaited<ReturnType<typeof open>>

// ---- 画面の様子
const here = () => window.location.pathname
const asking = () => screen.queryAllByRole('button', { name: '移る' }).length
const goButton = () => screen.getByRole('button', { name: '移る' })
const stayButton = () => screen.getByRole('button', { name: '残る' })
const again = () => screen.queryByRole('button', { name: 'もう一度' })
const has = (text: string) => (section().textContent ?? '').includes(text)
const notices = () => (here() === ME ? [...section().querySelectorAll('.failure-list .away-notice')].map((e) => (e.textContent ?? '').replace('閉じる', '')) : [])
const frame = () => screen.queryByRole('region', { name: '離れたあとの知らせ' })?.textContent ?? ''
const inFrame = () => [T.TOO_LARGE, T.UP_SERVER, T.UNAVAILABLE, BAD_TYPE].filter((text) => frame().includes(PLACE + text))
const closeButtons = () => within(section().querySelector('.failure-list') as HTMLElement).getAllByRole('button', { name: '閉じる' })
// 移らずに残っていて、確かめは出ていない。
const stayed = () => expect({ 場所: here(), 確かめ: asking() }).toEqual({ 場所: ME, 確かめ: 0 })
const stillAsking = () => expect({ 場所: here(), 確かめ: asking() }).toEqual({ 場所: ME, 確かめ: 1 })
const left = (frames: string[] = []) => expect({ 場所: here(), 枠: inFrame() }).toEqual({ 場所: OUT, 枠: frames })

// ---- 操作
const type = (value: string) => act(() => void fireEvent.change(nameBox(), { target: { value } }))
const press = async (el: HTMLElement | null) => {
  expect(el).not.toBeNull()
  fireEvent.click(el as HTMLElement)
  await wait()
}
const goBack = async (o: O) => { act(() => window.history.back()); await quiet(o.b) }
const refuse = async (file = imageFile('big.png', 'image/png', 6 * 1024 * 1024)) => { act(() => chooseFile(file)); await wait() }
const fail = async (o: O, x: FakeXHR) => { o.s.failUpload(x, 500, 'internal', 'x'); await wait() }
const finish = async (o: O, x: FakeXHR) => { const id = o.s.finishUpload(x); await wait(); return id }
const okName = (name: string) => json(200, profile(1, 'taro', name, { version: 2 }))
const failed500 = () => json(500, { code: 'internal', message: 'x' })
const gone = () => json(404, { code: 'not_found', message: '見つかりません' })
const logout = async (o: O) => {
  o.s.w.on('POST /api/logout', () => new Response(null, { status: 204 }))
  await press(screen.getByRole('button', { name: 'ログアウト' }))
  await wait()
}
// ほかのタブで自分のプロフィールが変わった知らせ。
const otherTab = async (o: O, change: Parameters<O['s']['changeExt']>[1]) => {
  o.s.changeExt(1, change)
  await connect()
  push({ type: 'profile', user_id: 1 })
  await wait(150)
}
// 返事を手で返す。返事を待っている数は waiting.length。
function hold(o: O, call: string) {
  const waiting: ((r: Response) => void)[] = []
  o.s.w.on(call, () => new Promise<Response>((r) => waiting.push(r)))
  return { waiting, reply: async (r: Response, i = waiting.length - 1) => { act(() => (waiting[i] as (r: Response) => void)(r)); await wait() } }
}
const SAVE = 'POST /api/me/profile'
const checkOf = (id: number) => `GET /api/me/avatar-uploads/${id}`

// ---- 列の状態に入る順番
// n1：いま変えた欄がある所から「戻る」→ 確かめが出る。
async function ask(o: O) {
  await goBack(o)
  await armed()
  stillAsking()
}
// n2：名前を変えて「保存する」→「戻る」。返事は手で返す。
async function pending(o: O, name = '新しい名前') {
  await type(name)
  const save = hold(o, SAVE)
  await press(saveButton())
  await goBack(o)
  stayed()
  return save
}
// n3：「移る」を押した。ブラウザーの「戻る」は、まだ着いていない。
async function go(o: O) {
  await ask(o)
  o.b.hold()
  await press(goButton())
  expect(here()).toBe(ME)
}
// n3：保存が全部できて、自分で移り始めた。
async function selfGo(o: O) {
  const save = await pending(o)
  o.b.hold()
  await save.reply(okName('新しい名前'))
  expect(here()).toBe(ME)
}
const land = async (o: O) => { o.b.release(); await quiet(o.b) }

describe('表サ n1：確かめが出ている間', () => {
  it('m01/n1 打つ：確かめは出たまま。フォーカスは動かない', async () => {
    const o = await open(); await type('新'); await ask(o)
    act(() => nameBox().focus()); await type('新X'); await wait()
    stillAsking(); expect(document.activeElement).toBe(nameBox())
  })
  it('m02/n1 元の値へ戻す：閉じて残る。フォーカスは動かず、そのあと打っても確かめは出ない。もう一度移ろうとすれば出る', async () => {
    const o = await open(); await type('新'); await ask(o)
    act(() => nameBox().focus()); await type(NAME); await wait()
    stayed(); expect(document.activeElement).toBe(nameBox())
    await type('新しい'); await wait(); stayed()
    await goBack(o); stillAsking()
  })
  it('m03/n1 通る画像を選ぶ：送り始める。確かめは出たまま', async () => {
    const o = await open(); await type('新'); await ask(o); await pick(o.s); await wait()
    stillAsking(); expect(pickButton()).toHaveTextContent(T.UPLOAD_CANCEL)
  })
  it('m04/n1 断られる画像を選ぶ：断りの文。確かめは出たまま', async () => {
    const o = await open(); await type('新'); await ask(o); await refuse()
    stillAsking(); expect(notices()).toEqual([T.TOO_LARGE])
  })
  it('m05/n1 「画像を外す」：変えた欄がなくなれば閉じて残る', async () => {
    const o = await open(); await finish(o, await pick(o.s)); await ask(o)
    await press(removeImageButton()); stayed(); expect(document.activeElement).toBe(pickButton())
  })
  it('m05/n1 元の画像がある人は「外す」が変えた欄なので、確かめは出たまま', async () => {
    const p = await open({ avatar_url: '/api/users/1/avatar?v=1' }); await finish(p, await pick(p.s)); await ask(p)
    await press(removeImageButton()); stillAsking()
  })
  it('m06/n1 「アップロードをやめる」：ほかに変えた欄がなければ閉じて残る。フォーカスはボタンのまま', async () => {
    const o = await open(); await pick(o.s); await ask(o)
    await o.user.click(pickButton()); await wait(); stayed(); expect(document.activeElement).toBe(pickButton())
  })
  it('m06/n1 名前も変えてあれば、確かめは出たまま', async () => {
    const o = await open(); await type('新'); await pick(o.s); await ask(o); await press(pickButton()); stillAsking()
  })
  it('m07/n1 「もう一度」：送り直す。確かめは出たまま', async () => {
    const o = await open(); await type('新'); await fail(o, await pick(o.s)); await ask(o); await press(again())
    stillAsking(); expect(pickButton()).toHaveTextContent(T.UPLOAD_CANCEL)
  })
  it('m08/n1 「保存する」：確かめは隠れ、全部保存できたら移る', async () => {
    const o = await open(); await type('新しい名前'); await ask(o)
    const save = hold(o, SAVE); await press(saveButton()); stayed()
    await save.reply(okName('新しい名前')); await quiet(o.b); left()
  })
  it('m09/n1 別のリンクを押す：確かめは 1 つのまま、行き先が替わる', async () => {
    const o = await open({}, true); await type('新'); await ask(o)
    await press(screen.getByRole('link', { name: '設定へ' })); stillAsking()
    await armed(); await press(goButton()); await quiet(o.b); expect(here()).toBe('/w/3/settings')
  })
  it('m10/n1 もう一度「戻る」：確かめは 1 つのまま、行き先を替える', async () => {
    const o = await open({}, true); await type('新'); await o.user.click(screen.getByRole('link', { name: '設定へ' })); await armed(); stillAsking()
    await goBack(o); stillAsking(); await armed(); await press(goButton()); await quiet(o.b); left()
  })
  it('m11/n1 Esc：確かめの中なら閉じて残る。外なら何も起きない', async () => {
    const o = await open(); await type('新'); await ask(o)
    act(() => nameBox().focus()); await o.user.keyboard('{Escape}'); await wait(); stillAsking()
    act(() => stayButton().focus()); await o.user.keyboard('{Escape}'); await wait(); stayed()
  })
  it('m12/n1 「残る」：止めた移動を捨てる。変えた欄は残る', async () => {
    const o = await open(); await type('新'); await ask(o); await press(stayButton())
    stayed(); expect(nameBox()).toHaveValue('新'); expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'プロフィール' }))
  })
  it('m13/n1 「移る」：移る', async () => {
    const o = await open(); await type('新'); await ask(o); await press(goButton()); await quiet(o.b); left()
  })
  it('m14/n1 「ログアウト」：ログインの画面へ', async () => {
    const o = await open(); await type('新'); await ask(o); await logout(o); expect(here()).toBe('/login')
  })
  it('m15/n1 送りが成功：見本が替わる。確かめは出たまま', async () => {
    const o = await open(); const x = await pick(o.s); await ask(o); await finish(o, x); stillAsking(); expect(has(T.PICKED)).toBe(true)
  })
  it('m16/n1 送りが失敗：閉じて残り、文と「もう一度」を見せる。確かめの中のフォーカスは、押したリンクへ', async () => {
    const o = await open(); const x = await pick(o.s)
    const link = screen.getByRole('link', { name: '戻る' }); await o.user.click(link); await armed(); stillAsking()
    act(() => stayButton().focus()); await fail(o, x)
    stayed(); expect(notices()).toEqual([T.UP_SERVER]); expect(again()).not.toBeNull(); expect(document.activeElement).toBe(link)
  })
  it('m16/n1 名前も変えてあれば、確かめは出たまま。文も出る', async () => {
    const o = await open(); await type('新'); const x = await pick(o.s); await ask(o); await fail(o, x); stillAsking(); expect(notices()).toEqual([T.UP_SERVER])
  })
  it.each([[false, '閉じて残る'], [true, '名前も変えてあれば、確かめは出たまま']])('m17/n1 遅れた「ない」（名前も変えた＝%s）：%s。「使えなくなりました」が出る', async (named) => {
    const o = await open(); const id = await finish(o, await pick(o.s)); if (named) await type('新')
    const check = hold(o, checkOf(id)); await fail(o, await pick(o.s)); await ask(o); await check.reply(gone())
    if (named) stillAsking()
    else stayed()
    expect(notices()).toEqual([T.UNAVAILABLE])
  })
  it('m21/n1 ほかのタブが同じ名前を保存した：変えた欄がなくなり、閉じて残る', async () => {
    const o = await open(); await type('同じ名前'); await ask(o); await otherTab(o, { display_name: '同じ名前' }); stayed()
  })
  it('m21/n1 ほかの欄の知らせ：変えた欄が残るので、確かめは出たまま', async () => {
    const o = await open(); await type('新'); await ask(o); await otherTab(o, { status_text: '会議中' }); stillAsking(); expect(nameBox()).toHaveValue('新')
  })
  // 確かめの中にフォーカスを置いたまま、ほかの窓・タブへ移る：blur は来るが、フォーカスの場所（activeElement）は変わらない。
  it('m21/n1 ほかのタブにいる間に、そこで同じ名前を保存した：閉じて残り、フォーカスは押したリンクへ', async () => {
    const o = await open(); await type('同じ名前'); const link = screen.getByRole('link', { name: '戻る' }); await o.user.click(link); await armed(); stillAsking()
    act(() => stayButton().focus()); act(() => void fireEvent.blur(stayButton(), { relatedTarget: null })); expect(document.activeElement).toBe(stayButton())
    await otherTab(o, { display_name: '同じ名前' }); stayed(); expect(document.activeElement).toBe(link)
  })
  // 何もない所を押した：移り先は空で、フォーカスの場所も確かめの中ではなくなる。ほかの窓へ移った時とは分ける。
  it('m21/n1 何もない所を押してから閉じた：フォーカスを動かさない', async () => {
    const o = await open(); await type('同じ名前'); await ask(o); act(() => stayButton().focus()); act(() => stayButton().blur()); expect(document.activeElement).toBe(document.body)
    await otherTab(o, { display_name: '同じ名前' }); stayed(); expect(document.activeElement).toBe(document.body)
  })
  it('m21/n1 確かめの外へフォーカスを移してから閉じた：動かさない', async () => {
    const o = await open(); await type('同じ名前'); await ask(o); act(() => stayButton().focus()); act(() => pickButton().focus())
    await otherTab(o, { display_name: '同じ名前' }); stayed(); expect(document.activeElement).toBe(pickButton())
  })
  it('m21/n1 「外す」の下書きで、ほかのタブが画像を外した：閉じて残る', async () => {
    const o = await open({ avatar_url: '/api/users/1/avatar?v=1' }); await press(removeImageButton()); await ask(o); await otherTab(o, { avatar_url: null }); stayed()
  })
  it('m17/n1 遅れた「ない」で閉じる：確かめの中のフォーカスは、押したリンクへ（s8）', async () => {
    const o = await open(); const id = await finish(o, await pick(o.s)); const check = hold(o, checkOf(id)); await fail(o, await pick(o.s))
    const link = screen.getByRole('link', { name: '戻る' }); await o.user.click(link); await armed(); stillAsking(); act(() => stayButton().focus())
    await check.reply(gone()); stayed(); expect(notices()).toEqual([T.UNAVAILABLE]); expect(document.activeElement).toBe(link)
  })
  it('m22/n1 つなぎ直しの読み直し：m21 と同じ', async () => {
    const o = await open(); await connect(); await type('同じ名前'); await ask(o)
    o.s.changeExt(1, { display_name: '同じ名前' }); await reconnect(); stayed()
  })
  it('m23/n1 ほかのタブでログアウト：ログインの画面へ', async () => {
    const o = await open(); await type('新'); await ask(o); o.s.w.me = null; simulateLogoutInOtherTab(1); await wait(150); expect(here()).toBe('/login')
  })
  it('m24/n1 ワークスペースから外された：確かめは出たまま', async () => {
    const o = await open(); await type('新'); await ask(o); await kicked(o); stillAsking()
  })
  it('m26/n1 画像の知らせの「閉じる」：文と「もう一度」が消える。確かめと下書きは残り、フォーカスは「画像を選ぶ」', async () => {
    const o = await open(); await type('新'); const x = await pick(o.s); await ask(o); await fail(o, x)
    await o.user.click(closeButtons()[0] as HTMLElement); await wait()
    expect(notices()).toEqual([]); expect(again()).toBeNull(); stillAsking(); expect(nameBox()).toHaveValue('新'); expect(document.activeElement).toBe(pickButton())
  })
})

async function reconnect() {
  const line = lastSocket()
  act(() => line.serverClose(1006))
  await waitFor(() => expect(lastSocket()).not.toBe(line), { timeout: 5000 })
  act(() => lastSocket().serverHello())
  await wait(150)
}
async function kicked(o: O) {
  await connect()
  o.s.w.on('GET /api/workspaces', () => json(200, { workspaces: [] }))
  o.s.w.on('GET /api/workspaces/3', () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' }))
  push({ type: 'members', workspace_id: 3 })
  await wait(150)
}

describe('表サ n2：保存の返事を待っている間', () => {
  it('m01/n2 打つ：打った分が残れば、返事のあとに確かめが出る', async () => {
    const o = await open(); const save = await pending(o); await type('もっと新しい'); await save.reply(okName('新しい名前')); await quiet(o.b)
    stillAsking(); expect(nameBox()).toHaveValue('もっと新しい')
  })
  it('m01/n2 送った値と同じに戻れば、移る', async () => {
    const o = await open(); const save = await pending(o); await type('X'); await type('新しい名前'); await save.reply(okName('新しい名前')); await quiet(o.b); left()
  })
  it('m02/n2 元の値へ戻す：保存できたら、変えた欄になって確かめが出る', async () => {
    const o = await open(); const save = await pending(o); await type(NAME); await save.reply(okName('新しい名前')); await quiet(o.b); stillAsking()
  })
  it('m03/n2 開いていた窓から画像を選ぶ：返事のあと、確かめが出る', async () => {
    const o = await open(); const save = await pending(o); await pick(o.s); await save.reply(okName('新しい名前')); await quiet(o.b); stillAsking()
  })
  it('m04/n2 開いていた窓から断られる画像：保存できても残り、断りの文と「保存しました。」。もう一度「戻る」で移る', async () => {
    const o = await open(); const save = await pending(o); await refuse(); await save.reply(okName('新しい名前')); await quiet(o.b)
    stayed(); expect(notices()).toEqual([T.TOO_LARGE]); expect(has(T.SAVED)).toBe(true)
    await goBack(o); left([T.TOO_LARGE])
  })
  // 起きないマス（m05〜m07・m11〜m13）：入口のボタンが効かないか、ない。
  it('m05・m06・m07 の n2：「画像を外す」「やめる」「もう一度」は効かない。m11・m12・m13：確かめは画面にない', async () => {
    const o = await open({ avatar_url: '/api/users/1/avatar?v=1' }); await fail(o, await pick(o.s)); await pending(o)
    const n = o.s.xhrs().length
    await press(removeImageButton()); await press(again())
    expect(removeImageButton()).not.toBeNull(); expect(o.s.xhrs()).toHaveLength(n)
    await pick(o.s); await press(pickButton()); expect(pickButton()).toHaveTextContent(T.UPLOAD_CANCEL)
    expect(asking()).toBe(0)
  })
  it('m08/n2 2 回目の「保存する」は何もしない', async () => {
    const o = await open(); const save = await pending(o); await press(saveButton()); expect(save.waiting).toHaveLength(1)
  })
  it('m09/n2 別のリンク：行き先を替えて待つ', async () => {
    const o = await open({}, true); const save = await pending(o); await press(screen.getByRole('link', { name: '設定へ' })); stayed()
    await save.reply(okName('新しい名前')); await quiet(o.b); expect(here()).toBe('/w/3/settings')
  })
  it('m10/n2 もう一度「戻る」：待って、移る', async () => {
    const o = await open(); const save = await pending(o); await goBack(o); stayed(); await save.reply(okName('新しい名前')); await quiet(o.b); left()
  })
  it('m14/n2 「ログアウト」：ログインの画面へ。あとの返事は画面を変えない', async () => {
    const o = await open(); const save = await pending(o); await logout(o); await save.reply(okName('新しい名前')); await quiet(o.b); expect(here()).toBe('/login')
  })
  it('m15/n2 送りが成功：B が見本に残り、返事のあと確かめが出る', async () => {
    const o = await open(); const save = await pending(o); await finish(o, await pick(o.s)); await save.reply(okName('新しい名前')); await quiet(o.b)
    stillAsking(); expect(has(T.PICKED)).toBe(true); expect(has(T.SAVED)).toBe(true)
  })
  it('m16/n2 送りが失敗：保存できても残り、失敗の文を見せる（Q-983）', async () => {
    const o = await open(); const save = await pending(o); await fail(o, await pick(o.s)); await save.reply(okName('新しい名前')); await quiet(o.b)
    stayed(); expect(notices()).toEqual([T.UP_SERVER])
  })
  it('m17/n2 遅れた「ない」は、保存を待つ間は使わない', async () => {
    const o = await open(); const id = await finish(o, await pick(o.s)); const check = hold(o, checkOf(id)); await fail(o, await pick(o.s))
    const save = await pending(o); await check.reply(gone()); expect(notices()).toEqual([T.UP_SERVER])
    await save.reply(json(200, profile(1, 'taro', '新しい名前', { version: 2, avatar_url: '/api/users/1/avatar?v=2' }))); await quiet(o.b)
    left([T.UP_SERVER])
  })
  it('m18/n2 全部保存できた：移る', async () => {
    const o = await open(); const save = await pending(o); await save.reply(okName('新しい名前')); await quiet(o.b); left()
  })
  it('m18/n2 確かめから「保存する」を押したあと、待つ間に変えた分が残れば、確かめが出直す', async () => {
    const o = await open(); await type('新しい名前'); await ask(o); const save = hold(o, SAVE); await press(saveButton()); await type('もっと'); await save.reply(okName('新しい名前')); await quiet(o.b); stillAsking()
  })
  it.each([
    ['400', () => json(400, { code: 'validation', message: 'x', fields: { display_name: '使えない文字があります' } })],
    ['429', () => json(429, { code: 'rate_limited', message: '短い時間に操作が多すぎます。' })],
    ['500', failed500],
  ])('m19/n2 保存が %s：変えた欄があれば、確かめが出直す', async (_n, reply) => {
    const o = await open(); const save = await pending(o); await save.reply(reply()); await quiet(o.b); stillAsking()
  })
  it('m19/n2 保存が 409（画像が使えない）：見本が元に戻って変えた欄がなくなり、残って「使えなくなりました」を見せる', async () => {
    const o = await open(); await finish(o, await pick(o.s)); const save = hold(o, SAVE); await press(saveButton()); await goBack(o); stayed()
    await save.reply(json(409, { code: 'avatar_upload_unavailable', message: T.UNAVAILABLE })); await quiet(o.b); stayed(); expect(notices()).toEqual([T.UNAVAILABLE])
    await goBack(o); left([T.UNAVAILABLE])
  })
  it('m19/n2 保存が 500 で、変えた欄がない：残って理由を見せる', async () => {
    const o = await open(); const save = await pending(o); await type(NAME); await save.reply(failed500()); await quiet(o.b); stayed(); expect(has('保存できませんでした。')).toBe(true)
  })
  // 20 秒で打ち切った時は「届かない」になる（api の決まり）。ここでは、その「届かない」のあとを見る。
  it('m20/n2 返事が届かない：失敗と同じ。あとから保存できていても、知らせで欄が直るだけで、移らない', async () => {
    const o = await open(); await type('新しい名前'); let cut = () => {}
    o.s.w.on(SAVE, () => new Promise<Response>((_ok, no) => { cut = () => no(new TypeError('Failed to fetch')) }))
    await press(saveButton()); await goBack(o); stayed()
    act(() => cut()); await quiet(o.b); stillAsking(); expect(has(T.SAVE_NETWORK)).toBe(true)
    await otherTab(o, { display_name: '新しい名前' }); stayed()
  })
  it('m22/n2 つなぎ直しの読み直しでは移らず、返事で決まる', async () => {
    const o = await open(); await connect(); const save = await pending(o); o.s.changeExt(1, { status_text: '会議中' }); await reconnect(); stayed()
    await save.reply(json(200, profile(1, 'taro', '新しい名前', { status_text: '会議中', version: 9 }))); await quiet(o.b); left()
  })
  it('m21/n2 ほかのタブの知らせでは移らず、返事で決まる', async () => {
    const o = await open(); const save = await pending(o); await otherTab(o, { status_text: '会議中' }); stayed()
    await save.reply(json(200, profile(1, 'taro', '新しい名前', { status_text: '会議中', version: 9 }))); await quiet(o.b); left()
  })
  it('m23/n2 保存が 401：ログインの画面へ', async () => {
    const o = await open(); const save = await pending(o); o.s.w.me = null; await save.reply(json(401, { code: 'unauthenticated', message: 'x' })); await wait(150); expect(here()).toBe('/login')
  })
  it('m24/n2 ワークスペースから外された：返事で決まる', async () => {
    const o = await open(); const save = await pending(o); await kicked(o); stayed(); await type('もっと'); await save.reply(okName('新しい名前')); await quiet(o.b); stillAsking()
  })
  it('m26/n2 待つ間に失敗した文を「閉じる」：保存できても残る', async () => {
    const o = await open(); const save = await pending(o); await fail(o, await pick(o.s)); await press(closeButtons()[0] as HTMLElement); expect(notices()).toEqual([])
    await save.reply(okName('新しい名前')); await quiet(o.b); stayed()
  })
})

describe('表サ n3：移っている途中', () => {
  it('m01/n3 打つ：着いた時に確かめが出る', async () => {
    const o = await open(); await type('新'); await go(o); await type('新X'); await land(o); stillAsking()
  })
  it('m02/n3 元の値へ戻す：頼んだ「戻る」は取りやめず、移る', async () => {
    const o = await open(); await type('新'); await go(o); await type(NAME); await wait(); await land(o); left()
  })
  it('m03/n3 通る画像を選ぶ：着いた時に確かめが出る。失敗して変えた欄がなくなれば、移って枠に出る', async () => {
    const o = await open(); await selfGo(o); const x = await pick(o.s); await land(o); stillAsking()
    await fail(o, x); stayed(); await goBack(o); left([T.UP_SERVER])
  })
  it('m04/n3 断られる画像を選ぶ：移る。理由は移った先の枠', async () => {
    const o = await open(); await type('新'); await go(o); await refuse(); await land(o); left([T.TOO_LARGE])
  })
  it('m04/n3 自分で移り始めた時も、同じ', async () => {
    const p = await open(); await selfGo(p); await refuse(); await land(p); left([T.TOO_LARGE])
  })
  it('m05/n3 「画像を外す」：変えた欄がなければ移る', async () => {
    const o = await open(); await finish(o, await pick(o.s)); await go(o); await press(removeImageButton()); await land(o); left()
  })
  it('m05/n3 「外す」が変えた欄なら、着いた時に確かめが出る', async () => {
    const p = await open({ avatar_url: '/api/users/1/avatar?v=1' }); await finish(p, await pick(p.s)); await go(p); await press(removeImageButton()); await land(p); stillAsking()
  })
  it('m06/n3 「やめる」：そのまま移る', async () => {
    const o = await open(); await pick(o.s); await go(o); await press(pickButton()); await land(o); left()
  })
  it('m07/n3 「もう一度」：着いた時に確かめが出る', async () => {
    const o = await open(); await type('新'); await fail(o, await pick(o.s)); await go(o); await press(again()); await land(o); stillAsking()
  })
  it('m08/n3 変えた欄がなければ「保存する」は押せない', async () => {
    const o = await open(); await selfGo(o); const save = hold(o, SAVE); await press(saveButton()); expect(save.waiting).toHaveLength(0); await land(o); left()
  })
  it('m08/n3 打って「保存する」：着いても返事を待ち、できたら移る', async () => {
    const o = await open(); await selfGo(o); await type('二回目'); const save = hold(o, SAVE); await press(saveButton()); await land(o); stayed()
    await save.reply(okName('二回目')); await quiet(o.b); left()
  })
  it('m09/n3 別のリンク：止めない。そのリンクの先へ移る', async () => {
    const o = await open({}, true); await type('新'); await go(o); await press(screen.getByRole('link', { name: '設定へ' })); await land(o); expect(here()).toBe('/w/3/settings'); expect(asking()).toBe(0)
  })
  it('m10/n3 もう一度「戻る」：止めない', async () => {
    const o = await open(); await selfGo(o); act(() => window.history.back()); await wait(); await land(o); expect(here()).toBe(OUT); expect(asking()).toBe(0)
  })
  it('m11/n3 Esc：閉じたあと、着いた時に確かめがもう一度出る', async () => {
    const o = await open(); await type('新'); await go(o); act(() => stayButton().focus()); await o.user.keyboard('{Escape}'); await wait(); stayed(); await land(o); stillAsking()
  })
  it('m12/n3 「残る」：同じ。もう一度「移る」で移る', async () => {
    const o = await open(); await type('新'); await go(o); await refuse(); await press(stayButton()); await land(o); stillAsking()
    await armed(); await press(goButton()); await quiet(o.b); left([T.TOO_LARGE])
  })
  it('m13/n3 「移る」の 2 回目：何もしない', async () => {
    const o = await open(); await type('新'); await go(o); await press(goButton()); await land(o); left()
  })
  it('m14/n3 「ログアウト」：ログインの画面へ。画像の文は出ない', async () => {
    const o = await open(); await type('新'); await go(o); await refuse(); await logout(o); await land(o); expect(frame()).not.toContain(PLACE); expect(screen.queryByRole('heading', { name: 'プロフィール' })).toBeNull()
  })
  it('m15/n3 送りが成功：見本に入り、画面が消える時に「消して」と頼む', async () => {
    const o = await open(); const x = await pick(o.s); await go(o); const id = await finish(o, x); await land(o)
    left(); expect(o.s.uploadDeletes).toEqual([id])
  })
  it('m03/n3 選んだ画像が失敗し、変えた欄がなくなる：頼んだ「戻る」が着いて移る。失敗は移った先の枠', async () => {
    const o = await open(); await selfGo(o); const x = await pick(o.s); await fail(o, x); await land(o); left([T.UP_SERVER])
  })
  it('m16/n3 前から送っていた画像が失敗：移った先の枠に出る（Q-995）', async () => {
    const o = await open(); const x = await pick(o.s); await go(o); await fail(o, x); await land(o); left([T.UP_SERVER])
  })
  it('m17/n3 遅れた「ない」：移った先の枠に出る', async () => {
    const o = await open(); const id = await finish(o, await pick(o.s)); const check = hold(o, checkOf(id)); const x = await pick(o.s); await go(o)
    await fail(o, x); await check.reply(gone()); await land(o); left([T.UNAVAILABLE])
  })
  it('m22/n3 つなぎ直しの読み直し：そのまま移る', async () => {
    const o = await open(); await connect(); await type('新'); await go(o); o.s.changeExt(1, { status_text: '会議中' }); await reconnect(); await land(o); left()
  })
  it('m21/n3 ほかのタブの知らせ：そのまま移る', async () => {
    const o = await open(); await type('新'); await go(o); await otherTab(o, { status_text: '会議中' }); await land(o); left()
  })
  it('m23/n3 ほかのタブでログアウト：ログインの画面へ', async () => {
    const o = await open(); await type('新'); await go(o); o.s.w.me = null; simulateLogoutInOtherTab(1); await wait(150); await land(o); expect(screen.queryByRole('heading', { name: 'プロフィール' })).toBeNull()
  })
  it('m24/n3 ワークスペースから外された：止めない', async () => {
    const o = await open(); await type('新'); await go(o); await kicked(o); await land(o); expect(here()).not.toBe(ME)
  })
  it('m25/n3 自分で移り始めて移れなかった（変えた欄なし）：この画面に残り、確かめは出ない。もう一度「戻る」で移る', async () => {
    const o = await open(); const nav = window.navigation as unknown as { traverseTo: (k: string) => unknown }
    const real = nav.traverseTo.bind(window.navigation)
    let refused = () => {}; let tried = 0
    const save = await pending(o)
    nav.traverseTo = () => { tried += 1; const f = new Promise((_r, no) => { refused = () => no(new DOMException('x', 'AbortError')) }); f.catch(() => {}); return { committed: f, finished: f } }
    await save.reply(okName('新しい名前')); await wait(); expect(tried).toBe(1); act(() => refused()); await wait(); nav.traverseTo = real
    stayed(); await goBack(o); left()
  })
  it('m25/n3 移れなかった：変えた欄があれば確かめに戻り、なければ残る。断りの文は残り、あとで移れば枠に出る', async () => {
    const o = await open(); await type('新'); await ask(o)
    const nav = window.navigation as unknown as { traverseTo: (k: string) => unknown }
    const real = nav.traverseTo.bind(window.navigation)
    let refused = () => {}
    nav.traverseTo = () => { const f = new Promise((_r, no) => { refused = () => no(new DOMException('x', 'AbortError')) }); f.catch(() => {}); return { committed: f, finished: f } }
    await press(goButton()); await refuse(); act(() => refused()); await wait(); nav.traverseTo = real
    stillAsking(); await press(stayButton()); await type(NAME); await wait(); stayed(); await goBack(o); left([T.TOO_LARGE])
  })
  it('m25/n3 行き先の 1 件がもうない：待つ間に変えた欄がなくなっていても、「移る」は取りやめず「/」へ移る', async () => {
    const o = await open(); const x = await pick(o.s); await ask(o)
    const nav = window.navigation as unknown as { traverseTo: (k: string) => unknown }
    const real = nav.traverseTo.bind(window.navigation)
    let notFound = () => {}
    nav.traverseTo = () => { const f = new Promise((_r, no) => { notFound = () => no(new DOMException('x', 'InvalidStateError')) }); f.catch(() => {}); return { committed: f, finished: f } }
    await press(goButton()); await fail(o, x); expect(here()).toBe(ME)
    act(() => notFound()); nav.traverseTo = real; await quiet(o.b)
    // 「/」は、開くと、入っているワークスペースの会話へ自分で移る。
    expect(here()).toBe('/w/3/c/7'); expect(inFrame()).toEqual([T.UP_SERVER])
  })
  it('m26/n3 「閉じる」：そのまま移る。閉じた文は枠に出ない', async () => {
    const o = await open(); await type('新'); await go(o); await refuse(); await press(closeButtons()[0] as HTMLElement); await land(o); left()
  })
})

describe('表コ：画像の知らせは、見ないうちに消えない', () => {
  it('s1 保存中に断られる画像 → 成功：断りの文が残り、「保存しました。」も出る', async () => {
    const o = await open(); await finish(o, await pick(o.s)); const save = hold(o, SAVE); await press(saveButton()); await refuse()
    await save.reply(json(200, profile(1, 'taro', NAME, { version: 2, avatar_url: '/api/users/1/avatar?v=2' }))); expect(notices()).toEqual([T.TOO_LARGE]); expect(has(T.SAVED)).toBe(true)
  })
  it('s2 P を保存中に「戻る」→ 断られる画像 → 200：残って両方の文を見せる。もう一度「戻る」で移る', async () => {
    const o = await open(); await finish(o, await pick(o.s)); const save = hold(o, SAVE); await press(saveButton()); await goBack(o); await refuse()
    await save.reply(json(200, profile(1, 'taro', NAME, { version: 2, avatar_url: '/api/users/1/avatar?v=2' }))); await quiet(o.b)
    stayed(); expect(notices()).toEqual([T.TOO_LARGE]); expect(has(T.SAVED)).toBe(true); await goBack(o); left([T.TOO_LARGE])
  })
  it('s4 移ろうとしていれば、500 のあとに確かめが出る', async () => {
    const o = await open(); const save = await pending(o); await refuse(); await save.reply(failed500()); await quiet(o.b); stillAsking(); expect(notices()).toEqual([T.TOO_LARGE])
  })
  it('s4 名前の保存中に断られる画像 → 500：断りの文と、保存の失敗の長い文', async () => {
    const o = await open(); await type('新しい名前'); const save = hold(o, SAVE); await press(saveButton()); await refuse(); await save.reply(failed500())
    expect(notices()).toEqual([T.TOO_LARGE]); expect(has(T.SAVE_SERVER)).toBe(true)
  })
  it('s5 断りの文・送りの失敗の文は、保存を始めても、成功でも失敗でも、「画像を外す」でも消えない', async () => {
    const o = await open({ avatar_url: '/api/users/1/avatar?v=1' }); await fail(o, await pick(o.s)); await refuse(); await type('新しい名前')
    const both = [T.UP_SERVER, T.TOO_LARGE]
    const save = hold(o, SAVE); await press(saveButton()); expect(notices()).toEqual(both)
    await save.reply(failed500()); expect(notices()).toEqual(both)
    await press(saveButton()); await save.reply(json(200, profile(1, 'taro', '新しい名前', { version: 2, avatar_url: '/api/users/1/avatar?v=2' }))); expect(notices()).toEqual(both)
    await press(removeImageButton()); expect(notices()).toEqual(both)
  })
  it('s5 「使えなくなりました」も、保存では消えない', async () => {
    const o = await open(); const id = await finish(o, await pick(o.s)); const check = hold(o, checkOf(id)); await fail(o, await pick(o.s)); await check.reply(gone())
    await type('新しい名前'); const save = hold(o, SAVE); await press(saveButton()); expect(notices()).toEqual([T.UNAVAILABLE]); await save.reply(okName('新しい名前')); expect(notices()).toEqual([T.UNAVAILABLE])
  })
  it('「残る」を押したあとに着いた失敗は、文が出るだけ', async () => {
    const o = await open(); await type('新'); const x = await pick(o.s); await ask(o); await press(stayButton()); await fail(o, x); stayed(); expect(notices()).toEqual([T.UP_SERVER])
  })
  it('s10 失敗 →「閉じる」→ 離れる：文と「もう一度」が消え、箱も残らない。枠にも出ない', async () => {
    const o = await open(); await fail(o, await pick(o.s)); expect(again()).not.toBeNull()
    await o.user.click(closeButtons()[0] as HTMLElement); await wait()
    expect(notices()).toEqual([]); expect(again()).toBeNull(); expect(section().querySelector('.failure-list')).toBeNull(); expect(document.activeElement).toBe(pickButton())
    await goBack(o); left()
  })
  it('s11 閉じずに移る → 枠で「閉じる」→ 戻る：文も「もう一度」もない', async () => {
    const o = await open(); await fail(o, await pick(o.s)); await goBack(o); left([T.UP_SERVER])
    await press(screen.getByRole('button', { name: '閉じる' })); left()
    await o.goTo(ME); await waitLoaded(); expect(notices()).toEqual([]); expect(again()).toBeNull()
  })
  it('s12 「閉じる」→ 次の画像も失敗：文と「もう一度」がまた出る。閉じたあとの断りでは「もう一度」は出ない', async () => {
    const o = await open(); await fail(o, await pick(o.s)); await press(closeButtons()[0] as HTMLElement); await refuse(); expect(again()).toBeNull()
    await fail(o, await pick(o.s)); expect(notices()).toEqual([T.UP_SERVER]); expect(again()).not.toBeNull()
  })
  it('s13 送り中に断り → 送りも失敗：2 つ並ぶ。断りを閉じても「もう一度」は残り、送りを閉じると消える', async () => {
    const o = await open(); const x = await pick(o.s); await refuse(); await fail(o, x); expect(notices()).toHaveLength(2); expect(again()).not.toBeNull()
    const closeOf = (text: string) => within([...section().querySelectorAll<HTMLElement>('.failure-list .away-notice')].find((e) => (e.textContent ?? '').includes(text)) as HTMLElement).getByRole('button', { name: '閉じる' })
    await o.user.click(closeOf(T.TOO_LARGE)); await wait(); expect(again()).not.toBeNull()
    await o.user.click(closeOf(T.UP_SERVER)); await wait(); expect(again()).toBeNull(); expect(document.activeElement).toBe(pickButton())
  })
  it('s13 失敗のあとに断り：「もう一度」は残る（Q-996）。押すと両方消えて、送り直す', async () => {
    const o = await open(); await fail(o, await pick(o.s)); await refuse(); expect(notices()).toHaveLength(2)
    const n = o.s.xhrs().length; await press(again()); expect(notices()).toEqual([]); expect(o.s.xhrs()).toHaveLength(n + 1)
  })
  it('s14 P → B が失敗 →「閉じる」→ 遅れた「ない」：「使えなくなりました」と「もう一度」がまた出る', async () => {
    const o = await open(); const check = hold(o, checkOf(await finish(o, await pick(o.s)))); await fail(o, await pick(o.s)); await press(closeButtons()[0] as HTMLElement); expect(again()).toBeNull()
    await check.reply(gone()); expect(notices()).toEqual([T.UNAVAILABLE]); expect(again()).not.toBeNull()
  })
  it('s14 確かめを待つ間に、次の送りも失敗：古い確かめの「ない」でも、文が出る（見本だけが黙って戻らない）', async () => {
    const o = await open(); const check = hold(o, checkOf(await finish(o, await pick(o.s)))); await fail(o, await pick(o.s)); await fail(o, await pick(o.s))
    expect(check.waiting).toHaveLength(2); await check.reply(gone(), 0); expect(notices()).toEqual([T.UNAVAILABLE])
  })
  it('s14 送りの失敗と断りが並んでいる時に「ない」：失敗の文だけが、その場で替わる。その「閉じる」にあるフォーカスは動かない', async () => {
    const o = await open(); const check = hold(o, checkOf(await finish(o, await pick(o.s)))); await fail(o, await pick(o.s)); await refuse()
    expect(notices()).toEqual([T.UP_SERVER, T.TOO_LARGE]); const close = closeButtons()[0] as HTMLElement; act(() => close.focus())
    await check.reply(gone()); expect(notices()).toEqual([T.UNAVAILABLE, T.TOO_LARGE]); expect(closeButtons()[0]).toBe(close); expect(document.activeElement).toBe(close)
  })
  it('s16 断り → 閉じずに移る → 戻る：枠に 1 回。戻ると画像の下に戻り、枠にはない', async () => {
    const o = await open(); await refuse(); await goBack(o); left([T.TOO_LARGE]); expect(frame().split(PLACE)).toHaveLength(2)
    await o.goTo(ME); await waitLoaded(); expect(notices()).toEqual([T.TOO_LARGE]); expect(frame()).not.toContain(PLACE)
  })
  it('断りが続いたら、あとの理由だけ。次の画像を送ると、断りも失敗も消える', async () => {
    const o = await open(); await refuse(); await refuse(imageFile('a.txt', 'text/plain')); expect(notices()).toEqual([BAD_TYPE])
    await pick(o.s); await wait(); expect(notices()).toEqual([])
  })
  it('送りの失敗が 401：ログインの画面へ。画像の文はどこにも出ない', async () => {
    const o = await open(); const x = await pick(o.s); o.s.w.me = null; o.s.failUpload(x, 401, 'unauthenticated', 'x'); await wait(150); expect(here()).toBe('/login'); expect(frame()).not.toContain(PLACE)
  })
  it('移り終わったあとは、送りをやめているので、失敗は出ない', async () => {
    const o = await open(); const x = await pick(o.s); await ask(o); await press(goButton()); await quiet(o.b); await fail(o, x); left()
  })
  it('自分で移り始めたあと、同じ絵文字を選び直しても（値は変わらない）、断りの文は枠に出る', async () => {
    const o = await open({ status_emoji: '👍' }); await type('新しい名前'); const save = hold(o, SAVE); await press(saveButton()); await goBack(o); o.b.hold()
    await save.reply(json(200, profile(1, 'taro', '新しい名前', { status_emoji: '👍', version: 2 }))); await refuse(); await pickThumbs(o.user); await land(o); left([T.TOO_LARGE])
  })
  it('送っている間に、断りの「閉じる」を Enter で 2 回：2 回目は止まり、送りは続く。0.5 秒あとの Enter は効く', async () => {
    const o = await open(); await pick(o.s); await refuse(); act(() => (closeButtons()[0] as HTMLElement).focus())
    const stopped: unknown[] = []
    installRepeatPress((x) => stopped.push(x))
    setWorldForTest({ byHuman: () => true, shown: (e) => e.isConnected })
    // jsdom の出来事の時刻は、見張りの時計とちがうので、そろえる。
    vi.spyOn(Event.prototype, 'timeStamp', 'get').mockImplementation(() => performance.now())
    try {
      await o.user.keyboard('{Enter}'); expect(document.activeElement).toBe(pickButton())
      await o.user.keyboard('{Enter}'); expect(pickButton()).toHaveTextContent(T.UPLOAD_CANCEL); expect(stopped).toHaveLength(1)
      await wait(700); await o.user.keyboard('{Enter}'); await wait(); expect(pickButton()).toHaveTextContent('画像を選ぶ')
    } finally {
      removeRepeatPressForTest()
      setWorldForTest({})
    }
  })
})

// 表サの、起きるマスの全部にテストがあり、起きないマスには理由がある。テストの名前の頭が、マスの名前（m01/n1。まとめた物は「m21・m22 の n2」）。
describe('表サとテストの突き合わせ', () => {
  const doc = readFileSync(resolve(process.cwd(), '..', 'docs', 'matrix-avatar-keep.md'), 'utf8')
  const source = readFileSync(resolve(process.cwd(), 'src', 'profile.avatar.leave.matrix.test.tsx'), 'utf8')
  const names = [...source.matchAll(/^ {2}it(?:\.each\([\s\S]*?\))?\('([^']*)'/gm)].map((m) => m[1] as string)
  const covered = new Set(
    names.flatMap((name) => {
      const one = /^(m\d\d)\/(n\d)/.exec(name)
      const many = /^((?:m\d\d・?)+) の (n\d)/.exec(name)
      return one !== null ? [`${one[1]}/${one[2]}`] : many !== null ? (many[1] as string).split('・').map((m) => `${m}/${many[2]}`) : []
    }),
  )
  const cells = doc
    .split('\n')
    .filter((l) => /^\| m\d\d /.test(l))
    .flatMap((l) => {
      const [name, ...columns] = l.split('|').slice(1, -1).map((c) => c.trim())
      return columns.map((text, i) => ({ id: `${(name as string).slice(0, 3)}/n${i + 1}`, text }))
    })
  it('起きるマスには、全部テストがある', () => {
    expect(cells).toHaveLength(78)
    expect(cells.filter((c) => !c.text.startsWith('起きない')).map((c) => c.id).filter((id) => !covered.has(id))).toEqual([])
  })
  it('起きないマスには、全部理由がある', () => {
    expect(cells.filter((c) => c.text.startsWith('起きない') && !/^起きない：N\d+（/.test(c.text)).map((c) => c.id)).toEqual([])
  })
})
