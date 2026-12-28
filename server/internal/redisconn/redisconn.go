// Package redisconn は、Redis（レディス）へのつなぎを作る。
// 待つ長さなどの設定を 1 か所で決めて、サーバーとテストが同じ設定でつなぐようにする。
package redisconn

import (
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/connurl"
)

// 1 つの命令を待つ長さ。これより返事が遅い Redis は、「届かない」として扱う
// （機能定義書の F-02「Redis に届かないとき」。画面をいつまでも待たせない）。
const commandTimeout = 2 * time.Second

// Open は、つなぎ先（redis://場所:ポート/番号。暗号つきは rediss://）から、Redis へのつなぎを作る。
// ここでは、まだつながない。最初に命令を送ったときにつなぐ。
// なので、Redis が止まっていてもエラーにならず、サーバーは起動できる
// （止まっている間は、ログインだけが「今はログインできません」になる）。
// 切れたつなぎは、次に命令を送ったときに、部品が自分でつなぎ直す。Redis が戻れば、サーバーを立ち上げ直さなくてよい。
func Open(redisURL string) (*redis.Client, error) {
	opts, err := redis.ParseURL(redisURL)
	if err != nil || connurl.Ambiguous(redisURL) {
		return nil, connurl.Unreadable("REDIS_URL", "redis://利用者:パスワード@場所:ポート/番号（暗号つきは rediss://）")
	}
	opts.DialTimeout = commandTimeout
	opts.ReadTimeout = commandTimeout
	opts.WriteTimeout = commandTimeout
	// 呼ぶ側が決めた待ち時間（context）でも、命令を打ち切れるようにする。
	opts.ContextTimeoutEnabled = true
	// やり直しは 1 回だけ（既定は 3 回）。Redis を起動し直したあとの最初の命令は、
	// 古いつなぎに当たって失敗することがあるので、1 回はやり直す。
	// それより多くすると、止まっているときに「できません」と答えるまでが長くなる。
	opts.MaxRetries = 1
	return redis.NewClient(opts), nil
}
