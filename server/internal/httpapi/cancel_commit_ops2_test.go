package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
)

// L-47：DB 設計書 5.1 の D1-1・D1-2・D1-3 の表の見出しに並んだ操作のうち、cancel_commit_test.go の cxOpsD11・D12・D13 に
// まだなかったもの。段階（TestCancelD11StageA など）の見方は同じ。

// cxInvite は、オーナーが招待リンクを 1 つ作って、その番号と合言葉（token）を返す。
func cxInvite(t *testing.T, e cxEnv) (int64, string) {
	t.Helper()
	rec := call(t, e.h, http.MethodPost, e.base()+"/invites", map[string]string{"client_key": wsKey(t)}, e.c, expectHeader(e.uid))
	if rec.Code != http.StatusCreated {
		t.Fatalf("招待リンクの前準備 = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Invite struct {
			ID    int64  `json:"id"`
			Token string `json:"token"`
		} `json:"invite"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Invite.ID, b.Invite.Token
}

// D1-1（確定のあとで知らせる相手を調べる）の、続き。
var cxOpsD11More = []cxOp{
	{"メッセージの編集", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		m := edxSend(t, e.memEnv, p, e.pub, "編集の元")
		return cxCase{
			method: http.MethodPost, path: edxPath(e.memEnv, e.pub, "/"+itoa(m.ID)+"/edit"), ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]any{"body": "直した文", "base": 0}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM messages WHERE id = $1 AND edited_at IS NOT NULL`, m.ID),
			others: []memP{e.ownerP()}, ownTab: true,
		}
	}},
	{"メッセージの削除", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		m := edxSend(t, e.memEnv, p, e.pub, "削除の元")
		return cxCase{
			method: http.MethodPost, path: edxPath(e.memEnv, e.pub, "/"+itoa(m.ID)+"/delete"), ctype: "application/json", who: p, expectUser: true,
			okCode: http.StatusNoContent,
			state:  cxCount(t, e, `SELECT count(*) FROM messages WHERE id = $1 AND deleted_at IS NOT NULL`, m.ID),
			others: []memP{e.ownerP()}, ownTab: true,
		}
	}},
	{"リアクションを外す", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		m := edxSend(t, e.memEnv, p, e.pub, "リアクションの元")
		if rec := rxxPost(t, e.memEnv, p, e.pub, m.ID, "add", map[string]string{"emoji": rxxThumbs}); rec.Code != http.StatusOK {
			t.Fatalf("前準備のリアクション = %d", rec.Code)
		}
		return cxCase{
			method: http.MethodPost, path: rxxPath(e.memEnv, e.pub, m.ID, "remove"), ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]string{"emoji": rxxThumbs}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM reactions WHERE message_id = $1`, m.ID),
			others: []memP{e.ownerP()}, ownTab: true,
		}
	}},
	{"チャンネルを抜ける", func(t *testing.T, e cxEnv) cxCase {
		pub2 := e.mustCreate(t, "pub-leave", false).ID
		p := e.newPerson(t, "active")
		if rec := e.act(t, p.c, pub2, "join", nil); rec.Code != http.StatusOK {
			t.Fatalf("前準備の参加 = %d", rec.Code)
		}
		return cxCase{
			method: http.MethodPost, path: e.convPath(pub2, "leave"), ctype: "application/json", who: p, expectUser: true,
			okCode: http.StatusNoContent,
			state:  cxCount(t, e, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, pub2, p.id),
			others: []memP{e.ownerP()}, ownTab: true,
		}
	}},
	{"チャンネルへの招待", func(t *testing.T, e cxEnv) cxCase {
		c, id := e.addMember(t) // ワークスペースにだけ入っている人（priv には入っていない）
		p := memP{c, id}
		return cxCase{
			method: http.MethodPost, path: e.convPath(e.priv, "members"), ctype: "application/json", who: e.ownerP(), expectUser: true,
			body:   cxJSON(t, map[string]any{"user_id": p.id}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.priv, p.id),
			others: []memP{p}, ownTab: true,
		}
	}},
	{"プロフィールの保存", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		name := "保存" + wsKey(t)[1:5]
		return cxCase{
			method: http.MethodPost, path: "/api/me/profile", ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]any{"base_version": 1, "display_name": name}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM users WHERE id = $1 AND display_name = $2`, p.id, name),
			// 知らせの相手は設計書にない（報告の「あいまいな所」）。確定した番号と結果だけを見る。
		}
	}},
	{"プロフィールの保存の締め", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		return cxCase{
			method: http.MethodPost, path: "/api/me/profile/settle", ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]any{"base_version": 1, "display_name": "入っていない名前"}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM users WHERE id = $1 AND profile_version = 2`, p.id),
			// 値は変わらないので、だれにも知らせない。
		}
	}},
}

// D1-2（確定と同じまとまりで相手を調べ済み）の、続き。
var cxOpsD12More = []cxOp{
	{"ワークスペースをやめる", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		return cxCase{
			method: http.MethodPost, path: e.base() + "/leave", ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]string{"client_key": wsKey(t)}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, e.wid, p.id),
			others: []memP{e.ownerP()}, ownTab: true,
		}
	}},
	{"オーナーを譲る", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		return cxCase{
			method: http.MethodPost, path: e.base() + "/owner", ctype: "application/json", who: e.ownerP(), expectUser: true,
			body:   cxJSON(t, map[string]any{"user_id": p.id, "client_key": wsKey(t)}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM workspaces WHERE id = $1 AND owner_id = $2`, e.wid, p.id),
			others: []memP{p}, ownTab: true,
		}
	}},
	{"既読", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		m := edxSend(t, e.memEnv, e.ownerP(), e.pub, "既読の元")
		return cxCase{
			method: http.MethodPost, path: e.convPath(e.pub, "read"), ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]any{"seq": m.Seq}),
			okCode: http.StatusOK,
			state: func() string {
				return itoa(int64(wsCount(t, e.pool, `SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.pub, p.id)))
			},
			ownTab: true,
		}
	}},
	{"招待リンクで入る", func(t *testing.T, e cxEnv) cxCase {
		_, token := cxInvite(t, e)
		c, id := e.outsider(t)
		p := memP{c, id}
		return cxCase{
			method: http.MethodPost, path: "/api/invites/" + token + "/join", ctype: "application/json", who: p, expectUser: true,
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, e.wid, p.id),
			// 招待リンクで入っても知らせは来ない（機能定義書 F-11 の「閉じる」の前の確かめ）ので、知らせの見張りは付けない。
		}
	}},
}

// D1-3（知らせなし）の、続き。
var cxOpsD13More = []cxOp{
	{"招待リンクを無効にする", func(t *testing.T, e cxEnv) cxCase {
		iid, _ := cxInvite(t, e)
		return cxCase{
			method: http.MethodPost, path: e.base() + "/invites/" + itoa(iid) + "/revoke", ctype: "application/json", who: e.ownerP(), expectUser: true,
			okCode: http.StatusNoContent,
			state:  cxCount(t, e, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NOT NULL`, iid),
		}
	}},
	{"送る前の添付を消す", func(t *testing.T, e cxEnv) cxCase {
		up, _, p := cxUploadCase(t, e)
		rec := up.serve(e.h, context.Background())
		if rec.Code != http.StatusCreated {
			t.Fatalf("前準備のアップロード = %d（%s）", rec.Code, rec.Body.String())
		}
		att := atxDecodeAtt(t, rec)
		return cxCase{
			method: http.MethodPost, path: "/api/attachments/" + itoa(att.ID) + "/delete", who: p,
			okCode: http.StatusNoContent,
			state:  cxCount(t, e, `SELECT count(*) FROM attachments WHERE id = $1`, att.ID),
		}
	}},
	{"保存前のアバターを消す", func(t *testing.T, e cxEnv) cxCase {
		up, p, _ := cxAvatarUp().mk(t, e)
		rec := up.serve(e.h, context.Background())
		if rec.Code != http.StatusCreated {
			t.Fatalf("前準備のアップロード = %d（%s）", rec.Code, rec.Body.String())
		}
		var b struct {
			ID int64 `json:"id"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.ID == 0 {
			t.Fatalf("アップロードの返事 = %s", rec.Body.String())
		}
		return cxCase{
			method: http.MethodPost, path: "/api/me/avatar-uploads/" + itoa(b.ID) + "/delete", who: p, expectUser: true,
			okCode: http.StatusNoContent,
			state:  cxCount(t, e, `SELECT count(*) FROM avatar_uploads WHERE id = $1`, b.ID),
		}
	}},
	{"アップロードの取り消し", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		key := "h1-" + wsKey(t)
		return cxCase{
			method: http.MethodPost, path: "/api/attachment-uploads/" + key + "/cancel", who: p,
			okCode: http.StatusNoContent,
			state:  cxCount(t, e, `SELECT count(*) FROM upload_cancels WHERE uploader_id = $1 AND upload_key = $2`, p.id, key),
		}
	}},
}

func TestCancelD11MoreStageA(t *testing.T) { newCxEnv(t).runStagesA(t, cxOpsD11More, true) }
func TestCancelD12MoreStageA(t *testing.T) { newCxEnv(t).runStagesA(t, cxOpsD12More, true) }
func TestCancelD13MoreStageA(t *testing.T) { newCxEnv(t).runStagesA(t, cxOpsD13More, false) }
