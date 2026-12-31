package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/slots"
	"github.com/pirishiki/raisechat/server/internal/userlimit"
)

// ログインの札を入れる Cookie（クッキー）の名前。
// 本番（HTTPS）では、頭に __Host- を付ける。この名前の Cookie は、ブラウザが
// 「HTTPS で・この場所そのものから・Path=/ で」入れたものしか受け取らない。
// 同じ親ドメインのとなりのサイト（別のサブドメイン）から、偽の札を差し込まれるのを防ぐ。
// 手元（HTTP）ではこの名前を使えないので、付けない。
const (
	sessionCookieName       = "raisechat_session"
	secureSessionCookieName = "__Host-raisechat_session"
)

// 受け付ける入力の大きさの上限。登録の入力は、一番大きくても 3KB ほど。
const maxBodyBytes = 16 * 1024

// 返事に入れる、エラーの種類。画面は、この種類を見て出す文や動きを決める。
const (
	codeValidation         = "validation"          // 入力が決まりに合わない（fields に入力ごとの理由）
	codeInvalidCredentials = "invalid_credentials" // ユーザー ID かパスワードが違う
	codeLocked             = "locked"              // 間違いが続いて止めている（retry_after_seconds に残り）
	codeLoginUnavailable   = "login_unavailable"   // 間違いの数を確かめられないので、今はログインさせられない
	codeUnauthenticated    = "unauthenticated"     // ログインしていない
	codeAlreadyLoggedIn    = "already_logged_in"   // もうログインしている
	codeBadRequest         = "bad_request"         // 送られたものが読めない
	codeCrossOrigin        = "cross_origin"        // よそのサイトのページからの呼び出し
	codeInternal           = "internal"            // サーバーの中の失敗
)

type errorResponse struct {
	Code    string            `json:"code"`
	Message string            `json:"message"`
	Fields  map[string]string `json:"fields,omitempty"`
	// また試せるようになるまでの秒数（code が locked のとき）。
	RetryAfterSeconds int `json:"retry_after_seconds,omitempty"`
	// 送信を「入っていない」「見つからない」で断るとき、同じ送信がもう届いていたか・届いたあとに消されていたか（L-139・Q-690）。
	// 本人の送信のことだけ。文の中身や番号は返さない。
	Delivered bool `json:"delivered,omitempty"`
	Deleted   bool `json:"deleted,omitempty"`
	// 少し前に作っていた、同じもの（code が recent_same のとき。L-105）。作った本人にだけ返す。
	Existing *existingResponse `json:"existing,omitempty"`
	// 自分の今のプロフィール（code が profile_stale のとき。L-245）。
	Profile *profileResponse `json:"profile,omitempty"`
}

// existingResponse は、少し前に作っていた、同じもの。招待リンクでは、番号だけ（リンクの文字は返さない）。
type existingResponse struct {
	ID                    int64  `json:"id"`
	Name                  string `json:"name,omitempty"`
	GeneralConversationID int64  `json:"general_conversation_id,omitempty"`
}

type userResponse struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
}

type sessionResponse struct {
	User userResponse `json:"user"`
}

func toUserResponse(u auth.User) userResponse {
	return userResponse{ID: u.ID, LoginID: u.LoginID, DisplayName: u.DisplayName}
}

type authHandlers struct {
	service      *auth.Service
	cookieSecure bool
	// つなぎっぱなしの線の集まり。札を使えなくしたとき、その札の線を閉じるのに使う。
	hub *realtime.Hub
	// 人ごとの操作の回数。nil なら上限なし（Options.UserLimitsOff）。
	limits *userlimit.Limiter
	// reads・sends は、ログインした人ごとの、同時に進める読み込み・アップロードの枠（user_slots.go）。nil なら制限しない。
	reads, sends *slots.Slots
}

// closeSessionLines は、その札でつないでいた線を閉じる（機能定義書の 2.1「ログアウトしたとき」）。
// 閉じないと、ログアウトしたあとも、開いたままの別のタブに知らせが届き続ける。
func (a *authHandlers) closeSessionLines(token string) {
	if a.hub != nil {
		a.hub.CloseSession(sessionKey(token))
	}
}

// cookieName は、今の設定で使う札の名前を返す。
func (a *authHandlers) cookieName() string {
	if a.cookieSecure {
		return secureSessionCookieName
	}
	return sessionCookieName
}

type signupRequest struct {
	LoginID     string `json:"login_id"`
	Password    string `json:"password"`
	DisplayName string `json:"display_name"`
}

// signup は、新規登録（F-01）。成功したら、ログインした状態にして 201 を返す。
func (a *authHandlers) signup(w http.ResponseWriter, r *http.Request) {
	var req signupRequest
	if !decodeBody(w, r, &req) {
		return
	}

	// もうログインしている人（別のタブでログインした、古い登録の画面など）は、登録せずに知らせる。
	// 黙って別のアカウントを作って入れ替えると、今のログインが知らないうちに変わってしまう。
	_, loggedIn, err := a.currentUser(w, r)
	if err != nil {
		writeInternalError(w, r, "札を確かめられませんでした", err)
		return
	}
	if loggedIn {
		writeError(w, http.StatusConflict, errorResponse{Code: codeAlreadyLoggedIn, Message: "もうログインしています"})
		return
	}

	user, session, err := a.service.Signup(r.Context(), auth.SignupInput{
		LoginID:     req.LoginID,
		Password:    req.Password,
		DisplayName: req.DisplayName,
	})
	var verr *auth.ValidationError
	switch {
	case errors.As(err, &verr):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{
			Code:    codeValidation,
			Message: "入力を確かめてください",
			Fields:  verr.Fields,
		})
		return
	case err != nil:
		writeInternalError(w, r, "登録に失敗しました", err)
		return
	}

	// ブラウザが持っていた古い札（上で「使えない」と分かったもの）の線が残っていれば、閉じる。
	// ログインのときと同じ形にそろえる（定期の確かめを待たずに、すぐ閉じる）。
	a.closeSessionLines(a.sessionToken(r))
	a.setSessionCookie(w, session.Token, session.ExpiresAt)
	writeJSON(w, http.StatusCreated, sessionResponse{User: toUserResponse(user)})
}

type loginRequest struct {
	LoginID  string `json:"login_id"`
	Password string `json:"password"`
}

// login は、ログイン（F-02）。
func (a *authHandlers) login(w http.ResponseWriter, r *http.Request) {
	var req loginRequest
	if !decodeBody(w, r, &req) {
		return
	}

	// もうログインしている人（別のタブでログインした、古いログインの画面など）は、ログインし直さずに知らせる。
	// そのまま通すと、先にログインしたタブは前の人の画面のまま、札だけが別の人に入れ替わる。
	_, loggedIn, err := a.currentUser(w, r)
	if err != nil {
		writeInternalError(w, r, "札を確かめられませんでした", err)
		return
	}
	if loggedIn {
		writeError(w, http.StatusConflict, errorResponse{Code: codeAlreadyLoggedIn, Message: "もうログインしています"})
		return
	}

	// 今ブラウザが持っている札（上で「使えない」と分かったもの）。ログインできたら、古い札として捨てる。
	oldToken := a.sessionToken(r)

	user, session, err := a.service.Login(r.Context(), req.LoginID, req.Password, oldToken)
	var locked *auth.LockedError
	switch {
	case errors.Is(err, auth.ErrInvalidCredentials):
		writeError(w, http.StatusUnauthorized, errorResponse{
			Code:    codeInvalidCredentials,
			Message: "ユーザー ID かパスワードが違います",
		})
		return
	case errors.As(err, &locked):
		// 残りの秒数は切り上げる（0.4 秒残っているのに「0 秒」と言わない）。
		seconds := int(math.Ceil(locked.RetryAfter.Seconds()))
		writeError(w, http.StatusTooManyRequests, errorResponse{
			Code:              codeLocked,
			Message:           "間違いが続いたため、ログインを止めています",
			RetryAfterSeconds: max(seconds, 1),
		})
		return
	case errors.Is(err, auth.ErrLoginUnavailable):
		// 間違いの数を確かめられない・書けない（Redis に届かない）。パスワードが合っていたかどうかは、答えない
		// （確かめる前に届かなかったときも、確かめたあとで書けなかったときも、同じ返事にする）。
		// 元の理由（つながらない・返事が遅い、など）は、画面には出さず、ログにだけ残す。
		// 相手がいなくなったのが原因なら書かない（返事は見張りが 499 にする。Q-283）。Redis が本当に止まっていれば Warn（F-02）。
		reqctx.LogFailure(r.Context(), slog.LevelWarn, "間違いの数を確かめられないので、ログインを止めました", err)
		writeError(w, http.StatusServiceUnavailable, errorResponse{
			Code:    codeLoginUnavailable,
			Message: "今はログインできません。少ししてから、もう一度「ログイン」を押してください。",
		})
		return
	case err != nil:
		writeInternalError(w, r, "ログインに失敗しました", err)
		return
	}

	// 古い札は、ログインのときに DB から消した。その札の線が残っていれば、閉じる。
	a.closeSessionLines(oldToken)
	a.setSessionCookie(w, session.Token, session.ExpiresAt)
	writeJSON(w, http.StatusOK, sessionResponse{User: toUserResponse(user)})
}

// logout は、この端末だけログアウトする（F-02）。
// もうログアウトしていても、同じ返事（204）を返す。
func (a *authHandlers) logout(w http.ResponseWriter, r *http.Request) {
	// 古い画面（前の人のままの画面）の「ログアウト」で、別のタブでログインし直した新しい人を
	// ログアウトさせない。画面が思っている人と札の人が違えば、断って知らせる。
	// 確かめるのは、画面が番号を付けてきたときだけ（付いていなければ、前と同じ動き）。
	if r.Header.Get(expectedUserHeader) != "" {
		user, loggedIn, err := a.currentUser(w, r)
		if err != nil {
			writeInternalError(w, r, "札を確かめられませんでした", err)
			return
		}
		if loggedIn && !checkExpectedUser(w, r, user) {
			return
		}
	}
	token := a.sessionToken(r)
	if err := a.service.Logout(r.Context(), token); err != nil {
		// 札を消せなかった。ここでブラウザの札だけ消すと、画面は「ログアウトした」と見えるのに
		// サーバーには使える札が残る。消さずに失敗を返して、もう一度押してもらう。
		writeInternalError(w, r, "ログアウトに失敗しました", err)
		return
	}
	a.closeSessionLines(token)
	a.clearSessionCookie(w)
	w.WriteHeader(http.StatusNoContent)
}

// me は、ログインしている人を返す。ログインしていなければ 401。
func (a *authHandlers) me(w http.ResponseWriter, r *http.Request) {
	// ここでは、「画面が思っている人と同じか」（checkExpectedUser）を確かめない。
	// この呼び出しは、画面が「今は誰か」を知るためのもの。人が変わっていたら、新しい人を返す。
	user, loggedIn, err := a.currentUser(w, r)
	if err != nil {
		// DB の失敗などで確かめられない。「ログインしていない」と答えると、
		// ログインしている人までログインの画面に移してしまうので、失敗として返す。
		writeInternalError(w, r, "札を確かめられませんでした", err)
		return
	}
	if !loggedIn {
		writeUnauthenticated(w)
		return
	}
	writeJSON(w, http.StatusOK, sessionResponse{User: toUserResponse(user)})
}

// currentUser は、呼び出しに付いている札から、ログインしている人を調べる。
// 札の期限をのばしたときは、ブラウザの札の期限も同じだけのばす。
// 札が使えないときは、ブラウザの札を消して false を返す。
// 確かめられなかったとき（DB の失敗など）は、エラーを返す。「ログインしていない」とは分ける。
func (a *authHandlers) currentUser(w http.ResponseWriter, r *http.Request) (auth.User, bool, error) {
	token := a.sessionToken(r)
	if token == "" {
		return auth.User{}, false, nil
	}
	user, renewed, err := a.service.Authenticate(r.Context(), token)
	if errors.Is(err, auth.ErrNoSession) {
		a.clearSessionCookie(w)
		return auth.User{}, false, nil
	}
	if err != nil {
		return auth.User{}, false, err
	}
	if renewed != nil {
		a.setSessionCookie(w, token, *renewed)
	}
	return user, true, nil
}

// sessionToken は、呼び出しに付いている札を返す。なければ空。
func (a *authHandlers) sessionToken(r *http.Request) string {
	c, err := r.Cookie(a.cookieName())
	if err != nil {
		return ""
	}
	return c.Value
}

// setSessionCookie は、ブラウザに札を持たせる。
func (a *authHandlers) setSessionCookie(w http.ResponseWriter, token string, expiresAt time.Time) {
	http.SetCookie(w, &http.Cookie{
		Name:    a.cookieName(),
		Value:   token,
		Path:    "/",
		Expires: expiresAt,
		// 画面のプログラム（JavaScript）から読めないようにする。
		// 画面に悪いプログラムを入れられても、札を持ち出されない。
		HttpOnly: true,
		// HTTPS のときだけ送る（本番）。通信をのぞかれても札が見えない。
		Secure: a.cookieSecure,
		// よそのサイトのページから送らせた呼び出しには、札を付けない。
		// ただしリンクを押して来たときは付ける（招待リンクを開いたときに、ログインしたままでいられるように）。
		SameSite: http.SameSiteLaxMode,
	})
}

// clearSessionCookie は、ブラウザの札を消す。
func (a *authHandlers) clearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     a.cookieName(),
		Value:    "",
		Path:     "/",
		MaxAge:   -1, // すぐに消す
		HttpOnly: true,
		Secure:   a.cookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
}

// decodeBody は、送られた JSON を読む。読めないときは返事を書いて false を返す。
func decodeBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	return decodeBodyLimit(w, r, dst, maxBodyBytes)
}

// decodeBodyLimit は、上限の大きさを決めて、送られた JSON を読む。
func decodeBodyLimit(w http.ResponseWriter, r *http.Request, dst any, limit int64) bool {
	// 大きすぎる入力は、読み切る前に止める（メモリーを使い切らされないように）。
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, errorResponse{Code: codeBadRequest, Message: "入力が長すぎます"})
			return false
		}
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return false
	}
	// 文字として正しくないデータ（UTF-8 でないもの）は断る。
	// Go の JSON の読み込みは、壊れた文字を黙って「�」に置き換える。そのまま通すと、
	// 送った人の知らないうちに、名前やパスワードが別の文字で保存されてしまう。
	if !utf8.Valid(raw) || hasUnpairedSurrogateEscape(raw) {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容に、読めない文字が入っています"})
		return false
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return false
	}
	return true
}

func writeError(w http.ResponseWriter, status int, body errorResponse) {
	writeJSON(w, status, body)
}

// writeUnauthenticated は、「ログインしていない」（401）を返す。
// どの呼び出しも同じ答えにする（機能定義書の C-12・Q-262）。言い方を変えるときは、ここだけを直す。
func writeUnauthenticated(w http.ResponseWriter) {
	writeError(w, http.StatusUnauthorized, errorResponse{Code: codeUnauthenticated, Message: "ログインしてください"})
}

// writeInternalError は、サーバーの中の失敗を記録して 500 を返す。
// 詳しい理由は記録にだけ書き、画面には出さない（中の仕組みを教えない）。
// 相手が先にいなくなったのが原因なら、記録は見張り（reqctx.Watch）の Info 1 つに任せ、番号も見張りが 499 にする（機能定義書 2.5）。
func writeInternalError(w http.ResponseWriter, r *http.Request, what string, err error) {
	reqctx.LogFailure(r.Context(), slog.LevelError, what, err)
	writeError(w, http.StatusInternalServerError, errorResponse{Code: codeInternal, Message: "サーバーでエラーが起きました。少ししてから、もう一度試してください"})
}

// hasUnpairedSurrogateEscape は、JSON の中に、相手のいない「半分の文字」の書き方（\ud800 など）があるかを返す。
// 絵文字などは、JSON では \ud83d\ude00 のように 2 つ 1 組で書ける。片方だけのものは文字として成り立たず、
// Go の JSON の読み込みは、これも黙って「�」に置き換える。ブラウザは、壊れた文字をこの形で送ってくる。
func hasUnpairedSurrogateEscape(raw []byte) bool {
	// i の位置から \uXXXX を読む。読めたら、その番号を返す。
	readEscape := func(i int) (rune, bool) {
		if i+6 > len(raw) || raw[i] != '\\' || raw[i+1] != 'u' {
			return 0, false
		}
		v, err := strconv.ParseUint(string(raw[i+2:i+6]), 16, 16)
		if err != nil {
			return 0, false
		}
		return rune(v), true
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		r, ok := readEscape(i)
		if !ok {
			// \\ や \" など、ほかの逃がし文字。次の 1 文字も一緒に飛ばす（\\ud800 を、間違って読まないように）。
			i++
			continue
		}
		switch {
		case 0xD800 <= r && r <= 0xDBFF:
			// 前半。すぐ後ろに後半がなければ、相手がいない。
			next, ok := readEscape(i + 6)
			if !ok || next < 0xDC00 || next > 0xDFFF {
				return true
			}
			i += 11
		case 0xDC00 <= r && r <= 0xDFFF:
			// 後半だけ。
			return true
		default:
			i += 5
		}
	}
	return false
}
