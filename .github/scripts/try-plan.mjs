// 試し用の枝（try/…）で、何を動かすかを読む・動かす台本。.github/workflows/try.yml が使う。
//   node .github/scripts/try-plan.mjs plan  … .github/try.json の形を確かめ、GitHub に渡す 1 行（items=…）を出す
//   node .github/scripts/try-plan.mjs patch … 環境変数 TRY_ITEM の patch を当てる（サーバーを組み立てる前に動かす）
//   node .github/scripts/try-plan.mjs run   … 環境変数 TRY_ITEM の 1 つを動かす
//
// .github/try.json の形（並びの 1 つが、GitHub の機械 1 台になる）：
// [
//   { "name": "混ぜる 1〜100", "kind": "web", "args": ["src/outbox.random.test.tsx"], "env": { "OUTBOX_SEEDS": "100" } },
//   { "name": "message", "kind": "server", "args": ["-race", "./internal/message/..."] },
//   { "name": "目立ち webkit", "kind": "browser", "browser": "webkit", "args": ["try/held.mjs", "webkit"] },
//   { "name": "壊し 1", "kind": "web", "args": ["src/a.test.tsx"], "patch": "try/break-1.patch", "expect": "fail" }
// ]
// web＝Vitest。args は web からのテストのファイルと、--名前=値 の形の指定。
// server＝go test。args は go test に渡す物。
// browser＝本物のサーバーと画面を動かして、try/ に置いた node の台本を流す。
//   台本は、TRY_BASE（画面の場所）・TRY_PLAYWRIGHT（Playwright の部品）・TRY_OUT（写真の置き場）を読み、
//   最後に「終わり OK 数 NG 数」を出す（途中で止まった・NG があるのに成功で終わった、を見つけるため）。
// patch＝動かす前に当てる直し。
// expect が "fail"＝わざと壊して、テストが気づくかを見る。直しを当てる前に 1 回流して緑を確かめ、当てたあとに落ちた時だけ成功にする。
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const KEYS = ['name', 'kind', 'args', 'env', 'browser', 'patch', 'expect']
const isText = (v) => typeof v === 'string' && v !== ''
// GitHub の決まりで、1 回に並べられるのは 256 まで
const MOST = 256
// テストを動かさずに成功で終わる指定
const IDLE = { web: /^--(passWithNoTests|help|version|list|run=false)\b/i, server: /^--?(list|c|exec|n|help)(=|$)/ }

// 形のまちがいを、全部まとめて返す。書きまちがいのまま「何も動かさずに緑」になるのを防ぐ。
// has は、その場所にファイルがあるか（リポジトリの一番上から数える）。
export function problemsOf(items, has = (file) => fs.existsSync(path.join(ROOT, file)) && fs.statSync(path.join(ROOT, file)).isFile()) {
  if (!Array.isArray(items) || items.length === 0) return ['動かす物が 1 つもない']
  const bad = []
  if (items.length > MOST) bad.push(`動かす物は ${MOST} 個まで（いまは ${items.length} 個）`)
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
    else {
      const idle = item.args.filter((a) => IDLE[item.kind]?.test(a))
      if (idle.length > 0) bad.push(`${at}：テストを動かさない指定がある（${idle.join(' ')}）`)
      if (item.kind === 'web') {
        const files = item.args.filter((a) => !a.startsWith('-'))
        if (files.length === 0) bad.push(`${at}：テストのファイルがない`)
        // Vitest は、合うファイルが 1 つでもあれば、書きまちがえた残りを黙って飛ばす
        for (const f of files) {
          if (!has(`web/${f}`)) bad.push(`${at}：web/${f} がない`)
          else if (!/\.test\.tsx?$/.test(f)) bad.push(`${at}：web/${f} はテストのファイルでない`)
        }
        for (const o of item.args) if (o.startsWith('-') && !/^--[A-Za-z][\w.-]*=./.test(o)) bad.push(`${at}：指定は --名前=値 の形で書く（${o}）`)
      }
      if (item.kind === 'browser' && !(/^try\/[^.].*\.mjs$/.test(item.args[0]) && has(item.args[0]))) bad.push(`${at}：args の 1 つ目は、try/ にある台本（.mjs）`)
    }
    if (item.env !== undefined && (item.env === null || typeof item.env !== 'object' || Array.isArray(item.env) || !Object.values(item.env).every((v) => typeof v === 'string'))) bad.push(`${at}：env は { "名前": "文字" } の形`)
    if (item.kind === 'browser' ? !['chromium', 'firefox', 'webkit'].includes(item.browser) : item.browser !== undefined) bad.push(`${at}：browser は、kind が browser の時だけ、chromium・firefox・webkit のどれか`)
    if (item.patch !== undefined && !(isText(item.patch) && has(item.patch))) bad.push(`${at}：patch のファイルがない`)
    if (item.expect !== undefined && item.expect !== 'fail') bad.push(`${at}：expect に書けるのは fail だけ`)
    if (item.expect === 'fail' && item.kind === 'browser') bad.push(`${at}：expect は、web と server だけ`)
    if (item.expect === 'fail' && item.patch === undefined) bad.push(`${at}：expect には patch が要る`)
  })
  return bad
}

export function commandOf(item) {
  if (item.kind === 'web') return { cwd: 'web', command: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', ...item.args] }
  // -count=1：前の結果を使い回さず、必ず動かす。-timeout は ci.yml のサーバーのテストと同じ。-v は、動いた本数を数えるため
  if (item.kind === 'server') return { cwd: 'server', command: 'go', args: ['test', '-count=1', '-timeout=30m', '-v', ...item.args] }
  return { cwd: '.', command: 'node', args: item.args }
}

// 出た文と終わりの番号から、どう終わったかを決める。終わりの番号だけでは、「1 本も動いていない」「途中で止まった」を見分けられない。
// 返す物：ok＝動いて、全部合格／failed＝動いて、テストが落ちた（わざと壊した時に「気づけた」と数えてよい）／why＝人が読む理由
export function judge(kind, status, output) {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '')
  const count = (re) => [...text.matchAll(re)].length
  let passed = 0
  let failed = 0
  let broken = null
  if (kind === 'web') {
    const line = [...text.matchAll(/^\s*Tests\s+.*$/gm)].at(-1)?.[0] ?? ''
    passed = Number(/(?<!\w )\b(\d+) passed\b/.exec(line)?.[1] ?? 0)
    failed = Number(/\b(\d+) failed\b/.exec(line)?.[1] ?? 0)
    if (/Test timed out in|Hook timed out in/.test(text)) broken = '時間切れのテストがある'
  } else if (kind === 'server') {
    passed = count(/^\s*--- PASS: /gm)
    failed = count(/^\s*--- FAIL: /gm)
    if (/matched no packages/.test(text)) broken = '合うパッケージのない指定がある'
    else if (/\[(build|setup) failed\]/.test(text)) broken = '組み立てられない'
    else if (/^panic: test timed out/m.test(text)) broken = '時間切れ'
  } else {
    const ends = [...text.matchAll(/終わり OK (\d+) NG (\d+)/g)]
    passed = ends.reduce((n, m) => n + Number(m[1]), 0)
    failed = ends.reduce((n, m) => n + Number(m[2]), 0)
    if (ends.length === 0) broken = '台本が「終わり OK 数 NG 数」を出していない'
  }
  const sum = `合格 ${passed}・失敗 ${failed}・終わりの番号 ${status}`
  if (broken !== null) return { ok: false, failed: false, why: `${broken}（${sum}）` }
  if (status === 0 && failed === 0 && passed === 0) return { ok: false, failed: false, why: `テストが 1 本も動いていない（${sum}）` }
  if (status === 0 && failed > 0) return { ok: false, failed: false, why: `失敗があるのに、成功で終わっている（${sum}）` }
  return { ok: status === 0, failed: status !== 0 && failed > 0, why: sum }
}

function apply(file) {
  const done = spawnSync('git', ['apply', file], { cwd: ROOT, stdio: 'inherit' })
  if (done.status !== 0) throw new Error(`直しを当てられない：${file}`)
}

// 動かしながら画面に流し、出た文も覚えて、どう終わったかを返す。
function runOnce(item) {
  const { cwd, command, args } = commandOf(item)
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: path.join(ROOT, cwd), env: { ...process.env, ...item.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const got = []
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', (piece) => {
        got.push(piece)
        process[stream].write(piece)
      })
    }
    child.on('error', reject)
    child.on('close', (status) => resolve(judge(item.kind, status ?? 1, Buffer.concat(got).toString('utf8'))))
  })
}

async function main(mode) {
  if (mode === 'plan') {
    const file = path.join(ROOT, '.github/try.json')
    if (!fs.existsSync(file)) throw new Error('.github/try.json がない（何を動かすかを書く）')
    const items = JSON.parse(fs.readFileSync(file, 'utf8'))
    const bad = problemsOf(items)
    if (bad.length > 0) throw new Error(`.github/try.json の形がちがう：${bad.join('／')}`)
    console.log(`items=${JSON.stringify(items)}`)
    return 0
  }
  if (mode !== 'patch' && mode !== 'run') throw new Error('使い方：node try-plan.mjs plan・patch・run のどれか')
  const item = JSON.parse(process.env.TRY_ITEM ?? 'null')
  const bad = problemsOf([item])
  if (bad.length > 0) throw new Error(bad.join('／'))
  if (mode === 'patch') {
    // わざと壊す時は、当てる前の緑を先に確かめるので、run の中で当てる
    if (item.patch !== undefined && item.expect !== 'fail') apply(item.patch)
    return 0
  }
  console.log(`環境変数：${JSON.stringify(item.env ?? {})}`)
  const first = await runOnce(item)
  if (item.expect !== 'fail') {
    console.log(first.ok ? `合格：${first.why}` : `::error::不合格：${first.why}`)
    return first.ok ? 0 : 1
  }
  if (!first.ok) throw new Error(`壊す前から合格していないので、気づけるかを確かめられない：${first.why}`)
  apply(item.patch)
  console.log('---- ここから、わざと壊して流す（下の失敗は、出るのが正しい） ----')
  const broke = await runOnce(item)
  console.log(broke.failed ? `合格：壊したら、テストが落ちた（${broke.why}）` : `::error::不合格：壊しても、テストが気づかなかった（${broke.why}）`)
  return broke.failed ? 0 : 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv[2])
  } catch (e) {
    console.error(`::error::${e.message}`)
    process.exitCode = 1
  }
}
