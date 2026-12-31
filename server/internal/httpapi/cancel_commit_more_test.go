package httpapi

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testredis"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-47：cancel_commit_test.go の続き。DB 設計書 5.1 の表のうち、D2 の ⓪・D4 の「入れ終わる前に行が消えていた」・
// 「ready にする」の確定のあとの打ち切り・アバター・d（サーバーを止め始める）を、1 マス 1 本で確かめる。
// 道具（cxEnv・cxCase・cxPlan・cxProbe）は cancel_commit_harness_test.go にある。

// ---------------------------------------------------------------------------------------------
// 本物のサーバーで、止め始めるところを選べる呼び出し（d）
// ---------------------------------------------------------------------------------------------

// cxServeWithShutdown は、c を本物の http.Server（httptest）で 1 回流し、途中で Shutdown を始める。
//   - fireBefore が true なら、ハンドラーに入った直後（本文・札を読む前＝⓪）に止め始める。
//   - fireWhen が true を返した文を送る瞬間にも止め始める（1 回だけ）。
//   - hook は、文を送る瞬間ごとに呼ばれる（行を消すなどの仕込み用）。
//
// 呼び出しの札は打ち切られない（Shutdown は、動いている呼び出しの札を切らない）ので、呼び出しは最後まで続く。
// 返すのは、返事の番号と本文。Shutdown が呼び出しのあとに返ることも確かめる。
func cxServeWithShutdown(t *testing.T, c cxCase, h http.Handler, fireBefore bool, fireWhen func(i int, sql string) bool,
	hook func(i int, sql string, ctx context.Context, conn *pgx.Conn)) (int, string) {
	t.Helper()
	_, cancel := context.WithCancel(context.Background()) // 打ち切りの口（この関数では使わない）
	defer cancel()
	p := &cxProbe{cancel: cancel}

	var srv *httptest.Server
	started := make(chan struct{})
	shutdownDone := make(chan error, 1)
	shutCtx := testwait.Context(t) // 見切り（合否ではない）
	var once sync.Once
	fire := func() {
		once.Do(func() {
			go func() { shutdownDone <- srv.Config.Shutdown(shutCtx) }()
			select {
			case <-started: // 止め始めたことが見えてから、続ける
			case <-testwait.After(): // 見切り（合否ではない）
			}
		})
	}
	srv = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fireBefore {
			fire()
		}
		h.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), cxProbeKey{}, p)))
	}))
	srv.Config.RegisterOnShutdown(func() { close(started) })
	srv.Start()
	defer srv.Close()

	p.onStart = func(i int, sql string, ctx context.Context, conn *pgx.Conn) {
		if hook != nil {
			hook(i, sql, ctx, conn)
		}
		if fireWhen != nil && fireWhen(i, sql) {
			fire()
		}
	}

	var body io.Reader = http.NoBody
	if c.body != nil {
		body = bytes.NewReader(c.body)
	}
	req, err := http.NewRequestWithContext(context.Background(), c.method, srv.URL+c.path, body)
	if err != nil {
		t.Fatal(err)
	}
	if c.ctype != "" {
		req.Header.Set("Content-Type", c.ctype)
	}
	if c.who.c != nil {
		req.AddCookie(c.who.c)
		for k, v := range expectHeader(c.who.id) {
			req.Header.Set(k, v)
		}
	}
	cl := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := cl.Do(req)
	if err != nil {
		t.Fatalf("止め始めたあとの呼び出しが失敗しました: %v", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	select {
	case err := <-shutdownDone:
		if err != nil {
			t.Errorf("Shutdown = %v", err)
		}
	case <-testwait.After(): // 見切り（合否ではない）
		t.Error("Shutdown が見切りまで返りません")
	}
	return resp.StatusCode, string(b)
}

// ---------------------------------------------------------------------------------------------
// F：D1 の d（止める）を、D1-1・D1-2・D1-3・D2 の全部の操作で
// ---------------------------------------------------------------------------------------------

// TestCancelShutdownAllOps は、DB 設計書 5.1 D1・D2 の d の列：止め始めても、続く（確定し、知らせが届き、返事は成功）。
// 止め始める場所は、⓪（本文を読む前）・①（確定の前の最初の SQL）・③（確定を送る瞬間）・④（知らせる相手を調べる瞬間）。
func TestCancelShutdownAllOps(t *testing.T) {
	e := newCxEnv(t)
	for _, op := range cxKillOps() {
		t.Run(op.name, func(t *testing.T) {
			sh := e.shapeOf(t, op)
			type point struct {
				name       string
				before     bool
				idx        int // -1 なら、idx では止め始めない
				applicable bool
			}
			first := -1 // ①：確定の前の最初の SQL
			if sh.hasTx() && sh.begin+1 < sh.commits[0] {
				first = sh.begin + 1
			} else if !sh.hasTx() && sh.write() >= 1 {
				first = sh.write() - 1
			}
			points := []point{
				{"⓪d 本文・札を読む前", true, -1, true},
				{"①d 確定の前の最初の SQL", false, first, first >= 0},
				{"③d 確定を送る瞬間", false, sh.write(), true},
				{"④d 知らせる相手を調べる瞬間", false, sh.write() + 1, sh.write()+1 <= sh.last},
			}
			for _, pt := range points {
				t.Run(pt.name, func(t *testing.T) {
					if !pt.applicable {
						t.Skip("起きない：その段階に当たる SQL がない")
					}
					en := e.fresh(t)
					c := op.make(t, en)
					before := c.state()
					subs := map[string]*realtime.Subscriber{}
					for _, o := range c.others {
						subs["other-"+itoa(o.id)] = en.hub.Subscribe(o.id, "cx-sd-"+itoa(o.id))
					}
					defer func() {
						for _, s := range subs {
							en.hub.Unsubscribe(s)
						}
					}()
					fireWhen := func(i int, _ string) bool { return !pt.before && i == pt.idx }
					en.log.Reset()
					code, body := cxServeWithShutdown(t, c, en.h, pt.before, fireWhen, nil)
					if code != c.okCode {
						t.Errorf("返事 = %d（%s）、ほしいのは %d", code, body, c.okCode)
					}
					if after := c.state(); after == before {
						t.Errorf("確定するはずが、結果が変わっていません（%s）", before)
					}
					for name, s := range subs {
						if len(cxDrain(s)) == 0 {
							t.Errorf("「%s」に確定の知らせが届いていません", name)
						}
					}
					en.wantNoFailure(t, pt.name)
				})
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// A：D2 の ⓪（本文・札を読む前）
// ---------------------------------------------------------------------------------------------

// TestCancelD2Zero は、D2 の ⓪ の行：
//   - a：読んでいる途中で去った → 499。何も変わらない（ログアウト：札は消えず、線も閉じない。ログイン・登録：札も人もできない）。
//   - b：DB が使えない → 500・Error。
//
// d（止める）は TestCancelShutdownAllOps の「⓪d」。呼び出しの前に去った（⓪a の前半）は TestCancelD2StageA。
func TestCancelD2Zero(t *testing.T) {
	e := newCxEnv(t)
	for _, op := range cxOpsD2 {
		t.Run(op.name, func(t *testing.T) {
			t.Run("⓪a 本文を読んでいる途中で去った", func(t *testing.T) {
				en := e.fresh(t)
				c := op.make(t, en)
				before := c.state()
				var line *realtime.Subscriber
				if c.lineKey != "" {
					line = en.hub.Subscribe(c.who.id, c.lineKey)
					defer en.hub.Unsubscribe(line)
				}
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				req := c.request(ctx)
				if c.body != nil {
					// 本文を読もうとした瞬間に去る。
					req.Body = newCancelReader(func() { cancel() })
					req.ContentLength = -1
				} else {
					// 本文のない操作（ログアウト）は、呼び出しの前に去ったのと同じ瞬間。
					cancel()
				}
				en.log.Reset()
				rec := httptest.NewRecorder()
				en.h.ServeHTTP(rec, req)
				if rec.Code != 499 || rec.Body.Len() != 0 {
					t.Errorf("返事 = %d %q、499（中身なし）のはず", rec.Code, rec.Body.String())
				}
				if after := c.state(); after != before {
					t.Errorf("何も変わらないはずが、結果が変わりました（%s → %s）", before, after)
				}
				if sessionCookie(rec) != nil {
					t.Error("打ち切られたのに、札の Cookie を書いています")
				}
				if line != nil {
					select {
					case <-line.Done():
						t.Errorf("ログアウトが済んでいないのに線が閉じました（理由 %v）", line.Reason())
					default:
					}
				}
				en.wantGone(t, op.name+"・⓪a")
			})
			t.Run("⓪b DB が使えない", func(t *testing.T) {
				en := newCxEnv(t) // つなぎの束を閉じるので、ほかの場面と共有しない
				c := op.make(t, en)
				var line *realtime.Subscriber
				if c.lineKey != "" {
					line = en.hub.Subscribe(c.who.id, c.lineKey)
					defer en.hub.Unsubscribe(line)
				}
				en.pool.Close()
				res := en.exec(t, c, false, nil)
				if res.rec.Code != http.StatusInternalServerError {
					t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
				}
				en.wantError(t, op.name+"・⓪b")
				if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
					t.Error("相手は去っていないのに、打ち切りの Info が出ています")
				}
				if sessionCookie(res.rec) != nil && c.path != "/api/logout" {
					t.Error("失敗したのに、札の Cookie を書いています")
				}
				if line != nil {
					select {
					case <-line.Done():
						t.Errorf("DB が使えないのに線が閉じました（理由 %v）", line.Reason())
					default:
					}
				}
			})
		})
	}
}

// ---------------------------------------------------------------------------------------------
// アップロードの 2 種（添付・アバター）
// ---------------------------------------------------------------------------------------------

// cxUp は、D4 の 2 種類のアップロード。
type cxUp struct {
	name string
	// 呼び出しと、押した人。
	mk func(t *testing.T, e cxEnv) (cxCase, memP, string)
	// 行の数。
	rows func(t *testing.T, e cxEnv, uid int64) int
	// 行を、別のつなぎから消す SQL（引数は人の番号）。
	deleteRow string
	// 段階の位置（dry run の形から）。
	insertStart func(sh cxShape) int // 行を入れる文（確定）を送る位置
	insertEnd   func(sh cxShape) int // 行を入れる文が終わる位置
	readyBegin  func(sh cxShape) int // 「ready にする」の最初の位置
	readyLast   func(sh cxShape) int // 「ready にする」が確定する最後の位置
	// 「ready にする」で DB のつなぎを切る位置。
	readyAbort func(sh cxShape) int
	// どの書きこみもトランザクションを使わない（アバター）。
	noTx bool
	// 行が消えていたことを作る位置。
	goneAt func(sh cxShape) int
	// 行が消えていたときの返事の番号（「今のまま」。添付は 404、アバターは 409 avatar_upload_unavailable）。
	goneCode int
	// ready のあとの行の数（確定してしまったあと）。
	readyRows func(t *testing.T, e cxEnv, uid int64) int
}

func cxAttachUp() cxUp {
	return cxUp{
		name: "添付",
		mk: func(t *testing.T, e cxEnv) (cxCase, memP, string) {
			c, key, p := cxUploadCase(t, e)
			return c, p, key
		},
		rows:      func(t *testing.T, e cxEnv, uid int64) int { return e.attachRows(t, uid) },
		deleteRow: `DELETE FROM attachments WHERE uploader_id = $1`,
		goneCode:  http.StatusNotFound,
		// 添付：行を入れる確定が最初の commit、ready にする 1 文が最後の文。
		insertStart: func(sh cxShape) int { return sh.commits[0] },
		insertEnd:   func(sh cxShape) int { return sh.commits[0] },
		readyBegin:  func(sh cxShape) int { return sh.last },
		readyLast:   func(sh cxShape) int { return sh.last },
		readyAbort:  func(sh cxShape) int { return sh.last },
		goneAt:      func(sh cxShape) int { return sh.last },
		readyRows: func(t *testing.T, e cxEnv, uid int64) int {
			return wsCount(t, e.pool, `SELECT count(*) FROM attachments WHERE uploader_id = $1 AND ready`, uid)
		},
	}
}

func cxAvatarUp() cxUp {
	return cxUp{
		name: "アバター",
		mk: func(t *testing.T, e cxEnv) (cxCase, memP, string) {
			p := e.newPerson(t, "active")
			return cxCase{
				method: http.MethodPost, path: "/api/me/avatar-uploads", ctype: "application/octet-stream", who: p, expectUser: true,
				body:   prfPNG(10, 10),
				okCode: http.StatusCreated,
				state:  cxCount(t, e, `SELECT count(*) FROM avatar_uploads WHERE user_id = $1`, p.id),
			}, p, ""
		},
		rows: func(t *testing.T, e cxEnv, uid int64) int {
			return wsCount(t, e.pool, `SELECT count(*) FROM avatar_uploads WHERE user_id = $1`, uid)
		},
		deleteRow: `DELETE FROM avatar_uploads WHERE user_id = $1`,
		goneCode:  http.StatusConflict,
		// アバター：番号を取る 1 文・行を入れる 1 文・「ready にする」1 文（最後の文）。どれもトランザクションを使わない。
		insertStart: func(sh cxShape) int { return sh.last - 1 },
		insertEnd:   func(sh cxShape) int { return sh.last - 1 },
		readyBegin:  func(sh cxShape) int { return sh.last },
		readyLast:   func(sh cxShape) int { return sh.last },
		readyAbort:  func(sh cxShape) int { return sh.last },
		goneAt:      func(sh cxShape) int { return sh.last },
		noTx:        true,
		readyRows: func(t *testing.T, e cxEnv, uid int64) int {
			return wsCount(t, e.pool, `SELECT count(*) FROM avatar_uploads WHERE user_id = $1 AND ready`, uid)
		},
	}
}

func cxUps() []cxUp { return []cxUp{cxAttachUp(), cxAvatarUp()} }

// cxUpShape は、アップロードの形を取り、期待する形（行を入れる文・ready にする tx）になっていることを確かめる。
func cxUpShape(t *testing.T, e cxEnv, up cxUp) cxShape {
	t.Helper()
	en := e.fresh(t)
	c, _, _ := up.mk(t, en)
	sh := en.dry(t, c)
	t.Logf("%sのアップロードが送った文の並び（begin=%d・commit=%v・最後=%d）:\n  %s", up.name, sh.begin, sh.commits, sh.last, strings.Join(sh.seq, "\n  "))
	if up.noTx {
		if sh.hasTx() || sh.last < 2 || !strings.Contains(sh.seq[sh.last-2], "nextval") ||
			!strings.Contains(sh.seq[sh.last-1], "INSERT INTO avatar_uploads") || !strings.Contains(sh.seq[sh.last], "SET ready = true") {
			t.Fatalf("%sのアップロードの文の並びが、想定した形（番号・行を入れる・ready にする、の 1 文ずつ）ではありません", up.name)
		}
		return sh
	}
	if len(sh.commits) < 1 || sh.begin < 1 {
		t.Fatalf("%sのアップロードの文の並びが、想定した形（行を入れる文と ready にする文）ではありません", up.name)
	}
	return sh
}

// ---------------------------------------------------------------------------------------------
// D・C：アバターの各段階（添付は TestCancelD4Upload）
// ---------------------------------------------------------------------------------------------

// TestCancelD4Avatar は、D4 のアバターの a の列：
//   - ⓪ 本文を読む前・読んでいる途中：499。何も残らない。
//   - 行を入れる文を送る瞬間：最後までやる（行ができる）→ 置き場への書きこみが打ち切りで失敗して、行を消す → 499。
//   - 置き場に入れる途中：行を消す → 499。
//   - ready にする 1 文：送る瞬間・終わった瞬間に去ったら、確定してしまった：アバターはすぐ消し（discard）、499。
//
// 置き場にファイルが残っていても、その名前は消す待ち行列（file_deletions）に入っていること。
func TestCancelD4Avatar(t *testing.T) {
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	up := cxAvatarUp()
	sh := cxUpShape(t, e, up)
	type stage struct {
		name         string
		pre          bool
		plan         cxPlan
		committedRow bool // 行を入れる文の終わりに、別のつなぎから行が見えること
	}
	stages := []stage{
		{name: "⓪a 呼び出しの前に去った", pre: true},
		{name: "行を入れる文を送る瞬間に去った", plan: cxCancelAtStart(up.insertStart(sh)), committedRow: true},
		{name: "置き場に入れる途中（行を入れたあと）に去った", plan: cxCancelAtEnd(up.insertEnd(sh))},
		{name: "ready にする確定を送る瞬間に去った（確定してしまう）", plan: cxCancelAtStart(up.readyLast(sh))},
		{name: "ready にする確定が終わった瞬間に去った（確定のあとで気づく）", plan: cxCancelAtEnd(up.readyLast(sh))},
	}
	for _, st := range stages {
		t.Run(st.name, func(t *testing.T) {
			en := e.fresh(t)
			c, p, _ := up.mk(t, en)
			keysBefore := en.store.Keys()
			plan := st.plan
			sawRow := -1
			if st.committedRow {
				inner := plan
				plan = func(pr *cxProbe) {
					inner(pr)
					prev := pr.onEnd
					pr.onEnd = func(i int, sql string) {
						if prev != nil {
							prev(i, sql)
						}
						if i == up.insertEnd(sh) {
							sawRow = wsCount(t, en.admin, `SELECT count(*) FROM avatar_uploads WHERE user_id = $1`, p.id)
						}
					}
				}
			}
			res := en.exec(t, c, st.pre, plan)
			if res.rec.Code != 499 {
				t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
			}
			if n := up.rows(t, en, p.id); n != 0 {
				t.Errorf("アバターの保存前の行が %d 残っています（消すはず）", n)
			}
			if st.committedRow && sawRow != 1 {
				t.Errorf("行を入れる文の終わりに見えた行 = %d、ほしいのは 1（最後までやる）", sawRow)
			}
			for _, k := range cxNewKeys(keysBefore, en.store.Keys()) {
				if n := wsCount(t, en.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, k); n != 1 {
					t.Errorf("置き場に残ったファイル %s が、消す待ち行列にありません", k)
				}
			}
			en.wantGone(t, st.name)
		})
	}

	// ⓪a 本文を読んでいる途中で去った（D）。
	t.Run("⓪a 本文を読んでいる途中で去った", func(t *testing.T) {
		en := e.fresh(t)
		c, p, _ := up.mk(t, en)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		req := c.request(ctx)
		req.Body = newCancelReader(func() { cancel() })
		req.ContentLength = -1
		en.log.Reset()
		rec := httptest.NewRecorder()
		en.h.ServeHTTP(rec, req)
		if rec.Code != 499 {
			t.Errorf("返事 = %d（%s）、ほしいのは 499", rec.Code, rec.Body.String())
		}
		if n := up.rows(t, en, p.id); n != 0 {
			t.Errorf("行が %d 残っています", n)
		}
		en.wantGone(t, "アバター・本文を読んでいる途中")
	})

	// b：番号を取る文で DB のつなぎが切れた：500・Error。本文は読み捨ててから返す（読み残すと、つなぎが切れて返事が届かない）。
	t.Run("b 番号を取る文で DB のつなぎが切れた", func(t *testing.T) {
		en := e.fresh(t)
		c, p, _ := up.mk(t, en)
		res := en.exec(t, c, false, en.killAtStart(t, sh.last-2))
		if res.rec.Code != http.StatusInternalServerError {
			t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
		}
		if n := up.rows(t, en, p.id); n != 0 {
			t.Errorf("行が %d つ残った", n)
		}
		en.wantError(t, "アバターの番号を取る文")
	})
	// b：行を入れる文・ready にする確定で DB のつなぎが切れた：500・Error。
	t.Run("b 行を入れる文で DB のつなぎが切れた", func(t *testing.T) {
		en := e.fresh(t)
		c, _, _ := up.mk(t, en)
		res := en.exec(t, c, false, en.killAtStart(t, up.insertStart(sh)))
		if res.rec.Code != http.StatusInternalServerError {
			t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
		}
		en.wantError(t, "アバターの行を入れる文")
	})
	t.Run("b ready にする文で DB のつなぎが切れた", func(t *testing.T) {
		en := e.fresh(t)
		c, p, _ := up.mk(t, en)
		res := en.exec(t, c, false, en.killAtStart(t, up.readyAbort(sh)))
		if res.rec.Code != http.StatusInternalServerError {
			t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
		}
		en.wantError(t, "アバターの ready にする")
		// 「行を消す → 500」：結果が分からないとき以外は、ファイルのない行を残さない。ここでは、残った行があれば消す待ち行列に名前があることを確かめる。
		if n := up.readyRows(t, en, p.id); n != 0 {
			t.Errorf("ready の行が %d 残っています", n)
		}
	})
}

// ---------------------------------------------------------------------------------------------
// C：添付で、確定してしまったあとに打ち切りに気づく
// ---------------------------------------------------------------------------------------------

// TestCancelD4AttachReadyCommitted は、D4 の「ready にする」の a の後半（添付）：確定してしまった（確定のあとで打ち切りに気づいた）。
// 添付は、送っていない添付として 24 時間で片づく（行は残り ready のまま）。返事は成功の番号のまま。
func TestCancelD4AttachReadyCommitted(t *testing.T) {
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	up := cxAttachUp()
	sh := cxUpShape(t, e, up)
	en := e.fresh(t)
	c, p, _ := up.mk(t, en)
	res := en.exec(t, c, false, cxCancelAtEnd(up.readyLast(sh)))
	if res.rec.Code != http.StatusCreated {
		t.Errorf("返事 = %d（%s）、成功の番号 201 のまま のはず", res.rec.Code, res.rec.Body.String())
	}
	if n := up.readyRows(t, en, p.id); n != 1 {
		t.Errorf("ready の行 = %d、ほしいのは 1（送っていない添付として 24 時間で片づく）", n)
	}
	en.wantNoFailure(t, "添付・確定のあとで打ち切りに気づいた")
}

// ---------------------------------------------------------------------------------------------
// D：本文が壊れている（⓪b）・「×」を ⓪ で
// ---------------------------------------------------------------------------------------------

type cxBrokenBody struct{}

func (cxBrokenBody) Read([]byte) (int, error) { return 0, errors.New("unexpected EOF") }
func (cxBrokenBody) Close() error             { return nil }

// TestCancelD4BodyBroken は、D4 ⓪b：本文が壊れている（読み切れない。相手は去っていない）→ 400「送られた内容を読めません」。
// 何も残らない。Error は書かない・打ち切りの Info も出さない。添付・アバターの両方。
func TestCancelD4BodyBroken(t *testing.T) {
	e := newCxEnv(t)
	for _, up := range cxUps() {
		t.Run(up.name, func(t *testing.T) {
			en := e.fresh(t)
			c, p, _ := up.mk(t, en)
			req := c.request(context.Background())
			req.Body = cxBrokenBody{}
			req.ContentLength = -1
			en.log.Reset()
			rec := httptest.NewRecorder()
			en.h.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Errorf("返事 = %d（%s）、ほしいのは 400", rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), "送られた内容を読めません") {
				t.Errorf("返事に「送られた内容を読めません」がありません: %s", rec.Body.String())
			}
			if n := up.rows(t, en, p.id); n != 0 {
				t.Errorf("行が %d 残っています", n)
			}
			en.wantNoFailure(t, up.name+"・本文が壊れている")
			if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
				t.Error("相手は去っていないのに、打ち切りの Info が出ています")
			}
		})
	}
}

// TestCancelD4AttachCancelAtZero は、D4 の a'（「×」）の ⓪：本文を読んでいる途中に、取り消しを送ってから去る。
// 499。行は残らない。取り消しの記録が残るので、あとから届いた同じ合言葉のアップロードも断る（404）。
func TestCancelD4AttachCancelAtZero(t *testing.T) {
	e := newCxEnv(t)
	en := e.fresh(t)
	c, key, p := cxUploadCase(t, en)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := c.request(ctx)
	req.Body = newCancelReader(func() {
		rec := call(t, en.h, http.MethodPost, "/api/attachment-uploads/"+key+"/cancel", nil, p.c, nil)
		if rec.Code != http.StatusNoContent {
			t.Errorf("取り消し = %d", rec.Code)
		}
		cancel()
	})
	req.ContentLength = -1
	en.log.Reset()
	rec := httptest.NewRecorder()
	en.h.ServeHTTP(rec, req)
	if rec.Code != 499 {
		t.Errorf("返事 = %d（%s）、ほしいのは 499", rec.Code, rec.Body.String())
	}
	if n := en.attachRows(t, p.id); n != 0 {
		t.Errorf("添付の行が %d 残っています", n)
	}
	again := c.serve(en.h, context.Background())
	atxWantCode(t, "取り消したあとの同じ合言葉", again, http.StatusNotFound, codeNotFound)
}

// ---------------------------------------------------------------------------------------------
// B：入れ終わる前に行が消えていた
// ---------------------------------------------------------------------------------------------

// cxGone は、「入れ終わる前に行が消えていた」を作る見張りの記録。
type cxGone struct {
	key            string // 置き場に入ったファイルの名前
	sawEnqueue     bool   // 待ち行列に入れる文が見えたか
	storeAtEnqueue bool   // その文を送る瞬間に、置き場にファイルがまだあったか
}

// goneHook は、行を消す位置で、別のつなぎから行を消す（消すときの自動の待ち行列入れも取り消す。入れ直しを自分の手でさせるため）。
// 待ち行列に入れる文（file_deletions を含む文）を送る瞬間には、置き場にまだファイルがあるかを記録して、extra を呼ぶ。
func (e cxEnv) goneHook(t *testing.T, up cxUp, uid int64, keysBefore []string, goneIdx int, g *cxGone,
	beforeEnqueue func(), onEnqueue func(i int, conn *pgx.Conn)) func(i int, sql string, ctx context.Context, conn *pgx.Conn) {
	return func(i int, sql string, _ context.Context, conn *pgx.Conn) {
		switch {
		case i == goneIdx:
			keys := cxNewKeys(keysBefore, e.store.Keys())
			if len(keys) != 1 {
				t.Errorf("置き場に新しく入ったファイル = %v、1 つのはず", keys)
				return
			}
			g.key = keys[0]
			if _, err := e.admin.Exec(context.Background(), up.deleteRow, uid); err != nil {
				t.Errorf("行を消せません: %v", err)
			}
			// 行を消すと、仕掛けが名前を待ち行列に入れる。入れ直しのテストなので、いったん外す。
			if _, err := e.admin.Exec(context.Background(), `DELETE FROM file_deletions WHERE object_key = $1`, g.key); err != nil {
				t.Errorf("待ち行列から外せません: %v", err)
			}
			if beforeEnqueue != nil {
				beforeEnqueue()
			}
		case g.key != "" && !g.sawEnqueue && strings.Contains(sql, "file_deletions"):
			g.sawEnqueue = true
			_, g.storeAtEnqueue = e.store.Get(g.key)
			if onEnqueue != nil {
				onEnqueue(i, conn)
			}
		}
	}
}

// TestCancelD4RowGone は、D4 の最後の行「入れ終わる前に行が消えていた」（添付・アバター）：
//   - 待ち行列に入れ直してから、置き場から消す → 404（今のまま）。入れる文を送る瞬間は、まだ置き場にファイルがある（順番）。
//   - a・a'：入れ直しの文を送る瞬間に去っても、同じ（待ち行列に入る・置き場から消える）。
//   - b：置き場から消せなくても、名前は待ち行列にある。待ち行列に入れる文が失敗したら 500・Error。
//   - d：止め始めても、待ち行列に入り、置き場から消える。
func TestCancelD4RowGone(t *testing.T) {
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	for _, up := range cxUps() {
		t.Run(up.name, func(t *testing.T) {
			sh := cxUpShape(t, e, up)
			goneIdx := up.goneAt(sh)
			queued := func(en cxEnv, key string) int {
				return wsCount(t, en.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, key)
			}
			// 1 回流す共通の部分。
			run := func(t *testing.T, en cxEnv, beforeEnqueue func(), onEnqueue func(i int, conn *pgx.Conn), pre func(p *cxProbe)) (*cxGone, cxResult, memP) {
				c, p, _ := up.mk(t, en)
				g := &cxGone{}
				hook := en.goneHook(t, up, p.id, en.store.Keys(), goneIdx, g, beforeEnqueue, onEnqueue)
				res := en.exec(t, c, false, func(pr *cxProbe) {
					pr.onStart = func(i int, sql string, ctx context.Context, conn *pgx.Conn) {
						hook(i, sql, ctx, conn)
					}
					if pre != nil {
						pre(pr)
					}
				})
				return g, res, p
			}

			t.Run("待ち行列に入れ直してから、置き場から消す → 404", func(t *testing.T) {
				en := e.fresh(t)
				g, res, p := run(t, en, nil, nil, nil)
				if res.rec.Code != up.goneCode {
					t.Errorf("返事 = %d（%s）、ほしいのは %d", res.rec.Code, res.rec.Body.String(), up.goneCode)
				}
				if !g.sawEnqueue {
					t.Fatal("名前を待ち行列に入れる文が見えません（入れ直していない）")
				}
				if !g.storeAtEnqueue {
					t.Error("待ち行列に入れる前に、置き場から消しています（順番が逆）")
				}
				if n := queued(en, g.key); n != 1 {
					t.Errorf("名前が待ち行列に %d 件（1 件のはず）", n)
				}
				if _, ok := en.store.Get(g.key); ok {
					t.Error("置き場にファイルが残っています（消すはず）")
				}
				if up.rows(t, en, p.id) != 0 {
					t.Error("行が残っています")
				}
			})
			t.Run("b 置き場から消せなくても、名前は待ち行列にある", func(t *testing.T) {
				en := e.fresh(t)
				en.store.SetFail(false, false, false)
				g, res, _ := run(t, en, func() { en.store.SetFail(false, false, true) }, nil, nil)
				defer en.store.SetFail(false, false, false)
				if !g.sawEnqueue {
					t.Fatal("名前を待ち行列に入れる文が見えません")
				}
				if n := queued(en, g.key); n != 1 {
					t.Errorf("消せなかったのに、名前が待ち行列に %d 件（1 件のはず）", n)
				}
				if res.rec.Code != up.goneCode {
					t.Errorf("置き場から消せなかったときの返事 = %d（%s）、表の番号は %d（今のまま）", res.rec.Code, res.rec.Body.String(), up.goneCode)
				}
			})
			t.Run("b 待ち行列に入れる文だけ失敗：置き場から消せていれば害なし（返事は今のまま・Error なし）", func(t *testing.T) {
				en := e.fresh(t)
				g, res, _ := run(t, en, nil, func(_ int, conn *pgx.Conn) { en.terminate(t, conn) }, nil)
				if !g.sawEnqueue {
					t.Fatal("名前を待ち行列に入れる文が見えません")
				}
				if _, ok := en.store.Get(g.key); ok {
					t.Error("置き場にファイルが残っています（消せるはず）")
				}
				if res.rec.Code != up.goneCode {
					t.Errorf("返事 = %d（%s）、ほしいのは %d", res.rec.Code, res.rec.Body.String(), up.goneCode)
				}
				en.wantNoFailure(t, "待ち行列だけ失敗")
			})
			t.Run("b 待ち行列にも置き場からも消せない：Error を書く（ファイルが残る）", func(t *testing.T) {
				en := e.fresh(t)
				defer en.store.SetFail(false, false, false)
				g, _, _ := run(t, en, func() { en.store.SetFail(false, false, true) }, func(_ int, conn *pgx.Conn) { en.terminate(t, conn) }, nil)
				if !g.sawEnqueue {
					t.Fatal("名前を待ち行列に入れる文が見えません")
				}
				if _, ok := en.store.Get(g.key); !ok {
					t.Error("消せないはずのファイルが置き場にありません")
				}
				en.wantError(t, "両方できなかった")
			})
			t.Run("a 入れ直しの文を送る瞬間に去った → 同じく待ち行列に入り、置き場から消える", func(t *testing.T) {
				en := e.fresh(t)
				g, res, _ := run(t, en, nil, nil, func(pr *cxProbe) {
					hook := pr.onStart
					pr.onStart = func(i int, sql string, ctx context.Context, conn *pgx.Conn) {
						hook(i, sql, ctx, conn)
						if strings.Contains(sql, "file_deletions") {
							pr.cancel()
						}
					}
				})
				if !g.sawEnqueue {
					t.Fatal("名前を待ち行列に入れる文が見えません")
				}
				if n := queued(en, g.key); n != 1 {
					t.Errorf("去ったときも、名前が待ち行列に %d 件（1 件のはず）", n)
				}
				if _, ok := en.store.Get(g.key); ok {
					t.Error("置き場にファイルが残っています（消すはず）")
				}
				// 相手が去っていれば、断り（404・409）も見張りが 499 にする（機能定義書 2.5）。
				if res.rec.Code != 499 {
					t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
				}
				en.wantGone(t, "行が消えていた・去った")
			})
			t.Run("d 止め始めても、待ち行列に入り、置き場から消える", func(t *testing.T) {
				en := e.fresh(t)
				c, p, _ := up.mk(t, en)
				g := &cxGone{}
				hook := en.goneHook(t, up, p.id, en.store.Keys(), goneIdx, g, nil, nil)
				code, body := cxServeWithShutdown(t, c, en.h, false,
					func(_ int, sql string) bool { return g.key != "" && strings.Contains(sql, "file_deletions") }, hook)
				if code != up.goneCode {
					t.Errorf("返事 = %d（%s）、ほしいのは %d", code, body, up.goneCode)
				}
				if n := queued(en, g.key); n != 1 {
					t.Errorf("名前が待ち行列に %d 件（1 件のはず）", n)
				}
				if _, ok := en.store.Get(g.key); ok {
					t.Error("置き場にファイルが残っています（消すはず）")
				}
			})
		})
	}
}

// ---------------------------------------------------------------------------------------------
// E：D3 ログインの Redis の頼みの段階 × a・b・f の、返事と記録の対応
// ---------------------------------------------------------------------------------------------

// cxEvalHook は、台本（EVAL・EVALSHA）の頼みを数えて、n 番目の直前に act を呼ぶ redis.Hook（auth の cancel_stages_test.go と同じ作り）。
// script.Run は、Redis が台本を覚えていない（EVALSHA が NOSCRIPT で断られた）ときだけ EVAL で頼み直す。
// その頼み直しは同じ段階なので数えず、act も呼ばない（先に動いたテストが台本を覚えさせたかどうかで、段階がずれないように）。
// 裏で別の台本が同時に来ても取りちがえないよう、断られた台本を名前（sha）ごとに数えて覚える（cxRetries）。
type cxEvalHook struct {
	mu      sync.Mutex
	n       int
	retries cxRetries
	act     func(i int) error
}

// cxRetries は、NOSCRIPT で断られた台本の名前（sha）ごとの、まだ来ていない頼み直しの数（auth の evalRetries と同じ作り）。
// 同じ台本が 2 つの流れで同時に断られることもあるので、旗ではなく数で持つ。呼ぶ側が mu を持って使う。
type cxRetries map[string]int

// isRetry は、この頼みが NOSCRIPT のあとの頼み直しの EVAL なら、覚えた数を 1 つ減らして true を返す。
func (r *cxRetries) isRetry(cmd redis.Cmder) bool {
	args := cmd.Args()
	if cmd.Name() != "eval" || len(args) < 2 || *r == nil {
		return false
	}
	body, _ := args[1].(string)
	sum := sha1.Sum([]byte(body))
	sha := hex.EncodeToString(sum[:])
	if (*r)[sha] == 0 {
		return false
	}
	(*r)[sha]--
	return true
}

// noteNoScript は、EVALSHA が NOSCRIPT で断られたら、その台本の頼み直しが 1 つ来ると覚える。
func (r *cxRetries) noteNoScript(cmd redis.Cmder, err error) {
	args := cmd.Args()
	if cmd.Name() != "evalsha" || len(args) < 2 || !redis.HasErrorPrefix(err, "NOSCRIPT") {
		return
	}
	sha, _ := args[1].(string)
	if *r == nil {
		*r = cxRetries{}
	}
	(*r)[strings.ToLower(sha)]++
}

func (h *cxEvalHook) DialHook(next redis.DialHook) redis.DialHook { return next }
func (h *cxEvalHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		name := cmd.Name()
		if name == "eval" || name == "evalsha" {
			h.mu.Lock()
			if h.retries.isRetry(cmd) {
				// NOSCRIPT のあとの頼み直し：同じ段階なので数えない。
				h.mu.Unlock()
			} else {
				i := h.n
				h.n++
				act := h.act
				h.mu.Unlock()
				if act != nil {
					if err := act(i); err != nil {
						return err
					}
				}
			}
		}
		err := next(ctx, cmd)
		if name == "evalsha" {
			h.mu.Lock()
			h.retries.noteNoScript(cmd, err)
			h.mu.Unlock()
		}
		return err
	}
}
func (h *cxEvalHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (h *cxEvalHook) reset(act func(i int) error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.n, h.act = 0, act
}

// TestCancelD3StageMapping は、D3 の表の「返事と記録」：Redis の頼みの各段階（札を取る・のばす・書く／消す）で、
//   - a 去った → 499・Info（Warn・Error なし）
//   - b 本当の失敗・f Redis 5 秒 → 503・Warn（打ち切りの Info は出ない）
//
// 段階を決めるのは、台本の頼みの番号（auth の TestLoginStagesShape が、3 回であることを確かめている）。
func TestCancelD3StageMapping(t *testing.T) {
	rdb, prefix := testredis.New(t)
	hook := &cxEvalHook{}
	rdb.AddHook(hook)
	e := newCxEnvCfg(t, testServerConfig{failures: auth.NewFailureStore(rdb, prefix)})
	stages := []string{"札を取る・記録を読む", "札をのばす（renew）", "間違いを書く・記録を消す"}
	for i, stage := range stages {
		for _, correct := range []bool{true, false} {
			who := map[bool]string{true: "正しい", false: "間違い"}[correct]
			mk := func(t *testing.T, en cxEnv) cxCase {
				c := cxLoginCase(t, en)
				if !correct {
					var req loginRequest
					_ = json.Unmarshal(c.body, &req)
					req.Password = "chigau-aikotoba"
					c.body = cxJSON(t, req)
					c.okCode = http.StatusUnauthorized
				}
				return c
			}
			t.Run(stage+"・a 去った・"+who, func(t *testing.T) {
				en := e.fresh(t)
				c := mk(t, en)
				res := en.exec(t, c, false, func(p *cxProbe) {
					hook.reset(func(n int) error {
						if n == i {
							p.cancel()
							return context.Canceled
						}
						return nil
					})
				})
				if res.rec.Code != 499 {
					t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
				}
				en.wantGone(t, stage)
			})
			for _, k := range []struct {
				name string
				err  error
			}{{"b 本当の失敗", errors.New("擬似的な Redis の失敗")}, {"f Redis 5 秒", context.DeadlineExceeded}} {
				t.Run(stage+"・"+k.name+"・"+who, func(t *testing.T) {
					en := e.fresh(t)
					c := mk(t, en)
					res := en.exec(t, c, false, func(*cxProbe) {
						hook.reset(func(n int) error {
							if n == i {
								return k.err
							}
							return nil
						})
					})
					if res.rec.Code != http.StatusServiceUnavailable {
						t.Errorf("返事 = %d（%s）、ほしいのは 503", res.rec.Code, res.rec.Body.String())
					}
					if len(en.log.AtLevel(slog.LevelWarn)) == 0 {
						t.Errorf("Warn がありません\n%s", en.log.Dump())
					}
					if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
						t.Error("相手は去っていないのに、打ち切りの Info が出ています")
					}
				})
			}
		}
	}
	hook.reset(nil)
}

// ---------------------------------------------------------------------------------------------
// G：GET /api/me の「札の期限をのばす 1 文」
// ---------------------------------------------------------------------------------------------

// TestCancelD5MeExtend は、DB 設計書 5.1 D5 の最後の決まり：GET /api/me など札を確かめる呼び出しは、札の期限をのばす 1 文を含み、
// D1-3 と同じ扱い（のばす 1 文は、送り始めたら最後までやる。送る前に去ったら、送らない）。
// 時計を 10 日進めて「のばす条件」を満たしてから、のばす 1 文（最初の書きこみ）の前後で去る。
func TestCancelD5MeExtend(t *testing.T) {
	clock := &testClock{now: time.Now().Truncate(time.Second)}
	e := newCxEnvCfg(t, testServerConfig{now: clock.Now})
	expiry := func(t *testing.T, en cxEnv, uid int64) time.Time {
		t.Helper()
		var x time.Time
		if err := en.admin.QueryRow(context.Background(), `SELECT expires_at FROM sessions WHERE user_id = $1`, uid).Scan(&x); err != nil {
			t.Fatal(err)
		}
		return x
	}
	// 10 日後の GET /api/me の呼び出し。
	mk := func(t *testing.T, en cxEnv) (cxCase, memP) {
		p := en.newPerson(t, "active")
		clock.Advance(10 * 24 * time.Hour)
		return cxCase{method: http.MethodGet, path: "/api/me", who: p, okCode: http.StatusOK}, p
	}
	// のばす 1 文の位置：何もせずに 1 回動かして、最初の UPDATE。
	en0 := e.fresh(t)
	c0, _ := mk(t, en0)
	sh := en0.dry(t, c0)
	ext := -1
	for i, q := range sh.seq {
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(q)), "update") {
			ext = i
			break
		}
	}
	if ext < 0 {
		t.Fatalf("10 日後の GET /api/me に、のばす 1 文（UPDATE）が見えません:\n  %s", strings.Join(sh.seq, "\n  "))
	}

	t.Run("のばす 1 文を送る前に去った：送らない（期限は変わらない）", func(t *testing.T) {
		en := e.fresh(t)
		c, p := mk(t, en)
		before := expiry(t, en, p.id)
		var plan cxPlan
		if ext == 0 {
			plan = nil // 呼び出しの前に去る（下の pre）
		} else {
			plan = cxCancelAtEnd(ext - 1)
		}
		res := en.exec(t, c, ext == 0, plan)
		if res.rec.Code != 499 {
			t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
		}
		if after := expiry(t, en, p.id); !after.Equal(before) {
			t.Errorf("のばす 1 文を送る前に去ったのに、期限が変わりました（%v → %v）", before, after)
		}
		en.wantGone(t, "のばす前")
	})
	for _, pt := range []struct {
		name string
		plan cxPlan
	}{
		{"のばす 1 文を送る瞬間に去った：最後までやる（期限がのびる）", cxCancelAtStart(ext)},
		{"のばす 1 文が終わった瞬間に去った：のびている", cxCancelAtEnd(ext)},
	} {
		t.Run(pt.name, func(t *testing.T) {
			en := e.fresh(t)
			c, p := mk(t, en)
			before := expiry(t, en, p.id)
			res := en.exec(t, c, false, pt.plan)
			if after := expiry(t, en, p.id); !after.After(before) {
				t.Errorf("送り始めたのに、期限がのびていません（%v → %v）", before, after)
			}
			// のばす 1 文を送り始めたら最後までやり、成功は変えない（200 のまま）。
			if res.rec.Code != http.StatusOK {
				t.Errorf("返事 = %d、200 のはず", res.rec.Code)
			}
			en.wantNoFailure(t, pt.name)
		})
	}
	t.Run("DB が失敗：500・Error（のばす 1 文で切る）", func(t *testing.T) {
		en := e.fresh(t)
		c, _ := mk(t, en)
		res := en.exec(t, c, false, en.killAtStart(t, ext))
		if res.rec.Code != http.StatusInternalServerError {
			t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
		}
		en.wantError(t, "のばす 1 文の失敗")
	})
}

// TestCancelD4Shutdown は、D4 の d（止める）：添付・アバターの各段階で止め始めても、続く（201・行は ready・Warn/Error なし）。
// 段階：⓪ 本文を読む前／行を入れる確定を送る瞬間／置き場に入れる途中（置き場への書きこみのあと＝次の SQL を送る瞬間）／ready にする（確定を送る瞬間）。
func TestCancelD4Shutdown(t *testing.T) {
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	for _, up := range cxUps() {
		t.Run(up.name, func(t *testing.T) {
			sh := cxUpShape(t, e, up)
			points := []struct {
				name   string
				before bool
				idx    int
			}{
				{"⓪d 本文を読む前", true, -1},
				{"行を入れる確定を送る瞬間", false, up.insertStart(sh)},
				{"置き場に入れる途中（書きこみのあと）", false, up.readyBegin(sh)},
				{"ready にする（確定を送る瞬間）", false, up.readyLast(sh)},
			}
			for _, pt := range points {
				t.Run(pt.name, func(t *testing.T) {
					en := e.fresh(t)
					c, p, _ := up.mk(t, en)
					en.log.Reset()
					code, body := cxServeWithShutdown(t, c, en.h, pt.before, func(i int, _ string) bool { return !pt.before && i == pt.idx }, nil)
					if code != http.StatusCreated {
						t.Errorf("返事 = %d（%s）、ほしいのは 201", code, body)
					}
					if n := up.readyRows(t, en, p.id); n != 1 {
						t.Errorf("ready の行 = %d、ほしいのは 1", n)
					}
					en.wantNoFailure(t, pt.name)
				})
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// Q-285：同じ人が同じ合言葉で添付をもう一度アップロードしたとき
// ---------------------------------------------------------------------------------------------

// TestCancelD4SameKey は、DB 設計書 5.1 D4 の e の段落：同じ合言葉の 2 回目は、400「送られた内容を読めません」（bad_request）。Error は書かない。
func TestCancelD4SameKey(t *testing.T) {
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	sh := cxUpShape(t, e, cxAttachUp())

	t.Run("1 回目が成功したあとの 2 回目 → 400・行は 1 つ・2 回目のファイルは残らない", func(t *testing.T) {
		en := e.fresh(t)
		c, key, p := cxUploadCase(t, en)
		if rec := c.serve(en.h, context.Background()); rec.Code != http.StatusCreated {
			t.Fatalf("1 回目 = %d（%s）", rec.Code, rec.Body.String())
		}
		keysBefore := en.store.Keys()
		en.log.Reset()
		rec := c.serve(en.h, context.Background())
		atxWantCode(t, "同じ合言葉の 2 回目 "+key, rec, http.StatusBadRequest, codeBadRequest)
		if !strings.Contains(rec.Body.String(), "送られた内容を読めません") {
			t.Errorf("返事に「送られた内容を読めません」がありません: %s", rec.Body.String())
		}
		if n := en.attachRows(t, p.id); n != 1 {
			t.Errorf("添付の行 = %d、1 のまま のはず", n)
		}
		for _, k := range cxNewKeys(keysBefore, en.store.Keys()) {
			if n := wsCount(t, en.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, k); n != 1 {
				t.Errorf("2 回目のファイル %s が置き場に残り、待ち行列にもありません", k)
			}
		}
		en.wantNoFailure(t, "同じ合言葉の 2 回目")
		if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
			t.Error("相手は去っていないのに、打ち切りの Info が出ています")
		}
	})

	t.Run("2 回目の途中で去った → 499・Info・Error なし", func(t *testing.T) {
		variants := []struct {
			name string
			run  func(t *testing.T, en cxEnv, c cxCase) *httptest.ResponseRecorder
		}{
			{"呼び出しの前に去った", func(t *testing.T, en cxEnv, c cxCase) *httptest.ResponseRecorder {
				return en.exec(t, c, true, nil).rec
			}},
			{"本文を読んでいる途中で去った", func(t *testing.T, en cxEnv, c cxCase) *httptest.ResponseRecorder {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				req := c.request(ctx)
				req.Body = newCancelReader(func() { cancel() })
				req.ContentLength = -1
				en.log.Reset()
				rec := httptest.NewRecorder()
				en.h.ServeHTTP(rec, req)
				return rec
			}},
			{"行を入れる確定を送る瞬間に去った", func(t *testing.T, en cxEnv, c cxCase) *httptest.ResponseRecorder {
				return en.exec(t, c, false, cxCancelAtStart(sh.commits[0])).rec
			}},
		}
		for _, v := range variants {
			t.Run(v.name, func(t *testing.T) {
				en := e.fresh(t)
				c, _, p := cxUploadCase(t, en)
				if rec := c.serve(en.h, context.Background()); rec.Code != http.StatusCreated {
					t.Fatalf("1 回目 = %d", rec.Code)
				}
				rec := v.run(t, en, c)
				if rec.Code != 499 {
					t.Errorf("返事 = %d（%s）、ほしいのは 499", rec.Code, rec.Body.String())
				}
				if n := en.attachRows(t, p.id); n != 1 {
					t.Errorf("添付の行 = %d、1 のまま のはず", n)
				}
				en.wantGone(t, v.name)
			})
		}
	})

	t.Run("同じ合言葉を同時に 2 本 → 片方 201・片方 400・行は 1 つ・Error なし", func(t *testing.T) {
		en := e.fresh(t)
		c, _, p := cxUploadCase(t, en)
		en.log.Reset()
		codes := make([]int, 2)
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i := range codes {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				codes[i] = c.serve(en.h, context.Background()).Code
			}()
		}
		close(start)
		wg.Wait()
		n201, n400 := 0, 0
		for _, code := range codes {
			switch code {
			case http.StatusCreated:
				n201++
			case http.StatusBadRequest:
				n400++
			}
		}
		if n201 != 1 || n400 != 1 {
			t.Errorf("返事 = %v、201 が 1 つと 400 が 1 つのはず", codes)
		}
		if n := en.attachRows(t, p.id); n != 1 {
			t.Errorf("添付の行 = %d、1 のはず", n)
		}
		en.wantNoFailure(t, "同時の同じ合言葉")
	})

	t.Run("ちがう人が同じ合言葉 → どちらも 201", func(t *testing.T) {
		en := e.fresh(t)
		c1, key, p1 := cxUploadCase(t, en)
		c2, key2, p2 := cxUploadCase(t, en)
		c2.path = strings.Replace(c2.path, key2, key, 1)
		for i, c := range []cxCase{c1, c2} {
			if rec := c.serve(en.h, context.Background()); rec.Code != http.StatusCreated {
				t.Errorf("%d 人目 = %d（%s）", i+1, rec.Code, rec.Body.String())
			}
		}
		if en.attachRows(t, p1.id) != 1 || en.attachRows(t, p2.id) != 1 {
			t.Error("それぞれの添付の行が 1 つずつではありません")
		}
	})
}

// TestCancelDMStartOnlyOwnTab は、DM を始めたとき、本人のほかのタブにだけ知らせが届き、相手には届かない（Q-127）。
func TestCancelDMStartOnlyOwnTab(t *testing.T) {
	e := newCxEnv(t)
	var op cxOp
	for _, o := range cxOpsD12 {
		if o.name == "DM を始める" {
			op = o
		}
	}
	en := e.fresh(t)
	c := op.make(t, en)
	var body struct {
		UserID int64 `json:"user_id"`
	}
	if err := json.Unmarshal(c.body, &body); err != nil {
		t.Fatal(err)
	}
	peer := en.hub.Subscribe(body.UserID, "cx-dm-peer")
	defer en.hub.Unsubscribe(peer)
	res := en.exec(t, c, false, nil)
	if res.rec.Code != c.okCode {
		t.Fatalf("返事 = %d（%s）", res.rec.Code, res.rec.Body.String())
	}
	if len(res.events["own-tab"]) == 0 {
		t.Error("本人のほかのタブに知らせが届いていません")
	}
	if got := cxDrain(peer); len(got) != 0 {
		t.Errorf("相手に知らせが届きました: %v", got)
	}
}

// ---------------------------------------------------------------------------------------------
// 確定のあとの期限は、いちばん新しく確定を始めた時刻から（AfterCommit）
// ---------------------------------------------------------------------------------------------

// cxOrderGap は、時刻の前後を作るための短い眠り（眠りは指定より短くならない。合否には長さを使わない）。
func cxOrderGap() { time.Sleep(20 * time.Millisecond) }

// TestCancelAfterCommitDeadlineFromLatestStart は、書く操作の前に「札の期限をのばす 1 文」（時計を 10 日進めて、/api/me と同じ条件にする）が通っても、
// 知らせる相手の調べの期限は、確定を始めた時刻から数える（のばす 1 文を始めた時刻からではない）。
// 期限は縮めない（本物の 15 秒）。調べる文の札の期限の値を、確定を始める前後の時刻とくらべて確かめる。知らせも届く（resync や Error にならない）。
func TestCancelAfterCommitDeadlineFromLatestStart(t *testing.T) {
	clock := &testClock{now: time.Now().Truncate(time.Second)}
	e := newCxEnvCfg(t, testServerConfig{now: clock.Now})
	op := cxOpsD11[0] // メッセージの送信
	en0 := e.fresh(t)
	c0 := op.make(t, en0)
	clock.Advance(10 * 24 * time.Hour)
	sh := en0.dry(t, c0)
	ext := -1
	for i, q := range sh.seq {
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(q)), "update") && i < sh.write() {
			ext = i
			break
		}
	}
	if ext < 0 {
		t.Fatalf("確定の前に、札の期限をのばす 1 文（UPDATE）が見えません:\n  %s", strings.Join(sh.seq, "\n  "))
	}
	en := e.fresh(t)
	c := op.make(t, en)
	clock.Advance(10 * 24 * time.Hour)
	var before, after, deadline time.Time
	var hasDeadline bool
	res := en.exec(t, c, false, func(p *cxProbe) {
		p.onEnd = func(i int, _ string) {
			switch i {
			case sh.write() - 1:
				cxOrderGap() // のばす 1 文を始めた時刻より、before が確実にあとになる
				before = time.Now()
			case sh.write():
				// 確定が終わってから、相手を調べる札を作るまでに、確実に時間を空ける。
				// 「確定を始めた時刻」でなく「札を作った今」から数える作りなら、期限は after＋15 秒を確実にこえる。
				cxOrderGap()
			}
		}
		p.onStart = func(i int, _ string, ctx context.Context, _ *pgx.Conn) {
			switch i {
			case sh.write():
				after = time.Now() // 確定を始めた時刻は、ここより前
			case sh.write() + 1:
				deadline, hasDeadline = ctx.Deadline()
			}
		}
	})
	if res.rec.Code != c.okCode {
		t.Fatalf("返事 = %d（%s）、ほしいのは %d", res.rec.Code, res.rec.Body.String(), c.okCode)
	}
	// 期限の値を、確定を始める前後の時刻ではさむ（時間は待たない。遅い PC でも正しい作りは外れない）。
	// のばす 1 文の時刻から数える作りなら、期限は before＋15 秒より前になる。
	// 相手を調べる札を作った今から数える作りなら、期限は after＋15 秒よりあとになる（どちらの端も、20 ミリ秒の間を空けてある）。
	if !hasDeadline {
		t.Fatal("知らせる相手を調べる文の札に、期限がありません")
	}
	if lo, hi := before.Add(db.CommitWindow), after.Add(db.CommitWindow); deadline.Before(lo) || deadline.After(hi) {
		t.Errorf("知らせる相手を調べる文の期限 = %v、ほしいのは確定を始めた時刻から 15 秒（%v 以上・%v 以下）", deadline, lo, hi)
	}
	for name, evs := range res.events {
		if len(evs) == 0 {
			t.Errorf("「%s」に知らせが届いていません", name)
		}
		for _, ev := range evs {
			if ev.Type == realtime.TypeResync {
				t.Errorf("「%s」に取り直しの知らせ（resync）が届きました。確定を始めた時刻から数えるなら、調べは間に合うはず", name)
			}
		}
	}
	en.wantNoFailure(t, "確定のあとの期限")
}

// ---------------------------------------------------------------------------------------------
// 誰が × 段階：ログインしていない人・やめた人・入っていない人
// ---------------------------------------------------------------------------------------------

// TestCancelWhoOutsiders は、D1 の「誰が × 段階」の最後の行：ログインしていない人・やめた人・キックされた人・入っていない人は、
// 確定より前に断られる（401・403・404）。何も変わらない。呼び出しの前に去っていれば 499（Info だけ）。確定まで来ることはない。
func TestCancelWhoOutsiders(t *testing.T) {
	e := newCxEnv(t)
	var ops []cxOp
	ops = append(ops, cxOpsD11...)
	ops = append(ops, cxOpsD11More...)
	ops = append(ops, cxOpsD12...)
	for _, op := range ops {
		t.Run(op.name, func(t *testing.T) {
			whos := []struct {
				name string
				mk   func(en cxEnv) memP
			}{
				{"ログインしていない人", func(cxEnv) memP { return memP{} }},
				{"やめた人", func(en cxEnv) memP { return en.newPerson(t, "left") }},
				{"キックされた人", func(en cxEnv) memP { return en.newPerson(t, "kicked") }},
				{"入っていない人", func(en cxEnv) memP { return en.newPerson(t, "none") }},
			}
			for _, w := range whos {
				t.Run(w.name, func(t *testing.T) {
					if strings.HasPrefix(op.name, "プロフィールの保存") && w.name != "ログインしていない人" {
						t.Skip("起きない：プロフィールはワークスペースに属さない（ログインしていれば保存できる）")
					}
					en := e.fresh(t)
					c := op.make(t, en)
					c.who = w.mk(en)
					c.expectUser = false
					c.others, c.ownTab = nil, false
					before := c.state()
					rec := c.serve(en.h, context.Background())
					switch rec.Code {
					case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound:
					default:
						t.Errorf("返事 = %d（%s）、401・403・404 のはず", rec.Code, rec.Body.String())
					}
					if after := c.state(); after != before {
						t.Errorf("断られたのに、結果が変わりました（%s → %s）", before, after)
					}
					en.log.Reset()
					res := en.exec(t, c, true, nil)
					if res.rec.Code != 499 {
						t.Errorf("去っていたときの返事 = %d、ほしいのは 499", res.rec.Code)
					}
					en.wantGone(t, w.name)
				})
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// アバター：同じ人の次のアップロードが来ても、前の呼び出しを打ち切らない（Q-908）
// ---------------------------------------------------------------------------------------------

// TestCancelAvatarNotStoppedByNextUpload は、前のものが ready にする直前で止まっている間に、同じ人の次が最後まで終わる場面。
// 前も 201 で、行は 2 つ。Error・Warn も、打ち切りの Info も書かない。
func TestCancelAvatarNotStoppedByNextUpload(t *testing.T) {
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	up := cxAvatarUp()
	sh := cxUpShape(t, e, up)
	en := e.fresh(t)
	c1, p, _ := up.mk(t, en)

	reached := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	done := make(chan cxResult, 1)
	go func() {
		done <- en.exec(t, c1, false, func(pr *cxProbe) {
			pr.onStart = func(i int, _ string, _ context.Context, _ *pgx.Conn) {
				if i != up.readyBegin(sh) {
					return
				}
				once.Do(func() { close(reached) })
				select {
				case <-release:
				case <-testwait.After(): // 見切り（合否ではない）
				}
			}
		})
	}()
	select {
	case <-reached:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("1 回目のアップロードが、ready にする前まで来ません")
	}
	// 同じ人の 2 回目：最後まで通る。
	c2 := c1
	if rec := c2.serve(en.h, context.Background()); rec.Code != http.StatusCreated {
		t.Fatalf("2 回目 = %d（%s）", rec.Code, rec.Body.String())
	}
	close(release)
	var res cxResult
	select {
	case res = <-done:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("1 回目のアップロードが終わりません")
	}
	if res.rec.Code != http.StatusCreated {
		t.Errorf("前の呼び出しの返事 = %d（%s）、ほしいのは 201", res.rec.Code, res.rec.Body.String())
	}
	if n := up.readyRows(t, en, p.id); n != 2 {
		t.Errorf("使える行 = %d、前と次の 2 つのはず", n)
	}
	en.wantNoFailure(t, "次が先に終わったアップロード")
	if got := en.log.Find(slog.LevelInfo, cxMsgCancelled); len(got) != 0 {
		t.Errorf("相手は去っていないのに、打ち切りの Info が %d 件", len(got))
	}
}
