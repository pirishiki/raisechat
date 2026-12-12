// 返事が届かずにあきらめたアップロードの「取り消し」を、サーバーに届くまで覚えておく
// （機能定義書の F-16「アップロードの失敗」。Q-195 の続き）。
//
// アップロードは、サーバーが受け取って保存したのに、返事だけが届かないことがある（通信が切れた・30 秒返事がない・
// 送り終えたあとに「×」を押した・サーバーの中の失敗・送っている途中でタブを閉じた）。画面はその添付の番号を知らないので、
// 番号では消せない。そのままだと、見えない添付が「送っていない添付は 30 個まで」の 1 つを、24 時間の片づけまでふさぐ。
// そこで、アップロードごとに作った合言葉で「取り消し」を頼む。サーバーは、その合言葉の行を消し、
// 合言葉を覚えて、あとから着いた元のアップロードも断る。
//
// 覚え方：ブラウザ全体（localStorage）に、合言葉ごとに 1 つの名前で書く（「raisechat:upload-cancels:人:合言葉」）。
// 1 つの一覧にまとめないのは、ほかのタブと同時に書き換えたときに、相手の書いた分を古い一覧で上書きしないため。
//   - 送り始める前に「送っている途中」として書く。送っているタブは、その合言葉の札（Web Locks：タブどうしの順番の札）を
//     送り終えるまで持つ。タブを閉じた・ブラウザが落ちたら、ブラウザが札を外す。
//   - ほかのタブ（と、読み込み直したあとの同じタブ）は、「送っている途中」の印を見つけたら、札を取ってみる。
//     取れたら持ち主はもういないので取り消す。取れなければ、まだ送っている途中なので触らない。
//     時計は使わない（裏のタブの時計の遅れ・PC の時計の飛びで、生きているアップロードを取り消さないため）。
//   - 成功した・サーバーがはっきり断った（行を作っていない）ら、印を消してから札を返す。
//   - 成功が届かないまま終えたら、取り消すものとして書き直し、その場で送る（覚えられなくても送る）。
//     届かなければ印を残し、次にアップロードを始める前に送り直す。
//   - ページを離れるとき（閉じる・読み込み直す）は、送っている途中のものの取り消しを sendBeacon（離れるときでも届く送り方）で送る。
//   - 24 時間たったものは送らない（サーバーの片づけが、もう消している）。
// 札（Web Locks）を使えないブラウザでは、ほかのタブの「送っている途中」が生きているか分からないので、触らない
// （生きているアップロードを消すより、24 時間の片づけを待つほうを選ぶ）。

import { expectedUser, request } from '../api/client.ts'

// 覚えておく長さ（サーバーの片づけ＝送っていない添付の 24 時間と同じ）。
const KEEP_MS = 24 * 60 * 60 * 1000
// 1 回に送る取り消しの数（たまっていても、アップロードを始めるのを長く待たせない）。
const BATCH = 10

type Entry = {
  // 書いた時刻（24 時間で忘れる）。
  at: number
  // 送っている途中か（送っているタブが札を持っている。持ち主がいなくなったら取り消す）。
  inflight: boolean
}

// このタブで、いま送っている途中の合言葉（合言葉 → 人の番号と、札を返す口）。
const inFlight = new Map<string, { userId: number; release: () => void }>()

// 人ごとに分ける（ほかの人の札では取り消せないため）。合言葉だけで、書いた中身ではないので、
// ログアウトでは消さない（同じ人が入り直したときに送り直す。lib/tabMemory.ts の NOT_USER_KEY_KINDS）。
function prefix(userId: number): string {
  return `raisechat:upload-cancels:${userId}:`
}

function lockName(key: string): string {
  return `raisechat-upload-${key}`
}

function locksApi(): LockManager | null {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  return locks !== undefined && typeof locks.request === 'function' ? locks : null
}

function writeEntry(userId: number, key: string, entry: Entry) {
  try {
    window.localStorage.setItem(prefix(userId) + key, JSON.stringify(entry))
  } catch {
    // 覚えられない（容量がいっぱい・使えない）。取り消しはその場で送り、ページを離れるときも送るので、
    // 届かなかった分だけが片づけ待ちになる。
  }
}

function removeEntry(userId: number, key: string) {
  try {
    window.localStorage.removeItem(prefix(userId) + key)
  } catch {
    // 使えない。
  }
}

// その人の印を全部読む。形が違うものは消す。
function listEntries(userId: number): { key: string; entry: Entry }[] {
  const out: { key: string; entry: Entry }[] = []
  const broken: string[] = []
  try {
    const storage = window.localStorage
    const p = prefix(userId)
    for (let i = 0; i < storage.length; i++) {
      const name = storage.key(i)
      if (name === null || !name.startsWith(p)) {
        continue
      }
      const key = name.slice(p.length)
      try {
        const data = JSON.parse(storage.getItem(name) ?? 'null') as Record<string, unknown> | null
        if (/^[A-Za-z0-9_-]{16,64}$/.test(key) && data !== null && typeof data.at === 'number' && Number.isFinite(data.at)) {
          out.push({ key, entry: { at: data.at, inflight: data.inflight === true } })
          continue
        }
      } catch {
        // 読めない。下で消す。
      }
      broken.push(name)
    }
    for (const name of broken) {
      storage.removeItem(name)
    }
  } catch {
    // 使えない。
  }
  return out
}

// 24 時間たったか（時計が大きく戻って、24 時間より先の時刻になったものも忘れる）。
function expired(entry: Entry, now: number): boolean {
  return now - entry.at >= KEEP_MS || entry.at - now > KEEP_MS
}

// 送り始める前に呼ぶ：合言葉の札を取り、送っている途中として覚える。札を取れてから送る
// （取る前に印だけが見えると、ほかのタブが「持ち主がいない」と見て取り消してしまう）。
export function beginUpload(userId: number, key: string): Promise<void> {
  const locks = locksApi()
  const start = (release: () => void) => {
    inFlight.set(key, { userId, release })
    writeEntry(userId, key, { at: Date.now(), inflight: true })
  }
  if (locks === null) {
    start(() => {})
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let started = false
    locks
      .request(
        lockName(key),
        () =>
          new Promise<void>((release) => {
            started = true
            start(release)
            resolve()
          }),
      )
      .catch(() => {
        // 札を取れなかった（ブラウザの都合）。札なしで送る（ほかのタブは、札が取れれば持ち主がいないと見るので、
        // 印は「送っている途中」にしない。送り終えたら、ふつうに消す・取り消す）。
        if (!started) {
          inFlight.set(key, { userId, release: () => {} })
          resolve()
        }
      })
  })
}

// 送り終えたときに呼ぶ。
//   done：成功した・サーバーがはっきり断った（行を作っていない）→ 印を消してから札を返す
//   cancel：成功が届かないまま終えた（届かない・30 秒・やめた・サーバーの中の失敗）→ 取り消すものとして書き直して送る
export async function endUpload(userId: number, key: string, outcome: 'done' | 'cancel'): Promise<void> {
  const own = inFlight.get(key)
  inFlight.delete(key)
  if (outcome === 'done') {
    // 札を返す前に消す（返したあとに印が残っていると、ほかのタブが成功したアップロードを取り消してしまう）。
    removeEntry(userId, key)
    own?.release()
    return
  }
  writeEntry(userId, key, { at: Date.now(), inflight: false })
  own?.release()
  if (expectedUser() !== userId) {
    return
  }
  if ((await sendCancel(key)) === 'done') {
    removeEntry(userId, key)
  }
}

async function sendCancel(key: string): Promise<'done' | 'retry'> {
  try {
    const res = await request<unknown>('POST', cancelPath(key))
    // 形が違うと断られた（400）ものは、送り直しても通らないので済みにする。
    if (res.ok || (res.error.kind === 'http' && res.error.status === 400)) {
      return 'done'
    }
  } catch {
    // 届かない。
  }
  return 'retry'
}

function cancelPath(key: string): string {
  return `/api/attachment-uploads/${encodeURIComponent(key)}/cancel`
}

// ページを離れるとき（閉じる・読み込み直す・ほかへ移る）：送っている途中のものは、もう返事を受け取れない。
// 取り消すものとして書き直し、sendBeacon で取り消しを送る（覚えられないブラウザでも届くように）。
// 戻る・進むで保たれるページ（persisted）は、あとで戻ってきて送り続けるかもしれないので、何もしない。
function onPageHide(event: PageTransitionEvent) {
  if (event.persisted) {
    return
  }
  for (const [key, { userId }] of inFlight) {
    writeEntry(userId, key, { at: Date.now(), inflight: false })
    if (expectedUser() === userId && typeof navigator.sendBeacon === 'function') {
      try {
        navigator.sendBeacon(cancelPath(key))
      } catch {
        // 送れない。印が残っているので、次の読み込みのあとに送る。
      }
    }
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', onPageHide)
}

// 「送っている途中」の印の持ち主（送っているタブ）が、もういないか。札が取れたら、いない。
async function ownerGone(key: string): Promise<boolean> {
  const locks = locksApi()
  if (locks === null) {
    // 分からない。生きているアップロードを消さないよう、触らない。
    return false
  }
  try {
    return await locks.request(lockName(key), { ifAvailable: true }, (lock) => lock !== null)
  } catch {
    return false
  }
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
  let sent = 0
  for (const { key, entry } of listEntries(userId)) {
    if (expired(entry, now)) {
      removeEntry(userId, key)
      continue
    }
    // このタブで送っている途中のものは、印の形によらず触らない。
    if (inFlight.has(key)) {
      continue
    }
    if (entry.inflight && !(await ownerGone(key))) {
      continue
    }
    if (sent >= BATCH) {
      return
    }
    sent++
    if ((await sendCancel(key)) !== 'done') {
      return
    }
    removeEntry(userId, key)
  }
}

// テストの間で、このタブの状態を消す。
export function resetUploadCancelsForTest() {
  for (const { release } of inFlight.values()) {
    release()
  }
  inFlight.clear()
  flushing.clear()
}
