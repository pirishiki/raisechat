package main

import "testing"

// 添付の片づけを待つところ：終わりと期限が同時に来ても、終わっていれば true（「終わりません」と知らせない。
// 要件定義書の Q-281）。期限を 0 にして（すぐ来る）、終わりも先に済ませてから呼び、何度もくり返す。
func TestWaitDoneWhenDeadlineAlsoPassed(t *testing.T) {
	done := make(chan struct{})
	close(done)
	for i := range 200 {
		if !waitDone(done, 0) {
			t.Fatalf("%d 回目：終わっているのに、終わっていない（false）と返した", i+1)
		}
	}
	// 終わっていなければ false。
	if waitDone(make(chan struct{}), 0) {
		t.Error("終わっていないのに、終わった（true）と返した")
	}
}
