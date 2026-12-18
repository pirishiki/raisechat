package bench

// 確かめる決まり：DB 設計書 7.2「DB の名前の守り」と 7.7「CheckName」の行。
//   - URL の道（/raisechat_bench）の名前が `_bench` で終わるときだけ nil
//   - 読めない URL・名前が空・`_bench` のあとに何か続く名前・`_test` で終わる名前・ふだんの名前はエラー
//   - エラーの文に名前を出す

import (
	"strings"
	"testing"
)

func TestCheckName_Accepts(t *testing.T) {
	ok := []string{
		"postgres://raisechat:raisechat-local@127.0.0.1:5435/raisechat_bench?sslmode=disable",
		"postgres://u:p@h/raisechat_bench",
		"postgres://u:p@h:5435/x_bench",
		"postgresql://u@h/raisechat_bench?pool_max_conns=4&sslmode=disable",
		"postgres://u:p@h/a_b_bench", // 前の部分に _ があってもよい
	}
	for _, u := range ok {
		if err := CheckName(u); err != nil {
			t.Errorf("通るはずの URL がエラー: %q → %v", u, err)
		}
	}
}

func TestCheckName_Rejects(t *testing.T) {
	bad := map[string]string{
		"途中の一致（_bench_test）":   "postgres://u:p@h/raisechat_bench_test",
		"途中の一致（_bench のあとに続く）": "postgres://u:p@h/raisechat_bench2",
		"途中の一致（_bench_ のあと）":   "postgres://u:p@h/raisechat_bench_old",
		"途中の一致（先頭にある）":         "postgres://u:p@h/_bench_raisechat",
		"_test で終わる（テスト用 DB）":  "postgres://raisechat:raisechat-local@127.0.0.1:5434/raisechat_lane2_test?sslmode=disable",
		"ふだんの名前":               "postgres://raisechat:raisechat-local@127.0.0.1:5432/raisechat?sslmode=disable",
		"アンダースコアなしの bench":     "postgres://u:p@h/raisechatbench",
		"bench だけ":             "postgres://u:p@h/bench",
		"名前が空（スラッシュだけ）":        "postgres://u:p@h/",
		"名前が空（道なし）":            "postgres://u:p@h",
		"空の URL":               "",
		"読めない URL（スキームなし ://）": "://bad",
		"読めない URL（不正な %）":      "postgres://u:p@h/%zz_bench",
		"読めない URL（ポートが文字）":     "postgres://u:p@h:abc/raisechat_bench",
		"問い合わせ側にだけ _bench":     "postgres://u:p@h/raisechat?application_name=x_bench",
		"ユーザー名にだけ _bench":      "postgres://x_bench:p@h/raisechat",
		"ホスト名にだけ _bench":       "postgres://u:p@x_bench/raisechat",
		"空白だけの URL":            "   ",
	}
	for why, u := range bad {
		if err := CheckName(u); err == nil {
			t.Errorf("エラーのはずが nil（%s）: %q", why, u)
		}
	}
}

// エラーの文に DB の名前を出す（どの名前で止まったか分かるように）。
func TestCheckName_ErrorMentionsName(t *testing.T) {
	err := CheckName("postgres://u:p@h/raisechat_bench_test")
	if err == nil {
		t.Fatal("エラーのはず")
	}
	if !strings.Contains(err.Error(), "raisechat_bench_test") {
		t.Fatalf("エラーの文に名前がない: %v", err)
	}
	err = CheckName("postgres://u:p@h/raisechat")
	if err == nil || !strings.Contains(err.Error(), "raisechat") {
		t.Fatalf("エラーの文に名前がない: %v", err)
	}
}

// パスワードに _bench や記号があっても、守りは DB の名前だけを見る。
func TestCheckName_PasswordDoesNotMatter(t *testing.T) {
	if err := CheckName("postgres://u:p%40ss_bench@h/raisechat"); err == nil {
		t.Error("パスワードに _bench があっても、DB の名前が違えばエラーのはず")
	}
	if err := CheckName("postgres://u:p%40ss@h/raisechat_bench"); err != nil {
		t.Errorf("パスワードに記号があっても、名前が _bench なら通るはず: %v", err)
	}
}

// URL の後ろ（?…）で DB の名前・つなぎ先を上書きする書き方は、名前が _bench でも断る（PR 前のレビューの指摘 1）。
// pgx は道の名前のあとで後ろの値を入れるので、通すと、ふだんの DB を消したり種で埋めたりしてしまう。
func TestCheckName_RejectsOverrides(t *testing.T) {
	bad := map[string]string{
		"?dbname=":        "postgres://u:p@h:5435/raisechat_bench?dbname=raisechat",
		"?database=":      "postgres://u:p@h:5435/raisechat_bench?database=raisechat_test",
		"%エンコードした dbname": "postgres://u:p@h:5435/raisechat_bench?%64bname=raisechat",
		"空の dbname":       "postgres://u:p@h:5435/raisechat_bench?dbname=",
		"大文字の DBNAME":     "postgres://u:p@h:5435/raisechat_bench?DBNAME=raisechat",
		"service":         "postgres://u:p@h:5435/raisechat_bench?service=x",
		"host の上書き":       "postgres://u:p@h:5435/raisechat_bench?host=other",
		"port の上書き":       "postgres://u:p@h:5435/raisechat_bench?port=5432",
		"# のあと":           "postgres://u:p@h:5435/raisechat_bench#frag",
		"つなぎ先が 2 台":       "postgres://u:p@h1:5435,h2:5432/raisechat_bench",
		"ほかの値と並べた dbname": "postgres://u:p@h:5435/raisechat_bench?sslmode=disable&dbname=raisechat",
	}
	for why, u := range bad {
		if err := CheckName(u); err == nil {
			t.Errorf("エラーのはずが nil（%s）: %q", why, u)
		}
	}
}

// 測る専用の入れ物の番号（DB 5435・Redis 6381）だけを通す（DB 設計書の 7.2）。
func TestCheckContainers(t *testing.T) {
	ok := [][2]string{{"postgres://u:p@127.0.0.1:5435/raisechat_bench", "redis://127.0.0.1:6381/0"}}
	for _, c := range ok {
		if err := CheckContainers(c[0], c[1]); err != nil {
			t.Errorf("通るはずがエラー: %v", err)
		}
	}
	bad := map[string][2]string{
		"DB がテストの入れ物":    {"postgres://u:p@127.0.0.1:5434/raisechat_bench", "redis://127.0.0.1:6381/0"},
		"DB がふだんの入れ物":    {"postgres://u:p@127.0.0.1:5432/raisechat_bench", "redis://127.0.0.1:6381/0"},
		"Redis がテストの入れ物": {"postgres://u:p@127.0.0.1:5435/raisechat_bench", "redis://127.0.0.1:6380/3"},
		"DB にポートがない":     {"postgres://u:p@127.0.0.1/raisechat_bench", "redis://127.0.0.1:6381/0"},
		"Redis にポートがない":  {"postgres://u:p@127.0.0.1:5435/raisechat_bench", "redis://127.0.0.1/0"},
	}
	for why, c := range bad {
		if err := CheckContainers(c[0], c[1]); err == nil {
			t.Errorf("エラーのはずが nil（%s）", why)
		}
	}
}

// 手元でないつなぎ先は、番号が合っていても断る（再レビューの指摘 3。本番の同じ番号の DB を消さないため）。
func TestCheckContainers_OnlyLocal(t *testing.T) {
	for _, h := range []string{"127.0.0.1", "localhost", "[::1]"} {
		if err := CheckContainers("postgres://u:p@"+h+":5435/raisechat_bench", "redis://"+h+":6381/0"); err != nil {
			t.Errorf("手元 %s が断られた: %v", h, err)
		}
	}
	bad := map[string][2]string{
		"DB がほかの機械":    {"postgres://u:p@prod.example.com:5435/raisechat_bench", "redis://127.0.0.1:6381/0"},
		"DB がほかの IP":   {"postgres://u:p@10.0.0.5:5435/raisechat_bench", "redis://127.0.0.1:6381/0"},
		"Redis がほかの機械": {"postgres://u:p@127.0.0.1:5435/raisechat_bench", "redis://cache.example.com:6381/0"},
	}
	for why, c := range bad {
		if err := CheckContainers(c[0], c[1]); err == nil {
			t.Errorf("エラーのはずが nil（%s）", why)
		}
	}
}
