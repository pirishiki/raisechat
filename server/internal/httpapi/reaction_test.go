package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// かたまり 10（絵文字リアクション）の受け口のテスト。根拠は設計書だけ：
//   機能定義書 F-17・F-13「もうないものへの操作」・2.1 の message_changed、
//   DB 設計書の reactions、要件定義書 Q-139〜Q-151、依頼書の「呼び出しの形」。
// 作った側のプログラム（httpapi/reaction.go）の本体は読まずに書いている。
//
// newMemEnv・memP・edxCast・edxDial・edxFlush・edxWantNone・edxSend・edxDelete・edxGet・edxChanged・edxPath・thxReply・thxRepliesPath・
// call・wsWantError・wsNoStore・msgPath・itoa・wsKey は、同じパッケージの既存のテストのものをそのまま使う。
// このファイルで足す名前は、ほかと重ならないよう rxx で始める。
//
// 場面の番号（S1〜S21）は、サービスの層のテスト（message/reaction_test.go）と同じ。ここでは、受け口で確かめるべきものだけ：
//   S1・S2・S3  返事の形（emoji・count・mine・users）          … TestReactionAPIShape
//   S4・S5      2 回押し・付いていない取り消し：changed false・知らせなし … TestReactionAPINothingChanged
//   S6          知らせ message_changed・changed_after           … TestReactionAPINotify・TestReactionAPIChangedAfter
//   S8・S10〜S13 断りの返事（422・409・403・404・410・401）      … TestReactionAPIRefusals
//   S14・S17    消す・返信・DM                                   … TestReactionAPIDeleteReplyDM
//   S16         やめた人・キックされた人                         … TestReactionAPILeftKicked
//   S20         読み方の全部の JSON（"reactions": []）            … TestReactionAPIAllReadPaths

// --- 返事の形 ---

type rxxUser struct {
	ID          int64  `json:"id"`
	DisplayName string `json:"display_name"`
}

type rxxReaction struct {
	Emoji string    `json:"emoji"`
	Count int       `json:"count"`
	Mine  bool      `json:"mine"`
	Users []rxxUser `json:"users"`
}

type rxxMsg struct {
	ID        int64           `json:"id"`
	Seq       int64           `json:"seq"`
	ChangeSeq int64           `json:"change_seq"`
	Deleted   bool            `json:"deleted"`
	Reactions json.RawMessage `json:"reactions"`
}

type rxxResp struct {
	Message rxxMsg `json:"message"`
	Changed *bool  `json:"changed"`
}

type rxxListBody struct {
	Messages []rxxMsg `json:"messages"`
}

type rxxThreadBody struct {
	Parent   rxxMsg   `json:"parent"`
	Messages []rxxMsg `json:"messages"`
}

const rxxThumbs = "\U0001F44D" // 👍

func rxxEmo(i int) string { return string(rune(0x1F600 + i)) }

// rxxReactions は、メッセージの reactions を読む。null・項目なしは、失敗（空でも [] のはず）。
func rxxReactions(t *testing.T, label string, m rxxMsg) []rxxReaction {
	t.Helper()
	s := strings.TrimSpace(string(m.Reactions))
	if s == "" || s == "null" {
		t.Errorf("%s: メッセージ %d の reactions = %q、[] か並びのはず", label, m.ID, s)
		return nil
	}
	var out []rxxReaction
	if err := json.Unmarshal(m.Reactions, &out); err != nil {
		t.Fatalf("%s: reactions を読めません: %v（%s）", label, err, s)
	}
	return out
}

func rxxPath(e memEnv, conv, mid int64, action string) string {
	return edxPath(e, conv, "/"+itoa(mid)+"/reactions/"+action)
}

func rxxPost(t *testing.T, e memEnv, p memP, conv, mid int64, action string, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, rxxPath(e, conv, mid, action), body, p.c, nil)
}

func rxxAdd(t *testing.T, e memEnv, p memP, conv, mid int64, emoji string) *httptest.ResponseRecorder {
	t.Helper()
	return rxxPost(t, e, p, conv, mid, "add", map[string]string{"emoji": emoji})
}

func rxxRemove(t *testing.T, e memEnv, p memP, conv, mid int64, emoji string) *httptest.ResponseRecorder {
	t.Helper()
	return rxxPost(t, e, p, conv, mid, "remove", map[string]string{"emoji": emoji})
}

// rxxOK は、200 の返事を読み、changed の値を確かめて、メッセージを返す。
func rxxOK(t *testing.T, rec *httptest.ResponseRecorder, wantChanged bool) rxxMsg {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("ステータス = %d、ほしいのは 200（中身: %s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "リアクションの返事")
	var b rxxResp
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if b.Changed == nil || *b.Changed != wantChanged {
		t.Errorf("changed = %v、ほしいのは %v（中身: %s）", b.Changed, wantChanged, rec.Body.String())
	}
	return b.Message
}

func rxxRows(t *testing.T, e memEnv, mid int64) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM reactions WHERE message_id = $1`, mid)
}

func rxxDecodeList(t *testing.T, rec *httptest.ResponseRecorder) []rxxMsg {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("読むステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	var l rxxListBody
	if err := json.Unmarshal(rec.Body.Bytes(), &l); err != nil {
		t.Fatal(err)
	}
	return l.Messages
}

func rxxFind(t *testing.T, label string, ms []rxxMsg, id int64) rxxMsg {
	t.Helper()
	for _, m := range ms {
		if m.ID == id {
			return m
		}
	}
	t.Fatalf("%s: メッセージ %d が返っていない", label, id)
	return rxxMsg{}
}

// --- S1〜S3 ---

// 返事の形：{message, changed}。message.reactions に emoji・count・mine・users（id・display_name）。
func TestReactionAPIShape(t *testing.T) {
	e := newMemEnv(t)
	author := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	for _, conv := range []int64{e.pub, e.priv} {
		m := edxSend(t, e, author, conv, "本文")

		// S1：付ける。
		rec := rxxAdd(t, e, b, conv, m.ID, rxxThumbs)
		got := rxxOK(t, rec, true)
		rs := rxxReactions(t, "付けた", got)
		if len(rs) != 1 || rs[0].Emoji != rxxThumbs || rs[0].Count != 1 || !rs[0].Mine || len(rs[0].Users) != 1 || rs[0].Users[0].ID != b.id || rs[0].Users[0].DisplayName == "" {
			t.Fatalf("付けた返事 = %s", rec.Body.String())
		}
		if got.ID != m.ID || got.ChangeSeq != 1 {
			t.Errorf("返事のメッセージ = %+v、change_seq は 1 のはず", got)
		}
		for _, key := range []string{`"emoji":`, `"count":`, `"mine":`, `"users":`, `"display_name":`, `"changed":true`} {
			if !strings.Contains(rec.Body.String(), key) {
				t.Errorf("返事に %s がありません: %s", key, rec.Body.String())
			}
		}

		// ほかの人が読むと mine は false。
		rs = rxxReactions(t, "ほかの人が読む", rxxFind(t, "一覧", rxxDecodeList(t, call(t, e.h, http.MethodGet, msgPath(e.wid, conv, ""), nil, author.c, nil)), m.ID))
		if len(rs) != 1 || rs[0].Mine || rs[0].Count != 1 {
			t.Errorf("ほかの人が読んだとき = %+v", rs)
		}

		// S2：2 人目。users は付けた順。
		got = rxxOK(t, rxxAdd(t, e, author, conv, m.ID, rxxThumbs), true)
		rs = rxxReactions(t, "2 人目", got)
		if len(rs) != 1 || rs[0].Count != 2 || !rs[0].Mine || len(rs[0].Users) != 2 || rs[0].Users[0].ID != b.id || rs[0].Users[1].ID != author.id {
			t.Errorf("2 人目の返事 = %+v", rs)
		}

		// S3：取り消す。0 人になった絵文字は並びから消える（[] のまま。null にならない）。
		got = rxxOK(t, rxxRemove(t, e, b, conv, m.ID, rxxThumbs), true)
		rs = rxxReactions(t, "1 人取り消す", got)
		if len(rs) != 1 || rs[0].Count != 1 || rs[0].Mine {
			t.Errorf("1 人取り消したあと = %+v", rs)
		}
		rec = rxxRemove(t, e, author, conv, m.ID, rxxThumbs)
		got = rxxOK(t, rec, true)
		if rs = rxxReactions(t, "全員取り消す", got); len(rs) != 0 {
			t.Errorf("全員取り消したあと = %+v", rs)
		}
		if !strings.Contains(rec.Body.String(), `"reactions":[]`) {
			t.Errorf("0 人のとき、reactions は [] のはず: %s", rec.Body.String())
		}
		if n := rxxRows(t, e, m.ID); n != 0 {
			t.Errorf("reactions の行 = %d", n)
		}
	}
}

// --- S4・S5 ---

// 2 回押し・付いていない取り消し：200 changed:false。last_change・change_seq は進まず、誰にも知らせない。
func TestReactionAPINothingChanged(t *testing.T) {
	c := edxNewCast(t)
	e := c.e
	m := edxSend(t, e, c.author, e.pub, "本文")
	rxxOK(t, rxxAdd(t, e, c.a, e.pub, m.ID, rxxThumbs), true)
	last := edxLastChange(t, e, e.pub)
	everyone := append(append(append([]*edxWS{}, c.joined()...), c.memberTab), c.others()...)
	edxFlush(t, e, everyone...)

	got := rxxOK(t, rxxAdd(t, e, c.a, e.pub, m.ID, rxxThumbs), false)
	if rs := rxxReactions(t, "2 回押し", got); len(rs) != 1 || rs[0].Count != 1 {
		t.Errorf("2 回押しの返事 = %+v、人数 1 のまま", rs)
	}
	rxxOK(t, rxxRemove(t, e, c.author, e.pub, m.ID, rxxThumbs), false) // 付けていない（ほかの人の分は消さない）
	rxxOK(t, rxxRemove(t, e, c.a, e.pub, m.ID, rxxEmo(4)), false)      // 誰も付けていない
	rxxOK(t, rxxRemove(t, e, c.author, e.pub, m.ID, rxxEmo(4)), false) // 同じ
	if n := edxLastChange(t, e, e.pub); n != last {
		t.Errorf("last_change = %d、ほしいのは %d", n, last)
	}
	if r := edxDB(t, e, m.ID); r.ChangeSeq != 1 {
		t.Errorf("change_seq = %d、1 のまま", r.ChangeSeq)
	}
	edxWantNone(t, e, "変えなかった操作", everyone...)
}

// --- S6 ---

// 付ける・取り消すが変わったときは、読める人の全部のタブに message_changed が番号つきで 1 つずつ届く。読めない人には届かない。
func TestReactionAPINotify(t *testing.T) {
	for _, conv := range []string{"プライベート", "パブリック"} {
		t.Run(conv, func(t *testing.T) {
			c := edxNewCast(t)
			e := c.e
			cid := e.priv
			want := c.joined()
			notWant := append(c.others(), c.memberTab)
			if conv == "パブリック" {
				cid = e.pub
				want = append(want, c.memberTab)
				notWant = c.others()
			}
			m := edxSend(t, e, c.author, cid, "本文")
			edxFlush(t, e, append(append([]*edxWS{}, want...), notWant...)...)

			steps := []struct {
				name string
				do   func() *httptest.ResponseRecorder
			}{
				{"付ける", func() *httptest.ResponseRecorder { return rxxAdd(t, e, c.a, cid, m.ID, rxxThumbs) }},
				{"別の人が付ける", func() *httptest.ResponseRecorder { return rxxAdd(t, e, c.author, cid, m.ID, rxxThumbs) }},
				{"取り消す", func() *httptest.ResponseRecorder { return rxxRemove(t, e, c.a, cid, m.ID, rxxThumbs) }},
			}
			for i, s := range steps {
				rxxOK(t, s.do(), true)
				for _, l := range want {
					ev := l.next(t)
					if ev.WorkspaceID != e.wid || ev.ConversationID != cid || ev.Change == nil || *ev.Change != int64(i+1) {
						t.Errorf("%s・%s: 知らせ = %s", s.name, l.name, ev.raw)
					}
					var keys map[string]json.RawMessage
					_ = json.Unmarshal([]byte(ev.raw), &keys)
					if len(keys) != 4 || strings.Contains(ev.raw, rxxThumbs) {
						t.Errorf("%s・%s: 知らせの形 = %s（type・workspace_id・conversation_id・change だけ。絵文字は載せない）", s.name, l.name, ev.raw)
					}
				}
				edxWantNone(t, e, s.name+"（届かない人・余分な知らせ）", append(append([]*edxWS{}, notWant...), want...)...)
			}
		})
	}
}

// 知らせを受けた時点で DB に確定している。changed_after でリアクションつきで返る。編集の保存は断られない（Q-123）。
func TestReactionAPIChangedAfter(t *testing.T) {
	e := newMemEnv(t)
	author := e.newPerson(t, "active")
	reader := e.newPerson(t, "active")
	m := edxSend(t, e, author, e.pub, "元の文")
	other := edxSend(t, e, author, e.pub, "ほかのメッセージ")
	_ = other

	rxxOK(t, rxxAdd(t, e, reader, e.pub, m.ID, rxxThumbs), true)
	rec := edxChanged(t, e, author, e.pub, 0)
	ms := rxxDecodeList(t, rec)
	if len(ms) != 1 || ms[0].ID != m.ID || ms[0].ChangeSeq != 1 {
		t.Fatalf("changed_after=0 = %s", rec.Body.String())
	}
	rs := rxxReactions(t, "changed_after", ms[0])
	if len(rs) != 1 || rs[0].Count != 1 || rs[0].Mine || rs[0].Users[0].ID != reader.id {
		t.Errorf("changed_after のリアクション = %+v", rs)
	}
	// 読み手（付けた本人）が読むと mine。
	ms = rxxDecodeList(t, edxChanged(t, e, reader, e.pub, 0))
	if rs := rxxReactions(t, "本人の changed_after", ms[0]); len(rs) != 1 || !rs[0].Mine {
		t.Errorf("本人の changed_after = %+v", rs)
	}
	// 取り消すと、changed_after=1 から聞いて、空のリアクションで返る。
	rxxOK(t, rxxRemove(t, e, reader, e.pub, m.ID, rxxThumbs), true)
	ms = rxxDecodeList(t, edxChanged(t, e, author, e.pub, 1))
	if len(ms) != 1 || ms[0].ChangeSeq != 2 || len(rxxReactions(t, "取り消したあとの changed_after", ms[0])) != 0 {
		t.Errorf("取り消したあとの changed_after = %+v", ms)
	}

	// Q-123：リアクションが付いても、版 0 で始めた編集は保存できる。
	rxxOK(t, rxxAdd(t, e, reader, e.pub, m.ID, rxxEmo(1)), true)
	rec = edxEditBase(t, e, author, e.pub, m.ID, "直した文", 0)
	got := edxOK(t, rec, true)
	if got.Body != "直した文" {
		t.Errorf("編集の返事 = %+v", got)
	}
	if !strings.Contains(rec.Body.String(), `"reactions":[{`) {
		t.Errorf("編集の返事に、リアクションが付いていない: %s", rec.Body.String())
	}
}

// --- S8・S10〜S13 ---

// 断りの返事。どれも何も変えず、last_change も進めず、知らせない。
func TestReactionAPIRefusals(t *testing.T) {
	c := edxNewCast(t)
	e := c.e
	author, a := c.author, c.a
	m := edxSend(t, e, author, e.pub, "本文")
	pm := edxSend(t, e, author, e.priv, "プライベートの本文")
	rxxOK(t, rxxAdd(t, e, a, e.pub, m.ID, rxxThumbs), true)
	last := edxLastChange(t, e, e.pub)
	everyone := append(append(append([]*edxWS{}, c.joined()...), c.memberTab), c.others()...)
	edxFlush(t, e, everyone...)

	// 422 bad_emoji（一覧にない文字。二色の手・空・長い）。
	for label, emoji := range map[string]string{
		"英字":   "abc",
		"二色の手": "\U0001FAF1\U0001F3FB\u200D\U0001FAF2\U0001F3FC",
		"空":    "",
		"長い":   strings.Repeat(rxxThumbs, 100), // 400 バイト：本文の上限（1 KB ほど）の中なので、422
	} {
		er := wsWantError(t, rxxAdd(t, e, a, e.pub, m.ID, emoji), http.StatusUnprocessableEntity, "bad_emoji")
		if er.Message != "この絵文字は使えません。" {
			t.Errorf("%s: message = %q", label, er.Message)
		}
	}
	// 呼び出しの本文そのものが大きすぎるときは、4xx（設計書に番号の決まりはない。今は 413）。何も入らない。
	if rec := rxxAdd(t, e, a, e.pub, m.ID, strings.Repeat(rxxThumbs, 5000)); rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("とても大きい本文 = %d、4xx のはず（%s）", rec.Code, rec.Body.String())
	}
	// 400 台：壊れた JSON・emoji が文字でない・項目なし。
	for label, body := range map[string]any{
		"壊れた JSON": `{"emoji":`,
		"emoji が数": `{"emoji":5}`,
		"空の JSON":  `{}`,
	} {
		rec := rxxPost(t, e, a, e.pub, m.ID, "add", body)
		if rec.Code < 400 || rec.Code >= 500 {
			t.Errorf("%s: ステータス = %d、ほしいのは 4xx（%s）", label, rec.Code, rec.Body.String())
		}
	}

	// 409 too_many_reactions：20 種類付いたメッセージに 21 種類目。付いている種類に足すのはできる。
	full := edxSend(t, e, author, e.pub, "20 種類")
	for i := 0; i < 20; i++ {
		rxxOK(t, rxxAdd(t, e, author, e.pub, full.ID, rxxEmo(i)), true)
	}
	lastFull := edxLastChange(t, e, e.pub)
	er := wsWantError(t, rxxAdd(t, e, a, e.pub, full.ID, rxxEmo(20)), http.StatusConflict, "too_many_reactions")
	if er.Message != "このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。" {
		t.Errorf("上限の message = %q", er.Message)
	}
	rxxOK(t, rxxAdd(t, e, a, e.pub, full.ID, rxxEmo(3)), true)
	lastFull++
	if n := edxLastChange(t, e, e.pub); n != lastFull {
		t.Errorf("last_change = %d、ほしいのは %d", n, lastFull)
	}
	last = lastFull
	edxFlush(t, e, everyone...)

	// 403 not_joined：入っていないパブリック。付けるも取り消すも。読むのはできる。
	er = wsWantError(t, rxxAdd(t, e, c.member, e.pub, m.ID, rxxThumbs), http.StatusForbidden, "not_joined")
	if er.Message != "このチャンネルに入っていません" {
		t.Errorf("not_joined の message = %q", er.Message)
	}
	wsWantError(t, rxxRemove(t, e, c.member, e.pub, m.ID, rxxThumbs), http.StatusForbidden, "not_joined")
	ms := rxxDecodeList(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, c.member.c, nil))
	if rs := rxxReactions(t, "入っていないメンバーの一覧", rxxFind(t, "一覧", ms, m.ID)); len(rs) != 1 || rs[0].Count != 1 || rs[0].Mine {
		t.Errorf("入っていないメンバーが見るリアクション = %+v", rs)
	}

	// 404 not_found：入っていないプライベート・ほかのワークスペースの人・ワークスペース外。404 message_not_found：ない番号・ほかの会話の番号（会話は読める。L-194）。
	for label, p := range map[string]memP{"入っていないメンバー": c.member, "ワークスペース外": c.outsider, "ほかのワークスペース": c.otherWS, "やめた人": c.left, "キックされた人": c.kicked} {
		wsWantError(t, rxxAdd(t, e, p, e.priv, pm.ID, rxxThumbs), http.StatusNotFound, "not_found")
		wsWantError(t, rxxRemove(t, e, p, e.priv, pm.ID, rxxThumbs), http.StatusNotFound, "not_found")
		_ = label
	}
	wsWantError(t, rxxAdd(t, e, a, e.pub, m.ID+1000000, rxxThumbs), http.StatusNotFound, "message_not_found")
	wsWantError(t, rxxRemove(t, e, a, e.pub, m.ID+1000000, rxxThumbs), http.StatusNotFound, "message_not_found")
	wsWantError(t, rxxAdd(t, e, a, e.priv, m.ID, rxxThumbs), http.StatusNotFound, "message_not_found") // pub のメッセージ番号を priv で
	if rec := call(t, e.h, http.MethodPost, edxPath(e, e.pub, "/abc/reactions/add"), map[string]string{"emoji": rxxThumbs}, a.c, nil); rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("番号が数でない = %d", rec.Code)
	}
	if rec := call(t, e.h, http.MethodPost, e.base()+"/conversations/99999999/messages/"+itoa(m.ID)+"/reactions/add", map[string]string{"emoji": rxxThumbs}, a.c, nil); rec.Code != http.StatusNotFound {
		t.Errorf("ない会話 = %d、404 のはず", rec.Code)
	}

	// 401：ログインなし。
	wsWantError(t, call(t, e.h, http.MethodPost, rxxPath(e, e.pub, m.ID, "add"), map[string]string{"emoji": rxxThumbs}, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, call(t, e.h, http.MethodPost, rxxPath(e, e.pub, m.ID, "remove"), map[string]string{"emoji": rxxThumbs}, nil, nil), http.StatusUnauthorized, "unauthenticated")

	// 何も変わっていない：付けた 1 行のまま・知らせなし。
	if n := rxxRows(t, e, m.ID); n != 1 {
		t.Errorf("reactions の行 = %d、1 のはず", n)
	}
	if n := rxxRows(t, e, pm.ID); n != 0 {
		t.Errorf("プライベートの行 = %d、0 のはず", n)
	}
	if n := edxLastChange(t, e, e.pub); n != last {
		t.Errorf("断られたのに last_change が進んだ: %d → %d", last, n)
	}
	edxWantNone(t, e, "断られた操作", everyone...)

	// 409 message_deleted：消えたメッセージ。
	edxNoContent(t, edxDelete(t, e, author, e.pub, m.ID), "削除")
	edxFlush(t, e, everyone...)
	er = wsWantError(t, rxxAdd(t, e, a, e.pub, m.ID, rxxThumbs), http.StatusConflict, "message_deleted")
	if er.Message != "このメッセージは削除されました。" {
		t.Errorf("message_deleted の message = %q", er.Message)
	}
	if n := rxxRows(t, e, m.ID); n != 0 {
		t.Errorf("消されたメッセージの行 = %d、0 のはず", n)
	}
	edxWantNone(t, e, "消されたメッセージへの操作", everyone...)

	// 410 channel_deleted：削除されたチャンネル（編集・削除と同じ返事）。
	if rec := e.act(t, e.c, e.pub, "delete", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("チャンネルの削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	for _, p := range []memP{a, c.owner} {
		wsWantError(t, rxxAdd(t, e, p, e.pub, full.ID, rxxThumbs), http.StatusGone, "channel_deleted")
		wsWantError(t, rxxRemove(t, e, p, e.pub, full.ID, rxxThumbs), http.StatusGone, "channel_deleted")
	}
	// S15：チャンネルを削除すると、リアクションの行も消える。
	if n := rxxRows(t, e, full.ID); n != 0 {
		t.Errorf("チャンネル削除のあとの行 = %d、0 のはず", n)
	}
}

// --- S14・S17 ---

// メッセージを消すとリアクションも消える（返信の残る親でも、返事では reactions: []）。返信・DM にも付けられる。
func TestReactionAPIDeleteReplyDM(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")

	// 返信：付けられる。親を消すと、親のリアクションは空。
	parent := edxSend(t, e, a, e.pub, "親")
	rxxOK(t, rxxAdd(t, e, b, e.pub, parent.ID, rxxThumbs), true)
	reply := thxMustReply(t, e, b, e.pub, parent.ID, "返信")
	got := rxxOK(t, rxxAdd(t, e, a, e.pub, reply.ID, rxxEmo(1)), true)
	if rs := rxxReactions(t, "返信に付ける", got); len(rs) != 1 || !rs[0].Mine {
		t.Errorf("返信に付けた返事 = %+v", rs)
	}
	edxNoContent(t, edxDelete(t, e, a, e.pub, parent.ID), "親の削除")
	if n := rxxRows(t, e, parent.ID); n != 0 {
		t.Errorf("消した親の行 = %d、0 のはず", n)
	}
	rec := call(t, e.h, http.MethodGet, thxRepliesPath(e, e.pub, parent.ID, ""), nil, b.c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("スレッドを読む = %d（%s）", rec.Code, rec.Body.String())
	}
	var tb rxxThreadBody
	if err := json.Unmarshal(rec.Body.Bytes(), &tb); err != nil {
		t.Fatal(err)
	}
	if !tb.Parent.Deleted || len(rxxReactions(t, "消された親", tb.Parent)) != 0 {
		t.Errorf("消された親 = %+v", tb.Parent)
	}
	if len(tb.Messages) != 1 || len(rxxReactions(t, "返信", tb.Messages[0])) != 1 {
		t.Errorf("返信のリアクションが残っていない: %s", rec.Body.String())
	}
	wsWantError(t, rxxAdd(t, e, b, e.pub, parent.ID, rxxThumbs), http.StatusConflict, "message_deleted")

	// DM：付けられる。相手がやめても、残った人は付けられる・取り消せる（Q-150）。
	x := e.newPerson(t, "active")
	y := e.newPerson(t, "active")
	lo, hi := x.id, y.id
	if lo > hi {
		lo, hi = hi, lo
	}
	var dm int64
	if err := e.pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', NULL, true, $2, $3) RETURNING id`,
		e.wid, lo, hi).Scan(&dm); err != nil {
		t.Fatal(err)
	}
	wsExec(t, e.chnEnv, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)`, dm, lo, hi)
	dmsg := edxSend(t, e, x, dm, "x から y へ")
	rxxOK(t, rxxAdd(t, e, y, dm, dmsg.ID, rxxThumbs), true)
	rxxOK(t, rxxAdd(t, e, x, dm, dmsg.ID, rxxThumbs), true)
	wsWantError(t, rxxAdd(t, e, e.ownerP(), dm, dmsg.ID, rxxThumbs), http.StatusNotFound, "not_found") // 入っていないオーナーは見つからない
	if rec := e.leave(t, y); rec.Code >= 300 {
		t.Fatalf("やめる = %d（%s）", rec.Code, rec.Body.String())
	}
	got = rxxOK(t, rxxAdd(t, e, x, dm, dmsg.ID, rxxEmo(2)), true)
	if rs := rxxReactions(t, "相手がやめた DM", got); len(rs) != 2 || rs[0].Count != 2 {
		t.Errorf("相手がやめた DM = %+v、やめた人の分も人数に入るはず", rs)
	}
	rxxOK(t, rxxRemove(t, e, x, dm, dmsg.ID, rxxEmo(2)), true)
}

// --- S16 ---

// やめた・キックされた人の付けたリアクションは残る（人数に入る）。その人本人は、もう付けられない・取り消せない。
func TestReactionAPILeftKicked(t *testing.T) {
	for _, how := range []string{"やめた", "キックされた"} {
		e := newMemEnv(t)
		author := e.newPerson(t, "active")
		gone := e.newPerson(t, "active")
		m := edxSend(t, e, author, e.pub, "本文")
		rxxOK(t, rxxAdd(t, e, gone, e.pub, m.ID, rxxThumbs), true)
		rxxOK(t, rxxAdd(t, e, author, e.pub, m.ID, rxxThumbs), true)
		if how == "やめた" {
			if rec := e.leave(t, gone); rec.Code >= 300 {
				t.Fatalf("やめる = %d（%s）", rec.Code, rec.Body.String())
			}
		} else {
			if rec := e.kick(t, e.ownerP(), gone.id); rec.Code >= 300 {
				t.Fatalf("キック = %d（%s）", rec.Code, rec.Body.String())
			}
		}
		ms := rxxDecodeList(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, author.c, nil))
		rs := rxxReactions(t, how, rxxFind(t, "一覧", ms, m.ID))
		if len(rs) != 1 || rs[0].Count != 2 || len(rs[0].Users) != 2 || rs[0].Users[0].ID != gone.id {
			t.Errorf("%s：リアクション = %+v、残って人数に入るはず", how, rs)
		}
		wsWantError(t, rxxAdd(t, e, gone, e.pub, m.ID, rxxEmo(3)), http.StatusNotFound, "not_found")
		wsWantError(t, rxxRemove(t, e, gone, e.pub, m.ID, rxxThumbs), http.StatusNotFound, "not_found")
		if n := rxxRows(t, e, m.ID); n != 2 {
			t.Errorf("%s：行 = %d、2 のはず", how, n)
		}
	}
}

// --- S20 ---

// 読み方の全部の JSON で、reactions が付く。リアクションのないメッセージは "reactions": []（null でない）。
func TestReactionAPIAllReadPaths(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")

	// 送った返事（201）も、送り直しの返事（200）も、reactions は []。
	key := wsKey(t)
	post := func() *httptest.ResponseRecorder {
		return call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""), map[string]string{"body": "鍵つき", "client_key": key}, a.c, nil)
	}
	first := post()
	if first.Code != http.StatusCreated {
		t.Fatalf("送る = %d（%s）", first.Code, first.Body.String())
	}
	if !strings.Contains(first.Body.String(), `"reactions":[]`) {
		t.Errorf("送った返事に \"reactions\":[] がありません: %s", first.Body.String())
	}
	var fb rxxResp
	if err := json.Unmarshal(first.Body.Bytes(), &fb); err != nil {
		t.Fatal(err)
	}
	keyed := fb.Message

	plain := edxSend(t, e, a, e.pub, "なし")
	m1 := edxSend(t, e, a, e.pub, "あり")
	parent := edxSend(t, e, a, e.pub, "親")
	r1 := thxMustReply(t, e, a, e.pub, parent.ID, "返信 1")
	plainReply := thxMustReply(t, e, a, e.pub, parent.ID, "返信 なし")
	for _, id := range []int64{keyed.ID, m1.ID, parent.ID, r1.ID} {
		rxxOK(t, rxxAdd(t, e, b, e.pub, id, rxxThumbs), true)
	}
	rxxOK(t, rxxAdd(t, e, a, e.pub, m1.ID, rxxEmo(1)), true)

	withReaction := map[int64]int{keyed.ID: 1, m1.ID: 2, parent.ID: 1, r1.ID: 1}
	check := func(label string, ms []rxxMsg, wantIDs ...int64) {
		t.Helper()
		seen := map[int64]bool{}
		for _, m := range ms {
			seen[m.ID] = true
			rs := rxxReactions(t, label, m)
			if want, ok := withReaction[m.ID]; ok && len(rs) != want {
				t.Errorf("%s: メッセージ %d のリアクション = %+v、%d 種類のはず", label, m.ID, rs, want)
			}
			if _, ok := withReaction[m.ID]; !ok && len(rs) != 0 {
				t.Errorf("%s: メッセージ %d のリアクション = %+v、空のはず", label, m.ID, rs)
			}
		}
		for _, id := range wantIDs {
			if !seen[id] {
				t.Errorf("%s: メッセージ %d が返っていない", label, id)
			}
		}
	}
	get := func(q string, p memP) []rxxMsg {
		return rxxDecodeList(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, q), nil, p.c, nil))
	}
	check("開いたとき（最新）", get("", a), plain.ID, m1.ID, parent.ID, keyed.ID)
	check("古い分（before）", get("before="+itoa(parent.Seq+100), a), plain.ID, m1.ID, parent.ID)
	check("新しい分（after）", get("after=0", a), plain.ID, m1.ID, parent.ID)
	check("変わったもの", rxxDecodeList(t, edxChanged(t, e, a, e.pub, 0)), keyed.ID, m1.ID, parent.ID, r1.ID)

	// 読んだ人ごとの mine：m1 は b も a も付けている。keyed は b だけ。
	for _, tc := range []struct {
		p    memP
		mine bool
	}{{a, false}, {b, true}} {
		rs := rxxReactions(t, "mine", rxxFind(t, "一覧", get("", tc.p), keyed.ID))
		if len(rs) != 1 || rs[0].Mine != tc.mine {
			t.Errorf("人 %d の mine = %+v、%v のはず", tc.p.id, rs, tc.mine)
		}
	}

	// スレッド（親と返信）。
	for _, q := range []string{"", "before=" + itoa(plainReply.Seq+100), "after=0"} {
		rec := call(t, e.h, http.MethodGet, thxRepliesPath(e, e.pub, parent.ID, q), nil, a.c, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("スレッド（%q）= %d（%s）", q, rec.Code, rec.Body.String())
		}
		var tb rxxThreadBody
		if err := json.Unmarshal(rec.Body.Bytes(), &tb); err != nil {
			t.Fatal(err)
		}
		if tb.Parent.ID != parent.ID {
			t.Errorf("スレッド（%q）の親 = %+v", q, tb.Parent)
		}
		check("スレッドの親 "+q, []rxxMsg{tb.Parent})
		check("スレッドの返信 "+q, tb.Messages, r1.ID, plainReply.ID)
	}

	// 1 つ読む GET。
	for _, id := range []int64{plain.ID, m1.ID, parent.ID, r1.ID, plainReply.ID, keyed.ID} {
		rec := edxGet(t, e, a, e.pub, id)
		var gb rxxResp
		if rec.Code != http.StatusOK {
			t.Fatalf("1 つ読む = %d（%s）", rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &gb); err != nil {
			t.Fatal(err)
		}
		check("1 つ読む", []rxxMsg{gb.Message}, id)
	}
	// 編集の返事。
	rec := edxEditBase(t, e, a, e.pub, plain.ID, "なしを直した", 0)
	if !strings.Contains(rec.Body.String(), `"reactions":[]`) {
		t.Errorf("編集の返事に \"reactions\":[] がありません: %s", rec.Body.String())
	}

	// 同じ合言葉の 2 回目の送信（200）：今のリアクションが付く（鍵つき）。
	again := post()
	if again.Code != http.StatusOK {
		t.Fatalf("2 回目の送信 = %d（%s）", again.Code, again.Body.String())
	}
	var ab rxxResp
	if err := json.Unmarshal(again.Body.Bytes(), &ab); err != nil {
		t.Fatal(err)
	}
	if ab.Message.ID != keyed.ID {
		t.Fatalf("2 回目の送信の返事 = %s", again.Body.String())
	}
	if rs := rxxReactions(t, "2 回目の送信", ab.Message); len(rs) != 1 || rs[0].Emoji != rxxThumbs || rs[0].Count != 1 || rs[0].Mine {
		t.Errorf("2 回目の送信のリアクション = %+v", rs)
	}
	// 返信の送信（201）・2 回目（200）も同じ。
	rkey := wsKey(t)
	rpost := func() *httptest.ResponseRecorder {
		return thxReply(t, e, a, e.pub, parent.ID, "鍵つきの返信", rkey)
	}
	rf := rpost()
	if rf.Code != http.StatusCreated || !strings.Contains(rf.Body.String(), `"reactions":[]`) {
		t.Fatalf("返信の送信 = %d（%s）", rf.Code, rf.Body.String())
	}
	var rfb rxxResp
	_ = json.Unmarshal(rf.Body.Bytes(), &rfb)
	rxxOK(t, rxxAdd(t, e, b, e.pub, rfb.Message.ID, rxxEmo(5)), true)
	ra := rpost()
	var rab rxxResp
	_ = json.Unmarshal(ra.Body.Bytes(), &rab)
	if ra.Code != http.StatusOK || len(rxxReactions(t, "返信の 2 回目の送信", rab.Message)) != 1 {
		t.Errorf("返信の 2 回目の送信 = %d（%s）", ra.Code, ra.Body.String())
	}
}
