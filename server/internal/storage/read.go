package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"time"

	"github.com/minio/minio-go/v7"
)

// readWait は、置き場から読む時に、置き場を待つ 1 回の上限（要件定義書の L-176・Q-781）。
// 頭（大きさなど）の問い合わせも、中身の 1 回の読み（32KB）も、1 回ごとに数える。相手（ブラウザー）が受け取るのを待つ時間は数えない。
// 全体の時間に上限を付けないのは、遅い回線で長い動画を見る人を、正しいのに切ってしまうため。
//
// 部品は、置き場が 503 などで断り続けると、10 回まで試す（待ちだけで、長くて 8.4 秒）。それより短くすると、
// 「断られた」という本当の理由が記録に残らない。
const readWait = 15 * time.Second

// tooLate は、readWait の中で次が届かなかった失敗。
// 黙ったのか、遅いだけなのか、断り続けたのかは、部品が教えないので、言い切らない。
type tooLate struct{ limit time.Duration }

func (e tooLate) Error() string {
	return fmt.Sprintf("置き場から、%v 秒の中で次の中身が届きませんでした（置き場が答えない・遅い・断り続けている、のどれか）", e.limit.Seconds())
}

// brokenRead は、中身の途中で切れた失敗。
type brokenRead struct{ err error }

func (brokenRead) Error() string {
	return "置き場から読む途中で、つなぎが切れました"
}
func (b brokenRead) Unwrap() error { return b.err }

// tooShort は、頭が答えた大きさより前で、中身が終わった失敗（Q-788）。
type tooShort struct{ size, at int64 }

func (e tooShort) Error() string {
	return fmt.Sprintf("置き場の中身が、%d バイトのはずなのに、%d バイトで終わりました", e.size, e.at)
}

// rawObject は、部品が返すファイル（*minio.Object）。
type rawObject interface {
	Object
	Stat() (minio.ObjectInfo, error)
}

// waitedObject は、置き場を待つ 1 回ごとに上限を付けたファイル。
// 上限が来たら、このファイルの札だけを、理由（tooLate）を付けて打ち切る。理由は札が覚えるので、
// あとから来た読みにも同じ理由を返す。相手が先に去っていれば、札の理由は「去った」のまま変わらない（先に来たほうが残る）。
type waitedObject struct {
	raw    rawObject
	ctx    context.Context
	cancel context.CancelCauseFunc
	limit  time.Duration
	size   int64 // 頭が答えた大きさ
	at     int64 // 次に読む位置
}

// openWaited は、get でファイルを開き、頭の返事を待つ。
func openWaited(ctx context.Context, limit time.Duration, get func(context.Context) (rawObject, error)) (Object, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	raw, err := get(ctx)
	if err != nil {
		cancel(nil)
		return nil, fmt.Errorf("置き場から読めません: %w", failure(err))
	}
	o := &waitedObject{raw: raw, ctx: ctx, cancel: cancel, limit: limit}
	// 部品は、読み始めるまで通信しない。ここで一度だけ確かめて、ないものを ErrNotFound にする。
	err = o.wait(func() error {
		info, err := raw.Stat()
		o.size = info.Size
		return err
	})
	if late := o.late(); late != nil {
		// 頭がちょうどに届いても、札はもう切れている。成功にすると、200 と言ったあとに、空で切れてしまう。
		err = late
	}
	if err == nil {
		return o, nil
	}
	_ = o.Close()
	if isNotFound(err) {
		return nil, ErrNotFound
	}
	return nil, fmt.Errorf("置き場から読めません: %w", readFailure(err))
}

// late は、上限で切ったなら、その理由を返す。
func (o *waitedObject) late() error {
	var e tooLate
	if errors.As(context.Cause(o.ctx), &e) {
		return e
	}
	return nil
}

// wait は、置き場を待つ do を、上限を付けて動かす。間に合った do の結果は変えない
// （ちょうどに届いた分は渡し、次の読みで理由を返す）。
func (o *waitedObject) wait(do func() error) error {
	if late := o.late(); late != nil {
		return late
	}
	timer := time.AfterFunc(o.limit, func() { o.cancel(tooLate{o.limit}) })
	err := do()
	if !timer.Stop() {
		// 時計は切れたのに、札を切る流れがまだ動いていないことがある。ここで切っておかないと、
		// 「間に合った」と返したすぐあとに札が切れ、200 と言ったあとに空で切れる・記録のない 500 になる。
		o.cancel(tooLate{o.limit})
	}
	if err == nil || errors.Is(err, io.EOF) {
		return err
	}
	if late := o.late(); late != nil {
		// 部品が返すのは「打ち切り」だけのことがある。そのまま返すと、相手が去ったのと見分けられず、故障の記録が消える。
		return late
	}
	return err
}

// readFailure は、読む失敗の文を、置き場の場所やファイルの名前が出ない文に替える（L-175）。
// 終わりの印（io.EOF）と、ここで作った理由（上限・足りない）は、そのまま返す。
func readFailure(err error) error {
	var late tooLate
	var short tooShort
	var op *net.OpError
	switch {
	case err == nil, errors.Is(err, io.EOF), errors.As(err, &late), errors.As(err, &short):
		return err
	case errors.Is(err, io.ErrUnexpectedEOF), errors.As(err, &op) && op.Op == "read":
		// つながったあとの読みで切れた。failure に任せると「相手に届きません」になり、つなげない故障と見分けられない。
		return brokenRead{err}
	default:
		return failure(err)
	}
}

func (o *waitedObject) Read(p []byte) (n int, err error) {
	err = o.wait(func() (err error) {
		n, err = o.raw.Read(p)
		return err
	})
	o.at += int64(n)
	if errors.Is(err, io.EOF) && o.at < o.size {
		// 部品は、これを「ふつうに終わった」と返す。そのままにすると、相手には途中で切れたと見えるのに、記録が残らない。
		err = tooShort{size: o.size, at: o.at}
	}
	return n, readFailure(err)
}

func (o *waitedObject) Seek(offset int64, whence int) (n int64, err error) {
	err = o.wait(func() (err error) {
		n, err = o.raw.Seek(offset, whence)
		return err
	})
	if err == nil {
		o.at = n
	}
	return n, readFailure(err)
}

// Close は、先に札を打ち切る（まだ待っている読みがあっても、すぐ終わるように）。
func (o *waitedObject) Close() error {
	o.cancel(nil)
	return o.raw.Close()
}
