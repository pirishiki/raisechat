package workspace

// このファイルは、ワークスペースのメンバーを変える処理（機能定義書の F-32 キック・A-05 やめる・A-02 オーナーを譲る）と、
// メンバーの一覧を受け持つ。
//
// 鍵をかける順は、DB 設計書の「5. 同時に起きたときの決まり」のとおり、いつも
// 「workspaces の行 → workspace_members の行 → conversations の行（番号の小さい順）」。
// 逆の順でかける処理を作らないので、ほかの処理（送信・参加・招待・チャンネルの削除）と待ち合って止まらない。

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// メンバーの状態（workspace_members.status）。
const (
	statusActive = "active"
	statusLeft   = "left"
	statusKicked = "kicked"
)

// ErrKicked は、見ている人が、そのワークスペースからキックされているとき（Q-85）。
// 自分のことなので、「見つかりません」とは分けて返す（C-02 の「あることを教えない」に当たらない）。
var ErrKicked = errors.New("このワークスペースから退出になりました")

// ErrLeft は、見ている人が、そのワークスペースを自分でやめているとき（Q-85）。
var ErrLeft = errors.New("このワークスペースをやめました")

// ErrNotOwner は、メンバーだがオーナーではない人が、オーナーだけの操作をしたとき。
var ErrNotOwner = errors.New("オーナーではないため、できません")

// ErrCannotKickSelf は、オーナーが自分をキックしようとしたとき。
var ErrCannotKickSelf = errors.New("自分は退出させられません")

// ErrTargetNotMember は、キック・譲る相手が、今そのワークスペースのメンバー（active）でないとき。
var ErrTargetNotMember = errors.New("この人は、もうワークスペースにいません")

// ErrOwnerCannotLeave は、オーナーがやめようとしたとき（先に譲る。A-05）。
var ErrOwnerCannotLeave = errors.New("オーナーはやめられません")

// ErrBadTarget は、譲る相手が自分のとき（画面にはボタンを出さないので、画面のプログラムの間違い）。
var ErrBadTarget = errors.New("相手が正しくありません")

// ErrActionKeyMismatch は、同じ人の同じ合言葉が、別の操作（別のワークスペース・別の種類・別の相手）で
// もう使われているとき（Q-90）。画面のプログラムの間違いで、押した人には直せない。
var ErrActionKeyMismatch = errors.New("この合言葉は、別の操作でもう使われています")

// 合言葉の記録（member_actions.action）の種類。
const (
	actionKick     = "kick"
	actionLeave    = "leave"
	actionTransfer = "transfer"
)

// memberAction は、合言葉で記録する、1 回の操作の中身。
type memberAction struct {
	workspaceID int64
	kind        string
	targetID    int64
}

// findAction は、その人の合言葉の記録を探す（Q-90）。
// 記録がなければ false。同じ中身の記録があれば true（もう済んでいる）。違う中身なら ErrActionKeyMismatch。
func findAction(ctx context.Context, q queryer, userID int64, clientKey string, want memberAction) (bool, error) {
	var got memberAction
	err := q.QueryRow(ctx,
		`SELECT workspace_id, action, target_id FROM member_actions WHERE user_id = $1 AND client_key = $2`,
		userID, clientKey).Scan(&got.workspaceID, &got.kind, &got.targetID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("合言葉の記録を読めません: %w", err)
	}
	if got != want {
		return false, ErrActionKeyMismatch
	}
	return true, nil
}

// recordAction は、合言葉の記録を書く。書けたら true。
// 同じ合言葉の 2 本が同時に届き、先の 1 本が書いていたら false（そのときは、同じ中身なら先の 1 本で済んでいる。
// 違う中身なら ErrActionKeyMismatch）。false のときは、呼んだ側がまとまりを確定せずに戻す（変えたものも捨てる）。
func recordAction(ctx context.Context, tx pgx.Tx, userID int64, clientKey string, a memberAction) (bool, error) {
	tag, err := tx.Exec(ctx,
		`INSERT INTO member_actions (user_id, client_key, workspace_id, action, target_id)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (user_id, client_key) DO NOTHING`,
		userID, clientKey, a.workspaceID, a.kind, a.targetID)
	if err != nil {
		return false, fmt.Errorf("合言葉を記録できません: %w", err)
	}
	if tag.RowsAffected() == 1 {
		return true, nil
	}
	// ON CONFLICT で書かなかった行は、この文の時点で確定している（READ COMMITTED）ので、読める。
	if _, err := findAction(ctx, tx, userID, clientKey, a); err != nil {
		return false, err
	}
	return false, nil
}

// checkClientKey は、合言葉の形を確かめる。
func checkClientKey(clientKey string) error {
	if !clientKeyPattern.MatchString(clientKey) {
		return ErrBadClientKey
	}
	return nil
}

// Member は、メンバーの一覧の 1 人。
type Member struct {
	ID          int64
	LoginID     string
	DisplayName string
	IsOwner     bool
}

// Changed は、メンバーを変えた結果。
type Changed struct {
	// Audience は、members の知らせ（機能定義書の 2.1）を送る相手。
	// 変えたあとの active のメンバー全員と、キックされた人・やめた人の本人。
	Audience []int64
	// Replayed は、もう済んでいたので何も変えなかったとき true（2 回届いた。C-04・Q-86）。
	Replayed bool
}

// stateError は、見ている人のメンバーの状態から、返すエラーを決める（active のときは nil）。
// 状態が空（行がない）なら ErrNotFound。
func stateError(status string) error {
	switch status {
	case statusActive:
		return nil
	case statusKicked:
		return ErrKicked
	case statusLeft:
		return ErrLeft
	default:
		return ErrNotFound
	}
}

// queryer は、まとまり（pgx.Tx）と、つなぎ先の束（pgxpool.Pool）の両方で使える、読むための口。
type queryer interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// memberStatus は、その人の、そのワークスペースでの状態を読む（鍵はかけない）。行がなければ空の文字。
func memberStatus(ctx context.Context, q queryer, workspaceID, userID int64) (string, error) {
	var status string
	err := q.QueryRow(ctx,
		`SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
		workspaceID, userID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("メンバーの状態を読めません: %w", err)
	}
	return status, nil
}

// lockedMemberStatus は、その人の行に鍵をかけてから状態を読む。lock は "FOR SHARE" か "FOR NO KEY UPDATE"。
// 行がなければ空の文字。
func lockedMemberStatus(ctx context.Context, tx pgx.Tx, workspaceID, userID int64, lock string) (string, error) {
	var status string
	err := tx.QueryRow(ctx,
		`SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 `+lock,
		workspaceID, userID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("メンバーの行を読めません: %w", err)
	}
	return status, nil
}

// lockWorkspaceOwner は、workspaces の行に鍵をかけて、オーナーの番号を読む。lock は "FOR SHARE" か "FOR NO KEY UPDATE"
// （FOR UPDATE は使わない。DB 設計書の「workspaces の行にかける鍵の種類」）。ないワークスペースは ErrNotFound。
func lockWorkspaceOwner(ctx context.Context, tx pgx.Tx, workspaceID int64, lock string) (int64, error) {
	var ownerID int64
	err := tx.QueryRow(ctx, `SELECT owner_id FROM workspaces WHERE id = $1 `+lock, workspaceID).Scan(&ownerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, fmt.Errorf("ワークスペースを読めません: %w", err)
	}
	return ownerID, nil
}

// removeFromChannels は、その人を、そのワークスペースのチャンネル全部から外す（キック・やめるのあと。DB 設計書の 4）。
// DM の行は残す（また入ったときに続きから使うため。DM はかたまり 11）。
//
// 会話の行に、番号の小さい順で鍵（FOR NO KEY UPDATE）をかけてから消す。
// 送信・参加・抜ける・チャンネルの削除も、同じ会話の行に同じ鍵をかけるので、順に並ぶ。
// 呼ぶ前に、その人の workspace_members の行を書き換えて（鍵を持って）いること。
// 参加・招待は、先にその行に FOR SHARE の鍵をかけるので、ここで調べたあとに、新しく入っている行が増えることはない。
func removeFromChannels(ctx context.Context, tx pgx.Tx, workspaceID, userID int64) error {
	rows, err := tx.Query(ctx,
		`SELECT c.id
		   FROM conversations c
		   JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2
		  WHERE c.workspace_id = $1 AND c.kind = 'channel'
		  ORDER BY c.id
		    FOR NO KEY UPDATE OF c`,
		workspaceID, userID)
	if err != nil {
		return fmt.Errorf("入っているチャンネルを読めません: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("入っているチャンネルを読めません: %w", err)
	}
	if len(ids) == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx,
		`DELETE FROM conversation_members WHERE user_id = $1 AND conversation_id = ANY($2)`,
		userID, ids); err != nil {
		return fmt.Errorf("チャンネルから外せません: %w", err)
	}
	return nil
}

// activeMembers は、そのワークスペースの、今の active のメンバー全員の番号を返す（知らせる相手）。
func activeMembers(ctx context.Context, tx pgx.Tx, workspaceID int64) ([]int64, error) {
	rows, err := tx.Query(ctx,
		`SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND status = 'active' ORDER BY user_id`,
		workspaceID)
	if err != nil {
		return nil, fmt.Errorf("メンバーを読めません: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("メンバーを読めません: %w", err)
	}
	return ids, nil
}

// precheck は、鍵を取る前に、鍵なしで読んで断れるものを断る（よその人の呼び出しで、ほかの人を待たせない）。
// 合言葉の記録が同じ中身であれば、まとまりの中で「済んでいる」を返すので、ここでは断らない。
// 鍵を取ったあとにも、同じことを確かめ直す（読んでから鍵を取るまでの間に変わることがあるため）。
//
// owner は、オーナーだけができる操作のとき true。transferTarget は、譲る相手（譲るのときだけ。0 ならほか）。
func (s *Service) precheck(ctx context.Context, userID int64, clientKey string, a memberAction, owner bool, transferTarget int64) error {
	found, err := findAction(ctx, s.pool, userID, clientKey, a)
	if err != nil || found {
		return err
	}
	// テスト用の差し込み口：最初に見たあと・状態を見る前に、同じ合言葉の 1 本を確定させて、状態を変えられる。
	if err := s.step("precheck_after_find"); err != nil {
		return err
	}
	refusal := s.precheckState(ctx, userID, a, owner, transferTarget)
	if refusal == nil {
		return nil
	}
	// 断る前に、合言葉の記録をもう一度見る。最初に見たあとで、同じ合言葉の 1 本が確定し、そのあとで状態が変わった
	// （譲った・相手が入り直した）なら、この押し直しは「済んでいる」なので、断らずにまとまりの中で返す。
	if found, err := findAction(ctx, s.pool, userID, clientKey, a); err != nil || found {
		return err
	}
	return refusal
}

// precheckState は、precheck のうち、メンバーの状態とオーナーかどうかを鍵なしで見る部分。断るときはそのエラー。
func (s *Service) precheckState(ctx context.Context, userID int64, a memberAction, owner bool, transferTarget int64) error {
	status, err := memberStatus(ctx, s.pool, a.workspaceID, userID)
	if err != nil {
		return err
	}
	if !owner {
		// やめる：行がない人（よその人）だけを断る。やめた・キックされた人は、まとまりの中で 200 か 404 kicked を決める。
		if status == "" {
			return ErrNotFound
		}
		return nil
	}
	if err := stateError(status); err != nil {
		return err
	}
	var ownerID int64
	if err := s.pool.QueryRow(ctx, `SELECT owner_id FROM workspaces WHERE id = $1`, a.workspaceID).Scan(&ownerID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return fmt.Errorf("ワークスペースを読めません: %w", err)
	}
	// 譲るは、相手がもうオーナーなら、2 回届いた分として、まとまりの中で 200 にする。
	if ownerID != userID && (transferTarget == 0 || ownerID != transferTarget) {
		return ErrNotOwner
	}
	return nil
}

// replayFound は、合言葉の記録が同じ中身で見つかったときの返事（もう済んでいる。何も変えない。Q-90）。
// 知らせは送り直す（1 回目の知らせを受け取れなかった画面のため。Q-86）。
func replayFound(ctx context.Context, tx pgx.Tx, workspaceID int64, extra ...int64) (Changed, error) {
	audience, err := activeMembers(ctx, tx, workspaceID)
	if err != nil {
		return Changed{}, err
	}
	return Changed{Audience: append(audience, extra...), Replayed: true}, nil
}

// Kick は、オーナーが、ほかのメンバーをキックする（F-32）。clientKey は、押すごとに画面が作る合言葉（Q-90）。
func (s *Service) Kick(ctx context.Context, ownerID, workspaceID, targetID int64, clientKey string) (Changed, error) {
	if err := checkClientKey(clientKey); err != nil {
		return Changed{}, err
	}
	act := memberAction{workspaceID: workspaceID, kind: actionKick, targetID: targetID}
	// 「メンバーか・オーナーか」を先に確かめてから、自分かを見る（オーナーでない人には 403・404 を返す）。
	if err := s.precheck(ctx, ownerID, clientKey, act, true, 0); err != nil {
		return Changed{}, err
	}
	if targetID == ownerID {
		return Changed{}, ErrCannotKickSelf
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Changed{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// ① workspaces の行に FOR SHARE。オーナーを譲る処理（FOR NO KEY UPDATE）と順に並ぶ。
	// 別の人を同時にキックする処理どうしは、同じ鍵を同時に持てるので、待たない。
	currentOwner, err := lockWorkspaceOwner(ctx, tx, workspaceID, "FOR SHARE")
	if err != nil {
		return Changed{}, err
	}
	// 同じ合言葉で、もう済んでいれば、何も変えない（そのあと相手が入り直していても、もう一度はキックしない。Q-90）。
	// オーナーかどうかより先に見る（済んだあとで譲っていても、押し直しは「済んでいる」にする）。
	if found, err := findAction(ctx, tx, ownerID, clientKey, act); err != nil {
		return Changed{}, err
	} else if found {
		return replayFound(ctx, tx, workspaceID, targetID)
	}
	if currentOwner != ownerID {
		// オーナーでない。メンバーでなければ、その状態（キックされた・やめた・行なし）を返す。
		status, err := memberStatus(ctx, tx, workspaceID, ownerID)
		if err != nil {
			return Changed{}, err
		}
		if err := stateError(status); err != nil {
			return Changed{}, err
		}
		return Changed{}, ErrNotOwner
	}

	// ② 相手の行に FOR NO KEY UPDATE。相手の送信・参加・招待（どれも、その行に FOR SHARE をかける）と順に並ぶ。
	status, err := lockedMemberStatus(ctx, tx, workspaceID, targetID, "FOR NO KEY UPDATE")
	if err != nil {
		return Changed{}, err
	}
	replayed := false
	switch status {
	case statusKicked:
		// もうキックされている（2 回届いた）。何も変えない（kicked_at も、最初のキックの日時のまま）。
		replayed = true
	case statusActive:
		// キックの日時は、now()（まとまりを始めた時刻）ではなく、鍵を取ったあとの今の時刻にする。
		// 招待リンクを作る処理も workspaces の行に鍵をかけるので、キックと順に並ぶ。now() だと、
		// キックが鍵を待っている間に作られて先に確定したリンクが、キックの日時より「あと」に見え、
		// キックされた人が、キックより前に作られたリンクで入れてしまう（Q-07）。
		if _, err := tx.Exec(ctx,
			`UPDATE workspace_members SET status = 'kicked', kicked_at = clock_timestamp()
			  WHERE workspace_id = $1 AND user_id = $2`,
			workspaceID, targetID); err != nil {
			return Changed{}, fmt.Errorf("キックできません: %w", err)
		}
		// ③ チャンネルから外す。
		if err := removeFromChannels(ctx, tx, workspaceID, targetID); err != nil {
			return Changed{}, err
		}
	default:
		// 自分でやめていた・はじめからいない（ほかのワークスペースの人も、ここ）。
		return Changed{}, ErrTargetNotMember
	}

	audience, err := activeMembers(ctx, tx, workspaceID)
	if err != nil {
		return Changed{}, err
	}
	// 合言葉を記録する。同じ合言葉の 1 本が先に済ませていたら、こちらは確定せずに戻し、「済んでいる」にする。
	if recorded, err := recordAction(ctx, tx, ownerID, clientKey, act); err != nil || !recorded {
		if err != nil {
			return Changed{}, err
		}
		return Changed{Audience: append(audience, targetID), Replayed: true}, nil
	}
	if err := tx.Commit(ctx); err != nil {
		return Changed{}, fmt.Errorf("キックを確定できません: %w", err)
	}
	return Changed{Audience: append(audience, targetID), Replayed: replayed}, nil
}

// Leave は、メンバーが、ワークスペースを自分でやめる（A-05）。clientKey は、押すごとに画面が作る合言葉（Q-90）。
func (s *Service) Leave(ctx context.Context, userID, workspaceID int64, clientKey string) (Changed, error) {
	if err := checkClientKey(clientKey); err != nil {
		return Changed{}, err
	}
	act := memberAction{workspaceID: workspaceID, kind: actionLeave, targetID: userID}
	if err := s.precheck(ctx, userID, clientKey, act, false, 0); err != nil {
		return Changed{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Changed{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// ① workspaces の行に FOR SHARE。自分へのオーナーの譲り（FOR NO KEY UPDATE）と順に並ぶ
	// （譲りが先なら、ここで読むオーナーは自分になっていて、断る）。
	currentOwner, err := lockWorkspaceOwner(ctx, tx, workspaceID, "FOR SHARE")
	if err != nil {
		return Changed{}, err
	}
	// 同じ合言葉で、もう済んでいれば、何も変えない（そのあと入り直していても、もう一度はやめない。Q-90）。
	if found, err := findAction(ctx, tx, userID, clientKey, act); err != nil {
		return Changed{}, err
	} else if found {
		return replayFound(ctx, tx, workspaceID, userID)
	}
	// ② 自分の行に FOR NO KEY UPDATE。自分の送信・参加と順に並ぶ。
	status, err := lockedMemberStatus(ctx, tx, workspaceID, userID, "FOR NO KEY UPDATE")
	if err != nil {
		return Changed{}, err
	}
	replayed := false
	switch status {
	case statusLeft:
		// もうやめている（2 回届いた）。何も変えない。
		replayed = true
	case statusActive:
		if currentOwner == userID {
			return Changed{}, ErrOwnerCannotLeave
		}
		// kicked_at は変えない（前にキックされたことがあれば、その記録を残す。DB 設計書の workspace_members）。
		if _, err := tx.Exec(ctx,
			`UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`,
			workspaceID, userID); err != nil {
			return Changed{}, fmt.Errorf("やめられません: %w", err)
		}
		// ③ チャンネルから外す。
		if err := removeFromChannels(ctx, tx, workspaceID, userID); err != nil {
			return Changed{}, err
		}
	default:
		// キックされていた → ErrKicked、行がない → ErrNotFound。
		return Changed{}, stateError(status)
	}

	audience, err := activeMembers(ctx, tx, workspaceID)
	if err != nil {
		return Changed{}, err
	}
	if recorded, err := recordAction(ctx, tx, userID, clientKey, act); err != nil || !recorded {
		if err != nil {
			return Changed{}, err
		}
		return Changed{Audience: append(audience, userID), Replayed: true}, nil
	}
	if err := tx.Commit(ctx); err != nil {
		return Changed{}, fmt.Errorf("やめるのを確定できません: %w", err)
	}
	return Changed{Audience: append(audience, userID), Replayed: replayed}, nil
}

// TransferOwner は、オーナーが、ほかのメンバーにオーナーを譲る（A-02）。clientKey は、押すごとに画面が作る合言葉（Q-90）。
func (s *Service) TransferOwner(ctx context.Context, callerID, workspaceID, targetID int64, clientKey string) (Changed, error) {
	if targetID == callerID {
		return Changed{}, ErrBadTarget
	}
	if err := checkClientKey(clientKey); err != nil {
		return Changed{}, err
	}
	act := memberAction{workspaceID: workspaceID, kind: actionTransfer, targetID: targetID}
	if err := s.precheck(ctx, callerID, clientKey, act, true, targetID); err != nil {
		return Changed{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Changed{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// ① workspaces の行に FOR NO KEY UPDATE。キック・やめる・チャンネルの削除・招待リンクの無効（FOR SHARE）とも、
	// 招待リンク・チャンネルを作る（FOR NO KEY UPDATE）とも、順に並ぶ。
	// 譲ったあとの前のオーナーが、これらをできないのは、このため（あとの処理は、変わったオーナーを読む）。
	currentOwner, err := lockWorkspaceOwner(ctx, tx, workspaceID, "FOR NO KEY UPDATE")
	if err != nil {
		return Changed{}, err
	}
	// 同じ合言葉で、もう済んでいれば、何も変えない（そのあと譲り返されていても、もう一度は譲らない。Q-90）。
	if found, err := findAction(ctx, tx, callerID, clientKey, act); err != nil {
		return Changed{}, err
	} else if found {
		return replayFound(ctx, tx, workspaceID)
	}
	// 送った人がメンバーでなければ、その状態を返す。
	callerStatus, err := memberStatus(ctx, tx, workspaceID, callerID)
	if err != nil {
		return Changed{}, err
	}
	if err := stateError(callerStatus); err != nil {
		return Changed{}, err
	}
	replayed := false
	switch currentOwner {
	case targetID:
		// もう相手がオーナー（2 回届いた）。送った人がメンバーなので、何も変えずに成功にする。
		replayed = true
	case callerID:
		// ② 相手の行に FOR SHARE。相手のやめる・キック（その行を書き換える）と順に並ぶ。
		status, err := lockedMemberStatus(ctx, tx, workspaceID, targetID, "FOR SHARE")
		if err != nil {
			return Changed{}, err
		}
		if status != statusActive {
			return Changed{}, ErrTargetNotMember
		}
		// ③ オーナーを変える（オーナーは 1 つの列なので、0 人・2 人にはならない。DB 設計書の workspaces）。
		if _, err := tx.Exec(ctx, `UPDATE workspaces SET owner_id = $2 WHERE id = $1`, workspaceID, targetID); err != nil {
			return Changed{}, fmt.Errorf("オーナーを譲れません: %w", err)
		}
	default:
		return Changed{}, ErrNotOwner
	}

	audience, err := activeMembers(ctx, tx, workspaceID)
	if err != nil {
		return Changed{}, err
	}
	// 譲るは、ワークスペースの行に FOR NO KEY UPDATE（譲る同士はぶつかる）をかけてから合言葉を見るので、
	// 同じ合言葉の 2 本は必ず 1 本ずつ通り、あとの 1 本は ① のあとの findAction で「済んでいる」になる。
	// そのため、ここで「記録できなかった」になるのは、ふつうは起きない。それでも、キック・やめると同じ形にそろえて、
	// 万一のときに確定せずに戻すようにしておく（記録のない書き換えを残さないため）。
	if recorded, err := recordAction(ctx, tx, callerID, clientKey, act); err != nil || !recorded {
		if err != nil {
			return Changed{}, err
		}
		return Changed{Audience: audience, Replayed: true}, nil
	}
	if err := tx.Commit(ctx); err != nil {
		return Changed{}, fmt.Errorf("オーナーを譲るのを確定できません: %w", err)
	}
	return Changed{Audience: audience, Replayed: replayed}, nil
}

// Members は、オーナーに、そのワークスペースの今のメンバー（active）の一覧を返す（S-07 の「メンバー」）。
// 並びは、オーナーが先、あとは表示名の順（同じならユーザー ID の順）。
func (s *Service) Members(ctx context.Context, callerID, workspaceID int64) ([]Member, error) {
	// オーナーかの確かめと一覧を、同じ瞬間の DB の中身で読む（間に譲られたときに、前のオーナーに一覧を返さない）。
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
	var ownerID int64
	if err := tx.QueryRow(ctx, `SELECT owner_id FROM workspaces WHERE id = $1`, workspaceID).Scan(&ownerID); err != nil {
		return nil, fmt.Errorf("ワークスペースを読めません: %w", err)
	}
	if ownerID != callerID {
		return nil, ErrNotOwner
	}
	rows, err := tx.Query(ctx,
		`SELECT u.id, u.login_id, u.display_name, u.id = $2
		   FROM workspace_members m
		   JOIN users u ON u.id = m.user_id
		  WHERE m.workspace_id = $1 AND m.status = 'active'
		  ORDER BY u.id = $2 DESC, u.display_name, u.login_id`,
		workspaceID, ownerID)
	if err != nil {
		return nil, fmt.Errorf("メンバーの一覧を読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Member, error) {
		var m Member
		err := row.Scan(&m.ID, &m.LoginID, &m.DisplayName, &m.IsOwner)
		return m, err
	})
	if err != nil {
		return nil, fmt.Errorf("メンバーの一覧を読めません: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	return list, nil
}
