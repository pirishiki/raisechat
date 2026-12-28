package message

import (
	"context"
	"errors"
	"fmt"
	"github.com/pirishiki/raisechat/server/internal/db"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-65 の PR-1 の場面 E-19〜E-29・S-16・S-17（DB 設計書 5.3 の表の、後から足した行のうちの message 側）。
// 根拠は設計書だけ：5 章の「鍵を取らずに済ませる、何も変えない操作（Q-391）」「鍵を持つ間の往復（Q-390・Q-391。L-65）」
// 「メッセージの編集・削除」「リアクションを付ける・取り消す」「送信と、チャンネルから抜ける・外すが同時」、5.3 の表。
// 製品のコード（lockfree.go・edit.go・reaction.go・service.go）の今の作りには合わせていない（名前・引数・エラーを調べるためにだけ見た）。
// P-10・UP-09 は httpapi の pool_noop_l65_test.go。UP-01〜UP-06 は upload_l65_test.go。
//
// 道具は、既存の edOpen・edNewWorld・edHolder（l65LockConv・l65Leave）・l65TracedService（interruptAfterFirst・interruptAfterMatch）・
// l65Tee・atcNew など。このファイルで足す名前は、ほかと重ならないよう l65x で始める。

// --- 道具 ---

// l65xDropMember は、その人を会話から抜かせる（conversation_members の行を消して、すぐ確定する）。
func l65xDropMember(t *testing.T, pool *pgxpool.Pool, convID, userID int64) {
	t.Helper()
	tag, err := pool.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, convID, userID)
	if err != nil {
		t.Fatalf("会話から抜けさせられません: %v", err)
	}
	if tag.RowsAffected() != 1 {
		t.Fatalf("抜けさせる行が %d 行（1 行のはず）", tag.RowsAffected())
	}
}

// l65xKick は、その人をワークスペースからキックした状態にする（確定する）。
func l65xKick(t *testing.T, pool *pgxpool.Pool, wsID, userID int64) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, wsID, userID); err != nil {
		t.Errorf("キックできません: %v", err)
	}
}

// l65xHasConvUpdate は、送られた文の中に、会話の行の UPDATE（鍵を取る文）があるか。
func l65xHasConvUpdate(sqls []string) bool {
	for _, s := range sqls {
		if l65IsConvUpdate(s) {
			return true
		}
	}
	return false
}

// l65xGoEditAtt は、EditWithAttachments を別の goroutine で始める（見切りつきの札）。
func l65xGoEditAtt(svc *Service, user, wsID, convID, msgID int64, body string, base int64, ids []int64) <-chan edOut {
	ch := make(chan edOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		e, err := svc.EditWithAttachments(ctx, user, wsID, convID, msgID, body, base, ids, MentionInput{})
		ch <- edOut{edited: e, err: err}
	}()
	return ch
}

// l65xGoSendAtt は、SendWithAttachments（本流）を別の goroutine で始める。
func l65xGoSendAtt(svc *Service, w edWorld, user int64, body, key string, ids []int64) <-chan l65SendOut {
	ch := make(chan l65SendOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		s, err := svc.SendWithAttachments(ctx, user, w.wsID, w.convID, 0, body, key, ids, MentionInput{})
		ch <- l65SendOut{sent: s, err: err}
	}()
	return ch
}

// l65xCut は、DB へ送る文を覚え、決めた文の直前で、呼び出しの札を打ち切る（pgx の QueryTracer と BatchTracer の両方）。
// 「打ち切る位置」は、これまでに送った文の並び（今の文が最後）を見て決める関数で渡す（数で決めても、中身で決めてもよい）。
// 打ち切るのは、文が DB へ送られる前なので、その文は送られずに、札の打ち切りのエラーになる。
type l65xCut struct {
	mu     sync.Mutex
	sqls   []string
	cutAt  func(sqls []string) bool
	cancel context.CancelFunc
	fired  bool
}

// arm は、cutAt が true を返した文の直前で、cancel を 1 回だけ呼ぶよう決める。
func (c *l65xCut) arm(cancel context.CancelFunc, cutAt func(sqls []string) bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sqls, c.cutAt, c.cancel, c.fired = nil, cutAt, cancel, false
}

// disarm は、もう打ち切らないようにする。
func (c *l65xCut) disarm() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cutAt, c.cancel = nil, nil
}

func (c *l65xCut) didFire() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.fired
}

func (c *l65xCut) snapshot() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.sqls...)
}

// record は、送る文を覚え、打ち切る位置なら札を打ち切る。
func (c *l65xCut) record(sql string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sqls = append(c.sqls, sql)
	if c.cutAt != nil && !c.fired && c.cutAt(c.sqls) {
		c.fired = true
		c.cancel()
	}
}

func (c *l65xCut) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	// つなぎの集まりが、使っていない接続を確かめる ";" は、製品の往復ではないので数えない（l65Tracer と同じ）。
	if strings.TrimSpace(data.SQL) != ";" {
		c.record(data.SQL)
	}
	return ctx
}

func (c *l65xCut) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (c *l65xCut) TraceBatchStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceBatchStartData) context.Context {
	var parts []string
	if data.Batch != nil {
		for _, q := range data.Batch.QueuedQueries {
			parts = append(parts, q.SQL)
		}
	}
	c.record("BATCH: " + strings.Join(parts, " ;; "))
	return ctx
}

func (c *l65xCut) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}
func (c *l65xCut) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData)     {}

// l65xCutService は、打ち切る道具を付け、接続の数を maxConns にした別の束で Service を作る。
// 世界（人・ワークスペース・メッセージ）は、ふつうの束（edOpen）で作り、打ち切りたい呼び出しだけをこの Service で行う。
func l65xCutService(t *testing.T, maxConns int32) (*Service, *l65xCut, *pgxpool.Pool) {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = maxConns
	cut := &l65xCut{}
	cfg.ConnConfig.Tracer = cut
	// 製品と同じ見張りも付ける（先に付けた道具は残る。l65TracedService と同じ）。
	sqlwatch.Attach(cfg)
	ctx := testwait.Context(t)
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if got := pool.Config().MaxConns; got != maxConns {
		t.Fatalf("つなぎの数 = %d、%d のはず", got, maxConns)
	}
	return NewService(pool), cut, pool
}

// --- E-19 ---

// E-19：パブリックチャンネルから抜けた人が、自分のメッセージを同じ本文・同じ添付で編集する。同じ人が、自分の消えたメッセージを消す
// （会話の行に鍵がかかっている）→ 待たずに、何も変えない成功（読めれば直せる・消せる。Q-96。Changed は false）。
func TestL65E19NoOpAfterLeavingPublicDoesNotWait(t *testing.T) {
	editCases := []struct {
		name string
		run  func(e atcEnv, m Message, att Attachment) <-chan edOut
	}{
		{"添付を変えない編集（Edit）", func(e atcEnv, m Message, _ Attachment) <-chan edOut {
			return edGoEdit(e.svc, e.w.a, e.w.wsID, e.w.convID, m.ID, "本文", m.ChangeSeq)
		}},
		{"同じ添付を送る編集（EditWithAttachments）", func(e atcEnv, m Message, att Attachment) <-chan edOut {
			return l65xGoEditAtt(e.svc, e.w.a, e.w.wsID, e.w.convID, m.ID, "本文", m.ChangeSeq, []int64{att.ID})
		}},
	}
	for _, c := range editCases {
		t.Run(c.name, func(t *testing.T) {
			e := atcNew(t, true)
			w := e.w
			att := e.png(t, w.a)
			m := e.send(t, w.a, "本文", att.ID)
			l65xDropMember(t, e.pool, w.convID, w.a)
			// 用意の確かめ：抜けたので、送るのはもうできない（編集・削除とは別の決まり）。
			if _, err := e.svc.Send(context.Background(), w.a, w.wsID, w.convID, "あとから", tKey()); !errors.Is(err, ErrNotJoined) {
				t.Fatalf("用意：抜けたあとの送信 = %v、ErrNotJoined のはず", err)
			}
			rowBefore, changeBefore := edGetRow(t, e.pool, m.ID), edLastChange(t, e.pool, w.convID)

			h := l65LockConv(t, e.pool, w.convID)
			r := h.noWait(t, c.name, c.run(e, m, att))
			if r.err != nil {
				t.Fatalf("結果 = %v、何も変えない成功のはず（読めれば直せる。Q-96）", r.err)
			}
			if r.edited.Changed {
				t.Errorf("Changed = true、false（何も変えない）のはず")
			}
			if r.edited.Message.ID != m.ID || r.edited.Message.Body != "本文" {
				t.Errorf("返ったメッセージ = %d・%q、%d・「本文」のはず", r.edited.Message.ID, r.edited.Message.Body, m.ID)
			}
			if got := atcMsgIDs(r.edited.Message); !atcSameIDs(got, att.ID) {
				t.Errorf("返ったメッセージの添付 = %v、[%d] のまま", got, att.ID)
			}
			edWantUntouched(t, e.pool, c.name, w.convID, m.ID, rowBefore, changeBefore)
			if got := e.attached(t, m.ID); !atcSameIDs(got, att.ID) {
				t.Errorf("DB の添付 = %v、[%d] のまま", got, att.ID)
			}
			h.rollback(t)
		})
	}

	t.Run("自分の消えたメッセージの削除", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, true)
		m, _ := edSend(t, svc, w, w.a, "本文")
		edDelete(t, svc, w, w.a, m.ID)
		l65xDropMember(t, pool, w.convID, w.a)
		rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

		h := l65LockConv(t, pool, w.convID)
		r := h.noWait(t, "消えたものの削除", edGoDelete(svc, w.a, w.wsID, w.convID, m.ID))
		if r.err != nil {
			t.Fatalf("結果 = %v、何も変えない成功のはず（読めれば消せる。Q-96）", r.err)
		}
		if r.deleted.Changed {
			t.Errorf("Changed = true、false（何も変えない）のはず")
		}
		edWantUntouched(t, pool, "消えたものの削除", w.convID, m.ID, rowBefore, changeBefore)
		h.rollback(t)
	})
}

// --- E-20 ---

// E-20：書いた人でない人が、同じ本文で編集する（会話の行に鍵がかかっていない）→ 鍵の道に進み、「直せません」（ErrNotAllowed。今と同じ）。
// last_change は進まない。「鍵の道に進んだ」は、会話の行の UPDATE（鍵を取る文）が送られたことで見る。
func TestL65E20EditSameBodyByOtherGoesToLockPath(t *testing.T) {
	for _, public := range []bool{false, true} {
		for _, who := range []string{"ほかのメンバー", "オーナー"} {
			t.Run(fmt.Sprintf("%s・public=%v", who, public), func(t *testing.T) {
				svc0, ws, pool := edOpen(t)
				w := edNewWorld(t, ws, pool, public)
				m, _ := edSend(t, svc0, w, w.a, "本文")
				user := w.b
				if who == "オーナー" {
					user = w.ownerID
				}
				rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)
				traced, tr, _ := l65TracedService(t)

				tr.reset()
				_, err := traced.Edit(context.Background(), user, w.wsID, w.convID, m.ID, "本文", m.ChangeSeq)
				edWantErr(t, "同じ本文の編集", err, ErrNotAllowed)
				if !l65xHasConvUpdate(tr.snapshot()) {
					t.Errorf("鍵の道に進んでいない（会話の行の UPDATE が送られていない）。送られた文：%s", l65Show(tr.snapshot()))
				}
				edWantUntouched(t, pool, "書いた人でない人の編集", w.convID, m.ID, rowBefore, changeBefore)
			})
		}
	}
}

// --- E-21 ---

// E-21：消されたメッセージを、空の本文・添付なしで編集する → 「削除されました」（ErrMessageDeleted。今と同じ）。
// 消されたメッセージの本文は空なので、「本文が同じ・添付も同じ」に見えるが、何も変えない成功にしない。
func TestL65E21EditDeletedWithEmptyBody(t *testing.T) {
	calls := []struct {
		name string
		run  func(svc *Service, w edWorld, id int64) error
	}{
		{"Edit（空の本文）", func(svc *Service, w edWorld, id int64) error {
			_, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, id, "", 1)
			return err
		}},
		{"EditWithAttachments（空の本文・添付なし）", func(svc *Service, w edWorld, id int64) error {
			_, err := svc.EditWithAttachments(context.Background(), w.a, w.wsID, w.convID, id, "", 1, []int64{}, MentionInput{})
			return err
		}},
		{"EditWithAttachments（空の本文・添付の組が nil）", func(svc *Service, w edWorld, id int64) error {
			_, err := svc.EditWithAttachments(context.Background(), w.a, w.wsID, w.convID, id, "", 1, nil, MentionInput{})
			return err
		}},
	}
	for _, public := range []bool{false, true} {
		for _, c := range calls {
			t.Run(fmt.Sprintf("%s・public=%v", c.name, public), func(t *testing.T) {
				svc, ws, pool := edOpen(t)
				w := edNewWorld(t, ws, pool, public)
				m, _ := edSend(t, svc, w, w.a, "本文")
				edDelete(t, svc, w, w.a, m.ID)
				rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

				edWantErr(t, c.name, c.run(svc, w, m.ID), ErrMessageDeleted)
				edWantUntouched(t, pool, c.name, w.convID, m.ID, rowBefore, changeBefore)
			})
		}
	}
}

// --- E-22 ---

// E-22：書いた人でもオーナーでもないメンバーが、もう消えたメッセージを消す。DM で、ワークスペースのオーナー（DM の 2 人の 1 人）が、
// 相手の消えたメッセージを消す（どちらも会話の行に鍵がかかっている）→ 待たずに、何も変えない成功（今と同じ：
// 消えていれば、誰が消しても成功。Changed は false）。
func TestL65E22DeleteDeletedByOthersDoesNotWait(t *testing.T) {
	for _, public := range []bool{false, true} {
		t.Run(fmt.Sprintf("書いた人でもオーナーでもないメンバー・public=%v", public), func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, public)
			m, _ := edSend(t, svc, w, w.a, "本文")
			// 用意の確かめ：消える前なら、b は a のメッセージを消せない（ふつうのメンバー）。
			if _, err := svc.Delete(context.Background(), w.b, w.wsID, w.convID, m.ID); !errors.Is(err, ErrNotAllowed) {
				t.Fatalf("用意：消える前の b の削除 = %v、ErrNotAllowed のはず", err)
			}
			edDelete(t, svc, w, w.a, m.ID)
			rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

			h := l65LockConv(t, pool, w.convID)
			r := h.noWait(t, "b の削除", edGoDelete(svc, w.b, w.wsID, w.convID, m.ID))
			if r.err != nil {
				t.Fatalf("結果 = %v、何も変えない成功のはず（消えていれば、誰が消しても成功）", r.err)
			}
			if r.deleted.Changed {
				t.Errorf("Changed = true、false（何も変えない）のはず")
			}
			edWantUntouched(t, pool, "b の削除", w.convID, m.ID, rowBefore, changeBefore)
			h.rollback(t)
		})
	}

	t.Run("DM で、オーナー（DM の 2 人の 1 人）が、相手の消えたメッセージを消す", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		started, err := ws.StartDM(context.Background(), w.ownerID, w.wsID, w.a)
		if err != nil {
			t.Fatalf("DM を始められません: %v", err)
		}
		dm := started.ConversationID
		live, err := svc.Send(context.Background(), w.a, w.wsID, dm, "消えない文", tKey())
		if err != nil {
			t.Fatal(err)
		}
		sent, err := svc.Send(context.Background(), w.a, w.wsID, dm, "消える文", tKey())
		if err != nil {
			t.Fatal(err)
		}
		// 用意の確かめ：DM では、オーナーも、相手の消えていないメッセージは消せない。
		if _, err := svc.Delete(context.Background(), w.ownerID, w.wsID, dm, live.Message.ID); !errors.Is(err, ErrNotAllowed) {
			t.Fatalf("用意：DM のオーナーが相手の生きたメッセージを消す = %v、ErrNotAllowed のはず", err)
		}
		if _, err := svc.Delete(context.Background(), w.a, w.wsID, dm, sent.Message.ID); err != nil {
			t.Fatal(err)
		}
		rowBefore, changeBefore := edGetRow(t, pool, sent.Message.ID), edLastChange(t, pool, dm)

		h := l65LockConv(t, pool, dm)
		r := h.noWait(t, "DM のオーナーの削除", edGoDelete(svc, w.ownerID, w.wsID, dm, sent.Message.ID))
		if r.err != nil {
			t.Fatalf("結果 = %v、何も変えない成功のはず（今と同じ：消えていれば、誰が消しても成功）", r.err)
		}
		if r.deleted.Changed {
			t.Errorf("Changed = true、false（何も変えない）のはず")
		}
		edWantUntouched(t, pool, "DM のオーナーの削除", dm, sent.Message.ID, rowBefore, changeBefore)
		h.rollback(t)
	})
}

// --- E-23 ---

// E-23：ほかの会話のメッセージの番号で、リアクションの付け直し・同じ本文の編集・消えたものの削除をする
// （そのメッセージは、その会話では「もう付いている」「同じ本文」「消えている」の形）
// → 何も変えない成功にせず、「メッセージが見つかりません」（ErrMessageNotFound。今と同じ）。
func TestL65E23OtherConversationMessageIsNotFound(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	other := tAddChannel(t, pool, w.wsID) // a も入っている、別の会話
	tJoinConversation(t, pool, other, w.a)
	live, _ := edSend(t, svc, w, w.a, "本文")
	rxAdd(t, svc, w, w.a, live.ID, rxEmo(0)) // もう付いている
	gone, _ := edSend(t, svc, w, w.a, "消える")
	edDelete(t, svc, w, w.a, gone.ID) // もう消えている
	liveRow, goneRow := edGetRow(t, pool, live.ID), edGetRow(t, pool, gone.ID)
	changeBefore, otherChangeBefore := edLastChange(t, pool, w.convID), edLastChange(t, pool, other)

	ctx := context.Background()
	_, err := svc.AddReaction(ctx, w.a, w.wsID, other, live.ID, rxEmo(0))
	edWantErr(t, "リアクションの付け直し", err, ErrMessageNotFound)
	_, err = svc.RemoveReaction(ctx, w.a, w.wsID, other, live.ID, rxEmo(1))
	edWantErr(t, "付いていないものの取り消し", err, ErrMessageNotFound)
	_, err = svc.Edit(ctx, w.a, w.wsID, other, live.ID, "本文", live.ChangeSeq)
	edWantErr(t, "同じ本文の編集", err, ErrMessageNotFound)
	_, err = svc.Delete(ctx, w.a, w.wsID, other, gone.ID)
	edWantErr(t, "消えたものの削除", err, ErrMessageNotFound)

	// どちらの会話の中身も変わらない。
	if got := edGetRow(t, pool, live.ID); got != liveRow {
		t.Errorf("メッセージの行 = %+v、%+v のまま", got, liveRow)
	}
	if got := edGetRow(t, pool, gone.ID); got != goneRow {
		t.Errorf("消えたメッセージの行 = %+v、%+v のまま", got, goneRow)
	}
	if n := rxRows(t, pool, live.ID); n != 1 {
		t.Errorf("reactions の行 = %d、1 のまま", n)
	}
	if got := edLastChange(t, pool, w.convID); got != changeBefore {
		t.Errorf("元の会話の last_change = %d、%d のまま", got, changeBefore)
	}
	if got := edLastChange(t, pool, other); got != otherChangeBefore {
		t.Errorf("別の会話の last_change = %d、%d のまま", got, otherChangeBefore)
	}
}

// --- E-24 ---

// E-24：何も変えない道で、入り口の確かめのあと・読むだけのまとまりを始める前に、本人がワークスペースからキックされて確定する
// （リアクションの付け直し・同じ本文の編集・消えたものの削除の 3 つ）→ 鍵の道に進み、「見つかりません」（ErrNotFound）。
// 何も変えない成功を返さない。割りこみの位置は E-08 と同じ（呼んで最初にプールへ送られた文が終わった直後）。
func TestL65E24KickedBetweenEntryCheckAndReadOnlyTx(t *testing.T) {
	cases := []struct {
		name string
		prep func(t *testing.T, svc0 *Service, w edWorld, m Message)
		run  func(svc *Service, w edWorld, m Message) error
	}{
		{"リアクションの付け直し",
			func(t *testing.T, svc0 *Service, w edWorld, m Message) { rxAdd(t, svc0, w, w.a, m.ID, rxEmo(0)) },
			func(svc *Service, w edWorld, m Message) error {
				_, err := svc.AddReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
				return err
			}},
		{"同じ本文の編集",
			func(*testing.T, *Service, edWorld, Message) {},
			func(svc *Service, w edWorld, m Message) error {
				_, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "本文", m.ChangeSeq)
				return err
			}},
		{"消えたものの削除",
			func(t *testing.T, svc0 *Service, w edWorld, m Message) { edDelete(t, svc0, w, w.a, m.ID) },
			func(svc *Service, w edWorld, m Message) error {
				_, err := svc.Delete(context.Background(), w.a, w.wsID, w.convID, m.ID)
				return err
			}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			svc0, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, false)
			m, _ := edSend(t, svc0, w, w.a, "本文")
			c.prep(t, svc0, w, m)
			rowBefore, changeBefore, rxBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID), rxRows(t, pool, m.ID)
			traced, tr, _ := l65TracedService(t)

			fired := false
			tr.reset()
			tr.interruptAfterFirst(func() {
				fired = true
				l65xKick(t, pool, w.wsID, w.a)
			})
			err := c.run(traced, w, m)
			if !fired {
				t.Fatalf("割りこみが働かなかった。送られた文：%s", l65Show(tr.snapshot()))
			}
			edWantErr(t, c.name, err, ErrNotFound)
			edWantUntouched(t, pool, c.name, w.convID, m.ID, rowBefore, changeBefore)
			if n := rxRows(t, pool, m.ID); n != rxBefore {
				t.Errorf("reactions の行 = %d、%d のまま", n, rxBefore)
			}
		})
	}
}

// --- E-25 ---

// E-25：プライベートチャンネルから外された人が、そのチャンネルにない番号のメッセージを編集・削除する
// → 「見つかりません」（ErrNotFound。読めないが、メッセージがないより先。今と同じ順）。
func TestL65E25RemovedFromPrivateAndMessageNotInChannel(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	other := tAddChannel(t, pool, w.wsID) // a が入っている、別の会話にあるメッセージ
	tJoinConversation(t, pool, other, w.a)
	elsewhere, err := svc.Send(context.Background(), w.a, w.wsID, other, "よそ", tKey())
	if err != nil {
		t.Fatal(err)
	}
	l65xDropMember(t, pool, w.convID, w.a) // a は、w.convID（プライベート）から外された
	rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

	ids := []struct {
		name string
		id   int64
	}{
		{"どこにもない番号", m.ID + 1000000},
		{"ほかの会話にある番号", elsewhere.Message.ID},
	}
	for _, c := range ids {
		_, errEdit := svc.Edit(context.Background(), w.a, w.wsID, w.convID, c.id, "本文", 0)
		edWantErr(t, c.name+"の編集", errEdit, ErrNotFound)
		_, errDelete := svc.Delete(context.Background(), w.a, w.wsID, w.convID, c.id)
		edWantErr(t, c.name+"の削除", errDelete, ErrNotFound)
	}
	edWantUntouched(t, pool, "外された人の操作", w.convID, m.ID, rowBefore, changeBefore)
	if got := edGetRow(t, pool, elsewhere.Message.ID); got.Deleted || got.Body != "よそ" {
		t.Errorf("ほかの会話のメッセージの行 = %+v、変わらないはず", got)
	}
}

// --- E-26 ---

// E-26：何も変えない成功の返事を、鍵を取らない道と鍵の道（E-08 の形で鍵の道に進み、鍵のあとは何も変わらなかった）で比べる。
// メッセージには、リアクション・メンション・添付がないもの・あるもの → 返事の形が同じ
// （Reactions・Mentions・Attachments は、ないときは空の並び []。ReplyMentionsMe も同じ）。
//
// 鍵の道に進めるやり方（2 回割りこむ）：
//  1. 入り口の確かめが終わった直後に、別の接続が「何も変えない」を崩して確定する。
//  2. 読むだけのまとまりは、最初の問い合わせの時点の中身を見るので、崩れた中身を見て「何も変えない」でなくなり、鍵の道に進む。
//  3. 読むだけのまとまりの中の確かめが終わった直後（その時点の中身はもう決まっている）に、別の接続が元に戻して確定する。
//  4. 鍵の道は、鍵のあとに確かめ直すので、元に戻った中身を見て「何も変えない」と分かり、成功を返す。
//
// 鍵の道かどうかは、会話の行の UPDATE が送られたかで見る。鍵を取らない道の返事は、同じ最後の中身で、もう一度呼んで取る。
func TestL65E26NoOpReplyShapeSameOnBothPaths(t *testing.T) {
	ops := []string{"リアクションの付け直し", "付いていないものの取り消し", "同じ本文の編集", "消えたものの削除"}
	for _, op := range ops {
		for _, rich := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s・リアクション/メンション/添付あり=%v", op, rich), func(t *testing.T) {
				e := atcNew(t, false)
				w := e.w
				ctx := context.Background()
				body := "本文"
				var ids []int64
				var in MentionInput
				if rich {
					var login string
					if err := e.pool.QueryRow(ctx, `SELECT login_id FROM users WHERE id = $1`, w.b).Scan(&login); err != nil {
						t.Fatal(err)
					}
					body = "@" + login + " 見て"
					in = MentionInput{IDs: []string{login}}
					ids = []int64{e.png(t, w.a).ID}
				}
				sent, err := e.svc.SendWithAttachments(ctx, w.a, w.wsID, w.convID, 0, body, tKey(), ids, in)
				if err != nil {
					t.Fatalf("送れません: %v", err)
				}
				m := sent.Message
				if rich {
					rxAdd(t, e.svc, w, w.b, m.ID, rxEmo(1)) // ほかの人の、別の絵文字
				}

				// 場面ごとに、「何も変えない」を作る前の用意と、呼び出しと、割りこみ（崩す・戻す）を決める。
				e0 := rxEmo(0)
				var call func(svc *Service) (any, bool, error) // 結果・Changed・エラー
				var breakIt, restore func() error
				switch op {
				case "リアクションの付け直し":
					rxAdd(t, e.svc, w, w.a, m.ID, e0)
					call = func(svc *Service) (any, bool, error) {
						r, err := svc.AddReaction(ctx, w.a, w.wsID, w.convID, m.ID, e0)
						return r, r.Changed, err
					}
					breakIt = func() error {
						_, err := e.pool.Exec(ctx, `DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`, m.ID, w.a, e0)
						return err
					}
					restore = func() error {
						_, err := e.pool.Exec(ctx, `INSERT INTO reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)`, m.ID, w.a, e0)
						return err
					}
				case "付いていないものの取り消し":
					call = func(svc *Service) (any, bool, error) {
						r, err := svc.RemoveReaction(ctx, w.a, w.wsID, w.convID, m.ID, e0)
						return r, r.Changed, err
					}
					breakIt = func() error {
						_, err := e.pool.Exec(ctx, `INSERT INTO reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)`, m.ID, w.a, e0)
						return err
					}
					restore = func() error {
						_, err := e.pool.Exec(ctx, `DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`, m.ID, w.a, e0)
						return err
					}
				case "同じ本文の編集":
					call = func(svc *Service) (any, bool, error) {
						r, err := svc.Edit(ctx, w.a, w.wsID, w.convID, m.ID, body, m.ChangeSeq)
						return r, r.Changed, err
					}
					breakIt = func() error {
						_, err := e.pool.Exec(ctx, `UPDATE messages SET body = $2 WHERE id = $1`, m.ID, "別の本文")
						return err
					}
					restore = func() error {
						_, err := e.pool.Exec(ctx, `UPDATE messages SET body = $2 WHERE id = $1`, m.ID, body)
						return err
					}
				case "消えたものの削除":
					edDelete(t, e.svc, w, w.a, m.ID)
					call = func(svc *Service) (any, bool, error) {
						r, err := svc.Delete(ctx, w.a, w.wsID, w.convID, m.ID)
						return r, r.Changed, err
					}
					breakIt = func() error {
						_, err := e.pool.Exec(ctx, `UPDATE messages SET deleted_at = NULL, sent_body_sha256 = sha256('x'::bytea) WHERE id = $1`, m.ID)
						return err
					}
					restore = func() error {
						_, err := e.pool.Exec(ctx, `UPDATE messages SET deleted_at = clock_timestamp(), sent_body_sha256 = NULL WHERE id = $1`, m.ID)
						return err
					}
				}
				changeBefore := edLastChange(t, e.pool, w.convID)

				// 鍵の道：2 回割りこむ。
				traced, tr, _ := l65TracedService(t)
				var broke, restored bool
				tr.reset()
				tr.interruptAfterFirst(func() {
					if err := breakIt(); err != nil {
						t.Errorf("崩す割りこみが失敗しました: %v", err)
						return
					}
					broke = true
				})
				sawBegin := false
				tr.interruptAfterMatch(func(sql string, _ bool) bool {
					// 読むだけのまとまりを始める文（begin）のあとの、最初に終わった文（まとまりの中の確かめ）の直後。
					n := l65Norm(sql)
					if strings.HasPrefix(n, "begin") {
						sawBegin = true
						return false
					}
					return sawBegin
				}, func() {
					if err := restore(); err != nil {
						t.Errorf("戻す割りこみが失敗しました: %v", err)
						return
					}
					restored = true
				})
				lockRes, lockChanged, lockErr := call(traced)
				if !broke || !restored {
					t.Fatalf("割りこみが働かなかった（崩した %v・戻した %v）。送られた文：%s", broke, restored, l65Show(tr.snapshot()))
				}
				if lockErr != nil {
					t.Fatalf("鍵の道の結果 = %v、何も変えない成功のはず", lockErr)
				}
				if lockChanged {
					t.Errorf("鍵の道：Changed = true、false のはず（鍵のあと、何も変わらなかった）")
				}
				if !l65xHasConvUpdate(tr.snapshot()) {
					t.Errorf("鍵の道に進んでいない（会話の行の UPDATE が送られていない）。送られた文：%s", l65Show(tr.snapshot()))
				}
				if got := edLastChange(t, e.pool, w.convID); got != changeBefore {
					t.Errorf("last_change = %d、%d のまま", got, changeBefore)
				}

				// 鍵を取らない道：同じ最後の中身で、もう一度呼ぶ。
				traced2, tr2, _ := l65TracedService(t)
				tr2.reset()
				freeRes, freeChanged, freeErr := call(traced2)
				if freeErr != nil || freeChanged {
					t.Fatalf("鍵を取らない道の結果 = Changed %v・%v、何も変えない成功のはず", freeChanged, freeErr)
				}
				if l65xHasConvUpdate(tr2.snapshot()) {
					t.Errorf("鍵を取らない道のはずが、会話の行の UPDATE が送られている：%s", l65Show(tr2.snapshot()))
				}

				// 返事の形が同じ。ないときは空の並び（nil ではない）。
				if !reflect.DeepEqual(lockRes, freeRes) {
					t.Errorf("返事の形がちがう。\n  鍵の道：%+v\n  鍵を取らない道：%+v", lockRes, freeRes)
				}
				for label, res := range map[string]any{"鍵の道": lockRes, "鍵を取らない道": freeRes} {
					var msg Message
					switch r := res.(type) {
					case Reacted:
						msg = r.Message
					case Edited:
						msg = r.Message
					default:
						continue // 削除の返事にはメッセージがない（Deleted の形が同じことは、上の比べで見る）
					}
					if msg.Reactions == nil || msg.Mentions == nil || msg.Attachments == nil {
						t.Errorf("%s：Reactions・Mentions・Attachments = %#v・%#v・%#v、ないときも空の並び（nil ではない）のはず",
							label, msg.Reactions, msg.Mentions, msg.Attachments)
					}
				}
			})
		}
	}
}

// --- E-27 ---

// E-27：自分宛てのメンションつきの返信がある親を編集する・その親にリアクションする。返信そのものにリアクションする
// → 親の返事の ReplyMentionsMe は true（前と同じ）。返信の返事の ReplyMentionsMe は false（返信には付けない）。
// 変わる道（編集・付ける）と、何も変えない道（同じ本文・付け直し・取り消し）の両方で見る。
func TestL65E27ReplyMentionsMeInReplies(t *testing.T) {
	w := mnNew(t)
	ctx := context.Background()
	parent := w.send(t, w.b, "親", nil).Message // 親の書き手は b。a が、b 宛てのメンションつきで返信する
	reply := w.replyIn(t, w.conv, w.a, parent.ID, "返信 "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b)}).Message
	wsID := w.chat.wsID

	// 用意の確かめ：b が読む親は、返信に自分宛てのメンションがある。
	if m, ok := mnFind(w.latest(t, w.b, w.conv), parent.ID); !ok || !m.ReplyMentionsMe {
		t.Fatalf("用意：b が読む親の ReplyMentionsMe = %v（見つかった %v）、true のはず", m.ReplyMentionsMe, ok)
	}

	// 親を編集する（変わる）。
	edited, err := w.svc.Edit(ctx, w.b, wsID, w.conv, parent.ID, "親（直した）", parent.ChangeSeq)
	if err != nil || !edited.Changed {
		t.Fatalf("親の編集 = %+v・%v、変わるはず", edited, err)
	}
	if !edited.Message.ReplyMentionsMe {
		t.Errorf("親の編集（変わる）の返事の ReplyMentionsMe = false、true のはず")
	}
	// 親を同じ本文で編集する（何も変えない）。
	same, err := w.svc.Edit(ctx, w.b, wsID, w.conv, parent.ID, "親（直した）", 0)
	if err != nil || same.Changed {
		t.Fatalf("親の同じ本文の編集 = %+v・%v、何も変えない成功のはず", same, err)
	}
	if !same.Message.ReplyMentionsMe {
		t.Errorf("親の編集（何も変えない）の返事の ReplyMentionsMe = false、true のはず")
	}

	// 親にリアクションする：付ける（変わる）・付け直し・付いていないものの取り消し・取り消す（変わる）。
	added, err := w.svc.AddReaction(ctx, w.b, wsID, w.conv, parent.ID, rxEmo(0))
	if err != nil || !added.Changed {
		t.Fatalf("親へのリアクション = %+v・%v、変わるはず", added, err)
	}
	if !added.Message.ReplyMentionsMe {
		t.Errorf("親へのリアクション（付ける）の返事の ReplyMentionsMe = false、true のはず")
	}
	again, err := w.svc.AddReaction(ctx, w.b, wsID, w.conv, parent.ID, rxEmo(0))
	if err != nil || again.Changed {
		t.Fatalf("親への付け直し = %+v・%v、何も変えない成功のはず", again, err)
	}
	if !again.Message.ReplyMentionsMe {
		t.Errorf("親へのリアクション（付け直し）の返事の ReplyMentionsMe = false、true のはず")
	}
	missing, err := w.svc.RemoveReaction(ctx, w.b, wsID, w.conv, parent.ID, rxEmo(5))
	if err != nil || missing.Changed {
		t.Fatalf("親の付いていないものの取り消し = %+v・%v、何も変えない成功のはず", missing, err)
	}
	if !missing.Message.ReplyMentionsMe {
		t.Errorf("親へのリアクション（付いていないものの取り消し）の返事の ReplyMentionsMe = false、true のはず")
	}
	removed, err := w.svc.RemoveReaction(ctx, w.b, wsID, w.conv, parent.ID, rxEmo(0))
	if err != nil || !removed.Changed {
		t.Fatalf("親のリアクションの取り消し = %+v・%v、変わるはず", removed, err)
	}
	if !removed.Message.ReplyMentionsMe {
		t.Errorf("親へのリアクション（取り消す）の返事の ReplyMentionsMe = false、true のはず")
	}

	// 返信そのものにリアクションする：返信には付けない（b 宛てのメンションがあっても false）。
	onReply, err := w.svc.AddReaction(ctx, w.b, wsID, w.conv, reply.ID, rxEmo(0))
	if err != nil || !onReply.Changed {
		t.Fatalf("返信へのリアクション = %+v・%v、変わるはず", onReply, err)
	}
	if onReply.Message.ReplyMentionsMe {
		t.Errorf("返信へのリアクション（付ける）の返事の ReplyMentionsMe = true、false（返信には付けない）のはず")
	}
	onReplyAgain, err := w.svc.AddReaction(ctx, w.b, wsID, w.conv, reply.ID, rxEmo(0))
	if err != nil || onReplyAgain.Changed {
		t.Fatalf("返信への付け直し = %+v・%v、何も変えない成功のはず", onReplyAgain, err)
	}
	if onReplyAgain.Message.ReplyMentionsMe {
		t.Errorf("返信へのリアクション（付け直し）の返事の ReplyMentionsMe = true、false（返信には付けない）のはず")
	}
}

// --- E-28 ---

// E-28：何も変えない道の読むだけのまとまりの途中で、呼び出しが打ち切られる（リアクションの付け直し・同じ本文の編集・消えたものの削除）
// → エラーを返す。何も確定しない・知らせない。接続は集まりに返る（そのあと pool_max_conns=1 で次の呼び出しが通る）。
// 打ち切る位置：呼び出しの 2 番目（読むだけのまとまりを始める文）・3 番目（まとまりの中の確かめ）・4 番目（今のメッセージを読む文）の
// それぞれの直前（1 番目は入り口の確かめ）。接続の数は 1 本。
func TestL65E28CancelInsideReadOnlyTx(t *testing.T) {
	ops := []struct {
		name string
		prep func(t *testing.T, svc0 *Service, w edWorld, m Message)
		call func(ctx context.Context, svc *Service, w edWorld, m Message) (bool, error)
	}{
		{"リアクションの付け直し",
			func(t *testing.T, svc0 *Service, w edWorld, m Message) { rxAdd(t, svc0, w, w.a, m.ID, rxEmo(0)) },
			func(ctx context.Context, svc *Service, w edWorld, m Message) (bool, error) {
				r, err := svc.AddReaction(ctx, w.a, w.wsID, w.convID, m.ID, rxEmo(0))
				return r.Changed, err
			}},
		{"同じ本文の編集",
			func(*testing.T, *Service, edWorld, Message) {},
			func(ctx context.Context, svc *Service, w edWorld, m Message) (bool, error) {
				r, err := svc.Edit(ctx, w.a, w.wsID, w.convID, m.ID, "本文", m.ChangeSeq)
				return r.Changed, err
			}},
		{"消えたものの削除",
			func(t *testing.T, svc0 *Service, w edWorld, m Message) { edDelete(t, svc0, w, w.a, m.ID) },
			func(ctx context.Context, svc *Service, w edWorld, m Message) (bool, error) {
				r, err := svc.Delete(ctx, w.a, w.wsID, w.convID, m.ID)
				return r.Changed, err
			}},
	}
	for _, op := range ops {
		for _, k := range []int{2, 3, 4} {
			t.Run(fmt.Sprintf("%s・%d 番目の文の直前で打ち切る", op.name, k), func(t *testing.T) {
				svc0, ws, pool := edOpen(t)
				w := edNewWorld(t, ws, pool, false)
				m, _ := edSend(t, svc0, w, w.a, "本文")
				op.prep(t, svc0, w, m)
				rowBefore, changeBefore, rxBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID), rxRows(t, pool, m.ID)
				cutSvc, cut, cutPool := l65xCutService(t, 1)

				ctx, cancel := context.WithCancel(testwait.Context(t))
				defer cancel()
				cut.arm(cancel, func(sqls []string) bool { return len(sqls) == k })
				changed, err := op.call(ctx, cutSvc, w, m)
				if !cut.didFire() {
					t.Fatalf("打ち切りが働かなかった（%d 番目の文が送られていない）。送られた文：%s", k, l65Show(cut.snapshot()))
				}
				if err == nil {
					t.Errorf("打ち切られたのにエラーが返らない（何も変えない成功を返した）。送られた文：%s", l65Show(cut.snapshot()))
				}
				if changed {
					t.Errorf("Changed = true、false のはず（何も確定しない・知らせない）")
				}
				edWantUntouched(t, pool, op.name, w.convID, m.ID, rowBefore, changeBefore)
				if n := rxRows(t, pool, m.ID); n != rxBefore {
					t.Errorf("reactions の行 = %d、%d のまま", n, rxBefore)
				}
				// 接続は集まりに返っている（持ったままではない）。
				if got := cutPool.Stat().AcquiredConns(); got != 0 {
					t.Errorf("使われたままの接続 = %d、0 のはず（集まりに返る）", got)
				}

				// 接続が 1 本でも、次の呼び出しが通る（返っていなければ、ここで見切りまで止まる）。
				cut.disarm()
				next := testwait.Context(t)
				changed2, err2 := op.call(next, cutSvc, w, m)
				if err2 != nil || changed2 {
					t.Errorf("次の呼び出し = Changed %v・%v、何も変えない成功のはず", changed2, err2)
				}
			})
		}
	}
}

// --- E-29 ---

// l65xFailDelete は、表 table の、メッセージ msgID の行を消そうとすると必ず失敗する決まり（BEFORE DELETE の TRIGGER）を、このテストの間だけ入れる。
// 条件はこのメッセージの番号だけなので、ほかのテストの消す動きには効かない（番号は、このテストで作ったもの）。終わったら外す。
func l65xFailDelete(t *testing.T, pool *pgxpool.Pool, table string, msgID int64) {
	t.Helper()
	ctx := context.Background()
	name := fmt.Sprintf("l65x_fail_%s_%d", table, msgID)
	if _, err := pool.Exec(ctx, `CREATE FUNCTION `+name+`() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'L-65 のテスト用の失敗'; END $$`); err != nil {
		t.Fatalf("失敗させる関数を作れません: %v", err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DROP FUNCTION IF EXISTS `+name+`() CASCADE`) })
	if _, err := pool.Exec(ctx, fmt.Sprintf(
		`CREATE TRIGGER %s BEFORE DELETE ON %s FOR EACH ROW WHEN (OLD.message_id = %d) EXECUTE FUNCTION %s()`, name, table, msgID, name)); err != nil {
		t.Fatalf("失敗させる TRIGGER を作れません: %v", err)
	}
}

// E-29：削除の書きこみのまとめ（Batch）の途中で、呼び出しが打ち切られる・途中の文が失敗する
// → 何も確定しない（本文・リアクション・添付・メンションは前のまま）。知らせない。last_change は進まない。
// メッセージは、リアクション・添付・メンションがついた返信（親の版も、まとめの中で進める）。
// 途中の失敗は、リアクション・添付・メンションの行を消す文のどれかが失敗する形（それより前の文は実際に書いたあとで巻き戻る）。
func TestL65E29DeleteBatchAbortedOrFailed(t *testing.T) {
	// 用意：親と、リアクション・添付・メンションつきの返信。
	type world struct {
		e      atcEnv
		parent Message
		reply  Message
		att    Attachment
		obj    string
	}
	setup := func(t *testing.T) world {
		e := atcNew(t, false)
		w := e.w
		ctx := context.Background()
		var login string
		if err := e.pool.QueryRow(ctx, `SELECT login_id FROM users WHERE id = $1`, w.b).Scan(&login); err != nil {
			t.Fatal(err)
		}
		parent := e.send(t, w.a, "親")
		att := e.png(t, w.a)
		sent, err := e.svc.SendWithAttachments(ctx, w.a, w.wsID, w.convID, parent.ID, "@"+login+" 返信", tKey(), []int64{att.ID}, MentionInput{IDs: []string{login}})
		if err != nil {
			t.Fatalf("返信を送れません: %v", err)
		}
		reply := sent.Message
		rxAdd(t, e.svc, w, w.b, reply.ID, rxEmo(0))
		for _, c := range []struct{ what, sql string }{
			{"リアクション", `SELECT count(*) FROM reactions WHERE message_id = $1`},
			{"添付", `SELECT count(*) FROM attachments WHERE message_id = $1`},
			{"メンション", `SELECT count(*) FROM mentions WHERE message_id = $1`},
		} {
			if tCount(t, e.pool, c.sql, reply.ID) != 1 {
				t.Fatalf("用意：%s が 1 つ付いていない", c.what)
			}
		}
		return world{e: e, parent: parent, reply: reply, att: att, obj: e.objKey(t, att.ID)}
	}
	type snap struct {
		reply, parent edRow
		change        int64
	}
	take := func(t *testing.T, x world) snap {
		return snap{reply: edGetRow(t, x.e.pool, x.reply.ID), parent: edGetRow(t, x.e.pool, x.parent.ID), change: edLastChange(t, x.e.pool, x.e.w.convID)}
	}
	// 前のままか（本文・リアクション・添付・メンション・親の版・last_change・消す待ち行列）。
	wantSame := func(t *testing.T, x world, before snap) {
		t.Helper()
		pool := x.e.pool
		if got := take(t, x); got != before {
			t.Errorf("行 = %+v、%+v のまま（何も確定しない。last_change も進まない）", got, before)
		}
		if n := tCount(t, pool, `SELECT count(*) FROM reactions WHERE message_id = $1`, x.reply.ID); n != 1 {
			t.Errorf("reactions の行 = %d、1 のまま", n)
		}
		if got := x.e.attached(t, x.reply.ID); !atcSameIDs(got, x.att.ID) {
			t.Errorf("添付の行 = %v、[%d] のまま", got, x.att.ID)
		}
		if n := tCount(t, pool, `SELECT count(*) FROM mentions WHERE message_id = $1`, x.reply.ID); n != 1 {
			t.Errorf("mentions の行 = %d、1 のまま", n)
		}
		if x.e.queued(t, x.obj) {
			t.Errorf("添付のファイルが消す待ち行列に入っている（まとまりごと巻き戻るはず）")
		}
	}

	for _, table := range []string{"reactions", "attachments", "mentions"} {
		t.Run("途中の文が失敗する（"+table+" の行を消す文）", func(t *testing.T) {
			x := setup(t)
			w := x.e.w
			before := take(t, x)
			l65xFailDelete(t, x.e.pool, table, x.reply.ID)

			got, err := x.e.svc.Delete(context.Background(), w.a, w.wsID, w.convID, x.reply.ID)
			if err == nil {
				t.Fatalf("結果 = %+v・エラーなし、途中の文が失敗したのでエラーのはず", got)
			}
			if got.Changed || got.Change != 0 {
				t.Errorf("結果 = %+v、何も確定しないので Changed false・Change 0 のはず（知らせない）", got)
			}
			wantSame(t, x, before)
		})
	}

	t.Run("途中で打ち切られる（書きこみのまとめを送る直前）", func(t *testing.T) {
		x := setup(t)
		w := x.e.w
		before := take(t, x)
		cutSvc, cut, cutPool := l65xCutService(t, 4)

		ctx, cancel := context.WithCancel(testwait.Context(t))
		defer cancel()
		cut.arm(cancel, func(sqls []string) bool {
			last := sqls[len(sqls)-1]
			return strings.HasPrefix(last, "BATCH:") && strings.Contains(l65Norm(last), "delete from reactions")
		})
		got, err := cutSvc.Delete(ctx, w.a, w.wsID, w.convID, x.reply.ID)
		if !cut.didFire() {
			t.Fatalf("打ち切りが働かなかった（削除の書きこみのまとめが送られていない）。送られた文：%s", l65Show(cut.snapshot()))
		}
		if err == nil {
			t.Fatalf("結果 = %+v・エラーなし、打ち切られたのでエラーのはず", got)
		}
		if got.Changed || got.Change != 0 {
			t.Errorf("結果 = %+v、何も確定しないので Changed false・Change 0 のはず（知らせない）", got)
		}
		wantSame(t, x, before)
		if n := cutPool.Stat().AcquiredConns(); n != 0 {
			t.Errorf("使われたままの接続 = %d、0 のはず（集まりに返る）", n)
		}
	})
}

// --- S-16 ---

// S-16：返信で、親は使えるが、送信が会話の行の鍵を待っている間に、本人がプライベートチャンネルから外されて確定する（2 本の接続）
// → 「見つかりません」（ErrNotFound）。メッセージは入らない。通し番号・last_change・親の版は進まない。
func TestL65S16ReplyWhileRemovedFromPrivateWaitingLock(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	parent, _ := edSend(t, svc, w, w.a, "親") // 消されていない、使える親
	msgsBefore, seqBefore, changeBefore := tMsgCount(t, pool, w.convID), tLastSeq(t, pool, w.convID), edLastChange(t, pool, w.convID)
	parentBefore := edGetRow(t, pool, parent.ID)

	h := l65LockConv(t, pool, w.convID)
	l65Leave(t, h, w.convID, w.b)
	out, full := l65Tee(l65GoReply(svc, w, w.b, parent.ID, "返信", tKey()), l65SendErr)
	h.start(t, "返信", func() <-chan edOut { return out })
	h.commit(t)

	r := l65Recv(t, "返信", full)
	if !errors.Is(r.err, ErrNotFound) {
		t.Errorf("返信の結果 = %v、ほしいのは ErrNotFound", r.err)
	}
	if got := tMsgCount(t, pool, w.convID); got != msgsBefore {
		t.Errorf("メッセージの数 = %d、%d のまま（入らないはず）", got, msgsBefore)
	}
	if got := tLastSeq(t, pool, w.convID); got != seqBefore {
		t.Errorf("last_seq = %d、%d のまま", got, seqBefore)
	}
	if got := edLastChange(t, pool, w.convID); got != changeBefore {
		t.Errorf("last_change = %d、%d のまま", got, changeBefore)
	}
	if got := edGetRow(t, pool, parent.ID); got != parentBefore {
		t.Errorf("親の行 = %+v、%+v のまま（親の版も進まない）", got, parentBefore)
	}
}

// --- S-17 ---

// S-17：使えない添付（ほかの人の添付）を付けて送り、そのうえ送信が鍵を待っている間に、本人がプライベートチャンネルから外されて確定する
// → 「見つかりません」（書けないが、添付の断りより先）。メッセージは入らない。
func TestL65S17UnusableAttachmentWhileRemovedFromPrivateWaitingLock(t *testing.T) {
	e := atcNew(t, false)
	w := e.w
	theirs := e.png(t, w.b) // b がアップロードした、a には使えない添付
	// 用意の確かめ（外されない場合）：a がこの添付を付けて送ると、添付の断りになる。
	_, err := e.sendKey(w.a, "使えない添付", tKey(), []int64{theirs.ID})
	e.wantUnavailable(t, "用意：使えない添付で送る", err, theirs.ID)

	msgsBefore, seqBefore, changeBefore := tMsgCount(t, e.pool, w.convID), tLastSeq(t, e.pool, w.convID), edLastChange(t, e.pool, w.convID)
	h := l65LockConv(t, e.pool, w.convID)
	l65Leave(t, h, w.convID, w.a)
	out, full := l65Tee(l65xGoSendAtt(e.svc, w, w.a, "使えない添付", tKey(), []int64{theirs.ID}), l65SendErr)
	h.start(t, "送信", func() <-chan edOut { return out })
	h.commit(t)

	r := l65Recv(t, "送信", full)
	if !errors.Is(r.err, ErrNotFound) {
		t.Errorf("送信の結果 = %v、ほしいのは ErrNotFound（書けないが、添付の断りより先）", r.err)
	}
	var ue *AttachmentsUnavailableError
	if errors.As(r.err, &ue) {
		t.Errorf("添付の断り（%v）が先に出ている。書けないが先のはず", r.err)
	}
	if got := tMsgCount(t, e.pool, w.convID); got != msgsBefore {
		t.Errorf("メッセージの数 = %d、%d のまま（入らないはず）", got, msgsBefore)
	}
	if got := tLastSeq(t, e.pool, w.convID); got != seqBefore {
		t.Errorf("last_seq = %d、%d のまま", got, seqBefore)
	}
	if got := edLastChange(t, e.pool, w.convID); got != changeBefore {
		t.Errorf("last_change = %d、%d のまま", got, changeBefore)
	}
	if m := e.msgOf(t, theirs.ID); m != nil {
		t.Errorf("添付がメッセージ %d に付いた、付かないはず", *m)
	}
}
