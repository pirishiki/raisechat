package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// L-194：会話は読めるが、その番号のメッセージがその会話にない時だけ、404 message_not_found を返す（K1）。
// 会話が読めない人には、番号が本物でもうそでも、1 文字もちがわない not_found を返す（K2・C-02）。
// 場面の一覧（docs/matrix-message-gone.md）の表 6 を、1 マス 1 本にしたもの。名前の終わりの「P3/N2」が、表のマス。

const (
	mgnGoneBody = "このメッセージは見つかりません。"
	mgnHidden   = "見つかりません"
)

// 番号でメッセージを指す呼び出しの全部。
var mgnOps = []struct {
	name string
	do   func(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder
}{
	{"1件", edxGet},
	{"返信", func(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder {
		return thxRead(t, e, p, conv, mid, "")
	}},
	{"編集", func(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder {
		return edxEditBase(t, e, p, conv, mid, "直す", 0)
	}},
	{"リアクションを付ける", func(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder {
		return rxxAdd(t, e, p, conv, mid, rxxThumbs)
	}},
	{"リアクションを外す", func(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder {
		return rxxRemove(t, e, p, conv, mid, rxxThumbs)
	}},
	{"削除", edxDelete}, // 本物の番号では行が消えた印になるので、最後
}

func mgnDM(t *testing.T, e memEnv, a, b memP) int64 {
	t.Helper()
	lo, hi := min(a.id, b.id), max(a.id, b.id)
	var dm int64
	if err := e.pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', NULL, true, $2, $3) RETURNING id`,
		e.wid, lo, hi).Scan(&dm); err != nil {
		t.Fatal(err)
	}
	wsExec(t, e.chnEnv, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)`, dm, lo, hi)
	return dm
}

func TestMessageGoneMatrix(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	left := e.newPerson(t, "active")
	kicked := e.newPerson(t, "active")
	mc, mid := e.addMember(t) // 全員のチャンネルにだけ入っている
	member := memP{mc, mid}
	dm := mgnDM(t, e, a, b)
	// ほかの会話の番号に使う（left が抜ける前に、パブリックとプライベートの両方に 1 つずつ）。
	pubOther := edxSend(t, e, a, e.pub, "pub の別の文")
	privOther := edxSend(t, e, a, e.priv, "priv の別の文")
	ghost := int64(1 << 40)

	seed := func(conv int64, by memP) (own, reply int64) {
		m := edxSend(t, e, by, conv, "本物の文")
		return m.ID, thxMustReply(t, e, by, conv, edxSend(t, e, by, conv, "返信のある文").ID, "返信").ID
	}
	type row struct {
		id    string
		who   memP
		conv  int64
		own   int64
		reply int64
		other int64
	}
	var rows []row
	add := func(id string, who memP, conv int64, by memP, other int64) {
		own, reply := seed(conv, by)
		rows = append(rows, row{id, who, conv, own, reply, other})
	}
	add("P1", a, e.pub, a, privOther.ID)
	add("P2", member, e.pub, a, privOther.ID)
	add("P3", member, e.priv, a, pubOther.ID)
	add("P4", e.ownerP(), dm, a, pubOther.ID)
	add("P6", left, e.priv, a, pubOther.ID)
	add("P6", kicked, e.pub, a, privOther.ID) // 誰でも読めるパブリックでも、退出させられた人は読めない
	rows = append(rows, row{"P5", a, 99999999, privOther.ID, pubOther.ID, pubOther.ID})
	// ほかのワークスペースの、本物の会話と本物の番号。
	far := e.fresh(t)
	farOwn := edxSend(t, far, far.ownerP(), far.pub, "よその文")
	farReply := thxMustReply(t, far, far.ownerP(), far.pub, edxSend(t, far, far.ownerP(), far.pub, "よその親").ID, "よその返信")
	rows = append(rows, row{"P5", a, far.pub, farOwn.ID, farReply.ID, pubOther.ID})
	memWant(t, e.leave(t, left), "やめる", http.StatusOK, "", "")
	if rec := e.kick(t, e.ownerP(), kicked.id); rec.Code >= 300 {
		t.Fatalf("退出させる = %d（%s）", rec.Code, rec.Body.String())
	}

	// ログインしていない人は、番号を見る前に 401。
	for col, mid := range map[string]int64{"N1": rows[0].own, "N2": ghost, "N3": privOther.ID, "N4": rows[0].reply} {
		t.Run("P8/"+col, func(t *testing.T) {
			for _, op := range mgnOps {
				wsWantError(t, op.do(t, e, memP{}, e.pub, mid), http.StatusUnauthorized, "unauthenticated")
			}
		})
	}

	hidden := func(t *testing.T, op string, rec *httptest.ResponseRecorder) {
		t.Helper()
		if er := wsWantError(t, rec, http.StatusNotFound, "not_found"); er.Message != mgnHidden {
			t.Errorf("%s: message = %q", op, er.Message)
		}
	}
	gone := func(t *testing.T, op string, rec *httptest.ResponseRecorder) {
		t.Helper()
		if er := wsWantError(t, rec, http.StatusNotFound, "message_not_found"); er.Message != mgnGoneBody {
			t.Errorf("%s: message = %q", op, er.Message)
		}
	}
	for _, r := range rows {
		visible := r.id == "P1" || r.id == "P2"
		cells := []struct {
			col string
			mid int64
		}{{"N2", ghost}, {"N3", r.other}, {"N4", r.reply}, {"N1", r.own}} // 本物の番号は、削除があるので最後
		bodies := map[string]string{} // 呼び出しごとの、読めない時の返事（番号によらず同じはず）
		for _, c := range cells {
			t.Run(r.id+"/"+c.col, func(t *testing.T) {
				for _, op := range mgnOps {
					if c.col == "N4" && op.name != "返信" {
						continue // 返信の番号は、返信の読みの時だけ「親にできない番号」になる
					}
					rec := op.do(t, e, r.who, r.conv, c.mid)
					reaction := op.name == "リアクションを付ける" || op.name == "リアクションを外す"
					switch {
					case !visible:
						hidden(t, op.name, rec)
						if prev, ok := bodies[op.name]; ok && prev != rec.Body.String() {
							t.Errorf("%s: 番号で返事がちがう：%q と %q", op.name, prev, rec.Body.String())
						}
						bodies[op.name] = rec.Body.String()
					case r.id == "P2" && reaction:
						wsWantError(t, rec, http.StatusForbidden, "not_joined")
					case c.col != "N1":
						gone(t, op.name, rec)
					case r.id == "P2" && (op.name == "編集" || op.name == "削除"):
						wsWantError(t, rec, http.StatusForbidden, "not_allowed") // 書いた人でもオーナーでもない
					case rec.Code != http.StatusOK && rec.Code != http.StatusNoContent:
						t.Errorf("%s: %d（%s）", op.name, rec.Code, rec.Body.String())
					}
				}
			})
		}
	}

	// 入っていなかったプライベートでも、今のメンバーには、番号によらず同じ 410（Q-61）。
	privOwn, privReply := seed(e.priv, a)
	if rec := e.act(t, e.c, e.priv, "delete", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("プライベートの削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	for col, mid := range map[string]int64{"N1": privOwn, "N2": ghost, "N3": pubOther.ID, "N4": privReply} {
		t.Run("P7/"+col, func(t *testing.T) {
			for _, op := range mgnOps {
				wsWantError(t, op.do(t, e, member, e.priv, mid), http.StatusGone, "channel_deleted")
			}
		})
	}

	// 削除されたチャンネルは、番号によらず 410（最後：ほかの行がこのチャンネルを使うため）。
	own, reply := seed(e.pub, a)
	if rec := e.act(t, e.c, e.pub, "delete", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("チャンネルの削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	for col, mid := range map[string]int64{"N1": own, "N2": ghost, "N3": privOther.ID, "N4": reply} {
		t.Run("P7/"+col, func(t *testing.T) {
			for _, op := range mgnOps {
				wsWantError(t, op.do(t, e, a, e.pub, mid), http.StatusGone, "channel_deleted")
			}
		})
	}
}

// 番号の形がちがう（0・文字）：会話を見る前に断るので、読める人にも not_found（K2 の例外）。
func TestMessageGoneBadNumber(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	t.Run("S11", func(t *testing.T) {
		for _, tail := range []string{"/0", "/abc", "/-1", "/0/replies", "/abc/replies"} {
			rec := call(t, e.h, http.MethodGet, edxPath(e, e.pub, tail), nil, a.c, nil)
			if er := wsWantError(t, rec, http.StatusNotFound, "not_found"); er.Message != mgnHidden {
				t.Errorf("%s: message = %q", tail, er.Message)
			}
		}
		// 書く操作と、会話を読めない人（全員のチャンネルにだけ入っている人が、プライベートを指す）でも同じ。
		mc, mid := e.addMember(t)
		for _, op := range mgnOps {
			for label, rec := range map[string]*httptest.ResponseRecorder{"読める人": op.do(t, e, a, e.pub, 0), "読めない人": op.do(t, e, memP{mc, mid}, e.priv, 0)} {
				if er := wsWantError(t, rec, http.StatusNotFound, "not_found"); er.Message != mgnHidden {
					t.Errorf("%s・%s: message = %q", op.name, label, er.Message)
				}
			}
		}
	})
}

// 鍵を待つ間に外された：番号が本物でも、ない番号でも、同じ not_found（読めるかは、鍵を取ったあとに見る）。
func TestMessageGoneKickedWhileWaiting(t *testing.T) {
	for _, c := range []struct {
		name string
		do   func(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder
	}{{"編集", mgnOps[2].do}, {"リアクション", mgnOps[3].do}, {"削除", edxDelete}} {
		for _, real := range []bool{true, false} {
			name := c.name + "・ない番号"
			if real {
				name = c.name + "・本物の番号"
			}
			t.Run(name+"/S12", func(t *testing.T) {
				e := newMemEnv(t)
				a := e.newPerson(t, "active")
				mid := edxSend(t, e, a, e.pub, "a の文").ID
				if !real {
					mid += 1000000
				}
				h := edxNewHolder(t, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, e.wid, a.id)
				ch := h.start(t, c.name, func() *httptest.ResponseRecorder { return c.do(t, e, a, e.pub, mid) })
				h.commit(t)
				if er := wsWantError(t, edxRecv(t, c.name, ch), http.StatusNotFound, "not_found"); er.Message != mgnHidden {
					t.Errorf("message = %q", er.Message)
				}
			})
		}
	}
}

// DM の相手がワークスペースをやめたあとも、残った人は会話を読める：本物の番号は 200、ない番号だけ message_not_found。
func TestMessageGoneDMPartnerLeft(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	t.Run("S10", func(t *testing.T) {
		dm := mgnDM(t, e, a, b)
		m := edxSend(t, e, a, dm, "DM の文")
		memWant(t, e.leave(t, b), "やめる", http.StatusOK, "", "")
		for _, op := range mgnOps[:2] { // 閉じたスレッドの確かめ・編集の相手探しが使う 2 つ
			if rec := op.do(t, e, a, dm, m.ID); rec.Code != http.StatusOK {
				t.Errorf("%s: %d（%s）", op.name, rec.Code, rec.Body.String())
			}
			if er := wsWantError(t, op.do(t, e, a, dm, m.ID+1000000), http.StatusNotFound, "message_not_found"); er.Message != mgnGoneBody {
				t.Errorf("%s: message = %q", op.name, er.Message)
			}
		}
	})
}
