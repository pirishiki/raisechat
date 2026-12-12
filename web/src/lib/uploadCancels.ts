// 返事が届かずにあきらめたアップロードの「取り消し」を、サーバーに届くまで覚えておく
// （機能定義書の F-16「アップロードの失敗」。Q-195 の続き）。
//
// アップロードは、サーバーが受け取って保存したのに、返事だけが届かないことがある（通信が切れた・30 秒返事がない・
// 送り終えたあとに「×」を押した・サーバーの中の失敗・送っている途中でタブを閉じた）。画面はその添付の番号を知らないので、
// 番号では消せない。そのままだと、見えない添付が「送っていない添付は 30 個まで」の 1 つを、24 時間の片づけまでふさぐ。
// そこで、アップロードごとに作った合言葉で「取り消し」を頼む。サーバーは、その合言葉の行を消し、
// 合言葉を覚えて、あとから着いた元のアップロードも断る。
//
// 覚え方（ブラウザ全体の localStorage に、人ごとに 1 つの一覧）：
//   - 送り始める前に「送っている途中」として書く（どのタブのものかと、心拍の時刻つき）。
//     送っているタブは、10 秒ごとに心拍を書き直す。タブを閉じた・ブラウザが落ちたら心拍が止まるので、
//     60 秒止まったものは、あきらめたものとして取り消す（ほかのタブが送っている途中のものは、心拍が動いているので取り消さない）。
//   - 成功した・サーバーがはっきり断った（行を作っていない）ら、一覧から外す。
//   - 成功が届かないまま終えたら、すぐ取り消しを送る（覚えられなくても送る）。届かなければ一覧に残し、次に送り直す。
//   - 次にアップロードを始める前に、残っている取り消しを送る（30 個の枠が問題になるのは、次にアップロードするときなので）。
//   - 24 時間たったものは送らない（サーバーの片づけが、もう消している）。

import { expectedUser, request } from '../api/client.ts'

// 覚えておく長さ（サーバーの片づけ＝送っていない添付の 24 時間と同じ）。
const KEEP_MS = 24 * 60 * 60 * 1000
// 送っているタブが心拍を書き直す間。
export const UPLOAD_BEAT_MS = 10_000
// 心拍がこれだけ止まったら、そのタブはもうない（閉じた・落ちた）とみなす。
export const UPLOAD_ABANDON_MS = 60_000
// 1 回に送る取り消しの数（たまっていても、アップロードを始めるのを長く待たせない）。
const BATCH = 10

// このページ（タブの 1 回の読み込み）の印。読み込み直すと変わる（前の読み込みの「送っている途中」は、心拍が止まって取り消される）。
const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

type Pending = {
  key: string
  // 書いた時刻（24 時間で忘れる）。
  at: number
  // 送っている途中のときだけある：送っているタブの印と、心拍の時刻。
  tab?: string
  beat?: number
}

// このタブで、いま送っている途中の合言葉（合言葉 → 人の番号）。
const inFlight = new Map<string, number>()
let beatTimer: ReturnType<typeof setInterval> | null = null

// 人ごとに分ける（ほかの人の札では取り消せないため）。合言葉だけで、書いた中身ではないので、
// ログアウトでは消さない（同じ人が入り直したときに送り直す。lib/tabMemory.ts の NOT_USER_KEY_KINDS）。
function storageKey(userId: number): string {
  return `raisechat:upload-cancels:${userId}`
}

function readPending(userId: number): Pending[] {
  try {
    const raw = window.localStorage.getItem(storageKey(userId))
    if (raw === null) {
      return []
    }
    const data: unknown = JSON.parse(raw)
    if (!Array.isArray(data)) {
      return []
    }
    return data.flatMap((v: unknown): Pending[] => {
      if (typeof v !== 'object' || v === null) {
        return []
      }
      const { key, at, tab, beat } = v as Record<string, unknown>
      if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(key) || typeof at !== 'number' || !Number.isFinite(at)) {
        return []
      }
      if (typeof tab === 'string' && typeof beat === 'number' && Number.isFinite(beat)) {
        return [{ key, at, tab, beat }]
      }
      return [{ key, at }]
    })
  } catch {
    return []
  }
}

function writePending(userId: number, list: Pending[]) {
  try {
    if (list.length === 0) {
      window.localStorage.removeItem(storageKey(userId))
    } else {
      window.localStorage.setItem(storageKey(userId), JSON.stringify(list))
    }
  } catch {
    // 覚えられない（容量がいっぱい・使えない）。取り消しはその場で送るので、送れなかった分だけが片づけ待ちになる。
  }
}

// 一覧を読んで、変えて、書き戻す（ほかのタブが書いた分を消さないよう、変えるたびに読み直す）。
function update(userId: number, change: (list: Pending[]) => Pending[]) {
  writePending(userId, change(readPending(userId)))
}

// 24 時間たったか（時計が大きく戻って、24 時間より先の時刻になったものも忘れる）。
function expired(p: Pending, now: number): boolean {
  return now - p.at >= KEEP_MS || p.at - now > KEEP_MS
}

// 心拍：このタブで送っている途中のものの心拍を書き直す。送っているものがなくなったら止める。
function beat() {
  const now = Date.now()
  const users = new Set(inFlight.values())
  for (const userId of users) {
    update(userId, (list) => list.map((p) => (p.tab === TAB_ID && inFlight.has(p.key) ? { ...p, beat: now } : p)))
  }
  if (inFlight.size === 0 && beatTimer !== null) {
    clearInterval(beatTimer)
    beatTimer = null
  }
}

// ページを離れる（閉じる・読み込み直す・ほかへ移る）とき：送っている途中のものは、もう返事を受け取れない。
// 心拍が止まるのを待たずに、取り消すものとして書き直す（次の読み込みのすぐあとから送れる）。
function onPageHide() {
  const users = new Set(inFlight.values())
  for (const userId of users) {
    update(userId, (list) => list.map((p) => (p.tab === TAB_ID && inFlight.has(p.key) ? { key: p.key, at: p.at } : p)))
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', onPageHide)
}

// 送り始める前に呼ぶ：送っている途中として覚える。
export function beginUpload(userId: number, key: string) {
  const now = Date.now()
  inFlight.set(key, userId)
  update(userId, (list) => [...list.filter((p) => p.key !== key), { key, at: now, tab: TAB_ID, beat: now }])
  if (beatTimer === null) {
    beatTimer = setInterval(beat, UPLOAD_BEAT_MS)
  }
}

// 送り終えたときに呼ぶ。
//   done：成功した・サーバーがはっきり断った（行を作っていない）→ 忘れる
//   cancel：成功が届かないまま終えた（届かない・30 秒・やめた・サーバーの中の失敗）→ 取り消しを送る
export async function endUpload(userId: number, key: string, outcome: 'done' | 'cancel'): Promise<void> {
  inFlight.delete(key)
  if (outcome === 'done') {
    update(userId, (list) => list.filter((p) => p.key !== key))
    return
  }
  // 取り消すものとして書き直す（送っている途中の印を外す）。覚えられなくても、下でその場で送る。
  update(userId, (list) => [...list.filter((p) => p.key !== key), { key, at: Date.now() }])
  if (expectedUser() !== userId) {
    return
  }
  if ((await sendCancel(key)) === 'done') {
    update(userId, (list) => list.filter((p) => p.key !== key))
  }
}

async function sendCancel(key: string): Promise<'done' | 'retry'> {
  try {
    const res = await request<unknown>('POST', `/api/attachment-uploads/${encodeURIComponent(key)}/cancel`)
    // 形が違うと断られた（400）ものは、送り直しても通らないので済みにする。
    if (res.ok || (res.error.kind === 'http' && res.error.status === 400)) {
      return 'done'
    }
  } catch {
    // 届かない。
  }
  return 'retry'
}

// 送り直しは、人ごとに 1 つだけ動かす（同時に始めた 3 つのアップロードが、同じ取り消しを 3 回送らない）。
const flushing = new Map<number, Promise<void>>()

// 覚えている取り消しを送る（アップロードを始める前に呼ぶ）。
// 今の画面の人と違えば送らない（ほかのタブで人が変わった。その人の札では取り消せない。覚えたまま待つ）。
// 1 つでも届かなければ、そこでやめる（通信が戻っていない。アップロードを長く待たせない）。
export function flushUploadCancels(userId: number): Promise<void> {
  const running = flushing.get(userId)
  if (running !== undefined) {
    return running
  }
  const p = doFlush(userId).finally(() => flushing.delete(userId))
  flushing.set(userId, p)
  return p
}

async function doFlush(userId: number): Promise<void> {
  if (expectedUser() !== userId) {
    return
  }
  const now = Date.now()
  update(userId, (list) => list.filter((p) => !expired(p, now)))
  const due = readPending(userId).filter((p) => {
    if (p.tab === undefined) {
      return true
    }
    if (p.tab === TAB_ID) {
      // このタブのもの：送っている途中なら待つ。途中でないのに印が残っていたら（書き直しに失敗した）、取り消す。
      return !inFlight.has(p.key)
    }
    // ほかのタブ（か、前の読み込み）のもの：心拍が止まっていたら、あきらめたものとして取り消す。
    // 時計が戻って心拍が「先」になったものも、同じくらい離れていれば止まったとみなす（送っているタブは 10 秒ごとに書き直す）。
    return Math.abs(now - (p.beat ?? 0)) > UPLOAD_ABANDON_MS
  })
  for (const p of due.slice(0, BATCH)) {
    if ((await sendCancel(p.key)) !== 'done') {
      return
    }
    update(userId, (list) => list.filter((q) => q.key !== p.key))
  }
}

// テストの間で、このタブの状態を消す。
export function resetUploadCancelsForTest() {
  inFlight.clear()
  flushing.clear()
  if (beatTimer !== null) {
    clearInterval(beatTimer)
    beatTimer = null
  }
}

// テストが「ほかのタブ」と見分けるために使う。
export function uploadTabIdForTest(): string {
  return TAB_ID
}
