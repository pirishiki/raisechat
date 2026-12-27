package httpapi

import (
	"errors"
	"net/http"
	"time"

	"github.com/pirishiki/raisechat/server/internal/invite"
)

// 返事に入れる、エラーの種類（招待で足したもの）。
const (
	// リンクが使えない（ない・期限切れ・無効・キックより前）。どれなのかは教えない。
	codeInviteUnusable = "invite_unusable"
	// 使えるリンクが、もう上限の数だけある（Q-43）。
	codeInviteLimit = "invite_limit"
)

// 画面に出す文（機能定義書の F-24・F-31 が本体）。
const (
	msgInviteUnusable = "この招待リンクは使えません。オーナーに新しいリンクをもらってください"
	msgInviteLimit    = "使えるリンクは 10 個までです。古いものを無効にしてください"
)

type inviteResponse struct {
	ID    int64  `json:"id"`
	Token string `json:"token"`
	// 期限。世界共通の時刻（UTC）で返す。
	ExpiresAt string `json:"expires_at"`
	// 期限までの残りの秒（DB の時計で数えたもの）。画面は、これで「残り 7 日」などを出す。
	// 見ている人の PC の時計がずれていても、同じ長さになる。
	RemainingSeconds int64 `json:"remaining_seconds"`
}

type inviteListResponse struct {
	Invites []inviteResponse `json:"invites"`
}

type inviteCreatedResponse struct {
	Invite inviteResponse `json:"invite"`
}

type invitePreviewResponse struct {
	WorkspaceName string `json:"workspace_name"`
	Status        string `json:"status"`
	// ワークスペースの番号は、もうメンバーの人にだけ返す（画面が、そのワークスペースを開くため）。
	WorkspaceID int64 `json:"workspace_id,omitempty"`
}

type inviteJoinedResponse struct {
	Workspace             workspaceResponse `json:"workspace"`
	GeneralConversationID int64             `json:"general_conversation_id"`
	AlreadyMember         bool              `json:"already_member"`
}

func toInviteResponse(inv invite.Invite) inviteResponse {
	return inviteResponse{
		ID:               inv.ID,
		Token:            inv.Token,
		ExpiresAt:        inv.ExpiresAt.UTC().Format(time.RFC3339Nano),
		RemainingSeconds: inv.RemainingSeconds,
	}
}

type inviteHandlers struct {
	auth     *authHandlers
	service  *invite.Service
	realtime *realtimeHandlers
}

func writeInviteUnusable(w http.ResponseWriter) {
	writeError(w, http.StatusNotFound, errorResponse{Code: codeInviteUnusable, Message: msgInviteUnusable})
}

// list は、今使えるリンクを、新しい順に返す。オーナーだけが見られる。
// オーナーでない・メンバーでない・ない番号・番号の形が違うときは、どれも同じ 404（C-02）。
func (h *inviteHandlers) list(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	list, err := h.service.List(r.Context(), user.ID, workspaceID)
	if errors.Is(err, invite.ErrNotFound) {
		writeNotFound(w)
		return
	}
	if err != nil {
		writeInternalError(w, r, "招待リンクの一覧を読めませんでした", err)
		return
	}
	// 0 個のときも、null ではなく空の一覧（[]）を返す。
	res := inviteListResponse{Invites: make([]inviteResponse, 0, len(list))}
	for _, inv := range list {
		res.Invites = append(res.Invites, toInviteResponse(inv))
	}
	writeJSON(w, http.StatusOK, res)
}

type createInviteRequest struct {
	ClientKey string `json:"client_key"`
	// 「もう 1 つ作る」で送る、本人に見せた、前に作ったリンクの番号（L-105）。ない・null・0 以下は、見せていないのと同じ。
	AfterID int64 `json:"after_id"`
}

// create は、招待リンクを作る。オーナーだけができる。
// 新しく作ったら 201、同じ合言葉が前にも届いていて前のものを返すときは 200。返事の中身は同じ形。
func (h *inviteHandlers) create(w http.ResponseWriter, r *http.Request) {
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
	var req createInviteRequest
	if !decodeBody(w, r, &req) {
		return
	}

	created, err := h.service.CreateAfter(r.Context(), user.ID, workspaceID, req.ClientKey, req.AfterID)
	var same *invite.RecentSameError
	switch {
	case errors.As(err, &same):
		writeError(w, http.StatusConflict, errorResponse{
			Code:     codeRecentSame,
			Message:  "招待リンクは、少し前に作っています。" + msgRecentSameTail,
			Existing: &existingResponse{ID: same.ExistingID},
		})
		return
	case errors.Is(err, invite.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, invite.ErrBadClientKey):
		// 画面のプログラムの間違い。押した人には直せないので、入力のエラーとは分ける。
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	case errors.Is(err, invite.ErrLimit):
		writeError(w, http.StatusConflict, errorResponse{Code: codeInviteLimit, Message: msgInviteLimit})
		return
	case errors.Is(err, invite.ErrClientKeyUsed):
		writeError(w, http.StatusConflict, errorResponse{
			Code:    codeClientKeyUsed,
			Message: "リンクを作れませんでした。もう一度「新しいリンクを作る」を押してください",
		})
		return
	case err != nil:
		writeInternalError(w, r, "招待リンクを作れませんでした", err)
		return
	}

	status := http.StatusCreated
	if created.Replayed {
		status = http.StatusOK
	}
	writeJSON(w, status, inviteCreatedResponse{Invite: toInviteResponse(created.Invite)})
}

// revoke は、招待リンクを無効にする。オーナーだけができる。
// できたら 204（中身なし）。もう無効・期限切れのリンクでも、同じ 204（古い一覧・2 回押しで、エラーにしない）。
func (h *inviteHandlers) revoke(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok1 := parseID(r.PathValue("id"))
	inviteID, ok2 := parseID(r.PathValue("inviteID"))
	if !ok1 || !ok2 {
		writeNotFound(w)
		return
	}
	err := h.service.Revoke(r.Context(), user.ID, workspaceID, inviteID)
	if errors.Is(err, invite.ErrNotFound) {
		writeNotFound(w)
		return
	}
	if err != nil {
		writeInternalError(w, r, "招待リンクを無効にできませんでした", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// preview は、招待リンクを開いた人に、ワークスペースの名前と、参加できるかを返す。何も変えない。
// ログインしていない人も呼べる（登録・ログインをさせる前に、リンクが使えるかを見せるため）。
func (h *inviteHandlers) preview(w http.ResponseWriter, r *http.Request) {
	user, loggedIn, err := h.auth.currentUser(w, r)
	if err != nil {
		// DB の失敗などで確かめられない。「ログインしていない」とは分ける。
		writeInternalError(w, r, "札を確かめられませんでした", err)
		return
	}
	var userID int64
	switch {
	case loggedIn:
		// 画面が思っている人と、札の人が違えば断る（C-11。前の人の画面に、新しい人から見た答えを出さない）。
		if !checkExpectedUser(w, r, user) {
			return
		}
		// requireUser を通らない受け口なので、ここで数える。ログインしていない人の分は数えない（接続元ごとの制限で決める）。
		if !h.auth.takeTurn(w, r, user) {
			return
		}
		userID = user.ID
	case r.Header.Get(expectedUserHeader) != "":
		// 画面は「ログインしているつもり」なのに、札がない（ほかのタブでログアウトした）。
		// ログインしていない人としての答えを返すと、画面は、前の人から見た答えだと思って出してしまう。
		// 「ログインしていない」と答えて、画面に確かめ直してもらう。
		writeUnauthenticated(w)
		return
	}

	p, err := h.service.Preview(r.Context(), userID, r.PathValue("token"))
	if errors.Is(err, invite.ErrUnusable) {
		writeInviteUnusable(w)
		return
	}
	if err != nil {
		writeInternalError(w, r, "招待リンクを確かめられませんでした", err)
		return
	}
	res := invitePreviewResponse{WorkspaceName: p.WorkspaceName, Status: string(p.Status)}
	if p.Status == invite.StatusMember {
		res.WorkspaceID = p.WorkspaceID
	}
	writeJSON(w, http.StatusOK, res)
}

// join は、招待リンクでワークスペースに参加する。
// もう入っている人でも、同じ 200（already_member が true）。何回届いても、1 回だけ入る（C-04）。
func (h *inviteHandlers) join(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	joined, err := h.service.Join(r.Context(), user.ID, r.PathValue("token"))
	if errors.Is(err, invite.ErrUnusable) {
		writeInviteUnusable(w)
		return
	}
	if err != nil {
		writeInternalError(w, r, "参加できませんでした", err)
		return
	}
	// 入り直した人と DM のある人の画面に、入力欄の場所を戻させる（F-12・Q-132）。
	if len(joined.DMPartners) > 0 && h.realtime != nil {
		h.realtime.membersChanged(joined.WorkspaceID, joined.DMPartners)
	}
	writeJSON(w, http.StatusOK, inviteJoinedResponse{
		Workspace:             workspaceResponse{ID: joined.WorkspaceID, Name: joined.WorkspaceName},
		GeneralConversationID: joined.GeneralConversationID,
		AlreadyMember:         joined.AlreadyMember,
	})
}
