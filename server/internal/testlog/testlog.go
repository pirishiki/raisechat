// Package testlog は、テストが slog の記録を取り出すための道具（L-47・Q-283。機能定義書の 2.5「記録の入り口は 1 つ」を確かめるため）。
//
// slog の既定の書き先（slog.Default）を、記録をためる書き先に差しかえ、テストが終わると元に戻す。
// 既定の書き先は 1 つしかないので、これを使うテストは t.Parallel にしない（ほかのテストの記録も混ざるので、
// 取り出すときは、文（Msg）か属性で絞ること）。
// 本番のコードからは使わない（テストのファイルからだけ読む）。
package testlog

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
)

// Record は、記録 1 つ。Attrs は、属性を「キー → 文字」にしたもの（グループは「グループ.キー」にならす）。
type Record struct {
	Level slog.Level
	Msg   string
	Attrs map[string]string
}

// String は、失敗の文に出すための 1 行。
func (r Record) String() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s %q", r.Level, r.Msg)
	for k, v := range r.Attrs {
		fmt.Fprintf(&b, " %s=%q", k, v)
	}
	return b.String()
}

// Log は、ためた記録。
type Log struct {
	mu   sync.Mutex
	recs []Record
}

// Capture は、slog の既定の書き先を、記録をためる書き先に差しかえて返す。テストが終わると元に戻す。
func Capture(t testing.TB) *Log {
	t.Helper()
	l := &Log{}
	prev := slog.Default()
	slog.SetDefault(slog.New(&handler{log: l}))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return l
}

// Records は、今までの記録のコピー。
func (l *Log) Records() []Record {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]Record(nil), l.recs...)
}

// Reset は、ためた記録を空にする（前準備の記録を、確かめる前に捨てるため）。
func (l *Log) Reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.recs = nil
}

// Find は、水準と文が合う記録を返す。
func (l *Log) Find(level slog.Level, msg string) []Record {
	var out []Record
	for _, r := range l.Records() {
		if r.Level == level && r.Msg == msg {
			out = append(out, r)
		}
	}
	return out
}

// AtLevel は、その水準の記録を全部返す。
func (l *Log) AtLevel(level slog.Level) []Record {
	var out []Record
	for _, r := range l.Records() {
		if r.Level == level {
			out = append(out, r)
		}
	}
	return out
}

// Dump は、全部の記録を 1 つの文字にする（失敗の文に出す）。
func (l *Log) Dump() string {
	var b strings.Builder
	for _, r := range l.Records() {
		b.WriteString(r.String())
		b.WriteString("\n")
	}
	return b.String()
}

// handler は、記録を Log にためる slog.Handler。
type handler struct {
	log    *Log
	attrs  []slog.Attr
	prefix string
}

func (h *handler) Enabled(context.Context, slog.Level) bool { return true }

func (h *handler) Handle(_ context.Context, r slog.Record) error {
	rec := Record{Level: r.Level, Msg: r.Message, Attrs: map[string]string{}}
	for _, a := range h.attrs {
		put(rec.Attrs, "", a)
	}
	r.Attrs(func(a slog.Attr) bool {
		put(rec.Attrs, h.prefix, a)
		return true
	})
	h.log.mu.Lock()
	h.log.recs = append(h.log.recs, rec)
	h.log.mu.Unlock()
	return nil
}

func (h *handler) WithAttrs(as []slog.Attr) slog.Handler {
	n := *h
	for _, a := range as {
		n.attrs = append(append([]slog.Attr(nil), n.attrs...), slog.Attr{Key: h.prefix + a.Key, Value: a.Value})
	}
	return &n
}

func (h *handler) WithGroup(name string) slog.Handler {
	n := *h
	n.prefix = h.prefix + name + "."
	return &n
}

// put は、属性 1 つを（グループなら中身を）「キー → 文字」で入れる。
func put(m map[string]string, prefix string, a slog.Attr) {
	v := a.Value.Resolve()
	if v.Kind() == slog.KindGroup {
		for _, g := range v.Group() {
			put(m, prefix+a.Key+".", g)
		}
		return
	}
	m[prefix+a.Key] = v.String()
}
