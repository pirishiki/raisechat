// 検索の言葉の分け方と、当たった所の見つけ方（機能定義書 F-19「言葉の分け方」・画面設計書 S-06「当たった言葉に色をつける」）。
//
// 分け方は、サーバーの SplitSearchWords（server/internal/message/search.go）と同じにする。
// 両方のテストが、同じ表（server/internal/message/testdata/search_words.json）を読んで確かめる（同じ表を 2 か所に書かない）。

// 空白の文字。Go の unicode.IsSpace と同じ組（Unicode の White_Space）。
// JavaScript の \s や trim() は BOM（U+FEFF）も空白と見るので、使わない（Go とずれるため）。
const SPACE = /^\p{White_Space}$/u
const ONLY_SPACES = /^\p{White_Space}*$/u

// 言葉を囲む記号（半角の "・全角の ＂・“・”。日本語の入力で出る形も同じに扱う）。
function isQuote(ch: string): boolean {
  return ch === '"' || ch === '＂' || ch === '“' || ch === '”'
}

// 探す文を言葉に分ける（Go の SplitSearchWords と同じ）。
//   - 囲みの外では、空白で区切る。
//   - 囲みの記号が来たら、そこまでの言葉を区切り、次の囲みの記号まで（空白も含めて）を 1 つの言葉にする。閉じていなければ最後まで。
//   - 空の言葉・空白だけの言葉は捨てる。同じ言葉は 1 つにまとめる。
export function splitSearchWords(q: string): string[] {
  const words: string[] = []
  const seen = new Set<string>()
  let cur = ''
  let inQuote = false
  const flush = () => {
    const w = cur
    cur = ''
    if (ONLY_SPACES.test(w) || seen.has(w)) {
      return
    }
    seen.add(w)
    words.push(w)
  }
  // for…of は、1 文字ずつ（サロゲートの組を割らずに）回る。Go の range と同じ単位。
  for (const ch of q) {
    if (isQuote(ch)) {
      flush()
      inQuote = !inQuote
    } else if (!inQuote && SPACE.test(ch)) {
      flush()
    } else {
      cur += ch
    }
  }
  flush()
  return words
}

// 1 文字を、色をつけるための比べる形にする（S-06「色をつけるときの、英字の大文字小文字のそろえ方」）。
// 小文字に直したあとも 1 文字のものだけを使い、2 文字以上になる文字（「İ」など）は、そのままの形で比べる。
// 前後の文字で小文字の形が変わる文字（「Σ」は語の終わりで ς、ほかで σ になる。Unicode で言語によらずこうなるのは Σ だけ）も、
// 直さずにそのままの形で比べる。DB の lower() とそろえ方が違うことがあるが、そのときは色がつかないだけ（S-06 の決まり）。
const CONTEXT_CASED = new Set(['Σ'])
function foldChar(ch: string): string {
  if (CONTEXT_CASED.has(ch)) {
    return ch
  }
  const lower = ch.toLowerCase()
  // 文字の数（サロゲートの組は 1 文字）で比べる。
  let count = 0
  for (const _ of lower) {
    count += 1
    if (count > 1) {
      return ch
    }
  }
  return lower
}

// 文字列を 1 文字ずつの比べる形にする。chars[i] は i 番目の文字の比べる形、starts[i] はその文字の元の位置（UTF-16 の位置）。
function foldChars(text: string): { chars: string[]; starts: number[] } {
  const chars: string[] = []
  const starts: number[] = []
  let pos = 0
  for (const ch of text) {
    chars.push(foldChar(ch))
    starts.push(pos)
    pos += ch.length
  }
  starts.push(pos)
  return { chars, starts }
}

export type HitRange = { start: number; end: number }

// text の中で、words のどれかに当たる所を返す（UTF-16 の位置。重なる・続く所はつないで 1 つにする）。
// 位置は、そろえる前の元の文字で数えるので、そろえ方が DB と違う文字があっても、別の所に色はつかない。
export function findHits(text: string, words: readonly string[]): HitRange[] {
  if (text === '' || words.length === 0) {
    return []
  }
  const { chars, starts } = foldChars(text)
  const ranges: HitRange[] = []
  for (const word of words) {
    const w = foldChars(word).chars
    if (w.length === 0 || w.length > chars.length) {
      continue
    }
    // 1 文字ずつずらして比べる（本文は 4,000 文字まで・言葉は 10 個まで・100 文字までなので、この形で足りる）。
    for (let i = 0; i + w.length <= chars.length; i++) {
      let same = true
      for (let j = 0; j < w.length; j++) {
        if (chars[i + j] !== w[j]) {
          same = false
          break
        }
      }
      if (same) {
        ranges.push({ start: starts[i], end: starts[i + w.length] })
      }
    }
  }
  return mergeRanges(widenToGraphemes(text, ranges))
}

// 当たった範囲を、見た目の 1 文字（書記素。ZWJ でつないだ絵文字・合わせるアクセント・旗など）の切れ目まで広げる（Q-254）。
// 1 文字の途中で囲みを切ると、絵文字が割れて見えたり、アクセントだけが囲みの外に出たりするため。
function widenToGraphemes(text: string, ranges: HitRange[]): HitRange[] {
  if (ranges.length === 0 || typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') {
    return ranges
  }
  // 見た目の 1 文字ごとの始まりの位置（UTF-16）と、終わり（text.length）。小さい順に並ぶ。
  const bounds: number[] = []
  for (const seg of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
    bounds.push(seg.index)
  }
  bounds.push(text.length)
  // pos 以下で最大の切れ目（start 用）と、pos 以上で最小の切れ目（end 用）を、二分探索で探す。
  const floor = (pos: number): number => {
    let lo = 0
    let hi = bounds.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (bounds[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    return bounds[lo]
  }
  const ceil = (pos: number): number => {
    let lo = 0
    let hi = bounds.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (bounds[mid] >= pos) hi = mid
      else lo = mid + 1
    }
    return bounds[lo]
  }
  return ranges.map((r) => ({ start: floor(r.start), end: ceil(r.end) }))
}

// 重なる・続く範囲をつなぐ（「会」と「会議」が同じ所に当たっても、1 つの囲みにする）。
export function mergeRanges(ranges: HitRange[]): HitRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const out: HitRange[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && r.start <= last.end) {
      last.end = Math.max(last.end, r.end)
    } else {
      out.push({ ...r })
    }
  }
  return out
}
