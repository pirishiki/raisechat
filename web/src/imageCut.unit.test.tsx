import { act, fireEvent, render } from '@testing-library/react'
import { useLayoutEffect, useState, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WholeImage } from './components/WholeImage.tsx'
import { resetImageReadsForTest } from './lib/imageReads.ts'
import { FakeObserver, SIZE, deliver, entry, installFakeObserver, observers, type Entry } from './test/fakeImageReads.ts'

// 途中で切れた画像（L-179）：画像の部品 1 つを、偽の計測で確かめる。
// 根拠は場面の一覧（matrix-image-cut.md）の決まり K1〜K7・「状態 × 出来事」「切れ方・届き方」の表だけ。
// テストの名前の頭は、表のマス（E2/S3）か行（B12）の記号。
// jsdom で意味のないもの（圧縮・画像の形式・写し・読み込み直し）のうち、部品の振る舞いに差が出ないものは書いていない。
// 時刻は、performance.now() を自分で進める時計にする（時間で待たない）。

let clock = 1000
const tick = () => (clock += 10)

beforeEach(() => {
  clock = 1000
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  installFakeObserver()
})

type Seen = { broken: number; ready: number }

const count = (s: Seen, key: keyof Seen) => {
  s[key] += 1
}

function Pic({ src, seen, alt = '絵' }: { src: string; seen: Seen; alt?: string }) {
  return <WholeImage src={src} alt={alt} onReady={() => count(seen, 'ready')} onBroken={() => count(seen, 'broken')} />
}

const seen = (): Seen => ({ broken: 0, ready: 0 })

// 画像 1 つを出す。部品は、知らせのあとも <img> を残す（知らせが 2 回来ないことを見るため）。
function show(src = '/api/attachments/10?user=1') {
  const s = seen()
  const mounted = tick()
  const view = render(<Pic src={src} seen={s} />)
  tick()
  const img = () => view.container.querySelector('img') as HTMLImageElement
  return { s, view, img, src, mounted }
}

function width(img: HTMLImageElement, w: number) {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => w })
}
function load(img: HTMLImageElement) {
  tick()
  act(() => {
    fireEvent.load(img)
  })
  tick()
}
function fail(img: HTMLImageElement) {
  tick()
  act(() => {
    fireEvent.error(img)
  })
  tick()
}
// 今終わった読みの計測（切れた：got が少ない）。start は読みが始まった時刻（ふつうは画像を出した時）。
function read(src: string, got: number, o: { start: number; size?: number | null; type?: string; before?: Entry['serverTiming']; end?: number }) {
  tick()
  deliver(entry(src, { got, start: o.start, end: o.end ?? clock, size: o.size, type: o.type, before: o.before }))
  tick()
}

describe('状態 × 出来事（matrix の段 3）', () => {
  it('E1/S2 全部届く → 絵（知らせは来ない）', () => {
    const a = show()
    read(a.src, SIZE, { start: a.mounted })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E1/S1 まだ頼んでいない（幅 0）間は何も起きず、画面に入って全部届けば絵', () => {
    const a = show()
    width(a.img(), 0)
    expect(a.s.broken).toBe(0)
    width(a.img(), 100)
    read(a.src, SIZE, { start: tick() })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E2/S1 画面に入ったら読み、切れる → 失敗が 1 回', () => {
    const a = show()
    width(a.img(), 0)
    const start = tick()
    width(a.img(), 100)
    read(a.src, 500, { start })
    load(a.img())
    expect(a.s.broken).toBe(1)
    expect(a.s.ready).toBe(0)
  })

  it('E2/S2 読んでいる途中で切れる（計測 → onload の順）→ 失敗が 1 回、読めた扱いにしない', () => {
    const a = show()
    read(a.src, 500, { start: a.mounted })
    // 決めるのは onload の時（K3）。
    expect(a.s.broken).toBe(0)
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('E2/S3 決めるのは onload の時の 1 回だけ：そのあとに「切れた」が届いても（onload より前に終わった読みでも）、絵のまま', () => {
    const a = show()
    const end = tick()
    load(a.img())
    expect(a.s.ready).toBe(1)
    read(a.src, 500, { start: a.mounted, end })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E3/S1 画面に入ったら頼み、断られる（onerror）→ 失敗', () => {
    const a = show()
    width(a.img(), 0)
    fail(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('E3/S2 読んでいる途中で断られる（onerror）→ 失敗が 1 回', () => {
    const a = show()
    fail(a.img())
    fail(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('E4/S1 まだ頼んでいない画像（幅 0）は、同じ場所の別の読みの「切れた」で失敗にしない', () => {
    const a = show()
    width(a.img(), 0)
    read(a.src, 500, { start: tick() })
    expect(a.s.broken).toBe(0)
    // 画面に入ったら読み直して絵。
    width(a.img(), 100)
    read(a.src, SIZE, { start: tick() })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E4/S2 同じ読みを分け合っている 2 つは、両方とも失敗が 1 回ずつ', () => {
    const src = '/api/attachments/10?user=1'
    const a = show(src)
    const b = show(src)
    read(src, 500, { start: a.mounted })
    load(a.img())
    load(b.img())
    expect(a.s.broken).toBe(1)
    expect(b.s.broken).toBe(1)
  })

  it('E4/S3 読み終えた画像は、あとから始まった別の読みが切れても、そのまま', () => {
    const a = show()
    read(a.src, SIZE, { start: a.mounted })
    load(a.img())
    read(a.src, 500, { start: tick() })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E4/S4 読めなかった画像に、別の読みの「切れた」が来ても、知らせは増えない', () => {
    const a = show()
    fail(a.img())
    read(a.src, 500, { start: a.mounted })
    expect(a.s.broken).toBe(1)
  })

  it('E5/S1 1 バイトの聞き直し（fetch の計測）は見ない：まだ頼んでいない', () => {
    const a = show()
    width(a.img(), 0)
    read(a.src, 1, { start: a.mounted, type: 'fetch' })
    width(a.img(), 100)
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E5/S2 1 バイトの聞き直し（fetch）が届いても、読んでいる途中の画像はそのまま。全部届いたら絵', () => {
    const a = show()
    read(a.src, SIZE, { start: a.mounted })
    // 聞き直しは、全部届いた計測のあとに始まって終わる（fetch を数えると、最後の読みが「切れた」になる）。
    read(a.src, 1, { start: tick(), type: 'fetch' })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E5/S3 読み終えた画像は、fetch の計測でそのまま', () => {
    const a = show()
    const end = tick()
    load(a.img())
    read(a.src, 1, { start: a.mounted, end, type: 'fetch' })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E5/S4 読めなかった画像に fetch の計測が来ても、知らせは増えない', () => {
    const a = show()
    fail(a.img())
    read(a.src, 1, { start: a.mounted, type: 'fetch' })
    expect(a.s.broken).toBe(1)
  })

  for (const state of ['S1', 'S2', 'S3', 'S4'] as const) {
    it(`E6/${state} 別の画像に替わる → 新しい画像は別の <img> で絵。やめた読みの計測は受け取らない${state === 'S3' ? '。新しい絵が読めるまで、前の絵を残す' : ''}`, () => {
      const s1 = seen()
      const s2 = seen()
      const first = '/api/attachments/10?user=1'
      const second = '/api/attachments/11?user=1'
      const mounted = tick()
      const view = render(<Pic src={first} seen={s1} />)
      const old = view.container.querySelector('img') as HTMLImageElement
      if (state === 'S1') width(old, 0)
      if (state === 'S3') load(old)
      if (state === 'S4') fail(old)
      tick()
      view.rerender(<Pic src={second} seen={s2} />)
      const all = [...view.container.querySelectorAll('img')]
      const next = all.at(-1) as HTMLImageElement
      expect(next).not.toBe(old)
      expect(next.getAttribute('src')).toBe(second)
      // 読み終えて出ていた絵だけを残す（読んでいる途中・読めなかった画像は残さない）。残す間、新しいほうは隠す。
      expect(all.slice(0, -1)).toEqual(state === 'S3' ? [old] : [])
      if (state === 'S3') {
        expect(old).toBeVisible()
        expect(next).not.toBeVisible()
      }
      // やめた読み（古い場所）の計測が、あとから届く。前の絵の合図も、新しい画像の知らせにしない。
      read(first, 100, { start: mounted })
      if (state === 'S3') {
        fail(old)
        load(old)
        expect(s2).toEqual({ broken: 0, ready: 0 })
      }
      load(next)
      expect([...view.container.querySelectorAll('img')]).toEqual([next])
      expect(next).toBeVisible()
      expect(s2).toEqual({ broken: 0, ready: 1 })
      expect(s1.broken).toBe(state === 'S4' ? 1 : 0)
    })
  }

  it('E6/S3 画面の外の画像（lazy）を替える時も、隠している新しい画像を読み始める（lazy のままだと、隠れた画像は読まれない）', () => {
    const pic = (src: string) => <WholeImage src={src} alt="絵" loading="lazy" onBroken={() => {}} />
    const view = render(pic('/api/attachments/10?user=1'))
    const images = () => [...view.container.querySelectorAll('img')]
    load(images()[0])
    view.rerender(pic('/api/attachments/11?user=1'))
    expect(images().map((i) => i.getAttribute('loading'))).toEqual(['lazy', 'eager'])
    load(images()[1])
    expect(images()).toHaveLength(1)
    expect(images()[0]).toBeVisible()
  })

  for (const state of ['S1', 'S2', 'S3', 'S4'] as const) {
    it(`E7/${state} 外されたあとは、切れた計測が届いても何も知らせない。名簿に残らない`, () => {
      const a = show()
      const img = a.img()
      if (state === 'S1') width(img, 0)
      if (state === 'S3') load(img)
      if (state === 'S4') fail(img)
      const before = a.s.broken
      tick()
      a.view.unmount()
      expect(resetImageReadsForTest()).toBe(0)
      read(a.src, 500, { start: a.mounted })
      expect(a.s.broken).toBe(before)
    })
  }

  it('E8/S1 まだ頼んでいない画像のそばに同じ画像がもう 1 つ出る → ほかは絵、自分はそのまま', () => {
    const a = show()
    width(a.img(), 0)
    const b = show(a.src)
    read(a.src, SIZE, { start: b.mounted })
    load(b.img())
    expect(b.s).toEqual({ broken: 0, ready: 1 })
    // 画面に入ったら、自分も絵。
    width(a.img(), 100)
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  for (const state of ['S2', 'S3'] as const) {
    it(`E8/${state} 同じ画像がほかにも出て、全部届く → 両方とも絵`, () => {
      const a = show()
      if (state === 'S3') load(a.img())
      const b = show(a.src)
      read(a.src, SIZE, { start: a.mounted })
      if (state === 'S2') load(a.img())
      load(b.img())
      expect(a.s).toEqual({ broken: 0, ready: 1 })
      expect(b.s).toEqual({ broken: 0, ready: 1 })
    })
  }

  it('E8/S4 読めなかった画像のあとに同じ画像が出たら、新しいほうは読み直して絵（前の「切れた」を覚えない）', () => {
    const a = show()
    read(a.src, 500, { start: a.mounted })
    load(a.img())
    const b = show(a.src)
    load(b.img())
    expect(a.s.broken).toBe(1)
    expect(b.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E9/S4 「もう一度」（新しい場所 &r=1）で読み直す → 前の回の「切れた」が遅れて届いても絵（I4）', () => {
    const src = '/api/attachments/10?user=1'
    const s1 = seen()
    const s2 = seen()
    const mounted = tick()
    const view = render(<Pic key="a" src={src} seen={s1} />)
    read(src, 500, { start: mounted })
    load(view.container.querySelector('img') as HTMLImageElement)
    expect(s1.broken).toBe(1)
    const end = clock
    tick()
    view.rerender(<Pic key="b" src={`${src}&r=1`} seen={s2} />)
    const next = view.container.querySelector('img') as HTMLImageElement
    read(src, 500, { start: mounted, end })
    load(next)
    expect(s2).toEqual({ broken: 0, ready: 1 })
  })

  it('E10/S1 写しから出る（304 で量が 0）→ 絵', () => {
    const a = show()
    width(a.img(), 0)
    width(a.img(), 100)
    read(a.src, 0, { start: tick() })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('E10/S2 304 の計測（量が 0、または全部の量）でも絵', () => {
    const a = show()
    read(a.src, 0, { start: a.mounted })
    read(a.src, SIZE, { start: a.mounted })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })
})

describe('切れ方・届き方（matrix の段 3）', () => {
  const cut = (got: number, extra: Partial<Parameters<typeof read>[2]> = {}) => {
    const a = show()
    read(a.src, got, { start: a.mounted, ...extra })
    load(a.img())
    return a.s
  }

  it('B1 半分で切れる（PNG・JPEG・GIF・動く GIF は、部品からは同じ：B2・B21・B22）→ 失敗', () => {
    expect(cut(SIZE / 2)).toEqual({ broken: 1, ready: 0 })
  })

  it('B3 WebP が切れる：計測の時は幅 0、onload も幅 0 → 失敗が 1 回', () => {
    const a = show()
    width(a.img(), 0)
    read(a.src, 500, { start: a.mounted })
    expect(a.s.broken).toBe(0)
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('B3 幅 0 の onload は、計測がなくても失敗', () => {
    const a = show()
    width(a.img(), 0)
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('B4 最後の 1 バイトだけ欠ける（大きさ−1）→ 失敗', () => {
    expect(cut(SIZE - 1).broken).toBe(1)
  })

  it('境目：量がちょうど大きさ → 絵', () => {
    expect(cut(SIZE)).toEqual({ broken: 0, ready: 1 })
  })

  it('境目：量が大きさより多い → 絵（切れたのは「少ない」時だけ）', () => {
    expect(cut(SIZE + 1)).toEqual({ broken: 0, ready: 1 })
  })

  it('境目：量 1（0 より多く少ない）→ 失敗', () => {
    expect(cut(1).broken).toBe(1)
  })

  it('B5 はじめの 100 バイトで切れる → 失敗', () => {
    expect(cut(100).broken).toBe(1)
  })

  it('B6 中身が 0 で切れる（量 0）：幅は 0 のままなので、onload でも onerror でも失敗', () => {
    const a = show()
    width(a.img(), 0)
    read(a.src, 0, { start: a.mounted })
    load(a.img())
    expect(a.s.broken).toBe(1)
    const b = show('/api/attachments/11?user=1')
    width(b.img(), 0)
    read(b.src, 0, { start: b.mounted })
    fail(b.img())
    expect(b.s.broken).toBe(1)
  })

  it('K6 量 0 で絵が出ている（304 など）→ 絵（分からないのに失敗と言わない）', () => {
    expect(cut(0)).toEqual({ broken: 0, ready: 1 })
  })

  it('K6 大きさの見出しがない → 絵', () => {
    expect(cut(500, { size: null })).toEqual({ broken: 0, ready: 1 })
  })

  it('K6 大きさの見出しが 0 → 絵', () => {
    expect(cut(500, { size: 0 })).toEqual({ broken: 0, ready: 1 })
  })

  it('K6 計測がまったくない → 絵', () => {
    const a = show()
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('K1 読み込み直しの計測の種類が other（Firefox）でも見る → 失敗', () => {
    expect(cut(500, { type: 'other' }).broken).toBe(1)
  })

  it('B12 中継が別の Server-Timing を前に足す：名前が size のものを見る（全部届けば絵・切れれば失敗）', () => {
    const before = [
      { name: 'cdn-cache', duration: 999999, description: 'hit' },
      { name: 'total', duration: 1, description: '' },
    ]
    expect(cut(SIZE, { before })).toEqual({ broken: 0, ready: 1 })
    expect(cut(500, { before }).broken).toBe(1)
  })

  it('B12 ほかの名前の見出しだけ（size がない）→ 絵', () => {
    expect(cut(500, { size: null, before: [{ name: 'total', duration: 999999, description: '' }] })).toEqual({ broken: 0, ready: 1 })
  })

  it('B13 大きさの見出しがなくて切れる：onerror（Chrome・WebKit）なら失敗', () => {
    const a = show()
    read(a.src, 500, { start: a.mounted, size: null })
    fail(a.img())
    expect(a.s.broken).toBe(1)
  })

  it('B7 「もう一度」でまた切れる → 1 回目も 2 回目も、失敗が 1 回ずつ', () => {
    const src = '/api/attachments/10?user=1'
    const s1 = seen()
    const s2 = seen()
    let mounted = tick()
    const view = render(<Pic key="a" src={src} seen={s1} />)
    read(src, 500, { start: mounted })
    load(view.container.querySelector('img') as HTMLImageElement)
    mounted = tick()
    view.rerender(<Pic key="b" src={`${src}&r=1`} seen={s2} />)
    read(`${src}&r=1`, 500, { start: mounted })
    load(view.container.querySelector('img') as HTMLImageElement)
    expect(s1.broken).toBe(1)
    expect(s2).toEqual({ broken: 1, ready: 0 })
  })

  it('B8 切れた知らせを受けて、すぐ同じ場所を出す（知らせの中で出し直す）→ 新しいほうは絵', () => {
    const src = '/api/attachments/10?user=1'
    const news = seen()
    function Swap() {
      const [broken, setBroken] = useState(false)
      return broken ? <Pic key="new" src={src} seen={news} /> : <WholeImage src={src} alt="古い" onBroken={() => setBroken(true)} />
    }
    const mounted = tick()
    const view = render(<Swap />)
    read(src, 500, { start: mounted })
    load(view.container.querySelector('img') as HTMLImageElement)
    const next = view.container.querySelector('img') as HTMLImageElement
    expect(next.getAttribute('alt')).toBe('絵')
    load(next)
    expect(news).toEqual({ broken: 0, ready: 1 })
  })

  it('B9 同じ場所の画像が 3 つ同時に切れる → 3 つとも 1 回ずつ', () => {
    const src = '/api/attachments/10?user=1'
    const all = [seen(), seen(), seen()]
    const mounted = tick()
    const view = render(
      <>
        {all.map((s, i) => (
          <Pic key={i} src={src} seen={s} />
        ))}
      </>,
    )
    read(src, 500, { start: mounted })
    view.container.querySelectorAll('img').forEach((img) => load(img))
    expect(all.map((s) => s.broken)).toEqual([1, 1, 1])
  })

  it('B10 読んでいる途中でやめて、すぐ同じ場所を出す：やめた時に終わった読みの計測は、新しいほうが受け取らない', () => {
    const a = show()
    const end = tick()
    a.view.unmount()
    const b = show(a.src)
    read(a.src, 500, { start: a.mounted, end })
    read(b.src, SIZE, { start: b.mounted })
    load(b.img())
    expect(b.s).toEqual({ broken: 0, ready: 1 })
  })

  it('B25 読みが切れて終わったあと、その知らせが届く前に同じ画像を出す（同じ読みを分け合っている）→ 両方とも失敗', () => {
    const a = show()
    const end = tick()
    const b = show(a.src)
    read(a.src, 500, { start: a.mounted, end })
    load(a.img())
    load(b.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
    expect(b.s).toEqual({ broken: 1, ready: 0 })
  })

  it('K3 読み終えた画像の onload がもう一度来ても、あとから切れた別の読みを自分のものとみなさない', () => {
    const a = show()
    load(a.img())
    const start = tick()
    const end = tick()
    load(a.img())
    read(a.src, 500, { start, end })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('B32 「切れた」の計測が届いてから合図が来るまでの間に、同じ画像がもう 1 つ出る → 先のほうは失敗、新しいほうは自分の読みで絵', () => {
    const a = show()
    read(a.src, 500, { start: a.mounted })
    const b = show(a.src)
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
    read(b.src, SIZE, { start: b.mounted })
    load(b.img())
    expect(b.s).toEqual({ broken: 0, ready: 1 })
  })

  it('B33 出ている絵を使い回して計測がない画像に、出す前に終わった別の読みの「切れた」が遅れて届いても、絵のまま', () => {
    const start = tick()
    const end = tick()
    const a = show()
    load(a.img())
    read(a.src, 500, { start, end })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('B34 替えている途中に、残してある前の絵の場所へ「切れた」が遅れて届いても、戻すと前の絵がそのまま出る', () => {
    const onBroken = vi.fn()
    const first = '/api/users/2/avatar?v=1'
    const pic = (src: string) => <WholeImage src={src} alt="" onBroken={onBroken} />
    const start = tick()
    const view = render(pic(first))
    const end = tick()
    load(view.container.querySelector('img') as HTMLImageElement)
    view.rerender(pic('/api/users/2/avatar?v=2'))
    read(first, 500, { start, end })
    view.rerender(pic(first))
    expect(onBroken).not.toHaveBeenCalled()
    expect([...view.container.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual([first])
  })

  it('B28 自分の読みは全部届き、onload の前に別の読みが切れて終わり、その計測が onload のあとに届いても、絵のまま', () => {
    const a = show()
    const end = tick()
    const start = tick()
    const cutEnd = tick()
    read(a.src, SIZE, { start: a.mounted, end })
    load(a.img())
    read(a.src, 500, { start, end: cutEnd })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('K3 計測が 1 件も届かないうちに onload が来たあと、重なって動いていた別の読みが切れて終わっても、絵のまま', () => {
    const a = show()
    const start = tick()
    load(a.img())
    read(a.src, 500, { start })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('B20 onerror で失敗を知らせたあとに、幅のある onload が来ても、読めたとは言わない', () => {
    const a = show()
    fail(a.img())
    width(a.img(), 100)
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('K3 時計が粗くて、onload と、あとから始まって切れた別の読みが同じ時刻になっても、絵のまま', () => {
    const a = show()
    act(() => {
      fireEvent.load(a.img())
    })
    deliver(entry(a.src, { got: 500, start: clock, end: clock }))
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('B19 読んでいる途中で外し、すぐ同じ場所を出したあと、引きついだ読みが切れる → 新しいほうが失敗', () => {
    const a = show()
    a.view.unmount()
    const b = show(a.src)
    read(a.src, 500, { start: a.mounted })
    load(b.img())
    expect(a.s.broken).toBe(0)
    expect(b.s).toEqual({ broken: 1, ready: 0 })
  })

  it('B23 前に終わった読みの「切れた」が、読んでいる途中の新しい画像に届く → 絵', () => {
    const src = '/api/attachments/10?user=1'
    const start = tick()
    const end = tick()
    const a = show(src)
    read(src, 500, { start, end })
    read(src, SIZE, { start: a.mounted })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('K3 届く順と終わった順がちがっても、終わった順で決める', () => {
    const a = show()
    const end1 = tick()
    const start2 = tick()
    const end2 = tick()
    read(a.src, 500, { start: start2, end: end2 })
    read(a.src, SIZE, { start: a.mounted, end: end1 })
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
    const b = show('/api/attachments/11?user=1')
    const cutEnd = tick()
    const start = tick()
    const wholeEnd = tick()
    read(b.src, SIZE, { start, end: wholeEnd })
    read(b.src, 500, { start: b.mounted, end: cutEnd })
    load(b.img())
    expect(b.s).toEqual({ broken: 0, ready: 1 })
  })

  it('K3 全部届いた読みが終わったのと同じ時刻に始まった読みが切れたら、重なりとはみなさず失敗', () => {
    const a = show()
    const at = tick()
    read(a.src, SIZE, { start: a.mounted, end: at })
    read(a.src, 500, { start: at })
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('K3 時計が粗くて、全部届いた読みと、そのあとに切れた読みが同じ時刻に終わっても、あとに届いた切れたほうで決めて失敗', () => {
    const a = show()
    const at = tick()
    read(a.src, SIZE, { start: a.mounted, end: at })
    read(a.src, 500, { start: at, end: at })
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })

  it('K3 決めるのは、onload の前に最後に終わった読み：切れた読みのあとに全部届けば絵、逆なら失敗', () => {
    const b = show('/api/attachments/11?user=1')
    read(b.src, SIZE, { start: b.mounted })
    read(b.src, 500, { start: tick() })
    load(b.img())
    expect(b.s).toEqual({ broken: 1, ready: 0 })
    const a = show()
    read(a.src, 500, { start: a.mounted })
    read(a.src, SIZE, { start: tick() })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  // B24：Chrome は、同じ場所を 2 本重ねて読むことがある。切れたほうの画像には onerror が来る。
  for (const [name, size] of [['大きさが分かる', SIZE], ['304（量 0）', 0]] as const) {
    it(`B24 重なって動いた別の読みだけが切れる（自分の読みは${name}）→ 絵。切れたほうが先に終わる・あとに終わる・onload のあとに終わる`, () => {
      const first = show('/api/attachments/10?user=1')
      const start = tick()
      read(first.src, 500, { start })
      read(first.src, size, { start: first.mounted })
      load(first.img())
      expect(first.s).toEqual({ broken: 0, ready: 1 })

      const second = show('/api/attachments/11?user=1')
      const start2 = tick()
      read(second.src, size, { start: second.mounted })
      read(second.src, 500, { start: start2 })
      load(second.img())
      expect(second.s).toEqual({ broken: 0, ready: 1 })

      const third = show('/api/attachments/12?user=1')
      const start3 = tick()
      read(third.src, size, { start: third.mounted })
      load(third.img())
      read(third.src, 500, { start: start3 })
      expect(third.s).toEqual({ broken: 0, ready: 1 })
    })
  }

  it('K3 onload より後に始まった読みは受け取らない', () => {
    const a = show()
    load(a.img())
    const start = tick()
    read(a.src, 500, { start })
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('K3 場所がちがう画像の計測は受け取らない（?user= がちがうのも、ちがう場所）', () => {
    const a = show('/api/attachments/10?user=1')
    read('/api/attachments/10?user=2', 500, { start: a.mounted })
    read('/api/attachments/1?user=1', 500, { start: a.mounted })
    load(a.img())
    expect(a.s).toEqual({ broken: 0, ready: 1 })
  })

  it('K1 1 回の知らせに複数の計測がまとめて届いても、切れたものだけが失敗', () => {
    const a = show('/api/attachments/10?user=1')
    const b = show('/api/attachments/11?user=1')
    tick()
    deliver(entry(a.src, { got: SIZE, start: a.mounted, end: clock }), entry(b.src, { got: 500, start: b.mounted, end: clock }))
    load(a.img())
    load(b.img())
    expect(a.s.broken).toBe(0)
    expect(b.s.broken).toBe(1)
  })

  it('B15・I5 300 件読んで外したあとの画像が切れても、失敗になる。名簿は増え続けない', () => {
    for (let i = 0; i < 300; i += 1) {
      const a = show(`/api/attachments/${i + 100}?user=1`)
      read(a.src, SIZE, { start: a.mounted })
      load(a.img())
      a.view.unmount()
    }
    expect(resetImageReadsForTest()).toBe(0)
    const last = show()
    read(last.src, 500, { start: last.mounted })
    load(last.img())
    expect(last.s.broken).toBe(1)
  })

  it('B20・I3 失敗を知らせたあとに、onerror・onload・計測がもう一度来ても、知らせは 1 回', () => {
    const a = show()
    read(a.src, 500, { start: a.mounted })
    load(a.img())
    read(a.src, 500, { start: a.mounted })
    fail(a.img())
    width(a.img(), 0)
    load(a.img())
    fail(a.img())
    width(a.img(), 100)
    load(a.img())
    expect(a.s).toEqual({ broken: 1, ready: 0 })
  })
})

describe('K4 見張りと登録の時機', () => {
  it('場所（src）を付けた瞬間に切れた計測が届いても、取り逃がさない（登録が先）', () => {
    const src = '/api/attachments/10?user=1'
    const s = seen()
    // 見張りを先に作っておく（1 枚目）。
    show('/api/attachments/1?user=1')
    const mounted = tick()
    const real = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src') as PropertyDescriptor
    const spy = vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement, value: string) {
      real.set?.call(this, value)
      tick()
      for (const o of [...observers]) {
        o.deliver([entry(src, { got: 500, start: mounted, end: clock })])
      }
    })
    const view = render(<Pic src={src} seen={s} />)
    spy.mockRestore()
    load(view.container.querySelector('img') as HTMLImageElement)
    expect(s).toEqual({ broken: 1, ready: 0 })
  })

  it('画像の登録は layout の段：同じ描き直しの layout の段のうちに届いた計測も取り逃がさない', () => {
    const src = '/api/attachments/10?user=1'
    const s = seen()
    const mounted = tick()
    // 子（画像）の layout の段のあと、親の layout の段で計測を流す（まだ useEffect は動いていない）。
    function Early({ children }: { children: ReactNode }) {
      useLayoutEffect(() => {
        tick()
        for (const o of [...observers]) {
          o.deliver([entry(src, { got: 500, start: mounted, end: clock })])
        }
      }, [])
      return <>{children}</>
    }
    const view = render(
      <Early>
        <Pic src={src} seen={s} />
      </Early>,
    )
    load(view.container.querySelector('img') as HTMLImageElement)
    expect(s.broken).toBe(1)
  })
})

describe('K4・K6 見張りの作り方と、使えない環境', () => {
  // 見張りは 1 度だけ作るので、部品を読みこみ直して、まっさらから確かめる。
  async function fresh() {
    vi.resetModules()
    return (await import('./components/WholeImage.tsx')).WholeImage
  }

  it('見張りはアプリに 1 つ：画像を何枚出しても、作るのは 1 回。最初の画像より前（読みこんだだけ）には要らない', async () => {
    observers.length = 0
    const Image = await fresh()
    render(
      <>
        <Image src="/a.png" alt="a" onBroken={() => {}} />
        <Image src="/b.png" alt="b" onBroken={() => {}} />
      </>,
    )
    render(<Image src="/c.png" alt="c" onBroken={() => {}} />)
    expect(observers.filter((o) => o.observing)).toHaveLength(1)
  })

  async function stillShows(stub: unknown) {
    vi.stubGlobal('PerformanceObserver', stub)
    const Image = await fresh()
    const s = seen()
    const view = render(<Image src="/a.png" alt="a" onReady={() => (s.ready += 1)} onBroken={() => (s.broken += 1)} />)
    const img = view.container.querySelector('img') as HTMLImageElement
    expect(img).not.toBeNull()
    load(img)
    expect(s).toEqual({ broken: 0, ready: 1 })
    // onerror は、今までどおり知らせる。
    const view2 = render(<Image src="/b.png" alt="b" onBroken={() => (s.broken += 1)} />)
    fail(view2.container.querySelector('img') as HTMLImageElement)
    expect(s.broken).toBe(1)
  }

  it('B17 見張りがない環境（PerformanceObserver がない）でも絵が出る', async () => {
    await stillShows(undefined)
  })

  it('observe が投げる環境でも絵が出る', async () => {
    await stillShows(
      class extends FakeObserver {
        override observe() {
          throw new TypeError('unsupported entry type')
        }
      },
    )
  })

  it('見張りを作るところで投げる環境でも絵が出る', async () => {
    await stillShows(
      class {
        constructor() {
          throw new TypeError('no observer')
        }
      },
    )
  })
})
