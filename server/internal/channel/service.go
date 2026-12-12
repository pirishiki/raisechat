// Package channel は、チャンネルを作る・削除する・入る・招待する・抜ける
// （機能定義書の F-22・F-23・F-33・A-06・A-08）を受け持つ。
//
// 鍵をかける順は、いつも「workspaces の行 → workspace_members の行 → conversations の行」
// （DB 設計書の 5。逆の順でかける処理を作らない）。
package channel

import (
	"context"
	"errors"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/names"
)

// MaxPerWorkspace は、1 つのワークスペースに作れるチャンネルの数（Q-59）。
// 全員のチャンネルと、プライベートチャンネルも数える。削除したものは数えない。
const MaxPerWorkspace = 100

// 文字の数の上限（F-22・F-23）。
const (
	nameMaxChars        = 50
	descriptionMaxChars = 200
)

// 入力の名前。画面は、この名前でエラーをどの入力の下に出すかを決める。
const (
	FieldName        = "name"
	FieldDescription = "description"
)

// 画面に出すエラーの文（機能定義書の F-22・F-23 が本体）。
const (
	msgNameEmpty        = "チャンネルの名前を入れてください"
	msgNameTooLong      = "チャンネルの名前は 50 文字までにしてください"
	msgNameTooBig       = "名前のデータが大きすぎます。絵文字や記号を減らしてください"
	msgNameTooManyMarks = "名前に、記号を重ねすぎた文字があります"
	msgNameInvisible    = "名前に、改行などの見えない文字や、空白に見える文字は使えません"
	msgNameTaken        = "同じ名前のチャンネルがあります"

	msgDescriptionTooLong      = "説明は 200 文字までにしてください"
	msgDescriptionTooBig       = "説明のデータが大きすぎます。絵文字や記号を減らしてください"
	msgDescriptionTooManyMarks = "説明に、記号を重ねすぎた文字があります"
	msgDescriptionInvisible    = "説明に、改行などの見えない文字や、空白に見える文字は使えません"
)

// 合言葉（client_key）の形。DB の決まり（conversations.client_key の CHECK）と同じ。
var clientKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// ErrNotFound は、ワークスペース・チャンネルがない・その操作ができる人でないとき。
// どれも分けない（あることを教えない。C-02）。
var ErrNotFound = errors.New("見つかりません")

// ErrDeleted は、チャンネルが削除されているとき（Q-33）。今ワークスペースのメンバーである人にだけ返す。
var ErrDeleted = errors.New("このチャンネルは削除されました")

// ErrGeneral は、全員のチャンネルを削除しよう・抜けようとしたとき。
var ErrGeneral = errors.New("全員のチャンネルには、この操作はできません")

// ErrLimit は、チャンネルが、もう上限の数だけあるとき（Q-59）。
var ErrLimit = errors.New("チャンネルは、これ以上作れません")

// ErrBadClientKey は、合言葉の形が違うとき。画面のプログラムの間違いで、入力した人には直せない。
var ErrBadClientKey = errors.New("合言葉の形が違います")

// ErrClientKeyUsed は、同じ合言葉で前に作ったチャンネルが、もう開けないとき
// （削除した・自分が抜けた・別のワークスペースのもの）。画面に知らせて、新しい合言葉でやり直してもらう。
var ErrClientKeyUsed = errors.New("この合言葉は、もう使われています")

// ErrTargetNotMember は、招待する相手が、ワークスペースのメンバーでない（やめた・キックされた・いない）とき。
var ErrTargetNotMember = errors.New("この人は、ワークスペースのメンバーではありません")

// ValidationError は、入力が決まりに合わないとき。
type ValidationError struct {
	// Fields は、入力の名前ごとのエラーの文。
	Fields map[string]string
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("入力が決まりに合いません: %v", e.Fields)
}

// Channel は、チャンネル 1 つ。
type Channel struct {
	ID          int64
	Name        string
	Description string
	IsPrivate   bool
}

// Created は、作った結果。
type Created struct {
	Channel Channel
	// Replayed は、同じ合言葉が前にも届いていて、新しく作らずに前のものを返したとき true。
	Replayed bool
	// MemberCount は、入っている人の数。新しく作ったときは 1（作った人だけ）。
	// 前のものを返すときは、そのときの本当の数（あとから人が入っているかもしれない）。
	MemberCount int
}

// Deleted は、削除した結果。
type Deleted struct {
	// Audience は、削除を知らせる相手（削除する前に、そのチャンネルが見えていた人）。
	// もう削除されていたとき（Already）は、空。
	Audience []int64
	// Already は、もう削除されていて、何も変えなかったとき true（2 回押し）。
	Already bool
}

// Person は、メンバーの一覧に出す人。
type Person struct {
	ID          int64
	LoginID     string
	DisplayName string
}

// MemberList は、チャンネルに入っている人と、招待できる人。
type MemberList struct {
	Members []Person
	// Candidates は、まだ入っていない、ワークスペースのメンバー。
	// プライベートチャンネルで、見ている人が入っているときだけ入る（招待できるのは、その人だけ）。
	Candidates []Person
}

// Access は、その人が、その会話に何をできるか。
type Access int

const (
	// AccessNone は、読めない（ない・ほかのワークスペースの会話・入っていないプライベート・メンバーでない）。
	AccessNone Access = iota
	// AccessDeleted は、削除されたチャンネル。今ワークスペースのメンバーである人にだけ、こう答える。
	AccessDeleted
	// AccessReader は、読めるが、書けない（入っていないパブリックチャンネル）。
	AccessReader
	// AccessMember は、読めて、書ける（会話に入っている）。
	AccessMember
)

// querier は、DB に聞けるもの（つなぎの集まりでも、まとまりの中でも使えるように）。
type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Service は、チャンネルの処理。
type Service struct {
	pool *pgxpool.Pool
}

// NewService は Service を作る。
func NewService(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool}
}

// 「読める会話」の決まりの、SQL の部品（Q-218）。会話を開くとき（AccessOf）・知らせを届ける相手（message の Readers）・
// 検索（message の Search）が、どれもこの部品で決まりを書く（同じ決まりを手で何か所にも書いて、片方だけ直してずれないように）。
// conv には会話の表の別名（"c" など）、user には人の番号の式（"$1"・"wm.user_id" など）を渡す。入力そのものは渡さない。
// ワークスペースのメンバー（やめていない・キックされていない）であることは、呼ぶ側が別に確かめる。

// PublicChannelSQL は、「会話 conv が、パブリックチャンネルか」の式（入っていなくても読める。F-22）。
func PublicChannelSQL(conv string) string {
	return `(` + conv + `.kind = 'channel' AND NOT ` + conv + `.is_private)`
}

// JoinedSQL は、「人 user が、会話 conv に入っているか」の式。
func JoinedSQL(conv, user string) string {
	return `EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = ` + conv + `.id AND cm.user_id = ` + user + `)`
}

// ReadableSQL は、「人 user が、会話 conv を読めるか」の式：削除されていない会話で、パブリックチャンネルか、入っているもの。
// AccessOf が AccessMember か AccessReader を返す集まりと同じ（AccessOf も同じ 2 つの部品で決める）。
func ReadableSQL(conv, user string) string {
	return `(` + conv + `.deleted_at IS NULL AND (` + PublicChannelSQL(conv) + ` OR ` + JoinedSQL(conv, user) + `))`
}

// AccessOf は、その人が、そのワークスペースのその会話に何をできるかを返す（DB 設計書の conversation_members）。
//   - ワークスペースのメンバー（やめていない・キックされていない）でなければ、どの会話も AccessNone。
//   - 削除されたチャンネルは AccessDeleted。
//   - 会話に入っていれば AccessMember。
//   - 入っていなくても、パブリックチャンネルなら AccessReader。
//
// メッセージを読む・送る側（message）も、この 1 つの決まりで見る。
func AccessOf(ctx context.Context, q interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}, userID, workspaceID, conversationID int64) (Access, error) {
	var deleted, public, member bool
	err := q.QueryRow(ctx,
		`SELECT c.deleted_at IS NOT NULL,
		        `+PublicChannelSQL("c")+`,
		        `+JoinedSQL("c", "$1")+`
		   FROM conversations c
		   JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $1 AND wm.status = 'active'
		  WHERE c.id = $3 AND c.workspace_id = $2`,
		userID, workspaceID, conversationID).Scan(&deleted, &public, &member)
	if errors.Is(err, pgx.ErrNoRows) {
		return AccessNone, nil
	}
	if err != nil {
		return AccessNone, fmt.Errorf("会話を読めるかを確かめられません: %w", err)
	}
	switch {
	case deleted:
		return AccessDeleted, nil
	case member:
		return AccessMember, nil
	case public:
		return AccessReader, nil
	default:
		return AccessNone, nil
	}
}

// isOwner は、その人が、そのワークスペースのオーナーかを返す。ワークスペースがないときも false。
// lock が空でなければ、ワークスペースの行に、その鍵をかけて読む（まとまりの中で呼ぶこと）。
func isOwner(ctx context.Context, q querier, userID, workspaceID int64, lock string) (bool, error) {
	var ownerID int64
	err := q.QueryRow(ctx, `SELECT owner_id FROM workspaces WHERE id = $1 `+lock, workspaceID).Scan(&ownerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("オーナーかどうかを確かめられません: %w", err)
	}
	return ownerID == userID, nil
}

// isActiveMember は、その人が、今ワークスペースのメンバー（やめていない・キックされていない）かを返す。
// lock が空でなければ、メンバーの行に、その鍵をかけて読む（まとまりの中で呼ぶこと）。
func isActiveMember(ctx context.Context, q querier, userID, workspaceID int64, lock string) (bool, error) {
	var active bool
	err := q.QueryRow(ctx,
		`SELECT status = 'active' FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 `+lock,
		workspaceID, userID).Scan(&active)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
	}
	return active, nil
}

// conversationRow は、鍵をかけて読んだ会話の行。
type conversationRow struct {
	kind      string
	isPrivate bool
	isGeneral bool
	deleted   bool
	lastSeq   int64
}

// lockConversation は、会話の行に鍵（FOR NO KEY UPDATE）をかけて読む。ないときは found が false。
//
// 入る・抜ける・削除・送信は、どれもこの行に同じ種類の鍵をかけるので、お互いは必ず順に並ぶ。
// FOR UPDATE にしないのは、メッセージ・入っている行を入れるときに DB が自動でかける軽い鍵（FOR KEY SHARE）とまで
// 待ち合わせないため（DB 設計書の 5「会話の行にかける鍵の種類」）。
func lockConversation(ctx context.Context, tx pgx.Tx, workspaceID, conversationID int64) (row conversationRow, found bool, err error) {
	err = tx.QueryRow(ctx,
		`SELECT kind, is_private, is_general, deleted_at IS NOT NULL, last_seq
		   FROM conversations
		  WHERE id = $1 AND workspace_id = $2
		    FOR NO KEY UPDATE`,
		conversationID, workspaceID).Scan(&row.kind, &row.isPrivate, &row.isGeneral, &row.deleted, &row.lastSeq)
	if errors.Is(err, pgx.ErrNoRows) {
		return conversationRow{}, false, nil
	}
	if err != nil {
		return conversationRow{}, false, fmt.Errorf("会話の行に鍵をかけられません: %w", err)
	}
	return row, true, nil
}

// isConversationMember は、その人が、その会話に入っているかを返す。
func isConversationMember(ctx context.Context, q querier, userID, conversationID int64) (bool, error) {
	var ok bool
	err := q.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2)`,
		conversationID, userID).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("会話に入っているかを確かめられません: %w", err)
	}
	return ok, nil
}

// checkName は、名前（直したあと）が決まりに合わないときに、その理由の文を返す。合えば空の文字を返す。
// 文字の確かめそのものは、表示名と同じ部品（names）を使う。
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

// checkDescription は、説明（直したあと）が決まりに合わないときに、その理由の文を返す。合えば空の文字を返す。
// 説明は、なくてもよい（空は通す）。
func checkDescription(description string) string {
	if description == "" {
		return ""
	}
	switch names.Check(description, descriptionMaxChars) {
	case names.OK:
		return ""
	case names.TooLong:
		return msgDescriptionTooLong
	case names.TooBig:
		return msgDescriptionTooBig
	case names.TooManyMarks:
		return msgDescriptionTooManyMarks
	default:
		// 見えない文字だけ（names.Empty）・見えない文字が混ざっている（names.Invisible）など。
		return msgDescriptionInvisible
	}
}

// Create は、チャンネルを作る（F-22・F-23）。オーナーだけができる。作った人は、入った状態で始まる。
//
// clientKey は、画面が送信ごとに作る合言葉。同じ人から同じ合言葉がもう一度届いたら、新しく作らず、
// 前に作ったチャンネルを返す（2 回押し・返事が届かなかったあとのやり直しで、2 つできないように。C-04）。
//
// 確かめる順は、合言葉の形 → オーナーか → 名前・説明 → 前に作ったものがあるか → 数の上限 → 名前の重なり。
func (s *Service) Create(ctx context.Context, userID, workspaceID int64, rawName, rawDescription string, isPrivate bool, clientKey string) (Created, error) {
	if !clientKeyPattern.MatchString(clientKey) {
		return Created{}, ErrBadClientKey
	}
	// 先に、鍵をかけずにオーナーかを見る。オーナーでない人（番号を当てただけの人）の呼び出しで、
	// ワークスペースの行に鍵をかけない。正しい確かめは、下で鍵を取ったあとにもう一度行う。
	if owner, err := isOwner(ctx, s.pool, userID, workspaceID, ""); err != nil {
		return Created{}, err
	} else if !owner {
		return Created{}, ErrNotFound
	}

	name := names.Clean(rawName)
	description := names.Clean(rawDescription)
	fields := map[string]string{}
	if msg := checkName(name); msg != "" {
		fields[FieldName] = msg
	}
	if msg := checkDescription(description); msg != "" {
		fields[FieldDescription] = msg
	}
	if len(fields) > 0 {
		return Created{}, &ValidationError{Fields: fields}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Created{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// ワークスペースの行に鍵をかける。同じワークスペースの「作る」は、ここで 1 つずつ順に進む。だから、
	//   - 同じ合言葉が同時に 2 つ届いても、あとのほうは、先のものが入り終わってから「もうある」と読める。
	//   - 数えてから入れるまでの間に、別の「作る」が割りこまない（100 個をこえない。Q-59）。
	//   - 同じ名前があるかを見てから入れるまでの間に、同じ名前が入らない。
	//   - オーナーを譲る処理も同じ行を書き換えるので、譲ったあとの前のオーナーが作ることはない。
	// 鍵の種類が FOR NO KEY UPDATE なのは、招待リンクの処理と同じ理由（DB 設計書の 5）。
	if owner, err := isOwner(ctx, tx, userID, workspaceID, "FOR NO KEY UPDATE"); err != nil {
		return Created{}, err
	} else if !owner {
		return Created{}, ErrNotFound
	}

	// 同じ合言葉で、前に作ったものがあるか。
	var prev Channel
	var prevWorkspaceID int64
	var prevDeleted, prevMember bool
	var prevMembers int
	err = tx.QueryRow(ctx,
		`SELECT c.id, c.workspace_id, c.name, c.description, c.is_private, c.deleted_at IS NOT NULL,
		        EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = $1),
		        (SELECT count(*) FROM conversation_members cm WHERE cm.conversation_id = c.id)
		   FROM conversations c
		  WHERE c.created_by = $1 AND c.client_key = $2`,
		userID, clientKey).Scan(&prev.ID, &prevWorkspaceID, &prev.Name, &prev.Description, &prev.IsPrivate, &prevDeleted, &prevMember, &prevMembers)
	switch {
	case err == nil:
		// 前のチャンネルが、このワークスペースのもので、今も開ける（削除されていない・自分が入っている）ときだけ、
		// それを返す。開けないものを返すと、画面が、開けない場所へ移ってしまう。
		if prevWorkspaceID != workspaceID || prevDeleted || !prevMember {
			return Created{}, ErrClientKeyUsed
		}
		return Created{Channel: prev, Replayed: true, MemberCount: prevMembers}, nil
	case !errors.Is(err, pgx.ErrNoRows):
		return Created{}, fmt.Errorf("前に作ったチャンネルを読めません: %w", err)
	}

	// 今あるチャンネルを数える。上の鍵を持っているので、数えたあとで増えることはない。
	var count int
	if err := tx.QueryRow(ctx,
		`SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'channel' AND deleted_at IS NULL`,
		workspaceID).Scan(&count); err != nil {
		return Created{}, fmt.Errorf("チャンネルを数えられません: %w", err)
	}
	if count >= MaxPerWorkspace {
		return Created{}, ErrLimit
	}

	// 同じ名前があるか（英字の大文字と小文字は、同じと見る。Q-57）。DB の重なり禁止と同じ比べ方。
	var taken bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (
		   SELECT 1 FROM conversations
		    WHERE workspace_id = $1 AND kind = 'channel' AND deleted_at IS NULL AND lower(name) = lower($2)
		 )`,
		workspaceID, name).Scan(&taken); err != nil {
		return Created{}, fmt.Errorf("同じ名前があるかを確かめられません: %w", err)
	}
	if taken {
		return Created{}, &ValidationError{Fields: map[string]string{FieldName: msgNameTaken}}
	}

	// 同じ人の同じ合言葉が、別のワークスペース宛てに同時に届いたときは、上の鍵では止まらない（鍵は別の行）。
	// そのときは、DB の重なり禁止で、あとのほうが 1 行も入らない（DO NOTHING）。
	created := Created{Channel: Channel{Name: name, Description: description, IsPrivate: isPrivate}, MemberCount: 1}
	err = tx.QueryRow(ctx,
		`INSERT INTO conversations (workspace_id, kind, name, description, is_private, created_by, client_key)
		 VALUES ($1, 'channel', $2, $3, $4, $5, $6)
		 ON CONFLICT (created_by, client_key) DO NOTHING
		 RETURNING id`,
		workspaceID, name, description, isPrivate, userID, clientKey).Scan(&created.Channel.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Created{}, ErrClientKeyUsed
	}
	if err != nil {
		return Created{}, fmt.Errorf("チャンネルを作れません: %w", err)
	}
	// 作った人を、入った状態にする。同じまとまりの中なので、「誰も入っていないのに、作った人に見えない」
	// という半分の状態は残らない。
	if _, err := tx.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`,
		created.Channel.ID, userID); err != nil {
		return Created{}, fmt.Errorf("作ったチャンネルに入れません: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Created{}, fmt.Errorf("チャンネルを確定できません: %w", err)
	}
	return created, nil
}

// Delete は、チャンネルを削除する（F-33）。オーナーだけができる。入っていないプライベートチャンネルも消せる。
//
// 会話の行は、削除した印（deleted_at）を付けて残し、入っている行とメッセージを消す（Q-33）。
// もう削除されているチャンネルでは、何も変えずに成功を返す（2 回押し。C-04）。
// 全員のチャンネルは ErrGeneral、オーナーでない・ない番号・DM は ErrNotFound。
func (s *Service) Delete(ctx context.Context, userID, workspaceID, conversationID int64) (Deleted, error) {
	// 先に、鍵をかけずにオーナーかを見る（オーナーでない人の呼び出しで、行に鍵をかけない）。
	if owner, err := isOwner(ctx, s.pool, userID, workspaceID, ""); err != nil {
		return Deleted{}, err
	} else if !owner {
		return Deleted{}, ErrNotFound
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Deleted{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// ワークスペースの行に「読んでいる間は変えさせない」鍵（FOR SHARE）をかけて、オーナーかを確かめる。
	// オーナーを譲る処理は、この行を書き換えるので、削除が終わるまで待つ（譲ったあとの前のオーナーが消すことはない）。
	if owner, err := isOwner(ctx, tx, userID, workspaceID, "FOR SHARE"); err != nil {
		return Deleted{}, err
	} else if !owner {
		return Deleted{}, ErrNotFound
	}

	// 会話の行に鍵をかける。送信・入る・抜けるも同じ行に鍵をかけるので、ここから先は、割りこまれない。
	row, found, err := lockConversation(ctx, tx, workspaceID, conversationID)
	if err != nil {
		return Deleted{}, err
	}
	switch {
	case !found || row.kind != "channel":
		return Deleted{}, ErrNotFound
	case row.deleted:
		return Deleted{Already: true}, nil
	case row.isGeneral:
		return Deleted{}, ErrGeneral
	}

	// 知らせる相手は、消す前に調べる（入っている行を消すと、プライベートチャンネルに誰がいたかが分からなくなる）。
	audience, err := audienceOf(ctx, tx, workspaceID, conversationID)
	if err != nil {
		return Deleted{}, err
	}

	if _, err := tx.Exec(ctx, `UPDATE conversations SET deleted_at = now() WHERE id = $1`, conversationID); err != nil {
		return Deleted{}, fmt.Errorf("チャンネルに削除の印を付けられません: %w", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id = $1`, conversationID); err != nil {
		return Deleted{}, fmt.Errorf("入っている人の行を消せません: %w", err)
	}
	// メッセージを消す。返信は、親を指す決まり（ON DELETE CASCADE）で一緒に消えるが、ここでは会話の分を全部消す。
	if _, err := tx.Exec(ctx, `DELETE FROM messages WHERE conversation_id = $1`, conversationID); err != nil {
		return Deleted{}, fmt.Errorf("メッセージを消せません: %w", err)
	}
	// 添付（L-15・F-33）：メッセージに付いた添付は、上のメッセージの削除で一緒に消える（外部キーの連れ消し）。
	// まだ送っていない添付（メッセージを指していない）は、ここで消す。どちらも、置き場のファイルは、
	// DB の決まり（トリガー）で消す待ち行列に入る。鍵の順（会話 → メッセージ → 添付）を守るため、メッセージのあとに消す。
	if _, err := tx.Exec(ctx, `DELETE FROM attachments WHERE conversation_id = $1`, conversationID); err != nil {
		return Deleted{}, fmt.Errorf("チャンネルの添付を消せません: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Deleted{}, fmt.Errorf("削除を確定できません: %w", err)
	}
	return Deleted{Audience: audience}, nil
}

// Join は、パブリックチャンネルに参加する（F-22）。
// もう入っている人では、何も変えずに成功を返す（already が true。C-04）。
// プライベート・ない番号・ほかのワークスペース・DM・メンバーでない人は ErrNotFound、削除されていれば ErrDeleted。
func (s *Service) Join(ctx context.Context, userID, workspaceID, conversationID int64) (already bool, err error) {
	// 先に、鍵をかけずに見る。参加できない人・参加できない会話の呼び出しで、行に鍵をかけない。
	access, err := AccessOf(ctx, s.pool, userID, workspaceID, conversationID)
	if err != nil {
		return false, err
	}
	switch access {
	case AccessNone:
		return false, ErrNotFound
	case AccessDeleted:
		return false, ErrDeleted
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// メンバーの行に「読んでいる間は変えさせない」鍵（FOR SHARE）をかけて、今もメンバーかを確かめる。
	// キック・やめる処理は、この行を書き換えるので、参加が終わるまで待つ。キックが先に確定していれば、ここで断れる。
	if active, err := isActiveMember(ctx, tx, userID, workspaceID, "FOR SHARE"); err != nil {
		return false, err
	} else if !active {
		return false, ErrNotFound
	}
	row, found, err := lockConversation(ctx, tx, workspaceID, conversationID)
	if err != nil {
		return false, err
	}
	switch {
	case !found:
		return false, ErrNotFound
	case row.deleted:
		return false, ErrDeleted
	case row.kind != "channel" || row.isPrivate:
		return false, ErrNotFound
	}

	inserted, err := addMember(ctx, tx, conversationID, userID, row.lastSeq)
	if err != nil {
		return false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("参加を確定できません: %w", err)
	}
	return !inserted, nil
}

// addMember は、会話に入っている行を入れる。もうあれば、何もしない（inserted が false）。
// 「どこまで読んだか」は、今の一番新しいメッセージにする（入る前のメッセージを、全部未読にしない。Q-64）。
// 会話の行の鍵を持っているときに呼ぶ。
func addMember(ctx context.Context, tx pgx.Tx, conversationID, userID, lastSeq int64) (inserted bool, err error) {
	tag, err := tx.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id, last_read_seq) VALUES ($1, $2, $3)
		 ON CONFLICT (conversation_id, user_id) DO NOTHING`,
		conversationID, userID, lastSeq)
	if err != nil {
		return false, fmt.Errorf("会話に入れません: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// Leave は、チャンネルから抜ける（A-06）。
//
// ワークスペースのメンバーからの呼び出しには、入っていないチャンネル・ない番号でも、同じ成功を返す
// （left が false。2 回押し・古い画面でエラーにしない。入っていないプライベートと、ない番号で返事を変えると、
// プライベートがあることが分かってしまうので、分けない。Q-63）。
// 全員のチャンネルは ErrGeneral、削除されていれば ErrDeleted、ワークスペースのメンバーでなければ ErrNotFound。
func (s *Service) Leave(ctx context.Context, userID, workspaceID, conversationID int64) (left bool, err error) {
	// 先に、鍵をかけずに見る。抜けるものがない呼び出しで、行に鍵をかけない。
	if active, err := isActiveMember(ctx, s.pool, userID, workspaceID, ""); err != nil {
		return false, err
	} else if !active {
		return false, ErrNotFound
	}
	var kind string
	var general, deleted, member bool
	err = s.pool.QueryRow(ctx,
		`SELECT c.kind, c.is_general, c.deleted_at IS NOT NULL,
		        EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = $1)
		   FROM conversations c
		  WHERE c.id = $3 AND c.workspace_id = $2`,
		userID, workspaceID, conversationID).Scan(&kind, &general, &deleted, &member)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return false, nil
	case err != nil:
		return false, fmt.Errorf("会話を読めません: %w", err)
	case kind != "channel":
		// DM からは、抜けられない。何もせず、「入っていないチャンネル」と同じ返事にする。
		return false, nil
	case deleted:
		return false, ErrDeleted
	case general:
		return false, ErrGeneral
	case !member:
		return false, nil
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if active, err := isActiveMember(ctx, tx, userID, workspaceID, "FOR SHARE"); err != nil {
		return false, err
	} else if !active {
		return false, ErrNotFound
	}
	// 会話の行に鍵をかけてから、入っている行を消す。送信も同じ行に鍵をかけるので、
	// 「抜けたあとの送信が入る」ことはない（DB 設計書の 5）。
	row, found, err := lockConversation(ctx, tx, workspaceID, conversationID)
	if err != nil {
		return false, err
	}
	switch {
	case !found || row.kind != "channel":
		return false, nil
	case row.deleted:
		return false, ErrDeleted
	case row.isGeneral:
		return false, ErrGeneral
	}
	tag, err := tx.Exec(ctx,
		`DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`,
		conversationID, userID)
	if err != nil {
		return false, fmt.Errorf("会話から抜けられません: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("抜けるのを確定できません: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// Invite は、プライベートチャンネルに、ワークスペースのメンバーを招待する（F-23・Q-15）。
// 招待できるのは、そのチャンネルに入っている人だけ。相手は、すぐ入った状態になる。
// 相手がもう入っていれば、何も変えずに成功を返す（already が true。C-04）。
//
// 招待する人が入っていない・パブリック・ない番号は ErrNotFound、削除されていれば ErrDeleted、
// 相手がワークスペースのメンバーでなければ ErrTargetNotMember。
func (s *Service) Invite(ctx context.Context, inviterID, workspaceID, conversationID, targetID int64) (already bool, err error) {
	// 先に、鍵をかけずに見る。招待できない人の呼び出しで、行に鍵をかけない。
	access, err := AccessOf(ctx, s.pool, inviterID, workspaceID, conversationID)
	if err != nil {
		return false, err
	}
	switch access {
	case AccessDeleted:
		return false, ErrDeleted
	case AccessNone, AccessReader:
		// AccessReader は、入っていないパブリックチャンネル。招待の仕組みはないので、同じ返事にする。
		return false, ErrNotFound
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 招待する人と相手の、メンバーの行に「読んでいる間は変えさせない」鍵（FOR SHARE）をかける。
	// キック・やめる処理は、この行を書き換えるので、招待が終わるまで待つ。だから、
	// 「メンバーだと確かめた直後にキックが確定し、そのあとで招待が確定する」順にならない
	// （いない人が、チャンネルに入った状態にならない）。
	// 2 行は、人の番号の小さい順に鍵をかける（かける順を、いつも同じにする）。
	rows, err := tx.Query(ctx,
		`SELECT user_id, status = 'active'
		   FROM workspace_members
		  WHERE workspace_id = $1 AND user_id = ANY($2)
		  ORDER BY user_id
		    FOR SHARE`,
		workspaceID, []int64{inviterID, targetID})
	if err != nil {
		return false, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
	}
	activeByUser := map[int64]bool{}
	var uid int64
	var active bool
	if _, err := pgx.ForEachRow(rows, []any{&uid, &active}, func() error {
		activeByUser[uid] = active
		return nil
	}); err != nil {
		return false, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
	}
	if !activeByUser[inviterID] {
		return false, ErrNotFound
	}

	row, found, err := lockConversation(ctx, tx, workspaceID, conversationID)
	if err != nil {
		return false, err
	}
	switch {
	case !found:
		return false, ErrNotFound
	case row.deleted:
		return false, ErrDeleted
	case row.kind != "channel" || !row.isPrivate:
		return false, ErrNotFound
	}
	// 招待する人が、今も入っているか（鍵を取ったあとの、正しい確かめ）。
	if member, err := isConversationMember(ctx, tx, inviterID, conversationID); err != nil {
		return false, err
	} else if !member {
		return false, ErrNotFound
	}
	// 相手のことを答えるのは、招待する人が招待できると分かったあと
	// （よその人に、誰がメンバーかを教えない）。
	if !activeByUser[targetID] {
		return false, ErrTargetNotMember
	}

	inserted, err := addMember(ctx, tx, conversationID, targetID, row.lastSeq)
	if err != nil {
		return false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("招待を確定できません: %w", err)
	}
	return !inserted, nil
}

// Members は、チャンネルに入っている人と、招待できる人を返す。
// 読める人（パブリックはワークスペースのメンバー全員、プライベートは入っている人）だけが見られる。
// 読めなければ ErrNotFound、削除されていれば ErrDeleted。
func (s *Service) Members(ctx context.Context, userID, workspaceID, conversationID int64) (MemberList, error) {
	// 「読めるか」の確かめと、一覧の読み込みを、同じ瞬間の DB の中身で行う。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return MemberList{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	access, err := AccessOf(ctx, tx, userID, workspaceID, conversationID)
	if err != nil {
		return MemberList{}, err
	}
	switch access {
	case AccessNone:
		return MemberList{}, ErrNotFound
	case AccessDeleted:
		return MemberList{}, ErrDeleted
	}
	var isChannel, isPrivate bool
	if err := tx.QueryRow(ctx,
		`SELECT kind = 'channel', is_private FROM conversations WHERE id = $1`,
		conversationID).Scan(&isChannel, &isPrivate); err != nil {
		return MemberList{}, fmt.Errorf("会話を読めません: %w", err)
	}

	// 入っている人。ワークスペースのメンバーである人だけ（やめた・キックされた人の行は、チャンネルからは消してある）。
	list := MemberList{Members: []Person{}, Candidates: []Person{}}
	list.Members, err = queryPeople(ctx, tx,
		`SELECT u.id, u.login_id, u.display_name
		   FROM conversation_members cm
		   JOIN users u ON u.id = cm.user_id
		   JOIN workspace_members wm ON wm.workspace_id = $1 AND wm.user_id = cm.user_id AND wm.status = 'active'
		  WHERE cm.conversation_id = $2
		  ORDER BY u.display_name, u.id`,
		workspaceID, conversationID)
	if err != nil {
		return MemberList{}, err
	}
	// 招待できる人。プライベートチャンネルで、見ている人が入っているときだけ。
	if isChannel && isPrivate && access == AccessMember {
		list.Candidates, err = queryPeople(ctx, tx,
			`SELECT u.id, u.login_id, u.display_name
			   FROM workspace_members wm
			   JOIN users u ON u.id = wm.user_id
			  WHERE wm.workspace_id = $1 AND wm.status = 'active'
			    AND NOT EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = $2 AND cm.user_id = wm.user_id)
			  ORDER BY u.display_name, u.id`,
			workspaceID, conversationID)
		if err != nil {
			return MemberList{}, err
		}
	}
	// 読むだけなので、確定するものはない。まとまりを閉じる。
	if err := tx.Commit(ctx); err != nil {
		return MemberList{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	return list, nil
}

func queryPeople(ctx context.Context, q querier, sql string, args ...any) ([]Person, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("人の一覧を読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Person, error) {
		var p Person
		err := row.Scan(&p.ID, &p.LoginID, &p.DisplayName)
		return p, err
	})
	if err != nil {
		return nil, fmt.Errorf("人の一覧を読めません: %w", err)
	}
	if list == nil {
		list = []Person{}
	}
	return list, nil
}

// Audience は、そのチャンネルの一覧・人数が変わったことを知らせる相手を返す（機能定義書の 2.1 の channels）。
// パブリックなら、ワークスペースのメンバー全員。プライベートなら、入っている人とオーナー。
// 会話がない・削除されているときは、空の一覧を返す。
func (s *Service) Audience(ctx context.Context, workspaceID, conversationID int64) ([]int64, error) {
	return audienceOf(ctx, s.pool, workspaceID, conversationID)
}

func audienceOf(ctx context.Context, q querier, workspaceID, conversationID int64) ([]int64, error) {
	rows, err := q.Query(ctx,
		`SELECT wm.user_id
		   FROM conversations c
		   JOIN workspaces w ON w.id = c.workspace_id
		   JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.status = 'active'
		  WHERE c.id = $2 AND c.workspace_id = $1 AND c.kind = 'channel' AND c.deleted_at IS NULL
		    AND (NOT c.is_private
		         OR wm.user_id = w.owner_id
		         OR EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = wm.user_id))`,
		workspaceID, conversationID)
	if err != nil {
		return nil, fmt.Errorf("知らせる相手を調べられません: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("知らせる相手を調べられません: %w", err)
	}
	return ids, nil
}
