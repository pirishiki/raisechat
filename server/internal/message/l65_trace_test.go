package message

import (
	"context"
	"fmt"
	"github.com/pirishiki/raisechat/server/internal/db"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-65 の PR-1 の場面（DB 設計書 5.3）のテストが共通で使う、DB への往復の数え方と、2 本の接続の順の作り方。
// 根拠は設計書だけ：5 章の「鍵を持つ間の往復」「送信と、チャンネルから抜ける・外すが同時」「鍵を取らずに済ませる、何も変えない操作」、
// 5.3 の表。製品のコードの今の作りには合わせていない。
// このファイルで足す名前は、ほかと重ならないよう l65 で始める。

// l65Tracer は、その接続で DB へ送られた文を順に覚える（pgx の QueryTracer と BatchTracer の両方）。
// 「往復」は、DB へ送る 1 回（1 つの文、または pgx の Batch 1 つ）を 1 と数える（DB 設計書 5.3）。
// Batch の中の 1 文ずつ（TraceBatchQuery）は数えない。
type l65Tracer struct {
	mu   sync.Mutex
	sqls []string
	// onFirstEnd は、次に終わった 1 回目の文のあとで、1 回だけ呼ぶ（E-08：入り口の確かめの直後に、ほかの接続が割りこむため）。
	onFirstEnd func()
	// onMatch は、「この文が終わった直後」を条件で決める割りこみ（S-15：書いた人の名前を読む文が終わった直後）。
	// 引数は、終わった文と、それより前に会話の行の UPDATE が送られたか。true を返したら、onMatchHook を 1 回だけ呼ぶ。
	onMatch     func(sql string, afterConvUpdate bool) bool
	onMatchHook func()
}

type l65SQLKey struct{}

// interruptAfterFirst は、次に終わった 1 回目の文の直後に、fn を 1 回だけ呼ぶよう決める。
func (tr *l65Tracer) interruptAfterFirst(fn func()) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.onFirstEnd = fn
}

// interruptAfterMatch は、条件に合う文が終わった直後に、fn を 1 回だけ呼ぶよう決める。
func (tr *l65Tracer) interruptAfterMatch(match func(sql string, afterConvUpdate bool) bool, fn func()) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.onMatch, tr.onMatchHook = match, fn
}

// reset は、覚えた文を空にする（数えたい呼び出しの直前に呼ぶ。部品の用意で送った文を混ぜないため）。
func (tr *l65Tracer) reset() {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.sqls = nil
	tr.onFirstEnd = nil
	tr.onMatch, tr.onMatchHook = nil, nil
}

func (tr *l65Tracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	// pgxpool は、しばらく使っていない接続を取り出すとき、生きているかを ";" の 1 文で確かめることがある。
	// 製品の往復ではないので、数えない。
	if strings.TrimSpace(data.SQL) == ";" {
		return ctx
	}
	tr.mu.Lock()
	tr.sqls = append(tr.sqls, data.SQL)
	tr.mu.Unlock()
	return context.WithValue(ctx, l65SQLKey{}, data.SQL)
}

func (tr *l65Tracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	tr.mu.Lock()
	hook := tr.onFirstEnd
	tr.onFirstEnd = nil
	if hook == nil && tr.onMatch != nil {
		sql, _ := ctx.Value(l65SQLKey{}).(string)
		before := false
		// 今の文は覚えた文の最後にある（この tracer の接続は 1 つの呼び出しが順に使う）。それより前に UPDATE があったか。
		for i := 0; i+1 < len(tr.sqls); i++ {
			if l65IsConvUpdate(tr.sqls[i]) {
				before = true
			}
		}
		if sql != "" && tr.onMatch(sql, before) {
			hook = tr.onMatchHook
			tr.onMatch, tr.onMatchHook = nil, nil
		}
	}
	tr.mu.Unlock()
	if hook != nil {
		// 鍵を放してから呼ぶ（呼ばれた先が、同じ tracer を使う別の接続の文を送っても止まらないように）。
		hook()
	}
}

func (tr *l65Tracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceBatchStartData) context.Context {
	// Batch 1 つを 1 と数える。中身の文は、失敗の文で見えるよう、印の「BATCH:」のあとに並べて覚える。
	var parts []string
	if data.Batch != nil {
		for _, q := range data.Batch.QueuedQueries {
			parts = append(parts, q.SQL)
		}
	}
	tr.mu.Lock()
	tr.sqls = append(tr.sqls, "BATCH: "+strings.Join(parts, " ;; "))
	tr.mu.Unlock()
	return ctx
}

func (tr *l65Tracer) TraceBatchQuery(_ context.Context, _ *pgx.Conn, _ pgx.TraceBatchQueryData) {}

func (tr *l65Tracer) TraceBatchEnd(_ context.Context, _ *pgx.Conn, _ pgx.TraceBatchEndData) {}

// l65Norm は、SQL の空白をそろえて小文字にする（改行・字下げの違いで見落とさないため）。
func l65Norm(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}

// snapshot は、今までに覚えた文の写し。
func (tr *l65Tracer) snapshot() []string {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return append([]string(nil), tr.sqls...)
}

// show は、失敗の文に出す、覚えた文の一覧（1 文を 90 文字までにして、番号つきで並べる）。
func l65Show(sqls []string) string {
	var b strings.Builder
	for i, s := range sqls {
		n := l65Norm(s)
		if len(n) > 90 {
			n = n[:90] + "…"
		}
		fmt.Fprintf(&b, "\n  %d: %s", i+1, n)
	}
	return b.String()
}

// l65IsConvUpdate は、会話の行の UPDATE（通し番号か変わった回数を進める文。往復を数える起点）か。
func l65IsConvUpdate(sql string) bool {
	n := l65Norm(sql)
	return strings.Contains(n, "update conversations set last_seq") || strings.Contains(n, "update conversations set last_change")
}

// afterConvUpdate は、「会話の行の UPDATE のあと、確定までの往復」の数（確定の文を含む）を返す。
// 起点は、会話の行の UPDATE を含む最初の文。確定は、SQL が commit の文（大文字小文字を問わない）。
// 起点か確定が見つからなければ ok は false（数えられない）。
func (tr *l65Tracer) afterConvUpdate() (n int, sqls []string, ok bool) {
	sqls = tr.snapshot()
	start := -1
	for i, s := range sqls {
		if l65IsConvUpdate(s) {
			start = i
			break
		}
	}
	if start < 0 {
		return 0, sqls, false
	}
	for i := start + 1; i < len(sqls); i++ {
		if l65Norm(sqls[i]) == "commit" {
			return i - start, sqls, true
		}
	}
	return 0, sqls, false
}

// l65TracedService は、往復を数える Tracer を付けた別の束で Service を作る。
// 世界（人・ワークスペース・メッセージ）は、ふつうの束（tOpen・edOpen）で作り、数えたい呼び出しだけをこの Service で行う。
// つなぎは pgxpool.ParseConfig → Tracer → pgxpool.NewWithConfig の順で作る（DB 設計書 5.3）。
func l65TracedService(t *testing.T) (*Service, *l65Tracer, *pgxpool.Pool) {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	tr := &l65Tracer{}
	cfg.ConnConfig.Tracer = tr
	// 製品と同じ見張りも付ける（先に付けた数えるトレーサーは残る。機械の検査 no_direct_sql_test.go の決まり）。
	sqlwatch.Attach(cfg)
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return NewService(pool), tr, pool
}

// l65WantRoundTrips は、会話の行の UPDATE のあと、確定までの往復が want 以下（exact なら、ちょうど want）かを確かめる。
func l65WantAfterUpdate(t *testing.T, label string, tr *l65Tracer, want int, exact bool) {
	t.Helper()
	n, sqls, ok := tr.afterConvUpdate()
	if !ok {
		t.Errorf("%s: 会話の行の UPDATE か確定（commit）の文が見つかりません。送られた文：%s", label, l65Show(sqls))
		return
	}
	if exact && n != want {
		t.Errorf("%s: 会話の行の UPDATE のあと、確定までの往復 = %d、ほしいのは %d。送られた文：%s", label, n, want, l65Show(sqls))
	}
	if !exact && n > want {
		t.Errorf("%s: 会話の行の UPDATE のあと、確定までの往復 = %d、ほしいのは %d 以下。送られた文：%s", label, n, want, l65Show(sqls))
	}
}

// --- 2 本の接続の順（鍵を持つ tx を置いて、呼び出しがそれを待つのを見てから進める） ---
// 待ちの見方は、既存の edHolder（pg_blocking_pids。edit_scene_test.go）をそのまま使う。Sleep で順を作らない（Q-275）。

// l65LockConv は、会話の行に FOR NO KEY UPDATE の鍵をかけたままの tx を置く（送信・編集・削除・リアクション・抜けるが取る鍵と同じ種類）。
func l65LockConv(t *testing.T, pool *pgxpool.Pool, convID int64) *edHolder {
	t.Helper()
	return edNewHolder(t, pool, `SELECT 1 FROM conversations WHERE id = $1 FOR NO KEY UPDATE`, convID)
}

// l65Leave は、holder の tx の中で、その人を会話から抜かせる（conversation_members の行を消す。確定は呼ぶ側）。
func l65Leave(t *testing.T, h *edHolder, convID, userID int64) {
	t.Helper()
	tag, err := h.tx.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, convID, userID)
	if err != nil {
		t.Fatalf("会話から抜けさせられません: %v", err)
	}
	if tag.RowsAffected() != 1 {
		t.Fatalf("抜けさせる行が %d 行（1 行のはず）", tag.RowsAffected())
	}
}

// l65GoSend は、Send を別の goroutine で始める（見切りつきの札）。
func l65GoSend(svc *Service, w edWorld, user int64, body, key string) <-chan l65SendOut {
	ch := make(chan l65SendOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		s, err := svc.Send(ctx, user, w.wsID, w.convID, body, key)
		ch <- l65SendOut{sent: s, err: err}
	}()
	return ch
}

type l65SendOut struct {
	sent Sent
	err  error
}

// l65GoReply は、Reply を別の goroutine で始める。
func l65GoReply(svc *Service, w edWorld, user, parent int64, body, key string) <-chan l65SendOut {
	ch := make(chan l65SendOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		s, err := svc.Reply(ctx, user, w.wsID, w.convID, parent, body, key)
		ch <- l65SendOut{sent: s, err: err}
	}()
	return ch
}

// l65GoRemove は、RemoveReaction を別の goroutine で始める（rxGoAdd の取り消し版。返事の中身も返す）。
func l65GoReact(svc *Service, w edWorld, user, msgID int64, emoji string, add bool) <-chan l65ReactOut {
	ch := make(chan l65ReactOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		var r Reacted
		var err error
		if add {
			r, err = svc.AddReaction(ctx, user, w.wsID, w.convID, msgID, emoji)
		} else {
			r, err = svc.RemoveReaction(ctx, user, w.wsID, w.convID, msgID, emoji)
		}
		ch <- l65ReactOut{reacted: r, err: err}
	}()
	return ch
}

type l65ReactOut struct {
	reacted Reacted
	err     error
}

// l65Recv は、見切りまで待って、結果を受け取る（見切りは合否ではない）。
func l65Recv[T any](t *testing.T, label string, ch <-chan T) T {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-testwait.After():
		t.Fatalf("%s: 見切り（合否ではない）の %v たっても終わりません（鍵の待ち合いで止まっている）", label, testwait.GiveUp)
		var zero T
		return zero
	}
}

// l65Tee は、edHolder の start・noWait が使う edOut の形の道を、別の型の結果（送信・リアクションの返事）の呼び出しにも使うための分け口。
// start・noWait は、呼び出しが鍵を待ち始めたか・待たずに終わったかを見て、edOut の道から返事を受け取る。
// 返事の中身（Changed やメッセージ）は、もう 1 本の道（full）に同じものを流すので、そちらで受け取る。
func l65Tee[T any](src <-chan T, errOf func(T) error) (<-chan edOut, <-chan T) {
	out := make(chan edOut, 1)
	full := make(chan T, 1)
	go func() {
		r := <-src
		full <- r
		out <- edOut{err: errOf(r)}
	}()
	return out, full
}

func l65SendErr(o l65SendOut) error   { return o.err }
func l65ReactErr(o l65ReactOut) error { return o.err }
