package db

// 確定の入り口（DB 設計書「5.1 呼び出しが途中で打ち切られたときの確定」）。
//
// 呼び出しの途中で相手がいなくなると、Go は呼び出しの札を打ち切る。その札のまま確定（COMMIT）を送ると、
// 送っている最中に打ち切られたとき、DB では確定したのに「できませんでした」になり、確定のあとの知らせが飛ばされる。
// それを起こさないため、確定・巻き戻し・1 文だけの書きこみ・打ち切られない札を作ることは、全部ここを通す
// （ほかの所に直接書くと、機械の検査が落ちる）。
//
//   - 最後までやる（ToEnd）：打ち切られない札で、始めてから CommitWindow まで。
//   - やめてよい（OrStop）：打ち切られた札のまま。使う所に理由を書く。

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

const (
	// CommitWindow は、最後までやる確定（と、そのあとに続く知らせる相手の調べ）の期限（Q-284）。
	// 止めるときに呼び出しを待つ 20 秒（cmd/server の shutdownWait）より短くする。
	CommitWindow = 15 * time.Second
	// RollbackWindow は、巻き戻しの期限。
	RollbackWindow = 5 * time.Second
)

// ErrCommitWindow は、確定・1 文が CommitWindow の中で終わらなかったときのエラー。
// 決まり：打ち切り（context.Canceled・context.DeadlineExceeded）を含めない。
// 理由：原因が「サーバーが決めた期限」だと、エラーの名前で分かるようにするため。また、記録の口（reqctx.LogFailure）が
// 「打ち切りが原因で、相手もいない」エラーを書かないときの判定（Q-288）が変わっても、この故障の記録が消えないようにするため。
var ErrCommitWindow = errors.New("確定が期限までに終わりませんでした")

// Execer は、1 文を送れるもの（*pgxpool.Pool・pgx.Tx・*pgx.Conn）。
type Execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// RowQuerier は、1 行を読む 1 文を送れるもの。
type RowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

type windowKey struct{}

// WithCommitWindowForTests は、テストのときだけ、CommitWindow を d に縮める（15 秒を待たずに期限を試すため）。本番では呼ばない。
func WithCommitWindowForTests(ctx context.Context, d time.Duration) context.Context {
	return WithCommitWindowFuncForTests(ctx, func() time.Duration { return d })
}

// WithCommitWindowFuncForTests は、テストのときだけ、期限の長さを「最後までやる札・確定のあとの札を作るたびに」f に聞く。本番では呼ばない。
// 呼び出しを通したテストで、ねらった札だけを期限切れにするため。呼び出し全体を短い本物の時間に縮めると、
// 成功しないといけない文（確定そのもの など）まで PC の速さと競争になる（要件定義書の L-71）。
// f が 0 以下を返すと、その札は作った時からもう期限が切れている（本物の時間を待たない）。
func WithCommitWindowFuncForTests(ctx context.Context, f func() time.Duration) context.Context {
	return context.WithValue(ctx, windowKey{}, f)
}

func commitWindow(ctx context.Context) time.Duration {
	if f, ok := ctx.Value(windowKey{}).(func() time.Duration); ok {
		return f()
	}
	return CommitWindow
}

// detachedUntil は、打ち切られない札を、期限 deadline で作り、「打ち切られない札」の印を付ける。
//
// 外の札がもう「打ち切られない札」（KeepGoing・AfterCommit などで作ったもの）なら、その期限より先には伸ばさない。
// WithoutCancel は外の期限も捨てるので、そのままだと KeepGoing で決めた短い期限の中で ExecToEnd を呼ぶたびに
// CommitWindow（15 秒）に伸び、続けて呼ぶと止めるときの待ち（20 秒）をこえてしまう（期限は 1 つ：Q-284）。
// 外がふつうの呼び出しの札のときは、その期限を引き継がない（呼び出し側の期限で確定を切らない：Q-282）。
func detachedUntil(ctx context.Context, deadline time.Time) (context.Context, context.CancelFunc) {
	if outer, ok := ctx.Deadline(); ok && reqctx.IsDetached(ctx) && outer.Before(deadline) {
		deadline = outer
	}
	return detachedOwn(ctx, deadline)
}

// detachedOwn は、外の期限を見ずに、打ち切られない札を期限 deadline で作り、印を付ける。
// context.WithoutCancel は、製品のコードではここだけで使う（値はそのまま残るので、テストの見張りも届く）。
// 直接使うのは Rollback だけ（巻き戻しは外の期限が過ぎていても自分の 5 秒で送る。DB 設計書 5.1 の「期限は外より伸ばさない」の例外）。
func detachedOwn(ctx context.Context, deadline time.Time) (context.Context, context.CancelFunc) {
	c, cancel := context.WithDeadline(context.WithoutCancel(ctx), deadline)
	return reqctx.WithDetachedMark(c), cancel
}

// toEnd は、最後までやる確定・1 文の札を作る。期限は今から CommitWindow。
// 始めた時刻を呼び出しに覚えさせる（AfterCommit が、同じ時刻から同じ期限を使うため）。
func toEnd(ctx context.Context) (context.Context, context.CancelFunc) {
	start := time.Now()
	reqctx.NoteCommitStart(ctx, start)
	return detachedUntil(ctx, start.Add(commitWindow(ctx)))
}

// windowErr は、最後までやる札の期限が切れて失敗したなら ErrCommitWindow に替える（打ち切りを含めない）。
func windowErr(cctx context.Context, err error) error {
	if err != nil && errors.Is(cctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("%w（%v）", ErrCommitWindow, err)
	}
	return err
}

// CommitToEnd は、最後までやる確定。呼び出しが打ち切られていても確定を送り、最後まで待つ。
// 書く操作のまとまりは、相手が去っただけで、やめてほしいわけではない。確定のあとに知らせ・線を閉じるが続く。
func CommitToEnd(ctx context.Context, tx pgx.Tx) error {
	cctx, cancel := toEnd(ctx)
	defer cancel()
	return windowErr(cctx, tx.Commit(cctx))
}

// CommitOrStop は、やめてよい確定（打ち切られた札のまま）。読むだけのまとまりなど、使う所に理由を書く。
//
// もう打ち切られていたら、確定を送らずに、ここで巻き戻す。打ち切られた札で確定を頼むと、pgx は送らずに失敗し、
// 開いたままのまとまりを持つ接続を捨てる（あとの Rollback では戻せない）。
func CommitOrStop(ctx context.Context, tx pgx.Tx) error {
	if err := ctx.Err(); err != nil {
		_ = Rollback(ctx, tx)
		return err
	}
	return tx.Commit(ctx)
}

// Rollback は、巻き戻し。いつも打ち切られない札で、RollbackWindow まで。
// 打ち切られた札で巻き戻すと、pgx は DB との接続を捨てて作り直すため（接続の数は少ない）。
// もう確定・巻き戻し済みなら、pgx が何もせずに pgx.ErrTxClosed を返す。
// ふだんは `defer db.Rollback(ctx, tx)` で使い、返すエラーは捨てる（巻き戻せなかった接続は pgx が捨てる）。
// 途中で巻き戻してから先へ進む所（送信のやり直し）は、エラーを見る。
// 外の札がもう打ち切られない札で、その期限が過ぎていても（または 5 秒より短くても）、外の期限は引き継がず今から 5 秒。
// 引き継ぐと、期限の過ぎた札では ROLLBACK を送れず、pgx が接続を捨てる（上の理由に反する。PR #41 で決めた A）。
// 巻き戻しは短く終わるので、伸びるのは長くても 5 秒。
func Rollback(ctx context.Context, tx pgx.Tx) error {
	rctx, cancel := detachedOwn(ctx, time.Now().Add(RollbackWindow))
	defer cancel()
	return tx.Rollback(rctx)
}

// ExecToEnd は、最後までやる 1 文。送る前に ctx が打ち切られていたら、送らずに ctx.Err() を返す
// （まとまりで確定の前に打ち切られたのと同じ結果）。送り始めたら、打ち切られない札で最後まで。
func ExecToEnd(ctx context.Context, q Execer, sql string, args ...any) (pgconn.CommandTag, error) {
	if err := ctx.Err(); err != nil {
		return pgconn.CommandTag{}, err
	}
	cctx, cancel := toEnd(ctx)
	defer cancel()
	tag, err := q.Exec(cctx, sql, args...)
	return tag, windowErr(cctx, err)
}

// ScanToEnd は、最後までやる 1 文で、1 行を読み取る（INSERT … RETURNING など）。送る前の決まりは ExecToEnd と同じ。
func ScanToEnd(ctx context.Context, q RowQuerier, sql string, args []any, dest ...any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	cctx, cancel := toEnd(ctx)
	defer cancel()
	return windowErr(cctx, q.QueryRow(cctx, sql, args...).Scan(dest...))
}

// ExecOrStop は、やめてよい 1 文（打ち切られた札のまま）。使う所に理由を書く。
func ExecOrStop(ctx context.Context, q Execer, sql string, args ...any) (pgconn.CommandTag, error) {
	return q.Exec(ctx, sql, args...)
}

// AfterCommit は、確定のあとに続く動き（知らせる相手を調べる）の札。打ち切られない。
// 期限は、この呼び出しでいちばん新しく確定を始めた時刻から CommitWindow（始めていなければ今から）。期限は 1 つ。
func AfterCommit(ctx context.Context) (context.Context, context.CancelFunc) {
	start, ok := reqctx.CommitStart(ctx)
	if !ok {
		start = time.Now()
	}
	return detachedUntil(ctx, start.Add(commitWindow(ctx)))
}

// KeepGoing は、打ち切られない札を、期限 d で作る（失敗のあとの片づけ・置き場から消す など）。
func KeepGoing(ctx context.Context, d time.Duration) (context.Context, context.CancelFunc) {
	return detachedUntil(ctx, time.Now().Add(d))
}
