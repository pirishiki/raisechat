# RaiseChat

Slack（スラック）風のチャットアプリケーション。

## いまの状態

設計書がそろい、土台（かたまり 0）ができた。次は登録・ログイン（かたまり 1）。

| 順番 | やること | 状態 |
| --- | --- | --- |
| 1 | 要件定義書 | 済み |
| 2 | 機能定義書 | 済み |
| 3 | 画面設計書 | 済み |
| 4 | DB 設計書 | 済み |
| 5 | 作る順番の表 | 済み |
| 6 | 実装 | 途中。進み具合は「作る順番の表」の「状態」にある |

## 文書の一覧

| 文書 | 中身 |
| --- | --- |
| [要件定義書](docs/requirements.md) | 何を作るか。講座の要件、使う技術、追加した機能、決めたこと、後回しの記録 |
| [機能定義書](docs/features.md) | 機能ごとに、だれが・何をできて・できないときにどう出るか |
| [画面設計書](docs/screen-design.md) | 画面の一覧と、それぞれの画面に置くもの。絵は下書きのアーティファクトにある |
| [DB 設計書](docs/db-design.md) | データをどの表にどう持つか。同時に起きたときに DB でどう守るか |
| [作る順番の表](docs/build-order.md) | どの機能から作るか、かたまりごとの進め方、進み具合 |

## 使う技術

React（リアクト）+ TypeScript（タイプスクリプト）、Go（ゴー）、PostgreSQL（ポストグレスキューエル）、WebSocket（ウェブソケット）。選んだ理由は要件定義書の「2. 使う技術」にある。

## フォルダー

| フォルダー | 中身 |
| --- | --- |
| `server/` | サーバー（Go） |
| `web/` | 画面（React + TypeScript、Vite：ヴィート） |
| `db/` | 手元の DB の組み立て方（PostgreSQL 17 + pg_bigm） |
| `docs/` | 設計書 |
| `.github/workflows/` | PR ごとに動く自動のチェック |

## 手元で動かす

要るもの：Docker（ドッカー）、Go、Node.js（ノード）。

使うポート（ほかのアプリと同時に動かせるように選んだ。どれもこの PC の中からだけつながる）：

| 部品 | ポート |
| --- | --- |
| DB（PostgreSQL） | 5434 |
| ファイルの置き場（SeaweedFS：シーウィードエフエス） | 8334 |
| サーバー（Go） | 8090 |
| 画面（Vite） | 5177 |

1. DB と置き場を立ち上げる（最初の 1 回は、DB の組み立てに数分かかる）。

   ```
   docker compose up -d --build --wait
   ```

2. サーバーを立ち上げる。`DATABASE_URL` は DB のつなぎ先で、下の値は手元専用（秘密ではない）。

   PowerShell（パワーシェル）：

   ```
   cd server
   $env:DATABASE_URL = "postgres://raisechat:raisechat-local@127.0.0.1:5434/raisechat"
   go run ./cmd/server
   ```

3. 別のターミナルで、画面を立ち上げる。

   ```
   cd web
   npm.cmd install
   npm.cmd run dev
   ```

4. ブラウザで http://localhost:5177 を開く。「サーバーと DB は動いています。」と出れば成功。

止めるとき：サーバーと画面は Ctrl+C。DB と置き場は `docker compose stop`。

DB を作り直すとき：テスト用の DB（`raisechat_test`）を作る SQL（`db/init/`）は、DB の入れ物を最初に作ったときに 1 回だけ動く。`db/init/` を変えたあとや、テストが「データベースがありません」で落ちるときは、`docker compose down -v` のあとに手順 1 をやり直す。**`down -v` は、手元の DB と置き場の中身を全部消す。**

## テスト

| 対象 | コマンド |
| --- | --- |
| サーバー | `cd server` → `go vet ./...` → `go test ./...` |
| サーバー（DB を使うテストも） | 上の前に `$env:RAISECHAT_TEST_DATABASE_URL = "postgres://raisechat:raisechat-local@127.0.0.1:5434/raisechat_test"` |
| 画面 | `cd web` → `npm.cmd run lint` → `npm.cmd test` → `npm.cmd run build` |

DB を使うテストは、ふだんの DB（`raisechat`）ではなく、テスト用の DB（`raisechat_test`）を使う。つなぎ先を入れないと、DB を使うテストは飛ばされる（自動のチェックでは飛ばさず、失敗にする）。
