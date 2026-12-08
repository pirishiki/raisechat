package testdb

import "testing"

func TestCheckName(t *testing.T) {
	tests := []struct {
		url    string
		wantOK bool
	}{
		{"postgres://u:p@127.0.0.1:5434/raisechat_test", true},
		{"postgres://u:p@127.0.0.1:5434/raisechat_test?sslmode=disable", true},
		{"postgres://u:p@127.0.0.1:5434/raisechat", false},
		{"postgres://u:p@127.0.0.1:5434/", false},
		{"postgres://u:p@127.0.0.1:5434/raisechat?options=_test", false},
	}
	for _, tt := range tests {
		err := CheckName(tt.url)
		if (err == nil) != tt.wantOK {
			t.Errorf("%s: err = %v、通るはず = %v", tt.url, err, tt.wantOK)
		}
	}
}
