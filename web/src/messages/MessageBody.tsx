import { Component, memo, type ReactNode } from 'react'
import Markdown, { type Components, type Options } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkCjkFriendlyStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import { readBodyCache, writeBodyCache } from '../lib/bodyCache.ts'
import {
  inlineCodeKeepingNewlines,
  prepareSource,
  rehypeDropBlockNewlines,
  remarkDisableConstructs,
  remarkKeepEscapes,
  remarkRaiseChat,
  remarkStrikethroughTree,
} from '../lib/markdown.ts'

const rehypePlugins = [rehypeDropBlockNewlines]

// 1 行のコードの中の改行を残す（Q-111）。
const remarkRehypeOptions = { handlers: { inlineCode: inlineCodeKeepingNewlines } } as Options['remarkRehypeOptions']

const components: Components = {
  // リンクは新しいタブで開く。開いた先のページから、このタブを操作されないようにする（Q-104）。
  // 読み上げだけの文は、本文をコピーしたときに入らないよう、選べない形にする（CSS の visually-hidden）。
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="visually-hidden">（新しいタブで開きます）</span>
    </a>
  ),
  // 番号つきの番号（書いたとおりの「2026.」など。Q-107）は、左の余白に出す。長い番号でもはみ出さないよう、
  // いちばん長い番号に合わせて、余白を広げる（ch は数字 1 つの幅）。
  // 空行の印（md-gap）など、部品が付けた className と style は、そのまま渡す（捨てると空行があかない）。
  ol: ({ node, className, style, children, start }) => {
    let longest = 1
    for (const child of node?.children ?? []) {
      if (child.type === 'element' && child.tagName === 'li') {
        longest = Math.max(longest, String(child.properties.dataMarker ?? '').length)
      }
    }
    return (
      // 番号の印を CSS で消している（list-style: none）と、Safari の読み上げが一覧と読まないことがあるので、
      // 一覧であることを role でも伝える。
      // oxlint-disable-next-line jsx-a11y/no-redundant-roles
      <ol role="list" start={start} className={className} style={{ ...style, paddingLeft: `${longest + 1}ch` }}>
        {children}
      </ol>
    )
  },
  // 複数行のコードは、枠の中で横にスクロールするので、キーボードでも入れるようにする（画面設計書 2 章）。
  // 中身が空の枠は、読むものがないので Tab で止めない。
  // ``` のあとに書いた文字（「js」など。Q-108）は、枠の上に出す。
  pre: ({ node, className, style, children }) => {
    const info = String(node?.properties.dataInfo ?? '')
    const empty = node?.properties.dataEmpty === 'true'
    const block = (
      <pre
        className={info === '' ? className : undefined}
        style={info === '' ? style : undefined}
        tabIndex={empty ? undefined : 0}
        role={empty ? undefined : 'group'}
        aria-label={empty ? undefined : info === '' ? 'コード' : `コード（${info}）`}
      >
        {children}
      </pre>
    )
    if (info === '') {
      return block
    }
    return (
      <div className={className ? `md-code ${className}` : 'md-code'} style={style}>
        <p className="md-code-info">{info}</p>
        {block}
      </div>
    )
  },
}

// 一度読んだ本文の結果は、覚えておいて使い回す（lib/bodyCache.ts。Q-106）。
// 結果を覚えるため、Markdown は画面の部品（<Markdown />）ではなく、ただの関数として呼ぶ。
// これが動くのは、react-markdown 10.1.0 の Markdown が、中で hooks（useState など）を使っていないため
// （hooks を使うのは、別の MarkdownHooks のほう。取り違えないこと）。
// hooks を使う版では、覚えがあるときだけ hooks を呼ばない形になり、React の決まりにそむいて壊れる
// （壊れても RawOnFailure が受け止め、書いたとおりの文字で出す）。
// そのため package.json では版を 10.1.0 に固定している。版を上げるときは、中で hooks を使っていないかを確かめること。
function renderBody(body: string): ReactNode {
  const hit = readBodyCache(body)
  if (hit !== undefined) {
    return hit
  }
  const prepared = prepareSource(body)
  const result: ReactNode = prepared.raw
    ? null
    : Markdown({
        children: prepared.text,
        // 読み取りの順番：使わない記法を止める → 日本語の太字・打ち消し → \ を残す
        // → このアプリの直し（置きかえた仮の文字を戻す・空白・番号など）→ 改行をそのまま改行に。
        remarkPlugins: [
          remarkDisableConstructs,
          remarkCjkFriendly,
          // 「~」1 つは「10~20」のように文の中で使うので、打ち消しは「~~」だけにする。
          [remarkCjkFriendlyStrikethrough, { singleTilde: false }],
          remarkStrikethroughTree,
          remarkKeepEscapes,
          [remarkRaiseChat, { source: body }],
          remarkBreaks,
        ] as Options['remarkPlugins'],
        rehypePlugins,
        remarkRehypeOptions,
        components,
        skipHtml: true,
      })
  writeBodyCache(body, result)
  return result
}

type Props = { body: string; className?: string }

// メッセージの本文を、マークダウン（F-15）として出す。
// 本文と見た目の印が同じなら、出し直さない（入力欄に 1 文字打つたびに、会話の全部のメッセージを
// 読み直すと、長いメッセージが並んだ会話で、打つのが遅くなるため）。
export const MessageBody = memo(function MessageBody({ body, className }: Props) {
  const name = className ? `msg-body ${className}` : 'msg-body'
  return (
    // 本文が変わったら、失敗の受け止め役も作り直す（直った本文は、また見せ方を試す）。
    <RawOnFailure key={body} body={body} className={name}>
      <BodyContent body={body} className={name} />
    </RawOnFailure>
  )
})

// 読み取りは、この部品の中で行う（失敗したとき、外側の受け止め役が受け止められるように）。
function BodyContent({ body, className }: { body: string; className: string }) {
  const content = renderBody(body)
  if (content === null) {
    // マークダウンとして読まない本文（強調の記号が多すぎる、など。Q-106）は、書いたとおりの文字で出す。
    return <div className={`${className} msg-body-raw`}>{body}</div>
  }
  return <div className={className}>{content}</div>
}

type FailureProps = { body: string; className: string; children: ReactNode }

// 見せ方の途中で失敗したら、そのメッセージだけ、書いたとおりの文字で出す（Q-106）。
// ほかのメッセージ・画面全体は、今までどおり出る。
// 失敗を受け止める仕組みは、React ではクラスの形でしか書けない。
class RawOnFailure extends Component<FailureProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error) {
    console.error('メッセージの本文を見せられませんでした', error)
  }

  render() {
    if (this.state.failed) {
      return <div className={`${this.props.className} msg-body-raw`}>{this.props.body}</div>
    }
    return this.props.children
  }
}
