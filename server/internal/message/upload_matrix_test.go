package message

import (
	"bytes"
	"context"
	"errors"
	"io"
	"runtime"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// 添付のアップロードの場面（docs/matrix-large-upload.md の「状態 × 出来事」）。名前の終わりが、表のマス（E8/S2 など）。
// 置き場との通信そのもの（E1〜E7・E13〜E16 の S1〜S4）は、storage の TestPutMatrix で見る。
//
// どのマスも、最後に「時間がたって片づけが動いた」ことにして、だれも知らないファイル・行・名前が残らないことを見る（I1）。

var errStoreBroken = errors.New("置き場の故障のまね")

// upStore は、入れる・消すの途中に割りこめる、まねの置き場。
type upStore struct {
	*storage.Memory
	put    func(ctx context.Context, key string, r io.ReadSeeker, store func(io.Reader) error) error
	remove func(key string, do func() error) error
}

func (u *upStore) Put(ctx context.Context, key string, r io.Reader, size int64, ct string) error {
	return u.put(ctx, key, r.(io.ReadSeeker), func(r io.Reader) error { return u.Memory.Put(context.Background(), key, r, size, ct) })
}

func (u *upStore) Remove(_ context.Context, key string) error {
	do := func() error { return u.Memory.Remove(context.Background(), key) }
	if u.remove != nil {
		return u.remove(key, do)
	}
	return do()
}

// readUntil は、at バイト読まれたところで hit を 1 回呼ぶ。
type readUntil struct {
	r   io.Reader
	at  int64
	n   int64
	hit func()
}

func (h *readUntil) Read(p []byte) (int, error) {
	if h.hit != nil {
		if h.n >= h.at {
			hit := h.hit
			h.hit = nil
			hit()
		} else if left := h.at - h.n; int64(len(p)) > left {
			p = p[:left]
		}
	}
	n, err := h.r.Read(p)
	h.n += int64(n)
	return n, err
}

// upCell は、1 つのマスを動かす道具。svc は、DB を切れるよう、確かめる側（e.pool）とは別の接続を使う。
type upCell struct {
	atcEnv
	t     *testing.T
	st    *upStore
	key   string // 置き場での名前
	upKey string // アップロードの合言葉
	down  func() // DB を切る
}

func newUpCell(t *testing.T) *upCell {
	t.Helper()
	c := &upCell{atcEnv: atcNew(t, false), t: t, upKey: tKey()}
	c.lockQueue(t)
	c.st = &upStore{Memory: c.store}
	pool, err := db.Open(testwait.Context(t), testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	c.down = pool.Close
	t.Cleanup(pool.Close)
	c.svc = NewService(pool)
	c.svc.SetStore(c.st)
	return c
}

func (c *upCell) exec(sql string, args ...any) {
	c.t.Helper()
	if _, err := c.pool.Exec(context.Background(), sql, args...); err != nil {
		c.t.Error(err)
	}
}

// file・row・wait は、いまの置き場・行・待ち行列。wait は、名前がなければ「なし」。
func (c *upCell) file() bool { _, ok := c.store.Get(c.key); return ok }
func (c *upCell) row() string {
	c.t.Helper()
	var ready bool
	err := c.pool.QueryRow(context.Background(), `SELECT ready FROM attachments WHERE object_key = $1`, c.key).Scan(&ready)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return "なし"
	case err != nil:
		c.t.Fatal(err)
	case ready:
		return "使える"
	}
	return "途中"
}
func (c *upCell) wait() string {
	c.t.Helper()
	var left, given *float64 // 残りと、入れた時に付いた長さ（長さで見るので、PC が詰まっても変わらない）
	err := c.pool.QueryRow(context.Background(),
		`SELECT extract(epoch FROM locked_until - clock_timestamp())::float8, extract(epoch FROM locked_until - created_at)::float8
		   FROM file_deletions WHERE object_key = $1`, c.key).Scan(&left, &given)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return "なし"
	case err != nil:
		c.t.Fatal(err)
	case left == nil || *left <= 0:
		return "すぐ"
	case *given > 590 && *given < 660:
		return "10 分"
	case *given >= 3600:
		return "1 時間"
	}
	return "半端"
}

// clean は、本物の片づけを 1 回動かす（確かめる側の接続で）。
func (c *upCell) clean() {
	c.t.Helper()
	svc := NewService(c.pool)
	svc.SetStore(c.st)
	e := c.atcEnv
	e.svc = svc
	e.mustDrainDeletions(c.t, context.Background())
}

// late は、1 回目の送信が、あとから置き場でできたことにする。
func (c *upCell) late(data []byte) {
	c.t.Helper()
	if err := c.store.Put(context.Background(), c.key, bytes.NewReader(data), int64(len(data)), "image/png"); err != nil {
		c.t.Error(err)
	}
}

// gone は、10 分たって、片づけが名前を外したことにする。
func (c *upCell) gone() {
	c.t.Helper()
	c.later()
	c.clean()
	if w := c.wait(); w != "なし" {
		c.t.Errorf("片づけのあとの名前 = %s", w)
	}
}

func (c *upCell) later() {
	c.exec(`UPDATE file_deletions SET locked_until = clock_timestamp() - interval '1 second' WHERE object_key = $1`, c.key)
}

// vanish は、f を別の goroutine で動かし、終わるまで待つ。f の中の runtime.Goexit は「サーバーが落ちた」のまね
// （そこから先の文が、1 つも動かない）。最後まで動いたら true。
func (c *upCell) vanish(f func()) bool {
	c.t.Helper()
	finished := make(chan bool, 1)
	go func() {
		ok := false
		defer func() { finished <- ok }()
		f()
		ok = true
	}()
	select {
	case ok := <-finished:
		return ok
	case <-time.After(testwait.GiveUp):
		c.t.Fatal("終わらない")
		return false
	}
}

func (c *upCell) upload(ctx context.Context, body io.Reader) error {
	_, err := c.svc.Upload(ctx, c.w.a, c.w.wsID, c.w.convID, UploadInput{FileName: "p.png", Body: body, UploadKey: c.upKey})
	return err
}

// settle は、時間がたって片づけが全部動いたあとの形を見る。ok なら使える添付が、だめなら何も残らないはず。
func (c *upCell) settle(ok bool) {
	c.t.Helper()
	c.st.remove = nil
	if !ok {
		c.exec(`UPDATE attachments SET created_at = created_at - interval '2 hours' WHERE object_key = $1`, c.key)
		svc := NewService(c.pool)
		if _, err := svc.CleanupStuckUploads(context.Background(), time.Hour); err != nil {
			c.t.Fatal(err)
		}
		c.later()
	}
	c.clean()
	want := "行 なし・名前 なし・ファイル false"
	if ok {
		want = "行 使える・名前 なし・ファイル true"
	}
	got := "行 " + c.row() + "・名前 " + c.wait() + "・ファイル " + map[bool]string{true: "true", false: "false"}[c.file()]
	if got != want {
		c.t.Errorf("片づいたあと = %s、ほしいのは %s", got, want)
	}
}

func (c *upCell) want(row, wait string) {
	c.t.Helper()
	if r, w := c.row(), c.wait(); r != row || w != wait {
		c.t.Errorf("直後 = 行 %s・名前 %s、ほしいのは 行 %s・名前 %s", r, w, row, wait)
	}
}

type upWant struct{ res, row, wait string }

var (
	upOK      = upWant{"成", "使える", "なし"}
	upFail    = upWant{"失", "なし", "10 分"}
	upGone    = upWant{"去", "なし", "10 分"}
	upDiscard = upWant{"捨", "なし", "10 分"} // ファイルはその場で消し、名前は 10 分残す
	upLeft    = upWant{"落", "途中", "なし"}
	upLeftErr = upWant{"失", "途中", "なし"}
	upNever   = upWant{"断", "なし", "なし"}
)

// TestUploadMatrix は、送る処理が動いている間のマス（S0〜S7）。
func TestUploadMatrix(t *testing.T) {
	type cell struct {
		ev, state string
		want      upWant
	}
	var cells []cell
	add := func(state string, want upWant, evs ...string) {
		for _, ev := range evs {
			cells = append(cells, cell{ev, state, want})
		}
	}
	// 置き場をまだ使わない・もう使わない所での置き場の故障（S0・S5・S6）と、処理に届かない止める合図は、
	// 起こす手がないので、ここにはない（理由は表の「動かしていないマス」）。
	// S0：本文を受け取り中。
	add("S0", upOK, "E9")
	add("S0", upWant{"去", "なし", "なし"}, "E1")
	add("S0", upNever, "E8")
	add("S0", upWant{"落", "なし", "なし"}, "E11")
	add("S0", upWant{"失", "なし", "なし"}, "E12", "E16")
	// S1〜S4：置き場へ送っている間。
	for _, s := range []string{"S1", "S2", "S3", "S4"} {
		add(s, upDiscard, "E8")
		add(s, upOK, "E9")
		add(s, upLeft, "E11")
		add(s, upLeftErr, "E12")
	}
	// S5：置き場は成功し、使えるようにする前。
	add("S5", upOK, "E9")
	add("S5", upGone, "E1")
	add("S5", upDiscard, "E8")
	add("S5", upLeft, "E11")
	add("S5", upLeftErr, "E12")
	// S6：失敗と決まり、行を消している（E11 は作れない。理由は表）。
	add("S6", upFail, "E1", "E8", "E9")
	add("S6", upLeftErr, "E12")
	// S7：送っている途中に、行がもう消えた。
	add("S7", upFail, "E2", "E5", "E6", "E7", "E12", "E13", "E15", "E16")
	add("S7", upGone, "E1")
	add("S7", upWant{"落", "なし", "10 分"}, "E11")
	add("S7", upDiscard, "E9", "E17")
	// E17：部品がやり直す前の 1 回目の送信が、あとから置き場でできる。S6・S7 では、アップロードが終わったあとにできる。
	for _, s := range []string{"S2", "S3", "S4", "S5"} {
		add(s, upOK, "E17")
	}
	add("S6", upFail, "E17")

	for _, tc := range cells {
		t.Run(tc.ev+"/"+tc.state, func(t *testing.T) {
			c := newUpCell(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			pic := atcPNG(40, 40)
			fired := false
			event := func() {
				fired = true
				switch tc.ev {
				case "E1":
					cancel()
				case "E8":
					if tc.state == "S6" {
						return // whileDeleting が、鍵を持ったまま先に消す
					}
					// 画面の取り消し（合言葉）。
					if err := NewService(c.pool).CancelUpload(context.Background(), c.w.a, c.upKey); err != nil {
						t.Error(err)
					}
				case "E9":
					c.clean()
					if tc.state == "S7" {
						c.want("なし", "10 分") // 10 分たつまで取らない
					}
				case "E11":
					runtime.Goexit()
				case "E12":
					if tc.state != "S6" {
						c.down()
					}
				case "E17":
					if tc.state != "S6" && tc.state != "S7" {
						c.late(pic)
					}
					if tc.state == "S7" {
						c.gone()
					}
				}
			}
			c.st.put = func(ctx context.Context, key string, r io.ReadSeeker, store func(io.Reader) error) error {
				c.key = key
				switch tc.state {
				case "S0":
					return store(r)
				case "S1":
					event()
					return store(r)
				case "S2":
					return store(&readUntil{r: r, at: int64(len(pic) / 2), hit: event})
				case "S3":
					err := store(r)
					event()
					return err
				case "S4":
					// 1 回目は途中で切れ、やり直しを待っている間に出来事が起きる。
					_, _ = io.CopyN(io.Discard, r, 10)
					event()
					if _, err := r.Seek(0, io.SeekStart); err != nil {
						return err
					}
					return store(r)
				case "S5":
					err := store(r)
					event()
					return err
				case "S6":
					// 行を消す文を鍵で待たせ、その間に出来事を起こす。
					c.whileDeleting(tc.ev, event)
					return errStoreBroken
				}
				// S7：先に行が消える（会話の削除など）。
				c.exec(`DELETE FROM attachments WHERE object_key = $1`, key)
				if w := c.wait(); w != "10 分" {
					t.Errorf("行が消えたあとの名前 = %s、10 分待つはず", w)
				}
				event()
				switch tc.ev {
				case "E1":
					return ctx.Err()
				case "E2", "E13":
					return context.DeadlineExceeded
				case "E5", "E6", "E7":
					return errStoreBroken
				case "E16":
					return tmpfile.ErrDisk
				case "E15":
					// 片づけが先に名前を外し、そのあとで入り、返事だけが届かない（P4。サーバーが 10 分以上止まっていた時）。
					c.gone()
					if err := store(r); err != nil {
						return err
					}
					return errStoreBroken
				}
				return store(r)
			}
			var body io.Reader = bytes.NewReader(pic)
			if tc.state == "S0" {
				if tc.ev == "E16" {
					// 一時ファイルを作れない。
					fired = true
					for _, k := range []string{"TMP", "TEMP", "TMPDIR"} {
						t.Setenv(k, t.TempDir()+"/ない")
					}
				} else {
					body = &readUntil{r: &ctxReader{ctx, body}, at: 20, hit: event}
				}
			}
			var err error
			finished := c.vanish(func() { err = c.upload(ctx, body) })
			if !fired {
				t.Fatal("出来事が起きていない")
			}
			if tc.ev == "E17" && tc.want.res != "成" {
				if c.file() {
					t.Error("使わないファイルが、その場で消えていない")
				}
				c.late(pic)
			}
			canceled := errors.Is(err, context.Canceled)
			got := "失"
			switch {
			case !finished:
				got = "落"
			case err == nil:
				got = "成"
			case errors.Is(err, ErrUploadCancelled):
				got = "断"
			case errors.Is(err, ErrNotFound):
				got = "捨"
			case canceled && tc.ev == "E1":
				got = "去"
			}
			// S6 は、先に決まった失敗を返す（あとから去っても、故障のまま）。
			if got != tc.want.res {
				t.Errorf("結果 = %s（%v）、ほしいのは %s", got, err, tc.want.res)
			}
			if tc.want.res == "捨" {
				if c.file() != (tc.ev == "E17") {
					t.Errorf("その場で捨てていない：ファイル %v", c.file())
				}
			}
			c.want(tc.want.row, tc.want.wait)
			c.settle(tc.want.res == "成")
		})
	}
}

// 送る元の一時ファイルを読めない故障は、置き場のせいにしない（K4）。
func TestUploadDiskFailureIsNotStorage(t *testing.T) {
	c := newUpCell(t)
	c.st.put = func(_ context.Context, key string, _ io.ReadSeeker, _ func(io.Reader) error) error {
		c.key = key
		return tmpfile.ErrDisk
	}
	err := c.upload(context.Background(), bytes.NewReader(atcPNG(9, 9)))
	if !errors.Is(err, tmpfile.ErrDisk) || errors.Is(err, ErrStorage) {
		t.Errorf("err = %v、一時ファイルの故障だけのはず", err)
	}
	c.want("なし", "10 分")
	c.settle(false)
}

// whileDeleting は、いま置き場にいるアップロードが、このあと行を消す文を鍵で待たせ、待っている間に event を起こす。
// E8 は、先にこちらが行を消す。E12 は、待っている文のつなぎを切る。
func (c *upCell) whileDeleting(ev string, event func()) {
	c.t.Helper()
	ctx := context.Background()
	tx, err := c.pool.Begin(ctx)
	if err != nil {
		c.t.Error(err)
		return
	}
	var pid int32
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid() FROM attachments WHERE object_key = $1 FOR UPDATE`, c.key).Scan(&pid); err != nil {
		c.t.Error(err)
		_ = tx.Rollback(ctx)
		return
	}
	done := make(chan struct{})
	c.t.Cleanup(func() { <-done })
	go func() {
		defer close(done)
		defer func() { _ = tx.Rollback(ctx) }()
		var waiter int32
		giveUp := testwait.After()
		for c.pool.QueryRow(ctx, `SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, pid).Scan(&waiter) != nil {
			select {
			case <-giveUp:
				c.t.Error("行を消す文が、鍵を待っていない")
				return
			default:
			}
		}
		event()
		switch ev {
		case "E8":
			if _, err := tx.Exec(ctx, `DELETE FROM attachments WHERE object_key = $1`, c.key); err != nil {
				c.t.Error(err)
			}
			if err := tx.Commit(ctx); err != nil {
				c.t.Error(err)
			}
		case "E12":
			c.exec(`SELECT pg_terminate_backend($1)`, waiter)
		}
	}()
}

// 失敗と思っていても、使われているファイルの名前は、消す待ち行列に入れない（確定は入ったのに、結果だけが失敗だった時）。
func TestUploadFailKeepsUsedFile(t *testing.T) {
	c := newUpCell(t)
	c.st.put = func(_ context.Context, key string, r io.ReadSeeker, store func(io.Reader) error) error {
		c.key = key
		if err := store(r); err != nil {
			return err
		}
		var id int64
		if err := c.pool.QueryRow(context.Background(), `UPDATE attachments SET ready = true WHERE object_key = $1 RETURNING id`, key).Scan(&id); err != nil {
			return err
		}
		c.send(t, c.w.a, "使っている", id)
		return errStoreBroken
	}
	if err := c.upload(context.Background(), bytes.NewReader(atcPNG(9, 9))); !errors.Is(err, errStoreBroken) {
		t.Fatalf("err = %v", err)
	}
	c.want("使える", "なし")
	c.later()
	c.clean()
	if !c.file() {
		t.Error("使っているファイルが消えた")
	}
}

// ctxReader は、札が切れたら読めなくなる本文（相手が去ると、本文も読めなくなる）。
type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c *ctxReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if e := c.ctx.Err(); e != nil {
		return 0, e
	}
	return n, err
}

// TestUploadLeftoverMatrix は、送る処理がもういないマス（S8・S9・S10）。
func TestUploadLeftoverMatrix(t *testing.T) {
	all := []string{"E1", "E2", "E4", "E5", "E6", "E7", "E8", "E9", "E10", "E11", "E12", "E14", "E15", "E17"}
	never := map[string][]string{"S8": {"E1", "E15"}, "S9": {"E8"}, "S10": {"E8", "E17"}}
	for _, state := range []string{"S8", "S9", "S10"} {
		for _, ev := range all {
			if slices.Contains(never[state], ev) {
				continue // 起きないマス（理由は表）
			}
			t.Run(ev+"/"+state, func(t *testing.T) {
				c := newUpCell(t)
				// ファイルは置き場に入っている（片づけに一番きびしい形）。
				c.st.put = func(_ context.Context, key string, r io.ReadSeeker, store func(io.Reader) error) error {
					c.key = key
					if err := store(r); err != nil {
						return err
					}
					if state != "S10" {
						runtime.Goexit()
					}
					return nil
				}
				if done := c.vanish(func() {
					if err := c.upload(context.Background(), bytes.NewReader(atcPNG(9, 9))); err != nil {
						t.Error(err)
					}
				}); done != (state == "S10") {
					t.Fatal("準備ができていない")
				}
				if state != "S8" {
					// S9 は待っている名前、S10 は 10 分たった名前。入れ終わった行（S10）が消えた時も、同じだけ待つ。
					c.exec(`DELETE FROM attachments WHERE object_key = $1`, c.key)
				}
				row, wait := "なし", "10 分"
				if state == "S8" {
					row, wait = "途中", "なし"
				}
				c.want(row, wait)
				if state == "S10" {
					c.later()
				}

				// 10 分たつまでは、どんな出来事でも、片づけは名前を取らない（取れば、置き場に消しに行く）。
				if state == "S9" {
					c.st.remove = func(key string, do func() error) error {
						if key == c.key {
							t.Error("10 分たつ前に消しに行った")
						}
						return do()
					}
					c.clean()
					c.want("なし", "10 分")
					if ev == "E17" {
						c.late(atcPNG(9, 9))
					}
					c.later()
				}
				// 出来事を起こして、片づけを 1 回動かす。
				tries := 0
				c.st.remove = func(key string, do func() error) error {
					if key != c.key {
						return do()
					}
					tries++
					switch ev {
					case "E2", "E5", "E6", "E7", "E14":
						return errStoreBroken
					case "E4":
						if tries == 1 {
							return errStoreBroken
						}
					case "E11":
						runtime.Goexit()
					case "E15":
						_ = do()
						return errStoreBroken
					}
					return do()
				}
				switch ev {
				case "E8":
					c.exec(`DELETE FROM attachments WHERE object_key = $1`, c.key)
					c.want("なし", "10 分")
				case "E12":
					c.down()
					if _, err := c.svc.ProcessFileDeletions(context.Background()); err == nil {
						t.Error("DB が切れているのに、片づけが成功した")
					}
					c.want(row, map[bool]string{true: "なし", false: "すぐ"}[state == "S8"])
				case "E10":
					// 止める合図のあとの片づけは、消しに行かない。名前はそのまま残り、次に起動した時に消える。
					stopped, stop := context.WithCancel(context.Background())
					stop()
					_, _ = c.svc.ProcessFileDeletions(stopped)
					c.want(row, map[bool]string{true: "なし", false: "すぐ"}[state == "S8"])
					if tries != 0 {
						t.Error("止める合図のあとに、置き場へ消しに行った")
					}
				case "E11":
					c.vanish(func() { _, _ = c.svc.ProcessFileDeletions(context.Background()) })
					// 取った最中に落ちた名前は、1 時間の期限が切れるまで取られない。
					c.want(row, map[bool]string{true: "なし", false: "1 時間"}[state == "S8"])
				default:
					c.clean()
					left := slices.Contains([]string{"E2", "E4", "E5", "E6", "E7", "E14", "E15"}, ev)
					switch {
					case state == "S8":
						c.want("途中", "なし") // 行がある間は、待ち行列に入らない
						if tries != 0 {
							t.Error("行があるのに、置き場へ消しに行った")
						}
					case left:
						c.want("なし", "すぐ") // 次の回にもう一度
					default:
						c.want("なし", "なし")
						if c.file() {
							t.Error("消えていない")
						}
					}
				}
				c.settle(false)
			})
		}
	}
}
