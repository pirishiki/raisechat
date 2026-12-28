// Package bench は、速さを測る道具の中身（DB 設計書の「7. 速さの測り方」・要件定義書の Q-378〜Q-381）。
// 製品のサーバーからは使わない。入り口は cmd/bench。
package bench

import (
	"fmt"
	"net"
	"net/url"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/connurl"
)

// benchSuffix は、測る道具がつないでよい DB の名前の終わり（Q-381）。
const benchSuffix = "_bench"

// 測る専用の入れ物（docker compose の bench）の番号。ふだん・テストの入れ物（5432・5434・6379・6380）には
// つながない（DB 設計書の 7.2。名前の守りだけでは、テストの入れ物の中に _bench の DB を作れてしまうため）。
const (
	BenchDBPort    = "5435"
	BenchRedisPort = "6381"
)

// nameOverrideKeys は、URL の後ろ（?…）に書くと、道（/名前）より優先して DB の名前やつなぎ先を変えるもの。
// pgx は、道の名前を入れたあとで後ろの値で上書きする（dbname・database は同じ扱い。service は別のファイルから読む）。
var nameOverrideKeys = []string{"dbname", "database", "service", "servicefile", "host", "port"}

// CheckName は、つなぎ先の DB の名前が _bench で終わるかを確かめる（DB 設計書の 7.2）。
// ふだんの DB・テストの DB を、種データで埋めたり消したりしないための守り。
// 読めない URL・名前が空・_bench のあとに何か続く名前は、どれもエラーにする（あやしいときは止める側に倒す）。
// 名前は、つなぐときと同じ読み方（pgx の ParseConfig）でも取り、道の名前と同じかを確かめる。
func CheckName(databaseURL string) error {
	name, err := dbName(databaseURL)
	if err != nil {
		return err
	}
	// 名前の全体が「_bench」だけのときも断る（前に何もない＝何の DB か分からない）。
	if !strings.HasSuffix(name, benchSuffix) || name == benchSuffix {
		return fmt.Errorf("DB の名前 %q が _bench で終わっていません（ふだんの DB・テストの DB を測る道具で書き換えないための確かめ）", name)
	}
	return nil
}

// dbName は、URL の道から DB の名前を取り出す。後ろの部分で名前を変える書き方は断る。
func dbName(databaseURL string) (string, error) {
	u, err := url.Parse(databaseURL)
	if err != nil || connurl.Ambiguous(databaseURL) {
		return "", connurl.Unreadable("DATABASE_URL", "postgres://利用者:パスワード@場所:ポート/名前")
	}
	// postgres:// の形でなければ、道の読み方が変わるので断る（キーと値を並べる形などは使わない）。
	if u.Scheme != "postgres" && u.Scheme != "postgresql" {
		return "", fmt.Errorf("DB のつなぎ先は postgres:// の形で書いてください（%q）", u.Scheme)
	}
	// # のあと（フラグメント）は、pgx では名前の一部として読まれる。道の名前とずれるので断る。
	if u.Fragment != "" || strings.Contains(databaseURL, "#") {
		return "", fmt.Errorf("DB のつなぎ先に # を書かないでください")
	}
	// つなぎ先は 1 台だけ（h1,h2 と並べると、1 台目につなげないときに別の入れ物へ行く）。
	if strings.Contains(u.Host, ",") {
		return "", fmt.Errorf("DB のつなぎ先は 1 台だけにしてください（%q）", u.Host)
	}
	// 後ろの部分で名前やつなぎ先を上書きする書き方は断る（%64bname のような書き方も、読んだあとの名前で見る）。
	q := u.Query()
	for _, k := range nameOverrideKeys {
		for key := range q {
			if strings.EqualFold(key, k) {
				return "", fmt.Errorf("DB のつなぎ先の後ろ（?…）に %s を書かないでください（名前の守りを通り抜けるため）", key)
			}
		}
	}
	name := strings.TrimPrefix(u.Path, "/")
	if name == "" || strings.Contains(name, "/") {
		return "", fmt.Errorf("DB のつなぎ先から DB の名前を読めません（%q）", u.Path)
	}
	// つなぐときと同じ読み方でも名前を取り、道の名前と同じかを確かめる（読み方のちがいで別の DB へ行かないように）。
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return "", connurl.Unreadable("DATABASE_URL", "postgres://利用者:パスワード@場所:ポート/名前")
	}
	if cfg.ConnConfig.Database != name {
		return "", fmt.Errorf("DB の名前の読み方が合いません（道は %q、つなぐ先は %q）", name, cfg.ConnConfig.Database)
	}
	return name, nil
}

// CheckContainers は、DB と Redis のつなぎ先が、手元の、測る専用の入れ物の番号（BenchDBPort・BenchRedisPort）かを確かめる。
func CheckContainers(databaseURL, redisURL string) error {
	for _, c := range []struct{ what, raw, port string }{
		{"DB", databaseURL, BenchDBPort}, {"Redis", redisURL, BenchRedisPort},
	} {
		u, err := url.Parse(c.raw)
		if err != nil || connurl.Ambiguous(c.raw) {
			return fmt.Errorf("%s のつなぎ先を読めません（秘密をふくむので、値は出しません）", c.what)
		}
		host, port, err := net.SplitHostPort(u.Host)
		if err != nil {
			return fmt.Errorf("%s のつなぎ先には、ポートの番号まで書いてください（%q）", c.what, u.Host)
		}
		// 測る専用の入れ物は手元にしかない。ほかの機械の同じ番号（本番など）には、つながない（再レビューの指摘 3）。
		if !isLocalHost(host) {
			return fmt.Errorf("%s のつなぎ先 %q は手元（127.0.0.1・localhost・::1）ではありません（測る専用の入れ物は手元だけ）", c.what, host)
		}
		if port != c.port {
			return fmt.Errorf("%s のつなぎ先のポートが %s です。測る専用の入れ物（%s）にしてください（ふだん・テストの入れ物に触らないため）", c.what, port, c.port)
		}
	}
	return nil
}

func isLocalHost(host string) bool {
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

// CheckLocalListen は、子のサーバーの待ち受けが手元だけかを確かめる。
// 子は COOKIE_SECURE=false で動き、種の人の札で入れるので、0.0.0.0 や空の名前（全部で待ち受ける）にすると、
// 同じ網のほかの機械から入れてしまう。
func CheckLocalListen(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || port == "" {
		return fmt.Errorf("-listen は「127.0.0.1:番号」の形にしてください（%q）", addr)
	}
	if !isLocalHost(host) {
		return fmt.Errorf("-listen の %q は手元（127.0.0.1・localhost・::1）ではありません（子のサーバーを外に開かないため）", host)
	}
	return nil
}
