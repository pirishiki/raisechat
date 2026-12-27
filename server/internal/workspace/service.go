// Package workspace は、ワークスペースを作る・入っているものを調べる（機能定義書の F-21・A-07）を受け持つ。
package workspace

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/names"
	"github.com/pirishiki/raisechat/server/internal/recent"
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

// RecentSameError は、同じ人が、少し前に、同じ名前のワークスペースを作っていたとき（L-105・Q-695）。
// 新しくは作っていない。画面は、本人に「もう 1 つ作りますか？」と聞く。
type RecentSameError struct {
	// Existing は、その中で一番新しいもの（番号が一番大きいもの）。
	Existing Workspace
	// GeneralConversationID は、その全員のチャンネルの番号（「作ったほうを開く」で開く）。
	GeneralConversationID int64
}

func (e *RecentSameError) Error() string {
	return fmt.Sprintf("少し前に、同じ名前のワークスペースを作っています: 番号 %d", e.Existing.ID)
}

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
	// DMs は、一覧の列に出す DM（F-12。並びは dmListSQL）。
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
// 少し前に同じ名前のものを作っていれば、作らずに *RecentSameError を返す（L-105）。
func (s *Service) Create(ctx context.Context, userID int64, rawName, clientKey string) (Created, error) {
	return s.CreateAfter(ctx, userID, rawName, clientKey, 0)
}

// CreateAfter は、「もう 1 つ作る」。afterID は、画面が本人に見せた、前に作ったものの番号（0 以下なら、見せていない）。
// それより番号が大きい（あとからできた、本人がまだ見ていない）ものがあれば、もう一度 *RecentSameError を返す。
// 「はい」だけを受け取ると、2 つのタブで「はい」を押したときに、本人が見ていないものが 2 つできる。
func (s *Service) CreateAfter(ctx context.Context, userID int64, rawName, clientKey string, afterID int64) (Created, error) {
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

	// 作る人の行に鍵をかける。同じ人の「作る」は、ここで 1 つずつ順に進む。
	// 鍵がないと、同時に届いた 2 つが、2 つとも「前に作ったものはない」と見て、2 つできる。
	// 鍵の強さと順（一番先に取る）は、プロフィールの保存・添付と同じ（DB 設計書の 5）。
	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, userID); err != nil {
		return Created{}, fmt.Errorf("作る人の行に鍵をかけられません: %w", err)
	}

	// 先に、同じ合言葉を見る。前に届いた送信のやり直しなら、「少し前に作っています」と聞かずに、前のものを返す。
	var sent bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM workspaces WHERE created_by = $1 AND client_key = $2)`,
		userID, clientKey).Scan(&sent); err != nil {
		return Created{}, fmt.Errorf("前に届いた送信を調べられません: %w", err)
	}
	if sent {
		return s.replay(ctx, tx, userID, clientKey)
	}

	at, err := recent.Now(ctx, tx)
	if err != nil {
		return Created{}, err
	}
	if err := findRecentSame(ctx, tx, userID, name, afterID, at); err != nil {
		return Created{}, err
	}

	created := Created{Workspace: Workspace{Name: name}}
	// 同じ人の同じ合言葉がもうあれば、何も入れない（DO NOTHING）。そのときは 1 行も返らない。
	// 上の鍵があるので、ふだんはここで重ならない。新しい版に入れかえている数分の間だけ、
	// 鍵を取らない前の版のサーバーが、同じ合言葉を同時に入れることがある。そのために残す（D-03）。
	//
	// 作った日時は、now()（まとまりを始めた時刻）ではなく、鍵を取ったあとの時刻にする。
	// 鍵を待っていた分だけ古く書くと、次に「少し前か」を数えるときに、10 分より早く外れる。
	err = tx.QueryRow(ctx,
		`INSERT INTO workspaces (name, owner_id, created_by, client_key, created_at) VALUES ($1, $2, $2, $3, clock_timestamp())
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

// findRecentSame は、同じ人が at から見て少し前に作った、同じ名前のワークスペースがあれば、*RecentSameError を返す。
// 見るのは、afterID より番号が大きく、今もメンバーとして入っているものだけ（やめたものは、開けない）。
// 名前は、整えたあとの形どうしで比べる（大文字と小文字は、別の名前）。
func findRecentSame(ctx context.Context, tx pgx.Tx, userID int64, name string, afterID int64, at time.Time) error {
	var same RecentSameError
	err := tx.QueryRow(ctx,
		`SELECT w.id, w.name, c.id
		   FROM workspaces w
		   JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = w.created_by AND m.status = 'active'
		   JOIN conversations c ON c.workspace_id = w.id AND c.is_general
		  WHERE w.created_by = $1 AND w.name = $2 AND w.id > $3 AND w.created_at >= $4
		  ORDER BY w.id DESC
		  LIMIT 1`,
		userID, name, afterID, recent.Since(at)).Scan(&same.Existing.ID, &same.Existing.Name, &same.GeneralConversationID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("少し前に作ったワークスペースを調べられません: %w", err)
	}
	return &same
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

// Get は、ワークスペース 1 つと、その中で自分に見えるチャンネルと DM を返す。
// ワークスペースがない・入ったことがないときは ErrNotFound、やめた・キックされたときは ErrLeft・ErrKicked を返す。
//
// 全部を 1 つの SQL の文で読む（DB 設計書の 5.4・Q-593）。
//   - DB との往復が 1 回で済む（分けて読むと、まとまりの始めと確定も入れて 7 回になる）。
//   - 1 つの文は、DB の 1 つの瞬間の中身を読む。だから「ワークスペースは見えるのにチャンネルが 0 個」のような、
//     どの瞬間にもなかった組み合わせを返さない。文を分ける・行に鍵をかけると、これが崩れる。
func (s *Service) Get(ctx context.Context, userID, workspaceID int64) (Detail, error) {
	// me：見る人の席（部品の SQL。Q-270）。やめた・キックされた人の行も返る。行がなければ、文の答えも 0 行。
	//
	// ch：見えるチャンネル（F-22・F-23「一覧に見える人」）。
	//   - 自分が入っているチャンネル
	//   - 入っていないパブリックチャンネル（のぞける。joined が false）
	//   - オーナーには、入っていないプライベートチャンネルも（名前と人数だけ。中は読めない）
	//   削除されたチャンネルは出さない。全員のチャンネルを先頭に、あとは名前の順（画面設計書の S-05）。
	//   名前の順は、重なり禁止と同じく、英字の大文字と小文字を同じと見て並べる。
	//
	// dm：一覧に出す DM（dmListSQL）。
	//
	// 最後に、席の 1 行に、チャンネルと DM を縦につないだものを左外部結合でくっつける。
	//   - 見えるものが 1 つもなくても、席の行は残る（種類が空の行が 1 つ返る）。
	//   - 今のメンバーでなければ何もくっつけない。この条件は ON に置く。WHERE に置くと席の行まで消えて、
	//     「やめた・キックされた」が「見つかりません」に変わる。
	//   - 並びは、チャンネルと DM のそれぞれで付けた番号（ord）で、一番外側で決める（内側の並びは、つなぐと保たれない）。
	rows, err := s.pool.Query(ctx,
		`WITH me AS (`+membership.SeatSQL+`),
		 ch AS (
		   SELECT row_number() OVER (ORDER BY c.is_general DESC, lower(c.name), c.name, c.id) AS ord,
		          c.id, c.name, c.description, c.is_private, c.is_general, cm.user_id IS NOT NULL AS joined,
		          (SELECT count(*) FROM conversation_members m WHERE m.conversation_id = c.id) AS member_count
		     FROM me
		     JOIN conversations c ON c.workspace_id = me.workspace_id AND me.seat_active
		     LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2
		    WHERE c.kind = 'channel' AND c.deleted_at IS NULL
		      AND (cm.user_id IS NOT NULL OR NOT c.is_private OR me.seat_owner)),
		 dm AS (`+dmListSQL+`)
		 SELECT me.seat_status, me.seat_owner, me.workspace_id, me.workspace_name,
		        x.kind, x.id, x.name, x.description, x.is_private, x.is_general, x.joined, x.member_count,
		        x.partner_id, x.partner_login_id, x.partner_display_name, x.partner_active
		   FROM me
		   LEFT JOIN (
		     SELECT 'channel' AS kind, ord, id, name, description, is_private, is_general, joined, member_count,
		            NULL::bigint AS partner_id, NULL::text AS partner_login_id,
		            NULL::text AS partner_display_name, NULL::boolean AS partner_active
		       FROM ch
		      UNION ALL
		     SELECT 'dm', ord, id, NULL, NULL, NULL, NULL, NULL, NULL,
		            partner_id, partner_login_id, partner_display_name, partner_active
		       FROM dm
		   ) x ON me.seat_active
		  ORDER BY x.kind, x.ord`,
		workspaceID, userID)
	if err != nil {
		return Detail{}, fmt.Errorf("ワークスペースを読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, scanSeatRow) // 途中で失敗したら、読めた分も捨ててエラーになる（一覧の一部だけを返さない）
	if err != nil {
		return Detail{}, fmt.Errorf("ワークスペースを読めません: %w", err)
	}
	// 0 行は、失敗がないと分かったあと（上）で見る。逆の順だと、DB が切れただけで「見つかりません」になり、
	// 画面が、覚えていた場所を消してしまう。
	if len(list) == 0 {
		return Detail{}, ErrNotFound
	}
	return detailOf(list)
}

// seatRow は、Get の文が返す 1 行。席の列は、どの行にも同じものが入る。
// kind より後ろの列は、種類によって空（NULL）になるので、空を受けられる型で読む。
type seatRow struct {
	status    string
	isOwner   bool
	workspace Workspace

	kind                         pgtype.Text // "channel"・"dm"。見えるものがない・今のメンバーでないときは空
	id                           pgtype.Int8
	name, description            pgtype.Text
	isPrivate, isGeneral, joined pgtype.Bool
	memberCount                  pgtype.Int8

	partnerID                      pgtype.Int8
	partnerLoginID, partnerDisplay pgtype.Text
	partnerActive                  pgtype.Bool
}

func scanSeatRow(row pgx.CollectableRow) (seatRow, error) {
	var r seatRow
	err := row.Scan(&r.status, &r.isOwner, &r.workspace.ID, &r.workspace.Name,
		&r.kind, &r.id, &r.name, &r.description, &r.isPrivate, &r.isGeneral, &r.joined, &r.memberCount,
		&r.partnerID, &r.partnerLoginID, &r.partnerDisplay, &r.partnerActive)
	return r, err
}

// detailOf は、Get の文の答え（1 行以上）を、返す形に組み立てる。並びは、SQL が決めたまま変えない。
func detailOf(list []seatRow) (Detail, error) {
	// まず状態を見る。active 以外は、ほかの列を何も使わずに断る（Q-85。画面が「退出になりました」と出す）。
	seat := list[0]
	if err := stateError(seat.status); err != nil {
		return Detail{}, err
	}
	detail := Detail{Workspace: seat.workspace, IsOwner: seat.isOwner, Conversations: []Conversation{}, DMs: []DM{}}
	for _, r := range list {
		switch {
		case !r.kind.Valid:
			// 見えるものが 1 つもないときの、席だけの行。一覧にも数にも入れない。
		case r.kind.String == "channel":
			detail.Conversations = append(detail.Conversations, Conversation{
				ID: r.id.Int64, Kind: r.kind.String, Name: r.name.String, Description: r.description.String,
				IsPrivate: r.isPrivate.Bool, IsGeneral: r.isGeneral.Bool, Joined: r.joined.Bool, MemberCount: int(r.memberCount.Int64),
			})
		case r.kind.String == "dm":
			// DM は、チャンネルの一覧とは別に返す（チャンネルの数・設定の画面の一覧に入れないため。F-12「読める人」）。
			detail.DMs = append(detail.DMs, DM{ID: r.id.Int64, Partner: DMPartner{
				ID: r.partnerID.Int64, LoginID: r.partnerLoginID.String, DisplayName: r.partnerDisplay.String, Active: r.partnerActive.Bool,
			}})
		default:
			// SQL に種類を足して、ここを直し忘れたとき。黙って飛ばすと、一覧から消えたことに気づけない。
			return Detail{}, fmt.Errorf("ワークスペースを読めません: 知らない種類の行です（%q）", r.kind.String)
		}
	}
	// チャンネルの数（Q-59）。オーナーには、全部のチャンネルが見えているので、一覧の数がそのまま今の数。
	// オーナーでない人には、数を返さない（見えないプライベートチャンネルがいくつあるかを、教えない）。
	if detail.IsOwner {
		detail.ChannelCount = len(detail.Conversations)
	}
	return detail, nil
}
