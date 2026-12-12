package message

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
)

// 添付の片づけ（機能定義書の F-16「片づけ」、DB 設計書の file_deletions）。
//
//   - 1 分ごと：消す待ち行列（file_deletions）の名前を、置き場から消す。消せたら行も消す。失敗したら次の回にもう一度。
//   - 1 時間ごと：送らないまま 24 時間たった添付の行を消す（ファイルは、DB の決まりで待ち行列に入る）。
//
// どちらも、行に鍵をかけて取り、ほかが鍵を持っている行は飛ばす（FOR UPDATE SKIP LOCKED）。
// サーバーが 2 台・片づけが 2 回同時に動いても、同じ行を 2 つが同時に扱わない。

const (
	// fileDeletionBatch は、1 回に置き場から消す数。
	fileDeletionBatch = 100
	// unsentCleanupBatch は、1 回に消す、送らなかった添付の行の数。
	unsentCleanupBatch = 500
)

// ProcessFileDeletions は、消す待ち行列から、古いものを 100 個まで取り、置き場から消す。消せた数を返す。
// 置き場で失敗した名前は、行を残して次の回にもう一度試す（ほかの名前は続けて消す）。
func (s *Service) ProcessFileDeletions(ctx context.Context) (int, error) {
	if s.store == nil {
		return 0, ErrStorage
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx,
		`SELECT object_key FROM file_deletions ORDER BY created_at, object_key LIMIT $1 FOR UPDATE SKIP LOCKED`,
		fileDeletionBatch)
	if err != nil {
		return 0, fmt.Errorf("消す待ち行列を読めません: %w", err)
	}
	keys, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return 0, fmt.Errorf("消す待ち行列を読めません: %w", err)
	}
	var done []string
	for _, key := range keys {
		// 置き場が止まっているときに、1 つで長く待たないよう、1 つずつ時間を区切る。
		rctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		err := s.store.Remove(rctx, key)
		cancel()
		if err != nil {
			slog.Warn("置き場からファイルを消せませんでした。次の回にもう一度試します", "key", key, "error", err)
			continue
		}
		done = append(done, key)
	}
	if len(done) > 0 {
		if _, err := tx.Exec(ctx, `DELETE FROM file_deletions WHERE object_key = ANY($1)`, done); err != nil {
			return 0, fmt.Errorf("消す待ち行列から外せません: %w", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("消す待ち行列を確定できません: %w", err)
	}
	return len(done), nil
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
// 置き場から消すのは 1 分ごと、送らなかった添付を消すのは 1 時間ごと（F-16「片づけ」）。
// 1 回で消しきれなかったときは、間を空けずに続ける（ためこまない）。
func (s *Service) RunCleanupLoop(ctx context.Context) {
	fileTick := time.NewTicker(time.Minute)
	defer fileTick.Stop()
	unsentTick := time.NewTicker(time.Hour)
	defer unsentTick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-fileTick.C:
			for {
				n, err := s.ProcessFileDeletions(ctx)
				if err != nil {
					slog.Warn("置き場の片づけに失敗しました", "error", err)
					break
				}
				if n < fileDeletionBatch {
					break
				}
			}
		case <-unsentTick.C:
			for {
				n, err := s.CleanupUnsent(ctx, UnsentLifetime)
				if err != nil {
					slog.Warn("送らなかった添付の片づけに失敗しました", "error", err)
					break
				}
				if n < unsentCleanupBatch {
					break
				}
			}
			if _, err := s.CleanupUploadCancels(ctx, UnsentLifetime); err != nil {
				slog.Warn("取り消したアップロードの記録の片づけに失敗しました", "error", err)
			}
		}
	}
}
