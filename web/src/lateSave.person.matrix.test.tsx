import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { until } from './test/heldClock.ts'
import { currentLocation, simulateLogoutInOtherTab, simulateLogoutWhileAway } from './test/helpers.tsx'
import {
  DRAFT, N, O, OUT, PS, X, badName, comeBack, endLateSave, enter, expire, failed500, flush, frame, goTo, installLocks, json, kept, look, many, online, open, otherPerson, pass,
  press, pressLogout, pressSave, startLateSave, type, typeStatus, unauth, wrongUser,
  type P, type Reply, type World,
} from './test/lateSaveWorld.tsx'

// 結果の分からない保存（docs/matrix-late-profile-save.md）の、表ケ（人の出来事 × 保存の進み）と 表コ（返事・合図 × 今の人）。
// テストの名前の頭（h1/P1・E1/M3）が、表のマスの名前。1 マス 1 本。

beforeEach(startLateSave)
afterEach(endLateSave)

const others = (...real: P[]) => PS.filter((p) => !real.includes(p))
const counts = (o: World) => [o.saveCount(), o.settleCount()]
const focus = async () => { act(() => void window.dispatchEvent(new Event('focus'))); await flush() }
// 捨てた：覚えも知らせもなく、このあと何分たっても聞かない。
async function thrownAway(o: World) {
  const before = counts(o)
  expect([kept(), frame()]).toEqual([null, []])
  await pass(120_000)
  await online()
  expect(counts(o)).toEqual(before)
}

describe('表ケ 人の出来事 × 保存の進み', () => {
  it.each(others('P1', 'P2', 'P4'))('h1/%s 起きない：自分の頼みは飛んでいない', async (p) => {
    const o = await open()
    await enter(p, o)
    expect([o.saves.length, o.settles.length]).toEqual([0, 0])
  })
  it('h1/P1 保存が 401・別の人：「入っていない」で終える。締めない', async () => {
    const o = await open()
    await enter('P1', o)
    await o.reply('save', wrongUser())
    expect(look()).toMatchObject({ 名前: N, 赤: [X.F_FAILED + X.USER_CHANGED], 押せる: true })
    await pressSave()
    await o.reply('save', unauth())
    expect(look().赤).toHaveLength(1)
    expect([o.settleCount(), kept()]).toEqual([0, null])
  })
  it.each([['P2', unauth], ['P2', wrongUser], ['P4', unauth], ['P4', wrongUser]] as [P, () => Response][])('h1/%s 締めが 401・別の人：待って、また聞く', async (p, res) => {
    const o = await open()
    await enter(p, o)
    await o.reply('settle', res())
    expect(look().文).toEqual([X.CHECKING])
    const before = o.settleCount()
    await pass(p === 'P2' ? 2_000 : 4_000)
    expect(o.settleCount()).toBe(before + 1)
  })
  it('h1/P4 締めが 401 で本当にログインが切れていた：ログインの画面へ。同じ人が戻ったら聞く', async () => {
    const o = await open()
    await enter('P4', o)
    o.s.w.me = null
    await o.reply('settle', unauth())
    await until(() => expect(currentLocation()).toMatch(/^\/login/))
    const before = o.settleCount()
    await comeBack(o)
    expect(o.settleCount()).toBe(before + 1)
  })

  it.each(PS)('h2/%s ほかの頼みでログイン切れが分かる：持ったまま。飛んでいる返事は待ち、戻るまで聞かない', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = counts(o)
    await expire(o)
    expect(kept() === null).toBe(p === 'P0')
    await pass(15_000)
    expect(counts(o)).toEqual(before)
    expect(frame()).toEqual([])
  })
  it.each(PS)('h3/%s 確かめ直しで同じ人のまま：そのまま（すぐ聞く合図にしない）', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = [counts(o), kept(), frame()]
    await focus()
    await focus()
    expect([counts(o), kept(), frame()]).toEqual(before)
  })
  it.each(PS)('h4/%s 確かめ直しが届かない：そのまま', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = [counts(o), kept(), frame()]
    o.s.w.on('GET /api/me', () => Promise.reject(new TypeError('Failed to fetch')))
    await focus()
    expect([counts(o), kept(), frame()]).toEqual(before)
    await until(() => expect(currentLocation()).toBe(p === 'P5' ? OUT : '/me'))
  })
  it.each(PS)('h5/%s 「ログアウト」を押した：返事が出るまで、聞かない・消さない', async (p) => {
    const o = await open()
    await enter(p, o)
    if (p === 'P5') {
      await goTo('/me')
    }
    const before = [counts(o), kept(), frame()]
    await pressLogout(o)
    await pass(10_000)
    await online()
    expect([counts(o), kept(), frame()]).toEqual(before)
    if (p !== 'P1' && p !== 'P2') {
      expect(look()).toMatchObject({ 押せる: false, 理由: p === 'P3' || p === 'P4' ? X.WAIT_CHECK : X.WAIT_LOGOUT })
    }
  })
  it.each(PS)('h6/%s ログアウトの失敗：待っていたら、すぐ聞く。離れた結果は出たまま', async (p) => {
    const o = await open()
    await enter(p, o)
    if (p === 'P5') {
      await goTo('/me')
    }
    const before = [o.saveCount(), o.settleCount() + (p === 'P3' ? 1 : 0)]
    const out = await pressLogout(o)
    await out.fail()
    expect(counts(o)).toEqual(before)
    expect(frame().filter((t) => t.startsWith('プロフィール'))).toEqual(p === 'P5' ? [X.F_UNKNOWN] : [])
  })
  it('h6/P5 その場の結果は、返事が出てから当てる', async () => {
    const o = await open()
    await enter('P1', o)
    const out = await pressLogout(o)
    await o.reply('save', badName())
    expect(look()).toMatchObject({ ボタン: X.SAVING, 押せる: false, 赤: [] })
    await out.fail()
    expect(look().赤).toContain(X.F_FAILED + X.NAME_LONG)
    expect(kept()).toBeNull()
  })

  const gone: [string, string, (o: World) => Promise<void>][] = [
    ['h7', 'ログアウトできた', async (o) => (await pressLogout(o)).ok()],
    ['h8', 'ほかのタブでログアウトした', async () => { simulateLogoutInOtherTab(1); await flush() }],
    ['h8', 'ほかのタブでログアウトしたことに、あとで気づく（同じ人でまたログインしていた）', async () => { simulateLogoutWhileAway(1); await focus() }],
    ['h9', '別の人と分かった', otherPerson],
  ]
  for (const [h, name, act_] of gone) {
    it.each(PS)(`${h}/%s ${name}：覚えも捨てる。何も出さない`, async (p) => {
      const o = await open()
      await enter(p, o)
      if (h === 'h7' && p === 'P5') {
        await goTo('/me')
      }
      await act_(o)
      const writes = o.s.saves.length
      const late = [...o.saves, ...o.settles]
      expect([kept(), frame()]).toEqual([null, []])
      for (const w of late) w.done(json(200, { ...o.s.profileOf(1), display_name: N, version: 40 }))
      o.saves.splice(0)
      o.settles.splice(0)
      await flush()
      await thrownAway(o)
      expect(o.s.saves).toHaveLength(writes)
    })
  }

  it.each(PS)('h10/%s 同じ人がログインし直す：待っていたら、すぐ聞く。飛んでいれば返事を待つ。結果は上の枠', async (p) => {
    const o = await open()
    await enter(p, o)
    await expire(o)
    const before = [o.saveCount(), o.settleCount() + (p === 'P3' ? 1 : 0)]
    await comeBack(o)
    expect(counts(o)).toEqual(before)
    expect(frame()).toEqual(p === 'P5' ? [X.F_UNKNOWN] : [])
    if (p === 'P1') {
      await o.reply('save', 'real')
      expect(frame()).toEqual([X.F_SAVED])
    }
  })
  it.each(PS)('h11/%s 「サーバーに届きません」のあと「もう一度試す」で、同じ人：h10 と同じ', async (p) => {
    const o = await open()
    await enter(p, o)
    let down = true
    o.s.w.on('GET /api/me', () => (down ? Promise.reject(new TypeError('Failed to fetch')) : undefined))
    await o.remount()
    const before = [o.saveCount(), o.settleCount() + (p === 'P3' ? 1 : 0)]
    await online()
    expect(counts(o)).toEqual([before[0], (before[1] as number) - (p === 'P3' ? 1 : 0)])
    down = false
    await press(screen.getByRole('button', { name: 'もう一度試す' }))
    expect(counts(o)).toEqual(before)
    expect(frame()).toEqual(p === 'P5' ? [X.F_UNKNOWN] : [])
  })
})

// ---- 表コ
type M = 'M2' | 'M3' | 'M4'
const MS: M[] = ['M2', 'M3', 'M4']
type Gate = { back: () => Promise<void> }
// その人の状態に入る。back で M1 に戻る（M4 は、ログアウトの失敗）。
async function person(m: M, o: World): Promise<Gate> {
  if (m === 'M3') {
    await expire(o)
    return { back: () => comeBack(o) }
  }
  if (m === 'M4') {
    const out = await pressLogout(o)
    return { back: out.fail }
  }
  let down = true
  o.s.w.on('GET /api/me', () => (down ? Promise.reject(new TypeError('Failed to fetch')) : undefined))
  await o.remount('/me')
  return { back: async () => { down = false; await press(screen.getByRole('button', { name: 'もう一度試す' })) } }
}
// 結果の出方：M4 はその場、ほかは上の枠。
const shown = (m: M, inPlace: { 文?: string; 赤?: string }, framed: string) => {
  if (m === 'M4') {
    expect(look().文).toEqual(inPlace.文 === undefined ? [] : [inPlace.文])
    expect(look().赤.filter((t) => !t.includes('ログアウト'))).toEqual(inPlace.赤 === undefined ? [] : [inPlace.赤])
    // ログアウトの失敗の文も、同じ枠に出る。
    expect(frame().filter((t) => !t.includes('ログアウト'))).toEqual([])
  } else {
    expect(frame()).toEqual([framed])
  }
}
const hidden = (m: M) => {
  expect(frame()).toEqual([])
  if (m === 'M4') {
    expect(look()).toMatchObject({ 赤: [], 押せる: false })
  }
}

describe('表コ 返事・合図 × 今の人', () => {
  it.each(MS)('E1/%s 保存が成功：持って待ち、戻ったら出す。名前も新しい', async (m) => {
    const o = await open()
    await enter('P1', o)
    const g = await person(m, o)
    await o.reply('save', json(200, { ...o.s.profileOf(1), display_name: N, version: 2 }))
    o.s.changeExt(1, { display_name: N })
    hidden(m)
    expect(kept()?.outcome?.kind).toBe('saved')
    await g.back()
    shown(m, { 文: X.SAVED }, X.F_SAVED)
    expect(sessionStorage.getItem(DRAFT)).toBeNull()
  })
  it.each(MS)('E2/%s 保存が 409（版が古い）：送り直さない。「入っていない」', async (m) => {
    const o = await open()
    await enter('P1', o)
    const g = await person(m, o)
    o.s.changeExt(1, { status_text: 'ほか' })
    await o.reply('save', json(409, { code: 'profile_stale', message: 'x', profile: o.s.profileOf(1) }))
    hidden(m)
    await g.back()
    expect(counts(o)).toEqual([1, 0])
    shown(m, { 赤: X.SAVE_SERVER }, X.F_SERVER)
    expect(o.s.profileOf(1).display_name).toBe(O)
  })
  it.each(MS.flatMap((m) => ([
    ['E4', m, badName, X.F_FAILED + X.NAME_LONG, `${X.F_FAILED}入力を確かめてください`],
    ['E6', m, many, X.F_FAILED + '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。', `${X.F_FAILED}短い時間に操作が多すぎます。少し待ってから、もう一度試してください。`],
    ['h1', m, unauth, X.F_FAILED + 'ログインが切れています。ログインし直してください。', X.F_SERVER],
  ] as [string, M, () => Response, string, string][])))('E4・E5・E6・h1 %s/%s 保存の確かな断り：戻ったら出す。打った字は残る', async (_e, m, res, here, framed) => {
    const o = await open()
    await enter('P1', o)
    const g = await person(m, o)
    await o.reply('save', res())
    hidden(m)
    await g.back()
    shown(m, { 赤: here }, framed)
    expect(o.settleCount()).toBe(0)
    expect(look().名前).toBe(N)
  })
  it.each(MS.flatMap((m) => ([['E7', m, 'lost'], ['E8', m, failed500()]] as [string, M, Reply][])))('E7・E8 %s/%s 保存が届かない・500 番台：戻ったら聞く', async (_e, m, r) => {
    const o = await open()
    await enter('P1', o)
    const g = await person(m, o)
    await o.reply('save', r)
    await pass(15_000)
    expect(o.settleCount()).toBe(0)
    await g.back()
    expect(o.settles.map((w) => w.body)).toEqual([{ base_version: 1, display_name: N }])
  })
  it.each(MS)('E9/%s 締め：入っていない', async (m) => {
    const o = await open()
    await enter('P2', o)
    const g = await person(m, o)
    await o.reply('settle', json(200, { answer: 'not_saved', profile: { ...o.s.profileOf(1), version: 2 } }))
    hidden(m)
    await g.back()
    shown(m, { 赤: X.SAVE_NETWORK }, X.F_NETWORK)
  })
  it.each(MS)('E10/%s 締め：入っている', async (m) => {
    const o = await open()
    await enter('P2', o, { applied: true })
    const g = await person(m, o)
    await o.reply('settle', json(200, { answer: 'saved', profile: o.s.profileOf(1) }))
    hidden(m)
    await g.back()
    shown(m, { 文: X.SAVED }, X.F_SAVED)
  })
  it.each(MS.flatMap((m) => [['E11', m], ['E14', m]] as [string, M][]))('E11・E14 %s/%s 締め：分からない', async (e, m) => {
    const o = await open()
    await enter('P2', o)
    const g = await person(m, o)
    await o.reply('settle', e === 'E14' ? json(400, { code: 'bad_request', message: 'x' }) : json(200, { answer: 'unknown', profile: { ...o.s.profileOf(1), version: 3, status_emoji: '🍣' } }))
    hidden(m)
    await g.back()
    shown(m, { 赤: X.UNKNOWN }, X.F_UNKNOWN)
  })
  it.each(MS.flatMap((m) => ([[m, 'lost'], [m, many()], [m, unauth()]] as [M, Reply][])))('E12・E13・h1/%s 締めで聞けなかった：戻るまで聞かない', async (m, r) => {
    const o = await open()
    await enter('P2', o)
    const g = await person(m, o)
    await o.reply('settle', r)
    const before = o.settleCount()
    await pass(15_000)
    expect(o.settleCount()).toBe(before)
    await g.back()
    expect(o.settleCount()).toBe(before + 1)
  })
  it.each(MS)('E20・E21/%s 合図・時計：聞かない', async (m) => {
    const o = await open()
    await enter('P3', o)
    const g = await person(m, o)
    const before = o.settleCount()
    await online()
    await pass(15_000)
    await online()
    expect(o.settleCount()).toBe(before)
    await g.back()
    expect(o.settleCount()).toBe(before + 1)
  })
  it.each(['M2', 'M3'] as M[])('E22/%s 起きない：S-08 が出ていない', async (m) => {
    const o = await open()
    await person(m, o)
    expect(screen.queryByRole('button', { name: '保存する' })).toBeNull()
  })
  it('E22/M4 押せない。「ログアウトの返事を待っています。」', async () => {
    const o = await open()
    await type(N)
    const g = await person('M4', o)
    expect(look()).toMatchObject({ 押せる: false, 理由: X.WAIT_LOGOUT })
    await pressSave()
    expect(o.saveCount()).toBe(0)
    await g.back()
    await pressSave()
    expect(o.saveCount()).toBe(1)
  })
})

describe('続けて起きる順番（人）', () => {
  it('残1/q5 送り直しの間に人が替わる：送り直さない。新しい人の名前は変わらない', async () => {
    const o = await open()
    await enter('P1', o)
    const [late] = o.saves
    await otherPerson(o)
    late?.done(json(409, { code: 'profile_stale', message: 'x', profile: { ...o.s.profileOf(1), version: 9 } }))
    await flush()
    expect([o.saveCount(), o.s.profileOf(2).display_name, kept(), frame()]).toEqual([1, '鈴木 次郎', null, []])
  })
  it('残7/q21 ログアウトの返事待ちに 400：「保存する」は押せない。失敗したら、欄の下に理由', async () => {
    const o = await open()
    await enter('P1', o)
    const out = await pressLogout(o)
    await o.reply('save', badName())
    await pressSave()
    expect(o.saveCount()).toBe(1)
    await out.fail()
    expect(look().赤).toContain(X.F_FAILED + X.NAME_LONG)
  })
  it('残18/q13 保存が飛んでいる間に戻っても、締めない。409 なら送り直して「保存されていました」', async () => {
    const o = await open()
    await enter('P1', o)
    await expire(o)
    await comeBack(o)
    expect(o.settleCount()).toBe(0)
    o.s.changeExt(1, { status_text: 'ほか' })
    await o.reply('save', 'real')
    await o.reply('save', 'real')
    expect([o.settleCount(), frame(), o.s.profileOf(1).display_name]).toEqual([0, [X.F_SAVED], N])
  })
  it('残21/q16 待つ間に打った別の欄は、ログイン切れのあとの成功で消えない', async () => {
    const o = await open()
    await enter('P1', o)
    await typeStatus('打った字')
    await expire(o)
    o.s.changeExt(1, { display_name: N })
    await o.reply('save', json(200, o.s.profileOf(1)))
    await comeBack(o)
    await until(() => expect(currentLocation()).toBe('/me'))
    expect(look()).toMatchObject({ 名前: N, 押せる: true })
    await pressSave()
    expect(o.saves[0]?.body).toEqual({ base_version: 2, status_text: '打った字' })
  })
  it('残22/q17 ログアウトの回数が増え、同じ人がログインしていた：409 が届いても送り直さない', async () => {
    const o = await open()
    await enter('P1', o)
    const [late] = o.saves
    simulateLogoutWhileAway(1)
    late?.done(json(409, { code: 'profile_stale', message: 'x', profile: { ...o.s.profileOf(1), version: 9 } }))
    await flush()
    await focus()
    expect([o.saveCount(), kept(), frame()]).toEqual([1, null, []])
  })
  it('残25 ログイン切れのあとの結果の知らせは、1 つだけ', async () => {
    const o = await open()
    await enter('P2', o, { applied: true })
    await expire(o)
    await o.reply('settle', 'lost')
    await comeBack(o)
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_SAVED])
  })
  it('残28/q19 まだ何も見せていない失敗は、別の画面でも上の枠に出す', async () => {
    const o = await open()
    await enter('P1', o)
    await expire(o)
    await o.reply('save', 'lost')
    // 戻った S-08 は、まだ読めていない（待つ文も出ていない）。
    o.s.w.on('GET /api/me/profile', () => new Promise<Response>(() => {}))
    await comeBack(o)
    await goTo(OUT)
    expect([currentLocation(), frame()]).toEqual([OUT, []])
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_NETWORK])
  })
  it('残32 前に一度ログアウトしたことがある人でも、覚えは残る', async () => {
    localStorage.setItem('raisechat:logged-out:1', '1')
    const o = await open()
    await enter('P3', o)
    await focus()
    expect(kept()).not.toBeNull()
    await o.leavePage()
    await o.show('/me')
    expect(o.settles).toHaveLength(1)
  })
  it('残34/q24 保存が飛んでいる間に開き直した画面では、画像のボタンも押せない', async () => {
    const o = await open({ me: { ...(await import('./test/lateSaveWorld.tsx')).withAvatar() } })
    await enter('P1', o)
    await expire(o)
    await comeBack(o)
    for (const name of ['画像を選ぶ', '画像を外す']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true')
      await press(screen.getByRole('button', { name }))
    }
    expect(screen.getByRole('button', { name: '画像を外す' })).toBeInTheDocument()
    expect(look()).toMatchObject({ ボタン: X.SAVING, 押せる: false })
    await o.reply('save', 'real')
    expect(screen.getByRole('button', { name: '画像を外す' })).not.toHaveAttribute('aria-disabled')
  })
  it.each([['鍵のしくみがない', undefined], ['頼むと断られる', { request: () => Promise.reject(new Error('だめ')) }], ['頼むと例外', { request: () => { throw new Error('だめ') } }]])('%s ブラウザーでも続ける。戻した物の「入っていない」だけ「分かりません」（G9）', async (_name, locks) => {
      const o = await open()
      installLocks(locks)
      await enter('P2', o)
      await o.reply('settle', 'real')
      expect(look().赤).toEqual([X.SAVE_NETWORK])
      await pressSave()
      await o.reply('save', 'lost')
      await o.leavePage()
      await o.show('/me')
      await o.reply('settle', 'real')
      expect(frame()).toEqual([X.F_UNKNOWN])
  })
})
