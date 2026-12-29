import { parseAst } from 'rolldown/parseAst'

// 画面のコード（.tsx）から、押しを聞いている要素を全部拾う（L-189。使うのは repeatPress.rules.test.ts）。
// 文字のまま探すと取りこぼすので、rules.test.ts と同じ読み取り器（rolldown の parseAst）で、JSX を木の形に読む。

// 押しで動く聞き方。キー（onKeyDown）は、入れ物でまとめて聞く所が多いので、ここでは見ない。
const PRESS_HANDLER = /^on(?:Click|DoubleClick|MouseDown|MouseUp|PointerDown|PointerUp|TouchStart|TouchEnd)(?:Capture)?$/

export type Pressed = {
  line: number
  // 小文字で始まればふつうの要素、大文字で始まれば部品の名前。
  tag: string
  // 文字で書いてある属性。式で書いてある属性は、中の文字（1 つだけの時）か、空の文字。
  attrs: Record<string, string>
  handlers: string[]
}

type Node = { type: string; start: number; [key: string]: unknown }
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

// 式の中の文字を全部拾う（role={open ? 'menu' : undefined} など）。
function textsIn(value: unknown): string[] {
  const texts: string[] = []
  if (isNode(value)) {
    walk(value, (n) => {
      if (n.type === 'Literal' && typeof n.value === 'string') {
        texts.push(n.value)
      }
    })
  }
  return texts
}

function nameOf(node: unknown): string {
  if (!isNode(node)) {
    return ''
  }
  return node.type === 'JSXMemberExpression' ? `${nameOf(node.object)}.${nameOf(node.property)}` : String(node.name)
}

export function pressedElements(text: string, path: string): Pressed[] {
  const found: Pressed[] = []
  const lineAt = (at: number) => text.slice(0, at).split('\n').length
  walk(parseAst(text, { lang: 'tsx' }, path) as unknown as Node, (node) => {
    // { onClick: … } を作って渡す書き方（<div {...props}>）は、どの要素に付くかを読めないので、部品と同じく一覧で決める。
    if (node.type === 'Property' && isNode(node.key) && PRESS_HANDLER.test(String(node.key.name ?? node.key.value)) && isNode(node.value) && node.value.type !== 'AssignmentPattern' && node.shorthand !== true) {
      found.push({ line: lineAt(node.start), tag: '{…}', attrs: {}, handlers: [String(node.key.name ?? node.key.value)] })
    }
    if (node.type !== 'JSXOpeningElement') {
      return
    }
    const attrs: Record<string, string> = {}
    const handlers: string[] = []
    for (const a of node.attributes as Node[]) {
      if (a.type !== 'JSXAttribute') {
        continue
      }
      const name = nameOf(a.name)
      if (PRESS_HANDLER.test(name)) {
        handlers.push(name)
      } else {
        const texts = textsIn(a.value)
        attrs[name] = texts.length === 1 ? texts[0] : ''
      }
    }
    if (handlers.length > 0) {
      found.push({ line: lineAt(node.start), tag: nameOf(node.name), attrs, handlers })
    }
  })
  return found
}
