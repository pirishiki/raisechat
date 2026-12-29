package storage

import (
	"errors"
	"io"
	"net"
	"testing"
)

// 途中で切れた失敗と、つなげない失敗を、記録の文で見分けられる。もとの失敗も、なくさない。
func TestReadFailureText(t *testing.T) {
	const cut = "置き場から読む途中で、つなぎが切れました"
	for _, c := range []struct {
		name string
		err  error
		cut  bool
	}{
		{"途中で終わる", io.ErrUnexpectedEOF, true},
		{"途中で切られる", &net.OpError{Op: "read", Net: "tcp", Err: errors.New("reset 10.0.0.1:9000")}, true},
		{"つなげない", &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("refused 10.0.0.1:9000")}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := readFailure(c.err)
			if (got.Error() == cut) != c.cut {
				t.Errorf("文 = %q", got)
			}
			if c.cut && !errors.Is(got, c.err) {
				t.Error("もとの失敗をなくした")
			}
		})
	}
	if got := readFailure(io.EOF); got != io.EOF {
		t.Errorf("終わりの印を変えた：%v", got)
	}
}
