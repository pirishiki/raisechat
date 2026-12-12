package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

// 未読（かたまり 12）の受け口のテスト。
// 根拠は設計書だけ：機能定義書の F-41・2.1「すぐ届く仕組み」の read、DB 設計書の「未読の出し方（F-41）」、
// 要件定義書の Q-64・Q-152〜Q-162。作りのプログラム（httpapi/unread.go）の書き方には合わせていない。
//
// newMemEnv・memP・newPerson・kick・leave・mustInvite・join・thxMain・thxMustReply・thxRepliesPath・dmtMustStart・dmtMustSend・
// call・wsCount・wsExec・wsWantError・decodeError・itoa・msgPath は、同じパッケージの既存のテストのもの。
// このファイルで足す名前は、ほかと重ならないよう unx で始める。

type unxConv struct {
	ConversationID int64  `json:"conversation_id"`
	Kind           string `json:"kind"`
	Count          int    `json:"count"`
	ReadSeq        int64  `json:"read_seq"`
	LastSeq        int64  `json:"last_seq"`
}

type unxWS struct {
	WorkspaceID   int64     `json:"workspace_id"`
	Conversations []unxConv `json:"conversations"`
}

type unxBody struct {
	Workspaces []unxWS `json:"workspaces"`
}

func unxGetRaw(t *testing.T, e memEnv, p memP) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, "/api/unread", nil, p.c, nil)
}

func unxGet(t *testing.T, e memEnv, p memP) unxBody {
	t.Helper()
	rec := unxGetRaw(t, e, p)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/unread = %d（%s）", rec.Code, rec.Body.String())
	}
	var b unxBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b
}

func (b unxBody) conv(conv int64) (unxConv, bool) {
	for _, ws := range b.Workspaces {
		for _, c := range ws.Conversations {
			if c.ConversationID == conv {
				return c, true
			}
		}
	}
	return unxConv{}, false
}

func (b unxBody) ws(id int64) (unxWS, bool) {
	for _, ws := range b.Workspaces {
		if ws.WorkspaceID == id {
			return ws, true
		}
	}
	return unxWS{}, false
}

// unxWantCount は、その人のその会話の未読の数を確かめる（0 なら、返事に入っていないこと）。
func unxWantCount(t *testing.T, label string, e memEnv, p memP, conv int64, want int) unxConv {
	t.Helper()
	c, ok := unxGet(t, e, p).conv(conv)
	switch {
	case want == 0 && ok:
		t.Errorf("%s: 未読 0 のはずが、返事に入っている: %+v", label, c)
	case want > 0 && (!ok || c.Count != want):
		t.Errorf("%s: 数 = %d（入っている %v）、ほしいのは %d", label, c.Count, ok, want)
	}
	return c
}

func unxPostRead(t *testing.T, e memEnv, p memP, conv int64, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.convPath(conv, "read"), body, p.c, nil)
}

// unxMustRead は、既読にして（200）、返った read_seq を返す。
func unxMustRead(t *testing.T, e memEnv, p memP, conv, seq int64) int64 {
	t.Helper()
	rec := unxPostRead(t, e, p, conv, map[string]any{"seq": seq})
	if rec.Code != http.StatusOK {
		t.Fatalf("既読 seq=%d = %d（%s）", seq, rec.Code, rec.Body.String())
	}
	var b struct {
		ReadSeq *int64 `json:"read_seq"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.ReadSeq == nil {
		t.Fatalf("既読の返事 = %s（%v）、read_seq がありません", rec.Body.String(), err)
	}
	return *b.ReadSeq
}

// =====================================================================
// 場面 1・8：返事の形。未読のないワークスペースも conversations が [] で返る。DM は kind が dm、チャンネルは channel
// =====================================================================
func TestUnreadHTTPShape(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	p := e.newPerson(t, "active")

	// 未読がない：ワークスペースは返り、conversations は null ではなく []。
	rec := unxGetRaw(t, e, p)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/unread = %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"conversations":[]`) {
		t.Errorf("返事 = %s、未読のないワークスペースは conversations が [] のはず", rec.Body.String())
	}
	if _, ok := unxGet(t, e, p).ws(e.wid); !ok {
		t.Errorf("入っているワークスペースが返事に入っていない")
	}
	wantNoStore := rec.Header().Get("Cache-Control")
	if wantNoStore != "no-store" {
		t.Errorf("Cache-Control = %q、ほしいのは no-store", wantNoStore)
	}

	// チャンネル 1 つ・DM 1 つ。
	m := thxMain(t, e, owner, e.pub, "チャンネル 1")
	thxMain(t, e, owner, e.pub, "チャンネル 2")
	dm := dmtMustStart(t, e, owner, p.id)
	dmtMustSend(t, e, owner, dm, "DM 1")

	b := unxGet(t, e, p)
	ch, ok := b.conv(e.pub)
	if !ok || ch.Kind != "channel" || ch.Count != 2 || ch.ReadSeq != 0 || ch.LastSeq != 2 {
		t.Errorf("チャンネル = %+v（%v）、ほしいのは kind channel・数 2・read_seq 0・last_seq 2", ch, ok)
	}
	d, ok := b.conv(dm)
	if !ok || d.Kind != "dm" || d.Count != 1 || d.LastSeq != 1 {
		t.Errorf("DM = %+v（%v）、ほしいのは kind dm・数 1・last_seq 1", d, ok)
	}
	// 自分で書いたものは、数えない。
	if _, ok := unxGet(t, e, owner).conv(e.pub); ok {
		t.Errorf("自分が書いたものだけのチャンネルが、オーナーの返事に入っている")
	}
	// 消したものは数えない。
	rec = edxDelete(t, e, owner, e.pub, m.ID)
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	unxWantCount(t, "1 通消した", e, p, e.pub, 1)
}

// =====================================================================
// 場面 4・5：入っていないチャンネル・削除されたチャンネルは返さない。キックされた・やめたワークスペースは返さない
// =====================================================================
func TestUnreadHTTPNotJoinedAndGone(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	member := e.newPerson(t, "active")
	// 全員のチャンネルにだけ入っている人（pub・priv には入っていない）。
	c, id := e.addMember(t)
	light := memP{c: c, id: id}

	thxMain(t, e, owner, e.pub, "公開")
	thxMain(t, e, owner, e.priv, "非公開")
	thxMain(t, e, owner, e.cid, "全員")
	unxWantCount(t, "入っているパブリック", e, member, e.pub, 1)
	unxWantCount(t, "入っているプライベート", e, member, e.priv, 1)
	unxWantCount(t, "入っていないパブリック（のぞけても数えない）", e, light, e.pub, 0)
	unxWantCount(t, "入っていないプライベート", e, light, e.priv, 0)
	unxWantCount(t, "全員のチャンネル", e, light, e.cid, 1)

	// 削除されたチャンネル。
	if rec := e.act(t, e.c, e.pub, "delete", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("チャンネルの削除 = %d", rec.Code)
	}
	unxWantCount(t, "削除されたチャンネル", e, member, e.pub, 0)

	// キック・やめる：ワークスペースごと返さない。
	// （pub は削除したので、人の用意で pub に入れない。新しいワークスペースで行う）
	e = e.fresh(t)
	owner = e.ownerP()
	for _, state := range []string{"kicked", "left"} {
		p := e.newPerson(t, "active")
		thxMain(t, e, owner, e.priv, "もう 1 通 "+state)
		if _, ok := unxGet(t, e, p).ws(e.wid); !ok {
			t.Fatalf("%s の前なのにワークスペースが返事にない", state)
		}
		var rec *httptest.ResponseRecorder
		if state == "kicked" {
			rec = e.kick(t, owner, p.id)
		} else {
			rec = e.leave(t, p)
		}
		if rec.Code != http.StatusOK {
			t.Fatalf("%s = %d（%s）", state, rec.Code, rec.Body.String())
		}
		got := unxGet(t, e, p)
		if _, ok := got.ws(e.wid); ok {
			t.Errorf("%s のあとも、ワークスペースが返事に入っている", state)
		}
		if _, ok := got.conv(e.priv); ok {
			t.Errorf("%s のあとも、チャンネルが返事に入っている", state)
		}
	}
}

// 場面 5（入り直し）：招待リンクで入り直しても、全員のチャンネルは、入る前のメッセージを未読にしない（Q-64）。
func TestUnreadHTTPRejoinGeneralNotUnread(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	p := e.newPerson(t, "active")
	thxMain(t, e, owner, e.cid, "キックの前")
	if rec := e.kick(t, owner, p.id); rec.Code != http.StatusOK {
		t.Fatalf("キック = %d", rec.Code)
	}
	thxMain(t, e, owner, e.cid, "いない間 1")
	thxMain(t, e, owner, e.cid, "いない間 2")
	token := e.mustInvite(t, owner)
	if rec := e.join(t, p, token); rec.Code >= 300 {
		t.Fatalf("入り直し = %d（%s）", rec.Code, rec.Body.String())
	}
	if _, ok := unxGet(t, e, p).ws(e.wid); !ok {
		t.Fatal("入り直したのに、ワークスペースが返事にない")
	}
	unxWantCount(t, "入り直した全員のチャンネル（入る前のメッセージ）", e, p, e.cid, 0)
	thxMain(t, e, owner, e.cid, "入り直したあと")
	c := unxWantCount(t, "入り直したあとの 1 通", e, p, e.cid, 1)
	if c.ReadSeq != 3 {
		t.Errorf("read_seq = %d、ほしいのは 3（入ったときの last_seq）", c.ReadSeq)
	}
}

// =====================================================================
// 場面 3（HTTP）：スレッドの返信
// =====================================================================
func TestUnreadHTTPThread(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	parent := thxMain(t, e, a, e.pub, "a の親")
	thxMustReply(t, e, b, e.pub, parent.ID, "b の返信")
	unxWantCount(t, "関わっていないオーナー（親だけ）", e, owner, e.pub, 1)
	unxWantCount(t, "親を書いた a", e, a, e.pub, 1)
	mine := thxMustReply(t, e, owner, e.pub, parent.ID, "オーナーの返信")
	unxMustRead(t, e, owner, e.pub, 3)
	thxMustReply(t, e, b, e.pub, parent.ID, "b の返信 2")
	unxWantCount(t, "返信したことがあるオーナー", e, owner, e.pub, 1)
	if rec := edxDelete(t, e, owner, e.pub, mine.ID); rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("返信の削除 = %d", rec.Code)
	}
	unxWantCount(t, "返信を消したあとも", e, owner, e.pub, 1)
}

// =====================================================================
// 場面 7：100 件で止まる
// =====================================================================
func TestUnreadHTTPStopsAt100(t *testing.T) {
	e := newMemEnv(t)
	p := e.newPerson(t, "active")
	// 本流のメッセージを SQL で 101 件入れる（HTTP で 101 回送らない）。通し番号は会話の last_seq と合わせる。
	wsExec(t, e.chnEnv, `INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256)
		SELECT $1, g, $2, 'm' || g, 'k' || lpad(g::text, 20, '0'), decode(repeat('00', 32), 'hex') FROM generate_series(1, 101) AS g`, e.pub, e.uid)
	wsExec(t, e.chnEnv, `UPDATE conversations SET last_seq = 101 WHERE id = $1`, e.pub)
	c := unxWantCount(t, "101 件", e, p, e.pub, 100)
	if c.LastSeq != 101 {
		t.Errorf("last_seq = %d、ほしいのは 101", c.LastSeq)
	}
}

// =====================================================================
// 場面 9：POST read の返事（200 と read_seq）：戻らない・last_seq に抑える・0 も受ける
// =====================================================================
func TestReadHTTPValues(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a := e.newPerson(t, "active")
	for i := 0; i < 3; i++ {
		thxMain(t, e, a, e.pub, "m"+strconv.Itoa(i))
	}
	for _, s := range []struct{ send, want int64 }{{0, 0}, {2, 2}, {1, 2}, {2, 2}, {0, 2}, {99, 3}, {99, 3}} {
		if got := unxMustRead(t, e, owner, e.pub, s.send); got != s.want {
			t.Errorf("seq=%d の read_seq = %d、ほしいのは %d", s.send, got, s.want)
		}
	}
	unxWantCount(t, "読んだあと", e, owner, e.pub, 0)
	unxWantCount(t, "a は書いた側なので 0", e, a, e.pub, 0)
}

// =====================================================================
// 場面 10：POST read を断る場面は、同じ会話へのメッセージの読み込み（GET）と同じ状態の番号・code・message。
// 入っていないパブリックは 204（のぞいている人にエラーを出さない）で、メンバーの行を作らない
// =====================================================================
func TestReadHTTPRefusalsMatchMessageRead(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	thxMain(t, e, owner, e.priv, "非公開")
	thxMain(t, e, owner, e.pub, "公開")

	light := func() memP { c, id := e.addMember(t); return memP{c: c, id: id} }()
	kicked := e.newPerson(t, "kicked")
	left := e.newPerson(t, "left")
	outsider := e.newPerson(t, "none")
	other := e.fresh(t)

	// 削除されたチャンネル（メンバーには 410 channel_deleted）。
	gone := e.mustCreate(t, "消す", false).ID
	thxMain(t, e, owner, gone, "消える前")
	member := e.newPerson(t, "active")
	if rec := e.act(t, e.c, gone, "delete", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("削除 = %d", rec.Code)
	}

	cases := []struct {
		name string
		p    memP
		conv int64
		path func(conv int64) string
	}{
		{"読めないプライベート", light, e.priv, nil},
		{"ない会話", member, 987654321, nil},
		{"ほかのワークスペースの会話", member, other.pub, nil},
		{"削除されたチャンネル（メンバー）", member, gone, nil},
		{"削除されたチャンネル（オーナー）", owner, gone, nil},
		{"キックされた人", kicked, e.pub, nil},
		{"やめた人", left, e.pub, nil},
		{"ワークスペースにいない人", outsider, e.pub, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			get := call(t, e.h, http.MethodGet, msgPath(e.wid, c.conv, ""), nil, c.p.c, nil)
			if get.Code < 400 {
				t.Fatalf("前提：メッセージの読み込みは断られるはず。ステータス %d", get.Code)
			}
			for _, seq := range []any{1, 0} {
				rec := unxPostRead(t, e, c.p, c.conv, map[string]any{"seq": seq})
				if rec.Code != get.Code {
					t.Errorf("seq=%v: ステータス = %d、ほしいのは読み込みと同じ %d（%s）", seq, rec.Code, get.Code, rec.Body.String())
					continue
				}
				want, got := decodeError(t, get), decodeError(t, rec)
				if got.Code != want.Code || got.Message != want.Message {
					t.Errorf("seq=%v: code・message = %q・%q、ほしいのは読み込みと同じ %q・%q", seq, got.Code, got.Message, want.Code, want.Message)
				}
			}
		})
	}
	// 削除は 410 channel_deleted のはず（設計の確認）。
	wsWantError(t, unxPostRead(t, e, member, gone, map[string]any{"seq": 1}), http.StatusGone, "channel_deleted")

	// 入っていないパブリック：204・本文なし・行を作らない。のぞくこと（GET）は 200。
	if get := e.read(t, light.c, e.pub); get.Code != http.StatusOK {
		t.Fatalf("入っていないパブリックを読む = %d", get.Code)
	}
	rec := unxPostRead(t, e, light, e.pub, map[string]any{"seq": 1})
	if rec.Code != http.StatusNoContent || rec.Body.Len() != 0 {
		t.Errorf("入っていないパブリックの既読 = %d（%q）、ほしいのは 204・本文なし", rec.Code, rec.Body.String())
	}
	if n := e.rows(t, e.pub, light.id); n != 0 {
		t.Errorf("のぞいただけなのに、メンバーの行が %d 行できた", n)
	}
}

// =====================================================================
// 場面 12：すぐ届く知らせ read
//
// | 出来事                       | 本人の線 2 本 | ほかの人の線 | 本人の別のワークスペース等 |
// | 既読が進んだ                 | 両方に届く     | 届かない      |  |
// | 同じ番号をもう 1 回（変わらず）| 届かない       | 届かない      |  |
// | 小さい番号（戻さない）         | 届かない       | 届かない      |  |
// | 入っていないパブリック（204）  | 届かない       | 届かない      |  |
// | 本文の形が違う（400）          | 届かない       | 届かない      |  |
// =====================================================================
func TestReadHTTPNotifiesOwnLinesOnly(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a := e.newPerson(t, "active")
	lc, lid := e.addMember(t)
	light := memP{c: lc, id: lid}
	for i := 0; i < 3; i++ {
		thxMain(t, e, a, e.pub, "m"+strconv.Itoa(i))
	}
	// 送った知らせが線に混ざらないよう、送ったあとでつなぐ。
	own1 := e.connect(t, owner.c, "")
	own2 := e.connect(t, owner.c, "")
	other := e.connect(t, a.c, "")
	lightLine := e.connect(t, light.c, "")

	unxMustRead(t, e, owner, e.pub, 2)
	for i, line := range []*rtClient{own1, own2} {
		ev := line.next(t, "read")
		if ev.WorkspaceID != e.wid || ev.ConversationID != e.pub || ev.Seq != 2 {
			t.Errorf("本人の線 %d: 知らせ = %+v、ほしいのは workspace %d・会話 %d・seq 2", i+1, ev, e.wid, e.pub)
		}
	}
	other.expectNone(t, "ほかの人の線")
	lightLine.expectNone(t, "ほかの人の線（入っていない人）")

	// 変わらなかった：同じ番号・小さい番号。
	unxMustRead(t, e, owner, e.pub, 2)
	unxMustRead(t, e, owner, e.pub, 1)
	own1.expectNone(t, "同じ番号・小さい番号（本人の線 1）")
	own2.expectNone(t, "同じ番号・小さい番号（本人の線 2）")

	// 入っていない会話（204）・形が違う本文（400）・ない会話（404）でも、知らせは出ない。
	unxPostRead(t, e, light, e.pub, map[string]any{"seq": 3})
	unxPostRead(t, e, owner, e.pub, "{}")
	unxPostRead(t, e, owner, 987654321, map[string]any{"seq": 1})
	for name, line := range map[string]*rtClient{"本人の線 1": own1, "本人の線 2": own2, "入っていない人の線": lightLine, "ほかの人の線": other} {
		line.expectNone(t, "断られた呼び出しのあと（"+name+"）")
	}

	// 進めば、また届く（last_seq に抑えた番号で）。
	unxMustRead(t, e, owner, e.pub, 50)
	for i, line := range []*rtClient{own1, own2} {
		if ev := line.next(t, "read"); ev.Seq != 3 || ev.ConversationID != e.pub {
			t.Errorf("本人の線 %d: 知らせ = %+v、ほしいのは seq 3（last_seq に抑えた番号）", i+1, ev)
		}
	}
	other.expectNone(t, "2 回目のあと、ほかの人の線")
}

// =====================================================================
// 場面 13（HTTP）：メッセージの読み込みの返事の last_seq・read_seq
//
// | 読み方                | last_seq                       | read_seq |
// | 開いたとき（何も付けない）| 会話の一番新しい番号（返信も入る）| 入っている会話だけ。今の「どこまで読んだか」 |
// | ?after=・?before=      | 同じ                           | 付かない |
// | ?changed_after=       | 同じ                           | 付かない |
// | スレッドの読み込み      | 同じ                           | 付かない |
// =====================================================================
type unxPage struct {
	LastSeq *int64 `json:"last_seq"`
	ReadSeq *int64 `json:"read_seq"`
}

func unxPageOf(t *testing.T, rec *httptest.ResponseRecorder, label string) unxPage {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("%s = %d（%s）", label, rec.Code, rec.Body.String())
	}
	var p unxPage
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	if p.LastSeq == nil {
		t.Fatalf("%s: last_seq がありません（%s）", label, rec.Body.String())
	}
	return p
}

func TestReadHTTPPagesCarryLastSeqAndReadSeq(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a := e.newPerson(t, "active")
	light := func() memP { c, id := e.addMember(t); return memP{c: c, id: id} }()

	m1 := thxMain(t, e, a, e.pub, "1")
	thxMain(t, e, a, e.pub, "2")
	thxMain(t, e, a, e.pub, "3")
	thxMustReply(t, e, owner, e.pub, m1.ID, "返信（seq 4）")

	dbLast := func() int64 {
		return int64(wsCount(t, e.pool, `SELECT last_seq FROM conversations WHERE id = $1`, e.pub))
	}
	check := func(label string, wantLast int64, wantRead *int64) {
		t.Helper()
		if got := dbLast(); got != wantLast {
			t.Fatalf("%s: 前提の last_seq = %d、ほしいのは %d", label, got, wantLast)
		}
		open := unxPageOf(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, owner.c, nil), label+"・開いたとき")
		if *open.LastSeq != wantLast {
			t.Errorf("%s・開いたとき: last_seq = %d、ほしいのは %d", label, *open.LastSeq, wantLast)
		}
		switch {
		case wantRead == nil && open.ReadSeq != nil:
			t.Errorf("%s・開いたとき: read_seq = %d、付かないはず", label, *open.ReadSeq)
		case wantRead != nil && (open.ReadSeq == nil || *open.ReadSeq != *wantRead):
			t.Errorf("%s・開いたとき: read_seq = %v、ほしいのは %d", label, open.ReadSeq, *wantRead)
		}
		for name, q := range map[string]string{"after": "after=1", "before": "before=3", "changed_after": "changed_after=0"} {
			p := unxPageOf(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, q), nil, owner.c, nil), label+"・"+name)
			if *p.LastSeq != wantLast {
				t.Errorf("%s・%s: last_seq = %d、ほしいのは %d", label, name, *p.LastSeq, wantLast)
			}
			if p.ReadSeq != nil {
				t.Errorf("%s・%s: read_seq = %d が付いている（開いたときだけのはず）", label, name, *p.ReadSeq)
			}
		}
		for name, q := range map[string]string{"スレッド": "", "スレッド after": "after=0"} {
			th := unxPageOf(t, call(t, e.h, http.MethodGet, thxRepliesPath(e, e.pub, m1.ID, q), nil, owner.c, nil), label+"・"+name)
			if *th.LastSeq != wantLast {
				t.Errorf("%s・%s: last_seq = %d、ほしいのは %d", label, name, *th.LastSeq, wantLast)
			}
			if th.ReadSeq != nil {
				t.Errorf("%s・%s: read_seq が付いている", label, name)
			}
		}
	}
	zero, two := int64(0), int64(2)
	check("返信まで入れて 4", 4, &zero)
	unxMustRead(t, e, owner, e.pub, 2)
	check("2 まで読んだ", 4, &two)
	thxMustReply(t, e, a, e.pub, m1.ID, "返信（seq 5）")
	check("返信がもう 1 つ", 5, &two)

	// 入っていない人：last_seq は付くが、read_seq は付かない。
	open := unxPageOf(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, light.c, nil), "入っていない人")
	if *open.LastSeq != 5 || open.ReadSeq != nil {
		t.Errorf("入っていない人: last_seq %d・read_seq %v、ほしいのは 5・付かない", *open.LastSeq, open.ReadSeq)
	}
}

// =====================================================================
// 場面 14：ログインしていない GET /api/unread・POST read は 401。本文の形が違う POST read は 400
// =====================================================================
func TestUnreadHTTPUnauthenticatedAndBadBody(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	thxMain(t, e, owner, e.pub, "1")

	if rec := call(t, e.h, http.MethodGet, "/api/unread", nil, nil, nil); rec.Code != http.StatusUnauthorized {
		t.Errorf("ログインなしの GET /api/unread = %d、ほしいのは 401", rec.Code)
	}
	if rec := call(t, e.h, http.MethodPost, e.convPath(e.pub, "read"), map[string]any{"seq": 1}, nil, nil); rec.Code != http.StatusUnauthorized {
		t.Errorf("ログインなしの POST read = %d、ほしいのは 401", rec.Code)
	}
	// 札があっても形が違えば 400（code は bad_request の仲間。ここではステータスと、成功の形でないことを見る）。
	bad := map[string]any{
		"seq なし":      "{}",
		"seq が負":      `{"seq":-1}`,
		"seq が文字":     `{"seq":"3"}`,
		"seq が小数":     `{"seq":1.5}`,
		"seq が null":  `{"seq":null}`,
		"配列":          `[1]`,
		"JSON でない":    `abc`,
		"空の本文":        ``,
		"seq が大きすぎる数": `{"seq":99999999999999999999}`,
	}
	for name, body := range bad {
		rec := unxPostRead(t, e, owner, e.pub, body)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s: ステータス = %d、ほしいのは 400（%s）", name, rec.Code, rec.Body.String())
		}
	}
	// 形が違う呼び出しは、何も変えない。
	if n := wsCount(t, e.pool, `SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.pub, e.uid); n != 0 {
		t.Errorf("断った呼び出しのあと、last_read_seq = %d、ほしいのは 0", n)
	}
}
