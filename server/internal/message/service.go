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
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/names"
	"github.com/pirishiki/raisechat/server/internal/storage"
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

// ErrParentNotFound は、返信先（親）が、その会話にないとき（F-14「返信先が見つからない」）。
var ErrParentNotFound = errors.New("返信先のメッセージが見つかりません")

// ErrParentIsReply は、返信先が返信のとき（返信への返信は作れない。F-14「段の数」・Q-115）。
var ErrParentIsReply = errors.New("このメッセージには返信できません")

// ErrParentDeleted は、返信先が消されていて、消されていない返信も残っていないとき（F-14「親が消えたあとの返信」・Q-116）。
var ErrParentDeleted = errors.New("返信先のメッセージは削除されました")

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
	// Deleted は、消されたメッセージか。消されたものの本文は空。
	// 本流の一覧の読み込みでは、消されていない返信が残っている親だけが、Deleted が true で入る（F-14「親が削除済み」）。
	Deleted bool
	// ParentID は、スレッドの親の番号。本流のメッセージは 0（F-14）。
	ParentID int64
	// ReplyCount は、消されていない返信の数（本流のメッセージだけ。返信は 0）。親の行に書いておかず、読むたびに数える（Q-113）。
	ReplyCount int
	// LastReplyAt は、消されていない返信のうち、一番新しいものの書いた時刻。返信がなければ nil。
	LastReplyAt *time.Time
	// Reactions は、付いた絵文字（最初に付けられた順。F-17・Q-145）。読んだ人ごとに Mine が変わる。
	// 読み方の処理（attachReactions）を通したものは、ないときも空の並び（nil ではない）。
	Reactions []Reaction
	// Attachments は、付いた画像・動画（付けた順。F-16）。読み方の処理（attachAttachments）を通したものは、ないときも空の並び。
	Attachments []Attachment
	// Mentions は、宛先の人（F-18。番号の順）。attachDetails を通したものは、ないときも空の並び。
	Mentions []MentionUser
	// MentionsChannel は、@channel を使ったか（A-04。チャンネルの本流のメッセージだけ）。
	MentionsChannel bool
	// ReplyMentionsMe は、消されていない返信に、見ている人宛てのメンションがあるか（本流のメッセージだけ。Q-167）。
	ReplyMentionsMe bool
}

// ThreadPage は、スレッドを読んだひとまとまり（F-14）。
type ThreadPage struct {
	// Parent は、親のメッセージ。消されていれば Deleted が true で、本文は空。
	// 消されて返信も残っていない親は、失敗にせず、ReplyCount が 0・Messages が空で返す（画面は「削除されました」と出す。Q-116）。
	Parent Message
	// Page は、返信（いつも古い順）。HasOlder・HasNewer・LastChange は、本流の読み込みと同じ意味。
	Page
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
	// LastSeq は、読んだ瞬間の、会話の一番新しい通し番号（返信も入る）。メッセージと同じ瞬間の DB の中身で読む。
	// 画面は、これを「この読み込みで出し終えた」番号として、既読にする範囲を決めるのに使う（Q-153）。
	LastSeq int64
	// ReadSeq は、本流を開いたときの読み込み（Latest）でだけ入る、読んだ瞬間の自分の「どこまで読んだか」（Q-159）。
	// 会話に入っていない（行がない）ときと、ほかの読み方では nil。
	ReadSeq *int64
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
	// Change は、返信を送ったときに進めた、会話の「変わった回数」の番号（知らせ message_changed に付ける。Q-114）。
	// 2 回目の送信（Replayed）では、今の会話の番号。本流のメッセージを送ったときは 0（知らせは message）。
	Change int64
	// DMUsers は、DM に新しく入れたときの 2 人の番号（チャンネル・2 回目の送信では空）。
	// DM の最初のメッセージで、相手の一覧に DM を出す知らせ（Q-132）を送るのに使う。
	DMUsers []int64
	// Notify は、ブラウザの通知の相手（F-42。Q-165）。2 回目の送信（Replayed）では空（もう知らせてある）。
	Notify Notify
}

// Service は、メッセージの処理。
type Service struct {
	pool *pgxpool.Pool
	// store は、添付のファイルの置き場（F-16）。SetStore で決める。
	store storage.Store
	// fileCleanupEvery・unsentCleanupEvery は、片づけのループの刻み（RunCleanupLoop）。
	// テストだけが変える（要件定義書の Q-277）：刻みがテストの見切り（testwait）と同じくらいだと、
	// 「起動してすぐに 1 回動く」を消しても、刻みの 1 回で片づいてテストが通ってしまうため。
	fileCleanupEvery   time.Duration
	unsentCleanupEvery time.Duration
}

// NewService は Service を作る。
func NewService(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool, fileCleanupEvery: fileCleanupInterval, unsentCleanupEvery: unsentCleanupInterval}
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
	return s.send(ctx, userID, workspaceID, conversationID, 0, rawBody, clientKey, MentionInput{}, nil)
}

// SendWith は、Send に、画面が見つけたメンションの宛先（Q-168）を付けて送る。
func (s *Service) SendWith(ctx context.Context, userID, workspaceID, conversationID int64, rawBody, clientKey string, mentions MentionInput) (Sent, error) {
	return s.send(ctx, userID, workspaceID, conversationID, 0, rawBody, clientKey, mentions, nil)
}

// ReplyWith は、Reply に、画面が見つけたメンションの宛先（Q-168）を付けて送る。
func (s *Service) ReplyWith(ctx context.Context, userID, workspaceID, conversationID, parentID int64, rawBody, clientKey string, mentions MentionInput) (Sent, error) {
	if parentID <= 0 {
		return Sent{}, ErrParentNotFound
	}
	return s.send(ctx, userID, workspaceID, conversationID, parentID, rawBody, clientKey, mentions, nil)
}

// SendWithAttachments は、添付つきで送る（F-16）。parentID が 0 なら本流（SendWith と同じ）、1 以上なら返信（ReplyWith と同じ）。
// attachmentIDs は、アップロードした添付の番号（10 個まで）。添付があれば、本文は空でもよい。メンションの宛先も一緒に受ける。
// 使えない添付が 1 つでもあれば、*AttachmentsUnavailableError で断る（メッセージは入らない）。
func (s *Service) SendWithAttachments(ctx context.Context, userID, workspaceID, conversationID, parentID int64, rawBody, clientKey string,
	attachmentIDs []int64, mentions MentionInput) (Sent, error) {
	if parentID < 0 {
		return Sent{}, ErrParentNotFound
	}
	return s.send(ctx, userID, workspaceID, conversationID, parentID, rawBody, clientKey, mentions, attachmentIDs)
}

// Reply は、スレッドに返信を送る（F-14）。決まりは Send と同じで、そのあと、会話の行の鍵の中で返信先を確かめる：
//   - その会話にない → ErrParentNotFound
//   - 返信（返信への返信）→ ErrParentIsReply
//   - 消されていて、消されていない返信も残っていない → ErrParentDeleted（Q-116）
//
// 同じ合言葉の 2 回目は、会話・本文・返信先が同じときだけ前の返信を返す（返信先だけ違っても ErrClientKeyMismatch。Q-122）。
// 返信を入れたら、会話の「変わった回数」を 1 進め、親の版（change_seq）をその数にする（親の「返信 n 件」が変わったことを、
// 変わったものの読み込みで届けるため。Q-114）。
func (s *Service) Reply(ctx context.Context, userID, workspaceID, conversationID, parentID int64, rawBody, clientKey string) (Sent, error) {
	if parentID <= 0 {
		// 画面からは来ない番号。ない番号と同じ扱いにする。
		return Sent{}, ErrParentNotFound
	}
	return s.send(ctx, userID, workspaceID, conversationID, parentID, rawBody, clientKey, MentionInput{}, nil)
}

// checkBodyWith は、本文の決まり（checkBody）に、添付の決まりを足したもの：添付があれば、本文は空でもよい（F-11「本文」・F-16）。
func checkBodyWith(body string, attachments int) string {
	msg := checkBody(body)
	if msg == msgBodyEmpty && attachments > 0 {
		return ""
	}
	return msg
}

// send は、送る関数すべての中身。parentID が 0 なら本流、1 以上なら返信。
// mentions は画面が見つけた宛先（Q-168）、attachmentIDs は付ける添付（F-16。nil なら添付なし）。
func (s *Service) send(ctx context.Context, userID, workspaceID, conversationID, parentID int64, rawBody, clientKey string,
	mentions MentionInput, attachmentIDs []int64) (Sent, error) {
	if !clientKeyPattern.MatchString(clientKey) {
		return Sent{}, ErrBadClientKey
	}
	attIDs, err := normalizeAttachmentIDs(attachmentIDs)
	if err != nil {
		return Sent{}, err
	}
	// 壊れた文字が入っていると、空白を取る処理が別の文字に置き換えることがある。直す前にも確かめる。
	if !utf8.ValidString(rawBody) {
		return Sent{}, &ValidationError{Fields: map[string]string{FieldBody: msgBodyInvalid}}
	}
	body := CleanBody(rawBody)
	if msg := checkBodyWith(body, len(attIDs)); msg != "" {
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
	defer func() { _ = db.Rollback(ctx, tx) }()

	// 会話の行の鍵を取る前に、鍵が守っていないものを読んでおく（鍵を持つ間の往復を減らす。DB 設計書の「鍵を持つ間の往復」・Q-390）。
	//   - 書いた人の名前・ID（返事に入れる）。名前の変更は会話の行の鍵を取らないので、鍵の中で読んでも守りは同じ。
	//     送っている間に名前が変わると、返事の名前は古い（profile の知らせで直る）
	//   - DM の 2 人（dm_user_a・dm_user_b）。作ったあと変わらないので、鍵なしで読んでよい
	var msgName, msgLoginID string
	partnerID, err := senderAndPartner(ctx, tx, userID, workspaceID, conversationID, &msgName, &msgLoginID)
	if err != nil {
		return Sent{}, err
	}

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
	ids := []int64{userID}
	if partnerID != 0 {
		ids = append(ids, partnerID)
	}
	activeIDs, err := membership.ActiveAmong(ctx, tx, workspaceID, ids, membership.ForShare)
	if err != nil {
		return Sent{}, err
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
		if err := db.Rollback(ctx, tx); err != nil {
			return Sent{}, fmt.Errorf("送信を取り消せません: %w", err)
		}
		return s.replay(ctx, userID, conversationID, parentID, body, clientKey, attIDs)
	}

	// 会話の通し番号を 1 進める。この UPDATE は、会話の行に鍵をかける。
	// 同じ会話へのほかの送信は、このまとまりが終わるまで、ここで待つ。だから、
	//   - 番号の順と、書き込みが終わった順が、いつも同じになる（D-04。あとの番号が先に見えることがない）。
	//   - 下の「入っているか」の確かめは、鍵を取ったあとに行える（会話から外す処理も、同じ行に鍵をかける。C-08）。
	// 途中で断るとき・2 回目の送信だったときは、まとまりごと取り消すので、番号は進まない。
	// 削除されたチャンネルの番号は、進めない（deleted_at IS NULL）。削除の処理も同じ行に鍵をかけるので、
	// 削除が先に確定していれば、ここで 1 行も当たらない（待ったあとで、条件をもう一度確かめる）。
	// 返信なら、親の「返信 n 件」が変わるので、会話の「変わった回数」も同じ文で 1 進める（Q-114。前は別の文だった）。
	//
	// 注意：この文の条件に「会話に入っているか」を足してはいけない（DB 設計書の「送信と、チャンネルから抜ける・外すが同時」）。
	// DB（READ COMMITTED）は、1 つの文の中のほかの表を、その文を始めた瞬間の中身で読む。この文が鍵を待つ間に
	// 抜けるが確定しても、待つ前の「まだ入っている」を読んでしまい、抜けた人の発言が入る。
	// 確かめは、鍵を取ったあとに始める別の文（下の INSERT）に入れる。
	changeStep := 0
	if parentID != 0 {
		changeStep = 1
	}
	var seq, change int64
	var kind string
	var channelName *string
	err = tx.QueryRow(ctx,
		`UPDATE conversations SET last_seq = last_seq + 1, last_change = last_change + $3
		  WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
		  RETURNING last_seq, last_change, kind, name`,
		conversationID, workspaceID, changeStep).Scan(&seq, &change, &kind, &channelName)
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
	if parentID == 0 {
		// 本流のメッセージでは、変わった回数は進めていない（返事・知らせに付けない）。
		change = 0
	}

	// 宛先を決める（Q-168）。会話の行の鍵の中なので、抜ける・招待と順に並ぶ（確かめたあとに抜けた人を宛先にしない）。
	// 名前で呼んだ人がいないときは、DB に聞かない。
	mentionUsers, mentionsChannel, err := resolveMentions(ctx, tx, workspaceID, conversationID, kind, parentID, body, mentions)
	if err != nil {
		return Sent{}, err
	}

	// メッセージを入れる。入れるのは「今、会話に入っている」ときだけ（鍵を取ったあとの正しい確かめ。C-08・Q-390）。
	// この文は鍵を取ったあとに始めるので、鍵を待つ間に確定した「抜ける・外す」のあとの中身を読む。
	// メンバーの行（キック・やめる）は上で鍵をかけて確かめ、削除は上の UPDATE の条件で確かめてある。
	//
	// 同じ人の同じ合言葉がもうあれば、何も入れない（DO NOTHING）。
	// 先に「あるか」を調べる作りにすると、同じ送信が別々の会話宛てに同時に届いたときに、2 つとも「ない」と見てしまう。
	// DB の重なり禁止に任せると、あとから届いたほうは、先のものが入り終わる（か、取り消される）のをここで待つ。
	// どちらの理由でも 1 行も返らないので、そのときは下で分ける。
	//
	// 返信なら、返信先の確かめ（F-14）と、親の版を進める（Q-114）のも、同じ 1 つの文で行う（L-65・Q-397。前は 3 つの文で、
	// 会話の行の鍵を持ったまま DB と 3 往復していた）。会話の行の鍵を持っているので、親の削除・返信の削除（どちらも同じ鍵を取る）とは
	// 1 つずつ順に決まる（DB 設計書の「返信と親の削除が同時」）。確かめたあとに親が消されて、返信が迷子になることはない。
	msg := Message{Seq: seq, UserID: userID, Body: body, ClientKey: clientKey, ParentID: parentID,
		UserDisplayName: msgName, UserLoginID: msgLoginID,
		Reactions: []Reaction{}, Mentions: mentionUsers, MentionsChannel: mentionsChannel}
	var parentErr error
	if parentID == 0 {
		err = tx.QueryRow(ctx,
			`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256, parent_id, sent_attachment_ids, mentions_channel)
			 SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9
			  WHERE EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = $1 AND cm.user_id = $3)
			 ON CONFLICT (user_id, client_key) DO NOTHING
			 RETURNING id, created_at`,
			conversationID, seq, userID, body, clientKey, bodyDigest(body), nil, attIDs, mentionsChannel).Scan(&msg.ID, &msg.CreatedAt)
	} else {
		var id *int64
		var createdAt *time.Time
		var isRoot, parentDeleted, hasLiveReply *bool
		err = tx.QueryRow(ctx, replyInsertSQL,
			conversationID, seq, userID, body, clientKey, bodyDigest(body), parentID, attIDs, mentionsChannel, change).
			Scan(&id, &createdAt, &isRoot, &parentDeleted, &hasLiveReply)
		if err == nil && id == nil {
			// 入らなかった。返信先が使えないなら、その断り（下で、書けるか・2 回目かを先に見る）。
			parentErr = parentCheckErr(isRoot, parentDeleted, hasLiveReply)
			err = pgx.ErrNoRows
		} else if err == nil {
			msg.ID, msg.CreatedAt = *id, *createdAt
		}
	}
	if errors.Is(err, pgx.ErrNoRows) {
		// 入らなかった。「書けない」（抜けた・外された）か「返信先が使えない」か「同じ合言葉の 2 回目」か。
		// 書けないかを先に見る（前は、鍵のあとの確かめが INSERT・返信先の確かめより先だったので、書けないが先。順を変えない）。
		// ここで読む間に、入る・抜けるが割りこむことはない（どちらも、持っている会話の行の鍵を待つ）。
		if werr := canWrite(ctx, tx, userID, workspaceID, conversationID); werr != nil {
			return Sent{}, werr
		}
		if parentErr != nil {
			// 返信先で断る前に、同じ合言葉の 2 回目の送信かを見る。2 回目なら、2 回目の決まり（前の返信を返す・
			// 合言葉の食いちがい・送った返信がもう消されていた＝Q-98）を先に当てる。返信先の断りにすると、
			// 1 回目が届いていたのに、届かなかったように見せてしまう（前の返信は残っている）。
			var used bool
			if qerr := tx.QueryRow(ctx,
				`SELECT EXISTS (SELECT 1 FROM messages WHERE user_id = $1 AND client_key = $2)`,
				userID, clientKey).Scan(&used); qerr != nil {
				return Sent{}, fmt.Errorf("合言葉を確かめられません: %w", qerr)
			}
			if !used {
				return Sent{}, parentErr
			}
		}
		// 書けるのに入らなかった＝前に届いた送信で、もう入っている。進めた通し番号を取り消してから、前のものを読む。
		if err := db.Rollback(ctx, tx); err != nil {
			return Sent{}, fmt.Errorf("送信を取り消せません: %w", err)
		}
		return s.replay(ctx, userID, conversationID, parentID, body, clientKey, attIDs)
	}
	if err != nil {
		return Sent{}, fmt.Errorf("メッセージを入れられません: %w", err)
	}
	// 宛先の行を入れ、ブラウザの通知の相手を決める（F-18「通知する人」・F-42）。
	// 新しいメッセージなので、今ある行は読まない（fresh）。宛先がなければ DB に聞かない。
	targets, _, err := applyMentions(ctx, tx, userID, workspaceID, conversationID, msg.ID, mentionUsers, false, mentionsChannel, true)
	if err != nil {
		return Sent{}, err
	}
	notify := Notify{Kind: kind, Targets: targets}
	if channelName != nil {
		notify.ChannelName = *channelName
	}
	if partnerID != 0 && !slices.ContainsFunc(notify.Targets, func(t NotifyTarget) bool { return t.UserID == partnerID }) {
		// DM は、相手の未読に数えるものだけ知らせる（F-42「ブラウザの通知」。数え方は F-41 と同じ）。
		counted, err := dmCountedForPartner(ctx, tx, parentID, partnerID, msg.Seq)
		if err != nil {
			return Sent{}, err
		}
		if counted {
			notify.Targets = append(notify.Targets, NotifyTarget{UserID: partnerID, Reason: NotifyReasonDM})
		}
	}

	// 添付を付ける（行に鍵をかけて確かめる。使えないものがあれば、まとまりごと取り消す。F-16・Q-186）。
	// 付けた添付は、返事にそのまま入れる（画面は、返事のメッセージで薄いメッセージを置き換える）。添付がなければ空の並び。
	attached, err := claimAttachments(ctx, tx, userID, conversationID, msg.ID, attIDs, attachmentIDs)
	if err != nil {
		return Sent{}, err
	}
	msg.Attachments = attached
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Sent{}, fmt.Errorf("メッセージを確定できません: %w", err)
	}
	sent := Sent{Message: msg, Change: change, Notify: notify}
	if partnerID != 0 {
		sent.DMUsers = []int64{userID, partnerID}
	}
	return sent, nil
}

// nullableID は、番号 0 を DB の空（NULL）に直す。
func nullableID(id int64) *int64 {
	if id == 0 {
		return nil
	}
	return &id
}

// replyInsertSQL は、返信を入れる 1 つの文（L-65・Q-397）。会話の行の鍵の中で呼ぶ。引数は本流の INSERT と同じ $1〜$9 に、
// $10（親の版にする、会話の「変わった回数」）を足したもの。$7 は親の番号。
//
//	p   ：返信先（親）を読む（F-14）。返信を付けられるのは、本流のメッセージで、消されていないか、消されていても消されていない返信が残っているもの（Q-116）
//	ins ：「今、会話に入っている」かつ「親が使える」ときだけ入れる。同じ合言葉がもうあれば何も入れない（本流と同じ）
//	up  ：入ったときだけ、親の版を進める（親の「返信 n 件」が変わったので。Q-114）
//
// 答えは 1 行。入れば id・created_at が入る。入らなければ id は空で、p の 3 つ（親がなければ空）を返す（parentCheckErr で断りを決める）。
// p は文の始めの中身を読むので、入れる返信そのものは「消されていない返信」に入らない（前の、入れる前の確かめと同じ）。
const replyInsertSQL = `WITH p AS (
   SELECT p.parent_id IS NULL AS is_root, p.deleted_at IS NOT NULL AS deleted,
          EXISTS (SELECT 1 FROM messages r WHERE r.parent_id = p.id AND r.deleted_at IS NULL) AS live
     FROM messages p
    WHERE p.id = $7 AND p.conversation_id = $1
 ), ins AS (
   INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256, parent_id, sent_attachment_ids, mentions_channel)
   SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9
    WHERE EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = $1 AND cm.user_id = $3)
      AND EXISTS (SELECT 1 FROM p WHERE p.is_root AND (NOT p.deleted OR p.live))
   ON CONFLICT (user_id, client_key) DO NOTHING
   RETURNING id, created_at
 ), up AS (
   UPDATE messages SET change_seq = $10 WHERE id = $7 AND EXISTS (SELECT 1 FROM ins)
 )
 SELECT ins.id, ins.created_at, p.is_root, p.deleted, p.live
   FROM (SELECT 1) one
   LEFT JOIN ins ON true
   LEFT JOIN p ON true`

// parentCheckErr は、replyInsertSQL の p の答えから、返信先の断りを決める（F-14）。返信を付けられるなら nil。
// isRoot が空なら、親がその会話にない。
func parentCheckErr(isRoot, deleted, hasLiveReply *bool) error {
	if isRoot == nil {
		return ErrParentNotFound
	}
	if !*isRoot {
		return ErrParentIsReply
	}
	// 消されていても、消されていない返信が残っていれば、スレッドは続けられる（Q-116）。
	if *deleted && !*hasLiveReply {
		return ErrParentDeleted
	}
	return nil
}

// dmCountedForPartner は、DM のメッセージが、相手の未読に数えるものか（F-41「数え方」）を返す：
// 本流、相手が書いた親への返信、相手が返信したことのあるスレッドの返信（消した返信も入る）。
// 送るときは、これが「はい」なら相手に「dm」の理由で通知する。編集では、これが「はい」なら、
// 相手にはもう送ったときに通知してあるので、名前を足しても 2 回目は出さない（PR 前のレビューで見つかった）。
//
// 判断は「そのメッセージを送った時点」で行う：相手の返信は、そのメッセージ（通し番号 seq）より前のものだけを見る。
// 編集のときに「今」の状態で見ると、送ったあとに相手が返信したスレッドでは「送ったときに通知した」と
// まちがえて、一度も届いていない通知を黙って落とすため（差分の再レビューで見つかった）。
// 送るときは、会話の行の鍵を持っているので、相手の返信はどれも新しいメッセージより前になる（seq で絞っても同じ）。
func dmCountedForPartner(ctx context.Context, tx pgx.Tx, parentID, partnerID, seq int64) (bool, error) {
	if parentID == 0 {
		return true, nil
	}
	var counted bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND user_id = $2)
		     OR EXISTS (SELECT 1 FROM messages WHERE parent_id = $1 AND user_id = $2 AND seq < $3)`,
		parentID, partnerID, seq).Scan(&counted); err != nil {
		return false, fmt.Errorf("DM の相手が関わっているスレッドかを確かめられません: %w", err)
	}
	return counted, nil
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

// senderAndPartner は、送る人の名前・ID と、DM の相手（dmPartner と同じ決まり）を、1 つの文で読む（Q-390）。
// 会話の行の鍵の前に読むもの（DB 設計書の「鍵を持つ間の往復」）。
func senderAndPartner(ctx context.Context, tx pgx.Tx, userID, workspaceID, conversationID int64, name, loginID *string) (int64, error) {
	var a, b *int64
	err := tx.QueryRow(ctx,
		`SELECT u.display_name, u.login_id, c.dm_user_a, c.dm_user_b
		   FROM users u
		   LEFT JOIN conversations c ON c.id = $2 AND c.workspace_id = $3 AND c.kind = 'dm'
		  WHERE u.id = $1`,
		userID, conversationID, workspaceID).Scan(name, loginID, &a, &b)
	if err != nil {
		return 0, fmt.Errorf("書いた人の名前と DM の相手を読めません: %w", err)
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
// 会話・本文・返信先（親）が今回の送信と違うときは、ErrClientKeyMismatch を返す（Q-31・Q-122）。
// 呼ぶ前に、今回の会話に入っていることは確かめてある。
//
// 返信のときは、知らせ（message_changed）に付ける、今の会話の「変わった回数」の番号も読む（Q-114。2 回目でも知らせる）。
// メッセージと番号は、同じ瞬間の DB の中身で読む（間に消されたのに、消す前の番号を知らせることがないように）。
func (s *Service) replay(ctx context.Context, userID, conversationID, parentID int64, body, clientKey string, attachmentIDs []int64) (Sent, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Sent{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	sent := Sent{Replayed: true}
	var prevConversationID int64
	var sentDigest []byte
	var sentAttachments []int64
	err = tx.QueryRow(ctx,
		`SELECT `+messageColumns+`, m.conversation_id, m.sent_body_sha256, m.sent_attachment_ids
		   `+messageFrom+`
		  WHERE m.user_id = $1 AND m.client_key = $2`,
		userID, clientKey).Scan(append(messageDest(&sent.Message), &prevConversationID, &sentDigest, &sentAttachments)...)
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
	// 返信先だけが違う送信も、別の送信として断る（前の返信を返すと、今送った文が黙って捨てられる。Q-122）。
	// 添付の組も、今の組ではなく、最初に送ったときの組と比べる（編集で足し外ししたあとでも同じ送信と分かる。Q-188）。
	// どちらも小さい順に並べてある。
	// もう消されている。消したときに本文の指紋も消した（Q-370）ので、本文・添付は比べられない。
	// 会話・返信先が同じなら、同じ送信が消されたものとして扱う（送れたことにしない・入れ直しもしない）。
	if sent.Message.Deleted {
		if prevConversationID != conversationID || sent.Message.ParentID != parentID {
			return Sent{}, ErrClientKeyMismatch
		}
		return Sent{}, ErrMessageDeleted
	}
	if prevConversationID != conversationID || sent.Message.ParentID != parentID || !bytes.Equal(sentDigest, bodyDigest(body)) ||
		!slices.Equal(sentAttachments, attachmentIDs) {
		return Sent{}, ErrClientKeyMismatch
	}
	// 2 回目の送信の返事でも、今のリアクションを返す（返事の形で行を置き換える画面が、付いたものを消さないように。F-17）。
	one := []Message{sent.Message}
	if err := attachDetails(ctx, tx, userID, one); err != nil {
		return Sent{}, err
	}
	sent.Message = one[0]
	if parentID != 0 {
		if err := tx.QueryRow(ctx, `SELECT last_change FROM conversations WHERE id = $1`, conversationID).Scan(&sent.Change); err != nil {
			return Sent{}, fmt.Errorf("会話の変わった回数を読めません: %w", err)
		}
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return Sent{}, fmt.Errorf("読み込みを終えられません: %w", err)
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
	return accessWriteErr(access)
}

// accessWriteErr は、会話に何をできるか（channel.Access）を、書けないときのエラーに直す（canWrite の決まり）。
// 入り口の確かめ（entryCheck）も、これで同じ答えにする。
func accessWriteErr(access channel.Access) error {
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
		  WHERE c.id = $1 AND `+channel.ReadableSQL("c", "wm.user_id"),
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

// Around は、通し番号 seq のまわりを、古い順に返す（F-19「そのメッセージへ移る」。Q-214）。
// seq より小さいもの AroundHalf 件と、seq 以上のもの AroundHalf 件。seq のメッセージが消えていても、その場所のまわりを返す。
// HasOlder・HasNewer は、返した範囲の外に、まだ古い・新しいものがあるか。
func (s *Service) Around(ctx context.Context, userID, workspaceID, conversationID, seq int64) (Page, error) {
	return s.read(ctx, userID, workspaceID, conversationID, readAround, seq)
}

// AroundHalf は、まわりを読むときの、片側の件数（Q-214）。2 つ合わせて、ほかの読み方の 1 回分（PageSize）。
const AroundHalf = PageSize / 2

type readKind int

const (
	readLatest readKind = iota
	readBefore
	readAfter
	// readAround は、seq より小さい側と seq 以上の側を、同じまとまりの中で 1 回ずつ読む（Q-214）。
	readAround
	// readFrom は、readAround の「seq 以上」の側だけ（readAfter と違い、seq ちょうども入る）。readSQL の中だけで使う。
	readFrom
)

// メッセージを読むときの列。どの読み方（本流・スレッド・1 つ・変わったもの・2 回目の送信）も、この並びで読む。
// 返信の数と最後の返信の時刻は、親の行に書いておかず、読むたびに消されていない返信から数える（Q-113）。
// 返信の行では、数は 0・時刻は空になる（返信に返信は付かない）。数えるのは、索引 messages_thread_idx の範囲だけ。
const (
	messageColumns = `m.id, m.seq, m.user_id, u.display_name, u.login_id, m.body, m.created_at, m.client_key,
	                  m.edited_at, m.change_seq, m.deleted_at IS NOT NULL, COALESCE(m.parent_id, 0), rc.n, rc.last_at,
	                  m.mentions_channel`
	messageFrom = `FROM messages m
	               JOIN users u ON u.id = m.user_id
	               CROSS JOIN LATERAL (
	                 SELECT count(*)::int AS n, max(r.created_at) AS last_at
	                   FROM messages r
	                  WHERE r.parent_id = m.id AND r.deleted_at IS NULL
	               ) rc`
)

// messageDest は、messageColumns の並びで読み込む先を返す。
func messageDest(m *Message) []any {
	return []any{&m.ID, &m.Seq, &m.UserID, &m.UserDisplayName, &m.UserLoginID, &m.Body, &m.CreatedAt, &m.ClientKey,
		&m.EditedAt, &m.ChangeSeq, &m.Deleted, &m.ParentID, &m.ReplyCount, &m.LastReplyAt, &m.MentionsChannel}
}

// collectMessages は、messageColumns の並びの行を、全部読む。
func collectMessages(rows pgx.Rows) ([]Message, error) {
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Message, error) {
		var m Message
		err := row.Scan(messageDest(&m)...)
		return m, err
	})
}

// readSQL は、本流かスレッドの、どこを読むかに合う SQL と、その値を返す。1 件多く読んで、「まだ先があるか」を知る。
//   - 本流（parentID が 0）：本流の行のうち、消されていないもの。消されていても、消されていない返信が残っていれば入れる
//     （「このメッセージは削除されました」と出して、返信を残す。F-14「親が削除済み」）。返信は入らない。
//   - スレッド：その親の返信のうち、消されていないもの。
//
// limit は、読む件数（返したい件数より 1 多くして、「まだ先があるか」を知る）。
func readSQL(conversationID, parentID int64, kind readKind, seq int64, limit int) (string, []any, error) {
	where := ` WHERE m.conversation_id = $1 AND m.parent_id IS NULL AND (m.deleted_at IS NULL OR rc.n > 0)`
	args := []any{conversationID, limit}
	if parentID != 0 {
		where = ` WHERE m.conversation_id = $1 AND m.parent_id = $3 AND m.deleted_at IS NULL`
		args = append(args, parentID)
	}
	base := `SELECT ` + messageColumns + ` ` + messageFrom + where
	// 通し番号の値は、いつも最後の番号（$3 か $4）。
	seqArg := fmt.Sprintf("$%d", len(args)+1)
	switch kind {
	case readLatest:
		return base + ` ORDER BY m.seq DESC LIMIT $2`, args, nil
	case readBefore:
		return base + ` AND m.seq < ` + seqArg + ` ORDER BY m.seq DESC LIMIT $2`, append(args, seq), nil
	case readFrom:
		return base + ` AND m.seq >= ` + seqArg + ` ORDER BY m.seq ASC LIMIT $2`, append(args, seq), nil
	case readAfter:
		return base + ` AND m.seq > ` + seqArg + ` ORDER BY m.seq ASC LIMIT $2`, append(args, seq), nil
	default:
		// readAround は 2 回に分けて readBefore・readFrom で読むので、ここには来ない。来たら呼ぶ側の誤り
		// （サーバーごと止めず、その呼び出しだけを「サーバーの中の失敗」にする）。
		return "", nil, fmt.Errorf("readSQL: 読み方 %d は、ここでは使えません", kind)
	}
}

// queryMessages は、readSQL で作った SQL を流して、メッセージを全部読む。
func queryMessages(ctx context.Context, tx pgx.Tx, conversationID, parentID int64, kind readKind, seq int64, limit int) ([]Message, error) {
	query, args, err := readSQL(conversationID, parentID, kind, seq, limit)
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("メッセージを読めません: %w", err)
	}
	list, err := collectMessages(rows)
	if err != nil {
		return nil, fmt.Errorf("メッセージを読めません: %w", err)
	}
	return list, nil
}

// readWindow は、readIn の中で、読み方に合う範囲を読む。返す list は、いつも古い順で、多い 1 件は外してある。
// hasOlder・hasNewer は、範囲の外に、まだ古い・新しいものがあるか（読み方ごとに、意味のあるほうだけ入る）。
func readWindow(ctx context.Context, tx pgx.Tx, conversationID, parentID int64, kind readKind, seq int64) (list []Message, hasOlder, hasNewer bool, err error) {
	if kind == readAround {
		// seq より小さい側（新しい順に読む）と、seq 以上の側（古い順に読む）を、同じまとまりの中で読む。
		// 同じ瞬間の DB の中身なので、2 回の間に発言が来ても、前後がずれない（Q-214）。
		older, err := queryMessages(ctx, tx, conversationID, parentID, readBefore, seq, AroundHalf+1)
		if err != nil {
			return nil, false, false, err
		}
		newer, err := queryMessages(ctx, tx, conversationID, parentID, readFrom, seq, AroundHalf+1)
		if err != nil {
			return nil, false, false, err
		}
		// 多い 1 件は、それぞれの並びの最後にある（older は一番古い、newer は一番新しい）。
		if len(older) > AroundHalf {
			older, hasOlder = older[:AroundHalf], true
		}
		if len(newer) > AroundHalf {
			newer, hasNewer = newer[:AroundHalf], true
		}
		slices.Reverse(older)
		return append(older, newer...), hasOlder, hasNewer, nil
	}

	list, err = queryMessages(ctx, tx, conversationID, parentID, kind, seq, PageSize+1)
	if err != nil {
		return nil, false, false, err
	}
	// 1 件多く読めたら、まだ先がある。多い 1 件は、返さない
	// （どの読み方でも、多い 1 件は並びの最後にある：新しい順なら「一番古い」、古い順なら「一番新しい」）。
	more := len(list) > PageSize
	if more {
		list = list[:PageSize]
	}
	if kind == readAfter {
		return list, false, more, nil
	}
	// 新しい順に読んだので、古い順に並べ直す。
	slices.Reverse(list)
	return list, more, false, nil
}

// Thread は、スレッドの親と、新しい 50 件の返信を、古い順に返す（F-14：開いたとき）。
// 親がない・ほかの会話・返信を指したときは ErrMessageNotFound。
func (s *Service) Thread(ctx context.Context, userID, workspaceID, conversationID, parentID int64) (ThreadPage, error) {
	return s.readThread(ctx, userID, workspaceID, conversationID, parentID, readLatest, 0)
}

// ThreadBefore は、通し番号 seq より古い返信のうち、新しい 50 件を、古い順に返す（上にスクロールしたとき）。
func (s *Service) ThreadBefore(ctx context.Context, userID, workspaceID, conversationID, parentID, seq int64) (ThreadPage, error) {
	return s.readThread(ctx, userID, workspaceID, conversationID, parentID, readBefore, seq)
}

// ThreadAfter は、通し番号 seq より新しい返信のうち、古い 50 件を、古い順に返す（新しい分の取り直し）。
func (s *Service) ThreadAfter(ctx context.Context, userID, workspaceID, conversationID, parentID, seq int64) (ThreadPage, error) {
	return s.readThread(ctx, userID, workspaceID, conversationID, parentID, readAfter, seq)
}

// ThreadAround は、スレッドの中で、通し番号 seq の返信のまわりを、古い順に返す（Q-214。本流の Around と同じ決まり）。
func (s *Service) ThreadAround(ctx context.Context, userID, workspaceID, conversationID, parentID, seq int64) (ThreadPage, error) {
	return s.readThread(ctx, userID, workspaceID, conversationID, parentID, readAround, seq)
}

func (s *Service) readThread(ctx context.Context, userID, workspaceID, conversationID, parentID int64, kind readKind, seq int64) (ThreadPage, error) {
	if parentID <= 0 {
		return ThreadPage{}, ErrMessageNotFound
	}
	var parent Message
	page, err := s.readIn(ctx, userID, workspaceID, conversationID, parentID, kind, seq, func(tx pgx.Tx) error {
		// 親も、返信と同じ瞬間の DB の中身で読む（返信の数と、読んだ返信が食いちがわないように）。
		p, err := s.readOne(ctx, tx, userID, conversationID, parentID)
		if err != nil {
			return err
		}
		if p.ParentID != 0 {
			// 返信を親にしたスレッドはない（F-14「返信先が見つからない」）。
			return ErrMessageNotFound
		}
		parent = p
		return nil
	})
	if err != nil {
		return ThreadPage{}, err
	}
	return ThreadPage{Parent: parent, Page: page}, nil
}

func (s *Service) read(ctx context.Context, userID, workspaceID, conversationID int64, kind readKind, seq int64) (Page, error) {
	return s.readIn(ctx, userID, workspaceID, conversationID, 0, kind, seq, nil)
}

// readIn は、本流（parentID が 0）かスレッドの、ひとまとまりを読む。before は、読める確かめのあと、
// 同じまとまりの中でメッセージより先に呼ぶ（スレッドの親を読むため）。
func (s *Service) readIn(ctx context.Context, userID, workspaceID, conversationID, parentID int64, kind readKind, seq int64,
	before func(pgx.Tx) error) (Page, error) {
	// 「入っているか」の確かめと、メッセージの読み込みを、同じ瞬間の DB の中身で行う。
	// 別々に読むと、間に外されたときに、外されたあとのメッセージまで返すことがある。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Page{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	if err := canRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return Page{}, err
	}
	if before != nil {
		if err := before(tx); err != nil {
			return Page{}, err
		}
	}

	list, hasOlder, hasNewer, err := readWindow(ctx, tx, conversationID, parentID, kind, seq)
	if err != nil {
		return Page{}, err
	}
	// リアクションも、同じ瞬間の DB の中身で読む（F-17）。
	if err := attachDetails(ctx, tx, userID, list); err != nil {
		return Page{}, err
	}
	// 同じ瞬間の DB の中身で、会話の「変わった回数」の番号を読む（Q-93）。
	// 画面は、この数より後の変化を聞けば、ここで読んだメッセージを最新に保てる。
	// 一番新しい通し番号（last_seq）も同じ瞬間に読む。画面は、これを「ここまでは出し終えた」番号として既読に使う（Q-153）。
	var lastChange, lastSeq int64
	if err := tx.QueryRow(ctx, `SELECT last_change, last_seq FROM conversations WHERE id = $1`, conversationID).
		Scan(&lastChange, &lastSeq); err != nil {
		return Page{}, fmt.Errorf("会話の変わった回数を読めません: %w", err)
	}
	// 本流を開いたときの読み込み（検索から移ったときのまわりの読み込みも、開くのと同じ。Q-214）では、
	// 自分の「どこまで読んだか」も同じ瞬間に読む（「ここから未読」の線。Q-159）。
	// 行がない（入っていないパブリックチャンネル）ときは nil（未読を数えない会話なので、線を引かない）。
	var readSeq *int64
	opening := kind == readLatest || kind == readAround
	if opening && parentID == 0 {
		var v int64
		err := tx.QueryRow(ctx,
			`SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`,
			conversationID, userID).Scan(&v)
		switch {
		case err == nil:
			readSeq = &v
		case !errors.Is(err, pgx.ErrNoRows):
			return Page{}, fmt.Errorf("どこまで読んだかを読めません: %w", err)
		}
	}
	// 開いたときの読み込みでは、DM なら相手も読む（同じ瞬間の DB の中身で）。
	var partner *DMPartner
	if opening {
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
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return Page{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}

	page := Page{Messages: list, HasOlder: hasOlder, HasNewer: hasNewer, LastChange: lastChange, LastSeq: lastSeq,
		ReadSeq: readSeq, DMPartner: partner}
	if page.Messages == nil {
		page.Messages = []Message{}
	}
	return page, nil
}
