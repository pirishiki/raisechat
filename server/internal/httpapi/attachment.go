package httpapi

import (
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/slots"
)

// 画像・動画の添付の呼び出し（機能定義書の F-16。Q-178〜Q-190）。

// 添付で足した、エラーの種類。
const (
	codeAttachmentUnsupported    = "attachment_unsupported"
	codeAttachmentTooLarge       = "attachment_too_large"
	codeAttachmentTooManyPixels  = "attachment_too_many_pixels"
	codeTooManyUnsentAttachments = "too_many_unsent_attachments"
	codeTooManyAttachments       = "too_many_attachments"
	codeAttachmentUnavailable    = "attachment_unavailable"
	codeAttachmentUploadBusy     = "attachment_upload_busy"
)

// 画面に出す文（F-16「断りの文」が本体）。ファイル名の入る文は、画面が名前を入れて出す。
const (
	msgAttachmentUnsupported   = "この種類のファイルは添付できません。"
	msgAttachmentTooLarge      = "大きすぎます（画像は 10MB、動画は 100MB まで）。"
	msgAttachmentTooManyPixels = "縦か横が大きすぎます（10,000 ピクセルまで）。"
	msgTooManyUnsent           = "送っていない添付が多すぎます（30 個まで）。送るか外してから、もう一度選んでください。"
	msgTooManyAttachments      = "添付は 1 つのメッセージに 10 個までです。"
	msgAttachmentUnavailable   = "送れなかった添付があります。印の付いた添付を外して、もう一度選んでください。"
	msgAttachmentUploadBusy    = "混み合っています。少し待ってから、もう一度試してください。"
	msgUploadFailed            = "アップロードできませんでした。少ししてから、もう一度試してください。"
)

// attachmentResponse は、添付 1 つ（メッセージの返事・アップロードの返事）。
type attachmentResponse struct {
	ID          int64  `json:"id"`
	Kind        string `json:"kind"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	FileName    string `json:"file_name"`
	// 画面に出す形の縦横。動画で測れなかったときは null（Q-183）。
	Width  *int `json:"width"`
	Height *int `json:"height"`
}

func toAttachmentResponse(a message.Attachment) attachmentResponse {
	return attachmentResponse{
		ID: a.ID, Kind: a.Kind, ContentType: a.ContentType, SizeBytes: a.SizeBytes, FileName: a.FileName,
		Width: a.Width, Height: a.Height,
	}
}

// toAttachmentResponses は、添付の並びを返事の形に直す。ないときも空の一覧（null にしない）。
func toAttachmentResponses(list []message.Attachment) []attachmentResponse {
	res := make([]attachmentResponse, 0, len(list))
	for _, a := range list {
		res = append(res, toAttachmentResponse(a))
	}
	return res
}

// attachmentUnavailableResponse は、使えない添付があったときの返事。画面は、その見本に「使えなくなりました」と出す。
type attachmentUnavailableResponse struct {
	errorResponse
	AttachmentIDs []int64 `json:"attachment_ids"`
}

// writeAttachmentRefError は、送信・編集で付ける添付の失敗を書く。添付の失敗でなければ何も書かずに false を返す。
func writeAttachmentRefError(w http.ResponseWriter, err error) bool {
	var unavailable *message.AttachmentsUnavailableError
	switch {
	case errors.As(err, &unavailable):
		writeJSON(w, http.StatusConflict, attachmentUnavailableResponse{
			errorResponse: errorResponse{Code: codeAttachmentUnavailable, Message: msgAttachmentUnavailable},
			AttachmentIDs: unavailable.IDs,
		})
	case errors.Is(err, message.ErrTooManyAttachments):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{Code: codeTooManyAttachments, Message: msgTooManyAttachments})
	case errors.Is(err, message.ErrBadAttachmentInput):
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
	default:
		return false
	}
	return true
}

type attachmentHandlers struct {
	auth    *authHandlers
	service *message.Service
}

// parseDimension は、画面が測った動画の縦横を読む。付いていなければ nil。読めなければ false。
func parseDimension(s string, has bool) (*int, bool) {
	if !has {
		return nil, true
	}
	n, err := strconv.Atoi(s)
	if err != nil || strconv.Itoa(n) != s {
		return nil, false
	}
	return &n, true
}

// upload は、ファイルを受け取り、まだ送っていない添付として持つ（F-16。Q-178）。
//
// 体は、ファイルの中身そのもの（multipart にしない。大きい動画を、二重に持たずにそのまま読むため）。
// ファイル名は ?name=、動画の縦横（画面が測ったもの。Q-183）は ?width=&height=。
func (h *attachmentHandlers) upload(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	workspaceID, conversationID, ok := conversationPath(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	width, okW := parseDimension(q.Get("width"), q.Has("width"))
	height, okH := parseDimension(q.Get("height"), q.Has("height"))
	uploadKey := q.Get("key")
	if !okW || !okH || len(q["name"]) > 1 || len(q["key"]) > 1 || (q.Has("key") && !message.ValidUploadKey(uploadKey)) {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	// 一番大きい動画（100MB）をこえる体は、読み切る前に止める。種類ごとの上限は、中身を見てから決める。
	r.Body = http.MaxBytesReader(w, r.Body, media.MaxVideoBytes+1)

	a, err := h.service.Upload(r.Context(), user.ID, workspaceID, conversationID, message.UploadInput{
		FileName: q.Get("name"), Body: r.Body, Width: width, Height: height, UploadKey: uploadKey,
	})
	var tooLarge *message.AttachmentTooLargeError
	var maxBytes *http.MaxBytesError
	// 相手がいなくなっていたら、読み捨てない（読む相手がいない。判定は reqctx.ClientGone。機能定義書 2.5）。
	if err != nil && !reqctx.ClientGone(r.Context()) && !errors.As(err, &maxBytes) {
		// 断る前に、送られてくる残りのファイルを読み捨てる（Q-195）。
		// 読み切らないまま返すと、Go のサーバーは残りが 256KB をこえるとつなぎを切り、ブラウザは返事を読めずに
		// 「通信の失敗」になる（入っていない・削除された・30 個・種類の断りが、「通信を確かめて」に化ける）。
		// ここまで来たのはログインしている人だけ（もともと 100MB まで送れる人）なので、読み捨てても新しい負担にはならない。
		// 上限（100MB）は上の MaxBytesReader が守る。こえた分は読めないので、そのときは読み捨てない。
		_, _ = io.Copy(io.Discard, r.Body)
	}
	switch {
	case err == nil:
		writeJSON(w, http.StatusCreated, struct {
			Attachment attachmentResponse `json:"attachment"`
		}{toAttachmentResponse(a)})
	case errors.As(err, &tooLarge), errors.As(err, &maxBytes):
		writeError(w, http.StatusRequestEntityTooLarge, errorResponse{Code: codeAttachmentTooLarge, Message: msgAttachmentTooLarge})
	case errors.Is(err, message.ErrAttachmentUnsupported):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{Code: codeAttachmentUnsupported, Message: msgAttachmentUnsupported})
	case errors.Is(err, message.ErrAttachmentTooManyPixels):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{Code: codeAttachmentTooManyPixels, Message: msgAttachmentTooManyPixels})
	case errors.Is(err, slots.ErrBusy):
		// 画像を確かめる順番が、待っても来なかった。
		writeError(w, http.StatusServiceUnavailable, errorResponse{Code: codeAttachmentUploadBusy, Message: msgAttachmentUploadBusy})
	case errors.Is(err, message.ErrTooManyUnsent):
		writeError(w, http.StatusConflict, errorResponse{Code: codeTooManyUnsentAttachments, Message: msgTooManyUnsent})
	case errors.Is(err, message.ErrBadAttachmentInput):
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
	case errors.Is(err, message.ErrNotFound), errors.Is(err, message.ErrUploadCancelled):
		// 取り消したアップロードは、画面がもう待っていない。ない添付と同じに返す。
		writeNotFound(w)
	case errors.Is(err, message.ErrDeleted):
		writeChannelDeleted(w)
	case errors.Is(err, message.ErrNotJoined):
		writeError(w, http.StatusForbidden, errorResponse{Code: codeNotJoined, Message: msgChannelNotJoined})
	case errors.Is(err, message.ErrPartnerGone):
		writeError(w, http.StatusConflict, errorResponse{Code: codeDMPartnerGone, Message: msgDMPartnerGoneSend})
	default:
		// 画面が送るのをやめた（「×」）・相手がいなくなったときも、ここを通る。原因が打ち切りなら記録は書かず、
		// 番号は見張りが 499 にする（機能定義書 2.5。Q-283）。
		writeInternalError(w, r, msgUploadFailed, err)
	}
}

// remove は、自分の、まだ送っていない添付を消す（送る前の「×」など。Q-189）。いつも 204。
func (h *attachmentHandlers) remove(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	id, ok := parseID(r.PathValue("attachmentID"))
	if !ok {
		writeNotFound(w)
		return
	}
	if err := h.service.RemoveUnsent(r.Context(), user.ID, id); err != nil {
		writeInternalError(w, r, "添付を外せませんでした", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// cancelUpload は、返事が届かずに画面があきらめたアップロードを、合言葉で取り消す（F-16「アップロードの失敗」）。いつも 204。
func (h *attachmentHandlers) cancelUpload(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	key := r.PathValue("uploadKey")
	if !message.ValidUploadKey(key) {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	if err := h.service.CancelUpload(r.Context(), user.ID, key); err != nil {
		writeInternalError(w, r, "アップロードを取り消せませんでした", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// file は、添付のファイルを流す（F-16「見られる人」。Q-179）。見るたびに、読めるかを確かめる。
//   - 途中から読む（Range）に応える（動画を途中へ飛ばす）。
//   - ブラウザに覚えさせる場合も、毎回サーバーに確かめさせる（Cache-Control: private, no-cache）。
//   - ?download=1 なら、元のファイル名（拡張子は中身に合わせる。Q-194）でダウンロードさせる（大きく見る画面の「保存」）。
func (h *attachmentHandlers) file(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	id, ok := parseID(r.PathValue("attachmentID"))
	if !ok {
		writeNotFound(w)
		return
	}
	// 画像・動画の部品（img・video）はヘッダーを付けられないので、「自分は、この人のつもり」を ?user= で受ける
	// （つなぎっぱなしの線の /ws?user= と同じ。C-11）。ほかのタブで人が変わっていたら、前の人の画面に、
	// 新しい人の札で読んだファイルを出さない。
	if raw := r.URL.Query().Get("user"); raw != "" {
		expected, ok := parseID(raw)
		if !ok || expected != user.ID {
			writeError(w, http.StatusConflict, errorResponse{Code: codeUserChanged, Message: "ログインしている人が変わっています。画面を確かめ直します"})
			return
		}
	}
	f, err := h.service.OpenAttachment(r.Context(), user.ID, id)
	switch {
	case errors.Is(err, message.ErrAttachmentNotFound):
		writeNotFound(w)
		return
	case err != nil:
		writeInternalError(w, r, "添付を読み込めませんでした", err)
		return
	}
	defer func() { _ = f.Object.Close() }()

	hd := w.Header()
	hd.Set("Content-Type", f.ContentType)
	// 送った形のまま出す（ブラウザに中身から別の種類だと決めさせない）。
	hd.Set("X-Content-Type-Options", "nosniff")
	// 直接開かれても、ページとして動かさない（画像・動画を出すだけ）。
	hd.Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox")
	// 覚えてよいのはこの人のブラウザだけ。使う前に毎回確かめさせる（外された人が覚えた分で見続けないため）。
	hd.Set("Cache-Control", "private, no-cache")
	// 同じ番号の添付の中身は変わらない（直すと別の番号になる）ので、番号を印にする。
	hd.Set("ETag", fmt.Sprintf(`"a%d-%d"`, f.ID, f.SizeBytes))
	disposition := "inline"
	if r.URL.Query().Get("download") == "1" {
		disposition = "attachment"
	}
	// 名前の最後（拡張子）は、中身の種類に合わせる（Q-194。中身が PNG なのに「a.jpg」で保存させない）。
	hd.Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": media.DownloadName(f.FileName, f.ContentType)}))
	// ServeContent は、Range（途中から読む）と If-None-Match（変わっていなければ 304）に応える。
	http.ServeContent(w, r, "", time.Time{}, f.Object)
}
