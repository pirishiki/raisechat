package message

import (
	"context"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/testwait"

	"github.com/jackc/pgx/v5/pgxpool"
)

// かたまり 10（絵文字リアクション）の Service のテスト。根拠は設計書だけ：
//   機能定義書 F-17・F-13「削除のあと」「もうないものへの操作」・2.1 の message_changed、
//   DB 設計書の reactions と「5. 同時に起きたときの決まり」、要件定義書 Q-139〜Q-151。
// 作った側のプログラム（reaction.go）の本体は読まずに書いている（名前と型だけ使う）。
//
// 道具は、既存のテストのものをそのまま使う：edOpen・edNewWorld・edSend・edEdit・edDelete・edGetRow・edLastChange（edit_scene_test.go）、
// tNewUser・tJoinWorkspace・tJoinConversation・tKey・tCount（service_test.go）、pubNewMember（public_test.go）。
// このファイルで足す名前は、ほかと重ならないよう rx で始める。
//
// 場面の番号（S1〜S21）は、テストの依頼で決めた番号。
//   S1  付けると人数 1・mine・users                         … TestReactionAddMineAndUsers
//   S2  2 人目・users は付けた順                             … TestReactionSecondUserOrder
//   S3  取り消す・0 人は並びから消える                        … TestReactionRemove
//   S4  同じ人が 2 回付ける                                  … TestReactionAddTwiceChangesNothing
//   S5  付けていないものを取り消す                           … TestReactionRemoveNotMineChangesNothing
//   S6  change_seq = last_change・changed_after              … TestReactionChangeNumbers
//   S7  編集中の版で保存できる（Q-123）                      … TestReactionDoesNotBreakEditBase
//   S8  20 種類の上限                                        … TestReactionKindLimit
//   S9  21 種類目の同時                                      … TestReactionKindLimitRace
//   S10 一覧にない文字                                       … TestReactionBadEmoji
//   S11 入っていないパブリック                               … TestReactionPublicNotJoined
//   S12 入っていないプライベート・ほかの WS・ない番号         … TestReactionNotFound
//   S13 消されたメッセージ                                   … TestReactionOnDeletedMessage
//   S14 メッセージを消すとリアクションも消える               … TestReactionDeleteMessageClears
//   S15 チャンネルを削除すると消える                         … TestReactionChannelDeleteClears
//   S16 やめた・キックされた人の分                           … TestReactionLeftAndKicked
//   S17 返信・DM                                             … TestReactionOnReplyAndDM
//   S18 11 人                                                … TestReactionUsersLimit
//   S19 並び                                                 … TestReactionOrderByFirstAdded
//   S20 読み方の全部                                         … TestReactionAllReadPaths
//   S21 削除と付けるが同時                                   … TestReactionRaceWithDelete

// --- 道具 ---

// rxEmo は、i 番目の（顔の）絵文字。0x1F600〜 は、どれも一覧にある絵文字。
func rxEmo(i int) string { return string(rune(0x1F600 + i)) }

const rxThumbs = "\U0001F44D" // 👍

// rxUser は、ワークスペースにも会話にも入っているメンバーを 1 人足す。
func rxUser(t *testing.T, pool *pgxpool.Pool, w edWorld) int64 {
	t.Helper()
	u := tNewUser(t, pool)
	tJoinWorkspace(t, pool, w.wsID, u)
	tJoinConversation(t, pool, w.convID, u)
	return u
}

func rxAdd(t *testing.T, svc *Service, w edWorld, user, msgID int64, emoji string) Reacted {
	t.Helper()
	got, err := svc.AddReaction(context.Background(), user, w.wsID, w.convID, msgID, emoji)
	if err != nil {
		t.Fatalf("付けられません（%q）: %v", emoji, err)
	}
	return got
}

func rxRemove(t *testing.T, svc *Service, w edWorld, user, msgID int64, emoji string) Reacted {
	t.Helper()
	got, err := svc.RemoveReaction(context.Background(), user, w.wsID, w.convID, msgID, emoji)
	if err != nil {
		t.Fatalf("取り消せません（%q）: %v", emoji, err)
	}
	return got
}

// rxView は、viewer が 1 つ読んだときのリアクション。
func rxView(t *testing.T, svc *Service, w edWorld, viewer, msgID int64) []Reaction {
	t.Helper()
	m, err := svc.Get(context.Background(), viewer, w.wsID, w.convID, msgID)
	if err != nil {
		t.Fatalf("Get できません: %v", err)
	}
	return m.Reactions
}

// rxRows は、そのメッセージの reactions の行の数。
func rxRows(t *testing.T, pool *pgxpool.Pool, msgID int64) int {
	t.Helper()
	return tCount(t, pool, `SELECT count(*) FROM reactions WHERE message_id = $1`, msgID)
}

func rxUserIDs(r Reaction) []int64 {
	var ids []int64
	for _, u := range r.Users {
		ids = append(ids, u.ID)
	}
	return ids
}

func rxWantUsers(t *testing.T, label string, r Reaction, want ...int64) {
	t.Helper()
	got := rxUserIDs(r)
	if len(got) != len(want) {
		t.Errorf("%s: users = %v、ほしいのは %v", label, got, want)
		return
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("%s: users = %v、ほしいのは %v（付けた順）", label, got, want)
			return
		}
	}
}

func rxWantEmojis(t *testing.T, label string, got []Reaction, want ...string) {
	t.Helper()
	var have []string
	for _, r := range got {
		have = append(have, r.Emoji)
	}
	if len(have) != len(want) {
		t.Errorf("%s: 絵文字の並び = %q、ほしいのは %q", label, have, want)
		return
	}
	for i := range want {
		if have[i] != want[i] {
			t.Errorf("%s: 絵文字の並び = %q、ほしいのは %q", label, have, want)
			return
		}
	}
}

// rxNewDM は、x と y の DM を作る（2 人とも会話に入れる）。
func rxNewDM(t *testing.T, pool *pgxpool.Pool, w edWorld, x, y int64) edWorld {
	t.Helper()
	lo, hi := x, y
	if lo > hi {
		lo, hi = hi, lo
	}
	var dm int64
	if err := pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', NULL, true, $2, $3) RETURNING id`,
		w.wsID, lo, hi).Scan(&dm); err != nil {
		t.Fatal(err)
	}
	tJoinConversation(t, pool, dm, lo)
	tJoinConversation(t, pool, dm, hi)
	d := w
	d.convID = dm
	return d
}

// --- S1〜S3 ---

// S1：付けると人数 1・mine・users に自分。ほかの人が読むと mine は false。
func TestReactionAddMineAndUsers(t *testing.T) {
	for _, public := range []bool{false, true} {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, public)
		m, _ := edSend(t, svc, w, w.a, "本文")

		got := rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
		if !got.Changed {
			t.Errorf("public=%v: Changed = false、true のはず", public)
		}
		if len(got.Message.Reactions) != 1 {
			t.Fatalf("public=%v: 返事のメッセージのリアクション = %+v", public, got.Message.Reactions)
		}
		r := got.Message.Reactions[0]
		if r.Emoji != rxThumbs || r.Count != 1 || !r.Mine {
			t.Errorf("public=%v: 付けた本人への返事 = %+v、ほしいのは 👍・1・mine", public, r)
		}
		rxWantUsers(t, "付けた本人への返事", r, w.b)
		if r.Users[0].DisplayName == "" {
			t.Errorf("users の表示名が空")
		}

		other := rxView(t, svc, w, w.a, m.ID)
		if len(other) != 1 || other[0].Count != 1 || other[0].Mine {
			t.Errorf("public=%v: ほかの人が読んだとき = %+v、ほしいのは 1・mine=false", public, other)
		}
		rxWantUsers(t, "ほかの人が読んだとき", other[0], w.b)
	}
}

// S2：付いている絵文字に 2 人目が付ける → 人数 2、users は付けた順。
func TestReactionSecondUserOrder(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	got := rxAdd(t, svc, w, w.a, m.ID, rxThumbs)
	if !got.Changed || len(got.Message.Reactions) != 1 {
		t.Fatalf("2 人目 = %+v", got)
	}
	r := got.Message.Reactions[0]
	if r.Count != 2 || !r.Mine {
		t.Errorf("2 人目への返事 = %+v、ほしいのは 2・mine", r)
	}
	rxWantUsers(t, "2 人目", r, w.b, w.a)
	for _, viewer := range []int64{w.ownerID, w.b} {
		rs := rxView(t, svc, w, viewer, m.ID)
		if len(rs) != 1 || rs[0].Count != 2 {
			t.Fatalf("読んだ結果 = %+v", rs)
		}
		rxWantUsers(t, "読んだ結果", rs[0], w.b, w.a)
		if rs[0].Mine != (viewer == w.b) {
			t.Errorf("viewer %d の mine = %v", viewer, rs[0].Mine)
		}
	}
}

// S3：取り消す → 人数が減り、0 人の絵文字は並びから消える。
func TestReactionRemove(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	rxAdd(t, svc, w, w.a, m.ID, rxThumbs)
	rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	rxAdd(t, svc, w, w.b, m.ID, rxEmo(1))

	got := rxRemove(t, svc, w, w.a, m.ID, rxThumbs)
	if !got.Changed {
		t.Errorf("取り消しの Changed = false")
	}
	if len(got.Message.Reactions) != 2 || got.Message.Reactions[0].Emoji != rxThumbs || got.Message.Reactions[0].Count != 1 || got.Message.Reactions[0].Mine {
		t.Errorf("1 人取り消したあと = %+v", got.Message.Reactions)
	}
	got = rxRemove(t, svc, w, w.b, m.ID, rxThumbs)
	rxWantEmojis(t, "0 人になった絵文字は消える", got.Message.Reactions, rxEmo(1))
	got = rxRemove(t, svc, w, w.b, m.ID, rxEmo(1))
	if len(got.Message.Reactions) != 0 {
		t.Errorf("全部取り消したあと = %+v", got.Message.Reactions)
	}
	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("reactions の行 = %d、0 のはず", n)
	}
}

// --- S4・S5 ---

// S4：同じ人が同じ絵文字を 2 回付ける → 成功・Changed=false・人数 1・last_change も change_seq も進まない。
func TestReactionAddTwiceChangesNothing(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	first := rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	last := edLastChange(t, pool, w.convID)
	row := edGetRow(t, pool, m.ID)

	second := rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	if second.Changed {
		t.Errorf("2 回目の Changed = true")
	}
	if len(second.Message.Reactions) != 1 || second.Message.Reactions[0].Count != 1 || !second.Message.Reactions[0].Mine {
		t.Errorf("2 回目の返事 = %+v、人数 1 のまま・mine のはず", second.Message.Reactions)
	}
	if second.Message.ChangeSeq != first.Message.ChangeSeq {
		t.Errorf("2 回目の返事の change_seq = %d、1 回目は %d", second.Message.ChangeSeq, first.Message.ChangeSeq)
	}
	if got := edLastChange(t, pool, w.convID); got != last {
		t.Errorf("last_change = %d、ほしいのは %d（進めない）", got, last)
	}
	if got := edGetRow(t, pool, m.ID); got != row {
		t.Errorf("メッセージの行 = %+v、ほしいのは %+v", got, row)
	}
	if n := rxRows(t, pool, m.ID); n != 1 {
		t.Errorf("reactions の行 = %d、1 のはず", n)
	}
}

// S5：付けていない絵文字を取り消す → 成功・Changed=false・進まない。ほかの人が付けたものを取り消そうとしても何も起きない。
func TestReactionRemoveNotMineChangesNothing(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	rxAdd(t, svc, w, w.a, m.ID, rxThumbs)
	last := edLastChange(t, pool, w.convID)
	row := edGetRow(t, pool, m.ID)

	// 誰も付けていない絵文字。
	if got := rxRemove(t, svc, w, w.b, m.ID, rxEmo(5)); got.Changed {
		t.Errorf("誰も付けていないものの取り消しが Changed")
	}
	// ほかの人が付けた絵文字。
	got := rxRemove(t, svc, w, w.b, m.ID, rxThumbs)
	if got.Changed {
		t.Errorf("ほかの人が付けたものの取り消しが Changed")
	}
	if len(got.Message.Reactions) != 1 || got.Message.Reactions[0].Count != 1 {
		t.Errorf("ほかの人の分が消えた: %+v", got.Message.Reactions)
	}
	if n := edLastChange(t, pool, w.convID); n != last {
		t.Errorf("last_change = %d、ほしいのは %d", n, last)
	}
	if r := edGetRow(t, pool, m.ID); r != row {
		t.Errorf("メッセージの行 = %+v、ほしいのは %+v", r, row)
	}
	// 一度も何も付いていないメッセージでも同じ。
	m2, _ := edSend(t, svc, w, w.a, "何も付いていない")
	if got := rxRemove(t, svc, w, w.b, m2.ID, rxThumbs); got.Changed || len(got.Message.Reactions) != 0 {
		t.Errorf("何も付いていないメッセージの取り消し = %+v", got)
	}
	if n := edLastChange(t, pool, w.convID); n != last {
		t.Errorf("last_change = %d、ほしいのは %d", n, last)
	}
}

// --- S6・S7 ---

// S6：変わったとき、メッセージの change_seq = 返ってきた Change = 会話の新しい last_change。changed_after にリアクションつきで出る。
func TestReactionChangeNumbers(t *testing.T) {
	for _, public := range []bool{false, true} {
		svc, ws, pool := edOpen(t)
		ctx := context.Background()
		w := edNewWorld(t, ws, pool, public)
		m, _ := edSend(t, svc, w, w.a, "本文")
		other, _ := edSend(t, svc, w, w.a, "ほかのメッセージ")

		got := rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
		if got.Change != 1 || got.Message.ChangeSeq != 1 || edLastChange(t, pool, w.convID) != 1 {
			t.Errorf("付けた：Change = %d・change_seq = %d・last_change = %d、どれも 1 のはず", got.Change, got.Message.ChangeSeq, edLastChange(t, pool, w.convID))
		}
		if r := edGetRow(t, pool, m.ID); r.ChangeSeq != 1 {
			t.Errorf("DB の change_seq = %d", r.ChangeSeq)
		}
		if r := edGetRow(t, pool, other.ID); r.ChangeSeq != 0 {
			t.Errorf("ほかのメッセージの change_seq = %d、0 のはず", r.ChangeSeq)
		}
		got = rxRemove(t, svc, w, w.b, m.ID, rxThumbs)
		if got.Change != 2 || got.Message.ChangeSeq != 2 || edLastChange(t, pool, w.convID) != 2 {
			t.Errorf("取り消した：Change = %d・change_seq = %d・last_change = %d、どれも 2 のはず", got.Change, got.Message.ChangeSeq, edLastChange(t, pool, w.convID))
		}
		// 編集・削除と番号を共有する（1 つの数）。
		e := edEdit(t, svc, w, w.a, other.ID, "直した", 0)
		if e.Change != 3 {
			t.Errorf("そのあとの編集の Change = %d、3 のはず", e.Change)
		}
		got = rxAdd(t, svc, w, w.a, m.ID, rxEmo(2))
		if got.Change != 4 || got.Message.ChangeSeq != 4 {
			t.Errorf("4 つ目の変化 = %+v", got)
		}

		// changed_after：版 3 から聞くと、リアクションの付いた m が、リアクションつきで返る。
		page, err := svc.Changes(ctx, w.ownerID, w.wsID, w.convID, 3)
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Messages) != 1 || page.Messages[0].ID != m.ID || page.Messages[0].ChangeSeq != 4 {
			t.Fatalf("Changes(3) = %+v", page.Messages)
		}
		rxWantEmojis(t, "Changes のリアクション", page.Messages[0].Reactions, rxEmo(2))
		if page.LastChange != 4 {
			t.Errorf("Changes の LastChange = %d", page.LastChange)
		}
		// 版 0 から聞くと m・other の 2 つ、どちらにもリアクションの項目（空でも非 nil）がある。
		page, err = svc.Changes(ctx, w.ownerID, w.wsID, w.convID, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Messages) != 2 {
			t.Fatalf("Changes(0) = %+v", page.Messages)
		}
		for _, mm := range page.Messages {
			if mm.Reactions == nil {
				t.Errorf("Changes のメッセージ %d の Reactions が nil", mm.ID)
			}
		}
	}
}

// S7（Q-123）：リアクションを付けても、編集中の版（base）で保存した編集が断られない。
func TestReactionDoesNotBreakEditBase(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "元の文")

	// 編集を始めた時点の版は 0。そのあとリアクションが付いても、版 0 で保存できる。
	rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	rxAdd(t, svc, w, w.ownerID, m.ID, rxEmo(1))
	got, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "直した文", 0)
	if err != nil {
		t.Fatalf("リアクションのあとの、版 0 での編集が断られた: %v", err)
	}
	if !got.Changed || got.Message.Body != "直した文" {
		t.Errorf("編集の結果 = %+v", got)
	}
	if len(got.Message.Reactions) != 2 {
		t.Errorf("編集の返事のリアクション = %+v、そのまま付いているはず", got.Message.Reactions)
	}
	// 編集のあとに、また付く・取り消される。それでも、編集した時点の版で保存できる。
	base := got.Message.ChangeSeq
	rxAdd(t, svc, w, w.a, m.ID, rxEmo(3))
	rxRemove(t, svc, w, w.b, m.ID, rxThumbs)
	got, err = svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "もう一度直した文", base)
	if err != nil {
		t.Fatalf("リアクションのあとの、編集した時点の版での編集が断られた: %v", err)
	}
	if !got.Changed {
		t.Errorf("Changed = false")
	}
	if r := edGetRow(t, pool, m.ID); r.Body != "もう一度直した文" {
		t.Errorf("DB の本文 = %q", r.Body)
	}
}

// --- S8・S9 ---

// S8：20 種類付いたメッセージに 21 種類目 → ErrTooManyReactions。もう付いている種類に別の人が足すのはできる。
func TestReactionKindLimit(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	for i := 0; i < 20; i++ {
		rxAdd(t, svc, w, w.a, m.ID, rxEmo(i))
	}
	last := edLastChange(t, pool, w.convID)

	for _, u := range []int64{w.a, w.b} {
		_, err := svc.AddReaction(ctx, u, w.wsID, w.convID, m.ID, rxEmo(20))
		edWantErr(t, "21 種類目", err, ErrTooManyReactions)
	}
	if n := edLastChange(t, pool, w.convID); n != last {
		t.Errorf("断ったのに last_change が進んだ: %d → %d", last, n)
	}
	if n := tCount(t, pool, `SELECT count(DISTINCT emoji) FROM reactions WHERE message_id = $1`, m.ID); n != 20 {
		t.Errorf("種類の数 = %d、20 のはず", n)
	}
	// もう付いている種類に、別の人が足すのはできる。同じ人の 2 回押しも成功（Changed=false）。
	if got := rxAdd(t, svc, w, w.b, m.ID, rxEmo(7)); !got.Changed || got.Message.Reactions[7].Count != 2 {
		t.Errorf("付いている種類への追加 = %+v", got)
	}
	if got := rxAdd(t, svc, w, w.a, m.ID, rxEmo(7)); got.Changed {
		t.Errorf("付いている種類への 2 回押しが Changed")
	}
	// 1 種類を空にすると、新しい種類を付けられる。
	rxRemove(t, svc, w, w.a, m.ID, rxEmo(0))
	if got := rxAdd(t, svc, w, w.b, m.ID, rxEmo(20)); !got.Changed {
		t.Errorf("空きができたあとの 21 種類目が付かない")
	}
	// 上限はメッセージごと。ほかのメッセージには付けられる。
	m2, _ := edSend(t, svc, w, w.a, "別のメッセージ")
	if got := rxAdd(t, svc, w, w.a, m2.ID, rxEmo(21)); !got.Changed {
		t.Errorf("別のメッセージに付かない")
	}
}

// rxGoAdd は、AddReaction を別の goroutine で始め、結果（エラーだけ）を返す口。
func rxGoAdd(svc *Service, w edWorld, user, msgID int64, emoji string) <-chan edOut {
	ch := make(chan edOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		_, err := svc.AddReaction(ctx, user, w.wsID, w.convID, msgID, emoji)
		ch <- edOut{err: err}
	}()
	return ch
}

// S9：19 種類の状態から、2 つの新しい種類を 2 人が同時に付ける → 20 種類で止まり、片方だけが断られる。
// 順番を決めて確かめる：会話の行に鍵をかけた tx を 1 つ置き、1 人目の呼び出しが鍵を待つのを pg_blocking_pids で見てから、
// 2 人目を始め、それも待つのを見てから、鍵を放す。鍵は先に待った順に渡る（internal/lockorder の決まりを満たすときだけ。L-85）ので、
// 先に待ったほうが 20 種類目になり、あとのほうが断られる。
func TestReactionKindLimitRace(t *testing.T) {
	for _, bFirst := range []bool{true, false} {
		name := "後の人が先に付ける"
		if bFirst {
			name = "先の人が先に付ける"
		}
		t.Run(name, func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, false)
			m, _ := edSend(t, svc, w, w.a, "本文")
			for i := 0; i < 19; i++ {
				rxAdd(t, svc, w, w.a, m.ID, rxEmo(i))
			}
			lock, arg := edLockConv(w.convID)
			h := edNewHolder(t, pool, lock, arg)
			doB := func() <-chan edOut { return rxGoAdd(svc, w, w.b, m.ID, rxEmo(19)) }
			doO := func() <-chan edOut { return rxGoAdd(svc, w, w.ownerID, m.ID, rxEmo(20)) }
			var chB, chO <-chan edOut
			if bFirst {
				chB = h.start(t, "1 人目", doB)
				chO = h.start(t, "2 人目", doO)
			} else {
				chO = h.start(t, "1 人目", doO)
				chB = h.start(t, "2 人目", doB)
			}
			h.commit(t)
			rb, ro := edRecv(t, "b", chB), edRecv(t, "owner", chO)
			// 先に鍵を取ったほうだけが入り、あとのほうは 21 種類目になるので断られる。
			if bFirst {
				if rb.err != nil {
					t.Errorf("先の人 = %v、入るはず", rb.err)
				}
				edWantErr(t, "あとの人（21 種類目）", ro.err, ErrTooManyReactions)
			} else {
				if ro.err != nil {
					t.Errorf("先の人 = %v、入るはず", ro.err)
				}
				edWantErr(t, "あとの人（21 種類目）", rb.err, ErrTooManyReactions)
			}
			if n := tCount(t, pool, `SELECT count(DISTINCT emoji) FROM reactions WHERE message_id = $1`, m.ID); n != 20 {
				t.Errorf("種類の数 = %d、20 のはず（21 種類目になってはいけない）", n)
			}
		})
	}
}

// --- S10 ---

// S10：一覧にない文字は ErrBadEmoji。何も変えない。
func TestReactionBadEmoji(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	long := ""
	for i := 0; i < 200; i++ {
		long += rxThumbs
	}
	cases := map[string]string{
		"英字":         "abc",
		"1 文字の英字":    "a",
		"二色の手":       "\U0001FAF1\U0001F3FB\u200D\U0001FAF2\U0001F3FC", // 🫱🏻‍🫲🏼（窓で選べない。Q-531 の⑭）
		"色のない絵文字に色":  "\U0001F600\U0001F3FB",                           // 😀🏻
		"新しすぎる変種":    "\U0001F46F\U0001F3FB",                           // 👯🏻（元は版 0.6、変種は 15.1 より新しい）
		"色を 2 つ重ねた":  rxThumbs + "\U0001F3FB\U0001F3FC",
		"空文字":        "",
		"とても長い":      long,
		"絵文字と文字":     rxThumbs + "a",
		"絵文字 2 つ":    rxThumbs + rxThumbs,
		"空白":         " ",
		"壊れた UTF-8":  "\xff\xfe",
		"NUL":        "\x00",
		"長い文":        "この絵文字は使えません。この絵文字は使えません。この絵文字は使えません。",
		"肌の色の見本（部品）": "\U0001F3FB",
	}
	for name, emoji := range cases {
		_, err := svc.AddReaction(context.Background(), w.b, w.wsID, w.convID, m.ID, emoji)
		edWantErr(t, name, err, ErrBadEmoji)
	}
	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("reactions の行 = %d、0 のはず", n)
	}
	if n := edLastChange(t, pool, w.convID); n != 0 {
		t.Errorf("last_change = %d、0 のはず（断ったので進めない）", n)
	}
	// 本物の絵文字は付く。
	if got := rxAdd(t, svc, w, w.b, m.ID, rxThumbs); !got.Changed {
		t.Errorf("👍 が付かない")
	}
}

// 肌の色を変えた絵文字は、付く・取り消せる。もとの絵文字とは別の種類に数える（Q-530。表 2.6）。
func TestReactionSkinTone(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	light, dark := rxThumbs+"\U0001F3FB", rxThumbs+"\U0001F3FF"
	for _, emoji := range []string{rxThumbs, light, dark} {
		if got := rxAdd(t, svc, w, w.b, m.ID, emoji); !got.Changed {
			t.Errorf("%s が付かない", emoji)
		}
	}
	if n := tCount(t, pool, `SELECT count(DISTINCT emoji) FROM reactions WHERE message_id = $1`, m.ID); n != 3 {
		t.Errorf("種類の数 = %d、3 のはず（色ちがいは別の種類）", n)
	}
	// 1 色を取り消しても、ほかの色と元の絵文字は残る。
	got, err := svc.RemoveReaction(context.Background(), w.b, w.wsID, w.convID, m.ID, light)
	if err != nil {
		t.Fatal(err)
	}
	var left []string
	for _, r := range got.Message.Reactions {
		left = append(left, r.Emoji)
	}
	if len(left) != 2 || left[0] != rxThumbs || left[1] != dark {
		t.Errorf("残り = %q、👍 と 👍🏿 のはず", left)
	}
}

// 20 種類の上限には、色ちがいも 1 種類ずつ数える（Q-530。表 2.6）。
func TestReactionSkinToneCountsForLimit(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	var kinds []string
	for _, base := range []string{"\U0001F44D", "\U0001F44E", "\U0001F44B", "\U0001F64F"} {
		for tone := rune(0x1F3FB); tone <= 0x1F3FF; tone++ {
			kinds = append(kinds, base+string(tone))
		}
	}
	for _, emoji := range kinds {
		rxAdd(t, svc, w, w.b, m.ID, emoji)
	}
	_, err := svc.AddReaction(context.Background(), w.b, w.wsID, w.convID, m.ID, rxThumbs)
	edWantErr(t, "21 種類目（元の絵文字）", err, ErrTooManyReactions)
}

// 一覧の全部（元と一色の変種）が、DB の上限（64 バイト）に入り、重なりがない。
func TestReactionEmojiListFits(t *testing.T) {
	lines := strings.Split(strings.TrimSpace(emojiList), "\n")
	if len(lines) != len(emojiSet) {
		t.Errorf("一覧は %d 行、種類は %d。重なりがある", len(lines), len(emojiSet))
	}
	for _, e := range lines {
		if len(e) > maxEmojiBytes {
			t.Errorf("%s は %d バイト。上限をこえる", e, len(e))
		}
	}
}

// --- S11・S12 ---

// S11：入っていないパブリックチャンネル。読み込みではリアクションが見える。付ける・取り消すは ErrNotJoined。
func TestReactionPublicNotJoined(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, true)
	m, _ := edSend(t, svc, w, w.a, "本文")
	rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	reader := pubNewMember(t, pool, w.wsID) // 会話に入っていないメンバー
	last := edLastChange(t, pool, w.convID)

	// 見える。
	page, err := svc.Latest(ctx, reader, w.wsID, w.convID)
	if err != nil || len(page.Messages) != 1 || len(page.Messages[0].Reactions) != 1 || page.Messages[0].Reactions[0].Count != 1 || page.Messages[0].Reactions[0].Mine {
		t.Errorf("入っていないメンバーの Latest = %+v, %v", page.Messages, err)
	}
	if rs := rxView(t, svc, w, reader, m.ID); len(rs) != 1 {
		t.Errorf("入っていないメンバーの Get = %+v", rs)
	}
	// 付ける・取り消すは断る。
	_, err = svc.AddReaction(ctx, reader, w.wsID, w.convID, m.ID, rxThumbs)
	edWantErr(t, "付ける", err, ErrNotJoined)
	_, err = svc.AddReaction(ctx, reader, w.wsID, w.convID, m.ID, rxEmo(3))
	edWantErr(t, "付ける（新しい種類）", err, ErrNotJoined)
	_, err = svc.RemoveReaction(ctx, reader, w.wsID, w.convID, m.ID, rxThumbs)
	edWantErr(t, "取り消す", err, ErrNotJoined)
	if n := edLastChange(t, pool, w.convID); n != last {
		t.Errorf("last_change = %d、ほしいのは %d", n, last)
	}
	if n := rxRows(t, pool, m.ID); n != 1 {
		t.Errorf("reactions の行 = %d、1 のはず", n)
	}

	// パブリックから抜けた人も同じ（入っていない）。抜ける前に付けた分は残る。
	chSvc := channel.NewService(pool)
	if _, err := chSvc.Leave(ctx, w.b, w.wsID, w.convID); err != nil {
		t.Fatal(err)
	}
	_, err = svc.AddReaction(ctx, w.b, w.wsID, w.convID, m.ID, rxEmo(4))
	edWantErr(t, "抜けたあとに付ける", err, ErrNotJoined)
	_, err = svc.RemoveReaction(ctx, w.b, w.wsID, w.convID, m.ID, rxThumbs)
	edWantErr(t, "抜けたあとに取り消す", err, ErrNotJoined)
	if rs := rxView(t, svc, w, w.a, m.ID); len(rs) != 1 || rs[0].Count != 1 {
		t.Errorf("抜けたあとのリアクション = %+v", rs)
	}
}

// S12：入っていないプライベート・ほかのワークスペースの人・ない番号・ほかの会話の番号は、見つからない。
func TestReactionNotFound(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	last := edLastChange(t, pool, w.convID)

	outsiders := map[string]int64{
		"入っていないメンバー":   pubNewMember(t, pool, w.wsID),
		"どこにもいない人":     tNewUser(t, pool),
		"ほかのワークスペースの人": tNewChat(t, ws, pool).ownerID,
	}
	for name, u := range outsiders {
		_, err := svc.AddReaction(ctx, u, w.wsID, w.convID, m.ID, rxThumbs)
		edWantErr(t, name+"が付ける", err, ErrNotFound)
		_, err = svc.RemoveReaction(ctx, u, w.wsID, w.convID, m.ID, rxThumbs)
		edWantErr(t, name+"が取り消す", err, ErrNotFound)
	}
	// ない番号・ほかの会話の番号。
	_, err := svc.AddReaction(ctx, w.a, w.wsID, w.convID, m.ID+1000000, rxThumbs)
	edWantErr(t, "ない番号に付ける", err, ErrMessageNotFound)
	_, err = svc.RemoveReaction(ctx, w.a, w.wsID, w.convID, m.ID+1000000, rxThumbs)
	edWantErr(t, "ない番号を取り消す", err, ErrMessageNotFound)
	other := tAddChannel(t, pool, w.wsID)
	tJoinConversation(t, pool, other, w.a)
	_, err = svc.AddReaction(ctx, w.a, w.wsID, other, m.ID, rxThumbs)
	edWantErr(t, "ほかの会話の番号に付ける", err, ErrMessageNotFound)
	// ない会話。
	_, err = svc.AddReaction(ctx, w.a, w.wsID, 0, m.ID, rxThumbs)
	edWantErr(t, "ない会話に付ける", err, ErrNotFound)
	// 別のワークスペースの番号で開く。
	c2 := tNewChat(t, ws, pool)
	_, err = svc.AddReaction(ctx, w.a, c2.wsID, w.convID, m.ID, rxThumbs)
	edWantErr(t, "ほかのワークスペースの番号で付ける", err, ErrNotFound)

	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("reactions の行 = %d、0 のはず", n)
	}
	if n := edLastChange(t, pool, w.convID); n != last {
		t.Errorf("last_change = %d、ほしいのは %d", n, last)
	}
}

// --- S13〜S15 ---

// S13：消されたメッセージには付けられない（ErrMessageDeleted）。
func TestReactionOnDeletedMessage(t *testing.T) {
	for _, public := range []bool{false, true} {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, public)
		m, _ := edSend(t, svc, w, w.a, "本文")
		edDelete(t, svc, w, w.a, m.ID)
		last := edLastChange(t, pool, w.convID)
		_, err := svc.AddReaction(context.Background(), w.b, w.wsID, w.convID, m.ID, rxThumbs)
		edWantErr(t, "消されたメッセージに付ける", err, ErrMessageDeleted)
		if n := rxRows(t, pool, m.ID); n != 0 {
			t.Errorf("reactions の行 = %d、0 のはず", n)
		}
		if n := edLastChange(t, pool, w.convID); n != last {
			t.Errorf("last_change = %d、ほしいのは %d", n, last)
		}
	}
}

// S14：メッセージを消すと、そのリアクションが DB から消える。返信の残る消された親でも、リアクションは空。
func TestReactionDeleteMessageClears(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	keep, _ := edSend(t, svc, w, w.a, "のこる")
	m, _ := edSend(t, svc, w, w.a, "消える")
	rxAdd(t, svc, w, w.a, m.ID, rxThumbs)
	rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	rxAdd(t, svc, w, w.b, m.ID, rxEmo(1))
	rxAdd(t, svc, w, w.b, keep.ID, rxThumbs)
	if n := rxRows(t, pool, m.ID); n != 3 {
		t.Fatalf("消す前の行 = %d", n)
	}

	edDelete(t, svc, w, w.a, m.ID)
	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("消したあとの reactions の行 = %d、0 のはず", n)
	}
	if n := rxRows(t, pool, keep.ID); n != 1 {
		t.Errorf("消していないメッセージの行 = %d、1 のはず", n)
	}
	if rs := rxView(t, svc, w, w.b, m.ID); len(rs) != 0 {
		t.Errorf("消えたメッセージの Get のリアクション = %+v", rs)
	}

	// 返信の残る消された親。
	parent, _ := edSend(t, svc, w, w.a, "親")
	rxAdd(t, svc, w, w.b, parent.ID, rxThumbs)
	reply, err := svc.Reply(ctx, w.b, w.wsID, w.convID, parent.ID, "返信", tKey())
	if err != nil {
		t.Fatal(err)
	}
	rxAdd(t, svc, w, w.a, reply.Message.ID, rxEmo(2))
	edDelete(t, svc, w, w.a, parent.ID)
	if n := rxRows(t, pool, parent.ID); n != 0 {
		t.Errorf("消された親の行 = %d、0 のはず", n)
	}
	tp, err := svc.Thread(ctx, w.b, w.wsID, w.convID, parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !tp.Parent.Deleted || len(tp.Parent.Reactions) != 0 {
		t.Errorf("消された親 = %+v、Deleted で、リアクションは空のはず", tp.Parent)
	}
	if tp.Parent.Reactions == nil {
		t.Errorf("消された親の Reactions が nil（空の並びのはず）")
	}
	// 本流の一覧でも空。
	page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
	if err != nil {
		t.Fatal(err)
	}
	for _, mm := range page.Messages {
		if mm.ID == parent.ID && len(mm.Reactions) != 0 {
			t.Errorf("一覧の消された親のリアクション = %+v", mm.Reactions)
		}
	}
	// 親のリアクションを 2 回目の削除（Changed=false）で消してしまわないこと：生きている返信のリアクションは残る。
	if rs := tp.Messages; len(rs) != 1 || len(rs[0].Reactions) != 1 {
		t.Errorf("返信のリアクション = %+v、残るはず", rs)
	}
}

// S15：チャンネルを削除すると、リアクションの行も消える。
func TestReactionChannelDeleteClears(t *testing.T) {
	for _, public := range []bool{false, true} {
		svc, ws, pool := edOpen(t)
		ctx := context.Background()
		w := edNewWorld(t, ws, pool, public)
		var ids []int64
		for i := 0; i < 3; i++ {
			m, _ := edSend(t, svc, w, w.a, "本文")
			rxAdd(t, svc, w, w.a, m.ID, rxThumbs)
			rxAdd(t, svc, w, w.b, m.ID, rxEmo(1))
			ids = append(ids, m.ID)
		}
		// 別のチャンネルのリアクションは消えない。
		ow := edNewWorld(t, ws, pool, false)
		om, _ := edSend(t, svc, ow, ow.a, "別のチャンネル")
		rxAdd(t, svc, ow, ow.b, om.ID, rxThumbs)

		if _, err := channel.NewService(pool).Delete(ctx, w.ownerID, w.wsID, w.convID); err != nil {
			t.Fatal(err)
		}
		for _, id := range ids {
			if n := rxRows(t, pool, id); n != 0 {
				t.Errorf("public=%v: チャンネル削除のあとの行 = %d、0 のはず", public, n)
			}
		}
		if n := rxRows(t, pool, om.ID); n != 1 {
			t.Errorf("別のチャンネルの行 = %d、1 のはず", n)
		}
		// 削除されたチャンネルへの操作は ErrDeleted（編集・削除と同じ）。
		_, err := svc.AddReaction(ctx, w.a, w.wsID, w.convID, ids[0], rxThumbs)
		edWantErr(t, "削除されたチャンネルに付ける", err, ErrDeleted)
		_, err = svc.RemoveReaction(ctx, w.a, w.wsID, w.convID, ids[0], rxThumbs)
		edWantErr(t, "削除されたチャンネルで取り消す", err, ErrDeleted)
	}
}

// --- S16 ---

// S16：やめた・キックされた人の付けたリアクションは残り、人数に入る。その人本人は、もう付けられない・取り消せない（編集と同じ）。
func TestReactionLeftAndKicked(t *testing.T) {
	for _, how := range []string{"やめた", "キックされた"} {
		svc, ws, pool := edOpen(t)
		ctx := context.Background()
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.b, "本文")
		rxAdd(t, svc, w, w.a, m.ID, rxThumbs)
		rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
		rxAdd(t, svc, w, w.a, m.ID, rxEmo(1))

		var err error
		if how == "キックされた" {
			_, err = ws.Kick(ctx, w.ownerID, w.wsID, w.a, tKey())
		} else {
			_, err = ws.Leave(ctx, w.a, w.wsID, tKey())
		}
		if err != nil {
			t.Fatal(err)
		}
		rs := rxView(t, svc, w, w.b, m.ID)
		if len(rs) != 2 || rs[0].Count != 2 || rs[1].Count != 1 {
			t.Fatalf("%s：あとの人数 = %+v、残って人数に入るはず", how, rs)
		}
		rxWantUsers(t, how+"：users", rs[0], w.a, w.b)
		if rs[0].Users[0].DisplayName == "" {
			t.Errorf("%s：表示名が空", how)
		}
		if rows := rxRows(t, pool, m.ID); rows != 3 {
			t.Errorf("%s：reactions の行 = %d、3 のはず", how, rows)
		}
		last := edLastChange(t, pool, w.convID)
		// その人本人は、もう付けられない・取り消せない。
		_, err = svc.AddReaction(ctx, w.a, w.wsID, w.convID, m.ID, rxEmo(5))
		edWantErr(t, how+"人が付ける", err, ErrNotFound)
		_, err = svc.RemoveReaction(ctx, w.a, w.wsID, w.convID, m.ID, rxThumbs)
		edWantErr(t, how+"人が取り消す", err, ErrNotFound)
		if rows := rxRows(t, pool, m.ID); rows != 3 {
			t.Errorf("%s：断られたあとの行 = %d、3 のはず", how, rows)
		}
		if n := edLastChange(t, pool, w.convID); n != last {
			t.Errorf("%s：last_change が進んだ", how)
		}
		// 残った人は、これまでどおり付けられる。
		if got := rxAdd(t, svc, w, w.b, m.ID, rxEmo(1)); !got.Changed || got.Message.Reactions[1].Count != 2 {
			t.Errorf("%s：残った人の追加 = %+v", how, got)
		}
	}
}

// --- S17 ---

// S17：スレッドの返信にも、DM のメッセージにも付けられる。相手がやめた・キックされた DM でも付けられる（Q-150）。
func TestReactionOnReplyAndDM(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)

	// 返信。
	parent, _ := edSend(t, svc, w, w.a, "親")
	reply, err := svc.Reply(ctx, w.b, w.wsID, w.convID, parent.ID, "返信", tKey())
	if err != nil {
		t.Fatal(err)
	}
	got := rxAdd(t, svc, w, w.a, reply.Message.ID, rxThumbs)
	if !got.Changed || len(got.Message.Reactions) != 1 || !got.Message.Reactions[0].Mine {
		t.Errorf("返信に付ける = %+v", got)
	}
	if got.Message.ParentID != parent.ID {
		t.Errorf("返事のメッセージの ParentID = %d、%d のはず", got.Message.ParentID, parent.ID)
	}
	if got := rxRemove(t, svc, w, w.a, reply.Message.ID, rxThumbs); !got.Changed || len(got.Message.Reactions) != 0 {
		t.Errorf("返信から取り消す = %+v", got)
	}

	// DM。
	dm := rxNewDM(t, pool, w, w.a, w.b)
	dm1, _ := edSend(t, svc, dm, w.a, "a から b へ")
	if got := rxAdd(t, svc, dm, w.b, dm1.ID, rxThumbs); !got.Changed || got.Message.Reactions[0].Count != 1 {
		t.Errorf("DM に付ける = %+v", got)
	}
	if got := rxAdd(t, svc, dm, w.a, dm1.ID, rxThumbs); !got.Changed || got.Message.Reactions[0].Count != 2 {
		t.Errorf("DM に 2 人目が付ける = %+v", got)
	}
	// DM に入っていないオーナーは見つからない。
	_, err = svc.AddReaction(ctx, w.ownerID, w.wsID, dm.convID, dm1.ID, rxThumbs)
	edWantErr(t, "DM に入っていないオーナー", err, ErrNotFound)

	// 相手がやめた DM・キックされた DM でも、残った人は付けられる・取り消せる（Q-150）。
	for _, how := range []string{"やめた", "キックされた"} {
		x := rxUser(t, pool, w)
		y := rxUser(t, pool, w)
		d := rxNewDM(t, pool, w, x, y)
		dmsg, _ := edSend(t, svc, d, x, "x から y へ")
		var err error
		if how == "キックされた" {
			_, err = ws.Kick(ctx, w.ownerID, w.wsID, y, tKey())
		} else {
			_, err = ws.Leave(ctx, y, w.wsID, tKey())
		}
		if err != nil {
			t.Fatal(err)
		}
		g, err := svc.AddReaction(ctx, x, w.wsID, d.convID, dmsg.ID, rxThumbs)
		if err != nil || !g.Changed {
			t.Errorf("相手が%s DM に付ける = %+v, %v", how, g, err)
			continue
		}
		g, err = svc.RemoveReaction(ctx, x, w.wsID, d.convID, dmsg.ID, rxThumbs)
		if err != nil || !g.Changed {
			t.Errorf("相手が%s DM で取り消す = %+v, %v", how, g, err)
		}
		if _, err = svc.AddReaction(ctx, x, w.wsID, d.convID, dmsg.ID, rxEmo(1)); err != nil {
			t.Errorf("相手が%s DM に、もう一度付ける: %v", how, err)
		}
	}
}

// --- S18・S19 ---

// S18：11 人が付けると、count 11、users は最初の 10 人（付けた順）。
func TestReactionUsersLimit(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	people := []int64{w.a, w.b, w.ownerID}
	for len(people) < 11 {
		people = append(people, rxUser(t, pool, w))
	}
	for _, u := range people {
		rxAdd(t, svc, w, u, m.ID, rxThumbs)
	}
	// 11 人目（最後）が自分で読むと、count 11・mine は true。ただし users には入らない。
	last := people[10]
	for _, viewer := range []int64{people[0], last} {
		rs := rxView(t, svc, w, viewer, m.ID)
		if len(rs) != 1 || rs[0].Count != 11 {
			t.Fatalf("viewer %d: %+v、count 11 のはず", viewer, rs)
		}
		if len(rs[0].Users) != 10 {
			t.Errorf("viewer %d: users の数 = %d、10 のはず", viewer, len(rs[0].Users))
		}
		rxWantUsers(t, "最初の 10 人", rs[0], people[:10]...)
		if !rs[0].Mine {
			t.Errorf("viewer %d: mine = false、付けているので true のはず", viewer)
		}
	}
	// 10 人目までなら、全員が users に出る。
	m2, _ := edSend(t, svc, w, w.a, "10 人")
	for _, u := range people[:10] {
		rxAdd(t, svc, w, u, m2.ID, rxThumbs)
	}
	if rs := rxView(t, svc, w, w.a, m2.ID); rs[0].Count != 10 || len(rs[0].Users) != 10 {
		t.Errorf("10 人 = %+v", rs[0])
	}
}

// S19：並びは、絵文字ごとに最初に付けられた順。全員が取り消して付け直すと、その時刻で並ぶ。
func TestReactionOrderByFirstAdded(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	A, B, C := rxEmo(1), rxEmo(2), rxEmo(3)

	rxAdd(t, svc, w, w.a, m.ID, A)
	rxAdd(t, svc, w, w.a, m.ID, B)
	rxAdd(t, svc, w, w.b, m.ID, A) // A の 2 人目が付いても、A は先のまま
	rxWantEmojis(t, "A・B", rxView(t, svc, w, w.a, m.ID), A, B)
	rxAdd(t, svc, w, w.b, m.ID, C)
	rxWantEmojis(t, "A・B・C", rxView(t, svc, w, w.a, m.ID), A, B, C)

	// A を全員が取り消す → 並びから消える → 付け直すと、B・C の後ろ。
	rxRemove(t, svc, w, w.a, m.ID, A)
	rxRemove(t, svc, w, w.b, m.ID, A)
	rxWantEmojis(t, "A を消したあと", rxView(t, svc, w, w.a, m.ID), B, C)
	rxAdd(t, svc, w, w.b, m.ID, A)
	rxWantEmojis(t, "A を付け直したあと", rxView(t, svc, w, w.a, m.ID), B, C, A)
	// 一人だけが取り消して、また付けても、ほかの人が付けている間は動かない。
	rxAdd(t, svc, w, w.a, m.ID, A)
	rxRemove(t, svc, w, w.b, m.ID, A)
	rxAdd(t, svc, w, w.b, m.ID, A)
	rxWantEmojis(t, "一人だけ付け直し", rxView(t, svc, w, w.a, m.ID), B, C, A)
	// 並びは「いま付いている行のうち、一番早い時刻」の順（DB 設計書 reactions の created_at）。
	// B は a だけが付けている。b が足して a が取り消すと、残る行は b の（後の）時刻だけなので、A の後ろへ動く。
	rxAdd(t, svc, w, w.b, m.ID, B)
	rxRemove(t, svc, w, w.a, m.ID, B)
	rxWantEmojis(t, "B の一番早い行がなくなった", rxView(t, svc, w, w.a, m.ID), C, A, B)
}

// --- S20 ---

// S20：読み方の全部で、リアクションが付いて返る。ないメッセージは空の並び（nil でない）。
func TestReactionAllReadPaths(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)

	plain, plainKey := edSend(t, svc, w, w.a, "リアクションなし")
	m1, _ := edSend(t, svc, w, w.a, "1")
	parent, _ := edSend(t, svc, w, w.a, "親")
	r1, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "返信 1", tKey())
	if err != nil {
		t.Fatal(err)
	}
	r2, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "返信 2", tKey())
	if err != nil {
		t.Fatal(err)
	}
	plainReply, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "リアクションなしの返信", tKey())
	if err != nil {
		t.Fatal(err)
	}
	// b が全部に 👍。a（読む人）は m1・r1 にだけ 😁 を付ける。
	for _, id := range []int64{m1.ID, parent.ID, r1.Message.ID, r2.Message.ID} {
		rxAdd(t, svc, w, w.b, id, rxThumbs)
	}
	rxAdd(t, svc, w, w.a, m1.ID, rxEmo(1))
	rxAdd(t, svc, w, w.a, r1.Message.ID, rxEmo(1))

	check := func(label string, m Message) {
		t.Helper()
		if m.Reactions == nil {
			t.Errorf("%s: メッセージ %d の Reactions が nil", label, m.ID)
			return
		}
		switch m.ID {
		case plain.ID, plainReply.Message.ID:
			if len(m.Reactions) != 0 {
				t.Errorf("%s: メッセージ %d のリアクション = %+v、空のはず", label, m.ID, m.Reactions)
			}
		case m1.ID, r1.Message.ID:
			if len(m.Reactions) != 2 || m.Reactions[0].Emoji != rxThumbs || m.Reactions[0].Count != 1 || m.Reactions[0].Mine ||
				m.Reactions[1].Emoji != rxEmo(1) || !m.Reactions[1].Mine {
				t.Errorf("%s: メッセージ %d のリアクション = %+v", label, m.ID, m.Reactions)
			}
		case parent.ID, r2.Message.ID:
			if len(m.Reactions) != 1 || m.Reactions[0].Emoji != rxThumbs || m.Reactions[0].Count != 1 || m.Reactions[0].Mine {
				t.Errorf("%s: メッセージ %d のリアクション = %+v", label, m.ID, m.Reactions)
			}
		}
	}
	checkAll := func(label string, ms []Message, wantIDs ...int64) {
		t.Helper()
		seen := map[int64]bool{}
		for _, m := range ms {
			seen[m.ID] = true
			check(label, m)
		}
		for _, id := range wantIDs {
			if !seen[id] {
				t.Errorf("%s: メッセージ %d が返っていない", label, id)
			}
		}
	}

	page, err := svc.Latest(ctx, w.a, w.wsID, w.convID)
	if err != nil {
		t.Fatal(err)
	}
	checkAll("Latest", page.Messages, plain.ID, m1.ID, parent.ID)
	page, err = svc.Before(ctx, w.a, w.wsID, w.convID, parent.Seq+100)
	if err != nil {
		t.Fatal(err)
	}
	checkAll("Before", page.Messages, plain.ID, m1.ID, parent.ID)
	page, err = svc.After(ctx, w.a, w.wsID, w.convID, 0)
	if err != nil {
		t.Fatal(err)
	}
	checkAll("After", page.Messages, plain.ID, m1.ID, parent.ID)

	tp, err := svc.Thread(ctx, w.a, w.wsID, w.convID, parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	check("Thread の親", tp.Parent)
	checkAll("Thread の返信", tp.Messages, r1.Message.ID, r2.Message.ID, plainReply.Message.ID)
	tp, err = svc.ThreadBefore(ctx, w.a, w.wsID, w.convID, parent.ID, plainReply.Message.Seq+100)
	if err != nil {
		t.Fatal(err)
	}
	check("ThreadBefore の親", tp.Parent)
	checkAll("ThreadBefore の返信", tp.Messages, r1.Message.ID, r2.Message.ID, plainReply.Message.ID)
	tp, err = svc.ThreadAfter(ctx, w.a, w.wsID, w.convID, parent.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	check("ThreadAfter の親", tp.Parent)
	checkAll("ThreadAfter の返信", tp.Messages, r1.Message.ID, r2.Message.ID, plainReply.Message.ID)

	for _, id := range []int64{plain.ID, m1.ID, parent.ID, r1.Message.ID, r2.Message.ID, plainReply.Message.ID} {
		one, err := svc.Get(ctx, w.a, w.wsID, w.convID, id)
		if err != nil {
			t.Fatal(err)
		}
		check("Get", one)
	}
	cp, err := svc.Changes(ctx, w.a, w.wsID, w.convID, 0)
	if err != nil {
		t.Fatal(err)
	}
	checkAll("Changes", cp.Messages)
	if len(cp.Messages) == 0 {
		t.Errorf("Changes が空")
	}

	// 同じ合言葉の 2 回目の送信（本流・返信）にも、今のリアクションが付く。
	rxAdd(t, svc, w, w.b, plain.ID, rxEmo(9))
	again, err := svc.Send(ctx, w.a, w.wsID, w.convID, "リアクションなし", plainKey)
	if err != nil {
		t.Fatal(err)
	}
	if !again.Replayed || again.Message.ID != plain.ID {
		t.Fatalf("2 回目の送信 = %+v", again)
	}
	if again.Message.Reactions == nil || len(again.Message.Reactions) != 1 || again.Message.Reactions[0].Emoji != rxEmo(9) || again.Message.Reactions[0].Mine {
		t.Errorf("2 回目の送信（本流）のリアクション = %+v", again.Message.Reactions)
	}

	replyKey := tKey()
	first, err := svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "鍵つきの返信", replyKey)
	if err != nil {
		t.Fatal(err)
	}
	rxAdd(t, svc, w, w.b, first.Message.ID, rxThumbs)
	rxAdd(t, svc, w, w.a, first.Message.ID, rxThumbs)
	again, err = svc.Reply(ctx, w.a, w.wsID, w.convID, parent.ID, "鍵つきの返信", replyKey)
	if err != nil {
		t.Fatal(err)
	}
	if !again.Replayed || len(again.Message.Reactions) != 1 || again.Message.Reactions[0].Count != 2 || !again.Message.Reactions[0].Mine {
		t.Errorf("2 回目の送信（返信）のリアクション = %+v", again.Message.Reactions)
	}
	// 新しく送ったメッセージ（1 回目）の "reactions": [] は、受け口（HTTP）の返事で確かめる（reaction_test.go in httpapi）。
}

// --- S21 ---

// S21：削除と付けるが同時 → 順番を決めて確かめる。会話の行に鍵をかけた tx を置き、2 つの呼び出しが鍵を待つのを
// pg_blocking_pids で見てから放す（先に待ったほうが先に決まる。internal/lockorder の決まりを満たすときだけ。L-85）。
//
//	付けるが先：付けるは成功し、そのあとの削除がリアクションを全部消す。
//	削除が先　：付けるは ErrMessageDeleted で断られ、行は入らない。
//
// どちらも、最後は、メッセージが消えていて reactions の行が 0。
func TestReactionRaceWithDelete(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)

	// 決まった順（付ける → 削除、削除 → 付ける）。
	m, _ := edSend(t, svc, w, w.a, "付けてから消す")
	rxAdd(t, svc, w, w.b, m.ID, rxThumbs)
	edDelete(t, svc, w, w.a, m.ID)
	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("付けてから消した：行 = %d", n)
	}
	m, _ = edSend(t, svc, w, w.a, "消してから付ける")
	edDelete(t, svc, w, w.a, m.ID)
	_, err := svc.AddReaction(context.Background(), w.b, w.wsID, w.convID, m.ID, rxThumbs)
	edWantErr(t, "消してから付ける", err, ErrMessageDeleted)
	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("消してから付けた：行 = %d", n)
	}

	// 同時：鍵の待ち順を決めて、2 つの順を 1 回ずつ。
	for _, addFirst := range []bool{true, false} {
		name := "削除が先"
		if addFirst {
			name = "付けるが先"
		}
		t.Run(name, func(t *testing.T) {
			m, _ := edSend(t, svc, w, w.a, "同時")
			lock, arg := edLockConv(w.convID)
			h := edNewHolder(t, pool, lock, arg)
			doAdd := func() <-chan edOut { return rxGoAdd(svc, w, w.b, m.ID, rxThumbs) }
			doDelete := func() <-chan edOut { return edGoDelete(svc, w.a, w.wsID, w.convID, m.ID) }
			var chA, chD <-chan edOut
			if addFirst {
				chA = h.start(t, "付ける", doAdd)
				chD = h.start(t, "削除", doDelete)
			} else {
				chD = h.start(t, "削除", doDelete)
				chA = h.start(t, "付ける", doAdd)
			}
			h.commit(t)
			a, d := edRecv(t, "付ける", chA), edRecv(t, "削除", chD)
			if d.err != nil || !d.deleted.Changed {
				t.Fatalf("削除 = %+v", d)
			}
			if addFirst {
				if a.err != nil {
					t.Errorf("付けるが先：付ける = %v、成功のはず", a.err)
				}
			} else {
				edWantErr(t, "削除が先のときの付ける", a.err, ErrMessageDeleted)
			}
			if r := edGetRow(t, pool, m.ID); !r.Deleted {
				t.Errorf("メッセージが消えていない")
			}
			if n := rxRows(t, pool, m.ID); n != 0 {
				t.Errorf("消されたメッセージにリアクションが %d 行残った", n)
			}
		})
	}
}
