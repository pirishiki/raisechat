package bench

// 確かめる決まり：DB 設計書 7.7「L-70 レビューの直し」の F22（再レビュー 2 回目の指摘 4）。
// 本物の HTTP（Client.Do＝net/http）は、理由をつけて取り消した読みに、その理由（ErrRestarted）を包んだエラーを返し、
// context.Canceled は包まない。classify は、この形を「打ち直しでやめた」と見る。偽の HTTP はこの形にそろえている。
// Go の版が変わってこの形が変わったら、このテストが落ちる（偽と本物がずれたことに気づくため）。

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

func TestF22_RealHTTPWrapsCauseNotCanceled(t *testing.T) {
	release := make(chan struct{})
	arrived := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case arrived <- struct{}{}:
		default:
		}
		// 返事を止めておく（読みの途中で取り消すため）。
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)
	cl := NewClient(srv.URL)

	check := func(t *testing.T, err error) {
		t.Helper()
		if !errors.Is(err, ErrRestarted) {
			t.Errorf("取り消しの理由（ErrRestarted）を包んでいない: %v", err)
		}
		if errors.Is(err, context.Canceled) {
			t.Errorf("context.Canceled を包んでいる（F22 の前提が変わった）: %v", err)
		}
	}

	t.Run("読みの途中で取り消す", func(t *testing.T) {
		c, cancel := context.WithCancelCause(context.Background())
		done := make(chan error, 1)
		go func() {
			_, _, err := cl.Do(c, "GET", "/x", "", nil, "")
			done <- err
		}()
		select {
		case <-arrived:
		case <-testwait.After():
			t.Fatal("読みがサーバーに届かない")
		}
		cancel(ErrRestarted)
		var err error
		select {
		case err = <-done:
		case <-testwait.After():
			t.Fatal("取り消した読みが返らない")
		}
		check(t, err)
		// classify も、この形を打ち直しでやめた読みと見る（止める合図ではない）。
		wt := &waveTabs{tabCtx: context.Background()}
		if stopped, restarted := wt.classify(c, err); stopped || !restarted {
			t.Errorf("classify が 止めた %v・打ち直し %v（false・true のはず）", stopped, restarted)
		}
	})

	t.Run("取り消し済みの ctx で打つ", func(t *testing.T) {
		c, cancel := context.WithCancelCause(context.Background())
		cancel(ErrRestarted)
		_, _, err := cl.Do(c, "GET", "/x", "", nil, "")
		check(t, err)
	})
}
