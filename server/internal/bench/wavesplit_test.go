package bench

// 確かめる決まり：DB 設計書 7.7「待ちと答えに分ける（L-88・Q-592）」。
//   - 速さに入った読み（知らせの時刻があり、期待した返事）だけを、待ち（知らせ → 打ち始め）と答え（打ち始め → 返事）にも数える
//   - 待ち＋答え＝その読みの速さ。数は行の「成功」と同じ
//   - 知らせの時刻がない・期待しない返事・つながらない・止める合図・温まりの前は、内訳にも入れない

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"
)

// newSplitTabs は、数える所だけを持つ waveTabs（線も HTTP も使わない）。
func newSplitTabs(start time.Time, warm time.Duration) *waveTabs {
	wt := &waveTabs{watch: newRunWatch(nil), tabCtx: context.Background()}
	wt.rows.Store(newWaveRows(start, warm))
	return wt
}

func TestWaveSplit_CountsSameReadsAsRow(t *testing.T) {
	start := time.Now()
	const warm = 5 * time.Second
	since := start.Add(10 * time.Second)
	began := since.Add(150 * time.Millisecond)
	end := began.Add(70 * time.Millisecond)
	boom := errors.New("つながらない")
	for _, c := range []struct {
		name   string
		since  time.Time
		status int
		err    error
		want   int
	}{
		{"成功", since, http.StatusOK, nil, 1},
		{"知らせの時刻がない", time.Time{}, http.StatusOK, nil, 0},
		{"期待しない返事", since, http.StatusTooManyRequests, nil, 0},
		{"つながらない", since, 0, boom, 0},
		{"温まりの前の知らせ", start.Add(time.Second), http.StatusOK, nil, 0},
	} {
		for _, latest := range []bool{false, true} {
			wt := newSplitTabs(start, warm)
			if latest {
				wt.tallyLatest(rowWorkspace, context.Background(), true, c.since, began, end, c.status, c.err)
			} else {
				wt.tally(rowWorkspace, context.Background(), c.since, began, end, c.status, c.err)
			}
			rows := wt.rows.Load()
			total, wait, answer := rows.t[rowWorkspace].Summary(), rows.wait[rowWorkspace].Summary(), rows.answer[rowWorkspace].Summary()
			if total.OK != c.want || wait.OK != c.want || answer.OK != c.want {
				t.Errorf("%s（打ち直す形 %v）: 行 %d・待ち %d・答え %d（どれも %d のはず）", c.name, latest, total.OK, wait.OK, answer.OK, c.want)
				continue
			}
			if c.want == 1 && (wait.Max != 150*time.Millisecond || answer.Max != 70*time.Millisecond || wait.Max+answer.Max != total.Max) {
				t.Errorf("%s（打ち直す形 %v）: 待ち %v＋答え %v が、速さ %v に合わない", c.name, latest, wait.Max, answer.Max, total.Max)
			}
		}
	}
}

// 止める合図で切れた読みと、打ち直されて数えない読みと、片づけに入ってから打ち始めた読みは、内訳にも入れない。
func TestWaveSplit_StoppedAndRestartedAreNotCounted(t *testing.T) {
	start := time.Now()
	since, began, end := start.Add(time.Second), start.Add(2*time.Second), start.Add(3*time.Second)

	stopped := newSplitTabs(start, 0)
	c, cancel := context.WithCancel(context.Background())
	cancel()
	stopped.tabCtx = c
	stopped.tally(rowList, c, since, began, end, 0, context.Canceled)

	restarted := newSplitTabs(start, 0)
	restarted.tallyLatest(rowList, context.Background(), false, since, began, end, http.StatusOK, nil)

	// 片づけの始まりより 1 秒あとに打ち始めて、成功した読み（2 つの形とも）。
	after := newSplitTabs(start, 0)
	stopAt := after.watch.Stop()
	after.tally(rowList, context.Background(), since, stopAt.Add(time.Second), stopAt.Add(2*time.Second), http.StatusOK, nil)
	after.tallyLatest(rowList, context.Background(), true, since, stopAt.Add(time.Second), stopAt.Add(2*time.Second), http.StatusOK, nil)

	for name, wt := range map[string]*waveTabs{"止める合図": stopped, "打ち直し": restarted, "片づけ": after} {
		r := wt.rows.Load()
		if n := r.wait[rowList].Summary().OK + r.answer[rowList].Summary().OK; n != 0 {
			t.Errorf("%s: 内訳に %d 件入った", name, n)
		}
	}
}

func TestWaveSplit_TextSkipsEmptyRows(t *testing.T) {
	start := time.Now()
	wt := newSplitTabs(start, 0)
	since := start.Add(time.Second)
	wt.tally(rowPane, context.Background(), since, since.Add(40*time.Millisecond), since.Add(100*time.Millisecond), http.StatusOK, nil)
	got := wt.rows.Load().splitText()
	want := "待ち 50% 40.0・95% 40.0／答え 50% 60.0・95% 60.0"
	if len(got) != 1 || got[rowPane] != want {
		t.Errorf("内訳 = %v（%q だけのはず）", got, want)
	}
	if n := len(discardRows().splitText()); n != 0 {
		t.Errorf("何も数えていない入れ物の内訳が %d 行ある", n)
	}
}
