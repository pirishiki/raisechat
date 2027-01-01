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

  // ---- メッセージの編集・削除（F-13）----
  { scene: '編集の「保存」を押して、欄が閉じた', to: 'そのメッセージの「編集」', rule: 'F-13', file: 'messageEdit.test.tsx', test: '保存すると、フォーカスはそのメッセージの「編集」へ移る' },
  { scene: '編集の「キャンセル」を押して、欄が閉じた', to: 'そのメッセージの「編集」', rule: 'F-13', file: 'messageEdit.test.tsx', test: '「キャンセル」を押すと、元のまま。サーバーには送らず' },
  { scene: '編集の欄で Esc を押して、欄が閉じた', to: 'そのメッセージの「編集」', rule: 'F-13', file: 'messageEdit.test.tsx', test: 'Esc は「キャンセル」と同じ。元のままで' },
  { scene: '削除の確かめの窓を「やめる」で閉じた', to: 'そのメッセージの「削除」', rule: 'F-13', file: 'messageEdit.test.tsx', test: '確かめの窓の「やめる」を押すと、閉じて' },
  { scene: '削除の確かめの窓を Esc で閉じた', to: 'そのメッセージの「削除」', rule: 'F-13', file: 'messageEdit.test.tsx', test: '確かめの窓を Esc で閉じると' },
  { scene: '削除して、そのメッセージが消えた', to: '次のメッセージ（一番下なら前のメッセージ）', rule: 'F-13', file: 'messageEdit.test.tsx', test: '削除して消えたら、フォーカスは次のメッセージへ移る' },
  { scene: '編集中にほかで消されて、欄が閉じた（フォーカスが欄の中）', to: '知らせの文', rule: 'F-13・画面設計書 S-05', file: 'messageEdit.sync.test.tsx', test: 'フォーカスが欄の中にあったときは、知らせの文へ移る' },
  { scene: '編集中のメッセージが消された知らせの「閉じる」を押した', to: '会話の名前', rule: 'F-13・画面設計書 S-05', file: 'messageEdit.sync.test.tsx', test: '知らせの「閉じる」を押すと、枠が消えて、フォーカスは会話の名前へ移る' },
  { scene: '「編集中の文がありますが、読み込めませんでした」の「編集をやめる」を押した（枠が消える）', to: '会話の名前', rule: '画面設計書 S-05', file: 'messageEdit.sync.test.tsx', test: '「編集をやめる」を押すと、枠と文が消え、フォーカスは会話の名前へ移る' },
  { scene: '同じ枠の「もう一度試す」を押した（枠が消える）', to: '会話の名前', rule: '画面設計書 S-05', file: 'messageEdit.sync.test.tsx', test: '「もう一度試す」を押すと、枠が消えて、フォーカスは会話の名前へ移る' },
  { scene: '確かめの窓を開いている間に、そのメッセージが消されて 0 件になり、「やめる」を押した（入力欄がある）', to: '入力欄', rule: 'F-13「押したものが消えるとき」', file: 'messageEdit.test.tsx', test: '入力欄がある会話：「やめる」を押すと、フォーカスは入力欄へ移る' },
  { scene: '同上で、入っていないパブリック（入力欄がない）', to: '会話の名前', rule: 'F-13「押したものが消えるとき」', file: 'messageEdit.test.tsx', test: '入っていないパブリックチャンネル（入力欄がない）：「やめる」を押すと' },
  { scene: '同上で、ほかのメッセージが残っている', to: 'メッセージの枠', rule: 'F-13「押したものが消えるとき」', file: 'messageEdit.test.tsx', test: 'ほかにメッセージが残っているとき：行き先の「削除」はないが' },
  { scene: '削除の返事を待つ間に同じ会話のまま移り、あとから届いた「#〇〇 のメッセージを削除できませんでした。…」の知らせの「閉じる」を押した', to: '今出ている画面の見出し', rule: 'F-13・Q-333・画面設計書 4.4', file: 'messageEdit.test.tsx', test: '失敗：窓はもうないので、ワークスペースの画面の知らせの枠に' },
  { scene: '削除の確かめの窓を開いたまま、同じ会話のまま画面ごと移って窓が閉じた（フォーカスは窓の中）', to: 'メッセージの枠（0 件なら入力欄、なければ会話の名前）', rule: 'U-05 ④・Q-335', file: 'messageEdit.test.tsx', test: '移ったとき：窓は閉じ、窓の中にあったフォーカスは、メッセージの枠へ' },
  { scene: 'スマホの幅のワークスペースの一覧を開いたまま、同じ一覧の画面のまま移って一覧が閉じた（フォーカスは一覧の中）', to: 'ワークスペースの名前のボタン', rule: 'U-05 ④・Q-335・画面設計書 4.3', file: 'mobile.rules.test.tsx', test: '開いたまま、同じ一覧の画面のまま移った（通知）ら閉じ' },
  { scene: '画像を大きく見る幕を開いたまま、同じ会話のまま画面ごと移って幕が閉じた（フォーカスは幕の中）', to: '画像のあったメッセージの行（メッセージの枠）', rule: 'U-05 ④・Q-335・画面設計書「画像を大きく見る」', file: 'attachments.view.test.tsx', test: '[V20b] 開いている間に、同じ会話のまま画面ごと移った' },
  { scene: '行の「リアクションを付ける」から開いた絵文字の部品を開いたまま、同じ会話のまま画面ごと移って部品が閉じた（フォーカスは部品の中）', to: 'メッセージの枠', rule: 'U-05 ④・Q-335・F-17', file: 'reactions.test.tsx', test: 'R34-a 行の「リアクションを付ける」から開いた部品' },
  { scene: '入力欄の「絵文字を入れる」から開いた絵文字の部品を開いたまま、同じ会話のまま画面ごと移って部品が閉じた（フォーカスは部品の中）', to: '入力欄', rule: 'U-05 ④・Q-335・画面設計書 S-05', file: 'reactions.test.tsx', test: 'R34-b 入力欄の「絵文字を入れる」から開いた部品' },
  { scene: 'メンバーの窓を開いたまま、同じ会話のまま画面ごと移って窓が閉じた（フォーカスは窓の中）', to: 'メッセージの枠 → 入力欄 → 会話の名前の順（メッセージが 0 件なら入力欄）', rule: 'U-05 ④・Q-335', file: 'mobile.matrix.layers.test.tsx', test: 'メンバーの窓 × 同じ画面のまま移った：中にあったフォーカスは、会話の画面の順で入力欄へ' },
  { scene: 'メンバーの札を開いたまま、同じ会話のまま画面ごと移って札が閉じた（フォーカスは札の中）', to: 'メッセージの枠', rule: 'U-05 ④・Q-335・S-05', file: 'dms.test.tsx', test: 'C6 札を開いたまま、同じ会話のまま画面ごと移った' },
  { scene: '編集の @channel の確かめの「送る」を押した（確かめごと消える）', to: '編集の欄（保存で閉じたら、その行の「編集」）', rule: 'A-10', file: 'mentions.test.tsx', test: 'V6b 場面 68：編集の確かめの「送る」のあと' },
  { scene: '抜けるの返事を待つ間に別の会話へ移り、あとから届いた「#〇〇 から抜けられませんでした。…」の知らせの「閉じる」を押した', to: '今出ている画面の見出し', rule: 'A-06・Q-333・画面設計書 4.4', file: 'channels.test.tsx', test: '抜けられなかったと分かったら、移った先に' },
  { scene: '編集中のメッセージが出ていないときに、別のメッセージの「編集」を押した', to: '知らせの枠の「編集中の文があります。…」', rule: 'F-13「押したものが消えるとき」', file: 'messageEdit.sync.test.tsx', test: '読み込んでいる最中に別のメッセージの「編集」を押すと、知らせの枠に' },
  { scene: '同上の知らせにフォーカスがあるうちに、メッセージが出てきて知らせが消えた', to: '編集の欄', rule: 'F-13「押したものが消えるとき」', file: 'messageEdit.sync.test.tsx', test: '読み込んでいる最中に別のメッセージの「編集」を押すと、知らせの枠に' },
  { scene: '同上の知らせにフォーカスがあるうちに「編集をやめる」を押して、知らせが消えた', to: '会話の名前', rule: 'F-13「押したものが消えるとき」', file: 'messageEdit.sync.test.tsx', test: '知らせにフォーカスがあるうちに「編集をやめる」を押して知らせが消えても' },

  // ---- チャンネル（画面設計書の S-05・S-07）----
  { scene: 'パブリックから抜けた（見出しの「…」が消える）', to: '会話の名前', rule: '画面設計書 S-05', file: 'channels.test.tsx', test: 'パブリックは、確かめなしで leave を呼び' },
  { scene: 'プライベートから抜けて全員のチャンネルへ移った', to: '知らせの文 →「閉じる」のあとは会話の名前', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: 'プライベートから抜けて全員のチャンネルへ移ったら' },
  { scene: '開いていたチャンネルが削除されて全員のチャンネルへ移った', to: '知らせの文', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '開いていたチャンネルが削除されて全員のチャンネルへ移ったら' },
  { scene: '同上で、左の一覧を触っている最中', to: '動かさない', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '左の一覧を触っている最中なら、フォーカスを奪わない' },
  { scene: 'フォーカスのある見出しの「…」が、押していないのに消えた', to: '会話の名前', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '押していないのに消えたら（ほかのタブで抜けた）' },
  { scene: '招待の窓で、フォーカスのある行が消えた', to: '窓の中（見出し）', rule: '画面設計書「知らせの枠と、フォーカス」', file: 'channels.test.tsx', test: '招待の窓で、フォーカスのある候補の行が消えても' },
  { scene: '招待の窓を「閉じる」で閉じた', to: '「メンバー 〇 人」', rule: '画面設計書 S-05', file: 'channels.test.tsx', test: '「閉じる」で閉じ、フォーカスは「メンバー 〇 人」へ戻る' },
  { scene: '招待の窓を Esc で閉じた', to: '「メンバー 〇 人」', rule: '画面設計書 S-05', file: 'channels.test.tsx', test: 'Esc で閉じ、フォーカスは「メンバー 〇 人」へ戻る' },
  { scene: 'チャンネルの「削除」で確かめを開いた・「やめる」で閉じた', to: '確かめの文 → その行の「削除」', rule: '画面設計書 S-07', file: 'channels.test.tsx', test: '「削除」で確かめ。「やめる」で閉じ' },
  { scene: 'チャンネルを削除した（行は押せない形で残る）', to: '同じ行の「削除しました」', rule: '画面設計書 S-07', file: 'channels.test.tsx', test: '「削除する」で delete が呼ばれ、行は「削除しました」で残り' },

  // ---- 招待リンク（画面設計書の S-07）----
  { scene: '「無効にする」で確かめを開いた', to: '確かめの文', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '「無効にする」で確かめを開くと' },
  { scene: '確かめを「やめる」で閉じた', to: 'その行の「無効にする」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '「やめる」で閉じると、フォーカスは、その行の「無効にする」へ戻る' },
  { scene: '無効にした（行は押せない形で残る）', to: '同じ行の「無効にしました」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '無効にしたら、行は「無効にしました」で残り、フォーカスは同じ行のボタン' },
  { scene: 'フォーカスのある行が、押していないのに消えた', to: '見出し「招待リンク」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: 'フォーカスのある行が、読み直しで一覧から消えたら' },
  { scene: '一覧を読めなかったときの「もう一度試す」', to: '見出し「招待リンク」', rule: '画面設計書 S-07', file: 'inviteSettings.review.test.tsx', test: '一覧を読めなかったときの「もう一度試す」を押すと、フォーカスは見出しへ移る' },

  // ---- ワークスペース（Q-71 の見張りで見つかった）----
  { scene: 'ワークスペースを読めなかったときの「もう一度試す」（読めたらボタンが消える）', to: 'ワークスペースの名前', rule: '画面設計書 S-05', file: 'workspaces.test.tsx', test: '「サーバーに届きません」と「もう一度試す」を出す。「見つかりません。」は出さない。押すと読み直す' },
  { scene: '左はしの「ワークスペースの一覧を読み込み直す」（読めたらボタンが消える）', to: '開いているワークスペースの印', rule: '画面設計書 S-05', file: 'workspaces.test.tsx', test: '一覧だけ読み込めなかったときは、nav に読み込み直すボタンを出し' },
  { scene: '左はしの印でワークスペースを切り替えた', to: '押した印のまま（列を作り直さない）', rule: '画面設計書 S-05', file: 'workspaces.test.tsx', test: '「+」で 2 つ目を作ると、印が 2 つになり、押して切り替えられる' },

  // ---- DM（F-12・画面設計書の S-05）----
  { scene: '「DM を始める」の窓を「閉じる」で閉じた', to: '「+」（DM を始める）', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: 'D7 「閉じる」で閉じ、フォーカスは「+」へ戻る' },
  { scene: '「DM を始める」の窓を Esc で閉じた', to: '「+」（DM を始める）', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: 'D7 Esc で閉じ、フォーカスは「+」へ戻る' },
  { scene: '窓で相手を押して DM が開き、窓が消えた', to: '入力欄', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: 'D3 相手を押すと、DM を開き、窓が閉じ' },
  { scene: '窓で押した相手が、もういなかった（行は「DM できません」で残る）', to: '押したボタンのまま', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: 'D5 相手が、もういない（窓を開いている間にやめた）' },
  { scene: '窓の「もう一度試す」を押した（読めたらボタンが消える）', to: '窓の見出し', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: '読めなかったら「サーバーに届きません。…」と「もう一度試す」。押すと読み直し' },
  { scene: '札を Esc で閉じた', to: '表示名のボタン', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: 'C3 Esc で札が閉じ、フォーカスは表示名のボタンへ戻る' },
  { scene: '札の外を押して札が閉じた', to: '表示名のボタン', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: 'C3 札の外を押すと札が閉じ' },
  { scene: '札の「メッセージを送る」で DM が開き、札が消えた', to: '入力欄', rule: '画面設計書 S-05', file: 'dms.test.tsx', test: 'C4 「メッセージを送る」を押すと、返事を待つ間は' },
  { scene: '入力欄にフォーカスがあるとき、相手がいなくなって入力欄が消えた', to: '「この人はワークスペースにいません」の文', rule: '画面設計書 S-05・F-12', file: 'dms.test.tsx', test: 'G3 入力欄にフォーカスがあるとき相手がいなくなったら' },
  { scene: '相手が戻って、「この人はワークスペースにいません」の枠が消えた（フォーカスが枠の中）', to: '入力欄', rule: '画面設計書 S-05・F-12', file: 'dms.test.tsx', test: 'G5 相手が戻ったら（`members` の知らせ → 読み直し）、入力欄に文が戻り' },

  // ---- 検索の結果から移った、途中を出している会話の列（F-19・Q-235）----
  { scene: '読み足して一番新しいところまで届き、「さらに新しい…」「最新のメッセージへ」が消えた', to: 'メッセージの枠', rule: 'F-19「途中を出している会話の列の細かいところ」', file: 'jump.newer.test.tsx', test: 'J23 読み足して最新まで届いた' },
  { scene: '「最新のメッセージへ」を押した（ボタンが消える）', to: 'メッセージの枠', rule: 'F-19「途中を出している会話の列の細かいところ」', file: 'jump.newer.test.tsx', test: 'J30 押す：新しい 50 件' },
  { scene: '「探したメッセージは見つかりません。…」の「閉じる」を押した（文が消える）', to: 'メッセージの枠', rule: 'F-19・Q-241', file: 'jump.open.test.tsx', test: 'J84 見つからないの文' },
  { scene: '移った行にフォーカスがあるまま「戻る」で別の会話へ（行が消える）', to: '会話の名前', rule: 'F-11「押したものが消えるとき」', file: 'jump.open.test.tsx', test: 'J64b 移った行にフォーカスがあるまま' },
  { scene: 'thread_at で開いたのに、親が消され返信もない（移った先を出さない）', to: 'thread_at のないときと同じ（入力欄か、スレッドの見出し）', rule: 'F-19「スレッド」', file: 'jump.thread.test.tsx', test: 'J77 P が消され返信もない' },
  { scene: '移る先の返事を待つ間に、人が入力欄・一覧の列へ移った', to: '動かさない（人が移った所のまま）', rule: 'F-19「返事でフォーカスを移すとき」', file: 'jumpMatrix.test.tsx', test: 'M-B1b L2 移った行を出す：待つ間に入力欄へ移っていたら' },
  { scene: '「最新のメッセージへ」がログイン切れ・見つからないで失敗し、ボタンが消えた（画面が替わる）', to: '入力欄（なければ見つからないの文・見出し）', rule: 'F-19「メッセージの枠へ移す決まりのとき」', file: 'jumpMatrix.test.tsx', test: '画面が替わる：フォーカスは入力欄（なければ見出し）' },
  { scene: '0 件の会話で、見つからないの文の「閉じる」を押した', to: '入力欄（枠が Tab の止まり場所でないため）', rule: 'F-19「メッセージの枠へ移す決まりのとき」', file: 'jumpMatrix.test.tsx', test: 'M-B5 L2 0 件の会話で「閉じる」' },
  { scene: '「最新のメッセージへ」で読み直したら 0 件だった', to: '入力欄（枠が Tab の止まり場所でないため）', rule: 'F-19「メッセージの枠へ移す決まりのとき」', file: 'jumpMatrix.test.tsx', test: 'M-B6 L4 R2 で 0 件だった' },
  { scene: '本流とスレッドを両方 at で開き、本流の行にフォーカスがあるまま、スレッドの返事が来た', to: 'スレッドの移った行', rule: 'F-19「返事でフォーカスを移すとき」', file: 'jumpMatrix.test.tsx', test: 'M-B11 本流とスレッドを両方 at で開き' },
  { scene: '本流とスレッドを両方 at で開き、スレッドの返事が先・本流の返事があとに来た', to: 'スレッドの移った行のまま（本流は取り上げない）', rule: 'F-19「返事でフォーカスを移すとき」', file: 'jump.review2.test.tsx', test: 'RV-C2 両方 at で開き' },
  { scene: 'スレッドの列が開いていて、本流の入力欄で打っている間に、スレッドの返信へ移った', to: '本流の入力欄のまま', rule: 'F-19「返事でフォーカスを移すとき」', file: 'jump.review2.test.tsx', test: 'RV-C3 スレッドの列が開いていて' },
  { scene: '読み込めなかった画面で入力欄に打っている間に、つながり直して読めた', to: '入力欄のまま', rule: 'F-19「返事でフォーカスを移すとき」', file: 'jump.review2.test.tsx', test: 'RV-C 読み込めなかった画面で入力欄に打っている間に' },
  { scene: '「最新のメッセージへ」で枠へ移したあと、人が別の行へ移り、画面が描き直された', to: '人が移った行のまま（1 回の返事で移すのは 1 回だけ）', rule: 'F-19「返事でフォーカスを移すとき」', file: 'jump.review2.test.tsx', test: 'RV-A 「最新のメッセージへ」で枠へ移したあと' },

  // ---- 検索の画面（画面設計書の S-06）----
  { scene: '一覧の列の入力から検索の画面を開いて、結果が出た', to: '結果の見出し', rule: '画面設計書 S-06「フォーカス」', file: 'search.open.test.tsx', test: 'S06-A1 一覧の列の入力に「会議」を入れて Enter' },
  { scene: '一覧の列の入力が空・空白だけで Enter（条件なしの S-06 を開いた）', to: '「探す言葉」の入力', rule: '画面設計書 S-06「フォーカス」', file: 'search.open.test.tsx', test: 'S06-A2 一覧の列の入力が%sで Enter' },
  { scene: '「さらに 20 件を表示」で足した', to: '足した最初の札のリンク', rule: '画面設計書 S-06「続き」', file: 'search.more.test.tsx', test: 'S06-C1 「さらに 20 件を表示」成功' },
  { scene: '「さらに 20 件を表示」で、足すものがなかった（ボタンが消えた）', to: '結果の見出し', rule: '画面設計書 S-06「続き」', file: 'search.more.test.tsx', test: 'S06-C2 足すものがなかった' },
  { scene: '続きを読み込めなかった（同じボタンが「もう一度試す」に）', to: '同じボタンのまま', rule: '画面設計書 S-06「続き」', file: 'search.more.test.tsx', test: 'S06-C3 失敗（%s）' },
  { scene: '続きを読み込み中にもう一度押した（ボタンは「読み込んでいます…」で押せない見た目）', to: '同じボタンのまま', rule: '画面設計書 S-06「続き」・「2. 見た目の決まり」', file: 'search.more.test.tsx', test: 'S06-C4 読み込み中にもう一度押す' },
  { scene: '知らせで、フォーカスのある札が結果から外れた', to: '結果の見出し', rule: '画面設計書 S-06「結果を出したあとの変化」', file: 'search.live.test.tsx', test: 'S06-E6 チャンネルが削除された（channels）' },
  { scene: 'ブラウザの「戻る」で検索の画面へ戻った', to: '押した札のリンク', rule: '画面設計書 S-06「戻ったとき」', file: 'search.back.test.tsx', test: 'S06-D6 読み足した分も戻る' },

  // ---- スレッドの列（F-14。会話を移った・閉じた・中身がなくなった時の全部の組み合わせは docs/matrix-focus-move.md）----
  { scene: 'スレッドの最後の 1 件の返信を消した（親の文は残る）', to: 'スレッドの枠', rule: 'F-14・Q-756', file: 'threads.test.tsx', test: 'RE-5 最後の 1 件の返信を消したら' },

  // ---- ログアウト（F-02・Q-68）----
  { scene: 'ログアウトの確かめを開いた', to: '確かめの文', rule: '画面設計書「ログアウトの確かめ」', file: 'logoutClear.test.tsx', test: '場面 2：確かめが出て、フォーカスが確かめの文にある' },
  { scene: 'ログアウトの確かめを「キャンセル」で閉じた', to: '「ログアウト」', rule: '画面設計書「ログアウトの確かめ」', file: 'logoutClear.test.tsx', test: '場面 2：「キャンセル」で枠が消え' },
  { scene: 'ログアウトの確かめを Esc で閉じた', to: '「ログアウト」', rule: '画面設計書「ログアウトの確かめ」', file: 'logoutClear.test.tsx', test: '場面 2：Esc でも' },

  // ---- スマホの幅（画面設計書「4. スマホの幅」4.2・4.3・4.9）----
  { scene: 'スマホの幅の会話で「←」を押した（「←」ごと会話の画面が消える）', to: '一覧の行（いた会話）', rule: '画面設計書 4.2', file: 'mobile.matrix.test.tsx', test: '会話（一覧から） × 「←」：一覧へ。フォーカスは行' },
  { scene: 'スマホの幅のスレッドで「←」を押した（「←」ごとスレッドの画面が消える）', to: 'F-14 の行き先（押した「返信 〇 件」）', rule: '画面設計書 4.2・F-14', file: 'mobile.matrix.test.tsx', test: 'スレッド（会話から開いた） × 「←」：会話へ' },
  { scene: 'スマホの幅で一覧の行を押した（一覧の画面が消える）', to: '会話の名前', rule: '画面設計書 4.1', file: 'mobile.rules.test.tsx', test: '一覧 → 会話：フォーカスは会話の名前' },
  { scene: 'ワークスペースの一覧の行で、フォーカスのあった行が消えた', to: '名前のボタン', rule: '画面設計書 4.3', file: 'mobile.rules.test.tsx', test: 'フォーカスのあった行が消えたら、フォーカスは名前のボタンへ' },
  { scene: '退出の画面で、ほかのワークスペースの通知を押した（ワークスペースの中身ごと作り直され、見出しが消える）', to: '移った画面の見出し（会話の名前）', rule: '画面設計書 4.3', file: 'mobile.matrix.test.tsx', test: '退出・読み込めない・見つからないワークスペース × 通知を押した：会話（ほかから）' },
  { scene: 'スレッドの画面の知らせにフォーカスがあるまま、全員のチャンネルへ移った（スレッドの画面ごと知らせが消える）', to: '同じ知らせの、会話の画面の上の枠', rule: '画面設計書 4.4', file: 'mobile.rules.test.tsx', test: 'スレッドの画面でも、開いていたチャンネルが消えたら、知らせの文へフォーカスを移す' },

  // ---- スマホの幅：幅を変えた（画面設計書 4.6）----
  { scene: '会話で「←」にフォーカスがあるまま広げた（「←」が消える）', to: '会話の名前', rule: '画面設計書 4.6', file: 'mobile.matrix.test.tsx', test: '会話（一覧から） × 広げる：「←」にフォーカスがあったら、会話の名前へ' },
  { scene: 'スレッドで「←」（会話へ戻る）にフォーカスがあるまま広げた', to: 'スレッドの見出し', rule: '画面設計書 4.6', file: 'mobile.matrix.test.tsx', test: 'スレッド（会話から開いた） × 広げる：「←」（会話へ戻る）にフォーカスがあったら、スレッドの見出しへ' },
  { scene: 'ワークスペースの一覧を開いたまま広げた（一覧と名前のボタンが消える）', to: 'ワークスペースの列の今の印', rule: '画面設計書 4.6・4.3', file: 'mobile.matrix.test.tsx', test: 'ワークスペースの一覧 × 広げる：閉じる。フォーカスはワークスペースの列の今の印' },
  { scene: 'PC の幅の会話から狭めた（会話の画面に着く）', to: '会話の名前', rule: '画面設計書 4.6', file: 'mobile.matrix.test.tsx', test: '会話（ほかから） × 狭める（PC の幅の同じ場所から）：ここに着く。フォーカスは会話の名前' },
  { scene: 'PC の幅のスレッドから狭めた（スレッドの画面に着く）', to: 'スレッドの見出し', rule: '画面設計書 4.6', file: 'mobile.matrix.test.tsx', test: 'スレッド（URL・通知から直接） × 狭める（PC の幅の同じ場所から）：ここに着く。フォーカスはスレッドの見出し' },

  // ---- 場所が同じまま画面の形が変わり、置き場の違う同じ部品が作り直された（Q-296。印 data-twin で同じ部品へ）----
  { scene: '読み込み中の「ワークスペースを選ぶ」にフォーカスがあるまま読めた（一覧の画面）', to: '一覧の列の名前のボタン', rule: 'Q-296・画面設計書 4.3', file: 'mobile.rules.test.tsx', test: '読み込み中に「ワークスペースを選ぶ」にフォーカスがあるまま読めた（一覧の画面）' },
  { scene: '読み込み中の「ワークスペースを選ぶ」で一覧を開いたまま読めた', to: '名前のボタン（一覧は閉じる）', rule: 'Q-296・画面設計書 4.3', file: 'mobile.rules.test.tsx', test: '読み込み中に「ワークスペースを選ぶ」で一覧を開いたまま読めた' },
  { scene: '会話の場所で、読み込み中の「ワークスペースを選ぶ」にフォーカスがあるまま読めた', to: '会話の名前（名前のボタンは隠れている）', rule: 'Q-296・画面設計書 4.3', file: 'mobile.rules.test.tsx', test: '会話の場所で読み込み中に「ワークスペースを選ぶ」にフォーカスがあるまま読めた' },
  { scene: '確かめの途中の「←」にフォーカスがあるまま、読める DM と分かった（「←」の置き場が変わる）', to: 'DM の見出しの「←」', rule: 'Q-296・Q-127', file: 'mobile.rules.test.tsx', test: '確かめの途中の「←」にフォーカスがあるまま、読める DM と分かった' },

  // ---- 一覧の列の行が、ほかの人の操作で消えた（F-11・Q-301。PC・スマホ共通）----
  { scene: '一覧の行（入っているチャンネルの真ん中）が消えた', to: '同じまとまりの次の行', rule: 'F-11・Q-301', file: 'listRowFocus.test.tsx', test: '：入っているチャンネルの真ん中の行 → 次の行' },
  { scene: '一覧の行（入っているチャンネルの最後）が消えた', to: '前の行', rule: 'F-11・Q-301', file: 'listRowFocus.test.tsx', test: '：入っているチャンネルの最後の行 → 前の行' },
  { scene: '「ほかのチャンネル」の行が消えた', to: '同じまとまりの次の行（なければ前の行）', rule: 'F-11・Q-301', file: 'listRowFocus.test.tsx', test: '：真ん中の行 → 次の行' },
  { scene: '入っているチャンネルの行が 1 つもなくなった', to: 'まとまりの見出し「チャンネル」', rule: 'F-11・Q-301', file: 'listRowFocus.test.tsx', test: 'sp：入っているチャンネルの行が 1 つもなくなる' },
  { scene: '開いている会話の行が消された（全員のチャンネルへ移る）', to: '知らせの文', rule: 'F-11・Q-301・S-05', file: 'listRowFocus.test.tsx', test: 'pc：開いている # random の行にフォーカス → random が消される' },
  { scene: '開いている公開チャンネルに、ほかのタブで入った（行が「チャンネル」へ移る）', to: '移った先の同じ行', rule: 'F-11・Q-301', file: 'onceAndFocus.test.tsx', test: '4a. 入っていない公開チャンネル（lounge）を開いて行にフォーカス' },
  { scene: '開いている公開チャンネルから、ほかのタブで抜けた（行が「ほかのチャンネル」へ移る）', to: '移った先の同じ行', rule: 'F-11・Q-301', file: 'onceAndFocus.test.tsx', test: '4b. 入っている公開チャンネル（dev）を開いて行にフォーカス' },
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
  {
    what: '「編集中の文があります」の知らせから、人がフォーカスを外した（何もない所を押して body へ）あとに、知らせが消えた',
    why: 'フォーカスは知らせが消える前から body にあった（人が自分で外した）。消えたことで迷子になったのではないので、編集の欄へ取り上げない（再レビュー D2）',
    file: 'messageEdit.sync.test.tsx',
  },
  {
    what: '本流の一覧の行のボタンから、人がフォーカスを外した（何もない所を押して body へ）あとに、その行がほかの人の操作で消えた',
    why: 'フォーカスは行が消える前から body にあった（人が自分で外した）。消えたことで迷子になったのではないので、一覧へ取り上げない（D2 と同じ形。かたまり 8 の差分の再レビュー N-3）',
    file: 'threads.review.test.tsx',
  },
  // 確かめの共通の部品 ConfirmBox のテスト（部品だけを置いた試しの画面。U-05・Q-331）。
  // 試しの画面には、移った先の画面がない・戻す先を決める使う側がいないので、部品の決まりどおり「動かさない」とページの頭に落ちる。
  // 返事待ちと、開いた時から返事待ちの、返事（成功）の 2 つ。
  // 画面ごと移って閉じたときは、試しの使う側が行き先（「行き先」のボタン）を持つので、例外はない（Q-335）。
  ...Array.from({ length: 2 }, () => ({
    what: 'ConfirmBox の試しで、返事が成功して使う側が確かめを閉じた',
    why: '成功のあとのフォーカスの行き先は使う側が決める（画面ごとに違う）。試しの使う側は決めていない',
    file: 'confirmBox.test.tsx',
  })),
  ...Array.from({ length: 2 }, () => ({
    what: 'ConfirmBox の試しで、「やめる」・Esc で閉じたが、戻す先（開いたボタン）が画面にない',
    why: '戻す先がないときは動かさない決まり（画面設計書 4.8「確かめの部品の表」）。部品だけでは、ほかの行き先を決められない',
    file: 'confirmBox.test.tsx',
  })),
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
    // expectFocusOn… は、そのファイルで書いたフォーカスの確かめの関数（中身は下の it で確かめる）。
    expect(body ?? '', `「${s.test}」の中で、フォーカスを確かめていない（toHaveFocus か activeElement）`).toMatch(
      /toHaveFocus|activeElement|expectFocusOn\w*\(/,
    )
  })

  it('フォーカスの確かめの関数（expectFocusOn…）は、中で本当にフォーカスを見ている', () => {
    const found: string[] = []
    let defined = 0
    for (const [path, text] of Object.entries(tests)) {
      // 定義（const expectFocusOn… = … / function expectFocusOn…）から、次の空行まで。
      for (const m of text.matchAll(/(?:const|function)\s+(expectFocusOn\w*)[\s\S]*?\n\n/g)) {
        defined += 1
        if (!/toHaveFocus|activeElement/.test(m[0])) {
          found.push(`${path} ${m[1]}`)
        }
      }
    }
    expect(defined, '関数を読めている').toBeGreaterThan(0)
    expect(found).toEqual([])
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
