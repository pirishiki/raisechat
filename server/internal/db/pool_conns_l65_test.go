package db

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-65 の PR-1 の場面 P-01〜P-06（DB 設計書 5.2・5.3）：サーバーが同時に使う DB の接続の数（MaxConns）の決め方。
// 根拠は設計書だけ：既定は DefaultMaxConns（10）。つなぎ先に pool_max_conns が「名前として」書いてあればその数
// （書いてあるかは、読んだあとの MaxConns ではなく、つなぎ先の文字で見る：HasPoolMaxConns）。0・負の数・数でない値は、起動しない。
// DefaultMaxConns・HasPoolMaxConns は、これから作る（今のコードにはないので、このファイルは今は組み立てられない）。
//
// つなぎ先の組み立て：テスト用の DB（RAISECHAT_TEST_DATABASE_URL）の host・port・user・password・dbname から、
// URL の形（postgres://）と、名前=値を空白で並べる形（host=… port=…）の両方を作る。

// l65Parts は、テスト用の DB のつなぎ先の部品。
type l65Parts struct {
	host, port, user, password, dbname string
}

func l65TestParts(t *testing.T) l65Parts {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	c := cfg.ConnConfig
	return l65Parts{host: c.Host, port: strconv.Itoa(int(c.Port)), user: c.User, password: c.Password, dbname: c.Database}
}

// urlForm は、postgres://user:password@host:port/dbname?query の形（user・password は % で逃がす）。
func (p l65Parts) urlForm(user, password, query string) string {
	u := url.URL{
		Scheme: "postgres",
		User:   url.UserPassword(user, password),
		Host:   net.JoinHostPort(p.host, p.port),
		Path:   "/" + p.dbname,
	}
	s := u.String()
	if query != "" {
		s += "?" + query
	}
	return s
}

// kvForm は、host=… port=… の形。値は '…' で囲み、\ と ' を \ で逃がす。extra は、そのまま後ろに足す（pool_max_conns=3 など）。
func (p l65Parts) kvForm(user, password, extra string) string {
	q := func(v string) string {
		return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(v) + "'"
	}
	s := fmt.Sprintf("host=%s port=%s user=%s password=%s dbname=%s", p.host, p.port, q(user), q(password), p.dbname)
	if extra != "" {
		s += " " + extra
	}
	return s
}

// l65Open は、Open でつなぎ、MaxConns を返す（つながらなければ落とす）。
func l65Open(t *testing.T, dsn string) int32 {
	t.Helper()
	ctx := testwait.Context(t)
	pool, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("Open できません: %v", err)
	}
	defer pool.Close()
	return pool.Config().MaxConns
}

// l65Role は、パスワードに決まった文字を入れた使い捨ての人（DB のロール）を作り、名前を返す。テストが終わると消す。
// パスワードの中に pool_max_conns の文字を入れて、本当にその人でつながる（Open の ping が通る）形を作るため。
// つなぎ先の DB（raisechat_lane2_test）の人は、docker の入れ物の管理者（ロールを作れる）。
func l65Role(t *testing.T, password string) string {
	t.Helper()
	if strings.ContainsAny(password, `'\`) {
		t.Fatalf("パスワード %q に ' か \\ は入れられません（SQL の文字にそのまま書くため）", password)
	}
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	name := "l65_" + hex.EncodeToString(b)
	ctx := testwait.Context(t)
	admin, err := Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	if _, err := admin.Exec(ctx, fmt.Sprintf(`CREATE ROLE %s LOGIN PASSWORD '%s'`, name, password)); err != nil {
		t.Fatalf("使い捨ての人（ロール）を作れません: %v", err)
	}
	t.Cleanup(func() {
		// 後始末はテストの札が終わったあとに動くので、新しい札で。
		c := context.Background()
		_, _ = admin.Exec(c, fmt.Sprintf(`DROP ROLE IF EXISTS %s`, name))
	})
	return name
}

// P-01：DATABASE_URL に pool_max_conns がない → 接続の数は 10。
func TestL65_P01_DefaultIsTen(t *testing.T) {
	if DefaultMaxConns != 10 {
		t.Errorf("DefaultMaxConns = %d、10 のはず", DefaultMaxConns)
	}
	dsn := testdb.URL(t)
	if HasPoolMaxConns(dsn) {
		t.Fatalf("テスト用のつなぎ先に pool_max_conns が書いてある（%q）。このテストの前提が崩れている", dsn)
	}
	if got := l65Open(t, dsn); got != int32(DefaultMaxConns) {
		t.Errorf("MaxConns = %d、%d のはず（pgx の既定は CPU の数から決まる 4 以上。それに従わない）", got, DefaultMaxConns)
	}
}

// P-02：URL の形に ?pool_max_conns=4 → 4（CPU の数によらない）。
// pgx の既定は CPU の数から決まる値（4 以上）なので、既定と見分けられるよう 2 も確かめる。
func TestL65_P02_URLFormPoolMaxConns(t *testing.T) {
	p := l65TestParts(t)
	for _, n := range []int32{4, 2} {
		q := "pool_max_conns=" + strconv.Itoa(int(n))
		dsn := p.urlForm(p.user, p.password, q)
		if !HasPoolMaxConns(dsn) {
			t.Errorf("HasPoolMaxConns(URL の形・%s) = false、true のはず", q)
		}
		if got := l65Open(t, dsn); got != n {
			t.Errorf("URL の形・%s: MaxConns = %d、%d のはず", q, got, n)
		}
	}
	// ほかの決まりと並んでいても、postgresql:// でも、名前として書いてあれば見つかる。
	for _, dsn := range []string{
		p.urlForm(p.user, p.password, "sslmode=disable&pool_max_conns=4"),
		p.urlForm(p.user, p.password, "pool_max_conns=4&sslmode=disable"),
		strings.Replace(p.urlForm(p.user, p.password, "pool_max_conns=4"), "postgres://", "postgresql://", 1),
	} {
		if !HasPoolMaxConns(dsn) {
			t.Errorf("HasPoolMaxConns(%q) = false、true のはず", dsn)
		}
	}
}

// P-03：名前=値の形に pool_max_conns=3 → 3。
func TestL65_P03_KeyValueFormPoolMaxConns(t *testing.T) {
	p := l65TestParts(t)
	dsn := p.kvForm(p.user, p.password, "pool_max_conns=3")
	if !HasPoolMaxConns(dsn) {
		t.Errorf("HasPoolMaxConns(名前=値の形) = false、true のはず")
	}
	if got := l65Open(t, dsn); got != 3 {
		t.Errorf("名前=値の形・pool_max_conns=3: MaxConns = %d、3 のはず", got)
	}
}

// P-04：名前=値の形で、'…' で囲んだパスワードの中に pool_max_conns=3 の文字がある（名前としては書いていない）→ 10。
// 値の中の文字を名前と見まちがえて 3 にしない・「書いてある」と見て 10 の既定を捨てない。
func TestL65_P04_KeyValuePasswordContainsText(t *testing.T) {
	p := l65TestParts(t)
	password := "pw pool_max_conns=3 end"
	role := l65Role(t, password)
	dsn := p.kvForm(role, password, "")
	if HasPoolMaxConns(dsn) {
		t.Errorf("HasPoolMaxConns(パスワードの中だけに書いてある) = true、false のはず（値の中の文字は数えない）")
	}
	if got := l65Open(t, dsn); got != int32(DefaultMaxConns) {
		t.Errorf("MaxConns = %d、%d のはず（名前としては書いていない）", got, DefaultMaxConns)
	}
	// 値の中の同じ文字（\ で逃がした空白・ほかの名前の値）も数えない。
	for _, s := range []string{
		`host=h user=u password=a\ pool_max_conns=3 dbname=d`,
		`host=h user=u application_name=pool_max_conns dbname=d`,
		`host=h user=u password='x pool_max_conns=3' dbname=d`,
	} {
		if HasPoolMaxConns(s) {
			t.Errorf("HasPoolMaxConns(%q) = true、false のはず（名前としては書いていない）", s)
		}
	}
	// 名前として書いてあれば、値の中に同じ文字があっても見つかる。
	if !HasPoolMaxConns(`host=h password='pool_max_conns=3' pool_max_conns=5 dbname=d`) {
		t.Errorf("名前としても書いてあるのに、見つからない")
	}
}

// P-05：URL の形で、パスワード（% で逃がした文字もふくむ）の中に pool_max_conns の文字がある → 10。
func TestL65_P05_URLPasswordContainsText(t *testing.T) {
	p := l65TestParts(t)
	// % と ? と & と = を含む（URL の中では %25・%3F などに逃がす）。? の前の文字が「? のあとの決まり」と混ざらないことも見る。
	password := "p%a?pool_max_conns=3&x=1"
	role := l65Role(t, password)
	dsn := p.urlForm(role, password, "")
	if !strings.Contains(dsn, "pool_max_conns") || !strings.Contains(dsn, "%25") {
		t.Fatalf("つなぎ先 %q に、パスワードの文字（%% の逃がしと pool_max_conns）が入っていない。このテストの前提が崩れている", dsn)
	}
	if HasPoolMaxConns(dsn) {
		t.Errorf("HasPoolMaxConns(パスワードの中だけに書いてある) = true、false のはず（? のあとの決まりだけを見る）")
	}
	if got := l65Open(t, dsn); got != int32(DefaultMaxConns) {
		t.Errorf("MaxConns = %d、%d のはず（名前としては書いていない）", got, DefaultMaxConns)
	}
	// 名前として ? のあとに書いてあれば、パスワードに同じ文字があっても見つかる（4）。
	dsn4 := p.urlForm(role, password, "pool_max_conns=4")
	if !HasPoolMaxConns(dsn4) {
		t.Errorf("? のあとに名前として書いてあるのに、見つからない")
	}
	if got := l65Open(t, dsn4); got != 4 {
		t.Errorf("MaxConns = %d、4 のはず", got)
	}
}

// P-06：pool_max_conns=0・-1・abc → db.Open がエラーを返す（起動しない）。エラーの文は pgx のものをそのまま出す。
func TestL65_P06_InvalidPoolMaxConnsFails(t *testing.T) {
	p := l65TestParts(t)
	for _, v := range []string{"0", "-1", "abc"} {
		for form, dsn := range map[string]string{
			"URL の形": p.urlForm(p.user, p.password, "pool_max_conns="+v),
			"名前=値の形": p.kvForm(p.user, p.password, "pool_max_conns="+v),
		} {
			ctx := testwait.Context(t)
			pool, err := Open(ctx, dsn)
			if err == nil {
				pool.Close()
				t.Errorf("%s・pool_max_conns=%s: Open がエラーを返さない（起動してしまう）", form, v)
				continue
			}
			// pgx が断った文を、そのまま出す（名前を含む）。
			if !strings.Contains(err.Error(), "pool_max_conns") {
				t.Errorf("%s・pool_max_conns=%s: エラーの文 %q に pool_max_conns がない（pgx の文をそのまま出すはず）", form, v, err)
			}
		}
	}
}
