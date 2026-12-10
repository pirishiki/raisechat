package config

import "testing"

// setRequired は、なければ起動しない 2 つのつなぎ先を入れる。
func setRequired(t *testing.T) {
	t.Helper()
	t.Setenv("DATABASE_URL", "postgres://example")
	t.Setenv("REDIS_URL", "redis://example:6379/0")
}

func TestLoad(t *testing.T) {
	t.Run("DB のつなぎ先がなければエラー", func(t *testing.T) {
		setRequired(t)
		t.Setenv("DATABASE_URL", "")
		t.Setenv("LISTEN_ADDR", "")
		t.Setenv("COOKIE_SECURE", "")
		if _, err := Load(); err == nil {
			t.Fatal("エラーになるはずが、ならなかった")
		}
	})

	// Redis のつなぎ先も、既定の値でごまかさない（間違った Redis に黙ってつながらない）。
	t.Run("Redis のつなぎ先がなければエラー", func(t *testing.T) {
		setRequired(t)
		t.Setenv("REDIS_URL", "")
		t.Setenv("LISTEN_ADDR", "")
		t.Setenv("COOKIE_SECURE", "")
		if _, err := Load(); err == nil {
			t.Fatal("エラーになるはずが、ならなかった")
		}
	})

	t.Run("待ち受け先がなければ、この PC の中だけの既定の値", func(t *testing.T) {
		setRequired(t)
		t.Setenv("LISTEN_ADDR", "")
		t.Setenv("COOKIE_SECURE", "")
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.ListenAddr != "127.0.0.1:8090" {
			t.Fatalf("ListenAddr = %q", cfg.ListenAddr)
		}
	})

	t.Run("待ち受け先があれば、その値", func(t *testing.T) {
		setRequired(t)
		t.Setenv("LISTEN_ADDR", "0.0.0.0:9000")
		t.Setenv("COOKIE_SECURE", "")
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.ListenAddr != "0.0.0.0:9000" || cfg.DatabaseURL != "postgres://example" || cfg.RedisURL != "redis://example:6379/0" {
			t.Fatalf("cfg = %+v", cfg)
		}
	})
}

func TestLoadCookieSecure(t *testing.T) {
	tests := []struct {
		value   string
		want    bool
		wantErr bool
	}{
		// 何も書かなければ、安全なほう。
		{value: "", want: true},
		{value: "true", want: true},
		{value: "false", want: false},
		// 読めない値は、どちらかに決めつけずにエラーにする。
		{value: "0", wantErr: true},
		{value: "FALSE", wantErr: true},
		{value: "no", wantErr: true},
	}
	for _, tt := range tests {
		t.Run("COOKIE_SECURE="+tt.value, func(t *testing.T) {
			setRequired(t)
			t.Setenv("COOKIE_SECURE", tt.value)
			cfg, err := Load()
			if (err != nil) != tt.wantErr {
				t.Fatalf("err = %v、エラーになるはず = %v", err, tt.wantErr)
			}
			if err == nil && cfg.CookieSecure != tt.want {
				t.Fatalf("CookieSecure = %v、ほしいのは %v", cfg.CookieSecure, tt.want)
			}
		})
	}
}
