package message

import (
	"context"
	"fmt"
	"testing"
)

// 片づけのテストの手伝い（2026-12-14。パッケージをまとめて動かしたときだけ、添付の片づけのテストが落ちた揺れの直し）。
//
// 消す待ち行列（file_deletions）と送らなかった添付（attachments）は、DB 全体で 1 つ。ほかのパッケージのテストの行や、
// 前の回のテストの残りが、自分の行より古い順で先に並ぶ。片づけは 1 回に古い順で 100 個（送らなかった添付は 500 個）
// しか取らないので、1 回呼んだだけでは自分の行まで届かないことがある。
// 本番の片づけ（runFileDeletions・runUnsentCleanup）は残りがなくなるまで続けるので、テストも同じように続ける。
// 数を確かめるときは、DB 全体の数ではなく、自分で入れた行だけを数える（ほかのテストが同時に行を入れるため）。

// drainMaxRounds は、片づけを続ける回数の上限（終わらないときに、テストが止まり続けないため）。
const drainMaxRounds = 10000

// drainDeletions は、消す待ち行列を片づけ続ける。keys が全部待ち行列からなくなったら止める。
// keys がない・keys が残り続ける（期限の間・鍵を持たれている・置き場で消せない）ときは、取れる行がなくなるまで続ける
// （取った数が 1 回の上限より少なければ、待ち行列の終わり）。
// 同じ続きの中で置き場で消せなかった名前は、続きでは取らない（runFileDeletions と同じ）。消せた数の合計を返す。
func (e atcEnv) drainDeletions(ctx context.Context, keys ...string) (int, error) {
	var failed []string
	total := 0
	for range drainMaxRounds {
		n, claimed, f, err := e.svc.processFileDeletions(ctx, failed)
		total += n
		if err != nil {
			return total, err
		}
		failed = append(failed, f...)
		if claimed < fileDeletionBatch {
			return total, nil
		}
		if len(keys) > 0 {
			var left int
			if err := e.pool.QueryRow(ctx,
				`SELECT count(*) FROM file_deletions WHERE object_key = ANY($1)`, keys).Scan(&left); err != nil {
				return total, err
			}
			if left == 0 {
				return total, nil
			}
		}
	}
	return total, fmt.Errorf("消す待ち行列の片づけが、%d 回続けても終わりません", drainMaxRounds)
}

// waited は、待ち行列に入ってから 10 分たったことにする（どの名前も、入れてから 10 分は片づけが取らない。DB の変更 00019）。
func (e atcEnv) waited(t *testing.T, keys ...string) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(),
		`UPDATE file_deletions SET locked_until = clock_timestamp() - interval '1 second' WHERE object_key = ANY($1)`, keys); err != nil {
		t.Fatal(err)
	}
}

// mustDrainDeletions は drainDeletions の、失敗したらテストを止める形。
func (e atcEnv) mustDrainDeletions(t *testing.T, ctx context.Context, keys ...string) int {
	t.Helper()
	n, err := e.drainDeletions(ctx, keys...)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// drainUnsent は、送らなかった古い添付（UnsentLifetime より前）を片づけ続ける。ids の行が全部なくなったら止める。
// ids がない・残り続ける（送った・鍵を持たれている）ときは、消す行がなくなるまで続ける。消した数の合計を返す。
func (e atcEnv) drainUnsent(ctx context.Context, ids ...int64) (int, error) {
	total := 0
	for range drainMaxRounds {
		n, err := e.svc.CleanupUnsent(ctx, UnsentLifetime)
		total += n
		if err != nil {
			return total, err
		}
		if n < unsentCleanupBatch {
			return total, nil
		}
		if len(ids) > 0 {
			var left int
			if err := e.pool.QueryRow(ctx,
				`SELECT count(*) FROM attachments WHERE id = ANY($1)`, ids).Scan(&left); err != nil {
				return total, err
			}
			if left == 0 {
				return total, nil
			}
		}
	}
	return total, fmt.Errorf("送らなかった添付の片づけが、%d 回続けても終わりません", drainMaxRounds)
}

// mustDrainUnsent は drainUnsent の、失敗したらテストを止める形。
func (e atcEnv) mustDrainUnsent(t *testing.T, ctx context.Context, ids ...int64) int {
	t.Helper()
	n, err := e.drainUnsent(ctx, ids...)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// 古い行が、1 回に取る数の 2 倍、自分の行より前に並んでいても、片づけのテストが自分の行まで届く。
// （2026-12-14 に `go test ./...` で落ちた形。テスト用の DB には、前の回の送らなかった添付が 3,309 行たまっていた。）
func TestCleanupDrainReachesOwnRowsBehindBacklog(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	prefix := "atc-backlog-" + tKey() + "-"
	t.Cleanup(func() {
		c := context.Background()
		_, _ = e.pool.Exec(c, `DELETE FROM attachments WHERE starts_with(object_key, $1)`, prefix)
		_, _ = e.pool.Exec(c, `DELETE FROM file_deletions WHERE starts_with(object_key, $1)`, prefix)
	})

	// 送らなかった添付：自分の行（25 時間前）より 1 時間古い行を、1 回に消す数の 2 倍。
	own := e.png(t, e.w.a)
	e.age(t, own.ID, 25)
	if _, err := e.pool.Exec(ctx,
		`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready, created_at)
		 SELECT conversation_id, uploader_id, kind, content_type, size_bytes, $2 || 'a' || g, file_name, width, height, ready, created_at - interval '1 hour'
		   FROM attachments, generate_series(1, $3::int) g WHERE id = $1`, own.ID, prefix, 2*unsentCleanupBatch); err != nil {
		t.Fatal(err)
	}
	removed := e.mustDrainUnsent(t, ctx, own.ID)
	if e.exists(t, own.ID) {
		t.Errorf("古い行のうしろの、自分の送らなかった添付が消えない（消した数 %d）", removed)
	}

	// 消す待ち行列：自分の名前より古い名前を、1 回に取る数の 2 倍（上の片づけで入った名前もある）。
	if _, err := e.pool.Exec(ctx,
		`INSERT INTO file_deletions (object_key, created_at, locked_until)
		 SELECT $1 || 'q' || g, clock_timestamp() - interval '1 day', NULL FROM generate_series(1, $2::int) g`, prefix, 2*fileDeletionBatch); err != nil {
		t.Fatal(err)
	}
	// 上の片づけで入った名前は、入れてから 10 分待つ。もうたったことにする。
	if _, err := e.pool.Exec(ctx, `UPDATE file_deletions SET locked_until = NULL WHERE starts_with(object_key, $1)`, prefix); err != nil {
		t.Fatal(err)
	}
	key := "atc-own-" + tKey()
	atcQueueRaw(t, e, key)
	e.mustDrainDeletions(t, ctx, key)
	if e.queued(t, key) {
		t.Error("古い名前のうしろの、自分の名前が待ち行列から消えない")
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE starts_with(object_key, $1)`, prefix); n != 0 {
		t.Errorf("前に並んだ名前が %d 個残っている（続けて片づけていない）", n)
	}
}
