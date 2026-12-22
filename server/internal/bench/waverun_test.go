package bench

// 確かめる決まり：DB 設計書 7.7「L-70 つなぎ」の「S2・S7・S8 の流れ（共通は runWave）」の 1〜5 と、「L-70 レビューの直し」の
// V5・V6・V8・V9・V10・V11・V17（runWavePlan を偽の waveDeps と小さい waveTiming で動かす）。
//
//   - X1 最初の読み（latest の返事から PaneStart）・rosterOf（自分・重なり・id>0・小さい順）
//   - S2 の送信の回数と K9 の message・S7 の回ごとの順（入る→出る→やめる）と V11 の期待・V10 の起点
//   - S8 の回の数（s8RoundsIn）と hello（回の数＋1）
//   - 対象外の決め方（V5）・崩れた回の名前と Note・準備で崩れた／途中で止めた（V6）
//   - timeline.csv の頭の行と形・Extra に V3・V8・V9 の項目があること・Errors の数字が # になること
//
// 本物の時間を使う（runWavePlan の準備の落ち着き待ち quietFor は 1.5 秒の決まりで、時計を差しかえない）。waveTiming は小さくし、
// 合否は数・順番・名前で決める（かかった長さでは決めない）。見切りは testwait だけ。テストは t.Parallel で重ねて動かす。
// 偽の線が hello を届けるときの短い遅れ・偽の HTTP の遅れは、本物の時間（testwait の許しの表に理由つきで足した）。
//
// 【仮の置き方（設計書に決まりがない所。報告の「決まっていない所」）】
//   - waveKind の名前は waveMessage（S2）・waveList（S7）・waveReconnect（S8）。
//   - 1 つの回の People は、先頭がオーナー（Owner と同じ人）。
//   - 起こした操作の行の名前は、「送信」「入る」「出る」「やめる」を含む（既読の送信は「既読」を含むので除く）。
//   - timeline.csv の列は、Sec・Row・Started・OK・Failed・MaxInFlight・P95 の順（WatchSecond の項目の順）と仮に置き、
//     頭の行（見出し）と、どの行も見出しと同じ数の列、であることだけを見る。
//   - 送信は POST …/messages（既読は …/read）。latest は …/messages に after・changed_after がない GET。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

const (
	wrKindS2 = waveMessage
	wrKindS7 = waveList
	wrKindS8 = waveReconnect
)

// ---- 偽のサーバー（HTTP と線） ----

type wrCall struct {
	token, method, path string
	body                []byte
	kind                string // wtKind の種類（latest・send・join・leave・quit も足す）
}

type wrLine struct {
	srv      *wrServer
	token    string
	on       func(WSEvent)
	closedCb func(error)
	closed   atomic.Bool
	// deliverMu は、知らせを 1 本ずつ順に渡すための鍵（本物の線の読み手と同じ）。
	deliverMu sync.Mutex
}

// deliver は、知らせを 1 つ、順に渡す（同じ線に同時に渡さない）。
func (l *wrLine) deliver(ev WSEvent) {
	l.deliverMu.Lock()
	defer l.deliverMu.Unlock()
	l.on(ev)
}

func (l *wrLine) Closed() bool { return l.closed.Load() }
func (l *wrLine) Close() {
	if l.closed.Swap(true) {
		return
	}
	// 本物の WS は、閉じると closed(err) が別の流れで呼ばれる（道具が自分で閉じても。N9）。
	go l.closedCb(errors.New("自分で閉じた（偽）"))
}

type wrServer struct {
	t    *testing.T
	plan wavePlan

	mu       sync.Mutex
	bcMu     sync.Mutex // broadcast を 1 本の順にする鍵
	lines    []*wrLine
	calls    []wrCall
	opN      map[string]int  // 入る・出る用の人ごとの呼び出しの数
	joined   map[string]bool // 入ったままか
	dials    atomic.Int64
	serverNo atomic.Int64 // 送信ごとに進むサーバーの番号（latest の最後の番号の次から）

	isJoiner, isLeaver map[string]bool

	// 差しかえる所
	noHello    func(token string) bool                                                                 // true なら、その人の線に hello を届けない
	dropEvent  func(token string, ev WSEvent) bool                                                     // true なら、その線にその知らせを届けない
	override   func(c context.Context, call wrCall) (handled bool, status int, body string, err error) // 返事を置きかえる
	dialErr    func(n int, token string) error
	extraPings bool // 送信のたびに ping も全員へ届ける（V8：捨てた知らせの数）
}

const (
	wrWS    = int64(7)
	wrConv  = int64(9)
	wrSmall = int64(31)
	// latest の返事：最後のメッセージの番号 7・変わった番号 5。
	wrLastSeq    = int64(7)
	wrLastChange = int64(5)
)

var wrOwnerID = int64(101)

// wrPlan は、n 人の種の人（先頭がオーナー）と、S7 のための使い捨ての人 rounds 人ずつを持つ plan。
func wrPlan(n, rounds int) wavePlan {
	p := wavePlan{WorkspaceID: wrWS, ConversationID: wrConv, SmallChannelID: wrSmall,
		Partners: map[int64][]int64{101: {150, 103, -2}}}
	for i := 0; i < n; i++ {
		id := wrOwnerID + int64(i)
		p.People = append(p.People, SeededPerson{ID: id, LoginID: fmt.Sprintf("u%d", id), Token: fmt.Sprintf("t%d", id)})
	}
	p.Owner = p.People[0]
	for i := 0; i < rounds; i++ {
		p.Joiners = append(p.Joiners, SeededPerson{ID: int64(500 + i), Token: fmt.Sprintf("j%d", i)})
		p.Leavers = append(p.Leavers, SeededPerson{ID: int64(600 + i), Token: fmt.Sprintf("l%d", i)})
	}
	return p
}

func wrNewServer(t *testing.T, p wavePlan) *wrServer {
	s := &wrServer{t: t, plan: p, opN: map[string]int{}, joined: map[string]bool{}, isJoiner: map[string]bool{}, isLeaver: map[string]bool{}}
	s.serverNo.Store(wrLastSeq)
	for _, j := range p.Joiners {
		s.isJoiner[j.Token] = true
	}
	for _, l := range p.Leavers {
		s.isLeaver[l.Token] = true
	}
	return s
}

func (s *wrServer) deps() waveDeps {
	return waveDeps{
		Dial: s.dial,
		Do:   s.do,
		// つなぎ直しの待ち（0.5〜1 秒）はすぐ終わらせる。hello・無音の待ち（20・25 秒）は鳴らさない。
		AfterFunc: func(d time.Duration, f func()) func() bool {
			if d < 5*sec {
				go f()
			}
			return func() bool { return true }
		},
	}
}

func (s *wrServer) dial(_ context.Context, token string, on func(WSEvent), closed func(error)) (s2Line, error) {
	n := int(s.dials.Add(1))
	if s.dialErr != nil {
		if err := s.dialErr(n, token); err != nil {
			return nil, err
		}
	}
	l := &wrLine{srv: s, token: token, on: on, closedCb: closed}
	s.mu.Lock()
	s.lines = append(s.lines, l)
	s.mu.Unlock()
	if s.noHello == nil || !s.noHello(token) {
		// Dial が返ったあとに hello を届ける（本物は、つないだあとにサーバーが送る）。
		time.AfterFunc(10*ms, func() { l.deliver(WSEvent{Type: "hello"}) })
	}
	return l, nil
}

// broadcast は、全員の（閉じていない）線へ知らせを届ける。
func (s *wrServer) broadcast(ev WSEvent) {
	// 本物のハブは知らせを 1 本の順で出すので、重なった 2 つの送り（n と n+1）が線ごとに逆の順で届かないようにする（再レビュー 2 回目の指摘 4）。
	s.bcMu.Lock()
	defer s.bcMu.Unlock()
	s.mu.Lock()
	ls := append([]*wrLine(nil), s.lines...)
	s.mu.Unlock()
	for _, l := range ls {
		if l.closed.Load() {
			continue
		}
		if s.dropEvent != nil && s.dropEvent(l.token, ev) {
			continue
		}
		// 本物の線は 1 本の読み手が順に渡すので、線ごとに順に渡す（別の goroutine にすると届く順が入れかわる。指摘 4）。
		l.deliver(ev)
	}
}

func (s *wrServer) kindOf(token, method, path string) string {
	k := wtKind(method, path)
	switch {
	case k != "?":
		return k
	case method == "GET" && strings.Contains(path, "/messages"):
		return "latest"
	case method == "POST" && strings.Contains(path, "/messages"):
		return "send"
	}
	return "?"
}

func (s *wrServer) do(c context.Context, token, method, path string, body any) (int, []byte, error) {
	var b []byte
	if body != nil {
		b, _ = json.Marshal(body)
	}
	// 本物の net/http は、取り消し済みの ctx ではすぐエラー（止めた理由を包む）を返す（再レビューの指摘 4）。
	if c.Err() != nil {
		return 0, nil, fmt.Errorf("読み: %w", context.Cause(c))
	}
	call := wrCall{token: token, method: method, path: path, body: b, kind: s.kindOf(token, method, path)}
	if s.isJoiner[token] || s.isLeaver[token] {
		call.kind = "op"
	}
	s.mu.Lock()
	s.calls = append(s.calls, call)
	s.mu.Unlock()
	if s.override != nil {
		if h, st, rb, err := s.override(c, call); h {
			return st, []byte(rb), err
		}
	}
	seq := s.serverNo.Load()
	switch call.kind {
	case "latest":
		// 会話の最新 50 件（ここでは 2 件）。書いた人 102（2 回）・0・-4・200、メンション 103・300・0。
		return 200, []byte(fmt.Sprintf(`{"messages":[`+
			`{"seq":6,"change_seq":2,"user":{"id":102},"mentions":[{"id":103},{"id":300},{"id":0}]},`+
			`{"seq":%d,"change_seq":%d,"user":{"id":102},"mentions":[]},`+
			`{"seq":5,"change_seq":1,"user":{"id":0},"mentions":[]},`+
			`{"seq":4,"change_seq":1,"user":{"id":-4},"mentions":[]},`+
			`{"seq":3,"change_seq":1,"user":{"id":200},"mentions":[]}`+
			`],"has_older":true,"has_newer":false,"last_change":%d,"last_seq":%d}`, wrLastSeq, wrLastChange, wrLastChange, wrLastSeq)), nil
	case "after":
		return 200, []byte(fmt.Sprintf(`{"messages":[],"has_older":false,"has_newer":false,"last_change":%d,"last_seq":%d}`, wrLastChange, seq)), nil
	case "changes":
		return 200, []byte(fmt.Sprintf(`{"messages":[],"has_more":false,"last_change":%d,"last_seq":%d}`, wrLastChange, seq)), nil
	case "unread":
		return 200, []byte(`{"workspaces":[]}`), nil
	case "list":
		return 200, []byte(`{"workspaces":[]}`), nil
	case "workspace":
		return 200, []byte(`{}`), nil
	case "profiles":
		return 200, []byte(`{"profiles":[]}`), nil
	case "read":
		return 200, []byte(`{"read_seq":0}`), nil
	case "send":
		n := s.serverNo.Add(1)
		s.broadcast(WSEvent{Type: "message", WorkspaceID: wrWS, ConversationID: wrConv, Seq: n})
		if s.extraPings {
			s.broadcast(WSEvent{Type: "ping"})
		}
		return 201, []byte(fmt.Sprintf(`{"id":%d,"seq":%d}`, n, n)), nil
	case "op":
		s.mu.Lock()
		s.opN[token]++
		n := s.opN[token]
		var ev *WSEvent
		switch {
		case s.isLeaver[token]: // やめる：members が全員へ
			ev = &WSEvent{Type: "members", WorkspaceID: wrWS}
		case n%2 == 1: // 入る：channels が全員へ
			s.joined[token] = true
			ev = &WSEvent{Type: "channels", WorkspaceID: wrWS}
		default: // 出る：入っていたときだけ全員へ（入っていないチャンネルから出ると本人だけに知らせる）
			if s.joined[token] {
				ev = &WSEvent{Type: "channels", WorkspaceID: wrWS}
			}
			s.joined[token] = false
		}
		s.mu.Unlock()
		if ev != nil {
			s.broadcast(*ev)
		}
		return 200, []byte(`{}`), nil
	}
	return 404, nil, nil
}

func (s *wrServer) allCalls() []wrCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]wrCall(nil), s.calls...)
}

func (s *wrServer) callsOf(kind string) []wrCall {
	var out []wrCall
	for _, c := range s.allCalls() {
		if c.kind == kind {
			out = append(out, c)
		}
	}
	return out
}

// ---- 動かす ----

// wrTiming は、小さい waveTiming（本物の時間。合否には使わない）。
func wrTiming(prepCap time.Duration) waveTiming {
	return waveTiming{
		Warmup:     300 * ms,
		Settle:     300 * ms,
		Drain:      1 * sec,
		PrepCap:    prepCap,
		S8Interval: 600 * ms,
		StartDelay: 100 * ms,
	}
}

// wrRunCtx は、runWavePlan を動かす。
func wrRunCtx(ctx context.Context, srv *wrServer, kind waveKind, tabs int, duration, prepCap time.Duration) (Result, error) {
	return runWavePlan(ctx, srv.plan, kind, tabs, duration, 0, srv.deps(), wrTiming(prepCap))
}

func wrRun(t *testing.T, srv *wrServer, kind waveKind, tabs int, duration time.Duration) Result {
	t.Helper()
	res, err := wrRunCtx(testwait.Context(t), srv, kind, tabs, duration, 20*sec)
	if err != nil {
		t.Fatalf("runWavePlan がエラー: %v", err)
	}
	return res
}

// ---- 結果の見方 ----

func wrFindLine(res Result, name string) *Line {
	for i := range res.Lines {
		if res.Lines[i].Name == name {
			return &res.Lines[i]
		}
	}
	for i := range res.Lines {
		if strings.Contains(res.Lines[i].Name, name) {
			return &res.Lines[i]
		}
	}
	return nil
}

// wrOpLine は、起こした操作の行（「既読」を含む行は除く）。
func wrOpLine(res Result, part string) *Line {
	for i := range res.Lines {
		n := res.Lines[i].Name
		if strings.Contains(n, part) && !strings.Contains(n, "既読") {
			return &res.Lines[i]
		}
	}
	return nil
}

func wrText(res Result) string {
	var sb strings.Builder
	sb.WriteString(res.Name + "\n")
	for _, l := range res.Lines {
		sb.WriteString(l.Name + "：" + l.Note + "\n")
	}
	for k, v := range res.Extra {
		sb.WriteString(fmt.Sprintf("%s = %v\n", k, v))
	}
	return sb.String()
}

func wrExtra(res Result, keyPart string) (any, bool) {
	for k, v := range res.Extra {
		if strings.Contains(k, keyPart) {
			return v, true
		}
	}
	return nil, false
}

func wrExtraInt(v any) (int, bool) {
	switch x := v.(type) {
	case int:
		return x, true
	case int64:
		return int(x), true
	case float64:
		return int(x), true
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(x))
		return n, err == nil
	}
	return 0, false
}

func wrCollapsed(res Result) bool { return strings.Contains(res.Name, "崩れた") }

// wrIDs は、名簿の読み（…/profiles?ids=1,2,3）の ids。
func wrIDs(path string) []int64 {
	i := strings.Index(path, "ids=")
	if i < 0 {
		return nil
	}
	raw, err := url.QueryUnescape(path[i+4:])
	if err != nil {
		return nil
	}
	var out []int64
	for _, p := range strings.Split(raw, ",") {
		if n, err := strconv.ParseInt(strings.TrimSpace(p), 10, 64); err == nil {
			out = append(out, n)
		}
	}
	return out
}

// =============== rosterOf（X4）：自分・重なり・id>0・小さい順 ===============

func TestRosterOf_SelfDuplicatesPositiveSorted(t *testing.T) {
	cases := []struct {
		name                     string
		self                     int64
		authors, partners, wants []int64
	}{
		{"自分・書いた人・DM の相手が小さい順で 1 度ずつ", 5, []int64{9, 2, 9}, []int64{7, 2}, []int64{2, 5, 7, 9}},
		{"自分が書いた人にもいても 1 度", 5, []int64{5, 3}, nil, []int64{3, 5}},
		{"0 と負の番号は入れない", 5, []int64{0, -3, 4}, []int64{-1, 0}, []int64{4, 5}},
		{"空でも自分は入る", 8, nil, nil, []int64{8}},
		{"自分が 0 以下なら入れない", 0, []int64{2}, nil, []int64{2}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := rosterOf(c.self, c.authors, c.partners)
			if fmt.Sprint(got) != fmt.Sprint(c.wants) {
				t.Errorf("rosterOf = %v（%v のはず）", got, c.wants)
			}
		})
	}
	// 呼び出し側の並びを書きかえない。
	a := []int64{9, 2}
	_ = rosterOf(1, a, nil)
	if a[0] != 9 || a[1] != 2 {
		t.Errorf("rosterOf が渡した並びを書きかえた: %v", a)
	}
}

// =============== s8RoundsIn ===============

// 仮：設計書は「-duration の中に入る回の数」とだけ書く。回は最大 3 回・間隔は tm.S8Interval（0 は 10 秒）。
func TestS8RoundsIn_CountsRoundsInsideDuration(t *testing.T) {
	start := at(1_000 * rwMs)
	def := waveTiming{} // 0 の項目は既定（回の間隔 10 秒）
	if got := s8RoundsIn(start, 120*sec, def); got != 3 {
		t.Errorf("120 秒・既定の間隔（10 秒）で %d 回（3 回のはず）", got)
	}
	if got := s8RoundsIn(start, 0, def); got != 0 {
		t.Errorf("0 秒で %d 回（0 回のはず）", got)
	}
	small := wrTiming(sec)
	if got := s8RoundsIn(start, 5*sec, small); got != 3 {
		t.Errorf("5 秒・間隔 0.6 秒で %d 回（上限の 3 回のはず）", got)
	}
	// 長くするほど、回は減らない。
	prev := 0
	for _, d := range []time.Duration{0, 200 * ms, 700 * ms, 1300 * ms, 2 * sec, 30 * sec} {
		n := s8RoundsIn(start, d, small)
		if n < prev || n > 3 {
			t.Errorf("-duration %v で %d 回（前は %d 回。減らない・3 以下のはず）", d, n, prev)
		}
		prev = n
	}
}

// =============== S2：最初の読み・名簿・送信・K9・結果の形 ===============

func TestWaveRun_S2_Normal(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(3, 0))
	srv.extraPings = true
	res := wrRun(t, srv, wrKindS2, 2, 2*sec)

	// 流れ 1・X1：latest は種の最初の人（オーナー）が 1 回だけ読む。
	latest := srv.callsOf("latest")
	if len(latest) != 1 || latest[0].token != srv.plan.Owner.Token {
		t.Fatalf("latest の読み：オーナー（%s）の 1 回のはずが %d 回 %+v", srv.plan.Owner.Token, len(latest), latest)
	}
	if !strings.Contains(latest[0].path, fmt.Sprintf("/%d/", wrConv)) {
		t.Errorf("latest の道に会話の番号 %d がない: %s", wrConv, latest[0].path)
	}
	// PaneStart：読めた番号＝最後のメッセージの seq（7）・変わった番号＝last_change（5）。会話の列の読みはそこから続ける。
	afters, changes := srv.callsOf("after"), srv.callsOf("changes")
	if len(afters) == 0 || len(changes) == 0 {
		t.Fatalf("会話の列の読み（after %d・changes %d）が打たれていない", len(afters), len(changes))
	}
	for _, c := range afters {
		if !strings.Contains(c.path, fmt.Sprintf("after=%d", wrLastSeq)) && !strings.Contains(c.path, "after=") {
			t.Errorf("after の読みに after= がない: %s", c.path)
		}
	}
	first := afters[0]
	if !strings.Contains(first.path, fmt.Sprintf("after=%d", wrLastSeq)) {
		t.Errorf("最初の after の読みが読めた番号 %d から続いていない（latest の返事から作る）: %s", wrLastSeq, first.path)
	}
	for _, c := range changes {
		if !strings.Contains(c.path, fmt.Sprintf("changed_after=%d", wrLastChange)) {
			t.Errorf("changes の読みが変わった番号 %d から続いていない: %s", wrLastChange, c.path)
		}
	}
	// 名簿：人ごとに、自分・書いた人・メンション・DM の相手を、重なりなし・正の番号だけ・小さい順で。
	want := map[string][]int64{
		"t101": {101, 102, 103, 150, 200, 300},
		"t102": {102, 103, 200, 300},
		"t103": {102, 103, 200, 300},
	}
	profiles := srv.callsOf("profiles")
	seen := map[string]int{}
	for _, c := range profiles {
		seen[c.token]++
		if got := wrIDs(c.path); fmt.Sprint(got) != fmt.Sprint(want[c.token]) {
			t.Errorf("%s の名簿の読みの ids = %v（%v のはず）", c.token, got, want[c.token])
		}
	}
	for tok := range want {
		if seen[tok] < 2 { // 1 人 2 タブ
			t.Errorf("%s の名簿の読みが %d 回（2 タブ分の 2 回以上のはず）", tok, seen[tok])
		}
	}

	// S2 の送信：1 秒に 1 通で 2 通（-duration が 2 秒）。送るのはオーナーだけ。
	sends := srv.callsOf("send")
	if len(sends) != 2 {
		t.Fatalf("送信 %d 回（2 回のはず）", len(sends))
	}
	for _, c := range sends {
		if c.token != srv.plan.Owner.Token {
			t.Errorf("オーナー以外（%s）が送った", c.token)
		}
	}
	// K9：各タブが測る間に message を 2 つ受けた → ずれなし・崩れていない。
	if wrCollapsed(res) || res.Partial {
		t.Fatalf("うまくいった回が崩れた・途中で止めた扱い: %q（Partial %v）\n%s", res.Name, res.Partial, wrText(res))
	}
	if !strings.Contains(res.Name, "S2") {
		t.Errorf("名前に S2 がない: %q", res.Name)
	}
	// 仮：打つはずの時刻は start から 1 秒おき。1 通目は温まり（0.3 秒）の中なので速さに数えず、2 通目だけが成功 1（V10：温まりは打つはずの時刻で決める）。
	if ln := wrOpLine(res, "送信"); ln == nil || ln.Summary.OK != 1 {
		t.Errorf("起こした操作（送信）の行：成功 1 のはずが %+v（行: %v）", ln, wrLineNames(res))
	}

	// V5：S2 でワークスペース・一覧・名簿は、測る間は動かない → 対象外。未読・会話の列は対象外ではない。
	for _, n := range []string{"ワークスペース", "ワークスペース一覧", "名簿"} {
		if ln := wrFindLine(res, n); ln == nil || !strings.Contains(ln.Note, "対象外") {
			t.Errorf("行 %s は「対象外」のはず: %+v", n, ln)
		}
	}
	for _, n := range []string{"未読（知らせ起点）", "会話の列"} {
		if ln := wrFindLine(res, n); ln == nil || strings.Contains(ln.Note, "対象外") || ln.Summary.OK < 1 {
			t.Errorf("行 %s は測っている（対象外でなく成功 1 以上）はず: %+v", n, ln)
		}
	}

	// V8：知らせの数・捨てた知らせ（ping の数）が出る。
	if v, ok := res.Extra["知らせの数（測る間・線ごとの最小）"]; !ok || !strings.Contains(fmt.Sprint(v), "message") {
		t.Errorf("Extra「知らせの数（測る間・線ごとの最小）」がない・message がない: %v", v)
	}
	if v, ok := res.Extra["捨てた知らせ（測る間・全部の線の合計）"]; !ok || !strings.Contains(fmt.Sprint(v), "ping") {
		t.Errorf("Extra「捨てた知らせ（測る間・全部の線の合計）」がない・ping がない: %v", v)
	}
	// V9：タブが打った HTTP（準備・片づけもふくむ）は名簿のページもふくむ。測る間に打った HTTP（全部の行）は 1 以上。
	if v, ok := res.Extra["タブが打った HTTP（準備・片づけもふくむ）"]; !ok {
		t.Errorf("Extra「タブが打った HTTP（準備・片づけもふくむ）」がない")
	} else if n, isNum := wrExtraInt(v); isNum && n < len(profiles) {
		t.Errorf("タブが打った HTTP %d が、名簿の読み %d 本より少ない（名簿のページもふくめる＝V9）", n, len(profiles))
	}
	if v, ok := res.Extra["測る間に打った HTTP（全部の行）"]; !ok {
		t.Errorf("Extra「測る間に打った HTTP（全部の行）」がない")
	} else if n, isNum := wrExtraInt(v); isNum && n < 1 {
		t.Errorf("測る間に打った HTTP が %d", n)
	}
	if _, ok := res.Extra["測る間に打って片づけで打ち切った読み（速さに入っていない）"]; !ok {
		t.Errorf("Extra「測る間に打って片づけで打ち切った読み（速さに入っていない）」がない（V3）")
	}

	// timeline.csv：頭の行（見出し）と、どの行も見出しと同じ列の数。行の名前と数字が入っている。
	csv, ok := res.Files["timeline.csv"]
	if !ok {
		t.Fatalf("Files に timeline.csv がない: %v", wrFileNames(res))
	}
	lines := strings.Split(strings.TrimRight(string(csv), "\r\n"), "\n")
	if len(lines) < 2 {
		t.Fatalf("timeline.csv が見出しだけ・空: %q", csv)
	}
	head := strings.Split(strings.TrimSpace(lines[0]), ",")
	if len(head) < 6 {
		t.Errorf("見出しが %d 列（6 列以上のはず）: %q", len(head), lines[0])
	}
	if _, err := strconv.Atoi(head[0]); err == nil {
		t.Errorf("頭の行が見出しでなく数字: %q", lines[0])
	}
	for i, l := range lines[1:] {
		if cols := strings.Split(strings.TrimSpace(l), ","); len(cols) != len(head) {
			t.Errorf("%d 行目の列が %d（見出しは %d）: %q", i+2, len(cols), len(head), l)
		}
	}
	if !strings.Contains(string(csv), "未読") {
		t.Errorf("timeline.csv に行の名前（未読）がない")
	}
}

func wrLineNames(res Result) []string {
	var out []string
	for _, l := range res.Lines {
		out = append(out, l.Name)
	}
	return out
}

func wrFileNames(res Result) []string {
	var out []string
	for k := range res.Files {
		out = append(out, k)
	}
	return out
}

// K9：知らせの数がずれたタブが 1 つでもあれば、崩れた（名前に「（崩れた＝線を越えた）」・どの行の Note にも「線とくらべない」）。
func TestWaveRun_S2_K9MismatchCollapses(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(3, 0))
	srv.dropEvent = func(token string, ev WSEvent) bool { return token == "t102" && ev.Type == "message" } // 1 人の線にだけ届かない
	res := wrRun(t, srv, wrKindS2, 1, 2*sec)
	if !strings.Contains(res.Name, "（崩れた＝線を越えた）") {
		t.Fatalf("知らせの数がずれたのに崩れた扱いでない: %q\n%s", res.Name, wrText(res))
	}
	for _, l := range res.Lines {
		if !strings.Contains(l.Note, "線とくらべない") {
			t.Errorf("行 %q の Note に「線とくらべない」がない: %q", l.Name, l.Note)
		}
	}
	if !strings.Contains(wrText(res), "知らせの数") {
		t.Errorf("ずれた知らせの数が結果に出ていない")
	}
}

// 線が測る間にサーバーに閉じられたら、崩れた。
func TestWaveRun_S2_ServerClosedLineCollapses(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	var once sync.Once
	srv.override = func(c context.Context, call wrCall) (bool, int, string, error) {
		if call.kind == "send" {
			once.Do(func() { // 最初の送信のとき、1 本の線をサーバー側が閉じる
				srv.mu.Lock()
				l := srv.lines[len(srv.lines)-1]
				srv.mu.Unlock()
				l.closed.Store(true)
				go l.closedCb(errors.New("サーバーに閉じられた（偽）"))
			})
		}
		return false, 0, "", nil
	}
	res := wrRun(t, srv, wrKindS2, 1, 2*sec)
	if !strings.Contains(res.Name, "（崩れた＝線を越えた）") {
		t.Fatalf("閉じられた線があるのに崩れた扱いでない: %q", res.Name)
	}
}

// =============== V5：全部やめた・打ち切った行は「対象外」と出ない ===============

func TestWaveRun_V5_AllCutRowIsNotOutOfScope(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	var sends atomic.Int64
	var sent atomic.Bool
	srv.override = func(c context.Context, call wrCall) (bool, int, string, error) {
		switch call.kind {
		case "send":
			if sends.Add(1) >= 2 { // 2 通目から（1 通目は温まりの中）
				sent.Store(true)
			}
		case "unread":
			if sent.Load() { // 2 通目のあとの未読の読みは返事が来ない（片づけで打ち切られる）
				<-c.Done()
				return true, 0, "", fmt.Errorf("読み: %w", context.Cause(c))
			}
		}
		return false, 0, "", nil
	}
	res := wrRun(t, srv, wrKindS2, 1, 2*sec)
	ln := wrFindLine(res, "未読（知らせ起点）")
	if ln == nil {
		t.Fatalf("未読の行がない: %v", wrLineNames(res))
	}
	if strings.Contains(ln.Note, "対象外") {
		t.Errorf("測るの段に打った読みが全部打ち切られた行が「対象外」と出た（V5）: %q", ln.Note)
	}
	if v, ok := res.Extra["測る間に打って片づけで打ち切った読み（速さに入っていない）"]; !ok || !strings.Contains(fmt.Sprint(v), "未読") {
		t.Errorf("打ち切った読み（未読）が Extra に出ない: %v", v)
	}
	// 打ち切りは失敗ではない：崩れた扱いにならない（K10・V3）。
	if wrCollapsed(res) {
		t.Errorf("打ち切りだけで崩れた扱いになった: %q", res.Name)
	}
}

// =============== V6：Ctrl+C の回 ===============

// 準備の途中で止めた：名前は「（途中で止めた・準備の途中）」で Partial。「準備で崩れた」ではない。
func TestWaveRun_V6_CancelDuringPrepIsNotPrepCollapse(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	ctx, cancel := context.WithCancel(testwait.Context(t))
	defer cancel()
	srv.override = func(c context.Context, call wrCall) (bool, int, string, error) {
		if call.kind == "unread" { // hello のあとの準備の読み
			cancel()
		}
		return false, 0, "", nil
	}
	res, err := wrRunCtx(ctx, srv, wrKindS2, 1, 2*sec, 20*sec)
	if err != nil {
		t.Logf("runWavePlan のエラー（仮：エラーを返してもよい）: %v", err)
	}
	if !strings.Contains(res.Name, "途中で止めた・準備の途中") || !res.Partial {
		t.Errorf("名前 %q・Partial %v（「途中で止めた・準備の途中」と Partial のはず）", res.Name, res.Partial)
	}
	if strings.Contains(res.Name, "準備で崩れた") || strings.Contains(res.Name, "崩れた＝線を越えた") {
		t.Errorf("Ctrl+C を崩れた・準備で崩れたと書いた: %q", res.Name)
	}
}

// 測る途中で止めた：名前は「（途中で止めた）」で Partial。K9 の期待の式は見ない（「知らせの数」の失敗を出さない）。崩れたにしない。
func TestWaveRun_V6_CancelDuringMeasure(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	ctx, cancel := context.WithCancel(testwait.Context(t))
	defer cancel()
	var sends atomic.Int64
	srv.override = func(c context.Context, call wrCall) (bool, int, string, error) {
		if call.kind == "send" && sends.Add(1) == 2 {
			cancel() // 2 通目を送るとき（測る途中）に Ctrl+C
		}
		return false, 0, "", nil
	}
	res, err := wrRunCtx(ctx, srv, wrKindS2, 1, 5*sec, 20*sec)
	if err != nil {
		t.Logf("runWavePlan のエラー（仮：エラーを返してもよい）: %v", err)
	}
	if !strings.Contains(res.Name, "（途中で止めた）") || !res.Partial {
		t.Errorf("名前 %q・Partial %v（「（途中で止めた）」と Partial のはず）\n%s", res.Name, res.Partial, wrText(res))
	}
	if wrCollapsed(res) {
		t.Errorf("Ctrl+C を崩れたと書いた（打ち切りは失敗ではない）: %q", res.Name)
	}
	if strings.Contains(wrText(res), "知らせの数・") {
		t.Errorf("途中で止めたのに K9 の期待の式を見て、知らせの数の失敗を出した:\n%s", wrText(res))
	}
}

// 準備で崩れた（hello が来ない線）：名前に「準備で崩れた」。速さの行は出さない（成功の数を持つ行がない）。
func TestWaveRun_PrepCollapse_NoHello(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	srv.noHello = func(token string) bool { return token == "t102" }
	res, err := wrRunCtx(testwait.Context(t), srv, wrKindS2, 1, 2*sec, 1*sec) // 準備の上限 1 秒
	if err != nil {
		t.Logf("runWavePlan のエラー（仮：エラーを返してもよい）: %v", err)
	}
	if !strings.Contains(res.Name, "準備で崩れた") {
		t.Fatalf("hello が来ない線があるのに「準備で崩れた」でない: %q", res.Name)
	}
	for _, l := range res.Lines {
		if l.Summary.OK != 0 || l.Summary.Failed != 0 || len(l.Summary.Others) != 0 {
			t.Errorf("準備で崩れた回なのに、行 %q に速さ・失敗の数がある: %+v", l.Name, l.Summary)
		}
	}
	if len(srv.callsOf("send")) != 0 {
		t.Errorf("準備で崩れたのに、波を起こした（送信 %d 回）", len(srv.callsOf("send")))
	}
}

// つなげない線（Dial の失敗）：準備で崩れた。作った線は片づけて戻る。
func TestWaveRun_PrepCollapse_DialFails(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	srv.dialErr = func(n int, token string) error {
		if n == 2 {
			return errors.New("つなげない（偽）")
		}
		return nil
	}
	res, err := wrRunCtx(testwait.Context(t), srv, wrKindS2, 1, 2*sec, 5*sec)
	// 仮：つなぐのに失敗したときは、エラーを返す（P-dial1・P-dialN）か、「準備で崩れた」と書いた結果を返す。どちらでもよい。
	if err == nil && !strings.Contains(res.Name, "準備で崩れた") {
		t.Errorf("Dial が失敗したのに、エラーも「準備で崩れた」もない: %q", res.Name)
	}
	if len(srv.callsOf("send")) != 0 {
		t.Errorf("準備で崩れたのに、波を起こした")
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	for _, l := range srv.lines {
		if !l.closed.Load() {
			t.Errorf("作った線 %s が片づけられていない", l.token)
		}
	}
}

// =============== S7：回ごとの順・V11・V10 ===============

// 1 秒に 1 回「入る→出る→やめる」を順に。使い捨ての人は回ごとに別（入る・出る用と、やめる用）。
func TestWaveRun_S7_RoundOrder(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 2))
	res := wrRun(t, srv, wrKindS7, 1, 2*sec)
	var order []string
	for _, c := range srv.callsOf("op") {
		order = append(order, c.token)
	}
	if want := "[j0 j0 l0 j1 j1 l1]"; fmt.Sprint(order) != want {
		t.Fatalf("操作の順 %v（%s のはず：入る→出る→やめる を回ごとに）", order, want)
	}
	// 入る・出る・やめるは、順に何の知らせが全員へ出るか（channels・channels・members）が K9 で合う。
	if wrCollapsed(res) {
		t.Fatalf("うまくいった S7 が崩れた: %q\n%s", res.Name, wrText(res))
	}
	// V5：S7 では会話の列・名簿は測る間に動かない → 対象外。ワークスペース・一覧・未読は測る。
	for _, n := range []string{"会話の列", "名簿"} {
		if ln := wrFindLine(res, n); ln == nil || !strings.Contains(ln.Note, "対象外") {
			t.Errorf("S7 の行 %s は「対象外」のはず: %+v", n, ln)
		}
	}
	for _, n := range []string{"ワークスペース", "ワークスペース一覧", "未読（知らせ起点）"} {
		if ln := wrFindLine(res, n); ln == nil || strings.Contains(ln.Note, "対象外") || ln.Summary.OK < 1 {
			t.Errorf("S7 の行 %s は測っている（成功 1 以上）はず: %+v", n, ln)
		}
	}
	// 仮：1 回目の回は温まりの中（打つはずの時刻 0）なので速さに数えず、2 回目だけが成功 1（V10）。
	for _, p := range []string{"入る", "出る", "やめる"} {
		if ln := wrOpLine(res, p); ln == nil || ln.Summary.OK != 1 {
			t.Errorf("起こした操作（%s）の行：成功 1 のはずが %+v（行: %v）", p, ln, wrLineNames(res))
		}
	}
	// K9：各タブが受けた channels は 4（入る 2＋出る 2）・members は 2。
	if v, ok := res.Extra["知らせの数（測る間・線ごとの最小）"]; !ok || !strings.Contains(fmt.Sprint(v), "channels") || !strings.Contains(fmt.Sprint(v), "members") {
		t.Errorf("Extra「知らせの数」に channels・members がない: %v", v)
	}
}

// V11：入るに失敗したら、そのあとの出る（入っていないチャンネルから出る＝全員には知らせない）は channels の期待に入れない。
// 期待がずれて「知らせの数」の失敗を出さない。
func TestWaveRun_V11_FailedJoinDoesNotExpectLeaveChannels(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 2))
	srv.override = func(c context.Context, call wrCall) (bool, int, string, error) {
		if call.token == "j1" && srv.opNCount("j1") == 0 { // 2 回目の回（測るの段）の入るだけ失敗
			srv.mu.Lock()
			srv.opN["j1"]++ // 数だけ進める（偶数番目＝出る）。入っていない扱い
			srv.mu.Unlock()
			return true, 500, "", nil
		}
		return false, 0, "", nil
	}
	res := wrRun(t, srv, wrKindS7, 1, 2*sec)
	if !wrCollapsed(res) {
		t.Errorf("入るの 500 が失敗に数えられていない（崩れた扱いのはず）: %q", res.Name)
	}
	// 失敗した入るは「status 500」。期待のずれ（知らせの数）の失敗は出ない。
	if strings.Contains(wrText(res), "知らせの数・") {
		t.Errorf("入るに失敗した回の出るを channels の期待に入れ、知らせの数がずれたことにした（V11）:\n%s", wrText(res))
	}
	if v, ok := res.Extra["最初の失敗"]; ok && !strings.Contains(fmt.Sprint(v), "500") {
		t.Errorf("最初の失敗が入るの 500 でない: %v", v)
	}
}

func (s *wrServer) opNCount(token string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.opN[token]
}

// V10：速さの起点は「前の操作が終わった時刻」。入る（遅い）のあとの出るは、入るの遅れを含めない。
func TestWaveRun_V10_OriginIsPreviousOperationDone(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 2))
	srv.override = func(c context.Context, call wrCall) (bool, int, string, error) {
		if call.token == "j1" && srv.opNCount("j1") == 0 {
			time.Sleep(400 * ms) // 2 回目の回（測るの段）の入るだけが遅い（本物の時間。合否は「出るの速さが入るの遅れを含まない」だけ）
		}
		return false, 0, "", nil
	}
	res := wrRun(t, srv, wrKindS7, 1, 2*sec)
	in, out := wrOpLine(res, "入る"), wrOpLine(res, "出る")
	if in == nil || out == nil {
		t.Fatalf("入る・出るの行がない: %v", wrLineNames(res))
	}
	if in.Summary.Max < 300*ms {
		t.Errorf("入るの最大 %v（遅れ 400ms を含むはず）", in.Summary.Max)
	}
	if out.Summary.Max >= 300*ms {
		t.Errorf("出るの最大 %v：前の操作（入る）の遅れを含んでいる（起点は前の操作が終わった時刻のはず＝V10）", out.Summary.Max)
	}
}

// =============== S8：回の数と hello ===============

func TestWaveRun_S8_RoundsAndHello(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	const tabs = 2
	const duration = 2 * sec
	res := wrRun(t, srv, wrKindS8, tabs, duration)
	rounds := s8RoundsIn(time.Now(), duration, wrTiming(20*sec))
	if rounds < 1 {
		t.Fatalf("前提：-duration %v の中に入る S8 の回が 0", duration)
	}
	// 全部の線（人 × タブ）が、最初の 1 回＋回の数だけつなぐ（hello は回の数＋1）。
	lines := 2 * tabs
	if got, want := int(srv.dials.Load()), lines*(rounds+1); got != want {
		t.Errorf("Dial %d 回（%d 本 ×（回 %d ＋ 最初の 1）= %d のはず）", got, lines, rounds, want)
	}
	if wrCollapsed(res) || res.Partial {
		t.Fatalf("うまくいった S8 が崩れた: %q\n%s", res.Name, wrText(res))
	}
	// つなぎ直しの行（閉じてから hello まで）が数えられている。
	var rl *Line
	for i := range res.Lines {
		if strings.Contains(res.Lines[i].Name, "つなぎ直し") {
			rl = &res.Lines[i]
		}
	}
	if rl == nil || rl.Summary.OK < rounds {
		t.Errorf("つなぎ直しの行：成功 %d 以上のはずが %+v（行: %v）", rounds, rl, wrLineNames(res))
	}
	// hello で全部の部品が読み直す：S2・S7 で「対象外」の名簿・ワークスペース・一覧も測る行になる。
	for _, n := range []string{"ワークスペース", "ワークスペース一覧", "名簿", "会話の列", "未読（知らせ起点）"} {
		if ln := wrFindLine(res, n); ln == nil || strings.Contains(ln.Note, "対象外") {
			t.Errorf("S8 の行 %s は測っている（対象外でない）はず: %+v", n, ln)
		}
	}
}

// =============== Errors：数字が # になる ===============

func TestWaveRun_ErrorsDigitsAreHash(t *testing.T) {
	t.Parallel()
	srv := wrNewServer(t, wrPlan(2, 0))
	var sends atomic.Int64
	var sent atomic.Bool
	srv.override = func(c context.Context, call wrCall) (bool, int, string, error) {
		switch call.kind {
		case "send":
			if sends.Add(1) >= 2 { // 2 通目から（1 通目は温まりの中）
				sent.Store(true)
			}
		case "unread":
			if sent.Load() {
				return true, 0, "", errors.New("request 4821 failed after 77 ms")
			}
		}
		return false, 0, "", nil
	}
	res := wrRun(t, srv, wrKindS2, 1, 2*sec)
	txt := wrText(res)
	if !strings.Contains(txt, "request #") {
		t.Errorf("エラーの文の数字が # になっていない（結果に「request #」がない）:\n%s", txt)
	}
	// 数字のままの文は、エラーの数え（Errors）には出ない。最初の失敗（生の文）には出てよい。
	if v, ok := wrExtra(res, "エラー"); ok && strings.Contains(fmt.Sprint(v), "4821") {
		t.Errorf("エラーの数えに数字がそのまま残った: %v", v)
	}
	if !wrCollapsed(res) {
		t.Errorf("読みの失敗があるのに崩れた扱いでない: %q", res.Name)
	}
}
