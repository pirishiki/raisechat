package message

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 消したメッセージの、最初に送った本文の指紋（sent_body_sha256）の決まりのテスト（Q-370）。根拠は設計書だけ：
//   要件定義書 Q-370・Q-98、DB 設計書 messages の sent_body_sha256（制約 messages_sent_body_sha256_deleted）、機能定義書 A-20。
//
// 全マス表（出来事 × 状況 → 結果）：
//
// | 出来事                                              | 結果                                                              | 根拠 |
// | ① 消した（本流・返信・オーナーが消した）            | sent_body_sha256 が NULL。本文は空・deleted_at が入る             | Q-370 |
// | ① 消していないメッセージ                            | sent_body_sha256 は最初の本文の SHA-256 のまま                     | Q-98 |
// | ② 消したあとの 2 回目：同じ合言葉・同じ会話・同じ返信先（本文が同じ） | ErrMessageDeleted。入れ直さない                          | Q-370 |
// | ② 同上で、本文がちがう                              | ErrMessageDeleted（本文は比べない）                                | Q-370 |
// | ② 同じ合言葉・別の会話                              | ErrClientKeyMismatch                                               | Q-370・Q-31 |
// | ② 同じ合言葉・別の返信先（本流 ⇄ 返信・別の親）     | ErrClientKeyMismatch                                               | Q-370・Q-122 |
// | ③ 消していないのに指紋を NULL にする UPDATE         | DB が断る（CHECK messages_sent_body_sha256_deleted）               | Q-370 |
// | ③ 消したのに指紋を残す UPDATE（deleted_at だけ入れる）| DB が断る（同上）                                                | Q-370 |
// | ③ 消した行へ指紋を入れる UPDATE・INSERT             | DB が断る（同上）                                                  | Q-370 |
// | ③ 消さずに指紋なしで INSERT                         | DB が断る（同上）                                                  | Q-370 |
// | ④ 00018 を上げる                                    | 前からある消したメッセージの指紋が NULL。消していないものは変わらない・制約が付く | Q-370 |
// | ④ 00018 を戻す                                      | NULL の行は空の本文の指紋で埋まり、NOT NULL に戻る。制約はなくなる | 00018 の Down |
// | ④ もう一度上げる                                    | 同じ結果（消した行は NULL）                                        | Q-370 |

// ddSha は、指紋の列を読む（NULL なら nil）。
func ddSha(t *testing.T, pool *pgxpool.Pool, msgID int64) []byte {
	t.Helper()
	var sum []byte
	if err := pool.QueryRow(context.Background(), `SELECT sent_body_sha256 FROM messages WHERE id = $1`, msgID).Scan(&sum); err != nil {
		t.Fatal(err)
	}
	return sum
}

// ddWantCheckViolation は、DB が制約 messages_sent_body_sha256_deleted で断ったことを確かめる。
func ddWantCheckViolation(t *testing.T, label string, err error) {
	t.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		t.Errorf("%s: err = %v、ほしいのは DB の制約の断り", label, err)
		return
	}
	if pgErr.Code != "23514" || pgErr.ConstraintName != "messages_sent_body_sha256_deleted" {
		t.Errorf("%s: DB の断り = code %s・制約 %q、ほしいのは 23514・messages_sent_body_sha256_deleted", label, pgErr.Code, pgErr.ConstraintName)
	}
}

// ① 消すと、指紋が NULL になる。消していないものは指紋が残る。
func TestDeletedDigestClearedOnDelete(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	ctx := context.Background()

	// 本流（短い文：指紋から当てられる文）・返信・オーナーが消す・本人が消す。
	root, _ := edSend(t, svc, w, w.a, "はい")
	other, _ := edSend(t, svc, w, w.b, "いいえ")
	live, _ := edSend(t, svc, w, w.a, "消さない文")
	reply, err := svc.Reply(ctx, w.b, w.wsID, w.convID, root.ID, "了解", tKey())
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{root.ID, other.ID, live.ID, reply.Message.ID} {
		if ddSha(t, pool, id) == nil {
			t.Fatalf("消す前から指紋が空: %d", id)
		}
	}
	edDelete(t, svc, w, w.a, root.ID)          // 本人が消す（本流）
	edDelete(t, svc, w, w.ownerID, other.ID)   // オーナーが消す
	edDelete(t, svc, w, w.b, reply.Message.ID) // 返信を消す
	for name, id := range map[string]int64{"本流": root.ID, "オーナーが消した": other.ID, "返信": reply.Message.ID} {
		if got := ddSha(t, pool, id); got != nil {
			t.Errorf("%s: 消したのに指紋が残っている: %x", name, got)
		}
		if row := edGetRow(t, pool, id); !row.Deleted || row.Body != "" {
			t.Errorf("%s: 消したあとの行 = %+v", name, row)
		}
	}
	// 消していないメッセージの指紋は、最初の本文のまま。
	want := sha256.Sum256([]byte("消さない文"))
	if got := ddSha(t, pool, live.ID); string(got) != string(want[:]) {
		t.Errorf("消していないメッセージの指紋が変わった: %x", got)
	}
	// 2 回押し（もう消えている）でも、指紋は NULL のまま・消す動きは何も変えない。
	if g := edDelete(t, svc, w, w.a, root.ID); g.Changed {
		t.Errorf("2 回目の削除が Changed になった: %+v", g)
	}
	if got := ddSha(t, pool, root.ID); got != nil {
		t.Errorf("2 回目の削除のあと、指紋が戻った: %x", got)
	}
	// 編集したあとで消しても NULL（編集で本文が変わっていても同じ）。
	edited, _ := edSend(t, svc, w, w.a, "最初の文")
	edEdit(t, svc, w, w.a, edited.ID, "直した文", 0)
	edDelete(t, svc, w, w.a, edited.ID)
	if got := ddSha(t, pool, edited.ID); got != nil {
		t.Errorf("編集したあと消したのに指紋が残っている: %x", got)
	}
}

// ② 消したあとの 2 回目の送信。
func TestDeletedDigestReplayAfterDelete(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	ctx := context.Background()

	// 本流
	key := tKey()
	first, err := svc.Send(ctx, w.a, w.wsID, w.convID, "はい", key)
	if err != nil {
		t.Fatal(err)
	}
	edDelete(t, svc, w, w.a, first.Message.ID)
	seq, rows := tLastSeq(t, pool, w.convID), tMsgCount(t, pool, w.convID)

	// 同じ会話・同じ返信先（本流）：本文が同じでも、ちがっても ErrMessageDeleted。
	_, err = svc.Send(ctx, w.a, w.wsID, w.convID, "はい", key)
	edWantErr(t, "消したあとの 2 回目（同じ本文）", err, ErrMessageDeleted)
	_, err = svc.Send(ctx, w.a, w.wsID, w.convID, "まったくちがう本文", key)
	edWantErr(t, "消したあとの 2 回目（本文がちがう）", err, ErrMessageDeleted)
	// 別の会話：ErrClientKeyMismatch。
	other := tAddChannel(t, pool, w.wsID)
	tJoinConversation(t, pool, other, w.a)
	_, err = svc.Send(ctx, w.a, w.wsID, other, "はい", key)
	edWantErr(t, "消したあとの 2 回目（別の会話）", err, ErrClientKeyMismatch)
	// 返信先がちがう（本流の送信だったものを、返信として）：ErrClientKeyMismatch。
	parent, _ := edSend(t, svc, w, w.b, "親")
	_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "はい", key)
	edWantErr(t, "消したあとの 2 回目（本流 → 返信）", err, ErrClientKeyMismatch)
	// 入れ直されていない（親の 1 行が増えただけ）。
	if tLastSeq(t, pool, w.convID) != seq+1 || tMsgCount(t, pool, w.convID) != rows+1 {
		t.Errorf("消したあとの 2 回目で、行が入れ直された（行 %d → %d）", rows, tMsgCount(t, pool, w.convID))
	}
	if got := ddSha(t, pool, first.Message.ID); got != nil {
		t.Errorf("2 回目の送信のあと、指紋が戻った: %x", got)
	}

	// 返信：同じ会話・同じ親は ErrMessageDeleted。別の親・本流は ErrClientKeyMismatch。
	rkey := tKey()
	reply, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "了解", rkey)
	if err != nil {
		t.Fatal(err)
	}
	edDelete(t, svc, w, w.a, reply.Message.ID)
	_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "了解", rkey)
	edWantErr(t, "消した返信の 2 回目（同じ親・同じ本文）", err, ErrMessageDeleted)
	_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "ちがう文", rkey)
	edWantErr(t, "消した返信の 2 回目（同じ親・本文がちがう）", err, ErrMessageDeleted)
	parent2, _ := edSend(t, svc, w, w.b, "別の親")
	_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, parent2.ID, "了解", rkey)
	edWantErr(t, "消した返信の 2 回目（別の親）", err, ErrClientKeyMismatch)
	_, err = svc.Send(ctx, w.a, w.wsID, w.convID, "了解", rkey)
	edWantErr(t, "消した返信の 2 回目（本流として）", err, ErrClientKeyMismatch)
	_, err = svc.Reply(ctx, w.a, w.wsID, other, parent.ID, "了解", rkey)
	edWantErr(t, "消した返信の 2 回目（別の会話）", err, ErrClientKeyMismatch)

	// 新しい合言葉なら、同じ本文でもふつうに送れる。
	if _, err := svc.Send(ctx, w.a, w.wsID, w.convID, "はい", tKey()); err != nil {
		t.Errorf("新しい合言葉の送信: %v", err)
	}
	// 消していないメッセージの 2 回目は、今までどおり（最初の本文と同じなら前のものを返す・ちがえば断る）。
	live, lkey := edSend(t, svc, w, w.a, "残る文")
	again, err := svc.Send(ctx, w.a, w.wsID, w.convID, "残る文", lkey)
	if err != nil || !again.Replayed || again.Message.ID != live.ID {
		t.Errorf("消していないメッセージの 2 回目 = %+v, %v", again, err)
	}
	_, err = svc.Send(ctx, w.a, w.wsID, w.convID, "別の文", lkey)
	edWantErr(t, "消していないメッセージの 2 回目（本文がちがう）", err, ErrClientKeyMismatch)
}

// ③ 「指紋があるのは消していないメッセージだけ」を、DB が守る。
func TestDeletedDigestConstraint(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	ctx := context.Background()

	live, _ := edSend(t, svc, w, w.a, "残る文")
	gone, _ := edSend(t, svc, w, w.a, "消す文")
	edDelete(t, svc, w, w.a, gone.ID)

	// 消していないのに指紋を NULL にする。
	_, err := pool.Exec(ctx, `UPDATE messages SET sent_body_sha256 = NULL WHERE id = $1`, live.ID)
	ddWantCheckViolation(t, "消していないのに指紋を NULL", err)
	// 消したのに指紋を残す（deleted_at だけ入れる）。
	_, err = pool.Exec(ctx, `UPDATE messages SET deleted_at = now() WHERE id = $1`, live.ID)
	ddWantCheckViolation(t, "消したのに指紋を残す", err)
	// 消した行へ指紋を入れる。
	_, err = pool.Exec(ctx, `UPDATE messages SET sent_body_sha256 = sha256('x') WHERE id = $1`, gone.ID)
	ddWantCheckViolation(t, "消した行へ指紋を入れる", err)
	// 消した行を、消していない形に戻す（deleted_at だけ NULL）。
	_, err = pool.Exec(ctx, `UPDATE messages SET deleted_at = NULL WHERE id = $1`, gone.ID)
	ddWantCheckViolation(t, "消した行の deleted_at だけ戻す", err)
	// 新しい行の INSERT：消していないのに指紋なし／消したのに指紋あり。
	_, err = pool.Exec(ctx,
		`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256) VALUES ($1, 9001, $2, 'x', $3, NULL)`,
		w.convID, w.a, tKey())
	ddWantCheckViolation(t, "消していない行を指紋なしで入れる", err)
	_, err = pool.Exec(ctx,
		`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256, deleted_at) VALUES ($1, 9002, $2, '', $3, sha256('x'), now())`,
		w.convID, w.a, tKey())
	ddWantCheckViolation(t, "消した行を指紋つきで入れる", err)
	// 正しい形は通る：消していて指紋なし・消していなくて指紋あり。
	if _, err := pool.Exec(ctx,
		`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256, deleted_at) VALUES ($1, 9003, $2, '', $3, NULL, now())`,
		w.convID, w.a, tKey()); err != nil {
		t.Errorf("消した行を指紋なしで入れる: %v", err)
	}
	if _, err := pool.Exec(ctx,
		`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256) VALUES ($1, 9004, $2, 'y', $3, sha256('y'))`,
		w.convID, w.a, tKey()); err != nil {
		t.Errorf("消していない行を指紋つきで入れる: %v", err)
	}
	// どれも断られたので、元の 2 行は変わっていない。
	if ddSha(t, pool, live.ID) == nil || ddSha(t, pool, gone.ID) != nil {
		t.Errorf("断られた UPDATE のあとで、指紋が変わった")
	}
}

// ④ 00018 は、前からある消したメッセージの指紋を消す。上げる・戻す・もう一度上げる。
// 専用のスキーマの中だけで上げ下げする（ほかのテストが使う public の表に触れない。db_test.go の 00010 のテストと同じ作り）。
func TestDeletedDigestMigration00018(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()

	admin, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	// 拡張（pg_trgm）を先に public に置く（db_test.go の 00010 のテストと同じ理由）。
	if err := db.Migrate(ctx, admin); err != nil {
		t.Fatal(err)
	}

	const schema = "mig00018_test"
	if _, err := admin.Exec(ctx, "DROP SCHEMA IF EXISTS "+schema+" CASCADE"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_, _ = admin.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+schema+" CASCADE")
	}()

	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
	sqlwatch.Attach(cfg)
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	// 00018 の SQL は、db パッケージの中に埋め込まれている。テストからは、同じフォルダーを直接読む。
	sqlDB := stdlib.OpenDBFromPool(pool)
	defer func() { _ = sqlDB.Close() }()
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, os.DirFS("../db/migrations"))
	if err != nil {
		t.Fatal(err)
	}

	// 00017 まで（00018 の前の形）：指紋は NOT NULL。
	if _, err := provider.UpTo(ctx, 17); err != nil {
		t.Fatalf("00017 まで上げられません: %v", err)
	}
	var userID, wsID, convID int64
	if err := pool.QueryRow(ctx, `INSERT INTO users (login_id, password_hash, display_name) VALUES ('mig00018', 'x', 'a') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx,
		`INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ('w', $1, $1, 'mig00018-workspace-key') RETURNING id`, userID).Scan(&wsID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx,
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', 'c', false) RETURNING id`, wsID).Scan(&convID); err != nil {
		t.Fatal(err)
	}
	type seed struct {
		body    string
		deleted bool
	}
	seeds := []seed{{"はい", true}, {"いいえ", true}, {"残る文", false}, {"もう 1 つ残る", false}}
	ids := make([]int64, len(seeds))
	for i, s := range seeds {
		deleted := "NULL"
		stored := s.body
		if s.deleted {
			deleted = "now()"
			stored = "" // 消したメッセージの本文は空（指紋は、消す前の本文のまま残っていた）
		}
		if err := pool.QueryRow(ctx,
			`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, sent_body_sha256, deleted_at)
			 VALUES ($1, $2, $3, $4, $5, sha256(convert_to($6, 'UTF8')), `+deleted+`) RETURNING id`,
			convID, i+1, userID, stored, "mig00018-message-key-"+string(rune('a'+i)), s.body).Scan(&ids[i]); err != nil {
			t.Fatalf("%d 行目を入れられません: %v", i, err)
		}
	}
	read := func(id int64) []byte {
		var sum []byte
		if err := pool.QueryRow(ctx, `SELECT sent_body_sha256 FROM messages WHERE id = $1`, id).Scan(&sum); err != nil {
			t.Fatal(err)
		}
		return sum
	}
	constraintExists := func() bool {
		var n int
		if err := pool.QueryRow(ctx,
			`SELECT count(*) FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
			  WHERE n.nspname = $1 AND r.relname = 'messages' AND c.conname = 'messages_sent_body_sha256_deleted'`, schema).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n > 0
	}
	// 上げる前：消した行にも指紋がある（当てられる状態）。
	for i, s := range seeds {
		want := sha256.Sum256([]byte(s.body))
		if got := read(ids[i]); string(got) != string(want[:]) {
			t.Fatalf("上げる前の %d 行目の指紋 = %x", i, got)
		}
	}
	if constraintExists() {
		t.Fatal("00017 の時点で制約がもうある")
	}

	checkUp := func(label string) {
		t.Helper()
		for i, s := range seeds {
			got := read(ids[i])
			if s.deleted {
				if got != nil {
					t.Errorf("%s: 消した %d 行目（%q）の指紋が残っている: %x", label, i, s.body, got)
				}
				continue
			}
			want := sha256.Sum256([]byte(s.body))
			if string(got) != string(want[:]) {
				t.Errorf("%s: 消していない %d 行目の指紋が変わった: %x", label, i, got)
			}
		}
		if !constraintExists() {
			t.Errorf("%s: 制約 messages_sent_body_sha256_deleted がない", label)
		}
		// 上げたあとは、制約が効く。
		_, err := pool.Exec(ctx, `UPDATE messages SET sent_body_sha256 = NULL WHERE id = $1`, ids[2])
		ddWantCheckViolation(t, label+"：消していないのに NULL", err)
	}

	// 00018 に上げる。
	if _, err := provider.UpTo(ctx, 18); err != nil {
		t.Fatalf("00018 に上げられません: %v", err)
	}
	checkUp("上げたあと")

	// 戻す：消した行は空の本文の指紋で埋まる（NOT NULL に戻る）・制約はなくなる・行は残る。
	if _, err := provider.Down(ctx); err != nil {
		t.Fatalf("00018 を戻せません: %v", err)
	}
	empty := sha256.Sum256([]byte(""))
	for i, s := range seeds {
		got := read(ids[i])
		want := sha256.Sum256([]byte(s.body))
		if s.deleted {
			want = empty
		}
		if string(got) != string(want[:]) {
			t.Errorf("戻したあとの %d 行目（%q）の指紋 = %x", i, s.body, got)
		}
	}
	if constraintExists() {
		t.Error("戻したのに制約が残っている")
	}
	if _, err := pool.Exec(ctx, `UPDATE messages SET sent_body_sha256 = NULL WHERE id = $1`, ids[2]); err == nil {
		t.Error("戻したあと、指紋に NULL が入ってしまう（NOT NULL に戻っていない）")
	}

	// もう一度上げる：同じ結果。
	if _, err := provider.UpTo(ctx, 18); err != nil {
		t.Fatalf("もう一度 00018 に上げられません: %v", err)
	}
	checkUp("上げ直したあと")
}
