import { describe, expect, it } from 'vitest'

// フォーカスの行き先の表（画面設計書「2. 見た目の決まり」の「フォーカスの迷子を、機械で見張る」①・Q-71）。
//
// 押したボタン・フォーカスのあった行が消える（押せなくなる）場面と、フォーカスの行き先を、1 か所に並べる。
// 行き先の決まりそのものは、機能定義書の F-11「押したものが消えるとき」と、画面設計書の各画面に書いてある（ここは一覧）。
// 1 行ごとに、その場面を確かめているテストを名前で指す。このファイルのテストは、
//   ① 指したテストが本当にあり、その中でフォーカスを確かめている（toHaveFocus か activeElement）
//   ② 見張りを外した所（allowFocusLoss）が、全部、下の「見張りの外」に理由つきで載っている
// を、機械で確かめる。新しく「消える」場面を作ったら、テストを書いて、この表に 1 行足す
// （書き忘れても、全部のテストで動いている見張り＝focusWatch.ts が、迷子を見つけて落とす）。

type Scene = {
  // どこで、何が消えるか。
  scene: string
  // フォーカスの行き先。
  to: string
  // 決まりの書いてある場所。
  rule: string
  // 確かめているテスト：ファイル名（src の下）と、it の名前の一部（そのまま含まれる文字）。
  file: string
  test: string
}

export const scenes: Scene[] = [
  // ---- メッセージ（F-11）----
  { scene: '「送信」を押した', to: '入力欄', rule: 'F-11', file: 'messages.review4.test.tsx', test: '「送信」ボタンを押して送ると、フォーカスは入力欄に移る' },
  { scene: '「もう一度送る」を押した（ボタンが消える）', to: '入力欄', rule: 'F-11', file: 'messages.review4.test.tsx', test: '「もう一度送る」を押すと、ボタンは消えて' },
  { scene: '「取り消す」を押した（ボタンが消える）', to: '入力欄', rule: 'F-11', file: 'messages.review4.test.tsx', test: '「取り消す」を押すと、すぐ一覧に出る' },
  { scene: 'メッセージの一覧を読めなかったときの「もう一度試す」', to: '入力欄', rule: 'F-11', file: 'messages.review4.test.tsx', test: '一覧を読めなかったときの「もう一度試す」を押すと' },
  { scene: '古い分を全部読み終えて、読むボタンが消えた', to: 'メッセージの枠', rule: 'F-11', file: 'messages.review4.test.tsx', test: '古い分を全部読み終えてボタンが消えると' },
  { scene: '古い分の読み込みに失敗した（同じボタンが「もう一度試す」に）', to: '同じボタンのまま', rule: 'F-11', file: 'messages.review4.test.tsx', test: '古い分の読み込みに失敗しても' },
  { scene: '読み直したら会話が見つからず、入力欄ごと消えた', to: '「この会話は見つかりません。」の文', rule: 'F-11', file: 'messages.review4.test.tsx', test: '「この会話は見つかりません。」の文へ移る' },

  // ---- チャンネル（画面設計書の S-05・S-07）----
  { scene: 'パブリックから抜けた（「チャンネルから抜ける」が消える）', to: '会話の名前', rule: '画面設計書 S-05', file: 'channels.test.tsx', test: 'パブリックは、確かめなしで leave を呼び' },
  { scene: 'プライベートから抜けて全員のチャンネルへ移った', to: '知らせの文 →「閉じる」のあとは会話の名前', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: 'プライベートから抜けて全員のチャンネルへ移ったら' },
  { scene: '開いていたチャンネルが削除されて全員のチャンネルへ移った', to: '知らせの文', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '開いていたチャンネルが削除されて全員のチャンネルへ移ったら' },
  { scene: '同上で、左の一覧を触っている最中', to: '動かさない', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '左の一覧を触っている最中なら、フォーカスを奪わない' },
  { scene: 'フォーカスのある「チャンネルから抜ける」が、押していないのに消えた', to: '会話の名前', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '押していないのに消えたら（ほかのタブで抜けた）' },
  { scene: '招待の窓で、フォーカスのある行が消えた', to: '窓の中（見出し）', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '招待の窓で、フォーカスのある候補の行が消えても' },
  { scene: '招待の窓を「閉じる」で閉じた', to: '「メンバー 〇 人」', rule: '画面設計書 S-05', file: 'channels.test.tsx', test: '「閉じる」で閉じ、フォーカスは「メンバー 〇 人」へ戻る' },
  { scene: '招待の窓を Esc で閉じた', to: '「メンバー 〇 人」', rule: '画面設計書 S-05', file: 'channels.test.tsx', test: 'Esc で閉じ、フォーカスは「メンバー 〇 人」へ戻る' },
  { scene: 'チャンネルの「削除」で確かめを開いた・「やめる」で閉じた', to: '確かめの文 → その行の「削除」', rule: '画面設計書 S-07', file: 'channels.test.tsx', test: '「削除」で確かめ。「やめる」で閉じ' },
  { scene: 'チャンネルを削除して行が消えた', to: '見出し「チャンネル」', rule: '画面設計書 S-07', file: 'channels.test.tsx', test: '「削除する」で delete が呼ばれ、行が消え' },

  // ---- 招待リンク（画面設計書の S-07）----
  { scene: '「無効にする」で確かめを開いた', to: '確かめの文', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '「無効にする」で確かめを開くと' },
  { scene: '確かめを「やめる」で閉じた', to: 'その行の「無効にする」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '「やめる」で閉じると、フォーカスは、その行の「無効にする」へ戻る' },
  { scene: '無効にして行が消えた', to: '見出し「招待リンク」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '無効にして行が消えたら' },
  { scene: 'フォーカスのある行が、押していないのに消えた', to: '見出し「招待リンク」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: 'フォーカスのある行が、読み直しで一覧から消えたら' },
  { scene: '一覧を読めなかったときの「もう一度試す」', to: '見出し「招待リンク」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '一覧を読めなかったときの「もう一度試す」を押すと、フォーカスは見出しへ移る' },

  // ---- ワークスペース（Q-71 の見張りで見つかった）----
  { scene: 'ワークスペースを読めなかったときの「もう一度試す」（読めたらボタンが消える）', to: 'ワークスペースの名前', rule: '画面設計書 S-05', file: 'workspaces.test.tsx', test: '「サーバーに届きません」と「もう一度試す」を出す。「見つかりません。」は出さない。押すと読み直す' },
  { scene: '左はしの「ワークスペースの一覧を読み込み直す」（読めたらボタンが消える）', to: '開いているワークスペースの印', rule: '画面設計書 S-05', file: 'workspaces.test.tsx', test: '一覧だけ読み込めなかったときは、nav に読み込み直すボタンを出し' },
  { scene: '左はしの印でワークスペースを切り替えた', to: '押した印のまま（列を作り直さない）', rule: '画面設計書 S-05', file: 'workspaces.test.tsx', test: '「+」で 2 つ目を作ると、印が 2 つになり、押して切り替えられる' },

  // ---- ログアウト（F-02・Q-68）----
  { scene: 'ログアウトの確かめを開いた', to: '確かめの文', rule: '画面設計書「ログアウトの確かめ」', file: 'logoutClear.test.tsx', test: '場面 2：確かめが出て、フォーカスが確かめの文にある' },
  { scene: 'ログアウトの確かめを「やめる」で閉じた', to: '「ログアウト」', rule: '画面設計書「ログアウトの確かめ」', file: 'logoutClear.test.tsx', test: '場面 2：「やめる」で枠が消え' },
  { scene: 'ログアウトの確かめを Esc で閉じた', to: '「ログアウト」', rule: '画面設計書「ログアウトの確かめ」', file: 'logoutClear.test.tsx', test: '場面 2：Esc でも' },
]

// 見張りの外（迷子に数えないもの）。focusWatch.ts の決まりと、テストの中で allowFocusLoss を呼んだ所。
type Exception = {
  what: string
  why: string
  // allowFocusLoss を呼んだテストのファイル（見張りの決まりそのものなら null）。
  file: string | null
}

export const exceptions: Exception[] = [
  {
    what: 'ページの種類が変わったとき（「作る」→ 作ったワークスペースの画面、ログイン → メインの画面、「見つかりません」の画面に替わった・そこから出た、など）',
    why: 'ページを開き直したのと同じ扱い。次の Tab で、新しいページの頭から進む（ブラウザのふつうの画面の移り変わりと同じ）。URL の形と、知らせの画面の印（data-page）で見分ける',
    file: null,
  },
  {
    what: 'テストが自分で画面を消したとき（読み込み直しのまね）',
    why: '人の操作ではない',
    file: null,
  },
]

// src の下のテストを、文字のまま全部読む。
const tests = import.meta.glob<string>(['../*.test.tsx'], { query: '?raw', import: 'default', eager: true })

function source(file: string): string | undefined {
  return tests[`../${file}`]
}

// it の名前の一部から、その it の中身（次の it・describe の手前まで）を取り出す。
function testBody(text: string, title: string): string | null {
  const at = text.indexOf(title)
  if (at < 0) {
    return null
  }
  const rest = text.slice(at)
  // 次のテストの始まり（行頭の空白のあとの it( / it.each / describe(）。
  const next = rest.slice(1).search(/\n\s*(it\(|it\.each|describe\()/)
  return next < 0 ? rest : rest.slice(0, next + 1)
}

describe('フォーカスの行き先の表（Q-71）', () => {
  it('テストのファイルを読めている', () => {
    expect(Object.keys(tests).length).toBeGreaterThan(5)
  })

  it.each(scenes.map((s) => [s.scene, s] as const))('%s → 確かめているテストがあり、フォーカスを見ている', (_name, s) => {
    const text = source(s.file)
    expect(text, `${s.file} がない（名前を変えたら、表も直す）`).toBeDefined()
    const body = testBody(text ?? '', s.test)
    expect(body, `${s.file} に「${s.test}」というテストがない（名前を変えたら、表も直す）`).not.toBeNull()
    expect(body ?? '', `「${s.test}」の中で、フォーカスを確かめていない（toHaveFocus か activeElement）`).toMatch(
      /toHaveFocus|activeElement/,
    )
  })

  it('見張りを外した所（allowFocusLoss）は、全部「見張りの外」の表に載っている', () => {
    const calls: Record<string, number> = {}
    for (const [path, text] of Object.entries(tests)) {
      const count = (text.match(/allowFocusLoss\(/g) ?? []).length
      if (count > 0) {
        calls[path.replace('../', '')] = count
      }
    }
    const listed: Record<string, number> = {}
    for (const e of exceptions) {
      if (e.file !== null) {
        listed[e.file] = (listed[e.file] ?? 0) + 1
      }
    }
    expect(calls).toEqual(listed)
  })
})
