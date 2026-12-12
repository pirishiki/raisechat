package message

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"testing"
)

// F-16「アップロードの失敗」（Q-195 の続き）：サーバーは受け取ったのに、返事だけが画面に届かなかったとき、
// 画面は合言葉（UploadKey）で取り消しを頼む。見えない添付が「送っていない 30 個」の 1 つを 24 時間ふさがないこと。
//
// 場面：
//   U1 受け取り終わったあとに取り消す → 行が消え、ファイルの名前が消す待ち行列に入る
//   U2 取り消しが元のアップロードより先に着く → あとから着いたアップロードは断り、行もファイルも作らない
//   U3 置き場に入れている途中に取り消しが着く → 入れ終わっても行は戻らず、置き場からも消す
//   U4 ほかの人の同じ合言葉・もう送った添付・合言葉のない添付には何もしない。2 回頼まれても失敗にしない
//   U5 形の違う合言葉は、アップロードも取り消しも断る
//   U6 24 時間たった取り消しの記録は、片づけで消える

func (e atcEnv) upKey(user int64, key string) (Attachment, error) {
	return e.svc.Upload(context.Background(), user, e.w.wsID, e.w.convID, UploadInput{
		FileName: "k.png", Body: bytes.NewReader(atcPNG(6, 4)), UploadKey: key,
	})
}

func (e atcEnv) unsentOf(t *testing.T, user int64) int {
	t.Helper()
	var n int
	if err := e.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL`, user).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestUploadCancelAfterUpload(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	key := "u1-" + tKey()
	a, err := e.upKey(e.w.a, key)
	if err != nil {
		t.Fatal(err)
	}
	obj := e.objKey(t, a.ID)

	if err := e.svc.CancelUpload(ctx, e.w.a, key); err != nil {
		t.Fatalf("U1 取り消し: %v", err)
	}
	if e.exists(t, a.ID) {
		t.Error("U1 行が残っている（30 個の枠をふさぐ）")
	}
	if !e.queued(t, obj) {
		t.Error("U1 ファイルの名前が消す待ち行列にない")
	}
	if n := e.unsentOf(t, e.w.a); n != 0 {
		t.Errorf("U1 送っていない数 = %d", n)
	}
}

func TestUploadCancelBeforeUpload(t *testing.T) {
	e := atcNew(t, false)
	ctx := context.Background()
	key := "u2-" + tKey()
	if err := e.svc.CancelUpload(ctx, e.w.a, key); err != nil {
		t.Fatalf("U2 取り消し: %v", err)
	}
	puts := 0
	e.store.BeforePut = func(string) { puts++ }

	_, err := e.upKey(e.w.a, key)
	if !errors.Is(err, ErrUploadCancelled) {
		t.Fatalf("U2 取り消したあとのアップロード = %v、want ErrUploadCancelled", err)
	}
	if n := e.unsentOf(t, e.w.a); n != 0 {
		t.Errorf("U2 行が入った（%d）", n)
	}
	if puts != 0 {
		t.Errorf("U2 置き場に入れた（%d 回）", puts)
	}
	// 別の合言葉なら、ふつうに入る（取り消しはその合言葉だけ）。
	if _, err := e.upKey(e.w.a, "u2b-"+tKey()); err != nil {
		t.Errorf("U2 別の合言葉 = %v", err)
	}
}

func TestUploadCancelDuringPut(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	key := "u3-" + tKey()
	var putKey string
	e.store.BeforePut = func(objKey string) {
		putKey = objKey
		// 行は確定し、置き場に入れる直前。ここで画面の取り消しが着く。
		if err := e.svc.CancelUpload(ctx, e.w.a, key); err != nil {
			t.Errorf("U3 取り消し: %v", err)
		}
	}

	_, err := e.upKey(e.w.a, key)
	if err == nil {
		t.Fatal("U3 取り消されたのに成功を返した")
	}
	if n := e.unsentOf(t, e.w.a); n != 0 {
		t.Errorf("U3 行が残っている（%d）", n)
	}
	if !slices.Contains(e.store.Removed, putKey) && !e.queued(t, putKey) {
		t.Error("U3 入れたファイルが置き場から消えず、待ち行列にもない")
	}
}

func TestUploadCancelLeavesOthers(t *testing.T) {
	e := atcNew(t, false)
	ctx := context.Background()
	key := "u4-" + tKey()
	// 同じ合言葉を、2 人がそれぞれ使った（合言葉は人ごと）。
	mine, err := e.upKey(e.w.a, key)
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := e.upKey(e.w.b, key)
	if err != nil {
		t.Fatal(err)
	}
	// 送った添付（合言葉つき）。
	sentKey := "u4s-" + tKey()
	sentAtt, err := e.upKey(e.w.a, sentKey)
	if err != nil {
		t.Fatal(err)
	}
	e.send(t, e.w.a, "送った", sentAtt.ID)
	plain := e.png(t, e.w.a)

	for i := range 2 {
		if err := e.svc.CancelUpload(ctx, e.w.a, key); err != nil {
			t.Fatalf("U4 取り消し %d 回目: %v", i+1, err)
		}
	}
	if err := e.svc.CancelUpload(ctx, e.w.a, sentKey); err != nil {
		t.Fatalf("U4 送った添付の合言葉の取り消し: %v", err)
	}
	if e.exists(t, mine.ID) {
		t.Error("U4 自分の添付が残っている")
	}
	if !e.exists(t, theirs.ID) {
		t.Error("U4 ほかの人の、同じ合言葉の添付が消えた")
	}
	if !e.exists(t, sentAtt.ID) || e.msgOf(t, sentAtt.ID) == nil {
		t.Error("U4 送った添付が消えた・外れた")
	}
	if !e.exists(t, plain.ID) {
		t.Error("U4 合言葉のない添付が消えた")
	}
}

func TestUploadCancelBadKey(t *testing.T) {
	e := atcNew(t, false)
	for _, key := range []string{"short", "has space in the key!!", string(bytes.Repeat([]byte("a"), 65))} {
		if err := e.svc.CancelUpload(context.Background(), e.w.a, key); !errors.Is(err, ErrBadAttachmentInput) {
			t.Errorf("U5 取り消し %q = %v", key, err)
		}
		if _, err := e.upKey(e.w.a, key); !errors.Is(err, ErrBadAttachmentInput) {
			t.Errorf("U5 アップロード %q = %v", key, err)
		}
	}
	if n := e.unsentOf(t, e.w.a); n != 0 {
		t.Errorf("U5 行が入った（%d）", n)
	}
}

func TestUploadCancelCleanup(t *testing.T) {
	e := atcNew(t, false)
	ctx := context.Background()
	oldKey, newKey := "u6o-"+tKey(), "u6n-"+tKey()
	for _, k := range []string{oldKey, newKey} {
		if err := e.svc.CancelUpload(ctx, e.w.a, k); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.pool.Exec(ctx,
		`UPDATE upload_cancels SET created_at = clock_timestamp() - interval '25 hours' WHERE uploader_id = $1 AND upload_key = $2`,
		e.w.a, oldKey); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.CleanupUploadCancels(ctx, UnsentLifetime); err != nil {
		t.Fatal(err)
	}
	var keys []string
	rows, err := e.pool.Query(ctx, `SELECT upload_key FROM upload_cancels WHERE uploader_id = $1 ORDER BY upload_key`, e.w.a)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			t.Fatal(err)
		}
		keys = append(keys, k)
	}
	if len(keys) != 1 || keys[0] != newKey {
		t.Errorf("U6 残った記録 = %v、want [%s]", keys, newKey)
	}
}
