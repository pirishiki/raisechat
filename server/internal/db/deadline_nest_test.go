package db_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// DB 設計書 5.1「期限は外より伸ばさない」と「部品 × 観点（続き）」の「遅れ・境目」のテスト。
// 確かめ方：pgx の見張り（probe）で、1 文を送る瞬間のその文の札の期限（Deadline）を記録して比べる。
// 経過時間を測らないので、重い PC でも壊れない。ふるまいの確かめ（1・4）は、エラーと成功だけを見る。
//
// 場面（テスト名の頭）：
//   1. TestNestKeepGoingExecDoesNotExtend
//   2. TestNestKeepGoingRepeatedExecDoesNotExtend
//   3. TestNestScanCommitAfterCommitDoNotExtend（ScanToEnd・CommitToEnd・AfterCommit の 3 つ）
//   4. TestNestPlainOuterDeadlineNotInherited
//   5. TestNestExpiredOuterDoesNotSend
//   6. TestNestOuterLaterThanOwnWindowUsesOwn

// deadlineLog は、marker を含む文を送る瞬間の、その文の札の期限を集める。
type deadlineLog struct {
	mu  sync.Mutex
	dls []time.Time
	oks []bool
}

func (l *deadlineLog) add(dl time.Time, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.dls = append(l.dls, dl)
	l.oks = append(l.oks, ok)
}

func (l *deadlineLog) snapshot() ([]time.Time, []bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]time.Time(nil), l.dls...), append([]bool(nil), l.oks...)
}

// watchDeadline は、marker を含む文（commit は marker に "commit" を渡すと、確定の文に当たる）の札の期限を記録する見張りを入れる。
func (p *probe) watchDeadline(marker string) *deadlineLog {
	l := &deadlineLog{}
	p.onStart = func(c context.Context, sql string) {
		if strings.Contains(strings.ToLower(sql), strings.ToLower(marker)) {
			dl, ok := c.Deadline()
			l.add(dl, ok)
		}
	}
	return l
}

// requireNotAfter は、記録した期限が全部あり、limit より先に伸びていないことを確かめる。
func requireNotAfter(t *testing.T, name string, l *deadlineLog, wantCount int, limit time.Time) {
	t.Helper()
	dls, oks := l.snapshot()
	if len(dls) != wantCount {
		t.Fatalf("%s: 文が %d 回記録されるはずが %d 回", name, wantCount, len(dls))
	}
	for i, dl := range dls {
		if !oks[i] {
			t.Errorf("%s: %d 回目の文の札に期限がありません（打ち切られない札で期限なしに伸びた）", name, i+1)
			continue
		}
		if dl.After(limit) {
			t.Errorf("%s: %d 回目の文の期限 %v が、外の札の期限 %v より先に伸びています", name, i+1, dl, limit)
		}
	}
}

// 1. KeepGoing(ctx, d) の中の ExecToEnd は、d より先に伸びない。
func TestNestKeepGoingExecDoesNotExtend(t *testing.T) {
	e := newEnv(t)
	t.Run("期限の比べ", func(t *testing.T) {
		ctx, p := request(t)
		l := p.watchDeadline("nest1a")
		k, cancel := db.KeepGoing(ctx, 5*time.Second)
		defer cancel()
		kd, ok := k.Deadline()
		if !ok {
			t.Fatal("KeepGoing の札に期限がありません")
		}
		// 期限内に終わる速い文。
		_, err := db.ExecToEnd(k, e.pool, e.insertSQL("nest1a"), "nest1a")
		if err != nil {
			t.Fatal(err)
		}
		requireNotAfter(t, "KeepGoing 5 秒の中の ExecToEnd", l, 1, kd)
	})
	t.Run("遅い文は d のころに失敗する", func(t *testing.T) {
		ctx, _ := request(t)
		k, cancel := db.KeepGoing(ctx, 300*time.Millisecond)
		defer cancel()
		// 15 秒まで伸びる作りなら、この 1 文は 1 秒かけて成功する。縮んだ期限で切られれば失敗する。
		_, err := db.ExecToEnd(k, e.pool, "SELECT pg_sleep(1) /* nest1b */")
		if err == nil {
			t.Fatal("0.3 秒の札の中の 1 秒の文が成功しました（期限が d より先に伸びている）")
		}
	})
}

// 2. KeepGoing の中で ExecToEnd を続けて 2 回呼んでも、全部で d まで。
func TestNestKeepGoingRepeatedExecDoesNotExtend(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	l := p.watchDeadline("nest2")
	k, cancel := db.KeepGoing(ctx, 5*time.Second)
	defer cancel()
	kd, _ := k.Deadline()
	for i, v := range []string{"nest2-a", "nest2-b"} {
		if _, err := db.ExecToEnd(k, e.pool, e.insertSQL("nest2"), v); err != nil {
			t.Fatalf("%d 回目の ExecToEnd: %v", i+1, err)
		}
	}
	requireNotAfter(t, "KeepGoing の中の ExecToEnd 2 回", l, 2, kd)
}

// 3. ScanToEnd・CommitToEnd・AfterCommit の札の中でも成り立つ。
func TestNestScanCommitAfterCommitDoNotExtend(t *testing.T) {
	e := newEnv(t)
	t.Run("KeepGoing の中の ScanToEnd", func(t *testing.T) {
		ctx, p := request(t)
		l := p.watchDeadline("nest3a")
		k, cancel := db.KeepGoing(ctx, 5*time.Second)
		defer cancel()
		kd, _ := k.Deadline()
		var id int64
		if err := db.ScanToEnd(k, e.pool, e.insertSQL("nest3a")+" RETURNING id", []any{"nest3a"}, &id); err != nil {
			t.Fatal(err)
		}
		requireNotAfter(t, "ScanToEnd", l, 1, kd)
	})
	t.Run("KeepGoing で始めたまとまりの CommitToEnd", func(t *testing.T) {
		ctx, p := request(t)
		l := p.watchDeadline("commit")
		k, cancel := db.KeepGoing(ctx, 5*time.Second)
		defer cancel()
		kd, _ := k.Deadline()
		tx := e.beginInsert(t, k, "nest3b", "nest3b")
		defer db.Rollback(k, tx)
		if err := db.CommitToEnd(k, tx); err != nil {
			t.Fatal(err)
		}
		// 確定の文（COMMIT）だけを数える。"commit" を含む別の文があれば数が合わないので、期限だけを見る。
		dls, oks := l.snapshot()
		if len(dls) == 0 {
			t.Fatal("確定の文が記録されませんでした")
		}
		for i, dl := range dls {
			if !oks[i] || dl.After(kd) {
				t.Errorf("確定の文の期限が、外の KeepGoing の期限より先に伸びています（%d 番目）", i+1)
			}
		}
	})
	t.Run("AfterCommit の中の ExecToEnd と ScanToEnd", func(t *testing.T) {
		ctx, p := request(t)
		l := p.watchDeadline("nest3c")
		a, cancel := db.AfterCommit(db.WithCommitWindowForTests(ctx, 5*time.Second))
		defer cancel()
		ad, ok := a.Deadline()
		if !ok {
			t.Fatal("AfterCommit の札に期限がありません")
		}
		if _, err := db.ExecToEnd(a, e.pool, e.insertSQL("nest3c"), "nest3c-1"); err != nil {
			t.Fatal(err)
		}
		var id int64
		if err := db.ScanToEnd(a, e.pool, e.insertSQL("nest3c")+" RETURNING id", []any{"nest3c-2"}, &id); err != nil {
			t.Fatal(err)
		}
		requireNotAfter(t, "AfterCommit の中", l, 2, ad)
	})
	t.Run("AfterCommit の中の遅い文は期限で失敗する", func(t *testing.T) {
		ctx, _ := request(t)
		a, cancel := db.AfterCommit(db.WithCommitWindowForTests(ctx, 300*time.Millisecond))
		defer cancel()
		if _, err := db.ExecToEnd(a, e.pool, "SELECT pg_sleep(1) /* nest3d */"); err == nil {
			t.Fatal("0.3 秒の AfterCommit の札の中の 1 秒の文が成功しました（期限が伸びている）")
		}
	})
}

// 4. 外が印のないふつうの札のとき、その期限は引き継がない（Q-282）。
func TestNestPlainOuterDeadlineNotInherited(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	l := p.watchDeadline("nest4")
	// 外の期限は 2 秒。1 文は 2.5 秒かかる。外が切れたあとも、最後まで終わるはず（CommitWindow 15 秒よりは十分短い）。
	outer, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	od, _ := outer.Deadline()
	if _, err := db.ExecToEnd(outer, e.pool, "SELECT pg_sleep(2.5) /* nest4 */"); err != nil {
		t.Fatalf("外の期限が切れたあとで、1 文が失敗しました（外の期限を引き継いでいる）: %v", err)
	}
	dls, oks := l.snapshot()
	if len(dls) != 1 || !oks[0] {
		t.Fatalf("1 文の札の期限が記録されませんでした: %v %v", dls, oks)
	}
	if !dls[0].After(od) {
		t.Error("1 文の札の期限が、外の期限より後になっていません")
	}
	if err := outer.Err(); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("外の札は切れているはず: %v", err)
	}
}

// 5. 外の印のある札の期限がもう過ぎていたら、送らずに外の札のエラーを返す。
func TestNestExpiredOuterDoesNotSend(t *testing.T) {
	e := newEnv(t)
	for _, via := range []string{"ExecToEnd", "ScanToEnd"} {
		t.Run(via, func(t *testing.T) {
			ctx, p := request(t)
			l := p.watchDeadline("nest5")
			k, cancel := db.KeepGoing(ctx, time.Millisecond)
			defer cancel()
			select {
			case <-k.Done(): // 期限が切れるのを待つ（見切りは testwait。合否ではない）
			case <-testwait.After():
				t.Fatal("見切りまでに KeepGoing の期限が切れませんでした")
			}
			var err error
			switch via {
			case "ExecToEnd":
				_, err = db.ExecToEnd(k, e.pool, e.insertSQL("nest5"), "nest5-"+via)
			case "ScanToEnd":
				var id int64
				err = db.ScanToEnd(k, e.pool, e.insertSQL("nest5")+" RETURNING id", []any{"nest5-" + via}, &id)
			}
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("%s = %v、ほしいのは外の札のエラー（context.DeadlineExceeded）", via, err)
			}
			if dls, _ := l.snapshot(); len(dls) != 0 {
				t.Errorf("期限切れの札で文が送られました（%d 回）", len(dls))
			}
			if n := e.rows(t, "nest5-"+via); n != 0 {
				t.Errorf("行が %d 行入っています", n)
			}
		})
	}
}

// 6. 外の印のある札の期限が自分の期限（CommitWindow）より遅いときは、自分の期限（短いほう）を使う。
func TestNestOuterLaterThanOwnWindowUsesOwn(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	l := p.watchDeadline("nest6")
	outer, cancel := db.KeepGoing(ctx, time.Hour)
	defer cancel()
	od, _ := outer.Deadline()
	// 自分の期限（CommitWindow）を 5 秒に縮める。外は 1 時間なので、5 秒のほうが使われるはず。
	c := db.WithCommitWindowForTests(outer, 5*time.Second)
	if _, err := db.ExecToEnd(c, e.pool, e.insertSQL("nest6"), "nest6"); err != nil {
		t.Fatal(err)
	}
	dls, oks := l.snapshot()
	if len(dls) != 1 || !oks[0] {
		t.Fatalf("文の札の期限が記録されませんでした: %v %v", dls, oks)
	}
	if !dls[0].Before(od) {
		t.Error("外の期限（1 時間）より早くなっていません。自分の期限（CommitWindow）が使われていません")
	}
}
