import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WholeImage } from './components/WholeImage.tsx'
import { resetImageReadsForTest } from './lib/imageReads.ts'
import { SIZE, deliver, entry, installFakeObserver } from './test/fakeImageReads.ts'

// 途中で切れた画像（L-179）：出す・外す・替える・画面に入る・通信の側で終わる・画面に知らせが届く・もう一度、の順番を混ぜて、
// 不変条件 I1〜I5（場面の一覧）を毎回確かめる。
//
// 期待は、テストの中の台帳（どの読みがどの画像のものか）から決める（製品の条件式は写さない）：
//   - 画像を出すと、同じ場所の読みがあれば引きつぎ、なければ新しい読みを始める。画面の外の画像は、画面に入るまで読まない。
//   - 読みは、まず通信の側で終わる（全部届く・黙って切れる・onerror で切れる）。画面の処理がふさがっていると、知らせはあとで届く。
//     その間に出た同じ画像は、終わった読みを分け合うことがある（B25）。
//   - 知らせは、計測 → load / error の順に届く（本物の 3 つのブラウザーで 225 枚とも、この順）。計測と load は別の手で、
//     その間に、新しい画像が出る（B32。もう知らせの届いた読みは引きつがず、新しく読む）・重なって動いた別の読みの計測が届く（B24）
//     ことがある。先の読みが終わったあとに始まった読みの計測は、先の画像の load より前には届かない
//     （本物の 3 つのブラウザーで、画面をふさいでこの順番をねらっても 0 回。場面の一覧の「前提の事実」）。
//   - 「読めなかった」になるべきなのは、自分の読みが切れて、それが画面に分かった画像だけ
//     （error・幅 0 の load・大きさの見出しのある計測）。ほかは 0 回。
//   - 種が奇数の回は Chrome の形：同じ場所を重ねて読むことがあり（B24）、切れたら必ず error。
//     偶数の回は Firefox の形：読みは 1 本を分け合い、切れても load が来る。
//   - 替える時、新しい絵が読めるまで前の絵が残る。画像はいつも、枠の中のいちばん後ろの <img>。

let clock = 1000
const tick = () => (clock += 10)

beforeEach(() => {
  installFakeObserver()
})

type How = 'full' | 'cut' | 'error'
// how：通信の側で終わった形（まだなら null）。done：画面に計測が届いた。signal：計測のあとの load / error を届ける手（届けたら null）。
type Read = { id: number; url: string; start: number; how: How | null; end: number; done: boolean; signal: (() => void) | null; images: Set<Img>; visible: boolean }
type Img = { id: number; slot: number; url: string; read: Read | null; broken: number; ready: number; mustBreak: boolean; mustShow: boolean; mounted: boolean; kept: boolean }
type Slot = { key: number; cell: number; url: string; keep: boolean; retry: number; base: number } | null

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SLOTS = 3

// 本物の置き場所と同じく、知らせを受けたら <img> を外す（keep の枠は残して、知らせが重ならないことを見る）。
function Cell({ url, keep, onBroken, onReady }: { url: string; keep: boolean; onBroken: () => void; onReady: () => void }) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)
  if (brokenUrl === url && !keep) {
    return <span>読めない</span>
  }
  return (
    <WholeImage
      src={url}
      alt="絵"
      onReady={onReady}
      onBroken={() => {
        setBrokenUrl(url)
        onBroken()
      }}
    />
  )
}

function run(seed: number, steps: number) {
  const random = rng(seed)
  const chrome = seed % 2 === 1
  let parallel = 0
  // 通信の側では終わっていて、知らせがまだの読みを引きついだ数・画面の外の画像が画面に入った数・前の絵を残して替えた数。
  let joinedLate = 0
  let entered = 0
  let swapped = 0
  let back = 0
  // 計測と load の間に、同じ場所の別の計測が届いた数・同じ場所の画像が出た数。
  let between = 0
  let bornBetween = 0
  // 部品ごとの、最後に読めた画像の場所。
  const shown = new Map<number, string>()
  // 部品ごとの、最後に読めなかった画像の場所（アバターと同じく、部品がそのままなら、同じ場所へ戻しても読み直さない）。
  const failed = new Map<number, string>()
  const pick = (n: number) => Math.floor(random() * n)
  const log: string[] = []
  const images: Img[] = []
  const reads: Read[] = []
  const slots: Slot[] = Array.from({ length: SLOTS }, () => null)
  let nextKey = 0

  const view = render(<></>)
  const draw = () =>
    view.rerender(
      <>
        {slots.map((s, i) => (
          <div key={i} data-slot={i}>
            {s !== null && <Cell key={s.cell} url={s.url} keep={s.keep} onBroken={() => count(s.key, 'broken')} onReady={() => count(s.key, 'ready')} />}
          </div>
        ))}
      </>,
    )
  function count(key: number, what: 'broken' | 'ready') {
    const image = images.find((m) => m.id === key)
    if (image !== undefined) image[what] += 1
  }
  const element = (slot: number) => [...view.container.querySelectorAll<HTMLImageElement>(`[data-slot="${slot}"] img`)].at(-1) ?? null
  const current = () => images.filter((m) => m.mounted)
  const widthOf = (m: Img, w: number) => {
    const el = element(m.slot)
    if (el !== null) Object.defineProperty(el, 'naturalWidth', { configurable: true, get: () => w })
  }

  // 画像が消えたら台帳からも外す。
  function unmount(slot: number) {
    const m = current().find((x) => x.slot === slot)
    if (m === undefined) return
    m.mounted = false
    m.read?.images.delete(m)
    // 読めなくて外れた部品は、残していた絵も捨てる（同じ部品へ戻しても、作り直しになる）。
    if (m.broken > 0 && !(slots[slot] as NonNullable<Slot>).keep) shown.delete((slots[slot] as NonNullable<Slot>).cell)
  }
  // 読み始める：同じ場所の、知らせがまだの読みを引きつぐか、新しく始める。
  function startRead(m: Img) {
    let read = reads.findLast((r) => r.url === m.url && !r.done)
    if (read !== undefined && read.how !== null && random() < 0.3) {
      // 終わった読みを引きつがず、自分で読み始める形もある。
      read = undefined
    }
    if (chrome && read !== undefined && random() < 0.5) {
      read = undefined
      parallel += 1
    }
    if (read === undefined) {
      read = { id: reads.length, url: m.url, start: clock, how: null, end: 0, done: false, signal: null, images: new Set(), visible: false }
      reads.push(read)
    } else if (read.how !== null) {
      joinedLate += 1
    }
    m.read = read
    read.images.add(m)
    widthOf(m, read.visible ? 100 : 0)
  }
  function mount(slot: number, s: NonNullable<Slot>, lazy = false) {
    unmount(slot)
    tick()
    // 替えた画像が読めないうちに、残してあった前の画像へ戻す：その絵がそのまま出る（読み直さず、合図も来ない）。
    const kept = shown.get(s.cell) === s.url
    if (kept) back += 1
    const m: Img = { id: s.key, slot, url: s.url, read: null, broken: 0, ready: 0, mustBreak: false, mustShow: false, mounted: true, kept }
    images.push(m)
    slots[slot] = s
    if (reads.some((r) => r.url === s.url && r.signal !== null)) bornBetween += 1
    act(draw)
    if (!lazy && !kept) startRead(m)
    tick()
  }
  // 通信の側で終わる（画面はまだ知らない）。
  function endRead(read: Read, wanted: How) {
    tick()
    read.how = chrome && wanted === 'cut' ? 'error' : wanted
    read.end = clock
    tick()
  }
  // 画面に計測が届く。load / error は、signal で別に届ける。
  function notify(read: Read, withSize = false) {
    const how = read.how as How
    tick()
    read.done = true
    const sizeHeader = withSize || random() < 0.85 ? SIZE : null
    const got = how === 'full' ? (random() < 0.3 ? 0 : SIZE) : 1 + pick(SIZE - 1)
    const before = random() < 0.3 ? [{ name: 'cdn', duration: 5, description: '' }] : []
    // 黙って切れた WebP は、幅が 0 の load。全部届いた時と、ほかの切れ方は、絵が出る。
    const webp = how === 'cut' && random() < 0.2
    for (const m of read.images) widthOf(m, webp || how === 'error' ? 0 : 100)
    if (reads.some((r) => r.url === read.url && r.signal !== null)) between += 1
    deliver(entry(read.url, { got, size: sizeHeader, start: read.start, end: read.end, type: random() < 0.2 ? 'other' : 'img', before }))
    read.signal = () => {
      read.signal = null
      for (const m of [...read.images]) {
        if (how === 'error' || webp || (how === 'cut' && sizeHeader !== null)) {
          m.mustBreak = true
          failed.set((slots[m.slot] as NonNullable<Slot>).cell, m.url)
        } else {
          m.mustShow = true
          shown.set((slots[m.slot] as NonNullable<Slot>).cell, m.url)
        }
        const el = element(m.slot)
        if (el === null) throw new Error(`台帳の画像が画面にない seed=${seed} key${m.id} broken=${m.broken} read${read.id}\n${log.join('\n')}`)
        act(() => {
          if (how === 'error') fireEvent.error(el)
          else fireEvent.load(el)
        })
      }
      tick()
    }
    tick()
  }

  const ops: [number, () => string][] = [
    // 出す・替える（場所は 3 つで、同じ場所が重なるようにする）。
    [5, () => {
      const slot = pick(SLOTS)
      const base = 10 + pick(3)
      const old = slots[slot]
      const key = nextKey++
      // 替えた画像が読めないうちに、残してある前の画像へ戻す形も、よく起きるようにする。
      const before = old === null ? undefined : shown.get(old.cell)
      const goBack = before !== undefined && before !== old?.url && random() < 0.8
      const url = goBack ? before : `/api/attachments/${base}?user=1`
      // 同じ部品のまま場所だけを替える（アバターが替わる形）か、部品ごと替える。場所が同じ時と、読めなかった場所へ戻す時は、部品ごと。
      const swap = old !== null && old.url !== url && failed.get(old.cell) !== url && (goBack || random() < 0.6)
      const lazy = random() < 0.25
      if (swap && current().some((m) => m.slot === slot && m.ready > 0)) swapped += 1
      mount(slot, { key, cell: swap ? old.cell : key, url, keep: random() < 0.3, retry: 0, base }, lazy)
      return `mount slot${slot} ${base} key${key}${swap ? ' swap' : ''}${lazy ? ' lazy' : ''}`
    }],
    // 外す。
    [2, () => {
      const slot = pick(SLOTS)
      tick()
      unmount(slot)
      slots[slot] = null
      act(draw)
      return `unmount slot${slot}`
    }],
    // 画面の外の画像が、画面に入る。
    [3, () => {
      const waiting = current().filter((m) => m.read === null && !m.kept)
      if (waiting.length === 0) return 'enter (なし)'
      const m = waiting[pick(waiting.length)]
      tick()
      startRead(m)
      entered += 1
      tick()
      return `enter slot${m.slot} read${m.read?.id}`
    }],
    // もう一度（読めなかった画像を、&r=番号の新しい場所で）。
    [2, () => {
      const broken = current().filter((m) => m.broken > 0)
      if (broken.length === 0) return 'retry (なし)'
      const m = broken[pick(broken.length)]
      const old = slots[m.slot] as NonNullable<Slot>
      const retry = old.retry + 1
      const key = nextKey++
      mount(m.slot, { ...old, key, cell: key, retry, url: `/api/attachments/${old.base}?user=1&r=${retry}` })
      return `retry slot${m.slot} r=${retry}`
    }],
    // 途中まで届いて、絵が少し見える。
    [2, () => {
      const running = reads.filter((r) => r.how === null && r.images.size > 0 && !r.visible)
      if (running.length === 0) return 'partial (なし)'
      const r = running[pick(running.length)]
      r.visible = true
      for (const m of r.images) widthOf(m, 100)
      return `partial read${r.id}`
    }],
    // 通信の側で終わる。やめた読み（画像がもうない）は、やめた形（切れた）で終わる。
    [5, () => {
      const running = reads.filter((r) => r.how === null && !reads.some((o) => o.url === r.url && o.signal !== null && r.start >= o.end))
      if (running.length === 0) return 'end (なし)'
      const r = running[pick(running.length)]
      endRead(r, r.images.size === 0 ? 'cut' : (['full', 'cut', 'error'] as const)[pick(3)])
      return `end read${r.id} ${r.how}`
    }],
    // 計測のあとの load / error が届く。同じ場所では、計測の届いた順。
    [8, () => {
      const waiting = reads.filter((r) => r.signal !== null)
      const first = waiting.filter((r) => !waiting.some((o) => o.url === r.url && o.end < r.end))
      if (first.length === 0) return 'signal (なし)'
      const r = first[pick(first.length)]
      r.signal?.()
      return `signal read${r.id}`
    }],
    // 画面に計測が届く。同じ場所の計測は、終わった順に届く（本物で、2 本以上あった 152 回とも）。ほかの場所とは前後する。
    [6, () => {
      const blocked = (r: Read) => reads.some((o) => o.url === r.url && o.signal !== null && r.start >= o.end)
      const waiting = reads.filter((r) => r.how !== null && !r.done && !blocked(r))
      const ended = waiting.filter((r) => !waiting.some((o) => o.url === r.url && o.end < r.end))
      if (ended.length === 0) return 'notify (なし)'
      const r = ended[pick(ended.length)]
      notify(r)
      return `notify read${r.id}`
    }],
    // 1 バイトの聞き直し（fetch の計測）。
    [1, () => {
      const list = current()
      if (list.length === 0) return 'probe (なし)'
      const m = list[pick(list.length)]
      tick()
      deliver(entry(m.url, { got: 1, start: clock - 5, end: clock, type: 'fetch' }))
      return `probe ${m.url}`
    }],
  ]
  const total = ops.reduce((sum, [w]) => sum + w, 0)

  function check(step: number) {
    for (const m of images) {
      const where = () => `seed=${seed} step=${step} key${m.id}（${m.url}・read${m.read?.id}）\n手順:\n${log.join('\n')}`
      // I3：知らせは 1 回まで。
      if (m.broken > 1) throw new Error(`I3 知らせが ${m.broken} 回 ${where()}`)
      // I1・I4：切れたと分かるはずのない画像（全部届いた・前の回の読み）を、読めなかったにしない。
      if (!m.mustBreak && m.broken !== 0) throw new Error(`I1/I4 読めなかったになった ${where()}`)
      // I2：切れたと分かった画像は、読めなかったになる（絵として残さない）。
      if (m.mustBreak && m.broken !== 1) throw new Error(`I2 切れたのに知らせがない ${where()}`)
      // 読めたの知らせは、絵が出た時に 1 回だけ。読めなかった画像には来ない。
      if (m.kept && m.mounted && element(m.slot)?.getAttribute('src') !== m.url) throw new Error(`残した絵が出ていない ${where()}`)
      if (m.ready !== (m.mustShow ? 1 : 0)) throw new Error(`読めたの知らせが ${m.ready} 回 ${where()}`)
    }
  }

  for (let step = 0; step < steps; step += 1) {
    let r = random() * total
    const op = ops.find(([w]) => (r -= w) < 0) ?? ops[0]
    log.push(`${step}: …`)
    log[step] = `${step}: ${op[1]()}`
    check(step)
  }
  // 残った読みと計測を全部終わらせて、もう一度確かめる。
  for (const r of reads.filter((x) => x.signal !== null).sort((a, b) => a.end - b.end)) r.signal?.()
  for (const r of reads.filter((x) => x.how === null)) endRead(r, r.images.size === 0 ? 'cut' : 'full')
  for (const r of reads.filter((x) => !x.done).sort((a, b) => a.end - b.end)) {
    notify(r)
    r.signal?.()
  }
  check(steps)

  // I5：全部外すと名簿は空。長く使ったあとも、新しい画像の切れに気づく。
  for (let slot = 0; slot < SLOTS; slot += 1) {
    unmount(slot)
    slots[slot] = null
  }
  act(draw)
  const left = resetImageReadsForTest()
  if (left !== 0) throw new Error(`I5 名簿に ${left} 個残った seed=${seed}\n${log.join('\n')}`)
  const key = nextKey++
  mount(0, { key, cell: key, url: '/api/attachments/99?user=1', keep: true, retry: 0, base: 99 })
  const m = images[images.length - 1]
  const last = m.read as Read
  // 見出しがないと気づけないので、最後の読みには必ず付ける。
  endRead(last, 'cut')
  notify(last, true)
  last.signal?.()
  if (!m.mustBreak) throw new Error(`最後の切れた画像が、台帳で読めなかったになっていない seed=${seed}`)
  check(steps + 1)
  return { parallel, joinedLate, entered, swapped, back, between, bornBetween, images: images.length, broken: images.filter((x) => x.broken > 0).length }
}

describe('順番を混ぜる（I1〜I5）', () => {
  it('種 1〜200 × 100 手：どの順でも不変条件が守られる', () => {
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    let images = 0
    let broken = 0
    let parallel = 0
    let joinedLate = 0
    let entered = 0
    let swapped = 0
    let back = 0
    let between = 0
    let bornBetween = 0
    for (let seed = 1; seed <= 200; seed += 1) {
      const result = run(seed, 100)
      images += result.images
      broken += result.broken
      parallel += result.parallel
      joinedLate += result.joinedLate
      entered += result.entered
      swapped += result.swapped
      back += result.back
      between += result.between
      bornBetween += result.bornBetween
      cleanup()
    }
    // 混ぜ方が偏って、切れる場面が 1 つも起きない、を防ぐ。
    expect(images).toBeGreaterThan(500)
    expect(broken).toBeGreaterThan(100)
    expect(parallel).toBeGreaterThan(20)
    expect(joinedLate).toBeGreaterThan(50)
    expect(entered).toBeGreaterThan(50)
    expect(swapped).toBeGreaterThan(30)
    expect(back).toBeGreaterThan(15)
    expect(between).toBeGreaterThan(20)
    expect(bornBetween).toBeGreaterThan(50)
    expect(images - broken).toBeGreaterThan(100)
  }, 20000)
})
