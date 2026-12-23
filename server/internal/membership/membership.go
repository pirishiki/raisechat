// Package membership は、「その人は今ワークスペースのメンバーか」「オーナーか」を DB から読む、ただ 1 つの部品
// （要件定義書の Q-270〜Q-273）。channel・invite・message・workspace は、自分で SQL を書かずに、これを呼ぶ。
//
// 決まり：
//   - 今のメンバー＝ workspace_members の行があり、status が "active"（やめた "left"・キックされた "kicked" は違う）。
//   - オーナー＝ workspaces.owner_id がその人。
//   - 鍵は、決まった 4 つ（Lock）からだけ選ぶ。NoLock は 1 から数え、0（入れ忘れた変数）は失敗にする。
//     鍵をかけるときは、行があれば状態にかかわらずかける。
//   - 鍵は、READ COMMITTED の、読むだけでないトランザクションの中でだけ頼める（外・RepeatableRead など・読むだけは断る）。
//   - 鍵をかける順（DB 設計書の「5. 同時に起きたときの決まり」の「鍵をかける順」）は、呼ぶ側が守る。
//     ただし、何人かをまとめて読むとき（Statuses・ActiveAmong）は、人の番号の小さい順にかける（この部品が守る）。
//
// 部品が受け持つのは「1 つのワークスペースの中の 1 人分（何人か分）」を、書きこむ前に確かめる読み込み（Q-270）。
// 次は部品の外に書いてよいが、どれも機械の検査（no_direct_sql_test.go の allowed）に理由つきで載せる（Q-273）。
//   - 書きかえ（行を作る・status や owner_id を変える）
//   - 全員を並べる一覧・知らせの宛先・ワークスペースをまたいで選ぶ読み込み
//   - 1 人分を、ほかの表と同じ瞬間に 1 つの問い合わせで決めるもの（channel の AccessOf・invite の Preview など）
//
// 見る人 1 人分を、ほかの表と同じ瞬間に 1 つの文で読むときは、SeatSQL の文を入れて使う（ワークスペースを開く処理。Q-593）。
package membership

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// 状態（workspace_members.status）。
const (
	StatusActive = "active"
	StatusLeft   = "left"
	StatusKicked = "kicked"
)

// Lock は、読む行にかける鍵の種類。決まった 4 つのほかは作れない（Q-271）。
// 0（入れ忘れた変数）は、どれにも当たらず失敗になる（黙って「鍵なし」にならないよう、NoLock を 1 から始める）。
type Lock int

const (
	// NoLock は、鍵をかけない（見るだけ）。トランザクションの外（つなぎ先の束）からも呼べる。
	NoLock Lock = iota + 1
	// ForShare は、読んでいる間は書き換えさせない（ほかの ForShare とは同時に持てる）。
	ForShare
	// ForNoKeyUpdate は、書き換えるための鍵（主キーは変えない）。
	ForNoKeyUpdate
	// ForUpdate は、書き換えるための一番強い鍵。workspaces の行には使えない（DB 設計書の「workspaces の行にかける鍵の種類」）。
	ForUpdate
)

// ErrNoWorkspace は、そのワークスペースがない（OwnerID）。
var ErrNoWorkspace = errors.New("ワークスペースがありません")

// ErrLockOutsideTx は、鍵（NoLock 以外）を、トランザクションの外から頼んだ（鍵はすぐ外れて、守りにならないため断る）。
var ErrLockOutsideTx = errors.New("鍵をかけて読むときは、トランザクションの中で呼ぶこと")

// ErrLockNotReadCommitted は、鍵を、READ COMMITTED でないトランザクションの中で頼んだ（lockClause の説明を参照）。
var ErrLockNotReadCommitted = errors.New("鍵をかけて読むときは、READ COMMITTED のトランザクションの中で呼ぶこと")

// ErrLockInReadOnlyTx は、鍵を、読むだけ（READ ONLY）のトランザクションの中で頼んだ（lockClause の説明を参照）。
var ErrLockInReadOnlyTx = errors.New("鍵をかけて読むときは、読むだけでないトランザクションの中で呼ぶこと")

// ErrForUpdateOnWorkspace は、workspaces の行に ForUpdate を頼んだ。
var ErrForUpdateOnWorkspace = errors.New("workspaces の行には ForUpdate を使わない")

// Querier は、1 行を読む口（pgx.Tx も *pgxpool.Pool も満たす）。
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// RowsQuerier は、何行かを読む口（pgx.Tx も *pgxpool.Pool も満たす）。
type RowsQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Row は、1 人のメンバーの行。
type Row struct {
	Status   string
	KickedAt *time.Time // キックされたことがなければ nil
}

// sql は、鍵の種類を SQL の文に直す。決まった 4 つのほかは来ない（型で止まる）が、来たら空にせず失敗にする。
func (l Lock) sql() (string, error) {
	switch l {
	case NoLock:
		return "", nil
	case ForShare:
		return " FOR SHARE", nil
	case ForNoKeyUpdate:
		return " FOR NO KEY UPDATE", nil
	case ForUpdate:
		return " FOR UPDATE", nil
	}
	return "", fmt.Errorf("知らない鍵の種類です: %d", int(l))
}

// lockClause は、鍵の文を返す。次のときは断る（Q-271）。
//   - 鍵をトランザクションの外から頼んだ（つなぎ先の束で鍵をかけても、読み終わった瞬間に外れて、守りにならないため）。
//   - 鍵を、READ COMMITTED でないトランザクション（RepeatableRead など）の中で頼んだ。
//     そこでは、待っていた相手が先に書きかえて確定すると、新しい状態で決め直せず、直列化の失敗（40001）になって
//     ふつうの操作がエラーの画面になる。鍵で順に並べる決まり（DB 設計書の 5）は、READ COMMITTED が前提のため。
//   - 鍵を、読むだけ（READ ONLY）のトランザクションの中で頼んだ（DB が「読むだけの中では鍵をかけられない」の
//     エラーを返し、そのまま 500 になるため。書き間違いを、部品のエラーですぐ気づけるようにする）。
//     確かめに 1 往復かかるが、鍵をかける処理（書きこむ前の確かめ）だけなので、見るだけの読み込みは遅くならない。
//     pgx.Tx を包んだ型を渡すと、tx の中でも ErrLockOutsideTx で断る（安全な側。今の本体にはない）。
func lockClause(ctx context.Context, q any, lock Lock) (string, error) {
	clause, err := lock.sql()
	if err != nil {
		return "", err
	}
	if clause == "" {
		return "", nil
	}
	tx, ok := q.(pgx.Tx)
	if !ok {
		return "", ErrLockOutsideTx
	}
	// 分離レベルと「読むだけか」を、1 往復で読む。
	var level, readOnly string
	if err := tx.QueryRow(ctx,
		`SELECT current_setting('transaction_isolation'), current_setting('transaction_read_only')`).Scan(&level, &readOnly); err != nil {
		return "", fmt.Errorf("トランザクションの分離レベルを確かめられません: %w", err)
	}
	if level != "read committed" {
		return "", fmt.Errorf("%w（今は %s）", ErrLockNotReadCommitted, level)
	}
	if readOnly != "off" {
		return "", ErrLockInReadOnlyTx
	}
	return clause, nil
}

// Read は、その人の、そのワークスペースでの行を読む。行がなければ found は false（失敗ではない）。
func Read(ctx context.Context, q Querier, workspaceID, userID int64, lock Lock) (row Row, found bool, err error) {
	clause, err := lockClause(ctx, q, lock)
	if err != nil {
		return Row{}, false, err
	}
	// 状態で絞らずに読む（鍵は、行があれば状態にかかわらずかける。Q-271）。
	err = q.QueryRow(ctx,
		`SELECT status, kicked_at FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`+clause,
		workspaceID, userID).Scan(&row.Status, &row.KickedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Row{}, false, nil
	}
	if err != nil {
		return Row{}, false, fmt.Errorf("メンバーの行を読めません: %w", err)
	}
	return row, true, nil
}

// Status は、その人の状態を返す。行がなければ ""（失敗ではない）。
func Status(ctx context.Context, q Querier, workspaceID, userID int64, lock Lock) (string, error) {
	row, _, err := Read(ctx, q, workspaceID, userID, lock)
	return row.Status, err
}

// IsActive は、その人が今のメンバーかを返す。行がない・left・kicked は false。
func IsActive(ctx context.Context, q Querier, workspaceID, userID int64, lock Lock) (bool, error) {
	status, err := Status(ctx, q, workspaceID, userID, lock)
	if err != nil {
		return false, err
	}
	return status == StatusActive, nil
}

// OwnerID は、オーナーの番号を返す。ワークスペースがなければ ErrNoWorkspace。lock は workspaces の行にかける（ForUpdate は ErrForUpdateOnWorkspace）。
func OwnerID(ctx context.Context, q Querier, workspaceID int64, lock Lock) (int64, error) {
	// workspaces の行に FOR UPDATE をかけると、メンバー・会話の行を入れるときに DB がかける軽い鍵（FOR KEY SHARE）とも
	// 待ち合ってしまう（DB 設計書の「workspaces の行にかける鍵の種類」）。
	if lock == ForUpdate {
		return 0, ErrForUpdateOnWorkspace
	}
	clause, err := lockClause(ctx, q, lock)
	if err != nil {
		return 0, err
	}
	var ownerID int64
	err = q.QueryRow(ctx, `SELECT owner_id FROM workspaces WHERE id = $1`+clause, workspaceID).Scan(&ownerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrNoWorkspace
	}
	if err != nil {
		return 0, fmt.Errorf("ワークスペースのオーナーを読めません: %w", err)
	}
	return ownerID, nil
}

// IsOwner は、その人がオーナーかを返す。ワークスペースがなければ false（失敗ではない）。lock は OwnerID と同じ。
func IsOwner(ctx context.Context, q Querier, workspaceID, userID int64, lock Lock) (bool, error) {
	ownerID, err := OwnerID(ctx, q, workspaceID, lock)
	if errors.Is(err, ErrNoWorkspace) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return ownerID == userID, nil
}

// Statuses は、何人かの状態をまとめて読む。鍵は、人の番号の小さい順にかける（渡す順にかかわらず）。
// 行のない人は、返す地図に入らない。同じ番号が 2 回あっても 1 回として扱う。
func Statuses(ctx context.Context, q RowsQuerier, workspaceID int64, userIDs []int64, lock Lock) (map[int64]string, error) {
	clause, err := lockClause(ctx, q, lock)
	if err != nil {
		return nil, err
	}
	statuses := map[int64]string{}
	if len(userIDs) == 0 {
		return statuses, nil
	}
	// ORDER BY のあとに鍵の文を置くと、DB は並べ替えた順（番号の小さい順）に 1 行ずつ鍵をかける。
	// 同じ 2 人を逆の順で渡す処理どうしでも、取る順が同じなので、待ち合って止まらない。
	rows, err := q.Query(ctx,
		`SELECT user_id, status FROM workspace_members
		  WHERE workspace_id = $1 AND user_id = ANY($2)
		  ORDER BY user_id`+clause,
		workspaceID, userIDs)
	if err != nil {
		return nil, fmt.Errorf("メンバーの行を読めません: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var status string
		if err := rows.Scan(&id, &status); err != nil {
			return nil, fmt.Errorf("メンバーの行を読めません: %w", err)
		}
		statuses[id] = status
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("メンバーの行を読めません: %w", err)
	}
	return statuses, nil
}

// ActiveAmong は、渡した人のうち、今のメンバーの番号を、小さい順に返す。鍵は Statuses と同じ。
func ActiveAmong(ctx context.Context, q RowsQuerier, workspaceID int64, userIDs []int64, lock Lock) ([]int64, error) {
	statuses, err := Statuses(ctx, q, workspaceID, userIDs, lock)
	if err != nil {
		return nil, err
	}
	active := []int64{}
	for id, status := range statuses {
		if status == StatusActive {
			active = append(active, id)
		}
	}
	slices.Sort(active)
	return active, nil
}

// SeatSQL は、見る人（user）の、ワークスペース（workspace）での席を 1 行で読む SQL を返す。
// ほかの表と同じ瞬間に、1 つの文で読むため（文の中の WITH に入れて使う。DB 設計書の 5.4・Q-593）。
// workspace・user には、SQL の引数の名前（$1 など）だけを渡す（外から来た値を渡さない）。
//
// 列の名前と意味（Status・IsActive・OwnerID と同じ答えになる）：
//   - seat_status：状態。行がなければ、1 行も返らない（ワークスペースがないときも同じ）
//   - seat_active：今のメンバーか
//   - seat_owner：オーナーか
//   - workspace_id・workspace_name：ワークスペースの番号と名前
//
// 状態で絞らない。やめた人・キックされた人の行も返すので、呼ぶ側は seat_active を見てから、中身を出すこと。
// 鍵はかけない（見るだけ）。書きこむ前の確かめには使わず、上の関数を使う。
func SeatSQL(workspace, user string) string {
	return `SELECT wm.status AS seat_status, wm.status = '` + StatusActive + `' AS seat_active,
	        w.owner_id = ` + user + ` AS seat_owner, w.id AS workspace_id, w.name AS workspace_name
	   FROM workspace_members wm
	   JOIN workspaces w ON w.id = wm.workspace_id
	  WHERE wm.workspace_id = ` + workspace + ` AND wm.user_id = ` + user
}
