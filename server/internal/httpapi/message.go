package httpapi

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/pirishiki/raisechat/server/internal/message"
)

// 返事に入れる、エラーの種類（メッセージで足したもの）。
const (
	// 同じ合言葉が、別の会話か別の本文でもう使われている（Q-31）。
	codeClientKeyMismatch = "client_key_mismatch"
)

// メッセージを送る呼び出しで受け付ける、入力の大きさの上限。
// 本文は 64KB まで。JSON では、改行や制御の文字が 2〜6 倍の長さで書かれるので、余裕を持たせる。
// これをこえる入力は、本文の決まり（64KB）もこえているので、読み切る前に断ってよい。
const maxMessageBodyBytes = 512 * 1024

type messageUserResponse struct {
	ID          int64  `json:"id"`
	DisplayName string `json:"display_name"`
}

type messageResponse struct {
	ID        int64               `json:"id"`
	Seq       int64               `json:"seq"`
	User      messageUserResponse `json:"user"`
	Body      string              `json:"body"`
	CreatedAt string              `json:"created_at"`
	// 送ったときの合言葉。見ている本人が書いたメッセージにだけ付ける（Q-40）。
	// 画面は、これで「送っている途中の薄いメッセージ」と「届いたメッセージ」が同じ送信だと見分ける。
	ClientKey string `json:"client_key,omitempty"`
}

type messageListResponse struct {
	Messages []messageResponse `json:"messages"`
	HasOlder bool              `json:"has_older"`
	HasNewer bool              `json:"has_newer"`
}

type messageSentResponse struct {
	Message messageResponse `json:"message"`
}

// toMessageResponse は、メッセージを返事の形に直す。viewerID は、見ている人の番号。
func toMessageResponse(m message.Message, viewerID int64) messageResponse {
	clientKey := ""
	if m.UserID == viewerID {
		clientKey = m.ClientKey
	}
	return messageResponse{
		ClientKey: clientKey,
		ID:        m.ID,
		Seq:       m.Seq,
		User:      messageUserResponse{ID: m.UserID, DisplayName: m.UserDisplayName},
		Body:      m.Body,
		// 時刻は、世界共通の時刻（UTC）で返す。見ている人の時計に直すのは、画面の仕事。
		CreatedAt: m.CreatedAt.UTC().Format(time.RFC3339Nano),
	}
}

type messageHandlers struct {
	auth    *authHandlers
	service *message.Service
	// 送れたあとで、読める人に知らせるのに使う。
	realtime *realtimeHandlers
}

// conversationPath は、URL の中のワークスペースと会話の番号を読む。
// 形が違うときは、404 を書いて false を返す（ない番号と同じ返事にする。C-02）。
func conversationPath(w http.ResponseWriter, r *http.Request) (workspaceID, conversationID int64, ok bool) {
	workspaceID, ok1 := parseID(r.PathValue("id"))
	conversationID, ok2 := parseID(r.PathValue("conversationID"))
	if !ok1 || !ok2 {
		writeNotFound(w)
		return 0, 0, false
	}
	return workspaceID, conversationID, true
}

// parseSeq は、通し番号を読む。min 以上の数字を、普通の書き方で書いたものだけを受け付ける。
func parseSeq(s string, min int64) (int64, bool) {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < min || strconv.FormatInt(n, 10) != s {
		return 0, false
	}
	return n, true
}

// list は、会話のメッセージを返す（F-11）。
//   - 何も付けない：新しい 50 件
//   - ?before=N：通し番号 N より古い 50 件（上にスクロールしたとき）
//   - ?after=N：通し番号 N より新しい分を、古いほうから 50 件まで（新しい分の取り直し）
func (h *messageHandlers) list(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}

	query := r.URL.Query()
	hasBefore, hasAfter := query.Has("before"), query.Has("after")
	badRequest := func() {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
	}
	// 両方を付けた・同じ名前を 2 つ付けた呼び出しは、どちらのつもりか決められないので断る。
	if (hasBefore && hasAfter) || len(query["before"]) > 1 || len(query["after"]) > 1 {
		badRequest()
		return
	}

	var page message.Page
	var err error
	switch {
	case hasBefore:
		seq, valid := parseSeq(query.Get("before"), 1)
		if !valid {
			badRequest()
			return
		}
		page, err = h.service.Before(r.Context(), user.ID, workspaceID, conversationID, seq)
	case hasAfter:
		// 0 は「最初から」（まだ 1 件も読めていない画面が使う）。
		seq, valid := parseSeq(query.Get("after"), 0)
		if !valid {
			badRequest()
			return
		}
		page, err = h.service.After(r.Context(), user.ID, workspaceID, conversationID, seq)
	default:
		page, err = h.service.Latest(r.Context(), user.ID, workspaceID, conversationID)
	}
	if errors.Is(err, message.ErrNotFound) {
		writeNotFound(w)
		return
	}
	if errors.Is(err, message.ErrDeleted) {
		writeChannelDeleted(w)
		return
	}
	if err != nil {
		writeInternalError(w, r, "メッセージを読めませんでした", err)
		return
	}

	// 0 件のときも、null ではなく空の一覧（[]）を返す。
	res := messageListResponse{
		Messages: make([]messageResponse, 0, len(page.Messages)),
		HasOlder: page.HasOlder,
		HasNewer: page.HasNewer,
	}
	for _, m := range page.Messages {
		res.Messages = append(res.Messages, toMessageResponse(m, user.ID))
	}
	writeJSON(w, http.StatusOK, res)
}

type sendMessageRequest struct {
	Body      string `json:"body"`
	ClientKey string `json:"client_key"`
}

// send は、会話にメッセージを送る（F-11）。
// 新しく入れたら 201、同じ合言葉が前にも届いていて前のものを返すときは 200。返事の中身は同じ形。
func (h *messageHandlers) send(w http.ResponseWriter, r *http.Request) {
	// 先に、ログインしているかを確かめる（ログインしていない人の入力は、読まない）。
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	var req sendMessageRequest
	if !decodeBodyLimit(w, r, &req, maxMessageBodyBytes) {
		return
	}

	sent, err := h.service.Send(r.Context(), user.ID, workspaceID, conversationID, req.Body, req.ClientKey)
	var verr *message.ValidationError
	switch {
	case errors.As(err, &verr):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{
			Code:    codeValidation,
			Message: "入力を確かめてください",
			Fields:  verr.Fields,
		})
		return
	case errors.Is(err, message.ErrBadClientKey):
		// 画面のプログラムの間違い。入力した人には直せないので、入力のエラーとは分ける。
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	case errors.Is(err, message.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, message.ErrDeleted):
		writeChannelDeleted(w)
		return
	case errors.Is(err, message.ErrNotJoined):
		// 入っていないパブリックチャンネル。読めるが、書けない（403：誰かは分かっているが、させない）。
		writeError(w, http.StatusForbidden, errorResponse{Code: codeNotJoined, Message: msgChannelNotJoined})
		return
	case errors.Is(err, message.ErrClientKeyMismatch):
		writeError(w, http.StatusConflict, errorResponse{
			Code:    codeClientKeyMismatch,
			Message: "送れませんでした。もう一度送ってください。",
		})
		return
	case err != nil:
		writeInternalError(w, r, "メッセージを送れませんでした", err)
		return
	}

	// 読める人に、「新しいメッセージが入った」と知らせる（機能定義書の 2.1）。
	// 2 回目の送信（前のものを返すとき）でも、もう一度知らせる。
	// 1 回目の知らせが届いていなかった画面があっても、ここで取り直せる。
	h.realtime.messageCreated(r.Context(), workspaceID, conversationID, sent.Message.Seq)

	status := http.StatusCreated
	if sent.Replayed {
		status = http.StatusOK
	}
	writeJSON(w, status, messageSentResponse{Message: toMessageResponse(sent.Message, user.ID)})
}
