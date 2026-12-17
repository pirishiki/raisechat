import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findReleaseMarkers, parsePolicyDoc } from './policy/policyDoc.ts'

// プライバシーポリシー・利用規約の本文を読み取る部品（policy/policyDoc.ts）のテスト（A-20・Q-289・Q-358）。
// 根拠は設計書だけ：画面設計書の S-09・S-10「読み取るのは…」「リンクの先は…」「ない見出しを指すリンクがあれば…」、
// 機能定義書 A-20「公開のときに書くもの」。作りの中身（PolicyBlock の形）は見ない。
//
// 決まり（設計書）と、このファイルのテストの対応：
//   [P1 読める書き方]  見出し（#・##・###）・段落・箇条書き（- ）・番号つき（1. ）・表・太字（**…**）・コードの名前（`…`）・リンク（[文](先)）
//   [P2 読めない書き方] 上の一覧にない書き方は errors に 1 つずつ理由の文を入れる（投げない）
//   [P3 リンクの先]    #…・/privacy・/terms・/privacy#…・/terms#…・mailto: だけ。外のサイトなどは errors
//   [P4 ない見出し]    ページの中（#…）のリンクが、ない見出しを指していたら errors
//   [P5 本物の本文]    docs/privacy-policy.md・docs/terms.md を読んで errors が空
//   [M  目印]          findReleaseMarkers：【公開のときに書く：…】を出てきた順に全部

const docsDir = `${resolve(process.cwd(), '..', 'docs').replaceAll('\\', '/')}/`
const privacyText = readFileSync(`${docsDir}privacy-policy.md`, 'utf8')
const termsText = readFileSync(`${docsDir}terms.md`, 'utf8')

// 小さい本文を作る（行をつなぐだけ）。
const doc = (...lines: string[]) => lines.join('\n')

describe('[P1] 読める書き方は、errors を出さない（S-09・S-10「読み取るのは…」）', () => {
  it.each([
    ['見出し # ## ###', doc('# 題', '', '## 章', '', '### 小見出し')],
    ['段落', doc('# 題', '', 'ふつうの文です。', '', '次の段落です。')],
    ['箇条書き（- ）', doc('# 題', '', '- いち', '- に', '- さん')],
    ['番号つきの箇条書き（1. ）', doc('# 題', '', '1. いち', '2. に', '3. さん')],
    ['表', doc('# 題', '', '| a | b |', '| --- | --- |', '| 1 | 2 |')],
    ['太字（**…**）', doc('# 題', '', 'ここは**大事**です。')],
    ['コードの名前（`…`）', doc('# 題', '', '- `users`（`id`・`login_id`）：アカウント')],
    ['ページの中のリンク（#…）', doc('# 題', '', '## 窓口', '', '[窓口](#窓口)へ')],
    ['もう片方のページへのリンク（/privacy・/terms）', doc('# 題', '', '[a](/privacy) と [b](/terms)')],
    ['もう片方のページの中へのリンク（/privacy#…・/terms#…）', doc('# 題', '', '[a](/privacy#窓口) と [b](/terms#窓口)')],
    ['メールのリンク（mailto:）', doc('# 題', '', '[連絡](mailto:info@example.com)')],
    ['表の中の太字・コードの名前・リンク', doc('# 題', '', '## 窓口', '', '| 何を | 中身 |', '| --- | --- |', '| **a** | `b` と [c](#窓口) |')],
    ['番号つきの箇条書きの中のリンク', doc('# 題', '', '1. [利用規約](/terms) を読む')],
  ])('%s', (_name, text) => {
    const r = parsePolicyDoc(text)
    expect(r.errors).toEqual([])
  })

  it('空の文でも投げず、headings は空（errors の中身は設計書に書いていないので見ない）', () => {
    const r = parsePolicyDoc('')
    expect(r.headings).toEqual([])
    expect(Array.isArray(r.errors)).toBe(true)
    expect(Array.isArray(r.blocks)).toBe(true)
  })

  it('headings は、見出しの深さと文を、出てきた順に返す（# は 1、## は 2、### は 3）', () => {
    const r = parsePolicyDoc(doc('# ひとつめ', '', '本文', '', '## ふたつめ', '', '### みっつめ', '', '## よっつめ'))
    expect(r.headings).toEqual([
      { level: 1, text: 'ひとつめ' },
      { level: 2, text: 'ふたつめ' },
      { level: 3, text: 'みっつめ' },
      { level: 2, text: 'よっつめ' },
    ])
  })

  it('見出しの文は、# と空白を除いた文そのまま（付録の「：」・「（」「）」もそのまま）', () => {
    const r = parsePolicyDoc(doc('# 題', '', '## 付録：細かい一覧', '', '### 置き場（ファイル）'))
    expect(r.headings.map((h) => h.text)).toEqual(['題', '付録：細かい一覧', '置き場（ファイル）'])
  })

  it('blocks は、中身のある本文では空でない（中身の形は見ない）', () => {
    const r = parsePolicyDoc(doc('# 題', '', '本文'))
    expect(r.blocks.length).toBeGreaterThan(0)
  })

  it('同じ入力には同じ答え（呼ぶたびに前の結果を引きずらない）', () => {
    const text = doc('# 題', '', '## 窓口', '', '[窓口](#窓口)')
    const a = parsePolicyDoc(text)
    parsePolicyDoc(doc('# 別', '', '[x](https://example.com/)'))
    const b = parsePolicyDoc(text)
    expect(b.headings).toEqual(a.headings)
    expect(b.errors).toEqual(a.errors)
  })
})

describe('[P2] 読めない書き方は、投げずに errors へ 1 つずつ理由の文を入れる', () => {
  it.each([
    ['#### 見出し（4 つ以上の #）', doc('# 題', '', '#### 深い見出し')],
    ['引用（> ）', doc('# 題', '', '> 引用の文')],
    ['HTML のタグ', doc('# 題', '', '<div>はこ</div>')],
  ])('%s：理由の文が 1 つ', (_name, text) => {
    let r!: ReturnType<typeof parsePolicyDoc>
    expect(() => {
      r = parsePolicyDoc(text)
    }).not.toThrow()
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]?.length ?? 0).toBeGreaterThan(0)
  })

  it.each([
    ['コードの塊（```）', doc('# 題', '', '```', 'code', '```')],
    ['画像（![…](…)）', doc('# 題', '', '![絵](/a.png)')],
  ])('%s：理由の文が 1 つ以上（どれも空でない）', (_name, text) => {
    const r = parsePolicyDoc(text)
    expect(r.errors.length).toBeGreaterThan(0)
    for (const e of r.errors) {
      expect(e.length).toBeGreaterThan(0)
    }
  })

  it('読めない書き方が 2 か所あれば、errors は 2 つ（1 つずつ）', () => {
    const r = parsePolicyDoc(doc('# 題', '', '> 引用', '', '本文', '', '#### 深い'))
    expect(r.errors).toHaveLength(2)
  })

  it('読めない書き方があっても、読める所の headings は返す', () => {
    const r = parsePolicyDoc(doc('# 題', '', '> 引用', '', '## 章'))
    expect(r.headings).toEqual([
      { level: 1, text: '題' },
      { level: 2, text: '章' },
    ])
  })
})

describe('[P3] リンクの先は、決まったものだけ（外のサイトへのリンクは書かない）', () => {
  it.each([
    ['https://example.com/', 'https の外のサイト'],
    ['http://example.com/', 'http の外のサイト'],
    ['//example.com/', '// で始まる外のサイト'],
    ['/signup', '決まりにない、アプリの中の場所'],
    ['/privacyx', '/privacy に似た別の場所'],
    ['/privacy/x', '/privacy の下の別の場所'],
    ['/terms/x', '/terms の下の別の場所'],
    ['javascript:alert(1)', 'javascript:'],
    ['tel:0312345678', 'mailto: 以外のしくみ'],
    ['', '先が空'],
  ])('「%s」（%s）は errors が 1 つ', (dest) => {
    const r = parsePolicyDoc(doc('# 題', '', `[リンク](${dest})`))
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]?.length ?? 0).toBeGreaterThan(0)
  })

  it('悪いリンクが 2 つあれば errors は 2 つ', () => {
    const r = parsePolicyDoc(doc('# 題', '', '[a](https://a.example/) と [b](/signup)'))
    expect(r.errors).toHaveLength(2)
  })

  it('表の中・箇条書きの中のリンクも見る', () => {
    const r = parsePolicyDoc(doc('# 題', '', '- [a](https://a.example/)', '', '| x |', '| --- |', '| [b](/signup) |'))
    expect(r.errors).toHaveLength(2)
  })
})

describe('[P4] ページの中のリンクが、ない見出しを指していたら errors', () => {
  it('ある見出し（## 窓口）を指す #窓口 は通る', () => {
    const r = parsePolicyDoc(doc('# 題', '', '## 窓口', '', '[窓口](#窓口)'))
    expect(r.errors).toEqual([])
  })

  it('ない見出しを指す #ない は errors が 1 つ', () => {
    const r = parsePolicyDoc(doc('# 題', '', '## 窓口', '', '[どこか](#ない見出し)'))
    expect(r.errors).toHaveLength(1)
  })

  it('# のあとは、見出しの文をそのまま書く（一部だけ・書き換えた形は、ない見出し）', () => {
    const r = parsePolicyDoc(doc('# 題', '', '## 付録：細かい一覧', '', '[a](#付録) [b](#付録:細かい一覧)'))
    expect(r.errors).toHaveLength(2)
  })

  it('見出しの深さによらず指せる（# も ### も）', () => {
    const r = parsePolicyDoc(doc('# 題', '', '### DB', '', '[a](#題) [b](#DB)'))
    expect(r.errors).toEqual([])
  })

  it('見出しがひとつもない本文の #… は、ない見出し', () => {
    const r = parsePolicyDoc(doc('# 題', '', '[a](#どこか)'))
    expect(r.errors).toHaveLength(1)
  })

  it('見出しの文が前後で少し違う（大文字・小文字）のは、ない見出し（そのまま同じ文だけ）', () => {
    const r = parsePolicyDoc(doc('# 題', '', '### DB', '', '[a](#db)'))
    expect(r.errors).toHaveLength(1)
  })
})

describe('[P5] 本物の本文（docs/privacy-policy.md・docs/terms.md）', () => {
  it.each([
    ['プライバシーポリシー', privacyText],
    ['利用規約', termsText],
  ])('%s：読み取れない書き方・決まりにないリンクの先・ない見出しがなく、errors は空', (_name, text) => {
    expect(parsePolicyDoc(text).errors).toEqual([])
  })

  it.each([
    ['プライバシーポリシー', privacyText, 'プライバシーポリシー'],
    ['利用規約', termsText, '利用規約'],
  ])('%s：headings の最初は # の本文の題（ページの名前）で、## の数と文は本文の行と同じ', (_name, text, title) => {
    const r = parsePolicyDoc(text)
    expect(r.headings[0]).toEqual({ level: 1, text: title })
    const expected2 = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1])
    expect(r.headings.filter((h) => h.level === 2).map((h) => h.text)).toEqual(expected2)
    const expected3 = [...text.matchAll(/^### (.+)$/gm)].map((m) => m[1])
    expect(r.headings.filter((h) => h.level === 3).map((h) => h.text)).toEqual(expected3)
  })

  it('本物の本文の、/privacy#…・/terms#… のリンクは、そのページの本文の見出しにある（もう片方の本文もふくめて）', () => {
    const headings = {
      '/privacy': new Set(parsePolicyDoc(privacyText).headings.map((h) => h.text)),
      '/terms': new Set(parsePolicyDoc(termsText).headings.map((h) => h.text)),
    }
    for (const text of [privacyText, termsText]) {
      for (const m of text.matchAll(/\]\((\/privacy|\/terms)#([^)]+)\)/g)) {
        const page = m[1] as '/privacy' | '/terms'
        expect(headings[page].has(m[2] ?? ''), `${page}#${m[2]} という見出しがない`).toBe(true)
      }
    }
  })

  it('本物の本文は、見出しの文が重ならない（# のあとの文で、どの見出しか決まるため）', () => {
    for (const text of [privacyText, termsText]) {
      const texts = parsePolicyDoc(text).headings.map((h) => h.text)
      expect(new Set(texts).size).toBe(texts.length)
    }
  })
})

describe('[M] findReleaseMarkers：【公開のときに書く：…】の目印（A-20「公開のときに書くもの」・Q-358）', () => {
  it('目印がなければ 0 個', () => {
    expect(findReleaseMarkers('ふつうの文です。\n\n## 章\n\n本文')).toEqual([])
    expect(findReleaseMarkers('')).toEqual([])
  })

  it('1 個なら、目印の文全体（【…】まで）を返す', () => {
    expect(findReleaseMarkers('定めた日：【公開のときに書く：公開する日】\n')).toEqual(['【公開のときに書く：公開する日】'])
  })

  it('いくつもあれば、出てきた順に全部（同じ文が 2 回あれば 2 回）', () => {
    const text = doc(
      '【公開のときに書く：窓口のメールアドレス】',
      '本文',
      '| a | 【公開のときに書く：データを置く国】 | 【公開のときに書く：会社のある国】 |',
      '【公開のときに書く：データを置く国】',
    )
    expect(findReleaseMarkers(text)).toEqual([
      '【公開のときに書く：窓口のメールアドレス】',
      '【公開のときに書く：データを置く国】',
      '【公開のときに書く：会社のある国】',
      '【公開のときに書く：データを置く国】',
    ])
  })

  it('目印の中に（ ）や「 」や ： があっても、閉じの 】 まで 1 つの目印', () => {
    const marker = '【公開のときに書く：各社が預けた情報の中身を扱わない約束になっているか（扱う約束なら「委託」として監督すること）と、各社が自動で残す記録】'
    expect(findReleaseMarkers(`前の文 ${marker} 後ろの文`)).toEqual([marker])
  })

  it.each([
    ['書く の後ろに：がない', '【公開のときに書く】'],
    ['半角のコロン', '【公開のときに書く:公開する日】'],
    ['かっこが違う（[ ]）', '[公開のときに書く：公開する日]'],
    ['かっこが違う（「 」）', '「公開のときに書く：公開する日」'],
    ['言葉が違う', '【公開のときに：公開する日】'],
    ['言葉が違う（公開の日に書く）', '【公開の日に書く：公開する日】'],
    ['閉じの 】 がない', '【公開のときに書く：公開する日'],
    ['前の 【 がない', '公開のときに書く：公開する日】'],
  ])('目印に似た文は拾わない：%s', (_name, text) => {
    expect(findReleaseMarkers(text)).toEqual([])
  })

  it('似た文と本物が混ざっていても、本物だけを拾う', () => {
    expect(findReleaseMarkers('【公開のときに書く】と【公開のときに書く：本物】と[公開のときに書く：偽物]')).toEqual(['【公開のときに書く：本物】'])
  })

  it('本物のプライバシーポリシーの目印は、本文の中の 【公開のときに書く：…】 の数と同じで、1 つ以上ある（今は公開前）', () => {
    const expected = [...privacyText.matchAll(/【公開のときに書く：[^】]*】/g)].map((m) => m[0])
    const found = findReleaseMarkers(privacyText)
    expect(found).toEqual(expected)
    expect(found.length).toBeGreaterThanOrEqual(1)
  })

  it('本物の利用規約の目印も、本文の中の数と同じで、1 つ以上ある（今は公開前。公開する日）', () => {
    const expected = [...termsText.matchAll(/【公開のときに書く：[^】]*】/g)].map((m) => m[0])
    const found = findReleaseMarkers(termsText)
    expect(found).toEqual(expected)
    expect(found.length).toBeGreaterThanOrEqual(1)
  })
})

// ---------------------------------------------------------------------
// [P6] 本文の書き方で落とすものの追加（S-09・S-10「本文は…」。GitHub と画面で見え方がちがう書き方・画面で崩れる書き方。Q-358 の続き）
// 決まり（設計書）：ない見出しを指すリンク・同じ文の見出し 2 つ・本文の最初が # の見出し 1 つでない（[P4] と [P5] の中で確かめ済み）に加えて、
//   文のない見出し・見出しの中のリンク・見出しの %・文のないリンク・見出しの終わりの #・下線の見出し（===）・打ち消し（~~）・
//   文字の参照（&lt; など）・行の終わりの空白 2 つ・<!-- --> のどれかがあれば、errors に出る。正しい形は通る。
// どれも、errors の文の中身は設計書にないので見ない（空でない文が 1 つ以上あることだけを見る）。
// ---------------------------------------------------------------------

describe('[P6] 追加の読めない書き方は errors に出る（それぞれ 1 本）', () => {
  const wantError = (text: string) => {
    let r!: ReturnType<typeof parsePolicyDoc>
    expect(() => {
      r = parsePolicyDoc(text)
    }).not.toThrow()
    expect(r.errors.length).toBeGreaterThan(0)
    for (const e of r.errors) {
      expect(e.length).toBeGreaterThan(0)
    }
  }

  it('文のない見出し（## だけ）は errors', () => {
    wantError(doc('# 題', '', '##', '', '本文'))
  })

  it('文のない見出し（## と空白だけ・# だけ・### だけ）も errors', () => {
    wantError(doc('# 題', '', '## ', '', '本文'))
    wantError(doc('# 題', '', '#', '', '本文'))
    wantError(doc('# 題', '', '###', '', '本文'))
  })

  it('見出しの中のリンク（目次のリンクの中にリンクが入る）は errors', () => {
    wantError(doc('# 題', '', '## 窓口', '', '## [窓口](#窓口)を見る'))
  })

  it('見出しの % は errors（URL の印として読めない）', () => {
    wantError(doc('# 題', '', '## 100% 安全'))
    wantError(doc('# 題', '', '### 100%'))
  })

  it('文のないリンク（[](先)）は errors（読み上げの名前がなくなる）', () => {
    wantError(doc('# 題', '', '## 窓口', '', '[](#窓口) です'))
  })

  it('見出しの終わりの # は errors（GitHub では消える）', () => {
    wantError(doc('# 題', '', '## 章 ##'))
    wantError(doc('# 題', '', '## 章 #'))
  })

  it('下線の見出し（=== ・---）は errors', () => {
    wantError(doc('# 題', '', '章', '===', '', '本文'))
    wantError(doc('# 題', '', '章', '---', '', '本文'))
  })

  it('打ち消し（~~）は errors', () => {
    wantError(doc('# 題', '', 'ここは~~消す~~文です。'))
  })

  it('文字の参照（&lt; など）は errors', () => {
    wantError(doc('# 題', '', '1 &lt; 2 です。'))
    wantError(doc('# 題', '', '&amp; です。'))
    wantError(doc('# 題', '', '&#60; です。'))
  })

  it('行の終わりの空白 2 つ（GitHub では改行になる）は errors', () => {
    wantError(doc('# 題', '', '1 行目  ', '2 行目'))
  })

  it('<!-- --> の注記は errors（行の頭にある・文の途中にある）', () => {
    wantError(doc('# 題', '', '<!-- 注記 -->', '', '本文'))
    wantError(doc('# 題', '', '本文 <!-- 注記 --> 本文'))
  })
})

describe('[P6] 追加の書き方の、正しい形は通る（まぎらわしい形をまちがって落とさない）', () => {
  it.each([
    ['% が見出しにない（段落の中の %）', doc('# 題', '', '## 割合', '', '100% 安全です。')],
    ['見出しの文の中ほどの # （C# のように、空白のあとでない）', doc('# 題', '', '## C# の話')],
    ['見出しの文の終わりが # の前に空白がない（C#）', doc('# 題', '', '## C#')],
    ['行の終わりの空白 1 つ', doc('# 題', '', '1 行目 ', '', '2 行目')],
    ['& が単独（文字の参照ではない）', doc('# 題', '', 'A & B です。')],
    ['~ が 1 つ', doc('# 題', '', 'およそ ~3 日です。')],
    ['< が単独（タグではない）', doc('# 題', '', '1 < 2 です。')],
    ['文のあるリンクと、文のある見出し', doc('# 題', '', '## 窓口', '', '[窓口](#窓口)へ')],
    ['見出しの文に -- を含む', doc('# 題', '', '## 注意 -- 大事')],
  ])('%s', (_name, text) => {
    expect(parsePolicyDoc(text).errors).toEqual([])
  })
})
