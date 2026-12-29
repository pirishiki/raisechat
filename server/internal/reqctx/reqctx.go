// Package reqctx は、呼び出しが途中で打ち切られたとき（相手のブラウザがいなくなったとき）の、
// 判定・返事・重い記録の、それぞれ 1 つの入り口を受け持つ（機能定義書の「2.5 呼び出しが途中で打ち切られたとき」）。
//
//   - 判定：ClientGone（呼び出しの札だけを見る。サーバーが自分で決めた期限は数えない）
//   - 返事：Watch（受け口の一番外側の見張り。打ち切りのときの番号は 499）
//   - 重い記録：LogFailure（Error・Warn を書くただ 1 つの口。原因が打ち切りのときだけ書かない）
//
// 同じ結果になる場合は、同じ入り口を通す。ほかの所に同じ判定・記録を書くと、機械の検査が落ちる。
package reqctx

import (
	"bufio"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"
)

// StatusClientClosed は、打ち切りのときの番号（相手が先に閉じた。中身なし）。
const StatusClientClosed = 499

// 記録の文（機能定義書 2.5 の「記録の文」）。
const (
	msgCancelled   = "呼び出しが途中で打ち切られました"
	msgWriteFailed = "返事を書き終える前に相手がいなくなりました"
)

type ctxKey int

const (
	stateKey ctxKey = iota
	detachedKey
)

// state は、呼び出し 1 つにつき Watch が 1 つ作り、札に入れておくもの。
type state struct {
	// req は、Watch が受け取った呼び出しの札（相手がいなくなると Go が打ち切る）。
	// 子の札（検索 5 秒など）や打ち切られない札から ClientGone を呼んでも、ここを見る。
	req context.Context

	mu sync.Mutex
	// commitStart は、この呼び出しでいちばん新しく「最後までやる」確定を始めた時刻（DB 設計書 5.1）。
	// 確定のあとに続く動き（知らせる相手を調べる）は、この時刻から同じ期限の中で動く。
	commitStart time.Time
	// onResponse は、返事を書き始めるとき（書かずに終わったら、終わるとき）に 1 回だけ呼ぶもの。
	onResponse  func()
	respondOnce sync.Once
	// beforeWrite は、返事の番号を書く直前に呼ぶもの（BeforeWrite）。
	beforeWrite func()
}

// OnResponse は、返事を書き始めるときに 1 回だけ呼ぶものを決める（呼び出し 1 つに 1 つ）。
// 書かずに終わった・処理の中で panic が起きたときは、終わるときに呼ぶ。人ごとの枠（機能定義書の 2.6）を返すのに使う。
// 書き終わりまで待たないのは、返事をゆっくり受け取る相手が、同じ人のほかの呼び出しを止めないようにするため。
func OnResponse(ctx context.Context, f func()) {
	st := stateOf(ctx)
	if st == nil || st.onResponse != nil {
		// 見張りを通っていない・2 回決めたのは、作りの誤り（黙って通すと、f が呼ばれず、枠が返らない）。
		panic("reqctx: OnResponse は、Watch の中で 1 回だけ呼びます")
	}
	st.onResponse = f
}

// BeforeWrite は、返事の番号を書く直前（OnResponse で決めたもののあと）に呼ぶものを決める。書かずに終わった・乗っ取った・
// panic のときは呼ばない。本文の読み残しを、Go のサーバーより先に読み捨てるのに使う（httpapi の limitBodyWait）。
func BeforeWrite(ctx context.Context, f func()) {
	st := stateOf(ctx)
	if st == nil || st.beforeWrite != nil {
		panic("reqctx: BeforeWrite は、Watch の中で 1 回だけ呼びます")
	}
	st.beforeWrite = f
}

// respond は、OnResponse で決めたものを呼ぶ。2 回目からは何もしない。
func (st *state) respond() {
	st.respondOnce.Do(func() {
		if st.onResponse != nil {
			st.onResponse()
		}
	})
}

func stateOf(ctx context.Context) *state {
	st, _ := ctx.Value(stateKey).(*state)
	return st
}

// ClientGone は、Watch が入れた呼び出しの札が打ち切られたか（相手がいなくなったか）を返す。
// Watch・WatchStop を通っていない札（サーバーの起動など）は、いつも false。WatchStop を通った定期的な処理の札は、止める合図が来たら true。
func ClientGone(ctx context.Context) bool {
	st := stateOf(ctx)
	if st == nil {
		return false
	}
	return st.req.Err() != nil
}

// NoteCommitStart は、この呼び出しで確定を始めた時刻を覚える（いちばん新しいもので上書きする）。
// 最初のものを覚えると、ログインの確かめで札の期限をのばす 1 文（ほとんどの呼び出しで最初に通る）の時刻になり、
// そのあと鍵を長く待った書く操作では、確定のあとの調べの期限がもう残っていなくなるため。
// Watch を通っていない札では、何も覚えない。DB の入り口（internal/db）だけが呼ぶ。
func NoteCommitStart(ctx context.Context, t time.Time) {
	st := stateOf(ctx)
	if st == nil {
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if t.After(st.commitStart) {
		st.commitStart = t
	}
}

// CommitStart は、この呼び出しでいちばん新しく確定を始めた時刻を返す。まだ始めていなければ ok が false。
func CommitStart(ctx context.Context) (t time.Time, ok bool) {
	st := stateOf(ctx)
	if st == nil {
		return time.Time{}, false
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.commitStart, !st.commitStart.IsZero()
}

// WithDetachedMark は、札に「打ち切られない札」の印を付ける。
// 打ち切られない札は internal/db の入り口だけが作り（context.WithoutCancel）、そこで印を付ける。
func WithDetachedMark(ctx context.Context) context.Context {
	return context.WithValue(ctx, detachedKey, true)
}

// IsDetached は、札に「打ち切られない札」の印が付いているかを返す（db が、外の札の期限を引き継ぐかを決めるのに使う）。
func IsDetached(ctx context.Context) bool { return isDetached(ctx) }

// isDetached は、札に「打ち切られない札」の印が付いているかを返す。
func isDetached(ctx context.Context) bool {
	v, _ := ctx.Value(detachedKey).(bool)
	return v
}

// WatchStop は、定期的な処理（片づけのループ）の札に、サーバーを止める合図の札を「呼び出しの札」として入れる。
// これで ClientGone は「止める合図が来たか」を返し、LogFailure は、止める合図で打ち切られた失敗を書かない
// （呼び出しの相手がいなくなったときと同じ扱い。機能定義書 2.5）。止める合図とは別の原因の失敗（置き場の故障など）は、
// 合図と重なっても書く。すでに Watch・WatchStop を通った札は、そのまま返す（何回呼んでも同じ）。
func WatchStop(ctx context.Context) context.Context {
	if stateOf(ctx) != nil {
		return ctx
	}
	return context.WithValue(ctx, stateKey, &state{req: ctx})
}

// causedByCancel は、err の原因が呼び出しの札（定期的な処理では止める合図）の打ち切りかを返す。
// 「打ち切りが原因か」の判定はここだけ（LogFailure と、返事を流す途中の読み取りの失敗が使う）。
//
//	原因が打ち切り ＝ 札が打ち切られない札でない ＆ 相手がいなくなった ＆ err が context.Canceled を含む
//
// context.DeadlineExceeded（時間切れ）は数えない（Q-288）。時間切れは、サーバーが自分で決めた期限
// （Redis 5 秒・置き場 1 件ごとの期限・片づけの最後の 10 秒など）が切れた印で、DB・Redis・置き場が本当に固まっている。
// 相手が去ったときに Go が入れるのは Canceled なので、時間切れまで数えると、相手が去るのと重なった故障の記録が黙って消える。
func causedByCancel(ctx context.Context, err error) bool {
	return err != nil && !isDetached(ctx) && ClientGone(ctx) && errors.Is(err, context.Canceled)
}

// LogFailure は、Error・Warn を書くただ 1 つの口。
// 書かないのは、エラーの原因が呼び出しの札の打ち切りのときだけ（見張りの Info に任せる。判定は causedByCancel）。
//
// 打ち切られない札は相手が去っても切れないので、その札で切れたならサーバーの期限が原因（書く）。
// 確定の本当の失敗・Redis の故障など、原因がほかにあるときは、相手がいなくても書く（故障を隠さない）。
func LogFailure(ctx context.Context, level slog.Level, msg string, err error, args ...any) {
	if causedByCancel(ctx, err) {
		return
	}
	if err != nil {
		args = append([]any{"error", err}, args...)
	}
	slog.Log(ctx, level, msg, args...)
}

// Watch は、受け口の一番外側に 1 つだけ置く見張り。返事を包み、打ち切りのときの番号を決める（機能定義書 2.5 の表）。
//
//	成功（2xx・206・304 など 400 未満）         … 打ち切られていても変えない
//	断り・失敗（400 以上）を書く前に打ち切られた … 499（中身なし）・Info
//	断り（400〜499）を書いたあとに打ち切られた  … そのまま・Info
//	何も書かずに終わった・打ち切られていた      … 499・Info
//	乗っ取った（WebSocket）                    … 何もしない
//	本文を書けなかった                         … Info
func Watch(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		st := &state{req: r.Context()}
		ctx := context.WithValue(r.Context(), stateKey, st)
		defer st.respond() // 書かずに終わった・panic のとき
		ww := &watchWriter{w: w, req: r.Context(), ctx: ctx, st: st}
		// 行き先の表（ServeMux）は、渡された呼び出しに形（Pattern）を書きこむ。記録で合言葉を伏せるのに使うので、
		// 渡したほうの呼び出しで finish する（元の r には形が入らない）。
		inner := r.WithContext(ctx)
		next.ServeHTTP(ww, inner)
		ww.finish(inner)
	})
}

// watchWriter は、返事を包み、書く瞬間の札の状態で番号を決める。
// 乗っ取り（Hijack）・流し出し（Flush）・io.ReaderFrom・Unwrap は元のまま通す
// （WebSocket の受け口と http.ResponseController が、包んだ中を使えるように）。
type watchWriter struct {
	w   http.ResponseWriter
	req context.Context
	// ctx は、受け口に渡した札（判定の入れ物つき）。流している途中の故障を LogFailure で書くときに使う。
	ctx context.Context
	st  *state

	wroteHeader bool
	// status は、受け口が書こうとした元の番号（何も書かずに終わったときは 0）。
	status int
	// replaced は、元の番号を 499 に替えたか。替えたら、本文は捨てる。
	replaced    bool
	hijacked    bool
	writeFailed bool
}

func (ww *watchWriter) Header() http.Header { return ww.w.Header() }

func (ww *watchWriter) WriteHeader(code int) {
	if ww.hijacked || ww.wroteHeader {
		// 2 回目は元の ResponseWriter と同じく何もしない（Go が「superfluous」と記録する所を通さない）。
		return
	}
	// 1xx（103 Early Hints など）は返事の番号ではないので、そのまま通して、まだ書いていない扱いにする。
	if code >= 100 && code < 200 {
		ww.w.WriteHeader(code)
		return
	}
	ww.wroteHeader = true
	ww.status = code
	ww.st.respond()
	// 499 に替えるかは、受け口が書こうとした時の札で決める（下の読み捨てで見切ると、Go が札を打ち切るため）。
	gone := ww.req.Err() != nil
	if ww.st.beforeWrite != nil {
		ww.st.beforeWrite()
	}
	// 書く瞬間に札が打ち切られていて、断り・失敗なら 499 に替える（成功は変えない）。
	if code >= 400 && gone {
		ww.replaced = true
		h := ww.w.Header()
		// 本文は書かないので、本文の長さ・種類の見出しを消す（中身なしの返事にそろえる）。
		h.Del("Content-Length")
		h.Del("Content-Type")
		ww.w.WriteHeader(StatusClientClosed)
		return
	}
	ww.w.WriteHeader(code)
}

func (ww *watchWriter) Write(b []byte) (int, error) {
	if ww.hijacked {
		return 0, http.ErrHijacked
	}
	if !ww.wroteHeader {
		ww.WriteHeader(http.StatusOK)
	}
	if ww.replaced {
		// 499 にした返事には本文を書かない。受け口には「書けた」と返す（受け口の動きを変えない）。
		return len(b), nil
	}
	n, err := ww.w.Write(b)
	if err != nil {
		ww.writeFailed = true
	}
	return n, err
}

// Flush は、流し出しを元へ通す。
func (ww *watchWriter) Flush() {
	if ww.hijacked {
		return
	}
	if !ww.wroteHeader {
		ww.WriteHeader(http.StatusOK)
	}
	if ww.replaced {
		return
	}
	if f, ok := ww.w.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack は、乗っ取りを元へ通す。乗っ取ったあとは、見張りは何もしない。
func (ww *watchWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := ww.w.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	conn, brw, err := h.Hijack()
	if err == nil {
		ww.hijacked = true
	}
	return conn, brw, err
}

// ReadFrom は、io.Copy などの流しこみを、元の返事の ReadFrom へそのまま通す（元が持っていなければ Write で写す）。
// 失敗は、読む側（置き場など）なら Error を書き、書く側（相手がいなくなった）なら書けなかった印にする。元の ReadFrom の返す失敗だけでは
// 分けられないので、読む側の失敗を自分で覚えておく（readSide）。
func (ww *watchWriter) ReadFrom(src io.Reader) (int64, error) {
	if ww.hijacked {
		return 0, http.ErrHijacked
	}
	if !ww.wroteHeader {
		ww.WriteHeader(http.StatusOK)
	}
	if ww.replaced {
		// 499 にした返事には本文を書かない。受け口の動きを変えないよう、読み捨てて「書けた」と返す。
		return io.Copy(io.Discard, src)
	}
	// 読む側（置き場など）の失敗と、書く側（相手がいなくなった）の失敗を分けるため、読んだときの失敗を覚える。
	rs := &readSide{r: src}
	var n int64
	var err error
	if rf, ok := ww.w.(io.ReaderFrom); ok {
		n, err = rf.ReadFrom(rs)
	} else {
		n, err = io.Copy(writerOnly{ww}, rs)
	}
	if err != nil {
		if rs.err != nil && !causedByCancel(ww.ctx, rs.err) {
			// 流している途中で、読む側が失敗した（置き場の故障など）。本当の故障なので Error を書く。
			// 最後に読めた分を相手に書けなかった時は、err は書く側の失敗になる。それでも、読む側の失敗を見る（L-176）。
			LogFailure(ww.ctx, slog.LevelError, "返事を流している途中で、元を読めなくなりました", rs.err)
		} else {
			// 書く側の失敗、または相手がいなくなって読みが打ち切られた。どちらも返事を書き終える前に相手が去ったので、
			// 見張りの Info を 1 つ残す（Error は書かない。機能定義書 2.5）。
			ww.writeFailed = true
		}
	}
	return n, err
}

// readSide は、読んだときの失敗（終わりの io.EOF は除く）を覚える。
type readSide struct {
	r   io.Reader
	err error
}

func (rs *readSide) Read(p []byte) (int, error) {
	n, err := rs.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		rs.err = err
	}
	return n, err
}

// Hijacked は、線（WebSocket）に切り替わったか。切り替わったつなぎの本文は、もう読まない。
func (ww *watchWriter) Hijacked() bool { return ww.hijacked }

// Unwrap は、包んだ中の ResponseWriter を返す（http.ResponseController が使う）。
func (ww *watchWriter) Unwrap() http.ResponseWriter { return ww.w }

// writerOnly は、ReadFrom を隠して Write だけを見せる（io.Copy が ReadFrom を呼び返して止まらなくなるのを防ぐ）。
type writerOnly struct{ io.Writer }

// finish は、受け口が終わったあとに、番号と Info の記録を決める。記録は 1 つの呼び出しで 1 つだけ。
func (ww *watchWriter) finish(r *http.Request) {
	if ww.hijacked {
		return
	}
	gone := ww.req.Err() != nil
	if !ww.wroteHeader && gone {
		// 何も書かずに終わり、打ち切られていた。Go の決まり（200）にせず 499 にする。
		ww.replaced = true
		ww.wroteHeader = true
		ww.w.WriteHeader(StatusClientClosed)
	}
	switch {
	case ww.writeFailed:
		slog.Info(msgWriteFailed, "method", r.Method, "path", LogPath(r), "status", ww.status)
	case ww.replaced:
		slog.Info(msgCancelled, "method", r.Method, "path", LogPath(r), "status", ww.status)
	case gone && ww.status >= 400 && ww.status < 500:
		// 断りを書いたあとに打ち切られた（番号はそのまま）。断りには重い記録がないので、打ち切りを Info で残す。
		slog.Info(msgCancelled, "method", r.Method, "path", LogPath(r), "status", ww.status)
	}
}
