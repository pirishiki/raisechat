package testredis

import "testing"

// テスト用のつなぎ先は、ふだん使う 0 番の場所を指していたら断る。
func TestCheckURL(t *testing.T) {
	tests := []struct {
		url     string
		wantErr bool
	}{
		{url: "redis://127.0.0.1:6380/1"},
		{url: "redis://127.0.0.1:6380/15"},
		// 0 番は、ふだん使う場所。番号を書かないときも 0 番になる。
		{url: "redis://127.0.0.1:6380/0", wantErr: true},
		{url: "redis://127.0.0.1:6380", wantErr: true},
		{url: "redis://127.0.0.1:6380/", wantErr: true},
		// 読めない形。
		{url: "postgres://example/raisechat_test", wantErr: true},
		{url: "", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.url, func(t *testing.T) {
			err := CheckURL(tt.url)
			if (err != nil) != tt.wantErr {
				t.Fatalf("err = %v、エラーになるはず = %v", err, tt.wantErr)
			}
		})
	}
}
