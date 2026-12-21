package bench

import (
	"bufio"
	"errors"
	"io"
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
// 時刻が from の秒の頭〜to のあいだの行だけ。時刻のない空でない行は、直前の時刻の行の時刻で絞って logNoTime に数える
// （1 回の実行で記録ファイルは 1 つなので、前の回の panic の続きを数えないため。最初の時刻の行より前なら数える＝消さない。V13）。
// 行の長さの上限はない（長い行 1 つで全部を捨てないため）。
func countServerLog(path string, from, to time.Time) (map[string]int, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	lo := from.Truncate(time.Second)
	out := map[string]int{}
	r := bufio.NewReader(f)
	// last は、直前の時刻の行の時刻（まだなければ 0）。
	var last time.Time
	inRange := func(at time.Time) bool { return !at.Before(lo) && !at.After(to) }
	for {
		line, rerr := r.ReadString('\n')
		if rerr != nil && !errors.Is(rerr, io.EOF) {
			return nil, rerr
		}
		line = strings.TrimRight(line, "\r\n")
		if strings.TrimSpace(line) != "" {
			countLogLine(line, &last, inRange, out)
		}
		if rerr != nil {
			return out, nil
		}
	}
}

// countLogLine は、記録の 1 行を数える（countServerLog の中身）。
func countLogLine(line string, last *time.Time, inRange func(time.Time) bool, out map[string]int) {
	var at time.Time
	ok := len(line) >= len(logLayout)
	if ok {
		var err error
		at, err = time.ParseInLocation(logLayout, line[:len(logLayout)], time.Local)
		ok = err == nil
	}
	if !ok {
		// 時刻のない行：直前の時刻の行が範囲の中のとき（直前がないときも）だけ数える。
		if last.IsZero() || inRange(*last) {
			out[logNoTime]++
		}
		return
	}
	*last = at
	if !inRange(at) {
		return
	}
	rest := strings.TrimPrefix(line[len(logLayout):], " ")
	level, msg, _ := strings.Cut(rest, " ")
	if level != "WARN" && level != "ERROR" {
		return
	}
	if loc := logAttr.FindStringIndex(" " + msg); loc != nil {
		// 先頭に足した空白の分を引く（key=value だけで文がない行は、文が空になる）。
		msg = msg[:max(loc[0]-1, 0)]
	}
	out[level+" "+strings.TrimSpace(msg)]++
}
