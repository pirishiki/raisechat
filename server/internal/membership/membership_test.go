package membership_test

// membership の決まり（場面 1〜9・11）を、外から使う形で確かめる。
// 本体の作り方には合わせず、membership.go の説明コメントと場面の一覧だけを見て書いている。
// 時間を測って決めるテストはない。鍵を待っているかは pg_blocking_pids で見る（Q-268）。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// ---- 道具 ----

func rnd(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func openPool(t *testing.T) *pgxpool.Pool {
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

// newUser は、ほかのテストと重ならない名前でユーザーを 1 人入れる。
func newUser(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	var id int64
	err := pool.QueryRow(ctx,
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'x', 'テスト') RETURNING id`,
		"m"+rnd(8)).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func newWorkspace(t *testing.T, pool *pgxpool.Pool, owner int64) int64 {
	t.Helper()
	var id int64
	err := pool.QueryRow(ctx,
		`INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ('テスト', $1, $1, $2) RETURNING id`,
		owner, "k"+rnd(16)).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func addMember(t *testing.T, pool *pgxpool.Pool, ws, user int64, status string, kickedAt *time.Time) {
	t.Helper()
	if _, err := pool.Exec(ctx,
		`INSERT INTO workspace_members (workspace_id, user_id, status, kicked_at) VALUES ($1, $2, $3, $4)`,
		ws, user, status, kickedAt); err != nil {
		t.Fatal(err)
	}
}

// setup は、オーナー 1 人のワークスペースを作って、(pool, ワークスペース, オーナー) を返す。
func setup(t *testing.T) (*pgxpool.Pool, int64, int64) {
	t.Helper()
	pool := openPool(t)
	owner := newUser(t, pool)
	ws := newWorkspace(t, pool, owner)
	return pool, ws, owner
}

func beginTx(t *testing.T, pool *pgxpool.Pool, opts pgx.TxOptions) pgx.Tx {
	t.Helper()
	tx, err := pool.BeginTx(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(ctx) })
	return tx
}

// holder は、鍵を持ったまま開いておくトランザクションと、そのつなぎの pid。
type holder struct {
	tx   pgx.Tx
	pid  int
	pool *pgxpool.Pool
}

func newHolder(t *testing.T, pool *pgxpool.Pool) *holder {
	t.Helper()
	tx := beginTx(t, pool, pgx.TxOptions{})
	var pid int
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	return &holder{tx: tx, pid: pid, pool: pool}
}

// blocked は、この holder に止められているつなぎの数（DB 全体の待ちは数えない）。
func (h *holder) blocked(t *testing.T) int {
	t.Helper()
	var n int
	err := h.pool.QueryRow(ctx,
		`SELECT count(*) FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))`, h.pid).Scan(&n)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// async は、f を別のつなぎで動かし、結果を返す口を返す。
func async(f func() error) <-chan error {
	ch := make(chan error, 1)
	go func() { ch <- f() }()
	return ch
}

// noWait は、holder が鍵を持つ間に走っている ch が、その鍵を待たずに終わることを確かめて、返ったエラーを返す。
// 合否は時間で決めない（Q-268。CI で遅くなっても、正しい作りが落ちないように）。
// 終わるまで、holder に止められているつなぎを見つづけ、1 つでも見えたらすぐ落とす。
func (h *holder) noWait(t *testing.T, label string, ch <-chan error) error {
	t.Helper()
	until := testwait.After()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case err := <-ch:
			return err
		case <-tick.C:
			if n := h.blocked(t); n > 0 {
				t.Fatalf("%s: 鍵を待っています（待ち %d。NoLock なのに鍵をかけている）", label, n)
			}
		case <-until:
			t.Fatalf("%s: 見切り（合否ではない）の %v たっても終わりません（鍵の待ちは見えないので、別の理由で止まっている）", label, testwait.GiveUp)
			return nil
		}
	}
}

// waitBlocked は、holder に止められているつなぎが want 個になるまで（見切りつきで）待つ。
// 待たずに終わってしまったら、その場で落とす。
func (h *holder) waitBlocked(t *testing.T, label string, want int, chs ...<-chan error) {
	t.Helper()
	until := time.Now().Add(testwait.GiveUp) // 見切り（合否ではない）
	for h.blocked(t) < want {
		for _, ch := range chs {
			select {
			case err := <-ch:
				t.Fatalf("%s: 鍵を待つはずなのに、待たずに終わった（err=%v）", label, err)
			default:
			}
		}
		if time.Now().After(until) {
			t.Fatalf("%s: 鍵を待つ状態が見切り（合否ではない）の %v たっても見えません", label, testwait.GiveUp)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// finish は、holder をロールバックして、待っていた処理が終わる（失敗せず）ことを確かめる。
func (h *holder) finish(t *testing.T, label string, chs ...<-chan error) {
	t.Helper()
	if err := h.tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	for _, ch := range chs {
		select {
		case err := <-ch:
			if err != nil {
				t.Errorf("%s: 待っていた処理が失敗した: %v", label, err)
			}
		case <-testwait.After(): // 見切り（合否ではない）
			t.Fatalf("%s: ロールバックしても、見切り（合否ではない）の %v たっても終わりません", label, testwait.GiveUp)
		}
	}
}

func updateMember(pool *pgxpool.Pool, ws, user int64) func() error {
	return func() error {
		_, err := pool.Exec(ctx,
			`UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, ws, user)
		return err
	}
}

func updateOwner(pool *pgxpool.Pool, ws, newOwner int64) func() error {
	return func() error {
		_, err := pool.Exec(ctx,
			`UPDATE workspaces SET owner_id = $2 WHERE id = $1`, ws, newOwner)
		return err
	}
}

// ctx は、このパッケージのテスト全部で使う。鍵の取りちがえで固まっても、CI の時間切れ（10 分）まで待たずに
// 失敗で終わるように、期限を付ける（ふだん全部で数秒なので、2 分あれば足りる）。
var ctx context.Context

func TestMain(m *testing.M) {
	var cancel context.CancelFunc
	ctx, cancel = context.WithTimeout(context.Background(), testwait.GiveUp)
	code := m.Run()
	cancel()
	os.Exit(code)
}

// ---- 部品の場面 1：行がない人 ----

func TestNoRowIsNotAnError(t *testing.T) {
	pool, ws, _ := setup(t)
	stranger := newUser(t, pool)

	row, found, err := membership.Read(ctx, pool, ws, stranger, membership.NoLock)
	if err != nil || found {
		t.Fatalf("Read: found=%v err=%v（found=false・err=nil のはず）", found, err)
	}
	if row.Status != "" || row.KickedAt != nil {
		t.Errorf("行がないのに中身がある: %+v", row)
	}
	st, err := membership.Status(ctx, pool, ws, stranger, membership.NoLock)
	if err != nil || st != "" {
		t.Errorf("Status = %q, %v（\"\"・nil のはず）", st, err)
	}
	ok, err := membership.IsActive(ctx, pool, ws, stranger, membership.NoLock)
	if err != nil || ok {
		t.Errorf("IsActive = %v, %v（false・nil のはず）", ok, err)
	}
}

// ---- 部品の場面 2：状態をそのまま返す ----

func TestStatusAndKickedAt(t *testing.T) {
	pool, ws, _ := setup(t)
	kickedTime := time.Now().UTC().Truncate(time.Microsecond).Add(-time.Hour)

	cases := []struct {
		name       string
		status     string
		kickedAt   *time.Time
		wantActive bool
	}{
		{"active（キックされたことなし）", "active", nil, true},
		{"left", "left", nil, false},
		{"kicked", "kicked", &kickedTime, false},
		{"kicked のあと active に戻った行（KickedAt は残る）", "active", &kickedTime, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			u := newUser(t, pool)
			addMember(t, pool, ws, u, c.status, c.kickedAt)

			row, found, err := membership.Read(ctx, pool, ws, u, membership.NoLock)
			if err != nil || !found {
				t.Fatalf("Read: found=%v err=%v", found, err)
			}
			if row.Status != c.status {
				t.Errorf("Read の Status = %q, want %q", row.Status, c.status)
			}
			switch {
			case c.kickedAt == nil && row.KickedAt != nil:
				t.Errorf("KickedAt は nil のはず: %v", row.KickedAt)
			case c.kickedAt != nil && (row.KickedAt == nil || !row.KickedAt.Equal(*c.kickedAt)):
				t.Errorf("KickedAt = %v, want %v", row.KickedAt, c.kickedAt)
			}
			st, err := membership.Status(ctx, pool, ws, u, membership.NoLock)
			if err != nil || st != c.status {
				t.Errorf("Status = %q, %v, want %q", st, err, c.status)
			}
			ok, err := membership.IsActive(ctx, pool, ws, u, membership.NoLock)
			if err != nil || ok != c.wantActive {
				t.Errorf("IsActive = %v, %v, want %v", ok, err, c.wantActive)
			}
		})
	}
}

// ---- 部品の場面 3：ワークスペースがない ----

func TestNoWorkspace(t *testing.T) {
	pool := openPool(t)
	u := newUser(t, pool)
	const noWs = int64(-1) // 識別番号は 1 から始まるので、-1 は無い

	_, err := membership.OwnerID(ctx, pool, noWs, membership.NoLock)
	if !errors.Is(err, membership.ErrNoWorkspace) {
		t.Errorf("OwnerID の err = %v, want ErrNoWorkspace", err)
	}
	ok, err := membership.IsOwner(ctx, pool, noWs, u, membership.NoLock)
	if err != nil || ok {
		t.Errorf("IsOwner = %v, %v（false・nil のはず）", ok, err)
	}
}

// ---- 部品の場面 4：オーナー ----

func TestOwner(t *testing.T) {
	pool, ws, owner := setup(t)
	other := newUser(t, pool)

	id, err := membership.OwnerID(ctx, pool, ws, membership.NoLock)
	if err != nil || id != owner {
		t.Fatalf("OwnerID = %d, %v, want %d", id, err, owner)
	}
	if ok, err := membership.IsOwner(ctx, pool, ws, owner, membership.NoLock); err != nil || !ok {
		t.Errorf("オーナー本人の IsOwner = %v, %v", ok, err)
	}
	if ok, err := membership.IsOwner(ctx, pool, ws, other, membership.NoLock); err != nil || ok {
		t.Errorf("別の人の IsOwner = %v, %v", ok, err)
	}

	// owner_id を書きかえたあとは、前のオーナーは false・新しい人は true。
	if err := updateOwner(pool, ws, other)(); err != nil {
		t.Fatal(err)
	}
	if ok, err := membership.IsOwner(ctx, pool, ws, owner, membership.NoLock); err != nil || ok {
		t.Errorf("前のオーナーの IsOwner = %v, %v（false のはず）", ok, err)
	}
	if ok, err := membership.IsOwner(ctx, pool, ws, other, membership.NoLock); err != nil || !ok {
		t.Errorf("新しいオーナーの IsOwner = %v, %v（true のはず）", ok, err)
	}
	if id, err := membership.OwnerID(ctx, pool, ws, membership.NoLock); err != nil || id != other {
		t.Errorf("OwnerID = %d, %v, want %d", id, err, other)
	}
}

// ---- 部品の場面 5：鍵 ----

var lockKinds = []struct {
	name string
	lock membership.Lock
}{
	{"ForShare", membership.ForShare},
	{"ForNoKeyUpdate", membership.ForNoKeyUpdate},
	{"ForUpdate", membership.ForUpdate},
}

// 鍵をかけて Read したトランザクションを開いたままにすると、別のつなぎの UPDATE が待たされる。
// 行が active・left・kicked のどれでも（行があれば状態にかかわらず鍵）。
func TestReadLockBlocksUpdate(t *testing.T) {
	pool, ws, _ := setup(t)
	for _, k := range lockKinds {
		for _, status := range []string{"active", "left", "kicked"} {
			t.Run(k.name+"/"+status, func(t *testing.T) {
				u := newUser(t, pool)
				addMember(t, pool, ws, u, status, nil)
				h := newHolder(t, pool)

				if _, _, err := membership.Read(ctx, h.tx, ws, u, k.lock); err != nil {
					t.Fatal(err)
				}
				ch := async(updateMember(pool, ws, u))
				h.waitBlocked(t, "UPDATE", 1, ch)
				h.finish(t, "UPDATE", ch)
			})
		}
	}
}

// 鍵の種類の取りちがえ（ForNoKeyUpdate を FOR SHARE にする、など）を見分ける。
// UPDATE はどの鍵でも待つので、それだけでは見分けられない。鍵を持ったまま、別のつなぎから
// 弱い順に 3 つの鍵を NOWAIT で頼み、取れる（nil）か断られる（55P03）かの表と比べる（待たないので、時間に頼らない）。
//
//	持っている鍵 ＼ 頼む鍵  FOR KEY SHARE  FOR SHARE  FOR NO KEY UPDATE
//	ForShare               取れる          取れる      断られる
//	ForNoKeyUpdate         取れる          断られる    断られる
//	ForUpdate              断られる        断られる    断られる
func TestLockKindsAreDistinct(t *testing.T) {
	pool, ws, _ := setup(t)
	probes := []string{"FOR KEY SHARE", "FOR SHARE", "FOR NO KEY UPDATE"}
	want := map[membership.Lock][3]bool{ // true＝取れる
		membership.ForShare:       {true, true, false},
		membership.ForNoKeyUpdate: {true, false, false},
		membership.ForUpdate:      {false, false, false},
	}
	// probe は、別のつなぎで、その行に鍵を NOWAIT で頼み、取れたかを返す（取れたらすぐ閉じる）。
	probe := func(t *testing.T, sql string, args ...any) bool {
		t.Helper()
		tx := beginTx(t, pool, pgx.TxOptions{})
		defer func() { _ = tx.Rollback(ctx) }()
		_, err := tx.Exec(ctx, sql, args...)
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "55P03" {
			return false
		}
		if err != nil {
			t.Fatalf("鍵を頼む SQL が失敗した: %v", err)
		}
		return true
	}

	for _, k := range lockKinds {
		t.Run("メンバーの行/"+k.name, func(t *testing.T) {
			u := newUser(t, pool)
			addMember(t, pool, ws, u, "active", nil)
			h := newHolder(t, pool)
			defer func() { _ = h.tx.Rollback(ctx) }()
			if _, _, err := membership.Read(ctx, h.tx, ws, u, k.lock); err != nil {
				t.Fatal(err)
			}
			for i, p := range probes {
				got := probe(t, `SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 `+p+` NOWAIT`, ws, u)
				if got != want[k.lock][i] {
					t.Errorf("%s を持っているとき、%s が取れる = %v、ほしいのは %v", k.name, p, got, want[k.lock][i])
				}
			}
		})
	}
	// workspaces の行（ForUpdate は部品が断るので、2 種類）。
	for _, k := range lockKinds[:2] {
		t.Run("ワークスペースの行/"+k.name, func(t *testing.T) {
			h := newHolder(t, pool)
			defer func() { _ = h.tx.Rollback(ctx) }()
			if _, err := membership.OwnerID(ctx, h.tx, ws, k.lock); err != nil {
				t.Fatal(err)
			}
			for i, p := range probes {
				got := probe(t, `SELECT 1 FROM workspaces WHERE id = $1 `+p+` NOWAIT`, ws)
				if got != want[k.lock][i] {
					t.Errorf("%s を持っているとき、%s が取れる = %v、ほしいのは %v", k.name, p, got, want[k.lock][i])
				}
			}
		})
	}
}

// Status・IsActive も、同じ鍵をかける。
func TestStatusAndIsActiveLockBlocksUpdate(t *testing.T) {
	pool, ws, _ := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)

	t.Run("Status", func(t *testing.T) {
		h := newHolder(t, pool)
		if _, err := membership.Status(ctx, h.tx, ws, u, membership.ForShare); err != nil {
			t.Fatal(err)
		}
		ch := async(updateMember(pool, ws, u))
		h.waitBlocked(t, "UPDATE", 1, ch)
		h.finish(t, "UPDATE", ch)
	})
	t.Run("IsActive", func(t *testing.T) {
		u2 := newUser(t, pool)
		addMember(t, pool, ws, u2, "active", nil)
		h := newHolder(t, pool)
		if _, err := membership.IsActive(ctx, h.tx, ws, u2, membership.ForNoKeyUpdate); err != nil {
			t.Fatal(err)
		}
		ch := async(updateMember(pool, ws, u2))
		h.waitBlocked(t, "UPDATE", 1, ch)
		h.finish(t, "UPDATE", ch)
	})
}

// NoLock で読んだときは、UPDATE は待たずに終わる。
func TestNoLockDoesNotBlockUpdate(t *testing.T) {
	pool, ws, _ := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)
	h := newHolder(t, pool)

	if _, _, err := membership.Read(ctx, h.tx, ws, u, membership.NoLock); err != nil {
		t.Fatal(err)
	}
	ch := async(updateMember(pool, ws, u))
	if err := h.noWait(t, "NoLock のあとの UPDATE", ch); err != nil {
		t.Fatal(err)
	}
	if n := h.blocked(t); n != 0 {
		t.Errorf("NoLock なのに %d 個のつなぎを止めている", n)
	}
}

// OwnerID・IsOwner の ForShare・ForNoKeyUpdate は、workspaces の行の UPDATE を待たせる。
func TestOwnerLockBlocksUpdate(t *testing.T) {
	locks := []struct {
		name string
		lock membership.Lock
	}{{"ForShare", membership.ForShare}, {"ForNoKeyUpdate", membership.ForNoKeyUpdate}}
	for _, k := range locks {
		t.Run("OwnerID/"+k.name, func(t *testing.T) {
			pool, ws, _ := setup(t)
			other := newUser(t, pool)
			h := newHolder(t, pool)
			if _, err := membership.OwnerID(ctx, h.tx, ws, k.lock); err != nil {
				t.Fatal(err)
			}
			ch := async(updateOwner(pool, ws, other))
			h.waitBlocked(t, "UPDATE", 1, ch)
			h.finish(t, "UPDATE", ch)
		})
		t.Run("IsOwner/"+k.name, func(t *testing.T) {
			pool, ws, owner := setup(t)
			other := newUser(t, pool)
			h := newHolder(t, pool)
			if _, err := membership.IsOwner(ctx, h.tx, ws, owner, k.lock); err != nil {
				t.Fatal(err)
			}
			ch := async(updateOwner(pool, ws, other))
			h.waitBlocked(t, "UPDATE", 1, ch)
			h.finish(t, "UPDATE", ch)
		})
	}
}

// OwnerID を NoLock で読んだときは、workspaces の行の UPDATE を待たせない。
func TestOwnerNoLockDoesNotBlockUpdate(t *testing.T) {
	pool, ws, _ := setup(t)
	other := newUser(t, pool)
	h := newHolder(t, pool)
	if _, err := membership.OwnerID(ctx, h.tx, ws, membership.NoLock); err != nil {
		t.Fatal(err)
	}
	if err := h.noWait(t, "NoLock のあとの workspaces の UPDATE", async(updateOwner(pool, ws, other))); err != nil {
		t.Fatal(err)
	}
}

// workspaces の行に ForUpdate は使えない（関数の説明コメントの決まり）。
func TestOwnerForUpdateRefused(t *testing.T) {
	pool, ws, owner := setup(t)
	tx := beginTx(t, pool, pgx.TxOptions{})
	if _, err := membership.OwnerID(ctx, tx, ws, membership.ForUpdate); !errors.Is(err, membership.ErrForUpdateOnWorkspace) {
		t.Errorf("OwnerID(ForUpdate) の err = %v, want ErrForUpdateOnWorkspace", err)
	}
	// 断らずに鍵をかけてしまう作りでも、次が鍵を待って固まらないように、先に閉じる（固まると CI の時間切れまで分からない）。
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	tx2 := beginTx(t, pool, pgx.TxOptions{})
	if _, err := membership.IsOwner(ctx, tx2, ws, owner, membership.ForUpdate); !errors.Is(err, membership.ErrForUpdateOnWorkspace) {
		t.Errorf("IsOwner(ForUpdate) の err = %v, want ErrForUpdateOnWorkspace", err)
	}
}

// ---- 部品の場面 6：トランザクションの外 ----

func TestNoLockWorksOnPool(t *testing.T) {
	pool, ws, owner := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)

	if _, _, err := membership.Read(ctx, pool, ws, u, membership.NoLock); err != nil {
		t.Errorf("Read: %v", err)
	}
	if _, err := membership.Status(ctx, pool, ws, u, membership.NoLock); err != nil {
		t.Errorf("Status: %v", err)
	}
	if _, err := membership.IsActive(ctx, pool, ws, u, membership.NoLock); err != nil {
		t.Errorf("IsActive: %v", err)
	}
	if _, err := membership.OwnerID(ctx, pool, ws, membership.NoLock); err != nil {
		t.Errorf("OwnerID: %v", err)
	}
	if _, err := membership.IsOwner(ctx, pool, ws, owner, membership.NoLock); err != nil {
		t.Errorf("IsOwner: %v", err)
	}
	if _, err := membership.Statuses(ctx, pool, ws, []int64{u}, membership.NoLock); err != nil {
		t.Errorf("Statuses: %v", err)
	}
	if _, err := membership.ActiveAmong(ctx, pool, ws, []int64{u}, membership.NoLock); err != nil {
		t.Errorf("ActiveAmong: %v", err)
	}
}

// NoLock 以外をプールから頼むと ErrLockOutsideTx。DB は読まない。
// 「DB を読まない」ことは、閉じたプールで確かめる（読みに行けば、別の失敗になる）。
func TestLockOutsideTxRefused(t *testing.T) {
	pool, ws, owner := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)

	dead := openPool(t) // 別のプールを作って閉じる（Cleanup の Close は 2 回目でも安全）
	dead.Close()

	for _, k := range lockKinds {
		for _, p := range []*pgxpool.Pool{pool, dead} {
			label := k.name
			if p == dead {
				label += "/閉じたプール"
			}
			t.Run(label, func(t *testing.T) {
				_, _, err := membership.Read(ctx, p, ws, u, k.lock)
				wantOutside(t, "Read", err)
				_, err = membership.Status(ctx, p, ws, u, k.lock)
				wantOutside(t, "Status", err)
				_, err = membership.IsActive(ctx, p, ws, u, k.lock)
				wantOutside(t, "IsActive", err)
				if k.lock != membership.ForUpdate {
					_, err = membership.OwnerID(ctx, p, ws, k.lock)
					wantOutside(t, "OwnerID", err)
					_, err = membership.IsOwner(ctx, p, ws, owner, k.lock)
					wantOutside(t, "IsOwner", err)
				}
				_, err = membership.Statuses(ctx, p, ws, []int64{u}, k.lock)
				wantOutside(t, "Statuses", err)
				_, err = membership.ActiveAmong(ctx, p, ws, []int64{u}, k.lock)
				wantOutside(t, "ActiveAmong", err)
			})
		}
	}
}

func wantOutside(t *testing.T, fn string, err error) {
	t.Helper()
	if !errors.Is(err, membership.ErrLockOutsideTx) {
		t.Errorf("%s の err = %v, want ErrLockOutsideTx", fn, err)
	}
}

// 鍵の種類の 0（入れ忘れた変数）は、黙って「鍵なし」にならず、どの関数でも失敗になる。
// tx の中・外のどちらでも同じ（鍵の文を作るところで止まる）。
func TestZeroLockRefused(t *testing.T) {
	pool, ws, owner := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)
	var zero membership.Lock
	tx := beginTx(t, pool, pgx.TxOptions{})
	for _, q := range []struct {
		name string
		q    interface {
			membership.Querier
			membership.RowsQuerier
		}
	}{{"プール", pool}, {"tx", tx}} {
		t.Run(q.name, func(t *testing.T) {
			if _, _, err := membership.Read(ctx, q.q, ws, u, zero); err == nil {
				t.Error("Read が 0 の鍵を通した")
			}
			if _, err := membership.IsActive(ctx, q.q, ws, u, zero); err == nil {
				t.Error("IsActive が 0 の鍵を通した")
			}
			if _, err := membership.OwnerID(ctx, q.q, ws, zero); err == nil {
				t.Error("OwnerID が 0 の鍵を通した")
			}
			if _, err := membership.IsOwner(ctx, q.q, ws, owner, zero); err == nil {
				t.Error("IsOwner が 0 の鍵を通した")
			}
			if _, err := membership.Statuses(ctx, q.q, ws, []int64{u}, zero); err == nil {
				t.Error("Statuses が 0 の鍵を通した")
			}
			if _, err := membership.ActiveAmong(ctx, q.q, ws, []int64{u}, zero); err == nil {
				t.Error("ActiveAmong が 0 の鍵を通した")
			}
		})
	}
}

// wantForUpdateOnWorkspace は、err が ErrForUpdateOnWorkspace であることを確かめる。
func wantForUpdateOnWorkspace(t *testing.T, fn string, err error) {
	t.Helper()
	if !errors.Is(err, membership.ErrForUpdateOnWorkspace) {
		t.Errorf("%s(ForUpdate) の err = %v, want ErrForUpdateOnWorkspace", fn, err)
	}
}

// 鍵（NoLock 以外）を、READ COMMITTED でない tx の中で頼むと、ErrLockNotReadCommitted で断る。
// 鍵なし（NoLock）は、RepeatableRead の中でも読める（メンバーの一覧・DM の相手の一覧などが使う）。
func TestLockInSnapshotTxRefused(t *testing.T) {
	pool, ws, owner := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)
	for _, iso := range []pgx.TxIsoLevel{pgx.RepeatableRead, pgx.Serializable} {
		for _, k := range lockKinds {
			t.Run(string(iso)+"/"+k.name, func(t *testing.T) {
				tx := beginTx(t, pool, pgx.TxOptions{IsoLevel: iso})
				want := func(fn string, err error) {
					t.Helper()
					if !errors.Is(err, membership.ErrLockNotReadCommitted) {
						t.Errorf("%s の err = %v, want ErrLockNotReadCommitted", fn, err)
					}
				}
				_, _, err := membership.Read(ctx, tx, ws, u, k.lock)
				want("Read", err)
				_, err = membership.IsActive(ctx, tx, ws, u, k.lock)
				want("IsActive", err)
				_, err = membership.Status(ctx, tx, ws, u, k.lock)
				want("Status", err)
				if k.lock != membership.ForUpdate {
					_, err = membership.OwnerID(ctx, tx, ws, k.lock)
					want("OwnerID", err)
					_, err = membership.IsOwner(ctx, tx, ws, owner, k.lock)
					want("IsOwner", err)
				} else {
					// workspaces の行の ForUpdate は、分離レベルを見る前に ErrForUpdateOnWorkspace で断る（今の作りは、この決まりが先）。
					_, err = membership.OwnerID(ctx, tx, ws, k.lock)
					wantForUpdateOnWorkspace(t, "OwnerID", err)
					_, err = membership.IsOwner(ctx, tx, ws, owner, k.lock)
					wantForUpdateOnWorkspace(t, "IsOwner", err)
				}
				_, err = membership.Statuses(ctx, tx, ws, []int64{u}, k.lock)
				want("Statuses", err)
				_, err = membership.ActiveAmong(ctx, tx, ws, []int64{u}, k.lock)
				want("ActiveAmong", err)
			})
		}
		t.Run(string(iso)+"/鍵なしは読める", func(t *testing.T) {
			tx := beginTx(t, pool, pgx.TxOptions{IsoLevel: iso})
			if ok, err := membership.IsActive(ctx, tx, ws, u, membership.NoLock); err != nil || !ok {
				t.Errorf("IsActive = %v, %v", ok, err)
			}
		})
	}
	// 読むだけ（READ ONLY）の READ COMMITTED の中で鍵を頼むと、ErrLockInReadOnlyTx で断る（DB のエラーで 500 にしない）。
	for _, k := range lockKinds {
		t.Run("読むだけ/"+k.name, func(t *testing.T) {
			tx := beginTx(t, pool, pgx.TxOptions{AccessMode: pgx.ReadOnly})
			want := func(fn string, err error) {
				t.Helper()
				if !errors.Is(err, membership.ErrLockInReadOnlyTx) {
					t.Errorf("%s の err = %v, want ErrLockInReadOnlyTx", fn, err)
				}
			}
			_, _, err := membership.Read(ctx, tx, ws, u, k.lock)
			want("Read", err)
			_, err = membership.Status(ctx, tx, ws, u, k.lock)
			want("Status", err)
			_, err = membership.IsActive(ctx, tx, ws, u, k.lock)
			want("IsActive", err)
			if k.lock != membership.ForUpdate {
				_, err = membership.OwnerID(ctx, tx, ws, k.lock)
				want("OwnerID", err)
				_, err = membership.IsOwner(ctx, tx, ws, owner, k.lock)
				want("IsOwner", err)
			} else {
				// workspaces の行の ForUpdate は、読むだけかを見る前に ErrForUpdateOnWorkspace で断る（今の作りは、この決まりが先）。
				_, err = membership.OwnerID(ctx, tx, ws, k.lock)
				wantForUpdateOnWorkspace(t, "OwnerID", err)
				_, err = membership.IsOwner(ctx, tx, ws, owner, k.lock)
				wantForUpdateOnWorkspace(t, "IsOwner", err)
			}
			_, err = membership.Statuses(ctx, tx, ws, []int64{u}, k.lock)
			want("Statuses", err)
			_, err = membership.ActiveAmong(ctx, tx, ws, []int64{u}, k.lock)
			want("ActiveAmong", err)
			// 断ったあとも tx は使える（DB には鍵の SQL を送っていない）。鍵なしは読める。
			if ok, err := membership.IsActive(ctx, tx, ws, u, membership.NoLock); err != nil || !ok {
				t.Errorf("断ったあとの IsActive(NoLock) = %v, %v", ok, err)
			}
		})
	}
	// 読むだけ（READ ONLY）で、しかも READ COMMITTED でない（RepeatableRead）tx：どちらのエラーも当てはまるが、
	// 今の作りは分離レベルを先に見るので、ErrLockNotReadCommitted が返る（ErrLockInReadOnlyTx ではない）。
	for _, k := range lockKinds {
		t.Run("読むだけ+RepeatableRead/"+k.name, func(t *testing.T) {
			tx := beginTx(t, pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
			_, _, err := membership.Read(ctx, tx, ws, u, k.lock)
			if !errors.Is(err, membership.ErrLockNotReadCommitted) || errors.Is(err, membership.ErrLockInReadOnlyTx) {
				t.Errorf("Read の err = %v, want ErrLockNotReadCommitted（分離レベルが先）", err)
			}
			_, err = membership.ActiveAmong(ctx, tx, ws, []int64{u}, k.lock)
			if !errors.Is(err, membership.ErrLockNotReadCommitted) || errors.Is(err, membership.ErrLockInReadOnlyTx) {
				t.Errorf("ActiveAmong の err = %v, want ErrLockNotReadCommitted（分離レベルが先）", err)
			}
		})
	}
	// 失敗して中断した tx（ほかの SQL がエラーになったあと）で頼むと、「メンバーでない」ではなくエラーを返す。
	t.Run("中断した tx", func(t *testing.T) {
		tx := beginTx(t, pool, pgx.TxOptions{})
		if _, err := tx.Exec(ctx, `SELECT 1/0`); err == nil {
			t.Fatal("0 で割ってもエラーにならない")
		}
		for _, lock := range []membership.Lock{membership.NoLock, membership.ForShare} {
			if ok, err := membership.IsActive(ctx, tx, ws, u, lock); err == nil {
				t.Errorf("中断した tx の IsActive(%d) = %v, nil（エラーのはず）", lock, ok)
			}
			if _, err := membership.Statuses(ctx, tx, ws, []int64{u}, lock); err == nil {
				t.Errorf("中断した tx の Statuses(%d) がエラーにならない", lock)
			}
		}
	})
	// tx でないつなぎ（プールから借りた 1 本）で鍵を頼むと、ErrLockOutsideTx で断る。
	t.Run("tx でないつなぎ", func(t *testing.T) {
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Release()
		_, _, err = membership.Read(ctx, conn, ws, u, membership.ForShare)
		wantOutside(t, "Read", err)
		_, err = membership.Statuses(ctx, conn, ws, []int64{u}, membership.ForShare)
		wantOutside(t, "Statuses", err)
		if ok, err := membership.IsActive(ctx, conn, ws, u, membership.NoLock); err != nil || !ok {
			t.Errorf("tx でないつなぎの IsActive(NoLock) = %v, %v", ok, err)
		}
	})
	// READ COMMITTED（既定）の中では、鍵をかけて読める。
	tx := beginTx(t, pool, pgx.TxOptions{})
	if ok, err := membership.IsActive(ctx, tx, ws, u, membership.ForShare); err != nil || !ok {
		t.Errorf("READ COMMITTED の IsActive(ForShare) = %v, %v", ok, err)
	}
}

// ---- 部品の場面 7：同じ瞬間の中身 ----

func TestRepeatableReadSnapshot(t *testing.T) {
	pool, ws, _ := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)

	tx := beginTx(t, pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if ok, err := membership.IsActive(ctx, tx, ws, u, membership.NoLock); err != nil || !ok {
		t.Fatalf("1 回目 IsActive = %v, %v", ok, err)
	}
	// 別のつなぎがキックして確定する。
	if err := updateMember(pool, ws, u)(); err != nil {
		t.Fatal(err)
	}
	if ok, err := membership.IsActive(ctx, tx, ws, u, membership.NoLock); err != nil || !ok {
		t.Errorf("同じトランザクションの 2 回目 IsActive = %v, %v（true のまま）", ok, err)
	}
	// 外から見れば、確かにキックされている。
	if ok, err := membership.IsActive(ctx, pool, ws, u, membership.NoLock); err != nil || ok {
		t.Errorf("トランザクションの外の IsActive = %v, %v（false のはず）", ok, err)
	}
}

// ---- 部品の場面 8：DB の失敗 ----

func TestDBFailureIsNotFalse(t *testing.T) {
	pool, ws, owner := setup(t)
	u := newUser(t, pool)
	addMember(t, pool, ws, u, "active", nil)

	for _, lock := range []membership.Lock{membership.NoLock, membership.ForShare} {
		tx := beginTx(t, pool, pgx.TxOptions{})
		if err := tx.Rollback(ctx); err != nil { // ロールバック済みのトランザクション
			t.Fatal(err)
		}
		if _, _, err := membership.Read(ctx, tx, ws, u, lock); err == nil {
			t.Errorf("lock=%d Read: err が nil（失敗を「行なし」と取りちがえている）", lock)
		}
		if _, err := membership.Status(ctx, tx, ws, u, lock); err == nil {
			t.Errorf("lock=%d Status: err が nil", lock)
		}
		if ok, err := membership.IsActive(ctx, tx, ws, u, lock); err == nil {
			t.Errorf("lock=%d IsActive = %v, err が nil（メンバーでない、と取りちがえている）", lock, ok)
		}
		if _, err := membership.OwnerID(ctx, tx, ws, lock); err == nil {
			t.Errorf("lock=%d OwnerID: err が nil", lock)
		} else if errors.Is(err, membership.ErrNoWorkspace) {
			t.Errorf("lock=%d OwnerID: DB の失敗を ErrNoWorkspace にしている", lock)
		}
		if ok, err := membership.IsOwner(ctx, tx, ws, owner, lock); err == nil {
			t.Errorf("lock=%d IsOwner = %v, err が nil（オーナーでない、と取りちがえている）", lock, ok)
		}
		if _, err := membership.Statuses(ctx, tx, ws, []int64{u}, lock); err == nil {
			t.Errorf("lock=%d Statuses: err が nil", lock)
		}
		if _, err := membership.ActiveAmong(ctx, tx, ws, []int64{u}, lock); err == nil {
			t.Errorf("lock=%d ActiveAmong: err が nil", lock)
		}
	}
}

// ---- 部品の場面 9：何人かまとめて ----

// threeUsers は、番号が小さい順に a < b < c のユーザー 3 人を、状態 active・left・kicked で入れる。
func threeUsers(t *testing.T, pool *pgxpool.Pool, ws int64) (a, b, c int64) {
	t.Helper()
	a, b, c = newUser(t, pool), newUser(t, pool), newUser(t, pool)
	addMember(t, pool, ws, a, "active", nil)
	addMember(t, pool, ws, b, "left", nil)
	addMember(t, pool, ws, c, "active", nil)
	return
}

func TestStatusesOnlyExistingRows(t *testing.T) {
	pool, ws, _ := setup(t)
	a, b, c := threeUsers(t, pool, ws)
	stranger := newUser(t, pool) // 行がない人

	got, err := membership.Statuses(ctx, pool, ws, []int64{c, stranger, a, b, a}, membership.NoLock) // a は 2 回
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[a] != "active" || got[b] != "left" || got[c] != "active" {
		t.Errorf("Statuses = %v", got)
	}
	if _, in := got[stranger]; in {
		t.Error("行のない人が地図に入っている")
	}

	// 空の配列なら、空を返す。
	empty, err := membership.Statuses(ctx, pool, ws, []int64{}, membership.NoLock)
	if err != nil || len(empty) != 0 {
		t.Errorf("空の Statuses = %v, %v", empty, err)
	}
}

func TestActiveAmong(t *testing.T) {
	pool, ws, _ := setup(t)
	a, b, c := threeUsers(t, pool, ws)
	stranger := newUser(t, pool)

	// 渡す順が逆でも、小さい順。left・行なしは入らない。
	got, err := membership.ActiveAmong(ctx, pool, ws, []int64{c, stranger, b, a}, membership.NoLock)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, []int64{a, c}) {
		t.Errorf("ActiveAmong = %v, want %v", got, []int64{a, c})
	}
	empty, err := membership.ActiveAmong(ctx, pool, ws, []int64{}, membership.NoLock)
	if err != nil || len(empty) != 0 {
		t.Errorf("空の ActiveAmong = %v, %v", empty, err)
	}
	// 同じ番号が 2 回あっても大丈夫。
	dup, err := membership.ActiveAmong(ctx, pool, ws, []int64{a, a}, membership.NoLock)
	if err != nil || len(dup) == 0 || dup[0] != a {
		t.Errorf("同じ番号が 2 回の ActiveAmong = %v, %v", dup, err)
	}
}

// [大きい番号, 小さい番号] の順に渡しても、2 行とも鍵がかかる。
func TestStatusesLocksAllRows(t *testing.T) {
	for _, name := range []string{"Statuses", "ActiveAmong"} {
		t.Run(name, func(t *testing.T) {
			pool, ws, _ := setup(t)
			a, _, c := threeUsers(t, pool, ws)
			h := newHolder(t, pool)

			var err error
			if name == "Statuses" {
				_, err = membership.Statuses(ctx, h.tx, ws, []int64{c, a}, membership.ForShare)
			} else {
				_, err = membership.ActiveAmong(ctx, h.tx, ws, []int64{c, a}, membership.ForShare)
			}
			if err != nil {
				t.Fatal(err)
			}
			ch1 := async(updateMember(pool, ws, a))
			ch2 := async(updateMember(pool, ws, c))
			h.waitBlocked(t, "2 行の UPDATE", 2, ch1, ch2)
			h.finish(t, "2 行の UPDATE", ch1, ch2)
		})
	}
}

// 番号の小さい順に鍵をかけていることの確かめ。
// 別のつなぎが「大きい番号の行」に先に FOR UPDATE をかけておくと、Statuses は大きい行で待たされる。
// そのとき、小さい番号の行には、もう Statuses の鍵がかかっているはず（＝小さい順に取っている）。
func TestStatusesLocksInAscendingOrder(t *testing.T) {
	pool, ws, _ := setup(t)
	small, big := newUser(t, pool), newUser(t, pool)
	addMember(t, pool, ws, small, "active", nil)
	addMember(t, pool, ws, big, "active", nil)

	// 先に大きい行を持っておく側。
	first := newHolder(t, pool)
	var one int
	if err := first.tx.QueryRow(ctx,
		`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE`, ws, big).Scan(&one); err != nil {
		t.Fatal(err)
	}

	// Statuses を [大きい, 小さい] の順で呼ぶ（別のトランザクション）。
	second := beginTx(t, pool, pgx.TxOptions{})
	ch := async(func() error {
		_, err := membership.Statuses(ctx, second, ws, []int64{big, small}, membership.ForShare)
		return err
	})
	first.waitBlocked(t, "Statuses", 1, ch)

	// 第 3 のつなぎで、小さい行に NOWAIT で鍵を取りに行くと、Statuses が持っているので失敗する（55P03）。
	err := pool.QueryRow(ctx,
		`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE NOWAIT`, ws, small).Scan(&one)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
		t.Errorf("小さい番号の行に鍵がかかっていない（NOWAIT の結果: %v）", err)
	}

	first.finish(t, "Statuses", ch)
}

// ---- 部品の場面 11：当たり前 ----

func TestIsActiveAndIsOwnerAgreeWithBasics(t *testing.T) {
	pool, ws, owner := setup(t)
	other := newUser(t, pool)
	rows := map[string]int64{}
	for _, s := range []string{"active", "left", "kicked"} {
		rows[s] = newUser(t, pool)
		addMember(t, pool, ws, rows[s], s, nil)
	}
	rows["(行なし)"] = newUser(t, pool)

	for name, u := range rows {
		st, err := membership.Status(ctx, pool, ws, u, membership.NoLock)
		if err != nil {
			t.Fatal(err)
		}
		ok, err := membership.IsActive(ctx, pool, ws, u, membership.NoLock)
		if err != nil || ok != (st == "active") {
			t.Errorf("%s: IsActive = %v, %v（Status = %q と食いちがう）", name, ok, err, st)
		}
	}

	oid, err := membership.OwnerID(ctx, pool, ws, membership.NoLock)
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range []int64{owner, other} {
		ok, err := membership.IsOwner(ctx, pool, ws, u, membership.NoLock)
		if err != nil || ok != (oid == u) {
			t.Errorf("user %d: IsOwner = %v, %v（OwnerID = %d と食いちがう）", u, ok, err, oid)
		}
	}
}
