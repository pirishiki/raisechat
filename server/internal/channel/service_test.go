package channel

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// テストの根拠は、設計書（機能定義書の 2.1・F-11・F-22・F-23・A-06・F-33、DB 設計書の conversations・
// conversation_members・5「同時に起きたときの決まり」、要件定義書の Q-56〜Q-65）だけ。
// 場面の番号（S01〜S27）は、テストの依頼で決めた番号。
//
// テストの決まり：
//   - ほかのパッケージのテストと同じ DB を同時に使うので、表を空にしない（TRUNCATE・条件なしの DELETE をしない）。
//   - テストごとに、重ならないユーザー・ワークスペースを作り、数えるときは「その会話・その人の行」だけを数える。
//   - 見えない文字は、ソースに直接書かず、番号から作る。

// 画面に出す文（機能定義書の F-22・F-23）。
const (
	wantNameDup  = "同じ名前のチャンネルがあります"
	wantDescLong = "説明は 200 文字までにしてください"
)

func tKey() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return "k" + hex.EncodeToString(b)
}

func tOpen(t *testing.T) (*Service, *workspace.Service, *pgxpool.Pool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	return NewService(pool), workspace.NewService(pool), pool
}

func tCount(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func tExec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func tNewUser(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	var id int64
	err := pool.QueryRow(context.Background(),
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'dummy-hash', '太郎') RETURNING id`,
		"c"+hex.EncodeToString(b)).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// tStartTogether は、n 本の処理を同じ合図で一斉に始めて、全部の終わりを待つ。
func tStartTogether(n int, f func(i int)) {
	var ready, done sync.WaitGroup
	start := make(chan struct{})
	ready.Add(n)
	done.Add(n)
	for i := 0; i < n; i++ {
		go func(i int) {
			defer done.Done()
			ready.Done()
			<-start
			f(i)
		}(i)
	}
	ready.Wait()
	close(start)
	done.Wait()
}

// tEnv は、オーナー 1 人と、そのワークスペース（全員のチャンネルつき）。
type tEnv struct {
	svc     *Service
	ws      *workspace.Service
	pool    *pgxpool.Pool
	owner   int64
	wid     int64
	general int64
}

func tNewEnv(t *testing.T) tEnv {
	t.Helper()
	svc, ws, pool := tOpen(t)
	owner := tNewUser(t, pool)
	c, err := ws.Create(context.Background(), owner, "チャンネルのテスト", tKey())
	if err != nil {
		t.Fatal(err)
	}
	return tEnv{svc: svc, ws: ws, pool: pool, owner: owner, wid: c.Workspace.ID, general: c.GeneralConversationID}
}

// newWorkspaceOf は、同じオーナーの別のワークスペースを作る。
func (e tEnv) newWorkspaceOf(t *testing.T) (wid, general int64) {
	t.Helper()
	c, err := e.ws.Create(context.Background(), e.owner, "別のワークスペース", tKey())
	if err != nil {
		t.Fatal(err)
	}
	return c.Workspace.ID, c.GeneralConversationID
}

// addMember は、新しい人を、ワークスペース（active）と全員のチャンネルに入れる。
func (e tEnv) addMember(t *testing.T) int64 {
	t.Helper()
	u := tNewUser(t, e.pool)
	tExec(t, e.pool, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, u)
	tExec(t, e.pool, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e.general, u)
	return u
}

// addWithStatus は、ワークスペースの行の status が指定のもの（left・kicked）の人を作る。
func (e tEnv) addWithStatus(t *testing.T, status string) int64 {
	t.Helper()
	u := tNewUser(t, e.pool)
	tExec(t, e.pool, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, $3)`, e.wid, u, status)
	return u
}

func (e tEnv) mustCreate(t *testing.T, name string, private bool) int64 {
	t.Helper()
	c, err := e.svc.Create(context.Background(), e.owner, e.wid, name, "", private, tKey())
	if err != nil {
		t.Fatalf("チャンネル %q を作れません: %v", name, err)
	}
	if c.Replayed {
		t.Fatalf("新しい合言葉なのに Replayed が true")
	}
	return c.Channel.ID
}

func (e tEnv) mustJoin(t *testing.T, user, conv int64) {
	t.Helper()
	if _, err := e.svc.Join(context.Background(), user, e.wid, conv); err != nil {
		t.Fatalf("参加できません: %v", err)
	}
}

func (e tEnv) mustInvite(t *testing.T, inviter, conv, target int64) {
	t.Helper()
	if _, err := e.svc.Invite(context.Background(), inviter, e.wid, conv, target); err != nil {
		t.Fatalf("招待できません: %v", err)
	}
}

func (e tEnv) rows(t *testing.T, conv, user int64) int {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, conv, user)
}

func (e tEnv) allRows(t *testing.T, conv int64) int {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1`, conv)
}

func (e tEnv) access(t *testing.T, user, conv int64) Access {
	t.Helper()
	a, err := AccessOf(context.Background(), e.pool, user, e.wid, conv)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func (e tEnv) wantAccess(t *testing.T, label string, user, conv int64, want Access) {
	t.Helper()
	if got := e.access(t, user, conv); got != want {
		t.Errorf("%s: AccessOf = %d、ほしいのは %d", label, got, want)
	}
}

// find は、その人の Get の一覧から、会話を探す。
func (e tEnv) find(t *testing.T, user, conv int64) (workspace.Conversation, bool) {
	t.Helper()
	d, err := e.ws.Get(context.Background(), user, e.wid)
	if err != nil {
		t.Fatalf("Get できません: %v", err)
	}
	for _, c := range d.Conversations {
		if c.ID == conv {
			return c, true
		}
	}
	return workspace.Conversation{}, false
}

func (e tEnv) wantVisible(t *testing.T, label string, user, conv int64, joined bool, members int) {
	t.Helper()
	c, ok := e.find(t, user, conv)
	if !ok {
		t.Errorf("%s: Get の一覧に出ていません", label)
		return
	}
	if c.Joined != joined {
		t.Errorf("%s: joined = %v、ほしいのは %v", label, c.Joined, joined)
	}
	if members >= 0 && c.MemberCount != members {
		t.Errorf("%s: member_count = %d、ほしいのは %d", label, c.MemberCount, members)
	}
}

func (e tEnv) wantHidden(t *testing.T, label string, user, conv int64) {
	t.Helper()
	if _, ok := e.find(t, user, conv); ok {
		t.Errorf("%s: Get の一覧に出てはいけないのに出ています", label)
	}
}

// fillChannels は、チャンネルを SQL で直接 n 個入れる（誰も入っていない。半分はプライベート）。
func fillChannels(t *testing.T, pool *pgxpool.Pool, wid int64, n int) []int64 {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private)
		 SELECT $1, 'channel', 'fill' || g, (g % 2 = 0) FROM generate_series(1, $2) AS g RETURNING id`, wid, n)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return ids
}

func (e tEnv) liveChannels(t *testing.T) int {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'channel' AND deleted_at IS NULL`, e.wid)
}

func tInvisible(code rune) string { return string(code) }

func sorted(ids []int64) []int64 {
	out := append([]int64(nil), ids...)
	sort.Slice(out, func(a, b int) bool { return out[a] < out[b] })
	return out
}

func wantIDs(t *testing.T, label string, got []int64, want ...int64) {
	t.Helper()
	g, w := sorted(got), sorted(want)
	if len(g) != len(w) {
		t.Errorf("%s: %v、ほしいのは %v", label, g, w)
		return
	}
	for i := range g {
		if g[i] != w[i] {
			t.Errorf("%s: %v、ほしいのは %v", label, g, w)
			return
		}
	}
}

// S01：オーナーがパブリックを作る。自分が入っている・Get の一覧に出る。ほかのメンバーには「入っていない」で出る。
func TestS01CreatePublic(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)

	c, err := e.svc.Create(context.Background(), e.owner, e.wid, "dev", "開発の話", false, tKey())
	if err != nil {
		t.Fatal(err)
	}
	if c.Replayed || c.Channel.ID == 0 || c.Channel.Name != "dev" || c.Channel.Description != "開発の話" || c.Channel.IsPrivate {
		t.Errorf("作った結果 = %+v", c)
	}
	id := c.Channel.ID
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND workspace_id = $2 AND kind = 'channel'
		AND NOT is_private AND NOT is_general AND created_by = $3 AND client_key IS NOT NULL AND deleted_at IS NULL`, id, e.wid, e.owner); n != 1 {
		t.Errorf("conversations の行が決まりどおりではない")
	}
	if e.rows(t, id, e.owner) != 1 || e.allRows(t, id) != 1 {
		t.Errorf("入っている行 = %d（オーナーだけ 1 つのはず）", e.allRows(t, id))
	}
	e.wantAccess(t, "オーナー", e.owner, id, AccessMember)
	e.wantVisible(t, "オーナーの一覧", e.owner, id, true, 1)
	e.wantVisible(t, "ほかのメンバーの一覧", other, id, false, 1)
	e.wantAccess(t, "ほかのメンバー", other, id, AccessReader)
	// Q-64：作った時点は、会話の一番新しいメッセージ（0）まで読んだことにする。
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND last_read_seq = 0`, id); n != 1 {
		t.Errorf("last_read_seq が 0 ではない")
	}
}

// S02：プライベートを作る。ほかのメンバーの一覧には出ない。オーナーには出る。
func TestS02CreatePrivate(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)

	id := e.mustCreate(t, "secret", true)
	var private bool
	if err := e.pool.QueryRow(context.Background(), `SELECT is_private FROM conversations WHERE id = $1`, id).Scan(&private); err != nil || !private {
		t.Errorf("is_private = %v, %v", private, err)
	}
	e.wantVisible(t, "オーナー", e.owner, id, true, 1)
	e.wantHidden(t, "ほかのメンバー", other, id)
	e.wantAccess(t, "ほかのメンバー", other, id, AccessNone)
	e.wantAccess(t, "オーナー", e.owner, id, AccessMember)
}

// S03：説明つき・説明なし。説明は前後の空白を取る。Get に出る。
func TestS03Description(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()

	c1, err := e.svc.Create(ctx, e.owner, e.wid, "with-desc", "  みんなの雑談  ", false, tKey())
	if err != nil {
		t.Fatal(err)
	}
	if c1.Channel.Description != "みんなの雑談" {
		t.Errorf("説明 = %q、前後の空白を取った形のはず", c1.Channel.Description)
	}
	c2, err := e.svc.Create(ctx, e.owner, e.wid, "no-desc", "", false, tKey())
	if err != nil {
		t.Fatal(err)
	}
	if c2.Channel.Description != "" {
		t.Errorf("説明なしの説明 = %q", c2.Channel.Description)
	}
	got1, _ := e.find(t, e.owner, c1.Channel.ID)
	got2, _ := e.find(t, e.owner, c2.Channel.ID)
	if got1.Description != "みんなの雑談" || got2.Description != "" {
		t.Errorf("Get の説明 = %q・%q", got1.Description, got2.Description)
	}
}

// 名前の前後の空白は取って保存する（C-09）。
func TestCreateTrimsName(t *testing.T) {
	e := tNewEnv(t)
	c, err := e.svc.Create(context.Background(), e.owner, e.wid, "  trimmed  ", "", false, tKey())
	if err != nil {
		t.Fatal(err)
	}
	if c.Channel.Name != "trimmed" {
		t.Errorf("名前 = %q", c.Channel.Name)
	}
	_, err = e.svc.Create(context.Background(), e.owner, e.wid, "trimmed", "", false, tKey())
	assertField(t, err, FieldName, wantNameDup)
}

// S04：入っていないパブリックは、メンバーの一覧に joined=false で出て、読める（AccessReader）。入っていないプライベートは出ない。
func TestS04PublicNotJoinedIsReadable(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)

	e.wantVisible(t, "パブリック", other, pub, false, 1)
	e.wantAccess(t, "パブリック", other, pub, AccessReader)
	e.wantHidden(t, "プライベート", other, priv)
	e.wantAccess(t, "プライベート", other, priv, AccessNone)
}

// S05：参加すると、入っていて・joined=true・人数が増える。読んだところは、その時点の一番新しいメッセージ（Q-64）。
func TestS05Join(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)
	pub := e.mustCreate(t, "open", false)
	tExec(t, e.pool, `UPDATE conversations SET last_seq = 7 WHERE id = $1`, pub)

	already, err := e.svc.Join(context.Background(), other, e.wid, pub)
	if err != nil || already {
		t.Fatalf("Join = %v, %v", already, err)
	}
	e.wantAccess(t, "参加後", other, pub, AccessMember)
	e.wantVisible(t, "参加後", other, pub, true, 2)
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 AND last_read_seq = 7`, pub, other); n != 1 {
		t.Errorf("last_read_seq が last_seq（7）になっていない")
	}
}

// S06：プライベートに招待すると、相手はすぐ入っている（一覧に出る）。読んだところは、その時点の一番新しいメッセージ。
func TestS06InvitePrivate(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)
	priv := e.mustCreate(t, "closed", true)
	tExec(t, e.pool, `UPDATE conversations SET last_seq = 5 WHERE id = $1`, priv)

	already, err := e.svc.Invite(context.Background(), e.owner, e.wid, priv, other)
	if err != nil || already {
		t.Fatalf("Invite = %v, %v", already, err)
	}
	e.wantAccess(t, "招待後", other, priv, AccessMember)
	e.wantVisible(t, "招待後", other, priv, true, 2)
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 AND last_read_seq = 5`, priv, other); n != 1 {
		t.Errorf("last_read_seq が last_seq（5）になっていない")
	}
	// 招待された人は、さらにほかの人を招待できる（入っている人なら誰でも）。
	third := e.addMember(t)
	e.mustInvite(t, other, priv, third)
	e.wantAccess(t, "さらに招待", third, priv, AccessMember)
}

// S07：抜ける。パブリックは読めるまま（書けない）、プライベートは一覧から消えて読めない。過去のメッセージは残る。
func TestS07Leave(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	e.mustJoin(t, other, pub)
	e.mustInvite(t, e.owner, priv, other)
	tExec(t, e.pool, `INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256) VALUES ($1, 1, $2, '残る', $3, sha256(convert_to('残る', 'UTF8')))`, pub, other, tKey())

	left, err := e.svc.Leave(context.Background(), other, e.wid, pub)
	if err != nil || !left {
		t.Fatalf("パブリックの Leave = %v, %v", left, err)
	}
	e.wantAccess(t, "パブリックを抜けた", other, pub, AccessReader)
	e.wantVisible(t, "パブリックを抜けた", other, pub, false, 1)

	left, err = e.svc.Leave(context.Background(), other, e.wid, priv)
	if err != nil || !left {
		t.Fatalf("プライベートの Leave = %v, %v", left, err)
	}
	e.wantAccess(t, "プライベートを抜けた", other, priv, AccessNone)
	e.wantHidden(t, "プライベートを抜けた", other, priv)

	if n := tCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, pub); n != 1 {
		t.Errorf("抜けても過去のメッセージは残るはず: %d 行", n)
	}
	// 誰もいなくなったプライベートは残る（オーナーが一覧から消せる）。
	if _, err := e.svc.Leave(context.Background(), e.owner, e.wid, priv); err != nil {
		t.Fatal(err)
	}
	if e.allRows(t, priv) != 0 {
		t.Errorf("誰もいないはず")
	}
	e.wantVisible(t, "誰もいないプライベート（オーナー）", e.owner, priv, false, 0)
}

// S08：削除する。メッセージと入っている行が 0 行。会話の行は deleted_at つきで残る。同じ名前でまた作れる。一覧から消える。
func TestS08Delete(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)
	id := e.mustCreate(t, "temp", false)
	e.mustJoin(t, other, id)
	for i := 1; i <= 3; i++ {
		tExec(t, e.pool, `INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256) VALUES ($1, $2, $3, 'm', $4, sha256('m'))`, id, i, other, tKey())
	}

	d, err := e.svc.Delete(context.Background(), e.owner, e.wid, id)
	if err != nil {
		t.Fatal(err)
	}
	if d.Already {
		t.Errorf("1 回目なのに Already")
	}
	// 知らせる相手：パブリックなので、ワークスペースのメンバー全員。
	wantIDs(t, "Audience", d.Audience, e.owner, other)
	if n := tCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, id); n != 0 {
		t.Errorf("メッセージが %d 行残っている", n)
	}
	if e.allRows(t, id) != 0 {
		t.Errorf("入っている行が残っている")
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NOT NULL AND kind = 'channel'`, id); n != 1 {
		t.Errorf("会話の行が deleted_at つきで残っていない")
	}
	e.wantHidden(t, "削除後のオーナー", e.owner, id)
	e.wantHidden(t, "削除後のメンバー", other, id)
	e.wantAccess(t, "削除後", other, id, AccessDeleted)
	// 同じ名前（大文字小文字違いも）でまた作れる。
	again := e.mustCreate(t, "TEMP", false)
	if again == id {
		t.Errorf("同じ番号で作り直された")
	}
}

// S09：オーナーは、入っていないプライベートを削除できる。Get に名前が出る（joined=false）。中身は読めない。
func TestS09OwnerDeletesUnjoinedPrivate(t *testing.T) {
	e := tNewEnv(t)
	member := e.addMember(t)
	priv := e.mustCreate(t, "hidden", true)
	e.mustInvite(t, e.owner, priv, member)
	if _, err := e.svc.Leave(context.Background(), e.owner, e.wid, priv); err != nil {
		t.Fatal(err)
	}

	e.wantVisible(t, "入っていないオーナー", e.owner, priv, false, 1)
	e.wantAccess(t, "入っていないオーナー", e.owner, priv, AccessNone)

	d, err := e.svc.Delete(context.Background(), e.owner, e.wid, priv)
	if err != nil || d.Already {
		t.Fatalf("Delete = %+v, %v", d, err)
	}
	// プライベートの知らせの相手：入っていた人とオーナー。
	wantIDs(t, "Audience", d.Audience, e.owner, member)
	if e.allRows(t, priv) != 0 {
		t.Errorf("入っている行が残っている")
	}
}

// S10：並び。全員のチャンネルが先頭、あとは名前の順（パブリックもプライベートも混ぜて）。
func TestS10Order(t *testing.T) {
	e := tNewEnv(t)
	for _, n := range []struct {
		name    string
		private bool
	}{{"delta", false}, {"alpha", true}, {"charlie", false}, {"bravo", true}} {
		e.mustCreate(t, n.name, n.private)
	}
	d, err := e.ws.Get(context.Background(), e.owner, e.wid)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, c := range d.Conversations {
		names = append(names, c.Name)
	}
	want := []string{"general", "alpha", "bravo", "charlie", "delta"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Errorf("並び = %v、ほしいのは %v", names, want)
	}
	if !d.Conversations[0].IsGeneral {
		t.Errorf("先頭が全員のチャンネルではない")
	}
}

// Get の channel_count は、オーナーにだけ入る。削除したものは数えない。
func TestGetChannelCount(t *testing.T) {
	e := tNewEnv(t)
	other := e.addMember(t)
	a := e.mustCreate(t, "a1", false)
	e.mustCreate(t, "b1", true)

	d, err := e.ws.Get(context.Background(), e.owner, e.wid)
	if err != nil || d.ChannelCount != 3 {
		t.Fatalf("オーナーの ChannelCount = %d, %v、ほしいのは 3（全員のチャンネル・パブリック・プライベート）", d.ChannelCount, err)
	}
	if _, err := e.svc.Delete(context.Background(), e.owner, e.wid, a); err != nil {
		t.Fatal(err)
	}
	d, _ = e.ws.Get(context.Background(), e.owner, e.wid)
	if d.ChannelCount != 2 {
		t.Errorf("削除後の ChannelCount = %d、ほしいのは 2", d.ChannelCount)
	}
	d, err = e.ws.Get(context.Background(), other, e.wid)
	if err != nil || d.ChannelCount != 0 {
		t.Errorf("オーナーでない人の ChannelCount = %d, %v、0 のはず", d.ChannelCount, err)
	}
}

// S11：オーナーでない人の作る・削除は ErrNotFound。ワークスペースのメンバーでない人・ない番号も。
func TestS11NonOwner(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	member := e.addMember(t)
	outsider := tNewUser(t, e.pool)
	left := e.addWithStatus(t, "left")
	pub := e.mustCreate(t, "open", false)

	for name, u := range map[string]int64{"メンバー": member, "メンバーでない人": outsider, "やめた人": left} {
		if _, err := e.svc.Create(ctx, u, e.wid, "mine-"+name[:3], "", false, tKey()); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s の Create の err = %v、ErrNotFound のはず", name, err)
		}
		if _, err := e.svc.Delete(ctx, u, e.wid, pub); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s の Delete の err = %v、ErrNotFound のはず", name, err)
		}
	}
	if _, err := e.svc.Create(ctx, e.owner, 0, "x", "", false, tKey()); !errors.Is(err, ErrNotFound) {
		t.Errorf("ない番号のワークスペースの Create の err = %v", err)
	}
	if n := e.liveChannels(t); n != 2 {
		t.Errorf("断ったのにチャンネルが増減している: %d", n)
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NOT NULL`, pub); n != 0 {
		t.Errorf("断ったのに削除されている")
	}
}

func assertField(t *testing.T, err error, field, want string) {
	t.Helper()
	var verr *ValidationError
	if !errors.As(err, &verr) {
		t.Errorf("*ValidationError ではありません: err = %v", err)
		return
	}
	got, ok := verr.Fields[field]
	if !ok {
		t.Errorf("fields に %q がありません: %v", field, verr.Fields)
		return
	}
	if want != "" && got != want {
		t.Errorf("%s の文 = %q、ほしいのは %q", field, got, want)
	}
	if want == "" && got == "" {
		t.Errorf("%s の文が空です", field)
	}
}

// S12：名前・説明の決まり。
func TestS12Validation(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	e.mustCreate(t, "Taken", false)
	e.mustCreate(t, "secret", true)

	nameCases := []struct {
		label, name, want string
	}{
		{"空", "", ""},
		{"空白だけ", "   ", ""},
		{"全角空白だけ", tInvisible(0x3000) + tInvisible(0x3000), ""},
		{"51 文字", strings.Repeat("あ", 51), ""},
		{"見えない文字だけ", tInvisible(0x200B) + tInvisible(0x200B), ""},
		{"改行を含む", "ab" + tInvisible(0x0A) + "cd", ""},
		{"重なり（同じ）", "Taken", wantNameDup},
		{"重なり（大文字小文字違い）", "taken", wantNameDup},
		{"重なり（全員のチャンネルと大文字小文字違い）", "General", wantNameDup},
		{"重なり（プライベートと）", "secret", wantNameDup},
		{"重なり（プライベートと大文字小文字違い）", "SECRET", wantNameDup},
	}
	for _, c := range nameCases {
		_, err := e.svc.Create(ctx, e.owner, e.wid, c.name, "", false, tKey())
		t.Logf("%s: %v", c.label, err)
		assertField(t, err, FieldName, c.want)
	}

	descCases := []struct {
		label, desc, want string
	}{
		{"201 文字", strings.Repeat("あ", 201), wantDescLong},
		{"改行を含む", "a" + tInvisible(0x0A) + "b", ""},
		{"見えない文字を含む", "a" + tInvisible(0x200B) + "b", ""},
	}
	for i, c := range descCases {
		_, err := e.svc.Create(ctx, e.owner, e.wid, "d"+strconv.Itoa(i), c.desc, false, tKey())
		t.Logf("説明 %s: %v", c.label, err)
		assertField(t, err, FieldDescription, c.want)
	}

	// 通る：名前 50 文字・説明 200 文字（見た目の 1 文字を 1 と数える。絵文字も 1）。
	if _, err := e.svc.Create(ctx, e.owner, e.wid, strings.Repeat("あ", 50), strings.Repeat("い", 200), false, tKey()); err != nil {
		t.Errorf("名前 50 文字・説明 200 文字が通りません: %v", err)
	}
	if _, err := e.svc.Create(ctx, e.owner, e.wid, strings.Repeat("😀", 50), strings.Repeat("😀", 200), true, tKey()); err != nil {
		t.Errorf("絵文字の名前 50・説明 200 が通りません: %v", err)
	}
	// 断られたものは、1 つも作られていない（general・Taken・secret・上の 2 つ）。
	if n := e.liveChannels(t); n != 5 {
		t.Errorf("チャンネルの数 = %d、ほしいのは 5", n)
	}
}

// 名前と説明の両方がだめなときは、どちらの入力の下にも出す（画面は fields で出す場所を決める）。
func TestValidationBothFields(t *testing.T) {
	e := tNewEnv(t)
	_, err := e.svc.Create(context.Background(), e.owner, e.wid, "", strings.Repeat("あ", 201), false, tKey())
	var verr *ValidationError
	if !errors.As(err, &verr) {
		t.Fatalf("err = %v", err)
	}
	if verr.Fields[FieldName] == "" || verr.Fields[FieldDescription] != wantDescLong {
		t.Errorf("fields = %v", verr.Fields)
	}
}

// 合言葉の形が違うと、ErrBadClientKey。
func TestBadClientKey(t *testing.T) {
	e := tNewEnv(t)
	for _, k := range []string{"", "short", strings.Repeat("a", 65), "has space has space"} {
		if _, err := e.svc.Create(context.Background(), e.owner, e.wid, "x", "", false, k); !errors.Is(err, ErrBadClientKey) {
			t.Errorf("合言葉 %q の err = %v、ErrBadClientKey のはず", k, err)
		}
	}
}

// S13：全員のチャンネルは、削除できない・抜けられない。
func TestS13General(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	if _, err := e.svc.Delete(ctx, e.owner, e.wid, e.general); !errors.Is(err, ErrGeneral) {
		t.Errorf("全員のチャンネルの Delete の err = %v、ErrGeneral のはず", err)
	}
	if _, err := e.svc.Leave(ctx, e.owner, e.wid, e.general); !errors.Is(err, ErrGeneral) {
		t.Errorf("全員のチャンネルの Leave の err = %v、ErrGeneral のはず", err)
	}
	if e.rows(t, e.general, e.owner) != 1 {
		t.Errorf("断ったのに行が消えた")
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NULL`, e.general); n != 1 {
		t.Errorf("断ったのに削除された")
	}
	// 全員のチャンネルへの参加は「もう入っている」。
	if already, err := e.svc.Join(ctx, e.owner, e.wid, e.general); err != nil || !already {
		t.Errorf("全員のチャンネルの Join = %v, %v", already, err)
	}
}

// S14：入っていないプライベートを開く・参加する・招待する・人の一覧は、見つかりません。オーナーでも読めない。
func TestS14PrivateIsHidden(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	member := e.addMember(t)
	priv := e.mustCreate(t, "closed", true)
	e.mustInvite(t, e.owner, priv, member)
	if _, err := e.svc.Leave(ctx, e.owner, e.wid, priv); err != nil {
		t.Fatal(err)
	}
	outsider := e.addMember(t)

	e.wantAccess(t, "入っていないオーナー", e.owner, priv, AccessNone)
	e.wantAccess(t, "入っていないメンバー", outsider, priv, AccessNone)
	for name, u := range map[string]int64{"オーナー": e.owner, "メンバー": outsider} {
		if _, err := e.svc.Join(ctx, u, e.wid, priv); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s の Join の err = %v、ErrNotFound のはず", name, err)
		}
		if _, err := e.svc.Members(ctx, u, e.wid, priv); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s の Members の err = %v、ErrNotFound のはず", name, err)
		}
		if _, err := e.svc.Invite(ctx, u, e.wid, priv, outsider); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s の Invite の err = %v、ErrNotFound のはず", name, err)
		}
	}
	if e.rows(t, priv, outsider) != 0 || e.rows(t, priv, e.owner) != 0 {
		t.Errorf("断ったのに行ができている")
	}
	// ほかのワークスペースのチャンネル・ない番号。
	_, general2 := e.newWorkspaceOf(t)
	for name, conv := range map[string]int64{"別のワークスペースのもの": general2, "ない番号": 0} {
		if _, err := e.svc.Join(ctx, e.owner, e.wid, conv); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s の Join の err = %v", name, err)
		}
		if _, err := e.svc.Members(ctx, e.owner, e.wid, conv); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s の Members の err = %v", name, err)
		}
	}
}

// S16：招待の決まり。
func TestS16InviteRules(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	member := e.addMember(t)
	target := e.addMember(t)
	outsider := tNewUser(t, e.pool) // ワークスペースにいない人
	leftUser := e.addWithStatus(t, "left")
	kickedUser := e.addWithStatus(t, "kicked")
	priv := e.mustCreate(t, "closed", true)
	pub := e.mustCreate(t, "open", false)

	// 入っていない人（ワークスペースのメンバー）は招待できない。
	if _, err := e.svc.Invite(ctx, member, e.wid, priv, target); !errors.Is(err, ErrNotFound) {
		t.Errorf("入っていない人の Invite の err = %v、ErrNotFound のはず", err)
	}
	// ワークスペースのメンバーでない人は招待できない。
	if _, err := e.svc.Invite(ctx, outsider, e.wid, priv, target); !errors.Is(err, ErrNotFound) {
		t.Errorf("ワークスペースにいない人の Invite の err = %v", err)
	}
	// 相手がワークスペースのメンバーでない（いない・やめた・キックされた）。
	for name, u := range map[string]int64{"いない人": outsider, "やめた人": leftUser, "キックされた人": kickedUser} {
		if _, err := e.svc.Invite(ctx, e.owner, e.wid, priv, u); !errors.Is(err, ErrTargetNotMember) {
			t.Errorf("%s を招待した err = %v、ErrTargetNotMember のはず", name, err)
		}
		if e.rows(t, priv, u) != 0 {
			t.Errorf("%s が入ってしまった", name)
		}
	}
	// パブリックへの招待は、ErrNotFound（自分で参加できるので、招待の仕組みはない）。
	if _, err := e.svc.Invite(ctx, e.owner, e.wid, pub, target); !errors.Is(err, ErrNotFound) {
		t.Errorf("パブリックへの Invite の err = %v、ErrNotFound のはず", err)
	}
	if e.rows(t, pub, target) != 0 {
		t.Errorf("パブリックに招待で入ってしまった")
	}
	// 全員のチャンネルへの招待も、パブリックと同じ。
	if _, err := e.svc.Invite(ctx, e.owner, e.wid, e.general, target); !errors.Is(err, ErrNotFound) {
		t.Errorf("全員のチャンネルへの Invite の err = %v", err)
	}
	// 別のワークスペースの人は招待できない（相手が別のワークスペースのメンバー）。
	other := tNewUser(t, e.pool)
	wid2, _ := e.newWorkspaceOf(t)
	tExec(t, e.pool, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, wid2, other)
	if _, err := e.svc.Invite(ctx, e.owner, e.wid, priv, other); !errors.Is(err, ErrTargetNotMember) {
		t.Errorf("別のワークスペースの人を招待した err = %v", err)
	}
	// ない番号の会話。
	if _, err := e.svc.Invite(ctx, e.owner, e.wid, 0, target); !errors.Is(err, ErrNotFound) {
		t.Errorf("ない番号の Invite の err = %v", err)
	}
}

// S17：100 個あるとき 101 個目は ErrLimit（全員のチャンネル・プライベートも数える）。削除したものは数えない。
func TestS17Limit(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	// 全員のチャンネル 1 つ + 99 個（半分はオーナーが入っていないプライベート）= 100 個。
	ids := fillChannels(t, e.pool, e.wid, MaxPerWorkspace-1)
	if e.liveChannels(t) != MaxPerWorkspace {
		t.Fatalf("前提：チャンネル = %d", e.liveChannels(t))
	}

	for _, private := range []bool{false, true} {
		if _, err := e.svc.Create(ctx, e.owner, e.wid, "over"+strconv.FormatBool(private), "", private, tKey()); !errors.Is(err, ErrLimit) {
			t.Errorf("101 個目（private=%v）の err = %v、ErrLimit のはず", private, err)
		}
	}
	if e.liveChannels(t) != MaxPerWorkspace {
		t.Errorf("断ったのに数が増えた")
	}

	// 削除したものは数えない：1 つ削除すると、また作れる。2 つ目は断られる。
	if _, err := e.svc.Delete(ctx, e.owner, e.wid, ids[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Create(ctx, e.owner, e.wid, "again", "", false, tKey()); err != nil {
		t.Fatalf("1 つ削除したあとの Create: %v", err)
	}
	if _, err := e.svc.Create(ctx, e.owner, e.wid, "again2", "", false, tKey()); !errors.Is(err, ErrLimit) {
		t.Errorf("また 100 個になったあとの err = %v", err)
	}
	if got := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND deleted_at IS NOT NULL`, e.wid); got != 1 {
		t.Errorf("削除済みの行 = %d", got)
	}
}

// 100 個のとき、同じ合言葉の 2 回目は、上限の断りではなく前のものを返す（DB 設計書 5。合言葉を先に見る）。
func TestLimitReplayWinsOverLimit(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	fillChannels(t, e.pool, e.wid, MaxPerWorkspace-2) // 全員のチャンネルと合わせて 99 個
	key := tKey()
	first, err := e.svc.Create(ctx, e.owner, e.wid, "last", "", false, key)
	if err != nil {
		t.Fatal(err)
	}
	if e.liveChannels(t) != MaxPerWorkspace {
		t.Fatalf("前提：チャンネル = %d", e.liveChannels(t))
	}
	again, err := e.svc.Create(ctx, e.owner, e.wid, "last", "", false, key)
	if err != nil || !again.Replayed || again.Channel.ID != first.Channel.ID {
		t.Errorf("100 個のときの 2 回目 = %+v, %v、前のものが返るはず", again, err)
	}
}

// S18：同じ合言葉で 2 回作る → 1 つだけ。2 回目は Replayed で、前の名前・説明・種類のまま。
func TestS18Replay(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	key := tKey()
	first, err := e.svc.Create(ctx, e.owner, e.wid, "first", "最初の説明", true, key)
	if err != nil || first.Replayed {
		t.Fatalf("1 回目 = %+v, %v", first, err)
	}
	second, err := e.svc.Create(ctx, e.owner, e.wid, "changed", "違う説明", false, key)
	if err != nil {
		t.Fatalf("2 回目の err = %v", err)
	}
	if !second.Replayed || second.Channel != first.Channel {
		t.Errorf("2 回目 = %+v、1 回目 = %+v（前のものがそのまま返るはず）", second, first)
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'channel' AND NOT is_general`, e.wid); n != 1 {
		t.Errorf("チャンネルの行 = %d、ほしいのは 1", n)
	}
}

// S18：2 回目の返事の人数は、決め打ちの 1 ではなく、今の人数（1 回目のあとに、人が増えていたら増えた数）。
func TestS18ReplayMemberCount(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	other := e.addMember(t)
	key := tKey()
	first, err := e.svc.Create(ctx, e.owner, e.wid, "counted", "", true, key)
	if err != nil || first.MemberCount != 1 {
		t.Fatalf("1 回目 = %+v, %v（人数は 1 のはず）", first, err)
	}
	if _, err := e.svc.Invite(ctx, e.owner, e.wid, first.Channel.ID, other); err != nil {
		t.Fatal(err)
	}
	second, err := e.svc.Create(ctx, e.owner, e.wid, "counted", "", true, key)
	if err != nil || !second.Replayed {
		t.Fatalf("2 回目 = %+v, %v", second, err)
	}
	if second.MemberCount != 2 {
		t.Errorf("2 回目の人数 = %d、ほしいのは 2", second.MemberCount)
	}
}

// S18：前のものが、削除済み・自分が抜けた・別のワークスペース宛て → ErrClientKeyUsed（作らない）。
func TestS18ReplayUnavailable(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()

	// 削除済み。
	key := tKey()
	c, err := e.svc.Create(ctx, e.owner, e.wid, "gone", "", false, key)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Delete(ctx, e.owner, e.wid, c.Channel.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Create(ctx, e.owner, e.wid, "gone", "", false, key); !errors.Is(err, ErrClientKeyUsed) {
		t.Errorf("削除済みのとき: err = %v、ErrClientKeyUsed のはず", err)
	}

	// 自分が抜けた（パブリック・プライベートとも）。
	for _, private := range []bool{false, true} {
		key := tKey()
		name := "left" + strconv.FormatBool(private)
		c, err := e.svc.Create(ctx, e.owner, e.wid, name, "", private, key)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := e.svc.Leave(ctx, e.owner, e.wid, c.Channel.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := e.svc.Create(ctx, e.owner, e.wid, name, "", private, key); !errors.Is(err, ErrClientKeyUsed) {
			t.Errorf("抜けたあと（private=%v）: err = %v、ErrClientKeyUsed のはず", private, err)
		}
	}

	// 別のワークスペース宛て。
	wid2, _ := e.newWorkspaceOf(t)
	key = tKey()
	if _, err := e.svc.Create(ctx, e.owner, e.wid, "here", "", false, key); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Create(ctx, e.owner, wid2, "here", "", false, key); !errors.Is(err, ErrClientKeyUsed) {
		t.Errorf("別のワークスペース宛て: err = %v、ErrClientKeyUsed のはず", err)
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND NOT is_general`, wid2); n != 0 {
		t.Errorf("別のワークスペースに作られてしまった")
	}
}

// S19：参加・招待を 2 回 → already が true・行は 1 つ。
func TestS19JoinInviteTwice(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	a, b := e.addMember(t), e.addMember(t)

	for i, want := range []bool{false, true, true} {
		got, err := e.svc.Join(ctx, a, e.wid, pub)
		if err != nil || got != want {
			t.Errorf("Join %d 回目 = %v, %v、ほしいのは already=%v", i+1, got, err, want)
		}
		got, err = e.svc.Invite(ctx, e.owner, e.wid, priv, b)
		if err != nil || got != want {
			t.Errorf("Invite %d 回目 = %v, %v、ほしいのは already=%v", i+1, got, err, want)
		}
	}
	if e.rows(t, pub, a) != 1 || e.rows(t, priv, b) != 1 {
		t.Errorf("行 = %d・%d、どちらも 1 のはず", e.rows(t, pub, a), e.rows(t, priv, b))
	}
	// すでに入っている人を、別の入っている人が招待しても already。
	if got, err := e.svc.Invite(ctx, b, e.wid, priv, e.owner); err != nil || !got {
		t.Errorf("もう入っている人への Invite = %v, %v", got, err)
	}
}

// S20：抜ける・削除を 2 回 → エラーにならない。入っていないプライベート・ない番号への Leave も成功（left=false）。
func TestS20LeaveDeleteTwice(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	member := e.addMember(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	e.mustJoin(t, member, pub)

	for i, want := range []bool{true, false, false} {
		left, err := e.svc.Leave(ctx, member, e.wid, pub)
		if err != nil || left != want {
			t.Errorf("Leave %d 回目 = %v, %v、ほしいのは left=%v", i+1, left, err, want)
		}
	}
	// 入っていないプライベート（member は入っていない）・ない番号・別のワークスペースの会話。
	_, general2 := e.newWorkspaceOf(t)
	for name, conv := range map[string]int64{"入っていないプライベート": priv, "ない番号": 0, "別のワークスペースの会話": general2} {
		left, err := e.svc.Leave(ctx, member, e.wid, conv)
		if err != nil || left {
			t.Errorf("%s の Leave = %v, %v、成功（left=false）のはず", name, left, err)
		}
	}
	if e.rows(t, priv, e.owner) != 1 {
		t.Errorf("オーナーの行まで消えた")
	}
	// ワークスペースのメンバーでない人の Leave は、見つかりません。
	outsider := tNewUser(t, e.pool)
	if _, err := e.svc.Leave(ctx, outsider, e.wid, pub); !errors.Is(err, ErrNotFound) {
		t.Errorf("メンバーでない人の Leave の err = %v、ErrNotFound のはず", err)
	}

	for i, wantAlready := range []bool{false, true, true} {
		d, err := e.svc.Delete(ctx, e.owner, e.wid, pub)
		if err != nil || d.Already != wantAlready {
			t.Errorf("Delete %d 回目 = %+v, %v、ほしいのは Already=%v", i+1, d, err, wantAlready)
		}
	}
}

// S21：同じ名前で同時に作る（合言葉は別）→ 1 つだけ成功。ほかは name の ValidationError。
func TestS21ConcurrentSameName(t *testing.T) {
	e := tNewEnv(t)
	const n = 8
	errs := make([]error, n)
	// 名前の重なりは、大文字小文字を同じと見る。
	tStartTogether(n, func(i int) {
		name := "same"
		if i%2 == 1 {
			name = "SAME"
		}
		_, errs[i] = e.svc.Create(context.Background(), e.owner, e.wid, name, "", i%3 == 0, tKey())
	})
	ok := 0
	for i, err := range errs {
		if err == nil {
			ok++
			continue
		}
		var verr *ValidationError
		if !errors.As(err, &verr) || verr.Fields[FieldName] != wantNameDup {
			t.Errorf("%d 本目の err = %v、name の ValidationError のはず", i, err)
		}
	}
	if ok != 1 {
		t.Errorf("成功 = %d、ほしいのは 1", ok)
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND lower(name) = 'same'`, e.wid); n != 1 {
		t.Errorf("同じ名前の行 = %d", n)
	}
}

// S21：同じ合言葉で同時に作る → 1 つだけできて、全部が同じ ID。
func TestS21ConcurrentSameKey(t *testing.T) {
	e := tNewEnv(t)
	key := tKey()
	const n = 10
	results := make([]Created, n)
	errs := make([]error, n)
	tStartTogether(n, func(i int) {
		results[i], errs[i] = e.svc.Create(context.Background(), e.owner, e.wid, "dup-key", "", false, key)
	})
	fresh := 0
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Errorf("%d 本目の err = %v", i, errs[i])
			continue
		}
		if results[i].Channel.ID != results[0].Channel.ID {
			t.Errorf("%d 本目の ID = %d、0 本目は %d", i, results[i].Channel.ID, results[0].Channel.ID)
		}
		if !results[i].Replayed {
			fresh++
		}
	}
	if fresh != 1 {
		t.Errorf("新しく作った数 = %d、ほしいのは 1", fresh)
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND NOT is_general`, e.wid); n != 1 {
		t.Errorf("チャンネルの行 = %d", n)
	}
}

// S21：同じ人の同じ合言葉が、別々のワークスペース宛てに同時に届く → 1 つだけできる。もう片方は ErrClientKeyUsed。
func TestS21ConcurrentSameKeyOtherWorkspaces(t *testing.T) {
	e := tNewEnv(t)
	wid2, _ := e.newWorkspaceOf(t)
	for round := 0; round < 10; round++ {
		key := tKey()
		errs := make([]error, 2)
		tStartTogether(2, func(i int) {
			wid := e.wid
			if i == 1 {
				wid = wid2
			}
			_, errs[i] = e.svc.Create(context.Background(), e.owner, wid, "x"+strconv.Itoa(round), "", false, key)
		})
		okCount, used := 0, 0
		for _, err := range errs {
			switch {
			case err == nil:
				okCount++
			case errors.Is(err, ErrClientKeyUsed):
				used++
			default:
				t.Errorf("%d 回目：思いがけない err = %v", round, err)
			}
		}
		if okCount != 1 || used != 1 {
			t.Errorf("%d 回目：成功 %d・ErrClientKeyUsed %d（1 つずつのはず）", round, okCount, used)
		}
	}
}

// S21：99 個のとき、同時に 2 つ以上作る → 100 個をこえない。
func TestS21ConcurrentLimit(t *testing.T) {
	e := tNewEnv(t)
	fillChannels(t, e.pool, e.wid, MaxPerWorkspace-2) // 全員のチャンネルと合わせて 99
	const n = 6
	errs := make([]error, n)
	tStartTogether(n, func(i int) {
		_, errs[i] = e.svc.Create(context.Background(), e.owner, e.wid, "race"+strconv.Itoa(i), "", i%2 == 0, tKey())
	})
	ok, limited := 0, 0
	for i, err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, ErrLimit):
			limited++
		default:
			t.Errorf("%d 本目の err = %v", i, err)
		}
	}
	if ok != 1 || limited != n-1 {
		t.Errorf("成功 %d・ErrLimit %d、ほしいのは 1 と %d", ok, limited, n-1)
	}
	if got := e.liveChannels(t); got != MaxPerWorkspace {
		t.Errorf("チャンネルの数 = %d、ほしいのは %d", got, MaxPerWorkspace)
	}
}

// 参加を同時に何本も → 全部成功で、行は 1 つ。新しく入ったのは 1 本だけ。
func TestConcurrentJoinSameUser(t *testing.T) {
	e := tNewEnv(t)
	pub := e.mustCreate(t, "open", false)
	u := e.addMember(t)
	const n = 12
	already := make([]bool, n)
	errs := make([]error, n)
	tStartTogether(n, func(i int) {
		already[i], errs[i] = e.svc.Join(context.Background(), u, e.wid, pub)
	})
	fresh := 0
	for i := range errs {
		if errs[i] != nil {
			t.Errorf("%d 本目の err = %v", i, errs[i])
		} else if !already[i] {
			fresh++
		}
	}
	if fresh != 1 || e.rows(t, pub, u) != 1 {
		t.Errorf("新しく入った = %d 本、行 = %d（どちらも 1 のはず）", fresh, e.rows(t, pub, u))
	}
}

// S24：Join と Delete が同時。どちらの順でも、deleted_at のある会話に入っている行が残らない。
func TestS24JoinAndDeleteRace(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	deletedFirst, joinedFirst := 0, 0
	for round := 0; round < 40; round++ {
		conv := e.mustCreate(t, "race"+strconv.Itoa(round), false)
		u := e.addMember(t)
		var joinErr, delErr error
		tStartTogether(2, func(i int) {
			if i == 0 {
				_, joinErr = e.svc.Join(ctx, u, e.wid, conv)
			} else {
				_, delErr = e.svc.Delete(ctx, e.owner, e.wid, conv)
			}
		})
		if delErr != nil {
			t.Fatalf("%d 回目：Delete の err = %v", round, delErr)
		}
		if joinErr != nil && !errors.Is(joinErr, ErrDeleted) {
			t.Errorf("%d 回目：Join の err = %v、nil か ErrDeleted のはず", round, joinErr)
		}
		if joinErr != nil {
			deletedFirst++
		} else {
			joinedFirst++
		}
		if n := e.allRows(t, conv); n != 0 {
			t.Errorf("%d 回目：削除済みの会話に入っている行が %d 残った（Join の err = %v）", round, n, joinErr)
		}
	}
	t.Logf("削除が先 %d 回・参加が先 %d 回", deletedFirst, joinedFirst)
}

// S24：Invite と Delete が同時。
func TestS24InviteAndDeleteRace(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	for round := 0; round < 40; round++ {
		conv := e.mustCreate(t, "race"+strconv.Itoa(round), true)
		u := e.addMember(t)
		var invErr, delErr error
		tStartTogether(2, func(i int) {
			if i == 0 {
				_, invErr = e.svc.Invite(ctx, e.owner, e.wid, conv, u)
			} else {
				_, delErr = e.svc.Delete(ctx, e.owner, e.wid, conv)
			}
		})
		if delErr != nil {
			t.Fatalf("%d 回目：Delete の err = %v", round, delErr)
		}
		if invErr != nil && !errors.Is(invErr, ErrDeleted) {
			t.Errorf("%d 回目：Invite の err = %v、nil か ErrDeleted のはず", round, invErr)
		}
		if n := e.allRows(t, conv); n != 0 {
			t.Errorf("%d 回目：削除済みの会話に入っている行が %d 残った（Invite の err = %v）", round, n, invErr)
		}
	}
}

// S24：Leave と Delete が同時。エラーは出ても nil か ErrDeleted。行は残らない。
func TestS24LeaveAndDeleteRace(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	for round := 0; round < 30; round++ {
		conv := e.mustCreate(t, "race"+strconv.Itoa(round), round%2 == 0)
		u := e.addMember(t)
		if round%2 == 0 {
			e.mustInvite(t, e.owner, conv, u)
		} else {
			e.mustJoin(t, u, conv)
		}
		var leaveErr, delErr error
		tStartTogether(2, func(i int) {
			if i == 0 {
				_, leaveErr = e.svc.Leave(ctx, u, e.wid, conv)
			} else {
				_, delErr = e.svc.Delete(ctx, e.owner, e.wid, conv)
			}
		})
		if delErr != nil {
			t.Fatalf("%d 回目：Delete の err = %v", round, delErr)
		}
		if leaveErr != nil && !errors.Is(leaveErr, ErrDeleted) {
			t.Errorf("%d 回目：Leave の err = %v、nil か ErrDeleted のはず", round, leaveErr)
		}
		if n := e.allRows(t, conv); n != 0 {
			t.Errorf("%d 回目：入っている行が %d 残った", round, n)
		}
	}
}

// S25：Invite の最中に、相手がキックされる（status を kicked にして、チャンネルの行を全部消す処理を模す）。
// 終わったあと「kicked の人が conversation_members にいる」状態が残らない。
func TestS25InviteAndKickRace(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	invited, refused := 0, 0
	for round := 0; round < 60; round++ {
		conv := e.mustCreate(t, "kick"+strconv.Itoa(round), true)
		target := e.addMember(t)
		var invErr, kickErr error
		// キックの始めを、回ごとにずらして、招待が先になる回・キックが先になる回の両方を作る。
		delay := time.Duration(round%12) * 400 * time.Microsecond
		tStartTogether(2, func(i int) {
			if i == 0 {
				_, invErr = e.svc.Invite(ctx, e.owner, e.wid, conv, target)
			} else {
				time.Sleep(delay)
				kickErr = e.kick(target)
			}
		})
		if kickErr != nil {
			t.Fatalf("%d 回目：キックを模した処理の err = %v", round, kickErr)
		}
		switch {
		case invErr == nil:
			invited++
		case errors.Is(invErr, ErrTargetNotMember):
			refused++
		default:
			t.Errorf("%d 回目：Invite の err = %v、nil か ErrTargetNotMember のはず", round, invErr)
		}
		if n := tCount(t, e.pool, `SELECT count(*) FROM conversation_members cm
			JOIN workspace_members wm ON wm.user_id = cm.user_id AND wm.workspace_id = $2
			JOIN conversations c ON c.id = cm.conversation_id AND c.workspace_id = $2 AND c.kind = 'channel'
			WHERE cm.user_id = $1 AND wm.status <> 'active'`, target, e.wid); n != 0 {
			t.Errorf("%d 回目：キックされた人が %d 個のチャンネルに入ったまま（Invite の err = %v）", round, n, invErr)
		}
	}
	t.Logf("招待が先 %d 回・キックが先 %d 回", invited, refused)
}

// S25（順番を決めた版）：キックが status を kicked にして、まだ確定していない間に Invite が届く。
// Invite は、キックが終わるのを待ち、確定したあとで ErrTargetNotMember で断られる（入っている行ができない）。
func TestS25InviteWaitsForKick(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	conv := e.mustCreate(t, "kickwait", true)
	target := e.addMember(t)

	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE workspace_members SET status = 'kicked', kicked_at = now() WHERE workspace_id = $1 AND user_id = $2`, e.wid, target); err != nil {
		t.Fatal(err)
	}

	var kickPID int32
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&kickPID); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := e.svc.Invite(ctx, e.owner, e.wid, conv, target)
		done <- err
	}()
	// 時間で「待っている」を決めない（要件定義書の Q-275）。Invite のつなぎが、キックの tx に止められているのを
	// pg_blocking_pids で見てから確定する。確定前に答えが出るなら、確定前の「active」を見て入れたことになる
	// （DB 設計書 5：キックが終わるまで待つ）。
	tWaitBlockedBy(t, e.pool, kickPID, done)
	if err := lockChannels(ctx, tx, e.wid); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE user_id = $2 AND conversation_id IN
		(SELECT id FROM conversations WHERE workspace_id = $1 AND kind = 'channel')`, e.wid, target); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, ErrTargetNotMember) {
			t.Errorf("キックが確定したあとの Invite の err = %v、ErrTargetNotMember のはず", err)
		}
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("キックが確定しても Invite が終わらない")
	}
	if e.rows(t, conv, target) != 0 {
		t.Errorf("キックされた人が入っている")
	}
}

// tWaitBlockedBy は、つなぎ blocker に止められているつなぎが 1 つ以上見えるまで待つ（pg_blocking_pids。
// DB 全体の鍵待ちを数えないので、同時に動くほかのテストの鍵待ちを拾わない）。見切りは testwait（合否には使わない）。
// 待っているはずの処理が先に終わったら（done に届いたら）、すぐ落とす。
func tWaitBlockedBy(t *testing.T, pool *pgxpool.Pool, blocker int32, done <-chan error) {
	t.Helper()
	giveUp := testwait.After()
	// 問い合わせにも見切りを付ける（DB が返事をしないときも、テストが止まったままにならない）。
	ctx := testwait.Context(t)
	for {
		var n int
		if err := pool.QueryRow(ctx,
			`SELECT count(*) FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, blocker).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n > 0 {
			return
		}
		select {
		case err := <-done:
			t.Fatalf("鍵を待つはずの処理が、待たずに終わった: err = %v", err)
		case <-giveUp:
			t.Fatal("鍵を待っているつなぎが見えません")
		default:
		}
		time.Sleep(time.Millisecond) // 見直しの間（DB を休みなく読まない。合否には使わない）
	}
}

// kick は、キックの処理を模す（DB 設計書 5：メンバーの行を書き換えてから、会話の行に鍵をかけて、チャンネルの行を消す）。
func (e tEnv) kick(target int64) error {
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE workspace_members SET status = 'kicked', kicked_at = now() WHERE workspace_id = $1 AND user_id = $2`, e.wid, target); err != nil {
		return err
	}
	if err := lockChannels(ctx, tx, e.wid); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE user_id = $2 AND conversation_id IN
		(SELECT id FROM conversations WHERE workspace_id = $1 AND kind = 'channel')`, e.wid, target); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// lockChannels は、そのワークスペースのチャンネルの行に、決まりの鍵（FOR NO KEY UPDATE）をかける。
func lockChannels(ctx context.Context, tx pgx.Tx, wid int64) error {
	rows, err := tx.Query(ctx, `SELECT id FROM conversations WHERE workspace_id = $1 AND kind = 'channel' ORDER BY id FOR NO KEY UPDATE`, wid)
	if err != nil {
		return err
	}
	rows.Close()
	return rows.Err()
}

// S27：削除されたチャンネルへの、読む・参加・招待・人の一覧・抜ける → ErrDeleted（ワークスペースのメンバーに）。
// ワークスペースのメンバーでない人には ErrNotFound。
func TestS27Deleted(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	member := e.addMember(t)
	target := e.addMember(t)
	outsider := tNewUser(t, e.pool)
	left := e.addWithStatus(t, "left")

	for _, private := range []bool{false, true} {
		conv := e.mustCreate(t, "gone"+strconv.FormatBool(private), private)
		if _, err := e.svc.Delete(ctx, e.owner, e.wid, conv); err != nil {
			t.Fatal(err)
		}
		label := "パブリック"
		if private {
			label = "プライベート"
		}
		for name, u := range map[string]int64{"オーナー": e.owner, "メンバー": member} {
			e.wantAccess(t, label+"・"+name, u, conv, AccessDeleted)
			if _, err := e.svc.Join(ctx, u, e.wid, conv); !errors.Is(err, ErrDeleted) {
				t.Errorf("%s・%s の Join の err = %v、ErrDeleted のはず", label, name, err)
			}
			if _, err := e.svc.Invite(ctx, u, e.wid, conv, target); !errors.Is(err, ErrDeleted) {
				t.Errorf("%s・%s の Invite の err = %v、ErrDeleted のはず", label, name, err)
			}
			if _, err := e.svc.Members(ctx, u, e.wid, conv); !errors.Is(err, ErrDeleted) {
				t.Errorf("%s・%s の Members の err = %v、ErrDeleted のはず", label, name, err)
			}
			if _, err := e.svc.Leave(ctx, u, e.wid, conv); !errors.Is(err, ErrDeleted) {
				t.Errorf("%s・%s の Leave の err = %v、ErrDeleted のはず", label, name, err)
			}
		}
		for name, u := range map[string]int64{"メンバーでない人": outsider, "やめた人": left} {
			e.wantAccess(t, label+"・"+name, u, conv, AccessNone)
			if _, err := e.svc.Join(ctx, u, e.wid, conv); !errors.Is(err, ErrNotFound) {
				t.Errorf("%s・%s の Join の err = %v、ErrNotFound のはず", label, name, err)
			}
			if _, err := e.svc.Members(ctx, u, e.wid, conv); !errors.Is(err, ErrNotFound) {
				t.Errorf("%s・%s の Members の err = %v、ErrNotFound のはず", label, name, err)
			}
		}
		if e.allRows(t, conv) != 0 {
			t.Errorf("%s：削除済みの会話に行ができた", label)
		}
	}
}

// Members：入っている人と、まだ入っていないワークスペースのメンバー（候補）。やめた・キックされた人は候補に出ない。
func TestMembersAndCandidates(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	a, b := e.addMember(t), e.addMember(t)
	e.addWithStatus(t, "left")
	e.addWithStatus(t, "kicked")
	priv := e.mustCreate(t, "closed", true)
	e.mustInvite(t, e.owner, priv, a)

	ml, err := e.svc.Members(ctx, a, e.wid, priv)
	if err != nil {
		t.Fatal(err)
	}
	ids := func(ps []Person) []int64 {
		var out []int64
		for _, p := range ps {
			out = append(out, p.ID)
		}
		return out
	}
	wantIDs(t, "members", ids(ml.Members), e.owner, a)
	wantIDs(t, "candidates", ids(ml.Candidates), b)
	for _, p := range append(ml.Members, ml.Candidates...) {
		if p.LoginID == "" || p.DisplayName != "太郎" {
			t.Errorf("人の中身 = %+v", p)
		}
	}
	// 入っていない人には、一覧を見せない（あることを教えない）。
	if _, err := e.svc.Members(ctx, b, e.wid, priv); !errors.Is(err, ErrNotFound) {
		t.Errorf("入っていない人の Members の err = %v、ErrNotFound のはず", err)
	}
	// 招待すると、候補から members へ移る。
	e.mustInvite(t, a, priv, b)
	ml, _ = e.svc.Members(ctx, e.owner, e.wid, priv)
	wantIDs(t, "招待後の members", ids(ml.Members), e.owner, a, b)
	if len(ml.Candidates) != 0 {
		t.Errorf("招待後の candidates = %v", ml.Candidates)
	}
}

// Audience：パブリックはワークスペースのメンバー全員（やめた人・キックされた人は除く）。プライベートは入っている人とオーナー。
func TestAudience(t *testing.T) {
	e := tNewEnv(t)
	ctx := context.Background()
	a, b := e.addMember(t), e.addMember(t)
	e.addWithStatus(t, "left")
	e.addWithStatus(t, "kicked")
	outsider := tNewUser(t, e.pool)
	_ = outsider
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	e.mustInvite(t, e.owner, priv, a)

	got, err := e.svc.Audience(ctx, e.wid, pub)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs(t, "パブリック", got, e.owner, a, b)
	got, err = e.svc.Audience(ctx, e.wid, priv)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs(t, "プライベート", got, e.owner, a)

	// オーナーが抜けても、オーナーには知らせる（名前だけ見えているため）。
	if _, err := e.svc.Leave(ctx, e.owner, e.wid, priv); err != nil {
		t.Fatal(err)
	}
	got, _ = e.svc.Audience(ctx, e.wid, priv)
	wantIDs(t, "オーナーが抜けたプライベート", got, e.owner, a)
}

// AccessOf：4 つの値。
func TestAccessOf(t *testing.T) {
	e := tNewEnv(t)
	member := e.addMember(t)
	outsider := tNewUser(t, e.pool)
	left := e.addWithStatus(t, "left")
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	_, general2 := e.newWorkspaceOf(t)

	e.wantAccess(t, "全員のチャンネル・メンバー", member, e.general, AccessMember)
	e.wantAccess(t, "パブリック・入っていない", member, pub, AccessReader)
	e.wantAccess(t, "パブリック・入っている", e.owner, pub, AccessMember)
	e.wantAccess(t, "プライベート・入っていない", member, priv, AccessNone)
	e.wantAccess(t, "ワークスペースにいない人・パブリック", outsider, pub, AccessNone)
	e.wantAccess(t, "やめた人・パブリック", left, pub, AccessNone)
	e.wantAccess(t, "別のワークスペースの会話", e.owner, general2, AccessNone)
	e.wantAccess(t, "ない番号", e.owner, 0, AccessNone)
}

// 入っている人が、ワークスペースをやめて（status が left）も、その行が残っていても読ませない（DB 設計書：読めるのは active のメンバーだけ）。
func TestAccessOfLeftWorkspaceMemberWithRow(t *testing.T) {
	e := tNewEnv(t)
	priv := e.mustCreate(t, "closed", true)
	u := e.addMember(t)
	e.mustInvite(t, e.owner, priv, u)
	tExec(t, e.pool, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, e.wid, u)
	e.wantAccess(t, "やめたあと", u, priv, AccessNone)
}
