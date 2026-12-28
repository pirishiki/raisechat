package httpapi

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// 返事に入れる、エラーの種類（ワークスペースで足したもの）。
const (
	codeNotFound      = "not_found"       // ない・開けない（あるかどうかは教えない。C-02）
	codeClientKeyUsed = "client_key_used" // 同じ合言葉で前に作ったものが、もう開けない
	codeRecentSame    = "recent_same"     // 少し前に、同じものを作っている（existing にその番号。L-105）
	codeUserChanged   = "user_changed"    // 画面が思っている人と、ログインの札の人が違う（別のタブで入れ替わった）
)

// 少し前に同じものを作っていて、断るときの文の後半（ワークスペースと招待リンクで同じ。機能定義書の 2.2）。
const msgRecentSameTail = "新しくは作っていません。もう 1 つ作るときは、画面を読み込み直してから、もう一度作ってください。"

type workspaceResponse struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type conversationResponse struct {
	ID        int64  `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	IsPrivate bool   `json:"is_private"`
	IsGeneral bool   `json:"is_general"`
	// チャンネルの説明（A-08）。なければ空の文字。
	Description string `json:"description"`
	// 見ている人が、この会話に入っているか。false は、入っていないパブリックチャンネル（のぞける）か、
	// オーナーに名前だけ見えるプライベートチャンネル。
	Joined bool `json:"joined"`
	// 入っている人の数。
	MemberCount int `json:"member_count"`
}

type workspaceListResponse struct {
	Workspaces []workspaceListItem `json:"workspaces"`
}

// workspaceListItem は、入っているワークスペースの一覧の 1 行。
type workspaceListItem struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
	// 見ている人が、オーナーか（自分の設定の画面で、「やめる」を出すかを決める。A-05）。
	IsOwner bool `json:"is_owner"`
}

type workspaceCreatedResponse struct {
	Workspace             workspaceResponse `json:"workspace"`
	GeneralConversationID int64             `json:"general_conversation_id"`
}

type workspaceDetailResponse struct {
	Workspace     workspaceResponse      `json:"workspace"`
	Conversations []conversationResponse `json:"conversations"`
	// 一覧の列に出す DM（F-12）。チャンネルとは別に返す。
	DMs []dmResponse `json:"dms"`
	// 見ている人が、オーナーか（画面が、設定への入り口を出すかを決めるのに使う）。
	IsOwner bool `json:"is_owner"`
	// 今あるチャンネルの数と、上限（Q-59）。オーナーにだけ付ける
	// （そのほかの人に、見えないプライベートチャンネルがいくつあるかを、教えない）。
	ChannelCount *int `json:"channel_count,omitempty"`
	ChannelLimit *int `json:"channel_limit,omitempty"`
}

type workspaceHandlers struct {
	auth    *authHandlers
	service *workspace.Service
}

// requireUser は、ログインしている人を返す。ログインしていない・確かめられない・人が替わった・操作が多すぎるときは、返事を書いて false を返す。
// 操作の回数は、ここで数える（user_limits.go）。同時に進める数の枠も、ここで取る（user_slots.go。読み込みは、ここで待つことがある）。1 つの呼び出しの中で 2 回呼ばない（2 回と数えてしまう）。
func (a *authHandlers) requireUser(w http.ResponseWriter, r *http.Request) (auth.User, bool) {
	user, loggedIn, err := a.currentUser(w, r)
	if err != nil {
		// DB の失敗などで確かめられない。「ログインしていない」とは分ける
		// （ログインしている人を、ログインの画面に移してしまわないように）。
		writeInternalError(w, r, "札を確かめられませんでした", err)
		return auth.User{}, false
	}
	if !loggedIn {
		writeUnauthenticated(w)
		return auth.User{}, false
	}
	if !checkExpectedUser(w, r, user) {
		return auth.User{}, false
	}
	if !a.takeTurn(w, r, user) || !a.takeSlot(w, r, user) {
		return auth.User{}, false
	}
	return user, true
}

// 画面が「自分は、この人としてログインしているつもり」という番号を入れて送るヘッダー。
const expectedUserHeader = "X-RaiseChat-User"

// checkExpectedUser は、画面が思っている人と、ログインの札の人が同じかを確かめる（機能定義書の C-11）。
// 違うときは、返事（409）を書いて false を返す。
//
// なぜ要るか：ログインの札（Cookie）は、ブラウザの全部のタブで 1 つ。別のタブでログアウトして
// 別の人でログインすると、開いたままの古い画面は前の人のままなのに、そこからの呼び出しには新しい人の札が付く。
// そのまま通すと、前の人が入れた名前・文が、新しい人のものとして作られてしまう。
// 古い画面には「人が変わった」と知らせ、画面のほうで確かめ直してもらう。
//
// ヘッダーがない呼び出しは、確かめずに通す（札の人として扱う）。よそのサイトからの呼び出しは、
// 別の守り（CrossOriginProtection）で断っているので、ヘッダーを外しても、得をする人はいない。
func checkExpectedUser(w http.ResponseWriter, r *http.Request, user auth.User) bool {
	raw := r.Header.Get(expectedUserHeader)
	if raw == "" {
		return true
	}
	expected, ok := parseID(raw)
	if !ok {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return false
	}
	if expected != user.ID {
		writeError(w, http.StatusConflict, errorResponse{
			Code:    codeUserChanged,
			Message: "ログインしている人が変わっています。画面を確かめ直します",
		})
		return false
	}
	return true
}

// list は、ログインしている人が入っているワークスペースを、入った順に返す。
func (h *workspaceHandlers) list(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	list, err := h.service.List(r.Context(), user.ID)
	if err != nil {
		writeInternalError(w, r, "ワークスペースの一覧を読めませんでした", err)
		return
	}
	// 0 個のときも、null ではなく空の一覧（[]）を返す。
	res := workspaceListResponse{Workspaces: make([]workspaceListItem, 0, len(list))}
	for _, ws := range list {
		res.Workspaces = append(res.Workspaces, workspaceListItem{ID: ws.ID, Name: ws.Name, IsOwner: ws.IsOwner})
	}
	writeJSON(w, http.StatusOK, res)
}

type createWorkspaceRequest struct {
	Name      string `json:"name"`
	ClientKey string `json:"client_key"`
	// 「もう 1 つ作る」で送る、本人に見せた、前に作ったものの番号（L-105）。ない・null・0 以下は、見せていないのと同じ。
	AfterID int64 `json:"after_id"`
}

// create は、ワークスペースを作る（F-21）。
// 新しく作ったら 201、同じ合言葉が前にも届いていて前のものを返すときは 200。返事の中身は同じ形。
func (h *workspaceHandlers) create(w http.ResponseWriter, r *http.Request) {
	// 先に、ログインしているかを確かめる（ログインしていない人の入力は、読まない）。
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	var req createWorkspaceRequest
	if !decodeBody(w, r, &req) {
		return
	}

	created, err := h.service.CreateAfter(r.Context(), user.ID, req.Name, req.ClientKey, req.AfterID)
	var verr *workspace.ValidationError
	var same *workspace.RecentSameError
	switch {
	case errors.As(err, &same):
		writeError(w, http.StatusConflict, errorResponse{
			Code: codeRecentSame,
			// この文を見るのは、確かめを知らない前の版の画面だけ。次にすることが分かるように書く。
			Message: "『" + same.Existing.Name + "』は、少し前に作っています。" + msgRecentSameTail,
			Existing: &existingResponse{
				ID: same.Existing.ID, Name: same.Existing.Name, GeneralConversationID: same.GeneralConversationID,
			},
		})
		return
	case errors.As(err, &verr):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{
			Code:    codeValidation,
			Message: "入力を確かめてください",
			Fields:  verr.Fields,
		})
		return
	case errors.Is(err, workspace.ErrBadClientKey):
		// 画面のプログラムの間違い。入力した人には直せないので、入力のエラーとは分ける。
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	case errors.Is(err, workspace.ErrClientKeyUsed):
		writeError(w, http.StatusConflict, errorResponse{
			Code:    codeClientKeyUsed,
			Message: "前に作ったワークスペースを開けませんでした。もう一度「作る」を押してください",
		})
		return
	case err != nil:
		writeInternalError(w, r, "ワークスペースを作れませんでした", err)
		return
	}

	status := http.StatusCreated
	if created.Replayed {
		status = http.StatusOK
	}
	writeJSON(w, status, workspaceCreatedResponse{
		Workspace:             workspaceResponse{ID: created.Workspace.ID, Name: created.Workspace.Name},
		GeneralConversationID: created.GeneralConversationID,
	})
}

// get は、ワークスペース 1 つと、その中で自分が入っているチャンネルを返す。
// ない・入ったことがない・番号の形が違うときは、どれも同じ 404（あるかどうかを教えない。C-02）。
// 自分がキックされた・やめたワークスペースは、404 のまま種類（kicked・left）を分ける（Q-85）。
func (h *workspaceHandlers) get(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	id, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	detail, err := h.service.Get(r.Context(), user.ID, id)
	// ない・入ったことがない →「見つかりません」。キックされた・やめた → そのことを分けて返す（Q-85）。
	if writeWorkspaceError(w, err) {
		return
	}
	if err != nil {
		writeInternalError(w, r, "ワークスペースを読めませんでした", err)
		return
	}
	res := workspaceDetailResponse{
		Workspace:     workspaceResponse{ID: detail.Workspace.ID, Name: detail.Workspace.Name},
		Conversations: make([]conversationResponse, 0, len(detail.Conversations)),
		IsOwner:       detail.IsOwner,
	}
	for _, c := range detail.Conversations {
		res.Conversations = append(res.Conversations, conversationResponse{
			ID: c.ID, Kind: c.Kind, Name: c.Name, IsPrivate: c.IsPrivate, IsGeneral: c.IsGeneral,
			Description: c.Description, Joined: c.Joined, MemberCount: c.MemberCount,
		})
	}
	res.DMs = make([]dmResponse, 0, len(detail.DMs))
	for _, d := range detail.DMs {
		res.DMs = append(res.DMs, toDMResponse(d))
	}
	if detail.IsOwner {
		count, limit := detail.ChannelCount, channel.MaxPerWorkspace
		res.ChannelCount, res.ChannelLimit = &count, &limit
	}
	writeJSON(w, http.StatusOK, res)
}

// parseID は、URL の中の番号を読む。1 以上の数字を、普通の書き方で書いたものだけを受け付ける。
// 「+3」「03」「3.0」のような、同じ数を表す別の書き方は断る（1 つの場所に、URL が何通りもできないように）。
func parseID(s string) (int64, bool) {
	id, err := strconv.ParseInt(s, 10, 64)
	if err != nil || id <= 0 || strconv.FormatInt(id, 10) != s {
		return 0, false
	}
	return id, true
}

func writeNotFound(w http.ResponseWriter) {
	writeError(w, http.StatusNotFound, notFoundResponse())
}

func notFoundResponse() errorResponse {
	return errorResponse{Code: codeNotFound, Message: "見つかりません"}
}
