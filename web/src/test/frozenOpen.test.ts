import { setTimeout as realSleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MARK_WAIT_LIMIT_MS, freezeNow, freezeWhen, freezing } from './frozenOpen.ts'

// 偽の時計を入れる前の、本物の時刻（ナノ秒）。偽の時計は hrtime も置きかえるので、読みこんだ時点で取っておく。
const realHrtime = process.hrtime.bigint.bind(process.hrtime)

// 「印をつけ、手順の終わりで偽の時計を止め、印から数えて進める道具」（freezeWhen）の、状態 × 出来事の表
// （画面設計書 5「画面のテストの時計」）を 1 マス 1 本で確かめる。
// 本物の時間の遅れ（CI が重い）は、本物のタイマー（node:timers/promises。偽の時計に替わらない）でまねる。

afterEach(() => {
  vi.useRealTimers()
})

const fakeNow = () => vi.getMockedSystemTime()!.getTime()
// 製品が 500ms の待ちを置く形。置いた時刻を返す。
function startWait(ms: number, onFire: () => void = () => {}): number {
  setTimeout(onFire, ms)
  return fakeNow()
}

describe('入り口の確かめ', () => {
  it('Z1 偽の時計がない：理由つきで止める', async () => {
    await expect(freezeWhen(async () => {}, { timer: 500, site: 'frozenOpen.test.ts' })).rejects.toThrow(/偽の時計が入っていない/)
  })
})

describe('見張り中（まだ印がない）', () => {
  it('M1 決めた長さの待ちが置かれた：その時刻に印をつけ、手順の終わりで止める。left は印から数える（手順の残りの本物の時間を引く）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let fired = false
    let placedAt = 0
    const clock = await freezeWhen(async () => {
      // 前は本物の時間でも進む（手順が進むように）。
      await realSleep(50)
      placedAt = startWait(500, () => {
        fired = true
      })
      // 遅い CI：待ちを置いたあと、手順の残りに本物の 300ms かかった（この間も偽の時計は進む）。
      await realSleep(300)
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    const stoppedAt = fakeNow()
    expect(clock.elapsed()).toBe(stoppedAt - placedAt)
    expect(clock.elapsed()).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(clock.left(500) - 1)
    expect(fired).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(fired).toBe(true)
    clock.resume()
  })

  it('M2 ほかの長さの待ち（0ms・長さなし・499ms・501ms）では印をつけない。あとで決めた長さが置かれた時刻に印をつける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let placedAt = 0
    const clock = await freezeWhen(async () => {
      setTimeout(() => {}, 0)
      setTimeout(() => {})
      setTimeout(() => {}, 499)
      setTimeout(() => {}, 501)
      await realSleep(60)
      placedAt = startWait(500)
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    expect(fakeNow() - clock.elapsed()).toBe(placedAt)
    clock.resume()
  })

  it('M2b 同じ長さでも、決めたファイル（site）の外で置かれた待ちには印をつけない（押し離しの 0.5 秒などと見分ける）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const pending = freezeWhen(async () => {
      // このファイルで置いた 500ms。site は別のファイルなので、印をつけない。
      startWait(500)
      await realSleep(30)
    }, { timer: 500, site: 'useArmed.ts' })
    const ended = pending.then(
      () => 'returned',
      (error: Error) => error.message,
    )
    const first = await Promise.race([ended, realSleep(120).then(() => 'waiting')])
    expect(first).toBe('waiting')
    // 印がないまま待っている。テストで印をつけて終わらせる。
    freezeNow()
    expect(await ended).toBe('returned')
    vi.setTimerTickMode('interval', 20)
  })

  it('M3 window.setTimeout で置かれた待ちにも、印をつける（製品は両方を使う）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let placedAt = 0
    const clock = await freezeWhen(async () => {
      await realSleep(30)
      window.setTimeout(() => {}, 500)
      placedAt = fakeNow()
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    expect(fakeNow() - clock.elapsed()).toBe(placedAt)
    clock.resume()
  })

  it('M4 手順が先に終わり、そのあとで待ちが置かれた：その瞬間に印をつけ、見張りを外して止め、返す（届く順の入れかわり）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const before = globalThis.setTimeout
    let placedAt = 0
    const pending = freezeWhen(() => realSleep(10), { timer: 500, site: 'frozenOpen.test.ts' })
    // 手順が終わっても、印がつくまでは本物の時間でも進む（手順のあとの処理が止まらないように）。
    await realSleep(60)
    placedAt = startWait(500)
    const clock = await pending
    // 止めたあとは、テストが進めた分なので見張らない（包みを残さない）。
    expect(globalThis.setTimeout).toBe(before)
    await realSleep(60)
    expect(fakeNow()).toBe(placedAt)
    expect(clock.elapsed()).toBe(0)
    clock.resume()
  })

  it('M4b 手順が終わっても、印がつかないまま：返さずに待ち続ける。テストの終わりに理由つきで止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const pending = freezeWhen(() => realSleep(10), { timer: 500, site: 'frozenOpen.test.ts' })
    // テストが終わったあとに知らせる失敗は、ここで受ける（受けないと、だれも受け取らない失敗になる）。
    const ended = pending.then(
      () => 'returned',
      (error: Error) => error.message,
    )
    const first = await Promise.race([ended, realSleep(150).then(() => 'waiting')])
    expect(first).toBe('waiting')
    // 待っている間も、本物の時間でも進む。
    const before = fakeNow()
    await realSleep(60)
    expect(fakeNow()).toBeGreaterThan(before)
    // まだ動いている（返していない）ので、次の freezeWhen は始められない。
    await expect(freezeWhen(async () => {})).rejects.toThrow(/まだ動いている/)
    // テストの終わりの後始末が戻すと、待ちは「来ないまま、テストが終わった」で終わる（ended が受ける）。
    // 後始末どうしの順は決まっていないので、ここでは待たない。
  })

  it('M4c 手順が終わってから、本物の時間で見切りまで待っても印が来ない：テストの時間切れより先に、理由つきで止め、見張りを外す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const before = globalThis.setTimeout
    // Date.now・hrtime は偽の時計で動くので、本物の時間は、読みこんだ時点で取っておいた本物の hrtime で測る。
    const startedAt = realHrtime()
    await expect(freezeWhen(() => realSleep(10), { timer: 500, site: 'frozenOpen.test.ts' })).rejects.toThrow(
      `本物の時間で ${MARK_WAIT_LIMIT_MS}ms 待っても、印の瞬間が来なかった`,
    )
    // 見切りは、手順が終わってから本物の時間で数える（偽の時計で数えると、止めたテストで永遠に来ない）。
    expect(Number((realHrtime() - startedAt) / 1_000_000n)).toBeGreaterThanOrEqual(MARK_WAIT_LIMIT_MS)
    expect(globalThis.setTimeout).toBe(before)
    // 止めていない・次を始められる。
    const t = fakeNow()
    await realSleep(60)
    expect(fakeNow()).toBeGreaterThan(t)
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    clock.resume()
  }, MARK_WAIT_LIMIT_MS + 3000)

  it('M4d 見切りより前に印が来た：見切りは消え、あとで落とさない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const pending = freezeWhen(() => realSleep(10), { timer: 500, site: 'frozenOpen.test.ts' })
    await realSleep(60)
    startWait(500)
    const clock = await pending
    // 見切りの時刻をこえても、何も起きない（止めたまま）。
    await realSleep(MARK_WAIT_LIMIT_MS + 100)
    expect(clock.elapsed()).toBe(0)
    clock.resume()
  }, MARK_WAIT_LIMIT_MS + 3000)

  it('M5 印がつく前に手順が失敗した：その失敗を返し、見張りを外す。時計は本物の時間でも進むまま', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const before = globalThis.setTimeout
    await expect(
      freezeWhen(async () => {
        throw new Error('開けなかった')
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow('開けなかった')
    expect(globalThis.setTimeout).toBe(before)
    const t = fakeNow()
    await realSleep(100)
    expect(fakeNow()).toBeGreaterThan(t)
    // 失敗のあとは、次の freezeWhen を始められる。
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    clock.resume()
  })

  it('M6 見張りの間に偽の時計が外され、そのあと待ちが置かれた：手順が終わってから、理由つきで止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await expect(
      freezeWhen(async () => {
        vi.useRealTimers()
        freezeNow()
        await realSleep(10)
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow(/偽の時計が外されていた/)
  })

  it('M6b 見張りの間に偽の時計が外され、印は来ない：印を待たずに、手順が終わったところで「外されていた」の理由で止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const startedAt = realHrtime()
    await expect(
      freezeWhen(async () => {
        vi.useRealTimers()
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow(/偽の時計が外されていた/)
    // 見切り（2 秒）まで待たない。
    expect(Number((realHrtime() - startedAt) / 1_000_000n)).toBeLessThan(MARK_WAIT_LIMIT_MS)
  })

  it('M6c 手順のあとで印を待っている間に偽の時計が外され、そのあと freezeNow：理由つきで止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const pending = freezeWhen(() => realSleep(10))
    await realSleep(60)
    vi.useRealTimers()
    freezeNow()
    await expect(pending).rejects.toThrow(/偽の時計が外されていた/)
  })

  it('M7 見張りの間に偽の時計が外された：そのあと、外したあとの本物の setTimeout を、古い偽物に戻さない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let afterReal: typeof setTimeout | undefined
    await expect(
      freezeWhen(async () => {
        vi.useRealTimers()
        afterReal = globalThis.setTimeout
        freezeNow()
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow(/偽の時計が外されていた/)
    expect(globalThis.setTimeout).toBe(afterReal)
    expect(vi.isFakeTimers()).toBe(false)
  })
})

describe('偽の時計の入れ直し', () => {
  it('M8 印のあと、手順の中で偽の時計を入れ直した：別の時計の時刻を比べないよう、理由つきで止め、時計は止めない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await expect(
      freezeWhen(async () => {
        startWait(500)
        vi.useFakeTimers({ shouldAdvanceTime: true })
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow(/入れ直された/)
    const t = fakeNow()
    await realSleep(60)
    expect(fakeNow()).toBeGreaterThan(t)
  })

  it('M8b 印の前に入れ直した（freezeNow だけの形でも）：理由つきで止める（入れ直した時計には見張りが入っていない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await expect(
      freezeWhen(async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        freezeNow()
      }),
    ).rejects.toThrow(/入れ直された/)
  })

  it('M8d 手順の中で入れ直し、印は来ない（入れ直した時計には見張りがない）：印を待たずに、入れ直しの理由で止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await expect(
      freezeWhen(async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow(/入れ直された/)
  })

  it('M8c 手順のあとで印を待っている間に入れ直し、そのあと freezeNow：理由つきで止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const pending = freezeWhen(() => realSleep(10))
    await realSleep(60)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    freezeNow()
    await expect(pending).rejects.toThrow(/入れ直された/)
  })
})

describe('印あり・手順の途中', () => {
  it('P1 印のあとの手順で、偽の時計の 1ms 以上の待ちと、聞き直し（setInterval）が流れる（読み込みの途中で止まらない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let ticks = 0
    const clock = await freezeWhen(async () => {
      startWait(500)
      // 読み込みの 50ms の待ち。印の瞬間に止めていたら、ここで止まって時間切れになる。
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
      // waitFor の聞き直しと同じ形（50ms ごと）。
      await new Promise<void>((resolve) => {
        const id = setInterval(() => {
          ticks++
          if (ticks === 2) {
            clearInterval(id)
            resolve()
          }
        }, 50)
      })
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    expect(ticks).toBe(2)
    expect(clock.elapsed()).toBeGreaterThanOrEqual(150)
    clock.resume()
  }, 3000)

  it('P2 印のあとに freezeNow を呼んだ：数え始めは最初の印のまま。見張りは手順の間だけ入り、手順が終わったら外す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let firstAt = 0
    let watchedAfterMark: typeof setTimeout | undefined
    const before = globalThis.setTimeout
    const clock = await freezeWhen(async () => {
      firstAt = startWait(500)
      watchedAfterMark = globalThis.setTimeout
      await vi.advanceTimersByTimeAsync(7)
      freezeNow()
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    // 手順の途中は、2 つ目を見るために見張りが入ったまま。
    expect(watchedAfterMark).not.toBe(before)
    // 手順が終わったら外れる。止めたあとにテストが進めて置かれる同じ長さの待ちは、見ない。
    expect(globalThis.setTimeout).toBe(before)
    expect(fakeNow() - clock.elapsed()).toBe(firstAt)
    expect(clock.elapsed()).toBeGreaterThanOrEqual(7)
    clock.resume()
  })

  it('P2b 手順の間に、同じファイルで同じ長さの待ちが 2 つ置かれた：どちらから数えるか分からないので、理由つきで落とし、時計は止めない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const before = globalThis.setTimeout
    await expect(
      freezeWhen(async () => {
        startWait(500)
        await vi.advanceTimersByTimeAsync(7)
        startWait(500)
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow('2 つ以上置かれた')
    expect(globalThis.setTimeout).toBe(before)
    const at = fakeNow()
    await realSleep(100)
    expect(fakeNow()).toBeGreaterThan(at)
  })

  it('P2c 止めたあとに、テストが進めて同じ長さの待ちがまた置かれた：落とさず、数え始めも変えない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let firstAt = 0
    const clock = await freezeWhen(async () => {
      firstAt = startWait(500)
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    startWait(500)
    await vi.advanceTimersByTimeAsync(3)
    expect(fakeNow() - clock.elapsed()).toBe(firstAt)
    clock.resume()
  })

  it('P3 印のあとに手順が失敗した：その失敗を返し、時計は本物の時間でも進むまま（止めない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await expect(
      freezeWhen(async () => {
        startWait(500)
        await realSleep(10)
        throw new Error('途中で失敗')
      }, { timer: 500, site: 'frozenOpen.test.ts' }),
    ).rejects.toThrow('途中で失敗')
    const before = fakeNow()
    await realSleep(100)
    expect(fakeNow()).toBeGreaterThan(before)
  })

  it('P4 印のあと、手順の中で偽の時計が外された：手順が終わってから、理由つきで止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await expect(
      freezeWhen(async () => {
        freezeNow()
        vi.useRealTimers()
      }),
    ).rejects.toThrow(/偽の時計が外されていた/)
  })
})

describe('止めた（手順が終わった）', () => {
  it('S1 止めたあとは、本物の時間では進まない。0ms の待ちも、テストが進めるまで流れない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let zero = false
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    const stoppedAt = fakeNow()
    setTimeout(() => {
      zero = true
    }, 0)
    await realSleep(60)
    expect(fakeNow()).toBe(stoppedAt)
    expect(zero).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(zero).toBe(true)
    clock.resume()
  })

  it('S2 left：残りを返す。境目の 1ms 前に戻れない（止める前にこえた）ときは、理由つきで投げる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(clock.elapsed()).toBe(100)
    expect(clock.left(102)).toBe(2)
    // 残り 1ms：境目の 1ms 前は「いま」なので、まだ見られる。
    expect(clock.left(101)).toBe(1)
    expect(() => clock.left(100)).toThrow(/100ms 進んだ（境目 100ms の 1ms 前に戻れない/)
    expect(() => clock.left(50)).toThrow(/境目 50ms/)
    // テストが進めた分も、elapsed に入る。
    await vi.advanceTimersByTimeAsync(5)
    expect(clock.elapsed()).toBe(105)
    clock.resume()
  })

  it('S3 止めている間に、テストが偽の時計を外した：resume は何もしない（落ちない）。elapsed は理由つきで投げる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    vi.useRealTimers()
    await realSleep(20)
    expect(() => clock.resume()).not.toThrow()
    expect(() => clock.elapsed()).toThrow(/偽の時計が入っていない/)
  })

  it('S5 止めたあとに、テストが偽の時計を入れ直した：elapsed・left は理由つきで投げる（前の時計の印と、新しい時計の時刻を比べない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    expect(clock.elapsed()).toBe(0)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    expect(() => clock.elapsed()).toThrow(/入れ直された/)
    expect(() => clock.left(500)).toThrow(/入れ直された/)
    clock.resume()
  })

  it('S4 止めている（resume していない）のに次の freezeWhen を始めた：理由つきで止める。戻したあとなら始められる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const first = await freezeWhen(async () => {
      freezeNow()
    })
    await expect(freezeWhen(async () => {})).rejects.toThrow(/まだ動いている/)
    first.resume()
    const second = await freezeWhen(async () => {
      freezeNow()
    })
    second.resume()
  })
})

describe('止めたまま操作する（run）', () => {
  it('U1 run の間は 0ms の待ちが流れる（操作が止まらない）。時計は進まず、1ms 以上の待ちも流れない。終わったら係も止まる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    const stoppedAt = fakeNow()
    let oneMs = false
    setTimeout(() => {
      oneMs = true
    }, 1)
    const got = await clock.run(async () => {
      // 0ms の待ち（user-event の押しの間・React の後片づけなど）。
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await realSleep(30)
      return 'done'
    })
    expect(got).toBe('done')
    expect(fakeNow()).toBe(stoppedAt)
    expect(oneMs).toBe(false)
    // run が終わったあとは、0ms の待ちも流れない（係は止まった）。
    let zero = false
    setTimeout(() => {
      zero = true
    }, 0)
    await realSleep(30)
    expect(zero).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(oneMs).toBe(true)
    expect(zero).toBe(true)
    clock.resume()
  })

  it('U2 run の中の操作が失敗した：その失敗を返し、係は止まる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    await expect(
      clock.run(async () => {
        throw new Error('押せなかった')
      }),
    ).rejects.toThrow('押せなかった')
    let zero = false
    setTimeout(() => {
      zero = true
    }, 0)
    await realSleep(30)
    expect(zero).toBe(false)
    clock.resume()
  })

  it('U4 run の途中で resume した：そのあとは本物の時間でも進む。操作はそのまま終わる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    const got = await clock.run(async () => {
      clock.resume()
      const t = fakeNow()
      await realSleep(60)
      // 戻したので、本物の時間で進む。
      expect(fakeNow()).toBeGreaterThan(t)
      return 'done'
    })
    expect(got).toBe('done')
  })

  it('U5 run の途中で偽の時計が外された：係は止まる（外したあとの本物のタイマーにさわらない）。操作はそのまま終わる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    const advance = vi.spyOn(vi, 'advanceTimersByTime')
    const got = await clock.run(async () => {
      vi.useRealTimers()
      const calls = advance.mock.calls.length
      await realSleep(30)
      // 外したあとは、係が 0ms の進めを呼ばない。
      expect(advance.mock.calls.length).toBe(calls)
      return 'done'
    })
    advance.mockRestore()
    expect(got).toBe('done')
    expect(() => clock.resume()).not.toThrow()
  })

  it('U3 resume のあとの run：理由つきで投げる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    clock.resume()
    await expect(clock.run(async () => {})).rejects.toThrow(/resume のあとに run/)
  })
})

describe('戻した（resume のあと）', () => {
  it('R1 resume：本物の時間でも進むに戻る。2 回目の resume は何もしない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    const stopped = clock.elapsed()
    await realSleep(60)
    expect(clock.elapsed()).toBe(stopped)
    clock.resume()
    await realSleep(100)
    expect(clock.elapsed()).toBeGreaterThan(stopped)
    expect(() => clock.resume()).not.toThrow()
  })

  it('R2 resume のあとに、待ちが置かれても・freezeNow を呼んでも、止め直さない。見張りは外れている', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const before = globalThis.setTimeout
    const clock = await freezeWhen(async () => {
      freezeNow()
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    clock.resume()
    expect(globalThis.setTimeout).toBe(before)
    startWait(500)
    freezeNow()
    const t = fakeNow()
    await realSleep(100)
    expect(fakeNow()).toBeGreaterThan(t)
  })

  it('R3 resume のあとに、テストが偽の時計を外した：道具は何もしない（本物の setTimeout にさわらない。resume をまた呼んでも落ちない）', async () => {
    const realTimer = globalThis.setTimeout
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    clock.resume()
    vi.useRealTimers()
    expect(globalThis.setTimeout).toBe(realTimer)
    expect(() => clock.resume()).not.toThrow()
    expect(globalThis.setTimeout).toBe(realTimer)
  })
})

describe('freezeNow・freezing', () => {
  it('C1 手順の中で freezeNow：その時刻に印をつけ、手順の終わりで止める。timer がなくてよい', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let fired = false
    let markedAt = 0
    const clock = await freezeWhen(async () => {
      await realSleep(50)
      freezeNow()
      markedAt = startWait(2000, () => {
        fired = true
      })
      await realSleep(200)
    })
    const stoppedAt = fakeNow()
    expect(stoppedAt).toBeGreaterThan(markedAt)
    expect(clock.elapsed()).toBe(stoppedAt - markedAt)
    await vi.advanceTimersByTimeAsync(clock.left(2000) - 1)
    expect(fired).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(fired).toBe(true)
    clock.resume()
  })

  it('C2 freezeWhen の外（始める前・戻したあと）の freezeNow は、何もしない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    freezeNow()
    const before = fakeNow()
    await realSleep(60)
    expect(fakeNow()).toBeGreaterThan(before)
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    clock.resume()
    freezeNow()
    const after = fakeNow()
    await realSleep(60)
    expect(fakeNow()).toBeGreaterThan(after)
  })

  it('C3 手順が先に終わり、そのあとで freezeNow が呼ばれた：その瞬間に印をつけて止め、返す（偽のサーバーの頼みがあとから届いた）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let calledAt = 0
    const pending = freezeWhen(() => realSleep(10))
    await realSleep(60)
    freezeNow()
    calledAt = fakeNow()
    const clock = await pending
    await realSleep(60)
    expect(fakeNow()).toBe(calledAt)
    expect(clock.elapsed()).toBe(0)
    clock.resume()
  })

  it('C4 freezing で包んだ関数：呼ばれた瞬間に印をつけ、引数と返り値はそのまま。freezeWhen の外では、ただ呼ぶだけ', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const add = freezing((a: number, b: number) => a + b)
    let got = 0
    let calledAt = 0
    const clock = await freezeWhen(async () => {
      await realSleep(30)
      got = add(2, 3)
      calledAt = fakeNow()
      await realSleep(60)
    })
    expect(got).toBe(5)
    expect(fakeNow() - clock.elapsed()).toBe(calledAt)
    clock.resume()
    expect(add(1, 1)).toBe(2)
  })

  it('C5 freezeNow のあとに決めた長さの待ち：数え始めは freezeNow の印', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let calledAt = 0
    const clock = await freezeWhen(async () => {
      freezeNow()
      calledAt = fakeNow()
      await realSleep(30)
      startWait(500)
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    expect(fakeNow() - clock.elapsed()).toBe(calledAt)
    clock.resume()
  })

  it('C7 止めたあとに freezeNow・freezing の関数が呼ばれた：何もしない（数え始めを変えない・止めたまま）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const reply = freezing(() => 'ok')
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    const start = fakeNow() - clock.elapsed()
    await vi.advanceTimersByTimeAsync(5)
    freezeNow()
    expect(reply()).toBe('ok')
    expect(fakeNow() - clock.elapsed()).toBe(start)
    const t = fakeNow()
    await realSleep(60)
    expect(fakeNow()).toBe(t)
    clock.resume()
  })

  it('C6 決めた長さの待ちのあとに freezeNow：数え始めは待ちを置いた時刻', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let placedAt = 0
    const clock = await freezeWhen(async () => {
      placedAt = startWait(500)
      await realSleep(30)
      freezeNow()
    }, { timer: 500, site: 'frozenOpen.test.ts' })
    expect(fakeNow() - clock.elapsed()).toBe(placedAt)
    clock.resume()
  })
})

describe('テストの終わり', () => {
  // T1・T1b・T1c・T1d で resume を呼ばずに終わり、T2 で、前のテストの止めたまま・見張りが残っていないことを見る（順に動く）。
  let realBefore: typeof setTimeout | undefined
  // 終わらない手順（テストが時間切れで終わったときと同じ形。テストは手順の結果を待たずに終わる）。
  const never = () => new Promise<void>(() => {})
  it('T1 止めたまま、resume を呼ばずにテストが終わる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await freezeWhen(async () => {
      freezeNow()
    })
  })

  it('T1b 印がつかないまま（見張りの包みが入ったまま）テストが終わる', async () => {
    // 偽の時計を入れる前の setTimeout を覚えておく（後始末で、偽の時計を外したあとにこれへ戻っているかを T2 で見る）。
    realBefore = globalThis.setTimeout
    vi.useFakeTimers({ shouldAdvanceTime: true })
    // 結果は受けておく（だれも受け取らない失敗にしない）。
    void freezeWhen(() => realSleep(5), { timer: 500, site: 'frozenOpen.test.ts' }).catch(() => {})
    await realSleep(20)
    expect(globalThis.setTimeout).not.toBe(realBefore)
  })

  it('T1c 印がついたあと、手順の途中（見張りの包みが入ったまま）でテストが終わる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    void freezeWhen(async () => {
      startWait(500)
      await never()
    }, { timer: 500, site: 'frozenOpen.test.ts' }).catch(() => {})
    await realSleep(20)
    expect(globalThis.setTimeout).not.toBe(realBefore)
  })

  it('T1d 見張り中（印がない・手順の途中）でテストが終わる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    void freezeWhen(() => never(), { timer: 500, site: 'frozenOpen.test.ts' }).catch(() => {})
    await realSleep(20)
    expect(globalThis.setTimeout).not.toBe(realBefore)
  })

  it('T2 前のテストの止めたまま・見張りは残らない（setTimeout は本物に戻り、次の freezeWhen を始められる）', async () => {
    expect(globalThis.setTimeout).toBe(realBefore)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(async () => {
      freezeNow()
    })
    clock.resume()
  })
})
