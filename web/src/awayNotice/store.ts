import type { ReactNode } from 'react'

// 頼んだことの失敗を入れる、アプリに 1 つの置き場（画面設計書 4.8・docs/matrix-failure-list.md の段 0）。
// 失敗は、画面の部品では持たない。部品が消える道（移る・窓を閉じる・列が隠れる・行が消える…）の数だけ、
// 失敗が黙って消える穴ができるため（T1）。消えるのは、頼み直した・「閉じる」・あとに頼んだ同じことができた・もう当てはまらなくなった（drop）の時だけ（T2・Q-1082）。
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
  // 並びの中で 1 つに決まる名前。
  id: string
  op: AwayOp
  // 失敗ではない知らせ（赤くしない。いつも枠に出す）。
  info: boolean
  // 先に頼んだ同じことが、この頼みを始めたあとにできた（文を足す）。
  earlierDone: boolean
  // 知らせが、どの物のことか（'invite:5' など）。その物がなくなったら dropAbout で消す。なければ空。
  about?: string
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

// 頼んだ順と、できたこと・出したことの覚え。1 人に 1 つで、その人が（ログアウトせずに）ログインし直しても続く（Q-1107）：
// 切れる前に頼んだ分と、入り直したあとに頼んだ分の、どちらが新しいかを、同じ数え方で比べるため。
export class NoticePast {
  clock = 0
  successes = new Map<string, Success>()
  // 鍵ごとの、出した結果（失敗と知らせ）のうち、いちばん新しい番号。「閉じる」で消したあとでも、それより古い結果は出さない（問 10）。
  // 知らせも同じ番号で比べる：新しい失敗の横に、先に頼んだ分の「保存しました。」が遅れて並ばないように（L-203）。
  latestShown = new Map<string, number>()
  // いま画面に出している置き場。ログインの画面や別の人の画面の間は、その人の最後の置き場のまま（入れた分は、そこにたまる。goLive）。
  live: NoticeStore | null = null
}

// 誰のための置き場かが替わったら（ログアウト・ログイン切れ・別の人）、置き場ごと作り直す（AwayNoticeProvider）。
// 前の人の部品は、前の置き場を持ったままなので、遅れて届いた結果は、どこにも出ない（Q-340）。
// ただし、ログインが切れて同じ人が入り直した時は、覚え（past）を引き継ぐ。結果は live に入れるので、いまの画面に出る（Q-1107）。
// ログインの画面にいる間に届いた分は、画面から外れた置き場にたまり、入り直した時に新しい置き場が引き取る（Q-1110）。
export class NoticeStore {
  private readonly past: NoticePast
  private notices: readonly Notice[] = []
  // 見えている場所が引き受けている鍵。同じ鍵が 2 か所に出ることがあるので、数で持つ（T10）。
  private claims = new Map<string, number>()
  private view: FrameView = { notices: [], stray: 0 }
  private listeners = new Set<() => void>()
  // 画面から外れているか。
  private left = false

  constructor(past = new NoticePast()) {
    this.past = past
  }

  // この置き場を画面に出した。returned は、前に画面に出ていたのも同じ人で、間にログアウトも別の人も挟んでいないか。
  // そうなら、前の置き場にたまった分（画面から外れていた間に届いた分）を引き取る。ちがえば捨てる（Q-1110・Q-340）。
  goLive(returned = false): void {
    const before = this.past.live
    this.past.live = this
    this.left = false
    if (before === null || before === this) {
      return
    }
    const late = before.left && returned ? before.notices : []
    before.set([])
    this.set([...late, ...this.notices])
  }

  // この置き場が画面から外れた（ログインの画面・別の人の画面になった）。出ていた文は捨てる（入り直しても戻さない）。
  // 捨てておくので、このあとここに残っている物は、外れていた間に届いた分だけになる。
  leave(): void {
    this.left = true
    this.set([])
  }

  // 結果を入れても、いまは画面に出ないか（ログインの画面にいる間）。
  get isAway(): boolean {
    return this.left
  }

  // 操作の結果を入れる先。頼んだ時の置き場が、同じ人の入り直しで替わっていたら、新しいほう。
  get live(): NoticeStore {
    return this.past.live ?? this
  }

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

  // 頼み始めた。同じ鍵の前の文を、失敗も知らせも消す（今やり直していると分かるように。前の「保存しました。」も、もう今の結果ではない。T3・Q-1082）。
  // ほかの鍵の知らせ（「添付していません」など）は消さない。
  // keepOld は、頼み直しではないもの（プロフィール画像が「使えなくなりました」と分かった時）だけ：前の失敗の文を残し、fail がその場で差しかえる。
  begin(key: string, want: string, keepOld: boolean): AwayOp {
    this.set(this.notices.filter((n) => n.op.key !== key || (keepOld && !n.info)))
    return { key, want, start: ++this.past.clock }
  }

  fail(op: AwayOp, text: NoticeText): void {
    const done = [...this.past.successes.values()]
    // 失敗が届く前に、あとから頼んだほうが成功していた・新しい失敗がもう届いていた。
    if (done.some((s) => isNewer(s, op)) || this.isStale(op)) {
      return
    }
    this.put({ ...text, id: `fail ${op.key}`, op, info: false, earlierDone: done.some((s) => isEarlierTwin(s, op)) })
  }

  // その頼みの失敗の理由を、あとから分かったものに差しかえる（ログインの確かめ直しが終わった。問 61）。null なら、もう当てはまらないので消す。
  // まだ出ている、その頼みの文だけが相手：閉じた・頼み直して消えた・あとの頼みの文に替わった時は、何もしない（消えた文を戻さない）。
  // 同じ頼みの文なので、並び・フォーカス・足した文（earlierDone）は変わらない。
  revise(op: AwayOp, reason: string | null): void {
    const mine = (n: Notice) => !n.info && n.op.key === op.key && n.op.start === op.start
    this.set(
      reason === null
        ? this.notices.filter((n) => !mine(n))
        : this.notices.map((n) => (mine(n) && n.reason !== reason ? { ...n, reason } : n)),
    )
  }

  // 失敗でない知らせ。成功のあとでも、そのまま出す。もっと新しい結果が出たあとに遅れて届いた分は、出さない。
  tell(op: AwayOp, text: string, about = ''): void {
    if (this.isStale(op)) {
      return
    }
    this.put({ place: '', head: text, reason: '', tail: null, id: `info ${op.key}`, op, info: true, earlierDone: false, about })
  }

  // その頼みで出した知らせを消す（欄を直した、など）。閉じた・頼み直したあとなら何もしない。失敗の文は残す。
  untell(op: AwayOp): void {
    this.set(this.notices.filter((n) => !n.info || n.op.key !== op.key || n.op.start !== op.start))
  }

  // その物のことを言っている知らせを消す（作ったリンクを無効にした、など）。どの画面で出した知らせでもよい。
  dropAbout(about: string): void {
    this.set(this.notices.filter((n) => !n.info || n.about !== about))
  }

  done(op: AwayOp): void {
    const id = JSON.stringify([op.key, op.want])
    const success = { ...op, start: Math.max(op.start, this.past.successes.get(id)?.start ?? 0), at: ++this.past.clock }
    this.past.successes.set(id, success)
    this.set(
      this.notices
        .filter((n) => !isNewer(success, n.op))
        .map((n) => (!n.info && !n.earlierDone && isEarlierTwin(success, n.op) ? { ...n, earlierDone: true } : n)),
    )
  }

  close(id: string): void {
    this.set(this.notices.filter((n) => n.id !== id))
  }

  // その鍵の文（失敗も知らせも）を、もう当てはまらないので消す（編集の書きかけがなくなった、など）。「:」で終わる物は、それで始まる鍵の全部。
  drop(pattern: string): void {
    this.set(this.notices.filter((n) => !matches(pattern, n.op.key)))
  }

  // その鍵の、失敗でない知らせだけを消す（「保存しました。」のあとで中身が変わった、など。失敗の文は残す）。
  dropInfo(pattern: string): void {
    this.set(this.notices.filter((n) => !n.info || !matches(pattern, n.op.key)))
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

  // 同じ鍵の、もっと新しい結果をもう出したか。
  private isStale(op: AwayOp): boolean {
    return op.start < (this.past.latestShown.get(op.key) ?? 0)
  }

  // 同じ鍵の文がまだ出ていたら、並びを変えずに差しかえる。なければ終わりに足す。
  // 失敗と知らせも並べない（どちらが今の結果か分からなくなるため）。だから、1 つの鍵の文は、いつも 1 つ以下。
  private put(notice: Notice): void {
    this.past.latestShown.set(notice.op.key, notice.op.start)
    const same = (n: Notice) => n.op.key === notice.op.key
    this.set(this.notices.some(same) ? this.notices.map((n) => (same(n) ? notice : n)) : [...this.notices, notice])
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
