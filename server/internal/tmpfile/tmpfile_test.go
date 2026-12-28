package tmpfile

import (
	"bytes"
	"errors"
	"io"
	"os"
	"runtime"
	"strings"
	"testing"
	"testing/iotest"
)

// useDir は、一時ファイルの置き場を、このテストだけのフォルダーにする（残ったファイルを数えられるように）。
func useDir(t *testing.T, dir string) {
	t.Helper()
	for _, k := range []string{"TMPDIR", "TMP", "TEMP"} { // Linux は TMPDIR、Windows は TMP
		t.Setenv(k, dir)
	}
}

func wantEmpty(t *testing.T, dir string) {
	t.Helper()
	list, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 0 {
		t.Fatalf("一時ファイルが %d 個残っている", len(list))
	}
}

func TestReceiveAndReplace(t *testing.T) {
	dir := t.TempDir()
	useDir(t, dir)
	for _, c := range []struct {
		name  string
		size  int
		wantN int64
	}{{"0 バイト", 0, 0}, {"ちょうど", 10, 10}, {"＋1", 11, 11}, {"もっと大きい（＋1 で止める）", 50, 11}} {
		t.Run(c.name, func(t *testing.T) {
			f, n, err := Receive(strings.NewReader(strings.Repeat("a", c.size)), 10)
			if err != nil || n != c.wantN {
				t.Fatalf("n=%d err=%v", n, err)
			}
			if got, err := io.ReadAll(f); err != nil || int64(len(got)) != c.wantN {
				t.Fatalf("読めた長さ=%d err=%v", len(got), err)
			}
			if err := f.Replace([]byte("短い")); err != nil {
				t.Fatal(err)
			}
			if got, err := io.ReadAll(f.Body()); err != nil || string(got) != "短い" {
				t.Fatalf("置きかえたあと = %q err=%v", got, err)
			}
			f.Close()
			wantEmpty(t, dir)
		})
	}
}

// 本文を読めない失敗には、ディスクの印を付けない。
func TestReceiveBodyError(t *testing.T) {
	dir := t.TempDir()
	useDir(t, dir)
	bad := errors.New("途中で切れた")
	_, _, err := Receive(io.MultiReader(strings.NewReader("abc"), iotest.ErrReader(bad)), 10)
	if !errors.Is(err, bad) || errors.Is(err, ErrDisk) {
		t.Fatalf("err = %v", err)
	}
	wantEmpty(t, dir)
}

func TestReceiveBodyPanic(t *testing.T) {
	dir := t.TempDir()
	useDir(t, dir)
	func() {
		defer func() { _ = recover() }()
		_, _, _ = Receive(panicReader{}, 10)
		t.Error("panic が消えた")
	}()
	wantEmpty(t, dir)
}

type panicReader struct{}

func (panicReader) Read([]byte) (int, error) { panic("テスト") }

func TestDiskErrors(t *testing.T) {
	t.Run("作れない", func(t *testing.T) {
		useDir(t, t.TempDir()+"/nai")
		if _, _, err := Receive(strings.NewReader("a"), 10); !errors.Is(err, ErrDisk) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("書けない", func(t *testing.T) {
		full := errors.New("ディスクがいっぱい")
		_, err := io.Copy(diskWriter{failWriter{full}}, bytes.NewReader([]byte("a")))
		if !errors.Is(err, ErrDisk) || !errors.Is(err, full) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("読めない・置きかえられない", func(t *testing.T) {
		f, _, err := Receive(strings.NewReader("a"), 10)
		if err != nil {
			t.Fatal(err)
		}
		f.Close()
		if _, err := f.Read(make([]byte, 1)); !errors.Is(err, ErrDisk) {
			t.Fatalf("読む: err = %v", err)
		}
		if err := f.Replace(nil); !errors.Is(err, ErrDisk) {
			t.Fatalf("置きかえる: err = %v", err)
		}
	})
}

type failWriter struct{ err error }

func (w failWriter) Write([]byte) (int, error) { return 0, w.err }

// K12・H7：Linux（公開先）では、受け取っている間も名前がない。サーバーが急に落ちても、一時ファイルが残らない。
// Windows（手元）では、開いているファイルの名前を消せないので、Close で消す（上のテストが見る）。
func TestNameIsGoneWhileReceiving(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows では、開いているファイルの名前を消せない")
	}
	dir := t.TempDir()
	useDir(t, dir)
	f, _, err := Receive(readerFunc(func([]byte) (int, error) {
		wantEmpty(t, dir)
		return 0, io.EOF
	}), 10)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	wantEmpty(t, dir)
	// 名前がなくても、中身は使える。
	if err := f.Replace([]byte("中身")); err != nil {
		t.Fatal(err)
	}
	if got, err := io.ReadAll(f); err != nil || string(got) != "中身" {
		t.Fatalf("%q %v", got, err)
	}
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }
