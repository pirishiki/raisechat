import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WholeImage } from './components/WholeImage.tsx'
import { resetImageReadsForTest } from './lib/imageReads.ts'
import { SIZE, deliver, entry, installFakeObserver, type Entry } from './test/fakeImageReads.ts'

// 途中で切れた画像（L-179）：出す・外す・替える・読めた・切れた計測が届く・遅れて届く・もう一度、の順番を混ぜて、
// 不変条件 I1〜I5（場面の一覧）を毎回確かめる。
//
// 期待は、テストの中の台帳（どの読みがどの画像のものか）から決める（製品の条件式は写さない）：
//   - 画像を出すと、同じ場所の読んでいる途中の読みがあれば引きつぎ、なければ新しい読みを始める（本物のブラウザーの形）。
//   - 読みが終わる（全部届く・黙って切れる・onerror で切れる）と、その時に出ている画像に load / error が起きる。
//     計測は、load より前か、好きなだけあと（別の画像を出したあと）に届く。
//   - 「読めなかった」になるべきなのは、自分の読みが切れて、それが画面に分かった画像だけ
//     （error・幅 0 の load・大きさの見出しのある計測が、画像が出ている間に届いた）。ほかは 0 回。
//   - 種が奇数の回は Chrome の形：同じ場所を重ねて読むことがあり（B24）、切れたら必ず error。計測は、いつも load・error の前に届く。
//     偶数の回は Firefox の形：読みは 1 本を分け合い、切れても load が来る。

let clock = 1000
const tick = () => (clock += 10)

beforeEach(() => {
  installFakeObserver()
})

type Read = { id: number; url: string; start: number; done: boolean; cut: boolean; images: Set<Img>; visible: boolean; end: number; abandoned: boolean }
type Img = { id: number; slot: number; url: string; read: Read; broken: number; mustBreak: boolean; mounted: boolean; visible: boolean; loaded: boolean; sawCut: boolean }
type Slot = { key: number; url: string; keep: boolean; retry: number; base: number } | null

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
function Cell({ url, keep, onBroken }: { url: string; keep: boolean; onBroken: () => void }) {
  const [broken, setBroken] = useState(false)
  if (broken && !keep) {
    return <span>読めない</span>
  }
  return (
    <WholeImage
      src={url}
      alt="絵"
      onBroken={() => {
        setBroken(true)
        onBroken()
      }}
    />
  )
}

function run(seed: number, steps: number) {
  const random = rng(seed)
  const chrome = seed % 2 === 1
  let parallel = 0
  const pick = (n: number) => Math.floor(random() * n)
  const log: string[] = []
  const images: Img[] = []
  const reads: Read[] = []
  // 届くのを待っている計測（遅れて届く）。
  const pending: { what: string; e: Entry; read: Read | null }[] = []
  const slots: Slot[] = Array.from({ length: SLOTS }, () => null)
  let nextKey = 0

  const view = render(<></>)
  const draw = () =>
    view.rerender(
      <>
        {slots.map((s, i) => (
          <div key={i} data-slot={i}>
            {s !== null && <Cell key={s.key} url={s.url} keep={s.keep} onBroken={() => onBroken(s.key)} />}
          </div>
        ))}
      </>,
    )
  function onBroken(key: number) {
    const image = images.find((m) => m.id === key)
    if (image !== undefined) image.broken += 1
  }
  const element = (slot: number) => view.container.querySelector<HTMLImageElement>(`[data-slot="${slot}"] img`)
  const current = () => images.filter((m) => m.mounted)
  const widthOf = (m: Img, w: number) => {
    const el = element(m.slot)
    if (el !== null) Object.defineProperty(el, 'naturalWidth', { configurable: true, get: () => w })
    m.visible = w > 0
  }

  // 画像が消えたら台帳からも外す。
  function unmount(slot: number) {
    const m = current().find((x) => x.slot === slot)
    if (m === undefined) return
    m.mounted = false
    m.read.images.delete(m)
    if (m.read.images.size === 0 && !m.read.done) m.read.abandoned = true
  }
  function mount(slot: number, s: NonNullable<Slot>) {
    unmount(slot)
    tick()
    let read = reads.find((r) => r.url === s.url && !r.done)
    if (chrome && read !== undefined && random() < 0.5) {
      read = undefined
      parallel += 1
    }
    if (read === undefined) {
      read = { id: reads.length, url: s.url, start: clock, done: false, cut: false, images: new Set(), visible: false, end: 0, abandoned: false }
      reads.push(read)
    }
    read.abandoned = false
    const m: Img = { id: s.key, slot, url: s.url, read, broken: 0, mustBreak: false, mounted: true, visible: false, loaded: false, sawCut: false }
    images.push(m)
    read.images.add(m)
    slots[slot] = s
    act(draw)
    widthOf(m, read.visible ? 100 : 0)
    tick()
  }
  function deliverPending(index: number) {
    const [p] = pending.splice(index, 1)
    // 切れた計測（見出しあり・fetch でない）が届くと、その読みの画像は、load が来た時に（もう来ていれば今）読めなかったになる。
    const cutEntry = p.e.initiatorType !== 'fetch' && p.e.serverTiming.some((t) => t.name === 'size') && p.e.decodedBodySize > 0 && p.e.decodedBodySize < SIZE
    if (cutEntry && p.read !== null) {
      for (const m of p.read.images) {
        m.sawCut = true
        if (m.loaded) m.mustBreak = true
      }
    }
    deliver(p.e)
    tick()
  }
  function finish(read: Read, wanted: 'full' | 'cut' | 'error', withSize = false) {
    const how = chrome && wanted === 'cut' ? 'error' : wanted
    tick()
    read.done = true
    read.cut = how !== 'full'
    read.end = clock
    const sizeHeader = withSize || random() < 0.85 ? SIZE : null
    const got = how === 'full' ? (random() < 0.3 ? 0 : SIZE) : 1 + pick(SIZE - 1)
    const before = random() < 0.3 ? [{ name: 'cdn', duration: 5, description: '' }] : []
    // 黙って切れた WebP は、幅が 0 の load。全部届いた時と、ほかの切れ方は、絵が出る。
    const webp = how === 'cut' && random() < 0.2
    pending.push({
      what: `read${read.id} ${how} got=${got} size=${sizeHeader}`,
      e: entry(read.url, { got, size: sizeHeader, start: read.start, end: clock, type: random() < 0.2 ? 'other' : 'img', before }),
      read,
    })
    const early = random() < 0.6
    for (const m of read.images) widthOf(m, webp ? 0 : how === 'error' && !m.visible ? 0 : 100)
    if (chrome || (early && how !== 'error')) deliverPending(pending.length - 1)
    tick()
    for (const m of [...read.images]) {
      const el = element(m.slot)
      if (how === 'error') m.mustBreak = true
      if (webp) m.mustBreak = true
      if (how !== 'error') {
        m.loaded = true
        if (m.sawCut) m.mustBreak = true
      }
      // 先に読めなかったになって外された画像には、load も error も起きない。
      if (el !== null) {
        act(() => {
          if (how === 'error') fireEvent.error(el)
          else fireEvent.load(el)
        })
      }
    }
    tick()
  }

  const ops: [number, () => string][] = [
    // 出す・替える（場所は 3 つで、同じ場所が重なるようにする）。
    [5, () => {
      const slot = pick(SLOTS)
      const base = 10 + pick(3)
      const s = { key: nextKey++, url: `/api/attachments/${base}?user=1`, keep: random() < 0.3, retry: 0, base }
      mount(slot, s)
      return `mount slot${slot} ${base} key${s.key}${s.keep ? ' keep' : ''}`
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
    // もう一度（読めなかった画像を、&r=番号の新しい場所で）。
    [2, () => {
      const broken = current().filter((m) => m.broken > 0)
      if (broken.length === 0) return 'retry (なし)'
      const m = broken[pick(broken.length)]
      const old = slots[m.slot] as NonNullable<Slot>
      const retry = old.retry + 1
      mount(m.slot, { ...old, key: nextKey++, retry, url: `/api/attachments/${old.base}?user=1&r=${retry}` })
      return `retry slot${m.slot} r=${retry}`
    }],
    // 途中まで届いて、絵が少し見える。
    [2, () => {
      const running = reads.filter((r) => !r.done && r.images.size > 0 && !r.visible)
      if (running.length === 0) return 'partial (なし)'
      const r = running[pick(running.length)]
      r.visible = true
      for (const m of r.images) widthOf(m, 100)
      return `partial read${r.id}`
    }],
    // 読みが終わる（やめた読みの計測も、ここで出る）。
    [5, () => {
      const running = reads.filter((r) => !r.done)
      if (running.length === 0) return 'finish (なし)'
      const r = running[pick(running.length)]
      // やめた読み（画像がもうない）は、やめた形（切れた）で終わる。
      const how = r.abandoned ? 'cut' : (['full', 'cut', 'error'] as const)[pick(3)]
      finish(r, how)
      return `finish read${r.id} ${how}`
    }],
    // 遅れた計測が届く。
    [4, () => {
      if (pending.length === 0) return 'deliver (なし)'
      const i = pick(pending.length)
      const what = pending[i].what
      deliverPending(i)
      return `deliver ${what}`
    }],
    // 1 バイトの聞き直し（fetch の計測）。
    [1, () => {
      const list = current()
      if (list.length === 0) return 'probe (なし)'
      const m = list[pick(list.length)]
      tick()
      deliver(entry(m.url, { got: 1, start: m.read.start, end: clock, type: 'fetch' }))
      return `probe ${m.url}`
    }],
  ]
  const total = ops.reduce((sum, [w]) => sum + w, 0)

  function check(step: number) {
    for (const m of images) {
      const where = () => `seed=${seed} step=${step} key${m.id}（${m.url}・read${m.read.id}）\n手順:\n${log.join('\n')}`
      // I3：知らせは 1 回まで。
      if (m.broken > 1) throw new Error(`I3 知らせが ${m.broken} 回 ${where()}`)
      // I1・I4：切れたと分かるはずのない画像（全部届いた・前の回の読み）を、読めなかったにしない。
      if (!m.mustBreak && m.broken !== 0) throw new Error(`I1/I4 読めなかったになった ${where()}`)
      // I2：切れたと分かった画像は、読めなかったになる（絵として残さない）。
      if (m.mustBreak && m.broken !== 1) throw new Error(`I2 切れたのに知らせがない ${where()}`)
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
  for (const r of reads.filter((x) => !x.done)) finish(r, r.abandoned ? 'cut' : 'full')
  while (pending.length > 0) deliverPending(pick(pending.length))
  check(steps)

  // I5：全部外すと名簿は空。長く使ったあとも、新しい画像の切れに気づく。
  for (let slot = 0; slot < SLOTS; slot += 1) {
    unmount(slot)
    slots[slot] = null
  }
  act(draw)
  const left = resetImageReadsForTest()
  if (left !== 0) throw new Error(`I5 名簿に ${left} 個残った seed=${seed}\n${log.join('\n')}`)
  const s = { key: nextKey++, url: '/api/attachments/99?user=1', keep: true, retry: 0, base: 99 }
  mount(0, s)
  const m = images[images.length - 1]
  m.read.visible = true
  widthOf(m, 100)
  // 見出しがないと気づけないので、最後の読みには必ず付ける。
  finish(m.read, 'cut', true)
  while (pending.length > 0) deliverPending(0)
  if (!m.mustBreak) throw new Error(`最後の切れた画像が、台帳で読めなかったになっていない seed=${seed}`)
  check(steps + 1)
  return { parallel, images: images.length, broken: images.filter((x) => x.broken > 0).length }
}

describe('順番を混ぜる（I1〜I5）', () => {
  it('種 1〜60 × 50 手：どの順でも不変条件が守られる', () => {
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    let images = 0
    let broken = 0
    let parallel = 0
    for (let seed = 1; seed <= 60; seed += 1) {
      const result = run(seed, 50)
      images += result.images
      broken += result.broken
      parallel += result.parallel
      cleanup()
    }
    // 混ぜ方が偏って、切れる場面が 1 つも起きない、を防ぐ。
    expect(images).toBeGreaterThan(500)
    expect(broken).toBeGreaterThan(100)
    expect(parallel).toBeGreaterThan(20)
    expect(images - broken).toBeGreaterThan(100)
  }, 20000)
})
