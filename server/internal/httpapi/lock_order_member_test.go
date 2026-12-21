package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// メンバーの行（workspace_members）の鍵の、順番を決めたテスト（担当 M・場面 5〜14）。
// 根拠は、DB 設計書の「5. 同時に起きたときの決まり（C-08）」の次の行と、機能定義書の F-12・F-13・F-16・F-17・F-22〜F-24・F-31・F-32・A-05 だけ。
//   - 同じ人のキックと、その人がやめるが同時
//   - やめると、同じ人の招待リンクでの入り直しが同時
//   - チャンネルから抜けるときの、自分の行の鍵
//   - 添付のアップロード／リアクションを付ける・取り消す／メッセージの編集・削除／送信と、キック・やめるが同時
//   - チャンネルに入る（参加・招待）・抜けると、削除が同時／招待と、相手のキック・やめるが同時
//   - DM を始める・DM の送信と、相手のキック・やめるが同時
//   - 鍵をかけずに読むところ（メンションの宛先）
// 作りの中身は見ずに、返事と DB の行で確かめる。
//
// 順の作り方（members_test.go の memOrdered を使う）：テストが、人の行（または会話の行）に鍵を持つ tx を用意して止め、
// 呼び出しを「始める順」に並べる。始める順が鍵を取る順になるのは、internal/lockorder の決まり（待つ step は 2 つまで・
// 鍵を持つ tx が書きかえるなら 1 つまで・2 つ目は 1 つ目に止められている）を満たすときだけ（L-85）。外れたら memOrdered が落とす。
// 待つはずの呼び出しが待たずに終わる＝その呼び出しが鍵を取っていない、なので、テストが落ちる（鍵の取りちがいを見分けるため）。
// 待ちは pg_blocking_pids（その tx に止められているつなぎ）で見る（DB 全体の wait_event を数えない）。時間は測らない（5 秒の見切りだけ）。
//
// 名前は、ほかと重ならないよう、すべて lkm で始める。

// lkmMemberLock は、tx で、人の行に鍵をかける（mode は "SHARE" か "NO KEY UPDATE"）。
func lkmMemberLock(wid, uid int64, mode string) func(ctx context.Context, tx pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var x int64
		return tx.QueryRow(ctx,
			`SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR `+mode, wid, uid).Scan(&x)
	}
}

// lkmNoWait は、lock の鍵を持つ tx がある間に run を流し、その tx の鍵を待たずに終わることを確かめて、返事を返す。
// （待ったら、鍵の種類が共有でない＝ほかの人どうしを止めてしまう、ということなので落とす）
//
// 合否は時間で決めない（Q-268。CI で遅くなっても、正しい作りが落ちないように）。
// 終わるまで、その tx に止められているつなぎ（pg_blocking_pids でたどれるもの）を見つづけ、1 つでも見えたら落とす。
// 見切り（testwait.GiveUp）は、壊れたときにテストが止まりつづけないためだけのもの。
func lkmNoWait(t *testing.T, label string, lock func(ctx context.Context, tx pgx.Tx) error, run func() *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	ctx := context.Background()
	pool := memLockPool(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// 途中で落ちても、待っている呼び出しを解く。
	t.Cleanup(func() { _ = tx.Rollback(ctx) })
	if err := lock(ctx, tx); err != nil {
		t.Fatalf("%s: 鍵をかけられません: %v", label, err)
	}
	var holderPid int
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPid); err != nil {
		t.Fatal(err)
	}
	ch := make(chan *httptest.ResponseRecorder, 1)
	go func() { ch <- run() }()
	giveUp := testwait.After()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case r := <-ch:
			if err := tx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			return r
		case <-tick.C:
			// 待っている証拠が見えたら、すぐ落とす（共有でない鍵を頼んで、この tx に止められている）。
			if n := memLockWaiters(t, pool, holderPid); n > 0 {
				t.Fatalf("%s: 共有の鍵を持つ tx があるだけで、呼び出しが鍵を待っています（待ち %d。共有でない鍵を取っている）", label, n)
			}
		case <-giveUp:
			t.Fatalf("%s: %v たっても終わりません（鍵の待ちは見えないので、別の理由で止まっている）", label, testwait.GiveUp)
			return nil
		}
	}
}

// lkmExit は、キックかやめる（相手の行を書き換える側）。run は、p を出ていかせる呼び出し。
type lkmExit struct {
	name  string
	final string // 終わったあとの status
	run   func(t *testing.T, e memEnv, p memP) *httptest.ResponseRecorder
}

var lkmExits = []lkmExit{
	{"キック", "kicked", func(t *testing.T, e memEnv, p memP) *httptest.ResponseRecorder { return e.kick(t, e.ownerP(), p.id) }},
	{"やめる", "left", func(t *testing.T, e memEnv, p memP) *httptest.ResponseRecorder { return e.leave(t, p) }},
}

// lkmPair は、p の行の鍵を持つ tx を置き、「出ていく操作 ex」と「別の操作 op」を、順を決めて流す。
// exitFirst が true なら出ていく操作を先に始める。返事は「出ていく操作・op」の並びで返す。
func lkmPair(t *testing.T, label string, e memEnv, p memP, ex lkmExit, exitFirst bool, op func() *httptest.ResponseRecorder) (exitRec, opRec *httptest.ResponseRecorder) {
	t.Helper()
	exitStep := memStep{ex.name, true, func() *httptest.ResponseRecorder { return ex.run(t, e, p) }}
	opStep := memStep{"相手の操作", true, op}
	steps := []memStep{exitStep, opStep}
	if !exitFirst {
		steps = []memStep{opStep, exitStep}
	}
	res := memOrdered(t, label, lkmMemberLock(e.wid, p.id, "NO KEY UPDATE"), steps, nil)
	if exitFirst {
		return res[0], res[1]
	}
	return res[1], res[0]
}

// lkmOrders は、2 つの順（名前つき）。
var lkmOrders = []struct {
	name      string
	exitFirst bool
}{{"出ていくが先", true}, {"相手の操作が先", false}}

func lkmWantStatus(t *testing.T, e memEnv, p memP, want string) {
	t.Helper()
	if r := e.snap(t).Rows[p.id]; r.Status != want {
		t.Errorf("終わったあとの行 = %+v、ほしいのは %s", r, want)
	}
}

// lkmWantNoChannelRows は、そのワークスペースのチャンネルに、p の行が 1 つもないことを確かめる。
func lkmWantNoChannelRows(t *testing.T, e memEnv, p memP) {
	t.Helper()
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id WHERE c.workspace_id = $1 AND cm.user_id = $2 AND c.kind = 'channel'`, e.wid, p.id); n != 0 {
		t.Errorf("終わったあと、チャンネルの行が %d 件残っています", n)
	}
}

// lkmUpload は、p が会話に添付をアップロードする（画像 1 枚）。
func lkmUpload(t *testing.T, e memEnv, p memP, conv int64) *httptest.ResponseRecorder {
	t.Helper()
	path := e.base() + "/conversations/" + itoa(conv) + "/attachments?name=" + url.QueryEscape("lkm.png")
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(atxPNG(4, 4)))
	req.Header.Set("Content-Type", "application/octet-stream")
	req.AddCookie(p.c)
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func lkmAttachRows(t *testing.T, e memEnv, conv int64) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM attachments WHERE conversation_id = $1`, conv)
}

func lkmActions(t *testing.T, e memEnv) []string {
	t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT action FROM member_actions WHERE workspace_id = $1 ORDER BY created_at`, e.wid)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var a string
		if err := rows.Scan(&a); err != nil {
			t.Fatal(err)
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func lkmAlready(t *testing.T, rec *httptest.ResponseRecorder, label string, want bool) {
	t.Helper()
	var b struct {
		AlreadyMember *bool `json:"already_member"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &b) != nil || b.AlreadyMember == nil {
		t.Errorf("%s = %d（%s）、ほしいのは 200 の already_member", label, rec.Code, rec.Body.String())
		return
	}
	if *b.AlreadyMember != want {
		t.Errorf("%s の already_member = %v、ほしいのは %v", label, *b.AlreadyMember, want)
	}
}

// =====================================================================
// 場面 5：キック × 同じ人のやめる
// =====================================================================

// 同じ人のキックと、その人がやめるが、同時に届く。2 つとも、その人の行に FOR NO KEY UPDATE の鍵をかけてから status を読む
// （DB 設計書「同じ人のキックと、その人がやめるが同時」）。
//   - キックが先：やめるは kicked を読んで「退出になりました」（404 kicked）で断る。行は kicked。記録はキックの 1 行だけ。
//   - やめるが先：キックは left を読んで「もういません」（409 target_not_member）で断る。行は left（kicked_at は入らない）。記録はやめるの 1 行だけ。
//
// どちらの鍵も取らない（NoLock）と、待たずに終わるので、「待つはず」の確かめで落ちる。
func TestLkmKickAndLeaveSamePerson(t *testing.T) {
	base := newMemEnv(t)
	for _, kickFirst := range []bool{true, false} {
		name := "やめるが先"
		if kickFirst {
			name = "キックが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			o := e.ownerP()
			p := e.newPerson(t, "active")
			kick := memStep{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, o, p.id) }}
			leave := memStep{"やめる", true, func() *httptest.ResponseRecorder { return e.leave(t, p) }}
			steps := []memStep{kick, leave}
			if !kickFirst {
				steps = []memStep{leave, kick}
			}
			res := memOrdered(t, name, lkmMemberLock(e.wid, p.id, "NO KEY UPDATE"), steps, nil)
			kickRec, leaveRec := res[0], res[1]
			if !kickFirst {
				kickRec, leaveRec = res[1], res[0]
			}
			if kickFirst {
				memWant(t, kickRec, "キック（先）", http.StatusOK, "", "")
				memWant(t, leaveRec, "やめる（キックのあと）", http.StatusNotFound, "kicked", memMsgKicked)
				if r := e.snap(t).Rows[p.id]; r.Status != "kicked" || r.KickedAt == "" {
					t.Errorf("行 = %+v、ほしいのは kicked・kicked_at あり", r)
				}
				if got := lkmActions(t, e); len(got) != 1 || got[0] != "kick" {
					t.Errorf("合言葉の記録 = %v、ほしいのは [kick] だけ", got)
				}
			} else {
				memWant(t, leaveRec, "やめる（先）", http.StatusOK, "", "")
				memWant(t, kickRec, "キック（やめたあと）", http.StatusConflict, "target_not_member", memMsgNotMember)
				if r := e.snap(t).Rows[p.id]; r.Status != "left" || r.KickedAt != "" {
					t.Errorf("行 = %+v、ほしいのは left・kicked_at なし", r)
				}
				if got := lkmActions(t, e); len(got) != 1 || got[0] != "leave" {
					t.Errorf("合言葉の記録 = %v、ほしいのは [leave] だけ", got)
				}
			}
			lkmWantNoChannelRows(t, e, p)
		})
	}
}

// =====================================================================
// 場面 6：やめる × 同じ人の招待リンクでの入り直し（あわせて、入り直し × その人の送信）
// =====================================================================

// やめると、同じ人の招待リンクでの入り直しが同時（DB 設計書）。入り直しは、その人の行に FOR UPDATE の鍵をかけて読み、
// やめるは FOR NO KEY UPDATE の鍵をかけて読むので、1 つずつ順に進む。
//   - やめるが先：入り直しは left を読み、active に戻す（200・already_member:false）。joined_at は新しくなる。全員のチャンネルの行が戻る。
//   - 入り直しが先：「もう入っている」（already_member:true）で何も変えない（joined_at もそのまま）。そのあと、やめるが確定して left。
func TestLkmLeaveAndRejoin(t *testing.T) {
	base := newMemEnv(t)
	for _, leaveFirst := range []bool{true, false} {
		name := "入り直しが先"
		if leaveFirst {
			name = "やめるが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			o := e.ownerP()
			link := e.mustInvite(t, o)
			p := e.newPerson(t, "active")
			joinedBefore := e.snap(t).Rows[p.id].JoinedAt
			leave := memStep{"やめる", true, func() *httptest.ResponseRecorder { return e.leave(t, p) }}
			join := memStep{"入り直し", true, func() *httptest.ResponseRecorder { return e.join(t, p, link) }}
			steps := []memStep{leave, join}
			if !leaveFirst {
				steps = []memStep{join, leave}
			}
			res := memOrdered(t, name, lkmMemberLock(e.wid, p.id, "NO KEY UPDATE"), steps, nil)
			leaveRec, joinRec := res[0], res[1]
			if !leaveFirst {
				leaveRec, joinRec = res[1], res[0]
			}
			memWant(t, leaveRec, "やめる", http.StatusOK, "", "")
			r := e.snap(t).Rows[p.id]
			if leaveFirst {
				lkmAlready(t, joinRec, "入り直し（やめたあと）", false)
				if r.Status != "active" || r.KickedAt != "" {
					t.Errorf("行 = %+v、ほしいのは active・kicked_at なし", r)
				}
				if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND joined_at > $3::timestamptz`, e.wid, p.id, joinedBefore); n != 1 {
					t.Errorf("入り直したのに、joined_at が新しくなっていません（前: %s・今: %s）", joinedBefore, r.JoinedAt)
				}
				if n := e.rows(t, e.cid, p.id); n != 1 {
					t.Errorf("全員のチャンネルの行 = %d、ほしいのは 1（半分の状態を残さない）", n)
				}
				// やめたときに消えたチャンネルは、入り直しでは戻らない。
				for _, conv := range []int64{e.pub, e.priv} {
					if n := e.rows(t, conv, p.id); n != 0 {
						t.Errorf("会話 %d の行 = %d、ほしいのは 0", conv, n)
					}
				}
			} else {
				lkmAlready(t, joinRec, "入り直し（先。もう入っている）", true)
				if r.Status != "left" {
					t.Errorf("行 = %+v、ほしいのは left", r)
				}
				if r.JoinedAt != joinedBefore {
					t.Errorf("入っている人の入り直しで joined_at が変わりました（%s → %s）", joinedBefore, r.JoinedAt)
				}
				lkmWantNoChannelRows(t, e, p)
			}
		})
	}
}

// 入り直し × その人の送信。やめる・入り直し・送信を、決めた順に流す（送信は、その人の行に FOR SHARE の鍵をかける）。
//   - 送信 → やめる → 入り直し：送信は入る（201）。やめて、入り直す。メッセージは残る。
//   - やめる → 入り直し → 送信：入り直したあとの送信なので入る（201）。
//   - やめる → 送信 → 入り直し：送信の時点では、やめている。断られる（メッセージは入らない）。そのあと入り直す。
//
// 3 つを同時に待たせない（L-85・Q-556）。3 人が同じ行を待つと、前の人が行を書きかえて確定したとき、残りの 2 人が新しい版を
// 取り合い、始めた順に通らない（CI で、入り直しが送信を追いこした）。そこで、場面ごとに「2 人目が、1 人目の書きかえのあとの
// 行を読む」組を重ねて流し、残る 1 つを別の鍵を持つ tx で 1 人で流す（どの step も、鍵を待つことは今どおり確かめる）。
//   - 送信・やめる・入り直し：送信を 1 人で → やめる・入り直しを重ねる（入り直しが、やめたあとの行を読む）
//   - やめる・入り直し・送信：やめる・入り直しを重ねる（入り直しが、やめたあとの行を読む）→ 送信を 1 人で
//     （入り直し・送信は重ねられない：送信は鍵を取る前に、鍵なしで今のメンバーかを確かめるので、やめたあと・入り直しの
//     確定の前に始めた送信は、鍵を待たずに 404 で断られる。それは正しい動きで、この場面の「入り直したあとの送信」ではない）
//   - やめる・送信・入り直し：やめる・送信を重ねる（送信が、やめたあとの行を読んで断られる）→ 入り直しを 1 人で
//
// 分けたので、1 人で流す step が、重ねた 2 人と同時に待つ場面はない（PostgreSQL の決まりでは、その順は決まらないため）。
func TestLkmRejoinAndSend(t *testing.T) {
	base := newMemEnv(t)
	cases := []struct {
		name     string
		groups   [][]string // 上から順に、1 つの鍵を持つ tx で流すまとまり（どれも 2 つまで）
		sendWant bool       // 送信が入るはずか
	}{
		{"送信・やめる・入り直し", [][]string{{"send"}, {"leave", "join"}}, true},
		{"やめる・入り直し・送信", [][]string{{"leave", "join"}, {"send"}}, true},
		{"やめる・送信・入り直し", [][]string{{"leave", "send"}, {"join"}}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := base.fresh(t)
			link := e.mustInvite(t, e.ownerP())
			p := e.newPerson(t, "active")
			fns := map[string]func() *httptest.ResponseRecorder{
				"send":  func() *httptest.ResponseRecorder { return memSend(t, e, p, wsKey(t)) },
				"leave": func() *httptest.ResponseRecorder { return e.leave(t, p) },
				"join":  func() *httptest.ResponseRecorder { return e.join(t, p, link) },
			}
			got := map[string]*httptest.ResponseRecorder{}
			for _, g := range c.groups {
				var steps []memStep
				for _, n := range g {
					steps = append(steps, memStep{n, true, fns[n]})
				}
				res := memOrdered(t, c.name, lkmMemberLock(e.wid, p.id, "NO KEY UPDATE"), steps, nil)
				for i, n := range g {
					got[n] = res[i]
				}
			}
			memWant(t, got["leave"], "やめる", http.StatusOK, "", "")
			lkmAlready(t, got["join"], "入り直し", false)
			n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.cid, p.id)
			if c.sendWant {
				if got["send"].Code != http.StatusCreated || n != 1 {
					t.Errorf("送信 = %d（%s）・メッセージ %d 件、ほしいのは 201・1 件", got["send"].Code, got["send"].Body.String(), n)
				}
			} else {
				wsWantError(t, got["send"], http.StatusNotFound, "not_found")
				if n != 0 {
					t.Errorf("断られた送信のメッセージが %d 件入っています", n)
				}
			}
			lkmWantStatus(t, e, p, "active")
			if k := e.rows(t, e.cid, p.id); k != 1 {
				t.Errorf("全員のチャンネルの行 = %d、ほしいのは 1", k)
			}
		})
	}
}

// =====================================================================
// 場面 7：チャンネルから抜ける × キック・やめる
// =====================================================================

// チャンネルから抜けるときも、自分の行に FOR SHARE の鍵をかけて active かを確かめる（DB 設計書「チャンネルから抜けるときの、自分の行の鍵」）。
// 目的は、キック・やめるが先に確定した人に「抜けました」と返さないこと。
//   - キック・やめるが先：抜けるは「見つかりません」（404 not_found）。成功（204）を返さない。
//   - 抜けるが先：抜けるは 204。キック・やめるは待ってから確定（200）。どちらも、チャンネルの行は残らない。
func TestLkmChannelLeaveAndExit(t *testing.T) {
	base := newMemEnv(t)
	for _, ex := range lkmExits {
		for _, ord := range lkmOrders {
			name := ex.name + "・" + ord.name
			t.Run(name, func(t *testing.T) {
				e := base.fresh(t)
				p := e.newPerson(t, "active")
				exitRec, leaveRec := lkmPair(t, name, e, p, ex, ord.exitFirst, func() *httptest.ResponseRecorder {
					return e.act(t, p.c, e.pub, "leave", nil)
				})
				memWant(t, exitRec, ex.name, http.StatusOK, "", "")
				if ord.exitFirst {
					wsWantError(t, leaveRec, http.StatusNotFound, "not_found")
				} else {
					e.wantNoContent(t, leaveRec, "チャンネルから抜ける（先）")
				}
				lkmWantStatus(t, e, p, ex.final)
				lkmWantNoChannelRows(t, e, p)
			})
		}
	}
}

// =====================================================================
// 場面 8：添付のアップロード × キック・やめる・DM の相手のキック・チャンネルの削除
// =====================================================================

// アップロードは、置き場に入れる前の短いまとまりで、自分の行（DM は相手の行も）に FOR SHARE の鍵をかけて active かを確かめる
// （DB 設計書「添付のアップロード」②）。
//   - キック・やめるが先：アップロードは「見つかりません」（404）。attachments の行は 0 件。
//   - アップロードが先：キック・やめるは待ってから確定。アップロードは 201 で、行は 1 件（出ていくことでは消えない）。
func TestLkmUploadAndExit(t *testing.T) {
	base := newMemEnv(t)
	for _, ex := range lkmExits {
		for _, ord := range lkmOrders {
			name := ex.name + "・" + ord.name
			t.Run(name, func(t *testing.T) {
				e := base.fresh(t)
				p := e.newPerson(t, "active")
				exitRec, upRec := lkmPair(t, name, e, p, ex, ord.exitFirst, func() *httptest.ResponseRecorder {
					return lkmUpload(t, e, p, e.cid)
				})
				memWant(t, exitRec, ex.name, http.StatusOK, "", "")
				if ord.exitFirst {
					wsWantError(t, upRec, http.StatusNotFound, "not_found")
					if n := lkmAttachRows(t, e, e.cid); n != 0 {
						t.Errorf("断られたのに、attachments の行が %d 件できています", n)
					}
				} else {
					if upRec.Code != http.StatusCreated {
						t.Errorf("アップロード（先）= %d（%s）、ほしいのは 201", upRec.Code, upRec.Body.String())
					}
					if n := wsCount(t, e.pool, `SELECT count(*) FROM attachments WHERE conversation_id = $1 AND uploader_id = $2 AND ready`, e.cid, p.id); n != 1 {
						t.Errorf("attachments の ready の行 = %d 件、ほしいのは 1", n)
					}
				}
				lkmWantStatus(t, e, p, ex.final)
			})
		}
	}
}

// DM の相手のキック・やめる × アップロード。DM のアップロードは、自分の行と相手の行の 2 行に FOR SHARE の鍵をかける。
//   - キック・やめるが先：「この人はワークスペースにいません」（409 dm_partner_gone）で断る。attachments の行は 0 件。
//   - アップロードが先：201。行は 1 件。そのあとキック・やめるが確定する。
func TestLkmUploadToDMAndPartnerExit(t *testing.T) {
	base := newMemEnv(t)
	for _, ex := range lkmExits {
		for _, ord := range lkmOrders {
			name := ex.name + "・" + ord.name
			t.Run(name, func(t *testing.T) {
				e := base.fresh(t)
				a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
				dm := dmtMustStart(t, e, a, b.id)
				exitRec, upRec := lkmPair(t, name, e, b, ex, ord.exitFirst, func() *httptest.ResponseRecorder {
					return lkmUpload(t, e, a, dm)
				})
				memWant(t, exitRec, "相手の"+ex.name, http.StatusOK, "", "")
				if ord.exitFirst {
					wsWantError(t, upRec, http.StatusConflict, "dm_partner_gone")
					if n := lkmAttachRows(t, e, dm); n != 0 {
						t.Errorf("断られたのに、attachments の行が %d 件できています", n)
					}
				} else {
					if upRec.Code != http.StatusCreated {
						t.Errorf("アップロード（先）= %d（%s）、ほしいのは 201", upRec.Code, upRec.Body.String())
					}
					if n := lkmAttachRows(t, e, dm); n != 1 {
						t.Errorf("attachments の行 = %d 件、ほしいのは 1", n)
					}
				}
				lkmWantStatus(t, e, b, ex.final)
			})
		}
	}
}

// チャンネルの削除 × アップロード。アップロードは会話の行に FOR SHARE の鍵、削除は FOR NO KEY UPDATE の鍵をかける
// （DB 設計書「添付のアップロード」③・「チャンネルを削除する」）。会話の行の鍵を持つ tx を置いて、始める順で鍵を取る順を決める。
//   - 削除が先：アップロードは断られる（4xx）。attachments の行は 0 件。
//   - アップロードが先：削除は待ってから確定（204）。そのあと、削除が、その会話の添付の行（送っていないものも）を消す＝行は 0 件。
//     アップロードの返事は、置き場に入れ終わるのが削除の前か後かで 201 か断りになる（どちらでもよい。サーバーの失敗にはならない）。
func TestLkmUploadAndChannelDelete(t *testing.T) {
	base := newMemEnv(t)
	for _, deleteFirst := range []bool{true, false} {
		name := "アップロードが先"
		if deleteFirst {
			name = "削除が先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			p := e.newPerson(t, "active") // pub に入っている
			del := memStep{"削除", true, func() *httptest.ResponseRecorder { return e.act(t, e.c, e.pub, "delete", nil) }}
			up := memStep{"アップロード", true, func() *httptest.ResponseRecorder { return lkmUpload(t, e, p, e.pub) }}
			steps := []memStep{del, up}
			if !deleteFirst {
				steps = []memStep{up, del}
			}
			res := memOrdered(t, name, memLockConv(e.pub), steps, nil)
			delRec, upRec := res[0], res[1]
			if !deleteFirst {
				delRec, upRec = res[1], res[0]
			}
			e.wantNoContent(t, delRec, "チャンネルの削除")
			if deleteFirst {
				wsWantError(t, upRec, http.StatusGone, "channel_deleted")
			} else if upRec.Code != http.StatusCreated && (upRec.Code < 400 || upRec.Code >= 500) {
				t.Errorf("アップロード（先）= %d（%s）、ほしいのは 201 か 4xx", upRec.Code, upRec.Body.String())
			}
			if n := lkmAttachRows(t, e, e.pub); n != 0 {
				t.Errorf("消したチャンネルに、attachments の行が %d 件残っています", n)
			}
			if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NOT NULL`, e.pub); n != 1 {
				t.Errorf("チャンネルに削除の印がありません")
			}
		})
	}
}

// =====================================================================
// 場面 9：リアクション × キック・やめる
// =====================================================================

// リアクションを付ける処理は、自分の行に FOR SHARE の鍵をかけて active かを確かめる（編集と同じ順の ②。DB 設計書「リアクションを付ける・取り消す」）。
//   - キック・やめるが先：断られる（404 not_found）。reactions の行は増えず、会話の last_change も進まない。
//   - リアクションが先：200（changed:true）で付く。そのあと、キック・やめるが確定する。付けたリアクションは残る（F-17）。
func TestLkmReactionAndExit(t *testing.T) {
	base := newMemEnv(t)
	for _, ex := range lkmExits {
		for _, ord := range lkmOrders {
			name := ex.name + "・" + ord.name
			t.Run(name, func(t *testing.T) {
				e := base.fresh(t)
				p := e.newPerson(t, "active")
				m := edxSend(t, e, e.ownerP(), e.pub, "リアクションされる文")
				lastBefore := edxLastChange(t, e, e.pub)
				exitRec, rxRec := lkmPair(t, name, e, p, ex, ord.exitFirst, func() *httptest.ResponseRecorder {
					return rxxAdd(t, e, p, e.pub, m.ID, rxxThumbs)
				})
				memWant(t, exitRec, ex.name, http.StatusOK, "", "")
				if ord.exitFirst {
					wsWantError(t, rxRec, http.StatusNotFound, "not_found")
					if n := rxxRows(t, e, m.ID); n != 0 {
						t.Errorf("断られたのに、reactions の行が %d 件できています", n)
					}
					if got := edxLastChange(t, e, e.pub); got != lastBefore {
						t.Errorf("断られたのに last_change が %d → %d に進みました", lastBefore, got)
					}
				} else {
					rxxOK(t, rxRec, true)
					if n := rxxRows(t, e, m.ID); n != 1 {
						t.Errorf("reactions の行 = %d 件、ほしいのは 1", n)
					}
					if got := edxLastChange(t, e, e.pub); got != lastBefore+1 {
						t.Errorf("last_change = %d、ほしいのは %d", got, lastBefore+1)
					}
				}
				lkmWantStatus(t, e, p, ex.final)
			})
		}
	}
}

// =====================================================================
// 場面 10：チャンネルへの参加・チャンネルへの招待 × 本物のやめる・キック
// =====================================================================

// チャンネルに入る処理（参加は自分の行、招待は招待する人と相手の行）は、FOR SHARE の鍵をかけて active かを確かめてから、入っている行を入れる
// （DB 設計書「チャンネルに入る（参加・招待）・抜けると、削除が同時」「招待と、相手のキック・やめるが同時」）。
//   - キック・やめるが先：断られる（参加は 404 not_found、招待は 409 target_not_member）。行は入らない。
//   - 参加・招待が先：入る（200・already_member:false）。そのあと、キック・やめるが、その人のチャンネルの行を消す（行は残らない）。
func TestLkmChannelJoinAndExit(t *testing.T) {
	base := newMemEnv(t)
	for _, ex := range lkmExits {
		for _, ord := range lkmOrders {
			name := ex.name + "・" + ord.name
			t.Run("参加・"+name, func(t *testing.T) {
				e := base.fresh(t)
				p := e.newPerson(t, "active")
				pub2 := e.mustCreate(t, "pub2", false).ID
				exitRec, joinRec := lkmPair(t, name, e, p, ex, ord.exitFirst, func() *httptest.ResponseRecorder {
					return e.act(t, p.c, pub2, "join", nil)
				})
				memWant(t, exitRec, ex.name, http.StatusOK, "", "")
				if ord.exitFirst {
					wsWantError(t, joinRec, http.StatusNotFound, "not_found")
				} else {
					chnAlready(t, joinRec, "参加（先）", false)
				}
				if n := e.rows(t, pub2, p.id); n != 0 {
					t.Errorf("終わったあと、pub2 に行が %d 件残っています", n)
				}
				lkmWantStatus(t, e, p, ex.final)
				lkmWantNoChannelRows(t, e, p)
			})
			t.Run("招待・"+name, func(t *testing.T) {
				e := base.fresh(t)
				p := e.newPerson(t, "active")
				priv2 := e.mustCreate(t, "priv2", true).ID
				exitRec, invRec := lkmPair(t, name, e, p, ex, ord.exitFirst, func() *httptest.ResponseRecorder {
					return e.act(t, e.c, priv2, "members", map[string]any{"user_id": p.id})
				})
				memWant(t, exitRec, ex.name, http.StatusOK, "", "")
				if ord.exitFirst {
					wsWantError(t, invRec, http.StatusConflict, "target_not_member")
				} else {
					chnAlready(t, invRec, "招待（先）", false)
				}
				if n := e.rows(t, priv2, p.id); n != 0 {
					t.Errorf("終わったあと、priv2 に行が %d 件残っています", n)
				}
				lkmWantStatus(t, e, p, ex.final)
				lkmWantNoChannelRows(t, e, p)
			})
		}
	}
}

// =====================================================================
// 場面 11：チャンネルへの送信・編集・削除 × 本物のやめる（キック版もあわせて）
// =====================================================================

// 送信（会話の行の鍵の前に、自分の行へ FOR SHARE）・編集・削除（編集と同じ順の ②）は、自分の行に FOR SHARE の鍵をかけて active かを確かめる
// （DB 設計書「送信と、キック・ワークスペースをやめるが同時」「メッセージの編集・削除」）。
//   - やめる・キックが先：断られる（404 not_found）。メッセージは入らない・変わらない・消えない。last_change も進まない。
//   - 送信・編集・削除が先：成功する。そのあと、やめる・キックが確定する。
func TestLkmSendEditDeleteAndExit(t *testing.T) {
	base := newMemEnv(t)
	for _, ex := range lkmExits {
		for _, ord := range lkmOrders {
			for _, kind := range []string{"送信", "編集", "削除"} {
				name := kind + "・" + ex.name + "・" + ord.name
				t.Run(name, func(t *testing.T) {
					e := base.fresh(t)
					p := e.newPerson(t, "active")
					var mid int64
					if kind != "送信" {
						mid = edxSend(t, e, p, e.pub, "元の文").ID
					}
					var op func() *httptest.ResponseRecorder
					switch kind {
					case "送信":
						op = func() *httptest.ResponseRecorder {
							return call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""), map[string]string{"body": "順番を決めた送信", "client_key": wsKey(t)}, p.c, expectHeader(p.id))
						}
					case "編集":
						op = func() *httptest.ResponseRecorder { return edxEditBase(t, e, p, e.pub, mid, "同時の編集", 0) }
					default:
						op = func() *httptest.ResponseRecorder { return edxDelete(t, e, p, e.pub, mid) }
					}
					exitRec, opRec := lkmPair(t, name, e, p, ex, ord.exitFirst, op)
					memWant(t, exitRec, ex.name, http.StatusOK, "", "")
					lkmWantStatus(t, e, p, ex.final)
					switch {
					case kind == "送信" && ord.exitFirst:
						wsWantError(t, opRec, http.StatusNotFound, "not_found")
						if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.pub, p.id); n != 0 {
							t.Errorf("断られた送信のメッセージが %d 件入っています", n)
						}
						if got := edxLastChange(t, e, e.pub); got != 0 {
							t.Errorf("last_change = %d、ほしいのは 0", got)
						}
					case kind == "送信":
						if opRec.Code != http.StatusCreated {
							t.Errorf("送信（先）= %d（%s）、ほしいのは 201", opRec.Code, opRec.Body.String())
						}
						if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.pub, p.id); n != 1 {
							t.Errorf("メッセージ = %d 件、ほしいのは 1", n)
						}
					case ord.exitFirst:
						wsWantError(t, opRec, http.StatusNotFound, "not_found")
						edxWantUntouched(t, e, "断られたあと", e.pub, mid, edxRow{"元の文", false, false, 0}, 0)
					case kind == "編集":
						edxOK(t, opRec, true)
						edxWantUntouched(t, e, "編集が先", e.pub, mid, edxRow{"同時の編集", true, false, 1}, 1)
					default:
						edxNoContent(t, opRec, "削除（先）")
						edxWantUntouched(t, e, "削除が先", e.pub, mid, edxRow{"", false, true, 1}, 1)
					}
				})
			}
		}
	}
}

// =====================================================================
// 場面 12：鍵が共有（FOR SHARE）であることの確かめ
// =====================================================================

// lkmShared は、「人の行に鍵を持つ tx」があっても、その人の操作が待たずに終わる（共有の鍵）／待つ（共有でない鍵）ことを確かめる 1 件。
// lockUser は、鍵をかける人。run は、その人にかかわる操作で、成功の返事（want のステータス）になるはず。
type lkmShared struct {
	name     string
	lockUser func(p, q memP) memP // p は操作をされる／する人、q は相手
	setup    func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder
	want     int
}

func lkmSharedCases() []lkmShared {
	self := func(p, q memP) memP { return p }
	return []lkmShared{
		{"チャンネルへの参加", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			pub2 := e.mustCreate(t, "pub2", false).ID
			return func() *httptest.ResponseRecorder { return e.act(t, p.c, pub2, "join", nil) }
		}, http.StatusOK},
		{"チャンネルへの招待（相手の行）", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			priv2 := e.mustCreate(t, "priv2", true).ID
			return func() *httptest.ResponseRecorder {
				return e.act(t, e.c, priv2, "members", map[string]any{"user_id": p.id})
			}
		}, http.StatusOK},
		{"チャンネルから抜ける", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			return func() *httptest.ResponseRecorder { return e.act(t, p.c, e.pub, "leave", nil) }
		}, http.StatusNoContent},
		{"添付のアップロード", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			return func() *httptest.ResponseRecorder { return lkmUpload(t, e, p, e.cid) }
		}, http.StatusCreated},
		{"DM を始める（自分の行）", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			return func() *httptest.ResponseRecorder { return dmtStartTo(t, e, p, q.id) }
		}, http.StatusOK},
		{"DM を始める（相手の行）", func(p, q memP) memP { return q }, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			return func() *httptest.ResponseRecorder { return dmtStartTo(t, e, p, q.id) }
		}, http.StatusOK},
		{"DM の送信（相手の行）", func(p, q memP) memP { return q }, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			conv := dmtMustStart(t, e, p, q.id)
			return func() *httptest.ResponseRecorder { return dmtSend(t, e, p, conv, "共有の鍵の送信", wsKey(t)) }
		}, http.StatusCreated},
		{"チャンネルへの送信", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			return func() *httptest.ResponseRecorder { return memSend(t, e, p, wsKey(t)) }
		}, http.StatusCreated},
		{"メッセージの編集", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			m := edxSend(t, e, p, e.pub, "元の文")
			return func() *httptest.ResponseRecorder {
				return edxEditBase(t, e, p, e.pub, m.ID, "共有の鍵の編集", 0)
			}
		}, http.StatusOK},
		{"メッセージの削除", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			m := edxSend(t, e, p, e.pub, "元の文")
			return func() *httptest.ResponseRecorder { return edxDelete(t, e, p, e.pub, m.ID) }
		}, http.StatusNoContent},
		{"リアクションを付ける", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			m := edxSend(t, e, e.ownerP(), e.pub, "リアクションされる文")
			return func() *httptest.ResponseRecorder { return rxxAdd(t, e, p, e.pub, m.ID, rxxThumbs) }
		}, http.StatusOK},
	}
}

// 同じ人の行に FOR SHARE の鍵を持つ tx があっても、その人の参加・招待・アップロード・DM・送信・編集・削除・リアクションは、待たずに終わる
// （共有の鍵は、何人でも同時に持てる。DB 設計書「招待リンクを無効にするのと、入るのが同時」と同じ考え方）。
// 鍵を FOR NO KEY UPDATE に取りちがえると、共有の鍵を持つ tx と待ち合うので、待っているのが見えて落ちる（Q-275 ③。時間では決めない）。
func TestLkmSharedLockDoesNotWait(t *testing.T) {
	base := newMemEnv(t)
	for _, c := range lkmSharedCases() {
		t.Run(c.name, func(t *testing.T) {
			e := base.fresh(t)
			p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
			run := c.setup(t, e, p, q)
			who := c.lockUser(p, q)
			rec := lkmNoWait(t, c.name, lkmMemberLock(e.wid, who.id, "SHARE"), run)
			if rec.Code != c.want {
				t.Errorf("%s = %d（%s）、ほしいのは %d", c.name, rec.Code, rec.Body.String(), c.want)
			}
		})
	}
}

// 対：FOR NO KEY UPDATE の鍵を持つ tx があれば、同じ操作は待つ（鍵を取っていない・取りちがえているものを見分けるため）。
// 鍵を放したあとは、同じ操作が成功する。
func TestLkmNoKeyUpdateLockMakesThemWait(t *testing.T) {
	base := newMemEnv(t)
	for _, c := range lkmSharedCases() {
		t.Run(c.name, func(t *testing.T) {
			e := base.fresh(t)
			p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
			run := c.setup(t, e, p, q)
			who := c.lockUser(p, q)
			res := memOrdered(t, c.name, lkmMemberLock(e.wid, who.id, "NO KEY UPDATE"),
				[]memStep{{c.name, true, run}}, nil)
			if res[0].Code != c.want {
				t.Errorf("%s（鍵を放したあと）= %d（%s）、ほしいのは %d", c.name, res[0].Code, res[0].Body.String(), c.want)
			}
		})
	}
}

// =====================================================================
// 場面 13：鍵の範囲が広がった件（やめた・キックされた人の行にも鍵がかかる）
// =====================================================================

// DM の相手 P がやめている（left）とき、X から P への DM の送信（断られる）／DM を始める（断られる）と、P の招待リンクでの入り直しを同時に流す。
// 送信・始めるは、2 人の行（P の left の行も）に FOR SHARE の鍵をかけ、入り直しは P の行に FOR UPDATE の鍵をかけるので、1 つずつ順に進む。
// どちらの順でも、両方が終わる（待ち合って止まらない）。
//   - 送信・始めるが先：断られる（409 dm_partner_gone／409 target_not_member）。そのあと入り直しが成功。
//   - 入り直しが先：P は active に戻っているので、送信・始めるは成功する。
func TestLkmLeftPartnerSendAndRejoin(t *testing.T) {
	base := newMemEnv(t)
	for _, kind := range []string{"送信", "始める"} {
		for _, sendFirst := range []bool{true, false} {
			name := kind + "・入り直しが先"
			if sendFirst {
				name = kind + "・" + kind + "が先"
			}
			t.Run(name, func(t *testing.T) {
				e := base.fresh(t)
				x, pp := e.newPerson(t, "active"), e.newPerson(t, "active")
				link := e.mustInvite(t, e.ownerP())
				var conv int64
				if kind == "送信" {
					conv = dmtMustStart(t, e, x, pp.id)
				}
				memWant(t, e.leave(t, pp), "P がやめる", http.StatusOK, "", "")
				dmsBefore := dmtDMCount(t, e)

				op := memStep{kind, true, func() *httptest.ResponseRecorder {
					if kind == "送信" {
						return dmtSend(t, e, x, conv, "やめた相手への送信", wsKey(t))
					}
					return dmtStartTo(t, e, x, pp.id)
				}}
				join := memStep{"入り直し", true, func() *httptest.ResponseRecorder { return e.join(t, pp, link) }}
				steps := []memStep{op, join}
				if !sendFirst {
					steps = []memStep{join, op}
				}
				// P の行（left）に鍵を持つ tx。待ちは testwait の見切りで止めるので、止まったら落ちる。
				res := memOrdered(t, name, lkmMemberLock(e.wid, pp.id, "NO KEY UPDATE"), steps, nil)
				opRec, joinRec := res[0], res[1]
				if !sendFirst {
					opRec, joinRec = res[1], res[0]
				}
				lkmAlready(t, joinRec, "入り直し", false)
				lkmWantStatus(t, e, pp, "active")
				switch {
				case kind == "送信" && sendFirst:
					wsWantError(t, opRec, http.StatusConflict, "dm_partner_gone")
					if n := dmtMsgRows(t, e, conv); n != 0 {
						t.Errorf("断られた送信のメッセージが %d 件入っています", n)
					}
				case kind == "送信":
					if opRec.Code != http.StatusCreated {
						t.Errorf("送信（入り直しのあと）= %d（%s）、ほしいのは 201", opRec.Code, opRec.Body.String())
					}
					if n := dmtMsgRows(t, e, conv); n != 1 {
						t.Errorf("メッセージ = %d 件、ほしいのは 1", n)
					}
				case sendFirst:
					wsWantError(t, opRec, http.StatusConflict, "target_not_member")
					if n := dmtDMCount(t, e); n != dmsBefore {
						t.Errorf("断られたのに DM ができた（%d → %d）", dmsBefore, n)
					}
				default:
					if opRec.Code != http.StatusOK {
						t.Errorf("DM を始める（入り直しのあと）= %d（%s）、ほしいのは 200", opRec.Code, opRec.Body.String())
					}
					if n := dmtDMCount(t, e); n != dmsBefore+1 {
						t.Errorf("DM = %d 個、ほしいのは %d", n, dmsBefore+1)
					}
				}
			})
		}
	}
}

// =====================================================================
// 場面 14：メンション × キック
// =====================================================================

// チャンネルで @B を含む送信が会話の行の鍵を持っている間に、B をキックする。メンションの宛先（B の行）には鍵をかけない
// （DB 設計書「鍵をかけずに読むところ」①）。キックは、送信が持つ会話の行の鍵を待つので、送信が必ず先に確定する。
//   - 送信は 201。B へのメンションの行（mentions）は残る（キックの直前に送ったメンションと同じ扱い）。
//   - そのあと、キックが確定して B は kicked。B のチャンネルの行はない。
//
// 送信が B の行に鍵をかけると、作りによって、待ってから通る（順が変わる）か、待ち合い（デッドロック）で 500 になる。
// どちらも、下の「送信が先に確定して 201」「キックのあとに B は kicked」の確かめで落ちる。
func TestLkmMentionAndKick(t *testing.T) {
	e := newMemEnv(t)
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	bl := mnLogin(t, e, b)
	res := memOrdered(t, "メンションの送信とキック", memLockConv(e.pub), []memStep{
		{"メンションつきの送信", true, func() *httptest.ResponseRecorder {
			return mnPost(t, e, a, e.pub, "やあ @"+bl, []string{bl}, false, wsKey(t), 0)
		}},
		{"B のキック", true, func() *httptest.ResponseRecorder { return e.kick(t, e.ownerP(), b.id) }},
	}, nil)
	if res[0].Code != http.StatusCreated {
		t.Fatalf("メンションつきの送信 = %d（%s）、ほしいのは 201", res[0].Code, res[0].Body.String())
	}
	memWant(t, res[1], "B のキック", http.StatusOK, "", "")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM mentions mn JOIN messages m ON m.id = mn.message_id WHERE m.conversation_id = $1 AND mn.user_id = $2 AND mn.by_name`, e.pub, b.id); n != 1 {
		t.Errorf("B へのメンションの行 = %d 件、ほしいのは 1（送信が先に確定したので残る）", n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.pub, a.id); n != 1 {
		t.Errorf("A のメッセージ = %d 件、ほしいのは 1", n)
	}
	wantNoRowsAfterKick(t, e, b)
}
