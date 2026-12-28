package db

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
)

// RequeueFile は、置き場のファイルの名前を、消す待ち行列（file_deletions）に入れ直す。消すのは 10 分たってから
// （locked_until の既定値。DB の変更 00019）。入れたら true。
//
// 送る処理が使わずに終わった時（失敗・行が消えていた）に呼ぶ。行が消えた時に入った名前は、送り終わる前に
// 片づけがもう外したかもしれないので、終わった側がもう一度残す。もう名前があれば（片づけが処理している途中でも）、
// 期限を新しくする：片づけは「自分が付けた期限のままの行」だけを外すので、この名前は残り、10 分後に消される。
//
// 名前を持つ行（添付・保存前のアバター・使っているアバター）がまだあれば、入れずに false。確定の結果が分からないまま
// DB が切れた時など、失敗と思っていても、使われているかもしれない。その行が消える時に、トリガーが名前を入れる。
func RequeueFile(ctx context.Context, pool *pgxpool.Pool, key string) (bool, error) {
	tag, err := ExecToEnd(ctx, pool,
		`INSERT INTO file_deletions (object_key)
		 SELECT $1
		  WHERE NOT EXISTS (SELECT 1 FROM attachments WHERE object_key = $1)
		    AND NOT EXISTS (SELECT 1 FROM avatar_uploads WHERE object_key = $1)
		    AND NOT EXISTS (SELECT 1 FROM users WHERE avatar_key = $1)
		 ON CONFLICT (object_key) DO UPDATE SET created_at = clock_timestamp(), locked_until = EXCLUDED.locked_until`, key)
	return err == nil && tag.RowsAffected() > 0, err
}
