package httpapi

import (
	"errors"
	"net/http"

	"github.com/pirishiki/raisechat/server/internal/workspace"
)

const (
	// 自分宛ての DM を始めようとした（F-12）。
	codeDMSelf = "dm_self"
	// DM の相手が、もうワークスペースにいない（送るとき。F-12・Q-131）。
	codeDMPartnerGone = "dm_partner_gone"
)

// 画面に出す文（機能定義書の F-12 と 2.2 が本体）。
const (
	msgDMSelf            = "自分には DM を送れません。"
	msgDMPartnerGoneSend = "この人はワークスペースにいません。送れませんでした。"
)

// 1 人の形は、チャンネルのメンバーの窓と同じ personResponse（channel.go）を使う。
type peopleResponse struct {
	People []personResponse `json:"people"`
}

type dmPartnerResponse struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
	// 相手が今もワークスペースのメンバーか（F-12「相手がやめた・キックされた」）。
	Active bool `json:"active"`
}

type dmResponse struct {
	ID      int64             `json:"id"`
	Partner dmPartnerResponse `json:"partner"`
}

func toDMResponse(d workspace.DM) dmResponse {
	return dmResponse{ID: d.ID, Partner: dmPartnerResponse{
		ID: d.Partner.ID, LoginID: d.Partner.LoginID, DisplayName: d.Partner.DisplayName, Active: d.Partner.Active,
	}}
}

type startDMRequest struct {
	UserID int64 `json:"user_id"`
}

type startDMResponse struct {
	ConversationID int64 `json:"conversation_id"`
}

// people は、今のメンバーの一覧を返す（DM の相手を選ぶため。オーナーでなくても聞ける。Q-133）。
func (h *memberHandlers) people(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	list, err := h.service.People(r.Context(), user.ID, workspaceID)
	if err != nil {
		if !writeWorkspaceError(w, err) {
			writeInternalError(w, r, "メンバーの一覧を読めませんでした", err)
		}
		return
	}
	res := peopleResponse{People: make([]personResponse, 0, len(list))}
	for _, p := range list {
		res.People = append(res.People, personResponse{ID: p.ID, LoginID: p.LoginID, DisplayName: p.DisplayName})
	}
	writeJSON(w, http.StatusOK, res)
}

// startDM は、DM を開く（F-12）。もうあれば、その DM の番号を返す（Q-130）。
// 開けたら、本人のほかのタブに `channels` の知らせを送る（一覧に出すため。Q-132）。
func (h *memberHandlers) startDM(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	// 画面が思っている人と、ログインしている人が違えば、開かない（C-11）。
	if !checkExpectedUser(w, r, user) {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	var req startDMRequest
	if !decodeBody(w, r, &req) {
		return
	}
	if req.UserID <= 0 {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	started, err := h.service.StartDM(r.Context(), user.ID, workspaceID, req.UserID)
	if errors.Is(err, workspace.ErrDMSelf) {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeDMSelf, Message: msgDMSelf})
		return
	}
	if err != nil {
		if !writeWorkspaceError(w, err) {
			writeInternalError(w, r, "DM を始められませんでした", err)
		}
		return
	}
	h.realtime.publishChannels(workspaceID, []int64{user.ID})
	writeJSON(w, http.StatusOK, startDMResponse{ConversationID: started.ConversationID})
}
