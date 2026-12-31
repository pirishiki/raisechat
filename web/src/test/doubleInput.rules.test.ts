import { parseAst } from 'rolldown/parseAst'
import { describe, expect, it } from 'vitest'

// 写しで 2 回動く物を増やさない検査（L-128・検6）。
// lib/keepInput.ts は、欄の input の写し（選ぶ欄は change の写し）を 1 つ送る。React の onInput、欄に直接付けた input の聞き手、
// 選ぶ欄（select）の onChange は 2 回動くので、同じ値を入れるだけでない処理を書くと黙って 2 回足される。
// 増えたら落として、その時に決め直す。keepInput.ts の window の聞き手は、写しを送る本人なので数えない。

type Node = { type: string; start: number; end: number; [key: string]: unknown }
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string'

function walk(node: Node, visit: (n: Node) => void): void {
  visit(node)
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) {
        walk(child, visit)
      }
    }
  }
}

// 今の製品にある <select> の数（search/SearchPane.tsx の 2 つ。どちらも同じ値を入れるだけ）。
const SELECTS = 2
const KEEP_FILE = './lib/keepInput.ts'
// 会話の列の位置の係が返す物に onInput という名前がある（React の欄の onInput ではない）。
const ON_INPUT_KEY_ALLOWED: Record<string, number> = { './messages/keepView.ts': 1 }
// 合図の名前を変数で書く addEventListener（名前を読めないので、数で見張る）。どれも input は聞いていない。
// 名前が大文字の定数（〜_EVENT）の物は、定数の中身を別に見るので、ここには数えない。
const VARIABLE_NAME_ALLOWED: Record<string, number> = {
  './emoji/pickerClose.ts': 2,
  './lib/dragPointer.ts': 1,
  './lib/insertRange.ts': 1,
  './lib/repeatPress.ts': 1,
  './messages/MessagePane.tsx': 1,
}

type Found = { problems: string[]; selects: number; keepListeners: number }

// 'x'・`x`・'x' as const の中身。読めない式は null。
function textOf(node: Node | undefined): string | null {
  if (node === undefined) {
    return null
  }
  if (node.type === 'Literal') {
    return typeof node.value === 'string' ? node.value : null
  }
  if (node.type === 'TemplateLiteral') {
    const parts = node.quasis as { value: { cooked: string } }[]
    return (node.expressions as Node[]).length === 0 ? parts[0].value.cooked : null
  }
  return ['TSAsExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression'].includes(node.type) ? textOf(node.expression as Node) : null
}

// a.b・a['b'] の b。
function memberName(node: Node): string | null {
  if (node.type !== 'MemberExpression') {
    return null
  }
  const property = node.property as Node
  return node.computed === true ? textOf(property) : (property.name as string)
}

const isOnInput = (name: unknown) => name === 'onInput' || name === 'onInputCapture'

function scan(code: string, path: string): Found {
  const found: Found = { problems: [], selects: 0, keepListeners: 0 }
  const lineOf = (node: Node) => `${path}:${code.slice(0, node.start).split('\n').length}`
  const add = (node: Node, what: string) => found.problems.push(`${lineOf(node)}：${what}`)
  const callees = new Set<Node>()
  let onInputKeys = 0
  let variableNames = 0

  walk(parseAst(code, { lang: path.endsWith('.ts') ? 'ts' : 'tsx' }, path) as unknown as Node, (node) => {
    if (node.type === 'JSXOpeningElement') {
      if ((node.name as Node).name === 'select') {
        found.selects++
      }
      return
    }
    if (node.type === 'JSXAttribute') {
      if (isOnInput((node.name as Node).name)) {
        add(node, 'onInput は写しで 2 回動く')
      }
      return
    }
    // {...{ onInput: f }} や、あとで広げる物の中の onInput。
    if (node.type === 'Property') {
      const key = node.key as Node
      if (isOnInput(node.computed === true ? textOf(key) : (key.name ?? key.value))) {
        onInputKeys++
        if (onInputKeys > (ON_INPUT_KEY_ALLOWED[path] ?? 0)) {
          add(node, 'onInput という名前の中身が増えた（欄に広げて渡すと 2 回動く）')
        }
      }
      return
    }
    if (node.type === 'AssignmentExpression') {
      const name = memberName(node.left as Node)
      if (name === 'oninput' || isOnInput(name)) {
        add(node, `${name} への代入は写しで 2 回動く`)
      }
      return
    }
    // 合図の名前を並べて回す形に input を足すと、下の見方では読めない。
    if (node.type === 'ArrayExpression') {
      if ((node.elements as (Node | null)[]).some((e) => textOf(e ?? undefined) === 'input')) {
        add(node, "並びに 'input' がある（回して聞くと 2 回動く）")
      }
      return
    }
    if (node.type === 'VariableDeclarator') {
      if (/_EVENT$/.test(String((node.id as Node).name)) && textOf(node.init as Node | undefined) === 'input') {
        add(node, "合図の名前の定数が 'input'")
      }
      return
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee as Node
      callees.add(callee)
      const name = callee.type === 'Identifier' ? (callee.name as string) : memberName(callee)
      const [first, second] = node.arguments as Node[]
      if ((name === 'createElement' || name === 'jsx') && textOf(first) === 'select') {
        found.selects++
      }
      if (name === 'setAttribute' && textOf(first)?.toLowerCase() === 'oninput') {
        add(node, 'oninput の属性は写しで 2 回動く')
      }
      if (name !== 'addEventListener') {
        return
      }
      const event = textOf(first)
      if (event === 'input') {
        const own = path === KEEP_FILE && callee.type === 'MemberExpression' && (callee.object as Node).name === 'window' && second?.name === 'onInput'
        if (own && found.keepListeners === 0) {
          found.keepListeners++
        } else {
          add(node, 'input の聞き手は写しで 2 回動く')
        }
      } else if (event === null && !(first?.type === 'Identifier' && /_EVENT$/.test(String(first.name)))) {
        variableNames++
        if (variableNames > (VARIABLE_NAME_ALLOWED[path] ?? 0)) {
          add(node, "合図の名前を読めない addEventListener が増えた（'input' かもしれない）")
        }
      }
      return
    }
    // const on = el.addEventListener.bind(el) のように、別の名前にすると読めない（呼び出しは先に通るので callees にある）。
    if (node.type === 'MemberExpression' && memberName(node) === 'addEventListener' && !callees.has(node)) {
      add(node, 'addEventListener を別の名前にしている')
    }
  })
  return found
}

function judge(files: Record<string, string>): Found {
  const all = Object.entries(files).map(([path, code]) => scan(code, path))
  const total: Found = {
    problems: all.flatMap((one) => one.problems),
    selects: all.reduce((n, one) => n + one.selects, 0),
    keepListeners: all.reduce((n, one) => n + one.keepListeners, 0),
  }
  if (total.selects > SELECTS) {
    total.problems.push(`<select> が ${total.selects} 個（${SELECTS} 個まで）。onChange が 2 回動くので、決め直す`)
  }
  return total
}

const sources = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../**/*.d.ts', '!../**/*.test.ts', '!../**/*.test.tsx', '!../test/**'], { query: '?raw', import: 'default', eager: true }),
  ).map(([path, text]) => [path.replace('../', './'), text]),
)

describe('検6：写しで 2 回動く物を増やさない', () => {
  const product = judge(sources)

  it('製品に、onInput と、欄に直接付けた input の聞き手は 0 件', () => {
    expect(product.problems).toEqual([])
  })

  it('製品の <select> は 2 つ', () => {
    expect(product.selects).toBe(SELECTS)
  })

  it('製品のコードを読めている（数えない keepInput.ts の window の聞き手を 1 つ見つける）', () => {
    expect(product.keepListeners).toBe(1)
  })

  const problems = (code: string, path = './a.tsx') => judge({ [path]: code }).problems.length

  it.each<[string, string]>([
    ['onInput を足した', 'const x = <input onInput={f} />'],
    ['欄に input の聞き手を足した', "el.addEventListener('input', f)"],
    ['select が 3 つ', 'const x = <><select /><select /><select /></>'],
  ])('検査の検査：%s は落ちる', (_name, code) => {
    expect(problems(code)).toBeGreaterThan(0)
  })

  it.each<[string, string]>([
    ['onInputCapture', 'const x = <div onInputCapture={f} />'],
    ['部品に onInput', 'const x = <Field onInput={f} />'],
    ['物を広げて渡す', 'const x = <input {...{ onInput: f }} />'],
    ['先に作った物を広げる', 'const p = { onInput: f }\nconst x = <input {...p} />'],
    ['createElement の onInput', "createElement('input', { onInput: f })"],
    ['oninput への代入', 'el.oninput = f'],
    ["['oninput'] への代入", "el['oninput'] = f"],
    ['oninput の属性', "el.setAttribute('oninput', 'f()')"],
    ['ref の中の聞き手', "const x = <input ref={(el) => el?.addEventListener('input', f)} />"],
    ['逆引用符の名前', 'el?.addEventListener(`input`, f)'],
    ['as const の名前', "el.addEventListener('input' as const, f)"],
    ["['addEventListener']", "el['addEventListener']('input', f)"],
    ['物の名前なし', "addEventListener('input', f)"],
    ['document の聞き手', "document.addEventListener('input', f, true)"],
    ['並びを回して聞く', "for (const k of ['keydown', 'input']) el.addEventListener(k, f)"],
    ['変数の名前', 'el.addEventListener(kind, f)'],
    ['定数の名前が input', "const TYPED_EVENT = 'input'"],
    ['別の名前にする', 'const on = el.addEventListener.bind(el)'],
    ['createElement の select', "const x = <><select /><select /></>\ncreateElement('select')"],
  ])('検査の検査（すり抜ける書き方）：%s は落ちる', (_name, code) => {
    expect(problems(code)).toBeGreaterThan(0)
  })

  it('検査の検査：keepInput.ts でも、window の 1 つのほかは数える', () => {
    const own = "window.addEventListener('input', onInput, true)"
    expect(problems(own, KEEP_FILE)).toBe(0)
    expect(problems(own)).toBe(1)
    expect(problems(`${own}\n${own}`, KEEP_FILE)).toBe(1)
    expect(problems("el.addEventListener('input', onInput)", KEEP_FILE)).toBe(1)
    expect(problems("window.addEventListener('input', other)", KEEP_FILE)).toBe(1)
  })

  it('検査の検査：正しい形は拾わない', () => {
    const good = [
      'const x = <><input onChange={f} /><select /><select /></>',
      "el.addEventListener('keydown', f)",
      "el.removeEventListener('input', f)",
      'window.addEventListener(OUTBOX_EVENT, f)',
      'keepViewRef.current?.onInput(e)\nconst onInput = (e) => kv.onInput(e)',
    ]
    expect(good.map((code) => problems(code))).toEqual([0, 0, 0, 0, 0])
    expect(problems('const api = { onInput }', './messages/keepView.ts')).toBe(0)
  })
})
