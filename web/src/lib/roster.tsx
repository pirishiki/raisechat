/* oxlint-disable react/only-export-components */
// 名簿：人の番号ごとのプロフィールを 1 つ持つ（機能定義書の F-03「名簿」「名簿に入る人」。Q-199・Q-208）。
//
// 名前・アバター・ステータスを出す場所は、どこもここから出す。そうすると、プロフィールが変わったときに、
// 名簿を 1 か所直すだけで、メッセージ・一覧・札・@ の候補などが全部新しいものになる（直し忘れの場所が出ない）。
//
//   - 名前を出した人は、その時点で名簿に入る（ほかの呼び出しの返事に入っていた表示名を仮の名前にし、版の番号は 0）。
//     まだ読んでいない人のプロフィールは、少しまとめてから読む（1 回に 100 人まで）。
//   - 書き換えるのは、版の番号が今より大きいときだけ（行き違いで届いた古い返事が、新しい名前を古いものに戻さない）。
//   - 知らせ profile では、その人だけ読み直す。hello・resync（つなぎ直した）では、名簿の全員を読み直す。
//   - 読み直しに失敗したら（届かない・サーバーの中の失敗）、2・4・8・16・30 秒と間を空けて読み直す。

import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { listProfiles, type Profile } from '../api/profiles.ts'
import { useRealtime } from '../realtime/context.ts'
import { useAuth } from '../auth/context.ts'

export type RosterEntry = Profile

// 1 回に読む人数の上限（サーバーの決まり）。
const BATCH = 100
// 読み直しの間隔（失敗したとき）。
export const RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000]

export class Roster {
  private entries = new Map<number, RosterEntry>()
  private listeners = new Set<() => void>()
  // 読みに行く人（まとめて読むため、すぐには読まない）。
  private pending = new Set<number>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryCount = 0
  private stopped = false

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get(id: number): RosterEntry | undefined {
    return this.entries.get(id)
  }

  // 名簿が変わった回数（名前だけを読む部品が、描き直しの合図に使う）。
  private changes = 0

  version(): number {
    return this.changes
  }

  private emit(): void {
    this.changes++
    for (const l of [...this.listeners]) {
      l()
    }
  }

  // 名前を出した人を名簿に入れる。もういれば何もしない。いなければ仮の名前で入れ、プロフィールを読みに行く。
  // 止まっている間（StrictMode の付け直しの途中など）も名簿には入れ、読みに行くのは start のあと。
  seed(id: number, displayName: string, loginId: string): void {
    if (!Number.isSafeInteger(id) || id <= 0 || this.entries.has(id)) {
      return
    }
    this.entries.set(id, {
      id,
      loginId,
      displayName,
      avatarUrl: null,
      statusEmoji: '',
      statusText: '',
      version: 0,
    })
    this.request([id])
    this.emit()
  }

  // 読めたプロフィールを当てる。版の番号が今より大きいときだけ書き換える（Q-208）。
  apply(p: Profile): void {
    const cur = this.entries.get(p.id)
    if (cur !== undefined && cur.version >= p.version) {
      return
    }
    this.entries.set(p.id, p)
    this.emit()
  }

  // その人を名簿に持っていれば、読み直す（知らせ profile）。
  refreshOne(id: number): void {
    if (this.entries.has(id)) {
      this.cutRetryWait()
      this.request([id])
    }
  }

  // 名簿の全員を読み直す（hello・resync）。
  refreshAll(): void {
    this.cutRetryWait()
    this.request([...this.entries.keys()])
  }

  // 知らせが届いた（＝サーバーに届く）ので、失敗のあとの待ちを打ち切って、すぐ読みに行けるようにする。
  // 待っていた人（pending）はそのまま残るので、次の読みにまとめて入る。
  private cutRetryWait(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private request(ids: number[]): void {
    for (const id of ids) {
      this.pending.add(id)
    }
    // 止まっている間は、読む人を覚えるだけ（start で読みに行く）。
    if (!this.stopped && this.pending.size > 0 && this.flushTimer === null && this.retryTimer === null) {
      // 同じ描画で名前を出した人をまとめて 1 回で読むため、少しだけ待つ。
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        void this.flush()
      }, 0)
    }
  }

  private async flush(): Promise<void> {
    const ids = [...this.pending]
    this.pending.clear()
    let failed: number[] = []
    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH)
      const res = await listProfiles(chunk)
      if (this.stopped) {
        // 読んでいる間に止まった：この回と残りの人を覚え直し、start のあとに読む（取りこぼさない）。
        for (const id of ids.slice(i)) {
          this.pending.add(id)
        }
        return
      }
      if (res.ok) {
        for (const p of res.data) {
          this.apply(p)
        }
        continue
      }
      // 届かない・サーバーの中の失敗・ログインが切れた（401）・人が変わった（409）は、間を空けて読み直す。
      // 401・409 は、ほかの呼び出しと同じ仕組み（client.ts）が確かめ直す。確かめ直して同じ人のままだったときに、
      // 読む人の一覧から落としたままにすると、次の hello・resync までアバターなどが出ないため、捨てずに読み直す
      // （本当にログアウトした・人が変わったときは、画面ごと外れて名簿が止まる）。
      const retryable =
        res.error.kind === 'network' || res.error.status >= 500 || res.error.status === 401 || res.error.status === 409
      if (retryable) {
        failed = failed.concat(chunk)
      }
    }
    if (failed.length === 0) {
      this.retryCount = 0
      // 読んでいる間に足された人がいれば、続けて読む。
      if (this.pending.size > 0) {
        this.request([])
      }
      return
    }
    for (const id of failed) {
      this.pending.add(id)
    }
    const delay = RETRY_DELAYS_MS[Math.min(this.retryCount, RETRY_DELAYS_MS.length - 1)]
    this.retryCount++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.flush()
    }, delay)
  }

  // 読みに行くのを止める（画面が外れた）。読む人（pending）は覚えたまま。
  // 開発中の StrictMode は「付ける → 外す → 付け直す」をするので、止めたあと start で再開できる形にする
  // （止めたきりにすると、開発中の画面で名簿が二度と読みに行かない。12-13 の本物の画面の確かめで見つかった）。
  stop(): void {
    this.stopped = true
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  // 読みに行くのを始める（画面に付いた）。止まっている間に覚えた人を読む。
  start(): void {
    this.stopped = false
    this.request([])
  }
}

const RosterContext = createContext<Roster | null>(null)

// 名簿を 1 つ作って中の画面に配り、知らせで読み直す。人が変わったら作り直すよう、RealtimeProvider の中に置く。
export function RosterProvider({ children }: { children: ReactNode }) {
  const roster = useMemo(() => new Roster(), [])
  const { subscribe } = useRealtime()
  const { state, recheck } = useAuth()
  const self = state.status === 'authenticated' ? state.user : null
  const selfId = self?.id ?? null
  // 自分も最初から名簿に入れる（一覧の列の自分・メッセージの自分の名前を、保存したらすぐ新しくするため）。
  useEffect(() => {
    if (self !== null) {
      roster.seed(self.id, self.displayName, self.loginId)
    }
  }, [roster, self])
  useEffect(() => {
    const off = subscribe((event) => {
      if (event.type === 'profile') {
        roster.refreshOne(event.userId)
        // 自分のプロフィールが変わった（このタブか、ほかのタブで保存した）。ログインの状態に持っている
        // 自分の表示名も、画面はそのままで新しくする（名簿の外の画面＝招待のページなども古い名前を出さない）。
        if (event.userId === selfId) {
          void recheck()
        }
      } else if (event.type === 'resync') {
        roster.refreshAll()
      }
    })
    return off
  }, [roster, subscribe, selfId, recheck])
  useEffect(() => {
    roster.start()
    return () => roster.stop()
  }, [roster])
  return <RosterContext.Provider value={roster}>{children}</RosterContext.Provider>
}

export function useRoster(): Roster | null {
  return useContext(RosterContext)
}

const noop = () => () => {}

// その人の今のプロフィールを使う。名簿にまだいなければ、返事に入っていた名前（fallback）で入れる。
// 名簿の外（部品を 1 つだけ出すテストなど）では、fallback をそのまま使う。
export function usePerson(id: number, fallback: { displayName: string; loginId: string }): RosterEntry {
  const roster = useRoster()
  const entry = useSyncExternalStore(roster?.subscribe ?? noop, () => roster?.get(id))
  useEffect(() => {
    roster?.seed(id, fallback.displayName, fallback.loginId)
  }, [roster, id, fallback.displayName, fallback.loginId])
  if (entry !== undefined) {
    return entry
  }
  return {
    id,
    loginId: fallback.loginId,
    displayName: fallback.displayName,
    avatarUrl: null,
    statusEmoji: '',
    statusText: '',
    version: 0,
  }
}

// 名前を出す人たちを、まとめて名簿に入れる（一覧・候補など、1 人ずつの部品にしない場所で使う）。
export function useSeedPeople(people: readonly { id: number; displayName: string; loginId: string }[]): void {
  const roster = useRoster()
  useEffect(() => {
    for (const p of people) {
      roster?.seed(p.id, p.displayName, p.loginId)
    }
  }, [roster, people])
}

// 名前だけが要る場所（文の中など）で、名簿の今の表示名を返す。名簿にいなければ fallback。
export function useNameOf(): (id: number, fallback: string) => string {
  const roster = useRoster()
  // 名簿が変わったら描き直すため、版を読む（中身は使わない）。
  useSyncExternalStore(roster?.subscribe ?? noop, () => (roster === null ? 0 : roster.version()))
  return (id, fallback) => roster?.get(id)?.displayName ?? fallback
}
