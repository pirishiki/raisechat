import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket } from './test/fakeWebSocket.ts'
import {
  A,
  advance,
  advanceKeepAlive,
  answerFail,
  answerOk,
  B,
  boot,
  bootLoadingTB,
  changePerson,
  cleanupWithGap,
  clock,
  endWorld,
  enterTB,
  enterTF,
  enterTFA,
  enterTJ,
  ev,
  flush,
  immediate,
  J,
  jitterDraws,
  logoutOtherTab,
  prepareMount,
  prepareRetry,
  proveDead,
  proveT0,
  proveTB,
  proveTF,
  proveTFA,
  proveTJ,
  respondRead,
  RETRY_STEPS_MS,
  setJitter,
  SHAKE_KINDS,
  shown,
  startRead,
  unmountNow,
  waits,
  type Ctx,
  type ImmediateKind,
} from './test/jitterWorld.tsx'
import { installWatch, removeWatch } from './test/unreadWorld.tsx'

// 「F-41 読み直しをずらす：状態と出来事の表」（機能定義書 features.md。Q-393・Q-450〜Q-453・Q-493）の、全部の組み合わせ（8 状態 × 18 出来事＝ 144 マス）のテスト。
// 1 マス 1 本。it の名前の先頭は、表の番号（J-状態-出来事）。「起きない」のマスは、起きない理由が成り立つことを確かめる。
// 根拠は設計書（features.md の F-41・requirements.md の Q-155・Q-156・Q-393・Q-422・Q-450〜Q-453）だけ。
// 画面のコード（UnreadProvider.tsx・context.ts の中身）の作りには合わせていない。
// 時間は、偽の時計で動かす（実際には待たない）。ずらす長さは、setJitter（Q-422）で決める。
// 順番を混ぜて不変条件（X1・X2・X3・X5・X6・X9・X10）を確かめるテストは、unread.jitter.mix.test.tsx。
//
// 状態の略号：TN 付ける前／T0 何もしていない／TJ ずらす待ち／TB 聞き直しの待ち／TF 読んでいる途中／TFA 読んでいる途中＋もう 1 回／
//            TXa 片づけの途中／TXb 片づけ済み。
// 出来事の略号：E1 ずらす知らせ（乱数 1〜199）／E1z 同（乱数 0）／E2 read／E3a フォーカス／E3b 見えた／E4a 既読を送れた／E4b 送れなかった／
//            E5 ずらす待ちが切れた／E6 聞き直しの待ちが切れた／E7 読みの成功／E8 読みの失敗／E9 片づけの始まり／E9p 片づけの後半／
//            E10 ほかの知らせ・タブが隠れた／E11f 凍る／E11r 戻る／E12 付ける／E13 既読の聞き直しのタイマーが切れた。

// 1 本のテストが、偽の時計を何度も進める（60 秒を 6 回など）ので、ふつうの 5 秒では足りないことがある。
vi.setConfig({ testTimeout: 60_000 })

beforeEach(() => {
  installWatch()
})

afterEach(() => {
  endWorld()
  removeWatch()
})

// ---- 小さい手伝い ----

// 片づけの 3 つの形（E9 の a ログアウト・b 人が変わる・c 親の付け替え＝ページを離れる）。
type How = 'a' | 'b' | 'c'
const HOWS: How[] = ['a', 'b', 'c']

async function cleanupBy(ctx: Ctx, how: How): Promise<void> {
  if (how === 'a') {
    await logoutOtherTab(ctx)
  } else if (how === 'b') {
    await changePerson(ctx)
  } else {
    unmountNow(ctx)
  }
}

// 片づけたあとの確かめ。a・c：何も始まらない。b：新しい人の部品が付いて、最初の読みが 1 本だけ（ずらさずに）始まる。前の部品の分は動かない。
async function proveCleaned(ctx: Ctx, how: How, startedBefore: number): Promise<void> {
  if (how !== 'b') {
    await proveDead(ctx)
    return
  }
  const old = ctx.gate.started.slice(0, startedBefore)
  expect(
    old.every((r) => r.settled),
    '前の人の部品の読みは、全部やめられている',
  ).toBe(true)
  expect(ctx.gate.live(), '新しい人の部品の最初の読みが、ずらさずに 1 本だけ始まっている').toHaveLength(1)
  expect(ctx.gate.maxInflight, 'X1：同時の読みは 1 本まで').toBe(1)
  answerOk(ctx, A)
  await flush()
  const n = ctx.gate.started.length
  await advanceKeepAlive(ctx, 60_000)
  expect(ctx.gate.started.length, '前の人の部品の待ちが動いて、読まない').toBe(n)
}

// 片づけの 3 つの形ごとに、新しい世界を作って確かめる（1 つの it の中で順に）。
async function eachHow(prepare: (ctx: Ctx) => Promise<void>, expectAfter?: (ctx: Ctx, how: How) => void): Promise<void> {
  for (const how of HOWS) {
    FakeWebSocket.instances = []
    const ctx = await boot()
    await prepare(ctx)
    const startedBefore = ctx.gate.started.length
    await cleanupBy(ctx, how)
    expectAfter?.(ctx, how)
    await proveCleaned(ctx, how, startedBefore)
    endWorld()
  }
}

// 付ける前の確かめ（TN）。画面を出す前に出来事を起こしても、何も始まらない・待ちも立たない（見張りもタイマーもない）。
// そのあと画面を出すと、最初の読みが 1 本だけ（前の出来事の続きがない）。
async function beforeMount(stimulus: () => void): Promise<void> {
  const mounted = prepareMount()
  stimulus()
  await flush()
  expect(mounted.gate.started, '付ける前は、読みが始まらない').toHaveLength(0)
  expect(vi.getTimerCount(), '付ける前は、タイマーがない').toBe(0)
  expect(FakeWebSocket.instances, '付ける前は、線もない').toHaveLength(0)
  await mounted.mount()
  expect(mounted.gate.started, '付けたあと、最初の読みが 1 本だけ').toHaveLength(1)
}

// ======================================================================
// TN 付ける前
// ======================================================================

describe('TN 付ける前', () => {
  const NO_REASON = '付ける前は、知らせの見張りもタイマーもない（見張りは付けたあとの useEffect で付く）'
  const cells: [string, string, () => void][] = [
    ['J-TN-E1', 'ずらす知らせ（乱数 1〜199）：届ける線がない', () => setJitter(J)],
    ['J-TN-E1z', 'ずらす知らせ（乱数 0）：届ける線がない', () => setJitter(0)],
    ['J-TN-E2', 'read の知らせ：届ける線がない', () => {}],
    ['J-TN-E3a', '窓にフォーカス', () => ev.focus()],
    ['J-TN-E3b', 'タブが見えた', () => ev.visible()],
    ['J-TN-E4a', '既読を送れた（まだ既読を送っていない）', () => {}],
    ['J-TN-E4b', '既読を送れなかった（まだ既読を送っていない）', () => {}],
    ['J-TN-E5', 'ずらす待ちが切れた（待ちがない）', () => {}],
    ['J-TN-E6', '聞き直しの待ちが切れた（待ちがない）', () => {}],
    ['J-TN-E7', '読みが成功した（読みがない）', () => {}],
    ['J-TN-E8', '読みが失敗した（読みがない）', () => {}],
    ['J-TN-E9', '片づけが始まる（片づける部品がない）', () => {}],
    ['J-TN-E9p', '片づけの後半（片づける部品がない）', () => {}],
    ['J-TN-E10', 'ほかの知らせ・タブが隠れた', () => ev.hidden()],
    ['J-TN-E11f', 'ページが凍る', () => ev.freeze()],
    ['J-TN-E11r', 'ページが戻る', () => ev.resume()],
    ['J-TN-E13', '既読の聞き直しのタイマーが切れた（タイマーがない）', () => {}],
  ]
  it.each(cells)('%s 起きない：%s。' + NO_REASON, async (_id, _what, stimulus) => {
    await beforeMount(stimulus)
  })

  it('J-TN-E12 付ける（最初の 1 回）：ずらさず今読む（乱数が 150 でも待たない）→ TF（loading）', async () => {
    const ctx = await boot({ hold: true, jitter: 150 })
    expect(ctx.gate.started, '付けた直後に、読みが 1 本始まった（時計は進めていない）').toHaveLength(1)
    expect(ctx.gate.inflight).toBe(1)
    expect(jitterDraws.count, '最初の 1 回は乱数を引かない').toBe(0)
    expect(shown(), 'loading：まだ何も出していない').toEqual([])
    answerOk(ctx, A)
    await flush()
    expect(shown()).toEqual(['random'])
    await proveT0(ctx)
  })
})

// ======================================================================
// T0 何もしていない
// ======================================================================

describe('T0 何もしていない', () => {
  it('J-T0-E1 ずらす知らせ（乱数 1〜199）→ ずらす待ちを置く → TJ', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    await proveTJ(ctx)
    await proveTF(ctx)
    expect(shown()).toEqual(['dev'])
  })

  it('J-T0-E1z ずらす知らせ（乱数 0）→ 待たず今読む → TF', async () => {
    const ctx = await boot()
    setJitter(0)
    ev.shake()
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    expect(jitterDraws.count).toBe(1)
    await proveTF(ctx)
  })

  it.each<ImmediateKind>(['read', 'focus', 'visible'])('J-T0-E2/E3a/E3b %s：ずらさず今読む（乱数 150 でも待たない）→ TF', async (kind) => {
    const ctx = await boot()
    setJitter(150)
    immediate(kind)
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    expect(jitterDraws.count, 'X5：すぐ読む読みには、ずらす待ちを足さない').toBe(0)
    await proveTF(ctx)
  })

  it('J-T0-E4a 既読を送れた → 読み直し：ずらさず今読む → TF', async () => {
    const ctx = await boot()
    await startRead(ctx)
    setJitter(150)
    respondRead(ctx, 'ok')
    await flush()
    expect(ctx.gate.inflight, '既読の返事のあとの読み直しは、ずらさない').toBe(1)
    expect(jitterDraws.count).toBe(0)
    await proveTF(ctx)
  })

  it('J-T0-E4b 既読を送れなかった → 既読の聞き直しのタイマー＋読み直し：ずらさず今読む → TF（既読のタイマーは別の入れ物。X2 の外）', async () => {
    const ctx = await boot()
    await startRead(ctx)
    setJitter(150)
    respondRead(ctx, 'fail')
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    expect(jitterDraws.count).toBe(0)
    // 既読の聞き直し（2 秒）は、別の入れ物で動く：読みの待ちに数えられず、2 秒あとにもう一度送る。
    expect(ctx.readQueue).toHaveLength(1)
    await advanceKeepAlive(ctx, 2000)
    expect(ctx.readQueue.length, '2 秒あけて、既読をもう一度送った').toBe(2)
    expect(ctx.gate.inflight, '既読の聞き直しは、未読の読みに関わらない').toBe(1)
    await proveTF(ctx)
  })

  it('J-T0-E5 起きない：ずらす待ちがない。待ちを消すのは clearTimeout で、消した待ちの続きは動かない', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    immediate('read')
    await flush()
    answerOk(ctx, B)
    await flush()
    const n = ctx.gate.started.length
    await advance(J * 5)
    expect(ctx.gate.started.length, '消したずらす待ちが、あとで動いて読まない').toBe(n)
    await proveT0(ctx)
  })

  it('J-T0-E6 起きない：聞き直しの待ちがない（同上）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    immediate('read')
    await flush()
    answerOk(ctx, B)
    await flush()
    const n = ctx.gate.started.length
    await advanceKeepAlive(ctx, RETRY_STEPS_MS[0]! * 3)
    expect(ctx.gate.started.length, '消した聞き直しの待ちが、あとで動いて読まない').toBe(n)
  })

  it('J-T0-E7 起きない：読んでいない（読みの続きは TF・TFA・TXa・TXb でだけ届く）', async () => {
    const ctx = await boot()
    expect(ctx.gate.live(), 'T0 には、返事待ちの読みがない').toHaveLength(0)
    await enterTF(ctx)
    const req = ctx.gate.live()[0]!
    answerOk(ctx, B)
    await flush()
    // 返事が済んだ読みの返事を、もう一度届けても、何も変わらない（T0 のまま）。
    answerOk(ctx, A, req)
    await flush()
    expect(shown()).toEqual(['dev'])
    await proveT0(ctx)
  })

  it('J-T0-E8 起きない：読んでいない（同上）', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    const req = ctx.gate.live()[0]!
    answerOk(ctx, B)
    await flush()
    answerFail(ctx, 'server', req)
    await flush()
    expect(shown(), '失敗の続きは届かない：前の中身のまま').toEqual(['dev'])
    await proveT0(ctx)
  })

  it('J-T0-E9 片づけが始まる（a ログアウト・b 人が変わる・c 親の付け替え）→ TXa → 片づけたあと、何も動かない', async () => {
    await eachHow(async () => {})
  })

  it('J-T0-E9p 起きない：E9 のあとでだけ来る（片づけの前は、知らせの見張りは外れていない）', async () => {
    const ctx = await boot()
    immediate('read')
    await flush()
    expect(ctx.gate.inflight, '片づけていない間は、知らせで読む').toBe(1)
    await proveTF(ctx)
  })

  it('J-T0-E10 ほかの知らせ・タブが隠れた：何もしない → T0', async () => {
    const ctx = await boot()
    const n = ctx.gate.started.length
    ev.profile()
    ev.hidden()
    await flush()
    expect(ctx.gate.started.length).toBe(n)
    await proveT0(ctx)
  })

  it('J-T0-E11f ページが凍る：何もしない → T0', async () => {
    const ctx = await boot()
    ev.freeze()
    await flush()
    await proveT0(ctx)
  })

  it('J-T0-E11r ページが戻る：何もしない → T0（見えたら E3b が別に来る）', async () => {
    const ctx = await boot()
    ev.freeze()
    ev.resume()
    await flush()
    await proveT0(ctx)
  })

  it('J-T0-E12 起きない：もう付いている（付け直しは TXb から）。付けた最初の読みと hello の分だけで、付け直しの読みがない', async () => {
    const ctx = await boot()
    // 最初の 1 回と、hello（resync）の 1 回だけ。付け直されていれば、読みがもっと増える。
    expect(ctx.gate.started.length).toBeLessThanOrEqual(2)
    expect(FakeWebSocket.instances.filter((s) => !s.closedByPage)).toHaveLength(1)
  })

  it('J-T0-E13 既読の聞き直しのタイマーが切れた：読みには何もしない（会話の列が確かめ直し、送れば E4 が来る）→ T0', async () => {
    const ctx = await boot()
    await prepareRetry(ctx, 50)
    const n = ctx.gate.started.length
    await advance(50)
    expect(ctx.gate.started.length, '既読のタイマーでは、未読を読まない').toBe(n)
    await proveT0(ctx)
  })
})

// T0 の E1 は、5 種類の知らせと、つなぎ直しの hello のどれでも、ずらす（F-41「読み直しをずらす」）。
describe('T0 の E1：ずらす知らせの種類', () => {
  it.each(SHAKE_KINDS)('J-T0-E1 %s → TJ', async (kind) => {
    const ctx = await boot()
    setJitter(J)
    ev.shake(kind)
    await flush()
    expect(ctx.gate.inflight, 'ずらす待ちの間は読まない').toBe(0)
    clock.waitEnd = Date.now() + J
    await proveTJ(ctx)
  })

  it('J-T0-E1 hello（つなぎ直し）→ TJ', async () => {
    const ctx = await boot()
    setJitter(J)
    const { lastSocket } = await import('./test/fakeWebSocket.ts')
    const { act } = await import('@testing-library/react')
    act(() => {
      lastSocket().serverHello()
    })
    await flush()
    expect(ctx.gate.inflight).toBe(0)
    clock.waitEnd = Date.now() + J
    await proveTJ(ctx)
  })
})

// ======================================================================
// TJ ずらす待ち
// ======================================================================

describe('TJ ずらす待ち', () => {
  it('J-TJ-E1 ずらす知らせ（乱数 1〜199）：何もしない（待ちは延ばさない。待ちのあとの読みが、この知らせより後に始まる）→ TJ', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    await advance(30)
    setJitter(J)
    ev.shake()
    await flush()
    await proveTJ(ctx)
  })

  it('J-TJ-E1z ずらす知らせ（乱数 0）：何もしない（乱数は引かない）→ TJ', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    await advance(30)
    setJitter(0)
    ev.shake()
    await flush()
    expect(jitterDraws.count, '乱数は引かない').toBe(0)
    expect(ctx.gate.inflight, '待たず今読む、にはならない').toBe(0)
    await proveTJ(ctx)
  })

  it.each<ImmediateKind>(['read', 'focus', 'visible'])('J-TJ-E2/E3a/E3b %s：ずらす待ちを消して今読む → TF（X3）', async (kind) => {
    const ctx = await boot()
    await enterTJ(ctx)
    immediate(kind)
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    expect(ctx.gate.live()[0]!.startedAt, 'X5：待たずに、今始まった').toBe(Date.now())
    await proveTF(ctx)
    expect(waits()).toHaveLength(0)
  })

  it.each<[string, 'ok' | 'fail']>([
    ['J-TJ-E4a', 'ok'],
    ['J-TJ-E4b', 'fail'],
  ])('%s 既読の返事（%s）：ずらす待ちを消して今読む → TF（X3）', async (_id, kind) => {
    const ctx = await boot()
    await startRead(ctx)
    await enterTJ(ctx)
    respondRead(ctx, kind)
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    await proveTF(ctx)
  })

  it('J-TJ-E5 ずらす待ちが切れた：待ちの印を先に空にしてから読む → TF（ずらすことは 1 回だけ）', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    await proveTJ(ctx)
    // 読んでいる間に来た知らせは、待ちを置かず、もう 1 回の印になる（待ちの印が先に空になっている）。
    ev.shake()
    await flush()
    expect(waits(), '待ちは置かない').toHaveLength(0)
    await proveTFA(ctx)
  })

  it('J-TJ-E6 起きない：待ちの入れ物は 1 つで、いまはずらすことが入っている（聞き直しの待ちは入っていない。TB からずらす知らせでは TJ に入れない＝Q-493）', async () => {
    // TJ は T0 からだけ入る。失敗のあと（TB）にずらす知らせが来ても、待ちは聞き直しのまま（J-TB-E1）で、TJ にならない。
    const ctx = await boot()
    await enterTJ(ctx)
    expect(waits(), '入れ物には、ずらす待ちの 1 本だけ').toHaveLength(1)
    await proveTJ(ctx)
    answerOk(ctx, B)
    await flush()
    const n = ctx.gate.started.length
    await advanceKeepAlive(ctx, RETRY_STEPS_MS[0]! * 2)
    expect(ctx.gate.started.length, '聞き直しの待ちはないので、あとで動いて読むことがない').toBe(n)
    expect(waits()).toHaveLength(0)
  })

  it('J-TJ-E7 起きない：待ちと読みは両立しない（X9）', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    expect(ctx.gate.live(), 'ずらす待ちの間は、返事待ちの読みがない').toHaveLength(0)
    expect(waits().length).toBeLessThanOrEqual(1)
  })

  it('J-TJ-E8 起きない：待ちと読みは両立しない（X9）', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    expect(ctx.gate.inflight).toBe(0)
    expect(ctx.gate.live()).toHaveLength(0)
    await proveTJ(ctx)
    expect(ctx.gate.maxInflight, 'X1').toBe(1)
  })

  it('J-TJ-E9 片づけが始まる（a・b・c）→ TXa（待ちはまだ残る）→ 片づけたあと、待ちが動いて読まない', async () => {
    await eachHow(async (ctx) => {
      await enterTJ(ctx)
    })
  })

  it('J-TJ-E9p 起きない：E9 のあとでだけ来る（片づけの前は、ずらす待ちは消えない）', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    await advance(50)
    await proveTJ(ctx)
  })

  it('J-TJ-E10 ほかの知らせ・タブが隠れた：何もしない → TJ', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    ev.profile()
    ev.hidden()
    await flush()
    await proveTJ(ctx)
  })

  it('J-TJ-E11f ページが凍る：待ちが止まる → TJ（時計が止まっている間は、始まらない）', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    ev.freeze()
    await flush()
    expect(ctx.gate.inflight).toBe(0)
    await proveTJ(ctx)
  })

  it('J-TJ-E11r ページが戻る：止まっていた待ちが、すぐ切れうる → TJ（切れたら 1 本だけ読む）', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    ev.freeze()
    ev.resume()
    await flush()
    // 長く止まっていた分の時間が一度に過ぎた：待ちは切れて、1 本だけ読む（2 本にならない）。
    const before = ctx.gate.started.length
    await advance(600)
    expect(ctx.gate.started.length).toBe(before + 1)
    expect(ctx.gate.maxInflight).toBe(1)
  })

  it('J-TJ-E12 起きない：もう付いている（付け直しがなく、線も 1 本）', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    expect(FakeWebSocket.instances.filter((s) => !s.closedByPage)).toHaveLength(1)
    expect(ctx.gate.maxInflight).toBeLessThanOrEqual(1)
  })

  it('J-TJ-E13 既読の聞き直しのタイマーが切れた：読みには何もしない → TJ', async () => {
    const ctx = await boot()
    await prepareRetry(ctx, 100)
    await enterTJ(ctx, 199)
    const n = ctx.gate.started.length
    await advance(100)
    expect(ctx.gate.started.length, '既読のタイマーでは、ずらす待ちは動かない').toBe(n)
    await proveTJ(ctx)
  })
})

// ======================================================================
// TB 聞き直しの待ち
// ======================================================================

describe('TB 聞き直しの待ち（失敗のあと）', () => {
  it.each(SHAKE_KINDS)('J-TB-E1 ずらす知らせ %s（乱数 1〜199）：何もしない（聞き直しの待ちのまま。待ちは延ばさず、乱数も引かない。Q-493）→ TB。待ちが切れたら、ずらさず 1 本読む（X3）', async (kind) => {
    const ctx = await boot()
    await enterTB(ctx)
    await advance(500)
    setJitter(J)
    const n = ctx.gate.started.length
    ev.shake(kind)
    await flush()
    expect(jitterDraws.count, '乱数は引かない').toBe(0)
    expect(ctx.gate.started.length, 'すぐ読まない').toBe(n)
    expect(waits(), '待ちは聞き直しの 1 本のまま（置きかえない）').toHaveLength(1)
    // 待ちは延びていない：2 秒の切れる時刻に、ずらさず 1 本読む（知らせより後に始まる＝X3）。
    await proveTB(ctx)
    expect(ctx.gate.live()[0]!.startedAt, '聞き直しの待ちが切れた時刻に始まった（ずらす長さは足さない）').toBe(clock.waitEnd)
    expect(ctx.gate.live()[0]!.startedAt, 'X3：読みは知らせより後に始まる').toBeGreaterThan(clock.waitEnd - RETRY_STEPS_MS[0]! + 500 - 1)
  })

  it('J-TB-E1 X10 聞き直しの待ちの間に、ずらす知らせを何回（10 回）来させても、読みは 0 本のまま → 待ちが切れたら 1 本', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    const n = ctx.gate.started.length
    for (let i = 0; i < 10; i += 1) {
      // 乱数は 1〜199 と 0 を交ぜる（どちらでも読まない）。
      setJitter(i % 3 === 0 ? 0 : J)
      ev.shake(SHAKE_KINDS[i % SHAKE_KINDS.length]!)
      await flush()
      expect(jitterDraws.count, `${i + 1} 回目：乱数は引かない`).toBe(0)
      expect(ctx.gate.started.length, `${i + 1} 回目：読みは 0 本のまま`).toBe(n)
      expect(waits(), `${i + 1} 回目：待ちは 1 本のまま`).toHaveLength(1)
      await advance(100)
    }
    expect(ctx.gate.started.length, '10 回のあとも、読みは 0 本').toBe(n)
    await proveTB(ctx)
  })

  it('J-TB-E1z ずらす知らせ（乱数 0）：何もしない（乱数を引く前に、待ちがあるので返る。Q-493）→ TB。待ちが切れたら 1 本読む', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    const n = ctx.gate.started.length
    setJitter(0)
    ev.shake()
    await flush()
    expect(jitterDraws.count, '乱数を引く前に返る').toBe(0)
    expect(ctx.gate.inflight, '待たず今読む、にはならない').toBe(0)
    expect(ctx.gate.started.length).toBe(n)
    await proveTB(ctx)
  })

  it.each<ImmediateKind>(['read', 'focus', 'visible'])('J-TB-E2/E3a/E3b %s：聞き直しの待ちを消して今読む → TF（今のまま）', async (kind) => {
    const ctx = await boot()
    await enterTB(ctx)
    setJitter(150)
    immediate(kind)
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    expect(jitterDraws.count).toBe(0)
    await proveTF(ctx)
  })

  it.each<[string, 'ok' | 'fail']>([
    ['J-TB-E4a', 'ok'],
    ['J-TB-E4b', 'fail'],
  ])('%s 既読の返事（%s）：聞き直しの待ちを消して今読む → TF（今のまま）', async (_id, kind) => {
    const ctx = await boot()
    await startRead(ctx)
    await enterTB(ctx)
    respondRead(ctx, kind)
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    await proveTF(ctx)
  })

  it('J-TB-E5 起きない：待ちの入れ物は 1 つで、いまは聞き直しが入っている（ずらす待ちの切れる音が、聞き直しの前に動かない）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    expect(waits().length).toBeLessThanOrEqual(1)
    await proveTB(ctx)
  })

  it('J-TB-E6 聞き直しの待ちが切れた：待ちの印を空にしてから読む → TF（ずらさない）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    await proveTB(ctx)
    expect(ctx.gate.inflight).toBe(1)
    ev.shake()
    await flush()
    expect(waits(), '待ちの印が先に空になっていて、読んでいる間は待ちを置かない').toHaveLength(0)
  })

  it('J-TB-E7 起きない：待ちと読みは両立しない（X9）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    expect(ctx.gate.live()).toHaveLength(0)
  })

  it('J-TB-E8 起きない：待ちと読みは両立しない（X9）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    expect(ctx.gate.inflight).toBe(0)
    await proveTB(ctx)
    expect(ctx.gate.maxInflight).toBe(1)
  })

  it('J-TB-E9 片づけが始まる（a・b・c）→ TXa → 片づけたあと、聞き直しの待ちが動いて読まない', async () => {
    await eachHow(async (ctx) => {
      await enterTB(ctx)
    })
  })

  it('J-TB-E9p 起きない：E9 のあとでだけ来る（片づけの前は、聞き直しの待ちは消えない）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    await advance(500)
    await proveTB(ctx)
  })

  it('J-TB-E10 ほかの知らせ・タブが隠れた：何もしない → TB', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    ev.profile()
    ev.hidden()
    await flush()
    await proveTB(ctx)
  })

  it('J-TB-E11f ページが凍る：待ちが止まる → TB', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    ev.freeze()
    await flush()
    expect(ctx.gate.inflight).toBe(0)
    await proveTB(ctx)
  })

  it('J-TB-E11r ページが戻る：止まっていた待ちが切れうる → TB（切れたら 1 本だけ読む）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    ev.freeze()
    ev.resume()
    await flush()
    const before = ctx.gate.started.length
    await advance(RETRY_STEPS_MS[0]!)
    expect(ctx.gate.started.length).toBe(before + 1)
    expect(ctx.gate.maxInflight).toBe(1)
  })

  it('J-TB-E12 起きない：もう付いている（付け直しがなく、線も 1 本）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    expect(FakeWebSocket.instances.filter((s) => !s.closedByPage)).toHaveLength(1)
  })

  it('J-TB-E13 既読の聞き直しのタイマーが切れた：読みには何もしない → TB', async () => {
    const ctx = await boot()
    await prepareRetry(ctx, 100)
    await enterTB(ctx)
    const n = ctx.gate.started.length
    await advance(100)
    expect(ctx.gate.started.length).toBe(n)
    await proveTB(ctx)
  })
})

// TB は、最初の読みが失敗して、まだ 1 回も読めていない（loading のまま）ときもある。
describe('TB（loading のまま）', () => {
  it('J-TB-E1 ずらす知らせ → 何もしない（聞き直しの待ちのまま。Q-493）。待ちが切れたら、ずらさず読む。読めたら中身が出る', async () => {
    const ctx = await bootLoadingTB()
    expect(shown()).toEqual([])
    setJitter(J)
    const n = ctx.gate.started.length
    ev.shake()
    await flush()
    expect(ctx.gate.started.length, 'すぐ読まない').toBe(n)
    expect(jitterDraws.count, '乱数は引かない').toBe(0)
    await proveTB(ctx)
    answerOk(ctx, A)
    await flush()
    expect(shown()).toEqual(['random'])
  })

  it('J-TB-E2 read → 聞き直しの待ちを消して今読む。読めたら中身が出る', async () => {
    const ctx = await bootLoadingTB()
    immediate('read')
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    answerOk(ctx, A)
    await flush()
    expect(shown()).toEqual(['random'])
    await proveT0(ctx)
  })

  it('J-TB-E6 聞き直しの待ちが切れた → ずらさず読む', async () => {
    const ctx = await bootLoadingTB()
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
    await proveTB(ctx)
  })
})

// ======================================================================
// TF 読んでいる途中
// ======================================================================

describe('TF 読んでいる途中', () => {
  it('J-TF-E1 ずらす知らせ（乱数 1〜199）：もう 1 回の印を立てる（何回来ても 1 回。待ちは置かない）→ TFA', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    setJitter(J)
    const n = ctx.gate.started.length
    for (let i = 0; i < 3; i += 1) {
      ev.shake()
    }
    await flush()
    expect(ctx.gate.started.length, '呼び出しは重ならない').toBe(n)
    expect(waits(), '待ちは置かない').toHaveLength(0)
    await proveTFA(ctx)
  })

  it('J-TF-E1z ずらす知らせ（乱数 0）：もう 1 回の印を立てる（何回来ても 1 回。待ちは置かない）→ TFA', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    setJitter(0)
    const n = ctx.gate.started.length
    ev.shake()
    ev.shake()
    await flush()
    expect(ctx.gate.started.length).toBe(n)
    await proveTFA(ctx)
  })

  it.each<ImmediateKind>(['read', 'focus', 'visible'])('J-TF-E2/E3a/E3b %s：もう 1 回の印を立てる → TFA', async (kind) => {
    const ctx = await boot()
    await enterTF(ctx)
    const n = ctx.gate.started.length
    immediate(kind)
    immediate(kind)
    await flush()
    expect(ctx.gate.started.length).toBe(n)
    expect(waits()).toHaveLength(0)
    await proveTFA(ctx)
  })

  it.each<[string, 'ok' | 'fail']>([
    ['J-TF-E4a', 'ok'],
    ['J-TF-E4b', 'fail'],
  ])('%s 既読の返事（%s）：もう 1 回の印を立てる → TFA', async (_id, kind) => {
    const ctx = await boot()
    await startRead(ctx)
    await enterTF(ctx)
    const n = ctx.gate.started.length
    respondRead(ctx, kind)
    await flush()
    expect(ctx.gate.started.length).toBe(n)
    await proveTFA(ctx)
  })

  it('J-TF-E5 起きない：待ちと読みは両立しない（X9）：読みは待ちを消してから始まり、読んでいる間は待ちがない', async () => {
    const ctx = await boot()
    await enterTJ(ctx)
    await proveTJ(ctx)
    expect(waits(), '読んでいる間は、待ちがない').toHaveLength(0)
    await advance(J * 3)
    expect(ctx.gate.maxInflight).toBe(1)
  })

  it('J-TF-E6 起きない：同上（X9）', async () => {
    const ctx = await boot()
    await enterTB(ctx)
    await proveTB(ctx)
    expect(waits(), '読んでいる間は、待ちがない').toHaveLength(0)
    await advance(RETRY_STEPS_MS[0]! * 2)
    expect(ctx.gate.maxInflight).toBe(1)
  })

  it('J-TF-E7 読みが成功した：中身を出し（既読を重ねる）、失敗の数を 0 に → T0', async () => {
    const ctx = await boot()
    // 先に 1 回失敗させて、数を 1 にしておく（2 秒あとの聞き直しが成功すると、0 に戻る）。
    await enterTB(ctx)
    await advance(RETRY_STEPS_MS[0]!)
    expect(ctx.gate.inflight).toBe(1)
    answerOk(ctx, B)
    await flush()
    expect(shown(), '中身を出す').toEqual(['dev'])
    // 数が 0 に戻っていれば、次の失敗は 1 つ目の 2 秒。
    await enterTF(ctx)
    answerFail(ctx)
    await flush()
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
    await proveTB(ctx)
  })

  it('J-TF-E8 読みが失敗した（500）：前の中身のまま、失敗の段（2 秒）の聞き直しの待ち → TB', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    answerFail(ctx)
    await flush()
    expect(shown(), '前の中身のまま').toEqual(['random'])
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
    await proveTB(ctx)
  })

  it.each<['client' | 'network']>([['client'], ['network']])('J-TF-E8 読みが失敗した（%s）：前の中身のまま → TB', async (kind) => {
    const ctx = await boot()
    await enterTF(ctx)
    answerFail(ctx, kind)
    await flush()
    expect(shown()).toEqual(['random'])
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
    await proveTB(ctx)
  })

  it('J-TF-E8 読みが失敗した（20 秒、返事がない）：前の中身のまま → TB', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    await advanceKeepAlive(ctx, 20_000)
    await flush()
    expect(ctx.gate.inflight, '20 秒で、届かなかったものとして終わる').toBe(0)
    expect(shown()).toEqual(['random'])
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
    await proveTB(ctx)
  })

  it('J-TF-E9 片づけが始まる（a・b・c）→ TXa（読みはまだ動いている）→ 読みを止め、返事が来ても動かない', async () => {
    await eachHow(
      async (ctx) => {
        await enterTF(ctx)
      },
      (ctx, how) => {
        if (how !== 'b') {
          expect(ctx.gate.started[ctx.gate.started.length - 1]!.aborted, '片づけで、読みを止めた').toBe(true)
        }
      },
    )
  })

  it('J-TF-E9p 起きない：E9 のあとでだけ来る（片づけの前は、読みは止められない）', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    expect(ctx.gate.live()[0]!.aborted).toBe(false)
    await proveTF(ctx)
  })

  it('J-TF-E10 ほかの知らせ・タブが隠れた：何もしない → TF', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    ev.profile()
    ev.hidden()
    await flush()
    await proveTF(ctx)
  })

  it('J-TF-E11f ページが凍る：読みの返事が止まる → TF（返事を待ったまま）', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    ev.freeze()
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    await proveTF(ctx)
  })

  it('J-TF-E11r ページが戻る：読みの返事が届きうる → TF', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    ev.freeze()
    ev.resume()
    await flush()
    expect(ctx.gate.inflight).toBe(1)
    await proveTF(ctx)
  })

  it('J-TF-E12 起きない：もう付いている（付け直しがなく、線も 1 本）', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    expect(FakeWebSocket.instances.filter((s) => !s.closedByPage)).toHaveLength(1)
  })

  it('J-TF-E13 既読の聞き直しのタイマーが切れた：読みには何もしない → TF', async () => {
    const ctx = await boot()
    await prepareRetry(ctx, 50)
    await enterTF(ctx)
    const n = ctx.gate.started.length
    await advance(50)
    expect(ctx.gate.started.length).toBe(n)
    expect(ctx.gate.inflight).toBe(1)
    await proveTF(ctx)
  })
})

// ======================================================================
// TFA 読んでいる途中＋もう 1 回
// ======================================================================

describe('TFA 読んでいる途中＋もう 1 回', () => {
  it('J-TFA-E1 ずらす知らせ（乱数 1〜199）：もう 1 回の印を立てる（何回来ても 1 回。待ちは置かない）→ TFA', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    setJitter(J)
    const n = ctx.gate.started.length
    ev.shake()
    ev.shake()
    await flush()
    expect(ctx.gate.started.length).toBe(n)
    expect(waits()).toHaveLength(0)
    await proveTFA(ctx)
  })

  it('J-TFA-E1z ずらす知らせ（乱数 0）：同上 → TFA', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    setJitter(0)
    ev.shake()
    await flush()
    await proveTFA(ctx)
  })

  it.each<ImmediateKind>(['read', 'focus', 'visible'])('J-TFA-E2/E3a/E3b %s：同上 → TFA', async (kind) => {
    const ctx = await boot()
    await enterTFA(ctx)
    immediate(kind)
    await flush()
    expect(waits()).toHaveLength(0)
    await proveTFA(ctx)
  })

  it.each<[string, 'ok' | 'fail']>([
    ['J-TFA-E4a', 'ok'],
    ['J-TFA-E4b', 'fail'],
  ])('%s 既読の返事（%s）：同上 → TFA', async (_id, kind) => {
    const ctx = await boot()
    await startRead(ctx)
    await enterTFA(ctx)
    respondRead(ctx, kind)
    await flush()
    await proveTFA(ctx)
  })

  it('J-TFA-E5 起きない：待ちと読みは両立しない（X9）', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    expect(waits()).toHaveLength(0)
    await advance(J * 3)
    expect(ctx.gate.maxInflight).toBe(1)
  })

  it('J-TFA-E6 起きない：同上（X9）', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    expect(waits()).toHaveLength(0)
    await advance(RETRY_STEPS_MS[0]! * 2)
    expect(ctx.gate.maxInflight).toBe(1)
  })

  it('J-TFA-E7 読みが成功した：中身を出してから、ずらさずすぐもう 1 回読む（Q-451）→ TF', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    const n = ctx.gate.started.length
    setJitter(150)
    answerOk(ctx, B)
    await flush()
    expect(shown(), '中身を出した').toEqual(['dev'])
    expect(ctx.gate.started.length, 'ずらさず、すぐもう 1 回').toBe(n + 1)
    expect(jitterDraws.count).toBe(0)
    await proveTF(ctx, A)
  })

  it('J-TFA-E8 読みが失敗した：「もう 1 回」を消し、段を 1 つ進めて聞き直しの待ち → TB（すぐには読まない。Q-493）。待ちが切れたら、もう 1 回の分の読みが知らせより後に 1 本始まる（X3）', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    const n = ctx.gate.started.length
    // 「もう 1 回」の知らせが来た時刻。
    const notifiedAt = Date.now()
    setJitter(150)
    answerFail(ctx)
    await flush()
    expect(ctx.gate.started.length, 'すぐには読まない').toBe(n)
    expect(ctx.gate.inflight).toBe(0)
    expect(jitterDraws.count, '乱数は引かない').toBe(0)
    expect(waits(), '聞き直しの待ちが 1 本').toHaveLength(1)
    // 聞き直しの待ち（1 つ目の段＝2 秒）が切れたら、1 本だけ読む。その読みは「もう 1 回」の知らせより後に始まる。
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
    await proveTB(ctx)
    expect(ctx.gate.live()[0]!.startedAt, 'X3：聞き直しの読みは、知らせより後に始まる').toBeGreaterThan(notifiedAt)
    // 「もう 1 回」は消えている：この読みが成功したあと、続けて読まない（T0）。
    await proveTF(ctx)
  })

  it('J-TFA-E8 段が 1 つ進んでいる：失敗の聞き直しの読みがまた失敗すると、次の待ちは 2 つ目の 4 秒', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    answerFail(ctx)
    await flush()
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
    await advance(RETRY_STEPS_MS[0]!)
    expect(ctx.gate.inflight, '聞き直しの読みが始まった').toBe(1)
    answerFail(ctx)
    await flush()
    clock.waitEnd = Date.now() + RETRY_STEPS_MS[1]!
    await proveTB(ctx)
  })

  it('J-TFA-E9 片づけが始まる（a・b・c）→ TXa（読みはまだ動いている）→ もう 1 回の読みも始まらない', async () => {
    await eachHow(async (ctx) => {
      await enterTFA(ctx)
    })
  })

  it('J-TFA-E9p 起きない：E9 のあとでだけ来る（片づけの前は、もう 1 回の印は残っている）', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    await proveTFA(ctx)
  })

  it('J-TFA-E10 ほかの知らせ・タブが隠れた：何もしない → TFA', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    ev.profile()
    ev.hidden()
    await flush()
    await proveTFA(ctx)
  })

  it('J-TFA-E11f ページが凍る：読みの返事が止まる → TFA', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    ev.freeze()
    await flush()
    await proveTFA(ctx)
  })

  it('J-TFA-E11r ページが戻る：読みの返事が届きうる → TFA', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    ev.freeze()
    ev.resume()
    await flush()
    await proveTFA(ctx)
  })

  it('J-TFA-E12 起きない：もう付いている（付け直しがなく、線も 1 本）', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    expect(FakeWebSocket.instances.filter((s) => !s.closedByPage)).toHaveLength(1)
  })

  it('J-TFA-E13 既読の聞き直しのタイマーが切れた：読みには何もしない → TFA', async () => {
    const ctx = await boot()
    await prepareRetry(ctx, 50)
    await enterTFA(ctx)
    const n = ctx.gate.started.length
    await advance(50)
    expect(ctx.gate.started.length).toBe(n)
    await proveTFA(ctx)
  })
})

// ======================================================================
// TXa 片づけの途中（alive=false・待ちと読みはまだ残りうる）
// ======================================================================

// 画面を片づける書きかえの最中に出来事を起こす（test/jitterWorld.tsx の cleanupWithGap）。
// 部品の「まだあるか」の印が false になってから、useEffect の後片づけ（待ちを消す・読みを止める）が動くまでの間。
describe('TXa 片づけの途中', () => {
  // 出来事を、後始末の前に起こして、そのあと何も始まらないことを確かめる。
  async function inGap(
    prepare: (ctx: Ctx) => Promise<void>,
    event: (ctx: Ctx) => void,
    opts: { late?: boolean } = {},
  ): Promise<void> {
    const ctx = await boot()
    if (opts.late === true) {
      ctx.gate.abortRejects = false
    }
    await prepare(ctx)
    const startedBefore = ctx.gate.started.length
    let waitsInGap: number[] = []
    const result = await cleanupWithGap(ctx, {
      afterCommit: () => {
        event(ctx)
        waitsInGap = waits()
      },
    })
    expect(result.gap, '画面の片づけの途中（後始末の前）を作れた').toBe(true)
    expect(ctx.gate.started.length, '片づけの途中に来た出来事で、読みを始めない').toBe(startedBefore)
    expect(waitsInGap.length, '片づけの途中に来た出来事で、待ちを増やさない').toBeLessThanOrEqual(1)
    await proveDead(ctx)
  }

  const none = async () => {}

  it('J-TXa-E1 ずらす知らせ（乱数 1〜199）：何もしない（loadSoon は alive を見る）→ TXa', async () => {
    setJitter(J)
    await inGap(none, () => ev.shake())
  })

  it('J-TXa-E1z ずらす知らせ（乱数 0）：何もしない → TXa', async () => {
    setJitter(0)
    await inGap(none, () => ev.shake())
  })

  it.each<ImmediateKind>(['read', 'focus', 'visible'])('J-TXa-E2/E3a/E3b %s：load は alive を見て何もしない → TXa', async (kind) => {
    await inGap(none, () => immediate(kind))
  })

  it.each<[string, 'ok' | 'fail']>([
    ['J-TXa-E4a', 'ok'],
    ['J-TXa-E4b', 'fail'],
  ])('%s 既読の返事（%s）：load は alive を見て何もしない → TXa', async (_id, kind) => {
    await inGap(
      (ctx) => startRead(ctx),
      (ctx) => respondRead(ctx, kind),
    )
  })

  it('J-TXa-E5 ずらす待ちが切れた：待ちの印を空にし、load は alive を見て何もしない → TXa', async () => {
    await inGap(
      async (ctx) => {
        await enterTJ(ctx)
      },
      () => {
        vi.advanceTimersByTime(J)
      },
    )
  })

  it('J-TXa-E6 聞き直しの待ちが切れた：同上 → TXa', async () => {
    await inGap(
      async (ctx) => {
        await enterTB(ctx)
      },
      () => {
        vi.advanceTimersByTime(RETRY_STEPS_MS[0]!)
      },
    )
  })

  it('J-TXa-E7 読みが成功した：止める前に返事が届いた。中身を出す setState は外れていく部品には効かず、finally は alive を見て何もしない → TXa', async () => {
    await inGap(
      async (ctx) => {
        await enterTF(ctx)
      },
      (ctx) => answerOk(ctx, B),
      { late: true },
    )
  })

  it('J-TXa-E8 読みが失敗した：finally は alive を見て何もしない（聞き直しの待ちを置かない）→ TXa', async () => {
    await inGap(
      async (ctx) => {
        await enterTF(ctx)
      },
      (ctx) => answerFail(ctx),
      { late: true },
    )
  })

  it('J-TXa-E9 起きない：もう片づけ中（片づけの合図がもう 1 回来ても、何も増えない）', async () => {
    await inGap(none, () => {
      window.dispatchEvent(new Event('raisechat:unauthenticated'))
    })
  })

  it('J-TXa-E9p 片づけの後半（待ちを消し、読みを止める）：待ちを消し、読みを止め、もう 1 回の印を false に戻す → TXb', async () => {
    const ctx = await boot()
    await enterTFA(ctx)
    const result = await cleanupWithGap(ctx, {})
    expect(result.gap).toBe(true)
    expect(ctx.gate.started[ctx.gate.started.length - 1]!.aborted, '読みを止めた').toBe(true)
    expect(waits(), '待ちを消した').toHaveLength(0)
    expect(FakeWebSocket.instances.every((s) => s.closedByPage), '線を閉じた').toBe(true)
    await proveDead(ctx)
  })

  it('J-TXa-E10 ほかの知らせ・タブが隠れた：何もしない → TXa', async () => {
    await inGap(none, () => {
      ev.profile()
      ev.hidden()
    })
  })

  it('J-TXa-E11f ページが凍る：何もしない → TXa', async () => {
    await inGap(none, () => ev.freeze())
  })

  it('J-TXa-E11r ページが戻る：何もしない → TXa', async () => {
    await inGap(none, () => ev.resume())
  })

  it('J-TXa-E12 起きない：片づけの後半（E9p）が先に済む（付け直しの前に、前の線も読みも全部止まっている）', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    const result = await cleanupWithGap(ctx, {})
    expect(result.gap).toBe(true)
    expect(FakeWebSocket.instances.every((s) => s.closedByPage)).toBe(true)
    expect(ctx.gate.live()).toHaveLength(0)
  })

  it('J-TXa-E13 既読の聞き直しのタイマーが切れた：切れても会話の列は外れていく（読みは始まらない）→ TXa', async () => {
    await inGap(
      async (ctx) => {
        await prepareRetry(ctx, 50)
      },
      () => {
        vi.advanceTimersByTime(50)
      },
    )
  })
})

// ======================================================================
// TXb 片づけ済み（待ちを消し、読みを止めた）
// ======================================================================

describe('TXb 片づけ済み', () => {
  const REASON = '片づけの後半で知らせ・窓の見張りを外した（subscribe と addEventListener の後始末）'

  // 片づけたあとに出来事を起こして、何も始まらない・何も動かないことを確かめる。
  async function afterCleanup(prepare: (ctx: Ctx) => Promise<void>, event: (ctx: Ctx) => void, opts: { late?: boolean } = {}): Promise<void> {
    const ctx = await boot()
    if (opts.late === true) {
      ctx.gate.abortRejects = false
    }
    await prepare(ctx)
    unmountNow(ctx)
    await proveDead(ctx, () => event(ctx))
  }

  const none = async () => {}

  it('J-TXb-E1 起きない：' + REASON + '（乱数 1〜199）', async () => {
    setJitter(J)
    await afterCleanup(none, () => ev.shake())
  })

  it('J-TXb-E1z 起きない：' + REASON + '（乱数 0）', async () => {
    setJitter(0)
    await afterCleanup(none, () => ev.shake())
  })

  it.each<[string, ImmediateKind]>([
    ['J-TXb-E2', 'read'],
    ['J-TXb-E3a', 'focus'],
    ['J-TXb-E3b', 'visible'],
  ])('%s 起きない（%s）：' + REASON, async (_id, kind) => {
    await afterCleanup(none, () => immediate(kind))
  })

  it.each<[string, 'ok' | 'fail']>([
    ['J-TXb-E4a', 'ok'],
    ['J-TXb-E4b', 'fail'],
  ])('%s 既読の返事（%s）があとから届く：load は alive を見て何もしない → TXb', async (_id, kind) => {
    await afterCleanup(
      (ctx) => startRead(ctx),
      (ctx) => respondRead(ctx, kind),
    )
  })

  it('J-TXb-E5 起きない：待ちは E9p で clearTimeout した（ずらす待ちが残っていない）', async () => {
    await afterCleanup(
      async (ctx) => {
        await enterTJ(ctx)
      },
      () => {},
    )
  })

  it('J-TXb-E6 起きない：待ちは E9p で clearTimeout した（聞き直しの待ちが残っていない）', async () => {
    await afterCleanup(
      async (ctx) => {
        await enterTB(ctx)
      },
      () => {},
    )
  })

  it('J-TXb-E7 読みが成功した：止めたあとに返事が届いても、止めた印（aborted）を見て捨てる → TXb', async () => {
    await afterCleanup(
      async (ctx) => {
        await enterTF(ctx)
      },
      (ctx) => answerOk(ctx, B, ctx.gate.started[ctx.gate.started.length - 1]),
      { late: true },
    )
  })

  it('J-TXb-E8 読みが失敗した：止めた読みの失敗は捨てる（aborted）→ TXb（聞き直しの待ちも置かない）', async () => {
    await afterCleanup(
      async (ctx) => {
        await enterTF(ctx)
      },
      (ctx) => answerFail(ctx, 'server', ctx.gate.started[ctx.gate.started.length - 1]),
      { late: true },
    )
  })

  it('J-TXb-E9 起きない：もう片づけ済み（片づけの合図がもう 1 回来ても、何も起きない）', async () => {
    await afterCleanup(none, () => {
      window.dispatchEvent(new Event('raisechat:unauthenticated'))
    })
  })

  it('J-TXb-E9p 起きない：もう済んだ（後始末が 2 回動いても、何も起きない）', async () => {
    const ctx = await boot()
    unmountNow(ctx)
    ctx.view.unmount()
    await proveDead(ctx)
  })

  it('J-TXb-E10 起きない：' + REASON + '（ほかの知らせ・タブが隠れた）', async () => {
    await afterCleanup(none, () => {
      ev.profile()
      ev.hidden()
    })
  })

  it('J-TXb-E11f ページが凍る：何もしない → TXb', async () => {
    await afterCleanup(none, () => ev.freeze())
  })

  it('J-TXb-E11r ページが戻る：何もしない → TXb', async () => {
    await afterCleanup(none, () => ev.resume())
  })

  it('J-TXb-E12 付ける（StrictMode の付け直し）：待ちの印は空・もう 1 回の印は false → TF（最初の 1 回は、ずらさず今読む。同時の読みは 1 本）', async () => {
    const ctx = await boot({ strict: true, hold: true, jitter: 150 })
    // 外す前の読み（やめられた）と、付け直した読み：同時に動いているのは 1 本だけ。
    expect(ctx.gate.live(), '同時の読みは 1 本').toHaveLength(1)
    expect(ctx.gate.maxInflight, 'X1').toBe(1)
    expect(ctx.gate.live()[0]!.startedAt, '付け直した最初の 1 回は、ずらさない（時計は進めていない）').toBe(Date.now())
    expect(waits(), '待ちが残っていない').toHaveLength(0)
    expect(jitterDraws.count).toBe(0)
    answerOk(ctx, A)
    await flush()
    expect(shown()).toEqual(['random'])
    const n = ctx.gate.started.length
    await advanceKeepAlive(ctx, 10_000)
    expect(ctx.gate.started.length, 'もう 1 回の印が残っていない').toBe(n)
  })

  it('J-TXb-E13 起きない：既読の聞き直しのタイマーも後始末で消した', async () => {
    const ctx = await boot()
    await prepareRetry(ctx, 100)
    unmountNow(ctx)
    const reads = ctx.readQueue.length
    await proveDead(ctx)
    expect(ctx.readQueue.length, '片づけたあと、既読を送り直さない').toBe(reads)
  })
})

// ======================================================================
// ずらす長さの丸め（Q-422）と、本物の乱数
// ======================================================================

describe('ずらす長さの丸め（Q-422）', () => {
  // 返した値が 0 未満・NaN なら 0、200 以上なら 199。
  it.each<[string, number, number]>([
    ['負の数 -5', -5, 0],
    ['-Infinity', Number.NEGATIVE_INFINITY, 0],
    ['NaN', Number.NaN, 0],
    ['0', 0, 0],
    ['1', 1, 1],
    ['199', 199, 199],
    ['200', 200, 199],
    ['250', 250, 199],
    ['Infinity', Number.POSITIVE_INFINITY, 199],
  ])('Q-422 丸め %s（返す値 %s）→ %s ミリ秒待つ（0 なら待たずに読む）', async (_name, given, expected) => {
    const ctx = await boot()
    setJitter(given)
    const n = ctx.gate.started.length
    ev.shake()
    await flush()
    if (expected === 0) {
      expect(ctx.gate.started.length, '待たずに読む').toBe(n + 1)
      return
    }
    expect(ctx.gate.started.length).toBe(n)
    clock.waitEnd = Date.now() + expected
    await proveTJ(ctx)
  })

  it.each<[number, number]>([
    [0, 100],
    [0.5, 150],
    [0.9999, 199],
  ])('null で本物に戻す：Math.random が %f なら、Math.floor(100 ＋ Math.random() × 100) ＝ %i ミリ秒待つ（Q-584）', async (random, expected) => {
    const ctx = await boot()
    setJitter(null)
    vi.spyOn(Math, 'random').mockReturnValue(random)
    const n = ctx.gate.started.length
    ev.shake()
    await flush()
    if (expected === 0) {
      expect(ctx.gate.started.length).toBe(n + 1)
      return
    }
    expect(ctx.gate.started.length).toBe(n)
    clock.waitEnd = Date.now() + expected
    await proveTJ(ctx)
  })
})

// 8 状態のうち、出来事の欄に 1 つずつ別の理由で登場するもの（付けた直後の読み・失敗の種類・段）の、まとめの確かめ。
describe('失敗の段（2・4・8・16・30 秒。F-41「数え方」）は変えない', () => {
  it('続けて失敗すると、2 → 4 → 8 → 16 → 30 → 30 秒と間を空ける', async () => {
    const ctx = await boot()
    await enterTF(ctx)
    const expected = [...RETRY_STEPS_MS, RETRY_STEPS_MS[4]!]
    for (const [i, ms] of expected.entries()) {
      answerFail(ctx)
      await flush()
      clock.waitEnd = Date.now() + ms
      if (i < expected.length - 1) {
        const n = ctx.gate.started.length
        await advanceKeepAlive(ctx, ms - 1)
        expect(ctx.gate.started.length, `${ms} ミリ秒の前は読まない`).toBe(n)
        await advanceKeepAlive(ctx, 1)
        expect(ctx.gate.inflight).toBe(1)
      } else {
        await proveTB(ctx)
      }
    }
  })
})
