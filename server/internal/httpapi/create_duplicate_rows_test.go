package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// 同じものを続けて作った時（L-105・Q-695）の、同時（C の行）と入力（H の行）のテスト。表は docs/matrix-create-again.md。

// dupCodes は、返事の番号ごとの数。
func dupCodes(recs []*httptest.ResponseRecorder) map[int]int {
	m := map[int]int{}
	for _, r := range recs {
		m[r.Code]++
	}
	return m
}

// dupAsked は、「聞く」（recent_same）で断られた返事の数（ほかの理由の 409 は数えない）。
func dupAsked(t *testing.T, recs []*httptest.ResponseRecorder) int {
	t.Helper()
	n := 0
	for _, r := range recs {
		if r.Code == http.StatusConflict && dupAskOf(t, r).Code == "recent_same" {
			n++
		}
	}
	return n
}

// dupTogether は、n 本を同時に送り、返事を返す。
func dupTogether(t *testing.T, s dupScene, n int, afterID int64, sameKey bool) []*httptest.ResponseRecorder {
	t.Helper()
	fns := make([]func() *httptest.ResponseRecorder, n)
	shared := wsKey(t)
	for i := range fns {
		key := shared
		if !sameKey {
			key = wsKey(t)
		}
		fns[i] = func() *httptest.ResponseRecorder { return s.post(t, key, afterID) }
	}
	return memRace(t, t.Name(), fns...)
}

// dupLockUser は、tx で、その人の行に FOR NO KEY UPDATE の鍵をかける。
func dupLockUser(uid int64) func(context.Context, pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var x int64
		return tx.QueryRow(ctx, `SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE`, uid).Scan(&x)
	}
}

func TestCreateDuplicateRows(t *testing.T) {
	bases := []struct {
		name string
		base func(*testing.T) dupScene
		// 作る処理が最初に取る鍵。
		lock func(dupScene) func(context.Context, pgx.Tx) error
	}{
		{"w", dupWorkspaceScene, func(s dupScene) func(context.Context, pgx.Tx) error { return dupLockUser(s.countArg) }},
		{"i", dupInviteScene, func(s dupScene) func(context.Context, pgx.Tx) error { return memLockWorkspace(s.countArg) }},
	}
	for _, b := range bases {
		// C1：合言葉のちがう 8 本が同時 → 1 つだけでき、あとは全部「聞く」。
		t.Run(b.name+"-C1", func(t *testing.T) {
			s := b.base(t)
			recs := dupTogether(t, s, 8, 0, false)
			if got := dupCodes(recs); got[201] != 1 || dupAsked(t, recs) != 7 || s.count(t) != 1 {
				t.Errorf("返事 = %v・できた数 %d、ほしいのは 201 が 1・409 が 7・1 つ", got, s.count(t))
			}
		})
		// C2：同じものを見せられた 8 本が、同時に「もう 1 つ作る」→ 増えるのは 1 つだけ。
		t.Run(b.name+"-C2", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			recs := dupTogether(t, s, 8, s.newest, false)
			if got := dupCodes(recs); got[201] != 1 || dupAsked(t, recs) != 7 || s.count(t) != 2 {
				t.Errorf("返事 = %v・できた数 %d、ほしいのは 201 が 1・409 が 7・2 つ", got, s.count(t))
			}
		})
		// C3：同じ合言葉の 8 本が同時 → 1 つだけでき、あとは前のものが返る（「聞く」にならない）。
		t.Run(b.name+"-C3", func(t *testing.T) {
			s := b.base(t)
			if got := dupCodes(dupTogether(t, s, 8, 0, true)); got[201] != 1 || got[200] != 7 || s.count(t) != 1 {
				t.Errorf("返事 = %v・できた数 %d、ほしいのは 201 が 1・200 が 7・1 つ", got, s.count(t))
			}
		})
		// C4：必ず重なる形。鍵の前で 2 本が並ぶ → 先のものができ、あとのものは、それを見て「聞く」。
		t.Run(b.name+"-C4", func(t *testing.T) {
			s := b.base(t)
			k1, k2 := wsKey(t), wsKey(t)
			res := memOrdered(t, t.Name(), b.lock(s), []memStep{
				{"1 つ目", true, func() *httptest.ResponseRecorder { return s.post(t, k1, 0) }},
				{"2 つ目", true, func() *httptest.ResponseRecorder { return s.post(t, k2, 0) }},
			}, nil)
			if res[0].Code != 201 || res[1].Code != 409 || s.count(t) != 1 {
				t.Fatalf("返事 = %d・%d、できた数 %d", res[0].Code, res[1].Code, s.count(t))
			}
			if got := dupAskOf(t, res[1]); got.Code != "recent_same" || got.Existing == nil || got.Existing.ID != dupMadeID(t, res[0]) {
				t.Errorf("2 つ目の断り = %s、ほしいのは 1 つ目の番号", res[1].Body.String())
			}
		})
		// C5：先の 1 本（同じ合言葉のやり直しのもと）が鍵を待っている間に、やり直しが届く → 前のものが返る。
		t.Run(b.name+"-C5", func(t *testing.T) {
			s := b.base(t)
			k := wsKey(t)
			send := func() *httptest.ResponseRecorder { return s.post(t, k, 0) }
			res := memOrdered(t, t.Name(), b.lock(s), []memStep{{"1 つ目", true, send}, {"やり直し", true, send}}, nil)
			if res[0].Code != 201 || res[1].Code != 200 || s.count(t) != 1 {
				t.Errorf("返事 = %d・%d、できた数 %d、ほしいのは 201・200・1 つ", res[0].Code, res[1].Code, s.count(t))
			}
		})
		// C6：2 つ目ができたあとに、遅れていた 1 つ目が届く → 1 つ目が「聞く」になり、増えない。
		t.Run(b.name+"-C6", func(t *testing.T) {
			s := b.base(t)
			late := wsKey(t)
			s.make(t)
			s.check(t, dupAsk, late, 0)
		})
		// C7：「もう 1 つ作る」が届いていたのに返事がなく、同じ合言葉で（番号なしで）やり直す → 前のものが返る（K6）。
		t.Run(b.name+"-C7", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			s.oldKey = wsKey(t)
			s.newest = dupMust(t, s.post(t, s.oldKey, s.newest))
			s.check(t, dupReplay, s.oldKey, 0)
		})
		// C8：「もう 1 つ作る」が届いていなくて、同じ合言葉で（番号なしで）やり直す → また「聞く」（K6）。
		t.Run(b.name+"-C8", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			s.check(t, dupAsk, wsKey(t), 0)
		})
		// C9：「聞く」と断られた合言葉を、もう一度そのまま送る → 覚えられていないので、また「聞く」。見せた番号を付ければ作れる。
		t.Run(b.name+"-C9", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			k := wsKey(t)
			s.check(t, dupAsk, k, 0)
			s.check(t, dupAsk, k, 0)
			s.check(t, dupNew, k, s.newest)
		})
		// C14：見せられた一番新しいものが、もうない（無効・やめた）。その番号で「もう 1 つ作る」→ 残りは見せたものより古いので、作れる。
		t.Run(b.name+"-C14", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			newer := dupMust(t, s.post(t, wsKey(t), s.newest))
			if b.name == "w" {
				s.leave(t, newer, "left")
			} else {
				dupExec(t, s.pool, `UPDATE invites SET revoked_at = now() WHERE id = $1`, newer)
			}
			s.check(t, dupNew, wsKey(t), newer)
		})
		// C15：同じ合言葉・同じ番号の「もう 1 つ作る」が 2 回届く（通信のやり直し）→ 1 つだけ増え、2 回目は前のもの。
		t.Run(b.name+"-C15", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			if got := dupCodes(dupTogether(t, s, 8, s.newest, true)); got[201] != 1 || got[200] != 7 || s.count(t) != 2 {
				t.Errorf("返事 = %v・できた数 %d、ほしいのは 201 が 1・200 が 7・2 つ", got, s.count(t))
			}
		})
		// C16：作った時刻は、鍵を取ったあとの時刻（鍵を持つほうが確定する直前の時刻より、あと）。
		t.Run(b.name+"-C16", func(t *testing.T) {
			s := b.base(t)
			k := wsKey(t)
			var released time.Time
			res := memOrdered(t, t.Name(), b.lock(s), []memStep{{"作る", true, func() *httptest.ResponseRecorder { return s.post(t, k, 0) }}},
				func(ctx context.Context, tx pgx.Tx) error {
					return tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&released)
				})
			table := map[string]string{"w": "workspaces", "i": "invites"}[b.name]
			if n := wsCount(t, s.pool, `SELECT count(*) FROM `+table+` WHERE id = $1 AND created_at >= $2`, dupMadeID(t, res[0]), released); n != 1 {
				t.Error("作った時刻が、鍵を待つ前の時刻になっている")
			}
		})
		// C17：10 分は、鍵を取ったあとの時刻で数える。待っている間に 10 分を 100 万分の 1 秒だけこえた → 作る。
		// 鍵を待つ前の時刻（now()）で数えると、まだ 10 分たっていないので「聞く」になり、落ちる。
		t.Run(b.name+"-C17", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			k := wsKey(t)
			table := map[string]string{"w": "workspaces", "i": "invites"}[b.name]
			res := memOrdered(t, t.Name(), b.lock(s), []memStep{{"作る", true, func() *httptest.ResponseRecorder { return s.post(t, k, 0) }}},
				func(ctx context.Context, tx pgx.Tx) error {
					_, err := tx.Exec(ctx, `UPDATE `+table+` SET created_at = clock_timestamp() - interval '600.000001 seconds' WHERE id = $1`, s.newest)
					return err
				})
			if res[0].Code != http.StatusCreated || s.count(t) != 2 {
				t.Errorf("返事 = %d %s・できた数 %d、ほしいのは 201・2 つ", res[0].Code, res[0].Body.String(), s.count(t))
			}
		})
		// H1：断りの中身。一番新しいものの番号と、前の版の画面にも出せる文。招待リンクの文字は返さない。
		t.Run(b.name+"-H1", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			rec := s.post(t, wsKey(t), 0)
			wsWantError(t, rec, http.StatusConflict, "recent_same")
			got := dupAskOf(t, rec)
			want := "招待リンクは、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、画面を読み込み直してから、もう一度作ってください。"
			if s.name != "" {
				want = "『開発』は、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、画面を読み込み直してから、もう一度作ってください。"
				if got.Existing == nil || got.Existing.Name != "開発" || got.Existing.GeneralConversationID == 0 {
					t.Errorf("前に作ったもの = %s", rec.Body.String())
				}
			} else if strings.Contains(rec.Body.String(), "token") {
				t.Errorf("断りに、リンクの文字が入っている: %s", rec.Body.String())
			}
			if got.Message != want {
				t.Errorf("文 = %q、ほしいのは %q", got.Message, want)
			}
		})
		// H2：番号の形がおかしい（文字・小数・大きすぎる）→ 400。作らない。
		t.Run(b.name+"-H2", func(t *testing.T) {
			s := b.base(t)
			for _, v := range []string{`"1"`, `1.5`, `99999999999999999999`, `{}`} {
				body := `{"name":"開発","client_key":"` + wsKey(t) + `","after_id":` + v + `}`
				wsWantError(t, call(t, s.h, http.MethodPost, s.path, body, s.c, nil), http.StatusBadRequest, "bad_request")
			}
			if n := s.count(t); n != 0 {
				t.Errorf("できた数 = %d、ほしいのは 0", n)
			}
		})
		// H3：番号が負・0・null → 付けていないのと同じ（聞く）。
		t.Run(b.name+"-H3", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			for _, v := range []string{`-1`, `0`, `null`} {
				body := `{"name":"開発","client_key":"` + wsKey(t) + `","after_id":` + v + `}`
				wsWantError(t, call(t, s.h, http.MethodPost, s.path, body, s.c, nil), http.StatusConflict, "recent_same")
			}
		})
		// H4：ログインしていない・別の人に入れ替わったタブ → 「聞く」より先に断る（ほかの人のことを教えない）。
		t.Run(b.name+"-H4", func(t *testing.T) {
			s := b.base(t)
			s.make(t)
			me := s.c
			s.c = nil
			wsWantError(t, s.post(t, wsKey(t), 0), http.StatusUnauthorized, "unauthenticated")
			body := map[string]any{"name": "開発", "client_key": wsKey(t)}
			rec := call(t, s.h, http.MethodPost, s.path, body, me, map[string]string{expectedUserHeader: "999999999"})
			wsWantError(t, rec, http.StatusConflict, codeUserChanged)
		})
	}

	// w-C10：作るのと、同じ人のプロフィールの保存が同時（同じ人の行の鍵）→ どちらも済む。
	t.Run("w-C10", func(t *testing.T) {
		s := dupWorkspaceScene(t)
		for range 10 {
			s.name = "名前 " + newID(t)
			res := memRace(t, t.Name(),
				func() *httptest.ResponseRecorder { return s.post(t, wsKey(t), 0) },
				func() *httptest.ResponseRecorder {
					return call(t, s.h, http.MethodPost, "/api/me/profile", map[string]any{"status_text": s.name}, s.c, nil)
				})
			if res[0].Code != 201 || res[1].Code != 200 {
				t.Fatalf("返事 = %d（%s）・%d（%s）", res[0].Code, res[0].Body.String(), res[1].Code, res[1].Body.String())
			}
		}
	})
	// w-C11：先の 1 本が、行を入れたあとで取り消された → 待っていた 2 本目が作る（「聞く」にならない）。
	t.Run("w-C11", func(t *testing.T) {
		s := dupWorkspaceScene(t)
		k := wsKey(t)
		res := memOrdered(t, t.Name(), func(ctx context.Context, tx pgx.Tx) error {
			if err := dupLockUser(s.countArg)(ctx, tx); err != nil {
				return err
			}
			// 行を入れたまま、2 つ目を待たせる。確定の直前に、まとまりの途中の印まで戻す（取り消された 1 本目と同じ形）。
			if _, err := tx.Exec(ctx, `SAVEPOINT a`); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `WITH w AS (INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ('開発', $1, $1, $2) RETURNING id)
				INSERT INTO workspace_members (workspace_id, user_id, status) SELECT id, $1, 'active' FROM w`, s.countArg, wsKey(t))
			return err
		}, []memStep{{"2 つ目", true, func() *httptest.ResponseRecorder { return s.post(t, k, 0) }}}, func(ctx context.Context, tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT a`)
			return err
		})
		if res[0].Code != 201 || s.count(t) != 1 {
			t.Errorf("返事 = %d、できた数 %d、ほしいのは 201・1 つ", res[0].Code, s.count(t))
		}
	})
	// i-C12：「もう 1 つ作る」が鍵を待つ間に、オーナーを譲った → 作らずに「見つかりません」。
	t.Run("i-C12", func(t *testing.T) {
		s := dupInviteScene(t)
		s.make(t)
		other := newID(t)
		signup(t, s.h, other)
		uid := wsUserID(t, s.pool, other)
		k := wsKey(t)
		res := memOrdered(t, t.Name(), memLockWorkspace(s.countArg),
			[]memStep{{"もう 1 つ作る", true, func() *httptest.ResponseRecorder { return s.post(t, k, s.newest) }}},
			func(ctx context.Context, tx pgx.Tx) error {
				_, err := tx.Exec(ctx, `UPDATE workspaces SET owner_id = $2 WHERE id = $1`, s.countArg, uid)
				return err
			})
		if res[0].Code != 404 || s.count(t) != 1 {
			t.Errorf("返事 = %d、できた数 %d、ほしいのは 404・1 つ", res[0].Code, s.count(t))
		}
	})
	// w-C13：続けて別の名前を 8 本同時 → 全部できる（鍵で待つだけで、断らない）。
	t.Run("w-C13", func(t *testing.T) {
		s := dupWorkspaceScene(t)
		fns := make([]func() *httptest.ResponseRecorder, 8)
		for i := range fns {
			one := s
			one.name = "場所 " + itoa(int64(i))
			key := wsKey(t)
			fns[i] = func() *httptest.ResponseRecorder { return one.post(t, key, 0) }
		}
		if got := dupCodes(memRace(t, t.Name(), fns...)); got[201] != 8 || s.count(t) != 8 {
			t.Errorf("返事 = %v・できた数 %d、ほしいのは 201 が 8・8 つ", got, s.count(t))
		}
	})
	// w-H5：名前が決まりに合わない → 「聞く」より先に、入力の理由。
	t.Run("w-H5", func(t *testing.T) {
		s := dupWorkspaceScene(t)
		s.make(t)
		s.name = strings.Repeat("あ", 51)
		wsWantError(t, s.post(t, wsKey(t), 0), http.StatusUnprocessableEntity, codeValidation)
	})
	// w-H6：50 文字ちょうど・絵文字・記号の入った名前でも、同じと分かる。
	t.Run("w-H6", func(t *testing.T) {
		for _, name := range []string{strings.Repeat("あ", 50), "👨‍👩‍👧 家族", `100% _\ '"`} {
			s := dupWorkspaceScene(t)
			s.name = name
			s.make(t)
			s.check(t, dupAsk, wsKey(t), 0)
		}
	})
	// w-H7：10 分以内に別の名前を 60 個作っていても、同じ名前だけを見つける。
	t.Run("w-H7", func(t *testing.T) {
		s := dupWorkspaceScene(t)
		s.make(t)
		// メンバーの行も入れる（入れないと、「今もメンバー」の決まりだけで外れ、名前を見ているかが分からない）。
		dupExec(t, s.pool, `WITH w AS (INSERT INTO workspaces (name, owner_id, created_by, client_key)
			SELECT '場所 ' || n, $1, $1, 'dup-many-names-' || n FROM generate_series(1, 60) n RETURNING id)
			INSERT INTO workspace_members (workspace_id, user_id, status) SELECT id, $1, 'active' FROM w`, s.countArg)
		s.check(t, dupAsk, wsKey(t), 0)
	})
	// i-H8：オーナーでない人（メンバー・よその人）→ 「見つかりません」。10 分以内のリンクがあることを教えない。
	t.Run("i-H8", func(t *testing.T) {
		s := dupInviteScene(t)
		s.make(t)
		for _, member := range []bool{true, false} {
			id := newID(t)
			s.c = signup(t, s.h, id)
			if member {
				dupExec(t, s.pool, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, s.countArg, wsUserID(t, s.pool, id))
			}
			wsWantError(t, s.post(t, wsKey(t), 0), http.StatusNotFound, "not_found")
		}
	})
	// w-H9：断られたあと、前に作ったものが、入っているワークスペースの一覧に出る（画面が読み直して見せる）。
	t.Run("w-H9", func(t *testing.T) {
		s := dupWorkspaceScene(t)
		s.make(t)
		if n := dupAsked(t, []*httptest.ResponseRecorder{s.post(t, wsKey(t), 0)}); n != 1 {
			t.Error("2 回目が、recent_same で断られていない")
		}
		var list wsListBody
		if err := json.Unmarshal(call(t, s.h, http.MethodGet, "/api/workspaces", nil, s.c, nil).Body.Bytes(), &list); err != nil {
			t.Fatal(err)
		}
		if len(list.Workspaces) != 1 || list.Workspaces[0].ID != s.newest {
			t.Errorf("一覧 = %+v、ほしいのは番号 %d の 1 つ", list, s.newest)
		}
	})
}
