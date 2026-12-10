package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/realtime"
)

// 返事に入れる、エラーの種類（チャンネルで足したもの）。
const (
	// チャンネルが削除されている（Q-33）。今ワークスペースのメンバーである人にだけ返す。
	codeChannelDeleted = "channel_deleted"
	// チャンネルが、もう上限の数だけある（Q-59）。
	codeChannelLimit = "channel_limit"
	// 全員のチャンネルは、削除できない・抜けられない。
	codeChannelGeneral = "channel_general"
	// 入っていないパブリックチャンネルに送ろうとした（読めるが、書けない）。
	codeNotJoined = "not_joined"
	// 招待する相手が、もうワークスペースのメンバーでない。
	codeTargetNotMember = "target_not_member"
)

// 画面に出す文（機能定義書の F-22・F-23・F-33・A-06 が本体）。
const (
	msgChannelDeleted        = "このチャンネルは削除されました"
	msgChannelLimit          = "チャンネルは 100 個までです。使わないチャンネルを削除すると、また作れます。"
	msgChannelGeneralDelete  = "全員のチャンネルは削除できません"
	msgChannelGeneralLeave   = "全員のチャンネルからは抜けられません"
	msgChannelNotJoined      = "このチャンネルに入っていません"
	msgChannelTargetNotInWS  = "この人は、もうワークスペースにいません"
	msgChannelClientKeyUsed  = "チャンネルを作れませんでした。もう一度「作る」を押してください"
	msgChannelCreateInternal = "チャンネルを作れませんでした"
)

type channelCreatedResponse struct {
	Conversation conversationResponse `json:"conversation"`
}

type personResponse struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
}

type channelMembersResponse struct {
	Members []personResponse `json:"members"`
	// 招待できる人（まだ入っていない、ワークスペースのメンバー）。
	// プライベートチャンネルで、見ている人が入っているときだけ入る。
	Candidates []personResponse `json:"candidates"`
}

type channelJoinedResponse struct {
	// もう入っていて、何も変えなかったとき true。
	AlreadyMember bool `json:"already_member"`
}

type channelHandlers struct {
	auth     *authHandlers
	service  *channel.Service
	realtime *realtimeHandlers
}

func writeChannelDeleted(w http.ResponseWriter) {
	// 410（Gone：前はあったが、もうない）。名前は返さない（Q-61）。
	writeError(w, http.StatusGone, errorResponse{Code: codeChannelDeleted, Message: msgChannelDeleted})
}

type createChannelRequest struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	IsPrivate   bool   `json:"is_private"`
	ClientKey   string `json:"client_key"`
}

// create は、チャンネルを作る（F-22・F-23）。オーナーだけができる。
// 新しく作ったら 201、同じ合言葉が前にも届いていて前のものを返すときは 200。返事の中身は同じ形。
// オーナーでない・メンバーでない・ない番号・番号の形が違うときは、どれも同じ 404（C-02）。
func (h *channelHandlers) create(w http.ResponseWriter, r *http.Request) {
	// 先に、ログインしているかを確かめる（ログインしていない人の入力は、読まない）。
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	var req createChannelRequest
	if !decodeBody(w, r, &req) {
		return
	}

	created, err := h.service.Create(r.Context(), user.ID, workspaceID, req.Name, req.Description, req.IsPrivate, req.ClientKey)
	var verr *channel.ValidationError
	switch {
	case errors.As(err, &verr):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{
			Code:    codeValidation,
			Message: "入力を確かめてください",
			Fields:  verr.Fields,
		})
		return
	case errors.Is(err, channel.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, channel.ErrBadClientKey):
		// 画面のプログラムの間違い。入力した人には直せないので、入力のエラーとは分ける。
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	case errors.Is(err, channel.ErrLimit):
		writeError(w, http.StatusConflict, errorResponse{Code: codeChannelLimit, Message: msgChannelLimit})
		return
	case errors.Is(err, channel.ErrClientKeyUsed):
		writeError(w, http.StatusConflict, errorResponse{Code: codeClientKeyUsed, Message: msgChannelClientKeyUsed})
		return
	case err != nil:
		writeInternalError(w, r, msgChannelCreateInternal, err)
		return
	}

	// 一覧が変わったことを知らせる。2 回目の送信（前のものを返すとき）でも、もう一度知らせる
	// （1 回目の知らせが届いていなかった画面があっても、ここで読み直せる）。
	h.realtime.channelsChanged(r.Context(), workspaceID, created.Channel.ID, user.ID)

	status := http.StatusCreated
	if created.Replayed {
		status = http.StatusOK
	}
	writeJSON(w, status, channelCreatedResponse{Conversation: conversationResponse{
		ID:          created.Channel.ID,
		Kind:        "channel",
		Name:        created.Channel.Name,
		Description: created.Channel.Description,
		IsPrivate:   created.Channel.IsPrivate,
		IsGeneral:   false,
		Joined:      true,
		MemberCount: created.MemberCount,
	}})
}

// remove は、チャンネルを削除する（F-33）。オーナーだけができる。
// できたら 204（中身なし）。もう削除されているチャンネルでも、同じ 204（古い一覧・2 回押しで、エラーにしない）。
func (h *channelHandlers) remove(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	deleted, err := h.service.Delete(r.Context(), user.ID, workspaceID, conversationID)
	switch {
	case errors.Is(err, channel.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, channel.ErrGeneral):
		writeError(w, http.StatusConflict, errorResponse{Code: codeChannelGeneral, Message: msgChannelGeneralDelete})
		return
	case err != nil:
		writeInternalError(w, r, "チャンネルを削除できませんでした", err)
		return
	}
	// 削除する前に、そのチャンネルが見えていた人に知らせる。
	// 2 回目の送信（もう削除されていた）では、相手が分からないので、押した本人にだけ知らせる。
	h.realtime.publishChannels(workspaceID, append(deleted.Audience, user.ID))
	w.WriteHeader(http.StatusNoContent)
}

// join は、パブリックチャンネルに参加する（F-22）。
// もう入っている人でも、同じ 200（already_member が true）。何回届いても、1 回だけ入る（C-04）。
func (h *channelHandlers) join(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	already, err := h.service.Join(r.Context(), user.ID, workspaceID, conversationID)
	switch {
	case errors.Is(err, channel.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, channel.ErrDeleted):
		writeChannelDeleted(w)
		return
	case err != nil:
		writeInternalError(w, r, "チャンネルに参加できませんでした", err)
		return
	}
	h.realtime.channelsChanged(r.Context(), workspaceID, conversationID, user.ID)
	writeJSON(w, http.StatusOK, channelJoinedResponse{AlreadyMember: already})
}

// leave は、チャンネルから抜ける（A-06）。できたら 204（中身なし）。
// ワークスペースのメンバーからなら、入っていないチャンネル・ない番号でも、同じ 204（Q-63）。
func (h *channelHandlers) leave(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	left, err := h.service.Leave(r.Context(), user.ID, workspaceID, conversationID)
	switch {
	case errors.Is(err, channel.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, channel.ErrDeleted):
		writeChannelDeleted(w)
		return
	case errors.Is(err, channel.ErrGeneral):
		writeError(w, http.StatusConflict, errorResponse{Code: codeChannelGeneral, Message: msgChannelGeneralLeave})
		return
	case err != nil:
		writeInternalError(w, r, "チャンネルから抜けられませんでした", err)
		return
	}
	if left {
		// 本当に抜けたときだけ、そのチャンネルが見える人と、抜けた本人（ほかのタブ）に知らせる。
		// 何も変えなかったとき（入っていないチャンネル・ない番号）は、押した本人にだけ知らせる
		// （よその人が、入っていないプライベートチャンネルの人たちに、知らせを送らせない）。
		h.realtime.channelsChanged(r.Context(), workspaceID, conversationID, user.ID)
	} else {
		h.realtime.publishChannels(workspaceID, []int64{user.ID})
	}
	w.WriteHeader(http.StatusNoContent)
}

// members は、チャンネルに入っている人と、招待できる人を返す。読める人だけが見られる。
func (h *channelHandlers) members(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	list, err := h.service.Members(r.Context(), user.ID, workspaceID, conversationID)
	switch {
	case errors.Is(err, channel.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, channel.ErrDeleted):
		writeChannelDeleted(w)
		return
	case err != nil:
		writeInternalError(w, r, "メンバーの一覧を読めませんでした", err)
		return
	}
	// 0 人のときも、null ではなく空の一覧（[]）を返す。
	res := channelMembersResponse{
		Members:    make([]personResponse, 0, len(list.Members)),
		Candidates: make([]personResponse, 0, len(list.Candidates)),
	}
	for _, p := range list.Members {
		res.Members = append(res.Members, personResponse{ID: p.ID, LoginID: p.LoginID, DisplayName: p.DisplayName})
	}
	for _, p := range list.Candidates {
		res.Candidates = append(res.Candidates, personResponse{ID: p.ID, LoginID: p.LoginID, DisplayName: p.DisplayName})
	}
	writeJSON(w, http.StatusOK, res)
}

type inviteToChannelRequest struct {
	UserID int64 `json:"user_id"`
}

// invite は、プライベートチャンネルに、ワークスペースのメンバーを招待する（F-23）。
// 相手がもう入っていても、同じ 200（already_member が true）。何回届いても、1 回だけ入る（C-04）。
func (h *channelHandlers) invite(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	var req inviteToChannelRequest
	if !decodeBody(w, r, &req) {
		return
	}
	if req.UserID <= 0 {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	already, err := h.service.Invite(r.Context(), user.ID, workspaceID, conversationID, req.UserID)
	switch {
	case errors.Is(err, channel.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, channel.ErrDeleted):
		writeChannelDeleted(w)
		return
	case errors.Is(err, channel.ErrTargetNotMember):
		writeError(w, http.StatusConflict, errorResponse{Code: codeTargetNotMember, Message: msgChannelTargetNotInWS})
		return
	case err != nil:
		writeInternalError(w, r, "招待できませんでした", err)
		return
	}
	// 入っている人・オーナーと、招待された人に知らせる（招待された人の一覧に、すぐチャンネルが出る）。
	h.realtime.channelsChanged(r.Context(), workspaceID, conversationID, req.UserID)
	writeJSON(w, http.StatusOK, channelJoinedResponse{AlreadyMember: already})
}

// channelsChanged は、「このワークスペースの、チャンネルの一覧か人数が変わった」と知らせる（機能定義書の 2.1）。
// 相手は、そのチャンネルが見える人（パブリックならメンバー全員、プライベートなら入っている人とオーナー）と、
// extra の人（入った人・抜けた人・招待された人の本人。抜けた人は、もうプライベートチャンネルが見えないので、別に足す）。
// DB に確定したあとで呼ぶ（知らせを受けた画面が読み直したときに、必ず新しい一覧が読めるように）。
func (h *realtimeHandlers) channelsChanged(ctx context.Context, workspaceID, conversationID int64, extra ...int64) {
	// 押した人が、返事を待たずに画面を閉じても（呼び出しがやめられても）、ほかの人への知らせは出す。
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), wsQueryTimeout)
	defer cancel()

	audience, err := h.channels.Audience(ctx, workspaceID, conversationID)
	if err != nil {
		// 知らせる相手が分からない。知らせを黙って捨てると、相手の画面は古いままになる。
		// 番号を入れない「取り直して」を、つながっている全員に送る（message の知らせと同じ流儀）。
		slog.ErrorContext(ctx, "知らせる相手を調べられませんでした。全員に取り直しを頼みます", "error", err)
		h.hub.Broadcast(realtime.Event{Type: realtime.TypeResync})
		return
	}
	h.publishChannels(workspaceID, append(audience, extra...))
}

// publishChannels は、その人たちに channels の知らせを送る。同じ人が 2 回入っていても、1 回だけ送る。
func (h *realtimeHandlers) publishChannels(workspaceID int64, userIDs []int64) {
	seen := make(map[int64]struct{}, len(userIDs))
	unique := make([]int64, 0, len(userIDs))
	for _, id := range userIDs {
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	h.hub.Publish(unique, realtime.Event{Type: realtime.TypeChannels, WorkspaceID: workspaceID})
}
