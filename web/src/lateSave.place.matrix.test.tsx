import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { until } from './test/heldClock.ts'
import { browserBack, currentLocation, holdHistoryGo } from './test/helpers.tsx'
import {
  KEEP, N, O, OUT, X, badName, comeBack, endLateSave, enter, expire, failed500, flush, frame, goButton, goTo, json, kept, leave, look, online, open, pageHide, pageShow, pass, press,
  pressSave, reread, saveButton, startLateSave, stayButton, type, typeStatus, withAvatar, startPick,
  type Reply, type World,
} from './test/lateSaveWorld.tsx'

// 結果の分からない保存（docs/matrix-late-profile-save.md）の、表ウ（いる所 × 結果と人の動き）・表キ（時間）・続けて起きる順番（q）。
// テストの名前の頭（L1/E9）が、表のマスの名前。1 マス 1 本。

beforeEach(startLateSave)
afterEach(endLateSave)

const OUT2 = '/w/3/c/8'
const asking = () => goButton() !== null

// 答えの 4 列。apply：保存は入っていた。
type E = 'E9' | 'E10' | 'E11' | 'E12'
const ES: E[] = ['E9', 'E10', 'E11', 'E12']
const answers: Record<E, Reply> = { E9: 'real', E10: 'real', E11: json(400, { code: 'bad_request', message: 'x' }), E12: 'lost' }
const answer = (o: World, e: E) => o.reply('settle', e === 'E11' ? json(400, { code: 'bad_request', message: 'x' }) : answers[e])
const FRAMES: Record<E, string[]> = { E9: [X.F_NETWORK], E10: [X.F_SAVED], E11: [X.F_UNKNOWN], E12: [] }
const TOLD: Record<E, string[]> = { ...FRAMES, E9: [] }
const go = async () => press(goButton())
const retry = async () => { await pass(30_000); await flush() }

describe('表ウ L1 S-08 にいる', () => {
  it.each(ES)('L1/%s その場に文。上の枠には出さない', async (e) => {
    const o = await open()
    await enter('P2', o, { applied: e === 'E10' })
    await answer(o, e)
    expect(look()).toMatchObject({ E9: { 文: [], 赤: [X.SAVE_NETWORK] }, E10: { 文: [X.SAVED], 赤: [] }, E11: { 文: [], 赤: [X.UNKNOWN] }, E12: { 文: [X.CHECKING], 赤: [] } }[e])
    expect(frame()).toEqual([])
  })
  it('L1/m1 移ろうとする：保存の返事を待つ間は待たせる。確かめ中は、変えた欄があれば窓、なければ移る', async () => {
    const o = await open()
    await enter('P1', o)
    await goTo(OUT)
    await until(() => expect([currentLocation(), asking()]).toEqual(['/me', false]))
    await o.reply('save', 'lost')
    await until(() => expect([currentLocation(), asking()]).toEqual(['/me', false]))
    await o.reply('settle', 'lost')
    await until(() => expect([currentLocation(), asking()]).toEqual(['/me', true]))
    expect(screen.getByText(X.LEAVE_CHECKING)).toBeInTheDocument()
    expect(screen.queryByText(X.LEAVE_CONFIRM)).toBeNull()
    await go()
    // 開き直した画面は、変えた欄がないので、そのまま移る。
    await goTo('/me')
    await goTo(OUT)
    await until(() => expect([currentLocation(), asking()]).toEqual([OUT, false]))
  })
  it('L1/m2・m3 起きない：窓は出ていない・もう S-08 にいる', async () => {
    const o = await open()
    await enter('P3', o)
    expect([asking(), stayButton(), currentLocation()]).toEqual([false, null, '/me'])
  })
  it('L1/m4 ログインが切れる：変えた欄を覚え、戻す', async () => {
    const o = await open()
    await enter('P3', o)
    await type('打ち直した')
    await expire(o)
    await comeBack(o)
    expect(look()).toMatchObject({ 名前: '打ち直した', 文: [X.CHECKING] })
  })
})

// 移る頼みを待たせている。change：待つ間に、変えた欄が残る形にするか。
async function waiting(o: World, dirty: boolean, applied = false) {
  await enter('P1', o)
  await type(dirty ? 'さらに' : O)
  await goTo(OUT)
  await until(() => expect([currentLocation(), asking()]).toEqual(['/me', false]))
  await o.reply('save', applied ? 'applied-lost' : 'lost')
}
describe('表ウ L2 移る頼みを待たせている', () => {
  it.each(ES)('L2/%s 変えた欄があれば窓', async (e) => {
    const o = await open()
    await waiting(o, true, e === 'E10')
    await answer(o, e)
    await until(() => expect([currentLocation(), asking()]).toEqual(['/me', true]))
  })
  it('L2/E9 変えた欄がなければ、残って文を見せる', async () => {
    const o = await open()
    await waiting(o, false)
    await answer(o, 'E9')
    await until(() => expect([currentLocation(), asking(), look().赤]).toEqual(['/me', false, [X.SHORT_NETWORK]]))
    await goTo(OUT)
    await until(() => expect(currentLocation()).toBe(OUT))
  })
  it('L2/E10 変えた欄がなければ移る。画像の失敗の知らせだけなら残る', async () => {
    const o = await open()
    await enter('P1', o)
    await goTo(OUT)
    await o.reply('save', 'applied-lost')
    await answer(o, 'E10')
    await until(() => expect([currentLocation(), frame()]).toEqual([OUT, []]))
    await goTo('/me')
    await type('もう一度')
    await pressSave()
    const x = await startPick(o)
    act(() => o.s.failUpload(x, 500, 'internal', 'x'))
    await flush()
    await goTo(OUT)
    await o.reply('save', 'real')
    await until(() => expect([currentLocation(), asking(), look().文]).toEqual(['/me', false, [X.SAVED]]))
  })
  it('L2/E11 変えた欄がなければ、残って文を見せる', async () => {
    const o = await open({ me: withAvatar() })
    await enter('P1', o, { change: () => press(screen.getByRole('button', { name: '画像を外す' })) })
    await goTo(OUT)
    await o.reply('save', 'lost')
    await answer(o, 'E11')
    await until(() => expect([currentLocation(), asking(), look().赤]).toEqual(['/me', false, [X.UNKNOWN]]))
  })
  it('L2/E12 変えた欄がなければ、残って文を見せる（残26）', async () => {
    const o = await open()
    await enter('P1', o)
    await goTo(OUT)
    // 送った欄がほかの画面でもう同じ値になり、変えた欄がない形。
    o.s.changeExt(1, { display_name: N, status_text: '' })
    await reread()
    await o.reply('save', failed500())
    await answer(o, 'E12')
    if (asking()) {
      // 送った欄は、読み直しで決めない（G11）ので、変えた欄のまま＝窓。
      expect(look().文).toEqual([X.CHECKING])
    } else {
      await until(() => expect([currentLocation(), look().文]).toEqual(['/me', [X.CHECKING]]))
    }
    await until(() => expect(currentLocation()).toBe('/me'))
  })
  it('L2/m1 行き先を新しいほうに替える', async () => {
    const o = await open()
    await waiting(o, true)
    await goTo(OUT2)
    await answer(o, 'E9')
    await go()
    await until(() => expect(currentLocation()).toBe(OUT2))
  })
  it('L2/m2・m3 起きない：窓は出ていない', async () => {
    const o = await open()
    await waiting(o, true)
    expect([stayButton(), currentLocation()]).toEqual([null, '/me'])
  })
  it('L2/m4 ログインが切れる：確かめを出さずに移す', async () => {
    const o = await open()
    await waiting(o, true)
    await expire(o)
    expect(asking()).toBe(false)
  })
})

describe('表ウ L3 「移る・残る」の窓が出ている', () => {
  const window_ = async (value: string, applied = false) => {
    const o = await open()
    await enter('P3', o, { applied })
    await type(value)
    await goTo(OUT)
    expect(asking()).toBe(true)
    await pass(2_000)
    return o
  }
  it.each([['E9', O, false], ['E10', N, true]] as [E, string, boolean][])('L3/%s 変えた欄がなくなれば、閉じて残る', async (e, value, applied) => {
    const o = await window_(value, applied)
    await answer(o, e)
    await until(() => expect([currentLocation(), asking()]).toEqual(['/me', false]))
    expect(e === 'E9' ? look().赤 : look().文).toEqual([e === 'E9' ? X.SHORT_NETWORK : X.SAVED])
    // 止めた移動は捨てた：また変えても、窓は勝手に出ない。
    await type('また')
    expect(asking()).toBe(false)
  })
  it.each(ES)('L3/%s 変えた欄があれば、窓のまま', async (e) => {
    const o = await window_('さらに', e === 'E10')
    await answer(o, e)
    await until(() => expect([currentLocation(), asking()]).toEqual(['/me', true]))
    // 確かめが終われば、窓の文は、いつもの物に戻る。
    expect(screen.queryByText(e === 'E12' ? X.LEAVE_CHECKING : X.LEAVE_CONFIRM)).toBeInTheDocument()
  })
  it('L3/m1 「移る」で移る。確かめは裏で続く', async () => {
    const o = await window_(N)
    await go()
    await until(() => expect([currentLocation(), o.settles.length]).toEqual([OUT, 1]))
  })
  it('L3/m2 「残る」で閉じる。確かめは続く', async () => {
    const o = await window_(N)
    await press(stayButton())
    await until(() => expect([currentLocation(), asking(), look().文, o.settles.length]).toEqual(['/me', false, [X.CHECKING], 1]))
  })
  it('L3/m4 ログインが切れる：窓も閉じる', async () => {
    const o = await window_(N)
    await expire(o)
    expect(asking()).toBe(false)
  })
})

describe('表ウ L4 移っている途中', () => {
  // ブラウザーに「戻る」を頼んで、まだ着いていない。
  const moving = async (applied: boolean) => {
    const o = await open({ path: OUT })
    await goTo('/me')
    await enter('P3', o, { applied })
    await browserBack()
    await flush()
    expect(asking()).toBe(true)
    const land = holdHistoryGo()
    await go()
    await pass(2_000)
    await until(() => expect([currentLocation(), o.settles.length]).toEqual(['/me', 1]))
    return { o, land }
  }
  it.each(ES)('L4/%s 当てずに持つ。着いたら上の枠（残29・q20）', async (e) => {
    const { o, land } = await moving(e === 'E10')
    await answer(o, e)
    expect([frame(), look().文, look().赤]).toEqual([[], [X.CHECKING], []])
    await land()
    await flush()
    await until(() => expect([currentLocation(), frame()]).toEqual([OUT, TOLD[e]]))
    expect(kept() === null).toBe(e === 'E9')
  })
  it.each(['E9', 'E10', 'E11'] as E[])('L4/%s 着く前にまた変えて、移れずに残った：その場に出す', async (e) => {
    const { o } = await moving(e === 'E10')
    await answer(o, e)
    await typeStatus('また変えた')
    await until(() => expect([currentLocation(), asking()]).toEqual(['/me', true]))
    expect(e === 'E10' ? look().文 : look().赤).toEqual([{ E9: X.SAVE_NETWORK, E10: X.SAVED, E11: X.UNKNOWN, E12: '' }[e]])
    expect(frame()).toEqual([])
  })
  it('L4/m4 ログインが切れる', async () => {
    const { o } = await moving(false)
    await expire(o)
    expect(kept()).not.toBeNull()
  })
})

describe('表ウ L5・L6 ほかの画面にいる', () => {
  it.each(ES)('L5/%s 「まだ確かめられません」を見てから離れた', async (e) => {
    const o = await open()
    await enter('P4', o, { applied: e === 'E10' })
    await leave()
    await answer(o, e)
    expect(frame()).toEqual(TOLD[e])
    expect(kept() === null).toBe(e === 'E9')
  })
  it('L5/m1・m3・m4 ほかの画面へ移っても続く。S-08 を開くと文が出る。ログイン切れでも覚える', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    await goTo(OUT2)
    await pass(2_000)
    expect(o.settles).toHaveLength(1)
    await goTo('/me')
    expect(look().文).toEqual([X.CHECKING])
    await goTo(OUT)
    await expire(o)
    expect(kept()).not.toBeNull()
  })
  it.each(ES)('L6/%s 枠のない画面：枠のある画面に移った時に出す（残31・q23）', async (e) => {
    const o = await open()
    await enter('P4', o, { applied: e === 'E10' })
    await leave('/privacy')
    await answer(o, e)
    expect(frame()).toEqual([])
    await goTo(OUT)
    expect(frame()).toEqual(TOLD[e])
    await goTo('/privacy')
    await goTo(OUT)
    expect(frame()).toEqual(TOLD[e])
    // 部品だけを作り直しても、まだ 1 つ出ている。
    await o.remount(OUT)
    expect(frame()).toEqual(TOLD[e])
  })
  it('L6/m1・m3・m4 枠のある画面・S-08 へ移れる。ログイン切れでも覚える', async () => {
    const o = await open()
    await enter('P3', o)
    await leave('/privacy')
    await expireQuietly(o)
    expect(kept()).not.toBeNull()
  })
})
// /privacy は、ログインしていなくても見られる（ログインの画面へは移らない）。
async function expireQuietly(o: World) {
  o.s.w.me = null
  act(() => void window.dispatchEvent(new Event('focus')))
  await flush()
}

describe('表ウ L7・L8 また開いた', () => {
  it.each(ES)('L7/%s まだ読めない間に出た結果', async (e) => {
    const o = await open()
    await enter('P2', o, { applied: e === 'E10' })
    await expire(o)
    let release: (r: Response | undefined) => void = () => {}
    const old = json(200, { ...o.s.profileOf(1), display_name: O, version: 1 })
    o.s.w.on('GET /api/me/profile', () => new Promise<Response | undefined>((r) => (release = r)))
    await comeBack(o)
    await answer(o, e)
    expect(frame()).toEqual(FRAMES[e])
    release(old)
    await flush()
    // 読めたら：版の大きいほうの値を出す（残8・q10）。聞けないなら、待つ文。
    expect(saveButton()).toBeInTheDocument()
    expect(look()).toMatchObject({ 名前: N, 文: e === 'E12' ? [X.CHECKING] : [] })
    expect(look().押せる).toBe(e === 'E9' || e === 'E11')
  })
  it('L7/m1・m4 変えた欄がないので、そのまま移る', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    o.s.w.on('GET /api/me/profile', () => new Promise<Response>(() => {}))
    await goTo('/me')
    await goTo(OUT)
    await until(() => expect([currentLocation(), asking()]).toEqual([OUT, false]))
  })
  it.each(ES)('L8/%s 読めた画面で出た結果。打った字は残る（残26）', async (e) => {
    const o = await open()
    await enter('P3', o, { applied: e === 'E10' })
    await leave()
    if (e === 'E10') {
      // 開き直した画面は、入る前の古い値を読んだ形にする。
      o.s.w.on('GET /api/me/profile', () => json(200, { ...o.s.profileOf(1), display_name: O, version: 1 }))
    }
    await goTo('/me')
    expect(look()).toMatchObject({ 名前: O, 文: [X.CHECKING], 押せる: false, 理由: X.WAIT_CHECK })
    await typeStatus('打った字')
    await retry()
    await answer(o, e)
    expect(document.querySelector<HTMLInputElement>('input[placeholder="例：会議中"]')?.value).toBe('打った字')
    expect(frame()).toEqual(TOLD[e])
    expect(look()).toMatchObject({ 文: e === 'E12' ? [X.CHECKING] : [], 赤: e === 'E9' ? [X.SHORT] : [], 名前: e === 'E10' ? N : O, 押せる: e !== 'E12' })
  })
  it('L8/m1 変えた欄があれば窓。なければ移る', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    await goTo('/me')
    await typeStatus('打った字')
    await goTo(OUT)
    expect(asking()).toBe(true)
    await go()
    await until(() => expect(currentLocation()).toBe(OUT))
  })
  it('L8/m4 打った字を覚える', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    await goTo('/me')
    await typeStatus('打った字')
    await expire(o)
    await comeBack(o)
    expect(document.querySelector<HTMLInputElement>('input[placeholder="例：会議中"]')?.value).toBe('打った字')
  })
})

describe('表ウ L9〜L11 人が分かっていない', () => {
  it('L9 読み込み直した直後：人が分かるまで聞かない。分かったら続ける。切れていたらログインの画面', async () => {
    const o = await open()
    await enter('P3', o)
    const before = o.settleCount()
    await o.leavePage()
    let release: (r: Response | undefined) => void = () => {}
    o.s.w.on('GET /api/me', () => new Promise<Response | undefined>((r) => (release = r)))
    await o.show('/me')
    await online()
    await pass(15_000)
    expect(o.settleCount()).toBe(before)
    release(undefined)
    await flush()
    expect(o.settleCount()).toBe(before + 1)
  })
  it('L9/m4 読み込み直したら、ログインが切れていた：覚えは残り、戻ったら続ける', async () => {
    const o = await open()
    await enter('P3', o)
    await o.leavePage()
    o.s.w.me = null
    await o.show('/me')
    await until(() => expect([currentLocation().startsWith('/login'), kept() !== null, o.settles.length]).toEqual([true, true, 0]))
    await comeBack(o)
    expect(o.settles).toHaveLength(1)
  })
  it.each(ES)('L10/%s ログインの画面：持って待つ。戻ったら出す', async (e) => {
    const o = await open()
    await enter('P2', o, { applied: e === 'E10' })
    await expire(o)
    // 飛んでいた締めは、切れる前の札で通っていた。
    await o.reply('settle', e === 'E9' ? json(200, { answer: 'not_saved', profile: o.s.profileOf(1) }) : e === 'E10' ? json(200, { answer: 'saved', profile: o.s.profileOf(1) }) : answers[e] instanceof Response ? json(400, { code: 'x', message: 'x' }) : 'lost')
    expect(frame()).toEqual([])
    await comeBack(o)
    expect(frame()).toEqual(FRAMES[e])
    expect(o.settles).toHaveLength(e === 'E12' ? 1 : 0)
  })
  it('L10/m1 登録の画面へ移っても、覚えは残る', async () => {
    const o = await open()
    await enter('P3', o)
    await expire(o)
    await goTo('/signup')
    expect(kept()).not.toBeNull()
  })
  it('L11 「サーバーに届きません」の画面：人が分かるまで聞かない', async () => {
    const o = await open()
    await enter('P3', o)
    const before = o.settleCount()
    await o.leavePage()
    let down = true
    o.s.w.on('GET /api/me', () => (down ? Promise.reject(new TypeError('Failed to fetch')) : undefined))
    await o.show('/me')
    await online()
    await pass(40_000)
    expect([o.settleCount(), kept() !== null]).toEqual([before, true])
    down = false
    await press(screen.getByRole('button', { name: 'もう一度試す' }))
    expect(o.settleCount()).toBe(before + 1)
  })
})

describe('表キ 時間', () => {
  it('T1 保存も締めも、20 秒で切る。切ったあとの返事は使わない', async () => {
    const o = await open()
    await enter('P1', o)
    const [late] = o.saves
    await pass(19_999)
    expect([o.saves.length, o.settles.length]).toEqual([1, 0])
    await pass(1)
    await flush()
    expect([o.saves.length, o.settles.length]).toEqual([0, 1])
    late?.done(json(200, { ...o.s.profileOf(1), display_name: N, version: 9 }))
    await flush()
    expect(look().ボタン).toBe(X.SAVING)
    await pass(20_000)
    await flush()
    expect(look().文).toEqual([X.CHECKING])
  })
  it('T2 押してから 20 秒をこえた 409 では、送り直さない', async () => {
    const now = performance.now.bind(performance)
    let shift = 0
    performance.now = () => now() + shift
    try {
      const o = await open()
      await enter('P1', o)
      o.s.changeExt(1, { status_text: 'a' })
      shift = 15_000
      await o.reply('save', 'real')
      expect(o.saves).toHaveLength(1)
      o.s.changeExt(1, { status_text: 'b' })
      shift = 20_001
      await o.reply('save', 'real')
      expect([o.saves.length, o.settleCount(), look().赤]).toEqual([0, 0, [X.SAVE_SERVER]])
    } finally {
      performance.now = now
    }
  })
  it('T3・T4 聞き直しの間は 2・4・8・16・30・30… 秒。文はちらつかない', async () => {
    const o = await open()
    await enter('P3', o)
    for (const ms of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]) {
      await pass(ms - 1)
      expect(o.settles).toHaveLength(0)
      await pass(1)
      expect([o.settles.length, look().文]).toEqual([1, [X.CHECKING]])
      await o.reply('settle', 'lost')
    }
  })
  it('T3 読み込み直したあとも、間は 2・4 秒から始まる（鍵を待っていて聞けなかった分は数えない）', async () => {
    const o = await open()
    await enter('P3', o)
    await o.leavePage()
    await o.show('/me')
    for (const ms of [2_000, 4_000]) {
      expect(o.settles).toHaveLength(1)
      await o.reply('settle', 'lost')
      await pass(ms - 1)
      expect(o.settles).toHaveLength(0)
      await pass(1)
    }
    expect(o.settles).toHaveLength(1)
  })
  it('T8・T9 保存の回数の上限（429）は確かな断り。締めは、待ってまた聞く', async () => {
    const o = await open()
    await enter('P4', o)
    await o.reply('settle', json(429, { code: 'rate_limited', message: 'x' }))
    expect(look().文).toEqual([X.CHECKING])
    await pass(4_000)
    await o.reply('settle', 'real')
    expect(look().赤).toEqual([X.SAVE_NETWORK])
  })
  it('J3 締めの返事だけがなくなる：次は「分からない」（K30・q12）', async () => {
    const o = await open()
    await enter('P2', o)
    await o.reply('settle', 'applied-lost')
    await pass(2_000)
    await o.reply('settle', 'real')
    expect(look().赤).toEqual([X.UNKNOWN])
  })
})

describe('続けて起きる順番', () => {
  it('残4/q4 送り直しの返事を失って読み込み直す：締めの版は、送り直しの版', async () => {
    const o = await open()
    await enter('P1', o)
    o.s.changeExt(1, { status_text: 'ほか' })
    await o.reply('save', 'real')
    const [late] = o.saves
    await o.leavePage()
    await o.show('/me')
    expect(o.settles[0]?.body).toEqual({ base_version: 2, display_name: N })
    await o.reply('settle', 'real')
    expect(o.s.applySave(late?.body ?? {}).status).toBe(409)
    expect(o.s.profileOf(1).display_name).toBe(O)
  })
  it('残19/q14 結果を見せる前に読み込み直す：聞き直さず、同じ結果', async () => {
    const o = await open()
    await enter('P2', o)
    await expire(o)
    await comeBack(o)
    await o.reply('settle', 'real')
    const before = o.settleCount()
    await o.leavePage()
    await o.show('/me')
    expect([o.settleCount(), frame()]).toEqual([before, [X.F_NETWORK]])
  })
  it('残23/q18 開き直した画面（古い値・何も打っていない）→ 入っている：新しい値・変えた欄なし', async () => {
    const o = await open()
    await enter('P3', o)
    o.s.applySave({ base_version: 1, display_name: N })
    o.s.w.on('GET /api/me/profile', () => json(200, { ...o.s.profileOf(1), display_name: O, version: 1 }))
    await leave()
    await goTo('/me')
    await retry()
    await o.reply('settle', 'real')
    expect(look()).toMatchObject({ 名前: N, 押せる: false, 理由: X.NO_CHANGE })
  })
  it('残30/q22 読み込み直して鍵を待つ間は「保存する」を押せない。覚えは 1 つのまま', async () => {
    const o = await open()
    await enter('P3', o)
    const id = kept()?.id
    await o.leavePage()
    const release = o.locks?.holdByOtherTab(`raisechat:profile-save:${id}`)
    await o.show('/me')
    await typeStatus('打った字')
    await pressSave()
    expect([o.saveCount(), look().理由, kept()?.id]).toEqual([1, X.WAIT_CHECK, id])
    // 前のページの鍵が、2 秒より早く放されれば、続ける。
    release?.()
    await flush()
    expect([o.settles.length, frame()]).toEqual([1, []])
  })
  it('残35/q25 文を見てから移り、読み込み直す → 入っていない：何も出さず、覚えも消える', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    await o.leavePage()
    await o.show(OUT)
    await o.reply('settle', 'real')
    expect([frame(), sessionStorage.getItem(KEEP)]).toEqual([[], null])
  })
  it('しまわれている間に終わらせた結果を、戻った時に覚えから出す', async () => {
    const o = await open()
    await enter('P3', o)
    await leave()
    await pageHide(true)
    sessionStorage.setItem(KEEP, JSON.stringify({ ...kept(), outcome: { kind: 'unknown', reason: '' } }))
    await pageShow()
    expect(frame()).toEqual([X.F_UNKNOWN])
  })
  it('入力の断りが離れたあとに届いた：理由と一緒に上の枠', async () => {
    const o = await open()
    await enter('P1', o)
    await expire(o)
    await o.reply('save', badName())
    await comeBack(o)
    expect(frame()).toEqual([`${X.F_FAILED}入力を確かめてください`])
  })
})
