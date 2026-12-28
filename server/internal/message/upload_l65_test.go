package message

import (
	"bytes"
	"context"
	"errors"
	"github.com/pirishiki/raisechat/server/internal/db"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-65 の PR-1 の場面 UP-01〜UP-06（添付のアップロード。DB 設計書 5.3）。根拠は設計書だけ：
//   5 章の「添付のアップロード（F-16。かたまり 14。Q-182・Q-396）」と「送信と、チャンネルから抜ける・外すが同時」、5.3 の表。
// 製品のコード（attachment.go の Upload・insertUnsent）の今の作りには合わせていない（名前・引数・エラーを調べるためにだけ見た）。
// UP-07・UP-13 は前からのテストで確かめるので、ここには作らない（UP-17 は起きない行）。UP-09〜UP-16 は、このファイルの後ろの方。受け口（HTTP）の入り口の断りは httpapi の pool_noop_l65_test.go。
// 道具は、既存の atcNew・atcPNG・l65LockConv・l65Leave・l65Tee・l65TracedService・l65xCut など。このファイルの名前は l65u で始める。

type l65uOut struct {
	att Attachment
	err error
}

// l65uGoUpload は、小さい PNG のアップロードを別の goroutine で始める（見切りつきの札）。
func l65uGoUpload(svc *Service, user, wsID, convID int64, key string) <-chan l65uOut {
	ch := make(chan l65uOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		a, err := svc.Upload(ctx, user, wsID, convID, UploadInput{FileName: "p.png", Body: bytes.NewReader(atcPNG(6, 4)), UploadKey: key})
		ch <- l65uOut{att: a, err: err}
	}()
	return ch
}

func l65uErr(o l65uOut) error { return o.err }

// l65uAddUnsent は、own の行をもとに、送っていない（message_id がない）行を n 個、別の接続で足して確定する（テストの goroutine の外でも呼べる）。
// 後始末は、足した行（と、それで消す待ち行列に入った名前）を prefix で消す。
func l65uAddUnsent(t *testing.T, e atcEnv, own int64, prefix string, n int) error {
	t.Helper()
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM attachments WHERE starts_with(object_key, $1)`, prefix)
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE starts_with(object_key, $1)`, prefix)
	})
	_, err := e.pool.Exec(context.Background(),
		`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready)
		 SELECT conversation_id, uploader_id, kind, content_type, size_bytes, $2 || g, file_name, width, height, true
		   FROM attachments, generate_series(1, $3::int) g WHERE id = $1`, own, prefix, n)
	return err
}

// l65uUnsent は、その人の、送っていない添付の数。
func l65uUnsent(t *testing.T, e atcEnv, user int64) int {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL`, user)
}

// UP-01：チャンネルに画像を 1 つアップロードする（合言葉つき）→ 会話の行の FOR SHARE のあと、確定までの往復は 2
// （入っているときだけ入れる INSERT・確定）。前は 4。
func TestL65UP01UploadRoundTripsAfterConvShare(t *testing.T) {
	e := atcNew(t, false)
	w := e.w
	traced, tr, _ := l65TracedService(t)
	traced.SetStore(e.store)

	tr.reset()
	key := "up01-" + tKey()
	a, err := traced.Upload(context.Background(), w.a, w.wsID, w.convID,
		UploadInput{FileName: "p.png", Body: bytes.NewReader(atcPNG(6, 4)), UploadKey: key})
	if err != nil {
		t.Fatalf("アップロードできません: %v", err)
	}
	if a.ID == 0 {
		t.Fatalf("返った添付の番号が 0")
	}

	sqls := tr.snapshot()
	share, commit := -1, -1
	for i, s := range sqls {
		n := l65Norm(s)
		if share < 0 && strings.Contains(n, "from conversations") && strings.Contains(n, "for share") {
			share = i
		}
		if share >= 0 && i > share && n == "commit" {
			commit = i
			break
		}
	}
	if share < 0 || commit < 0 {
		t.Fatalf("会話の行の FOR SHARE の文か、そのあとの確定が見つかりません。送られた文：%s", l65Show(sqls))
	}
	if got := commit - share; got != 2 {
		t.Errorf("会話の行の FOR SHARE のあと、確定までの往復 = %d、2 のはず。送られた文：%s", got, l65Show(sqls))
	}
	if got := l65Norm(sqls[commit-1]); !strings.HasPrefix(got, "insert into attachments") {
		t.Errorf("確定の前の文 = %q、添付の行を入れる INSERT のはず", got)
	}
}

// l65uWaitingLockThenChange は、UP-02〜UP-04 の中身。
// 2 本の接続：先に会話の行に鍵をかけて変えたいことを書く（まだ確定しない）→ アップロードを始める（入り口の確かめは、まだ通る）
// → アップロードが鍵を待つのを見てから確定する。置き場へ入れるのは行を入れたあとなので、断られたら置き場には何も入らない。
func l65uWaitingLockThenChange(t *testing.T, public bool, change func(t *testing.T, e atcEnv, h *edHolder)) (l65uOut, atcEnv) {
	t.Helper()
	e := atcNew(t, public)
	w := e.w
	files := len(e.store.Keys())
	unsent := l65uUnsent(t, e, w.a)

	h := l65LockConv(t, e.pool, w.convID)
	change(t, e, h)
	out, full := l65Tee(l65uGoUpload(e.svc, w.a, w.wsID, w.convID, "up-"+tKey()), l65uErr)
	h.start(t, "アップロード", func() <-chan edOut { return out })
	h.commit(t)

	r := l65Recv(t, "アップロード", full)
	if r.err == nil {
		t.Errorf("アップロードが成功した（%+v）", r.att)
	}
	if got := l65uUnsent(t, e, w.a); got != unsent {
		t.Errorf("送っていない行 = %d、%d のまま（行は入らない）", got, unsent)
	}
	if got := len(e.store.Keys()); got != files {
		t.Errorf("置き場のファイル = %d 個、%d 個のまま（置き場にファイルを残さない）", got, files)
	}
	return r, e
}

// UP-02：アップロードが会話の行の鍵を待っている間に、本人がプライベートチャンネルから外されて確定する → 「見つかりません」（ErrNotFound）。
// 行は入らない。置き場にファイルを残さない。
func TestL65UP02UploadWaitingLockThenRemovedFromPrivate(t *testing.T) {
	r, _ := l65uWaitingLockThenChange(t, false, func(t *testing.T, e atcEnv, h *edHolder) { l65Leave(t, h, e.w.convID, e.w.a) })
	if !errors.Is(r.err, ErrNotFound) {
		t.Errorf("結果 = %v、ErrNotFound のはず", r.err)
	}
}

// UP-03：UP-02 と同じで、パブリックチャンネルから抜ける → 「チャンネルに参加していません」（ErrNotJoined）。行は入らない。
func TestL65UP03UploadWaitingLockThenLeavePublic(t *testing.T) {
	r, _ := l65uWaitingLockThenChange(t, true, func(t *testing.T, e atcEnv, h *edHolder) { l65Leave(t, h, e.w.convID, e.w.a) })
	if !errors.Is(r.err, ErrNotJoined) {
		t.Errorf("結果 = %v、ErrNotJoined のはず", r.err)
	}
}

// UP-04：アップロードが会話の行の鍵を待っている間に、チャンネルが削除されて確定する → 「このチャンネルは削除されました」（ErrDeleted）。行は入らない。
// チャンネルの削除と同じ変更（印を付け、入っている行とメッセージを消す。DB 設計書 5「チャンネルを削除する」）。
func TestL65UP04UploadWaitingLockThenChannelDeleted(t *testing.T) {
	for _, public := range []bool{false, true} {
		name := "プライベート"
		if public {
			name = "パブリック"
		}
		t.Run(name, func(t *testing.T) {
			r, _ := l65uWaitingLockThenChange(t, public, func(t *testing.T, e atcEnv, h *edHolder) {
				for _, q := range []string{
					`UPDATE conversations SET deleted_at = now() WHERE id = $1`,
					`DELETE FROM messages WHERE conversation_id = $1`,
					`DELETE FROM conversation_members WHERE conversation_id = $1`,
				} {
					if _, err := h.tx.Exec(context.Background(), q, e.w.convID); err != nil {
						t.Fatal(err)
					}
				}
			})
			if !errors.Is(r.err, ErrDeleted) {
				t.Errorf("結果 = %v、ErrDeleted のはず", r.err)
			}
		})
	}
}

// UP-05：送っていない添付が 30 個ある人の、アップロードの鍵を待っている間に、本人がプライベートチャンネルから外されて確定する
// （入り口の軽い確かめは、30 個になる前に通っている：入り口のあと・鍵の前に 30 個目を足す）→ 「見つかりません」（書けないが、30 個より先。前と同じ順）。
// 比べる場面（外されない）では、同じ流れで「30 個」（ErrTooManyUnsent）になる（30 個目が本当に足されていることの確かめ）。
// 割りこみの位置：送っていない添付を数える入り口の文が終わった直後（attachments と uploader_id を含む最初の文）。
func TestL65UP05ThirtyUnsentWhileRemovedFromPrivate(t *testing.T) {
	for _, removed := range []bool{true, false} {
		name := "外される"
		if !removed {
			name = "比べる場面（外されない）"
		}
		t.Run(name, func(t *testing.T) {
			e := atcNew(t, false)
			w := e.w
			first := e.png(t, w.a)
			if err := l65uAddUnsent(t, e, first.ID, "up05a-"+tKey()+"-", 28); err != nil { // 合わせて 29 個
				t.Fatal(err)
			}
			if got := l65uUnsent(t, e, w.a); got != 29 {
				t.Fatalf("用意：送っていない添付 = %d 個、29 個のはず", got)
			}
			files := len(e.store.Keys())
			traced, tr, _ := l65TracedService(t)
			traced.SetStore(e.store)

			fired := false
			tr.reset()
			tr.interruptAfterMatch(func(sql string, _ bool) bool {
				n := l65Norm(sql)
				return strings.Contains(n, "attachments") && strings.Contains(n, "uploader_id")
			}, func() {
				fired = true
				// 30 個目を足す（会話の行には鍵をかけない）。
				if err := l65uAddUnsent(t, e, first.ID, "up05b-"+tKey()+"-", 1); err != nil {
					t.Errorf("30 個目を足せません: %v", err)
				}
			})

			var err error
			if removed {
				h := l65LockConv(t, e.pool, w.convID)
				l65Leave(t, h, w.convID, w.a)
				out, full := l65Tee(l65uGoUpload(traced, w.a, w.wsID, w.convID, "up05-"+tKey()), l65uErr)
				h.start(t, "アップロード", func() <-chan edOut { return out })
				h.commit(t)
				err = l65Recv(t, "アップロード", full).err
			} else {
				_, err = traced.Upload(context.Background(), w.a, w.wsID, w.convID,
					UploadInput{FileName: "p.png", Body: bytes.NewReader(atcPNG(6, 4)), UploadKey: "up05-" + tKey()})
			}
			if !fired {
				t.Fatalf("割りこみが働かなかった（30 個目が足されていない）。送られた文：%s", l65Show(tr.snapshot()))
			}
			want := ErrNotFound
			if !removed {
				want = ErrTooManyUnsent
			}
			if !errors.Is(err, want) {
				t.Errorf("結果 = %v、%v のはず", err, want)
			}
			if got := l65uUnsent(t, e, w.a); got != 30 {
				t.Errorf("送っていない添付 = %d 個、30 個のまま（足された 30 個目だけ。アップロードの行は入らない）", got)
			}
			if got := len(e.store.Keys()); got != files {
				t.Errorf("置き場のファイル = %d 個、%d 個のまま", got, files)
			}
		})
	}
}

// UP-06：DM で、相手がワークスペースをやめていて、送っていない添付が 30 個ある人がアップロードする（入り口のあと・鍵の前に、30 個目を足す・相手がやめる）
// → 「相手がいない」（ErrPartnerGone。30 個より先。前と同じ順）。
// 比べる場面（相手がやめない）では、同じ流れで「30 個」になる（30 個目が本当に足されていることの確かめ）。
func TestL65UP06DMPartnerGoneAndThirtyUnsent(t *testing.T) {
	for _, partnerLeaves := range []bool{true, false} {
		name := "相手がやめる"
		if !partnerLeaves {
			name = "比べる場面（相手がやめない）"
		}
		t.Run(name, func(t *testing.T) {
			e := atcNew(t, false)
			w := e.w
			started, err := e.ws.StartDM(context.Background(), w.a, w.wsID, w.b)
			if err != nil {
				t.Fatalf("DM を始められません: %v", err)
			}
			dm := started.ConversationID
			first, err := e.upIn(w.a, dm, "p.png", atcPNG(6, 4), nil, nil)
			if err != nil {
				t.Fatalf("DM にアップロードできません: %v", err)
			}
			if err := l65uAddUnsent(t, e, first.ID, "up06a-"+tKey()+"-", 28); err != nil { // 合わせて 29 個
				t.Fatal(err)
			}
			files := len(e.store.Keys())
			traced, tr, _ := l65TracedService(t)
			traced.SetStore(e.store)

			fired := false
			tr.reset()
			tr.interruptAfterMatch(func(sql string, _ bool) bool {
				n := l65Norm(sql)
				return strings.Contains(n, "attachments") && strings.Contains(n, "uploader_id")
			}, func() {
				fired = true
				if err := l65uAddUnsent(t, e, first.ID, "up06b-"+tKey()+"-", 1); err != nil {
					t.Errorf("30 個目を足せません: %v", err)
				}
				if partnerLeaves {
					if _, err := e.ws.Leave(context.Background(), w.b, w.wsID, tKey()); err != nil {
						t.Errorf("相手がやめられません: %v", err)
					}
				}
			})
			_, err = traced.Upload(context.Background(), w.a, w.wsID, dm,
				UploadInput{FileName: "p.png", Body: bytes.NewReader(atcPNG(6, 4)), UploadKey: "up06-" + tKey()})
			if !fired {
				t.Fatalf("割りこみが働かなかった。送られた文：%s", l65Show(tr.snapshot()))
			}
			want := ErrPartnerGone
			if !partnerLeaves {
				want = ErrTooManyUnsent
			}
			if !errors.Is(err, want) {
				t.Errorf("結果 = %v、%v のはず", err, want)
			}
			if got := l65uUnsent(t, e, w.a); got != 30 {
				t.Errorf("送っていない添付 = %d 個、30 個のまま", got)
			}
			if got := len(e.store.Keys()); got != files {
				t.Errorf("置き場のファイル = %d 個、%d 個のまま", got, files)
			}
		})
	}
}

// UP-08（補い）：表は「前からのテスト」としているが、「同じ合言葉の 2 回目 → 送り方の誤り（ErrBadAttachmentInput）」を確かめる
// 前からのテストが見つからなかったので、ここで確かめる（形の悪い合言葉は TestUploadCancelBadKey、取り消し済みは TestUploadCancelBeforeUpload、
// 合言葉なしは添付の場面のテストが確かめている）。同じ合言葉の 2 回目は行を増やさず、置き場にも入れない。
func TestL65UP08SameUploadKeyTwiceIsBadInput(t *testing.T) {
	e := atcNew(t, false)
	w := e.w
	key := "up08-" + tKey()
	if _, err := e.upKey(w.a, key); err != nil {
		t.Fatalf("1 回目: %v", err)
	}
	rows, files := l65uUnsent(t, e, w.a), len(e.store.Keys())
	_, err := e.upKey(w.a, key)
	if !errors.Is(err, ErrBadAttachmentInput) {
		t.Errorf("2 回目の結果 = %v、ErrBadAttachmentInput のはず", err)
	}
	if got := l65uUnsent(t, e, w.a); got != rows {
		t.Errorf("送っていない行 = %d、%d のまま", got, rows)
	}
	if got := len(e.store.Keys()); got != files {
		t.Errorf("置き場のファイル = %d 個、%d 個のまま", got, files)
	}
}

// --- UP-09〜UP-16 ---

// l65uTracedOne は、往復を数える道具（l65Tracer）を付け、接続の数を 1 本にした別の束で Service を作る（store 付き）。
func l65uTracedOne(t *testing.T, e atcEnv) (*Service, *l65Tracer, *pgxpool.Pool) {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 1
	tr := &l65Tracer{}
	cfg.ConnConfig.Tracer = tr
	sqlwatch.Attach(cfg)
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(testwait.Context(t), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if got := pool.Config().MaxConns; got != 1 {
		t.Fatalf("つなぎの数 = %d、1 のはず", got)
	}
	svc := NewService(pool)
	svc.SetStore(e.store)
	return svc, tr, pool
}

// l65uAfterCount は、入り口の「送っていない添付を数える」文（attachments と uploader_id を含む最初の文）が終わった直後、を決める目印。
func l65uAfterCount(sql string, _ bool) bool {
	n := l65Norm(sql)
	return strings.Contains(n, "attachments") && strings.Contains(n, "uploader_id")
}

// l65uUploadWithHook は、入り口の数の文のあと・鍵の前に hook を 1 回呼んで、アップロードする。割りこみが働かなければ落とす。
func l65uUploadWithHook(t *testing.T, svc *Service, tr *l65Tracer, e atcEnv, user, conv int64, key string, hook func()) error {
	t.Helper()
	fired := false
	tr.reset()
	tr.interruptAfterMatch(l65uAfterCount, func() {
		fired = true
		hook()
	})
	_, err := svc.Upload(testwait.Context(t), user, e.w.wsID, conv, UploadInput{FileName: "p.png", Body: bytes.NewReader(atcPNG(6, 4)), UploadKey: key})
	if !fired {
		t.Fatalf("割りこみが働かなかった（入り口の数の文のあとに呼ばれていない）。送られた文：%s", l65Show(tr.snapshot()))
	}
	return err
}

// l65uWorld29 は、a が送っていない添付を 29 個持つ世界（1 つは本物のアップロード、残りの 28 個は同じ形の行）。
func l65uWorld29(t *testing.T, prefix string) (atcEnv, Attachment) {
	t.Helper()
	e := atcNew(t, false)
	first := e.png(t, e.w.a)
	if err := l65uAddUnsent(t, e, first.ID, prefix+tKey()+"-", 28); err != nil {
		t.Fatal(err)
	}
	if got := l65uUnsent(t, e, e.w.a); got != 29 {
		t.Fatalf("用意：送っていない添付 = %d 個、29 個のはず", got)
	}
	return e, first
}

// UP-09：接続 1 本の集まりで、鍵の中の断る道を通す：入り口の確かめのあと・鍵の前に 30 個目を足す（「30 個」で断る道）・
// DM の相手がやめる（「相手がいない」で断る道）→ どれも止まらずに終わり、決まりの答えを返す。終わったあと、借りている接続は 0 本。
// 受け口（HTTP）では入り口の確かめが先に断るので、鍵の中の道は通らない（だから message の Service で通す）。
func TestL65UP09OnePoolRefusalInsideLocks(t *testing.T) {
	t.Run("30 個目を足す（30 個）", func(t *testing.T) {
		e, first := l65uWorld29(t, "up09a-")
		svc, tr, pool := l65uTracedOne(t, e)
		err := l65uUploadWithHook(t, svc, tr, e, e.w.a, e.w.convID, "up09a-"+tKey(), func() {
			if err := l65uAddUnsent(t, e, first.ID, "up09b-"+tKey()+"-", 1); err != nil {
				t.Errorf("30 個目を足せません: %v", err)
			}
		})
		if !errors.Is(err, ErrTooManyUnsent) {
			t.Errorf("結果 = %v、ErrTooManyUnsent のはず", err)
		}
		if got := pool.Stat().AcquiredConns(); got != 0 {
			t.Errorf("借りている接続 = %d、0 のはず", got)
		}
	})
	t.Run("DM の相手がやめる（相手がいない）", func(t *testing.T) {
		e := atcNew(t, false)
		w := e.w
		started, err := e.ws.StartDM(context.Background(), w.a, w.wsID, w.b)
		if err != nil {
			t.Fatal(err)
		}
		dm := started.ConversationID
		svc, tr, pool := l65uTracedOne(t, e)
		err = l65uUploadWithHook(t, svc, tr, e, w.a, dm, "up09c-"+tKey(), func() {
			if _, err := e.ws.Leave(context.Background(), w.b, w.wsID, tKey()); err != nil {
				t.Errorf("相手がやめられません: %v", err)
			}
		})
		if !errors.Is(err, ErrPartnerGone) {
			t.Errorf("結果 = %v、ErrPartnerGone のはず", err)
		}
		if got := pool.Stat().AcquiredConns(); got != 0 {
			t.Errorf("借りている接続 = %d、0 のはず", got)
		}
	})
}

// UP-10：取り消し済みの合言葉で、送っていない添付が 30 個の人・キックされた人がアップロードする（入り口のあと・鍵の前に、30 個目を足す・キックする）
// → 「取り消し済み」（ErrUploadCancelled。取り消しが先。前と同じ順）。
func TestL65UP10CancelledKeyBeforeLimitAndKick(t *testing.T) {
	check := func(t *testing.T, e atcEnv, err error, rows, files int) {
		t.Helper()
		if !errors.Is(err, ErrUploadCancelled) {
			t.Errorf("結果 = %v、ErrUploadCancelled のはず", err)
		}
		if got := l65uUnsent(t, e, e.w.a); got != rows {
			t.Errorf("送っていない行 = %d、%d のはず（アップロードの行は入らない）", got, rows)
		}
		if got := len(e.store.Keys()); got != files {
			t.Errorf("置き場のファイル = %d 個、%d 個のまま", got, files)
		}
	}
	t.Run("30 個目を足す", func(t *testing.T) {
		e, first := l65uWorld29(t, "up10a-")
		key := "up10a-" + tKey()
		if err := e.svc.CancelUpload(context.Background(), e.w.a, key); err != nil {
			t.Fatal(err)
		}
		files := len(e.store.Keys())
		traced, tr, _ := l65TracedService(t)
		traced.SetStore(e.store)
		err := l65uUploadWithHook(t, traced, tr, e, e.w.a, e.w.convID, key, func() {
			if err := l65uAddUnsent(t, e, first.ID, "up10b-"+tKey()+"-", 1); err != nil {
				t.Errorf("30 個目を足せません: %v", err)
			}
		})
		check(t, e, err, 30, files)
	})
	t.Run("キックする", func(t *testing.T) {
		e := atcNew(t, false)
		key := "up10c-" + tKey()
		if err := e.svc.CancelUpload(context.Background(), e.w.a, key); err != nil {
			t.Fatal(err)
		}
		files := len(e.store.Keys())
		traced, tr, _ := l65TracedService(t)
		traced.SetStore(e.store)
		err := l65uUploadWithHook(t, traced, tr, e, e.w.a, e.w.convID, key, func() { l65xKick(t, e.pool, e.w.wsID, e.w.a) })
		check(t, e, err, 0, files)
	})
}

// UP-11：送っていない添付が 30 個の人・書けない人（鍵の前にプライベートから外された）が、同じ合言葉の 2 回目を送る（入り口のあと・鍵の前に、30 個目を足す・外す）
// → 順に「30 個」・「見つかりません」（送り方の誤り 400 にしない。どちらも行を入れる前に断る）。
func TestL65UP11SameKeyTwiceRefusedBeforeInsert(t *testing.T) {
	run := func(t *testing.T, hookOf func(e atcEnv, first Attachment) func(), want error, rows int) {
		e := atcNew(t, false)
		w := e.w
		key := "up11-" + tKey()
		first, err := e.upKey(w.a, key) // 同じ合言葉の 1 回目（入る）
		if err != nil {
			t.Fatal(err)
		}
		if err := l65uAddUnsent(t, e, first.ID, "up11a-"+tKey()+"-", 28); err != nil { // 合わせて 29 個
			t.Fatal(err)
		}
		files := len(e.store.Keys())
		traced, tr, _ := l65TracedService(t)
		traced.SetStore(e.store)
		err = l65uUploadWithHook(t, traced, tr, e, w.a, w.convID, key, hookOf(e, first))
		if !errors.Is(err, want) {
			t.Errorf("結果 = %v、%v のはず", err, want)
		}
		if errors.Is(err, ErrBadAttachmentInput) {
			t.Errorf("送り方の誤り（400）になっている：%v", err)
		}
		if got := l65uUnsent(t, e, w.a); got != rows {
			t.Errorf("送っていない行 = %d、%d のはず", got, rows)
		}
		if got := len(e.store.Keys()); got != files {
			t.Errorf("置き場のファイル = %d 個、%d 個のまま", got, files)
		}
	}
	t.Run("30 個の人", func(t *testing.T) {
		run(t, func(e atcEnv, first Attachment) func() {
			return func() {
				if err := l65uAddUnsent(t, e, first.ID, "up11b-"+tKey()+"-", 1); err != nil {
					t.Errorf("30 個目を足せません: %v", err)
				}
			}
		}, ErrTooManyUnsent, 30)
	})
	t.Run("書けない人（外された）", func(t *testing.T) {
		run(t, func(e atcEnv, _ Attachment) func() {
			return func() { l65xDropMember(t, e.pool, e.w.convID, e.w.a) }
		}, ErrNotFound, 29)
	})
}

// UP-12：DM で、相手がやめていて、送っていない添付が 30 個で、本人が書けない（DM から外れることはないので、本人がキックされる）
// → 「見つかりません」（ErrNotFound。メンバーでないが先）。
func TestL65UP12DMPartnerGoneThirtyAndSelfKicked(t *testing.T) {
	e := atcNew(t, false)
	w := e.w
	started, err := e.ws.StartDM(context.Background(), w.a, w.wsID, w.b)
	if err != nil {
		t.Fatal(err)
	}
	dm := started.ConversationID
	first, err := e.upIn(w.a, dm, "p.png", atcPNG(6, 4), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := l65uAddUnsent(t, e, first.ID, "up12a-"+tKey()+"-", 28); err != nil { // 29 個
		t.Fatal(err)
	}
	files := len(e.store.Keys())
	traced, tr, _ := l65TracedService(t)
	traced.SetStore(e.store)
	err = l65uUploadWithHook(t, traced, tr, e, w.a, dm, "up12-"+tKey(), func() {
		if err := l65uAddUnsent(t, e, first.ID, "up12b-"+tKey()+"-", 1); err != nil {
			t.Errorf("30 個目を足せません: %v", err)
		}
		if _, err := e.ws.Leave(context.Background(), w.b, w.wsID, tKey()); err != nil {
			t.Errorf("相手がやめられません: %v", err)
		}
		l65xKick(t, e.pool, w.wsID, w.a)
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("結果 = %v、ErrNotFound のはず（メンバーでないが先）", err)
	}
	if got := l65uUnsent(t, e, w.a); got != 30 {
		t.Errorf("送っていない行 = %d、30 のまま", got)
	}
	if got := len(e.store.Keys()); got != files {
		t.Errorf("置き場のファイル = %d 個、%d 個のまま", got, files)
	}
}

// UP-14：アップロードがメンバーの行の鍵（②）を待っている間に、本人がキックされて確定する。DM の相手が、② の鍵を待っている間にやめて確定する（2 本の接続）
// → 順に「見つかりません」・「相手がいない」。行は入らない。
func TestL65UP14UploadWaitingMemberRowLock(t *testing.T) {
	run := func(t *testing.T, dm bool, who func(w edWorld) int64, status string, want error) {
		e := atcNew(t, false)
		w := e.w
		conv := w.convID
		if dm {
			started, err := e.ws.StartDM(context.Background(), w.a, w.wsID, w.b)
			if err != nil {
				t.Fatal(err)
			}
			conv = started.ConversationID
		}
		rows, files := l65uUnsent(t, e, w.a), len(e.store.Keys())
		// 先に、その人のメンバーの行に鍵をかけて、状態を書き換える（まだ確定しない）。
		h := edNewHolder(t, e.pool, `UPDATE workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2`, w.wsID, who(w), status)
		out, full := l65Tee(l65uGoUpload(e.svc, w.a, w.wsID, conv, "up14-"+tKey()), l65uErr)
		h.start(t, "アップロード", func() <-chan edOut { return out })
		h.commit(t)
		r := l65Recv(t, "アップロード", full)
		if !errors.Is(r.err, want) {
			t.Errorf("結果 = %v、%v のはず", r.err, want)
		}
		if got := l65uUnsent(t, e, w.a); got != rows {
			t.Errorf("送っていない行 = %d、%d のまま", got, rows)
		}
		if got := len(e.store.Keys()); got != files {
			t.Errorf("置き場のファイル = %d 個、%d 個のまま", got, files)
		}
	}
	t.Run("本人がキックされる", func(t *testing.T) {
		run(t, false, func(w edWorld) int64 { return w.a }, "kicked", ErrNotFound)
	})
	t.Run("DM の相手がやめる", func(t *testing.T) {
		run(t, true, func(w edWorld) int64 { return w.b }, "left", ErrPartnerGone)
	})
}

// UP-15：送っていない添付が 30 個で、アップロードが会話の行の鍵を待っている間に、本人が 1 つ「×」で消して確定する（入り口のあと・鍵の前に 30 個目を足す）
// → 入る（鍵のあとで数え直すので 29 個と見る。前と同じ）。
func TestL65UP15RecountAfterConvLockWhenUnsentRemoved(t *testing.T) {
	e, first := l65uWorld29(t, "up15a-")
	w := e.w
	files := len(e.store.Keys())
	traced, tr, _ := l65TracedService(t)
	traced.SetStore(e.store)

	tr.reset()
	fired := false
	tr.interruptAfterMatch(l65uAfterCount, func() {
		fired = true
		if err := l65uAddUnsent(t, e, first.ID, "up15b-"+tKey()+"-", 1); err != nil { // 入り口のあと・鍵の前に 30 個目
			t.Errorf("30 個目を足せません: %v", err)
		}
	})
	h := l65LockConv(t, e.pool, w.convID)
	out, full := l65Tee(l65uGoUpload(traced, w.a, w.wsID, w.convID, "up15-"+tKey()), l65uErr)
	h.start(t, "アップロード", func() <-chan edOut { return out })
	if !fired {
		t.Fatalf("割りこみが働かなかった。送られた文：%s", l65Show(tr.snapshot()))
	}
	// 鍵を待つ間に、本人が 1 つ「×」で消して確定する（30 個 → 29 個）。
	if err := e.svc.RemoveUnsent(context.Background(), w.a, first.ID); err != nil {
		t.Fatal(err)
	}
	h.commit(t)

	r := l65Recv(t, "アップロード", full)
	if r.err != nil {
		t.Fatalf("結果 = %v、入るはず（鍵のあとで数え直すので 29 個）", r.err)
	}
	if r.att.ID == 0 {
		t.Errorf("返った添付の番号が 0")
	}
	if got := l65uUnsent(t, e, w.a); got != 30 {
		t.Errorf("送っていない行 = %d、30 のはず（29 + 今入ったもの）", got)
	}
	if got := len(e.store.Keys()); got != files+1 {
		t.Errorf("置き場のファイル = %d 個、%d 個のはず", got, files+1)
	}
}

// UP-16：同じ人の 2 つのアップロード：1 つ目が会話の行の鍵を待っている間に、2 つ目が始まる（送っていない添付は 29 個）
// → 2 つ目は ① の鍵で 1 つ目を待つ。1 つ目が入って確定したあと、2 つ目は「30 個」で断る（30 個をこえない）。
func TestL65UP16TwoUploadsOfSamePersonWaitAndStopAtThirty(t *testing.T) {
	e, _ := l65uWorld29(t, "up16a-")
	w := e.w
	files := len(e.store.Keys())

	h := l65LockConv(t, e.pool, w.convID)
	out1, full1 := l65Tee(l65uGoUpload(e.svc, w.a, w.wsID, w.convID, "up16a-"+tKey()), l65uErr)
	h.start(t, "1 つ目", func() <-chan edOut { return out1 })
	// 2 つ目は、1 つ目（自分の users の行の鍵を持ったまま、会話の行の鍵を待っている）を待つ。
	out2, full2 := l65Tee(l65uGoUpload(e.svc, w.a, w.wsID, w.convID, "up16b-"+tKey()), l65uErr)
	h.start(t, "2 つ目", func() <-chan edOut { return out2 })
	h.commit(t)

	r1, r2 := l65Recv(t, "1 つ目", full1), l65Recv(t, "2 つ目", full2)
	if r1.err != nil {
		t.Errorf("1 つ目の結果 = %v、入るはず", r1.err)
	}
	if !errors.Is(r2.err, ErrTooManyUnsent) {
		t.Errorf("2 つ目の結果 = %v、ErrTooManyUnsent のはず", r2.err)
	}
	if got := l65uUnsent(t, e, w.a); got != 30 {
		t.Errorf("送っていない行 = %d、30 のはず（30 個をこえない）", got)
	}
	if got := len(e.store.Keys()); got != files+1 {
		t.Errorf("置き場のファイル = %d 個、%d 個のはず（1 つだけ入る）", got, files+1)
	}
}
