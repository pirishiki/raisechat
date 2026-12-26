---
name: check
description: RaiseChat の変更を確かめるコマンドの一覧。作業の途中で一部だけ確かめるとき、コミット・push・PR の前に全部確かめるとき、CI が落ちたときに使う。lint・テスト・ビルドを動かす前に読む。
---

# 確かめるとき

`.github/workflows/ci.yml` と同じ中身を、手元で動かす（サーバーのテストの `-race` だけは CI で確かめる）。CI はテストを組に分けて同時に動かすが、動かすテストの中身は同じ。CI か README の「テスト」を変えたら、ここも直す。
下の塊は、どれもリポジトリの一番上から、**1 つの塊を 1 回の呼び出しで**動かす（PowerShell）。

## 作業の途中（変えた所だけ）

画面。`confirmBox` の所は、テストのファイル名の一部（多くは `web/src/` の直下にある）：

```powershell
cd web
npx.cmd vitest run confirmBox
```

サーバーは、下の「サーバー」の塊の最後の行を `go test ./internal/channel/` のように替える。

## push の前（全部）

- 最後にファイルを直した**あと**に動かす。
- 画面・サーバー・設計書のどれを変えても、**画面とサーバーの両方**を動かす。画面のテストは、サーバーの文・DB の変更の SQL・設計書も読むため。
- 画面のテストは 15 分以上かかる。裏で流し、始めて 1 分以内に、本当に進んでいるかを見る。

### 画面

```powershell
cd web
npm.cmd run lint
npm.cmd test
npm.cmd run build
```

### サーバー

先に `docker compose up -d --build --wait db redis storage` で立ち上げておく。値は手元専用で、秘密ではない。

```powershell
cd server
$env:CI = "true"   # つなぎ先を入れ忘れたら、飛ばさずに失敗させる
$env:RAISECHAT_TEST_DATABASE_URL = "postgres://raisechat:raisechat-local@127.0.0.1:5434/raisechat_test"
$env:RAISECHAT_TEST_REDIS_URL = "redis://127.0.0.1:6380/1"
$env:RAISECHAT_TEST_STORAGE_ENDPOINT = "http://127.0.0.1:8334"
$env:RAISECHAT_TEST_STORAGE_ACCESS_KEY = "raisechat-local"
$env:RAISECHAT_TEST_STORAGE_SECRET_KEY = "raisechat-local-secret"
$env:RAISECHAT_TEST_STORAGE_BUCKET = "raisechat-files-test"
gofmt -l .         # 何も出なければよい
go vet ./...
go test -timeout 30m ./...
```

環境変数は、次の呼び出しに残らないことがある。`go test` だけを別に動かさない。

## 2 つ目の作業用フォルダー（README の「git worktree」の節）

テストの DB と Redis の番号を、README のその節に書いてあるものに替える。そのまま動かすと、1 つ目のフォルダーのテストを壊す。

## 間違えやすい所

- 画面のテストは PowerShell から動かす。Git Bash だと、テストが 1 本も動かずに止まることがある（README の「テスト」）。
- 「Denied ID」と出て 0 本で止まったら、README の「テスト」の直し方を見る。
- `-race` は、C のコンパイラーがない Windows では使えない。手元で確かめていないことを、報告に書く。

## コミットの前

- `git status --short` を見て、ファイルの名前で足す。フォルダーごと足さない。
- 動きや決まりを変えたら、設計書と README も同じ PR で直す。
- 後回しにしたものは、`docs/requirements.md` に理由を書く。

## 報告に書くこと

動かしたコマンド、通った数、落ちた数、確かめていないこと。
