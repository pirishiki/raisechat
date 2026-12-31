package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/profile"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// プロフィール（機能定義書の F-03）の受け口。

const (
	codeAvatarUnsupported       = "avatar_unsupported"
	codeAvatarTooLarge          = "avatar_too_large"
	codeAvatarTooManyPixels     = "avatar_too_many_pixels"
	codeAvatarUploadUnavailable = "avatar_upload_unavailable"
	codeAvatarUploadBusy        = "avatar_upload_busy"
	// codeProfileStale は、画面が見ていた版が古い。返事に今のプロフィールを付け、画面はその版で送り直す（L-245）。
	codeProfileStale = "profile_stale"

	msgAvatarUnsupported       = "この種類の画像は使えません（JPEG・PNG・WebP）。"
	msgAvatarTooLarge          = "画像が大きすぎます（5MB まで）。"
	msgAvatarTooManyPixelsSide = "画像の縦か横が大きすぎます（10,000 ピクセルまで）。"
	msgAvatarTooManyPixels     = "画像が大きすぎます（全体で 5,000 万ピクセルまで）。"
	msgAvatarUploadUnavailable = "選んだ画像が使えなくなりました。もう一度選んでください。"
	msgAvatarUploadBusy        = "混み合っています。少し待ってから、もう一度選んでください。"
	msgProfileStale            = "プロフィールが、ほかの画面で変わっています。"
)

type profileHandlers struct {
	auth     *authHandlers
	messages *message.Service
	realtime *realtimeHandlers
	// service は、使うときに作る（置き場は、起動やテストで NewHandler のあとに決まることがあるため）。
	// uploads は、アバターを作る順番（全体で 1 枚ずつ。Q-211）と、1 人がその順番に並べる数。受け口で 1 つだけ持つ。
	uploads *profile.UploadGate
}

func newProfileHandlers(a *authHandlers, messages *message.Service, rt *realtimeHandlers) *profileHandlers {
	return &profileHandlers{auth: a, messages: messages, realtime: rt, uploads: profile.NewUploadGate()}
}

// service は、message と同じ DB・置き場を使うプロフィールの処理を返す。アップロードの順番は、受け口で 1 つだけ持つ（Q-211）。
func (h *profileHandlers) service() *profile.Service {
	return profile.NewServiceWithGate(h.messages.Pool(), h.messages.Store(), h.uploads)
}

// profileResponse は、プロフィールの形（呼び出しの形の Profile）。
type profileResponse struct {
	ID          int64   `json:"id"`
	LoginID     string  `json:"login_id"`
	DisplayName string  `json:"display_name"`
	AvatarURL   *string `json:"avatar_url"`
	StatusEmoji string  `json:"status_emoji"`
	StatusText  string  `json:"status_text"`
	Version     int64   `json:"version"`
}

func toProfileResponse(p profile.Profile) profileResponse {
	res := profileResponse{
		ID: p.ID, LoginID: p.LoginID, DisplayName: p.DisplayName,
		StatusEmoji: p.StatusEmoji, StatusText: p.StatusText, Version: p.Version,
	}
	if p.HasAvatar {
		// 版の番号を付けて、変わったら別の場所としてブラウザに読み直させる（Q-209）。
		u := fmt.Sprintf("/api/users/%d/avatar?v=%d", p.ID, p.Version)
		res.AvatarURL = &u
	}
	return res
}

// me は、自分のプロフィールを返す。
func (h *profileHandlers) me(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	p, err := h.service().Get(r.Context(), user.ID)
	if err != nil {
		writeInternalError(w, r, "プロフィールを読めませんでした", err)
		return
	}
	writeJSON(w, http.StatusOK, toProfileResponse(p))
}

// parseProfileIDs は、?ids=1,2,3 を読む（1〜100 個。重なりは 1 つにしてから数える。空・0 以下・数でないものは断る）。
func parseProfileIDs(raw string) ([]int64, bool) {
	if raw == "" {
		return nil, false
	}
	parts := strings.Split(raw, ",")
	seen := make(map[int64]struct{}, len(parts))
	ids := make([]int64, 0, len(parts))
	for _, s := range parts {
		id, ok := parseID(s)
		if !ok {
			return nil, false
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	if len(ids) == 0 || len(ids) > profile.MaxProfileIDs {
		return nil, false
	}
	return ids, true
}

// list は、名簿の読み直し（見られる人だけを返す。Q-206）。
func (h *profileHandlers) list(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	ids, ok := parseProfileIDs(q.Get("ids"))
	if !ok || len(q["ids"]) > 1 {
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	}
	list, err := h.service().List(r.Context(), user.ID, ids)
	if err != nil {
		writeInternalError(w, r, "プロフィールを読めませんでした", err)
		return
	}
	res := struct {
		Profiles []profileResponse `json:"profiles"`
	}{Profiles: make([]profileResponse, 0, len(list))}
	for _, p := range list {
		res.Profiles = append(res.Profiles, toProfileResponse(p))
	}
	writeJSON(w, http.StatusOK, res)
}

// readProfileInput は、保存と締めの本文を読む（どちらも同じ形）。読めなければ、断りを書いて false を返す。
func readProfileInput(w http.ResponseWriter, r *http.Request) (profile.UpdateInput, bool) {
	// 欄が「ない」と「空」を分けるため、まず中身を生のまま受ける。
	// 版がない（null もふくむ）ときは 0 になり、0 以下として断られる。小数・int64 に入らない数は、ここで読めない。
	var req struct {
		BaseVersion int64            `json:"base_version"`
		DisplayName *string          `json:"display_name"`
		StatusEmoji *string          `json:"status_emoji"`
		StatusText  *string          `json:"status_text"`
		Avatar      *json.RawMessage `json:"avatar"`
	}
	if !decodeBodyLimit(w, r, &req, 16*1024) {
		return profile.UpdateInput{}, false
	}
	in := profile.UpdateInput{
		BaseVersion: req.BaseVersion, DisplayName: req.DisplayName, StatusEmoji: req.StatusEmoji, StatusText: req.StatusText,
	}
	if req.Avatar != nil {
		change, ok := parseAvatarChange(*req.Avatar)
		if !ok {
			writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
			return profile.UpdateInput{}, false
		}
		in.Avatar = &change
	}
	return in, true
}

// isBadProfileInput は、本文の形がおかしい（版がない・変える欄がない）か。
func isBadProfileInput(err error) bool {
	return errors.Is(err, profile.ErrNothingToSave) || errors.Is(err, profile.ErrNoVersion)
}

// settle は、返事の来なかった保存が入ったかを答え、まだなら、もう入らないようにする（F-03「結果が分からない保存」。Q-998）。
func (h *profileHandlers) settle(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	in, ok := readProfileInput(w, r)
	if !ok {
		return
	}
	settled, err := h.service().Settle(r.Context(), user.ID, in)
	switch {
	case isBadProfileInput(err):
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	case err != nil:
		writeInternalError(w, r, "プロフィールの保存の結果を確かめられませんでした", err)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Answer  profile.Answer  `json:"answer"`
		Profile profileResponse `json:"profile"`
	}{settled.Answer, toProfileResponse(settled.Profile)})
}

// update は、変えた欄だけを保存する（F-03「保存」。Q-200）。
func (h *profileHandlers) update(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	in, ok := readProfileInput(w, r)
	if !ok {
		return
	}
	updated, err := h.service().Update(r.Context(), user.ID, in)
	var fields profile.FieldErrors
	var stale *profile.StaleError
	switch {
	case errors.As(err, &stale):
		now := toProfileResponse(stale.Profile)
		writeError(w, http.StatusConflict, errorResponse{Code: codeProfileStale, Message: msgProfileStale, Profile: &now})
		return
	case errors.As(err, &fields):
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeValidation, Message: "入力を確かめてください", Fields: fields})
		return
	case isBadProfileInput(err):
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	case errors.Is(err, profile.ErrUploadUnavailable):
		writeError(w, http.StatusConflict, errorResponse{Code: codeAvatarUploadUnavailable, Message: msgAvatarUploadUnavailable})
		return
	case err != nil:
		writeInternalError(w, r, "プロフィールを保存できませんでした", err)
		return
	}
	switch {
	case updated.Changed && updated.AudienceErr != nil:
		// 知らせる相手を調べられなかった：つながっている全員に resync（黙って捨てない。機能定義書 2.1）。
		// 記録は、ほかの操作と同じ Error で、原因も書く（DB 設計書 5.1 の ④b・④c）。調べは打ち切られない札で動くので、
		// 相手が去っていても、ここに来るのは DB の故障かサーバーの期限（打ち切りが原因ではないので、相手がいなくても書かれる）。
		reqctx.LogFailure(r.Context(), slog.LevelError, "プロフィールの知らせる相手を調べられませんでした。全員に取り直しを頼みます", updated.AudienceErr, "user_id", user.ID)
		h.realtime.hub.Broadcast(realtime.Event{Type: realtime.TypeResync})
	case updated.Changed:
		// DB に確定したあとで知らせる（受けた画面が読み直したときに、必ず新しいものが読める）。
		h.realtime.hub.Publish(uniqueIDs(updated.Audience), realtime.Event{Type: realtime.TypeProfile, UserID: user.ID})
	}
	writeJSON(w, http.StatusOK, toProfileResponse(updated.Profile))
}

// parseAvatarChange は、{"upload_id": 正の数} か {"remove": true} のどちらか 1 つだけを受ける。
func parseAvatarChange(raw json.RawMessage) (profile.AvatarChange, bool) {
	var v map[string]json.RawMessage
	if err := json.Unmarshal(raw, &v); err != nil || len(v) != 1 {
		return profile.AvatarChange{}, false
	}
	if b, ok := v["remove"]; ok {
		var remove bool
		if json.Unmarshal(b, &remove) != nil || !remove {
			return profile.AvatarChange{}, false
		}
		return profile.AvatarChange{Remove: true}, true
	}
	if b, ok := v["upload_id"]; ok {
		var id int64
		if json.Unmarshal(b, &id) != nil || id <= 0 {
			return profile.AvatarChange{}, false
		}
		return profile.AvatarChange{UploadID: id}, true
	}
	return profile.AvatarChange{}, false
}

// upload は、アバターに使う画像を受け取り、保存前のアバターとして持つ（F-03「アバターを選ぶ」）。
// 体は画像そのもの（添付と同じく multipart にしない）。
func (h *profileHandlers) upload(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	up, err := h.service().Upload(r.Context(), user.ID, r.Body)
	switch {
	case errors.Is(err, profile.ErrUploadBusy):
		writeError(w, http.StatusServiceUnavailable, errorResponse{Code: codeAvatarUploadBusy, Message: msgAvatarUploadBusy})
		return
	case errors.Is(err, profile.ErrTooManyMaking):
		writeError(w, http.StatusTooManyRequests, errorResponse{Code: codeTooManyUploads, Message: msgTooManyUploads})
		return
	case errors.Is(err, profile.ErrAvatarTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, errorResponse{Code: codeAvatarTooLarge, Message: msgAvatarTooLarge})
		return
	case errors.Is(err, profile.ErrBadBody):
		// 本文を読み切れなかった。相手が去っていれば、見張りが 499 にする（機能定義書 2.5）。
		writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
		return
	case errors.Is(err, media.ErrUnsupported):
		writeError(w, http.StatusUnsupportedMediaType, errorResponse{Code: codeAvatarUnsupported, Message: msgAvatarUnsupported})
		return
	case errors.Is(err, media.ErrTooManyPixels):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{Code: codeAvatarTooManyPixels, Message: msgAvatarTooManyPixelsSide})
		return
	case errors.Is(err, media.ErrAvatarTooManyPixels):
		writeError(w, http.StatusUnprocessableEntity, errorResponse{Code: codeAvatarTooManyPixels, Message: msgAvatarTooManyPixels})
		return
	case errors.Is(err, profile.ErrUploadUnavailable):
		// 入れている間に、自分の行が消えた（版を入れ替えている間の、古いサーバーが消した など）。本文は、もう読み終えている。
		writeError(w, http.StatusConflict, errorResponse{Code: codeAvatarUploadUnavailable, Message: msgAvatarUploadUnavailable})
		return
	case err != nil:
		// 一時ファイルに書けないときは、本文がまだ残っている。読み捨ててから返す（Q-195 と同じ）。
		drainBody(r, limitAvatar)
		// 画面がやめた・相手がいなくなったときは、記録を書かず、見張りが 499 にする（機能定義書 2.5。Q-283）。
		writeInternalError(w, r, "画像をアップロードできませんでした", err)
		return
	}
	writeJSON(w, http.StatusCreated, struct {
		ID         int64  `json:"id"`
		PreviewURL string `json:"preview_url"`
	}{ID: up.ID, PreviewURL: "/api/me/avatar-uploads/" + strconv.FormatInt(up.ID, 10)})
}

// removeUpload は、使わなくなった保存前のアバターを消す（もうない・ほかの人のものは何もしない）。
func (h *profileHandlers) removeUpload(w http.ResponseWriter, r *http.Request) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return
	}
	id, ok := parseID(r.PathValue("uploadID"))
	if !ok {
		writeNotFound(w)
		return
	}
	if err := h.service().RemoveUpload(r.Context(), user.ID, id); err != nil {
		writeInternalError(w, r, "画像を消せませんでした", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// uploadImage は、保存前のアバター（見本）を流す（本人だけ）。
func (h *profileHandlers) uploadImage(w http.ResponseWriter, r *http.Request) {
	user, ok := h.imageUser(w, r)
	if !ok {
		return
	}
	id, ok := parseID(r.PathValue("uploadID"))
	if !ok {
		writeNotFound(w)
		return
	}
	img, err := h.service().OpenUpload(r.Context(), user, id)
	h.serveImage(w, r, img, err)
}

// avatar は、アバターの画像を流す（見られる人だけ。Q-206）。?v= は見ない（読み直させるための飾り）。
func (h *profileHandlers) avatar(w http.ResponseWriter, r *http.Request) {
	user, ok := h.imageUser(w, r)
	if !ok {
		return
	}
	id, ok := parseID(r.PathValue("userID"))
	if !ok {
		writeNotFound(w)
		return
	}
	img, err := h.service().OpenAvatar(r.Context(), user, id)
	h.serveImage(w, r, img, err)
}

// imageUser は、画像の呼び出しの人を確かめる。画像の部品（img）はヘッダーを付けられないので、
// 「この人のつもり」を ?user= で受ける（添付の画像と同じ。C-11）。
func (h *profileHandlers) imageUser(w http.ResponseWriter, r *http.Request) (int64, bool) {
	user, ok := h.auth.requireUser(w, r)
	if !ok {
		return 0, false
	}
	if raw := r.URL.Query().Get("user"); raw != "" {
		expected, ok := parseID(raw)
		if !ok {
			writeError(w, http.StatusBadRequest, errorResponse{Code: codeBadRequest, Message: "送られた内容を読めません"})
			return 0, false
		}
		if expected != user.ID {
			writeError(w, http.StatusConflict, errorResponse{Code: codeUserChanged, Message: "ログインしている人が変わっています。画面を確かめ直します"})
			return 0, false
		}
	}
	return user.ID, true
}

func (h *profileHandlers) serveImage(w http.ResponseWriter, r *http.Request, img profile.Image, err error) {
	switch {
	case errors.Is(err, profile.ErrNotFound):
		writeNotFound(w)
		return
	case err != nil:
		writeInternalError(w, r, "画像を読み込めませんでした", err)
		return
	}
	defer func() { _ = img.Object.Close() }()
	hd := w.Header()
	hd.Set("Content-Type", img.ContentType)
	hd.Set("X-Content-Type-Options", "nosniff")
	hd.Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
	// 覚えてよいのはこの人のブラウザだけ。使う前に毎回確かめさせる（見られなくなった人が、覚えた分で見続けないため）。
	// no-transform は、途中の中継に画像を作り直させないため（大きさが変わると、切れたと見まちがえる。L-179）。
	hd.Set("Cache-Control", "private, no-cache, no-transform")
	// 置き場の名前が同じなら中身も同じ（替えたら別の名前になる）ので、名前を印にする。
	hd.Set("ETag", `"`+strings.ReplaceAll(img.Key, "/", "-")+`"`)
	serveObject(w, r, img.Object)
}
