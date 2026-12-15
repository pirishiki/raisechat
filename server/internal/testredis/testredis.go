// Package testredis は、テスト用の Redis のつなぎを、安全を確かめてから渡す。
// テストからだけ使う。
package testredis

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"testing"

	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// URL は、テスト用の Redis のつなぎ先を返す。
// 手元で普通に使うつなぎ先（REDIS_URL）とは別の名前にしてある。
func URL(t testing.TB) string {
	t.Helper()
	redisURL := os.Getenv("RAISECHAT_TEST_REDIS_URL")
	if redisURL == "" {
		// CI では、Redis のテストが黙って飛ばされて「全部通った」ように見えるのを防ぐ。
		if os.Getenv("CI") != "" {
			t.Fatal("CI なのに RAISECHAT_TEST_REDIS_URL がありません")
		}
		t.Skip("RAISECHAT_TEST_REDIS_URL がないので、Redis を使うテストを飛ばします")
	}
	if err := CheckURL(redisURL); err != nil {
		t.Fatal(err)
	}
	return redisURL
}

// CheckURL は、つなぎ先が、ふだん使う場所（0 番）でないことを確かめる。
// Redis は、1 つの中に番号つきの場所（0〜15）を持つ。ふだんは 0 番を使うので、テストは 1 番以降だけにする
// （間違って、ふだんのつなぎ先を入れてしまったときに止める）。
func CheckURL(redisURL string) error {
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		return fmt.Errorf("RAISECHAT_TEST_REDIS_URL を読めません: %w", err)
	}
	if opts.DB == 0 {
		return fmt.Errorf("RAISECHAT_TEST_REDIS_URL が、ふだん使う 0 番の場所を指しています（末尾を /1 などにしてください。ふだんの記録をテストで書き換えないための確かめ）")
	}
	return nil
}

// New は、テスト用の Redis のつなぎと、このテストだけの名前の頭（プレフィックス）を返す。
// ほかのパッケージのテストと同じ Redis を同時に使うので、全部を消す命令（FLUSHDB）は使わない。
// 名前の頭をテストごとに変えて、ほかのテストの記録と重ならないようにする。
// テストが終わったら、この頭で始まる記録だけを消す。
func New(t testing.TB) (*redis.Client, string) {
	t.Helper()
	rdb, err := redisconn.Open(URL(t))
	if err != nil {
		t.Fatal(err)
	}

	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	prefix := "test:" + hex.EncodeToString(b) + ":"

	t.Cleanup(func() {
		// 片づけの見切り（合否には使わない）。見切りは testwait の 1 か所（要件定義書の Q-274）。
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		// SCAN は、名前の形に合う記録を、少しずつ探す（KEYS と違って、探している間 Redis を止めない）。
		iter := rdb.Scan(ctx, 0, prefix+"*", 100).Iterator()
		for iter.Next(ctx) {
			rdb.Del(ctx, iter.Val())
		}
		_ = rdb.Close()
	})
	return rdb, prefix
}
