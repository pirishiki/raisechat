import { act, cleanup, fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ARM_MS } from '../lib/useArmed.ts'
import { realArmTime } from '../test/armTime.ts'
import { fakeRects, forgetFakes, pass, setFrameTop, startFrame } from '../test/noticeFrameWorld.tsx'

// 重ねた知らせの枠：出て・動いて 0.5 秒と、フォーカスの移し替えの、細かい場面（L-203 の段 3・4。表 ⑤⑥⑦。名前の頭は場面の番号）。

realArmTime()
beforeEach(() => {
  vi.useFakeTimers()
  fakeRects()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  forgetFakes()
})
const phase = (el: Element) => ['fresh', 'held', 'keys'].filter((name) => el.classList.contains(`away-notice-${name}`)).join()

describe('出て 0.5 秒・動いて 0.5 秒', () => {
  it('[残54] 出て 0.5 秒のうちに画面ごと移ったら、残った知らせは下へ通さず、止めるほうにする', () => {
    const w = startFrame()
    w.fail('k', '一。')
    pass(100)
    w.moveTo('b')
    expect(phase(w.find('一。'))).toBe('held')
    pass(ARM_MS)
    expect(phase(w.find('一。'))).toBe('')
  })

  it('[残54] 前から出ていた知らせは、画面ごと移っても数え直さない', () => {
    const w = startFrame()
    w.fail('k', '一。')
    pass(ARM_MS)
    w.moveTo('b')
    expect(phase(w.find('一。'))).toBe('')
  })

  it('[⑤窓の後ろ・窓を閉じて、いま見えた] 窓の後ろで出た知らせは、窓を閉じて見えた時から 0.5 秒を数える', async () => {
    const w = startFrame()
    await w.setInert(true)
    w.fail('k', '一。')
    pass(ARM_MS * 3)
    expect(phase(w.find('一。'))).toBe('')
    await w.setInert(false)
    expect(phase(w.find('一。'))).toBe('fresh')
    pass(ARM_MS)
    expect(phase(w.find('一。'))).toBe('')
  })

  it.each([
    ['A12 接続の帯が出る・幅や向きが変わる', () => fireEvent(window, new Event('resize')), 'held'],
    ['人が枠の中を送る', () => fireEvent.scroll(document.querySelector('.away-notices') as Element), ''],
  ])('[残44] %s：「閉じる」の場所が変わった時の扱い', (_name, happen, want) => {
    const w = startFrame()
    w.fail('k', '一。')
    pass(ARM_MS)
    setFrameTop(40)
    happen()
    act(() => undefined)
    expect(phase(w.find('一。'))).toBe(want)
    // 送っただけの時も、場所は覚え直している（次に描き直した時に、動いたと数えない）。
    if (want === '') {
      fireEvent(window, new Event('resize'))
      expect(phase(w.find('一。'))).toBe('')
    }
  })

  it('大きさが変わっても、「閉じる」が動いていなければ止めない', () => {
    const w = startFrame()
    w.fail('k', '一。')
    pass(ARM_MS)
    fireEvent(window, new Event('resize'))
    expect(phase(w.find('一。'))).toBe('')
  })

  it('同じ鍵の別の失敗に、その場で差しかわったら、場所が同じでも 0.5 秒は受けない（読む前に閉じない）', () => {
    const w = startFrame()
    w.fail('k', '一。')
    pass(ARM_MS)
    act(() => w.store.fail(w.store.begin('k', '', true), { place: '', head: '', reason: '二。', tail: '' }))
    expect(phase(w.find('二。'))).toBe('held')
    w.tap('二。')
    expect(w.texts()).toEqual(['二。'])
  })

  it('動いて止めている間も、キーは効く', () => {
    const w = startFrame()
    w.appFocus(w.el('見える'))
    w.fail('k', '一。')
    w.fail('k2', '二。')
    pass(ARM_MS)
    w.press('一。')
    expect(phase(w.find('二。'))).toBe('held')
    w.press('二。')
    expect(w.texts()).toEqual([])
  })

  it('[残50] 素通しの知らせがある間だけ、枠の入れ物も押しを受けない', () => {
    const w = startFrame()
    const passing = () => document.querySelector('.away-notices')?.classList.contains('away-notices-passing')
    w.fail('k', '一。')
    expect(passing()).toBe(true)
    pass(ARM_MS)
    expect(passing()).toBe(false)
    w.fail('k2', '二。')
    expect(passing()).toBe(true)
  })
})

describe('フォーカスの移し替え', () => {
  it('[K14] アプリが枠の下の物へフォーカスを移したら、「閉じる」へ。閉じたら、もとの先へ', () => {
    const w = startFrame()
    w.appFocus(w.el('見える'))
    w.fail('k', '一。')
    pass(ARM_MS)
    w.appFocus(w.el('隠れる'))
    expect(document.activeElement).toBe(w.closeOf('一。'))
    w.press('一。')
    expect(w.texts(), '移して 0.5 秒はキーを受けない').toEqual(['一。'])
    expect(phase(w.find('一。'))).toBe('keys')
    pass(ARM_MS)
    w.press('一。')
    expect(document.activeElement).toBe(w.el('隠れる'))
  })

  it('人が Tab で枠の下へ入った時は、移さない（移すと、そこから先へ進めない）', () => {
    const w = startFrame()
    w.fail('k', '一。')
    w.tabTo(w.el('隠れる'))
    expect(document.activeElement).toBe(w.el('隠れる'))
  })

  // 印を時間（setTimeout(0)）で捨てると、合図とフォーカスの移動の間が空くブラウザーで、人の動きをアプリの動きと取り違える（過去の指摘：L-151 と同じ形）。
  it('キー・押しの合図のあと、少したってからフォーカスが動いても、人の動きとして移さない', () => {
    const w = startFrame()
    w.fail('k', '一。')
    fireEvent.keyDown(document.body, { key: 'Tab' })
    pass(50)
    w.appFocus(w.el('隠れる'))
    fireEvent.keyUp(w.el('隠れる'), { key: 'Tab' })
    expect(document.activeElement).toBe(w.el('隠れる'))
    w.appFocus(w.el('見える'))
    fireEvent.mouseDown(w.el('隠れる'))
    pass(50)
    w.appFocus(w.el('隠れる'))
    fireEvent.mouseUp(w.el('隠れる'))
    expect(document.activeElement).toBe(w.el('隠れる'))
  })

  it.each([
    ['キーを離した', () => void fireEvent.keyUp(document.body, { key: 'Tab' })],
    ['キーを離す前に、ほかの窓へ移った', () => void fireEvent(window, new Event('blur'))],
  ])('人の動きの印は、%s時に捨てる：そのあとアプリが枠の下へ移したら「閉じる」へ移す', (_, end) => {
    const w = startFrame()
    w.fail('k', '一。')
    fireEvent.keyDown(document.body, { key: 'Tab' })
    end()
    w.appFocus(w.el('隠れる'))
    expect(document.activeElement).toBe(w.closeOf('一。'))
  })

  it('フォーカスを動かさないキー（文字など）を押している間は、アプリの動きとして扱う', () => {
    const w = startFrame()
    w.fail('k', '一。')
    fireEvent.keyDown(document.body, { key: 'e' })
    w.appFocus(w.el('隠れる'))
    expect(document.activeElement).toBe(w.closeOf('一。'))
  })

  it('[A2] アプリが打つ欄へ移した時は、枠の下でも移さない', () => {
    const w = startFrame()
    w.fail('k', '一。')
    w.appFocus(w.el('打つ欄'))
    expect(document.activeElement).toBe(w.el('打つ欄'))
  })

  it('[？10] 移したあと、文が自分で消えた（あとの成功）時も、もとの物へ戻す', () => {
    const w = startFrame()
    w.appFocus(w.el('隠れる'))
    w.fail('k', '一。')
    expect(document.activeElement).toBe(w.closeOf('一。'))
    act(() => w.store.done(w.store.begin('k', '', true)))
    expect(document.activeElement).toBe(w.el('隠れる'))
  })

  it('[A3] 窓を閉じて、戻り先が枠の下だったら、「閉じる」へ', async () => {
    const w = startFrame()
    await w.setInert(true)
    w.appFocus(w.el('窓の中'))
    w.fail('k', '一。')
    expect(document.activeElement, '窓の中のフォーカスは動かさない').toBe(w.el('窓の中'))
    await w.setInert(false)
    w.appFocus(w.el('隠れる'))
    expect(document.activeElement).toBe(w.closeOf('一。'))
  })

  it('1 つ閉じて見出しへ移る時、見出しが残りの枠の下なら、次の「閉じる」へ。全部閉じたら見出しへ', () => {
    const w = startFrame()
    w.fail('k', '一。')
    w.fail('k2', '二。')
    pass(ARM_MS)
    w.tabTo(w.closeOf('一。'))
    w.press('一。')
    expect(document.activeElement).toBe(w.closeOf('二。'))
    pass(ARM_MS)
    w.press('二。')
    expect(document.activeElement).toBe(w.el('画面'))
  })

  it.each([
    ['半分より多く隠れた', '30', '60', true],
    ['半分より少なく隠れた', '60', '100', false],
  ])('[残55] %s', (_name, y, h, moves) => {
    const w = startFrame()
    const target = w.el('隠れる')
    target.setAttribute('data-y', y)
    target.setAttribute('data-h', h)
    w.appFocus(target)
    // 枠の高さは 62（60 ＋ 2 文字）＋「閉じる」の 3 文字＝65 になる。
    w.fail('k', '一。')
    expect(document.activeElement === w.closeOf('一。')).toBe(moves)
  })

  it('[⑦] 枠より手前に重なる物（メニューなど）の中なら、移さない', () => {
    fakeRects('[data-y="40"]')
    const w = startFrame()
    w.appFocus(w.el('隠れる'))
    w.fail('k', '一。')
    expect(document.activeElement).toBe(w.el('隠れる'))
  })

  it('送る箱の外へ切れていて、もともと見えていない物からは、移さない', () => {
    const w = startFrame()
    const list = document.body.appendChild(document.createElement('div'))
    list.style.overflowY = 'auto'
    list.setAttribute('data-y', '100')
    const row = list.appendChild(document.createElement('button'))
    row.setAttribute('data-y', '40')
    w.appFocus(row)
    w.fail('k', '一。')
    expect(document.activeElement).toBe(row)
    list.remove()
    w.appFocus(w.el('見える'))
  })
})

describe('[K15] 枠の上のホイール', () => {
  const sized = (el: Element, scroll: number, client: number) => {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scroll })
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: client })
  }
  const setup = () => {
    const w = startFrame()
    w.fail('k', '一。')
    const frame = document.querySelector('.away-notices') as HTMLElement
    frame.style.overflowY = 'auto'
    const list = document.body.appendChild(document.createElement('div'))
    list.style.overflowY = 'auto'
    sized(list, 1000, 300)
    document.elementsFromPoint = () => [frame, list]
    return { frame, list, end: () => { list.remove(); delete (document as { elementsFromPoint?: unknown }).elementsFromPoint } }
  }
  it('枠の中を送れない時は、下の一覧が動き、一覧にも「人が回した」と伝わる', () => {
    const { frame, list, end } = setup()
    const heard = vi.fn()
    list.addEventListener('wheel', heard)
    expect(fireEvent.wheel(frame, { deltaY: 120 }), '元の動きは止める').toBe(false)
    expect(list.scrollTop).toBe(120)
    expect(heard).toHaveBeenCalledTimes(1)
    end()
  })
  it('指している点の下に送れる物がない時（会話の見出しの上）は、枠のすぐ下の一覧が動く', () => {
    const { frame, list, end } = setup()
    frame.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 500, x: 0, y: 0, width: 500, height: 100 }) as DOMRect
    const header = document.body.appendChild(document.createElement('header'))
    document.elementsFromPoint = (_x, y) => (y > 100 ? [list] : [frame, header])
    expect(fireEvent.wheel(frame, { deltaY: 120, clientX: 50, clientY: 20 })).toBe(false)
    expect(list.scrollTop).toBe(120)
    header.remove()
    end()
  })
  it.each([
    ['枠の中をまだ送れる', (frame: HTMLElement) => sized(frame, 400, 200), {}],
    ['Ctrl を押しながら（拡大）', () => undefined, { ctrlKey: true }],
  ])('%s：触らない', (_name, before, init) => {
    const { frame, list, end } = setup()
    before(frame)
    expect(fireEvent.wheel(frame, { deltaY: 120, ...init })).toBe(true)
    expect(list.scrollTop).toBe(0)
    end()
  })
})
