package profile

import (
	"bytes"
	"context"
	"errors"
	"io"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// アバターのアップロードで、行が消えた時に、置き場の名前がいつ消されるか（docs/matrix-large-upload.md の「アバターでちがうマス」）。
// どの道で消えても、名前は 10 分待つ。

// hookedStore は、入れる途中に割りこめる、まねの置き場。
type hookedStore struct {
	*storage.Memory
	key string
	put func(ctx context.Context, store func() error) error
}

func (h *hookedStore) Put(ctx context.Context, key string, r io.Reader, size int64, ct string) error {
	h.key = key
	return h.put(ctx, func() error { return h.Memory.Put(context.Background(), key, r, size, ct) })
}

// nameWait は、待ち行列の名前がいつ消されるか。
func (e makingEnv) nameWait(t *testing.T, key string) string {
	t.Helper()
	var given *float64 // 入れた時に付いた長さ（PC が詰まっても変わらない）
	err := e.s.pool.QueryRow(t.Context(),
		`SELECT extract(epoch FROM locked_until - created_at)::float8 FROM file_deletions WHERE object_key = $1`, key).Scan(&given)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return "なし"
	case err != nil:
		t.Fatal(err)
	case given == nil:
		return "すぐ"
	case *given > 590 && *given < 660:
		return "10 分"
	}
	return "半端"
}

// lockQueue は、消す待ち行列（file_deletions）を見るテストを、パッケージをまたいで 1 つずつにする（message の atcQueueKey と同じ鍵）。
// 取らないと、message のテストの片づけが、見る前に名前を外す・期限を付ける。テストが終わると外れる。
func (e makingEnv) lockQueue(t *testing.T) {
	t.Helper()
	conn, err := e.s.pool.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(context.Background(), `SELECT pg_advisory_lock($1)`, int64(8800160001)); err != nil {
		conn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = conn.Exec(context.Background(), `SELECT pg_advisory_unlock($1)`, int64(8800160001))
		conn.Release()
	})
}

// 行が消えていた（使っていないと分かっている）のに、名前の入れ直しが DB の故障で失敗した時も、ファイルはその場で消す。
func TestAvatarGoneRequeueFails(t *testing.T) {
	e := newMakingEnv(t)
	e.lockQueue(t)
	close(e.going)
	uid := e.person(t)
	st := &hookedStore{Memory: storage.NewMemory()}
	// 確かめる側とは別のつなぎにする（待っている文のつなぎを切るため）。
	pool := e.s.pool
	other, err := db.Open(testwait.Context(t), testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(other.Close)
	e.s = NewService(other, st)
	ctx := context.Background()
	done := make(chan struct{})
	st.put = func(_ context.Context, store func() error) error {
		if _, err := pool.Exec(ctx, `DELETE FROM avatar_uploads WHERE object_key = $1`, st.key); err != nil {
			return err
		}
		if _, err := pool.Exec(ctx, `DELETE FROM file_deletions WHERE object_key = $1`, st.key); err != nil {
			return err
		}
		// 同じ名前を、確定しないまま入れておく。入れ直しの文が待つので、そのつなぎを切る。
		tx, err := pool.Begin(ctx)
		if err != nil {
			return err
		}
		var pid, waiter int32
		if err := tx.QueryRow(ctx, `INSERT INTO file_deletions (object_key) VALUES ($1) RETURNING pg_backend_pid()`, st.key).Scan(&pid); err != nil {
			return errors.Join(err, tx.Rollback(ctx))
		}
		go func() {
			defer close(done)
			defer func() { _ = tx.Rollback(ctx) }()
			giveUp := testwait.After()
			for pool.QueryRow(ctx, `SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, pid).Scan(&waiter) != nil {
				select {
				case <-giveUp:
					t.Error("入れ直しの文が、待っていない")
					return
				default:
				}
			}
			if _, err := pool.Exec(ctx, `SELECT pg_terminate_backend($1)`, waiter); err != nil {
				t.Error(err)
			}
		}()
		return store()
	}
	if _, err := e.s.Upload(testwait.Context(t), uid, bytes.NewReader(e.pic)); !errors.Is(err, ErrUploadUnavailable) {
		t.Errorf("err = %v", err)
	}
	<-done
	if _, ok := st.Get(st.key); ok {
		t.Error("名前がどこにもないファイルが、置き場に残った")
	}
}

func TestAvatarNameWait(t *testing.T) {
	broken := errors.New("置き場の故障のまね")
	for _, c := range []struct {
		name string
		// put は、置き場に入れる間のふるまい。before は、前の保存前のアバターの番号。
		put    func(e makingEnv, uid int64, leave func()) func(ctx context.Context, store func() error) error
		wantOK bool
		is     error
		wait   string
		file   bool
	}{
		{"E5/S2 置き場の失敗", func(makingEnv, int64, func()) func(context.Context, func() error) error {
			return func(context.Context, func() error) error { return broken }
		}, false, ErrStorage, "10 分", false},
		{"E1/S3 入ったあとに去る", func(_ makingEnv, _ int64, leave func()) func(context.Context, func() error) error {
			return func(ctx context.Context, store func() error) error { _ = store(); leave(); return ctx.Err() }
		}, false, context.Canceled, "10 分", true},
		{"E1/S5 使えるようにする前に去る", func(_ makingEnv, _ int64, leave func()) func(context.Context, func() error) error {
			return func(_ context.Context, store func() error) error { err := store(); leave(); return err }
		}, false, context.Canceled, "10 分", false},
		{"E1/S2 次を選び直した", func(e makingEnv, uid int64, _ func()) func(context.Context, func() error) error {
			return func(ctx context.Context, _ func() error) error {
				_, done := e.s.gate.enter(context.Background(), uid)
				defer done()
				return ctx.Err()
			}
		}, false, ErrUploadUnavailable, "10 分", false},
		{"E8/S2 途中で行が消えた", func(e makingEnv, uid int64, _ func()) func(context.Context, func() error) error {
			return func(_ context.Context, store func() error) error {
				if _, err := e.s.pool.Exec(context.Background(), `DELETE FROM avatar_uploads WHERE user_id = $1 AND NOT ready`, uid); err != nil {
					return err
				}
				return store()
			}
		}, false, ErrUploadUnavailable, "10 分", false},
		{"E15/S7 行も名前も外れたあとに入り、返事だけが切れた", func(e makingEnv, uid int64, _ func()) func(context.Context, func() error) error {
			return func(_ context.Context, store func() error) error {
				var key string
				if err := e.s.pool.QueryRow(context.Background(), `DELETE FROM avatar_uploads WHERE user_id = $1 AND NOT ready RETURNING object_key`, uid).Scan(&key); err != nil {
					return err
				}
				if _, err := e.s.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE object_key = $1`, key); err != nil {
					return err
				}
				_ = store()
				return broken
			}
		}, false, ErrStorage, "10 分", true},
		{"失敗と思っていても、使っている画像は消さない", func(e makingEnv, uid int64, _ func()) func(context.Context, func() error) error {
			return func(_ context.Context, store func() error) error {
				// 結果が分からない間に、保存まで済んでいた形（行は消え、名前は users にある）。
				if err := store(); err != nil {
					return err
				}
				_, err := e.s.pool.Exec(context.Background(), `UPDATE users SET avatar_content_type = 'image/png',
					avatar_key = (SELECT object_key FROM avatar_uploads WHERE user_id = $1 AND NOT ready) WHERE id = $1`, uid)
				if err != nil {
					return err
				}
				_, err = e.s.pool.Exec(context.Background(), `DELETE FROM avatar_uploads WHERE user_id = $1 AND NOT ready`, uid)
				return err
			}
		}, false, ErrUploadUnavailable, "なし", true},
		{"成功", func(makingEnv, int64, func()) func(context.Context, func() error) error {
			return func(_ context.Context, store func() error) error { return store() }
		}, true, nil, "なし", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newMakingEnv(t)
			e.lockQueue(t)
			close(e.going)
			uid := e.person(t)
			st := &hookedStore{Memory: storage.NewMemory()}
			e.s = NewService(e.s.pool, st)
			// 前の保存前のアバター。新しいのが失敗したら、残っていないといけない（Q-207）。
			st.put = func(_ context.Context, store func() error) error { return store() }
			prev, err := e.s.Upload(testwait.Context(t), uid, bytes.NewReader(e.pic))
			if err != nil {
				t.Fatal(err)
			}
			prevKey := st.key
			ctx, leave := context.WithCancel(testwait.Context(t))
			defer leave()
			st.put = c.put(e, uid, leave)
			_, err = e.s.Upload(ctx, uid, bytes.NewReader(e.pic))
			if (err == nil) != c.wantOK || (c.is != nil && !errors.Is(err, c.is)) {
				t.Errorf("err = %v、ほしいのは %v", err, c.is)
			}
			if got := e.nameWait(t, st.key); got != c.wait {
				t.Errorf("名前 = %s、ほしいのは %s", got, c.wait)
			}
			if _, ok := st.Get(st.key); ok != c.file {
				t.Errorf("ファイルがある = %v、ほしいのは %v", ok, c.file)
			}
			ready, n := e.rows(t, uid)
			if n != 1 || (ready == prev.ID) == c.wantOK {
				t.Errorf("使える番号 = %d（前は %d）・行 = %d", ready, prev.ID, n)
			}
			if c.wantOK {
				// 前の分も、「画像を外す」も同じ。
				if got := e.nameWait(t, prevKey); got != "10 分" {
					t.Errorf("前の分の名前 = %s、10 分待つはず", got)
				}
				if err := e.s.RemoveUpload(t.Context(), uid, ready); err != nil {
					t.Fatal(err)
				}
				if got := e.nameWait(t, st.key); got != "10 分" {
					t.Errorf("外した分の名前 = %s、10 分待つはず", got)
				}
				// 保存したアバターを替えた・外した時（users のトリガー）も同じ。
				saved := "atw-saved-" + st.key
				for _, q := range []string{
					`UPDATE users SET avatar_key = $2, avatar_content_type = 'image/png' WHERE id = $1`,
					`UPDATE users SET avatar_key = NULL, avatar_content_type = NULL WHERE id = $1 AND avatar_key = $2`,
				} {
					if _, err := e.s.pool.Exec(t.Context(), q, uid, saved); err != nil {
						t.Fatal(err)
					}
				}
				if got := e.nameWait(t, saved); got != "10 分" {
					t.Errorf("保存していた分の名前 = %s、10 分待つはず", got)
				}
			}
		})
	}
}
