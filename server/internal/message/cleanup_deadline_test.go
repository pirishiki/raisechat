package message

import (
	"context"
	"fmt"
	"github.com/pirishiki/raisechat/server/internal/db"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// Q-288（DB 設計書 5.1 の「サーバーが決めた期限が切れたとき」の段落と、「片づけ × 観点」の表の「止める合図と、ほかの原因の失敗が重なった」列）：
// 置き場 1 件ごとの期限・片づけの最後の 2 文（期限を空に戻す UPDATE・消せた行を外す DELETE）の 10 秒が切れたら、
// 止める合図と重なっても Warn を 1 つ書く。時間切れ（DeadlineExceeded）は打ち切りに数えないため。
//
// 最後の 2 文の 10 秒は定数（fileDeletionEndTimeout）で、縮める口がない。本物の 10 秒を待たずに作るため、
// pgx の QueryTracer（TraceQueryStart が返す札を pgx は使う）で、その文だけ「期限がもう過ぎている札」に差しかえる。
// この札で失敗した文の失敗は、本物の期限切れと同じ形（context.DeadlineExceeded を含む）になる。
// 製品の札（打ち切られない札の 10 秒）そのものは動かさないので、LogFailure に渡る札・印は本番のままである。

// expiredTracer は、条件に合う SQL を、期限がもう過ぎている札で送らせる（DB は止めない）。
type expiredTracer struct {
	mu    sync.Mutex
	match func(sql string) bool
	hits  int
}

func (x *expiredTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if !x.match(data.SQL) {
		return ctx
	}
	x.mu.Lock()
	x.hits++
	x.mu.Unlock()
	// 切れたあとの形の札（Err が DeadlineExceeded・Done が閉じている）。時計に頼らずに作る。
	return expiredCtx{Context: ctx, done: closedDone}
}

func (x *expiredTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (x *expiredTracer) count() int {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.hits
}

// expiredService は、tr を付けた別のつなぎで動く Service（置き場は st）。
func expiredService(t *testing.T, tr *expiredTracer, st storage.Store) *Service {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.Tracer = tr
	sqlwatch.Attach(cfg)
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	svc := NewService(pool)
	svc.SetStore(st)
	return svc
}

const (
	warnRemoveFailed = "置き場からファイルを消せませんでした。次の回にもう一度試します"
	warnLeaseBack    = "消せなかった名前の期限を戻せませんでした。期限のあとに、もう一度試します"
	warnQueueFailed  = "置き場の片づけに失敗しました"
)

// expireLeases は、取った行の「処理中の期限」を過ぎた時刻にする（本物は 1 時間たつと、ほかの片づけが取り直せる）。
func expireLeases(t *testing.T, e atcEnv, keys []string) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(),
		`UPDATE file_deletions SET locked_until = clock_timestamp() - interval '1 second' WHERE object_key = ANY($1)`, keys); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupDeadlineQ288(t *testing.T) {
	// 待ち行列に 2 つ（古い順に k1・k2）。k1 が先に置き場へ消しに行かれる。
	setup := func(t *testing.T, e atcEnv) (keys []string) {
		t.Helper()
		k1, k2 := "dl-s1-"+tKey(), "dl-s2-"+tKey()
		stopPut(t, e, k1)
		stopPut(t, e, k2)
		atcQueueFirst(t, e, k1)
		if _, err := e.pool.Exec(context.Background(), `INSERT INTO file_deletions (object_key, created_at, locked_until) VALUES ($1, '1970-01-02', NULL)`, k2); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE object_key = $1`, k2)
		})
		return []string{k1, k2}
	}
	leased := func(t *testing.T, e atcEnv, keys []string) int {
		return tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = ANY($1) AND locked_until IS NOT NULL`, keys)
	}
	remaining := func(t *testing.T, e atcEnv, keys []string) int {
		return tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = ANY($1)`, keys)
	}

	// 置き場 1 件ごとの期限（fileDeletionTimeout）が切れた（Remove が DeadlineExceeded）× 止める合図 → Warn 1 つ。
	t.Run("止める合図と重なって、置き場 1 件ごとの期限が切れた（Remove が DeadlineExceeded）→ Warn 1 つ・期限は空・次の回で消える", func(t *testing.T) {
		e := atcNew(t, false)
		e.lockQueue(t)
		lg := testlog.Capture(t)
		keys := setup(t, e)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var called []string
		st := &hookStore{Memory: e.store, remove: func(_ context.Context, key string) error {
			if key == keys[0] || key == keys[1] {
				called = append(called, key)
				cancel() // 期限が切れたのと同じころに、止める合図が来る
				return fmt.Errorf("置き場から消せません: %w", context.DeadlineExceeded)
			}
			return nil
		}}
		e.svc.SetStore(st)
		e.svc.runFileDeletions(ctx)
		e.svc.SetStore(e.store)
		if ctx.Err() == nil {
			t.Fatal("止める合図が出ていない（確かめになっていない）")
		}
		if len(called) != 1 {
			t.Errorf("置き場へ消しに行った数 = %d、ほしいのは 1（合図のあとは行かない）", len(called))
		}
		if n := len(lg.Find(slog.LevelWarn, warnRemoveFailed)); n != 1 {
			t.Errorf("Warn「%s」= %d 件、ほしいのは 1 件（時間切れは打ち切りに数えない）\n%s", warnRemoveFailed, n, lg.Dump())
		}
		if n := warnCount(lg); n != 1 {
			t.Errorf("Warn・Error の総数 = %d 件、ほしいのは 1 件（止める合図で並べない）\n%s", n, lg.Dump())
		}
		if n := leased(t, e, keys); n != 0 {
			t.Errorf("期限が残っている行が %d 個（次の回がすぐ取れない）", n)
		}
		if n := remaining(t, e, keys); n != 2 {
			t.Errorf("待ち行列に残っているのは 2 個のはずが %d 個", n)
		}
		e.svc.runFileDeletions(context.Background())
		if n := remaining(t, e, keys); n != 0 {
			t.Errorf("次の回でも %d 個残っている", n)
		}
	})

	// 置き場 1 件ごとの期限が切れた × 止める合図なし（Warn 1 つ。止める合図の前の列と同じ）。
	t.Run("止める合図の前に、置き場 1 件ごとの期限が切れた（Remove が DeadlineExceeded）→ Warn 1 つ", func(t *testing.T) {
		e := atcNew(t, false)
		e.lockQueue(t)
		lg := testlog.Capture(t)
		keys := setup(t, e)
		st := &hookStore{Memory: e.store, remove: func(_ context.Context, key string) error {
			if key == keys[0] {
				return fmt.Errorf("置き場から消せません: %w", context.DeadlineExceeded)
			}
			return e.store.Remove(context.Background(), key)
		}}
		e.svc.SetStore(st)
		e.svc.runFileDeletions(context.Background())
		e.svc.SetStore(e.store)
		if n := len(lg.Find(slog.LevelWarn, warnRemoveFailed)); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
		if n := remaining(t, e, keys); n != 1 {
			t.Errorf("消せなかった 1 個だけが残るはずが %d 個", n)
		}
	})

	// 片づけの最後の 2 文のうち、期限を空に戻す UPDATE が（打ち切られない札の）10 秒で切れた × 止める合図。
	t.Run("止める合図と重なって、期限を空に戻す UPDATE が 10 秒で切れた → Warn 1 つ・行は残り、期限のあとに取り直せる", func(t *testing.T) {
		e := atcNew(t, false)
		e.lockQueue(t)
		lg := testlog.Capture(t)
		keys := setup(t, e)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		tr := &expiredTracer{match: func(sql string) bool { return strings.Contains(sql, "SET locked_until = NULL") }}
		// 置き場は、止める合図による打ち切り（Canceled）で失敗する → Warn は書かない。書くのは UPDATE の期限切れだけ。
		st := &hookStore{Memory: e.store, remove: func(_ context.Context, key string) error {
			if key == keys[0] {
				cancel()
				return fmt.Errorf("置き場から消せません: %w", context.Canceled)
			}
			return nil
		}}
		svc := expiredService(t, tr, st)
		svc.runFileDeletions(ctx)
		if ctx.Err() == nil {
			t.Fatal("止める合図が出ていない（確かめになっていない）")
		}
		if tr.count() == 0 {
			t.Fatal("期限を空に戻す UPDATE まで届いていない（確かめになっていない）")
		}
		if n := len(lg.Find(slog.LevelWarn, warnLeaseBack)); n != 1 {
			t.Errorf("Warn「%s」= %d 件、ほしいのは 1 件（10 秒の時間切れは、止める合図と重なっても書く）\n%s", warnLeaseBack, n, lg.Dump())
		}
		if n := warnCount(lg); n != 1 {
			t.Errorf("Warn・Error の総数 = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
		if n := remaining(t, e, keys); n != 2 {
			t.Errorf("行は残るはずが %d 個", n)
		}
		if n := leased(t, e, keys); n != 2 {
			t.Errorf("UPDATE が失敗したので、期限は付いたままのはずが %d 個", n)
		}
		// 期限（本物は 1 時間）が過ぎたら、次の回が取り直して消せる。
		expireLeases(t, e, keys)
		e.svc.runFileDeletions(context.Background())
		if n := remaining(t, e, keys); n != 0 {
			t.Errorf("期限のあとの回でも %d 個残っている", n)
		}
	})

	// 最後の 2 文のうち、消せた行を外す DELETE が 10 秒で切れた × 止める合図。
	t.Run("止める合図と重なって、消せた行を外す DELETE が 10 秒で切れた → Warn 1 つ・行は残り、期限のあとに取り直せる", func(t *testing.T) {
		e := atcNew(t, false)
		e.lockQueue(t)
		lg := testlog.Capture(t)
		keys := setup(t, e)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		tr := &expiredTracer{match: func(sql string) bool {
			return strings.Contains(sql, "DELETE FROM file_deletions f") && strings.Contains(sql, "unnest")
		}}
		// k1 は置き場から消せる（消せた直後に止める合図が来る）。k2 は合図のあとなので消しに行かない。
		st := &hookStore{Memory: e.store, remove: func(_ context.Context, key string) error {
			if key == keys[0] {
				err := e.store.Remove(context.Background(), key)
				cancel()
				return err
			}
			return nil
		}}
		svc := expiredService(t, tr, st)
		svc.runFileDeletions(ctx)
		if ctx.Err() == nil {
			t.Fatal("止める合図が出ていない（確かめになっていない）")
		}
		if tr.count() == 0 {
			t.Fatal("消せた行を外す DELETE まで届いていない（確かめになっていない）")
		}
		if n := len(lg.Find(slog.LevelWarn, warnQueueFailed)); n != 1 {
			t.Errorf("Warn「%s」= %d 件、ほしいのは 1 件（10 秒の時間切れは、止める合図と重なっても書く）\n%s", warnQueueFailed, n, lg.Dump())
		}
		if n := warnCount(lg); n != 1 {
			t.Errorf("Warn・Error の総数 = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
		if _, ok := e.store.Get(keys[0]); ok {
			t.Error("置き場からは消せているはず")
		}
		if n := remaining(t, e, keys[:1]); n != 1 {
			t.Errorf("外す DELETE が失敗したので、k1 の行は残るはずが %d 個", n)
		}
		// 期限のあとの回：置き場にはもうないので、もう一度消しても害はなく、行が外れる。
		expireLeases(t, e, keys)
		e.svc.runFileDeletions(context.Background())
		if n := remaining(t, e, keys); n != 0 {
			t.Errorf("期限のあとの回でも %d 個残っている", n)
		}
	})
}

// 起こりえないマス（理由）：
//   - 「期限を空に戻す UPDATE が打ち切られない札の 10 秒で切れた × 止める合図なし」は、止める合図の前でも同じ口（LogFailure）が Warn を書くだけで、
//     「止める合図の前に別の原因で失敗」（cleanup_stop_scene_test.go）と同じ形になる。時間切れかどうかで分かれる所は LogFailure の 1 か所なので、
//     reqctx の watchstop_test.go が、合図の前後・エラーの 3 種類の全マスで確かめている。
//   - err が errors.Join（時間切れ＋打ち切り）の片づけ：置き場・DB が両方を含むエラーを返す作りはない（reqctx 側のマスで確かめ済み）。

// closedDone は、閉じてある chan（切れた札の Done）。
var closedDone = func() chan struct{} { c := make(chan struct{}); close(c); return c }()

// expiredCtx は、期限が切れたあとの札（Err が context.DeadlineExceeded）。
type expiredCtx struct {
	context.Context
	done chan struct{}
}

func (e expiredCtx) Done() <-chan struct{} { return e.done }
func (e expiredCtx) Err() error            { return context.DeadlineExceeded }
