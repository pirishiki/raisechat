package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// L-65 の PR-1 の場面 S-06 の受け口の返事（DB 設計書 5.3・5 章「鍵を持つ間の往復」の ⑦）：
// 添付なしで送ると、返事の attachments は [] （null ではない）。送るときの添付の読み込みを省く作りにしても、返事の形は変わらない。
// 根拠は設計書だけ。newMsgEnv・wsKey・call・msgPath は、同じパッケージの既存のテストのもの。

func TestL65_S06_SendWithoutAttachmentsReturnsEmptyArray(t *testing.T) {
	e := newMsgEnv(t)

	// 本流の送信。
	rec := e.post(t, "添付なし", wsKey(t))
	if rec.Code != http.StatusCreated {
		t.Fatalf("送るのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"attachments":[]`) {
		t.Errorf("返事 = %s、attachments は [] のはず（null ではない）", rec.Body.String())
	}
	var sent struct {
		Message struct {
			ID          int64             `json:"id"`
			Attachments []json.RawMessage `json:"attachments"`
		} `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &sent); err != nil {
		t.Fatal(err)
	}
	if sent.Message.Attachments == nil || len(sent.Message.Attachments) != 0 {
		t.Errorf("attachments = %#v、空の並び（null でない）のはず", sent.Message.Attachments)
	}

	// 返信の送信も同じ。
	rec = call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""),
		map[string]any{"body": "返信", "client_key": wsKey(t), "parent_id": sent.Message.ID}, e.c, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("返信のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"attachments":[]`) {
		t.Errorf("返信の返事 = %s、attachments は [] のはず（null ではない）", rec.Body.String())
	}
}
