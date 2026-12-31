package profile

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/png"
	"math/rand/v2"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/media"
)

// 番号（受け付けた順）と保存の順の、決まった場面（docs/matrix-avatar-keep.md の「それより前に選んだ」の前後）。

func (e makingEnv) avatarID(t *testing.T, uid int64) (id int64) {
	t.Helper()
	if err := e.s.pool.QueryRow(t.Context(), `SELECT coalesce(avatar_upload_id, 0) FROM users WHERE id = $1`, uid).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestAvatarNumberOrder(t *testing.T) {
	one := func(t *testing.T, e makingEnv, uid int64) int64 {
		t.Helper()
		r := <-e.upload(t.Context(), uid)
		if r.err != nil {
			t.Fatal(r.err)
		}
		return r.up.ID
	}
	save := func(e makingEnv, t *testing.T, uid, id int64) error {
		_, err := e.saveNow(t, uid, UpdateInput{Avatar: &AvatarChange{UploadID: id}})
		return err
	}

	t.Run("w4 本文を受け取っている間に、あとから選んだ画像を保存しても、前の画像は断られず使える", func(t *testing.T) {
		e := newMakingEnv(t)
		close(e.going)
		uid := e.person(t)
		reading, rest := make(chan struct{}), make(chan struct{})
		first := true
		body := readFunc(func(p []byte) (int, error) {
			if first { // 番号は、本文を読み始める前に取っている
				first = false
				close(reading)
				<-rest
			}
			return 0, errBodyDone
		})
		res := make(chan makingRes, 1)
		go func() {
			up, err := e.s.Upload(t.Context(), uid, &thenReader{gate: body, pic: bytes.NewReader(e.pic)})
			res <- makingRes{up, err}
		}()
		<-reading
		later := one(t, e, uid)
		if err := save(e, t, uid, later); err != nil {
			t.Fatal(err)
		}
		close(rest)
		x := <-res
		if x.err != nil || x.up.ID >= later {
			t.Fatalf("前に選んだ画像 = %+v、ほしいのは、成功して、番号が %d より小さいこと", x, later)
		}
		if e.avatarID(t, uid) != later {
			t.Error("アップロードが、保存ずみのアバターを変えた")
		}
		if ready, n := e.rows(t, uid); ready != x.up.ID || n != 1 {
			t.Errorf("使える行 %d・行 %d", ready, n)
		}
	})

	t.Run("Q-909 前に選んだ画像の、遅れて着いた保存は断る", func(t *testing.T) {
		e := newMakingEnv(t)
		close(e.going)
		uid := e.person(t)
		a, c := one(t, e, uid), one(t, e, uid)
		if err := save(e, t, uid, c); err != nil {
			t.Fatal(err)
		}
		if err := save(e, t, uid, a); !errors.Is(err, ErrUploadUnavailable) || e.avatarID(t, uid) != c {
			t.Errorf("前の画像の保存 = %v・アバター %d（%d のはず）", err, e.avatarID(t, uid), c)
		}
	})

	// あとから選んだ画像の保存が先に押され、遅れて着く形。番号の順では断れないので、版で断る。
	t.Run("L-245 あとから選んだ画像の、遅れて着いた保存は断る", func(t *testing.T) {
		e := newMakingEnv(t)
		close(e.going)
		uid := e.person(t)
		c, a := one(t, e, uid), one(t, e, uid)
		late := UpdateInput{BaseVersion: e.version(t, uid), Avatar: &AvatarChange{UploadID: a}}
		if err := save(e, t, uid, c); err != nil {
			t.Fatal(err)
		}
		var stale *StaleError
		if _, err := e.s.Update(t.Context(), uid, late); !errors.As(err, &stale) || e.avatarID(t, uid) != c {
			t.Errorf("遅れた保存 = %v・アバター %d（%d のはず）", err, e.avatarID(t, uid), c)
		}
	})

	t.Run("入れ替えの間、番号を DB に任せる古い版と混ざっても、番号はぶつからない", func(t *testing.T) {
		e := newMakingEnv(t)
		close(e.going)
		uid := e.person(t)
		var last int64
		for i := range 20 {
			var id int64
			if i%2 == 0 {
				id = one(t, e, uid)
			} else if err := e.s.pool.QueryRow(t.Context(),
				`INSERT INTO avatar_uploads (user_id, object_key, content_type) VALUES ($1, $2, 'image/png') RETURNING id`,
				uid, fmt.Sprintf("v/old-%d-%d", uid, i)).Scan(&id); err != nil {
				t.Fatal(err)
			}
			if id <= last {
				t.Fatalf("%d 個目の番号 %d が、前の %d より大きくない", i, id, last)
			}
			last = id
		}
	})
}

var errBodyDone = errors.New("門は開いた")

// thenReader は、最初の 1 回だけ gate を通り、そのあとは pic を読む。
type thenReader struct {
	gate readFunc
	pic  *bytes.Reader
	past bool
}

func (r *thenReader) Read(p []byte) (int, error) {
	if !r.past {
		if _, err := r.gate(p); !errors.Is(err, errBodyDone) {
			return 0, err
		}
		r.past = true
	}
	return r.pic.Read(p)
}

// アバター 1 個の大きさの最悪：縮まない絵（でたらめな色・透明つき）でも、見積もり（約 0.26MB）に収まる。
// 1 人が 1 日にためられる量（780 個で約 205MB）の根拠（docs/matrix-avatar-keep.md）。
func TestAvatarWorstSize(t *testing.T) {
	rnd := rand.New(rand.NewPCG(1, 163))
	img := image.NewNRGBA(image.Rect(0, 0, 256, 256))
	for i := range img.Pix {
		img.Pix[i] = byte(rnd.Uint32())
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	out, _, err := media.MakeAvatar(buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d バイト", len(out))
	if len(out) > 270_000 {
		t.Errorf("アバター 1 個が %d バイト", len(out))
	}
}
