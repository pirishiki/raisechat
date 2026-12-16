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
// 経過時間を測らず、待ちもしないので、重い PC でも壊れない。
// 値くらべの場面では、自分の期限を 1 時間（farWindow）にのばし、外の札を 30 分（outerWindow）にする。
// 「のびる作りのまちがい」は 1 時間、「正しい作り」は 30 分になるので、時間を待たずに見分けられる。
//
// 場面（テスト名の頭）：
//   1. TestNestKeepGoingExecDoesNotExtend
//   2. TestNestKeepGoingRepeatedExecDoesNotExtend
//   3. TestNestScanCommitAfterCommitDoNotExtend（ScanToEnd・CommitToEnd・AfterCommit の 3 つ）
//   4. TestNestPlainOuterDeadlineNotInherited
//   5. TestNestExpiredOuterDoesNotSend
//   6. TestNestOuterLaterThanOwnWindowUsesOwn
//   7. TestNestExpiredOuterRollback（期限の切れた外でも ROLLBACK は今から 5 秒で送る）
//   8. TestNestExpiredOuterCommitToEnd（期限の切れた外の CommitToEnd は ErrCommitWindow で、行は残らない）
//   9. TestNestShortLiveOuterRollback（5 秒より短い外が生きていても ROLLBACK はその期限を引き継がない）

const (
	// farWindow は、自分の期限（CommitWindow）を縮めずに「のばす」ほうへ動かす長さ。のびる作りのまちがいなら、文の札の期限がこの長さになる。
	farWindow = time.Hour
	// outerWindow は、外の札の期限。farWindow より短く、正しい作りなら文の札の期限はこれ以下になる。
	outerWindow = 30 * time.Minute
)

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
		k, cancel := db.KeepGoing(ctx, outerWindow)
		defer cancel()
		kd, ok := k.Deadline()
		if !ok {
			t.Fatal("KeepGoing の札に期限がありません")
		}
		// 自分の期限を 1 時間にのばす。のびる作りなら文の札の期限が 1 時間になり、外の 30 分をこえる。
		c := db.WithCommitWindowForTests(k, farWindow)
		if _, err := db.ExecToEnd(c, e.pool, e.insertSQL("nest1a"), "nest1a"); err != nil {
			t.Fatal(err)
		}
		requireNotAfter(t, "KeepGoing 30 分の中の ExecToEnd", l, 1, kd)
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
	k, cancel := db.KeepGoing(ctx, outerWindow)
	defer cancel()
	kd, _ := k.Deadline()
	c := db.WithCommitWindowForTests(k, farWindow)
	for i, v := range []string{"nest2-a", "nest2-b"} {
		if _, err := db.ExecToEnd(c, e.pool, e.insertSQL("nest2"), v); err != nil {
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
		k, cancel := db.KeepGoing(ctx, outerWindow)
		defer cancel()
		kd, _ := k.Deadline()
		c := db.WithCommitWindowForTests(k, farWindow)
		var id int64
		if err := db.ScanToEnd(c, e.pool, e.insertSQL("nest3a")+" RETURNING id", []any{"nest3a"}, &id); err != nil {
			t.Fatal(err)
		}
		requireNotAfter(t, "ScanToEnd", l, 1, kd)
	})
	t.Run("KeepGoing で始めたまとまりの CommitToEnd", func(t *testing.T) {
		ctx, p := request(t)
		l := p.watchDeadline("commit")
		k, cancel := db.KeepGoing(ctx, outerWindow)
		defer cancel()
		kd, _ := k.Deadline()
		tx := e.beginInsert(t, k, "nest3b", "nest3b")
		defer db.Rollback(k, tx)
		c := db.WithCommitWindowForTests(k, farWindow)
		if err := db.CommitToEnd(c, tx); err != nil {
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
		// 外は 30 分の KeepGoing。AfterCommit の自分の期限は 1 時間にのばす（のびる作りなら 1 時間になる）。
		k, cancelK := db.KeepGoing(ctx, outerWindow)
		defer cancelK()
		kd, _ := k.Deadline()
		a, cancel := db.AfterCommit(db.WithCommitWindowForTests(k, farWindow))
		defer cancel()
		ad, ok := a.Deadline()
		if !ok {
			t.Fatal("AfterCommit の札に期限がありません")
		}
		if ad.After(kd) {
			t.Errorf("AfterCommit の札の期限 %v が、外の KeepGoing の期限 %v より先に伸びています", ad, kd)
		}
		c := db.WithCommitWindowForTests(a, farWindow)
		if _, err := db.ExecToEnd(c, e.pool, e.insertSQL("nest3c"), "nest3c-1"); err != nil {
			t.Fatal(err)
		}
		var id int64
		if err := db.ScanToEnd(c, e.pool, e.insertSQL("nest3c")+" RETURNING id", []any{"nest3c-2"}, &id); err != nil {
			t.Fatal(err)
		}
		requireNotAfter(t, "AfterCommit の中", l, 2, kd)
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
	// 外は印のないふつうの札で、期限は 30 分。自分の期限は 1 時間にのばす。
	// 外の期限を引き継ぐ作りなら文の札の期限は 30 分になり、引き継がない正しい作りなら 1 時間になる。時間は待たない。
	outer, cancel := context.WithTimeout(ctx, outerWindow)
	defer cancel()
	od, _ := outer.Deadline()
	c := db.WithCommitWindowForTests(outer, farWindow)
	if _, err := db.ExecToEnd(c, e.pool, e.insertSQL("nest4"), "nest4"); err != nil {
		t.Fatal(err)
	}
	dls, oks := l.snapshot()
	if len(dls) != 1 || !oks[0] {
		t.Fatalf("1 文の札の期限が記録されませんでした: %v %v", dls, oks)
	}
	if !dls[0].After(od) {
		t.Error("1 文の札の期限が、外の期限より後になっていません（外の期限を引き継いでいる）")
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
	// 自分の期限（CommitWindow）を 30 分に縮める。外は 1 時間なので、30 分のほうが使われるはず。
	c := db.WithCommitWindowForTests(outer, outerWindow)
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

// expiredKeep は、生きている KeepGoing の札 live（tx を始める用）の中に、1 ミリ秒の KeepGoing の札を作り、
// 切れるのを Done で待って返す。見切りは testwait（合否ではない）。
// tx は長い札で始めるので、遅い PC で tx を始める前に切れて落ちることはない。
func expiredKeep(t *testing.T, live context.Context) context.Context {
	t.Helper()
	k, cancel := db.KeepGoing(live, time.Millisecond)
	t.Cleanup(cancel)
	select {
	case <-k.Done():
	case <-testwait.After():
		t.Fatal("見切りまでに KeepGoing の期限が切れませんでした")
	}
	return k
}

// 7. 外の印のある札の期限がもう過ぎていても、Rollback は外の期限を引き継がず、今から 5 秒で ROLLBACK を送る。
func TestNestExpiredOuterRollback(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	live, cancel := db.KeepGoing(ctx, farWindow)
	defer cancel()
	tx := e.beginInsert(t, live, "nest7", "nest7")
	defer db.Rollback(live, tx)
	l := p.watchDeadline("rollback")
	k := expiredKeep(t, live)
	kd, _ := k.Deadline()
	db.Rollback(k, tx)
	requireAfter(t, "期限の切れた札の Rollback", l, kd)
	if n := e.rows(t, "nest7"); n != 0 {
		t.Errorf("巻き戻したのに行が %d 行残っています", n)
	}
}

// 8. 外の印のある札の期限がもう過ぎているとき、CommitToEnd は ErrCommitWindow を返し、行は残らない。
func TestNestExpiredOuterCommitToEnd(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	live, cancel := db.KeepGoing(ctx, farWindow)
	defer cancel()
	tx := e.beginInsert(t, live, "nest8", "nest8")
	defer db.Rollback(live, tx)
	k := expiredKeep(t, live)
	err := db.CommitToEnd(k, tx)
	if !errors.Is(err, db.ErrCommitWindow) {
		t.Fatalf("CommitToEnd = %v、ほしいのは db.ErrCommitWindow", err)
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("エラーに打ち切り（Canceled・DeadlineExceeded）が含まれています: %v", err)
	}
	if n := e.rows(t, "nest8"); n != 0 {
		t.Errorf("確定に失敗したのに行が %d 行残っています（半分だけ確定した）", n)
	}
}

// 9. 外の印のある札が生きていて、期限が RollbackWindow（5 秒）より短いとき、ROLLBACK の札の期限は外より後（今から 5 秒）になる。
func TestNestShortLiveOuterRollback(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	live, cancel := db.KeepGoing(ctx, farWindow)
	defer cancel()
	tx := e.beginInsert(t, live, "nest9", "nest9")
	defer db.Rollback(live, tx)
	l := p.watchDeadline("rollback")
	// 外の期限は 2 秒。値だけをくらべるので、待たない。巻き戻しは外より後（あと）に作る今から 5 秒なので、遅い PC でも順番は変わらない。
	k, cancelK := db.KeepGoing(live, 2*time.Second)
	defer cancelK()
	kd, _ := k.Deadline()
	db.Rollback(k, tx)
	requireAfter(t, "生きている短い札の Rollback", l, kd)
	if n := e.rows(t, "nest9"); n != 0 {
		t.Errorf("巻き戻したのに行が %d 行残っています", n)
	}
}

// requireAfter は、記録した文が 1 回あり、その期限があって、limit より後であることを確かめる。
func requireAfter(t *testing.T, name string, l *deadlineLog, limit time.Time) {
	t.Helper()
	dls, oks := l.snapshot()
	if len(dls) != 1 {
		t.Fatalf("%s: 文が 1 回記録されるはずが %d 回", name, len(dls))
	}
	if !oks[0] {
		t.Fatalf("%s: 文の札に期限がありません", name)
	}
	if !dls[0].After(limit) {
		t.Errorf("%s: 文の期限 %v が、外の期限 %v より後になっていません（外の期限を引き継いでいる）", name, dls[0], limit)
	}
}
