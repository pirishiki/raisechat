package message

import (
	"context"
	"errors"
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
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// DB 設計書 5.1 の「片づけ（定期的な処理）× 観点」の表（message の行）と、機能定義書 2.5 の `WatchStop`。
//   行：消す待ち行列（runFileDeletions）／入れ終わらない添付（runUnsentCleanup の 1 つ目。Q-287）／送らなかった添付（同 2 つ目）／
//       取り消したアップロードの記録（同 3 つ目）／保存しなかったアバター（同 4 つ目）
//   列：止める合図が来る前／止める合図で SQL・置き場が打ち切られた／止める合図と、ほかの原因の失敗が重なった
//       （表の「片づけ同士・アップロードと重なる」の列は、cleanup_lease_test.go・cleanup_stuck_test.go などが持つ）
// 加えて、表の外の場面として、止める合図の前にほかの原因で失敗したときは Warn を 1 つ書くことも確かめる（「前」の列の失敗の行）。
//
// 止める合図で SQL が打ち切られた形は、SQL を送る直前に合図（ctx を切る）を出して作る（pgx の道具 QueryTracer）。
// 「ほかの原因の失敗」は、SQL を送る直前に DB へのつなぎ（net.Conn）を閉じて作り、その失敗が返った直後に合図を出す
// （失敗が先・合図があと。LogFailure が見るときには、合図が来ている形）。
// 作った側のプログラムは、呼ぶ名前（runFileDeletions・runUnsentCleanup・WatchStop まわり）を確かめるためにだけ見た。

type cutMode int

const (
	cutCancelAtStart   cutMode = iota // 送る直前に、止める合図を出す（SQL は打ち切られる）
	cutBreakConn                      // 送る直前に、つなぎを閉じる（ほかの原因の失敗。合図は出さない）
	cutBreakThenCancel                // つなぎを閉じ、失敗が返った直後に止める合図を出す（失敗と合図が重なる）
)

// cutTracer は、条件に合う SQL の最初の 1 回だけ、mode のとおりに仕掛ける。
type cutTracer struct {
	mu     sync.Mutex
	match  func(sql string) bool
	mode   cutMode
	cancel context.CancelFunc
	fired  bool
	armed  bool
	hits   int
}

func (c *cutTracer) TraceQueryStart(ctx context.Context, conn *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.match(data.SQL) {
		return ctx
	}
	c.hits++
	if c.fired {
		return ctx
	}
	c.fired = true
	switch c.mode {
	case cutCancelAtStart:
		c.cancel()
	case cutBreakConn:
		_ = conn.PgConn().Conn().Close()
	case cutBreakThenCancel:
		_ = conn.PgConn().Conn().Close()
		c.armed = true
	}
	return ctx
}

func (c *cutTracer) TraceQueryEnd(_ context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.armed && data.Err != nil {
		c.armed = false
		c.cancel()
	}
}

// tracedService は、tr を付けた別のつなぎで動く Service（置き場は e と同じ）。
func tracedService(t *testing.T, e atcEnv, tr *cutTracer, st storage.Store) *Service {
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

// hookStore は、置き場の消す操作だけを差しかえる置き場。
type hookStore struct {
	*storage.Memory
	remove func(ctx context.Context, key string) error
}

func (h *hookStore) Remove(ctx context.Context, key string) error {
	return h.remove(ctx, key)
}

// 1 つの行（片づけの対象）の場面。setup が対象の行を作り、片づけられたかを返す関数を返す。
type cleanScene struct {
	name    string
	setup   func(t *testing.T, e atcEnv) (deleted func() bool)
	run     func(s *Service, ctx context.Context)
	match   func(sql string) bool
	warnMsg string
}

func runUnsent(s *Service, ctx context.Context) { s.runUnsentCleanup(ctx) }

func cleanScenes() []cleanScene {
	return []cleanScene{
		{
			name: "消す待ち行列",
			setup: func(t *testing.T, e atcEnv) func() bool {
				k := "stop-q-" + tKey()
				stopPut(t, e, k)
				atcQueueFirst(t, e, k)
				return func() bool {
					_, ok := e.store.Get(k)
					return !e.queued(t, k) && !ok
				}
			},
			run:     func(s *Service, ctx context.Context) { s.runFileDeletions(ctx) },
			match:   func(sql string) bool { return strings.Contains(sql, "WITH picked AS MATERIALIZED") },
			warnMsg: "置き場の片づけに失敗しました",
		},
		{
			name: "入れ終わらない添付（Q-287）",
			setup: func(t *testing.T, e atcEnv) func() bool {
				id, _ := e.stuckRow(t, 120)
				return func() bool { return !e.exists(t, id) }
			},
			run: runUnsent,
			match: func(sql string) bool {
				return strings.Contains(sql, "DELETE FROM attachments") && strings.Contains(sql, "NOT ready")
			},
			warnMsg: "入れ終わっていない添付の片づけに失敗しました",
		},
		{
			name: "送らなかった添付",
			setup: func(t *testing.T, e atcEnv) func() bool {
				a := e.png(t, e.w.a)
				e.age(t, a.ID, 25)
				return func() bool { return !e.exists(t, a.ID) }
			},
			run: runUnsent,
			match: func(sql string) bool {
				return strings.Contains(sql, "DELETE FROM attachments") && !strings.Contains(sql, "NOT ready")
			},
			warnMsg: "送らなかった添付の片づけに失敗しました",
		},
		{
			name: "取り消したアップロードの記録",
			setup: func(t *testing.T, e atcEnv) func() bool {
				key := tKey()
				if _, err := e.pool.Exec(context.Background(),
					`INSERT INTO upload_cancels (uploader_id, upload_key, created_at) VALUES ($1, $2, clock_timestamp() - interval '25 hours')`, e.w.a, key); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					_, _ = e.pool.Exec(context.Background(), `DELETE FROM upload_cancels WHERE upload_key = $1`, key)
				})
				return func() bool {
					return tCount(t, e.pool, `SELECT count(*) FROM upload_cancels WHERE upload_key = $1`, key) == 0
				}
			},
			run:     runUnsent,
			match:   func(sql string) bool { return strings.Contains(sql, "DELETE FROM upload_cancels") },
			warnMsg: "取り消したアップロードの記録の片づけに失敗しました",
		},
		{
			name: "保存しなかったアバター",
			setup: func(t *testing.T, e atcEnv) func() bool {
				key := "stop-av-" + tKey()
				var id int64
				if err := e.pool.QueryRow(context.Background(),
					`INSERT INTO avatar_uploads (user_id, object_key, content_type, ready, created_at)
					 VALUES ($1, $2, 'image/png', false, clock_timestamp() - interval '25 hours') RETURNING id`, e.w.a, key).Scan(&id); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					_, _ = e.pool.Exec(context.Background(), `DELETE FROM avatar_uploads WHERE id = $1`, id)
					_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE object_key = $1`, key)
				})
				return func() bool { return tCount(t, e.pool, `SELECT count(*) FROM avatar_uploads WHERE id = $1`, id) == 0 }
			},
			run:     runUnsent,
			match:   func(sql string) bool { return strings.Contains(sql, "DELETE FROM avatar_uploads") },
			warnMsg: "保存しなかったアバターの片づけに失敗しました",
		},
	}
}

func warnCount(lg *testlog.Log) int {
	return len(lg.AtLevel(slog.LevelWarn)) + len(lg.AtLevel(slog.LevelError))
}

func TestCleanupStopMatrix(t *testing.T) {
	for _, sc := range cleanScenes() {
		t.Run(sc.name, func(t *testing.T) {
			// 列「止める合図が来る前」：消す。Warn なし。
			t.Run("止める合図の前 → 消す・Warn なし", func(t *testing.T) {
				e := atcNew(t, false)
				e.lockQueue(t)
				lg := testlog.Capture(t)
				deleted := sc.setup(t, e)
				sc.run(e.svc, context.Background())
				if !deleted() {
					t.Error("片づけの対象が、片づけで消えていない")
				}
				if n := warnCount(lg); n != 0 {
					t.Errorf("Warn・Error が %d 件\n%s", n, lg.Dump())
				}
			})
			// 表の外：止める合図の前に、ほかの原因（つなぎの失敗）で失敗 → Warn 1 つ（失敗は隠さない）。
			t.Run("止める合図の前に別の原因で失敗 → Warn 1 つ", func(t *testing.T) {
				e := atcNew(t, false)
				e.lockQueue(t)
				lg := testlog.Capture(t)
				deleted := sc.setup(t, e)
				tr := &cutTracer{match: sc.match, mode: cutBreakConn}
				svc := tracedService(t, e, tr, e.store)
				sc.run(svc, context.Background())
				if n := len(lg.Find(slog.LevelWarn, sc.warnMsg)); n != 1 {
					t.Errorf("Warn「%s」= %d 件、ほしいのは 1 件\n%s", sc.warnMsg, n, lg.Dump())
				}
				if deleted() {
					t.Error("失敗したのに、対象が消えている（確かめになっていない）")
				}
			})
			// 列「止める合図で SQL が打ち切られた」：Warn なし。対象は消えずに残る（次の起動の回で消える）。
			t.Run("止める合図で SQL が打ち切られた → Warn なし・残りは次の回", func(t *testing.T) {
				e := atcNew(t, false)
				e.lockQueue(t)
				lg := testlog.Capture(t)
				deleted := sc.setup(t, e)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				tr := &cutTracer{match: sc.match, mode: cutCancelAtStart, cancel: cancel}
				svc := tracedService(t, e, tr, e.store)
				sc.run(svc, ctx)
				if tr.hits == 0 {
					t.Fatal("対象の SQL まで届いていない（確かめになっていない）")
				}
				if n := warnCount(lg); n != 0 {
					t.Errorf("止めただけなのに Warn・Error が %d 件\n%s", n, lg.Dump())
				}
				if deleted() {
					t.Error("打ち切られた SQL のはずが、対象が消えている")
				}
				// 次の起動の回（打ち切られない札）で、残りが消える。
				sc.run(e.svc, context.Background())
				if !deleted() {
					t.Error("次の回でも消えない")
				}
			})
			// 列「止める合図と、ほかの原因の失敗が重なった」：Warn を 1 つ書く。
			t.Run("止める合図と、ほかの原因の失敗が重なった → Warn 1 つ", func(t *testing.T) {
				e := atcNew(t, false)
				e.lockQueue(t)
				lg := testlog.Capture(t)
				_ = sc.setup(t, e)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				tr := &cutTracer{match: sc.match, mode: cutBreakThenCancel, cancel: cancel}
				svc := tracedService(t, e, tr, e.store)
				sc.run(svc, ctx)
				if ctx.Err() == nil {
					t.Fatal("止める合図が出ていない（確かめになっていない）")
				}
				if n := len(lg.Find(slog.LevelWarn, sc.warnMsg)); n != 1 {
					t.Errorf("Warn「%s」= %d 件、ほしいのは 1 件\n%s", sc.warnMsg, n, lg.Dump())
				}
				if n := warnCount(lg); n != 1 {
					t.Errorf("Warn・Error の総数 = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
				}
			})
		})
	}
}

// 消す待ち行列 × 置き場の失敗（SQL でなく置き場が打ち切られる／故障する）。runFileDeletions の入り口から。
func TestFileDeletionQueueStoreCuts(t *testing.T) {
	setup := func(t *testing.T, e atcEnv) (keys []string) {
		t.Helper()
		k1, k2 := "stop-s1-"+tKey(), "stop-s2-"+tKey()
		stopPut(t, e, k1)
		stopPut(t, e, k2)
		atcQueueFirst(t, e, k1)
		// k2 は k1 のあとの古い日付（片づけは古い順に取る）。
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

	t.Run("止める合図で置き場の読み書きが打ち切られた（Canceled を含む）→ Warn なし・期限は空・次の回で消える", func(t *testing.T) {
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
				cancel()
				return fmt.Errorf("置き場から消せません: %w", context.Canceled)
			}
			return nil
		}}
		e.svc.SetStore(st)
		e.svc.runFileDeletions(ctx)
		if n := warnCount(lg); n != 0 {
			t.Errorf("止めただけなのに Warn・Error が %d 件\n%s", n, lg.Dump())
		}
		if len(called) != 1 {
			t.Errorf("置き場へ消しに行った数 = %d、ほしいのは 1（合図のあとは行かない）", len(called))
		}
		if n := leased(t, e, keys); n != 0 {
			t.Errorf("期限が残っている行が %d 個（次の回がすぐ取れない）", n)
		}
		if n := remaining(t, e, keys); n != 2 {
			t.Errorf("待ち行列に残っているのは 2 個のはずが %d 個", n)
		}
		e.svc.SetStore(e.store)
		e.svc.runFileDeletions(context.Background())
		if n := remaining(t, e, keys); n != 0 {
			t.Errorf("次の回でも %d 個残っている", n)
		}
	})

	t.Run("止める合図と、置き場の故障が重なった（Canceled を含まない）→ Warn 1 つ・期限は空", func(t *testing.T) {
		e := atcNew(t, false)
		e.lockQueue(t)
		lg := testlog.Capture(t)
		keys := setup(t, e)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		st := &hookStore{Memory: e.store, remove: func(_ context.Context, key string) error {
			if key == keys[0] {
				cancel() // 消している最中に止める合図
				return errors.New("置き場が壊れた")
			}
			return nil
		}}
		e.svc.SetStore(st)
		e.svc.runFileDeletions(ctx)
		e.svc.SetStore(e.store)
		if n := len(lg.Find(slog.LevelWarn, "置き場からファイルを消せませんでした。次の回にもう一度試します")); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件（置き場の故障は、合図と重なっても書く）\n%s", n, lg.Dump())
		}
		if n := leased(t, e, keys); n != 0 {
			t.Errorf("期限が残っている行が %d 個", n)
		}
	})

	t.Run("止める合図の前に置き場が故障 → Warn 1 つ・期限は空に戻す", func(t *testing.T) {
		e := atcNew(t, false)
		e.lockQueue(t)
		lg := testlog.Capture(t)
		keys := setup(t, e)
		st := &hookStore{Memory: e.store, remove: func(_ context.Context, key string) error {
			if key == keys[0] {
				return errors.New("置き場が壊れた")
			}
			return e.store.Remove(context.Background(), key)
		}}
		e.svc.SetStore(st)
		e.svc.runFileDeletions(context.Background())
		e.svc.SetStore(e.store)
		if n := len(lg.Find(slog.LevelWarn, "置き場からファイルを消せませんでした。次の回にもう一度試します")); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
		if n := leased(t, e, keys); n != 0 {
			t.Errorf("期限が残っている行が %d 個", n)
		}
		if n := remaining(t, e, keys); n != 1 {
			t.Errorf("消せなかった 1 個だけが残るはずが %d 個", n)
		}
	})
}

// 起こりえないマス（コメントで理由を書いて飛ばす）：
//   - 「消す待ち行列 × 片づけ同士・アップロードと重なる」は cleanup_lease_test.go（SKIP LOCKED と期限）が持つ。ここでは繰り返さない。
//   - 「ログインの札（auth、1 日ごと）」の行は message ではないので、ここでは見ない。

// 片づけのループ全体（RunCleanupLoop）の入り口からも、止める合図で Warn が並ばない。
func TestRunCleanupLoopStopSignalNoWarn(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	lg := testlog.Capture(t)
	_ = cleanScenes()[1].setup(t, e) // 入れ終わらない添付を 1 つ
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// 入れ終わらない添付の SQL を送る直前に止める合図を出す。起動直後の 1 回（runUnsentCleanup）の中で打ち切られる。
	tr := &cutTracer{match: cleanScenes()[1].match, mode: cutCancelAtStart, cancel: cancel}
	svc := tracedService(t, e, tr, e.store)
	done := make(chan struct{})
	go func() {
		svc.RunCleanupLoop(ctx)
		close(done)
	}()
	select {
	case <-done:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("止める合図のあとも、片づけのループが返らない")
	}
	if tr.hits == 0 {
		t.Fatal("対象の SQL まで届いていない（確かめになっていない）")
	}
	if n := warnCount(lg); n != 0 {
		t.Errorf("止めただけなのに Warn・Error が %d 件\n%s", n, lg.Dump())
	}
}
