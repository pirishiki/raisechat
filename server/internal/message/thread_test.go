package message

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/lockorder"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// かたまり 8（スレッド・返信）の Service のテスト。根拠は設計書だけ：
//   機能定義書 F-14・F-13・F-11（「2 回届いた送信」「同時」）・2.1 の message_changed、
//   DB 設計書の messages（「親の決まり」「返信の数」「返信と通し番号」）と「5. 同時に起きたときの決まり」の「返信と親の削除が同時」、
//   要件定義書 Q-113〜Q-122、呼び出しの形の約束（thread-contract.md）。
// 作った側のプログラムは読まずに書いている。
//
// 道具は、既存のテストのものをそのまま使う：tOpen・tNewUser・tKey・tCount・tMsgCount・tLastSeq・tAddChannel・tJoinConversation・
// tWantValidation・pubNewChannel・pubNewMember（service_test.go・public_test.go）、
// edOpen・edNewWorld・edSend・edEdit・edDelete・edGetRow・edLastChange（edit_scene_test.go）。
// このファイルで足す名前は、ほかと重ならないよう thr で始める。
//
// =====================================================================
// 全マス表（親の状態 × 操作）
//
// 親の状態（thrStates）：
//   P1 本流で生きている（消されていない返信 2 件・消された返信 1 件つき）
//   P2 消されて返信あり（P1 の親を消した。消されていない返信 2 件が残る）
//   P3 消されて返信 0 件（返信 1 件を消してから、親も消した）
//   P4 返信（を親にした）。親にする番号が、返信の番号
//   P5 ない番号
//   P6 ほかの会話のメッセージ（同じワークスペースの、別のチャンネル。返信つき）
//
// 操作ごとの結果（P1 / P2 / P3 / P4 / P5 / P6）と、確かめるテスト：
//
// | 操作                                   | P1 | P2 | P3 | P4 | P5 | P6 | テスト |
// | Reply（1 回目）                        | 入る・親の change_seq と last_change が 1 進む・数 +1 | 同じ（親は削除済みのまま） | ErrParentDeleted | ErrParentIsReply | ErrParentNotFound | ErrParentNotFound | TestThreadMatrixReply |
// |   断ったときは                         | - | - | 何も入らず、通し番号・last_change も動かない。同じ合言葉を、あとで生きた親へ使える | 同じ | 同じ | 同じ | TestThreadMatrixReply |
// | 同じ合言葉・同じ返信先で送り直し       | Replayed・数は増えない・Change は今の last_change | 同じ | ErrMessageDeleted（返信は消えている。Q-98 と同じ） | 前の送信が失敗なので、また同じ失敗 | 同じ | 同じ | TestThreadMatrixReplay |
// | 同じ合言葉・違う返信先（Q-122）        | ErrClientKeyMismatch・何も入らない | 同じ | どちらかの断り（下の質問 1）・何も入らない | 同じ | 同じ | 同じ | TestThreadMatrixKeyMismatch |
// |   前は本流の送信／前は返信で今は本流   | ErrClientKeyMismatch（P1 の親への Reply） | - | - | - | - | - | TestThreadKeyMismatchMainAndReply |
// | スレッドを読む（Thread・Before・After）| 親・返信 2 件（消された返信は出ない）・数・最後の返信の時刻 | 親は Deleted・本文は空・数 2・返信 2 件 | 失敗にせず Deleted・数 0・返信なし | ErrMessageNotFound | ErrMessageNotFound | ErrMessageNotFound | TestThreadMatrixRead |
// | 本流を読む（Latest・Before・After）    | 親が出る・数つき・返信は出ない | 親が Deleted・本文は空で出る（数つき） | 出ない | 返信は出ない（返信を持つ親は出る） | 出るものがない（何も混ざらない） | ほかの会話のものは出ない | TestThreadMatrixMainline |
// | 返信を消す（P4）／親を消す（P1〜P3）／ない番号・ほかの会話 | 親が削除済みになり、返信は残る・Change 1 進む | 2 回目：Changed=false・何も動かない | 同じ | 返信を消す：返信と親の change_seq が同じ Change・数 −1 | ErrMessageNotFound | ErrMessageNotFound | TestThreadMatrixDelete |
// | 返信を直す（P4）／親を直す（P1〜P3）   | 直せる・数は変わらない | ErrMessageDeleted | ErrMessageDeleted | 直せる・親の change_seq は変わらない・数も時刻も変わらない | ErrMessageNotFound | ErrMessageNotFound | TestThreadMatrixEdit |
// | Get                                    | ParentID 0・数・最後の返信の時刻 | Deleted・本文は空・数 2 | Deleted・数 0 | ParentID つき・数 0 | ErrMessageNotFound | ErrMessageNotFound | TestThreadMatrixGet |
// | Changes                                | 親が数つきで出る・消された返信が ParentID つきで出る | 親が Deleted・数 2 で出る | 親が Deleted・数 0 で出る | 直した返信が ParentID つきで出る・親も数つきで出る | 何も混ざらない | ほかの会話のものは出ない | TestThreadMatrixChanges |
//
// 表に入れない操作・外したマス：なし（全部のマスをテストにした）。
// 「P4・P5・P6 への同じ合言葉の送り直し」は、「前の送信が成功していない」ので、成功の送り直し（Replayed）は起きえない。
// 代わりに「失敗した送信を同じ合言葉で送り直すと、また同じ失敗になり、何も入らない」を確かめた（TestThreadMatrixReplay）。
//
// 表の外の場面（このファイルのテスト）：
//   返信の数・最後の返信の時刻                … TestThreadReplyCountAndLastReply
//   本流の 50 件・has_older が返信で狂わない    … TestThreadMainlineLimitIgnoresReplies・TestThreadMainlineDeletedParentsCount
//   スレッドの 50 件ずつ・ほかの親の返信が混ざらない … TestThreadPaging
//   last_change・change_seq の動き            … TestThreadChangeNumbers
//   最後の返信を消すと親が消える／戻らない       … TestThreadParentVanishesWithLastReply
//   送信の本文の決まり・確かめる順              … TestThreadReplyBodyAndOrder
//   本流の送信の Change は 0                   … TestThreadSendMainlineChangeIsZero
//   2 回届いた返信・別の人の同じ合言葉・編集のあと … TestThreadReplayCountsOnce・TestThreadReplayAfterEdit
//   DB の決まり（Q-115）                       … TestThreadDBRejectsReplyToReply
//   入っていないパブリック・プライベート・削除済み … TestThreadAccess
//   同時                                       … TestThreadRace〜（5 つ）
// =====================================================================

// 存在しない番号（ない番号の場面）。
const thrBigID = int64(9_000_000_000_000_000)

const (
	thrP1 = "P1_本流で生きている"
	thrP2 = "P2_消されて返信あり"
	thrP3 = "P3_消されて返信0件"
	thrP4 = "P4_返信を親にした"
	thrP5 = "P5_ない番号"
	thrP6 = "P6_ほかの会話"
)

var thrStates = []string{thrP1, thrP2, thrP3, thrP4, thrP5, thrP6}

// --- 道具 ---

// thrWorld は、edWorld（オーナー・a・b が入ったチャンネル 1 つ）に、同じ人たちが入った別のチャンネル other を足したもの。
type thrWorld struct {
	edWorld
	other int64
}

func thrNewWorld(t *testing.T, ws *workspace.Service, pool *pgxpool.Pool) thrWorld {
	t.Helper()
	w := edNewWorld(t, ws, pool, false)
	other := tAddChannel(t, pool, w.wsID)
	for _, u := range []int64{w.ownerID, w.a, w.b} {
		tJoinConversation(t, pool, other, u)
	}
	return thrWorld{edWorld: w, other: other}
}

// thrFresh は、同じワークスペース・同じ人たちで、新しい空のチャンネルを本流の会話にした世界を返す
// （一覧が 50 件を超えて、確かめたいものが一覧から外れないように）。
func thrFresh(t *testing.T, pool *pgxpool.Pool, w thrWorld) thrWorld {
	t.Helper()
	n := w
	n.convID = tAddChannel(t, pool, w.wsID)
	for _, u := range []int64{w.ownerID, w.a, w.b} {
		tJoinConversation(t, pool, n.convID, u)
	}
	return n
}

// thrReply は、返信して、新しく入ったことまで確かめ、合言葉も返す。
func thrReply(t *testing.T, svc *Service, w thrWorld, user, parent int64, body string) (Sent, string) {
	t.Helper()
	key := tKey()
	sent, err := svc.Reply(context.Background(), user, w.wsID, w.convID, parent, body, key)
	if err != nil {
		t.Fatalf("返信できません: %v", err)
	}
	if sent.Replayed {
		t.Fatal("新しい合言葉なのに Replayed が true")
	}
	return sent, key
}

func thrGet(t *testing.T, svc *Service, w thrWorld, user, id int64) Message {
	t.Helper()
	m, err := svc.Get(context.Background(), user, w.wsID, w.convID, id)
	if err != nil {
		t.Fatalf("Get(%d): %v", id, err)
	}
	return m
}

// thrSnap は、会話の「動いたら困る数」の写し。
type thrSnap struct {
	Rows       int64
	LastSeq    int64
	LastChange int64
}

func thrSnapOf(t *testing.T, pool *pgxpool.Pool, convID int64) thrSnap {
	t.Helper()
	var s thrSnap
	if err := pool.QueryRow(context.Background(),
		`SELECT (SELECT count(*) FROM messages WHERE conversation_id = $1), last_seq, last_change FROM conversations WHERE id = $1`,
		convID).Scan(&s.Rows, &s.LastSeq, &s.LastChange); err != nil {
		t.Fatal(err)
	}
	return s
}

func thrWantSnap(t *testing.T, pool *pgxpool.Pool, label string, convID int64, want thrSnap) {
	t.Helper()
	if got := thrSnapOf(t, pool, convID); got != want {
		t.Errorf("%s: 会話の行数・last_seq・last_change = %+v、ほしいのは %+v（何も動かないはず）", label, got, want)
	}
}

func thrFind(msgs []Message, id int64) (Message, bool) {
	for _, m := range msgs {
		if m.ID == id {
			return m, true
		}
	}
	return Message{}, false
}

func thrWantErr(t *testing.T, label string, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Errorf("%s: err = %v、ほしいのは %v", label, err, want)
	}
}

func thrWantTime(t *testing.T, label string, got *time.Time, want *time.Time) {
	t.Helper()
	switch {
	case got == nil && want == nil:
	case got == nil || want == nil:
		t.Errorf("%s: 時刻 = %v、ほしいのは %v", label, got, want)
	case !got.Equal(*want):
		t.Errorf("%s: 時刻 = %v、ほしいのは %v", label, *got, *want)
	}
}

// thrFix は、「親の状態」ごとに作った場面。
type thrFix struct {
	parent int64 // 表のマスで「親」にする番号（P4 は返信の番号・P5 はない番号・P6 はほかの会話のもの）
	conv   int64 // その番号のメッセージがある会話
	root   int64 // P4 のとき、その返信がぶら下がっている本流のメッセージ
	live   int   // parent にぶら下がる、消されていない返信の数
	last   *Message
	// 消されていない返信 1 件の、送った人・合言葉・本文（P1・P2）。
	keyUser int64
	key     string
	body    string
	// 消された返信の、送った人・合言葉・本文（P1・P2・P3）。
	delUser int64
	delKey  string
	delBody string
}

func thrMake(t *testing.T, svc *Service, w thrWorld, state string) thrFix {
	t.Helper()
	ctx := context.Background()
	f := thrFix{conv: w.convID}
	switch state {
	case thrP1, thrP2:
		p, _ := edSend(t, svc, w.edWorld, w.a, "親の文")
		f.parent = p.ID
		thrReply(t, svc, w, w.a, p.ID, "返信 1")
		r2, k2 := thrReply(t, svc, w, w.b, p.ID, "返信 2")
		r3, k3 := thrReply(t, svc, w, w.a, p.ID, "あとで消す返信")
		edDelete(t, svc, w.edWorld, w.a, r3.Message.ID)
		f.live = 2
		last := r2.Message
		f.last = &last
		f.keyUser, f.key, f.body = w.b, k2, "返信 2"
		f.delUser, f.delKey, f.delBody = w.a, k3, "あとで消す返信"
		if state == thrP2 {
			edDelete(t, svc, w.edWorld, w.a, p.ID)
		}
	case thrP3:
		p, _ := edSend(t, svc, w.edWorld, w.a, "親の文")
		r, k := thrReply(t, svc, w, w.a, p.ID, "消える返信")
		edDelete(t, svc, w.edWorld, w.a, r.Message.ID)
		edDelete(t, svc, w.edWorld, w.a, p.ID)
		f.parent = p.ID
		f.delUser, f.delKey, f.delBody = w.a, k, "消える返信"
	case thrP4:
		p, _ := edSend(t, svc, w.edWorld, w.a, "返信を持つ親")
		r, k := thrReply(t, svc, w, w.a, p.ID, "返信の文")
		f.root = p.ID
		f.parent = r.Message.ID
		f.keyUser, f.key, f.body = w.a, k, "返信の文"
	case thrP5:
		f.parent = thrBigID
	case thrP6:
		m, err := svc.Send(ctx, w.a, w.wsID, w.other, "ほかの会話の文", tKey())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Reply(ctx, w.a, w.wsID, w.other, m.Message.ID, "ほかの会話の返信", tKey()); err != nil {
			t.Fatal(err)
		}
		f.parent = m.Message.ID
		f.conv = w.other
		f.live = 1
	default:
		t.Fatalf("知らない状態 %q", state)
	}
	return f
}

// thrWantReplyErr は、P3〜P6 の親に返信したときに返る断り。
func thrReplyErrOf(state string) error {
	switch state {
	case thrP3:
		return ErrParentDeleted
	case thrP4:
		return ErrParentIsReply
	default: // P5・P6
		return ErrParentNotFound
	}
}

// =====================================================================
// 返信を送る（1 回目）
// =====================================================================

func TestThreadMatrixReply(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			f := thrMake(t, svc, w, state)
			liveParent, _ := edSend(t, svc, w.edWorld, w.a, "生きている親")
			before, beforeOther := thrSnapOf(t, pool, w.convID), thrSnapOf(t, pool, w.other)

			key := tKey()
			sent, err := svc.Reply(ctx, w.b, w.wsID, w.convID, f.parent, "新しい返信", key)

			if state == thrP1 || state == thrP2 {
				if err != nil {
					t.Fatalf("返信できません: %v", err)
				}
				m := sent.Message
				if sent.Replayed || m.ParentID != f.parent || m.Body != "新しい返信" || m.UserID != w.b {
					t.Errorf("返信 = %+v・Replayed = %v", m, sent.Replayed)
				}
				if m.Seq != before.LastSeq+1 {
					t.Errorf("seq = %d、ほしいのは %d（返信も通し番号を本流と同じ数の列から振る）", m.Seq, before.LastSeq+1)
				}
				if sent.Change != before.LastChange+1 {
					t.Errorf("Change = %d、ほしいのは %d（last_change を 1 進めた数）", sent.Change, before.LastChange+1)
				}
				thrWantSnap(t, pool, "返信のあと", w.convID, thrSnap{before.Rows + 1, before.LastSeq + 1, before.LastChange + 1})
				if r := edGetRow(t, pool, f.parent); r.ChangeSeq != sent.Change {
					t.Errorf("親の change_seq = %d、ほしいのは %d（返信と一緒に親の番号を進める）", r.ChangeSeq, sent.Change)
				}
				if r := edGetRow(t, pool, m.ID); r.Deleted || r.Body != "新しい返信" {
					t.Errorf("返信の行 = %+v", r)
				}
				parent := thrGet(t, svc, w, w.b, f.parent)
				if parent.ReplyCount != f.live+1 {
					t.Errorf("親の ReplyCount = %d、ほしいのは %d", parent.ReplyCount, f.live+1)
				}
				thrWantTime(t, "親の LastReplyAt", parent.LastReplyAt, &m.CreatedAt)
				if state == thrP2 && (!parent.Deleted || parent.Body != "") {
					t.Errorf("返信が入っても、消された親は消されたまま・本文は空のはず: %+v", parent)
				}
				if got := thrGet(t, svc, w, w.b, m.ID); got.ParentID != f.parent || got.ReplyCount != 0 || got.LastReplyAt != nil {
					t.Errorf("返信を Get = %+v（ParentID は親・ReplyCount 0・LastReplyAt なし）", got)
				}
				return
			}

			thrWantErr(t, "断り", err, thrReplyErrOf(state))
			thrWantSnap(t, pool, "断られた返信（本流の会話）", w.convID, before)
			thrWantSnap(t, pool, "断られた返信（ほかの会話）", w.other, beforeOther)
			// 断られたとき、合言葉は使われない：同じ合言葉を、生きた親に使える（新しく入る）。
			again, err := svc.Reply(ctx, w.b, w.wsID, w.convID, liveParent.ID, "新しい返信", key)
			if err != nil || again.Replayed || again.Message.ParentID != liveParent.ID {
				t.Errorf("断られた合言葉を生きた親に使う = %+v, %v（新しく入るはず）", again, err)
			}
		})
	}
}

// =====================================================================
// 同じ合言葉・同じ返信先で送り直し（C-04・F-11「2 回届いた送信」）
// =====================================================================

func TestThreadMatrixReplay(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			f := thrMake(t, svc, w, state)
			switch state {
			case thrP1, thrP2:
				// 間にほかの変化を入れて、last_change を進めておく（Change は「今の」last_change のはず）。
				other, _ := thrReply(t, svc, w, w.a, f.parent, "間の返信")
				before := thrSnapOf(t, pool, w.convID)
				parentRow := edGetRow(t, pool, f.parent)
				first, err := svc.Reply(ctx, f.keyUser, w.wsID, w.convID, f.parent, f.body, f.key)
				if err != nil {
					t.Fatalf("送り直し: %v", err)
				}
				if !first.Replayed || first.Message.Body != f.body || first.Message.ParentID != f.parent || first.Message.UserID != f.keyUser {
					t.Errorf("送り直し = %+v、Replayed のはず", first)
				}
				if first.Change != other.Change {
					t.Errorf("送り直しの Change = %d、ほしいのは今の last_change %d", first.Change, other.Change)
				}
				if first.Message.ClientKey != f.key {
					t.Errorf("送り直しの返事に、書いた人本人の合言葉が付いていない: %q", first.Message.ClientKey)
				}
				thrWantSnap(t, pool, "送り直しのあと", w.convID, before)
				if r := edGetRow(t, pool, f.parent); r != parentRow {
					t.Errorf("送り直しで親の行が動いた: %+v → %+v", parentRow, r)
				}
				if got := thrGet(t, svc, w, w.a, f.parent); got.ReplyCount != f.live+1 {
					t.Errorf("ReplyCount = %d、ほしいのは %d（数は増えない）", got.ReplyCount, f.live+1)
				}
			case thrP3:
				// 返信は消えているので、入れ直さず「消された」で断る（Q-98 と同じ）。
				before := thrSnapOf(t, pool, w.convID)
				_, err := svc.Reply(ctx, f.delUser, w.wsID, w.convID, f.parent, f.delBody, f.delKey)
				thrWantErr(t, "消えた返信の送り直し", err, ErrMessageDeleted)
				thrWantSnap(t, pool, "断られた送り直し", w.convID, before)
			default:
				// 前の送信が失敗している：同じ合言葉で送り直しても、また同じ失敗。何も入らない。
				before := thrSnapOf(t, pool, w.convID)
				key := tKey()
				for i := 1; i <= 2; i++ {
					_, err := svc.Reply(ctx, w.a, w.wsID, w.convID, f.parent, "同じ文", key)
					thrWantErr(t, strconv.Itoa(i)+" 回目", err, thrReplyErrOf(state))
				}
				thrWantSnap(t, pool, "失敗の送り直しのあと", w.convID, before)
			}
		})
	}
}

// =====================================================================
// 同じ合言葉・違う返信先（Q-122）
// =====================================================================

func TestThreadMatrixKeyMismatch(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			f := thrMake(t, svc, w, state)
			first, _ := edSend(t, svc, w.edWorld, w.a, "最初の親")
			key := tKey()
			if _, err := svc.Reply(ctx, w.a, w.wsID, w.convID, first.ID, "同じ文", key); err != nil {
				t.Fatal(err)
			}
			before := thrSnapOf(t, pool, w.convID)
			_, err := svc.Reply(ctx, w.a, w.wsID, w.convID, f.parent, "同じ文", key)
			if state == thrP1 || state == thrP2 {
				thrWantErr(t, "同じ合言葉・違う返信先", err, ErrClientKeyMismatch)
			} else if !errors.Is(err, ErrClientKeyMismatch) && !errors.Is(err, thrReplyErrOf(state)) {
				// 返信先の断りと合言葉の断りのどちらが先かは、設計書に書いていない（報告の質問 1）。どちらでもよい。
				t.Errorf("同じ合言葉・違う返信先（%s）: err = %v、ほしいのは ErrClientKeyMismatch か %v", state, err, thrReplyErrOf(state))
			}
			thrWantSnap(t, pool, "断られたあと", w.convID, before)
		})
	}
}

func TestThreadKeyMismatchMainAndReply(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")

	t.Run("同じ返信先・違う本文", func(t *testing.T) {
		key := tKey()
		if _, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "最初の文", key); err != nil {
			t.Fatal(err)
		}
		before := thrSnapOf(t, pool, w.convID)
		_, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "違う文", key)
		thrWantErr(t, "本文が違う", err, ErrClientKeyMismatch)
		thrWantSnap(t, pool, "断られたあと", w.convID, before)
	})
	t.Run("前は本流の送信・今は返信", func(t *testing.T) {
		key := tKey()
		if _, err := svc.Send(ctx, w.a, w.wsID, w.convID, "同じ文", key); err != nil {
			t.Fatal(err)
		}
		before := thrSnapOf(t, pool, w.convID)
		_, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "同じ文", key)
		thrWantErr(t, "前は本流", err, ErrClientKeyMismatch)
		thrWantSnap(t, pool, "断られたあと", w.convID, before)
	})
	t.Run("前は返信・今は本流の送信", func(t *testing.T) {
		key := tKey()
		if _, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "同じ文", key); err != nil {
			t.Fatal(err)
		}
		before := thrSnapOf(t, pool, w.convID)
		_, err := svc.Send(ctx, w.a, w.wsID, w.convID, "同じ文", key)
		thrWantErr(t, "前は返信", err, ErrClientKeyMismatch)
		thrWantSnap(t, pool, "断られたあと", w.convID, before)
	})
	t.Run("違う返信先（どちらも生きている親）", func(t *testing.T) {
		other, _ := edSend(t, svc, w.edWorld, w.a, "もう 1 つの親")
		key := tKey()
		if _, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "同じ文", key); err != nil {
			t.Fatal(err)
		}
		before := thrSnapOf(t, pool, w.convID)
		_, err := svc.Reply(ctx, w.a, w.wsID, w.convID, other.ID, "同じ文", key)
		thrWantErr(t, "返信先だけ違う", err, ErrClientKeyMismatch)
		thrWantSnap(t, pool, "断られたあと", w.convID, before)
		if got := thrGet(t, svc, w, w.a, other.ID); got.ReplyCount != 0 {
			t.Errorf("もう 1 つの親の ReplyCount = %d、0 のはず（今送った文が前の返信にすり替わらない）", got.ReplyCount)
		}
	})
}

// =====================================================================
// スレッドを読む
// =====================================================================

func TestThreadMatrixRead(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			f := thrMake(t, svc, w, state)
			reads := map[string]func() (ThreadPage, error){
				"Thread":       func() (ThreadPage, error) { return svc.Thread(ctx, w.b, w.wsID, w.convID, f.parent) },
				"ThreadBefore": func() (ThreadPage, error) { return svc.ThreadBefore(ctx, w.b, w.wsID, w.convID, f.parent, 1<<40) },
				"ThreadAfter":  func() (ThreadPage, error) { return svc.ThreadAfter(ctx, w.b, w.wsID, w.convID, f.parent, 0) },
			}
			for name, read := range reads {
				page, err := read()
				switch state {
				case thrP4, thrP5, thrP6:
					thrWantErr(t, name, err, ErrMessageNotFound)
					continue
				}
				if err != nil {
					t.Errorf("%s: %v", name, err)
					continue
				}
				if page.Parent.ID != f.parent || page.Parent.ParentID != 0 {
					t.Errorf("%s: 親 = %+v", name, page.Parent)
				}
				switch state {
				case thrP1:
					if page.Parent.Deleted || page.Parent.Body != "親の文" || page.Parent.ReplyCount != 2 {
						t.Errorf("%s: 親 = %+v", name, page.Parent)
					}
					thrWantTime(t, name+" の親の LastReplyAt", page.Parent.LastReplyAt, &f.last.CreatedAt)
				case thrP2:
					if !page.Parent.Deleted || page.Parent.Body != "" || page.Parent.ReplyCount != 2 {
						t.Errorf("%s: 消された親 = %+v（Deleted・本文は空・数 2 のはず）", name, page.Parent)
					}
					thrWantTime(t, name+" の親の LastReplyAt", page.Parent.LastReplyAt, &f.last.CreatedAt)
				case thrP3:
					if !page.Parent.Deleted || page.Parent.Body != "" || page.Parent.ReplyCount != 0 || page.Parent.LastReplyAt != nil {
						t.Errorf("%s: 返信 0 件で消された親 = %+v（失敗にせず、Deleted・数 0・時刻なし）", name, page.Parent)
					}
				}
				if state == thrP3 {
					if len(page.Messages) != 0 || page.HasOlder || page.HasNewer {
						t.Errorf("%s: 返信 = %+v・HasOlder = %v・HasNewer = %v、空のはず", name, page.Messages, page.HasOlder, page.HasNewer)
					}
					continue
				}
				if len(page.Messages) != 2 || page.HasOlder || page.HasNewer {
					t.Errorf("%s: 返信 %d 件・HasOlder = %v・HasNewer = %v、消されていない 2 件だけのはず", name, len(page.Messages), page.HasOlder, page.HasNewer)
					continue
				}
				if page.Messages[0].Body != "返信 1" || page.Messages[1].Body != "返信 2" || page.Messages[0].Seq >= page.Messages[1].Seq {
					t.Errorf("%s: 返信 = %+v（古いものが先）", name, page.Messages)
				}
				for _, m := range page.Messages {
					if m.ParentID != f.parent || m.ReplyCount != 0 || m.LastReplyAt != nil || m.Deleted || m.UserDisplayName == "" {
						t.Errorf("%s: 返信の中身 = %+v", name, m)
					}
				}
				if page.LastChange != edLastChange(t, pool, w.convID) {
					t.Errorf("%s: LastChange = %d、会話の last_change は %d", name, page.LastChange, edLastChange(t, pool, w.convID))
				}
			}
		})
	}
}

// 返信も、読んだメッセージに、送ったときの合言葉を持たせる（F-11「自分のメッセージの合言葉」）。
// 「見ている本人のものにだけ付ける」のは、返事の形に直す HTTP の層の仕事（Q-40。httpapi の
// TestThreadAPIClientKeyOnlyOnOwn で確かめる）。ここでは、どの返信にも、その人の合言葉が入っていることを見る。
func TestThreadReadClientKeyOnlyOnOwn(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	ra, ka := thrReply(t, svc, w, w.a, parent.ID, "a の返信")
	rb, kb := thrReply(t, svc, w, w.b, parent.ID, "b の返信")
	_ = pool

	for _, v := range []struct {
		name string
		user int64
		own  int64
		key  string
	}{{"a が見る", w.a, ra.Message.ID, ka}, {"b が見る", w.b, rb.Message.ID, kb}} {
		page, err := svc.Thread(ctx, v.user, w.wsID, w.convID, parent.ID)
		if err != nil || len(page.Messages) != 2 {
			t.Fatalf("%s: %+v, %v", v.name, page, err)
		}
		for _, m := range page.Messages {
			if m.ID == v.own && m.ClientKey != v.key {
				t.Errorf("%s: 自分の返信の合言葉 = %q、ほしいのは %q", v.name, m.ClientKey, v.key)
			}
			if m.ID == ra.Message.ID && m.ClientKey != ka || m.ID == rb.Message.ID && m.ClientKey != kb {
				t.Errorf("%s: 返信 %d の合言葉 = %q（書いた人の合言葉のはず）", v.name, m.ID, m.ClientKey)
			}
		}
	}
}

// =====================================================================
// 本流を読む
// =====================================================================

func TestThreadMatrixMainline(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			// 一覧が 50 件を超えないよう、状態ごとに新しいワークスペースにする。
			w := thrNewWorld(t, ws, pool)
			f := thrMake(t, svc, w, state)
			reads := map[string]func() (Page, error){
				"Latest": func() (Page, error) { return svc.Latest(ctx, w.b, w.wsID, w.convID) },
				"Before": func() (Page, error) { return svc.Before(ctx, w.b, w.wsID, w.convID, 1<<40) },
				"After":  func() (Page, error) { return svc.After(ctx, w.b, w.wsID, w.convID, 0) },
			}
			for name, read := range reads {
				page, err := read()
				if err != nil {
					t.Errorf("%s: %v", name, err)
					continue
				}
				// どの状態でも、返信の行は 1 つも出ない。出る行は、全部本流（ParentID 0）。
				for _, m := range page.Messages {
					if m.ParentID != 0 {
						t.Errorf("%s: 返信が本流の一覧に入っている: %+v", name, m)
					}
				}
				got, ok := thrFind(page.Messages, f.parent)
				switch state {
				case thrP1:
					if !ok || got.Deleted || got.Body != "親の文" || got.ReplyCount != 2 {
						t.Errorf("%s: 親 = %+v（出る・数 2）", name, got)
					}
					thrWantTime(t, name+" の LastReplyAt", got.LastReplyAt, &f.last.CreatedAt)
				case thrP2:
					if !ok || !got.Deleted || got.Body != "" || got.ReplyCount != 2 {
						t.Errorf("%s: 消されて返信ありの親 = %+v（Deleted・本文は空・数 2 で出る）", name, got)
					}
				case thrP3:
					if ok {
						t.Errorf("%s: 返信 0 件で消された親が本流に出ている: %+v", name, got)
					}
				case thrP4:
					if ok {
						t.Errorf("%s: 返信が本流に出ている: %+v", name, got)
					}
					root, ok := thrFind(page.Messages, f.root)
					if !ok || root.ReplyCount != 1 {
						t.Errorf("%s: 返信を持つ親 = %+v, %v（出る・数 1）", name, root, ok)
					}
				case thrP5:
					if ok || len(page.Messages) != 0 {
						t.Errorf("%s: 何も出ないはずが %+v", name, page.Messages)
					}
				case thrP6:
					if ok || len(page.Messages) != 0 {
						t.Errorf("%s: ほかの会話のものが混ざっている: %+v", name, page.Messages)
					}
				}
			}
		})
	}
}

// 返信の数・最後の返信の時刻：返信が増える・消されると変わる。消された返信は数えない。編集しても変わらない。
func TestThreadReplyCountAndLastReply(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	check := func(label string, wantCount int, wantLast *Message) {
		t.Helper()
		var want *time.Time
		if wantLast != nil {
			want = &wantLast.CreatedAt
		}
		got := thrGet(t, svc, w, w.b, parent.ID)
		if got.ReplyCount != wantCount {
			t.Errorf("%s: Get の ReplyCount = %d、ほしいのは %d", label, got.ReplyCount, wantCount)
		}
		thrWantTime(t, label+" の Get", got.LastReplyAt, want)
		page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
		if err != nil {
			t.Fatal(err)
		}
		m, ok := thrFind(page.Messages, parent.ID)
		if !ok || m.ReplyCount != wantCount {
			t.Errorf("%s: 本流の一覧の親 = %+v, %v（数 %d）", label, m, ok, wantCount)
		} else {
			thrWantTime(t, label+" の本流", m.LastReplyAt, want)
		}
		tp, err := svc.Thread(ctx, w.b, w.wsID, w.convID, parent.ID)
		if err != nil {
			t.Fatal(err)
		}
		if tp.Parent.ReplyCount != wantCount || len(tp.Messages) != wantCount {
			t.Errorf("%s: スレッドの親の数 = %d・返信 %d 件、ほしいのは %d", label, tp.Parent.ReplyCount, len(tp.Messages), wantCount)
		}
		thrWantTime(t, label+" のスレッド", tp.Parent.LastReplyAt, want)
	}

	check("返信なし", 0, nil)
	r1, _ := thrReply(t, svc, w, w.a, parent.ID, "1")
	check("1 件", 1, &r1.Message)
	r2, _ := thrReply(t, svc, w, w.b, parent.ID, "2")
	r3, _ := thrReply(t, svc, w, w.a, parent.ID, "3")
	check("3 件", 3, &r3.Message)

	// 編集しても、数も、最後の返信の時刻（書いた時刻）も変わらない。
	edEdit(t, svc, w.edWorld, w.a, r1.Message.ID, "1 を直した", 0)
	check("1 件目を編集", 3, &r3.Message)
	edEdit(t, svc, w.edWorld, w.a, r3.Message.ID, "3 を直した", 0)
	check("最後の返信を編集", 3, &r3.Message)

	edDelete(t, svc, w.edWorld, w.a, r3.Message.ID)
	check("最後の返信を消す", 2, &r2.Message)
	edDelete(t, svc, w.edWorld, w.ownerID, r1.Message.ID) // オーナーが消す
	check("1 件目を消す", 1, &r2.Message)
	edDelete(t, svc, w.edWorld, w.b, r2.Message.ID)
	check("全部消す", 0, nil)
	// 親は生きているので、本流に残る。
	if got := thrGet(t, svc, w, w.b, parent.ID); got.Deleted {
		t.Errorf("返信が 0 件になっても、生きた親は消えない: %+v", got)
	}
}

// 本流の 50 件・has_older が、返信で狂わない：本流 120 件の間に返信 60 件を入れても、
// 新しい 50 件・さらに古い 50 件・残り 20 件の区切りは、本流の数だけで決まる。
func TestThreadMainlineLimitIgnoresReplies(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	var main []Message
	for i := 1; i <= 120; i++ {
		m, _ := edSend(t, svc, w.edWorld, w.a, "本流 "+strconv.Itoa(i))
		main = append(main, m)
		if i%2 == 0 { // 2 件に 1 回、直前の本流のメッセージに返信（合計 60 件）
			thrReply(t, svc, w, w.b, m.ID, "返信 "+strconv.Itoa(i))
		}
	}
	if n := tMsgCount(t, pool, w.convID); n != 180 {
		t.Fatalf("行 = %d、ほしいのは 180", n)
	}
	wantIDs := func(label string, got []Message, from, to int) { // main[from-1]〜main[to-1]
		t.Helper()
		if len(got) != to-from+1 {
			t.Errorf("%s: 件数 = %d、ほしいのは %d", label, len(got), to-from+1)
			return
		}
		for i, m := range got {
			if m.ID != main[from-1+i].ID || m.ParentID != 0 {
				t.Errorf("%s: %d 番目 = %+v、ほしいのは本流の %d 番目", label, i, m, from+i)
				return
			}
		}
	}

	p1, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs("Latest", p1.Messages, 71, 120)
	if !p1.HasOlder || p1.HasNewer {
		t.Errorf("Latest: HasOlder = %v・HasNewer = %v、true・false のはず", p1.HasOlder, p1.HasNewer)
	}
	p2, err := svc.Before(ctx, w.b, w.wsID, w.convID, p1.Messages[0].Seq)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs("Before 1", p2.Messages, 21, 70)
	if !p2.HasOlder {
		t.Error("Before 1: まだ古い本流のメッセージが 20 件あるのに HasOlder が false")
	}
	p3, err := svc.Before(ctx, w.b, w.wsID, w.convID, p2.Messages[0].Seq)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs("Before 2", p3.Messages, 1, 20)
	if p3.HasOlder {
		t.Error("Before 2: 一番古いところまで読んだのに HasOlder が true")
	}
	// 新しいほうへ。
	a1, err := svc.After(ctx, w.b, w.wsID, w.convID, 0)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs("After 0", a1.Messages, 1, 50)
	if !a1.HasNewer {
		t.Error("After 0: 先があるのに HasNewer が false")
	}
	a2, err := svc.After(ctx, w.b, w.wsID, w.convID, a1.Messages[len(a1.Messages)-1].Seq)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs("After 1", a2.Messages, 51, 100)
	a3, err := svc.After(ctx, w.b, w.wsID, w.convID, a2.Messages[len(a2.Messages)-1].Seq)
	if err != nil {
		t.Fatal(err)
	}
	wantIDs("After 2", a3.Messages, 101, 120)
	if a3.HasNewer {
		t.Error("After 2: 一番新しいところまで読んだのに HasNewer が true")
	}

	// 返信ばかり 60 件入れても、本流の数は変わらない（本流 10 件の別の会話）。
	w2 := thrFresh(t, pool, w)
	for i := 1; i <= 10; i++ {
		edSend(t, svc, w2.edWorld, w.a, "本流 "+strconv.Itoa(i))
	}
	first, err := svc.Latest(ctx, w.b, w.wsID, w2.convID)
	if err != nil || len(first.Messages) != 10 {
		t.Fatalf("返信を入れる前 = %+v, %v", first, err)
	}
	for i := 1; i <= 60; i++ {
		thrReply(t, svc, w2, w.b, first.Messages[0].ID, "返信 "+strconv.Itoa(i))
	}
	after, err := svc.Latest(ctx, w.b, w.wsID, w2.convID)
	if err != nil || len(after.Messages) != 10 || after.HasOlder {
		t.Errorf("返信を 60 件入れたあとの本流 = %d 件・HasOlder = %v、10 件・false のはず（%v）", len(after.Messages), after.HasOlder, err)
	}
	if len(after.Messages) == 10 && after.Messages[0].ReplyCount != 60 {
		t.Errorf("親の ReplyCount = %d、ほしいのは 60", after.Messages[0].ReplyCount)
	}
}

// 消された本流のメッセージの数え方：返信 0 件で消されたものは数えず、返信が残っているものは数える。
func TestThreadMainlineDeletedParentsCount(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	var main []Message
	for i := 1; i <= 52; i++ {
		m, _ := edSend(t, svc, w.edWorld, w.a, "本流 "+strconv.Itoa(i))
		main = append(main, m)
	}
	thrReply(t, svc, w, w.b, main[1].ID, "2 番目への返信") // 2 番目に返信を付けてから、1 番目と 2 番目を消す
	edDelete(t, svc, w.edWorld, w.a, main[0].ID)
	edDelete(t, svc, w.edWorld, w.a, main[1].ID)

	// 出るのは、2 番目（消されて返信あり）と 3〜52 番目の 51 件。新しい 50 件は 3〜52 番目。
	page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != 50 || page.Messages[0].ID != main[2].ID || page.Messages[49].ID != main[51].ID {
		t.Fatalf("Latest = %d 件・先頭 %+v", len(page.Messages), page.Messages[0])
	}
	if !page.HasOlder {
		t.Error("出る古いメッセージ（消されて返信ありの 2 番目）があるのに HasOlder が false")
	}
	older, err := svc.Before(ctx, w.b, w.wsID, w.convID, page.Messages[0].Seq)
	if err != nil {
		t.Fatal(err)
	}
	if len(older.Messages) != 1 || older.Messages[0].ID != main[1].ID || !older.Messages[0].Deleted || older.Messages[0].Body != "" || older.Messages[0].ReplyCount != 1 {
		t.Errorf("Before = %+v（消されて返信ありの 2 番目だけ）", older.Messages)
	}
	if older.HasOlder {
		t.Error("1 番目は返信 0 件で消されているので出ない。HasOlder は false のはず")
	}
}

// スレッドの 50 件ずつ：返信 60 件。ほかの親の返信・本流のメッセージは混ざらない。
func TestThreadPaging(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	noise, _ := edSend(t, svc, w.edWorld, w.a, "ほかの親")
	var replies []Message
	for i := 1; i <= 60; i++ {
		r, _ := thrReply(t, svc, w, w.b, parent.ID, "返信 "+strconv.Itoa(i))
		replies = append(replies, r.Message)
		if i%10 == 0 {
			thrReply(t, svc, w, w.a, noise.ID, "ほかの親への返信")
			edSend(t, svc, w.edWorld, w.a, "本流のおしゃべり")
		}
	}
	want := func(label string, got []Message, from, to int) {
		t.Helper()
		if len(got) != to-from+1 {
			t.Errorf("%s: 件数 = %d、ほしいのは %d", label, len(got), to-from+1)
			return
		}
		for i, m := range got {
			if m.ID != replies[from-1+i].ID {
				t.Errorf("%s: %d 番目 = %+v、ほしいのは返信 %d", label, i, m, from+i)
				return
			}
		}
	}
	p1, err := svc.Thread(ctx, w.b, w.wsID, w.convID, parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	want("Thread", p1.Messages, 11, 60)
	if !p1.HasOlder || p1.HasNewer || p1.Parent.ReplyCount != 60 {
		t.Errorf("Thread: HasOlder = %v・HasNewer = %v・ReplyCount = %d", p1.HasOlder, p1.HasNewer, p1.Parent.ReplyCount)
	}
	p2, err := svc.ThreadBefore(ctx, w.b, w.wsID, w.convID, parent.ID, p1.Messages[0].Seq)
	if err != nil {
		t.Fatal(err)
	}
	want("ThreadBefore", p2.Messages, 1, 10)
	if p2.HasOlder {
		t.Error("ThreadBefore: 一番古いところまで読んだのに HasOlder が true")
	}
	a1, err := svc.ThreadAfter(ctx, w.b, w.wsID, w.convID, parent.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	want("ThreadAfter 0", a1.Messages, 1, 50)
	if !a1.HasNewer {
		t.Error("ThreadAfter 0: 先があるのに HasNewer が false")
	}
	a2, err := svc.ThreadAfter(ctx, w.b, w.wsID, w.convID, parent.ID, a1.Messages[49].Seq)
	if err != nil {
		t.Fatal(err)
	}
	want("ThreadAfter 1", a2.Messages, 51, 60)
	if a2.HasNewer {
		t.Error("ThreadAfter 1: 一番新しいところまで読んだのに HasNewer が true")
	}
	// ほかの親のスレッド：返信 6 件だけ。
	o, err := svc.Thread(ctx, w.b, w.wsID, w.convID, noise.ID)
	if err != nil || len(o.Messages) != 6 || o.Parent.ReplyCount != 6 {
		t.Errorf("ほかの親のスレッド = %d 件・%v", len(o.Messages), err)
	}
}

// =====================================================================
// 消す・直す・Get・Changes
// =====================================================================

func TestThreadMatrixDelete(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			f := thrMake(t, svc, w, state)
			before, beforeOther := thrSnapOf(t, pool, w.convID), thrSnapOf(t, pool, w.other)
			d, err := svc.Delete(ctx, w.ownerID, w.wsID, w.convID, f.parent)
			switch state {
			case thrP1:
				if err != nil || !d.Changed || d.Change != before.LastChange+1 {
					t.Fatalf("親を消す = %+v, %v", d, err)
				}
				got := thrGet(t, svc, w, w.b, f.parent)
				if !got.Deleted || got.Body != "" || got.ReplyCount != 2 {
					t.Errorf("消した親 = %+v（Deleted・本文は空・数 2。返信は残る）", got)
				}
				page, err := svc.Thread(ctx, w.b, w.wsID, w.convID, f.parent)
				if err != nil || len(page.Messages) != 2 {
					t.Errorf("親を消したあとのスレッド = %+v, %v（返信 2 件が残る）", page.Messages, err)
				}
				if r := edGetRow(t, pool, f.parent); !r.Deleted || r.ChangeSeq != d.Change {
					t.Errorf("親の行 = %+v", r)
				}
			case thrP2, thrP3:
				if err != nil || d.Changed {
					t.Errorf("2 回目の削除 = %+v, %v（エラーにせず Changed=false）", d, err)
				}
				thrWantSnap(t, pool, "2 回目の削除", w.convID, before)
			case thrP4:
				if err != nil || !d.Changed || d.Change != before.LastChange+1 {
					t.Fatalf("返信を消す = %+v, %v", d, err)
				}
				if r := edGetRow(t, pool, f.parent); !r.Deleted || r.Body != "" || r.ChangeSeq != d.Change {
					t.Errorf("返信の行 = %+v", r)
				}
				if r := edGetRow(t, pool, f.root); r.Deleted || r.ChangeSeq != d.Change {
					t.Errorf("親の行 = %+v、change_seq は返信と同じ %d のはず（親の「返信 〇〇 件」が変わったため）", r, d.Change)
				}
				root := thrGet(t, svc, w, w.b, f.root)
				if root.ReplyCount != 0 || root.LastReplyAt != nil {
					t.Errorf("親 = %+v（数 0・時刻なし）", root)
				}
				// 2 回目は、済んだものとして扱う。何も動かない。
				mid := thrSnapOf(t, pool, w.convID)
				rootRow := edGetRow(t, pool, f.root)
				d2, err := svc.Delete(ctx, w.a, w.wsID, w.convID, f.parent)
				if err != nil || d2.Changed {
					t.Errorf("返信の 2 回目の削除 = %+v, %v", d2, err)
				}
				thrWantSnap(t, pool, "返信の 2 回目の削除", w.convID, mid)
				if r := edGetRow(t, pool, f.root); r != rootRow {
					t.Errorf("2 回目の削除で親の行が動いた: %+v → %+v", rootRow, r)
				}
			default: // P5・P6
				thrWantErr(t, "削除", err, ErrMessageNotFound)
				thrWantSnap(t, pool, "断られた削除（本流の会話）", w.convID, before)
				thrWantSnap(t, pool, "断られた削除（ほかの会話）", w.other, beforeOther)
				if state == thrP6 {
					if got, err := svc.Get(ctx, w.a, w.wsID, w.other, f.parent); err != nil || got.Deleted {
						t.Errorf("ほかの会話のメッセージが消えてしまった: %+v, %v", got, err)
					}
				}
			}
		})
	}
}

func TestThreadMatrixEdit(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			f := thrMake(t, svc, w, state)
			before, beforeOther := thrSnapOf(t, pool, w.convID), thrSnapOf(t, pool, w.other)
			got, err := svc.Edit(ctx, w.a, w.wsID, w.convID, f.parent, "直した文", 0)
			switch state {
			case thrP1:
				if err != nil || !got.Changed || got.Change != before.LastChange+1 || got.Message.Body != "直した文" {
					t.Fatalf("親を直す = %+v, %v", got, err)
				}
				if r := edGetRow(t, pool, f.parent); r.ChangeSeq != got.Change || !r.Edited {
					t.Errorf("親の行 = %+v", r)
				}
				if p := thrGet(t, svc, w, w.b, f.parent); p.ReplyCount != 2 {
					t.Errorf("親を直したあとの ReplyCount = %d、2 のはず", p.ReplyCount)
				}
			case thrP2, thrP3:
				thrWantErr(t, "消された親を直す", err, ErrMessageDeleted)
				thrWantSnap(t, pool, "断られた編集", w.convID, before)
			case thrP4:
				if err != nil || !got.Changed || got.Change != before.LastChange+1 || got.Message.ParentID != f.root {
					t.Fatalf("返信を直す = %+v, %v", got, err)
				}
				if r := edGetRow(t, pool, f.parent); r.ChangeSeq != got.Change || !r.Edited || r.Body != "直した文" {
					t.Errorf("返信の行 = %+v", r)
				}
				// 返信の編集では、親の番号は動かさない（親の「返信 〇〇 件」は変わらないため）。
				if r := edGetRow(t, pool, f.root); r.ChangeSeq == got.Change || r.Edited || r.Deleted {
					t.Errorf("親の行 = %+v、返信の編集で動いてはいけない（change_seq は %d にならない）", r, got.Change)
				}
				root := thrGet(t, svc, w, w.b, f.root)
				if root.ReplyCount != 1 || root.LastReplyAt == nil {
					t.Errorf("親 = %+v（数 1・時刻あり）", root)
				}
				// 同じ本文なら、何も動かない（Q-99）。
				mid := thrSnapOf(t, pool, w.convID)
				same, err := svc.Edit(ctx, w.a, w.wsID, w.convID, f.parent, "直した文", 0)
				if err != nil || same.Changed {
					t.Errorf("同じ本文の保存 = %+v, %v", same, err)
				}
				thrWantSnap(t, pool, "同じ本文の保存", w.convID, mid)
			default: // P5・P6
				thrWantErr(t, "編集", err, ErrMessageNotFound)
				thrWantSnap(t, pool, "断られた編集（本流の会話）", w.convID, before)
				thrWantSnap(t, pool, "断られた編集（ほかの会話）", w.other, beforeOther)
			}
		})
	}
}

func TestThreadMatrixGet(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			f := thrMake(t, svc, w, state)
			got, err := svc.Get(ctx, w.b, w.wsID, w.convID, f.parent)
			switch state {
			case thrP1:
				if err != nil || got.ID != f.parent || got.ParentID != 0 || got.Deleted || got.Body != "親の文" || got.ReplyCount != 2 {
					t.Fatalf("Get = %+v, %v", got, err)
				}
				thrWantTime(t, "LastReplyAt", got.LastReplyAt, &f.last.CreatedAt)
			case thrP2:
				if err != nil || !got.Deleted || got.Body != "" || got.ReplyCount != 2 {
					t.Fatalf("Get = %+v, %v（エラーにせず Deleted・数 2）", got, err)
				}
				thrWantTime(t, "LastReplyAt", got.LastReplyAt, &f.last.CreatedAt)
			case thrP3:
				if err != nil || !got.Deleted || got.Body != "" || got.ReplyCount != 0 || got.LastReplyAt != nil {
					t.Fatalf("Get = %+v, %v（エラーにせず Deleted・数 0）", got, err)
				}
			case thrP4:
				if err != nil || got.ParentID != f.root || got.Body != "返信の文" || got.ReplyCount != 0 || got.LastReplyAt != nil || got.Deleted {
					t.Fatalf("Get = %+v, %v", got, err)
				}
			default:
				thrWantErr(t, "Get", err, ErrMessageNotFound)
			}
		})
	}
}

func TestThreadMatrixChanges(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	for _, state := range thrStates {
		t.Run(state, func(t *testing.T) {
			w := thrNewWorld(t, ws, pool)
			f := thrMake(t, svc, w, state)
			// P4：返信を直す。P6：ほかの会話のメッセージを直す（本流の会話の Changes に出てはいけない）。
			if state == thrP4 {
				edEdit(t, svc, w.edWorld, w.a, f.parent, "直した返信", 0)
			}
			if state == thrP6 {
				if _, err := svc.Edit(ctx, w.a, w.wsID, w.other, f.parent, "ほかの会話で直した", 0); err != nil {
					t.Fatal(err)
				}
			}
			page, err := svc.Changes(ctx, w.b, w.wsID, w.convID, 0)
			if err != nil {
				t.Fatal(err)
			}
			if page.LastChange != edLastChange(t, pool, w.convID) {
				t.Errorf("LastChange = %d、会話の last_change は %d", page.LastChange, edLastChange(t, pool, w.convID))
			}
			got, ok := thrFind(page.Messages, f.parent)
			switch state {
			case thrP1:
				if !ok || got.ReplyCount != 2 || got.Deleted || got.ParentID != 0 || got.ChangeSeq != page.LastChange {
					t.Errorf("親 = %+v, %v（数 2・change_seq は最後の変化 %d）", got, ok, page.LastChange)
				}
				thrWantTime(t, "親の LastReplyAt", got.LastReplyAt, &f.last.CreatedAt)
				// 消された返信：親の番号 ParentID つき・本文は空。
				r, ok := thrFindDeletedReply(page.Messages, f.parent)
				if !ok || r.Body != "" || r.ChangeSeq != page.LastChange {
					t.Errorf("消された返信 = %+v, %v（Deleted・ParentID つき・親と同じ change_seq）", r, ok)
				}
			case thrP2:
				if !ok || !got.Deleted || got.Body != "" || got.ReplyCount != 2 {
					t.Errorf("親 = %+v, %v（Deleted・数 2 で出る。数 1 以上なので画面は「削除されました」の形にする）", got, ok)
				}
			case thrP3:
				if !ok || !got.Deleted || got.Body != "" || got.ReplyCount != 0 {
					t.Errorf("親 = %+v, %v（Deleted・数 0 で出る。数 0 なので画面は外す）", got, ok)
				}
			case thrP4:
				if !ok || got.ParentID != f.root || got.Body != "直した返信" || got.EditedAt == nil {
					t.Errorf("直した返信 = %+v, %v（ParentID つき）", got, ok)
				}
				root, ok := thrFind(page.Messages, f.root)
				if !ok || root.ReplyCount != 1 || root.ParentID != 0 {
					t.Errorf("返信を持つ親 = %+v, %v（返信が入ったので出る・数 1）", root, ok)
				}
			case thrP5:
				if ok || len(page.Messages) != 0 {
					t.Errorf("何も出ないはずが %+v", page.Messages)
				}
			case thrP6:
				if ok {
					t.Errorf("ほかの会話のメッセージが出ている: %+v", got)
				}
				otherPage, err := svc.Changes(ctx, w.b, w.wsID, w.other, 0)
				if err != nil {
					t.Fatal(err)
				}
				if m, ok := thrFind(otherPage.Messages, f.parent); !ok || m.Body != "ほかの会話で直した" {
					t.Errorf("ほかの会話の Changes に、直したものが出ていない: %+v", otherPage.Messages)
				}
			}
		})
	}
}

func thrFindDeletedReply(msgs []Message, parent int64) (Message, bool) {
	for _, m := range msgs {
		if m.ParentID == parent && m.Deleted {
			return m, true
		}
	}
	return Message{}, false
}

// =====================================================================
// 番号の動き（last_change・change_seq）
// =====================================================================

func TestThreadChangeNumbers(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	if edLastChange(t, pool, w.convID) != 0 {
		t.Fatal("最初の last_change が 0 でない")
	}

	r1, k1 := thrReply(t, svc, w, w.a, parent.ID, "返信 1")
	if r1.Change != 1 || edLastChange(t, pool, w.convID) != 1 || edGetRow(t, pool, parent.ID).ChangeSeq != 1 {
		t.Errorf("1 件目の返信: Change = %d・last_change = %d・親 = %+v", r1.Change, edLastChange(t, pool, w.convID), edGetRow(t, pool, parent.ID))
	}
	r2, _ := thrReply(t, svc, w, w.b, parent.ID, "返信 2")
	if r2.Change != 2 || edLastChange(t, pool, w.convID) != 2 || edGetRow(t, pool, parent.ID).ChangeSeq != 2 {
		t.Errorf("2 件目の返信: Change = %d・last_change = %d", r2.Change, edLastChange(t, pool, w.convID))
	}
	// 返信の編集：返信だけの番号を進める。親は動かさない。
	ed := edEdit(t, svc, w.edWorld, w.a, r1.Message.ID, "返信 1 を直した", 0)
	if ed.Change != 3 || edLastChange(t, pool, w.convID) != 3 {
		t.Errorf("返信の編集: Change = %d・last_change = %d、3 のはず", ed.Change, edLastChange(t, pool, w.convID))
	}
	if r := edGetRow(t, pool, r1.Message.ID); r.ChangeSeq != 3 {
		t.Errorf("編集した返信の change_seq = %d、3 のはず", r.ChangeSeq)
	}
	if r := edGetRow(t, pool, parent.ID); r.ChangeSeq != 2 {
		t.Errorf("返信の編集で親の change_seq が動いた: %d（2 のまま）", r.ChangeSeq)
	}
	// 返信の削除：返信と親が、同じ進めた番号になる。
	del := edDelete(t, svc, w.edWorld, w.b, r2.Message.ID)
	if del.Change != 4 || edLastChange(t, pool, w.convID) != 4 {
		t.Errorf("返信の削除: Change = %d・last_change = %d、4 のはず", del.Change, edLastChange(t, pool, w.convID))
	}
	if edGetRow(t, pool, r2.Message.ID).ChangeSeq != 4 || edGetRow(t, pool, parent.ID).ChangeSeq != 4 {
		t.Errorf("返信の削除のあと: 返信 = %+v・親 = %+v、どちらも change_seq 4 のはず", edGetRow(t, pool, r2.Message.ID), edGetRow(t, pool, parent.ID))
	}
	// 親の編集。
	if ep := edEdit(t, svc, w.edWorld, w.a, parent.ID, "親を直した", 0); ep.Change != 5 {
		t.Errorf("親の編集の Change = %d、5 のはず", ep.Change)
	}
	if edGetRow(t, pool, r1.Message.ID).ChangeSeq != 3 {
		t.Error("親の編集で返信の change_seq が動いた")
	}
	// 2 回目の返信（C-04）：今の last_change を返す。何も進めない。
	again, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "返信 1", k1)
	// 返信 1 は編集されているので、最初の本文での 2 回目の送信は、最初の本文と比べて同じ送信になる（Q-98）。
	if err != nil || !again.Replayed || again.Change != 5 {
		t.Errorf("2 回目の返信 = %+v, %v（Replayed・Change は今の last_change 5）", again, err)
	}
	if edLastChange(t, pool, w.convID) != 5 {
		t.Errorf("2 回目の返信で last_change が動いた: %d", edLastChange(t, pool, w.convID))
	}
	// 断った返信（消された親・返信への返信）は進めない。
	if _, err := svc.Reply(ctx, w.a, w.wsID, w.convID, r1.Message.ID, "x", tKey()); !errors.Is(err, ErrParentIsReply) {
		t.Errorf("返信への返信: %v", err)
	}
	if edLastChange(t, pool, w.convID) != 5 {
		t.Errorf("断った返信で last_change が動いた: %d", edLastChange(t, pool, w.convID))
	}
	// 一覧の LastChange も同じ数。
	if page, err := svc.Thread(ctx, w.b, w.wsID, w.convID, parent.ID); err != nil || page.LastChange != 5 {
		t.Errorf("Thread の LastChange = %d, %v", page.LastChange, err)
	}
	if page, err := svc.Latest(ctx, w.b, w.wsID, w.convID); err != nil || page.LastChange != 5 {
		t.Errorf("Latest の LastChange = %d, %v", page.LastChange, err)
	}
}

// 最後の返信を消すと、消された親が本流から消える。消えた親には、もう返信できない。
// 返信が残っている間は、新しい返信を書ける（スレッドの会話は続けられる）。
func TestThreadParentVanishesWithLastReply(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	r1, _ := thrReply(t, svc, w, w.b, parent.ID, "返信 1")
	edDelete(t, svc, w.edWorld, w.a, parent.ID) // 返信つきの親を消す → 「削除されました」

	inMainline := func() (Message, bool) {
		page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
		if err != nil {
			t.Fatal(err)
		}
		return thrFind(page.Messages, parent.ID)
	}
	if m, ok := inMainline(); !ok || !m.Deleted || m.Body != "" || m.ReplyCount != 1 {
		t.Fatalf("返信が残る消された親 = %+v, %v", m, ok)
	}
	// 返信が残っている間は、新しい返信を書ける。
	r2, _ := thrReply(t, svc, w, w.a, parent.ID, "返信 2")
	if m, ok := inMainline(); !ok || !m.Deleted || m.ReplyCount != 2 {
		t.Errorf("返信 2 件の消された親 = %+v, %v", m, ok)
	}
	// 1 件消しても、もう 1 件残っていれば、親は残る。
	edDelete(t, svc, w.edWorld, w.b, r1.Message.ID)
	if m, ok := inMainline(); !ok || !m.Deleted || m.ReplyCount != 1 {
		t.Errorf("返信 1 件の消された親 = %+v, %v", m, ok)
	}
	// 最後の返信を消すと、本流から消える。Changes には、数 0・Deleted で出る。
	last := edDelete(t, svc, w.edWorld, w.a, r2.Message.ID)
	if m, ok := inMainline(); ok {
		t.Errorf("最後の返信を消したのに、親が本流に出ている: %+v", m)
	}
	page, err := svc.Changes(ctx, w.b, w.wsID, w.convID, last.Change-1)
	if err != nil {
		t.Fatal(err)
	}
	if m, ok := thrFind(page.Messages, parent.ID); !ok || !m.Deleted || m.ReplyCount != 0 || m.ChangeSeq != last.Change {
		t.Errorf("最後の返信を消した直後の Changes の親 = %+v, %v（Deleted・数 0・change_seq %d）", m, ok, last.Change)
	}
	// もう返信できない。何も入らない。
	before := thrSnapOf(t, pool, w.convID)
	_, err = svc.Reply(ctx, w.b, w.wsID, w.convID, parent.ID, "遅れた返信", tKey())
	thrWantErr(t, "消えた親への返信", err, ErrParentDeleted)
	thrWantSnap(t, pool, "断られた返信", w.convID, before)
	// 読むのは失敗にならない：Deleted・数 0・返信なし。
	tp, err := svc.Thread(ctx, w.b, w.wsID, w.convID, parent.ID)
	if err != nil || !tp.Parent.Deleted || tp.Parent.ReplyCount != 0 || len(tp.Messages) != 0 {
		t.Errorf("Thread = %+v, %v", tp, err)
	}
}

// =====================================================================
// 送信の本文の決まり・確かめる順・本流の Change
// =====================================================================

func TestThreadReplyBodyAndOrder(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")

	// 本文の直し方は本流と同じ：前後の空白を取り、CRLF は LF にそろえる。
	r, _ := thrReply(t, svc, w, w.a, parent.ID, "  \r\n1 行目\r\n2 行目\t末尾  \n")
	if r.Message.Body != "1 行目\n2 行目\t末尾" {
		t.Errorf("本文 = %q", r.Message.Body)
	}
	// 同じ送信（前後の空白だけ違う本文）は、2 回目として扱う。
	key := tKey()
	if _, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "こんにちは", key); err != nil {
		t.Fatal(err)
	}
	if again, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "  こんにちは \n", key); err != nil || !again.Replayed {
		t.Errorf("前後の空白だけ違う 2 回目 = %+v, %v", again, err)
	}

	before := thrSnapOf(t, pool, w.convID)
	// 本文の決まり（F-11「できないとき（入力）」と同じ文）。返信先がない・消えていても、本文の断りが先。
	for _, target := range []int64{parent.ID, thrBigID} {
		_, err := svc.Reply(ctx, w.a, w.wsID, w.convID, target, "", tKey())
		tWantValidation(t, err, wantMsgEmpty)
		_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, target, " \n\t ", tKey())
		tWantValidation(t, err, wantMsgEmpty)
		_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, target, strings.Repeat("あ", 4001), tKey())
		tWantValidation(t, err, wantMsgTooLong)
		_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, target, "a"+tChar(0)+"b", tKey())
		tWantValidation(t, err, wantMsgBadChar)
	}
	if _, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, strings.Repeat("あ", 4000), tKey()); err != nil {
		t.Errorf("4,000 文字ちょうど: %v", err)
	}
	before.Rows++
	before.LastSeq++
	before.LastChange++
	thrWantSnap(t, pool, "本文の断りのあと", w.convID, before)

	// 確かめる順：合言葉の形 → 本文 → 会話に書けるか → 返信先。
	_, err := svc.Reply(ctx, w.a, w.wsID, w.convID, thrBigID, "", "short")
	thrWantErr(t, "合言葉が短く、本文が空、返信先がない", err, ErrBadClientKey)
	outsider := tNewUser(t, pool)
	_, err = svc.Reply(ctx, outsider, w.wsID, w.convID, thrBigID, "本文", tKey())
	thrWantErr(t, "入っていない人・返信先がない", err, ErrNotFound)
	_, err = svc.Reply(ctx, outsider, w.wsID, w.convID, parent.ID, "", tKey())
	tWantValidation(t, err, wantMsgEmpty)
	thrWantSnap(t, pool, "断りのあと", w.convID, before)
}

func TestThreadSendMainlineChangeIsZero(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	thrReply(t, svc, w, w.b, parent.ID, "返信")
	key := tKey()
	sent, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "本流", key)
	if err != nil || sent.Change != 0 || sent.Message.ParentID != 0 {
		t.Errorf("本流の Send = %+v, %v（Change は 0・ParentID は 0）", sent, err)
	}
	again, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "本流", key)
	if err != nil || !again.Replayed || again.Change != 0 {
		t.Errorf("本流の 2 回目の Send = %+v, %v（Change は 0）", again, err)
	}
	if n := edLastChange(t, pool, w.convID); n != 1 {
		t.Errorf("last_change = %d、返信の 1 だけのはず（本流の送信は進めない）", n)
	}
}

// 2 回届いた返信：返信は 1 つ・数も 1 回だけ増える。別の人の同じ合言葉は別の送信。
func TestThreadReplayCountsOnce(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	key := tKey()
	first, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "同じ返信", key)
	if err != nil || first.Replayed || first.Change != 1 {
		t.Fatalf("1 回目 = %+v, %v", first, err)
	}
	for i := 2; i <= 4; i++ {
		again, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "同じ返信", key)
		if err != nil || !again.Replayed || again.Message.ID != first.Message.ID || again.Message.Seq != first.Message.Seq || again.Change != 1 {
			t.Errorf("%d 回目 = %+v, %v", i, again, err)
		}
	}
	thrWantSnap(t, pool, "4 回送ったあと", w.convID, thrSnap{Rows: 2, LastSeq: 2, LastChange: 1})
	if got := thrGet(t, svc, w, w.b, parent.ID); got.ReplyCount != 1 {
		t.Errorf("ReplyCount = %d、1 のはず", got.ReplyCount)
	}
	// 次の返信は、番号を飛ばさない。
	next, _ := thrReply(t, svc, w, w.b, parent.ID, "次の返信")
	if next.Message.Seq != 3 || next.Change != 2 {
		t.Errorf("次の返信 = seq %d・Change %d、3・2 のはず", next.Message.Seq, next.Change)
	}
	// 別の人が、同じ合言葉・同じ本文を送っても、別の送信（合言葉は書いた人ごと）。
	other, err := svc.Reply(ctx, w.b, w.wsID, w.convID, parent.ID, "同じ返信", key)
	if err != nil || other.Replayed || other.Message.ID == first.Message.ID || other.Message.UserID != w.b {
		t.Errorf("別の人の同じ合言葉 = %+v, %v", other, err)
	}
	// 同じ送信を別の人の合言葉と取り違えない：a が b の送信を返してもらうことはない。
	if got := thrGet(t, svc, w, w.b, parent.ID); got.ReplyCount != 3 {
		t.Errorf("ReplyCount = %d、3 のはず", got.ReplyCount)
	}
}

// 最初に送ったときの本文と比べる（Q-98）：返信を直したあとでも、最初の本文での 2 回目は同じ送信。
func TestThreadReplayAfterEdit(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	first, key := thrReply(t, svc, w, w.a, parent.ID, "最初の文")
	edEdit(t, svc, w.edWorld, w.a, first.Message.ID, "直した文", 0)
	before := thrSnapOf(t, pool, w.convID)

	again, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "最初の文", key)
	if err != nil || !again.Replayed || again.Message.ID != first.Message.ID || again.Message.Body != "直した文" {
		t.Errorf("最初の本文での 2 回目 = %+v, %v（前の返信を返す）", again, err)
	}
	_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "直した文", key)
	thrWantErr(t, "今の本文での 2 回目", err, ErrClientKeyMismatch)
	thrWantSnap(t, pool, "2 回目のあと", w.convID, before)
}

// =====================================================================
// DB の決まり（Q-115）：Service を通さず SQL で入れても、返信への返信は断られる
// =====================================================================

func TestThreadDBRejectsReplyToReply(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	reply, _ := thrReply(t, svc, w, w.a, parent.ID, "返信")
	foreign, err := svc.Send(ctx, w.a, w.wsID, w.other, "ほかの会話の本流", tKey())
	if err != nil {
		t.Fatal(err)
	}
	next := tLastSeq(t, pool, w.convID) + 100 // 通し番号は重ならない値を自分で選ぶ

	insert := func(seqOffset int64, convID int64, parentID any) error {
		_, err := pool.Exec(ctx, `
			INSERT INTO messages (conversation_id, seq, user_id, parent_id, body, mentions_channel, client_key, sent_body_sha256, change_seq)
			VALUES ($1, $2, $3, $4, '直接入れた', false, $5, decode(repeat('00', 32), 'hex'), 0)`,
			convID, next+seqOffset, w.a, parentID, tKey())
		return err
	}
	wantFK := func(label string, err error) {
		t.Helper()
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23503" {
			t.Errorf("%s: err = %v、外部キーの違反（23503）のはず", label, err)
		}
	}
	before := thrSnapOf(t, pool, w.convID)

	// 返信を親にした行：断られる。
	wantFK("返信への返信", insert(1, w.convID, reply.Message.ID))
	// ほかの会話の本流のメッセージを親にした行：断られる（親は同じ会話の本流だけ）。
	wantFK("ほかの会話の親", insert(2, w.convID, foreign.Message.ID))
	// ない番号を親にした行：断られる。
	wantFK("ない番号の親", insert(3, w.convID, thrBigID))
	thrWantSnap(t, pool, "断られたあと", w.convID, before)

	// 対照：同じ会話の本流のメッセージを親にした行は入る（この SQL 自体が正しいことの確かめ）。
	if err := insert(4, w.convID, parent.ID); err != nil {
		t.Fatalf("本流を親にした行が入りません（SQL の側の誤り？）: %v", err)
	}
	if got := thrGet(t, svc, w, w.b, parent.ID); got.ReplyCount != 2 {
		t.Errorf("直接入れた返信も数に入るはず: ReplyCount = %d", got.ReplyCount)
	}
	// 自動で決まる列は、書き込めない。
	if _, err := pool.Exec(ctx, `UPDATE messages SET is_root = false WHERE id = $1`, parent.ID); err == nil {
		t.Error("is_root を書き換えられてしまった（自動で決まる列）")
	}
	// 書き換えでも、返信を親にはできない（本流のメッセージに、返信を指す parent_id を入れる更新）。
	victim, _ := edSend(t, svc, w.edWorld, w.a, "あとから返信にされかけるもの")
	if _, err := pool.Exec(ctx, `UPDATE messages SET parent_id = $2 WHERE id = $1`, victim.ID, reply.Message.ID); err == nil {
		t.Error("本流のメッセージの parent_id を、返信を指すように書き換えられてしまった")
	}
}

// =====================================================================
// 入っていない人・削除されたチャンネル
// =====================================================================

func TestThreadAccess(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	chSvc := channel.NewService(pool)

	for _, public := range []bool{true, false} {
		name := "プライベート"
		if public {
			name = "パブリック"
		}
		t.Run(name, func(t *testing.T) {
			w := thrNewWorld(t, ws, pool)
			conv := w.convID
			if public {
				conv = pubNewChannel(t, pool, w.wsID)
				for _, u := range []int64{w.ownerID, w.a} {
					tJoinConversation(t, pool, conv, u)
				}
				w.convID = conv
			}
			parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
			thrReply(t, svc, w, w.a, parent.ID, "返信")
			member := pubNewMember(t, pool, w.wsID) // ワークスペースには入っているが、この会話には入っていない
			outsider := tNewUser(t, pool)           // ワークスペースにも入っていない
			before := thrSnapOf(t, pool, conv)

			readAll := func(label string, user int64, wantErr error) {
				t.Helper()
				ps := map[string]func() (ThreadPage, error){
					"Thread":       func() (ThreadPage, error) { return svc.Thread(ctx, user, w.wsID, conv, parent.ID) },
					"ThreadBefore": func() (ThreadPage, error) { return svc.ThreadBefore(ctx, user, w.wsID, conv, parent.ID, 1<<40) },
					"ThreadAfter":  func() (ThreadPage, error) { return svc.ThreadAfter(ctx, user, w.wsID, conv, parent.ID, 0) },
				}
				for fn, read := range ps {
					page, err := read()
					if wantErr != nil {
						thrWantErr(t, label+" の "+fn, err, wantErr)
						continue
					}
					if err != nil || page.Parent.ID != parent.ID || len(page.Messages) != 1 {
						t.Errorf("%s の %s = %+v, %v（読める）", label, fn, page, err)
					}
				}
			}
			if public {
				readAll("入っていないメンバー", member, nil) // 読める
				_, err := svc.Reply(ctx, member, w.wsID, conv, parent.ID, "入れてください", tKey())
				thrWantErr(t, "入っていないパブリックへの返信", err, ErrNotJoined)
				// 入っていないパブリック：返信先がなくても、先に会話の断り。
				_, err = svc.Reply(ctx, member, w.wsID, conv, thrBigID, "入れてください", tKey())
				thrWantErr(t, "入っていないパブリック・返信先がない", err, ErrNotJoined)
			} else {
				readAll("入っていないメンバー", member, ErrNotFound)
				_, err := svc.Reply(ctx, member, w.wsID, conv, parent.ID, "入れてください", tKey())
				thrWantErr(t, "入っていないプライベートへの返信", err, ErrNotFound)
			}
			readAll("ワークスペース外の人", outsider, ErrNotFound)
			_, err := svc.Reply(ctx, outsider, w.wsID, conv, parent.ID, "x", tKey())
			thrWantErr(t, "ワークスペース外の人の返信", err, ErrNotFound)
			// 別のワークスペースの番号で呼んでも、見つからない。
			w2 := thrNewWorld(t, ws, pool)
			_, err = svc.Thread(ctx, w.a, w2.wsID, conv, parent.ID)
			thrWantErr(t, "ワークスペースの番号違い", err, ErrNotFound)
			thrWantSnap(t, pool, "断られたあと", conv, before)

			// 入っている人は、同じように読める・書ける。
			if _, err := svc.Reply(ctx, w.a, w.wsID, conv, parent.ID, "入っている人の返信", tKey()); err != nil {
				t.Errorf("入っている人の返信: %v", err)
			}
			// 参加すると書ける（パブリック）。
			if public {
				tJoinConversation(t, pool, conv, member)
				if _, err := svc.Reply(ctx, member, w.wsID, conv, parent.ID, "入りました", tKey()); err != nil {
					t.Errorf("参加後の返信: %v", err)
				}
			}
		})
	}

	t.Run("削除されたチャンネル", func(t *testing.T) {
		w := thrNewWorld(t, ws, pool)
		parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
		thrReply(t, svc, w, w.a, parent.ID, "返信")
		if _, err := chSvc.Delete(ctx, w.ownerID, w.wsID, w.convID); err != nil {
			t.Fatal(err)
		}
		_, err := svc.Thread(ctx, w.a, w.wsID, w.convID, parent.ID)
		thrWantErr(t, "Thread", err, ErrDeleted)
		_, err = svc.ThreadBefore(ctx, w.a, w.wsID, w.convID, parent.ID, 10)
		thrWantErr(t, "ThreadBefore", err, ErrDeleted)
		_, err = svc.ThreadAfter(ctx, w.a, w.wsID, w.convID, parent.ID, 0)
		thrWantErr(t, "ThreadAfter", err, ErrDeleted)
		_, err = svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "もう書けない", tKey())
		thrWantErr(t, "Reply", err, ErrDeleted)
	})
}

// =====================================================================
// 同時（C-08・DB 設計書 5「返信と親の削除が同時」）
// =====================================================================

// thrRace は、全部の関数を同じ合図で一斉に動かし、全部終わるまで待つ。
func thrRace(fns ...func()) {
	var wg sync.WaitGroup
	start := make(chan struct{})
	for _, fn := range fns {
		wg.Add(1)
		go func(f func()) {
			defer wg.Done()
			<-start
			f()
		}(fn)
	}
	close(start)
	wg.Wait()
}

// thrStep は、順番を決めて動かす 1 つの操作。
// lockQuery は、その操作が会話の行の鍵を待つとき、DB の「今待っているもの」の一覧に出る文の始まり（LIKE の書き方）。
type thrStep struct {
	name      string
	lockQuery string
	run       func()
}

const (
	// 返信の送信が、会話の行の鍵を取る文（通し番号を進める UPDATE。service.go の send）。
	thrReplyLockQuery = "UPDATE conversations SET last_seq%"
	// 削除が、会話の行の鍵を取る文（変わった回数を進める UPDATE。edit.go の lockTarget）。
	thrDeleteLockQuery = "UPDATE conversations SET last_change%"
)

// thrPidWaitsOn は、つなぎ pid が、いま pattern に合う文を流しているか（その step が、会話の行の鍵を取る文で待っているか）。
// 鍵を持つ tx からたどった全部で数えると、前の step の文に当たって、別の鍵で待つ step を見逃すため、pid 1 つで見る。
func thrPidWaitsOn(t *testing.T, pool *pgxpool.Pool, pid int, pattern string) bool {
	t.Helper()
	return tCount(t, pool, `SELECT count(*) FROM pg_stat_activity WHERE pid = $1 AND ($2 = '' OR query LIKE $2)`, pid, pattern) > 0
}

// thrOrdered は、同時の動きを「どちらが先か」を決めて動かす（運に任せない）：
//  1. テスト自身が、会話の行に鍵をかけて持つ（返信も削除も、最初に取る鍵）。鍵を持つ tx は lockorder.Holder。
//  2. steps を上から順に 1 つずつ始め、そのたびに、その操作が会話の行の鍵を待って止まったことを
//     pg_blocking_pids で確かめてから、次を始める（見えなければ落とす。待たずに終わっても落とす）。
//  3. 鍵を放す（確定）。始めた順に 1 つずつ決まるのは、lockorder の決まり（待つ操作は 2 つまで・2 つ目は 1 つ目に
//     止められている など）を満たすときだけ（本体は internal/lockorder。L-85）。外れたら落とす。
//  4. 全部の操作が終わるのを待つ。
//
// 返信も削除も会話の行の鍵を取る作りになっていないと、2 で待ちが見えず（または待たずに終わって）落ちる。
func thrOrdered(t *testing.T, pool *pgxpool.Pool, convID int64, steps ...thrStep) {
	t.Helper()
	ctx := context.Background()
	h, err := lockorder.Open(ctx, pool.Config().ConnString(), pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.Close(context.Background()) })
	dones := make([]<-chan struct{}, 0, len(steps))
	// fail は、鍵を持つ tx を戻して、始めた操作が返るのを待ってから落とす（操作を残さない。L-85）。
	fail := func(format string, args ...any) {
		t.Helper()
		h.Close(context.Background())
		// 見切りは、落とすこの時から数える（関数の初めから数えると、もう切れていて、待たずに落ちるため）。
		lockorder.Drain(testwait.Context(t).Done(), dones...) // 見切り（合否ではない）まで
		t.Fatalf(format, args...)
	}
	if _, err := h.Tx.Exec(ctx, `SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE`, convID); err != nil {
		fail("鍵をかけられません: %v", err)
	}

	for _, s := range steps {
		if err := h.CanStart(); err != nil {
			fail("%s: %v", s.name, err)
		}
		done := make(chan struct{})
		dones = append(dones, done)
		go func(run func()) {
			defer close(done)
			run()
		}(s.run)

		seen := false
		stepCtx := testwait.Context(t)           // 見切り（合否ではない）。step ごとに数える
		until := time.Now().Add(testwait.GiveUp) // 見切り（合否ではない）
		for {
			select {
			case <-done:
				fail("%s が、鍵を待たずに終わった", s.name)
			default:
			}
			if !seen {
				// lockorder の決まり (c)(d)：見えた待ちが、この操作のつなぎ 1 つで、2 つ目なら 1 つ目に止められているか。
				if seen, err = h.Seen(stepCtx); err != nil {
					if stepCtx.Err() != nil {
						// 見る問い合わせが、step の見切りで打ち切られた（下の見切りと同じ意味。文をそろえる）。
						fail("%s が、会話の行の鍵を待つ状態にならなかった（%v）", s.name, err)
					}
					fail("%s: %v", s.name, err)
				}
			}
			// この step のつなぎが待っている文が、会話の行の鍵を取る文か（別の鍵で待っているのではないか）も見る。
			if seen && thrPidWaitsOn(t, pool, h.Last(), s.lockQuery) {
				break
			}
			if time.Now().After(until) {
				fail("%s が、会話の行の鍵を待つ状態にならなかった", s.name)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	if err := h.Commit(ctx); err != nil {
		fail("鍵を持つ tx を確定できません: %v", err)
	}
	for i, done := range dones {
		select {
		case <-done:
		case <-testwait.After(): // 見切り（合否ではない）
			// 残りの操作も、返るのを待ってから落とす（fail。返った操作の口は閉じているので、待たずに過ぎる）。
			fail("%s が、鍵を放したあとも終わらない", steps[i].name)
		}
	}
}

// 返信の送信と、親の削除が同時：順番を 2 通りとも決めて動かす。どの順でも、「返信が入ったのに親が本流から消えている」も、
// 「返信 0 件の消えた親に返信が入る」も起きない（DB 設計書「返信と親の削除が同時」）。
//   - 削除が先・返信 0 件の親：返信は ErrParentDeleted で断られる。
//   - 返信が先：返信は入り、親は「削除されました」の形で、返信 1 件つきで本流に残る。
//   - 削除が先でも、消されていない返信が残っている親：返信はそのまま入る（D-02）。
//
// 鍵を外すと：会話の行の鍵がない作りだと、thrOrdered の待ちの確かめで落ちる。返信が鍵のあとに親を読まない作り
// （鍵の手前で親を読む）だと、「削除が先・返信 0 件」で返信が入ってしまい、ErrParentDeleted の確かめで落ちる。
func TestThreadOrderedReplyAndDeleteParent(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	base := thrNewWorld(t, ws, pool)
	for _, c := range []struct {
		name        string
		deleteFirst bool
		prior       bool // 返信が先に 1 件ある（親を消しても、返信は残るので、新しい返信は必ず入る）
	}{
		{"削除が先・返信 0 件", true, false},
		{"返信が先・返信 0 件", false, false},
		{"削除が先・返信が残っている", true, true},
		{"返信が先・返信が残っている", false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := thrFresh(t, pool, base)
			parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
			wantCount := 0
			if c.prior {
				thrReply(t, svc, w, w.a, parent.ID, "先にあった返信")
				wantCount = 1
			}
			before := thrSnapOf(t, pool, w.convID)

			var sent Sent
			var rerr, derr error
			var del Deleted
			reply := thrStep{"返信の送信", thrReplyLockQuery, func() {
				sent, rerr = svc.Reply(ctx, w.b, w.wsID, w.convID, parent.ID, "同時の返信", tKey())
			}}
			remove := thrStep{"親の削除", thrDeleteLockQuery, func() {
				del, derr = svc.Delete(ctx, w.ownerID, w.wsID, w.convID, parent.ID)
			}}
			if c.deleteFirst {
				thrOrdered(t, pool, w.convID, remove, reply)
			} else {
				thrOrdered(t, pool, w.convID, reply, remove)
			}
			if derr != nil || !del.Changed {
				t.Fatalf("親の削除 = %+v, %v", del, derr)
			}
			page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
			if err != nil {
				t.Fatal(err)
			}
			shown, inMain := thrFind(page.Messages, parent.ID)
			tp, err := svc.Thread(ctx, w.b, w.wsID, w.convID, parent.ID)
			if err != nil {
				t.Fatalf("Thread: %v", err)
			}
			if !tp.Parent.Deleted {
				t.Errorf("親が消されていない: %+v", tp.Parent)
			}
			after := thrSnapOf(t, pool, w.convID)

			if c.deleteFirst && !c.prior {
				// 削除が先に決まった：返信 0 件の消えた親。本流に出ず、返信も入っていない。
				if !errors.Is(rerr, ErrParentDeleted) {
					t.Fatalf("返信 = %+v, %v（ErrParentDeleted のはず）", sent, rerr)
				}
				if inMain || len(tp.Messages) != 0 || tp.Parent.ReplyCount != 0 {
					t.Errorf("断られたのに、親が本流にある・返信がある: %+v, %+v", shown, tp.Messages)
				}
				if after.LastChange != before.LastChange+1 || after.Rows != before.Rows || after.LastSeq != before.LastSeq {
					t.Errorf("断られたあとの写し = %+v → %+v（削除の 1 回だけ進む）", before, after)
				}
				return
			}
			// 返信が入る順：親は本流に「削除されました」で残り、返信は入っている。
			if rerr != nil || sent.Replayed || sent.Message.ParentID != parent.ID {
				t.Fatalf("返信 = %+v, %v（入るはず）", sent, rerr)
			}
			wantCount++
			if !inMain || !shown.Deleted || shown.ReplyCount != wantCount {
				t.Errorf("返信が入ったのに、親が本流にない・数が合わない: %+v, %v（数 %d のはず）", shown, inMain, wantCount)
			}
			if _, ok := thrFind(tp.Messages, sent.Message.ID); !ok || tp.Parent.ReplyCount != wantCount {
				t.Errorf("入った返信がスレッドに出ない: %+v", tp.Messages)
			}
			if after.LastChange != before.LastChange+2 || after.Rows != before.Rows+1 || after.LastSeq != before.LastSeq+1 {
				t.Errorf("写し = %+v → %+v（返信と削除で last_change は 2 進み、行と通し番号は 1 増える）", before, after)
			}
			if r := edGetRow(t, pool, parent.ID); r.ChangeSeq != after.LastChange {
				t.Errorf("親の change_seq = %d、最後の変化 %d のはず", r.ChangeSeq, after.LastChange)
			}
		})
	}
}

// 最後の返信の削除と、新しい返信が同時（親は消されて、返信が 1 件だけ残っている）：順番を 2 通りとも決めて動かす。
//   - 返信の削除が先：親は返信 0 件の消えた親になり、新しい返信は ErrParentDeleted で断られる。
//   - 新しい返信が先：返信は入り、そのあと古い返信が消えて、親は新しい返信 1 件つきで本流に残る。
//
// 鍵を外すと：返信の削除が会話の行の鍵を取らない作りだと、「削除が先」でも返信が先に鍵を取って入ってしまい
// （ErrParentDeleted の確かめで落ち）、待ちの確かめでも落ちる。返信が鍵のあとに「消されていない返信が残っているか」を
// 読まない作りだと、「削除が先」で返信が入ってしまう。
func TestThreadOrderedReplyAndDeleteLastReply(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	base := thrNewWorld(t, ws, pool)
	for _, c := range []struct {
		name        string
		deleteFirst bool
	}{
		{"最後の返信の削除が先", true},
		{"新しい返信が先", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := thrFresh(t, pool, base)
			parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
			old, _ := thrReply(t, svc, w, w.a, parent.ID, "残っている最後の返信")
			edDelete(t, svc, w.edWorld, w.a, parent.ID)
			before := thrSnapOf(t, pool, w.convID)

			var sent Sent
			var rerr, derr error
			var del Deleted
			reply := thrStep{"返信の送信", thrReplyLockQuery, func() {
				sent, rerr = svc.Reply(ctx, w.b, w.wsID, w.convID, parent.ID, "同時の返信", tKey())
			}}
			remove := thrStep{"最後の返信の削除", thrDeleteLockQuery, func() {
				del, derr = svc.Delete(ctx, w.ownerID, w.wsID, w.convID, old.Message.ID)
			}}
			if c.deleteFirst {
				thrOrdered(t, pool, w.convID, remove, reply)
			} else {
				thrOrdered(t, pool, w.convID, reply, remove)
			}
			if derr != nil || !del.Changed {
				t.Fatalf("最後の返信の削除 = %+v, %v", del, derr)
			}
			page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
			if err != nil {
				t.Fatal(err)
			}
			shown, inMain := thrFind(page.Messages, parent.ID)
			tp, err := svc.Thread(ctx, w.b, w.wsID, w.convID, parent.ID)
			if err != nil {
				t.Fatal(err)
			}
			after := thrSnapOf(t, pool, w.convID)
			if c.deleteFirst {
				// 削除が先に決まった：親は消え、返信は 1 件も入っていない。
				if !errors.Is(rerr, ErrParentDeleted) {
					t.Fatalf("返信 = %+v, %v（ErrParentDeleted のはず）", sent, rerr)
				}
				if inMain || len(tp.Messages) != 0 || tp.Parent.ReplyCount != 0 {
					t.Errorf("断られたのに、親が本流にある・返信がある: %+v, %v / %+v", shown, inMain, tp.Messages)
				}
				if after.LastChange != before.LastChange+1 || after.Rows != before.Rows || after.LastSeq != before.LastSeq {
					t.Errorf("写し = %+v → %+v", before, after)
				}
				return
			}
			// 返信が先に入った：親は返信 1 件（新しいほう）つきで本流に残る。
			if rerr != nil || sent.Replayed {
				t.Fatalf("返信 = %+v, %v（入るはず）", sent, rerr)
			}
			if !inMain || !shown.Deleted || shown.ReplyCount != 1 || len(tp.Messages) != 1 || tp.Messages[0].ID != sent.Message.ID {
				t.Errorf("返信が入ったのに、親が消えている・数が合わない: %+v, %v / %+v", shown, inMain, tp.Messages)
			}
			if after.LastChange != before.LastChange+2 || after.Rows != before.Rows+1 || after.LastSeq != before.LastSeq+1 {
				t.Errorf("写し = %+v → %+v", before, after)
			}
		})
	}
}

// 20 人（a と b の交互）が同時に 1 つの親へ返信する：全部入り、数・通し番号・last_change がずれない。
func TestThreadRaceManyRepliers(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	before := thrSnapOf(t, pool, w.convID)

	const n = 20
	sents := make([]Sent, n)
	errs := make([]error, n)
	fns := make([]func(), n)
	for i := 0; i < n; i++ {
		i := i
		user := w.a
		if i%2 == 1 {
			user = w.b
		}
		fns[i] = func() {
			sents[i], errs[i] = svc.Reply(ctx, user, w.wsID, w.convID, parent.ID, "同時の返信 "+strconv.Itoa(i), tKey())
		}
	}
	thrRace(fns...)

	seqs, changes := map[int64]bool{}, map[int64]bool{}
	for i := 0; i < n; i++ {
		if errs[i] != nil || sents[i].Replayed {
			t.Fatalf("%d 番目の返信 = %+v, %v", i, sents[i], errs[i])
		}
		seqs[sents[i].Message.Seq] = true
		changes[sents[i].Change] = true
	}
	for k := int64(1); k <= n; k++ {
		if !seqs[before.LastSeq+k] {
			t.Errorf("通し番号 %d が使われていない（重なり・飛ばし）", before.LastSeq+k)
		}
		if !changes[before.LastChange+k] {
			t.Errorf("Change %d が配られていない（重なり・飛ばし）", before.LastChange+k)
		}
	}
	thrWantSnap(t, pool, "同時の返信のあと", w.convID, thrSnap{before.Rows + n, before.LastSeq + n, before.LastChange + n})
	got := thrGet(t, svc, w, w.b, parent.ID)
	if got.ReplyCount != n {
		t.Errorf("ReplyCount = %d、ほしいのは %d", got.ReplyCount, n)
	}
	if r := edGetRow(t, pool, parent.ID); r.ChangeSeq != before.LastChange+n {
		t.Errorf("親の change_seq = %d、ほしいのは %d", r.ChangeSeq, before.LastChange+n)
	}
	tp, err := svc.Thread(ctx, w.a, w.wsID, w.convID, parent.ID)
	if err != nil || len(tp.Messages) != n {
		t.Fatalf("Thread = %d 件, %v", len(tp.Messages), err)
	}
	// 最後の返信の時刻は、返信のうち一番新しい書いた時刻。
	latest := tp.Messages[0].CreatedAt
	for _, m := range tp.Messages {
		if m.CreatedAt.After(latest) {
			latest = m.CreatedAt
		}
	}
	thrWantTime(t, "LastReplyAt", got.LastReplyAt, &latest)
}

// 返信の追加と削除が混ざって同時：最後に、数・時刻・番号が、残った返信と合う。
func TestThreadRaceRepliesAndDeletes(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	var old []Message
	for i := 0; i < 10; i++ {
		r, _ := thrReply(t, svc, w, w.a, parent.ID, "先の返信 "+strconv.Itoa(i))
		old = append(old, r.Message)
	}
	before := thrSnapOf(t, pool, w.convID)

	const n = 5
	errs := make([]error, 2*n)
	fns := make([]func(), 0, 2*n)
	for i := 0; i < n; i++ {
		i := i
		fns = append(fns,
			func() {
				_, errs[i] = svc.Reply(ctx, w.b, w.wsID, w.convID, parent.ID, "新しい返信 "+strconv.Itoa(i), tKey())
			},
			func() { _, errs[n+i] = svc.Delete(ctx, w.ownerID, w.wsID, w.convID, old[i].ID) },
		)
	}
	thrRace(fns...)
	for i, err := range errs {
		if err != nil {
			t.Fatalf("%d 番目の操作 = %v", i, err)
		}
	}
	// 10 件 + 5 件 − 5 件 = 10 件。変化は 10 回（返信 5・削除 5）。
	thrWantSnap(t, pool, "同時のあと", w.convID, thrSnap{before.Rows + n, before.LastSeq + n, before.LastChange + 2*n})
	tp, err := svc.Thread(ctx, w.a, w.wsID, w.convID, parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tp.Parent.ReplyCount != 10 || len(tp.Messages) != 10 {
		t.Errorf("ReplyCount = %d・返信 %d 件、10 のはず", tp.Parent.ReplyCount, len(tp.Messages))
	}
	latest := tp.Messages[0].CreatedAt
	for _, m := range tp.Messages {
		if m.CreatedAt.After(latest) {
			latest = m.CreatedAt
		}
	}
	thrWantTime(t, "LastReplyAt", tp.Parent.LastReplyAt, &latest)
	if r := edGetRow(t, pool, parent.ID); r.ChangeSeq != before.LastChange+2*n {
		t.Errorf("親の change_seq = %d、ほしいのは %d（最後の変化の番号）", r.ChangeSeq, before.LastChange+2*n)
	}
}

// 同じ合言葉の返信が同時に何回も届く：1 つだけ入り、数も 1 回だけ増える。全員が同じ返信を受け取る。
func TestThreadRaceSameKey(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	base := thrNewWorld(t, ws, pool)
	for round := 0; round < 10; round++ {
		w := thrFresh(t, pool, base)
		parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
		before := thrSnapOf(t, pool, w.convID)
		key := tKey()

		const n = 4
		sents := make([]Sent, n)
		errs := make([]error, n)
		fns := make([]func(), n)
		for i := 0; i < n; i++ {
			i := i
			fns[i] = func() { sents[i], errs[i] = svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "同じ返信", key) }
		}
		thrRace(fns...)
		fresh := 0
		for i := 0; i < n; i++ {
			if errs[i] != nil {
				t.Fatalf("%d 回目の %d 番目: %v", round, i, errs[i])
			}
			if !sents[i].Replayed {
				fresh++
			}
			if sents[i].Message.ID != sents[0].Message.ID {
				t.Errorf("%d 回目: 返信の番号が違う: %d と %d", round, sents[i].Message.ID, sents[0].Message.ID)
			}
		}
		if fresh != 1 {
			t.Errorf("%d 回目: 新しく入った送信が %d 回（1 回のはず）", round, fresh)
		}
		thrWantSnap(t, pool, "同じ合言葉の同時送信のあと", w.convID, thrSnap{before.Rows + 1, before.LastSeq + 1, before.LastChange + 1})
		if got := thrGet(t, svc, w, w.a, parent.ID); got.ReplyCount != 1 {
			t.Errorf("%d 回目: ReplyCount = %d、1 のはず", round, got.ReplyCount)
		}
	}
}
