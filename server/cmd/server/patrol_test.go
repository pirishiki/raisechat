package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/pirishiki/raisechat/server/internal/config"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/patrol"
	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testredis"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 場面の名前（D1・R1・T1・B1 など）は、docs/matrix-patrol.md の表と同じ。

const (
	dbDown      = "DB から返事がありません。戻るまで、ほとんどの操作ができません"
	dbUp        = "DB が戻りました"
	redisDown   = "Redis に届きません。届くようになるまで、新しいログインはできません"
	redisUp     = "Redis が戻りました"
	storageDown = "置き場を使えません。使えるようになるまで、アップロードと添付の表示はできません。置き場が動いているのに続くなら、入れ物（バケット）がありません。サーバーを起動し直すと作ります"
	storageUp   = "置き場が戻りました"
	bucketMade  = "置き場に入れ物（バケット）がなかったので、作りました。はじめての起動でなければ、前のファイルがなくなっています"
	stopEarly   = "起動の途中で、止める合図を受けました"
	listening   = "待ち受けを始めます"
)

var privateDB struct {
	once sync.Once
	url  string
	err  error
}

// serveDB は、サーバー全体を動かすテスト専用の DB のつなぎ先を返す。サーバーは定期の片づけも動かすので、
// ほかのパッケージと同じ DB を使うと、ほかのテストの行を消してしまう。
func serveDB(t *testing.T) string {
	t.Helper()
	base := testdb.URL(t)
	privateDB.once.Do(func() {
		privateDB.err = func() error {
			u, err := url.Parse(base)
			if err != nil {
				return err
			}
			name := "serve_" + strings.TrimPrefix(u.Path, "/")
			u.Path = "/" + name
			// 消す前に、名前がテスト用の形（_test で終わる）かを確かめる（まちがった DB を消さないため）。
			if err := testdb.CheckName(u.String()); err != nil {
				return err
			}
			cfg, err := pgxpool.ParseConfig(base)
			if err != nil {
				return err
			}
			db.UseLeaveGrace(cfg)
			sqlwatch.Attach(cfg)
			maker, err := pgxpool.NewWithConfig(context.Background(), cfg)
			if err != nil {
				return err
			}
			defer maker.Close()
			ident := pgx.Identifier{name}.Sanitize()
			for _, q := range []string{`DROP DATABASE IF EXISTS ` + ident + ` WITH (FORCE)`, `CREATE DATABASE ` + ident + ` TEMPLATE template0`} {
				if _, err := maker.Exec(context.Background(), q); err != nil {
					return err
				}
			}
			privateDB.url = u.String()
			return nil
		}()
	})
	if privateDB.err != nil {
		t.Fatal(privateDB.err)
	}
	return privateDB.url
}

// through は、つなぎ先の住所を中継に替える。DB は、中継が文を読めるように暗号なしにする。
func through(t *testing.T, raw string, r *relay) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	u.Host = r.addr
	if u.Scheme == "postgres" {
		q := u.Query()
		q.Set("sslmode", "disable")
		u.RawQuery = q.Encode()
	}
	return u.String()
}

func relayTo(t *testing.T, raw string) *relay {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return newRelay(t, u.Host)
}

// storageConfig は、本物のテスト用の置き場の設定。
func storageConfig(t *testing.T) storage.Config {
	t.Helper()
	cfg := storage.Config{
		Endpoint:  os.Getenv("RAISECHAT_TEST_STORAGE_ENDPOINT"),
		AccessKey: os.Getenv("RAISECHAT_TEST_STORAGE_ACCESS_KEY"),
		SecretKey: os.Getenv("RAISECHAT_TEST_STORAGE_SECRET_KEY"),
		Bucket:    os.Getenv("RAISECHAT_TEST_STORAGE_BUCKET"),
	}
	if cfg.Endpoint == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("CI なのに RAISECHAT_TEST_STORAGE_ENDPOINT がありません")
		}
		t.Skip("RAISECHAT_TEST_STORAGE_ENDPOINT がないので、置き場を使うテストを飛ばします")
	}
	if !strings.HasSuffix(cfg.Bucket, "-test") {
		t.Fatalf("RAISECHAT_TEST_STORAGE_BUCKET %q が -test で終わっていません", cfg.Bucket)
	}
	return cfg
}

func fakeConfig(f *fakeS3) storage.Config {
	return storage.Config{Endpoint: f.URL, AccessKey: "fake-access", SecretKey: "fake-secret", Bucket: "patrol-test"}
}

func setStorage(t *testing.T, cfg storage.Config) {
	t.Helper()
	t.Setenv("STORAGE_ENDPOINT", cfg.Endpoint)
	t.Setenv("STORAGE_ACCESS_KEY", cfg.AccessKey)
	t.Setenv("STORAGE_SECRET_KEY", cfg.SecretKey)
	t.Setenv("STORAGE_BUCKET", cfg.Bucket)
}

func openStore(t *testing.T, cfg storage.Config) *storage.S3 {
	t.Helper()
	s, err := storage.Open(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

const (
	atDB = iota
	atRedis
	atStorage
)

// 相手ごと：本番と同じ見回りの相手（patrolTargets）を 1 つずつ動かして、記録を確かめる。
func TestPatrolTargets(t *testing.T) {
	dbTarget := func(t *testing.T, raw string) (patrol.Target, func(), func(context.Context) (func(), error)) {
		pool, err := db.Open(testwait.Context(t), raw)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(pool.Close)
		hold := func(ctx context.Context) (func(), error) {
			c, err := pool.Acquire(ctx)
			if err != nil {
				return nil, err
			}
			return c.Release, nil
		}
		return patrolTargets(pool, nil, nil, defaultPatrolEvery)[atDB], pool.Close, hold
	}
	withConns := func(raw, n string) string {
		if strings.Contains(raw, "?") {
			return raw + "&pool_max_conns=" + n
		}
		return raw + "?pool_max_conns=" + n
	}

	t.Run("D1", func(t *testing.T) {
		target, _, hold := dbTarget(t, withConns(testdb.URL(t), "2"))
		for range 2 {
			release, err := hold(testwait.Context(t))
			if err != nil {
				t.Fatal(err)
			}
			defer release()
		}
		log := captureLogs(t)
		patrol.New(target).First(t.Context())
		got := log.Find(slog.LevelError, dbDown)
		if len(got) != 1 || got[0].Attrs["conns_in_use"] != "2" || got[0].Attrs["conns_max"] != "2" {
			t.Errorf("記録 = %v、ほしいのは 2／2 の 1 件", got)
		}
	})
	t.Run("D2", func(t *testing.T) {
		target, _, hold := dbTarget(t, withConns(testdb.URL(t), "1"))
		release, err := hold(testwait.Context(t))
		if err != nil {
			t.Fatal(err)
		}
		log := captureLogs(t)
		check := target.Check
		target.Check = func(ctx context.Context) error {
			time.AfterFunc(200*time.Millisecond, release)
			return check(ctx)
		}
		patrol.New(target).First(t.Context())
		if len(log.Records()) != 0 {
			t.Errorf("記録が出ました\n%s", log.Dump())
		}
	})
	t.Run("D3", func(t *testing.T) {
		base := testdb.URL(t)
		r := relayTo(t, base)
		target, _, _ := dbTarget(t, through(t, base, r))
		log := captureLogs(t)
		r.cut()
		p := patrol.New(target)
		p.First(t.Context())
		p.First(t.Context()) // 1 回目は古い接続、2 回目は新しくつなぐ所の失敗
		if got := log.Find(slog.LevelError, dbDown); len(got) != 1 || got[0].Attrs["conns_max"] == "" {
			t.Errorf("記録 = %v、ほしいのは本数つきの 1 件", got)
		}
		u, _ := url.Parse(base)
		if pw, ok := u.User.Password(); ok && strings.Contains(log.Dump(), pw) {
			t.Error("記録に DB のパスワードが出ています")
		}
	})
	t.Run("D4", func(t *testing.T) {
		base := testdb.URL(t)
		r := relayTo(t, base)
		target, _, _ := dbTarget(t, through(t, base, r))
		stopAndReturn(t, target, r, dbDown, dbUp)
	})

	redisTarget := func(t *testing.T, raw string) patrol.Target {
		rdb, err := redisconn.Open(raw)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = rdb.Close() })
		return patrolTargets(nil, rdb, nil, defaultPatrolEvery)[atRedis]
	}
	t.Run("R1", func(t *testing.T) {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		target := redisTarget(t, "redis://"+l.Addr().String()+"/0")
		_ = l.Close()
		log := captureLogs(t)
		p := patrol.New(target)
		for range 3 {
			p.First(t.Context())
		}
		if len(log.Find(slog.LevelError, redisDown)) != 1 {
			t.Errorf("「%s」が 1 件ではありません\n%s", redisDown, log.Dump())
		}
		if n := len(log.Records()) - len(log.AtLevel(slog.LevelDebug)); n != 1 {
			t.Errorf("ふだん見える記録が %d 件（ほしいのは 1）\n%s", n, log.Dump())
		}
	})
	t.Run("R2", func(t *testing.T) {
		base := testredis.URL(t)
		r := relayTo(t, base)
		stopAndReturn(t, redisTarget(t, through(t, base, r)), r, redisDown, redisUp)
	})

	storageTarget := func(t *testing.T, cfg storage.Config) patrol.Target {
		return patrolTargets(nil, nil, openStore(t, cfg), defaultPatrolEvery)[atStorage]
	}
	t.Run("T1", func(t *testing.T) {
		cfg := storageConfig(t)
		var rnd [6]byte
		_, _ = rand.Read(rnd[:])
		cfg.Bucket = "patrol-" + hex.EncodeToString(rnd[:]) + "-test"
		t.Cleanup(func() {
			u, _ := url.Parse(cfg.Endpoint)
			c, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, ""), Secure: u.Scheme == "https", BucketLookup: minio.BucketLookupPath})
			if err == nil {
				err = c.RemoveBucket(context.Background(), cfg.Bucket)
			}
			if err != nil {
				t.Errorf("試しの入れ物を消せません: %v", err)
			}
		})
		log := captureLogs(t)
		patrol.New(storageTarget(t, cfg)).First(t.Context())
		if len(log.Records()) != 1 || len(log.Find(slog.LevelWarn, bucketMade)) != 1 {
			t.Errorf("記録が、作った Warn の 1 件ではありません\n%s", log.Dump())
		}
		if err := openStore(t, cfg).CheckBucket(t.Context()); err != nil {
			t.Errorf("入れ物ができていません: %v", err)
		}
	})
	// まねた置き場の場面。put は、入れ物を作る頼みへの答え。
	t.Run("T2", func(t *testing.T) {
		f := newFakeS3(t)
		f.put = func(w http.ResponseWriter) {
			f.exists = true // 確かめと作るの間に、もう 1 台が作った
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`<Error><Code>BucketAlreadyOwnedByYou</Code></Error>`))
		}
		log := captureLogs(t)
		patrol.New(storageTarget(t, fakeConfig(f))).First(t.Context())
		if len(log.Records()) != 1 || len(log.Find(slog.LevelWarn, bucketMade)) != 1 {
			t.Errorf("記録が、作った Warn の 1 件ではありません\n%s", log.Dump())
		}
	})
	t.Run("T3", func(t *testing.T) {
		f := newFakeS3(t)
		f.put = func(w http.ResponseWriter) { w.WriteHeader(http.StatusForbidden) }
		log := captureLogs(t)
		patrol.New(storageTarget(t, fakeConfig(f))).First(t.Context())
		if len(log.Records()) != 1 || len(log.Find(slog.LevelError, storageDown)) != 1 {
			t.Errorf("記録が、Error の 1 件ではありません\n%s", log.Dump())
		}
	})
	t.Run("T4", func(t *testing.T) {
		f := newFakeS3(t)
		f.exists = true
		target := storageTarget(t, fakeConfig(f))
		target.First = nil // 2 回目からの声かけ
		log := captureLogs(t)
		p := patrol.New(target)
		p.First(t.Context())
		f.set(func() { f.exists = false })
		p.First(t.Context())
		got := log.Find(slog.LevelError, storageDown)
		if len(got) != 1 || got[0].Attrs["error"] != storage.ErrNoBucket.Error() || f.putCount() != 0 {
			t.Errorf("記録 = %v・作った回数 %d、ほしいのは「入れ物がない」の 1 件・0 回", got, f.putCount())
		}
		f.set(func() { f.exists = true })
		p.First(t.Context())
		if len(log.Find(slog.LevelInfo, storageUp)) != 1 {
			t.Errorf("作り直された時の「戻りました」が 1 件ではありません\n%s", log.Dump())
		}
	})
	t.Run("T5", func(t *testing.T) {
		f := newFakeS3(t)
		f.put = func(http.ResponseWriter) { f.exists = true }
		f.status = http.StatusForbidden // 起動の時は使えない
		target := storageTarget(t, fakeConfig(f))
		var step int
		first, check := target.First, target.Check
		target.First = func(ctx context.Context) error {
			if step++; step == 1 {
				return first(ctx)
			}
			return check(ctx)
		}
		log := captureLogs(t)
		p := patrol.New(target)
		p.First(t.Context())
		f.set(func() { f.status = 0 }) // 戻ったが、入れ物がない
		p.First(t.Context())
		p.First(t.Context())
		if len(log.Records()) != 1 || len(log.Find(slog.LevelError, storageDown)) != 1 || f.putCount() != 0 {
			t.Errorf("起動し直す前：記録が Error の 1 件ではないか、入れ物を作りました（%d 回）\n%s", f.putCount(), log.Dump())
		}
		patrol.New(storageTarget(t, fakeConfig(f))).First(t.Context()) // 起動し直す
		if len(log.Find(slog.LevelWarn, bucketMade)) != 1 || f.putCount() != 1 {
			t.Errorf("起動し直しても、入れ物ができません（%d 回）\n%s", f.putCount(), log.Dump())
		}
	})
	t.Run("T6", func(t *testing.T) {
		wrong := storageConfig(t)
		wrong.AccessKey, wrong.SecretKey = "wrong-access-key", "wrong-secret-key"
		busy := newFakeS3(t)
		busy.status = http.StatusServiceUnavailable
		for name, cfg := range map[string]storage.Config{"鍵がちがう": wrong, "503": fakeConfig(busy)} {
			log := captureLogs(t)
			patrol.New(storageTarget(t, cfg)).First(t.Context())
			if len(log.Records()) != 1 || len(log.Find(slog.LevelError, storageDown)) != 1 {
				t.Errorf("%s：記録が、Error の 1 件ではありません\n%s", name, log.Dump())
			}
			if strings.Contains(log.Dump(), cfg.SecretKey) {
				t.Errorf("%s：記録に鍵が出ています", name)
			}
		}
	})
	t.Run("T7", func(t *testing.T) {
		cfg := storageConfig(t)
		r := relayTo(t, cfg.Endpoint)
		cfg.Endpoint = through(t, cfg.Endpoint, r)
		if _, err := openStore(t, cfg).EnsureBucket(t.Context()); err != nil {
			t.Fatal(err)
		}
		stopAndReturn(t, storageTarget(t, cfg), r, storageDown, storageUp)
	})
}

// stopAndReturn は、動いている → 止まる（2 回）→ 戻る（2 回）と動かし、止まった記録と戻った記録が 1 件ずつかを見る。
func stopAndReturn(t *testing.T, target patrol.Target, r *relay, down, up string) {
	t.Helper()
	log := captureLogs(t)
	p := patrol.New(target)
	p.First(t.Context())
	r.cut()
	p.First(t.Context())
	p.First(t.Context())
	r.heal()
	p.First(t.Context())
	p.First(t.Context())
	if len(log.Find(slog.LevelError, down)) != 1 || len(log.Find(slog.LevelInfo, up)) != 1 {
		t.Errorf("止まった・戻ったが 1 件ずつではありません\n%s", log.Dump())
	}
	log.quiet(t, down)
}

// site は、サーバー全体を動かすための、つなぎ先のそろい。
type site struct {
	cfg              config.Config
	db, redis, store *relay
	every            patrolEvery
}

func newSite(t *testing.T) *site {
	t.Helper()
	dbURL, redisURL, st := serveDB(t), testredis.URL(t), storageConfig(t)
	s := &site{db: relayTo(t, dbURL), redis: relayTo(t, redisURL), store: relayTo(t, st.Endpoint), every: defaultPatrolEvery}
	s.cfg = config.Config{DatabaseURL: through(t, dbURL, s.db), RedisURL: through(t, redisURL, s.redis), ListenAddr: "127.0.0.1:0"}
	if _, err := openStore(t, st).EnsureBucket(testwait.Context(t)); err != nil {
		t.Fatal(err)
	}
	st.Endpoint = through(t, st.Endpoint, s.store)
	setStorage(t, st)
	return s
}

// start は、サーバーを動かし始める。signal が止める合図、返る道に serve の結果が来る。
func (s *site) start(t *testing.T) (signal func(), done <-chan error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	ch := make(chan error, 1)
	go func() { ch <- serve(ctx, s.cfg, s.every) }()
	t.Cleanup(cancel)
	return cancel, ch
}

func result(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		waitPatrolGone(t)
		return err
	case <-testwait.After():
		t.Fatal("サーバーが終わりません")
		return nil
	}
}

// waitPatrolGone は、見回りの流れが全部終わるまで待つ。サーバーが終わったあとに見回りが書く偽の故障も、
// このあとの記録の確かめで見つけるため。見回りを切り忘れていれば、終わらないので落ちる。
func waitPatrolGone(t *testing.T) {
	t.Helper()
	giveUp := testwait.After()
	buf := make([]byte, 4<<20)
	for strings.Contains(string(buf[:runtime.Stack(buf, true)]), "internal/patrol.") {
		select {
		case <-giveUp:
			t.Fatal("サーバーが終わったのに、見回りが動き続けています")
		default:
			time.Sleep(time.Millisecond)
		}
	}
}

func came(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-testwait.After():
		t.Fatal("待っていた頼みが、相手に来ません")
	}
}

func TestServe(t *testing.T) {
	t.Run("B1", func(t *testing.T) {
		s, log := newSite(t), captureLogs(t)
		seen := s.db.muteAt("raisechat") // つなぐ時の最初の文（利用者の名前が入る）
		signal, done := s.start(t)
		came(t, seen)
		signal()
		if err := result(t, done); err != nil {
			t.Errorf("失敗で終わりました: %v", err)
		}
		log.quiet(t)
		if got := log.Find(slog.LevelInfo, stopEarly); len(got) != 1 || got[0].Attrs["error"] == "" {
			t.Errorf("止めた記録 = %v", got)
		}
	})
	t.Run("B2", func(t *testing.T) {
		s, log := newSite(t), captureLogs(t)
		seen := s.db.muteAt("advisory") // 表を直す前に取る鍵の文
		signal, done := s.start(t)
		came(t, seen)
		signal()
		if err := result(t, done); err != nil {
			t.Errorf("失敗で終わりました: %v", err)
		}
		log.quiet(t)
		if len(log.Find(slog.LevelInfo, stopEarly)) != 1 {
			t.Errorf("止めた記録が 1 件ではありません\n%s", log.Dump())
		}
		// 確定の直前に切られた時の失敗には、打ち切りの印がない。それでも、止めたための失敗とみなす。
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if err := stoppedEarly(ctx, sql.ErrTxDone); err != nil {
			t.Errorf("印のない失敗が、故障になりました: %v", err)
		}
	})
	t.Run("B3", func(t *testing.T) {
		s, log := newSite(t), captureLogs(t)
		s.db.cut()
		signal, done := s.start(t)
		err := result(t, done)
		signal()
		if err == nil || len(log.Find(slog.LevelInfo, stopEarly)) != 0 {
			t.Errorf("失敗 = %v。先に失敗したのに、止めた扱いになりました\n%s", err, log.Dump())
		}
	})
	t.Run("B4", func(t *testing.T) {
		// DB につなげない形は B3。ここは、表を直せない形。
		s := newSite(t)
		captureLogs(t)
		seen := s.db.muteAt("advisory")
		_, done := s.start(t)
		came(t, seen)
		s.db.cut()
		if err := result(t, done); err == nil {
			t.Error("表を直せないのに、失敗になりません")
		}
	})
	t.Run("B5", func(t *testing.T) {
		log := captureLogs(t)
		// 表の 5 か所のうち、ログインの準備（auth.NewService）だけは起こせない（乱数か、固定の設定での計算の失敗だけ）。
		for name, breakIt := range map[string]func(*site){
			"Redis のつなぎ先を読めない": func(s *site) { s.cfg.RedisURL = "redis://127.0.0.1/abc" },
			"置き場の設定がない":        func(*site) { t.Setenv("STORAGE_BUCKET", "") },
			"置き場のつなぎ先を読めない":    func(*site) { t.Setenv("STORAGE_ENDPOINT", "ftp://x") },
		} {
			s := newSite(t)
			breakIt(s)
			_, done := s.start(t)
			if err := result(t, done); err == nil {
				t.Errorf("%s：失敗になりません", name)
			}
		}
		t.Setenv("DATABASE_URL", "")
		if err := run(); err == nil {
			t.Error("DB のつなぎ先がないのに、失敗になりません")
		}
		log.quiet(t)
	})
	t.Run("B6", func(t *testing.T) {
		s, log := newSite(t), captureLogs(t)
		seenRedis := s.redis.muteAt("hello") // Redis の部品が、つないで最初に送る文
		seenStore := s.store.muteAt("head /")
		signal, done := s.start(t)
		came(t, seenRedis)
		came(t, seenStore)
		signal()
		if err := result(t, done); err != nil {
			t.Errorf("失敗で終わりました: %v", err)
		}
		log.quiet(t)
	})
	t.Run("B8", func(t *testing.T) {
		s, log := newSite(t), captureLogs(t)
		s.every = patrolEvery{db: 20 * time.Millisecond, redis: 20 * time.Millisecond, storage: 20 * time.Millisecond}
		signal, done := s.start(t)
		log.waitFor(t, slog.LevelInfo, listening, 1)
		seenDB, seenRedis, seenStore := s.db.muteAt("ping"), s.redis.muteAt("ping"), s.store.muteAt("head /")
		came(t, seenDB)
		came(t, seenRedis)
		came(t, seenStore)
		signal()
		if err := result(t, done); err != nil {
			t.Errorf("失敗で終わりました: %v", err)
		}
		log.quiet(t)
	})
	t.Run("B9", func(t *testing.T) {
		s, log := newSite(t), captureLogs(t)
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = l.Close() }()
		s.cfg.ListenAddr = l.Addr().String()
		s.every = patrolEvery{db: time.Microsecond, redis: time.Microsecond, storage: time.Microsecond}
		_, done := s.start(t)
		var netErr *net.OpError
		if err := result(t, done); !errors.As(err, &netErr) || netErr.Op != "listen" {
			t.Errorf("失敗 = %v、ほしいのは待ち受けの失敗", err)
		}
		for _, msg := range []string{dbDown, redisDown, storageDown} {
			if len(log.Find(slog.LevelError, msg)) != 0 {
				t.Errorf("見回りの偽の故障が出ました\n%s", log.Dump())
			}
		}
	})
	t.Run("B10", func(t *testing.T) {
		// 閉じ終わらない DB でも、決めた長さで先へ進む。
		forever, passed := make(chan struct{}), make(chan struct{})
		defer close(forever)
		go func() {
			db.CloseWithin(func() { <-forever }, time.Millisecond)
			close(passed)
		}()
		came(t, passed)
	})
	t.Run("B12", func(t *testing.T) {
		// つなぐ所から答えない DB と、つながるのに問い合わせに答えない DB。
		for _, mark := range []string{"raisechat", "ping"} {
			s, log := newSite(t), captureLogs(t)
			s.cfg.DatabaseURL += "&connect_timeout=1" // 本番の 10 秒は、db のテストが数を確かめる
			seen := s.db.muteAt(mark)
			_, done := s.start(t)
			came(t, seen)
			if err := result(t, done); !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("%s：失敗 = %v、ほしいのは時間切れ", mark, err)
			}
			if len(log.Find(slog.LevelInfo, stopEarly)) != 0 {
				t.Errorf("%s：合図が来ていないのに、止めた扱いになりました", mark)
			}
		}
	})
	t.Run("B13", func(t *testing.T) {
		f := newFakeS3(t)
		f.put = func(http.ResponseWriter) { f.exists = true }
		target := patrolTargets(nil, nil, openStore(t, fakeConfig(f)), defaultPatrolEvery)[atStorage]
		ctx, signal := context.WithCancel(t.Context())
		first := target.First
		target.First = func(cctx context.Context) error {
			err := first(cctx)
			signal() // 作り終えて、見回りに返る直前の合図
			return err
		}
		log := captureLogs(t)
		patrol.New(target).First(ctx)
		if len(log.Records()) != 1 || len(log.Find(slog.LevelWarn, bucketMade)) != 1 {
			t.Errorf("記録が、作った Warn の 1 件ではありません\n%s", log.Dump())
		}

		// 置き場は作ったが、返事が届く前に札が切れた（合図でも、声かけの期限でも同じ形）。
		lost := newFakeS3(t)
		ctx, signal = context.WithCancel(t.Context())
		lost.put = func(w http.ResponseWriter) {
			lost.exists = true
			signal()
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		log = captureLogs(t)
		patrol.New(patrolTargets(nil, nil, openStore(t, fakeConfig(lost)), defaultPatrolEvery)[atStorage]).First(ctx)
		if len(log.Records()) != 1 || len(log.Find(slog.LevelWarn, bucketMade)) != 1 {
			t.Errorf("返事が失われた時：記録が、作った Warn の 1 件ではありません\n%s", log.Dump())
		}
	})
	// 起動の時から Redis と置き場が止まっていても起動し、戻ったら気づく（守3・P3）。
	t.Run("P3", func(t *testing.T) {
		s, log := newSite(t), captureLogs(t)
		s.every = patrolEvery{db: time.Minute, redis: 20 * time.Millisecond, storage: 20 * time.Millisecond}
		s.redis.cut()
		s.store.cut()
		signal, done := s.start(t)
		log.waitFor(t, slog.LevelInfo, listening, 1)
		s.redis.heal()
		s.store.heal()
		log.waitFor(t, slog.LevelInfo, redisUp, 1)
		log.waitFor(t, slog.LevelInfo, storageUp, 1)
		signal()
		if err := result(t, done); err != nil {
			t.Errorf("失敗で終わりました: %v", err)
		}
		log.quiet(t, redisDown, storageDown)
		for _, msg := range []string{redisDown, storageDown} {
			if n := len(log.Find(slog.LevelError, msg)); n != 1 {
				t.Errorf("「%s」= %d 件、ほしいのは 1", msg, n)
			}
		}
	})
}
