package lockorder

// 決まり (a)〜(d) と部品の作りの表（1 マス 1 本のテスト）。待つ人は、テストが直接つないで流す SQL（アプリの呼び出しは使わない）。
//
// | 鍵を持つ tx | 待つ人 | 2 人目の止め手 | 結果 | テスト |
// | --- | --- | --- | --- | --- |
// | 鍵だけ | 2 人（FOR NO KEY UPDATE→FOR SHARE） | 1 人目 | 通る。2 人目は 1 人目の書きかえを読む。Last は最後に見えた人 | TestLoTwoQueuedKeepOrder |
// | 鍵だけ（FOR UPDATE） | 2 人（UPDATE→UPDATE。道具が使う形） | 1 人目 | 通る。2 人目は 1 人目の書きかえのあとに書く | TestLoUpdatePairKeepOrder |
// | 鍵だけ | 3 人目を始める前 | — | (a) で断る | TestLoThirdWaiterRefused |
// | 鍵だけ | 2 人（FOR SHARE どうし） | 鍵を持つ tx だけ | (c) で落とす | TestLoSharePairRefused |
// | 行を入れる | 2 人（同じ番号を入れる） | 鍵を持つ tx だけ | (c) で落とす | TestLoInsertConflictPairRefused |
// | 鍵だけ | 1 つの step で 2 つのつなぎ | — | (d) で落とす | TestLoTwoConnsForOneStepRefused |
// | 鍵だけ | 1 人。ほかの行で 2 人が別に待っている | — | ほかの待ちは数えない | TestLoOtherWaitsNotCounted |
// | 書きかえる（待つ人の書かない行） | 2 人 | 1 人目 | (b) で確定せず断る（書きかえが残らない）・戻すと順に通る | TestLoUpdateWithTwoRefused |
// | 鍵をかける文が書きかえる | 2 人 | 1 人目 | (b) で断る | TestLoLockStatementWritesWithTwoRefused |
// | 消す（子は外部キーで） | 2 人 | 1 人目 | (b) で断る | TestLoDeleteWithTwoRefused |
// | 表ごと消す（TRUNCATE） | 2 人 | 1 人目 | (b) で断る | TestLoTruncateWithTwoRefused |
// | 書きかえる | 1 人 | — | 通る | TestLoUpdateWithOneAllowed |
// | 行を入れる | 2 人 | 1 人目 | 通る | TestLoInsertWithTwoAllowed |
// | 鍵だけ | なし（まだ見えない） | — | Seen は false | TestLoNothingSeenYet |
// | 確定・戻しのあと | 始める・見る・数える・もう一度確定する | — | 断る | TestLoAfterEndRefused |
// | Tx.Commit を直接 | — | — | 断る（Holder.Commit を使う） | TestLoDirectCommitRefused |
// | SQL の COMMIT・ROLLBACK で先に終える | — | — | Holder.Commit が断る | TestLoSQLCommitRefused |
// | SQL の COMMIT; BEGIN・COMMIT AND CHAIN で別の tx に替える | — | — | Holder.Commit が断る（番号が変わった） | TestLoSQLCommitChainRefused |
// | 文が失敗して tx が中断 | — | — | Holder.Commit が断る（失敗と言い分ける） | TestLoAbortedTxRefused |
// | 確定の前の確かめで DB を読めない（打ち切った ctx。最初の読みで止まる。(b) の読みだけの失敗は手では起こせない） | 2 人 | 1 人目 | 確定しない（書きかえが残らない）・戻すと順に通る | TestLoCommitReadFailNotCommitted |
// | 開く途中で DB を読めない（数える設定・番号） | — | — | 開かずに返す（つなぎを閉じる）。数える設定の断りは TestLoTrackCountsOffRefused、読みの失敗は手では起こせない | — |
// | 数える設定が切れたつなぎ | — | — | 開く時点で断る | TestLoTrackCountsOffRefused |
// | 見る側のつなぎが前に書いた（つなぎ 1 本） | 2 人 | 1 人目 | 通る（鍵を持つ tx は新しいつなぎ） | TestLoOwnConnection |
// | （DB なし）落とす前の待ち Drain | 返る札・返らない札が混ざる・全部返らない | — | 見切りで必ず返る。見切りの前は、返る札を全部受け取る | TestLoDrain |
// | （DB なし）本番のコード | — | — | この部品を読みこまない | TestLoNotImportedByProduct |
// | （DB なし）読みこみの見つけ方 | 別名・ブランク・ドット・_test.go・隠しフォルダー | — | 本番の 3 つだけ見つける | TestLoImportCheckCatches |
//
// 戻して終わる（Close）ときは (b) を見ない：行の版が変わらないので、待つ人は始めた順に通る（TestLoUpdateWithTwoRefused の
// 「戻したあと 2 人とも通る」で見る）。
//
// この包みのテストは、包みに 1 つの DB（lockorder_<テスト用の DB の名前>）を使う。1 つの列（同じテスト用の DB）で、
// この包みのテストを 2 つ同時に流さない（あとから始めたほうが DB を消して作り直し、先のほうのつなぎを切るため）。

import (
	"context"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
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
)

// loShared は、この包みのテストだけが使う DB（包みで 1 つ。作るのも消すのも 1 回だけ）。
// テストごとに作って消すと、消すたびに DB 全体の書き出し（チェックポイント）が起き、同時に走るほかの包みを重くするため。
var loShared struct {
	once  sync.Once
	url   string
	err   error
	admin *pgxpool.Pool
	name  string
}

func TestMain(m *testing.M) {
	code := m.Run()
	if loShared.admin != nil {
		_, _ = loShared.admin.Exec(context.Background(), `DROP DATABASE IF EXISTS `+loShared.name+` WITH (FORCE)`)
		loShared.admin.Close()
	}
	os.Exit(code)
}

// loEnv は、このテストの表と、見るためのつなぎ。
type loEnv struct {
	url  string
	pool *pgxpool.Pool
}

func newLoEnv(t *testing.T) loEnv {
	t.Helper()
	ctx := context.Background()
	base := testdb.URL(t)
	loShared.once.Do(func() {
		u, err := url.Parse(base)
		if err != nil {
			loShared.err = err
			return
		}
		// 名前は、テスト用の DB の名前の前に lockorder_ を付けたもの（_test で終わる。列ごとにテスト用の DB の名前がちがうので、
		// 同じ PC で 2 つの列が同時に流しても重ならない）。途中で止めて残っていても、次に流すときに消して作り直す。
		name := "lockorder_" + strings.TrimPrefix(u.Path, "/")
		// PostgreSQL は 63 バイトをこえる名前を黙って切るので、切られる前に断る（切られると、消す・作るが別の名前に効く）。
		if len(name) > 63 {
			loShared.err = fmt.Errorf("DB の名前 %q が 63 バイトをこえます", name)
			return
		}
		// 名前は引用符でくくって SQL に入れる（記号を含む名前でも、文の形が変わらないため）。
		loShared.name = pgx.Identifier{name}.Sanitize()
		u.Path = "/" + name
		// 消す前に、名前がテスト用の形（_test で終わる）かを確かめる（まちがった DB を消さないため）。
		if loShared.err = testdb.CheckName(u.String()); loShared.err != nil {
			return
		}
		if loShared.admin, err = db.Open(ctx, base); err != nil {
			loShared.err = err
			return
		}
		if _, err := loShared.admin.Exec(ctx, `DROP DATABASE IF EXISTS `+loShared.name+` WITH (FORCE)`); err != nil {
			loShared.err = err
			return
		}
		// template0 から作る（template1 に、ほかのつなぎがいると作れないため）。
		if _, err := loShared.admin.Exec(ctx, `CREATE DATABASE `+loShared.name+` TEMPLATE template0`); err != nil {
			loShared.err = err
			return
		}
		loShared.url = u.String()
	})
	if loShared.err != nil {
		t.Fatal(loShared.err)
	}
	e := loEnv{url: loShared.url}
	var err error
	if e.pool, err = db.Open(ctx, e.url); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.pool.Close)
	// 表は、テストごとに作り直す（前のテストの行を残さない。テストは 1 つずつ動く）。
	if _, err := e.pool.Exec(ctx, `
		DROP TABLE IF EXISTS c, m, other;
		CREATE TABLE m (id int PRIMARY KEY, status text NOT NULL);
		CREATE TABLE c (id int PRIMARY KEY, m_id int NOT NULL REFERENCES m(id) ON DELETE CASCADE);
		CREATE TABLE other (id int);
		INSERT INTO m VALUES (1, 'active'), (3, 'gone');
		INSERT INTO c VALUES (30, 3);`); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e loEnv) open(t *testing.T, lockSQL string) *Holder {
	t.Helper()
	return e.openWith(t, e.pool, lockSQL)
}

func (e loEnv) openWith(t *testing.T, obs *pgxpool.Pool, lockSQL string) *Holder {
	t.Helper()
	ctx := context.Background()
	h, err := Open(ctx, e.url, obs)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.Close(context.Background()) })
	if lockSQL != "" {
		if _, err := h.Tx.Exec(ctx, lockSQL); err != nil {
			t.Fatal(err)
		}
	}
	return h
}

// run は、待つ人 1 人：自分のつなぎで tx を始め、sql を流して確定し、最後の文で読んだ status（なければ ""）を返す。
func (e loEnv) run(sqls ...string) <-chan string {
	ch := make(chan string, 1)
	go func() {
		ctx := context.Background()
		c, err := e.pool.Acquire(ctx)
		if err != nil {
			ch <- "err: " + err.Error()
			return
		}
		defer c.Release()
		tx, err := c.Begin(ctx)
		if err != nil {
			ch <- "err: " + err.Error()
			return
		}
		defer func() { _ = tx.Rollback(ctx) }()
		got := ""
		for _, s := range sqls {
			if strings.HasPrefix(s, "SELECT status") {
				if err := tx.QueryRow(ctx, s).Scan(&got); err != nil {
					ch <- "err: " + err.Error()
					return
				}
				continue
			}
			if _, err := tx.Exec(ctx, s); err != nil {
				ch <- "err: " + err.Error()
				return
			}
		}
		if err := tx.Commit(ctx); err != nil {
			ch <- "err: " + err.Error()
			return
		}
		ch <- got
	}()
	return ch
}

// loWaitSeen は、始めた待つ人が見えるまで Seen をくり返す。決まりに外れたときのエラーを返す（見えたら nil）。
// 見る問い合わせにも見切りをつける（見る側のつなぎが空かないときに止まりつづけないため）。
func loWaitSeen(t *testing.T, h *Holder) error {
	t.Helper()
	ctx := testwait.Context(t)
	for {
		ok, err := h.Seen(ctx)
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
		if ctx.Err() != nil {
			t.Fatalf("待つ人が見切り（%v。合否ではない）まで見えません", testwait.GiveUp)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func loStart(t *testing.T, h *Holder, e loEnv, sqls ...string) <-chan string {
	t.Helper()
	if err := h.CanStart(); err != nil {
		t.Fatal(err)
	}
	ch := e.run(sqls...)
	if err := loWaitSeen(t, h); err != nil {
		t.Fatal(err)
	}
	return ch
}

func loRecv(t *testing.T, ch <-chan string) string {
	t.Helper()
	select {
	case s := <-ch:
		if strings.HasPrefix(s, "err: ") {
			t.Fatal(s)
		}
		return s
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatalf("待つ人が見切り（%v。合否ではない）まで終わりません", testwait.GiveUp)
		return ""
	}
}

func wantRule(t *testing.T, err error, rule string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), rule) {
		t.Fatalf("エラー = %v、ほしいのは %s", err, rule)
	}
}

const (
	loLock     = `SELECT 1 FROM m WHERE id = 1 FOR NO KEY UPDATE`
	loLeave    = `SELECT 1 FROM m WHERE id = 1 FOR NO KEY UPDATE`
	loSetLeft  = `UPDATE m SET status = 'left' WHERE id = 1`
	loReadShrd = `SELECT status FROM m WHERE id = 1 FOR SHARE`
)

func TestLoTwoQueuedKeepOrder(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	if h.Last() != 0 {
		t.Fatalf("まだ待つ人がいないのに Last = %d", h.Last())
	}
	first := loStart(t, h, e, loLeave, loSetLeft)
	p1 := h.Last()
	second := loStart(t, h, e, loReadShrd)
	// Last は、いちばん最後に見えた step のつなぎ（2 人目）。1 人目とはちがう。
	if p2 := h.Last(); p2 == 0 || p2 == p1 {
		t.Fatalf("Last = %d（1 人目 %d）、ほしいのは 2 人目のつなぎ", p2, p1)
	}
	if err := h.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	loRecv(t, first)
	if got := loRecv(t, second); got != "left" {
		t.Errorf("2 人目が読んだ status = %q、ほしいのは left（1 人目の書きかえのあと）", got)
	}
}

func TestLoThirdWaiterRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	loStart(t, h, e, loLeave, loSetLeft)
	loStart(t, h, e, loReadShrd)
	wantRule(t, h.CanStart(), "決まり (a)")
}

func TestLoSharePairRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	loStart(t, h, e, loReadShrd)
	e.run(loReadShrd)
	wantRule(t, loWaitSeen(t, h), "決まり (c)")
}

func TestLoInsertConflictPairRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, `INSERT INTO m VALUES (2, 'new')`)
	ins := `INSERT INTO m VALUES (2, 'other') ON CONFLICT (id) DO NOTHING`
	loStart(t, h, e, ins)
	e.run(ins)
	wantRule(t, loWaitSeen(t, h), "決まり (c)")
}

func TestLoTwoConnsForOneStepRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	if err := h.CanStart(); err != nil {
		t.Fatal(err)
	}
	// 1 つの step のつもりで、2 つのつなぎが同じ行を待つ。両方が見えてから Seen を呼ぶ。
	e.run(loReadShrd)
	e.run(loReadShrd)
	ctx := testwait.Context(t)
	for {
		n, err := h.Count(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if n >= 2 {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("2 つの待ちが見えません")
		}
		time.Sleep(10 * time.Millisecond)
	}
	_, err := h.Seen(ctx)
	wantRule(t, err, "決まり (d)")
}

func TestLoUpdateWithTwoRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	first := loStart(t, h, e, loLeave, loSetLeft)
	second := loStart(t, h, e, loReadShrd)
	// 待つ人が書かない行（id=3）を書きかえる（待つ人の行を書くと、1 人目があとで上書きし、確定されたかが見えないため）。
	if _, err := h.Tx.Exec(context.Background(), loHoldOther); err != nil {
		t.Fatal(err)
	}
	wantRule(t, h.Commit(context.Background()), "決まり (b)")
	// 確定せずに戻す → 鍵を持つ tx の書きかえは残らず、待つ人は始めた順に通る。
	h.Close(context.Background())
	loRecv(t, first)
	if got := loRecv(t, second); got != "left" {
		t.Errorf("戻したあと、2 人目が読んだ status = %q、ほしいのは left", got)
	}
	loWantNotCommitted(t, e)
}

// loHoldOther は、鍵を持つ tx が、待つ人の書かない行を書きかえる文。
const loHoldOther = `UPDATE m SET status = 'held' WHERE id = 3`

// loWantNotCommitted は、鍵を持つ tx の書きかえ（loHoldOther）が残っていない＝確定されていないことを見る。
func loWantNotCommitted(t *testing.T, e loEnv) {
	t.Helper()
	var got string
	if err := e.pool.QueryRow(context.Background(), `SELECT status FROM m WHERE id = 3`).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != "gone" {
		t.Errorf("id=3 の status = %q、ほしいのは gone（held なら、断ったのに確定されている）", got)
	}
}

// 鍵をかける文そのものが書きかえ（httpapi の edxNewHolder がキックの UPDATE で鍵をかけるのと同じ形）。
func TestLoLockStatementWritesWithTwoRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, `UPDATE m SET status = 'kicked' WHERE id = 1`)
	loStart(t, h, e, loLeave, loSetLeft)
	loStart(t, h, e, loReadShrd)
	wantRule(t, h.Commit(context.Background()), "決まり (b)")
}

func TestLoDeleteWithTwoRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	loStart(t, h, e, loLeave, loSetLeft)
	loStart(t, h, e, loReadShrd)
	// 別の行を消す（子の行は外部キーで消える）。待つ人が並ぶ行でなくても、数は全部の表で見る（安全な側）。
	if _, err := h.Tx.Exec(context.Background(), `DELETE FROM m WHERE id = 3`); err != nil {
		t.Fatal(err)
	}
	wantRule(t, h.Commit(context.Background()), "決まり (b)")
}

func TestLoTruncateWithTwoRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	loStart(t, h, e, loLeave, loSetLeft)
	loStart(t, h, e, loReadShrd)
	if _, err := h.Tx.Exec(context.Background(), `TRUNCATE other`); err != nil {
		t.Fatal(err)
	}
	wantRule(t, h.Commit(context.Background()), "決まり (b)")
}

func TestLoUpdateWithOneAllowed(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	only := loStart(t, h, e, loReadShrd)
	if _, err := h.Tx.Exec(context.Background(), `UPDATE m SET status = 'held' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	if err := h.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := loRecv(t, only); got != "held" {
		t.Errorf("待つ人が読んだ status = %q、ほしいのは held", got)
	}
}

func TestLoInsertWithTwoAllowed(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	first := loStart(t, h, e, loLeave, loSetLeft)
	second := loStart(t, h, e, loReadShrd)
	if _, err := h.Tx.Exec(context.Background(), `INSERT INTO m VALUES (5, 'new')`); err != nil {
		t.Fatal(err)
	}
	if err := h.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	loRecv(t, first)
	if got := loRecv(t, second); got != "left" {
		t.Errorf("2 人目が読んだ status = %q、ほしいのは left", got)
	}
}

func TestLoNothingSeenYet(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	ok, err := h.Seen(context.Background())
	if err != nil || ok {
		t.Fatalf("Seen = %v, %v、ほしいのは false, nil", ok, err)
	}
}

func TestLoAfterEndRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	if err := h.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	if h.CanStart() == nil {
		t.Fatal("確定のあとに始められました")
	}
	if h.Commit(context.Background()) == nil {
		t.Fatal("確定のあとに、もう一度確定できました")
	}
	h2 := e.open(t, loLock)
	h2.Close(context.Background())
	if h2.CanStart() == nil {
		t.Fatal("戻しのあとに始められました")
	}
	if h2.Commit(context.Background()) == nil {
		t.Fatal("戻しのあとに確定できました")
	}
	// 終わったあとに見る・数えると、鍵を持つ tx がないのでいつも「待ちなし」になる。黙って通さず断る。
	for _, hh := range []*Holder{h, h2} {
		if _, err := hh.Seen(context.Background()); err == nil {
			t.Fatal("終わったあとに Seen が断りません")
		}
		if _, err := hh.Count(context.Background()); err == nil {
			t.Fatal("終わったあとに Count が断りません")
		}
	}
}

func TestLoDirectCommitRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	if err := h.Tx.Commit(context.Background()); !errors.Is(err, ErrCommitThroughHolder) {
		t.Fatalf("Tx.Commit = %v、ほしいのは ErrCommitThroughHolder", err)
	}
}

// SQL の COMMIT・ROLLBACK を Tx で送って先に終えると、Holder.Commit は (b) を飛ばした確定として断る。
func TestLoSQLCommitRefused(t *testing.T) {
	for _, q := range []string{`COMMIT`, `ROLLBACK`} {
		t.Run(q, func(t *testing.T) {
			e := newLoEnv(t)
			h := e.open(t, loLock)
			if _, err := h.Tx.Exec(context.Background(), q); err != nil {
				t.Fatal(err)
			}
			err := h.Commit(context.Background())
			if err == nil || !strings.Contains(err.Error(), "Holder.Commit を通さずに終わっています") {
				t.Fatalf("Commit = %v、ほしいのは「通さずに終わっています」", err)
			}
		})
	}
}

// COMMIT; BEGIN・COMMIT AND CHAIN は、確定してから別の tx を始めるので、つなぎの状態は「tx の中」のまま。
// 待つ人 2 人の前で行を書きかえてから送ると、(b) を飛ばして確定できてしまう。番号の変わりで断る。
func TestLoSQLCommitChainRefused(t *testing.T) {
	for _, q := range []string{`COMMIT; BEGIN`, `COMMIT AND CHAIN`} {
		t.Run(q, func(t *testing.T) {
			e := newLoEnv(t)
			h := e.open(t, loLock)
			loStart(t, h, e, loLeave, loSetLeft)
			loStart(t, h, e, loReadShrd)
			// 確定する前に行を書きかえ、続けて SQL で確定させる（鍵がここで解け、待つ人が取り合う）。
			if _, err := h.Tx.Exec(context.Background(), `UPDATE m SET status = 'held' WHERE id = 1`); err != nil {
				t.Fatal(err)
			}
			if _, err := h.Tx.Exec(context.Background(), q); err != nil {
				t.Fatal(err)
			}
			err := h.Commit(context.Background())
			if err == nil || !strings.Contains(err.Error(), "別の tx") {
				t.Fatalf("Commit = %v、ほしいのは「別の tx に替わっています」", err)
			}
		})
	}
}

// 文が失敗して tx が中断したときは、「通さずに終わった」と言いまちがえず、失敗を知らせて断る。
func TestLoAbortedTxRefused(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	if _, err := h.Tx.Exec(context.Background(), `SELECT 1 FROM no_such_table`); err == nil {
		t.Fatal("ない表を読めました")
	}
	err := h.Commit(context.Background())
	if err == nil || !strings.Contains(err.Error(), "文が失敗し") {
		t.Fatalf("Commit = %v、ほしいのは「文が失敗し、tx が中断しています」", err)
	}
}

// 確定の前の確かめで DB を読めないとき（打ち切られた ctx など）は、確定しない。戻すと、待つ人は始めた順に通る。
func TestLoCommitReadFailNotCommitted(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, loLock)
	first := loStart(t, h, e, loLeave, loSetLeft)
	second := loStart(t, h, e, loReadShrd)
	if _, err := h.Tx.Exec(context.Background(), loHoldOther); err != nil {
		t.Fatal(err)
	}
	// 打ち切った ctx では、確定の前の確かめの最初の読み（tx の番号）で止まる。(b) の数・表の鍵の読みが失敗する道は、
	// その前の読みが先に止まるので、手では起こせない（どの読みの失敗も、h.done を立てる前・確定の前に返す作り）。
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := h.Commit(ctx); err == nil {
		t.Fatal("確かめを読めないのに確定しました")
	}
	h.Close(context.Background())
	loRecv(t, first)
	if got := loRecv(t, second); got != "left" {
		t.Errorf("戻したあと、2 人目が読んだ status = %q、ほしいのは left", got)
	}
	loWantNotCommitted(t, e)
}

// 道具が使う形：鍵を持つ tx が FOR UPDATE で鍵をかけ、2 人が同じ行を UPDATE する。2 人目は 1 人目の書きかえのあとに書く。
func TestLoUpdatePairKeepOrder(t *testing.T) {
	e := newLoEnv(t)
	h := e.open(t, `SELECT 1 FROM m WHERE id = 1 FOR UPDATE`)
	first := loStart(t, h, e, `UPDATE m SET status = status || '-a' WHERE id = 1`)
	second := loStart(t, h, e, `UPDATE m SET status = status || '-b' WHERE id = 1`, `SELECT status FROM m WHERE id = 1`)
	if err := h.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	loRecv(t, first)
	if got := loRecv(t, second); got != "active-a-b" {
		t.Errorf("status = %q、ほしいのは active-a-b（1 人目のあとに 2 人目）", got)
	}
}

// 待ちは鍵を持つ tx からたどれるものだけを数える。ほかの行・ほかの鍵で待っている人（同時に走るほかのテスト）は混ざらない。
func TestLoOtherWaitsNotCounted(t *testing.T) {
	e := newLoEnv(t)
	// ほかの鍵を持つ tx が id=3 に鍵をかけ、そこに 2 人が待つ。
	other := e.open(t, `SELECT 1 FROM m WHERE id = 3 FOR UPDATE`)
	loStart(t, other, e, `SELECT 1 FROM m WHERE id = 3 FOR NO KEY UPDATE`)
	loStart(t, other, e, `SELECT status FROM m WHERE id = 3 FOR SHARE`)
	h := e.open(t, loLock)
	if n, err := h.Count(context.Background()); err != nil || n != 0 {
		t.Fatalf("Count = %d, %v、ほしいのは 0（ほかの行の待ちを数えている）", n, err)
	}
	only := loStart(t, h, e, loReadShrd)
	if h.Waiting() != 1 {
		t.Fatalf("Waiting = %d、ほしいのは 1", h.Waiting())
	}
	if err := h.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	loRecv(t, only)
}

// 数える設定（track_counts）が切れたつなぎでは、(b) がいつも 0 を見て黙って通るので、開く時点で断る。
func TestLoTrackCountsOffRefused(t *testing.T) {
	e := newLoEnv(t)
	u, err := url.Parse(e.url)
	if err != nil {
		t.Fatal(err)
	}
	// このつなぎだけ設定を切る（空白は %20・= は %3D で書く。+ のままだと、つなぎ先がまちがった名前と読んで、つなぐこと自体が失敗する）。
	u.RawQuery = "options=" + strings.ReplaceAll(url.QueryEscape("-c track_counts=off"), "+", "%20")
	h, err := Open(context.Background(), u.String(), e.pool)
	if err == nil {
		h.Close(context.Background())
		t.Fatal("track_counts が off なのに開けました")
	}
	// つなぐこと自体の失敗で通ってしまわないよう、この部品の断りの文であることまで見る。
	if !strings.Contains(err.Error(), "DB の track_counts が off です") {
		t.Fatalf("エラー = %v、ほしいのは track_counts の断り", err)
	}
}

// 鍵を持つ tx は、見る側とは別の、その tx だけの新しいつなぎで開く（決まり (b) の数に、前の tx の分が混ざらないため）。
// 見る側のつなぎを 1 本にして、そこで先に行を書いておく。部品が見る側のつなぎで tx を開くと、(b) が前の書きかえを数えて
// 断るか、見る問い合わせがつなぎを待って見切りで落ちる。
func TestLoOwnConnection(t *testing.T) {
	e := newLoEnv(t)
	ctx := context.Background()
	u, err := url.Parse(e.url)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Set("pool_max_conns", "1")
	u.RawQuery = q.Encode()
	obs, err := db.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(obs.Close)
	if _, err := obs.Exec(ctx, `UPDATE m SET status = status WHERE id = 3`); err != nil {
		t.Fatal(err)
	}
	h := e.openWith(t, obs, loLock)
	first := loStart(t, h, e, loLeave, loSetLeft)
	second := loStart(t, h, e, loReadShrd)
	if err := h.Commit(ctx); err != nil {
		t.Fatalf("鍵だけの tx の確定が断られました（前のつなぎの書きかえを数えている）: %v", err)
	}
	loRecv(t, first)
	loRecv(t, second)
}

// Drain：見切り（閉じる口）が閉じていれば、返る札・返らない札が混ざっても、全部返らない札でも、必ず返る。
// 1 つ目で見切りに当たっても、2 つ目で止まらない。閉じる口が開いている間は、返る札を全部受け取ってから返る。
func TestLoDrain(t *testing.T) {
	closed := make(chan struct{})
	close(closed)
	mixed := func() []<-chan int {
		ready := make(chan int, 1)
		ready <- 1
		return []<-chan int{ready, make(chan int), make(chan int)}
	}
	allNever := func() []<-chan int { return []<-chan int{make(chan int), make(chan int)} }
	for name, chans := range map[string][]<-chan int{"混ざる": mixed(), "全部返らない": allNever()} {
		returned := make(chan struct{})
		go func() {
			Drain(closed, chans...)
			close(returned)
		}()
		select {
		case <-returned:
		case <-testwait.After(): // 見切り（合否ではない）
			t.Fatalf("%s：Drain が返りません（返らない札で止まっている）", name)
		}
	}
	open := make(chan struct{})
	a, b := make(chan int, 1), make(chan int, 1)
	a <- 1
	b <- 2
	Drain(open, a, b)
	if len(a) != 0 || len(b) != 0 {
		t.Fatalf("受け取っていない札があります（a %d・b %d）", len(a), len(b))
	}
}

// loProductImports は、root の下の本番のファイル（_test.go でない .go）のうち、lockorder を読みこむものと、読んだファイルの数。
func loProductImports(root string) (bad []string, files int, err error) {
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			// node_modules と、隠しフォルダー（.git など）は見ない。見はじめの root（.. など）は飛ばさない。
			if path != root && (d.Name() == "node_modules" || strings.HasPrefix(d.Name(), ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		files++
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, im := range f.Imports {
			if p, _ := strconv.Unquote(im.Path.Value); strings.HasSuffix(p, "/internal/lockorder") {
				bad = append(bad, path)
			}
		}
		return nil
	})
	return bad, files, err
}

// 本番のコード（_test.go でないファイル）は、この部品を読みこまない（テストのためだけの部品なので）。
func TestLoNotImportedByProduct(t *testing.T) {
	bad, files, err := loProductImports(filepath.Join("..", "..")) // server/
	if err != nil {
		t.Fatal(err)
	}
	if len(bad) > 0 {
		t.Fatalf("本番のコードが lockorder を読みこんでいます（テストだけの部品）: %v", bad)
	}
	// 見る範囲が空でないこと（道をまちがえて、何も見ずに通らないため）。
	if files < 10 {
		t.Fatalf("本番の .go ファイルを %d しか読めていません（見る範囲がずれている）", files)
	}
}

// 見つけ方そのもの：別名・ブランク・ドットの import も、_test.go は見ないことも、隠しフォルダーを飛ばすことも確かめる。
func TestLoImportCheckCatches(t *testing.T) {
	root := t.TempDir()
	write := func(rel, body string) {
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	const imp = "\"github.com/pirishiki/raisechat/server/internal/lockorder\""
	write("a/alias.go", "package a\nimport lo "+imp+"\nvar _ = lo.MaxWaiters\n")
	write("b/blank.go", "package b\nimport _ "+imp+"\n")
	write("c/dot.go", "package c\nimport . "+imp+"\nvar _ = MaxWaiters\n")
	write("d/ok_test.go", "package d\nimport "+imp+"\n")
	write(".hidden/x.go", "package x\nimport "+imp+"\n")
	write("e/plain.go", "package e\n")
	bad, files, err := loProductImports(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(bad) != 3 || files != 4 {
		t.Fatalf("見つけたもの = %v（読んだファイル %d）、ほしいのは a・b・c の 3 つ（読むのは 4 つ）", bad, files)
	}
}
