// 途中で切れた画像に気づくための見張り（機能定義書の F-16「読み込めなかったとき」。L-179）。
//
// Firefox は、途中で切れた画像を「読めた」（onload）と言い、半分だけの絵を出す。そこで、ブラウザーの合図ではなく、
// 届いた量（計測の decodedBodySize）と、サーバーが知らせる本当の大きさ（Server-Timing の size）をくらべる。
//   - 見張りは、アプリ全体で 1 つ。最初の画像を読み始める前に始める。
//   - 「切れた」という印は覚えない（覚えると、「もう一度」で読み直した画像まで、古い印で失敗にしてしまう）。
//   - 計測がない・見出しがない・量が 0（写しを使った 304 など）のときは、分からないので何も言わない（今までどおり絵を出す）。

// 画像の読み 1 回。cut：途中で切れた。full：全部届いた。unknown：量か大きさが分からない。
export type ImageRead = { startTime: number; responseEnd: number; got: 'cut' | 'full' | 'unknown' }
type ReadListener = (read: ImageRead) => void

// 画像の場所（全部書いた URL）ごとの、知らせを待っている画像。画像が外れたら消すので、増え続けない。
const listeners = new Map<string, Set<ReadListener>>()
let observer: PerformanceObserver | null = null

function gotOf(entry: PerformanceResourceTiming): ImageRead['got'] {
  // 途中の中継が別の Server-Timing を足すことがあるので、名前で選ぶ。
  const size = entry.serverTiming?.find((t) => t.name === 'size')?.duration
  if (size === undefined || entry.decodedBodySize === 0) {
    return 'unknown'
  }
  return entry.decodedBodySize < size ? 'cut' : 'full'
}

function start(): void {
  if (observer !== null || typeof PerformanceObserver === 'undefined') {
    return
  }
  try {
    const next = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
        // 理由の聞き直し（probeAttachment の 1 バイトの読み）は fetch で、画像の読みではない。
        // 「img だけを見る」としないのは、Firefox が、読み込み直したときの画像の計測を other と名のるため。
        if (entry.initiatorType === 'fetch') {
          continue
        }
        const read = { startTime: entry.startTime, responseEnd: entry.responseEnd, got: gotOf(entry) }
        for (const listener of listeners.get(entry.name) ?? []) {
          listener(read)
        }
      }
    })
    next.observe({ type: 'resource' })
    observer = next
  } catch {
    // 計測を使えないブラウザーでは見張らない（画像は今までどおり出す）。
  }
}

// src の画像の読みが終わるたびに知らせる（切れたかどうかも）。返す関数で、やめる。
export function watchImageReads(src: string, listener: ReadListener): () => void {
  start()
  const url = new URL(src, document.baseURI).href
  const set = listeners.get(url) ?? new Set<ReadListener>()
  set.add(listener)
  listeners.set(url, set)
  return () => {
    set.delete(listener)
    if (set.size === 0 && listeners.get(url) === set) {
      listeners.delete(url)
    }
  }
}

// テスト用：見張りを止め、名簿を空にする。残っていた画像の数を返す（片づけもれを見つける）。
// 画像がなくなったのに消えていない場所も、1 つと数える（増え続けるのを見つける）。
export function resetImageReadsForTest(): number {
  const left = [...listeners.values()].reduce((n, set) => n + Math.max(1, set.size), 0)
  observer?.disconnect()
  observer = null
  listeners.clear()
  return left
}
