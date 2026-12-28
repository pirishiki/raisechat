import { afterEach, describe, expect, it } from 'vitest'
import { createFakeClock, createFakeFrame, installFakeLayout } from '../test/fakeFrame.ts'
import { toRows } from '../lib/messageRows.ts'
import { createKeepView } from './keepView.ts'

// 行の「頭」（日付の線・「ここから未読」の線・名前の行）が出入りしても、読んでいる文が動かないこと（L-114）。
// 表は docs/matrix-row-head.md。テストの名前の終わりの「表/E1/S1」が、表の 1 マス。
// 頭を出すかは、本物と同じ toRows で決める（まとめ方が変わったら、このテストも一緒に変わる）。

// 高さ（px）。実物の Chromium で計った値に近い数。
const H = { older: 52, date: 39, meta: 24, body: 40, tomb: 24, card: 180 }
const FRAME = 400
// 種の数。手元で多く流す時は KH_SEEDS=300、途中から流す時は KH_FROM=101 のように渡す。
const SEEDS = Number(process.env.KH_SEEDS ?? 24)
const SEED_FROM = Number(process.env.KH_FROM ?? 1)
const DAY = 86_400_000
const T0 = Date.parse('2026-12-20T03:00:00Z')

type Msg = { id: number; seq: number; userId: number; createdAt: string; deleted?: boolean; bodyH: number; extra: number; metaH: number; card: boolean; edit?: boolean }
type World = {
  msgs: Msg[]
  lineH: number // 日付の線・未読の線の高さ（文字の差し替えで変わる）
  olderH: number // 「さらに古い…」のボタンの行の高さ。0 なら出ていない（全部読んだ）
  unreadBefore: number | null
  kind: Kind
  render: () => void
  text: (id: number) => HTMLElement // その行の文（本文か「削除されました」）
  meta: (id: number) => HTMLElement | null
  top: (el: Element) => number
  bottom: (el: Element) => number
  scrollBy: (dy: number) => void // 人が動かす（正＝下へ）
  wait: (ms: number) => void
  fake: ReturnType<typeof createFakeFrame>
  kv: ReturnType<typeof createKeepView>
  addOlder: () => void
}
// 一番上の行と、足される古い分の関係。
type Kind = 'same' | 'other' | 'day' | 'tomb' | 'tomb2'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
})

function make(kind: Kind, olderH: number = H.older): World {
  const uninstall = installFakeLayout()
  const fake = createFakeFrame({ clientHeight: FRAME })
  const clock = createFakeClock()
  const ol = document.createElement('ol')
  ol.className = 'msg-list'
  const older = document.createElement('div')
  older.className = 'msg-older'
  fake.body.append(older, ol)
  const msg = (seq: number, over: Partial<Msg> = {}): Msg => ({
    id: 1000 + seq, seq, userId: 7, createdAt: new Date(T0).toISOString(), bodyH: H.body, extra: 0, metaH: H.meta, card: false, ...over,
  })
  const tombs = kind === 'tomb' ? 1 : kind === 'tomb2' ? 2 : 0
  const w = {
    kind,
    olderH,
    lineH: H.date,
    unreadBefore: null,
    msgs: Array.from({ length: 30 }, (_, i) => msg(i + 1, i < tombs ? { deleted: true } : {})),
  } as unknown as World
  const el = (parent: Element, cls: string, before: Element | null, tag = 'div') => {
    const x = document.createElement(tag)
    x.className = cls
    parent.insertBefore(x, before)
    return x
  }
  // 子を 1 つ、要るなら出し、要らないなら消す（React の描き直しと同じく、残る部品は同じ要素のまま）。
  const sync = (parent: Element, cls: string, h: number | null, before: Element | null) => {
    let x = parent.querySelector<HTMLElement>(`:scope > .${cls}`)
    if (h === null) {
      x?.remove()
      return
    }
    x ??= el(parent, cls, before)
    x.dataset.h = String(h)
  }
  const rowEl = (id: number) => ol.querySelector<HTMLElement>(`:scope > [data-msg-id="${id}"]`)
  w.render = () => {
    older.style.display = w.olderH === 0 ? 'none' : ''
    older.dataset.h = String(w.olderH)
    // 本物は、「ここから未読」を、消されていない行の上にだけ引く。その行が消された時は、次の消されていない行へ移る。
    const at = w.msgs.findIndex((m) => m.id === w.unreadBefore)
    w.unreadBefore = at < 0 ? w.unreadBefore : (w.msgs.slice(at).find((m) => m.deleted !== true)?.id ?? null)
    const rows = toRows(w.msgs, w.unreadBefore)
    const ids = new Set(rows.map((r) => String(r.message.id)))
    for (const li of Array.from(ol.children)) {
      if (!ids.has((li as HTMLElement).dataset.msgId as string)) {
        li.remove()
      }
    }
    rows.forEach(({ message: m, showHeader, dateLine, unreadLine }, i) => {
      let li = rowEl(m.id)
      if (li === null) {
        li = document.createElement('li')
        li.dataset.msgId = String(m.id)
        const row = el(li, 'msg-row', null)
        row.dataset.flow = 'row'
        el(row, 'msg-avatar-space', null, 'span').dataset.h = '1'
        el(row, 'msg-content', null)
      }
      if (ol.children[i] !== li) {
        ol.insertBefore(li, ol.children[i] ?? null)
      }
      const row = li.querySelector('.msg-row') as HTMLElement
      const content = li.querySelector('.msg-content') as HTMLElement
      li.className = m.deleted === true ? 'msg msg-tombstone' : 'msg'
      sync(li, 'msg-date', dateLine === null ? null : w.lineH, li.firstElementChild)
      sync(li, 'msg-unread-line', unreadLine === true ? w.lineH : null, row)
      // 名前の行が「削除されました」に変わる時、React は同じ p を使い回す（どちらも中身の最初の p）。
      const reused = m.deleted === true ? content.querySelector(':scope > .msg-meta') : null
      if (reused !== null) {
        reused.className = 'msg-deleted'
      }
      sync(content, 'msg-meta', showHeader ? m.metaH : null, content.firstElementChild)
      sync(content, 'msg-deleted', m.deleted === true ? H.tomb + m.extra : null, null)
      sync(content, 'msg-body', m.deleted === true || m.edit === true ? null : m.bodyH + m.extra, null)
      // 編集の欄：広い幅では、操作の箱の下から始まるように、上の余白が名前の行のあるなしで変わる（index.css の .msg-edit）。
      sync(content, 'gap', m.edit === true ? (showHeader ? 14 : 14 + H.meta) : null, null)
      sync(content, 'msg-edit', m.edit === true ? 120 + m.extra : null, null)
      sync(content, 'card', showHeader && m.card ? H.card : null, content.querySelector('.msg-body, .gap'))
    })
    w.kv?.settle()
    fake.flushScroll()
  }
  w.text = (id) => rowEl(id)?.querySelector('.msg-body, .msg-edit, .msg-deleted') as HTMLElement
  w.meta = (id) => rowEl(id)?.querySelector<HTMLElement>('.msg-meta') ?? null
  w.top = (x) => fake.topOf(x)
  w.bottom = (x) => fake.topOf(x) + x.getBoundingClientRect().height
  w.wait = (ms) => {
    clock.advance(ms)
    fake.flushScroll()
  }
  w.scrollBy = (dy) => {
    fake.frame.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, bubbles: true }))
    fake.userScrollTo(fake.fromBottom() - dy)
    fake.flushScroll()
  }
  // 古い分 20 行が、一番上に足される。
  w.addOlder = () => {
    const first = w.msgs[0].seq
    const over: Partial<Msg> =
      kind === 'other' ? { userId: 8 } : kind === 'day' ? { createdAt: new Date(T0 - DAY).toISOString() } : {}
    w.msgs = [...Array.from({ length: 20 }, (_, i) => msg(first - 20 + i, over)), ...w.msgs]
    w.render()
  }
  w.fake = fake
  w.render()
  w.kv = createKeepView({
    frame: fake.frame,
    body: fake.body,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isMiddle: () => false,
    hasRow: (id) => (rowEl(id) !== null ? 'ready-has' : 'ready-none'),
    rowEl,
    onVersion: () => {},
    onShown: () => {},
  })
  const onScroll = () => w.kv.onScroll()
  const onInput = (e: Event) => w.kv.onInput(e)
  fake.frame.addEventListener('scroll', onScroll)
  fake.frame.addEventListener('wheel', onInput)
  cleanups.push(() => {
    w.kv.dispose()
    fake.destroy()
    fake.frame.remove()
    uninstall()
  })
  return w
}

// ---- 状態：枠の上の端が、どこにあるか ----

const idOf = (w: World, i: number) => w.msgs[i].id
// el の上の端から px だけ下を、枠の上の端に合わせて、止まる。
function stopAt(w: World, el: Element, px: number) {
  w.scrollBy(w.top(el) + px)
  w.wait(1000)
}
const older = (w: World) => w.fake.body.querySelector('.msg-older') as Element
const line = (w: World, cls: string) => w.fake.body.querySelector(cls) as Element
function keep(w: World, i: number, how: 'center' | 'nearest') {
  w.kv.keepRow(idOf(w, i), how, 'press')
  w.fake.flushScroll()
  w.wait(1000)
}
// スレッドの列の一番上に、親と「返信 N 件」の線を足す（どちらも、一覧の外の行）。
function addParent(w: World, deleted = false, bodyH = 400) {
  const parent = document.createElement('div')
  parent.className = 'msg-thread-parent'
  parent.innerHTML = deleted
    ? '<p class="msg-deleted" data-h="24"></p>'
    : `<div class="msg-row"><div class="msg-content"><p class="msg-meta" data-h="24"></p><div class="msg-body" data-h="${bodyH}"></div></div></div>`
  const count = document.createElement('div')
  count.className = 'msg-thread-count'
  count.dataset.h = '40'
  w.fake.body.prepend(parent, count)
  w.kv.settle()
  return { text: parent.querySelector('.msg-body, .msg-deleted') as HTMLElement, count }
}

const STATES: Record<string, () => World> = {
  S1: () => { const w = make('same'); stopAt(w, older(w), 3); return w },
  S2: () => { const w = make('other'); stopAt(w, older(w), 3); return w },
  S3: () => { const w = make('day'); stopAt(w, older(w), 3); return w },
  S4: () => { const w = make('tomb'); stopAt(w, older(w), 3); return w },
  S5: () => { const w = make('tomb2'); stopAt(w, older(w), 3); return w },
  S6: () => { const w = make('same'); stopAt(w, line(w, '.msg-date'), 5); return w },
  S7: () => { const w = make('same'); stopAt(w, w.meta(idOf(w, 0)) as Element, 5); return w },
  S8: () => { const w = make('same'); stopAt(w, w.text(idOf(w, 0)), 5); return w },
  S9: () => { const w = make('tomb'); stopAt(w, w.text(idOf(w, 0)), 5); return w },
  S10: () => { const w = make('same'); stopAt(w, w.text(idOf(w, 1)), 5); return w },
  // 一番上の行を編集していて、その行を保っている。
  S11: () => { const w = make('same'); stopAt(w, older(w), 3); w.msgs[0].edit = true; w.render(); keep(w, 0, 'nearest'); return w },
  // 全部読んだ（ボタンがない）。中身の一番上で止まっている。
  S12: () => { const w = make('same', 0); stopAt(w, w.fake.body, 0); return w },
  // 移った先（2 行目）を保っている。
  S13: () => { const w = make('same'); keep(w, 1, 'center'); return w },
  // 一番上の行の名前の札を開いたまま。
  S14: () => { const w = make('same'); w.msgs[0].card = true; w.render(); stopAt(w, older(w), 3); return w },
  // 札を開いたまま動かして、名前と札は枠の上に隠れている。
  S15: () => { const w = make('same'); w.msgs[0].card = true; w.render(); stopAt(w, w.text(idOf(w, 0)), 5); return w },
  // 移った先（4 行目）が「削除されました」。
  S16: () => { const w = make('same'); w.msgs[3].deleted = true; w.render(); keep(w, 3, 'center'); return w },
  // スレッドの列で、上の端が「返信 N 件」の線の途中。古い返信は、線の下に足される。
  S17: () => { const w = make('same'); const { count } = addParent(w); stopAt(w, count, 5); return w },
  // 上の端が「ここから未読」の線の途中（一番上の行は既読で、線は 2 行目の上）。
  S18: () => { const w = make('same'); w.unreadBefore = idOf(w, 1); w.render(); stopAt(w, line(w, '.msg-unread-line'), 5); return w },
}
const KEPT: Record<string, number> = { S11: 0, S13: 1, S16: 3 }

// ---- 出来事 ----

const firstReal = (w: World) => w.msgs.find((m) => m.deleted !== true) as Msg
// 保つのは、止まっている時に見えている一番上の文（「削除されました」もふくむ）。保っている行があれば、その行の文。
function reading(w: World, state: string): Msg {
  const kept = KEPT[state]
  return kept !== undefined ? w.msgs[kept] : (w.msgs.find((m) => w.bottom(w.text(m.id)) > 0) as Msg)
}

// 名前と文の間に物が増え、アプリがそれを見える所へ動かす（札が行の中に場所を取っていた時の形の記録。今の札は重ねて出す。Q-753）。
function openCard(w: World, m: Msg) {
  m.card = true
  w.render()
  w.kv.reveal(w.fake.body.querySelector(`[data-msg-id="${m.id}"] .card`) as HTMLElement)
  w.fake.flushScroll()
}
const nameInView = (w: World, m: Msg) => {
  const name = w.meta(m.id)
  return name !== null && w.top(name) >= 0 && w.top(name) < FRAME
}
// 本文が書きかわる：本物（MessageBody の key）と同じく、.msg-body は別の要素に作り直される。
function rewrite(w: World, m: Msg) {
  if (m.edit !== true) {
    w.text(m.id).remove()
  }
  m.extra += 40 // 編集している間は、本文は出ていない。編集の欄の中に「ほかの画面で…」の枠が出て、欄が高くなる
}

const EVENTS: Record<string, (w: World) => void> = {
  E1: (w) => w.addOlder(),
  // 古い分を全部読んだら、もとの一番上の文の行が「最初の未読」だった：日付の線が消え、「ここから未読」の線と名前の行が付く。
  E2: (w) => { w.unreadBefore = firstReal(w).id; w.addOlder() },
  E3: (w) => { w.msgs = w.msgs.slice(1); w.render() },
  E4: (w) => { firstReal(w).extra += 200; w.render() },
  E5: (w) => { firstReal(w).metaH += 24; w.render() },
  E7: (w) => { w.msgs = [...w.msgs, { ...w.msgs[w.msgs.length - 1], id: 5000 + w.msgs.length, seq: w.msgs[w.msgs.length - 1].seq + 1 }]; w.render() },
  E8: (w) => { w.olderH += 30; w.render() },
  E9: (w) => { w.scrollBy(-1); w.addOlder() },
  E10: (w) => { w.fake.hide(); w.kv.settle(); w.addOlder(); w.fake.show(); w.kv.settle(); w.fake.flushScroll() },
  E11: (w) => { w.fake.setClientHeight(FRAME - 120); w.kv.settle(); w.fake.flushScroll() },
  E12: (w) => { w.lineH += 3; w.msgs.forEach((m) => { m.extra += 17; m.metaH += 3 }); w.render() },
  E13: (w) => { w.addOlder(); w.wait(1000); w.addOlder() },
  E14: (w) => { const m = firstReal(w); m.deleted = true; m.edit = false; m.card = false; w.render() },
  // 一番上の行が既読で、2 行目の上に「ここから未読」が付く（ボタンがある間、線は一番上の行には付かない）。
  E15: (w) => { w.unreadBefore = idOf(w, w.msgs.findIndex((m) => m === firstReal(w)) + 1); w.render() },
  // 自分で消した親が、返信が残っていたので「削除されました」で一番上に戻る。
  E16: (w) => { const m = w.msgs[0]; w.msgs = [{ ...m, id: Math.round(m.id * 1000 + 7), seq: m.seq - 0.5, deleted: true, edit: false, card: false, extra: 0 }, ...w.msgs]; w.render() },
  // 線が付いたあと、線の上の既読の行が消えて、線も消える（線の行が一番上になると、線を引かない決まり）。
  E17: (w) => { w.msgs = w.msgs.slice(1); w.unreadBefore = null; w.render() },
  // 枠が隠れている間に、編集の保存の返事などで「押した物を見せる」が呼ばれ、古い分も足されて、枠が出る。
  E19: (w) => {
    w.fake.hide()
    w.kv.settle()
    w.kv.reveal(w.text(idOf(w, 4)))
    if (w.olderH > 0) {
      w.addOlder()
    }
    w.fake.show()
    w.kv.settle()
    w.fake.flushScroll()
  },
  // ほかの人が、一番上の行の文を直す（本文の部品が作り直される）。E21 は、古い分も同じ描き直しで届く。
  E20: (w) => { rewrite(w, firstReal(w)); w.render() },
  E21: (w) => { rewrite(w, firstReal(w)); w.addOlder() },
}

const NOT_HAPPEN = new Set([
  'E1/S12', 'E2/S12', 'E8/S12', 'E9/S12', 'E10/S12', 'E13/S12', // 全部読み終えたので、古い分を読まない
  'E2/S17', 'E10/S17', 'E14/S17', 'E15/S17', 'E16/S17', 'E17/S17', // スレッドの列にない物
  'E2/S18', 'E15/S18', // もう線がある
  'E19/S17', // スレッドの列は、開いている間は隠れない
  'E21/S12', // 全部読み終えたので、古い分を読まない
])

// 行が消えた分だけ上の中身が減り、枠の一番上の端に着いて止まる組み合わせ。
const PINNED = new Set([
  'E3/S1', 'E3/S2', 'E3/S3', 'E3/S4', 'E3/S5', 'E3/S11', 'E3/S12', 'E3/S13', 'E3/S14',
  'E14/S13',
  'E17/S1', 'E17/S2', 'E17/S3', 'E17/S4', 'E17/S5', 'E17/S6', 'E17/S7', 'E17/S9', 'E17/S11', 'E17/S12', 'E17/S13', 'E17/S14',
])
// 読んでいた文そのものが「削除されました」に変わる組み合わせ：その行の上の端（S7 は、名前の行の上の端）が動かない。
const TURNED = new Set(['S1', 'S2', 'S3', 'S6', 'S7', 'S11', 'S12', 'S14'].map((x) => `E14/${x}`))

// 札を開いた時に、そのままでは枠に収まらず、札を見える所へ動かす状態。
const CARD_MOVES = new Set<string>(['S13', 'S16'])

describe('行の頭が出入りしても、読んでいる文は動かない（L-114）', () => {
  for (const [e, act] of Object.entries(EVENTS)) {
    for (const [s, state] of Object.entries(STATES)) {
      const cell = `${e}/${s}`
      if (NOT_HAPPEN.has(cell)) {
        continue
      }
      it(`表/${cell}`, () => {
        const w = state()
        if (e === 'E17') {
          w.unreadBefore = idOf(w, 1)
          w.render()
          w.wait(1000)
        }
        expect(w.kv.following()).toBe(false)
        let m = reading(w, s)
        const turned = TURNED.has(cell)
        // 比べる所：文の上の端。文が「削除されました」に変わるなら、その行の上の端。
        const row = w.text(m.id).closest(s === 'S7' ? '.msg-content' : 'li') as Element
        if (!turned && ((['E3', 'E17'].includes(e) && m === w.msgs[0]) || (e === 'E14' && m === firstReal(w)))) {
          m = w.msgs[w.msgs.indexOf(m) + 1] // 読んでいた行が消えた：すぐ下の行を保つ（Q-516）
        }
        const at = () => w.top(turned ? row : w.text(m.id))
        let before = at()
        if (e === 'E9') {
          before += Math.min(1, w.fake.fromTop()) // 人が 1px 動かした分
        }
        act(w)
        w.wait(1000)
        // 人が動かしていないので、「ついていく」にはならない（なると、隠していた新着を描いて既読にする）。
        expect(w.kv.following()).toBe(false)
        if (PINNED.has(cell)) {
          // 上にもう中身がない：一番上の端で止まる。文は上へ動く（空けて待つことはできない）。
          expect(w.fake.fromTop()).toBeCloseTo(0, 0)
          expect(at()).toBeLessThan(before)
          return
        }
        expect(at()).toBeCloseTo(before, 0)
        // もう一度整えても動かない（行き来しない）。
        w.kv.settle()
        w.fake.flushScroll()
        w.wait(1000)
        expect(at()).toBeCloseTo(before, 0)
      })
    }
  }

  // 名前の札（E6）は、名前と文の間に開く。押した名前のほうを動かさず、文が下へずれる。
  for (const s of Object.keys(STATES)) {
    if (s === 'S15') {
      continue
    }
    it(`表/E6/${s}`, () => {
      const w = STATES[s]()
      // 見えている名前がなければ、少し下に、ほかの人の行を置く。
      const seen = () => w.msgs.find((m) => m.deleted !== true && w.meta(m.id) !== null && w.top(w.meta(m.id) as Element) >= 0 && w.top(w.meta(m.id) as Element) < FRAME)
      if (seen() === undefined) {
        w.msgs[w.msgs.indexOf(reading(w, s)) + 2].userId = 9
        w.render()
        w.wait(1000)
      }
      const m = seen() as Msg
      const name = () => w.top(w.meta(m.id) as Element)
      const text = () => w.top(w.text(m.id))
      const card = () => w.fake.body.querySelector(`[data-msg-id="${m.id}"] .card`) as HTMLElement
      const opened = m.card
      if (opened) {
        // S14：もう開いている。外を押して閉じ、もう一度開く。
        const before = name()
        m.card = false
        w.render()
        w.wait(1000)
        expect(name()).toBeCloseTo(before, 0)
      }
      const [name0, text0] = [name(), text()]
      m.card = true
      w.render()
      const fits = w.top(card()) >= 0 && w.bottom(card()) <= FRAME
      w.kv.reveal(card())
      w.fake.flushScroll()
      w.wait(1000)
      // 開いた札は、いつも枠の中に全部見える。
      expect(w.top(card())).toBeGreaterThanOrEqual(-0.5)
      expect(w.bottom(card())).toBeLessThanOrEqual(FRAME + 0.5)
      expect(fits, '札がそのまま枠に収まったか').toBe(!CARD_MOVES.has(s))
      if (fits) {
        expect(name()).toBeCloseTo(name0, 0)
        expect(text()).toBeCloseTo(text0 + H.card, 0)
      }
      // 外を押して閉じる：名前は動かない。札より下の行（移った先）を保っている間は、その行が動かない（今と同じ）。
      const still = CARD_MOVES.has(s) ? w.text(w.msgs[KEPT[s]].id) : (w.meta(m.id) as Element)
      const still1 = w.top(still)
      m.card = false
      w.render()
      w.wait(1000)
      if (CARD_MOVES.has(s) && w.fake.fromTop() <= 0.5) {
        expect(w.top(still)).toBeLessThanOrEqual(still1 + 0.5) // 上に中身がなくなり、一番上の端に着いた
        return
      }
      expect(w.top(still)).toBeCloseTo(still1, 0)
    })
  }
  // 札を開いて閉じたあとで、古い分が足されて行の頭が消える（E18）。
  // 札の分だけずれた古い点で計ると、文が札の高さ（180px）飛ぶ。待ちの間（人が動かして 400ms の間）に閉じた形も見る。
  // どこに落ち着くかは、同じことをして、古い分だけが足されない時とくらべる。
  for (const s of Object.keys(STATES)) {
    if (s === 'S12') {
      continue // 全部読み終えたので、古い分を読まない
    }
    it.each([['閉じて止まってから', false], ['動かしてすぐ閉じて', true]] as const)(`札を%s：表/E18/${s}`, (_name, hold) => {
      const run = (older: boolean) => {
        const w = STATES[s]()
        const all = w.msgs.filter((m) => m.card)
        const shown = w.msgs.find((m) => m.deleted !== true && nameInView(w, m))
        if (all.length === 0 && shown !== undefined) {
          openCard(w, shown)
          w.wait(1000)
          all.push(shown)
        }
        if (hold) {
          w.scrollBy(-1)
        }
        all.forEach((m) => { m.card = false })
        w.render()
        if (!hold) {
          w.wait(1000)
        }
        const { id } = reading(w, hold ? '' : s)
        if (older) {
          w.addOlder()
        }
        w.wait(1000)
        expect(w.kv.following()).toBe(false)
        return { id, top: w.top(w.text(id)) }
      }
      const without = run(false)
      const withOlder = run(true)
      expect(withOlder.id).toBe(without.id)
      expect(withOlder.top).toBeCloseTo(without.top, 0)
    })
  }
  it('表/E6/S15', () => {
    // 名前が隠れている間に、外を押して札が閉じる：読んでいる文は動かない。
    const w = STATES.S15()
    const text = w.text(idOf(w, 0))
    const before = w.top(text)
    w.msgs[0].card = false
    w.render()
    w.wait(1000)
    expect(w.top(text)).toBeCloseTo(before, 0)
  })

  it('境目/B1', () => {
    // 頭のない続きの行：行の上の端と、文の始まりが同じ。
    const w = make('same')
    stopAt(w, w.text(idOf(w, 5)), 0)
    const before = w.top(w.text(idOf(w, 5)))
    w.msgs[1].extra += 90
    w.render()
    w.wait(1000)
    expect(w.top(w.text(idOf(w, 5)))).toBeCloseTo(before, 0)
  })
  it.each([['B2', false], ['B5', true]] as const)('境目/%s', (_name, deleted) => {
    // スレッドの列の一番上の親が見えている：古い返信が足されても、親の文は動かない。
    const w = make('same')
    const { text } = addParent(w, deleted, 40)
    // 中身の箱の上の余白（.msg-scroll-body の padding 16px）の代わり。まねた枠には余白がないので、
    // 基準に選ばれない部品（msg-older）を 1 つ置いて、親の上に余白がある形にする。
    const pad = document.createElement('div')
    pad.className = 'msg-older'
    pad.dataset.h = '16'
    w.fake.body.prepend(pad)
    w.kv.settle()
    stopAt(w, pad, 3)
    const before = w.top(text)
    w.addOlder()
    w.wait(1000)
    expect(w.top(text)).toBeCloseTo(before, 0)
  })
  it('境目/B3', () => {
    // 全部が「削除されました」：基準がなくならず、その行を保つ。
    const w = make('same')
    w.msgs.forEach((m) => { m.deleted = true })
    w.render()
    stopAt(w, w.text(idOf(w, 3)), 5)
    const before = w.top(w.text(idOf(w, 3)))
    w.msgs = w.msgs.slice(1)
    const id = idOf(w, 2)
    w.render()
    w.wait(1000)
    expect(w.kv.following()).toBe(false)
    expect(w.top(w.text(id))).toBeCloseTo(before, 0)
  })
  it('境目/B4', () => {
    // 本文が空で、添付だけの行。
    const w = make('same')
    w.msgs[0].bodyH = 0
    w.render()
    const content = w.text(idOf(w, 0)).parentElement as HTMLElement
    const file = document.createElement('div')
    file.dataset.h = '120'
    content.append(file)
    w.kv.settle()
    stopAt(w, older(w), 3)
    const before = w.top(file)
    w.addOlder()
    w.wait(1000)
    expect(w.top(file)).toBeCloseTo(before, 0)
  })

  it('境目/B6', () => {
    // 読んでいる行が伸びたあとで消える：すぐ下の行を、伸びたあとの場所に保つ（覚えた時の古い場所へ飛ばない）。
    const w = make('same')
    stopAt(w, w.text(idOf(w, 9)), 5)
    w.msgs[9].extra += 200
    w.render()
    w.wait(1000)
    const next = idOf(w, 10)
    const before = w.top(w.text(next))
    w.msgs = w.msgs.filter((_, i) => i !== 9)
    w.render()
    w.wait(1000)
    expect(w.top(w.text(next))).toBeCloseTo(before, 0)
  })

  it('境目/B7', () => {
    // 移った先が、枠より高い。
    const w = make('same')
    w.msgs[0].extra = 900
    w.render()
    keep(w, 0, 'center')
    const before = w.top(w.text(idOf(w, 0)))
    const id = idOf(w, 0)
    w.addOlder()
    w.wait(1000)
    expect(w.top(w.text(id))).toBeCloseTo(before, 0)
  })
  it.each([['B8', false], ['B9', true]] as const)('境目/%s', (_name, turned) => {
    // 保っている行そのものが消える（B8）・「削除されました」に変わる（B9）。
    const w = make('same')
    keep(w, 14, 'center')
    const m = w.msgs[14]
    const next = w.text(idOf(w, 15))
    const row = w.text(m.id).closest('li') as Element
    const at = () => w.top(turned ? row : next)
    const before = at()
    if (turned) {
      m.deleted = true
    } else {
      w.msgs = w.msgs.filter((x) => x !== m)
    }
    w.render()
    w.wait(1000)
    expect(at()).toBeCloseTo(before, 0)
    expect(w.kv.following()).toBe(false)
  })
  it('境目/B10', () => {
    // 古い分を読んだら 0 件で、ボタンだけが消える：上の中身が減って、一番上の端に着く。
    const w = make('same')
    stopAt(w, older(w), 3)
    const before = w.top(w.text(idOf(w, 0)))
    w.olderH = 0
    w.render()
    w.wait(1000)
    expect(w.fake.fromTop()).toBeCloseTo(0, 0)
    expect(before - w.top(w.text(idOf(w, 0)))).toBeCloseTo(H.older - 3, 0)
  })

  // 読んでいる長い文が、ほかの人の編集で書きかわる（本文の部品が作り直される。中の段落もなくなる）。
  const longText = (at: number, h: number) => {
    const w = make('same')
    const m = w.msgs[at]
    const paragraphs = () => {
      const p = document.createElement('p')
      p.dataset.h = String(m.extra + m.bodyH)
      w.text(m.id).append(p)
    }
    m.extra = h - m.bodyH
    w.render()
    paragraphs()
    w.kv.settle()
    return { w, m, next: () => w.top(w.text(idOf(w, at + 1))), to: (h2: number) => { w.text(m.id).remove(); m.extra = h2 - m.bodyH; w.render(); w.wait(1000) } }
  }
  it.each([['長く', 1200], ['短く（読んでいる所はまだ文の中）', 700]] as const)('長い文の途中で、%s直される：境目/B11', (_name, h) => {
    const { w, m, to } = longText(5, 900)
    stopAt(w, w.text(m.id), 600)
    to(h)
    expect(w.top(w.text(m.id))).toBeCloseTo(-600, 0)
    expect(w.kv.following()).toBe(false)
  })
  it('境目/B12', () => {
    // 読んでいた所より短くなる：文の始まりを保つと下の行が大きく動くので、すぐ下の行を保つ。
    const { w, m, next, to } = longText(5, 900)
    stopAt(w, w.text(m.id), 600)
    const before = next()
    to(80)
    expect(next()).toBeCloseTo(before, 0)
    expect(w.kv.following()).toBe(false)
  })
  // 短く直された分と、一番下までの距離が、ちょうど同じくらい：アプリが戻した所が、一番下の 2px 以内になる。
  it.each([[28, 0], [28, 1], [28, 2], [29, 0], [29, 1], [29, 2]])('下の端の近く（行 %i・差 %ipx）で短く直される：境目/B13', (at, diff) => {
    const { w, m, to } = longText(at, 900)
    stopAt(w, w.text(m.id), 200)
    to(900 - w.fake.fromBottom() + diff)
    expect(w.kv.following()).toBe(false)
    w.kv.settle()
    w.wait(1000)
    expect(w.kv.following()).toBe(false)
  })
  it('境目/B13', () => {
    // 一番下に近い所で短くなり、下の端に着く：「ついていく」にならない（なると、隠していた新着を既読にする）。
    const { w, m, to } = longText(28, 900)
    stopAt(w, w.text(m.id), 400)
    to(500)
    expect(w.kv.following()).toBe(false)
  })
  it('境目/B14', () => {
    // 本文の下の、リアクションの並びの途中を見ている時に、並びが消える：見えていない本文ではなく、すぐ下の行を保つ。
    const { w, m, next } = longText(5, 900)
    const content = w.text(m.id).parentElement as HTMLElement
    const bar = document.createElement('div')
    bar.className = 'msg-reactions'
    bar.dataset.h = '60'
    content.append(bar)
    w.kv.settle()
    stopAt(w, bar, 5)
    const before = next()
    bar.remove()
    w.kv.settle()
    w.fake.flushScroll()
    w.wait(1000)
    expect(next()).toBeCloseTo(before, 0)
  })
  it('本文の下の並びの途中を見ている時に、並びが消え、同時に文が長く直される：すぐ下の行を保つ', () => {
    // 新しい本文が長いので、枠の上の端が本文の中に入る。それでも、読んでいたのは本文ではない。
    const { w, m, next, to } = longText(5, 900)
    const bar = document.createElement('div')
    bar.className = 'msg-reactions'
    bar.dataset.h = '60'
    ;(w.text(m.id).parentElement as HTMLElement).append(bar)
    w.kv.settle()
    stopAt(w, bar, 5)
    const before = next()
    bar.remove()
    to(1200)
    expect(next()).toBeCloseTo(before, 0)
  })
  it('名前の札の途中を見ている時に、文が書きかわり、名前の行と札も消える：文の始まりが動かない', () => {
    const w = make('same')
    w.msgs[0].card = true
    w.render()
    stopAt(w, line(w, '.card'), 60)
    const id = idOf(w, 0)
    const before = w.top(w.text(id))
    rewrite(w, w.msgs[0])
    w.addOlder()
    w.wait(1000)
    expect(w.top(w.text(id))).toBeCloseTo(before, 0)
  })
  // 長い文の途中を読んでいる時の書きかえが、ほかのことと重なる。
  it.each<[string, (x: ReturnType<typeof longText>) => void]>([
    ['動かしてすぐ（待っている間）', ({ w, to }) => { w.scrollBy(-1); to(1200) }],
    ['枠が隠れている間', ({ w, to }) => { w.fake.hide(); w.kv.settle(); to(1200); w.fake.show(); w.kv.settle(); w.fake.flushScroll() }],
    ['古い分と同じ描き直し', ({ w, m }) => { w.text(m.id).remove(); m.extra = 1200; w.addOlder() }],
    ['2 回続けて', ({ to }) => { to(1200); to(800) }],
  ])('長い文の書きかえが重なる：%s', (name, act) => {
    const x = longText(5, 900)
    stopAt(x.w, x.w.text(x.m.id), 600)
    act(x)
    x.w.wait(1000)
    expect(x.w.top(x.w.text(x.m.id))).toBeCloseTo(name.startsWith('動かして') ? -599 : -600, 0)
    expect(x.w.kv.following()).toBe(false)
  })
  it('スレッドの親の長い文の途中を読んでいる時に、親が書きかわる：文の始まりが動かない', () => {
    const w = make('same')
    const { text } = addParent(w, false, 900)
    const p = document.createElement('p')
    p.dataset.h = '900'
    text.append(p)
    w.kv.settle()
    stopAt(w, text, 600)
    const next = document.createElement('div')
    next.className = 'msg-body'
    next.dataset.h = '1200'
    text.replaceWith(next)
    w.kv.settle()
    w.fake.flushScroll()
    w.wait(1000)
    expect(w.top(next)).toBeCloseTo(-600, 0)
  })
  it('長い文の、読んでいる所より上が伸びたあとで、文が書きかわる：伸びたあとの場所のまま', () => {
    const { w, m } = longText(5, 900)
    const above = document.createElement('p')
    above.dataset.h = '300'
    w.text(m.id).prepend(above)
    w.kv.settle()
    stopAt(w, w.text(m.id), 600)
    above.dataset.h = '400' // 読んでいる段落は動かない＝文の始まりは 100px 上がる
    w.kv.settle()
    w.wait(1000)
    const before = w.top(w.text(m.id))
    expect(before).toBeCloseTo(-700, 0)
    w.text(m.id).remove()
    m.extra = 1400
    w.render()
    w.wait(1000)
    expect(w.top(w.text(m.id))).toBeCloseTo(before, 0)
  })

  // 続けて起きる順番：人が動かして止まる・頭が変わる出来事を混ぜ、毎回、読んでいる文が動かないことを見る。
  it.each(Array.from({ length: SEEDS }, (_, i) => i + SEED_FROM))('順番を混ぜる：種 %i', (seed) => {
    // 決まった並びの乱数（落ちた種を、そのまま流し直せるように）。
    let r = seed * 7919
    const rnd = (n: number) => {
      r = (r * 16807) % 2147483647
      return r % n
    }
    const kinds: Kind[] = ['same', 'other', 'day', 'tomb', 'tomb2']
    const w = make(kinds[seed % kinds.length])
    // 半分は、位置を整数に丸めるブラウザー（Firefox）の形。高さに端数を付けて、丸めの残りが積もらないかも見る。
    w.fake.setIntScroll(seed % 2 === 0)
    w.msgs.forEach((m, i) => { m.extra = (i % 5) * 0.3 })
    w.render()
    stopAt(w, older(w), 3)
    const names = ['E1', 'E2', 'E3', 'E4', 'E5', 'E7', 'E8', 'E10', 'E11', 'E12', 'E13', 'E14', 'E15', 'E16', 'E17', 'E19', 'E20', 'E21', 'card', 'card', 'keep', 'keep', 'move', 'move', 'move', 'top']
    const log: string[] = []
    let checked = 0
    let keptId: number | null = null // 保っている行（移った先・編集の行）
    let pushed = false // 保ち始めたあとで、中身が縮んで端に着いた（寄せられた所で覚え直しているかもしれない。Q-525）
    let drift = 0 // 人が動かしてから積もったずれ
    let base: number | null = null
    for (let step = 0; step < 24; step += 1) {
      const name = names[rnd(names.length)]
      if (['E1', 'E2', 'E10', 'E13', 'E19', 'E21'].includes(name) && w.msgs.length > 60) {
        continue // 行が増えすぎると、偽の枠の計りが遅くなる
      }
      log.push(name)
      if (name === 'move' || name === 'top') {
        w.scrollBy(name === 'top' ? -w.fake.fromTop() + 3 : rnd(600) - 300)
        w.wait(1000)
        drift = 0
        base = null
        keptId = null
        continue
      }
      if (name === 'keep') {
        // 見えている行の下のほうを、移った先として保つ。
        const at = w.msgs.filter((x) => x.deleted !== true && w.top(w.text(x.id)) > 0)[rnd(6)]
        if (at !== undefined) {
          w.kv.keepRow(at.id, 'center', 'press')
          w.fake.flushScroll()
          w.wait(1000)
          keptId = at.id
          pushed = false
        }
        drift = 0
        base = null
        continue
      }
      if (w.kv.following() || w.msgs.length < 8) {
        continue
      }
      // 前の出来事の枠の高さを戻してから、読んでいる文を決める。
      const keptTop = () => (w.msgs.some((x) => x.id === keptId) ? w.top(w.text(keptId as number)) : null)
      const keptTop0 = keptTop()
      w.fake.setClientHeight(FRAME)
      w.kv.settle()
      w.wait(1000)
      if (keptTop0 !== null && Math.abs((keptTop() as number) - keptTop0) > 1) {
        // 枠の高さを戻した時に端へ寄せられ、保っていた行が動いた：もう保っていない（Q-525）。
        keptId = null
        base = null
      }
      if (name === 'E17') {
        w.unreadBefore = idOf(w, 1)
        w.render()
        w.wait(1000)
      }
      const inView = w.msgs.filter((x) => w.bottom(w.text(x.id)) > 1) // 1px 未満しか見えていない行は、読んでいるとは言えない
      const seen = keptId === null ? inView : w.msgs.slice(w.msgs.findIndex((x) => x.id === keptId))
      const tops = new Map(seen.map((x) => [x.id, w.top(w.text(x.id))]))
      // 上の端に 1px だけ見えている行があれば、アプリが保つのはその行（その文が動いていなければよい）。
      const edge = keptId === null ? w.msgs.find((x) => w.bottom(w.text(x.id)) > 0 && w.bottom(w.text(x.id)) <= 1) : undefined
      const first = w.msgs.find((x) => w.bottom(w.text(x.id)) > 0) as Msg
      const firstTop = w.top(w.text(first.id))
      const height0 = w.fake.scrollHeight()
      const edgeTop = edge === undefined ? 0 : w.top(w.text(edge.id))
      const will = name === 'E14' ? firstReal(w) : null
      const li = will === null ? null : (w.text(will.id).closest('li') as Element)
      const spots = li === null ? [] : [li, li.querySelector('.msg-content') as Element]
      const spots0 = spots.map((x) => w.top(x))
      const cardRow = name === 'card' ? (w.msgs.find((x) => x.card) ?? w.msgs.find((x) => x.deleted !== true && nameInView(w, x))) : undefined
      if (name === 'card') {
        if (cardRow === undefined) {
          continue // 押せる名前が見えていない
        }
        if (!cardRow.card) {
          // 開いた時は、札を見せるために枠が動いてよい。動いたあとの場所を、次から見る。
          openCard(w, cardRow)
          w.wait(1000)
          drift = 0
          base = null
          continue
        }
        cardRow.card = false
        w.render()
      } else {
        EVENTS[name](w)
      }
      w.wait(1000)
      // 人が動かしていないのに「ついていく」にならない（V4。なると、隠していた新着を描いて既読にする）。
      expect(w.kv.following(), `ついていく ${log.join(' ')}`).toBe(false)
      // 出来事のあとも残っている、読んでいた一番上の文。札を開いた・閉じた時は、名前のほうを保つので、札の分は動いてよい。
      const kept = w.msgs.find((x) => tops.has(x.id) && x !== will) as Msg
      if (keptId !== null && !w.msgs.some((x) => x.id === keptId && x.deleted !== true)) {
        keptId = kept.id === keptId ? null : keptId
        base = null
      }
      let moved = w.top(w.text(kept.id)) - (tops.get(kept.id) as number)
      if (will !== null && tops.has(will.id) && will === seen[0]) {
        // 読んでいた文そのものが変わった：その行か、中身の上の端が動いていなければよい（どちらを保つかは、表の E14）。
        moved = [moved, ...spots.map((x, i) => w.top(x) - spots0[i])].reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a))
      }
      if (edge !== undefined && w.msgs.includes(edge) && Math.abs(w.top(w.text(edge.id)) - edgeTop) < 1.01) {
        moved = 0
      }
      if (pushed && w.msgs.includes(first) && Math.abs(w.top(w.text(first.id)) - firstTop) < 1.01) {
        moved = 0 // 端に寄せられたあとは、一番上に見えている行のほうを保っていてもよい
      }
      pushed ||= w.fake.scrollHeight() < height0 && (w.fake.fromTop() <= 1 || w.fake.fromBottom() <= 2)
      const card = kept === cardRow ? H.card : 0
      // 動いてよいのは、上へ動いて一番上の端に着いた時・下へ動いて一番下の端に着いた時だけ。
      const pinned = (moved < 0 && w.fake.fromTop() <= 1) || (moved > 0 && w.fake.fromBottom() <= 2)
      const ok = pinned || Math.abs(moved) < 1.01 || Math.abs(moved + card) < 1.01
      expect(ok, `${log.join(' ')}：${moved}px`).toBe(true)
      if (pinned && Math.abs(moved) > 1.01) {
        keptId = null // 端に寄せられた所で、覚え直している（Q-525）
      }
      if (Math.abs(moved) < 1.01) {
        checked += 1
        drift = base === kept.id ? drift + moved : 0
        base = kept.id
        expect(Math.abs(drift), `積もったずれ ${log.join(' ')}`).toBeLessThan(2)
      }
    }
    // 飛ばしてばかりで、何も見ていない種がないこと。
    expect(checked).toBeGreaterThanOrEqual(3)
  }, 30_000) // 1 つ 2 秒ほど。混んでいる時（CI・全部まとめて流す時）に、5 秒の時間切れで落ちないように
})
