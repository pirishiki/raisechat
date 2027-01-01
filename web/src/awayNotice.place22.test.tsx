// PR 2-2 の最初の段「知らせの置き場と枠」（場面の一覧 l203 の final.md の段 0 の K12〜K14・K18、C03〜C05・C13・C14、表 ⑤、sequences.md の A）。
// 名前の頭の [ ] は決まりの番号。「守り」と付くものは、作る前の今の形でも通る（作ったあとに壊れないように置く）。
//
// 仮定（実装の形を決めるもの）：
//   - 出て 0.5 秒の間の知らせ（.away-notice）には class away-notice-fresh が付き、CSS の .away-notice-fresh が pointer-events: none を持つ
//     （知らせの丸の msg-new-fresh と同じ形）。
//   - 0.5 秒は lib/useArmed.ts の長さ（ふだんのテストは 0。ここは本物の 0.5 秒に戻す）。
//   - 知らせが「動いた」・フォーカスのある物が「枠に隠れた」は、getBoundingClientRect の四角で分かる（ここでは四角を偽物にする）。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AwayNoticeFrame } from './awayNotice/AwayNoticeProvider.tsx'
import { AwayNoticeContext } from './awayNotice/context.ts'
import { NoticeStore, type AwayOp } from './awayNotice/store.ts'
import { ARM_MS } from './lib/useArmed.ts'
import { realArmTime } from './test/armTime.ts'
import { OPS, expectNoFrame, expectTexts, failWith, rowWith } from './test/awayOps.tsx'
import { pending } from './test/helpers.tsx'
import { pushTo, setupMobileSuite } from './test/mobileWorld.tsx'

// ---- 置き場と枠だけを動かす道具 ----

function World({ store }: { store: NoticeStore }) {
  return (
    <AwayNoticeContext.Provider value={store}>
      <AwayNoticeFrame />
      <h1>画面</h1>
      {/* data-y は、偽物の四角の上の端。50 は枠の下に隠れる所、300 は隠れない所。 */}
      <button type="button" data-y="50">隠れる所のボタン</button>
      <button type="button" data-y="300">外のボタン</button>
      <input aria-label="打つ欄" data-y="90" />
    </AwayNoticeContext.Provider>
  )
}
function start(): NoticeStore {
  const store = new NoticeStore()
  render(<World store={store} />)
  return store
}
const words = (reason: string) => ({ place: '', head: '頭。', reason, tail: '' })
const begin = (store: NoticeStore, key = 'k', want = '') => {
  let op!: AwayOp
  act(() => void (op = store.begin(key, want, false)))
  return op
}
const fail = (store: NoticeStore, op: AwayOp, reason: string) => act(() => store.fail(op, words(reason)))
const tell = (store: NoticeStore, op: AwayOp, text: string) => act(() => store.tell(op, text))
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
const texts = () => Array.from(document.querySelectorAll('.away-notices [role="alert"]'), (p) => p.textContent)
const noticeOf = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('.away-notice')).find((n) => n.textContent?.includes(text))
  if (found === undefined) throw new Error(`知らせがない: ${text}`)
  return found
}
const closeOf = (text: string) => within(noticeOf(text)).getByRole('button', { name: '閉じる' })
const fresh = (text: string) => noticeOf(text).classList.contains('away-notice-fresh')
// 指・マウスの押しの click（detail が 1）と、キー（Enter・Space）の click（detail が 0）。
const tap = (el: HTMLElement) => fireEvent.click(el, { detail: 1 })
const key = (el: HTMLElement) => fireEvent.click(el, { detail: 0 })

// 四角を偽物にする：枠は上の 0〜200。知らせは上から積み、高さは文の長さで変わる。ほかは data-y。
function fakeRects() {
  const box = (top: number, height: number) => ({ x: 0, y: top, top, bottom: top + height, left: 0, right: 375, width: 375, height, toJSON: () => ({}) }) as DOMRect
  const heightOf = (n: Element) => 40 + (n.textContent?.length ?? 0)
  const rectOf = (el: Element): DOMRect => {
    if (el.matches('.away-notices')) return box(0, 200)
    const notice = el.closest('.away-notice')
    if (notice !== null) {
      const all = Array.from(document.querySelectorAll('.away-notice'))
      const top = all.slice(0, all.indexOf(notice)).reduce((sum, n) => sum + heightOf(n), 0)
      return el === notice ? box(top, heightOf(notice)) : box(top + heightOf(notice) - 30, 30)
    }
    const y = el.getAttribute('data-y')
    return y === null ? box(0, 0) : box(Number(y), 30)
  }
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return rectOf(this)
  })
  // 重なりを「その点でいちばん手前の物」で見る作りのため。
  document.elementFromPoint = (_x: number, y: number) => {
    const frame = document.querySelector('.away-notices')
    if (frame !== null && y >= 0 && y < 200) return frame
    return Array.from(document.querySelectorAll('[data-y]')).find((el) => y >= rectOf(el).top && y < rectOf(el).bottom) ?? document.body
  }
}

function frameSuite() {
  realArmTime()
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    delete (document as { elementFromPoint?: unknown }).elementFromPoint
  })
}

// ---- 成功の知らせ（C14） ----

describe('成功の知らせは、同じ操作のやり直し・失敗で消える', () => {
  frameSuite()

  it('[K26・A15・残20] 「保存しました。」のあと、同じ操作を頼み直すと消える', () => {
    const store = start()
    tell(store, begin(store), '保存しました。')
    begin(store)
    expect(texts()).toEqual([])
  })

  it('[A15・I17] 同じ操作の失敗が届くと、前の成功の知らせは残らない（失敗だけ）', () => {
    const store = start()
    const first = begin(store)
    const second = begin(store)
    tell(store, first, '保存しました。')
    fail(store, second, '理由。')
    expect(texts()).toEqual(['頭。理由。'])
  })

  it('[A14・I16] 新しい失敗のあとに、先に頼んだ分の成功の知らせが遅れて届いても、並べない', () => {
    const store = start()
    const first = begin(store)
    const second = begin(store)
    fail(store, second, '理由。')
    tell(store, first, '保存しました。')
    expect(texts()).toEqual(['頭。理由。'])
  })

  it('[残20・守り] ほかの鍵の知らせ（列 1 の「添付していません」）は、頼み直し・失敗で消えない', () => {
    const store = start()
    tell(store, begin(store, 'attach-gone:3:s:1'), '添付していません。')
    fail(store, begin(store), '理由。')
    begin(store)
    expect(texts()).toEqual(['添付していません。'])
  })
})

// ---- 出て 0.5 秒（C04） ----

describe('出て 0.5 秒は、押しを下へ通す', () => {
  frameSuite()

  it.each([
    ['失敗', (store: NoticeStore) => fail(store, begin(store), '理由。'), '理由。'],
    ['成功の知らせ', (store: NoticeStore) => tell(store, begin(store), '保存しました。'), '保存しました。'],
  ])('[K18・Q-939] 新しい%sは 0.5 秒の間だけ素通しの印が付き、ちょうど 0.5 秒で外れる', (_name, show, text) => {
    const store = start()
    show(store)
    expect(fresh(text)).toBe(true)
    pass(ARM_MS - 1)
    expect(fresh(text)).toBe(true)
    pass(1)
    expect(fresh(text)).toBe(false)
  })

  it('[K18・守り] 薄い間も、キー（Enter・Space）では「閉じる」が効く', () => {
    const store = start()
    fail(store, begin(store), '理由。')
    key(closeOf('理由。'))
    expect(texts()).toEqual([])
  })

  it('[K18・I7] あとから足した知らせだけが素通し。前からある知らせは数え直さない', () => {
    const store = start()
    fakeRects()
    fail(store, begin(store, 'k1'), '一。')
    pass(ARM_MS)
    fail(store, begin(store, 'k2'), '二。')
    expect([fresh('一。'), fresh('二。')]).toEqual([false, true])
  })
})

// ---- 動いた知らせ（Q-1076） ----

describe('動いた知らせは、下へ通さず、押しを受けずに止める', () => {
  frameSuite()

  it('[Q-1076・I7・⑤] 上の知らせを閉じて下の「閉じる」が上がったら、0.5 秒は指の押しを受けない', () => {
    fakeRects()
    const store = start()
    fail(store, begin(store, 'k1'), '一。')
    fail(store, begin(store, 'k2'), '二。')
    pass(ARM_MS)
    tap(closeOf('一。'))
    expect(texts()).toEqual(['頭。二。'])
    expect(fresh('二。'), '動いた知らせは下へ通さない（A8）').toBe(false)
    tap(closeOf('二。'))
    pass(ARM_MS - 1)
    tap(closeOf('二。'))
    expect(texts()).toEqual(['頭。二。'])
    pass(1)
    tap(closeOf('二。'))
    expect(texts()).toEqual([])
  })

  it('[Q-1076・A11] 文が差しかわって長くなり「閉じる」が動いたら、0.5 秒は指の押しを受けない', () => {
    fakeRects()
    const store = start()
    const op = begin(store)
    fail(store, op, '短い。')
    pass(ARM_MS)
    act(() => store.revise(op, 'これは前よりずっと長い理由の文です。'))
    expect(fresh('長い理由')).toBe(false)
    tap(closeOf('長い理由'))
    expect(texts()).toHaveLength(1)
    pass(ARM_MS)
    tap(closeOf('長い理由'))
    expect(texts()).toEqual([])
  })
})

// ---- フォーカスの移し替え（C05） ----

describe('枠に隠れたフォーカスは「閉じる」へ移し、直後 0.5 秒はキーも受けない', () => {
  frameSuite()
  beforeEach(fakeRects)

  const button = (name: string) => screen.getByRole('button', { name })
  const focus = (el: HTMLElement) => act(() => el.focus())
  const hiddenFocus = () => {
    const store = start()
    focus(button('隠れる所のボタン'))
    fail(store, begin(store), '理由。')
    return store
  }

  it('[K14・Q-1054・I8] 枠が出てフォーカスのあるボタンが隠れたら、枠のいちばん新しい「閉じる」へ移る', () => {
    const store = start()
    fail(store, begin(store, 'k1'), '一。')
    // 人が Tab で枠の下へ入った形（アプリが移したのなら、その場で「一。」の「閉じる」へ移る。下の K14 のテスト）。
    fireEvent.keyDown(document.body, { key: 'Tab' })
    focus(button('隠れる所のボタン'))
    expect(document.activeElement, '人が動かした先からは、すぐには移さない').toBe(button('隠れる所のボタン'))
    fail(store, begin(store, 'k2'), '二。')
    expect(document.activeElement).toBe(closeOf('二。'))
  })

  it('[Q-1054・守り] 隠れていないボタンからは、移さない', () => {
    const store = start()
    focus(button('外のボタン'))
    fail(store, begin(store), '理由。')
    expect(document.activeElement).toBe(button('外のボタン'))
  })

  it('[K14・A2・守り] 文字を打っている欄からは、隠れても取らない', () => {
    const store = start()
    focus(screen.getByRole('textbox', { name: '打つ欄' }))
    fail(store, begin(store), '理由。')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '打つ欄' }))
  })

  it('[Q-1072・I7・A1] 移した直後の 0.5 秒は、キー（Enter・Space）の押しも受けない', () => {
    hiddenFocus()
    expect(document.activeElement).toBe(closeOf('理由。'))
    key(closeOf('理由。'))
    pass(ARM_MS - 1)
    key(closeOf('理由。'))
    expect(texts()).toEqual(['頭。理由。'])
    pass(1)
    key(closeOf('理由。'))
    expect(texts()).toEqual([])
  })

  it('[K14・Q-1054] 「閉じる」で閉じたら、もとのボタンへ戻す', () => {
    hiddenFocus()
    expect(document.activeElement).toBe(closeOf('理由。'))
    pass(ARM_MS)
    key(closeOf('理由。'))
    expect(document.activeElement).toBe(button('隠れる所のボタン'))
  })

  it('[A4] 移したあと人がほかへ動いたら、戻り先は捨てる（あとで横から奪わない）', () => {
    const store = hiddenFocus()
    expect(document.activeElement).toBe(closeOf('理由。'))
    focus(button('外のボタン'))
    act(() => store.drop('k'))
    expect(document.activeElement).toBe(button('外のボタン'))
  })

  it('[A5] 戻り先がなくなっていたら、画面の見出しへ', () => {
    const store = start()
    // React の外のボタンにする（React が持つ物を外から消すと、片づけで落ちるため）。
    const own = document.body.appendChild(document.createElement('button'))
    own.setAttribute('data-y', '50')
    focus(own)
    fail(store, begin(store), '理由。')
    expect(document.activeElement).toBe(closeOf('理由。'))
    own.remove()
    pass(ARM_MS)
    key(closeOf('理由。'))
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: '画面' }))
  })

  it('[A6] 2 件あって 1 件を閉じ、まだ隠れていれば次の「閉じる」のまま。全部閉じたら戻す', () => {
    const store = hiddenFocus()
    fail(store, begin(store, 'k2'), '二。')
    pass(ARM_MS)
    key(closeOf('理由。'))
    expect(document.activeElement).toBe(closeOf('二。'))
    pass(ARM_MS)
    key(closeOf('二。'))
    expect(document.activeElement).toBe(button('隠れる所のボタン'))
  })

  it('[K14] 「閉じる」のあと見出しへ移る時は、画面を送らない（preventScroll）', () => {
    const store = start()
    fail(store, begin(store), '理由。')
    pass(ARM_MS)
    const spy = vi.spyOn(screen.getByRole('heading', { name: '画面' }), 'focus')
    focus(closeOf('理由。'))
    key(closeOf('理由。'))
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ preventScroll: true }))
  })
})

// ---- 枠の CSS（C03） ----

describe('枠は中身に重ねる（CSS の文字で確かめる）', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const bodyOf = (selector: string) =>
    Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      .filter((m) => m[1]!.split(',').some((s) => s.trim() === selector))
      .map((m) => m[2])
      .join(';')

  it('[K12・Q-896] 枠は流れから外して重ねる（下の物を押し下げない）', () => {
    expect(bodyOf('.away-notices')).toMatch(/(^|;)\s*position:\s*(absolute|fixed)\s*(;|$)/)
  })
  it('[K12] 枠か知らせに地の色がある', () => {
    expect(`${bodyOf('.away-notices')};${bodyOf('.away-notice')}`).toMatch(/(^|;)\s*background(-color)?:/)
  })
  it('[K13・I9] 重なりの番号は 3〜7（新着の丸より上、メニュー・窓より下）', () => {
    expect(bodyOf('.away-notices')).toMatch(/(^|;)\s*z-index:\s*[3-7]\s*(;|$)/)
  })
  it('[K12・守り] 高さの上限は見える高さの 3 割', () => {
    expect(bodyOf('.away-notices')).toMatch(/max-height:[^;]*0\.3/)
  })
  it('[K18] 出たばかりの知らせは、押しを下へ通す', () => {
    expect(bodyOf('.away-notice-fresh')).toMatch(/pointer-events:\s*none/)
  })
})

// ---- 決 13 の keepOld を外す（Q-1082） ----

describe('頼み直したら、前の失敗の文は残さない（ログイン・登録・編集）', () => {
  setupMobileSuite()

  const failThenLeave = async (name: string) => {
    const r = await OPS.find((op) => op.name === name)!.make()
    await r.start()
    await r.leave()
    act(() => r.p.resolve(failWith('いまは操作できません。')))
    await expectTexts([r.text('いまは操作できません。')])
    const again = pending()
    r.s.on(r.key, again.handler)
    return r
  }

  it.each([
    ['ログイン', '/login'],
    ['登録', '/signup'],
  ])('[Q-1082・I17・残21] %s：戻ってもう一度押すと、返事を待つ間に前の文は消える', async (name, path) => {
    const r = await failThenLeave(name)
    await pushTo(path)
    await r.start()
    await expectNoFrame()
  })

  it('[Q-1082・I17・B7] 編集：戻ってもう一度「保存」を押すと、返事を待つ間に前の文は消える', async () => {
    const r = await failThenLeave('メッセージの編集')
    await pushTo('/w/3/c/8')
    const row = await rowWith('直した文')
    await r.s.user.click(within(row).getByRole('button', { name: '保存' }))
    await expectNoFrame()
    expect(r.s.count(r.key)).toBe(2)
  })
})
