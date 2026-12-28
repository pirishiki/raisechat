package workspace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"math"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testwait"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testdb"
)

// テストの決まり：
//   - ほかのパッケージのテストと同じ DB を同時に使うので、表を空にしない（TRUNCATE・条件なしの DELETE をしない）。
//   - テストごとに、重ならないユーザーを作り、数えるときは「その人の行」だけを数える。
//   - 見えない文字は、ソースに書かず、番号（string(rune(0x200B)) など）から作る。

// 画面に出す文（機能定義書 F-21・F-01 の決まり）。
const (
	wantMsgEmpty   = "ワークスペースの名前を入れてください"
	wantMsgTooLong = "ワークスペースの名前は 50 文字までにしてください"
	wantMsgTooBig  = "名前のデータが大きすぎます。絵文字や記号を減らしてください"
	wantMsgMarks   = "名前に、記号を重ねすぎた文字があります"
	wantMsgControl = "名前に、改行などの見えない文字や、空白に見える文字は使えません"
)

// another は、「もう 1 つ作る」で渡す番号。今あるどの番号より大きいので、少し前に作ったものがあっても聞かれない（L-105）。
// 続けて 2 つ以上作る用意に使う。
const another = math.MaxInt64

func r(code rune) string { return string(code) }

func newTestService(t *testing.T) (*Service, *pgxpool.Pool) {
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
	return NewService(pool), pool
}

// newID は、ほかのテストと重ならないユーザー ID を作る。
func newID(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return "t" + hex.EncodeToString(b)
}

// newKey は、テストごとに別の合言葉を作る（16〜64 文字の決まりに合う）。
func newKey(t *testing.T) string {
	t.Helper()
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return "k" + hex.EncodeToString(b)
}

// newUser は、ユーザーを直接 DB に入れて、その番号を返す。
func newUser(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	var id int64
	err := pool.QueryRow(context.Background(),
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'dummy-hash', '太郎') RETURNING id`,
		newID(t)).Scan(&id)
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

// ownedWorkspaces は、その人が作ったワークスペースの数。
func ownedWorkspaces(t *testing.T, pool *pgxpool.Pool, userID int64) int {
	t.Helper()
	return count(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, userID)
}

// rowsOf は、その人に関わる 4 つの表の行の数を返す（作った人は新しいので、ほかの人の行は混ざらない）。
func rowsOf(t *testing.T, pool *pgxpool.Pool, userID int64) (workspaces, members, conversations, convMembers int) {
	t.Helper()
	workspaces = ownedWorkspaces(t, pool, userID)
	members = count(t, pool, `SELECT count(*) FROM workspace_members WHERE user_id = $1`, userID)
	conversations = count(t, pool,
		`SELECT count(*) FROM conversations c JOIN workspaces w ON w.id = c.workspace_id WHERE w.created_by = $1`, userID)
	convMembers = count(t, pool, `SELECT count(*) FROM conversation_members WHERE user_id = $1`, userID)
	return
}

func mustCreate(t *testing.T, svc *Service, userID int64, name string) Created {
	t.Helper()
	c, err := svc.CreateAfter(context.Background(), userID, name, newKey(t), another)
	if err != nil {
		t.Fatalf("作れません: %v", err)
	}
	return c
}

func wantValidation(t *testing.T, err error, wantMsg string) {
	t.Helper()
	var verr *ValidationError
	if !errors.As(err, &verr) {
		t.Fatalf("*ValidationError ではありません: err = %v", err)
	}
	if got := verr.Fields[FieldName]; got != wantMsg {
		t.Errorf("name の文 = %q、ほしいのは %q", got, wantMsg)
	}
}

// 場面 ②：作ると、オーナー・general・4 つの行ができる。作った人で List・Get すると出る。
func TestCreateMakesAllRows(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	uid := newUser(t, pool)

	c, err := svc.Create(ctx, uid, "開発チーム", newKey(t))
	if err != nil {
		t.Fatal(err)
	}
	if c.Replayed {
		t.Error("新しく作ったのに Replayed が true")
	}
	if c.Workspace.Name != "開発チーム" || c.Workspace.ID == 0 || c.GeneralConversationID == 0 {
		t.Errorf("返ったもの = %+v", c)
	}

	// workspaces：オーナーと作った人が作った人。
	var owner, createdBy int64
	var name string
	if err := pool.QueryRow(ctx, `SELECT owner_id, created_by, name FROM workspaces WHERE id = $1`, c.Workspace.ID).
		Scan(&owner, &createdBy, &name); err != nil {
		t.Fatal(err)
	}
	if owner != uid || createdBy != uid || name != "開発チーム" {
		t.Errorf("workspaces = owner %d, created_by %d, name %q", owner, createdBy, name)
	}
	// workspace_members：active で入っている。
	var status string
	if err := pool.QueryRow(ctx, `SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, c.Workspace.ID, uid).
		Scan(&status); err != nil {
		t.Fatalf("workspace_members に行がありません: %v", err)
	}
	if status != "active" {
		t.Errorf("status = %q", status)
	}
	// conversations：general が 1 つだけ。
	var convID int64
	var kind, convName string
	var isPrivate, isGeneral bool
	if err := pool.QueryRow(ctx, `SELECT id, kind, name, is_private, is_general FROM conversations WHERE workspace_id = $1`, c.Workspace.ID).
		Scan(&convID, &kind, &convName, &isPrivate, &isGeneral); err != nil {
		t.Fatalf("conversations が 1 行ではありません: %v", err)
	}
	if convID != c.GeneralConversationID || kind != "channel" || convName != "general" || isPrivate || !isGeneral {
		t.Errorf("conversations = id %d kind %s name %s private %v general %v", convID, kind, convName, isPrivate, isGeneral)
	}
	if n := count(t, pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1`, c.Workspace.ID); n != 1 {
		t.Errorf("conversations の行 = %d、ほしいのは 1", n)
	}
	// conversation_members：作った人が general に入っている。
	if n := count(t, pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, convID, uid); n != 1 {
		t.Errorf("conversation_members の行 = %d、ほしいのは 1", n)
	}

	// List・Get に出る。
	list, err := svc.List(ctx, uid)
	if err != nil || len(list) != 1 || list[0].ID != c.Workspace.ID || list[0].Name != "開発チーム" {
		t.Errorf("List = %+v, %v", list, err)
	}
	d, err := svc.Get(ctx, uid, c.Workspace.ID)
	if err != nil {
		t.Fatal(err)
	}
	if d.Workspace.ID != c.Workspace.ID || len(d.Conversations) != 1 {
		t.Fatalf("Get = %+v", d)
	}
	g := d.Conversations[0]
	if g.ID != convID || g.Kind != "channel" || g.Name != "general" || g.IsPrivate || !g.IsGeneral {
		t.Errorf("Get の会話 = %+v", g)
	}
}

// 場面 ⑤：名前の整え方。
func TestCreateNormalizesName(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	uid := newUser(t, pool)

	tests := []struct {
		name string
		in   string
		want string
	}{
		{"前後の半角の空白", "  あい  ", "あい"},
		{"前後の全角の空白", r(0x3000) + "あい" + r(0x3000) + r(0x3000), "あい"},
		{"全角と半角の空白が混ざる", " " + r(0x3000) + "あい" + r(0x3000) + " ", "あい"},
		{"途中の空白は残す", "あ い", "あ い"},
		{"「か」＋濁点（別々）は「が」と同じ形", r(0x304B) + r(0x3099), r(0x304C)},
		{"はじめから「が」", r(0x304C), r(0x304C)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, err := svc.CreateAfter(ctx, uid, tt.in, newKey(t), another)
			if err != nil {
				t.Fatal(err)
			}
			if c.Workspace.Name != tt.want {
				t.Errorf("返った名前 = %q、ほしいのは %q", c.Workspace.Name, tt.want)
			}
			var stored string
			if err := pool.QueryRow(ctx, `SELECT name FROM workspaces WHERE id = $1`, c.Workspace.ID).Scan(&stored); err != nil {
				t.Fatal(err)
			}
			if stored != tt.want {
				t.Errorf("DB の名前 = %q（% x）、ほしいのは %q（% x）", stored, stored, tt.want, tt.want)
			}
		})
	}
}

// 場面 ⑤：絵文字は 1 文字。50 個は通り、51 個は断る。つながった絵文字も 1 文字。
func TestCreateCountsEmojiAsOne(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	uid := newUser(t, pool)
	family := r(0x1F468) + r(0x200D) + r(0x1F469) + r(0x200D) + r(0x1F467) + r(0x200D) + r(0x1F466)

	// 通る。
	for name, in := range map[string]string{
		"絵文字 50 個":            strings.Repeat(r(0x1F600), 50),
		"家族の絵文字 1 つ + a が 49": family + strings.Repeat("a", 49),
		"家族の絵文字だけ":            family,
	} {
		if _, err := svc.Create(ctx, uid, in, newKey(t)); err != nil {
			t.Errorf("%s: 断られました: %v", name, err)
		}
	}
	// 断る。
	for name, in := range map[string]string{
		"絵文字 51 個":            strings.Repeat(r(0x1F600), 51),
		"家族の絵文字 1 つ + a が 50": family + strings.Repeat("a", 50),
	} {
		before := ownedWorkspaces(t, pool, uid)
		_, err := svc.Create(ctx, uid, in, newKey(t))
		if err == nil {
			t.Errorf("%s: 通ってしまいました", name)
			continue
		}
		wantValidation(t, err, wantMsgTooLong)
		if after := ownedWorkspaces(t, pool, uid); after != before {
			t.Errorf("%s: 断ったのに行が増えました", name)
		}
	}
}

// 場面 ⑤：名前が同じでも、「もう 1 つ作る」なら 2 つ作れる（聞く・聞かないの表は、httpapi の create_duplicate_test.go）。
func TestCreateSameNameTwice(t *testing.T) {
	svc, pool := newTestService(t)
	uid := newUser(t, pool)
	a := mustCreate(t, svc, uid, "同じ名前")
	b := mustCreate(t, svc, uid, "同じ名前")
	if a.Workspace.ID == b.Workspace.ID {
		t.Error("同じ番号が返りました")
	}
	if n := ownedWorkspaces(t, pool, uid); n != 2 {
		t.Errorf("workspaces = %d、ほしいのは 2", n)
	}
}

// 場面 ⑥：名前が決まりに合わないときの文。断ったときは DB に 1 行も増えない。
func TestCreateRejectsBadNames(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	uid := newUser(t, pool)

	heavy := r(0x1F469) + r(0x1F3FD) + r(0x200D) + r(0x2764) + r(0xFE0F) + r(0x200D) + r(0x1F48B) + r(0x200D) + r(0x1F468) + r(0x1F3FC)
	tests := []struct {
		name string
		in   string
		want string
	}{
		{"空", "", wantMsgEmpty},
		{"半角の空白だけ", "     ", wantMsgEmpty},
		{"全角の空白だけ", r(0x3000) + r(0x3000), wantMsgEmpty},
		{"重ねる印だけ（見える文字がない）", r(0x0301), wantMsgEmpty},
		{"51 文字", strings.Repeat("あ", 51), wantMsgTooLong},
		{"200 文字", strings.Repeat("a", 200), wantMsgTooLong},
		{"改行入り", "あ\nい", wantMsgControl},
		{"改行（CR）入り", "あ\rい", wantMsgControl},
		{"幅のない空白だけ", r(0x200B), wantMsgControl},
		{"幅のない空白が途中にある", "あ" + r(0x200B) + "い", wantMsgControl},
		{"向きを変える文字", "あい" + r(0x202E), wantMsgControl},
		{"ハングルのうめ草", "あ" + r(0x3164), wantMsgControl},
		{"50 文字以内で 1,024 バイトをこえる", strings.Repeat(heavy, 30), wantMsgTooBig},
		{"重ねる印が 9 つ", "x" + strings.Repeat(r(0x0301), 9), wantMsgMarks},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w0, m0, c0, cm0 := rowsOf(t, pool, uid)
			_, err := svc.Create(ctx, uid, tt.in, newKey(t))
			if err == nil {
				t.Fatal("通ってしまいました")
			}
			wantValidation(t, err, tt.want)
			w1, m1, c1, cm1 := rowsOf(t, pool, uid)
			if w0 != w1 || m0 != m1 || c0 != c1 || cm0 != cm1 {
				t.Errorf("断ったのに行が増えました: (%d,%d,%d,%d) → (%d,%d,%d,%d)", w0, m0, c0, cm0, w1, m1, c1, cm1)
			}
		})
	}
}

// 合言葉の形が違うと断る。名前より先に確かめる。
func TestCreateBadClientKey(t *testing.T) {
	svc, pool := newTestService(t)
	uid := newUser(t, pool)
	keys := map[string]string{
		"空":      "",
		"15 文字":  strings.Repeat("a", 15),
		"65 文字":  strings.Repeat("a", 65),
		"空白入り":   strings.Repeat("a", 15) + " ",
		"記号入り":   strings.Repeat("a", 15) + "!",
		"日本語":    strings.Repeat("あ", 16),
		"末尾に改行":  strings.Repeat("a", 16) + "\n",
		"全角の英数字": strings.Repeat(r(0xFF21), 16),
	}
	for label, key := range keys {
		// 名前も空だが、合言葉のエラーが先。
		for _, name := range []string{"よい名前", ""} {
			_, err := svc.Create(context.Background(), uid, name, key)
			if !errors.Is(err, ErrBadClientKey) {
				t.Errorf("%s（名前 %q）: err = %v、ほしいのは ErrBadClientKey", label, name, err)
			}
		}
	}
	if n := ownedWorkspaces(t, pool, uid); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	// 境目の 16 文字・64 文字は通る。
	for _, key := range []string{strings.Repeat("a", 16), strings.Repeat("A", 8) + strings.Repeat("-", 28) + strings.Repeat("_", 28)} {
		k := key
		// ほかのテストと重ならないよう、人ごとに別のユーザーで確かめる。
		u := newUser(t, pool)
		if _, err := svc.Create(context.Background(), u, "名前", k); err != nil {
			t.Errorf("%d 文字の合言葉が断られました: %v", len(k), err)
		}
	}
}

// 場面 ⑦：入っていない人・ない番号 → ErrNotFound。
func TestGetNotFound(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	a, b := newUser(t, pool), newUser(t, pool)
	c := mustCreate(t, svc, a, "Aのもの")

	for label, tc := range map[string]struct{ user, ws int64 }{
		"入っていない人":   {b, c.Workspace.ID},
		"ない番号":      {a, 1 << 60},
		"番号 0":      {a, 0},
		"マイナスの番号":   {a, -1},
		"ない人で、ない番号": {1 << 60, 1 << 60},
	} {
		if _, err := svc.Get(ctx, tc.user, tc.ws); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s: err = %v、ほしいのは ErrNotFound", label, err)
		}
	}
	if _, err := svc.Get(ctx, a, c.Workspace.ID); err != nil {
		t.Errorf("入っている人が開けません: %v", err)
	}
}

// 場面 ⑩：同じ合言葉を 2 回送ると、1 つだけ。2 回目は前のものを返す（名前が違っても前の名前）。
func TestCreateReplay(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	uid := newUser(t, pool)
	key := newKey(t)

	first, err := svc.Create(ctx, uid, "最初の名前", key)
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.Create(ctx, uid, "あとの名前", key)
	if err != nil {
		t.Fatal(err)
	}
	if !second.Replayed || first.Replayed {
		t.Errorf("Replayed = %v / %v、ほしいのは false / true", first.Replayed, second.Replayed)
	}
	if second.Workspace.ID != first.Workspace.ID || second.GeneralConversationID != first.GeneralConversationID {
		t.Errorf("番号が違う: %+v / %+v", first, second)
	}
	if second.Workspace.Name != "最初の名前" {
		t.Errorf("2 回目の名前 = %q、前の名前のはず", second.Workspace.Name)
	}
	w, m, c, cm := rowsOf(t, pool, uid)
	if w != 1 || m != 1 || c != 1 || cm != 1 {
		t.Errorf("行の数 = (%d,%d,%d,%d)、ほしいのは全部 1", w, m, c, cm)
	}
}

// 人の分け：別の人が同じ合言葉を送っても、その人のものが新しくできる。A のものは返らない。
func TestCreateSameKeyDifferentUsers(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	a, b := newUser(t, pool), newUser(t, pool)
	key := newKey(t)

	ca, err := svc.Create(ctx, a, "Aの", key)
	if err != nil {
		t.Fatal(err)
	}
	cb, err := svc.Create(ctx, b, "Bの", key)
	if err != nil {
		t.Fatal(err)
	}
	if cb.Replayed || cb.Workspace.ID == ca.Workspace.ID || cb.Workspace.Name != "Bの" {
		t.Errorf("B のものが新しくできていません: a=%+v b=%+v", ca, cb)
	}
	if ownedWorkspaces(t, pool, a) != 1 || ownedWorkspaces(t, pool, b) != 1 {
		t.Error("それぞれ 1 つずつのはず")
	}
	// A のものは B の List に出ず、B は A のものを Get できない。
	list, err := svc.List(ctx, b)
	if err != nil || len(list) != 1 || list[0].ID != cb.Workspace.ID {
		t.Errorf("B の List = %+v, %v", list, err)
	}
	if _, err := svc.Get(ctx, b, ca.Workspace.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("B が A のものを開けました: err = %v", err)
	}
	listA, _ := svc.List(ctx, a)
	if len(listA) != 1 || listA[0].ID != ca.Workspace.ID {
		t.Errorf("A の List = %+v", listA)
	}
}

// 場面 ⑪(a)：同じ人が同じ合言葉で同時に 8 本 → できるのは 1 つ。8 本とも同じ番号。
func TestCreateConcurrentSameKey(t *testing.T) {
	svc, pool := newTestService(t)
	uid := newUser(t, pool)
	key := newKey(t)

	const n = 8
	results := make([]Created, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = svc.Create(context.Background(), uid, "同時", key)
		}()
	}
	wg.Wait()

	fresh := 0
	for i := range n {
		if errs[i] != nil {
			t.Errorf("%d 本目が失敗: %v", i, errs[i])
			continue
		}
		if results[i].Workspace.ID != results[0].Workspace.ID || results[i].GeneralConversationID != results[0].GeneralConversationID {
			t.Errorf("%d 本目の番号が違う: %+v / %+v", i, results[i], results[0])
		}
		if !results[i].Replayed {
			fresh++
		}
	}
	if fresh != 1 {
		t.Errorf("新しく作った（Replayed が false の）数 = %d、ほしいのは 1", fresh)
	}
	// 返事ではなく、DB の行で確かめる。
	w, m, c, cm := rowsOf(t, pool, uid)
	if w != 1 || m != 1 || c != 1 || cm != 1 {
		t.Errorf("DB の行 = (workspaces %d, members %d, conversations %d, conversation_members %d)、ほしいのは全部 1", w, m, c, cm)
	}
	if g := count(t, pool, `SELECT count(*) FROM conversations c JOIN workspaces w ON w.id = c.workspace_id
		WHERE w.created_by = $1 AND c.is_general`, uid); g != 1 {
		t.Errorf("general の数 = %d、ほしいのは 1", g)
	}
}

// 場面 ⑪(a) の続き：同じ合言葉の 2 本が本当に重なり、先の 1 本が途中で失敗して取り消されたとき、
// 待っていた 2 本目が、新しく 1 つだけ作る（先のものの「半分」を返したり、2 つ作ったりしない）。
// 上のテストは、8 本が速すぎて 1 本ずつ順に動いても通る。ここでは、重なっていることを DB で確かめてから進める。
func TestCreateConcurrentSameKeyFirstRollsBack(t *testing.T) {
	_, pool := newTestService(t)
	uid := newUser(t, pool)
	key := newKey(t)

	// 名前を付けたつなぎ（application_name）だけを使う Service を作る。
	// 鍵待ちを数えるとき、同じ DB を同時に使うほかのパッケージのテストの待ちを拾わないため。
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	app := "ws-lock-" + newID(t)
	cfg.ConnConfig.RuntimeParams["application_name"] = app
	sqlwatch.Attach(cfg) // テストが自分で作るつなぎにも、② の見張りを付ける（Q-273）
	db.UseLeaveGrace(cfg)
	named, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(named.Close)
	svc := NewService(named)

	errInjected := errors.New("わざと失敗")
	reached := make(chan struct{}) // 1 本目が、ワークスペースの行を入れ終わった合図
	release := make(chan struct{}) // 1 本目を失敗させてよい合図
	var calls sync.Mutex
	first := true
	svc.failAt = func(step string) error {
		calls.Lock()
		isFirst := first && step == "workspace"
		if isFirst {
			first = false
		}
		calls.Unlock()
		if !isFirst {
			return nil
		}
		// 1 本目だけ：行を入れたまま（確定せずに）待ち、合図が来たら失敗する。
		close(reached)
		<-release
		return errInjected
	}

	var wg sync.WaitGroup
	var firstErr, secondErr error
	var second Created
	// 落とす前に、止めていた流れが終わるのを待つ。そこで固まると、落とす理由の文が出ないまま 10 分止まるので、testwait の見切りで止める。
	failAfterRelease := func(msg string) {
		t.Helper()
		close(release)
		finished := make(chan struct{})
		go func() {
			wg.Wait()
			close(finished)
		}()
		select {
		case <-finished:
		case <-testwait.After():
			msg += "（止めていた流れも、放したあと見切り（合否ではない）まで終わりません）"
		}
		t.Fatal(msg)
	}
	firstDone := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer close(firstDone)
		_, firstErr = svc.Create(context.Background(), uid, "先", key)
	}()
	// 1 本目が行を入れ終わるのを待つ。その手前で終わったら（DB につなげないなど）合図は来ないので、
	// 待ち続けずに理由を出して落とす（PC が重いときに、何も言わずに 10 分止まりうる）。
	select {
	case <-reached:
	case <-firstDone:
		t.Fatalf("1 本目が、行を入れる前に終わりました: %v", firstErr)
	case <-testwait.After():
		failAfterRelease("1 本目が見切り（合否ではない）まで、行を入れ終わりません")
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		second, secondErr = svc.Create(context.Background(), uid, "あと", key)
	}()

	// 2 本目が、作る人の行の鍵（1 本目が持っている）を待っていることを、DB の中の様子で確かめる。
	deadline := time.Now().Add(testwait.GiveUp)
	for {
		waiting := count(t, pool, `SELECT count(*) FROM pg_stat_activity
			WHERE application_name = $1 AND wait_event_type = 'Lock' AND query LIKE '%FROM users WHERE id = $1 FOR NO KEY UPDATE%'`, app)
		if waiting >= 1 {
			break
		}
		if time.Now().After(deadline) {
			failAfterRelease("2 本目が、1 本目を待つ状態になりませんでした")
		}
		time.Sleep(20 * time.Millisecond)
	}

	close(release)
	wg.Wait()

	if !errors.Is(firstErr, errInjected) {
		t.Errorf("1 本目のエラー = %v、ほしいのは、わざと入れた失敗", firstErr)
	}
	if secondErr != nil {
		t.Fatalf("2 本目が失敗: %v", secondErr)
	}
	if second.Replayed {
		t.Error("2 本目が Replayed = true。先のものは取り消されたので、新しく作るはず")
	}
	if second.Workspace.Name != "あと" {
		t.Errorf("2 本目の名前 = %q、ほしいのは「あと」（取り消された 1 本目の名前が残っていない）", second.Workspace.Name)
	}
	w, m, c, cm := rowsOf(t, pool, uid)
	if w != 1 || m != 1 || c != 1 || cm != 1 {
		t.Errorf("DB の行 = (workspaces %d, members %d, conversations %d, conversation_members %d)、ほしいのは全部 1", w, m, c, cm)
	}
}

// 場面 ⑪(b)：同じ人が違う合言葉で「もう 1 つ作る」を同時に 8 本 → 8 つできる。どれにも general が 1 つずつ、オーナーが入っている。
func TestCreateConcurrentDifferentKeys(t *testing.T) {
	svc, pool := newTestService(t)
	uid := newUser(t, pool)

	const n = 8
	results := make([]Created, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = svc.CreateAfter(context.Background(), uid, "同時", newKey(t), another)
		}()
	}
	wg.Wait()

	ids := map[int64]bool{}
	for i := range n {
		if errs[i] != nil {
			t.Errorf("%d 本目が失敗: %v", i, errs[i])
			continue
		}
		ids[results[i].Workspace.ID] = true
	}
	if len(ids) != n {
		t.Errorf("返った番号の種類 = %d、ほしいのは %d", len(ids), n)
	}
	w, m, c, cm := rowsOf(t, pool, uid)
	if w != n || m != n || c != n || cm != n {
		t.Errorf("DB の行 = (workspaces %d, members %d, conversations %d, conversation_members %d)、ほしいのは全部 %d", w, m, c, cm, n)
	}
	// どのワークスペースにも、general が 1 つ・オーナーのメンバー行・general へのメンバー行がある。
	rows, err := pool.Query(context.Background(), `SELECT id FROM workspaces WHERE created_by = $1`, uid)
	if err != nil {
		t.Fatal(err)
	}
	var wsIDs []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		wsIDs = append(wsIDs, id)
	}
	rows.Close()
	for _, id := range wsIDs {
		if g := count(t, pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND is_general`, id); g != 1 {
			t.Errorf("ワークスペース %d の general = %d", id, g)
		}
		if o := count(t, pool, `SELECT count(*) FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = w.owner_id AND m.status = 'active' WHERE w.id = $1 AND w.owner_id = $2`, id, uid); o != 1 {
			t.Errorf("ワークスペース %d のオーナーが入っていません", id)
		}
		if g := count(t, pool, `SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id WHERE c.workspace_id = $1 AND c.is_general AND cm.user_id = $2`, id, uid); g != 1 {
			t.Errorf("ワークスペース %d の general にオーナーが入っていません", id)
		}
	}
}

// 場面 ⑫：作る途中のどの段で失敗しても、その人の行が 1 つも残らない。そのあと同じ合言葉で、普通に作れる。
func TestCreateRollsBackAtEveryStep(t *testing.T) {
	boom := errors.New("わざとの失敗")
	for _, step := range []string{"workspace", "member", "conversation", "conversation_member"} {
		t.Run(step, func(t *testing.T) {
			svc, pool := newTestService(t)
			ctx := context.Background()
			uid := newUser(t, pool)
			key := newKey(t)

			called := false
			svc.failAt = func(s string) error {
				if s == step {
					called = true
					return boom
				}
				return nil
			}
			_, err := svc.Create(ctx, uid, "途中で失敗", key)
			if !errors.Is(err, boom) {
				t.Fatalf("err = %v、わざとの失敗が返るはず", err)
			}
			if !called {
				t.Errorf("段 %q で呼ばれませんでした", step)
			}
			w, m, c, cm := rowsOf(t, pool, uid)
			if w != 0 || m != 0 || c != 0 || cm != 0 {
				t.Errorf("行が残っています: (workspaces %d, members %d, conversations %d, conversation_members %d)", w, m, c, cm)
			}
			if list, err := svc.List(ctx, uid); err != nil || len(list) != 0 {
				t.Errorf("List = %+v, %v", list, err)
			}

			// 失敗をやめて、同じ合言葉でもう一度。
			svc.failAt = nil
			again, err := svc.Create(ctx, uid, "やり直し", key)
			if err != nil {
				t.Fatalf("やり直しが失敗: %v", err)
			}
			if again.Replayed {
				t.Error("やり直しの Replayed が true（前のものは残っていないはず）")
			}
			w, m, c, cm = rowsOf(t, pool, uid)
			if w != 1 || m != 1 || c != 1 || cm != 1 {
				t.Errorf("やり直しのあとの行 = (%d,%d,%d,%d)、全部 1 のはず", w, m, c, cm)
			}
		})
	}
}

// 場面 ⑲：やめた・キックされたワークスペースは、List に出ず、Get は ErrLeft・ErrKicked
// （かたまり 17 の Q-85 で、ErrNotFound から変えた。自分のことなので、分けて返す）。
func TestLeftAndKickedAreHidden(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	wantErr := map[string]error{"left": ErrLeft, "kicked": ErrKicked}
	for _, status := range []string{"left", "kicked"} {
		t.Run(status, func(t *testing.T) {
			uid := newUser(t, pool)
			stay := mustCreate(t, svc, uid, "のこる")
			gone := mustCreate(t, svc, uid, "やめる")
			if _, err := pool.Exec(ctx, `UPDATE workspace_members SET status = $1 WHERE workspace_id = $2 AND user_id = $3`,
				status, gone.Workspace.ID, uid); err != nil {
				t.Fatal(err)
			}
			list, err := svc.List(ctx, uid)
			if err != nil {
				t.Fatal(err)
			}
			if len(list) != 1 || list[0].ID != stay.Workspace.ID {
				t.Errorf("List = %+v、残るだけのはず", list)
			}
			if _, err := svc.Get(ctx, uid, gone.Workspace.ID); !errors.Is(err, wantErr[status]) {
				t.Errorf("Get: err = %v、ほしいのは %v", err, wantErr[status])
			}
			if _, err := svc.Get(ctx, uid, stay.Workspace.ID); err != nil {
				t.Errorf("残るほうが開けません: %v", err)
			}
		})
	}
}

// 場面 ⑲：List は joined_at の古い順（id の順ではない）。入っていない人は長さ 0。
func TestListOrderedByJoinedAt(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	uid := newUser(t, pool)

	if list, err := svc.List(ctx, uid); err != nil || list == nil || len(list) != 0 {
		t.Errorf("0 個のときの List = %#v, %v（長さ 0 の空の並びのはず）", list, err)
	}

	first := mustCreate(t, svc, uid, "1つめ")
	second := mustCreate(t, svc, uid, "2つめ")
	third := mustCreate(t, svc, uid, "3つめ")
	list, err := svc.List(ctx, uid)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 3 || list[0].ID != first.Workspace.ID || list[1].ID != second.Workspace.ID || list[2].ID != third.Workspace.ID {
		t.Fatalf("入った順 = %+v", list)
	}

	// 3 つめを、一番前に入ったことにする。id の順なら 1 つめが先頭のまま。
	if _, err := pool.Exec(ctx, `UPDATE workspace_members SET joined_at = now() - interval '2 days' WHERE workspace_id = $1 AND user_id = $2`,
		third.Workspace.ID, uid); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE workspace_members SET joined_at = now() - interval '1 day' WHERE workspace_id = $1 AND user_id = $2`,
		second.Workspace.ID, uid); err != nil {
		t.Fatal(err)
	}
	list, err = svc.List(ctx, uid)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 3 || list[0].ID != third.Workspace.ID || list[1].ID != second.Workspace.ID || list[2].ID != first.Workspace.ID {
		t.Errorf("joined_at の古い順になっていません: %+v（ほしいのは %d, %d, %d）", list, third.Workspace.ID, second.Workspace.ID, first.Workspace.ID)
	}

	// 同じ時刻なら、id の小さい順。
	if _, err := pool.Exec(ctx, `UPDATE workspace_members SET joined_at = '2020-01-01 00:00:00+00' WHERE user_id = $1`, uid); err != nil {
		t.Fatal(err)
	}
	list, err = svc.List(ctx, uid)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 3 || list[0].ID != first.Workspace.ID || list[1].ID != second.Workspace.ID || list[2].ID != third.Workspace.ID {
		t.Errorf("同じ時刻のとき id の小さい順になっていません: %+v", list)
	}
}

// Get の会話：入っているチャンネルと、入っていないパブリックチャンネル。オーナーには、入っていないプライベートも。
// 全員のチャンネルが先頭、あとは名前の順。細かい見え方は、下の TestGetConversationsVisibility で確かめる。
func TestGetConversations(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	uid := newUser(t, pool)
	c := mustCreate(t, svc, uid, "会話のテスト")

	addChannel := func(name string, private, member bool) int64 {
		var id int64
		if err := pool.QueryRow(ctx,
			`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', $2, $3) RETURNING id`,
			c.Workspace.ID, name, private).Scan(&id); err != nil {
			t.Fatal(err)
		}
		if member {
			if _, err := pool.Exec(ctx, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, id, uid); err != nil {
				t.Fatal(err)
			}
		}
		return id
	}
	zzz := addChannel("zzz", false, true)
	bbb := addChannel("bbb", true, true)
	aaa := addChannel("aaa", false, false) // 入っていないパブリック：出る（Joined が false）
	ccc := addChannel("ccc", true, false)  // 入っていないプライベート：オーナーにだけ出る

	// オーナー：全部見える。
	d, err := svc.Get(ctx, uid, c.Workspace.ID)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs := []int64{c.GeneralConversationID, aaa, bbb, ccc, zzz}
	wantJoined := []bool{true, false, true, false, true}
	if len(d.Conversations) != len(wantIDs) {
		t.Fatalf("オーナーの会話 = %+v、5 つのはず", d.Conversations)
	}
	for i := range wantIDs {
		if d.Conversations[i].ID != wantIDs[i] || d.Conversations[i].Joined != wantJoined[i] {
			t.Errorf("オーナーの %d 番目 = %+v、ほしいのは ID %d・Joined %v（general・aaa・bbb・ccc・zzz の順）",
				i, d.Conversations[i], wantIDs[i], wantJoined[i])
		}
	}
	if !d.Conversations[0].IsGeneral || d.Conversations[1].IsGeneral || !d.Conversations[2].IsPrivate {
		t.Errorf("印が違う: %+v", d.Conversations)
	}
	if !d.IsOwner || d.ChannelCount != 5 {
		t.Errorf("オーナー: IsOwner = %v, ChannelCount = %d、ほしいのは true・5", d.IsOwner, d.ChannelCount)
	}
	if d.Conversations[0].MemberCount != 1 || d.Conversations[1].MemberCount != 0 {
		t.Errorf("人数が違う: %+v", d.Conversations)
	}

	// オーナーでないメンバー：入っていないプライベート（bbb・ccc）は見えない。数は返さない。
	member := newUser(t, pool)
	if _, err := pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`,
		c.Workspace.ID, member); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`,
		c.GeneralConversationID, member); err != nil {
		t.Fatal(err)
	}
	d, err = svc.Get(ctx, member, c.Workspace.ID)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs = []int64{c.GeneralConversationID, aaa, zzz}
	wantJoined = []bool{true, false, false}
	if len(d.Conversations) != len(wantIDs) {
		t.Fatalf("メンバーの会話 = %+v、3 つのはず（general・aaa・zzz）", d.Conversations)
	}
	for i := range wantIDs {
		if d.Conversations[i].ID != wantIDs[i] || d.Conversations[i].Joined != wantJoined[i] {
			t.Errorf("メンバーの %d 番目 = %+v、ほしいのは ID %d・Joined %v", i, d.Conversations[i], wantIDs[i], wantJoined[i])
		}
	}
	if d.IsOwner || d.ChannelCount != 0 {
		t.Errorf("メンバー: IsOwner = %v, ChannelCount = %d、ほしいのは false・0", d.IsOwner, d.ChannelCount)
	}
	if d.Conversations[0].MemberCount != 2 {
		t.Errorf("general の人数 = %d、ほしいのは 2", d.Conversations[0].MemberCount)
	}

	// 削除されたチャンネルは、誰にも出ない。
	if _, err := pool.Exec(ctx, `UPDATE conversations SET deleted_at = now() WHERE id = $1`, aaa); err != nil {
		t.Fatal(err)
	}
	d, err = svc.Get(ctx, uid, c.Workspace.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Conversations) != 4 || d.ChannelCount != 4 {
		t.Errorf("削除のあと: 会話 %d 個・ChannelCount %d、ほしいのは 4・4", len(d.Conversations), d.ChannelCount)
	}
}

// ErrClientKeyUsed：前に作ったものに、もう入っていない人が同じ合言葉を送ると断る。
func TestCreateClientKeyUsed(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	for _, status := range []string{"left", "kicked"} {
		t.Run(status, func(t *testing.T) {
			uid := newUser(t, pool)
			key := newKey(t)
			first, err := svc.Create(ctx, uid, "前のもの", key)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `UPDATE workspace_members SET status = $1 WHERE workspace_id = $2 AND user_id = $3`,
				status, first.Workspace.ID, uid); err != nil {
				t.Fatal(err)
			}
			_, err = svc.Create(ctx, uid, "あとのもの", key)
			if !errors.Is(err, ErrClientKeyUsed) {
				t.Errorf("err = %v、ほしいのは ErrClientKeyUsed", err)
			}
			if n := ownedWorkspaces(t, pool, uid); n != 1 {
				t.Errorf("workspaces = %d、増えていないはず（1）", n)
			}
		})
	}
}

// DB の決まり（D-03）：プログラムを通さず SQL で直接入れても、DB が断る。
func TestDBConstraints(t *testing.T) {
	svc, pool := newTestService(t)
	ctx := context.Background()
	u1, u2 := newUser(t, pool), newUser(t, pool)
	if u1 > u2 {
		u1, u2 = u2, u1 // DM の 2 人は、小さい番号が a
	}
	key := newKey(t)
	c, err := svc.Create(ctx, u1, "決まりのテスト", key)
	if err != nil {
		t.Fatal(err)
	}
	ws := c.Workspace.ID

	unique := "23505"
	check := "23514"
	tests := []struct {
		name string
		sql  string
		args []any
		code string
	}{
		{"同じワークスペースに is_general が 2 つ",
			`INSERT INTO conversations (workspace_id, kind, name, is_private, is_general) VALUES ($1, 'channel', 'second-general', false, true)`,
			[]any{ws}, unique},
		{"同じ人が同じワークスペースに 2 回入る",
			`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`,
			[]any{ws, u1}, unique},
		{"同じ created_by・client_key が 2 つ",
			`INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ('別', $1, $1, $2)`,
			[]any{u1, key}, unique},
		{"channel なのに name が空",
			`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', '', false)`,
			[]any{ws}, check},
		{"channel なのに name がない",
			`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', NULL, false)`,
			[]any{ws}, check},
		{"dm なのに name がある",
			`INSERT INTO conversations (workspace_id, kind, name, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', 'dm-name', true, $2, $3)`,
			[]any{ws, u1, u2}, check},
		{"status に決めていない文字",
			`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'banned')`,
			[]any{ws, u2}, check},
		{"同じ会話に同じ人が 2 回入る",
			`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`,
			[]any{c.GeneralConversationID, u1}, unique},
		{"client_key の形が違う",
			`INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ('別', $1, $1, 'short')`,
			[]any{u1}, check},
		{"ワークスペースの名前が空",
			`INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ('', $1, $1, $2)`,
			[]any{u1, newKey(t)}, check},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := pool.Exec(ctx, tt.sql, tt.args...)
			var pgErr *pgconn.PgError
			if !errors.As(err, &pgErr) {
				t.Fatalf("DB が断りませんでした: err = %v", err)
			}
			if pgErr.Code != tt.code {
				t.Errorf("DB のエラー番号 = %s（%s）、ほしいのは %s", pgErr.Code, pgErr.Message, tt.code)
			}
		})
	}
	// 断られたあとも、行は増えていない。
	if n := count(t, pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1`, ws); n != 1 {
		t.Errorf("conversations = %d、1 のまま", n)
	}
}
