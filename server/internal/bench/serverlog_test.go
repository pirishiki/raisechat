package bench

// 確かめる決まり：DB 設計書 7.7「L-70 作るときの名前」の `countServerLog(path, from, to) (map[string]int, error)`（Q-571 の ④）。
//   - 子のサーバーの記録（slog の既定の形「2006/01/02 15:04:05 LEVEL 文 key=value…」。時刻は手元の時刻で秒まで）を読む。
//   - WARN と ERROR の行だけを、「LEVEL 文」ごとに数える（INFO などは数えない）。
//   - 文は LEVEL のあとから、最初の「 名前=」（名前は英字・数字・_・.）の前まで。
//   - 時刻が「from の秒の頭〜to」のあいだの行だけ数える。
//   - 時刻の形で始まらない空でない行（panic の続きなど）は、時刻で絞れないので全部「（時刻のない行）」に数える。
//   - ファイルが読めなければエラー。
//
// 記録の時刻は time.Date(..., time.Local) で作る（Add を使わない）。ファイルは t.TempDir() の中に書く。時間では待たない。
//
// 【読みとった前提。問い番号は報告の「問い」に対応】
//   - 問い 8：範囲の終わり to は「ちょうど to の秒の行」を数える（両端をふくむ）と読んだ。
//   - 問い 9：from の秒の頭とは、from の秒より下（ns）を切り捨てた時刻。from=10:00:05.7 なら 10:00:05 の行から数える。
//   - 問い 10：文に「名前=」の形でない「a-b=3」のような語がふくまれても、そこでは切らない（名前は英字・数字・_・. だけ）。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const svNoTime = "（時刻のない行）"

// svTime は、手元の時刻の 2026-12-22 hh:mm:ss（ns つき）。
func svTime(h, m, s, nsec int) time.Time {
	return time.Date(2026, 12, 22, h, m, s, nsec, time.Local)
}

// svLine は、記録の 1 行（時刻の形は slog の既定）。
func svLine(tm time.Time, rest string) string {
	return tm.Format("2006/01/02 15:04:05") + " " + rest
}

// svWrite は、行を並べて記録ファイルを書き、その道を返す。
func svWrite(t *testing.T, lines ...string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "server.log")
	if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

// svCount は、10:00:00〜10:59:59 を範囲にして数える（時刻の範囲を見ないテスト用）。
func svCount(t *testing.T, lines ...string) map[string]int {
	t.Helper()
	got, err := countServerLog(svWrite(t, lines...), svTime(10, 0, 0, 0), svTime(10, 59, 59, 0))
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func svWant(t *testing.T, got, want map[string]int) {
	t.Helper()
	if len(got) != len(want) {
		t.Errorf("数えた結果 %v、ほしいのは %v", got, want)
		return
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("数えた結果 %v、ほしいのは %v（%q）", got, want, k)
			return
		}
	}
}

// WARN と ERROR だけ。INFO・DEBUG は数えない。文の中に出てくる ERROR という語では数えない。
func TestCountServerLog_OnlyWarnAndError(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	got := svCount(t,
		svLine(tm, "INFO 起動しました port=8080"),
		svLine(tm, "DEBUG 細かい話 x=1"),
		svLine(tm, "WARN 遅い返事 path=/a"),
		svLine(tm, "ERROR 失敗しました err=x"),
		svLine(tm, "INFO ERROR という語がある文 k=v"),
	)
	svWant(t, got, map[string]int{"WARN 遅い返事": 1, "ERROR 失敗しました": 1})
}

// 「LEVEL 文」ごとに数える：同じ文は足し、LEVEL がちがえば別。key=value がちがっても同じ文なら同じ数え口。
func TestCountServerLog_GroupsByLevelAndSentence(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	got := svCount(t,
		svLine(tm, "WARN 遅い返事 path=/a ms=1"),
		svLine(tm, "WARN 遅い返事 path=/b ms=2"),
		svLine(tm, "WARN 遅い返事 path=/c"),
		svLine(tm, "ERROR 遅い返事 path=/a"),
		svLine(tm, "WARN 別の文 path=/a"),
	)
	svWant(t, got, map[string]int{"WARN 遅い返事": 3, "ERROR 遅い返事": 1, "WARN 別の文": 1})
}

// 文に空白があるとき：最初の「 名前=」の前までが文。
func TestCountServerLog_SentenceWithSpaces(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	got := svCount(t,
		svLine(tm, "WARN request took too long user_id=5 path=/x"),
		svLine(tm, "WARN request took too long user_id=6"),
	)
	svWant(t, got, map[string]int{"WARN request took too long": 2})
}

// key がないとき：行の最後までが文。
func TestCountServerLog_NoKey(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	got := svCount(t,
		svLine(tm, "ERROR something broke and there is no key"),
		svLine(tm, "ERROR something broke and there is no key"),
	)
	svWant(t, got, map[string]int{"ERROR something broke and there is no key": 2})
}

// 名前の文字：英字・数字・_・. が名前。key.sub_1=… も名前。「a-b=3」の a-b は名前でない（問い 10）。
func TestCountServerLog_KeyNameCharacters(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	got := svCount(t,
		svLine(tm, "WARN 文A http.status=500 x=1"),
		svLine(tm, "WARN 文B user_id2=5"),
		svLine(tm, "WARN 文C a-b=3 then k=v"),
	)
	svWant(t, got, map[string]int{"WARN 文A": 1, "WARN 文B": 1, "WARN 文C a-b=3 then": 1})
}

// 文の途中の「=」は、前に空白がなければ名前の始まりではない（「x=1」が文の頭にあっても、LEVEL のあとの空白の次は文）。
func TestCountServerLog_EqualsInsideWordIsNotAKey(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	got := svCount(t, svLine(tm, "WARN 計算 1+1=2 だった k=v"))
	svWant(t, got, map[string]int{"WARN 計算 1+1=2 だった": 1})
}

// 時刻の範囲：from の秒の頭ちょうど（含む）・to ちょうど（含む）・範囲の外（含まない）。問い 8・9。
func TestCountServerLog_TimeRange(t *testing.T) {
	from := svTime(10, 0, 5, 700_000_000) // 10:00:05.7 → 秒の頭は 10:00:05
	to := svTime(10, 0, 9, 0)             // 10:00:09 ちょうど
	cases := []struct {
		name string
		tm   time.Time
		want int
	}{
		{"from の 1 秒前は数えない", svTime(10, 0, 4, 0), 0},
		{"from の秒の頭ちょうどは数える", svTime(10, 0, 5, 0), 1},
		{"from の秒の中（5.7 のあとの 6 秒）は数える", svTime(10, 0, 6, 0), 1},
		{"to の 1 秒前は数える", svTime(10, 0, 8, 0), 1},
		{"to ちょうどは数える", svTime(10, 0, 9, 0), 1},
		{"to の 1 秒あとは数えない", svTime(10, 0, 10, 0), 0},
		{"日をまたいだ前（別の日）は数えない", time.Date(2026, 12, 21, 10, 0, 6, 0, time.Local), 0},
		{"日をまたいだあと（別の日）は数えない", time.Date(2026, 12, 23, 10, 0, 6, 0, time.Local), 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := svWrite(t, svLine(c.tm, "WARN 遅い k=v"))
			got, err := countServerLog(p, from, to)
			if err != nil {
				t.Fatal(err)
			}
			if got["WARN 遅い"] != c.want {
				t.Errorf("数えた %v（%d のはず）", got, c.want)
			}
		})
	}
}

// to が秒の途中（9.5 秒）なら、9 秒の行は数える（時刻は秒までなので 9 ≦ 9.5）。
func TestCountServerLog_ToInsideSecond(t *testing.T) {
	p := svWrite(t,
		svLine(svTime(10, 0, 9, 0), "WARN 遅い k=v"),
		svLine(svTime(10, 0, 10, 0), "WARN 遅い k=v"),
	)
	got, err := countServerLog(p, svTime(10, 0, 0, 0), svTime(10, 0, 9, 500_000_000))
	if err != nil {
		t.Fatal(err)
	}
	if got["WARN 遅い"] != 1 {
		t.Errorf("数えた %v（9 秒の 1 本だけのはず）", got)
	}
}

// 時刻の形で始まらない空でない行は、直前の時刻の行の時刻として範囲で絞る（Q-574 の V13。前は全部数えていた）。
// 範囲の外の時刻の行のあとの続きは数えず、範囲の中の行のあとの続きは「（時刻のない行）」に数える。
func TestCountServerLog_LinesWithoutTime(t *testing.T) {
	inside := svTime(10, 0, 5, 0)
	outside := svTime(11, 30, 0, 0)
	got := svCount(t,
		svLine(outside, "ERROR 範囲の外 k=v"),
		"goroutine 1 [running]:",
		"main.main()",
		"\t/app/main.go:10 +0x1d",
		svLine(inside, "WARN 範囲の中 k=v"),
		"panic: boom",
	)
	svWant(t, got, map[string]int{svNoTime: 1, "WARN 範囲の中": 1})
}

// V13：最初の時刻の行より前の時刻のない行は、範囲に入れる（消さない）。
func TestCountServerLog_V13_LinesBeforeFirstTimeLineAreCounted(t *testing.T) {
	inside := svTime(10, 0, 5, 0)
	outside := svTime(11, 30, 0, 0)
	got := svCount(t,
		"panic: 前の回の続き",
		"goroutine 1 [running]:",
		svLine(outside, "ERROR 範囲の外 k=v"),
		"main.main()",
		svLine(inside, "WARN 範囲の中 k=v"),
		"\t/app/main.go:10 +0x1d",
	)
	svWant(t, got, map[string]int{svNoTime: 3, "WARN 範囲の中": 1})
}

// V13：時刻のない行は、直前の時刻の行が範囲の外なら数えない（前の日・後の時刻のどちらでも）。
func TestCountServerLog_V13_ContinuationFollowsPreviousTimeLine(t *testing.T) {
	before := svTime(9, 0, 0, 0)
	after := svTime(12, 0, 0, 0)
	inside := svTime(10, 0, 5, 0)
	got := svCount(t,
		svLine(before, "WARN 範囲の前 k=v"),
		"続き 1",
		svLine(inside, "WARN 範囲の中 k=v"),
		"続き 2",
		"続き 3",
		svLine(after, "WARN 範囲の後 k=v"),
		"続き 4",
	)
	svWant(t, got, map[string]int{"WARN 範囲の中": 1, svNoTime: 2})
}

// 空の行は数えない。ファイルが空・行がないなら、何も数えない（エラーにしない）。
func TestCountServerLog_EmptyLinesAndEmptyFile(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	got := svCount(t, "", svLine(tm, "WARN 遅い k=v"), "", "")
	svWant(t, got, map[string]int{"WARN 遅い": 1})

	p := filepath.Join(t.TempDir(), "empty.log")
	if err := os.WriteFile(p, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	got2, err := countServerLog(p, svTime(10, 0, 0, 0), svTime(10, 59, 59, 0))
	if err != nil {
		t.Fatalf("空のファイルでエラー: %v", err)
	}
	svWant(t, got2, map[string]int{})
}

// 範囲の中に WARN・ERROR がなければ何も数えない。
func TestCountServerLog_NothingInRange(t *testing.T) {
	got := svCount(t,
		svLine(svTime(10, 0, 5, 0), "INFO 普通 k=v"),
		svLine(svTime(12, 0, 0, 0), "WARN 範囲の外 k=v"),
	)
	svWant(t, got, map[string]int{})
}

// ファイルが読めなければエラー（ない・フォルダー）。
func TestCountServerLog_MissingFileIsError(t *testing.T) {
	dir := t.TempDir()
	if _, err := countServerLog(filepath.Join(dir, "ない.log"), svTime(10, 0, 0, 0), svTime(11, 0, 0, 0)); err == nil {
		t.Error("ないファイルでエラーにならない")
	}
	if _, err := countServerLog(dir, svTime(10, 0, 0, 0), svTime(11, 0, 0, 0)); err == nil {
		t.Error("フォルダーを渡してもエラーにならない")
	}
}

// 長い 1 行（スキャナーの上限を超える長さ）でも、数え落とさない・エラーにしない。
func TestCountServerLog_VeryLongLine(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	long := strings.Repeat("あ", 200_000)
	got := svCount(t,
		svLine(tm, "WARN 長い行 data="+long),
		svLine(tm, "WARN 次の行 k=v"),
	)
	svWant(t, got, map[string]int{"WARN 長い行": 1, "WARN 次の行": 1})
}

// V13：行の長さの上限なし。とても長い行（4 MB。時刻つきも時刻のない行も）のあとの行も数え落とさず、エラーにしない。
func TestCountServerLog_V13_NoLineLengthLimit(t *testing.T) {
	tm := svTime(10, 0, 5, 0)
	long := strings.Repeat("x", 4*1024*1024)
	got := svCount(t,
		svLine(tm, "WARN 長い行 data="+long),
		long, // 時刻のない長い行（直前の時刻の行の範囲の中）
		svLine(tm, "WARN 次の行 k=v"),
	)
	svWant(t, got, map[string]int{"WARN 長い行": 1, svNoTime: 1, "WARN 次の行": 1})
}
