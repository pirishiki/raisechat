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
