// プロフィールの保存の置き場（機能定義書の F-03「結果が分からない保存」、docs/matrix-late-profile-save.md。L-245）。
//
// なぜ要るか：保存の返事が来ないと「保存できませんでした」と出していたが、止まっていた保存があとから届いて効くことがあった。
// 返事が来なかったら「入ったか。まだなら、もう入れないで」とサーバーに聞き（締め。api/profiles.ts の settleProfile）、
// 本当の結果が出るまで、画面を移っても・読み込み直しても、聞き続ける。
//
// 決まり（番号は上の文書の「作りの決まり」）：
//   - 持つのは、いつも 1 件だけ。画面（S-08）ではなく、ここが持つ。頼み・結果・知らせは、全部ここを通る（G8・G15）。
//   - 飛んでいる頼みは、いつも 1 本だけ（G1）。返事は、頼んだ時の 1 件がまだ生きている時だけ使う（this.item !== item なら捨てる）。
//   - 「今、誰か」を見るのは、頼みを出す直前と、結果を見せる直前の 2 か所だけ（G2。下の person）。
//   - 1 件をタブに覚える。複製したタブは続けない：1 件ごとの鍵（Web Locks）を持つタブだけが続ける（G9）。

import type { ApiError, ApiResult } from '../api/client.ts'
import { getMyProfile, saveProfile, settleProfile, staleProfileOf, type Profile, type ProfileChanges } from '../api/profiles.ts'
import { AWAY_CHECK_NETWORK, AWAY_RETRY_LATER } from '../awayNotice/context.ts'
import { clearProfileDraft, readProfileDraft } from './profileDraft.ts'
import { generation, isLoggingOut, logoutCount, whenLogoutEnds } from './tabGuard.ts'
import { readTab, removeTab, tabNames, writeTab } from './tabStore.ts'

// 結果。refused は保存の確かな断り、notSaved は「入っていない」と分かった、unknown は聞いても分からなかった（Q-1000）。
// profile は、サーバーの今の値（タブの覚えから戻した時は、ない）。
export type SaveOutcome =
  | { kind: 'saved'; profile: Profile | null }
  | { kind: 'refused'; error: ApiError | null }
  | { kind: 'notSaved'; profile: Profile | null }
  | { kind: 'unknown'; profile: Profile | null }

type Cause = 'network' | 'server'

// saving：保存が飛んでいる／settling：はじめの締めが飛んでいる／waiting：次に聞く時を待っている／asking：聞き直しが飛んでいる／
// done：結果が出た。
type Phase = 'saving' | 'settling' | 'waiting' | 'asking' | 'done'

type Item = {
  // 1 件ごとの印。鍵の名前にも使う。
  id: string
  userId: number
  // 送った時のログアウトの回数（ブラウザー全体）と、このページで消した回数。増えていたら、この 1 件は捨てる。
  logouts: number
  generation: number
  // 最後に送った版。締めは、この版で聞く。
  version: number
  sent: ProfileChanges
  phase: Phase
  // 元の失敗の種類（「入っていない」と分かった時の文が変わる）。
  cause: Cause
  outcome: SaveOutcome | null
  // 答えは決まったが、サーバーの今の値をまだ読めていない。読めるまでは、結果として出さない（下の ask）。
  answer: Exclude<SaveOutcome['kind'], 'refused'> | null
  // 上の枠の失敗の理由（結果と一緒に決まる）。
  reason: string
  // 送った画面が消えたか（true なら、結果は上の枠に出す。G6）。
  away: boolean
  // 「まだ確かめられません」を見せたか（見せたあとの「入っていない」は、知らせない。G7）。
  told: boolean
  // 上の枠に出したか（ログアウトの返事を待つ間も、出ている物は消さない）。
  framed: boolean
  // 結果を、S-08 の欄にもう当てたか（上の枠は残っている）。当てた物は、作り直した画面でも、もう一度当てない（I5）。
  applied: boolean
  // タブの覚えから戻したか。
  restored: boolean
  // 鍵を持っているか。持つまでは、聞かず・見せない。
  held: boolean
  // 鍵のしくみを使えたか。
  locked: boolean
  // タブに覚えられたか。
  written: boolean
  // このページの上の枠に「まだ確かめられません」を出したか（none：まだ／shown：出している／closed：人が閉じた）。覚えには書かない。
  wait: 'none' | 'shown' | 'closed'
  waitSeq: number
  // 押した時刻（performance.now。PC の時計が動いても、くるわない）。
  startedAt: number
  onSaved: ((p: Profile) => void) | null
}

// 画面が見る物。
export type SaveView = {
  id: string | null
  // none：ない／sending：「保存しています…」／checking：「まだ確かめられません」／locking：鍵を待つ、結果のある物／done：結果がある。
  stage: 'none' | 'sending' | 'checking' | 'locking' | 'done'
  // 保存そのものが飛んでいる（送り直しがありうる）。
  inFlight: boolean
  // まだ欄に当てていない保存で送った欄。当てたあとは null。
  sent: ProfileChanges | null
  // 送り直しの前に分かった、サーバーの今の値。
  latest: Profile | null
}

export type SaveNotice = { id: string; seq: number; head: string; reason: string; info: boolean }

const EMPTY: SaveView = { id: null, stage: 'none', inFlight: false, sent: null, latest: null }

// 送り直しは 3 回まで・押してから 20 秒まで（G5）。
const MAX_SENDS = 4
const RESEND_LIMIT_MS = 20_000
// 聞き直しの間（G4）。最後の長さをくり返す。
const ASK_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const
// 覚えから戻した時に、鍵を待つ長さ（G9）。
const LOCK_WAIT_MS = 2_000

const KEY = 'raisechat:profile-save:'
const SAVED_NOTICE = 'プロフィールは保存されていました。'
const UNKNOWN_NOTICE = 'プロフィールを保存できたか分かりません。今の内容を確かめてください。'
const FAILED_HEAD = 'プロフィールを保存できませんでした。'
const WAIT_NOTICE = 'プロフィールを保存できたか、まだ確かめられません。通信がつながったら確かめます。'
const ELSEWHERE_NOTICE = 'プロフィールの保存の結果は、もう 1 つのタブに出ます。'

const newId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`

// 今の人。null は「分からない・ログインが切れた」（同じ人が戻るかもしれないので、待つ）。out は、自分でログアウトした。
export type SavePerson = number | 'out' | null

class ProfileSaveStore {
  private item: Item | null = null
  private user: SavePerson = null
  private latest: Profile | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private asked = 0
  // 頼みの通し番号。番号のちがう返事は、もう古いので使わない（しまわれている間に、ほかのページが答えを出した時）。
  private turn = 0
  // 鍵を放す・順番待ちをやめる。
  private unlock: (() => void) | null = null
  // 今出ている S-08 の数（読んでいる途中・読めなかった物もふくむ）。
  private screens = 0
  // そのうち、値を読めた物の数（「まだ確かめられません」が見える）。
  private readied = 0
  // 複製したタブに出す知らせ（覚えない。読み込み直すと消える）。
  private elsewhere: { userId: number; seq: number } | null = null
  private seq = 0
  private view: SaveView = EMPTY
  private shownNotice: SaveNotice | null = null
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  // どちらも、中身が同じなら同じ物を返す（描き直さない）。
  current = (): SaveView => this.view
  notice = (): SaveNotice | null => this.shownNotice

  // ---- 画面（S-08）から ----

  // 保存を始める。前の保存を確かめている間・ログアウトの返事を待つ間は、始めない（null）。
  start(userId: number, version: number, sent: ProfileChanges, onSaved: (p: Profile) => void): string | null {
    if (this.user !== userId || isLoggingOut(userId) || (this.item !== null && (this.item.phase !== 'done' || !this.item.held))) {
      return null
    }
    // 前の結果の知らせは、新しい保存を始めたら消す（G14）。
    this.forget()
    this.elsewhere = null
    const item: Item = {
      id: newId(), userId, version, sent, onSaved,
      logouts: logoutCount(userId), generation: generation(userId),
      phase: 'saving', cause: 'network', outcome: null, answer: null, reason: '',
      away: false, told: false, framed: false, applied: false, restored: false, held: true, locked: false, written: true, wait: 'none', waitSeq: 0,
      startedAt: performance.now(),
    }
    this.item = item
    // 覚えを書く前に、鍵を頼む：鍵は頼んだ順なので、覚えを写したタブは、必ずこのタブの後ろに並ぶ（G9）。
    this.lock(item)
    this.write(item)
    this.changed()
    void this.send(item)
    return item.id
  }

  // S-08 の値が読めた：「まだ確かめられません」が見える。返すのは、消えた時に呼ぶ関数。
  ready(): () => void {
    this.readied += 1
    if (this.noteTold()) {
      this.changed()
    }
    return () => void (this.readied -= 1)
  }

  // S-08 が出た（まだ読めていなくても）。読んでいる間に「入っていない」と分かった時も、読めてから答えを出せるように、
  // 読めた時（ready）と分ける。返すのは、消えた時に呼ぶ関数。
  attach(): () => void {
    this.screens += 1
    return () => {
      this.screens -= 1
      if (this.item !== null) {
        this.settleAway(this.item)
        this.changed()
      }
    }
  }

  // 送った画面が消えた。結果は上の枠に出す（G6）。
  leave(id: string): void {
    if (this.item?.id === id && !this.item.away) {
      this.item.away = true
      this.settleAway(this.item)
      this.changed()
    }
  }

  // その場に出せる結果。送った画面がある時と、「まだ確かめられません」が出ている S-08 があって「入っていない」だった時（G7 ①）。
  // 人が分からない・ログアウトの返事待ち・鍵を待つ間は、まだ見せない。
  outcomeFor(id: string | null): { id: string; outcome: SaveOutcome; cause: Cause; replacesWait: boolean } | null {
    const item = this.item
    if (item === null || item.id !== id || item.outcome === null || !item.held || this.person(item) !== 'go') {
      return null
    }
    return { id: item.id, outcome: item.outcome, cause: item.cause, replacesWait: item.away && replacesWait(item) }
  }

  isAway(id: string): boolean {
    return this.item?.id !== id || this.item.away
  }

  // 結果を欄に当てた。上の枠の文は、閉じるまで残す。
  markApplied(id: string): void {
    if (this.item?.id === id && !this.item.applied) {
      this.item.applied = true
      this.write(this.item)
      this.changed()
    }
  }

  // 結果を見せた・閉じた。
  take(id: string): void {
    if (this.item?.id === id) {
      this.forget()
      this.changed()
    }
  }

  // ---- 上の枠から ----
  closeNotice(): void {
    this.elsewhere = null
    if (this.item !== null && this.shownNotice?.head === WAIT_NOTICE) {
      // 待つ文だけを消す。確かめは続け、答えが出たら、また知らせる（表⑮）。
      this.item.wait = 'closed'
    } else if (this.item !== null && this.item.phase === 'done' && this.item.held) {
      this.forget()
    }
    this.changed()
  }

  // ---- 今の人（AuthProvider から） ----
  setPerson(user: SavePerson): void {
    const back = this.user !== user && typeof user === 'number'
    this.user = user
    if (this.elsewhere !== null && (user === 'out' || (typeof user === 'number' && user !== this.elsewhere.userId))) {
      this.elsewhere = null
    }
    if (this.item !== null && (user === 'out' || this.person(this.item) === 'gone')) {
      this.forget()
    }
    if (typeof user === 'number') {
      // 別の人の覚えは残さない（今の下書きの覚えと同じ）。
      for (const name of tabNames(KEY)) {
        if (name !== KEY + String(user)) {
          removeTab(name)
        }
      }
      if (back && this.item === null) {
        this.restore(user)
      }
    }
    this.changed()
    if (back) {
      this.wake()
    }
  }

  // 「ログアウト」を押した。返事が出たら（失敗したら）、すぐ聞く・待たせた結果を出す。
  logoutStarted(userId: number): void {
    this.changed()
    void whenLogoutEnds(userId).then(() => {
      this.changed()
      this.wake()
    })
  }

  // ---- ブラウザーから ----

  // つながった・タブに戻った：待っていたら、すぐ聞く。
  wake = (): void => {
    if (this.item?.phase === 'waiting') {
      void this.ask(this.item)
    }
  }

  // ページが隠れて替わる：鍵を放す（読み込み直した次のページが、すぐ取れるように）。
  hidden = (): void => {
    this.unlock?.()
    this.unlock = null
  }

  // しまわれていたページが戻った。その間に、同じタブのほかのページが、続けた・終わらせた・新しい保存をしたかもしれない。
  // 覚えのほうを正とする（G9）。
  shown = (): void => {
    const item = this.item
    if (item === null) {
      if (typeof this.user === 'number') {
        this.restore(this.user, true)
      }
    } else if (item.written) {
      const kept = readKept(item.userId)
      if (kept === null) {
        this.forget()
      } else if (kept.id !== item.id) {
        this.restore(item.userId, true)
      } else {
        item.version = kept.version
        item.told = kept.told
        // ほかのページが欄に当てた。このページに S-08 がなければ、ここから当てる画面もない。
        item.applied ||= kept.applied && this.screens === 0
        // この 1 件の答えを、ほかのページが出していた。飛んでいる頼みの返事は、もう使わない。
        if (kept.outcome !== null && item.phase !== 'done' && item.answer === null) {
          this.turn += 1
          item.cause = kept.cause
          if (kept.outcome.kind === 'refused') {
            item.phase = 'done'
            item.outcome = outcomeOfKept(kept)
            item.reason = kept.outcome.reason
          } else {
            // 覚えに、今の値は書いていない。この画面の値は古いので、読んでから出す。
            item.phase = 'waiting'
            item.answer = kept.outcome.kind
          }
        }
        this.relock(item)
      }
    } else {
      this.relock(item)
    }
    this.changed()
    this.wake()
  }

  // タブに覚えられなかった時だけ、離れる前にブラウザーの確かめを出す（G16）。
  needsLeaveCheck = (): boolean => this.item !== null && !this.item.written

  // テストが、読み込み直しをまねる・前のテストの分を持ちこさないために使う（タブの覚えは触らない）。
  reset(): void {
    this.hidden()
    this.stopTimer()
    this.item = null
    this.user = null
    this.latest = null
    this.elsewhere = null
    this.screens = 0
    this.readied = 0
    this.asked = 0
    this.changed()
  }

  // ---- 中 ----

  // 今の人は、この 1 件の人か（G2）。gone：別の人・ログアウトした（捨てる）／wait：分からない・ログアウトの返事待ち（待つ）。
  private person(item: Item): 'go' | 'wait' | 'gone' {
    if (logoutCount(item.userId) !== item.logouts || generation(item.userId) !== item.generation) {
      return 'gone'
    }
    if (typeof this.user === 'number' && this.user !== item.userId) {
      return 'gone'
    }
    return this.user === item.userId && !isLoggingOut(item.userId) ? 'go' : 'wait'
  }

  // 保存を送る。版が古いと断られたら、返事の版で送り直す（G5）。
  private async send(item: Item): Promise<void> {
    for (let sends = 1; ; sends++) {
      const turn = ++this.turn
      const res = await orNetwork(saveProfile(item.sent, item.version))
      if (this.item !== item || this.turn !== turn) {
        return
      }
      if (this.person(item) === 'gone') {
        this.drop()
        return
      }
      if (res.ok) {
        this.finish(item, { kind: 'saved', profile: res.data })
        return
      }
      const now = staleProfileOf(res.error)
      if (now !== null) {
        this.latest = now
        if (this.person(item) !== 'go' || sends >= MAX_SENDS || performance.now() - item.startedAt > RESEND_LIMIT_MS) {
          // 409 は確かな断りなので、締めなくても「入っていない」。
          item.cause = 'server'
          this.finish(item, { kind: 'notSaved', profile: now })
          return
        }
        item.version = now.version
        this.write(item)
        this.changed()
        continue
      }
      if (res.error.kind === 'http' && res.error.status < 500) {
        this.finish(item, { kind: 'refused', error: res.error })
        return
      }
      // 届かない・サーバーの中の失敗：入ったかどうか分からないので、締める。
      item.cause = res.error.kind === 'network' ? 'network' : 'server'
      item.phase = 'settling'
      this.changed()
      await this.ask(item)
      return
    }
  }

  // 締める。聞けなかったら、間を空けてまた聞く。
  // 結果には、いつもサーバーの今の値を付ける。値のない結果を画面に当てると、画面は古い値と比べることになり、
  // 待つ間に打ち直した字が、次の読み直しで黙って替わる（I5）。だから、答えに値がない時は、読めてから結果にする。
  private async ask(item: Item): Promise<void> {
    this.stopTimer()
    if (this.person(item) === 'gone') {
      this.drop()
      return
    }
    if (this.person(item) !== 'go' || !item.held) {
      this.wait(item)
      return
    }
    if (item.phase !== 'settling') {
      item.phase = 'asking'
      this.noteTold()
      this.changed()
    }
    if (item.answer !== null) {
      await this.readThenFinish(item, item.answer)
      return
    }
    const turn = ++this.turn
    const res = await orNetwork(settleProfile(item.sent, item.version))
    if (this.item !== item || this.turn !== turn) {
      return
    }
    if (this.person(item) === 'gone') {
      this.drop()
      return
    }
    if (res.ok) {
      const { answer, profile } = res.data
      if (answer === 'saved') {
        this.finish(item, { kind: 'saved', profile })
      } else if (answer === 'not_saved' && (item.locked || !item.restored)) {
        this.finish(item, { kind: 'notSaved', profile })
      } else {
        // 鍵のないブラウザーでは、複製したタブと見分けられない。もう 1 つのタブが送り直しているかもしれないので、言い切らない（G9）。
        this.finish(item, { kind: 'unknown', profile })
      }
      return
    }
    if (canAskAgain(res.error)) {
      this.wait(item)
    } else {
      item.answer = 'unknown'
      this.write(item)
      await this.readThenFinish(item, 'unknown')
    }
  }

  // 今の値を読み、答えと一緒に結果にする。読めなければ、聞けなかった時と同じに、間を空けてまた読む。
  private async readThenFinish(item: Item, kind: Exclude<SaveOutcome['kind'], 'refused'>): Promise<void> {
    const turn = ++this.turn
    const res = await orNetwork(getMyProfile())
    if (this.item !== item || this.turn !== turn) {
      return
    }
    if (this.person(item) === 'gone') {
      this.drop()
      return
    }
    if (res.ok) {
      this.finish(item, { kind, profile: res.data })
    } else {
      this.wait(item)
    }
  }

  private wait(item: Item): void {
    item.phase = 'waiting'
    this.noteTold()
    const delay = ASK_DELAYS_MS[Math.min(this.asked, ASK_DELAYS_MS.length - 1)] as number
    this.asked += 1
    this.stopTimer()
    this.timer = setTimeout(() => void this.ask(item), delay)
    this.changed()
  }

  private stopTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private finish(item: Item, outcome: SaveOutcome): void {
    this.stopTimer()
    item.phase = 'done'
    item.outcome = outcome
    item.reason = reasonFor(outcome, item.cause)
    if (outcome.kind === 'saved') {
      if (outcome.profile !== null) {
        item.onSaved?.(outcome.profile)
      }
      this.clearSentDraft(item)
    }
    this.write(item)
    this.settleAway(item)
    this.changed()
  }

  // 「まだ確かめられません」を見せたあとで、離れた所で「入っていない」と分かった（G7 ②）。
  //   - このページの枠にその文を出した：ふつうの失敗として枠に出す（出ている文が替わる・閉じていたら出直す）。「見せた」の印を消し、③と同じにする。
  //   - 見せたのは読み込み直す前（枠の文は、もうない）：もう知らせてあるので、何も出さずに消す（Q-999）。
  // S-08 がある時は、その画面が結果を受け取るまで残す（①）。
  private settleAway(item: Item): void {
    if (!item.away || !replacesWait(item) || this.screens > 0) {
      return
    }
    if (item.wait === 'none') {
      this.forget()
    } else {
      item.told = false
      this.write(item)
    }
  }

  // 離れたあとに保存できた：下書きの覚えが、送った物と同じなら消す（次に「保存していない変更」として戻さない）。
  // 送ったあとに変えた欄があれば、残す（G14）。画面がある時は、画面が自分で消す。
  private clearSentDraft(item: Item): void {
    if (!item.away) {
      return
    }
    const kept = readProfileDraft(item.userId)
    if (
      kept !== null &&
      kept.displayName === item.sent.displayName &&
      kept.statusEmoji === item.sent.statusEmoji &&
      kept.statusText === item.sent.statusText
    ) {
      clearProfileDraft(item.userId)
    }
  }

  // S-08 が読めていて、聞けずに待っている：「まだ確かめられません」を上の枠に出す。画面を移っても、答えが出るまで残す。
  // 返すのは、いま出し始めたか。
  private noteTold(): boolean {
    const item = this.item
    if (item === null || this.readied === 0 || stageOf(item) !== 'checking') {
      return false
    }
    if (!item.told) {
      item.told = true
      this.write(item)
    }
    if (item.wait !== 'none') {
      return false
    }
    item.wait = 'shown'
    this.seq += 1
    item.waitSeq = this.seq
    return true
  }

  // 1 件を、覚えと鍵ごと消す。
  private forget(): void {
    this.stopTimer()
    this.hidden()
    this.latest = null
    this.asked = 0
    if (this.item !== null) {
      const { userId } = this.item
      this.item = null
      removeTab(KEY + String(userId))
    }
  }

  private drop(): void {
    this.forget()
    this.changed()
  }

  private write(item: Item): void {
    // 答えが決まっていれば、値をまだ読めていなくても覚える（開き直したページは、自分で新しい値を読む）。
    const answered: SaveOutcome | null = item.outcome ?? (item.answer === null ? null : { kind: item.answer, profile: null })
    const kept: Kept = {
      id: item.id, version: item.version, sent: item.sent, cause: item.cause, told: item.told, applied: item.applied,
      outcome: answered === null ? null : { kind: answered.kind, reason: item.outcome === null ? reasonFor(answered, item.cause) : item.reason },
    }
    item.written = writeTab(item.userId, KEY + String(item.userId), JSON.stringify(kept))
  }

  // タブの覚えから戻す（読み込み直した・ログインし直した）。鍵が取れるまで、聞かず・見せない。
  // stale：しまわれていたページに戻す。欄の値が古いので、結果は、今の値を読んでから出す（作りたての画面は、自分で新しい値を読む）。
  private restore(userId: number, stale = false): void {
    const kept = readKept(userId)
    if (kept === null) {
      return
    }
    this.stopTimer()
    this.hidden()
    const outcome = outcomeOfKept(kept)
    const answer = stale && outcome !== null && outcome.kind !== 'refused' ? outcome.kind : null
    const item: Item = {
      id: kept.id, userId, version: kept.version, sent: kept.sent, onSaved: null,
      logouts: logoutCount(userId), generation: generation(userId),
      phase: outcome === null || answer !== null ? 'waiting' : 'done', cause: kept.cause, outcome: answer === null ? outcome : null, answer, reason: kept.outcome?.reason ?? '',
      away: true, told: kept.told, framed: false, applied: kept.applied, restored: true, held: false, locked: false, written: true, wait: 'none', waitSeq: 0,
      startedAt: performance.now(),
    }
    this.item = item
    this.latest = null
    this.asked = 0
    this.noteTold()
    this.relock(item)
  }

  // 鍵を取り直す。待っても取れなければ、もう 1 つのタブが持っている。
  private relock(item: Item): void {
    this.hidden()
    item.held = false
    this.lock(item)
  }

  private lock(item: Item): void {
    const got = (locked: boolean) => {
      if (this.item !== item) {
        return
      }
      item.locked = locked
      if (!item.held) {
        item.held = true
        // 鍵を待っていて聞けなかった分は、聞いた回数に数えない（間は、また 2 秒から）。
        this.asked = 0
        this.settleAway(item)
        this.changed()
        this.wake()
      }
    }
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (locks === undefined || typeof locks.request !== 'function') {
      got(false)
      return
    }
    const waiting = new AbortController()
    let release: (() => void) | null = null
    let stopped = false
    const giveUp = item.held
      ? undefined
      : setTimeout(() => {
          stop()
          if (this.item === item && !item.held) {
            this.elsewhere = { userId: item.userId, seq: ++this.seq }
            this.drop()
          }
        }, LOCK_WAIT_MS)
    const stop = () => {
      stopped = true
      clearTimeout(giveUp)
      waiting.abort()
      release?.()
    }
    this.unlock = stop
    try {
      locks
        .request(KEY + item.id, { signal: waiting.signal }, () => {
          clearTimeout(giveUp)
          if (stopped) {
            return undefined
          }
          got(true)
          return new Promise<void>((resolve) => {
            release = resolve
          })
        })
        .catch(() => {
          // 自分でやめたのでなければ、鍵を頼めないブラウザー：鍵なしで続ける。
          if (!stopped) {
            clearTimeout(giveUp)
            got(false)
          }
        })
    } catch {
      clearTimeout(giveUp)
      got(false)
    }
  }

  private changed(): void {
    const item = this.item
    const view: SaveView =
      item === null
        ? EMPTY
        : {
            id: item.id,
            stage: stageOf(item),
            inFlight: item.phase === 'saving',
            sent: item.applied ? null : item.sent,
            latest: this.latest,
          }
    if (
      view.id !== this.view.id || view.stage !== this.view.stage || view.inFlight !== this.view.inFlight ||
      view.sent !== this.view.sent || view.latest !== this.view.latest
    ) {
      this.view = view
    }
    const notice = this.makeNotice()
    if (notice?.id !== this.shownNotice?.id || notice?.seq !== this.shownNotice?.seq) {
      this.shownNotice = notice
    }
    // 中身が同じでも知らせる：ログアウトの返事が出ただけの時も、待たせてある結果を、画面が見に来るため。
    for (const listener of [...this.listeners]) {
      listener()
    }
  }

  // 上の枠に出す物（G7・G8）。
  private makeNotice(): SaveNotice | null {
    if (this.elsewhere !== null) {
      return this.user === this.elsewhere.userId
        ? { id: 'info profile-save-elsewhere', seq: this.elsewhere.seq, head: ELSEWHERE_NOTICE, reason: '', info: true }
        : null
    }
    const item = this.item
    if (item === null || this.user !== item.userId) {
      return null
    }
    // 結果をまだ枠に出せない間は、出ている「まだ確かめられません」をそのまま残す：結果がない・送った画面や S-08 が受け取る
    // （受け取ったら take で 1 件ごと消え、画面が同じ鍵で結果を出す）・ログアウトの返事待ち（結果が出たあとなら消さない）・鍵待ち。
    if (item.outcome === null || !item.away || !item.held || replacesWait(item) || (this.person(item) !== 'go' && !item.framed)) {
      return item.wait === 'shown' ? { id: 'info profile-save', seq: item.waitSeq, head: WAIT_NOTICE, reason: '', info: true } : null
    }
    const { kind } = item.outcome
    if (!item.framed) {
      item.framed = true
      this.seq += 1
    }
    if (kind === 'saved') {
      return { id: 'info profile-save', seq: this.seq, head: SAVED_NOTICE, reason: '', info: true }
    }
    if (kind === 'unknown') {
      return { id: 'fail profile-save', seq: this.seq, head: UNKNOWN_NOTICE, reason: '', info: false }
    }
    return { id: 'fail profile-save', seq: this.seq, head: FAILED_HEAD, reason: item.reason, info: false }
  }
}

// 「まだ確かめられません」を見せたあとで「入っていない」と分かった：S-08 があれば、その画面が答えを出す（G7 ①）。なければ settleAway が決める。
function replacesWait(item: Item): boolean {
  // ほかのページがもう欄に当てた結果（applied）は、S-08 には渡さない（view.sent が空）。だから、上の枠に出す（E30）。
  return item.told && !item.applied && item.outcome?.kind === 'notSaved'
}

function stageOf(item: Item): SaveView['stage'] {
  if (item.phase === 'done') {
    return item.held ? 'done' : 'locking'
  }
  return item.phase === 'saving' || item.phase === 'settling' ? 'sending' : 'checking'
}

// 思わぬ失敗（例外）も、届かなかったことにする：入ったかどうかは分からないので、締める側へ進む。
async function orNetwork<T>(call: Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  try {
    return await call
  } catch {
    return { ok: false, error: { kind: 'network' } }
  }
}

// 締めで「聞けなかった」返事か（また聞く。G4）。ほかの断りは、また聞いても同じなので「分からない」で終える。
function canAskAgain(error: ApiError): boolean {
  return error.kind === 'network' || error.status >= 500 || error.status === 429 || error.status === 401 || error.code === 'user_changed'
}

// 上の枠の、失敗の理由（画面設計書 4.8 の決まりと同じ：サーバーの理由があればそれ）。
function reasonFor(outcome: SaveOutcome, cause: Cause): string {
  if (outcome.kind !== 'refused') {
    return cause === 'network' ? AWAY_CHECK_NETWORK : AWAY_RETRY_LATER
  }
  const { error } = outcome
  // ログイン切れ・別の人の断りは、見せる時（同じ人が戻った時）には、もう当てはまらない。
  if (error?.kind !== 'http' || error.message === '' || error.code === 'unauthenticated' || error.code === 'user_changed') {
    return AWAY_RETRY_LATER
  }
  return error.message
}

// ---- タブの覚え ----

// 覚える物。名前などの今の値は書かない（書くのは、本人が送った欄だけ。読み込み直した画面は、値をサーバーから読む）。
type Kept = {
  id: string
  version: number
  sent: ProfileChanges
  cause: Cause
  told: boolean
  applied: boolean
  outcome: { kind: SaveOutcome['kind']; reason: string } | null
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isTextOrNone = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string'

// 覚えを読む。形がおかしければ消して、なかったことにする。
function readKept(userId: number): Kept | null {
  const raw = readTab(KEY + String(userId))
  if (raw === null) {
    return null
  }
  const kept = parseKept(raw)
  if (kept === null) {
    removeTab(KEY + String(userId))
  }
  return kept
}

function parseKept(raw: string): Kept | null {
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(v) || typeof v.id !== 'string' || v.id === '' || !isCount(v.version) || typeof v.told !== 'boolean' || typeof v.applied !== 'boolean') {
    return null
  }
  if ((v.cause !== 'network' && v.cause !== 'server') || !isRecord(v.sent)) {
    return null
  }
  const { displayName, statusEmoji, statusText, avatar } = v.sent
  if (!isTextOrNone(displayName) || !isTextOrNone(statusEmoji) || !isTextOrNone(statusText)) {
    return null
  }
  const sent: ProfileChanges = { displayName, statusEmoji, statusText }
  if (avatar !== undefined) {
    if (isRecord(avatar) && avatar.remove === true) {
      sent.avatar = { remove: true }
    } else if (isRecord(avatar) && isCount(avatar.uploadId)) {
      sent.avatar = { uploadId: avatar.uploadId }
    } else {
      return null
    }
  }
  let outcome: Kept['outcome'] = null
  if (v.outcome !== null) {
    if (!isRecord(v.outcome) || typeof v.outcome.reason !== 'string') {
      return null
    }
    const { kind, reason } = v.outcome
    if (kind !== 'saved' && kind !== 'refused' && kind !== 'notSaved' && kind !== 'unknown') {
      return null
    }
    outcome = { kind, reason }
  }
  return { id: v.id, version: v.version, sent, cause: v.cause, told: v.told, applied: v.applied, outcome }
}

function outcomeOfKept(kept: Kept): SaveOutcome | null {
  if (kept.outcome === null) {
    return null
  }
  const { kind } = kept.outcome
  return kind === 'refused' ? { kind, error: null } : { kind, profile: null }
}

// アプリに 1 つ。
export const profileSave = new ProfileSaveStore()

window.addEventListener('online', profileSave.wake)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    profileSave.wake()
  }
})
window.addEventListener('pagehide', profileSave.hidden)
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    profileSave.shown()
  }
})
window.addEventListener('beforeunload', (event) => {
  if (profileSave.needsLeaveCheck()) {
    event.preventDefault()
    // 古いブラウザは returnValue で確かめを出す。
    event.returnValue = ''
  }
})
