// Package workspace は、ワークスペースを作る・入っているものを調べる（機能定義書の F-21・A-07）を受け持つ。
package workspace

import (
	"context"
	"errors"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/names"
)

// ワークスペースの名前の、文字の数の上限（F-21）。
const nameMaxChars = 50

// 全員のチャンネルの名前（A-07）。
const generalChannelName = "general"

// FieldName は、入力の名前。画面は、この名前でエラーをどの入力の下に出すかを決める。
const FieldName = "name"

// 画面に出すエラーの文。
const (
	msgNameEmpty        = "ワークスペースの名前を入れてください"
	msgNameTooLong      = "ワークスペースの名前は 50 文字までにしてください"
	msgNameTooBig       = "名前のデータが大きすぎます。絵文字や記号を減らしてください"
	msgNameTooManyMarks = "名前に、記号を重ねすぎた文字があります"
	msgNameInvisible    = "名前に、改行などの見えない文字や、空白に見える文字は使えません"
)

// 合言葉（client_key）の形。DB の決まり（workspaces.client_key の CHECK）と同じ。
// 画面は UUID（36 文字）を作って送る。
var clientKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// ErrNotFound は、ワークスペースがない・メンバーでないとき。この 2 つは分けない（あることを教えない。C-02）。
var ErrNotFound = errors.New("見つかりません")

// ErrBadClientKey は、合言葉の形が違うとき。画面のプログラムの間違いで、入力した人には直せない。
var ErrBadClientKey = errors.New("合言葉の形が違います")

// ErrClientKeyUsed は、同じ合言葉で前に作ったワークスペースが、もう開けないとき（作ったあとでやめた、など）。
// 前のものを返すと開けない場所へ送ることになり、黙って新しく作ると「前のものを返す」という決まりとずれる。
// 画面に知らせて、新しい合言葉でやり直してもらう。
var ErrClientKeyUsed = errors.New("この合言葉は、もう使われています")

// ValidationError は、入力が決まりに合わないとき。
type ValidationError struct {
	// Fields は、入力の名前ごとのエラーの文。
	Fields map[string]string
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("入力が決まりに合いません: %v", e.Fields)
}

// Workspace は、ワークスペース。
type Workspace struct {
	ID   int64
	Name string
	// IsOwner は、見ている人がオーナーか。一覧（List）でだけ入れる（自分の設定の画面の「やめる」に使う。A-05）。
	IsOwner bool
}

// Conversation は、会話（チャンネルか DM）。
type Conversation struct {
	ID        int64
	Kind      string
	Name      string
	IsPrivate bool
	IsGeneral bool
	// Description は、チャンネルの説明（A-08）。なければ空。
	Description string
	// Joined は、見ている人が、この会話に入っているか。
	// false は、入っていないパブリックチャンネル（のぞける）か、オーナーに名前だけ見えるプライベートチャンネル。
	Joined bool
	// MemberCount は、入っている人の数。
	MemberCount int
}

// Detail は、ワークスペース 1 つと、その中で自分に見えるチャンネル。
type Detail struct {
	Workspace     Workspace
	Conversations []Conversation
	// DMs は、一覧の列に出す DM（F-12。並びは listDMs）。
	DMs []DM
	// ChannelCount は、今あるチャンネルの数（Q-59）。オーナーにだけ入れる（そのほかの人では 0）。
	ChannelCount int
	// IsOwner は、見ている人が、このワークスペースのオーナーか。
	// 画面は、これで、オーナーだけの入り口（設定）を出すかを決める。本当の守りは、それぞれの呼び出しの側にある。
	IsOwner bool
}

// Created は、作った結果。
type Created struct {
	Workspace Workspace
	// GeneralConversationID は、全員のチャンネルの番号。作ったあと、画面はここを開く。
	GeneralConversationID int64
	// Replayed は、同じ合言葉が前にも届いていて、新しく作らずに前のものを返したとき true。
	Replayed bool
}

// Service は、ワークスペースの処理。
type Service struct {
	pool *pgxpool.Pool
	// failAt は、テスト用。作る途中の、名前で言われた段（"workspace"・"member"・"conversation"・"conversation_member"）の
	// すぐあとで呼ばれ、エラーを返すと、そこで失敗したことになる。
	// 「途中で失敗しても、半分だけできたワークスペースが残らない」を確かめるのに使う。ふだんは nil。
	// キック・やめる・譲るの precheck でも、"precheck_after_find"（合言葉の記録を最初に見たあと）で呼ばれる。
	failAt func(step string) error
}

// NewService は Service を作る。
func NewService(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool}
}

// checkName は、名前（直したあと）が決まりに合わないときに、その理由の文を返す。合えば空の文字を返す。
// 文字の確かめそのものは、表示名と同じ部品（names）を使う。ここでは、長さの上限と、出す文だけを決める。
func checkName(name string) string {
	switch names.Check(name, nameMaxChars) {
	case names.OK:
		return ""
	case names.Empty:
		return msgNameEmpty
	case names.TooLong:
		return msgNameTooLong
	case names.TooBig:
		return msgNameTooBig
	case names.TooManyMarks:
		return msgNameTooManyMarks
	default:
		// names.Invisible と、あとから理由が足されたとき。通してしまわないように、断る側に入れる。
		return msgNameInvisible
	}
}

// step は、テスト用の失敗の差し込み口を呼ぶ。
func (s *Service) step(name string) error {
	if s.failAt == nil {
		return nil
	}
	return s.failAt(name)
}

// Create は、ワークスペースを作る（F-21）。作った人がオーナーになり、全員のチャンネル「general」もできる（A-07）。
//
// clientKey は、画面が送信ごとに作る合言葉。同じ人から同じ合言葉がもう一度届いたら、新しく作らず、
// 前に作ったものを返す（2 回押し・返事が届かなかったあとのやり直しで、2 つできないように。C-04）。
//
// 名前が決まりに合わないときは *ValidationError、合言葉の形が違うときは ErrBadClientKey を返す。
func (s *Service) Create(ctx context.Context, userID int64, rawName, clientKey string) (Created, error) {
	if !clientKeyPattern.MatchString(clientKey) {
		return Created{}, ErrBadClientKey
	}
	name := names.Clean(rawName)
	if msg := checkName(name); msg != "" {
		return Created{}, &ValidationError{Fields: map[string]string{FieldName: msg}}
	}

	// ワークスペース・作った人の参加・全員のチャンネル・そのチャンネルへの参加の 4 つを、
	// 1 つのまとまり（トランザクション）で入れる。途中で失敗したら、4 つとも入らない。
	// 「全員のチャンネルのないワークスペース」「オーナーが入っていないワークスペース」という半分の状態を作らない。
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Created{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	created := Created{Workspace: Workspace{Name: name}}
	// 同じ人の同じ合言葉がもうあれば、何も入れない（DO NOTHING）。そのときは 1 行も返らない。
	// 先に「あるか」を調べる作りにすると、同じ送信が同時に 2 つ届いたときに、2 つとも「ない」と見てしまう。
	// DB の重なり禁止に任せると、あとから届いたほうは、先のものが入り終わる（か、取り消される）のをここで待つ（D-03）。
	err = tx.QueryRow(ctx,
		`INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ($1, $2, $2, $3)
		 ON CONFLICT (created_by, client_key) DO NOTHING
		 RETURNING id`,
		name, userID, clientKey).Scan(&created.Workspace.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		// 前に届いた送信で、もう作ってある。
		return s.replay(ctx, tx, userID, clientKey)
	}
	if err != nil {
		return Created{}, fmt.Errorf("ワークスペースを作れません: %w", err)
	}
	if err := s.step("workspace"); err != nil {
		return Created{}, err
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`,
		created.Workspace.ID, userID); err != nil {
		return Created{}, fmt.Errorf("ワークスペースに入れません: %w", err)
	}
	if err := s.step("member"); err != nil {
		return Created{}, err
	}

	err = tx.QueryRow(ctx,
		`INSERT INTO conversations (workspace_id, kind, name, is_private, is_general)
		 VALUES ($1, 'channel', $2, false, true)
		 RETURNING id`,
		created.Workspace.ID, generalChannelName).Scan(&created.GeneralConversationID)
	if err != nil {
		return Created{}, fmt.Errorf("全員のチャンネルを作れません: %w", err)
	}
	if err := s.step("conversation"); err != nil {
		return Created{}, err
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`,
		created.GeneralConversationID, userID); err != nil {
		return Created{}, fmt.Errorf("全員のチャンネルに入れません: %w", err)
	}
	if err := s.step("conversation_member"); err != nil {
		return Created{}, err
	}

	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Created{}, fmt.Errorf("ワークスペースを確定できません: %w", err)
	}
	return created, nil
}

// replay は、同じ合言葉で前に作ったワークスペースを読んで返す。
func (s *Service) replay(ctx context.Context, tx pgx.Tx, userID int64, clientKey string) (Created, error) {
	created := Created{Replayed: true}
	// 前に作ったものを、今も開けるときだけ返す（メンバーとして入っていて、全員のチャンネルがある）。
	// 名前は、前に作ったときのものを返す（今回送られた名前が違っていても、作り直さない）。
	err := tx.QueryRow(ctx,
		`SELECT w.id, w.name, c.id
		   FROM workspaces w
		   JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = w.created_by AND m.status = 'active'
		   JOIN conversations c ON c.workspace_id = w.id AND c.is_general
		  WHERE w.created_by = $1 AND w.client_key = $2`,
		userID, clientKey).Scan(&created.Workspace.ID, &created.Workspace.Name, &created.GeneralConversationID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Created{}, ErrClientKeyUsed
	}
	if err != nil {
		return Created{}, fmt.Errorf("前に作ったワークスペースを読めません: %w", err)
	}
	return created, nil
}

// List は、その人が入っているワークスペースを、入った順（古い順）に返す。
// やめた・キックされたものは入れない。先頭が「一番前に入ったワークスペース」（F-02）。
func (s *Service) List(ctx context.Context, userID int64) ([]Workspace, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT w.id, w.name, w.owner_id = $1
		   FROM workspace_members m
		   JOIN workspaces w ON w.id = m.workspace_id
		  WHERE m.user_id = $1 AND m.status = 'active'
		  ORDER BY m.joined_at, w.id`,
		userID)
	if err != nil {
		return nil, fmt.Errorf("ワークスペースの一覧を読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Workspace, error) {
		var w Workspace
		err := row.Scan(&w.ID, &w.Name, &w.IsOwner)
		return w, err
	})
	if err != nil {
		return nil, fmt.Errorf("ワークスペースの一覧を読めません: %w", err)
	}
	return list, nil
}

// Get は、ワークスペース 1 つと、その中で自分に見えるチャンネルを返す。
// ワークスペースがない・メンバーでない（やめた・キックされた）ときは ErrNotFound を返す。
func (s *Service) Get(ctx context.Context, userID, workspaceID int64) (Detail, error) {
	// 2 つの読み込み（ワークスペースと、チャンネルの一覧）を、同じ瞬間の DB の中身で行う。
	// 別々に読むと、間にキックされたときに「ワークスペースは見えるのにチャンネルが 0 個」という、
	// どの瞬間にもなかった組み合わせを返すことがある。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Detail{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// まず、今のメンバーかを部品で読む（Q-270。このパッケージで、1 人分を確かめる SQL を書かない）。
	// キックされた・やめたワークスペースなら、そのことを返す（Q-85。画面が「退出になりました」と出す）。
	// 行がなければ ErrNotFound（ないワークスペースと、入ったことのないワークスペースは分けない。C-02）。
	status, err := membership.Status(ctx, tx, workspaceID, userID, membership.NoLock)
	if err != nil {
		return Detail{}, err
	}
	if err := stateError(status); err != nil { // active 以外（行なし・やめた・キック）は、ここで断る
		return Detail{}, err
	}
	// メンバーの行があるので、ワークスペースもある（ないときも、黙らずに「見つかりません」で断る）。
	ownerID, err := membership.OwnerID(ctx, tx, workspaceID, membership.NoLock)
	if errors.Is(err, membership.ErrNoWorkspace) {
		return Detail{}, ErrNotFound
	}
	if err != nil {
		return Detail{}, err
	}
	detail := Detail{IsOwner: ownerID == userID}
	err = tx.QueryRow(ctx, `SELECT id, name FROM workspaces WHERE id = $1`, workspaceID).
		Scan(&detail.Workspace.ID, &detail.Workspace.Name)
	if err != nil {
		return Detail{}, fmt.Errorf("ワークスペースを読めません: %w", err)
	}

	// 見えるチャンネル（F-22・F-23「一覧に見える人」）：
	//   - 自分が入っているチャンネル
	//   - 入っていないパブリックチャンネル（のぞける。Joined が false）
	//   - オーナーには、入っていないプライベートチャンネルも（名前と人数だけ。中は読めない）
	// 削除されたチャンネルは出さない。全員のチャンネルを先頭に、あとは名前の順（画面設計書の S-05）。
	// 名前の順は、重なり禁止と同じく、英字の大文字と小文字を同じと見て並べる。
	rows, err := tx.Query(ctx,
		`SELECT c.id, c.kind, c.name, c.description, c.is_private, c.is_general,
		        cm.user_id IS NOT NULL,
		        (SELECT count(*) FROM conversation_members m WHERE m.conversation_id = c.id)
		   FROM conversations c
		   LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2
		  WHERE c.workspace_id = $1 AND c.kind = 'channel' AND c.deleted_at IS NULL
		    AND (cm.user_id IS NOT NULL OR NOT c.is_private OR $3)
		  ORDER BY c.is_general DESC, lower(c.name), c.name, c.id`,
		workspaceID, userID, detail.IsOwner)
	if err != nil {
		return Detail{}, fmt.Errorf("チャンネルの一覧を読めません: %w", err)
	}
	detail.Conversations, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Conversation, error) {
		var c Conversation
		err := row.Scan(&c.ID, &c.Kind, &c.Name, &c.Description, &c.IsPrivate, &c.IsGeneral, &c.Joined, &c.MemberCount)
		return c, err
	})
	if err != nil {
		return Detail{}, fmt.Errorf("チャンネルの一覧を読めません: %w", err)
	}
	// チャンネルの数（Q-59）。オーナーには、全部のチャンネルが見えているので、一覧の数がそのまま今の数。
	// オーナーでない人には、数を返さない（見えないプライベートチャンネルがいくつあるかを、教えない）。
	if detail.IsOwner {
		detail.ChannelCount = len(detail.Conversations)
	}
	// DM は、チャンネルの一覧とは別に返す（チャンネルの数・設定の画面の一覧に入れないため。F-12「読める人」）。
	detail.DMs, err = listDMs(ctx, tx, userID, workspaceID)
	if err != nil {
		return Detail{}, err
	}
	// 読むだけなので、確定するものはない。まとまりを閉じる。
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return Detail{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	return detail, nil
}
