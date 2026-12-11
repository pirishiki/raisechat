// 絵文字を選ぶ部品のデータ（画面設計書の「絵文字を選ぶ部品」、要件定義書の Q-139）。
//
// データ（emojiData.json）は、web/scripts/gen-emoji.mjs が emojibase-data の日本語版から作る。
// 134KB あるので、最初の画面には入れず、部品を初めて開いたときに読む（別のファイルに分けて、あとから読む）。

export type EmojiEntry = {
  // 絵文字そのもの（リアクションで送る文字）。
  emoji: string
  // 日本語の名前（ボタンの読み上げの名前）。
  name: string
  // 探すときに比べる文字（名前とタグを、ひらがな・小文字にそろえたもの）。
  search: string
  // 種類の番号（groups の何番目か）。
  group: number
}

export type EmojiData = {
  // 種類の名前（「スマイリーと感情」など）。並びはデータの順。
  groups: string[]
  emojis: EmojiEntry[]
}

type RawData = {
  version: string
  groups: string[]
  emojis: [string, string, string, number][]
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
  return {
    groups: raw.groups,
    emojis: raw.emojis.map(([emoji, name, tags, group]) => ({
      emoji,
      name,
      search: normalizeForSearch(`${name} ${tags}`),
      group,
    })),
  }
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
