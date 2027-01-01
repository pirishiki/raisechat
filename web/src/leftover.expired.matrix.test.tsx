// L-11 の段 8「窓の答え」のうち、ログインが切れたあと・作り直し中（決まり R14・部品 P13）の 15 マス。1 マス 1 本。名前の終わりの「/E1/S19」「/P13/…」が表のマス。
// 「×」は起きないマス（「該当なし」）。そのあとは、段 5 の時系列（T16）と、R14 の決まりの残り・作り方で気をつける所の 4・R21 (b)（マスの数には入れない）。
// 決まり：自分のログアウトでないログインの画面で選んだファイルは預からず、ファイル名を出さずに「ログインが切れたため、選んだファイルは添付していません。」。
// 自分のログアウトのあと・別の人の画面では何も出さない。作り直しの読み込み中に届いた物は入れ物へ。
import { cleanup, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { flush, until } from './test/heldClock.ts'
import { currentLocation, json, renderApp, returnToTab, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { POST, button, click, later, release, start, type, type X } from './test/goneWorld.ts'
import { respond } from './test/leftoverRead.tsx'
import {
  addFailed,
  composer,
  countLogout,
  editRow,
  expire,
  finishUpload,
  goTo,
  installLeftoverHooks,
  items,
  loginAgain,
  loginOther,
  loginScreen,
  mainBox,
  openPicker,
  recheck,
  retryButtons,
  startEditing,
  world,
  writeMain,
} from './test/leftoverWorld.tsx'
import {
  EXPIRED,
  edited,
  expectTold,
  expiredCount,
  logoutHere,
  pick,
  submitLogin,
  toldKeys,
  toldRows,
} from './test/leftoverTold.tsx'

installLeftoverHooks()

const LATE = 'late.png'
const main = () => items('7').map((s) => s.split(':')[0])

// 本流の入力欄で窓を開く。
async function mainWindow() {
  const x = world()
  await start()
  const input = await openPicker(composer())
  return { x, input }
}
// 期限が切れて、ログインの画面になってから答える。
async function expiredPick(...names: string[]) {
  const w = await mainWindow()
  await expire(w.x)
  await pick(w.input, ...names)
  return w
}
// お知らせが 1 つ出て、ファイル名は出ず、何も送らない。
function expectExpired(...names: string[]) {
  expect(expiredCount()).toBe(1)
  expect(screen.getByText(EXPIRED)).toBeTruthy()
  for (const name of names) {
    expect(document.body.textContent).not.toContain(name)
  }
  expect(FakeXHR.instances).toHaveLength(0)
}
// 何も出さず、何も入れず、何も送らない。
function expectSilent() {
  expect(expiredCount()).toBe(0)
  expect(toldKeys()).toEqual([])
  expect(FakeXHR.instances).toHaveLength(0)
  expect(main()).toEqual([])
}

describe('状態 × 出来事', () => {
  it('期限が切れた画面で選ぶ：ログインの画面に知らせだけを出し、入り直しても入っていない /E1/S19', async () => {
    await expiredPick(LATE)
    expectExpired(LATE)
    await loginAgain()
    expect(main()).toEqual([])
    expect(toldKeys()).toEqual([])
  })

  it('作り直しの読み込み中に入力欄の窓が答える：入れ物へ入り、人が分からない間は「もう一度」の失敗 /E1/S23', async () => {
    const x = world()
    await start()
    countLogout()
    const input = await openPicker(composer())
    const done = await recheck(x)
    await pick(input, LATE)
    expect(expiredCount()).toBe(0)
    await done()
    await later(900)
    expect(items('7')).toEqual([`${LATE}:failed`])
    expect(retryButtons()).toHaveLength(1)
    expect(FakeXHR.instances).toHaveLength(0)
    expect(toldKeys()).toEqual([])
  })

  it('期限切れの前に始めた添付と、ログインし直したあとに届く窓の答えは、どちらも入れ物にある /E26/S19', async () => {
    const x = world()
    await start()
    await writeMain()
    await addFailed(composer())
    const input = await openPicker(composer())
    await expire(x)
    await loginAgain()
    await pick(input, LATE)
    expect(main()).toEqual(expect.arrayContaining(['failed.png', LATE]))
    expect(retryButtons().length).toBeGreaterThan(0)
    expect(expiredCount()).toBe(0)
  })
})

describe('P13 ログインの知らせ（R14）', () => {
  it('同じ窓の答えは 1 回で、知らせは 1 つ。タブに戻っても増えない /P13/二重押し', async () => {
    const { input } = await expiredPick(LATE)
    await pick(input, LATE)
    await returnToTab()
    await later(600)
    expectExpired(LATE)
  })

  it('ほかのタブでログアウトしたあとに選んでも、何も出さない /P13/ほかのタブ', async () => {
    const { input } = await mainWindow()
    simulateLogoutInOtherTab(1)
    await flush(10)
    await until(() => expect(loginScreen()).not.toBeNull())
    await pick(input, LATE)
    expectSilent()
  })

  it('ログインの画面の間に、ほかの人がそのチャンネルを消しても、知らせは同じ 1 つ /P13/同時 ×', async () => {
    const { x } = await expiredPick(LATE)
    // ログインの画面には線がないので、知らせは届かない。タブに戻って確かめ直す。
    x.w.removeChannel(7)
    await returnToTab()
    await later(600)
    expectExpired(LATE)
  })

  it('つなぎ直し・タブに戻るでも、送り直さず、知らせも増えない /P13/通信のやり直し ×', async () => {
    await expiredPick(LATE)
    window.dispatchEvent(new Event('online'))
    await returnToTab()
    await later(600)
    expectExpired(LATE)
  })

  it('時間がたっても、知らせは 1 つのまま /P13/定期的な処理 ×', async () => {
    await expiredPick(LATE)
    await later(60_000)
    expectExpired(LATE)
  })

  it('答えが入り直したあとなら、入れる /P13/遅れ', async () => {
    const { x, input } = await mainWindow()
    await expire(x)
    await loginAgain()
    await pick(input, LATE)
    expect(main()).toEqual([LATE])
    expect(expiredCount()).toBe(0)
  })

  it('知らせは置き場の作り直しに消されず、ログインに失敗しても残り、入れたら消える /P13/失敗', async () => {
    const { x } = await expiredPick(LATE)
    x.failOnce(/^POST \/api\/login$/, () => new Response(JSON.stringify({ code: 'invalid_credentials', message: 'ちがいます' }), { status: 401, headers: { 'Content-Type': 'application/json' } }))
    await submitLogin()
    // 失敗の文は上の知らせの枠に出る（L-203）：「ログインできませんでした。」が頭に付く。
    await until(() => expect(screen.getByText(/ユーザー ID かパスワードが違います。/)).toBeTruthy())
    expectExpired(LATE)
    await loginAgain()
    expect(expiredCount()).toBe(0)
  })

  it('確かめ直しの作り直し中に選んだ物は、ログインの知らせを出さずに入れる /P13/途中で状態が変わる', async () => {
    const x = world()
    await start()
    countLogout()
    const input = await openPicker(composer())
    const done = await recheck(x)
    await pick(input, LATE)
    expect(expiredCount()).toBe(0)
    await done()
    await later(900)
    expect(main()).toEqual([LATE])
    expect(expiredCount()).toBe(0)
  })

  it('ログインの画面の中でほかの画面へ移って戻っても、知らせは出ている /P13/途中で離れる', async () => {
    await expiredPick(LATE)
    await goTo('/signup')
    await goTo('/login')
    expectExpired(LATE)
  })

  it('知らせにファイル名は出さず、何個選んでも 1 つ /P13/境目', async () => {
    await expiredPick('a.png', 'b.png', 'c.png')
    expectExpired('a.png', 'b.png', 'c.png')
  })

  it('読み込み直すと、知らせは消える /P13/読み込み直し', async () => {
    await expiredPick(LATE)
    expectExpired(LATE)
    // ログインの画面には線がないので、reloadHere（線がつながるのを待つ）は使えない。
    const path = currentLocation()
    cleanup()
    renderApp(path)
    await later(900)
    expect(loginScreen()).not.toBeNull()
    expect(expiredCount()).toBe(0)
  })

  it('送信が 401 で切れたと分かった画面でも、この知らせを出す /P13/ログイン切れ', async () => {
    const { x, input } = await mainWindow()
    x.w.me = null
    await type(mainBox() as HTMLElement, '送る文')
    await click(button(composer(), '送信'))
    await later(600)
    await until(() => expect(loginScreen()).not.toBeNull())
    expect(x.count(POST)).toBe(1)
    await pick(input, LATE)
    expectExpired(LATE)
  })
})

// Q-1091：ログインの画面のほかの、ログイン前の画面（新規登録・招待）でも、同じ知らせを出す。
describe('ログイン前の、ほかの画面で選ぶ（Q-1091）', () => {
  const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
  type Answer = () => Response | Promise<Response>
  const heading = (name: string) => screen.queryByRole('heading', { name })
  // 切れてログインの画面になってから、その画面へ移り、そこで窓に答える。
  async function pickAt(path: string, answer: Answer = () => json(200, { workspace_name: 'その他', status: 'joinable' })) {
    const w = await mainWindow()
    // 偽のサーバーは、ログインしていない間はどの頼みにも 401 を返す。本物の招待の確かめは、ログインがなくても答える。
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith(`/api/invites/${TOKEN}`) ? Promise.resolve().then(answer) : inner(input, init),
    )
    await expire(w.x)
    await goTo(path)
    await later(600)
    return w
  }

  it('新規登録の画面：知らせが出て、ログインの画面へ移って戻っても残り、ログインできたら消える', async () => {
    const { input } = await pickAt('/signup')
    await until(() => expect(heading('新規登録')).not.toBeNull())
    expect(expiredCount()).toBe(0)
    await pick(input, LATE)
    expectExpired(LATE)
    await goTo('/login')
    expectExpired(LATE)
    await goTo('/signup')
    expectExpired(LATE)
    await goTo('/login')
    await loginAgain()
    expect(expiredCount()).toBe(0)
    expect(main()).toEqual([])
  })
  it('使えない招待リンクの画面', async () => {
    const { input } = await pickAt('/invite/zz')
    expect(screen.getByText(/この招待リンクは使えません/)).toBeTruthy()
    await pick(input, LATE)
    expectExpired(LATE)
  })
  it('招待リンクを確かめられなかった画面', async () => {
    const { input } = await pickAt(`/invite/${TOKEN}`, () => Promise.reject(new TypeError('Failed to fetch')))
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeTruthy()
    await pick(input, LATE)
    expectExpired(LATE)
  })
  it('招待の画面の「ログインが切れています。」', async () => {
    const { input } = await pickAt(`/invite/${TOKEN}`, () => json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    expect(screen.getByText('ログインが切れています。ログインし直してください。')).toBeTruthy()
    await pick(input, LATE)
    expectExpired(LATE)
  })
  it('招待リンクを確かめている間に選ぶ：移った先の新規登録の画面に出る', async () => {
    let answer: () => void = () => {}
    const { input } = await pickAt(`/invite/${TOKEN}`, () => new Promise<Response>((r) => (answer = () => r(json(200, { workspace_name: 'その他', status: 'joinable' })))))
    await pick(input, LATE)
    await release(() => answer())
    await later(600)
    await until(() => expect(heading('新規登録')).not.toBeNull())
    expectExpired(LATE)
  })
  it('自分でログアウトしたあとは、新規登録・招待の画面でも何も出さない', async () => {
    const { input } = await mainWindow()
    await logoutHere()
    await goTo('/signup')
    await pick(input, LATE)
    expectSilent()
    await goTo('/invite/zz')
    await pick(input, LATE)
    expectSilent()
  })
})

describe('段 5 の時系列と、決まりの残り（マスの数に入れない）', () => {
  it('切れたと気づく前に選ぶ：入れ物へ入り、401 で「もう一度」、入り直すと残っている /T16①', async () => {
    const { x, input } = await mainWindow()
    x.w.me = null
    await pick(input, LATE)
    await until(() => expect(FakeXHR.instances).toHaveLength(1))
    await respond(401, { code: 'unauthenticated', message: 'ログインしてください' })
    await returnToTab()
    await later(600)
    await until(() => expect(loginScreen()).not.toBeNull())
    expect(expiredCount()).toBe(0)
    await loginAgain()
    expect(main()).toEqual([LATE])
  })

  it('気づいたあとに選ぶ：知らせ /T16②', async () => {
    await expiredPick(LATE)
    expectExpired(LATE)
  })

  it('自分でログアウトした画面で選ぶ：何も出さず、入れない /R14 自分のログアウト', async () => {
    const { input } = await mainWindow()
    await logoutHere()
    await pick(input, LATE)
    expectSilent()
  })

  it('別の人が入った画面で選ぶ：何も出さず、入れない /R14 別の人', async () => {
    const { x, input } = await mainWindow()
    await expire(x)
    await loginOther()
    await pick(input, LATE)
    expectSilent()
    expect(items('7')).toEqual([])
  })

  it('自分でログアウト→同じ人が入り直したあと：入力欄の窓の分は入れる /R14 入り直し（入力欄）', async () => {
    const { input } = await mainWindow()
    await logoutHere()
    await loginAgain()
    await pick(input, LATE)
    expect(main()).toEqual([LATE])
    expect(toldKeys()).toEqual([])
  })

  it('自分でログアウト→同じ人が入り直したあと：編集の窓の分は入れずに知らせる /R14 入り直し（編集）', async () => {
    world()
    await start()
    await startEditing()
    const input = await openPicker(editRow())
    await logoutHere()
    await loginAgain()
    await pick(input, LATE)
    expect(edited()).toEqual([])
    expect(FakeXHR.instances).toHaveLength(0)
    expectTold([LATE])
  })

  it('固まっていたタブ：確かめ直しで分かった自分のログアウトでは、知らせを出さない /作り方4', async () => {
    const { x, input } = await mainWindow()
    countLogout()
    x.w.me = null
    await returnToTab()
    await later(600)
    await until(() => expect(loginScreen()).not.toBeNull())
    await pick(input, LATE)
    expectSilent()
    expect(toldRows()).toEqual([])
  })

  it('自分でログアウト→入り直し→そのあとでログインが切れた：自分のログアウトではないので、知らせを出す /R14 入り直してから切れた', async () => {
    const { x, input } = await mainWindow()
    await logoutHere()
    await loginAgain()
    await expire(x)
    await pick(input, LATE)
    expectExpired(LATE)
  })

  it('作り直し中に入れた物の「もう一度」：返事が、知らないログアウトの間に着いても、片づけで消える /R21(d) R14', async () => {
    const x = world()
    await start()
    countLogout()
    const input = await openPicker(composer())
    const done = await recheck(x)
    await pick(input, LATE)
    await done()
    await later(900)
    await click(retryButtons()[0] as HTMLElement)
    await until(() => expect(FakeXHR.instances).toHaveLength(1))
    countLogout()
    await finishUpload(0, LATE)
    expect(items('7')).toEqual([`${LATE}:done`])
    await returnToTab()
    await later(900)
    expect(main()).toEqual([])
  })

  // このタブの知らないログアウトがもう 1 回ある間は、作り直し中に届いた物を入れない（今の main と同じ）。
  it('作り直し中でも、知らないログアウトがある間は入れない /R21(b) R14', async () => {
    const x: X = world()
    await start()
    countLogout()
    const input = await openPicker(composer())
    const done = await recheck(x)
    countLogout()
    await pick(input, LATE)
    expect(main()).toEqual([])
    expect(FakeXHR.instances).toHaveLength(0)
    await done()
  })
})
