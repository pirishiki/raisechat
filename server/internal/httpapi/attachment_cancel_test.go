package httpapi

import (
	"bytes"
	"net/http"
	"testing"
)

// F-16「アップロードの失敗」：返事が届かずに画面があきらめたアップロードを、合言葉で取り消す（HTTP から）。
//   - アップロードは ?key= で合言葉を受ける（形が違えば 400）
//   - POST /api/attachment-uploads/{合言葉}/cancel はいつも 204。行が消える。そのあと同じ合言葉のアップロードは 404
//   - ログインしていなければ 401、形の違う合言葉は 400
func TestAttachHTTPUploadCancel(t *testing.T) {
	e := newAtxEnv(t)
	e.lockQueue(t)
	key := "h1-" + wsKey(t)
	cancel := func(c *http.Cookie, k string) int {
		return call(t, e.h, http.MethodPost, "/api/attachment-uploads/"+k+"/cancel", nil, c, nil).Code
	}

	rec := e.uploadReq(t, e.owner, e.cid, "a.png", bytes.NewReader(atxPNG(4, 4)), "&key="+key)
	if rec.Code != http.StatusCreated {
		t.Fatalf("合言葉つきのアップロード = %d（%s）", rec.Code, rec.Body.String())
	}
	a := atxDecodeAtt(t, rec)

	if s := cancel(nil, key); s != http.StatusUnauthorized {
		t.Errorf("ログインしていない取り消し = %d", s)
	}
	if e.count(t, `SELECT count(*) FROM attachments WHERE id = $1`, a.ID) != 1 {
		t.Fatal("ログインしていない取り消しで消えた")
	}
	for i := range 2 {
		if s := cancel(e.owner, key); s != http.StatusNoContent {
			t.Fatalf("取り消し %d 回目 = %d", i+1, s)
		}
	}
	if e.count(t, `SELECT count(*) FROM attachments WHERE id = $1`, a.ID) != 0 {
		t.Error("取り消したのに行が残っている")
	}

	// 取り消したあとに、同じ合言葉のアップロードが着いた（元のアップロードが遅れて着いた）。
	rec = e.uploadReq(t, e.owner, e.cid, "a.png", bytes.NewReader(atxPNG(4, 4)), "&key="+key)
	atxWantCode(t, "取り消したあとのアップロード", rec, http.StatusNotFound, codeNotFound)
	if e.count(t, `SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL`, e.ownerID) != 0 {
		t.Error("取り消したあとのアップロードで行が入った")
	}

	if s := cancel(e.owner, "short"); s != http.StatusBadRequest {
		t.Errorf("形の違う合言葉の取り消し = %d", s)
	}
	for _, extra := range []string{"&key=short", "&key=" + key + "&key=" + key} {
		rec = e.uploadReq(t, e.owner, e.cid, "b.png", bytes.NewReader(atxPNG(4, 4)), extra)
		atxWantCode(t, "形の違う合言葉のアップロード "+extra, rec, http.StatusBadRequest, codeBadRequest)
	}
}
