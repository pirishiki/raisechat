// メンション（機能定義書の F-18。要件定義書の Q-168）。
//
// 本文の中の「@ユーザー ID」「@channel」を、マークダウンとして読み取った形の「文字」の所だけから見つける。
// コード（1 行のコード・コードの囲み）・リンク（URL をそのまま書いたものも、[文字](URL) も）の中は見ない。
// 同じ部品を、①送るときに宛先を集める（findMentions）②表示で色をつける（MessageBody）の両方に使うので、
// 「通知が来たのに本文に色がつかない」「色がつくのに通知が来ない」が起きない。
// サーバーは、送られた宛先が本文に書いてあるか・会話に入っている人かを確かめてから使う。
import Markdown, { type Options } from 'react-markdown'
import type { Parent, PhrasingContent, Root, RootContent, Text } from 'mdast'
import { bodyRemarkPlugins, prepareSource } from './markdown.ts'

// 1 つのメッセージで宛先にできる人の数の上限（サーバーの MentionLimit と同じ。Q-168）。
export const mentionLimit = 50

// チャンネルの全員宛ての書き方 @channel の、@ のあとの言葉（A-04）。
export const channelWord = 'channel'

// ユーザー ID に使える文字か（英字・数字・_）。英大文字も入れる（@Raise も 1 つの言葉として読む）。
function isIdChar(c: string | undefined): boolean {
  return c !== undefined && /^[A-Za-z0-9_]$/.test(c)
}

// 文字の中のメンション 1 つ。start・end は、@ から言葉の終わりまで。id は小文字にそろえたもの。
export type MentionToken = { start: number; end: number; id: string }

// 文字の中から、メンションの書き方のものを見つける（F-18「メンションとみなす書き方」）。
//   - @ の前が ID の文字なら、メンションではない（a@raise.com）
//   - @ のあとの ID の文字が続く所までを 1 つの言葉として読み、3〜20 文字のものだけ（@raise_2x は raise_2x）
// 文字の点の始まりは、区切りとして扱う（前の点が強調などの記号で終わっているため）。
export function splitMentions(text: string): MentionToken[] {
  const out: MentionToken[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@' || isIdChar(text[i - 1])) {
      continue
    }
    let end = i + 1
    while (end < text.length && isIdChar(text[end])) {
      end++
    }
    const len = end - (i + 1)
    if (len >= 3 && len <= 20) {
      out.push({ start: i, end, id: text.slice(i + 1, end).toLowerCase() })
    }
    i = end - 1
  }
  return out
}

// 見つけたメンション。ids は重なりなし（channel は入れない）。並びは読み取りの部品が見つけた順で、
// 太字・斜体の中のものは本文の順とずれることがある（サーバーは 1 人ずつ確かめるので、並びは使わない）。
export type FoundMentions = { ids: string[]; channel: boolean }

// 表示のときの、色をつけるメンション。names は、ユーザー ID（小文字）→ 表示名（今いる宛先だけ）。
// channel は、@channel に色をつけるか（サーバーが @channel として使ったときだけ）。
export type MentionMarks = { names: ReadonlyMap<string, string>; channel: boolean }

type RemarkMentionsOptions = {
  // 見つけたメンションを受け取る（送るとき）。
  collect?: (found: MentionToken) => void
  // 色をつけるメンション（表示のとき）。
  marks?: MentionMarks
}

// マークダウンの木の、文字の点から、メンションを見つける（リンクの中は見ない。コードは文字の点ではないので、もともと見ない）。
// marks があれば、色をつけるメンションを「@表示名」の部品（span.mention）に置きかえる。
export function remarkMentions(options: RemarkMentionsOptions) {
  return (tree: Root) => {
    // 入れ子がとても深い木でも止まらないよう、自分で持つ一覧で順に見ていく（markdown.ts の walk と同じ考え）。
    const stack: Parent[] = [tree]
    while (stack.length > 0) {
      const parent = stack.pop()!
      const children = parent.children as RootContent[]
      for (let i = 0; i < children.length; i++) {
        const child = children[i]
        if (child.type === 'text') {
          const parts = replaceInText((child as Text).value, options)
          if (parts !== null) {
            children.splice(i, 1, ...(parts as RootContent[]))
            i += parts.length - 1
          }
        } else if (child.type !== 'link' && 'children' in child) {
          stack.push(child)
        }
      }
    }
  }
}

// 1 つの文字の点を見て、見つけたメンションを知らせ、色をつけるものは置きかえる。置きかえがなければ null。
function replaceInText(text: string, options: RemarkMentionsOptions): PhrasingContent[] | null {
  const tokens = splitMentions(text)
  if (tokens.length === 0) {
    return null
  }
  const parts: PhrasingContent[] = []
  let rest = 0
  for (const token of tokens) {
    options.collect?.(token)
    const marks = options.marks
    if (marks === undefined) {
      continue
    }
    const label = token.id === channelWord ? (marks.channel ? channelWord : undefined) : marks.names.get(token.id)
    if (label === undefined) {
      continue
    }
    if (token.start > rest) {
      parts.push({ type: 'text', value: text.slice(rest, token.start) })
    }
    parts.push(mentionNode(`@${label}`))
    rest = token.end
  }
  if (parts.length === 0) {
    return null
  }
  if (rest < text.length) {
    parts.push({ type: 'text', value: text.slice(rest) })
  }
  return parts
}

// 色のついたメンションの部品。木の中では「強調」の形を借り、画面には span.mention として出す
// （data.hName などは、木を画面の形に直す部品が読む決まりの印）。
function mentionNode(label: string): PhrasingContent {
  return {
    type: 'emphasis',
    children: [{ type: 'text', value: label }],
    data: { hName: 'span', hProperties: { className: ['mention'] } },
  }
}

// メッセージが、見ている人宛てのメンションを含むか（薄いオレンジの背景にする。F-18「見え方」）。
//   - 自分が書いたメッセージは、自分を @ していても入れない（自分宛ての @ は通知しない、と同じ考え）
//   - 名前で呼ばれた（今いる宛先）か、@channel（会話に入っているときだけ。のぞいているだけの人宛てではない）
//   - 返信に自分宛てのメンションがあるスレッドの親（Q-167。サーバーが数えたもの）
export function mentionsMe(
  message: { userId: number; mentions: readonly { id: number; active: boolean }[]; mentionsChannel: boolean; replyMentionsMe: boolean },
  viewerId: number,
  joined: boolean,
): boolean {
  if (message.replyMentionsMe) {
    return true
  }
  if (message.userId === viewerId) {
    return false
  }
  return (message.mentionsChannel && joined) || message.mentions.some((u) => u.id === viewerId && u.active)
}

// 書いたとおりの文字で出す本文（Q-106）の中の、色をつけるメンションの場所と表示名。
// マークダウンとして読まないので、コード・URL の中かは見分けず、本文全体から探す（Q-177）。
// 表示（MessageBody）と、送るときの宛先（findMentions）の両方がこれを使うので、色と通知が食いちがわない。
export function rawMentionParts(body: string, marks: MentionMarks): (string | { label: string })[] {
  const parts: (string | { label: string })[] = []
  let rest = 0
  for (const token of splitMentions(body)) {
    const label = token.id === channelWord ? (marks.channel ? channelWord : undefined) : marks.names.get(token.id)
    if (label === undefined) {
      continue
    }
    if (token.start > rest) {
      parts.push(body.slice(rest, token.start))
    }
    parts.push({ label: `@${label}` })
    rest = token.end
  }
  if (rest < body.length) {
    parts.push(body.slice(rest))
  }
  return parts
}

// 本文から、メンションの宛先を見つける（送る・編集で保存するとき。Q-168）。
// 表示と同じ読み取りを通す。書いたとおりの文字で出す本文（Q-106）と、読み取りに失敗した本文（表示でも
// 書いたとおりの文字で出す）は、本文全体から探す（Q-177。コード・URL の中かは見分けない。表示でも同じく色がつく）。
// ids は mentionLimit 人まで。
export function findMentions(body: string): FoundMentions {
  const found: FoundMentions = { ids: [], channel: false }
  const collect = (token: MentionToken) => {
    if (token.id === channelWord) {
      found.channel = true
    } else if (!found.ids.includes(token.id) && found.ids.length < mentionLimit) {
      found.ids.push(token.id)
    }
  }
  // 本文全体から探す（途中まで集めたものは捨てて、最初から）。
  const fromRaw = (): FoundMentions => {
    found.ids = []
    found.channel = false
    for (const token of splitMentions(body)) {
      collect(token)
    }
    return found
  }
  const prepared = prepareSource(body)
  if (prepared.raw) {
    return fromRaw()
  }
  try {
    // 読み取りだけが目当て（できた画面の形は使わない）。表示と同じ部品の並びに、見つける部品を足す。
    Markdown({
      children: prepared.text,
      remarkPlugins: bodyRemarkPlugins(body, [remarkMentions, { collect }]) as Options['remarkPlugins'],
      skipHtml: true,
    })
  } catch (error) {
    // 読み取りに失敗した本文は、表示でも書いたとおりの文字で出す（Q-106）ので、本文全体から探す（Q-177）。
    console.error('メンションを見つけられませんでした', error)
    return fromRaw()
  }
  return found
}
