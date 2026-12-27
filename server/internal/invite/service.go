// Package invite は、ワークスペースへの招待リンクを作る・無効にする・リンクで参加する
// （機能定義書の F-24・F-31）を受け持つ。
package invite

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/recent"
)

// MaxActive は、1 つのワークスペースで、同時に使えるリンクの数（Q-43）。
const MaxActive = 10

// TTL は、リンクの期限（作ってから 7 日）。
const TTL = 7 * 24 * time.Hour

// リンクの文字に使う乱数の長さ。32 バイト（256 ビット）あれば、当てずっぽうでは当たらない。
const tokenBytes = 32

// リンクの文字の形。DB の決まり（invites.token の CHECK）と同じ。
var tokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// 合言葉（client_key）の形。DB の決まり（invites.client_key の CHECK）と同じ。
var clientKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// ErrNotFound は、ワークスペースがない・オーナーでない・そのワークスペースのリンクでないとき。
// どれも分けない（あることを教えない。C-02）。
var ErrNotFound = errors.New("見つかりません")

// ErrUnusable は、リンクが使えないとき（ない・形が違う・期限切れ・無効・キックより前に作られた）。
// どれなのかは分けない（F-24・F-31）。
var ErrUnusable = errors.New("この招待リンクは使えません")

// ErrLimit は、使えるリンクがもう MaxActive 個あるとき。
var ErrLimit = errors.New("使えるリンクの数が上限です")

// ErrBadClientKey は、合言葉の形が違うとき。画面のプログラムの間違いで、押した人には直せない。
var ErrBadClientKey = errors.New("合言葉の形が違います")

// ErrClientKeyUsed は、同じ合言葉で前に作ったリンクが、もう使えない・別のワークスペースのものだったとき。
// 前のものを返すと使えないリンクを渡すことになるので、断って、画面に新しい合言葉でやり直してもらう。
var ErrClientKeyUsed = errors.New("この合言葉は、もう使われています")

// RecentSameError は、同じ人が、少し前に、同じワークスペースのリンクを作っていて、それが今も使えるとき（L-105・Q-695）。
// 新しくは作っていない。画面は、本人に「もう 1 つ作りますか？」と聞く。
type RecentSameError struct {
	// ExistingID は、その中で一番新しいもの（番号が一番大きいもの）。リンクの文字は入れない（一覧で見せる）。
	ExistingID int64
}

func (e *RecentSameError) Error() string {
	return fmt.Sprintf("少し前に、招待リンクを作っています: 番号 %d", e.ExistingID)
}

// Invite は、招待リンク 1 つ。
type Invite struct {
	ID          int64
	WorkspaceID int64
	// Token は、リンクの文字。
	Token     string
	ExpiresAt time.Time
	// RemainingSeconds は、期限までの残りの秒。DB の時計で数える（見ている人の PC の時計がずれていても、同じ長さになる）。
	RemainingSeconds int64
}

// Created は、作った結果。
type Created struct {
	Invite Invite
	// Replayed は、同じ合言葉が前にも届いていて、新しく作らずに前のものを返したとき true。
	Replayed bool
}

// Status は、リンクを開いた人から見た、リンクの状態。
type Status string

const (
	// StatusJoinable は、このリンクで参加できる。
	StatusJoinable Status = "joinable"
	// StatusMember は、もうメンバー。
	StatusMember Status = "member"
)

// Preview は、リンクを開いた人に見せるもの。
type Preview struct {
	WorkspaceID   int64
	WorkspaceName string
	Status        Status
}

// Joined は、参加した結果。
type Joined struct {
	WorkspaceID   int64
	WorkspaceName string
	// GeneralConversationID は、全員のチャンネルの番号。参加したあと、画面はここを開く。
	GeneralConversationID int64
	// AlreadyMember は、前から入っていて、今回は何も変えなかったとき true。
	AlreadyMember bool
	// DMPartners は、入り直した人と DM のある、今のメンバーの番号（Q-132）。
	// その人たちの画面の、DM の入力欄の場所（「この人はワークスペースにいません」）を戻す知らせに使う。
	DMPartners []int64
}

// Service は、招待の処理。
type Service struct {
	pool *pgxpool.Pool
}

// NewService は Service を作る。
func NewService(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool}
}

// newToken は、リンクの文字を作る。
func newToken() (string, error) {
	buf := make([]byte, tokenBytes)
	// crypto/rand は、推測できない乱数（math/rand は、続きを当てられるので使わない）。
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("乱数を作れません: %w", err)
	}
	// URL にそのまま書ける文字（英数字と - と _）だけにする。32 バイトは、ちょうど 43 文字になる。
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// 「今使えるリンク」の決まり（DB 設計書の invites）。一覧・数の上限・参加のどれも、この 1 つで見る。
const sqlUsable = `(i.revoked_at IS NULL AND i.expires_at > now())`

// リンク 1 つを読むときの列。残りの秒は、DB の時計で数えて、端数を切り捨てる。
const inviteColumns = `i.id, i.workspace_id, i.token, i.expires_at,
	floor(extract(epoch FROM (i.expires_at - now())))::bigint`

func scanInvite(row pgx.Row, extra ...any) (Invite, error) {
	var inv Invite
	dest := append([]any{&inv.ID, &inv.WorkspaceID, &inv.Token, &inv.ExpiresAt, &inv.RemainingSeconds}, extra...)
	err := row.Scan(dest...)
	return inv, err
}

// Create は、招待リンクを作る。オーナーだけができる。
//
// clientKey は、画面が送信ごとに作る合言葉。同じ人から同じ合言葉がもう一度届いたら、新しく作らず、
// 前に作ったリンクを返す（2 回押し・返事が届かなかったあとのやり直しで、2 つできないように。C-04）。
// 少し前に作った、今も使えるリンクがあれば、作らずに *RecentSameError を返す（L-105）。
func (s *Service) Create(ctx context.Context, userID, workspaceID int64, clientKey string) (Created, error) {
	return s.CreateAfter(ctx, userID, workspaceID, clientKey, 0)
}

// CreateAfter は、「もう 1 つ作る」。afterID は、画面が本人に見せた、前に作ったリンクの番号（0 以下なら、見せていない）。
// それより番号が大きい（あとからできた、本人がまだ見ていない）ものがあれば、もう一度 *RecentSameError を返す。
// 上限（MaxActive）は、afterID があっても先に見る。
func (s *Service) CreateAfter(ctx context.Context, userID, workspaceID int64, clientKey string, afterID int64) (Created, error) {
	if !clientKeyPattern.MatchString(clientKey) {
		return Created{}, ErrBadClientKey
	}
	// 先に、鍵をかけずにオーナーかを見る。オーナーでない人（番号を当てただけの人）の呼び出しで、
	// ワークスペースの行に鍵をかけない。正しい確かめは、下で鍵を取ったあとにもう一度行う。
	if owner, err := membership.IsOwner(ctx, s.pool, workspaceID, userID, membership.NoLock); err != nil {
		return Created{}, err
	} else if !owner {
		return Created{}, ErrNotFound
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Created{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// ワークスペースの行に鍵をかける。同じワークスペースの「作る」は、ここで 1 つずつ順に進む。だから、
	//   - 同じ合言葉が同時に 2 つ届いても、あとのほうは、先のものが入り終わってから「もうある」と読める。
	//   - 使えるリンクを数えてから入れるまでの間に、別の「作る」が割りこまない（10 個をこえない。Q-43）。
	//   - オーナーを譲る処理も同じ行を書き換えるので、譲ったあとの前のオーナーが作ることはない。
	// 鍵は FOR NO KEY UPDATE。FOR UPDATE にすると、「このワークスペースを指す行を入れる」処理
	// （招待リンクで参加する、など。DB が自動でワークスペースの行に軽い鍵をかける）まで待たせてしまい、
	// 無効にする処理と参加する処理が、お互いを待って止まる組み合わせができる。
	if owner, err := membership.IsOwner(ctx, tx, workspaceID, userID, membership.ForNoKeyUpdate); err != nil {
		return Created{}, err
	} else if !owner {
		return Created{}, ErrNotFound
	}

	// 同じ合言葉で、前に作ったものがあるか。
	var usable bool
	prev, err := scanInvite(tx.QueryRow(ctx,
		`SELECT `+inviteColumns+`, `+sqlUsable+`
		   FROM invites i
		  WHERE i.created_by = $1 AND i.client_key = $2`,
		userID, clientKey), &usable)
	switch {
	case err == nil:
		// 前のリンクが、このワークスペースのもので、今も使えるときだけ、それを返す。
		if prev.WorkspaceID != workspaceID || !usable {
			return Created{}, ErrClientKeyUsed
		}
		return Created{Invite: prev, Replayed: true}, nil
	case !errors.Is(err, pgx.ErrNoRows):
		return Created{}, fmt.Errorf("前に作ったリンクを読めません: %w", err)
	}

	// 今使えるリンクを数える。上の鍵を持っているので、数えたあとで増えることはない。
	var active int
	if err := tx.QueryRow(ctx,
		`SELECT count(*) FROM invites i WHERE i.workspace_id = $1 AND `+sqlUsable,
		workspaceID).Scan(&active); err != nil {
		return Created{}, fmt.Errorf("使えるリンクを数えられません: %w", err)
	}
	if active >= MaxActive {
		return Created{}, ErrLimit
	}

	at, err := recent.Now(ctx, tx)
	if err != nil {
		return Created{}, err
	}
	if err := findRecentSame(ctx, tx, userID, workspaceID, afterID, at); err != nil {
		return Created{}, err
	}

	token, err := newToken()
	if err != nil {
		return Created{}, err
	}
	// 期限は、DB の時計で決める（サーバーの時計と DB の時計がずれていても、判定と同じ時計になる）。
	// 同じ人の同じ合言葉が、別のワークスペース宛てに同時に届いたときは、上の鍵では止まらない（鍵は別の行）。
	// そのときは、DB の重なり禁止で、あとのほうが 1 行も入らない（DO NOTHING）。
	//
	// 作った日時（created_at）は、now()（まとまりを始めた時刻）ではなく、上の鍵を取ったあとの今の時刻にする。
	// キック（かたまり 17）も workspaces の行に鍵をかけてから、そのときの時刻を kicked_at に入れる。
	// どちらも「鍵を取ったあとの時刻」にすると、先に確定したほうが必ず早い時刻になり、
	// 「キックより前に作られたリンクでは入れない」（Q-07）の前後が、鍵の順とずれない。
	inv, err := scanInvite(tx.QueryRow(ctx,
		`INSERT INTO invites AS i (workspace_id, token, created_by, created_at, expires_at, client_key)
		 VALUES ($1, $2, $3, clock_timestamp(), clock_timestamp() + make_interval(secs => $4), $5)
		 ON CONFLICT (created_by, client_key) DO NOTHING
		 RETURNING `+inviteColumns,
		workspaceID, token, userID, TTL.Seconds(), clientKey))
	if errors.Is(err, pgx.ErrNoRows) {
		return Created{}, ErrClientKeyUsed
	}
	if err != nil {
		return Created{}, fmt.Errorf("招待リンクを作れません: %w", err)
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Created{}, fmt.Errorf("招待リンクを確定できません: %w", err)
	}
	return Created{Invite: inv}, nil
}

// findRecentSame は、同じ人が at から見て少し前に作った、このワークスペースの、今も使えるリンクがあれば、
// *RecentSameError を返す。見るのは、afterID より番号が大きいものだけ。
func findRecentSame(ctx context.Context, tx pgx.Tx, userID, workspaceID, afterID int64, at time.Time) error {
	var same RecentSameError
	err := tx.QueryRow(ctx,
		`SELECT i.id
		   FROM invites i
		  WHERE i.workspace_id = $1 AND i.created_by = $2 AND i.id > $3 AND i.created_at >= $4 AND `+sqlUsable+`
		  ORDER BY i.id DESC
		  LIMIT 1`,
		workspaceID, userID, afterID, recent.Since(at)).Scan(&same.ExistingID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("少し前に作ったリンクを調べられません: %w", err)
	}
	return &same
}

// List は、今使えるリンクを、新しい順に返す。オーナーだけが見られる。
func (s *Service) List(ctx context.Context, userID, workspaceID int64) ([]Invite, error) {
	// 「オーナーか」の確かめと、一覧の読み込みを、同じ瞬間の DB の中身で行う。
	// 別々に読むと、間にオーナーを譲ったときに、もうオーナーでない人にリンクの文字を返すことがある。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	if owner, err := membership.IsOwner(ctx, tx, workspaceID, userID, membership.NoLock); err != nil {
		return nil, err
	} else if !owner {
		return nil, ErrNotFound
	}
	rows, err := tx.Query(ctx,
		`SELECT `+inviteColumns+`
		   FROM invites i
		  WHERE i.workspace_id = $1 AND `+sqlUsable+`
		  ORDER BY i.created_at DESC, i.id DESC`,
		workspaceID)
	if err != nil {
		return nil, fmt.Errorf("招待リンクの一覧を読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Invite, error) {
		return scanInvite(row)
	})
	if err != nil {
		return nil, fmt.Errorf("招待リンクの一覧を読めません: %w", err)
	}
	// 読むだけなので、確定するものはない。まとまりを閉じる。
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return nil, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	if list == nil {
		list = []Invite{}
	}
	return list, nil
}

// Revoke は、招待リンクを無効にする。オーナーだけができる。
// もう無効・期限切れのリンクでは、何もせずに nil を返す（古い一覧・2 回押しで、エラーにしない）。
func (s *Service) Revoke(ctx context.Context, userID, workspaceID, inviteID int64) error {
	// Create と同じ理由で、先に鍵なしで見る。
	if owner, err := membership.IsOwner(ctx, s.pool, workspaceID, userID, membership.NoLock); err != nil {
		return err
	} else if !owner {
		return ErrNotFound
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// ワークスペースの行に「読んでいる間は変えさせない」鍵（FOR SHARE）をかけて、オーナーかを確かめる。
	// オーナーを譲る処理は、この行を書き換えるので、この処理が終わるまで待つ。
	// 鍵の順は、いつも「ワークスペースの行 → 招待の行」（DB 設計書の 5）。
	if owner, err := membership.IsOwner(ctx, tx, workspaceID, userID, membership.ForShare); err != nil {
		return err
	} else if !owner {
		return ErrNotFound
	}

	// この UPDATE は、招待の行に鍵をかける。このリンクで参加している途中の人がいれば、その人が終わるまで待つ。
	// 逆に、こちらが先に確定すれば、あとから来た「参加する」は、無効と読めて断られる（C-08）。
	// ワークスペースの番号も条件に入れる（別のワークスペースのリンクの番号を当てても、無効にできない）。
	tag, err := tx.Exec(ctx,
		`UPDATE invites SET revoked_at = now()
		  WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL`,
		inviteID, workspaceID)
	if err != nil {
		return fmt.Errorf("招待リンクを無効にできません: %w", err)
	}
	if tag.RowsAffected() == 0 {
		// 1 行も変わらなかった。もう無効だったのか、このワークスペースのリンクではないのかを分ける。
		var exists bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM invites WHERE id = $1 AND workspace_id = $2)`,
			inviteID, workspaceID).Scan(&exists); err != nil {
			return fmt.Errorf("招待リンクを確かめられません: %w", err)
		}
		if !exists {
			return ErrNotFound
		}
		return nil
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return fmt.Errorf("無効を確定できません: %w", err)
	}
	return nil
}

// inviteRow は、判定に使う、招待の行の中身。
type inviteRow struct {
	workspaceID   int64
	workspaceName string
	// usable は、期限内で、無効にしていないか。
	usable    bool
	createdAt time.Time
}

// memberRow は、判定に使う、開いた人のメンバーの行の中身。行がなければ status は空。
type memberRow struct {
	status   string
	kickedAt *time.Time
}

// outcome は、リンクを開いた人に、何ができるか。
type outcome int

const (
	outcomeUnusable outcome = iota
	outcomeJoinable
	outcomeMember
)

// decide は、招待の行とメンバーの行から、何ができるかを決める。
// Preview（見るだけ）と Join（本当に入る）が、同じ決まりで判定するように、1 か所に書く。
func decide(inv inviteRow, m memberRow) outcome {
	// もう入っている人は、リンクが期限切れ・無効でも「入っている」（Q-46）。
	if m.status == "active" {
		return outcomeMember
	}
	if !inv.usable {
		return outcomeUnusable
	}
	// キックされた人は、キックよりあとに作られたリンクでだけ入れる（Q-07）。同じ時刻は「前」に含める。
	// 比べるのは、今キックされた状態（status が kicked）の人だけ。やめた人の行に、前のキックの日時が
	// 残っていても、比べない（入り直してから自分でやめた人は、前からあるリンクで入れる）。
	// 日時が空のキック（普通は起きない）は、いつキックされたか分からないので、入れない側に倒す。
	if m.status == "kicked" && (m.kickedAt == nil || !inv.createdAt.After(*m.kickedAt)) {
		return outcomeUnusable
	}
	// メンバーの行がない人・やめた人・キックよりあとのリンクを持つ人。
	return outcomeJoinable
}

// Preview は、リンクを開いた人に見せるものを返す。何も変えない。
// userID が 0 なら、ログインしていない人（リンクが使えるかだけを見る）。
// 使えないリンクでは ErrUnusable を返す。
func (s *Service) Preview(ctx context.Context, userID int64, token string) (Preview, error) {
	if !tokenPattern.MatchString(token) {
		return Preview{}, ErrUnusable
	}
	// 招待とメンバーの行を、1 つの問い合わせで読む（同じ瞬間の中身で判定する）。
	var inv inviteRow
	var status *string
	var m memberRow
	err := s.pool.QueryRow(ctx,
		`SELECT i.workspace_id, w.name, `+sqlUsable+`, i.created_at, m.status, m.kicked_at
		   FROM invites i
		   JOIN workspaces w ON w.id = i.workspace_id
		   LEFT JOIN workspace_members m ON m.workspace_id = i.workspace_id AND m.user_id = $2
		  WHERE i.token = $1`,
		token, userID).Scan(&inv.workspaceID, &inv.workspaceName, &inv.usable, &inv.createdAt, &status, &m.kickedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Preview{}, ErrUnusable
	}
	if err != nil {
		return Preview{}, fmt.Errorf("招待リンクを読めません: %w", err)
	}
	if status != nil {
		m.status = *status
	}
	switch decide(inv, m) {
	case outcomeMember:
		return Preview{WorkspaceID: inv.workspaceID, WorkspaceName: inv.workspaceName, Status: StatusMember}, nil
	case outcomeJoinable:
		return Preview{WorkspaceID: inv.workspaceID, WorkspaceName: inv.workspaceName, Status: StatusJoinable}, nil
	default:
		return Preview{}, ErrUnusable
	}
}

// Join は、招待リンクでワークスペースに参加する。全員のチャンネルにも入る。
// もう入っている人では、何も変えずに AlreadyMember を true にして返す（何回届いても、1 回だけ入る。C-04）。
// 使えないリンクでは ErrUnusable を返す。
func (s *Service) Join(ctx context.Context, userID int64, token string) (Joined, error) {
	if !tokenPattern.MatchString(token) {
		return Joined{}, ErrUnusable
	}

	// ワークスペースに入る行と、全員のチャンネルに入る行を、1 つのまとまりで入れる。
	// 途中で失敗したら、どちらも入らない（「ワークスペースには入ったのに、全員のチャンネルに入っていない」を作らない）。
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Joined{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// 招待の行に「読んでいる間は変えさせない」鍵（FOR SHARE）をかけて読む。
	// 無効にする処理は、この行を書き換えるので、この参加が終わるまで待つ。無効が先に確定していれば、ここで無効と読める。
	// 同じ鍵は何人でも同時に持てるので、同じリンクで入る人どうしは、ここでは待たない。
	// 鍵は招待の行だけにかける（FOR SHARE OF i）。ワークスペースの行には、かけない。
	var inv inviteRow
	err = tx.QueryRow(ctx,
		`SELECT i.workspace_id, w.name, `+sqlUsable+`, i.created_at
		   FROM invites i
		   JOIN workspaces w ON w.id = i.workspace_id
		  WHERE i.token = $1
		    FOR SHARE OF i`,
		token).Scan(&inv.workspaceID, &inv.workspaceName, &inv.usable, &inv.createdAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Joined{}, ErrUnusable
	}
	if err != nil {
		return Joined{}, fmt.Errorf("招待リンクを読めません: %w", err)
	}

	joined := Joined{WorkspaceID: inv.workspaceID, WorkspaceName: inv.workspaceName}
	if err := tx.QueryRow(ctx,
		`SELECT id FROM conversations WHERE workspace_id = $1 AND is_general`,
		inv.workspaceID).Scan(&joined.GeneralConversationID); err != nil {
		return Joined{}, fmt.Errorf("全員のチャンネルを読めません: %w", err)
	}

	// 使えないリンクでは、行を入れる前に断る。ただし、もう入っている人は別（Q-46）なので、
	// 使えないリンクのときは、メンバーの行を読んでから決める。
	// この読み込みは、わざと鍵をかけない（DB 設計書の 5）。ここでは 1 行も書き換えないので、
	// 読んだ直後にその人がやめた・キックされたとしても、困るのは「入っている」という答えが一瞬古いことだけ
	// （移った先のワークスペースの読み込みが、今の状態で断る）。鍵をかけると、キック・やめる処理を待たせるだけになる。
	if !inv.usable {
		status, err := membership.Status(ctx, tx, inv.workspaceID, userID, membership.NoLock)
		if err != nil {
			return Joined{}, err
		}
		if decide(inv, memberRow{status: status}) != outcomeMember {
			return Joined{}, ErrUnusable
		}
		joined.AlreadyMember = true
		return joined, nil
	}

	// メンバーの行を入れる。もう行があれば、何も入れない（DO NOTHING）。そのときは 1 行も返らない。
	// 先に「あるか」を調べる作りにすると、同じ人の参加が同時に 2 つ届いたときに、2 つとも「ない」と見てしまう。
	// DB の重なり禁止（主キー）に任せると、あとから届いたほうは、先のものが入り終わるのをここで待つ。
	var inserted bool
	err = tx.QueryRow(ctx,
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')
		 ON CONFLICT (workspace_id, user_id) DO NOTHING
		 RETURNING true`,
		inv.workspaceID, userID).Scan(&inserted)
	switch {
	case err == nil:
		// 新しく入った。
	case errors.Is(err, pgx.ErrNoRows):
		// 前から行がある（入っている・やめた・キックされた）。行に鍵をかけてから、今の状態を読む。
		// キック・やめる処理も、この行を書き換える。鍵があるので、読んでから書き換えるまでの間に、状態が変わらない。
		r, found, err := membership.Read(ctx, tx, inv.workspaceID, userID, membership.ForUpdate)
		if err != nil {
			return Joined{}, err
		}
		if !found {
			// 入れようとして重なったのに行がない＝ありえない（メンバーの行は消さない）。黙って進めずに止める。
			return Joined{}, errors.New("メンバーの行が見つかりません（入れようとして重なったのに、行がありません）")
		}
		m := memberRow{status: r.Status, kickedAt: r.KickedAt}
		switch decide(inv, m) {
		case outcomeMember:
			joined.AlreadyMember = true
			return joined, nil
		case outcomeUnusable:
			return Joined{}, ErrUnusable
		}
		// やめた人・キックよりあとのリンクを持つ人が、入り直す。入った日時は、入り直した時にする。
		// キックされた日時（kicked_at）は消さない（いつキックされたかの記録として残す）。
		// ただし、その日時をリンクと比べるのは、status が kicked の間だけ（上の decide）。
		// 入り直したあとに自分でやめた人は「やめた人」なので、キックより前に作られたリンクでも入れる（Q-07）。
		if _, err := tx.Exec(ctx,
			`UPDATE workspace_members SET status = 'active', joined_at = now()
			  WHERE workspace_id = $1 AND user_id = $2`,
			inv.workspaceID, userID); err != nil {
			return Joined{}, fmt.Errorf("ワークスペースに入り直せません: %w", err)
		}
		// 入り直した人と DM のある、今のメンバー（F-12「相手がまた入ったら、同じ会話の続き」）。
		// DM の行は、やめた・キックのときも消していないので、そのまま続きから使える。
		rows, err := tx.Query(ctx,
			`SELECT DISTINCT wm.user_id
			   FROM conversations c
			   JOIN workspace_members wm
			     ON wm.workspace_id = c.workspace_id AND wm.status = 'active'
			    AND wm.user_id = CASE WHEN c.dm_user_a = $2 THEN c.dm_user_b ELSE c.dm_user_a END
			  WHERE c.workspace_id = $1 AND c.kind = 'dm' AND $2 IN (c.dm_user_a, c.dm_user_b)`,
			inv.workspaceID, userID)
		if err != nil {
			return Joined{}, fmt.Errorf("DM の相手を読めません: %w", err)
		}
		joined.DMPartners, err = pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return Joined{}, fmt.Errorf("DM の相手を読めません: %w", err)
		}
	default:
		return Joined{}, fmt.Errorf("ワークスペースに入れません: %w", err)
	}

	// 全員のチャンネルに入る。もう入っている行があれば、そのままにする。
	// 「どこまで読んだか」は、そのときの会話の一番新しい通し番号にする（入る前のメッセージを未読にしない。Q-64）。
	// キックされた・やめた人が入り直すときも、チャンネルの行は消えているので、ここで入り直す（Q-161）。
	if _, err := tx.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id, last_read_seq)
		 SELECT c.id, $2, c.last_seq FROM conversations c WHERE c.id = $1
		 ON CONFLICT (conversation_id, user_id) DO NOTHING`,
		joined.GeneralConversationID, userID); err != nil {
		return Joined{}, fmt.Errorf("全員のチャンネルに入れません: %w", err)
	}

	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Joined{}, fmt.Errorf("参加を確定できません: %w", err)
	}
	return joined, nil
}
