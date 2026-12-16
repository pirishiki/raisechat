package message

import (
	"context"
	"errors"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// Q-287：入れ終わっていない（ready が false の）まま 1 時間たった、送っていない添付の行の片づけ（CleanupStuckUploads）。
// 根拠：要件定義書 Q-287、DB 設計書の attachments・5 章の「入れ終わらない添付の片づけと、ready にする 1 文が同時」・5.1 D4。

// stuckRow は、送っていない添付を 1 つ上げて、ready を false にし、created_at を minutes 分前にする（入れ終わらずに残った行の形）。
func (e atcEnv) stuckRow(t *testing.T, minutes int) (id int64, key string) {
	t.Helper()
	a := e.png(t, e.w.a)
	if _, err := e.pool.Exec(context.Background(),
		`UPDATE attachments SET ready = false, created_at = clock_timestamp() - make_interval(mins => $2) WHERE id = $1`, a.ID, minutes); err != nil {
		t.Fatal(err)
	}
	return a.ID, e.objKey(t, a.ID)
}

// a) message_id が空・ready=false・1 時間より前 → 消える。名前は消す待ち行列に入る。
func TestStuckUploadOldIsDeleted(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	id, key := e.stuckRow(t, 61)
	if _, err := e.svc.CleanupStuckUploads(context.Background(), StuckUploadLifetime); err != nil {
		t.Fatal(err)
	}
	if e.exists(t, id) {
		t.Error("1 時間より前の入れ終わらない行が残っている")
	}
	if !e.queued(t, key) {
		t.Error("名前が消す待ち行列に入っていない")
	}
}

// b) ready=false でも 1 時間より新しい → 残る。
func TestStuckUploadYoungStays(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	id, key := e.stuckRow(t, 59)
	if _, err := e.svc.CleanupStuckUploads(context.Background(), StuckUploadLifetime); err != nil {
		t.Fatal(err)
	}
	if !e.exists(t, id) || e.queued(t, key) {
		t.Errorf("1 時間より新しい行が消えた（行 %v・待ち行列 %v）", e.exists(t, id), e.queued(t, key))
	}
}

// c) ready=true（送っていない）で 1 時間より前・24 時間より新しい → 残る。
func TestStuckUploadReadyUnsentStays(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	a := e.png(t, e.w.a)
	e.age(t, a.ID, 5)
	key := e.objKey(t, a.ID)
	if _, err := e.svc.CleanupStuckUploads(context.Background(), StuckUploadLifetime); err != nil {
		t.Fatal(err)
	}
	if !e.exists(t, a.ID) || e.queued(t, key) {
		t.Error("ready の送っていない添付（5 時間前）が、入れ終わらない行の片づけで消えた（24 時間の片づけの対象）")
	}
}

// d) message_id が入っていて ready=false の古い行：起こりえない。DB の決まり CHECK (message_id IS NULL OR ready) があり、
// 送った行（message_id あり）を ready=false にしようとすると、DB が断る。断られること自体を確かめる。
func TestStuckUploadSentRowCannotBeNotReady(t *testing.T) {
	e := atcNew(t, false)
	a := e.png(t, e.w.a)
	e.send(t, e.w.a, "送った", a.ID)
	if _, err := e.pool.Exec(context.Background(), `UPDATE attachments SET ready = false WHERE id = $1`, a.ID); err == nil {
		t.Fatal("送った行を ready=false にできてしまった（起こりえない形が作れる）")
	}
}

// e) ほかの取引が FOR UPDATE で鍵を持っている古い行は、飛ばされて残る（SKIP LOCKED）。鍵が外れたら、次の回で消える。
func TestStuckUploadLockedRowSkipped(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	id, _ := e.stuckRow(t, 120)
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT 1 FROM attachments WHERE id = $1 FOR UPDATE`, id); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	// 鍵を待たずに返る（待つなら、見切りまで返らない）。
	done := make(chan error, 1)
	go func() { _, err := e.svc.CleanupStuckUploads(ctx, StuckUploadLifetime); done <- err }()
	select {
	case err := <-done:
		if err != nil {
			t.Error(err)
		}
	case <-testwait.After(): // 見切り（合否ではない）
		t.Error("鍵を持たれた行を待って、片づけが返りません")
	}
	if !e.exists(t, id) {
		t.Error("鍵を持たれている行が消えた")
	}
	_ = tx.Rollback(ctx)
	if _, err := e.svc.CleanupStuckUploads(ctx, StuckUploadLifetime); err != nil {
		t.Fatal(err)
	}
	if e.exists(t, id) {
		t.Error("鍵が外れたあとの回でも、消えない")
	}
}

// f) 片づけが先に行を消した → アップロードの ready にする段は「入れ終わる前に行が消えていた」：ErrNotFound（添付 404）。
// 置き場のファイルは、消えるか、消す待ち行列に残る。
func TestStuckUploadCleanupBeforeReady(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	var gotKey string
	var stepErr error
	e.store.BeforePut = func(key string) {
		gotKey = key
		// 入れている途中（行は確定済み・ready は false）に、行を 2 時間前にして、片づけを動かす。
		if _, err := e.pool.Exec(ctx, `UPDATE attachments SET created_at = clock_timestamp() - interval '2 hours' WHERE object_key = $1`, key); err != nil {
			stepErr = err
			return
		}
		n, err := e.svc.CleanupStuckUploads(ctx, StuckUploadLifetime)
		if err != nil || n < 1 {
			stepErr = errors.New("片づけが行を消せなかった")
		}
	}
	err := e.upErr(e.w.a, "p.png", atcPNG(5, 5))
	e.store.BeforePut = nil
	if stepErr != nil {
		t.Fatalf("途中の片づけ: %v", stepErr)
	}
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("err = %v、ほしいのは ErrNotFound（添付 404）", err)
	}
	if e.queued(t, gotKey) {
		e.mustDrainDeletions(t, ctx, gotKey)
	}
	if _, ok := e.store.Get(gotKey); ok && !e.queued(t, gotKey) {
		t.Errorf("置き場のファイル %s が残り、待ち行列にもない", gotKey)
	}
}

// g) 500 個をこえる古い行があっても、毎時の片づけ（公開の口がないので、CleanupStuckUploads を、消した数が 500 未満になるまで繰り返す形）で全部消える。
func TestStuckUploadOverBatchAllDeleted(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	prefix := "atc-stuck-" + tKey() + "-"
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM attachments WHERE starts_with(object_key, $1)`, prefix)
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE starts_with(object_key, $1)`, prefix)
	})
	own, _ := e.stuckRow(t, 120)
	total := 2*unsentCleanupBatch + 7
	if _, err := e.pool.Exec(ctx,
		`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready, created_at)
		 SELECT conversation_id, uploader_id, kind, content_type, size_bytes, $2 || g, file_name, width, height, false, created_at - interval '1 minute'
		   FROM attachments, generate_series(1, $3::int) g WHERE id = $1`, own, prefix, total); err != nil {
		t.Fatal(err)
	}
	for rounds := 0; rounds < 100; rounds++ {
		n, err := e.svc.CleanupStuckUploads(ctx, StuckUploadLifetime)
		if err != nil {
			t.Fatal(err)
		}
		if n < unsentCleanupBatch {
			break
		}
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE starts_with(object_key, $1)`, prefix); n != 0 {
		t.Errorf("古い行が %d 個残っている", n)
	}
	if e.exists(t, own) {
		t.Error("自分の古い行が残っている")
	}
}
