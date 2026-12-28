package storage

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 置き場へ送っている間の場面（docs/matrix-large-upload.md の「状態 × 出来事」の S1〜S4）。
// 名前の終わりが、表のマス（E2/S3 など）。

// putBody は、分けて送る大きさ（16MB）をこえるファイル。
const putBody = 17 << 20

// fakeStorage は、決めた所（状態）まで来たら出来事を起こす、まねの置き場。
type fakeStorage struct {
	mu     sync.Mutex
	state  string // 出来事を起こす所
	mode   string // 今のふるまい（空なら、ふつうに受け取る）
	event  func() // 所まで来たら 1 回だけ動かす
	fired  bool
	puts   int
	others []string // PUT と、場所の問い合わせ以外の頼み（分けて送ると増える）
	stored bool
	slow   time.Duration // 「とても遅い」の 1 回の待ち（上限から決める）
	open   []net.Conn
}

func (f *fakeStorage) reach(state string) string {
	f.mu.Lock()
	fire := state == f.state && !f.fired
	if fire {
		f.fired = true
	}
	f.mu.Unlock()
	if fire {
		f.event()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.mode
}

func (f *fakeStorage) set(mode string) { f.mu.Lock(); f.mode = mode; f.mu.Unlock() }

// hold は、つなぎを手元に取る。閉じなければ、相手からは黙ったように見える。
func (f *fakeStorage) hold(w http.ResponseWriter, closeNow bool) {
	c, _, err := w.(http.Hijacker).Hijack()
	if err != nil {
		return
	}
	if closeNow {
		_ = c.Close()
		return
	}
	f.mu.Lock()
	f.open = append(f.open, c)
	f.mu.Unlock()
}

func refuse(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, "<Error><Code>"+code+"</Code></Error>")
}

func (f *fakeStorage) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		_, _ = io.WriteString(w, `<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></LocationConstraint>`)
		return
	}
	if r.Method != http.MethodPut || r.URL.Query().Has("partNumber") {
		f.mu.Lock()
		f.others = append(f.others, r.Method+" ?"+r.URL.RawQuery)
		f.mu.Unlock()
		refuse(w, http.StatusBadRequest, "InvalidRequest")
		return
	}
	f.mu.Lock()
	f.puts++
	first := f.puts == 1
	f.mu.Unlock()
	if first && f.state == "S4" {
		// 1 回目は断って、部品にやり直しを待たせる。待っている間に、出来事を起こす。
		_, _ = io.Copy(io.Discard, r.Body)
		refuse(w, http.StatusServiceUnavailable, "SlowDown")
		f.reach("S4")
		return
	}
	mode := f.reach("S1")
	body := &lastError{r: r.Body}
	buf := make([]byte, 1<<20)
	for got := 0; ; {
		n, err := io.ReadFull(body, buf)
		got += n
		if got == 1<<20 {
			mode = f.reach("S2")
		}
		switch mode {
		case "黙る":
			f.hold(w, false)
			return
		case "切れる", "1 回だけ切れる":
			if mode == "1 回だけ切れる" {
				f.set("")
			}
			f.hold(w, true)
			return
		case "とても遅い":
			time.Sleep(f.slow)
		case "少し遅い":
			time.Sleep(5 * time.Millisecond)
		}
		if err != nil {
			if !errors.Is(body.err, io.EOF) {
				return // 相手が途中で切った
			}
			break
		}
	}
	mode = f.reach("S3")
	keep := func() { f.mu.Lock(); f.stored = true; f.mu.Unlock() }
	switch mode {
	case "黙る":
		f.hold(w, false)
	case "切れる":
		f.hold(w, true)
	case "1 回だけ切れる":
		f.set("")
		f.hold(w, true)
	case "入れて 1 回切れる":
		keep()
		f.set("")
		f.hold(w, true)
	case "入れて黙る":
		keep()
		f.hold(w, false)
	case "503":
		refuse(w, http.StatusServiceUnavailable, "SlowDown")
	case "403":
		refuse(w, http.StatusForbidden, "AccessDenied")
	case "とても遅い":
		time.Sleep(8 * f.slow)
		keep()
	default:
		keep()
	}
}

// lastError は、本文の最後の失敗を覚える。全部届いた（io.EOF）のと、途中で切れたのを見分けるため
// （io.ReadFull は、どちらも同じ失敗にする）。
type lastError struct {
	r   io.Reader
	err error
}

func (l *lastError) Read(p []byte) (int, error) {
	n, err := l.r.Read(p)
	if err != nil {
		l.err = err
	}
	return n, err
}

// brokenFile は、決めた時から読めなくなるファイル。
type brokenFile struct {
	*os.File
	mu     sync.Mutex
	broken bool
}

var errDiskRead = errors.New("ディスクから読めない")

func (b *brokenFile) breakNow() { b.mu.Lock(); b.broken = true; b.mu.Unlock() }
func (b *brokenFile) ReadAt(p []byte, off int64) (int, error) {
	b.mu.Lock()
	broken := b.broken
	b.mu.Unlock()
	if broken {
		return 0, errDiskRead
	}
	return b.File.ReadAt(p, off)
}

func TestPutMatrix(t *testing.T) {
	type row struct {
		id, name, mode string
		want           string // 成・去・上限・断り・ほか（記録に出るはずの言葉）
		states         []string
	}
	all := []string{"S1", "S2", "S3", "S4"}
	// 同時に動かすのは 3 つまで。大きい送信を一度にたくさん途中で切ると、Windows の通信の呼び出しが 50 秒ほど
	// 戻らなくなることがあった（2026-12-29）。
	turn := make(chan struct{}, 3)
	for _, r := range []row{
		{"E1", "相手が去る", "去る", "去", all},
		{"E2", "黙る", "黙る", "上限", all},
		{"E4", "切れてすぐ戻る", "1 回だけ切れる", "成", all},
		{"E5", "切れて戻らない", "切れる", "相手に届きません", all},
		{"E6", "503 が続く", "503", "番号 SlowDown", all},
		{"E7", "はっきり断る", "403", "断り", all},
		{"E13", "上限が来る", "黙る", "上限", []string{"S2", "S3", "S4"}},
		{"E14", "少し遅い", "少し遅い", "成", []string{"S2", "S3", "S4"}},
		{"E14", "とても遅い", "とても遅い", "上限", []string{"S2", "S3", "S4"}},
		{"E15", "入ったのに切れる", "入れて 1 回切れる", "成", []string{"S3", "S4"}},
		{"E15", "入ったのに黙る", "入れて黙る", "上限", []string{"S3", "S4"}},
		{"E16", "一時ファイルが読めない", "読めない", "一時ファイルを使えません（読む）", []string{"S1", "S2", "S4"}},
	} {
		for _, state := range r.states {
			t.Run(r.name+"/"+r.id+"/"+state, func(t *testing.T) {
				t.Parallel()
				turn <- struct{}{}
				defer func() { <-turn }()
				// 上限を見るマスだけ、短くする（ほかは、部品がやり直しをあきらめるまで待って、本当の原因が残るかを見る。
				// 遅い PC でも上限が先に来ないよう、長くしておく。終わらなければ見切りで落ちる）。PC が詰まって、出来事が起きる前に上限が来た時は、
				// この場面になっていないので、長くしてやり直す。
				limits := []time.Duration{10 * time.Minute}
				if r.want == "上限" {
					limits = []time.Duration{time.Second, 5 * time.Second, putLimit}
				}
				for _, limit := range limits {
					if runPutCell(t, state, r.mode, r.want, limit) {
						return
					}
				}
				t.Fatal("出来事が起きていない（この状態まで来ていない）")
			})
		}
	}
}

// runPutCell は、1 マスを動かす。出来事が起きる所まで来なければ false。
func runPutCell(t *testing.T, state, mode, want string, limit time.Duration) bool {
	t.Helper()
	raw, err := os.CreateTemp(t.TempDir(), "put")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = raw.Close() }()
	if err := raw.Truncate(putBody); err != nil {
		t.Fatal(err)
	}
	file := &brokenFile{File: raw}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f := &fakeStorage{state: state, slow: limit / 4}
	f.event = func() {
		switch mode {
		case "去る":
			cancel()
			f.set("黙る") // 去ったあとは、置き場が答えなくても終わること
		case "読めない":
			file.breakNow()
		default:
			f.set(mode)
		}
	}
	srv := httptest.NewServer(f)
	defer func() {
		f.mu.Lock()
		for _, c := range f.open {
			_ = c.Close()
		}
		f.mu.Unlock()
		srv.CloseClientConnections()
		srv.Close()
	}()
	s, err := Open(Config{Endpoint: srv.URL, AccessKey: "a", SecretKey: "b", Bucket: "bucket"})
	if err != nil {
		t.Fatal(err)
	}
	if s.putLimit != putLimit {
		t.Fatalf("上限が %v（putLimit のはず）", s.putLimit)
	}
	s.putLimit = limit
	if state == "S1" {
		f.reach("S1") // 送り始める前から起きている
	}
	done := make(chan error, 1)
	go func() { done <- s.Put(ctx, "k", file, putBody, "video/mp4") }()
	var got error
	select {
	case got = <-done:
	case <-time.After(testwait.GiveUp):
		t.Fatal("終わらない")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.fired {
		return false
	}
	if len(f.others) != 0 {
		t.Errorf("分けて送っている：%v", f.others)
	}
	late := strings.Contains(errText(got), "で送り終わりませんでした")
	canceled, deadline := errors.Is(got, context.Canceled), errors.Is(got, context.DeadlineExceeded)
	ok, known := map[string]bool{
		"成":  got == nil && f.stored,
		"上限": late && deadline && !canceled,
		"断り": strings.Contains(errText(got), "番号 AccessDenied") && f.puts == map[bool]int{false: 1, true: 2}[state == "S4"],
		"去":  canceled && !deadline && !late,
	}[want]
	if !known {
		// 原因の種類が、記録の文に残ること（I6）。
		ok = strings.Contains(errText(got), want) && !late && !canceled && !deadline
	}
	if !ok {
		t.Errorf("ほしいのは「%s」、結果は %v（PUT %d 回・入った %v）", want, got, f.puts, f.stored)
	}
	if (!known || want == "去") && f.stored {
		t.Error("失敗なのに、ファイルが入っている")
	}
	return true
}

// 送る時間の上限の、本番の値と、記録の文。
func TestPutDurations(t *testing.T) {
	if putLimit != 30*time.Second {
		t.Errorf("putLimit = %v、30 秒のはず", putLimit)
	}
	if got, want := (tooSlow{limit: putLimit}).Error(), "30 秒で送り終わりませんでした（置き場が答えない・遅い・断り続けている、のどれか）"; got != want {
		t.Errorf("記録の文 = %s、ほしいのは %s", got, want)
	}
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
