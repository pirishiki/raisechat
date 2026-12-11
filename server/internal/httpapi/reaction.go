package httpapi

import (
	"errors"
	"net/http"

	"github.com/pirishiki/raisechat/server/internal/message"
)

// 絵文字リアクション（機能定義書の F-17、要件定義書の Q-140〜Q-151）。

// リアクションで足した、エラーの種類。
const (
	// 使える絵文字の一覧にない（Q-140）。
	codeBadEmoji = "bad_emoji"
	// もう 20 種類付いていて、新しい種類は付けられない（F-17「上限」）。
	codeTooManyReactions = "too_many_reactions"
)

// 画面に届く文（機能定義書の F-17「できなかったとき」）。
const (
	msgBadEmoji         = "この絵文字は使えません。"
	msgTooManyReactions = "このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。"
)

// リアクションの呼び出しで受け付ける、入力の大きさの上限（絵文字 1 つなので、1KB で足りる。F-17「使える絵文字」）。
const maxReactionBodyBytes = 1024

type reactionRequest struct {
	Emoji string `json:"emoji"`
}

type reactionResultResponse struct {
	Message messageResponse `json:"message"`
	// 本当に変えたか（付いているものを付けた・付いていないものを取り消したときは false）。
	Changed bool `json:"changed"`
}

// addReaction は、メッセージに絵文字を付ける（F-17）。
func (h *messageHandlers) addReaction(w http.ResponseWriter, r *http.Request) {
	h.react(w, r, true)
}

// removeReaction は、自分が付けた絵文字を取り消す（F-17）。
func (h *messageHandlers) removeReaction(w http.ResponseWriter, r *http.Request) {
	h.react(w, r, false)
}

func (h *messageHandlers) react(w http.ResponseWriter, r *http.Request, add bool) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, messageID, ok := messagePath(w, r)
	if !ok {
		return
	}
	var req reactionRequest
	if !decodeBodyLimit(w, r, &req, maxReactionBodyBytes) {
		return
	}
	var (
		res message.Reacted
		err error
	)
	what := "リアクションを付けられませんでした"
	if add {
		res, err = h.service.AddReaction(r.Context(), user.ID, workspaceID, conversationID, messageID, req.Emoji)
	} else {
		what = "リアクションを取り消せませんでした"
		res, err = h.service.RemoveReaction(r.Context(), user.ID, workspaceID, conversationID, messageID, req.Emoji)
	}
	switch {
	case errors.Is(err, message.ErrBadEmoji):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{Code: codeBadEmoji, Message: msgBadEmoji})
		return
	case errors.Is(err, message.ErrTooManyReactions):
		writeError(w, http.StatusConflict, errorResponse{Code: codeTooManyReactions, Message: msgTooManyReactions})
		return
	case errors.Is(err, message.ErrNotJoined):
		// 入っていないパブリックチャンネル。見えるが、付けられない（Q-148。送信と同じ 403）。
		writeError(w, http.StatusForbidden, errorResponse{Code: codeNotJoined, Message: msgChannelNotJoined})
		return
	}
	// 削除済み・見つからない・チャンネルの削除・サーバーの中の失敗は、編集・削除と同じ返事。
	// 「直せない」（ErrNotAllowed）は、リアクションでは起きない。
	if !writeChangeError(w, r, err, user.ID, "", what) {
		return
	}
	if res.Changed {
		// 読める人に、「メッセージが変わった」と知らせる（Q-141）。何も変えなかったときは、知らせない。
		h.realtime.messageChanged(r.Context(), workspaceID, conversationID, res.Change)
	}
	writeJSON(w, http.StatusOK, reactionResultResponse{Message: toMessageResponse(res.Message, user.ID), Changed: res.Changed})
}
