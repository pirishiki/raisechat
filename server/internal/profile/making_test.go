package profile

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"image"
	"image/png"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// アバターを作っている途中（docs/matrix-slow-and-heavy.md の表「アバター」の A3 の列）。
// ほかの列は、受け口を通して internal/httpapi の TestAvatarMatrix が見る。

type makingEnv struct {
	s     *Service
	pic   []byte
	at    chan struct{} // 1 枚目を作り始めたら閉じる
	going chan struct{} // 閉じると、1 枚目を作り終える
	peak  *atomic.Int64 // 同時に作った数の最大
}

func newMakingEnv(t *testing.T) makingEnv {
	t.Helper()
	pool, err := db.Open(testwait.Context(t), testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(testwait.Context(t), pool); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	e := makingEnv{s: NewService(pool, storage.NewMemory()), pic: buf.Bytes(), at: make(chan struct{}), going: make(chan struct{}), peak: &atomic.Int64{}}
	orig := makeAvatarFunc
	t.Cleanup(func() { makeAvatarFunc = orig })
	var calls, now atomic.Int64
	makeAvatarFunc = func(data []byte) ([]byte, string, error) {
		n := now.Add(1)
		defer now.Add(-1)
		for m := e.peak.Load(); n > m && !e.peak.CompareAndSwap(m, n); m = e.peak.Load() {
		}
		if calls.Add(1) == 1 {
			close(e.at)
			<-e.going
		}
		return orig(data)
	}
	return e
}

func (e makingEnv) person(t *testing.T) int64 {
	t.Helper()
	var b [8]byte
	_, _ = rand.Read(b[:])
	var id int64
	if err := e.s.pool.QueryRow(t.Context(), `INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'x', 'x') RETURNING id`,
		"mk_"+hex.EncodeToString(b[:])).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

type makingRes struct {
	up  AvatarUpload
	err error
}

func (e makingEnv) upload(ctx context.Context, uid int64) chan makingRes {
	res := make(chan makingRes, 1)
	go func() {
		up, err := e.s.Upload(ctx, uid, bytes.NewReader(e.pic))
		res <- makingRes{up, err}
	}()
	return res
}

func (e makingEnv) waiting(t *testing.T, n int) {
	t.Helper()
	giveUp := testwait.After()
	for {
		if used, w := e.s.gate.turn.Count(); used == 1 && w == n {
			return
		}
		select {
		case <-giveUp:
			t.Fatalf("待っている数が %d にならない", n)
		default:
			time.Sleep(time.Millisecond)
		}
	}
}

// rows は、人の保存前のアバターの行（使える番号・行の数）。
func (e makingEnv) rows(t *testing.T, uid int64) (ready int64, n int) {
	t.Helper()
	if err := e.s.pool.QueryRow(t.Context(), `SELECT coalesce(max(id) FILTER (WHERE ready), 0), count(*) FROM avatar_uploads WHERE user_id = $1`, uid).Scan(&ready, &n); err != nil {
		t.Fatal(err)
	}
	return ready, n
}

func TestWhileMakingAvatar(t *testing.T) {
	t.Run("a1/A3 次が来ても、前は最後まで進み、どちらも使える", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		first := e.upload(t.Context(), uid)
		<-e.at
		next := e.upload(t.Context(), uid)
		e.waiting(t, 1) // 次は、前が作り終わるまで待つ
		close(e.going)
		a, b := <-first, <-next
		if a.err != nil || b.err != nil || a.up.ID >= b.up.ID {
			t.Errorf("前 = %+v・次 = %+v（番号は、受け付けた順のはず）", a, b)
		}
		if ready, n := e.readyRows(t, uid); ready != 2 || n != 2 {
			t.Errorf("使える行 %d・行 %d、どちらも 2 のはず", ready, n)
		}
	})
	t.Run("a2/A3 別の人は待ち、どちらも使える（同時に作るのは 1 枚）", func(t *testing.T) {
		e := newMakingEnv(t)
		first := e.upload(t.Context(), e.person(t))
		<-e.at
		var others []chan makingRes
		for i := range 5 {
			others = append(others, e.upload(t.Context(), e.person(t)))
			e.waiting(t, i+1)
		}
		close(e.going)
		for _, c := range append(others, first) {
			if r := <-c; r.err != nil {
				t.Error(r.err)
			}
		}
		if e.peak.Load() != 1 {
			t.Errorf("同時に %d 枚作った", e.peak.Load())
		}
	})
	t.Run("a3・a7/A3 相手が去ると、作り終えて順番を返し、使わない。前の見本は残る", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		var old int64
		if err := e.s.pool.QueryRow(t.Context(), `INSERT INTO avatar_uploads (user_id, object_key, content_type, ready) VALUES ($1::bigint, 'v/making-' || $1::bigint::text, 'image/png', true) RETURNING id`, uid).Scan(&old); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		first := e.upload(ctx, uid)
		<-e.at
		cancel()
		close(e.going)
		if r := <-first; !errors.Is(r.err, context.Canceled) {
			t.Errorf("err = %v", r.err)
		}
		if used, _ := e.s.gate.turn.Count(); used != 0 {
			t.Error("順番が返っていない")
		}
		if ready, n := e.rows(t, uid); ready != old || n != 1 {
			t.Errorf("使える行 %d（前は %d）・行 %d", ready, old, n)
		}
	})
	t.Run("a6・a8/A3 ほかのことが起きなければ、作り終えて使える", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		first := e.upload(t.Context(), uid)
		<-e.at
		if err := e.s.RemoveUpload(t.Context(), uid, 1<<60); err != nil { // 「画像を外す」は、作っているものに触らない
			t.Error(err)
		}
		if _, err := e.s.Update(t.Context(), uid, UpdateInput{Avatar: &AvatarChange{Remove: true}}); err != nil {
			t.Error(err)
		}
		close(e.going)
		r := <-first
		if ready, _ := e.rows(t, uid); r.err != nil || ready != r.up.ID {
			t.Errorf("結果 = %+v・使える行 %d", r, ready)
		}
	})
	t.Run("a5/A1 一時ファイルの失敗は、そのまま返す（受け口が故障として記録する）", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		for _, k := range []string{"TMPDIR", "TMP", "TEMP"} { // Linux は TMPDIR、Windows は TMP
			t.Setenv(k, t.TempDir()+"/nai")
		}
		if _, err := e.s.Upload(t.Context(), uid, bytes.NewReader(e.pic)); !errors.Is(err, tmpfile.ErrDisk) {
			t.Errorf("err = %v", err)
		}
		if _, n := e.rows(t, uid); n != 0 {
			t.Errorf("行が %d つ残った", n)
		}
	})
	t.Run("P11 人とアップロードを混ぜても、成功した分がちょうど残り、断りは「並びすぎ」だけ", func(t *testing.T) {
		e := newMakingEnv(t)
		close(e.going)
		uids := []int64{e.person(t), e.person(t)}
		var made [2]atomic.Int64
		var wg sync.WaitGroup
		for i := range 40 {
			wg.Go(func() {
				switch _, err := e.s.Upload(t.Context(), uids[i%2], bytes.NewReader(e.pic)); {
				case err == nil:
					made[i%2].Add(1)
				case !errors.Is(err, ErrTooManyMaking):
					t.Errorf("err = %v", err)
				}
			})
		}
		wg.Wait()
		for i, uid := range uids {
			if ready, n := e.readyRows(t, uid); int64(ready) != made[i].Load() || n != ready || n == 0 {
				t.Errorf("使える行 %d・行 %d・成功 %d", ready, n, made[i].Load())
			}
		}
		if e.peak.Load() != 1 {
			t.Errorf("同時に %d 枚作った", e.peak.Load())
		}
		if n := e.s.gate.making.Keys(); n != 0 {
			t.Errorf("終わったのに、数が残っている人が %d 人", n)
		}
	})
}

// readyRows は、人の保存前のアバターの、使える行の数と、行の数。
func (e makingEnv) readyRows(t *testing.T, uid int64) (ready, n int) {
	t.Helper()
	if err := e.s.pool.QueryRow(t.Context(), `SELECT count(*) FILTER (WHERE ready), count(*) FROM avatar_uploads WHERE user_id = $1`, uid).Scan(&ready, &n); err != nil {
		t.Fatal(err)
	}
	return ready, n
}

// 作っている間・入れている間に、ほかの出来事が重なる場面（表ウ の w1・w4・w11、表ウ2 の p2）。
func TestAvatarWhileMakingMore(t *testing.T) {
	// 「あとから選んだ画像」の行を、番号の大きい使える行として入れる（作る順番は 1 枚ずつなので、送る形では重ねられない）。
	later := func(t *testing.T, e makingEnv, uid int64) (id int64) {
		t.Helper()
		if err := e.s.pool.QueryRow(t.Context(), `INSERT INTO avatar_uploads (user_id, object_key, content_type, ready)
			VALUES ($1, 'later-' || gen_random_uuid(), 'image/png', true) RETURNING id`, uid).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	t.Run("w4/r5 作っている間に、あとの画像を保存した：前の画像も使える", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		first := e.upload(t.Context(), uid)
		<-e.at
		b := later(t, e, uid)
		if _, err := e.s.Update(t.Context(), uid, UpdateInput{Avatar: &AvatarChange{UploadID: b}}); err != nil {
			t.Fatal(err)
		}
		close(e.going)
		if a := <-first; a.err != nil || a.up.ID >= b || e.avatarID(t, uid) != b {
			t.Errorf("前 = %+v・アバター %d（%d のはず）", a, e.avatarID(t, uid), b)
		}
	})
	t.Run("w1/r5 作っている途中で去った：作り終わるまで数に残り、終わると 0", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		ctx, leave := context.WithCancel(t.Context())
		first := e.upload(ctx, uid)
		<-e.at
		leave()
		if n := e.s.gate.making.Keys(); n != 1 {
			t.Errorf("作っている間の、数のある人 = %d、ほしいのは 1", n)
		}
		close(e.going)
		if a := <-first; !errors.Is(a.err, context.Canceled) {
			t.Errorf("去ったもの = %v", a.err)
		}
		if used, waiting := e.s.gate.turn.Count(); used != 0 || waiting != 0 || e.s.gate.making.Keys() != 0 {
			t.Errorf("残っている: 作っている %d・待っている %d・数のある人 %d", used, waiting, e.s.gate.making.Keys())
		}
		if _, n := e.rows(t, uid); n != 0 {
			t.Errorf("行が %d 残った", n)
		}
	})
	t.Run("p2 順番の持ち主が自分の 1 枚：2 枚まで並べ、その次は断る", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		all := []chan makingRes{e.upload(t.Context(), uid)}
		<-e.at
		for i := range 2 {
			all = append(all, e.upload(t.Context(), uid))
			e.waiting(t, i+1)
		}
		if r := <-e.upload(t.Context(), uid); !errors.Is(r.err, ErrTooManyMaking) {
			t.Errorf("4 枚目 = %v", r.err)
		}
		close(e.going)
		for _, c := range all {
			if r := <-c; r.err != nil {
				t.Error(r.err)
			}
		}
	})
	// 入れ替えの間、古い版のサーバーは、使える行にする時に、自分より小さい番号の行を全部消す（前の決まり Q-230）。
	oldNext := func(t *testing.T, e makingEnv, uid int64) {
		t.Helper()
		if _, err := e.s.pool.Exec(t.Context(), `DELETE FROM avatar_uploads WHERE user_id = $1 AND id < $2`, uid, later(t, e, uid)); err != nil {
			t.Fatal(err)
		}
	}
	t.Run("w11 置き場に入れている間に、古い版の次が来た：断られ、行は次の 1 つだけ", func(t *testing.T) {
		e := newMakingEnv(t)
		close(e.going)
		uid := e.person(t)
		store := storage.NewMemory()
		store.PutHook = func(context.Context, string) error { oldNext(t, e, uid); return nil }
		if _, err := NewService(e.s.pool, store).Upload(t.Context(), uid, bytes.NewReader(e.pic)); !errors.Is(err, ErrUploadUnavailable) {
			t.Errorf("前 = %v、ほしいのは ErrUploadUnavailable", err)
		}
		if ready, n := e.readyRows(t, uid); ready != 1 || n != 1 || len(store.Keys()) != 0 {
			t.Errorf("使える行 %d・行 %d・残ったファイル %d", ready, n, len(store.Keys()))
		}
	})
	t.Run("w11 行を入れる前に、古い版の次が来た：どちらも使える", func(t *testing.T) {
		e := newMakingEnv(t)
		uid := e.person(t)
		first := e.upload(t.Context(), uid)
		<-e.at
		oldNext(t, e, uid)
		close(e.going)
		if a := <-first; a.err != nil {
			t.Error(a.err)
		}
		if ready, _ := e.readyRows(t, uid); ready != 2 {
			t.Errorf("使える行 %d、ほしいのは 2", ready)
		}
	})
}
