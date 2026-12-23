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

	"github.com/jackc/pgx/v5/pgxpool"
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

// s8Interval・s8RoundCount は、S8 の回の間隔と数（Q-567）。
const (
	s8Interval   = 10 * time.Second
	s8RoundCount = 3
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

func newWaveAction(w *runWatch, row string, start time.Time, warm time.Duration) *waveAction {
	return &waveAction{watch: w, row: row, tally: NewTally(start, warm, okStatuses...)}
}

// fire は、1 本打つ（期限は画面と同じ 20 秒）。速さは打つはずの時刻から。成功なら true。
func (a *waveAction) fire(ctx context.Context, planned time.Time, f func(c context.Context) (int, error)) bool {
	return a.fireSince(ctx, planned, planned, f)
}

// fireSince は、1 本打つ。数えるか（温まりの前は数えない）は window、速さは origin から（V10）。
func (a *waveAction) fireSince(ctx context.Context, window, origin time.Time, f func(c context.Context) (int, error)) bool {
	began := a.watch.Begin(a.row)
	rctx, cancel := context.WithTimeout(ctx, screenRequestWait)
	status, err := f(rctx)
	cancel()
	end := time.Now()
	a.watch.End(a.row, began, end, status, err, abortNone)
	a.tally.AddSince(window, origin, end, status, err)
	ok := err == nil && (status == http.StatusOK || status == http.StatusCreated || status == http.StatusNoContent)
	if ok {
		a.ok.Add(1)
	}
	return ok
}

// waveTiming は、回の時間の決まり（V17。0 の項目は既定＝本物の測りの値。テストは小さくする）。
type waveTiming struct {
	Warmup     time.Duration // 温まり（既定 5 秒）
	Settle     time.Duration // 落ち着き（既定 3 秒）
	Drain      time.Duration // 片づけの待ちの上限（既定 5 秒）
	PrepCap    time.Duration // 準備の落ち着き待ちの上限（既定 60 秒）
	S8Interval time.Duration // S8 の回の間隔（既定 10 秒）
	StartDelay time.Duration // 準備が終わってから start まで（既定 1 秒）
}

func (t waveTiming) withDefaults() waveTiming {
	def := func(v *time.Duration, d time.Duration) {
		if *v == 0 {
			*v = d
		}
	}
	def(&t.Warmup, warmup)
	def(&t.Settle, settle)
	def(&t.Drain, drainWait)
	def(&t.PrepCap, prepCap)
	def(&t.S8Interval, s8Interval)
	def(&t.StartDelay, time.Second)
	return t
}

// wavePlan は、DB を使う用意（prepareWave）の結果（V17）。本体（runWavePlan）は DB を見ない（Pool は DB の様子と鍵の見張りだけ）。
type wavePlan struct {
	WorkspaceID, ConversationID, SmallChannelID int64
	Owner                                       SeededPerson
	People                                      []SeededPerson
	Partners                                    map[int64][]int64
	Joiners, Leavers                            []SeededPerson
	Pool                                        *pgxpool.Pool // nil なら DB の様子と鍵を見ない
	LogPath                                     string
}

// waveLatest は、X1 の最初の読みの結果。
type waveLatest struct {
	start   PaneStart
	authors []int64 // 書いた人とメンション（重なりあり）
}

// readLatest は、大きいチャンネルの latest を 1 回読む（X1。起こす操作と同じく waveDeps.Do で打つ）。
func readLatest(ctx context.Context, d waveDeps, tok string, ws, conv int64) (waveLatest, error) {
	rctx, cancel := context.WithTimeout(ctx, screenRequestWait)
	defer cancel()
	status, body, err := d.Do(rctx, tok, http.MethodGet, messagesPath(ws, conv), nil)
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
	// 番号が 1 以上の人だけ（自分もふくめて同じ決まり。X4）。
	seen := map[int64]bool{}
	var out []int64
	for _, id := range append(append([]int64{self}, authors...), partners...) {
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

// checkWaveArgs は、DB や線にさわる前の確かめ（タブの数・ずらす幅）。
func checkWaveArgs(tabs, jitterMs int) error {
	if tabs <= 0 {
		return errors.New("タブの数は 1 以上にしてください")
	}
	// 幅は、線をつなぐ前に確かめる（決まりは旗と同じ関数）。
	return CheckUnreadJitterMs(jitterMs)
}

// runWave は、S2・S7・S8 の入り口：確かめ → DB を使う用意（prepareWave）→ 本体（runWavePlan）。
func runWave(ctx context.Context, env Env, kind waveKind, tabs int, duration time.Duration, jitterMs int, d waveDeps) (Result, error) {
	if err := checkWaveArgs(tabs, jitterMs); err != nil {
		return Result{}, err
	}
	p, err := prepareWave(ctx, env, kind, int(duration/waveInterval))
	if err != nil {
		return Result{}, err
	}
	return runWavePlan(ctx, p, kind, tabs, duration, jitterMs, d, waveTiming{})
}

// prepareWave は、DB を使う用意（流れ 1 のうち DB の分。X4・表 H の最後の行）：DM の相手と、S7 の使い捨ての人
// （回の数ずつ、入る・出る用とやめる用）。
func prepareWave(ctx context.Context, env Env, kind waveKind, ticks int) (wavePlan, error) {
	if len(env.Seed.People) == 0 || len(env.Seed.Channels) < 2 {
		return wavePlan{}, errors.New("種に人と、2 つ以上のチャンネルが要ります（-do seed でまき直す）")
	}
	owner := env.Seed.People[0]
	p := wavePlan{
		WorkspaceID: env.Seed.WorkspaceID, ConversationID: env.Seed.Channels[0], SmallChannelID: env.Seed.Channels[1],
		Owner: owner, People: env.Seed.People, Pool: env.Pool, LogPath: env.LogPath,
	}
	var err error
	if p.Partners, err = dmPartners(ctx, env); err != nil {
		return wavePlan{}, err
	}
	if kind == waveList {
		if p.Joiners, err = extraPeople(ctx, env.Pool, ticks, p.WorkspaceID, owner.ID); err != nil {
			return wavePlan{}, err
		}
		if p.Leavers, err = extraPeople(ctx, env.Pool, ticks, p.WorkspaceID, owner.ID); err != nil {
			return wavePlan{}, err
		}
	}
	return p, nil
}

// runWavePlan は、S2・S7・S8 の共通の本体（DB 設計書 7.7「L-70 つなぎ」の流れ 1〜5 と「L-70 レビューの直し」）。
// HTTP と線は d、時間は tm で差しかえられる（V17）。
func runWavePlan(ctx context.Context, p wavePlan, kind waveKind, tabs int, duration time.Duration, jitterMs int, d waveDeps, tm waveTiming) (Result, error) {
	if err := checkWaveArgs(tabs, jitterMs); err != nil {
		return Result{}, err
	}
	if len(p.People) == 0 {
		return Result{}, errors.New("種に人がいません（-do seed でまき直す）")
	}
	tm = tm.withDefaults()
	names := map[waveKind]string{waveMessage: "S2 メッセージの波", waveList: "S7 一覧の波", waveReconnect: "S8 つなぎ直しの波"}
	name := fmt.Sprintf("%s（%d 人 × %d タブ）", names[kind], len(p.People), tabs)
	ws, conv := p.WorkspaceID, p.ConversationID
	ticks := int(duration / waveInterval)
	if kind == waveList && (len(p.Joiners) < ticks || len(p.Leavers) < ticks) {
		return Result{}, fmt.Errorf("S7 の使い捨ての人が足りません（回の数 %d・入る人 %d・やめる人 %d）", ticks, len(p.Joiners), len(p.Leavers))
	}

	// 1. 用意（X1・X4）。
	latest, err := readLatest(ctx, d, p.Owner.Token, ws, conv)
	if err != nil {
		return Result{}, err
	}
	setup := waveSetup{Start: latest.start, Tabs: tabs, JitterMs: jitterMs}
	for _, person := range p.People {
		setup.People = append(setup.People, wavePerson{Token: person.Token, Roster: rosterOf(person.ID, latest.authors, p.Partners[person.ID])})
	}

	// 2. つないで、準備の落ち着きを待つ。DB の様子は準備から見る（準備で崩れたときにも残すため）。
	watch := newRunWatch(nil)
	act := watchActivity(ctx, p.Pool)
	logFrom := time.Now()
	wt, err := openWaveTabs(ctx, setup, watch, d)
	if err != nil {
		act.stop()
		return Result{}, err
	}
	defer wt.shutdown()
	if err := wt.ready(ctx, tm.PrepCap); err != nil {
		wt.finish(tm.Drain)
		stats := act.stop()
		// Ctrl+C（ctx 切れ）は「準備で崩れた」と分ける（V6）。
		suffix := "（準備で崩れた）"
		if ctx.Err() != nil {
			suffix = "（途中で止めた・準備の途中）"
		}
		return Result{
			Name: name + suffix, Partial: true,
			Extra: map[string]any{"準備": err.Error(), "準備の失敗": watch.PrepFail(), "DB の様子": stats,
				"線の崩れた理由": wt.collapseReasons(), "サーバーの記録": serverLogCounts(p.LogPath, logFrom, time.Now())},
		}, nil
	}

	// 3. 測る。起こす側は open-loop（打つ時刻は start から決める）。
	start := time.Now().Add(tm.StartDelay)
	wt.measure(start, tm.Warmup)
	var locks *lockWatch
	if p.Pool != nil {
		locks = watchLocks(ctx, p.Pool)
	}
	var actions []*waveAction
	var partial bool
	var leaveJoined atomic.Int64
	switch kind {
	case waveMessage:
		send := newWaveAction(watch, rowSend, start, tm.Warmup)
		actions = append(actions, send)
		partial = fireAll(ctx, Schedule(start, waveInterval, ticks), func(rctx context.Context, planned time.Time, i int) {
			send.fire(rctx, planned, func(c context.Context) (int, error) {
				st, _, err := d.Do(c, p.Owner.Token, http.MethodPost, messagesPath(ws, conv),
					map[string]any{"body": "メッセージの波 " + strconv.Itoa(i), "client_key": newKey("s2")})
				return st, err
			})
		})
	case waveList:
		join := newWaveAction(watch, rowJoin, start, tm.Warmup)
		leaveCh := newWaveAction(watch, rowLeaveCh, start, tm.Warmup)
		leaveWS := newWaveAction(watch, rowLeaveWS, start, tm.Warmup)
		actions = append(actions, join, leaveCh, leaveWS)
		small := p.SmallChannelID
		partial = fireAll(ctx, Schedule(start, waveInterval, ticks), func(rctx context.Context, planned time.Time, i int) {
			// 入る→出る→やめるを順に（Q-567）。入るに失敗しても出るは打つ（出るの失敗も数える）。
			// 数えるか（温まりの前か）は 3 つともその回の打つはずの時刻で決め、速さの起点は、入るは打つはずの時刻、
			// 出る・やめるは前の操作が終わった時刻（順に打つので、前の操作の時間を足さない。V10）。
			j := p.Joiners[i]
			joined := join.fire(rctx, planned, func(c context.Context) (int, error) {
				st, _, err := d.Do(c, j.Token, http.MethodPost, convPath(ws, small, "/join"), nil)
				return st, err
			})
			left := leaveCh.fireSince(rctx, planned, time.Now(), func(c context.Context) (int, error) {
				st, _, err := d.Do(c, j.Token, http.MethodPost, convPath(ws, small, "/leave"), nil)
				return st, err
			})
			// 入っていないチャンネルから出ると本人だけに知らせる（F15）ので、期待の数は入れたあとに出た分だけ（V11）。
			if joined && left {
				leaveJoined.Add(1)
			}
			l := p.Leavers[i]
			leaveWS.fireSince(rctx, planned, time.Now(), func(c context.Context) (int, error) {
				st, _, err := d.Do(c, l.Token, http.MethodPost, fmt.Sprintf("/api/workspaces/%d/leave", ws),
					map[string]any{"client_key": newKey("leave")})
				return st, err
			})
		})
	case waveReconnect:
		var reconnecting sync.WaitGroup
		partial = fireAll(ctx, s8Rounds(start, duration, tm), func(context.Context, time.Time, int) {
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
	// 片づけに入る前＝測るの段のうちに記録する）→ 片づけ。途中で止めた回は K9 の期待の式を見ない（V6）。
	SleepWait(ctx, tm.Settle)
	stoppedEarly := partial || ctx.Err() != nil
	check := map[string]any{}
	expect := func(typ string, want int) {
		bad := wt.expect(typ, want)
		check[typ] = fmt.Sprintf("期待 %d・ずれた線 %d", want, bad)
		if bad > 0 {
			watch.Fail(rowCount, typ+" の数が期待とずれた", time.Now())
		}
	}
	switch {
	case stoppedEarly:
		check["期待の式"] = "途中で止めたので見ない"
	case kind == waveMessage:
		expect("message", int(actions[0].ok.Load()))
	case kind == waveList:
		expect("channels", int(actions[0].ok.Load()+leaveJoined.Load()))
		expect("members", int(actions[2].ok.Load()))
	case kind == waveReconnect:
		expect("hello", s8RoundsIn(start, duration, tm))
	}
	// サーバー発の resync（知らせる相手を調べられなかった印）は、1 つでもあれば目立たせる（K9）。
	if n := wt.seenMax("resync"); n > 0 {
		check["サーバー発の resync（線ごとの最大）"] = n
		watch.Fail(rowCount, "サーバー発の resync", time.Now())
	}
	// read・message_changed などの数と、捨てた知らせの数は、期待の式を置かず数だけ出す（K9・V8）。
	seen := wt.seen()
	dropped := wt.droppedTotal()
	var lk LockStats
	if locks != nil {
		lk = locks.stop()
	}
	watch.Stop()
	collapsedLines := wt.finish(tm.Drain)
	stats := act.stop()
	finished := time.Now()

	// 5. 結果。
	collapsed := watch.Collapsed()
	note := ""
	if collapsed {
		name += "（崩れた＝線を越えた）"
		note = "崩れた回なので、線とくらべない"
	}
	if stoppedEarly {
		name += "（途中で止めた）"
	}
	if watch.Late() {
		// 測るの始まりに間に合わなかった回（Q-576）。区切りをずらしたので、始まりの近くの失敗は準備に回っている。
		name += "（始まりに間に合わなかった）"
		note = joinNote(note, "測るの始まりに間に合わなかった回なので、線とくらべない")
	}
	rows := wt.rows.Load()
	measured := watch.MeasuredStarts()
	cut := watch.CutInMeasure()
	var lines []Line
	for _, r := range waveReadRows {
		n := note
		// その回で起きない行は「対象外」（K5）。決めるのは測るの段に打ち始めた数（V5：全部やめた・打ち切った行は打たれている）。
		if measured[r] == 0 {
			n = joinNote(n, "測る間に打たれなかった（対象外）")
		}
		if k := cut[r]; k > 0 {
			n = joinNote(n, fmt.Sprintf("測る間に打って片づけで打ち切った %d 本は速さに入っていない", k))
		}
		lines = append(lines, Line{Name: r, Summary: rows.t[r].Summary(), Note: n})
	}
	for _, a := range actions {
		lines = append(lines, Line{Name: a.row, Summary: a.tally.Summary(), Note: note})
	}
	if kind == waveReconnect {
		rt := NewTally(time.Time{}, 0, http.StatusOK)
		for _, l := range wt.lines {
			for _, dur := range l.ReconnectTimes() {
				rt.Add(start, start.Add(dur), http.StatusOK, nil)
			}
		}
		lines = append(lines, Line{Name: rowReconnect, Summary: rt.Summary(), Note: note})
	}
	measuredHTTP := 0
	for _, v := range measured {
		measuredHTTP += v
	}
	res := Result{
		Name:    name,
		Partial: stoppedEarly,
		Lines:   lines,
		Files:   map[string][]byte{"timeline.csv": timelineCSV(watch.Timeline())},
		Extra: map[string]any{
			"崩れた":      collapsed,
			"最初の失敗":    watch.First(),
			"準備の失敗":    watch.PrepFail(),
			"失敗の文ごとの数": watch.Errors(),
			"聞き直しの目安（画面なら打っていた）": watch.ScreenRetries(start.Add(duration).Add(tm.Settle)),
			"DB の様子": stats,
			"サーバーの記録（WARN・ERROR）":                     serverLogCounts(p.LogPath, logFrom, finished),
			"線の崩れた理由":                                 wt.collapseReasons(),
			"崩れた線の数（片づけもふくむ）":                         collapsedLines,
			"打ち直しでやめた読み（準備・片づけもふくむ）":                  wt.restarts.Load(),
			"打ち切った読み（準備・片づけもふくむ）":                     wt.aborted.Load(),
			"測る間に打って片づけで打ち切った読み（速さに入っていない）":           cut,
			"タブが打った HTTP（準備・片づけもふくむ）":                 wt.fetches(),
			"測る間に打った HTTP（全部の行）":                      measuredHTTP,
			"知らせの数の確かめ（K9）":                           check,
			"知らせの数（測る間・線ごとの最小）":                       seen,
			"捨てた知らせ（測る間・全部の線の合計）":                     dropped,
			"速さの内訳（ミリ秒。待ち＝知らせから打ち始めまで・答え＝打ち始めから返事まで）": rows.splitText(),
			"/ws の線の数": len(wt.lines),
		},
	}
	if locks != nil {
		res.Locks = &lk
	}
	return res, nil
}

// timelineCSV は、1 秒ごとの様子の CSV（頭の行つき）。
func timelineCSV(tl []WatchSecond) []byte {
	var b strings.Builder
	b.WriteString("sec,row,started,ok,failed,max_in_flight,p95_ms\n")
	for _, s := range tl {
		fmt.Fprintf(&b, "%d,%s,%d,%d,%d,%d,%.1f\n", s.Sec, s.Row, s.Started, s.OK, s.Failed, s.MaxInFlight, millis(s.P95))
	}
	return []byte(b.String())
}

// s8Rounds は、S8 の回の時刻（start＋温まりから、間隔ごとに最大 s8RoundCount 回。-duration の中に入る回だけ）。
func s8Rounds(start time.Time, duration time.Duration, tm waveTiming) []time.Time {
	tm = tm.withDefaults()
	var out []time.Time
	for k := range s8RoundCount {
		at := start.Add(tm.Warmup + time.Duration(k)*tm.S8Interval)
		if at.Before(start.Add(duration)) {
			out = append(out, at)
		}
	}
	return out
}

// s8RoundsIn は、-duration の中に入る S8 の回の数。
func s8RoundsIn(start time.Time, duration time.Duration, tm waveTiming) int {
	return len(s8Rounds(start, duration, tm))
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
func serverLogCounts(path string, from, to time.Time) any {
	if path == "" {
		return "記録の場所が分かりません"
	}
	m, err := countServerLog(path, from, to)
	if err != nil {
		return "読めませんでした: " + err.Error()
	}
	return m
}
