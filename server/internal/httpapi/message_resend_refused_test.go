package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
)

// 届いていた文の送り直しが、抜けた・外されたなどで断られるとき（L-139）の返事のテスト。
// 決まり：断りの種類は今のまま。同じ送信がもう届いていれば、断りに「届いている」の印（delivered: true）を付ける。
// 届いたあとに消されていれば「消されている」の印（deleted: true）も付ける。
// 表は docs/matrix-late-answers.md の「サーバー」。テストの名前の終わり（V1/S1 など）は、その表のマス。

// lateRefused は、断りの返事の中身。
type lateRefused struct {
	Code      string `json:"code"`
	Delivered *bool  `json:"delivered"`
	Deleted   *bool  `json:"deleted"`
	Message   any    `json:"message"`
}

// lateMark は、断りに付くはずの印。
type lateMark int

const (
	markNone    lateMark = iota // 印なし
	markArrived                 // 届いている
	markDeleted                 // 届いたあとに消された
)

func lateWant(t *testing.T, rec *httptest.ResponseRecorder, status int, code string, mark lateMark) {
	t.Helper()
	var got lateRefused
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("返事が JSON ではありません: %v（%s）", err, rec.Body.String())
	}
	if rec.Code != status || got.Code != code {
		t.Fatalf("返事 = %d %q、ほしいのは %d %q（%s）", rec.Code, got.Code, status, code, rec.Body.String())
	}
	is := func(b *bool) bool { return b != nil && *b }
	if is(got.Delivered) != (mark != markNone) || is(got.Deleted) != (mark == markDeleted) {
		t.Errorf("印（届いている・消されている）= %v・%v、ほしいのは %d（%s）", is(got.Delivered), is(got.Deleted), mark, rec.Body.String())
	}
	// 当てはまらない印は、項目ごと付けない。文の中身も番号も返さない（守5）。
	keys := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &keys)
	allowed := map[string]bool{"code": true, "message": true, "delivered": mark != markNone, "deleted": mark == markDeleted}
	for k := range keys {
		if !allowed[k] {
			t.Errorf("返事に、いらない項目 %q がある（%s）", k, rec.Body.String())
		}
	}
	if _, ok := got.Message.(string); !ok {
		t.Errorf("message が文ではない（%s）", rec.Body.String())
	}
}

func lateSend(t *testing.T, e memEnv, p memP, conv int64, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, ""), body, p.c, nil)
}

func lateBody(t *testing.T, text string, parentID int64) map[string]any {
	t.Helper()
	b := map[string]any{"body": text, "client_key": wsKey(t)}
	if parentID != 0 {
		b["parent_id"] = parentID
	}
	return b
}

// lateArrive は、送って（201）、入った行の番号を返す。
func lateArrive(t *testing.T, e memEnv, p memP, conv int64, body map[string]any) int64 {
	t.Helper()
	if rec := lateSend(t, e, p, conv, body); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	var id int64
	if err := e.pool.QueryRow(t.Context(), `SELECT id FROM messages WHERE user_id = $1 AND client_key = $2`, p.id, body["client_key"]).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// 出て行き方 × 届いたか × 場所。
func TestResendRefusedMark(t *testing.T) {
	e := newMemEnvNoLimits(t)
	other := e.newPerson(t, "active")
	type way struct {
		name   string
		conv   int64
		out    func(t *testing.T, p memP)
		status int
		code   string
	}
	leave := func(conv int64) func(*testing.T, memP) {
		return func(t *testing.T, p memP) {
			edxNoContent(t, e.act(t, p.c, conv, "leave", nil), "チャンネルを抜ける")
		}
	}
	ways := []way{
		{"V1", e.pub, leave(e.pub), http.StatusForbidden, "not_joined"},
		{"V2", e.priv, leave(e.priv), http.StatusNotFound, "not_found"},
		{"V3", e.pub, func(t *testing.T, p memP) {
			memWant(t, e.kick(t, e.ownerP(), p.id), "キック", http.StatusOK, "", "")
		}, http.StatusNotFound, "not_found"},
		{"V4", e.pub, func(t *testing.T, p memP) { memWant(t, e.leave(t, p), "やめる", http.StatusOK, "", "") }, http.StatusNotFound, "not_found"},
	}
	states := []struct {
		name string
		mark lateMark
		// arrive は、送り直しの前に起きたこと。again は、送り直す中身。
		run func(t *testing.T, p memP, conv, parent int64) (again map[string]any)
	}{
		{"S1", markArrived, func(t *testing.T, p memP, conv, parent int64) map[string]any {
			b := lateBody(t, "届いた文", parent)
			lateArrive(t, e, p, conv, b)
			return b
		}},
		{"S2", markDeleted, func(t *testing.T, p memP, conv, parent int64) map[string]any {
			b := lateBody(t, "消される文", parent)
			edxNoContent(t, edxDelete(t, e, p, conv, lateArrive(t, e, p, conv, b)), "削除")
			return b
		}},
		{"S3", markNone, func(t *testing.T, _ memP, _, parent int64) map[string]any {
			return lateBody(t, "届いていない文", parent)
		}},
		{"S4", markArrived, func(t *testing.T, p memP, conv, parent int64) map[string]any {
			b := lateBody(t, "直される文", parent)
			id := lateArrive(t, e, p, conv, b)
			var base int64
			if err := e.pool.QueryRow(t.Context(), `SELECT change_seq FROM messages WHERE id = $1`, id).Scan(&base); err != nil {
				t.Fatal(err)
			}
			edxOK(t, edxEditBase(t, e, p, conv, id, "直した文", base), true)
			return b
		}},
		{"S5", markNone, func(t *testing.T, p memP, conv, parent int64) map[string]any {
			b := lateBody(t, "前の文", parent)
			lateArrive(t, e, p, conv, b)
			return map[string]any{"body": "ちがう文", "client_key": b["client_key"], "parent_id": b["parent_id"]}
		}},
		{"S6", markNone, func(t *testing.T, p memP, conv, parent int64) map[string]any {
			b := lateBody(t, "添付のちがう文", parent)
			lateArrive(t, e, p, conv, b)
			return map[string]any{"body": b["body"], "client_key": b["client_key"], "parent_id": b["parent_id"], "attachment_ids": []int64{999999}}
		}},
		{"S7", markArrived, func(t *testing.T, p memP, conv, parent int64) map[string]any {
			at := atxEnv{h: e.h, pool: e.pool, wid: e.wid}
			a1, a2 := at.mustUpload(t, p.c, conv, "a.png", atxPNG(3, 3)).ID, at.mustUpload(t, p.c, conv, "b.png", atxPNG(4, 4)).ID
			b := lateBody(t, "添付つきの文", parent)
			b["attachment_ids"] = []int64{a1, a2}
			lateArrive(t, e, p, conv, b)
			// 並びがちがっても、組が同じなら同じ送信。
			b["attachment_ids"] = []int64{a2, a1}
			return b
		}},
	}
	for _, place := range []string{"m", "t"} {
		for _, w := range ways {
			parent := int64(0)
			if place == "t" {
				parent = edxSend(t, e, other, w.conv, "親").ID
			}
			for _, s := range states {
				t.Run(place+"-"+w.name+"/"+s.name, func(t *testing.T) {
					p := e.newPerson(t, "active")
					again := s.run(t, p, w.conv, parent)
					w.out(t, p)
					lateWant(t, lateSend(t, e, p, w.conv, again), w.status, w.code, s.mark)
				})
			}
		}
	}
}

func TestResendRefusedMarkRows(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	quit := func(t *testing.T, p memP, conv int64) {
		t.Helper()
		edxNoContent(t, e.act(t, p.c, conv, "leave", nil), "チャンネルを抜ける")
	}
	rows := func(t *testing.T, p memP, key any) (n int) {
		t.Helper()
		if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM messages WHERE user_id = $1 AND client_key = $2`, p.id, key).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	t.Run("W1", func(t *testing.T) { // 前の送信と返信先がちがう：同じ送信ではないので、印なし
		p := e.newPerson(t, "active")
		b := lateBody(t, "本流の文", 0)
		lateArrive(t, e, p, e.pub, b)
		b["parent_id"] = edxSend(t, e, owner, e.pub, "親").ID
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markNone)
	})
	t.Run("W2", func(t *testing.T) { // 返信も親も消えたあとに抜けた：届いていた送信なので、印あり
		p := e.newPerson(t, "active")
		parent := edxSend(t, e, owner, e.pub, "親").ID
		b := lateBody(t, "返信", parent)
		id := lateArrive(t, e, p, e.pub, b)
		edxNoContent(t, edxDelete(t, e, p, e.pub, id), "返信の削除")
		edxNoContent(t, edxDelete(t, e, owner, e.pub, parent), "親の削除")
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markDeleted)
	})
	t.Run("W3", func(t *testing.T) { // 同じ合言葉を、別の会話で使っていた：印なし
		p := e.newPerson(t, "active")
		b := lateBody(t, "別の会話の文", 0)
		lateArrive(t, e, p, e.priv, b)
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markNone)
	})
	t.Run("W4", func(t *testing.T) { // 同じ合言葉を使ったのが、ほかの人：印なし（ほかの人の送信のことは教えない）
		p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
		b := lateBody(t, "ほかの人の文", 0)
		lateArrive(t, e, q, e.pub, b)
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markNone)
	})
	t.Run("W5", func(t *testing.T) { // 入り直してから送り直す：前の文を返す。1 つのまま
		p := e.newPerson(t, "active")
		b := lateBody(t, "入り直した人の文", 0)
		lateArrive(t, e, p, e.pub, b)
		quit(t, p, e.pub)
		if rec := e.act(t, p.c, e.pub, "join", nil); rec.Code != http.StatusOK {
			t.Fatalf("参加 = %d", rec.Code)
		}
		if rec := lateSend(t, e, p, e.pub, b); rec.Code != http.StatusOK {
			t.Errorf("送り直し = %d、ほしいのは 200（%s）", rec.Code, rec.Body.String())
		}
		if n := rows(t, p, b["client_key"]); n != 1 {
			t.Errorf("行の数 = %d、ほしいのは 1", n)
		}
	})
	t.Run("W6", func(t *testing.T) { // チャンネルが削除された：行ごと消えるので、印なし
		p := e.newPerson(t, "active")
		conv := e.mustCreate(t, "消える", false).ID
		if rec := e.act(t, p.c, conv, "join", nil); rec.Code != http.StatusOK {
			t.Fatalf("参加 = %d", rec.Code)
		}
		b := lateBody(t, "消えるチャンネルの文", 0)
		lateArrive(t, e, p, conv, b)
		edxNoContent(t, e.act(t, e.c, conv, "delete", nil), "チャンネルの削除")
		lateWant(t, lateSend(t, e, p, conv, b), http.StatusGone, "channel_deleted", markNone)
		if n := rows(t, p, b["client_key"]); n != 0 {
			t.Errorf("行の数 = %d、ほしいのは 0", n)
		}
	})
	t.Run("W7", func(t *testing.T) { // DM：自分も相手もやめた。自分がいない断り（404）が先で、印あり
		p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
		rec := call(t, e.h, http.MethodPost, e.base()+"/dms", map[string]any{"user_id": q.id}, p.c, expectHeader(p.id))
		if rec.Code != http.StatusOK && rec.Code != http.StatusCreated {
			t.Fatalf("DM = %d（%s）", rec.Code, rec.Body.String())
		}
		var dm int64
		if err := e.pool.QueryRow(t.Context(), `SELECT id FROM conversations WHERE kind = 'dm' AND workspace_id = $1 AND $2 IN (dm_user_a, dm_user_b) AND $3 IN (dm_user_a, dm_user_b)`, e.wid, p.id, q.id).Scan(&dm); err != nil {
			t.Fatal(err)
		}
		b := lateBody(t, "DM の文", 0)
		lateArrive(t, e, p, dm, b)
		memWant(t, e.leave(t, q), "相手がやめる", http.StatusOK, "", "")
		// 相手だけがいない：届いていた文なので、断らずに前の文を返す（今までどおり）。
		if rec := lateSend(t, e, p, dm, b); rec.Code != http.StatusOK {
			t.Errorf("相手がいない DM への送り直し = %d、ほしいのは 200", rec.Code)
		}
		memWant(t, e.leave(t, p), "自分もやめる", http.StatusOK, "", "")
		lateWant(t, lateSend(t, e, p, dm, b), http.StatusNotFound, "not_found", markArrived)
	})
	t.Run("W8", func(t *testing.T) { // 入り口の確かめを通ったあと、会話の行の鍵を待つ間に、外されたのが確定する：印あり
		p := e.newPerson(t, "active")
		b := lateBody(t, "待つ間に外される", 0)
		lateArrive(t, e, p, e.pub, b)
		h := edxNewHolder(t, `WITH c AS (SELECT id FROM conversations WHERE id = $1 FOR UPDATE)
			DELETE FROM conversation_members WHERE conversation_id = (SELECT id FROM c) AND user_id = $2`, e.pub, p.id)
		ch := h.start(t, "送り直し", func() *httptest.ResponseRecorder { return lateSend(t, e, p, e.pub, b) })
		h.commit(t)
		lateWant(t, edxRecv(t, "送り直し", ch), http.StatusForbidden, "not_joined", markArrived)
	})
	t.Run("W9", func(t *testing.T) { // メンバーの行の鍵を待つ間に、キックが確定する：印あり
		p := e.newPerson(t, "active")
		b := lateBody(t, "待つ間にキックされる", 0)
		lateArrive(t, e, p, e.pub, b)
		h := edxNewHolder(t, `UPDATE workspace_members SET status = 'kicked', kicked_at = now() WHERE workspace_id = $1 AND user_id = $2`, e.wid, p.id)
		ch := h.start(t, "送り直し", func() *httptest.ResponseRecorder { return lateSend(t, e, p, e.pub, b) })
		h.commit(t)
		lateWant(t, edxRecv(t, "送り直し", ch), http.StatusNotFound, "not_found", markArrived)
	})
	t.Run("W10", func(t *testing.T) { // 1 回目がまだ終わらないうちに抜けて送り直す：1 回目が入ったなら印あり、入らなかったなら印なし
		for range 12 {
			p := e.newPerson(t, "active")
			b := lateBody(t, "重なる送信", 0)
			first := make(chan *httptest.ResponseRecorder, 1)
			go func() { first <- lateSend(t, e, p, e.pub, b) }()
			quit(t, p, e.pub)
			again := lateSend(t, e, p, e.pub, b)
			<-first
			mark := markNone
			if rows(t, p, b["client_key"]) == 1 {
				mark = markArrived
			}
			lateWant(t, again, http.StatusForbidden, "not_joined", mark)
		}
	})

	// 1 回目が入るのと、抜ける・外されるのが、送り直しが鍵を待つ間に、まとめて確定する。
	// 断る前（入り口）に合言葉を見る作りだと、まだ何もないと見えて、印を付けそこねる。
	const insert = `INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256, sent_attachment_ids)
		SELECT id, last_seq, $2, $3::text, $4, sha256(convert_to($3::text, 'UTF8')), '{}' FROM c RETURNING 1`
	t.Run("W11", func(t *testing.T) { // 抜ける・外す
		p := e.newPerson(t, "active")
		b := lateBody(t, "同じ瞬間に入る文", 0)
		h := edxNewHolder(t, `WITH c AS (UPDATE conversations SET last_seq = last_seq + 1 WHERE id = $1 RETURNING id, last_seq), i AS (`+insert+`)
			DELETE FROM conversation_members WHERE conversation_id = (SELECT id FROM c) AND user_id = $2 AND EXISTS (SELECT 1 FROM i)`,
			e.pub, p.id, b["body"], b["client_key"])
		ch := h.start(t, "送り直し", func() *httptest.ResponseRecorder { return lateSend(t, e, p, e.pub, b) })
		h.commit(t)
		lateWant(t, edxRecv(t, "送り直し", ch), http.StatusForbidden, "not_joined", markArrived)
	})
	t.Run("W12", func(t *testing.T) { // キック
		p := e.newPerson(t, "active")
		b := lateBody(t, "同じ瞬間に入る文", 0)
		h := edxNewHolder(t, `WITH m AS (UPDATE workspace_members SET status = 'kicked', kicked_at = now() WHERE workspace_id = $5 AND user_id = $2 RETURNING 1),
			c AS (UPDATE conversations SET last_seq = last_seq + 1 WHERE id = $1 AND EXISTS (SELECT 1 FROM m) RETURNING id, last_seq) `+insert,
			e.pub, p.id, b["body"], b["client_key"], e.wid)
		ch := h.start(t, "送り直し", func() *httptest.ResponseRecorder { return lateSend(t, e, p, e.pub, b) })
		h.commit(t)
		lateWant(t, edxRecv(t, "送り直し", ch), http.StatusNotFound, "not_found", markArrived)
	})
	t.Run("W13", func(t *testing.T) { // 消された文と、返信先がちがう：同じ送信ではないので、印なし
		p := e.newPerson(t, "active")
		b := lateBody(t, "消された本流の文", 0)
		edxNoContent(t, edxDelete(t, e, p, e.pub, lateArrive(t, e, p, e.pub, b)), "削除")
		b["parent_id"] = edxSend(t, e, owner, e.pub, "親").ID
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markNone)
	})
	t.Run("W14", func(t *testing.T) { // 消された文と、会話がちがう：印なし
		p := e.newPerson(t, "active")
		b := lateBody(t, "別の会話で消された文", 0)
		edxNoContent(t, edxDelete(t, e, p, e.priv, lateArrive(t, e, p, e.priv, b)), "削除")
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markNone)
	})
	t.Run("W15", func(t *testing.T) { // 1 回目は入れたまま（前後の空白・CRLF つき）、送り直しは整えた文：同じ送信
		p := e.newPerson(t, "active")
		b := lateBody(t, "  1 行目\r\n2 行目 😀\n ", 0)
		lateArrive(t, e, p, e.pub, b)
		b["body"] = "1 行目\n2 行目 😀"
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markArrived)
	})
	t.Run("W17", func(t *testing.T) { // 添付の数は同じで、中身がちがう：別の送信なので印なし
		p := e.newPerson(t, "active")
		at := atxEnv{h: e.h, pool: e.pool, wid: e.wid}
		a1, a2 := at.mustUpload(t, p.c, e.pub, "a.png", atxPNG(3, 3)).ID, at.mustUpload(t, p.c, e.pub, "b.png", atxPNG(4, 4)).ID
		b := lateBody(t, "添付が 1 つの文", 0)
		b["attachment_ids"] = []int64{a1}
		lateArrive(t, e, p, e.pub, b)
		b["attachment_ids"] = []int64{a2}
		quit(t, p, e.pub)
		lateWant(t, lateSend(t, e, p, e.pub, b), http.StatusForbidden, "not_joined", markNone)
	})
}

// lateFailTracer は、on の間、前の送信を読む文（合言葉で探す）だけを失敗させる。
type lateFailTracer struct {
	on   atomic.Bool
	hits atomic.Int32
}

func (l *lateFailTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if !l.on.Load() || !strings.HasPrefix(strings.TrimSpace(data.SQL), "SELECT id, conversation_id, COALESCE(parent_id, 0)") {
		return ctx
	}
	l.hits.Add(1)
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	return stopped
}

func (*lateFailTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// W16：断ると決めたあとの、届いたかの確かめの読みが失敗した：印のない断りにせず、500 にする（画面は、薄い文と合言葉を残す）。
func TestResendRefusedMarkReadFails(t *testing.T) {
	tracer := &lateFailTracer{}
	e := memEnv{chnEnv: chnEnv{newRTEnvWith(t, testServerConfig{tracer: tracer})}}.fresh(t)
	for _, c := range []struct {
		name string
		conv int64
	}{{"W16", e.pub}, {"W16-priv", e.priv}} {
		t.Run(c.name, func(t *testing.T) {
			p := e.newPerson(t, "active")
			b := lateBody(t, "届いた文", 0)
			lateArrive(t, e, p, c.conv, b)
			edxNoContent(t, e.act(t, p.c, c.conv, "leave", nil), "チャンネルを抜ける")
			before := tracer.hits.Load()
			tracer.on.Store(true)
			rec := lateSend(t, e, p, c.conv, b)
			tracer.on.Store(false)
			if tracer.hits.Load() == before {
				t.Fatal("確かめの読みが動いていない（失敗させられていない）")
			}
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("返事 = %d（%s）、ほしいのは 500", rec.Code, rec.Body.String())
			}
		})
	}
}
