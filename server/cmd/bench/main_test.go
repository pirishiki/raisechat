package main

import (
	"strings"
	"testing"
	"time"
)

// good は、通るはずの指定（既定の値と同じ）。
func good() options {
	return options{
		dbURL: "postgres://raisechat:raisechat-local@127.0.0.1:5435/raisechat_bench?sslmode=disable", redisURL: "redis://127.0.0.1:6381/0",
		do: "seed,s1,s2,s3,s4", scale: "normal", senders: "1,10,50", tabs: "1,3", wsCounts: "50,200,600",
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
		"空白つきの数":      func(o *options) { o.tabs = " 1 , 3 " },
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
		"大文字の手順":      func(o *options) { o.do = "S1" },
		"知らない手順":      func(o *options) { o.do = "s7" },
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
