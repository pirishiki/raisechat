package httpapi

import (
	"net/http"
	"time"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/slots"
)

// ログインした人ごとの、同時に進める数の上限（機能定義書の「2.6 操作の回数と、同時に進める数の上限」。L-67・L-35・L-37。
// 場面の一覧は docs/matrix-slow-and-heavy.md）。
//
//   - 読み込み：1 人 3 つ。いっぱいなら、断らずに、着いた順に待たせる
//   - アップロード（添付とアバターを合わせて）：1 人 10 個。いっぱいなら、待たせずに断る
//
// 取る所は、人の確かめの出口（requireUser）だけ。返す所は、返事の書き始め（reqctx.OnResponse）だけ。受け口には書かない。

const (
	// maxReadsPerUser は、1 人が同時に進められる読み込みの数。DB の接続 10 本を、1 人で使い切らせないため。
	maxReadsPerUser = 3
	// maxUploadsPerUser は、1 人が同時に送れるファイルの数（画面は、1 つのタブで 3 つずつ送る）。
	maxUploadsPerUser = 10
	// goneReadRest は、相手が去った読み込みの枠を、返すまでにおく間。
	// 去っても、DB に頼んだ 1 文は 0.1 秒（db.LeaveGrace）まで続き、終わらなければ接続が作り直される。
	// その片づけが終わる時をアプリから知る方法がないので、少しおく。
	// おかないと、打ってすぐ切るのをくり返す人が、枠の数をこえて接続を使い、ほかの人の送信を遅くする。
	goneReadRest = 100 * time.Millisecond
)

// codeTooManyUploads は、返事に入れるエラーの種類（同時に送っているファイルが多すぎる）。
const codeTooManyUploads = "too_many_uploads"

const msgTooManyUploads = "同時に送っているファイルが多すぎます。少し待ってから、もう一度試してください。"

// slottedReads は、読みの枠を使う受け口。名前は server.go に登録した形（r.Pattern）。
// ログインが要り、JSON を返す読み込みは、軽いものもふくめて全部入れる（重いものだけを選ぶと、足したときに書き忘れる）。
// 読み込みの受け口は、ここか unslottedReads のどちらかに必ず入れる（TestReadSlotTablesCoverRoutes が確かめる）。
var slottedReads = map[string]bool{
	"GET /api/me/profile":               true,
	"GET /api/users/profiles":           true,
	"GET /api/workspaces":               true,
	"GET /api/workspaces/{id}":          true,
	"GET /api/unread":                   true,
	"GET /api/workspaces/{id}/search":   true,
	"GET /api/workspaces/{id}/messages": true,
	"GET /api/workspaces/{id}/conversations/{conversationID}/messages":                     true,
	"GET /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}":         true,
	"GET /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/replies": true,
	"GET /api/workspaces/{id}/members":                                                     true,
	"GET /api/workspaces/{id}/people":                                                      true,
	"GET /api/workspaces/{id}/conversations/{conversationID}/members":                      true,
	"GET /api/workspaces/{id}/invites":                                                     true,
}

// unslottedReads は、読みの枠を使わない読み込みの受け口と、その理由。
var unslottedReads = map[string]string{
	"GET /api/health":                       "人が分からない（入り口の仕組みが呼ぶ）",
	"GET /api/me":                           "ログインの確かめだけで、枠を取る前に終わっている",
	"GET /api/invites/{token}":              "回数で数えている（招待リンクを確かめる）",
	"GET /api/me/avatar-uploads/{uploadID}": "画像。置き場が遅いと枠がふさがり、ほかの読み込みが止まる",
	"GET /api/users/{userID}/avatar":        "画像。置き場が遅いと枠がふさがり、ほかの読み込みが止まる",
	"GET /api/attachments/{attachmentID}":   "画像・動画。置き場が遅いと枠がふさがり、ほかの読み込みが止まる",
	"GET /ws":                               "つなぎっぱなしの線。本数は別に数える（1 人 30 本）",
}

// limitParts は、枠と順番の部品（テストが、数を見る・先に使っておくために受け取る）。
type limitParts struct {
	reads, sends          *slots.Slots
	imageTurn, avatarTurn *slots.Turn
	// bodyTime は、本文の残りの時間（limitBodyWait）を縮める。0 なら本番の長さ。
	bodyTime time.Duration
}

// takeSlot は、この呼び出しに要る枠を取る。取れなければ、返事を書いて false を返す。枠の要らない呼び出しは、そのまま通す。
func (a *authHandlers) takeSlot(w http.ResponseWriter, r *http.Request, user auth.User) bool {
	if a.reads != nil && slottedReads[r.Pattern] {
		return a.takeReadSlot(w, r, user)
	}
	// 中身が空と分かっているアップロードは、画面が断りの理由を聞き直すもの。枠を使わず、本当の理由を返す。
	kind := countedRoutes[r.Pattern]
	if a.sends != nil && (kind == limitAttachment || kind == limitAvatar) && r.ContentLength != 0 {
		return a.takeUploadSlot(w, r, user, kind)
	}
	return true
}

func (a *authHandlers) takeReadSlot(w http.ResponseWriter, r *http.Request, user auth.User) bool {
	waited, err := a.reads.Wait(r.Context(), user.ID)
	if err != nil {
		// 待つ間に相手が去った（記録は書かれず、番号は見張りが 499 にする）。
		writeInternalError(w, r, "読み込みの順番を待てませんでした", err)
		return false
	}
	reqctx.OnResponse(r.Context(), func() {
		if reqctx.ClientGone(r.Context()) {
			time.AfterFunc(goneReadRest, func() { a.reads.Release(user.ID) })
			return
		}
		a.reads.Release(user.ID)
	})
	if !waited {
		return true
	}
	// 待っている間にログアウトした札に、中身を返さない。
	alive, err := a.service.SessionAlive(r.Context(), a.sessionToken(r))
	if err == nil && alive {
		return true
	}
	// 待つ前の確かめで付いた、札の期限をのばす指示を外す。札を消す指示も付けない。
	// どちらも、その間にログインし直した新しい札を、消すか書き直してしまうため。
	w.Header().Del("Set-Cookie")
	if err != nil {
		writeInternalError(w, r, "札を確かめられませんでした", err)
		return false
	}
	writeUnauthenticated(w)
	return false
}

func (a *authHandlers) takeUploadSlot(w http.ResponseWriter, r *http.Request, user auth.User, kind string) bool {
	if !a.sends.Try(user.ID) {
		drainBody(r, kind)
		writeError(w, http.StatusTooManyRequests, errorResponse{Code: codeTooManyUploads, Message: msgTooManyUploads})
		return false
	}
	reqctx.OnResponse(r.Context(), func() { a.sends.Release(user.ID) })
	return true
}
