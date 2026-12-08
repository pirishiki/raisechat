package config

import "testing"

func TestLoad(t *testing.T) {
	t.Run("DB のつなぎ先がなければエラー", func(t *testing.T) {
		t.Setenv("DATABASE_URL", "")
		t.Setenv("LISTEN_ADDR", "")
		if _, err := Load(); err == nil {
			t.Fatal("エラーになるはずが、ならなかった")
		}
	})

	t.Run("待ち受け先がなければ、この PC の中だけの既定の値", func(t *testing.T) {
		t.Setenv("DATABASE_URL", "postgres://example")
		t.Setenv("LISTEN_ADDR", "")
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.ListenAddr != "127.0.0.1:8090" {
			t.Fatalf("ListenAddr = %q", cfg.ListenAddr)
		}
	})

	t.Run("待ち受け先があれば、その値", func(t *testing.T) {
		t.Setenv("DATABASE_URL", "postgres://example")
		t.Setenv("LISTEN_ADDR", "0.0.0.0:9000")
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.ListenAddr != "0.0.0.0:9000" || cfg.DatabaseURL != "postgres://example" {
			t.Fatalf("cfg = %+v", cfg)
		}
	})
}
