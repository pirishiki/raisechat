// check-docs.mjs が、わざと作ったずれで止まり、正しい文書では止まらないことを確かめる。node --test で流す。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { check } from './check-docs.mjs'

const GOOD = {
  'README.md': '| [要件](docs/requirements.md) | 説明 |\n| [画面](docs/screen.md) | 説明 |\n',
  'docs/requirements.md': '| Q-1 | 決めたこと |\n| L-1 | 後回し |\n',
  'docs/screen.md': '決まり（Q-1）。[要件](requirements.md#a)。例は `[文字](URL)`。`web/src/a.ts` が受け持つ。\n```\n[例](nai.md)\n```\n',
  'web/src/a.ts': '// L-1 の直し\n',
}
function make(change = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-docs-'))
  for (const [f, s] of Object.entries({ ...GOOD, ...change })) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    fs.writeFileSync(path.join(root, f), s)
  }
  return root
}
const run = (change, noRow = {}) => check(make(change), noRow)
const only = (bad, mark) => { assert.equal(bad.length, 1, bad.join('\n')); assert.ok(bad[0].startsWith(mark), bad[0]) }

test('正しい文書では止まらない', () => assert.deepEqual(run(), []))
test('① 一覧表にない文書', () => only(run({ 'docs/new.md': 'x' }), '①'))
test('① 本文のリンクだけでは、載っていることにしない', () => only(run({ 'docs/new.md': 'x', 'README.md': GOOD['README.md'] + '[新](docs/new.md) を見る\n' }), '①'))
test('② 切れたリンク', () => only(run({ 'docs/screen.md': '[無い](nai.md)' }), '②'))
test('② 書き方の例（`…` と、` を 2 つ並べた囲み）は、リンクとして読まない', () => assert.deepEqual(run({ 'docs/screen.md': '`[a](b)` と `` [a](b) ` `` と、`x`。\n' }), []))
test('③ 同じ番号が 2 回', () => only(run({ 'docs/requirements.md': GOOD['docs/requirements.md'] + '| Q-1 | 別のこと |\n' }), '③'))
test('④ 文書が、行のない番号を指す', () => only(run({ 'docs/screen.md': 'Q-9 のとおり' }), '④'))
test('④ コードが、行のない番号を指す', () => only(run({ 'web/src/a.ts': '// L-9' }), '④'))
test('④ 理由を書いた番号は止めない。行ができたら、理由の一覧から消させる', () => {
  assert.deepEqual(run({ 'web/src/a.ts': '// L-9' }, { 'L-9': '済んだ' }), [])
  only(run({}, { 'Q-1': '済んだ' }), '④')
})
test('⑤ もうないコードのファイル', () => only(run({ 'docs/screen.md': '`web/src/old.ts` が受け持つ' }), '⑤'))
test('② 見出しの付いたリンクも、先のファイルを見る。字下げした囲みの中は読まない', () => {
  only(run({ 'docs/screen.md': '[無い](nai.md#a)' }), '②')
  assert.deepEqual(run({ 'docs/screen.md': '- 例\n  ```\n  [a](nai.md)\n  ```\n' }), [])
})
test('② よそのサイトと、アプリの中のページは見ない', () => assert.deepEqual(run({ 'docs/screen.md': '[a](https://example.com/x) [b](/privacy)' }), []))
test('③ 番号の欄に、番号のほかの字がある（行として数えないので、④ も一緒に出る）', () => {
  for (const cell of ['L-2。なくした', '**L-2**', 'L-2（済み）']) {
    const bad = run({ 'docs/requirements.md': GOOD['docs/requirements.md'] + `| ${cell} | 説明 |\n` })
    assert.deepEqual(bad.map((x) => x[0]), ['③', '④'], cell)
  }
})
test('④ サーバーのコードも見る。ほかの英字に続く番号は見ない', () => {
  only(run({ 'server/a.go': '// Q-9' }), '④')
  assert.deepEqual(run({ 'server/a.go': '// SQL-9 と FAQ-9' }), [])
})
test('⑤ 同じ名前でも、フォルダーがちがえば止まる。場面の表と要件定義書は見ない', () => {
  only(run({ 'docs/screen.md': '`web/src/lib/a.ts`' }), '⑤')
  assert.deepEqual(run({ 'docs/screen.md': '`src/a.ts` と `a.ts`' }), [])
  assert.deepEqual(run({ 'docs/matrix-a.md': '`old.ts`', 'README.md': GOOD['README.md'] + '| [表](docs/matrix-a.md) | 説明 |\n', 'docs/requirements.md': GOOD['docs/requirements.md'] + '`old.ts`\n' }), [])
})
test('命令として動かすと、ずれがあれば 1 で、なければ 0 で終わる', () => {
  const start = (change) => spawnSync(process.execPath, [fileURLToPath(new URL('./check-docs.mjs', import.meta.url)), make(change)], { encoding: 'utf8' })
  // 仮の文書には、理由を書いた番号の行がないので、そのままで「ずれなし」になる。
  assert.equal(start().status, 0)
  const bad = start({ 'docs/new.md': 'x' })
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /① .*new\.md/)
})
