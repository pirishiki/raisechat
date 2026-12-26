package httpapi

import (
	"net/http"
	"testing"
)

// 届いた文が、返事の届かないうちに消されたとき（L-100）に、画面が「届いていた」と分かるための材料のテスト。
// 根拠は機能定義書 F-11「自分のメッセージの合言葉」と F-13「送ったときの本文」。表は docs/matrix-sent-deleted.md の V の行。
// 変わった分の返事（?changed_after）は、消された行も、書いた本人にだけ合言葉つきで返す。
func TestSentDeletedClientKey(t *testing.T) {
	e := newMemEnv(t)
	author, other := e.newPerson(t, "active"), e.newPerson(t, "active")
	parent := edxSend(t, e, other, e.pub, "親")
	cases := []struct {
		name       string
		parentID   int64
		deleter    memP
		parentGone bool
	}{
		{"V1", 0, author, false},
		{"V2", parent.ID, author, false},
		{"V3", 0, e.ownerP(), false},
		{"V4", parent.ID, e.ownerP(), false},
		// 返信のあとに親も消えた（消されていない返信は残っていない）。「返信先が消えた」より「消されている」を先に返す。
		{"V5", parent.ID, author, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			key := wsKey(t)
			body := map[string]any{"body": "消される文", "client_key": key}
			if c.parentID != 0 {
				body["parent_id"] = c.parentID
			}
			before := edxLastChange(t, e, e.pub)
			if rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""), body, author.c, nil); rec.Code != http.StatusCreated {
				t.Fatalf("送信 = %d（%s）", rec.Code, rec.Body.String())
			}
			// 番号は、開いたままの画面（送る前に開いた）が聞く形で探す。
			var id int64
			if err := e.pool.QueryRow(t.Context(), `SELECT id FROM messages WHERE client_key = $1`, key).Scan(&id); err != nil {
				t.Fatal(err)
			}
			edxNoContent(t, edxDelete(t, e, c.deleter, e.pub, id), "削除")
			if c.parentGone {
				edxNoContent(t, edxDelete(t, e, other, e.pub, c.parentID), "親の削除")
			}

			find := func(p memP) *edxMsg {
				for _, m := range edxDecodeList(t, edxChanged(t, e, p, e.pub, before)).Messages {
					if m.ID == id {
						return &m
					}
				}
				return nil
			}
			if m := find(author); m == nil || !m.Deleted || m.ClientKey != key || m.Body != "" {
				t.Errorf("本人が聞いた変わった分 = %+v、ほしいのは、消された形・合言葉 %q つき", m, key)
			}
			if m := find(other); m == nil || !m.Deleted || m.ClientKey != "" {
				t.Errorf("ほかの人が聞いた変わった分 = %+v、ほしいのは、消された形・合言葉なし", m)
			}
			// もう一度送っても入れ直さず、「消されている」と断る。
			got := wsWantError(t, call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""), body, author.c, nil), http.StatusConflict, "message_deleted")
			if want := "送った文は、届いたあとに削除されました。"; got.Message != want {
				t.Errorf("断る文 = %q、ほしいのは %q（Q-688）", got.Message, want)
			}
		})
	}
}
