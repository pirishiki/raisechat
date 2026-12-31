import { fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { parseAst } from 'rolldown/parseAst'
import { describe, expect, it, vi } from 'vitest'

// React の前提に頼る決まりの、機械の検査（Q-457・Q-459。画面設計書「機械の検査（rules.test.ts。…）」の最後の箇条）。
//
// なぜ：「部品がまだあるか」の印（useAliveRef。19 のファイルが使う）は、「部品が外れるまで、知らせの配達の中で印が正しい」という
// React の前提に頼っている。その前提を崩す書き方を、本番のコード（web/src の、テストのファイルを除く全部）に置かない。
//   react        ：Suspense・Activity・lazy・use・unstable_ で始まる名前
//   react-router ：Await・defer・ルートの lazy
//   react-dom    ：flushSync（使ってよいファイルは、下の FLUSH_SYNC_ALLOWED だけ。Q-459）
// 文字の検索ではなく、import を読み解いて見る（別名 `import { Suspense as S }`・名前空間 `import * as React` のあとの `React.lazy`・
// default import のあとのプロパティ・取り出し `const { lazy } = React` も止める）。
// 依存のライブラリ（package.json）を変えたときは、この一覧と前提を見直す。
//
// 読み取りには、rules.test.ts と同じ読み取り器（vite が使う rolldown の parseAst）を使う。
// 画面設計書は typescript パッケージの createSourceFile と書いたが、今の typescript は 7 系（ネイティブ版）で、
// 木を作る createSourceFile を持たない（node_modules/typescript/lib は version だけ）。

// 本番のコードを、文字のまま全部読む（テストのファイルと、test/ の下を除く）。
const sources = import.meta.glob<string>(['./**/*.ts', './**/*.tsx', '!./**/*.test.ts', '!./**/*.test.tsx', '!./test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
})

// flushSync を使ってよいファイル（Q-459）。
//   LoginPage・SignupPage：送る前に、パスワード欄を伏せ字に戻すため。
//   insertRange：入力欄に戻ってすぐのキーより先に、@ の候補を描き終えるため（2026-12-29）。タイマーと、本物のキーの合図からだけ呼ぶので、
//     知らせの配達に割りこまない。それを守る検査は、下の「キーの合図を作らない」と、unread.alive.test.tsx。
//   MessageAttachments：動画の再生の操作を、押していない時に、その場で出すため（L-189）。あとで描くと、描くまでの間に始まった押しに
//     操作が割りこむ。タイマーからだけ呼ぶので、知らせの配達に割りこまない。それを守る検査は、下の「動画の操作は、タイマーからだけ」。
const FLUSH_SYNC_ALLOWED = ['./pages/LoginPage.tsx', './pages/SignupPage.tsx', './lib/insertRange.ts', './messages/MessageAttachments.tsx']

type Node = { type: string; [k: string]: unknown }
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string'

type Family = 'react' | 'router' | 'dom'

// import 元の名前から、見る仲間を決める。
function familyOf(source: string): Family | null {
  if (source === 'react') {
    return 'react'
  }
  if (source === 'react-router' || source === 'react-router-dom' || source.startsWith('react-router/')) {
    return 'router'
  }
  if (source === 'react-dom') {
    return 'dom'
  }
  return null
}

// その仲間の中で、置いてはいけない名前か。flushSync は、使ってよいファイルでだけ許す。
function forbidden(family: Family, name: string, flushSyncAllowed: boolean): boolean {
  switch (family) {
    case 'react':
      return ['Suspense', 'Activity', 'lazy', 'use'].includes(name) || name.startsWith('unstable_')
    case 'router':
      return name === 'Await' || name === 'defer'
    case 'dom':
      return name === 'flushSync' && !flushSyncAllowed
  }
}

// 名前（Identifier の name・文字の Literal の value）を取り出す。取れなければ null。
function nameOf(node: unknown): string | null {
  if (!isNode(node)) {
    return null
  }
  if (node.type === 'Identifier' || node.type === 'JSXIdentifier') {
    return String(node.name)
  }
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value
  }
  return null
}

// コード 1 本を読んで、置いてはいけない書き方を、全部、読みやすい文で返す。
export function findAssumptionBreaks(text: string, file: string, flushSyncAllowed: boolean): string[] {
  const program = parseAst(text, { lang: 'tsx' }, file)
  const found: string[] = []
  const lineOf = (node: unknown): number => {
    const start = isNode(node) && typeof node.start === 'number' ? node.start : 0
    return text.slice(0, start).split('\n').length
  }
  const report = (node: unknown, what: string) => {
    found.push(`${file}:${lineOf(node)} ${what}`)
  }

  // 1 回目：import を全部読む。名前空間・default（Family を持つ名前）と、react-router を使うファイルかを覚える。
  const namespaces = new Map<string, Family>()
  let usesRouter = false
  const readImports = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(readImports)
      return
    }
    if (!isNode(node)) {
      return
    }
    if (node.type === 'ImportDeclaration') {
      const family = familyOf(String((node.source as Node).value))
      if (family === null) {
        return
      }
      if (family === 'router') {
        usesRouter = true
      }
      for (const spec of node.specifiers as Node[]) {
        if (spec.type === 'ImportSpecifier') {
          // 別名（as）があっても、元の名前（imported）で見る。
          const imported = nameOf(spec.imported)
          if (imported !== null && forbidden(family, imported, flushSyncAllowed)) {
            report(spec, `${String((node.source as Node).value)} の ${imported} を import している`)
          }
        } else {
          // default import・名前空間 import：あとの Local.名前 を見る。
          const local = nameOf(spec.local)
          if (local !== null) {
            namespaces.set(local, family)
          }
        }
      }
      return
    }
    for (const value of Object.values(node)) {
      if (typeof value === 'object' && value !== null) {
        readImports(value)
      }
    }
  }
  readImports(program)

  // 2 回目：書き方の全部を見る。
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(visit)
      return
    }
    if (!isNode(node)) {
      return
    }
    switch (node.type) {
      // 名前空間・default のあとのプロパティ：React.lazy・React['lazy']・ReactDOM.flushSync
      case 'MemberExpression':
      case 'JSXMemberExpression': {
        const object = nameOf(node.object)
        const family = object === null ? undefined : namespaces.get(object)
        // React['lazy'] のように [ ] で書いたときは、文字のものだけ名前とみなす（React[lazy] の lazy は、ただの変数）。
        const property =
          node.type === 'MemberExpression' && node.computed === true
            ? isNode(node.property) && node.property.type === 'Literal'
              ? nameOf(node.property)
              : null
            : nameOf(node.property)
        if (family !== undefined && property !== null && forbidden(family, property, flushSyncAllowed)) {
          report(node, `${object}.${property} を使っている`)
        }
        break
      }
      // 取り出し：const { lazy } = React
      case 'VariableDeclarator': {
        const init = nameOf(node.init)
        const family = init === null ? undefined : namespaces.get(init)
        const id = node.id
        if (family !== undefined && isNode(id) && id.type === 'ObjectPattern') {
          for (const prop of id.properties as Node[]) {
            const key = prop.type === 'Property' ? nameOf(prop.key) : null
            if (key !== null && forbidden(family, key, flushSyncAllowed)) {
              report(prop, `${init} から ${key} を取り出している`)
            }
          }
        }
        break
      }
      // 再び出す：export { lazy } from 'react'・export * from 'react'
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration': {
        const source = isNode(node.source) ? String(node.source.value) : null
        const family = source === null ? null : familyOf(source)
        if (source !== null && family !== null) {
          if (node.type === 'ExportAllDeclaration') {
            report(node, `${source} を export * している（置いてはいけない名前を、そのまま出してしまう）`)
          } else {
            for (const spec of node.specifiers as Node[]) {
              const local = nameOf(spec.local)
              if (local !== null && forbidden(family, local, flushSyncAllowed)) {
                report(spec, `${source} の ${local} を export している`)
              }
            }
          }
        }
        break
      }
      // 読みこみを遅らせる import('react')：どの名前を取るか追えないので、置かない。
      case 'ImportExpression': {
        const source = isNode(node.source) && node.source.type === 'Literal' ? String(node.source.value) : null
        if (source !== null && familyOf(source) !== null) {
          report(node, `import('${source}') を使っている（取り出す名前を追えない）`)
        }
        break
      }
      // ルートの lazy：{ path, lazy: () => import(…) }・<Route lazy={…} />（react-router を使うファイルだけ）
      case 'Property': {
        if (usesRouter && nameOf(node.key) === 'lazy' && isNode(node.value) && node.value.type !== 'Literal') {
          report(node, 'ルートの lazy を使っている')
        }
        break
      }
      case 'JSXAttribute': {
        if (usesRouter && nameOf(node.name) === 'lazy') {
          report(node, 'ルートの lazy（<Route lazy>）を使っている')
        }
        break
      }
    }
    for (const value of Object.values(node)) {
      if (typeof value === 'object' && value !== null) {
        visit(value)
      }
    }
  }
  visit(program)
  return found
}

describe('React の前提を崩す書き方を、本番のコードに置かない（Q-457・Q-459）', () => {
  it('本番のコードを読めている（検査が何も見ていない、を防ぐ）', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100)
    // useAliveRef を使う 19 のファイル。
    const users = Object.values(sources).filter((text) => text.includes('useAliveRef')).length
    expect(users).toBeGreaterThanOrEqual(19)
    expect(Object.keys(sources).every((path) => !path.includes('.test.') && !path.startsWith('./test/'))).toBe(true)
  })

  it('react の Suspense・Activity・lazy・use・unstable_*、react-router の Await・defer・ルートの lazy を、どこにも置かない', () => {
    const found = Object.entries(sources).flatMap(([path, text]) => findAssumptionBreaks(text, path, FLUSH_SYNC_ALLOWED.includes(path)))
    expect(found.filter((line) => !line.includes('flushSync'))).toEqual([])
  })

  it('flushSync（react-dom）は、使ってよいファイル（FLUSH_SYNC_ALLOWED）の外では使わない', () => {
    const found = Object.entries(sources).flatMap(([path, text]) => findAssumptionBreaks(text, path, FLUSH_SYNC_ALLOWED.includes(path)))
    expect(found.filter((line) => line.includes('flushSync'))).toEqual([])
  })

  it('キーの合図を、本番のコードから作らない（insertRange.ts の flushSync が、知らせの配達の中で呼ばれないように）', () => {
    const made = Object.entries(sources).filter(([, text]) => /\bKeyboardEvent\(|Event\(\s*['"`]key(down|up)/.test(text)).map(([path]) => path)
    expect(made).toEqual([])
  })

  it('動画の操作は、タイマーからだけ、その場で描く（MessageAttachments.tsx の flushSync が、知らせの配達の中で呼ばれないように）', () => {
    const text = sources['./messages/MessageAttachments.tsx']
    // flushSync を呼ぶのは show の中の 1 か所だけ。show は、setTimeout に渡すだけで、その場では呼ばない。
    expect(text.match(/\bflushSync\(/g)).toHaveLength(1)
    expect(text).toMatch(/const show = \(\) => \{[^}]*\}[^}]*flushSync\(/)
    const uses = text.match(/\bshow\b/g) ?? []
    const timers = text.match(/setTimeout\(show, /g) ?? []
    expect(timers.length).toBeGreaterThan(0)
    expect(uses).toHaveLength(timers.length + 1)
  })

  it('使ってよいファイルの一覧は、本当に flushSync を使っている（使わなくなったら、一覧から外す）', () => {
    for (const path of FLUSH_SYNC_ALLOWED) {
      expect(sources[path], `${path} がない（名前を変えたら、一覧も直す）`).toBeDefined()
      expect(sources[path]).toMatch(/\bflushSync\b/)
    }
  })

  it('一覧のファイルでも、flushSync 以外の置いてはいけない書き方は止める', () => {
    const found = Object.entries(sources)
      .filter(([path]) => FLUSH_SYNC_ALLOWED.includes(path))
      .flatMap(([path, text]) => findAssumptionBreaks(text, path, true))
    expect(found).toEqual([])
  })
})

// 検査の検査：わざと悪い書き方の小さな文字列を、同じ関数に通して、拾えることを確かめる。
// 拾えない検査は、何も止めていないのと同じ（別名・名前空間・default のプロパティで、すり抜けないか）。
describe('検査の検査（置いてはいけない書き方を、すり抜けずに拾う）', () => {
  const check = (code: string, allowed = false) => findAssumptionBreaks(code, 'sample.tsx', allowed)

  it.each<[string, string]>([
    ['名前つき import', "import { Suspense } from 'react'\nexport const x = Suspense"],
    ['別名（as）', "import { Suspense as S } from 'react'\nexport const x = <S />"],
    ['別名（as）で lazy', "import { lazy as L } from 'react'\nexport const x = L(() => import('./a'))"],
    ['名前空間のあとの React.lazy', "import * as React from 'react'\nexport const x = React.lazy(() => import('./a'))"],
    ['名前空間のあとの JSX（<React.Suspense>）', "import * as React from 'react'\nexport const x = <React.Suspense />"],
    ['default import のあとのプロパティ', "import React from 'react'\nexport const x = React.use"],
    ['別名の default import のあとのプロパティ', "import R from 'react'\nexport const x = R.Activity"],
    ['文字で書いたプロパティ', "import React from 'react'\nexport const x = React['lazy']"],
    ['unstable_ で始まる名前', "import { unstable_ViewTransition } from 'react'\nexport const x = unstable_ViewTransition"],
    ['unstable_ の別名', "import { unstable_ViewTransition as V } from 'react'\nexport const x = V"],
    ['名前空間のあとの unstable_', "import * as React from 'react'\nexport const x = React.unstable_useCacheRefresh"],
    ['取り出し（const { lazy } = React）', "import React from 'react'\nconst { lazy } = React\nexport const x = lazy"],
    ['use', "import { use } from 'react'\nexport const x = use"],
    ['react-router の Await', "import { Await } from 'react-router'\nexport const x = <Await />"],
    ['react-router の defer（別名）', "import { defer as d } from 'react-router'\nexport const x = d"],
    ['react-router の名前空間のあとの Await', "import * as RR from 'react-router'\nexport const x = <RR.Await />"],
    ['ルートの lazy（オブジェクト）', "import { createBrowserRouter } from 'react-router'\nexport const r = createBrowserRouter([{ path: '/', lazy: () => import('./a') }])"],
    ['ルートの lazy（<Route lazy>）', "import { Route } from 'react-router'\nexport const x = <Route path=\"/\" lazy={() => import('./a')} />"],
    ['flushSync（一覧の外）', "import { flushSync } from 'react-dom'\nexport const x = flushSync"],
    ['flushSync の別名', "import { flushSync as f } from 'react-dom'\nexport const x = f"],
    ['名前空間のあとの flushSync', "import * as D from 'react-dom'\nexport const x = D.flushSync"],
    ['default のあとの flushSync', "import ReactDOM from 'react-dom'\nexport const x = ReactDOM.flushSync"],
    ['再び出す（export { lazy } from）', "export { lazy } from 'react'"],
    ['再び出す（export *）', "export * from 'react'"],
    ['動く import（import("react")）', "export const x = import('react')"],
  ])('拾う：%s', (_name, code) => {
    expect(check(code), code).not.toEqual([])
  })

  it('flushSync は、使ってよいファイルでは拾わない（ほかは拾う）', () => {
    expect(check("import { flushSync } from 'react-dom'\nexport const x = flushSync", true)).toEqual([])
    expect(check("import { flushSync } from 'react-dom'\nimport { lazy } from 'react'\nexport const x = [flushSync, lazy]", true)).toHaveLength(1)
  })

  it.each<[string, string]>([
    ['ふつうの hook', "import { useState, useEffect, useRef } from 'react'\nexport const x = [useState, useEffect, useRef]"],
    ['名前空間の、ふつうの名前', "import * as React from 'react'\nexport const x = React.useState"],
    ['default の、ふつうの名前', "import React from 'react'\nexport const x = React.createElement"],
    ['別の仲間の lazy・use（react のものではない）', "import { lazy, use } from './mine'\nexport const x = [lazy, use]"],
    ['loading="lazy"（画像の属性）', "export const x = <img loading=\"lazy\" />"],
    ['react-router のふつうの名前', "import { Link, Outlet, useNavigate } from 'react-router'\nexport const x = [Link, Outlet, useNavigate]"],
    ['react を使わないファイルの lazy という名前の変数', "const lazy = 1\nexport const x = lazy"],
    ['プロパティ lazy（react-router を使わないファイル）', "export const x = { lazy: () => 1 }"],
    ['react-dom の createRoot', "import { createRoot } from 'react-dom/client'\nexport const x = createRoot"],
    ['use で始まる自分の hook', "import { useAliveRef } from './lib/useAliveRef.ts'\nexport const x = useAliveRef"],
  ])('拾わない：%s', (_name, code) => {
    expect(check(code), code).toEqual([])
  })
})

// lib/keepInput.ts（L-128）が頼る前提：同じ欄へ写し → もとの合図、と 2 回届いても、欄の文が同じなら onChange は 1 回。
// React を上げて崩れたら、1 回の入力で書きかけを 2 回書く・「押すたびに足す」が 2 回になるので、ここで気づく。
// 写しは、テストの準備（test/setup.ts の installKeepInput）が送る。
describe('React の前提：写しともとの合図で、文の欄の onChange は 1 回（L-128）', () => {
  it.each(['input', 'textarea'])('%s', (tag) => {
    const onChange = vi.fn()
    const { container } = render(createElement(tag, { defaultValue: '', onChange }))
    const seen = vi.fn()
    window.addEventListener('input', seen)
    fireEvent.input(container.querySelector(tag)!, { target: { value: 'あ' } })
    window.removeEventListener('input', seen)
    // 写しが本当に送られた（2 回届いた）うえで、1 回。
    expect(seen).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})
