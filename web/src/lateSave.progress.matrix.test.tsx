import { act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { until } from './test/heldClock.ts'
import { currentLocation } from './test/helpers.tsx'
import {
  DRAFT, N, O, OUT, PS, X, asksBeforeUnload, back, badName, closeFrame, endLateSave, enter, failed500, flush, frame, goTo, html, json, kept, KEEP, lockName, look, many,
  noImage, online, open, pageHide, pageShow, pass, picture, press, pressSave, reread, saveButton, startLateSave, startPick, type, withAvatar, pickDone, pickButton,
  type P, type Reply, type World,
} from './test/lateSaveWorld.tsx'

// 結果の分からない保存（docs/matrix-late-profile-save.md）の表ア：出来事 × 保存の進み。
// テストの名前の頭（E1/P1）が、表のマスの名前。1 マス 1 本。

beforeEach(startLateSave)
afterEach(endLateSave)

const others = (...real: P[]) => PS.filter((p) => !real.includes(p))
const SAVING = { 名前: N, 文: [] as string[], 赤: [] as string[], ボタン: X.SAVING, 押せる: false, 理由: '' }
const CHECKING = { 名前: N, 文: [X.CHECKING], 赤: [] as string[], ボタン: '保存する', 押せる: false, 理由: X.WAIT_CHECK }
const SAVED = { 名前: N, 文: [X.SAVED], 赤: [] as string[], ボタン: '保存する', 押せる: false, 理由: X.NO_CHANGE }
const failedWith = (text: string) => ({ 名前: N, 文: [] as string[], 赤: [text], ボタン: '保存する', 押せる: true, 理由: '' })
const LOOKS: Record<P, object> = { P0: { 文: [], 赤: [], ボタン: '保存する', 押せる: false }, P1: SAVING, P2: SAVING, P3: CHECKING, P4: CHECKING, P5: {} }
// その進みのまま、変わっていない。
const still = (p: P, o: World) => {
  if (p === 'P5') {
    expect(frame()).toEqual([X.F_UNKNOWN])
  } else {
    expect(look()).toMatchObject(LOOKS[p])
    expect(o.saves.length + o.settles.length).toBe(p === 'P1' || p === 'P2' || p === 'P4' ? 1 : 0)
  }
}

describe('保存の返事（E1〜E8）', () => {
  // 起きない（N1）：保存の頼みが飛んでいるのは P1 だけ。2 回押しても、時計・合図が来ても、増えない。
  describe.each(['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8'])('%s', (e) => {
    it.each(others('P1'))(`${e}/%s 起きない：保存は飛んでいない`, async (p) => {
      const o = await open()
      await enter(p, o)
      expect(o.saves).toHaveLength(0)
      if (p !== 'P0' && p !== 'P5') {
        await pressSave()
        await online()
      }
      expect(o.saves).toHaveLength(0)
    })
  })

  it('E1/P1 「保存しました。」。欄と元の値を返事の値に。覚えを消す', async () => {
    const o = await open()
    await enter('P1', o)
    expect(kept()).toMatchObject({ version: 1, sent: { displayName: N }, outcome: null })
    expect(await o.reply('save', 'real')).toEqual({ base_version: 1, display_name: N })
    expect(look()).toEqual(SAVED)
    expect([kept(), o.settleCount(), frame()]).toEqual([null, 0, []])
  })

  it('E2/P1 今の値を当て、覚えの版を直し、送り直す', async () => {
    const o = await open()
    await enter('P1', o)
    o.s.changeExt(1, { status_text: 'ほかのタブ' })
    await o.reply('save', 'real')
    expect(look()).toEqual(SAVING)
    expect(kept()?.version).toBe(2)
    expect(await o.reply('save', 'real')).toEqual({ base_version: 2, display_name: N })
    expect(look()).toEqual(SAVED)
    expect(o.s.profileOf(1)).toMatchObject({ display_name: N, status_text: 'ほかのタブ' })
  })

  it('E3/P1 4 回目の 409 で、送り直さず「保存できませんでした。少ししてから…」。変えた欄は残る', async () => {
    const o = await open()
    await enter('P1', o)
    for (let i = 0; i < 4; i++) {
      expect(o.saves).toHaveLength(1)
      o.s.changeExt(1, { status_text: `ほか${i}` })
      await o.reply('save', 'real')
    }
    expect([o.saveCount(), o.settleCount(), o.saves.length]).toEqual([4, 0, 0])
    expect(look()).toEqual(failedWith(X.SAVE_SERVER))
    expect([o.s.profileOf(1).display_name, kept()]).toEqual([O, null])
  })

  it('E4/P1 欄の下に理由。締めない', async () => {
    const o = await open()
    await enter('P1', o)
    await o.reply('save', badName())
    expect(look()).toEqual(failedWith(X.F_FAILED + X.NAME_LONG))
    expect([o.settleCount(), kept()]).toEqual([0, null])
  })

  it('E5/P1 見本を戻し「選んだ画像が使えなくなりました。…」。締めない', async () => {
    const o = await open({ me: withAvatar() })
    await enter('P1', o, { change: async () => void (await pickDone(o)) })
    await o.reply('save', noImage())
    expect(picture()).toBe('元')
    expect(look().赤.join()).toContain(X.UNAVAILABLE)
    expect([o.settleCount(), kept()]).toEqual([0, null])
  })

  it('E6/P1 429・ほかの 4xx は、今と同じ文。締めない', async () => {
    const o = await open()
    for (const [res, text] of [[many(), '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。'], [json(403, { code: 'forbidden', message: 'できません' }), 'できません']] as const) {
      await type(O)
      await enter('P1', o)
      await o.reply('save', res)
      expect(look()).toEqual(failedWith(X.F_FAILED + text))
    }
    expect([o.settleCount(), kept()]).toEqual([0, null])
  })

  it.each([['届かない', 'lost'], ['サーバーの物でない返事', html()]] as [string, Reply][])('E7/P1 %s：最後に送った版で締める。「保存しています…」のまま', async (_n, r) => {
    const o = await open()
    await enter('P1', o)
    await o.reply('save', r)
    expect(o.settles.map((w) => w.body)).toEqual([{ base_version: 1, display_name: N }])
    expect(look()).toEqual(SAVING)
  })

  it('E8/P1 500 番台：締める。元の失敗の種類の文になる', async () => {
    const o = await open()
    await enter('P1', o)
    await o.reply('save', failed500())
    expect(o.settles).toHaveLength(1)
    expect(look()).toEqual(SAVING)
    await o.reply('settle', 'real')
    expect(look()).toEqual(failedWith(X.SAVE_SERVER))
  })
})

describe('締めの返事（E9〜E14）', () => {
  // 起きない（N1）：締めが飛んでいるのは P2・P4 だけ。
  describe.each(['E9', 'E10', 'E11', 'E12', 'E13', 'E14'])('%s', (e) => {
    it.each(others('P2', 'P4'))(`${e}/%s 起きない：締めは飛んでいない`, async (p) => {
      const o = await open()
      await enter(p, o)
      const before = o.settleCount()
      await flush()
      expect([o.settles.length, o.settleCount()]).toEqual([0, before])
    })
  })

  describe.each(['P2', 'P4'] as P[])('%s', (p) => {
    it(`E9/${p} 入っていない：元の失敗の種類の文。変えた欄は残る。あとから着いた保存は効かない`, async () => {
      const o = await open()
      await enter(p, o)
      const body = await o.reply('settle', 'real')
      expect(look()).toEqual(failedWith(X.SAVE_NETWORK))
      expect(kept()).toBeNull()
      expect(o.s.applySave(body).status).toBe(409)
      expect(o.s.profileOf(1).display_name).toBe(O)
      // そのまま押し直せる（新しい版で送る）。
      await pressSave()
      expect(await o.reply('save', 'real')).toEqual({ base_version: 2, display_name: N })
      expect(look()).toEqual(SAVED)
    })

    it(`E10/${p} 入っている：保存の成功と同じ`, async () => {
      const o = await open()
      await enter(p, o, { applied: true })
      await o.reply('settle', 'real')
      expect(look()).toEqual(SAVED)
      expect([kept(), frame()]).toEqual([null, []])
    })

    it(`E11/${p} 分からない：「保存できたか分かりません。…」。「外す」だけ取り消す`, async () => {
      const o = await open({ me: withAvatar() })
      await enter(p, o, { change: async () => { await type(N); await press(document.querySelector('.profile-avatar-actions button:nth-of-type(2)')) } })
      expect(picture()).toBe('外')
      o.s.changeExt(1, { status_text: 'ほかのタブ' })
      await o.reply('settle', 'real')
      expect(look()).toEqual(failedWith(X.UNKNOWN))
      expect(picture()).toBe('元')
    })

    it.each([['届かない', 'lost'], ['500 番台', failed500()], ['形がおかしい', json(200, { answer: 'maybe' })], ['サーバーの物でない返事', html()]] as [string, Reply][])(
      `E12/${p} 締めが%s：「まだ確かめられません」。間を空けてまた聞く`,
      async (_n, r) => {
        const o = await open()
        await enter(p, o)
        await o.reply('settle', r)
        expect(look()).toEqual(CHECKING)
        expect([o.settles.length, kept()?.told]).toEqual([0, true])
        await pass(p === 'P2' ? 1_999 : 3_999)
        expect(o.settles).toHaveLength(0)
        await pass(1)
        expect(o.settles).toHaveLength(1)
      },
    )

    it(`E13/${p} 締めが 429：E12 と同じ`, async () => {
      const o = await open()
      await enter(p, o)
      await o.reply('settle', many())
      expect(look()).toEqual(CHECKING)
      expect(o.settles).toHaveLength(0)
      await pass(4_000)
      expect(o.settles).toHaveLength(1)
    })

    it.each([400, 403, 404])(`E14/${p} 締めが code つきの %i：「分からない」で終える`, async (status) => {
      const o = await open()
      await enter(p, o)
      await o.reply('settle', json(status, { code: 'x', message: 'x' }))
      expect(look()).toEqual(failedWith(X.UNKNOWN))
      await pass(60_000)
      expect([o.settles.length, kept()]).toEqual([0, null])
    })
  })
})

describe('読み直し・合図・時計（E17〜E21）', () => {
  it.each(PS)('E17/%s 読み直しで、送った値がもう入っている：送った欄に触らない。文も残す', async (p) => {
    const o = await open()
    await enter(p, o)
    o.s.changeExt(1, { display_name: N })
    await reread()
    still(p, o)
    if (p === 'P0') {
      expect(look()).toMatchObject({ 名前: N, 押せる: false, 理由: X.NO_CHANGE })
    }
  })

  it.each(PS)('E18/%s 読み直しで、ほかの欄が変わっていた：送っていない・変えていない欄だけ替わる', async (p) => {
    const o = await open()
    await enter(p, o)
    o.s.changeExt(1, { display_name: 'ほかの名前', status_text: 'ほかのタブ' })
    await reread()
    still(p, o)
    if (p === 'P5') {
      await goTo('/me')
      expect(frame()).toEqual([X.F_UNKNOWN])
    }
    expect(look().名前).toBe(p === 'P0' || p === 'P5' ? 'ほかの名前' : N)
    expect(document.querySelector<HTMLInputElement>('input[placeholder="例：会議中"]')?.value).toBe('ほかのタブ')
  })

  it.each(PS)('E19/%s 読み直しが失敗：そのまま', async (p) => {
    const o = await open()
    await enter(p, o)
    o.s.w.on('GET /api/me/profile', () => failed500())
    await reread()
    still(p, o)
    if (p === 'P0') {
      expect(look()).toMatchObject({ 名前: O, 赤: [] })
    }
  })

  it.each(PS)('E20/%s つながった・タブに戻った：待っている時だけ、すぐ聞く。2 本目は出さない', async (p) => {
    const o = await open()
    await enter(p, o)
    const [saves, settles] = [o.saveCount(), o.settleCount()]
    await online()
    await back()
    await online()
    expect([o.saveCount(), o.settleCount()]).toEqual([saves, settles + (p === 'P3' ? 1 : 0)])
    still(p === 'P3' ? 'P4' : p, o)
  })

  it('E21/P3 時計が来たら聞く', async () => {
    const o = await open()
    await enter('P3', o)
    await pass(2_000)
    expect(o.settles).toHaveLength(1)
    still('P4', o)
  })
  // 起きない（N6）：聞き直しの時計は P3 だけ。頼みの 20 秒の時間切れが来る前まで進めても、増えない。
  it.each(others('P3'))('E21/%s 起きない：時計は動いていない', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = [o.saveCount(), o.settleCount()]
    await pass(17_000)
    expect([o.saveCount(), o.settleCount()]).toEqual(before)
    still(p, o)
  })
})

describe('「保存する」・古い返事（E22・E23）', () => {
  it('E22/P0 変えた欄がある時だけ押せる。覚えてから送る', async () => {
    const o = await open()
    await pressSave()
    expect(o.saveCount()).toBe(0)
    await type(N)
    await pressSave()
    expect([o.saveCount(), kept()?.sent]).toEqual([1, { displayName: N }])
  })
  it.each(['P1', 'P2', 'P3', 'P4'] as P[])('E22/%s 何もしない。理由が出ている', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = [o.saveCount(), o.settleCount()]
    await type('さらに変えた')
    await pressSave()
    await pressSave()
    expect([o.saveCount(), o.settleCount()]).toEqual(before)
    expect(look()).toMatchObject({ 押せる: false, 理由: p === 'P1' || p === 'P2' ? '' : X.WAIT_CHECK })
  })
  it('E22/P5 送る。上の枠に出ていた前の結果を消す', async () => {
    const o = await open()
    await enter('P5', o)
    await goTo('/me')
    expect(frame()).toEqual([X.F_UNKNOWN])
    await type('次の名前')
    await pressSave()
    expect([o.saves.length, frame()]).toEqual([1, []])
    await o.reply('save', 'real')
    expect(look().文).toEqual([X.SAVED])
  })

  // 前の 1 件の返事を、作り直したページの各進みで届ける。
  it.each(PS)('E23/%s 前の保存の、遅れた返事は使わない', async (p) => {
    const o = await open()
    await type('前の名前')
    await pressSave()
    const old = o.saves[0]
    await o.leavePage()
    sessionStorage.clear()
    await o.show('/me')
    await enter(p, o)
    const before = { look: p === 'P5' ? null : look(), frame: frame(), kept: kept(), n: [o.saveCount(), o.settleCount()] }
    old?.done(json(200, { ...o.s.profileOf(1), display_name: '前の名前', version: 50 }))
    await flush()
    expect({ look: p === 'P5' ? null : look(), frame: frame(), kept: kept(), n: [o.saveCount(), o.settleCount()] }).toEqual(before)
  })
})

describe('ページが替わる・戻る（E28〜E30）', () => {
  it('E28/P0 読み込み直しても、何も聞かない', async () => {
    const o = await open()
    await o.leavePage()
    await o.show('/me')
    expect([o.settleCount(), frame()]).toEqual([0, []])
  })
  it.each(['P1', 'P2', 'P3', 'P4'] as P[])('E28/%s ブラウザーの確かめ。戻ったら、すぐ聞く。結果は上の枠', async (p) => {
    const o = await open()
    await enter(p, o, { applied: true })
    if (p === 'P1') {
      o.s.applySave({ base_version: 1, display_name: N })
    }
    expect(asksBeforeUnload()).toBe(true)
    const before = o.settleCount()
    await o.leavePage()
    await o.show('/me')
    expect(o.settleCount()).toBe(before + 1)
    expect(look()).toMatchObject({ 文: [X.CHECKING], 押せる: false })
    await o.reply('settle', 'real')
    expect(frame()).toEqual([X.F_SAVED])
    expect(look()).toMatchObject({ 名前: N, 文: [], 押せる: false, 理由: X.NO_CHANGE })
  })
  it('E28/P3 変えた欄がなく、覚えられていれば、ブラウザーの確かめは出ない（開き直した画面）', async () => {
    const o = await open()
    await enter('P3', o)
    await leaveAndOpen()
    expect(look()).toMatchObject({ 名前: O, 文: [X.CHECKING] })
    expect(asksBeforeUnload()).toBe(false)
  })
  it('E28/P5 覚えの結果をまた描く。聞き直さない', async () => {
    const o = await open()
    await enter('P5', o)
    const before = o.settleCount()
    await o.leavePage()
    await o.show(OUT)
    expect([frame(), o.settleCount()]).toEqual([[X.F_UNKNOWN], before])
    await o.leavePage()
    await o.show('/me')
    expect([frame(), o.settleCount()]).toEqual([[X.F_UNKNOWN], before])
  })

  it.each(PS)('E29/%s タブを閉じる：覚えも消える（新しいタブには出ない）。閉じたタブを戻したら、また続く', async (p) => {
    const o = await open()
    await enter(p, o)
    expect(asksBeforeUnload()).toBe(p !== 'P0' && p !== 'P5')
    const copy = sessionStorage.getItem(KEEP)
    const before = o.settleCount()
    await o.leavePage()
    sessionStorage.clear()
    await o.show('/me')
    expect([o.settleCount(), frame()]).toEqual([before, []])
    if (copy !== null) {
      await o.leavePage()
      sessionStorage.setItem(KEEP, copy)
      await o.show('/me')
      expect(p === 'P5' ? frame() : [o.settleCount()]).toEqual(p === 'P5' ? [X.F_UNKNOWN] : [before + 1])
    }
  })

  it.each(PS)('E30/%s しまわれて戻る：覚えが同じなら続ける', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = o.settleCount()
    await pageHide(true)
    expect(p === 'P0' ? 0 : o.locks?.count(lockName())).toBe(0)
    await pageShow()
    expect(p === 'P0' ? 1 : o.locks?.count(lockName())).toBe(1)
    expect(o.settleCount()).toBe(before + (p === 'P3' ? 1 : 0))
    still(p === 'P3' ? 'P4' : p, o)
    if (p === 'P1') {
      await o.reply('save', 'lost')
      expect(o.settles).toHaveLength(1)
    }
  })
  it('E30/P3 その間に、ほかのページが終わらせていた：捨てる', async () => {
    const o = await open()
    await enter('P3', o)
    await pageHide(true)
    sessionStorage.removeItem(KEEP)
    await pageShow()
    expect(look()).toMatchObject({ 文: [], 押せる: true })
    await pass(60_000)
    expect(o.settles).toHaveLength(0)
  })
  it('E30/P3 その間に、ほかのページが新しい保存をしていた：その物に替える', async () => {
    const o = await open()
    await enter('P3', o)
    await pageHide(true)
    sessionStorage.setItem(KEEP, JSON.stringify({ ...kept(), id: 'ほかの印', version: 9, sent: { displayName: 'ほかの保存' } }))
    await pageShow()
    expect(o.settles.map((w) => w.body)).toEqual([{ base_version: 9, display_name: 'ほかの保存' }])
  })
})

describe('知らせを閉じる・画像の確かめ・覚え・複製（E32〜E36）', () => {
  it('E32/P5 知らせも覚えも消す。2 回押しても 1 回', async () => {
    const o = await open()
    await enter('P5', o)
    await closeFrame()
    expect([frame(), kept()]).toEqual([[], null])
    await o.leavePage()
    await o.show(OUT)
    expect(frame()).toEqual([])
  })
  it('E32/P0 複製したタブの知らせを閉じる：もう出ない', async () => {
    const o = await open()
    await enter('P3', o)
    const release = await duplicate(o)
    expect(frame()).toEqual([X.F_ELSEWHERE])
    await closeFrame()
    expect(frame()).toEqual([])
    release()
  })
  // 起きない（N7）：前の結果の知らせは、保存を始めた時に消した。
  it.each(['P1', 'P2', 'P3', 'P4'] as P[])('E32/%s 起きない：知らせは出ていない', async (p) => {
    const o = await open()
    await enter('P5', o)
    await goTo('/me')
    await enter(p, o)
    expect(frame()).toEqual([])
  })

  it.each(['P3', 'P4'] as P[])('E33/%s 画像の確かめが「もうない」：見本が送った画像なら変えない', async (p) => {
    const o = await open({ me: withAvatar() })
    let id = 0
    await enter(p, o, { change: async () => { id = await pickDone(o) } })
    o.s.w.on(`GET /api/me/avatar-uploads/${id}`, () => json(404, { code: 'not_found', message: 'x' }))
    await startPick(o, 'b.png')
    await press(pickButton()) // やめる → 前の画像を確かめる
    expect([picture(), look().赤]).toEqual([id, []])
  })
  it('E33/P0 確かめ中でなければ、今と同じ：見本を戻す', async () => {
    const o = await open({ me: withAvatar() })
    const id = await pickDone(o)
    o.s.w.on(`GET /api/me/avatar-uploads/${id}`, () => json(404, { code: 'not_found', message: 'x' }))
    await startPick(o, 'b.png')
    await press(pickButton())
    expect(picture()).toBe('元')
    expect(look().赤.join()).toContain(X.UNAVAILABLE)
  })
  it.each(['P1', 'P2'] as P[])('E33/%s 保存の返事を待つ間は使わない', async (p) => {
    const o = await open({ me: withAvatar() })
    const id = await pickDone(o)
    let answer: (r: Response) => void = () => {}
    o.s.w.on(`GET /api/me/avatar-uploads/${id}`, () => new Promise<Response>((r) => (answer = r)))
    await startPick(o, 'b.png')
    await press(pickButton())
    await enter(p, o, { change: async () => {} })
    act(() => answer(json(404, { code: 'not_found', message: 'x' })))
    await flush()
    expect([picture(), look().赤]).toEqual([id, []])
  })
  it('E33/P5 今と同じ：見本を戻す', async () => {
    const o = await open({ me: withAvatar() })
    await enter('P5', o)
    await goTo('/me')
    const id = await pickDone(o)
    o.s.w.on(`GET /api/me/avatar-uploads/${id}`, () => json(404, { code: 'not_found', message: 'x' }))
    await startPick(o, 'b.png')
    await press(pickButton())
    expect(picture()).toBe('元')
  })

  it.each([
    'こわれた文', '{}', '[]', 'null', '{"id":"","version":1}',
    '{"id":"a","version":0,"told":false,"cause":"network","sent":{"displayName":"x"},"outcome":null}',
    '{"id":"a","version":1,"told":false,"cause":"network","sent":{"displayName":1},"outcome":null}',
    '{"id":"a","version":1,"told":false,"cause":"network","sent":{"avatar":{"uploadId":"7"}},"outcome":null}',
    '{"id":"a","version":1,"told":false,"cause":"network","sent":{},"outcome":{"kind":"x","reason":""}}',
  ])('E35/P0 壊れた覚え（%s）は消し、何も出さない', async (raw) => {
    sessionStorage.setItem(KEEP, raw)
    const o = await open()
    expect([sessionStorage.getItem(KEEP), o.settleCount(), frame(), look().文]).toEqual([null, 0, [], []])
  })
  it.each(['P1', 'P2', 'P3', 'P4', 'P5'] as P[])('E35/%s 覚えを書けない：ページの中だけに持ち、離れる前に確かめる', async (p) => {
    const real = Storage.prototype.setItem
    const o = await open()
    Storage.prototype.setItem = function (this: Storage, k: string, v: string) {
      if (k === KEEP) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
      real.call(this, k, v)
    }
    try {
      await enter(p, o)
      expect(kept()).toBeNull()
      still(p, o)
      expect(asksBeforeUnload()).toBe(true)
      if (p === 'P3') {
        // 欄を持つ画面がなくても出す。しまわれて戻っても、覚えがないだけでは捨てない。
        await leaveAndOpen(OUT)
        expect(asksBeforeUnload()).toBe(true)
        await pageHide(true)
        await pageShow()
        expect(o.settles).toHaveLength(1)
      }
    } finally {
      Storage.prototype.setItem = real
    }
  })

  it('E36/P0 何も起きない', async () => {
    const o = await open()
    await duplicate(o)
    expect([frame(), o.settleCount()]).toEqual([[], 0])
  })
  it.each(['P1', 'P2', 'P3', 'P4', 'P5'] as P[])('E36/%s 複製したタブは聞かず、覚えを捨て、「もう 1 つのタブに出ます」', async (p) => {
    const o = await open()
    await enter(p, o)
    const before = o.settleCount()
    const release = await duplicate(o)
    expect([o.settleCount(), kept(), frame()]).toEqual([before, null, [X.F_ELSEWHERE]])
    release()
    await pass(60_000)
    expect([o.settleCount(), frame()]).toEqual([before, [X.F_ELSEWHERE]])
    // 読み込み直すと消える。
    await o.leavePage()
    await o.show('/me')
    expect(frame()).toEqual([])
  })
})

// 確かめ中に移り、別の画面（や S-08）を開く。
async function leaveAndOpen(to = '/me') {
  await goTo(OUT)
  await press([...document.querySelectorAll('button')].find((b) => b.textContent === '移る') ?? null)
  await until(() => expect(currentLocation()).toBe(OUT))
  await goTo(to)
}
// タブを複製した：タブの覚えの写しを持ち、鍵は元のタブが持っている。
async function duplicate(o: World): Promise<() => void> {
  const copy = Object.fromEntries(Object.keys(sessionStorage).map((k) => [k, sessionStorage.getItem(k) as string]))
  const name = kept() === null ? null : lockName()
  await o.leavePage()
  for (const [k, v] of Object.entries(copy)) {
    if (k !== DRAFT) {
      sessionStorage.setItem(k, v)
    }
  }
  const release = name === null || o.locks === null ? () => {} : o.locks.holdByOtherTab(name)
  await flush()
  await o.show('/me')
  if (name !== null) {
    // 鍵を待つ間は、聞かず・描かず、「保存する」も押せない。
    expect(frame()).toEqual([])
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
    await pass(1_999)
    expect(frame()).toEqual([])
    await pass(1)
    await flush()
  }
  return release
}
