package httpapi

import (
	"net/http"

	"github.com/pirishiki/raisechat/server/internal/realtime"
)

// 未読（F-41）の呼び出し。

type unreadConversationResponse struct {
	ConversationID int64 `json:"conversation_id"`
	// 会話の種類（"channel" か "dm"）。
	Kind string `json:"kind"`
	// 未読の数（100 で止まる。Q-158）。未読もメンションもない会話は、返事に入れない。
	Count int `json:"count"`
	// 自分宛てのメンションの数（100 で止まる。F-42）。未読が 0 でも 1 以上のことがある（Q-167）。
	// DM では、count に入らないもの（関わっていないスレッドの返信のメンション）だけ（Q-176）。
	MentionCount int   `json:"mention_count"`
	ReadSeq      int64 `json:"read_seq"`
	LastSeq      int64 `json:"last_seq"`
}

type unreadWorkspaceResponse struct {
	WorkspaceID   int64                        `json:"workspace_id"`
	Conversations []unreadConversationResponse `json:"conversations"`
}

type unreadResponse struct {
	Workspaces []unreadWorkspaceResponse `json:"workspaces"`
}

type readRequest struct {
	// Seq は、ここまで既読にする通し番号（画面に出し終えたところまで。Q-153）。
	Seq *int64 `json:"seq"`
}

type readResponse struct {
	// ReadSeq は、書き換えたあとの「どこまで読んだか」。入っていない会話（Q-162）では返事の中身はない（204）。
	ReadSeq int64 `json:"read_seq"`
}

// unread は、入っているワークスペース全部の未読を返す（Q-155）。
func (h *messageHandlers) unread(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	list, err := h.service.Unread(r.Context(), user.ID)
	if !writeMessageReadError(w, r, err) {
		return
	}
	res := unreadResponse{Workspaces: make([]unreadWorkspaceResponse, 0, len(list))}
	for _, ws := range list {
		item := unreadWorkspaceResponse{WorkspaceID: ws.WorkspaceID, Conversations: make([]unreadConversationResponse, 0, len(ws.Conversations))}
		for _, c := range ws.Conversations {
			item.Conversations = append(item.Conversations, unreadConversationResponse{
				ConversationID: c.ConversationID,
				Kind:           c.Kind,
				Count:          c.Count,
				MentionCount:   c.MentionCount,
				ReadSeq:        c.ReadSeq,
				LastSeq:        c.LastSeq,
			})
		}
		res.Workspaces = append(res.Workspaces, item)
	}
	writeJSON(w, http.StatusOK, res)
}

// read は、会話を、送られた通し番号まで既読にする（F-41「既読にする範囲」。Q-153）。
// 変わったら、本人のほかのタブ・端末に read の知らせを送る（Q-157）。
func (h *messageHandlers) read(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	var req readRequest
	if !decodeBodyLimit(w, r, &req, maxReadBodyBytes) {
		return
	}
	if req.Seq == nil || *req.Seq < 0 {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	result, err := h.service.Read(r.Context(), user.ID, workspaceID, conversationID, *req.Seq)
	if !writeMessageReadError(w, r, err) {
		return
	}
	if !result.Joined {
		// 入っていない会話（Q-162）。未読を数えない会話なので、変えるものはない。
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if result.Changed {
		h.realtime.hub.Publish([]int64{user.ID}, realtime.Event{
			Type:           realtime.TypeRead,
			WorkspaceID:    workspaceID,
			ConversationID: conversationID,
			Seq:            result.ReadSeq,
		})
	}
	writeJSON(w, http.StatusOK, readResponse{ReadSeq: result.ReadSeq})
}

// 既読の呼び出しの本文の上限（{"seq": 数} だけなので小さい）。
const maxReadBodyBytes = 1024
