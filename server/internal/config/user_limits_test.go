package config

import "testing"

// H16〜H19（docs/matrix-user-limits.md）：上限を外せるのは、手元の設定（COOKIE_SECURE=false）と一緒の時だけ。
func TestLoadUserLimits(t *testing.T) {
	for _, tt := range []struct {
		limits, secure string
		off, wantErr   bool
	}{
		{"", "", false, false}, {"", "false", false, false}, {"on", "true", false, false}, {"on", "false", false, false},
		{"off", "false", true, false},
		{"off", "", false, true}, {"off", "true", false, true},
		{"OFF", "false", false, true}, {"false", "false", false, true}, {"0", "false", false, true}, {" off", "false", false, true},
	} {
		t.Run("USER_LIMITS="+tt.limits+" COOKIE_SECURE="+tt.secure, func(t *testing.T) {
			setRequired(t)
			t.Setenv("COOKIE_SECURE", tt.secure)
			t.Setenv("USER_LIMITS", tt.limits)
			cfg, err := Load()
			if (err != nil) != tt.wantErr || cfg.UserLimitsOff != tt.off {
				t.Fatalf("UserLimitsOff = %v・err = %v、ほしいのは %v・エラー %v", cfg.UserLimitsOff, err, tt.off, tt.wantErr)
			}
		})
	}
}
