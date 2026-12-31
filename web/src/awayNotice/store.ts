import type { ReactNode } from 'react'

// 頼んだことの失敗を入れる、アプリに 1 つの置き場（画面設計書 4.8・docs/matrix-failure-list.md の段 0）。
// 失敗は、画面の部品では持たない。部品が消える道（移る・窓を閉じる・列が隠れる・行が消える…）の数だけ、
// 失敗が黙って消える穴ができるため（T1）。消えるのは、頼み直した・「閉じる」・あとに頼んだ同じことができた、の 3 つだけ（T2）。
// どこに出すか（画面の中か、枠か）は、いま見えている場所（FailureList の引き受け）から毎回計算する（T7・T9）。
//
// React の外に置くのは、置き場が変わった時に、出している部品だけを描き直すため（T10。全部を描き直すと、打った字が落ちる形が増える）。

// 操作 1 回分。
export type AwayOp = {
  // 何の・どれの。
  key: string
  // 頼んだ順。
  start: number
  // 同じ鍵で、頼む中身が変わる操作だけが使う（リアクションの付ける・外す）。
  want: string
}

// 出す文の部分（T5）。枠では place・head・reason・tail、画面の中では place を外す（Z8）。
export type NoticeText = { place: string; head: string; reason: string; tail: ReactNode }

export type Notice = NoticeText & {
  // 並びの中で 1 つに決まる名前。同じ鍵の「失敗」と「知らせ」は、別の 1 つ（T3）。
  id: string
  op: AwayOp
  // 失敗ではない知らせ（赤くしない。いつも枠に出す）。
  info: boolean
  // 先に頼んだ同じことが、この頼みを始めたあとにできた（文を足す）。
  earlierDone: boolean
}

export type FrameView = {
  notices: readonly Notice[]
  // 画面の中の文が、フォーカスを持ったまま場所ごとなくなった回数（枠が、行き場のないフォーカスを見出しへ移す）。
  stray: number
}

// at は、成功が届いた時の番号（頼んだ順の番号と、同じ数え方）。
type Success = AwayOp & { at: number }

// 成功 s は、op よりあとに頼んだものか。そうなら、op の失敗はもう当てはまらない（今の様子は、あとのほうで決まっている。L-181）。
const isNewer = (s: Success, op: AwayOp) => s.key === op.key && s.start > op.start
// 成功 s は、op より先に頼んだ同じことで、op を始めたあとに届いたか。そうなら、失敗の文に AWAY_EARLIER_DONE を足す。
// 出さずに捨てないのは、間にほかの人・ほかのタブ・自分が元に戻していると、本当の失敗が黙って消えるため（Q-777）。
// 今どうなっているかは画面からは分からないので、「できています」と言い切らず、確かめてもらう文にする。
const isEarlierTwin = (s: Success, op: AwayOp) => s.key === op.key && s.want === op.want && s.start < op.start && s.at > op.start

// 「どの鍵か」の書き方。「:」で終わる物は、それで始まる鍵の全部（react:8:4: → そのメッセージの全部の絵文字）。
// ほかは、ちょうど同じ鍵だけ（leave:8 が leave:80 に当たらないように）。
const matches = (pattern: string, key: string) => (pattern.endsWith(':') ? key.startsWith(pattern) : key === pattern)

const sameItems = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i])

// 誰のための置き場かが替わったら（ログアウト・ログイン切れ・別の人）、置き場ごと作り直す（AwayNoticeProvider）。
// 前の人の部品は、前の置き場を持ったままなので、遅れて届いた結果は、どこにも出ない（Q-340）。
export class NoticeStore {
  private clock = 0
  private successes = new Map<string, Success>()
  // 鍵ごとの、いちばん新しい失敗の番号。「閉じる」で消したあとでも、それより古い失敗は出さない（問 10）。
  private latestFail = new Map<string, number>()
  private notices: readonly Notice[] = []
  // 見えている場所が引き受けている鍵。同じ鍵が 2 か所に出ることがあるので、数で持つ（T10）。
  private claims = new Map<string, number>()
  private view: FrameView = { notices: [], stray: 0 }
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  // 枠が描く物：知らせの全部と、引き受け手のいない失敗。中身が同じなら、前と同じ物を返す（描き直さない）。
  frame = (): FrameView => this.view

  // その鍵の失敗（届いた順）。
  failures(patterns: readonly string[]): Notice[] {
    return this.notices.filter((n) => !n.info && patterns.some((p) => matches(p, n.op.key)))
  }

  has(id: string): boolean {
    return this.notices.some((n) => n.id === id)
  }

  // 頼み始めた。keepOld でなければ、前の失敗の文を消す（今やり直していると分かるように。T3）。
  begin(key: string, want: string, keepOld: boolean): AwayOp {
    if (!keepOld) {
      this.set(this.notices.filter((n) => n.info || n.op.key !== key))
    }
    return { key, want, start: ++this.clock }
  }

  fail(op: AwayOp, text: NoticeText): void {
    const done = [...this.successes.values()]
    // 失敗が届く前に、あとから頼んだほうが成功していた・新しい失敗がもう届いていた。
    if (done.some((s) => isNewer(s, op)) || op.start < (this.latestFail.get(op.key) ?? 0)) {
      return
    }
    this.latestFail.set(op.key, op.start)
    this.put({ ...text, id: `fail ${op.key}`, op, info: false, earlierDone: done.some((s) => isEarlierTwin(s, op)) })
  }

  // その頼みの失敗の理由を、あとから分かったものに差しかえる（ログインの確かめ直しが終わった。問 61）。null なら、もう当てはまらないので消す。
  // まだ出ている、その頼みの文だけが相手：閉じた・頼み直して消えた・あとの頼みの文に替わった時は、何もしない（消えた文を戻さない）。
  // 頼み直しても前の文を消さない操作（keepOld。決 13）では、文が残っているので、返事を待つ間も差しかえる。
  // 同じ頼みの文なので、並び・フォーカス・足した文（earlierDone）は変わらない。
  revise(op: AwayOp, reason: string | null): void {
    const mine = (n: Notice) => !n.info && n.op.key === op.key && n.op.start === op.start
    this.set(
      reason === null
        ? this.notices.filter((n) => !mine(n))
        : this.notices.map((n) => (mine(n) && n.reason !== reason ? { ...n, reason } : n)),
    )
  }

  // 失敗でない知らせ。成功のあとでも、そのまま出す。
  tell(op: AwayOp, text: string): void {
    this.put({ place: '', head: text, reason: '', tail: null, id: `info ${op.key}`, op, info: true, earlierDone: false })
  }

  done(op: AwayOp): void {
    const id = JSON.stringify([op.key, op.want])
    const success = { ...op, start: Math.max(op.start, this.successes.get(id)?.start ?? 0), at: ++this.clock }
    this.successes.set(id, success)
    this.set(
      this.notices
        .filter((n) => !isNewer(success, n.op))
        .map((n) => (!n.info && !n.earlierDone && isEarlierTwin(success, n.op) ? { ...n, earlierDone: true } : n)),
    )
  }

  close(id: string): void {
    this.set(this.notices.filter((n) => n.id !== id))
  }

  // その鍵の知らせを、もう当てはまらないので消す（編集の書きかけがなくなった時だけ）。
  drop(key: string): void {
    this.set(this.notices.filter((n) => n.op.key !== key))
  }

  // 見えている場所が、その鍵を引き受ける。返すのは、やめる関数。
  claim(patterns: readonly string[]): () => void {
    const add = (by: number) => {
      for (const p of patterns) {
        const count = (this.claims.get(p) ?? 0) + by
        if (count > 0) {
          this.claims.set(p, count)
        } else {
          this.claims.delete(p)
        }
      }
      // この鍵に当たる失敗が 1 つもなければ、枠に出す物は変わらない。引き受けが多い時（リアクションの並びは行の数だけある）に、
      // 増減のたびに全部の引き受けとくらべ直さない。
      if (this.failures(patterns).length > 0) {
        this.refresh()
      }
    }
    add(1)
    return () => add(-1)
  }

  noteStray(): void {
    this.view = { ...this.view, stray: this.view.stray + 1 }
    this.notify()
  }

  // 同じ物がまだ出ていたら、並びを変えずに差しかえる（その行の「閉じる」にあるフォーカスを動かさない）。なければ終わりに足す。
  private put(notice: Notice): void {
    this.set(this.has(notice.id) ? this.notices.map((n) => (n.id === notice.id ? notice : n)) : [...this.notices, notice])
  }

  private set(next: readonly Notice[]): void {
    if (sameItems(this.notices, next)) {
      return
    }
    this.notices = next
    this.refresh(true)
  }

  private refresh(changed = false): void {
    const claimed = [...this.claims.keys()]
    const notices = this.notices.filter((n) => n.info || !claimed.some((p) => matches(p, n.op.key)))
    if (!sameItems(this.view.notices, notices)) {
      this.view = { ...this.view, notices }
    } else if (!changed) {
      return
    }
    this.notify()
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener())
  }
}
