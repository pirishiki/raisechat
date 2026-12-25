import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createFakeClock, createFakeFrame, installFakeLayout } from '../test/fakeFrame.ts'
import * as frameLib from '../lib/scrollFrame.ts'
import { createKeepView } from './keepView.ts'

// 読んでいる行の中の部品が、別の部品に替わっても、読んでいる文が動かないこと（L-116）。
//   ① 薄いメッセージ（送信中）が、本物の行に替わる  ② 編集の欄が、本文に替わる  ③ 名前の札が閉じる
// 表は docs/matrix-row-swap.md。テストの名前の終わりの「表/A1/P1」が、表の 1 マス。

const FRAME = 400
const META = 24
const DATE = 39
const LONG = 900
const CARD = 180
// 種の数。手元で多く流す時は KS_SEEDS=300。
const SEEDS = Number(process.env.KS_SEEDS ?? 24)

type Row = {
  key: string // 要素を見分ける名前（React の key）
  id?: number // 本物の行の番号
  sent?: string // 合言葉（自分の行と薄い行だけ）
  user?: number
  deleted?: boolean
  head?: boolean // 名前の行。決めなければ、上の行と同じ人かで決まる
  date?: boolean
  card?: boolean | number // 数なら、札の高さ
  edit?: number // 編集の欄の高さ
  body: number
  rev?: number // 本文の版（変わると、本文の部品が作り直される）
  files?: number // 文の下の添付
  tail?: number // 「送っています…」「送れませんでした」
}

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
})

function world(first: Row[], parent = false) {
  const uninstall = installFakeLayout()
  const fake = createFakeFrame({ clientHeight: FRAME })
  const clock = createFakeClock()
  if (parent) {
    // スレッドの列：親と「返信 N 件」の線が、返信の上にある。
    const p = document.createElement('div')
    p.className = 'msg-thread-parent'
    p.dataset.h = '300'
    const count = document.createElement('div')
    count.className = 'msg-thread-count'
    count.dataset.h = '40'
    fake.body.append(p, count)
  }
  const ol = document.createElement('ol')
  ol.className = 'msg-list'
  fake.body.append(ol)
  const els = new Map<string, HTMLElement>()
  const w = {
    rows: first,
    fake,
    clock,
    kv: null as unknown as ReturnType<typeof createKeepView>,
    middle: false, // 途中を出しているか
    // 描き直し。React と同じく、同じ名前（key）の行と、同じ役の部品は、同じ要素のまま使う。
    render(settle = true) {
      for (const [key, li] of els) {
        if (!w.rows.some((r) => r.key === key)) {
          li.remove()
          els.delete(key)
        }
      }
      let prev: Row | undefined
      w.rows.forEach((r, i) => {
        const head = r.deleted !== true && (r.head ?? (prev === undefined || (prev.user ?? 1) !== (r.user ?? 1)))
        if (r.deleted !== true) {
          prev = r
        }
        let li = els.get(r.key)
        if (li === undefined) {
          li = document.createElement('li')
          li.innerHTML = '<div class="msg-row" data-flow="row"><div class="msg-content"></div></div>'
          els.set(r.key, li)
        }
        if (r.id !== undefined) {
          li.dataset.msgId = String(r.id)
        }
        if (r.sent !== undefined) {
          li.dataset.clientKey = r.sent
        }
        if (ol.children[i] !== li) {
          ol.insertBefore(li, ol.children[i] ?? null)
        }
        const c = li.querySelector('.msg-content') as Element
        let at = 0
        const next = (box: Element, cls: string, h: number | undefined, inner = '') => {
          let x = box.querySelector<HTMLElement>(`:scope > .${cls}`)
          if (h === undefined || (x !== null && inner !== '' && x.dataset.rev !== inner)) {
            x?.remove()
            x = null
          }
          if (h === undefined) {
            return
          }
          if (x === null) {
            x = document.createElement('div')
            x.className = cls
            if (inner !== '' && h > 0) {
              x.append(document.createElement('p')) // 本文の中の段落
            }
            x.dataset.rev = inner
          }
          if (box.children[at] !== x) {
            box.insertBefore(x, box.children[at] ?? null)
          }
          ;((x.firstElementChild as HTMLElement | null) ?? x).dataset.h = String(h)
          at += 1
        }
        next(li, 'msg-date', r.date === true ? DATE : undefined)
        at = 0
        const gone = r.deleted === true
        next(c, 'msg-meta', head ? META : undefined)
        next(c, 'msg-deleted', gone ? META : undefined)
        next(c, 'card', head && r.card !== undefined && r.card !== false ? (r.card === true ? CARD : r.card) : undefined)
        // 編集の欄の上の余白：広い幅では、名前の行があれば 14px、なければ 38px（index.css の .msg-edit）。
        // 偽の枠は余白を知らないので、余白の分の高さの部品を置き、余白の値は style に書く。
        const editing = !gone && r.edit !== undefined
        next(c, 'gap', editing ? (head ? 14 : 38) : undefined)
        next(c, 'msg-edit', editing ? r.edit : undefined)
        const edit = c.querySelector<HTMLElement>('.msg-edit')
        if (edit !== null) {
          edit.style.marginTop = head ? '14px' : '38px'
        }
        next(c, 'msg-body', gone || editing ? undefined : r.body, `v${r.rev ?? 0}`)
        next(c, 'files', gone || editing ? undefined : r.files)
        next(c, 'tail', r.tail)
      })
      if (settle) {
        w.settle()
      }
    },
    settle() {
      w.kv?.settle()
      fake.flushScroll()
    },
    el: (key: string, cls: string) => els.get(key)?.querySelector<HTMLElement>(cls) ?? null,
    has: (key: string) => els.has(key),
    // 文の始まり（編集中なら、本文が始まるはずの所）の、枠の上の端からの距離。
    text(key: string): number {
      const body = w.el(key, '.msg-body, .msg-deleted')
      return body !== null ? fake.topOf(body) : fake.topOf(w.el(key, '.gap') as Element)
    },
    top: (key: string, cls: string) => fake.topOf(w.el(key, cls) as Element),
    wait(ms = 1000) {
      clock.advance(ms)
      fake.flushScroll()
    },
    scrollBy(dy: number) {
      fake.frame.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, bubbles: true }))
      fake.userScrollTo(fake.fromBottom() - dy)
      fake.flushScroll()
    },
    // key の行の cls の上の端から px 下を、枠の上の端に合わせて止まる。
    stop(key: string, cls: string, px: number) {
      w.scrollBy(w.top(key, cls) + px)
      w.wait()
      expect(w.top(key, cls)).toBeCloseTo(-px, 0) // 準備：ねらった所に止まれた
    },
    change(key: string, over: Partial<Row>) {
      w.rows = w.rows.map((r) => (r.key === key ? { ...r, ...over } : r))
    },
    remove(key: string) {
      w.rows = w.rows.filter((r) => r.key !== key)
    },
    older(user = 1) {
      const n = w.rows.filter((r) => r.key.startsWith('old')).length
      w.rows = [...Array.from({ length: 12 }, (_, i) => ({ key: `old${n + 12 - i}`, id: 900 - n - 12 + i, user, body: 40 })), ...w.rows]
    },
  }
  w.render()
  w.kv = createKeepView({
    frame: fake.frame,
    body: fake.body,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isMiddle: () => w.middle,
    hasRow: (id) => (w.rows.some((r) => r.id === id) ? 'ready-has' : 'ready-none'),
    rowEl: (id) => ol.querySelector<HTMLElement>(`[data-msg-id="${id}"]`),
    onVersion: () => {},
    onShown: () => {},
  })
  fake.frame.addEventListener('scroll', () => w.kv.onScroll())
  fake.frame.addEventListener('wheel', (e) => w.kv.onInput(e))
  cleanups.push(() => {
    w.kv.dispose()
    fake.destroy()
    fake.frame.remove()
    uninstall()
  })
  return w
}
type World = ReturnType<typeof world>

// 1〜n の行。user を変えると、次の行に名前の行が付く。
const plain = (n: number, from = 1, user = 1): Row[] => Array.from({ length: n }, (_, i) => ({ key: `m${from + i}`, id: 1000 + from + i, user, body: 40 }))
const hide = (w: World, act: () => void) => {
  w.fake.hide()
  w.kv.settle()
  act()
  w.fake.show()
  w.settle()
}

// 見る所：どの行の、どこが動かないか。
type Look = [key: string, cls: string]
// 動かないとは言えないマス：端に着いて止まる。
const lookAt = (w: World, [key, cls]: Look) => (cls === '文' ? w.text(key) : w.top(key, cls))
function expectStill(w: World, before: number, look: Look) {
  expect(lookAt(w, look)).toBeCloseTo(before, 0)
  w.settle() // もう一度整えても、動かない
  w.wait()
  expect(lookAt(w, look)).toBeCloseTo(before, 0)
}
function run(w: World, look: Look, act: () => void, after: Look, moved = 0) {
  expect(w.kv.following()).toBe(false)
  const before = lookAt(w, look)
  act()
  w.wait()
  expect(w.kv.following()).toBe(false) // 人が動かしていないのに「ついていく」にならない（V4）
  expectStill(w, before + moved, after)
}
// 中身が減って、下の端（上の端）に着いて止まる。「ついていく」にはならない。
function runPinned(w: World, side: '上' | '下', act: () => void) {
  act()
  w.wait()
  expect(side === '上' ? w.fake.fromTop() : w.fake.fromBottom()).toBeCloseTo(0, 0)
  expect(w.kv.following()).toBe(false)
}

// スレッドの列：親の行に、枠より高い文がある。
function parentWorld(h: number) {
  const w = world(plain(12), true)
  const parent = w.fake.body.querySelector('.msg-thread-parent') as HTMLElement
  delete parent.dataset.h
  parent.innerHTML = `<div class="msg-row"><div class="msg-meta" data-h="24"></div><div class="msg-body"><p data-h="${h}"></p></div></div>`
  w.settle()
  return { ...w, parentBody: () => w.fake.body.querySelector('.msg-thread-parent .msg-body') as HTMLElement }
}

// ---- ① 薄い行 → 本物の行 ----

const K = 'c-1'
const PEND: Row = { key: 'outbox', sent: K, head: true, body: LONG, tail: 20 }
const P: Record<string, { make: () => World; look: Look; after?: Look }> = {
  P1: { make: () => { const w = world([...plain(12), PEND]); w.stop('outbox', '.msg-body', 300); return w }, look: ['outbox', '文'] },
  P2: { make: () => { const w = world([...plain(12), PEND]); w.stop('outbox', '.msg-meta', 5); return w }, look: ['outbox', '文'] },
  P3: { make: () => { const w = world([...plain(12), { ...PEND, body: 60, files: 1200 }]); w.stop('outbox', '.files', 300); return w }, look: ['outbox', '.files'], after: ['real', '.files'] },
  P4: { make: () => { const w = world([...plain(12), PEND]); w.stop('m12', '.msg-body', 5); return w }, look: ['m12', '文'], after: ['m12', '文'] },
  P5: { make: () => { const w = world([...plain(12), { ...PEND, tail: 60 }]); w.stop('outbox', '.msg-body', 300); return w }, look: ['outbox', '文'] },
  // 本文がなく、添付だけ。
  P7: { make: () => { const w = world([...plain(12), { ...PEND, body: 0, files: 1200 }]); w.stop('outbox', '.files', 300); return w }, look: ['outbox', '.files'], after: ['real', '.files'] },
  P6: { make: () => { const w = world([PEND], true); w.stop('outbox', '.msg-body', 300); return w }, look: ['outbox', '文'] },
}
// 薄い行が消えて、同じ合言葉の本物の行が、一番下に出る。
function deliver(w: World, over: Partial<Row> = {}) {
  const { body, files } = w.rows.find((r) => r.key === 'outbox') as Row
  // 上に自分の行がなければ（スレッドの最初の返信など）、名前の行はなくならない。
  if (over.head === false && !w.rows.some((r) => r.key !== 'outbox')) {
    over = { ...over, head: true }
  }
  w.remove('outbox')
  w.rows = [...w.rows, { key: 'real', id: 2000, sent: K, body, files, ...over }]
}
const A: Record<string, (w: World) => void> = {
  A1: (w) => { deliver(w, { head: true }); w.render() },
  A2: (w) => { deliver(w, { head: false }); w.render() },
  A3: (w) => { deliver(w, { head: true, date: true }); w.render() },
  A4: (w) => { w.remove('outbox'); w.rows = [...w.rows, { key: 'x1', id: 1900, user: 2, body: 70 }, PEND_REAL(w)]; w.render() },
  A5: (w) => { deliver(w, { head: false }); w.rows = [...w.rows, ...plain(3, 50, 2)]; w.render() },
  A6: (w) => { w.older(); deliver(w, { head: false }); w.render() },
  A7: (w) => { w.scrollBy(-1); deliver(w, { head: false }); w.render() },
  A8: (w) => hide(w, () => { deliver(w, { head: false }); w.render() }),
  A9: (w) => { deliver(w, { head: false }); w.rows[w.rows.length - 1].body += 40; w.render() },
  A10: (w) => { w.remove('outbox'); w.render() },
  A11: (w) => { w.change('outbox', { tail: 90 }); w.render() },
  A12: (w) => { deliver(w, { head: false }); w.render(); w.wait(); w.change('real', { rev: 1, body: (w.rows.at(-1) as Row).body + 80 }); w.render() },
}
// A4 で使う、本物の行（高さは、その状態の薄い行と同じ）。
let pendNow: Row = PEND
const PEND_REAL = (_w: World): Row => ({ key: 'real', id: 2000, sent: K, body: pendNow.body, files: pendNow.files })

// A2/P6：上に行がないので名前の行はなくならない。A11/P5：もう「送れませんでした」が出ている。A9/P7：本文がない。
const NOT_A = new Set(['A2/P6', 'A11/P5', 'A9/P7'])

describe('薄いメッセージが本物の行に替わる（L-116 の①）', () => {
  for (const [a, act] of Object.entries(A)) {
    for (const [p, { make, look, after }] of Object.entries(P)) {
      if (NOT_A.has(`${a}/${p}`)) {
        continue
      }
      it(`表/${a}/${p}`, () => {
        const w = make()
        pendNow = w.rows.find((r) => r.key === 'outbox') as Row
        if (a === 'A10') {
          runPinned(w, '下', () => act(w))
          return
        }
        const kept: Look = a === 'A11' ? look : (after ?? ['real', '文'])
        // P3 の A12：読んでいる添付より上の文が伸びる。添付は同じ部品のまま残るので、動かない。
        run(w, look, () => act(w), kept, a === 'A7' ? 1 : 0)
      })
    }
  }
})

// ---- ② 編集の欄 → 本文 ----

const EDIT = 160
const Q: Record<string, { make: () => World; row: string }> = {
  // 一番上の行（名前の行あり）を編集していて、その行を保っている。
  Q1: { row: 'm1', make: () => { const w = world([...plain(20)]); w.change('m1', { edit: EDIT }); w.render(); w.kv.keepRow(1001, 'nearest', 'press'); w.fake.flushScroll(); w.wait(); return w } },
  // 続きの行（名前の行なし）を編集していて、その行を保っている。
  Q2: { row: 'm8', make: () => { const w = world([...plain(6), ...plain(20, 7, 2)]); w.change('m8', { edit: EDIT }); w.render(); w.kv.keepRow(1008, 'nearest', 'press'); w.fake.flushScroll(); w.wait(); return w } },
  // 動かして、編集の欄の途中が上の端（下に行がある）。
  Q3: { row: 'm7', make: () => { const w = world([...plain(6), ...plain(20, 7, 2)]); w.change('m7', { edit: EDIT, body: 200 }); w.render(); w.stop('m7', '.msg-edit', 30); return w } },
  // 1 つしかない行の、枠より高い編集の欄の途中（上にも下にも行がない）。
  Q4: { row: 'm1', make: () => { const w = world([{ ...plain(1)[0], edit: 700, body: LONG }]); w.stop('m1', '.msg-edit', 100); return w } },
  // すぐ上の行の文の途中（編集の欄は下に見えている）。
  Q5: { row: 'm7', make: () => { const w = world([...plain(6), ...plain(20, 7, 2)]); w.change('m7', { edit: EDIT }); w.render(); w.stop('m6', '.msg-body', 5); return w } },
  // 上に行がある一番下の行の、枠より高い編集の欄の途中。
  Q7: { row: 'z', make: () => { const w = world([...plain(20), { key: 'z', id: 1600, user: 2, body: LONG, edit: 700 }]); w.stop('z', '.msg-edit', 100); return w } },
  // 編集の行の名前の行の途中。
  Q6: { row: 'm7', make: () => { const w = world([...plain(6), ...plain(20, 7, 2)]); w.change('m7', { edit: EDIT, body: 200 }); w.render(); w.stop('m7', '.msg-meta', 5); return w } },
}
const B: Record<string, (w: World, row: string) => void> = {
  B1: (w, row) => { w.change(row, { edit: undefined }); w.render() },
  B2: (w, row) => { w.change(row, { edit: undefined }); w.older(1); w.render() },
  // すぐ上の行（ほかの人の分は全部）が消えて、名前の行の出方が変わる。
  B3: (w, row) => { w.change(row, { edit: undefined }); w.rows = w.rows.filter((_, i) => i !== w.rows.findIndex((x) => x.key === row) - 1); w.render() },
  B4: (w, row) => { w.change(row, { edit: undefined, body: 20 }); w.render() },
  B5: (w, row) => { w.remove(row); w.render() },
  B6: (w, row) => { w.scrollBy(1); w.change(row, { edit: undefined }); w.older(1); w.render() },
  B7: (w, row) => hide(w, () => { w.change(row, { edit: undefined }); w.older(1); w.render() }),
  B8: (w, row) => { w.change(row, { edit: (w.rows.find((r) => r.key === row) as Row).edit as number + 60 }); w.render() },
  B9: (w, row) => { w.change(row, { edit: undefined, deleted: true }); w.render() },
  // 編集したまま、古い分だけが足される。
  B10: (w) => { w.older(1); w.render() },
  // 欄の中の知らせの枠・添付の見本などが消えて、欄が低くなる。
  B11: (w, row) => { w.change(row, { edit: (w.rows.find((r) => r.key === row) as Row).edit as number - 60 }); w.render() },
}
const NOT_B = new Set(['B3/Q1', 'B3/Q4'])
// 端に着いて止まるマス。
const PINNED_B: Record<string, '上' | '下'> = { 'B4/Q4': '上', 'B5/Q1': '上', 'B5/Q4': '上', 'B9/Q4': '上', 'B4/Q7': '下', 'B5/Q7': '下', 'B9/Q7': '下' }
// 読んでいた行の文のほかを保つマス。
const LOOK_B: Record<string, Look> = {
  'B4/Q3': ['m8', '文'], // 読んでいた所より短くなった：すぐ下の行
  'B5/Q2': ['m9', '文'], 'B5/Q3': ['m8', '文'], 'B5/Q6': ['m8', '文'],
  'B9/Q3': ['m8', '文'],
  // その行が「削除されました」に変わった：名前の行がなくなり、行の上の端が動かない。
  'B9/Q1': ['m1', '.msg-content'], 'B9/Q2': ['m8', '.msg-content'], 'B9/Q6': ['m7', '.msg-content'],
}

describe('編集の欄が本文に替わる（L-116 の②）', () => {
  for (const [b, act] of Object.entries(B)) {
    for (const [q, { make, row }] of Object.entries(Q)) {
      const cell = `${b}/${q}`
      if (NOT_B.has(cell)) {
        continue
      }
      it(`表/${cell}`, () => {
        const w = make()
        if (PINNED_B[cell] !== undefined) {
          runPinned(w, PINNED_B[cell], () => act(w, row))
          return
        }
        const own: Look = q === 'Q5' && b !== 'B3' ? ['m6', '文'] : [row, '文']
        // 編集したままなら、欄が動かない（欄の上の余白は、名前の行のあるなしで変わる）。
        const look = LOOK_B[cell] ?? (['B8', 'B10', 'B11'].includes(b) && q !== 'Q5' ? [row, '.msg-edit'] : own)
        run(w, look, () => act(w, row), look, b === 'B6' ? -1 : 0)
      })
    }
  }
})

// ---- ③ 名前の札が閉じる ----

const top = (): Row[] => [...plain(12), { key: 'y', id: 1500, user: 2, body: 200 }]
const Z: Row = { key: 'z', id: 1600, user: 1, body: LONG, card: true }
const C: Record<string, { make: () => World; look: Look }> = {
  C1: { look: ['z', '文'], make: () => { const w = world([...top(), Z]); w.stop('z', '.card', 60); return w } },
  C2: { look: ['z', '文'], make: () => { const w = world([...top(), { ...Z, body: 200 }, ...plain(20, 100, 2)]); w.stop('z', '.card', 60); return w } },
  C3: { look: ['z', '文'], make: () => { const w = world([...top(), { ...Z, edit: 500 }]); w.stop('z', '.card', 60); return w } },
  C4: { look: ['z', '文'], make: () => { const w = world([...top(), { ...Z, edit: EDIT }, ...plain(20, 100, 2)]); w.stop('z', '.card', 60); return w } },
  C5: { look: ['z', '.files'], make: () => { const w = world([...top(), { ...Z, body: 0, files: LONG }]); w.stop('z', '.card', 60); return w } },
}
const D: Record<string, (w: World) => void> = {
  D1: (w) => { w.change('z', { card: false }); w.render() },
  // 上の行が消えて同じ人の続きになり、名前の行も札も消える。
  D2: (w) => { w.remove('y'); w.render() },
  // ほかの人（ほかのタブ）がその文を直す。編集中なら、欄に「ほかの画面で…」の枠が出て高くなる。
  D3: (w) => { const r = w.rows.find((x) => x.key === 'z') as Row; w.change('z', { card: false, ...(r.edit !== undefined ? { edit: r.edit + 60 } : r.body > 0 ? { rev: 1, body: r.body + 60 } : { files: (r.files as number) + 60 }) }); w.render() },
  D4: (w) => { w.scrollBy(-1); w.change('z', { card: false }); w.render() },
  D5: (w) => hide(w, () => { w.change('z', { card: false }); w.render() }),
  D6: (w) => { w.change('z', { card: false, edit: undefined }); w.render() },
  D7: (w) => { w.change('z', { card: false }); w.older(1); w.render() },
  D8: (w) => { w.remove('z'); w.render() },
  // 返信のあるその行が消され、「削除されました」に変わる。
  D10: (w) => { w.change('z', { card: false, edit: undefined, deleted: true }); w.render() },
  // 札の中身があとから増える（ステータス・DM を始められない理由）。
  D9: (w) => { w.change('z', { card: CARD + 60 }); w.render() },
}
const NOT_D = new Set(['D6/C1', 'D6/C2', 'D6/C5'])

describe('名前の札の途中を見ている時に、札が閉じる（L-116 の③）', () => {
  for (const [d, act] of Object.entries(D)) {
    for (const [c, { make, look }] of Object.entries(C)) {
      const cell = `${d}/${c}`
      if (NOT_D.has(cell)) {
        continue
      }
      it(`表/${cell}`, () => {
        const w = make()
        if ((d === 'D8' || d === 'D10') && ['C1', 'C3', 'C5'].includes(c)) {
          runPinned(w, '下', () => act(w))
          return
        }
        // 編集中のままなら、欄が動かない（欄の上の余白は、名前の行のあるなしで変わる）。
        const field = w.el('z', '.msg-edit') !== null && d !== 'D6'
        const see: Look = d === 'D9' ? ['z', '.card'] : d === 'D8' || d === 'D10' ? ['m100', '文'] : field ? ['z', '.msg-edit'] : look
        run(w, see, () => act(w), see, d === 'D4' ? 1 : 0)
      })
    }
  }
})

// ---- 境目 ----

describe('境目（L-116）', () => {
  it('読んでいる行の本文が編集の欄に替わるのと、古い分が、同時：境目/N1', () => {
    const w = world(plain(20))
    w.stop('m1', '.msg-body', 5)
    // 部品は本文の中の段落。欄に替わると段落はなくなる：文の始まり（欄の余白の上の端）を保つ。
    run(w, ['m1', '文'], () => { w.change('m1', { edit: EDIT }); w.older(1); w.render() }, ['m1', '文'])
  })
  it('薄い行がすぐ下に見えていて、読んでいる行が消えるのと、本物に替わるのが、同時：境目/N2', () => {
    const w = world([...plain(12), PEND])
    w.stop('m12', '.msg-body', 5)
    run(w, ['outbox', '文'], () => { w.remove('m12'); deliver(w, { head: false }); w.render() }, ['real', '文'])
  })
  it('送れて本物に替わったあと、続けて次の文を送る（合言葉が別の薄い行が出る。2 つの行は結びつかない）：境目/N3', () => {
    const w = P.P1.make()
    run(w, ['outbox', '文'], () => {
      // 2 回に分けて描く。同じ描き直しにはならない：次の文を送ると、画面（send）が必ず一番下へ移すので、
      // 上の文を読んだまま、次の薄い行が同時に出ることはない。
      A.A2(w)
      w.rows = [...w.rows, { key: 'outbox', sent: 'c-2', head: true, body: 60, tail: 20 }]
      w.render()
    }, ['real', '文'])
  })
  it('合言葉の付いていない本物の行（古いサーバーの返事）でも、止まらず、下の端に着かない：境目/N4', () => {
    const w = P.P1.make()
    const before = w.text('outbox')
    deliver(w, { head: true })
    delete (w.rows.at(-1) as Row).sent
    w.render()
    w.wait()
    expect(w.kv.following()).toBe(false)
    expect(w.fake.fromBottom()).toBeGreaterThan(2)
    expect(w.text('real')).toBeCloseTo(before, 0) // 名前の行が残るなら、上の行を保っても同じ
  })
  it('編集の欄の下（リアクションの並びなど）を見ていて、保存で欄が本文に替わる：境目/N5', () => {
    const w = world([...plain(6), { key: 'z', id: 1600, user: 2, body: 40, edit: EDIT, tail: 700 }])
    w.stop('z', '.tail', 50)
    run(w, ['z', '.tail'], () => { w.change('z', { edit: undefined }); w.render() }, ['z', '.tail'])
  })
  it('編集の欄の下を見ていて、保存で、欄も下の物も作り直される（下に行がない）：境目/N8', () => {
    const w = world([...plain(6), { key: 'z', id: 1600, user: 2, body: 40, edit: EDIT, tail: 700 }])
    w.stop('z', '.tail', 50)
    run(w, ['z', '.tail'], () => { w.change('z', { edit: undefined, tail: undefined, files: 800 }); w.render() }, ['z', '.files'])
  })
  it('一番下の行の、枠より高い編集の欄の途中で、その行が「削除されました」に変わる：境目/N9', () => {
    // 文がなくなるので、すぐ上の行を保とうとして、一番下に着く。上の古い行までは飛ばない。
    const w = world([...plain(20), { key: 'z', id: 1600, user: 2, body: 40, edit: 700 }])
    w.stop('z', '.msg-edit', 100)
    runPinned(w, '下', () => { w.change('z', { edit: undefined, deleted: true }); w.render() })
  })
  it('枠が隠れている間に文が縮み、出た時に戻す先がちょうど一番下になる：「ついていく」にならない：境目/N31', () => {
    // 文の始まりが −300。出た時（一番下）に、欄に替わった文の始まりが、ちょうど −300 になる高さにする。
    const w = world([...plain(20), { key: 'z', id: 1600, user: 2, body: LONG }])
    w.stop('z', '.msg-body', 300)
    run(w, ['z', '文'], () => hide(w, () => { w.change('z', { rev: 1, body: FRAME + 300 }); w.render() }), ['z', '文'])
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0) // 準備：ちょうど一番下
  })
  it('同じ形で、部品がそのまま残る（文の下の添付が消える）：境目/N32', () => {
    const w = world([...plain(20), { key: 'z', id: 1600, user: 2, body: FRAME + 300, files: 200 }])
    w.stop('z', '.msg-body', 300)
    run(w, ['z', '文'], () => { w.change('z', { files: undefined }); w.render() }, ['z', '文'])
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
  })
  // 途中を出している形：一番下に「新しい分を読む」のボタンの行がある。押して返事が来ると、行が足され、ボタンの行が消える。
  function middleWorld(rows: Row[]) {
    const w = world(rows)
    const newer = document.createElement('li')
    newer.className = 'msg-newer'
    newer.dataset.h = '44'
    const ol = w.fake.body.querySelector('ol') as HTMLElement
    const show = () => { w.middle = true; ol.append(newer); w.settle() }
    const finish = (add: Row[]) => { w.middle = false; newer.remove(); w.rows = [...w.rows, ...add]; w.render() }
    return { w, show, finish }
  }
  it('途中を出していて、人が一番下へ着き、新しい分を読むと行が足される：読んでいた文が動かず、「ついていく」にならない：境目/N33', () => {
    const { w, show, finish } = middleWorld(plain(30))
    w.scrollBy(-300)
    show()
    w.scrollBy(9999)
    w.wait()
    run(w, ['m22', '文'], () => finish(plain(5, 50, 2)), ['m22', '文'])
    // そのあと、下の行が全部消えて一番下になっても、人が着いたのではない。
    w.rows = w.rows.slice(0, 30)
    w.render()
    w.wait()
    expect(w.kv.following()).toBe(false)
  })
  it('途中を出していて、人が一番下へ着き、新しい分を読むと 0 件：一番下のまま「ついていく」になる：境目/N34', () => {
    const { w, show, finish } = middleWorld(plain(30))
    w.scrollBy(-300)
    show()
    w.scrollBy(9999)
    w.wait()
    expect(w.kv.following()).toBe(false)
    finish([])
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(true)
  })
  it('途中を出していて、中身が縮んで一番下になり、そのあと途中が終わる：「ついていく」にならない：境目/N35', () => {
    const { w, show, finish } = middleWorld([...plain(20), { key: 'z', id: 1600, user: 2, body: FRAME + 300, files: 200 }])
    show()
    w.stop('z', '.msg-body', 300)
    w.change('z', { files: undefined })
    w.render()
    w.wait()
    finish([])
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(false)
  })
  it('一番下の行の物を押して、見せるために一番下まで動いた：「ついていく」になる：境目/N36', () => {
    const w = world(plain(30))
    w.scrollBy(-60)
    w.wait()
    expect(w.kv.following()).toBe(false)
    w.kv.reveal(w.el('m30', '.msg-content') as HTMLElement)
    w.fake.flushScroll()
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(true)
  })
  it('同じ形で、ブラウザーのフォーカスが先に一番下まで動かしていた：「ついていく」になる：境目/N37', () => {
    const w = world(plain(30))
    w.scrollBy(-60)
    w.wait()
    w.fake.userScrollTo(0)
    w.kv.reveal(w.el('m30', '.msg-content') as HTMLElement)
    w.fake.flushScroll()
    w.wait()
    expect(w.kv.following()).toBe(true)
  })
  it('保つ行（移った先・編集の行）を保っている時に、押した物を見せて一番下まで動いた：人が動かすまで「ついていく」にならない：境目/N39', () => {
    const w = world(plain(30))
    w.scrollBy(-300)
    w.wait()
    w.kv.keepRow(1029, 'nearest', 'press')
    w.fake.flushScroll()
    w.wait()
    expect(w.fake.fromBottom()).toBeGreaterThan(2) // 準備：まだ一番下ではない
    w.kv.reveal(w.el('m30', '.msg-content') as HTMLElement)
    w.fake.flushScroll()
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(false)
  })
  it('途中を出していて、人が一番下へ着き、足される行が「新しい分を読む」の行より低い：一番下のまま「ついていく」になる：境目/N40', () => {
    const { w, show, finish } = middleWorld(plain(30))
    w.scrollBy(-300)
    show()
    w.scrollBy(9999)
    w.wait()
    finish([{ key: 'x', id: 1900, user: 1, body: 20 }])
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(true)
  })
  it('途中を出していて、押した物を見せて一番下まで動き、そのあと 0 件で途中が終わる：「ついていく」になる：境目/N41', () => {
    const { w, show, finish } = middleWorld(plain(30))
    w.scrollBy(-300)
    show()
    const last = w.fake.body.querySelector('.msg-newer') as HTMLElement
    w.kv.reveal(last)
    w.fake.flushScroll()
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(false)
    finish([])
    w.wait()
    expect(w.kv.following()).toBe(true)
  })
  it('寄せられて一番下にいる時に、見えている物を押した（動かない）：「ついていく」にならない：境目/N38', () => {
    const w = world([...plain(20), { key: 'z', id: 1600, user: 2, body: 200 }, { key: 'y', id: 1601, user: 3, body: 900 }])
    w.stop('y', '.msg-body', 300)
    w.remove('y')
    w.render()
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    w.kv.reveal(w.el('z', '.msg-content') as HTMLElement)
    w.fake.flushScroll()
    w.wait()
    expect(w.kv.following()).toBe(false)
  })
  it('長い文の、欄の下のほう（ボタンなど）を見ていて保存：文の始まりを保つ：境目/N16', () => {
    const w = world([...plain(6), { key: 'z', id: 1600, user: 2, body: 2000, edit: 300 }, ...plain(20, 100, 1)])
    w.stop('z', '.msg-edit', 280)
    run(w, ['z', '文'], () => { w.change('z', { edit: undefined }); w.render() }, ['z', '文'])
  })
  it('長い文のずっと下を読んでいて、低い欄に替わる：読んでいた所が欄の外になるので、すぐ下の行を保つ：境目/N17', () => {
    const w = world([...plain(40), { key: 'z', id: 1600, user: 2, body: 2000 }, ...plain(20, 100, 1)])
    w.stop('z', '.msg-body', 1000)
    run(w, ['m100', '文'], () => { w.change('z', { edit: 300 }); w.render() }, ['m100', '文'])
  })
  it('同じ形で、下に行がない：欄の始まりへ寄り、一番下の端に着いて止まる：境目/N18', () => {
    const w = world([...plain(20), { key: 'z', id: 1600, user: 2, body: 2000 }])
    w.stop('z', '.msg-body', 1000)
    runPinned(w, '下', () => { w.change('z', { edit: 200 }); w.render() })
  })
  it('文の下の並び（リアクションなど）を見ていて、それが消える：すぐ下の行を保つ：境目/N19', () => {
    const w = world([...plain(6), { key: 'z', id: 1600, user: 2, body: 60, tail: 40 }, ...plain(20, 100, 1)])
    w.stop('z', '.tail', 10)
    run(w, ['m100', '文'], () => { w.change('z', { tail: undefined }); w.render() }, ['m100', '文'])
  })
  it('文と添付の間の余白で止まっていて、文が書きかわって伸びる：添付が動かない：境目/N20', () => {
    const w = world([...plain(6), { key: 'z', id: 1600, user: 2, body: 60, files: 900 }])
    // 余白：どの部品も上の端をまたがない所。偽の枠では、中身の箱だけがまたぐ形にする（添付の上の余白）。
    const files = w.el('z', '.files') as HTMLElement
    const pad = document.createElement('div')
    pad.className = 'msg-actions' // 部品に選ばれない、高さのある物（余白の代わり）
    pad.dataset.h = '30'
    files.before(pad)
    w.settle()
    w.stop('z', '.msg-actions', 10)
    run(w, ['z', '.files'], () => {
      const p = w.el('z', '.msg-body > p') as HTMLElement
      p.dataset.h = '160'
      w.settle()
    }, ['z', '.files'])
  })
  it('本文のない行の名前の途中で止まっていて、名前を押して札が開く：押した名前が動かない：境目/N25', () => {
    const w = world([...plain(6), { key: 'z', id: 1600, user: 2, body: 0, files: 900 }, ...plain(20, 100, 1)])
    w.stop('z', '.msg-meta', 5)
    run(w, ['z', '.msg-meta'], () => { w.change('z', { card: true }); w.render() }, ['z', '.msg-meta'])
  })
  it('一番上の端で、丸めの分（1.5px まで）だけ外に見えるのは、寄せられたと読まない：境目/N26', () => {
    // 中身 1,000.4px・枠 400px の一番上（−600.4）。scrollHeight は 1,000 に丸めて返る。
    const at = (st: number) => frameLib.outOfRange({ scrollHeight: 1000, clientHeight: 400 } as HTMLElement, st)
    expect(at(-600.4)).toBe(false)
    expect(at(-601.5)).toBe(false)
    expect(at(-602)).toBe(true)
  })
  // 中身が枠より少しだけ高い会話の、一番上の端にいる。上の行が少し縮み、ブラウザーが px だけ寄せる。
  for (const px of [1, 1.2, 1.5]) {
    it(`一番上の端で、${px}px だけ寄せられて、一番下の近くになる：「ついていく」にならず、人の動きとも読まない：境目/N42/${px}`, () => {
      const w = world([{ key: 'z', id: 1600, user: 2, body: FRAME - META + 3 }])
      w.scrollBy(-9999)
      w.wait()
      expect(w.fake.fromBottom()).toBeCloseTo(3, 1) // 準備：一番上で、一番下から 3px
      w.change('z', { body: FRAME - META + 3 - px })
      w.render()
      expect(w.kv.inHold()).toBe(false)
      w.wait()
      expect(w.kv.following()).toBe(false)
    })
  }
  it('一番上の端にいて、下の行が伸びたあと、1.2px だけ寄せられる：人の動きと読まない（動ける長さは、伸びたあとの値で比べる）：境目/N42/伸びた', () => {
    const w = world(plain(30))
    w.scrollBy(-9999)
    w.wait()
    w.change('m30', { body: 140 })
    w.render()
    w.wait()
    expect(w.fake.fromTop()).toBeCloseTo(0, 1) // 準備：まだ一番上
    w.change('m30', { body: 138.8 })
    w.render()
    expect(w.kv.inHold()).toBe(false)
  })
  it('一番上から、入力の出来事なしに 1px ずつ動かす（スクロールバー・自動スクロール）：寄せられたと読まず、上の端へ戻さない：境目/N43', () => {
    const w = world(plain(30))
    w.scrollBy(-9999)
    w.wait()
    const top = w.fake.fromBottom()
    for (let i = 1; i <= 5; i += 1) {
      w.fake.userScrollTo(top - i)
      w.fake.flushScroll()
      expect(w.kv.inHold()).toBe(true)
      expect(w.fake.fromBottom()).toBeCloseTo(top - i, 1)
      w.wait()
      expect(w.fake.fromBottom()).toBeCloseTo(top - i, 1)
    }
  })
  it('端の跳ね返り（Safari）で、位置が範囲の外にある間は、寄せられたと読まず、人が動かしている最中として待つ：境目/N44', () => {
    const w = world(plain(30))
    w.scrollBy(-9999)
    w.wait()
    const top = -w.fake.fromBottom()
    // 指で引いて枠の外へ出て、少しずつ戻る（偽の枠は範囲の外へ出ないので、読む値だけを替える）。
    for (const over of [20, 60, 50, 35, 15]) {
      Object.defineProperty(w.fake.frame, 'scrollTop', { configurable: true, get: () => top - over, set: () => {} })
      w.fake.frame.dispatchEvent(new Event('scroll'))
      w.clock.advance(300) // 次の出来事まで。人が動かしている最中の待ちは 0.4 秒
      expect(w.kv.inHold(), `外へ ${over}px`).toBe(true)
    }
  })
  it('添付だけの行の編集の欄を見ていて保存（本文は空のまま）。下に行がある：すぐ下の行を保つ：境目/N27', () => {
    const w = world([...plain(40), { key: 'z', id: 1600, user: 2, body: 0, files: 200, edit: 300 }, ...plain(20, 100, 1)])
    w.stop('z', '.msg-edit', 30)
    run(w, ['m100', '文'], () => { w.change('z', { edit: undefined }); w.render() }, ['m100', '文'])
  })
  it('同じ形で、下に行がない：欄のあった所（文の始まり）を保つ：境目/N28', () => {
    const w = world([...plain(20), { key: 'z', id: 1600, user: 2, body: 0, files: 800, edit: 700 }])
    w.stop('z', '.msg-edit', 100)
    run(w, ['z', '文'], () => { w.change('z', { edit: undefined }); w.render() }, ['z', '文'])
  })
  // 欄の中：知らせの枠（上）と、文を打つ所（下）。
  function noticeWorld() {
    const w = world([...plain(6), { key: 'z', id: 1600, user: 2, body: 200, edit: 0 }, ...plain(20, 100, 1)])
    const edit = w.el('z', '.msg-edit') as HTMLElement
    edit.innerHTML = '<div class="area" data-h="240"></div>'
    const notice = document.createElement('div')
    notice.className = 'notice'
    notice.dataset.h = '80'
    return { w, edit, notice }
  }
  it('編集の欄の文を打つ所を見ていて、その上に知らせの枠が出る：打つ所が動かない：境目/N29', () => {
    const { w, edit, notice } = noticeWorld()
    w.stop('z', '.area', 50)
    run(w, ['z', '.area'], () => { edit.prepend(notice); w.settle() }, ['z', '.area'])
  })
  it('編集の欄の知らせの枠の途中を見ていて、それが消える：欄の上の端が動かない：境目/N30', () => {
    const { w, edit, notice } = noticeWorld()
    edit.prepend(notice)
    w.stop('z', '.notice', 30)
    run(w, ['z', '.msg-edit'], () => { notice.remove(); w.settle() }, ['z', '.msg-edit'])
  })
  it('スレッドの親の長い文を読んでいて、親が書きかわる：親の文の始まりが動かない：境目/N21', () => {
    const w = parentWorld(900)
    const body = () => w.fake.topOf(w.parentBody())
    w.scrollBy(body() + 300)
    w.wait()
    const before = body()
    const old = w.parentBody()
    const next = document.createElement('div')
    next.className = 'msg-body'
    next.innerHTML = '<p data-h="960"></p>'
    old.replaceWith(next)
    w.settle()
    w.wait()
    expect(body()).toBeCloseTo(before, 0)
    expect(w.kv.following()).toBe(false)
  })
  it('スレッドの親の長い文を読んでいて、親が「削除されました」に変わる：上に物がないので、一番上の端に着いて止まる：境目/N22', () => {
    const w = parentWorld(900)
    w.scrollBy(w.fake.topOf(w.parentBody()) + 700)
    w.wait()
    const row = w.parentBody().parentElement as HTMLElement
    runPinned(w as unknown as World, '上', () => {
      row.innerHTML = '<p class="msg-deleted" data-h="24"></p>'
      w.settle()
    })
  })
  it('とても低い枠で、薄い行の下の「送れませんでした」を見ていて、本物に替わる：文の終わりへ寄り、「ついていく」にならない：境目/N23', () => {
    const w = world([...plain(12), { ...PEND, body: 200, tail: 90 }])
    w.fake.setClientHeight(60)
    w.stop('outbox', '.tail', 10)
    runPinned(w, '下', () => A.A2(w))
  })
  it('枠が 1px だけ文にかかっている（文の終わりぎわ）時に、本物に替わる：境目/N6', () => {
    const w = world([...plain(12), { ...PEND, files: 1200 }])
    w.stop('outbox', '.msg-body', LONG - 1)
    run(w, ['outbox', '文'], () => { deliver(w, { head: false }); w.render() }, ['real', '文'])
  })
  it('位置を整数に丸めるブラウザー（Firefox）で、端数のある高さ：境目/N7', () => {
    const w = world([...plain(12), { ...PEND, body: LONG + 0.4 }])
    w.fake.setIntScroll(true)
    w.stop('outbox', '.msg-body', 300)
    const before = w.text('outbox')
    A.A2(w)
    w.wait()
    expect(Math.abs(w.text('real') - before)).toBeLessThan(1.01)
  })
})

describe('ブラウザーに寄せられたのか、人が動かしたのか（L-116 の R5）', () => {
  // 人が動かしたが、scroll の出来事がまだ届いていないうちに、中身が縮んで描き直される。
  function movedThen(to: 'bottom' | 'top', act: (w: World) => void) {
    const w = P.P1.make()
    w.fake.frame.dispatchEvent(new WheelEvent('wheel', { deltaY: to === 'bottom' ? 500 : -500, bubbles: true }))
    w.fake.userScrollTo(to === 'bottom' ? 0 : 99999)
    act(w)
    return w
  }
  it('一番下へ動かした直後に、薄い行が本物に替わって縮む：一番下に着いたと読む：境目/N11', () => {
    const w = movedThen('bottom', A.A2)
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(true)
  })
  it('一番上へ動かした直後に縮む：人の動きと読んで待つ（書き戻さない）：境目/N12', () => {
    const w = movedThen('top', A.A2)
    expect(w.kv.inHold()).toBe(true)
    w.wait()
    expect(w.fake.fromTop()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(false)
  })
  it('一番上の端で読んでいて、一番下へ動かした直後に縮む：一番下に着いたと読む：境目/N13', () => {
    const w = P.P1.make()
    w.scrollBy(-99999)
    w.wait()
    w.fake.frame.dispatchEvent(new WheelEvent('wheel', { deltaY: 500, bubbles: true }))
    w.fake.userScrollTo(0)
    A.A2(w)
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(true)
  })
  it('入力の出来事が来ない動かし方（スクロールバー）で一番下へ動かした直後に縮む：前の所へ書き戻さない：境目/N14', () => {
    const w = P.P1.make()
    w.fake.userScrollTo(0)
    A.A2(w)
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(true)
  })
  it('枠が高くなって（キーボードが閉じる・窓を広げる）、中身が全部見える：「ついていく」にならない：境目/N15', () => {
    const w = world([...plain(3), { key: 'z', id: 1600, user: 2, body: 500 }])
    w.stop('z', '.msg-body', 50)
    w.fake.setClientHeight(900)
    w.settle()
    w.wait()
    expect(w.fake.fromBottom()).toBeCloseTo(0, 0)
    expect(w.kv.following()).toBe(false)
  })
})

// ---- 続けて起きる順番 ----

describe('順番を混ぜる（L-116）', () => {
  let checkedAll = 0
  // 飛ばしてばかりで、何も見ていない、ということがないように（1 種あたり、平均で 3 回より多く見ている）。
  afterAll(() => expect(checkedAll).toBeGreaterThan(SEEDS * 3))
  it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('種 %i', (seed) => {
    let r = seed * 7919
    const rnd = (n: number) => {
      r = (r * 16807) % 2147483647
      return r % n
    }
    const w = world([...plain(8), { key: 'y', id: 1500, user: 2, body: 120 }, { key: 'z', id: 1600, user: 1, body: 500 }])
    let sends = 0
    let sent = 0
    let checked = 0
    const log: string[] = []
    const keyNow = (key: string) => (w.has(key) ? key : key === 'outbox' && w.has(`r${sent}`) ? `r${sent}` : null)
    for (let step = 0; step < 40; step += 1) {
      const name = ['move', 'move', 'send', 'deliver', 'deliver', 'edit', 'save', 'save', 'card', 'close', 'older', 'drop', 'new', 'hide', 'cancel', 'fail', 'gone', 'size'][rnd(18)]
      log.push(name)
      if (name === 'move') {
        w.scrollBy(rnd(900) - 450)
        w.wait()
        continue
      }
      if (name === 'send') {
        if (!w.has('outbox')) {
          sends += 1
          w.rows = [...w.rows, { key: 'outbox', sent: `c-${sends}`, head: true, body: 200 + rnd(700), tail: 20 }]
          w.render()
          w.scrollBy(-(100 + rnd(300)))
          w.wait()
        }
        continue
      }
      if (w.kv.following()) {
        continue
      }
      // 読んでいる文：枠の上の端より下まで続いている、最初の行（1px 未満しか見えない行は数えない）。
      const bottom = (key: string) => {
        const x = w.el(key, '.msg-body, .msg-edit, .msg-deleted') as Element
        return w.fake.topOf(x) + x.getBoundingClientRect().height
      }
      const seen = w.rows.filter((x) => bottom(x.key) >= 1).map((x) => [x.key, w.text(x.key)] as const)
      const sum0 = w.fake.scrollHeight()
      const change = () => {
        if (name === 'deliver' && w.has('outbox')) {
          const p = w.rows.find((x) => x.key === 'outbox') as Row
          sent += 1
          w.remove('outbox')
          w.rows = [...w.rows, { key: `r${sent}`, id: 3000 + sent, sent: p.sent, body: p.body }]
        }
        if (name === 'edit' && !w.rows.some((x) => x.edit !== undefined)) {
          w.change('z', { edit: 200 + rnd(500) })
        }
        if (name === 'save') {
          w.change('z', { edit: undefined })
          if (rnd(2) === 0 && w.rows.length < 60) {
            w.older(1 + rnd(2))
          }
        }
        if (name === 'card') {
          w.change('z', { card: true })
        }
        if (name === 'close') {
          w.change('z', { card: false })
        }
        if (name === 'older' && w.rows.length < 60) {
          w.older(1 + rnd(2))
        }
        if (name === 'drop' && w.rows.length > 6) {
          const at = w.rows.findIndex((x) => !['z', 'outbox'].includes(x.key))
          w.remove(w.rows[Math.max(at, rnd(w.rows.length - 2))].key === 'z' ? w.rows[at].key : w.rows[at].key)
        }
        if (name === 'cancel') {
          w.remove('outbox')
        }
        if (name === 'fail' && w.has('outbox')) {
          w.change('outbox', { tail: 90 })
        }
        if (name === 'gone') {
          const some = w.rows.filter((x) => !['z', 'outbox'].includes(x.key))
          w.change(some[rnd(some.length)].key, { deleted: true })
        }
        if (name === 'size') {
          w.fake.setClientHeight([250, 400, 600][rnd(3)])
        }
        if (name === 'new') {
          w.rows = [...w.rows.filter((x) => x.key !== 'outbox'), { key: `n${step}`, id: 5000 + step, user: 2, body: 60 }, ...w.rows.filter((x) => x.key === 'outbox')]
        }
        w.render()
      }
      if (rnd(5) === 0) {
        hide(w, change)
      } else {
        change()
      }
      w.wait()
      // 保つ物は、前から見えていて、今も残っている最初の文。札が開いた・閉じた時は、名前のほうを保ってよい。
      // 読んでいた行が「削除されました」に変わった時は、行の上の端を保つので、なくなった名前の行の分だけ動いてよい（表の B9）。
      const left = seen.map(([key, t]) => [keyNow(key), t] as const).find(([key]) => key !== null)
      if (left === undefined) {
        continue
      }
      const moves = seen.flatMap(([key, t]) => { const k = keyNow(key); return k === null ? [] : [w.text(k) - t] }).slice(0, 2)
      const edge = w.fake.fromTop() <= 1 || w.fake.fromBottom() <= 2
      const card = name === 'card' || name === 'close' ? CARD : 0
      const ok = edge || moves.some((m) => Math.abs(m) < 1.01 || (name === 'gone' && Math.abs(Math.abs(m) - META) < 1.01) || Math.abs(Math.abs(m) - card) < 1.01)
      expect(ok, `${log.join(' ')}：${moves.join(',')}px（中身 ${sum0} → ${w.fake.scrollHeight()}）`).toBe(true)
      // 人が動かしていないので、端に着いても「ついていく」にならない（V4）。
      expect(w.kv.following(), `ついていく ${log.join(' ')}`).toBe(false)
      if (!edge) {
        checked += 1
      }
    }
    checkedAll += checked
  }, 30_000)
})
