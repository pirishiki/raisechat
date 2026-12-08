// Package config は、サーバーの設定を環境変数から読む。
package config

import (
	"errors"
	"os"
)

// Config はサーバーを動かすのに要る設定。
type Config struct {
	// DatabaseURL は DB のつなぎ先（postgres://ユーザー:パスワード@場所:ポート/DB名）。
	DatabaseURL string
	// ListenAddr はサーバーが待ち受ける場所。
	ListenAddr string
}

// 手元で動かすときの待ち受け先。127.0.0.1 にして、この PC の中からだけつながるようにする。
// 8080 はほかのアプリが使うので 8090 にした。
const defaultListenAddr = "127.0.0.1:8090"

// Load は環境変数から設定を読む。
// DB のつなぎ先がないときは、既定の値でごまかさずにエラーにする
// （まちがった DB に黙ってつながるのを防ぐため）。
func Load() (Config, error) {
	cfg := Config{
		DatabaseURL: os.Getenv("DATABASE_URL"),
		ListenAddr:  os.Getenv("LISTEN_ADDR"),
	}
	if cfg.DatabaseURL == "" {
		return Config{}, errors.New("環境変数 DATABASE_URL がありません（README の「手元で動かす」を見てください）")
	}
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = defaultListenAddr
	}
	return cfg, nil
}
