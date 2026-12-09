# RaiseChat

Slack（スラック）風のチャットアプリケーション。

## 今の状態

登録・ログイン・ログアウト（かたまり 1）、ワークスペースを作る（かたまり 2）、メッセージを送る（かたまり 3）、すぐ届く（かたまり 4）までできた。全員のチャンネル「general」に書き込めて、相手の発言が読み込み直さずに出る。通信が切れたら、帯を出して自動でつなぎ直し、切れていた間の分を取り直す。送った文はすぐ薄く出て、送れなかったときは「もう一度送る」「取り消す」を選べる。古いメッセージは 50 件ずつさかのぼれる。書きかけは、会話ごとに残る。ワークスペースに入れるのは、まだ作った本人だけ（同じ人の 2 つのタブで確かめられる）。次は招待（かたまり 5）。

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
| [機能定義書](docs/features.md) | 機能ごとに、誰が・何をできて・できないときにどう出るか |
| [画面設計書](docs/screen-design.md) | 画面の一覧と、それぞれの画面に置くもの。絵は下書きのアーティファクトにある |
| [DB 設計書](docs/db-design.md) | データをどの表にどう持つか。同時に起きたときに DB でどう守るか |
| [作る順番の表](docs/build-order.md) | どの機能から作るか、かたまりごとの進め方、進み具合 |

## 講座の要件に追加した機能

講座の要件に書いていない機能で、このアプリに足したもの。なぜ足したかと、足した PR は、要件定義書の「5. 追加した機能」にある（機能を足したら、そちらとこの表の両方に行を足す）。

| 番号 | 追加した機能 |
| --- | --- |
| A-01 | オーナーが、ほかの人のメッセージを削除できる |
| A-02 | オーナーをほかのメンバーに譲れる。譲ったあとはやめられる |
| A-03 | メッセージ検索を、チャンネルと発言した人で絞り込める |
| A-04 | チャンネルの全員に知らせるメンション @channel |
| A-05 | メンバーが、ワークスペースを自分でやめられる |
| A-06 | メンバーが、チャンネルから自分で抜けられる |
| A-07 | ワークスペースを作ると、全員が入るチャンネル「general」が自動でできる |
| A-08 | チャンネルに説明の文をつけられる |
| A-09 | 登録・ログインの画面で、入れたパスワードを「表示／隠す」で切り替えて確かめられる |

## 使う技術

React（リアクト）+ TypeScript（タイプスクリプト）、Go（ゴー）、PostgreSQL（ポストグレスキューエル）、WebSocket（ウェブソケット）。選んだ理由は要件定義書の「2. 使う技術」にある。

### 版

今使っている版と、その版の立ち位置（2026-12-09 に、配っている元で確かめた）。版の本体は「決めている場所」のファイルにあり、この表はその写し。版を上げたら、この表も直す。

| 部分 | 技術 | 使っている版 | 立ち位置 | 決めている場所 |
| --- | --- | --- | --- | --- |
| サーバー | Go | 1.27.5 | 最新。一番新しい系列（1.27）。Go に LTS（エルティーエス：長く直しが出る版）という区分はなく、新しい 2 つの系列に直しが出る | `server/go.mod` |
| サーバー | pgx（ピージーエックス：DB につなぐ部品） | 5.13.0 | 最新 | `server/go.mod` |
| サーバー | goose（グース：表を作る・直す部品） | 3.30.2 | 最新 | `server/go.mod` |
| サーバー | coder/websocket（コーダー ウェブソケット：つなぎっぱなしの通信の部品） | 1.8.16 | 最新。Go の標準の部品には、WebSocket が入っていないので足した | `server/go.mod` |
| 画面 | Node.js（ノード） | 26 系（手元 26.13.1） | LTS（2026-10 から。直しは 2029-04 まで）。系列の中の最新は 26.14.0 | `.github/workflows/ci.yml` |
| 画面 | React | 19.3.1 | 最新 | `web/package-lock.json` |
| 画面 | React Router（リアクト ルーター） | 8.5.3 | 最新 | `web/package-lock.json` |
| 画面 | TypeScript | 7.0.2 | 最新 | `web/package-lock.json` |
| 画面 | Vite（ヴィート） | 8.4.2 | 最新 | `web/package-lock.json` |
| 画面 | Vitest（ヴィテスト：テストの道具） | 5.1.2 | 最新 | `web/package-lock.json` |
| 画面 | oxlint（オーエックスリント：書き方の検査） | 1.97.0 | 最新 | `web/package-lock.json` |
| DB | PostgreSQL | 18.7 | 18 系の中では最新。直しは 2030-11 まで出る。一番新しい系列は 19（PostgreSQL に LTS という区分はなく、どの系列も出てから 5 年間直しが出る）。19 にしていないのは、AWS の RDS で 19 がまだお試しの版だけのため。18 は、pg_bigm が RDS で使えることを確かめた（DB 設計書の V-01） | `db/Dockerfile`（系列だけを決めている。小さい直しの版は、組み立てたときの最新になる） |
| DB | pg_bigm（ピージーバイグラム：日本語の検索の拡張） | 1.2-20250903 | AWS の RDS の PostgreSQL 18 に入っている版にそろえている。配っている元には、新しい 1.2-20261118 がある | `db/Dockerfile` |
| 手元の置き場 | SeaweedFS | 4.57 | 最新。手元でだけ使う（本番は S3） | `docker-compose.yml` |
| 自動のチェック | actions/checkout・setup-go・setup-node | v7・v7・v7 | 最新の系列 | `.github/workflows/` |

pg_bigm を「最新」にしていないのは、本番（RDS）に入っている版と手元をそろえるため。RDS の版が上がったら、手元も上げる。

PostgreSQL を 17 から 18 に上げたとき（2026-12-09）、手元の DB のボリューム（データの入れ物）を新しい名前（`db-data-pg18`）にした。17 のころの手元のデータは引きつがない（登録し直す）。古いボリューム `raisechat_db-data` は、要らなければ `docker volume rm raisechat_db-data` で消せる。

## フォルダー

| フォルダー | 中身 |
| --- | --- |
| `server/` | サーバー（Go） |
| `web/` | 画面（React + TypeScript、Vite：ヴィート） |
| `db/` | 手元の DB の組み立て方（PostgreSQL 18 + pg_bigm） |
| `docs/` | 設計書 |
| `.github/workflows/` | PR ごとに動く自動のチェック（`ci.yml`）と、Claude Code（クロード コード）の自動レビュー（`claude-review.yml`） |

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

2. サーバーを立ち上げる。環境変数の意味は、下の「サーバーの設定」にある。

   PowerShell（パワーシェル）：

   ```
   cd server
   $env:DATABASE_URL = "postgres://raisechat:raisechat-local@127.0.0.1:5434/raisechat"
   $env:COOKIE_SECURE = "false"
   go run ./cmd/server
   ```

3. 別のターミナルで、画面を立ち上げる。

   ```
   cd web
   npm.cmd install
   npm.cmd run dev
   ```

4. ブラウザで http://localhost:5177 を開く。ログインの画面が出れば成功。「新規登録」から登録すると、ログインした状態になり、「ワークスペースを作る」画面が出る。名前を入れて「作る」を押すと、メインの画面に移る。下の入力欄に文を入れて Enter（エンター）を押すと、メッセージが出る。

   すぐ届くのを確かめるには、同じブラウザでタブをもう 1 つ開き、同じ会話を出す。片方で送ると、もう片方にも読み込み直さずに出る。サーバーを Ctrl+C で止めると、画面の上に「接続が切れています。つなぎ直しています…」と出て、立ち上げ直すと消える。

   「サーバーに届きません」と出たら、手順 1・2 が動いているかを確かめる。

止めるとき：サーバーと画面は Ctrl+C。DB と置き場は `docker compose stop`。

### サーバーの設定（環境変数）

| 名前 | 中身 | 書かないとき |
| --- | --- | --- |
| `DATABASE_URL` | DB のつなぎ先。上の値は手元専用（秘密ではない） | 起動しない |
| `LISTEN_ADDR` | サーバーが待ち受ける場所 | `127.0.0.1:8090`（この PC の中からだけつながる） |
| `COOKIE_SECURE` | `true` なら、ログインの札（Cookie：クッキー）を HTTPS のときだけ送らせる。`true` のときは、札の名前の頭に `__Host-` も付く（となりのサブドメインから、偽の札を差し込まれないようにする）。手元は HTTP なので `false` にする。**本番では `false` にしない** | `true`（安全なほう）。`true`・`false` のほかの値は、起動しない |

### つなぎっぱなしの通信（WebSocket）の設定

決まりの本体は、機能定義書の「2.1 すぐ届く仕組み」。ここは、どのファイルで決めているかの案内。

| 設定 | 値 | 決めている場所 |
| --- | --- | --- |
| つなぐ場所 | `/ws?user=（人の番号）`。ページが HTTPS なら `wss://`、HTTP なら `ws://` | `web/src/realtime/connection.ts` の `realtimeUrl` |
| 手元での回し方 | 画面（5177）への `/ws` を、サーバー（8090）へ回す。宛先（Host）は書き換えない | `web/vite.config.ts` の `proxy` |
| つなげるサイト | ページと同じ場所からだけ（送り元 Origin と宛先 Host を比べる）。広げる設定は足していない | `server/internal/httpapi/realtime.go` の `websocket.Accept` |
| 「聞こえる？」の間隔 | 25 秒 | `server/internal/httpapi/realtime.go` の `defaultPingInterval` |
| 画面が「切れた」とみなすまで | 何も届かないまま 60 秒。つなぎ始めは 20 秒 | `web/src/realtime/connection.ts` の `SILENCE_TIMEOUT_MS`・`HELLO_TIMEOUT_MS` |
| つなぎ直しの間 | 1・2・4・8・16・30 秒を目安に、毎回 50〜100% でばらつかせる | `web/src/realtime/connection.ts` の `RECONNECT_STEPS_MS` |
| 札の確かめ直し | 1 分ごと | `server/internal/httpapi/realtime.go` の `defaultSessionCheckInterval` |
| 1 本の線にためておける知らせ | 64 | `server/internal/realtime/hub.go` の `BufferSize` |
| 閉じる番号 | 4401（ログインしていない）・4409（人が違う）・1001（サーバーを止める）・1013（受け取りが遅い）・1008（決まりを破った）・1011（サーバーの中の失敗。札を確かめられなかった） | `server/internal/httpapi/realtime.go` |

公開するときは、入り口の仕組み（リバースプロキシ）が、つなぎっぱなしの通信を通す設定になっているかと、宛先（Host）を書き換えずにサーバーへ渡しているかを確かめる（要件定義書の L-03・L-10）。宛先を書き換えると、サーバーは送り元（Origin）と合わないと見て、正しい画面からの線も全部 403 で断る。

DB を作り直すとき：テスト用の DB（`raisechat_test`）を作る SQL（`db/init/`）は、DB の入れ物を最初に作ったときに 1 回だけ動く。`db/init/` を変えたあとや、テストが「データベースがありません」で落ちるときは、`docker compose down -v` のあとに手順 1 をやり直す。**`down -v` は、手元の DB と置き場の中身を全部消す。**

## テスト

| 対象 | コマンド |
| --- | --- |
| サーバー | `cd server` → `go vet ./...` → `go test ./...` |
| サーバー（DB を使うテストも） | 上の前に `$env:RAISECHAT_TEST_DATABASE_URL = "postgres://raisechat:raisechat-local@127.0.0.1:5434/raisechat_test"` |
| 画面 | `cd web` → `npm.cmd run lint` → `npm.cmd test` → `npm.cmd run build` |

DB を使うテストは、ふだんの DB（`raisechat`）ではなく、テスト用の DB（`raisechat_test`）を使う。つなぎ先を入れないと、DB を使うテストは飛ばされる（自動のチェックでは飛ばさず、失敗にする）。

Windows で気をつけること：

- 画面のテストは PowerShell から動かす。Git Bash（ギット バッシュ）から動かすと、ドライブ名の大文字・小文字の違いで、テストの道具（Vitest：ヴィテスト）が「Vitest failed to find the current suite」と出して止まる。
- 自動のチェックでは、サーバーのテストに `-race`（同時に動く処理どうしのぶつかりを見つける）を付けている。手元の Windows では、C のコンパイラーがないと `-race` は使えない。

## 自動レビュー

PR を出すと、Claude Code が差分を読んで、PR にコメントを書く（`.github/workflows/claude-review.yml`）。

- 動くのは、PR を出したときの 1 回だけ。push のたびには動かない。下書き（Draft）の PR と、外の人の枝分かれ（fork）からの PR では動かない。
- `claude-review.yml` そのものを変える PR でも動かない（main にあるものと中身が同じときだけ動く、という部品の守り）。このとき、チェックは緑になるがコメントは付かない。変えた中身は、マージしたあとの次の PR で確かめる。
- 手元のレビューで直したあとの、最後の確かめとして使う。必須のチェックではない（落ちてもマージは止まらない）。
- 要るもの：リポジトリに Claude の GitHub アプリ（https://github.com/apps/claude ）が入っていることと、Secrets の `CLAUDE_CODE_OAUTH_TOKEN`（`claude setup-token` で作る札）。札は、作った人のプランの使用量を使う。
- 止めたいとき：GitHub の Actions → claude-review → 「Disable workflow」。
