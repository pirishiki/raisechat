// Package httpapi は、画面からの HTTP の呼び出しを受ける。
package httpapi

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"
)

// Pinger は「DB が生きているか」を確かめられるもの。
// 本物は DB のつなぎ、テストではにせものを渡す。
type Pinger interface {
	Ping(ctx context.Context) error
}

// DB の確かめを待つ長さ。これより長くかかるなら、動いていないものとして答える。
const healthTimeout = 2 * time.Second

// NewHandler は、呼び出しの行き先をまとめたものを作る。
func NewHandler(db Pinger) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", healthHandler(db))
	return mux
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
