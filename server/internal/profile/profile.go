// Package profile は、プロフィール（アバター・表示名・ステータス）を読む・変える（機能定義書の F-03）。
//
//   - 見られる人（Q-206）：本人と、同じワークスペースに入っている人・入っていた人。
//   - 保存は、送られた欄だけを変える（Q-200）。何か変わったら、版の番号（profile_version）を 1 進める（Q-208）。
//   - アバターは、サーバーが 256×256 に書き出したものだけを置き場に置く（Q-201）。保存前のアバターは 1 人 1 つ（Q-207）。
package profile

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/names"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/slots"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// 入力の名前（断りの fields の鍵）。
const (
	FieldDisplayName = auth.FieldDisplayName
	FieldStatusEmoji = "status_emoji"
	FieldStatusText  = "status_text"
)

// 断りの文（F-03）。
const (
	msgBadEmoji = "この絵文字は使えません。"
)

// 呼び出しが切られても続ける後始末の持ち時間（durations_test.go が数を確かめる。要件定義書の Q-274）。
const (
	// 保存したあとで知らせる相手を調べる長さは、確定と同じ期限（db.AfterCommit。確定を始めてから 15 秒。Q-284）。
	// アップロードが途中で失敗したときに、行を消す長さ。
	uploadFailCleanupTimeout = 10 * time.Second
	// 入れ終わる前に行が消えていたときに、待ち行列に入れ直して置き場から消す長さ。
	// 止めるときの待ち（20 秒）より長いが、待ち行列に先に入れるので、途中で止められても名前は残る（DB 設計書 5.1）。
	uploadDiscardTimeout = 30 * time.Second
	// ファイルがなかったときに、行を読み直す長さ（相手が去っても続ける）。
	fileRecheckTimeout = 5 * time.Second
)

// MaxProfileIDs は、名簿の読み直しで 1 回に聞ける人の数。
const MaxProfileIDs = 100

var (
	// ErrNotFound は、ない・見られない（ある・ないを分けない。C-02）。
	ErrNotFound = errors.New("見つかりません")
	// ErrUploadUnavailable は、保存しようとした保存前のアバターが、もう使えない（F-03「使えなくなったアップロードで保存した」）。
	ErrUploadUnavailable = errors.New("選んだ画像が使えなくなりました")
	// ErrNothingToSave は、保存に欄が 1 つもない。
	ErrNothingToSave = errors.New("変える欄がありません")
	// ErrStorage は、置き場とやりとりできない。
	ErrStorage = errors.New("置き場とやりとりできません")
	// ErrAvatarTooLarge は、選んだ画像が 5MB をこえる。
	ErrAvatarTooLarge = errors.New("画像が大きすぎます")
	// ErrUploadBusy は、アバターを作る順番が、待っても来なかった（slots.TurnWait）。
	ErrUploadBusy = errors.New("アップロードが混み合っています")
	// ErrBadBody は、送られた画像の本文を読み切れなかった（相手が途中で去った・壊れた送り方）。送り方の誤り（400）。
	ErrBadBody = errors.New("送られた画像を読めません")
)

// errSuperseded は、同じ人の新しいアップロードが来たので、前のアップロードを打ち切った印（Q-230）。
var errSuperseded = errors.New("同じ人の新しいアップロードが来ました")

// UploadGate は、アバターのアップロードの順番。受け口で 1 つだけ持ち、Service に渡す。
//   - turn：作るのは、サーバー全体で 1 枚ずつ（Q-211。開いたときの量は 1 枚で約 200MB まで。Q-231）
//   - byUser：人ごとの、いま受け付けているアップロード。同じ人の新しいものが来たら、前のものを打ち切る
//     （前に始めたほうは、終わっても使われない。Q-230）
//
// 受け付ける数は絞らない。受け取り中と順番待ちはメモリーを使わない（一時ファイルに置く）ため。
type UploadGate struct {
	turn   *slots.Turn
	mu     sync.Mutex
	byUser map[int64]*uploadTicket
}

type uploadTicket struct {
	cancel context.CancelCauseFunc
}

// NewUploadGate は、順番を作る。
func NewUploadGate() *UploadGate {
	return newUploadGate(slots.TurnWait)
}

func newUploadGate(wait time.Duration) *UploadGate {
	return &UploadGate{turn: slots.NewTurn(1, wait), byUser: map[int64]*uploadTicket{}}
}

// Turn は、アバターを作る順番（受け口のテストが、数を見る・先に使っておくために受け取る）。
func (g *UploadGate) Turn() *slots.Turn { return g.turn }

// enter は、アップロードを 1 つ受け付ける。
// 返す ctx は、同じ人の次のアップロードが来ると errSuperseded で取り消される。終わったら leave を必ず呼ぶ。
func (g *UploadGate) enter(ctx context.Context, userID int64) (context.Context, func()) {
	ctx, cancel := context.WithCancelCause(ctx)
	me := &uploadTicket{cancel: cancel}
	g.mu.Lock()
	if prev := g.byUser[userID]; prev != nil {
		prev.cancel(errSuperseded)
	}
	g.byUser[userID] = me
	g.mu.Unlock()
	leave := func() {
		cancel(nil)
		g.mu.Lock()
		// 自分のあとに同じ人の次が入っていたら、その印は消さない。
		if g.byUser[userID] == me {
			delete(g.byUser, userID)
		}
		g.mu.Unlock()
	}
	return ctx, leave
}

// FieldErrors は、入力の名前ごとの断りの文。
type FieldErrors map[string]string

func (e FieldErrors) Error() string { return "入力が決まりに合いません" }

// Profile は、1 人のプロフィール。
type Profile struct {
	ID          int64
	LoginID     string
	DisplayName string
	// HasAvatar は、アバターの画像があるか（ないときは、画面が頭文字の丸を出す）。
	HasAvatar   bool
	StatusEmoji string
	StatusText  string
	Version     int64
}

// Service は、プロフィールの読み書き。
type Service struct {
	pool  *pgxpool.Pool
	store storage.Store
	// gate は、アバターを作る順番（Q-211）と、同じ人の前のアップロードの打ち切り（Q-230）。
	gate *UploadGate
}

// NewService は、Service を作る。store が nil なら、アバターは扱えない（ErrStorage）。
func NewService(pool *pgxpool.Pool, store storage.Store) *Service {
	return NewServiceWithGate(pool, store, NewUploadGate())
}

// NewServiceWithGate は、アップロードの順番を外から渡して作る。
// 呼び出しのたびに Service を作り直す受け口でも、順番を 1 つに保つため（Q-211）。
func NewServiceWithGate(pool *pgxpool.Pool, store storage.Store, gate *UploadGate) *Service {
	return &Service{pool: pool, store: store, gate: gate}
}

// profileColumns は、Profile を読む列（scanProfile と同じ並び）。
const profileColumns = `u.id, u.login_id, u.display_name, u.avatar_key IS NOT NULL,
	coalesce(u.status_emoji, ''), u.status_text, u.profile_version`

func scanProfile(row pgx.Row) (Profile, error) {
	var p Profile
	err := row.Scan(&p.ID, &p.LoginID, &p.DisplayName, &p.HasAvatar, &p.StatusEmoji, &p.StatusText, &p.Version)
	return p, err
}

// visibleSQL は、viewer（$1）から、users の行 u が見られるかの条件（Q-206）。
// 本人か、viewer が今 active で入っているワークスペースに、u の行がある（status は問わない。やめた・キックされた人も）。
const visibleSQL = `(u.id = $1 OR EXISTS (
	SELECT 1 FROM workspace_members me
	  JOIN workspace_members them ON them.workspace_id = me.workspace_id
	 WHERE me.user_id = $1 AND me.status = 'active' AND them.user_id = u.id))`

// Get は、本人のプロフィールを返す。
func (s *Service) Get(ctx context.Context, userID int64) (Profile, error) {
	p, err := scanProfile(s.pool.QueryRow(ctx, `SELECT `+profileColumns+` FROM users u WHERE u.id = $1`, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Profile{}, ErrNotFound
	}
	return p, err
}

// List は、viewer が見られる人のプロフィールを返す（見られない人・ない番号は、黙って入れない）。
func (s *Service) List(ctx context.Context, viewerID int64, ids []int64) ([]Profile, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+profileColumns+` FROM users u
		  WHERE u.id = ANY($2::bigint[]) AND `+visibleSQL+`
		  ORDER BY u.id`, viewerID, ids)
	if err != nil {
		return nil, fmt.Errorf("プロフィールを読めません: %w", err)
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Profile, error) { return scanProfile(r) })
}

// AvatarChange は、保存でアバターをどうするか。
type AvatarChange struct {
	// UploadID は、アバターにする保存前のアバターの番号（0 なら使わない）。
	UploadID int64
	// Remove は、アバターを外す。
	Remove bool
}

// UpdateInput は、保存で送られた欄（nil の欄は変えない。Q-200）。
type UpdateInput struct {
	DisplayName *string
	StatusEmoji *string
	StatusText  *string
	Avatar      *AvatarChange
}

// Updated は、保存の結果。
type Updated struct {
	Profile Profile
	// Changed は、何かが変わったか（変わったときだけ、ほかの人へ知らせる）。
	Changed bool
	// Audience は、知らせる相手（その人が入っている・入っていたワークスペースの今のメンバーと、本人）。
	Audience []int64
	// AudienceErr は、知らせる相手を調べられなかったときの原因（保存はできている）。nil でなければ、呼ぶ側は、
	// 原因を Error で記録して、全員に resync を送る（ほかの操作の「相手を調べられない」と同じ。DB 設計書 5.1 の ④b・④c）。
	AudienceErr error
}

// Update は、送られた欄だけを確かめて書き換える（F-03「保存」。DB 設計書「5. 同時」）。
//
//	① 入力を直して確かめる（いくつも間違いがあれば全部返す）
//	② 自分の users の行に FOR NO KEY UPDATE（同じ人の保存・アップロードを 1 つずつ並べる）
//	③ アバターを替えるなら、保存前のアバターの行に FOR UPDATE。使えなければ、何も変えずに断る
//	④ 変わる欄だけ書き換え、変わったら版の番号を 1 進める。知らせる相手も同じまとまりの中で調べる
func (s *Service) Update(ctx context.Context, userID int64, in UpdateInput) (Updated, error) {
	if in.DisplayName == nil && in.StatusEmoji == nil && in.StatusText == nil && in.Avatar == nil {
		return Updated{}, ErrNothingToSave
	}
	if in.Avatar != nil && (in.Avatar.Remove == (in.Avatar.UploadID != 0) || in.Avatar.UploadID < 0) {
		// 「外す」と「この画像にする」は、どちらか 1 つ。
		return Updated{}, ErrNothingToSave
	}
	errs := FieldErrors{}
	var displayName, statusText *string
	if in.DisplayName != nil {
		v := names.Clean(*in.DisplayName)
		if msg := auth.CheckDisplayName(v); msg != "" {
			errs[FieldDisplayName] = msg
		}
		displayName = &v
	}
	if in.StatusText != nil {
		v := names.Clean(*in.StatusText)
		if msg := auth.CheckStatusText(v); msg != "" {
			errs[FieldStatusText] = msg
		}
		statusText = &v
	}
	if in.StatusEmoji != nil && *in.StatusEmoji != "" && !message.IsReactionEmoji(*in.StatusEmoji) {
		errs[FieldStatusEmoji] = msgBadEmoji
	}
	if len(errs) > 0 {
		return Updated{}, errs
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Updated{}, err
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// ② 今の値を、鍵をかけて読む。
	var cur struct {
		displayName, statusText string
		statusEmoji, avatarKey  *string
		avatarUploadID          *int64
	}
	err = tx.QueryRow(ctx,
		`SELECT display_name, status_emoji, status_text, avatar_key, avatar_upload_id
		   FROM users WHERE id = $1 FOR NO KEY UPDATE`, userID).
		Scan(&cur.displayName, &cur.statusEmoji, &cur.statusText, &cur.avatarKey, &cur.avatarUploadID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Updated{}, ErrNotFound
	}
	if err != nil {
		return Updated{}, err
	}

	changed := false
	if displayName != nil && *displayName != cur.displayName {
		if _, err := tx.Exec(ctx, `UPDATE users SET display_name = $2 WHERE id = $1`, userID, *displayName); err != nil {
			return Updated{}, err
		}
		changed = true
	}
	if statusText != nil && *statusText != cur.statusText {
		if _, err := tx.Exec(ctx, `UPDATE users SET status_text = $2 WHERE id = $1`, userID, *statusText); err != nil {
			return Updated{}, err
		}
		changed = true
	}
	if in.StatusEmoji != nil {
		// "" は「なし」（DB では空 NULL）。
		var next *string
		if *in.StatusEmoji != "" {
			next = in.StatusEmoji
		}
		if !sameString(next, cur.statusEmoji) {
			if _, err := tx.Exec(ctx, `UPDATE users SET status_emoji = $2 WHERE id = $1`, userID, next); err != nil {
				return Updated{}, err
			}
			changed = true
		}
	}

	// ③ アバター。
	if in.Avatar != nil {
		switch {
		case in.Avatar.Remove:
			if cur.avatarKey != nil {
				// 前の画像は、DB の決まり（トリガー）で消す待ち行列に入る。
				if _, err := tx.Exec(ctx,
					`UPDATE users SET avatar_key = NULL, avatar_content_type = NULL, avatar_upload_id = NULL WHERE id = $1`,
					userID); err != nil {
					return Updated{}, err
				}
				changed = true
			}
		default:
			var key, contentType string
			err := tx.QueryRow(ctx,
				`SELECT object_key, content_type FROM avatar_uploads
				  WHERE id = $1 AND user_id = $2 AND ready FOR UPDATE`, in.Avatar.UploadID, userID).
				Scan(&key, &contentType)
			switch {
			case errors.Is(err, pgx.ErrNoRows):
				// もうない。今のアバターがそのアップロードのものなら、同じ保存の 2 回目（F-03「2 回押し」）。
				if cur.avatarUploadID == nil || *cur.avatarUploadID != in.Avatar.UploadID || cur.avatarKey == nil {
					return Updated{}, ErrUploadUnavailable
				}
			case err != nil:
				return Updated{}, err
			default:
				// 先に users を書き換えてから行を消す（トリガーが、アバターになった名前を待ち行列に入れないように）。
				if _, err := tx.Exec(ctx,
					`UPDATE users SET avatar_key = $2, avatar_content_type = $3, avatar_upload_id = $4 WHERE id = $1`,
					userID, key, contentType, in.Avatar.UploadID); err != nil {
					return Updated{}, err
				}
				if _, err := tx.Exec(ctx, `DELETE FROM avatar_uploads WHERE id = $1`, in.Avatar.UploadID); err != nil {
					return Updated{}, err
				}
				changed = true
			}
		}
	}

	// ④ 版の番号。
	if changed {
		if _, err := tx.Exec(ctx, `UPDATE users SET profile_version = profile_version + 1 WHERE id = $1`, userID); err != nil {
			return Updated{}, err
		}
	}
	p, err := scanProfile(tx.QueryRow(ctx, `SELECT `+profileColumns+` FROM users u WHERE u.id = $1`, userID))
	if err != nil {
		return Updated{}, err
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Updated{}, err
	}
	// ⑤ 知らせる相手は、確定したあとで調べる（トランザクションの中で調べて失敗すると、保存ごと取り消されてしまう。
	// 保存そのものはできているので、確定してから調べる）。調べられなかったら、呼ぶ側が全員に resync を送る
	// （知らせを黙って捨てない。機能定義書 2.1「知らせる相手を調べられなかったとき」）。
	out := Updated{Profile: p, Changed: changed}
	if changed {
		// 確定のあとに続く動き：打ち切られない札で、確定を始めてから 15 秒の期限の中（DB 設計書 5.1。Q-284）。
		actx, cancel := db.AfterCommit(ctx)
		defer cancel()
		audience, aerr := audienceOf(actx, s.pool, userID)
		if aerr != nil {
			out.AudienceErr = aerr
		} else {
			out.Audience = audience
		}
	}
	return out, nil
}

// audienceOf は、userID のプロフィールが変わったことを知らせる相手を返す（F-03「すぐ届く知らせ」）。
// その人が入っている・入っていたワークスペースの、今 active のメンバーと、本人（ほかのタブ）。
func audienceOf(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, userID int64) ([]int64, error) {
	rows, err := q.Query(ctx,
		`SELECT $1::bigint
		 UNION
		 SELECT other.user_id FROM workspace_members mine
		   JOIN workspace_members other ON other.workspace_id = mine.workspace_id
		  WHERE mine.user_id = $1 AND other.status = 'active'`, userID)
	if err != nil {
		return nil, fmt.Errorf("知らせる相手を調べられません: %w", err)
	}
	return pgx.CollectRows(rows, pgx.RowTo[int64])
}

func sameString(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// AvatarUpload は、保存前のアバター。
type AvatarUpload struct {
	ID int64
}

// newObjectKey は、置き場での名前（推測できない乱数）。添付（a/…）と分けて v/… にする。
func newObjectKey() (string, error) {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("置き場の名前を作れません: %w", err)
	}
	return "v/" + hex.EncodeToString(b[:]), nil
}

// Upload は、選ばれた画像からアバターを作り、保存前のアバターとして持つ（F-03「アバターを選ぶ」。Q-207）。
//
// 体は 5MB（+1 バイト）まで読む。こえたら ErrAvatarTooLarge。アバターを作るのは 1 枚ずつ（Q-211）。
// 行を先、ファイルをあと（添付の Q-186 と同じ）：
//
//	① ready でない行を入れて確定（前の保存前のアバターは、まだ消さない。Q-230）
//	② 置き場に入れる
//	③ 自分の users の行に FOR NO KEY UPDATE を取り、行がまだあれば ready にして、本人のほかの行（前の保存前のアバター・
//	   古い入れかけ）を消す（トリガーで待ち行列へ）。自分より新しい行（あとから選び直した）があれば、自分を捨てる。
//	   行が消えていたら（その間に「画像を外す」・片づけ・新しいほうが先に ready になった）、入れたファイルを消す
//
// 本文は一時ファイルに受け取り、メモリーに載せるのは順番が来てから。待っても来なければ ErrUploadBusy。
// 同じ人の次のアップロードが来たら、こちらは打ち切って ErrUploadUnavailable（前に始めたほうは使わない。Q-230）。
func (s *Service) Upload(ctx context.Context, userID int64, body io.Reader) (AvatarUpload, error) {
	if s.store == nil {
		return AvatarUpload{}, ErrStorage
	}
	ctx, leave := s.gate.enter(ctx, userID)
	defer leave()
	up, err := s.upload(ctx, userID, body)
	// 同じ人の次のアップロードで打ち切られた：途中の片づけ（行・ファイル）は upload の中で済んでいる。
	if err != nil && errors.Is(context.Cause(ctx), errSuperseded) {
		if !expectedWhenSuperseded(err) {
			// 答えは「次が来た」に置きかえるが、裏で起きていた故障（DB・置き場・一時ファイル）は記録に残す。
			reqctx.LogFailure(ctx, slog.LevelError, "次のアバターが来て打ち切ったアップロードが、故障していました", err)
		}
		return AvatarUpload{}, ErrUploadUnavailable
	}
	return up, err
}

// expectedWhenSuperseded は、次のアバターが来た前のアップロードの失敗が、故障ではない（打ち切られただけ・画像の断り）かを返す。
// 断りを足したら、ここと、返事を決める httpapi の upload の両方に足す（片方だけだと TestRefusalListsMatch が落ちる）。
func expectedWhenSuperseded(err error) bool {
	for _, expected := range []error{
		context.Canceled, errSuperseded,
		ErrAvatarTooLarge, media.ErrUnsupported, media.ErrTooManyPixels, media.ErrAvatarTooManyPixels,
		ErrUploadBusy, ErrBadBody, ErrUploadUnavailable,
	} {
		if errors.Is(err, expected) {
			return true
		}
	}
	return false
}

// upload は、受け付けたあとの Upload の中身（①〜③）。
func (s *Service) upload(ctx context.Context, userID int64, body io.Reader) (AvatarUpload, error) {
	out, contentType, err := s.receiveAvatar(ctx, body)
	if err != nil {
		return AvatarUpload{}, err
	}

	key, err := newObjectKey()
	if err != nil {
		return AvatarUpload{}, err
	}

	// ①
	var id int64
	// 最後までやる 1 文（DB 設計書 5.1）：やめると、結果が分からないときに行だけが残る。
	// 最後までやれば、次の置き場への書きこみで打ち切りに気づき、行を消す。
	err = db.ScanToEnd(ctx, s.pool,
		`INSERT INTO avatar_uploads (user_id, object_key, content_type) VALUES ($1, $2, $3) RETURNING id`,
		[]any{userID, key, contentType}, &id)
	if err != nil {
		return AvatarUpload{}, fmt.Errorf("保存前のアバターを入れられません: %w", err)
	}

	deleteRow := func(ctx context.Context) bool {
		if _, err := db.ExecToEnd(ctx, s.pool, `DELETE FROM avatar_uploads WHERE id = $1`, id); err != nil {
			reqctx.LogFailure(ctx, slog.LevelWarn, "使わないアバターの行を消せませんでした。定期の片づけが消します", err, "avatar_upload", id)
			return false
		}
		return true
	}
	// ここから先で失敗したら、行を消す（置き場の名前は、トリガーで消す待ち行列に入る）。
	fail := func(cause error) (AvatarUpload, error) {
		cctx, cancel := db.KeepGoing(ctx, uploadFailCleanupTimeout)
		defer cancel()
		if deleteRow(cctx) {
			// 失敗と返っても、置き場には入ったかもしれない（添付の Upload と同じ）。
			if _, err := db.RequeueFile(cctx, s.pool, key); err != nil {
				reqctx.LogFailure(cctx, slog.LevelWarn, "使わないアバターの名前を、消す待ち行列に入れ直せませんでした", err, "key", key)
			}
		}
		return AvatarUpload{}, cause
	}
	// ②
	if err := s.store.Put(ctx, key, bytes.NewReader(out), int64(len(out)), contentType); err != nil {
		// 元の失敗を包んだまま返す。去ったことが原因なら打ち切りを含むので、記録されない（機能定義書 2.5）。
		return fail(fmt.Errorf("%w: %w", ErrStorage, err))
	}
	// ③ 1 つのトランザクションで「自分を ready にする」と「本人のほかの行を消す」をする。
	// users の行の鍵で、同じ人の ③ と保存（Save）を 1 つずつにする（ready の行が 2 つにならない。Q-207）。
	// 呼び出しが切られていたら確定しない（画面はもう返事を待っていないので、前の画像を消さない）。
	gone, superseded := false, false
	err = func() error {
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			return err
		}
		defer func() { _ = db.Rollback(ctx, tx) }()
		if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, userID); err != nil {
			return err
		}
		// あとから選び直したアップロード（番号が大きい）がもうあれば、自分は使われないので捨てる。
		// 新しいほうが失敗しても、前の保存前のアバターはここで消していないので残る。
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM avatar_uploads WHERE user_id = $1 AND id > $2)`, userID, id).Scan(&superseded); err != nil {
			return err
		}
		if superseded {
			return db.CommitOrStop(ctx, tx)
		}
		// 自分の行がまだあるかを先に確かめる（ないのに、ほかの行＝前の保存前のアバターを消さない）。
		var mine bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM avatar_uploads WHERE id = $1 AND NOT ready)`, id).Scan(&mine); err != nil {
			return err
		}
		if !mine {
			gone = true
			return db.CommitOrStop(ctx, tx)
		}
		// ほかの行を先に消してから ready にする（ready の行は 1 人 1 つの決まり avatar_uploads_one_ready があるため）。
		// 消すのは自分より前の行だけ（前の保存前のアバター・前に始めた入れかけ）。自分のあとに入った行（あとから選び直した）は
		// 消さない：そのほうが ③ に来たときに自分を消して ready になる（あとから選んだほうが勝つ）。
		if _, err := tx.Exec(ctx, `DELETE FROM avatar_uploads WHERE user_id = $1 AND id < $2`, userID, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE avatar_uploads SET ready = true WHERE id = $1`, id); err != nil {
			return err
		}
		// やめてよい確定（DB 設計書 5.1）：呼び出しが切られていたら確定しない（前の保存前のアバターを消さない。Q-207）。
		return db.CommitOrStop(ctx, tx)
	}()
	// 置き場に入れたあとで、使わずに終える（③ の失敗・呼び出しが切られた・新しいほうに負けた・行が消えていた）。
	// 行がまだあれば消したうえで、名前を待ち行列に入れ直してから、ここで置き場から消す（添付の Upload と同じ。DB 設計書 5.1）。
	// 確定の結果が分からない時は、ready になっているかもしれない。行が残っている・使っている名前なら、RequeueFile が入れないので、
	// 置き場からも消さない（行は、あとの片づけが名前と一緒に消す）。
	discard := func(cause error) (AvatarUpload, error) {
		cctx, cancel := db.KeepGoing(ctx, uploadDiscardTimeout)
		defer cancel()
		deleteRow(cctx)
		queued, qErr := db.RequeueFile(cctx, s.pool, key)
		// 入れ直しに失敗しても、自分の行が ready になっていないと分かっている時（負けた・行が消えていた）は、使っていないので消す。
		unused := queued || (qErr != nil && (superseded || gone))
		var rmErr error
		if unused {
			rmErr = s.store.Remove(cctx, key)
		}
		if qErr != nil && (!unused || rmErr != nil) {
			// 待ち行列にも入らず、置き場からも消していない。ファイルが残り続けるかもしれないので、黙らずに記録する。
			reqctx.LogFailure(cctx, slog.LevelError, "使わなかったアバターのファイルを、消せず、待ち行列にも入れられませんでした", qErr, "key", key, "remove_error", rmErr)
		}
		return AvatarUpload{}, cause
	}
	if err != nil {
		// 去ったことが原因なら、err は打ち切りを含む（記録しない）。本当の故障と重なったときは、故障のまま返して記録に残す（機能定義書 2.5）。
		return discard(fmt.Errorf("保存前のアバターを確定できません: %w", err))
	}
	if superseded || gone {
		return discard(ErrUploadUnavailable)
	}
	// 確定してから呼び出しが切られていたと分かった：画面はもう待っていないので、すぐ行を消す（DB 設計書 5.1 の D4）。
	if err := ctx.Err(); err != nil {
		return discard(err)
	}
	return AvatarUpload{ID: id}, nil
}

// receiveAvatar は、送られた画像を一時ファイルに受け取り、順番を待ってアバターを作る。
func (s *Service) receiveAvatar(ctx context.Context, body io.Reader) (out []byte, contentType string, err error) {
	file, n, err := tmpfile.Receive(body, media.MaxAvatarBytes)
	switch {
	case errors.Is(err, tmpfile.ErrDisk):
		return nil, "", err
	case err != nil:
		// 送られた本文を読めない（相手が途中で去った・壊れた送り方）。サーバーの失敗にしない（機能定義書 2.5）。
		return nil, "", fmt.Errorf("%w: %w", ErrBadBody, err)
	}
	defer file.Close()
	switch {
	case n > media.MaxAvatarBytes:
		return nil, "", ErrAvatarTooLarge
	case n == 0:
		return nil, "", media.ErrUnsupported
	}
	// 1 枚ずつ作る（待つ間に呼び出しが切られたら、やめる）。
	if err := s.gate.turn.Take(ctx); err != nil {
		if errors.Is(err, slots.ErrBusy) {
			return nil, "", ErrUploadBusy
		}
		return nil, "", err
	}
	return s.makeAvatarHeld(ctx, file)
}

// makeAvatarFunc は、アバターを作る関数（テストで panic をまねるために差しかえられる形にしてある）。
var makeAvatarFunc = media.MakeAvatar

// makeAvatarHeld は、順番を持ったまま、画像をメモリーに載せてアバターを作り、終わったら（panic でも）順番を返す。
// 順番が返らないと、そのあと全員のアップロードが順番待ちで止まり続けるため。
// 作る途中の panic（読み手の不具合など）は、記録に残し、その画像を使えないものとして断る。
func (s *Service) makeAvatarHeld(ctx context.Context, file io.Reader) (out []byte, contentType string, err error) {
	defer s.gate.turn.Give()
	defer func() {
		if r := recover(); r != nil {
			reqctx.LogFailure(ctx, slog.LevelError, "アバターを作る途中で panic しました", fmt.Errorf("panic: %v", r))
			out, contentType, err = nil, "", media.ErrUnsupported
		}
	}()
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, "", err
	}
	return makeAvatarFunc(data)
}

// RemoveUpload は、本人の保存前のアバターを消す（「画像を外す」・保存しないで離れた。もうない・ほかの人のものは何もしない）。
func (s *Service) RemoveUpload(ctx context.Context, userID, uploadID int64) error {
	// 最後までやる 1 文（DB 設計書 5.1）：本人が消すと決めたもの。
	_, err := db.ExecToEnd(ctx, s.pool, `DELETE FROM avatar_uploads WHERE id = $1 AND user_id = $2`, uploadID, userID)
	return err
}

// Image は、置き場から読むアバターの画像。
type Image struct {
	Object      storage.Object
	ContentType string
	// Key は、置き場での名前（画像の印 ETag に使う。名前が変われば中身も変わる）。
	Key string
}

// OpenUpload は、本人の保存前のアバター（見本）を開く。
func (s *Service) OpenUpload(ctx context.Context, userID, uploadID int64) (Image, error) {
	var img Image
	err := s.pool.QueryRow(ctx,
		`SELECT object_key, content_type FROM avatar_uploads WHERE id = $1 AND user_id = $2 AND ready`,
		uploadID, userID).Scan(&img.Key, &img.ContentType)
	if errors.Is(err, pgx.ErrNoRows) {
		return Image{}, ErrNotFound
	}
	if err != nil {
		return Image{}, err
	}
	return s.open(ctx, img, `SELECT EXISTS (SELECT 1 FROM avatar_uploads WHERE id = $1 AND object_key = $2)`, uploadID)
}

// OpenAvatar は、viewer が見られる人（Q-206）のアバターを開く。見られない・アバターがない＝ErrNotFound。
func (s *Service) OpenAvatar(ctx context.Context, viewerID, targetID int64) (Image, error) {
	var img Image
	err := s.pool.QueryRow(ctx,
		`SELECT u.avatar_key, u.avatar_content_type FROM users u
		  WHERE u.id = $2 AND u.avatar_key IS NOT NULL AND `+visibleSQL, viewerID, targetID).
		Scan(&img.Key, &img.ContentType)
	if errors.Is(err, pgx.ErrNoRows) {
		return Image{}, ErrNotFound
	}
	if err != nil {
		return Image{}, err
	}
	return s.open(ctx, img, `SELECT EXISTS (SELECT 1 FROM users WHERE id = $1 AND avatar_key = $2)`, targetID)
}

// open は、置き場から画像を開く。stillUsedSQL は、行 id がまだこの名前（img.Key）を指しているかを返す文。
func (s *Service) open(ctx context.Context, img Image, stillUsedSQL string, id int64) (Image, error) {
	if s.store == nil {
		return Image{}, ErrStorage
	}
	obj, err := s.store.Open(ctx, img.Key)
	if errors.Is(err, storage.ErrNotFound) {
		// 見られないものと同じ返事にする。ただし、行がまだこのファイルを指していれば故障なので、記録に残す
		// （行を読んだあとで本人が画像を変えた・外しただけなら、書かない）。相手が去っても、最後まで調べる。
		rctx, cancel := db.KeepGoing(ctx, fileRecheckTimeout)
		defer cancel()
		var used bool
		if qErr := s.pool.QueryRow(rctx, stillUsedSQL, id, img.Key).Scan(&used); qErr != nil {
			return Image{}, fmt.Errorf("ファイルのないアバターの行を確かめられません: %w", qErr)
		}
		if used {
			reqctx.LogFailure(ctx, slog.LevelError, "アバターの画像のファイルが、置き場にありません", err, "key", img.Key)
		}
		return Image{}, ErrNotFound
	}
	if err != nil {
		return Image{}, fmt.Errorf("%w: %w", ErrStorage, err)
	}
	img.Object = obj
	return img, nil
}
