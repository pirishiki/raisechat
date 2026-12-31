package message

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// 添付の片づけ（機能定義書の F-16「片づけ」、DB 設計書の file_deletions）。
//
//   - 1 分ごと：消す待ち行列（file_deletions）の名前を、置き場から消す。消せたら行も消す。失敗したら次の回にもう一度。
//   - 1 時間ごと：送らないまま 24 時間たった添付の行を消す（ファイルは、DB の決まりで待ち行列に入る）。
//
// サーバーが 2 台・片づけが 2 回同時に動いても、同じ行を 2 つが同時に扱わない：
//   - 送らなかった添付：行に鍵をかけて取り、ほかが鍵を持っている行は飛ばす（FOR UPDATE SKIP LOCKED）。
//   - 消す待ち行列：短い 1 文で行に「処理中の期限」（locked_until）を付けて取る。置き場から消すのは、その文が
//     終わってから（鍵を持ったまま、遅い置き場を待たない）。期限の間は、ほかの片づけは取らない。
//
// 入れたばかりの名前には、DB の決まりが「今から 10 分後」の期限を付ける（DB の変更 00019）。
// 送っている途中のファイルより先に、名前だけを外してしまわないため。

const (
	// fileDeletionBatch は、1 回に置き場から消す数。
	fileDeletionBatch = 100
	// unsentCleanupBatch は、1 回に消す、送らなかった添付の行の数。
	unsentCleanupBatch = 500
	// fileDeletionTimeout は、置き場で 1 つ消すのを待つ長さ。
	fileDeletionTimeout = 30 * time.Second
	// fileDeletionLease は、取った行の「処理中の期限」。1 回で消す数 × 待つ長さ（100 × 30 秒 = 50 分）より長くする
	// （期限が切れたら、ほかの片づけが同じ名前を取れる。サーバーが途中で止まっても、期限のあとに消される）。
	fileDeletionLease = time.Hour
	// fileDeletionEndTimeout は、終わりの 2 つの文（消す・期限を戻す）の、文ごとの持ち時間（止めている途中でも動かす）。
	fileDeletionEndTimeout = 10 * time.Second
	// fileCleanupInterval・unsentCleanupInterval は、片づけのループの刻みの本番の値（NewService が入れる）。
	fileCleanupInterval   = time.Minute
	unsentCleanupInterval = time.Hour
	// uploadFailCleanupTimeout は、アップロードが途中で失敗したときに、行を消す長さ。
	uploadFailCleanupTimeout = 10 * time.Second
	// uploadDiscardTimeout は、入れ終わる前に行が消えていたときに、待ち行列に入れ直して置き場から消す長さ。
	// 止めるときの待ち（20 秒）より長いが、待ち行列に先に入れるので、途中で止められても名前は残る（DB 設計書 5.1）。
	uploadDiscardTimeout = 30 * time.Second
	// fileRecheckTimeout は、ファイルがなかったときに、行を読み直す長さ（相手が去っても続ける）。
	fileRecheckTimeout = 5 * time.Second
)

// fileDeletionClaim は、取った待ち行列の行（名前と、付けた期限）。
type fileDeletionClaim struct {
	Key   string
	Until time.Time
}

// ProcessFileDeletions は、消す待ち行列から、古いものを 100 個まで取り、置き場から消す。消せた数を返す。
// 置き場で失敗した名前は、行を残して次の回にもう一度試す（ほかの名前は続けて消す）。
//
//	① 短い 1 文で、取る行に処理中の期限を付ける（ほかが鍵を持っている行・期限の間の行は飛ばす）。文が終われば鍵は外れる
//	② 鍵を持たずに、置き場から 1 つずつ消す（遅い置き場を待つ間、アップロードの入れ直しなどを待たせない）
//	③ 消せた行は、自分が付けた期限のままのときだけ消す。期限が変わっていたら（アップロードが入れ直して空に戻した）、
//	   消している間に同じ名前のファイルがまた置かれたかもしれないので、残して次の回に消す
//	④ 消せなかった行は、期限を空に戻す（次の回にすぐ試せる）
func (s *Service) ProcessFileDeletions(ctx context.Context) (int, error) {
	n, _, _, err := s.processFileDeletions(ctx, nil)
	return n, err
}

// processFileDeletions は ProcessFileDeletions の中身。skip の名前は取らない（同じ回の片づけで、もう失敗した名前。
// 消せない名前が 100 個以上あっても、そのうしろの名前に順番が回るように）。
// 返すのは、消せた数・取った数・消せなかった名前。
func (s *Service) processFileDeletions(ctx context.Context, skip []string) (int, int, []string, error) {
	// 止める合図で打ち切られた失敗は Warn を書かない（止める合図を呼び出しの札とみなす。機能定義書 2.5）。
	ctx = reqctx.WatchStop(ctx)
	if s.store == nil {
		return 0, 0, nil, ErrStorage
	}
	if skip == nil {
		skip = []string{}
	}
	// 取る行は、MATERIALIZED で 1 回だけ選ぶ（選ぶ文が何度も評価されて、100 個をこえて取らないように）。
	// 消しに行く順も古い順にする。UPDATE の RETURNING は、返す順が決まっていない（picked の ORDER BY は、
	// どの行を取るかを決めるだけ）。並べないと、止める合図で途中で打ち切ったとき、新しい名前を消して古い名前が
	// 残ることがある（2026-12-19、CI で TestFileDeletionCtxCancelledMidway が落ちて見つけた。手元では 300 回に数回）。
	rows, err := s.pool.Query(ctx,
		`WITH picked AS MATERIALIZED (
		        SELECT object_key FROM file_deletions
		         WHERE (locked_until IS NULL OR locked_until < clock_timestamp())
		           AND object_key <> ALL($3::text[])
		         ORDER BY created_at, object_key
		         LIMIT $1
		           FOR UPDATE SKIP LOCKED),
		      claimed AS (
		        UPDATE file_deletions f
		           SET locked_until = clock_timestamp() + $2::interval
		          FROM picked
		         WHERE f.object_key = picked.object_key
		        RETURNING f.object_key, f.locked_until, f.created_at)
		 SELECT object_key, locked_until FROM claimed ORDER BY created_at, object_key`,
		fileDeletionBatch, fmt.Sprintf("%d milliseconds", fileDeletionLease.Milliseconds()), skip)
	if err != nil {
		return 0, 0, nil, fmt.Errorf("消す待ち行列を読めません: %w", err)
	}
	claims, err := pgx.CollectRows(rows, pgx.RowToStructByPos[fileDeletionClaim])
	if err != nil {
		return 0, 0, nil, fmt.Errorf("消す待ち行列を読めません: %w", err)
	}
	var doneKeys, failedKeys []string
	var doneUntil, failedUntil []time.Time
	for _, c := range claims {
		// 止める合図のあとは、残りを消しに行かない（打ち切られて、取った数だけ Warn が並ぶのを防ぐ）。
		// 取った行は「消せなかった」に入れ、下で期限を空に戻すので、次に起動したときの片づけがすぐ取り直す。
		if ctx.Err() != nil {
			failedKeys = append(failedKeys, c.Key)
			failedUntil = append(failedUntil, c.Until)
			continue
		}
		// 置き場が止まっているときに、1 つで長く待たないよう、1 つずつ時間を区切る。
		rctx, cancel := context.WithTimeout(ctx, fileDeletionTimeout)
		err := s.store.Remove(rctx, c.Key)
		cancel()
		if err != nil {
			// 消している最中に止める合図が来て打ち切られたのなら、LogFailure が書かない（置き場の故障なら、合図と重なっても書く）。
			reqctx.LogFailure(ctx, slog.LevelWarn, "置き場からファイルを消せませんでした。次の回にもう一度試します", err, "key", c.Key)
			failedKeys = append(failedKeys, c.Key)
			failedUntil = append(failedUntil, c.Until)
			continue
		}
		doneKeys = append(doneKeys, c.Key)
		doneUntil = append(doneUntil, c.Until)
	}
	// 終わりの 2 つの文は、ctx が切れても（サーバーを止めた など）動かす。動かさないと、消せた行・消せなかった行が
	// 期限（1 時間）の間、誰にも取られずに止まる。持ち時間は、文ごとに 10 秒。
	endCtx := func() (context.Context, context.CancelFunc) {
		return db.KeepGoing(ctx, fileDeletionEndTimeout)
	}
	if len(failedKeys) > 0 {
		// 期限を空に戻せなくても、期限が切れれば次の回に取れるので、失敗にはしない。
		uctx, ucancel := endCtx()
		_, err := s.pool.Exec(uctx,
			`UPDATE file_deletions f SET locked_until = NULL
			   FROM unnest($1::text[], $2::timestamptz[]) AS c(k, u)
			  WHERE f.object_key = c.k AND f.locked_until = c.u`, failedKeys, failedUntil)
		ucancel()
		if err != nil {
			reqctx.LogFailure(uctx, slog.LevelWarn, "消せなかった名前の期限を戻せませんでした。期限のあとに、もう一度試します", err)
		}
	}
	if len(doneKeys) == 0 {
		return 0, len(claims), failedKeys, nil
	}
	dctx, dcancel := endCtx()
	defer dcancel()
	tag, err := s.pool.Exec(dctx,
		`DELETE FROM file_deletions f
		   USING unnest($1::text[], $2::timestamptz[]) AS c(k, u)
		  WHERE f.object_key = c.k AND f.locked_until = c.u`, doneKeys, doneUntil)
	if err != nil {
		return 0, len(claims), failedKeys, fmt.Errorf("消す待ち行列から外せません: %w", err)
	}
	return int(tag.RowsAffected()), len(claims), failedKeys, nil
}

// CleanupStuckUploads は、入れ終わらない（ready が false の）まま olderThan より長くたった、送っていない添付の行を、
// 500 個まで消す。消した数を返す。ファイルは、DB の決まり（トリガー）で消す待ち行列に入る（Q-287）。
// 送信・編集が鍵を持っている行は飛ばす（ready でない行は送信に付けられないので、ふつうは当たらない）。
func (s *Service) CleanupStuckUploads(ctx context.Context, olderThan time.Duration) (int, error) {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM attachments
		  WHERE id IN (
		        SELECT id FROM attachments
		         WHERE message_id IS NULL AND NOT ready AND created_at < clock_timestamp() - $1::interval
		         ORDER BY created_at
		         LIMIT $2
		           FOR UPDATE SKIP LOCKED)
		    AND message_id IS NULL AND NOT ready`,
		fmt.Sprintf("%d milliseconds", olderThan.Milliseconds()), unsentCleanupBatch)
	if err != nil {
		return 0, fmt.Errorf("入れ終わっていない添付を消せません: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// CleanupUnsent は、送らないまま olderThan より長くたった添付の行を、500 個まで消す。消した数を返す。
// 送信・編集が鍵を持っている行は飛ばす（送信が先なら、確定後は付いているので、次の回にも対象にならない）。
func (s *Service) CleanupUnsent(ctx context.Context, olderThan time.Duration) (int, error) {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM attachments
		  WHERE id IN (
		        SELECT id FROM attachments
		         WHERE message_id IS NULL AND created_at < clock_timestamp() - $1::interval
		         ORDER BY created_at
		         LIMIT $2
		           FOR UPDATE SKIP LOCKED)
		    AND message_id IS NULL`,
		fmt.Sprintf("%d milliseconds", olderThan.Milliseconds()), unsentCleanupBatch)
	if err != nil {
		return 0, fmt.Errorf("送らなかった添付を消せません: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// CleanupUploadCancels は、olderThan より古い「取り消したアップロードの合言葉」を消す。消した数を返す。
// そのころには、元のアップロードはとうに終わっている（終わっていなくても、その行は 24 時間の片づけで消える）。
func (s *Service) CleanupUploadCancels(ctx context.Context, olderThan time.Duration) (int, error) {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM upload_cancels WHERE created_at < clock_timestamp() - $1::interval`,
		fmt.Sprintf("%d milliseconds", olderThan.Milliseconds()))
	if err != nil {
		return 0, fmt.Errorf("取り消しの記録を消せません: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// RunCleanupLoop は、片づけを後ろで動かし続ける。ctx が終わると止まる。
// 起動してすぐに 1 回ずつ動かし、そのあとは、置き場から消すのは 1 分ごと、送らなかった添付を消すのは 1 時間ごと
// （F-16「片づけ」）。すぐに 1 回動かすのは、1 時間より短い間隔で起動し直しが続いても、送らなかった添付の片づけが
// 一度も動かない（送っていない添付の 30 個の枠が空かない）、にならないため。
func (s *Service) RunCleanupLoop(ctx context.Context) {
	startTicks := func() (fileC, unsentC <-chan time.Time, stop func()) {
		fileTick := time.NewTicker(s.fileCleanupEvery)
		unsentTick := time.NewTicker(s.unsentCleanupEvery)
		return fileTick.C, unsentTick.C, func() { fileTick.Stop(); unsentTick.Stop() }
	}
	cleanupLoop(ctx, startTicks, s.runFileDeletions, s.runUnsentCleanup)
}

// cleanupLoop は、RunCleanupLoop の中身（刻みと止める合図の扱い）。刻みの作り方と動かす作業を受け取るので、
// テストは「もう来ている刻み」と数えるだけの作業を渡して、止めたあとに作業が始まらないかを確かめられる。
// 刻みは、起動直後の 1 回ずつが終わってから始める（始める前に作ると、1 回目が長いときに、すぐ次が動く）。
func cleanupLoop(ctx context.Context, startTicks func() (fileC, unsentC <-chan time.Time, stop func()), files, unsent func(context.Context)) {
	// 送らなかった添付を先に消す（消した行の名前は待ち行列に入るので、続けて置き場から消せる）。
	unsent(ctx)
	files(ctx)
	fileC, unsentC, stop := startTicks()
	defer stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-fileC:
			// 刻みと止める合図が同時に来て、刻みが選ばれたときは、片づけを始めずに帰る
			// （止めたあとに 1 回多く動き、終わった ctx で失敗の記録を出さないように）。
			if ctx.Err() != nil {
				return
			}
			files(ctx)
		case <-unsentC:
			if ctx.Err() != nil {
				return
			}
			unsent(ctx)
		}
	}
}

// runFileDeletions は、消す待ち行列を消しきるまで続ける（1 回で取りきれなかったときは、間を空けずに続ける。ためこまない）。
// この回で消せなかった名前は、続きでは取らない（消せない名前が先頭にたまっても、うしろの名前を消せるように。
// 消せなかった名前は、次の回（1 分後）にもう一度試す）。
func (s *Service) runFileDeletions(ctx context.Context) {
	// 止める合図で打ち切られた失敗は Warn を書かない（止める合図を呼び出しの札とみなす。機能定義書 2.5）。
	ctx = reqctx.WatchStop(ctx)
	var failed []string
	for ctx.Err() == nil {
		_, claimed, f, err := s.processFileDeletions(ctx, failed)
		if err != nil {
			reqctx.LogFailure(ctx, slog.LevelWarn, "置き場の片づけに失敗しました", err)
			return
		}
		failed = append(failed, f...)
		if claimed < fileDeletionBatch {
			return
		}
	}
}

// runUnsentCleanup は、送らなかった添付を消しきるまで続け、取り消したアップロードの古い記録も消す。
func (s *Service) runUnsentCleanup(ctx context.Context) {
	// 止める合図で打ち切られた失敗は Warn を書かない（止める合図を呼び出しの札とみなす。機能定義書 2.5）。
	ctx = reqctx.WatchStop(ctx)
	// 入れ終わらないまま 1 時間たった行を、先に消す（「送っていない 30 個」の枠をふさがない。Q-287）。
	for ctx.Err() == nil {
		n, err := s.CleanupStuckUploads(ctx, StuckUploadLifetime)
		if err != nil {
			reqctx.LogFailure(ctx, slog.LevelWarn, "入れ終わっていない添付の片づけに失敗しました", err)
			break
		}
		if n < unsentCleanupBatch {
			break
		}
	}
	for ctx.Err() == nil {
		n, err := s.CleanupUnsent(ctx, UnsentLifetime)
		if err != nil {
			reqctx.LogFailure(ctx, slog.LevelWarn, "送らなかった添付の片づけに失敗しました", err)
			break
		}
		if n < unsentCleanupBatch {
			break
		}
	}
	if ctx.Err() != nil {
		return
	}
	if _, err := s.CleanupUploadCancels(ctx, UnsentLifetime); err != nil {
		reqctx.LogFailure(ctx, slog.LevelWarn, "取り消したアップロードの記録の片づけに失敗しました", err)
	}
	for ctx.Err() == nil {
		n, err := s.CleanupAvatarUploads(ctx, UnsentLifetime)
		if err != nil {
			reqctx.LogFailure(ctx, slog.LevelWarn, "保存しなかったアバターの片づけに失敗しました", err)
			break
		}
		if n < unsentCleanupBatch {
			break
		}
	}
}

// CleanupAvatarUploads は、保存しないまま olderThan より長くたった保存前のアバター（F-03。Q-908）を、500 個まで消す。
// 消した数を返す。ファイルは、DB の決まり（トリガー）で消す待ち行列に入る。
// 保存が鍵を持っている行は飛ばす（保存が先なら、確定後は行がないので、次の回にも対象にならない）。
// プロフィールの仕事だが、置き場の片づけの回り方・止め方を 2 つに分けると止め忘れ・動かし忘れが起きるので、
// 添付と同じ 1 時間ごとの片づけで動かす。
func (s *Service) CleanupAvatarUploads(ctx context.Context, olderThan time.Duration) (int, error) {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM avatar_uploads
		  WHERE id IN (
		        SELECT id FROM avatar_uploads
		         WHERE created_at < clock_timestamp() - $1::interval
		         ORDER BY created_at
		         LIMIT $2
		           FOR UPDATE SKIP LOCKED)`,
		fmt.Sprintf("%d milliseconds", olderThan.Milliseconds()), unsentCleanupBatch)
	if err != nil {
		return 0, fmt.Errorf("保存しなかったアバターを消せません: %w", err)
	}
	return int(tag.RowsAffected()), nil
}
