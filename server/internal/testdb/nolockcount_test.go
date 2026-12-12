package testdb

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestNoGlobalLockWaitCount は、テストが「DB 全体の鍵待ち」を数える書き方を見つけて落とす機械の検査。
//
// 全パッケージが同じテスト用 DB を同時に使うので、wait_event_type = 'Lock' を DB 全体で数えると、
// ほかのパッケージのテストの鍵待ちを拾って、数が合わず（または届かず）揺れる。
// internal/ の下の _test.go のうち、wait_event_type を含む行があるファイルは、
// pg_blocking_pids（holder につながる待ちだけを数える）か application_name（このテストのつなぎだけを数える）のどちらかを使っていなければならない。
func TestNoGlobalLockWaitCount(t *testing.T) {
	root := filepath.Join("..") // internal/
	self := "nolockcount_test.go"
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, "_test.go") || d.Name() == self {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		text := string(raw)
		if strings.Contains(text, "pg_blocking_pids") || strings.Contains(text, "application_name") {
			return nil
		}
		for i, line := range strings.Split(text, "\n") {
			if strings.Contains(line, "wait_event_type") {
				t.Errorf("%s:%d: DB 全体の鍵待ちを数えると、同時に走るほかのパッケージのテストで揺れる。"+
					"holder（鍵をかけた tx）の pid（SELECT pg_backend_pid()）につながる待ち（pg_blocking_pids）だけを数えること"+
					"（例：internal/httpapi/message_edit_test.go の edxHolder.blocked）。"+
					"holder の tx がない場合は、application_name を付けた専用のつなぎで数えること", filepath.ToSlash(path), i+1)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
