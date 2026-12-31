import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentLocation } from './test/helpers.tsx'
import type { FakeXHR } from './test/attachWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { until } from './test/heldClock.ts'
import {
  DRAFT, N, O, OUT, X, asksBeforeUnload, comeBack, endLateSave, expire, flush, frame, goButton, goTo, kept, look, nameBox, open, otherPerson, pageHide, pageShow, pass,
  pickButton, pickDone, picture, plain, press, pressLogout, pressSave, removeImageButton, reread, startLateSave, startPick, type, typeStatus, withAvatar,
  type World,
} from './test/lateSaveWorld.tsx'
import { statusBox } from './test/profileWorld.tsx'

// 結果の分からない保存（docs/matrix-late-profile-save.md）の、表イ（下書き × 結果）と 表ク（下書き × 離れ方）。
// テストの名前の頭（D3/E9・D3/v1）が、表のマスの名前。1 マス 1 本。期待は、場面の一覧（表イ・表ク・G1〜G18）から取る。

beforeEach(startLateSave)
afterEach(endLateSave)

type Row = 'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D6' | 'D7' | 'D8' | 'D9' | 'D10' | 'D11'
const M = 'べつの名前'
const OTHER = 'ほかの名前'
const MEMO = 'メモ'
const OTHER_STATUS = 'ほかのタブ'
const JIRO = '鈴木 次郎'

// ---- 画面の様子をまとめて見る ----
const draft = (): unknown => {
  const raw = sessionStorage.getItem(DRAFT)
  return raw === null ? null : (JSON.parse(raw) as unknown)
}
const view = () => ({ ...look(), ステータス: statusBox().value, 見本: picture(), 覚え: draft() })
type View = ReturnType<typeof view>
// 期待の形。指定しない物は「文なし・ステータス空・見本なし・覚えなし・押せる」。
const V = (名前: string, over: Partial<View> = {}): View => ({
  名前, ステータス: '', 見本: '外', 覚え: null, 文: [], 赤: [], ボタン: '保存する', 押せる: true, 理由: '', ...over,
})
const NONE = { 押せる: false, 理由: X.NO_CHANGE }
const WAITING = { 押せる: false, 理由: X.WAIT_CHECK }
const UPLOAD = { 押せる: false, 理由: X.WAIT_SAVE }
// 頼んだ「消して」の番号（ログアウトのあとは偽サーバーが 401 で返すので、呼び出しの記録から数える）。重なりは 1 つにする。
const deleteAsked = (o: World) =>
  [...new Set(o.s.w.calls.flatMap((c) => {
    const found = /avatar-uploads\/(\d+)\/delete$/.exec(c.path)
    return found === null ? [] : [Number(found[1])]
  }))]

// 1 本のテストの中で、世界を作り直して、別の枝を確かめる。
const again = () => {
  endLateSave()
  startLateSave()
  // endLateSave が偽物を全部外すので、偽物の線は入れ直す。
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
}

// ---- 下書きの形（D1〜D10）を作る ----
type Ctx = { o: World; a: number; b: number; x: FakeXHR | null }
type Opt = { applied?: boolean; original?: boolean }

async function begin(row: Row, { original = true }: Opt = {}): Promise<Ctx> {
  const hasOriginal = ['D5', 'D7', 'D8', 'D9', 'D10'].includes(row) || (row === 'D6' && original)
  const o = await open({ me: hasOriginal ? withAvatar() : plain() })
  return { o, a: 0, b: 0, x: null }
}
// 保存する前にすること：送る物を作る。
async function beforeSave(row: Row, c: Ctx): Promise<void> {
  if (['D1', 'D2', 'D3', 'D4'].includes(row)) {
    await type(N)
  } else if (row === 'D5') {
    await press(removeImageButton())
  } else {
    c.a = await pickDone(c.o)
  }
}
// 送ったあとの下書きの変え方。D7〜D9 を保存中（P1）にする時は、保存の前に開いていたファイルの窓から選んだ形。
async function change(row: Row, c: Ctx): Promise<void> {
  if (row === 'D2') {
    await type(M)
  } else if (row === 'D3') {
    await type(O)
  } else if (row === 'D4') {
    await typeStatus(MEMO)
  } else if (row === 'D6') {
    await press(removeImageButton())
  } else if (row === 'D7') {
    c.b = await pickDone(c.o, 'b.png')
  } else if (row === 'D8') {
    c.x = await startPick(c.o, 'b.png')
  } else if (row === 'D9') {
    c.x = await startPick(c.o, 'b.png')
    c.o.s.failUpload(c.x, 500, 'internal', 'x')
    await flush()
  } else if (row === 'D10') {
    await cancelledPick(c)
  }
}
async function cancelledPick(c: Ctx): Promise<void> {
  c.x = await startPick(c.o, 'b.png')
  await press(pickButton()) // アップロードをやめる
}

// 保存が飛んでいる（P1）。D10 は、保存中は「やめる」が押せないので、保存の前にやめておく。
async function atP1(row: Row, opt: Opt = {}): Promise<Ctx> {
  const c = await begin(row, opt)
  await beforeSave(row, c)
  if (row === 'D10') {
    await cancelledPick(c)
  }
  await pressSave()
  if (row !== 'D10') {
    await change(row, c)
  }
  return c
}
// 返事も締めも届かず、待っている（P3）。ここで下書きを変える。applied：保存は入っていた。
async function atP3(row: Row, { applied = false, original = true }: Opt = {}): Promise<Ctx> {
  const c = await begin(row, { original })
  await beforeSave(row, c)
  await pressSave()
  await c.o.reply('save', applied ? 'applied-lost' : 'lost')
  await c.o.reply('settle', 'lost')
  await change(row, c)
  return c
}
// 聞き直して、答えを受ける。unknown は、ほかのタブで絵文字が変わっていた形。
async function answer(o: World, kind: 'saved' | 'notSaved' | 'unknown', otherName = false): Promise<void> {
  if (kind === 'unknown') {
    o.s.changeExt(1, otherName ? { display_name: OTHER } : { status_emoji: '🎉' })
  }
  await pass(2_000)
  await flush()
  expect(o.settles).toHaveLength(1)
  await o.reply('settle', 'real')
}

// ---- D11：覚えから戻した欄がある ----
async function backToMe(o: World): Promise<void> {
  await comeBack(o)
  if (currentLocation() !== '/me') {
    await goTo('/me')
  }
  await flush()
  expect(nameBox()).toBeInTheDocument()
  // ログインし直すと線が作り直される。つながった形にしないと、知らせ（読み直し）が届かない。
  if (lastSocket().readyState === FakeWebSocket.CONNECTING) {
    act(() => lastSocket().serverHello())
    await flush()
  }
}
// 表イの順番：保存を送る → ログイン切れ → 同じ人が戻って開き直す。differs は、送ったあとで打ち直していた。
async function d11(differs = false): Promise<World> {
  const o = await open()
  await type(N)
  await pressSave()
  if (differs) {
    await type(M)
  }
  await expire(o)
  await backToMe(o)
  expect(nameBox().value).toBe(differs ? M : N)
  return o
}
// 表クの順番：打つ → ログイン切れ → 戻る（欄が戻る） → 「保存する」。
async function d11Restored(): Promise<World> {
  const o = await open()
  await type(N)
  await expire(o)
  await backToMe(o)
  expect(nameBox().value).toBe(N)
  await pressSave()
  expect(o.saves).toHaveLength(1)
  return o
}
// D11 の結果を届ける（送った画面は消えているので、結果は上の枠）。
async function d11Answer(kind: 'saved' | 'notSaved' | 'unknown', differs = false): Promise<World> {
  const o = await d11(differs)
  await o.reply('save', kind === 'saved' ? 'applied-lost' : 'lost')
  if (kind === 'unknown') {
    o.s.changeExt(1, { status_emoji: '🎉' })
  }
  await o.reply('settle', 'real')
  return o
}

// ==== 表イ：下書き × 結果 ====
const ROWS: Row[] = ['D1', 'D2', 'D3', 'D4', 'D5', 'D7', 'D8', 'D9', 'D10']

describe('表イ E1 保存が成功', () => {
  const expected: Partial<Record<Row, (c: Ctx) => View>> = {
    D1: () => V(N, { 文: [X.SAVED], ...NONE }),
    D2: () => V(M, { 文: [X.SAVED], 覚え: { displayName: M } }),
    D3: () => V(O, { 文: [X.SAVED], 覚え: { displayName: O } }),
    D4: () => V(N, { 文: [X.SAVED], ステータス: MEMO, 覚え: { statusText: MEMO } }),
    D5: () => V(O, { 文: [X.SAVED], ...NONE }),
    D7: (c) => V(O, { 見本: c.b, 文: [X.PICKED, X.SAVED] }),
    D8: () => V(O, { 見本: '元', 文: [X.UPLOADING, X.SAVED], ...UPLOAD }),
    D9: () => V(O, { 見本: '元', 文: [X.SAVED], 赤: [X.UP_SERVER], ...NONE }),
    D10: () => V(O, { 見本: '元', 文: [X.SAVED], ...NONE }),
  }
  it.each(ROWS)('%s/E1 保存が成功', async (row) => {
    const c = await atP1(row)
    await c.o.reply('save', 'real')
    expect(view()).toEqual(expected[row]!(c))
    expect([kept(), frame(), c.o.saveCount(), c.o.settleCount()]).toEqual([null, [], 1, 0])
    if (row === 'D8') {
      // 送りは続いていて、できたら見本になる。
      expect(c.x?.aborted).toBe(false)
      const b = c.o.s.finishUpload(c.x as FakeXHR)
      await flush()
      expect(picture()).toBe(b)
    }
    if (row === 'D7') {
      expect(c.o.s.uploadDeletes).toEqual([])
    }
  })

  it('D6/E1 起きない：保存の返事を待つ間は「画像を外す」が押せない', async () => {
    const c = await begin('D6')
    await beforeSave('D6', c)
    await pressSave()
    for (const lose of [false, true]) {
      if (lose) {
        await c.o.reply('save', 'applied-lost') // はじめの締め（P2）でも同じ
      }
      expect(removeImageButton()).toHaveAttribute('aria-disabled', 'true')
      await press(removeImageButton())
      expect([picture(), c.o.s.uploadDeletes]).toEqual([c.a, []])
    }
    await c.o.reply('settle', 'real')
    expect(view()).toEqual(V(O, { 見本: '元', 文: [X.SAVED], ...NONE }))
  })

  it('D11/E1 上の枠。同じなら変えた欄でなくなる。ちがえば残る', async () => {
    for (const differs of [false, true]) {
      if (differs) {
        again()
      }
      const o = await d11(differs)
      await o.reply('save', 'real')
      expect(frame()).toEqual([X.F_SAVED])
      expect(view()).toEqual(differs ? V(M, { 覚え: { displayName: M } }) : V(N, NONE))
      expect(kept()).not.toBeNull() // 上の枠に出している間は持つ（G8）
    }
  })
})

// 確かめ中（P3）の様子。
const checkingView: Record<string, (c: Ctx) => View> = {
  D1: () => V(N, { 文: [X.CHECKING], 覚え: { displayName: N }, ...WAITING }),
  D2: () => V(M, { 文: [X.CHECKING], 覚え: { displayName: M }, ...WAITING }),
  D3: () => V(O, { 文: [X.CHECKING], 覚え: { displayName: O }, ...WAITING }),
  D4: () => V(N, { ステータス: MEMO, 文: [X.CHECKING], 覚え: { displayName: N, statusText: MEMO }, ...WAITING }),
  D5: () => V(O, { 文: [X.CHECKING], ...WAITING }),
  D6: () => V(O, { 文: [X.CHECKING], ...WAITING }),
  D7: (c) => V(O, { 見本: c.b, 文: [X.PICKED, X.CHECKING], ...WAITING }),
  D8: (c) => V(O, { 見本: c.a, 文: [X.UPLOADING, X.CHECKING], ...WAITING }),
  D9: (c) => V(O, { 見本: c.a, 文: [X.CHECKING], 赤: [X.UP_SERVER], ...WAITING }),
  D10: (c) => V(O, { 見本: c.a, 文: [X.CHECKING], ...WAITING }),
}
const ALL: Row[] = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'D10']

describe('表イ E7 保存が届かない（確かめ中）', () => {
  it.each(ALL)('%s/E7 確かめ中も下書きは残る', async (row) => {
    let c: Ctx
    if (['D1', 'D2', 'D3', 'D4', 'D5'].includes(row)) {
      // 保存中に打ち直す → 届かない（はじめの締め）→ 締めも届かない。
      c = await atP1(row)
      await c.o.reply('save', 'lost')
      expect(c.o.settles).toHaveLength(1)
      expect(look()).toMatchObject({ 名前: checkingView[row]!(c).名前, ボタン: X.SAVING, 押せる: false, 赤: [] })
      await c.o.reply('settle', 'lost')
    } else {
      // 画像のボタンは、保存中・はじめの締めの間は押せないので、待つ間に変える。
      c = await atP3(row)
    }
    expect(view()).toEqual(checkingView[row]!(c))
    expect(kept()).toMatchObject({ version: 1, outcome: null })
    expect(asksBeforeUnload()).toBe(true)
    if (row === 'D6' || row === 'D7') {
      expect(c.o.s.uploadDeletes).toEqual([c.a]) // K29
    }
    if (row === 'D8' || row === 'D9' || row === 'D10') {
      expect(c.o.s.uploadDeletes).toEqual([])
    }
    if (row === 'D8') {
      expect(c.x?.aborted).toBe(false)
    }
  })

  it('D11/E7 残る。変えた欄に数える', async () => {
    const o = await d11()
    await o.reply('save', 'lost')
    await o.reply('settle', 'lost')
    expect(view()).toEqual(V(N, { 文: [X.CHECKING], 覚え: { displayName: N }, ...WAITING }))
  })
})

describe('表イ E9 入っていない', () => {
  const long = [X.SAVE_NETWORK]
  const expected: Partial<Record<Row, (c: Ctx) => View>> = {
    D1: () => V(N, { 赤: long, 覚え: { displayName: N } }),
    D2: () => V(M, { 赤: long, 覚え: { displayName: M } }),
    D4: () => V(N, { 赤: long, ステータス: MEMO, 覚え: { displayName: N, statusText: MEMO } }),
    D5: () => V(O, { 赤: long }),
    D7: (c) => V(O, { 見本: c.b, 赤: long, 文: [X.PICKED] }),
    D8: (c) => V(O, { 見本: c.a, 赤: long, 文: [X.UPLOADING], ...UPLOAD }),
    D9: (c) => V(O, { 見本: c.a, 赤: [X.UP_SERVER, X.SAVE_NETWORK] }),
    D10: (c) => V(O, { 見本: c.a, 赤: long }),
  }
  it.each(['D1', 'D2', 'D4', 'D5', 'D7', 'D8', 'D9', 'D10'] as Row[])('%s/E9 入っていない：残る。長い文', async (row) => {
    const c = await atP3(row)
    await answer(c.o, 'notSaved')
    expect(view()).toEqual(expected[row]!(c))
    expect([kept(), frame()]).toEqual([null, []])
    if (row === 'D7') {
      expect(c.o.s.uploadDeletes).toEqual([c.a])
    }
    if (row === 'D8' || row === 'D9' || row === 'D10') {
      expect(c.o.s.uploadDeletes).toEqual([])
    }
  })

  it('D3/E9 今の値と同じなら変えた欄なし・短い文。ほかで変わっていてちがえば、残って長い文', async () => {
    const c = await atP3('D3')
    await answer(c.o, 'notSaved')
    expect(view()).toEqual(V(O, { 赤: [X.SHORT_NETWORK], ...NONE }))

    // ほかで変わっていた形：版が古いと断られ（409）、送り直した物が届かず、締めは「入っていない」。
    again()
    const o = await open()
    await type(N)
    await pressSave()
    await type(O)
    o.s.changeExt(1, { display_name: OTHER })
    await o.reply('save', 'real')
    await o.reply('save', 'lost')
    await o.reply('settle', 'real')
    expect(view()).toEqual(V(O, { 赤: [X.SAVE_NETWORK], 覚え: { displayName: O } }))
  })

  it('D6/E9 今の画像があれば「外す」が残る。なければ「変えていない」に', async () => {
    const c = await atP3('D6')
    await answer(c.o, 'notSaved')
    expect(view()).toEqual(V(O, { 赤: [X.SAVE_NETWORK] }))
    expect(c.o.s.uploadDeletes).toEqual([c.a])

    again()
    const none = await atP3('D6', { original: false })
    await answer(none.o, 'notSaved')
    expect(view()).toEqual(V(O, { 赤: [X.SHORT_NETWORK], ...NONE }))
    expect(none.o.s.uploadDeletes).toEqual([none.a])
  })

  it('D11/E9 残る。変えた欄（見せる前は上の枠、見せたあとは欄の下の文を替える）', async () => {
    await d11Answer('notSaved')
    expect(frame()).toEqual([X.F_NETWORK])
    expect(view()).toEqual(V(N, { 覚え: { displayName: N } }))

    again()
    const shown = await d11()
    await shown.reply('save', 'lost')
    await shown.reply('settle', 'lost')
    await answer(shown, 'notSaved')
    expect(frame()).toEqual([])
    expect(view()).toEqual(V(N, { 赤: [X.SHORT], 覚え: { displayName: N } }))
  })
})

describe('表イ E10 入っている', () => {
  const expected: Partial<Record<Row, (c: Ctx) => View>> = {
    D1: () => V(N, { 文: [X.SAVED], ...NONE }),
    D2: () => V(M, { 文: [X.SAVED], 覚え: { displayName: M } }),
    D3: () => V(O, { 文: [X.SAVED], 覚え: { displayName: O } }),
    D4: () => V(N, { 文: [X.SAVED], ステータス: MEMO, 覚え: { statusText: MEMO } }),
    D5: () => V(O, { 文: [X.SAVED], ...NONE }),
    D6: () => V(O, { 文: [X.SAVED] }),
    D7: (c) => V(O, { 見本: c.b, 文: [X.PICKED, X.SAVED] }),
    D8: () => V(O, { 見本: '元', 文: [X.UPLOADING, X.SAVED], ...UPLOAD }),
    D9: () => V(O, { 見本: '元', 文: [X.SAVED], 赤: [X.UP_SERVER], ...NONE }),
    D10: () => V(O, { 見本: '元', 文: [X.SAVED], ...NONE }),
  }
  it.each(ALL)('%s/E10 入っている', async (row) => {
    const c = await atP3(row, { applied: true })
    await answer(c.o, 'saved')
    expect(view()).toEqual(expected[row]!(c))
    expect([kept(), frame()]).toEqual([null, []])
    if (row === 'D6' || row === 'D7') {
      expect(c.o.s.uploadDeletes).toEqual([c.a])
    }
    if (row === 'D8' || row === 'D9' || row === 'D10') {
      expect(c.o.s.uploadDeletes).toEqual([])
    }
    if (row === 'D6') {
      // 元の画像がなくても、アバターになった A を外す下書きになる。
      again()
      const none = await atP3('D6', { applied: true, original: false })
      await answer(none.o, 'saved')
      expect(view()).toEqual(V(O, { 文: [X.SAVED] }))
    }
  })

  it('D11/E10 上の枠。同じなら変えた欄でなくなる。ちがえば残る', async () => {
    for (const differs of [false, true]) {
      if (differs) {
        again()
      }
      await d11Answer('saved', differs)
      expect(frame()).toEqual([X.F_SAVED])
      expect(view()).toEqual(differs ? V(M, { 覚え: { displayName: M } }) : V(N, NONE))
    }
  })
})

describe('表イ E11 分からない', () => {
  const red = [X.UNKNOWN]
  const expected: Partial<Record<Row, (c: Ctx) => View>> = {
    D1: () => V(N, { 赤: red, 覚え: { displayName: N } }),
    D2: () => V(M, { 赤: red, 覚え: { displayName: M } }),
    D4: () => V(N, { 赤: red, ステータス: MEMO, 覚え: { displayName: N, statusText: MEMO } }),
    D5: () => V(O, { 見本: '元', 赤: red, ...NONE }),
    D7: (c) => V(O, { 見本: c.b, 赤: red, 文: [X.PICKED] }),
    D8: (c) => V(O, { 見本: c.a, 赤: red, 文: [X.UPLOADING], ...UPLOAD }),
    D9: (c) => V(O, { 見本: c.a, 赤: [X.UP_SERVER, X.UNKNOWN] }),
    D10: (c) => V(O, { 見本: c.a, 赤: red }),
  }
  it.each(['D1', 'D2', 'D4', 'D5', 'D7', 'D8', 'D9', 'D10'] as Row[])('%s/E11 分からない', async (row) => {
    const c = await atP3(row)
    await answer(c.o, 'unknown')
    expect(view()).toEqual(expected[row]!(c))
    expect([kept(), frame()]).toEqual([null, []])
    if (row === 'D7') {
      expect(c.o.s.uploadDeletes).toEqual([c.a])
    }
    if (row === 'D8' || row === 'D9' || row === 'D10') {
      expect(c.o.s.uploadDeletes).toEqual([])
    }
  })

  it('D3/E11 今の値と同じなら変えた欄なし。ちがえば変えた欄として残る', async () => {
    const c = await atP3('D3')
    await answer(c.o, 'unknown')
    expect(view()).toEqual(V(O, { 赤: [X.UNKNOWN], ...NONE }))

    again()
    const other = await atP3('D3')
    await answer(other.o, 'unknown', true)
    expect(view()).toEqual(V(O, { 赤: [X.UNKNOWN], 覚え: { displayName: O } }))
  })

  it('D6/E11 「外す」を取り消して、今の画像を見せる', async () => {
    const c = await atP3('D6')
    await answer(c.o, 'unknown')
    expect(view()).toEqual(V(O, { 見本: '元', 赤: [X.UNKNOWN], ...NONE }))
    expect(c.o.s.uploadDeletes).toEqual([c.a])

    again()
    const none = await atP3('D6', { original: false })
    await answer(none.o, 'unknown')
    expect(view()).toEqual(V(O, { 赤: [X.UNKNOWN], ...NONE }))
  })

  it('D11/E11 上の枠。残る', async () => {
    await d11Answer('unknown')
    expect(frame()).toEqual([X.F_UNKNOWN])
    expect(view()).toEqual(V(N, { 覚え: { displayName: N } }))
  })
})

// 読み直しが終わったことを確かめる。
async function rereadDone(o: World): Promise<void> {
  const before = o.s.meReads
  await reread()
  expect(o.s.meReads).toBeGreaterThan(before)
}

describe('表イ E17 読み直し：入っている', () => {
  const expected: Partial<Record<Row, (c: Ctx) => View>> = {
    // 送った値が今の値になったので、打ち直していない欄は「変えた欄」でなくなる（覚えも消える）。欄の字はそのまま。
    D1: () => V(N, { 文: [X.CHECKING], ...WAITING }),
    D2: checkingView.D2!,
    D3: checkingView.D3!,
    D4: () => V(N, { ステータス: MEMO, 文: [X.CHECKING], 覚え: { statusText: MEMO }, ...WAITING }),
    D5: checkingView.D5!,
    D6: checkingView.D6!,
    D7: checkingView.D7!,
    D8: checkingView.D8!,
    D9: checkingView.D9!,
    D10: checkingView.D10!,
  }
  it.each(ALL)('%s/E17 読み直しで入っていても、送った欄の下書きに触らない', async (row) => {
    const c = await atP3(row, { applied: true })
    await rereadDone(c.o)
    expect(view()).toEqual(expected[row]!(c))
    expect([kept()?.outcome, frame(), c.o.settles.length]).toEqual([null, [], 0])
    if (row === 'D6') {
      expect(asksBeforeUnload()).toBe(true) // 「外す」は変えた欄のまま
      expect(c.o.s.uploadDeletes).toEqual([c.a])
    }
    if (row === 'D7') {
      expect(c.o.s.uploadDeletes).toEqual([c.a])
    }
    if (row === 'D8' || row === 'D9' || row === 'D10') {
      expect(c.o.s.uploadDeletes).toEqual([])
    }
  })

  it('D11/E17 確かめ中は送った欄に触らない。確かめ中でなければ、今と同じ', async () => {
    const o = await d11(true)
    await o.reply('save', 'applied-lost')
    await o.reply('settle', 'lost')
    await rereadDone(o)
    expect(view()).toEqual(V(M, { 文: [X.CHECKING], 覚え: { displayName: M }, ...WAITING }))

    // 確かめ中でない（保存を送っていない）時：戻した欄は残り、ほかの欄は新しい値。
    again()
    const idle = await open()
    await type(N)
    await expire(idle)
    await backToMe(idle)
    idle.s.changeExt(1, { display_name: OTHER, status_text: OTHER_STATUS })
    await rereadDone(idle)
    expect(view()).toEqual(V(N, { ステータス: OTHER_STATUS, 覚え: { displayName: N } }))
  })
})

describe('表イ E18 読み直し：ほかで変わった', () => {
  const s = { ステータス: OTHER_STATUS, 文: [X.CHECKING], ...WAITING }
  const expected: Partial<Record<Row, (c: Ctx) => View>> = {
    D1: () => V(N, { ...s, 覚え: { displayName: N } }),
    D2: () => V(M, { ...s, 覚え: { displayName: M } }),
    D3: () => V(O, { ...s, 覚え: { displayName: O } }),
    D4: () => V(N, { ...s, ステータス: MEMO, 覚え: { displayName: N, statusText: MEMO } }),
    // 送っていない欄（名前）は新しい値。
    D5: () => V(OTHER, s),
    D6: () => V(OTHER, s),
    D7: (c) => V(OTHER, { ...s, 見本: c.b, 文: [X.PICKED, X.CHECKING] }),
    D8: (c) => V(OTHER, { ...s, 見本: c.a, 文: [X.UPLOADING, X.CHECKING] }),
    D9: (c) => V(OTHER, { ...s, 見本: c.a, 赤: [X.UP_SERVER] }),
    D10: (c) => V(OTHER, { ...s, 見本: c.a }),
  }
  it.each(ALL)('%s/E18 読み直しでほかの変更を取りこみ、下書きは残す', async (row) => {
    const c = await atP3(row)
    const other = row === 'D5' || row === 'D6' ? { avatar_url: '/api/users/1/avatar?v=9' } : {}
    c.o.s.changeExt(1, { display_name: OTHER, status_text: OTHER_STATUS, ...other })
    await rereadDone(c.o)
    expect(view()).toEqual(expected[row]!(c))
    expect([kept()?.outcome, frame(), c.o.settles.length]).toEqual([null, [], 0])
    if (row === 'D6' || row === 'D7') {
      expect(c.o.s.uploadDeletes).toEqual([c.a])
    }
    if (row === 'D8' || row === 'D9' || row === 'D10') {
      expect(c.o.s.uploadDeletes).toEqual([])
    }
  })

  it('D11/E18 残る', async () => {
    const o = await d11()
    await o.reply('save', 'lost')
    await o.reply('settle', 'lost')
    o.s.changeExt(1, { display_name: OTHER, status_text: OTHER_STATUS })
    await rereadDone(o)
    expect(view()).toEqual(V(N, { ステータス: OTHER_STATUS, 文: [X.CHECKING], 覚え: { displayName: N }, ...WAITING }))
  })
})

// ---- 表イの最後の列：結果のあと「保存する」 ----
// 押す。body が null なら、押しても何も送らない。
async function nextPress(o: World, body: Record<string, unknown> | null): Promise<void> {
  const before = o.saveCount()
  await pressSave()
  if (body === null) {
    expect([o.saveCount(), o.saves.length]).toEqual([before, 0])
    return
  }
  expect(o.saveCount()).toBe(before + 1)
  expect(await o.reply('save', 'real')).toEqual(body)
}
type Kind = 'saved' | 'notSaved' | 'unknown'
async function afterResult(row: Row, kind: Kind, opt: { original?: boolean; otherName?: boolean } = {}): Promise<Ctx> {
  again()
  const c = await atP3(row, { applied: kind === 'saved', original: opt.original })
  await answer(c.o, kind, opt.otherName)
  return c
}
const me = (c: Ctx) => c.o.s.profileOf(1)

describe('表イ 次（結果のあと「保存する」）', () => {
  it('D1/次 入っている：押せない。ほか：変えた欄を新しい版で送る', async () => {
    await nextPress((await afterResult('D1', 'saved')).o, null)
    for (const kind of ['notSaved', 'unknown'] as Kind[]) {
      const c = await afterResult('D1', kind)
      await nextPress(c.o, { base_version: 2, display_name: N })
      expect(me(c).display_name).toBe(N)
    }
  })
  it('D2/次 打ち直した値を送る', async () => {
    for (const kind of ['saved', 'notSaved', 'unknown'] as Kind[]) {
      const c = await afterResult('D2', kind)
      await nextPress(c.o, { base_version: 2, display_name: M })
      expect(me(c).display_name).toBe(M)
    }
  })
  it('D3/次 変えた欄なら元の値を送る。なければ押せない', async () => {
    const saved = await afterResult('D3', 'saved')
    await nextPress(saved.o, { base_version: 2, display_name: O })
    expect(me(saved).display_name).toBe(O)
    const not = await afterResult('D3', 'notSaved')
    await nextPress(not.o, null)
    const same = await afterResult('D3', 'unknown')
    await nextPress(same.o, null)
    const other = await afterResult('D3', 'unknown', { otherName: true })
    await nextPress(other.o, { base_version: 2, display_name: O })
    expect(me(other).display_name).toBe(O)
  })
  it('D4/次 変えた欄だけを送る', async () => {
    const saved = await afterResult('D4', 'saved')
    await nextPress(saved.o, { base_version: 2, status_text: MEMO })
    expect(me(saved)).toMatchObject({ display_name: N, status_text: MEMO })
    for (const kind of ['notSaved', 'unknown'] as Kind[]) {
      const c = await afterResult('D4', kind)
      await nextPress(c.o, { base_version: 2, display_name: N, status_text: MEMO })
      expect(me(c)).toMatchObject({ display_name: N, status_text: MEMO })
    }
  })
  it('D5/次 入っていない：「外す」を送る。分からない：画像は送らない', async () => {
    await nextPress((await afterResult('D5', 'saved')).o, null)
    const not = await afterResult('D5', 'notSaved')
    await nextPress(not.o, { base_version: 2, avatar: { remove: true } })
    expect(me(not).avatar_url).toBeNull()
    const unknown = await afterResult('D5', 'unknown')
    await nextPress(unknown.o, null)
    await type('次の名前')
    await nextPress(unknown.o, { base_version: 2, display_name: '次の名前' })
    expect(me(unknown).avatar_url).not.toBeNull()
  })
  it('D6/次 入っていない：元の画像があれば外す。入っている：A を外す。分からない：画像は送らない', async () => {
    const not = await afterResult('D6', 'notSaved')
    await nextPress(not.o, { base_version: 2, avatar: { remove: true } })
    expect(me(not).avatar_url).toBeNull()
    await nextPress((await afterResult('D6', 'notSaved', { original: false })).o, null)
    for (const original of [true, false]) {
      const saved = await afterResult('D6', 'saved', { original })
      await nextPress(saved.o, { base_version: 2, avatar: { remove: true } })
      expect(me(saved).avatar_url).toBeNull()
    }
    const unknown = await afterResult('D6', 'unknown')
    await type('次の名前')
    await nextPress(unknown.o, { base_version: 2, display_name: '次の名前' })
    expect(me(unknown).avatar_url).not.toBeNull()
  })
  it('D7/次 B を送る', async () => {
    for (const kind of ['saved', 'notSaved', 'unknown'] as Kind[]) {
      const c = await afterResult('D7', kind)
      await nextPress(c.o, { base_version: 2, avatar: { upload_id: c.b } })
      expect(c.o.s.savedUploadId).toBe(c.b)
    }
  })
  it('D8/次 画像ができるまで押せない', async () => {
    for (const kind of ['saved', 'notSaved', 'unknown'] as Kind[]) {
      const c = await afterResult('D8', kind)
      expect(look()).toMatchObject(UPLOAD)
      await nextPress(c.o, null)
    }
  })
  // D9 と D10 は同じ決まり。
  async function sendsA(row: 'D9' | 'D10'): Promise<void> {
    await nextPress((await afterResult(row, 'saved')).o, null)
    for (const kind of ['notSaved', 'unknown'] as Kind[]) {
      const c = await afterResult(row, kind)
      await nextPress(c.o, { base_version: 2, avatar: { upload_id: c.a } })
      expect(c.o.s.savedUploadId).toBe(c.a)
    }
    // A が使えなくなっていた。
    const gone = await afterResult(row, 'notSaved')
    gone.o.s.expireUpload(gone.a)
    await nextPress(gone.o, { base_version: 2, avatar: { upload_id: gone.a } })
    expect([picture(), look().赤]).toEqual(['元', [X.UNAVAILABLE]])
  }
  it('D9/次 A が残っていれば A を送る。使えなければ「選んだ画像が使えなくなりました。…」', () => sendsA('D9'))
  it('D10/次 D9 と同じ', () => sendsA('D10'))

  it('D11/次 変えた欄を送る', async () => {
    const same = await d11Answer('saved')
    await nextPress(same, null)
    again()
    const differs = await d11Answer('saved', true)
    await nextPress(differs, { base_version: 2, display_name: M })
    expect(differs.s.profileOf(1).display_name).toBe(M)
    for (const kind of ['notSaved', 'unknown'] as Kind[]) {
      again()
      const o = await d11Answer(kind)
      expect(frame()).toHaveLength(1)
      await nextPress(o, { base_version: 2, display_name: N })
      expect([o.s.profileOf(1).display_name, frame()]).toEqual([N, []])
    }
  })
})

// ==== 表ク：下書き × 離れ方 ====

// 移ろうとして、待たされている（窓も出ない）。
async function held(): Promise<void> {
  await goTo(OUT)
  await until(() => expect(currentLocation()).toBe('/me'))
  expect(goButton()).toBeNull()
}
// 窓が出る（確かめ中の文）。「移る」で移る。覚えた下書きは消え、確かめは続く。
async function asked(o: World): Promise<void> {
  await goTo(OUT)
  await until(() => expect(currentLocation()).toBe('/me'))
  expect(screen.getByText(X.LEAVE_CHECKING)).toBeInTheDocument()
  await press(goButton())
  await until(() => expect(currentLocation()).toBe(OUT))
  expect(draft()).toBeNull()
  expect(kept()).not.toBeNull()
  await pass(2_000)
  await flush()
  expect(o.settles).toHaveLength(1)
}

describe('表ク v1 移る', () => {
  it.each(['D1', 'D2', 'D3', 'D4', 'D5'] as Row[])('%s/v1 P1：待たせる／P3：窓', async (row) => {
    const c = await atP1(row)
    await held()
    await c.o.reply('save', 'real')
    // 変えた欄がなくなれば移る。あれば窓を出して残る。
    if (row === 'D1' || row === 'D5') {
      await until(() => expect(currentLocation()).toBe(OUT))
    } else {
      await until(() => expect(currentLocation()).toBe('/me'))
      expect(goButton()).not.toBeNull()
    }
    again()
    const p3 = await atP3(row)
    await asked(p3.o)
  })

  it('D6/v1 P1：起きない（外せない）／P3：窓（元の画像がなくても）', async () => {
    const c = await begin('D6')
    await beforeSave('D6', c)
    await pressSave()
    expect(removeImageButton()).toHaveAttribute('aria-disabled', 'true')
    await press(removeImageButton())
    expect(picture()).toBe(c.a)
    for (const original of [true, false]) {
      again()
      const p3 = await atP3('D6', { original })
      await asked(p3.o)
      expect(p3.o.s.uploadDeletes).toEqual([p3.a])
    }
  })

  it('D7/v1 P1：待たせる／P3：窓。移ったら B を「消して」と頼む', async () => {
    const c = await atP1('D7')
    await held()
    expect(c.o.s.uploadDeletes).toEqual([])
    await c.o.reply('save', 'real')
    await until(() => expect(currentLocation()).toBe('/me'))
    await press(goButton())
    await until(() => expect(currentLocation()).toBe(OUT))
    expect(c.o.s.uploadDeletes).toEqual([c.b])
    again()
    const p3 = await atP3('D7')
    await asked(p3.o)
    expect(p3.o.s.uploadDeletes).toEqual([p3.a, p3.b])
  })

  it('D8/v1 P1：待たせる／P3：窓。移ったら送りをやめる', async () => {
    const c = await atP1('D8')
    await held()
    expect(c.x?.aborted).toBe(false)
    await c.o.reply('save', 'real')
    await until(() => expect(currentLocation()).toBe('/me'))
    await press(goButton())
    await until(() => expect(currentLocation()).toBe(OUT))
    expect(c.x?.aborted).toBe(true)
    again()
    const p3 = await atP3('D8')
    await asked(p3.o)
    expect([p3.x?.aborted, p3.o.s.uploadDeletes]).toEqual([true, [p3.a]])
  })

  it('D9/v1 P1：待たせる（成功でも、知らせを見せるため残る）／P3：窓', async () => {
    const c = await atP1('D9')
    await held()
    await c.o.reply('save', 'real')
    await until(() => expect(currentLocation()).toBe('/me'))
    expect([goButton(), look().赤]).toEqual([null, [X.UP_SERVER]])
    again()
    const p3 = await atP3('D9')
    await asked(p3.o)
    expect(p3.o.s.uploadDeletes).toEqual([p3.a])
  })

  it('D10/v1 P1：待たせる／P3：窓', async () => {
    const c = await atP1('D10')
    await held()
    await c.o.reply('save', 'real')
    await until(() => expect(currentLocation()).toBe(OUT))
    expect(c.o.s.uploadDeletes).toEqual([])
    again()
    const p3 = await atP3('D10')
    await asked(p3.o)
    expect(p3.o.s.uploadDeletes).toEqual([p3.a])
  })

  it('D11/v1 P1：待たせる（戻したあとに押した時）／P3：窓', async () => {
    const o = await d11Restored()
    await held()
    await o.reply('save', 'lost')
    again()
    const p3 = await d11Restored()
    await p3.reply('save', 'lost')
    await p3.reply('settle', 'lost')
    await asked(p3)
  })
})

// 表ク v2〜v6 の始まり：確かめ中（P3）で、下書きが D の形。
async function checkingIn(row: Row, opt: Opt = {}): Promise<Ctx> {
  if (row !== 'D11') {
    return atP3(row, opt)
  }
  const o = await d11Restored()
  await o.reply('save', opt.applied ? 'applied-lost' : 'lost')
  await o.reply('settle', 'lost')
  return { o, a: 0, b: 0, x: null }
}
const EVERY: Row[] = [...ALL, 'D11']
// 覚えに残る下書き（画像は覚えない。Q-320）。
const REMEMBERED: Record<Row, unknown> = {
  D1: { displayName: N }, D2: { displayName: M }, D3: { displayName: O }, D4: { displayName: N, statusText: MEMO },
  D5: null, D6: null, D7: null, D8: null, D9: null, D10: null, D11: { displayName: N },
}
// その形で頼まれているはずの「消して」。
const released = (row: Row, c: Ctx): number[] =>
  row === 'D7' ? [c.a, c.b] : ['D6', 'D8', 'D9', 'D10'].includes(row) ? [c.a] : []

describe('表ク v2 ログイン切れ', () => {
  it.each(EVERY)('%s/v2 打った字を覚え、戻ったら聞く。画像は覚えない', async (row) => {
    const applied = row === 'D5' || row === 'D6'
    const c = await checkingIn(row, { applied })
    await expire(c.o)
    expect(draft()).toEqual(REMEMBERED[row])
    expect([deleteAsked(c.o), goButton()]).toEqual([released(row, c), null])
    if (row === 'D8') {
      expect(c.x?.aborted).toBe(true)
    }
    const before = c.o.settleCount()
    await pass(60_000)
    expect(c.o.settleCount()).toBe(before)
    await backToMe(c.o)
    expect(c.o.settleCount()).toBe(before + 1)
    const remembered = (REMEMBERED[row] ?? {}) as { displayName?: string; statusText?: string }
    expect([nameBox().value, statusBox().value]).toEqual([remembered.displayName ?? O, remembered.statusText ?? ''])
    expect([picture(), look().赤, frame()]).toEqual([row === 'D5' ? '外' : serverPicture(row), [], []])
    if (applied) {
      // 画像は締めの答えで決まる。
      await c.o.reply('settle', 'real')
      expect([frame(), picture()]).toEqual([[X.F_SAVED], row === 'D5' ? '外' : '元'])
    }
  })
})

describe('表ク v3 ログアウト', () => {
  it.each(EVERY)('%s/v3 確かめを出さずに移す。下書きも確かめる物も捨てる', async (row) => {
    const c = await checkingIn(row)
    const out = await pressLogout(c.o)
    await out.ok()
    await until(() => expect(currentLocation()).toMatch(/^\/login/))
    expect([goButton(), draft(), kept(), frame()]).toEqual([null, null, null, []])
    expect(deleteAsked(c.o)).toEqual(released(row, c))
    if (row === 'D8') {
      expect(c.x?.aborted).toBe(true)
    }
    const before = [c.o.saveCount(), c.o.settleCount()]
    await pass(120_000)
    expect([c.o.saveCount(), c.o.settleCount()]).toEqual(before)
  })
})

describe('表ク v4 別の人', () => {
  it.each(EVERY)('%s/v4 下書きも確かめる物も捨てる。前の人の字を見せない', async (row) => {
    const c = await checkingIn(row)
    await otherPerson(c.o)
    await flush()
    expect([draft(), kept(), frame(), goButton()]).toEqual([null, null, [], null])
    expect(view()).toEqual(V(JIRO, { 覚え: null, ...NONE }))
    if (row === 'D8') {
      expect(c.x?.aborted).toBe(true)
    }
    const before = [c.o.saveCount(), c.o.settleCount()]
    await pass(120_000)
    expect([c.o.saveCount(), c.o.settleCount()]).toEqual(before)
  })
})

// サーバーの今の画像（どの形でも、保存は入っていない）。
const serverPicture = (row: Row): '元' | '外' => (['D1', 'D2', 'D3', 'D4', 'D11'].includes(row) ? '外' : '元')

describe('表ク v5 読み込み直す', () => {
  it.each(EVERY)('%s/v5 ブラウザーの確かめ。下書きは捨て、確かめは続ける', async (row) => {
    const c = await checkingIn(row)
    expect(asksBeforeUnload()).toBe(true)
    const before = c.o.settleCount()
    await c.o.leavePage()
    expect(draft()).toBeNull()
    await c.o.show('/me')
    expect(c.o.settleCount()).toBe(before + 1)
    expect(c.o.settles.map((w) => w.body)).toMatchObject([{ base_version: 1 }])
    expect(view()).toEqual(V(O, { 見本: serverPicture(row), 文: [X.CHECKING], ...WAITING }))
    expect([...new Set(c.o.s.uploadDeletes)]).toEqual(released(row, c))
  })
})

describe('表ク v6 閉じる', () => {
  it.each(EVERY)('%s/v6 ブラウザーの確かめ。閉じたら覚えも消える', async (row) => {
    const c = await checkingIn(row)
    expect(asksBeforeUnload()).toBe(true)
    const before = c.o.settleCount()
    await c.o.leavePage()
    sessionStorage.clear() // タブが閉じた
    await c.o.show('/me')
    await pass(60_000)
    expect([c.o.settleCount(), kept(), draft(), frame()]).toEqual([before, null, null, []])
    expect(view()).toEqual(V(O, { 見本: serverPicture(row), ...NONE }))
    expect([...new Set(c.o.s.uploadDeletes)]).toEqual(released(row, c))
  })
})

describe('表ク v7 しまわれて戻る', () => {
  it.each(EVERY)('%s/v7 画面はそのまま続く。頼みが切れていれば締めへ', async (row) => {
    // D6 は保存中に作れないので、確かめ中（P3）から。ほかは保存が飛んでいる時（P1）から。
    let c: Ctx
    if (row === 'D6') {
      c = await atP3(row)
    } else if (row === 'D11') {
      c = { o: await d11Restored(), a: 0, b: 0, x: null }
    } else {
      c = await atP1(row)
    }
    const snapshot = () => ({ 画面: view(), 消して: [...c.o.s.uploadDeletes], 保存: c.o.saveCount() })
    const before = snapshot()
    const settles = c.o.settleCount()
    await pageHide(true)
    await pageShow()
    expect(snapshot()).toEqual(before)
    if (row === 'D6') {
      expect(c.o.settleCount()).toBe(settles + 1) // 待っていたので、すぐ聞く
      await c.o.reply('settle', 'lost')
    } else {
      expect(c.o.settleCount()).toBe(settles)
      await c.o.reply('save', 'lost') // 切れていた
      expect(c.o.settles.map((w) => w.body)).toMatchObject([{ base_version: 1 }])
    }
    expect(view().覚え).toEqual(before.画面.覚え)
    expect([nameBox().value, picture()]).toEqual([before.画面.名前, before.画面.見本])
    if (row === 'D8') {
      expect(c.x?.aborted).toBe(false)
    }
  })
})
