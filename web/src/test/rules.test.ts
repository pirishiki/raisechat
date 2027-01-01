import { parseAst } from 'rolldown/parseAst'
import { describe, expect, it } from 'vitest'
import { NOT_USER_KEY_KINDS, USER_KEY_KINDS, USER_LOCAL_KEY_KINDS } from '../lib/tabMemory.ts'
import { inertBreaks } from './inertBreaks.ts'

// 画面のコードの書き方の決まりを、機械で確かめるテスト。
// レビューで同じ形の指摘が 2 回続いたものを、ここに足していく（文章の決まりだけだと、次に書くときにまた漏れる）。

// 画面のコード（テストを除く）を、文字のまま全部読む。
const sources = import.meta.glob<string>(['../**/*.tsx', '!../**/*.test.tsx', '!../test/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
})

// 文字列・テンプレート・コメント・正規表現の書き方を、前から 1 文字ずつ読んで見分ける（screenTexts と codeOnly で同じものを使う）。
// 別々に消すと、文字列の中の「/*」「 //」をコメントの始まりとみなし、そこから先が消えて検査されない
// （accept="image/*" の「/*」から次の「*/」までが消えた。L-50 の差分の再レビューの指摘）。
// 正規表現 1 つで見分ける形では、テンプレートの入れ子（`a${c ? `x` : `y`}`）の内と外を取り違え、
// アロー関数のすぐあとの正規表現（=> /`/）を文字列の始まりと読み違えた（L-50 の差分の再レビュー 2 回目の指摘）ので、1 文字ずつ読む。
type Token = {
  // code：そのままのコード。comment：コメント。string：'…' か "…"。template：`…`。regex：正規表現の書き方（/…/）。
  kind: 'code' | 'comment' | 'string' | 'template' | 'regex'
  // 元の文字（そのまま）。
  text: string
  // 文字列の中身（引用符を除く。テンプレートの ${…} は「〇〇」に置き換える。Q-76）。ほかは空。
  value: string
}

// 「//」をコメントの始まりとみなすのは、前が行の頭・空白・区切り（; , ( ) { } [ ]）のときだけ。
// 前が英数字や「:」のとき（JSX の文の「A//B」・https://）は、コメントとみなさない（文やコードを消さない側に倒す）。
const LINE_COMMENT_BEFORE = /^$|[\s;,(){}[\]]/
// 正規表現の書き方（/…/）が始まれる所：直前の意味のある文字が ( , = : [ ! & | ? { } ; か、=> か、return などの言葉のあと。
// それ以外（名前・数・「)」のあと）の「/」は割り算。
const REGEX_CAN_START = /(?:^|[(,=:[!&|?{};]|=>|(?:^|[^\w$])(?:return|typeof|case|void|throw|yield|await|in|of))\s*$/

// '…' か "…" の終わりの次の位置。同じ行で閉じていなければ -1（JSX の文の「'」などは、文字列とみなさない）。
function endOfQuote(text: string, start: number): number {
  const quote = text[start]
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i]
    if (c === '\\') {
      i += 1
    } else if (c === quote) {
      return i + 1
    } else if (c === '\n') {
      return -1
    }
  }
  return -1
}

// 正規表現の書き方の終わりの次の位置（後ろの g・i なども含める）。同じ行で閉じていなければ -1（割り算だった）。
function endOfRegex(text: string, start: number): number {
  let inClass = false
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i]
    if (c === '\n') {
      return -1
    }
    if (c === '\\') {
      i += 1
    } else if (c === '[') {
      inClass = true
    } else if (c === ']') {
      inClass = false
    } else if (c === '/' && !inClass) {
      let end = i + 1
      while (/[a-z]/.test(text[end] ?? '')) {
        end += 1
      }
      return end
    }
  }
  return -1
}

// テンプレート（`…`）を読む。${…} の中は、コードとして読み進めて（入れ子のテンプレート・文字列・「}」を数える）、「〇〇」にする。
function readTemplate(text: string, start: number): { end: number; value: string } {
  let value = ''
  let i = start + 1
  while (i < text.length) {
    const c = text[i]
    if (c === '\\') {
      value += text.slice(i, i + 2)
      i += 2
    } else if (c === '`') {
      return { end: i + 1, value }
    } else if (c === '$' && text[i + 1] === '{') {
      i = scanFrom(text, i + 2, true).end
      value += '〇〇'
    } else {
      value += c
      i += 1
    }
  }
  return { end: text.length, value }
}

// start から読む。untilBrace のときは、対になっていない「}」（${…} の終わり）で止まる。
function scanFrom(text: string, start: number, untilBrace: boolean): { tokens: Token[]; end: number } {
  const tokens: Token[] = []
  let code = ''
  // 直前の意味のある文字（正規表現か割り算かを決める）。文字列などの値のあとは「x」（割り算になる）。
  let recent = ''
  let depth = 0
  let i = start
  const flush = () => {
    if (code !== '') {
      tokens.push({ kind: 'code', text: code, value: '' })
      code = ''
    }
  }
  const add = (kind: Token['kind'], end: number, value: string) => {
    flush()
    tokens.push({ kind, text: text.slice(i, end), value })
    recent = (recent + (kind === 'comment' ? ' ' : 'x')).slice(-20)
    i = end
  }
  while (i < text.length) {
    const c = text[i]
    const next = text[i + 1] ?? ''
    if (c === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2)
      add('comment', close === -1 ? text.length : close + 2, '')
      continue
    }
    if (c === '/' && next === '/' && LINE_COMMENT_BEFORE.test(text[i - 1] ?? '')) {
      const close = text.indexOf('\n', i)
      add('comment', close === -1 ? text.length : close, '')
      continue
    }
    if (c === "'" || c === '"') {
      const close = endOfQuote(text, i)
      if (close !== -1) {
        add('string', close, text.slice(i + 1, close - 1))
        continue
      }
    }
    if (c === '`') {
      const template = readTemplate(text, i)
      add('template', template.end, template.value)
      continue
    }
    if (c === '/' && REGEX_CAN_START.test(recent)) {
      const close = endOfRegex(text, i)
      if (close !== -1) {
        add('regex', close, '')
        continue
      }
    }
    if (untilBrace && c === '{') {
      depth += 1
    } else if (untilBrace && c === '}') {
      if (depth === 0) {
        flush()
        return { tokens, end: i + 1 }
      }
      depth -= 1
    }
    code += c
    recent = (recent + c).slice(-20)
    i += 1
  }
  flush()
  return { tokens, end: text.length }
}

function scanCode(text: string): Token[] {
  return scanFrom(text, 0, false).tokens
}

// コメントを除いた、コードだけの文字（行の数は変えない）。文字列と正規表現の書き方は、そのまま残す。
// コメントに名前を書いただけで検査を通る、を防ぐ（L-50 の PR 前のレビューの指摘）。
function codeOnly(text: string): string {
  return scanCode(text)
    .map((t) => (t.kind === 'comment' ? t.text.replace(/[^\n]/g, ' ') : t.text))
    .join('')
}

describe('コードだけを取り出す codeOnly は、文字列を壊さず、コメントだけを消す（検査の土台の検査）', () => {
  it('文字列の中の「/*」「//」はそのまま、そのあとのコードも残る', () => {
    const text = ['<input accept="image/*" />', "const a = 'a // b'", 'useCloseOnMove(close)', '/* 閉じる */ x()'].join('\n')
    const out = codeOnly(text).split('\n')
    expect(out[0]).toBe('<input accept="image/*" />')
    expect(out[1]).toBe("const a = 'a // b'")
    expect(out[2]).toBe('useCloseOnMove(close)')
    expect(out[3].trim()).toBe('x()')
  })

  it('コメントに書いた名前は消える（コメントで検査を通さない）。行の数は変わらない', () => {
    const text = ['// useCloseOnMove(close) web/src/*.tsx', 'x() // it.skip(', '/*', ' useCloseOnMove(', '*/'].join('\n')
    const out = codeOnly(text)
    expect(out).not.toMatch(/useCloseOnMove|skip/)
    expect(out.split('\n')).toHaveLength(5)
    expect(out.split('\n')[1].trim()).toBe('x()')
  })

  it('正規表現の中の「//」「/*」は、コメントの始まりとみなさない', () => {
    const text = "const r = /https?:\\/\\/x\\/*/\nuseCloseOnMove(close)"
    expect(codeOnly(text)).toBe(text)
  })

  it('アロー関数のすぐあとの正規表現（=> /`/）を、文字列の始まりと読み違えない（あとのコメントも消える）', () => {
    const out = codeOnly('const f = (s: string) => /`/.test(s) // it.skip(\nx()')
    expect(out).not.toMatch(/skip/)
    expect(out.split('\n')[1]).toBe('x()')
  })

  it('入れ子のテンプレートの内と外を取り違えない（中の「//」は文字列のまま、あとのコメントは消える）', () => {
    const text = 'const a = `a${c ? `x // y` : `y`}b` // it.skip(\nuseCloseOnMove(close)'
    const out = codeOnly(text).split('\n')
    expect(out[0].trimEnd()).toBe('const a = `a${c ? `x // y` : `y`}b`')
    expect(out[1]).toBe('useCloseOnMove(close)')
  })

  it('JSX の文の「A//B」（前が英数字）は、コメントとみなさず消さない。割り算も正規表現と読まない', () => {
    const text = '<p>A//B useCloseOnMove(close)</p>\nconst half = total / 2 / 3'
    expect(codeOnly(text)).toBe(text)
  })

  it('文字列の中身は、テンプレートの ${…} を「〇〇」にして取り出す（画面の文の検査が使う）', () => {
    const values = scanCode("const a = `${n} 件の${`x`}` + '「保存」' + \"x\"").flatMap((t) =>
      t.kind === 'string' || t.kind === 'template' ? [t.value] : [],
    )
    expect(values).toEqual(['〇〇 件の〇〇', '「保存」', 'x'])
  })
})

describe('押せない間のボタンは、disabled ではなく aria-disabled にする', () => {
  // なぜ：disabled にしたボタンは、フォーカス（キーボードで今いる場所）を持てない。
  // キーボードで押した人のフォーカスが、押した瞬間にどこにもなくなり、画面の頭からやり直しになる。
  // aria-disabled なら、「押せない」と伝えたまま、フォーカスはボタンに残る
  // （押されても何もしないように、押したときの処理の入り口で止めること）。
  //
  // disabled を使ってよい所は、理由と一緒に、ここに書く。数も決める（増えたら、このテストが落ちる）。
  const allowed: Record<string, { count: number; why: string }> = {
    '../messages/RowMenu.tsx': {
      count: 1,
      why: '部品（Base UI）の項目の印。本物の disabled 属性ではなく aria-disabled が付くので、フォーカスは消えない（画面設計書 4.10）',
    },
    '../pages/ChannelMenu.tsx': {
      count: 1,
      why: '部品（Base UI）の項目の印。行の「…」と同じく、本物の disabled 属性ではなく aria-disabled が付く（画面設計書 S-05）',
    },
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
    const listed = new Set<string>([...USER_KEY_KINDS, ...USER_LOCAL_KEY_KINDS, ...Object.keys(NOT_USER_KEY_KINDS)])
    const missing = [...kinds].filter((k) => !listed.has(k))
    expect(missing, 'lib/tabMemory.ts の USER_KEY_KINDS・USER_LOCAL_KEY_KINDS か NOT_USER_KEY_KINDS に足す').toEqual([])
    // 区切りが「:」でない名前（「raisechat.〇〇」など）は、上の突き合わせをすり抜けて、ログアウトしても残る。
    const notStored = ['raisechatReadingDestination（ほかの場所を読むための、型の印）', 'raisechat-upload-（ブラウザの鍵〔Web Locks〕の名前。中身を置かない）'].map((x) => x.split('（')[0])
    const wrong = Object.entries(libSources).flatMap(([path, text]) =>
      [...text.matchAll(/['"`](raisechat[^:'"`\s][^'"`$]*)/g)].filter((m) => !notStored.includes(m[1])).map((m) => `${path} ${m[1]}`),
    )
    expect(wrong, '覚える名前は「raisechat:種類」の形にする').toEqual([])
  })

  it('sessionStorage・localStorage に書く lib の関数は、ログアウトした人の分を書かない（関数ごとに isClosed で止める）', () => {
    // isClosed で止めなくてよい関数は、理由と一緒にここに書く（「ファイル名:関数名」）。
    const allowed: Record<string, string> = {
      'invite.ts:markAutoJoin': 'ログイン・登録に成功した直後に、その人の印を置く（ログアウトした人の古い画面からは呼ばれない）',
      'tabStore.ts:canRememberInTab': '書けるかを試すだけ（その場で消す）',
      'invite.ts:noteInviteExpired':
        'ログインしていない人の S-03 の出し方の覚え（誰のものでもない。中身はリンクの文字と切れ方だけ。tabMemory.ts の NOT_USER_KEY_KINDS「invite-expired」）',
      'tabGuard.ts:writeWritten': '書いたときの回数の表。書く部品が、止める確かめを通って書けたあとにだけ呼ぶ（noteWritten）',
      'pendingFiles.ts:storeDrafts': '書く手段だけ（人の番号を持たない）。呼ぶ関数のほうを、この検査で 1 つずつ見る',
      'messageDrafts.ts:storeEntries': 'writeMessageDraftと、添付が変わった時の見張り（どちらも isClosed で止めている）、forgetMessageDrafts（消すだけ）の中から呼ぶ',
      'emojiMemory.ts:write': 'noteEmojiUsed・writeEmojiTone（どちらも canWrite の isClosed で止めている）の中からだけ呼ぶ',
      'lastPlace.ts:forgetWorkspace': '最後に開いていた場所。書いた中身ではないので、ログアウトでは消さない（tabMemory.ts の NOT_USER_KEY_KINDS「last-place」）',
      'lastPlace.ts:rememberPlace': '同じく、最後に開いていた場所',
      'uploadCancels.ts:writeEntry': '取り消しの合言葉。ログアウトでは消さない（tabMemory.ts の NOT_USER_KEY_KINDS「upload-cancels」）',
      'tabMemory.ts:announceLogout': 'この仕組み自身が使う、ログアウトした回数を増やすだけ',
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
        // storeDrafts（書きかけの覚えを書く、ただ 1 つの所）を呼ぶ関数も、書く関数として見る。
        if (!/(?:session|local)Storage\.setItem\(|storeDrafts\(/.test(body)) {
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
  // policy/policyDoc.ts は外す：本文の読み取りの間違いの知らせ（本文を直す人向け。テストが落ちたときに出る）だけで、画面には出さない
  // （機能定義書の「2.2 画面に出す文」の「ポリシー・規約の本文」の行）。
  ['../**/*.ts', '../**/*.tsx', '!../**/*.test.ts', '!../**/*.test.tsx', '!../test/**', '!../policy/policyDoc.ts'],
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
  // ① 文字列とコメントを、前から 1 文字ずつ読んで見分ける（scanCode。codeOnly と同じ読み取り）。
  //    ・文字列：`…`（${…} は「〇〇」に置き換える。Q-76）・'…'・"…"。拾ったものは、あとで JSX の文を探すときに
  //      邪魔にならないよう、空白に置き換えておく。
  //    ・コメント（画面に出ない）は消す。「//」は、前が英数字や「:」のときは数えない（JSX の文の https://… を消さないため）。
  //    ・正規表現の書き方（/…/）も消す（画面に出ない。中の ` や ' を文字列の始まりと読み違えないため）。
  const rest = scanCode(spaced)
    .map((t) => {
      if (t.kind === 'code') {
        return t.text
      }
      if (t.kind === 'string' || t.kind === 'template') {
        texts.push(t.value)
        return ' '
      }
      return ''
    })
    .join('')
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
    'AppRouter の中で使ってください': '作る人向けの間違いの知らせ（useAuth と同じ。lib/liveLocation.ts）。画面には出ない',
    'updateList で途中かどうかを変えた。replaceList か endPage を使う':
      '作る人向けの間違いの知らせ（messages/useMiddleView.ts。開発中・テストのときだけ止める）。画面には出ない',
    '途中でないのに endPage で hasNewer を渡した。呼ぶ前に flags.middle を確かめる': '同じく、作る人向けの間違いの知らせ。画面には出ない',
    'localStorage に置く「最後に開いていた場所」。書いた中身ではないので、ログアウトでは消さない（Q-67）':
      'lib/tabMemory.ts の「ログアウトで消さない種類」の一覧に書いた理由（コードの中の説明）。画面には出ない',
    'S-03 でログインが切れたことの覚え（lib/invite.ts・Q-308・Q-327）。ログインしていない人の画面の出し方で、誰のものでもない（中身はリンクの文字と切れ方だけ）。ログインし直したら S-03 が消す':
      '同じく、コードの中の説明',
    '人の番号は名前ではなく中身に入っている。このファイルが中身を読んで消す': '同じく、コードの中の説明',
    'この仕組み自身が使う、書いたときのログアウトの回数の表。消すときに一緒に直す': '同じく、コードの中の説明',
    '結果の分からない・「少し前に作っています」と聞かれた「作る」の合言葉（lib/createKeys.ts）。消すと、入り直してからのやり直しで 2 つできるので、ログアウトでは消さない（Q-600）。入れた文字は、そのままは置かない':
      '同じく、コードの中の説明',
    '書けるかを試して、すぐ消す（lib/tabStore.ts）': '同じく、コードの中の説明',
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
    expect(screen.has('通信を確かめて、もう一度試してください。'), "'…' の文").toBe(true)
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

  // 文の切れ端（リンクにはさまれて切れた文など）は、短くてどこにでも出るので、決まったファイルの中だけで許す。
  // ほかのファイルに同じ切れ端が出たら、許さない（「と」だけの文を、どの画面でも素通りさせないため）。
  const allowedFragments: Record<string, { file: string; why: string }> = {
    '登録すると、': {
      file: 'components/PolicyLinks.tsx',
      why: '同意の一文の頭。間の「利用規約」「プライバシーポリシー」がリンクなので、文が切れて拾われる（一文全体は画面設計書 S-01・機能定義書 A-20 にそのまま書いてある）',
    },
    'と': { file: 'components/PolicyLinks.tsx', why: '同じく、同意の一文の、2 つのリンクの間の字' },
  }
  const fragmentFiles = (text: string) =>
    Object.entries(screenSources)
      .filter(([, code]) => screenTexts(code, '').includes(text))
      .map(([path]) => path.replace(/^(\.\.\/)+/, ''))

  it('文の切れ端は、許したファイルの中だけにある', () => {
    for (const [text, { file }] of Object.entries(allowedFragments)) {
      expect(fragmentFiles(text), `「${text}」を出すファイル`).toEqual([file])
    }
  })

  it('画面の文とサーバーの文は、全部、設計書にある（ないものは、設計書に書くか、上の一覧に理由を書く）', () => {
    const missing: string[] = []
    for (const [text, path] of [...screen, ...server]) {
      if (allowed[text] === undefined && allowedFragments[text] === undefined && !inDocs(text)) {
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

describe('旗・印を、時間（setTimeout の 0 ミリ秒）で捨てない（L-151・L-203）', () => {
  // なぜ：「次の番で下ろす」は、ブラウザーによって次の合図より先に走り、印が早く消える（手元では通る）。
  // 印は、終わりの合図（キーを離した・窓を離れた・効果の片づけ）で捨てる。
  // 0 ミリ秒の予約を足すときは、旗ではないことを確かめて、下の一覧に数と理由を書く。
  const tsSources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  const allowed: Record<string, { count: number; why: string }> = {
    '../emoji/pickerClose.ts': { count: 4, why: '押し終わりの合図を受けたあとにフォーカスを見る・今の押しを配り終えてから次の押しを聞く' },
    '../lib/composerFocus.ts': { count: 1, why: '同じ番の中の作り直しを待ってから、行き先のない頼みを捨てる（ブラウザーの合図は待たない）' },
    '../lib/roster.tsx': { count: 1, why: '同じ描画で出た名前を、1 回の読みにまとめる' },
    '../lib/settingsDemoted.ts': { count: 1, why: '同じ番の中の作り直しと、移った先の場所が書かれるのを待つ（ブラウザーの合図は待たない）' },
    '../messages/MessageAttachments.tsx': { count: 1, why: '押しの見張りの予約より後から、時間を数え始める' },
    '../lib/insertRange.ts': { count: 1, why: '次のキーが来ない時の締め。キーが来れば keydown・keyup で先に決める' },
    '../lib/repeatPress.ts': { count: 1, why: 'テストが差しかえる時計の口（later）' },
    '../lib/screenTop.ts': { count: 1, why: '画面が変わったあと、次の画面の見出しを探し始める' },
  }

  it('setTimeout の 0 ミリ秒は、理由を書いた所にだけある', () => {
    const found: Record<string, number> = {}
    for (const [path, text] of Object.entries({ ...sources, ...tsSources })) {
      const code = codeOnly(text)
      const re = /\bsetTimeout\s*\(/g
      for (let m = re.exec(code); m !== null; m = re.exec(code)) {
        let depth = 0
        let end = m.index + m[0].length - 1
        for (; end < code.length; end++) {
          if (code[end] === '(') depth++
          else if (code[end] === ')' && --depth === 0) break
        }
        // 待つ時間を書かない形も、0 ミリ秒と同じ。
        const call = code.slice(m.index, end + 1)
        if (/,\s*0\s*,?\s*\)$/.test(call) || /^setTimeout\s*\(\s*[\w.]+\s*\)$/.test(call)) {
          found[path] = (found[path] ?? 0) + 1
        }
      }
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(allowed).map(([path, { count }]) => [path, count])))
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
  // 止めた時計（test/heldClock.ts）の下では waitFor が使えないので、同じように待つ until(() => ...) と書く。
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
        if (/expect\(currentLocation\(\)\)\.(?!not\.)/.test(line) && !/(?:waitFor|until)\(\(\) => expect\(currentLocation\(\)\)/.test(line)) {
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
        if (/className=\{?[`'"][^`'"]*\binvite-confirm\b/.test(line) || /\brole\s*=\s*(?:\{[^}\n]*)?["'`]alertdialog["'`]/.test(line)) {
          found.push(`${path}:${i + 1}`)
        }
      })
    }
    expect(found, '確かめは <ConfirmBox> で出す（窓の形は form="dialog"）').toEqual([])
  })

  // 問いの文（「〜しますか？」）を、部品の question に渡さずに画面に出していないか。
  // 枠の名前（invite-confirm）を変えて直書きされると上の検査をすり抜けるので、問いの文の側からも見る。
  // 部品に渡さない問いは、理由をここに書く。
  const questionExceptions: Record<string, string> = {
    '../pages/InvitePage.tsx': '招待のページの見出し（「〇〇に参加しますか？」）。元に戻せない操作の確かめではない（参加しても、あとで抜けられる）',
  }

  // 「ますか？」だけで拾うと、「ですか？」「ませんか？」・疑問符なし・空白入りの問いが漏れるので、語尾で拾う。
  // 「ですから」「ますから」は問いではないので除く。
  const QUESTION = /(?:ますか|ですか|ませんか|でしょうか)(?!ら)/g

  // question= に渡した値の範囲（{…} か "…"）。問いの文が、この範囲の中にあるかで見る
  // （「3 行前までに question= がある」で見ると、部品のすぐ下に直書きした問いが通った。L-50 の差分の再レビュー 2 回目の指摘）。
  function questionRanges(code: string): [number, number][] {
    const ranges: [number, number][] = []
    for (const m of code.matchAll(/\bquestion=/g)) {
      const at = m.index + m[0].length
      if (code[at] === '{') {
        ranges.push([at, scanFrom(code, at + 1, true).end])
      } else if (code[at] === '"' || code[at] === "'") {
        ranges.push([at, endOfQuote(code, at)])
      }
    }
    return ranges
  }
  // 問いの文のうち、question= の外にあるものの行の番号。
  const strayQuestions = (text: string): number[] => {
    const code = codeOnly(text)
    const ranges = questionRanges(code)
    return [...code.matchAll(QUESTION)]
      .filter((m) => !ranges.some(([from, to]) => from <= m.index && m.index < to))
      .map((m) => code.slice(0, m.index).split('\n').length)
  }

  it('「〜ますか？」の問いは、確かめの部品の question に渡している（直書きの確かめがない）', () => {
    const found: string[] = []
    for (const [path, text] of Object.entries(sources)) {
      if (path === CONFIRM_FILE || questionExceptions[path] !== undefined) {
        continue
      }
      for (const line of strayQuestions(text)) {
        found.push(`${path}:${line}`)
      }
    }
    expect(found, '問いは <ConfirmBox question=…> に渡す（確かめでない問いなら、理由を questionExceptions に書く）').toEqual([])
  })

  it('問いの文の検査は、部品のすぐ下の直書き・疑問符なし・空白入りも拾い、question= の中は通す（検査の検査）', () => {
    const inside = '<ConfirmBox\n  question={ok\n    ? `${a} を削除しますか？`\n    : "抜けますか？"}\n/>'
    expect(strayQuestions(inside)).toEqual([])
    const below = '<ConfirmBox question="消しますか？" />\n<p>本当に送りますか？</p>'
    expect(strayQuestions(below)).toEqual([2])
    expect(strayQuestions('<p>消しますか</p>')).toEqual([1])
    expect(strayQuestions('<p>送りますか ？</p>')).toEqual([1])
    expect(strayQuestions('<p>大事ですから、確かめます。</p>')).toEqual([])
  })

  it('問いの例外の一覧は、まだ「〜ますか？」を書いているファイルのもの（古い例外を残さない）', () => {
    const stale = Object.keys(questionExceptions).filter((path) => strayQuestions(sources[path] ?? '').length === 0)
    expect(stale).toEqual([])
  })
})

describe('窓・小さい部品は、画面ごと移ったら閉じる（U-05 ④）', () => {
  // なぜ：閉じ忘れた窓は、移った先の画面の上に残り、押すと前の画面の操作をしてしまう。
  // 窓（role="dialog"）を出すファイルと、Esc で閉じるもの（札・一覧など、role="group" の重なりも入る）を出すファイルは、
  // lib/useCloseOnMove.ts を使う。使わないものは、理由をここに書く。
  // role だけで拾うと、role="group" の重なり（メンバーの札）が漏れた（L-50 の PR 前のレビューの指摘）ので、Esc の側からも拾う。
  const exceptions: Record<string, string> = {
    '../messages/MentionSuggest.tsx': '入力欄の文に付いた候補の一覧。移っても同じ会話の入力欄が残るなら、その文に合う候補のままで、前の画面の操作にならない。別の会話へ移ると入力欄ごと作り直されて消える',
    '../messages/MessageEditParts.tsx': 'Esc は編集をやめる（メッセージの行の中の編集の欄で、重なりではない）。同じ会話のまま移っても、編集中の文は残す決まり（画面設計書 4.5）',
    '../messages/ThreadPane.tsx': 'Esc はスレッドの列を閉じる（列そのもので、重なりではない）。移ったときの列の出し方は URL で決まる',
  }

  // role={…} の中で選ぶ書き方と、'Esc'（古いブラウザーの名前）・keyCode 27 の Esc も拾う。
  // 窓を出す書き方：role="dialog"（= の前後の空白・{条件 ? 'dialog' : …} も）、role を名前（定数・変数）から取る形、
  // ブラウザーの窓（<dialog>・showModal()。Esc もブラウザーが受けるので、下の Esc の側からは拾えない）。
  const DIALOG_ROLE = /(?<!\[)\brole\s*=\s*(?:\{[^}\n]*)?["'`](?:dialog|alertdialog)["'`]|\brole\s*=\s*\{\s*[A-Za-z_$][\w$.]*\s*\}|<dialog\b|\.showModal\s*\(/
  const ESC_KEY = /['"`]Esc(?:ape)?['"`]|\b(?:keyCode|which)\s*===?\s*27\b/
  const dialogFiles = Object.entries(sources).filter(
    ([, text]) => DIALOG_ROLE.test(codeOnly(text)) || ESC_KEY.test(codeOnly(text)),
  )
  const useCloseOnMoveCalls = (text: string) => (codeOnly(text).replace(/import[^\n]*\n/g, '').match(/\buseCloseOnMove\(/g) ?? []).length

  it('窓を出すファイルを拾えている', () => {
    // MembersDialog・StartDmDialog・EmojiPicker・MessageAttachments（画像を大きく見る）・ConfirmBox・MemberCard・WorkspaceSwitcher。
    expect(dialogFiles.length).toBeGreaterThanOrEqual(7)
  })

  it('窓を出すファイルは、useCloseOnMove を使うか、使わない理由が一覧にある', () => {
    const missing = dialogFiles
      .filter(([path, text]) => useCloseOnMoveCalls(text) === 0 && exceptions[path] === undefined)
      .map(([path]) => path)
    expect(missing, 'useCloseOnMove(…) で、移ったら閉じる').toEqual([])
  })

  it('1 つのファイルで窓を 2 つ出すなら、useCloseOnMove も窓の数だけ呼ぶ（2 つ目の窓の閉じ忘れを防ぐ）', () => {
    const short = dialogFiles
      .filter(([path]) => exceptions[path] === undefined)
      .filter(([, text]) => (codeOnly(text).match(new RegExp(DIALOG_ROLE.source, 'g')) ?? []).length > useCloseOnMoveCalls(text))
      .map(([path]) => path)
    expect(short).toEqual([])
  })

  it('窓・Esc の拾い方は、すり抜けやすい書き方も拾う（検査の検査）', () => {
    const caught = [
      ' role={open ? "dialog" : undefined}',
      " role='alertdialog'",
      ' role={`dialog`}',
      ' role = "dialog"',
      ' role={DIALOG_ROLE}',
      '<dialog open>',
      'ref.current?.showModal()',
    ]
    expect(caught.filter((line) => !DIALOG_ROLE.test(line))).toEqual([])
    expect([" role={muted ? 'img' : undefined}", ' role="group"', ' aria-haspopup="dialog"', "el.closest('a, [role=\"dialog\"]')"].filter((line) => DIALOG_ROLE.test(line))).toEqual([])
    expect(["event.key === 'Esc'", 'event.keyCode === 27', "key === 'Escape'", 'e.which === 27'].filter((line) => !ESC_KEY.test(line))).toEqual([])
  })

  it('一覧に書いた理由は、まだ窓を出すファイルのもの（古い例外を残さない）', () => {
    const stale = Object.keys(exceptions).filter((path) => !dialogFiles.some(([p]) => p === path))
    expect(stale).toEqual([])
  })
})

describe('後ろを暗くした窓（aria-modal）は、開いている間、後ろの画面を inert にする（U-05 ⑥・Q-336）', () => {
  // なぜ：aria-modal だけでは、読み上げる道具によっては後ろの画面が読めた（PR #40 の Claude のレビューの指摘）。
  // 窓を足したときに付け忘れないよう、次を見る。どれもコメントを除いたコードで見る。
  //   ① aria-modal を書いたファイル（.tsx も .ts も。値は問わない）は、窓の数だけ useInertOutside を呼ぶ。
  //   ② useInertOutside に渡す ref は、そのファイルで ref={…} として要素に付けている（別の ref を渡して数だけ合わせない）。
  //      2 つ目の引数（窓の形のときだけ、など）は、いつも偽になる式（false・(false)・!true・open && 0・open ? false : false・
  //      同じファイルの const NEVER = false を渡す、など）にしない（いつも効かない形にしない）。
  //      useInertOutside は呼ぶだけにする（別の名前に入れて呼ぶと、数えられない）。
  //   ③ 窓（role="dialog"・"alertdialog"。JSX の属性も、{ role: 'dialog' } の書き方も、<dialog>・showModal() も）を出すのに
  //      aria-modal がないファイル（.tsx も .ts も）は、後ろを止めない窓（重なりの小さい部品）として、理由を下の一覧に書く。
  // ref を付けた要素が本当にその窓か（窓が 2 つあるファイル・別の部品の中の呼び出し）は、ファイルを読む検査では決めきれない。
  // それは、テストの間ずっとの見張り（test/inertWatch.ts）が、窓を開いたすべてのテストで、実際の画面で確かめる。
  const tsSources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  const allSources: Record<string, string> = { ...sources, ...tsSources }
  // aria-modal の書き方：aria-modal="true"・aria-modal={open}・値なしの aria-modal・{ 'aria-modal': true } の展開・setAttribute('aria-modal', …)・
  // DOM の el.ariaModal = …。
  const MODAL = /(?<![\w-])aria-modal(?![\w-])|\bariaModal\b/g
  // 窓の書き方：JSX の属性・{ role: 'dialog' }・el.role = 'dialog'・role={変数}・role={'dia' + 'log'}（つなげた文字）・
  // setAttribute('role', 'dialog')・<dialog>・createElement('dialog')・showModal()。CSS の選び方（[role="dialog"]）は拾わない。
  const DIALOG = new RegExp(
    [
      String.raw`(?<!\[)\brole['"]?\s*[=:]\s*(?:\{[^}\n]*)?["'\`](?:dialog|alertdialog)["'\`]`,
      String.raw`\brole\s*=\s*\{\s*[A-Za-z_$][\w$.]*\s*\}`,
      String.raw`\brole\s*=\s*\{[^}\n]*\+`,
      String.raw`setAttribute\(\s*["'\`]role["'\`]\s*,\s*["'\`](?:alert)?dialog["'\`]`,
      String.raw`createElement\(\s*["'\`]dialog["'\`]`,
      String.raw`<dialog\b`,
      String.raw`\.showModal\s*\(`,
    ].join('|'),
  )
  const nonModal: Record<string, string> = {
    '../emoji/EmojiPicker.tsx': '絵文字を選ぶ小さい部品（開いたボタンのそばに出す重なり）。後ろを暗くしない。外を押すと閉じる（画面設計書 S-05）',
  }
  // コメントを除いたコード（import の行も残す。import の行に aria-modal・useInertOutside( は出てこない）。
  const code = (text: string) => codeOnly(text)
  // 呼び出しの書き方：型引数つき（useInertOutside<HTMLDivElement>(…)）も呼び出しとして数える。
  const CALL = /\buseInertOutside\s*(?:<[^<>()]*>)?\s*\(/g
  // 文字列（'…'・"…"・`…`）の終わりの位置（start は開きの引用符の位置）。
  const stringEnd = (text: string, start: number): number => {
    const quote = text[start]
    for (let i = start + 1; i < text.length; i++) {
      if (text[i] === '\\') {
        i++
        continue
      }
      if (text[i] === quote) {
        return i
      }
    }
    return text.length
  }
  // useInertOutside( の引数を、かっこの入れ子と文字列の中を見分けて取り出す（(false)・2 行にまたがる呼び出し・x === ")" も読む）。
  const inertCalls = (text: string): string[][] => {
    const calls: string[][] = []
    for (const m of text.matchAll(CALL)) {
      const args: string[] = []
      let depth = 0
      let current = ''
      for (let i = (m.index ?? 0) + m[0].length; i < text.length; i++) {
        const ch = text[i]
        if (ch === "'" || ch === '"' || ch === '`') {
          const end = stringEnd(text, i)
          current += text.slice(i, end + 1)
          i = end
          continue
        }
        if (depth === 0 && (ch === ')' || ch === ',')) {
          args.push(current.trim())
          current = ''
          if (ch === ')') {
            break
          }
          continue
        }
        if (ch === '(' || ch === '[' || ch === '{') depth++
        if (ch === ')' || ch === ']' || ch === '}') depth--
        current += ch
      }
      calls.push(args.filter((a, i) => a !== '' || i === 0))
    }
    return calls
  }
  // 2 つ目の引数が、いつも偽になる式か。名前（変数・プロパティ）を、いろいろな値に置きかえて実際に計算し、
  // どの組み合わせでも偽なら「いつも偽」。値は、true・false・null・undefined・0・1・2・-1・空の文字と、
  // 式の中の文字・数（とその前後の数）。式の中の数・文字でだけ真になる式（count > 1・x === 5・mode === 'a'）も、正しく真になる。
  // 名前が同じファイルの一番外の const 名前 = 式（1 行で終わるもの）なら、その式に置きかえてから計算する（const NEVER = false を渡す、を拾う）。
  // 計算しないもの（いつも偽とは言えない、とする）：知らない関数を呼ぶ・[ ] で読む・?. ・テンプレートの ${…}・=>・new を含む式、
  // 名前が 4 つより多い式。どの組み合わせも計算できなかった式。
  const KEEP_WORDS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'void', 'typeof', 'Boolean', 'Number', 'String'])
  const NOT_EVALUATED = /\[|\?\.|\$\{|=>|\bnew\b/
  const isFixed = (arg: string, fileCode = ''): boolean => {
    // 型の書き足し（as boolean）を外す。
    let expr = arg.replace(/\bas\s+[A-Za-z_$][\w$.<>[\]]*/g, '')
    // 同じファイルの一番外の const 名前 = 式（1 行で終わるもの）を、1 回だけ置きかえる。
    // 次の行が演算子で続く（const X = false\n  || y）・行の終わりが演算子の式は、置きかえない（1 行目だけでは値が決まらない）。
    expr = expr.replace(/\b[A-Za-z_$][\w$]*\b/g, (name) => {
      if (KEEP_WORDS.has(name)) return name
      const found = new RegExp(String.raw`^const\s+${name}\s*(?::[^=\n]+)?=\s*([^;\n]+);?[ \t]*\n?([^\n]*)`, 'm').exec(fileCode)
      if (found === null) return name
      const value = found[1].trim()
      const next = found[2].trim()
      if (/(?:[|&?:+\-*/%<>=!,(]|\.)$/.test(value) || /^(?:[|&?:+\-*/%<>=.]|\?\?)/.test(next)) return name
      return `(${value})`
    })
    if (NOT_EVALUATED.test(expr)) return false
    // 文字列と、そのほかに分ける。
    const parts: { text: string; isString: boolean }[] = []
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i]
      if (ch === "'" || ch === '"' || ch === '`') {
        const end = stringEnd(expr, i)
        parts.push({ text: expr.slice(i, end + 1), isString: true })
        i = end
        continue
      }
      const last = parts.at(-1)
      if (last !== undefined && !last.isString) {
        last.text += ch
      } else {
        parts.push({ text: ch, isString: false })
      }
    }
    const NAME = /(?<![\w$.])[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*/g
    const names = new Set<string>()
    const numbers = new Set<string>()
    for (const part of parts.filter((p) => !p.isString)) {
      for (const m of part.text.matchAll(NAME)) {
        const name = m[0].replace(/\s+/g, '')
        if (KEEP_WORDS.has(name)) continue
        // 知らない関数を呼んでいる：計算できない。
        if (/^\s*\(/.test(part.text.slice((m.index ?? 0) + m[0].length))) return false
        names.add(name)
      }
      for (const m of part.text.matchAll(/(?<![\w$.])\d+(?:\.\d+)?/g)) {
        const n = Number(m[0])
        for (const v of [n, n + 1, n - 1, -n]) numbers.add(String(v))
      }
    }
    if (names.size > 4) return false
    const values = ['true', 'false', 'null', 'undefined', '0', '1', '2', '-1', "''", ...numbers, ...parts.filter((p) => p.isString).map((p) => p.text)]
    const list = [...names]
    const combos = (n: number): string[][] => (n === 0 ? [[]] : combos(n - 1).flatMap((rest) => values.map((v) => [...rest, v])))
    let evaluated = 0
    for (const combo of combos(list.length)) {
      const filled = parts
        .map((p) => (p.isString ? p.text : p.text.replace(NAME, (m) => { const at = list.indexOf(m.replace(/\s+/g, '')); return at < 0 ? m : combo[at] })))
        .join('')
      let result: unknown
      try {
        // 自分たちのコードの短い式（名前は値に置きかえ済み・関数の呼び出しや [ ] を含まない）を、検査のために計算するだけ。
        result = new Function(`return (${filled})`)()
      } catch {
        // この組み合わせでは計算できない（null.x など）：この組み合わせだけ飛ばす。
        continue
      }
      evaluated += 1
      if (result) return false
    }
    return evaluated > 0
  }
  const modalFiles = Object.entries(allSources).filter(
    ([path, text]) => path !== '../lib/useInertOutside.ts' && (code(text).match(MODAL) ?? []).length > 0,
  )

  it('aria-modal を書いたファイルを拾えている', () => {
    // ConfirmBox・MembersDialog・StartDmDialog・MessageAttachments（画像を大きく見る幕）。
    expect(modalFiles.length).toBeGreaterThanOrEqual(4)
  })

  it('① aria-modal を書いたファイルは、窓の数だけ useInertOutside を呼ぶ', () => {
    const short = modalFiles
      .filter(([, text]) => (code(text).match(CALL) ?? []).length < (code(text).match(MODAL) ?? []).length)
      .map(([path]) => path)
    expect(short, 'useInertOutside(窓の ref) を呼ぶ').toEqual([])
  })

  it('①-2 aria-modal を書いたファイルは、窓の数だけ <ModalLayer> の中に描く（列の中に描くと、列が隠れたとき画面のどこも押せなくなる。Q-604）', () => {
    const count = (text: string, re: RegExp) => (code(text).match(re) ?? []).length
    const wrong = modalFiles
      .filter(([, text]) => count(text, /<ModalLayer\b/g) < count(text, MODAL) || (code(text).match(/<ModalLayer\b[\s\S]*?<\/ModalLayer>/g) ?? []).join('').match(MODAL)?.length !== count(text, MODAL) || count(text, /\bcreatePortal\b/g) > 0)
      .map(([path]) => path)
    expect(wrong, '窓は components/ModalLayer.tsx の <ModalLayer> の中に描く（createPortal をじかに使わない）').toEqual([])
  })

  it('② useInertOutside に渡す ref は、そのファイルで要素に付けている。2 つ目の引数に false をそのまま書かない', () => {
    const problems: string[] = []
    for (const [path, text] of modalFiles) {
      for (const [ref, enabled] of inertCalls(code(text))) {
        if (!/^[\w$.]+$/.test(ref) || !new RegExp(String.raw`\bref=\{\s*${ref.replaceAll('.', String.raw`\.`)}\s*\}`).test(code(text))) {
          problems.push(`${path}：${ref} を ref={…} で要素に付けていない`)
        }
        if (enabled !== undefined && isFixed(enabled, code(text))) {
          problems.push(`${path}：2 つ目の引数が値の決まった式（${enabled}）`)
        }
      }
    }
    expect(problems).toEqual([])
  })

  it('見張りを外した所（allowInertBreak）は、全部 test/inertBreaks.ts の表に理由つきで載っている', () => {
    const testFiles = import.meta.glob<string>(['../**/*.test.tsx', '../**/*.test.ts'], { query: '?raw', import: 'default', eager: true })
    const calls: Record<string, number> = {}
    for (const [path, text] of Object.entries(testFiles)) {
      const count = (codeOnly(text).match(/\ballowInertBreak\(/g) ?? []).length
      if (count > 0) {
        calls[path.replace(/^\.\.\//, '')] = count
      }
    }
    const listed: Record<string, number> = {}
    for (const b of inertBreaks) {
      listed[b.file] = (listed[b.file] ?? 0) + 1
    }
    expect(calls).toEqual(listed)
    expect(inertBreaks.filter((b) => b.why.trim() === '')).toEqual([])
  })

  it('useInertOutside は呼ぶだけにする（別の名前に入れて呼ぶと、①② で数えられない）', () => {
    const aliased = Object.entries(allSources)
      .filter(([path]) => path !== '../lib/useInertOutside.ts')
      .filter(([, text]) => {
        // import の行のファイルの名前（'../lib/useInertOutside.ts'）は数えない。
        const all = (code(text).match(/\buseInertOutside\b(?!\.ts)/g) ?? []).length
        const imports = (code(text).match(/\bimport\s*(?:type\s*)?\{[^}]*\buseInertOutside\b/g) ?? []).length
        return all - imports - (code(text).match(CALL) ?? []).length !== 0
      })
      .map(([path]) => path)
    expect(aliased).toEqual([])
  })

  it('閉じたあとにフォーカスを戻す印は、窓の閉じる処理（onClose）だけが立てる（印が残ったまま次に開かない）', () => {
    // 印を捨てる行はない（通る道がない）。その前提を、ここで守る：印を立てる所を増やさない・閉じる処理をほかから呼ばない。
    // 印への代入（=・||=・&&=・??=）を全部数える。立てる所 1 つと、閉じた書き直しで消す所（= false）1 つだけ。
    const assigns = (text: string, ref: string) =>
      [...text.matchAll(new RegExp(String.raw`\b${ref}\.current\s*((?:\|\||&&|\?\?)?=)(?!=)\s*([^\n;]*)`, 'g'))].map((m) => `${m[1]} ${m[2].trim()}`)
    const ws = code(allSources['../pages/WorkspacePage.tsx'] ?? '')
    expect(assigns(ws, 'startDmReturnRef').sort()).toEqual(['= false', '= true'])
    expect(ws).toMatch(/const closeStartDm = useCallback\(\(\) => \{\s*startDmReturnRef\.current = true/)
    // closeStartDm を使ってよい所：定義・依存の一覧（[…]）・StartDmDialog の onClose（そのまま渡す・関数で包む）。
    const outside = [...ws.matchAll(/\bcloseStartDm\b/g)].filter((m) => {
      const before = ws.slice(Math.max(0, (m.index ?? 0) - 40), m.index)
      const lineBefore = before.slice(before.lastIndexOf('\n') + 1)
      return !/const\s+$/.test(before) && !/onClose=\{\s*(?:\(\)\s*=>\s*)?$/.test(before) && !/\[[^\]]*$/.test(lineBefore)
    })
    expect(outside.length, 'closeStartDm は、定義・依存の一覧・StartDmDialog の onClose だけで使う').toBe(0)
    expect(ws).toMatch(/onClose=\{\s*(?:\(\)\s*=>\s*)?closeStartDm/)
    const ma = code(allSources['../messages/MessageAttachments.tsx'] ?? '')
    expect(assigns(ma, 'returnToOpenerRef').sort()).toEqual(['= !vanished', '= false'])
    expect(ma).toMatch(/onClose=\{\(vanished\) => \{\s*returnToOpenerRef\.current = !vanished/)
  })

  it('③ 窓を出すのに aria-modal がないファイルは、後ろを止めない窓として理由が一覧にある。一覧は古くない', () => {
    const missing = Object.entries(allSources)
      .filter(([path, text]) => DIALOG.test(code(text)) && (code(text).match(MODAL) ?? []).length === 0 && nonModal[path] === undefined)
      .map(([path]) => path)
    expect(missing, 'aria-modal="true" と useInertOutside を付けるか、後ろを止めない理由を nonModal に書く').toEqual([])
    const stale = Object.keys(nonModal).filter((path) => !DIALOG.test(code(allSources[path] ?? '')))
    expect(stale).toEqual([])
  })

  it('aria-modal の拾い方は、いろいろな書き方を拾い、似た名前は拾わない（検査の検査）', () => {
    const caught = ['aria-modal="true"', 'aria-modal={open}', '<div aria-modal>', "{...{ 'aria-modal': true }}", "el.setAttribute('aria-modal', 'true')"]
    expect(caught.filter((line) => (line.match(MODAL) ?? []).length === 0)).toEqual([])
    expect(['data-aria-modal="x"', 'aria-modality'].filter((line) => (line.match(MODAL) ?? []).length > 0)).toEqual([])
    // import を含む言葉（important など）の行でも、拾い落とさない（前は import の行ごと消していた）。
    expect(code('<div className="important" aria-modal="true">').match(MODAL)?.length).toBe(1)
  })

  it('②・③ の読み方は、いろいろな書き方を拾い、拾ってはいけないものは拾わない（検査の検査）', () => {
    // 2 つ目の引数：いつも偽になる式は拾う。名前を含んで値が変わる式・いつも真の式（いつも効く＝正しい）は拾わない。
    const fixed = [
      'useInertOutside(a, false)',
      'useInertOutside(a, (false))',
      'useInertOutside(a,\n  false,\n)',
      'useInertOutside(a, !true)',
      'useInertOutside(a, 0 > 1)',
      'useInertOutside(a, false as boolean)',
      'useInertOutside(a, enabled && false)',
      'useInertOutside(a, open && ((false)))',
      'useInertOutside(a, open ? false : false)',
      'useInertOutside(a, open && 0)',
      'useInertOutside(a, Boolean(false))',
      'useInertOutside(a, NEVER)',
    ]
    // 一番外の const NEVER は拾う。OTHER_CONST = 5 は、5 と比べる式を真にできる。LATER は次の行で続くので置きかえない。
    // 関数の中の const open = false（一番外でない）は、引数の open に当てない。
    const fileWithConst = 'const NEVER = false\nconst OTHER_CONST = 5\nconst LATER = false\n  || later\nfunction f() {\n  const open = false\n}\n'
    expect(fixed.filter((call) => !isFixed(inertCalls(call)[0][1] ?? 'x', fileWithConst))).toEqual([])
    const live = [
      'useInertOutside(a, open)',
      "useInertOutside(a, form === 'dialog')",
      'useInertOutside(a, current !== null)',
      'useInertOutside(a, open && !busy)',
      'useInertOutside(a, cond && false || y)',
      "useInertOutside(a, 'false')",
      'useInertOutside(a, true)',
      'useInertOutside(a, props.open)',
      'useInertOutside(a, isOpen(x))',
      'useInertOutside(a, count > 1)',
      'useInertOutside(a, n >= 2)',
      'useInertOutside(a, items.length > 1)',
      'useInertOutside(a, x === 2)',
      'useInertOutside(a, x == 5)',
      'useInertOutside(a, x === -1)',
      'useInertOutside(a, x === undefined)',
      'useInertOutside(a, typeof x === "undefined")',
      'useInertOutside(a, x?.y)',
      'useInertOutside(a, mode === OTHER_CONST)',
      'useInertOutside(a, LATER)',
      'useInertOutside(a, open)',
      'useInertOutside(a, `${x}` === "1")',
      "useInertOutside(a, a['constructor'])",
    ]
    expect(live.filter((call) => isFixed(inertCalls(call)[0][1], fileWithConst))).toEqual([])
    expect(inertCalls('useInertOutside(dialogRef)')).toEqual([['dialogRef']])
    expect(inertCalls('useInertOutside(importantRef, f(x, y))')).toEqual([['importantRef', 'f(x, y)']])
    expect(inertCalls('useInertOutside<HTMLDivElement>(ref, x === ")")')).toEqual([['ref', 'x === ")"']])
    // 窓の書き方：拾うものと、拾ってはいけないもの。
    const dialogs = [
      'role="dialog"',
      "role='alertdialog'",
      "{ role: 'dialog' }",
      "{ 'role': 'dialog' }",
      "el.role = 'dialog'",
      'role={ROLE}',
      "role={'dia' + 'log'}",
      "el.setAttribute('role', 'dialog')",
      "document.createElement('dialog')",
      '<dialog open>',
      'el.showModal()',
    ]
    expect(dialogs.filter((line) => !DIALOG.test(line))).toEqual([])
    expect(['[role="dialog"]', "closest('[role=\"dialog\"]')", 'roles = "dialog"', "role={open ? 'img' : undefined}"].filter((line) => DIALOG.test(line))).toEqual([])
    expect(['el.ariaModal = "true"'].filter((line) => (line.match(MODAL) ?? []).length === 0)).toEqual([])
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
    // 次の見出し（### か ####）まで。すぐ後ろの「離れたあとの知らせの枠」の表は、別の部品の表なので読まない。
    const nextSection = screenDesign.indexOf('\n### ', start)
    const nextSub = screenDesign.indexOf('\n#### ', start + 1)
    const end = nextSub !== -1 && nextSub < nextSection ? nextSub : nextSection
    const section = screenDesign.slice(start, end)
    const cells: string[] = []
    let header: string[] | null = null
    // 何番目の表か。2 つ目（窓の形）の表は、1 つ目と同じ状態・列の名前があるので、マスの名前の頭に「窓の形・」を付けて見分ける。
    let tableNo = 0
    let prefix = ''
    for (const line of section.split('\n')) {
      if (!line.startsWith('|')) {
        header = null
        continue
      }
      const parts = line.split('|').slice(1, -1).map((c) => c.trim())
      if (header === null) {
        header = parts
        tableNo += 1
        prefix = tableNo >= 2 ? '窓の形・' : ''
        continue
      }
      if (parts.every((c) => /^-+$/.test(c))) {
        continue
      }
      parts.slice(1).forEach((cell, i) => {
        if (!cell.startsWith('（起きない')) {
          const column = header![i + 1].replace(/（[^）]*）$/, '')
          cells.push(`${prefix}${parts[0].replace(/（[^）]*）$/, '')} × ${column}`)
        }
      })
    }
    return cells
  }
  // it・it.each(…)・test の名前を、' でも ` でも " でも拾う（書き方を変えて、表の検査をすり抜けない）。
  const testNames = [
    ...codeOnly(componentTest).matchAll(/\b(?:it|test)(?:\.each\([^)]*\))?\(\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g),
  ].map((m) => m[2])

  it('部品のテストに、同じ名前のテストが 2 つない（片方を直しても、もう片方が残って表と合わなくなる）', () => {
    const dup = testNames.filter((name, i) => testNames.indexOf(name) !== i)
    expect(dup).toEqual([])
  })

  it('表とテストを読めている', () => {
    // 1 つ目の表（6 行 × 10 列＝60。起きない 14 マスを除く）の 46 マスと、窓の形の表（6 行 × 9 列＝54。起きない 11 マスを除く）の 43 マス。
    expect(tableCells().length).toBe(89)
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

describe('履歴を戻るのは、共通の部品 lib/stepBack.ts と lib/moveOrder.ts だけで書く（U-01・Q-671）', () => {
  // なぜ：「今から数えて 1 つ戻る」は、ブラウザの「戻る」と重なると足し算になり、2 つ戻る（L-98。画面ごとに書いた 5 か所で起きた）。
  // 行き先の 1 件を名指しする useStepBack() を使う。
  // 途中で行を替えた書き方も拾えるように、行ごとでなく全文で見る。
  const tsSources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts', '!../test/**'], { query: '?raw', import: 'default', eager: true })
  const all = { ...sources, ...tsSources }
  const STEPS = [
    // navigate に渡してよいのは、文字列・{ … }・場所の名前（to・target・path・pathOf(…)）だけ。数の名前は並べきれないので、ほかは全部拾う。
    /\bnavigate\(\s*(?!['"`{]|(?:to|target|path)\s*[,)]|pathOf\()[^\s)]/g,
    /\bhistory\s*\??\.\s*(?:back|forward|go)\b/g,
    /=\s*(?:window\s*\.\s*)?history\s*(?:[;\n]|as\b)/g,
    /\{[^{}]*\b(?:back|forward|go)\b[^{}]*\}\s*=\s*(?:window\s*\.\s*)?history\b/g,
    /\btraverseTo\b/g,
    /\bnavigation\s*\??\.\s*(?:back|forward)\b/g,
  ]
  const stepsOf = (text: string) => STEPS.flatMap((re) => [...codeOnly(text).matchAll(re)].map((m) => m[0].trim()))

  const OWN = /(?:^|\/)(?:stepBack|moveOrder)\.ts$/

  it('stepBack.ts と moveOrder.ts の中の、戻る書き方を拾えている（検査の検査）', () => {
    const own = Object.entries(all).filter(([path]) => OWN.test(path))
    const stepsIn = (name: string) => own.filter(([path]) => path.endsWith(name)).flatMap(([, text]) => stepsOf(text))
    expect(own).toHaveLength(2)
    // 名指しできない古いブラウザーの navigate(-1)・navigate(to.idx - here.idx)。
    expect(stepsIn('stepBack.ts')).toHaveLength(2)
    // 名指し（traverseTo）・移った 1 件へ数で帰す history.go・場所を足し直す navigate(createPath(…))。
    expect(stepsIn('moveOrder.ts')).toHaveLength(3)
    for (const bad of [
      'navigate(-1)',
      'void navigate( -2 )',
      'navigate(\n  -1,\n)',
      'navigate(1)',
      'navigate(delta)',
      'navigate(to.idx - here.idx)',
      'navigate(isBack ? -1 : 0)',
      'navigate(BACK)',
      'const h = window.history as History',
      'router.navigate(-1)',
      'window.history.back()',
      'history?.back()',
      'history.go(-1)',
      'const h = window.history\n',
      'const { back } = window.history',
      'navigation.traverseTo(key)',
      'window.navigation?.back()',
    ]) {
      expect(stepsOf(bad), bad).toHaveLength(1)
    }
    for (const good of ["navigate('/w/3')", '// navigate(-1) は使わない', 'stepBack(toList)', 'history.replaceState(null)', 'navigate(target, { replace: true })', 'navigate(\n  `/w/3`,\n)', 'navigate({ pathname })']) {
      expect(stepsOf(good), good).toHaveLength(0)
    }
  })

  it('ほかの画面のコードに、履歴を戻る書き方がない', () => {
    const found = Object.entries(all)
      .filter(([path]) => !OWN.test(path))
      .flatMap(([path, text]) => stepsOf(text).map((step) => `${path}: ${step}`))
    expect(found, 'lib/stepBack.ts の useStepBack() を使う').toEqual([])
  })

  it('ルーターは lib/moveOrder.ts の createAppRouter() で作り、main.tsx がそれを使う（L-126・L-127）', () => {
    // なぜ：移動の順番は、ここで包んだ navigate が守る。ほかで作ったルーターは、「戻る」の途中の移動で画面とアドレスがずれる。
    const makers = Object.entries(all).filter(([, text]) => /\bcreate(?:Browser|Hash|Memory)Router\b|<(?:Browser|Hash|Memory)Router\b/.test(codeOnly(text))).map(([path]) => path)
    expect(makers).toHaveLength(1)
    expect(makers[0]).toMatch(/moveOrder\.ts$/)
    const main = Object.entries(all).find(([path]) => /(?:^|\/)main\.tsx$/.test(path))?.[1] ?? ''
    expect(codeOnly(main)).toMatch(/const router = createAppRouter\(/)
  })

  it('順番を守る部品の中身と、履歴を直接書きかえる書き方を、ほかの画面で使っていない（L-126）', () => {
    // なぜ：moveToEntry・beginMove・traverse を直に呼ぶと、着くまで待つ所（whenInPlace）を通らない。pushState などは、ルーターを通らない。
    const LIMITS: [RegExp, RegExp][] = [
      [/\bmoveToEntry\b/, /(?:^|\/)(?:stepBack|useLeaveGuard)\.ts$/],
      [/\b(?:beginMove|traverse)\b/, OWN],
      [/\b(?:pushState|replaceState)\b|\blocation\s*\.\s*(?:(?:hash|href|pathname|search)\s*\+?=(?!=)|(?:assign|replace)\s*\()|\b(?:window|document)\s*\.\s*location\s*=(?!=)/, /^$/],
    ]
    const found = Object.entries(all).flatMap(([path, text]) => LIMITS.filter(([word, home]) => word.test(codeOnly(text)) && !home.test(path)).map(([word]) => `${path}: ${word.source}`))
    expect(found).toEqual([])
    // 検査の検査：部品の中では拾えている。
    for (const [word] of LIMITS.slice(0, 2)) {
      expect(Object.values(all).some((text) => word.test(codeOnly(text)))).toBe(true)
    }
    for (const bad of ["history.pushState(null, '', to)", "window.location.hash = 'a'", "location.href = to", 'location.assign(to)', 'location.pathname = to', 'window.location = to']) {
      expect(LIMITS[2]![0].test(bad), bad).toBe(true)
    }
    expect(LIMITS[2]![0].test("location.hash === ''")).toBe(false)
  })

  it('useNavigate() の受け取り名は navigate だけ（名前を変えると、上の検査をすり抜ける）', () => {
    const found = Object.entries(all).flatMap(([path, text]) =>
      codeOnly(text)
        .split('useNavigate()')
        .slice(0, -1)
        .filter((before) => !before.endsWith('const navigate = '))
        .map((before) => `${path}: ${before.slice(-40)}`),
    )
    expect(found).toEqual([])
  })

  it('移動を止める useBlocker は lib/useLeaveGuard.ts だけで使い、ルーターの proceed は使わない（Q-677）', () => {
    // ルーターの proceed は、止めた「戻る」を「今から数えて」やり直すので、重なると 2 つ戻る。
    const users = Object.entries(all).filter(([, text]) => /\b(?:useBlocker|(?:unstable_)?usePrompt)\b/.test(codeOnly(text))).map(([path]) => path)
    expect(users).toHaveLength(1)
    expect(users[0]).toMatch(/useLeaveGuard\.ts$/)
    // blocker は、.state と .reset() だけで使う（ほかの名前に入れて渡すのも拾う）。
    const uses = [...codeOnly(all[users[0]]).matchAll(/\bblocker\b(.{0,8})/g)].map((m) => m[1]).filter((rest) => !/^(?:\.state\b|\.reset\(\)|\]\)| = useBl)/.test(rest))
    expect(uses).toEqual([])
    expect(codeOnly(all[users[0]])).not.toMatch(/\}\s*=\s*useBlocker\b|\bas\s+\w*[Bb]lock/)
  })
})

describe('移る前の確かめ（useBlocker）で「残る」を押したら、押した覚えを全部消す（U-01・Q-300）', () => {
  // なぜ：止めた移動を始めた部品（戻るのリンクなど）は「押した」と覚えたまま。消さないと、次に押しても黙って何もしない。
  // どの部品が始めたかは確かめの側では分からないので、lib/useOncePerPlace.ts の releaseAllPlaceClaims() で全部消す。
  // 止めた移動を取りやめるのは、lib/useLeaveGuard.ts の stay だけ（useBlocker はここだけで使う。上の検査）。
  // コメントを除いたコードで見る（コメントに releaseAllPlaceClaims() と書いただけで通さない）。
  const guards = Object.values(import.meta.glob<string>(['../lib/useLeaveGuard.ts'], { query: '?raw', import: 'default', eager: true }))

  it('取りやめる stay は、覚えを消すのと一緒に releaseAllPlaceClaims() を呼ぶ', () => {
    expect(guards).toHaveLength(1)
    const text = codeOnly(guards[0])
    const start = text.indexOf('const stay = ')
    expect(start).toBeGreaterThan(0)
    const body = text.slice(start, text.indexOf('}, [put])', start))
    expect(body).toMatch(/put\(null\)\s*releaseAllPlaceClaims\(\)/)
  })
})

describe('テストを飛ばさない（L-50 の 2 つ目の PR で、飛ばしていた 55 本を全部通るようにした）', () => {
  // なぜ：飛ばす印は、黙って増やすと、落ちるテストを隠す道になる。L-50 の 2 つ目の PR で 0 本にしたので、どこでも使わない。
  const testSources = import.meta.glob<string>(['../**/*.test.tsx'], { query: '?raw', import: 'default', eager: true })
  const requirements = Object.entries(designDocs).find(([path]) => path.endsWith('requirements.md'))?.[1] ?? ''

  // テストのファイルを全部（.test.ts も）。
  const allTests = {
    ...testSources,
    ...import.meta.glob<string>(['../**/*.test.ts'], { query: '?raw', import: 'default', eager: true }),
  }

  // テストの手伝いのファイル（test/ の .ts・.tsx）も見る。
  // 手伝いの中で it.skip を包むと、テストのファイルだけ見る検査をすり抜けるため。
  const helperSources = import.meta.glob<string>(['./*.ts', './*.tsx', '!./*.test.ts', '!./*.test.tsx'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })

  // 飛ばす・絞る書き方。it.concurrent.skip のような続けた形、{ skip: true } の形（行をまたいでも）、ctx.skip()、
  // it['skip'] の形、const { skip } = ctx のように取り出して呼ぶ形も拾う。
  // it.todo だけは使ってよい（本物のブラウザーでしか確かめられないものを、理由つきで記録する。飛ばすのではない）。
  // テストの名前（it・test・describe・suite・bench）に続くものだけを見て、ほかの「.only」「.fails」（x.only・result.fails）は拾わない。
  const TEST_FN = String.raw`\b(?:it|test|describe|suite|bench)(?:\.\w+)*`
  const SKIP_PATTERN = new RegExp(
    [
      // it.skip・it.concurrent.only・describe.skipIf・test.fails など
      String.raw`${TEST_FN}\.(?:skip|only|skipIf|runIf|fails)\b`,
      // describe.todo・test.todo（it.todo は使ってよい）
      String.raw`\b(?:describe|test|suite)\.todo\b`,
      // xit・xdescribe・fit・fdescribe（前が「.」や名前の続きのとき＝chart.fit( などは拾わない）
      String.raw`(?<![.\w$])(?:x(?:it|describe|test)|f(?:it|describe))\s*\(`,
      // 中から飛ばす：ctx.skip()・t.skip()・context.skipIf() など、どの名前でも「.skip(」の呼び出し
      String.raw`\.(?:skip|skipIf|runIf)\s*\(`,
      // it('…', { skip: true }, …)：名前のあとの { … } に skip・only・fails が true（行をまたいでも）
      String.raw`${TEST_FN}\s*\(\s*(?:'[^'\n]*'|"[^"\n]*"|` + '`[^`]*`' + String.raw`)\s*,\s*\{[^}]*\b(?:skip|only|fails)\s*:\s*true\b`,
      // it['skip'](…) の形
      String.raw`${TEST_FN}\s*\[\s*['"` + '`' + String.raw`](?:skip|only|skipIf|runIf|fails|todo)['"` + '`' + String.raw`]\s*\]`,
      // const { skip } = ctx・({ skip }) => … のように取り出す形
      String.raw`\{[^}\n]*\b(?:skip|only|skipIf|runIf)\b[^}\n]*\}\s*(?:=(?![=>])|\)\s*=>)`,
    ].join('|'),
    'g',
  )
  const skipFound = (text: string): number[] =>
    [...codeOnly(text).matchAll(SKIP_PATTERN)].map((m) => codeOnly(text).slice(0, m.index).split('\n').length)

  it('テストを飛ばす・絞る書き方（skip・only など）を使わない', () => {
    // なぜ：飛ばすと、落ちるテストを黙って隠せる。
    const found: string[] = []
    for (const [path, text] of Object.entries({ ...allTests, ...helperSources })) {
      for (const line of skipFound(text)) {
        found.push(`${path}:${line}`)
      }
    }
    expect(Object.keys(helperSources).length, '手伝いのファイルを読めている').toBeGreaterThan(5)
    expect(found, '飛ばさずに、通るように直す（どうしても今直せないものは、ユーザーに聞く）').toEqual([])
  })

  it('飛ばす・絞る書き方の検査は、すり抜けやすい形も拾い、ふつうのコードは拾わない（検査の検査）', () => {
    const caught = [
      "it.concurrent.skip('a', () => {})",
      "it('a', { skip: true }, () => {})",
      "it(\n  'a',\n  {\n    only: true,\n  },\n  () => {},\n)",
      'ctx.skip()',
      "it['skip']('a', () => {})",
      "describe.todo('a')",
      "it.fails('a', () => {})",
      "xit('a', () => {})",
      "fdescribe('a', () => {})",
      'const { skip } = ctx',
      "it('a', ({ skip }) => skip())",
    ]
    const passed = [
      "it.todo('a')",
      "it('a', () => {})",
      'const skipped = 1',
      'chart.fit(a)',
      'expect(x.only).toBe(1)',
      'const opts = { only: true }',
      "const kinds = ['todo']",
      'expect(result.fails.length).toBe(0)',
    ]
    expect(caught.filter((text) => skipFound(text).length === 0)).toEqual([])
    expect(passed.filter((text) => skipFound(text).length > 0)).toEqual([])
  })

  it('飛ばす印（itNextPr・itOrNext・nextPrIt）を、どのテストも使っていない。L-50 の本数は 0 本', () => {
    const used = Object.entries(allTests)
      .filter(([, text]) => /\b(?:itNextPr|itOrNext|nextPrIt|NEXT_PR_TITLES)\b/.test(codeOnly(text)))
      .map(([path]) => path)
    expect(used).toEqual([])
    expect(requirements).toContain('飛ばす印をなくした（0 本')
  })
})

// サーバーに書く呼び出し（api/ の関数）。下の 2 つの検査が同じ一覧を使う。
const WRITE_CALLS = [
  'signup', 'login', 'logout', 'createChannel', 'deleteChannel', 'joinChannel', 'leaveChannel', 'inviteToChannel',
  'startDm', 'createInvite', 'revokeInvite', 'joinInvite', 'kickMember', 'leaveWorkspace', 'transferOwner',
  'editMessage', 'reactToMessage', 'deleteMessage', 'saveProfile', 'settleProfile', 'createWorkspace',
]

describe('離れたあとの失敗を黙って捨てない（画面設計書 4.8「離れたあとの知らせの枠」の機械の検査。Q-339）', () => {
  // なぜ：返事を待つ間に画面ごと移ったあとに届いた失敗を、「部品がもうない」「打ち切った」「札が外れた」を理由に
  // 何もせず捨てると、押した操作が黙って使われない（U-02・Q-333）。共通の枠（useAwayOperation の fail）に出す。
  // 見るのは、サーバーに書く操作（上の WRITE_CALLS）を待つ関数の中だけ。読む処理（打ち切って捨ててよい）は見ない。
  const appSources = import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../**/*.test.ts', '!../**/*.test.tsx', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  // わざと捨てるもの（画面設計書 4.8「わざと捨てるもの」の一覧と同じ。ここに足すときは、設計書にも理由を書く）。
  // 送信（sendMessage）・添付・アバター・既読は、上の WRITE_CALLS に入れていない（結果を下書きに書いて戻す・人の操作ではない）。
  const ALLOWED: Record<string, string> = {}
  // 成功の分岐（と、枠に出さないと決めた断り）でだけ、離れたあとに何もせず戻る関数。
  // 成功なら、画面もフォーカスも動かさないのが決まり（U-02）なので、戻ってよい。失敗は、同じ関数の中で useAwayOperation の fail に出す。
  // 免除するのは、戻る形が「成功の分岐の中」にあるときだけ（下の inSuccessBranch）。同じ関数の失敗の分岐に戻る形を足したら拾う。
  // 「ファイル:関数」→ 理由と、成功のほかに抜けてよい分岐の条件（設計書 4.8 の操作の表に書いた例外だけ）。
  const SUCCESS_ONLY: Record<string, { reason: string; also?: RegExp }> = {
    'channels/ChannelSettings.tsx:handleDelete': { reason: '削除できた：一覧は直したので、画面を動かさない' },
    'messages/MessagePane.tsx:saveEdit': { reason: '保存できた：列が作り直されたあとは、今の画面を動かさない（知らせで取り直す）' },
    'messages/MessagePane.tsx:handleJoin': {
      reason: '入れた・「見つかりません」「削除されました」：一覧を直すだけ（4.8 操作の表「チャンネルに入る」）',
      also: /'not_found'[^{}]*'channel_deleted'/,
    },
    'pages/MePage.tsx:handleLeave': { reason: 'やめられた：一覧を読み直したので、画面を動かさない' },
    'pages/WorkspaceSettingsPage.tsx:handleCreate': { reason: '招待リンクを作れた：次に開いたときの一覧に出る' },
    'members/MemberSection.tsx:run': { reason: '退出させられた：画面を動かさない（譲れたときは、一覧の印を直す）' },
  }

  // 捨てる形：書く呼び出しを待ったあとに、「部品がない・打ち切った・札が外れた」だけを見て、何もせずに戻る。
  //   if (!aliveRef.current) { return }・if (!aliveRef.current) return・if (gone()) { return }・if (cancelled) return など。
  const DROP = String.raw`if \(\s*(?:!aliveRef\.current|!alive\(\)|!stillHere\(\)|gone\(\)|away\(\)|cancelled|[\w.]*signal\.aborted)\s*\)\s*(?:\{\s*return;?\s*\}|return\b)`
  // 失敗を「まだ部品があれば」だけで出す形：catch の中の if (aliveRef.current) { setX(…) } で、else がない。
  const CATCH_ALIVE_ONLY = String.raw`catch\s*(?:\([^)]*\))?\s*\{\s*if \(\s*aliveRef\.current\s*\)\s*\{[^{}]*\}\s*\}`
  // 返事のあとに、部品があるかだけを見て移る形（札で「まだ同じ場所にいるか」を見る。Q-343）。
  const NAVIGATE_ALIVE_ONLY = String.raw`if \(\s*aliveRef\.current\s*\)\s*\{\s*navigate\(`
  // 失敗を何もせずに飲みこむ形：空の catch（catch {}・catch (e) {}・.catch(() => {})）。コメントだけの catch も空とみなす。
  const EMPTY_CATCH = String.raw`(?:catch\s*(?:\([^)]*\))?\s*\{\s*\}|\.catch\(\s*(?:\([^)]*\)|\w+)?\s*=>\s*(?:\{\s*\}|undefined|void 0)\s*\))`

  // 書く呼び出しのあとの部分（関数ごと）。関数の切れ目は「(async) function 名前(」か「const 名前 = (useCallback()(async) (」。
  // 書く呼び出しは、await で待つ形も、.then で受ける形（招待から参加の joinInvite(token).then(…)）も拾う。
  // 前が「.」や英数字のもの（auth.login( など）は、ほかの関数なので拾わない。
  function writeTails(text: string): { name: string; tail: string }[] {
    const code = codeOnly(text)
    const starts = [...code.matchAll(/(?:(?:async )?function (\w+)\(|const (\w+) = (?:useCallback\((?:async )?\(|async \())/g)]
    const out: { name: string; tail: string }[] = []
    starts.forEach((start, i) => {
      const body = code.slice(start.index, starts[i + 1]?.index ?? code.length)
      const call = new RegExp(String.raw`(?<![\w.])(?:await )?(?:${WRITE_CALLS.join('|')})\(`).exec(body)
      if (call !== null) {
        out.push({ name: start[1] ?? start[2], tail: body.slice(call.index) })
      }
    })
    return out
  }
  // at の位置が、成功の分岐の中か（外側の「{」のどれかが if (result.ok …) / if (res.ok …) で開いている、
  // または、同じ段の前で if (!result.ok) { … return } と失敗を先に返している）。also は、表に書いた例外の分岐の条件。
  function inSuccessBranch(tail: string, at: number, also?: RegExp): boolean {
    let depth = 0
    for (let i = at - 1; i >= 0; i--) {
      const ch = tail[i]
      if (ch === '}') {
        depth++
      } else if (ch === '{') {
        if (depth > 0) {
          depth--
          continue
        }
        // 開いている「{」。その前の条件を見る。
        const head = tail.slice(Math.max(0, i - 160), i)
        const cond = /if \(([^{}]*)\)\s*$/.exec(head)?.[1] ?? null
        if (cond !== null && /(?<!!)\b(?:result|res)\.ok\b/.test(cond)) {
          return true
        }
        if (cond !== null && also !== undefined && also.test(cond)) {
          return true
        }
        // 同じ段の前で、失敗を先に返している。
        const before = tail.slice(i, at)
        if (/if \(!(?:result|res)\.ok\)\s*\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\breturn\b[^{}]*\}/.test(before)) {
          return true
        }
      }
    }
    // 書く呼び出しと同じ段（try の中など、開いた「{」が呼び出しより前にある）：呼び出しから at までに、失敗を先に返しているか。
    return /if \(!(?:result|res)\.ok\)\s*\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\breturn\b[^{}]*\}/.test(tail.slice(0, at))
  }
  // 見つけた形を「関数：種類」で返す。successOnly に入っている関数では、成功の分岐の中の「捨てる」だけを除く。
  function findDrops(text: string, successOnly: (name: string) => { reason: string; also?: RegExp } | undefined = () => undefined): string[] {
    const found: string[] = []
    for (const { name, tail } of writeTails(text)) {
      const kinds: [string, string][] = [
        ['捨てる', DROP],
        ['catch で部品があるときだけ', CATCH_ALIVE_ONLY],
        ['部品があるかだけで移る', NAVIGATE_ALIVE_ONLY],
        ['空の catch', EMPTY_CATCH],
      ]
      for (const [kind, pattern] of kinds) {
        const hits = [...tail.matchAll(new RegExp(pattern, 'g'))]
        const exempt = successOnly(name)
        const left = hits.filter((m) => !(kind === '捨てる' && exempt !== undefined && inSuccessBranch(tail, m.index, exempt.also)))
        if (left.length > 0) {
          found.push(`${name}：${kind}`)
        }
      }
    }
    return found
  }

  it('書く操作の返事のあとに、部品・打ち切り・札だけを見て失敗を捨てていない（わざと捨てるものの一覧の外で）', () => {
    const found: string[] = []
    let scanned = 0
    for (const [path, text] of Object.entries(appSources)) {
      const file = path.replace(/^(\.\.\/)+/, '')
      scanned += writeTails(text).length
      for (const hit of findDrops(text, (name) => SUCCESS_ONLY[`${file}:${name}`])) {
        const key = `${file}:${hit.split('：')[0]}`
        if (ALLOWED[key] === undefined) {
          found.push(`${file}:${hit}`)
        }
      }
    }
    // 拾い方が壊れて 0 個になり、何も確かめずに通ることがないように（書く操作を待つ関数は 15 より多い）。
    expect(scanned).toBeGreaterThan(15)
    expect(found.join('\n'), '離れたあとは useAwayOperation の fail で共通の枠に出す。わざと捨てるなら、設計書 4.8 と ALLOWED に理由を書く').toBe('')
  })

  it('成功の分岐だけの一覧（SUCCESS_ONLY）の関数は、今もある（消した・名前を変えた関数の免除が残らない）', () => {
    const names = new Set(
      Object.entries(appSources).flatMap(([path, text]) => writeTails(text).map((w) => `${path.replace(/^(\.\.\/)+/, '')}:${w.name}`)),
    )
    expect(Object.keys(SUCCESS_ONLY).filter((key) => !names.has(key)).join('\n')).toBe('')
  })

  it('検査の検査：成功の分岐だけの免除は、同じ関数の失敗の分岐の「捨てる」を見逃さない', () => {
    const exempt = () => ({ reason: 'ためし' })
    const success = 'async function f() {\n  const result = await deleteChannel(1, 2)\n  if (result.ok) {\n    if (away()) {\n      return\n    }\n  }\n  awayOp.fail(l, result.error)\n}'
    const afterFailReturn = 'async function f() {\n  const result = await kickMember(1, 2)\n  if (!result.ok) {\n    awayOp.fail(l, result.error)\n    return\n  }\n  if (away()) {\n    return\n  }\n}'
    const failure = 'async function f() {\n  const result = await deleteChannel(1, 2)\n  if (!result.ok) {\n    if (away()) {\n      return\n    }\n  }\n}'
    const caughtFail = 'async function f() {\n  try {\n    const result = await deleteChannel(1, 2)\n  } catch {\n    if (away()) return\n  }\n}'
    expect(findDrops(success, exempt)).toEqual([])
    expect(findDrops(afterFailReturn, exempt)).toEqual([])
    expect(findDrops(failure, exempt)).toEqual(['f：捨てる'])
    expect(findDrops(caughtFail, exempt)).toEqual(['f：捨てる'])
  })

  it('検査の検査：捨てる形・catch の中の「まだあれば」・部品だけを見て移る形を拾い、枠に出す形は拾わない', () => {
    const wrap = (inner: string) => `async function f() {\n  const result = await deleteChannel(1, 2)\n${inner}\n}`
    const caught = [
      wrap('  if (!aliveRef.current) {\n    return\n  }'),
      wrap('  if (!aliveRef.current) return'),
      wrap('  if (controller.signal.aborted) {\n    return\n  }'),
      wrap('  if (gone()) {\n    return\n  }'),
      wrap('  if (!stillHere()) return'),
      wrap("  try {\n  } catch {\n    if (aliveRef.current) {\n      setError('x')\n    }\n  }"),
      wrap('  if (aliveRef.current) {\n    navigate(`/w/1`)\n  }'),
      // 空の catch（失敗を飲みこむ）。
      wrap('  try {\n  } catch {\n  }'),
      wrap('  try {\n  } catch (e) {}'),
      // .then で受ける形も、書く呼び出しとして見る。
      'function j() {\n  joinInvite(t)\n    .then((r) => {\n      if (!stillHere()) return\n    })\n    .catch(() => {})\n}',
    ]
    const passed = [
      wrap('  if (away()) {\n    awayOp.fail(lead, err)\n    return\n  }'),
      wrap("  try {\n  } catch {\n    if (away()) {\n      awayOp.fail(lead, null)\n    } else {\n      setError('x')\n    }\n  }"),
      wrap('  if (!away()) {\n    navigate(`/w/1`)\n  }'),
      // 読むだけの関数は見ない。
      'async function g() {\n  const r = await fetchMessages(1)\n  if (!aliveRef.current) {\n    return\n  }\n}',
    ]
    expect(caught.filter((text) => findDrops(text).length === 0)).toEqual([])
    expect(passed.filter((text) => findDrops(text).length > 0)).toEqual([])
  })
})

describe('離れたあとの知らせの枠の表（画面設計書 4.8）のマスと、枠のテストは 1 対 1', () => {
  // なぜ：表に行を足してもテストを足し忘れる、を防ぐ（D の決まり：1 マス 1 本）。2026-12-17 に「表に足りない行」を 7 つ足したときに作った。
  // 見る表：「共通の枠の表」「列だけ作り直されたときの表」「S-03 の外側の表」。テストの名前は「<表の名前>：<行> × <列>…」。
  // 行・列の名前の後ろの（…）は、名前では省いてよい。「（起きない…）」のマスは、テストを作らない（理由は表に書いてある）。
  const screenDesign = Object.entries(designDocs).find(([path]) => path.endsWith('screen-design.md'))?.[1] ?? ''
  const frameTest =
    Object.entries(
      import.meta.glob<string>(['../awayNotice.matrix.test.tsx'], { query: '?raw', import: 'default', eager: true }),
    )[0]?.[1] ?? ''
  const TABLES = ['共通の枠の表', '列だけ作り直されたときの表', 'S-03 の外側の表']
  const strip = (name: string) => name.replace(/（[^）]*）$/, '')

  // 表の名前の行（「<表の名前>（…）：」）のすぐ後ろの表を読み、マスごとに「表：行 × 列」の候補（そのまま・（…）を省いた形）を返す。
  function tableCells(table: string, doc: string = screenDesign): { cell: string; needles: string[] }[] {
    const start = doc.indexOf(`\n${table}（`)
    if (start === -1) {
      return []
    }
    const lines = doc.slice(start + 1).split('\n').slice(1)
    const cells: { cell: string; needles: string[] }[] = []
    let header: string[] | null = null
    let seenTable = false
    for (const line of lines) {
      if (!line.startsWith('|')) {
        if (seenTable) {
          break
        }
        continue
      }
      seenTable = true
      const parts = line.split('|').slice(1, -1).map((c) => c.trim())
      if (header === null) {
        header = parts
        continue
      }
      if (parts.every((c) => /^-+$/.test(c))) {
        continue
      }
      parts.slice(1).forEach((value, i) => {
        if (value.startsWith('（起きない')) {
          return
        }
        const row = parts[0] as string
        const column = header![i + 1] as string
        const needles: string[] = []
        for (const r of new Set([row, strip(row)])) {
          for (const c of new Set([column, strip(column)])) {
            needles.push(`${table}：${r} × ${c}`)
          }
        }
        cells.push({ cell: `${table}：${row} × ${column}`, needles })
      })
    }
    // （…）を省いた名前が、2 つ以上のマスで同じになる（「失敗が届く（新しい鍵）」「失敗が届く（同じ鍵）」など）ときは、
    // 省いた名前では突き合わせない（1 本のテストで、いくつものマスを満たせないように。1 マス 1 本）。
    const owners = new Map<string, number>()
    for (const c of cells) {
      for (const n of c.needles) {
        owners.set(n, (owners.get(n) ?? 0) + 1)
      }
    }
    // ただし、省かない名前そのもの（行と列を表のとおりに書いた名前）は、そのマスのものとして残す
    // （「「閉じる」を押す」と「「閉じる」を押す（見出しのない状態：…）」のように、省いた名前が別の行と同じになっても、元の行は突き合わせられる）。
    return cells.map((c) => ({ ...c, needles: c.needles.filter((n) => n === c.cell || owners.get(n) === 1) }))
  }

  // it・it.each(…)・test の名前を、' でも ` でも " でも拾う（コメントの中の字では通さない）。
  const testNames = [
    ...codeOnly(frameTest).matchAll(/\b(?:it|test)(?:\.each\([^)]*\))?\(\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g),
  ].map((m) => m[2] as string)

  it('表とテストを読めている（表が見つからない・読み方が壊れた、を見逃さない）', () => {
    for (const table of TABLES) {
      expect(tableCells(table).length, `${table} を読めていない`).toBeGreaterThan(5)
    }
    expect(testNames.length).toBeGreaterThan(100)
  })

  it('1 本のテストが、2 つ以上のマスに当たらない（1 マス 1 本）', () => {
    const cells = TABLES.flatMap((table) => tableCells(table))
    const many = testNames.filter((name) => cells.filter(({ needles }) => needles.some((needle) => name.startsWith(needle))).length > 1)
    expect(many).toEqual([])
  })

  it('表のマスごとに、テストがある', () => {
    const missing = TABLES.flatMap((table) => tableCells(table))
      .filter(({ needles }) => !testNames.some((name) => needles.some((needle) => name.startsWith(needle))))
      .map(({ cell }) => cell)
    expect(missing, 'awayNotice.matrix.test.tsx に「<表の名前>：<行> × <列>：…」の it を足す').toEqual([])
  })

  it('「<表の名前>：<行> × <列>」の名前のテストは、表のどこかのマスのもの（表から消した行のテストが残らない）', () => {
    const needles = TABLES.flatMap((table) => tableCells(table)).flatMap((c) => c.needles)
    const stray = testNames.filter(
      (name) => TABLES.some((table) => name.startsWith(`${table}：`)) && name.includes(' × ') && !needles.some((needle) => name.startsWith(needle)),
    )
    expect(stray, '表にマスを足すか、テストの名前を直す').toEqual([])
  })

  it('検査の検査：表に行を足してテストがないと、拾える。起きないマスは数えない', () => {
    const fake = '\n共通の枠の表（いまの枠 × 起きたこと）：\n\n| 起きたこと | 空 | 1 件（説明） |\n| --- | --- | --- |\n| ためしの行（説明） | 何もしない | （起きない：ためし） |\n| 読み込み直す | 何もしない | 消える |\n\nつぎの文\n'
    const cells = tableCells('共通の枠の表', fake)
    expect(cells.map((c) => c.cell)).toEqual(['共通の枠の表：ためしの行（説明） × 空', '共通の枠の表：読み込み直す × 空', '共通の枠の表：読み込み直す × 1 件（説明）'])
    const missing = cells.filter(({ needles }) => !testNames.some((name) => needles.some((needle) => name.startsWith(needle)))).map((c) => c.cell)
    // ためしの行はテストがないので拾う。「読み込み直す」は（…）を省いた列の名前「1 件」でテストと合う。
    expect(missing).toEqual(['共通の枠の表：ためしの行（説明） × 空'])
  })

  it('検査の検査：（…）を省くと別の行と同じ名前になっても、元の行は表のとおりの名前で突き合わせられ、（…）のある行は省いた名前では合わない', () => {
    const fake = '\n共通の枠の表（いまの枠 × 起きたこと）：\n\n| 起きたこと | 空 |\n| --- | --- |\n| 閉じる | 何もしない |\n| 閉じる（見出しなし） | 何もしない |\n\nつぎの文\n'
    const cells = tableCells('共通の枠の表', fake)
    expect(cells.map((c) => c.needles)).toEqual([['共通の枠の表：閉じる × 空'], ['共通の枠の表：閉じる（見出しなし） × 空']])
  })
})

// サーバーに何も頼まず、枠に知らせを出すだけのファイル（頼む順・成功・失敗の道・画面の中の場所の決まりは、頼んだことのための物なので、当たらない）。
// 本当に頼んでいないことは、下の「知らせを出すだけのファイルは…」が見る。頼む操作を足したら、ここから外すこと。
const TELL_ONLY: Record<string, string> = {
  'messages/AttachmentTray.tsx': '外されたので添付しなかった、と知らせるだけ（docs/matrix-failure-list.md の T22・J71）',
}

describe('枠へ失敗を出す操作は、頼む前に始め、成功も知らせる（画面設計書 4.8 共通の枠の表。Q-345 の 4・L-181）', () => {
  // なぜ：同じ操作をやり直して成功したのに、枠に「〜できませんでした。」が残ると、まちがった知らせになる。
  // 枠へ出す関数（useAwayOperation）を使うファイルは、成功も知らせる（done）。
  // また、返事が前後しても頼んだ順で決められるように、サーバーに頼む前に始める（beginAway）。
  const appSources = import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../**/*.test.ts', '!../**/*.test.tsx', '!../test/**', '!../awayNotice/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  // 成功で消さなくてよいもの（成功すると、枠の持ち主が替わって、中身ごと捨てられる）。
  const NO_DONE: Record<string, string> = {
    'pages/LoginPage.tsx': 'ログインできた：ログイン前の枠は捨てる（共通の枠の表「ログイン前の画面の枠に知らせがあるまま、ログインできた」）',
    'pages/SignupPage.tsx': '登録できた：同上',
    'components/LogoutButton.tsx': 'ログアウトできた：枠は消える（共通の枠の表「自分でログアウト」）',
    ...TELL_ONLY,
  }

  // 自分の置き場を持ち、枠はその中身を見て描くだけのもの（始める・成功を知らせる、が要らない）。
  const OWN_STORE: Record<string, string> = {
    'lib/profileSave.ts': 'プロフィールの保存：いつも 1 件だけを持ち、新しい保存を始めた時に前の知らせを消す（docs/matrix-late-profile-save.md の G8・G14）',
  }

  it('自分の置き場を持つものだけが、その頼みを送り、枠がその中身を描く', () => {
    const codes = Object.entries(appSources).map(([path, text]) => [path.replace(/^(\.\.\/)+/, ''), codeOnly(text)] as const)
    const senders = codes.filter(([path, code]) => !path.startsWith('api/') && /\b(?:saveProfile|settleProfile)\(/.test(code)).map(([path]) => path)
    expect(senders).toEqual(Object.keys(OWN_STORE))
    const frame = import.meta.glob<string>('../awayNotice/AwayNoticeProvider.tsx', { query: '?raw', import: 'default', eager: true })
    expect(Object.values(frame).join('')).toContain('useSyncExternalStore(profileSave.subscribe, profileSave.notice)')
  })

  it('useAwayOperation を使うファイルは、成功を知らせる done も使う（一覧の外で）', () => {
    const users = Object.entries(appSources)
      .map(([path, text]) => [path.replace(/^(\.\.\/)+/, ''), codeOnly(text)] as const)
      .filter(([, code]) => /\buseAwayOperation\(\)/.test(code))
    expect(users.length).toBeGreaterThan(10)
    const missing = users.filter(([path, code]) => NO_DONE[path] === undefined && !/\b(?:awayOp|op)\.done\(\)/.test(code)).map(([path]) => path)
    expect(missing, '成功の分岐で awayOp.done() を呼ぶ').toEqual([])
  })

  it('成功で消さなくてよいものの一覧は、今も useAwayOperation を使っている', () => {
    const stale = Object.keys(NO_DONE).filter((path) => {
      const entry = Object.entries(appSources).find(([p]) => p.endsWith(path))
      return entry === undefined || !/\buseAwayOperation\(\)/.test(codeOnly(entry[1]))
    })
    expect(stale).toEqual([])
  })

  it('知らせを出すだけのファイルは、サーバーに書かず、失敗も入れず、知らせ（tell）だけを出す', () => {
    const write = new RegExp(String.raw`(?<![\w.])(?:${WRITE_CALLS.join('|')})\(`)
    for (const path of Object.keys(TELL_ONLY)) {
      const code = codeOnly(Object.entries(appSources).find(([p]) => p.endsWith(path))?.[1] ?? '')
      const begins = code.match(/\bbeginAway\(/g)?.length ?? 0
      expect([path, begins > 0, code.match(/\.tell\(/g)?.length, write.test(code), /\.fail\(/.test(code)]).toEqual([path, true, begins, false, false])
    }
  })

  // 書く呼び出し（上の WRITE_CALLS）1 つごとに、「始める → 送る → 成功を知らせる」がそろっているかを、書いてある順に見る：
  //   - beginAway( の次に来るのは、書く呼び出し（間に、ほかの await・.then・catch・finally・関数の終わりをはさまない）
  //   - 書く呼び出しの前に、まだ使っていない beginAway( がある
  //   - 次の beginAway( までに、.done() がある（成功すると枠の持ち主が替わるものを除く）
  //   - その .done() は、成功した時にいつも通る所にある（if (x.ok) { … } の中、または if (!x.ok) { … return } のあとの、同じ段）
  //   - beginAway( と書く呼び出しは、同じ関数の中にある（手伝いの関数の中で始めない）
  //   - 始めたものは、名前を付けて持つ（beginAway(…).fail(…) と続けて書くと、失敗してから番号をもらうことになる）
  function awayProblems(text: string, needsDone = true): { writes: number; problems: string[] } {
    const code = codeOnly(text)
    const token = new RegExp(
      String.raw`(?<begin>(?:= |op: )?\bbeginAway\()|(?<write>(?<![\w.])(?:${WRITE_CALLS.join('|')})\()|(?<done>\.done\(\))|(?<wait>\bawait\b(?!\s+(?:${WRITE_CALLS.join('|')})\()|\.then\(|\bcatch\b|\bfinally\b|\n {0,2}\}\n)`,
      'g',
    )
    const problems: string[] = []
    // その場所を囲む { の位置（いちばん内側）。
    const openerOf = (at: number): number => {
      let depth = 0
      for (let i = at - 1; i >= 0; i--) {
        if (code[i] === '}') depth++
        else if (code[i] === '{' && depth-- === 0) return i
      }
      return -1
    }
    // done が、成功した時にいつも通る所にあるか。
    const alwaysOnSuccess = (at: number): boolean => {
      const line = code.slice(code.lastIndexOf('\n', at) + 1, at)
      // 「if (x) awayOp.done()」のように、同じ行に条件がある形も通さない。
      if (!/^\s*[\w.]+$/.test(line)) return false
      const opener = openerOf(at)
      const before = code.slice(opener + 1, at)
      if (/\bif \(\w+\.ok\) $/.test(code.slice(0, opener))) return !/\breturn\b/.test(before)
      const guard = /\n( *)if \(!\w+\.ok\) \{\n(?:\1 +.*\n|\s*\n)*?\1 +return\n\1\}/.exec(before)
      return guard !== null && !/\breturn\b/.test(before.slice(guard.index + guard[0].length))
    }
    // 始めてから送るまでに、始めた関数の外へ出ていないか（{ op: beginAway(…) } は、その { } の分だけ出てよい）。
    const leavesBlock = (from: number, to: number, allowed: number): boolean => {
      let depth = allowed
      for (const c of code.slice(from, to)) {
        if (c === '{') depth++
        else if (c === '}' && --depth < 0) return true
      }
      return false
    }
    let begun = { at: 0, allowed: 0 }
    let writes = 0
    // 始めたが、まだ送っていない。
    let open = false
    // 送ったが、まだ成功を知らせる所が出てきていない呼び出し。
    let sent: string | null = null
    const finish = () => {
      if (sent !== null && needsDone) problems.push(`${sent}：成功を知らせない（done がない）`)
      sent = null
    }
    let last = ''
    for (const m of code.matchAll(token)) {
      const g = m.groups as Record<string, string | undefined>
      if (g.begin !== undefined) {
        if (g.begin === 'beginAway(') problems.push('beginAway：名前を付けずに続けて書いている')
        if (open) problems.push('beginAway：送る前に、もう一度始めている')
        finish()
        open = true
        begun = { at: m.index, allowed: g.begin.startsWith('op:') ? 1 : 0 }
      } else if (g.write !== undefined) {
        // 関数を作っている所（function login( など）は、呼び出しではない。
        if (/function $/.test(code.slice(Math.max(0, m.index - 9), m.index))) continue
        const name = g.write.slice(0, -1)
        // 条件で 2 つのどちらかを呼ぶ形（a ? await kick(…) : await transfer(…)）は、1 回の操作。
        const either = last === 'write' && /[?:]\s*(?:await )?$/.test(code.slice(Math.max(0, m.index - 12), m.index))
        writes++
        if (!open && !either) problems.push(`${name}：送る前に beginAway を呼んでいない`)
        if (open && leavesBlock(begun.at, m.index, begun.allowed)) problems.push(`${name}：beginAway が、送る関数の外（手伝いの関数の中など）にある`)
        open = false
        sent = name
      } else if (g.done !== undefined) {
        if (!alwaysOnSuccess(m.index)) problems.push(`${sent ?? ''}：done が、成功した時にいつも通る所にない`)
        sent = null
      } else if (open) {
        problems.push('beginAway：送る前に、待つ・受け取る・関数が終わる')
        open = false
      }
      if (g.wait === undefined) last = g.write !== undefined ? 'write' : ''
    }
    if (open) problems.push('beginAway：送る呼び出しがない')
    finish()
    return { writes, problems }
  }

  it('書く操作は、送る前に始め、成功を知らせる（1 つずつ）', () => {
    const results = Object.entries(appSources)
      .map(([path, text]) => [path.replace(/^(\.\.\/)+/, ''), text] as const)
      .filter(([path]) => !path.startsWith('api/') && TELL_ONLY[path] === undefined && OWN_STORE[path] === undefined)
      .map(([path, text]) => ({ path, ...awayProblems(text, NO_DONE[path] === undefined) }))
    // 拾い方が壊れて 0 個になり、何も確かめずに通ることがないように。
    expect(results.reduce((sum, r) => sum + r.writes, 0)).toBeGreaterThanOrEqual(WRITE_CALLS.length - 2) // 2 つは OWN_STORE が送る saveProfile・settleProfile
    expect(results.flatMap((r) => r.problems.map((p) => `${r.path}：${p}`))).toEqual([])
  })

  it('検査の検査：返事のあとで始める形・成功を知らせない形を拾い、正しい形は拾わない', () => {
    const good = "async function f() {\n  const awayOp = beginAway('k')\n  const gone = () => true\n  try {\n    const r = await leaveChannel(1, 2)\n    if (r.ok) {\n      awayOp.done()\n      return\n    }\n    awayOp.fail('x', r.error)\n  } catch {\n    awayOp.fail('x', null)\n  }\n}\n"
    const either = "async function f() {\n  const info = { op: beginAway('k') }\n  const r = a\n    ? await kickMember(1, 2)\n    : await transferOwner(1, 2)\n  if (!r.ok) {\n    show(r.error)\n    return\n  }\n  info.op.done()\n}\n"
    const send = '  const r = await leaveChannel(1, 2)\n'
    const bad = {
      返事のあと: `async function f() {\n${send}  const awayOp = beginAway('k')\n  awayOp.done()\n}\n`,
      続けて書く: `async function f() {\n${send}  beginAway('k').fail('x', r.error)\n}\n`,
      矢印の手伝い: `async function f() {\n  const show = (e) => beginAway('k').fail('x', e)\n${send}  show(r.error)\n}\n`,
      手伝いの関数: `function show(e) {\n  const awayOp = beginAway('k')\n  awayOp.fail('x', e)\n}\nasync function f() {\n${send}  show(r.error)\n}\n`,
      間に矢印: `async function f() {\n${send}  const away = () => true\n  const awayOp = beginAway('k')\n  awayOp.fail('x', null)\n}\n`,
      catchの中: `async function f() {\n  try {\n  ${send}  } catch {\n    const x = (1)\n    const awayOp = beginAway('k')\n    awayOp.fail('x', null)\n  }\n}\n`,
      finallyの中: "function f() {\n  leaveChannel(1, 2).finally(() => {\n    const awayOp = beginAway('k')\n    awayOp.fail('x', null)\n  })\n}\n",
      先に送る: "async function f() {\n  const p = leaveChannel(1, 2)\n  const awayOp = beginAway('k')\n  await p\n  awayOp.done()\n}\n",
      doneがない: good.replace('awayOp.done()', 'void 0'),
      片方だけdone: good + good.replace('awayOp.done()', 'void 0'),
      成功の一部だけ: good.replace('      awayOp.done()\n', "      if (r.data.replayed) {\n        awayOp.tell('x')\n      } else {\n        awayOp.done()\n      }\n"),
      同じ行に条件: good.replace('awayOp.done()', 'if (!r.data.replayed) awayOp.done()'),
      先に戻る: good.replace('awayOp.done()', 'if (away()) return\n      awayOp.done()'),
      失敗の側だけ: good.replace('if (r.ok)', 'if (!r.ok)'),
      戻らずにdone: either.replace('    return\n', ''),
    }
    // 成功すると枠の持ち主が替わるもの（ログインなど）は、done を見ない。始める所が手伝いの関数の中でも拾う。
    const helper = "async function f() {\n  if (a) {\n    const start = () => {\n      const awayOp = beginAway('login')\n      return awayOp\n    }\n    const r = await login(1)\n    start().fail('x', r.error)\n  }\n}\n"
    expect(awayProblems(helper, false).problems).toHaveLength(1)
    expect([good, either, good + good].map((text) => awayProblems(text).problems)).toEqual([[], [], []])
    expect(Object.entries(bad).filter(([, text]) => awayProblems(text).problems.length === 0).map(([name]) => name)).toEqual([])
  })
})

describe('頼みの失敗の赤い文は、1 つの置き場に入れ、FailureList で描く（画面設計書 4.8・L-184・L-191 の T1・T7）', () => {
  // なぜ：赤い文を部品の state に文字で持つと、先に頼んだ同じことがあとで成功しても「〜できませんでした」が残り（L-184）、
  // 部品が消える道（移る・窓を閉じる・列が隠れる・行が消える…）の数だけ、失敗が黙って消える（L-191）。
  // awayOp.fail(頭, 断り) で置き場に入れ、FailureList で描くと、頼んだ順と、いま見えている場所から、出すかどうか・どこに出すかが決まる。
  // L-191 で here・plainFailure はなくなった（作れないので、文字のまま持つ形だけを見張ればよい）。
  const appSources = import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../**/*.test.ts', '!../**/*.test.tsx', '!../test/**', '!../awayNotice/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  const files = Object.entries(appSources).map(([path, text]) => [path.replace(/^(\.\.\/)+/, ''), codeOnly(text)] as const)
  // 画面の中の文を、自分の文で出してよい操作（ファイル:操作）と、その理由（docs/matrix-failure-list.md の決 13）。
  // 頼み直しは、どの操作でも枠の前の文を消す（beginAway の 3 つめの keepOld を渡さない。Q-1082）。
  const OWN_TEXT: Record<string, string> = {
    'messages/MessagePane.tsx:editMessage': '理由は、下書きと一緒に覚える（読み込み直しても、欄と一緒に出る）',
  }
  // 失敗を置き場に入れるファイルの中で、直に描いてよい赤い文（role="alert"）の数。
  // どこに文を持っても、描く時はここを通るので、1 つの道だけ書き忘れた形も拾える。
  // 数を変える時は、足した文が「頼みの失敗」でないこと（読み込めない・入力の断り・上の OWN_TEXT）を確かめる。
  const DIRECT_ALERTS: Record<string, number> = {
    'channels/MembersDialog.tsx': 1,
    'dms/StartDmDialog.tsx': 1,
    'members/MemberSection.tsx': 1,
    'messages/AttachmentTray.tsx': 1, // 添付の断り（見本の中。K24 の対象外）
    'messages/MessagePane.tsx': 13, // 送信の理由（薄いメッセージの下・戻せない・届いたあとに削除されました）は、送信の結果ごとに 1 つで、薄いメッセージと一緒に消える。編集の保存の理由は、下書きに覚える文字のまま（上の OWN_TEXT）。編集の欄・知らせの枠・読めない列の 2 か所に出す
    'pages/InvitePage.tsx': 2,
    'pages/MePage.tsx': 1,
    'pages/ProfileSection.tsx': 5, // 読み込めない・欄の断り 3 つ・保存の失敗（相手が 1 つ。結果は lib/profileSave.ts が持つ）。画像の失敗は FailureList（awayNotice/useAvatarFailures.ts）
    'pages/WorkspacePage.tsx': 5, // 読み込めなかった画面・一覧の理由と、退出の画面
    'pages/WorkspaceSettingsPage.tsx': 1,
  }

  // beginAway( ごとに、次の beginAway( までを 1 つの操作として見る。
  const WRITE = new RegExp(String.raw`(?<![\w.])(${WRITE_CALLS.join('|')})\(`)
  type Operation = { name: string; key: string; keepOld: boolean; fails: number; texts: number }
  const operations = (code: string): Operation[] =>
    code
      .split(/\bbeginAway\(/)
      .slice(1)
      .map((part) => ({
        name: WRITE.exec(part)?.[1] ?? '（書く呼び出しがない）',
        // 鍵の頭（react:… の react）。
        key: /^['"`]([a-z-]+)/.exec(part)?.[1] ?? '',
        keepOld: /^[^\n]*, true\)\n/.test(part),
        fails: part.match(/\bfail\(/g)?.length ?? 0,
        texts: textStates(part).length,
      }))
  // role の値を条件で選ぶ・名前に入れて渡す形も拾うため、'alert' という文字の数で数える。
  const directAlerts = (code: string) => code.match(/['"`]alert['"`]/g)?.length ?? 0
  // 失敗の文を、置き場に入れずに state や確かめの枠に入れている行。
  const textStates = (code: string) =>
    code.split('\n').filter((line) => /\bset[A-Z]\w*\(.*(?:actionErrorMessage|ませんでした|_FAILED\b|\bfallback\b)|\bask\.tell\(.*ませんでした/.test(line))
  // その操作が、決まりに合わないところ。
  const wrong = (path: string, code: string) =>
    operations(code).flatMap((op) => {
      const keeps = op.keepOld ? [`${op.name}：keepOld で前の文を残している`] : []
      if (OWN_TEXT[`${path}:${op.name}`] !== undefined) return keeps
      return [
        ...keeps,
        // サーバーの断りと、思わぬ失敗（catch）の 2 つの道。
        ...(op.fails < 2 ? [`${op.name}：失敗を置き場に入れない道がある`] : []),
        ...(op.texts > 0 ? [`${op.name}：失敗の文を文字のまま state に入れている`] : []),
      ]
    })
  // 画面の中に描く場所を持たず、いつも上の知らせの枠に出す鍵と、その理由。
  const FRAME_ONLY: Record<string, string> = {
    react: '行の中に出すと、下の行がずれて、押そうとしていた物が動く（L-203・Q-938）',
    leave: '見出しに出すと、下の会話が下がって、押そうとしていた物が動く（L-203・Q-1036）',
    // ここから下も同じ理由：画面の中に文を足すと、文より下の行・欄・ボタンが動く（L-203 の K24・Q-1036。docs/matrix-failure-list.md）。
    'delete-channel': '設定の行が動く',
    'create-channel': '作る欄とボタンが動く',
    kick: 'メンバーの行が動く',
    transfer: 'メンバーの行が動く',
    'leave-workspace': '自分の設定の行が動く',
    'invite-revoke': '招待リンクの行が動く',
    'invite-create': '招待リンクの行が動く',
    'create-workspace': '作る欄とボタンが動く',
    logout: 'ボタンが動く',
    join: '招待の画面の「参加する」が動く',
    'join-channel': '「参加する」が動く',
    login: '欄と「ログイン」が動く',
    signup: '欄と「登録する」が動く',
  }
  // FailureList・FailureTray が描く鍵の頭。
  const drawnKeys = (code: string) =>
    [...code.matchAll(/<Failure(?:List|Tray)[^>]*?\bmatch=(\{[^\n]*|"[^"]*")/g)].flatMap((m) => [...(m[1] as string).matchAll(/['"`]([a-z-]+)(?=[:'"`])/g)].map((k) => k[1] as string))
  // 置き場の中身を、awayNotice/ の外でさわる道具。使うと、決め方を通さずに文を作れる・描ける。
  const STORE_TOOLS = /\b(?:AwayNoticeContext|NoticeStore|FailureText|useShownFailures)\b/g

  it('頼みの失敗は、どの道でも置き場に入れ、文字のまま state に入れない', () => {
    expect(files.flatMap(([, code]) => operations(code)).length).toBeGreaterThanOrEqual(20)
    expect(files.filter(([path]) => TELL_ONLY[path] === undefined).flatMap(([path, code]) => wrong(path, code).map((text) => `${path}：${text}`))).toEqual([])
  })

  it('自分の文で出してよい操作の一覧は、今も使われている', () => {
    const used = new Set(files.flatMap(([path, code]) => operations(code).map((op) => `${path}:${op.name}`)))
    expect(Object.keys(OWN_TEXT).filter((name) => !used.has(name))).toEqual([])
  })

  it('置き場に入れる操作には、画面の中に描く場所（FailureList）がある', () => {
    const drawn = new Set(files.flatMap(([, code]) => drawnKeys(code)))
    const keys = files.filter(([path]) => TELL_ONLY[path] === undefined).flatMap(([path, code]) => operations(code).filter((op) => OWN_TEXT[`${path}:${op.name}`] === undefined).map((op) => op.key))
    // メンバーのまとまりだけは、鍵の頭を種類（kick・transfer）から作る。
    expect(keys.filter((key) => key === '')).toHaveLength(1)
    expect([...keys.filter((key) => key !== ''), 'kick', 'transfer'].filter((key) => !drawn.has(key) && FRAME_ONLY[key] === undefined)).toEqual([])
    // 枠だけの鍵は、今も頼まれていて、画面の中には描かない（両方に出す形に戻さない）。
    expect(Object.keys(FRAME_ONLY).filter((key) => ![...keys, 'kick', 'transfer'].includes(key) || drawn.has(key))).toEqual([])
  })

  it('頼みの失敗を置き場に入れるファイルで、直に描く赤い文は、決まった数だけ', () => {
    const found = Object.fromEntries(
      files.filter(([, code]) => /<Failure(?:List|Tray)\b|\bbegin(?:Away|Read)\(/.test(code)).map(([path, code]) => [path, directAlerts(code)] as const).filter(([, n]) => n > 0),
    )
    expect(found, '頼みの失敗なら、awayOp.fail(頭, 断り) で置き場に入れて FailureList で描く').toEqual(DIRECT_ALERTS)
  })

  it('読む操作（beginRead）は、できた時と失敗した時の両方を知らせる', () => {
    const reads = files.filter(([, code]) => /\bbeginRead\(/.test(code)).map(([path, code]) => [path, /\bok\(\)/.test(code), /\bfail\(/.test(code)])
    expect(reads.map(([path]) => path).toSorted()).toEqual(['messages/useMiddleView.ts', 'notify/NotifySettings.tsx', 'pages/WorkspaceSettingsPage.tsx', 'search/SearchPane.tsx'])
    expect(reads.filter(([, ok, fail]) => !ok || !fail)).toEqual([])
  })

  it('置き場の中身をさわる道具は、awayNotice/ の外で使わない', () => {
    expect(files.flatMap(([path, code]) => (code.match(STORE_TOOLS) ?? []).map((m) => `${path}：${m}`))).toEqual([])
  })

  it('検査の検査：置き場に入れない道・文字のまま持つ形・直に描いた赤い文を拾い、正しい形は拾わない', () => {
    const op = (call: string, body: string, more = '') => `const awayOp = beginAway('k:1'${more})\nconst r = await ${call}(1)\n${body}\n`
    const good = op('leaveChannel', "awayOp.fail(lead, r.error)\nawayOp.fail(lead, null)")
    expect(wrong('a.tsx', good)).toEqual([])
    expect(wrong('a.tsx', op('leaveChannel', 'awayOp.fail(lead, r.error)'))).toHaveLength(1)
    expect(wrong('a.tsx', good + op('kickMember', "awayOp.fail(lead, null)\nawayOp.fail(lead, null)\nsetError('退出させられませんでした。')"))).toEqual(['kickMember：失敗の文を文字のまま state に入れている'])
    expect(wrong('a.tsx', good.replace("'k:1'", "'k:1', '', true"))).toHaveLength(1)
    // 自分の文でよいのは、決まったファイルの操作だけ（同じ操作を、ほかの画面から呼んだら拾う）。
    const edit = op('editMessage', "setError('編集できませんでした。')")
    expect([wrong('messages/MessagePane.tsx', edit).length, wrong('a.tsx', edit).length]).toEqual([0, 2])
    // 頼み直しで前の文を残す形（keepOld）は、どこでも拾う（Q-1082）。
    expect(wrong('messages/MessagePane.tsx', edit.replace("'k:1'", "'k:1', '', true"))).toEqual(['editMessage：keepOld で前の文を残している'])
    expect(directAlerts('<p role="alert">{a}</p>\n<p className="x" role={\'alert\'}>{b}</p>\n<FailureList match="k:" focusAfter={f} />')).toBe(2)
    expect(directAlerts("<p role={late ? 'alert' : 'status'}>{a}</p>")).toBe(1)
    expect(textStates("setError(actionErrorMessage(e, X))\nsetError('無効にできませんでした。')\nsetError(null)\nsetNotice('招待しました。')")).toHaveLength(2)
    expect(drawnKeys('<FailureList match={[`kick:${a}:`, `transfer:${a}:`]} />\n<FailureList match="logout" visible />\n<FailureTray match={`delete:${a}:`} />')).toEqual(['kick', 'transfer', 'logout', 'delete'])
  })
})

describe('外を押したら閉じる部品は、共通の部品 useClosesOnOutside（lib/outsidePress.ts）で閉じる（画面設計書 4.10「外を押したら閉じる部品」・Q-418）', () => {
  // なぜ：部品ごとに閉じる合図（mousedown・blur など）がばらばらだと、指で長く押した時（mousedown も click も来ない）に閉じない部品ができた
  // （PR 前の再レビュー）。共通の部品は、開いている間だけ名簿に載る。ここで、ほかの所に「外の押しを聞く処理」を新しく書いていないかを機械で見る。
  const tsSources = import.meta.glob<string>(['../**/*.ts', '!../**/*.test.ts', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  })
  const all = { ...sources, ...tsSources }
  // 押し・離し・フォーカスの出入りの合図。どの受け手（document・window・要素）で聞いても、外を押して閉じる処理を書ける。
  const PRESS_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click', 'focusin', 'focusout', 'blur', 'focus']
  // addEventListener の 1 つめ（合図の名前）。
  // 受け手の名前と、合図の名前。`a?.addEventListener(`・`a .addEventListener (` の書き方も拾う。
  const LISTEN = /([\w$]+)?\s*\??\.\s*addEventListener\s*\(\s*([^,)]+)/g
  // window の focus・blur は、タブ（窓）に戻った・離れたの合図で、ページの中の押しとは関係ない。
  const TAB_EVENTS = ['focus', 'blur']
  // 合図の名前を変数で渡してよいのは、このアプリの自前の合図（大文字の名前で、_EVENT で終わる）だけ。
  const OWN_EVENT = /^[A-Z][A-Z0-9_]*_EVENT$/
  // 理由の書き方：聞く行のすぐ上のコメントに「外を押して閉じる処理ではない：理由」。
  // 続けて並べて聞く所（addEventListener が続く行）は、並びのすぐ上に 1 つ書けばよい。
  const OK_NOTE = /外を押して閉じる処理ではない：\S/
  const HOME = '../lib/outsidePress.ts'

  // 直す必要のある、聞いている場所の一覧（ファイル:行 と書き方）。
  function listeners(): Array<{ where: string; text: string; noted: boolean }> {
    const found: Array<{ where: string; text: string; noted: boolean }> = []
    for (const [path, text] of Object.entries(all)) {
      if (path === HOME) {
        continue
      }
      const code = codeOnly(text)
      const lines = text.split('\n')
      for (const m of code.matchAll(LISTEN)) {
        const receiver = m[1]
        const name = m[2].trim()
        const literal = /^['"`]([^'"`]*)['"`]$/.exec(name)
        const risky =
          literal !== null
            ? PRESS_EVENTS.includes(literal[1]) && !(receiver === 'window' && TAB_EVENTS.includes(literal[1]))
            : !OWN_EVENT.test(name)
        if (!risky) {
          continue
        }
        const line = code.slice(0, m.index).split('\n').length
        // すぐ上から、聞く行（addEventListener）とコメントの行が続く間をさかのぼって、理由を探す。
        let noted = false
        for (let i = line - 2; i >= 0; i--) {
          const above = lines[i].trim()
          if (OK_NOTE.test(above)) {
            noted = true
            break
          }
          if (!above.startsWith('//') && !/\.\s*addEventListener\s*\(/.test(above)) {
            break
          }
        }
        found.push({ where: `${path}:${line}`, text: name, noted })
      }
    }
    return found
  }

  it('押し・フォーカスの出入りを聞く所を拾えている（検査の検査：画面の先頭・ファイルを選ぶ窓・メッセージの欄）', () => {
    const where = listeners().map((l) => l.where.replace(/:\d+$/, ''))
    for (const p of ['../lib/screenTop.ts', '../lib/useFilePicker.ts', '../messages/MessagePane.tsx', '../pages/WorkspacePage.tsx', '../emoji/pickerClose.ts']) {
      expect(where).toContain(p)
    }
  })

  it('共通の部品のほかで押し・フォーカスの出入りを聞くときは、すぐ上の行に「外を押して閉じる処理ではない：理由」を書く', () => {
    const missing = listeners()
      .filter((l) => !l.noted)
      .map((l) => `${l.where} ${l.text}`)
    expect(missing).toEqual([])
  })

  it('addEventListener を使わずに押しを聞く書き方（文字で呼ぶ・bind・on〇〇 への代入）にも、すぐ上の行に理由を書く', () => {
    const OTHER_WAYS = /\[\s*['"`]addEventListener['"`]\s*\]|addEventListener\s*\.\s*(?:bind|call|apply)\b|\.\s*on(?:pointer|mouse|touch|click|blur|focus)\w*\s*=(?!=)/g
    const missing: string[] = []
    for (const [path, text] of Object.entries(all)) {
      if (path === HOME) {
        continue
      }
      const code = codeOnly(text)
      const lines = text.split('\n')
      for (const m of code.matchAll(OTHER_WAYS)) {
        const line = code.slice(0, m.index).split('\n').length
        if (!OK_NOTE.test(lines[line - 2] ?? '')) {
          missing.push(`${path}:${line} ${m[0]}`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('検査の検査：抜け道の書き方を、どれも拾える', () => {
    const samples = [
      "a?.addEventListener('pointerdown', f)",
      "document .addEventListener ( 'mousedown', f)",
      "window.addEventListener(name, f)",
    ]
    for (const sample of samples) {
      const m = [...sample.matchAll(LISTEN)]
      expect(m, sample).toHaveLength(1)
    }
    const OTHER_WAYS = /\[\s*['"`]addEventListener['"`]\s*\]|addEventListener\s*\.\s*(?:bind|call|apply)\b|\.\s*on(?:pointer|mouse|touch|click|blur|focus)\w*\s*=(?!=)/
    for (const sample of ["document['addEventListener']('pointerdown', f)", 'const add = document.addEventListener.bind(document)', 'document.onpointerdown = f', 'el.onmousedown = f']) {
      expect(OTHER_WAYS.test(sample), sample).toBe(true)
    }
    expect(OTHER_WAYS.test('if (a.onclick == null) {}')).toBe(false)
  })

  it('React の書き方で document 全体の押しを聞かない（onPointerDownCapture などを、外の押しのために使わない）', () => {
    // 要素の onPointerDown は、その要素の中の押ししか来ないので、外を押して閉じる処理にはならない。
    // ただ、ページ全体を包む要素に付けると、外の押しを聞けてしまう。その形（App・ページの一番外）を見る。
    const outer = Object.entries(all).filter(([path, text]) => /^\.\.\/(?:App|main)\.tsx$/.test(path) && /\bon(?:Pointer|Mouse|Touch)(?:Down|Up|Start|End)(?:Capture)?=/.test(codeOnly(text)))
    expect(outer.map(([p]) => p)).toEqual([])
  })

  // 浮かぶ部品（一覧・メニュー・窓・説明）の手がかり。窓の形（useInertOutside で後ろを止める）は、外の指が届かないので要らない。
  // 役目（role。文字どおりでも、条件つきの書き方でも）・aria-haspopup・popover・<details>・浮かぶ部品の名前のクラス（〇〇-menu など）。
  const FLOATING_ROLE = /\srole=(?:"(?:listbox|menu|dialog|alertdialog|tooltip)"|\{[^}]*['"`](?:listbox|menu|dialog|alertdialog|tooltip)['"`][^}]*\})|\saria-haspopup=|\spopover\b|<details\b/g
  const FLOATING_CLASS = /className=[^>]*?[\w-]+-(?:menu|card|suggest|picker|popover|dropdown)(?=["'\s`])/g
  const FLOATING = new RegExp(`${FLOATING_ROLE.source}|${FLOATING_CLASS.source}`)
  // ファイルの中の浮かぶ部品の数（同じ要素に役目とクラスの両方があるので、多いほう）と、閉じ方を決めた数。
  const floatingCount = (code: string) => Math.max([...code.matchAll(FLOATING_ROLE)].length, [...code.matchAll(FLOATING_CLASS)].length)
  const closerCount = (code: string) => [...code.matchAll(/\b(?:useClosesOnOutside|useInertOutside)\(/g)].length
  // 浮かぶ部品だが、外を押して閉じる部品ではないもの（理由つき）。
  const NOT_PARTS: Record<string, string> = {
    '../messages/ReactionTip.tsx': 'リアクションの説明（role="tooltip"）は、マウスかキーで出す。閉じるのは札の見張り（lib/tipInput.ts）',
    '../messages/RowMenu.tsx': '行の「…」のメニュー。画面全体をおおう幕（.row-menu-back）が外の押しを受けて閉じるので、下の物には届かない（画面設計書 4.10）',
    '../pages/ChannelMenu.tsx': '会話の見出しの「…」のメニュー。行の「…」と同じ幕（.row-menu-back）と守り（lib/useMenuShield.ts）で閉じる（画面設計書 S-05）',
  }

  it('浮かぶ部品は、共通の部品で閉じる。1 つのファイルに 2 つあれば 2 回呼ぶ（窓の形・理由を書いたものを除く）', () => {
    const missing = Object.entries(all)
      .filter(([path, text]) => {
        const code = codeOnly(text)
        return NOT_PARTS[path] === undefined && floatingCount(code) > closerCount(code)
      })
      .map(([path, text]) => `${path}（部品 ${floatingCount(codeOnly(text))}・閉じ方 ${closerCount(codeOnly(text))}）`)
    expect(missing).toEqual([])
  })

  it('検査の検査：浮かぶ部品の手がかりを拾える（4 つの部品・条件つきの役目・popover）', () => {
    for (const p of ['../emoji/EmojiPicker.tsx', '../dms/MemberCard.tsx', '../workspaces/WorkspaceSwitcher.tsx', '../messages/MentionSuggest.tsx']) {
      expect(floatingCount(codeOnly(all[p] ?? '')), p).toBeGreaterThan(0)
    }
    expect(floatingCount(` role={open ? 'menu' : undefined}`)).toBe(1)
    expect(floatingCount(' <div popover>')).toBe(1)
    expect(floatingCount('<ul className="x-menu"></ul><ul className="y-menu"></ul>')).toBe(2)
  })

  it('いつも開いている（true）と渡すときは、すぐ上の行に「開いている間だけ描かれる：」と描く条件の場所を書く', () => {
    // いつも描かれる部品が true を渡すと、名簿に残り続け、外を押すたびに閉じる処理が動く。
    const missing: string[] = []
    for (const [path, text] of Object.entries(all)) {
      const code = codeOnly(text)
      const lines = text.split('\n')
      for (const m of code.matchAll(/\buseClosesOnOutside\(\s*true\b/g)) {
        const line = code.slice(0, m.index).split('\n').length
        if (!/開いている間だけ描かれる：\S/.test(lines[line - 2] ?? '')) {
          missing.push(`${path}:${line}`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('絵文字を選ぶ部品・名前の札・ワークスペースの一覧・メンションの候補は、共通の部品を使う（前は mousedown・blur でばらばらだった）', () => {
    for (const p of ['../emoji/EmojiPicker.tsx', '../dms/MemberCard.tsx', '../workspaces/WorkspaceSwitcher.tsx', '../messages/MentionSuggest.tsx']) {
      expect(codeOnly(all[p] ?? ''), p).toMatch(/\buseClosesOnOutside\(/)
    }
  })

  it('一覧に書いたものは、まだ浮かぶ部品の手がかりがある（古い例外を残さない）', () => {
    const stale = Object.keys(NOT_PARTS).filter((p) => all[p] === undefined || !FLOATING.test(codeOnly(all[p] ?? '')))
    expect(stale).toEqual([])
  })

  it('DOM の印 data-closes-on-outside は、もう使わない（開いているかは共通の部品の名簿だけが知る）', () => {
    const left = Object.entries(all)
      .filter(([, text]) => /data-closes-on-outside|closesOnOutside\b/.test(codeOnly(text)))
      .map(([p]) => p)
    expect(left).toEqual([])
  })
})

describe('機械の検査：ルーターのつなぎ方（Q-668）', () => {
  it('ルーターを画面につなぐのは AppRouter だけで、場所が変わったらすぐ描き直す設定（useTransitions={false}）がある', () => {
    const users = Object.entries(sources)
      .filter(([, text]) => text.includes('<RouterProvider'))
      .map(([path]) => path)
    expect(users).toEqual(['../AppRouter.tsx'])
    expect(sources['../AppRouter.tsx']).toContain('<RouterProvider router={router} useTransitions={false} />')
  })
})

describe('画像は、共通の部品 WholeImage で出す（直の <img> を書かない。L-179 の K4）', () => {
  // なぜ：Firefox は途中で切れた画像を「読めた」と言う。届いた量を見るのは components/WholeImage.tsx だけなので、
  // 直の <img> を足すと、そこだけ半分の絵が残る。コメントに書いただけの <img> は数えない。
  const IMAGE_PART = '../components/WholeImage.tsx'
  // JSX の <img と、createElement('img')・new Image() の書き方。画像を出すほかの書き方（SVG の <image>・画像の押しボタン・
  // 背景の画像・動画の見本の絵）も、切れたことに気づけないので止める。
  const DIRECT =
    /<img(?![\w-])|<image(?![\w-])|type=(?:\{\s*)?['"`]image['"`]|createElement\(\s*['"`]img['"`]|\bnew\s+Image\s*\(|\bbackground(?:Image)?\s*:\s*['"`]?[^,;\n]*url\(|\bposter=/g
  const directImages = (text: string) => (codeOnly(text).match(DIRECT) ?? []).length

  it('WholeImage.tsx のほかの画面のコードに、直の <img> がない', () => {
    expect(sources[IMAGE_PART], `${IMAGE_PART} がない（名前を変えたら、この検査も直す）`).toBeDefined()
    expect(directImages(sources[IMAGE_PART] ?? ''), '検査の手がかりが、部品の中の <img> を見つけられない').toBeGreaterThan(0)
    const found = Object.entries(sources)
      .filter(([path, text]) => path !== IMAGE_PART && directImages(text) > 0)
      .map(([path]) => path)
    expect(found).toEqual([])
  })

  it('検査の道具：直の <img> を 1 つ書くと見つける（書き方を変えても）', () => {
    expect(directImages('return <img src={url} alt="" />')).toBe(1)
    expect(directImages('return (\n  <img\n    src={url}\n  />\n)')).toBe(1)
    expect(directImages('<input accept="image/*" />\n<img src="a.png" />')).toBe(1)
    expect(directImages("const el = document.createElement('img')")).toBe(1)
    expect(directImages('const el = new Image()')).toBe(1)
    expect(directImages('<svg><image href={url} /></svg>')).toBe(1)
    expect(directImages('<input type="image" src={url} />')).toBe(1)
    expect(directImages('<div style={{ backgroundImage: `url(${url})` }} />')).toBe(1)
    expect(directImages("<div style={{ background: 'url(a.png)' }} />")).toBe(1)
    expect(directImages('<video poster={url} />')).toBe(1)
  })

  it('検査の道具：コメントの中の <img> と、ほかの名前の部品は数えない', () => {
    expect(directImages('// <img src="a.png">\n/* <img> */\n{/* <img /> */}')).toBe(0)
    expect(directImages('<WholeImage src={src} alt="" onBroken={f} />\n<img-like />')).toBe(0)
    expect(directImages('<input type="file" accept="image/png" />\n<div style={{ background: color }} />')).toBe(0)
  })
})
