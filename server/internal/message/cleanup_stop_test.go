package message

import (
	"bytes"
	"context"
	"log/slog"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// L-47：DB 設計書 5.1 の「打ち切られない札 KeepGoing」の行（添付の片づけ）。止める合図（ctx を切る）のあとは、置き場から消しに行かない。
// Warn は書かない。取った行の「処理中の期限」（locked_until）は空に戻る（次の回がすぐ取れる）。消している最中に合図が来ても Warn は書かない。

// stopPut は、置き場に名前を 1 つ置く。
func stopPut(t *testing.T, e atcEnv, key string) {
	t.Helper()
	if err := e.store.Put(context.Background(), key, bytes.NewReader([]byte("x")), 1, "image/png"); err != nil {
		t.Fatal(err)
	}
}

// 止める合図が、消し始める前に来ている：置き場から消しに行かない・Warn なし・期限は空（または行を取っていない）。
func TestFileDeletionStopBeforeRemove(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	lg := testlog.Capture(t)
	k := "atc-stop-" + tKey()
	stopPut(t, e, k)
	atcQueueFirst(t, e, k)
	tried := false
	e.store.BeforeRemove = func(key string) {
		if key == k {
			tried = true
		}
	}
	defer func() { e.store.BeforeRemove = nil }()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _ = e.svc.ProcessFileDeletions(ctx)
	if tried {
		t.Error("止める合図のあとなのに、置き場から消しに行きました")
	}
	if n := len(lg.AtLevel(slog.LevelWarn)) + len(lg.AtLevel(slog.LevelError)); n != 0 {
		t.Errorf("止めただけなのに Warn・Error が %d 件\n%s", n, lg.Dump())
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1 AND locked_until IS NULL`, k); n != 1 {
		t.Errorf("行が待ち行列に、期限が空で残っているはずが %d（期限が残ると、次の回が取れない）", n)
	}
}

// 1 つ目を消している最中に止める合図が来る：2 つ目は消しに行かない・Warn なし・2 つ目の期限は空に戻る。
// 1 つ目は、消せていても、消せずに残っていてもよい（残っていれば期限は空）。
func TestFileDeletionStopDuringRemove(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	lg := testlog.Capture(t)
	k1, k2 := "atc-stop-a-"+tKey(), "atc-stop-b-"+tKey()
	for _, k := range []string{k1, k2} {
		stopPut(t, e, k)
	}
	atcQueueFirst(t, e, k1)
	// k2 は k1 より少しあとの古い日付。片づけは古い順に取る。
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO file_deletions (object_key, created_at, locked_until) VALUES ($1, '1970-01-02', NULL)`, k2); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE object_key = $1`, k2)
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var removed []string
	e.store.BeforeRemove = func(key string) {
		if key != k1 && key != k2 {
			return
		}
		removed = append(removed, key)
		if key == k1 {
			cancel() // 1 つ目を消している最中に、止める合図
		}
	}
	defer func() { e.store.BeforeRemove = nil }()
	_, _ = e.svc.ProcessFileDeletions(ctx)
	for _, k := range removed {
		if k == k2 {
			t.Error("止める合図のあとなのに、2 つ目を消しに行きました")
		}
	}
	if n := len(lg.AtLevel(slog.LevelWarn)) + len(lg.AtLevel(slog.LevelError)); n != 0 {
		t.Errorf("止めただけなのに Warn・Error が %d 件\n%s", n, lg.Dump())
	}
	for _, k := range []string{k1, k2} {
		if n := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1 AND locked_until IS NOT NULL`, k); n != 0 {
			t.Errorf("%s の期限が残っています（次の回がすぐ取れない）", k)
		}
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, k2); n != 1 {
		t.Errorf("消しに行かなかった 2 つ目が、待ち行列に残っていない: %d", n)
	}
}
