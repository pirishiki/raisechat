package message

import (
	"context"
	"log/slog"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// Q-287 の境目（要件定義書 Q-287・DB 設計書 5.1 の D4 と 5 章の「入れ終わらない添付の片づけ」の行）。
// created_at は DB の時計（clock_timestamp）で作る（Go の時計とずれないように）。
//
// 「1 時間ちょうど（残る）」について：DB の時計は進み続けるので、「片づけの文が動く瞬間に、ちょうど 1 時間」の行は作れない
// （作った瞬間に ちょうど 1 時間 なら、文が動く瞬間には 1 時間 + 数ミリ秒になり、決まり（1 時間より古い）では消える側）。
// そこで、残る側は「1 時間より 2 秒手前」の行で境目の下側を、消える側は「1 時間 + 1 ミリ秒」の行（文が動く時には必ず 1 時間より古い）で上側を確かめる。

// stuckAt は、入れ終わらない行（ready が false・送っていない）を 1 つ作り、created_at を DB の時計から ageSQL だけ前にする。
// ageSQL は、SQL の間隔の文（例：「1 hour 1 millisecond」）。
func (e atcEnv) stuckAt(t *testing.T, ageSQL string) int64 {
	t.Helper()
	a := e.png(t, e.w.a)
	if _, err := e.pool.Exec(context.Background(),
		`UPDATE attachments SET ready = false, created_at = clock_timestamp() - $2::interval WHERE id = $1`, a.ID, ageSQL); err != nil {
		t.Fatal(err)
	}
	return a.ID
}

// dropAfter は、テストが終わったら、その添付の行を消す（境目の近くに作った行が、時間がたって片づけの対象になり、
// あとのテストの数に紛れこまないため）。
func (e atcEnv) dropAfter(t *testing.T, id int64) {
	t.Helper()
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM attachments WHERE id = $1`, id)
	})
}

// readyAt は、入れ終わった（ready）送っていない行を 1 つ作り、created_at を ageSQL だけ前にする。
func (e atcEnv) readyAt(t *testing.T, ageSQL string) int64 {
	t.Helper()
	a := e.png(t, e.w.a)
	if _, err := e.pool.Exec(context.Background(),
		`UPDATE attachments SET created_at = clock_timestamp() - $2::interval WHERE id = $1`, a.ID, ageSQL); err != nil {
		t.Fatal(err)
	}
	return a.ID
}

// drainStuck は、ほかのテストの残りの古い入れ終わらない行を、先に全部片づける（500 個の数を、自分の行だけで数えるため）。
func (e atcEnv) drainStuck(t *testing.T) {
	t.Helper()
	for range drainMaxRounds {
		n, err := e.svc.CleanupStuckUploads(context.Background(), StuckUploadLifetime)
		if err != nil {
			t.Fatal(err)
		}
		if n < unsentCleanupBatch {
			return
		}
	}
	t.Fatal("片づけが終わらない")
}

// 1 時間の境目：1 時間 + 1 ミリ秒の行は消え、1 時間より 2 秒手前の行は残る。
func TestStuckBoundaryOneHour(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	just := e.stuckAt(t, "1 hour 1 millisecond")
	under := e.stuckAt(t, "59 minutes 58 seconds")
	// 2 秒後には 1 時間より古くなり、あとのテスト（TestStuckBoundaryBatch の数）に紛れこむので、終わったら消す。
	e.dropAfter(t, under)
	if _, err := e.svc.CleanupStuckUploads(context.Background(), StuckUploadLifetime); err != nil {
		t.Fatal(err)
	}
	if e.exists(t, just) {
		t.Error("1 時間 + 1 ミリ秒の行が残っている（1 時間より古い行は消える）")
	}
	if !e.exists(t, under) {
		t.Error("1 時間より新しい行（2 秒手前）が消えた")
	}
}

// 同じ境目を、毎時の片づけの入り口（runUnsentCleanup）からも確かめる。
func TestStuckBoundaryOneHourViaLoop(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	just := e.stuckAt(t, "1 hour 1 millisecond")
	under := e.stuckAt(t, "59 minutes 58 seconds")
	// 2 秒後には 1 時間より古くなり、あとのテスト（TestStuckBoundaryBatch の数）に紛れこむので、終わったら消す。
	e.dropAfter(t, under)
	e.svc.runUnsentCleanup(context.Background())
	if e.exists(t, just) {
		t.Error("1 時間 + 1 ミリ秒の行が、毎時の片づけで残っている")
	}
	if !e.exists(t, under) {
		t.Error("1 時間より新しい行が、毎時の片づけで消えた")
	}
}

// 古い ready=true の行（1 時間 + 1 ミリ秒・23 時間）は、入れ終わらない行の片づけでは消えない。24 時間の片づけの対象でもない。
func TestStuckBoundaryReadyRowsStay(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	r1 := e.readyAt(t, "1 hour 1 millisecond")
	r23 := e.readyAt(t, "23 hours")
	if _, err := e.svc.CleanupStuckUploads(context.Background(), StuckUploadLifetime); err != nil {
		t.Fatal(err)
	}
	if !e.exists(t, r1) || !e.exists(t, r23) {
		t.Errorf("ready の行が、入れ終わらない行の片づけで消えた（1 時間 + 1ms: %v・23 時間: %v）", e.exists(t, r1), e.exists(t, r23))
	}
	e.svc.runUnsentCleanup(context.Background())
	if !e.exists(t, r1) || !e.exists(t, r23) {
		t.Errorf("ready の行が、毎時の片づけで消えた（24 時間より新しいのに。1 時間 + 1ms: %v・23 時間: %v）", e.exists(t, r1), e.exists(t, r23))
	}
}

// insertStuck は、own の行をもとに、入れ終わらない古い行を n 個足す（object_key は prefix + 番号）。
func (e atcEnv) insertStuck(t *testing.T, own int64, prefix string, n int) {
	t.Helper()
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM attachments WHERE starts_with(object_key, $1)`, prefix)
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE starts_with(object_key, $1)`, prefix)
	})
	if _, err := e.pool.Exec(context.Background(),
		`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready, created_at)
		 SELECT conversation_id, uploader_id, kind, content_type, size_bytes, $2 || g, file_name, width, height, false, created_at
		   FROM attachments, generate_series(1, $3::int) g WHERE id = $1`, own, prefix, n); err != nil {
		t.Fatal(err)
	}
}

func (e atcEnv) countPrefix(t *testing.T, prefix string) int {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE starts_with(object_key, $1)`, prefix)
}

// 500 個ちょうど：1 回の呼び出しで 500 個消え、2 回目は 0 個。501 個：1 回目 500・2 回目 1・3 回目 0。
func TestStuckBoundaryBatch(t *testing.T) {
	for _, tc := range []struct {
		name  string
		n     int
		calls []int
	}{
		{"499 個", 499, []int{499, 0}},
		{"500 個ちょうど", 500, []int{500, 0}},
		{"501 個", 501, []int{500, 1, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := atcNew(t, false)
			e.lockQueue(t)
			e.drainStuck(t)
			own := e.stuckAt(t, "2 hours")
			prefix := "stuck-b-" + tKey() + "-"
			// 自分の行（own）も 1 つ数える：足す数 = n - 1
			e.insertStuck(t, own, prefix, tc.n-1)
			for i, want := range tc.calls {
				got, err := e.svc.CleanupStuckUploads(context.Background(), StuckUploadLifetime)
				if err != nil {
					t.Fatal(err)
				}
				if got != want {
					t.Errorf("%d 回目：消した数 = %d、ほしいのは %d", i+1, got, want)
				}
			}
			if left := e.countPrefix(t, prefix); left != 0 || e.exists(t, own) {
				t.Errorf("全部消えていない（足した行の残り %d・自分の行が残っている %v）", left, e.exists(t, own))
			}
		})
	}
}

// 501 個を毎時の片づけの入り口（runUnsentCleanup）に任せると、繰り返して全部消える。
func TestStuckBoundaryBatchViaLoop(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	e.drainStuck(t)
	own := e.stuckAt(t, "2 hours")
	prefix := "stuck-l-" + tKey() + "-"
	e.insertStuck(t, own, prefix, 500) // own と合わせて 501 個
	e.svc.runUnsentCleanup(context.Background())
	if left := e.countPrefix(t, prefix); left != 0 || e.exists(t, own) {
		t.Errorf("毎時の片づけで全部消えていない（足した行の残り %d・自分の行が残っている %v）", left, e.exists(t, own))
	}
}

// CleanupStuckUploads が失敗したとき、runUnsentCleanup は無限に回らず、Warn を 1 つ書いて次の片づけ（送らなかった添付）へ進む。
// 失敗は、SQL を送る直前に DB へのつなぎを閉じて作る（DB を止めずに作る形。cleanup_stop_scene_test.go の cutTracer）。
func TestStuckCleanupFailureMovesOn(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	lg := testlog.Capture(t)
	scenes := cleanScenes()
	stuck, unsent := scenes[1], scenes[2]
	_ = stuck.setup(t, e)
	unsentDeleted := unsent.setup(t, e)
	tr := &cutTracer{match: stuck.match, mode: cutBreakConn}
	svc := tracedService(t, e, tr, e.store)
	done := make(chan struct{})
	go func() {
		svc.runUnsentCleanup(context.Background())
		close(done)
	}()
	select {
	case <-done:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("入れ終わらない行の片づけが失敗したあと、片づけが返らない（無限に回っている）")
	}
	tr.mu.Lock()
	hits := tr.hits
	tr.mu.Unlock()
	if hits != 1 {
		t.Errorf("失敗した SQL を送った回数 = %d、ほしいのは 1（失敗したら同じ文を繰り返さない）", hits)
	}
	if n := len(lg.Find(slog.LevelWarn, stuck.warnMsg)); n != 1 {
		t.Errorf("Warn「%s」= %d 件、ほしいのは 1 件\n%s", stuck.warnMsg, n, lg.Dump())
	}
	if !unsentDeleted() {
		t.Error("失敗のあと、次の片づけ（送らなかった添付）へ進んでいない")
	}
}
