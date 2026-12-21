package bench

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// 起こす側の行の名前（K5）。
const (
	rowSend      = "送信"
	rowJoin      = "入る"
	rowLeaveCh   = "出る"
	rowLeaveWS   = "やめる"
	rowReconnect = "つなぎ直し（閉じてから hello まで）"
	rowCount     = "知らせの数"
)

// s8Interval・s8Rounds は、S8 の回の間隔と数（Q-567）。
const (
	s8Interval = 10 * time.Second
	s8Rounds   = 3
)

// waveKind は、どの波を起こすか。
type waveKind int

const (
	waveMessage   waveKind = iota // S2
	waveList                      // S7
	waveReconnect                 // S8
)

// waveAction は、起こす側の操作 1 つを打ち、回の記録と行に数える。
type waveAction struct {
	watch *runWatch
	tally *Tally
	row   string
	ok    atomic.Int64
}

func newWaveAction(w *runWatch, row string, start time.Time) *waveAction {
	return &waveAction{watch: w, row: row, tally: NewTally(start, warmup, okStatuses...)}
}

// fire は、1 本打つ（期限は画面と同じ 20 秒）。成功なら true。
func (a *waveAction) fire(ctx context.Context, planned time.Time, f func(c context.Context) (int, error)) bool {
	a.watch.Begin(a.row)
	began := time.Now()
	rctx, cancel := context.WithTimeout(ctx, screenRequestWait)
	status, err := f(rctx)
	cancel()
	end := time.Now()
	a.watch.End(a.row, began, end, status, err, false)
	a.tally.Add(planned, end, status, err)
	ok := err == nil && (status == http.StatusOK || status == http.StatusCreated || status == http.StatusNoContent)
	if ok {
		a.ok.Add(1)
	}
	return ok
}

// waveLatest は、X1 の最初の読みの結果。
type waveLatest struct {
	start   PaneStart
	authors []int64 // 書いた人とメンション（重なりあり）
}

// readLatest は、大きいチャンネルの latest を 1 回読む（X1）。
func readLatest(ctx context.Context, env Env, tok string, ws, conv int64) (waveLatest, error) {
	rctx, cancel := context.WithTimeout(ctx, screenRequestWait)
	defer cancel()
	status, body, err := env.Client.Do(rctx, http.MethodGet, messagesPath(ws, conv), tok, nil, "")
	if err != nil || status != http.StatusOK {
		return waveLatest{}, fmt.Errorf("大きいチャンネルを読めません（status %d）: %v", status, err)
	}
	var r struct {
		Messages []struct {
			Seq  int64 `json:"seq"`
			User struct {
				ID int64 `json:"id"`
			} `json:"user"`
			Mentions []struct {
				ID int64 `json:"id"`
			} `json:"mentions"`
		} `json:"messages"`
		LastChange int64 `json:"last_change"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return waveLatest{}, fmt.Errorf("大きいチャンネルの返事の形が合いません: %w", err)
	}
	var out waveLatest
	var last int64
	for _, m := range r.Messages {
		last = max(last, m.Seq)
		out.authors = append(out.authors, m.User.ID)
		for _, x := range m.Mentions {
			out.authors = append(out.authors, x.ID)
		}
	}
	// 読めた番号＝最後のメッセージの seq、変わった番号＝last_change、seenAfter・seenChanges＝読めた番号（X1）。
	out.start = PaneStart{WorkspaceID: ws, ConversationID: conv, SyncedSeq: last, ChangeCursor: r.LastChange, SeenAfter: last, SeenChanges: last}
	return out, nil
}

// dmPartners は、種の DM の相手（人ごと）を DB で読む（X4）。
func dmPartners(ctx context.Context, env Env) (map[int64][]int64, error) {
	out := map[int64][]int64{}
	if len(env.Seed.DMs) == 0 || env.Pool == nil {
		return out, nil
	}
	rows, err := env.Pool.Query(ctx,
		`SELECT a.user_id, b.user_id FROM conversation_members a
		   JOIN conversation_members b ON b.conversation_id = a.conversation_id AND b.user_id <> a.user_id
		  WHERE a.conversation_id = ANY($1)`, env.Seed.DMs)
	if err != nil {
		return nil, fmt.Errorf("DM の相手を読めません: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var me, other int64
		if err := rows.Scan(&me, &other); err != nil {
			return nil, err
		}
		out[me] = append(out[me], other)
	}
	return out, rows.Err()
}

// rosterOf は、名簿のまねが覚えている人（X4：50 件の書いた人とメンション＋自分＋DM の相手。重なりを除いて小さい順）。
func rosterOf(self int64, authors, partners []int64) []int64 {
	seen := map[int64]bool{self: true}
	out := []int64{self}
	for _, id := range append(append([]int64(nil), authors...), partners...) {
		if id > 0 && !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// realWaveDeps は、本物の線と HTTP。
func realWaveDeps(env Env) waveDeps {
	return waveDeps{
		Dial: func(c context.Context, tok string, on func(WSEvent), closed func(error)) (s2Line, error) {
			w, err := env.Client.DialWS(c, tok, on)
			if err != nil {
				return nil, err
			}
			// 線が閉じたら 1 回知らせる（自分で閉じたときも。どちらかは ScreenLine が世代で見分ける）。
			go func() {
				<-w.done
				closed(w.CloseReason())
			}()
			return w, nil
		},
		Do: func(c context.Context, tok, method, path string, body any) (int, []byte, error) {
			if body == nil {
				return env.Client.Do(c, method, path, tok, nil, "")
			}
			return env.Client.JSON(c, method, path, tok, body)
		},
	}
}

// S2 は、メッセージの波：大きいチャンネルに 1 秒に 1 通。種の全員が tabs 本ずつ画面のまね全部を動かす
// （DB 設計書 7.4 の S2・7.7「画面のまね（L-70）」。K14 で未読だけの S2 から置きかえた）。
func S2(ctx context.Context, env Env, tabs int, duration time.Duration, jitterMs int) (Result, error) {
	return runWave(ctx, env, waveMessage, tabs, duration, jitterMs, realWaveDeps(env))
}

// S7 は、一覧の波：1 秒に 1 回、使い捨ての人が小さいパブリックチャンネルに入る→出る、別の使い捨ての人がワークスペースをやめる。
func S7(ctx context.Context, env Env, tabs int, duration time.Duration, jitterMs int) (Result, error) {
	return runWave(ctx, env, waveList, tabs, duration, jitterMs, realWaveDeps(env))
}

// S8 は、つなぎ直しの波：10 秒ごとに 3 回、道具が全部の線を閉じてつなぎ直す（Q-568）。
func S8(ctx context.Context, env Env, tabs int, duration time.Duration, jitterMs int) (Result, error) {
	return runWave(ctx, env, waveReconnect, tabs, duration, jitterMs, realWaveDeps(env))
}

// runWave は、S2・S7・S8 の共通の流れ（DB 設計書 7.7「L-70 つなぎ」の流れ 1〜5）。
func runWave(ctx context.Context, env Env, kind waveKind, tabs int, duration time.Duration, jitterMs int, d waveDeps) (Result, error) {
	if tabs <= 0 {
		return Result{}, errors.New("タブの数は 1 以上にしてください")
	}
	// 幅は、線をつなぐ前に確かめる（決まりは旗と同じ関数）。
	if err := CheckUnreadJitterMs(jitterMs); err != nil {
		return Result{}, err
	}
	if len(env.Seed.People) == 0 || len(env.Seed.Channels) < 2 {
		return Result{}, errors.New("種に人と、2 つ以上のチャンネルが要ります（-do seed でまき直す）")
	}
	names := map[waveKind]string{waveMessage: "S2 メッセージの波", waveList: "S7 一覧の波", waveReconnect: "S8 つなぎ直しの波"}
	name := fmt.Sprintf("%s（%d 人 × %d タブ）", names[kind], len(env.Seed.People), tabs)
	ws, conv := env.Seed.WorkspaceID, env.Seed.Channels[0]
	owner := env.Seed.People[0]
	ticks := int(duration / waveInterval)

	// 1. 用意（X1・X4）。S7 の使い捨ての人は、回の数ずつ、入る・出る用とやめる用（表 H の最後の行）。
	latest, err := readLatest(ctx, env, owner.Token, ws, conv)
	if err != nil {
		return Result{}, err
	}
	partners, err := dmPartners(ctx, env)
	if err != nil {
		return Result{}, err
	}
	var joiners, leavers []SeededPerson
	if kind == waveList {
		if joiners, err = extraPeople(ctx, env.Pool, ticks, ws, owner.ID); err != nil {
			return Result{}, err
		}
		if leavers, err = extraPeople(ctx, env.Pool, ticks, ws, owner.ID); err != nil {
			return Result{}, err
		}
	}
	setup := waveSetup{Start: latest.start, Tabs: tabs, JitterMs: jitterMs}
	for _, p := range env.Seed.People {
		setup.People = append(setup.People, wavePerson{Token: p.Token, Roster: rosterOf(p.ID, latest.authors, partners[p.ID])})
	}

	// 2. つないで、準備の落ち着きを待つ。DB の様子は準備から見る（準備で崩れたときにも残すため）。
	watch := newRunWatch(nil)
	act := watchActivity(ctx, env.Pool)
	logFrom := time.Now()
	wt, err := openWaveTabs(ctx, setup, watch, d)
	if err != nil {
		act.stop()
		return Result{}, err
	}
	defer wt.shutdown()
	if err := wt.ready(ctx, prepCap); err != nil {
		wt.finish(drainWait)
		stats := act.stop()
		return Result{
			Name: name + "（準備で崩れた）", Partial: true,
			Extra: map[string]any{"準備": err.Error(), "準備の失敗": watch.PrepFail(), "DB の様子": stats,
				"線の崩れた理由": wt.collapseReasons(), "サーバーの記録": serverLogCounts(env, logFrom, time.Now())},
		}, nil
	}

	// 3. 測る。起こす側は open-loop（打つ時刻は start から決める）。
	start := time.Now().Add(time.Second)
	wt.measure(start, warmup)
	locks := watchLocks(ctx, env.Pool)
	var actions []*waveAction
	var partial bool
	switch kind {
	case waveMessage:
		send := newWaveAction(watch, rowSend, start)
		actions = append(actions, send)
		partial = fireAll(ctx, Schedule(start, waveInterval, ticks), func(rctx context.Context, planned time.Time, i int) {
			send.fire(rctx, planned, func(c context.Context) (int, error) {
				st, _, err := env.Client.JSON(c, http.MethodPost, messagesPath(ws, conv), owner.Token,
					map[string]any{"body": "メッセージの波 " + strconv.Itoa(i), "client_key": newKey("s2")})
				return st, err
			})
		})
	case waveList:
		join, leaveCh, leaveWS := newWaveAction(watch, rowJoin, start), newWaveAction(watch, rowLeaveCh, start), newWaveAction(watch, rowLeaveWS, start)
		actions = append(actions, join, leaveCh, leaveWS)
		small := env.Seed.Channels[1]
		partial = fireAll(ctx, Schedule(start, waveInterval, ticks), func(rctx context.Context, planned time.Time, i int) {
			// 入る→出る→やめるを順に（Q-567）。入るに失敗しても出るは打つ（出るの失敗も数える）。
			// 速さの起点：入るは打つはずの時刻（open-loop）、出る・やめるは前の操作が終わった時刻（順に打つので、前の操作の時間を足さない）。
			j := joiners[i]
			join.fire(rctx, planned, func(c context.Context) (int, error) {
				st, _, err := env.Client.Do(c, http.MethodPost, convPath(ws, small, "/join"), j.Token, nil, "")
				return st, err
			})
			leaveCh.fire(rctx, time.Now(), func(c context.Context) (int, error) {
				st, _, err := env.Client.Do(c, http.MethodPost, convPath(ws, small, "/leave"), j.Token, nil, "")
				return st, err
			})
			l := leavers[i]
			leaveWS.fire(rctx, time.Now(), func(c context.Context) (int, error) {
				st, _, err := env.Client.JSON(c, http.MethodPost, fmt.Sprintf("/api/workspaces/%d/leave", ws), l.Token,
					map[string]any{"client_key": newKey("leave")})
				return st, err
			})
		})
	case waveReconnect:
		var rounds []time.Time
		for k := range s8Rounds {
			at := start.Add(warmup + time.Duration(k)*s8Interval)
			if at.Before(start.Add(duration)) {
				rounds = append(rounds, at)
			}
		}
		var reconnecting sync.WaitGroup
		partial = fireAll(ctx, rounds, func(context.Context, time.Time, int) {
			// 全部の線を同時に閉じる（古い線を閉じ終わるまで待つ線があるので、線ごとに別の流れで）。
			for _, l := range wt.lines {
				reconnecting.Go(l.Reconnect)
			}
		})
		// 閉じる流れが残ったまま片づけに入らないよう、ここで待つ（つなぎ直しそのものは線の待ちの中で続く）。
		reconnecting.Wait()
		// 最後の回のあとも、つなぎ直しが終わるまでは測りの中（回のあとの待ちは最大 1 秒）。
		if rest := start.Add(duration).Sub(time.Now()); rest > 0 {
			SleepWait(ctx, rest)
		}
	}

	// 4. 落ち着き → K9（落ち着きのあとは、起こした波の知らせが届き終わっている。ずれは崩れたと同じ扱いなので、
	// 片づけに入る前＝測るの段のうちに記録する）→ 片づけ。
	SleepWait(ctx, settle)
	check := map[string]any{}
	expect := func(typ string, want int) {
		bad := wt.expect(typ, want)
		check[typ] = fmt.Sprintf("期待 %d・ずれた線 %d", want, bad)
		if bad > 0 {
			watch.Fail(rowCount, typ+" の数が期待とずれた", time.Now())
		}
	}
	switch kind {
	case waveMessage:
		expect("message", int(actions[0].ok.Load()))
	case waveList:
		expect("channels", int(actions[0].ok.Load()+actions[1].ok.Load()))
		expect("members", int(actions[2].ok.Load()))
	case waveReconnect:
		expect("hello", s8RoundsIn(start, duration))
	}
	// サーバー発の resync（知らせる相手を調べられなかった印）は、1 つでもあれば目立たせる（K9）。
	if n := wt.seenMax("resync"); n > 0 {
		check["サーバー発の resync（線ごとの最大）"] = n
		watch.Fail(rowCount, "サーバー発の resync", time.Now())
	}
	lk := locks.stop()
	watch.Stop(time.Now())
	collapsedLines := wt.finish(drainWait)
	stats := act.stop()
	finished := time.Now()

	// 5. 結果。
	collapsed := watch.Collapsed()
	note := ""
	if collapsed {
		name += "（崩れた＝線を越えた）"
		note = "崩れた回なので、線とくらべない"
	}
	rows := wt.rows.Load()
	var lines []Line
	for _, r := range waveReadRows {
		n := note
		sum := rows.t[r].Summary()
		// その回で起きない行は「対象外」（K5。たとえば S2 のワークスペース・一覧・名簿は hello の温まりの分しか動かない）。
		if sum.OK == 0 && sum.Failed == 0 && sum.Untimed == 0 && len(sum.Others) == 0 {
			n = joinNote(n, "測る間に打たれなかった（対象外）")
		}
		lines = append(lines, Line{Name: r, Summary: sum, Note: n})
	}
	for _, a := range actions {
		lines = append(lines, Line{Name: a.row, Summary: a.tally.Summary(), Note: note})
	}
	if kind == waveReconnect {
		rt := NewTally(time.Time{}, 0, http.StatusOK)
		for _, l := range wt.lines {
			for _, d := range l.ReconnectTimes() {
				rt.Add(start, start.Add(d), http.StatusOK, nil)
			}
		}
		lines = append(lines, Line{Name: rowReconnect, Summary: rt.Summary(), Note: note})
	}
	var tl strings.Builder
	tl.WriteString("sec,row,started,ok,failed,max_in_flight,p95_ms\n")
	for _, s := range watch.Timeline() {
		fmt.Fprintf(&tl, "%d,%s,%d,%d,%d,%d,%.1f\n", s.Sec, s.Row, s.Started, s.OK, s.Failed, s.MaxInFlight, millis(s.P95))
	}
	return Result{
		Name:    name,
		Partial: partial,
		Lines:   lines,
		Locks:   &lk,
		Files:   map[string][]byte{"timeline.csv": []byte(tl.String())},
		Extra: map[string]any{
			"崩れた":      collapsed,
			"最初の失敗":    watch.First(),
			"失敗の文ごとの数": watch.Errors(),
			"聞き直しの目安（画面なら打っていた）": watch.ScreenRetries(start.Add(duration).Add(settle)),
			"DB の様子": stats,
			"サーバーの記録（WARN・ERROR）": serverLogCounts(env, logFrom, finished),
			"線の崩れた理由":             wt.collapseReasons(),
			"崩れた線の数":              collapsedLines,
			"打ち直しでやめた読み":          wt.restarts.Load(),
			"打ち切った読み":             wt.aborted.Load(),
			"打った HTTP（全タブ）":       wt.fetches(),
			"知らせの数の確かめ（K9）":       check,
			"/ws の線の数":            len(wt.lines),
		},
	}, nil
}

// s8RoundsIn は、-duration の中に入る S8 の回の数。
func s8RoundsIn(start time.Time, duration time.Duration) int {
	n := 0
	for k := range s8Rounds {
		if start.Add(warmup + time.Duration(k)*s8Interval).Before(start.Add(duration)) {
			n++
		}
	}
	return n
}

// convPath は、会話の下の道（/join・/leave など）。
func convPath(ws, conv int64, tail string) string {
	return fmt.Sprintf("/api/workspaces/%d/conversations/%d%s", ws, conv, tail)
}

// joinNote は、空でない注をつなぐ。
func joinNote(a, b string) string {
	if a == "" {
		return b
	}
	return a + "・" + b
}

// serverLogCounts は、子のサーバーの記録の WARN・ERROR の数（読めなければ、その理由）。
func serverLogCounts(env Env, from, to time.Time) any {
	if env.LogPath == "" {
		return "記録の場所が分かりません"
	}
	m, err := countServerLog(env.LogPath, from, to)
	if err != nil {
		return "読めませんでした: " + err.Error()
	}
	return m
}
