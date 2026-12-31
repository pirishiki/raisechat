import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { commandOf, problemsOf, testsFailed } from './try-plan.mjs'

const web = { name: 'a', kind: 'web', args: ['src/a.test.tsx'] }
const finds = (items, text) => assert.ok(problemsOf(items).some((b) => b.includes(text)), `「${text}」を見つけない：${problemsOf(items).join('／')}`)

test('正しい形は通す', () => {
  assert.deepEqual(problemsOf([
    { ...web, env: { SEEDS: '100' }, patch: 'try/a.patch', expect: 'fail' },
    { name: 'b', kind: 'server', args: ['./...'] },
    { name: 'c', kind: 'browser', browser: 'webkit', args: ['try/c.mjs'] },
  ]), [])
})

test('書きまちがいを見つける', () => {
  finds([], '1 つもない')
  finds({}, '1 つもない')
  finds([null], 'の形でない')
  finds([web, web], '同じ name')
  finds([{ ...web, name: '' }], 'name がない')
  finds([{ ...web, kind: 'go' }], 'kind は')
  finds([{ ...web, args: [] }], 'args は')
  finds([{ ...web, args: 'src/a.test.tsx' }], 'args は')
  finds([{ ...web, env: { SEEDS: 100 } }], 'env の値')
  finds([{ ...web, browser: 'webkit' }], 'browser は')
  finds([{ ...web, kind: 'browser' }], 'browser は')
  finds([{ ...web, patch: '' }], 'patch は')
  finds([{ ...web, expect: 'pass' }], 'expect に書けるのは')
  finds([{ ...web, kind: 'browser', browser: 'webkit', expect: 'fail' }], 'expect は、web と server')
  finds([{ ...web, arg: ['x'] }], '知らない項目')
})

test('種類ごとの命令', () => {
  assert.deepEqual(commandOf(web), { cwd: 'web', command: 'npm', args: ['test', '--', 'src/a.test.tsx'] })
  assert.deepEqual(commandOf({ kind: 'server', args: ['./x'] }), { cwd: 'server', command: 'go', args: ['test', './x'] })
  assert.deepEqual(commandOf({ kind: 'browser', args: ['try/c.mjs', 'webkit'] }), { cwd: '.', command: 'node', args: ['try/c.mjs', 'webkit'] })
})

test('壊した時：テストが落ちた時だけ、気づけたと数える', () => {
  assert.equal(testsFailed('web', ' Test Files  1 failed (1)\n      Tests  2 failed | 5 passed (7)\n'), true)
  assert.equal(testsFailed('web', '\u001b[2m      Tests \u001b[22m \u001b[31m2 failed\u001b[39m | 5 passed (7)\n'), true)
  // 読みこみの失敗：ファイルは「落ちた」だが、テストは 1 本も動いていない
  assert.equal(testsFailed('web', ' Test Files  1 failed (1)\n      Tests  no tests\n'), false)
  assert.equal(testsFailed('web', '      Tests  7 passed (7)\n'), false)
  assert.equal(testsFailed('server', '--- FAIL: TestA (0.01s)\n'), true)
  assert.equal(testsFailed('server', 'FAIL\traisechat/internal/a [build failed]\n'), false)
})

// 試し用の枝だけに置く物。PR に混ざったら、ここで落とす（試し用の枝では、この検査は動かない）。
test('try.json と try/ は、main に入れない', () => {
  assert.equal(fs.existsSync(new URL('../try.json', import.meta.url)), false, '.github/try.json を消す')
  assert.equal(fs.existsSync(new URL('../../try', import.meta.url)), false, 'try/ を消す')
})
