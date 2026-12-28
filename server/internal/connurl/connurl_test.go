package connurl_test

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/connurl"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/storage"
)

func TestAmbiguous(t *testing.T) {
	for raw, want := range map[string]bool{
		"postgres://u:p@h/x": false, "postgres://u:p%40q@h:1/x?a=b": false, "redis://h:1/0": false, "host=h password=a@b": false, "http://h": false,
		"postgres://u:p@q@h/x": true, "postgres://u:p/q@h/x": true, "postgres://u:p?q@h/x": true, "postgres://u:p#q@h/x": true,
	} {
		if got := connurl.Ambiguous(raw); got != want {
			t.Errorf("%s = %v、ほしいのは %v", raw, got, want)
		}
	}
}

// どんな書きまちがいでも、つなぎ先の失敗に、パスワードの一部も出ない（要件定義書の L-175）。
func TestSecretsStayOut(t *testing.T) {
	// 札は、もう切れている。読めるつなぎ先でも、相手を待たずに失敗する。
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	opens := []struct {
		shapes []string
		open   func(string) error
	}{
		{[]string{"postgres://u:*@127.0.0.1:1/x", "postgres://u:*@127.0.0.1:abc/x", "postgres://u:*@127.0.0.1:1/x?sslmode=bad", "postgres:/u:*@127.0.0.1/x", "*",
			"host=127.0.0.1 port=abc password=*", "host=127.0.0.1 port=1 password='*'", "postgres://127.0.0.1:1/x?user=u&port=abc&password=*"}, func(raw string) error {
			pool, err := db.Open(ctx, raw)
			if err == nil {
				pool.Close()
			}
			return err
		}},
		{[]string{"redis://u:*@127.0.0.1:1/0", "redis://u:*@127.0.0.1:abc/0", "redis://u:*@127.0.0.1/abc", "http://u:*@127.0.0.1", "redis://u:*@127.0.0.1/0?x=1", " redis://u:*@127.0.0.1/0", "*"}, func(raw string) error {
			rdb, err := redisconn.Open(raw)
			if err == nil {
				err = rdb.Ping(ctx).Err()
				_ = rdb.Close()
			}
			return err
		}},
		{[]string{"http://u:*@127.0.0.1", "ftp://u:*@127.0.0.1", "http://*", "*"}, func(raw string) error {
			_, err := storage.Open(storage.Config{Endpoint: raw, AccessKey: "a", SecretKey: "b", Bucket: "c"})
			return err
		}},
	}
	signs := []string{"", "%zz", "/", "?", "#", "@", ":", " ", "&", "=", "'", "\\", "//", "[", "]"}
	// 形ごとに同時に流す（DB の部品は、つなぎ先を 1 つ読むのに時間がかかる）。
	var failed atomic.Int64
	var wg sync.WaitGroup
	for _, o := range opens {
		for _, shape := range o.shapes {
			wg.Go(func() {
				for _, a := range signs {
					for _, b := range signs {
						raw := strings.Replace(shape, "*", "QQQ1"+a+"QQQ2"+b+"QQQ3", 1)
						err := o.open(raw)
						if err == nil {
							continue
						}
						failed.Add(1)
						if strings.Contains(strings.ToUpper(err.Error()), "QQQ") {
							t.Errorf("%s：失敗に秘密が出ています：%v", raw, err)
						}
					}
				}
			})
		}
	}
	wg.Wait()
	if n := failed.Load(); n < 1000 {
		t.Errorf("失敗した形が %d 通りしかありません。確かめになっていません", n)
	}
}
