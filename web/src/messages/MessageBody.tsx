import { Component, Fragment, memo, type ReactNode } from 'react'
import Markdown, { type Components, type Options } from 'react-markdown'
import type { MentionUser } from '../api/messages.ts'
import { readBodyCache, writeBodyCache } from '../lib/bodyCache.ts'
import { bodyRemarkPlugins, inlineCodeKeepingNewlines, prepareSource, rehypeDropBlockNewlines } from '../lib/markdown.ts'
import { rawMentionParts, remarkMentions, type MentionMarks } from '../lib/mentions.ts'
import { useNameOf, useSeedPeople } from '../lib/roster.tsx'
import { rehypeSearchMarks } from '../search/searchMarks.ts'
import { findHits, type HitRange } from '../search/searchWords.ts'

const rehypePlugins = [rehypeDropBlockNewlines]

const noMentions: readonly MentionUser[] = []
const noWords: readonly string[] = []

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
function renderBody(body: string, marks: MentionMarks | undefined, words: readonly string[]): ReactNode {
  // 色をつけるメンション・検索の言葉が違えば、同じ本文でも見た目が違うので、覚える名札に入れる。
  const markPart = marks === undefined ? '' : marksKey(marks)
  const wordPart = words.length === 0 ? '' : JSON.stringify(words)
  const key = markPart === '' && wordPart === '' ? body : `${markPart}\u0000${wordPart}\u0000${body}`
  const hit = readBodyCache(key)
  if (hit !== undefined) {
    return hit
  }
  const prepared = prepareSource(body)
  const result: ReactNode = prepared.raw
    ? null
    : Markdown({
        children: prepared.text,
        // 部品の並びは、メンションを見つける処理（lib/mentions.ts の findMentions）と同じ（lib/markdown.ts）。
        // 色をつけるメンション（F-18）があれば、その部品も通す。
        remarkPlugins: bodyRemarkPlugins(
          body,
          marks === undefined ? undefined : [remarkMentions, { marks }],
        ) as Options['remarkPlugins'],
        // 検索の結果では、当たった言葉を囲む部品も通す（S-06。メンションが「@表示名」になったあとで比べる）。
        rehypePlugins: words.length === 0 ? rehypePlugins : [...rehypePlugins, [rehypeSearchMarks, { words }]],
        remarkRehypeOptions,
        components,
        skipHtml: true,
      })
  writeBodyCache(key, result)
  return result
}

// 色をつけるメンションを、覚える名札の文字にする（並びによらず同じ文字になるよう、ID の順に並べる）。
function marksKey(marks: MentionMarks): string {
  const names = [...marks.names.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify([marks.channel, names])
}

// 宛先から、色をつけるメンションを作る（F-18「見え方」）。今ワークスペースにいる人だけ。どれもなければ undefined。
// 名前は名簿の今の表示名を使う（F-03「反映」。nameOf）。
function toMarks(
  mentions: readonly MentionUser[] | undefined,
  channel: boolean | undefined,
  nameOf: (id: number, fallback: string) => string,
): MentionMarks | undefined {
  const names = new Map<string, string>()
  for (const user of mentions ?? []) {
    if (user.active) {
      names.set(user.loginId.toLowerCase(), nameOf(user.id, user.displayName))
    }
  }
  if (names.size === 0 && channel !== true) {
    return undefined
  }
  return { names, channel: channel === true }
}

type Props = {
  body: string
  className?: string
  // 名前で呼ばれた宛先と、@channel を使ったか（サーバーが使ったものだけに色をつける。F-18）。
  mentions?: readonly MentionUser[]
  mentionsChannel?: boolean
  // 検索の結果で、色をつける言葉（S-06）。会話の列では渡さない。
  searchWords?: readonly string[]
}

// メッセージの本文を、マークダウン（F-15）として出す。
// 本文と見た目の印が同じなら、出し直さない（入力欄に 1 文字打つたびに、会話の全部のメッセージを
// 読み直すと、長いメッセージが並んだ会話で、打つのが遅くなるため）。
export const MessageBody = memo(function MessageBody({ body, className, mentions, mentionsChannel, searchWords = noWords }: Props) {
  const name = className ? `msg-body ${className}` : 'msg-body'
  useSeedPeople(mentions ?? noMentions)
  const nameOf = useNameOf()
  // 名簿が変わるたびに作り直す（nameOf は描くたびに新しくなる）。出し直しの重さは、下の覚えた結果（marksKey）で避ける。
  const marks = toMarks(mentions, mentionsChannel, nameOf)
  return (
    // 本文が変わったら、失敗の受け止め役も作り直す（直った本文は、また見せ方を試す）。
    <RawOnFailure key={body} body={body} className={name} marks={marks} words={searchWords}>
      <BodyContent body={body} className={name} marks={marks} words={searchWords} />
    </RawOnFailure>
  )
})

// 読み取りは、この部品の中で行う（失敗したとき、外側の受け止め役が受け止められるように）。
type BodyProps = { body: string; className: string; marks: MentionMarks | undefined; words: readonly string[] }

function BodyContent({ body, className, marks, words }: BodyProps) {
  const content = renderBody(body, marks, words)
  if (content === null) {
    // マークダウンとして読まない本文（強調の記号が多すぎる、など。Q-106）は、書いたとおりの文字で出す。
    return <RawBody body={body} className={className} marks={marks} words={words} />
  }
  return <div className={className}>{content}</div>
}

// 書いたとおりの文字で出す本文。宛先のメンションだけは「@表示名」にして色をつける（Q-177）。
function RawBody({ body, className, marks, words }: BodyProps) {
  const parts = marks === undefined ? [body] : rawMentionParts(body, marks)
  // 当たりは、メンションの前後の文字をつないだ、見えている文字全体で探す（マークダウンの本文と同じ。
  // 「@鈴木 次郎」に続く「さん」を「次郎さん」で探しても、囲みがつく）。囲むのは、切れ端ごと。
  const shown = parts.map((part) => (typeof part === 'string' ? part : part.label))
  const hits = findHits(shown.join(''), words)
  // 切れ端ごとの、全体の中の始まりの位置。
  const starts: number[] = []
  shown.reduce((pos, text) => {
    starts.push(pos)
    return pos + text.length
  }, 0)
  return (
    <div className={`${className} msg-body-raw`}>
      {parts.map((part, i) => {
        const inner = withHits(shown[i], hits, starts[i])
        return typeof part === 'string' ? (
          <Fragment key={i}>{inner}</Fragment>
        ) : (
          <span key={i} className="mention">
            {inner}
          </span>
        )
      })}
    </div>
  )
}

// 書いたとおりの文字で出す本文の切れ端 1 つ（全体の中で from から始まる）の、当たった所を <mark> で囲む
// （S-06。マークダウンの本文は rehypeSearchMarks が囲む）。hits は全体の中の位置。
function withHits(text: string, hits: readonly HitRange[], from: number): ReactNode {
  const to = from + text.length
  // この切れ端にかかる範囲だけを、切れ端の中の位置にする。
  const local = hits
    .filter((h) => h.start < to && h.end > from)
    .map((h) => ({ start: Math.max(h.start, from) - from, end: Math.min(h.end, to) - from }))
  if (local.length === 0) {
    return text
  }
  const out: ReactNode[] = []
  let at = 0
  for (const h of local) {
    if (h.start > at) out.push(text.slice(at, h.start))
    out.push(
      <mark key={h.start} className="search-hit">
        {text.slice(h.start, h.end)}
      </mark>,
    )
    at = h.end
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

type FailureProps = BodyProps & { children: ReactNode }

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
      return <RawBody body={this.props.body} className={this.props.className} marks={this.props.marks} words={this.props.words} />
    }
    return this.props.children
  }
}
