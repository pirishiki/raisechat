// 返事が届かずにあきらめたアップロードの「取り消し」を、サーバーに届くまで覚えておく
// （機能定義書の F-16「アップロードの失敗」。Q-195 の続き）。
//
// アップロードは、サーバーが受け取って保存したのに、返事だけが届かないことがある（通信が切れた・30 秒返事がない・
// 送り終えたあとに「×」を押した）。画面はその添付の番号を知らないので、番号では消せない。そのままだと、
// 見えない添付が「送っていない添付は 30 個まで」の 1 つを、24 時間の片づけまでふさぐ。
// そこで、アップロードごとに作った合言葉で「取り消し」を頼む。サーバーは、その合言葉の行を消し、
// 合言葉を覚えて、あとから着いた元のアップロードも断る。
//
// 取り消しも届かないことがある（通信が切れたまま）。そのときは、このブラウザに覚えておき、
// 次にアップロードを始める前に送り直す（30 個の枠が問題になるのは、次にアップロードするときなので）。
// 24 時間たったものは送らない（サーバーの片づけが、もう消している）。

import { expectedUser, request } from '../api/client.ts'

// 覚えておく長さ（サーバーの片づけ＝送っていない添付の 24 時間と同じ）。
const KEEP_MS = 24 * 60 * 60 * 1000
// 覚える数の上限（こえたら古いものから忘れる。忘れた分は、サーバーの 24 時間の片づけに任せる）。
const LIMIT = 100

type Pending = { key: string; at: number }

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
    return data.flatMap((v: unknown) => {
      if (typeof v !== 'object' || v === null) {
        return []
      }
      const { key, at } = v as Record<string, unknown>
      return typeof key === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(key) && typeof at === 'number' && Number.isFinite(at)
        ? [{ key, at }]
        : []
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
    // 覚えられない（容量がいっぱい・使えない）。送れなかった取り消しは、サーバーの 24 時間の片づけに任せる。
  }
}

// アップロードを取り消す。まず覚えてから送る（送っている途中でタブを閉じても、次に送り直せるように）。
export async function cancelUpload(userId: number, key: string): Promise<void> {
  const others = readPending(userId).filter((p) => p.key !== key)
  writePending(userId, [...others, { key, at: Date.now() }].slice(-LIMIT))
  await flushUploadCancels(userId)
}

// 覚えている取り消しを送る。届いたもの（と、形が違うと断られたもの）は忘れる。
// 今の画面の人と違えば送らない（ほかのタブで人が変わった。その人の札では取り消せない。覚えたまま待つ）。
export async function flushUploadCancels(userId: number): Promise<void> {
  if (expectedUser() !== userId) {
    return
  }
  const now = Date.now()
  // 24 時間たったものは送らない（時計が戻って「未来の時刻」になったものは、念のため送る）。
  const list = readPending(userId).filter((p) => now - p.at < KEEP_MS)
  writePending(userId, list)
  for (const p of list) {
    let done = false
    try {
      const res = await request<unknown>('POST', `/api/attachment-uploads/${encodeURIComponent(p.key)}/cancel`)
      done = res.ok || (res.error.kind === 'http' && res.error.status === 400)
    } catch {
      // 届かない。覚えたまま、次に送り直す。
    }
    if (done) {
      // 送っている間に増えた分を消さないよう、読み直してから外す。
      writePending(
        userId,
        readPending(userId).filter((q) => q.key !== p.key),
      )
    }
  }
}
