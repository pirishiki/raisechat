import { parseAst } from 'rolldown/parseAst'
import { describe, expect, it } from 'vitest'

// ラジオの決まりの、機械の検査（L-128・Q-794）。
// React はラジオの選びを click で受けるので、lib/keepInput.ts（input を守る）が届かない。押しの途中で画面が描き直されると、
// 選びが黙って戻る。だから、ラジオは onChange と同じ処理を onClick にも付ける（2 回動くので、同じ値を入れるだけの処理にする）。
// チェックの欄は、2 回動くと元に戻ってしまう。今は 1 つもないので、増えたら落として、その時に守り方を決める。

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

// type を式で書く・{...何か} で渡すので、何の欄になるかを読めない input を置いてよいファイル。
const UNREADABLE_ALLOWED = ['./components/PasswordInput.tsx']

function createdInputProblems(call: Node): string[] {
  const callee = call.callee as Node
  const name = callee.type === 'Identifier' ? callee.name : (callee.property as Node | undefined)?.name
  const [tag, props] = call.arguments as Node[]
  // document.createElement('input') は React の欄ではない（引数が 1 つ）。
  if (name !== 'createElement' || tag?.type !== 'Literal' || tag.value !== 'input' || props === undefined) {
    return []
  }
  const entries = props.type === 'ObjectExpression' ? (props.properties as Node[]) : null
  const typeValue = entries?.find((p) => p.type === 'Property' && (p.key as Node).name === 'type')?.value as Node | undefined
  if (entries === null || entries.some((p) => p.type === 'SpreadElement') || (typeValue !== undefined && typeValue.type !== 'Literal')) {
    return ["createElement('input') の type を読めない（radio かもしれない）"]
  }
  const type = String(typeValue?.value).toLowerCase()
  return type === 'radio' || type === 'checkbox' ? [`createElement で ${type} を作らない（JSX の input に書く）`] : []
}

function problemsOf(code: string, path: string): { radios: number; problems: string[] } {
  const problems: string[] = []
  let radios = 0
  const lineOf = (node: Node) => `${path}:${code.slice(0, node.start).split('\n').length}`
  walk(parseAst(code, { lang: path.endsWith('.ts') ? 'ts' : 'tsx' }, path) as unknown as Node, (node) => {
    // React の createElement('input', …) で作る欄（.ts でも書ける）。画面の部品は JSX で書くので、ラジオ・チェックは認めない。
    if (node.type === 'CallExpression') {
      problems.push(...createdInputProblems(node).map((what) => `${lineOf(node)}：${what}`))
      return
    }
    if (node.type !== 'JSXOpeningElement') {
      return
    }
    const attrs = node.attributes as Node[]
    const attr = (name: string) => attrs.find((a) => a.type === 'JSXAttribute' && (a.name as Node).name === name)
    const where = lineOf(node)
    const typeValue = attr('type')?.value as Node | undefined
    // ブラウザーは type の大文字・小文字を分けないので、小文字にそろえて比べる。
    const type = typeValue?.type === 'Literal' ? String(typeValue.value).toLowerCase() : null
    if ((node.name as Node).name !== 'input') {
      // 部品（<Input type="radio">）に包むと、下の見方が届かない。
      if (type === 'radio' || type === 'checkbox') {
        problems.push(`${where}：input でない部品に type="${type}"。ラジオは input にじかに書く`)
      }
      return
    }
    const spread = attrs.some((a) => a.type === 'JSXSpreadAttribute')
    if (type === null && (typeValue !== undefined || spread) && !UNREADABLE_ALLOWED.includes(path)) {
      problems.push(`${where}：type を読めない input（radio かもしれない）`)
    }
    if (type === 'checkbox') {
      problems.push(`${where}：checkbox が増えた。onClick を付けると元に戻るので、守り方を決め直す`)
    }
    if (type !== 'radio') {
      return
    }
    radios++
    // あとに書いた {...何か} は、onChange・onClick を上書きできる。
    const handler = attrs.findIndex((a) => a.type === 'JSXAttribute' && ['onChange', 'onClick'].includes((a.name as Node).name as string))
    if (handler >= 0 && attrs.slice(handler).some((a) => a.type === 'JSXSpreadAttribute')) {
      problems.push(`${where}：ラジオの onChange・onClick のうしろに {...何か} がある（上書きできる）`)
    }
    // 書いてある文字をそのまま比べる（同じ関数・同じ引数）。
    const text = (name: string) => {
      const value = attr(name)?.value as Node | undefined
      return value === undefined ? null : code.slice(value.start, value.end).replace(/\s+/g, '')
    }
    const change = text('onChange')
    if (change === null || text('onClick') !== change) {
      problems.push(`${where}：ラジオは、onChange と onClick の両方に、同じ処理を付ける`)
    }
  })
  return { radios, problems }
}

const sources = import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../**/*.d.ts', '!../**/*.test.ts', '!../**/*.test.tsx', '!../test/**'], { query: '?raw', import: 'default', eager: true })
const all = Object.entries(sources).map(([path, text]) => problemsOf(text, path.replace('../', './')))

describe('検3：ラジオは onChange と同じ処理を onClick にも持つ', () => {
  it('製品のラジオは全部そうなっていて、checkbox と、type を読めない input は増えていない', () => {
    expect(all.flatMap((one) => one.problems)).toEqual([])
  })

  it('製品のコードを読めている（ラジオを 3 か所見つける）', () => {
    expect(all.reduce((n, one) => n + one.radios, 0)).toBe(3)
  })

  it('.ts のファイルも読んでいる', () => {
    expect(Object.keys(sources).filter((path) => path.endsWith('.ts')).length).toBeGreaterThan(0)
  })

  const check = (jsx: string, path = './a.tsx') => problemsOf(`const x = ${jsx}`, path).problems.length
  it.each<[string, string]>([
    ['onClick がない', '<input type="radio" onChange={() => pick(1)} />'],
    ['onChange がない', '<input type="radio" onClick={() => pick(1)} />'],
    ['中身が違う', '<input type="radio" onChange={() => pick(1)} onClick={(e) => e.stopPropagation()} />'],
    ['引数が違う', '<input type="radio" onChange={() => pick(1)} onClick={() => pick(2)} />'],
    ['checkbox', '<input type="checkbox" onChange={f} onClick={f} />'],
    ['式の type', '<input type={kind} />'],
    ['広げて渡す', '<input {...props} />'],
  ])('検査の検査：%s は落ちる', (_name, jsx) => {
    expect(check(jsx)).toBeGreaterThan(0)
  })

  it.each<[string, string]>([
    ['createElement で作るラジオ（.ts でも書ける）', "createElement('input', { type: 'radio', onChange: f })"],
    ['createElement で作るチェック', "React.createElement('input', { type: 'checkbox' })"],
    ['createElement に広げて渡す', "createElement('input', { ...props })"],
    ['createElement の式の type', "createElement('input', { type: kind })"],
    ['部品に type="radio"', '<Input type="radio" onChange={f} />'],
    ['大文字の type', '<input type="Radio" onChange={f} />'],
    ['後ろで広げて上書きできる', '<input type="radio" onChange={f} onClick={f} {...rest} />'],
  ])('検査の検査（すり抜ける書き方）：%s は落ちる', (_name, jsx) => {
    expect(check(jsx)).toBeGreaterThan(0)
  })

  it('検査の検査：正しい形と、ほかの欄は拾わない', () => {
    const good = ['<input type="radio" onChange={() => pick(1)} onClick={() => pick(1)} />', '<input type="radio" onChange={pick} onClick={pick} />', '<input type="text" />', '<input />', '<textarea {...props} />']
    expect(good.map((jsx) => check(jsx))).toEqual([0, 0, 0, 0, 0])
    expect(check('<input {...props} type={visible ? "text" : "password"} />', './components/PasswordInput.tsx')).toBe(0)
  })
})
