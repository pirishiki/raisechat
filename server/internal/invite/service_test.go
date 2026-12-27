package invite_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"math"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// テストの決まり（workspace のテストと同じ）：
//   - ほかのパッケージのテストと同じ DB を同時に使うので、表を空にしない（TRUNCATE・条件なしの DELETE をしない）。
//   - テストごとに、重ならないユーザー・ワークスペースを作り、数えるときは「そのワークスペース・その人の行」だけを数える。
//   - 見えない文字は、ソースに書かず、番号から作る。
//
// 場面の番号は、機能定義書 F-24・F-31 と DB 設計書 5 の決まりを 1 つずつテストにしたもの。

var tokenShape = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func newPool(t *testing.T) *pgxpool.Pool {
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
	return pool
}

// another は、「もう 1 つ作る」で渡す番号。今あるどの番号より大きいので、少し前に作ったものがあっても聞かれない（L-105）。
// 続けて 2 つ以上作る用意に使う。
const another = math.MaxInt64

func randHex(t *testing.T, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

// newKey は、テストごとに別の合言葉を作る（16〜64 文字の決まりに合う）。
func newKey(t *testing.T) string { return "k" + randHex(t, 16) }

func newUser(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	var id int64
	err := pool.QueryRow(context.Background(),
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'dummy-hash', '太郎') RETURNING id`,
		"t"+randHex(t, 6)).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func count(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func exec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

// env は、オーナー 1 人と、そのワークスペース（全員のチャンネルつき）。
type env struct {
	pool    *pgxpool.Pool
	svc     *invite.Service
	owner   int64
	wid     int64
	general int64
	name    string
}

func newEnv(t *testing.T) env {
	t.Helper()
	pool := newPool(t)
	owner := newUser(t, pool)
	name := "招待のテスト"
	c, err := workspace.NewService(pool).Create(context.Background(), owner, name, newKey(t))
	if err != nil {
		t.Fatal(err)
	}
	return env{pool: pool, svc: invite.NewService(pool), owner: owner, wid: c.Workspace.ID, general: c.GeneralConversationID, name: name}
}

// newWorkspaceOf は、同じオーナーの 2 つ目のワークスペースを作って、その番号を返す。
func (e env) newWorkspaceOf(t *testing.T, owner int64) int64 {
	t.Helper()
	c, err := workspace.NewService(e.pool).Create(context.Background(), owner, "別のワークスペース", newKey(t))
	if err != nil {
		t.Fatal(err)
	}
	return c.Workspace.ID
}

func (e env) mustCreate(t *testing.T) invite.Invite {
	t.Helper()
	c, err := e.svc.CreateAfter(context.Background(), e.owner, e.wid, newKey(t), another)
	if err != nil {
		t.Fatalf("リンクを作れません: %v", err)
	}
	return c.Invite
}

func (e env) mustJoin(t *testing.T, userID int64, token string) invite.Joined {
	t.Helper()
	j, err := e.svc.Join(context.Background(), userID, token)
	if err != nil {
		t.Fatalf("参加できません: %v", err)
	}
	return j
}

func (e env) expire(t *testing.T, id int64) {
	t.Helper()
	exec(t, e.pool, `UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1`, id)
}

func (e env) revokeInDB(t *testing.T, id int64) {
	t.Helper()
	exec(t, e.pool, `UPDATE invites SET revoked_at = now() WHERE id = $1`, id)
}

// memberRows は、そのワークスペースにいるその人の workspace_members の行の数。
func (e env) memberRows(t *testing.T, userID int64) int {
	t.Helper()
	return count(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, userID)
}

func (e env) generalRows(t *testing.T, userID int64) int {
	t.Helper()
	return count(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, userID)
}

func (e env) status(t *testing.T, userID int64) string {
	t.Helper()
	var s string
	if err := e.pool.QueryRow(context.Background(),
		`SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, userID).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

func (e env) activeInvites(t *testing.T) int {
	t.Helper()
	return count(t, e.pool,
		`SELECT count(*) FROM invites WHERE workspace_id = $1 AND revoked_at IS NULL AND expires_at > now()`, e.wid)
}

// startTogether は、n 本の処理を同じ合図で一斉に始めて、全部の終わりを待つ（同時に届いた場面を作る）。
func startTogether(n int, f func(i int)) {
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

// 場面 1：作ると一覧に出る。期限は約 7 日、token は 43 文字、リンクごとに違う。新しい順に並ぶ。
func TestScene1CreateAndList(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	empty, err := e.svc.List(ctx, e.owner, e.wid)
	if err != nil || len(empty) != 0 {
		t.Fatalf("作る前の一覧 = %v, %v、ほしいのは 0 個", empty, err)
	}

	before := time.Now()
	c1, err := e.svc.Create(ctx, e.owner, e.wid, newKey(t))
	if err != nil {
		t.Fatal(err)
	}
	c2, err := e.svc.CreateAfter(ctx, e.owner, e.wid, newKey(t), another)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []invite.Created{c1, c2} {
		if c.Replayed {
			t.Errorf("新しく作ったのに Replayed になっている")
		}
		if c.Invite.WorkspaceID != e.wid || c.Invite.ID == 0 {
			t.Errorf("作った中身 = %+v", c.Invite)
		}
		if !tokenShape.MatchString(c.Invite.Token) {
			t.Errorf("token = %q、43 文字の URL に使える文字のはず", c.Invite.Token)
		}
		// 期限は作ってから 7 日。DB の時計と手元の時計のずれを見て、前後 2 分まで許す。
		want := before.Add(invite.TTL)
		if d := c.Invite.ExpiresAt.Sub(want); d < -2*time.Minute || d > 2*time.Minute {
			t.Errorf("ExpiresAt = %v、約 7 日後（%v）のはず", c.Invite.ExpiresAt, want)
		}
		wantSec := int64(invite.TTL / time.Second)
		if c.Invite.RemainingSeconds > wantSec || c.Invite.RemainingSeconds < wantSec-120 {
			t.Errorf("RemainingSeconds = %d、%d に近いはず", c.Invite.RemainingSeconds, wantSec)
		}
	}
	if c1.Invite.Token == c2.Invite.Token || c1.Invite.ID == c2.Invite.ID {
		t.Errorf("2 つのリンクが同じ: %+v %+v", c1.Invite, c2.Invite)
	}

	list, err := e.svc.List(ctx, e.owner, e.wid)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 {
		t.Fatalf("一覧 = %d 個、ほしいのは 2 個", len(list))
	}
	// 新しい順：あとに作った c2 が先頭。
	if list[0].ID != c2.Invite.ID || list[1].ID != c1.Invite.ID {
		t.Errorf("一覧の順 = %d, %d、新しい順（%d, %d）のはず", list[0].ID, list[1].ID, c2.Invite.ID, c1.Invite.ID)
	}
	if list[0].Token != c2.Invite.Token || list[1].Token != c1.Invite.Token {
		t.Errorf("一覧の token が、作ったときと違う")
	}
	if c := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1 AND created_by = $2`, e.wid, e.owner); c != 2 {
		t.Errorf("DB の行 = %d、ほしいのは 2", c)
	}
}

// 今使えるものだけが一覧に出る（期限切れ・無効は出ない）。
func TestListShowsOnlyUsable(t *testing.T) {
	e := newEnv(t)
	live := e.mustCreate(t)
	expired := e.mustCreate(t)
	revoked := e.mustCreate(t)
	e.expire(t, expired.ID)
	e.revokeInDB(t, revoked.ID)

	list, err := e.svc.List(context.Background(), e.owner, e.wid)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].ID != live.ID {
		t.Errorf("一覧 = %+v、使えるもの 1 つだけのはず", list)
	}
}

// 場面 7：もうメンバー（オーナーも）は二重に入らない。
func TestScene7MemberDoesNotJoinTwice(t *testing.T) {
	e := newEnv(t)
	inv := e.mustCreate(t)

	// オーナー自身が自分のリンクを開いた。
	p, err := e.svc.Preview(context.Background(), e.owner, inv.Token)
	if err != nil {
		t.Fatal(err)
	}
	if p.Status != invite.StatusMember || p.WorkspaceID != e.wid || p.WorkspaceName != e.name {
		t.Errorf("オーナーの Preview = %+v", p)
	}
	j := e.mustJoin(t, e.owner, inv.Token)
	if !j.AlreadyMember || j.WorkspaceID != e.wid || j.GeneralConversationID != e.general {
		t.Errorf("オーナーの Join = %+v", j)
	}
	if n := e.memberRows(t, e.owner); n != 1 {
		t.Errorf("オーナーの workspace_members の行 = %d、ほしいのは 1", n)
	}
	if n := e.generalRows(t, e.owner); n != 1 {
		t.Errorf("オーナーの全員のチャンネルの行 = %d、ほしいのは 1", n)
	}
}

// 場面 8・9：1 つのリンクで何人も入れる。入った人は全員のチャンネルに入る。
func TestScene8And9ManyPeopleJoinOneInvite(t *testing.T) {
	e := newEnv(t)
	inv := e.mustCreate(t)

	for i := 0; i < 3; i++ {
		u := newUser(t, e.pool)
		p, err := e.svc.Preview(context.Background(), u, inv.Token)
		if err != nil {
			t.Fatal(err)
		}
		if p.Status != invite.StatusJoinable || p.WorkspaceName != e.name || p.WorkspaceID != e.wid {
			t.Errorf("入る前の Preview = %+v", p)
		}
		j := e.mustJoin(t, u, inv.Token)
		if j.AlreadyMember || j.WorkspaceID != e.wid || j.WorkspaceName != e.name || j.GeneralConversationID != e.general {
			t.Errorf("Join = %+v", j)
		}
		if s := e.status(t, u); s != "active" {
			t.Errorf("status = %q、ほしいのは active", s)
		}
		if n := e.generalRows(t, u); n != 1 {
			t.Errorf("全員のチャンネルの行 = %d、ほしいのは 1", n)
		}
		// 入ったあとの Preview は member。
		p, err = e.svc.Preview(context.Background(), u, inv.Token)
		if err != nil || p.Status != invite.StatusMember {
			t.Errorf("入ったあとの Preview = %+v, %v", p, err)
		}
	}
	// 何人入っても、リンクは今使えるまま（使い切りではない）。
	if n := e.activeInvites(t); n != 1 {
		t.Errorf("使えるリンク = %d、ほしいのは 1", n)
	}
}

// 場面 10・11：オーナーでない人（メンバーも、ただの他人も）は、一覧・作る・無効にするが全部 ErrNotFound。
func TestScene10And11NonOwnerIsRejected(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inv := e.mustCreate(t)

	member := newUser(t, e.pool)
	e.mustJoin(t, member, inv.Token)
	outsider := newUser(t, e.pool)

	before := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid)
	for name, u := range map[string]int64{"メンバー": member, "メンバーでない人": outsider} {
		list, err := e.svc.List(ctx, u, e.wid)
		if !errors.Is(err, invite.ErrNotFound) {
			t.Errorf("%s の List の err = %v、ErrNotFound のはず", name, err)
		}
		if len(list) != 0 {
			t.Errorf("%s の List が中身を返している: %+v", name, list)
		}
		c, err := e.svc.Create(ctx, u, e.wid, newKey(t))
		if !errors.Is(err, invite.ErrNotFound) {
			t.Errorf("%s の Create の err = %v、ErrNotFound のはず", name, err)
		}
		if c.Invite.Token != "" {
			t.Errorf("%s の Create が token を返している", name)
		}
		if err := e.svc.Revoke(ctx, u, e.wid, inv.ID); !errors.Is(err, invite.ErrNotFound) {
			t.Errorf("%s の Revoke の err = %v、ErrNotFound のはず", name, err)
		}
	}
	// 断ったので、リンクは増えず、無効にもなっていない。
	if after := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); after != before {
		t.Errorf("リンクの行 = %d、ほしいのは %d のまま", after, before)
	}
	if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NULL`, inv.ID); n != 1 {
		t.Errorf("オーナーでない人の Revoke でリンクが無効になっている")
	}
	// ないワークスペースも、同じ ErrNotFound（あることを教えない・C-02）。
	if _, err := e.svc.List(ctx, e.owner, 0x7fffffffffff); !errors.Is(err, invite.ErrNotFound) {
		t.Errorf("ないワークスペースの List の err = %v、ErrNotFound のはず", err)
	}
	if _, err := e.svc.Create(ctx, e.owner, 0x7fffffffffff, newKey(t)); !errors.Is(err, invite.ErrNotFound) {
		t.Errorf("ないワークスペースの Create の err = %v、ErrNotFound のはず", err)
	}
}

// 場面 12：期限切れ・無効・でたらめ・形の違う token は使えない。ログインなし（userID 0）の Preview でも同じ。
func TestScene12UnusableTokens(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	expired := e.mustCreate(t)
	e.expire(t, expired.ID)
	revoked := e.mustCreate(t)
	e.revokeInDB(t, revoked.ID)
	good := e.mustCreate(t)

	tokens := map[string]string{
		"期限切れ":        expired.Token,
		"無効":          revoked.Token,
		"でたらめ（形は正しい）": strings.Repeat("A", 43),
		"空":           "",
		"短い":          good.Token[:42],
		"長い":          good.Token + "A",
		"使えない文字":      good.Token[:42] + "/",
		"空白をふくむ":      good.Token[:42] + " ",
		"前後に空白":       " " + good.Token,
		"SQL のような文字":  "' OR '1'='1",
		"全角":          strings.Repeat("あ", 43),
	}
	joiner := newUser(t, e.pool)
	for name, tok := range tokens {
		for who, u := range map[string]int64{"ログインなし": 0, "ログイン済み": joiner} {
			if _, err := e.svc.Preview(ctx, u, tok); !errors.Is(err, invite.ErrUnusable) {
				t.Errorf("%s（%s）の Preview の err = %v、ErrUnusable のはず", name, who, err)
			}
		}
		if _, err := e.svc.Join(ctx, joiner, tok); !errors.Is(err, invite.ErrUnusable) {
			t.Errorf("%s の Join の err = %v、ErrUnusable のはず", name, err)
		}
	}
	if n := e.memberRows(t, joiner); n != 0 {
		t.Errorf("使えないリンクで行ができている: %d", n)
	}
	// 使えるリンクは、ログインなしでも Preview できる（参加はさせない）。
	p, err := e.svc.Preview(ctx, 0, good.Token)
	if err != nil || p.Status != invite.StatusJoinable || p.WorkspaceName != e.name {
		t.Errorf("ログインなしの Preview = %+v, %v", p, err)
	}
}

// メンバーなら、無効・期限切れのリンクでも Preview は member、Join は AlreadyMember（入っている人に「使えません」と出さない）。
func TestMemberWithDeadInvite(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)
	e.mustJoin(t, u, inv.Token)

	for name, kill := range map[string]func(int64){"期限切れ": func(id int64) { e.expire(t, id) }, "無効": func(id int64) { e.revokeInDB(t, id) }} {
		dead := e.mustCreate(t)
		kill(dead.ID)
		for who, member := range map[string]int64{"ふつうのメンバー": u, "オーナー": e.owner} {
			p, err := e.svc.Preview(ctx, member, dead.Token)
			if err != nil || p.Status != invite.StatusMember || p.WorkspaceID != e.wid {
				t.Errorf("%s・%s の Preview = %+v, %v、member のはず", name, who, p, err)
			}
			j, err := e.svc.Join(ctx, member, dead.Token)
			if err != nil || !j.AlreadyMember || j.WorkspaceID != e.wid {
				t.Errorf("%s・%s の Join = %+v, %v、AlreadyMember のはず", name, who, j, err)
			}
		}
	}
	// メンバーでない人には、同じリンクが使えない。
	other := newUser(t, e.pool)
	dead := e.mustCreate(t)
	e.revokeInDB(t, dead.ID)
	if _, err := e.svc.Join(ctx, other, dead.Token); !errors.Is(err, invite.ErrUnusable) {
		t.Errorf("メンバーでない人の Join の err = %v、ErrUnusable のはず", err)
	}
}

// 場面 13：キックより前に作られたリンクは使えず、あとに作られたリンクは入れる。同じ時刻は「前」に含む。
func TestScene13KickedUserAndOldInvites(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	old := e.mustCreate(t)
	same := e.mustCreate(t)
	u := newUser(t, e.pool)
	e.mustJoin(t, u, old.Token)

	// キックの日時を、リンクの作成時刻から決める（今の時計に頼らず、前・同じ・あとを確実に作る）。
	var kickedAt time.Time
	if err := e.pool.QueryRow(ctx, `SELECT created_at + interval '1 hour' FROM invites WHERE id = $1`, old.ID).Scan(&kickedAt); err != nil {
		t.Fatal(err)
	}
	exec(t, e.pool, `UPDATE invites SET created_at = $2::timestamptz - interval '1 hour' WHERE id = $1`, old.ID, kickedAt)
	exec(t, e.pool, `UPDATE invites SET created_at = $2 WHERE id = $1`, same.ID, kickedAt)
	exec(t, e.pool, `UPDATE workspace_members SET status = 'kicked', kicked_at = $3 WHERE workspace_id = $1 AND user_id = $2`, e.wid, u, kickedAt)
	exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)

	for name, inv := range map[string]invite.Invite{"キックより前": old, "キックと同じ時刻": same} {
		if _, err := e.svc.Join(ctx, u, inv.Token); !errors.Is(err, invite.ErrUnusable) {
			t.Errorf("%s のリンクの Join の err = %v、ErrUnusable のはず", name, err)
		}
		if _, err := e.svc.Preview(ctx, u, inv.Token); !errors.Is(err, invite.ErrUnusable) {
			t.Errorf("%s のリンクの Preview の err = %v、ErrUnusable のはず", name, err)
		}
	}
	if s := e.status(t, u); s != "kicked" {
		t.Errorf("断ったあとの status = %q、kicked のまま", s)
	}
	if n := e.generalRows(t, u); n != 0 {
		t.Errorf("断ったのに全員のチャンネルに入っている")
	}

	// キックのあとに作ったリンクは使える。
	fresh := e.mustCreate(t)
	exec(t, e.pool, `UPDATE invites SET created_at = $2::timestamptz + interval '1 second' WHERE id = $1`, fresh.ID, kickedAt)
	p, err := e.svc.Preview(ctx, u, fresh.Token)
	if err != nil || p.Status != invite.StatusJoinable {
		t.Fatalf("あとのリンクの Preview = %+v, %v、joinable のはず", p, err)
	}
	j := e.mustJoin(t, u, fresh.Token)
	if j.AlreadyMember {
		t.Errorf("入り直しが AlreadyMember になっている")
	}
	if s := e.status(t, u); s != "active" {
		t.Errorf("入り直したあとの status = %q、active のはず", s)
	}
	if n := e.memberRows(t, u); n != 1 {
		t.Errorf("workspace_members の行 = %d、ほしいのは 1", n)
	}
	if n := e.generalRows(t, u); n != 1 {
		t.Errorf("入り直したあとの全員のチャンネルの行 = %d、ほしいのは 1", n)
	}
}

// 場面 14：やめた人は前からあるリンクで入れる。入り直すと active・joined_at は新しくなり、全員のチャンネルに入る。
func TestScene14LeftUserRejoins(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)
	e.mustJoin(t, u, inv.Token)

	// やめた状態を作る（キックと違い kicked_at は空。チャンネルの行は消える）。
	exec(t, e.pool, `UPDATE workspace_members SET status = 'left', joined_at = now() - interval '30 days' WHERE workspace_id = $1 AND user_id = $2`, e.wid, u)
	exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)
	var oldJoined time.Time
	if err := e.pool.QueryRow(ctx, `SELECT joined_at FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, u).Scan(&oldJoined); err != nil {
		t.Fatal(err)
	}

	p, err := e.svc.Preview(ctx, u, inv.Token)
	if err != nil || p.Status != invite.StatusJoinable {
		t.Fatalf("やめた人の Preview = %+v, %v、joinable のはず", p, err)
	}
	j := e.mustJoin(t, u, inv.Token)
	if j.AlreadyMember || j.GeneralConversationID != e.general {
		t.Errorf("Join = %+v", j)
	}
	if s := e.status(t, u); s != "active" {
		t.Errorf("status = %q、active のはず", s)
	}
	var newJoined time.Time
	if err := e.pool.QueryRow(ctx, `SELECT joined_at FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, u).Scan(&newJoined); err != nil {
		t.Fatal(err)
	}
	if !newJoined.After(oldJoined.Add(24 * time.Hour)) {
		t.Errorf("joined_at = %v、入り直した時（古い値 %v より新しい）のはず", newJoined, oldJoined)
	}
	if n := e.memberRows(t, u); n != 1 {
		t.Errorf("workspace_members の行 = %d、ほしいのは 1", n)
	}
	if n := e.generalRows(t, u); n != 1 {
		t.Errorf("全員のチャンネルの行 = %d、ほしいのは 1", n)
	}
}

// 場面 15：同じ合言葉で 2 回作っても 1 つ（Replayed）。
func TestScene15CreateReplay(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	key := newKey(t)

	first, err := e.svc.Create(ctx, e.owner, e.wid, key)
	if err != nil || first.Replayed {
		t.Fatalf("1 回目 = %+v, %v", first, err)
	}
	second, err := e.svc.Create(ctx, e.owner, e.wid, key)
	if err != nil {
		t.Fatal(err)
	}
	if !second.Replayed || second.Invite.ID != first.Invite.ID || second.Invite.Token != first.Invite.Token {
		t.Errorf("2 回目 = %+v、1 回目 %+v と同じリンクで Replayed のはず", second, first)
	}
	if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1 AND created_by = $2 AND client_key = $3`, e.wid, e.owner, key); n != 1 {
		t.Errorf("DB の行 = %d、ほしいのは 1", n)
	}
}

// 場面 15：前のリンクがもう使えない（無効・期限切れ）ときの同じ合言葉は ErrClientKeyUsed。新しいリンクは作らない。
func TestScene15ReplayAfterDead(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	for name, kill := range map[string]func(inv invite.Invite){
		"Revoke で無効": func(inv invite.Invite) {
			if err := e.svc.Revoke(ctx, e.owner, e.wid, inv.ID); err != nil {
				t.Fatal(err)
			}
		},
		"期限切れ": func(inv invite.Invite) { e.expire(t, inv.ID) },
	} {
		key := newKey(t)
		first, err := e.svc.Create(ctx, e.owner, e.wid, key)
		if err != nil {
			t.Fatal(err)
		}
		kill(first.Invite)
		before := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid)
		if _, err := e.svc.Create(ctx, e.owner, e.wid, key); !errors.Is(err, invite.ErrClientKeyUsed) {
			t.Errorf("%s のあとの同じ合言葉の err = %v、ErrClientKeyUsed のはず", name, err)
		}
		if after := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); after != before {
			t.Errorf("%s：断ったのにリンクが増えた（%d → %d）", name, before, after)
		}
	}
}

// 場面 15：別のワークスペースで同じ合言葉を使うと ErrClientKeyUsed（同じオーナーでも）。
func TestScene15ReplayInOtherWorkspace(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	other := e.newWorkspaceOf(t, e.owner)
	key := newKey(t)

	first, err := e.svc.Create(ctx, e.owner, e.wid, key)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Create(ctx, e.owner, other, key); !errors.Is(err, invite.ErrClientKeyUsed) {
		t.Errorf("別のワークスペースの同じ合言葉の err = %v、ErrClientKeyUsed のはず", err)
	}
	if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, other); n != 0 {
		t.Errorf("別のワークスペースにリンクができている: %d", n)
	}
	// 元のワークスペースでの 2 回目は、今までどおり同じリンクを返す。
	again, err := e.svc.Create(ctx, e.owner, e.wid, key)
	if err != nil || !again.Replayed || again.Invite.ID != first.Invite.ID {
		t.Errorf("元のワークスペースの 2 回目 = %+v, %v", again, err)
	}
}

// 合言葉の形（^[A-Za-z0-9_-]{16,64}$）が違うときは ErrBadClientKey で、何も作らない。
func TestClientKeyShape(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	bad := []string{
		"",
		strings.Repeat("a", 15),
		strings.Repeat("a", 65),
		strings.Repeat("a", 15) + " ",
		strings.Repeat("a", 15) + "/",
		strings.Repeat("あ", 16),
		strings.Repeat("a", 15) + string(rune(0x200B)),
		strings.Repeat("a", 15) + "\n",
	}
	for _, k := range bad {
		if _, err := e.svc.Create(ctx, e.owner, e.wid, k); !errors.Is(err, invite.ErrBadClientKey) {
			t.Errorf("合言葉 %q の err = %v、ErrBadClientKey のはず", k, err)
		}
	}
	if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); n != 0 {
		t.Errorf("形の違う合言葉でリンクができている: %d", n)
	}
	// 境目の 16 文字・64 文字・使える記号は作れる。
	for _, k := range []string{strings.Repeat("a", 16), strings.Repeat("b", 64), "ab-cd_EF-gh_IJ-12"} {
		if _, err := e.svc.CreateAfter(ctx, e.owner, e.wid, k, another); err != nil && !errors.Is(err, invite.ErrClientKeyUsed) {
			t.Errorf("合言葉 %q の err = %v、作れるはず", k, err)
		}
	}
}

// 場面 16：参加を 2 回しても行は 1 つ。2 回目は AlreadyMember。
func TestScene16JoinTwice(t *testing.T) {
	e := newEnv(t)
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)

	first := e.mustJoin(t, u, inv.Token)
	second := e.mustJoin(t, u, inv.Token)
	if first.AlreadyMember || !second.AlreadyMember {
		t.Errorf("AlreadyMember = %v, %v、false, true のはず", first.AlreadyMember, second.AlreadyMember)
	}
	if first.WorkspaceID != second.WorkspaceID || first.GeneralConversationID != second.GeneralConversationID {
		t.Errorf("2 回の返事が違う: %+v %+v", first, second)
	}
	if n := e.memberRows(t, u); n != 1 {
		t.Errorf("workspace_members の行 = %d、ほしいのは 1", n)
	}
	if n := e.generalRows(t, u); n != 1 {
		t.Errorf("全員のチャンネルの行 = %d、ほしいのは 1", n)
	}
}

// 場面 17：無効にするのを 2 回してもエラーにならない。期限切れでもエラーにならない。無効にしたリンクは使えなくなる。
func TestScene17RevokeTwice(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inv := e.mustCreate(t)

	if err := e.svc.Revoke(ctx, e.owner, e.wid, inv.ID); err != nil {
		t.Fatalf("1 回目の Revoke: %v", err)
	}
	if err := e.svc.Revoke(ctx, e.owner, e.wid, inv.ID); err != nil {
		t.Errorf("2 回目の Revoke の err = %v、nil のはず", err)
	}
	expired := e.mustCreate(t)
	e.expire(t, expired.ID)
	if err := e.svc.Revoke(ctx, e.owner, e.wid, expired.ID); err != nil {
		t.Errorf("期限切れの Revoke の err = %v、nil のはず", err)
	}

	list, err := e.svc.List(ctx, e.owner, e.wid)
	if err != nil || len(list) != 0 {
		t.Errorf("無効にしたあとの一覧 = %+v, %v、空のはず", list, err)
	}
	u := newUser(t, e.pool)
	if _, err := e.svc.Join(ctx, u, inv.Token); !errors.Is(err, invite.ErrUnusable) {
		t.Errorf("無効にしたリンクの Join の err = %v、ErrUnusable のはず", err)
	}
	if n := e.memberRows(t, u); n != 0 {
		t.Errorf("断ったのに行ができている")
	}
}

// 別のワークスペースのリンクの番号・ない番号で Revoke → ErrNotFound。そのリンクは無効にならない。
func TestRevokeOtherWorkspacesInvite(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	other := e.newWorkspaceOf(t, e.owner)
	inv := e.mustCreate(t)

	// 同じオーナーでも、リンクのあるワークスペースと違う番号では断る。
	if err := e.svc.Revoke(ctx, e.owner, other, inv.ID); !errors.Is(err, invite.ErrNotFound) {
		t.Errorf("別のワークスペースの番号での Revoke の err = %v、ErrNotFound のはず", err)
	}
	if err := e.svc.Revoke(ctx, e.owner, e.wid, inv.ID+1_000_000_000); !errors.Is(err, invite.ErrNotFound) {
		t.Errorf("ない番号の Revoke の err = %v、ErrNotFound のはず", err)
	}
	if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NULL`, inv.ID); n != 1 {
		t.Errorf("断ったのにリンクが無効になっている")
	}
}

// 場面 18：同じ人が同時に 20 本の Join → 全部成功。workspace_members と conversation_members の行は 1 つずつ。
func TestScene18ConcurrentJoinSameUser(t *testing.T) {
	e := newEnv(t)
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)

	const n = 20
	results := make([]invite.Joined, n)
	errs := make([]error, n)
	startTogether(n, func(i int) {
		results[i], errs[i] = e.svc.Join(context.Background(), u, inv.Token)
	})

	fresh := 0
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Errorf("%d 本目の Join の err = %v、成功のはず", i, errs[i])
			continue
		}
		if !results[i].AlreadyMember {
			fresh++
		}
		if results[i].WorkspaceID != e.wid || results[i].GeneralConversationID != e.general {
			t.Errorf("%d 本目の返事 = %+v", i, results[i])
		}
	}
	// 先に入ったのは 1 本だけ。あとの 19 本は「もう入っている」として扱う。
	if fresh != 1 {
		t.Errorf("新しく入った Join = %d 本、ほしいのは 1 本", fresh)
	}
	if c := e.memberRows(t, u); c != 1 {
		t.Errorf("workspace_members の行 = %d、ほしいのは 1", c)
	}
	if c := e.generalRows(t, u); c != 1 {
		t.Errorf("conversation_members の行 = %d、ほしいのは 1", c)
	}
}

// 場面 19：無効にするのと参加するのが同時。Join が成功したなら必ず行があり、ErrUnusable なら行がない（半分の状態がない）。
func TestScene19RevokeAndJoinRace(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()

	joined, refused := 0, 0
	for round := 0; round < 40; round++ {
		inv := e.mustCreate(t)
		u := newUser(t, e.pool)

		var joinErr, revokeErr error
		startTogether(2, func(i int) {
			if i == 0 {
				_, joinErr = e.svc.Join(ctx, u, inv.Token)
			} else {
				revokeErr = e.svc.Revoke(ctx, e.owner, e.wid, inv.ID)
			}
		})
		if revokeErr != nil {
			t.Fatalf("%d 回目：Revoke の err = %v", round, revokeErr)
		}
		members, convs := e.memberRows(t, u), e.generalRows(t, u)
		switch {
		case joinErr == nil:
			joined++
			if members != 1 || convs != 1 {
				t.Errorf("%d 回目：Join が成功したのに、行が workspace_members = %d・conversation_members = %d", round, members, convs)
			}
		case errors.Is(joinErr, invite.ErrUnusable):
			refused++
			if members != 0 || convs != 0 {
				t.Errorf("%d 回目：Join が断られたのに、行が workspace_members = %d・conversation_members = %d", round, members, convs)
			}
		default:
			t.Errorf("%d 回目：Join の err = %v、成功か ErrUnusable のはず", round, joinErr)
		}
		// 競争のあとは、このリンクは無効になっている。
		if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NOT NULL`, inv.ID); n != 1 {
			t.Errorf("%d 回目：Revoke のあとリンクが無効になっていない", round)
		}
	}
	t.Logf("40 回のうち、参加できた %d 回・断られた %d 回", joined, refused)
}

// 場面 イ（Q-43）：10 個までは作れ、11 個目は ErrLimit。無効にするか期限が切れると、また作れる。
func TestLimitTenActive(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	if invite.MaxActive != 10 {
		t.Fatalf("MaxActive = %d、ほしいのは 10", invite.MaxActive)
	}

	var made []invite.Invite
	for i := 0; i < invite.MaxActive; i++ {
		made = append(made, e.mustCreate(t))
	}
	if _, err := e.svc.Create(ctx, e.owner, e.wid, newKey(t)); !errors.Is(err, invite.ErrLimit) {
		t.Fatalf("11 個目の err = %v、ErrLimit のはず", err)
	}
	if n := e.activeInvites(t); n != 10 {
		t.Errorf("使えるリンク = %d、ほしいのは 10", n)
	}

	// 1 つ無効にすると、1 つ作れる。
	if err := e.svc.Revoke(ctx, e.owner, e.wid, made[0].ID); err != nil {
		t.Fatal(err)
	}
	e.mustCreate(t)
	if _, err := e.svc.Create(ctx, e.owner, e.wid, newKey(t)); !errors.Is(err, invite.ErrLimit) {
		t.Errorf("また 11 個目の err = %v、ErrLimit のはず", err)
	}
	// 1 つ期限が切れても、1 つ作れる。
	e.expire(t, made[1].ID)
	e.mustCreate(t)
	if n := e.activeInvites(t); n != 10 {
		t.Errorf("使えるリンク = %d、ほしいのは 10", n)
	}
	// 数えるのはワークスペースごと。別のワークスペースは影響を受けない。
	other := e.newWorkspaceOf(t, e.owner)
	if _, err := e.svc.Create(ctx, e.owner, other, newKey(t)); err != nil {
		t.Errorf("別のワークスペースの 1 個目の err = %v、作れるはず", err)
	}
}

// 場面 イ：同時に 20 本の Create（別々の合言葉）でも、使えるリンクは 10 個をこえない。
func TestLimitConcurrentCreate(t *testing.T) {
	e := newEnv(t)

	const n = 20
	errs := make([]error, n)
	startTogether(n, func(i int) {
		_, errs[i] = e.svc.CreateAfter(context.Background(), e.owner, e.wid, newKey(t), another)
	})

	ok, limited := 0, 0
	for i, err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, invite.ErrLimit):
			limited++
		default:
			t.Errorf("%d 本目の err = %v、成功か ErrLimit のはず", i, err)
		}
	}
	if ok != 10 || limited != 10 {
		t.Errorf("成功 %d・ErrLimit %d、ほしいのは 10・10", ok, limited)
	}
	if c := e.activeInvites(t); c != 10 {
		t.Errorf("使えるリンク = %d、10 個をこえない・ちょうど 10 のはず", c)
	}
}

// 同じ合言葉が同時に 20 本届いても、リンクは 1 つ（C-04・DB 設計書 5）。
func TestConcurrentCreateSameKey(t *testing.T) {
	e := newEnv(t)
	key := newKey(t)

	const n = 20
	results := make([]invite.Created, n)
	errs := make([]error, n)
	startTogether(n, func(i int) {
		results[i], errs[i] = e.svc.Create(context.Background(), e.owner, e.wid, key)
	})

	fresh := 0
	var id int64
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Errorf("%d 本目の err = %v、成功のはず", i, errs[i])
			continue
		}
		if !results[i].Replayed {
			fresh++
		}
		if id == 0 {
			id = results[i].Invite.ID
		} else if results[i].Invite.ID != id {
			t.Errorf("%d 本目のリンクの番号 = %d、ほかと同じ %d のはず", i, results[i].Invite.ID, id)
		}
	}
	if fresh != 1 {
		t.Errorf("新しく作った Create = %d 本、ほしいのは 1 本", fresh)
	}
	if c := count(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1 AND client_key = $2`, e.wid, key); c != 1 {
		t.Errorf("DB の行 = %d、ほしいのは 1", c)
	}
}

// 参加しても、全員のチャンネルにメッセージの行は増えない（Q-42）。
func TestJoinAddsNoMessages(t *testing.T) {
	e := newEnv(t)
	inv := e.mustCreate(t)
	before := count(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.general)

	e.mustJoin(t, newUser(t, e.pool), inv.Token)
	// 入り直し（やめた人）でも増えない。
	u := newUser(t, e.pool)
	e.mustJoin(t, u, inv.Token)
	exec(t, e.pool, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, e.wid, u)
	exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)
	e.mustJoin(t, u, inv.Token)

	if after := count(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.general); after != before {
		t.Errorf("メッセージの行 = %d、参加の前の %d のまま増えないはず", after, before)
	}
}
