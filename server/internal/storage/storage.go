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
	return &S3{client: client, bucket: cfg.Bucket}, nil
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

// Put は Store の Put。
func (s *S3) Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error {
	_, err := s.client.PutObject(ctx, s.bucket, key, r, size, minio.PutObjectOptions{ContentType: contentType})
	if err != nil {
		return fmt.Errorf("置き場に入れられません: %w", failure(err))
	}
	return nil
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
