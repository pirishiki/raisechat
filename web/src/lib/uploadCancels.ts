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
//   - ページを離れるとき（閉じる・読み込み直す）は何もしない。本当に閉じれば札が外れるので、次の読み込みのあとに取り消せる
//     （離れるときに取り消しを送ると、離れたように見えてページが続いたとき、生きているアップロードを取り消してしまう）。
//   - 送り直しは、札を持っている間にその印を読み直してから送る（先に読んだ一覧のまま送ると、その間に成功して
//     印を消したアップロードまで取り消してしまう）。
//   - 24 時間たったものは送らない（サーバーの片づけが、もう消している）。
// 札（Web Locks）を使えないブラウザでは、ほかのタブの「送っている途中」が生きているか分からないので、触らない
// （生きているアップロードを消すより、24 時間の片づけを待つほうを選ぶ）。

import { expectedUser, request } from '../api/client.ts'

// 覚えておく長さ（サーバーの片づけ＝送っていない添付の 24 時間と同じ）。
const KEEP_MS = 24 * 60 * 60 * 1000
// 1 回に送る取り消しの数（たまっていても、アップロードを始めるのを長く待たせない）。
const BATCH = 10
// 「残して、うしろを続けて送る」断り（keep）だった印を、次に送るまで空ける長さ。その間は飛ばす
// （空けないと、そういう印が 10 件たまったとき、毎回その 10 件で送る数を使い切り、うしろが 24 時間送られない）。
const KEEP_RETRY_MS = 10 * 60 * 1000

type Entry = {
  // 書いた時刻（24 時間で忘れる）。
  at: number
  // 送っている途中か（送っているタブが札を持っている。持ち主がいなくなったら取り消す）。
  inflight: boolean
  // 成功した（印を消せなかったときだけ、消す代わりに書く）。取り消さずに片づける。
  done?: true
  // この時刻までは送らない（keep だったとき）。
  retryAt?: number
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

function writeEntry(userId: number, key: string, entry: Entry): boolean {
  try {
    window.localStorage.setItem(prefix(userId) + key, JSON.stringify(entry))
    return true
  } catch {
    // 覚えられない（容量がいっぱい・使えない）。取り消しはその場で送るので、届かなかった分だけが片づけ待ちになる。
    return false
  }
}

function removeEntry(userId: number, key: string): boolean {
  try {
    window.localStorage.removeItem(prefix(userId) + key)
    return true
  } catch {
    // 使えない。
    return false
  }
}

// 1 つの印を読み直す（ない・形が違うなら null）。
function readEntry(userId: number, key: string): Entry | null {
  try {
    const data = JSON.parse(window.localStorage.getItem(prefix(userId) + key) ?? 'null') as Record<string, unknown> | null
    if (data === null || typeof data.at !== 'number' || !Number.isFinite(data.at)) {
      return null
    }
    return {
      at: data.at,
      inflight: data.inflight === true,
      ...(data.done === true ? { done: true as const } : {}),
      ...(typeof data.retryAt === 'number' && Number.isFinite(data.retryAt) ? { retryAt: data.retryAt } : {}),
    }
  } catch {
    return null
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
      const entry = /^[A-Za-z0-9_-]{16,64}$/.test(key) ? readEntry(userId, key) : null
      if (entry !== null) {
        out.push({ key, entry })
        continue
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
    // 札を取れなかった（ブラウザの都合）。札なしで送る（印は書かないので、ほかのタブは触らない。送り終えたら、ふつうに消す・取り消す）。
    const withoutLock = () => {
      if (!started) {
        started = true
        inFlight.set(key, { userId, release: () => {} })
        resolve()
      }
    }
    let requested: Promise<unknown>
    try {
      requested = locks.request(
        lockName(key),
        () =>
          new Promise<void>((release) => {
            started = true
            start(release)
            resolve()
          }),
      )
    } catch {
      withoutLock()
      return
    }
    requested.catch(withoutLock)
  })
}

// 送り終えたときに呼ぶ。
//   done：成功した・サーバーがはっきり断った（行を作っていない）→ 印を消してから札を返す
//   cancel：成功が届かないまま終えた（届かない・30 秒・やめた・サーバーの中の失敗）→ 取り消すものとして書き直して送る
export async function endUpload(userId: number, key: string, outcome: 'done' | 'cancel'): Promise<void> {
  const own = inFlight.get(key)
  if (outcome === 'done') {
    // 札を返す前に消す（返したあとに印が残っていると、ほかのタブが成功したアップロードを取り消してしまう）。
    // 消せなければ「成功した」の印に書き換える（送り直しは、取り消さずに片づける）。
    // 書き換えもできなければ、「送っている途中」の印が残っている。札を返さず、送っている途中のまま持ち続ける
    // （このタブが開いている間は、ほかのタブもこのタブも取り消さない。閉じたら、ほかのタブが取り消してしまうが、
    // ブラウザに何も書けない間は、それを止める手立てがない。そのときは書きかけ〈付けた添付の一覧〉もブラウザに残せないので、閉じたあとは、どのメッセージにも付けられない添付になる。取り消されても失うものはない）。
    if (!removeEntry(userId, key) && !writeEntry(userId, key, { at: Date.now(), inflight: false, done: true })) {
      return
    }
    inFlight.delete(key)
    own?.release()
    return
  }
  inFlight.delete(key)
  writeEntry(userId, key, { at: Date.now(), inflight: false })
  own?.release()
  if (expectedUser() !== userId) {
    return
  }
  if ((await sendCancel(key)) === 'done') {
    removeEntry(userId, key)
  }
}

// 取り消しを送った結果。
//   done：済んだ（消してよい）。通った・形が違うと断られた（400。送り直しても通らない）
//   stop：残して、うしろも送らない。どれを送っても同じに失敗するとき（届かない・サーバーの中の失敗・ログインが切れた・
//         人が変わった・多すぎる）
//   keep：残して、うしろは続けて送る。ほかの断り（途中の仕組みが断った など。サーバーの取り消しは、ふだんは返さない）。
//         済みにすると取り消しが黙って落ち、止めると 1 件がうしろを 24 時間ふさぐので、残して次の回にもう一度送る
type CancelResult = 'done' | 'stop' | 'keep'

async function sendCancel(key: string): Promise<CancelResult> {
  try {
    const res = await request<unknown>('POST', cancelPath(key))
    if (res.ok) {
      return 'done'
    }
    const e = res.error
    if (e.kind === 'network') {
      return 'stop'
    }
    if (e.status === 400) {
      return 'done'
    }
    if (e.status >= 500 || e.status === 401 || e.status === 409 || e.status === 429) {
      return 'stop'
    }
    return 'keep'
  } catch {
    // 届かない。
    return 'stop'
  }
}

function cancelPath(key: string): string {
  return `/api/attachment-uploads/${encodeURIComponent(key)}/cancel`
}

// 「送っている途中」の印の取り消しを、持ち主（送っているタブ）がもういないときだけ送る。
// 札が取れたら持ち主はいない。札を持ったまま印を読み直し、まだ「送っている途中」のときだけ送る
// （持ち主は、成功したら印を消してから札を返すので、札が取れたあとに印が残っていれば、成功していない）。
// 返すのは、送った結果（送らなかったら skip）。
async function cancelIfOwnerGone(userId: number, key: string): Promise<CancelResult | 'skip'> {
  const locks = locksApi()
  if (locks === null) {
    // 分からない。生きているアップロードを消さないよう、触らない。
    return 'skip'
  }
  try {
    return await locks.request(lockName(key), { ifAvailable: true }, async (lock): Promise<CancelResult | 'skip'> => {
      if (lock === null) {
        return 'skip'
      }
      const now = readEntry(userId, key)
      if (now === null || !now.inflight || now.done === true || inFlight.has(key)) {
        return 'skip'
      }
      return sendCancel(key)
    })
  } catch {
    return 'skip'
  }
}

// 送り直しは、人ごとに 1 つだけ動かす（同時に始めた 3 つのアップロードが、同じ取り消しを 3 回送らない）。
const flushing = new Map<number, Promise<void>>()

// 覚えている取り消しを送る（アップロードを始める前に呼ぶ）。
// 今の画面の人と違えば送らない（ほかのタブで人が変わった。その人の札では取り消せない。覚えたまま待つ）。
// 届かない・サーバーの中の失敗などなら、そこでやめる（通信が戻っていない。アップロードを長く待たせない）。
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
  for (const { key } of listEntries(userId)) {
    // 先に読んだ一覧は、待っている間に古くなる（成功して印が消えた・書き換わった）。1 件ずつ読み直す。
    const entry = readEntry(userId, key)
    if (entry === null) {
      continue
    }
    if (expired(entry, now) || entry.done === true) {
      removeEntry(userId, key)
      continue
    }
    // このタブで送っている途中のものは、印の形によらず触らない。
    if (inFlight.has(key)) {
      continue
    }
    // keep だったものは、決めた時刻までは飛ばす（送る数にも入れない）。
    if (entry.retryAt !== undefined && entry.retryAt > now) {
      continue
    }
    if (sent >= BATCH) {
      return
    }
    let result: CancelResult | 'skip'
    if (entry.inflight) {
      result = await cancelIfOwnerGone(userId, key)
    } else {
      sent++
      result = await sendCancel(key)
    }
    if (result === 'skip') {
      continue
    }
    if (entry.inflight) {
      sent++
    }
    if (result === 'stop') {
      return
    }
    if (result === 'keep') {
      // 持ち主はもういない（送っている途中の印でも、札が取れて送った）ので、取り消すものとして書き直す。
      writeEntry(userId, key, { at: entry.at, inflight: false, retryAt: Date.now() + KEEP_RETRY_MS })
      continue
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
