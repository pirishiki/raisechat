package httpapi

// ワークスペースのメンバーの受け口（機能定義書の F-32 キック・A-05 やめる・A-02 オーナーを譲る、S-07 のメンバーの一覧）。

import (
	"errors"
	"net/http"

	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// 返事に入れる、エラーの種類（かたまり 17 で足したもの）。
const (
	codeKicked           = "kicked"             // 自分がキックされたワークスペース（Q-85）
	codeLeft             = "left"               // 自分がやめたワークスペース（Q-85）
	codeNotOwner         = "not_owner"          // メンバーだが、オーナーではない
	codeCannotKickSelf   = "cannot_kick_self"   // オーナーが自分をキックしようとした
	codeOwnerCannotLeave = "owner_cannot_leave" // オーナーがやめようとした（先に譲る）
)

// 画面に出す文。
const (
	msgKicked           = "このワークスペースから退出になりました"
	msgLeft             = "このワークスペースをやめました"
	msgNotOwner         = "オーナーではないため、できません。"
	msgCannotKickSelf   = "自分は退出させられません。"
	msgOwnerCannotLeave = "オーナーはやめられません。先にオーナーを譲ってください。"
	// キック・譲る相手が、もうメンバーでない（機能定義書の F-32・A-02 の文）。
	msgTargetGone = "この人は、もうワークスペースにいません。"
	// 同じ合言葉が、別の操作でもう使われている（Q-90。画面のプログラムの間違いで、ふだんは出ない）。
	msgActionKeyMismatch = "操作を確かめられませんでした。画面を読み込み直してから、もう一度押してください。"
)

// memberActionRequest は、キック・やめるの本文。client_key は、押すごとに画面が作る合言葉（Q-90）。
type memberActionRequest struct {
	ClientKey string `json:"client_key"`
}

type memberResponse struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
	IsOwner     bool   `json:"is_owner"`
}

type membersResponse struct {
	Members []memberResponse `json:"members"`
}

type transferOwnerRequest struct {
	UserID    int64  `json:"user_id"`
	ClientKey string `json:"client_key"`
}

type memberHandlers struct {
	auth     *authHandlers
	service  *workspace.Service
	realtime *realtimeHandlers
}

// writeWorkspaceError は、ワークスペースの処理のエラーのうち、どの口でも同じ返し方をするものを返事に書く。
// 書いたら true。知らないエラーなら書かずに false（呼んだ側が、自分の口のエラーを見る）。
func writeWorkspaceError(w http.ResponseWriter, err error) bool {
	switch {
	case errors.Is(err, workspace.ErrNotFound):
		writeNotFound(w)
	case errors.Is(err, workspace.ErrKicked):
		// 404 のまま、種類だけ分ける（開けないことは同じ。画面は種類を見て、出す文を変える）。
		writeError(w, http.StatusNotFound, errorResponse{Code: codeKicked, Message: msgKicked})
	case errors.Is(err, workspace.ErrLeft):
		writeError(w, http.StatusNotFound, errorResponse{Code: codeLeft, Message: msgLeft})
	case errors.Is(err, workspace.ErrNotOwner):
		writeError(w, http.StatusForbidden, errorResponse{Code: codeNotOwner, Message: msgNotOwner})
	case errors.Is(err, workspace.ErrTargetNotMember):
		writeError(w, http.StatusConflict, errorResponse{Code: codeTargetNotMember, Message: msgTargetGone})
	case errors.Is(err, workspace.ErrBadClientKey):
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
	case errors.Is(err, workspace.ErrActionKeyMismatch):
		writeError(w, http.StatusConflict, errorResponse{Code: codeClientKeyMismatch, Message: msgActionKeyMismatch})
	default:
		return false
	}
	return true
}

// list は、オーナーに、メンバーの一覧を返す。
func (h *memberHandlers) list(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	list, err := h.service.Members(r.Context(), user.ID, workspaceID)
	if err != nil {
		if !writeWorkspaceError(w, err) {
			writeInternalError(w, r, "メンバーの一覧を読めませんでした", err)
		}
		return
	}
	res := membersResponse{Members: make([]memberResponse, 0, len(list))}
	for _, m := range list {
		res.Members = append(res.Members, memberResponse{ID: m.ID, LoginID: m.LoginID, DisplayName: m.DisplayName, IsOwner: m.IsOwner})
	}
	writeJSON(w, http.StatusOK, res)
}

// kick は、オーナーが、ほかのメンバーをキックする（F-32）。もうキックされている人なら、そのまま成功（C-04）。
func (h *memberHandlers) kick(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok1 := parseID(r.PathValue("id"))
	targetID, ok2 := parseID(r.PathValue("userID"))
	if !ok1 || !ok2 {
		writeNotFound(w)
		return
	}
	var req memberActionRequest
	if !decodeBody(w, r, &req) {
		return
	}
	changed, err := h.service.Kick(r.Context(), user.ID, workspaceID, targetID, req.ClientKey)
	if err != nil {
		switch {
		case writeWorkspaceError(w, err):
		case errors.Is(err, workspace.ErrCannotKickSelf):
			writeError(w, http.StatusConflict, errorResponse{Code: codeCannotKickSelf, Message: msgCannotKickSelf})
		default:
			writeInternalError(w, r, "キックできませんでした", err)
		}
		return
	}
	// 2 回届いたとき（もう済んでいた）も、知らせをもう一度送る（1 回目の知らせが届いていなかったときのため）。
	h.realtime.membersChanged(workspaceID, changed.Audience)
	writeJSON(w, http.StatusOK, struct{}{})
}

// leave は、メンバーが、ワークスペースを自分でやめる（A-05）。もうやめていれば、そのまま成功（C-04）。
func (h *memberHandlers) leave(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	var req memberActionRequest
	if !decodeBody(w, r, &req) {
		return
	}
	changed, err := h.service.Leave(r.Context(), user.ID, workspaceID, req.ClientKey)
	if err != nil {
		switch {
		case writeWorkspaceError(w, err):
		case errors.Is(err, workspace.ErrOwnerCannotLeave):
			writeError(w, http.StatusConflict, errorResponse{Code: codeOwnerCannotLeave, Message: msgOwnerCannotLeave})
		default:
			writeInternalError(w, r, "やめられませんでした", err)
		}
		return
	}
	h.realtime.membersChanged(workspaceID, changed.Audience)
	writeJSON(w, http.StatusOK, struct{}{})
}

// transferOwner は、オーナーが、ほかのメンバーにオーナーを譲る（A-02）。もう相手がオーナーなら、そのまま成功（C-04）。
func (h *memberHandlers) transferOwner(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	var req transferOwnerRequest
	if !decodeBody(w, r, &req) {
		return
	}
	// 相手の番号がない・0 以下・自分は、画面のプログラムの間違い（画面にはボタンを出さない）。
	if req.UserID <= 0 || req.UserID == user.ID {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	changed, err := h.service.TransferOwner(r.Context(), user.ID, workspaceID, req.UserID, req.ClientKey)
	if err != nil {
		if !writeWorkspaceError(w, err) {
			writeInternalError(w, r, "オーナーを譲れませんでした", err)
		}
		return
	}
	h.realtime.membersChanged(workspaceID, changed.Audience)
	writeJSON(w, http.StatusOK, struct{}{})
}

// membersChanged は、「このワークスペースの、メンバーかオーナーが変わった」と知らせる（機能定義書の 2.1。Q-84）。
// 相手（変えたあとの active のメンバーと、キックされた人・やめた人の本人）は、変えたのと同じまとまりの中で調べてある。
// DB に確定したあとで呼ぶ。同じ人が 2 回入っていても、1 回だけ送る。
func (h *realtimeHandlers) membersChanged(workspaceID int64, userIDs []int64) {
	h.hub.Publish(uniqueIDs(userIDs), realtime.Event{Type: realtime.TypeMembers, WorkspaceID: workspaceID})
}

// uniqueIDs は、番号の重なりを除いた一覧を返す（並びは、最初に出てきた順）。
func uniqueIDs(ids []int64) []int64 {
	seen := make(map[int64]struct{}, len(ids))
	unique := make([]int64, 0, len(ids))
	for _, id := range ids {
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	return unique
}
