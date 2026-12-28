// Package tmpfile は、送られたファイルを、メモリーに載せずに一時ファイルで受け取る
// （機能定義書の F-03・F-16。場面の一覧は docs/matrix-slow-and-heavy.md の K6・K12）。
package tmpfile

import (
	"errors"
	"fmt"
	"io"
	"os"
)

// ErrDisk は、一時ファイルを作れない・読み書きできない（ディスクがいっぱい、など）。サーバーの失敗。
// 送られた本文を読めない失敗（送り方の誤り）と分けるために付ける。
var ErrDisk = errors.New("一時ファイルを使えません")

// File は、受け取ったファイル。使い終わったら Close を呼ぶ（中身も消える）。
type File struct {
	f *os.File
	// unlinked は、名前をもう消したか。Linux では、開いたまま名前だけを消せるので、サーバーが急に落ちても残らない。
	// 消せない OS（Windows）では、Close で消す。
	unlinked bool
}

func diskError(what string, err error) error {
	return fmt.Errorf("%w（%s）: %w", ErrDisk, what, err)
}

// Receive は、body を limit+1 バイトまで一時ファイルに書き、頭から読める形で返す。n は書いた大きさ（limit をこえたかは呼ぶ側が見る）。
// 書けない失敗は ErrDisk、本文を読めない失敗は元のエラーのまま返す。失敗したら、一時ファイルは残らない。
func Receive(body io.Reader, limit int64) (*File, int64, error) {
	f, err := os.CreateTemp("", "raisechat-upload-*")
	if err != nil {
		return nil, 0, diskError("作る", err)
	}
	file := &File{f: f, unlinked: os.Remove(f.Name()) == nil}
	received := false
	defer func() {
		// 途中の失敗・本文を読む側の panic でも、一時ファイルを残さない。
		if !received {
			file.Close()
		}
	}()
	n, err := io.Copy(diskWriter{f}, io.LimitReader(body, limit+1))
	if err != nil {
		return nil, n, err
	}
	if err := file.rewind(); err != nil {
		return nil, n, err
	}
	received = true
	return file, n, nil
}

// diskWriter は、書く側の失敗に ErrDisk の印を付ける（読む側の失敗と分けるため）。
type diskWriter struct{ w io.Writer }

func (d diskWriter) Write(p []byte) (int, error) {
	n, err := d.w.Write(p)
	if err != nil {
		return n, diskError("書く", err)
	}
	return n, nil
}

func (t *File) rewind() error {
	if _, err := t.f.Seek(0, io.SeekStart); err != nil {
		return diskError("頭に戻す", err)
	}
	return nil
}

// Read は、続きを読む。
func (t *File) Read(p []byte) (int, error) {
	n, err := t.f.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		return n, diskError("読む", err)
	}
	return n, err
}

// Body は、置き場へ送るための本物のファイル。大きいファイルを少しずつ送れる形（途中から読める形）のまま渡す。
func (t *File) Body() *os.File { return t.f }

// Replace は、中身を data に置きかえ、頭から読める形にする。
func (t *File) Replace(data []byte) error {
	if err := t.rewind(); err != nil {
		return err
	}
	if err := t.f.Truncate(0); err != nil {
		return diskError("空にする", err)
	}
	if _, err := t.f.Write(data); err != nil {
		return diskError("書く", err)
	}
	return t.rewind()
}

// Close は、一時ファイルを閉じて消す。
func (t *File) Close() {
	_ = t.f.Close()
	if !t.unlinked {
		_ = os.Remove(t.f.Name())
	}
}
