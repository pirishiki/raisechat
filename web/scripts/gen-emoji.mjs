// 絵文字のデータを作る台本（機能定義書の F-17「使える絵文字」、要件定義書の Q-139・Q-140）。
//
// emojibase-data（版は package.json で固定）の日本語版から、次の 2 つを同じ一覧で作る。
//   - web/src/emoji/emojiData.json … 画面の「絵文字を選ぶ部品」が読むデータ（名前・タグ・種類つき）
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

const list = compact
  .filter((e) => e.group !== undefined && e.group !== COMPONENT_GROUP)
  .sort((a, b) => a.order - b.order)

const seen = new Set()
const emojis = []
for (const e of list) {
  // 同じ文字が 2 回あったら、データの作りが変わったということなので止める（黙って片方を捨てない）。
  if (seen.has(e.unicode)) throw new Error(`同じ絵文字が 2 回あります: ${e.hexcode}`)
  seen.add(e.unicode)
  // 改行は一覧の区切りに使うので、入っていたら止める。
  if (/[\r\n]/.test(e.unicode)) throw new Error(`改行を含む絵文字があります: ${e.hexcode}`)
  // [絵文字, 日本語の名前, タグ（空白でつなぐ）, 種類の番号]。大きさを抑えるため、配列にする。
  emojis.push([e.unicode, e.label, (e.tags ?? []).join(' '), groupIndex.get(e.group)])
}

const data = {
  version,
  groups: groups.map((g) => g.message),
  emojis,
}

mkdirSync(join(web, 'src', 'emoji'), { recursive: true })
writeFileSync(join(web, 'src', 'emoji', 'emojiData.json'), JSON.stringify(data) + '\n')
writeFileSync(
  join(root, 'server', 'internal', 'message', 'emojis.txt'),
  emojis.map((e) => e[0]).join('\n') + '\n',
)
console.log(`絵文字 ${emojis.length} 個・種類 ${groups.length} 個（emojibase-data ${version}）を書きました。`)
