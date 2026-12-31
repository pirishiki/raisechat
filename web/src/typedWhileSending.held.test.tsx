import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { POST, WS, attach, button, click, go, installGoneHooks, later, lineBack, offline, openThread, release, setup, start, threadBox, type, type Answer, type X } from './test/goneWorld.ts'
import { LEFT, SENDING, floats, frames, heldNotes, heldShape, lefts, says } from './test/heldNotes.ts'
import { flush, pass, until } from './test/heldClock.ts'
import { installViewport } from './test/mobileWorld.tsx'
import { BACK, CANCEL, COPY, RESEND, attachMain, composer, press, sendMain } from './test/thinStates.ts'
import { NEXT, SENT, answers, field, queryField, rereadList, sending, sent, setJoined, stored, thin } from './test/thinWorld.ts'
import { THIN_NAME, threadColumn, tmk } from './test/threadWorld.tsx'

// L-204 の Q-956・Q-980・Q-981：止まった薄いメッセージがある間に「送信」・Enter を押すと、入力欄の下の文（K9）が目立ち、もう一度読み上げる。
// 浮かぶ知らせ（K7）は、薄いメッセージのボタンを隠すので出さない。場面は docs/matrix-typed-while-sending.md の「K9」。

installGoneHooks()

// jsdom には scrollIntoView がない。呼ばれた相手と、その時のフォーカスを覚える（本当に動くかは、本物のブラウザーで見る）。
let shows: { el: Element; how: unknown; focus: Element | null }[] = []
beforeEach(() => {
  shows = []
  const value = vi.fn(function (this: Element, how: unknown) {
    shows.push({ el: this, how, focus: document.activeElement })
  })
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value })
})
afterEach(() => void Reflect.deleteProperty(Element.prototype, 'scrollIntoView'))

type Column = { name: string; box: () => HTMLTextAreaElement; comp: () => HTMLElement; thin: () => HTMLElement }
const MAIN: Column = { name: '本流', box: field, comp: composer, thin: () => thin() as HTMLElement }
const THREAD: Column = {
  name: 'スレッド',
  box: threadBox,
  comp: () => threadBox().closest('.composer') as HTMLElement,
  thin: () => within(threadColumn()).getByRole('listitem', { name: THIN_NAME }),
}
const sendIn = (c: Column) => button(c.comp(), '送信')
async function send(c: Column, x: X, answer: Answer) {
  await type(c.box(), SENT)
  const h = x.hold(POST)
  await click(sendIn(c))
  await until(() => expect(h.hit).toBe(true))
  await release(() => h.go(answer))
}
const byWay = {
  press: (c: Column) => click(sendIn(c)),
  enter: async (c: Column) => {
    fireEvent.keyDown(c.box(), { key: 'Enter' })
    await flush(6)
  },
}

// 止まった薄いメッセージの 4 つの種類。
const kinds: [string, (c: Column, x: X) => Promise<void>, string[]][] = [
  ['T1', (c, x) => send(c, x, offline), [RESEND, CANCEL]],
  [
    'T2',
    async (c, x) => {
      await send(c, x, offline)
      x.failOnce(POST, answers.unreadable)
      await click(button(c.thin(), RESEND))
    },
    [RESEND, COPY, CANCEL],
  ],
  [
    'T3',
    async (c, x) => {
      x.slow(WS)
      await send(c, x, answers.notFound)
    },
    [RESEND, BACK, CANCEL],
  ],
  ['T4', (c, x) => send(c, x, answers.tooLong), [BACK, CANCEL]],
]
const cells = [MAIN, THREAD].flatMap((c) =>
  kinds.flatMap(([kind, make, names]) => (['press', 'enter'] as const).map((how) => [`${c.name}：${kind}：${how === 'press' ? '「送信」' : 'Enter'}`, { c, other: c === MAIN ? THREAD : MAIN, make, names, how }] as const)),
)

describe('28：止まった薄いメッセージがある間に押すと、欄の下の文が目立つ', () => {
  it.each(cells)('%s', async (_n, { c, other, make, names, how }) => {
    const x = setup()
    await start()
    await openThread()
    await make(c, x)
    expect([...c.thin().querySelectorAll('.msg-failed button')].map((b) => b.textContent)).toEqual(names)
    await type(other.box(), 'もう片方の文')
    await type(c.box(), NEXT)
    const otherHtml = other.comp().innerHTML
    const p = lefts(c.comp())[0]
    expect(heldShape(c.comp())).toBe('なし')
    x.mark()
    await byWay[how](c)

    // すぐ、枠と明るい文字。読み上げの箱は空で先に出る。
    expect(heldShape(c.comp())).toBe('目立つ')
    expect(says(c.comp()).map((el) => [el.getAttribute('role'), el.textContent])).toEqual([['status', '']])
    expect(frames(c.comp())[0]).toHaveAttribute('aria-hidden', 'true')
    expect(document.activeElement).toBe(c.box())
    await pass(99)
    expect(says(c.comp())[0]?.textContent).toBe('')
    await pass(1)
    expect(says(c.comp())[0]?.textContent).toBe(LEFT)
    const first = { frame: frames(c.comp())[0], say: says(c.comp())[0] }

    // 2 回目：枠は 0.1 秒消えて付き直し、箱も空から入り直す。文は消えず、明るいまま。
    await byWay[how](c)
    expect(heldShape(c.comp())).toBe('目立つ（枠は付け直し中）')
    expect(says(c.comp())[0]?.textContent).toBe('')
    expect(says(c.comp())[0]).not.toBe(first.say)
    await pass(100)
    expect(heldShape(c.comp())).toBe('目立つ')
    expect(says(c.comp())[0]?.textContent).toBe(LEFT)
    expect(frames(c.comp())[0]).not.toBe(first.frame)

    // 見えている文は、最初から同じ物。もう片方の列は変わらない。送ってもいない。
    expect(lefts(c.comp())).toEqual([p])
    expect(lefts(c.comp())[0]).toBe(p)
    expect(p).toHaveAttribute('role', 'status')
    expect(other.comp().innerHTML).toBe(otherHtml)
    expect(document.activeElement).toBe(c.box())
    expect(x.count(POST)).toBe(0)
    expect(c.box().value).toBe(NEXT)

    // 目立ちが終わったあとに押すと、また枠がすぐ出る。
    await type(c.box(), '')
    expect(heldShape(c.comp())).toBe('なし')
    await type(c.box(), NEXT)
    expect(heldShape(c.comp())).toBe('なし')
    await byWay[how](c)
    expect(heldShape(c.comp())).toBe('目立つ')
  })

  it('両方の列で止まっている：片方ずつ目立ち、片方を終わらせても、もう片方は残る', async () => {
    const x = setup()
    await start()
    await openThread()
    for (const c of [MAIN, THREAD]) {
      await send(c, x, answers.tooLong)
      await type(c.box(), NEXT)
      await byWay.press(c)
    }
    await pass(100)
    const kept = [frames(MAIN.comp())[0], says(MAIN.comp())[0]]
    expect([heldShape(MAIN.comp()), heldShape(THREAD.comp())]).toEqual(['目立つ', '目立つ'])
    await type(THREAD.box(), '')
    expect([heldShape(MAIN.comp()), heldShape(THREAD.comp())]).toEqual(['目立つ', 'なし'])
    expect([frames(MAIN.comp())[0], says(MAIN.comp())[0]]).toEqual(kept)
  })

  it('文が入る前（0.1 秒より前）に続けて押しても、箱は 1 つで、最後に押してから 0.1 秒で入る（27）', async () => {
    const x = setup()
    await start()
    await sent(x, offline)
    await type(field(), NEXT)
    await sendMain()
    await pass(60)
    await sendMain()
    expect(heldNotes()).toHaveLength(1)
    await pass(60)
    expect(heldShape()).toBe('目立つ（枠は付け直し中）')
    expect(says()[0]?.textContent).toBe('')
    await pass(40)
    expect(heldShape()).toBe('目立つ')
    expect(says()[0]?.textContent).toBe(LEFT)
  })
})

describe('29：目立ちが残る出来事・終わる出来事', () => {
  // 目立たせて、文が入るまで待つ。
  const lit = async (x: X, answer: Answer = answers.tooLong) => {
    await start()
    await sent(x, answer)
    await type(field(), NEXT)
    await sendMain()
    await pass(100)
    expect(heldShape()).toBe('目立つ')
    return { frame: frames()[0], say: says()[0], p: lefts()[0] }
  }
  // 薄いメッセージは残っているので、文はふつうの形で残る。時間がたっても、ひとりでに目立たない。
  const plain = async () => {
    for (const wait of [0, 500]) {
      await later(wait)
      expect(heldShape()).toBe('なし')
      expect(lefts()).toHaveLength(1)
    }
  }

  it('打つ・絵文字の窓・コピー・時間がたつ：残る', async () => {
    const x = setup()
    await lit(x)
    const now = { frame: frames()[0], say: says()[0] }
    await type(field(), `${NEXT}の続き`)
    await click(within(composer()).getByRole('button', { name: '絵文字を入れる' }))
    await later(30_000)
    expect(heldShape()).toBe('目立つ')
    expect({ frame: frames()[0], say: says()[0] }).toEqual(now)
  })

  it('添付が 10 個をこえるので戻せない：残る', async () => {
    const x = setup()
    await start()
    for (let i = 0; i < 10; i += 1) await attachMain('done', `f${i}.png`, 600 + i)
    await sent(x, answers.tooLong)
    await attachMain('done', 'one.png', 700)
    await sendMain()
    await pass(100)
    const say = says()[0]
    await press(BACK)
    expect(screen.queryByText(/添付が 10 個をこえるので戻せません/)).not.toBeNull()
    expect(heldShape()).toBe('目立つ')
    expect(says()[0]).toBe(say)
  })

  it('読み直しで先に片づいた送信の、遅れた返事が来る：残る', async () => {
    const x = setup()
    await start()
    const late = await sending(x, '前に送った文')
    x.w.msgs.push(tmk(6, { body: '前に送った文', client_key: stored().pending?.clientKey as string }))
    await rereadList()
    await until(() => expect(thin()).toBeNull())
    await sent(x, answers.tooLong)
    await type(field(), NEXT)
    await sendMain()
    await pass(100)
    const say = says()[0]
    await release(() => late.go(offline))
    await later(100)
    expect(heldShape()).toBe('目立つ')
    expect(says()[0]).toBe(say)
  })

  it('文も添付もなくなる：終わる。添付が残っていれば残る', async () => {
    const x = setup()
    await lit(x)
    await attach(true, document.body)
    await type(field(), '')
    expect(heldShape()).toBe('目立つ')
    await click(composer().querySelector('.attach-remove') as HTMLElement)
    await plain()
  })

  it('「もう一度送る」：待つ間は文も消える。また失敗しても、ひとりでに目立たない', async () => {
    const x = setup()
    await lit(x, offline)
    const h = x.hold(POST)
    await press(RESEND)
    expect(h.hit).toBe(true)
    expect(heldShape()).toBe('なし')
    expect(lefts()).toHaveLength(0)
    await release(() => h.go(offline))
    await plain()
  })

  it.each([
    ['「入力欄に戻す」', (_x: X) => press(BACK)],
    ['「取り消す」', (_x: X) => press(CANCEL)],
    [
      '同じ合言葉の行が届く',
      async (x: X) => {
        x.w.msgs.push(tmk(6, { body: SENT, client_key: stored().pending?.clientKey as string }))
        await rereadList()
      },
    ],
  ] as const)('%s：薄いメッセージがなくなるので、文ごと消える', async (_n, does) => {
    const x = setup()
    await lit(x)
    await does(x)
    await until(() => expect(thin()).toBeNull())
    expect(heldShape()).toBe('なし')
    expect(lefts()).toHaveLength(0)
  })

  it('会話を移って戻る：ふつうの形', async () => {
    await lit(setup())
    await go(8)
    expect(heldShape()).toBe('なし')
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    await plain()
  })

  it('入力欄がなくなって、戻る：ふつうの形', async () => {
    const x = setup()
    setJoined(x, true)
    await lit(x)
    setJoined(x, false)
    await rereadList()
    await until(() => expect(queryField()).toBeNull())
    // 「参加する」の枠の中の短い文は、目立たせない。
    expect(heldShape()).toBe('なし')
    setJoined(x, true)
    await rereadList()
    await until(() => expect(queryField()).not.toBeNull())
    await plain()
  })

  // 読み直しはばらけて来るので、押したあとの 0.1 秒に当たることがある。
  it.each(['押したばかり', '目立っている間に、また押した'])('%s：枠と読み上げの文が入る前の 0.1 秒に、外されたと分かる：欄ごと消え、戻ってもひとりでに目立たない', async (when) => {
    const x = setup()
    setJoined(x, true)
    await start()
    await sent(x, answers.tooLong)
    await type(field(), NEXT)
    if (when !== '押したばかり') {
      await sendMain()
      await pass(100)
    }
    // 読み直しは 150ms あと。99ms で押すので、押してから 51ms に当たる。
    setSpreadForTest(() => 150)
    setJoined(x, false)
    lineBack()
    await flush(6)
    await pass(99)
    expect(queryField()).not.toBeNull()
    await sendMain()
    expect(heldShape()).toBe(when === '押したばかり' ? '目立つ' : '目立つ（枠は付け直し中）')
    await pass(99)
    await flush(6)
    expect(queryField()).toBeNull()
    expect(heldShape()).toBe('なし')
    expect(heldNotes()).toHaveLength(0)
    await later(500)
    expect(heldShape()).toBe('なし')
    setJoined(x, true)
    await rereadList()
    await until(() => expect(queryField()).not.toBeNull())
    await plain()
  })

  it('列が隠れて、戻る：ふつうの形', async () => {
    const view = installViewport(false)
    await lit(setup())
    await openThread()
    await view.setNarrow(true)
    await flush(6)
    expect(heldShape()).toBe('なし')
    await view.setNarrow(false)
    await flush(6)
    await plain()
  })
})

describe('30：浮かぶ知らせと目立ちが入れ替わる', () => {
  it('浮く → 止まると消える → 押すと目立つ → もう一度送ると終わる → 押すと浮く', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await sendMain()
    await pass(100)
    expect(heldShape()).toBe('浮く')
    expect(floats()[0]?.textContent).toBe(SENDING)
    await release(() => h.go(offline))
    expect(heldShape()).toBe('なし')
    expect(lefts()).toHaveLength(1)
    await sendMain()
    expect(heldShape()).toBe('目立つ')
    const again = x.hold(POST)
    await press(RESEND)
    expect(again.hit).toBe(true)
    expect(heldShape()).toBe('なし')
    await sendMain()
    await pass(100)
    expect(heldShape()).toBe('浮く')
  })
})

describe('Q-980・Q-981：文が見える所まで動かすのは、押した時の 1 回だけ', () => {
  it.each(['press', 'enter'] as const)('%s：入力欄にフォーカスを戻したあとに、欄の下の文を 1 回だけ。あとからは動かさない', async (how) => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await type(field(), NEXT)
    field().blur()
    shows = []
    await byWay[how](MAIN)
    expect(shows).toEqual([{ el: lefts()[0], how: { block: 'nearest' }, focus: field() }])
    await pass(100)
    await type(field(), `${NEXT}の続き`)
    await later(1000)
    await type(field(), '')
    await later(500)
    expect(shows).toHaveLength(1)
    // もう一度押せば、その時にまた 1 回。
    await type(field(), NEXT)
    await byWay[how](MAIN)
    expect(shows).toHaveLength(2)
  })

  it('送っている間（浮かぶ知らせ）・欄が空の時は、動かさない', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    shows = []
    await sendMain()
    await pass(100)
    await release(() => h.go(offline))
    await type(field(), '')
    await byWay.enter(MAIN)
    expect(shows).toEqual([])
  })
})
