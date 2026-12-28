package connurl_test

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/pirishiki/raisechat/server/internal/connurl"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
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
	// 相手は、つなぐとすぐ切る。読めるつなぎ先は、「つなげなかった時の文」まで進む。
	ctx, port := testwait.Context(t), hangUp(t)
	opens := []struct {
		shapes []string
		open   func(string) error
	}{
		{[]string{"postgres://u:*@127.0.0.1:1/x", "postgres://u:*@127.0.0.1:abc/x", "postgres://u:*@127.0.0.1:1/x?sslmode=bad", "postgres:/u:*@127.0.0.1/x", "*",
			"host=127.0.0.1 port=abc password=*", "host=127.0.0.1 port=PORT password='*'", "postgres://127.0.0.1:1/x?user=u&port=abc&password=*"}, func(raw string) error {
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
						raw := strings.Replace(strings.NewReplacer(":1/", ":"+port+"/", "PORT", port).Replace(shape), "*", "QQQ1"+a+"QQQ2"+b+"QQQ3", 1)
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
	if ctx.Err() != nil {
		t.Error("途中で時間が切れました。残りは、つなげなかった時の文まで進んでいません")
	}
	if n := failed.Load(); n < 1000 {
		t.Errorf("失敗した形が %d 通りしかありません。確かめになっていません", n)
	}
}

// hangUp は、つながるとすぐ切る相手を立て、そのポートを返す。
func hangUp(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	_, port, _ := net.SplitHostPort(l.Addr().String())
	return port
}

// パスワードが、ほかの部分の名前として読まれる書きまちがい。どれも、起動の失敗と、つなげなかった時の文に出さない。
func TestMisplacedSecretsStayOut(t *testing.T) {
	ctx, port := testwait.Context(t), hangUp(t)
	openDB := func(raw string) error {
		pool, err := db.Open(ctx, raw)
		if err == nil {
			pool.Close()
		}
		return err
	}
	openRedis := func(raw string) error {
		rdb, err := redisconn.Open(raw)
		if err != nil {
			return err
		}
		defer func() { _ = rdb.Close() }()
		return rdb.Ping(ctx).Err()
	}
	openStorage := func(raw string) error {
		s, err := storage.Open(storage.Config{Endpoint: raw, AccessKey: "a", SecretKey: "b", Bucket: "abc"})
		if err != nil {
			return err
		}
		_, ensure := s.EnsureBucket(ctx)
		return errors.Join(s.CheckBucket(ctx), ensure, s.Put(ctx, "k", strings.NewReader("a"), 1, "text/plain"), s.Remove(ctx, "k"))
	}
	closed, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, closedPort, _ := net.SplitHostPort(closed.Addr().String())
	_ = closed.Close()
	at := "127.0.0.1:" + port
	for _, c := range []struct {
		raw     string
		open    func(string) error
		refused string // 起動で断る時の、文の一部。空なら、つなぎに行って失敗する
	}{
		{"postgres://QQQ@" + at + "/x", openDB, ""},
		{"host=127.0.0.1 port=" + port + " dbname=x password=a user=QQQ", openDB, ""},
		{"host=127.0.0.1 port=" + port + " user=u password=a dbname=QQQ", openDB, ""},
		{"host=127.0.0.1 port=" + port + " user=u dbname=x password=a QQQ=b", openDB, ""},
		{"postgres://" + at + "/x?password=a&user=QQQ", openDB, ""},
		{"postgres://u:p@QQQ@" + at + "/x", openDB, "DATABASE_URL が読めません"},
		{"postgres://u:12/QQQ@" + at + "/x", openDB, "DATABASE_URL が読めません"},
		{"redis://u:p@QQQ@" + at + "/0", openRedis, "REDIS_URL"},
		{"redis://u:12/QQQ@" + at + "/0", openRedis, "REDIS_URL"},
		{"redis://:77712", openRedis, ""},
		{"redis://:" + closedPort, openRedis, ""}, // 数字だけのパスワードが、ポートとして読まれる
		{"http://u:77712", openStorage, ""},
		{"http://u:12/QQQ@" + at, openStorage, "STORAGE_ENDPOINT"},
	} {
		err := c.open(c.raw)
		if err == nil {
			t.Errorf("%s：失敗になりません", c.raw)
			continue
		}
		if msg := err.Error(); strings.Contains(strings.ToUpper(msg), "QQQ") || strings.Contains(msg, "77712") || strings.Contains(msg, closedPort) || !strings.Contains(msg, c.refused) {
			t.Errorf("%s：失敗 = %v（断る名前は %q）", c.raw, err, c.refused)
		}
	}
}

// 種類だけの文でも、何が起きたかは分かる。元の失敗は、中に残る。
func TestFailureKinds(t *testing.T) {
	for want, err := range map[string]error{
		"パスワードか利用者の名前がちがいます（番号 28P01）": &pgconn.PgError{Code: "28P01", Message: "QQQ"},
		"相手に断られました（番号 42704）":          &pgconn.PgError{Code: "42704", Message: "QQQ"},
		"打ち切られました":                     context.Canceled,
		"時間切れ":                         context.DeadlineExceeded,
		"名前が見つかりません":                   &net.DNSError{Name: "QQQ", IsNotFound: true},
		"調べられません":                      &net.DNSError{Name: "QQQ"},
		"時間切れです（相手が答えません）":             &net.DNSError{Name: "QQQ", IsTimeout: true},
		"証明書":         &tls.CertificateVerificationError{Err: errors.New("QQQ")},
		"暗号の通信に応じません": errors.New("QQQ: server refused TLS connection"),
		"番号 53300":    errors.Join(context.DeadlineExceeded, &pgconn.PgError{Code: "53300", Message: "QQQ"}),
		"相手に届きません（止まっている": fmt.Errorf("QQQ: %w", errors.Join(&pgconn.PgError{Code: "3D000"}, &net.OpError{Op: "dial", Err: errors.New("QQQ")})),
		"届きません":        &net.OpError{Op: "dial", Err: errors.New("QQQ")},
		"つなぐ途中で失敗しました": errors.New("QQQ"),
	} {
		got := connurl.Failure(err)
		if !strings.Contains(got.Error(), want) || strings.Contains(got.Error(), "QQQ") || !errors.Is(got, err) {
			t.Errorf("%T：文 = %q、ほしいのは「%s」をふくみ、元の失敗を持つもの", err, got, want)
		}
	}
	if connurl.Failure(nil) != nil {
		t.Error("失敗がないのに、失敗になりました")
	}
}

// PG で始まる環境変数や、正しい設定が付いていても、断らない（つなぎに行って、相手に切られる）。
func TestKnownSettingsAreNotRefused(t *testing.T) {
	ctx, port := testwait.Context(t), hangUp(t)
	t.Setenv("PGTZ", "Asia/Tokyo")
	for _, q := range []string{"", "?statement_timeout=5000", "?sslmode=require&channel_binding=require", "?application_name=a&options=-c%20x%3D1&pool_max_conns=5"} {
		if _, err := db.Open(ctx, "postgres://u:p%40q@127.0.0.1:"+port+"/x"+q); err == nil || !strings.Contains(err.Error(), "DB につながりません") {
			t.Errorf("%q：失敗 = %v、ほしいのは、つなぎに行った失敗", q, err)
		}
	}
}
