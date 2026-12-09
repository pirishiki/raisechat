package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// 時間と回数の決まり（機能定義書の F-02）。
const (
	// SessionLifetime は、ログインの続く長さ。使うたびに、そこからこの長さにのびる。
	SessionLifetime = 30 * 24 * time.Hour
	// 札の期限をのばすのは、前にのばしてからこれだけたったあと。
	// 呼び出しのたびに DB を書き換えると重いので、1 時間に 1 回までにする。
	sessionRenewAfter = time.Hour

	// 続けてこの回数間違えたら止める。
	maxLoginFailures = 5
	// 止める長さ。
	lockDuration = 15 * time.Minute
	// 最後の間違いからこれだけたったら、回数を 0 として数え直す。
	failureWindow = 15 * time.Minute
	// 間違いの記録を残す長さ。これより古く、止めてもいない行は片づける。
	failureKeep = 24 * time.Hour
	// 片づけで札を消すのは、期限からこれだけたったあと。
	// サーバーが 2 つあって時計が少しずれていても、進んでいるほうが、まだ使える札を消さないようにする。
	// 切れた札は、確かめるときに毎回期限を見て断っているので、消すのが遅れても使えるようにはならない。
	cleanupGrace = time.Hour

	// 片づけを動かす間隔。
	cleanupInterval = 24 * time.Hour
	// 片づけに失敗したとき、次に試すまでの間隔。
	cleanupRetryInterval = time.Hour

	// パスワードの計算を同時に動かす数。1 回で 19MiB のメモリーを使うので、
	// 大ぜいが同時にログインしてもメモリーを使い切らないように、順番待ちにする。
	hashSlots = 4
)

// PostgreSQL の「重なり禁止に当たった」というエラーの番号。
const pgUniqueViolation = "23505"

// ErrInvalidCredentials は、ユーザー ID かパスワードが違うとき。どちらが違うかは分けない。
var ErrInvalidCredentials = errors.New("ユーザー ID かパスワードが違います")

// ErrNoSession は、ログインの札がない・切れている・ログアウト済みのとき。
var ErrNoSession = errors.New("ログインしていません")

// LockedError は、間違いが続いてログインを止めているとき。
type LockedError struct {
	// RetryAfter は、また試せるようになるまでの長さ。
	RetryAfter time.Duration
}

func (e *LockedError) Error() string {
	return fmt.Sprintf("ログインを止めています（あと %s）", e.RetryAfter)
}

// ValidationError は、入力が決まりに合わないとき。
type ValidationError struct {
	Fields FieldErrors
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("入力が決まりに合いません: %v", map[string]string(e.Fields))
}

// User は、ログインしている人。
type User struct {
	ID          int64
	LoginID     string
	DisplayName string
}

// Session は、ログインの札。Token はブラウザに渡すもので、DB には置かない。
type Session struct {
	Token     string
	ExpiresAt time.Time
}

// Service は、登録・ログイン・ログアウトの処理。
type Service struct {
	pool   *pgxpool.Pool
	params HashParams
	now    func() time.Time
	// パスワードの計算の順番待ち。入れられたら計算してよく、終わったら取り出す。
	slots chan struct{}
	// 登録のない ID でログインされたときに、代わりに確かめる相手。
	// 登録のある ID と同じだけ時間をかけて、かかった時間から ID があるかどうかを分からなくする。
	// 気をつけること：計算の重さ（HashParams）をあとで変えるときは、前の重さで登録した人のパスワードを
	// ログインのときに新しい重さで作り直す仕組みも一緒に入れる。そうしないと、古い人だけ計算の時間が違い、
	// 「登録のある ID」だと分かってしまう。
	dummyHash string
	// パスワードの計算をした回数。テストで「試せたのは 5 回まで」「登録のない ID でも計算した」を確かめるのに使う。
	verifyCount atomic.Int64
}

// NewService は Service を作る。now は「今の時刻」を返す関数（テストでは時刻を進められるものを渡す）。
func NewService(pool *pgxpool.Pool, params HashParams, now func() time.Time) (*Service, error) {
	dummy := make([]byte, 16)
	if _, err := rand.Read(dummy); err != nil {
		return nil, fmt.Errorf("乱数を作れません: %w", err)
	}
	dummyHash, err := hashPassword(hex.EncodeToString(dummy), params)
	if err != nil {
		return nil, err
	}
	return &Service{
		pool:      pool,
		params:    params,
		now:       now,
		slots:     make(chan struct{}, hashSlots),
		dummyHash: dummyHash,
	}, nil
}

// acquireSlot は、パスワードの計算の順番を待つ。返ってきた関数を呼ぶと、順番を譲る。
func (s *Service) acquireSlot(ctx context.Context) (func(), error) {
	select {
	case s.slots <- struct{}{}:
		return func() { <-s.slots }, nil
	case <-ctx.Done():
		// 待っている間に、相手がいなくなった。
		return nil, ctx.Err()
	}
}

// Signup は、新しく登録して、ログインした状態にする（F-01）。
// 入力が決まりに合わない・ID がもう使われているときは *ValidationError を返す。
func (s *Service) Signup(ctx context.Context, in SignupInput) (User, Session, error) {
	clean, fieldErrs := validateSignup(in)
	if len(fieldErrs) > 0 {
		return User{}, Session{}, &ValidationError{Fields: fieldErrs}
	}

	release, err := s.acquireSlot(ctx)
	if err != nil {
		return User{}, Session{}, err
	}
	hash, err := hashPassword(clean.Password, s.params)
	// DB を待つ間は順番を持たない（ほかの人の計算を止めない）。
	release()
	if err != nil {
		return User{}, Session{}, err
	}

	// ユーザーを作るのと札を作るのを、1 つのまとまり（トランザクション）にする。
	// 「登録はできたのにログインできていない」という半分の状態を作らない。
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return User{}, Session{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	user := User{LoginID: clean.LoginID, DisplayName: clean.DisplayName}
	err = tx.QueryRow(ctx,
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id`,
		clean.LoginID, hash, clean.DisplayName).Scan(&user.ID)
	if err != nil {
		// 同じ ID の人がもういる。先に「いるか」を調べる作りにすると、2 人が同時に登録したときに
		// 2 人とも「いない」と見てしまうので、DB の重なり禁止に任せて、その結果を見る（D-03）。
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == pgUniqueViolation {
			return User{}, Session{}, &ValidationError{Fields: FieldErrors{FieldLoginID: msgLoginIDTaken}}
		}
		return User{}, Session{}, fmt.Errorf("ユーザーを作れません: %w", err)
	}

	session, err := insertSession(ctx, tx, user.ID, s.now())
	if err != nil {
		return User{}, Session{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return User{}, Session{}, fmt.Errorf("登録を確定できません: %w", err)
	}
	return user, session, nil
}

// Login は、ユーザー ID とパスワードを確かめて、ログインの札を作る（F-02）。
// oldToken は、今ブラウザが持っている札（なければ空）。ログインできたら、古い札は捨てる。
// 違うときは ErrInvalidCredentials、止めているときは *LockedError を返す。
func (s *Service) Login(ctx context.Context, rawLoginID, rawPassword, oldToken string) (User, Session, error) {
	loginID := NormalizeLoginID(rawLoginID)
	// 決まりに合わない ID は、登録されているはずがない。記録せずに断る
	// （でたらめな文字を送り続けられても、間違いの記録が増え続けないように）。
	if !ValidLoginID(loginID) {
		return User{}, Session{}, ErrInvalidCredentials
	}
	password := NormalizePassword(rawPassword)

	// パスワードの計算の順番を、DB の鍵より先に取る。
	// 逆にすると、順番を待っている間ずっと DB のつなぎと鍵を持ったままになる。
	release, err := s.acquireSlot(ctx)
	if err != nil {
		return User{}, Session{}, err
	}
	defer release()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return User{}, Session{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 間違いの記録の行を、なければ作り、あれば鍵をかけて読む。1 つの文でやる。
	// 「DO UPDATE SET login_id = 同じ値」は中身を変えないが、行に鍵をかけて RETURNING で読めるようにするためのもの。
	// 鍵はこのトランザクションが終わるまで持つ。同じ ID のログインが同時に来ても、ここで 1 つずつ順番になり、
	// 「まだ 4 回」と見た人が何人も同時にパスワードを試す、ということが起きない。
	var (
		failCount    int
		lockedUntil  *time.Time
		lastFailedAt time.Time
	)
	err = tx.QueryRow(ctx,
		`INSERT INTO login_failures (login_id, fail_count, last_failed_at) VALUES ($1, 0, $2)
		 ON CONFLICT (login_id) DO UPDATE SET login_id = EXCLUDED.login_id
		 RETURNING fail_count, locked_until, last_failed_at`,
		loginID, s.now()).Scan(&failCount, &lockedUntil, &lastFailedAt)
	if err != nil {
		return User{}, Session{}, fmt.Errorf("間違いの記録を読めません: %w", err)
	}

	// 時刻は、鍵を取ったあとに読む（鍵を待っている間に進んだ分を入れるため）。
	now := s.now()

	// 止めている間は、パスワードを確かめずに断る（正しいパスワードでも入れない）。
	// ここで終わると、上で作ったばかりの行も取り消されるが、止めているなら行は前からあるので困らない。
	if lockedUntil != nil && lockedUntil.After(now) {
		return User{}, Session{}, &LockedError{RetryAfter: lockedUntil.Sub(now)}
	}
	// 最後の間違いから時間がたっていたら、数え直す。
	if now.Sub(lastFailedAt) >= failureWindow {
		failCount = 0
	}

	var (
		user User
		hash string
	)
	found := true
	err = tx.QueryRow(ctx,
		`SELECT id, login_id, display_name, password_hash FROM users WHERE login_id = $1`,
		loginID).Scan(&user.ID, &user.LoginID, &user.DisplayName, &hash)
	if errors.Is(err, pgx.ErrNoRows) {
		// 登録のない ID。ここで帰らず、偽物の相手で同じ計算をする。
		found = false
		hash = s.dummyHash
	} else if err != nil {
		return User{}, Session{}, fmt.Errorf("ユーザーを読めません: %w", err)
	}

	match := false
	// 大きすぎるパスワードは、登録できないので合うはずがない。計算せずに「違う」とする。
	if len(password) <= maxFieldBytes {
		s.verifyCount.Add(1)
		match, err = verifyPassword(hash, password)
		if err != nil {
			return User{}, Session{}, err
		}
	}

	if !found || !match {
		failCount++
		if failCount >= maxLoginFailures {
			// 5 回目。ここから止める。
			until := now.Add(lockDuration)
			if _, err := tx.Exec(ctx,
				`UPDATE login_failures SET fail_count = $2, last_failed_at = $3, locked_until = $4 WHERE login_id = $1`,
				loginID, failCount, now, until); err != nil {
				return User{}, Session{}, fmt.Errorf("間違いの記録を書けません: %w", err)
			}
			if err := tx.Commit(ctx); err != nil {
				return User{}, Session{}, fmt.Errorf("間違いの記録を確定できません: %w", err)
			}
			return User{}, Session{}, &LockedError{RetryAfter: lockDuration}
		}
		if _, err := tx.Exec(ctx,
			`UPDATE login_failures SET fail_count = $2, last_failed_at = $3, locked_until = NULL WHERE login_id = $1`,
			loginID, failCount, now); err != nil {
			return User{}, Session{}, fmt.Errorf("間違いの記録を書けません: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return User{}, Session{}, fmt.Errorf("間違いの記録を確定できません: %w", err)
		}
		return User{}, Session{}, ErrInvalidCredentials
	}

	// 成功。間違いの記録を消し、古い札を捨て、新しい札を作る。全部まとめて確定する。
	if _, err := tx.Exec(ctx, `DELETE FROM login_failures WHERE login_id = $1`, loginID); err != nil {
		return User{}, Session{}, fmt.Errorf("間違いの記録を消せません: %w", err)
	}
	if oldToken != "" {
		if _, err := tx.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, hashToken(oldToken)); err != nil {
			return User{}, Session{}, fmt.Errorf("古い札を消せません: %w", err)
		}
	}
	session, err := insertSession(ctx, tx, user.ID, now)
	if err != nil {
		return User{}, Session{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return User{}, Session{}, fmt.Errorf("ログインを確定できません: %w", err)
	}
	return user, session, nil
}

// Logout は、その札だけを使えなくする（その端末だけのログアウト）。
// もう使えない札でも、エラーにしない（2 回押しても同じ結果になる）。
func (s *Service) Logout(ctx context.Context, token string) error {
	if token == "" {
		return nil
	}
	if _, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, hashToken(token)); err != nil {
		return fmt.Errorf("札を消せません: %w", err)
	}
	return nil
}

// SessionAlive は、札がまだ使えるかを返す。期限はのばさない。
// つなぎっぱなしの線（WebSocket）が、つないだあとで札が使えなくなっていないかを確かめるのに使う
// （線がつながっているだけで、ログインがいつまでも続くことがないように）。
func (s *Service) SessionAlive(ctx context.Context, token string) (bool, error) {
	if token == "" {
		return false, nil
	}
	var alive bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM sessions WHERE token_hash = $1 AND expires_at > $2)`,
		hashToken(token), s.now()).Scan(&alive)
	if err != nil {
		return false, fmt.Errorf("札を読めません: %w", err)
	}
	return alive, nil
}

// Authenticate は、札からログインしている人を調べる。使えない札なら ErrNoSession を返す。
// 期限をのばしたときは、のばしたあとの期限を renewed に入れて返す（のばしていなければ nil）。
// 呼ぶ側は、ブラウザの持つ札の期限も同じだけのばす。
func (s *Service) Authenticate(ctx context.Context, token string) (user User, renewed *time.Time, err error) {
	if token == "" {
		return User{}, nil, ErrNoSession
	}
	tokenHash := hashToken(token)
	now := s.now()

	var expiresAt time.Time
	err = s.pool.QueryRow(ctx,
		`SELECT u.id, u.login_id, u.display_name, s.expires_at
		   FROM sessions s JOIN users u ON u.id = s.user_id
		  WHERE s.token_hash = $1 AND s.expires_at > $2`,
		tokenHash, now).Scan(&user.ID, &user.LoginID, &user.DisplayName, &expiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return User{}, nil, ErrNoSession
	}
	if err != nil {
		return User{}, nil, fmt.Errorf("札を読めません: %w", err)
	}

	// 使うたびに期限をのばす（F-02）。ただし、前にのばしてから 1 時間たっていないときは書かない。
	newExpiresAt := now.Add(SessionLifetime)
	if newExpiresAt.Sub(expiresAt) >= sessionRenewAfter {
		// 読んでからここまでの間にログアウトされていたら、行はもうない。そのときは何も変わらず、のばさない。
		// 期限は、のびる向きにだけ書く（同時に来た別の呼び出しが、先にもっと先までのばしていても戻さない）。
		tag, err := s.pool.Exec(ctx,
			`UPDATE sessions SET expires_at = $2 WHERE token_hash = $1 AND expires_at < $2`,
			tokenHash, newExpiresAt)
		if err != nil {
			return User{}, nil, fmt.Errorf("札の期限をのばせません: %w", err)
		}
		if tag.RowsAffected() == 1 {
			renewed = &newExpiresAt
		}
	}
	return user, renewed, nil
}

// Cleanup は、期限の切れた札と、古い間違いの記録を消す。1 日 1 回動かす。
func (s *Service) Cleanup(ctx context.Context) error {
	now := s.now()
	if _, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE expires_at <= $1`, now.Add(-cleanupGrace)); err != nil {
		return fmt.Errorf("切れた札を消せません: %w", err)
	}
	// 止めている最中の行は消さない（消すと、止めたはずの ID でまた試せてしまう）。
	if _, err := s.pool.Exec(ctx,
		`DELETE FROM login_failures WHERE last_failed_at < $1 AND (locked_until IS NULL OR locked_until <= $2)`,
		now.Add(-failureKeep), now); err != nil {
		return fmt.Errorf("古い間違いの記録を消せません: %w", err)
	}
	return nil
}

// RunCleanupLoop は、すぐに 1 回、そのあとは 1 日に 1 回、片づけを動かす。ctx が終わると帰る。
// 失敗しても止まらず、1 時間後にもう一度試す。
func (s *Service) RunCleanupLoop(ctx context.Context) {
	runLoop(ctx, s.Cleanup, cleanupInterval, cleanupRetryInterval)
}

// runLoop は、work を繰り返し動かす。成功したら interval 後、失敗したら retry 後に、次を動かす。
func runLoop(ctx context.Context, work func(context.Context) error, interval, retry time.Duration) {
	for {
		// 1 回の作業が、いつまでも終わらないことがないようにする。
		workCtx, cancel := context.WithTimeout(ctx, time.Minute)
		err := work(workCtx)
		cancel()

		wait := interval
		if err != nil {
			if ctx.Err() != nil {
				// 止める合図で途中になっただけ。
				return
			}
			slog.Error("片づけに失敗しました。あとでもう一度試します", "error", err, "retry_after", retry.String())
			wait = retry
		}

		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// insertSession は、新しい札を作って DB に入れる。
func insertSession(ctx context.Context, tx pgx.Tx, userID int64, now time.Time) (Session, error) {
	// 札は、当てられないだけの長さのでたらめな値（32 バイト）。
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return Session{}, fmt.Errorf("札を作れません: %w", err)
	}
	session := Session{
		Token:     base64.RawURLEncoding.EncodeToString(raw),
		ExpiresAt: now.Add(SessionLifetime),
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`,
		hashToken(session.Token), userID, session.ExpiresAt); err != nil {
		return Session{}, fmt.Errorf("札を入れられません: %w", err)
	}
	return session, nil
}

// hashToken は、札を DB に置く形（元に戻せない形）に変える。
// 札は十分長いでたらめな値なので、パスワードのような重い計算は要らない。
func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
