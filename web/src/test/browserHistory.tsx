/* oxlint-disable react/only-export-components */
// このファイルは、テストの道具（履歴のまねと、画面を出す手伝い）。部品の入れ替えの警告は、ここでは関係ない。
import { act, cleanup, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { vi } from 'vitest'
import App from '../App.tsx'
import { AppRouter } from '../AppRouter.tsx'
import { appRoutes } from '../appRoutes.tsx'
import { createAppRouter } from '../lib/moveOrder.ts'
import { LocationProbe } from './LocationProbe.tsx'

// 「戻る」が重なる場面（docs/matrix-step-back.md）を、本物のルーター（createBrowserRouter）で動かすための、ブラウザの履歴のまね。
//
// jsdom の履歴は、「戻る」を続けて 2 回頼むと 1 つしか戻らず、navigation（行き先の名指し）もない。そこで、
//   ・頼まれた順に 1 つずつ動かす。「今から数えて」の頼みは、動かす時にいる所から数える（重なると足し算になる。Chrome・Firefox と同じ）
//   ・名指しは、動かす時にいる所から、その 1 件までを数える
// の 2 つだけを足す。動くのは頼んだあと（すぐには動かない）で、popstate が出る。

type Job = () => number
type Entry = { key: string; url: string }

export type FakeBrowser = {
  // 今いる 1 件の番号。
  readonly at: number
  // 履歴の場所（番号の順）。
  readonly urls: string[]
  // 動いている途中・頼まれたものがない。
  readonly idle: boolean
  // その 1 件が、履歴の上限で捨てられたことにする（名指しすると InvalidStateError になる。Firefox と同じ）。
  drop: (index: number) => void
  // Firefox と同じにする：名指しの「戻る」の途中に足す移動が入ると、知らせなしで取りやめ、同じ 1 件は、もう名指しでは動かない。
  swallow: () => void
  // Firefox のもう 1 つの動きと同じにする：途中に足す移動が入ると、名指しの約束は「取り消した」で終わるのに、「戻る」は着く。
  abortButArrive: () => void
  // 履歴の動きを止める・また動かす（戻り終わる前に、返事が届く場面のため）。
  hold: () => void
  release: () => void
}

let nextKey = 0

export function installBrowser(startUrl: string): FakeBrowser {
  const h = window.history
  const real = { go: h.go.bind(h), push: h.pushState.bind(h), replace: h.replaceState.bind(h) }
  const here = () => window.location.pathname + window.location.search
  const make = (): Entry => ({ key: `e${++nextKey}`, url: here() })
  const entries: Entry[] = []
  const dropped = new Set<string>()
  // まだ動いていない名指し（同じ 1 件をもう一度名指ししても、1 つにまとまる。3 つの本物のブラウザーで確かめた）。
  const named = new Map<string, { result: NavigationResult; arrive: () => void; abort: () => void }>()
  let swallowing = false
  let aborting = false
  const swallowed = new Set<string>()
  let at = 0
  let jobs: Job[] = []
  let moving = false
  let held = false
  let land: (() => void) | null = null
  let going = 0
  // 着いた時の知らせ（名指しの分だけ）。
  let landed = () => {}

  const run = () => {
    if (moving || held) {
      return
    }
    const job = jobs.shift()
    if (job === undefined) {
      return
    }
    const delta = job()
    if (delta === 0 || entries[at + delta] === undefined) {
      run()
      return
    }
    moving = true
    going = at + delta
    land = () => {
      land = null
      at += delta
      moving = false
      landed()
      landed = () => {}
      setTimeout(run, 0)
    }
    real.go(delta)
  }
  // アプリの受け取り（lib/moveOrder.ts）より先に受け取る。本物と同じく、popstate が出た時には、もう着いている。
  window.addEventListener('popstate', () => land?.(), true)
  // 動いている最中に足すと、jsdom はその動きを捨てる（書きかえるでは捨てない）。本物（Chrome・Safari の中身）は最後まで動くので、同じ 1 件へ動かし直す。
  const keepGoing = () => {
    if (!moving) {
      return
    }
    const to = going
    moving = false
    land = null
    jobs.unshift(() => to - at)
    setTimeout(run, 0)
  }
  const ask = (job: Job) => {
    jobs.push(job)
    setTimeout(run, 0)
  }

  real.push(null, '', startUrl)
  entries.push(make())
  // 頼んだあと、動く前に足しても、行き先は頼んだ時から数えた 1 件のまま（3 つの本物のブラウザーで確かめた）。
  let added = 0
  // Chromium は、「戻る」の途中に足すと、先にある 1 件の数を 1 つ少なく覚える。2 つ以上「進む」と頼むと、黙って捨てる（本物で確かめた）。
  let short = false
  const askBy = (delta: number) => {
    if (short && delta > 1) {
      return
    }
    const then = added
    ask(() => delta - (added - then))
  }
  vi.spyOn(h, 'go').mockImplementation((delta = 0) => askBy(delta))
  vi.spyOn(h, 'back').mockImplementation(() => askBy(-1))
  vi.spyOn(h, 'forward').mockImplementation(() => askBy(1))
  vi.spyOn(h, 'pushState').mockImplementation((state, title, url) => {
    real.push(state, title, url)
    short ||= moving || jobs.length > 0
    if (aborting) {
      for (const { abort } of named.values()) {
        abort()
      }
    }
    if (swallowing) {
      for (const key of named.keys()) {
        swallowed.add(key)
      }
    }
    entries.length = at + 1
    entries.push(make())
    at += 1
    added += 1
    keepGoing()
  })
  vi.spyOn(h, 'replaceState').mockImplementation((state, title, url) => {
    real.replace(state, title, url)
    // 場所だけが替わる（名指しの鍵は、ここでは使わないので、そのままにする）。
    const now = entries[at]
    if (now !== undefined) {
      now.url = here()
    }
  })
  const entry = (index: number) => ({ key: entries[index]?.key ?? '', index })
  vi.stubGlobal('navigation', {
    get currentEntry() {
      return entry(at)
    },
    entries: () => entries.map((_, i) => entry(i)),
    traverseTo(key: string) {
      if (dropped.has(key) || entries.every((e) => e.key !== key)) {
        const failed = Promise.reject(new DOMException('その 1 件はもうない', 'InvalidStateError'))
        return { committed: failed, finished: failed }
      }
      // もうその 1 件にいる時は、何も起きない（Safari の中身と同じ。頼んだ時にいる所で決まる）。
      if (entries[at]?.key === key) {
        const stay = Promise.resolve()
        return { committed: stay, finished: stay }
      }
      const asked = named.get(key)
      if (asked !== undefined) {
        return asked.result
      }
      let arrive = () => {}
      let abort = () => {}
      const arrived = new Promise<NavigationHistoryEntry>((resolve, reject) => {
        abort = () => reject(new DOMException('取り消した', 'AbortError'))
        arrive = () => resolve(entry(at) as NavigationHistoryEntry)
      })
      const result = { committed: arrived, finished: arrived }
      named.set(key, { result, arrive, abort })
      ask(() => {
        if (swallowed.has(key)) {
          return 0
        }
        named.delete(key)
        const index = entries.findIndex((e) => e.key === key)
        landed = arrive
        return index < 0 ? 0 : index - at
      })
      return result
    },
  })
  // このテストの終わりに残った頼みを、次のテストへ持ちこさない。
  resetBrowser = () => {
    jobs = []
  }
  return {
    get at() {
      return at
    },
    get urls() {
      return entries.map((e) => e.url)
    },
    get idle() {
      return !moving && jobs.length === 0
    },
    hold: () => {
      held = true
    },
    release: () => {
      held = false
      run()
    },
    abortButArrive: () => {
      aborting = true
    },
    swallow: () => {
      swallowing = true
    },
    drop: (index) => {
      dropped.add(entries[index]?.key ?? '')
    },
  }
}

export let resetBrowser: () => void = () => {}

export type BrowserRouter = ReturnType<typeof createAppRouter>
let router: BrowserRouter | null = null

// 今のアドレスで、アプリを開く（開き直す時は、前の画面を片づけてから）。
export function openBrowserApp(): BrowserRouter {
  closeBrowserApp()
  const made = createAppRouter(
    appRoutes(
      <>
        <App />
        <LocationProbe />
      </>,
    ),
  )
  router = made
  // 本物（main.tsx）と同じく StrictMode で包む。
  render(
    <StrictMode>
      <AppRouter router={made} />
    </StrictMode>,
  )
  return made
}

export function closeBrowserApp(): void {
  cleanup()
  router?.dispose()
  router = null
}

// 動きが済むまで待つ（履歴の頼みがなく、場所が続けて同じ）。
export async function quiet(browser: FakeBrowser): Promise<void> {
  let same = 0
  let last = ''
  for (let i = 0; i < 100 && same < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    const now = `${browser.at} ${window.location.href}`
    same = browser.idle && now === last ? same + 1 : 0
    last = now
  }
}
