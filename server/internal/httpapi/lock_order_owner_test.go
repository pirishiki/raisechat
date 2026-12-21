package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 「ワークスペースの行の鍵」の場面のテスト（担当 X）。
// 根拠は、DB 設計書「5. 同時に起きたときの決まり（C-08）」の次の行だけ：
//   チャンネルを削除する／チャンネルを作る／オーナーを譲る／オーナーを、別々の相手へ同時に譲る／
//   キックする／ワークスペースをやめる／鍵をかける順／鍵をかける前に断るもの
// と、機能定義書の F-22・F-24・A-02・A-05・F-32。
//
// 順番の作り方：テスト用のつなぎ（holder）で workspaces の行に FOR NO KEY UPDATE の鍵を持たせたまま、
// 本物の HTTP の呼び出しを、決めた順に 1 つずつ始める。それぞれが鍵を待っていること（pg_blocking_pids）を見てから次を始めるので、
// 始めた順＝鍵を取る順になる（internal/lockorder の決まりを満たすときだけ。L-85）。holder を確定すると、先に始めたほうから進む。
// 結果は返事だけでなく、DB の行（owner_id・deleted_at・revoked_at・行の数・conversation_members・status）まで確かめる。
// 道具は memOrdered・memLockWorkspace・memEnv など、同じパッケージの members_test.go のものを使う。
// このファイルで足す名前は lkw で始める。

// lkwDBOwner は、DB の今の owner_id。
func lkwDBOwner(t *testing.T, e memEnv) int64 {
	t.Helper()
	var id int64
	if err := e.pool.QueryRow(context.Background(), `SELECT owner_id FROM workspaces WHERE id = $1`, e.wid).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// lkwWantOwner は、owner_id がその人で、その人が active であることを確かめる。
func lkwWantOwner(t *testing.T, e memEnv, label string, want memP) {
	t.Helper()
	if got := lkwDBOwner(t, e); got != want.id {
		t.Errorf("%s: owner_id = %d、ほしいのは %d", label, got, want.id)
	}
	wantOwnerActive(t, e)
}

// lkwChannelCount は、このワークスペースの（削除されていない）チャンネルの数。
func lkwChannelCount(t *testing.T, e memEnv) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'channel'`, e.wid)
}

// lkwInviteCount は、このワークスペースの招待リンクの行の数（無効のものもふくむ）。
func lkwInviteCount(t *testing.T, e memEnv) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid)
}

// lkwInviteID は、リンクの文字から、招待リンクの行の番号を引く。
func lkwInviteID(t *testing.T, e memEnv, token string) int64 {
	t.Helper()
	var id int64
	if err := e.pool.QueryRow(context.Background(), `SELECT id FROM invites WHERE token = $1`, token).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (e memEnv) lkwRevoke(t *testing.T, p memP, inviteID int64) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, ivRevokePath(e.wid, inviteID), nil, p.c, expectHeader(p.id))
}

// lkwOrder は、2 つの呼び出しを「自分が先／相手が先」の両方の順に並べる。first が先に鍵を取るものになる。
func lkwOrder(first bool, mine, other memStep) []memStep {
	if first {
		return []memStep{mine, other}
	}
	return []memStep{other, mine}
}

// 場面 1：チャンネルの削除 × オーナーを譲る。
//   - 譲るが先：譲るが確定したあと、前のオーナーの削除は「オーナーではない」と断られ、deleted_at は空のまま、入っている行も消えない。
//   - 削除が先：削除が確定してから譲るが進む。削除は成功し（deleted_at が入る）、譲るも成功して、オーナーは相手になる。
//
// 鍵が足りないと：削除が workspaces の行の FOR SHARE をかけないと、holder を待たずに終わってしまい
// 「待つはずなのに待たない」で落ちる。
func TestLkwChannelDeleteAndTransfer(t *testing.T) {
	base := newMemEnv(t)
	for _, transferFirst := range []bool{true, false} {
		name := "削除が先"
		if transferFirst {
			name = "譲るが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			victim := e.pub
			rowsBefore := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1`, victim)
			transfer := memStep{"譲る", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			del := memStep{"削除", true, func() *httptest.ResponseRecorder { return e.act(t, a.c, victim, "delete", nil) }}
			steps := lkwOrder(transferFirst, transfer, del)
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			for i, s := range steps {
				switch {
				case s.name == "譲る":
					memWant(t, res[i], "譲る", http.StatusOK, "", "")
				case transferFirst:
					memWant(t, res[i], "削除（譲りのあと）", http.StatusNotFound, "not_found", "")
				default:
					e.wantNoContent(t, res[i], "削除（先）")
				}
			}
			lkwWantOwner(t, e, name, b)
			deleted := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NOT NULL`, victim)
			rowsAfter := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1`, victim)
			if transferFirst {
				if deleted != 0 {
					t.Errorf("前のオーナーの削除は断られたのに、deleted_at が入っています")
				}
				if rowsAfter != rowsBefore {
					t.Errorf("断られた削除のあとで、入っている行が %d → %d に変わっています", rowsBefore, rowsAfter)
				}
			} else {
				if deleted != 1 {
					t.Errorf("削除が先に確定したのに、deleted_at が入っていません")
				}
				if rowsAfter != 0 {
					t.Errorf("削除のあとに、入っている行が %d 件残っています", rowsAfter)
				}
			}
		})
	}
}

// 場面 2-a：チャンネルを作る × オーナーを譲る。
//   - 譲るが先：前のオーナーの作成は「見つかりません」で断られ、チャンネルの行は増えない。
//   - 作るが先：作るは 201 で行が 1 つ増え、そのあと譲るが成功する。
func TestLkwChannelCreateAndTransfer(t *testing.T) {
	base := newMemEnv(t)
	for _, transferFirst := range []bool{true, false} {
		name := "作るが先"
		if transferFirst {
			name = "譲るが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			before := lkwChannelCount(t, e)
			transfer := memStep{"譲る", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			create := memStep{"作る", true, func() *httptest.ResponseRecorder { return e.create(t, a.c, "lkw-new", "", false, wsKey(t)) }}
			steps := lkwOrder(transferFirst, transfer, create)
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			for i, s := range steps {
				switch {
				case s.name == "譲る":
					memWant(t, res[i], "譲る", http.StatusOK, "", "")
				case transferFirst:
					memWant(t, res[i], "作る（譲りのあと）", http.StatusNotFound, "not_found", "")
				default:
					if res[i].Code != http.StatusCreated {
						t.Errorf("作る（先）= %d（%s）、ほしいのは 201", res[i].Code, res[i].Body.String())
					}
				}
			}
			lkwWantOwner(t, e, name, b)
			want := before
			if !transferFirst {
				want = before + 1
			}
			if got := lkwChannelCount(t, e); got != want {
				t.Errorf("チャンネルの行 = %d、ほしいのは %d", got, want)
			}
		})
	}
}

// 場面 2-b：招待リンクを作る × オーナーを譲る。
//   - 譲るが先：前のオーナーの作成は「見つかりません」で断られ、招待リンクの行は増えない。
//   - 作るが先：作るは 201 で行が 1 つ増え、そのあと譲るが成功する。
func TestLkwInviteCreateAndTransfer(t *testing.T) {
	base := newMemEnv(t)
	for _, transferFirst := range []bool{true, false} {
		name := "作るが先"
		if transferFirst {
			name = "譲るが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			before := lkwInviteCount(t, e)
			transfer := memStep{"譲る", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			create := memStep{"リンクを作る", true, func() *httptest.ResponseRecorder { return e.newInvite(t, a) }}
			steps := lkwOrder(transferFirst, transfer, create)
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			for i, s := range steps {
				switch {
				case s.name == "譲る":
					memWant(t, res[i], "譲る", http.StatusOK, "", "")
				case transferFirst:
					memWant(t, res[i], "リンクを作る（譲りのあと）", http.StatusNotFound, "not_found", "")
				default:
					if res[i].Code != http.StatusCreated {
						t.Errorf("リンクを作る（先）= %d（%s）、ほしいのは 201", res[i].Code, res[i].Body.String())
					}
				}
			}
			lkwWantOwner(t, e, name, b)
			want := before
			if !transferFirst {
				want = before + 1
			}
			if got := lkwInviteCount(t, e); got != want {
				t.Errorf("招待リンクの行 = %d、ほしいのは %d", got, want)
			}
		})
	}
}

// 場面 2-c：招待リンクを無効にする × オーナーを譲る。
//   - 譲るが先：前のオーナーの無効は「見つかりません」で断られ、revoked_at は空のまま。
//   - 無効が先：無効は 204 で revoked_at が入り、そのあと譲るが成功する。
func TestLkwInviteRevokeAndTransfer(t *testing.T) {
	base := newMemEnv(t)
	for _, transferFirst := range []bool{true, false} {
		name := "無効が先"
		if transferFirst {
			name = "譲るが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			iid := lkwInviteID(t, e, e.mustInvite(t, a))
			transfer := memStep{"譲る", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			revoke := memStep{"無効", true, func() *httptest.ResponseRecorder { return e.lkwRevoke(t, a, iid) }}
			steps := lkwOrder(transferFirst, transfer, revoke)
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			for i, s := range steps {
				switch {
				case s.name == "譲る":
					memWant(t, res[i], "譲る", http.StatusOK, "", "")
				case transferFirst:
					memWant(t, res[i], "無効（譲りのあと）", http.StatusNotFound, "not_found", "")
				default:
					if res[i].Code != http.StatusNoContent {
						t.Errorf("無効（先）= %d（%s）、ほしいのは 204", res[i].Code, res[i].Body.String())
					}
				}
			}
			lkwWantOwner(t, e, name, b)
			revoked := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NOT NULL`, iid)
			if transferFirst && revoked != 0 {
				t.Errorf("断られた無効なのに、revoked_at が入っています")
			}
			if !transferFirst && revoked != 1 {
				t.Errorf("無効が先に確定したのに、revoked_at が入っていません")
			}
		})
	}
}

// 場面 3：オーナーを、別々の相手へ同時に譲る（A→B と A→C）。
//   - あとのほうは「オーナーではないため、できません」で断られ、オーナーは先のほうの相手のまま（2 人にも 0 人にもならない）。
//   - あとの相手が先と同じなら、2 回届いた分として何も変えずに成功。
//
// どの順でも（B が先・C が先）を確かめる。
func TestLkwTransferToDifferentTargets(t *testing.T) {
	base := newMemEnv(t)
	for _, bFirst := range []bool{true, false} {
		name := "Cが先"
		if bFirst {
			name = "Bが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			c := e.newPerson(t, "active")
			toB := memStep{"A→B", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			toC := memStep{"A→C", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, c.id) }}
			steps := []memStep{toB, toC}
			winner := b
			if !bFirst {
				steps = []memStep{toC, toB}
				winner = c
			}
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			memWant(t, res[0], "先の譲る", http.StatusOK, "", "")
			memWant(t, res[1], "あとの譲る", http.StatusForbidden, "not_owner", memMsgNotOwner)
			lkwWantOwner(t, e, name, winner)
		})
	}
}

// 場面 3：同じ相手への譲りが、別の合言葉で 2 回届く。あとのほうは、何も変えずに成功（送った人はまだメンバー）。
func TestLkwTransferToSameTargetTwice(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	b := e.newPerson(t, "active")
	steps := []memStep{
		{"A→B（1 回目）", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }},
		{"A→B（2 回目）", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }},
	}
	before := e.snap(t)
	res := memOrdered(t, "同じ相手へ 2 回", memLockWorkspace(e.wid), steps, nil)
	memWant(t, res[0], "1 回目", http.StatusOK, "", "")
	memWant(t, res[1], "2 回目", http.StatusOK, "", "")
	e.wantEffect(t, "同じ相手へ 2 回", before, e.snap(t), "transfer", a, b)
	lkwWantOwner(t, e, "同じ相手へ 2 回", b)
}

// 場面 4-a：オーナーを譲る × キック（前のオーナーが、別の人 X をキックする）。
//   - 譲るが先：キックは「オーナーではないため」と断られ、X は active のまま・チャンネルの行も消えない。
//   - キックが先：キックは成功し、譲るも成功する（X は kicked・チャンネルの行なし）。
//
// 鍵が足りないと：キックの workspaces の FOR SHARE がないと、holder を待たずに終わり、待ちが見えずに落ちる。
func TestLkwTransferAndKickOther(t *testing.T) {
	base := newMemEnv(t)
	for _, transferFirst := range []bool{true, false} {
		name := "キックが先"
		if transferFirst {
			name = "譲るが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			x := e.newPerson(t, "active")
			before := e.snap(t)
			transfer := memStep{"譲る", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			kick := memStep{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, x.id) }}
			steps := lkwOrder(transferFirst, transfer, kick)
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			for i, s := range steps {
				switch {
				case s.name == "譲る":
					memWant(t, res[i], "譲る", http.StatusOK, "", "")
				case transferFirst:
					memWant(t, res[i], "キック（譲りのあと）", http.StatusForbidden, "not_owner", memMsgNotOwner)
				default:
					memWant(t, res[i], "キック（先）", http.StatusOK, "", "")
				}
			}
			lkwWantOwner(t, e, name, b)
			if transferFirst {
				e.wantEffect(t, name, before, e.snap(t), "transfer", a, b)
			} else {
				wantNoRowsAfterKick(t, e, x)
			}
		})
	}
}

// 場面 4-b：オーナーを譲る × 譲る相手のキック。
//   - 譲るが先：キックは「オーナーではないため」と断られ、相手は新しいオーナーで active のまま。
//   - キックが先：キックは成功し、譲るは「この人は、もうワークスペースにいません」で断られ、オーナーは前のまま。
func TestLkwTransferAndKickTarget(t *testing.T) {
	base := newMemEnv(t)
	for _, transferFirst := range []bool{true, false} {
		name := "キックが先"
		if transferFirst {
			name = "譲るが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			transfer := memStep{"譲る", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			kick := memStep{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, b.id) }}
			steps := lkwOrder(transferFirst, transfer, kick)
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			for i, s := range steps {
				switch {
				case s.name == "譲る" && transferFirst:
					memWant(t, res[i], "譲る（先）", http.StatusOK, "", "")
				case s.name == "譲る":
					memWant(t, res[i], "譲る（キックのあと）", http.StatusConflict, "target_not_member", memMsgNotMember)
				case transferFirst:
					memWant(t, res[i], "キック（譲りのあと）", http.StatusForbidden, "not_owner", memMsgNotOwner)
				default:
					memWant(t, res[i], "キック（先）", http.StatusOK, "", "")
				}
			}
			if transferFirst {
				lkwWantOwner(t, e, name, b)
				if st := e.snap(t).Rows[b.id].Status; st != "active" {
					t.Errorf("断られたキックのあとの相手の status = %s、ほしいのは active", st)
				}
			} else {
				lkwWantOwner(t, e, name, a)
				wantNoRowsAfterKick(t, e, b)
			}
		})
	}
}

// 場面 4-c：オーナーを譲る × 譲る相手のやめる。
//   - 譲るが先：やめるは「オーナーはやめられません」で断られ、相手はオーナーで active のまま。
//   - やめるが先：やめるは成功し、譲るは「この人は、もうワークスペースにいません」で断られ、オーナーは前のまま。
func TestLkwTransferAndLeaveTarget(t *testing.T) {
	base := newMemEnv(t)
	for _, transferFirst := range []bool{true, false} {
		name := "やめるが先"
		if transferFirst {
			name = "譲るが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			transfer := memStep{"譲る", true, func() *httptest.ResponseRecorder { return e.transferTo(t, a, b.id) }}
			leave := memStep{"やめる", true, func() *httptest.ResponseRecorder { return e.leave(t, b) }}
			steps := lkwOrder(transferFirst, transfer, leave)
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			for i, s := range steps {
				switch {
				case s.name == "譲る" && transferFirst:
					memWant(t, res[i], "譲る（先）", http.StatusOK, "", "")
				case s.name == "譲る":
					memWant(t, res[i], "譲る（やめたあと）", http.StatusConflict, "target_not_member", memMsgNotMember)
				case transferFirst:
					memWant(t, res[i], "やめる（譲りのあと）", http.StatusConflict, "owner_cannot_leave", memMsgOwnerLeave)
				default:
					memWant(t, res[i], "やめる（先）", http.StatusOK, "", "")
				}
			}
			if transferFirst {
				lkwWantOwner(t, e, name, b)
				if st := e.snap(t).Rows[b.id].Status; st != "active" {
					t.Errorf("断られたやめるのあとの相手の status = %s、ほしいのは active", st)
				}
			} else {
				lkwWantOwner(t, e, name, a)
				if st := e.snap(t).Rows[b.id].Status; st != "left" {
					t.Errorf("やめたあとの相手の status = %s、ほしいのは left", st)
				}
			}
		})
	}
}

// --- 場面 16：鍵を待っている間に、呼び出しを打ち切る（ctx の取り消し） ---

// lkwCallCtx は、call と同じ形で JSON を送るが、呼び出しに打ち切れる ctx を付ける。
func lkwCallCtx(t *testing.T, ctx context.Context, e memEnv, method, path string, body any, p memP) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, &buf).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(p.c)
	for k, v := range expectHeader(p.id) {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

// lkwOp は、打ち切りのテストで使う操作 1 つ。
type lkwOp struct {
	name   string
	sender memP
	key    string
	target memP   // 譲る・キックの相手（やめるでは使わない）
	effect string // 成功したときの DB の変わり方（wantEffect の名前）
	// run は、ctx つきで呼ぶ。
	run func(ctx context.Context) *httptest.ResponseRecorder
}

func lkwKickOp(t *testing.T, e memEnv, a, x memP) lkwOp {
	key := wsKey(t)
	return lkwOp{"キック", a, key, x, "kick", func(ctx context.Context) *httptest.ResponseRecorder {
		return lkwCallCtx(t, ctx, e, http.MethodPost, e.base()+"/members/"+itoa(x.id)+"/kick", map[string]string{"client_key": key}, a)
	}}
}

func lkwLeaveOp(t *testing.T, e memEnv, p memP) lkwOp {
	key := wsKey(t)
	return lkwOp{"やめる", p, key, p, "leave", func(ctx context.Context) *httptest.ResponseRecorder {
		return lkwCallCtx(t, ctx, e, http.MethodPost, e.base()+"/leave", map[string]string{"client_key": key}, p)
	}}
}

func lkwTransferOp(t *testing.T, e memEnv, a, b memP) lkwOp {
	key := wsKey(t)
	return lkwOp{"譲る", a, key, b, "transfer", func(ctx context.Context) *httptest.ResponseRecorder {
		return lkwCallCtx(t, ctx, e, http.MethodPost, e.base()+"/owner", map[string]any{"user_id": b.id, "client_key": key}, a)
	}}
}

// lkwCancelWhileWaiting は、holder に鍵を持たせて操作を待たせ、待っていることを見てから ctx を取り消し、
//  1. 呼び出しが（時間の長さでなく）エラー（2xx 以外）で返る
//  2. DB が何も変わっていない（status・owner_id・conversation_members・メッセージ）・member_actions の記録もない
//  3. holder を放したあと、同じ合言葉で同じ操作をやり直すと、普通に成功し、記録が 1 つできる
//
// を確かめる。
func lkwCancelWhileWaiting(t *testing.T, e memEnv, op lkwOp, lock func(ctx context.Context, tx pgx.Tx) error) {
	t.Helper()
	ctx := context.Background()
	pool := memLockPool(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	released := false
	release := func() {
		if !released {
			released = true
			_ = tx.Rollback(ctx)
		}
	}
	t.Cleanup(release)
	var holderPid int
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPid); err != nil {
		t.Fatal(err)
	}
	if err := lock(ctx, tx); err != nil {
		t.Fatalf("鍵をかけられません: %v", err)
	}
	before := e.snap(t)

	reqCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- op.run(reqCtx) }()

	// 鍵を待っていることを、見えるまでくり返し見て確かめる（合否は時間で決めない。見切りは止まりつづけないためだけ）。
	until := time.Now().Add(testwait.GiveUp)
	for memLockWaiters(t, pool, holderPid) < 1 {
		if time.Now().After(until) {
			t.Fatalf("「%s」が鍵を待つのが見えないまま見切り（%v。合否ではない）に来ました（待たずに終わったか、別の鍵を待っている）", op.name, testwait.GiveUp)
		}
		// 呼び出しが先に終わった＝待たずに終わった（鍵を取っていない）。待ちが見えるのを待たず、すぐ落とす。
		select {
		case r := <-done:
			t.Fatalf("「%s」は鍵を待つはずなのに、待ちが見える前にもう返事が出ました（%d）", op.name, r.Code)
		default:
		}
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case r := <-done:
		t.Fatalf("「%s」は鍵を待つはずなのに、もう返事が出ました（%d）", op.name, r.Code)
	default:
	}

	cancel()
	var rec *httptest.ResponseRecorder
	select {
	case rec = <-done:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatalf("「%s」が、ctx を取り消したのに見切り（%v。合否ではない）まで返りません", op.name, testwait.GiveUp)
	}
	if rec.Code >= 200 && rec.Code < 300 {
		t.Errorf("「%s」が、打ち切られたのに成功（%d）を返しました: %s", op.name, rec.Code, rec.Body.String())
	}
	// 機能定義書 2.5：鍵を待っている間に去った → 499（中身なし）。
	if rec.Code != reqctx.StatusClientClosed {
		t.Errorf("打ち切られた「%s」の返事 = %d、ほしいのは %d", op.name, rec.Code, reqctx.StatusClientClosed)
	}
	t.Logf("打ち切られた「%s」の返事 = %d", op.name, rec.Code)
	if after := e.snap(t); !reflect.DeepEqual(before, after) {
		t.Errorf("「%s」を打ち切ったのに、DB が変わっています\n  前: %+v\n  後: %+v", op.name, before, after)
	}
	if n := memActionRows(t, e, op.sender.id, op.key); n != 0 {
		t.Errorf("「%s」を打ち切ったのに、member_actions の記録が %d 行あります", op.name, n)
	}

	// holder を放して、同じ操作をやり直す。
	release()
	// 壊れて止まったときに、パッケージの時間切れ（10 分）まで待たないよう、testwait の見切りをつける（合否には使わない）。
	retryCtx, cancelRetry := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancelRetry()
	retry := op.run(retryCtx)
	memWant(t, retry, "やり直した「"+op.name+"」", http.StatusOK, "", "")
	e.wantEffect(t, "やり直した「"+op.name+"」", before, e.snap(t), op.effect, op.sender, op.target)
	if n := memActionRows(t, e, op.sender.id, op.key); n != 1 {
		t.Errorf("やり直したあとの member_actions の記録 = %d 行、ほしいのは 1", n)
	}
	wantOwnerActive(t, e)
}

// lkwMemberRow は、tx で、その人の workspace_members の行に FOR NO KEY UPDATE の鍵をかける。
func lkwMemberRow(wid, uid int64) func(ctx context.Context, tx pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var x string
		return tx.QueryRow(ctx, `SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR NO KEY UPDATE`, wid, uid).Scan(&x)
	}
}

// 場面 16：キック・やめる・譲るが鍵を待っている間に、呼び出し元が ctx を取り消す。
// 待たせる場所を 3 種類（workspaces の行・自分／相手の workspace_members の行・会話の行）に分ける。
// 会話の行で待たせる分は、キック・やめるが「status を書き換えたあとで」待つ場所なので、
// 取り消しで status の書き換えもまとめて戻る（半分だけ変わらない）ことの確かめになる。
func TestLkwCancelWhileWaiting(t *testing.T) {
	base := newMemEnv(t)
	type tc struct {
		name string
		make func(t *testing.T, e memEnv) (lkwOp, func(ctx context.Context, tx pgx.Tx) error)
	}
	cases := []tc{
		{"キック・workspaces の行で待つ", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			x := e.newPerson(t, "active")
			return lkwKickOp(t, e, e.ownerP(), x), memLockWorkspace(e.wid)
		}},
		{"キック・相手の行で待つ", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			x := e.newPerson(t, "active")
			return lkwKickOp(t, e, e.ownerP(), x), lkwMemberRow(e.wid, x.id)
		}},
		{"キック・会話の行で待つ（status を書き換えたあと）", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			x := e.newPerson(t, "active")
			return lkwKickOp(t, e, e.ownerP(), x), memLockConv(e.pub)
		}},
		{"やめる・workspaces の行で待つ", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			x := e.newPerson(t, "active")
			return lkwLeaveOp(t, e, x), memLockWorkspace(e.wid)
		}},
		{"やめる・自分の行で待つ", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			x := e.newPerson(t, "active")
			return lkwLeaveOp(t, e, x), lkwMemberRow(e.wid, x.id)
		}},
		{"やめる・会話の行で待つ（status を書き換えたあと）", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			x := e.newPerson(t, "active")
			return lkwLeaveOp(t, e, x), memLockConv(e.pub)
		}},
		{"譲る・workspaces の行で待つ", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			b := e.newPerson(t, "active")
			return lkwTransferOp(t, e, e.ownerP(), b), memLockWorkspace(e.wid)
		}},
		{"譲る・相手の行で待つ", func(t *testing.T, e memEnv) (lkwOp, func(context.Context, pgx.Tx) error) {
			b := e.newPerson(t, "active")
			return lkwTransferOp(t, e, e.ownerP(), b), lkwMemberRow(e.wid, b.id)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := base.fresh(t)
			op, lock := c.make(t, e)
			lkwCancelWhileWaiting(t, e, op, lock)
		})
	}
}

// キック × 同じ人のやめる は、lock_order_member_test.go の TestLkmKickAndLeaveSamePerson が確かめる
// （キックの相手の行・やめるの自分の行の鍵を外すと、そのテストが落ちる）。
