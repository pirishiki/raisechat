package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/realtime"
)

// fakePinger は、決めた結果を返す偽物の DB。
type fakePinger struct{ err error }

func (f fakePinger) Ping(context.Context) error { return f.err }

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
