// 試し用の枝（try/…）で、何を動かすかを読む・動かす台本。.github/workflows/try.yml が使う。
//   node .github/scripts/try-plan.mjs plan … .github/try.json の形を確かめ、GitHub に渡す 1 行（items=…）を出す
//   node .github/scripts/try-plan.mjs run  … 環境変数 TRY_ITEM の 1 つを動かす
//
// .github/try.json の形（並びの 1 つが、GitHub の機械 1 台になる）：
// [
//   { "name": "混ぜる 1〜100", "kind": "web", "args": ["src/outbox.random.test.tsx"], "env": { "OUTBOX_SEEDS": "100" } },
//   { "name": "message", "kind": "server", "args": ["-race", "./internal/message/..."] },
//   { "name": "目立ち webkit", "kind": "browser", "browser": "webkit", "args": ["try/held.mjs", "webkit"] },
//   { "name": "壊し 1", "kind": "web", "args": ["src/a.test.tsx"], "patch": "try/break-1.patch", "expect": "fail" }
// ]
// web＝vitest run、server＝go test、browser＝本物のサーバーと画面を動かして node の台本を流す。
// patch＝動かす前に当てる直し。expect が "fail" なら、テストが落ちた時だけ成功にする（わざと壊して、テストが気づくかを見る時）。
// browser の台本は、TRY_BASE（画面の場所）・TRY_PLAYWRIGHT（Playwright の部品）・TRY_OUT（写真の置き場）を読む。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const KEYS = ['name', 'kind', 'args', 'env', 'browser', 'patch', 'expect']
const isText = (v) => typeof v === 'string' && v !== ''

// 形のまちがいを、全部まとめて返す。書きまちがいのまま「何も動かさずに緑」になるのを防ぐ。
export function problemsOf(items) {
  if (!Array.isArray(items) || items.length === 0) return ['動かす物が 1 つもない']
  const bad = []
  const names = new Set()
  items.forEach((item, i) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      bad.push(`${i + 1} 番目：{ … } の形でない`)
      return
    }
    const at = `${i + 1} 番目（${item.name}）`
    for (const key of Object.keys(item)) if (!KEYS.includes(key)) bad.push(`${at}：知らない項目「${key}」`)
    if (!isText(item.name)) bad.push(`${at}：name がない`)
    else if (names.has(item.name)) bad.push(`${at}：同じ name が 2 つある`)
    names.add(item.name)
    if (!['web', 'server', 'browser'].includes(item.kind)) bad.push(`${at}：kind は web・server・browser のどれか`)
    if (!Array.isArray(item.args) || item.args.length === 0 || !item.args.every(isText)) bad.push(`${at}：args は、空でない文字の並び`)
    if (item.env !== undefined && (item.env === null || typeof item.env !== 'object' || !Object.values(item.env).every((v) => typeof v === 'string'))) bad.push(`${at}：env の値は、全部文字にする`)
    if (item.kind === 'browser' ? !['chromium', 'firefox', 'webkit'].includes(item.browser) : item.browser !== undefined) bad.push(`${at}：browser は、kind が browser の時だけ、chromium・firefox・webkit のどれか`)
    if (item.patch !== undefined && !isText(item.patch)) bad.push(`${at}：patch は、ファイルの場所`)
    if (item.expect !== undefined && item.expect !== 'fail') bad.push(`${at}：expect に書けるのは fail だけ`)
    if (item.expect === 'fail' && item.kind === 'browser') bad.push(`${at}：expect は、web と server だけ`)
  })
  return bad
}

export function commandOf(item) {
  if (item.kind === 'web') return { cwd: 'web', command: 'npm', args: ['test', '--', ...item.args] }
  if (item.kind === 'server') return { cwd: 'server', command: 'go', args: ['test', ...item.args] }
  return { cwd: '.', command: 'node', args: item.args }
}

// わざと壊した時は、「テストが動いて、落ちた」時だけを成功にする。
// 組み立ての失敗や、テストが 1 本も動かなかった時も、終わりの番号は同じ「失敗」なので、出た文で見分ける。
export function testsFailed(kind, output) {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '')
  return kind === 'web' ? /^\s*Tests\s.*\b\d+ failed\b/m.test(text) : /^\s*--- FAIL: /m.test(text)
}

function main(mode) {
  if (mode === 'plan') {
    const file = path.join(ROOT, '.github/try.json')
    if (!fs.existsSync(file)) throw new Error('.github/try.json がない（何を動かすかを書く）')
    const items = JSON.parse(fs.readFileSync(file, 'utf8'))
    const bad = problemsOf(items)
    if (bad.length > 0) throw new Error(`.github/try.json の形がちがう：\n${bad.join('\n')}`)
    console.log(`items=${JSON.stringify(items)}`)
    return 0
  }
  if (mode !== 'run') throw new Error('使い方：node try-plan.mjs plan か run')
  const item = JSON.parse(process.env.TRY_ITEM ?? 'null')
  const bad = problemsOf([item])
  if (bad.length > 0) throw new Error(bad.join('\n'))
  if (item.patch !== undefined) {
    const applied = spawnSync('git', ['apply', item.patch], { cwd: ROOT, stdio: 'inherit' })
    if (applied.status !== 0) throw new Error(`直しを当てられない：${item.patch}`)
  }
  const { cwd, command, args } = commandOf(item)
  const wantFail = item.expect === 'fail'
  const done = spawnSync(command, args, {
    cwd: path.join(ROOT, cwd),
    env: { ...process.env, ...item.env },
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: wantFail ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  if (done.error) throw done.error
  if (!wantFail) return done.status ?? 1
  const output = `${done.stdout}\n${done.stderr}`
  process.stdout.write(output)
  const noticed = done.status !== 0 && testsFailed(item.kind, output)
  console.log(noticed ? '壊したら、テストが落ちた（気づけた）' : '::error::壊しても、テストが落ちなかった（か、テストが動かなかった）')
  return noticed ? 0 : 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv[2])
  } catch (e) {
    console.error(`::error::${e.message}`)
    process.exitCode = 1
  }
}
