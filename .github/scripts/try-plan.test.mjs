import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { commandOf, judge, problemsOf } from './try-plan.mjs'

const files = ['web/src/a.test.tsx', 'web/src/a.tsx', 'try/c.mjs', 'try/a.patch']
const has = (file) => files.includes(file)
const web = { name: 'a', kind: 'web', args: ['src/a.test.tsx'] }
const go = { name: 'b', kind: 'server', args: ['./...'] }
const page = { name: 'c', kind: 'browser', browser: 'webkit', args: ['try/c.mjs'] }
const finds = (items, text) => assert.ok(problemsOf(items, has).some((b) => b.includes(text)), `「${text}」を見つけない：${problemsOf(items, has).join('／')}`)

test('正しい形は通す', () => {
  assert.deepEqual(problemsOf([
    { ...web, args: ['src/a.test.tsx', '--testNamePattern=種 1'], env: { SEEDS: '100' }, patch: 'try/a.patch', expect: 'fail' },
    { ...go, args: ['-race', '-run', 'TestCount', './internal/a/...'] },
    { ...page, patch: 'try/a.patch' },
  ], has), [])
})

test('書きまちがいを見つける', () => {
  finds([], '1 つもない')
  finds({}, '1 つもない')
  finds([null], 'の形でない')
  finds(Array.from({ length: 257 }, (_, i) => ({ ...web, name: `${i}` })), '256 個まで')
  finds([web, web], '同じ name')
  finds([{ ...web, name: '' }], 'name がない')
  finds([{ ...web, kind: 'go' }], 'kind は')
  finds([{ ...web, args: [] }], 'args は')
  finds([{ ...web, args: 'src/a.test.tsx' }], 'args は')
  finds([{ ...web, args: ['src/a.test.tsx', 'src/typo.test.tsx'] }], 'web/src/typo.test.tsx がない')
  finds([{ ...web, args: ['src/a.test.tsx', 'src/a.tsx'] }], 'テストのファイルでない')
  finds([{ ...web, args: ['--reporter=dot'] }], 'テストのファイルがない')
  finds([{ ...web, args: ['src/a.test.tsx', '-t'] }], '--名前=値')
  finds([{ ...web, args: ['src/a.test.tsx', '--passWithNoTests=true'] }], '動かさない指定')
  finds([{ ...go, args: ['-list', '.', './...'] }], '動かさない指定')
  finds([{ ...go, args: ['-c', './...'] }], '動かさない指定')
  finds([{ ...page, args: ['-e', '0'] }], '台本')
  finds([{ ...page, args: ['try/typo.mjs'] }], '台本')
  finds([{ ...web, env: { SEEDS: 100 } }], 'env は')
  finds([{ ...web, env: ['100'] }], 'env は')
  finds([{ ...web, browser: 'webkit' }], 'browser は')
  finds([{ ...web, kind: 'browser' }], 'browser は')
  finds([{ ...web, patch: 'try/typo.patch' }], 'patch のファイルがない')
  finds([{ ...web, expect: 'pass' }], 'expect に書けるのは')
  finds([{ ...web, expect: 'fail' }], 'patch が要る')
  finds([{ ...page, patch: 'try/a.patch', expect: 'fail' }], 'expect は、web と server')
  finds([{ ...web, arg: ['x'] }], '知らない項目')
})

test('種類ごとの命令', () => {
  assert.deepEqual(commandOf(web), { cwd: 'web', command: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', 'src/a.test.tsx'] })
  assert.deepEqual(commandOf(go), { cwd: 'server', command: 'go', args: ['test', '-count=1', '-timeout=30m', '-v', './...'] })
  assert.deepEqual(commandOf({ kind: 'browser', args: ['try/c.mjs', 'webkit'] }), { cwd: '.', command: 'node', args: ['try/c.mjs', 'webkit'] })
})

// [種類, 終わりの番号, 出た文, 合格か, 「テストが落ちた」と数えるか]
const ENDS = [
  ['web', 0, '      Tests  7 passed (7)', true, false],
  ['web', 0, '      Tests  7 passed | 2 expected fail | 3 todo (12)', true, false],
  ['web', 0, '      Tests  5 skipped (5)', false, false],
  ['web', 0, '', false, false],
  ['web', 1, '      Tests  2 failed | 5 passed (7)', false, true],
  ['web', 1, '\u001b[2m      Tests \u001b[22m \u001b[31m2 failed\u001b[39m | 5 passed (7)', false, true],
  // 読みこみの失敗：ファイルは「落ちた」だが、テストは 1 本も動いていない
  ['web', 1, ' Test Files  1 failed (1)\n      Tests  no tests', false, false],
  ['web', 1, 'Error: Test timed out in 5000ms.\n      Tests  1 failed (1)', false, false],
  // テストは通ったが、あとからエラーが出た
  ['web', 1, '      Tests  1 passed (1)\n     Errors  1 error', false, false],
  ['server', 0, '--- PASS: TestA (0.01s)\nPASS\nok  \ta\t0.1s', true, false],
  ['server', 0, 'testing: warning: no tests to run\nPASS\nok  \ta\t0.1s [no tests to run]', false, false],
  ['server', 0, '?   \ta\t[no test files]', false, false],
  ['server', 0, '--- PASS: TestA (0.01s)\ngo: warning: "./b/..." matched no packages', false, false],
  ['server', 1, '--- FAIL: TestA (0.01s)\n    --- FAIL: TestA/x (0.00s)', false, true],
  ['server', 1, 'FAIL\ta [build failed]\n--- FAIL: TestB (0.01s)', false, false],
  ['server', 1, 'panic: test timed out after 30m0s\n--- FAIL: TestA (0.01s)', false, false],
  ['browser', 0, '終わり OK 391 NG 0\n終わり OK 18 NG 0', true, false],
  // 途中で止まって NG があるのに、成功で終わった台本
  ['browser', 0, '終わり OK 391 NG 0\n終わり OK 14 NG 1', false, false],
  ['browser', 0, '写真を撮った', false, false],
  ['browser', 0, '終わり OK 0 NG 0', false, false],
  ['browser', 1, '終わり OK 14 NG 1', false, true],
]
for (const [kind, status, output, ok, failed] of ENDS) {
  test(`終わり方：${kind} ${status} ${JSON.stringify(output).slice(0, 60)}`, () => {
    const got = judge(kind, status, output)
    assert.deepEqual([got.ok, got.failed], [ok, failed], got.why)
  })
}

// 台本を写した小さなリポジトリで、本当に動かす。vitest の代わりに、a.txt の中身で合否が変わる小さな台本を置く。
function world(item, { patch = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-plan-'))
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  fs.mkdirSync(path.join(dir, '.github/scripts'), { recursive: true })
  fs.copyFileSync(fileURLToPath(new URL('./try-plan.mjs', import.meta.url)), path.join(dir, '.github/scripts/try-plan.mjs'))
  put('web/node_modules/vitest/vitest.mjs', `import fs from 'node:fs'
const good = fs.readFileSync('../a.txt', 'utf8').trim() === (process.env.WANT ?? 'good')
console.log(good ? '      Tests  1 passed (1)' : '      Tests  1 failed (1)')
process.exitCode = good ? 0 : 1
`)
  put('web/src/a.test.tsx', '')
  put('a.txt', 'good\n')
  if (patch) put('try/a.patch', '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-good\n+bad\n')
  put('try/same.patch', '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-good\n+good\n')
  spawnSync('git', ['init', '-q'], { cwd: dir })
  const run = (mode) => {
    const done = spawnSync('node', ['.github/scripts/try-plan.mjs', mode], { cwd: dir, encoding: 'utf8', env: { ...process.env, TRY_ITEM: JSON.stringify(item) } })
    return [done.status, done.stdout + done.stderr]
  }
  return { dir, run, put, close: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('動かす：合格・環境変数・壊した時・壊しても気づかない時・壊す前から赤い時', () => {
  const cases = [
    [web, 0, '合格：合格 1'],
    [{ ...web, env: { WANT: 'other' } }, 1, '不合格'],
    [{ ...web, patch: 'try/a.patch', expect: 'fail' }, 0, '壊したら、テストが落ちた'],
    [{ ...web, patch: 'try/same.patch', expect: 'fail' }, 1, '気づかなかった'],
    [{ ...web, patch: 'try/a.patch', expect: 'fail', env: { WANT: 'other' } }, 1, '壊す前から'],
  ]
  for (const [item, status, text] of cases) {
    const w = world(item)
    try {
      const got = w.run('run')
      assert.equal(got[0], status, got[1])
      assert.ok(got[1].includes(text), got[1])
    } finally {
      w.close()
    }
  }
})

test('patch：ふつうの直しは先に当て、わざと壊す分は当てない', () => {
  for (const [item, text] of [[{ ...web, patch: 'try/a.patch' }, 'bad'], [{ ...web, patch: 'try/a.patch', expect: 'fail' }, 'good'], [web, 'good']]) {
    const w = world(item)
    try {
      const got = w.run('patch')
      assert.equal(got[0], 0, got[1])
      assert.equal(fs.readFileSync(path.join(w.dir, 'a.txt'), 'utf8').trim(), text)
    } finally {
      w.close()
    }
  }
})

test('plan：try.json がない・形がちがう時は止まり、正しければ 1 行で渡す', () => {
  const w = world(web)
  try {
    assert.equal(w.run('plan')[0], 1)
    w.put('.github/try.json', '[]')
    assert.equal(w.run('plan')[0], 1)
    w.put('.github/try.json', JSON.stringify([{ ...web, name: '改行\nx=1' }]))
    const got = w.run('plan')
    assert.equal(got[0], 0, got[1])
    assert.equal(got[1].trim().split('\n').length, 1)
  } finally {
    w.close()
  }
})

// 試し用の枝だけに置く物。PR に混ざったら、ここで落とす（試し用の枝では、この検査は動かない）。
test('try.json と try/ は、main に入れない', () => {
  assert.equal(fs.existsSync(new URL('../try.json', import.meta.url)), false, '.github/try.json を消す')
  assert.equal(fs.existsSync(new URL('../../try', import.meta.url)), false, 'try/ を消す')
})
