package storage

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
)

// testConfig は、テスト用の置き場の設定を読む。ふだんのバケットとは別の名前（-test で終わる）だけを使う。
func testConfig(t *testing.T) Config {
	t.Helper()
	cfg := Config{
		Endpoint:  os.Getenv("RAISECHAT_TEST_STORAGE_ENDPOINT"),
		AccessKey: os.Getenv("RAISECHAT_TEST_STORAGE_ACCESS_KEY"),
		SecretKey: os.Getenv("RAISECHAT_TEST_STORAGE_SECRET_KEY"),
		Bucket:    os.Getenv("RAISECHAT_TEST_STORAGE_BUCKET"),
	}
	if cfg.Endpoint == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("CI なのに RAISECHAT_TEST_STORAGE_ENDPOINT がありません")
		}
		t.Skip("RAISECHAT_TEST_STORAGE_ENDPOINT がないので、置き場を使うテストを飛ばします")
	}
	if !strings.HasSuffix(cfg.Bucket, "-test") {
		t.Fatalf("RAISECHAT_TEST_STORAGE_BUCKET %q が -test で終わっていません（ふだんのファイルをテストで消さないための確かめ）", cfg.Bucket)
	}
	return cfg
}

// 本物の置き場（手元は SeaweedFS）で、入れる・途中から読む・消す・ないものを消す・ないものを読むが、決まりどおりに動く。
func TestS3RoundTrip(t *testing.T) {
	ctx := context.Background()
	s, err := Open(testConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.EnsureBucket(ctx); err != nil {
		t.Fatal(err)
	}
	var rnd [12]byte
	_, _ = rand.Read(rnd[:])
	key := "test/" + hex.EncodeToString(rnd[:])
	data := []byte("0123456789abcdefghij")
	if err := s.Put(ctx, key, bytes.NewReader(data), int64(len(data)), "video/mp4"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Remove(context.Background(), key) })

	obj, err := s.Open(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	// 動画の途中から読む（Range）には、好きな場所へ飛んで読めることが要る。
	if _, err := obj.Seek(10, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	part := make([]byte, 5)
	if _, err := io.ReadFull(obj, part); err != nil || string(part) != "abcde" {
		t.Fatalf("途中から読めない：%q %v", part, err)
	}
	end, err := obj.Seek(0, io.SeekEnd)
	if err != nil || end != int64(len(data)) {
		t.Fatalf("大きさ %d %v", end, err)
	}
	_ = obj.Close()

	if err := s.Remove(ctx, key); err != nil {
		t.Fatal(err)
	}
	// もうないものを消しても成功（片づけが 2 回動いても失敗にならない）。
	if err := s.Remove(ctx, key); err != nil {
		t.Fatalf("2 回目の削除：%v", err)
	}
	if _, err := s.Open(ctx, key); !errors.Is(err, ErrNotFound) {
		t.Fatalf("消したあとに読むと ErrNotFound のはず：%v", err)
	}
}
