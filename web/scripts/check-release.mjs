// 公開の前の確かめ（機能定義書 A-20「公開のときに書くもの」・Q-358）。
// プライバシーポリシー・利用規約の本文に、仮の文の目印（【公開のときに書く：…】）が残っていたら、
// 残っている所を全部出して、終わりの番号 1 で止まる。公開するときの手順で動かす（npm run check:release。L-13・作る順番の表の 20）。
// ふだんのテストは目印の数を数えるだけで落とさない（公開するまでは、目印があるのが正しいため）。
//
// 目印の形が崩れていても（コロンが半角・閉じの 】 がない・2 行に分かれた、など）見逃さないよう、
// ここでは「公開のときに書く」の語がどこかに残っていれば落とす（形をきちんと見るのは policyDoc.ts の findReleaseMarkers）。
// 調べるファイルは、引数で渡せる（テストが試しのファイルで確かめるため）。渡さなければ、本物の 2 つ。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const WORD = '公開のときに書く'
const defaults = ['../../docs/privacy-policy.md', '../../docs/terms.md'].map((file) => fileURLToPath(new URL(file, import.meta.url)))
const files = process.argv.length > 2 ? process.argv.slice(2) : defaults

let total = 0
for (const path of files) {
  // 2 行に分かれた目印も拾うよう、改行と空白を外した形でも探す。
  const text = readFileSync(path, 'utf8')
  const lines = text.split(/\r?\n/)
  const found = new Set()
  lines.forEach((line, index) => {
    if (line.includes(WORD)) {
      found.add(index)
      total += 1
      console.error(`${path}:${index + 1}  ${line.trim()}`)
    }
  })
  // 行をまたいだ目印（「公開のときに」で改行して「書く」）：つないだ 2 行に語があり、どちらの行にもないもの。
  for (let i = 0; i + 1 < lines.length; i++) {
    if (found.has(i) || found.has(i + 1)) {
      continue
    }
    if ((lines[i].trim() + lines[i + 1].trim()).includes(WORD)) {
      total += 1
      console.error(`${path}:${i + 1}-${i + 2}  （2 行に分かれた目印）`)
    }
  }
}

if (total > 0) {
  console.error(`\n公開のときに書く所が ${total} か所残っています。書いてから公開してください。`)
  process.exit(1)
}
console.log('公開のときに書く所は、残っていません。')
