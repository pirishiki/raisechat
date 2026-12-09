// Package httpapi は、画面からの HTTP の呼び出しを受ける。
package httpapi

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// Pinger は「DB が生きているか」を確かめられるもの。
// 本物は DB のつなぎ、テストではにせものを渡す。
type Pinger interface {
	Ping(ctx context.Context) error
}

// Options は、呼び出しの受け方の設定。
type Options struct {
	// CookieSecure が true なら、ログインの札（Cookie）を HTTPS のときだけ送らせる。
	// 本番は true。手元（HTTP）で動かすときだけ false にする。
	CookieSecure bool
}

// DB の確かめを待つ長さ。これより長くかかるなら、動いていないものとして答える。
const healthTimeout = 2 * time.Second

// NewHandler は、呼び出しの行き先をまとめたものを作る。
func NewHandler(db Pinger, authService *auth.Service, workspaceService *workspace.Service, messageService *message.Service, opts Options) http.Handler {
	a := &authHandlers{service: authService, cookieSecure: opts.CookieSecure}
	ws := &workspaceHandlers{auth: a, service: workspaceService}
	msg := &messageHandlers{auth: a, service: messageService}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", healthHandler(db))
	mux.HandleFunc("POST /api/signup", a.signup)
	mux.HandleFunc("POST /api/login", a.login)
	mux.HandleFunc("POST /api/logout", a.logout)
	mux.HandleFunc("GET /api/me", a.me)
	mux.HandleFunc("GET /api/workspaces", ws.list)
	mux.HandleFunc("POST /api/workspaces", ws.create)
	mux.HandleFunc("GET /api/workspaces/{id}", ws.get)
	mux.HandleFunc("GET /api/workspaces/{id}/conversations/{conversationID}/messages", msg.list)
	mux.HandleFunc("POST /api/workspaces/{id}/conversations/{conversationID}/messages", msg.send)

	// よそのサイトのページから、ブラウザにこっそり送らせた呼び出しを断る（CSRF：シーサーフ）。
	// ブラウザは、呼び出しに「どのサイトのページから送ったか」を付ける。それが自分のサイトでなければ、
	// 何かを変える呼び出し（POST など）を 403 で断る。見るだけの呼び出し（GET）は通す。
	// これがないと、ログイン中の人がわなのページを開いただけで、勝手にログアウトさせられたり、
	// 攻撃者のアカウントでログインさせられたりする。
	protection := http.NewCrossOriginProtection()
	protection.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusForbidden, errorResponse{Code: codeCrossOrigin, Message: "この呼び出しは受けつけられません"})
	}))

	return noStore(protection.Handler(mux))
}

// noStore は、返事をブラウザやあいだの仕組みにためさせない。
// ログインしている人ごとにちがう返事を、別の人に出してしまわないようにする。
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
func healthHandler(db Pinger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), healthTimeout)
		defer cancel()

		if err := db.Ping(ctx); err != nil {
			slog.Error("DB の確かめに失敗しました", "error", err)
			writeJSON(w, http.StatusServiceUnavailable, healthResponse{Status: "db_down"})
			return
		}
		writeJSON(w, http.StatusOK, healthResponse{Status: "ok"})
	}
}

// writeJSON は、JSON の返事を書く。
func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		// 返事を書いている途中で相手がいなくなった場合など。もう返せないので、記録だけする。
		slog.Error("返事を書けませんでした", "error", err)
	}
}
