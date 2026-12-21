package bench

import (
	"bufio"
	"os"
	"regexp"
	"strings"
	"time"
)

// logNoTime は、時刻の形で始まらない行（panic の続きなど）をまとめる名前。
const logNoTime = "（時刻のない行）"

// logLayout は、slog の既定の形の時刻（手元の時刻・秒まで）。
const logLayout = "2006/01/02 15:04:05"

// logAttr は、文の終わり（最初の「 名前=」）を見つける形。
var logAttr = regexp.MustCompile(` [A-Za-z0-9_.]+=`)

// countServerLog は、子のサーバーの記録の WARN・ERROR を「LEVEL 文」ごとに数える（Q-571 の ④。DB 設計書 7.7）。
// 時刻が from の秒の頭〜to のあいだの行だけ。時刻のない空でない行は、時刻で絞れないので全部 logNoTime に数える。
func countServerLog(path string, from, to time.Time) (map[string]int, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	lo := from.Truncate(time.Second)
	out := map[string]int{}
	sc := bufio.NewScanner(f)
	// 1 行が長い記録（大きい値つき）でも読めるよう、上限を広げる。
	sc.Buffer(make([]byte, 64*1024), 4<<20)
	for sc.Scan() {
		line := sc.Text()
		if strings.TrimSpace(line) == "" {
			continue
		}
		if len(line) < len(logLayout) {
			out[logNoTime]++
			continue
		}
		at, err := time.ParseInLocation(logLayout, line[:len(logLayout)], time.Local)
		if err != nil {
			out[logNoTime]++
			continue
		}
		if at.Before(lo) || at.After(to) {
			continue
		}
		rest := strings.TrimPrefix(line[len(logLayout):], " ")
		level, msg, _ := strings.Cut(rest, " ")
		if level != "WARN" && level != "ERROR" {
			continue
		}
		if loc := logAttr.FindStringIndex(" " + msg); loc != nil {
			// 先頭に足した空白の分を引く（key=value だけで文がない行は、文が空になる）。
			msg = msg[:max(loc[0]-1, 0)]
		}
		out[level+" "+strings.TrimSpace(msg)]++
	}
	return out, sc.Err()
}
