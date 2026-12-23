// 絵文字のデータを作る台本（機能定義書の F-17「使える絵文字」、要件定義書の Q-139・Q-140）。
//
// emojibase-data（版は package.json で固定）の日本語版から、次の 2 つを同じ一覧で作る。
//   - web/src/emoji/emojiData.json … 画面の「絵文字を選ぶ部品」が読むデータ（名前・タグ・種類・肌の色を変えた文字つき）
//   - server/internal/message/emojis.txt … サーバーが「使える絵文字か」を確かめる一覧（1 行に 1 つ）
// 2 つが同じかは、画面のテスト（emoji.data.test.ts）が確かめる。
//
// 使い方（web のフォルダーで）：node scripts/gen-emoji.mjs
// データの版を上げたときだけ動かし、作ったファイルをコミットする。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const web = join(here, '..')
const root = join(web, '..')

const compact = require('emojibase-data/ja/compact.json')
const messages = require('emojibase-data/ja/messages.json')
const version = JSON.parse(readFileSync(require.resolve('emojibase-data/package.json'), 'utf8')).version

// 「コンポーネント」（肌の色・髪の部品だけの文字。order 2）と、種類のない文字（地域指標の A〜Z など）は除く。
const COMPONENT_GROUP = 2

// 種類は、データの並び順（order）のまま。除いた種類は入れない。
const groups = messages.groups
  .filter((g) => g.order !== COMPONENT_GROUP)
  .sort((a, b) => a.order - b.order)
const groupIndex = new Map(groups.map((g, i) => [g.order, i]))

// 使う絵文字の版の上限（Q-139。F-17「使える絵文字」）。
// 新しい版の絵文字は、多くの PC・スマホの文字がまだ描けず、「⊠」などの四角に見える（2026-12 に Windows 11 で、
// 版 17 の「ひび割れた顔」が四角になった）。付けた人にも見た人にも、何を付けたか分からないので、入れない。
// 15.1 は、Windows 11・iOS 17.4・Android 15 から描ける版。上げるときは、実物の画面で四角にならないかを確かめる。
const MAX_EMOJI_VERSION = 15.1
// 版は compact.json にないので、詳しいデータ（data.json）から hexcode ごとに引く。
const full = require('emojibase-data/ja/data.json')
const versionOf = new Map(full.map((e) => [e.hexcode, e.version]))

// 肌の色を変えた文字（Q-530・Q-531 の⑭）。薄い → 濃いの 5 色を、この順で持つ。
// 入れるのは一色のものだけ（二色の手などは、窓で 1 つの色を選んでも決まらない）。版は、元の絵文字ではなく変種ごとに見る
// （👯 のように、元は古くても変種だけが新しいものがある）。文字は組み立てず、データのものを使う（☝️ → ☝🏽 は、足すだけではできない）。
const TONES = 5
const skinsOf = new Map(
  full.map((e) => {
    const single = (e.skins ?? []).filter((s) => !Array.isArray(s.tone) && s.version <= MAX_EMOJI_VERSION)
    const skins = Array.from({ length: TONES }, (_, i) => single.find((s) => s.tone === i + 1)?.emoji)
    if (single.length === 0) return [e.hexcode, []]
    // 一部の色だけがあるのは、データの作りが変わったということなので止める。
    if (single.length !== TONES || skins.includes(undefined)) throw new Error(`肌の色が 5 つそろいません: ${e.hexcode}`)
    return [e.hexcode, skins]
  }),
)

const list = compact
  .filter((e) => e.group !== undefined && e.group !== COMPONENT_GROUP)
  .filter((e) => {
    const v = versionOf.get(e.hexcode)
    // 版が分からない絵文字は、データの作りが変わったということなので止める（黙って入れる・捨てるをしない）。
    if (typeof v !== 'number') throw new Error(`版の分からない絵文字があります: ${e.hexcode}`)
    return v <= MAX_EMOJI_VERSION
  })
  .sort((a, b) => a.order - b.order)

const seen = new Set()
const emojis = []
for (const e of list) {
  const skins = skinsOf.get(e.hexcode)
  for (const text of [e.unicode, ...skins]) {
    // 同じ文字が 2 回あったら、データの作りが変わったということなので止める（黙って片方を捨てない）。
    if (seen.has(text)) throw new Error(`同じ絵文字が 2 回あります: ${e.hexcode}`)
    seen.add(text)
    // 改行は一覧の区切りに使うので、入っていたら止める。
    if (/[\r\n]/.test(text)) throw new Error(`改行を含む絵文字があります: ${e.hexcode}`)
  }
  // [絵文字, 日本語の名前, タグ（空白でつなぐ）, 種類の番号, 肌の色を変えた 5 つ（ないときは付けない）]。大きさを抑えるため、配列にする。
  const row = [e.unicode, e.label, (e.tags ?? []).join(' '), groupIndex.get(e.group)]
  emojis.push(skins.length > 0 ? [...row, skins] : row)
}

const data = {
  version,
  maxEmojiVersion: MAX_EMOJI_VERSION,
  groups: groups.map((g) => g.message),
  emojis,
}

mkdirSync(join(web, 'src', 'emoji'), { recursive: true })
writeFileSync(join(web, 'src', 'emoji', 'emojiData.json'), JSON.stringify(data) + '\n')
writeFileSync(
  join(root, 'server', 'internal', 'message', 'emojis.txt'),
  // 元の絵文字のすぐ後ろに、肌の色を変えた 5 つを並べる。
  emojis.flatMap((e) => [e[0], ...(e[4] ?? [])]).join('\n') + '\n',
)
console.log(
  `絵文字 ${emojis.length} 個（ほかに肌の色を変えたもの ${seen.size - emojis.length} 個）・種類 ${groups.length} 個（emojibase-data ${version}・版 ${MAX_EMOJI_VERSION} まで）を書きました。`,
)
