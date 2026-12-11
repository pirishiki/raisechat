package workspace

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// ErrDMSelf は、自分宛ての DM を始めようとしたとき（F-12「相手」）。
var ErrDMSelf = errors.New("自分には DM を送れません。")

// Person は、DM の相手を選ぶための、今のメンバー 1 人（Q-133。表示名とユーザー ID だけ）。
type Person struct {
	ID          int64
	LoginID     string
	DisplayName string
}

// DMPartner は、DM の相手。
type DMPartner struct {
	ID          int64
	LoginID     string
	DisplayName string
	// Active は、相手が今もワークスペースのメンバーか（やめた・キックされたら false。F-12）。
	Active bool
}

// DM は、一覧の列に出す DM 1 つ。
type DM struct {
	ID      int64
	Partner DMPartner
}

// People は、そのワークスペースの今のメンバー（active）を、表示名の順（同じならユーザー ID の順）で返す（Q-133）。
// オーナーでなくても聞ける（DM の相手を選ぶため）。自分も入る（画面が外す）。
// 聞いた人がキックされた・やめた → ErrKicked・ErrLeft、行がない → ErrNotFound。
func (s *Service) People(ctx context.Context, callerID, workspaceID int64) ([]Person, error) {
	// 確かめと一覧を、同じ瞬間の DB の中身で読む。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	status, err := memberStatus(ctx, tx, workspaceID, callerID)
	if err != nil {
		return nil, err
	}
	if err := stateError(status); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx,
		`SELECT u.id, u.login_id, u.display_name
		   FROM workspace_members m
		   JOIN users u ON u.id = m.user_id
		  WHERE m.workspace_id = $1 AND m.status = 'active'
		  ORDER BY u.display_name, u.login_id`,
		workspaceID)
	if err != nil {
		return nil, fmt.Errorf("メンバーの一覧を読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Person, error) {
		var p Person
		err := row.Scan(&p.ID, &p.LoginID, &p.DisplayName)
		return p, err
	})
	if err != nil {
		return nil, fmt.Errorf("メンバーの一覧を読めません: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	return list, nil
}

// StartedDM は、DM を始めた結果。
type StartedDM struct {
	ConversationID int64
}

// StartDM は、targetID との DM を開く（F-12）。もうあれば、その DM を返す（新しく作らない。Q-130）。
//
//   - 自分宛て → ErrDMSelf
//   - 聞いた人がキックされた・やめた → ErrKicked・ErrLeft、行がない → ErrNotFound
//   - 相手がやめた・キックされた・このワークスペースに入ったことがない → どれも ErrTargetNotMember（分けない。C-02）
//
// 何度届いても結果が同じなので、合言葉は使わない（Q-130）。
func (s *Service) StartDM(ctx context.Context, userID, workspaceID, targetID int64) (StartedDM, error) {
	if targetID == userID {
		return StartedDM{}, ErrDMSelf
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return StartedDM{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 2 人のメンバーの行に、人の番号の小さい順で「読んでいる間は変えさせない」鍵（FOR SHARE）をかけて、状態を読む
	// （DB 設計書の「5. 同時に起きたときの決まり」の「DM を始めると、相手のキック・やめるが同時」）。
	// キック・やめるは、この行を書き換えるので、この処理が終わるまで待つ。先に確定していれば、ここで読める。
	// 鍵の順は「メンバーの行 → 会話の行」（送信と同じ。逆の順で取る処理と待ち合わないように）。
	rows, err := tx.Query(ctx,
		`SELECT user_id, status FROM workspace_members
		  WHERE workspace_id = $1 AND user_id IN ($2, $3)
		  ORDER BY user_id
		    FOR SHARE`,
		workspaceID, userID, targetID)
	if err != nil {
		return StartedDM{}, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
	}
	statuses := map[int64]string{}
	for rows.Next() {
		var id int64
		var st string
		if err := rows.Scan(&id, &st); err != nil {
			rows.Close()
			return StartedDM{}, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
		}
		statuses[id] = st
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return StartedDM{}, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
	}

	// 聞いた人の状態が先（自分がもういないなら、相手のことは教えない）。
	mine, ok := statuses[userID]
	if !ok {
		return StartedDM{}, ErrNotFound
	}
	if err := stateError(mine); err != nil {
		return StartedDM{}, err
	}
	// 相手が今のメンバーでなければ、やめた・キックされた・入ったことがない（よその人の番号）のどれでも、同じ返事にする。
	// 分けると、番号を順に試して「前にこのワークスペースにいた人」を数えられてしまう（C-02。キック・譲る・チャンネルへの招待と同じ）。
	if theirs, ok := statuses[targetID]; !ok || theirs != "active" {
		return StartedDM{}, ErrTargetNotMember
	}

	// 2 人は、番号の小さいほうを a に入れる（DB の決まり。同じ組が逆の順で 2 つできないように）。
	a, b := userID, targetID
	if a > b {
		a, b = b, a
	}
	// 会話を入れる。同じ組がもうあれば何もしない（DO NOTHING）。そのときは 1 行も返らないので、あるほうを読む。
	// 2 人が同時に始めたときは、あとのほうが、先のものが確定するのをここで待つ（Q-130）。
	var conversationID int64
	err = tx.QueryRow(ctx,
		`INSERT INTO conversations (workspace_id, kind, is_private, dm_user_a, dm_user_b)
		 VALUES ($1, 'dm', true, $2, $3)
		 ON CONFLICT (workspace_id, dm_user_a, dm_user_b) WHERE kind = 'dm' DO NOTHING
		 RETURNING id`,
		workspaceID, a, b).Scan(&conversationID)
	if errors.Is(err, pgx.ErrNoRows) {
		err = tx.QueryRow(ctx,
			`SELECT id FROM conversations
			  WHERE workspace_id = $1 AND kind = 'dm' AND dm_user_a = $2 AND dm_user_b = $3`,
			workspaceID, a, b).Scan(&conversationID)
	}
	if err != nil {
		return StartedDM{}, fmt.Errorf("DM を作れません: %w", err)
	}

	// 2 人の入っている行。始めた人は opened_dm を true にする（空の DM を、始めた人の一覧にだけ出すため。Q-127）。
	// 相手の行は、もうあれば変えない（相手が自分で始めていなければ、false のまま）。
	// last_read_seq は、そのときの会話の last_seq（チャンネルに入るときと同じ。Q-64）。
	//
	// 2 行は、1 つの書き込みで、人の番号の小さい順に入れる（行の鍵も、その順に取る）。
	// 自分の行 → 相手の行の順にすると、2 人が同時にお互いへの DM を始めたとき、A は「A の行 → B の行」、
	// B は「B の行 → A の行」の順に鍵を取り、待ち合って止まる（DB が見つけて片方をエラーにする）。
	// 相手の行も DO UPDATE で触る（opened_dm は「どちらかが true なら true」なので、相手の行の値は変わらない）。
	if _, err := tx.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id, last_read_seq, opened_dm)
		 SELECT c.id, u.id, c.last_seq, u.id = $2
		   FROM conversations c
		  CROSS JOIN unnest(ARRAY[$2::bigint, $3::bigint]) AS u(id)
		  WHERE c.id = $1
		  ORDER BY u.id
		 ON CONFLICT (conversation_id, user_id)
		 DO UPDATE SET opened_dm = conversation_members.opened_dm OR EXCLUDED.opened_dm`,
		conversationID, userID, targetID); err != nil {
		return StartedDM{}, fmt.Errorf("DM に入れません: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return StartedDM{}, fmt.Errorf("DM を確定できません: %w", err)
	}
	return StartedDM{ConversationID: conversationID}, nil
}

// listDMs は、一覧の列に出す DM を返す（F-12「相手の一覧に出るとき」「一覧の並びと、いない相手」。DB 設計書の conversation_members）。
//   - 自分の入っている行がある DM のうち、メッセージが 1 つ以上入ったもの（last_seq > 0）か、自分で始めたもの（opened_dm）
//   - 並びは、通し番号が一番大きいメッセージの created_at の新しい順。メッセージがなければ会話の created_at。同じなら会話の番号の大きい順
//   - 相手がやめた・キックされた DM も出す（Active が false）
func listDMs(ctx context.Context, tx pgx.Tx, userID, workspaceID int64) ([]DM, error) {
	rows, err := tx.Query(ctx,
		`SELECT c.id, u.id, u.login_id, u.display_name, COALESCE(pm.status = 'active', false)
		   FROM conversations c
		   JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2
		   JOIN users u ON u.id = CASE WHEN c.dm_user_a = $2 THEN c.dm_user_b ELSE c.dm_user_a END
		   LEFT JOIN workspace_members pm ON pm.workspace_id = c.workspace_id AND pm.user_id = u.id
		  WHERE c.workspace_id = $1 AND c.kind = 'dm' AND $2 IN (c.dm_user_a, c.dm_user_b)
		    AND (c.last_seq > 0 OR cm.opened_dm)
		  ORDER BY COALESCE(
		             (SELECT m.created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1),
		             c.created_at) DESC,
		           c.id DESC`,
		workspaceID, userID)
	if err != nil {
		return nil, fmt.Errorf("DM の一覧を読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (DM, error) {
		var d DM
		err := row.Scan(&d.ID, &d.Partner.ID, &d.Partner.LoginID, &d.Partner.DisplayName, &d.Partner.Active)
		return d, err
	})
	if err != nil {
		return nil, fmt.Errorf("DM の一覧を読めません: %w", err)
	}
	return list, nil
}
