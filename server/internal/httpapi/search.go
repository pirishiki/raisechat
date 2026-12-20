package httpapi

import (
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pirishiki/raisechat/server/internal/message"
)

// 検索を打ち切るまでの長さの既定（F-19「時間がかかりすぎたとき」）。
const defaultSearchTimeout = 5 * time.Second

// 検索の断りの code（F-19「時間がかかりすぎたとき」）。
const codeSearchTimeout = "search_timeout"

// 画面に届く文（機能定義書の 2.2・F-19）。
const (
	msgSearchTooLong      = "探す言葉は 100 文字までにしてください"
	msgSearchTooLarge     = "探す言葉のデータが大きすぎます。絵文字や記号を減らしてください"
	msgSearchTooManyWords = "探す言葉は 10 個までにしてください"
	msgSearchEmpty        = "探す言葉か、絞り込みを入れてください"
	msgSearchTimeout      = "時間がかかりすぎました。言葉を長くするか、絞り込んでください。"
)

// searchHandlers は、メッセージ検索（F-19・A-03）の呼び出しを受ける。
type searchHandlers struct {
	auth          *authHandlers
	service       *message.Service
	timeout       time.Duration
	pauseForTest  message.SearchPause
	windowForTest message.SearchWindow
}

type searchConversationResponse struct {
	ID   int64  `json:"id"`
	Kind string `json:"kind"`
	// チャンネルの名前か、DM の相手の今の表示名。
	Name      string `json:"name"`
	IsPrivate bool   `json:"is_private"`
}

type searchHitResponse struct {
	Conversation searchConversationResponse `json:"conversation"`
	// 会話を開いて読むときと同じ形（Q-217）。
	Message messageResponse `json:"message"`
}

// toSearchHitResponse は、結果の 1 件を返事の形にする（検索と、結果の読み直しで同じ形。Q-252）。
func toSearchHitResponse(hit message.SearchHit, viewerID int64) searchHitResponse {
	return searchHitResponse{
		Conversation: searchConversationResponse{
			ID:        hit.Conversation.ID,
			Kind:      hit.Conversation.Kind,
			Name:      hit.Conversation.Name,
			IsPrivate: hit.Conversation.IsPrivate,
		},
		Message: toMessageResponse(hit.Message, viewerID),
	}
}

type searchResponse struct {
	Results []searchHitResponse `json:"results"`
	HasMore bool                `json:"has_more"`
	// 続きを聞くための印。続きがなければ空。
	Cursor string `json:"cursor"`
}

// search は、GET /api/workspaces/{id}/search?q=…&conversation=…&user=…&cursor=…（F-19・A-03）。
func (h *searchHandlers) search(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}

	query := r.URL.Query()
	badRequest := func() {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
	}
	// 同じ名前を 2 つ付けた呼び出しは、どのつもりか決められないので断る（会話の読み方と同じ）。
	for _, name := range []string{"q", "conversation", "user", "cursor"} {
		if len(query[name]) > 1 {
			badRequest()
			return
		}
	}

	in := message.SearchInput{Timeout: h.timeout, PauseForTest: h.pauseForTest, WindowForTest: h.windowForTest}
	// 番号は、URL の中の番号と同じ読み方（1 以上・普通の書き方だけ）。
	for name, dst := range map[string]*int64{"conversation": &in.ConversationID, "user": &in.AuthorID} {
		if !query.Has(name) {
			continue
		}
		id, valid := parseID(query.Get(name))
		if !valid {
			badRequest()
			return
		}
		*dst = id
	}
	if query.Has("cursor") {
		c, valid := message.ParseSearchCursor(query.Get("cursor"))
		if !valid {
			badRequest()
			return
		}
		in.Cursor = &c
	}

	q := query.Get("q")
	// 壊れた文字（%FF など）と NUL は、本文と同じく断る（DB に送れない・何を探すか決められない）。
	if !utf8.ValidString(q) || strings.ContainsRune(q, 0) {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容に、読めない文字が入っています"})
		return
	}
	words, problem := message.CheckSearchQuery(q)
	fieldError := ""
	switch {
	case problem == message.SearchTooLong:
		fieldError = msgSearchTooLong
	case problem == message.SearchTooLarge:
		fieldError = msgSearchTooLarge
	case problem == message.SearchTooManyWords:
		fieldError = msgSearchTooManyWords
	case len(words) == 0 && in.ConversationID == 0 && in.AuthorID == 0:
		// 言葉も絞り込みもない（Q-216）。
		fieldError = msgSearchEmpty
	}
	if fieldError != "" {
		writeError(w, http.StatusUnprocessableEntity, errorResponse{
			Code:    codeValidation,
			Message: "入力を確かめてください",
			Fields:  map[string]string{"q": fieldError},
		})
		return
	}
	in.Words = words

	result, err := h.service.Search(r.Context(), user.ID, workspaceID, in)
	switch {
	case errors.Is(err, message.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, message.ErrSearchTimeout):
		writeError(w, http.StatusServiceUnavailable, errorResponse{Code: codeSearchTimeout, Message: msgSearchTimeout})
		return
	case err != nil:
		writeInternalError(w, r, "メッセージを探せませんでした", err)
		return
	}

	res := searchResponse{Results: make([]searchHitResponse, 0, len(result.Hits))}
	for _, hit := range result.Hits {
		res.Results = append(res.Results, toSearchHitResponse(hit, user.ID))
	}
	if result.Next != nil {
		res.HasMore = true
		res.Cursor = result.Next.String()
	}
	writeJSON(w, http.StatusOK, res)
}

type searchRefreshResponse struct {
	Results []searchHitResponse `json:"results"`
}

// refresh は、GET /api/workspaces/{id}/messages?ids=1,2,3（検索の結果の読み直し。F-19「結果の読み直し」・Q-252）。
func (h *searchHandlers) refresh(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, ok := parseID(r.PathValue("id"))
	if !ok {
		writeNotFound(w)
		return
	}
	ids, ok := parseRefreshIDs(r.URL.Query()["ids"])
	if !ok {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}

	hits, err := h.service.RefreshSearch(r.Context(), user.ID, workspaceID, message.SearchRefreshInput{
		IDs: ids, Timeout: h.timeout, PauseForTest: h.pauseForTest, WindowForTest: h.windowForTest,
	})
	switch {
	case errors.Is(err, message.ErrNotFound):
		writeNotFound(w)
		return
	case errors.Is(err, message.ErrSearchTimeout):
		writeError(w, http.StatusServiceUnavailable, errorResponse{Code: codeSearchTimeout, Message: msgSearchTimeout})
		return
	case err != nil:
		writeInternalError(w, r, "検索の結果を読み直せませんでした", err)
		return
	}

	res := searchRefreshResponse{Results: make([]searchHitResponse, 0, len(hits))}
	for _, hit := range hits {
		res.Results = append(res.Results, toSearchHitResponse(hit, user.ID))
	}
	writeJSON(w, http.StatusOK, res)
}

// parseRefreshIDs は、読み直しの ids（「,」でつないだ番号）を読む。
// 1〜SearchRefreshMax 個で、どれも URL の中の番号と同じ形（parseID）、重なりなし、ids は 1 つだけ、のときだけ true。
func parseRefreshIDs(values []string) ([]int64, bool) {
	if len(values) != 1 || values[0] == "" {
		return nil, false
	}
	// 分ける前に数を数える（とても長い ids を、全部分けてから断る、をしない）。
	if strings.Count(values[0], ",")+1 > message.SearchRefreshMax {
		return nil, false
	}
	parts := strings.Split(values[0], ",")
	ids := make([]int64, 0, len(parts))
	seen := make(map[int64]bool, len(parts))
	for _, p := range parts {
		id, ok := parseID(p)
		if !ok || seen[id] {
			return nil, false
		}
		seen[id] = true
		ids = append(ids, id)
	}
	return ids, true
}
