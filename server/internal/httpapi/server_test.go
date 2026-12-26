package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/realtime"
)

// fakePinger は、決めた結果を返す偽物の DB。
type fakePinger struct{ err error }

func (f fakePinger) Ping(context.Context) error { return f.err }

// 書かないときの長さ（機能定義書：ping は 10 秒ごと・期限の切れた札の線は 1 分ごとの確かめで閉じる・
// 検索は 5 秒で打ち切り）。テストは時間で合否を決めないよう長さを変えて動かす（要件定義書の Q-268）ので、
// 本番で使う長さそのものは、ここで数として確かめる（PR 前のレビュー）。本番は長さを書かない（0）ので、
// 書かなかったときに NewHandler が使う値（withDefaults の結果）を見る（定数だけを見ると、0 のときに定数を入れる所を
// まちがえても通ってしまう。再レビュー）。
func TestDefaultDurations(t *testing.T) {
	opts := Options{}.withDefaults()
	for _, c := range []struct {
		name      string
		got, want time.Duration
	}{
		{"ping の間隔", opts.PingInterval, 10 * time.Second},
		{"Ping の返事を待つ長さ", opts.PongTimeout, 10 * time.Second},
		{"札の確かめの間隔", opts.SessionCheckInterval, time.Minute},
		{"検索の打ち切り", opts.SearchTimeout, 5 * time.Second},
		{"ping の間隔（定数）", defaultPingInterval, 10 * time.Second},
		{"札の確かめの間隔（定数）", defaultSessionCheckInterval, time.Minute},
		{"検索の打ち切り（定数）", defaultSearchTimeout, 5 * time.Second},
		{"線に 1 つ書くのを待つ長さ", wsWriteTimeout, 4 * time.Second},
		{"Ping の返事を待つ長さ（定数）", wsPongTimeout, 10 * time.Second},
		{"線を閉じ終わるのを待つ長さ", wsCloseTimeout, 4 * time.Second},
		{"線の札を確かめ直す長さ", wsQueryTimeout, 3 * time.Second},
		{"生きているかの確かめで DB を待つ長さ", healthTimeout, 2 * time.Second},
	} {
		if c.got != c.want {
			t.Errorf("%s = %v、ほしいのは %v", c.name, c.got, c.want)
		}
	}
}

func TestHealth(t *testing.T) {
	tests := []struct {
		name       string
		pingErr    error
		wantCode   int
		wantStatus string
	}{
		{name: "DB が動いていれば 200 と ok", pingErr: nil, wantCode: http.StatusOK, wantStatus: "ok"},
		{name: "DB につながらなければ 503 と db_down", pingErr: errors.New("つながらない"), wantCode: http.StatusServiceUnavailable, wantStatus: "db_down"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := NewHandler(fakePinger{err: tt.pingErr}, nil, nil, nil, nil, nil, realtime.NewHub(), Options{})
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/health", nil))

			if rec.Code != tt.wantCode {
				t.Fatalf("ステータス = %d、ほしいのは %d", rec.Code, tt.wantCode)
			}
			var body healthResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("返事が JSON ではありません: %v（中身: %s）", err, rec.Body.String())
			}
			if body.Status != tt.wantStatus {
				t.Fatalf("status = %q、ほしいのは %q", body.Status, tt.wantStatus)
			}
		})
	}
}

func TestHealthRejectsOtherMethods(t *testing.T) {
	h := NewHandler(fakePinger{}, nil, nil, nil, nil, nil, realtime.NewHub(), Options{})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/health", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST のステータス = %d、ほしいのは %d", rec.Code, http.StatusMethodNotAllowed)
	}
}
