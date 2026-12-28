package message

import (
	"bufio"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/names"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/slots"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// 画像・動画の添付（機能定義書の F-16、DB 設計書の attachments・file_deletions。Q-178〜Q-190）。

// MaxAttachmentsPerMessage は、1 メッセージに付けられる添付の数（F-16）。
const MaxAttachmentsPerMessage = 10

// MaxUnsentAttachments は、1 人が持てる、まだ送っていない添付の数（Q-182）。
const MaxUnsentAttachments = 30

// UnsentLifetime は、送らなかった添付を残しておく長さ（F-16「片づけ」）。
const UnsentLifetime = 24 * time.Hour

// StuckUploadLifetime は、入れ終わっていない（ready が false の）添付の行を残しておく長さ（Q-287）。
// 行は本文を読み終えてから入れ、そのあとは置き場への書きこみだけなので、ふつうは数秒で ready になる。
// これをこえて ready でない行は、途中で止まった（止めるときに 20 秒をこえて切られた・落ちた・確定の結果が
// 分からなかった L-49）もの。「送っていない 30 個」の枠を 24 時間ふさがないよう、毎時の片づけで消す。
const StuckUploadLifetime = time.Hour

// Attachment は、メッセージに付いた（か、まだ送っていない）添付 1 つ。
type Attachment struct {
	ID          int64
	Kind        string
	ContentType string
	SizeBytes   int64
	FileName    string
	// Width・Height は、画面に出す形の縦横。動画で測れなかったときは nil（Q-183）。
	Width, Height *int
}

// ErrAttachmentUnsupported は、使えない種類のファイル（「この種類のファイルは添付できません。」）。
var ErrAttachmentUnsupported = errors.New("この種類のファイルは添付できません")

// ErrAttachmentTooManyPixels は、画像の縦か横が 10,000 ピクセルをこえるとき（Q-190）。
var ErrAttachmentTooManyPixels = errors.New("縦か横が大きすぎます")

// ErrTooManyUnsent は、まだ送っていない添付が 30 個あるとき（Q-182）。
var ErrTooManyUnsent = errors.New("送っていない添付が多すぎます")

// ErrTooManyAttachments は、1 メッセージに 11 個以上を付けようとしたとき。
var ErrTooManyAttachments = errors.New("添付は 1 つのメッセージに 10 個までです")

// ErrBadAttachmentInput は、画面のプログラムの間違い（縦横が範囲の外・番号の重なりなど）。入力した人には直せない。
var ErrBadAttachmentInput = errors.New("添付の送り方が違います")

// clientBody は、送られた本文を読み、読み取りの失敗を ErrBadAttachmentInput で包む（元の失敗も %w で残す。
// 大きすぎる体の http.MaxBytesError は、受け口が先に見分けて 413 にする）。終わり（io.EOF）は包まない。
type clientBody struct{ r io.Reader }

func (b clientBody) Read(p []byte) (int, error) {
	n, err := b.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		return n, fmt.Errorf("%w: %w", ErrBadAttachmentInput, err)
	}
	return n, err
}

// ErrAttachmentNotFound は、見られない・ない添付（あることを教えない。C-02）。
var ErrAttachmentNotFound = errors.New("添付が見つかりません")

// ErrUploadCancelled は、画面がもう取り消したアップロード（合言葉が取り消し済み）。画面はもう待っていない。
var ErrUploadCancelled = errors.New("取り消したアップロードです")

// ErrStorage は、置き場とのやりとりに失敗したとき（置き場が止まっている、など）。
var ErrStorage = errors.New("置き場とやりとりできません")

// AttachmentTooLargeError は、大きさの上限をこえたとき。Kind は、中身で決めた種類。
type AttachmentTooLargeError struct {
	Kind string
}

func (e *AttachmentTooLargeError) Error() string {
	return fmt.Sprintf("%s の大きさの上限をこえています", e.Kind)
}

// AttachmentsUnavailableError は、送信・編集で付けようとした添付のうち、使えないものがあったとき（F-16「使えなくなった添付で送った」）。
// IDs は、使えなかった添付の番号（小さい順）。画面は、その見本に「使えなくなりました」と出す。
type AttachmentsUnavailableError struct {
	IDs []int64
}

func (e *AttachmentsUnavailableError) Error() string {
	return fmt.Sprintf("使えない添付があります：%v", e.IDs)
}

// SetStore は、置き場を決める（起動のときに 1 回だけ呼ぶ）。決めていなければ、アップロード・見るは ErrStorage で断る。
func (s *Service) SetStore(st storage.Store) {
	s.store = st
}

// Pool・Store は、同じ DB と置き場を使うプロフィールの処理（F-03）に渡すためのもの。
func (s *Service) Pool() *pgxpool.Pool { return s.pool }

// Store は、決めた置き場（決めていなければ nil）。
func (s *Service) Store() storage.Store { return s.store }

// CleanFileName は、元のファイル名を、表示用に直す。道（フォルダー）を外し、使えない文字を外し、255 文字までにする。
// 何も残らなければ "file" にする。
func CleanFileName(raw string) string {
	if !utf8.ValidString(raw) {
		raw = strings.ToValidUTF8(raw, "")
	}
	// Windows の区切り（\）も、道の区切りとして扱う。
	name := path.Base(strings.ReplaceAll(raw, `\`, "/"))
	name = strings.Map(func(r rune) rune {
		// 制御の文字（改行・NUL など）は、表示と保存を乱すので外す。
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == "/" {
		return "file"
	}
	// 長すぎる名前は、絵文字などの途中で切らない（names.CutRunes）。
	name, _ = names.CutRunes(name, 255)
	return name
}

// newObjectKey は、置き場での名前（推測できない乱数）を作る。
func newObjectKey() (string, error) {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("置き場の名前を作れません: %w", err)
	}
	return "a/" + hex.EncodeToString(b[:]), nil
}

// UploadInput は、アップロード 1 つの入力。
type UploadInput struct {
	FileName string
	// Body は、ファイルの中身。
	Body io.Reader
	// Width・Height は、画面が測った動画の縦横（Q-183）。測れなければ nil。画像では使わない（サーバーが測る）。
	Width, Height *int
	// UploadKey は、画面がアップロードごとに作る合言葉（空なら付けない）。返事が届かなかったとき、
	// 画面はこの合言葉で取り消しを頼む（CancelUpload。F-16「アップロードの失敗」）。
	UploadKey string
}

// ValidUploadKey は、アップロードの合言葉の形か（英数字と _ - で 16〜64 文字。送信の合言葉と同じ形）。
func ValidUploadKey(key string) bool {
	return clientKeyPattern.MatchString(key)
}

// Upload は、ファイルを確かめて置き場に入れ、まだ送っていない添付として持つ（F-16。Q-178・Q-181・Q-182・Q-186）。
//
// 確かめる順は、入り口の軽い確かめ（その会話に送信できるか）→ 中身の種類 → 大きさ → 画像の縦横・写真の情報（順番を待つ）→
// 鍵を取って正しい確かめと数 → 行を入れて確定 → 置き場に入れる → ready にする。
func (s *Service) Upload(ctx context.Context, userID, workspaceID, conversationID int64, in UploadInput) (Attachment, error) {
	if s.store == nil {
		return Attachment{}, ErrStorage
	}
	if in.UploadKey != "" && !ValidUploadKey(in.UploadKey) {
		return Attachment{}, ErrBadAttachmentInput
	}
	if (in.Width == nil) != (in.Height == nil) ||
		(in.Width != nil && (*in.Width < 1 || *in.Width > media.MaxSide || *in.Height < 1 || *in.Height > media.MaxSide)) {
		return Attachment{}, ErrBadAttachmentInput
	}
	// 入り口の軽い確かめ（鍵なし）。書けない人のファイルを、読み切る前に断る。正しい確かめは、鍵を取ったあと。
	if err := canWrite(ctx, s.pool, userID, workspaceID, conversationID); err != nil {
		return Attachment{}, err
	}
	// 送っていない数も、ここで先に見る（30 個ある人の 100MB の動画を、全部受け取って一時ファイルに書いてから断らない）。
	// 鍵なしの軽い確かめなので、ここで通っても、鍵の中（insertUnsent）でもう一度数える。
	var unsent int
	if err := s.pool.QueryRow(ctx,
		`SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL`, userID).Scan(&unsent); err != nil {
		return Attachment{}, fmt.Errorf("送っていない添付を数えられません: %w", err)
	}
	if unsent >= MaxUnsentAttachments {
		return Attachment{}, ErrTooManyUnsent
	}

	// 頭を読んで、種類を中身で決める（拡張子は見ない）。
	// 送られた本文の読み取りの失敗（相手が途中で去った・壊れた送り方）は、送り方の誤り（400）にする。
	// サーバーの失敗（500・Error）にすると、わざと途中で切るだけで Error を増やせてしまう（機能定義書 2.5）。
	br := bufio.NewReaderSize(clientBody{in.Body}, media.SniffLen)
	head, err := br.Peek(media.SniffLen)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, bufio.ErrBufferFull) {
		return Attachment{}, fmt.Errorf("ファイルを読めません: %w", err)
	}
	kind, contentType, err := media.Sniff(head)
	if err != nil {
		return Attachment{}, ErrAttachmentUnsupported
	}

	a := Attachment{Kind: kind, ContentType: contentType, FileName: CleanFileName(in.FileName)}
	// 受け取りながら一時ファイルに書く（メモリーに載せない。ゆっくり送る人が何人いても、メモリーがふさがらないように）。
	limit := media.MaxBytes(kind)
	file, n, err := tmpfile.Receive(br, limit)
	if err != nil {
		return Attachment{}, fmt.Errorf("ファイルを受け取れません: %w", err)
	}
	defer file.Close()
	if n > limit {
		return Attachment{}, &AttachmentTooLargeError{Kind: kind}
	}
	a.SizeBytes = n
	if kind == media.KindImage {
		// 受け取り終えてから、順番を取って確かめる。
		if err := s.checkImage(ctx, file, &a); err != nil {
			return Attachment{}, err
		}
	} else {
		a.Width, a.Height = in.Width, in.Height
	}
	if a.SizeBytes < 1 {
		return Attachment{}, ErrAttachmentUnsupported
	}

	key, err := newObjectKey()
	if err != nil {
		return Attachment{}, err
	}
	if err := s.insertUnsent(ctx, userID, workspaceID, conversationID, key, in.UploadKey, &a); err != nil {
		return Attachment{}, err
	}

	// ここから先で失敗したら、行を消す（DB の決まりで、置き場の名前は消す待ち行列に入る。Q-186）。
	// 呼び出しが切られていても消せるよう、切られない札（db.KeepGoing）で、最後までやる 1 文で消す。
	fail := func(cause error) (Attachment, error) {
		cleanupCtx, cancel := db.KeepGoing(ctx, uploadFailCleanupTimeout)
		defer cancel()
		if _, err := db.ExecToEnd(cleanupCtx, s.pool, `DELETE FROM attachments WHERE id = $1 AND message_id IS NULL`, a.ID); err != nil {
			reqctx.LogFailure(cleanupCtx, slog.LevelWarn, "アップロードに失敗した添付の行を消せませんでした。定期の片づけが消します", err, "attachment", a.ID)
		} else if _, err := db.RequeueFile(cleanupCtx, s.pool, key); err != nil {
			// 失敗と返っても、置き場には入ったかもしれない。行が残っている時（使われているかもしれない）は、RequeueFile が入れない。
			reqctx.LogFailure(cleanupCtx, slog.LevelWarn, "アップロードに失敗した添付の名前を、消す待ち行列に入れ直せませんでした", err, "key", key)
		}
		return Attachment{}, cause
	}
	if err := s.store.Put(ctx, key, file.Body(), a.SizeBytes, contentType); err != nil {
		if errors.Is(err, tmpfile.ErrDisk) {
			return fail(err) // サーバーのディスクの故障。置き場のせいにしない。
		}
		// 元の失敗を包んだまま返す。去ったことが原因なら打ち切りを含むので、記録されない（機能定義書 2.5）。
		return fail(fmt.Errorf("%w: %w", ErrStorage, err))
	}

	// 入れ終わった。行がまだあれば ready にする。
	// やめてよい 1 文（DB 設計書 5.1）：打ち切りは「やめて」（画面の「×」）か「去った」。どちらも、行を消して終わるのが正しい。
	tag, err := db.ExecOrStop(ctx, s.pool, `UPDATE attachments SET ready = true WHERE id = $1 AND NOT ready`, a.ID)
	if err != nil {
		return fail(fmt.Errorf("添付を確定できません: %w", err))
	}
	if tag.RowsAffected() == 0 {
		// 置き場に入れている間に、行が消えた（会話が消された、など）。行が消えたときに待ち行列に入った名前は、
		// もう片づけが外したかもしれないので、入れ直す（db.RequeueFile）。
		// 先に入れ直してから、置き場から消す（DB 設計書 5.1）。逆の順番だと、置き場から消す途中でサーバーが止められたとき、
		// 名前がどこにも残らず、ファイルが残り続ける。
		// 置き場から消せたあとも、名前は残す：部品がやり直す前の 1 回目が、あとから置き場でできることがあり、
		// 10 分後の片づけがもう一度消す（消すのは何度でも同じ結果）。
		cleanupCtx, cancel := db.KeepGoing(ctx, uploadDiscardTimeout)
		defer cancel()
		_, qErr := db.RequeueFile(cleanupCtx, s.pool, key)
		if rmErr := s.store.Remove(cleanupCtx, key); rmErr != nil && qErr != nil {
			// 待ち行列にも入らず、置き場からも消せなかった。ファイルが残り続けるので、黙らずに記録する。
			reqctx.LogFailure(cleanupCtx, slog.LevelError, "入れ終わる前に行が消えた添付のファイルを、消せず、待ち行列にも入れられませんでした", qErr, "key", key, "remove_error", rmErr)
		}
		if err := canWrite(ctx, s.pool, userID, workspaceID, conversationID); err != nil {
			return Attachment{}, err
		}
		return Attachment{}, ErrNotFound
	}
	return a, nil
}

// maxImageChecks は、サーバー全体で同時にメモリーに載せて確かめる、添付の画像の数（1 枚 10MB まで）。
const maxImageChecks = 2

// prepareImageFunc は、画像を確かめる関数（テストで panic をまねるために差しかえられる形にしてある）。
var prepareImageFunc = media.PrepareImage

// checkImage は、受け取った画像の縦横と写真の情報を確かめ、写真の情報を消したものに file を置きかえる（Q-184・Q-190）。
// 画像をメモリーに載せるのはここだけ。同時に maxImageChecks 枚までにし、順番が来なければ slots.ErrBusy。
// 順番を持つ間は、通信・DB・置き場を待たない（だれかの遅さで、全員の列が止まらないように）。
func (s *Service) checkImage(ctx context.Context, file *tmpfile.File, a *Attachment) (err error) {
	if err := s.imageTurn.Take(ctx); err != nil {
		return err
	}
	defer s.imageTurn.Give()
	defer func() {
		// 読み手の不具合で panic しても、順番を返し、その画像だけを使えないものとして断る。不具合は記録に残す。
		if r := recover(); r != nil {
			reqctx.LogFailure(ctx, slog.LevelError, "添付の画像を確かめる途中で panic しました", fmt.Errorf("panic: %v", r))
			err = ErrAttachmentUnsupported
		}
	}()
	data, err := io.ReadAll(file)
	if err != nil {
		return err
	}
	img, err := prepareImageFunc(data, a.ContentType)
	switch {
	case errors.Is(err, media.ErrTooManyPixels):
		return ErrAttachmentTooManyPixels
	case err != nil:
		return ErrAttachmentUnsupported
	}
	if err := file.Replace(img.Data); err != nil {
		return err
	}
	// 数は写してから指す。img の中を指すと、画像の中身（10MB まで）も、置き場へ送り終えるまでメモリーに残る。
	width, height := img.Width, img.Height
	a.Width, a.Height = &width, &height
	a.SizeBytes = int64(len(img.Data))
	return nil
}

// ImageTurn は、添付の画像を確かめる順番（受け口のテストが、数を見る・先に使っておくために受け取る）。
func (s *Service) ImageTurn() *slots.Turn { return s.imageTurn }

// insertUnsent は、鍵を決まった順に取って確かめ、ready が false の行を入れて確定する（DB 設計書「添付のアップロード」）。
//
//	① 自分の users の行に FOR NO KEY UPDATE（同じ人のアップロードどうしを 1 つずつ並べる。30 個を同時にこえない）
//	①' 送っていない自分の行を数える（① の鍵の中。会話の行の鍵の前に出して、鍵を持つ間の往復を減らす。Q-396）
//	② 自分の workspace_members の行（DM は相手も。番号の小さい順）に FOR SHARE（キック・やめると順に並ぶ）
//	③ 会話の行に FOR SHARE（チャンネルの削除・抜けると順に並ぶ）。そのあとで、送信と同じ確かめを、行を入れる文の条件で行う
//
// 合言葉（uploadKey）が取り消し済みなら、行を入れずに ErrUploadCancelled（画面はもうあきらめている）。
// 取り消し（CancelUpload）も ① の鍵を先に取るので、「取り消しを確かめた」と「行を入れた」の間に取り消しが割りこまない。
//
// 会話の行の鍵を持つ間は、同じ会話の送信が待つ（送信の FOR NO KEY UPDATE は FOR SHARE とぶつかる）。
// そのため、鍵の中は「入っているときだけ入れる INSERT」と確定の 2 往復にする（前は確かめ・数える・INSERT・確定の 4 往復。Q-396）。
// 断る順は前と同じ：書けない → DM の相手がいない → 送っていない数が 30 個。
func (s *Service) insertUnsent(ctx context.Context, userID, workspaceID, conversationID int64, key, uploadKey string, a *Attachment) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, userID); err != nil {
		return fmt.Errorf("人の行に鍵をかけられません: %w", err)
	}
	// 取り消し済みかと、送っていない数を、1 つの文で読む（どちらも ① の鍵が守る。会話の行の鍵は要らない）。
	// 送っていない数は、同じ人のアップロードが ① で 1 つずつ並ぶので、数えてから入れるまでに増えない
	// （送信で付く・自分で消すと減るだけ。減るほうは、数えすぎて断るだけで、30 個をこえることはない。前と同じ）。
	var cancelled bool
	var unsent int
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM upload_cancels WHERE uploader_id = $1 AND upload_key = $2),
		        (SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL)`,
		userID, uploadKey).Scan(&cancelled, &unsent); err != nil {
		return fmt.Errorf("取り消しと送っていない添付を確かめられません: %w", err)
	}
	// 合言葉がないとき（空）は、取り消しの行に当たらない（取り消しは形の決まった合言葉だけを覚える）。
	if uploadKey != "" && cancelled {
		return ErrUploadCancelled
	}
	partnerID, err := dmPartner(ctx, tx, userID, workspaceID, conversationID)
	if err != nil {
		return err
	}
	ids := []int64{userID}
	if partnerID != 0 {
		ids = append(ids, partnerID)
	}
	// 自分と DM の相手の行に、人の番号の小さい順で FOR SHARE の鍵をかけて、今のメンバーを読む（送信と同じ。部品が順を守る）。
	activeIDs, err := membership.ActiveAmong(ctx, tx, workspaceID, ids, membership.ForShare)
	if err != nil {
		return err
	}
	if !slices.Contains(activeIDs, userID) {
		return ErrNotFound
	}
	if _, err := tx.Exec(ctx,
		`SELECT 1 FROM conversations WHERE id = $1 AND workspace_id = $2 FOR SHARE`, conversationID, workspaceID); err != nil {
		return fmt.Errorf("会話の行に鍵をかけられません: %w", err)
	}
	// DM の相手がもういない・送っていない数が 30 個のときは、断る前に、書けるかを見る（書けないが先。前と同じ順）。
	// どちらでもないときは、書けるかを、下の行を入れる文の条件で見る（もう 1 往復しない）。
	partnerGone := partnerID != 0 && !slices.Contains(activeIDs, partnerID)
	if !partnerGone && unsent >= MaxUnsentAttachments {
		// 30 個で断る前に、会話の行の鍵のあとで数え直す（鍵を待つ間に、本人が「×」で消した・送信で付いた分を数に入れる。
		// 前と同じく「鍵のあとの数」で決める。数が増えるのは ① の鍵で並ぶ同じ人のアップロードだけなので、
		// 30 個より少ないときは数え直さなくても、こえることはない）。断るかもしれないときだけの 1 往復。
		if err := tx.QueryRow(ctx,
			`SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL`, userID).Scan(&unsent); err != nil {
			return fmt.Errorf("送っていない添付を数えられません: %w", err)
		}
	}
	if partnerGone || unsent >= MaxUnsentAttachments {
		if err := canWrite(ctx, tx, userID, workspaceID, conversationID); err != nil {
			return err
		}
		// DM の相手がもういないときは、送れないので、アップロードもさせない（F-16「キック・やめたあと」）。
		if partnerGone {
			return ErrPartnerGone
		}
		return ErrTooManyUnsent
	}
	// 合言葉がないときは NULL（空の文字にしない。形の決まりと、同じ人の中で 1 つの決まりを、空で破らない）。
	var uploadKeyArg *string
	if uploadKey != "" {
		uploadKeyArg = &uploadKey
	}
	// 会話が消されていない・その人が会話に入っているときだけ入れる（canWrite と同じ決まり。今のメンバーであることは ② の鍵が守る）。
	// この文は、会話の行の鍵を取ったあとに始める別の文なので、鍵を待つ間に確定した「抜ける・外す・削除」のあとの中身を読む
	// （送信の「入っているときだけ入れる INSERT」と同じ。DB 設計書の「送信と、チャンネルから抜ける・外すが同時」）。
	err = tx.QueryRow(ctx,
		`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, upload_key)
		 SELECT c.id, $2, $3, $4, $5, $6, $7, $8, $9, $10
		   FROM conversations c
		  WHERE c.id = $1 AND c.workspace_id = $11 AND c.deleted_at IS NULL AND `+channel.JoinedSQL("c", "$2")+`
		 RETURNING id`,
		conversationID, userID, a.Kind, a.ContentType, a.SizeBytes, key, a.FileName, a.Width, a.Height, uploadKeyArg, workspaceID).Scan(&a.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		// 入らなかった＝書けない。どの理由か（消された・入っていない・見えない）を、前と同じ答えに分ける。
		if err := canWrite(ctx, tx, userID, workspaceID, conversationID); err != nil {
			return err
		}
		// 確かめでは書ける（ありえない食いちがい）。黙って成功にせず、失敗として返す。
		return fmt.Errorf("添付の行を入れられません: 書けるのに入りませんでした（会話 %d）", conversationID)
	}
	if err != nil {
		// 同じ人の同じ合言葉の 2 回目（画面は 1 回ごとに新しい合言葉を作るので、画面のプログラムの間違い）は、
		// 送り方の誤り（400）にする。サーバーの失敗（500・Error）にすると、送り直すだけで Error を増やせてしまう（Q-285）。
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "attachments_upload_key_idx" {
			return fmt.Errorf("%w: 同じ合言葉のアップロードがもうあります", ErrBadAttachmentInput)
		}
		return fmt.Errorf("添付の行を入れられません: %w", err)
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return fmt.Errorf("添付の行を確定できません: %w", err)
	}
	return nil
}

// RemoveUnsent は、自分の、まだ送っていない添付を消す（送る前の「×」・編集の「キャンセル」など。Q-189）。
// もう送った（付いた）添付・ない添付・ほかの人の添付には、何もしない（2 回押し・送信と同時でも、失敗にしない）。
func (s *Service) RemoveUnsent(ctx context.Context, userID, attachmentID int64) error {
	// 最後までやる 1 文（DB 設計書 5.1）：本人が消すと決めたもの。
	if _, err := db.ExecToEnd(ctx, s.pool,
		`DELETE FROM attachments WHERE id = $1 AND uploader_id = $2 AND message_id IS NULL`,
		attachmentID, userID); err != nil {
		return fmt.Errorf("添付を消せません: %w", err)
	}
	return nil
}

// CancelUpload は、返事が届かずに画面があきらめたアップロードを、合言葉で取り消す（F-16「アップロードの失敗」。Q-195）。
//
// サーバーは受け取って行を入れたのに、返事だけが届かなかった（通信が切れた・画面が待つのをやめた）とき、
// 画面はその添付の番号を知らないので、番号では消せない。そのままだと、見えない添付が「送っていない 30 個」の
// 1 つを 24 時間ふさぐ。そこで合言葉で消す。
//   - 自分の、まだ送っていない、その合言葉の行を消す（DB の決まりで、置き場の名前は消す待ち行列に入る）
//   - 合言葉を「取り消し済み」として覚える（元のアップロードが、まだ途中で、これからサーバーに着く・行を入れるときに断る）
//
// 鍵は、アップロードと同じく自分の users の行から取る（アップロードの行を入れる処理と 1 つずつ並ぶ）。
// ない合言葉・もう送った添付・ほかの人の添付には何もしない（2 回頼まれても、失敗にしない）。
func (s *Service) CancelUpload(ctx context.Context, userID int64, uploadKey string) error {
	if !ValidUploadKey(uploadKey) {
		return ErrBadAttachmentInput
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, userID); err != nil {
		return fmt.Errorf("人の行に鍵をかけられません: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO upload_cancels (uploader_id, upload_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
		userID, uploadKey); err != nil {
		return fmt.Errorf("取り消しを覚えられません: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`DELETE FROM attachments WHERE uploader_id = $1 AND upload_key = $2 AND message_id IS NULL`,
		userID, uploadKey); err != nil {
		return fmt.Errorf("添付を消せません: %w", err)
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return fmt.Errorf("取り消しを確定できません: %w", err)
	}
	return nil
}

// AttachmentFile は、見るために開いた添付。Object は、使い終わったら閉じる。
type AttachmentFile struct {
	Attachment
	Object storage.Object
}

// OpenAttachment は、見る人が見てよい添付を、置き場から開く（F-16「見られる人」。Q-179）。
//   - メッセージに付いた添付：そのメッセージを読める人（消されたメッセージの添付は、もうない）
//   - まだ送っていない添付：アップロードした本人で、その会話を今も読める人（書きかけの見本のため）
//
// 見られないとき・ないとき・置き場に入れ終わっていないときは ErrAttachmentNotFound（あることを教えない）。
func (s *Service) OpenAttachment(ctx context.Context, userID, attachmentID int64) (AttachmentFile, error) {
	if s.store == nil {
		return AttachmentFile{}, ErrStorage
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return AttachmentFile{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	var f AttachmentFile
	var key string
	var workspaceID, conversationID, uploaderID int64
	var messageID *int64
	var ready, messageDeleted bool
	err = tx.QueryRow(ctx,
		`SELECT a.kind, a.content_type, a.size_bytes, a.file_name, a.width, a.height, a.object_key,
		        c.workspace_id, a.conversation_id, a.uploader_id, a.message_id, a.ready,
		        COALESCE(m.deleted_at IS NOT NULL, false)
		   FROM attachments a
		   JOIN conversations c ON c.id = a.conversation_id
		   LEFT JOIN messages m ON m.id = a.message_id
		  WHERE a.id = $1`,
		attachmentID).Scan(&f.Kind, &f.ContentType, &f.SizeBytes, &f.FileName, &f.Width, &f.Height, &key,
		&workspaceID, &conversationID, &uploaderID, &messageID, &ready, &messageDeleted)
	if errors.Is(err, pgx.ErrNoRows) {
		return AttachmentFile{}, ErrAttachmentNotFound
	}
	if err != nil {
		return AttachmentFile{}, fmt.Errorf("添付を読めません: %w", err)
	}
	f.ID = attachmentID
	if !ready || messageDeleted || (messageID == nil && uploaderID != userID) {
		return AttachmentFile{}, ErrAttachmentNotFound
	}
	// 読めるかは、メッセージを読むときと同じ決まり（キックされた・やめた・入っていないプライベート・消されたチャンネルは見られない）。
	switch err := canRead(ctx, tx, userID, workspaceID, conversationID); {
	case errors.Is(err, ErrNotFound), errors.Is(err, ErrDeleted):
		return AttachmentFile{}, ErrAttachmentNotFound
	case err != nil:
		// 確かめられなかった（DB の故障・去った）。「見つかりません」にすると、故障に気づけない。
		return AttachmentFile{}, err
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return AttachmentFile{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}

	obj, err := s.store.Open(ctx, key)
	if errors.Is(err, storage.ErrNotFound) {
		// 行を読んだあとで消されたのか、行だけ残る故障なのかを、行を読み直して見分ける。
		used, qErr := s.attachmentStillUsed(ctx, attachmentID, key)
		if qErr != nil {
			return AttachmentFile{}, qErr
		}
		if !used {
			return AttachmentFile{}, ErrAttachmentNotFound
		}
	}
	if err != nil {
		return AttachmentFile{}, fmt.Errorf("%w: %w", ErrStorage, err)
	}
	f.Object = obj
	return f, nil
}

// attachmentStillUsed は、添付の行が、まだこのファイルを指しているかを返す。
// 故障を見落とさないよう、相手が去っても最後まで調べる。
func (s *Service) attachmentStillUsed(ctx context.Context, attachmentID int64, key string) (used bool, err error) {
	ctx, cancel := db.KeepGoing(ctx, fileRecheckTimeout)
	defer cancel()
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM attachments WHERE id = $1 AND object_key = $2)`, attachmentID, key).Scan(&used); err != nil {
		return false, fmt.Errorf("ファイルのない添付の行を確かめられません: %w", err)
	}
	return used, nil
}

// attachmentColumns は、添付を読むときの列。
const attachmentColumns = `a.id, a.kind, a.content_type, a.size_bytes, a.file_name, a.width, a.height`

func attachmentDest(a *Attachment) []any {
	return []any{&a.ID, &a.Kind, &a.ContentType, &a.SizeBytes, &a.FileName, &a.Width, &a.Height}
}

// attachmentPartSQL は、メッセージ（ids の並び）に付いた添付を、順を決めずに読む。並びは attachmentOrder。
func attachmentPartSQL(ids string) string {
	return `SELECT a.message_id, a.position, ` + attachmentColumns + `
   FROM attachments a
  WHERE a.message_id = ANY(` + ids + `)`
}

// attachmentOrder は、1 つのメッセージの中の添付の並び（付けた順。同じ position はないが、順を必ず 1 つに決めるため番号も見る）。
const attachmentOrder = `a.position, a.id`

// normalizeAttachmentIDs は、送られた添付の番号を確かめて、小さい順に並べ直す。
// 11 個以上は ErrTooManyAttachments、0 以下・重なりは ErrBadAttachmentInput。
func normalizeAttachmentIDs(ids []int64) ([]int64, error) {
	if len(ids) > MaxAttachmentsPerMessage {
		return nil, ErrTooManyAttachments
	}
	out := slices.Clone(ids)
	slices.Sort(out)
	for i, id := range out {
		if id <= 0 || (i > 0 && out[i-1] == id) {
			return nil, ErrBadAttachmentInput
		}
	}
	if out == nil {
		out = []int64{}
	}
	return out, nil
}

// claimAttachments は、送信・編集で新しく付ける添付の行に鍵をかけて確かめ、messageID を入れる（DB 設計書「送信で添付を付ける」）。
// 鍵は、番号の小さい順に取る。使えないものが 1 つでもあれば、*AttachmentsUnavailableError を返す（呼ぶ側がまとまりごと取り消す）。
// 使えるのは「自分がこの会話にアップロードした・置き場に入れ終わった・まだ付いていない」添付だけ。
// order は、送られたままの順（画面で付けた順）。付けると同時に、その中で何番目か（position）を書く。
//
// 返すのは、付けた添付（付けた順＝position の順）。送信は、これを返事に使う（もう一度読まない。Q-390）。
func claimAttachments(ctx context.Context, tx pgx.Tx, userID, conversationID, messageID int64, ids, order []int64) ([]Attachment, error) {
	if len(ids) == 0 {
		return []Attachment{}, nil
	}
	rows, err := tx.Query(ctx,
		`SELECT id FROM attachments
		  WHERE id = ANY($1) AND uploader_id = $2 AND conversation_id = $3 AND ready AND message_id IS NULL
		  ORDER BY id
		    FOR UPDATE`,
		ids, userID, conversationID)
	if err != nil {
		return nil, fmt.Errorf("添付を確かめられません: %w", err)
	}
	ok, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("添付を確かめられません: %w", err)
	}
	if len(ok) != len(ids) {
		var bad []int64
		for _, id := range ids {
			if !slices.Contains(ok, id) {
				bad = append(bad, id)
			}
		}
		return nil, &AttachmentsUnavailableError{IDs: bad}
	}
	// message_id と position は同じ文で入れる（「付いているときだけ position がある」の決まりを、途中でも破らない）。
	// 付けた行を、同じ文で返す（返事のために、もう一度読みに行かない）。
	rows, err = tx.Query(ctx,
		`UPDATE attachments a SET message_id = $1, position = array_position($3::bigint[], a.id)
		  WHERE a.id = ANY($2)
		  RETURNING a.position, `+attachmentColumns,
		messageID, ids, order)
	if err != nil {
		return nil, fmt.Errorf("添付を付けられません: %w", err)
	}
	type placed struct {
		pos int
		a   Attachment
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (placed, error) {
		var v placed
		err := r.Scan(append([]any{&v.pos}, attachmentDest(&v.a)...)...)
		return v, err
	})
	if err != nil {
		return nil, fmt.Errorf("添付を付けられません: %w", err)
	}
	// RETURNING の行の順は決まっていないので、読むときと同じ順（position → id）に並べる（attachmentOrder と同じ）。
	slices.SortFunc(list, func(x, y placed) int {
		if c := cmp.Compare(x.pos, y.pos); c != 0 {
			return c
		}
		return cmp.Compare(x.a.ID, y.a.ID)
	})
	out := make([]Attachment, 0, len(list))
	for _, v := range list {
		out = append(out, v.a)
	}
	return out, nil
}
