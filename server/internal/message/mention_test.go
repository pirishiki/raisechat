package message

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// メンション（かたまり 13）のサービスのテスト。
// 根拠は設計書だけ：機能定義書の F-18（メンションとみなす書き方・誰宛てかを決める・見え方・通知されない場合・通知する人・
// 編集で足したとき・消したとき・2 回届いたとき）・F-42（数え方・キック・やめたあと）・2.1 の notify、
// DB 設計書の mentions・「メンションの数」、要件定義書の Q-165〜Q-175・L-19。
// 作りのプログラム（mention.go）の書き方には合わせていない。
//
// 同じパッケージの既存のテストの tOpen・tNewChat・tNewUser・tAddMember・tJoinWorkspace・tJoinConversation・tKey・tCount・tLastSeq・
// dmsNew（オーナー・a・b・c と、a と b の DM）は、そのまま使う。
// このファイルで足す名前は、ほかと重ならないよう mn で始める。
//
// =====================================================================
// 全マス表（サービスの層）
//
// | 出来事                         | 状況                                         | 結果                                                                         | テスト |
// | 送る（名前で呼ぶ）             | 会話に入っている人                           | 行（by_name はい）・通知の相手 mention・数 1                                 | TestMentionSendNamed |
// | 送る                           | 同じ人を 2 回・大文字・自分                  | 行は 1 つ・通知 1 回・自分は通知も数もなし（行は入る）                       | TestMentionDuplicateAndSelf |
// | 送る                           | 本文の書き方（メール・長い ID・句読点・全角）| メンションになる／ならないの表どおり                                          | TestMentionBodyForms |
// | 送る                           | 一覧が本文にない・会話にいない・形が違う・50 超 | 使わない                                                                  | TestMentionIDsAreChecked |
// | 送る（@channel）               | チャンネルの本流                             | 本人以外の全員に行（by_name いいえ）・通知 channel                           | TestMentionChannel |
// | 送る（@channel）               | DM・返信                                     | ただの文字（行なし・channel の通知なし）                                     | TestMentionChannelNotInDMOrReply |
// | 送る                           | 入っていない・いなくなった人                 | ただの文字（行なし・通知なし）                                               | TestMentionNotMembers |
// | キック・入り直し               | キックの前後・入り直しの前後                 | 届かない・数えない                                                           | TestMentionAfterKickAndRejoin |
// | 編集（名前）                   | 足す・消す・同じ・全部消す                   | 足された人にだけ通知・消したら数も減る                                       | TestMentionEditAddRemove |
// | 編集（@channel）               | 残す・足す・消す・前から個人で呼ばれた人     | Q-175 の表どおり                                                             | TestMentionEditChannel |
// | 削除                           | 名前・@channel・返信                         | 行も mentions_channel も消え、数から消える                                   | TestMentionDelete |
// | 数                             | 既読・スレッド・100・DM・のぞき見            | F-42「数え方」                                                               | TestMentionCountRules |
// | 返信の親                       | 返信で呼ぶ・編集で消す・消す                 | 親の reply_mentions_me が変わる                                              | TestMentionReplyMentionsMe |
// | DM                             | 本流・関わっていない返信・メンション         | 通知の相手は F-42 のとおり                                                   | TestMentionNotifyTargetsDM |
// | 同じ合言葉の 2 回目            | 同じ・別の一覧                               | 通知なし・行は変わらない                                                     | TestMentionReplay |
// | 同時の編集                     | 片方が足す・片方が消す                       | 保存された本文のとおりの行だけが残る                                         | TestMentionEditRace |
// =====================================================================

// --- DM（dmsNew の世界）の道具 ---

func (w dmsWorld) loginOf(t *testing.T, uid int64) string {
	t.Helper()
	var id string
	if err := w.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, uid).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (w dmsWorld) mustSendWith(t *testing.T, from int64, body string, in MentionInput) Sent {
	t.Helper()
	s, err := w.svc.SendWith(context.Background(), from, w.chat.wsID, w.conv, body, tKey(), in)
	if err != nil {
		t.Fatalf("DM を送れません: %v", err)
	}
	return s
}

func (w dmsWorld) replyAs(t *testing.T, from, parent int64, body string, in MentionInput) Sent {
	t.Helper()
	s, err := w.svc.ReplyWith(context.Background(), from, w.chat.wsID, w.conv, parent, body, tKey(), in)
	if err != nil {
		t.Fatalf("DM で返信できません: %v", err)
	}
	return s
}

func (w dmsWorld) rowsOf(t *testing.T, msg int64) int {
	t.Helper()
	return tCount(t, w.pool, `SELECT count(*) FROM mentions WHERE message_id = $1`, msg)
}

// mnWorld は、オーナー 1 人と a・b・c（全員、ワークスペースと general に入っている。general は、プライベートのチャンネル）。
type mnWorld struct {
	svc     *Service
	ws      *workspace.Service
	pool    *pgxpool.Pool
	chat    tChat
	a, b, c int64
	conv    int64 // = chat.convID（general）
}

func mnNew(t *testing.T) mnWorld {
	t.Helper()
	svc, ws, pool := tOpen(t)
	chat := tNewChat(t, ws, pool)
	return mnWorld{svc: svc, ws: ws, pool: pool, chat: chat, conv: chat.convID,
		a: tAddMember(t, pool, chat), b: tAddMember(t, pool, chat), c: tAddMember(t, pool, chat)}
}

func (w mnWorld) owner() int64 { return w.chat.ownerID }

// login は、その人のユーザー ID。
func (w mnWorld) login(t *testing.T, uid int64) string {
	t.Helper()
	var id string
	if err := w.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, uid).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// at は、「@ID」を空白でつないだ文にする。
func (w mnWorld) at(t *testing.T, uids ...int64) string {
	t.Helper()
	parts := make([]string, 0, len(uids))
	for _, u := range uids {
		parts = append(parts, "@"+w.login(t, u))
	}
	return strings.Join(parts, " ")
}

// ids は、画面が送る宛先の一覧（ユーザー ID）。
func (w mnWorld) ids(t *testing.T, uids ...int64) []string {
	t.Helper()
	out := make([]string, 0, len(uids))
	for _, u := range uids {
		out = append(out, w.login(t, u))
	}
	return out
}

func (w mnWorld) newChannel(t *testing.T, public bool, members ...int64) int64 {
	t.Helper()
	var id int64
	if err := w.pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', $2, $3) RETURNING id`,
		w.chat.wsID, "mn"+tKey()[:12], !public).Scan(&id); err != nil {
		t.Fatal(err)
	}
	for _, m := range members {
		tJoinConversation(t, w.pool, id, m)
	}
	return id
}

func (w mnWorld) sendIn(t *testing.T, conv, uid int64, body string, in MentionInput) Sent {
	t.Helper()
	s, err := w.svc.SendWith(context.Background(), uid, w.chat.wsID, conv, body, tKey(), in)
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	return s
}

// send は、general に、名前で呼ぶ人の一覧つきで送る。
func (w mnWorld) send(t *testing.T, uid int64, body string, ids []string) Sent {
	t.Helper()
	return w.sendIn(t, w.conv, uid, body, MentionInput{IDs: ids})
}

func (w mnWorld) replyIn(t *testing.T, conv, uid, parent int64, body string, in MentionInput) Sent {
	t.Helper()
	s, err := w.svc.ReplyWith(context.Background(), uid, w.chat.wsID, conv, parent, body, tKey(), in)
	if err != nil {
		t.Fatalf("返信できません: %v", err)
	}
	return s
}

func (w mnWorld) edit(t *testing.T, conv, uid, msg int64, body string, in MentionInput) Edited {
	t.Helper()
	var base int64
	if err := w.pool.QueryRow(context.Background(), `SELECT change_seq FROM messages WHERE id = $1`, msg).Scan(&base); err != nil {
		t.Fatal(err)
	}
	e, err := w.svc.EditWith(context.Background(), uid, w.chat.wsID, conv, msg, body, base, in)
	if err != nil {
		t.Fatalf("編集できません: %v", err)
	}
	return e
}

// rows は、そのメッセージの宛先の行（人 → 名前で呼ばれたか）。
func (w mnWorld) rows(t *testing.T, msg int64) map[int64]bool {
	t.Helper()
	rows, err := w.pool.Query(context.Background(), `SELECT user_id, by_name FROM mentions WHERE message_id = $1`, msg)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[int64]bool{}
	for rows.Next() {
		var u int64
		var b bool
		if err := rows.Scan(&u, &b); err != nil {
			t.Fatal(err)
		}
		out[u] = b
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// wantRows は、宛先の行が want（人 → 名前で呼ばれたか）と同じことを確かめる。
func (w mnWorld) wantRows(t *testing.T, label string, msg int64, want map[int64]bool) {
	t.Helper()
	got := w.rows(t, msg)
	if len(got) != len(want) {
		t.Errorf("%s: 行 = %v、ほしいのは %v", label, got, want)
		return
	}
	for u, by := range want {
		if g, ok := got[u]; !ok || g != by {
			t.Errorf("%s: 行 = %v、ほしいのは %v", label, got, want)
			return
		}
	}
}

// mnNamed は、その人たち全員の行の by_name が「はい」の期待。
func mnNamed(uids ...int64) map[int64]bool {
	m := map[int64]bool{}
	for _, u := range uids {
		m[u] = true
	}
	return m
}

// mnTargets は、通知の相手（人 → 理由）。
func mnTargets(n Notify) map[int64]string {
	m := map[int64]string{}
	for _, t := range n.Targets {
		m[t.UserID] = t.Reason
	}
	return m
}

// wantTargets は、通知の相手が want（人 → 理由）と同じことを確かめる。理由が空の期待は、理由を問わない。
func wantTargets(t *testing.T, label string, n Notify, want map[int64]string) {
	t.Helper()
	if len(n.Targets) != len(want) {
		t.Errorf("%s: 通知の相手 = %+v、ほしいのは %v", label, n.Targets, want)
		return
	}
	got := mnTargets(n)
	if len(got) != len(n.Targets) {
		t.Errorf("%s: 同じ人に通知が 2 つある: %+v", label, n.Targets)
	}
	for u, reason := range want {
		g, ok := got[u]
		if !ok || (reason != "" && g != reason) {
			t.Errorf("%s: 通知の相手 = %+v、ほしいのは %v", label, n.Targets, want)
			return
		}
	}
}

// mentionCount は、その人のその会話のメンションの数（返事に入っていなければ 0）。
func (w mnWorld) mentionCount(t *testing.T, uid, conv int64) int {
	t.Helper()
	list, err := w.svc.Unread(context.Background(), uid)
	if err != nil {
		t.Fatalf("未読を読めません: %v", err)
	}
	c, ok := unrFind(list, conv)
	if !ok {
		return 0
	}
	return c.MentionCount
}

func (w mnWorld) wantCount(t *testing.T, label string, uid, conv int64, want int) {
	t.Helper()
	if got := w.mentionCount(t, uid, conv); got != want {
		t.Errorf("%s: メンションの数 = %d、ほしいのは %d", label, got, want)
	}
}

// latest は、その人が会話の本流を開いたときの、メッセージの並び。
func (w mnWorld) latest(t *testing.T, uid, conv int64) []Message {
	t.Helper()
	p, err := w.svc.Latest(context.Background(), uid, w.chat.wsID, conv)
	if err != nil {
		t.Fatalf("読めません: %v", err)
	}
	return p.Messages
}

func mnFind(msgs []Message, id int64) (Message, bool) {
	for _, m := range msgs {
		if m.ID == id {
			return m, true
		}
	}
	return Message{}, false
}

func mnMentionIDs(m Message) []int64 {
	out := []int64{}
	for _, u := range m.Mentions {
		out = append(out, u.ID)
	}
	return out
}

func (w mnWorld) channelName(t *testing.T, conv int64) string {
	t.Helper()
	var n string
	if err := w.pool.QueryRow(context.Background(), `SELECT name FROM conversations WHERE id = $1`, conv).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// =====================================================================
// 場面 10・17・19（基本）：名前で呼ぶ
//
// | 出来事                         | 結果                                                                           |
// | a が「@b @c」を送る            | 返事の Mentions は b・c（番号の順・active）。行は b・c（by_name はい）          |
// | 通知の相手                     | b・c（理由 mention）。a・オーナーは入らない。種類 channel・会話の名前つき        |
// | 数                             | b・c は 1。a・オーナーは 0                                                      |
// | 読み直し（オーナーが開く）     | 同じ Mentions。MentionsChannel は false                                         |
// =====================================================================
func TestMentionSendNamed(t *testing.T) {
	w := mnNew(t)
	s := w.send(t, w.a, "こんにちは "+w.at(t, w.c, w.b), w.ids(t, w.c, w.b))

	if got := mnMentionIDs(s.Message); !slices.Equal(got, []int64{w.b, w.c}) {
		t.Errorf("返事の Mentions = %v、ほしいのは %v（番号の順）", got, []int64{w.b, w.c})
	}
	for _, u := range s.Message.Mentions {
		if !u.Active || u.LoginID != w.login(t, u.ID) || u.DisplayName == "" {
			t.Errorf("宛先の中身がおかしい: %+v", u)
		}
	}
	if s.Message.MentionsChannel {
		t.Error("@channel を書いていないのに MentionsChannel が true")
	}
	w.wantRows(t, "行", s.Message.ID, mnNamed(w.b, w.c))
	wantTargets(t, "通知", s.Notify, map[int64]string{w.b: NotifyReasonMention, w.c: NotifyReasonMention})
	if s.Notify.Kind != "channel" || s.Notify.ChannelName != w.channelName(t, w.conv) {
		t.Errorf("通知の種類・名前 = %q・%q、ほしいのは channel・%q", s.Notify.Kind, s.Notify.ChannelName, w.channelName(t, w.conv))
	}
	w.wantCount(t, "b", w.b, w.conv, 1)
	w.wantCount(t, "c", w.c, w.conv, 1)
	w.wantCount(t, "書いた a", w.a, w.conv, 0)
	w.wantCount(t, "オーナー", w.owner(), w.conv, 0)

	got, ok := mnFind(w.latest(t, w.owner(), w.conv), s.Message.ID)
	if !ok {
		t.Fatal("読み直しに出ない")
	}
	if ids := mnMentionIDs(got); !slices.Equal(ids, []int64{w.b, w.c}) {
		t.Errorf("読み直しの Mentions = %v", ids)
	}
	if got.MentionsChannel || got.ReplyMentionsMe {
		t.Errorf("読み直しの MentionsChannel・ReplyMentionsMe = %v・%v、どちらも false のはず", got.MentionsChannel, got.ReplyMentionsMe)
	}
}

// =====================================================================
// 場面 17・19：同じ人を何度書いても 1・大文字小文字は区別しない・自分を @ しても数えず通知もしない（行は色のために入る）
// =====================================================================
func TestMentionDuplicateAndSelf(t *testing.T) {
	w := mnNew(t)
	upperB := strings.ToUpper(w.login(t, w.b))
	body := "@" + upperB + " @" + w.login(t, w.b) + " @" + w.login(t, w.a)
	s := w.send(t, w.a, body, []string{upperB, w.login(t, w.b), w.login(t, w.b), w.login(t, w.a)})

	w.wantRows(t, "行", s.Message.ID, mnNamed(w.a, w.b)) // 自分の行も入る（DB 設計書の mentions）
	wantTargets(t, "通知", s.Notify, map[int64]string{w.b: NotifyReasonMention})
	w.wantCount(t, "b（2 回書かれても 1）", w.b, w.conv, 1)
	w.wantCount(t, "自分で自分を @ した a", w.a, w.conv, 0)
}

// =====================================================================
// 場面 12・48（サーバーの側）：メンションとみなす書き方
//
// | 本文                    | 一覧 | 結果 |
// | @ID                     | b    | なる |
// | 文頭・文末・句読点・全角の括弧の中 | b | なる |
// | a@ID.com（前が英数字）  | b    | ならない（メール） |
// | @ID_x（ID の文字が続く）| b    | ならない（別の ID） |
// | @ID の前半だけ          | b    | ならない |
// | @@ID（前が @）          | b    | なる |
// | 本文に @ID がない       | b    | ならない |
// | 本文に @ID があるが一覧にない（URL・コードの中などは画面が外す） | 空 | ならない（サーバーは本文を読み取り直さない） |
// =====================================================================
func TestMentionBodyForms(t *testing.T) {
	w := mnNew(t)
	b := w.login(t, w.b)
	cases := []struct {
		name string
		body string
		ids  []string
		want bool
	}{
		{"そのまま", "@" + b, []string{b}, true},
		{"文の途中", "お願い @" + b + " です", []string{b}, true},
		{"句点が続く", "@" + b + "。", []string{b}, true},
		{"ピリオドが続く", "@" + b + ".", []string{b}, true},
		{"全角の括弧の中", "（@" + b + "）", []string{b}, true},
		{"大文字で書く", "@" + strings.ToUpper(b), []string{b}, true},
		{"前が @", "@@" + b, []string{b}, true},
		{"メールアドレス", "mail a@" + b + ".com", []string{b}, false},
		{"前が英数字", "x" + "@" + b, []string{b}, false},
		{"ID の文字が続く", "@" + b + "_x", []string{b}, false},
		{"ID の文字（数字）が続く", "@" + b + "9", []string{b}, false},
		{"ID の前半だけ", "@" + b[:6], []string{b}, false},
		{"本文に @ がない", b, []string{b}, false},
		{"本文に ID がない", "@だれか", []string{b}, false},
		{"本文にあるが一覧にない（URL・コードの中）", "https://x.com/@" + b, nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := w.send(t, w.a, tc.body, tc.ids)
			got := w.rows(t, s.Message.ID)
			if tc.want {
				w.wantRows(t, "行", s.Message.ID, mnNamed(w.b))
				wantTargets(t, "通知", s.Notify, map[int64]string{w.b: NotifyReasonMention})
			} else if len(got) != 0 || len(s.Message.Mentions) != 0 || len(s.Notify.Targets) != 0 {
				t.Errorf("メンションになってはいけない: 行 %v・Mentions %v・通知 %+v", got, s.Message.Mentions, s.Notify.Targets)
			}
		})
	}
}

// =====================================================================
// 場面 45・46・49・Q-172：画面の送った一覧を、サーバーが確かめる
//
// | 一覧の中身                         | 結果 |
// | 本文にない ID                       | 使わない |
// | 会話に入っていない人・いない ID     | 使わない |
// | 形が違う（短い・長い・記号・日本語）| 使わない（失敗にもしない） |
// | channel                             | 人としては使わない（@channel の書き方。Channel が false なら何も起きない） |
// | 52 人                               | 50 人まで |
// =====================================================================
func TestMentionIDsAreChecked(t *testing.T) {
	w := mnNew(t)
	outsider := tNewUser(t, w.pool) // ワークスペースにいない人
	outsiderID := w.login(t, outsider)

	t.Run("一覧にあるが本文にない", func(t *testing.T) {
		s := w.send(t, w.a, "こんにちは", w.ids(t, w.b))
		if len(w.rows(t, s.Message.ID)) != 0 || len(s.Notify.Targets) != 0 {
			t.Errorf("本文にない ID が使われた: %v・%+v", w.rows(t, s.Message.ID), s.Notify.Targets)
		}
	})
	t.Run("会話にいない・いない ID・形が違う", func(t *testing.T) {
		body := "@" + outsiderID + " @zzzzzzzz @ab @" + strings.Repeat("x", 21) + " @a-b @日本語 @" + w.login(t, w.b)
		ids := []string{outsiderID, "zzzzzzzz", "ab", strings.Repeat("x", 21), "a-b", "日本語", "", w.login(t, w.b)}
		s := w.send(t, w.a, body, ids)
		w.wantRows(t, "行（b だけ）", s.Message.ID, mnNamed(w.b))
		wantTargets(t, "通知", s.Notify, map[int64]string{w.b: NotifyReasonMention})
	})
	t.Run("channel は人として使わない", func(t *testing.T) {
		// ID が channel の人が前からいても、@channel は全員宛ての書き方（Q-172）。名前で呼んだことにはならない。
		var chID int64
		if err := w.pool.QueryRow(context.Background(),
			`INSERT INTO users (login_id, password_hash, display_name) VALUES ('channel', 'dummy-hash', '先住') ON CONFLICT (login_id) DO UPDATE SET login_id = 'channel' RETURNING id`).Scan(&chID); err != nil {
			t.Fatal(err)
		}
		// 先住の channel さんは、ワークスペースと general の両方に入っておく（別のテストの残りで入っていれば入れない）。
		if tCount(t, w.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, w.chat.wsID, chID) == 0 {
			tJoinWorkspace(t, w.pool, w.chat.wsID, chID)
			tJoinConversation(t, w.pool, w.conv, chID)
		}
		s := w.send(t, w.a, "@channel こんにちは", []string{"channel"})
		if len(w.rows(t, s.Message.ID)) != 0 || s.Message.MentionsChannel || len(s.Notify.Targets) != 0 {
			t.Errorf("Channel を false で送ったのに宛先ができた: 行 %v・通知 %+v", w.rows(t, s.Message.ID), s.Notify.Targets)
		}
		// Channel が true なら、全員宛て（先住の channel さんも、全員の 1 人として行ができる。名前で呼んだことにはならない）。
		s = w.sendIn(t, w.conv, w.a, "@channel こんにちは", MentionInput{IDs: []string{"channel"}, Channel: true})
		if !s.Message.MentionsChannel {
			t.Error("@channel なのに MentionsChannel が false")
		}
		if by, ok := w.rows(t, s.Message.ID)[chID]; !ok || by {
			t.Errorf("先住の channel さんの行 = %v（あり %v）、by_name いいえで入るはず", by, ok)
		}
		if len(s.Message.Mentions) != 0 {
			t.Errorf("名前で呼んだ人がいないのに Mentions = %v", mnMentionIDs(s.Message))
		}
	})
	t.Run("50 人まで", func(t *testing.T) {
		w2 := mnNew(t)
		var all []int64
		for i := 0; i < 52; i++ {
			all = append(all, tAddMember(t, w2.pool, w2.chat))
		}
		s := w2.send(t, w2.a, w2.at(t, all...), w2.ids(t, all...))
		if got := len(w2.rows(t, s.Message.ID)); got != MentionLimit {
			t.Errorf("行の数 = %d、ほしいのは %d（50 人まで）", got, MentionLimit)
		}
		if got := len(s.Notify.Targets); got != MentionLimit {
			t.Errorf("通知の相手の数 = %d、ほしいのは %d", got, MentionLimit)
		}
		// ちょうど 50 人なら全員使う。
		s = w2.send(t, w2.a, w2.at(t, all[:50]...), w2.ids(t, all[:50]...))
		if got := len(w2.rows(t, s.Message.ID)); got != 50 {
			t.Errorf("ちょうど 50 人のときの行の数 = %d", got)
		}
	})
}

// =====================================================================
// @channel：チャンネルの本流・全員に行（by_name いいえ）・本人は入れない・通知は channel（名前も書いた人は mention）
//
// | 一覧                     | 結果 |
// | @channel                 | 本人以外の全員に行（いいえ）・通知 channel・数 1 |
// | @channel @b              | b は行（はい）・通知 mention。ほかは channel |
// | Channel が true だが本文にない・前が英数字 | ならない |
// | 本文にあるが Channel が false | ならない |
// | @Channel（大文字）       | なる |
// =====================================================================
func TestMentionChannel(t *testing.T) {
	w := mnNew(t)
	everyone := map[int64]bool{w.owner(): false, w.b: false, w.c: false}

	s := w.sendIn(t, w.conv, w.a, "@channel 会議です", MentionInput{Channel: true})
	if !s.Message.MentionsChannel {
		t.Error("MentionsChannel が false")
	}
	w.wantRows(t, "行", s.Message.ID, everyone)
	wantTargets(t, "通知", s.Notify, map[int64]string{w.owner(): NotifyReasonChannel, w.b: NotifyReasonChannel, w.c: NotifyReasonChannel})
	for _, u := range []int64{w.owner(), w.b, w.c} {
		w.wantCount(t, fmt.Sprintf("人 %d", u), u, w.conv, 1)
	}
	w.wantCount(t, "書いた a", w.a, w.conv, 0)
	if got, _ := mnFind(w.latest(t, w.b, w.conv), s.Message.ID); !got.MentionsChannel || len(got.Mentions) != 0 {
		t.Errorf("読み直し: MentionsChannel = %v・Mentions = %v（@channel だけなら名前の宛先は空）", got.MentionsChannel, got.Mentions)
	}

	// 名前も書いた人は mention。
	s = w.sendIn(t, w.conv, w.a, "@channel "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b), Channel: true})
	w.wantRows(t, "名前つきの行", s.Message.ID, map[int64]bool{w.owner(): false, w.b: true, w.c: false})
	wantTargets(t, "名前つきの通知", s.Notify, map[int64]string{w.owner(): NotifyReasonChannel, w.b: NotifyReasonMention, w.c: NotifyReasonChannel})
	w.wantCount(t, "b は同じメッセージで 1 つ増えるだけ（2 通目）", w.b, w.conv, 2)

	// 大文字・ならない書き方。
	s = w.sendIn(t, w.conv, w.a, "@Channel 大文字", MentionInput{Channel: true})
	if !s.Message.MentionsChannel || len(w.rows(t, s.Message.ID)) != 3 {
		t.Errorf("@Channel が使われない: %v・%v", s.Message.MentionsChannel, w.rows(t, s.Message.ID))
	}
	for name, tc := range map[string]struct {
		body string
		in   MentionInput
	}{
		"Channel が true だが本文にない": {"全員さん", MentionInput{Channel: true}},
		"前が英数字":                  {"a@channel", MentionInput{Channel: true}},
		"続きがある":                  {"@channels", MentionInput{Channel: true}},
		"本文にあるが Channel が false": {"@channel", MentionInput{}},
	} {
		s := w.sendIn(t, w.conv, w.a, tc.body, tc.in)
		if s.Message.MentionsChannel || len(w.rows(t, s.Message.ID)) != 0 || len(s.Notify.Targets) != 0 {
			t.Errorf("%s: @channel になってはいけない: %v・%v・%+v", name, s.Message.MentionsChannel, w.rows(t, s.Message.ID), s.Notify.Targets)
		}
	}
}

// =====================================================================
// 場面 11・61：DM の @channel・返信の @channel は、ただの文字。名前で呼ぶのは、返信でも使える
// =====================================================================
func TestMentionChannelNotInDMOrReply(t *testing.T) {
	d := dmsNew(t)
	s := d.mustSendWith(t, d.a, "@channel 見て", MentionInput{Channel: true})
	if s.Message.MentionsChannel || d.rowsOf(t, s.Message.ID) != 0 {
		t.Errorf("DM の @channel が使われた: %v・%v", s.Message.MentionsChannel, d.rowsOf(t, s.Message.ID))
	}
	for _, tg := range s.Notify.Targets {
		if tg.Reason == NotifyReasonChannel {
			t.Errorf("DM なのに channel の通知がある: %+v", s.Notify.Targets)
		}
	}

	w := mnNew(t)
	parent := w.send(t, w.owner(), "親", nil).Message
	r := w.replyIn(t, w.conv, w.a, parent.ID, "@channel 返信です "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b), Channel: true})
	if r.Message.MentionsChannel {
		t.Error("返信の @channel が使われた（MentionsChannel）")
	}
	w.wantRows(t, "返信の行（b だけ）", r.Message.ID, mnNamed(w.b))
	wantTargets(t, "返信の通知", r.Notify, map[int64]string{w.b: NotifyReasonMention})
	w.wantCount(t, "c（返信の @channel は数えない）", w.c, w.conv, 0)

	// 返信の中の @channel だけなら、何も起きない。
	r = w.replyIn(t, w.conv, w.a, parent.ID, "@channel だけ", MentionInput{Channel: true})
	if len(w.rows(t, r.Message.ID)) != 0 || len(r.Notify.Targets) != 0 {
		t.Errorf("返信の @channel だけで宛先ができた: %v・%+v", w.rows(t, r.Message.ID), r.Notify.Targets)
	}
}

// =====================================================================
// 場面 10・36・40・51・52・69：入っていない人・いなくなった人への @ は、ただの文字
//
// | 相手                                         | 結果 |
// | ワークスペースにいない人                     | 行なし・通知なし |
// | ワークスペースにいるが、そのチャンネルに入っていない人（プライベート・パブリックとも） | 同じ |
// | チャンネルから抜けた人                       | 同じ |
// | ワークスペースをやめた人・キックされた人     | 同じ |
// | 入っていないパブリックをのぞいている人       | 数も通知もない（@channel も届かない） |
// =====================================================================
func TestMentionNotMembers(t *testing.T) {
	w := mnNew(t)
	outsider := tNewUser(t, w.pool)
	notIn := tAddMember(t, w.pool, w.chat) // general には入っているが、下のチャンネルには入らない
	leftCh := tAddMember(t, w.pool, w.chat)
	leftWS := tAddMember(t, w.pool, w.chat)
	kicked := tAddMember(t, w.pool, w.chat)

	priv := w.newChannel(t, false, w.owner(), w.a, w.b, leftCh, leftWS, kicked)
	pub := w.newChannel(t, true, w.owner(), w.a, w.b, leftCh, leftWS, kicked)
	chSvc := channel.NewService(w.pool)
	for _, conv := range []int64{priv, pub} {
		if _, err := chSvc.Leave(context.Background(), leftCh, w.chat.wsID, conv); err != nil {
			t.Fatalf("チャンネルを抜けられません: %v", err)
		}
	}
	if _, err := w.ws.Leave(context.Background(), leftWS, w.chat.wsID, tKey()); err != nil {
		t.Fatal(err)
	}
	if _, err := w.ws.Kick(context.Background(), w.owner(), w.chat.wsID, kicked, tKey()); err != nil {
		t.Fatal(err)
	}

	everyoneGone := []int64{outsider, notIn, leftCh, leftWS, kicked}
	body := "@" + w.login(t, w.b) + " " + w.at(t, everyoneGone...)
	ids := w.ids(t, append([]int64{w.b}, everyoneGone...)...)
	for name, conv := range map[string]int64{"プライベート": priv, "パブリック": pub} {
		s := w.sendIn(t, conv, w.a, body, MentionInput{IDs: ids})
		w.wantRows(t, name+"の行（b だけ）", s.Message.ID, mnNamed(w.b))
		wantTargets(t, name+"の通知", s.Notify, map[int64]string{w.b: NotifyReasonMention})
		for _, u := range everyoneGone {
			w.wantCount(t, fmt.Sprintf("%s・人 %d", name, u), u, conv, 0)
		}
	}

	// @channel は、そのとき入っている人だけ。入っていないパブリックのメンバーには届かない（のぞいているだけ）。
	s := w.sendIn(t, pub, w.a, "@channel", MentionInput{Channel: true})
	w.wantRows(t, "パブリックの @channel の行", s.Message.ID, map[int64]bool{w.owner(): false, w.b: false})
	wantTargets(t, "パブリックの @channel の通知", s.Notify, map[int64]string{w.owner(): NotifyReasonChannel, w.b: NotifyReasonChannel})
	w.wantCount(t, "のぞいているだけの人", notIn, pub, 0)
}

// =====================================================================
// 場面 37・38・39・F-42「キック・やめたあと」（L-19）
//
// | 出来事                              | 結果 |
// | キックの前の @b                     | 行は残る。読み直すと b は active=false（ただの文字に戻る） |
// | キックされた b                      | 数はワークスペースごと出ない |
// | キックのあとの @b                   | 行なし・通知なし |
// | 入り直す（招待リンク）              | いなかった間のメンションは数えない。入ったあとの @b は数える |
// | 相手がいなくなった DM に送る        | 送れない（行も通知もない） |
// =====================================================================
func TestMentionAfterKickAndRejoin(t *testing.T) {
	w := mnNew(t)
	before := w.send(t, w.a, "kick 前 "+w.at(t, w.b), w.ids(t, w.b))
	w.wantCount(t, "キックの前", w.b, w.conv, 1)

	if _, err := w.ws.Kick(context.Background(), w.owner(), w.chat.wsID, w.b, tKey()); err != nil {
		t.Fatal(err)
	}
	w.wantCount(t, "キックのあと", w.b, w.conv, 0)

	// 行は残るが、読み直すと b は今いない人（active=false）。
	m, ok := mnFind(w.latest(t, w.a, w.conv), before.Message.ID)
	if !ok || len(m.Mentions) != 1 || m.Mentions[0].ID != w.b || m.Mentions[0].Active {
		t.Errorf("キックされた人の Mentions = %+v（active=false で残るはず）", m.Mentions)
	}

	after := w.send(t, w.a, "kick 後 "+w.at(t, w.b), w.ids(t, w.b))
	if len(w.rows(t, after.Message.ID)) != 0 || len(after.Notify.Targets) != 0 {
		t.Errorf("キックされた人が宛先になった: %v・%+v", w.rows(t, after.Message.ID), after.Notify.Targets)
	}
	// @channel も、いなくなった人には届かない。
	ch := w.sendIn(t, w.conv, w.a, "@channel", MentionInput{Channel: true})
	if _, has := w.rows(t, ch.Message.ID)[w.b]; has {
		t.Error("@channel がキックされた人に届いた")
	}

	// 入り直す。招待リンクの参加は httpapi のテストで確かめる（このテストの general は、プライベートに変えてあるため、
	// 招待リンクの「全員のチャンネルに入る」が使えない）。ここでは、入り直したあとの状態にする：
	// ワークスペースは active に戻り、会話の行は、そのときの last_seq から入る（Q-64）。
	if _, err := w.pool.Exec(context.Background(),
		`UPDATE workspace_members SET status = 'active' WHERE workspace_id = $1 AND user_id = $2`, w.chat.wsID, w.b); err != nil {
		t.Fatal(err)
	}
	if tCount(t, w.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.conv, w.b) == 0 {
		if _, err := w.pool.Exec(context.Background(),
			`INSERT INTO conversation_members (conversation_id, user_id, last_read_seq) SELECT $1, $2, last_seq FROM conversations WHERE id = $1`,
			w.conv, w.b); err != nil {
			t.Fatal(err)
		}
	}
	w.wantCount(t, "入り直した直後（いなかった間の分は数えない）", w.b, w.conv, 0)
	now := w.send(t, w.a, "入り直し後 "+w.at(t, w.b), w.ids(t, w.b))
	wantTargets(t, "入り直したあとの通知", now.Notify, map[int64]string{w.b: NotifyReasonMention})
	w.wantCount(t, "入り直したあとの @b", w.b, w.conv, 1)
}

// 場面 39：相手がいなくなった DM には送れないので、行も通知もできない。
func TestMentionDMPartnerGone(t *testing.T) {
	d := dmsNew(t)
	d.kick(t, d.b)
	before := tMsgCount(t, d.pool, d.conv)
	_, err := d.svc.SendWith(context.Background(), d.a, d.chat.wsID, d.conv, "@"+d.loginOf(t, d.b), tKey(), MentionInput{IDs: []string{d.loginOf(t, d.b)}})
	if !errors.Is(err, ErrPartnerGone) {
		t.Fatalf("err = %v、ほしいのは ErrPartnerGone", err)
	}
	if got := tMsgCount(t, d.pool, d.conv); got != before {
		t.Errorf("断ったのにメッセージが入った（%d → %d）", before, got)
	}
}

// =====================================================================
// 場面 28・29：編集（名前）
//
// | 編集                         | 行            | 通知の相手 | 数 |
// | 「@b」→「@b @c」             | b・c          | c だけ     | b 1・c 1 |
// | 「@b @c」→「@c」             | c             | なし       | b 0（減る）・c 1 |
// | 「@c」→「@b @c」（b を戻す） | b・c          | b だけ     | b 1 |
// | 同じ本文で保存               | 変わらない    | なし（Changed が false） | 変わらない |
// | 「…」→ @ を全部消す          | なし          | なし       | 0・0 |
// | 自分を足す                   | 自分の行は入る| 自分は通知しない | 自分 0 |
// =====================================================================
func TestMentionEditAddRemove(t *testing.T) {
	w := mnNew(t)
	m := w.send(t, w.a, "やあ "+w.at(t, w.b), w.ids(t, w.b)).Message

	e := w.edit(t, w.conv, w.a, m.ID, "やあ "+w.at(t, w.b, w.c), MentionInput{IDs: w.ids(t, w.b, w.c)})
	wantTargets(t, "c を足す", e.Notify, map[int64]string{w.c: NotifyReasonMention})
	w.wantRows(t, "c を足したあとの行", m.ID, mnNamed(w.b, w.c))
	if got := mnMentionIDs(e.Message); !slices.Equal(got, []int64{w.b, w.c}) {
		t.Errorf("編集の返事の Mentions = %v", got)
	}
	w.wantCount(t, "b", w.b, w.conv, 1)
	w.wantCount(t, "c", w.c, w.conv, 1)

	e = w.edit(t, w.conv, w.a, m.ID, "やあ "+w.at(t, w.c), MentionInput{IDs: w.ids(t, w.c)})
	wantTargets(t, "b を消す", e.Notify, map[int64]string{})
	w.wantRows(t, "b を消したあとの行", m.ID, mnNamed(w.c))
	w.wantCount(t, "消された b", w.b, w.conv, 0)
	w.wantCount(t, "残った c", w.c, w.conv, 1)

	e = w.edit(t, w.conv, w.a, m.ID, "やあ "+w.at(t, w.b, w.c), MentionInput{IDs: w.ids(t, w.b, w.c)})
	wantTargets(t, "b を戻す（行がなかったので、また通知）", e.Notify, map[int64]string{w.b: NotifyReasonMention})
	w.wantCount(t, "戻された b", w.b, w.conv, 1)

	// 同じ本文：何も変えない。
	e, err := w.svc.EditWith(context.Background(), w.a, w.chat.wsID, w.conv, m.ID, "やあ "+w.at(t, w.b, w.c), mnChangeSeq(t, w, m.ID), MentionInput{IDs: w.ids(t, w.b, w.c)})
	if err != nil {
		t.Fatalf("同じ本文の保存: %v", err)
	}
	if e.Changed || len(e.Notify.Targets) != 0 {
		t.Errorf("同じ本文なのに Changed = %v・通知 %+v", e.Changed, e.Notify.Targets)
	}
	w.wantRows(t, "同じ本文のあとの行", m.ID, mnNamed(w.b, w.c))

	// 自分を足す：行は入り、通知も数もない。
	e = w.edit(t, w.conv, w.a, m.ID, "やあ "+w.at(t, w.a, w.b, w.c), MentionInput{IDs: w.ids(t, w.a, w.b, w.c)})
	wantTargets(t, "自分を足す", e.Notify, map[int64]string{})
	w.wantRows(t, "自分を足したあとの行", m.ID, mnNamed(w.a, w.b, w.c))
	w.wantCount(t, "自分", w.a, w.conv, 0)

	// 全部消す。
	e = w.edit(t, w.conv, w.a, m.ID, "やあ", MentionInput{})
	wantTargets(t, "全部消す", e.Notify, map[int64]string{})
	w.wantRows(t, "全部消したあとの行", m.ID, map[int64]bool{})
	w.wantCount(t, "b", w.b, w.conv, 0)
	w.wantCount(t, "c", w.c, w.conv, 0)
	if got := mnMentionIDs(e.Message); len(got) != 0 {
		t.Errorf("全部消したのに Mentions = %v", got)
	}
}

// mnChangeSeq は、メッセージの今の版（編集を始めたときに画面が覚える数。Q-94）。
func mnChangeSeq(t *testing.T, w mnWorld, msg int64) int64 {
	t.Helper()
	var n int64
	if err := w.pool.QueryRow(context.Background(), `SELECT change_seq FROM messages WHERE id = $1`, msg).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// =====================================================================
// 場面 28（@channel の編集・Q-175）
//
// A. 「@channel @b」を送る → 行：オーナー・b（はい）・c（いいえ）
//
//	(1) あとから d が入る → 本文を直して @channel を残す：d には届かない・通知なし
//	(2) @c を足す：c は行（はい）に変わる・通知なし（もう届いている）
//	(3) @b を消して @channel は残す：b の行は残る（@channel で届いているため）・Mentions からは外れる・数はそのまま
//	(4) @channel を消す（@c は残す）：c だけ残る・MentionsChannel false・オーナー・b の数は 0
//	(5) @channel を足し直す：c（もう個人で宛先）を除く全員（オーナー・b・d）に通知
//
// B. 「@b」だけ送る → d が入る → 編集で @channel を足す：b を除く全員（オーナー・c・d）に通知
// =====================================================================
func TestMentionEditChannel(t *testing.T) {
	w := mnNew(t)
	m := w.sendIn(t, w.conv, w.a, "@channel "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b), Channel: true}).Message
	w.wantRows(t, "送ったあとの行", m.ID, map[int64]bool{w.owner(): false, w.b: true, w.c: false})

	d := tAddMember(t, w.pool, w.chat)
	in := func(ids ...int64) MentionInput { return MentionInput{IDs: w.ids(t, ids...), Channel: true} }

	e := w.edit(t, w.conv, w.a, m.ID, "@channel 直した "+w.at(t, w.b), in(w.b))
	wantTargets(t, "(1) @channel を残す", e.Notify, map[int64]string{})
	w.wantRows(t, "(1) 行（d は入らない）", m.ID, map[int64]bool{w.owner(): false, w.b: true, w.c: false})
	w.wantCount(t, "(1) d", d, w.conv, 0)

	e = w.edit(t, w.conv, w.a, m.ID, "@channel 直した "+w.at(t, w.b, w.c), in(w.b, w.c))
	wantTargets(t, "(2) @c を足す", e.Notify, map[int64]string{})
	w.wantRows(t, "(2) 行", m.ID, map[int64]bool{w.owner(): false, w.b: true, w.c: true})

	e = w.edit(t, w.conv, w.a, m.ID, "@channel 直した "+w.at(t, w.c), in(w.c))
	wantTargets(t, "(3) @b を消す", e.Notify, map[int64]string{})
	w.wantRows(t, "(3) 行（b は @channel で届いたまま）", m.ID, map[int64]bool{w.owner(): false, w.b: false, w.c: true})
	w.wantCount(t, "(3) b", w.b, w.conv, 1)
	if got := mnMentionIDs(e.Message); !slices.Equal(got, []int64{w.c}) {
		t.Errorf("(3) Mentions = %v、ほしいのは c だけ", got)
	}

	e = w.edit(t, w.conv, w.a, m.ID, "全員宛てをやめた "+w.at(t, w.c), MentionInput{IDs: w.ids(t, w.c)})
	wantTargets(t, "(4) @channel を消す", e.Notify, map[int64]string{})
	w.wantRows(t, "(4) 行", m.ID, mnNamed(w.c))
	if e.Message.MentionsChannel {
		t.Error("(4) @channel を消したのに MentionsChannel が true")
	}
	w.wantCount(t, "(4) オーナー", w.owner(), w.conv, 0)
	w.wantCount(t, "(4) b", w.b, w.conv, 0)

	e = w.edit(t, w.conv, w.a, m.ID, "@channel また全員宛て "+w.at(t, w.c), in(w.c))
	wantTargets(t, "(5) @channel を足し直す", e.Notify, map[int64]string{w.owner(): NotifyReasonChannel, w.b: NotifyReasonChannel, d: NotifyReasonChannel})
	w.wantRows(t, "(5) 行", m.ID, map[int64]bool{w.owner(): false, w.b: false, w.c: true, d: false})
	if !e.Message.MentionsChannel {
		t.Error("(5) MentionsChannel が false")
	}

	// B. 名前だけで送って、あとから @channel を足す。
	w2 := mnNew(t)
	m2 := w2.send(t, w2.a, "ひとり "+w2.at(t, w2.b), w2.ids(t, w2.b)).Message
	d2 := tAddMember(t, w2.pool, w2.chat)
	e = w2.edit(t, w2.conv, w2.a, m2.ID, "@channel 全員宛てにした "+w2.at(t, w2.b), MentionInput{IDs: w2.ids(t, w2.b), Channel: true})
	wantTargets(t, "B @channel を足す", e.Notify, map[int64]string{w2.owner(): NotifyReasonChannel, w2.c: NotifyReasonChannel, d2: NotifyReasonChannel})
	w2.wantRows(t, "B 行", m2.ID, map[int64]bool{w2.owner(): false, w2.b: true, w2.c: false, d2: false})
}

// =====================================================================
// 場面 18・30：消したら、行も mentions_channel も消え、数から消える（2 回目の削除も同じ）
// =====================================================================
func TestMentionDelete(t *testing.T) {
	w := mnNew(t)
	named := w.send(t, w.a, w.at(t, w.b), w.ids(t, w.b)).Message
	all := w.sendIn(t, w.conv, w.a, "@channel", MentionInput{Channel: true}).Message
	w.wantCount(t, "消す前の b", w.b, w.conv, 2)

	del := func(id int64) {
		t.Helper()
		if _, err := w.svc.Delete(context.Background(), w.a, w.chat.wsID, w.conv, id); err != nil {
			t.Fatalf("消せません: %v", err)
		}
	}
	del(named.ID)
	w.wantRows(t, "名前の削除のあと", named.ID, map[int64]bool{})
	w.wantCount(t, "名前を消したあとの b", w.b, w.conv, 1)

	del(all.ID)
	del(all.ID) // 2 回目
	w.wantRows(t, "@channel の削除のあと", all.ID, map[int64]bool{})
	w.wantCount(t, "@channel も消したあとの b", w.b, w.conv, 0)
	w.wantCount(t, "オーナー", w.owner(), w.conv, 0)
	if tCount(t, w.pool, `SELECT count(*) FROM messages WHERE id = $1 AND mentions_channel`, all.ID) != 0 {
		t.Error("消したメッセージの mentions_channel が残っている")
	}
	// 本流の読み込みに、消したメッセージは出ない（返信が残らない限り）。
	if _, ok := mnFind(w.latest(t, w.b, w.conv), all.ID); ok {
		t.Error("消したメッセージが本流に出ている")
	}
}

// =====================================================================
// 場面 14・16・18・19・50・52・F-42「数え方」・Q-158・Q-167
//
// | 出来事                                         | 結果 |
// | @b を 2 通・メンションなしを 1 通              | MentionCount 2・Count 3 |
// | 1 通目まで既読にする                           | MentionCount 1 |
// | 全部既読                                       | 0（会話が返事に入らない） |
// | 関わっていないスレッドの返信で @b              | MentionCount 1・Count は増えない（Q-167）。既読で消える |
// | b 自身が書いたメッセージの @b                  | 数えない |
// | 101 通の @b                                    | 100 で止まる |
// | DM の @                                        | DM の MentionCount は 0（未読の数に入っているため） |
// =====================================================================
func TestMentionCountRules(t *testing.T) {
	w := mnNew(t)
	first := w.send(t, w.a, "1 "+w.at(t, w.b), w.ids(t, w.b)).Message
	w.send(t, w.a, "2 "+w.at(t, w.b), w.ids(t, w.b))
	w.send(t, w.a, "3 メンションなし", nil)

	list, err := w.svc.Unread(context.Background(), w.b)
	if err != nil {
		t.Fatal(err)
	}
	c, ok := unrFind(list, w.conv)
	if !ok || c.MentionCount != 2 || c.Count != 3 {
		t.Errorf("b の数 = %+v（あり %v）、ほしいのは MentionCount 2・Count 3", c, ok)
	}
	if _, err := w.svc.Read(context.Background(), w.b, w.chat.wsID, w.conv, first.Seq); err != nil {
		t.Fatal(err)
	}
	w.wantCount(t, "1 通目まで既読", w.b, w.conv, 1)
	if _, err := w.svc.Read(context.Background(), w.b, w.chat.wsID, w.conv, tLastSeq(t, w.pool, w.conv)); err != nil {
		t.Fatal(err)
	}
	w.wantCount(t, "全部既読", w.b, w.conv, 0)
	if l, _ := w.svc.Unread(context.Background(), w.b); func() bool { _, ok := unrFind(l, w.conv); return ok }() {
		t.Error("全部既読なのに、会話が返事に入っている")
	}

	// 関わっていないスレッドの返信：メンションの数には入るが、未読の数（Count）には入らない。
	parent := w.send(t, w.owner(), "スレッドの親", nil).Message
	w.send(t, w.a, "区切り", nil)
	if _, err := w.svc.Read(context.Background(), w.b, w.chat.wsID, w.conv, tLastSeq(t, w.pool, w.conv)); err != nil {
		t.Fatal(err)
	}
	w.replyIn(t, w.conv, w.a, parent.ID, "返信 "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b)})
	list, _ = w.svc.Unread(context.Background(), w.b)
	c, ok = unrFind(list, w.conv)
	if !ok || c.MentionCount != 1 || c.Count != 0 {
		t.Errorf("関わっていないスレッドの返信: %+v（あり %v）、ほしいのは MentionCount 1・Count 0", c, ok)
	}
	if _, err := w.svc.Read(context.Background(), w.b, w.chat.wsID, w.conv, tLastSeq(t, w.pool, w.conv)); err != nil {
		t.Fatal(err)
	}
	w.wantCount(t, "返信のメンションも、既読で消える", w.b, w.conv, 0)

	// 自分が書いたメッセージの自分への @ は、数えない（行は入る）。
	own := w.send(t, w.b, w.at(t, w.b), w.ids(t, w.b)).Message
	w.wantRows(t, "自分への @ の行", own.ID, mnNamed(w.b))
	w.wantCount(t, "自分が書いた @b", w.b, w.conv, 0)

	// 100 で止まる。
	w2 := mnNew(t)
	for i := 0; i < UnreadCountLimit+1; i++ {
		w2.send(t, w2.a, fmt.Sprintf("%d %s", i, w2.at(t, w2.b)), w2.ids(t, w2.b))
	}
	w2.wantCount(t, "101 通", w2.b, w2.conv, UnreadCountLimit)

	// DM の @ は、メンションの数に入れない（DM の未読の数に入っているため）。
	d := dmsNew(t)
	d.mustSendWith(t, d.a, "@"+d.loginOf(t, d.b), MentionInput{IDs: []string{d.loginOf(t, d.b)}})
	dl, _ := d.svc.Unread(context.Background(), d.b)
	dc, ok := unrFind(dl, d.conv)
	if !ok || dc.Count != 1 || dc.MentionCount != 0 {
		t.Errorf("DM の数 = %+v（あり %v）、ほしいのは Count 1・MentionCount 0（二重に足さない）", dc, ok)
	}
}

// =====================================================================
// 場面 59（と Q-167）：返信で @ された人には、スレッドの親が「返信にメンションあり」になる
//
// | 出来事                       | b が見る親 | c が見る親 | 返信を書いた a が見る親 |
// | a が親に「@b」と返信         | true       | false      | false |
// | 編集で @b を消す             | false      | false      | false |
// | 編集で @b を戻す             | true       | false      | false |
// | 返信を消す                   | false      | false      | false |
// | b が自分に @b と返信         | false（自分の返信は除く） |  |  |
// =====================================================================
func TestMentionReplyMentionsMe(t *testing.T) {
	w := mnNew(t)
	parent := w.send(t, w.owner(), "親", nil).Message
	flag := func(viewer int64) bool {
		t.Helper()
		m, ok := mnFind(w.latest(t, viewer, w.conv), parent.ID)
		if !ok {
			t.Fatal("親が本流に出ない")
		}
		return m.ReplyMentionsMe
	}
	want := func(label string, b, c, a bool) {
		t.Helper()
		if flag(w.b) != b || flag(w.c) != c || flag(w.a) != a {
			t.Errorf("%s: b・c・a の ReplyMentionsMe = %v・%v・%v、ほしいのは %v・%v・%v", label, flag(w.b), flag(w.c), flag(w.a), b, c, a)
		}
	}
	want("返信の前", false, false, false)
	r := w.replyIn(t, w.conv, w.a, parent.ID, "返信 "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b)})
	want("返信のあと", true, false, false)

	w.edit(t, w.conv, w.a, r.Message.ID, "返信（直した）", MentionInput{})
	want("編集で @b を消した", false, false, false)
	w.edit(t, w.conv, w.a, r.Message.ID, "返信 "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b)})
	want("編集で @b を戻した", true, false, false)

	// スレッドの返信の中にも宛先が出る。
	page, err := w.svc.Thread(context.Background(), w.b, w.chat.wsID, w.conv, parent.ID)
	if err != nil || len(page.Messages) != 1 || !slices.Equal(mnMentionIDs(page.Messages[0]), []int64{w.b}) {
		t.Errorf("スレッドの返信の Mentions: %v（%v）", page.Messages, err)
	}

	if _, err := w.svc.Delete(context.Background(), w.a, w.chat.wsID, w.conv, r.Message.ID); err != nil {
		t.Fatal(err)
	}
	want("返信を消した", false, false, false)

	// 自分の返信の自分への @ は、親の印にしない。
	w.replyIn(t, w.conv, w.b, parent.ID, "自分 "+w.at(t, w.b), MentionInput{IDs: w.ids(t, w.b)})
	want("b が自分に @b", false, false, false)
}

// =====================================================================
// 場面 24（サーバーの側）：通知の相手（F-42「ブラウザの通知」・Q-165）
//
// | 会話・出来事                                           | 通知の相手 |
// | DM：a が本流に送る                                     | b（理由 dm）。a は入らない |
// | DM：a が自分の親に返信（b は関わっていない）           | なし |
// | DM：a が自分の親に @b つきで返信                       | b（メンションがあれば出す） |
// | DM：b が a の親に返信                                  | a（a が親を書いた） |
// | DM：b が返信したあと、a がもう 1 つ返信                | b（b が返信したことがある） |
// | チャンネル：メンションのない本流・返信                 | なし |
// =====================================================================
func TestMentionNotifyTargetsDM(t *testing.T) {
	d := dmsNew(t)
	bLogin := d.loginOf(t, d.b)

	s := d.mustSendWith(t, d.a, "こんにちは", MentionInput{})
	wantTargets(t, "DM の本流", s.Notify, map[int64]string{d.b: NotifyReasonDM})
	if s.Notify.Kind != "dm" {
		t.Errorf("DM の通知の種類 = %q", s.Notify.Kind)
	}
	parent := s.Message

	r := d.replyAs(t, d.a, parent.ID, "ひとりごと", MentionInput{})
	wantTargets(t, "b が関わっていないスレッドの返信", r.Notify, map[int64]string{})

	r = d.replyAs(t, d.a, parent.ID, "@"+bLogin+" 見て", MentionInput{IDs: []string{bLogin}})
	wantTargets(t, "メンションつきの返信", r.Notify, map[int64]string{d.b: ""})

	r = d.replyAs(t, d.b, parent.ID, "返信です", MentionInput{})
	wantTargets(t, "b が a の親に返信", r.Notify, map[int64]string{d.a: NotifyReasonDM})

	r = d.replyAs(t, d.a, parent.ID, "もう 1 つ", MentionInput{})
	wantTargets(t, "b が返信したことのあるスレッド", r.Notify, map[int64]string{d.b: NotifyReasonDM})

	// チャンネルは、メンションがなければ通知しない。
	w := mnNew(t)
	m := w.send(t, w.a, "ふつうの文", nil)
	wantTargets(t, "チャンネルの本流", m.Notify, map[int64]string{})
	rr := w.replyIn(t, w.conv, w.b, m.Message.ID, "ふつうの返信", MentionInput{})
	wantTargets(t, "チャンネルの返信", rr.Notify, map[int64]string{})
}

// =====================================================================
// 場面 33：同じ合言葉の 2 回目は、宛先を作り直さず、通知もしない
// =====================================================================
func TestMentionReplay(t *testing.T) {
	w := mnNew(t)
	key := tKey()
	in := MentionInput{IDs: w.ids(t, w.b), Channel: true}
	body := "@channel " + w.at(t, w.b)
	first, err := w.svc.SendWith(context.Background(), w.a, w.chat.wsID, w.conv, body, key, in)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Notify.Targets) != 3 {
		t.Fatalf("1 回目の通知の相手 = %+v", first.Notify.Targets)
	}
	rowsBefore := w.rows(t, first.Message.ID)

	for name, again := range map[string]MentionInput{"同じ一覧": in, "別の一覧": {}} {
		second, err := w.svc.SendWith(context.Background(), w.a, w.chat.wsID, w.conv, body, key, again)
		if err != nil {
			t.Fatalf("%s の 2 回目: %v", name, err)
		}
		if !second.Replayed || second.Message.ID != first.Message.ID {
			t.Errorf("%s: 2 回目 Replayed = %v・番号 %d（前は %d）", name, second.Replayed, second.Message.ID, first.Message.ID)
		}
		if len(second.Notify.Targets) != 0 {
			t.Errorf("%s: 2 回目に通知の相手がいる: %+v", name, second.Notify.Targets)
		}
		w.wantRows(t, name+"の 2 回目のあとの行", first.Message.ID, rowsBefore)
		if !slices.Equal(mnMentionIDs(second.Message), []int64{w.b}) || !second.Message.MentionsChannel {
			t.Errorf("%s: 2 回目の返事の宛先 = %v・%v（1 回目と同じ形のはず）", name, mnMentionIDs(second.Message), second.Message.MentionsChannel)
		}
	}
	w.wantCount(t, "b の数は 1 通分のまま", w.b, w.conv, 1)
}

// =====================================================================
// 場面 60：2 つのタブが同時に同じメッセージを編集する（片方が @ を足す・片方が消す）
// 勝ったほうの本文のとおりの行だけが残る（本文と行が食いちがわない）。版が古いほうは断られる（Q-94）。
// =====================================================================
func TestMentionEditRace(t *testing.T) {
	for round := 0; round < 8; round++ {
		w := mnNew(t)
		m := w.send(t, w.a, "元 "+w.at(t, w.b), w.ids(t, w.b)).Message
		addBody := "足した " + w.at(t, w.b, w.c)
		delBody := "消した"

		var wg sync.WaitGroup
		start := make(chan struct{})
		errs := make([]error, 2)
		for i, tc := range []struct {
			body string
			in   MentionInput
		}{{addBody, MentionInput{IDs: w.ids(t, w.b, w.c)}}, {delBody, MentionInput{}}} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, errs[i] = w.svc.EditWith(context.Background(), w.a, w.chat.wsID, w.conv, m.ID, tc.body, 0, tc.in)
			}()
		}
		close(start)
		wg.Wait()

		ok := 0
		for _, err := range errs {
			var conflict *EditConflictError
			switch {
			case err == nil:
				ok++
			case errors.As(err, &conflict):
			default:
				t.Fatalf("round %d: 想定外のエラー: %v", round, err)
			}
		}
		if ok != 1 {
			t.Fatalf("round %d: 成功 %d 件（版が同じ 2 つの編集は、1 つだけ成功するはず）", round, ok)
		}
		var body string
		if err := w.pool.QueryRow(context.Background(), `SELECT body FROM messages WHERE id = $1`, m.ID).Scan(&body); err != nil {
			t.Fatal(err)
		}
		switch body {
		case addBody:
			w.wantRows(t, fmt.Sprintf("round %d: 足したほう", round), m.ID, mnNamed(w.b, w.c))
			w.wantCount(t, "足したほうの c", w.c, w.conv, 1)
		case delBody:
			w.wantRows(t, fmt.Sprintf("round %d: 消したほう", round), m.ID, map[int64]bool{})
			w.wantCount(t, "消したほうの b", w.b, w.conv, 0)
		default:
			t.Fatalf("round %d: 本文 = %q（どちらでもない）", round, body)
		}
	}
}
