// Package profile は、プロフィール（アバター・表示名・ステータス）を読む・変える（機能定義書の F-03）。
//
//   - 見られる人（Q-206）：本人と、同じワークスペースに入っている人・入っていた人。
//   - 保存は、送られた欄だけを変える（Q-200）。通ったら、版の番号（profile_version）を 1 進める（Q-208）。
//     画面が見ていた版と今の版がちがう保存は、断る。返事の来なかった保存は、Settle で「もう入れない」と決める（L-245）。
//   - アバターは、サーバーが 256×256 に書き出したものだけを置き場に置く（Q-201）。保存前のアバターは、
//     1 人がいくつも持てる（Q-908）。消えるのは、画面が手放した時・保存した時・24 時間の片づけの 3 つだけ。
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
	// ErrNoVersion は、保存・締めに、画面が見ていた版がない（0 以下もふくむ）。
	ErrNoVersion = errors.New("画面が見ていた版がありません")
	// ErrStorage は、置き場とやりとりできない。
	ErrStorage = errors.New("置き場とやりとりできません")
	// ErrAvatarTooLarge は、選んだ画像が 5MB をこえる。
	ErrAvatarTooLarge = errors.New("画像が大きすぎます")
	// ErrUploadBusy は、アバターを作る順番が、待っても来なかった（slots.TurnWait）。
	ErrUploadBusy = errors.New("アップロードが混み合っています")
	// ErrBadBody は、送られた画像の本文を読み切れなかった（相手が途中で去った・壊れた送り方）。送り方の誤り（400）。
	ErrBadBody = errors.New("送られた画像を読めません")
	// ErrTooManyMaking は、同じ人が、アバターを作る順番にもう maxMakingPerUser 個並べている。
	ErrTooManyMaking = errors.New("アバターを作る順番に、同じ人がもういくつも並んでいます")
)

// maxMakingPerUser は、1 人が同時に「作る順番」に並べる・作れるアバターの数（K8）。
// 作るのは全員で 1 枚ずつなので、1 人が送りの枠（10 本）の分だけ並べると、ほかの人が待ちきれずに断られる。
const maxMakingPerUser = 3

// UploadGate は、アバターを作る順番。受け口で 1 つだけ持ち、Service に渡す。
//   - turn：作るのは、サーバー全体で 1 枚ずつ（Q-211。開いたときの量は 1 枚で約 200MB まで。Q-231）
//   - making：人ごとの、順番に並んでいる・作っている数（maxMakingPerUser まで）
//
// 受け取り中の数はここでは絞らない。受け取り中と順番待ちはメモリーを使わない（一時ファイルに置く）ため。
type UploadGate struct {
	turn   *slots.Turn
	making *slots.Slots
}

// NewUploadGate は、順番を作る。
func NewUploadGate() *UploadGate {
	return newUploadGate(slots.TurnWait)
}

func newUploadGate(wait time.Duration) *UploadGate {
	return &UploadGate{turn: slots.NewTurn(1, wait), making: slots.New(maxMakingPerUser)}
}

// Turn は、アバターを作る順番（受け口のテストが、数を見る・先に使っておくために受け取る）。
func (g *UploadGate) Turn() *slots.Turn { return g.turn }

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
	// gate は、アバターを作る順番（Q-211）と、1 人が並べる数。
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

// StaleError は、保存した画面が見ていた版が古く、値もちがう（何も変えていない）。Profile は今のもの。
// 画面は、この版で送り直す。
type StaleError struct {
	Profile Profile
}

func (e *StaleError) Error() string { return "画面が見ていた版が古い" }

// Answer は、締めの答え（Q-998）。
type Answer string

const (
	// AnswerNotSaved は、その保存は入っていなかった。版を進めたので、あとから届いても入らない。
	AnswerNotSaved Answer = "not_saved"
	// AnswerSaved は、送った欄が今の値と全部同じ。
	AnswerSaved Answer = "saved"
	// AnswerUnknown は、版が進んでいて値もちがう（入ったあとほかで変わったのか、入らなかったのかは分からない。Q-1000）。
	AnswerUnknown Answer = "unknown"
)

// Settled は、締めの結果。
type Settled struct {
	Answer  Answer
	Profile Profile
}

// UpdateInput は、保存で送られた欄（nil の欄は変えない。Q-200）。締め（Settle）にも、確かめたい保存と同じものを渡す。
type UpdateInput struct {
	// BaseVersion は、画面が見ていた版。
	BaseVersion int64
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

// clean は、形を確かめ、名前とステータスを、保存する形に直して返す（前後の空白・NFC）。
// 保存と締めが同じ直し方をするために、1 つにしている（ちがうと、入った保存を「ちがう」と答える）。
func (in UpdateInput) clean() (UpdateInput, error) {
	if in.BaseVersion <= 0 {
		return in, ErrNoVersion
	}
	if in.DisplayName == nil && in.StatusEmoji == nil && in.StatusText == nil && in.Avatar == nil {
		return in, ErrNothingToSave
	}
	if in.Avatar != nil && (in.Avatar.Remove == (in.Avatar.UploadID != 0) || in.Avatar.UploadID < 0) {
		// 「外す」と「この画像にする」は、どちらか 1 つ。
		return in, ErrNothingToSave
	}
	if in.DisplayName != nil {
		v := names.Clean(*in.DisplayName)
		in.DisplayName = &v
	}
	if in.StatusText != nil {
		v := names.Clean(*in.StatusText)
		in.StatusText = &v
	}
	return in, nil
}

// check は、直したあとの入力を確かめる（いくつも間違いがあれば全部返す）。
func (in UpdateInput) check() FieldErrors {
	errs := FieldErrors{}
	if in.DisplayName != nil {
		if msg := auth.CheckDisplayName(*in.DisplayName); msg != "" {
			errs[FieldDisplayName] = msg
		}
	}
	if in.StatusText != nil {
		if msg := auth.CheckStatusText(*in.StatusText); msg != "" {
			errs[FieldStatusText] = msg
		}
	}
	if in.StatusEmoji != nil && *in.StatusEmoji != "" && !message.IsReactionEmoji(*in.StatusEmoji) {
		errs[FieldStatusEmoji] = msgBadEmoji
	}
	return errs
}

// saved は、今 DB に入っている値。
type saved struct {
	displayName, statusText string
	statusEmoji, avatarKey  *string
	avatarUploadID          *int64
	version                 int64
}

// lockSaved は、自分の users の行に鍵をかけて、今の値を読む（同じ人の保存・締め・アップロードを 1 つずつ並べる）。
func lockSaved(ctx context.Context, tx pgx.Tx, userID int64) (saved, error) {
	var cur saved
	err := tx.QueryRow(ctx,
		`SELECT display_name, status_emoji, status_text, avatar_key, avatar_upload_id, profile_version
		   FROM users WHERE id = $1 FOR NO KEY UPDATE`, userID).
		Scan(&cur.displayName, &cur.statusEmoji, &cur.statusText, &cur.avatarKey, &cur.avatarUploadID, &cur.version)
	if errors.Is(err, pgx.ErrNoRows) {
		return saved{}, ErrNotFound
	}
	return cur, err
}

// has は、送られた欄が、今の値と全部同じか（in は clean のあとのもの）。
func (cur saved) has(in UpdateInput) bool {
	if in.DisplayName != nil && *in.DisplayName != cur.displayName {
		return false
	}
	if in.StatusText != nil && *in.StatusText != cur.statusText {
		return false
	}
	if in.StatusEmoji != nil && !sameString(emojiColumn(*in.StatusEmoji), cur.statusEmoji) {
		return false
	}
	switch {
	case in.Avatar == nil:
		return true
	case in.Avatar.Remove:
		return cur.avatarKey == nil
	default:
		return cur.usesUpload(in.Avatar.UploadID)
	}
}

// usesUpload は、今のアバターが、そのアップロードのものか。
func (cur saved) usesUpload(uploadID int64) bool {
	return cur.avatarKey != nil && cur.avatarUploadID != nil && *cur.avatarUploadID == uploadID
}

// emojiColumn は、状態の絵文字を DB の列の形にする（"" は「なし」で、空 NULL）。
func emojiColumn(emoji string) *string {
	if emoji == "" {
		return nil
	}
	return &emoji
}

// bumpVersion は、版の番号を 1 進める。
func bumpVersion(ctx context.Context, tx pgx.Tx, userID int64) error {
	_, err := tx.Exec(ctx, `UPDATE users SET profile_version = profile_version + 1 WHERE id = $1`, userID)
	return err
}

func readProfile(ctx context.Context, tx pgx.Tx, userID int64) (Profile, error) {
	return scanProfile(tx.QueryRow(ctx, `SELECT `+profileColumns+` FROM users u WHERE u.id = $1`, userID))
}

// Settle は、返事の来なかった保存が「入ったか」を答え、まだなら、もう入らないようにする（Q-998。L-245）。
//
// 版は 1 回しか使えない（Update の②）。だから、版が同じなら、その保存はまだ入っていない。ここで版を進めれば、
// 止まっていた保存があとから届いても、版が古いので入らない。値がたまたま同じでも「入っていない」と答える。
//
// 入力の決まり（長さ・使えない文字）は確かめない：断られるはずの保存も「入っていない」と答えられるように、くらべるだけ。
// ほかの人への知らせは要らない（値は変わらない）。
func (s *Service) Settle(ctx context.Context, userID int64, in UpdateInput) (Settled, error) {
	in, err := in.clean()
	if err != nil {
		return Settled{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Settled{}, err
	}
	defer func() { _ = db.Rollback(ctx, tx) }()
	cur, err := lockSaved(ctx, tx, userID)
	if err != nil {
		return Settled{}, err
	}
	out := Settled{Answer: AnswerUnknown}
	switch {
	case cur.version == in.BaseVersion:
		out.Answer = AnswerNotSaved
		if err := bumpVersion(ctx, tx, userID); err != nil {
			return Settled{}, err
		}
	case cur.has(in):
		out.Answer = AnswerSaved
	}
	if out.Profile, err = readProfile(ctx, tx, userID); err != nil {
		return Settled{}, err
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Settled{}, err
	}
	return out, nil
}

// Update は、送られた欄だけを確かめて書き換える（F-03「保存」。DB 設計書「5. 同時」）。
//
//	① 入力を直して確かめる（いくつも間違いがあれば全部返す）
//	② 自分の users の行に FOR NO KEY UPDATE（同じ人の保存・アップロードを 1 つずつ並べる）。画面が見ていた版が
//	   今の版とちがえば、何も変えない：送られた欄が今の値と全部同じなら成功（同じ保存の 2 回目）、ちがえば StaleError。
//	   画面が「保存できませんでした」と出したあとで届いた保存が、あとから効くのを止める（L-245）
//	③ アバターを替えるなら、保存前のアバターの行に FOR UPDATE。使えなければ、何も変えずに断る
//	④ 変わる欄だけ書き換え、版の番号を 1 進める。値が変わらなくても進める（版は 1 回しか使えない。
//	   進めないと、同じ版の古い保存が、あとから届いて入る）
func (s *Service) Update(ctx context.Context, userID int64, in UpdateInput) (Updated, error) {
	in, err := in.clean()
	if err != nil {
		return Updated{}, err
	}
	if errs := in.check(); len(errs) > 0 {
		return Updated{}, errs
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Updated{}, err
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// ② 今の値を、鍵をかけて読む。
	cur, err := lockSaved(ctx, tx, userID)
	if err != nil {
		return Updated{}, err
	}
	if cur.version != in.BaseVersion {
		p, err := readProfile(ctx, tx, userID)
		if err != nil {
			return Updated{}, err
		}
		if cur.has(in) {
			return Updated{Profile: p}, nil
		}
		return Updated{}, &StaleError{Profile: p}
	}

	changed := false
	if in.DisplayName != nil && *in.DisplayName != cur.displayName {
		if _, err := tx.Exec(ctx, `UPDATE users SET display_name = $2 WHERE id = $1`, userID, *in.DisplayName); err != nil {
			return Updated{}, err
		}
		changed = true
	}
	if in.StatusText != nil && *in.StatusText != cur.statusText {
		if _, err := tx.Exec(ctx, `UPDATE users SET status_text = $2 WHERE id = $1`, userID, *in.StatusText); err != nil {
			return Updated{}, err
		}
		changed = true
	}
	if in.StatusEmoji != nil {
		next := emojiColumn(*in.StatusEmoji)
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
				if !cur.usesUpload(in.Avatar.UploadID) {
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
				// 使った行と、それより前に選んだ使える行を消す（Q-909）：止まっていた古い保存が、あとから届いても断れるように。
				// 番号は受け付けた順（Upload）。入れかけの行は消さない：まだ誰も保存を頼めないので、消しても守れるものがなく、
				// ほかのタブが送っている途中の画像を断ることになる。
				if _, err := tx.Exec(ctx,
					`DELETE FROM avatar_uploads WHERE user_id = $1 AND (id = $2 OR (id < $2 AND ready))`,
					userID, in.Avatar.UploadID); err != nil {
					return Updated{}, err
				}
				changed = true
			}
		}
	}

	// ④ 版の番号。
	if err := bumpVersion(ctx, tx, userID); err != nil {
		return Updated{}, err
	}
	p, err := readProfile(ctx, tx, userID)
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

// Upload は、選ばれた画像からアバターを作り、保存前のアバターとして持つ（F-03「アバターを選ぶ」。Q-908）。
//
// 体は 5MB（+1 バイト）まで読む。こえたら ErrAvatarTooLarge。アバターを作るのは 1 枚ずつ（Q-211）。
// 本文は一時ファイルに受け取り、メモリーに載せるのは順番が来てから。待っても来なければ ErrUploadBusy。
//
// 本人のほかの行は、読まない・消さない・打ち切らない。どちらが先に選んだものかをサーバーが当てると、
// 遅れて着いた古いアップロードが、あとから選んだ画像を消すため（L-163）。前の画像は、画面が手放した時に「消して」と頼む。
//
// 行を先、ファイルをあと（添付の Q-186 と同じ）：
//
//	⓪ 本文を受け取る前に、番号を取る。番号が「受け付けた順」になり、保存が「それより前に選んだもの」を消すのに使える（Q-909）。
//	   作り終えてから取ると、先に選んだ大きい画像の番号が、あとから選んだ小さい画像より大きくなる
//	① ready でない行を、その番号で入れて確定
//	② 置き場に入れる
//	③ 自分の行を ready にする。行が消えていたら（入れ替え中の古い版のサーバーが消した など）、入れたファイルを消す
func (s *Service) Upload(ctx context.Context, userID int64, body io.Reader) (AvatarUpload, error) {
	if s.store == nil {
		return AvatarUpload{}, ErrStorage
	}
	// ⓪
	var id int64
	if err := s.pool.QueryRow(ctx, `SELECT nextval(pg_get_serial_sequence('avatar_uploads', 'id'))`).Scan(&id); err != nil {
		return AvatarUpload{}, fmt.Errorf("保存前のアバターの番号を取れません: %w", err)
	}
	out, contentType, err := s.receiveAvatar(ctx, userID, body)
	if err != nil {
		return AvatarUpload{}, err
	}

	key, err := newObjectKey()
	if err != nil {
		return AvatarUpload{}, err
	}

	// ①
	// 最後までやる 1 文（DB 設計書 5.1）：やめると、結果が分からないときに行だけが残る。
	// 最後までやれば、次の置き場への書きこみで打ち切りに気づき、行を消す。
	_, err = db.ExecToEnd(ctx, s.pool,
		`INSERT INTO avatar_uploads (id, user_id, object_key, content_type) OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4)`,
		id, userID, key, contentType)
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
	// ③ 自分の 1 行だけを書き換える 1 文。送り始めたら最後までやる（DB 設計書 5.1）。
	tag, err := db.ExecToEnd(ctx, s.pool, `UPDATE avatar_uploads SET ready = true WHERE id = $1`, id)
	// 行が消えていた。
	gone := err == nil && tag.RowsAffected() == 0
	// 置き場に入れたあとで、使わずに終える（③ の失敗・呼び出しが切られた・行が消えていた）。
	// 行がまだあれば消したうえで、名前を待ち行列に入れ直してから、ここで置き場から消す（添付の Upload と同じ。DB 設計書 5.1）。
	// ③ の結果が分からない時は、ready になっているかもしれない。行が残っている・使っている名前なら、RequeueFile が入れないので、
	// 置き場からも消さない（行は、あとの片づけが名前と一緒に消す）。
	discard := func(cause error) (AvatarUpload, error) {
		cctx, cancel := db.KeepGoing(ctx, uploadDiscardTimeout)
		defer cancel()
		deleteRow(cctx)
		queued, qErr := db.RequeueFile(cctx, s.pool, key)
		// 入れ直しに失敗しても、行が消えていたと分かっている時は、使っていないので消す。
		unused := queued || (qErr != nil && gone)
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
		return discard(fmt.Errorf("保存前のアバターを使えるようにできません: %w", err))
	}
	if gone {
		return discard(ErrUploadUnavailable)
	}
	// ③ のあとで、呼び出しが切られていたと分かった：この番号を知る画面はないので、すぐ行を消す（DB 設計書 5.1 の D4）。
	if err := ctx.Err(); err != nil {
		return discard(err)
	}
	return AvatarUpload{ID: id}, nil
}

// receiveAvatar は、送られた画像を一時ファイルに受け取り、順番を待ってアバターを作る。
func (s *Service) receiveAvatar(ctx context.Context, userID int64, body io.Reader) (out []byte, contentType string, err error) {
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
	// 1 人が並べる数を、順番を取る前に数える。いっぱいなら待たせずに断る（前に並んだ分は、打ち切らない）。
	// 返すのは、順番を返したあと（makeAvatarHeld は、終わる時に順番を返す）。
	if !s.gate.making.Try(userID) {
		return nil, "", ErrTooManyMaking
	}
	defer s.gate.making.Release(userID)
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
// その番号がもう保存されて今のアバターになっていれば、その画像を返す：保存できているのに「使えなくなりました」と言わないため。
// 保存は、行を消すのと users を書き換えるのが同じまとまりなので、1 つの文で両方を読む（分けると、間に「ない」と答える）。
func (s *Service) OpenUpload(ctx context.Context, userID, uploadID int64) (Image, error) {
	var img Image
	err := s.pool.QueryRow(ctx,
		`SELECT object_key, content_type FROM avatar_uploads WHERE id = $1 AND user_id = $2 AND ready
		 UNION ALL
		 SELECT avatar_key, avatar_content_type FROM users WHERE id = $2 AND avatar_key IS NOT NULL AND avatar_upload_id = $1
		 LIMIT 1`,
		uploadID, userID).Scan(&img.Key, &img.ContentType)
	if errors.Is(err, pgx.ErrNoRows) {
		return Image{}, ErrNotFound
	}
	if err != nil {
		return Image{}, err
	}
	return s.open(ctx, img, `SELECT EXISTS (SELECT 1 FROM avatar_uploads WHERE id = $1 AND object_key = $2)
		OR EXISTS (SELECT 1 FROM users WHERE avatar_upload_id = $1 AND avatar_key = $2)`, uploadID)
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
