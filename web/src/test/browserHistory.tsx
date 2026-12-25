/* oxlint-disable react/only-export-components */
// このファイルは、テストの道具（履歴のまねと、画面を出す手伝い）。部品の入れ替えの警告は、ここでは関係ない。
import { act, cleanup, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { createBrowserRouter } from 'react-router'
import { vi } from 'vitest'
import App from '../App.tsx'
import { AppRouter } from '../AppRouter.tsx'
import { appRoutes } from '../appRoutes.tsx'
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
  let at = 0
  let jobs: Job[] = []
  let moving = false
  let held = false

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
    window.addEventListener(
      'popstate',
      () => {
        at += delta
        moving = false
        setTimeout(run, 0)
      },
      { once: true, capture: true },
    )
    real.go(delta)
  }
  const ask = (job: Job) => {
    jobs.push(job)
    setTimeout(run, 0)
  }

  real.push(null, '', startUrl)
  entries.push(make())
  vi.spyOn(h, 'go').mockImplementation((delta = 0) => ask(() => delta))
  vi.spyOn(h, 'back').mockImplementation(() => ask(() => -1))
  vi.spyOn(h, 'forward').mockImplementation(() => ask(() => 1))
  vi.spyOn(h, 'pushState').mockImplementation((state, title, url) => {
    real.push(state, title, url)
    entries.length = at + 1
    entries.push(make())
    at += 1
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
      ask(() => {
        const index = entries.findIndex((e) => e.key === key)
        return index < 0 ? 0 : index - at
      })
      // 知らせは待たない作り（D7）なので、終わらない約束を返す。
      const never = new Promise<never>(() => {})
      return { committed: never, finished: never }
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
    drop: (index) => {
      dropped.add(entries[index]?.key ?? '')
    },
  }
}

export let resetBrowser: () => void = () => {}

export type BrowserRouter = ReturnType<typeof createBrowserRouter>
let router: BrowserRouter | null = null

// 今のアドレスで、アプリを開く（開き直す時は、前の画面を片づけてから）。
export function openBrowserApp(): BrowserRouter {
  closeBrowserApp()
  const made = createBrowserRouter(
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
