#!/usr/bin/env bash
# サーバーのテスト（go test -race）を組に分けて、1 組だけ動かす（決まりは要件定義書の Q-685）。
#
# 使い方：bash .github/scripts/server-test-group.sh <何番目の組か（0 から）> <組の数>
#   HEAVY に書いたパッケージは、1 つで 1 組。最後の組が「そのほか全部」。
#   新しく足したパッケージは、書き足さなくても「そのほか全部」に入る（どの組にも入らない漏れが起きない）。
#   動かさずに中身だけ見るときは、LIST_ONLY=1 を付ける。
set -euo pipefail

# 時間のかかるパッケージ（server/ からの場所）。増やすときは、ci.yml の server-tests の group の数も増やす
HEAVY=(internal/message internal/httpapi)

index="${1:?何番目の組か（0 から）を渡してください}"
total="${2:?組の数を渡してください}"

# 数字でないと、下の [ ] のくらべ方がエラーになっても止まらず、ちがう組のまま緑になるので、先に止める
if ! [[ "$index" =~ ^(0|[1-9][0-9]*)$ && "$total" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::組の番号と数は、数字で渡してください（今は「$index」「$total」）" >&2
  exit 1
fi

# ci.yml の組の数と、ここの組の数がずれると、動かない組が出る。黙って緑にならないよう、動かす前に止める
if [ "$total" -ne "$((${#HEAVY[@]} + 1))" ]; then
  echo "::error::組の数が合いません（ci.yml は $total、この台本は $((${#HEAVY[@]} + 1))）" >&2
  exit 1
fi
if [ "$index" -ge "$total" ]; then
  echo "::error::組の番号 $index は 0〜$((total - 1)) の外です" >&2
  exit 1
fi

cd "$(dirname "$0")/../../server"
module="$(go list -m)"
packages="$(go list ./...)"

# 名前の書きまちがい・消したパッケージが残っていると、その組が空になるので止める
rest="$packages"
for name in "${HEAVY[@]}"; do
  if ! grep -qxF "$module/$name" <<<"$packages"; then
    echo "::error::HEAVY の $name というパッケージがありません" >&2
    exit 1
  fi
  rest="$(grep -vxF "$module/$name" <<<"$rest")"
done

if [ "$index" -lt "${#HEAVY[@]}" ]; then
  selected=("$module/${HEAVY[$index]}")
else
  mapfile -t selected <<<"$rest"
fi

echo "組 $((index + 1))/$total：${#selected[@]} パッケージ"
printf '  %s\n' "${selected[@]}"
if [ -n "${LIST_ONLY:-}" ]; then
  # CI で付いたままだと、テストを動かさずに緑になるので止める
  if [ -n "${CI:-}" ]; then
    echo "::error::CI では LIST_ONLY を付けません" >&2
    exit 1
  fi
  exit 0
fi

# -race は、同時に動く処理どうしのぶつかりを見つける。
# -timeout 30m：テストの見切り（testwait の 60 秒）がいくつも重なっても、包みごとの上限（既定 10 分）に先に当たって
# 原因の文が消えないようにする（要件定義書の Q-280）
# -count=1：前の回のテストの結果を使い回さず、必ず動かす（server/ の外だけを変えた時に、動かさずに合格になるのを防ぐ）
go test -race -count=1 -timeout 30m "${selected[@]}"
