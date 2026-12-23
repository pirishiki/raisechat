// 絵文字を選ぶ部品のデータ（画面設計書の「絵文字を選ぶ部品」、要件定義書の Q-139）。
//
// データ（emojiData.json）は、web/scripts/gen-emoji.mjs が emojibase-data の日本語版から作る。
// 約 160KB あるので、最初の画面には入れず、部品を初めて開いたときに読む（別のファイルに分けて、あとから読む）。

import type { EmojiTone } from '../lib/emojiMemory.ts'

export type EmojiEntry = {
  // 絵文字そのもの（リアクションで送る文字）。
  emoji: string
  // 日本語の名前（ボタンの読み上げの名前）。
  name: string
  // 探すときに比べる文字（名前とタグを、ひらがな・小文字にそろえたもの）。
  search: string
  // 種類の番号（groups の何番目か）。
  group: number
  // 肌の色を変えた文字（薄い → 濃いの 5 つ）。変えられない絵文字は空。文字は組み立てず、データのものを使う
  // （☝️ → ☝🏽 のように、足すだけではできないものがある）。
  skins: readonly string[]
}

export type EmojiData = {
  // 種類の名前（「スマイリーと感情」など）。並びはデータの順。
  groups: string[]
  emojis: EmojiEntry[]
  // 文字から引く表（元の絵文字と、肌の色を変えたもの全部）。
  byText: ReadonlyMap<string, EmojiCell>
}

type RawData = {
  version: string
  groups: string[]
  emojis: ([string, string, string, number] | [string, string, string, number, string[]])[]
}

// 肌の色の名前（番号は lib/emojiMemory.ts の EmojiTone と同じ。0 は元の色）。絵文字の読み上げの名前にも付ける。
export const TONE_NAMES = ['元の色', '薄い肌色', 'やや薄い肌色', '中間の肌色', 'やや濃い肌色', '濃い肌色'] as const

const NO_SKINS: readonly string[] = []

// 窓に並べる 1 つ：出す・送る文字と、読み上げの名前。
export type EmojiCell = { emoji: string; name: string }

// 選んである肌の色を当てる。変えられない絵文字は、そのまま。
export function withTone(entry: EmojiEntry, tone: EmojiTone): EmojiCell {
  const emoji = tone === 0 ? undefined : entry.skins[tone - 1]
  return emoji === undefined ? entry : { emoji, name: `${entry.name}: ${TONE_NAMES[tone]}` }
}

// 「最近使った絵文字」の文字から、並べる 1 つを引く。使った文字のまま出す（今の肌の色は当てない。Q-531 の⑯）。
// 今のデータにない文字は出さない（⑰）。
export function findCells(data: EmojiData, texts: readonly string[]): EmojiCell[] {
  return texts.flatMap((text) => {
    const cell = data.byText.get(text)
    return cell === undefined ? [] : [cell]
  })
}

// 探すときの文字のそろえ方：全角・半角をそろえ（NFKC）、英字は小文字、カタカナはひらがなにする
// （「ハート」でも「はーと」でも見つかるように。画面設計書「ひらがなとカタカナは同じと見る」）。
export function normalizeForSearch(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
}

export function toEmojiData(raw: RawData): EmojiData {
  const emojis = raw.emojis.map(([emoji, name, tags, group, skins]) => ({
    emoji,
    name,
    search: normalizeForSearch(`${name} ${tags}`),
    group,
    skins: skins ?? NO_SKINS,
  }))
  const byText = new Map<string, EmojiCell>()
  for (const entry of emojis) {
    byText.set(entry.emoji, entry)
    entry.skins.forEach((text, i) => byText.set(text, withTone(entry, (i + 1) as EmojiTone)))
  }
  return { groups: raw.groups, emojis, byText }
}

let loading: Promise<EmojiData> | null = null

// データを読む。2 回目からは、前に読んだものを使う。失敗したら覚えを捨てる（「もう一度試す」で読み直せるように）。
export function loadEmojiData(): Promise<EmojiData> {
  if (loading === null) {
    loading = import('./emojiData.json').then(
      // JSON の型は「文字か数の配列」としか分からないので、作った台本の形（RawData）として読む。
      (mod) => toEmojiData((mod as unknown as { default: RawData }).default),
      (err: unknown) => {
        loading = null
        throw err
      },
    )
  }
  return loading
}

// 探す欄の文字に合う絵文字を、データの並びのまま返す。空なら null（種類ごとに全部を出す）。
export function searchEmojis(data: EmojiData, query: string): EmojiEntry[] | null {
  const words = normalizeForSearch(query).split(/\s+/).filter((w) => w !== '')
  if (words.length === 0) {
    return null
  }
  // 空白で区切った言葉が、全部含まれるものだけ。
  return data.emojis.filter((e) => words.every((w) => e.search.includes(w)))
}
