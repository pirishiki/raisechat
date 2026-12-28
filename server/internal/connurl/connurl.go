// Package connurl は、DB・Redis・置き場のつなぎ先（〜://利用者:パスワード@場所/…）が読めない・つなげない時に、
// つなぎ先の中身を記録に出さずに知らせるための決まりを持つ（要件定義書の L-175）。
package connurl

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
)

// Ambiguous は、パスワードの記号がそのまま書かれていて、どこまでがパスワードか分からない形かを返す。
// 「@」「/」「?」「#」をそのまま書くと、パスワードの一部が場所や名前として読まれ、つなげないたびに記録に出てしまう。
// 正しい形なら、「@」は多くて 1 つで、最初の「/」「?」「#」より前にある。
func Ambiguous(raw string) bool {
	_, rest, ok := strings.Cut(raw, "://")
	if !ok {
		return false
	}
	place := rest
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		place = rest[:i]
	}
	n := strings.Count(rest, "@")
	return n > 1 || n != strings.Count(place, "@")
}

// Unreadable は、つなぎ先が読めない時の失敗。部品の失敗の文は、つなぎ先の一部（パスワード）をふくむことがあるので、
// 受け取らず、直し方だけを書く。name は環境変数の名前、shape は正しい形。
func Unreadable(name, shape string) error {
	return fmt.Errorf("環境変数 %s が読めません。%s の形にしてください（パスワードの中の記号は、@ なら %%40、%% なら %%25 のように書きます。秘密をふくむので、書いてあった値はここに出しません）", name, shape)
}

// refusals は、DB が断った番号のうち、起動の時によくあるものの意味。
var refusals = map[string]string{
	"28P01": "パスワードか利用者の名前がちがいます",
	"28000": "この利用者では入れません",
	"3D000": "その名前の DB がありません",
	"53300": "接続の数がいっぱいです",
	"57P03": "DB が起動の途中です",
}

// failure は、つなげなかった時の失敗。文には種類だけを出し、元の失敗は中に持つ（errors.Is・errors.As で見分けられる）。
type failure struct{ err error }

// Failure は、つなげなかった時の失敗を、種類だけの文に替える。
// 書きまちがえると、パスワードが利用者・場所・DB・設定の名前として読まれる。部品や相手の文はその名前を出すので、
// 名前を 1 つずつ伏せるのではなく、文そのものを使わない。
func Failure(err error) error {
	if err == nil {
		return nil
	}
	return failure{err}
}

func (f failure) Unwrap() error { return f.err }

// lastTry は、住所やつなぎ方を替えて何度か試した失敗から、最後に試した分を取り出す（初めの分は、試し直しの前の失敗）。
func lastTry(err error) error {
	for e := err; e != nil; e = errors.Unwrap(e) {
		if many, ok := e.(interface{ Unwrap() []error }); ok {
			if all := many.Unwrap(); len(all) > 0 {
				return lastTry(all[len(all)-1])
			}
		}
	}
	return err
}

func (f failure) Error() string {
	err := lastTry(f.err)
	var refused *pgconn.PgError
	var name *net.DNSError
	var cert *tls.CertificateVerificationError
	var record tls.RecordHeaderError
	var network net.Error
	isNet := errors.As(err, &network)
	switch {
	case errors.As(err, &refused):
		if why := refusals[refused.Code]; why != "" {
			return "相手に断られました：" + why + "（番号 " + refused.Code + "）"
		}
		return "相手に断られました（番号 " + refused.Code + "）"
	case errors.Is(err, context.Canceled):
		return "つなぐ途中で打ち切られました"
	case errors.Is(err, context.DeadlineExceeded), isNet && network.Timeout():
		return "時間切れです（相手が答えません）"
	case errors.As(err, &name) && name.IsNotFound:
		return "場所の名前が見つかりません"
	case errors.As(err, &name):
		return "場所の名前を調べられません（名前を引くしくみが答えません）"
	case errors.As(err, &cert):
		return "相手の証明書を確かめられません（場所の名前か、暗号の設定がちがいます）"
	// 部品はこの失敗に型を付けないので、決まった文で見分ける（出すのは、こちらの文だけ）。
	case errors.As(err, &record), strings.Contains(err.Error(), "server refused TLS connection"):
		return "相手が暗号の通信に応じません（sslmode か、rediss:// と redis:// のちがいを見てください）"
	case isNet:
		return "相手に届きません（止まっているか、場所かポートがちがいます）"
	default:
		return "つなぐ途中で失敗しました（相手が切ったか、つなぐ設定がちがいます）"
	}
}
