import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter, currentEntry, placeEntry, whenInPlace } from './lib/moveOrder.ts'
import { entryBefore, moveToEntry } from './lib/stepBack.ts'
import { installBrowser, resetBrowser, type FakeBrowser } from './test/browserHistory.tsx'

// ブラウザの履歴が動いている途中に、アプリが移る形の表（docs/matrix-move-order.md）のテスト。1 マス 1 本。
// 画面を出さず、本物のルーターと、履歴のまねだけで動かす。画面を出す形は stepBack.matrix.test.tsx。
//
// 履歴は /0・/p・/a（1 つ前）・/b（今）・/f（進む先）。

type Router = ReturnType<typeof createAppRouter>
type Page = { b: FakeBrowser; r: Router; asked: string[] }
let page: Page
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function quiet() {
  let same = 0
  for (let i = 0; i < 60 && same < 3; i++) {
    await sleep(4)
    same = page.b.idle ? same + 1 : 0
  }
}

async function open() {
  const b = installBrowser('/0')
  const r = createAppRouter([{ path: '*', element: null }])
  page = { b, r, asked: [] }
  for (const to of ['/p', '/a', '/b', '/f']) {
    await r.navigate(to)
  }
  window.history.back()
  await quiet()
  expect(b.at).toBe(3)
}

beforeEach(open)
afterEach(async () => {
  page.r.dispose()
  resetBrowser()
  vi.useRealTimers()
})

// アプリの「戻る」（1 つ前がなければ /x へ置き換える。取り消されたら覚えるだけ）。
const go = (to: string, replace = false) => void page.r.navigate(to, { replace })
function appBack() {
  // 止めた移動を戻している途中は、画面の「戻る」は何もしない（usePlaceLeft）。
  if (((window.history.state as { key?: string } | null)?.key ?? 'default') !== page.r.state.location.key && placeEntry().key === currentEntry().key) {
    return
  }
  plainBack()
}
// 見張りのない「戻る」（スレッドの「閉じる」・消えたチャンネルから離れる）。履歴が動いていれば、着いてから行う。
const plainBack = () => whenInPlace(stepBack)
function stepBack() {
  if (window.navigation === undefined) {
    void page.r.navigate(-1)
    return
  }
  const previous = entryBefore(currentEntry())
  if (previous !== null) {
    moveToEntry(previous, (to: unknown) => page.r.navigate(to as number), { gone: () => go('/x', true), cancelled: () => page.asked.push('取り消し') })
  }
}
// 止める見張りを置いて人が「戻る」→ 止めて戻している途中（見張りは、画面が消えて、もうない）。
async function returning(then: () => void = () => {}) {
  page.r.getBlocker('g', () => true)
  await new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => { page.r.deleteBlocker('g'); page.b.hold(); then(); resolve() }, { once: true })
    window.history.back()
  })
}
const legacy = () => { vi.stubGlobal('navigation', undefined) }
const failNaming = (name: string) => {
  const native = window.navigation.traverseTo.bind(window.navigation)
  Object.assign(window.navigation, { traverseTo: () => { Object.assign(window.navigation, { traverseTo: native }); const failed = new Promise<never>((_, reject) => setTimeout(() => reject(new DOMException('だめ', name)), 5)); failed.catch(() => {}); return { committed: failed, finished: failed } } })
}

// 状態：run は、その状態に入ったところで act（出来事）を起こす。
type State = { name: string; enter: (o: { fail?: string }) => Promise<void> }
const S: Record<string, State> = {
  T0: { name: '動いていない', enter: async () => {} },
  T1: { name: 'アプリの「戻る」の途中', enter: async (o) => { if (o.fail !== undefined) { failNaming(o.fail) } page.b.hold(); appBack() } },
  T2: { name: '止めた「戻る」を元へ戻している途中', enter: () => returning() },
  T3: { name: 'T1 のあとに、もうほかへ移った', enter: async (o) => { await S.T1!.enter(o); go('/w') } },
  T4: { name: 'T2 で、移る操作が 1 つ待っている', enter: async () => { await S.T2!.enter({}); go('/w') } },
  T5: { name: '古いブラウザーで、アプリの「戻る」の途中', enter: async () => { legacy(); page.b.hold(); appBack() } },
  T7: { name: '移った先へ帰している途中', enter: async (o) => {
    await S.T3!.enter({})
    if (o.fail !== undefined) { failNaming(o.fail) }
    // 「戻る」が着いて、帰す動きを頼んだ所で止める。
    const native = window.navigation.traverseTo.bind(window.navigation)
    await new Promise<void>((ok) => { Object.assign(window.navigation, { traverseTo: (key: string) => { Object.assign(window.navigation, { traverseTo: native }); page.b.hold(); ok(); return native(key) } }); page.b.release() })
    expect([window.location.pathname, page.r.state.location.pathname]).toEqual(['/a', '/w'])
  } },
  T6: { name: '人が 2 つ戻る途中に、アプリの「戻る」を押した', enter: async (o) => { if (o.fail !== undefined) { failNaming(o.fail) } page.b.hold(); window.history.go(-2); appBack() } },
}
type Event = { name: string; run: () => void | Promise<void>; fail?: string; stuck?: boolean }
const V: Record<string, Event> = {
  V1: { name: 'ほかの場所へ移る', run: () => go('/c') },
  V2: { name: 'ほかの場所へ置き換える', run: () => go('/login', true) },
  V3: { name: '今の場所を書きかえる', run: () => go('/b?x=1', true) },
  V4: { name: '続けて 2 か所へ移る', run: () => { go('/c'); go('/d') } },
  V5: { name: 'アプリの「戻る」をもう一度', run: () => appBack() },
  V6: { name: '人の「戻る」', run: () => window.history.back() },
  V7: { name: '人の「進む」', run: () => window.history.forward() },
  V8: { name: 'そのまま動き終わる', run: () => {} },
  V9: { name: '行き先の 1 件が捨てられていた', fail: 'InvalidStateError', run: () => {} },
  V10: { name: 'ほかの理由で取り消された', fail: 'AbortError', run: () => {} },
  V11: { name: '1 秒たっても動き終わらず、ほかの場所へ移る', stuck: true, run: () => go('/c') },
  V12: { name: '見張りのない「戻る」（「閉じる」・消えたチャンネル）', run: () => plainBack() },
}
// 終わりの形：「履歴（今いる 1 件を [ ] で囲む）」。最初の形と、待っていた 1 つ（/w）を入れた形。
const W: Record<string, Record<string, string>> = {
  T0: { V1: '/0 /p /a /b [/c]', V2: '/0 /p /a [/login] /f', V3: '/0 /p /a [/b?x=1] /f', V4: '/0 /p /a /b /c [/d]', V5: '/0 /p [/a] /b /f', V6: '/0 /p [/a] /b /f', V7: '/0 /p /a /b [/f]', V12: '/0 /p [/a] /b /f' },
  T1: { V1: '/0 /p /a /b [/c]', V2: '/0 /p [/a] /login /f', V3: '/0 /p [/a] /b?x=1 /f', V4: '/0 /p /a /b /c [/d]', V5: '/0 /p [/a] /b /f', V6: '/0 [/p] /a /b /f', V7: '/0 /p /a [/b] /f', V8: '/0 /p [/a] /b /f', V9: '/0 /p /a [/x] /f', V10: '/0 /p /a [/b] /f', V11: '/0 /p /a /b [/c]', V12: '/0 /p [/a] /b /f' },
  T2: { V1: '/0 /p /a /b [/c]', V2: '/0 /p /a [/login] /f', V3: '/0 /p /a [/b?x=1] /f', V4: '/0 /p /a /b /c [/d]', V5: '/0 /p /a [/b] /f', V6: '/0 /p [/a] /b /f', V7: '/0 /p /a /b [/f]', V8: '/0 /p /a [/b] /f', V11: '/0 /p /a /b [/c]', V12: '/0 /p [/a] /b /f' },
  T3: { V1: '/0 /p /a /b /w [/c]', V2: '/0 /p /a /b [/login]', V3: '/0 /p /a /b [/b?x=1]', V4: '/0 /p /a /b /w /c [/d]', V5: '/0 /p /a [/b] /w', V6: '/0 /p /a /b [/w]', V7: '/0 /p /a /b [/w]', V8: '/0 /p /a /b [/w]', V9: '/0 /p /a /b [/w]', V10: '/0 /p /a /b [/w]', V11: '/0 /p [/a] /b /w /c', V12: '/0 /p /a [/b] /w' },
  T4: { V1: '/0 /p /a /b /w [/c]', V2: '/0 /p /a /login [/w]', V3: '/0 /p /a /b?x=1 [/w]', V4: '/0 /p /a /b /w /c [/d]', V5: '/0 /p /a /b [/w]', V6: '/0 /p [/a] /b /w', V7: '/0 /p /a /b [/w]', V8: '/0 /p /a /b [/w]', V11: '/0 /p /a /b [/c]', V12: '/0 /p /a /b [/w]' },
  T5: { V1: '/0 /p /a /b [/c]', V2: '/0 /p [/a] /login /f', V3: '/0 /p [/a] /b?x=1 /f', V4: '/0 /p /a /b /c [/d]', V5: '/0 /p [/a] /b /f', V6: '/0 [/p] /a /b /f', V7: '/0 /p /a [/b] /f', V8: '/0 /p [/a] /b /f', V11: '/0 /p /a /b [/c]', V12: '/0 /p [/a] /b /f' },
  T7: { V1: '/0 /p /a /b /w [/c]', V2: '/0 /p /a /b [/login]', V3: '/0 /p /a /b [/b?x=1]', V4: '/0 /p /a /b /w /c [/d]', V5: '/0 /p /a [/b] /w', V6: '/0 /p /a [/b] /w', V7: '/0 /p /a /b [/w]', V8: '/0 /p /a /b [/w]', V9: '/0 /p /a [/w]', V10: '/0 /p /a [/w]', V11: '/0 /p /a /w [/c]', V12: '/0 /p /a [/b] /w' },
  T6: { V1: '/0 /p /a /b [/c]', V2: '/0 /p [/a] /login /f', V3: '/0 /p [/a] /b?x=1 /f', V4: '/0 /p /a /b /c [/d]', V5: '/0 /p [/a] /b /f', V6: '/0 [/p] /a /b /f', V7: '/0 /p /a [/b] /f', V8: '/0 /p [/a] /b /f', V9: '/0 [/p] /a /x /f', V10: '/0 [/p] /a /b /f', V11: '/0 /p /a /b [/c]', V12: '/0 /p [/a] /b /f' },
}
const shape = () => page.b.urls.map((u, i) => (i === page.b.at ? `[${u}]` : u)).join(' ')

describe('履歴が動いている途中の移動：状態 × 出来事', () => {
  for (const [si, s] of Object.entries(S)) {
    for (const [vi_, v] of Object.entries(V)) {
      const want = W[si]?.[vi_]
      if (want === undefined) {
        continue
      }
      it(`${vi_}/${si}：${s.name} × ${v.name}`, async () => {
        await s.enter({ fail: v.fail })
        if (v.stuck === true) {
          await sleep(1450)
        }
        await v.run()
        if (v.fail !== undefined) {
          await sleep(20)
        }
        page.b.release()
        await quiet()
        // おくれて届いた知らせで食いちがっても、1 秒で合う。
        await sleep(v.stuck === true || (si === 'T7' && v.fail !== undefined) ? 1200 : 10)
        await quiet()
        expect(shape()).toBe(want)
        // アドレスと、ルーターの場所が合う。
        expect(page.r.state.location.pathname + page.r.state.location.search).toBe(window.location.pathname + window.location.search)
      })
    }
  }
})

describe('履歴が動いている途中の移動：単独の場面', () => {
  it('Q1：状態 × 出来事 の外。「戻る」が 2 つ重なって止まり、2 つ目の直後に見張りが消えてログインの画面へ置き換わると、ログインの画面に着く', async () => {
    page.r.getBlocker('g', () => true)
    let n = 0
    const onPop = () => {
      n += 1
      if (n === 2) {
        page.r.deleteBlocker('g')
        go('/login', true)
      }
    }
    window.addEventListener('popstate', onPop)
    window.history.back()
    window.history.back()
    await quiet()
    await sleep(20)
    await quiet()
    window.removeEventListener('popstate', onPop)
    expect(shape()).toContain('[/login]')
    expect(page.r.state.location.pathname).toBe('/login')
  })
})

describe('履歴が動いている途中の移動：画面に出るもの', () => {
  const visits = () => { const seen: string[] = []; page.r.subscribe((s) => { if (seen.at(-1) !== s.location.pathname) { seen.push(s.location.pathname) } }); return seen }
  it('Q2：戻る途中にほかへ移ると、1 つ前の画面は一瞬も出ない', async () => {
    const seen = visits()
    let pops = 0
    const count = () => { pops += 1 }
    window.addEventListener('popstate', count)
    appBack()
    go('/c')
    await quiet()
    await sleep(20)
    await quiet()
    window.removeEventListener('popstate', count)
    expect(seen).toEqual(['/c'])
    // ほかの部品の popstate の受け取り（出した操作を閉じる、など）にも届かない。
    expect(pops).toBe(0)
    expect(shape()).toBe('/0 /p /a /b [/c]')
  })
  it('Q3：「戻る」が失敗したあとに移り、履歴のメニューで 2 つ戻ると、選んだ所に着く（移った先へ帰されない）', async () => {
    failNaming('AbortError')
    appBack()
    await sleep(20)
    go('/c')
    window.history.go(-2)
    await quiet()
    await sleep(20)
    await quiet()
    expect(shape()).toBe('/0 /p [/a] /b /c')
  })
})

describe('履歴が動いている途中の移動：時間の上限', () => {
  it('Q4：移ったあと「戻る」が取りやめられていたら、1 秒で覚えを捨て、履歴のメニューで選んだ 1 つ前に、そのまま着く', async () => {
    page.b.swallow()
    appBack()
    go('/c')
    await sleep(1300)
    window.history.go(-2)
    await quiet()
    await sleep(20)
    await quiet()
    expect(shape()).toBe('/0 /p [/a] /b /c')
  })
  it('Q5：待たせている途中に続けて押しても、1 つ目から 1 秒で全部行う（数え直さない）', async () => {
    await returning()
    go('/c')
    await sleep(600)
    go('/d')
    await sleep(750)
    expect(shape()).toMatch(/\/c \[\/d\]$/)
    page.b.release()
    await quiet()
  })
})

describe('履歴が動いている途中の移動：時計の後始末', () => {
  it('Q6：終わった移動の時計は残らない。あとで止めた「戻る」を戻している途中に鳴らず、次の「戻る」もアドレスと画面が合う', async () => {
    await returning()
    go('/c')
    await sleep(20)
    page.b.release()
    await quiet()
    expect(shape()).toBe('/0 /p /a /b [/c]')
    await sleep(900)
    await returning()
    await sleep(450)
    page.b.release()
    await quiet()
    expect(shape()).toBe('/0 /p /a /b [/c]')
    window.history.back()
    await quiet()
    expect(shape()).toBe('/0 /p /a [/b] /c')
    expect(page.r.state.location.pathname).toBe('/b')
  })
  it('Q7：移った直後に画面が 1.5 秒固まっても、移った先が出る', async () => {
    appBack()
    go('/c')
    const until = performance.now() + 1500
    while (performance.now() < until) { /* 固まっている */ }
    await quiet()
    await sleep(20)
    await quiet()
    expect(shape()).toBe('/0 /p /a /b [/c]')
  })
  it('Q8：着くまでに 1.3 秒かかった「戻る」のあとに移っても、移った先が出る（移る前の覚えは 5 秒）', async () => {
    page.b.hold()
    appBack()
    await sleep(1300)
    go('/c')
    page.b.release()
    await quiet()
    await sleep(20)
    await quiet()
    expect(shape()).toBe('/0 /p /a /b [/c]')
  })
})

describe('履歴が動いている途中の移動：古いブラウザーの取りやめ', () => {
  it('Q9：古いブラウザーで「戻る」が知らせなしで取りやめられ、移ったあとに人が「戻る」を押すと、押す前の画面に戻る', async () => {
    legacy()
    const go1 = vi.mocked(window.history.go)
    go1.mockImplementationOnce(() => {})
    appBack()
    go('/c')
    await sleep(100)
    window.history.back()
    await quiet()
    await sleep(20)
    await quiet()
    expect(shape()).toBe('/0 /p /a [/b] /c')
  })
})

describe('履歴が動いている途中の移動：Firefox の「取り消した」', () => {
  it('Q10：「取り消した」と知らされたあとで「戻る」が着いても、移った先が出る', async () => {
    page.b.abortButArrive()
    appBack()
    go('/c')
    await quiet()
    await sleep(20)
    await quiet()
    expect(shape()).toBe('/0 /p /a /b [/c]')
    expect(page.asked).toEqual([])
    window.history.back()
    await quiet()
    appBack()
    await quiet()
    expect(shape()).toBe('/0 /p [/a] /b /c')
  })
})

describe('履歴が動いている途中の移動：ほかの 1 件・重なる待ち', () => {
  it('Q11：「戻る」が取りやめられ、移った直後に、履歴のメニューで別の 1 件を選ぶと、選んだ所に着く', async () => {
    page.b.swallow()
    appBack()
    go('/c')
    window.history.go(-3)
    await quiet()
    await sleep(20)
    await quiet()
    expect(shape()).toBe('/0 [/p] /a /b /c')
  })
  it('Q12：移動を待たせている間に、元の 1 件へ名指しで戻す頼みが重なっても、待つのは 1 つ目から 1 秒のまま', async () => {
    await returning()
    go('/c')
    await sleep(600)
    const home = window.navigation.entries()[3]!
    moveToEntry({ key: home.key, idx: 3 }, (to: unknown) => page.r.navigate(to as number), { gone: () => {} })
    await sleep(700)
    expect(page.r.state.location.pathname).toBe('/c')
    page.b.release()
    await quiet()
  })
})

describe('履歴が動いている途中の移動：移ったあとの、もう一度の「戻る」', () => {
  const visits = () => { const seen: string[] = []; page.r.subscribe((s) => { if (seen.at(-1) !== s.location.pathname) { seen.push(s.location.pathname) } }); return seen }
  const settle = async () => { page.b.release(); await quiet(); await sleep(20); await quiet() }
  for (const old of [false, true]) {
    it(`Q13：${old ? '古いブラウザーで、' : ''}「戻る」の途中に移り、移った先でまた「戻る」を押すと、1 つ前は一瞬も出ずに、押す前の画面に戻る`, async () => {
      if (old) {
        legacy()
      }
      const seen = visits()
      page.b.hold()
      appBack()
      go('/w')
      plainBack()
      await settle()
      expect(seen).toEqual(['/w', '/b'])
      expect(shape()).toBe('/0 /p /a [/b] /w')
    })
    it(`Q14：${old ? '古いブラウザーで、' : ''}Q13 のすぐあとにまた移ると、あとで押した先が出て、1 つ前は一瞬も出ない`, async () => {
      if (old) {
        legacy()
      }
      const seen = visits()
      page.b.hold()
      appBack()
      go('/w')
      plainBack()
      go('/x')
      await settle()
      expect(seen).toEqual(['/w', '/x'])
      expect(shape()).toBe('/0 /p /a /b /w [/x]')
    })
  }
  it('Q15：前の「戻る」が取りやめられていても、移った先で押した「戻る」は 1 秒で効く', async () => {
    page.b.swallow()
    appBack()
    go('/w')
    plainBack()
    await sleep(1400)
    await quiet()
    expect(shape()).toBe('/0 /p /a [/b] /w')
  })
  it('Q16：Q15 の待っている間に、人の「戻る」で押す前の画面に着いたら、もう 1 つは戻らない', async () => {
    page.b.swallow()
    appBack()
    go('/w')
    plainBack()
    window.history.back()
    await quiet()
    await sleep(1400)
    await quiet()
    expect(shape()).toBe('/0 /p /a [/b] /w')
  })
  it('Q19：移った先で押した「戻る」が待っている間に、アプリが今の場所を書きかえても、「戻る」は早まらない（1 つ前は一瞬も出ない）', async () => {
    const seen = visits()
    page.b.hold()
    appBack()
    go('/w')
    plainBack()
    go('/w?x=1', true)
    await settle()
    expect(seen).toEqual(['/w', '/b'])
    expect(shape()).toBe('/0 /p /a [/b] /w?x=1')
  })
  it('Q20：帰す動きが届かず、人の「戻る」でほかの 1 件に着いたあとも、「戻る」の途中に移れば、移った先が出る', async () => {
    await S.T3!.enter({})
    const native = window.navigation.traverseTo.bind(window.navigation)
    const never = new Promise<never>(() => {})
    await new Promise<void>((ok) => { Object.assign(window.navigation, { traverseTo: () => { ok(); return { committed: never, finished: never } } }); page.b.release() })
    Object.assign(window.navigation, { traverseTo: native })
    window.history.back()
    await quiet()
    expect([window.location.pathname, page.r.state.location.pathname]).toEqual(['/p', '/p'])
    const seen = visits()
    appBack()
    go('/x')
    await settle()
    expect(seen).toEqual(['/x'])
    expect(shape()).toBe('/0 /p [/x]')
  })
  it('Q21：古いブラウザーで、移った先へ帰す時は、1 つずつ進む（2 つ以上「進む」は、Chromium が捨てることがある）。途中の画面は出ない', async () => {
    legacy()
    const seen = visits()
    page.b.hold()
    appBack()
    go('/w')
    await settle()
    expect(seen).toEqual(['/w'])
    expect(shape()).toBe('/0 /p /a /b [/w]')
  })
  it('Q17：待たせた移動の行き先は、押した時の場所から数える（相対の行き先）', async () => {
    await page.r.navigate('/k/one')
    await returning()
    // 前に待っている置き換えで、行う時の場所が変わっている。
    go('/z/z/z', true)
    void page.r.navigate('../two', { relative: 'path' })
    await settle()
    expect(page.r.state.location.pathname).toBe('/k/two')
  })
  it('Q18：前の「戻る」がおそく着いても、移った先へ帰す時間を取り直すので、履歴の 1 件が抜けない', async () => {
    page.b.hold()
    appBack()
    go('/w')
    plainBack()
    await sleep(700)
    // 着いて、帰す動きを頼んだ所で、また止める。
    const native = window.navigation.traverseTo.bind(window.navigation)
    await new Promise<void>((ok) => { Object.assign(window.navigation, { traverseTo: (key: string) => { Object.assign(window.navigation, { traverseTo: native }); page.b.hold(); ok(); return native(key) } }); page.b.release() })
    // 待たせてから、合わせて 1 秒を過ぎる。
    await sleep(500)
    await settle()
    expect(shape()).toBe('/0 /p /a [/b] /w')
  })
  it('Q25：古いブラウザーで、1 つずつ帰している途中に人の「戻る」が入ったら、帰すのをやめ、次の「進む」は 1 つだけ進む', async () => {
    legacy()
    page.b.hold()
    appBack()
    go('/w')
    // 帰す 1 歩目を頼むより先に、人の「戻る」が入る。
    const real = vi.mocked(window.history.go).getMockImplementation()!
    vi.mocked(window.history.go).mockImplementationOnce((delta) => { window.history.back(); real(delta) })
    await settle()
    expect(shape()).toBe('/0 /p [/a] /b /w')
    window.history.forward()
    await settle()
    expect(shape()).toBe('/0 /p /a [/b] /w')
    expect(page.r.state.location.pathname).toBe('/b')
  })
  it('Q22：待たせた「戻る」（確かめの「移る」もふくむ）が、行う時にほかの場所へ移っても、あとから押した移動より後ろに回らない', async () => {
    const seen = visits()
    page.b.hold()
    appBack()
    go('/w')
    whenInPlace(() => go('/leave'))
    go('/later')
    await settle()
    expect(seen).toEqual(['/w', '/leave', '/later'])
    expect(shape()).toBe('/0 /p /a /b /w /leave [/later]')
  })
  it('Q23：前の「戻る」が取りやめられ、待っている「戻る」がある時に、人の「戻る」でほかの 1 件に着いたら、もう 1 つは戻らない', async () => {
    page.b.swallow()
    appBack()
    go('/w')
    go('/w2')
    plainBack()
    window.history.back()
    await quiet()
    await sleep(1400)
    await quiet()
    expect(shape()).toBe('/0 /p /a /b [/w] /w2')
  })
  it('Q24：帰している途中に「戻る」を押し、続けて人の「戻る」でほかの 1 件に着いたら、もう 1 つは戻らない', async () => {
    await S.T3!.enter({})
    const native = window.navigation.traverseTo.bind(window.navigation)
    const never = new Promise<never>(() => {})
    await new Promise<void>((ok) => { Object.assign(window.navigation, { traverseTo: () => { ok(); return { committed: never, finished: never } } }); page.b.release() })
    Object.assign(window.navigation, { traverseTo: native })
    plainBack()
    window.history.back()
    await quiet()
    await sleep(1400)
    await quiet()
    expect(shape()).toBe('/0 [/p] /a /b /w')
  })
})

// 続けて起きる順番：順番を混ぜて、いつも守ることを見る（種は決まっているので、落ちたら同じ順番でもう一度流せる）。
describe('順番を混ぜる', () => {
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
  for (let seed = 1; seed <= 60; seed++) {
    it(`R${seed}：頼んだ移動は、押した順に全部行い、アドレスと場所が合う`, async () => {
      if (seed % 4 === 0) {
        legacy()
      }
      const r = random(seed * 104729)
      const [asked, pushed, done, trace]: string[][] = [[], [], [], []]
      page.r.subscribe((s) => { const to = s.location.pathname; if (/^\/n\d/.test(to) && !done.includes(to)) { done.push(to) } })
      for (let i = 0; i < 8; i++) {
        // 3 本に 1 本は、アプリの操作だけ（人の「戻る」「進む」・止める、を混ぜない）。
        const x = seed % 3 === 0 ? r() * 0.65 : r()
        if (x < 0.45) {
          const to = `/n${i}`
          const swap = r() < 0.3
          trace.push(swap ? '置き換え' : '移る')
          asked.push(to)
          if (!swap) {
            pushed.push(to)
          }
          go(to, swap)
        } else if (x < 0.65) { trace.push('アプリの戻る'); appBack() }
        else if (x < 0.8) { trace.push('人の戻る'); window.history.back() }
        else if (x < 0.9) { trace.push('人の進む'); window.history.forward() }
        else { trace.push('止める'); page.r.getBlocker('g', ({ historyAction }) => historyAction === 'POP'); window.history.back(); window.addEventListener('popstate', () => setTimeout(() => page.r.deleteBlocker('g'), 0), { once: true }) }
        if (r() < 0.5) {
          await sleep(Math.floor(r() * 6))
        }
      }
      await quiet()
      page.r.deleteBlocker('g')
      // 知らせが来ない形は、1 秒の上限で移る。
      for (let i = 0; i < 40 && (done.length < asked.length || page.r.state.location.pathname !== window.location.pathname); i++) {
        await sleep(50)
      }
      await quiet()
      const note = `${trace.join('→')}｜${shape()}`
      expect(done.toSorted(), note).toEqual(asked.toSorted())
      // 置き換えは、待っている移動を追いこすことがある（今の 1 件を、すぐ書きかえるため）。足す移動どうしは、押した順。
      expect(done.filter((to) => pushed.includes(to)), note).toEqual(pushed)
      expect(page.r.state.location.pathname + page.r.state.location.search, note).toBe(window.location.pathname + window.location.search)
      // アプリの操作だけなら、最後に押した移る先が必ず出る（人の「戻る」とほぼ同時の形は、着くまで分からないので別）。
      if (seed % 3 === 0 && trace.at(-1) === '移る') {
        expect(window.location.pathname, note).toBe(pushed.at(-1))
      }
    })
  }
})
