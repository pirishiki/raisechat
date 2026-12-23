import { afterEach, describe, expect, it } from 'vitest'
import {
  createFakeClock,
  createFakeFrame,
  HEIGHT_ATTRS,
  installFakeLayout,
  layoutMismatchCount,
  poisonHeightForTest,
  setLayoutCheckForTest,
  uniformRows,
  type FakeFrame,
} from './fakeFrame.ts'

// 偽の枠の道具（test/fakeFrame.ts）そのものの正しさを、数え方が合っているかで確かめる。
// 道具がまちがっていると、そのあとの keepView のテストが「作るものの誤り」と「道具の誤り」の見分けがつかなくなるため、先に確かめる。
// 20 行 × 100px ＝ 中身 2000px、窓 500px、枠の上の端は画面の 100px の所。一番下で scrollTop は 0。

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
})

describe('位置の計算（column-reverse：一番下が 0・上へ行くほど負）', () => {
  it('はじめは一番下：scrollTop 0・scrollHeight 2000・clientHeight 500・一番下の行が窓の下の端に着く', () => {
    const f = setup()
    expect(f.frame.scrollTop).toBe(0)
    expect(f.frame.scrollHeight).toBe(2000)
    expect(f.frame.clientHeight).toBe(500)
    expect(f.fromBottom()).toBe(0)
    expect(f.fromTop()).toBe(1500)
    // 行 20（1900〜2000）は、窓の下の端（枠の上の端から 400〜500）にある。
    expect(f.topOf(f.rowEl(20)!)).toBe(400)
    expect(f.rowEl(20)!.getBoundingClientRect().bottom).toBe(100 + 500)
    // 行 16（1500〜1600）が窓の上の端にある。
    expect(f.topOf(f.rowEl(16)!)).toBe(0)
  })

  it('一番下から 730px 上へ動かすと、窓の上の端は中身の 770px：行 8（700〜800）が上の端をまたぎ、上の端から −70', () => {
    const f = setup()
    f.userScrollTo(730)
    expect(f.frame.scrollTop).toBe(-730)
    expect(f.fromBottom()).toBe(730)
    expect(f.fromTop()).toBe(770)
    expect(f.topOf(f.rowEl(8)!)).toBe(-70)
    expect(f.topOf(f.rowEl(9)!)).toBe(30)
  })

  it('範囲：上の端で止まる（−1500）・下は 0 より先へ行かない（正の値は 0）', () => {
    const f = setup()
    f.userScrollTo(99999)
    expect(f.frame.scrollTop).toBe(-1500)
    expect(f.fromTop()).toBe(0)
    f.frame.scrollTop = 40
    expect(f.frame.scrollTop).toBe(0)
  })

  it('下に行が足されると scrollTop は同じまま、見ていた行は画面で上へ動く（起点が一番下）', () => {
    const f = setup()
    f.userScrollTo(730)
    const before = f.topOf(f.rowEl(8)!)
    f.addRow(21, 200)
    expect(f.frame.scrollTop).toBe(-730)
    expect(f.topOf(f.rowEl(8)!)).toBe(before - 200)
  })

  it('上に行が足されても（古い分）、見ていた行は動かない', () => {
    const f = setup()
    f.userScrollTo(730)
    const before = f.topOf(f.rowEl(8)!)
    f.addRow(0, 300, 'top')
    expect(f.topOf(f.rowEl(8)!)).toBe(before)
  })

  it('見ている所より上の行が伸びると、見ていた行は動かない／下の行が伸びると上へ動く', () => {
    const f = setup()
    f.userScrollTo(730)
    const before = f.topOf(f.rowEl(8)!)
    f.setHeight(f.rowEl(3)!, 250)
    expect(f.topOf(f.rowEl(8)!)).toBe(before)
    f.setHeight(f.rowEl(15)!, 160)
    expect(f.topOf(f.rowEl(8)!)).toBe(before - 60)
  })

  it('中身が縮んで範囲の外へ出ると、読んだ時に範囲の中へ寄る（クランプ）：scroll の出来事は flushScroll で 1 回', () => {
    const f = setup()
    f.userScrollTo(1500)
    let events = 0
    f.frame.addEventListener('scroll', () => (events += 1))
    f.flushScroll()
    expect(events).toBe(1)
    f.setHeight(f.rowEl(10)!, 0)
    expect(f.frame.scrollTop).toBe(-1400)
    expect(f.flushScroll()).toBe(true)
    expect(events).toBe(2)
    // 同じ位置のままなら、出来事は出ない。
    expect(f.flushScroll()).toBe(false)
    expect(events).toBe(2)
  })

  it('中身が枠より短い：scrollHeight は窓の高さ・scrollTop は 0 しか取れず、行は窓の上から並ぶ', () => {
    const f = setup({ rows: uniformRows(2, 100) })
    expect(f.frame.scrollHeight).toBe(500)
    f.frame.scrollTop = -50
    expect(f.frame.scrollTop).toBe(0)
    expect(f.topOf(f.rowEl(1)!)).toBe(0)
  })

  it('一度縮んで範囲の外へ出た scrollTop は、中身が戻っても元へ戻らない（ブラウザーは寄せたまま）', () => {
    const f = setup()
    f.userScrollTo(1500)
    f.setHeight(f.rowEl(10)!, 0)
    expect(f.frame.scrollTop).toBe(-1400)
    f.setHeight(f.rowEl(10)!, 100)
    expect(f.frame.scrollTop).toBe(-1400)
  })
})

describe('書き込みと記録', () => {
  it('scrollTop に書くと範囲の中へ寄せて置き、頼まれた値を writes に記録する', () => {
    const f = setup()
    f.frame.scrollTop = -300
    f.frame.scrollTop = -99999
    expect(f.writes).toEqual([-300, -99999])
    expect(f.frame.scrollTop).toBe(-1500)
    f.clearRecords()
    expect(f.writes).toEqual([])
  })

  it('人が置いた位置（userScrollTo）は writes に入らない', () => {
    const f = setup()
    f.userScrollTo(300)
    expect(f.writes).toEqual([])
  })

  it('整数の丸め（Firefox）：intScroll のとき、書いた 0.4 は 0 になる', () => {
    const f = setup({ intScroll: true })
    f.userScrollTo(100)
    f.frame.scrollTop = -100.4
    expect(f.frame.scrollTop).toBe(-100)
  })

  it('scroll の出来事：書いて位置が変われば 1 回・同じ位置へ書けば出ない・2 回書いて元に戻れば出ない（まとめられる）', () => {
    const f = setup()
    let events = 0
    f.frame.addEventListener('scroll', () => (events += 1))
    f.frame.scrollTop = -50
    f.frame.scrollTop = 0
    expect(f.flushScroll()).toBe(false)
    f.frame.scrollTop = -50
    expect(f.flushScroll()).toBe(true)
    f.frame.scrollTop = -50
    expect(f.flushScroll()).toBe(false)
    expect(events).toBe(1)
  })
})

describe('scrollIntoView', () => {
  it('center：行の真ん中が窓の真ん中に来る', () => {
    const f = setup()
    f.rowEl(5)!.scrollIntoView({ block: 'center' })
    const row = f.rowEl(5)!
    expect(f.topOf(row) + 50).toBeCloseTo(250, 5)
    expect(f.intoView).toHaveLength(1)
  })

  it('nearest：すでに見えていれば動かない・上に外れていれば上の端にそろう・下に外れていれば下の端にそろう', () => {
    const f = setup()
    // 一番下が見えている：行 18 は見えている（動かない）
    f.rowEl(18)!.scrollIntoView({ block: 'nearest' })
    expect(f.frame.scrollTop).toBe(0)
    // 行 2 は上に外れている：上の端にそろう
    f.rowEl(2)!.scrollIntoView({ block: 'nearest' })
    expect(f.topOf(f.rowEl(2)!)).toBeCloseTo(0, 5)
    // 行 20 は下に外れている：下の端にそろう
    f.rowEl(20)!.scrollIntoView({ block: 'nearest' })
    expect(f.rowEl(20)!.getBoundingClientRect().bottom).toBeCloseTo(600, 5)
  })
})

describe('隠れる・出る・隠れた要素', () => {
  it('枠が隠れると clientHeight 0・scrollTop 0・getClientRects 空・書いても効かない（記録は残る）／出ても scrollTop は 0 のまま', () => {
    const f = setup()
    f.userScrollTo(400)
    f.hide()
    expect(f.frame.clientHeight).toBe(0)
    expect(f.frame.scrollTop).toBe(0)
    expect(f.rowEl(3)!.getClientRects()).toHaveLength(0)
    f.frame.scrollTop = -200
    expect(f.frame.scrollTop).toBe(0)
    expect(f.writes).toEqual([-200])
    f.show()
    expect(f.frame.clientHeight).toBe(500)
    expect(f.frame.scrollTop).toBe(0)
    expect(f.rowEl(3)!.getClientRects()).toHaveLength(1)
  })

  it('display:none の要素は高さ 0・getClientRects 空・中身の高さに入らない／absolute の要素は流れに入らない', () => {
    const f = setup()
    f.hideEl(f.rowEl(3)!, true)
    expect(f.frame.scrollHeight).toBe(1900)
    expect(f.rowEl(3)!.getClientRects()).toHaveLength(0)
    f.hideEl(f.rowEl(3)!, false)
    const floating = document.createElement('div')
    floating.dataset.h = '80'
    floating.style.position = 'absolute'
    f.rowEl(4)!.after(floating)
    expect(f.frame.scrollHeight).toBe(2000)
    expect(f.rowEl(5)!.getBoundingClientRect().top).toBe(100 + 400 - 1500)
  })

  it('部品（行の中の p）の位置は、行の上の端から積む', () => {
    const f = setup({ rows: [{ id: 1, spec: { parts: [60, 90, 150] } }, ...uniformRows(6, 100).slice(1)] })
    const parts = Array.from(f.rowEl(1)!.children) as HTMLElement[]
    expect(f.frame.scrollHeight).toBe(300 + 500)
    expect(f.topOf(parts[1]) - f.topOf(parts[0])).toBe(60)
    expect(f.topOf(parts[2]) - f.topOf(parts[0])).toBe(150)
    expect(parts[2].getBoundingClientRect().height).toBe(150)
  })

  it('data-flow="row"：子を横に並べる（同じ上の端・高さは一番高い子）', () => {
    const f = setup({ rows: [] })
    const row = f.addRow(1, 0)
    row.dataset.flow = 'row'
    delete row.dataset.h
    const avatar = document.createElement('i')
    avatar.dataset.h = '36'
    const text = document.createElement('p')
    text.dataset.h = '120'
    row.append(avatar, text)
    expect(f.frame.scrollHeight).toBe(500)
    expect(row.getBoundingClientRect().height).toBe(120)
    expect(f.topOf(text)).toBe(f.topOf(avatar))
  })

  it('登録していない要素は、jsdom の今までの答え（0）のまま', () => {
    setup()
    const other = document.createElement('div')
    document.body.appendChild(other)
    expect(other.clientHeight).toBe(0)
    expect(other.getBoundingClientRect().height).toBe(0)
    expect(other.getClientRects()).toHaveLength(0)
    other.remove()
  })
})

// L-102：高さを覚える形にしたので、覚えたあとに DOM が変わったら、次に読んだ時（同じ同期の中でも）新しい高さになるか。
// どれも「1 回読んで覚えさせる → 変える → すぐ読む」。変わる種類ごとに 1 本。
describe('高さの覚え（L-102）：変わったら、すぐ次の読みで新しい高さ', () => {
  it('行を足す・消す・入れかえる', () => {
    const f = setup({ rows: uniformRows(5, 100) })
    expect(f.frame.scrollHeight).toBe(500)
    f.addRow(6, 100)
    expect(f.frame.scrollHeight).toBe(600)
    f.removeEl(f.rowEl(1)!)
    expect(f.frame.scrollHeight).toBe(500)
    const other = document.createElement('div')
    other.dataset.h = '300'
    expect(f.topOf(f.rowEl(3)!)).toBe(f.topOf(f.rowEl(2)!) + 100)
    f.rowEl(2)!.replaceWith(other)
    expect(f.frame.scrollHeight).toBe(700)
    expect(f.topOf(f.rowEl(3)!) - f.topOf(other)).toBe(300)
  })

  it('display:none・hidden・position:absolute の付け外し', () => {
    const f = setup({ rows: uniformRows(10, 100) })
    const row = f.rowEl(4)!
    expect(f.frame.scrollHeight).toBe(1000)
    row.style.display = 'none'
    expect(f.frame.scrollHeight).toBe(900)
    row.style.display = ''
    expect(f.frame.scrollHeight).toBe(1000)
    row.hidden = true
    expect(f.frame.scrollHeight).toBe(900)
    row.hidden = false
    expect(f.frame.scrollHeight).toBe(1000)
    row.style.position = 'absolute'
    expect(f.frame.scrollHeight).toBe(900)
    row.style.position = ''
    expect(f.frame.scrollHeight).toBe(1000)
  })

  it('深い葉の data-h・data-pad・data-flow の変化（行の高さも、下の行の位置も変わる）', () => {
    const f = setup({ rows: [{ id: 1, spec: { parts: [60, 90] } }, ...uniformRows(6, 100).slice(1)] })
    const row = f.rowEl(1)!
    const parts = Array.from(row.children) as HTMLElement[]
    expect(row.getBoundingClientRect().height).toBe(150)
    expect(f.topOf(f.rowEl(2)!) - f.topOf(row)).toBe(150)
    parts[1].dataset.h = '190'
    expect(row.getBoundingClientRect().height).toBe(250)
    // 一番下が原点なので、行 1 が伸びると行 1 の上の端が上へ動く（行 2 は動かない）。
    expect(f.topOf(f.rowEl(2)!) - f.topOf(row)).toBe(250)
    row.dataset.pad = '10'
    expect(row.getBoundingClientRect().height).toBe(260)
    row.dataset.flow = 'row'
    expect(row.getBoundingClientRect().height).toBe(10 + 190)
    parts[0].setAttribute('data-h', '400')
    expect(row.getBoundingClientRect().height).toBe(10 + 400)
  })

  it('外で作って変えた要素を入れる・外へ出して変えて戻す', () => {
    // 枠を低くして、中身の高さがそのまま scrollHeight に出るようにする。
    const f = setup({ clientHeight: 100, rows: uniformRows(5, 100) })
    expect(f.frame.scrollHeight).toBe(500)
    const row = f.rowEl(3)!
    row.remove()
    expect(f.frame.scrollHeight).toBe(400)
    // 外にある間の変化は見張りに入らない。戻したときの「入った」で全部忘れるので、新しい高さになる。
    row.dataset.h = '250'
    f.body.insertBefore(row, f.rowEl(4)!)
    expect(f.frame.scrollHeight).toBe(650)
    expect(row.getBoundingClientRect().height).toBe(250)
  })

  it('setHeight（道具の書き方）と、枠から枠へ移す', () => {
    const f = setup({ rows: uniformRows(5, 100) })
    const g = createFakeFrame({ clientHeight: 100, rows: uniformRows(3, 100) })
    expect(f.frame.scrollHeight).toBe(500)
    expect(g.frame.scrollHeight).toBe(300)
    f.setHeight(f.rowEl(1)!, 180)
    expect(f.frame.scrollHeight).toBe(580)
    g.body.appendChild(f.rowEl(1)!)
    expect(f.frame.scrollHeight).toBe(500)
    expect(g.frame.scrollHeight).toBe(480)
    g.frame.remove()
    g.destroy()
  })

  it('変えたあと、読む前に変化の知らせが届けられても（マイクロタスクのあと）新しい高さ', async () => {
    // 知らせが届けられると、その分は takeRecords() から消える。届けられた時にも忘れないと、古い高さが残る
    // （表のテスト全部を FAKE_LAYOUT_CHECK=1 で流して、覚えた 600・本当は 22600 で見つかった形）。
    const f = setup({ clientHeight: 100, rows: uniformRows(5, 100) })
    expect(f.frame.scrollHeight).toBe(500)
    f.addRow(6, 100)
    f.rowEl(1)!.dataset.h = '300'
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.frame.scrollHeight).toBe(800)
  })

  it('属性を消す（removeAttribute・delete dataset）と、既定の高さに戻る', () => {
    const f = setup({ clientHeight: 100, defaultLeaf: 30, rows: uniformRows(3, 100) })
    expect(f.frame.scrollHeight).toBe(300)
    f.rowEl(1)!.removeAttribute('data-h')
    expect(f.frame.scrollHeight).toBe(230)
    delete f.rowEl(2)!.dataset.h
    expect(f.frame.scrollHeight).toBe(160)
  })

  it('destroy のあとも、道具の読み出しは今の高さを返す（見張りを止めたら覚えを使わない）', () => {
    const f = setup({ clientHeight: 100, rows: uniformRows(5, 100) })
    expect(f.scrollHeight()).toBe(500)
    f.destroy()
    // 止めたあとにも 1 回読む（止めたあとに覚え直していたら、次の変化を知れずに古い値が残る）。
    expect(f.scrollHeight()).toBe(500)
    f.rowEl(1)!.dataset.h = '400'
    expect(f.scrollHeight()).toBe(800)
    f.rowEl(2)!.dataset.h = '200'
    expect(f.scrollHeight()).toBe(900)
  })
})

// 高さの数え方が読む属性を増やしたのに、見張る一覧（HEIGHT_ATTRS）に足し忘れると、覚えた高さが古いまま使われる。
// 4 つの関数（isNone・isOutOfFlow・isSideBySide・heightRaw）の中身を読み、読んでいる属性が全部一覧にあるかを機械で確かめる（PR #59 の Claude のレビュー）。
const fakeFrameSource = Object.values(
  import.meta.glob<string>('./fakeFrame.ts', { query: '?raw', import: 'default', eager: true }),
)[0] as string

// 関数の中身（「function 名前(」から、行の頭の「}」まで）。
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) {
    return ''
  }
  const end = src.indexOf('\n}\n', start)
  return end < 0 ? '' : src.slice(start, end)
}

// 中身の書き方から、読んでいる属性の名前を拾う。拾い方の分からない読み方（セレクタ・計算した見た目・属性を名前で読む）は、そのまま印にして返す。
function attrsRead(body: string): string[] {
  const out = new Set<string>()
  for (const m of body.matchAll(/\.dataset\??\.([A-Za-z]+)/g)) {
    out.add(`data-${(m[1] as string).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`)
  }
  if (/\.style\??\./.test(body)) {
    out.add('style')
  }
  if (/\.hidden\b/.test(body)) {
    out.add('hidden')
  }
  for (const m of body.matchAll(/getAttribute\(\s*['"]([^'"]+)['"]/g)) {
    out.add(m[1] as string)
  }
  if (/classList|className/.test(body)) {
    out.add('class')
  }
  if (/\.matches\(|getComputedStyle|getAttribute\(\s*[^'"\s]/.test(body)) {
    out.add('（拾えない読み方：セレクタ・計算した見た目・名前を変数で渡す属性）')
  }
  return [...out].sort()
}

describe('高さの覚え（L-102）：見張る属性の一覧', () => {
  it('高さの数え方（isNone・isOutOfFlow・isSideBySide・heightRaw）が読む属性は、全部見張っている（HEIGHT_ATTRS にある）', () => {
    const read = new Set<string>()
    for (const name of ['isNone', 'isOutOfFlow', 'isSideBySide', 'heightRaw']) {
      const body = functionBody(fakeFrameSource, name)
      expect(body, `${name} の中身が見つからない（名前を変えたら、この検査も直す）`).not.toBe('')
      attrsRead(body).forEach((a) => read.add(a))
    }
    // 拾えているか（今の作りで読んでいる 6 つ）。
    expect([...read].sort()).toEqual(expect.arrayContaining(['class', 'data-flow', 'data-h', 'data-pad', 'hidden', 'style']))
    const missing = [...read].filter((a) => !HEIGHT_ATTRS.includes(a))
    expect(missing, '高さの数え方が読んでいるのに、見張っていない属性（HEIGHT_ATTRS に足す）').toEqual([])
  })

  it('拾い方の確かめ：dataset の名前・style・hidden・getAttribute・class を拾う', () => {
    expect(attrsRead('x.dataset?.minH; y.dataset.h')).toEqual(['data-h', 'data-min-h'])
    expect(attrsRead("el.style.height; el.hidden; el.getAttribute('aria-hidden')")).toEqual(['aria-hidden', 'hidden', 'style'])
    expect(attrsRead("el.classList.contains('tall')")).toEqual(['class'])
    expect(attrsRead('getComputedStyle(el).height')).toHaveLength(1)
  })
})

// 確かめの形（setLayoutCheckForTest）そのものが、覚えのまちがいを本当に見つけるか。
// これがないと、確かめが黙って切れていても、hideMatrix.layoutCheck.pane.test.tsx は通ってしまう。
describe('高さの覚えの確かめの形（L-102）', () => {
  afterEach(() => {
    setLayoutCheckForTest(null)
  })

  it('覚えた高さがちがうと、確かめの形では投げて、くいちがいを 1 つ数える', () => {
    const f = setup({ clientHeight: 100, rows: uniformRows(3, 100) })
    expect(f.frame.scrollHeight).toBe(300)
    const before = layoutMismatchCount()
    poisonHeightForTest(f.rowEl(2)!, 999)
    setLayoutCheckForTest(true)
    expect(() => f.rowEl(2)!.getBoundingClientRect()).toThrow(/覚えた高さ 999 と数え直した高さ 100/)
    expect(layoutMismatchCount()).toBe(before + 1)
    // 元に戻すと、くいちがいの数も 0 に戻る（同じプロセスで流れるあとのテストに持ちこさない）。
    setLayoutCheckForTest(null)
    expect(layoutMismatchCount()).toBe(0)
  })

  it('確かめの形でなければ、覚えた高さをそのまま使う（確かめの形が切れていると、まちがいが見えない）', () => {
    const f = setup({ clientHeight: 100, rows: uniformRows(3, 100) })
    expect(f.frame.scrollHeight).toBe(300)
    poisonHeightForTest(f.rowEl(2)!, 999)
    // FAKE_LAYOUT_CHECK=1 で流していても、ここは確かめない形にして見る。
    setLayoutCheckForTest(false)
    expect(f.rowEl(2)!.getBoundingClientRect().height).toBe(999)
  })
})

describe('偽の時計', () => {
  it('advance：期限が来たものを期限の時刻で順に鳴らす（鳴った時の now は期限）', () => {
    const c = createFakeClock(1000)
    const log: number[] = []
    c.setTimer(() => log.push(c.now()), 100)
    c.setTimer(() => log.push(c.now()), 50)
    c.advance(120)
    expect(log).toEqual([1050, 1100])
    expect(c.now()).toBe(1120)
  })

  it('clearTimer で消える・fireEarly は時間を進めず今鳴らす・advanceLate は先に進めてからまとめて鳴らす', () => {
    const c = createFakeClock(0)
    const log: number[] = []
    const a = c.setTimer(() => log.push(c.now()), 10)
    c.clearTimer(a)
    c.advance(100)
    expect(log).toEqual([])
    c.setTimer(() => log.push(c.now()), 40)
    expect(c.fireEarly()).toBe(true)
    expect(log).toEqual([100])
    c.setTimer(() => log.push(c.now()), 40)
    c.advanceLate(500)
    expect(log).toEqual([100, 600])
    expect(c.count()).toBe(0)
  })
})
