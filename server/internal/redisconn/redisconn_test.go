package redisconn

import "testing"

// Redis が止まっていても、つなぎを作るところではエラーにしない（サーバーは起動できる。機能定義書の F-02）。
// 読めないつなぎ先は、エラーにする。
func TestOpen(t *testing.T) {
	t.Run("誰も待ち受けていないつなぎ先でも、エラーにならない", func(t *testing.T) {
		rdb, err := Open("redis://127.0.0.1:1/0")
		if err != nil {
			t.Fatalf("エラーになりました: %v", err)
		}
		_ = rdb.Close()
	})

	for _, bad := range []string{"", "postgres://example/db", "127.0.0.1:6379", "redis://example/abc"} {
		t.Run("読めないつなぎ先 "+bad, func(t *testing.T) {
			if rdb, err := Open(bad); err == nil {
				_ = rdb.Close()
				t.Fatal("エラーになるはずが、ならなかった")
			}
		})
	}

	t.Run("待つ長さとやり直しの回数", func(t *testing.T) {
		rdb, err := Open("redis://127.0.0.1:1/0")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rdb.Close() }()
		opts := rdb.Options()
		if opts.DialTimeout != commandTimeout || opts.ReadTimeout != commandTimeout || opts.WriteTimeout != commandTimeout {
			t.Errorf("待つ長さ = %v・%v・%v（ほしいのは %v）", opts.DialTimeout, opts.ReadTimeout, opts.WriteTimeout, commandTimeout)
		}
		if !opts.ContextTimeoutEnabled {
			t.Error("頼みに付けた期限（ctx）が効かない設定です")
		}
		if opts.MaxRetries != 1 {
			t.Errorf("やり直しの回数 = %d（ほしいのは 1）", opts.MaxRetries)
		}
	})
}
