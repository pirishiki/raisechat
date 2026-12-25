// 大ぜいに同時に届く知らせでの読み直しを、少しずらして 1 本ずつ行う部品（L-70。Q-579〜Q-586）。
//
// 知らせのたびに全員の画面が同じ瞬間に読みに来ると、サーバーに波ができる。知らせで始める読みは乱数だけ待ってから始め、
// 自分の合図（最初の 1 回・窓に戻った・自分の操作のあと・もう一度試す）は待たずに始める。
// つなぎ直した時は、読んでいる途中の読みの返事がもう来ないことがあるので、ずらしてから捨てて読み直す（L-89・Q-654）。
// 通信と、答えの画面への当て方は、使う側の read が持つ。この部品は「いつ読むか」だけを決める。

import type { ApiError } from '../api/client.ts'

// 読みの結果。ok：読めた／retry：届かない・サーバーの中の失敗（聞き直す）／stop：自分からは聞き直さない失敗。
// どれも、途中に知らせが来ていたら、もう 1 回読む。done は、答えが決まったので、途中に来た知らせでも読み直さない
// （招待リンクの確かめだけが使う。「今は読むものがない」は ok。done にすると、途中に来た知らせが消える）。
export type ReadOutcome = 'ok' | 'retry' | 'stop' | 'done'

// 後ろの読み直しの失敗を分ける。聞き直すのは、前に読めていて、届かない・サーバーの中の失敗のときだけ（Q-586）。
export function rereadOutcome(loaded: boolean, err: ApiError): ReadOutcome {
  return loaded && (err.kind === 'network' || err.status >= 500) ? 'retry' : 'stop'
}

// 失敗のあとの聞き直しの間。続けて失敗するたびに、次の段へ進む。
export const READ_RETRY_STEPS_MS: readonly number[] = [2000, 4000, 8000, 16000, 30000]

export type SpreadReaderOptions = {
  // 部品の名前（テストが、どの部品の乱数かを見分けるため）。
  part: string
  // 1 回読む。signal が abort されたあとは、画面に何も当てないこと。
  read: (signal: AbortSignal) => Promise<ReadOutcome>
  // ずらす長さの幅（min 以上 max 未満の整数 ms）。
  min?: number
  max?: number
  // 読んでいる途中の自分の合図。restart：前の読みを捨てて読み直す／again：終わってからもう 1 回。
  nowWhileReading?: 'restart' | 'again'
  // true なら、失敗している間は聞き直しの段だけが次に読む時を決める（未読。Q-493）。
  holdRetry?: boolean
}

// テストだけが差しかえる、ずらす長さを返す関数（Q-422）。null なら本物の乱数。
let spreadForTest: ((part: string) => number) | null = null

export function setSpreadForTest(fn: ((part: string) => number) | null): void {
  // テストの外（本番の画面）では効かない。
  if (import.meta.env.MODE === 'test') {
    spreadForTest = fn
  }
}

// ずらす長さ（min 以上 max 未満の整数 ms）。テストが決めた長さは、min より小さくてもよい（0 なら待たない）。
export function spreadMs(part: string, min: number, max: number): number {
  const fake = spreadForTest !== null
  const raw = spreadForTest !== null ? spreadForTest(part) : min + Math.random() * (max - min)
  const low = fake ? 0 : min
  if (!(raw > low)) {
    return low
  }
  return Math.min(Math.floor(raw), max - 1)
}

// 待ちの種類。spread：ずらす待ち／retry：失敗のあとの聞き直しの待ち／drop：今の読みを捨てて読み直すまでの、ずらす待ち。
type WaitKind = 'spread' | 'retry' | 'drop'
type Reading = { controller: AbortController; done: Promise<void> }

export class SpreadReader {
  private readonly options: Omit<Required<SpreadReaderOptions>, 'read'>
  private read: SpreadReaderOptions['read']
  // 待ちは 1 つだけ。種類ごとに別々に持つと、片方を消し忘れる道ができる。
  private wait: { kind: WaitKind; timer: ReturnType<typeof setTimeout> } | null = null
  // 今の読み。待ちと読みは両立しない（読みは、待ちを消してから始まる）。例外は drop だけ（読んでいる途中に置く）。
  private reading: Reading | null = null
  // 今の読みが終わったら、もう 1 回読む。
  private again = false
  // つなぎ直しで、もう 1 回捨てたか。読みが 1 回終わるまで、次は捨てない（線が何度も切れると、いつまでも読み終わらない）。
  private dropped = false
  private failures = 0
  // 画面に付いているか。片づけが始まったら false（そのあとに届いた知らせ・答えで、読みも待ちも始めない）。
  private attached = false

  constructor({ read, ...options }: SpreadReaderOptions) {
    this.read = read
    this.options = { min: 0, max: 200, nowWhileReading: 'restart', holdRetry: false, ...options }
  }

  // 次の読みから使う関数を替える（画面の描き直しで、中の値が新しくなるため）。
  setRead(read: SpreadReaderOptions['read']): void {
    this.read = read
  }

  // 読んでいる途中か。
  get busy(): boolean {
    return this.reading !== null
  }

  // 次に読む時が決まっているか（ずらす待ち・聞き直しの待ち・捨てて読み直すまでの待ち）。
  get waiting(): boolean {
    return this.wait !== null
  }

  // 失敗のあとの聞き直しを待っているか。
  get retrying(): boolean {
    return this.wait?.kind === 'retry'
  }

  // 画面に付いた（StrictMode の付け直しもここ）。
  attach(): void {
    this.attached = true
  }

  // 片づけが始まった。待ちと読みは dispose で消えるが、その前に切れても・返っても、もう始めない。
  detach(): void {
    this.attached = false
  }

  // 片づけの終わり：待ちを消し、読みをやめる。やめた読みの後始末には任せず、印もここで全部下ろす
  // （任せると、付け直したあとも「読んでいる」のままになり、次の知らせが印だけで終わる）。
  dispose(): void {
    this.cancel()
  }

  // 待ちと読みを捨てて、最初の状態に戻す（読む相手が替わった・使う側が同じ中身を別の読みで今から読むとき。画面には付いたまま）。
  cancel(): void {
    this.clearWait()
    this.reading?.controller.abort()
    this.reading = null
    this.again = false
    this.dropped = false
    this.failures = 0
  }

  // 大ぜいに同時に届く知らせで読み直す。reconnected は、つなぎ直した合図か（isReconnect）。
  soon(reconnected = false): void {
    if (!this.attached) {
      return
    }
    if (this.reading !== null) {
      // 今の読みは、この知らせより前に始まっている。終わってからもう 1 回読む。
      this.again = true
      if (reconnected && !this.dropped && this.wait === null) {
        // つなぎ直した。今の読みは切れた線の向こうに残されて、返事が来ないことがある。待ちが切れるまでに終わらなければ捨てる。
        this.startSpread('drop')
      }
      return
    }
    if (this.wait !== null && (this.wait.kind === 'spread' || this.options.holdRetry)) {
      // 待ちのあとの読みは、この知らせより後に始まる。待ちは延ばさない。
      return
    }
    this.clearWait()
    this.startSpread('spread')
  }

  // 自分の合図で、待たずに読む。頼んだあとに始まった読みが 1 回終わったら解ける約束を返す（失敗でも解ける。
  // 聞き直しまでは待たない。待つと、サーバーが止まっている間、待っている画面が動けなくなる）。
  // again の部品で読んでいる途中に頼んだときだけは、今の読み（頼む前に始まったもの）の終わりで解ける。
  // 頼んだあとの中身を待ちたい画面は、restart で使う。
  now(): Promise<void> {
    if (!this.attached) {
      return Promise.resolve()
    }
    if (this.reading !== null) {
      if (this.options.nowWhileReading === 'again') {
        this.again = true
        return this.reading.done
      }
      this.reading.controller.abort()
      this.reading = null
    }
    return this.start()
  }

  private clearWait(): void {
    if (this.wait !== null) {
      clearTimeout(this.wait.timer)
      this.wait = null
    }
  }

  private setWait(kind: WaitKind, ms: number): void {
    const timer = setTimeout(() => {
      // 入れ物を先に空にする（片づけの途中で読みを始めなくても、切れた待ちが残らないように）。
      this.wait = null
      if (this.attached) {
        this.startAfter(kind)
      }
    }, ms)
    this.wait = { kind, timer }
  }

  // 待ちが切れた（または、ずらす長さが 0 だった）ので読む。
  private startAfter(kind: WaitKind): void {
    if (kind === 'drop') {
      // やめるのと次の読みを始めるのを、続けて行う（間が空くと、now() の約束が、新しい読みの前に解ける）。
      this.reading?.controller.abort()
      this.reading = null
      this.dropped = true
    }
    void this.start()
  }

  private startSpread(kind: 'spread' | 'drop'): void {
    const ms = spreadMs(this.options.part, this.options.min, this.options.max)
    if (ms === 0) {
      this.startAfter(kind)
      return
    }
    this.setWait(kind, ms)
  }

  private start(): Promise<void> {
    this.clearWait()
    this.again = false
    const controller = new AbortController()
    const reading: Reading = { controller, done: Promise.resolve() }
    this.reading = reading
    reading.done = this.read(controller.signal).then(
      (outcome) => this.finish(reading, outcome),
      // 思わぬ失敗も、黙って止まらないように聞き直す。やめた読みは finish が見分ける。
      () => this.finish(reading, 'retry'),
    )
    return reading.done
  }

  private finish(reading: Reading, outcome: ReadOutcome): Promise<void> | void {
    if (this.reading !== reading) {
      // 自分の合図か、つなぎ直しで捨てた読み。新しい読みの印と待ちには触らず、待っている人には新しいほうの終わりを待ってもらう。
      return this.reading?.done
    }
    this.reading = null
    // 今の読みが終わったので、捨てる待ちは要らない。次のつなぎ直しでは、また 1 回捨てられる。
    // 上の「捨てた読みか」を見たあとで行う（前に捨てた読みが遅れて終わった時に、今の読みを捨てる待ちを消さない）。
    this.clearWait()
    this.dropped = false
    if (!this.attached) {
      return
    }
    const again = this.again
    this.again = false
    if (outcome === 'ok' || outcome === 'done') {
      this.failures = 0
      if (again && outcome === 'ok') {
        // ずらさない（読み終わる時刻は、画面ごとにばらばら。Q-451）。
        void this.start()
      }
      return
    }
    const step = Math.min(this.failures, READ_RETRY_STEPS_MS.length - 1)
    // 途中に知らせが来ていたら、聞き直しても変わらない失敗でも、もう 1 回読む（知らせを黙って消さない）。
    if (outcome === 'retry' || again) {
      this.failures += 1
    }
    if (again && !this.options.holdRetry) {
      // 途中に知らせが来ていた。全員が同時に失敗したときに同時に読み直さないよう、ずらしてから読む。
      this.startSpread('spread')
      return
    }
    if (outcome === 'retry' || again) {
      this.setWait('retry', READ_RETRY_STEPS_MS[step])
    }
  }
}
