package bench

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Line は、結果の表の 1 行（受け口 1 つ・測るもの 1 つ）。
type Line struct {
	Name    string
	Summary Summary
	Note    string
}

// Result は、1 回の測りの結果（DB 設計書の 7.5）。
type Result struct {
	Name       string
	Partial    bool // 途中で止めた（Ctrl+C・サーバーが落ちた・DB が切れた）
	Conditions map[string]string
	Lines      []Line
	Locks      *LockStats
	Extra      map[string]any
	// Files は、result.json・summary.md のほかに同じフォルダーへ書くファイル（名前 → 中身。S2・S7・S8 の 1 秒ごとの様子など）。
	Files    map[string][]byte
	Started  time.Time
	Finished time.Time
}

type jsonLine struct {
	Name   string      `json:"name"`
	OK     int         `json:"ok"`
	P50ms  float64     `json:"p50_ms"`
	P95ms  float64     `json:"p95_ms"`
	MaxMs  float64     `json:"max_ms"`
	Others map[int]int `json:"others,omitempty"`
	Failed int         `json:"failed,omitempty"`
	// Untimed は、速さを測らない成功の数（Q-491）。0 と「項目がない古い記録」を分けるため、0 でも省かない。
	Untimed int    `json:"untimed"`
	Note    string `json:"note,omitempty"`
}

// Write は、dir に result.json と summary.md を書く。
func (r Result) Write(dir string) error {
	// 名前を全部確かめてから書き始める（断ったときに、半端なフォルダーを残さないため。V14）。
	for name := range r.Files {
		// 名前はフォルダーの中の 1 つのファイルだけ（道の区切り・上のフォルダー・決まったファイルの上書きは断る）。
		if name == "" || filepath.Base(name) != name || name == "." || name == ".." || name == "result.json" || name == "summary.md" {
			return fmt.Errorf("結果のファイルの名前 %q は使えません", name)
		}
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	lines := make([]jsonLine, 0, len(r.Lines))
	for _, l := range r.Lines {
		lines = append(lines, jsonLine{Name: l.Name, OK: l.Summary.OK, P50ms: millis(l.Summary.P50), P95ms: millis(l.Summary.P95),
			MaxMs: millis(l.Summary.Max), Others: l.Summary.Others, Failed: l.Summary.Failed, Untimed: l.Summary.Untimed, Note: l.Note})
	}
	b, err := json.MarshalIndent(map[string]any{
		"name": r.Name, "partial": r.Partial, "conditions": r.Conditions, "lines": lines, "locks": r.Locks, "extra": r.Extra,
		"started": r.Started.Format(time.RFC3339), "finished": r.Finished.Format(time.RFC3339),
	}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "result.json"), b, 0o644); err != nil {
		return err
	}
	for name, body := range r.Files {
		if err := os.WriteFile(filepath.Join(dir, name), body, 0o644); err != nil {
			return err
		}
	}
	return os.WriteFile(filepath.Join(dir, "summary.md"), []byte(r.Markdown()), 0o644)
}

// Markdown は、人が読む形の結果（DB 設計書の 7.6 に写す表）。
func (r Result) Markdown() string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s\n\n", r.Name)
	if r.Partial {
		sb.WriteString("**途中で止めた回（数字は途中まで）**\n\n")
	}
	keys := make([]string, 0, len(r.Conditions))
	for k := range r.Conditions {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		fmt.Fprintf(&sb, "- %s：%s\n", k, r.Conditions[k])
	}
	sb.WriteString("\n| 測るもの | 成功 | 50% | 95% | 最大 | 期待しない返事 | つながらない | 速さを測らない成功 | メモ |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n")
	for _, l := range r.Lines {
		fmt.Fprintf(&sb, "| %s | %d | %.1f | %.1f | %.1f | %s | %d | %d | %s |\n", l.Name, l.Summary.OK,
			millis(l.Summary.P50), millis(l.Summary.P95), millis(l.Summary.Max), othersText(l.Summary.Others), l.Summary.Failed, l.Summary.Untimed, l.Note)
	}
	if r.Locks != nil {
		fmt.Fprintf(&sb, "\nDB の鍵の待ち：見た回数 %d・待ちがあった回数 %d・一度に最大 %d・平均 %.2f・動いていたつなぎの最大 %d\n",
			r.Locks.Samples, r.Locks.WithWaiting, r.Locks.MaxWaiting, r.Locks.MeanWaiting, r.Locks.MaxActive)
	}
	if len(r.Extra) > 0 {
		ek := make([]string, 0, len(r.Extra))
		for k := range r.Extra {
			ek = append(ek, k)
		}
		sort.Strings(ek)
		sb.WriteString("\n")
		for _, k := range ek {
			fmt.Fprintf(&sb, "- %s：%v\n", k, r.Extra[k])
		}
	}
	return sb.String()
}

// othersText は、期待しない返事の数を「429×3, 500×1」の形にする。目立たせるため、あれば太字。
func othersText(m map[int]int) string {
	if len(m) == 0 {
		return ""
	}
	keys := make([]int, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Ints(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%d×%d", k, m[k]))
	}
	return "**" + strings.Join(parts, ", ") + "**"
}
