// Package recent は、「少し前に、同じものを作っていないか」の数え方（L-105・Q-695）を 1 か所に持つ。
// ワークスペースと招待リンクの「作る」が使う。
package recent

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Window は、「少し前」の長さ。ちょうどこの長さだけ前のものは、入れる（U-08）。
const Window = 10 * time.Minute

// Since は、at から見て「少し前」に入る、一番古い時刻。
// 作った時刻がこれ以上（>=）なら、少し前に作ったもの。
func Since(at time.Time) time.Time {
	return at.Add(-Window)
}

// Now は、DB の今の時刻を読む。必ず、作る処理の鍵を取ったあとに呼ぶ。
//
// now() は、まとまりを始めた時刻なので使わない。鍵を待っていた間の分だけ古くなり、
// 10 分をこえたものまで「少し前」に数えてしまう。
func Now(ctx context.Context, tx pgx.Tx) (time.Time, error) {
	var at time.Time
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&at); err != nil {
		return time.Time{}, fmt.Errorf("DB の時刻を読めません: %w", err)
	}
	return at, nil
}
