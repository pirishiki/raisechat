package workspace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// DM（かたまり 11）のサービスの関数（People・StartDM・Get の dms・入り直しの DMPartners）のテスト。
// 根拠は設計書だけ：機能定義書の F-12・F-32・2.1、DB 設計書の conversations・conversation_members と
// 「5. 同時に起きたときの決まり」の DM の 3 行、要件定義書の Q-126〜Q-133。作りのプログラム（dm.go）の書き方には合わせていない。
//
// 場面の表（出来事 × 状況 × 対象 × 結果）は、各テストの前の説明に書く。
// 同じパッケージの既存のテストの newTestService・newUser・newKey・count・addMember・mustCreate は、そのまま使う。
// このファイルで足す名前は、ほかと重ならないよう dmw で始める。

// dmw は、DM のテストの舞台：オーナー 1 人と、そのワークスペース。
type dmw struct {
	svc   *Service
	msg   *message.Service
	inv   *invite.Service
	pool  *pgxpool.Pool
	owner int64
	wid   int64
	// general は、全員のチャンネルの番号。
	general int64
}

func newDMW(t *testing.T) dmw {
	t.Helper()
	svc, pool := newTestService(t)
	owner := newUser(t, pool)
	// 表示名の並びを確かめるので、オーナーの表示名は ASCII にしておく。
	if _, err := pool.Exec(context.Background(), `UPDATE users SET display_name = 'ddd' WHERE id = $1`, owner); err != nil {
		t.Fatal(err)
	}
	c := mustCreate(t, svc, owner, "DM のテスト")
	return dmw{svc: svc, msg: message.NewService(pool), inv: invite.NewService(pool), pool: pool, owner: owner, wid: c.Workspace.ID, general: c.GeneralConversationID}
}

func dmwRand(t *testing.T) string {
	t.Helper()
	b := make([]byte, 5)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

// named は、指定の表示名・ログイン名の人を作る（ワークスペースにはまだ入れない）。
func (w dmw) named(t *testing.T, loginPrefix, display string) int64 {
	t.Helper()
	var id int64
	if err := w.pool.QueryRow(context.Background(),
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'dummy-hash', $2) RETURNING id`,
		loginPrefix+dmwRand(t), display).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// member は、人を作って、ワークスペースと全員のチャンネルに入れる（招待リンクの参加と同じ形）。
func (w dmw) member(t *testing.T, display string) int64 {
	t.Helper()
	id := w.named(t, "tm", display)
	addMember(t, w.svc, w.wid, id)
	if _, err := w.pool.Exec(context.Background(),
		`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, w.general, id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (w dmw) kick(t *testing.T, uid int64) {
	t.Helper()
	if _, err := w.svc.Kick(context.Background(), w.owner, w.wid, uid, newKey(t)); err != nil {
		t.Fatalf("キックできません: %v", err)
	}
}

func (w dmw) leave(t *testing.T, uid int64) {
	t.Helper()
	if _, err := w.svc.Leave(context.Background(), uid, w.wid, newKey(t)); err != nil {
		t.Fatalf("やめられません: %v", err)
	}
}

// rejoin は、新しい招待リンクで入り直す（リンクの日時が、キックの日時より確実にあとになるように、少し待つ）。
func (w dmw) rejoin(t *testing.T, uid int64) invite.Joined {
	t.Helper()
	time.Sleep(20 * time.Millisecond)
	c, err := w.inv.CreateAfter(context.Background(), w.owner, w.wid, newKey(t), another)
	if err != nil {
		t.Fatalf("リンクを作れません: %v", err)
	}
	j, err := w.inv.Join(context.Background(), uid, c.Invite.Token)
	if err != nil {
		t.Fatalf("入り直せません: %v", err)
	}
	return j
}

// gone は、人を、指定の状態（left・kicked）にする（本物のキック・やめるで）。
func (w dmw) gone(t *testing.T, uid int64, state string) {
	t.Helper()
	switch state {
	case "left":
		w.leave(t, uid)
	case "kicked":
		w.kick(t, uid)
	default:
		t.Fatalf("知らない状態 %q", state)
	}
}

func (w dmw) startDM(t *testing.T, from, to int64) int64 {
	t.Helper()
	got, err := w.svc.StartDM(context.Background(), from, w.wid, to)
	if err != nil {
		t.Fatalf("DM を始められません（%d → %d）: %v", from, to, err)
	}
	return got.ConversationID
}

func (w dmw) send(t *testing.T, conv, from int64, body string) message.Sent {
	t.Helper()
	sent, err := w.msg.Send(context.Background(), from, w.wid, conv, body, newKey(t))
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	return sent
}

func (w dmw) dmCount(t *testing.T) int {
	t.Helper()
	return count(t, w.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'dm'`, w.wid)
}

func (w dmw) convCount(t *testing.T) int {
	t.Helper()
	return count(t, w.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1`, w.wid)
}

func (w dmw) dmMemberRows(t *testing.T) int {
	t.Helper()
	return count(t, w.pool,
		`SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id
		  WHERE c.workspace_id = $1 AND c.kind = 'dm'`, w.wid)
}

type dmwRow struct {
	Exists   bool
	Opened   bool
	LastRead int64
}

func (w dmw) row(t *testing.T, conv, uid int64) dmwRow {
	t.Helper()
	var r dmwRow
	err := w.pool.QueryRow(context.Background(),
		`SELECT true, opened_dm, last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`,
		conv, uid).Scan(&r.Exists, &r.Opened, &r.LastRead)
	if err != nil {
		// 行がない（pgx.ErrNoRows）。
		return dmwRow{}
	}
	return r
}

func (w dmw) detail(t *testing.T, uid int64) Detail {
	t.Helper()
	d, err := w.svc.Get(context.Background(), uid, w.wid)
	if err != nil {
		t.Fatalf("Get（%d）: %v", uid, err)
	}
	return d
}

// dmIDs は、その人の一覧の列の DM の番号を、並びのまま返す。
func (w dmw) dmIDs(t *testing.T, uid int64) []int64 {
	t.Helper()
	out := []int64{}
	for _, d := range w.detail(t, uid).DMs {
		out = append(out, d.ID)
	}
	return out
}

func dmwSameIDs(got, want []int64) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

func (w dmw) wantDMs(t *testing.T, label string, uid int64, want ...int64) {
	t.Helper()
	if want == nil {
		want = []int64{}
	}
	if got := w.dmIDs(t, uid); !dmwSameIDs(got, want) {
		t.Errorf("%s: 一覧の DM = %v、ほしいのは %v", label, got, want)
	}
}

// --- 鍵の待ちを見る道具（サーバーの束とは別のつなぎ先を使う。サーバー側のつなぎを食わないため） ---

func dmwMonPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// dmwPid は、tx のつなぎの pid。鍵をかけた tx（holder）の pid として、dmwWaiters に渡す。
func dmwPid(t *testing.T, tx pgx.Tx) int {
	t.Helper()
	var pid int
	if err := tx.QueryRow(context.Background(), `SELECT pg_backend_pid()`).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	return pid
}

// dmwWaiters は、holderPid の tx がかけた鍵に、つながって待っているつなぎの数。
// DB 全体で数えると、同時に走るほかのパッケージのテストの鍵待ちを拾って揺れるため、pg_blocking_pids でたどれるものだけを数える。
func dmwWaiters(t *testing.T, mon *pgxpool.Pool, holderPid int) int {
	t.Helper()
	return count(t, mon, `
		WITH RECURSIVE chain(pid) AS (
			SELECT a.pid FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))
			UNION
			SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
		) SELECT count(*) FROM chain`, holderPid)
}

// dmwWaitFor は、holderPid の鍵を待っているつなぎが n 本になるまで待つ。見切り（testwait）まで見えなければ落とす。
func dmwWaitFor(t *testing.T, mon *pgxpool.Pool, holderPid, n int, what string) {
	t.Helper()
	until := time.Now().Add(testwait.GiveUp)
	for dmwWaiters(t, mon, holderPid) < n {
		if time.Now().After(until) {
			t.Fatalf("%s: 鍵を待つ状態が見切り（合否ではない）まで見えません（重なりが起きていない）", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// dmwResult は、別の goroutine で動かした呼び出しの結果。
type dmwStart struct {
	conv int64
	err  error
}

func dmwStartAsync(w dmw, from, to int64) chan dmwStart {
	ch := make(chan dmwStart, 1)
	go func() {
		got, err := w.svc.StartDM(context.Background(), from, w.wid, to)
		ch <- dmwStart{conv: got.ConversationID, err: err}
	}()
	return ch
}

func dmwWaitStart(t *testing.T, ch chan dmwStart, label string) dmwStart {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-testwait.After():
		t.Fatalf("%s: 見切り（合否ではない）まで終わりません（鍵の待ち合いで止まっている）", label)
		return dmwStart{}
	}
}

// =====================================================================
// People（F-12「相手を選べる人」・Q-133）
//
// | 出来事 | 聞いた人           | 結果                                                   |
// | 聞く   | オーナー・普通の人 | 今のメンバー全員（自分も入る）。表示名の順、同じなら login_id の順 |
// | 聞く   | やめた人           | ErrLeft                                                |
// | 聞く   | キックされた人     | ErrKicked                                              |
// | 聞く   | 入ったことがない人・ほかのワークスペースだけの人・ない番号のワークスペース | ErrNotFound |
// 一覧に出ない人：やめた人・キックされた人・入ったことがない人・ほかのワークスペースの人。入り直したら出る。
// =====================================================================
func TestDMPeople(t *testing.T) {
	ctx := context.Background()
	w := newDMW(t)
	// 同じ表示名の 2 人は、作った順（番号の順）と login_id の順が逆になるようにする（login_id の順で並ぶことを確かめるため）。
	c2 := w.named(t, "tb", "ccc")
	c1 := w.named(t, "ta", "ccc")
	for _, id := range []int64{c2, c1} {
		addMember(t, w.svc, w.wid, id)
	}
	b := w.member(t, "bbb")
	a := w.member(t, "aaa")
	leftOne := w.member(t, "eee")
	kickedOne := w.member(t, "fff")
	w.leave(t, leftOne)
	w.kick(t, kickedOne)
	none := w.named(t, "tn", "ggg")
	other := w.named(t, "to", "hhh")
	mustCreate(t, w.svc, other, "よそのワークスペース")

	login := func(id int64) string {
		var s string
		if err := w.pool.QueryRow(ctx, `SELECT login_id FROM users WHERE id = $1`, id).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	wantOrder := func(label string, got []Person, want ...int64) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("%s: %d 人、ほしいのは %d 人（%+v）", label, len(got), len(want), got)
		}
		for i, p := range got {
			if p.ID != want[i] {
				t.Errorf("%s: %d 番目 = %+v、ほしいのは番号 %d", label, i, p, want[i])
			}
			if p.LoginID != login(p.ID) {
				t.Errorf("%s: %d 番目の LoginID = %q、ほしいのは %q", label, i, p.LoginID, login(p.ID))
			}
		}
	}

	// 聞いた人がオーナーでも、オーナーでない人でも、同じ一覧。
	for name, caller := range map[string]int64{"オーナー": w.owner, "普通の人": a} {
		got, err := w.svc.People(ctx, caller, w.wid)
		if err != nil {
			t.Fatalf("%s が聞く: %v", name, err)
		}
		wantOrder(name, got, a, b, c1, c2, w.owner)
		if got[0].DisplayName != "aaa" {
			t.Errorf("%s: 表示名 = %q", name, got[0].DisplayName)
		}
	}

	// 聞けない人。
	for _, tc := range []struct {
		name   string
		caller int64
		wid    int64
		want   error
	}{
		{"やめた人", leftOne, w.wid, ErrLeft},
		{"キックされた人", kickedOne, w.wid, ErrKicked},
		{"入ったことがない人", none, w.wid, ErrNotFound},
		{"ほかのワークスペースだけの人", other, w.wid, ErrNotFound},
		{"ないワークスペース", a, w.wid + 100000000, ErrNotFound},
	} {
		got, err := w.svc.People(ctx, tc.caller, tc.wid)
		if !errors.Is(err, tc.want) || len(got) != 0 {
			t.Errorf("%s: err = %v・%d 人、ほしいのは %v と 0 人", tc.name, err, len(got), tc.want)
		}
	}

	// キックされたら一覧から消え、入り直したら戻る。やめるも同じ。
	w.kick(t, b)
	got, err := w.svc.People(ctx, a, w.wid)
	if err != nil {
		t.Fatal(err)
	}
	wantOrder("キックのあと", got, a, c1, c2, w.owner)
	w.rejoin(t, b)
	got, err = w.svc.People(ctx, a, w.wid)
	if err != nil {
		t.Fatal(err)
	}
	wantOrder("入り直したあと", got, a, b, c1, c2, w.owner)
	w.leave(t, a)
	got, err = w.svc.People(ctx, b, w.wid)
	if err != nil {
		t.Fatal(err)
	}
	wantOrder("やめたあと", got, b, c1, c2, w.owner)
}

// =====================================================================
// StartDM の全マス
//
// | 出来事 | 聞いた人           | 相手                         | 結果                                         |
// | 始める | オーナー・普通の人 | 普通の人・オーナー（今のメンバー） | 新しい DM（会話 1 つ。2 人の行。始めた人の opened_dm だけ true） |
// | 始める | オーナー・普通の人 | 自分                         | ErrDMSelf。何も作らない                       |
// | 始める | オーナー・普通の人 | やめた人・キックされた人・入ったことがない人・ほかのワークスペースだけの人・ない番号 | ErrTargetNotMember（分けない。C-02）。何も作らない |
// | 始める | やめた人・キックされた人・入ったことがない人 | 今のメンバー | エラー。何も作らない（エラーの種類は設計書から決まらない） |
// =====================================================================
func TestDMStartMatrix(t *testing.T) {
	ctx := context.Background()
	type cell struct {
		caller, target string
		want           string // ok / self / gone / notfound / denied
	}
	var cells []cell
	for _, caller := range []string{"owner", "active"} {
		for _, target := range []string{"active", "owner", "self", "left", "kicked", "none", "other", "missing"} {
			want := map[string]string{
				"active": "ok", "owner": "ok", "self": "self", "left": "gone", "kicked": "gone",
				"none": "gone", "other": "gone", "missing": "gone",
			}[target]
			// 自分と同じ立場の人を相手にしたいときは、2 人目を作る（owner は 1 人しかいないので、相手の owner は普通の人が聞いたときだけ）。
			if caller == "owner" && target == "owner" {
				continue
			}
			cells = append(cells, cell{caller, target, want})
		}
	}
	for _, caller := range []string{"left", "kicked", "none", "other"} {
		cells = append(cells, cell{caller, "active", "denied"})
	}

	for _, c := range cells {
		t.Run(c.caller+"→"+c.target, func(t *testing.T) {
			w := newDMW(t)
			pick := func(kind string, self int64) int64 {
				switch kind {
				case "owner":
					return w.owner
				case "active":
					return w.member(t, "mmm")
				case "self":
					return self
				case "left":
					id := w.member(t, "lll")
					w.leave(t, id)
					return id
				case "kicked":
					id := w.member(t, "kkk")
					w.kick(t, id)
					return id
				case "none":
					return w.named(t, "tn", "nnn")
				case "other":
					id := w.named(t, "to", "ooo")
					mustCreate(t, w.svc, id, "よそ")
					return id
				case "missing":
					var max int64
					if err := w.pool.QueryRow(ctx, `SELECT COALESCE(max(id), 0) + 1000000 FROM users`).Scan(&max); err != nil {
						t.Fatal(err)
					}
					return max
				}
				t.Fatalf("知らない種類 %q", kind)
				return 0
			}
			caller := pick(c.caller, 0)
			target := pick(c.target, caller)
			beforeConv := w.convCount(t)
			beforeRows := count(t, w.pool, `SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id WHERE c.workspace_id = $1`, w.wid)

			got, err := w.svc.StartDM(ctx, caller, w.wid, target)
			switch c.want {
			case "ok":
				if err != nil {
					t.Fatalf("エラー %v、ほしいのは成功", err)
				}
				if w.dmCount(t) != 1 || w.convCount(t) != beforeConv+1 {
					t.Errorf("DM の数 = %d・会話の数 = %d（前は %d）", w.dmCount(t), w.convCount(t), beforeConv)
				}
				var kind string
				var private, general bool
				var a, b *int64
				var lastSeq int64
				if err := w.pool.QueryRow(ctx,
					`SELECT kind, is_private, is_general, dm_user_a, dm_user_b, last_seq FROM conversations WHERE id = $1 AND workspace_id = $2`,
					got.ConversationID, w.wid).Scan(&kind, &private, &general, &a, &b, &lastSeq); err != nil {
					t.Fatalf("返った会話の番号 %d の行を読めません: %v", got.ConversationID, err)
				}
				lo, hi := caller, target
				if lo > hi {
					lo, hi = hi, lo
				}
				if kind != "dm" || !private || general || a == nil || b == nil || *a != lo || *b != hi || lastSeq != 0 {
					t.Errorf("会話の行 = kind %s・private %v・general %v・a %v・b %v・last_seq %d、ほしいのは dm・true・false・小さい番号 %d・大きい番号 %d・0", kind, private, general, a, b, lastSeq, lo, hi)
				}
				mine, theirs := w.row(t, got.ConversationID, caller), w.row(t, got.ConversationID, target)
				if !mine.Exists || !mine.Opened || mine.LastRead != 0 {
					t.Errorf("始めた人の行 = %+v、ほしいのは あり・opened true・last_read 0", mine)
				}
				if !theirs.Exists || theirs.Opened || theirs.LastRead != 0 {
					t.Errorf("相手の行 = %+v、ほしいのは あり・opened false・last_read 0", theirs)
				}
				if n := w.dmMemberRows(t); n != 2 {
					t.Errorf("DM に入っている行 = %d、ほしいのは 2", n)
				}
			case "self":
				if !errors.Is(err, ErrDMSelf) {
					t.Errorf("err = %v、ほしいのは ErrDMSelf", err)
				}
			case "gone":
				if !errors.Is(err, ErrTargetNotMember) {
					t.Errorf("err = %v、ほしいのは ErrTargetNotMember", err)
				}
			case "notfound":
				if !errors.Is(err, ErrNotFound) {
					t.Errorf("err = %v、ほしいのは ErrNotFound", err)
				}
			case "denied":
				if err == nil {
					t.Errorf("聞いた人が %s なのに、DM が始められた", c.caller)
				}
			}
			if c.want != "ok" {
				if got.ConversationID != 0 {
					t.Errorf("断ったのに会話の番号 %d が返った", got.ConversationID)
				}
				if w.convCount(t) != beforeConv {
					t.Errorf("断ったのに会話が増えた: %d → %d", beforeConv, w.convCount(t))
				}
				if n := count(t, w.pool, `SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id WHERE c.workspace_id = $1`, w.wid); n != beforeRows {
					t.Errorf("断ったのに会話の行が増えた: %d → %d", beforeRows, n)
				}
			}
		})
	}
}

// =====================================================================
// 同じ 2 人の DM は 1 つだけ（Q-130）。何度届いても・どちらが先に始めても同じ番号。
// 始める人の行は opened_dm が true になり、一度 true になったら戻らない。
// もう入っている行の last_read_seq は、始め直しで変わらない（未読の数が消えない）。
//
// | 出来事 | 状況                             | 結果 |
// | 始める | 同じ人が 2 回                     | 同じ番号。会話 1 つ・行 2 つ |
// | 始める | 相手が先に始めていた（番号の大小 2 通り） | 同じ番号。2 人とも opened true |
// | 始める | 始め直し（未読のメッセージがある） | 2 人の last_read_seq が変わらない |
// =====================================================================
func TestDMStartSamePair(t *testing.T) {
	for _, highFirst := range []bool{false, true} {
		name := "番号の小さい人が先"
		if highFirst {
			name = "番号の大きい人が先"
		}
		t.Run(name, func(t *testing.T) {
			w := newDMW(t)
			lo := w.member(t, "mmm")
			hi := w.member(t, "mmm")
			first, second := lo, hi
			if highFirst {
				first, second = hi, lo
			}
			c1 := w.startDM(t, first, second)
			if again := w.startDM(t, first, second); again != c1 {
				t.Errorf("同じ人の 2 回目 = %d、ほしいのは %d", again, c1)
			}
			if r := w.row(t, c1, second); r.Opened {
				t.Errorf("相手がまだ始めていないのに opened = true")
			}
			c2 := w.startDM(t, second, first)
			if c2 != c1 {
				t.Errorf("相手が始め直した = %d、ほしいのは %d", c2, c1)
			}
			if w.dmCount(t) != 1 || w.dmMemberRows(t) != 2 {
				t.Errorf("DM の数 = %d・行 = %d、ほしいのは 1・2", w.dmCount(t), w.dmMemberRows(t))
			}
			for _, u := range []int64{first, second} {
				if r := w.row(t, c1, u); !r.Opened {
					t.Errorf("人 %d の opened = false、ほしいのは true", u)
				}
			}
			// もう一度始めても、opened は戻らない。
			w.startDM(t, first, second)
			w.startDM(t, second, first)
			for _, u := range []int64{first, second} {
				if r := w.row(t, c1, u); !r.Opened {
					t.Errorf("始め直したあと、人 %d の opened = false", u)
				}
			}
		})
	}

	t.Run("始め直しで last_read_seq が変わらない", func(t *testing.T) {
		w := newDMW(t)
		a := w.member(t, "aaa")
		b := w.member(t, "bbb")
		conv := w.startDM(t, a, b)
		w.send(t, conv, a, "1 つめ")
		w.send(t, conv, a, "2 つめ")
		beforeA, beforeB := w.row(t, conv, a), w.row(t, conv, b)
		if beforeB.LastRead != 0 {
			t.Fatalf("前提：相手の last_read_seq = %d、ほしいのは 0（まだ読んでいない）", beforeB.LastRead)
		}
		for _, from := range []struct{ f, to int64 }{{a, b}, {b, a}, {a, b}} {
			if got := w.startDM(t, from.f, from.to); got != conv {
				t.Fatalf("始め直した番号 = %d、ほしいのは %d", got, conv)
			}
		}
		if got := w.row(t, conv, a).LastRead; got != beforeA.LastRead {
			t.Errorf("始めた人の last_read_seq = %d、ほしいのは %d のまま", got, beforeA.LastRead)
		}
		if got := w.row(t, conv, b).LastRead; got != beforeB.LastRead {
			t.Errorf("相手の last_read_seq = %d、ほしいのは %d のまま（未読の数が消える）", got, beforeB.LastRead)
		}
	})
}

// 同時（Q-130）：2 人が同時に始めても・同じ人が同時に 2 回押しても、DM は 1 つ。両方が同じ番号を受け取る。
func TestDMStartRaceBothStart(t *testing.T) {
	for round := 0; round < 8; round++ {
		w := newDMW(t)
		a := w.member(t, "aaa")
		b := w.member(t, "bbb")
		for _, pair := range []struct {
			name         string
			from1, to1   int64
			from2, to2   int64
			wantBothOpen bool
		}{
			{"2 人が同時に", a, b, b, a, true},
			{"同じ人が 2 回", a, b, a, b, false},
		} {
			ww := w
			if pair.name != "2 人が同時に" {
				// 同じワークスペースのままだと、前の組の DM がもうあるので、新しい 2 人にする。
				a2, b2 := w.member(t, "ccc"), w.member(t, "ddd")
				pair.from1, pair.to1, pair.from2, pair.to2 = a2, b2, a2, b2
			}
			start := make(chan struct{})
			ch1 := make(chan dmwStart, 1)
			ch2 := make(chan dmwStart, 1)
			go func() {
				<-start
				got, err := ww.svc.StartDM(context.Background(), pair.from1, ww.wid, pair.to1)
				ch1 <- dmwStart{got.ConversationID, err}
			}()
			go func() {
				<-start
				got, err := ww.svc.StartDM(context.Background(), pair.from2, ww.wid, pair.to2)
				ch2 <- dmwStart{got.ConversationID, err}
			}()
			close(start)
			r1, r2 := dmwWaitStart(t, ch1, pair.name), dmwWaitStart(t, ch2, pair.name)
			if r1.err != nil || r2.err != nil {
				t.Fatalf("%s: エラー %v・%v", pair.name, r1.err, r2.err)
			}
			if r1.conv != r2.conv || r1.conv == 0 {
				t.Errorf("%s: 返った番号 %d・%d、ほしいのは同じ番号", pair.name, r1.conv, r2.conv)
			}
			n := count(t, w.pool,
				`SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'dm' AND dm_user_a = LEAST($2::bigint, $3::bigint) AND dm_user_b = GREATEST($2::bigint, $3::bigint)`,
				w.wid, pair.from1, pair.to1)
			if n != 1 {
				t.Errorf("%s: その 2 人の DM が %d 個、ほしいのは 1", pair.name, n)
			}
			for _, u := range []int64{pair.from1, pair.to1} {
				if r := w.row(t, r1.conv, u); !r.Exists {
					t.Errorf("%s: 人 %d の行がない", pair.name, u)
				}
			}
			if pair.wantBothOpen {
				for _, u := range []int64{pair.from1, pair.to1} {
					if r := w.row(t, r1.conv, u); !r.Opened {
						t.Errorf("%s: 人 %d の opened = false、2 人とも自分で始めたので true のはず", pair.name, u)
					}
				}
			}
		}
	}
}

// 同時（順番を決めて確かめる）：もう片方の「始める」が会話の行を入れたまま確定していない間に、
// 同じ 2 人の DM を始めると、あとのほうは確定を待って、同じ番号を返す（DB 設計書「2 人が同時に DM を始める」）。
func TestDMStartWaitsForOtherStart(t *testing.T) {
	ctx := context.Background()
	w := newDMW(t)
	a := w.member(t, "aaa")
	b := w.member(t, "bbb")
	mon := dmwMonPool(t)
	tx, err := mon.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	lo, hi := a, b
	if lo > hi {
		lo, hi = hi, lo
	}
	var blockerConv int64
	// b が自分で始めた、のつもりで、会話と b の行を入れる（確定しない）。
	if err := tx.QueryRow(ctx,
		`INSERT INTO conversations (workspace_id, kind, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', true, $2, $3) RETURNING id`,
		w.wid, lo, hi).Scan(&blockerConv); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO conversation_members (conversation_id, user_id, last_read_seq, opened_dm) VALUES ($1, $2, 0, true), ($1, $3, 0, false)`, blockerConv, b, a); err != nil {
		t.Fatal(err)
	}

	holderPid := dmwPid(t, tx)
	ch := dmwStartAsync(w, a, b)
	dmwWaitFor(t, mon, holderPid, 1, "始めるが、もう片方の確定を待つ")
	select {
	case r := <-ch:
		t.Fatalf("確定を待たずに終わった: %+v", r)
	default:
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	r := dmwWaitStart(t, ch, "確定のあと")
	if r.err != nil || r.conv != blockerConv {
		t.Fatalf("結果 = %+v、ほしいのは先に入った会話 %d を返す成功", r, blockerConv)
	}
	if w.dmCount(t) != 1 {
		t.Errorf("DM が %d 個、ほしいのは 1", w.dmCount(t))
	}
	if r := w.row(t, blockerConv, a); !r.Exists || !r.Opened {
		t.Errorf("あとから始めた人の行 = %+v、ほしいのは あり・opened true", r)
	}
	if r := w.row(t, blockerConv, b); !r.Exists || !r.Opened {
		t.Errorf("先に始めた人の行 = %+v、opened は true のまま", r)
	}
	if n := w.dmMemberRows(t); n != 2 {
		t.Errorf("DM に入っている行 = %d、ほしいのは 2", n)
	}
}

// 同時（順番を決めて確かめる）：相手のキック・やめるが先（まだ確定していない）なら、始めるは待ち、確定のあと
// 「この人は、もうワークスペースにいません。」で断る。会話も行も作らない（DB 設計書「DM を始めると、相手のキック・やめるが同時」）。
func TestDMStartWaitsForGoneAndIsRejected(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			w := newDMW(t)
			a := w.member(t, "aaa")
			b := w.member(t, "bbb")
			mon := dmwMonPool(t)
			tx, err := mon.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			if _, err := tx.Exec(ctx, `UPDATE workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2`, w.wid, b, state); err != nil {
				t.Fatal(err)
			}
			holderPid := dmwPid(t, tx)
			ch := dmwStartAsync(w, a, b)
			dmwWaitFor(t, mon, holderPid, 1, "始めるが、相手のキック・やめるの確定を待つ")
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			r := dmwWaitStart(t, ch, "確定のあと")
			if !errors.Is(r.err, ErrTargetNotMember) {
				t.Fatalf("err = %v、ほしいのは ErrTargetNotMember", r.err)
			}
			if w.dmCount(t) != 0 || w.dmMemberRows(t) != 0 {
				t.Errorf("断ったのに、DM = %d・行 = %d 残っている", w.dmCount(t), w.dmMemberRows(t))
			}
		})
	}
}

// 同時（順番を決めて確かめる）：始めるが先（相手の行に鍵をかけたあと、もう片方の始めるの確定を待っている）なら、
// 相手のキック・やめるは待ち、始めるが確定したあとで効く。DM の行は残り、読めなくなる（相手は active = false）。
func TestDMStartFirstThenGone(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			w := newDMW(t)
			a := w.member(t, "aaa")
			b := w.member(t, "bbb")
			mon := dmwMonPool(t)
			tx, err := mon.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			lo, hi := a, b
			if lo > hi {
				lo, hi = hi, lo
			}
			var blockerConv int64
			if err := tx.QueryRow(ctx,
				`INSERT INTO conversations (workspace_id, kind, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', true, $2, $3) RETURNING id`,
				w.wid, lo, hi).Scan(&blockerConv); err != nil {
				t.Fatal(err)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO conversation_members (conversation_id, user_id, last_read_seq, opened_dm) VALUES ($1, $2, 0, true), ($1, $3, 0, false)`, blockerConv, b, a); err != nil {
				t.Fatal(err)
			}
			holderPid := dmwPid(t, tx)
			startCh := dmwStartAsync(w, a, b)
			dmwWaitFor(t, mon, holderPid, 1, "始める")
			goneCh := make(chan error, 1)
			go func() {
				var err error
				if state == "kicked" {
					_, err = w.svc.Kick(ctx, w.owner, w.wid, b, newKey(t))
				} else {
					_, err = w.svc.Leave(ctx, b, w.wid, newKey(t))
				}
				goneCh <- err
			}()
			dmwWaitFor(t, mon, holderPid, 2, "相手のキック・やめるが、始めるの終わりを待つ")
			select {
			case err := <-goneCh:
				t.Fatalf("始めるが終わる前にキック・やめるが確定した: %v", err)
			default:
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			r := dmwWaitStart(t, startCh, "始める")
			if r.err != nil || r.conv != blockerConv {
				t.Fatalf("始める = %+v、ほしいのは成功", r)
			}
			select {
			case err := <-goneCh:
				if err != nil {
					t.Fatalf("キック・やめる: %v", err)
				}
			case <-testwait.After():
				t.Fatal("キック・やめるが終わりません")
			}
			var status string
			if err := w.pool.QueryRow(ctx, `SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, w.wid, b).Scan(&status); err != nil || status != state {
				t.Errorf("相手の状態 = %q（%v）、ほしいのは %s", status, err, state)
			}
			if n := w.dmMemberRows(t); n != 2 || w.dmCount(t) != 1 {
				t.Errorf("DM = %d・行 = %d、ほしいのは 1・2（DM の行は残す）", w.dmCount(t), n)
			}
			dms := w.detail(t, a).DMs
			if len(dms) != 1 || dms[0].ID != blockerConv || dms[0].Partner.Active {
				t.Errorf("始めた人の一覧 = %+v、ほしいのは DM 1 つ・相手 active = false", dms)
			}
			if _, err := w.svc.StartDM(ctx, a, w.wid, b); !errors.Is(err, ErrTargetNotMember) {
				t.Errorf("そのあとの始め直し: err = %v、ほしいのは ErrTargetNotMember", err)
			}
		})
	}
}

// 同時（本物の競争）：始めると相手のキック。どちらの順でも、「DM があるのに相手が読める」「DM がないのに成功」にならない。
func TestDMStartRaceGone(t *testing.T) {
	startFirst, goneFirst := 0, 0
	for i := 0; i < 12; i++ {
		w := newDMW(t)
		a := w.member(t, "aaa")
		b := w.member(t, "bbb")
		start := make(chan struct{})
		startCh := make(chan dmwStart, 1)
		goneCh := make(chan error, 1)
		go func() {
			<-start
			got, err := w.svc.StartDM(context.Background(), a, w.wid, b)
			startCh <- dmwStart{got.ConversationID, err}
		}()
		go func() {
			<-start
			_, err := w.svc.Kick(context.Background(), w.owner, w.wid, b, newKey(t))
			goneCh <- err
		}()
		close(start)
		r := dmwWaitStart(t, startCh, "始める")
		var kickErr error
		select {
		case kickErr = <-goneCh:
		case <-testwait.After():
			t.Fatal("キックが終わりません")
		}
		if kickErr != nil {
			t.Fatalf("キック: %v", kickErr)
		}
		switch {
		case r.err == nil:
			startFirst++
			if w.dmCount(t) != 1 || r.conv == 0 {
				t.Errorf("始めるが成功なのに、DM = %d・番号 = %d", w.dmCount(t), r.conv)
			}
			dms := w.detail(t, a).DMs
			if len(dms) != 1 || dms[0].Partner.Active {
				t.Errorf("始めるが先: 一覧 = %+v、相手 active = false のはず", dms)
			}
		case errors.Is(r.err, ErrTargetNotMember):
			goneFirst++
			if w.dmCount(t) != 0 || w.dmMemberRows(t) != 0 {
				t.Errorf("断ったのに、DM = %d・行 = %d 残っている", w.dmCount(t), w.dmMemberRows(t))
			}
		default:
			t.Errorf("始めるのエラー = %v、ほしいのは成功か ErrTargetNotMember", r.err)
		}
	}
	t.Logf("始めるが先 = %d 回・キックが先 = %d 回", startFirst, goneFirst)
}

// =====================================================================
// 一覧に出るとき（F-12「相手の一覧に出るとき」・Q-127）
//
// | 状況                                       | 始めた人 | 相手 | オーナー（当事者でない） | 第三者 |
// | 始めただけ（空）                           | 出る     | 出ない | 出ない                 | 出ない |
// | 相手も自分から始めた（空）                 | 出る     | 出る   | 出ない                 | 出ない |
// | 最初のメッセージが入った（始めた人が送る） | 出る     | 出る   | 出ない                 | 出ない |
// | 最初のメッセージが入った（相手が送る）     | 出る     | 出る   | 出ない                 | 出ない |
// | 始めたのがオーナーでも、同じ                | 出る     | 出ない（空のうちは） |  -         | 出ない |
// =====================================================================
func TestDMListVisibility(t *testing.T) {
	w := newDMW(t)
	a := w.member(t, "aaa")
	b := w.member(t, "bbb")
	c := w.member(t, "ccc")
	d := w.member(t, "ddd2")
	e := w.member(t, "eee")

	// 始めただけ。
	ab := w.startDM(t, a, b)
	w.wantDMs(t, "始めた人（空）", a, ab)
	w.wantDMs(t, "相手（空）", b)
	w.wantDMs(t, "オーナー（空）", w.owner)
	w.wantDMs(t, "第三者（空）", c)
	// 相手も自分から始めた。
	w.startDM(t, b, a)
	w.wantDMs(t, "始めた人（相手も始めた）", a, ab)
	w.wantDMs(t, "相手（自分から始めた）", b, ab)
	w.wantDMs(t, "オーナー（相手も始めた）", w.owner)

	// 最初のメッセージで、相手の一覧にも出る（始めた人が送る）。
	ac := w.startDM(t, a, c)
	w.wantDMs(t, "相手（空・メッセージ前）", c)
	w.send(t, ac, a, "はじめまして")
	w.wantDMs(t, "相手（最初のメッセージのあと）", c, ac)
	w.wantDMs(t, "オーナー（メッセージがあっても当事者でない）", w.owner)
	w.wantDMs(t, "第三者（メッセージがあっても）", d)

	// 相手が先に最初のメッセージを送る（相手は自分から始めていない）。
	ad := w.startDM(t, a, d)
	w.send(t, ad, d, "こちらから")
	w.wantDMs(t, "始めた人（相手が最初に送った）", a, ad, ac, ab)
	w.wantDMs(t, "送った相手", d, ad)

	// オーナーが始めても同じ。
	oe := w.startDM(t, w.owner, e)
	w.wantDMs(t, "オーナーが始めた（空）", w.owner, oe)
	w.wantDMs(t, "オーナーが始めた相手（空）", e)
	w.send(t, oe, w.owner, "オーナーから")
	w.wantDMs(t, "オーナーが始めた相手（メッセージのあと）", e, oe)
	// 当事者でない人のメッセージ入りの DM は、誰の一覧にも出ない。
	w.wantDMs(t, "第三者 c は、a と e の DM を持たない", c, ac)
}

// =====================================================================
// 一覧の並び（F-12「一覧の並びと、いない相手」・DB 設計書 conversation_members）
// 通し番号が一番大きいメッセージの created_at の新しい順。メッセージのない DM は会話の created_at で比べる。同じなら会話の番号の大きい順。
//
// 用意（a が全部始めた）：
//
//	B：空。会話の created_at = +10 分
//	C：メッセージ 1 つ（+20 分）
//	D：メッセージ 1 つ（+5 分）
//	E：空。会話の created_at = +5 分（D と同じ時刻。E のほうが番号が大きい）
//	F：メッセージ 2 つ（1 つめ +30 分・最後の 2 つめ +1 分）…最後のメッセージで比べる
//
// 期待：C(20)・B(10)・E(5・番号が大)・D(5)・F(1)
// =====================================================================
func TestDMListOrder(t *testing.T) {
	ctx := context.Background()
	w := newDMW(t)
	a := w.member(t, "aaa")
	pB, pC, pD, pE, pF := w.member(t, "bb"), w.member(t, "cc"), w.member(t, "dd"), w.member(t, "ee"), w.member(t, "ff")
	cC := w.startDM(t, a, pC)
	cD := w.startDM(t, a, pD)
	cE := w.startDM(t, a, pE)
	cB := w.startDM(t, a, pB)
	cF := w.startDM(t, a, pF)
	w.send(t, cC, a, "C")
	w.send(t, cD, a, "D")
	w.send(t, cF, a, "F1")
	w.send(t, cF, a, "F2")

	base := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	setConv := func(conv int64, d time.Duration) {
		if _, err := w.pool.Exec(ctx, `UPDATE conversations SET created_at = $2 WHERE id = $1`, conv, base.Add(d)); err != nil {
			t.Fatal(err)
		}
	}
	setMsg := func(conv, seq int64, d time.Duration) {
		if _, err := w.pool.Exec(ctx, `UPDATE messages SET created_at = $3 WHERE conversation_id = $1 AND seq = $2`, conv, seq, base.Add(d)); err != nil {
			t.Fatal(err)
		}
	}
	// どの DM も、会話の created_at は古い時刻にしておき、並びがメッセージの時刻で決まることを見る。
	for _, c := range []int64{cC, cD, cF} {
		setConv(c, -24*time.Hour)
	}
	setConv(cB, 10*time.Minute)
	setConv(cE, 5*time.Minute)
	setMsg(cC, 1, 20*time.Minute)
	setMsg(cD, 1, 5*time.Minute)
	setMsg(cF, 1, 30*time.Minute)
	setMsg(cF, 2, 1*time.Minute)
	if cE < cD {
		t.Fatal("前提：E の会話の番号は D より大きいはず")
	}
	w.wantDMs(t, "並び", a, cC, cB, cE, cD, cF)

	// 新しいメッセージが入ると、一番上に来る。
	w.send(t, cF, a, "F3")
	w.wantDMs(t, "新しいメッセージのあと", a, cF, cC, cB, cE, cD)
}

// =====================================================================
// いない相手の DM と、入り直し（F-12・F-32「キックのあと」「また入る」・Q-129）
//
// | 出来事 | 状況                       | 結果 |
// | キック・やめる | 相手の DM（メッセージあり） | 残った人の一覧に同じ DM が残り、相手 active = false。DM の行（2 人分）・メッセージ・会話は消えない |
// | キック・やめる | その人のチャンネルの行        | 全部消える（DM の行は残る） |
// | 一覧を読む     | キックされた・やめた本人       | Get は ErrKicked・ErrLeft |
// | 入り直す       | 前に DM のあった人            | 同じ DM（番号が同じ）が一覧に戻り、相手 active = true。DMPartners は、DM のある今のメンバーだけ |
// | 入り直す       | 初めて入る人                  | DMPartners は空 |
// =====================================================================
func TestDMGoneAndRejoin(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			w := newDMW(t)
			a := w.member(t, "aaa")
			b := w.member(t, "bbb")
			c := w.member(t, "ccc")  // b と DM がない
			d := w.member(t, "ddd2") // b と DM があるが、やめる
			ab := w.startDM(t, a, b)
			w.send(t, ab, a, "a から")
			w.send(t, ab, b, "b から")
			bd := w.startDM(t, d, b)
			w.send(t, bd, d, "d から")
			w.leave(t, d)

			msgsBefore := count(t, w.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, ab)
			w.gone(t, b, state)

			// 残った人：同じ DM が出たまま。相手は active = false。
			dms := w.detail(t, a).DMs
			if len(dms) != 1 || dms[0].ID != ab {
				t.Fatalf("残った人の一覧 = %+v、ほしいのは DM %d の 1 つ", dms, ab)
			}
			p := dms[0].Partner
			var wantLogin, wantDisplay string
			if err := w.pool.QueryRow(ctx, `SELECT login_id, display_name FROM users WHERE id = $1`, b).Scan(&wantLogin, &wantDisplay); err != nil {
				t.Fatal(err)
			}
			if p.ID != b || p.LoginID != wantLogin || p.DisplayName != wantDisplay || p.Active {
				t.Errorf("相手の情報 = %+v、ほしいのは 番号 %d・%s・%s・active false", p, b, wantLogin, wantDisplay)
			}
			// DM の行・会話・メッセージは消えない。チャンネルの行は消える。
			if n := w.dmMemberRows(t); n != 4 {
				t.Errorf("DM に入っている行 = %d、ほしいのは 4（2 つの DM の 2 人分）", n)
			}
			if n := count(t, w.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, ab); n != msgsBefore {
				t.Errorf("メッセージ = %d 件、ほしいのは %d 件のまま", n, msgsBefore)
			}
			if n := count(t, w.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NULL`, ab); n != 1 {
				t.Errorf("DM の会話が消えた・削除の印が付いた")
			}
			if n := count(t, w.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.general, b); n != 0 {
				t.Errorf("出ていった人の、全員のチャンネルの行が %d 件残っている", n)
			}
			// 本人は、一覧を開けない。
			wantErr := ErrKicked
			if state == "left" {
				wantErr = ErrLeft
			}
			if _, err := w.svc.Get(ctx, b, w.wid); !errors.Is(err, wantErr) {
				t.Errorf("出ていった本人の Get: err = %v、ほしいのは %v", err, wantErr)
			}

			// 入り直す：同じ DM が戻る。DMPartners は、DM のある今のメンバー（a だけ。c は DM なし、d はやめている）。
			j := w.rejoin(t, b)
			if j.AlreadyMember {
				t.Errorf("入り直したのに AlreadyMember = true")
			}
			if len(j.DMPartners) != 1 || j.DMPartners[0] != a {
				t.Errorf("DMPartners = %v、ほしいのは [%d]（DM のある今のメンバー。c は DM なし・d はやめている）", j.DMPartners, a)
			}
			_ = c
			dms = w.detail(t, a).DMs
			if len(dms) != 1 || dms[0].ID != ab || !dms[0].Partner.Active {
				t.Errorf("入り直したあと、残っていた人の一覧 = %+v、ほしいのは DM %d・相手 active = true", dms, ab)
			}
			bms := w.detail(t, b).DMs
			if len(bms) != 2 {
				t.Fatalf("入り直した人の一覧 = %+v、ほしいのは 2 つ（a との DM と、やめた d との DM）", bms)
			}
			seen := map[int64]DM{}
			for _, x := range bms {
				seen[x.ID] = x
			}
			if x, ok := seen[ab]; !ok || !x.Partner.Active || x.Partner.ID != a {
				t.Errorf("入り直した人の、a との DM = %+v", seen[ab])
			}
			if x, ok := seen[bd]; !ok || x.Partner.Active {
				t.Errorf("入り直した人の、やめた d との DM = %+v、相手 active = false のはず", seen[bd])
			}
			// 始め直しても、同じ番号。
			if got := w.startDM(t, a, b); got != ab {
				t.Errorf("入り直したあとの始め直し = %d、ほしいのは %d", got, ab)
			}
			// 初めて入る人の DMPartners は空。
			newbie := w.named(t, "tn", "newbie")
			time.Sleep(20 * time.Millisecond)
			cr, err := w.inv.CreateAfter(ctx, w.owner, w.wid, newKey(t), another)
			if err != nil {
				t.Fatal(err)
			}
			nj, err := w.inv.Join(ctx, newbie, cr.Invite.Token)
			if err != nil {
				t.Fatal(err)
			}
			if len(nj.DMPartners) != 0 {
				t.Errorf("初めて入った人の DMPartners = %v、ほしいのは空", nj.DMPartners)
			}
		})
	}
}

// =====================================================================
// DM はチャンネルの一覧・チャンネルの数に入らない（F-12「読める人」）。オーナーも他人の DM は見えない。
//
// | 見る人           | conversations（チャンネルの一覧）| channel_count | dms |
// | オーナー         | チャンネルだけ                    | チャンネルの数 | 自分の DM だけ |
// | 当事者でない人    | チャンネルだけ                    | 0（オーナーでないので入れない） | 自分の DM だけ |
// =====================================================================
func TestDMNotInChannelList(t *testing.T) {
	w := newDMW(t)
	a := w.member(t, "aaa")
	b := w.member(t, "bbb")
	c := w.member(t, "ccc")
	ab := w.startDM(t, a, b)
	w.send(t, ab, a, "ひみつ")
	ac := w.startDM(t, a, c)
	w.send(t, ac, c, "これも")
	oa := w.startDM(t, w.owner, a)

	od := w.detail(t, w.owner)
	if len(od.Conversations) != 1 || od.Conversations[0].Kind != "channel" || od.Conversations[0].ID != w.general {
		t.Errorf("オーナーのチャンネルの一覧 = %+v、ほしいのは全員のチャンネルだけ", od.Conversations)
	}
	if od.ChannelCount != 1 {
		t.Errorf("オーナーの ChannelCount = %d、ほしいのは 1（DM を数えない）", od.ChannelCount)
	}
	w.wantDMs(t, "オーナーの DM（自分が始めたものだけ）", w.owner, oa)
	for name, uid := range map[string]int64{"a": a, "b": b, "c": c} {
		d := w.detail(t, uid)
		for _, conv := range d.Conversations {
			if conv.Kind != "channel" {
				t.Errorf("%s のチャンネルの一覧に %s が入っている: %+v", name, conv.Kind, conv)
			}
		}
		if d.ChannelCount != 0 {
			t.Errorf("%s の ChannelCount = %d、オーナーでないので 0 のはず", name, d.ChannelCount)
		}
	}
	w.wantDMs(t, "a の DM（b・c との分。オーナーが始めた a との空の DM は、オーナーが始めたものなので a には出ない）", a, ac, ab)
	w.wantDMs(t, "b の DM", b, ab)
	w.wantDMs(t, "c の DM", c, ac)
}

// =====================================================================
// 出ていった人がまた入っても、DM の「始めた」は変わらない／空の DM は、始めた人の一覧にだけ残る（Q-127・F-32）
// =====================================================================
func TestDMEmptyStaysWithStarterAfterRejoin(t *testing.T) {
	w := newDMW(t)
	a := w.member(t, "aaa")
	b := w.member(t, "bbb")
	ab := w.startDM(t, a, b)
	w.kick(t, a)
	w.rejoin(t, a)
	w.wantDMs(t, "入り直した、始めた人", a, ab)
	w.wantDMs(t, "相手（空のまま）", b)
	// 相手がキックされて入り直しても、空の DM は相手の一覧に出ない。
	w.leave(t, b)
	w.rejoin(t, b)
	w.wantDMs(t, "入り直した相手（空のまま）", b)
}

// 同時に始めるとき、やめた人どうしの組みでも 500 にならない、のではなく、
// 並べて何度も始めても、会話の数が増えない（同時の Get との重なり）。
func TestDMStartManyTimesKeepsOne(t *testing.T) {
	w := newDMW(t)
	a := w.member(t, "aaa")
	b := w.member(t, "bbb")
	var wg sync.WaitGroup
	results := make([]dmwStart, 10)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			from, to := a, b
			if i%2 == 1 {
				from, to = b, a
			}
			got, err := w.svc.StartDM(context.Background(), from, w.wid, to)
			results[i] = dmwStart{got.ConversationID, err}
		}(i)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-testwait.After():
		t.Fatal("終わりません")
	}
	for i, r := range results {
		if r.err != nil || r.conv != results[0].conv || r.conv == 0 {
			t.Errorf("%d 番目 = 番号 %d・エラー %v、ほしいのは全部同じ番号の成功", i, r.conv, r.err)
		}
	}
	if w.dmCount(t) != 1 || w.dmMemberRows(t) != 2 {
		t.Errorf("DM = %d・行 = %d、ほしいのは 1・2", w.dmCount(t), w.dmMemberRows(t))
	}
}
