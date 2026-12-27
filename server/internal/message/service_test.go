package message

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net/url"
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

// テストの決まり：
//   - ほかのパッケージのテストと同じ DB を同時に使うので、表を空にしない（TRUNCATE・条件なしの DELETE をしない）。
//   - テストごとに、重ならないユーザー・ワークスペース・会話を作り、数えるときは「その会話の行」だけを数える。
//   - 見えない文字・NUL・壊れた文字は、番号や \x の書き方から作る（ソースに直接書かない）。

// 画面に出す文（機能定義書 F-11 の「できないとき（入力）」）。
const (
	wantMsgEmpty   = "メッセージを入れてください"
	wantMsgTooLong = "メッセージは 4,000 文字までにしてください"
	wantMsgTooBig  = "メッセージのデータが大きすぎます。絵文字や記号を減らしてください"
	wantMsgBadChar = "メッセージに、使えない文字が入っています"
)

func tChar(code rune) string { return string(code) }

// another は、「少し前に作ったもの」を見たうえで、もう 1 つ作る形（どの番号より大きいので、断られない）。
// 同じ人で続けて作るテストの用意に使う（L-105・Q-695）。
const another = math.MaxInt64

// tKey は、テストごとに別の合言葉を作る（16〜64 文字の決まりに合う）。
// goroutine の中からも呼ぶので、t を受け取らず、失敗したら panic にする。
func tKey() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return "k" + hex.EncodeToString(b)
}

// tLoginID は、ほかのテストと重ならない login_id を作る。
func tLoginID(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return "m" + hex.EncodeToString(b)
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

// tOpenAlone は、tOpen と同じものを、自分だけの表（専用のスキーマ）につないで返す。
// ほかのテストと番号（会話の id など）を取り合わないので、「次に作られる番号」がいつも分かる。
// name は、使うテストごとにちがう英小文字の名前（同じ名前で同時に使わない）。
func tOpenAlone(t *testing.T, name string) (*Service, *workspace.Service, *pgxpool.Pool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()

	// 拡張（pg_trgm）を先に public に置く（専用のスキーマに入ると、片づけで一緒に消える）。
	_, _, admin := tOpen(t)
	schema := pgx.Identifier{"alone_" + name + "_test"}.Sanitize()
	drop := func() {
		// 途中で止まった前の回の残りも、ここで消える。
		if _, err := admin.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+schema+" CASCADE"); err != nil {
			t.Errorf("専用のスキーマを消せません: %v", err)
		}
	}
	drop()
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(drop)

	u, err := url.Parse(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Set("search_path", schema+",public")
	u.RawQuery = q.Encode()
	pool, err := db.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	return NewService(pool), workspace.NewService(pool), pool
}

// tNextConversationID は、次に作られる会話の番号を返す。tOpenAlone の束でだけ使う（ほかでは、ほかのテストに先に取られる）。
func tNextConversationID(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(context.Background(),
		`SELECT COALESCE(pg_sequence_last_value(pg_get_serial_sequence('conversations', 'id')::regclass), 0) + 1`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func tCount(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// tNewUser は、ユーザーを直接 DB に入れて、その番号を返す。表示名は「太郎」。
func tNewUser(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	var id int64
	err := pool.QueryRow(context.Background(),
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'dummy-hash', '太郎') RETURNING id`,
		tLoginID(t)).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// tChat は、テスト用に作った「ワークスペース 1 つと、その general 1 つ、オーナー 1 人」。
type tChat struct {
	ownerID int64
	wsID    int64
	convID  int64
}

func tNewChat(t *testing.T, ws *workspace.Service, pool *pgxpool.Pool) tChat {
	t.Helper()
	owner := tNewUser(t, pool)
	c, err := ws.CreateAfter(context.Background(), owner, "メッセージのテスト", tKey(), another)
	if err != nil {
		t.Fatal(err)
	}
	// このファイルのテストは、「会話に入っている人だけが読める・書ける」を確かめる。
	// パブリックチャンネルは、入っていないメンバーにも読める（F-22）ので、会話をプライベートチャンネルに変えておく。
	// パブリックチャンネルの読める・書けるは、public_test.go で確かめる。
	if _, err := pool.Exec(context.Background(),
		`UPDATE conversations SET is_private = true, is_general = false WHERE id = $1`, c.GeneralConversationID); err != nil {
		t.Fatal(err)
	}
	return tChat{ownerID: owner, wsID: c.Workspace.ID, convID: c.GeneralConversationID}
}

// tJoinWorkspace は、その人をワークスペースのメンバー（active）にする（招待はまだないので、直接入れる）。
func tJoinWorkspace(t *testing.T, pool *pgxpool.Pool, wsID, userID int64) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, wsID, userID); err != nil {
		t.Fatal(err)
	}
}

func tJoinConversation(t *testing.T, pool *pgxpool.Pool, convID, userID int64) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, convID, userID); err != nil {
		t.Fatal(err)
	}
}

// tAddMember は、新しい人を、ワークスペースと general の両方に入れて、その番号を返す。
func tAddMember(t *testing.T, pool *pgxpool.Pool, c tChat) int64 {
	t.Helper()
	u := tNewUser(t, pool)
	tJoinWorkspace(t, pool, c.wsID, u)
	tJoinConversation(t, pool, c.convID, u)
	return u
}

// tAddChannel は、ワークスペースに新しいチャンネルを作る（誰も入っていない）。
func tAddChannel(t *testing.T, pool *pgxpool.Pool, wsID int64) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', $2, true) RETURNING id`,
		wsID, "c"+tKey()[:12]).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func tMsgCount(t *testing.T, pool *pgxpool.Pool, convID int64) int {
	t.Helper()
	return tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, convID)
}

func tLastSeq(t *testing.T, pool *pgxpool.Pool, convID int64) int64 {
	t.Helper()
	var n int64
	if err := pool.QueryRow(context.Background(), `SELECT last_seq FROM conversations WHERE id = $1`, convID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// tSend は、送って、新しく入ったことまで確かめて返す。
func tSend(t *testing.T, svc *Service, c tChat, userID int64, body string) Message {
	t.Helper()
	sent, err := svc.Send(context.Background(), userID, c.wsID, c.convID, body, tKey())
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	if sent.Replayed {
		t.Fatal("新しい合言葉なのに Replayed が true")
	}
	return sent.Message
}

func tSendMany(t *testing.T, svc *Service, c tChat, n int) {
	t.Helper()
	for i := 1; i <= n; i++ {
		m := tSend(t, svc, c, c.ownerID, "m"+strconv.Itoa(i))
		if m.Seq != int64(i) {
			t.Fatalf("%d 件目の seq = %d", i, m.Seq)
		}
	}
}

// tWantRange は、messages が seq の from〜to（両端を含む）を、小さい順に 1 つずつ並べたものかを確かめる。
// from > to のときは「0 件」を意味する。
func tWantRange(t *testing.T, label string, got []Message, from, to int64) {
	t.Helper()
	want := int64(0)
	if to >= from {
		want = to - from + 1
	}
	if int64(len(got)) != want {
		t.Errorf("%s: 件数 = %d、ほしいのは %d（seq %d〜%d）", label, len(got), want, from, to)
		return
	}
	for i, m := range got {
		if m.Seq != from+int64(i) {
			t.Errorf("%s: %d 番目の seq = %d、ほしいのは %d（小さい順に、飛ばさず）", label, i, m.Seq, from+int64(i))
			return
		}
	}
}

func tWantValidation(t *testing.T, err error, wantMsg string) {
	t.Helper()
	var verr *ValidationError
	if !errors.As(err, &verr) {
		t.Fatalf("*ValidationError ではありません: err = %v", err)
	}
	if got := verr.Fields[FieldBody]; got != wantMsg {
		t.Errorf("body の文 = %q、ほしいのは %q", got, wantMsg)
	}
	if len(verr.Fields) != 1 {
		t.Errorf("Fields = %v、body だけのはず", verr.Fields)
	}
}

// 送ると、seq が 1 から順に付く。読むと古い順。DB の last_seq も進む。
func TestSendAssignsSeqInOrder(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	other := tAddMember(t, pool, c)

	a := tSend(t, svc, c, c.ownerID, "最初")
	b := tSend(t, svc, c, other, "2 番目")
	d := tSend(t, svc, c, c.ownerID, "3 番目")
	if a.Seq != 1 || b.Seq != 2 || d.Seq != 3 {
		t.Errorf("seq = %d, %d, %d、ほしいのは 1, 2, 3", a.Seq, b.Seq, d.Seq)
	}
	if a.ID == 0 || a.ID == b.ID || b.ID == d.ID {
		t.Errorf("id が重なっている・0: %d %d %d", a.ID, b.ID, d.ID)
	}
	if a.UserID != c.ownerID || b.UserID != other {
		t.Errorf("書いた人 = %d, %d", a.UserID, b.UserID)
	}
	if a.Body != "最初" || a.UserDisplayName != "太郎" || a.CreatedAt.IsZero() {
		t.Errorf("返ったメッセージ = %+v", a)
	}
	if n := tLastSeq(t, pool, c.convID); n != 3 {
		t.Errorf("last_seq = %d、ほしいのは 3", n)
	}

	page, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "Latest", page.Messages, 1, 3)
	if page.HasOlder {
		t.Error("3 件しかないのに HasOlder が true")
	}
	if len(page.Messages) == 3 {
		for i, want := range []string{"最初", "2 番目", "3 番目"} {
			if page.Messages[i].Body != want {
				t.Errorf("%d 番目の本文 = %q、ほしいのは %q", i, page.Messages[i].Body, want)
			}
		}
		if page.Messages[1].UserID != other {
			t.Errorf("2 番目を書いた人 = %d、ほしいのは %d", page.Messages[1].UserID, other)
		}
	}
}

// 別の会話とは、seq が別々に 1 から始まる（通し番号は会話ごと）。
func TestSeqIsPerConversation(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)
	second := tAddChannel(t, pool, c.wsID)
	tJoinConversation(t, pool, second, c.ownerID)
	c2 := tChat{ownerID: c.ownerID, wsID: c.wsID, convID: second}

	tSend(t, svc, c, c.ownerID, "a")
	tSend(t, svc, c, c.ownerID, "b")
	m := tSend(t, svc, c2, c.ownerID, "c")
	if m.Seq != 1 {
		t.Errorf("別の会話の最初の seq = %d、ほしいのは 1", m.Seq)
	}
	if tLastSeq(t, pool, c.convID) != 2 || tLastSeq(t, pool, second) != 1 {
		t.Error("last_seq は会話ごとに数えるはず")
	}
}

// 表示名は、メッセージを送ったときのものではなく、今の users.display_name を返す（F-03・F-11）。
func TestDisplayNameIsCurrent(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)

	sent := tSend(t, svc, c, c.ownerID, "こんにちは")
	if sent.UserDisplayName != "太郎" {
		t.Errorf("送ったときの表示名 = %q", sent.UserDisplayName)
	}
	if _, err := pool.Exec(ctx, `UPDATE users SET display_name = '花子' WHERE id = $1`, c.ownerID); err != nil {
		t.Fatal(err)
	}
	page, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
	if err != nil || len(page.Messages) != 1 {
		t.Fatalf("Latest = %+v, %v", page, err)
	}
	if page.Messages[0].UserDisplayName != "花子" {
		t.Errorf("あとで変えた表示名 = %q、ほしいのは「花子」", page.Messages[0].UserDisplayName)
	}
	// 新しく送ったものにも、今の名前が付く。
	if m := tSend(t, svc, c, c.ownerID, "二つ目"); m.UserDisplayName != "花子" {
		t.Errorf("新しく送ったものの表示名 = %q", m.UserDisplayName)
	}
}

// 本文の直し方：前後の空白と改行は取る。中の改行・タブ・絵文字はそのまま。CRLF は LF にそろえる。
func TestSendNormalizesBody(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)

	tests := []struct {
		name string
		in   string
		want string
	}{
		{"前後の半角の空白", "  こんにちは  ", "こんにちは"},
		{"前後の改行", "\n\nこんにちは\n\n", "こんにちは"},
		{"前後の空白・タブ・改行の混ざり", " \t\n こんにちは \n\t ", "こんにちは"},
		{"前後の CRLF", "\r\nこんにちは\r\n", "こんにちは"},
		{"中の改行は残す", "1 行目\n2 行目", "1 行目\n2 行目"},
		{"中の空の行も残す", "a\n\n\nb", "a\n\n\nb"},
		{"中のタブは残す", "a\tb", "a\tb"},
		{"中の空白の並びは残す", "a   b", "a   b"},
		{"絵文字はそのまま", "こんにちは " + tChar(0x1F600) + tChar(0x1F44D), "こんにちは " + tChar(0x1F600) + tChar(0x1F44D)},
		{"CRLF は LF になる", "1 行目\r\n2 行目\r\n3 行目", "1 行目\n2 行目\n3 行目"},
		{"HTML のタグは書き換えない（表示のときに文字として出す）", "<b>a</b> & <script>", "<b>a</b> & <script>"},
		{"文字の形をそろえ直さない（か＋濁点は別々のまま）", tChar(0x304B) + tChar(0x3099), tChar(0x304B) + tChar(0x3099)},
		{"中の見えない文字もそのまま", "a" + tChar(0x200B) + "b", "a" + tChar(0x200B) + "b"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m := tSend(t, svc, c, c.ownerID, tt.in)
			if m.Body != tt.want {
				t.Errorf("返った本文 = %q、ほしいのは %q", m.Body, tt.want)
			}
			// 返事だけでなく、DB に入ったものも確かめる。
			var stored string
			if err := pool.QueryRow(context.Background(), `SELECT body FROM messages WHERE id = $1`, m.ID).Scan(&stored); err != nil {
				t.Fatal(err)
			}
			if stored != tt.want {
				t.Errorf("DB の本文 = %q（% x）、ほしいのは %q（% x）", stored, stored, tt.want, tt.want)
			}
		})
	}
}

// 並びと件数の決まり：新しい 50 件。50 件ちょうど・51 件・120 件で、件数と HasOlder を確かめる。
func TestLatestAndBeforePaging(t *testing.T) {
	ctx := context.Background()

	t.Run("0 件", func(t *testing.T) {
		svc, ws, pool := tOpen(t)
		c := tNewChat(t, ws, pool)
		page, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Messages) != 0 || page.HasOlder {
			t.Errorf("0 件のときの Latest = %+v", page)
		}
	})

	t.Run("50 件ちょうど：全部出て、HasOlder は false", func(t *testing.T) {
		svc, ws, pool := tOpen(t)
		c := tNewChat(t, ws, pool)
		tSendMany(t, svc, c, PageSize)
		page, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Latest", page.Messages, 1, 50)
		if page.HasOlder {
			t.Error("50 件ちょうどなのに HasOlder が true（古い分はもうない）")
		}
	})

	t.Run("51 件：新しい 50 件（2〜51）で、HasOlder は true", func(t *testing.T) {
		svc, ws, pool := tOpen(t)
		c := tNewChat(t, ws, pool)
		tSendMany(t, svc, c, PageSize+1)
		page, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Latest", page.Messages, 2, 51)
		if !page.HasOlder {
			t.Error("51 件あるのに HasOlder が false")
		}
		// 古いほうを読むと、残りの 1 件で終わる。
		older, err := svc.Before(ctx, c.ownerID, c.wsID, c.convID, 2)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Before(2)", older.Messages, 1, 1)
		if older.HasOlder {
			t.Error("一番古いところまで出たのに HasOlder が true")
		}
	})

	t.Run("120 件：71〜120 → 21〜70 → 1〜20", func(t *testing.T) {
		svc, ws, pool := tOpen(t)
		c := tNewChat(t, ws, pool)
		tSendMany(t, svc, c, 120)

		page, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Latest", page.Messages, 71, 120)
		if !page.HasOlder {
			t.Error("Latest の HasOlder が false")
		}

		p2, err := svc.Before(ctx, c.ownerID, c.wsID, c.convID, 71)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Before(71)", p2.Messages, 21, 70)
		if !p2.HasOlder {
			t.Error("Before(71) の HasOlder が false（1〜20 が残っている）")
		}

		p3, err := svc.Before(ctx, c.ownerID, c.wsID, c.convID, 21)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Before(21)", p3.Messages, 1, 20)
		if p3.HasOlder {
			t.Error("Before(21) の HasOlder が true（もう古い分はない）")
		}

		// ちょうど 50 件残っているところ：HasOlder は false（51 件目を見て決める）。
		p4, err := svc.Before(ctx, c.ownerID, c.wsID, c.convID, 51)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Before(51)", p4.Messages, 1, 50)
		if p4.HasOlder {
			t.Error("Before(51) は残りがちょうど 50 件。HasOlder は false のはず")
		}

		// 一番古い seq より前には、何もない。
		p5, err := svc.Before(ctx, c.ownerID, c.wsID, c.convID, 1)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Before(1)", p5.Messages, 1, 0)
		if p5.HasOlder {
			t.Error("Before(1) の HasOlder が true")
		}

		// 先の seq（まだない番号）より前を聞くと、新しい 50 件。
		p6, err := svc.Before(ctx, c.ownerID, c.wsID, c.convID, 1000)
		if err != nil {
			t.Fatal(err)
		}
		tWantRange(t, "Before(1000)", p6.Messages, 71, 120)
		if !p6.HasOlder {
			t.Error("Before(1000) の HasOlder が false")
		}
	})
}

// After：seq より新しいものを、古い順に 50 件ずつ。HasNewer（まだ先があるか）が最後に false。
func TestAfterPaging(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	tSendMany(t, svc, c, 120)

	tests := []struct {
		name      string
		after     int64
		from, to  int64
		wantNewer bool
	}{
		{"After(0) は最初から", 0, 1, 50, true},
		{"After(50)", 50, 51, 100, true},
		{"After(100)：最後の 20 件", 100, 101, 120, false},
		{"After(70)：残りがちょうど 50 件", 70, 71, 120, false},
		{"After(69)：残りが 51 件", 69, 70, 119, true},
		{"After(119)：残り 1 件", 119, 120, 120, false},
		{"After(120)：もうない", 120, 121, 120, false},
		{"After(500)：先の番号", 500, 501, 500, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			page, err := svc.After(ctx, c.ownerID, c.wsID, c.convID, tt.after)
			if err != nil {
				t.Fatal(err)
			}
			tWantRange(t, "After", page.Messages, tt.from, tt.to)
			if page.HasNewer != tt.wantNewer {
				t.Errorf("HasNewer = %v、ほしいのは %v", page.HasNewer, tt.wantNewer)
			}
		})
	}

	// 50 件ずつたどると、抜けも重なりもなく 120 件を読み切れる（C-06・F-11「取り直しで抜けを作らない」の土台）。
	var all []Message
	cursor := int64(0)
	for round := 0; round < 10; round++ {
		page, err := svc.After(ctx, c.ownerID, c.wsID, c.convID, cursor)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, page.Messages...)
		if len(page.Messages) > 0 {
			cursor = page.Messages[len(page.Messages)-1].Seq
		}
		if !page.HasNewer {
			break
		}
	}
	tWantRange(t, "After をたどった全部", all, 1, 120)
}

// 本文が決まりに合わないときの文。断ったときは DB に 1 行も増えず、last_seq も進まない。
func TestSendRejectsBadBodies(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)

	// 4,000 文字以内でも 64KB をこえる：1 文字（つながった絵文字）が 35 バイト。1,900 個で 66,500 バイト。
	heavy := tChar(0x1F469) + tChar(0x1F3FD) + tChar(0x200D) + tChar(0x2764) + tChar(0xFE0F) + tChar(0x200D) +
		tChar(0x1F48B) + tChar(0x200D) + tChar(0x1F468) + tChar(0x1F3FC)

	tests := []struct {
		name string
		in   string
		want string
	}{
		{"空", "", wantMsgEmpty},
		{"半角の空白だけ", "     ", wantMsgEmpty},
		{"改行・タブ・空白だけ", " \n\t\r\n ", wantMsgEmpty},
		{"4,001 文字", strings.Repeat("あ", 4001), wantMsgTooLong},
		{"4,001 文字（前後の空白は数えない）", " " + strings.Repeat("a", 4001) + " ", wantMsgTooLong},
		{"絵文字 4,001 個", strings.Repeat(tChar(0x1F600), 4001), wantMsgTooLong},
		{"4,000 文字以内で 64KB をこえる", strings.Repeat(heavy, 1900), wantMsgTooBig},
		{"壊れた UTF-8", "a\xffb", wantMsgBadChar},
		{"壊れた UTF-8 だけ", "\xff\xfe", wantMsgBadChar},
		{"NUL", "a\x00b", wantMsgBadChar},
		{"NUL だけ", "\x00", wantMsgBadChar},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := svc.Send(context.Background(), c.ownerID, c.wsID, c.convID, tt.in, tKey())
			if err == nil {
				t.Fatal("通ってしまいました")
			}
			tWantValidation(t, err, tt.want)
			if n := tMsgCount(t, pool, c.convID); n != 0 {
				t.Errorf("断ったのに行が増えました: %d", n)
			}
			if n := tLastSeq(t, pool, c.convID); n != 0 {
				t.Errorf("断ったのに last_seq が進みました: %d", n)
			}
		})
	}
}

// 4,000 文字ちょうどは通る。絵文字は 1 文字。前後の空白は数えない。
func TestSendAcceptsLimits(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)

	tests := map[string]string{
		"あ 4,000 文字":              strings.Repeat("あ", 4000),
		"a 4,000 文字":              strings.Repeat("a", 4000),
		"前後に空白があっても 4,000":        "  \n" + strings.Repeat("a", 4000) + "\n  ",
		"絵文字 4,000 個（16,000 バイト）": strings.Repeat(tChar(0x1F600), 4000),
		"改行が多い（4,000 文字）":         strings.Repeat("a\n", 2000),
		"1 文字":                    "a",
	}
	for name, in := range tests {
		sent, err := svc.Send(context.Background(), c.ownerID, c.wsID, c.convID, in, tKey())
		if err != nil {
			t.Errorf("%s: 断られました: %v", name, err)
			continue
		}
		if sent.Replayed {
			t.Errorf("%s: Replayed が true", name)
		}
	}
	if n := tMsgCount(t, pool, c.convID); n != len(tests) {
		t.Errorf("行 = %d、ほしいのは %d", n, len(tests))
	}
}

// 合言葉の形が違うと ErrBadClientKey。本文より先に確かめる。行は増えない。
func TestSendBadClientKey(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)

	keys := map[string]string{
		"空":      "",
		"15 文字":  strings.Repeat("a", 15),
		"65 文字":  strings.Repeat("a", 65),
		"空白入り":   strings.Repeat("a", 15) + " ",
		"記号入り":   strings.Repeat("a", 15) + "!",
		"日本語":    strings.Repeat("あ", 16),
		"末尾に改行":  strings.Repeat("a", 16) + "\n",
		"全角の英数字": strings.Repeat(tChar(0xFF21), 16),
	}
	for label, key := range keys {
		// 本文も空だが、合言葉のエラーが先。
		for _, body := range []string{"よい本文", ""} {
			_, err := svc.Send(context.Background(), c.ownerID, c.wsID, c.convID, body, key)
			if !errors.Is(err, ErrBadClientKey) {
				t.Errorf("%s（本文 %q）: err = %v、ほしいのは ErrBadClientKey", label, body, err)
			}
		}
	}
	// 会話に入っていない人でも、合言葉の形のエラーが先（確かめる順：合言葉の形 → 本文 → 会話）。
	outsider := tNewUser(t, pool)
	if _, err := svc.Send(context.Background(), outsider, c.wsID, c.convID, "あ", "short"); !errors.Is(err, ErrBadClientKey) {
		t.Errorf("入っていない人・短い合言葉: err = %v、ほしいのは ErrBadClientKey", err)
	}
	if n := tMsgCount(t, pool, c.convID); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	// 境目の 16 文字・64 文字は通る。
	for _, key := range []string{strings.Repeat("a", 16), strings.Repeat("A", 8) + strings.Repeat("-", 28) + strings.Repeat("_", 28)} {
		if _, err := svc.Send(context.Background(), c.ownerID, c.wsID, c.convID, "境目", key); err != nil {
			t.Errorf("%d 文字の合言葉が断られました: %v", len(key), err)
		}
	}
}

// 確かめる順：本文 → 会話に入っているか。入っていない人が空の本文を送ると、本文のエラー（設計どおりの順）。
func TestSendCheckOrderBodyBeforeMembership(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)
	outsider := tNewUser(t, pool)

	_, err := svc.Send(context.Background(), outsider, c.wsID, c.convID, "", tKey())
	tWantValidation(t, err, wantMsgEmpty)
	// 本文が正しければ、入っていないことが分かる。
	if _, err := svc.Send(context.Background(), outsider, c.wsID, c.convID, "あ", tKey()); !errors.Is(err, ErrNotFound) {
		t.Errorf("err = %v、ほしいのは ErrNotFound", err)
	}
}

// 読む・書くとも、入っていない人・ほかのワークスペースの会話・ない番号・外された人・やめた人は、ErrNotFound（分けない）。行は増えない。
func TestNotFoundEverywhere(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	a := tNewChat(t, ws, pool)
	b := tNewChat(t, ws, pool)
	tSend(t, svc, a, a.ownerID, "A の最初")
	tSend(t, svc, b, b.ownerID, "B の最初")

	outsider := tNewUser(t, pool)

	// ワークスペースには入っているが、会話には入っていない人。
	onlyWS := tNewUser(t, pool)
	tJoinWorkspace(t, pool, a.wsID, onlyWS)

	// 同じワークスペースの、誰も入っていない別のチャンネル。
	emptyChannel := tAddChannel(t, pool, a.wsID)

	// 会話から外された人（conversation_members を直接消す）。
	removed := tAddMember(t, pool, a)
	if _, err := pool.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, a.convID, removed); err != nil {
		t.Fatal(err)
	}

	// ワークスペースをやめた人・キックされた人（会話の行は残したまま。status だけで断れるはず）。
	left := tAddMember(t, pool, a)
	if _, err := pool.Exec(ctx, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, a.wsID, left); err != nil {
		t.Fatal(err)
	}
	kicked := tAddMember(t, pool, a)
	if _, err := pool.Exec(ctx, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, a.wsID, kicked); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name         string
		user, ws, cv int64
	}{
		{"ワークスペースのメンバーでない人", outsider, a.wsID, a.convID},
		{"ワークスペースには入っているが会話には入っていない人", onlyWS, a.wsID, a.convID},
		{"誰も入っていないチャンネル", a.ownerID, a.wsID, emptyChannel},
		{"B の会話の番号を、A のワークスペースの番号と組み合わせた", a.ownerID, a.wsID, b.convID},
		{"B の会話の番号を、A の人が B のワークスペースの番号と組み合わせた", a.ownerID, b.wsID, b.convID},
		{"B の人が、B の会話の番号を A のワークスペースの番号と組み合わせた", b.ownerID, a.wsID, b.convID},
		{"B の人が、A の会話を開こうとした", b.ownerID, b.wsID, a.convID},
		{"ない会話の番号", a.ownerID, a.wsID, 1 << 60},
		{"会話の番号 0", a.ownerID, a.wsID, 0},
		{"会話の番号がマイナス", a.ownerID, a.wsID, -1},
		{"ないワークスペースの番号", a.ownerID, 1 << 60, a.convID},
		{"ワークスペースの番号 0", a.ownerID, 0, a.convID},
		{"ワークスペースの番号がマイナス", a.ownerID, -1, a.convID},
		{"ない人", 1 << 60, a.wsID, a.convID},
		{"会話から外された人", removed, a.wsID, a.convID},
		{"ワークスペースをやめた人", left, a.wsID, a.convID},
		{"ワークスペースからキックされた人", kicked, a.wsID, a.convID},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			beforeA, beforeB := tMsgCount(t, pool, a.convID), tMsgCount(t, pool, b.convID)
			seqA, seqB := tLastSeq(t, pool, a.convID), tLastSeq(t, pool, b.convID)

			if _, err := svc.Send(ctx, tt.user, tt.ws, tt.cv, "入れてはいけない", tKey()); !errors.Is(err, ErrNotFound) {
				t.Errorf("Send: err = %v、ほしいのは ErrNotFound", err)
			}
			if _, err := svc.Latest(ctx, tt.user, tt.ws, tt.cv); !errors.Is(err, ErrNotFound) {
				t.Errorf("Latest: err = %v、ほしいのは ErrNotFound", err)
			}
			if _, err := svc.Before(ctx, tt.user, tt.ws, tt.cv, 1000); !errors.Is(err, ErrNotFound) {
				t.Errorf("Before: err = %v、ほしいのは ErrNotFound", err)
			}
			if _, err := svc.After(ctx, tt.user, tt.ws, tt.cv, 0); !errors.Is(err, ErrNotFound) {
				t.Errorf("After: err = %v、ほしいのは ErrNotFound", err)
			}

			if n := tMsgCount(t, pool, a.convID); n != beforeA {
				t.Errorf("A の会話の行 = %d、ほしいのは %d のまま", n, beforeA)
			}
			if n := tMsgCount(t, pool, b.convID); n != beforeB {
				t.Errorf("B の会話の行 = %d、ほしいのは %d のまま", n, beforeB)
			}
			if tLastSeq(t, pool, a.convID) != seqA || tLastSeq(t, pool, b.convID) != seqB {
				t.Error("断ったのに last_seq が進みました")
			}
		})
	}

	// 比べるための確認：入っている人は、普通に読める・送れる。
	if _, err := svc.Send(ctx, a.ownerID, a.wsID, a.convID, "入っている人", tKey()); err != nil {
		t.Errorf("入っている人が送れません: %v", err)
	}
	if page, err := svc.Latest(ctx, a.ownerID, a.wsID, a.convID); err != nil || len(page.Messages) != 2 {
		t.Errorf("入っている人の Latest = %+v, %v", page, err)
	}
}

// 会話から外された人は、外されたあとは読めず、書けない。外される前の自分のメッセージは残り、ほかの人には見える。
func TestRemovedUserKeepsOldMessages(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	u := tAddMember(t, pool, c)
	tSend(t, svc, c, u, "外される前")

	if _, err := pool.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, c.convID, u); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Send(ctx, u, c.wsID, c.convID, "外されたあと", tKey()); !errors.Is(err, ErrNotFound) {
		t.Errorf("外されたあとの Send: err = %v", err)
	}
	page, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
	if err != nil || len(page.Messages) != 1 || page.Messages[0].UserID != u || page.Messages[0].Body != "外される前" {
		t.Errorf("オーナーの Latest = %+v, %v", page, err)
	}
}

// 2 回届く（C-04）：同じ合言葉・同じ本文 → Replayed で同じ ID。行は 1 つ。last_seq は進まない。
func TestSendReplay(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	key := tKey()

	first, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, "こんにちは", key)
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, "こんにちは", key)
	if err != nil {
		t.Fatal(err)
	}
	if first.Replayed || !second.Replayed {
		t.Errorf("Replayed = %v / %v、ほしいのは false / true", first.Replayed, second.Replayed)
	}
	if second.Message.ID != first.Message.ID || second.Message.Seq != first.Message.Seq || second.Message.Body != first.Message.Body ||
		second.Message.UserID != first.Message.UserID || !second.Message.CreatedAt.Equal(first.Message.CreatedAt) {
		t.Errorf("前のメッセージと同じではない: %+v / %+v", first.Message, second.Message)
	}
	if n := tMsgCount(t, pool, c.convID); n != 1 {
		t.Errorf("行 = %d、ほしいのは 1", n)
	}
	if n := tLastSeq(t, pool, c.convID); n != 1 {
		t.Errorf("last_seq = %d、ほしいのは 1（2 回目で進めない）", n)
	}

	// 別のメッセージを送ったあとに同じ送信が遅れて届いても、前のメッセージを返し、番号を飛ばさない。
	next := tSend(t, svc, c, c.ownerID, "次")
	late, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, "こんにちは", key)
	if err != nil || !late.Replayed || late.Message.ID != first.Message.ID || late.Message.Seq != 1 {
		t.Errorf("遅れて届いた 2 回目 = %+v, %v", late, err)
	}
	if next.Seq != 2 || tLastSeq(t, pool, c.convID) != 2 || tMsgCount(t, pool, c.convID) != 2 {
		t.Errorf("次の seq = %d、last_seq = %d、行 = %d、ほしいのは 2・2・2", next.Seq, tLastSeq(t, pool, c.convID), tMsgCount(t, pool, c.convID))
	}
}

// 前後の空白だけ違う本文・CRLF と LF の違いは、同じ送信として扱う（直したあとの本文で比べる）。
func TestSendReplayComparesNormalizedBody(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)

	tests := []struct{ name, first, second string }{
		{"前後の空白だけ違う", "こんにちは", "  こんにちは \n"},
		{"前後の空白が逆", "\n こんにちは  ", "こんにちは"},
		{"CRLF と LF", "a\r\nb", "a\nb"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			key := tKey()
			before := tMsgCount(t, pool, c.convID)
			f, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, tt.first, key)
			if err != nil {
				t.Fatal(err)
			}
			s, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, tt.second, key)
			if err != nil {
				t.Fatalf("同じ送信のはずが断られました: %v", err)
			}
			if !s.Replayed || s.Message.ID != f.Message.ID {
				t.Errorf("2 回目 = %+v、前のメッセージ %d のはず", s, f.Message.ID)
			}
			if n := tMsgCount(t, pool, c.convID); n != before+1 {
				t.Errorf("行 = %d、ほしいのは %d", n, before+1)
			}
		})
	}
}

// 同じ合言葉で本文が違う → ErrClientKeyMismatch。行は 1 つのまま、last_seq も進まない。次の送信は飛ばない。
func TestSendKeyMismatchBody(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	key := tKey()

	first, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, "最初の文", key)
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.Send(ctx, c.ownerID, c.wsID, c.convID, "違う文", key)
	if !errors.Is(err, ErrClientKeyMismatch) {
		t.Fatalf("err = %v、ほしいのは ErrClientKeyMismatch", err)
	}
	if n := tMsgCount(t, pool, c.convID); n != 1 {
		t.Errorf("行 = %d、ほしいのは 1 のまま", n)
	}
	if n := tLastSeq(t, pool, c.convID); n != 1 {
		t.Errorf("last_seq = %d、ほしいのは 1 のまま", n)
	}
	var stored string
	if err := pool.QueryRow(ctx, `SELECT body FROM messages WHERE id = $1`, first.Message.ID).Scan(&stored); err != nil || stored != "最初の文" {
		t.Errorf("前のメッセージの本文 = %q, %v（書き換わっていないはず）", stored, err)
	}
	if next := tSend(t, svc, c, c.ownerID, "次"); next.Seq != 2 {
		t.Errorf("断られたあとの次の seq = %d、ほしいのは 2（番号を飛ばさない）", next.Seq)
	}
}

// 同じ合言葉で別の会話 → ErrClientKeyMismatch。どちらの会話にも、行は増えない。
func TestSendKeyMismatchConversation(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	second := tAddChannel(t, pool, c.wsID)
	tJoinConversation(t, pool, second, c.ownerID)
	key := tKey()

	if _, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, "同じ本文", key); err != nil {
		t.Fatal(err)
	}
	_, err := svc.Send(ctx, c.ownerID, c.wsID, second, "同じ本文", key)
	if !errors.Is(err, ErrClientKeyMismatch) {
		t.Fatalf("err = %v、ほしいのは ErrClientKeyMismatch", err)
	}
	if tMsgCount(t, pool, c.convID) != 1 || tMsgCount(t, pool, second) != 0 {
		t.Errorf("行 = %d / %d、ほしいのは 1 / 0", tMsgCount(t, pool, c.convID), tMsgCount(t, pool, second))
	}
	if tLastSeq(t, pool, c.convID) != 1 || tLastSeq(t, pool, second) != 0 {
		t.Errorf("last_seq = %d / %d、ほしいのは 1 / 0", tLastSeq(t, pool, c.convID), tLastSeq(t, pool, second))
	}
}

// 別の人が同じ合言葉を使うのはよい（合言葉は人ごと）。前の人のメッセージは返らない。
func TestSendSameKeyDifferentUsers(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	other := tAddMember(t, pool, c)
	key := tKey()

	a, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, "A の", key)
	if err != nil {
		t.Fatal(err)
	}
	b, err := svc.Send(ctx, other, c.wsID, c.convID, "B の", key)
	if err != nil {
		t.Fatalf("別の人が同じ合言葉を使えません: %v", err)
	}
	if b.Replayed || b.Message.ID == a.Message.ID || b.Message.Body != "B の" || b.Message.UserID != other {
		t.Errorf("B のものが新しく入っていません: a=%+v b=%+v", a, b)
	}
	if n := tMsgCount(t, pool, c.convID); n != 2 {
		t.Errorf("行 = %d、ほしいのは 2", n)
	}
	// B が同じ合言葉で本文を変えたら、B 自身の前のものと比べるので食い違い（A の前のものとは比べない）。
	if _, err := svc.Send(ctx, other, c.wsID, c.convID, "A の", key); !errors.Is(err, ErrClientKeyMismatch) {
		t.Errorf("B が同じ合言葉で本文を変えた: err = %v、ほしいのは ErrClientKeyMismatch", err)
	}
	// B が同じ本文で送り直せば、B の前のものが返る。
	again, err := svc.Send(ctx, other, c.wsID, c.convID, "B の", key)
	if err != nil || !again.Replayed || again.Message.ID != b.Message.ID {
		t.Errorf("B の送り直し = %+v, %v、B の前のものが返るはず", again, err)
	}
}

// 同時：同じ会話に 20 個の goroutine が別々の合言葉で送る → 全部入り、seq は 1〜20 で重ならず飛ばない。
func TestConcurrentSendsGetDistinctSeq(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)
	users := []int64{c.ownerID, tAddMember(t, pool, c), tAddMember(t, pool, c), tAddMember(t, pool, c)}

	const n = 20
	results := make([]Sent, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = svc.Send(context.Background(), users[i%len(users)], c.wsID, c.convID, "同時 "+strconv.Itoa(i), tKey())
		}()
	}
	wg.Wait()

	var seqs []int64
	ids := map[int64]bool{}
	for i := range n {
		if errs[i] != nil {
			t.Errorf("%d 本目が失敗: %v", i, errs[i])
			continue
		}
		if results[i].Replayed {
			t.Errorf("%d 本目が Replayed", i)
		}
		seqs = append(seqs, results[i].Message.Seq)
		ids[results[i].Message.ID] = true
	}
	sort.Slice(seqs, func(a, b int) bool { return seqs[a] < seqs[b] })
	for i, s := range seqs {
		if s != int64(i+1) {
			t.Fatalf("返った seq（小さい順）= %v、ほしいのは 1〜%d", seqs, n)
		}
	}
	if len(ids) != n {
		t.Errorf("id の種類 = %d、ほしいのは %d", len(ids), n)
	}
	// 返事ではなく、DB で確かめる。
	if got := tMsgCount(t, pool, c.convID); got != n {
		t.Errorf("DB の行 = %d、ほしいのは %d", got, n)
	}
	if got := tLastSeq(t, pool, c.convID); got != n {
		t.Errorf("last_seq = %d、ほしいのは %d", got, n)
	}
	if got := tCount(t, pool, `SELECT count(DISTINCT seq) FROM messages WHERE conversation_id = $1 AND seq BETWEEN 1 AND $2`, c.convID, n); got != n {
		t.Errorf("DB の seq の種類（1〜%d）= %d、ほしいのは %d", n, got, n)
	}
	// 通し番号の順と、読んだ順が同じ。
	page, err := svc.Latest(context.Background(), c.ownerID, c.wsID, c.convID)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "Latest", page.Messages, 1, n)
}

// 同時：同じ合言葉・同じ本文を 10 個同時に → 行は 1 つ。全部がエラーなしで同じ ID。新しく入れたのは 1 つだけ。
func TestConcurrentSameKey(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)
	key := tKey()

	const n = 10
	results := make([]Sent, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = svc.Send(context.Background(), c.ownerID, c.wsID, c.convID, "二重に押した", key)
		}()
	}
	wg.Wait()

	fresh := 0
	for i := range n {
		if errs[i] != nil {
			t.Errorf("%d 本目が失敗: %v", i, errs[i])
			continue
		}
		if results[i].Message.ID != results[0].Message.ID || results[i].Message.Seq != 1 {
			t.Errorf("%d 本目の id = %d, seq = %d（全部同じ id、seq 1 のはず）", i, results[i].Message.ID, results[i].Message.Seq)
		}
		if !results[i].Replayed {
			fresh++
		}
	}
	if fresh != 1 {
		t.Errorf("新しく入れた（Replayed が false の）数 = %d、ほしいのは 1", fresh)
	}
	if got := tMsgCount(t, pool, c.convID); got != 1 {
		t.Errorf("DB の行 = %d、ほしいのは 1", got)
	}
	if got := tLastSeq(t, pool, c.convID); got != 1 {
		t.Errorf("last_seq = %d、ほしいのは 1", got)
	}
}

// 同時：同じ合言葉で、本文が違う 2 つを同時に送る → 1 つだけ入り、もう 1 つは ErrClientKeyMismatch。半分ずつ混ざらない。
func TestConcurrentSameKeyDifferentBody(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)
	key := tKey()

	const n = 8
	errs := make([]error, n)
	sent := make([]Sent, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sent[i], errs[i] = svc.Send(context.Background(), c.ownerID, c.wsID, c.convID, "本文 "+strconv.Itoa(i%2), key)
		}()
	}
	wg.Wait()

	ok, mismatch := 0, 0
	for i := range n {
		switch {
		case errs[i] == nil:
			ok++
		case errors.Is(errs[i], ErrClientKeyMismatch):
			mismatch++
		default:
			t.Errorf("%d 本目: 思いがけないエラー %v", i, errs[i])
		}
	}
	if ok+mismatch != n || ok < 1 {
		t.Errorf("成功 %d・食い違い %d", ok, mismatch)
	}
	if got := tMsgCount(t, pool, c.convID); got != 1 {
		t.Errorf("DB の行 = %d、ほしいのは 1", got)
	}
	if got := tLastSeq(t, pool, c.convID); got != 1 {
		t.Errorf("last_seq = %d、ほしいのは 1", got)
	}
	// 成功したものは、全部、DB に入った 1 つと同じ本文・同じ ID。
	var storedID int64
	var storedBody string
	if err := pool.QueryRow(context.Background(), `SELECT id, body FROM messages WHERE conversation_id = $1`, c.convID).Scan(&storedID, &storedBody); err != nil {
		t.Fatal(err)
	}
	for i := range n {
		if errs[i] == nil && (sent[i].Message.ID != storedID || sent[i].Message.Body != storedBody) {
			t.Errorf("%d 本目の返事 = %+v、DB は id %d・%q", i, sent[i].Message, storedID, storedBody)
		}
	}
}

// 同時：送信と、会話から外されるのが同時に起きても、「外されたあとに入ったメッセージ」がない（C-08）。
//
// 確かめ方：外す側は、会話の行に鍵をかけ（設計書のキックと同じ順）、その鍵の中で last_seq を読んでから行を消す。
// 鍵を持っている間は、送信は番号を振れず待つので、そのときの last_seq が「外された時点の最後の番号」になる。
// あとから確定した送信が外したあとで入っていれば、seq がそれをこえる。
func TestSendWhileBeingRemoved(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)

	const rounds = 20
	const senders = 3
	// 外される前に送れた数（全部の回の合計）。0 のままなら、送信と外す処理が一度も重なっておらず、何も確かめていない。
	sentBeforeRemoval := 0
	for round := 0; round < rounds; round++ {
		conv := tAddChannel(t, pool, c.wsID)
		u := tNewUser(t, pool)
		tJoinWorkspace(t, pool, c.wsID, u)
		tJoinConversation(t, pool, conv, u)

		var mu sync.Mutex
		var okSeqs []int64
		var wg sync.WaitGroup
		// first は、どれかの送信が 1 通送れたら閉じる（外す前に、送信が続いている最中であることを目印で待つ）。
		first := make(chan struct{})
		var firstOnce sync.Once
		for range senders {
			wg.Add(1)
			go func() {
				defer wg.Done()
				// 外されて ErrNotFound になるまで、送り続ける（外す側が必ず外すので、止まる）。
				for n := 0; n < 5000; n++ {
					sent, err := svc.Send(ctx, u, c.wsID, conv, "送り続ける", tKey())
					if errors.Is(err, ErrNotFound) {
						return
					}
					if err != nil {
						t.Errorf("思いがけないエラー: %v", err)
						return
					}
					mu.Lock()
					okSeqs = append(okSeqs, sent.Message.Seq)
					mu.Unlock()
					firstOnce.Do(func() { close(first) })
				}
			}()
		}

		// 決まった時間だけ待ってから外す作りだと、PC が混んでいて 1 通目が遅れた回は、送信と外す処理が重ならない
		// （12-19 に、どの回も 0 通で落ちた）。だから、1 通目が送れた目印を待ってから外す。見切りは止まらないためだけのもの。
		select {
		case <-first:
		case <-testwait.After():
			t.Fatalf("round %d: 1 通目が送れない（見切り。合否ではない）", round)
		}
		// 送信がはじまったあと、外す始めを毎回すこしずつずらす。
		time.Sleep(time.Duration(round%4) * time.Millisecond)
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var seqAtRemoval int64
		if err := tx.QueryRow(ctx, `SELECT last_seq FROM conversations WHERE id = $1 FOR UPDATE`, conv).Scan(&seqAtRemoval); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, conv, u); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatal(err)
		}
		// 確定の前に、続けて送っている送信が、この会話の行の鍵を待つ形になったのを見てから確定する
		// （送信が鍵を待つ間に外すが確定する重なりを、毎回必ず作る。時間ではなく pg_blocking_pids で見る。差分の再レビューで見つかった）。
		dmsWaitFor(t, pool, dmsPid(t, tx), 1, fmt.Sprintf("round %d: 送信が外す処理の鍵を待つ", round))
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		wg.Wait()
		sentBeforeRemoval += len(okSeqs)

		for _, s := range okSeqs {
			if s > seqAtRemoval {
				t.Errorf("round %d: 外されたあとに送れたメッセージがある（seq %d > 外した時点の last_seq %d）", round, s, seqAtRemoval)
			}
		}
		if n := tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND seq > $2`, conv, seqAtRemoval); n != 0 {
			t.Errorf("round %d: 外されたあとの seq で入った行が %d 件ある", round, n)
		}
		if got := tLastSeq(t, pool, conv); got != seqAtRemoval {
			t.Errorf("round %d: last_seq = %d、外した時点の %d のまま止まるはず", round, got, seqAtRemoval)
		}
		if got := tMsgCount(t, pool, conv); int64(got) != seqAtRemoval {
			t.Errorf("round %d: 行 = %d、last_seq = %d（飛んだ番号がないはず）", round, got, seqAtRemoval)
		}
		// 外されたあとは、必ず ErrNotFound。
		if _, err := svc.Send(ctx, u, c.wsID, conv, "外されたあと", tKey()); !errors.Is(err, ErrNotFound) {
			t.Errorf("round %d: 外されたあとの Send: err = %v、ほしいのは ErrNotFound", round, err)
		}
	}
	if sentBeforeRemoval == 0 {
		t.Error("どの回でも、外される前に 1 件も送れていない（送信と外す処理が重なっていないので、確かめになっていない）")
	}
}
