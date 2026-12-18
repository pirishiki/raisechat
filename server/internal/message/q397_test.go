package message

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// L-65 の Q-397 の場面 RP-01〜RP-07・RX-01・RX-03・RX-04（DB 設計書 5.3 の表）。
// 根拠は設計書だけ：5 章の「鍵を持つ間の往復」の Q-397 の部分、5.3 の表（RP・RX・S-13・E-11 と、割りこみ方の手本の E-08・E-15・E-29・S-16）、
// requirements.md の Q-397・Q-98。製品のコード（service.go の send・reaction.go の react・edit.go）の今の作りには合わせていない。
// 前からのテストで確かめる場面（新しく作らない）：
//   RP-03 … TestThreadMatrixReply・TestThreadChangeNumbers（thread_test.go）
//   RP-07 … TestMentionNotifyTargetsDM（mention_test.go。「b が a の親に返信」と「b が関わっていないスレッドの返信」の通知の相手を確かめる）
//   RX-02 … TestReactionAddMineAndUsers・TestReactionRemove（reaction_test.go）
// このファイルで足す名前は、ほかと重ならないよう q397 で始める。

// --- 道具 ---

// q397Trigger は、そのテストの間だけ、条件に合う行の変化で動く決まり（TRIGGER）を入れる。
// 条件（when）は、そのテストで作った行の番号に絞ること。ほかのテストの動きに効かないようにするため。名前には、その番号を入れる。
// 終わったら必ず外す（t.Cleanup）。body は plpgsql の本体（BEGIN と END は付けない）。
func q397Trigger(t *testing.T, pool *pgxpool.Pool, name, timing, table, when, body string) {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `CREATE FUNCTION `+name+`() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN `+body+` RETURN NULL; END $$`); err != nil {
		t.Fatalf("仕掛けの関数を作れません: %v", err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DROP FUNCTION IF EXISTS `+name+`() CASCADE`) })
	if _, err := pool.Exec(ctx, fmt.Sprintf(`CREATE TRIGGER %s %s ON %s FOR EACH ROW WHEN (%s) EXECUTE FUNCTION %s()`, name, timing, table, when, name)); err != nil {
		t.Fatalf("仕掛けの TRIGGER を作れません: %v", err)
	}
}

// q397Seq は、そのテストの間だけの連番を作る。仕掛けが動いたかを、巻き戻らない印として残すために使う
// （連番は、tx が巻き戻っても戻らない）。
func q397Seq(t *testing.T, pool *pgxpool.Pool, name string) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `CREATE SEQUENCE `+name); err != nil {
		t.Fatalf("連番を作れません: %v", err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DROP SEQUENCE IF EXISTS `+name) })
}

// q397SeqCalled は、その連番が 1 回でも使われた（仕掛けが動いた）か。
func q397SeqCalled(t *testing.T, pool *pgxpool.Pool, name string) bool {
	t.Helper()
	var called bool
	if err := pool.QueryRow(context.Background(), `SELECT is_called FROM `+name).Scan(&called); err != nil {
		t.Fatal(err)
	}
	return called
}

// q397World は、オーナー・a・b が入ったチャンネル 1 つ（convID）と、同じ人たちが入った別のチャンネル（other）。
type q397World struct {
	edWorld
	other int64
}

func q397NewWorld(t *testing.T, ws *workspace.Service, pool *pgxpool.Pool, public bool) q397World {
	t.Helper()
	w := edNewWorld(t, ws, pool, public)
	other := tAddChannel(t, pool, w.wsID)
	for _, u := range []int64{w.ownerID, w.a, w.b} {
		tJoinConversation(t, pool, other, u)
	}
	return q397World{edWorld: w, other: other}
}

// =====================================================================
// RP-01：返信の 1 つの文（Q-397）の組み合わせの全マス
//   親の状態 6（使える・その会話にない 2 つ・親が返信・消されて返信なし・消されて返信が残る）× 書けるか 2 × 合言葉 2 ＝ 24 マス
// =====================================================================

type q397RPWant int

const (
	rpNew    q397RPWant = iota // 返信が入る
	rpReplay                   // 前の返信を返す（Replayed）
	rpErr                      // 断り（err を見る）
)

type q397RPCell struct {
	parent   string // thrP1〜thrP6（thread_test.go の「親の状態」）
	writable bool   // true：入っている／false：送信が会話の行の鍵を待つ間に、プライベートチャンネルから外されて確定する
	second   bool   // true：同じ合言葉の 1 回目がもう入っている
	want     q397RPWant
	err      error  // want が rpErr のときの断り
	never    string // 空でなければ「起きない」。その理由
}

const (
	// 「起きない」の理由。1 回目が同じ親で入ることがないので、2 回目を作れない。
	rpNeverIsReply = "親が返信のとき、同じ親への 1 回目の返信は断られて入らない（返信への返信は作れない）。別の親で 1 回目を入れると、同じ合言葉・別の返信先（Q-122）の場面になり、このマスではない"
	rpNeverNoMsg   = "その会話にない番号の親への 1 回目の返信は断られて入らない。別の親で 1 回目を入れると、同じ合言葉・別の返信先（Q-122）の場面になり、このマスではない"
)

var q397RP01 = []q397RPCell{
	// P1：使える親
	{thrP1, true, false, rpNew, nil, ""},
	{thrP1, true, true, rpReplay, nil, ""},
	{thrP1, false, false, rpErr, ErrNotFound, ""},
	{thrP1, false, true, rpErr, ErrNotFound, ""},
	// P2：消されているが、消されていない返信が残る親
	{thrP2, true, false, rpNew, nil, ""},
	{thrP2, true, true, rpReplay, nil, ""},
	{thrP2, false, false, rpErr, ErrNotFound, ""},
	{thrP2, false, true, rpErr, ErrNotFound, ""},
	// P3：消されていて、消されていない返信もない親。2 回目は、前の返信がもう消えているので、Q-98 の決まりで「削除されました」
	{thrP3, true, false, rpErr, ErrParentDeleted, ""},
	{thrP3, true, true, rpErr, ErrMessageDeleted, ""},
	{thrP3, false, false, rpErr, ErrNotFound, ""},
	{thrP3, false, true, rpErr, ErrNotFound, ""},
	// P4：親が返信
	{thrP4, true, false, rpErr, ErrParentIsReply, ""},
	{thrP4, true, true, rpErr, nil, rpNeverIsReply},
	{thrP4, false, false, rpErr, ErrNotFound, ""},
	{thrP4, false, true, rpErr, ErrNotFound, ""},
	// P5：どこにもない番号
	{thrP5, true, false, rpErr, ErrParentNotFound, ""},
	{thrP5, true, true, rpErr, nil, rpNeverNoMsg},
	{thrP5, false, false, rpErr, ErrNotFound, ""},
	{thrP5, false, true, rpErr, ErrNotFound, ""},
	// P6：ほかの会話のメッセージの番号
	{thrP6, true, false, rpErr, ErrParentNotFound, ""},
	{thrP6, true, true, rpErr, nil, rpNeverNoMsg},
	{thrP6, false, false, rpErr, ErrNotFound, ""},
	{thrP6, false, true, rpErr, ErrNotFound, ""},
}

func q397RPName(c q397RPCell) string {
	w, k := "書ける", "はじめて"
	if !c.writable {
		w = "書けない"
	}
	if c.second {
		k = "2回目"
	}
	return c.parent + "_" + w + "_" + k
}

func TestQ397RP01ReplyMatrix(t *testing.T) {
	svc, ws, pool := edOpen(t)
	if len(q397RP01) != 24 {
		t.Fatalf("表のマスの数 = %d、24（6 × 2 × 2）のはず", len(q397RP01))
	}
	seen := map[string]bool{}
	for _, c := range q397RP01 {
		name := q397RPName(c)
		if seen[name] {
			t.Fatalf("表のマスが重なっています: %s", name)
		}
		seen[name] = true
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			w := q397World2(t, ws, pool)

			if c.never != "" {
				// 「起きない」の理由が本当かを確かめる：1 回目の返信が、この親では断られて入らない。
				f := thrMake(t, svc, w, c.parent)
				_, err := svc.Reply(ctx, w.b, w.wsID, w.convID, f.parent, "同じ文", tKey())
				thrWantErr(t, "1 回目の返信（これが入らないので、2 回目のマスは作れない）", err, thrReplyErrOf(c.parent))
				return
			}

			f := thrMake(t, svc, w, c.parent)
			actor, key, body := w.b, tKey(), "新しい返信"
			if c.second {
				switch c.parent {
				case thrP1, thrP2:
					actor, key, body = f.keyUser, f.key, f.body
				case thrP3:
					actor, key, body = f.delUser, f.delKey, f.delBody
				default:
					// 書けない人の 2 回目。同じ合言葉の 1 回目が、生きている別の親に入っている。
					x, _ := edSend(t, svc, w.edWorld, w.a, "別の親")
					body = "同じ文"
					if _, err := svc.Reply(ctx, actor, w.wsID, w.convID, x.ID, body, key); err != nil {
						t.Fatalf("1 回目の返信を入れられません: %v", err)
					}
				}
			}

			before, beforeOther := thrSnapOf(t, pool, w.convID), thrSnapOf(t, pool, w.other)
			var parentRow edRow
			if c.parent != thrP5 {
				parentRow = edGetRow(t, pool, f.parent)
			}

			var sent Sent
			var err error
			if c.writable {
				sent, err = svc.Reply(ctx, actor, w.wsID, w.convID, f.parent, body, key)
			} else {
				h := l65LockConv(t, pool, w.convID)
				l65Leave(t, h, w.convID, actor)
				out, full := l65Tee(l65GoReply(svc, w.edWorld, actor, f.parent, body, key), l65SendErr)
				h.start(t, "返信", func() <-chan edOut { return out })
				h.commit(t)
				r := l65Recv(t, "返信", full)
				sent, err = r.sent, r.err
			}

			switch c.want {
			case rpNew:
				if err != nil {
					t.Fatalf("返信できません: %v", err)
				}
				if sent.Replayed || sent.Message.ParentID != f.parent || sent.Message.Body != body {
					t.Errorf("返信 = %+v・Replayed %v、新しく入るはず", sent.Message, sent.Replayed)
				}
				thrWantSnap(t, pool, "入ったあと", w.convID, thrSnap{before.Rows + 1, before.LastSeq + 1, before.LastChange + 1})
				if r := edGetRow(t, pool, f.parent); r.ChangeSeq != sent.Change || r.Deleted != parentRow.Deleted {
					t.Errorf("親の行 = %+v、change_seq は %d（返信の Change）・消した印は前のまま %v のはず", r, sent.Change, parentRow.Deleted)
				}
			case rpReplay:
				if err != nil {
					t.Fatalf("2 回目の送信が断られました: %v", err)
				}
				if !sent.Replayed || f.last == nil || sent.Message.ID != f.last.ID {
					t.Errorf("2 回目 = %+v・Replayed %v、前の返信を返すはず", sent.Message, sent.Replayed)
				}
				thrWantSnap(t, pool, "2 回目のあと", w.convID, before)
				if r := edGetRow(t, pool, f.parent); r != parentRow {
					t.Errorf("親の行 = %+v、%+v のまま", r, parentRow)
				}
			case rpErr:
				thrWantErr(t, "断り", err, c.err)
				thrWantSnap(t, pool, "断られたあと（この会話）", w.convID, before)
				if c.parent != thrP5 {
					if r := edGetRow(t, pool, f.parent); r != parentRow {
						t.Errorf("親の行 = %+v、%+v のまま（親の change_seq も進まない）", r, parentRow)
					}
				}
			}
			thrWantSnap(t, pool, "ほかの会話", w.other, beforeOther)
		})
	}
}

// q397World2 は、thrWorld（本流の会話と、ほかの会話）を作る。thrMake が使う形。
func q397World2(t *testing.T, ws *workspace.Service, pool *pgxpool.Pool) thrWorld {
	t.Helper()
	return thrNewWorld(t, ws, pool)
}

// =====================================================================
// RP-02：書けるときの「その会話にない」の 2 つ
// =====================================================================

func TestQ397RP02ParentNotInConversation(t *testing.T) {
	svc, ws, pool := edOpen(t)
	for _, state := range []string{thrP6, thrP5} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			w := thrNewWorld(t, ws, pool)
			f := thrMake(t, svc, w, state)
			before, beforeOther := thrSnapOf(t, pool, w.convID), thrSnapOf(t, pool, w.other)
			var otherRow edRow
			if state == thrP6 {
				otherRow = edGetRow(t, pool, f.parent)
			}
			_, err := svc.Reply(ctx, w.b, w.wsID, w.convID, f.parent, "返信", tKey())
			thrWantErr(t, "返信", err, ErrParentNotFound)
			thrWantSnap(t, pool, "この会話", w.convID, before)
			thrWantSnap(t, pool, "ほかの会話", w.other, beforeOther)
			if state == thrP6 {
				if r := edGetRow(t, pool, f.parent); r != otherRow {
					t.Errorf("ほかの会話のメッセージの行 = %+v、%+v のまま（change_seq も進まない）", r, otherRow)
				}
			}
		})
	}
}

// =====================================================================
// RP-04：同じ親に、2 本の接続から同時に返信する（20 回）
// =====================================================================

func TestQ397RP04ConcurrentReplies(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	for i := 1; i <= 20; i++ {
		t.Run(fmt.Sprintf("%d回目", i), func(t *testing.T) {
			parent, _ := edSend(t, svc, w, w.a, "親")
			users := [2]int64{w.a, w.b}
			var res [2]l65SendOut
			start := make(chan struct{})
			var wg sync.WaitGroup
			for k := range users {
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
					defer cancel()
					s, err := svc.Reply(ctx, users[k], w.wsID, w.convID, parent.ID, fmt.Sprintf("返信 %d", k), tKey())
					res[k] = l65SendOut{sent: s, err: err}
				}()
			}
			close(start)
			wg.Wait()

			for k, r := range res {
				if r.err != nil {
					t.Fatalf("返信 %d = %v、2 本とも入るはず", k, r.err)
				}
				if r.sent.Replayed || r.sent.Message.ParentID != parent.ID {
					t.Errorf("返信 %d = %+v・Replayed %v", k, r.sent.Message, r.sent.Replayed)
				}
			}
			if res[0].sent.Change == res[1].sent.Change {
				t.Errorf("2 本の Change が同じ %d（別々の番号のはず）", res[0].sent.Change)
			}
			later := res[0].sent.Change
			if res[1].sent.Change > later {
				later = res[1].sent.Change
			}
			if row := edGetRow(t, pool, parent.ID); row.ChangeSeq != later {
				t.Errorf("親の change_seq = %d、あとに入った返信のまとまりの last_change %d のはず", row.ChangeSeq, later)
			}
			if got := edLastChange(t, pool, w.convID); got != later {
				t.Errorf("last_change = %d、あとに入った返信の Change %d のはず", got, later)
			}
			got, err := svc.Get(context.Background(), w.a, w.wsID, w.convID, parent.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got.ReplyCount != 2 {
				t.Errorf("親の返信の数 = %d、2 のはず（2 ずつ増える）", got.ReplyCount)
			}
		})
	}
}

// =====================================================================
// RP-05：返信が会話の行の鍵を待っている間に、親を書いた人が親を消して確定する
// =====================================================================

func TestQ397RP05ParentDeletedWhileWaiting(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	parent, _ := edSend(t, svc, w, w.a, "親") // 消されていない返信は 1 つもない
	before := thrSnapOf(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	// 親を書いた人が親を消して確定する（別の接続の tx。本文を空にして、消した印を付ける）。
	if _, err := h.tx.Exec(context.Background(),
		`UPDATE messages SET deleted_at = now(), body = '', sent_body_sha256 = NULL WHERE id = $1`, parent.ID); err != nil {
		t.Fatalf("親を消せません: %v", err)
	}
	out, full := l65Tee(l65GoReply(svc, w, w.b, parent.ID, "返信", tKey()), l65SendErr)
	h.start(t, "返信", func() <-chan edOut { return out })
	h.commit(t)

	r := l65Recv(t, "返信", full)
	thrWantErr(t, "返信", r.err, ErrParentDeleted)
	thrWantSnap(t, pool, "断られたあと", w.convID, before)
	if n := tCount(t, pool, `SELECT count(*) FROM messages WHERE parent_id = $1`, parent.ID); n != 0 {
		t.Errorf("親にぶら下がる返信の行 = %d、0 のはず（入らない）", n)
	}
}

// =====================================================================
// RP-06：返信の 1 つの文が DB で失敗する（親の版を進める UPDATE が失敗する仕掛け）
// =====================================================================

func TestQ397RP06ReplyStatementFails(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	parent, _ := edSend(t, svc, w, w.a, "親")
	before := thrSnapOf(t, pool, w.convID)
	parentRow := edGetRow(t, pool, parent.ID)

	// この親の行の UPDATE だけが失敗する（番号に絞ってあるので、ほかのテストには効かない）。
	name := fmt.Sprintf("q397_rp06_%d", parent.ID)
	q397Seq(t, pool, name+"_seq")
	q397Trigger(t, pool, name, "BEFORE UPDATE", "messages", fmt.Sprintf("OLD.id = %d", parent.ID),
		`PERFORM nextval('`+name+`_seq'); RAISE EXCEPTION 'Q-397 のテスト用の失敗';`)

	sent, err := svc.Reply(context.Background(), w.b, w.wsID, w.convID, parent.ID, "返信", tKey())
	if err == nil {
		t.Fatalf("結果 = %+v・エラーなし、1 つの文が失敗したのでエラーのはず", sent)
	}
	if !q397SeqCalled(t, pool, name+"_seq") {
		t.Errorf("仕掛けが動いていない（親の版を進める UPDATE がこの呼び出しで送られていない）。エラー: %v", err)
	}
	thrWantSnap(t, pool, "失敗のあと", w.convID, before)
	if r := edGetRow(t, pool, parent.ID); r != parentRow {
		t.Errorf("親の行 = %+v、%+v のまま（親の change_seq も進まない）", r, parentRow)
	}
	if n := tCount(t, pool, `SELECT count(*) FROM messages WHERE parent_id = $1`, parent.ID); n != 0 {
		t.Errorf("親にぶら下がる返信の行 = %d、0 のはず（半端に残らない）", n)
	}
}

// =====================================================================
// RX-01：リアクションの鍵の道（Q-397）の組み合わせの全マス
//   鍵のあとに見える状態 6 × 操作 5 ＝ 30 マス
//   鍵の道に進ませるため、入り口の確かめ（呼んで最初にプールへ送られた文）が終わった直後、鍵を取る前に、ほかの接続で状態を変えて確定する（E-08 と同じ）。
//   「メッセージがない（ほかの会話のメッセージの番号）」は、入り口から既にないので、割りこみは要らない（変えようがない）。
// =====================================================================

type q397RXState int

const (
	rxsReady      q397RXState = iota // 入っている・読める
	rxsNotJoined                     // 入っていないパブリック
	rxsUnreadable                    // 読めない（プライベートから外された）
	rxsNoMsg                         // メッセージがない（ほかの会話のメッセージの番号）
	rxsDeleted                       // メッセージが消された
	rxsKicked                        // ワークスペースからキックされた
)

type q397RXOp int

const (
	rxoAddNew         q397RXOp = iota // 新しい種類を付ける
	rxoAddExisting                    // もう付いているものを付ける
	rxoAdd21st                        // 21 種類目を付ける
	rxoRemoveExisting                 // 付いているものを取り消す
	rxoRemoveMissing                  // 付いていないものを取り消す
)

var q397RXStateNames = map[q397RXState]string{
	rxsReady: "入っている読める", rxsNotJoined: "入っていないパブリック", rxsUnreadable: "読めない",
	rxsNoMsg: "メッセージがない", rxsDeleted: "消された", rxsKicked: "キック",
}

var q397RXOpNames = map[q397RXOp]string{
	rxoAddNew: "新しい種類を付ける", rxoAddExisting: "もう付いているものを付ける", rxoAdd21st: "21種類目を付ける",
	rxoRemoveExisting: "付いているものを取り消す", rxoRemoveMissing: "付いていないものを取り消す",
}

type q397RXCell struct {
	state   q397RXState
	op      q397RXOp
	err     error // 断り（nil なら成功）
	changed bool  // 成功のとき、Changed
	never   string
}

var q397RX01 = []q397RXCell{
	// 入っている・読める
	{rxsReady, rxoAddNew, nil, true, ""},
	{rxsReady, rxoAddExisting, nil, false, ""},
	{rxsReady, rxoAdd21st, ErrTooManyReactions, false, ""},
	{rxsReady, rxoRemoveExisting, nil, true, ""},
	{rxsReady, rxoRemoveMissing, nil, false, ""},
	// 入っていないパブリック
	{rxsNotJoined, rxoAddNew, ErrNotJoined, false, ""},
	{rxsNotJoined, rxoAddExisting, ErrNotJoined, false, ""},
	{rxsNotJoined, rxoAdd21st, ErrNotJoined, false, ""},
	{rxsNotJoined, rxoRemoveExisting, ErrNotJoined, false, ""},
	{rxsNotJoined, rxoRemoveMissing, ErrNotJoined, false, ""},
	// 読めない（プライベートから外された）
	{rxsUnreadable, rxoAddNew, ErrNotFound, false, ""},
	{rxsUnreadable, rxoAddExisting, ErrNotFound, false, ""},
	{rxsUnreadable, rxoAdd21st, ErrNotFound, false, ""},
	{rxsUnreadable, rxoRemoveExisting, ErrNotFound, false, ""},
	{rxsUnreadable, rxoRemoveMissing, ErrNotFound, false, ""},
	// メッセージがない（ほかの会話のメッセージの番号）
	{rxsNoMsg, rxoAddNew, ErrMessageNotFound, false, ""},
	{rxsNoMsg, rxoAddExisting, ErrMessageNotFound, false, ""},
	{rxsNoMsg, rxoAdd21st, ErrMessageNotFound, false, ""},
	{rxsNoMsg, rxoRemoveExisting, ErrMessageNotFound, false, ""},
	{rxsNoMsg, rxoRemoveMissing, ErrMessageNotFound, false, ""},
	// メッセージが消された
	{rxsDeleted, rxoAddNew, ErrMessageDeleted, false, ""},
	{rxsDeleted, rxoAddExisting, ErrMessageDeleted, false, ""},
	{rxsDeleted, rxoAdd21st, ErrMessageDeleted, false, ""},
	{rxsDeleted, rxoRemoveExisting, ErrMessageDeleted, false, ""},
	{rxsDeleted, rxoRemoveMissing, ErrMessageDeleted, false, ""},
	// ワークスペースからキックされた
	{rxsKicked, rxoAddNew, ErrNotFound, false, ""},
	{rxsKicked, rxoAddExisting, ErrNotFound, false, ""},
	{rxsKicked, rxoAdd21st, ErrNotFound, false, ""},
	{rxsKicked, rxoRemoveExisting, ErrNotFound, false, ""},
	{rxsKicked, rxoRemoveMissing, ErrNotFound, false, ""},
}

// q397RXSnap は、リアクションの鍵の道の前後で「前のまま」を確かめる写し。
type q397RXSnap struct {
	rows        int   // 対象のメッセージの reactions の行
	msg         edRow // 対象のメッセージの行（change_seq を含む）
	last        int64 // 会話の last_change
	bystander   edRow // ほかの会話のメッセージの行
	bystanderRx int   // ほかの会話のメッセージの reactions の行
	otherLast   int64 // ほかの会話の last_change
}

func TestQ397RX01ReactionMatrix(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	if len(q397RX01) != 30 {
		t.Fatalf("表のマスの数 = %d、30（6 × 5）のはず", len(q397RX01))
	}
	seen := map[string]bool{}
	for _, c := range q397RX01 {
		name := q397RXStateNames[c.state] + "_" + q397RXOpNames[c.op]
		if seen[name] {
			t.Fatalf("表のマスが重なっています: %s", name)
		}
		seen[name] = true
		t.Run(name, func(t *testing.T) {
			if c.never != "" {
				return
			}
			ctx := context.Background()
			w := q397NewWorld(t, ws, pool, c.state == rxsNotJoined)
			ow := w.edWorld
			ow.convID = w.other

			// 対象のメッセージ（書いたのは b。操作するのは a）。「メッセージがない」は、ほかの会話のメッセージの番号を使う。
			target := w.edWorld
			if c.state == rxsNoMsg {
				target = ow
			}
			msg, _ := edSend(t, svc0, target, w.b, "本文")
			bystander, _ := edSend(t, svc0, ow, w.b, "ほかの会話の別のメッセージ")
			emoji := rxEmo(0)

			take := func() q397RXSnap {
				return q397RXSnap{
					rows: rxRows(t, pool, msg.ID), msg: edGetRow(t, pool, msg.ID), last: edLastChange(t, pool, w.convID),
					bystander: edGetRow(t, pool, bystander.ID), bystanderRx: rxRows(t, pool, bystander.ID), otherLast: edLastChange(t, pool, w.other),
				}
			}

			// 用意（入り口の確かめが見る、変える前の状態）と、割りこみ（鍵を取る前に、ほかの接続で変えて確定する）。
			var hook func()
			stateHook := func() {
				switch c.state {
				case rxsNotJoined, rxsUnreadable:
					hook = func() { l65xDropMember(t, pool, w.convID, w.a) }
				case rxsDeleted:
					hook = func() {
						if _, err := svc0.Delete(ctx, w.b, w.wsID, w.convID, msg.ID); err != nil {
							t.Errorf("割りこみの削除が失敗しました: %v", err)
						}
					}
				case rxsKicked:
					hook = func() { l65xKick(t, pool, w.wsID, w.a) }
				}
			}
			switch c.op {
			case rxoAddNew:
				stateHook()
			case rxoAddExisting:
				if c.state == rxsReady {
					// 入り口は「付いていない」と見る。そのあとに、ほかの接続が同じ人の同じ絵文字を付けて確定する。
					hook = func() { rxAdd(t, svc0, w.edWorld, w.a, msg.ID, emoji) }
				} else {
					rxAdd(t, svc0, target, w.a, msg.ID, emoji)
					stateHook()
				}
			case rxoAdd21st:
				for i := 0; i < 20; i++ {
					rxAdd(t, svc0, target, w.b, msg.ID, rxEmo(i))
				}
				stateHook()
			case rxoRemoveExisting:
				rxAdd(t, svc0, target, w.a, msg.ID, emoji)
				stateHook()
			case rxoRemoveMissing:
				if c.state == rxsReady {
					// 入り口は「付いている」と見る。そのあとに、ほかの接続が取り消して確定する。
					rxAdd(t, svc0, target, w.a, msg.ID, emoji)
					hook = func() { rxRemove(t, svc0, w.edWorld, w.a, msg.ID, emoji) }
				} else {
					stateHook()
				}
			}

			traced, tr, _ := l65TracedService(t)
			var afterHook q397RXSnap
			hookRan := false
			tr.reset()
			tr.interruptAfterFirst(func() {
				if hook != nil {
					hook()
					hookRan = true
				}
				afterHook = take() // 割りこみのあと（「前のまま」の「前」）
			})

			var got Reacted
			var err error
			switch c.op {
			case rxoAddNew, rxoAddExisting:
				got, err = traced.AddReaction(ctx, w.a, w.wsID, w.convID, msg.ID, emoji)
			case rxoAdd21st:
				got, err = traced.AddReaction(ctx, w.a, w.wsID, w.convID, msg.ID, rxEmo(20))
			default:
				got, err = traced.RemoveReaction(ctx, w.a, w.wsID, w.convID, msg.ID, emoji)
			}
			if hook != nil && !hookRan {
				t.Fatalf("割りこみが働かなかった。送られた文：%s", l65Show(tr.snapshot()))
			}

			if c.err != nil {
				thrWantErr(t, "断り", err, c.err)
			} else if err != nil {
				t.Fatalf("結果 = %v、成功のはず。送られた文：%s", err, l65Show(tr.snapshot()))
			}
			if got.Changed != c.changed {
				t.Errorf("Changed = %v、%v のはず", got.Changed, c.changed)
			}
			after := take()
			if !c.changed {
				// 断ったマスと何も変えないマス：reactions の行・メッセージの change_seq・会話の last_change が前のまま。
				if after != afterHook {
					t.Errorf("前のままのはずが変わった: 前 %+v → 後 %+v", afterHook, after)
				}
				return
			}
			// 変えたマス：付けると 1 行増え、取り消すと 1 行減る。last_change は 1 進み、メッセージの change_seq はその数。
			wantRows := afterHook.rows + 1
			if c.op == rxoRemoveExisting {
				wantRows = afterHook.rows - 1
			}
			if after.rows != wantRows {
				t.Errorf("reactions の行 = %d、%d のはず", after.rows, wantRows)
			}
			if after.last != afterHook.last+1 || after.msg.ChangeSeq != after.last {
				t.Errorf("last_change = %d・メッセージの change_seq = %d、%d・同じ数のはず", after.last, after.msg.ChangeSeq, afterHook.last+1)
			}
			if got.Change != after.last {
				t.Errorf("Change = %d、%d のはず", got.Change, after.last)
			}
			// ほかの会話のメッセージの行は変わらない。
			if after.bystander != afterHook.bystander || after.bystanderRx != afterHook.bystanderRx || after.otherLast != afterHook.otherLast {
				t.Errorf("ほかの会話が変わった: 前 %+v → 後 %+v", afterHook, after)
			}
		})
	}
}

// =====================================================================
// RX-03：リアクションの鍵の道のまとめて送る（Batch）の途中で、呼び出しが打ち切られる・途中の文が失敗する
//   付ける（取り消す）文が実際に動いたあとに、巻き戻ることを見る。仕掛けは、そのテストのメッセージの番号の行だけに効く。
// =====================================================================

func TestQ397RX03BatchCutOrFails(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	for _, add := range []bool{true, false} {
		for _, kind := range []string{"途中の文が失敗する", "途中で打ち切られる"} {
			opName := "付ける"
			if !add {
				opName = "取り消す"
			}
			t.Run(opName+"_"+kind, func(t *testing.T) {
				w := edNewWorld(t, ws, pool, false)
				m, _ := edSend(t, svc0, w, w.b, "本文")
				m2, _ := edSend(t, svc0, w, w.b, "あとの呼び出しに使う別のメッセージ")
				if !add {
					rxAdd(t, svc0, w, w.a, m.ID, rxEmo(0))
				}
				beforeRows, beforeRow, beforeLast := rxRows(t, pool, m.ID), edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

				// 付ける文（INSERT）か、取り消す文（DELETE）のあと、この行の番号だけで動く仕掛けを置く。
				name := fmt.Sprintf("q397_rx03_%v_%d", add, m.ID)
				q397Seq(t, pool, name+"_seq")
				body := `PERFORM nextval('` + name + `_seq'); RAISE EXCEPTION 'Q-397 のテスト用の失敗';`
				if kind == "途中で打ち切られる" {
					body = `PERFORM nextval('` + name + `_seq'); PERFORM pg_sleep(20);`
				}
				if add {
					q397Trigger(t, pool, name, "AFTER INSERT", "reactions", fmt.Sprintf("NEW.message_id = %d", m.ID), body)
				} else {
					q397Trigger(t, pool, name, "AFTER DELETE", "reactions", fmt.Sprintf("OLD.message_id = %d", m.ID), body)
				}

				cutSvc, _, cutPool := l65xCutService(t, 1) // 接続 1 本の集まり
				ctx, cancel := context.WithCancel(testwait.Context(t))
				defer cancel()
				if kind == "途中で打ち切られる" {
					// 付ける（取り消す）文が動いて、仕掛けの中で待っているのが見えたら、呼び出しの札を打ち切る。
					go func() {
						until := time.Now().Add(testwait.GiveUp) // 見切り（合否ではない）
						for time.Now().Before(until) {
							var called bool
							if err := pool.QueryRow(context.Background(), `SELECT is_called FROM `+name+`_seq`).Scan(&called); err == nil && called {
								cancel()
								return
							}
							time.Sleep(10 * time.Millisecond)
						}
						cancel()
					}()
				}

				var got Reacted
				var err error
				if add {
					got, err = cutSvc.AddReaction(ctx, w.a, w.wsID, w.convID, m.ID, rxEmo(0))
				} else {
					got, err = cutSvc.RemoveReaction(ctx, w.a, w.wsID, w.convID, m.ID, rxEmo(0))
				}
				if err == nil {
					t.Fatalf("結果 = %+v・エラーなし、途中で失敗・打ち切りなのでエラーのはず", got)
				}
				if got.Changed || got.Change != 0 {
					t.Errorf("結果 = %+v、何も確定しないので Changed false・Change 0 のはず（知らせない）", got)
				}
				if !q397SeqCalled(t, pool, name+"_seq") {
					t.Errorf("仕掛けが動いていない（付ける・取り消す文が、この呼び出しで送られていない）。エラー: %v", err)
				}
				// 何も確定しない。
				if n := rxRows(t, pool, m.ID); n != beforeRows {
					t.Errorf("reactions の行 = %d、%d のまま", n, beforeRows)
				}
				if r := edGetRow(t, pool, m.ID); r != beforeRow {
					t.Errorf("メッセージの行 = %+v、%+v のまま（change_seq も進まない）", r, beforeRow)
				}
				if n := edLastChange(t, pool, w.convID); n != beforeLast {
					t.Errorf("last_change = %d、%d のまま", n, beforeLast)
				}

				// 接続 1 本の集まりでも、そのあとの呼び出しがふつうに動く（接続が使える形で返る）。
				next, nextErr := cutSvc.AddReaction(testwait.Context(t), w.a, w.wsID, w.convID, m2.ID, rxEmo(1))
				if nextErr != nil || !next.Changed {
					t.Errorf("そのあとの呼び出し = Changed %v・%v、ふつうに付くはず", next.Changed, nextErr)
				}
				if n := cutPool.Stat().AcquiredConns(); n != 0 {
					t.Errorf("使われたままの接続 = %d、0 のはず（集まりに返る）", n)
				}
			})
		}
	}
}

// =====================================================================
// RX-04：取り消し（鍵の道）の往復
// =====================================================================

func TestQ397RX04RemoveRoundTrips(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc0, w, w.b, "本文")
	rxAdd(t, svc0, w, w.a, m.ID, rxEmo(0))
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	got, err := svc.RemoveReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
	if err != nil {
		t.Fatalf("取り消せません: %v", err)
	}
	if !got.Changed {
		t.Fatalf("Changed = false、true のはず")
	}
	l65WantAfterUpdate(t, "RX-04", tr, 2, true)
}

// =====================================================================
// RX-05：どこにもない番号のメッセージに、付ける・取り消す
// → 「メッセージが見つかりません」（ErrMessageNotFound）。reactions の行・会話の last_change は前のまま。
// =====================================================================

func TestQ397RX05MissingMessage(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.b, "本文") // 同じ会話にある別のメッセージ（変わらないことを見る）
	rxAdd(t, svc, w, w.a, m.ID, rxEmo(0))
	rowsBefore, rowBefore, lastBefore := rxRows(t, pool, m.ID), edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)
	totalBefore := tCount(t, pool, `SELECT count(*) FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.conversation_id = $1`, w.convID)

	for _, add := range []bool{true, false} {
		name := "取り消す"
		if add {
			name = "付ける"
		}
		t.Run(name, func(t *testing.T) {
			var err error
			if add {
				_, err = svc.AddReaction(context.Background(), w.a, w.wsID, w.convID, thrBigID, rxEmo(0))
			} else {
				_, err = svc.RemoveReaction(context.Background(), w.a, w.wsID, w.convID, thrBigID, rxEmo(0))
			}
			thrWantErr(t, name, err, ErrMessageNotFound)
			if got := edLastChange(t, pool, w.convID); got != lastBefore {
				t.Errorf("last_change = %d、%d のまま", got, lastBefore)
			}
			if got := tCount(t, pool, `SELECT count(*) FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.conversation_id = $1`, w.convID); got != totalBefore {
				t.Errorf("この会話の reactions の行 = %d、%d のまま", got, totalBefore)
			}
			if rxRows(t, pool, m.ID) != rowsBefore || edGetRow(t, pool, m.ID) != rowBefore {
				t.Errorf("同じ会話のほかのメッセージが変わった")
			}
		})
	}
}
