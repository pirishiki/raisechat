/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseAst } from 'rolldown/parseAst'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeKeepInputForTest } from './lib/keepInput.ts'

// 欄を守るしくみ（lib/keepInput.ts。L-128）が、入口で「いちばん先」に付くことの機械の検査。
// input を先に聞く物が 1 つでもあると効かなくなり、画面を見ても気づけないため。

type Node = { type: string; [k: string]: unknown }

// 検1（書き方）：main.tsx の、import のあとの最初の文が installKeepInput() で、呼ぶのは 1 回だけ。
// ほかの見張りの名前は並べない（増えても、順番が変わっても、この形のまま効く）。
function keepInputIsFirst(code: string): boolean {
  const body = (parseAst(code, { lang: 'tsx' }) as unknown as { body: Node[] }).body
  const first = body.find((node) => node.type !== 'ImportDeclaration')
  const call = first?.type === 'ExpressionStatement' ? (first.expression as Node) : undefined
  const isCall = call?.type === 'CallExpression' && (call.callee as Node).name === 'installKeepInput'
  return isCall && (code.match(/^[ \t]*installKeepInput\(/gm)?.length ?? 0) === 1
}

const main = readFileSync(resolve(process.cwd(), 'src/main.tsx'), 'utf8').replaceAll('\r\n', '\n')

describe('検1：入口の書き方', () => {
  it('製品の main.tsx は、import のあとの最初の文で、1 回だけ付けている /N1', () => {
    expect(keepInputIsFirst(main)).toBe(true)
  })

  const GOOD = "import a from 'a'\ninstallKeepInput()\ninstallTabStart()\ninstallDropGuard()\n"
  it.each<[string, string, boolean]>([
    ['いちばん先', GOOD, true],
    ['見張りが、うしろに足された', `${GOOD}installNewGuard()\n`, true],
    ['落とす見張りが、前に移った', GOOD.replace('installKeepInput()', 'installDropGuard()\ninstallKeepInput()'), false],
    ['新しい見張りが、前に足された', GOOD.replace('installKeepInput()', 'installNewGuard()\ninstallKeepInput()'), false],
    ['直に付けた聞き手が前にある', GOOD.replace('installKeepInput()', "window.addEventListener('input', () => {})\ninstallKeepInput()"), false],
    ['ほかの文が前にある', GOOD.replace('installKeepInput()', 'const router = 1\ninstallKeepInput()'), false],
    ['ない', GOOD.replace('installKeepInput()\n', ''), false],
    ['コメントだけ', GOOD.replace('installKeepInput()', '// installKeepInput()'), false],
    ['2 回', `${GOOD}installKeepInput()\n`, false],
  ])('検査の検査：%s /N3', (_name, code, want) => {
    expect(keepInputIsFirst(code)).toBe(want)
  })

  it('検査の検査：今の main.tsx の順番を入れかえる（落とす見張りを前へ）と落ちる /N3', () => {
    const moved = main.replace('\ninstallDropGuard()\n', '\n').replace('\ninstallKeepInput()\n', '\ninstallDropGuard()\ninstallKeepInput()\n')
    expect(moved).not.toBe(main)
    expect(keepInputIsFirst(moved)).toBe(false)
  })
})

type Listener = { who: string; type: string; fn: unknown }

// 検2（動かす）：読みこむ間に付いた聞き手を、順に控える。import の中で聞く部品も、別の見張りの中で聞くものも見える。
async function listenersWhile(load: () => Promise<unknown>): Promise<Listener[]> {
  const log: Listener[] = []
  const real = EventTarget.prototype.addEventListener
  const spy = vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (this: EventTarget, ...args: Parameters<typeof real>) {
    const who = this === document ? 'document' : this instanceof Element ? `#${this.id}` : (this as { document?: unknown }).document === document ? 'window' : 'ほか'
    log.push({ who, type: args[0], fn: args[1] })
    return real.apply(this, args)
  } as typeof real)
  // このテストの window は、window だけ別の関数を持つので、上の控えには入らない。
  const own = window.addEventListener
  window.addEventListener = ((...args: Parameters<typeof own>) => {
    log.push({ who: 'window', type: args[0], fn: args[1] })
    own.apply(window, args)
  }) as typeof own
  try {
    await load()
  } finally {
    window.addEventListener = own
    spy.mockRestore()
  }
  return log
}

// テストの準備（test/setup.ts）が先に読みこんだ部品は、読みこみ直されないので、読みこまれた時に付ける聞き手が控えに入らない。
// 本物の画面と同じく、全部の部品をはじめから読みこむ形にしてから控える。
async function listenersWhileFresh(load: () => Promise<unknown>): Promise<Listener[]> {
  vi.resetModules()
  return listenersWhile(load)
}

// window の最初の input の聞き手が keepInput の物で、window・document にほかの input の聞き手がないこと。だめな所を並べて返す。
function problemsOf(log: Listener[], keep: unknown): string[] {
  const inputs = log.filter((l) => l.type === 'input' && (l.who === 'window' || l.who === 'document'))
  const first = inputs.find((l) => l.who === 'window')
  const others = inputs.filter((l) => l.fn !== keep).map((l) => `${l.who} の input を、ほかの物が聞いている：${(l.fn as { name?: string }).name || String(l.fn).slice(0, 80)}`)
  return [...(first?.fn === keep ? [] : ['window の最初の input の聞き手が、keepInput ではない']), ...others]
}

// 部品をはじめから読みこむ形にして、keepInput が付ける関数そのものを調べる。
// このあと読みこむ main.tsx は、ここで読みこんだ keepInput を使う。
async function freshKeep(): Promise<{ fn: unknown; install: () => void }> {
  removeKeepInputForTest()
  vi.resetModules()
  const fresh = await import('./lib/keepInput.ts')
  const log = await listenersWhile(async () => fresh.installKeepInput())
  fresh.removeKeepInputForTest()
  return { fn: log[0]!.fn, install: fresh.installKeepInput }
}

describe('検2：入口を動かす', () => {
  afterEach(() => removeKeepInputForTest())

  it('控えが効いている', async () => {
    const log = await listenersWhile(async () => {
      window.addEventListener('beforeinput', () => {}, { once: true })
      document.addEventListener('beforeinput', () => {}, { once: true })
    })
    expect(log.map((l) => `${l.who}:${l.type}`)).toEqual(['window:beforeinput', 'document:beforeinput'])
  })

  it('今の main.tsx を読みこむと、window の input の最初が keepInput で、ほかの input の聞き手はない（落とす見張りはうしろ） /N2', async () => {
    const { fn: keep } = await freshKeep()
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    document.body.innerHTML = '<div id="root"></div>'
    const log = await listenersWhile(async () => {
      await import('./main.tsx')
      await new Promise((r) => setTimeout(r, 200))
    })
    expect(problemsOf(log, keep)).toEqual([])
    // 控えが効いている印（React の根の聞き手が見えている）。
    expect(log.some((l) => l.who === '#root' && l.type === 'input')).toBe(true)
  })

  it('検査の検査：テストの準備が先に読みこんだ部品の聞き手も、控えに入る /N4', async () => {
    // setup.ts が先に読みこんだ部品（lib/tabStore など）と同じ形を作る。
    await import('./test/listensOnImport.ts')
    const log = await listenersWhileFresh(async () => void (await import('./test/listensOnImport.ts')))
    expect(log.map((l) => `${l.who}:${l.type}`)).toEqual(['window:input'])
  })

  it('検査の検査：読みこまれた時に window で input を聞く部品があると、名前を出して落ちる /N4', async () => {
    const { fn: keep, install } = await freshKeep()
    const log = await listenersWhile(async () => {
      await import('./test/listensOnImport.ts')
      install()
    })
    expect(problemsOf(log, keep)).toEqual([
      'window の最初の input の聞き手が、keepInput ではない',
      'window の input を、ほかの物が聞いている：heardOnImport',
    ])
  })
})
