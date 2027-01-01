import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { until } from './test/heldClock.ts'
import { browserBack, currentLocation, holdHistoryGo } from './test/helpers.tsx'
import {
  KEEP, N, O, OUT, X, back, comeBack, endLateSave, enter, expire, failed500, flush, frame, goButton, goTo, json, kept, leave, lockName, look, nameBox, noImage, online, open,
  pageHide, pageShow, pass, pickButton, pickDone, picture, press, pressLogout, pressSave, reread, saveButton, startLateSave, startPick, type, unauth, withAvatar,
  type P, type Reply, type World,
} from './test/lateSaveWorld.tsx'

// 結果の分からない保存（docs/matrix-late-profile-save.md）の、2 回目の照合で足りなかった分。
// 名前の頭は、表のマスの番号。

beforeEach(startLateSave)
afterEach(endLateSave)

const at = (path: string | RegExp) => until(() => expect(currentLocation()).toMatch(typeof path === 'string' ? new RegExp(`^${path}$`) : path))
const code400 = () => json(400, { code: 'bad_request', message: 'x' })
const gone = () => json(404, { code: 'not_found', message: 'x' })
const reads = (o: World) => o.s.w.calls.filter((c) => c.method === 'GET' && c.path === '/api/me/profile').length
const esc = async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }); await flush() }
// 使っている途中の作り直しで、「サーバーに届きません」の画面になる。返す関数で、つながる。
const unreachable = async (o: World, how: 'remount' | 'reload') => {
  let down = true
  o.s.w.on('GET /api/me', () => (down ? Promise.reject(new TypeError('Failed to fetch')) : undefined))
  if (how === 'remount') await o.remount('/me')
  else { await o.leavePage(); await o.show('/me') }
  expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
  return async () => { down = false; await press(screen.getByRole('button', { name: 'もう一度試す' })) }
}
// ページがしまわれている間に、飛んでいた頼みが切れた。
const cutWhileHidden = async (o: World) => {
  await pageHide(true)
  for (const w of [...o.saves.splice(0), ...o.settles.splice(0)]) act(() => w.fail())
  await flush()
  await pageShow()
}

describe('表ア の残り', () => {
  it.each(['P2', 'P4'] as P[])('E14/%s 今の値の付かない「分からない」：すぐ読み直し、その値を出す', async (p) => {
    const o = await open()
    await enter(p, o)
    // 知らせより先に、ほかのタブの値がある。
    o.s.changeExt(1, { status_text: 'ほかのタブ' })
    const before = reads(o)
    await o.reply('settle', code400())
    expect(reads(o)).toBe(before + 1)
    expect(document.querySelector<HTMLInputElement>('input[placeholder="例：会議中"]')?.value).toBe('ほかのタブ')
    expect(look()).toMatchObject({ 名前: N, 赤: [X.UNKNOWN], 押せる: true })
  })
  it('E17/P5 版の小さい返事では戻さず、大きい返事は当てる。結果はそのまま', async () => {
    const o = await open()
    o.s.changeExt(1, { status_text: 'ほか' })
    await reread()
    await enter('P5', o)
    await goTo('/me')
    const [now, notice] = [o.s.profileOf(1), frame()]
    let answer = json(200, { ...now, display_name: '古い', version: now.version - 1 })
    o.s.w.on('GET /api/me/profile', () => answer)
    expect(now.version).toBeGreaterThan(1)
    await reread()
    expect([look().名前, frame()]).toEqual([now.display_name, notice])
    answer = json(200, { ...now, display_name: '新しい', version: now.version + 1 })
    await reread()
    expect([look().名前, frame()]).toEqual(['新しい', notice])
  })
  it('E19/P5 S-08 を読めなくても、上の枠には出す', async () => {
    const o = await open()
    await enter('P5', o)
    o.s.w.on('GET /api/me/profile', () => failed500())
    await goTo('/me')
    expect(screen.queryByRole('textbox', { name: /表示名/ })).toBeNull()
    expect(frame()).toEqual([X.F_UNKNOWN])
  })
  it.each(['P1', 'P2', 'P4'] as P[])('E30/%s しまわれている間に頼みが切れた：続きから聞く', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = o.settleCount()
    await cutWhileHidden(o)
    // 保存が切れたら締め（E7）、締めが切れたら待つ（E12）。どちらも、次に必ず聞く。
    await pass(4_000)
    expect([o.settleCount(), o.settles.length]).toEqual([before + 1, 1])
    await o.reply('settle', 'real')
    expect([look().赤.length, look().文, kept()]).toEqual([1, [], null])
  })
  it.each(['P3', 'P4'] as P[])('E33/%s 別の画像が「もうない」：今と同じに、見本を戻して知らせる', async (p) => {
    const o = await open({ me: withAvatar() })
    await enter(p, o)
    const id = await pickDone(o)
    expect(picture()).toBe(id)
    o.s.w.on(`GET /api/me/avatar-uploads/${id}`, gone)
    await startPick(o, 'b.png')
    await press(pickButton())
    expect(picture()).toBe('元')
    expect(look().赤.join()).toContain(X.UNAVAILABLE)
    expect(look().文).toContain(X.CHECKING)
  })
  it.each(['P2', 'P3', 'P4', 'P5'] as P[])('E36/%s 複製されても、元のタブは変わらず、結果まで進む', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = p === 'P5' ? null : look()
    o.locks?.holdByOtherTab(lockName())
    await flush()
    expect(o.locks?.count(lockName())).toBe(2)
    if (p === 'P5') {
      expect([frame(), kept()?.outcome?.kind]).toEqual([[X.F_UNKNOWN], 'unknown'])
      return
    }
    expect(look()).toEqual(before)
    await pass(2_000)
    await o.reply('settle', 'real')
    expect([look().赤, kept()]).toEqual([[X.SAVE_NETWORK], null])
  })
  it('E22 名前の欄で Enter を押しても送らない。押すボタンは本物のボタン（Enter・Space は押したのと同じ）', async () => {
    const o = await open()
    await type(N)
    fireEvent.keyDown(nameBox(), { key: 'Enter' })
    await flush()
    expect([o.saveCount(), nameBox().closest('form'), saveButton().tagName]).toEqual([0, null, 'BUTTON'])
  })
  it.each(['P1', 'P2'] as P[])('E22/%s 押しても「保存しています…」のまま', async (p) => {
    const o = await open()
    await enter(p, o)
    await type('さらに変えた')
    const before = [o.saveCount(), o.settleCount()]
    await pressSave()
    expect([o.saveCount(), o.settleCount()]).toEqual(before)
    expect(look()).toEqual({ 名前: 'さらに変えた', 文: [], 赤: [], ボタン: X.SAVING, 押せる: false, 理由: '' })
  })
})

describe('表ケ・表コ の残り', () => {
  it('h1/P1 保存が 401：ログイン切れの文を出し、ログインを確かめ直す。切れていなければ残る', async () => {
    const o = await open()
    await enter('P1', o)
    const before = o.s.w.calls.filter((c) => c.path === '/api/me').length
    await o.reply('save', unauth())
    expect(look()).toMatchObject({ 名前: N, 赤: [X.F_FAILED + 'ログインが切れています。ログインし直してください。'], 押せる: true })
    expect(o.s.w.calls.filter((c) => c.path === '/api/me').length).toBe(before + 1)
    await at('/me')
  })
  it('E5/M2 「サーバーに届きません」の間に「画像が使えない」と断られた：戻ったら上の枠', async () => {
    const o = await open()
    await enter('P1', o, { change: async () => void (await pickDone(o)) })
    const connect = await unreachable(o, 'remount')
    await o.reply('save', noImage())
    expect([frame(), kept()?.outcome?.kind]).toEqual([[], 'refused'])
    await connect()
    expect(frame()).toEqual([`${X.F_FAILED}${X.UNAVAILABLE}`])
  })
  it('E5/M4 ログアウトの返事待ちに「画像が使えない」と断られた：ログアウトの失敗のあと、その場に出す', async () => {
    const o = await open({ me: withAvatar() })
    await enter('P1', o, { change: async () => void (await pickDone(o)) })
    const out = await pressLogout(o)
    await o.reply('save', noImage())
    expect(look().赤.join()).not.toContain(X.UNAVAILABLE)
    await out.fail()
    expect(look().赤.join()).toContain(X.UNAVAILABLE)
    expect([picture(), frame().filter((t) => !t.includes('ログアウト')), kept()]).toEqual(['元', [], null])
  })
  it.each([['500', () => failed500()], ['届かない', () => 'lost' as const]] as [string, () => Reply][])('E8/M4 %s のあと、ログアウトできた：聞かずに捨てる', async (_name, r) => {
    const o = await open()
    await enter('P1', o)
    const out = await pressLogout(o)
    await o.reply('save', r())
    await out.ok()
    await pass(60_000)
    expect([sessionStorage.getItem(KEEP), o.settleCount(), frame()]).toEqual([null, 0, []])
  })
})

describe('表ウ の残り', () => {
  // ブラウザーに「戻る」を頼んで、まだ着いていない（L4）。
  const moving = async () => {
    const o = await open({ path: OUT })
    await goTo('/me')
    await enter('P3', o)
    await browserBack()
    await flush()
    const land = holdHistoryGo()
    await press(goButton())
    await at('/me')
    return { o, land }
  }
  // ログインが切れたあと、戻ったら続きを聞き、結果まで出る。
  const goesOn = async (o: World) => {
    const before = o.settleCount()
    await comeBack(o)
    expect(o.settleCount()).toBe(before + 1)
    await o.reply('settle', json(200, { answer: 'saved', profile: o.s.changeExt(1, { display_name: N }) }))
    if (currentLocation() === '/privacy') await goTo(OUT)
    expect(frame()).toEqual([X.F_SAVED])
  }
  it('L4/m3 起きない（N18）：移っている途中に S-08 へ移ろうとしても、S-08 のまま。確かめは続く', async () => {
    const { o } = await moving()
    await goTo('/me')
    await at('/me')
    expect([look().名前, look().文, kept() !== null]).toEqual([N, [X.CHECKING], true])
    await pass(2_000)
    expect(o.settles).toHaveLength(1)
  })
  it('L7/m3・L8/m3 起きない（N18）：読み込み中も、読めたあとも、同じ S-08 への移動では何も変わらない', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    let answer: (r: Response | undefined) => void = () => {}
    o.s.w.on('GET /api/me/profile', () => new Promise<Response | undefined>((r) => (answer = r)))
    await goTo('/me')
    const before = reads(o)
    await goTo('/me')
    expect([currentLocation(), goButton(), kept() !== null, reads(o)]).toEqual(['/me', null, true, before])
    answer(undefined)
    await flush()
    expect(look().文).toEqual([X.CHECKING])
    await type('打った字')
    await goTo('/me')
    expect(look()).toMatchObject({ 名前: '打った字', 文: [X.CHECKING] })
  })
  it('L4/m4 移っている途中にログインが切れる：戻ったら続け、結果まで出る', async () => {
    const { o } = await moving()
    await expire(o)
    await goesOn(o)
  })
  it.each([['L5', OUT], ['L6', '/privacy']])('%s/m4 離れた画面でログインが切れる：戻ったら続け、結果まで出る', async (_l, path) => {
    const o = await open()
    await enter('P3', o)
    await leave(path)
    o.s.w.me = null
    act(() => void window.dispatchEvent(new Event('focus')))
    await flush()
    await goesOn(o)
  })
  it('L10/m1 ログインの画面から登録の画面へ移っても、戻ったら続け、結果まで出る', async () => {
    const o = await open()
    await enter('P3', o)
    await expire(o)
    await goTo('/signup')
    await at('/signup')
    await goTo('/login')
    await goesOn(o)
  })
  it('L8/m1 変えた欄がなければ、確かめ中でも、窓を出さずに移る', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    await goTo('/me')
    expect(look()).toMatchObject({ 名前: O, 文: [X.CHECKING] })
    await goTo(OUT)
    await at(OUT)
    expect([goButton(), kept() !== null]).toEqual([null, true])
  })
  it('L9/m2 起きない（N17）：人を確かめている間に Esc を押しても、何も起きない', async () => {
    const o = await open()
    await enter('P3', o)
    await o.leavePage()
    const before = o.settleCount()
    let release: (r: Response | undefined) => void = () => {}
    o.s.w.on('GET /api/me', () => new Promise<Response | undefined>((r) => (release = r)))
    await o.show('/me')
    await esc()
    expect([goButton(), currentLocation(), kept() !== null, o.settleCount()]).toEqual([null, '/me', true, before])
    release(undefined)
    await flush()
    expect(o.settleCount()).toBe(before + 1)
  })
  it('L11/m1・m2 起きない（N20・N17）：「サーバーに届きません」の間は、移っても Esc でも、その画面のまま。つながったら、移った先で続ける', async () => {
    const o = await open()
    await enter('P3', o)
    const connect = await unreachable(o, 'reload')
    const before = o.settleCount()
    await esc()
    await goTo(OUT)
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
    expect([goButton(), kept() !== null, o.settleCount()]).toEqual([null, true, before])
    await connect()
    await at(OUT)
    expect(o.settleCount()).toBe(before + 1)
  })
})

describe('表カ・表キ の残り', () => {
  it('w4/c1 覚えは、いつも 1 件を書きかえるだけ：進みのどこでも、1 つしかない', async () => {
    const o = await open()
    const names = () => Object.keys(sessionStorage).filter((k) => k.startsWith('raisechat:profile-save:'))
    const seen: string[][] = []
    const step = async (run: () => Promise<unknown>) => { await run(); seen.push(names()) }
    await step(() => enter('P1', o))
    const id = kept()?.id
    o.s.changeExt(1, { status_text: 'ほか' })
    await step(() => o.reply('save', 'real'))
    await step(() => o.reply('save', 'lost'))
    await step(() => o.reply('settle', 'lost'))
    await step(() => pass(2_000))
    expect([seen, kept()?.id, kept()?.version]).toEqual([Array(5).fill([KEEP]), id, 2])
  })
  it('w6/c5 聞き直しをくり返しても、待つ文の要素は作り直されず、中身も書きかわらない（ちらつかず、読み上げない）', async () => {
    const o = await open()
    await enter('P3', o)
    const status = [...document.querySelectorAll('.away-notices [role=alert]')].find((e) => e.textContent === X.CHECKING) as HTMLElement
    let changes = 0
    const watch = new MutationObserver((list) => { changes += list.length })
    watch.observe(status, { childList: true, characterData: true, subtree: true })
    for (const ms of [2_000, 4_000, 8_000]) {
      await pass(ms)
      await o.reply('settle', 'lost')
    }
    watch.disconnect()
    expect([changes, status.isConnected, status.textContent]).toEqual([0, true, X.CHECKING])
  })
  it('T2 押してから 20 秒ちょうどの 409 は送り直す。こえたら送らない', async () => {
    const real = performance.now.bind(performance)
    let now = 1_000
    performance.now = () => now
    try {
      const o = await open()
      await enter('P1', o)
      o.s.changeExt(1, { status_text: 'a' })
      now = 21_000
      await o.reply('save', 'real')
      expect(o.saves).toHaveLength(1)
      o.s.changeExt(1, { status_text: 'b' })
      now = 21_001
      await o.reply('save', 'real')
      expect([o.saves.length, look().赤]).toEqual([0, [X.SAVE_SERVER]])
    } finally {
      performance.now = real
    }
  })
  it('T5 寝ていて時計が遅れていた：タブに戻った時に 1 本だけ聞く。遅れて来た時計では、2 本目を出さない', async () => {
    const o = await open()
    await enter('P3', o)
    const before = o.settleCount()
    // 時計が来る前（遅れている間）に、タブに戻る。
    await back()
    await online()
    expect(o.settleCount()).toBe(before + 1)
    // 遅れていた時計の時刻を過ぎる。
    await pass(10_000)
    expect([o.settleCount(), o.settles.length]).toEqual([before + 1, 1])
  })
})

it('P5 欄に当てたあとの結果は、もう「待っている物」ではない：打って元に戻せば、変えた欄はない', async () => {
  const o = await open()
  await enter('P3', o, { applied: true })
  await leave()
  await pass(2_000)
  await o.reply('settle', 'real')
  await goTo('/me')
  o.s.changeExt(1, { display_name: 'ほかのタブ' })
  await reread()
  await type('打った字')
  await type('ほかのタブ')
  expect([frame(), look().押せる, look().理由]).toEqual([[X.F_SAVED], false, X.NO_CHANGE])
})
