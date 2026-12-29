---
name: frontend
description: RaiseChat の画面（web/ の React + TypeScript）を作る・直すときに使う。置き場所、必ず使う共通の部品、禁止事項をまとめた短い手引き。コンポーネント・フック・CSS・画面の文言・画面のテストに触れるときは、書き始める前に読む。
---

# 画面（web/）を書くとき

決まりの本体は設計書にある。ここには、探す場所と、間違えやすい所だけを書く。

## 先に読む所

| 触れるもの | 読む所 |
| --- | --- |
| どの画面でも | `docs/features.md`「2.4 画面の動きの決まり」（U-01〜U-09） |
| その機能 | `docs/features.md` の F-〇〇 と、`docs/screen-design.md` の S-〇〇 |
| スクロール・読んでいる位置 | `docs/map-position.md`（始める前に必ず開く） |

設計書は長いので、全部は読まない。番号か見出しで grep して、その節だけを読む。

## 置き場所（web/src/）

| フォルダー | 中身 |
| --- | --- |
| `api/` | サーバーの呼び出し。ふつうは `client.ts` を通す。アップロードとファイルの取得だけは `attachments.ts`・`profiles.ts` の形にそろえる |
| `components/` | 画面をまたいで使う部品 |
| `lib/` | 共通のフックと、画面を持たない処理 |
| `pages/` | URL ごとの画面 |
| `messages/`・`search/`・`emoji/` など | 機能ごとの部品 |
| `test/` | テストの土台（〇〇World・helpers）と、機械の検査 `rules.test.ts` |

## 自分で書かずに、使う部品

| やりたいこと | 使うもの |
| --- | --- |
| 元に戻せない操作の確かめ | `components/ConfirmBox.tsx` |
| 後ろを暗くした窓 | `components/ModalLayer.tsx` と `lib/useInertOutside.ts` |
| 画面を移ったら閉じる | `lib/useCloseOnMove.ts` |
| 外を押したら閉じる | `lib/outsidePress.ts` の `useClosesOnOutside` |
| 移るボタン・リンクを 2 回押しても、1 回だけ移る | `lib/useOncePerPlace.ts`（送信・保存には使わない。失敗したあと、押しても黙って動かなくなる） |
| 部品がまだ画面にあるか | `lib/useAliveRef.ts` |
| 失敗を画面の文に直す | `lib/actionError.ts` |
| 画面を離れたあとに届いた失敗 | `awayNotice/useAwayFailure.ts` の `useAwayOperation`（**サーバーに頼む前に** `beginAway(鍵)` を呼び、返ってきたものの `done`・`fail` で結果を知らせる） |

## 禁止事項

- 押せない間のボタンに `disabled` を使わない（フォーカスが消えるため）。`aria-disabled` にし、**押したときの処理の入り口でも止める**（`aria-disabled` だけでは押しが止まらず、二重に送る）。例外はメッセージの「送信」だけ（画面設計書の「押せない間のボタン」）。
- 押したボタンが消えるとき、`setTimeout`・`requestAnimationFrame`・`queueMicrotask` で「あとで」`focus()` を呼ばない。
- 失敗を黙って捨てない。捨ててよいのは、画面設計書 4.8 の「わざと捨てるもの」の一覧にあるものだけ。失敗しても、入力した文は残す。
- 入力された文を HTML として動かさない。
- 設計書にない文を画面に出さない。先に設計書に書く。
- ブラウザに覚えるものを、`lib/tabMemory.ts` の一覧に入れずに増やさない（ログアウトで消えなくなる）。
- `any` と、調べるための `console.log` を残さない。
- テストを `skip`・`only` にしない。

多くは `rules.test.ts` が見張る。落ちたら検査をゆるめず、コードを直す。
`any`・`console.log`・HTML として動かすことの 3 つは機械が見ないので、自分で確かめる。

## 終わりに

- 送っている間・失敗・0 件・読み込めないときの表示があるか。
- スマホの幅（768px 未満）と、キーボードだけの操作で使えるか。
- 確かめのコマンドはスキル `check` にある。
