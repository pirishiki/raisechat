import { describe, expect, it } from 'vitest'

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
