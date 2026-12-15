package message

import (
	"context"
	"errors"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// DM（かたまり 11）のメッセージの送信・読む・編集・削除のテスト。
// 根拠は設計書だけ：機能定義書の F-12（できること・読める人・相手がやめた・送信と相手のキック・やめるが同時・すぐ届く知らせ）・F-13・F-32・2.1「知らせる相手」、
// DB 設計書の conversation_members と「5. 同時に起きたときの決まり」の DM の 3 行、要件定義書の Q-127・Q-131・Q-132。
// 作りのプログラム（service.go）の書き方には合わせていない。
//
// 場面の表（出来事 × 状況 × 対象 × 結果）は、各テストの前の説明に書く。
// 同じパッケージの既存のテストの tOpen・tNewUser・tJoinWorkspace・tKey・tCount・tLastSeq・tMsgCount は、そのまま使う。
// このファイルで足す名前は、ほかと重ならないよう dms で始める。

// dmsWorld は、オーナー 1 人と、普通の人 3 人（a・b・c）。a と b の DM が 1 つある（a が始めた）。c は DM に関わらない。
type dmsWorld struct {
	svc     *Service
	ws      *workspace.Service
	pool    *pgxpool.Pool
	chat    tChat
	a, b, c int64
	conv    int64 // a と b の DM
}

func dmsNew(t *testing.T) dmsWorld {
	t.Helper()
	svc, ws, pool := tOpen(t)
	chat := tNewChat(t, ws, pool)
	w := dmsWorld{svc: svc, ws: ws, pool: pool, chat: chat}
	for _, p := range []*int64{&w.a, &w.b, &w.c} {
		*p = tNewUser(t, pool)
		tJoinWorkspace(t, pool, chat.wsID, *p)
	}
	started, err := ws.StartDM(context.Background(), w.a, chat.wsID, w.b)
	if err != nil {
		t.Fatalf("DM を始められません: %v", err)
	}
	w.conv = started.ConversationID
	return w
}

func (w dmsWorld) kick(t *testing.T, uid int64) {
	t.Helper()
	if _, err := w.ws.Kick(context.Background(), w.chat.ownerID, w.chat.wsID, uid, tKey()); err != nil {
		t.Fatalf("キックできません: %v", err)
	}
}

func (w dmsWorld) leave(t *testing.T, uid int64) {
	t.Helper()
	if _, err := w.ws.Leave(context.Background(), uid, w.chat.wsID, tKey()); err != nil {
		t.Fatalf("やめられません: %v", err)
	}
}

func (w dmsWorld) gone(t *testing.T, uid int64, state string) {
	t.Helper()
	switch state {
	case "kicked":
		w.kick(t, uid)
	case "left":
		w.leave(t, uid)
	default:
		t.Fatalf("知らない状態 %q", state)
	}
}

func (w dmsWorld) rejoin(t *testing.T, uid int64) {
	t.Helper()
	// 招待リンクの参加は、httpapi のテストで確かめる。ここでは、入り直したあとの行の状態（active）にする。
	if _, err := w.pool.Exec(context.Background(),
		`UPDATE workspace_members SET status = 'active' WHERE workspace_id = $1 AND user_id = $2`, w.chat.wsID, uid); err != nil {
		t.Fatal(err)
	}
}

func (w dmsWorld) send(from int64, body string) (Sent, error) {
	return w.svc.Send(context.Background(), from, w.chat.wsID, w.conv, body, tKey())
}

func (w dmsWorld) mustSend(t *testing.T, from int64, body string) Sent {
	t.Helper()
	s, err := w.send(from, body)
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	return s
}

func (w dmsWorld) msgs(t *testing.T) int  { return tMsgCount(t, w.pool, w.conv) }
func (w dmsWorld) seq(t *testing.T) int64 { return tLastSeq(t, w.pool, w.conv) }

func dmsMon(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// dmsPid は、tx のつなぎの pid。鍵をかけた tx（holder）の pid として、dmsWaiters に渡す。
func dmsPid(t *testing.T, tx pgx.Tx) int {
	t.Helper()
	var pid int
	if err := tx.QueryRow(context.Background(), `SELECT pg_backend_pid()`).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	return pid
}

// dmsWaiters は、holderPid の tx がかけた鍵に、つながって待っているつなぎの数。
// DB 全体で数えると、同時に走るほかのパッケージのテストの鍵待ちを拾って揺れるため、pg_blocking_pids でたどれるものだけを数える。
func dmsWaiters(t *testing.T, mon *pgxpool.Pool, holderPid int) int {
	t.Helper()
	return tCount(t, mon, `
		WITH RECURSIVE chain(pid) AS (
			SELECT a.pid FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))
			UNION
			SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
		) SELECT count(*) FROM chain`, holderPid)
}

func dmsWaitFor(t *testing.T, mon *pgxpool.Pool, holderPid, n int, what string) {
	t.Helper()
	until := time.Now().Add(testwait.GiveUp)
	for dmsWaiters(t, mon, holderPid) < n {
		if time.Now().After(until) {
			t.Fatalf("%s: 鍵を待つ状態が見切り（合否ではない）まで見えません（重なりが起きていない）", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

type dmsOut struct {
	sent Sent
	err  error
}

func dmsGoSend(w dmsWorld, from int64, body string) chan dmsOut {
	ch := make(chan dmsOut, 1)
	go func() {
		s, err := w.send(from, body)
		ch <- dmsOut{s, err}
	}()
	return ch
}

func dmsRecv(t *testing.T, ch chan dmsOut, what string) dmsOut {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-testwait.After():
		t.Fatalf("%s: 見切り（合否ではない）まで終わりません（鍵の待ち合いで止まっている）", what)
		return dmsOut{}
	}
}

func dmsSorted(ids []int64) []int64 {
	out := append([]int64{}, ids...)
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

func dmsSameSet(got []int64, want ...int64) bool {
	g, wn := dmsSorted(got), dmsSorted(want)
	if len(g) != len(wn) {
		return false
	}
	for i := range g {
		if g[i] != wn[i] {
			return false
		}
	}
	return true
}

// =====================================================================
// 基本（F-11・F-12・Q-132）
//
// | 出来事 | 状況                 | 結果 |
// | 送る   | DM の最初のメッセージ（どちらが送っても） | seq 1 |
// | 送る   | 2 通め以降（どちらが送っても） | seq が続く |
// | 送る   | チャンネル            | 会話ごとに別の通し番号 |
// （知らせの相手は、受け口（httpapi）のテストで確かめる。）
// =====================================================================
func TestDMSendBasics(t *testing.T) {
	w := dmsNew(t)
	first := w.mustSend(t, w.a, "はじめまして")
	if first.Message.Seq != 1 || first.Replayed {
		t.Errorf("最初のメッセージ = seq %d・Replayed %v、ほしいのは 1・false", first.Message.Seq, first.Replayed)
	}
	second := w.mustSend(t, w.b, "こちらこそ")
	if second.Message.Seq != 2 {
		t.Errorf("2 通め（相手が送る）= seq %d、ほしいのは 2", second.Message.Seq)
	}
	third := w.mustSend(t, w.a, "3 通め")
	if third.Message.Seq != 3 {
		t.Errorf("3 通め = seq %d、ほしいのは 3", third.Message.Seq)
	}
	if got := w.seq(t); got != 3 || w.msgs(t) != 3 {
		t.Errorf("last_seq = %d・メッセージ = %d 件、ほしいのは 3・3", got, w.msgs(t))
	}

	// 相手が先に最初のメッセージを送っても、seq は 1 から。
	w2 := dmsNew(t)
	if first2 := w2.mustSend(t, w2.b, "相手から"); first2.Message.Seq != 1 {
		t.Errorf("相手が最初に送ったときの seq = %d、ほしいのは 1", first2.Message.Seq)
	}

	// DM の送信は、チャンネルの通し番号と重ならない（会話ごとに別）。
	ch := tAddChannel(t, w.pool, w.chat.wsID)
	tJoinConversation(t, w.pool, ch, w.a)
	s, err := w.svc.Send(context.Background(), w.a, w.chat.wsID, ch, "チャンネル", tKey())
	if err != nil || s.Message.Seq != 1 {
		t.Errorf("チャンネルへの送信 = %+v・%v、ほしいのは seq 1 の成功", s, err)
	}
}

// 同じ人が同じ合言葉で 2 回送っても、最初の 1 通だけ入る。
func TestDMSendReplayInDM(t *testing.T) {
	w := dmsNew(t)
	key := tKey()
	s1, err := w.svc.Send(context.Background(), w.a, w.chat.wsID, w.conv, "1 回だけ", key)
	if err != nil {
		t.Fatal(err)
	}
	s2, err := w.svc.Send(context.Background(), w.a, w.chat.wsID, w.conv, "1 回だけ", key)
	if err != nil || !s2.Replayed || s2.Message.ID != s1.Message.ID {
		t.Fatalf("2 回目 = %+v・%v、ほしいのは同じメッセージの Replayed", s2, err)
	}
	if w.msgs(t) != 1 || w.seq(t) != 1 {
		t.Errorf("メッセージ = %d 件・last_seq = %d、ほしいのは 1・1", w.msgs(t), w.seq(t))
	}
}

// =====================================================================
// 送れる人・送れない人の全マス（F-12「相手がやめた・キックされた」「自分がキックされた・やめた」・Q-131）
//
// | 送る人             | 相手 | 結果 |
// | 普通の人（a）       | active | 入る |
// | 普通の人（a）       | left・kicked | ErrPartnerGone。何も入らない。last_seq も進まない |
// | やめた・キックされた | active | エラー（ErrPartnerGone ではない。退出の画面に出る）。何も入らない |
// | やめた・キックされた | やめた・キックされた | エラー。何も入らない |
// =====================================================================
func TestDMSendStatesMatrix(t *testing.T) {
	states := []string{"active", "left", "kicked"}
	for _, sender := range states {
		for _, partner := range states {
			t.Run("送る人 "+sender+"・相手 "+partner, func(t *testing.T) {
				w := dmsNew(t)
				w.mustSend(t, w.a, "前から入っているもの")
				if sender != "active" {
					w.gone(t, w.a, sender)
				}
				if partner != "active" {
					w.gone(t, w.b, partner)
				}
				beforeMsgs, beforeSeq := w.msgs(t), w.seq(t)
				_, err := w.send(w.a, "今送る")
				switch {
				case sender == "active" && partner == "active":
					if err != nil {
						t.Fatalf("エラー %v、ほしいのは成功", err)
					}
					if w.msgs(t) != beforeMsgs+1 {
						t.Errorf("メッセージが入っていない")
					}
					return
				case sender == "active":
					if !errors.Is(err, ErrPartnerGone) {
						t.Errorf("err = %v、ほしいのは ErrPartnerGone", err)
					}
				case partner == "active":
					if err == nil || errors.Is(err, ErrPartnerGone) {
						t.Errorf("err = %v、ほしいのは ErrPartnerGone 以外のエラー（送った本人が出ていった）", err)
					}
				default:
					if err == nil {
						t.Errorf("2 人ともいないのに送れた")
					}
				}
				if w.msgs(t) != beforeMsgs || w.seq(t) != beforeSeq {
					t.Errorf("断ったのに、メッセージ %d → %d 件・last_seq %d → %d", beforeMsgs, w.msgs(t), beforeSeq, w.seq(t))
				}
			})
		}
	}
}

// DM に入っていない人（オーナーも）は、送れない（ErrNotFound。あることを教えない）。何も入らない。
func TestDMSendByOutsiders(t *testing.T) {
	w := dmsNew(t)
	w.mustSend(t, w.a, "ひとつ")
	for name, uid := range map[string]int64{"オーナー": w.chat.ownerID, "DM に関わらない人 c": w.c} {
		_, err := w.send(uid, name+" が割り込む")
		if !errors.Is(err, ErrNotFound) {
			t.Errorf("%s: err = %v、ほしいのは ErrNotFound", name, err)
		}
	}
	if w.msgs(t) != 1 || w.seq(t) != 1 {
		t.Errorf("メッセージ = %d 件・last_seq = %d、ほしいのは 1・1", w.msgs(t), w.seq(t))
	}
	// ほかのワークスペースの番号と組み合わせても、同じ。
	other := tNewChat(t, w.ws, w.pool)
	if _, err := w.svc.Send(context.Background(), w.a, other.wsID, w.conv, "別のワークスペースの番号", tKey()); !errors.Is(err, ErrNotFound) {
		t.Errorf("別のワークスペースの番号: err = %v、ほしいのは ErrNotFound", err)
	}
}

// =====================================================================
// 相手がいなくなる前に入っていた送信の送り直し（F-12「送っている間に、相手がいなくなった」・C-04）
//
// | 状況                                           | 結果 |
// | 同じ合言葉・同じ本文。前の送信は、相手がいる間に入っていた。今は相手がいない | 断らず、前のものを返す（Replayed）。新しく入れない |
// | 違う合言葉                                     | ErrPartnerGone |
// =====================================================================
func TestDMSendReplayAfterPartnerGone(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			w := dmsNew(t)
			key := tKey()
			first, err := w.svc.Send(context.Background(), w.a, w.chat.wsID, w.conv, "返事が届かなかった送信", key)
			if err != nil {
				t.Fatal(err)
			}
			w.gone(t, w.b, state)
			again, err := w.svc.Send(context.Background(), w.a, w.chat.wsID, w.conv, "返事が届かなかった送信", key)
			if err != nil {
				t.Fatalf("送り直し: err = %v、ほしいのは断らずに前のものを返す", err)
			}
			if !again.Replayed || again.Message.ID != first.Message.ID || again.Message.Seq != first.Message.Seq {
				t.Errorf("送り直し = %+v、ほしいのは前のメッセージ（番号 %d）の Replayed", again, first.Message.ID)
			}
			if w.msgs(t) != 1 || w.seq(t) != 1 {
				t.Errorf("メッセージ = %d 件・last_seq = %d、ほしいのは 1・1", w.msgs(t), w.seq(t))
			}
			// 新しい合言葉の送信は断られる。
			if _, err := w.send(w.a, "新しい送信"); !errors.Is(err, ErrPartnerGone) {
				t.Errorf("新しい合言葉: err = %v、ほしいのは ErrPartnerGone", err)
			}
			if w.msgs(t) != 1 {
				t.Errorf("断ったのにメッセージが %d 件になった", w.msgs(t))
			}
		})
	}
}

// 相手が入り直したら、同じ DM の続き：また送れる。通し番号が続く（F-12「相手がやめた・キックされた」・F-32「また入る」）。
// 入り直した本人も、また送れる。
func TestDMSendAfterRejoin(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			w := dmsNew(t)
			w.mustSend(t, w.a, "1")
			w.mustSend(t, w.b, "2")
			w.gone(t, w.b, state)
			if _, err := w.send(w.a, "いない間"); !errors.Is(err, ErrPartnerGone) {
				t.Fatalf("いない間: err = %v", err)
			}
			w.rejoin(t, w.b)
			s := w.mustSend(t, w.a, "戻ったあと")
			if s.Message.Seq != 3 {
				t.Errorf("戻ったあとの seq = %d、ほしいのは 3（続き）", s.Message.Seq)
			}
			s = w.mustSend(t, w.b, "戻った人から")
			if s.Message.Seq != 4 {
				t.Errorf("入り直した人の送信 seq = %d、ほしいのは 4", s.Message.Seq)
			}
		})
	}
}

// =====================================================================
// いない相手の DM の過去のメッセージ・編集・削除（F-12「相手がやめた・キックされた」・F-13・F-32）
//
// | 出来事 | 誰が                     | 状況         | 結果 |
// | 読む   | 残った人                 | 相手がいない | 過去のメッセージを全部読める（相手が書いたものも） |
// | 編集・削除 | 残った人（自分のメッセージ） | 相手がいない | できる |
// | 編集・削除 | 残った人（相手のメッセージ） | 相手がいない | ErrNotAllowed（DM は本人だけ）。変わらない |
// | 読む・送る・編集・削除 | 出ていった本人 | -          | 全部エラー。変わらない |
// | 読む・送る・編集・削除 | オーナー・第三者 | -         | ErrNotFound。変わらない |
// =====================================================================
func TestDMGoneRead(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			w := dmsNew(t)
			wsID := w.chat.wsID
			m1 := w.mustSend(t, w.a, "a の 1").Message
			m2 := w.mustSend(t, w.b, "b の 2").Message
			m3 := w.mustSend(t, w.a, "a の 3").Message
			w.gone(t, w.b, state)

			// 読む。
			page, err := w.svc.Latest(ctx, w.a, wsID, w.conv)
			if err != nil {
				t.Fatalf("残った人が読む: %v", err)
			}
			tWantRange(t, "残った人が読む", page.Messages, 1, 3)
			if page.Messages[1].Body != "b の 2" || page.Messages[1].UserID != w.b {
				t.Errorf("相手のメッセージ = %+v", page.Messages[1])
			}
			if got, err := w.svc.Get(ctx, w.a, wsID, w.conv, m2.ID); err != nil || got.Body != "b の 2" {
				t.Errorf("相手のメッセージを 1 つ読む = %+v・%v", got, err)
			}

			// 自分のメッセージの編集・削除はできる。
			ed, err := w.svc.Edit(ctx, w.a, wsID, w.conv, m1.ID, "a の 1（直した）", m1.ChangeSeq)
			if err != nil || !ed.Changed || ed.Message.Body != "a の 1（直した）" {
				t.Errorf("自分のメッセージの編集 = %+v・%v", ed, err)
			}
			del, err := w.svc.Delete(ctx, w.a, wsID, w.conv, m3.ID)
			if err != nil || !del.Changed {
				t.Errorf("自分のメッセージの削除 = %+v・%v", del, err)
			}
			// 相手のメッセージは、直せない・消せない。
			if _, err := w.svc.Edit(ctx, w.a, wsID, w.conv, m2.ID, "書き換える", m2.ChangeSeq); !errors.Is(err, ErrNotAllowed) {
				t.Errorf("相手のメッセージの編集: err = %v、ほしいのは ErrNotAllowed", err)
			}
			if _, err := w.svc.Delete(ctx, w.a, wsID, w.conv, m2.ID); !errors.Is(err, ErrNotAllowed) {
				t.Errorf("相手のメッセージの削除: err = %v、ほしいのは ErrNotAllowed", err)
			}

			// 出ていった本人は、読めない・送れない・直せない・消せない。
			lastChange := tCount(t, w.pool, `SELECT last_change FROM conversations WHERE id = $1`, w.conv)
			if _, err := w.svc.Latest(ctx, w.b, wsID, w.conv); err == nil {
				t.Errorf("出ていった本人が読めた")
			}
			if _, err := w.svc.Get(ctx, w.b, wsID, w.conv, m2.ID); err == nil {
				t.Errorf("出ていった本人が 1 つ読めた")
			}
			if _, err := w.send(w.b, "出ていった人の送信"); err == nil {
				t.Errorf("出ていった本人が送れた")
			}
			if _, err := w.svc.Edit(ctx, w.b, wsID, w.conv, m2.ID, "出ていった人の編集", m2.ChangeSeq); err == nil {
				t.Errorf("出ていった本人が自分のメッセージを直せた")
			}
			if _, err := w.svc.Delete(ctx, w.b, wsID, w.conv, m2.ID); err == nil {
				t.Errorf("出ていった本人が自分のメッセージを消せた")
			}
			// オーナーと、DM に関わらない人は、見つからない。
			for name, uid := range map[string]int64{"オーナー": w.chat.ownerID, "第三者": w.c} {
				if _, err := w.svc.Latest(ctx, uid, wsID, w.conv); !errors.Is(err, ErrNotFound) {
					t.Errorf("%s が読む: err = %v、ほしいのは ErrNotFound", name, err)
				}
				if _, err := w.svc.Get(ctx, uid, wsID, w.conv, m2.ID); !errors.Is(err, ErrNotFound) {
					t.Errorf("%s が 1 つ読む: err = %v、ほしいのは ErrNotFound", name, err)
				}
				if _, err := w.svc.Changes(ctx, uid, wsID, w.conv, 0); !errors.Is(err, ErrNotFound) {
					t.Errorf("%s が変わったものを読む: err = %v、ほしいのは ErrNotFound", name, err)
				}
				if _, err := w.svc.Edit(ctx, uid, wsID, w.conv, m2.ID, "割り込み", m2.ChangeSeq); !errors.Is(err, ErrNotFound) {
					t.Errorf("%s が編集: err = %v、ほしいのは ErrNotFound", name, err)
				}
				if _, err := w.svc.Delete(ctx, uid, wsID, w.conv, m2.ID); !errors.Is(err, ErrNotFound) {
					t.Errorf("%s が削除: err = %v、ほしいのは ErrNotFound（DM はオーナーも消せない）", name, err)
				}
			}
			// 相手のメッセージは、何も変わっていない。変わった回数も、残った人の編集・削除の 2 回のまま。
			var body string
			var deleted bool
			if err := w.pool.QueryRow(ctx, `SELECT body, deleted_at IS NOT NULL FROM messages WHERE id = $1`, m2.ID).Scan(&body, &deleted); err != nil || body != "b の 2" || deleted {
				t.Errorf("相手のメッセージ = %q・削除 %v（%v）、変わらないはず", body, deleted, err)
			}
			if got := tCount(t, w.pool, `SELECT last_change FROM conversations WHERE id = $1`, w.conv); got != lastChange {
				t.Errorf("last_change = %d、断った呼び出しで %d から変わった", got, lastChange)
			}
			if lastChange != 2 {
				t.Errorf("last_change = %d、ほしいのは 2（編集 1 回・削除 1 回）", lastChange)
			}
			if w.msgs(t) != 3 {
				t.Errorf("メッセージの行 = %d、ほしいのは 3（消したものも行は残る）", w.msgs(t))
			}
		})
	}
}

// 自分がまだメンバーなら、相手がいなくなっていなくても、DM の相手のメッセージを直す・消すことはできない（F-13「本人だけ」）。
func TestDMOnlyAuthorCanChange(t *testing.T) {
	ctx := context.Background()
	w := dmsNew(t)
	m := w.mustSend(t, w.a, "a のもの").Message
	if _, err := w.svc.Edit(ctx, w.b, w.chat.wsID, w.conv, m.ID, "b が直す", m.ChangeSeq); !errors.Is(err, ErrNotAllowed) {
		t.Errorf("相手が編集: err = %v、ほしいのは ErrNotAllowed", err)
	}
	if _, err := w.svc.Delete(ctx, w.b, w.chat.wsID, w.conv, m.ID); !errors.Is(err, ErrNotAllowed) {
		t.Errorf("相手が削除: err = %v、ほしいのは ErrNotAllowed", err)
	}
	var body string
	if err := w.pool.QueryRow(ctx, `SELECT body FROM messages WHERE id = $1`, m.ID).Scan(&body); err != nil || body != "a のもの" {
		t.Errorf("本文 = %q（%v）、変わらないはず", body, err)
	}
}

// =====================================================================
// 知らせる相手（2.1「知らせる相手」）：DM は、会話に入っていて、ワークスペースのメンバーである人。
// 相手がやめた・キックされていれば、残った人だけ。オーナーにも他人にも出さない。
// =====================================================================
func TestDMReaders(t *testing.T) {
	ctx := context.Background()
	w := dmsNew(t)
	readers := func(label string, want ...int64) {
		t.Helper()
		got, err := w.svc.Readers(ctx, w.conv)
		if err != nil {
			t.Fatalf("%s: %v", label, err)
		}
		if !dmsSameSet(got, want...) {
			t.Errorf("%s: 知らせる相手 = %v、ほしいのは %v", label, got, want)
		}
	}
	readers("始めたとき", w.a, w.b)
	w.gone(t, w.b, "kicked")
	readers("相手がキックされた", w.a)
	w.rejoin(t, w.b)
	readers("相手が入り直した", w.a, w.b)
	w.gone(t, w.a, "left")
	readers("始めた人がやめた", w.b)
	w.gone(t, w.b, "left")
	readers("2 人ともいない")
}

// =====================================================================
// 送信と、相手のキック・やめるが同時（DB 設計書 Q-131・F-12「送信と、相手のキック・やめるが同時」）
// どちらか 1 つの順に決まる。キック・やめるが先なら送信は入らない。送信が先ならメッセージは入り、そのあとでキック・やめるが確定する。
// =====================================================================

// キック・やめるが先（まだ確定していない）：送信は待ち、確定のあと ErrPartnerGone。何も入らない。
func TestDMSendWaitsForPartnerGone(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			w := dmsNew(t)
			mon := dmsMon(t)
			tx, err := mon.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			if _, err := tx.Exec(ctx, `UPDATE workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2`, w.chat.wsID, w.b, state); err != nil {
				t.Fatal(err)
			}
			holderPid := dmsPid(t, tx)
			ch := dmsGoSend(w, w.a, "相手のキックと同時の送信")
			dmsWaitFor(t, mon, holderPid, 1, "送信が、相手のキック・やめるの確定を待つ")
			select {
			case r := <-ch:
				t.Fatalf("送信が、確定を待たずに終わった: %+v", r)
			default:
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			r := dmsRecv(t, ch, "確定のあと")
			if !errors.Is(r.err, ErrPartnerGone) {
				t.Fatalf("err = %v、ほしいのは ErrPartnerGone", r.err)
			}
			if w.msgs(t) != 0 || w.seq(t) != 0 {
				t.Errorf("断ったのに、メッセージ %d 件・last_seq %d", w.msgs(t), w.seq(t))
			}
		})
	}
}

// 送った本人のキック・やめるが先（まだ確定していない）：送信は待ち、確定のあと断られる。何も入らない。
func TestDMSendWaitsForSenderGone(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			w := dmsNew(t)
			mon := dmsMon(t)
			tx, err := mon.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			if _, err := tx.Exec(ctx, `UPDATE workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2`, w.chat.wsID, w.a, state); err != nil {
				t.Fatal(err)
			}
			holderPid := dmsPid(t, tx)
			ch := dmsGoSend(w, w.a, "自分のキックと同時の送信")
			dmsWaitFor(t, mon, holderPid, 1, "送信が、自分のキック・やめるの確定を待つ")
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			r := dmsRecv(t, ch, "確定のあと")
			if r.err == nil {
				t.Fatalf("自分がキック・やめたあとなのに、送信が入った: %+v", r.sent)
			}
			if w.msgs(t) != 0 || w.seq(t) != 0 {
				t.Errorf("断ったのに、メッセージ %d 件・last_seq %d", w.msgs(t), w.seq(t))
			}
		})
	}
}

// 送信が先（会話の行の鍵を待っている）：相手（または自分）のキック・やめるは、送信が終わるまで待ち、メッセージは入り、そのあとで確定する。
func TestDMSendFirstThenGone(t *testing.T) {
	type tc struct {
		name    string
		target  func(w dmsWorld) int64
		byOwner bool // true ならオーナーがキック。false なら本人がやめる
	}
	for _, c := range []tc{
		{"相手をキック", func(w dmsWorld) int64 { return w.b }, true},
		{"相手がやめる", func(w dmsWorld) int64 { return w.b }, false},
		{"送った本人をキック", func(w dmsWorld) int64 { return w.a }, true},
		{"送った本人がやめる", func(w dmsWorld) int64 { return w.a }, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx := context.Background()
			w := dmsNew(t)
			mon := dmsMon(t)
			tx, err := mon.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			// 会話の行に鍵をかけたままにして、送信を、メンバーの行に鍵をかけたあとで止める。
			if _, err := tx.Exec(ctx, `SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE`, w.conv); err != nil {
				t.Fatal(err)
			}
			holderPid := dmsPid(t, tx)
			sendCh := dmsGoSend(w, w.a, "先に始まった送信")
			dmsWaitFor(t, mon, holderPid, 1, "送信が、会話の行の鍵を待つ")
			target := c.target(w)
			goneCh := make(chan error, 1)
			go func() {
				var err error
				if c.byOwner {
					_, err = w.ws.Kick(ctx, w.chat.ownerID, w.chat.wsID, target, tKey())
				} else {
					_, err = w.ws.Leave(ctx, target, w.chat.wsID, tKey())
				}
				goneCh <- err
			}()
			dmsWaitFor(t, mon, holderPid, 2, "キック・やめるが、送信の終わりを待つ")
			select {
			case err := <-goneCh:
				t.Fatalf("送信が終わる前に、キック・やめるが確定した: %v", err)
			default:
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			r := dmsRecv(t, sendCh, "送信")
			if r.err != nil {
				t.Fatalf("送信が先なのに断られた: %v", r.err)
			}
			select {
			case err := <-goneCh:
				if err != nil {
					t.Fatalf("キック・やめる: %v", err)
				}
			case <-testwait.After():
				t.Fatal("キック・やめるが終わりません")
			}
			if w.msgs(t) != 1 || w.seq(t) != 1 {
				t.Errorf("メッセージ = %d 件・last_seq = %d、ほしいのは 1・1（送信が先なので入る）", w.msgs(t), w.seq(t))
			}
			var status string
			if err := w.pool.QueryRow(ctx, `SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, w.chat.wsID, target).Scan(&status); err != nil || status == "active" {
				t.Errorf("そのあと、キック・やめるが確定していない: status = %q（%v）", status, err)
			}
		})
	}
}

// 同時（本物の競争）：送信と相手のキック。送信が成功なら、メッセージは入っている。断られたなら、入っていない。
// 終わったあとは、相手に送れない。
func TestDMSendRaceGone(t *testing.T) {
	sendFirst, goneFirst := 0, 0
	for i := 0; i < 12; i++ {
		w := dmsNew(t)
		start := make(chan struct{})
		sendCh := make(chan dmsOut, 1)
		goneCh := make(chan error, 1)
		go func() {
			<-start
			s, err := w.send(w.a, "同時の送信")
			sendCh <- dmsOut{s, err}
		}()
		go func() {
			<-start
			_, err := w.ws.Kick(context.Background(), w.chat.ownerID, w.chat.wsID, w.b, tKey())
			goneCh <- err
		}()
		close(start)
		r := dmsRecv(t, sendCh, "送信")
		select {
		case err := <-goneCh:
			if err != nil {
				t.Fatalf("キック: %v", err)
			}
		case <-testwait.After():
			t.Fatal("キックが終わりません")
		}
		switch {
		case r.err == nil:
			sendFirst++
			if w.msgs(t) != 1 {
				t.Errorf("送信が成功なのに、メッセージが %d 件", w.msgs(t))
			}
		case errors.Is(r.err, ErrPartnerGone):
			goneFirst++
			if w.msgs(t) != 0 || w.seq(t) != 0 {
				t.Errorf("断ったのに、メッセージ %d 件・last_seq %d", w.msgs(t), w.seq(t))
			}
		default:
			t.Errorf("送信のエラー = %v、ほしいのは成功か ErrPartnerGone", r.err)
		}
		if _, err := w.send(w.a, "終わったあと"); !errors.Is(err, ErrPartnerGone) {
			t.Errorf("終わったあとの送信: err = %v、ほしいのは ErrPartnerGone", err)
		}
	}
	t.Logf("送信が先 = %d 回・キックが先 = %d 回", sendFirst, goneFirst)
}

// 同じ 2 人が同時に送り合っても、待ち合って止まらない。通し番号が重ならない・飛ばない。
func TestDMSendRaceCrossSend(t *testing.T) {
	for i := 0; i < 10; i++ {
		w := dmsNew(t)
		var wg sync.WaitGroup
		out := make([]dmsOut, 6)
		start := make(chan struct{})
		for j := range out {
			wg.Add(1)
			go func(j int) {
				defer wg.Done()
				<-start
				from := w.a
				if j%2 == 1 {
					from = w.b
				}
				s, err := w.send(from, "同時の送り合い")
				out[j] = dmsOut{s, err}
			}(j)
		}
		close(start)
		done := make(chan struct{})
		go func() { wg.Wait(); close(done) }()
		select {
		case <-done:
		case <-testwait.After():
			t.Fatal("見切り（合否ではない）まで終わりません（鍵の待ち合いで止まっている）")
		}
		seen := map[int64]bool{}
		for j, r := range out {
			if r.err != nil {
				t.Fatalf("%d 番目の送信: %v", j, r.err)
			}
			if seen[r.sent.Message.Seq] {
				t.Errorf("通し番号 %d が重なった", r.sent.Message.Seq)
			}
			seen[r.sent.Message.Seq] = true
		}
		for s := int64(1); s <= int64(len(out)); s++ {
			if !seen[s] {
				t.Errorf("通し番号 %d が飛んだ", s)
			}
		}
	}
}
