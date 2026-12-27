package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// 同じものを続けて作った時（L-105・Q-695）の、サーバーの表のテスト。表は docs/matrix-create-again.md。
// テストの名前の終わりは、表のマスの名前（行/列）と同じ。

// 結果の種類。
const (
	dupNew    = "作る"   // 201。1 つ増える
	dupReplay = "前のもの" // 200。前に作ったものが返り、増えない
	dupAsk    = "聞く"   // 409 recent_same。一番新しいものの番号が返り、増えない
	dupUsed   = "使えない" // 409 client_key_used。増えない
	dupLimit  = "上限"   // 409 invite_limit。増えない
)

// dupScene は、1 つの行の用意が終わった形。
type dupScene struct {
	h      http.Handler
	pool   *pgxpool.Pool
	c      *http.Cookie
	path   string
	name   string // ワークスペースの名前（招待リンクでは空）
	oldKey string // 前に作った時の合言葉
	newest int64  // 前に作ったものの番号（一番新しいもの。なければ 1）
	// もとからある数を数える SQL と、その引数。
	countSQL string
	countArg int64
}

func (s dupScene) post(t *testing.T, key string, afterID int64) *httptest.ResponseRecorder {
	t.Helper()
	body := map[string]any{"client_key": key}
	if s.name != "" {
		body["name"] = s.name
	}
	if afterID != 0 {
		body["after_id"] = afterID
	}
	return call(t, s.h, http.MethodPost, s.path, body, s.c, nil)
}

func (s dupScene) count(t *testing.T) int {
	t.Helper()
	return wsCount(t, s.pool, s.countSQL, s.countArg)
}

// dupAskJSON は、断りの中身。
type dupAskJSON struct {
	Code     string `json:"code"`
	Message  string `json:"message"`
	Existing *struct {
		ID                    int64  `json:"id"`
		Name                  string `json:"name"`
		GeneralConversationID int64  `json:"general_conversation_id"`
	} `json:"existing"`
}

func (s dupScene) check(t *testing.T, want, key string, afterID int64) {
	t.Helper()
	before := s.count(t)
	rec := s.post(t, key, afterID)
	added := s.count(t) - before
	wantAdded := 0
	if want == dupNew {
		wantAdded = 1
	}
	if added != wantAdded {
		t.Errorf("増えた数 = %d、ほしいのは %d（返事 %d %s）", added, wantAdded, rec.Code, rec.Body.String())
	}
	switch want {
	case dupNew:
		if rec.Code != http.StatusCreated {
			t.Errorf("ステータス = %d、ほしいのは 201（%s）", rec.Code, rec.Body.String())
		}
	case dupReplay:
		if rec.Code != http.StatusOK || dupMadeID(t, rec) != s.newest {
			t.Errorf("返事 = %d %s、ほしいのは 200 で番号 %d", rec.Code, rec.Body.String(), s.newest)
		}
	case dupAsk:
		wsWantError(t, rec, http.StatusConflict, "recent_same")
		if got := dupAskOf(t, rec); got.Existing == nil || got.Existing.ID != s.newest {
			t.Errorf("前に作ったもの = %s、ほしいのは番号 %d", rec.Body.String(), s.newest)
		}
	case dupUsed:
		wsWantError(t, rec, http.StatusConflict, "client_key_used")
	case dupLimit:
		wsWantError(t, rec, http.StatusConflict, "invite_limit")
	}
}

func dupAskOf(t *testing.T, rec *httptest.ResponseRecorder) dupAskJSON {
	t.Helper()
	var got dupAskJSON
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	return got
}

// dupMadeID は、作れた返事（ワークスペース・招待リンク）の番号。
func dupMadeID(t *testing.T, rec *httptest.ResponseRecorder) int64 {
	t.Helper()
	var b struct {
		Workspace struct {
			ID int64 `json:"id"`
		} `json:"workspace"`
		Invite struct {
			ID int64 `json:"id"`
		} `json:"invite"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Workspace.ID + b.Invite.ID
}

func dupMust(t *testing.T, rec *httptest.ResponseRecorder) int64 {
	t.Helper()
	if rec.Code != http.StatusCreated {
		t.Fatalf("用意の「作る」= %d（%s）", rec.Code, rec.Body.String())
	}
	return dupMadeID(t, rec)
}

func dupExec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if tag, err := pool.Exec(t.Context(), sql, args...); err != nil || tag.RowsAffected() == 0 {
		t.Fatalf("用意の書きかえ: %v（%d 行）%s", err, tag.RowsAffected(), sql)
	}
}

const (
	dupAgeWS     = `UPDATE workspaces SET created_at = now() - make_interval(secs => $2) WHERE id = $1`
	dupAgeInvite = `UPDATE invites SET created_at = now() - make_interval(secs => $2) WHERE id = $1`
	dupInWindow  = 599.0
	dupTooOld    = 601.0
)

// ---- ワークスペース ----

func dupWorkspaceScene(t *testing.T) dupScene {
	t.Helper()
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	return dupScene{h: h, pool: pool, c: c, path: "/api/workspaces", name: "開発", oldKey: wsKey(t), newest: 1,
		countSQL: `SELECT count(*) FROM workspaces WHERE created_by = $1`, countArg: wsUserID(t, pool, id)}
}

// giveAway は、ワークスペースのオーナーを別の人に譲った形にする（オーナーのままでは、やめることも、退出にされることもない）。
func (s *dupScene) giveAway(t *testing.T, ws int64) {
	t.Helper()
	other := newID(t)
	signup(t, s.h, other)
	uid := wsUserID(t, s.pool, other)
	dupExec(t, s.pool, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, ws, uid)
	dupExec(t, s.pool, `UPDATE workspaces SET owner_id = $2 WHERE id = $1`, ws, uid)
}

// leave は、譲ってから、作った人の参加の状態を変えた形にする。
func (s *dupScene) leave(t *testing.T, ws int64, status string) {
	t.Helper()
	s.giveAway(t, ws)
	dupExec(t, s.pool, `UPDATE workspace_members SET status = $3, kicked_at = CASE WHEN $3 = 'kicked' THEN now() END WHERE workspace_id = $1 AND user_id = $2`, ws, s.countArg, status)
}

func (s *dupScene) make(t *testing.T) {
	t.Helper()
	s.newest = dupMust(t, s.post(t, s.oldKey, 0))
}

func TestCreateDuplicateWorkspace(t *testing.T) {
	rows := []struct {
		name string
		set  func(t *testing.T, s *dupScene)
		want [4]string
	}{
		{"w-S0", func(*testing.T, *dupScene) {}, [4]string{dupNew, dupNew, dupNew, dupNew}},
		{"w-S1", func(t *testing.T, s *dupScene) { s.make(t) }, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"w-S2", func(t *testing.T, s *dupScene) {
			s.make(t)
			dupExec(t, s.pool, dupAgeWS, s.newest, dupInWindow-10) // 流している間に境目をこえないように、10 秒の余裕を持つ
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"w-S3", func(t *testing.T, s *dupScene) {
			s.make(t)
			dupExec(t, s.pool, dupAgeWS, s.newest, dupTooOld)
		}, [4]string{dupNew, dupReplay, dupNew, dupNew}},
		{"w-S4", func(t *testing.T, s *dupScene) { s.make(t); s.name = "開発 2" }, [4]string{dupNew, dupReplay, dupNew, dupNew}},
		{"w-S5", func(t *testing.T, s *dupScene) {
			s.make(t)
			s.leave(t, s.newest, "left")
		}, [4]string{dupNew, dupUsed, dupNew, dupNew}},
		{"w-S6", func(t *testing.T, s *dupScene) {
			s.make(t)
			s.giveAway(t, s.newest)
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"w-S7", func(t *testing.T, s *dupScene) {
			me := s.c
			s.c = signup(t, s.h, newID(t))
			s.make(t)
			s.c = me
		}, [4]string{dupNew, dupNew, dupNew, dupNew}},
		{"w-S8", func(t *testing.T, s *dupScene) {
			s.name = "ガ組" // 1 文字に組んだ形
			s.make(t)
			s.name = "  " + string([]rune{0x30AB, 0x3099}) + "組 " // カ＋濁点の形と、前後の空白
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"w-S9", func(t *testing.T, s *dupScene) { s.name = "Dev"; s.make(t); s.name = "dev" }, [4]string{dupNew, dupReplay, dupNew, dupNew}},
		{"w-S10", func(t *testing.T, s *dupScene) {
			s.make(t)
			s.oldKey = wsKey(t)
			s.newest = dupMust(t, s.post(t, s.oldKey, s.newest))
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"w-S11", func(t *testing.T, s *dupScene) {
			s.make(t)
			s.leave(t, s.newest, "left")
			dupExec(t, s.pool, `UPDATE workspace_members SET status = 'active', joined_at = now() WHERE workspace_id = $1 AND user_id = $2`, s.newest, s.countArg)
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"w-S12", func(t *testing.T, s *dupScene) {
			s.make(t)
			newer := dupMust(t, s.post(t, wsKey(t), s.newest))
			s.leave(t, newer, "left")
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"w-S13", func(t *testing.T, s *dupScene) {
			me := s.c
			s.c = signup(t, s.h, newID(t))
			s.make(t)
			s.c = me
			dupExec(t, s.pool, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, s.newest, s.countArg)
			dupExec(t, s.pool, `UPDATE workspaces SET owner_id = $2 WHERE id = $1`, s.newest, s.countArg) // 譲られてオーナーになっていても、作ったのは自分でない
		}, [4]string{dupNew, dupNew, dupNew, dupNew}},
		{"w-S14", func(t *testing.T, s *dupScene) {
			s.make(t)
			s.leave(t, s.newest, "kicked")
		}, [4]string{dupNew, dupUsed, dupNew, dupNew}},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) { dupColumns(t, dupWorkspaceScene, r.set, r.want) })
	}
}

// dupColumns は、1 つの行を、4 つの送り方で確かめる（列ごとに、別の人で用意し直す）。
func dupColumns(t *testing.T, base func(*testing.T) dupScene, set func(*testing.T, *dupScene), want [4]string) {
	for i, w := range want {
		t.Run(fmt.Sprintf("E%d", i+1), func(t *testing.T) {
			s := base(t)
			set(t, &s)
			key, after := wsKey(t), int64(0)
			switch i {
			case 1:
				key = s.oldKey
			case 2:
				after = s.newest
			case 3:
				after = max(s.newest-1, 1)
			}
			s.check(t, w, key, after)
		})
	}
}

// ---- 招待リンク ----

func dupInviteScene(t *testing.T) dupScene {
	t.Helper()
	e := newIvEnv(t)
	return dupScene{h: e.h, pool: e.pool, c: e.owner, path: ivInvitesPath(e.wid), oldKey: wsKey(t), newest: 1,
		countSQL: `SELECT count(*) FROM invites WHERE workspace_id = $1`, countArg: e.wid}
}

// fill は、10 分より前に作った、使えるリンクを n 個足す（番号は、あとから作るものより小さい）。
func (s *dupScene) fill(t *testing.T, n int) {
	t.Helper()
	for range n {
		s.oldKey = wsKey(t)
		s.make(t)
		dupExec(t, s.pool, dupAgeInvite, s.newest, dupTooOld)
	}
}

func TestCreateDuplicateInvite(t *testing.T) {
	rows := []struct {
		name string
		set  func(t *testing.T, s *dupScene)
		want [4]string
	}{
		{"i-R0", func(*testing.T, *dupScene) {}, [4]string{dupNew, dupNew, dupNew, dupNew}},
		{"i-R1", func(t *testing.T, s *dupScene) { s.make(t) }, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"i-R2", func(t *testing.T, s *dupScene) {
			s.make(t)
			dupExec(t, s.pool, dupAgeInvite, s.newest, dupInWindow-10)
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"i-R3", func(t *testing.T, s *dupScene) { s.fill(t, 1) }, [4]string{dupNew, dupReplay, dupNew, dupNew}},
		{"i-R4", func(t *testing.T, s *dupScene) {
			s.make(t)
			dupExec(t, s.pool, `UPDATE invites SET revoked_at = now() WHERE id = $1`, s.newest)
		}, [4]string{dupNew, dupUsed, dupNew, dupNew}},
		{"i-R5", func(t *testing.T, s *dupScene) {
			s.make(t)
			other := newID(t)
			c := signup(t, s.h, other)
			uid := wsUserID(t, s.pool, other)
			dupExec(t, s.pool, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, s.countArg, uid)
			dupExec(t, s.pool, `UPDATE workspaces SET owner_id = $2 WHERE id = $1`, s.countArg, uid)
			s.c = c
		}, [4]string{dupNew, dupNew, dupNew, dupNew}},
		{"i-R6", func(t *testing.T, s *dupScene) {
			here := s.path
			s.path = ivInvitesPath(wsMustCreate(t, s.h, s.c, "もう 1 つの場所").Workspace.ID)
			s.make(t)
			s.path = here
		}, [4]string{dupNew, dupUsed, dupNew, dupNew}},
		{"i-R7", func(t *testing.T, s *dupScene) {
			s.make(t)
			s.oldKey = wsKey(t)
			s.newest = dupMust(t, s.post(t, s.oldKey, s.newest))
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"i-R8", func(t *testing.T, s *dupScene) { s.fill(t, 10) }, [4]string{dupLimit, dupReplay, dupLimit, dupLimit}},
		{"i-R9", func(t *testing.T, s *dupScene) {
			s.fill(t, 9)
			s.oldKey = wsKey(t)
			s.make(t)
		}, [4]string{dupLimit, dupReplay, dupLimit, dupLimit}},
		{"i-R10", func(t *testing.T, s *dupScene) {
			s.make(t)
			newer := dupMust(t, s.post(t, wsKey(t), s.newest))
			dupExec(t, s.pool, `UPDATE invites SET revoked_at = now() WHERE id = $1`, newer)
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
		{"i-R11", func(t *testing.T, s *dupScene) {
			s.make(t)
			other := newID(t)
			signup(t, s.h, other)
			dupExec(t, s.pool, `UPDATE workspaces SET owner_id = $2 WHERE id = $1`, s.countArg, wsUserID(t, s.pool, other))
			dupExec(t, s.pool, `UPDATE workspaces SET owner_id = created_by WHERE id = $1`, s.countArg)
		}, [4]string{dupAsk, dupReplay, dupNew, dupAsk}},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) { dupColumns(t, dupInviteScene, r.set, r.want) })
	}
}
