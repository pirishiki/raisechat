package message

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// 未読（かたまり 12）のサービスのテスト。
// 根拠は設計書だけ：機能定義書の F-41・2.1、DB 設計書の conversation_members「未読の出し方（F-41）」、
// 要件定義書の Q-64・Q-152〜Q-162。作りのプログラム（unread.go）の書き方には合わせていない。
//
// 同じパッケージの既存のテストの tOpen・tNewChat・tNewUser・tAddMember・tJoinWorkspace・tJoinConversation・tKey・tCount・tLastSeq と、
// dm_send_test.go の dmsNew（オーナー・a・b・c と、a と b の DM）は、そのまま使う。
// このファイルで足す名前は、ほかと重ならないよう unr で始める。

// unrWorld は、オーナー 1 人と、a・b（ワークスペースと全員のチャンネル general に入っている）。general は、プライベートのチャンネル。
type unrWorld struct {
	svc  *Service
	ws   *workspace.Service
	pool *pgxpool.Pool
	chat tChat
	a, b int64
}

func unrNew(t *testing.T) unrWorld {
	t.Helper()
	svc, ws, pool := tOpen(t)
	chat := tNewChat(t, ws, pool)
	return unrWorld{svc: svc, ws: ws, pool: pool, chat: chat, a: tAddMember(t, pool, chat), b: tAddMember(t, pool, chat)}
}

// unrNewChannel は、新しいチャンネルを作り、members を入れる。public なら、入っていないメンバーも読める（のぞける）チャンネル。
func unrNewChannel(t *testing.T, w unrWorld, public bool, members ...int64) int64 {
	t.Helper()
	var id int64
	if err := w.pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', $2, $3) RETURNING id`,
		w.chat.wsID, "u"+tKey()[:12], !public).Scan(&id); err != nil {
		t.Fatal(err)
	}
	for _, m := range members {
		tJoinConversation(t, w.pool, id, m)
	}
	return id
}

func (w unrWorld) send(t *testing.T, conv, uid int64, body string) Message {
	t.Helper()
	s, err := w.svc.Send(context.Background(), uid, w.chat.wsID, conv, body, tKey())
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	return s.Message
}

func (w unrWorld) reply(t *testing.T, conv, uid, parent int64, body string) Message {
	t.Helper()
	s, err := w.svc.Reply(context.Background(), uid, w.chat.wsID, conv, parent, body, tKey())
	if err != nil {
		t.Fatalf("返信できません: %v", err)
	}
	return s.Message
}

func (w unrWorld) del(t *testing.T, conv, uid, id int64) {
	t.Helper()
	if _, err := w.svc.Delete(context.Background(), uid, w.chat.wsID, conv, id); err != nil {
		t.Fatalf("消せません: %v", err)
	}
}

func (w unrWorld) read(t *testing.T, conv, uid, seq int64) ReadResult {
	t.Helper()
	r, err := w.svc.Read(context.Background(), uid, w.chat.wsID, conv, seq)
	if err != nil {
		t.Fatalf("既読にできません: %v", err)
	}
	return r
}

func unrUnread(t *testing.T, w unrWorld, uid int64) []UnreadWorkspace {
	t.Helper()
	list, err := w.svc.Unread(context.Background(), uid)
	if err != nil {
		t.Fatalf("未読を読めません: %v", err)
	}
	return list
}

// unrFind は、未読の返事の中から、その会話を探す。
func unrFind(list []UnreadWorkspace, conv int64) (UnreadConversation, bool) {
	for _, ws := range list {
		for _, c := range ws.Conversations {
			if c.ConversationID == conv {
				return c, true
			}
		}
	}
	return UnreadConversation{}, false
}

func unrFindWS(list []UnreadWorkspace, wsID int64) (UnreadWorkspace, bool) {
	for _, ws := range list {
		if ws.WorkspaceID == wsID {
			return ws, true
		}
	}
	return UnreadWorkspace{}, false
}

// unrWant は、その人のその会話の未読の数を確かめる。want が 0 なら、会話が返事に入っていないこと。
func unrWant(t *testing.T, label string, w unrWorld, uid, conv int64, want int) UnreadConversation {
	t.Helper()
	c, ok := unrFind(unrUnread(t, w, uid), conv)
	switch {
	case want == 0 && ok:
		t.Errorf("%s: 未読 0 のはずが、返事に入っている: %+v", label, c)
	case want > 0 && !ok:
		t.Errorf("%s: 未読 %d のはずが、返事に入っていない", label, want)
	case want > 0 && c.Count != want:
		t.Errorf("%s: 数 = %d、ほしいのは %d", label, c.Count, want)
	}
	return c
}

// =====================================================================
// 場面 1：ほかの人のメッセージは数える・自分のメッセージは数えない。返事の中身（数・どこまで読んだか・一番新しい番号・種類）
//
// | 出来事              | 見る人 | 結果 |
// | オーナーが 2 通送る | a・b   | 数 2・read_seq 0・last_seq 2・kind channel |
// | オーナーが 2 通送る | オーナー | 入らない（自分のものは数えない） |
// | a が 1 通送る       | オーナー | 数 1 |
// | a が 1 通送る       | a      | 数 2 のまま（自分のものは増えない） |
// =====================================================================
func TestUnreadOthersCountOwnDoNot(t *testing.T) {
	w := unrNew(t)
	conv := w.chat.convID
	w.send(t, conv, w.chat.ownerID, "1")
	w.send(t, conv, w.chat.ownerID, "2")
	for name, uid := range map[string]int64{"a": w.a, "b": w.b} {
		c := unrWant(t, name, w, uid, conv, 2)
		if c.ReadSeq != 0 || c.LastSeq != 2 || c.Kind != "channel" || c.ConversationID != conv {
			t.Errorf("%s: 返事 = %+v、ほしいのは read_seq 0・last_seq 2・kind channel", name, c)
		}
	}
	unrWant(t, "オーナー（自分のメッセージ）", w, w.chat.ownerID, conv, 0)

	w.send(t, conv, w.a, "a の 1")
	unrWant(t, "オーナー", w, w.chat.ownerID, conv, 1)
	unrWant(t, "a（自分のものは増えない）", w, w.a, conv, 2)
	unrWant(t, "b", w, w.b, conv, 3)
}

// 種類：DM は dm、チャンネルは channel。
func TestUnreadKind(t *testing.T) {
	w := dmsNew(t)
	general := w.chat.convID
	tJoinConversation(t, w.pool, general, w.a)
	w.mustSend(t, w.b, "DM の 1")
	if _, err := w.svc.Send(context.Background(), w.chat.ownerID, w.chat.wsID, general, "チャンネルの 1", tKey()); err != nil {
		t.Fatal(err)
	}
	list, err := w.svc.Unread(context.Background(), w.a)
	if err != nil {
		t.Fatal(err)
	}
	dm, ok := unrFind(list, w.conv)
	if !ok || dm.Kind != "dm" || dm.Count != 1 {
		t.Errorf("DM = %+v（%v）、ほしいのは kind dm・数 1", dm, ok)
	}
	ch, ok := unrFind(list, general)
	if !ok || ch.Kind != "channel" || ch.Count != 1 {
		t.Errorf("チャンネル = %+v（%v）、ほしいのは kind channel・数 1", ch, ok)
	}
}

// =====================================================================
// 場面 2：消されたメッセージは数えない。届いたあとに消すと数が減る。0 になったら会話が返事から消える
// =====================================================================
func TestUnreadDeletedNotCounted(t *testing.T) {
	w := unrNew(t)
	conv := w.chat.convID
	m1 := w.send(t, conv, w.a, "1")
	m2 := w.send(t, conv, w.a, "2")
	m3 := w.send(t, conv, w.a, "3")
	unrWant(t, "3 通届いた", w, w.b, conv, 3)

	w.del(t, conv, w.a, m2.ID)
	c := unrWant(t, "1 通消した", w, w.b, conv, 2)
	if c.LastSeq != 3 {
		t.Errorf("last_seq = %d、ほしいのは 3（消しても通し番号は変わらない）", c.LastSeq)
	}
	w.del(t, conv, w.a, m1.ID)
	unrWant(t, "2 通消した", w, w.b, conv, 1)
	w.del(t, conv, w.a, m3.ID)
	unrWant(t, "全部消した（会話が返事から消える）", w, w.b, conv, 0)

	// 送る前に消えていたものと同じ：消したあとに届いたものだけが数に入る。
	w.send(t, conv, w.a, "4")
	unrWant(t, "消したあとに 1 通", w, w.b, conv, 1)
}

// =====================================================================
// 場面 3：スレッドの返信（F-41「スレッドの返信」）
//
// | 親を書いた人 | 返信した人 | 見る人                               | 結果 |
// | a            | b          | オーナー（関わっていない）             | 親だけ数える（返信は数えない） |
// | a            | b          | a（親を書いた）                        | 返信を数える |
// | オーナー     | a          | オーナー（親を書いた）                 | 返信を数える |
// | a            | オーナー   | オーナー（返信した）→ 別の人の返信      | 数える。自分の返信を消していても数える |
// | オーナー     | a          | オーナー（親を消した）                 | 返信を数える（親が消されていても） |
// | オーナー     | a          | b（関わっていない）。親を消した         | 数えない |
// =====================================================================
func TestUnreadThreadRules(t *testing.T) {
	t.Run("関わっていないスレッドの返信は数えない", func(t *testing.T) {
		w := unrNew(t)
		conv := w.chat.convID
		p := w.send(t, conv, w.a, "親")
		w.reply(t, conv, w.b, p.ID, "返信 1")
		w.reply(t, conv, w.b, p.ID, "返信 2")
		unrWant(t, "関わっていないオーナー（親の 1 だけ）", w, w.chat.ownerID, conv, 1)
		// 読んだあとの返信も、関わっていなければ数えない。
		w.read(t, conv, w.chat.ownerID, 3)
		w.reply(t, conv, w.b, p.ID, "返信 3")
		unrWant(t, "読んだあとの返信", w, w.chat.ownerID, conv, 0)
		// 親を書いた a には、b の返信 3 つとも数える。
		unrWant(t, "親を書いた a", w, w.a, conv, 3)
	})
	t.Run("親を自分が書いた", func(t *testing.T) {
		w := unrNew(t)
		conv := w.chat.convID
		p := w.send(t, conv, w.chat.ownerID, "オーナーの親")
		w.read(t, conv, w.chat.ownerID, 1)
		w.reply(t, conv, w.a, p.ID, "a の返信")
		unrWant(t, "親を書いたオーナー", w, w.chat.ownerID, conv, 1)
		// 関わっていない b は、親（1 通）だけ。返信は数えない。
		unrWant(t, "関わっていない b", w, w.b, conv, 1)
	})
	t.Run("自分が返信したことがある（その返信を消していても）", func(t *testing.T) {
		w := unrNew(t)
		conv := w.chat.convID
		p := w.send(t, conv, w.a, "a の親")
		mine := w.reply(t, conv, w.chat.ownerID, p.ID, "オーナーの返信")
		w.read(t, conv, w.chat.ownerID, 2)
		w.reply(t, conv, w.b, p.ID, "b の返信")
		unrWant(t, "返信したことがあるオーナー", w, w.chat.ownerID, conv, 1)
		w.del(t, conv, w.chat.ownerID, mine.ID)
		unrWant(t, "自分の返信を消したあとも", w, w.chat.ownerID, conv, 1)
		w.reply(t, conv, w.b, p.ID, "b の返信 2")
		unrWant(t, "消したあとにまた 1 通", w, w.chat.ownerID, conv, 2)
	})
	t.Run("自分が書いた親が消されていても数える", func(t *testing.T) {
		w := unrNew(t)
		conv := w.chat.convID
		p := w.send(t, conv, w.chat.ownerID, "オーナーの親")
		w.reply(t, conv, w.a, p.ID, "a の返信")
		w.del(t, conv, w.chat.ownerID, p.ID)
		unrWant(t, "親を消したオーナー", w, w.chat.ownerID, conv, 1)
		unrWant(t, "関わっていない b（消された親も返信も数えない）", w, w.b, conv, 0)
		unrWant(t, "返信した a（自分のものと消された親）", w, w.a, conv, 0)
	})
}

// =====================================================================
// 場面 4：入っていないパブリックチャンネル・入っていないプライベートチャンネル・削除されたチャンネルは返さない
// =====================================================================
func TestUnreadNotJoinedAndDeleted(t *testing.T) {
	w := unrNew(t)
	owner := w.chat.ownerID
	pub := unrNewChannel(t, w, true, owner, w.a)
	priv := unrNewChannel(t, w, false, owner, w.a)
	w.send(t, pub, owner, "公開")
	w.send(t, priv, owner, "非公開")
	unrWant(t, "入っているパブリック", w, w.a, pub, 1)
	unrWant(t, "入っているプライベート", w, w.a, priv, 1)
	// b は、ワークスペースのメンバーだが、どちらにも入っていない。パブリックはのぞけるが、数えない。
	unrWant(t, "入っていないパブリック", w, w.b, pub, 0)
	unrWant(t, "入っていないプライベート", w, w.b, priv, 0)

	// 削除されたチャンネル（入っていた人にも返さない）。
	if _, err := w.pool.Exec(context.Background(), `UPDATE conversations SET deleted_at = now() WHERE id = $1`, pub); err != nil {
		t.Fatal(err)
	}
	unrWant(t, "削除されたパブリック", w, w.a, pub, 0)
	if _, err := w.pool.Exec(context.Background(), `UPDATE conversations SET deleted_at = now() WHERE id = $1`, priv); err != nil {
		t.Fatal(err)
	}
	unrWant(t, "削除されたプライベート", w, w.a, priv, 0)
}

// =====================================================================
// 場面 5：キックされた・やめたワークスペースは返さない（ワークスペースごと）。入り直したら、
// DM は前の「どこまで読んだか」の続き。チャンネルは入る前のメッセージを未読にしない（Q-64）。
//
// | 状態           | 結果 |
// | kicked・left   | そのワークスペースは返事に入らない。ほかのワークスペースは入る |
// | 入り直し       | DM は read_seq 1・数 1 の続き |
// | チャンネルに入る | 入る前のメッセージは未読にならない。入ったあとのものは数える |
// =====================================================================
func TestUnreadAfterKickOrLeave(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			w := dmsNew(t)
			uw := unrWorld{svc: w.svc, ws: w.ws, pool: w.pool, chat: w.chat, a: w.a, b: w.b}
			general := w.chat.convID
			tJoinConversation(t, w.pool, general, w.a)
			owner := w.chat.ownerID
			pub := unrNewChannel(t, uw, true, owner, w.a)

			// もう 1 つのワークスペース（a はやめない）。
			other := tNewChat(t, w.ws, w.pool)
			tJoinWorkspace(t, w.pool, other.wsID, w.a)
			tJoinConversation(t, w.pool, other.convID, w.a)
			if _, err := w.svc.Send(context.Background(), other.ownerID, other.wsID, other.convID, "別のワークスペース", tKey()); err != nil {
				t.Fatal(err)
			}

			w.mustSend(t, w.b, "DM 1")
			w.mustSend(t, w.b, "DM 2")
			uw.send(t, general, owner, "全員のチャンネル")
			uw.send(t, pub, owner, "入る前の公開 1")
			uw.send(t, pub, owner, "入る前の公開 2")
			uw.read(t, w.conv, w.a, 1)

			before := unrUnread(t, uw, w.a)
			if _, ok := unrFindWS(before, w.chat.wsID); !ok {
				t.Fatal("やめる前なのに、ワークスペースが返事に入っていない")
			}
			unrWant(t, "やめる前の DM", uw, w.a, w.conv, 1)
			unrWant(t, "やめる前の general", uw, w.a, general, 1)
			unrWant(t, "やめる前のパブリック", uw, w.a, pub, 2)

			w.gone(t, w.a, state)
			after := unrUnread(t, uw, w.a)
			if _, ok := unrFindWS(after, w.chat.wsID); ok {
				t.Errorf("%s のあとも、ワークスペースが返事に入っている", state)
			}
			for _, conv := range []int64{w.conv, general, pub} {
				if _, ok := unrFind(after, conv); ok {
					t.Errorf("%s のあとも、会話 %d が返事に入っている", state, conv)
				}
			}
			if _, ok := unrFindWS(after, other.wsID); !ok {
				t.Errorf("ほかのワークスペースまで返事から消えた")
			}
			unrWant(t, "ほかのワークスペースの未読", uw, w.a, other.convID, 1)

			// 入り直す。DM は続き（read_seq 1・数 1）。チャンネルの行は消えている。
			w.rejoin(t, w.a)
			c := unrWant(t, "入り直した DM", uw, w.a, w.conv, 1)
			if c.ReadSeq != 1 {
				t.Errorf("入り直した DM の read_seq = %d、ほしいのは 1（前の続き）", c.ReadSeq)
			}
			unrWant(t, "入り直したあとのパブリック（まだ入っていない）", uw, w.a, pub, 0)

			// チャンネルに入る（参加）。入る前のメッセージは未読にしない。入ったあとのものは数える（Q-64）。
			if _, err := channel.NewService(w.pool).Join(context.Background(), w.a, w.chat.wsID, pub); err != nil {
				t.Fatalf("参加できません: %v", err)
			}
			unrWant(t, "参加した直後", uw, w.a, pub, 0)
			uw.send(t, pub, owner, "入ったあとの公開")
			c = unrWant(t, "入ったあとの 1 通", uw, w.a, pub, 1)
			if c.ReadSeq != 2 {
				t.Errorf("read_seq = %d、ほしいのは 2（入ったときの last_seq）", c.ReadSeq)
			}
		})
	}
}

// =====================================================================
// 場面 6：相手がやめた・キックされた DM に残っている未読は数える。読めば消える
// =====================================================================
func TestUnreadDMPartnerGone(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			w := dmsNew(t)
			uw := unrWorld{svc: w.svc, ws: w.ws, pool: w.pool, chat: w.chat, a: w.a, b: w.b}
			w.mustSend(t, w.b, "b の 1")
			w.mustSend(t, w.b, "b の 2")
			w.gone(t, w.b, state)
			c := unrWant(t, "相手がいない DM", uw, w.a, w.conv, 2)
			if c.Kind != "dm" {
				t.Errorf("kind = %q、ほしいのは dm", c.Kind)
			}
			uw.read(t, w.conv, w.a, 2)
			unrWant(t, "読んだあと", uw, w.a, w.conv, 0)
		})
	}
}

// =====================================================================
// 場面 7：100 件で止まる（99 → 99・100 → 100・101 → 100）
// =====================================================================
func TestUnreadCountStopsAt100(t *testing.T) {
	w := unrNew(t)
	conv := w.chat.convID
	for i := 1; i <= UnreadCountLimit+1; i++ {
		w.send(t, conv, w.chat.ownerID, "m"+strconv.Itoa(i))
		switch i {
		case 99:
			unrWant(t, "99 件", w, w.a, conv, 99)
		case 100:
			unrWant(t, "100 件", w, w.a, conv, 100)
		case 101:
			c := unrWant(t, "101 件", w, w.a, conv, 100)
			if c.LastSeq != 101 {
				t.Errorf("last_seq = %d、ほしいのは 101", c.LastSeq)
			}
		}
	}
	if UnreadCountLimit != 100 {
		t.Errorf("UnreadCountLimit = %d、ほしいのは 100（Q-158）", UnreadCountLimit)
	}
}

// =====================================================================
// 場面 8：未読のない、入っているワークスペースも、Conversations が空で返る
// =====================================================================
func TestUnreadEmptyWorkspaceStillReturned(t *testing.T) {
	w := unrNew(t)
	list := unrUnread(t, w, w.a)
	ws, ok := unrFindWS(list, w.chat.wsID)
	if !ok {
		t.Fatal("未読がなくても、入っているワークスペースは返事に入るはず")
	}
	if len(ws.Conversations) != 0 {
		t.Errorf("Conversations = %+v、ほしいのは空", ws.Conversations)
	}
	// どこにも入っていない人は、空の一覧。
	outsider := tNewUser(t, w.pool)
	if got := unrUnread(t, w, outsider); len(got) != 0 {
		t.Errorf("どこにも入っていない人の返事 = %+v、ほしいのは空", got)
	}
	// 全部読んだあとも、ワークスペースは残る。
	m := w.send(t, w.chat.convID, w.chat.ownerID, "1")
	unrWant(t, "未読 1", w, w.a, w.chat.convID, 1)
	w.read(t, w.chat.convID, w.a, m.Seq)
	if ws, ok := unrFindWS(unrUnread(t, w, w.a), w.chat.wsID); !ok || len(ws.Conversations) != 0 {
		t.Errorf("読んだあと = %+v（%v）、ほしいのは空の会話の一覧で、ワークスペースは残る", ws, ok)
	}
}

// =====================================================================
// 場面 9：Read：戻らない・last_seq に抑える・0 も受ける
//
// | 今の読んだ番号 | 送る番号 | 結果（ReadSeq・Changed） |
// | 0             | 0        | 0・false（Joined は true） |
// | 0             | 3        | 3・true |
// | 3             | 2        | 3・false |
// | 3             | 3        | 3・false |
// | 3             | 0        | 3・false |
// | 3             | 100      | 5（last_seq）・true |
// | 5             | 100      | 5・false |
// =====================================================================
func TestReadRules(t *testing.T) {
	w := unrNew(t)
	conv := w.chat.convID
	for i := 0; i < 5; i++ {
		w.send(t, conv, w.chat.ownerID, "m"+strconv.Itoa(i))
	}
	steps := []struct {
		send    int64
		seq     int64
		changed bool
	}{
		{0, 0, false},
		{3, 3, true},
		{2, 3, false},
		{3, 3, false},
		{0, 3, false},
		{100, 5, true},
		{100, 5, false},
	}
	for i, s := range steps {
		r := w.read(t, conv, w.a, s.send)
		if !r.Joined || r.ReadSeq != s.seq || r.Changed != s.changed {
			t.Errorf("手順 %d（送る番号 %d）: %+v、ほしいのは Joined true・ReadSeq %d・Changed %v", i+1, s.send, r, s.seq, s.changed)
		}
		// DB の中身も、返事と同じ。
		if got := tCount(t, w.pool, `SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, conv, w.a); int64(got) != s.seq {
			t.Errorf("手順 %d: DB の last_read_seq = %d、ほしいのは %d", i+1, got, s.seq)
		}
	}
	// 既読にすると、未読が消える。ほかの人（b）は変わらない。
	unrWant(t, "a（全部読んだ）", w, w.a, conv, 0)
	unrWant(t, "b（読んでいない）", w, w.b, conv, 5)
	// 会話にメッセージがない（last_seq 0）ときも、0 より先へは進めない。
	empty := unrNewChannel(t, w, false, w.a)
	if r := w.read(t, empty, w.a, 50); !r.Joined || r.ReadSeq != 0 || r.Changed {
		t.Errorf("空の会話に 50: %+v、ほしいのは Joined true・ReadSeq 0・Changed false", r)
	}
}

// =====================================================================
// 場面 10：Read を断る場面は、メッセージの読み込み（Latest）と同じエラー
//
// | 場面                          | 結果 |
// | 入っていないパブリック         | Joined false（エラーなし）。行は作らない |
// | 読めないプライベート           | Latest と同じエラー |
// | ない会話                      | Latest と同じエラー |
// | ほかのワークスペースの会話     | Latest と同じエラー |
// | 削除されたチャンネル           | Latest と同じエラー |
// | 自分がキックされたワークスペース | Latest と同じエラー |
// | ワークスペースのメンバーでない人 | Latest と同じエラー |
// =====================================================================
func TestReadRefusalsMatchLatest(t *testing.T) {
	ctx := context.Background()
	w := unrNew(t)
	owner := w.chat.ownerID
	priv := unrNewChannel(t, w, false, owner)
	pub := unrNewChannel(t, w, true, owner)
	gone := unrNewChannel(t, w, true, owner, w.a)
	w.send(t, priv, owner, "非公開")
	w.send(t, pub, owner, "公開")
	w.send(t, gone, owner, "消える")
	if _, err := w.pool.Exec(ctx, `UPDATE conversations SET deleted_at = now() WHERE id = $1`, gone); err != nil {
		t.Fatal(err)
	}
	other := tNewChat(t, w.ws, w.pool)
	kicked := tNewUser(t, w.pool)
	tJoinWorkspace(t, w.pool, w.chat.wsID, kicked)
	if _, err := w.ws.Kick(ctx, owner, w.chat.wsID, kicked, tKey()); err != nil {
		t.Fatal(err)
	}
	outsider := tNewUser(t, w.pool)

	cases := []struct {
		name string
		uid  int64
		wsID int64
		conv int64
	}{
		{"読めないプライベート", w.a, w.chat.wsID, priv},
		{"ない会話", w.a, w.chat.wsID, 987654321},
		{"ほかのワークスペースの会話", w.a, w.chat.wsID, other.convID},
		{"削除されたチャンネル", w.a, w.chat.wsID, gone},
		{"キックされた人", kicked, w.chat.wsID, pub},
		{"メンバーでない人", outsider, w.chat.wsID, pub},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, wantErr := w.svc.Latest(ctx, c.uid, c.wsID, c.conv)
			if wantErr == nil {
				t.Fatal("前提：メッセージの読み込みも断られるはずの場面")
			}
			res, err := w.svc.Read(ctx, c.uid, c.wsID, c.conv, 1)
			if err == nil {
				t.Fatalf("断られず、%+v が返った", res)
			}
			if !errors.Is(err, wantErr) && err.Error() != wantErr.Error() {
				t.Errorf("err = %v、ほしいのは Latest と同じ %v", err, wantErr)
			}
			if res.Joined || res.Changed {
				t.Errorf("断ったのに結果が入っている: %+v", res)
			}
		})
	}

	// 入っていないパブリック：のぞけるが、何もしない。
	res, err := w.svc.Read(ctx, w.a, w.chat.wsID, pub, 1)
	if err != nil || res.Joined || res.Changed || res.ReadSeq != 0 {
		t.Errorf("入っていないパブリック = %+v・%v、ほしいのは Joined false のエラーなし", res, err)
	}
	if n := tCount(t, w.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, pub, w.a); n != 0 {
		t.Errorf("のぞいただけなのに、メンバーの行が %d 行できた", n)
	}
}

// =====================================================================
// 場面 11：Read を同時に（違う番号）→ 大きいほうが残る
// =====================================================================
func TestReadConcurrentKeepsLargest(t *testing.T) {
	for round := 0; round < 8; round++ {
		w := unrNew(t)
		conv := unrNewChannel(t, w, false, w.chat.ownerID, w.a)
		for i := 0; i < 10; i++ {
			w.send(t, conv, w.chat.ownerID, "m"+strconv.Itoa(i))
		}
		seqs := []int64{4, 9, 6, 2, 8}
		results := make([]ReadResult, len(seqs))
		errs := make([]error, len(seqs))
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i, s := range seqs {
			wg.Add(1)
			go func(i int, s int64) {
				defer wg.Done()
				<-start
				results[i], errs[i] = w.svc.Read(context.Background(), w.a, w.chat.wsID, conv, s)
			}(i, s)
		}
		close(start)
		wg.Wait()
		for i, err := range errs {
			if err != nil {
				t.Fatalf("%d 回目の Read: %v", i, err)
			}
			// 返った「どこまで読んだか」は、送った番号より小さくならない。
			if results[i].ReadSeq < seqs[i] {
				t.Errorf("送った %d に対して ReadSeq = %d（戻った）", seqs[i], results[i].ReadSeq)
			}
		}
		got := tCount(t, w.pool, `SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, conv, w.a)
		if got != 9 {
			t.Fatalf("同時の Read のあと last_read_seq = %d、ほしいのは大きいほうの 9", got)
		}
		unrWant(t, "最後の 1 通だけ未読", w, w.a, conv, 1)
	}
}

// =====================================================================
// 場面 13（サービス側）：メッセージの読み込みの last_seq と read_seq
//
// | 読み方              | LastSeq                     | ReadSeq |
// | Latest（開いたとき）| 会話の一番新しい番号（返信も入る）| 入っている会話なら今の「どこまで読んだか」。入っていなければ nil |
// | After・Before       | 同じ                         | nil |
// | Changes             | 同じ                         | （持たない） |
// | Thread・ThreadAfter | 同じ                         | - |
// =====================================================================
func TestPageLastSeqAndReadSeq(t *testing.T) {
	ctx := context.Background()
	w := unrNew(t)
	conv := w.chat.convID
	m1 := w.send(t, conv, w.chat.ownerID, "親")
	w.send(t, conv, w.a, "2")
	w.reply(t, conv, w.b, m1.ID, "返信（seq 3）")

	check := func(label string, want int64) {
		t.Helper()
		if got := tLastSeq(t, w.pool, conv); got != want {
			t.Fatalf("%s: 前提の last_seq = %d、ほしいのは %d", label, got, want)
		}
		latest, err := w.svc.Latest(ctx, w.a, w.chat.wsID, conv)
		if err != nil || latest.LastSeq != want {
			t.Errorf("%s: Latest の LastSeq = %d（%v）、ほしいのは %d", label, latest.LastSeq, err, want)
		}
		after, err := w.svc.After(ctx, w.a, w.chat.wsID, conv, 1)
		if err != nil || after.LastSeq != want || after.ReadSeq != nil {
			t.Errorf("%s: After = LastSeq %d・ReadSeq %v（%v）、ほしいのは %d・nil", label, after.LastSeq, after.ReadSeq, err, want)
		}
		before, err := w.svc.Before(ctx, w.a, w.chat.wsID, conv, 2)
		if err != nil || before.LastSeq != want || before.ReadSeq != nil {
			t.Errorf("%s: Before = LastSeq %d・ReadSeq %v（%v）、ほしいのは %d・nil", label, before.LastSeq, before.ReadSeq, err, want)
		}
		ch, err := w.svc.Changes(ctx, w.a, w.chat.wsID, conv, 0)
		if err != nil || ch.LastSeq != want {
			t.Errorf("%s: Changes の LastSeq = %d（%v）、ほしいのは %d", label, ch.LastSeq, err, want)
		}
		th, err := w.svc.Thread(ctx, w.a, w.chat.wsID, conv, m1.ID)
		if err != nil || th.LastSeq != want {
			t.Errorf("%s: Thread の LastSeq = %d（%v）、ほしいのは %d", label, th.LastSeq, err, want)
		}
		tha, err := w.svc.ThreadAfter(ctx, w.a, w.chat.wsID, conv, m1.ID, 0)
		if err != nil || tha.LastSeq != want {
			t.Errorf("%s: ThreadAfter の LastSeq = %d（%v）、ほしいのは %d", label, tha.LastSeq, err, want)
		}
	}
	check("返信まで入れて 3", 3)

	latest, err := w.svc.Latest(ctx, w.a, w.chat.wsID, conv)
	if err != nil || latest.ReadSeq == nil || *latest.ReadSeq != 0 {
		t.Fatalf("開いたとき: ReadSeq = %v（%v）、ほしいのは 0 を指す値", latest.ReadSeq, err)
	}
	w.read(t, conv, w.a, 2)
	latest, err = w.svc.Latest(ctx, w.a, w.chat.wsID, conv)
	if err != nil || latest.ReadSeq == nil || *latest.ReadSeq != 2 {
		t.Errorf("2 まで読んだあと: ReadSeq = %v（%v）、ほしいのは 2", latest.ReadSeq, err)
	}

	// 返信がもう 1 つ入る。本流にメッセージが増えなくても、last_seq は進む。
	w.reply(t, conv, w.b, m1.ID, "返信（seq 4）")
	check("返信がもう 1 つ", 4)

	// 入っていないパブリックチャンネルを開く：last_seq は付くが、read_seq は nil。
	pub := unrNewChannel(t, w, true, w.chat.ownerID)
	w.send(t, pub, w.chat.ownerID, "公開")
	page, err := w.svc.Latest(ctx, w.a, w.chat.wsID, pub)
	if err != nil || page.LastSeq != 1 || page.ReadSeq != nil {
		t.Errorf("入っていないパブリック: LastSeq %d・ReadSeq %v（%v）、ほしいのは 1・nil", page.LastSeq, page.ReadSeq, err)
	}
	// 空の会話：last_seq 0。
	empty := unrNewChannel(t, w, false, w.a)
	page, err = w.svc.Latest(ctx, w.a, w.chat.wsID, empty)
	if err != nil || page.LastSeq != 0 || page.ReadSeq == nil || *page.ReadSeq != 0 {
		t.Errorf("空の会話: LastSeq %d・ReadSeq %v（%v）、ほしいのは 0・0 を指す値", page.LastSeq, page.ReadSeq, err)
	}
}
