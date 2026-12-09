package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
)

// テストの決まりは message_test.go と同じ。newMsgEnv・msgPath・wsKey・wsUserID・signup・newID・call は、そこのものをそのまま使う。

// addSecondUser は、新しい人を登録し、同じワークスペースと会話に入れる（招待はまだないので、直接入れる）。
func (e msgEnv) addSecondUser(t *testing.T) (*http.Cookie, int64) {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	uid := wsUserID(t, e.pool, id)
	ctx := context.Background()
	if _, err := e.pool.Exec(ctx,
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, uid); err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e.cid, uid); err != nil {
		t.Fatal(err)
	}
	return c, uid
}

// rawMessages は、一覧の返事を、項目の有無まで分かる形（map）で読む。
func rawMessages(t *testing.T, body []byte) []map[string]json.RawMessage {
	t.Helper()
	var list struct {
		Messages []map[string]json.RawMessage `json:"messages"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatal(err)
	}
	return list.Messages
}

// 送信の返事の message に client_key が付く（送ったときの合言葉と同じ）。
// 同じ合言葉の 2 回目（200）の返事にも付く。
func TestMessageAPISendResponseHasClientKey(t *testing.T) {
	e := newMsgEnv(t)
	key := wsKey(t)

	for i, wantStatus := range []int{http.StatusCreated, http.StatusOK} {
		rec := e.post(t, "こんにちは", key)
		if rec.Code != wantStatus {
			t.Fatalf("%d 回目 = %d（%s）、ほしいのは %d", i+1, rec.Code, rec.Body.String(), wantStatus)
		}
		var body struct {
			Message map[string]json.RawMessage `json:"message"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		raw, ok := body.Message["client_key"]
		if !ok {
			t.Fatalf("%d 回目の返事の message に client_key がありません: %s", i+1, rec.Body.String())
		}
		var got string
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatal(err)
		}
		if got != key {
			t.Errorf("%d 回目の client_key = %q、ほしいのは %q", i+1, got, key)
		}
	}
}

// 一覧で、自分のメッセージには client_key が付き、ほかの人のメッセージには項目そのものがない。
func TestMessageAPIListClientKeyOnlyOnOwnMessages(t *testing.T) {
	e := newMsgEnv(t)
	cookieB, _ := e.addSecondUser(t)

	keyA, keyB := wsKey(t), wsKey(t)
	if rec := e.post(t, "A の発言", keyA); rec.Code != http.StatusCreated {
		t.Fatalf("A の送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	recB := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "B の発言", "client_key": keyB}, cookieB, nil)
	if recB.Code != http.StatusCreated {
		t.Fatalf("B の送信 = %d（%s）", recB.Code, recB.Body.String())
	}

	// 見ている人ごとに、自分のものにだけ付く。
	views := []struct {
		name   string
		cookie *http.Cookie
		mine   string // 自分の本文
		myKey  string
	}{
		{"A が見る", e.c, "A の発言", keyA},
		{"B が見る", cookieB, "B の発言", keyB},
	}
	for _, v := range views {
		for _, query := range []string{"", "after=0", "before=3"} {
			rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, query), nil, v.cookie, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s（%q）= %d（%s）", v.name, query, rec.Code, rec.Body.String())
			}
			msgs := rawMessages(t, rec.Body.Bytes())
			if len(msgs) != 2 {
				t.Fatalf("%s（%q）: 件数 = %d、ほしいのは 2（%s）", v.name, query, len(msgs), rec.Body.String())
			}
			for _, m := range msgs {
				var body string
				if err := json.Unmarshal(m["body"], &body); err != nil {
					t.Fatal(err)
				}
				raw, has := m["client_key"]
				if body == v.mine {
					if !has {
						t.Errorf("%s（%q）: 自分のメッセージに client_key がありません", v.name, query)
						continue
					}
					var got string
					if err := json.Unmarshal(raw, &got); err != nil {
						t.Fatal(err)
					}
					if got != v.myKey {
						t.Errorf("%s（%q）: client_key = %q、ほしいのは %q", v.name, query, got, v.myKey)
					}
				} else if has {
					// 項目そのものがないこと（null や空文字でも、あることになる）。
					t.Errorf("%s（%q）: ほかの人のメッセージに client_key の項目があります: %s", v.name, query, string(raw))
				}
			}
		}
	}
}
