package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// L-65 の PR-1 の場面 U-02・U-03（DB 設計書 5.3・3 章「未読の出し方」の読み方）：受け口の返事の `[]`。
// 未読を 1 つの SQL 文で読む作りに変えても、返事の形（null でなく []）は変わらない。
// 根拠は設計書だけ。newMemEnv・newPerson・unxGetRaw は、同じパッケージの既存のテストのもの。

type l65UnreadBody struct {
	Workspaces []struct {
		WorkspaceID   int64             `json:"workspace_id"`
		Conversations []json.RawMessage `json:"conversations"`
	} `json:"workspaces"`
}

// U-02：入っているワークスペースが 0 の人。返事の workspaces は [] （null ではない）。
func TestL65_U02_NoWorkspacesReturnsEmptyArray(t *testing.T) {
	e := newMemEnv(t)
	outsider := e.newPerson(t, "none") // 登録だけして、どのワークスペースにも入っていない人
	rec := unxGetRaw(t, e, outsider)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/unread = %d（%s）", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"workspaces":[]`) {
		t.Errorf("返事 = %s、workspaces は [] のはず（null ではない）", rec.Body.String())
	}
	var b l65UnreadBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if b.Workspaces == nil || len(b.Workspaces) != 0 {
		t.Errorf("workspaces = %#v、空の並び（null でない）のはず", b.Workspaces)
	}
}

// U-03：入っているワークスペースのうち、未読のないものも返す。conversations は [] （null ではない）。
// 未読のあるワークスペースと、ないワークスペースの両方に入っている人で、ないほうの形を見る。
func TestL65_U03_WorkspaceWithoutUnreadHasEmptyConversations(t *testing.T) {
	e := newMemEnv(t)
	p := e.newPerson(t, "active")
	// 1 つ目のワークスペースには未読がある（オーナーが、p の入っているチャンネルに送る）。
	thxMain(t, e, e.ownerP(), e.pub, "未読を作る")
	// 2 つ目のワークスペース（未読なし）にも、同じ人が入っている。
	e2 := e.fresh(t)
	wsExec(t, e2.chnEnv, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e2.wid, p.id)
	wsExec(t, e2.chnEnv, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e2.cid, p.id)

	rec := unxGetRaw(t, e, p)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/unread = %d（%s）", rec.Code, rec.Body.String())
	}
	var b l65UnreadBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	seen := map[int64]int{} // ワークスペースの番号 → 返った会話の数（返った印）
	for _, ws := range b.Workspaces {
		if ws.Conversations == nil {
			t.Errorf("ワークスペース %d の conversations が null（[] のはず）", ws.WorkspaceID)
		}
		seen[ws.WorkspaceID] = len(ws.Conversations)
	}
	if n, ok := seen[e.wid]; !ok || n == 0 {
		t.Errorf("未読のあるワークスペース %d = %d 件（入っている %v）、1 件以上のはず", e.wid, n, ok)
	}
	if n, ok := seen[e2.wid]; !ok || n != 0 {
		t.Errorf("未読のないワークスペース %d = %d 件（入っている %v）、返事には入り、会話は [] のはず", e2.wid, n, ok)
	}
	if !strings.Contains(rec.Body.String(), `"conversations":[]`) {
		t.Errorf("返事 = %s、未読のないワークスペースは conversations が [] のはず", rec.Body.String())
	}
}
