// Package config は、サーバーの設定を環境変数から読む。
package config

import (
	"errors"
	"fmt"
	"os"
)

// Config はサーバーを動かすのに要る設定。
type Config struct {
	// DatabaseURL は DB のつなぎ先（postgres://ユーザー:パスワード@場所:ポート/DB名）。
	DatabaseURL string
	// RedisURL は Redis のつなぎ先（redis://場所:ポート/番号。暗号つきは rediss://）。
	RedisURL string
	// ListenAddr はサーバーが待ち受ける場所。
	ListenAddr string
	// CookieSecure が true なら、ログインの札（Cookie）を HTTPS のときだけ送らせる。
	CookieSecure bool
	// UserLimitsOff が true なら、人ごとの上限（操作の回数・線の本数・同時に進める数）を外す（測る道具だけが使う。機能定義書の 2.6）。
	UserLimitsOff bool
}

// 手元で動かすときの待ち受け先。127.0.0.1 にして、この PC の中からだけつながるようにする。
// 8080 はほかのアプリが使うので 8090 にした。
const defaultListenAddr = "127.0.0.1:8090"

// Load は環境変数から設定を読む。
// DB のつなぎ先がないときは、既定の値でごまかさずにエラーにする
// （間違った DB に黙ってつながるのを防ぐため）。
func Load() (Config, error) {
	cfg := Config{
		DatabaseURL: os.Getenv("DATABASE_URL"),
		RedisURL:    os.Getenv("REDIS_URL"),
		ListenAddr:  os.Getenv("LISTEN_ADDR"),
	}
	if cfg.DatabaseURL == "" {
		return Config{}, errors.New("環境変数 DATABASE_URL がありません（README の「手元で動かす」を見てください）")
	}
	// Redis のつなぎ先も、既定の値でごまかさない（間違った Redis に黙ってつながるのを防ぐため）。
	// 「つなぎ先が書いてあるのに Redis が止まっている」ときは、起動する（ログインだけが止まる）。それとは別の話。
	if cfg.RedisURL == "" {
		return Config{}, errors.New("環境変数 REDIS_URL がありません（README の「手元で動かす」を見てください）")
	}
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = defaultListenAddr
	}

	// 何も書かなければ安全なほう（HTTPS のときだけ送る）にする。
	// 本番で設定を忘れても、札が暗号なしの通信に乗らない。手元（HTTP）で動かすときだけ false と書く。
	switch v := os.Getenv("COOKIE_SECURE"); v {
	case "", "true":
		cfg.CookieSecure = true
	case "false":
		cfg.CookieSecure = false
	default:
		// 読めない値を、どちらかに決めつけない。
		return Config{}, fmt.Errorf("環境変数 COOKIE_SECURE の値 %q が読めません（true か false にしてください）", v)
	}

	// 人ごとの上限を外せるのは、手元の設定（COOKIE_SECURE=false）と一緒の時だけ。外したまま公開する道をなくす。
	switch v := os.Getenv("USER_LIMITS"); v {
	case "", "on":
	case "off":
		if cfg.CookieSecure {
			return Config{}, errors.New("環境変数 USER_LIMITS=off は、手元で測るとき（COOKIE_SECURE=false）だけ使えます")
		}
		cfg.UserLimitsOff = true
	default:
		return Config{}, fmt.Errorf("環境変数 USER_LIMITS の値 %q が読めません（on か off にしてください）", v)
	}
	return cfg, nil
}
