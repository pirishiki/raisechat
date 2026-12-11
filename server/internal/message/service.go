// Package message は、メッセージを送る・読む（機能定義書の F-11）を受け持つ。
package message

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/names"
)

// PageSize は、1 回に読むメッセージの数（F-11：新しい 50 件、さらに古い 50 件ずつ）。
const PageSize = 50

// 本文の上限（F-11・Q-32）。
const (
	// 文字の数（見た目の 1 文字を 1 と数える。C-09）。
	bodyMaxChars = 4000
	// データの大きさ。1 文字に記号を大量に重ねた入力を防ぐ。
	bodyMaxBytes = 64 * 1024
)

// FieldBody は、入力の名前。画面は、この名前でエラーをどの入力の下に出すかを決める。
const FieldBody = "body"

// 画面に出すエラーの文（機能定義書の F-11 が本体）。
const (
	msgBodyEmpty   = "メッセージを入れてください"
	msgBodyTooLong = "メッセージは 4,000 文字までにしてください"
	msgBodyTooBig  = "メッセージのデータが大きすぎます。絵文字や記号を減らしてください"
	msgBodyInvalid = "メッセージに、使えない文字が入っています"
)

// 合言葉（client_key）の形。DB の決まり（messages.client_key の CHECK）と同じ。
var clientKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// ErrNotFound は、会話がない・そのワークスペースの会話でない・入っていないとき。
// どれも分けない（あることを教えない。C-02）。
var ErrNotFound = errors.New("見つかりません")

// ErrDeleted は、チャンネルが削除されているとき（Q-33）。今ワークスペースのメンバーである人にだけ返す。
var ErrDeleted = errors.New("このチャンネルは削除されました")

// ErrNotJoined は、入っていないパブリックチャンネルに送ろうとしたとき（読めるが、書けない。F-22）。
// 入っていないプライベートチャンネルは、あることを教えないので、ErrNotFound のまま（Q-63）。
var ErrNotJoined = errors.New("このチャンネルに入っていません")

// ErrMessageNotFound は、その会話に、その番号のメッセージがないとき（会話は読める）。
var ErrMessageNotFound = errors.New("メッセージが見つかりません")

// ErrMessageDeleted は、メッセージがもう消されているとき（F-13「もうないものへの操作」・Q-98）。
var ErrMessageDeleted = errors.New("このメッセージは削除されました")

// ErrNotAllowed は、そのメッセージを編集・削除できない人のとき（書いた本人でない・オーナーでない。C-03）。
var ErrNotAllowed = errors.New("このメッセージは直せません")

// ErrBadClientKey は、合言葉の形が違うとき。画面のプログラムの間違いで、入力した人には直せない。
var ErrBadClientKey = errors.New("合言葉の形が違います")

// ErrClientKeyMismatch は、同じ人の同じ合言葉が、別の会話か別の本文でもう使われているとき（Q-31）。
// 前のメッセージを返すと、今送った文が黙って捨てられるので、断って画面に知らせる。
var ErrClientKeyMismatch = errors.New("この合言葉は、別の送信でもう使われています")

// ErrPartnerGone は、DM の相手が、もうワークスペースのメンバーでない（やめた・キックされた）とき（F-12。Q-131）。
// 残った人は読めるが、送れない。
var ErrPartnerGone = errors.New("この人はワークスペースにいません")

// ValidationError は、入力が決まりに合わないとき。
type ValidationError struct {
	// Fields は、入力の名前ごとのエラーの文。
	Fields map[string]string
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("入力が決まりに合いません: %v", e.Fields)
}

// Message は、メッセージ 1 つ。
type Message struct {
	ID int64
	// Seq は、会話の中の通し番号（D-04）。並びは、この番号で決める。
	Seq    int64
	UserID int64
	// UserDisplayName は、書いた人の、今の表示名（あとで名前を変えたら、過去のメッセージも新しい名前で出す。F-03）。
	UserDisplayName string
	// UserLoginID は、書いた人のユーザー ID（表示名を押して出す小さい札の「@〇〇」。F-12・Q-126）。
	UserLoginID string
	Body        string
	CreatedAt   time.Time
	// ClientKey は、送ったときの合言葉。画面に返すのは、書いた本人が見るときだけ（Q-40）。
	ClientKey string
	// EditedAt は、編集した日時。編集していなければ nil（画面は、あれば「（編集済み）」と出す）。
	EditedAt *time.Time
	// ChangeSeq は、最後に編集・削除したときの、会話の「変わった回数」の番号。一度も変えていなければ 0（Q-93）。
	// 画面は、編集を始めたときのこの数を「版」として、保存のときに送る（Q-94）。
	ChangeSeq int64
	// Deleted は、消されたメッセージか。変わったものを聞いたとき（Changes）・1 つを聞いたとき（Get）だけ true になりうる
	// （一覧の読み込みは、消されたものを返さない）。消されたものの本文は空。
	Deleted bool
}

// Page は、読んだメッセージのひとまとまり。
type Page struct {
	// Messages は、いつも通し番号の小さい順（古い順）。
	Messages []Message
	// HasOlder は、これより古いメッセージがまだあるか（Latest・Before で意味がある）。
	HasOlder bool
	// HasNewer は、これより新しいメッセージがまだあるか（After で意味がある）。
	HasNewer bool
	// LastChange は、読んだ瞬間の、会話の「変わった回数」の番号（Q-93）。メッセージと同じ瞬間の DB の中身で読む。
	// 画面は、開いたときの読み込みのこの数から先の変化を聞く。
	LastChange int64
	// DMPartner は、DM の相手（開いたときの読み込み＝Latest で、DM のときだけ入る。チャンネルでは nil）。
	// 一覧の列にまだ出ていない DM（相手が始めた空の DM。Q-127）を URL で開いたときに、画面が見出しと入力欄の場所を出すのに使う。
	DMPartner *DMPartner
}

// DMPartner は、DM の相手。Active は、相手が今もワークスペースのメンバーか（F-12）。
type DMPartner struct {
	ID          int64
	LoginID     string
	DisplayName string
	Active      bool
}

// Sent は、送った結果。
type Sent struct {
	Message Message
	// Replayed は、同じ合言葉が前にも届いていて、新しく入れずに前のものを返したとき true。
	Replayed bool
	// DMUsers は、DM に新しく入れたときの 2 人の番号（チャンネル・2 回目の送信では空）。
	// DM の最初のメッセージで、相手の一覧に DM を出す知らせ（Q-132）を送るのに使う。
	DMUsers []int64
}

// Service は、メッセージの処理。
type Service struct {
	pool *pgxpool.Pool
}

// NewService は Service を作る。
func NewService(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool}
}

// CleanBody は、本文を保存する形に直す（F-11）。
// 改行の書き方を 1 つ（LF）にそろえ、前後の空白（改行も含む）を取る。そのほかは、入れたままにする。
func CleanBody(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return strings.TrimSpace(s)
}

// bodyDigest は、本文（直したあと）の指紋（SHA-256）を返す。DB の messages.sent_body_sha256 に入れる形（Q-98）。
func bodyDigest(body string) []byte {
	sum := sha256.Sum256([]byte(body))
	return sum[:]
}

// checkBody は、本文（直したあと）が決まりに合わないときに、その理由の文を返す。合えば空の文字を返す。
func checkBody(body string) string {
	// 壊れた文字（UTF-8 として成り立たないもの）と NUL は、DB に入れられない。
	// 黙って別の文字に置き換えず、断る。
	if !utf8.ValidString(body) || strings.ContainsRune(body, 0) {
		return msgBodyInvalid
	}
	if body == "" {
		return msgBodyEmpty
	}
	if names.CountChars(body) > bodyMaxChars {
		return msgBodyTooLong
	}
	if len(body) > bodyMaxBytes {
		return msgBodyTooBig
	}
	return ""
}

// Send は、会話にメッセージを送る（F-11）。
//
// clientKey は、画面が送信ごとに作る合言葉。同じ人から、同じ合言葉・同じ会話・同じ本文がもう一度届いたら、
// 新しく入れず、前に入れたものを返す（2 回押し・返事が届かなかったあとのやり直しで、2 つできないように。C-04）。
//
// 確かめる順は、合言葉の形 → 本文 → 会話に入っているか。
func (s *Service) Send(ctx context.Context, userID, workspaceID, conversationID int64, rawBody, clientKey string) (Sent, error) {
	if !clientKeyPattern.MatchString(clientKey) {
		return Sent{}, ErrBadClientKey
	}
	// 壊れた文字が入っていると、空白を取る処理が別の文字に置き換えることがある。直す前にも確かめる。
	if !utf8.ValidString(rawBody) {
		return Sent{}, &ValidationError{Fields: map[string]string{FieldBody: msgBodyInvalid}}
	}
	body := CleanBody(rawBody)
	if msg := checkBody(body); msg != "" {
		return Sent{}, &ValidationError{Fields: map[string]string{FieldBody: msg}}
	}

	// 先に、鍵をかけずに「入っているか」を見る。入っていない人（会話の番号を当てただけの、よその人）の送信で、
	// 会話の行に鍵をかけない（かけると、その会話の本当の送信を、そのたびに少し待たせてしまう）。
	// ここは入り口で早く断るためだけのもの。正しい確かめは、下で鍵を取ったあとにもう一度行う。
	if err := canWrite(ctx, s.pool, userID, workspaceID, conversationID); err != nil {
		return Sent{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Sent{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 先に、ワークスペースのメンバーの行に「読んでいる間は変えさせない」鍵（FOR SHARE）をかけて、
	// 今もメンバー（やめていない・キックされていない）かを確かめる（Q-34）。
	// キック・やめる処理は、この行の status を書き換える。鍵があるので、その処理は、この送信が終わるまで待つ。
	// 逆に、キックが先に確定していれば、ここで kicked と読めて断れる。
	// こうしないと、「メンバーだと確かめた直後にキックが確定し、そのあとで送信が確定する」順になり、
	// キックされたあとの発言が入る（DM は会話に入っている行を消さないので、下の確かめだけでは守れない）。
	// 同じ鍵は何人でも同時に持てるので、送信どうしは、ここでは待たない。
	// 鍵の順は、いつも「メンバーの行 → 会話の行」（逆の順で取る処理があると、待ち合って止まる）。
	//
	// DM では、相手の行にも同じ鍵をかけて、相手も今メンバーかを確かめる（F-12・Q-131）。
	// 相手のキック・やめるも、相手の行を書き換えるので、この送信と順に並ぶ（キックのあとの DM が入らない）。
	// 2 行の鍵は、人の番号の小さい順に取る（同じ 2 人が同時に送り合っても、取る順が同じなので待ち合わない）。
	// DM の 2 人（dm_user_a・dm_user_b）は、作ったあと変わらないので、鍵なしで読んでよい。
	partnerID, err := dmPartner(ctx, tx, userID, workspaceID, conversationID)
	if err != nil {
		return Sent{}, err
	}
	ids := []int64{userID}
	if partnerID != 0 {
		ids = append(ids, partnerID)
	}
	rows, err := tx.Query(ctx,
		`SELECT user_id FROM workspace_members
		  WHERE workspace_id = $1 AND user_id = ANY($2) AND status = 'active'
		  ORDER BY user_id
		    FOR SHARE`,
		workspaceID, ids)
	if err != nil {
		return Sent{}, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
	}
	activeIDs, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return Sent{}, fmt.Errorf("メンバーかどうかを確かめられません: %w", err)
	}
	if !slices.Contains(activeIDs, userID) {
		return Sent{}, ErrNotFound
	}
	if partnerID != 0 && !slices.Contains(activeIDs, partnerID) {
		// 同じ合言葉の送信が、相手がいなくなる前にもう入っていたなら、断らずに前のものを返す
		// （返事が届かずに送り直したとき、入っているのに「送れませんでした」と出して、文を書きかけに戻さない。C-04）。
		var exists bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM messages WHERE user_id = $1 AND client_key = $2)`,
			userID, clientKey).Scan(&exists); err != nil {
			return Sent{}, fmt.Errorf("前の送信を確かめられません: %w", err)
		}
		if !exists {
			return Sent{}, ErrPartnerGone
		}
		if err := tx.Rollback(ctx); err != nil {
			return Sent{}, fmt.Errorf("送信を取り消せません: %w", err)
		}
		return s.replay(ctx, userID, conversationID, body, clientKey)
	}

	// 会話の通し番号を 1 進める。この UPDATE は、会話の行に鍵をかける。
	// 同じ会話へのほかの送信は、このまとまりが終わるまで、ここで待つ。だから、
	//   - 番号の順と、書き込みが終わった順が、いつも同じになる（D-04。あとの番号が先に見えることがない）。
	//   - 下の「入っているか」の確かめは、鍵を取ったあとに行える（会話から外す処理も、同じ行に鍵をかける。C-08）。
	// 途中で断るとき・2 回目の送信だったときは、まとまりごと取り消すので、番号は進まない。
	// 削除されたチャンネルの番号は、進めない（deleted_at IS NULL）。削除の処理も同じ行に鍵をかけるので、
	// 削除が先に確定していれば、ここで 1 行も当たらない（待ったあとで、条件をもう一度確かめる）。
	var seq int64
	err = tx.QueryRow(ctx,
		`UPDATE conversations SET last_seq = last_seq + 1
		  WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
		  RETURNING last_seq`,
		conversationID, workspaceID).Scan(&seq)
	if errors.Is(err, pgx.ErrNoRows) {
		// ない番号か、削除されたチャンネル。どちらかは、下の確かめが決める
		// （削除されたチャンネルなら「削除されました」、そのほかは「見つかりません」）。
		if err := canWrite(ctx, tx, userID, workspaceID, conversationID); err != nil {
			return Sent{}, err
		}
		return Sent{}, ErrNotFound
	}
	if err != nil {
		return Sent{}, fmt.Errorf("会話の通し番号を進められません: %w", err)
	}

	// 鍵を取ったあとの、正しい確かめ（抜ける・削除の処理も、同じ会話の行に鍵をかける）。
	if err := canWrite(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return Sent{}, err
	}

	// 同じ人の同じ合言葉がもうあれば、何も入れない（DO NOTHING）。そのときは 1 行も返らない。
	// 先に「あるか」を調べる作りにすると、同じ送信が別々の会話宛てに同時に届いたときに、2 つとも「ない」と見てしまう。
	// DB の重なり禁止に任せると、あとから届いたほうは、先のものが入り終わる（か、取り消される）のをここで待つ。
	msg := Message{Seq: seq, UserID: userID, Body: body, ClientKey: clientKey}
	err = tx.QueryRow(ctx,
		`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256)
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT (user_id, client_key) DO NOTHING
		 RETURNING id, created_at`,
		conversationID, seq, userID, body, clientKey, bodyDigest(body)).Scan(&msg.ID, &msg.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		// 前に届いた送信で、もう入っている。進めた通し番号を取り消してから、前のものを読む。
		if err := tx.Rollback(ctx); err != nil {
			return Sent{}, fmt.Errorf("送信を取り消せません: %w", err)
		}
		return s.replay(ctx, userID, conversationID, body, clientKey)
	}
	if err != nil {
		return Sent{}, fmt.Errorf("メッセージを入れられません: %w", err)
	}

	if err := tx.QueryRow(ctx, `SELECT display_name, login_id FROM users WHERE id = $1`, userID).Scan(&msg.UserDisplayName, &msg.UserLoginID); err != nil {
		return Sent{}, fmt.Errorf("書いた人の名前を読めません: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Sent{}, fmt.Errorf("メッセージを確定できません: %w", err)
	}
	sent := Sent{Message: msg}
	if partnerID != 0 {
		sent.DMUsers = []int64{userID, partnerID}
	}
	return sent, nil
}

// dmPartner は、その会話が DM で、userID がその 2 人のうちの 1 人なら、もう 1 人の番号を返す。
// チャンネル・ない番号・2 人に入っていない人なら 0（入れるかどうかは、このあとの確かめが決める）。
func dmPartner(ctx context.Context, tx pgx.Tx, userID, workspaceID, conversationID int64) (int64, error) {
	var a, b *int64
	err := tx.QueryRow(ctx,
		`SELECT dm_user_a, dm_user_b FROM conversations WHERE id = $1 AND workspace_id = $2 AND kind = 'dm'`,
		conversationID, workspaceID).Scan(&a, &b)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("DM の相手を読めません: %w", err)
	}
	switch {
	case a != nil && b != nil && *a == userID:
		return *b, nil
	case a != nil && b != nil && *b == userID:
		return *a, nil
	default:
		return 0, nil
	}
}

// replay は、同じ合言葉で前に入れたメッセージを読んで返す。
// 会話か本文が今回の送信と違うときは、ErrClientKeyMismatch を返す（Q-31）。
// 呼ぶ前に、今回の会話に入っていることは確かめてある。
func (s *Service) replay(ctx context.Context, userID, conversationID int64, body, clientKey string) (Sent, error) {
	sent := Sent{Replayed: true}
	sent.Message.ClientKey = clientKey
	var prevConversationID int64
	var sentDigest []byte
	err := s.pool.QueryRow(ctx,
		`SELECT m.id, m.seq, m.user_id, u.display_name, u.login_id, m.body, m.created_at, m.edited_at, m.change_seq,
		        m.deleted_at IS NOT NULL, m.conversation_id, m.sent_body_sha256
		   FROM messages m
		   JOIN users u ON u.id = m.user_id
		  WHERE m.user_id = $1 AND m.client_key = $2`,
		userID, clientKey).Scan(
		&sent.Message.ID, &sent.Message.Seq, &sent.Message.UserID, &sent.Message.UserDisplayName, &sent.Message.UserLoginID,
		&sent.Message.Body, &sent.Message.CreatedAt, &sent.Message.EditedAt, &sent.Message.ChangeSeq,
		&sent.Message.Deleted, &prevConversationID, &sentDigest)
	if errors.Is(err, pgx.ErrNoRows) {
		// 重なりで入らなかったのに、読むと無い（間に会話ごと消された）。前のものは返せない。
		return Sent{}, ErrClientKeyMismatch
	}
	if err != nil {
		return Sent{}, fmt.Errorf("前に入れたメッセージを読めません: %w", err)
	}
	// 比べるのは、今の本文ではなく、最初に送ったときの本文の指紋（Q-98）。
	// 今の本文と比べると、返事が届かないうちにほかのタブで編集されたとき、同じ送信なのに「違う」と断ってしまい、
	// 画面が文を入力欄に戻して、同じ文がもう 1 つ送られる。
	if prevConversationID != conversationID || !bytes.Equal(sentDigest, bodyDigest(body)) {
		return Sent{}, ErrClientKeyMismatch
	}
	// 同じ送信だが、もう消されている。消したものを、送れたことにしない（入れ直しもしない）。
	if sent.Message.Deleted {
		return Sent{}, ErrMessageDeleted
	}
	return sent, nil
}

// querier は、DB に聞けるもの（つなぎの集まりでも、まとまりの中でも使えるように）。
type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// canWrite は、その人が、その会話に書けるかを確かめる。書けるときは nil を返す。
// 決まりは、チャンネルの側（channel.AccessOf）と同じ 1 つ：
//   - 会話に入っている → 書ける
//   - 入っていないパブリックチャンネル → ErrNotJoined（読めるが、書けない）
//   - 削除されたチャンネル → ErrDeleted
//   - そのほか（ない・ほかのワークスペース・入っていないプライベート・メンバーでない）→ ErrNotFound
func canWrite(ctx context.Context, q querier, userID, workspaceID, conversationID int64) error {
	access, err := channel.AccessOf(ctx, q, userID, workspaceID, conversationID)
	if err != nil {
		return err
	}
	switch access {
	case channel.AccessMember:
		return nil
	case channel.AccessReader:
		return ErrNotJoined
	case channel.AccessDeleted:
		return ErrDeleted
	default:
		return ErrNotFound
	}
}

// canRead は、その人が、その会話を読めるかを確かめる。読めるときは nil を返す。
// 書けるかとの違いは、入っていないパブリックチャンネルも読めること（F-22）。
func canRead(ctx context.Context, q querier, userID, workspaceID, conversationID int64) error {
	err := canWrite(ctx, q, userID, workspaceID, conversationID)
	if errors.Is(err, ErrNotJoined) {
		return nil
	}
	return err
}

// Readers は、その会話を読める人の番号を返す（機能定義書の 2.1「知らせる相手」）。
// パブリックチャンネルは、ワークスペースのメンバー（やめていない・キックされていない）全員
// （入っていなくて、のぞいている人にも届ける。Q-62）。そのほかは、会話に入っているメンバー。canRead と同じ決まり。
// 会話がない・削除されているときは、空の一覧を返す。
func (s *Service) Readers(ctx context.Context, conversationID int64) ([]int64, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT wm.user_id
		   FROM conversations c
		   JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.status = 'active'
		  WHERE c.id = $1 AND c.deleted_at IS NULL
		    AND ((c.kind = 'channel' AND NOT c.is_private)
		         OR EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = wm.user_id))`,
		conversationID)
	if err != nil {
		return nil, fmt.Errorf("会話を読める人を調べられません: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("会話を読める人を調べられません: %w", err)
	}
	return ids, nil
}

// Latest は、会話の新しい 50 件を、古い順に返す（F-11：開いたとき）。
func (s *Service) Latest(ctx context.Context, userID, workspaceID, conversationID int64) (Page, error) {
	return s.read(ctx, userID, workspaceID, conversationID, readLatest, 0)
}

// Before は、通し番号 seq より古いもののうち、新しい 50 件を、古い順に返す（F-11：上にスクロールしたとき）。
func (s *Service) Before(ctx context.Context, userID, workspaceID, conversationID, seq int64) (Page, error) {
	return s.read(ctx, userID, workspaceID, conversationID, readBefore, seq)
}

// After は、通し番号 seq より新しいもののうち、古い 50 件を、古い順に返す（新しい分の取り直し）。
// HasNewer が true なら、まだ先がある。返った一番新しい番号から、もう一度聞く。
func (s *Service) After(ctx context.Context, userID, workspaceID, conversationID, seq int64) (Page, error) {
	return s.read(ctx, userID, workspaceID, conversationID, readAfter, seq)
}

type readKind int

const (
	readLatest readKind = iota
	readBefore
	readAfter
)

// 読むときの SQL。出すのは、本流の、消されていないメッセージだけ
// （スレッドの返信はかたまり 8。消したメッセージは、返信ができるまでは、いつも出さない。F-13）。
// 1 件多く読んで、「まだ先があるか」を知る。
const (
	selectMessages = `SELECT m.id, m.seq, m.user_id, u.display_name, u.login_id, m.body, m.created_at, m.client_key,
	                         m.edited_at, m.change_seq
	                    FROM messages m
	                    JOIN users u ON u.id = m.user_id
	                   WHERE m.conversation_id = $1 AND m.parent_id IS NULL AND m.deleted_at IS NULL`
	sqlLatest = selectMessages + ` ORDER BY m.seq DESC LIMIT $2`
	sqlBefore = selectMessages + ` AND m.seq < $3 ORDER BY m.seq DESC LIMIT $2`
	sqlAfter  = selectMessages + ` AND m.seq > $3 ORDER BY m.seq ASC LIMIT $2`
)

func (s *Service) read(ctx context.Context, userID, workspaceID, conversationID int64, kind readKind, seq int64) (Page, error) {
	// 「入っているか」の確かめと、メッセージの読み込みを、同じ瞬間の DB の中身で行う。
	// 別々に読むと、間に外されたときに、外されたあとのメッセージまで返すことがある。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Page{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := canRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return Page{}, err
	}

	var rows pgx.Rows
	switch kind {
	case readLatest:
		rows, err = tx.Query(ctx, sqlLatest, conversationID, PageSize+1)
	case readBefore:
		rows, err = tx.Query(ctx, sqlBefore, conversationID, PageSize+1, seq)
	default:
		rows, err = tx.Query(ctx, sqlAfter, conversationID, PageSize+1, seq)
	}
	if err != nil {
		return Page{}, fmt.Errorf("メッセージを読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Message, error) {
		var m Message
		err := row.Scan(&m.ID, &m.Seq, &m.UserID, &m.UserDisplayName, &m.UserLoginID, &m.Body, &m.CreatedAt, &m.ClientKey,
			&m.EditedAt, &m.ChangeSeq)
		return m, err
	})
	if err != nil {
		return Page{}, fmt.Errorf("メッセージを読めません: %w", err)
	}
	// 同じ瞬間の DB の中身で、会話の「変わった回数」の番号を読む（Q-93）。
	// 画面は、この数より後の変化を聞けば、ここで読んだメッセージを最新に保てる。
	var lastChange int64
	if err := tx.QueryRow(ctx, `SELECT last_change FROM conversations WHERE id = $1`, conversationID).Scan(&lastChange); err != nil {
		return Page{}, fmt.Errorf("会話の変わった回数を読めません: %w", err)
	}
	// 開いたときの読み込みでは、DM なら相手も読む（同じ瞬間の DB の中身で）。
	var partner *DMPartner
	if kind == readLatest {
		var p DMPartner
		err := tx.QueryRow(ctx,
			`SELECT u.id, u.login_id, u.display_name, COALESCE(wm.status = 'active', false)
			   FROM conversations c
			   JOIN users u ON u.id = CASE WHEN c.dm_user_a = $1 THEN c.dm_user_b ELSE c.dm_user_a END
			   LEFT JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
			  WHERE c.id = $2 AND c.kind = 'dm' AND $1 IN (c.dm_user_a, c.dm_user_b)`,
			userID, conversationID).Scan(&p.ID, &p.LoginID, &p.DisplayName, &p.Active)
		switch {
		case err == nil:
			partner = &p
		case !errors.Is(err, pgx.ErrNoRows):
			return Page{}, fmt.Errorf("DM の相手を読めません: %w", err)
		}
	}
	// 読むだけなので、確定するものはない。まとまりを閉じる。
	if err := tx.Commit(ctx); err != nil {
		return Page{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}

	// 1 件多く読めたら、まだ先がある。多い 1 件は、返さない
	// （どの読み方でも、多い 1 件は並びの最後にある：新しい順なら「一番古い」、古い順なら「一番新しい」）。
	page := Page{Messages: list, LastChange: lastChange, DMPartner: partner}
	more := len(list) > PageSize
	if more {
		page.Messages = list[:PageSize]
	}
	if kind == readAfter {
		page.HasNewer = more
	} else {
		page.HasOlder = more
		// 新しい順に読んだので、古い順に並べ直す。
		slices.Reverse(page.Messages)
	}
	if page.Messages == nil {
		page.Messages = []Message{}
	}
	return page, nil
}
