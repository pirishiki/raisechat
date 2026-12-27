import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Reaction } from './api/messages.ts'
import { reactorsText } from './lib/reactions.ts'
import { ReactionBar } from './messages/ReactionBar.tsx'
import { FakeResizeObserver, fireResize, installFakeResizeObserver } from './test/fakeResizeObserver.ts'

// 「誰が付けたか」の札に、上のすき間に入るだけの名前を出す（機能定義書の F-17、要件定義書の Q-710）。
// jsdom は大きさを計れないので、まねる：札は 1 行 18 文字・1 行 18px・上下 10px。枠の上の端は 100px。
// 本物の置き場（並びの上・下へ出ない・枠に切られない）は、実物のブラウザーで確かめた（docs/matrix-reaction-tip.md）。

const TOP = 100
let barTop = 0
let shown = true
// 1 行に入る文字の数（文字の形や幅で変わる）。
let perLine = 18
// 札の大きさを計った回数。
let measured = 0
let undo = () => {}
const lines = (n: number) => n * 18 + 10

beforeEach(() => {
  shown = true
  perLine = 18
  measured = 0
  barTop = TOP + 4 + 500
  undo = installFakeResizeObserver()
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.className === 'reaction-tip-eye') {
      return shown ? 1 : 0
    }
    if (this.className === 'reaction-tip') {
      measured += 1
    }
    return this.className === 'reaction-tip' && shown ? lines(Math.ceil((this.textContent ?? '').length / perLine)) : 0
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const top = this.className === 'reactions' ? barTop : this.className === 'frame' ? TOP : 0
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) }
  })
})

afterEach(() => {
  cleanup()
  undo()
  vi.restoreAllMocks()
})

// 名前は 8 文字ずつ（「、」を入れて 9 文字）。
const people = (n: number, name = (i: number) => `名前${String(i).padStart(6, '0')}`) => Array.from({ length: n }, (_, i) => ({ id: i + 1, displayName: name(i + 1) }))
const rx = (users: Reaction['users'], count = users.length): Reaction[] => [{ emoji: '👍', count, mine: false, users }]

function ui(reactions: Reaction[], more: { pending?: string[]; tipEmoji?: string | null } = {}) {
  return (
    <div className="frame" style={{ overflowY: 'auto' }}>
      <div>
        <ReactionBar reactions={reactions} pending={more.pending ?? []} error={null} canAdd={false} pickerOpen={false} onToggle={() => {}} onOpenPicker={() => {}} tipEmoji={more.tipEmoji ?? null} />
      </div>
    </div>
  )
}
const tip = () => document.querySelector<HTMLElement>('.reaction-tip')!
const wrap = () => document.querySelector<HTMLElement>('.reaction-wrap')!
const frame = () => document.querySelector<HTMLElement>('.frame')!
// すき間（枠の上の端から、並びの 4px 上まで）を決める。
const room = (px: number) => {
  barTop = TOP + 4 + px
}
// 札が見えるようになった・隠れた（CSS が出し消しし、大きさの見張りが鳴る）。何で見えたかは、部品は知らない。
const show = (on = true) => {
  shown = on
  fireResize()
}
const names = (n: number) => people(n).map((p) => p.displayName).join('、')

describe('札の文（reactorsText）', () => {
  it.each([
    [3, 3, '名前000001、名前000002、名前000003 が付けました'],
    [3, 2, '名前000001、名前000002 ほか 1 人が付けました'],
    [3, 0, '3 人が付けました'],
    [12, 10, `${names(10)} ほか 2 人が付けました`],
    [12, 1, '名前000001 ほか 11 人が付けました'],
  ])('%i 人のうち %i 人を出す', (count, show, want) => {
    expect(reactorsText(rx(people(Math.min(count, 10)), count)[0], undefined, show)).toBe(want)
  })
})

describe('入るだけ名前を出す（Q-710）', () => {
  it.each([
    ['広い：8 人とも出す', 500, `${names(8)} が付けました`],
    // 全部で 78 文字＝5 行＝100px。
    ['ちょうど入る：8 人とも出す', 100, `${names(8)} が付けました`],
    ['1px 足りない：7 人では 4 行に入らず、減らす', 99, `${names(6)} ほか 2 人が付けました`],
    ['2 行分', 46, `${names(2)} ほか 6 人が付けました`],
    ['1 行分：名前は入らず、人数だけ', 28, '8 人が付けました'],
    ['1 行も入らない：人数だけ', 10, '8 人が付けました'],
    ['並びが枠の上へはみ出している：人数だけ', -30, '8 人が付けました'],
  ])('%s', (_, px, want) => {
    room(px)
    render(ui(rx(people(8))))
    show()
    expect(tip().textContent).toBe(want)
  })

  it('長い名前（30 文字）が 1 人だけで、1 行分しかない：人数だけにする', () => {
    room(28)
    render(ui(rx(people(1, () => 'あ'.repeat(30)))))
    show()
    expect(tip().textContent).toBe('1 人が付けました')
  })

  it.each([10, -30])('短い名前（1 行で書ける）でも、1 行分のすき間がなければ人数だけにする（すき間 %i px）', (px) => {
    room(px)
    render(ui(rx(people(1, () => '太郎'))))
    show()
    expect(tip().textContent).toBe('1 人が付けました')
  })

  it('長押しで出した時は、見張りの知らせを待たずに計る（外側が、見えるところまで動かす前に）', () => {
    room(46)
    shown = false
    const { rerender } = render(ui(rx(people(8))))
    shown = true
    rerender(ui(rx(people(8)), { tipEmoji: '👍' }))
    expect(tip().textContent).toBe(`${names(2)} ほか 6 人が付けました`)
  })

  it('大きさが変わらないまま並びだけが動いても、描き直しの時に計り直す', () => {
    const { rerender } = render(ui(rx(people(8))))
    show()
    room(46)
    rerender(ui(rx(people(8))))
    expect(tip().textContent).toBe(`${names(2)} ほか 6 人が付けました`)
  })

  it('出ている間に一覧が動いた・大きさが変わったら、計り直す（減らす・戻す）', () => {
    render(ui(rx(people(8))))
    show()
    room(46)
    fireEvent.scroll(frame())
    expect(tip().textContent).toBe(`${names(2)} ほか 6 人が付けました`)
    room(500)
    fireResize()
    expect(tip().textContent).toBe(`${names(8)} が付けました`)
  })

  it('一覧を動かしている間は、同じ人数の高さを 2 度は計らない（スクロールを重くしない）', () => {
    render(ui(rx(people(8))))
    show()
    room(10)
    fireEvent.scroll(frame())
    measured = 0
    for (const px of [46, 28, 500, 99, -30, 46]) {
      room(px)
      fireEvent.scroll(frame())
    }
    expect(tip().textContent).toBe(`${names(2)} ほか 6 人が付けました`)
    expect(measured).toBe(0)
    // 大きさが変わったら、控えを捨てて計り直す。
    fireResize()
    expect(measured).toBeGreaterThan(0)
  })

  it('控えができたあとで、1 人も入らない所へ動いたら、人数だけに書きかえる', () => {
    render(ui(rx(people(8))))
    show()
    for (const [px, want] of [[10, '8 人が付けました'], [500, `${names(8)} が付けました`], [10, '8 人が付けました']] as const) {
      room(px)
      fireEvent.scroll(frame())
      expect(tip().textContent).toBe(want)
    }
  })

  it('出ている間に、同じ人数で名前が長くなったら、新しい名前の高さで決める', () => {
    room(46)
    const { rerender } = render(ui(rx(people(8))))
    show()
    rerender(ui(rx(people(8, (i) => `長い名前${String(i).padStart(14, '0')}`))))
    // 1 人でも「長い名前…（18 文字） ほか 7 人が付けました」で 2 行。2 人だと 3 行で入らない。
    expect(tip().textContent).toBe('長い名前00000000000001 ほか 7 人が付けました')
  })

  it('全部の名前の文が同じでも、名前の区切りがちがえば計り直す', () => {
    room(28)
    const { rerender } = render(ui(rx([{ id: 1, displayName: 'あ'.repeat(20) + '、い' }, { id: 2, displayName: 'う' }])))
    show()
    expect(tip().textContent).toBe('2 人が付けました')
    rerender(ui(rx([{ id: 1, displayName: 'え' }, { id: 2, displayName: 'お'.repeat(20) + '、い、う' }])))
    expect(tip().textContent).toBe('え ほか 1 人が付けました')
  })

  it('隠れている間に幅が変わったあと、長押しで出したら、知らせを待たずに今の幅で決める', () => {
    room(46)
    const { rerender } = render(ui(rx(people(8))))
    show()
    show(false)
    perLine = 36
    fireResize()
    shown = true
    rerender(ui(rx(people(8)), { tipEmoji: '👍' }))
    expect(tip().textContent).toBe(`${names(6)} ほか 2 人が付けました`)
  })

  it('隠れている間の高さ（0）は控えない', () => {
    room(46)
    shown = false
    const { rerender } = render(ui(rx(people(8)), { tipEmoji: '👍' }))
    shown = true
    rerender(ui(rx(people(8)), { tipEmoji: '👍' }))
    expect(tip().textContent).toBe(`${names(2)} ほか 6 人が付けました`)
  })

  it('文字があとから本来の形に差し替わったら、計り直す（読みこみ中なら ready を待つ）。その間に隠れたら計らない', async () => {
    let done = () => {}
    const fonts = { status: 'loading', ready: Promise.resolve() }
    const load = () => {
      fonts.status = 'loading'
      fonts.ready = new Promise<void>((ok) => {
        done = () => {
          fonts.status = 'loaded'
          ok()
        }
      })
    }
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts })
    try {
      load()
      room(46)
      render(ui(rx(people(8))))
      show()
      expect(tip().textContent).toBe(`${names(2)} ほか 6 人が付けました`)
      perLine = 36
      await act(async () => done())
      expect(tip().textContent).toBe(`${names(6)} ほか 2 人が付けました`)
      // もう一度読みこみが始まっても、また待つ。隠れたあとに読み終わったら、計らない。
      load()
      fireEvent.scroll(frame())
      show(false)
      measured = 0
      await act(async () => done())
      expect(measured).toBe(0)
      show()
      load()
      fireEvent.scroll(frame())
      perLine = 18
      await act(async () => done())
      expect(tip().textContent).toBe(`${names(2)} ほか 6 人が付けました`)
    } finally {
      Reflect.deleteProperty(document, 'fonts')
    }
  })

  it('出ている間に付けた人が変わったら、新しい文で計り直す', () => {
    room(46)
    const { rerender } = render(ui(rx(people(8))))
    show()
    rerender(ui(rx(people(9))))
    expect(tip().textContent).toBe(`${names(2)} ほか 7 人が付けました`)
  })

  it('隠れている間に置き場と人数が変わったら、次に見えた時に計り直す', () => {
    const { rerender } = render(ui(rx(people(8))))
    show()
    show(false)
    room(46)
    rerender(ui(rx(people(9))))
    show()
    expect(tip().textContent).toBe(`${names(2)} ほか 7 人が付けました`)
  })

  it('名前を減らしても、読み上げの説明は、サーバーが送った名前の全部', () => {
    room(28)
    render(ui(rx(people(10), 12)))
    show()
    expect(tip().textContent).toBe('12 人が付けました')
    expect(wrap().querySelector('button')).toHaveAccessibleDescription(`${names(10)} ほか 2 人が付けました`)
    expect(tip().closest('[aria-hidden="true"]')).not.toBeNull()
  })

  it('隠れている間は計らない。部品が消えたら、見張りも聞き手も残さない', () => {
    shown = false
    const { unmount } = render(ui(rx(people(8))))
    expect(FakeResizeObserver.all.size).toBe(1)
    const remove = vi.spyOn(frame(), 'removeEventListener')
    show()
    show(false)
    expect(remove.mock.calls.map((c) => c[0])).toContain('scroll')
    const before = tip().textContent
    measured = 0
    room(28)
    fireEvent.scroll(frame())
    fireResize()
    expect(tip().textContent).toBe(before)
    expect(measured).toBe(0)
    show()
    remove.mockClear()
    unmount()
    expect(FakeResizeObserver.all.size).toBe(0)
    expect(remove.mock.calls.map((c) => c[0])).toContain('scroll')
  })
})

describe('隠れている札', () => {
  it('描き直しても、減らした文を作らない（名前を引くのは、全部の名前の 1 回分だけ）', () => {
    shown = false
    const users = people(10)
    const { rerender } = render(ui(rx(users)))
    let read = 0
    const counted = users.map((u) => ({ id: u.id, get displayName() { read += 1; return u.displayName } }))
    measured = 0
    rerender(ui(rx(counted)))
    // 10 人 × 2 回（読み上げの説明の並びと、全部の名前の文）。
    expect(read).toBeLessThanOrEqual(20)
    expect(measured).toBe(0)
  })
})

// 札の置き場と出し消しは CSS だけで決めている。jsdom は並べ方を計算しないので、決まりの文があるかを見る
// （動きは、実物のブラウザーで確かめた。docs/matrix-reaction-tip.md）。
describe('札の CSS（Q-708・Q-709）', () => {
  const plain = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(',').map((x) => x.trim().replace(/\s+/g, ' ')),
    body: m[2],
  }))
  const body = (selector: string) => rules.filter((r) => r.selectors.includes(selector)).map((r) => r.body).join('\n')

  it('外の箱は並びと同じ大きさ・中の箱の下の端は並びの下の端で、札はその中で枠の上の端に止まる（並びより下へ出ない）', () => {
    expect(body('.reaction-tip-box')).toMatch(/position:\s*absolute;/)
    expect(body('.reaction-tip-box')).toMatch(/inset:\s*0;/)
    expect(body('.reaction-tip-box')).toMatch(/container-type:\s*size;/)
    expect(body('.reaction-tip-range')).toMatch(/bottom:\s*0;/)
    expect(body('.reaction-tip-foot')).toMatch(/height:\s*calc\(100cqh \+ 4px\);/)
    expect(body('.reaction-tip')).toMatch(/position:\s*sticky;/)
    expect(body('.reaction-tip')).toMatch(/top:\s*0;/)
  })

  it('箱の大きさの元は、並び全体（1 つのボタンではない）', () => {
    expect(body('.reactions')).toMatch(/position:\s*relative;/)
    expect(body('.reaction-wrap')).not.toMatch(/position:/)
  })

  it('見張りの点には大きさがある（なくすと、見えたことに気づけず、名前を減らせない）', () => {
    expect(body('.reaction-tip-eye')).toMatch(/width:\s*1px;/)
    expect(body('.reaction-tip-eye')).toMatch(/height:\s*1px;/)
  })

  it('マウスを乗せて出す決まりは、マウスのある画面だけ（指の画面で、短く押して出さない。Q-410）', () => {
    expect(plain).toMatch(/@media \(hover: hover\) \{\s*:root\[data-tip-by='mouse'\] \.reaction-wrap:not\(\[data-waiting\]\) \.reaction:hover ~ \.reaction-tip-box \{/)
  })

  it('マウスで乗せた札は押しを受けない。キー・長押しの札は受ける（下に隠れたリンクを押さない。Q-716）', () => {
    expect(body('.reaction-tip-box')).toMatch(/pointer-events:\s*none;/)
    expect(body('.reaction-tip')).toMatch(/pointer-events:\s*none;/)
    expect(body(":root[data-tip-by='key'] .reaction-tip")).toMatch(/pointer-events:\s*auto;/)
    expect(body(":root[data-tip-by='touch'] .reaction-tip")).toMatch(/pointer-events:\s*auto;/)
  })

  it('ふだんは出さない。出すのは、待っていない絵文字の、最後に使ったもの（キー・指・マウス）の札だけ。3 つの道は重ならない（Q-715）', () => {
    const box = rules.flatMap((r) => r.selectors.filter((x) => x.endsWith('.reaction-tip-box')).map((x) => [x, r.body.match(/display:\s*([\w-]+)/)?.[1]] as const)).filter(([, d]) => d !== undefined)
    expect(box).toEqual([
      ['.reaction-tip-box', 'none'],
      [":root[data-tip-by='key'] .reaction-wrap:not([data-waiting]):has(:focus-visible) .reaction-tip-box", 'block'],
      [":root[data-tip-by='touch'] .reaction-wrap:not([data-waiting])[data-tip-open] .reaction-tip-box", 'block'],
      [":root[data-tip-by='mouse'] .reaction-wrap:not([data-waiting]) .reaction:hover ~ .reaction-tip-box", 'block'],
    ])
  })
})
