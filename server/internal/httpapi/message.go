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
	// ユーザー ID（表示名を押して出す小さい札に使う。F-12・Q-126）。
	LoginID string `json:"login_id"`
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
	// 編集した時刻（世界共通の時刻）。編集していなければ null。
	EditedAt *string `json:"edited_at"`
	// 最後に編集・削除したときの、会話の「変わった回数」の番号（一度も変えていなければ 0。Q-93）。
	// 画面は、編集を始めたときのこの数を、保存のときに base として送る（Q-94）。
	ChangeSeq int64 `json:"change_seq"`
	// 消されたメッセージか（本文は空）。本流の一覧では、消されていない返信が残っている親だけが true で入る（F-14）。
	Deleted bool `json:"deleted"`
	// スレッドの親の番号。本流のメッセージは null（F-14）。
	ParentID *int64 `json:"parent_id"`
	// 消されていない返信の数（本流のメッセージだけ。返信は 0。Q-113）。
	ReplyCount int `json:"reply_count"`
	// 消されていない返信のうち、一番新しいものの書いた時刻（世界共通の時刻）。返信がなければ null。
	LastReplyAt *string `json:"last_reply_at"`
	// 付いた絵文字（最初に付けられた順。F-17・Q-145）。ないときは空の一覧。
	Reactions []reactionResponse `json:"reactions"`
	// 付いた画像・動画（付けた順。F-16）。ないときは空の一覧。
	Attachments []attachmentResponse `json:"attachments"`
	// 名前で呼ばれた宛先（F-18）。画面は、本文の「@ユーザー ID」のうち、ここにあって active な人だけを「@表示名」で色をつけて出す。
	Mentions []mentionUserResponse `json:"mentions"`
	// @channel を使ったか（チャンネルの本流のメッセージだけ。A-04）。
	MentionsChannel bool `json:"mentions_channel"`
	// 消されていない返信に、見ている人宛てのメンションがあるか（本流のメッセージだけ。親を薄いオレンジにする。Q-167）。
	ReplyMentionsMe bool `json:"reply_mentions_me"`
}

// mentionUserResponse は、メッセージの宛先 1 人（F-18）。
type mentionUserResponse struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
	// 今そのワークスペースのメンバーか（いなくなった人への @ は、ただの文字に戻す）。
	Active bool `json:"active"`
}

// reactionResponse は、メッセージに付いた絵文字 1 種類（F-17）。
type reactionResponse struct {
	Emoji string `json:"emoji"`
	Count int    `json:"count"`
	// 見ている人が付けているか。
	Mine bool `json:"mine"`
	// 付けた人（付けた順に 10 人まで。Q-144）。
	Users []reactionUserResponse `json:"users"`
}

type reactionUserResponse struct {
	ID          int64  `json:"id"`
	DisplayName string `json:"display_name"`
}

// threadResponse は、スレッドを読んだ返事（F-14）。
type threadResponse struct {
	Parent     messageResponse   `json:"parent"`
	Messages   []messageResponse `json:"messages"`
	HasOlder   bool              `json:"has_older"`
	HasNewer   bool              `json:"has_newer"`
	LastChange int64             `json:"last_change"`
	LastSeq    int64             `json:"last_seq"`
}

type messageListResponse struct {
	Messages []messageResponse `json:"messages"`
	HasOlder bool              `json:"has_older"`
	HasNewer bool              `json:"has_newer"`
	// 読んだ瞬間の、会話の「変わった回数」の番号（Q-93）。
	LastChange int64 `json:"last_change"`
	// 読んだ瞬間の、会話の一番新しい通し番号（返信も入る）。画面が既読にする範囲を決めるのに使う（Q-153）。
	LastSeq int64 `json:"last_seq"`
	// 開いたときの読み込みでだけ付く、自分の「どこまで読んだか」（「ここから未読」の線。Q-159）。
	// 会話に入っていない（未読を数えない）ときは付けない。
	ReadSeq *int64 `json:"read_seq,omitempty"`
	// DM の相手（開いたときの読み込みで、DM のときだけ付く）。一覧にまだない DM を URL で開いたときに使う（Q-127）。
	DMPartner *dmPartnerResponse `json:"dm_partner,omitempty"`
}

type messageChangesResponse struct {
	Messages   []messageResponse `json:"messages"`
	HasMore    bool              `json:"has_more"`
	LastChange int64             `json:"last_change"`
	LastSeq    int64             `json:"last_seq"`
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
	var parentID *int64
	if m.ParentID != 0 {
		id := m.ParentID
		parentID = &id
	}
	return messageResponse{
		ClientKey: clientKey,
		ID:        m.ID,
		Seq:       m.Seq,
		User:      messageUserResponse{ID: m.UserID, DisplayName: m.UserDisplayName, LoginID: m.UserLoginID},
		Body:      m.Body,
		// 時刻は、世界共通の時刻（UTC）で返す。見ている人の時計に直すのは、画面の仕事。
		CreatedAt:   m.CreatedAt.UTC().Format(time.RFC3339Nano),
		EditedAt:    formatTime(m.EditedAt),
		ChangeSeq:   m.ChangeSeq,
		Deleted:     m.Deleted,
		ParentID:    parentID,
		ReplyCount:  m.ReplyCount,
		LastReplyAt: formatTime(m.LastReplyAt),
		Reactions:   toReactionResponses(m.Reactions),
		Attachments: toAttachmentResponses(m.Attachments),
		Mentions:    toMentionResponses(m.Mentions),
		// 消されたメッセージの宛先は、出さない（本文がないので、色をつける所もない）。
		MentionsChannel: m.MentionsChannel && !m.Deleted,
		ReplyMentionsMe: m.ReplyMentionsMe,
	}
}

// toMentionResponses は、宛先を返事の形に直す。nil も、空の一覧にする。
func toMentionResponses(list []message.MentionUser) []mentionUserResponse {
	res := make([]mentionUserResponse, 0, len(list))
	for _, u := range list {
		res = append(res, mentionUserResponse{ID: u.ID, LoginID: u.LoginID, DisplayName: u.DisplayName, Active: u.Active})
	}
	return res
}

// toReactionResponses は、リアクションを返事の形に直す。送ったばかりのメッセージ（nil）も、空の一覧にする。
func toReactionResponses(list []message.Reaction) []reactionResponse {
	res := make([]reactionResponse, 0, len(list))
	for _, r := range list {
		users := make([]reactionUserResponse, 0, len(r.Users))
		for _, u := range r.Users {
			users = append(users, reactionUserResponse{ID: u.ID, DisplayName: u.DisplayName})
		}
		res = append(res, reactionResponse{Emoji: r.Emoji, Count: r.Count, Mine: r.Mine, Users: users})
	}
	return res
}

// formatTime は、時刻を世界共通の時刻の文字にする。nil は nil のまま（返事では null）。
func formatTime(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := t.UTC().Format(time.RFC3339Nano)
	return &s
}

// toMessageResponses は、メッセージの並びを返事の形に直す。0 件のときも、null ではなく空の一覧にする。
func toMessageResponses(list []message.Message, viewerID int64) []messageResponse {
	res := make([]messageResponse, 0, len(list))
	for _, m := range list {
		res = append(res, toMessageResponse(m, viewerID))
	}
	return res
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
	hasBefore, hasAfter, hasChanged := query.Has("before"), query.Has("after"), query.Has("changed_after")
	hasAround := query.Has("around")
	badRequest := func() {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
	}
	// 2 つ以上を付けた・同じ名前を 2 つ付けた呼び出しは、どのつもりか決められないので断る。
	given := 0
	for _, has := range []bool{hasBefore, hasAfter, hasChanged, hasAround} {
		if has {
			given++
		}
	}
	if given > 1 || len(query["before"]) > 1 || len(query["after"]) > 1 || len(query["changed_after"]) > 1 ||
		len(query["around"]) > 1 {
		badRequest()
		return
	}

	if hasChanged {
		// ?changed_after=N：会話の「変わった回数」の番号 N より後に編集・削除されたもの（Q-93）。0 は「最初から」。
		after, valid := parseSeq(query.Get("changed_after"), 0)
		if !valid {
			badRequest()
			return
		}
		changes, err := h.service.Changes(r.Context(), user.ID, workspaceID, conversationID, after)
		if !writeMessageReadError(w, r, err) {
			return
		}
		writeJSON(w, http.StatusOK, messageChangesResponse{
			Messages:   toMessageResponses(changes.Messages, user.ID),
			HasMore:    changes.HasMore,
			LastChange: changes.LastChange,
			LastSeq:    changes.LastSeq,
		})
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
	case hasAround:
		// ?around=N：検索の結果から移るときの、通し番号 N のまわり（F-19「そのメッセージへ移る」。Q-214）。
		seq, valid := parseSeq(query.Get("around"), 1)
		if !valid {
			badRequest()
			return
		}
		page, err = h.service.Around(r.Context(), user.ID, workspaceID, conversationID, seq)
	default:
		page, err = h.service.Latest(r.Context(), user.ID, workspaceID, conversationID)
	}
	if !writeMessageReadError(w, r, err) {
		return
	}
	res := messageListResponse{
		Messages:   toMessageResponses(page.Messages, user.ID),
		HasOlder:   page.HasOlder,
		HasNewer:   page.HasNewer,
		LastChange: page.LastChange,
		LastSeq:    page.LastSeq,
		ReadSeq:    page.ReadSeq,
	}
	if p := page.DMPartner; p != nil {
		res.DMPartner = &dmPartnerResponse{ID: p.ID, LoginID: p.LoginID, DisplayName: p.DisplayName, Active: p.Active}
	}
	writeJSON(w, http.StatusOK, res)
}

// writeMessageNotFound は、「会話は読めるが、その番号のメッセージがその会話にない」の返事を書く（L-194）。
// 「会話が読めない」（not_found）と分ける。画面は、こちらの時だけ、そのメッセージへの書きかけを
// 「削除されました」の枠へ移す（抜けただけの人の書きかけを移さない）。
// message.ErrMessageNotFound は、会話を読めると確かめたあとにだけ返るので、読めない会話のことは何も教えない（C-02）。
func writeMessageNotFound(w http.ResponseWriter) {
	writeError(w, http.StatusNotFound, errorResponse{Code: codeMessageNotFound, Message: "このメッセージは見つかりません。"})
}

// writeMessageReadError は、読む呼び出しの失敗を返事に書く。失敗がなければ何も書かずに true を返す。
func writeMessageReadError(w http.ResponseWriter, r *http.Request, err error) bool {
	switch {
	case err == nil:
		return true
	case errors.Is(err, message.ErrNotFound):
		writeNotFound(w)
	case errors.Is(err, message.ErrMessageNotFound):
		writeMessageNotFound(w)
	case errors.Is(err, message.ErrDeleted):
		writeChannelDeleted(w)
	default:
		writeInternalError(w, r, "メッセージを読めませんでした", err)
	}
	return false
}

// messagePath は、URL の中のワークスペース・会話・メッセージの番号を読む。形が違うときは 404 を書いて false を返す。
func messagePath(w http.ResponseWriter, r *http.Request) (workspaceID, conversationID, messageID int64, ok bool) {
	workspaceID, conversationID, ok = conversationPath(w, r)
	if !ok {
		return 0, 0, 0, false
	}
	messageID, ok = parseID(r.PathValue("messageID"))
	if !ok {
		writeNotFound(w)
		return 0, 0, 0, false
	}
	return workspaceID, conversationID, messageID, true
}

// get は、会話のメッセージ 1 つを返す（消されたものも、deleted を true にして返す）。
func (h *messageHandlers) get(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, messageID, ok := messagePath(w, r)
	if !ok {
		return
	}
	m, err := h.service.Get(r.Context(), user.ID, workspaceID, conversationID, messageID)
	if !writeMessageReadError(w, r, err) {
		return
	}
	writeJSON(w, http.StatusOK, messageSentResponse{Message: toMessageResponse(m, user.ID)})
}

// 編集・削除で足した、エラーの種類（F-13）。
const (
	// 会話は読めるが、その番号のメッセージがその会話にない（スレッドでは、返信を親に指した時も。L-194）。
	codeMessageNotFound = "message_not_found"
	// メッセージがもう消されている（編集・2 回目の送信。Q-98）。
	codeMessageDeleted = "message_deleted"
	// 編集を始めたあとに、ほかの画面で直されていた（Q-94）。message に今のメッセージを入れる。
	codeEditConflict = "edit_conflict"
	// 書いた本人でない・オーナーでない（C-03）。
	codeNotAllowed = "not_allowed"
)

type editMessageRequest struct {
	Body string `json:"body"`
	// 編集を始めたときのメッセージの版（change_seq）。0 以上。
	Base *int64 `json:"base"`
	// 保存したあとの添付の組（残すものと足すもの。Q-187）。付けなければ、添付は変えない。
	AttachmentIDs *[]int64 `json:"attachment_ids"`
	mentionRequest
}

// mentionRequest は、画面が本文から見つけたメンションの宛先（Q-168）。送る・編集の入力に入る。
// ない・空なら、宛先なし（サーバーは、本文にあるか・入っている人かを確かめてから使う）。
type mentionRequest struct {
	// メンションのユーザー ID（@ のあとの言葉）。
	Mentions []string `json:"mentions"`
	// @channel を書いたか。
	MentionChannel bool `json:"mention_channel"`
}

func (m mentionRequest) input() message.MentionInput {
	return message.MentionInput{IDs: m.Mentions, Channel: m.MentionChannel}
}

type editMessageResponse struct {
	Message messageResponse `json:"message"`
	// 本当に書き換えたか（本文が同じで何も変えなかったときは false。Q-99）。
	Changed bool `json:"changed"`
}

type editConflictResponse struct {
	errorResponse
	// 今のメッセージ。画面は、その本文を見せ、次の保存では、その版で送る。
	Current messageResponse `json:"current"`
}

// writeChangeError は、編集・削除の失敗を返事に書く。失敗がなければ何も書かずに true を返す。
// notAllowed は、本人・オーナーでないときの文（編集と削除で変える）。
func writeChangeError(w http.ResponseWriter, r *http.Request, err error, viewerID int64, notAllowed, what string) bool {
	var verr *message.ValidationError
	var conflict *message.EditConflictError
	switch {
	case err == nil:
		return true
	case writeAttachmentRefError(w, err):
	case errors.As(err, &verr):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{
			Code:    codeValidation,
			Message: "入力を確かめてください",
			Fields:  verr.Fields,
		})
	case errors.As(err, &conflict):
		writeJSON(w, http.StatusConflict, editConflictResponse{
			errorResponse: errorResponse{
				Code:    codeEditConflict,
				Message: "ほかの画面で、この文に直されています。このまま保存すると、置き換わります。",
			},
			Current: toMessageResponse(conflict.Current, viewerID),
		})
	case errors.Is(err, message.ErrMessageDeleted):
		writeError(w, http.StatusConflict, errorResponse{Code: codeMessageDeleted, Message: "このメッセージは削除されました。"})
	case errors.Is(err, message.ErrNotAllowed):
		writeError(w, http.StatusForbidden, errorResponse{Code: codeNotAllowed, Message: notAllowed})
	case errors.Is(err, message.ErrNotFound):
		writeNotFound(w)
	case errors.Is(err, message.ErrMessageNotFound):
		writeMessageNotFound(w)
	case errors.Is(err, message.ErrDeleted):
		writeChannelDeleted(w)
	default:
		writeInternalError(w, r, what, err)
	}
	return false
}

// edit は、自分のメッセージの本文を直す（F-13）。
func (h *messageHandlers) edit(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, messageID, ok := messagePath(w, r)
	if !ok {
		return
	}
	var req editMessageRequest
	if !decodeBodyLimit(w, r, &req, maxMessageBodyBytes) {
		return
	}
	if req.Base == nil || *req.Base < 0 {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	var edited message.Edited
	var err error
	if req.AttachmentIDs != nil {
		edited, err = h.service.EditWithAttachments(r.Context(), user.ID, workspaceID, conversationID, messageID, req.Body, *req.Base,
			*req.AttachmentIDs, req.input())
	} else {
		edited, err = h.service.EditWith(r.Context(), user.ID, workspaceID, conversationID, messageID, req.Body, *req.Base, req.input())
	}
	if !writeChangeError(w, r, err, user.ID, "このメッセージは直せません。", "メッセージを直せませんでした") {
		return
	}
	if edited.Changed {
		// 読める人に、「メッセージが変わった」と知らせる（Q-93）。何も変えなかったときは、知らせない（Q-99）。
		h.realtime.messageChanged(r.Context(), workspaceID, conversationID, edited.Change)
		// 編集で新しく宛先になった人に、ブラウザの通知の中身を送る（F-18「編集で足したとき」）。
		h.realtime.notify(r.Context(), workspaceID, conversationID, edited.Message, edited.Notify)
	}
	writeJSON(w, http.StatusOK, editMessageResponse{Message: toMessageResponse(edited.Message, user.ID), Changed: edited.Changed})
}

// remove は、メッセージを消す（F-13・A-01）。もう消えていても成功（2 回押し）。
func (h *messageHandlers) remove(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, messageID, ok := messagePath(w, r)
	if !ok {
		return
	}
	deleted, err := h.service.Delete(r.Context(), user.ID, workspaceID, conversationID, messageID)
	if !writeChangeError(w, r, err, user.ID, "このメッセージを削除できません。", "メッセージを削除できませんでした") {
		return
	}
	if deleted.Changed {
		h.realtime.messageChanged(r.Context(), workspaceID, conversationID, deleted.Change)
	}
	w.WriteHeader(http.StatusNoContent)
}

type sendMessageRequest struct {
	Body      string `json:"body"`
	ClientKey string `json:"client_key"`
	// 返信先（スレッドの親）の番号。ない・null なら本流に送る（F-14）。
	// 数でないもの（文字・true・小数）は、読み込みで失敗して 400 になる。
	ParentID *int64 `json:"parent_id"`
	// 付ける添付の番号（アップロードの返事の id。10 個まで。F-16）。添付があれば、本文は空でもよい。
	AttachmentIDs []int64 `json:"attachment_ids"`
	mentionRequest
}

// スレッドで足した、エラーの種類（F-14）。
const (
	// 返信先が、その会話にない。
	codeParentNotFound = "parent_not_found"
	// 返信先が返信（返信への返信）。
	codeParentIsReply = "parent_is_reply"
	// 返信先が消されていて、消されていない返信も残っていない（Q-116）。
	codeParentDeleted = "parent_deleted"
)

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

	if req.ParentID != nil && *req.ParentID <= 0 {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}

	var parentID int64
	if req.ParentID != nil {
		parentID = *req.ParentID
	}
	sent, err := h.service.SendWithAttachments(r.Context(), user.ID, workspaceID, conversationID, parentID, req.Body, req.ClientKey, req.AttachmentIDs, req.input())
	// 書けないので断るが、同じ送信がもう届いていたときの印（L-139）。断りの番号・種類・文は、印がないときと同じ。
	var delivered *message.DeliveredError
	arrived, arrivedDeleted := false, false
	if errors.As(err, &delivered) {
		arrived, arrivedDeleted = true, delivered.Deleted
	}
	var verr *message.ValidationError
	switch {
	case err != nil && writeAttachmentRefError(w, err):
		return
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
		res := notFoundResponse()
		res.Delivered, res.Deleted = arrived, arrivedDeleted
		writeError(w, http.StatusNotFound, res)
		return
	case errors.Is(err, message.ErrDeleted):
		writeChannelDeleted(w)
		return
	case errors.Is(err, message.ErrNotJoined):
		// 入っていないパブリックチャンネル。読めるが、書けない（403：誰かは分かっているが、させない）。
		writeError(w, http.StatusForbidden, errorResponse{Code: codeNotJoined, Message: msgChannelNotJoined, Delivered: arrived, Deleted: arrivedDeleted})
		return
	case errors.Is(err, message.ErrMessageDeleted):
		// 同じ合言葉の 2 回目の送信だが、前のメッセージはもう消されていた（Q-98）。入れ直さない。文は、画面が自分で出すものと同じ（Q-688）。
		writeError(w, http.StatusConflict, errorResponse{
			Code:    codeMessageDeleted,
			Message: "送った文は、届いたあとに削除されました。",
		})
		return
	case errors.Is(err, message.ErrParentNotFound):
		// 「見つかりません」（404 の not_found）と分ける。画面は、会話ごと見つからないのではなく、
		// スレッドだけを閉じる形にする（F-14「返信先が見つからない」）。
		writeError(w, http.StatusNotFound, errorResponse{
			Code:    codeParentNotFound,
			Message: "返信先のメッセージが見つかりません。送れませんでした。",
		})
		return
	case errors.Is(err, message.ErrParentIsReply):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{
			Code:    codeParentIsReply,
			Message: "このメッセージには返信できません。送れませんでした。",
		})
		return
	case errors.Is(err, message.ErrParentDeleted):
		writeError(w, http.StatusConflict, errorResponse{
			Code:    codeParentDeleted,
			Message: "返信先のメッセージは削除されました。送れませんでした。",
		})
		return
	case errors.Is(err, message.ErrClientKeyMismatch):
		writeError(w, http.StatusConflict, errorResponse{
			Code:    codeClientKeyMismatch,
			Message: "送れませんでした。もう一度送ってください。",
		})
		return
	case errors.Is(err, message.ErrPartnerGone):
		// DM の相手が、もうワークスペースにいない（F-12・Q-131）。画面は文を書きかけに戻し、入力欄の場所を変える。
		writeError(w, http.StatusConflict, errorResponse{Code: codeDMPartnerGone, Message: msgDMPartnerGoneSend})
		return
	case err != nil:
		writeInternalError(w, r, "メッセージを送れませんでした", err)
		return
	}

	// DM の最初のメッセージなら、2 人に「一覧が変わった」と知らせる（相手の一覧に DM を出すため。Q-127・Q-132）。
	if len(sent.DMUsers) == 2 && sent.Message.Seq == 1 {
		h.realtime.publishChannels(workspaceID, sent.DMUsers)
	}

	// 読める人に、「新しいメッセージが入った」と知らせる（機能定義書の 2.1）。
	// 2 回目の送信（前のものを返すとき）でも、もう一度知らせる。
	// 1 回目の知らせが届いていなかった画面があっても、ここで取り直せる。
	// 返信は、本流の通し番号の取り直しを動かさないよう、message ではなく message_changed で知らせる
	// （親の「返信 n 件」が変わった。開いているスレッドは、それを見て返信を取り直す。Q-114）。
	if req.ParentID != nil {
		h.realtime.messageChanged(r.Context(), workspaceID, conversationID, sent.Change)
	} else {
		h.realtime.messageCreated(r.Context(), workspaceID, conversationID, sent.Message.Seq)
	}
	// メンションされた人・DM の相手に、ブラウザの通知の中身を送る（F-42。Q-165）。
	// 2 回目の送信（Replayed）では、宛先は空（1 回目で送ってある）。
	h.realtime.notify(r.Context(), workspaceID, conversationID, sent.Message, sent.Notify)

	status := http.StatusCreated
	if sent.Replayed {
		status = http.StatusOK
	}
	writeJSON(w, status, messageSentResponse{Message: toMessageResponse(sent.Message, user.ID)})
}

// replies は、スレッドの親と返信を返す（F-14）。
//   - 何も付けない：新しい 50 件
//   - ?before=N：通し番号 N より古い 50 件
//   - ?after=N：通し番号 N より新しい分を、古いほうから 50 件まで
//
// 親がない・ほかの会話・返信を指したときは、404（見つかりません）。
// 親が消されて返信も残っていないときは、失敗にせず、消された親と空の一覧を返す（画面が「削除されました」と出す）。
func (h *messageHandlers) replies(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, parentID, ok := messagePath(w, r)
	if !ok {
		return
	}
	query := r.URL.Query()
	hasBefore, hasAfter, hasAround := query.Has("before"), query.Has("after"), query.Has("around")
	badRequest := func() {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
	}
	// 2 つ以上を付けた・同じ名前を 2 つ付けた呼び出しは、どのつもりか決められないので断る（本流の読み込みと同じ）。
	given := 0
	for _, has := range []bool{hasBefore, hasAfter, hasAround} {
		if has {
			given++
		}
	}
	if given > 1 || len(query["before"]) > 1 || len(query["after"]) > 1 || len(query["around"]) > 1 {
		badRequest()
		return
	}

	var page message.ThreadPage
	var err error
	switch {
	case hasBefore:
		seq, valid := parseSeq(query.Get("before"), 1)
		if !valid {
			badRequest()
			return
		}
		page, err = h.service.ThreadBefore(r.Context(), user.ID, workspaceID, conversationID, parentID, seq)
	case hasAfter:
		seq, valid := parseSeq(query.Get("after"), 0)
		if !valid {
			badRequest()
			return
		}
		page, err = h.service.ThreadAfter(r.Context(), user.ID, workspaceID, conversationID, parentID, seq)
	case hasAround:
		// ?around=N：検索の結果から返信へ移るときの、スレッドの中の通し番号 N のまわり（Q-214）。
		seq, valid := parseSeq(query.Get("around"), 1)
		if !valid {
			badRequest()
			return
		}
		page, err = h.service.ThreadAround(r.Context(), user.ID, workspaceID, conversationID, parentID, seq)
	default:
		page, err = h.service.Thread(r.Context(), user.ID, workspaceID, conversationID, parentID)
	}
	if !writeMessageReadError(w, r, err) {
		return
	}
	writeJSON(w, http.StatusOK, threadResponse{
		Parent:     toMessageResponse(page.Parent, user.ID),
		Messages:   toMessageResponses(page.Messages, user.ID),
		HasOlder:   page.HasOlder,
		HasNewer:   page.HasNewer,
		LastChange: page.LastChange,
		LastSeq:    page.LastSeq,
	})
}
