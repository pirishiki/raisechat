// Package storage は、画像・動画のファイルの置き場（S3 と同じ決まりで話せる置き場）とのつなぎ（D-06・Q-180）。
//
// 手元は SeaweedFS、本番は S3 などを使う。話す部品は minio-go（どの S3 互換の置き場とも、設定を足さずに話せる）。
// このアプリで置き場にしてもらうことは、入れる・読む（途中からも）・大きさを見る・消すの 4 つだけ（Q-180）。
// 大きさは読むときに一緒に見るので、Store の口は Put・Open・Remove の 3 つにしてある。
package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/pirishiki/raisechat/server/internal/connurl"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// ErrNotFound は、その名前のファイルが置き場にないとき。
var ErrNotFound = errors.New("置き場にファイルがありません")

// ErrNoBucket は、入れ物（バケット）そのものがないとき。
var ErrNoBucket = errors.New("置き場に入れ物（バケット）がありません")

// Object は、置き場から読むファイル。途中から読める（動画の Range。Q-179）。
type Object interface {
	io.ReadSeekCloser
}

// Store は、置き場にしてもらうこと。
type Store interface {
	// Put は、ファイルを入れる。size は大きさ（バイト）。
	Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error
	// Open は、ファイルを読む。ないときは ErrNotFound。
	Open(ctx context.Context, key string) (Object, error)
	// Remove は、ファイルを消す。もうないものを消すのは成功（S3 と同じ決まり）。
	Remove(ctx context.Context, key string) error
}

// Config は、置き場のつなぎ先。
type Config struct {
	// Endpoint は、つなぎ先（https://s3.ap-northeast-1.amazonaws.com や http://127.0.0.1:8334）。
	Endpoint  string
	AccessKey string
	SecretKey string
	Bucket    string
}

// ConfigFromEnv は、環境変数から置き場の設定を読む。どれか 1 つでもなければエラー
// （既定の値でごまかさない。間違った置き場に黙ってつながるのを防ぐ）。
func ConfigFromEnv() (Config, error) {
	cfg := Config{
		Endpoint:  os.Getenv("STORAGE_ENDPOINT"),
		AccessKey: os.Getenv("STORAGE_ACCESS_KEY"),
		SecretKey: os.Getenv("STORAGE_SECRET_KEY"),
		Bucket:    os.Getenv("STORAGE_BUCKET"),
	}
	for name, v := range map[string]string{
		"STORAGE_ENDPOINT": cfg.Endpoint, "STORAGE_ACCESS_KEY": cfg.AccessKey,
		"STORAGE_SECRET_KEY": cfg.SecretKey, "STORAGE_BUCKET": cfg.Bucket,
	} {
		if v == "" {
			return Config{}, fmt.Errorf("環境変数 %s がありません（README の「手元で動かす」を見てください）", name)
		}
	}
	return cfg, nil
}

// S3 は、minio-go で話す置き場。
type S3 struct {
	client *minio.Client
	bucket string
	// putLimit は、1 つのファイルを送る時間の上限（putLimit の値。テストだけが短くする）。
	putLimit time.Duration
}

// Open は、置き場へのつなぎを作る（ここでは、まだ通信しない）。
func Open(cfg Config) (*S3, error) {
	u, err := url.Parse(cfg.Endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || connurl.Ambiguous(cfg.Endpoint) {
		return nil, connurl.Unreadable("STORAGE_ENDPOINT", "http://場所:ポート か https://場所")
	}
	client, err := minio.New(u.Host, &minio.Options{
		Creds:  credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, ""),
		Secure: u.Scheme == "https",
		// バケットの名前を URL の道（/バケット/名前）に入れる形。SeaweedFS など、S3 互換の置き場の多くが、この形で確実に話せる。
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		return nil, connurl.Unreadable("STORAGE_ENDPOINT", "http://場所:ポート か https://場所")
	}
	return &S3{client: client, bucket: cfg.Bucket, putLimit: putLimit}, nil
}

// CheckBucket は、置き場が答えて、バケット（入れ物）があるかを確かめる。ないときは ErrNoBucket。
func (s *S3) CheckBucket(ctx context.Context) error {
	ok, err := s.client.BucketExists(ctx, s.bucket)
	if err != nil {
		return fmt.Errorf("置き場のバケットを確かめられません: %w", failure(err))
	}
	if !ok {
		return ErrNoBucket
	}
	return nil
}

// recheckWait は、入れ物を作るのに失敗したあと、もう一度あるかを見る時の期限。
const recheckWait = 2 * time.Second

// EnsureBucket は、バケット（入れ物）がなければ作る（手元とテスト用。本番は、先に作っておく）。
// なかったので作った時は、created が true。
func (s *S3) EnsureBucket(ctx context.Context) (created bool, err error) {
	if err := s.CheckBucket(ctx); !errors.Is(err, ErrNoBucket) {
		return false, err
	}
	if err := s.client.MakeBucket(ctx, s.bucket, minio.MakeBucketOptions{}); err != nil {
		// ほかのサーバーと同時に作った・作った返事だけが失われた時は、「もうある」で失敗する。もう一度見て、あれば成功。
		// 返事が遅くて期限が切れた時も、止める合図と重なった時も、作れていたかを知るため、もとの札とは別の期限で見る。
		// ここで見ないと、次からは「ある」としか見えず、作ったこと（前のファイルがなくなったこと）が、どこにも残らない。
		again, cancel := context.WithTimeout(context.WithoutCancel(ctx), recheckWait)
		defer cancel()
		seen := s.CheckBucket(again)
		if seen == nil {
			return true, nil
		}
		if !errors.Is(seen, ErrNoBucket) {
			return false, fmt.Errorf("置き場にバケットがないので作ろうとしましたが失敗し、できたかも確かめられません: %w（見直しの失敗: %v）", failure(err), seen)
		}
		return false, fmt.Errorf("置き場のバケットを作れません: %w", failure(err))
	}
	return true, nil
}

// putLimit は、1 つのファイルを置き場へ送る時間の上限。部品のやり直しも合わせて数える。
// 部品には「送っている途中で相手が黙った」時の上限がなく、付けないと、同時に送れる数（1 人 10 個）をふさいだまま終わらない。
// 添付の画面は、送り終えて 30 秒で失敗にするので、これより長く送っても使われない。
// 通信を閉じるのに時間がかかると、終わるのは少しのびる（手元の Windows で 50 秒ほどになったことがある）。
// 消す名前を 10 分待たせる決まり（DB の変更 00019）は、送る処理がそれまでに終わることが前提。
const putLimit = 30 * time.Second

// tooSlow は、putLimit の中で送り終わらなかった失敗。
// 置き場が黙ったのか、遅いだけなのか、断り続けたのかは、部品が教えないので、言い切らない。
type tooSlow struct {
	limit time.Duration
	err   error
}

func (e tooSlow) Error() string {
	return fmt.Sprintf("%v 秒で送り終わりませんでした（置き場が答えない・遅い・断り続けている、のどれか）", e.limit.Seconds())
}
func (e tooSlow) Unwrap() error { return e.err }

// readFile は、途中から読める中身（一時ファイル・メモリーの中の画像）。部品は、この形ならやり直せる。
type readFile interface {
	io.ReadSeeker
	io.ReaderAt
}

// watchedFile は、送る元のファイルを読めなかったら、理由を残してすぐやめさせる。
// 部品は、読む失敗と通信の失敗を分けず、10 回送り直したうえで「相手に届きません」に見える失敗を返すため。
type watchedFile struct {
	readFile
	stop context.CancelCauseFunc
}

func (w watchedFile) check(n int, err error) (int, error) {
	if err != nil && !errors.Is(err, io.EOF) {
		err = fmt.Errorf("%w（読む）: %w", tmpfile.ErrDisk, err)
		w.stop(err)
	}
	return n, err
}
func (w watchedFile) Read(p []byte) (int, error) { return w.check(w.readFile.Read(p)) }
func (w watchedFile) ReadAt(p []byte, off int64) (int, error) {
	return w.check(w.readFile.ReadAt(p, off))
}

// Put は Store の Put。
func (s *S3) Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error {
	reading, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	limited, cancel := context.WithTimeout(reading, s.putLimit)
	defer cancel()
	if f, ok := r.(readFile); ok {
		r = watchedFile{f, stop}
	}
	// 大きいファイルも、分けずに 1 回で送る。分けると、途中でやめた時に、送りかけのかけらが置き場に残り、
	// 部品がその片づけを（打ち切りも上限も効かない形で）最長 1 分待つ。
	_, err := s.client.PutObject(limited, s.bucket, key, r, size, minio.PutObjectOptions{
		ContentType:      contentType,
		DisableMultipart: true,
	})
	switch cause := context.Cause(reading); {
	case err == nil:
		return nil
	case errors.Is(cause, tmpfile.ErrDisk):
		// 置き場ではなく、送る元のファイルを読めなかった。
		return cause
	case errors.Is(limited.Err(), context.DeadlineExceeded) && errors.Is(err, context.DeadlineExceeded):
		// 相手が去るより先に、上限が来た（相手が先に去っていれば、limited は「打ち切り」になる）。
		return fmt.Errorf("置き場に入れられません: %w", tooSlow{s.putLimit, err})
	default:
		return fmt.Errorf("置き場に入れられません: %w", failure(err))
	}
}

// Open は Store の Open。
func (s *S3) Open(ctx context.Context, key string) (Object, error) {
	obj, err := s.client.GetObject(ctx, s.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, fmt.Errorf("置き場から読めません: %w", failure(err))
	}
	// GetObject は、読み始めるまで通信しない。ここで一度だけ確かめて、ないものを ErrNotFound にする。
	if _, err := obj.Stat(); err != nil {
		_ = obj.Close()
		if isNotFound(err) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("置き場から読めません: %w", failure(err))
	}
	return obj, nil
}

// Remove は Store の Remove。
func (s *S3) Remove(ctx context.Context, key string) error {
	err := s.client.RemoveObject(ctx, s.bucket, key, minio.RemoveObjectOptions{})
	if err != nil && !isNotFound(err) {
		return fmt.Errorf("置き場から消せません: %w", failure(err))
	}
	return nil
}

// refused は、置き場がはっきり断った失敗。文には、置き場の決めた番号だけを出す。
type refused struct {
	code string
	err  error
}

func (r refused) Error() string { return "置き場に断られました（番号 " + r.code + "）" }
func (r refused) Unwrap() error { return r.err }

// failure は、部品の失敗の文を、種類だけに替える（部品の文はつなぎ先の全体をふくみ、書きまちがえるとパスワードが出るため）。
func failure(err error) error {
	var resp minio.ErrorResponse
	if errors.As(err, &resp) && resp.Code != "" {
		return refused{resp.Code, err}
	}
	return connurl.Failure(err)
}

func isNotFound(err error) bool {
	code := minio.ToErrorResponse(err).Code
	// 置き場が返す決まったコードだけで見る。文の一部（"does not exist"）で見ると、入れ物（バケット）がない
	// NoSuchBucket まで「ファイルがない＝消せた」になり、設定のまちがいで消す待ち行列が黙って空になるため。
	return code == "NoSuchKey" || code == "NotFound"
}
