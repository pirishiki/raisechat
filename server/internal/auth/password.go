package auth

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"

	"golang.org/x/crypto/argon2"
)

// HashParams は、パスワードを元に戻せない形に変えるときの重さ（Argon2id）。
// 重いほど、DB の中身がもれたときに総当たりで元のパスワードを探すのに時間がかかる。
type HashParams struct {
	// MemoryKiB は、1 回の計算で使うメモリー（KiB）。
	MemoryKiB uint32
	// Time は、くり返す回数。
	Time uint32
	// Threads は、同時に使う流れの数。
	Threads uint8
}

// DefaultHashParams は、本番で使う重さ。OWASP（オワスプ）のすすめる Argon2id の最小の設定
// （メモリー 19MiB・2 回・1 本）。
var DefaultHashParams = HashParams{MemoryKiB: 19 * 1024, Time: 2, Threads: 1}

const (
	saltBytes = 16
	keyBytes  = 32
)

// 保存した文字からパラメーターを読むときの上限。
// DB の中身がこわれていても、けた外れのメモリーを使おうとしないようにする。
const (
	maxMemoryKiB = 256 * 1024
	maxTime      = 16
	maxThreads   = 16
)

// hashPassword は、パスワードを元に戻せない形に変える。
// 返す文字は「$argon2id$v=19$m=メモリー,t=回数,p=本数$塩$結果」の形で、確かめるのに要るものが全部入っている。
// 塩（ソルト）は、同じパスワードでも人ごとに結果を変えるための、でたらめな値。
func hashPassword(password string, p HashParams) (string, error) {
	salt := make([]byte, saltBytes)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("塩を作れません: %w", err)
	}
	key := argon2.IDKey([]byte(password), salt, p.Time, p.MemoryKiB, p.Threads, keyBytes)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, p.MemoryKiB, p.Time, p.Threads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(key)), nil
}

// verifyPassword は、パスワードが保存した形と合うかを確かめる。
// 保存した文字が読めないときはエラーを返す（「合わない」とは分ける。DB がこわれているのに気づけるように）。
func verifyPassword(encoded, password string) (bool, error) {
	// 先頭が $ なので、分けると最初は空になる： ["", "argon2id", "v=19", "m=..,t=..,p=..", 塩, 結果]
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return false, errors.New("保存されたパスワードの形が読めません")
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false, errors.New("保存されたパスワードの版が読めません")
	}
	var p HashParams
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &p.MemoryKiB, &p.Time, &p.Threads); err != nil {
		return false, errors.New("保存されたパスワードの設定が読めません")
	}
	if p.MemoryKiB == 0 || p.MemoryKiB > maxMemoryKiB || p.Time == 0 || p.Time > maxTime || p.Threads == 0 || p.Threads > maxThreads {
		return false, errors.New("保存されたパスワードの設定が決まりの外です")
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) == 0 {
		return false, errors.New("保存されたパスワードの塩が読めません")
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(want) == 0 || len(want) > 1024 {
		return false, errors.New("保存されたパスワードの結果が読めません")
	}

	// 読んだ値から同じ形の文字を作り直し、元と 1 文字もちがわないことを確かめる。
	// Sscanf は「v=19junk」のような後ろのごみを見のがすので、ここでまとめて止める。
	rebuilt := fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", version, p.MemoryKiB, p.Time, p.Threads, parts[4], parts[5])
	if rebuilt != encoded {
		return false, errors.New("保存されたパスワードの形が読めません")
	}

	got := argon2.IDKey([]byte(password), salt, p.Time, p.MemoryKiB, p.Threads, uint32(len(want)))
	// 比べるのにかかる時間から、どこまで合っていたかが分からないようにする。
	return subtle.ConstantTimeCompare(got, want) == 1, nil
}
