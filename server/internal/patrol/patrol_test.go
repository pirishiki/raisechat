package patrol

import (
	"context"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"log/slog"
	"math/rand/v2"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// 場面の名前（S1/E1・D5・A1・P1 など）は、docs/matrix-patrol.md の表と同じ。
// 時間は synctest（中だけで進む時計）で進めるので、1 分の間も 5 秒の期限も、待たずに毎回同じ結果になる。

const (
	testDown  = "相手が止まりました"
	testUp    = "相手が戻りました"
	testEvery = time.Minute
)

var errBroken = errors.New("故障")

func TestDefaultDurations(t *testing.T) {
	if checkWait != 5*time.Second {
		t.Errorf("1 回の声かけを待つ長さ = %v、ほしいのは 5s", checkWait)
	}
}

// answer は、相手の答え方 1 回分。end は、サーバーが止まり始める合図。
type answer func(ctx context.Context, end func()) error

var (
	ok      answer = func(context.Context, func()) error { return nil }
	broken  answer = func(context.Context, func()) error { return errBroken }
	silent  answer = func(ctx context.Context, _ func()) error { <-ctx.Done(); return ctx.Err() }
	leave   answer = func(ctx context.Context, end func()) error { end(); <-ctx.Done(); return ctx.Err() }
	endFail answer = func(_ context.Context, end func()) error { end(); return errBroken }
	endOK   answer = func(_ context.Context, end func()) error { end(); return nil }
	panics  answer = func(context.Context, func()) error { panic("部品の中") }
)

// play は、答え方を順に使って見回りを動かし、出た記録を「止・戻」の並びで返す。答え方を使い切ったら止める。
// during は、答え方の番号ごとに、その声かけが始まった時刻（始まりからの長さ）。
func play(t *testing.T, answers ...answer) (got string, during []time.Duration) {
	t.Helper()
	log := testlog.Capture(t)
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		begin := time.Now()
		p := New(Target{Down: testDown, Up: testUp, Every: testEvery, Check: func(cctx context.Context) error {
			i := len(during)
			if i >= len(answers) {
				cancel()
				return nil
			}
			during = append(during, time.Since(begin))
			return answers[i](cctx, cancel)
		}})
		p.First(ctx)
		p.Run(ctx) // 止める合図のあと、ここから帰らなければ、synctest が「進まない」として落とす
	})
	for _, r := range log.Records() {
		switch {
		case r.Level == slog.LevelError && r.Msg == testDown:
			got += "止"
		case r.Level == slog.LevelInfo && r.Msg == testUp:
			got += "戻"
		default:
			t.Errorf("思っていない記録：%s", r)
		}
	}
	return got, during
}

func TestPatrolStates(t *testing.T) {
	before := map[string][]answer{"S1": {ok}, "S2": {broken}, "S3": nil}
	events := map[string]answer{"E1": ok, "E2": broken, "E3": silent, "E4": leave, "E5": endFail, "E6": endOK}
	want := map[string]map[string]string{
		"S1": {"E1": "", "E2": "止", "E3": "止", "E4": "", "E5": "", "E6": ""},
		"S2": {"E1": "止戻", "E2": "止", "E3": "止", "E4": "止", "E5": "止", "E6": "止"},
		"S3": {"E1": "", "E2": "止", "E3": "止", "E4": "", "E5": "", "E6": ""},
	}
	for s, prior := range before {
		t.Run(s, func(t *testing.T) {
			for e, a := range events {
				t.Run(e, func(t *testing.T) {
					got, during := play(t, append(append([]answer{}, prior...), a)...)
					if got != want[s][e] {
						t.Errorf("記録 = %q、ほしいのは %q", got, want[s][e])
					}
					if len(during) != len(prior)+1 {
						t.Errorf("声をかけた回数 = %d、ほしいのは %d", len(during), len(prior)+1)
					}
				})
			}
		})
	}
}

// 声かけの間：前の声かけが終わってから決まった長さ。答えない相手では、期限の 5 秒のあとから数える（重ならない）。
func TestPatrolInterval(t *testing.T) {
	_, during := play(t, ok, silent, ok)
	want := []time.Duration{0, testEvery, 2*testEvery + checkWait}
	if fmt.Sprint(during) != fmt.Sprint(want) {
		t.Errorf("声をかけた時 = %v、ほしいのは %v", during, want)
	}
}

func TestPatrolRows(t *testing.T) {
	t.Run("D5", func(t *testing.T) {
		func() {
			defer func() {
				if p := recover(); p != nil {
					t.Fatalf("panic が外へ出ました: %v", p)
				}
			}()
			if safely(t.Context(), func(context.Context) error { panic("部品の中") }) == nil {
				t.Fatal("panic が失敗になりません")
			}
		}()
		if got, during := play(t, ok, panics, panics, ok); got != "止戻" || len(during) != 4 {
			t.Errorf("記録 = %q・声かけ %d 回、ほしいのは 止戻・4 回", got, len(during))
		}
	})
	t.Run("P1", func(t *testing.T) {
		if got, _ := play(t, ok, broken, broken, broken, ok, broken); got != "止戻止" {
			t.Errorf("記録 = %q、ほしいのは 止戻止", got)
		}
	})
	t.Run("P2", func(t *testing.T) {
		if got, _ := play(t, broken, silent, ok, ok); got != "止戻" {
			t.Errorf("記録 = %q、ほしいのは 止戻", got)
		}
	})
	// 1 つの相手がずっと答えなくても、ほかの 2 つは 1 分ごとに声をかけられ、記録も別々に出る。
	t.Run("A1", func(t *testing.T) {
		log := testlog.Capture(t)
		var fast, slow atomic.Int32
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			p := New(
				Target{Down: "遅い", Up: "遅い戻", Every: testEvery, Check: func(c context.Context) error { slow.Add(1); <-c.Done(); return c.Err() }},
				Target{Down: "速い", Up: "速い戻", Every: testEvery, Check: func(context.Context) error {
					if n := fast.Add(1); n == 2 {
						return errBroken
					}
					return nil
				}},
			)
			p.First(ctx)
			go p.Run(ctx)
			time.Sleep(12*testEvery + time.Second)
			cancel()
			synctest.Wait()
		})
		if fast.Load() != 13 || slow.Load() != 12 {
			t.Errorf("声かけ = 速い %d 回・遅い %d 回、ほしいのは 13 回・12 回", fast.Load(), slow.Load())
		}
		for _, w := range []struct {
			level slog.Level
			msg   string
			n     int
		}{{slog.LevelError, "遅い", 1}, {slog.LevelError, "速い", 1}, {slog.LevelInfo, "速い戻", 1}} {
			if n := len(log.Find(w.level, w.msg)); n != w.n {
				t.Errorf("「%s」= %d 件、ほしいのは %d\n%s", w.msg, n, w.n, log.Dump())
			}
		}
	})
}

// B7：次の声かけを待っている間に合図が来たら、すぐ終わる（次の 1 分を待たない）。記録も出ない。
func TestPatrolStopWhileWaiting(t *testing.T) {
	t.Run("B7", func(t *testing.T) {
		log := testlog.Capture(t)
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			p := New(Target{Down: testDown, Up: testUp, Every: testEvery, Check: func(context.Context) error { return nil }})
			p.First(ctx)
			begin := time.Now()
			time.AfterFunc(time.Second, cancel)
			p.Run(ctx)
			if d := time.Since(begin); d != time.Second {
				t.Errorf("終わるまで %v、ほしいのは 1s", d)
			}
		})
		if len(log.Records()) != 0 {
			t.Errorf("記録が出ました：\n%s", log.Dump())
		}
	})
}

// 止まった時の記録には、失敗の中身と添えるものが入り、戻った時の記録には、気づいた時刻が入る。
func TestPatrolRecord(t *testing.T) {
	log := testlog.Capture(t)
	n := 0
	p := New(Target{Down: testDown, Up: testUp, Check: func(context.Context) error {
		if n++; n == 1 {
			return errBroken
		}
		return nil
	}, Detail: func() []any { return []any{"conns_in_use", 3} }})
	p.First(t.Context())
	p.First(t.Context())
	down, up := log.Find(slog.LevelError, testDown), log.Find(slog.LevelInfo, testUp)
	if len(down) != 1 || down[0].Attrs["error"] != "故障" || down[0].Attrs["conns_in_use"] != "3" {
		t.Errorf("止まった記録 = %v", down)
	}
	if len(up) != 1 {
		t.Fatalf("戻った記録 = %v", up)
	}
	if _, err := time.Parse(time.RFC3339, up[0].Attrs["down_since"]); err != nil {
		t.Errorf("気づいた時刻を読めません：%v", up[0])
	}
}

// 起動の 1 回目だけ First を使い、2 回目からは Check を使う。
func TestPatrolFirstOnlyOnce(t *testing.T) {
	testlog.Capture(t)
	var order []string
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		p := New(Target{Every: testEvery,
			First: func(context.Context) error { order = append(order, "1 回目"); return nil },
			Check: func(context.Context) error {
				if order = append(order, "ふだん"); len(order) == 3 {
					cancel()
				}
				return nil
			}})
		p.First(ctx)
		p.Run(ctx)
	})
	if got := strings.Join(order, "・"); got != "1 回目・ふだん・ふだん" {
		t.Errorf("使った順 = %s", got)
	}
}

// P6：答え方と終わりの順番を混ぜてくり返し、毎回、決まりを確かめる。
// 記録は「止」から始まって交互に並び、終わりのあとに返った結果は何も足さない。
// 見回りは、人の呼び出しを受け取らない（表の「起きない」マスの前提）。部品が net/http や受け口を読み込まないことで守る。
func TestPatrolTakesNoRequests(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "patrol.go", nil, parser.ImportsOnly)
	if err != nil {
		t.Fatal(err)
	}
	for _, i := range file.Imports {
		if strings.Contains(i.Path.Value, "net/http") || strings.Contains(i.Path.Value, "/httpapi") {
			t.Errorf("見回りが %s を読み込んでいます", i.Path.Value)
		}
	}
}

func TestPatrolRandomOrder(t *testing.T) {
	t.Run("P6", func(t *testing.T) {
		alive := []answer{ok, broken, silent, panics}
		ending := []answer{leave, endFail, endOK}
		// 声かけのあと、次の声かけまでの間のどこかで合図が来る形（次の声かけの直前もふくむ）。
		between := func(a answer, d time.Duration) answer {
			return func(ctx context.Context, end func()) error { time.AfterFunc(d, end); return a(ctx, end) }
		}
		for seed := range uint64(300) {
			rnd := rand.New(rand.NewPCG(seed, 1))
			var answers []answer
			want, down := "", false
			for range rnd.IntN(12) {
				k := rnd.IntN(len(alive))
				answers = append(answers, alive[k])
				if fails := k != 0; fails != down {
					down = fails
					want += map[bool]string{true: "止", false: "戻"}[fails]
				}
			}
			if rnd.IntN(2) == 0 {
				answers = append(answers, ending[rnd.IntN(len(ending))])
			} else {
				d := time.Duration(1 + rnd.Int64N(int64(testEvery)-1))
				if fails := rnd.IntN(2) == 0; fails {
					answers = append(answers, between(broken, d))
					if !down {
						want += "止"
					}
				} else {
					answers = append(answers, between(ok, d))
					if down {
						want += "戻"
					}
				}
			}
			if got, _ := play(t, answers...); got != want {
				t.Fatalf("乱数の種 %d：記録 = %q、ほしいのは %q", seed, got, want)
			}
		}
	})
}
