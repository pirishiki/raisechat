package httpapi

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 検索の結果の読み直し（Q-252・F-19「結果の読み直し」。GET /api/workspaces/{id}/messages?ids=…）の受け口のテスト。
// 根拠は設計書だけ：機能定義書 F-19（範囲・出さないもの・結果・結果の読み直し）・C-02・2.2、要件定義書 Q-252・Q-218、
// 呼び出しの形の約束（refresh16-contract.md）。
// 作った側のプログラム（search.go の読み直しの部分など）は読まずに書いている。作りに合わせて直さないこと。
//
// テストの決まり：表を空にせず、テストごとに重ならないワークスペース・ユーザー（newMemEnv）を作る。
// 見えない文字・NUL・壊れた文字は、ソースに直接書かず、エスケープ（%00・%FF など）で書く。
// 場面の番号（R01 など）は、テストの依頼で決めた番号。足した場面は R12 から。
//
// search_test.go の srchMember・srchSendN・srchAttach・srchTok・srchMust2xx・srchMsg* の文、
// 既存のテストの newMemEnv・memP・edxSend・edxEditBase・edxOK・edxDelete・edxNoContent・thxMustReply・thxRead・
// dmtMustStart・mnSend・mnLogin・rxxAdd・wsExec・wsNoStore・call・decodeError・memWant・rawMessages は、そのまま使う。
// このファイルで足す名前は、ほかと重ならないよう srf で始める。

// --- 返事の形（約束どおり） ---

type srfMsg struct {
	ID          int64             `json:"id"`
	Body        string            `json:"body"`
	Deleted     bool              `json:"deleted"`
	ParentID    *int64            `json:"parent_id"`
	EditedAt    *string           `json:"edited_at"`
	Attachments []json.RawMessage `json:"attachments"`
}

type srfHit struct {
	Conversation srchConvJSON `json:"conversation"`
	Message      srfMsg       `json:"message"`
}

type srfResp struct {
	Results []srfHit `json:"results"`
}

func (r srfResp) ids() []int64 {
	out := make([]int64, 0, len(r.Results))
	for _, h := range r.Results {
		out = append(out, h.Message.ID)
	}
	return out
}

// --- 呼び出し ---

// srfIDs は、ids=1,2,3 の形のクエリ（番号を「,」でつなぐ）。
func srfIDs(ids ...int64) string {
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		parts = append(parts, itoa(id))
	}
	return "ids=" + strings.Join(parts, ",")
}

// srfGet は、読み直しを呼ぶ。rawQuery は、すでに URL 用に直した文字（空なら、クエリなし）。
func srfGet(t *testing.T, e memEnv, p memP, rawQuery string) *httptest.ResponseRecorder {
	t.Helper()
	path := e.base() + "/messages"
	if rawQuery != "" {
		path += "?" + rawQuery
	}
	return call(t, e.h, http.MethodGet, path, nil, p.c, nil)
}

// srfDecode は、200 の返事を読む。results が null でなく []、no-store、
// 検索のページ送りの has_more・cursor は付かないことも確かめる。メッセージの中身は、番号ごとの生のキーの組でも返す。
func srfDecode(t *testing.T, rec *httptest.ResponseRecorder) (srfResp, map[int64]map[string]json.RawMessage) {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("読み直しのステータス = %d、ほしいのは 200（中身: %s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "読み直しの返事")
	body := rec.Body.String()
	if !strings.Contains(body, `"results":[`) {
		t.Fatalf("読み直しの返事に results の配列（null でなく []）がありません: %s", body)
	}
	for _, key := range []string{`"has_more"`, `"cursor"`} {
		if strings.Contains(body, key) {
			t.Errorf("読み直しの返事に %s が付いています（付かない約束）: %s", key, body)
		}
	}
	var r srfResp
	if err := json.Unmarshal(rec.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	var raw struct {
		Results []struct {
			Message map[string]json.RawMessage `json:"message"`
		} `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	byID := map[int64]map[string]json.RawMessage{}
	for _, h := range raw.Results {
		var id int64
		if err := json.Unmarshal(h.Message["id"], &id); err != nil {
			t.Fatal(err)
		}
		byID[id] = h.Message
	}
	return r, byID
}

// srfOK は、番号を送って、200 の返事を読む。
func srfOK(t *testing.T, e memEnv, p memP, ids ...int64) srfResp {
	t.Helper()
	r, _ := srfDecode(t, srfGet(t, e, p, srfIDs(ids...)))
	return r
}

// srfWantIDs は、結果のメッセージの番号が、want と同じ並びかを確かめる（並びも込み）。
func srfWantIDs(t *testing.T, label string, got srfResp, want ...int64) {
	t.Helper()
	g := got.ids()
	if len(g) != len(want) {
		t.Errorf("%s: 結果 = %v、ほしいのは %v", label, g, want)
		return
	}
	for i := range g {
		if g[i] != want[i] {
			t.Errorf("%s: 結果 = %v、ほしいのは %v", label, g, want)
			return
		}
	}
}

func srfSetName(t *testing.T, e memEnv, p memP, name string) {
	t.Helper()
	wsExec(t, e.chnEnv, `UPDATE users SET display_name = $1 WHERE id = $2`, name, p.id)
}

func srfJoin(t *testing.T, e memEnv, p memP, conv int64) {
	t.Helper()
	if rec := e.act(t, p.c, conv, "join", nil); rec.Code != http.StatusOK {
		t.Fatalf("参加のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
}

func srfInvite(t *testing.T, e memEnv, conv int64, p memP) {
	t.Helper()
	if rec := e.act(t, e.c, conv, "members", map[string]any{"user_id": p.id}); rec.Code != http.StatusOK {
		t.Fatalf("招待のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
}

// srfByID は、結果を、メッセージの番号で引ける表にする。
func srfByID(r srfResp) map[int64]srfHit {
	out := map[int64]srfHit{}
	for _, h := range r.Results {
		out[h.Message.ID] = h
	}
	return out
}

// =====================================================================
// R01・R02 読める会話・返す順
// =====================================================================

type srfPlaced struct {
	id   int64
	body string
	conv srchConvJSON
}

// R01：読める会話（入っているチャンネル・入っていないパブリック・抜けたパブリック・入っているプライベート・
// 自分の DM・相手がやめた DM・相手がキックされた DM）のメッセージと、スレッドの返信が返る。
// 会話の id・kind・name・is_private が正しい。DM の name は相手の今の表示名（変えたあとも今の名前）。
func TestSearchRefreshR01ReadableConversations(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	v := e.newPerson(t, "active") // pub・priv に入っている
	p1 := e.newPerson(t, "active")
	p2 := e.newPerson(t, "active")
	srfSetName(t, e, o, "花子")
	srfSetName(t, e, v, "太郎")
	srfSetName(t, e, p1, "次郎")
	srfSetName(t, e, p2, "三郎")
	tok := srchTok(t)

	pub2 := e.mustCreate(t, "pubtwo", false).ID // v は入っていない
	pub3 := e.mustCreate(t, "pubthree", false).ID
	srfJoin(t, e, v, pub3)

	var placed []srfPlaced
	send := func(p memP, conv int64, name string, want srchConvJSON) int64 {
		body := tok + " " + name
		m := edxSend(t, e, p, conv, body)
		placed = append(placed, srfPlaced{m.ID, body, want})
		return m.ID
	}
	chGeneral := srchConvJSON{ID: e.cid, Kind: "channel", Name: "general"}
	chPub := srchConvJSON{ID: e.pub, Kind: "channel", Name: "pub"}
	chPriv := srchConvJSON{ID: e.priv, Kind: "channel", Name: "priv", IsPrivate: true}
	chPub2 := srchConvJSON{ID: pub2, Kind: "channel", Name: "pubtwo"}
	chPub3 := srchConvJSON{ID: pub3, Kind: "channel", Name: "pubthree"}

	send(o, e.cid, "全員のチャンネル", chGeneral)
	parent := send(o, e.pub, "入っているパブリック", chPub)
	send(o, e.priv, "入っているプライベート", chPriv)
	send(o, pub2, "入っていないパブリック", chPub2)
	send(o, pub3, "抜ける前", chPub3)
	srchMust2xx(t, e.act(t, v.c, pub3, "leave", nil), "パブリックから抜ける")
	send(o, pub3, "抜けたあと", chPub3) // 抜けたパブリックも読める
	// スレッドの返信（会話は親と同じ）。
	reply := thxMustReply(t, e, o, e.pub, parent, tok+" スレッドの返信")
	placed = append(placed, srfPlaced{reply.ID, tok + " スレッドの返信", chPub})

	dmO := dmtMustStart(t, e, v, o.id)
	dm1 := dmtMustStart(t, e, v, p1.id)
	dm2 := dmtMustStart(t, e, v, p2.id)
	dmOConv := func(name string) srchConvJSON { return srchConvJSON{ID: dmO, Kind: "dm", Name: name} }
	dm1Conv := func(name string) srchConvJSON { return srchConvJSON{ID: dm1, Kind: "dm", Name: name} }
	dm2Conv := func(name string) srchConvJSON { return srchConvJSON{ID: dm2, Kind: "dm", Name: name} }
	dmFromO := send(o, dmO, "自分の DM（相手から）", dmOConv("花子"))
	send(v, dmO, "自分の DM（自分から）", dmOConv("花子"))
	send(p1, dm1, "やめる前の相手", dm1Conv("次郎"))
	send(p2, dm2, "キックされる前の相手", dm2Conv("三郎"))
	send(v, dm1, "やめる前の自分", dm1Conv("次郎"))
	send(v, dm2, "キックされる前の自分", dm2Conv("三郎"))
	srchMust2xx(t, e.leave(t, p1), "相手がやめる")
	srchMust2xx(t, e.kick(t, o, p2.id), "相手がキックされる")

	all := make([]int64, 0, len(placed))
	for _, pl := range placed {
		all = append(all, pl.id)
	}
	check := func(label string, names map[int64]string) {
		t.Helper()
		got := srfOK(t, e, v, all...)
		srfWantIDs(t, label, got, all...)
		by := srfByID(got)
		for _, pl := range placed {
			h, ok := by[pl.id]
			if !ok {
				continue
			}
			want := pl.conv
			if n, ok := names[want.ID]; ok {
				want.Name = n
			}
			if h.Conversation != want {
				t.Errorf("%s: メッセージ %d の会話 = %+v、ほしいのは %+v", label, pl.id, h.Conversation, want)
			}
			if h.Message.Body != pl.body || h.Message.Deleted {
				t.Errorf("%s: メッセージ %d の本文 = %q・deleted = %v、ほしいのは %q・false", label, pl.id, h.Message.Body, h.Message.Deleted, pl.body)
			}
			if h.Message.ID == reply.ID && (h.Message.ParentID == nil || *h.Message.ParentID != parent) {
				t.Errorf("%s: 返信の parent_id = %v、ほしいのは %d", label, h.Message.ParentID, parent)
			}
		}
	}
	check("読める会話の全部", nil)

	// 表示名を変えたら、DM の名前は今の表示名（相手がやめた・キックされた DM も）。
	srfSetName(t, e, o, "花子改")
	srfSetName(t, e, p1, "次郎改")
	srfSetName(t, e, p2, "三郎改")
	check("表示名を変えたあと", map[int64]string{dmO: "花子改", dm1: "次郎改", dm2: "三郎改"})

	// 相手から見た DM の名前は、自分（v）の今の表示名。
	gotO := srfByID(srfOK(t, e, o, dmFromO))
	for _, h := range gotO {
		if h.Conversation.Kind != "dm" || h.Conversation.Name != "太郎" || h.Conversation.IsPrivate {
			t.Errorf("相手から見た DM の会話 = %+v、name は自分の表示名 太郎・is_private は false のはず", h.Conversation)
		}
	}
	if len(gotO) != 1 {
		t.Errorf("相手から見た DM の結果の数 = %d、1 のはず", len(gotO))
	}
}

// R02：返す順は、送った ids の順（新しい順・古い順を混ぜて送っても、送った順）。会話をまたいでも同じ。
func TestSearchRefreshR02OrderFollowsRequest(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	v := e.newPerson(t, "active")
	tok := srchTok(t)
	inPub := srchSendN(t, e, o, e.pub, tok, 5)
	inGeneral := srchSendN(t, e, o, e.cid, tok, 3)
	dm := dmtMustStart(t, e, v, o.id)
	inDM := srchSendN(t, e, o, dm, tok, 2)
	parent := inPub[0]
	reply := thxMustReply(t, e, o, e.pub, parent, tok+" 返信").ID
	// 送った順（古い順）に、会話をまたいで混ぜる：番号は古い順にならんでいる。
	all := []int64{}
	all = append(all, inPub...)
	all = append(all, inGeneral...)
	all = append(all, inDM...)
	all = append(all, reply)

	srfWantIDs(t, "古い順", srfOK(t, e, v, all...), all...)
	rev := srchRev(all)
	srfWantIDs(t, "新しい順", srfOK(t, e, v, rev...), rev...)
	// 決まった乱数で、何通りか混ぜる（毎回同じ並びになるよう、種を固定する）。
	rng := rand.New(rand.NewSource(20261214))
	for i := 0; i < 8; i++ {
		mixed := append([]int64{}, all...)
		rng.Shuffle(len(mixed), func(a, b int) { mixed[a], mixed[b] = mixed[b], mixed[a] })
		srfWantIDs(t, fmt.Sprintf("混ぜた並び %d", i+1), srfOK(t, e, v, mixed...), mixed...)
	}
	// 1 件だけ・同じ会話の中で新しいものを先に。
	srfWantIDs(t, "1 件", srfOK(t, e, v, inPub[2]), inPub[2])
	srfWantIDs(t, "新しいものが先", srfOK(t, e, v, inPub[4], inPub[0]), inPub[4], inPub[0])
}

// =====================================================================
// R03 消されたメッセージ
// =====================================================================

// R03：消されたメッセージ：deleted が true・本文が空・添付が空で返る。返信の残る消された親も同じ。
func TestSearchRefreshR03DeletedMessages(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	v := e.newPerson(t, "active")
	tok := srchTok(t)

	alive := edxSend(t, e, o, e.pub, tok+" 残る")
	gone := edxSend(t, e, o, e.pub, tok+" 消える（添付つき）")
	srchAttach(t, e, e.pub, gone.ID, o.id, "gone.png")
	parent := edxSend(t, e, o, e.pub, tok+" 返信の残る親（添付つき）")
	srchAttach(t, e, e.pub, parent.ID, o.id, "parent.png")
	reply := thxMustReply(t, e, o, e.pub, parent.ID, tok+" 残る返信")
	goneReply := thxMustReply(t, e, o, e.pub, parent.ID, tok+" 消える返信")
	dm := dmtMustStart(t, e, v, o.id)
	goneDM := edxSend(t, e, o, dm, tok+" 消える DM")

	// 消す前：本文も添付もある（比べる元）。
	before := srfByID(srfOK(t, e, v, gone.ID, parent.ID))
	if before[gone.ID].Message.Deleted || before[gone.ID].Message.Body == "" || len(before[gone.ID].Message.Attachments) != 1 {
		t.Fatalf("消す前の状態がおかしい: %+v", before[gone.ID].Message)
	}

	edxNoContent(t, edxDelete(t, e, o, e.pub, gone.ID), "削除")
	edxNoContent(t, edxDelete(t, e, o, e.pub, parent.ID), "親の削除")
	edxNoContent(t, edxDelete(t, e, o, e.pub, goneReply.ID), "返信の削除")
	edxNoContent(t, edxDelete(t, e, o, dm, goneDM.ID), "DM の削除")

	ids := []int64{alive.ID, gone.ID, parent.ID, reply.ID, goneReply.ID, goneDM.ID}
	got, raws := srfDecode(t, srfGet(t, e, v, srfIDs(ids...)))
	srfWantIDs(t, "消されたものも返る", got, ids...)
	by := srfByID(got)
	for _, id := range []int64{gone.ID, parent.ID, goneReply.ID, goneDM.ID} {
		m := by[id].Message
		if !m.Deleted {
			t.Errorf("メッセージ %d: deleted = false、true のはず", id)
		}
		if m.Body != "" {
			t.Errorf("メッセージ %d: 本文 = %q、空のはず", id, m.Body)
		}
		if m.Attachments == nil || len(m.Attachments) != 0 {
			t.Errorf("メッセージ %d: attachments = %v、空の配列 [] のはず", id, m.Attachments)
		}
		if string(raws[id]["attachments"]) != "[]" {
			t.Errorf("メッセージ %d: attachments の生の中身 = %s、[] のはず", id, raws[id]["attachments"])
		}
		if by[id].Conversation.ID == 0 || by[id].Conversation.Kind == "" {
			t.Errorf("メッセージ %d: 消されていても会話が付くはず: %+v", id, by[id].Conversation)
		}
	}
	for _, id := range []int64{alive.ID, reply.ID} {
		if m := by[id].Message; m.Deleted || m.Body == "" {
			t.Errorf("メッセージ %d: 残るはずが deleted = %v・本文 = %q", id, m.Deleted, m.Body)
		}
	}
	// 返信の残る消された親は、会話を読むときの形（キーの組）と同じ。
	list := map[int64]map[string]json.RawMessage{}
	rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, v.c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("会話を読むステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	for _, m := range rawMessages(t, rec.Body.Bytes()) {
		var id int64
		if err := json.Unmarshal(m["id"], &id); err != nil {
			t.Fatal(err)
		}
		list[id] = m
	}
	if l, ok := list[parent.ID]; !ok {
		t.Errorf("返信の残る消された親が、会話の一覧にない（前提が崩れた）")
	} else {
		srfWantSameShape(t, "返信の残る消された親", raws[parent.ID], l)
	}
}

// =====================================================================
// R04・R10・R13 入れないもの
// =====================================================================

// R04：入れないもの（入っていないプライベート・他人の DM・抜けたプライベート・削除されたチャンネル・
// ほかのワークスペースのメッセージ・ない番号）は、断らず、返事に入らないだけ。
// 読めるものと混ぜて送っても読める分だけ返り、全部が入れないものなら、空の results（null でなく []）。
func TestSearchRefreshR04UnreadableAreLeftOut(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	w := e.newPerson(t, "active") // 見る人。pub・priv に入っている
	tok := srchTok(t)

	readable := edxSend(t, e, o, e.pub, tok+" 読める 1").ID
	readable2 := edxSend(t, e, o, e.cid, tok+" 読める 2").ID

	// 入っていないプライベート。
	privTwo := e.mustCreate(t, "privtwo", true)
	notJoined := edxSend(t, e, o, privTwo.ID, tok+" 入っていないプライベート").ID
	// 他人の DM。
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	othersDM := dmtMustStart(t, e, a, b.id)
	dmMsg := edxSend(t, e, a, othersDM, tok+" 他人の DM").ID
	// 抜けたプライベート。
	e.wantNoContent(t, e.act(t, w.c, e.priv, "leave", nil), "プライベートから抜ける")
	leftPriv := edxSend(t, e, o, e.priv, tok+" 抜けたプライベート").ID
	// 削除されたチャンネル（パブリックと、見る人が入っていたプライベート）。
	delPub := e.mustCreate(t, "delpub", false)
	delPubMsg := edxSend(t, e, o, delPub.ID, tok+" 削除されたパブリック").ID
	e.wantNoContent(t, e.act(t, e.c, delPub.ID, "delete", nil), "パブリックの削除")
	delPriv := e.mustCreate(t, "delpriv", true)
	srfInvite(t, e, delPriv.ID, w)
	delPrivMsg := edxSend(t, e, w, delPriv.ID, tok+" 削除されたプライベート").ID
	e.wantNoContent(t, e.act(t, e.c, delPriv.ID, "delete", nil), "プライベートの削除")
	// ほかのワークスペースのメッセージ（同じ人が持つ 2 つ目）。
	second := wsMustCreate(t, e.h, e.c, "もう 1 つ")
	e2 := e
	e2.wid, e2.cid = second.Workspace.ID, second.GeneralConversationID
	otherWS := edxSend(t, e2, o, e2.cid, tok+" ほかのワークスペース").ID
	// ない番号（今ある番号より十分に大きい）。
	missing := otherWS + 1000000
	missing2 := otherWS + 2000000

	unreadable := []struct {
		name string
		id   int64
	}{
		{"入っていないプライベート", notJoined},
		{"他人の DM", dmMsg},
		{"抜けたプライベート", leftPriv},
		{"削除されたパブリック", delPubMsg},
		{"削除されたプライベート", delPrivMsg},
		{"ほかのワークスペース", otherWS},
		{"ない番号", missing},
	}
	for _, u := range unreadable {
		// 単独：空の results。
		rec := srfGet(t, e, w, srfIDs(u.id))
		got, _ := srfDecode(t, rec)
		if !strings.Contains(rec.Body.String(), `"results":[]`) || len(got.Results) != 0 {
			t.Errorf("%s 単独: 返事 = %s、空の results のはず", u.name, rec.Body.String())
		}
		// 読めるものと混ぜる：読める分だけ、送った順。
		srfWantIDs(t, u.name+"（前）", srfOK(t, e, w, u.id, readable), readable)
		srfWantIDs(t, u.name+"（後）", srfOK(t, e, w, readable, u.id), readable)
		srfWantIDs(t, u.name+"（間）", srfOK(t, e, w, readable2, u.id, readable), readable2, readable)
	}
	// 全部が入れないもの：空の results。
	all := []int64{}
	for _, u := range unreadable {
		all = append(all, u.id)
	}
	all = append(all, missing2)
	rec := srfGet(t, e, w, srfIDs(all...))
	got, _ := srfDecode(t, rec)
	if !strings.Contains(rec.Body.String(), `"results":[]`) || len(got.Results) != 0 {
		t.Errorf("全部が入れないもの: 返事 = %s、空の results のはず", rec.Body.String())
	}
	// 全部を混ぜる：読める分だけ、送った順。
	mixed := append([]int64{readable2}, all...)
	mixed = append(mixed, readable)
	srfWantIDs(t, "全部を混ぜる", srfOK(t, e, w, mixed...), readable2, readable)

	// オーナーでも、入っていないプライベートは読めない（F-23・「範囲」は会話を開くときと同じ決まり）。
	srfWantIDs(t, "オーナーの他人の DM", srfOK(t, e, o, dmMsg, readable), readable)
	srfWantIDs(t, "オーナーが入っているプライベート", srfOK(t, e, o, notJoined, leftPriv), notJoined, leftPriv)
}

// R13（足した場面）：「今の自分が読める」は、呼ぶ時点で決まる。入れられたら出て、抜けたら出なくなる。
func TestSearchRefreshR13ReadabilityIsNow(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	w := srchMember(t, e) // 全員のチャンネルだけ
	tok := srchTok(t)
	priv := e.mustCreate(t, "privnow", true)
	before := edxSend(t, e, o, priv.ID, tok+" 入る前").ID

	srfWantIDs(t, "入る前", srfOK(t, e, w, before))
	srfInvite(t, e, priv.ID, w)
	after := edxSend(t, e, o, priv.ID, tok+" 入ったあと").ID
	srfWantIDs(t, "入ったあと（入る前の発言も出る）", srfOK(t, e, w, before, after), before, after)
	e.wantNoContent(t, e.act(t, w.c, priv.ID, "leave", nil), "抜ける")
	srfWantIDs(t, "抜けたあと", srfOK(t, e, w, before, after))
	// DM：相手がやめた DM は、残った人には読めるが、やめた人本人はもうワークスペースにいない（404）。
	a := e.newPerson(t, "active")
	dm := dmtMustStart(t, e, w, a.id)
	m := edxSend(t, e, a, dm, tok+" DM").ID
	srfWantIDs(t, "DM", srfOK(t, e, w, m), m)
	srchMust2xx(t, e.leave(t, a), "相手がやめる")
	srfWantIDs(t, "相手がやめた DM", srfOK(t, e, w, m), m)
	memWant(t, srfGet(t, e, a, srfIDs(m)), "やめた本人", http.StatusNotFound, "not_found", srchMsgNotFound)
}

// R10：C-02。読めない番号と、ない番号の返事が区別できない（どちらも入らないだけ。返事の中身まで同じ）。
func TestSearchRefreshR10CannotTellUnreadableFromMissing(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	w := e.newPerson(t, "active")
	tok := srchTok(t)
	readable := edxSend(t, e, o, e.pub, tok+" 読める").ID
	privTwo := e.mustCreate(t, "privcz", true)
	hidden := edxSend(t, e, o, privTwo.ID, tok+" 読めない").ID
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	dm := dmtMustStart(t, e, a, b.id)
	hiddenDM := edxSend(t, e, a, dm, tok+" 他人の DM").ID
	delCh := e.mustCreate(t, "delcz", false)
	hiddenDel := edxSend(t, e, o, delCh.ID, tok+" 削除されたチャンネル").ID
	e.wantNoContent(t, e.act(t, e.c, delCh.ID, "delete", nil), "チャンネルの削除")
	second := wsMustCreate(t, e.h, e.c, "もう 1 つ")
	e2 := e
	e2.wid, e2.cid = second.Workspace.ID, second.GeneralConversationID
	hiddenWS := edxSend(t, e2, o, e2.cid, tok+" ほかのワークスペース").ID
	missing := hiddenWS + 5000000

	snap := func(ids ...int64) (int, string, string) {
		rec := srfGet(t, e, w, srfIDs(ids...))
		return rec.Code, rec.Body.String(), rec.Header().Get("Cache-Control")
	}
	refCode, refBody, refCC := snap(missing)
	if refCode != http.StatusOK {
		t.Fatalf("ない番号のステータス = %d（%s）", refCode, refBody)
	}
	for name, id := range map[string]int64{"入っていないプライベート": hidden, "他人の DM": hiddenDM, "削除されたチャンネル": hiddenDel, "ほかのワークスペース": hiddenWS} {
		code, body, cc := snap(id)
		if code != refCode || body != refBody || cc != refCC {
			t.Errorf("%s の返事が、ない番号の返事と違う: %d %q %q ／ ない番号: %d %q %q", name, code, body, cc, refCode, refBody, refCC)
		}
		// 読めるものと混ぜたときも、ない番号と混ぜたときと同じ返事。
		c1, b1, _ := snap(readable, id)
		c2, b2, _ := snap(readable, missing)
		if c1 != c2 || b1 != b2 {
			t.Errorf("%s を混ぜた返事が、ない番号を混ぜた返事と違う: %d %q ／ %d %q", name, c1, b1, c2, b2)
		}
	}
}

// =====================================================================
// R05 会話を読むときと同じ形
// =====================================================================

// srfWantSameShape は、読み直しの message と、会話（またはスレッド）を読むときの同じメッセージが、
// 全部のキーで同じ中身かを確かめる（キーを決め打ちせず、どちらかにあるキー全部を比べる）。
func srfWantSameShape(t *testing.T, label string, refresh, list map[string]json.RawMessage) {
	t.Helper()
	keySet := map[string]bool{}
	for k := range refresh {
		keySet[k] = true
	}
	for k := range list {
		keySet[k] = true
	}
	keys := make([]string, 0, len(keySet))
	for k := range keySet {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		rv, rok := refresh[k]
		lv, lok := list[k]
		switch {
		case !rok:
			t.Errorf("%s: 読み直しの message に %q がありません（会話を読むときにはある）", label, k)
		case !lok:
			t.Errorf("%s: 会話を読むときに %q がありません（読み直しにはある）", label, k)
		case srchCompact(rv) != srchCompact(lv):
			t.Errorf("%s: %q が違う: 読み直し = %s、会話を読む = %s", label, k, srchCompact(rv), srchCompact(lv))
		}
	}
}

// R05：編集したメッセージは今の本文と edited_at、リアクション・添付・返信の数・メンションも、
// 会話を読むとき（本流・スレッド）の同じメッセージと、フィールドが一致する。見る人ごとに（自分のリアクションの印が変わるため）。
func TestSearchRefreshR05SameShapeAsConversation(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	a := e.newPerson(t, "active")
	tok := srchTok(t)
	login := mnLogin(t, e, a)

	plain := edxSend(t, e, o, e.pub, tok+" ふつう")
	edited := edxSend(t, e, o, e.pub, tok+" 直す前")
	editedMsg := edxOK(t, edxEditBase(t, e, o, e.pub, edited.ID, tok+" 直した（編集済み）", 0), true)
	mention := mnSend(t, e, o, e.pub, tok+" @"+login+" へ", []string{login}, false)
	channel := mnSend(t, e, o, e.pub, tok+" @channel へ", nil, true)
	reacted := edxSend(t, e, a, e.pub, tok+" リアクションつき")
	rxxOK(t, rxxAdd(t, e, o, e.pub, reacted.ID, rxxThumbs), true)
	rxxOK(t, rxxAdd(t, e, a, e.pub, reacted.ID, rxxThumbs), true)
	attached := edxSend(t, e, o, e.pub, tok+" 添付つき")
	srchAttach(t, e, e.pub, attached.ID, o.id, "photo.png")
	withReplies := edxSend(t, e, o, e.pub, tok+" 返信が 2 つある親")
	reply1 := thxMustReply(t, e, a, e.pub, withReplies.ID, tok+" 返信 1")
	reply2 := thxMustReply(t, e, o, e.pub, withReplies.ID, tok+" 返信 2 @"+login)
	rxxOK(t, rxxAdd(t, e, o, e.pub, reply1.ID, rxxThumbs), true)
	dm := dmtMustStart(t, e, a, o.id)
	inDM := edxSend(t, e, o, dm, tok+" DM")

	mainIDs := []int64{plain.ID, edited.ID, mention.ID, channel.ID, reacted.ID, attached.ID, withReplies.ID}
	replyIDs := []int64{reply1.ID, reply2.ID}
	all := append(append(append([]int64{}, mainIDs...), replyIDs...), inDM.ID)

	for _, viewer := range []memP{o, a} {
		got, raws := srfDecode(t, srfGet(t, e, viewer, srfIDs(all...)))
		srfWantIDs(t, "全部", got, all...)

		// 比べる相手：本流の一覧・スレッドの一覧・DM の一覧。
		listed := map[int64]map[string]json.RawMessage{}
		for _, rec := range []*httptest.ResponseRecorder{
			call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, viewer.c, nil),
			thxRead(t, e, viewer, e.pub, withReplies.ID, ""),
			call(t, e.h, http.MethodGet, msgPath(e.wid, dm, ""), nil, viewer.c, nil),
		} {
			if rec.Code != http.StatusOK {
				t.Fatalf("会話を読むステータス = %d（%s）", rec.Code, rec.Body.String())
			}
			for _, m := range rawMessages(t, rec.Body.Bytes()) {
				var id int64
				if err := json.Unmarshal(m["id"], &id); err != nil {
					t.Fatal(err)
				}
				listed[id] = m
			}
		}
		for _, id := range all {
			l, ok := listed[id]
			if !ok {
				t.Errorf("見る人 %d: メッセージ %d が、会話を読む返事にない（前提が崩れた）", viewer.id, id)
				continue
			}
			srfWantSameShape(t, fmt.Sprintf("見る人 %d・メッセージ %d", viewer.id, id), raws[id], l)
		}
		by := srfByID(got)
		// 編集済み：今の本文と edited_at。
		if m := by[edited.ID].Message; m.Body != tok+" 直した（編集済み）" || m.EditedAt == nil {
			t.Errorf("編集したメッセージ: 本文 = %q・edited_at = %v", m.Body, m.EditedAt)
		}
		if m := by[plain.ID].Message; m.EditedAt != nil {
			t.Errorf("編集していないメッセージの edited_at = %v、null のはず", *m.EditedAt)
		}
		if m := by[attached.ID].Message; len(m.Attachments) != 1 {
			t.Errorf("添付つきの attachments = %d 件、1 件のはず", len(m.Attachments))
		}
		for _, r := range []int64{reply1.ID, reply2.ID} {
			if m := by[r].Message; m.ParentID == nil || *m.ParentID != withReplies.ID {
				t.Errorf("返信 %d の parent_id = %v、ほしいのは %d", r, m.ParentID, withReplies.ID)
			}
		}
		if by[inDM.ID].Conversation.Kind != "dm" || by[plain.ID].Conversation.Kind != "channel" {
			t.Errorf("会話の kind: DM = %q・チャンネル = %q", by[inDM.ID].Conversation.Kind, by[plain.ID].Conversation.Kind)
		}
	}
	// 編集を重ねたら、次に読み直したときは今の本文（古い本文を返さない）。
	edxOK(t, edxEditBase(t, e, o, e.pub, edited.ID, tok+" もう一度直した", editedMsg.ChangeSeq), true)
	if m := srfByID(srfOK(t, e, o, edited.ID))[edited.ID].Message; m.Body != tok+" もう一度直した" {
		t.Errorf("再編集後の本文 = %q", m.Body)
	}
}

// =====================================================================
// R06 断り 400
// =====================================================================

// R06：ids の形の断り（400・bad_request・「送られた内容を読めません」）。100 個ちょうどは通る。
func TestSearchRefreshR06BadIDs(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	m := edxSend(t, e, o, e.pub, tok+" 1").ID
	m2 := edxSend(t, e, o, e.pub, tok+" 2").ID
	ms, ms2 := itoa(m), itoa(m2)

	cases := []struct{ name, query string }{
		{"クエリなし", ""},
		{"ids がない（ほかの名前）", "other=" + ms},
		{"名前の大文字小文字が違う", "IDS=" + ms},
		{"ids= が空", "ids="},
		{"空白だけ", "ids=%20"},
		{"「,」だけ", "ids=,"},
		{"空の要素", "ids=" + ms + ",," + ms2},
		{"末尾の「,」", "ids=" + ms + ","},
		{"先頭の「,」", "ids=," + ms},
		{"「+」つき", "ids=%2B" + ms},
		{"「+」つき（そのまま）", "ids=+" + ms},
		{"0 で始まる", "ids=0" + ms},
		{"0 だけ", "ids=0"},
		{"0 が先の 0 の連続", "ids=00"},
		{"負の数", "ids=-1"},
		{"小数", "ids=1.0"},
		{"指数", "ids=1e3"},
		{"前に空白", "ids=%20" + ms},
		{"後ろに空白", "ids=" + ms + "%20"},
		{"要素の前に空白", "ids=" + ms + ",%20" + ms2},
		{"数字でない", "ids=abc"},
		{"数字と文字", "ids=" + ms + ",abc"},
		{"全角の数字", "ids=%EF%BC%91"},
		{"とても大きい数（20 けた）", "ids=99999999999999999999"},
		{"とても大きい数（int64 をこえる）", "ids=9223372036854775808"},
		{"とても大きい数（混ぜる）", "ids=" + ms + ",99999999999999999999"},
		{"NUL", "ids=%00"},
		{"NUL（番号のあと）", "ids=" + ms + "%00"},
		{"壊れた文字", "ids=%FF"},
		{"壊れた % の書き方", "ids=%zz"},
		{"同じ番号 2 回", "ids=" + ms + "," + ms},
		{"同じ番号 2 回（間に別）", "ids=" + ms + "," + ms2 + "," + ms},
		{"ids が 2 つ", "ids=" + ms + "&ids=" + ms2},
		{"ids が 2 つ（同じ番号）", "ids=" + ms + "&ids=" + ms},
		{"ids が 2 つ（片方が空）", "ids=" + ms + "&ids="},
	}
	for _, tc := range cases {
		memWant(t, srfGet(t, e, o, tc.query), tc.name, http.StatusBadRequest, "bad_request", srchMsgBadRequest)
	}

	// 101 個（ない番号を足して数だけ 101 にする）。
	ids101 := make([]int64, 0, 101)
	ids101 = append(ids101, m)
	for i := int64(1); len(ids101) < 101; i++ {
		ids101 = append(ids101, m+10000000+i)
	}
	memWant(t, srfGet(t, e, o, srfIDs(ids101...)), "101 個", http.StatusBadRequest, "bad_request", srchMsgBadRequest)
	// 100 個ちょうどは通る（読める 1 つと、ない番号 99 個）。
	srfWantIDs(t, "100 個ちょうど", srfOK(t, e, o, ids101[:100]...), m)
	// 1 個は通る。
	srfWantIDs(t, "1 個", srfOK(t, e, o, m2), m2)
	// 断られたあとも、ふつうに読める（状態を持ち越さない）。
	srfWantIDs(t, "断りのあと", srfOK(t, e, o, m, m2), m, m2)
}

// R06（100 個の本物）：100 個とも読めるメッセージのとき、100 件が送った順で返る。101 個目を足すと断る。
func TestSearchRefreshR06HundredReal(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	v := e.newPerson(t, "active")
	tok := srchTok(t)
	ids := srchSendN(t, e, o, e.pub, tok, 100)
	rev := srchRev(ids)
	got := srfOK(t, e, v, rev...)
	srfWantIDs(t, "100 件（新しい順に送った）", got, rev...)
	srfWantIDs(t, "100 件（古い順に送った）", srfOK(t, e, v, ids...), ids...)
	extra := edxSend(t, e, o, e.pub, tok+" 101 個目").ID
	memWant(t, srfGet(t, e, v, srfIDs(append(ids, extra)...)), "101 個", http.StatusBadRequest, "bad_request", srchMsgBadRequest)
}

// =====================================================================
// R07・R08 入り口の断り
// =====================================================================

// R07：ワークスペースの形が違う・ない・メンバーでない・やめた・キックされた → 404「見つかりません」。
// キックされても、前に読めた番号を聞いて 404。
func TestSearchRefreshR07NotMember(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	m := edxSend(t, e, o, e.pub, tok).ID

	for _, state := range []string{"left", "kicked", "none", "other"} {
		p := e.newPerson(t, state)
		memWant(t, srfGet(t, e, p, srfIDs(m)), "状態 "+state, http.StatusNotFound, "not_found", srchMsgNotFound)
	}
	// さっきまで読めた人。
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	srfWantIDs(t, "やめる前（a）", srfOK(t, e, a, m), m)
	srfWantIDs(t, "キックされる前（b）", srfOK(t, e, b, m), m)
	srchMust2xx(t, e.leave(t, a), "やめる")
	srchMust2xx(t, e.kick(t, o, b.id), "キック")
	memWant(t, srfGet(t, e, a, srfIDs(m)), "やめた人", http.StatusNotFound, "not_found", srchMsgNotFound)
	memWant(t, srfGet(t, e, b, srfIDs(m)), "キックされた人", http.StatusNotFound, "not_found", srchMsgNotFound)
	// 読めた番号が、ワークスペースに入っていない人には 404 になる（ない番号と同じ返事）。
	memWant(t, srfGet(t, e, a, srfIDs(m+99999999)), "やめた人・ない番号", http.StatusNotFound, "not_found", srchMsgNotFound)

	// ない番号・形の違う番号のワークスペース。
	for _, raw := range []string{"999999999", "abc", "0", "-1", "01", "1.0", "99999999999999999999", "%FF"} {
		rec := call(t, e.h, http.MethodGet, "/api/workspaces/"+raw+"/messages?ids="+itoa(m), nil, o.c, nil)
		memWant(t, rec, "ワークスペースの番号 "+raw, http.StatusNotFound, "not_found", srchMsgNotFound)
	}
	// 別のワークスペースのメンバーが、自分のではないワークスペースの番号を呼ぶ（メンバーでない）。
	otherWS := e.newPerson(t, "other")
	memWant(t, srfGet(t, e, otherWS, srfIDs(m)), "別のワークスペースの人", http.StatusNotFound, "not_found", srchMsgNotFound)
}

// R08：ログインしていない → 401（ほかの呼び出しと同じ文）。番号の中身が読めなくても読めても、答えは同じ。
func TestSearchRefreshR08Unauthenticated(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	m := edxSend(t, e, o, e.pub, srchTok(t)).ID
	ref := call(t, e.h, http.MethodGet, e.base()+"/members", nil, nil, nil)
	memWant(t, ref, "（比べる相手）ログインしていない", http.StatusUnauthorized, "unauthenticated", "")
	want := decodeError(t, ref).Message
	for name, q := range map[string]string{
		"読める番号":    srfIDs(m),
		"ない番号":     srfIDs(m + 99999999),
		"形の合わない番号": "ids=abc",
		"ids なし":   "",
	} {
		rec := call(t, e.h, http.MethodGet, e.base()+"/messages?"+q, nil, nil, nil)
		memWant(t, rec, "ログインしていない（"+name+"）", http.StatusUnauthorized, "unauthenticated", want)
	}
	// ない番号のワークスペースでも、ログインしていなければ 401。
	rec := call(t, e.h, http.MethodGet, "/api/workspaces/999999999/messages?"+srfIDs(m), nil, nil, nil)
	memWant(t, rec, "ログインしていない（ない番号のワークスペース）", http.StatusUnauthorized, "unauthenticated", want)
}

// =====================================================================
// R09 打ち切り
// =====================================================================

// R09：SearchTimeout をこえたら 503・search_timeout・検索と同じ文。こえなければ 200。
// 打ち切りは、読む SQL の前で時間の枠が終わるまで止めて作る（どれだけ遅い PC でも、必ず枠が先に終わる。Q-275）。
func TestSearchRefreshR09Timeout(t *testing.T) {
	hold := &srchPause{holdAt: 1}
	e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: 100 * time.Millisecond, searchPauseForTest: hold.pause})}}.fresh(t)
	o := e.ownerP()
	m := edxSend(t, e, o, e.pub, srchTok(t)).ID
	parent := edxSend(t, e, o, e.pub, srchTok(t)).ID
	reply := thxMustReply(t, e, o, e.pub, parent, srchTok(t)).ID
	for name, q := range map[string]string{"1 件": srfIDs(m), "何件も": srfIDs(m, parent, reply), "ない番号だけ": srfIDs(m + 99999999)} {
		rec := srfGet(t, e, o, q)
		if name == "ない番号だけ" && rec.Code == http.StatusOK {
			// 読むものがないときに、待ちが入るかは設計書にない（報告に書く）。通ることは許す。
			continue
		}
		memWant(t, rec, "打ち切り（"+name+"）", http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
	}
	// 検索と同じ文（検索の打ち切りの返事と、code・message が同じ）。
	rec := srchGetRec(t, e, o, srchQ("a"))
	ref := decodeError(t, rec)
	got := decodeError(t, srfGet(t, e, o, srfIDs(m)))
	if got.Code != ref.Code || got.Message != ref.Message {
		t.Errorf("打ち切りの返事 = %+v、検索の打ち切り = %+v、同じ文のはず", got, ref)
	}
	// 打ち切りのあとも、ほかの呼び出しは動く（詰まらない）。
	if rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, o.c, nil); rec.Code != http.StatusOK {
		t.Errorf("打ち切りのあとの読む = %d", rec.Code)
	}

	// 打ち切りの設定が長ければ、3 つの段を通っても終わる（段が呼ばれたことも見る＝口の道を通った）。
	pass := &srchPause{}
	e2 := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: pass.pause})}}.fresh(t)
	m2 := edxSend(t, e2, e2.ownerP(), e2.pub, srchTok(t)).ID
	srfWantIDs(t, "打ち切りの前に終わる", srfOK(t, e2, e2.ownerP(), m2), m2)
	if got := pass.stepsSeen(); len(got) != 3 {
		t.Errorf("呼ばれた段 = %v、ほしいのは [1 2 3]", got)
	}
}

// R09（段ごと）：打ち切りは、読む SQL の前（段 1）でも、添付などを読む前（段 2）でも、確定の前（段 3）でも、503・search_timeout になる。
// 「段は通す」形では、そのあとの SQL が時間の枠の ctx で打ち切られるかを見る（外の ctx で SQL を動かすまちがいなら 200 になる）。
func TestSearchRefreshR09TimeoutEachStep(t *testing.T) {
	for _, step := range []int{1, 2, 3} {
		for _, pass := range []bool{false, true} {
			name := fmt.Sprintf("段 %d・口が打ち切りを返す", step)
			if pass {
				name = fmt.Sprintf("段 %d・口は通し SQL が打ち切られる", step)
			}
			t.Run(name, func(t *testing.T) {
				hold := &srchPause{holdAt: step, passAfterHold: pass}
				e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: 100 * time.Millisecond, searchPauseForTest: hold.pause})}}.fresh(t)
				o := e.ownerP()
				m := edxSend(t, e, o, e.pub, srchTok(t)).ID
				memWant(t, srfGet(t, e, o, srfIDs(m)), name, http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
				if got := hold.stepsSeen(); len(got) == 0 || got[len(got)-1] != step {
					t.Errorf("呼ばれた段 = %v、ほしいのは段 %d で止まる", got, step)
				}
			})
		}
	}
}

// R09（全体の時間。Q-221）：打ち切りは、1 文ごとではなく読み直し 1 回の全体で数える。
// 時間で確かめない：3 つの段が同じ 1 つの時間の枠で動くことを見る（段 1 で時計が進むのを待つので、作り直す作りなら必ずずれる）。
func TestSearchRefreshR09WholeTimeout(t *testing.T) {
	p := &srchPause{tickAfter: 1}
	e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: p.pause})}}.fresh(t)
	o := e.ownerP()
	m := edxSend(t, e, o, e.pub, srchTok(t)).ID
	srfWantIDs(t, "読み直し", srfOK(t, e, o, m), m)
	p.wantOneWindow(t, "読み直し")
}

// R09（やめた人）：呼び出し元が先にやめたときは、「時間がかかりすぎました」（503・search_timeout）を返さない。
// 読む SQL の前で呼び出し元を終わらせ、そのまま止める（時間で切れる ctx だと、遅い PC では読む前に切れて場面にならない）。
// 終わり方は、取り消しと、呼び出し元の期限切れの 2 通り（Q-278。srchCaller）。終わらせる所は、段 1（読む SQL の前）と
// 段 2（添付などを読む前）・段 3（確定の前）の 3 か所。
func TestSearchRefreshR09CanceledCaller(t *testing.T) {
	for _, end := range srchCallerEnds {
		for _, at := range []int{1, 2, 3} {
			t.Run(fmt.Sprintf("%s・段 %d", end.name, at), func(t *testing.T) {
				caller := newSrchCaller(end.why)
				defer caller.end()
				p := &srchPause{holdAt: at, onStep: func(step int) {
					if step == at {
						caller.end()
					}
				}}
				e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: p.pause})}}.fresh(t)
				o := e.ownerP()
				m := edxSend(t, e, o, e.pub, srchTok(t)).ID
				req := httptest.NewRequest(http.MethodGet, e.base()+"/messages?"+srfIDs(m), nil).WithContext(caller)
				req.AddCookie(o.c)
				rec := httptest.NewRecorder()
				e.h.ServeHTTP(rec, req)
				if rec.Code == http.StatusServiceUnavailable || strings.Contains(rec.Body.String(), "search_timeout") {
					t.Errorf("やめた人に打ち切りを返しています：%d %s", rec.Code, rec.Body.String())
				}
				// 機能定義書 2.5・DB 設計書 5.1 の D5：やめた人には 499 を返す。
				if rec.Code != reqctx.StatusClientClosed {
					t.Errorf("やめた人への返事 = %d、ほしいのは %d", rec.Code, reqctx.StatusClientClosed)
				}
				if got := p.stepsSeen(); len(got) != at || got[len(got)-1] != at {
					t.Fatalf("呼ばれた段 = %v、ほしいのは段 %d で終わる（その段の手前で終わらせられていない）", got, at)
				}
				// ここからはふつうの読み直し（止めない・終わらせない）。呼び出しは 1 つずつ終わってから次を始めるので、書きかえてよい。
				p.holdAt, p.onStep = 0, nil
				// 取り消しが残らない：やめた呼び出しのあとも、ふつうに読み直せる。
				for i := range 3 {
					srfWantIDs(t, fmt.Sprintf("やめた呼び出しのあと %d 回目", i+1), srfOK(t, e, o, m), m)
				}
			})
		}
	}
}

// =====================================================================
// R11 同じ瞬間の中身
// =====================================================================

// srfConsistent は、1 件の message が「消される前」か「消されたあと」のどちらかの完全な姿かを見る。
// 半分（消されたのに本文が残る・消されていないのに本文や添付が欠ける）なら、理由の文を返す。
func srfConsistent(m srfMsg) string {
	if m.Deleted {
		if m.Body != "" || len(m.Attachments) != 0 {
			return fmt.Sprintf("消されているのに本文 %q・添付 %d 件が残っている", m.Body, len(m.Attachments))
		}
		return ""
	}
	if m.Body == "" || len(m.Attachments) != 1 {
		return fmt.Sprintf("消されていないのに本文 %q・添付 %d 件（1 件のはず）", m.Body, len(m.Attachments))
	}
	return ""
}

// R11：読んでいる間に消される。ほかの人が 2 つのメッセージを（添付つきで）「1 つ目 → 2 つ目」の順に消している最中に、
// 読み直しを繰り返し呼ぶ。同じ瞬間の DB の中身で読むなら、(1) 1 件が半分だけ消えた形にならない、
// (2) 「1 つ目が残っているのに、2 つ目だけ消えている」形にならない（1 つ目を先に消したので）。
// 同時のタイミング頼みなので、起きないことを確かめるだけで、起きることは保証できない（小さな穴は見逃しうる）。
// 作りが 1 つの snapshot で全部を読んでいるかは、完全にはテストできない（報告に書く）。
func TestSearchRefreshR11SameMoment(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	v := e.newPerson(t, "active")
	const rounds = 15
	const readers = 3
	var mu sync.Mutex
	var bad []string
	reads := 0
	// perReader は、この回の読み手ごとの読んだ回数（どの読み手も読んだかを見るため。合計の reads では、
	// 1 人だけが何回も読んで、ほかの読み手が 1 回も走らない回を見逃す）。
	var perReader [readers]int
	for round := 0; round < rounds; round++ {
		mu.Lock()
		perReader = [readers]int{}
		mu.Unlock()
		tok := srchTok(t)
		m1 := edxSend(t, e, o, e.pub, tok+" 1 つ目")
		srchAttach(t, e, e.pub, m1.ID, o.id, "a.png")
		m2 := edxSend(t, e, o, e.pub, tok+" 2 つ目")
		srchAttach(t, e, e.pub, m2.ID, o.id, "b.png")
		query := srfIDs(m1.ID, m2.ID)

		stop := make(chan struct{})
		var wg sync.WaitGroup
		for r := 0; r < readers; r++ {
			wg.Add(1)
			go func(r int) {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					rec := srfGet(t, e, v, query)
					var resp srfResp
					if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &resp) != nil || len(resp.Results) != 2 {
						mu.Lock()
						bad = append(bad, fmt.Sprintf("読み直しが 200・2 件で返らない: %d %s", rec.Code, rec.Body.String()))
						mu.Unlock()
						return
					}
					by := srfByID(resp)
					mu.Lock()
					reads++
					perReader[r]++
					for _, id := range []int64{m1.ID, m2.ID} {
						if why := srfConsistent(by[id].Message); why != "" {
							bad = append(bad, fmt.Sprintf("メッセージ %d が半分だけの形: %s", id, why))
						}
					}
					if !by[m1.ID].Message.Deleted && by[m2.ID].Message.Deleted {
						bad = append(bad, "1 つ目が残っているのに 2 つ目だけ消えている（先に 1 つ目を消したのに）")
					}
					mu.Unlock()
				}
			}(r)
		}
		// 眠って待たず、読んだ回数で区切る（要件定義書の Q-275。眠る形だと、遅い PC では読み手が 1 回も走らないまま
		// 次へ進み、確かめにならない）。消す前に、どの読み手も 1 回は読み終えている形にし、1 つ目を消したあと・2 つ目を
		// 消したあとにも、どの読み手にも、消し終えてから数えて 2 回多く読ませる（1 回だと、消す前に読み始めて消したあとに
		// 読み終えた古い読みでも満たされるため。再レビュー）。読み手ごとに数える（合計では、1 人が何回も読んで
		// ほかが走らない回を見逃す）。
		snapshot := func() [readers]int {
			mu.Lock()
			defer mu.Unlock()
			return perReader
		}
		// waitEachRead は、どの読み手も、since のときより more 回以上多く読むまで待つ。
		waitEachRead := func(since [readers]int, more int, what string) {
			t.Helper()
			giveUp := testwait.After()
			for {
				mu.Lock()
				now, failed := perReader, len(bad) > 0
				mu.Unlock()
				if failed {
					return
				}
				lagging := -1
				for i := range now {
					if now[i] < since[i]+more {
						lagging = i
						break
					}
				}
				if lagging < 0 {
					return
				}
				select {
				case <-giveUp:
					t.Fatalf("%s：読み手 %d が読みません（読み手ごとの回数 %v、はじめ %v）", what, lagging, now, since)
				default:
				}
				time.Sleep(time.Millisecond) // 見直しの間（合否には使わない）
			}
		}
		waitEachRead([readers]int{}, 1, "消す前")
		edxNoContent(t, edxDelete(t, e, o, e.pub, m1.ID), "1 つ目の削除")
		waitEachRead(snapshot(), 2, "1 つ目を消したあと")
		edxNoContent(t, edxDelete(t, e, o, e.pub, m2.ID), "2 つ目の削除")
		waitEachRead(snapshot(), 2, "2 つ目を消したあと")
		close(stop)
		wg.Wait()
	}
	for _, b := range bad {
		t.Error(b)
	}
	if reads == 0 {
		t.Error("読み直しが 1 回も成功していない")
	}
}

// =====================================================================
// 足した場面
// =====================================================================

// R12（足した場面）：同じ呼び出しを何回呼んでも、同じ返事（読むだけ。状態を変えない）。
// 読み直しは、メッセージの編集の印（change_seq など）や、既読の位置を動かさない。
func TestSearchRefreshR12ReadOnly(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	v := e.newPerson(t, "active")
	tok := srchTok(t)
	m := edxSend(t, e, o, e.pub, tok+" 1").ID
	m2 := edxSend(t, e, o, e.pub, tok+" 2").ID
	snap := func() string { return srfGet(t, e, v, srfIDs(m, m2)).Body.String() }
	first := snap()
	for i := 0; i < 3; i++ {
		if got := snap(); got != first {
			t.Fatalf("同じ呼び出しの返事が変わった: %s ／ %s", first, got)
		}
	}
	// 会話を読むときの返事も、読み直しの前後で変わらない。
	list := func() string {
		return call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, v.c, nil).Body.String()
	}
	before := list()
	snap()
	if after := list(); after != before {
		t.Errorf("読み直しのあとで、会話を読む返事が変わった: %s ／ %s", before, after)
	}
}

// R14（足した場面）：POST など、GET 以外では読み直しを呼べない（メッセージの一覧の POST は「送る」の呼び出しなので、
// ids をクエリに付けても送る呼び出しとして扱われない）。
// 具体的には、ワークスペース直下の /messages への POST が 2xx にならないこと。
func TestSearchRefreshR14OnlyGet(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	m := edxSend(t, e, o, e.pub, srchTok(t)).ID
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		rec := call(t, e.h, method, e.base()+"/messages?"+srfIDs(m), map[string]any{}, o.c, nil)
		if rec.Code >= 200 && rec.Code < 300 {
			t.Errorf("%s で %d（中身: %s）：GET 以外は成功してはいけない", method, rec.Code, rec.Body.String())
		}
	}
}
