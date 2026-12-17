import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelScreenTopRescueForTest, noteScreenTeardown } from './screenTop.ts'

// 画面設計書 4.8「フォーカスの見張りの表」（見張りの状態 × 起きたこと。U-06・Q-347・Q-348 の 2）の 1 マス 1 本。
// 画面の出し入れは、DOM を直に書きかえてまねる（作り直し＝中身を消して、「読み込んでいます…」→ 次の画面）。
//
// 起きないマス（テストを作らない）：
//   ・見張りなし × 見直し：見直しは見張りの中だけで動く
//   ・見張りなし × 10 秒たった：見張りがないので数えていない

function showScreen(): HTMLElement {
  document.body.innerHTML = '<main><h1>次の画面</h1><button>中のボタン</button></main>'
  return document.querySelector('h1') as HTMLElement
}
function showLoading(): void {
  document.body.innerHTML = '<main data-page="loading"><h1>RaiseChat</h1><p>読み込んでいます…</p></main>'
}
function showNoHeading(): void {
  // 次の画面は出たが、見出しはまだ描かれていない（中の読み込みの途中）。
  document.body.innerHTML = '<div class="signed-in"></div>'
}
// 前の画面にフォーカスを置いてから、中身を片づける（片づける直前に noteScreenTeardown が呼ばれる）。
function teardownWithFocus(): void {
  document.body.innerHTML = '<main><h2 tabindex="-1">前の画面</h2></main>'
  ;(document.querySelector('h2') as HTMLElement).focus()
  noteScreenTeardown()
  document.body.innerHTML = ''
}
function teardownWithoutFocus(): void {
  document.body.innerHTML = '<main><h2>前の画面</h2></main>'
  noteScreenTeardown()
  document.body.innerHTML = ''
}
const active = () => document.activeElement
async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

// 見張りを「読み込み中」の状態にする。
async function waitingLoading(): Promise<void> {
  teardownWithFocus()
  showLoading()
  await tick(60)
  expect(active()).toBe(document.body)
}
// 見張りを「見出しがまだない」の状態にする。
async function waitingNoHeading(): Promise<void> {
  teardownWithFocus()
  showNoHeading()
  await tick(60)
  expect(active()).toBe(document.body)
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  cancelScreenTopRescueForTest()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('フォーカスの見張りの表', () => {
  it('フォーカスの見張りの表：見張りなし × 中身を片づけた（フォーカスが画面の中）：見張りを付ける（次の画面が出たら見出しへ）', async () => {
    teardownWithFocus()
    const h1 = showScreen()
    await tick(10)
    expect(active()).toBe(h1)
  })
  it('フォーカスの見張りの表：見張りなし × 中身を片づけた（フォーカスなし）：何もしない', async () => {
    teardownWithoutFocus()
    showScreen()
    await tick(200)
    expect(active()).toBe(document.body)
  })
  it('フォーカスの見張りの表：見張りなし × 次の画面・人がフォーカスを置いた：何もしない', async () => {
    showScreen()
    const button = document.querySelector('button') as HTMLElement
    button.focus()
    await tick(200)
    expect(active()).toBe(button)
  })
  it('フォーカスの見張りの表：見張りなし × 人が押した（キー・ポインター）：何もしない', async () => {
    showScreen()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
    await tick(200)
    expect(active()).toBe(document.body)
  })

  it('フォーカスの見張りの表：待っている（「読み込んでいます…」の間） × 中身を片づけた（フォーカスが画面の中）：付け直す（10 秒を数え直す）', async () => {
    await waitingLoading()
    await tick(9_000)
    // もう一度、フォーカスのある画面が片づけられた（数え直し）。
    teardownWithFocus()
    showLoading()
    await tick(9_000)
    const h1 = showScreen()
    await tick(60)
    expect(active()).toBe(h1)
  })
  it('フォーカスの見張りの表：待っている（「読み込んでいます…」の間） × 中身を片づけた（フォーカスなし）：そのまま', async () => {
    await waitingLoading()
    teardownWithoutFocus()
    showLoading()
    await tick(60)
    const h1 = showScreen()
    await tick(60)
    expect(active()).toBe(h1)
  })
  it('フォーカスの見張りの表：待っている（「読み込んでいます…」の間） × 見直し（すぐあと・50 ミリ秒ごと）：読み込み中なら待つ。次の画面が出たら見出しへ移す。移せたらやめる', async () => {
    await waitingLoading()
    await tick(500)
    expect(active()).toBe(document.body)
    const h1 = showScreen()
    await tick(60)
    expect(active()).toBe(h1)
    // やめたあとは、フォーカスが外れても戻さない。
    h1.blur()
    await tick(200)
    expect(active()).toBe(document.body)
  })
  it('フォーカスの見張りの表：待っている（「読み込んでいます…」の間） × 次の画面・人がフォーカスを置いた：やめる（移さない）', async () => {
    await waitingLoading()
    showScreen()
    const button = document.querySelector('button') as HTMLElement
    button.focus()
    await tick(60)
    expect(active()).toBe(button)
    button.blur()
    await tick(200)
    expect(active()).toBe(document.body)
  })
  it('フォーカスの見張りの表：待っている（「読み込んでいます…」の間） × 人が押した（キー・ポインター）：やめる（人が自分で動いた）', async () => {
    await waitingLoading()
    window.dispatchEvent(new Event('pointerdown'))
    showScreen()
    await tick(200)
    expect(active()).toBe(document.body)
  })
  it('フォーカスの見張りの表：待っている（「読み込んでいます…」の間） × 10 秒たった：やめる', async () => {
    await waitingLoading()
    await tick(10_100)
    showScreen()
    await tick(200)
    expect(active()).toBe(document.body)
  })

  it('フォーカスの見張りの表：待っている（次の画面の見出しがまだない） × 中身を片づけた（フォーカスが画面の中）：付け直す（10 秒を数え直す）', async () => {
    await waitingNoHeading()
    await tick(9_000)
    teardownWithFocus()
    showNoHeading()
    await tick(9_000)
    const h1 = showScreen()
    await tick(60)
    expect(active()).toBe(h1)
  })
  it('フォーカスの見張りの表：待っている（次の画面の見出しがまだない） × 中身を片づけた（フォーカスなし）：そのまま', async () => {
    await waitingNoHeading()
    teardownWithoutFocus()
    showNoHeading()
    await tick(60)
    const h1 = showScreen()
    await tick(60)
    expect(active()).toBe(h1)
  })
  it('フォーカスの見張りの表：待っている（次の画面の見出しがまだない） × 見直し（すぐあと・50 ミリ秒ごと）：見出しへ移す。移せたらやめる', async () => {
    await waitingNoHeading()
    const h1 = showScreen()
    await tick(60)
    expect(active()).toBe(h1)
    h1.blur()
    await tick(200)
    expect(active()).toBe(document.body)
  })
  it('フォーカスの見張りの表：待っている（次の画面の見出しがまだない） × 次の画面・人がフォーカスを置いた：やめる（移さない）', async () => {
    await waitingNoHeading()
    showScreen()
    const button = document.querySelector('button') as HTMLElement
    button.focus()
    await tick(60)
    button.blur()
    await tick(200)
    expect(active()).toBe(document.body)
  })
  it('フォーカスの見張りの表：待っている（次の画面の見出しがまだない） × 人が押した（キー・ポインター）：やめる（人が自分で動いた）', async () => {
    await waitingNoHeading()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    showScreen()
    await tick(200)
    expect(active()).toBe(document.body)
  })
  it('フォーカスの見張りの表：待っている（次の画面の見出しがまだない） × 10 秒たった：やめる', async () => {
    await waitingNoHeading()
    await tick(10_100)
    showScreen()
    await tick(200)
    expect(active()).toBe(document.body)
  })
})
