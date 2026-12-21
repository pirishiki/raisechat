import { onTestFinished, vi } from 'vitest'

// 「製品がある待ちを始めた瞬間から数えて、ちょうど何 ms のときにどうなるか」を確かめるための、偽の時計の道具
// （L-73・Q-557・Q-562・Q-563。決まりは画面設計書 5「画面のテストの時計」）。
// 最初は「確かめが開いた瞬間」のために作ったので、ファイルの名前が frozenOpen になっている。
//
// なぜ要るか：
//   画面を開く手順（findBy・waitFor・user-event の押し）は、偽の時計が本物の時間でも進む設定
//   （vi.useFakeTimers({ shouldAdvanceTime: true })）でないと進まない。ところがこの設定のままだと、
//   手順にかかった本物の時間の分だけ、偽の時計も進んでしまう。
//   「開いてから 0.5 秒未満の押しは受けない」（U-05 ②・Q-316）や「3 秒たったら目立たせを外す」のように、
//   ある瞬間からの時間を確かめるテストは、手順が遅い（CI が重い）と、確かめる前に境目をこえてしまい、まちがって落ちる。
//
// しくみ（印をつける → 手順の終わりで止める → 印から数えて進める）：
//   ① 印：数え始める瞬間の偽の時刻を覚える。瞬間の知らせは 2 つ。
//      ・timer・site：製品が、決めたファイル（site）の中で、決めた長さ（timer の ms）の待ち（setTimeout）を置いた瞬間（Q-563）。
//        境目を見るテストはこれを使う。
//        製品が数え始めた時刻そのものなので、画面の変化や返事の届き方（act の外の useEffect など）に左右されない。
//      ・freezeNow・freezing：テストが決めた瞬間（偽のサーバーが頼みを受けた瞬間など）。境目を見ないテスト
//        （回数で見る・期限の時刻から数える）が、時計を止めるために使う。
//   ② 止める：手順（act）が終わったところで、偽の時計を「手で進める」に切りかえる。印のあとも手順の残り
//      （読み込みの 1ms 以上の待ち・waitFor の聞き直し・user-event の待ち）は、本物の時間でも進むまま動く（Q-562）。
//   ③ 数える：印から止めるまでに本物の時間で進んだ分は clock.elapsed() に入っている。境目までは clock.left(境目) で進める。
//      止める前に境目の 1ms 前をこえていたら（手順が遅すぎる）、left が理由つきで投げる（黙って通らない）。
//
// 前提：止めたあとは、テストが偽の時計を進めるまで、偽の時計の待ちは 0ms のものも流れない。
//   止めたあとに待つ操作（waitFor・findBy・user-event）をするときは、その前に resume を呼ぶ。
//   止めたまま画面を操作したいとき（印のあとの操作に本物の時間がかかると、境目をこえてしまうとき）だけ、
//   clock.run(操作) を使う。run の間は 0ms の待ちだけ流し（本物のタイマーで、偽の時計を 0ms だけ進める係）、時計は進めない。
//   run の中の操作が偽の時計の 1ms 以上の待ちを待つと、そこで止まって時間切れになる（0ms の待ちと DOM の変化だけで終わる操作にかぎる）。
//   vi.useFakeTimers({ shouldAdvanceTime: true })（advanceTimeDelta を変えない）のテストでだけ使う（resume が既定の 20ms ごとに戻すため）。
//
// 黙って通らないための確かめ（どれも理由つきで落とす。画面設計書 5 の T5・T10）：
//   ・手順の間に、site の中で同じ長さの待ちが 2 つ置かれた（どちらから数えるか分からない）。
//   ・手順が終わってから本物の時間で MARK_WAIT_LIMIT_MS 待っても、印が来ない（テストの時間切れでは理由が見えない）。
//   ・手順の中・印を待つ間・止めたあとに、偽の時計を外した・入れ直した（印の時刻と今の時刻が別の時計になる）。
//   見張りは、手順の間と、手順のあとで印を待つ間だけ入れ、止めるときに外す。
//
// 使い方：
//   vi.useFakeTimers({ shouldAdvanceTime: true })
//   const clock = await freezeWhen(() => openOv(ov), { timer: ARM_MS, site: 'useArmed.ts' })
//   await vi.advanceTimersByTimeAsync(clock.left(ARM_MS) - 1)   // ここからは、テストが進めた分だけ進む
//   fireEvent.click(...)                                         // 押した瞬間に「受ける・受けない」が決まる
//   clock.resume()                                               // 結果を待つ（waitFor）前に、本物の時間でも進むに戻す

export type FrozenClock = {
  // 印の時刻から、偽の時計が進んだ量（ms）。止めるまでに本物の時間で進んだ分と、止めたあとにテストが進めた分。
  elapsed: () => number
  // 印から ms たつまでの残り（ms - elapsed）。境目の 1ms 前に進められない（残りが 1ms 未満）ときは、理由つきで投げる。
  left: (ms: number) => number
  // 止めたまま操作する。操作の間だけ 0ms の待ちを流す（時計は進めない）。resume のあとは使えない（理由つきで投げる）。
  run: <T>(operation: () => Promise<T>) => Promise<T>
  // 本物の時間でも進むに戻す（20ms ごとに 20ms。shouldAdvanceTime と同じ）。2 回目からは何もしない。
  resume: () => void
}

// 渡さない（{}）ときは、freezeNow だけで印をつける。
export type FreezeOptions =
  | { timer?: undefined; site?: undefined }
  | {
      // この長さ（ms）の待ちを、
      timer: number
      // このファイル（呼び出しの記録＝stack に出る名前。例 'useArmed.ts'）の中で製品が初めて置いた瞬間に、印をつける。
      // 同じ長さの待ちは、ほかの部品も置く（0.5 秒は長押し・押し離しの待ちも使う）ので、長さだけでは見分けない。
      site: string
    }

// 偽の時計を入れる前の、本物のタイマー（このファイルを読みこんだ時点のもの）。run の係と、印を待つ見切りが使う。
const realSetTimeout = globalThis.setTimeout

// 手順が終わってから印を待つ上限（本物の ms）。テストの時間切れ（既定 5 秒）より短くし、理由の文を見せる。
// 印は、手順が終わった直後（偽のサーバーが頼みを受ける・useEffect が待ちを置く）に来るので、ふつうは数 ms で済む。
export const MARK_WAIT_LIMIT_MS = 2000

const noFakeClock = 'freezeWhen：偽の時計が入っていない（先に vi.useFakeTimers({ shouldAdvanceTime: true }) を呼ぶ）'
const clockSwappedMessage =
  'freezeWhen：偽の時計が入れ直された・別の道具が setTimeout を包んだ（印の時刻と今の時刻が別の時計のものになる。手順の中・印を待つ間・止めたあとに vi.useFakeTimers や setJitter を呼ばない）'
const clockLostMessage = 'freezeWhen：印をつける・止める瞬間に、偽の時計が外されていた（手順の中で vi.useRealTimers を呼ばない）'

function fakeNow(): number {
  const now = vi.getMockedSystemTime()
  if (now === null) {
    throw new Error(noFakeClock)
  }
  return now.getTime()
}

// 今動いている freezeWhen の「ここで印をつける」（なければ null）。freezeNow から呼ぶ。同時に動かせる freezeWhen は 1 つ。
let activeMark: (() => void) | null = null

// 今動いている freezeWhen の手順の中で呼ぶと、その瞬間の時刻に印をつける（2 回目からは何もしない）。
// freezeWhen の外（始める前・戻したあと）では何もしない（偽のサーバーの返事は、戻したあとも何度も呼ばれるため）。
// 一度も印がつかなければ、freezeWhen が「来ないまま」で止めるので、呼び忘れは黙って通らない。
export function freezeNow(): void {
  activeMark?.()
}

// 関数を包んで、呼ばれた瞬間に freezeNow を呼ぶ形にする（偽のサーバーの返事の部品に使う）。中身はそのまま呼ぶ。
export function freezing<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args: A) => {
    freezeNow()
    return fn(...args)
  }
}

// setTimeout を見張る。製品は setTimeout と window.setTimeout の両方を使うが、テストの jsdom では window が
// globalThis と同じなので、globalThis の 1 つを包めば両方に効く（道具のテスト M3 で確かめた）。
// 包みを外すのは、まだ自分の包みが入っているときだけ（テストが偽の時計を外した・入れ直したあとに、古い偽物を戻さない）。
// 型は、包むのに要る形（呼べる・同じ引数を渡せる）だけにする（Node と DOM の setTimeout の型が違うため）。
type SetTimeoutFn = (handler: unknown, timeout?: number, ...args: unknown[]) => unknown
type TimerOwner = { setTimeout: SetTimeoutFn }
function watchTimers(ms: number, site: string, onMatch: () => void): () => void {
  const owner = globalThis as unknown as TimerOwner
  const original = owner.setTimeout
  const wrapper: SetTimeoutFn = (handler, timeout, ...args) => {
    // 置いた瞬間（この呼び出しの中）が、製品が数え始めた時刻。長さが合うときだけ、どのファイルから置いたかを見る。
    if (timeout === ms && (new Error().stack ?? '').includes(site)) {
      onMatch()
    }
    return original(handler, timeout, ...args)
  }
  owner.setTimeout = wrapper
  let watching = true
  return () => {
    if (watching && owner.setTimeout === wrapper) {
      owner.setTimeout = original
    }
    watching = false
  }
}

// act を動かし、options.site のファイルの中で options.timer の長さの待ちを製品が初めて置いた瞬間か、act の中で freezeNow が初めて呼ばれた瞬間に
// 印をつける。act が終わったら（印がまだなら、印がついたら）偽の時計を止めて、時計を返す。
export async function freezeWhen(act: () => Promise<unknown>, options: FreezeOptions = {}): Promise<FrozenClock> {
  if (!vi.isFakeTimers()) {
    throw new Error(noFakeClock)
  }
  if (activeMark !== null) {
    // 印がどちらのものか分からなくなる。
    throw new Error('freezeWhen：前の freezeWhen がまだ動いている（resume してから次を始める）')
  }

  // 印の時刻（数え始め）。最初の 1 回だけ。
  let markedAt: number | null = null
  let resumed = false
  // 印をつける瞬間に、テストが偽の時計を外していた（vi.useRealTimers）。手順が終わったら、理由つきで止める。
  let clockLost = false
  let unwatch: () => void = () => {}

  // 印がついた（または印をつけられないと分かった・戻した）ことの知らせ。手順が先に終わったとき、これを待つ。
  let settled: () => void = () => {}
  const settledOnce = new Promise<void>((resolve) => {
    settled = resolve
  })

  // 手順の間に、site の中で同じ長さの待ちが 2 つ目も置かれた。どちらから数えるか分からないので、手順が終わったら理由つきで止める
  // （同じファイルに同じ長さの別の待ちがある所＝SearchPane・UnreadProvider・MessagePane の 2 秒で、テストの手順が両方を起こしたとき）。
  let ambiguous = false
  // 最初の印が、待ちの見張りから来たか。
  let markedByTimer = false
  // 手順が終わったか。終わったあとに印がついたら、その場で止めるので、2 つ目は見ない。
  let actDone = false

  // 今の時刻に印をつける。初めての 1 回だけ（そのあとは、数え始めを変えない）。
  // fromTimer：待ちの見張りから来たか（freezeNow は 2 回目から何もしない決まりなので、2 つ目と数えない）。
  const mark = (fromTimer = false) => {
    if (resumed || clockLost) {
      return
    }
    if (markedAt !== null) {
      // 2 つ目。見張りは手順の間だけ入っているので、ここに来るのは手順の中で置かれたとき。
      // 最初の印も待ちから来たときだけ、どちらの待ちから数えるか分からない（freezeNow が先なら、数え始めはテストが決めた瞬間）。
      if (fromTimer && markedByTimer) {
        ambiguous = true
      }
      return
    }
    markedByTimer = fromTimer
    // 手順が終わってから印がついたら、そこで止めるので、見張りは要らない。手順の途中なら、2 つ目を見るために見張りを続ける。
    if (actDone) {
      unwatch()
    }
    if (!vi.isFakeTimers()) {
      // 時計がない。ここで投げると、だれも受け取らない所で落ちるので、手順が終わってから知らせる。
      clockLost = true
    } else {
      markedAt = fakeNow()
    }
    settled()
  }

  // 始めたときの偽の時計の setTimeout と、見張りの包み。止める前に、どちらかのままかを見る
  // （手順の中で vi.useFakeTimers を呼び直すと、別の時計に替わり、印の時刻と今の時刻が別の時計のものになって、elapsed が黙ってずれる）。
  const startTimer: unknown = globalThis.setTimeout
  if (options.timer !== undefined) {
    unwatch = watchTimers(options.timer, options.site, () => mark(true))
  }
  const watchedTimer: unknown = globalThis.setTimeout
  const clockSwapped = () => globalThis.setTimeout !== startTimer && globalThis.setTimeout !== watchedTimer
  const markNow = () => mark()
  activeMark = markNow

  const resume = () => {
    if (resumed) {
      return
    }
    resumed = true
    unwatch()
    // 手順のあとで印を待っていたら、待ちを終わらせる（テストが時間切れで終わったときなど）。
    settled()
    if (activeMark === markNow) {
      activeMark = null
    }
    if (vi.isFakeTimers()) {
      vi.setTimerTickMode('interval', 20)
    }
  }
  // テストが resume を呼ばずに終わっても（時間切れで終わったときも）、止めたまま・見張りを次のテストに持ちこさない。
  onTestFinished(resume)

  try {
    await act()
  } catch (error) {
    resume()
    throw error
  }
  actDone = true
  if (!vi.isFakeTimers()) {
    // 手順の中で外された。外した時計には見張りも残らないので、待っても印は来ない。ここで理由つきで止める。
    resume()
    throw new Error(clockLostMessage)
  }
  if (clockSwapped()) {
    // 入れ直した時計には見張りが入っていないので、待っても印は来ない。ここで理由つきで止める。
    resume()
    throw new Error(clockSwappedMessage)
  }
  // 手順が終わった。ここから先に置かれる同じ長さの待ちは、テストが時計を進めた結果なので、見張りを外す。
  if (markedAt !== null) {
    unwatch()
  }
  if (markedAt === null && !clockLost) {
    // 手順が、その瞬間より先に終わった（偽のサーバーが頼みを受ける前に、画面の確かめが済んだ、など）。
    // 届く順はいつも同じとは限らないので、ここで落とさず、その瞬間が来るまで待つ。
    // 待っている間も、本物の時間でも進むまま（手順のあとの処理が止まらないように）。
    // 来ないときは、テストの時間切れ（既定 5 秒）より先に、本物の時計の見切りで理由つきで落とす（時間切れだけでは理由が見えない）。
    // 見切りは消さない（印が先に来たあとに切れても、もうだれも待っていないので、何も起きない）。
    let gaveUp = false
    await Promise.race([
      settledOnce,
      new Promise<void>((resolve) => {
        realSetTimeout(() => {
          gaveUp = true
          resolve()
        }, MARK_WAIT_LIMIT_MS)
      }),
    ])
    if (gaveUp && markedAt === null && !clockLost && !resumed) {
      resume()
      throw new Error(
        `freezeWhen：手順が終わってから本物の時間で ${MARK_WAIT_LIMIT_MS}ms 待っても、印の瞬間が来なかった（その長さの待ちがそのファイルで置かれない・freezeNow が呼ばれない）`,
      )
    }
  }
  if (clockLost || (markedAt !== null && !vi.isFakeTimers())) {
    resume()
    throw new Error(clockLostMessage)
  }
  if (markedAt === null) {
    // 待っている間に、テストが終わって戻した。
    throw new Error('freezeWhen：印の瞬間が来ないまま、テストが終わった（その長さの待ちが置かれない・freezeNow が呼ばれない）')
  }
  if (clockSwapped()) {
    // 手順のあとで印を待っている間に入れ直された。
    resume()
    throw new Error(clockSwappedMessage)
  }
  if (ambiguous) {
    resume()
    throw new Error(
      `freezeWhen：手順の間に、${options.site ?? ''} の中で ${options.timer ?? ''}ms の待ちが 2 つ以上置かれた（どちらから数えるか分からない。手順を、ねらった待ちだけが置かれる形にする）`,
    )
  }
  // ここで止める。ここから先は、テストが進めた分だけ進む。
  vi.setTimerTickMode('manual')
  const at: number = markedAt
  const elapsed = () => {
    // 止めたあとに入れ直されたら、印（前の時計）と今（新しい時計）を比べることになるので、理由つきで投げる。
    if (vi.isFakeTimers() && clockSwapped()) {
      throw new Error(clockSwappedMessage)
    }
    return fakeNow() - at
  }
  return {
    elapsed,
    left: (ms: number) => {
      const passed = elapsed()
      if (ms - passed < 1) {
        // 手順が遅すぎて（CI が重いなど）、止める前に境目の 1ms 前をこえた。境目の前後を見られない。
        throw new Error(
          `freezeWhen：印から止めるまでに、偽の時計で ${passed}ms 進んだ（境目 ${ms}ms の 1ms 前に戻れない。印のあとの手順を短くする）`,
        )
      }
      return ms - passed
    },
    run: async <T>(operation: () => Promise<T>): Promise<T> => {
      if (resumed) {
        throw new Error('freezeWhen：resume のあとに run を呼んだ（もう止めていない）')
      }
      // 0ms の待ちだけ流す係。advanceTimersByTime(0) は「今の時刻までの待ち」だけを流し、時計は進めない。
      // 操作が終わったら、次の 1 回で止まる。偽の時計が外されたら止まる（外したあとに呼ぶと、偽の時計がないと投げるため）。
      // 途中で resume されても動き続けるが、時計は本物の時間で進む形に戻っているので、0ms の待ちを流しても結果は変わらない。
      let running = true
      const tick = () => {
        if (!running || !vi.isFakeTimers()) {
          return
        }
        vi.advanceTimersByTime(0)
        realSetTimeout(tick, 1)
      }
      realSetTimeout(tick, 1)
      try {
        return await operation()
      } finally {
        running = false
      }
    },
    resume,
  }
}
