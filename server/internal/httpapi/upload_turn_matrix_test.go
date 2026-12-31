package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/slots"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 画像の確かめの順番とアバター（docs/matrix-slow-and-heavy.md の表「確かめの順番」「アバター」と、行ごとの場面）。
// 順番を持っている間の panic・一時ファイルの失敗（t4・t6）は internal/message、作っている途中（A3 の列）は internal/profile のテスト。

func wantTurn(t *testing.T, turn *slots.Turn, used, waiting int) {
	t.Helper()
	shUntil(t, fmt.Sprintf("順番が %d・待ちが %d", used, waiting), func() bool { u, w := turn.Count(); return u == used && w == waiting })
}

// sendAll は、止めずに送る。
func (e shEnv) sendAll(t *testing.T, c *http.Cookie, kind string, data []byte) *shCall {
	t.Helper()
	call := e.send1(t, c, kind, data)
	call.free()
	return call
}

func TestImageTurnMatrix(t *testing.T) {
	broken := append(append([]byte{}, atxPNG(8, 8)[:40]...), make([]byte, shSize)...)
	for _, s := range []struct {
		name          string
		used, waiting int
	}{{"T0", 0, 0}, {"T1", 1, 0}, {"T2", 2, 0}, {"TW", 2, 1}} {
		e := newShEnv(t, 0, false)
		turn := e.parts.imageTurn
		// 使っている画像は、順番を先に取っておく形で作る。give は 1 つ返す。
		each := func(name string, f func(t *testing.T, first *shCall, give func())) {
			t.Run(name+"/"+s.name, func(t *testing.T) {
				for range s.used {
					if err := turn.Take(t.Context()); err != nil {
						t.Fatal(err)
					}
				}
				given := 0
				give := func() { turn.Give(); given++ }
				var first *shCall
				if s.waiting > 0 {
					first = e.sendAll(t, e.owner, "png", nil)
					wantTurn(t, turn, 2, 1)
				}
				f(t, first, give)
				for ; given < s.used; given++ {
					turn.Give()
				}
				if first != nil {
					<-first.done
				}
				wantTurn(t, turn, 0, 0)
				e.noIdle(t)
			})
		}
		wait := s.used == 2
		image := func(name string, data []byte, code int) {
			each(name, func(t *testing.T, first *shCall, give func()) {
				rows := e.rows(t)
				c := e.sendAll(t, e.owner, "png", data)
				if wait {
					wantTurn(t, turn, 2, s.waiting+1)
					if e.rows(t) != rows {
						t.Error("順番の前に行を作った")
					}
					give()
				}
				if first != nil {
					first.wait(t, "先に待っていた画像", 201)
				}
				c.wait(t, "画像", code)
			})
		}
		image("t1・t2", nil, 201)
		image("t3", broken, 422)
		each("t7", func(t *testing.T, _ *shCall, _ func()) {
			e.sendAll(t, e.owner, "mp4", nil).wait(t, "動画", 201)
			wantTurn(t, turn, s.used, s.waiting)
		})
		if s.waiting > 0 {
			each("t5・P8", func(t *testing.T, first *shCall, _ func()) {
				rows := e.rows(t)
				first.cancel()
				wantTurn(t, turn, 2, 0)
				e.noIdle(t)
				if e.rows(t) != rows {
					t.Error("去ったのに行を作った")
				}
			})
		}
		// 最後に見る（この環境のサーバーを止めるため）。止め始めたあとに受け取り終えた画像も、順番どおりに終わりまで進む。
		each("t9", func(t *testing.T, first *shCall, give func()) {
			c := e.send1(t, e.owner, "png", nil)
			c.arrived(t, "送っている途中の画像")
			e.wantSends(t, s.waiting+1) // サーバーに着くのを待つ（着く前に止め始めると、受けずに切られる）
			done := e.shutdown(t)
			c.free()
			if wait {
				wantTurn(t, turn, 2, s.waiting+1)
				give()
			}
			if first != nil {
				first.wait(t, "先に待っていた画像", 201)
			}
			c.wait(t, "止めている途中の画像", 201)
			done()
		})
	}
}

// t8・a4・P12：順番が 15 秒来なければ 503。行もファイルも残らない（本物の 15 秒を待つ。2 つ同時に）。待っている間にサーバーを止め始めても、断りは届く。
func TestTurnBusyAnswers(t *testing.T) {
	dir := t.TempDir()
	e := newShEnv(t, 0, false)
	shTempDir(t, dir)
	_, _, _ = e.parts.imageTurn.Take(t.Context()), e.parts.imageTurn.Take(t.Context()), e.parts.avatarTurn.Take(t.Context())
	img, ava := e.sendAll(t, e.owner, "png", nil), e.sendAll(t, e.owner, "avatar", nil)
	wantTurn(t, e.parts.imageTurn, 2, 1)
	wantTurn(t, e.parts.avatarTurn, 1, 1)
	done := e.shutdown(t)
	shWantCode(t, "画像", img, http.StatusServiceUnavailable, "attachment_upload_busy")
	shWantCode(t, "アバター", ava, http.StatusServiceUnavailable, "avatar_upload_busy")
	done()
	for c, want := range map[*shCall]string{img: "混み合っています。少し待ってから、もう一度試してください。", ava: "混み合っています。少し待ってから、もう一度選んでください。"} {
		var b errorResponse
		if json.Unmarshal(c.body, &b) != nil || b.Message != want {
			t.Errorf("文 = %s、ほしいのは %s", c.body, want)
		}
	}
	e.noIdle(t)
	if n := e.rows(t) + e.avatarRows(t); n != 0 {
		t.Errorf("行が %d つ", n)
	}
	if list, _ := os.ReadDir(dir); len(list) != 0 {
		t.Errorf("一時ファイルが %d 個", len(list))
	}
}

// ---- アバター

func (e shEnv) avatarRows(t *testing.T) int {
	t.Helper()
	return e.count(t, `SELECT count(*) FROM avatar_uploads WHERE user_id = $1`, e.ownerID)
}

// readyIDs は、使える保存前のアバターの番号（小さい順）。
func (e shEnv) readyIDs(t *testing.T) []int64 {
	t.Helper()
	rows, err := e.pool.Query(t.Context(), `SELECT id FROM avatar_uploads WHERE user_id = $1 AND ready ORDER BY id`, e.ownerID)
	if err != nil {
		t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		t.Fatal(err)
	}
	return ids
}

// readyID は、使える保存前のアバターの番号（なければ 0。いくつもあれば、いちばん大きいもの）。
func (e shEnv) readyID(t *testing.T) int64 {
	t.Helper()
	return int64(e.count(t, `SELECT coalesce(max(id), 0) FROM avatar_uploads WHERE user_id = $1 AND ready`, e.ownerID))
}

func shUploadID(t *testing.T, c *shCall) int64 {
	t.Helper()
	var id int64
	if _, err := fmt.Sscanf(string(c.body), `{"id":%d,`, &id); err != nil {
		t.Fatalf("返事 = %s（%v）", c.body, err)
	}
	return id
}

func TestAvatarMatrix(t *testing.T) {
	for _, state := range []string{"A0", "A1", "A2", "A4"} {
		// prev は、前のアバターのアップロード（A0 では nil）。go1 は、それを最後まで進める。old は、その前からある見本の番号。
		each := func(name string, f func(t *testing.T, e shEnv, prev *shCall, go1 func(), old int64)) {
			t.Run(name+"/"+state, func(t *testing.T) {
				e := newShEnv(t, 0, false)
				first := e.sendAll(t, e.owner, "avatar", nil)
				first.wait(t, "前からある見本", 201)
				old := shUploadID(t, first)
				var prev *shCall
				go1 := func() {}
				var once sync.Once
				switch state {
				case "A1":
					prev = e.send1(t, e.owner, "avatar", nil)
					prev.arrived(t, "受け取り中")
					e.wantSends(t, 1)
					go1 = prev.free
				case "A2":
					_ = e.parts.avatarTurn.Take(t.Context())
					prev = e.sendAll(t, e.owner, "avatar", nil)
					wantTurn(t, e.parts.avatarTurn, 1, 1)
					go1 = func() { once.Do(e.parts.avatarTurn.Give) }
				case "A4":
					at, release := make(chan struct{}), make(chan struct{})
					var puts atomic.Int64
					e.store.BeforePut = func(string) { // 1 つ目だけを止める
						if puts.Add(1) == 1 {
							close(at)
							<-release
						}
					}
					prev = e.sendAll(t, e.owner, "avatar", nil)
					<-at
					go1 = func() { once.Do(func() { close(release) }) }
				}
				t.Cleanup(go1)
				f(t, e, prev, go1, old)
				go1()
				if prev != nil {
					<-prev.done
				}
				e.noIdle(t)
				wantTurn(t, e.parts.avatarTurn, 0, 0)
			})
		}
		each("a1・a9・H20", func(t *testing.T, e shEnv, prev *shCall, go1 func(), old int64) {
			// Q-908：次が来ても、前は打ち切られず、どちらも使える行になる。
			next := e.sendAll(t, e.owner, "avatar", nil)
			switch state {
			case "A2":
				wantTurn(t, e.parts.avatarTurn, 1, 2) // 前は並んだまま、次はその後ろに並ぶ
				go1()
			case "A1", "A4":
				next.wait(t, "次のもの", 201)
				select {
				case <-prev.done:
					t.Errorf("前のものが、終わる前に返事をした: %d", prev.code)
				default:
				}
				go1()
			}
			next.wait(t, "次のもの", 201)
			want := []int64{old, shUploadID(t, next)}
			if prev != nil {
				prev.wait(t, "前のもの", 201)
				want = []int64{old, shUploadID(t, prev), shUploadID(t, next)}
			}
			// 番号は、受け付けた順（終わった順ではない）。
			if got := e.readyIDs(t); !slices.Equal(got, want) || e.avatarRows(t) != len(want) {
				t.Errorf("使える見本 = %v（行 %d）、ほしいのは %v", got, e.avatarRows(t), want)
			}
		})
		each("a2", func(t *testing.T, e shEnv, prev *shCall, go1 func(), _ int64) {
			c := e.sendAll(t, e.member(t).c, "avatar", nil)
			if state == "A2" {
				wantTurn(t, e.parts.avatarTurn, 1, 2)
				go1()
			}
			c.wait(t, "別の人", 201)
			go1()
			if prev != nil {
				prev.wait(t, "前のもの", 201)
			}
		})
		if state == "A0" {
			continue
		}
		// 表ウの w4・表エの k3・k4：送っている途中に、あとから選んだ画像を保存しても、送っている分は消えず、使える行になる。
		each("w4", func(t *testing.T, e shEnv, prev *shCall, go1 func(), _ int64) {
			var later int64
			if err := e.pool.QueryRow(t.Context(), `INSERT INTO avatar_uploads (user_id, object_key, content_type, ready)
				VALUES ($1, 'w4-' || gen_random_uuid(), 'image/jpeg', true) RETURNING id`, e.ownerID).Scan(&later); err != nil {
				t.Fatal(err)
			}
			if rec := call(t, e.h, http.MethodPost, "/api/me/profile", fmt.Sprintf(`{"avatar":{"upload_id":%d}}`, later), e.owner, nil); rec.Code != 200 {
				t.Fatal(rec.Code, rec.Body.String())
			}
			go1()
			prev.wait(t, "送っていたもの", 201)
			sent := shUploadID(t, prev)
			if got := e.readyIDs(t); !slices.Equal(got, []int64{sent}) || sent > later {
				t.Errorf("使える見本 = %v、ほしいのは、保存した %d より前に受け付けた %d だけ", got, later, sent)
			}
		})
		each("a3・a7", func(t *testing.T, e shEnv, prev *shCall, go1 func(), old int64) {
			prev.cancel()
			<-prev.done
			if state != "A1" { // 本文の途中で去ったことは、受け口が読んで気づく
				go1()
			}
			e.noIdle(t)
			if got := e.readyID(t); got != old || e.avatarRows(t) != 1 {
				t.Errorf("残った見本 = %d（行 %d）、前の見本 %d が残るはず", got, e.avatarRows(t), old)
			}
		})
		each("a6", func(t *testing.T, e shEnv, prev *shCall, go1 func(), old int64) {
			if rec := call(t, e.h, http.MethodPost, fmt.Sprintf("/api/me/avatar-uploads/%d/delete", old), nil, e.owner, nil); rec.Code != 204 {
				t.Fatal(rec.Code)
			}
			if rec := call(t, e.h, http.MethodPost, "/api/me/profile", `{"avatar":{"remove":true}}`, e.owner, nil); rec.Code != 200 {
				t.Fatal(rec.Code, rec.Body.String())
			}
			go1()
			prev.wait(t, "送っていたもの", 201)
			if got := e.readyID(t); got != shUploadID(t, prev) {
				t.Errorf("見本 = %d", got)
			}
		})
		each("a8", func(t *testing.T, e shEnv, prev *shCall, go1 func(), _ int64) {
			done := e.shutdown(t)
			go1()
			prev.wait(t, "止めている途中", 201)
			done()
		})
		each("P6・u10", func(t *testing.T, e shEnv, prev *shCall, go1 func(), _ int64) {
			for range 9 {
				e.parts.sends.Try(e.ownerID)
			}
			shWantCode(t, "枠で断られた次のもの", e.sendAll(t, e.owner, "avatar", nil), 429, codeTooManyUploads)
			go1()
			prev.wait(t, "前のもの", 201) // 打ち切られていない
			for range 9 {
				e.parts.sends.Release(e.ownerID)
			}
		})
	}
}

// P5：A→B→C と送り、C・B・A の順（受け付けたのと逆）に終わっても、3 つとも残り、番号は受け付けた順（Q-908・K5）。
// だから、A を保存しても、あとから選んだ B・C は消えない。
func TestAvatarThreeInARow(t *testing.T) {
	e := newShEnv(t, 0, false)
	var calls []*shCall
	for i := range 3 {
		c := e.send1(t, e.owner, "avatar", nil)
		c.arrived(t, "受け取り中")
		e.wantSends(t, i+1)
		calls = append(calls, c)
	}
	ids := make([]int64, 3)
	for i := 2; i >= 0; i-- {
		calls[i].free()
		calls[i].wait(t, "終わり", 201)
		ids[i] = shUploadID(t, calls[i])
	}
	if got := e.readyIDs(t); !slices.Equal(got, ids) {
		t.Errorf("使える見本 = %v、受け付けた順なら %v", got, ids)
	}
	if rec := call(t, e.h, http.MethodPost, "/api/me/profile", fmt.Sprintf(`{"avatar":{"upload_id":%d}}`, ids[0]), e.owner, nil); rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	if got := e.readyIDs(t); !slices.Equal(got, ids[1:]) {
		t.Errorf("先に選んだ A を保存したら、使える見本 = %v、ほしいのは %v", got, ids[1:])
	}
}

// 表ウ2 の q3・Y13：1 人が順番に 3 つ並んでいると、4 つ目は待たずに 429 と「もう一度」。前の 3 つは進み、ほかの人は並べる。
func TestAvatarFourthInLine(t *testing.T) {
	e := newShEnv(t, 0, false)
	_ = e.parts.avatarTurn.Take(t.Context())
	var calls []*shCall
	for i := range 3 {
		calls = append(calls, e.sendAll(t, e.owner, "avatar", nil))
		wantTurn(t, e.parts.avatarTurn, 1, i+1)
	}
	fourth := e.sendAll(t, e.owner, "avatar", nil)
	shWantCode(t, "4 つ目", fourth, http.StatusTooManyRequests, codeTooManyUploads)
	var b errorResponse
	if json.Unmarshal(fourth.body, &b) != nil || b.Message != msgTooManyUploads {
		t.Errorf("文 = %s", fourth.body)
	}
	calls = append(calls, e.sendAll(t, e.member(t).c, "avatar", nil))
	wantTurn(t, e.parts.avatarTurn, 1, 4)
	e.parts.avatarTurn.Give()
	for _, c := range calls {
		c.wait(t, "並んでいたもの", 201)
	}
	e.sendAll(t, e.owner, "avatar", nil).wait(t, "空いたあとの、次の 1 つ", 201)
	e.noIdle(t)
}

// ---- 行ごとの場面

// H8：置き場に入る中身は、確かめの部品が返したものと同じ（一時ファイルを通しても変わらない）。
func TestUploadStoresPreparedImage(t *testing.T) {
	e := newShEnv(t, 0, false)
	var gif bytes.Buffer
	gif.Write(prfGIF())
	for name, data := range map[string][]byte{
		"PNG": atxPNGPadded(shSize), "JPEG 写真の情報・向き": atxJPEGExif(12, 7, 6, "himitsu"), "WebP": prfWebP(t), "GIF": gif.Bytes(),
	} {
		_, contentType, err := media.Sniff(data[:min(len(data), media.SniffLen)])
		if err != nil {
			t.Fatal(name, err)
		}
		want, err := media.PrepareImage(data, contentType)
		if err != nil {
			t.Fatal(name, err)
		}
		a := e.mustUpload(t, e.owner, e.cid, "a", data)
		got := e.get(t, e.owner, a.ID, "", nil)
		if !bytes.Equal(got.Body.Bytes(), want.Data) || a.SizeBytes != int64(len(want.Data)) || a.Width == nil || *a.Width != want.Width || *a.Height != want.Height {
			t.Errorf("%s：中身 %d バイト・大きさ %d・縦横 %v×%v、ほしいのは %d バイト・%d×%d", name, got.Body.Len(), a.SizeBytes, a.Width, a.Height, len(want.Data), want.Width, want.Height)
		}
	}
}

// H10：9MB まで送って黙った画像が 8 本あっても、メモリーがほとんど増えない（前は約 100MB 増えた）。
func TestStalledUploadsUseLittleMemory(t *testing.T) {
	e := newShEnv(t, 0, false)
	heap := func() int64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc) >> 20
	}
	path := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.png"
	before := heap()
	for range 8 {
		hold := newShHold()
		body := &shBody{hold: hold, head: io.MultiReader(bytes.NewReader(atxPNG(8, 8)), &atxZeros{n: 9 << 20}), rest: bytes.NewReader(nil)}
		e.do(t, e.owner, http.MethodPost, path, body, 10<<20, hold).arrived(t, "黙った画像")
	}
	e.wantSends(t, 8)
	if grown := heap() - before; grown > 25 {
		t.Errorf("メモリーが %dMB 増えた", grown)
	}
}

// H14・H15：本文を持つ呼び出しの全部に、1 バイトだけ送って黙る。どれも切れて、Error の記録は増えない。
func TestEverySilentBodyIsCut(t *testing.T) {
	e := newShEnv(t, 300*time.Millisecond, false)
	logs := testlog.Capture(t)
	type target struct{ name, method, path, header string }
	var targets []target
	posts := 0
	for _, r := range loadRoutes(t) {
		if r.method == http.MethodPost {
			posts++
			targets = append(targets, target{r.pattern, r.method, fillPath(t, r, missingValues), ""})
		}
	}
	targets = append(targets,
		target{"404", "POST", "/api/nai", ""}, target{"405", "POST", "/api/me", ""}, target{"405", "PUT", "/api/login", ""},
		target{"403", "POST", "/api/login", "Sec-Fetch-Site: cross-site\r\n"},
		target{"添付（ある会話）", "POST", e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.png", ""},
		target{"送信（ある会話）", "POST", e.base() + "/conversations/" + itoa(e.cid) + "/messages", ""})
	if posts != 28 {
		t.Errorf("POST の受け口が %d 個。一覧（docs/matrix-slow-and-heavy.md の H14）の数を直す", posts)
	}
	for _, cookie := range []*http.Cookie{nil, e.owner} {
		var wg sync.WaitGroup
		for _, tg := range targets {
			if cookie != nil && tg.path == "/api/logout" {
				continue // 最後に、別に見る（ほかの呼び出しの札が使えなくなるため）
			}
			wg.Go(func() { shSilent(t, e, tg.name, tg.method, tg.path, tg.header, cookie) })
		}
		wg.Wait()
	}
	shSilent(t, e, "ログアウト", "POST", "/api/logout", "", e.owner)
	if n := len(logs.AtLevel(slog.LevelError)) + len(logs.AtLevel(slog.LevelWarn)); n != 0 {
		t.Errorf("記録が増えた\n%s", logs.Dump())
	}
}

func shSilent(t *testing.T, e shEnv, name, method, path, header string, cookie *http.Cookie) {
	t.Helper()
	conn, err := net.Dial("tcp", e.srv.Listener.Addr().String())
	if err != nil {
		t.Error(err)
		return
	}
	defer func() { _ = conn.Close() }()
	if cookie != nil {
		header += "Cookie: " + cookie.String() + "\r\n"
	}
	_, _ = fmt.Fprintf(conn, "%s %s HTTP/1.1\r\nHost: x\r\n%sContent-Length: 100\r\n\r\n{", method, path, header)
	closed := make(chan struct{})
	go func() { defer close(closed); _, _ = io.Copy(io.Discard, conn) }()
	select {
	case <-closed:
	case <-testwait.After():
		t.Errorf("切れない：%s（ログイン=%v）", name, cookie != nil)
	}
}

// P11：読み・送り・アバター・去る・panic を混ぜてくり返しても、数の決まりが破れず、終わったら何も残らない。
func TestSlotsRandomMixOverHTTP(t *testing.T) {
	dir := t.TempDir()
	e := newShEnv(t, 0, false)
	shTempDir(t, dir)
	stop := make(chan struct{})
	var watch sync.WaitGroup
	watch.Go(func() { // 枠と順番の数は、いつ見ても上限をこえない
		for {
			r, _ := e.parts.reads.Count(e.ownerID)
			s, _ := e.parts.sends.Count(e.ownerID)
			i, _ := e.parts.imageTurn.Count()
			a, _ := e.parts.avatarTurn.Count()
			if r > 3 || s > 10 || i > 2 || a > 1 {
				t.Errorf("数 = 読み %d・送り %d・画像 %d・アバター %d", r, s, i, a)
			}
			select {
			case <-stop:
				return
			default:
				runtime.Gosched()
			}
		}
	})
	var puts atomic.Int64
	e.store.BeforePut = func(string) { // 置き場に入れるものの 5 つに 1 つは panic
		if puts.Add(1)%5 == 0 {
			panic(http.ErrAbortHandler)
		}
	}
	var panics atomic.Int64
	att := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.png"
	var wg sync.WaitGroup
	for w := range 16 {
		wg.Go(func() {
			for i := range 25 {
				ctx, cancel := context.WithCancel(context.Background())
				method, path, body := http.MethodGet, "/api/workspaces", []byte(nil)
				switch (w*7 + i) % 5 {
				case 1:
					method, path, body = http.MethodPost, att, atxPNGPadded(3000)
				case 2:
					method, path, body = http.MethodPost, "/api/me/avatar-uploads", atxPNGPadded(3000)
				case 3:
					path = e.base() + "/search?q=test"
				case 4:
					method, path, body = http.MethodPost, att, []byte("これは画像ではありません")
				}
				req := httptest.NewRequestWithContext(ctx, method, path, bytes.NewReader(body))
				req.AddCookie(e.owner)
				if (w+i)%3 == 0 {
					go cancel()
				}
				func() {
					defer func() {
						if recover() != nil {
							panics.Add(1)
						}
					}()
					rec := httptest.NewRecorder()
					e.h.ServeHTTP(rec, req)
					if rec.Code == http.StatusInternalServerError {
						t.Errorf("%s %s = 500 %s", method, path, rec.Body.String())
					}
				}()
				cancel()
			}
		})
	}
	wg.Wait()
	close(stop)
	watch.Wait()
	if panics.Load() == 0 {
		t.Error("panic が 1 度も起きていない（確かめになっていない）")
	}
	e.noIdle(t)
	wantTurn(t, e.parts.imageTurn, 0, 0)
	wantTurn(t, e.parts.avatarTurn, 0, 0)
	if list, _ := os.ReadDir(dir); len(list) != 0 {
		t.Errorf("一時ファイルが %d 個残った", len(list))
	}
}
