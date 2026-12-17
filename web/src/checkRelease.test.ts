// 公開の前の確かめ（web/scripts/check-release.mjs）が、目印が残っていれば止まり、なければ通ることを確かめる（Q-358）。
// 形の崩れた目印（半角のコロン・閉じの 】 がない・2 行に分かれた）も見逃さない。
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// テストは web のフォルダーで動く（画面のテストの環境では import.meta.url がファイルの場所を指さないため）。
const script = join(process.cwd(), 'scripts', 'check-release.mjs')

function run(...texts: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'check-release-'))
  const files = texts.map((text, i) => {
    const path = join(dir, `doc${i}.md`)
    writeFileSync(path, text)
    return path
  })
  return spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' })
}

describe('公開の前の確かめ（check:release。Q-358）', () => {
  it('目印がなければ、終わりの番号 0 で通る', () => {
    expect(run('# 題\n\n本文。\n', '# 題 2\n').status).toBe(0)
  })

  it.each([
    ['ふつうの目印', '定めた日：【公開のときに書く：公開する日】'],
    ['コロンが半角', '定めた日：【公開のときに書く:公開する日】'],
    ['閉じの 】 がない', '定めた日：【公開のときに書く：公開する日'],
    ['語だけ', '公開のときに書く'],
    ['2 行に分かれた', '定めた日：【公開のときに\n書く：公開する日】'],
  ])('%s が残っていれば、終わりの番号 1 で止まる', (_name, text) => {
    const result = run('# 題\n', `# 題 2\n\n${text}\n`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('残っています')
  })

  it('本物の本文は、公開前なので止まる（目印が残っている）', () => {
    expect(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status).toBe(1)
  })
})
