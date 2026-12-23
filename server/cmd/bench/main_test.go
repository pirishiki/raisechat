package main

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/bench"
)

// good は、通るはずの指定（既定の値と同じ）。
func good() options {
	return options{
		dbURL: "postgres://raisechat:raisechat-local@127.0.0.1:5435/raisechat_bench?sslmode=disable", redisURL: "redis://127.0.0.1:6381/0",
		do: "seed,s1,s2,s3,s4", scale: "normal", senders: "1,10,50", tabs: "3", wsCounts: "50,200,600",
		conns: 10, procs: 1, reacts: 10, delay: 0, duration: 30 * time.Second, hold: 30 * time.Second,
		listen: "127.0.0.1:8095",
	}
}

// TestValidate_Accepts は、正しい指定が通ること（前は通った書き方を断らない）。
func TestValidate_Accepts(t *testing.T) {
	cases := map[string]func(*options){
		"既定":          func(*options) {},
		"空白つきの手順":     func(o *options) { o.do = "s1, s2" },
		"手順 1 つ":      func(o *options) { o.do = "seed" },
		"返信とリアクションの回": func(o *options) { o.do = "s5,s6" },
		"max":         func(o *options) { o.scale = "max" },
		"遅れあり":        func(o *options) { o.delay = 5 * time.Millisecond },
		"送る人 100":     func(o *options) { o.senders = "1,10,50,100" },
		"空白つきの数":      func(o *options) { o.tabs = " 3 " },
		// 表 H・Q-572：s7・s8 は 1 つだけなら通る。s2・s7・s8 を測らないなら -tabs 1 つで通る。
		"一覧の波":            func(o *options) { o.do = "seed,s7" },
		"つなぎ直しの波":         func(o *options) { o.do = "s8,s1" },
		"波なしでタブ 1":        func(o *options) { o.do = "s1"; o.tabs = "1" },
		"長さが下限ちょうどより長い":   func(o *options) { o.duration = 8*time.Second + time.Millisecond },
		"-only が当たる":      func(o *options) { o.only = "login" },
		"待ち受けが localhost": func(o *options) { o.listen = "localhost:8095" },
		// 表 3：旗 -jitter（0 か 2〜1000 の整数 ms。0 でずらさない。既定は 200）
		"ずらし 0（ずらさない）": func(o *options) { o.jitter = 0 },
		"ずらし 2":        func(o *options) { o.jitter = 2 },
		"ずらし 200（既定）":  func(o *options) { o.jitter = 200 },
		"ずらし 1000":     func(o *options) { o.jitter = 1000 },
		// s2 を測らないときも、同じ検査をする（-reacts と同じ）。受ける値は通る。
		"s2 を測らず、ずらし 200": func(o *options) { o.do = "s1"; o.jitter = 200 },
		"s2 を測らず、ずらし 0":   func(o *options) { o.do = "s1"; o.jitter = 0 },
	}
	for why, f := range cases {
		o := good()
		f(&o)
		steps, err := validate(o)
		if err != nil {
			t.Errorf("%s：通るはずがエラー: %v", why, err)
			continue
		}
		if len(steps) == 0 {
			t.Errorf("%s：手順が空", why)
		}
	}
}

// TestValidate_Rejects は、まちがった指定を、DB に触る前に断ること（黙って何もしない・消してから止まる、をなくす）。
func TestValidate_Rejects(t *testing.T) {
	cases := map[string]func(*options){
		"大文字の手順": func(o *options) { o.do = "S1" },
		"知らない手順": func(o *options) { o.do = "s9" },
		// 表 H・Q-572：種の既読を書きかえる回は 1 回の実行で 1 つだけ。-tabs は 1 つの数だけ（測らないときも確かめる）。
		"波を 2 つ":      func(o *options) { o.do = "s2,s7" },
		"波を 3 つ":      func(o *options) { o.do = "s2,s7,s8" },
		"同じ波を 2 回":    func(o *options) { o.do = "s8,s8" },
		"s2 でタブ 2 つ":  func(o *options) { o.tabs = "1,3" },
		"s7 でタブ 2 つ":  func(o *options) { o.do = "s7"; o.tabs = "3,3" },
		"波なしでもタブ 2 つ": func(o *options) { o.do = "s1"; o.tabs = "1,3" },
		"リアクション 0":    func(o *options) { o.reacts = 0 },
		"手順が空":        func(o *options) { o.do = "" },
		"scale のまちがい": func(o *options) { o.scale = "large" },
		"送る人が文字":      func(o *options) { o.senders = "abc" },
		"送る人が 0":      func(o *options) { o.senders = "0" },
		"タブが負":        func(o *options) { o.tabs = "-1" },
		"/ws の数が空":    func(o *options) { o.wsCounts = "" },
		"接続 0":        func(o *options) { o.conns = 0 },
		"procs 0":     func(o *options) { o.procs = 0 },
		"遅れが負":        func(o *options) { o.delay = -time.Millisecond },
		"長さ 0":        func(o *options) { o.duration = 0 },
		"長さが温まりと落ち着くまで以下": func(o *options) { o.duration = 8 * time.Second },
		"保つ長さ 0":         func(o *options) { o.hold = 0 },
		"DB の名前":         func(o *options) { o.dbURL = "postgres://u:p@127.0.0.1:5435/raisechat" },
		"DB の後ろの dbname": func(o *options) { o.dbURL = "postgres://u:p@127.0.0.1:5435/raisechat_bench?dbname=raisechat" },
		"DB の番号":         func(o *options) { o.dbURL = "postgres://u:p@127.0.0.1:5434/raisechat_bench" },
		"Redis の番号":      func(o *options) { o.redisURL = "redis://127.0.0.1:6380/3" },
		"ほかの機械":          func(o *options) { o.dbURL = "postgres://u:p@prod.example.com:5435/raisechat_bench" },
		"-only が当たらない":   func(o *options) { o.only = "typo" },
		"待ち受けが全部":        func(o *options) { o.listen = "0.0.0.0:8095" },
		"待ち受けの名前が空":      func(o *options) { o.listen = ":8095" },
		"待ち受けの番号がない":     func(o *options) { o.listen = "127.0.0.1" },
		// 表 3：旗 -jitter（abc・2.5 は flag の解析で断る。ここは validate に届いた整数だけ）
		"ずらし -1":            func(o *options) { o.jitter = -1 },
		"ずらし 1（0 と紛らわしい）":   func(o *options) { o.jitter = 1 },
		"ずらし 1001（上限は 1 秒）": func(o *options) { o.jitter = 1001 },
		// s2 を測らないときも、同じ検査をする（打ちまちがいを黙って通さない）。
		"s2 を測らず、ずらし -1":    func(o *options) { o.do = "s1"; o.jitter = -1 },
		"s2 を測らず、ずらし 1":     func(o *options) { o.do = "s1"; o.jitter = 1 },
		"s2 を測らず、ずらし 1001":  func(o *options) { o.do = "s1"; o.jitter = 1001 },
		"seed だけのときも、ずらし 1": func(o *options) { o.do = "seed"; o.jitter = 1 },
	}
	for why, f := range cases {
		o := good()
		f(&o)
		if _, err := validate(o); err == nil {
			t.Errorf("%s：エラーのはずが nil", why)
		}
	}
}

// TestValidate_JitterSameRuleAsCheck は、旗 -jitter の決まりが bench.CheckUnreadJitterMs（S2 の入口と同じ関数）と同じであること
// （表 3・表 4。入口ごとに決まりがずれない）。-2〜1003 を全部と、極端な値を、S2 を測るとき・測らないときの両方で当てる。
func TestValidate_JitterSameRuleAsCheck(t *testing.T) {
	values := []int{math.MinInt, -1000000, math.MaxInt}
	for v := -2; v <= bench.MaxUnreadJitterMs+3; v++ {
		values = append(values, v)
	}
	for _, do := range []string{"seed,s1,s2,s3,s4", "s1", "seed"} {
		for _, v := range values {
			o := good()
			o.do, o.jitter = do, v
			_, err := validate(o)
			rule := bench.CheckUnreadJitterMs(v)
			if (err == nil) != (rule == nil) {
				t.Errorf("-do %q・jitter %d：validate は %v・CheckUnreadJitterMs は %v（同じ決まりのはず）", do, v, err, rule)
				continue
			}
			if err != nil && !strings.Contains(err.Error(), "-jitter") {
				t.Errorf("jitter %d のエラーに旗の名前がない: %v", v, err)
			}
		}
	}
}

// TestAddStepConds は、結果の条件に「画面の読み直しの揺らし（ms）」を書くのは、名前が s2-・s7-・s8- で始まる回だけ（表 3 の最後の行・L-70）。
func TestAddStepConds(t *testing.T) {
	const key = "画面の読み直しの揺らし（ms）"
	t.Run("s2 の回は、ずらす幅を書く", func(t *testing.T) {
		for _, jitter := range []int{0, 2, 200, 1000} {
			for _, name := range []string{"s2-tabs1", "s2-tabs3", "s2-tabs10", "s7-tabs3", "s8-tabs1"} {
				o := good()
				o.jitter = jitter
				conds := map[string]string{"規模": "normal"}
				addStepConds(conds, name, o)
				if conds[key] != strconv.Itoa(jitter) {
					t.Errorf("%s・jitter %d：%q が %q（%d のはず。0 も書く）", name, jitter, key, conds[key], jitter)
				}
				if conds["規模"] != "normal" || len(conds) != 2 {
					t.Errorf("%s：ほかの条件を変えている・足している: %v", name, conds)
				}
			}
		}
	})
	t.Run("ほかの回は書かない", func(t *testing.T) {
		for _, name := range []string{
			"s1-senders1", "s1-senders50", "s3", "s4-ws50", "s4-ws600", "s5-reply-senders10", "s6-react10-senders1",
			"seed", "", "s2", "s2tabs1", "S2-tabs1", "xs2-tabs1", " s2-tabs1", "s20-tabs1", "s7", "s70-tabs1", "s8tabs1",
		} {
			o := good()
			o.jitter = 200
			conds := map[string]string{"規模": "normal"}
			addStepConds(conds, name, o)
			if _, ok := conds[key]; ok || len(conds) != 1 {
				t.Errorf("%q の回に条件を書いている: %v", name, conds)
			}
		}
	})
	t.Run("今の手順の名前（s2-tabs）で書く", func(t *testing.T) {
		// run が作る S2 の回の名前は fmt.Sprintf("s2-tabs%d", t)。その名前で書けること。
		o := good()
		o.jitter = 0
		conds := map[string]string{}
		addStepConds(conds, fmt.Sprintf("s2-tabs%d", 3), o)
		if conds[key] != "0" {
			t.Errorf("%q が %q（0 のはず）", key, conds[key])
		}
	})
}

// TestInts は、数の並びの読み方（読めないもの・0 以下はエラー。黙って飛ばさない）。
func TestInts(t *testing.T) {
	got, err := ints("1, 10,50")
	if err != nil || len(got) != 3 || got[0] != 1 || got[1] != 10 || got[2] != 50 {
		t.Errorf("ints(\"1, 10,50\") = %v, %v", got, err)
	}
	for _, bad := range []string{"", "1,,2", "1,x", "0", "-3"} {
		if _, err := ints(bad); err == nil {
			t.Errorf("ints(%q) はエラーのはず", bad)
		}
	}
}

// TestAdminURL は、管理用の DB へのつなぎ先が、同じ入れ物の postgres になること（ほかの部分は変えない）。
func TestAdminURL(t *testing.T) {
	got := adminURL("postgres://u:p@127.0.0.1:5435/raisechat_bench?sslmode=disable")
	if !strings.Contains(got, "127.0.0.1:5435/postgres?sslmode=disable") {
		t.Errorf("adminURL = %q", got)
	}
}

// TestNeedsMeasure は、種まきだけのときは測らず、seed 以外の手順が 1 つでもあれば測ること（-do s5,s6 が黙って種まきだけで終わらない）。
func TestNeedsMeasure(t *testing.T) {
	if needsMeasure(map[string]bool{"seed": true}) || needsMeasure(map[string]bool{}) {
		t.Error("種まきだけ・空のときは測らないはず")
	}
	for s := range knownSteps {
		if s == "seed" {
			continue
		}
		if !needsMeasure(map[string]bool{"seed": true, s: true}) || !needsMeasure(map[string]bool{s: true}) {
			t.Errorf("-do %s は測るはず", s)
		}
	}
}

// TestWaveStep は、種の既読を書きかえる回（s2・s7・s8）を見つけること（表 H・Q-572。validate で 1 つだけにしてある）。
func TestWaveStep(t *testing.T) {
	cases := []struct {
		steps map[string]bool
		want  string
	}{
		{map[string]bool{"seed": true, "s1": true, "s3": true, "s4": true, "s5": true, "s6": true}, ""},
		{map[string]bool{}, ""},
		{map[string]bool{"s1": true, "s2": true}, "s2"},
		{map[string]bool{"s7": true, "s3": true}, "s7"},
		{map[string]bool{"s8": true}, "s8"},
	}
	for _, c := range cases {
		if got := waveStep(c.steps); got != c.want {
			t.Errorf("waveStep(%v) = %q（%q のはず）", c.steps, got, c.want)
		}
	}
}
