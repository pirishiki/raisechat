// Package httpapi は、画面からの HTTP の呼び出しを受ける。
package httpapi

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/slots"
	"github.com/pirishiki/raisechat/server/internal/userlimit"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// Pinger は「DB が生きているか」を確かめられるもの。
// 本物は DB のつなぎ、テストでは偽物を渡す。
type Pinger interface {
	Ping(ctx context.Context) error
}

// Options は、呼び出しの受け方の設定。
type Options struct {
	// CookieSecure が true なら、ログインの札（Cookie）を HTTPS のときだけ送らせる。
	// 本番は true。手元（HTTP）で動かすときだけ false にする。
	CookieSecure bool
	// PingInterval は、つなぎっぱなしの線に「聞こえる？」を送る間隔。0 なら 10 秒。
	PingInterval time.Duration
	// PongTimeout は、「聞こえる？」の返事を待つ長さ。0 なら 10 秒。本番は書かない
	// （テストが、待ち切る作りを本物の時計の線なしで見分けるために長くする。要件定義書の Q-686）。
	PongTimeout time.Duration
	// SessionCheckInterval は、つないだままの線の札が、まだ使えるかを確かめる間隔。0 なら 1 分。
	SessionCheckInterval time.Duration
	// SearchTimeout は、検索を打ち切るまでの長さ（F-19「時間がかかりすぎたとき」）。0 なら 5 秒。
	SearchTimeout time.Duration
	// searchPauseForTest は、テストだけで使う（本番では nil）。検索・読み直しの SQL の前・添付などを読む前・確定の前の 3 回呼ぶ
	// （message.SearchPause。打ち切りの場面を、本文を大量に入れず、時間にも頼らずに作るため。要件定義書の Q-277）。
	searchPauseForTest message.SearchPause
	// searchWindowForTest は、テストだけで使う（本番では nil）。検索・読み直しの時間の枠を、SearchTimeout の
	// context.WithTimeout の代わりに作る（message.SearchWindow。枠を本物の時間を待たずに切るため。要件定義書の Q-550）。
	searchWindowForTest message.SearchWindow
	// UserLimitsOff が true なら、人ごとの上限（操作の回数・線の本数・同時に進める数）を外す（測る道具だけが使う。機能定義書の 2.6）。
	UserLimitsOff bool
	// userLimitClockForTest は、テストだけで使う（本番では nil）。回数を数える時計（作った時からたった長さ）を差し替える。
	userLimitClockForTest func() time.Duration
	// limitPartsForTest は、テストだけで使う（本番では nil）。枠と順番の数を外から見る・本文の残りの時間を縮める。
	limitPartsForTest *limitParts
}

// withDefaults は、書かなかった（0 以下の）長さに、決まりの長さを入れて返す。
// NewHandler はこれを通した値を使う（テストは、この結果で本番の長さを確かめる）。
func (o Options) withDefaults() Options {
	if o.PingInterval <= 0 {
		o.PingInterval = defaultPingInterval
	}
	if o.PongTimeout <= 0 {
		o.PongTimeout = wsPongTimeout
	}
	if o.SessionCheckInterval <= 0 {
		o.SessionCheckInterval = defaultSessionCheckInterval
	}
	if o.SearchTimeout <= 0 {
		o.SearchTimeout = defaultSearchTimeout
	}
	return o
}

// DB の確かめを待つ長さ。これより長くかかるなら、動いていないものとして答える。
const healthTimeout = 2 * time.Second

// NewHandler は、呼び出しの行き先をまとめたものを作る。
// hub は、つなぎっぱなしの線の集まり。サーバーを止めるときは、呼ぶ側が hub.Shutdown() を呼ぶ。
func NewHandler(db Pinger, authService *auth.Service, workspaceService *workspace.Service, messageService *message.Service, inviteService *invite.Service, channelService *channel.Service, hub *realtime.Hub, opts Options) http.Handler {
	opts = opts.withDefaults()
	a := &authHandlers{service: authService, cookieSecure: opts.CookieSecure, hub: hub}
	if opts.UserLimitsOff {
		hub.LiftUserLimit()
	} else {
		clock := opts.userLimitClockForTest
		if clock == nil {
			clock = userlimit.Clock()
		}
		a.limits = userlimit.New(userLimitRules, clock)
		a.reads = slots.New(maxReadsPerUser)
		a.sends = slots.New(maxUploadsPerUser)
	}
	ws := &workspaceHandlers{auth: a, service: workspaceService}
	rt := &realtimeHandlers{
		auth:                 a,
		hub:                  hub,
		messages:             messageService,
		channels:             channelService,
		pingInterval:         opts.PingInterval,
		pongTimeout:          opts.PongTimeout,
		sessionCheckInterval: opts.SessionCheckInterval,
	}
	msg := &messageHandlers{auth: a, service: messageService, realtime: rt}
	inv := &inviteHandlers{auth: a, service: inviteService, realtime: rt}
	ch := &channelHandlers{auth: a, service: channelService, realtime: rt}
	mem := &memberHandlers{auth: a, service: workspaceService, realtime: rt}
	att := &attachmentHandlers{auth: a, service: messageService}
	prof := newProfileHandlers(a, messageService, rt)
	srch := &searchHandlers{auth: a, service: messageService, timeout: opts.SearchTimeout, pauseForTest: opts.searchPauseForTest, windowForTest: opts.searchWindowForTest}

	bodyTime := bodyWaitTime
	if p := opts.limitPartsForTest; p != nil {
		p.reads, p.sends, p.imageTurn, p.avatarTurn = a.reads, a.sends, messageService.ImageTurn(), prof.uploads.Turn()
		if p.bodyTime > 0 {
			bodyTime = p.bodyTime
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", healthHandler(db))
	mux.HandleFunc("POST /api/signup", a.signup)
	mux.HandleFunc("POST /api/login", a.login)
	mux.HandleFunc("POST /api/logout", a.logout)
	mux.HandleFunc("GET /api/me", a.me)
	mux.HandleFunc("GET /api/me/profile", prof.me)
	mux.HandleFunc("POST /api/me/profile", prof.update)
	mux.HandleFunc("POST /api/me/profile/settle", prof.settle)
	mux.HandleFunc("POST /api/me/avatar-uploads", prof.upload)
	mux.HandleFunc("GET /api/me/avatar-uploads/{uploadID}", prof.uploadImage)
	mux.HandleFunc("POST /api/me/avatar-uploads/{uploadID}/delete", prof.removeUpload)
	mux.HandleFunc("GET /api/users/profiles", prof.list)
	mux.HandleFunc("GET /api/users/{userID}/avatar", prof.avatar)
	mux.HandleFunc("GET /api/workspaces", ws.list)
	mux.HandleFunc("POST /api/workspaces", ws.create)
	mux.HandleFunc("GET /api/workspaces/{id}", ws.get)
	mux.HandleFunc("GET /api/unread", msg.unread)
	mux.HandleFunc("GET /api/workspaces/{id}/search", srch.search)
	mux.HandleFunc("GET /api/workspaces/{id}/messages", srch.refresh)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/read", msg.read)
	mux.HandleFunc("GET /api/workspaces/{id}/conversations/{conversationID}/messages", msg.list)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/messages", msg.send)
	// 添付（F-16）。アップロードは会話に結びつける（Q-181）。見る・外すは、添付の番号だけで呼ぶ（確かめはサーバーの中）。
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/attachments", att.upload)
	mux.HandleFunc("GET /api/attachments/{attachmentID}", att.file)
	mux.HandleFunc("POST /api/attachments/{attachmentID}/delete", att.remove)
	mux.HandleFunc("POST /api/attachment-uploads/{uploadKey}/cancel", att.cancelUpload)
	// メッセージの編集・削除（F-13・A-01）。1 つを読むのは、覚えてある編集中の文のメッセージを確かめるため。
	mux.HandleFunc("GET /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}", msg.get)
	mux.HandleFunc("GET /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/replies", msg.replies)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/edit", msg.edit)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/delete", msg.remove)
	// リアクションは、付ける・取り消すを別の呼び出しにする（2 回届いても結果が同じ。Q-142）。
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/reactions/add", msg.addReaction)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/reactions/remove", msg.removeReaction)
	// チャンネル（F-22・F-23・F-33・A-06）。作る・削除はオーナーだけ。
	// 削除・参加・抜けるは、何かを変える呼び出しなので POST にする（下の CSRF の守りが効く）。
	mux.HandleFunc("GET /api/workspaces/{id}/members", mem.list)
	mux.HandleFunc("GET /api/workspaces/{id}/people", mem.people)
	mux.HandleFunc("POST /api/workspaces/{id}/dms", mem.startDM)
	mux.HandleFunc("POST /api/workspaces/{id}/members/{userID}/kick", mem.kick)
	mux.HandleFunc("POST /api/workspaces/{id}/leave", mem.leave)
	mux.HandleFunc("POST /api/workspaces/{id}/owner", mem.transferOwner)
	mux.HandleFunc("POST /api/workspaces/{id}/channels", ch.create)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/delete", ch.remove)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/join", ch.join)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/leave", ch.leave)
	mux.HandleFunc("GET /api/workspaces/{id}/conversations/{conversationID}/members", ch.members)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/members", ch.invite)
	// 招待リンク（F-24・F-31）。上の 3 つはオーナーだけ、下の 2 つはリンクを持っている人。
	mux.HandleFunc("GET /api/workspaces/{id}/invites", inv.list)
	mux.HandleFunc("POST /api/workspaces/{id}/invites", inv.create)
	mux.HandleFunc("POST /api/workspaces/{id}/invites/{inviteID}/revoke", inv.revoke)
	mux.HandleFunc("GET /api/invites/{token}", inv.preview)
	mux.HandleFunc("POST /api/invites/{token}/join", inv.join)
	// つなぎっぱなしの通信（WebSocket）の入り口。最初の頼みは、普通の GET で届く。
	// 下の CSRF の守りは GET を通すので、よそのサイトからの頼みは、入り口の中（realtime.go）で断る。
	mux.HandleFunc("GET /ws", rt.serve)

	// よそのサイトのページから、ブラウザにこっそり送らせた呼び出しを断る（CSRF：シーサーフ）。
	// ブラウザは、呼び出しに「どのサイトのページから送ったか」を付ける。それが自分のサイトでなければ、
	// 何かを変える呼び出し（POST など）を 403 で断る。見るだけの呼び出し（GET）は通す。
	// これがないと、ログイン中の人がわなのページを開いただけで、勝手にログアウトさせられたり、
	// 攻撃者のアカウントでログインさせられたりする。
	protection := http.NewCrossOriginProtection()
	protection.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusForbidden, errorResponse{Code: codeCrossOrigin, Message: "この呼び出しは受け付けられません"})
	}))

	// 見張り（reqctx.Watch）は一番外側に 1 つだけ置く。ルーター自身の 404・405 と、よそのサイトを断る 403 も、
	// 打ち切りのときは同じ決まり（499）にそろえるため（機能定義書 2.5）。
	// 本文を待つ時間の上限（limitBodyWait）は、そのすぐ内側に置く。受け口に着く前の断り（404・405・403）でも、
	// 本文の途中で黙る相手を待ち続けないため。
	return reqctx.Watch(limitBodyWait(noStore(protection.Handler(mux)), bodyTime))
}

// noStore は、返事をブラウザやあいだの仕組みにためさせない。
// ログインしている人ごとに違う返事を、別の人に出してしまわないようにする。
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

type healthResponse struct {
	Status string `json:"status"`
}

// healthHandler は、サーバーと DB が動いているかを答える。
// DB につながらないときは 503 を返す（「動いています」とうそを言わない）。
// Redis は、ここでは確かめない。Redis が止まっていても、ログイン済みの人はそのまま使える（機能定義書の F-02）。
// ここを 503 にすると、入り口の仕組みが「このサーバーは動いていない」と見て、使えている人まで切ってしまう。
func healthHandler(db Pinger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), healthTimeout)
		defer cancel()

		if err := db.Ping(ctx); err != nil {
			// 入り口の仕組みが待ちきれずに去ったなら書かない（返事は見張りが 499 にする）。DB が本当に落ちていれば Error。
			reqctx.LogFailure(r.Context(), slog.LevelError, "DB の確かめに失敗しました", err)
			writeJSON(w, http.StatusServiceUnavailable, healthResponse{Status: "db_down"})
			return
		}
		writeJSON(w, http.StatusOK, healthResponse{Status: "ok"})
	}
}

// writeJSON は、JSON の返事を書く。
// 先に JSON にしてから書く。JSON にできないのは作りの誤りなので Error と 500。
// 書けなかった（相手がいなくなった）ことは、見張り（reqctx.Watch）が Info で残す。
func writeJSON(w http.ResponseWriter, status int, body any) {
	b, err := json.Marshal(body)
	if err != nil {
		reqctx.LogFailure(context.Background(), slog.LevelError, "返事を JSON にできませんでした", err)
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"code":"internal","message":"サーバーでエラーが起きました。少ししてから、もう一度試してください"}` + "\n"))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	// json.Encoder と同じく、最後に改行を付ける（今までの返事の形を変えない）。
	_, _ = w.Write(append(b, '\n'))
}
