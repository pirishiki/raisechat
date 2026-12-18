package db

import (
	"testing"
)

// P-09（DB 設計書 5.2・5.3）：HasPoolMaxConns の見分けは、pgx 自身の読み取り（pgconn.ParseConfig の RuntimeParams）に任せる。
// `名前=値` の形で `pool_max_conns = 3`（= の前後に空白）→ true・本数 3、同じ名前が 2 回（pool_max_conns=2 … pool_max_conns=3）→ true・本数 3（pgx と同じく後ろの値）、
// 空のつなぎ先 → false（つなぎ先がないので本数は見ない）。
// pool_conns_l65_test.go の l65TestParts・kvForm・l65Open を使う。DefaultMaxConns・HasPoolMaxConns は、これから作る。
func TestL65_P09_KeyValueSpacesDuplicatesEmpty(t *testing.T) {
	p := l65TestParts(t)
	for _, c := range []struct {
		name  string
		extra string
	}{
		{"= の前後に空白", "pool_max_conns = 3"},
		{"同じ名前が 2 回（後ろの値）", "pool_max_conns=2 pool_max_conns=3"},
	} {
		dsn := p.kvForm(p.user, p.password, c.extra)
		if !HasPoolMaxConns(dsn) {
			t.Errorf("%s: HasPoolMaxConns = false、true のはず", c.name)
		}
		if got := l65Open(t, dsn); got != 3 {
			t.Errorf("%s: MaxConns = %d、3 のはず", c.name, got)
		}
	}
	if HasPoolMaxConns("") {
		t.Errorf("空のつなぎ先: HasPoolMaxConns = true、false のはず")
	}
}
