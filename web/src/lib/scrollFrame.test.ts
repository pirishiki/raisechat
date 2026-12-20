import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeFrame, installFakeLayout, uniformRows, type FakeFrame } from '../test/fakeFrame.ts'
import {
  AT_BOTTOM_PX,
  INPUT_HOLD_MS,
  INPUT_RECENT_MS,
  LOAD_NEAR_PX,
  MIN_FIX_PX,
  MOTION_IDLE_MS,
  READ_BAND_PX,
  TIMER_MIN_MS,
  atBottom,
  fromBottom,
  fromTop,
  isShown,
  pickPart,
} from './scrollFrame.ts'

// 会話の枠の位置の計算（lib/scrollFrame.ts。K1）のテスト。
// 根拠：a-v25.md の K0・K1（位置の計算・isShown・pickPart・しきい値）・0-3 の N1・N4・N21、直しの一覧の Q-489 イ（AT_BOTTOM_PX＝2）。
// 偽の枠（test/fakeFrame.ts）の上で書く。まだ lib/scrollFrame.ts がないので、今は import で落ちる（作る側が作る）。
//
// 仕様で決まっていなくて、このテストが決めたこと：
//   - pickPart は、枠の上の端が .msg-actions の中にあるとき、.msg-actions そのものとその中身を返さない（返すのは行か行の中の別の部品）。
//   - 行が 1 つもない・どの行も見えていないとき、pickPart は null。
//   - isShown の「祖先に absolute/fixed がない」は、要素から document まで見る（枠の中だけに限らない）。

let fake: FakeFrame | null = null
let uninstall: (() => void) | null = null

function setup(opts: Parameters<typeof createFakeFrame>[0] = {}): FakeFrame {
  uninstall = installFakeLayout()
  fake = createFakeFrame({ rows: uniformRows(20, 100), ...opts })
  return fake
}

afterEach(() => {
  fake?.frame.remove()
  fake = null
  uninstall?.()
  uninstall = null
  vi.restoreAllMocks()
})

describe('しきい値（名前と値。Q-489 イ：AT_BOTTOM_PX は 2）', () => {
  it('値', () => {
    expect(AT_BOTTOM_PX).toBe(2)
    expect(READ_BAND_PX).toBe(40)
    expect(LOAD_NEAR_PX).toBe(80)
    expect(MIN_FIX_PX).toBe(1)
    expect(MOTION_IDLE_MS).toBe(400)
    expect(INPUT_RECENT_MS).toBe(1000)
    expect(TIMER_MIN_MS).toBe(4)
    expect(INPUT_HOLD_MS).toBe(100)
  })
})

describe('fromBottom・fromTop・atBottom（境目：0・1・2・2.5・3）', () => {
  it('fromBottom ＝ max(0, −scrollTop)：一番下 0・上へ行くと正・iOS のゴム（scrollTop が正）は 0', () => {
    const f = setup()
    expect(fromBottom(f.frame)).toBe(0)
    f.userScrollTo(730)
    expect(fromBottom(f.frame)).toBe(730)
    // ゴム：本物では scrollTop が正になる。偽の枠は正を許さないので、scrollTop の読みそのものを差しかえて確かめる。
    const rubber = document.createElement('div')
    Object.defineProperty(rubber, 'scrollTop', { value: 30 })
    expect(fromBottom(rubber)).toBe(0)
  })

  it('fromTop ＝ scrollHeight − clientHeight ＋ scrollTop：一番下で 1500・730 上で 770・一番上で 0', () => {
    const f = setup()
    expect(fromTop(f.frame)).toBe(1500)
    f.userScrollTo(730)
    expect(fromTop(f.frame)).toBe(770)
    f.userScrollTo(99999)
    expect(fromTop(f.frame)).toBe(0)
  })

  it.each([
    [0, true],
    [1, true],
    [2, true],
    [2.5, false],
    [3, false],
    [39, false],
    [40, false],
  ])('atBottom：一番下から %s px → %s（AT_BOTTOM_PX 2 以下）', (d, expected) => {
    const f = setup()
    f.userScrollTo(d)
    expect(atBottom(f.frame)).toBe(expected)
  })

  it('境目は fromBottom の読みどおり（2px ちょうどは一番下・2.0001 は一番下でない）', () => {
    const f = setup()
    f.userScrollTo(2)
    expect(atBottom(f.frame)).toBe(true)
    f.userScrollTo(2.0001)
    expect(atBottom(f.frame)).toBe(false)
  })
})

describe('isShown：見える要素か（飛ばす要素と K5 の「消えた」の両方で使う 1 つの関数）', () => {
  it('ふつうの行・行の中の部品は見える', () => {
    const f = setup({ rows: [{ id: 1, spec: { parts: [40, 60] } }] })
    expect(isShown(f.rowEl(1)!)).toBe(true)
    expect(isShown(f.rowEl(1)!.children[1])).toBe(true)
  })

  it('display:none・祖先が display:none・高さ 0・DOM から外れたものは見えない', () => {
    const f = setup({ rows: [{ id: 1, spec: { parts: [40, 60] } }, { id: 2, spec: 0 }, { id: 3, spec: 50 }] })
    f.hideEl(f.rowEl(1)!.children[0] as HTMLElement, true)
    expect(isShown(f.rowEl(1)!.children[0])).toBe(false)
    f.hideEl(f.rowEl(3)!, true)
    expect(isShown(f.rowEl(3)!)).toBe(false)
    expect(isShown(f.rowEl(2)!)).toBe(false)
    const gone = f.rowEl(1)!
    gone.remove()
    expect(isShown(gone)).toBe(false)
  })

  it('子孫：display:none の行の中の部品も見えない', () => {
    const f = setup({ rows: [{ id: 1, spec: { parts: [40, 60] } }] })
    f.hideEl(f.rowEl(1)!, true)
    expect(isShown(f.rowEl(1)!.children[1])).toBe(false)
  })

  it('position が absolute・fixed の要素と、その子孫すべては見えない扱い（浮かぶ部品・送っている印など）', () => {
    const f = setup({ rows: [{ id: 1, spec: { parts: [40, 60] } }] })
    const row = f.rowEl(1)!
    const floating = document.createElement('div')
    floating.style.position = 'absolute'
    floating.dataset.h = '30'
    const deep = document.createElement('span')
    deep.dataset.h = '10'
    const deeper = document.createElement('b')
    deeper.dataset.h = '10'
    deep.appendChild(deeper)
    floating.appendChild(deep)
    row.appendChild(floating)
    expect(isShown(floating)).toBe(false)
    expect(isShown(deep)).toBe(false)
    expect(isShown(deeper)).toBe(false)
    floating.style.position = 'fixed'
    expect(isShown(floating)).toBe(false)
    expect(isShown(deeper)).toBe(false)
    floating.style.position = 'static'
    expect(isShown(floating)).toBe(true)
  })

  it('枠そのものが隠れている（.ws-main[hidden]）と、中の要素は全部見えない', () => {
    const f = setup()
    f.hide()
    expect(isShown(f.rowEl(3)!)).toBe(false)
    f.show()
    expect(isShown(f.rowEl(3)!)).toBe(true)
  })
})

describe('pickPart：枠の上の端をまたぐ一番深い要素（N4・N21）', () => {
  it('行が 1 つもない・body が空なら null', () => {
    const f = setup({ rows: [] })
    expect(pickPart(f.frame, f.body)).toBeNull()
  })

  it('1 つの行の中の葉（子のない行）：またぐ行そのもの。上の端から −70 の行 8', () => {
    const f = setup()
    f.userScrollTo(730)
    expect(pickPart(f.frame, f.body)).toBe(f.rowEl(8))
  })

  it('境目：行の上の端がちょうど枠の上の端（top ≤ 上の端）ならその行・1px 上にずれていれば前の行', () => {
    const f = setup()
    f.userScrollTo(700)
    expect(pickPart(f.frame, f.body)).toBe(f.rowEl(9))
    f.userScrollTo(701)
    expect(pickPart(f.frame, f.body)).toBe(f.rowEl(8))
    f.userScrollTo(699)
    expect(pickPart(f.frame, f.body)).toBe(f.rowEl(9))
  })

  it('行の中へ降りる：またぐ子が 1 つなら、その子（長い p は p のまま）', () => {
    const f = setup({ rows: [{ id: 1, spec: 100 }, { id: 2, spec: { parts: [60, 900, 80] } }, { id: 3, spec: 100 }, ...uniformRows(6, 100).slice(3)] })
    // 全体 100 + 1040 + 100 + 300 ＝ 1540。窓 500。一番下から 600 上げる → viewTop ＝ 1540 − 500 − 600 ＝ 440。行 2 は 100〜1140、p（900）は 160〜1060。
    f.userScrollTo(600)
    const p = f.rowEl(2)!.children[1]
    expect(pickPart(f.frame, f.body)).toBe(p)
  })

  it('またぐ子が複数（横に並ぶアバターと本文）：下の端が一番下の子＝本文を選ぶ（probe70：アバターを選ぶと文字が +60 ずれた）', () => {
    const f = setup({ rows: [{ id: 1, spec: 100 }, { id: 2, spec: 0 }, ...uniformRows(10, 100).slice(2)] })
    const row = f.rowEl(2)!
    row.dataset.flow = 'row'
    delete row.dataset.h
    const avatar = document.createElement('i')
    avatar.dataset.h = '36'
    const text = document.createElement('p')
    text.dataset.h = '120'
    row.append(avatar, text)
    // 行 2 は 100〜220。窓の上の端を 110 に置く（viewTop 110）。
    const total = f.scrollHeight()
    f.userScrollTo(total - 500 - 110)
    // アバターは 100〜136 で上の端をまたぐ・本文は 100〜220 で上の端をまたぐ。下の端が下なのは本文。
    expect(f.topOf(avatar)).toBeCloseTo(-10, 5)
    expect(pickPart(f.frame, f.body)).toBe(text)
  })

  it('行の中にもう 1 段（div の中の p）があれば、一番深い p', () => {
    const f = setup({ rows: [{ id: 1, spec: 100 }, { id: 2, spec: 0 }, ...uniformRows(10, 100).slice(2)] })
    const row = f.rowEl(2)!
    delete row.dataset.h
    const wrap = document.createElement('div')
    const head = document.createElement('p')
    head.dataset.h = '30'
    const bodyText = document.createElement('p')
    bodyText.dataset.h = '150'
    wrap.append(head, bodyText)
    row.appendChild(wrap)
    // 行 2 は 100〜280。本文 p は 130〜280。窓の上の端を 200 に。
    f.userScrollTo(f.scrollHeight() - 500 - 200)
    expect(pickPart(f.frame, f.body)).toBe(bodyText)
  })

  it('枠の上の端が行の間（箱の padding の中）なら、上の端が枠の上の端より下にある最初の行', () => {
    const f = setup()
    f.body.dataset.pad = '20'
    // 一番上まで動かす：viewTop ＝ 0。上の端は padding の中。最初の行は 20〜120。
    f.userScrollTo(99999)
    expect(f.fromTop()).toBe(0)
    expect(pickPart(f.frame, f.body)).toBe(f.rowEl(1))
  })

  it('600 行でも正しく選ぶ。二分探索：getBoundingClientRect の呼び出しは 150 回以内（行ごとに調べる作りだと 600 回をこえる）', () => {
    const f = setup({ rows: uniformRows(600, 40) })
    f.userScrollTo(3000)
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    const part = pickPart(f.frame, f.body)
    // 中身 24000・窓 500・一番下から 3000 → viewTop ＝ 20500 → 行は index 512（20480〜20520）。
    expect(part).toBe(f.rowEl(513))
    expect(spy.mock.calls.length).toBeLessThanOrEqual(150)
  })
})

describe('pickPart：行の数え方と、飛ばす要素', () => {
  it('ol.msg-list は、その子の li（メッセージの行・li.msg-newer・送っている薄い行）を行にする', () => {
    const f = setup({ rows: [] })
    const list = document.createElement('ol')
    list.className = 'msg-list'
    f.body.appendChild(list)
    const items: HTMLElement[] = []
    for (let i = 0; i < 10; i += 1) {
      const li = document.createElement('li')
      li.dataset.h = '100'
      if (i === 9) {
        li.className = 'msg-newer'
      }
      list.appendChild(li)
      items.push(li)
    }
    // 中身 1000・窓 500。一番下から 130 → viewTop ＝ 370。li[3]（300〜400）。
    f.userScrollTo(130)
    expect(pickPart(f.frame, f.body)).toBe(items[3])
    // viewTop ＝ 450（一番下から 50）→ li[4]（400〜500）。
    f.userScrollTo(50)
    expect(pickPart(f.frame, f.body)).toBe(items[4])
  })

  it('li.msg-newer が上の端をまたいでも部品にしない（読み足すと中身の端へ動くため）。その上の、見える最後の行を選ぶ', () => {
    const f = setup({ rows: [] })
    const list = document.createElement('ol')
    list.className = 'msg-list'
    f.body.appendChild(list)
    const items: HTMLElement[] = []
    for (let i = 0; i < 6; i += 1) {
      const li = document.createElement('li')
      li.dataset.h = i === 5 ? '600' : '100'
      if (i === 5) {
        li.className = 'msg-newer'
      }
      list.appendChild(li)
      items.push(li)
    }
    // 中身 1100・窓 500。一番下 ＝ viewTop 600 → li.msg-newer（500〜1100）が上の端をまたぐが、飛ばして li[4]。
    expect(pickPart(f.frame, f.body)).toBe(items[4])
  })

  it('スレッドの親（.msg-thread-parent）・読み込み中の仮の行は、data-msg-id がなくても行。古い分のボタンの行（.msg-older）は部品にしない', () => {
    const f = setup({ rows: [] })
    const older = document.createElement('div')
    older.className = 'msg-older'
    older.dataset.h = '80'
    const parent = document.createElement('div')
    parent.className = 'msg-thread-parent'
    parent.dataset.h = '120'
    f.body.append(older, parent, ...uniformRows(6, 100).map((r) => {
      const d = document.createElement('div')
      d.dataset.h = String(100)
      d.dataset.msgId = String(r.id)
      return d
    }))
    // 中身 800・窓 500。viewTop ＝ 40 → 古い分（0〜80）がまたぐが、飛ばして、その下の親（80〜200）。viewTop ＝ 100 → 親。
    f.frame.scrollTop = -(800 - 500 - 40)
    expect(pickPart(f.frame, f.body)).toBe(parent)
    f.frame.scrollTop = -(800 - 500 - 100)
    expect(pickPart(f.frame, f.body)).toBe(parent)
  })

  it('position が absolute・fixed の要素（浮かぶ部品）と display:none・高さ 0 の行は、またいでいても選ばない', () => {
    const f = setup({ rows: uniformRows(10, 100) })
    f.userScrollTo(f.scrollHeight() - 500 - 330) // viewTop 330 → 行 4（300〜400）
    const floating = document.createElement('div')
    floating.style.position = 'absolute'
    floating.dataset.h = '300'
    f.rowEl(4)!.appendChild(floating)
    expect(pickPart(f.frame, f.body)).toBe(f.rowEl(4))
    // 行 4 を display:none にすると、そこは詰まる（行 5 が 300〜400 に来る）。選ぶのは行 5。
    f.hideEl(f.rowEl(4)!, true)
    expect(pickPart(f.frame, f.body)).not.toBe(f.rowEl(4))
    // 高さ 0 の行は、またがない。
    f.hideEl(f.rowEl(4)!, false)
    const empty = document.createElement('div')
    empty.dataset.h = '0'
    f.rowEl(3)!.after(empty)
    expect(pickPart(f.frame, f.body)).toBe(f.rowEl(4))
  })

  it('スマホ幅の .msg-actions（開くたびに入れかわる箱）は、名前で飛ばす：またいでいても返さない', () => {
    const f = setup({ rows: [{ id: 1, spec: 100 }, { id: 2, spec: { parts: [60, 80, 60] } }, ...uniformRows(10, 100).slice(2)] })
    const actions = f.rowEl(2)!.children[1] as HTMLElement
    actions.className = 'msg-actions'
    // 行 2 は 100〜300。.msg-actions は 160〜240。窓の上の端を 200 に。
    f.userScrollTo(f.scrollHeight() - 500 - 200)
    const part = pickPart(f.frame, f.body)
    expect(part).not.toBeNull()
    expect(part).not.toBe(actions)
    expect(actions.contains(part)).toBe(false)
    // 行そのものか、行の中の別の部品。
    expect(f.rowEl(2)!.contains(part)).toBe(true)
  })

  it('文字だけの部分（テキストノード）は見ない：文字だけの行は行そのものが部品', () => {
    const f = setup({ rows: [{ id: 1, spec: 100 }, { id: 2, spec: 0 }, ...uniformRows(6, 100).slice(2)] })
    const row = f.rowEl(2)!
    delete row.dataset.h
    row.dataset.h = '100'
    row.textContent = 'ただの文字'
    f.userScrollTo(f.scrollHeight() - 500 - 150)
    expect(pickPart(f.frame, f.body)).toBe(row)
  })

  it('1 つも見えている行がなければ null（全部 display:none）', () => {
    const f = setup({ rows: uniformRows(4, 100) })
    for (const id of [1, 2, 3, 4]) {
      f.hideEl(f.rowEl(id)!, true)
    }
    expect(pickPart(f.frame, f.body)).toBeNull()
  })
})
