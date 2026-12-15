import { parseAst } from 'rolldown/parseAst'
import { describe, expect, it } from 'vitest'
import { NOT_USER_KEY_KINDS, USER_KEY_KINDS } from '../lib/tabMemory.ts'

// 画面のコードの書き方の決まりを、機械で確かめるテスト。
// レビューで同じ形の指摘が 2 回続いたものを、ここに足していく（文章の決まりだけだと、次に書くときにまた漏れる）。

// 画面のコード（テストを除く）を、文字のまま全部読む。
const sources = import.meta.glob<string>(['../**/*.tsx', '!../**/*.test.tsx', '!../test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
})

describe('押せない間のボタンは、disabled ではなく aria-disabled にする', () => {
  // なぜ：disabled にしたボタンは、フォーカス（キーボードで今いる場所）を持てない。
  // キーボードで押した人のフォーカスが、押した瞬間にどこにもなくなり、画面の頭からやり直しになる。
  // aria-disabled なら、「押せない」と伝えたまま、フォーカスはボタンに残る
  // （押されても何もしないように、押したときの処理の入り口で止めること）。
  //
  // disabled を使ってよい所は、理由と一緒に、ここに書く。数も決める（増えたら、このテストが落ちる）。
  const allowed: Record<string, { count: number; why: string }> = {
    '../messages/MessagePane.tsx': {
      count: 1,
      why: '「送信」は、文が空の間も押せない。送ったあとのフォーカスは、入力欄へ移している（機能定義書 F-11）',
    },
  }

  it('画面のコードを読めている', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(5)
    for (const path of Object.keys(allowed)) {
      expect(sources[path], `${path} がない（名前を変えたら、上の一覧も直す）`).toBeDefined()
    }
  })

  it('決めた所のほかに、disabled= を書いていない', () => {
    const found: Record<string, number> = {}
    for (const [path, text] of Object.entries(sources)) {
      // 「aria-disabled=」は数えない（前の文字が - や英数字のものを外す）。
      const count = (text.match(/(?<![-\w])disabled=/g) ?? []).length
      if (count > 0) {
        found[path] = count
      }
    }
    const expected = Object.fromEntries(Object.entries(allowed).map(([path, rule]) => [path, rule.count]))

    expect(found).toEqual(expected)
  })
})

describe('検索の画面（S-06）の待っている間のボタンも、aria-disabled にする（N3）', () => {
  // 上の「disabled= を書いていない」は、search/ の下も数える（決めた所に入っていないので、書けば落ちる）。
  // ここでは、それに加えて、検索の画面のコードに、待っている間のボタンの文があるなら、同じファイルに aria-disabled があることを確かめる。
  // 検索の画面がまだない間は、何も確かめない（作られたあとに効く）。
  const searchSources = Object.entries(sources).filter(([path]) => path.startsWith('../search/'))

  it('「探しています…」「読み込んでいます…」を書いたファイルには、aria-disabled がある', () => {
    for (const [path, text] of searchSources) {
      if (/探しています…|読み込んでいます…/.test(text)) {
        expect(text, `${path}：待っている間のボタンは aria-disabled にする`).toMatch(/aria-disabled/)
      }
    }
  })

  it('search/ の下に、disabled= を書いていない', () => {
    for (const [path, text] of searchSources) {
      expect((text.match(/(?<![-\w])disabled=/g) ?? []).length, path).toBe(0)
    }
  })
})

describe('「まだ画面にあるか」の印は、useAliveRef だけで付け外しする', () => {
  // なぜ：useEffect の後片づけで印を外すと、画面を書き換えたあと少し遅れて外れる。そのすき間に前の人の返事が届くと、
  // 新しい人の画面が前の人の場所へ移る（12-13 に workspaces.test.tsx の C-11「作る」がまれに落ちて見つかった）。
  // useAliveRef（lib/useAliveRef.ts）は、画面の書き換えと同じ瞬間（useLayoutEffect）に外す。
  it('画面のコードの中で、aliveRef.current に自分で書きこんでいない', () => {
    const found = Object.entries(sources)
      .filter(([, text]) => /aliveRef\.current\s*=(?!=)/.test(text))
      .map(([path]) => path)
    expect(found).toEqual([])
  })
})

// lib の中の、ブラウザに覚える部品（.ts）を、文字のまま全部読む。
const libSources = import.meta.glob<string>(['../lib/*.ts', '!../lib/*.test.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
})

describe('ブラウザに覚えるものは、ログアウトで消す一覧に入れる（Q-67）', () => {
  // なぜ：ログアウトで消すのは、lib/tabMemory.ts の一覧にある種類だけ。新しく覚える種類を足して、
  // 一覧に足し忘れると、ログアウトしても残る（気づきにくい）。

  it('lib の中の「raisechat:種類」は、全部、消す一覧か「消さない一覧（理由つき）」にある', () => {
    expect(Object.keys(libSources).length).toBeGreaterThan(3)
    const kinds = new Set<string>()
    for (const text of Object.values(libSources)) {
      for (const match of text.matchAll(/raisechat:([a-z-]+)/g)) {
        kinds.add(match[1])
      }
    }
    const listed = new Set<string>([...USER_KEY_KINDS, ...Object.keys(NOT_USER_KEY_KINDS)])
    const missing = [...kinds].filter((k) => !listed.has(k))
    expect(missing, 'lib/tabMemory.ts の USER_KEY_KINDS か NOT_USER_KEY_KINDS に足す').toEqual([])
  })

  it('sessionStorage に書く lib の関数は、ログアウトした人の分を書かない（関数ごとに isClosed で止める）', () => {
    // isClosed で止めなくてよい関数は、理由と一緒にここに書く（「ファイル名:関数名」）。
    const allowed: Record<string, string> = {
      'invite.ts:markAutoJoin': 'ログイン・登録に成功した直後に、その人の印を置く（ログアウトした人の古い画面からは呼ばれない）',
      'invite.ts:canRememberCreateKey': '書けるかを試すだけ（その場で消す）',
      'tabGuard.ts:writeWritten': '書いたときの回数の表。書く部品が、止める確かめを通って書けたあとにだけ呼ぶ（noteWritten）',
      'messageDrafts.ts:storeEntries': 'writeMessageDraft（isClosed で止めている）と forgetMessageDrafts（消すだけ）の中から呼ぶ',
      'attachmentUploads.ts:forgetAttachmentDrafts': '消すだけ（古い入れ物を除いた残りを書き直す。新しく足すことはない）',
    }
    const missing: string[] = []
    const used = new Set<string>()
    for (const [path, text] of Object.entries(libSources)) {
      const file = path.replace('../lib/', '')
      // 関数ごとに切り分ける（「function 名前(」から、次の「function 名前(」の手前まで）。
      const starts = [...text.matchAll(/function (\w+)\(/g)]
      starts.forEach((start, i) => {
        const body = text.slice(start.index, starts[i + 1]?.index ?? text.length)
        if (!/sessionStorage\.setItem\(/.test(body)) {
          return
        }
        const name = `${file}:${start[1]}`
        if (allowed[name] !== undefined) {
          used.add(name)
        } else if (!/isClosed\(/.test(body)) {
          missing.push(name)
        }
      })
    }
    expect(missing, '書く前に isClosed(userId) で止めるか、上の一覧に理由を書く').toEqual([])
    // 一覧に書いたのに、もうない関数（名前を変えた・消した）は、一覧からも消す。
    expect([...used].sort()).toEqual(Object.keys(allowed).sort())
  })
})

// 画面のコード（.ts・.tsx。テストを除く）と、設計書・サーバーのコードを、文字のまま全部読む。
const screenSources = import.meta.glob<string>(
  ['../**/*.ts', '../**/*.tsx', '!../**/*.test.ts', '!../**/*.test.tsx', '!../test/**'],
  { query: '?raw', import: 'default', eager: true },
)
const designDocs = import.meta.glob<string>(
  ['../../../docs/features.md', '../../../docs/screen-design.md', '../../../docs/requirements.md'],
  { query: '?raw', import: 'default', eager: true },
)
const serverSources = import.meta.glob<string>(['../../../server/internal/**/*.go', '!../../../server/**/*_test.go'], {
  query: '?raw',
  import: 'default',
  eager: true,
})

// 日本語の文字（ひらがな・カタカナ・漢字）。
const JAPANESE = /[぀-ヿ一-鿿]/

// JSX の文をつなぐときの、仮の印（コードには出てこない文字）。
const TAG = '\u0001' // 外した飾りのタグ
const NAME = '\u0002' // {…}（最後に「〇〇」にする）
const SPACE = '\u0003' // {' '}（最後に空白にする）

// 画面のコードから、画面に出す文を拾う（機能定義書の「2.2 画面に出す文」の「検査する画面の文」）。
// 飾りのタグの開きと閉じの数が合わなかったファイル（対の見つけ方がずれると、文の区切りがずれて、検査が黙って通りうる）。
const unbalancedFiles: string[] = []

function screenTexts(code: string, path: string): string[] {
  const texts: string[] = []
  // JSX で空白 1 つを入れる書き方（{' '}）は、文字列として拾わず、印 SPACE にしておく（最後に空白に戻す）。
  const spaced = code.replace(/\{\s*(['"])\s\1\s*\}/g, SPACE)
  // ① 文字列とコメントを、1 回の読み取りで前から順に見分ける。
  //    別々に消すと、文字列の中の「/*」「 //」をコメントの始まりとみなし、そこから先の文が消えて検査されない。
  //    先に始まったほうが勝つので、文字列の中の「/*」は文字列のまま、コメントの中の「'」はコメントのままになる。
  //    ・文字列：`…`（${…} は「〇〇」に置き換える。Q-76）・'…'・"…"。拾ったものは、あとで JSX の文を探すときに
  //      邪魔にならないよう、空白に置き換えておく。
  //    ・コメント（画面に出ない）は消す。「//」は、前が「:」や英数字のときは数えない（JSX の文の 'https://…' を消さないため）。
  //    ・正規表現の書き方（/…/）も消す（画面に出ない。中の ` や ' を文字列の始まりと読み違えないため）。
  //      割り算の「/」と見分けるため、前が ( , = : [ ! & | ? { } ; か return のときだけ正規表現とみなす。
  const regexLiteral = String.raw`(?<=(?:[(,=:[!&|?{};]|\breturn)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*`
  // 順に：`…`（1 つ目の組）・'…'（2 つ目）・"…"（3 つ目）・/* … */・// …・/…/。
  const tokens = new RegExp(
    ['`([^`]*)`', String.raw`'([^'\n]*)'`, String.raw`"([^"\n]*)"`, String.raw`\/\*[\s\S]*?\*\/`, String.raw`(?<![:\w])\/\/[^\n]*`, regexLiteral].join('|'),
    'g',
  )
  const rest = spaced
    .replace(tokens, (_whole, tpl?: string, single?: string, double?: string) => {
      if (tpl === undefined && single === undefined && double === undefined) {
        return ''
      }
      const text = tpl !== undefined ? tpl.replace(/\$\{[^}]*\}/g, '〇〇') : (single ?? double ?? '')
      texts.push(text)
      return ' '
    })
    // コメントを消したあとに残る空の {}（JSX のコメント {/* … */} の外側）は消す。
    .replace(/\{\s*\}/g, '')
  // ② JSX の文：1 つの文が、名前（{…}）や飾りのタグ（<strong> など）で分かれていても、1 つにつないでから拾う
  //    （「<strong>{名前}</strong>さんとして参加します。」→「〇〇さんとして参加します。」。Q-76）。
  //    ・中に {}<> を含まない {…} は、印 NAME にする（中に <> や入れ子の {} があるもの＝部品や関数は、文の区切りとして残す）。
  //    ・そのあとで、文の中に置く飾りのタグを外して、印 TAG にする。リンク（a・Link）は、文とは別に押すものなので、区切りとして残す。
  //    この順番は変えない：タグを先に外すと、{条件 && <span>オーナー</span>} の中に <> がなくなり、
  //    中の文ごと NAME に飲みこまれて、検査されなくなる。
  //    ただし、{条件 && <span>…</span>} のように、&&・?・:・( のすぐあとに置いた飾りのタグは、文の一部ではなく
  //    条件で出す部品の根もとなので、外さずに区切りとして残す（開きは「>」、閉じは「<」）。
  const named = rest.replace(/\{[^{}<>]*\}/g, NAME)
  const decor = /<(\/?)(?:strong|span|em|b|code|kbd)(?:\s[^<>]*)?>/g
  const opensAt = new Set<number>()
  // 自分で閉じるタグ（<span … />）は、中に文を持たないので、深さを変えずに TAG にする。
  const selfClosing = (tag: string) => tag.endsWith('/>')
  for (const match of named.matchAll(decor)) {
    if (match[1] === '' && !selfClosing(match[0]) && /(&&|\?|:|\()\s*$/.test(named.slice(0, match.index))) {
      opensAt.add(match.index)
    }
  }
  // 根もとのタグと対になる閉じタグを見つけるため、開きと閉じの深さを数える。
  const rootDepths: number[] = []
  let depth = 0
  const joined = named.replace(decor, (tag: string, slash: string, offset: number) => {
    if (selfClosing(tag)) {
      return TAG
    }
    if (slash === '') {
      depth++
      if (opensAt.has(offset)) {
        rootDepths.push(depth)
        return '>'
      }
      return TAG
    }
    const isRoot = rootDepths.at(-1) === depth
    depth--
    if (isRoot) {
      rootDepths.pop()
      return '<'
    }
    return TAG
  })
  if (depth !== 0 || rootDepths.length !== 0) {
    unbalancedFiles.push(path)
  }
  for (const match of joined.matchAll(/[>}]([^<>{}]*)[<{]/g)) {
    // JSX の空白の決まり：改行をふくむ空白は、両側がどちらも文字のときだけ空白 1 つになり、
    // 片側がタグ・{…}・{' '} のときは消える。改行をふくまない空白は、そのまま残る。
    const text = match[1]
      .replace(/\s*\n\s*/g, (gap, offset: number, whole: string) => {
        const before = whole[offset - 1]
        const after = whole[offset + gap.length]
        const isText = (c: string | undefined) => c !== undefined && ![TAG, NAME, SPACE].includes(c)
        return isText(before) && isText(after) ? ' ' : ''
      })
      .replaceAll(TAG, '')
      .replaceAll(NAME, '〇〇')
      .replaceAll(SPACE, ' ')
    texts.push(text)
  }
  // 終わりの文字は問わない（「#〇〇 は削除されました」のように「。」で終えない文・ボタンの名前も、画面に出るため）。
  return texts.map((text) => text.trim()).filter((text) => JAPANESE.test(text))
}

// 短い文（この文字数より短いもの）は、設計書の長い文の一部に、たまたま当たって通りやすい（「月」「見つかりません。」など）。
// そこで、短い文は、設計書に「」でくくって同じ形で書いてあるときだけ通す。
const SHORT_TEXT_LENGTH = 8

// サーバーのコードから、画面に届く文を拾う（機能定義書の「2.2 画面に出す文」の「検査するサーバーの文」。Q-77）。
function serverTexts(code: string): string[] {
  const patterns = [/Message:\s*"([^"]+)"/g, /\bmsg\w+\s*=\s*"([^"]+)"/g, /writeChangeError\([^"\n]*"([^"]+)"/g]
  return patterns.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1])).filter((text) => JAPANESE.test(text))
}

describe('画面に出す文は、設計書に書いてある（Q-76〜Q-79）', () => {
  // なぜ：設計書にない文を画面に出す指摘が、レビューで 4 回続いた（かたまり 4・5・7）。
  // 設計書にない文は、テストを書く人・レビューする人が確かめられない。文章の決まりだけだと、次に書くときにまた漏れる。
  //
  // 設計書に書かなくてよい文は、理由と一緒に、ここに書く（Q-79）。
  const allowed: Record<string, string> = {
    'useAuth は AuthProvider の中で使ってください': '作る人向けの間違いの知らせ（部品の置き方を間違えたときに、プログラムが止まる）。画面には出ない',
    'useWorkspaces は WorkspacesProvider の中で使ってください': '作る人向けの間違いの知らせ（useAuth と同じ）。画面には出ない',
    'updateList で途中かどうかを変えた。replaceList か endPage を使う':
      '作る人向けの間違いの知らせ（messages/useMiddleView.ts。開発中・テストのときだけ止める）。画面には出ない',
    '途中でないのに endPage で hasNewer を渡した。呼ぶ前に flags.middle を確かめる': '同じく、作る人向けの間違いの知らせ。画面には出ない',
    'localStorage に置く「最後に開いていた場所」。書いた中身ではないので、ログアウトでは消さない（Q-67）':
      'lib/tabMemory.ts の「ログアウトで消さない種類」の一覧に書いた理由（コードの中の説明）。画面には出ない',
    '人の番号は名前ではなく中身に入っている。このファイルが中身を読んで消す': '同じく、コードの中の説明',
    'この仕組み自身が使う、書いたときのログアウトの回数の表。消すときに一緒に直す': '同じく、コードの中の説明',
    'この仕組み自身が使う、ログアウトした回数（localStorage）': '同じく、コードの中の説明',
    'ページの中の知らせ（イベント）の名前。ブラウザに覚えるものではない': '同じく、コードの中の説明',
    'localStorage に置く、送れなかったアップロードの取り消しの合言葉（lib/uploadCancels.ts）。書いた中身ではなく、同じ人が入り直したときに送り直すので、ログアウトでは消さない':
      '同じく、コードの中の説明',
    'メンションを見つけられませんでした':
      'lib/mentions.ts の console.error の文（作る人向けの記録）。画面には出ない（見つけられなかった本文は、宛先なしで送る。機能定義書の F-18）',
    '@channelチャンネルの全員':
      'messages/MentionSuggest.tsx の候補の 1 行。「@channel」と「チャンネルの全員」を別々の部品に入れているのが、つながって拾われる（画面設計書 S-05「@ の候補」の行に、両方とも書いてある）',
    'メッセージの本文を見せられませんでした':'messages/MessageBody.tsx の console.error の文（作る人向けの記録）。画面には出ない（画面には、書いたとおりの文字を出す。機能定義書の F-15「見せられなかったとき」）',
  }

  const docs = Object.values(designDocs).join('\n')
  // 設計書にあるかの比べ方：
  // ① 並んだ「〇〇〇〇」は 1 つの「〇〇」にまとめる（{名前}{する事} や、後ろに付く {条件 && '文'} は、設計書では 1 つの〇〇で書く。
  //    {…} の中の文は、それだけで別に検査している）。
  // ② 短い文（SHORT_TEXT_LENGTH より短い）は、「」でくくった同じ形があるときだけ通す（B1）。
  // ③ 長い文は、〇〇もふくめて同じ形が、設計書のどこかにあれば通す（端の〇〇を外して比べると、
  //    「送れませんでした。〇〇」が「送れませんでした。」だけで通ってしまうので、外さない）。
  // どれも、文の最後の「。」の有無は見ない（Q-78）。
  const inDocs = (text: string) => {
    const normalized = text.replace(/(〇〇)+/g, '〇〇')
    const candidates = [normalized, normalized.replace(/。$/, '')]
    if (normalized.length < SHORT_TEXT_LENGTH) {
      return candidates.some((t) => docs.includes(`「${t}」`))
    }
    return candidates.some((t) => docs.includes(t))
  }

  // 拾った文を、文ごとに、見つけたファイルと一緒にまとめる。
  function collect(sources: Record<string, string>, pick: (code: string, path: string) => string[]): Map<string, string> {
    const found = new Map<string, string>()
    for (const [path, code] of Object.entries(sources)) {
      for (const text of pick(code, path)) {
        if (!found.has(text)) {
          found.set(text, path)
        }
      }
    }
    return found
  }
  const screen = collect(screenSources, screenTexts)
  const server = collect(serverSources, serverTexts)

  it('コードと設計書を読めていて、文を拾えている', () => {
    expect(unbalancedFiles, '飾りのタグの開きと閉じの対が合わない（screenTexts の対の見つけ方を直す）').toEqual([])
    expect(Object.keys(designDocs)).toHaveLength(3)
    expect(Object.keys(serverSources).length).toBeGreaterThan(10)
    // 拾い方が壊れて 0 個になり、何も確かめずに通ることがないように、形ごとに 1 つずつ確かめる。
    expect(screen.has('画面の表示に失敗しました。最初の画面から開き直してください。'), 'JSX の文').toBe(true)
    expect(screen.has('ログアウトできませんでした。通信を確かめて、もう一度押してください。'), "'…' の文").toBe(true)
    expect(screen.has('間違いが続いたため、ログインを止めています。あと約 〇〇 分で、また試せます。'), '`…` の文').toBe(true)
    expect(screen.has('〇〇（@〇〇）さんとして参加します。'), 'タグと {…} をはさんだ JSX の文').toBe(true)
    expect(server.has('もうログインしています'), 'サーバーの Message').toBe(true)
    expect(server.has('表示名を入れてください'), 'サーバーの msg… の定数').toBe(true)
    expect(server.has('このメッセージは直せません。'), 'サーバーの writeChangeError').toBe(true)
    expect(screen.has('送れませんでした。〇〇'), '最後が ${…} の文').toBe(true)
    expect(screen.has('#〇〇 は削除されました'), '「。」で終えない文').toBe(true)
    expect(screen.has('オーナー'), '{条件 && <span>…</span>} の中の文').toBe(true)
    expect(screen.has('（編集済み）'), '{条件 && (<span>…</span>)} の中の文').toBe(true)
    // 拾い方が一部だけ壊れたときにも気づけるよう、下限は、拾った数の少し下に置く。
    // 文を大きく減らして落ちたときは、拾い方が壊れていないことを確かめてから、下限を下げる。
    expect(screen.size).toBeGreaterThanOrEqual(240)
    expect(server.size).toBeGreaterThanOrEqual(62)
  })

  it('画面の文とサーバーの文は、全部、設計書にある（ないものは、設計書に書くか、上の一覧に理由を書く）', () => {
    const missing: string[] = []
    for (const [text, path] of [...screen, ...server]) {
      if (allowed[text] === undefined && !inDocs(text)) {
        missing.push(`${path.replace(/^(\.\.\/)+/, '')}: ${text}`)
      }
    }
    expect(missing, '機能定義書・画面設計書・要件定義書のどれかに、一字一句そのまま書く').toEqual([])
  })

  it('一覧に書いた文は、まだコードにある（古い例外を残さない）', () => {
    const gone = Object.keys(allowed).filter((text) => !screen.has(text) && !server.has(text))
    expect(gone, '使わなくなった文は、上の一覧からも消す').toEqual([])
  })
})

describe('押したボタンが消えるとき、フォーカスを「あとで」移さない', () => {
  // なぜ：requestAnimationFrame・setTimeout などで次の描画のあとに移すと、ボタンが消えてから移るまでの間、
  // フォーカスがどこにもなくなる（読み上げの位置が先頭に飛ぶ）。手元では間に合って通り、CI でだけ
  // フォーカスの見張りに落とされた（かたまり 15 の「画像を外す」）。
  // 移し先がいつもある部品なら、状態を変える前にその場で移す。消えたあとに出る部品なら、効果（useEffect）で移す。
  const tsSources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  const all = { ...sources, ...tsSources }

  it('requestAnimationFrame・setTimeout・queueMicrotask の中で focus() を呼ばない', () => {
    // 呼び出しの始まりから、対になる閉じかっこまでを切り出して、その中に focus( があるかを見る。
    const found: string[] = []
    for (const [path, text] of Object.entries(all)) {
      const re = /\b(requestAnimationFrame|setTimeout|queueMicrotask)\s*\(/g
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        let depth = 0
        let end = m.index + m[0].length - 1
        for (; end < text.length; end++) {
          if (text[end] === '(') depth++
          else if (text[end] === ')' && --depth === 0) break
        }
        const call = text.slice(m.index, end + 1)
        if (/\.focus\s*\(/.test(call)) {
          found.push(`${path}: ${call.split('\n')[0]}`)
        }
      }
    }
    expect(found, '「あとで」フォーカスを移している').toEqual([])
  })
})

describe('XHR でアップロードするときは、送り終えたあと（upload.onload）を分けて扱う', () => {
  // なぜ：「進まない 30 秒」の時計は、本文を送っている間だけのもの。送り終えたあとは、サーバーが受け取って
  // 作っている間も進み具合の知らせが来ないので、同じ時計で切ると、作っている途中で失敗にしてしまう
  // （添付のかたまり 14・アバターのかたまり 15 で、同じ指摘が 2 回続いた）。
  // 送り終えたら、返事を待つ時計に替える・返事を捨てない、などを upload.onload で決めること。
  const tsSources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  const all = { ...sources, ...tsSources }

  it('進み具合（upload.onprogress）を見ているファイルは、送り終えた（upload.onload）も見ている', () => {
    const uploaders = Object.entries(all).filter(([, text]) => /\.upload\.onprogress\s*=/.test(text))
    // アップロードする所が見つからないなら、この検査は何も確かめていない（名前を変えたら直す）。
    expect(uploaders.map(([p]) => p).sort()).toEqual(['../api/attachments.ts', '../api/profiles.ts'])
    const missing = uploaders.filter(([, text]) => !/\.upload\.onload\s*=/.test(text)).map(([p]) => p)
    expect(missing, '送り終えたあとの扱い（xhr.upload.onload）がない').toEqual([])
  })
})

describe('テストで「その場所に移った」を見るときは、移るまで待つ（Q-269）', () => {
  // なぜ：行き先の切り替え（データのルーター）は、ほかの画面の書きかえより後回しで画面に届く。
  // 「窓が消えた」などを待った直後に場所を見ると、CI が混んでいるときだけ、まだ前の場所のままで落ちる
  // （スレッドの CH-1・DM の D6・DM の D3 で 3 回続いた）。
  // 「移った」を見るときは await waitFor(() => expect(currentLocation())...) と書く。
  // 「まだ移っていない」（.not.）は、待つと確かめが弱くなるので、その場で見てよい。
  const testSources = import.meta.glob<string>(['../**/*.test.tsx'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })

  it('テストのファイルを読めていて、待つ形の確かめを拾えている', () => {
    const waited = Object.values(testSources).reduce(
      (n, text) => n + (text.match(/waitFor\(\(\) => expect\(currentLocation\(\)\)\./g) ?? []).length,
      0,
    )
    // 拾えていないなら、この検査は何も確かめていない（書き方を変えたら直す）。
    expect(waited).toBeGreaterThan(100)
  })

  it('待たずに「その場所に移った」を見ていない', () => {
    const bare: string[] = []
    for (const [path, text] of Object.entries(testSources)) {
      text.split('\n').forEach((line, i) => {
        // waitFor の中にない、肯定の形（toBe・toContain・toMatch など。.not. を除く）を拾う。
        if (/expect\(currentLocation\(\)\)\.(?!not\.)/.test(line) && !/waitFor\(\(\) => expect\(currentLocation\(\)\)/.test(line)) {
          bare.push(`${path}:${i + 1}`)
        }
      })
    }
    expect(bare, 'await waitFor(() => expect(currentLocation())...) の形にする').toEqual([])
  })
})
describe('画面の形が変わっても残したい部品は、位置でなく名前（key）で置く（Q-296）', () => {
  // なぜ：画面の形（読み込み中・会話・確かめの途中・検索など）ごとに並べる部品が違うと、位置がずれた部品を
  // React が作り直し、打ちかけの文字・フォーカス・返事を待つ途中が黙って消える（かたまり 18 の①だけで 4 回起きた）。
  // 決まり：
  //   1. 入れ物（<Slots>、会話の列 section.ws-main、一覧の列 aside.ws-list、スレッドの列 aside.ws-thread）の
  //      すぐ下の部品には、どれも key を付ける。式（{x}・{a && <B/>}）は <Fragment key="名前"> で包む。
  //   2. 1 つの入れ物の中で、名前は重ならない。
  //   3. 形をまたいで残したい部品は、どの形でも同じ名前にする（下の表）。
  //   4. 入れ物の部品を、名前のない <>…</> に直接並べない（<Slots> で包む）。
  // 文字のまま探すと取りこぼすので、vite が使う読み取り器（rolldown の parseAst）で、JSX を木の形に読んで調べる。

  // 形をまたいで残したい部品の名前。部品の名前（型）と、Fragment で包む変数の名前ごと。
  const keyOfElement: Record<string, string> = {
    SearchPane: 'search',
    SearchEntry: 'search-entry',
    LeftWorkspaceView: 'gone',
    NotFound: 'not-found',
  }
  const keyOfVariable: Record<string, string> = {
    pickWorkspace: 'pick',
    backRow: 'back',
    mainNotices: 'notices',
    notices: 'notices',
    main: 'main',
    thread: 'thread',
    redirect: 'redirect',
  }
  // 入れ物の種類（className の言葉）と、それ自体に付ける名前（null は決めない）。
  const containerClasses: Record<string, string | null> = { 'ws-main': null, 'ws-list': 'list', 'ws-thread': null }

  type Node = { type: string; start: number; [k: string]: unknown }
  const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string'
  const tagName = (el: Node): string => {
    const name = (el.openingElement as Node).name as Node
    return name.type === 'JSXIdentifier' ? String(name.name) : ''
  }
  const attr = (el: Node, name: string): Node | undefined =>
    ((el.openingElement as Node).attributes as Node[]).find((a) => a.type === 'JSXAttribute' && (a.name as Node).name === name)
  const stringAttr = (el: Node, name: string): string | null => {
    const value = attr(el, name)?.value as Node | null | undefined
    return value?.type === 'Literal' && typeof value.value === 'string' ? value.value : null
  }
  // 入れ物なら、その種類（'Slots' か className の言葉）を返す。
  const containerKind = (el: Node): string | null => {
    const name = tagName(el)
    if (name === 'Slots') return 'Slots'
    if (name !== 'section' && name !== 'aside') return null
    const classes = (stringAttr(el, 'className') ?? '').split(/\s+/)
    return Object.keys(containerClasses).find((c) => classes.includes(c)) ?? null
  }
  // Fragment key="…" の中の、ただ 1 つの式が変数そのものなら、その名前。
  const wrappedVariable = (el: Node): string | null => {
    const kids = (el.children as Node[]).filter((c) => !(c.type === 'JSXText' && String(c.value).trim() === ''))
    if (kids.length !== 1 || kids[0].type !== 'JSXExpressionContainer') return null
    const expr = kids[0].expression as Node
    return expr.type === 'Identifier' ? String(expr.name) : null
  }
  // Fragment の中に、そのまま・条件つき（{a && <X/>}・{a ? <X/> : <Y/>}・カッコ）で置いた部品の名前を全部集める。
  // 包む Fragment の key が、その部品の決まった名前と違うと、形が変わったときに作り直されるため（すり抜けを防ぐ）。
  const elementsInside = (el: Node): string[] => {
    const names: string[] = []
    const fromExpr = (expr: Node | null | undefined) => {
      if (!isNode(expr)) return
      if (expr.type === 'JSXElement') names.push(tagName(expr))
      else if (expr.type === 'LogicalExpression') fromExpr(expr.right as Node)
      else if (expr.type === 'ConditionalExpression') {
        fromExpr(expr.consequent as Node)
        fromExpr(expr.alternate as Node)
      } else if (expr.type === 'ParenthesizedExpression') fromExpr(expr.expression as Node)
      else if (expr.type === 'JSXFragment') (expr.children as Node[]).forEach(fromChild)
    }
    const fromChild = (c: Node) => {
      if (c.type === 'JSXElement') names.push(tagName(c))
      else if (c.type === 'JSXExpressionContainer') fromExpr(c.expression as Node)
    }
    ;(el.children as Node[]).forEach(fromChild)
    return names
  }
  // section・aside の className が式（{…}）で、入れ物の言葉を含むなら、入れ物として拾えない（すり抜ける）。
  const expressionContainerClass = (el: Node, text: string): string | null => {
    const name = tagName(el)
    if (name !== 'section' && name !== 'aside') return null
    const value = attr(el, 'className')?.value as Node | null | undefined
    if (value?.type !== 'JSXExpressionContainer') return null
    const source = text.slice(value.start, Number(value.end))
    return Object.keys(containerClasses).find((c) => new RegExp(`\\b${c}\\b`).test(source)) ?? null
  }

  // 全部の画面のファイルを読み、入れ物と、そのすぐ下の部品を集める。
  const found: string[] = []
  const counts: Record<string, number> = {}
  for (const [path, text] of Object.entries(sources)) {
    const lineOf = (pos: number) => text.slice(0, pos).split('\n').length
    const program = parseAst(text, { lang: 'tsx' }, path)
    const visit = (node: unknown, parent: Node | null) => {
      if (Array.isArray(node)) {
        node.forEach((n) => visit(n, parent))
        return
      }
      if (!isNode(node)) return
      if (node.type === 'JSXElement') {
        const hidden = expressionContainerClass(node, text)
        if (hidden !== null) {
          found.push(`${path}:${lineOf(node.start)} <${tagName(node)}> の className は、入れ物の言葉 "${hidden}" を文字のまま書く（式だと検査が拾えない）`)
        }
        const kind = containerKind(node)
        if (kind !== null) {
          counts[kind] = (counts[kind] ?? 0) + 1
          // 入れ物そのものの名前（一覧の列は list）。
          const own = containerClasses[kind]
          if (own !== undefined && own !== null && stringAttr(node, 'key') !== own) {
            found.push(`${path}:${lineOf(node.start)} <${tagName(node)} className="${kind}"> の key は "${own}" にする`)
          }
          // 会話の列を Fragment で包むときの名前は main。
          if (kind === 'ws-main' && parent !== null && parent.type === 'JSXElement' && tagName(parent) === 'Fragment') {
            if (stringAttr(parent, 'key') !== 'main') {
              found.push(`${path}:${lineOf(parent.start)} 会話の列を包む Fragment の key は "main" にする`)
            }
          }
          const seen = new Set<string>()
          for (const child of node.children as Node[]) {
            if (child.type === 'JSXText' && String(child.value).trim() === '') continue
            if (child.type === 'JSXExpressionContainer' && (child.expression as Node).type === 'JSXEmptyExpression') continue
            const where = `${path}:${lineOf(child.start)}`
            if (child.type !== 'JSXElement' || attr(child, 'key') === undefined) {
              found.push(`${where} ${kind} のすぐ下に、key のない部品・式がある（式は <Fragment key="名前"> で包む）`)
              continue
            }
            const key = stringAttr(child, 'key')
            if (key !== null) {
              if (seen.has(key)) found.push(`${where} ${kind} の中で key "${key}" が重なっている`)
              seen.add(key)
            }
            const name = tagName(child)
            const wantByType = keyOfElement[name]
            if (wantByType !== undefined && key !== wantByType) {
              found.push(`${where} <${name}> の key は "${wantByType}" にする（どの形でも同じ名前）`)
            }
            const variable = name === 'Fragment' ? wrappedVariable(child) : null
            const wantByVariable = variable === null ? undefined : keyOfVariable[variable]
            if (wantByVariable !== undefined && key !== wantByVariable) {
              found.push(`${where} {${variable}} を包む Fragment の key は "${wantByVariable}" にする（どの形でも同じ名前）`)
            }
            // Fragment の中に条件つきで置いた、名前の決まった部品（{a && <SearchPane/>} など）。
            if (name === 'Fragment') {
              for (const inner of elementsInside(child)) {
                const want = keyOfElement[inner]
                if (want !== undefined && key !== want) {
                  found.push(`${where} <${inner}> を包む Fragment の key は "${want}" にする（どの形でも同じ名前）`)
                }
              }
            }
          }
        }
      }
      if (node.type === 'JSXFragment') {
        // 名前のない <>…</> に、入れ物の部品や、表の変数を直接並べていない。
        for (const child of node.children as Node[]) {
          const bad =
            (child.type === 'JSXElement' && (containerKind(child) !== null || keyOfElement[tagName(child)] !== undefined)) ||
            (child.type === 'JSXExpressionContainer' &&
              (child.expression as Node).type === 'Identifier' &&
              keyOfVariable[String((child.expression as Node).name)] !== undefined)
          if (bad) found.push(`${path}:${lineOf(child.start)} 名前のない <>…</> に並べている（<Slots> で包み、key を付ける）`)
        }
      }
      for (const [k, v] of Object.entries(node)) {
        if (k !== 'parent') visit(v, node.type === 'JSXElement' ? node : parent)
      }
    }
    visit(program, null)
  }

  it('画面のコードを読めていて、入れ物を全部拾えている', () => {
    // 文字で数えた数と、木の形で拾った数がそろう（読み取りの取りこぼしがない）。
    const all = Object.values(sources).join('\n')
    expect(counts.Slots ?? 0, '<Slots>').toBe((all.match(/<Slots>/g) ?? []).length)
    for (const c of Object.keys(containerClasses)) {
      const re = new RegExp(`<(section|aside)\\b[^>]*className="[^"]*\\b${c}\\b`, 'g')
      expect(counts[c] ?? 0, c).toBe((all.match(re) ?? []).length)
    }
    // 少なすぎるのは、読む場所がずれている（WorkspacePage の形 8 つ＋外側 1 つ）。
    expect(counts.Slots ?? 0).toBeGreaterThanOrEqual(9)
    expect(counts['ws-main'] ?? 0).toBeGreaterThanOrEqual(9)
  })

  it('入れ物のすぐ下の部品には、決まった名前（key）が付いている', () => {
    expect(found, '位置で見分けている部品がある').toEqual([])
  })
})

describe('「続けて 2 回押しても 1 回だけ」は、共通の部品 useOncePerPlace だけで書く（U-01・Q-300）', () => {
  // なぜ：画面ごとに「押した場所の札（location.key）」を自分で覚えると、
  //   ・新しいタブで開く押し方（Ctrl・中ボタン）でも覚えてしまい、この画面で次に押すと黙って何もしない
  //   ・確かめで「残る」を押して移るのをやめても覚えたままで、「戻る」が黙って効かない
  // という同じ形の漏れが、書いた場所ごとに起きる（かたまり 18 の①の PR 前のレビューで 6 か所に見つかった）。
  // lib/useOncePerPlace.ts の claim()・release()・isPlainLeftClick() を使う。
  it('部品を使っている画面を読めている', () => {
    const users = Object.entries(sources).filter(([, text]) => text.includes('useOncePerPlace()'))
    // BackToList・SettingsBackLink・MePage・WorkspacePage（一覧の行・スレッドを閉じる）・WorkspaceSwitcher。
    expect(users.length).toBeGreaterThanOrEqual(5)
  })

  it('画面のコードの中で、ref に覚えた場所の札と location.key を自分で比べていない', () => {
    const found: string[] = []
    for (const [path, text] of Object.entries(sources)) {
      text.split('\n').forEach((line, i) => {
        if (/\.current\s*[!=]==?\s*location\.key\b|location\.key\s*[!=]==?\s*\w+Ref\.current/.test(line)) {
          found.push(`${path}:${i + 1}`)
        }
      })
    }
    expect(found, 'lib/useOncePerPlace.ts の claim() を使う').toEqual([])
  })
})

describe('確かめ・窓の決まり（U-05）は、共通の部品の中だけに書く（Q-331・Q-332）', () => {
  // なぜ：確かめを画面ごとに直書きすると、0.5 秒・Esc・移ったら閉じる・フォーカスの戻し、のどれかが画面ごとに漏れる
  // （L-50 の前に、7 か所の確かめで、それぞれ違う漏れがあった）。確かめは components/ConfirmBox.tsx だけで出す。
  const CONFIRM_FILE = '../components/ConfirmBox.tsx'

  it('画面のコードを読めていて、確かめの部品を使っている画面を拾えている', () => {
    const users = Object.entries(sources).filter(([path, text]) => path !== CONFIRM_FILE && text.includes('<ConfirmBox'))
    // ChannelSettings・MemberSection・WorkspaceSettingsPage・MePage・WorkspacePage・LogoutButton・ProfileSection・MessagePane・MessageEditParts。
    expect(users.length).toBeGreaterThanOrEqual(9)
  })

  it('確かめの枠（invite-confirm）と警告の窓（alertdialog）を、部品の外で書いていない', () => {
    const found: string[] = []
    for (const [path, text] of Object.entries(sources)) {
      if (path === CONFIRM_FILE) {
        continue
      }
      text.split('\n').forEach((line, i) => {
        if (/className=\{?[`'"][^`'"]*\binvite-confirm\b/.test(line) || /role=["']alertdialog["']/.test(line)) {
          found.push(`${path}:${i + 1}`)
        }
      })
    }
    expect(found, '確かめは <ConfirmBox> で出す（窓の形は form="dialog"）').toEqual([])
  })
})

describe('窓・小さい部品は、画面ごと移ったら閉じる（U-05 ④）', () => {
  // なぜ：閉じ忘れた窓は、移った先の画面の上に残り、押すと前の画面の操作をしてしまう。
  // 窓（role="dialog"）を出すファイルは、lib/useCloseOnMove.ts を使う。使わないものは、理由をここに書く。
  const exceptions: Record<string, string> = {}

  const dialogFiles = Object.entries(sources).filter(([, text]) => /\srole=["'](dialog|alertdialog)["']/.test(text))

  it('窓を出すファイルを拾えている', () => {
    // MembersDialog・StartDmDialog・EmojiPicker・MessageAttachments（画像を大きく見る）・ConfirmBox。
    expect(dialogFiles.length).toBeGreaterThanOrEqual(5)
  })

  it('窓を出すファイルは、useCloseOnMove を使うか、使わない理由が一覧にある', () => {
    const missing = dialogFiles
      .filter(([path, text]) => !text.includes('useCloseOnMove(') && exceptions[path] === undefined)
      .map(([path]) => path)
    expect(missing, 'useCloseOnMove(…) で、移ったら閉じる').toEqual([])
  })

  it('一覧に書いた理由は、まだ窓を出すファイルのもの（古い例外を残さない）', () => {
    const stale = Object.keys(exceptions).filter((path) => !dialogFiles.some(([p]) => p === path))
    expect(stale).toEqual([])
  })
})

describe('確かめの部品の表（画面設計書 4.8）のマスと、部品のテストは 1 対 1（Q-331）', () => {
  // なぜ：表にマスを足してもテストを足し忘れる・テストだけ足して表に書き忘れる、を防ぐ（D の決まり：1 マス 1 本）。
  // テストの名前は「<いまの状態> × <列の名前>…」。状態・列の名前の後ろの（…）は、名前では省いてよい。
  // 「（起きない…）」のマスは、テストを作らない（理由は表に書いてある）。
  const screenDesign = Object.entries(designDocs).find(([path]) => path.endsWith('screen-design.md'))?.[1] ?? ''
  const componentTest =
    Object.entries(
      import.meta.glob<string>(['../confirmBox.test.tsx'], { query: '?raw', import: 'default', eager: true }),
    )[0]?.[1] ?? ''

  // 「#### 確かめの部品の表」から次の見出しまでの表を、全部読む。
  function tableCells(): string[] {
    const start = screenDesign.indexOf('#### 確かめの部品の表')
    const end = screenDesign.indexOf('\n### ', start)
    const section = screenDesign.slice(start, end)
    const cells: string[] = []
    let header: string[] | null = null
    for (const line of section.split('\n')) {
      if (!line.startsWith('|')) {
        header = null
        continue
      }
      const parts = line.split('|').slice(1, -1).map((c) => c.trim())
      if (header === null) {
        header = parts
        continue
      }
      if (parts.every((c) => /^-+$/.test(c))) {
        continue
      }
      parts.slice(1).forEach((cell, i) => {
        if (!cell.startsWith('（起きない')) {
          const column = header![i + 1].replace(/（[^）]*）$/, '')
          cells.push(`${parts[0].replace(/（[^）]*）$/, '')} × ${column}`)
        }
      })
    }
    return cells
  }
  const testNames = [...componentTest.matchAll(/\bit\('([^']*)'/g)].map((m) => m[1])

  it('表とテストを読めている', () => {
    // 1 つ目の表（4 行 × 6 列）の 17 マスと、窓の形の表（4 行 × 3 列）の 9 マス。
    expect(tableCells().length).toBe(26)
    expect(testNames.length).toBeGreaterThan(30)
  })

  it('表のマスごとに、テストがある', () => {
    const missing = tableCells().filter((cell) => !testNames.some((name) => name.startsWith(cell)))
    expect(missing, 'confirmBox.test.tsx に「<状態> × <列>：…」の it を足す').toEqual([])
  })

  it('「<状態> × <列>」の名前のテストは、表のどこかのマスのもの', () => {
    const cells = tableCells()
    const stray = testNames.filter((name) => name.includes(' × ') && !cells.some((cell) => name.startsWith(cell)))
    expect(stray, '表にマスを足すか、テストの名前を直す').toEqual([])
  })
})

describe('移る前の確かめ（useBlocker）で「残る」を押したら、押した覚えを全部消す（U-01・Q-300）', () => {
  // なぜ：止めた移動を始めた部品（戻るのリンクなど）は「押した」と覚えたまま。消さないと、次に押しても黙って何もしない。
  // どの部品が始めたかは確かめの側では分からないので、lib/useOncePerPlace.ts の releaseAllPlaceClaims() で全部消す。
  const blockerFiles = Object.entries(sources).filter(([, text]) => text.includes('useBlocker('))

  it('useBlocker を使うファイルを拾えている', () => {
    // ProfileSection（保存していない変更の確かめ）。
    expect(blockerFiles.length).toBeGreaterThanOrEqual(1)
  })

  it('useBlocker を使うファイルは、blocker.reset() のそばで releaseAllPlaceClaims() を呼ぶ', () => {
    const missing = blockerFiles
      .filter(([, text]) => {
        const resets = [...text.matchAll(/blocker\.reset\(\)/g)]
        // reset のすぐあと（5 行以内）に呼んでいるか。
        return resets.length === 0 || resets.some((m) => !text.slice(m.index, m.index + 400).split('\n').slice(0, 6).join('\n').includes('releaseAllPlaceClaims()'))
      })
      .map(([path]) => path)
    expect(missing).toEqual([])
  })
})

describe('2 つ目の PR で直すまで飛ばすテスト（L-50）の本数は、要件定義書の L-50 と同じ', () => {
  // なぜ：飛ばす印（itNextPr・itOrNext の名前の一覧）は、黙って増やすと、落ちるテストを隠す道になる。
  // 増やす・減らすときは、要件定義書の L-50 の本数も直す（2 つ目の PR で 0 本にする）。
  const testSources = import.meta.glob<string>(['../**/*.test.tsx'], { query: '?raw', import: 'default', eager: true })
  const nextPr = Object.values(
    import.meta.glob<string>(['./nextPr.ts'], { query: '?raw', import: 'default', eager: true }),
  )[0] ?? ''
  const requirements = Object.entries(designDocs).find(([path]) => path.endsWith('requirements.md'))?.[1] ?? ''

  it('飛ばすテストの本数が、L-50 に書いた本数と同じ', () => {
    const marked = Object.values(testSources).reduce((n, text) => n + (text.match(/\bitNextPr\('/g) ?? []).length, 0)
    const listStart = nextPr.indexOf('new Set([')
    const listEnd = nextPr.indexOf('])', listStart)
    const listed = (nextPr.slice(listStart, listEnd).match(/^ {2}'/gm) ?? []).length
    const written = /にしておく（(\d+) 本。2 つ目の PR で 0 本にする）/.exec(requirements)
    expect(written, '要件定義書の L-50 に「にしておく（〇〇 本。2 つ目の PR で 0 本にする）」がある').not.toBeNull()
    expect(marked + listed).toBe(Number(written?.[1]))
  })
})
