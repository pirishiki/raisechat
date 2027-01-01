import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { until } from './test/heldClock.ts'
import { currentLocation, simulateLogoutWhileAway } from './test/helpers.tsx'
import {
  DRAFT, KEEP, N, O, OUT, X, badName, comeBack, endLateSave, enter, expire, flush, frame, goButton, goTo, json, kept, leave, lockName, look, noImage, open, otherPerson, pageHide, pageShow, pass,
  pickDone, picture, press, pressLogout, pressSave, removeImageButton, reread, startLateSave, type, typeStatus, withAvatar,
  type World,
} from './test/lateSaveWorld.tsx'
import { push } from './test/profileWorld.tsx'

// 結果の分からない保存（docs/matrix-late-profile-save.md）の、作ったあとの照合で足りなかった分。
// 名前の頭は、表のマス・順番（q）・決まり（G）の番号。

beforeEach(startLateSave)
afterEach(endLateSave)

const here = (path: string | RegExp) => until(() => expect(currentLocation()).toMatch(typeof path === 'string' ? new RegExp(`^${path}$`) : path))
const focus = async () => { act(() => void window.dispatchEvent(new Event('focus'))); await flush() }
// ほかのタブが、画像を保存した。番号を返す。
const otherTabImage = (o: World, id: number) => {
  o.s.uploads.set(id, { owner: 1, ready: true })
  expect(o.s.applySave({ base_version: o.s.profileOf(1).version, avatar: { upload_id: id } }).status).toBe(200)
}
// S-08 の読み込みを止める。返す関数で、答えを決める。
const holdRead = (o: World) => {
  let release: (r: Response | undefined) => void = () => {}
  o.s.w.on('GET /api/me/profile', () => new Promise<Response | undefined>((r) => (release = r)))
  return async (r?: Response) => { release(r); await flush() }
}

describe('ほかのタブの画像を、黙って外さない（I4）', () => {
  it('残3/q11 「外す」が入って返事を失う → ほかのタブで画像を保存 → 分からない：今の画像を見せ、次の保存で外さない', async () => {
    const o = await open({ me: withAvatar() })
    await enter('P2', o, { applied: true, change: () => press(removeImageButton()) })
    otherTabImage(o, 50)
    await o.reply('settle', 'real')
    expect([picture(), look()]).toEqual(['元', expect.objectContaining({ 赤: [X.UNKNOWN], 押せる: false, 理由: X.NO_CHANGE })])
    await type(N)
    await pressSave()
    expect(o.saves[0]?.body).toEqual({ base_version: o.s.profileOf(1).version, display_name: N })
    await o.reply('save', 'real')
    expect(o.s.savedUploadId).toBe(50)
  })
  it('残6/q8 画像を保存 → 聞けない間に「外す」→ 入っていない → ほかのタブで画像を保存 → 名前を保存：画像は残る', async () => {
    const o = await open()
    await enter('P3', o, { change: async () => void (await pickDone(o)) })
    await press(removeImageButton())
    await pass(2_000)
    await o.reply('settle', 'real')
    expect([picture(), look().押せる]).toEqual(['外', false])
    otherTabImage(o, 50)
    await reread()
    expect(picture()).toBe('元')
    await type(N)
    await pressSave()
    await o.reply('save', 'real')
    expect([o.s.savedUploadId, o.s.profileOf(1).display_name]).toEqual([50, N])
  })
})

describe('続けて起きる順番の残り', () => {
  it('残5/q6 元の値へ打ち直して「戻る」を押す：窓が出る', async () => {
    const o = await open()
    await enter('P3', o)
    await type(O)
    fireEvent.click(screen.getByRole('link', { name: '戻る' }))
    await flush()
    expect(goButton()).not.toBeNull()
    expect(screen.getByText(X.LEAVE_CHECKING)).toBeInTheDocument()
    await here('/me')
  })
  it('残8/q10 読み込み直し → 「入っている」が先 → 古い値の読みが着く：新しい値を出す', async () => {
    const o = await open()
    await enter('P2', o, { applied: true })
    await o.leavePage()
    // 打った字の覚えはない（名前が N になるのは、置き場の結果からだけ）。
    expect(sessionStorage.getItem(DRAFT)).toBeNull()
    const answer = holdRead(o)
    await o.show('/me')
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_SAVED])
    await answer(json(200, { ...o.s.profileOf(1), display_name: O, version: 1 }))
    expect(look()).toMatchObject({ 名前: N, 押せる: false, 理由: X.NO_CHANGE })
  })
  it('残19/q14 S-08 を読み込み中に「入っていない」→ 読み込み直す：聞き直さず、同じ結果', async () => {
    const o = await open()
    await enter('P2', o)
    await o.leavePage()
    const answer = holdRead(o)
    await o.show('/me')
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_NETWORK])
    const before = o.settleCount()
    await o.leavePage()
    await o.show('/me')
    await answer()
    await pass(60_000)
    expect([o.settleCount(), frame()]).toEqual([before, [X.F_NETWORK]])
  })
  it('q9 「ログアウト」が失敗したあとで、保存の断りが届く：理由が出る', async () => {
    const o = await open()
    await enter('P1', o)
    const out = await pressLogout(o)
    await out.fail()
    await o.reply('save', badName())
    expect([look().赤, look().押せる]).toEqual([[X.F_FAILED + X.NAME_LONG], true])
  })
  it('q15 保存が飛んでいる間も鍵を持ち、複製は後ろで待つ。元のタブが送り直して入る', async () => {
    const o = await open()
    await enter('P1', o)
    o.locks?.holdByOtherTab(lockName())
    expect(o.locks?.count(lockName())).toBe(2)
    o.s.changeExt(1, { status_text: 'ほか' })
    await o.reply('save', 'real')
    expect(o.saves[0]?.body).toEqual({ base_version: 2, display_name: N })
    await o.reply('save', 'real')
    expect([look().文, o.s.profileOf(1).display_name, o.s.profileOf(1).status_text]).toEqual([[X.SAVED], N, 'ほか'])
  })
  it('q17 ほかのタブでログアウトし、同じ人でログイン → このタブに戻ってから 409 が届く：送り直さない', async () => {
    const o = await open()
    await enter('P1', o)
    const [late] = o.saves
    simulateLogoutWhileAway(1)
    await focus()
    late?.done(json(409, { code: 'profile_stale', message: 'x', profile: { ...o.s.profileOf(1), version: 9 } }))
    await flush()
    expect([o.saveCount(), kept(), frame(), o.s.profileOf(1).display_name]).toEqual([1, null, [], O])
  })
  it('残25 開き直した S-08 では、結果は上の枠だけ。欄の下に重ねて出さない', async () => {
    const o = await open()
    await enter('P2', o, { applied: true })
    await expire(o)
    await o.reply('settle', 'lost')
    await comeBack(o)
    await here('/me')
    await o.reply('settle', 'real')
    expect([frame(), look().文, look().赤]).toEqual([[X.F_SAVED], [], []])
  })
  it('残26 開き直した画面で、変えた欄がなければ、保存の返事を待つ間でも移れる', async () => {
    const o = await open()
    await enter('P1', o)
    await expire(o)
    // 待つ間に、ほかの画面が同じ名前にした。戻った画面は、変えた欄がない。
    o.s.changeExt(1, { display_name: N })
    await comeBack(o)
    await here('/me')
    expect(look()).toMatchObject({ 名前: N, ボタン: X.SAVING })
    // 送った画面はもうない（離れたあとの 1 件）ので、待たせずに移る。結果は上の枠に出る。
    await goTo(OUT)
    await here(OUT)
    await o.reply('save', 'lost')
    await o.reply('settle', 'lost')
    await pass(2_000)
    expect(o.settles).toHaveLength(1)
  })
  it('残26 移る頼みを待つ間に変えた欄がなくなり、「聞けない」：窓を出さず、残って文を見せる', async () => {
    const o = await open()
    await enter('P1', o)
    await goTo(OUT)
    o.s.changeExt(1, { display_name: N, status_text: '' })
    await reread()
    await o.reply('save', json(500, { code: 'internal', message: 'x' }))
    await o.reply('settle', 'lost')
    await here('/me')
    expect([goButton() !== null, look().文]).toEqual([false, [X.CHECKING]])
  })
})

describe('PR 前のレビューで見つけた形', () => {
  it.each([['締めが先', true], ['読みが先', false]] as const)('L7/E9 待つ文を見せたあと S-08 で読み込み直し、「入っていない」：%s でも、必ず答えが出る', async (_name, settleFirst) => {
    const o = await open()
    await enter('P3', o)
    await o.leavePage()
    const answer = holdRead(o)
    await o.show('/me')
    if (settleFirst) {
      await o.reply('settle', 'real')
      await answer()
    } else {
      await answer()
      await o.reply('settle', 'real')
    }
    expect([look().赤, look().文, frame(), kept()]).toEqual([[X.SHORT], [], [], null])
  })
  it('L7/E9 結果まで覚えてから、もう一度読み込み直しても、答えが出る', async () => {
    const o = await open()
    await enter('P3', o)
    await o.leavePage()
    holdRead(o)
    await o.show('/me')
    await o.reply('settle', 'real')
    expect(kept()?.outcome?.kind).toBe('notSaved')
    await o.leavePage()
    const answer = holdRead(o)
    await o.show('/me')
    await answer()
    expect([look().赤, kept()]).toEqual([[X.SHORT], null])
  })
  it('L7/E9 読めないまま S-08 を離れたら、何も出さずに消える（G7 ②）', async () => {
    const o = await open()
    await enter('P3', o)
    await o.leavePage()
    holdRead(o)
    await o.show('/me')
    await o.reply('settle', 'real')
    await goTo(OUT)
    expect([frame(), kept()]).toEqual([[], null])
  })
  it.each(['ログインし直す', '移って戻る', '読み込み直す'])('P5 もう欄に当てた結果は、画面が作り直されても（%s）、もう一度当てない：打った字は消えない', async (how) => {
    const o = await open()
    await enter('P3', o, { applied: true })
    await leave()
    await pass(2_000)
    await o.reply('settle', 'real')
    await goTo('/me')
    expect([frame(), look().名前]).toEqual([[X.F_SAVED], N])
    // ほかのタブが名前を変え、読み直した。
    o.s.changeExt(1, { display_name: 'ほかのタブ' })
    await reread()
    expect(look().名前).toBe('ほかのタブ')
    if (how === '移って戻る') {
      await goTo(OUT)
      await goTo('/me')
    } else if (how === '読み込み直す') {
      await o.leavePage()
      await o.show('/me')
    }
    await type(N)
    expect(look().押せる).toBe(true)
    if (how === 'ログインし直す') {
      await expire(o)
      await comeBack(o)
    } else {
      o.s.changeExt(1, { status_text: 'また変えた' })
      await reread()
    }
    expect(look()).toMatchObject({ 名前: N, 押せる: true })
  })
  it('E14 × D3 今の値の付かない「分からない」でも、打ち直した字は残り、読み直しでも消えない', async () => {
    const o = await open()
    await enter('P3', o, { applied: true })
    await type(O)
    await pass(2_000)
    const answer = holdRead(o)
    await o.reply('settle', json(400, { code: 'bad_request', message: 'x' }))
    // 今の値を読めるまでは、結果として出さない。
    expect(look()).toMatchObject({ 名前: O, 赤: [], 文: [X.CHECKING], 押せる: false })
    await answer()
    expect(look()).toMatchObject({ 名前: O, 赤: [X.UNKNOWN], 押せる: true })
    await pressSave()
    expect(o.saves[0]?.body).toEqual({ base_version: 2, display_name: O })
  })
  it('E14 今の値を読めない：「まだ確かめられません」のまま、間を空けて読み直す。その間に元の値へ打っても、黙って替わらない', async () => {
    const o = await open()
    await enter('P2', o, { applied: true })
    let down = true
    o.s.w.on('GET /api/me/profile', () => (down ? json(500, { code: 'internal', message: 'x' }) : undefined))
    await o.reply('settle', json(400, { code: 'bad_request', message: 'x' }))
    expect(look()).toMatchObject({ 文: [X.CHECKING], 押せる: false })
    await type(O)
    down = false
    const before = o.settleCount()
    await pass(2_000)
    await flush()
    expect([look().名前, look().赤, look().押せる, o.settleCount()]).toEqual([O, [X.UNKNOWN], true, before])
    // 空白つきで保存しても、整えた値が入り、変えた欄は残らない。
    await type(`${O} `)
    await pressSave()
    await o.reply('save', 'real')
    expect(look()).toMatchObject({ 名前: O, 文: [X.SAVED], 押せる: false })
  })
  it('E14 今の値を読んでいる間に読み込み直す：聞き直さず「分かりません」を上の枠に出す', async () => {
    const o = await open()
    await enter('P2', o)
    holdRead(o)
    await o.reply('settle', json(400, { code: 'bad_request', message: 'x' }))
    expect(kept()?.outcome?.kind).toBe('unknown')
    const before = o.settleCount()
    await o.leavePage()
    o.s.w.on('GET /api/me/profile', () => undefined)
    await o.show('/me')
    expect([frame(), look().赤, o.settleCount()]).toEqual([[X.F_UNKNOWN], [], before])
  })
  it('E2 → ログインし直す → E14 送り直しのあとの「分からない」でも、作り直した画面で打ち直した字は残る', async () => {
    const o = await open()
    await enter('P1', o)
    o.s.changeExt(1, { status_text: 'ほか' })
    await o.reply('save', 'real')
    await expire(o)
    await comeBack(o)
    await type('途中')
    await type(O)
    await o.reply('save', 'applied-lost')
    await o.reply('settle', json(400, { code: 'bad_request', message: 'x' }))
    await reread()
    expect(look()).toMatchObject({ 名前: O, 押せる: true })
  })
  it.each([true, false])('E30 しまわれている間に、ほかのページが「入っていた」まで進めた（打ち直した：%s）：新しい値を読んでから出す', async (retyped) => {
    const o = await open()
    await enter('P3', o, { applied: true })
    if (retyped) await type(O)
    await pageHide(true)
    sessionStorage.setItem(KEEP, JSON.stringify({ ...kept(), outcome: { kind: 'saved', reason: '' } }))
    const before = o.settleCount()
    await pageShow()
    expect([look().名前, look().文, look().押せる, o.settleCount()]).toEqual([retyped ? O : N, [X.SAVED], retyped, before])
    await reread()
    expect(look().名前).toBe(retyped ? O : N)
  })
  it('E14 × D2 読み直して、入っていないと分かれば、元の値は「変えていない」に戻る', async () => {
    const o = await open()
    await enter('P3', o)
    await type(O)
    await pass(2_000)
    await o.reply('settle', json(400, { code: 'bad_request', message: 'x' }))
    expect(look()).toMatchObject({ 名前: O, 押せる: false, 理由: X.NO_CHANGE })
  })
})

// しまわれている間に、同じタブのほかのページが書いた覚え。
const otherPage = (o: World, of: Record<string, unknown>) =>
  sessionStorage.setItem(KEEP, JSON.stringify({ id: 'other', version: o.s.profileOf(1).version, sent: { statusText: 'ほかのページ' }, cause: 'network', told: false, applied: false, outcome: { kind: 'saved', reason: '' }, ...of }))
describe('しまわれたページが戻る（E30）：古い値の画面に、値のない結果を当てない', () => {
  it.each(['P0', 'P3'] as const)('E30/%s ほかのページが別の欄の保存を終わらせていた：書きかけは残り、知らせは出る', async (p) => {
    const o = await open()
    await enter(p, o)
    await typeStatus('書きかけ')
    await pageHide(true)
    o.s.changeExt(1, { status_text: 'ほかのページ' })
    otherPage(o, {})
    await pageShow()
    expect(document.querySelector<HTMLInputElement>('input[placeholder="例：会議中"]')?.value).toBe('書きかけ')
    expect([frame(), look().押せる]).toEqual([[X.F_SAVED], true])
  })
  it('E30/P0 変えていない画面なら、新しい値になる', async () => {
    const o = await open()
    await pageHide(true)
    o.s.changeExt(1, { status_text: 'ほかのページ' })
    otherPage(o, {})
    await pageShow()
    expect(document.querySelector<HTMLInputElement>('input[placeholder="例：会議中"]')?.value).toBe('ほかのページ')
    expect([frame(), look().押せる]).toEqual([[X.F_SAVED], false])
  })
  it('E30/P4 答えのあと、今の値を読んでいる間にしまわれて戻る：読みは 1 本のまま。出た結果は戻らない', async () => {
    const o = await open()
    await enter('P4', o)
    await leave()
    const answers: ((r: Response | undefined) => void)[] = []
    o.s.w.on('GET /api/me/profile', () => new Promise<Response | undefined>((r) => answers.push(r)))
    await o.reply('settle', json(400, { code: 'bad_request', message: 'x' }))
    await pageHide(true)
    await pageShow()
    expect(answers).toHaveLength(1)
    answers[0]?.(undefined)
    await flush()
    await pass(60_000)
    expect([frame(), answers.length, kept()?.outcome?.kind]).toEqual([[X.F_UNKNOWN], 1, 'unknown'])
  })
  it.each(['real', 'lost'] as const)('E30/P4 ほかのページが結果を出したあとで、切れていなかった締めの返事（%s）が着く：使わない', async (r) => {
    const o = await open()
    await enter('P4', o, { applied: true })
    await leave()
    const old = o.settles.shift()
    await pageHide(true)
    sessionStorage.setItem(KEEP, JSON.stringify({ ...kept(), outcome: { kind: 'saved', reason: '' } }))
    await pageShow()
    expect(frame()).toEqual([X.F_SAVED])
    if (r === 'real') old?.done(json(200, { answer: 'unknown', profile: o.s.profileOf(1) }))
    else old?.fail()
    await flush()
    await pass(60_000)
    expect([frame(), kept()?.outcome?.kind, o.settles.length]).toEqual([[X.F_SAVED], 'saved', 0])
  })
  it.each(['real', 'lost'] as const)('E30/P4 ほかのページが断りで終わらせたあとで、切れていなかった締めの返事（%s）が着く：断りのまま', async (r) => {
    const o = await open()
    await enter('P4', o, { applied: true })
    await leave()
    const old = o.settles.shift()
    await pageHide(true)
    sessionStorage.setItem(KEEP, JSON.stringify({ ...kept(), outcome: { kind: 'refused', reason: '入力を確かめてください' } }))
    await pageShow()
    const refused = [`${X.F_FAILED}入力を確かめてください`]
    expect(old).toBeDefined()
    expect(frame()).toEqual(refused)
    if (r === 'real') old?.done(json(200, { answer: 'saved', profile: o.s.profileOf(1) }))
    else old?.fail()
    await flush()
    await pass(60_000)
    expect([frame(), kept()?.outcome?.kind, o.settles.length]).toEqual([refused, 'refused', 0])
  })
  it('E30 ほかのページが欄に当てた結果は、S-08 のないページに戻ってから開いても、もう当てない', async () => {
    const o = await open()
    await enter('P3', o, { applied: true })
    await leave()
    await pageHide(true)
    sessionStorage.setItem(KEEP, JSON.stringify({ ...kept(), applied: true, outcome: { kind: 'saved', reason: '' } }))
    o.s.changeExt(1, { display_name: 'ほか' })
    await pageShow()
    expect(frame()).toEqual([X.F_SAVED])
    // そのページで打った字の覚えが残っている。
    sessionStorage.setItem(DRAFT, JSON.stringify({ displayName: N }))
    await goTo('/me')
    expect(look()).toMatchObject({ 名前: N, 押せる: true })
  })
  // ほかのページが欄に当てたあとでも、「まだ確かめられません」を見せたら、答えも必ず見せる（黙って消さない）。
  it('E30 ほかのページが欄に当てた「入っていない」を、S-08 を開いたままのページに戻って読む：上の枠に出す', async () => {
    const o = await open()
    await pageHide(true)
    otherPage(o, { applied: true, outcome: { kind: 'notSaved', reason: '' } })
    const answer = holdRead(o)
    await pageShow()
    expect(look().文).toEqual([X.CHECKING])
    await answer()
    expect([frame(), look().文]).toEqual([[X.F_NETWORK], []])
    // S-08 を離れても、閉じるまで残る。閉じたら、覚えごと消える。
    await goTo(OUT)
    expect([frame(), kept()?.outcome?.kind]).toEqual([[X.F_NETWORK], 'notSaved'])
    await press(screen.getByRole('button', { name: /閉じる/ }))
    expect([frame(), sessionStorage.getItem(KEEP)]).toEqual([[], null])
  })
  it('E30 同じ「入っていない」を、S-08 のないページに戻って、読みに失敗している間に S-08 を開く：上の枠に出す', async () => {
    const o = await open()
    await goTo(OUT)
    await pageHide(true)
    otherPage(o, { applied: true, outcome: { kind: 'notSaved', reason: '' } })
    let down = true
    o.s.w.on('GET /api/me/profile', () => (down ? Promise.reject(new TypeError('Failed to fetch')) : undefined))
    await pageShow()
    down = false
    await goTo('/me')
    expect([frame(), look().文]).toEqual([[], [X.CHECKING]])
    await pass(60_000)
    expect([frame(), look().文]).toEqual([[X.F_NETWORK], []])
  })
})

describe('人の残り', () => {
  it('G15 覚えだけが残ったタブで、別の人がログインした：前の人の覚えを消し、聞かない', async () => {
    const o = await open()
    await enter('P3', o)
    const before = o.settleCount()
    await o.leavePage()
    o.s.w.me = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
    o.s.myId = 2
    await o.show(OUT)
    await pass(60_000)
    expect([sessionStorage.getItem(KEEP), o.settleCount(), frame()]).toEqual([null, before, []])
  })
  it('L10/m3 ログインの画面で、別の人がログインした：捨てる', async () => {
    const o = await open()
    await enter('P3', o)
    await expire(o)
    const before = o.settleCount()
    await otherPerson(o)
    await pass(60_000)
    expect([sessionStorage.getItem(KEEP), o.settleCount(), frame()]).toEqual([null, before, []])
  })
  it('E1/M4・E7/M4 ログアウトの返事待ちに届いた結果は、ログアウトできたら捨てる', async () => {
    for (const r of ['real', 'lost'] as const) {
      const o = await open()
      await enter('P1', o)
      const out = await pressLogout(o)
      await o.reply('save', r)
      await out.ok()
      await pass(60_000)
      expect([r, sessionStorage.getItem(KEEP), o.settleCount(), frame()]).toEqual([r, null, 0, []])
      if (r === 'real') {
        endLateSave()
        startLateSave()
        const { FakeWebSocket } = await import('./test/fakeWebSocket.ts')
        const { vi } = await import('vitest')
        FakeWebSocket.instances = []
        vi.stubGlobal('WebSocket', FakeWebSocket)
      }
    }
  })
  it('E5/M3 ログインが切れている間に「画像が使えない」と断られた：戻ったら上の枠', async () => {
    const o = await open()
    await enter('P1', o, { change: async () => void (await pickDone(o)) })
    await expire(o)
    await o.reply('save', noImage())
    expect(frame()).toEqual([])
    await comeBack(o)
    expect(frame()).toEqual([`${X.F_FAILED}${X.UNAVAILABLE}`])
  })
})

describe('いる所の残り', () => {
  it('L6/m3 枠のない画面から S-08 を開く：待つ文が出る', async () => {
    const o = await open()
    await enter('P3', o)
    await leave('/privacy')
    await goTo('/me')
    expect(look()).toMatchObject({ 文: [X.CHECKING], 押せる: false, 理由: X.WAIT_CHECK })
  })
  it('L7/m4 まだ読めない間にログインが切れる：戻ったら続ける', async () => {
    const o = await open()
    await enter('P3', o, { applied: true })
    await leave()
    const answer = holdRead(o)
    await goTo('/me')
    await expire(o)
    await answer()
    await comeBack(o)
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_SAVED])
  })
  it('L11/m4 「サーバーに届きません」から、ログインの画面へ：覚えは残り、戻ったら続ける', async () => {
    const o = await open()
    await enter('P3', o)
    await o.leavePage()
    let down = true
    o.s.w.on('GET /api/me', () => (down ? Promise.reject(new TypeError('Failed to fetch')) : undefined))
    await o.show('/me')
    o.s.w.me = null
    down = false
    await press(screen.getByRole('button', { name: 'もう一度試す' }))
    await here(/^\/login/)
    expect(kept()).not.toBeNull()
    const before = o.settleCount()
    await comeBack(o)
    expect(o.settleCount()).toBe(before + 1)
  })
  it('L3/m3・L4/m3・L8/m3 起きない（N18）：同じ S-08 への移動では、何も変わらない', async () => {
    const o = await open()
    await enter('P3', o)
    await goTo(OUT)
    expect(goButton()).not.toBeNull()
    await goTo('/me')
    await here('/me')
    expect(look()).toMatchObject({ 名前: N, 文: [X.CHECKING] })
    expect(kept()).not.toBeNull()
  })
  it('L5/m2・L6/m2・L7/m2・L8/m2・L10/m2 起きない（N17）：窓は出ていない。Esc でも何も起きない', async () => {
    const o = await open()
    await enter('P3', o)
    const none = async () => {
      const at = currentLocation()
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
      await flush()
      expect([goButton(), currentLocation(), kept() !== null]).toEqual([null, at, true])
    }
    await leave()
    await none()
    await goTo('/privacy')
    await none()
    const answer = holdRead(o)
    await goTo('/me')
    await none()
    await answer()
    await none()
    await expire(o)
    await none()
  })
  it('L9/m1・m2・L11/m1・m2 起きない（N20・N17）：人が分かるまで画面はない。分かったら、新しい場所の画面で続ける', async () => {
    const o = await open()
    await enter('P3', o)
    const before = o.settleCount()
    await o.leavePage()
    let release: (r: Response | undefined) => void = () => {}
    o.s.w.on('GET /api/me', () => new Promise<Response | undefined>((r) => (release = r)))
    await o.show('/me')
    await goTo(OUT)
    expect([goButton(), o.settleCount()]).toEqual([null, before])
    release(undefined)
    await flush()
    await here(OUT)
    expect(o.settleCount()).toBe(before + 1)
  })
  it('L10/m4 起きない（N21）：ログインの画面でもう一度確かめ直しても、覚えはそのまま', async () => {
    const o = await open()
    await enter('P3', o)
    await expire(o)
    const [raw, before] = [sessionStorage.getItem(KEEP), o.settleCount()]
    await focus()
    await here(/^\/login/)
    expect([sessionStorage.getItem(KEEP), o.settleCount()]).toEqual([raw, before])
  })
})

describe('部品と時間の残り', () => {
  it('w6/c3 ほかの人のプロフィールが変わっても、待つ文と打った字は変わらない', async () => {
    const o = await open()
    await enter('P3', o)
    await typeStatus('打った字')
    const before = look()
    o.s.changeExt(2, { display_name: '次郎 改' })
    push({ type: 'profile', user_id: 2 })
    await flush()
    expect(look()).toEqual(before)
  })
  it('w7/c2 結果の知らせは、そのタブだけ：ブラウザー全体の覚えに書かない', async () => {
    const o = await open()
    await enter('P3', o, { applied: true })
    await leave()
    await pass(2_000)
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_SAVED])
    expect(Object.keys(localStorage).filter((k) => k.includes('profile-save'))).toEqual([])
  })
  it('G16 途中から覚えられなくなった：古い覚えを残さない', async () => {
    const o = await open()
    await enter('P2', o)
    expect(kept()?.version).toBe(1)
    const real = Storage.prototype.setItem
    Storage.prototype.setItem = function (this: Storage, k: string, v: string) {
      if (k === KEEP) throw new DOMException('いっぱい', 'QuotaExceededError')
      real.call(this, k, v)
    }
    try {
      await o.reply('settle', 'lost')
      expect(sessionStorage.getItem(KEEP)).toBeNull()
    } finally {
      Storage.prototype.setItem = real
    }
  })
  it('Z2 締めの受け口がない（code のない 404）：「聞けない」として、間を空けて聞き続ける', async () => {
    const o = await open()
    await enter('P4', o)
    await o.reply('settle', new Response('404 page not found', { status: 404, headers: { 'Content-Type': 'text/plain' } }))
    expect([look().文, o.settles.length]).toEqual([[X.CHECKING], 0])
    await pass(4_000)
    expect(o.settles).toHaveLength(1)
  })
})
