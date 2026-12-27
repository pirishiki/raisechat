package message

// 未読の読み（DB 設計書 5.6）の表 2・表 5・表 4 の一部を、本物のサービスで作って Unread を動かすテスト。
// ほしい値は表と設計書（F-41・F-42・Q-153〜Q-177）から決める。unread.go の SQL は写さない。

import (
	"context"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/testconn"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

type unreadFmEnv struct {
	svc  *Service
	ws   *workspace.Service
	pool *pgxpool.Pool
}

func unreadFmOpen(t *testing.T) unreadFmEnv {
	t.Helper()
	svc, ws, pool := tOpen(t)
	return unreadFmEnv{svc, ws, pool}
}

// unreadFmW は、見る人 me・ほかの人 x（書き手）・3 人目 b と、会話 1 つ。
type unreadFmW struct {
	unreadFmEnv
	t               *testing.T
	wsID, conv      int64
	owner, me, x, b int64
	dm              bool
	login           map[int64]string
}

func (e unreadFmEnv) world(t *testing.T, dm bool) *unreadFmW {
	t.Helper()
	c := tNewChat(t, e.ws, e.pool)
	w := &unreadFmW{unreadFmEnv: e, t: t, wsID: c.wsID, conv: c.convID, owner: c.ownerID, dm: dm, login: map[int64]string{}}
	w.me = tAddMember(t, e.pool, c)
	w.x = tAddMember(t, e.pool, c)
	w.b = tAddMember(t, e.pool, c)
	for _, u := range []int64{w.owner, w.me, w.x, w.b} {
		var s string
		if err := e.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id=$1`, u).Scan(&s); err != nil {
			t.Fatal(err)
		}
		w.login[u] = s
	}
	if dm {
		s, err := e.ws.StartDM(context.Background(), w.me, w.wsID, w.x)
		if err != nil {
			t.Fatal(err)
		}
		w.conv = s.ConversationID
	}
	return w
}

func (w *unreadFmW) send(uid int64, body string, in MentionInput) Message {
	w.t.Helper()
	s, err := w.svc.SendWith(context.Background(), uid, w.wsID, w.conv, body, tKey(), in)
	if err != nil {
		w.t.Fatalf("送れません: %v", err)
	}
	return s.Message
}

func (w *unreadFmW) reply(uid, parent int64, body string, in MentionInput) Message {
	w.t.Helper()
	s, err := w.svc.ReplyWith(context.Background(), uid, w.wsID, w.conv, parent, body, tKey(), in)
	if err != nil {
		w.t.Fatalf("返信できません: %v", err)
	}
	return s.Message
}

func (w *unreadFmW) del(uid, id int64) {
	w.t.Helper()
	if _, err := w.svc.Delete(context.Background(), uid, w.wsID, w.conv, id); err != nil {
		w.t.Fatalf("消せません: %v", err)
	}
}

func (w *unreadFmW) read(uid, seq int64) {
	w.t.Helper()
	if _, err := w.svc.Read(context.Background(), uid, w.wsID, w.conv, seq); err != nil {
		w.t.Fatalf("既読にできません: %v", err)
	}
}

func unreadFmList(t *testing.T, svc *Service, uid int64) []UnreadWorkspace {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	got, err := svc.Unread(ctx, uid)
	if err != nil {
		t.Fatalf("未読を読めません: %v", err)
	}
	return got
}

func unreadFmFind(list []UnreadWorkspace, conv int64) (UnreadConversation, bool) {
	for _, ws := range list {
		for _, c := range ws.Conversations {
			if c.ConversationID == conv {
				return c, true
			}
		}
	}
	return UnreadConversation{}, false
}

// ---------------------------------------------------------------------------
// 表 2
// ---------------------------------------------------------------------------

var unreadFmKinds = []string{"なし", "ほかの人だけ", "自分だけ", "自分とほかの人", "@channel", "名前と@channel"}

// 表 2 の値（チャンネル未読・チャンネルメンション・DM未読・DMメンション）。
var unreadFmTable = map[int][4]int{
	1: {1, 1, 1, 0}, 2: {0, 1, 0, 1}, 3: {0, 1, 0, 1}, 4: {1, 1, 1, 0}, 5: {1, 1, 1, 0},
	6: {1, 1, 1, 0}, 7: {1, 1, 1, 0}, 8: {1, 1, 1, 0}, 9: {1, 1, 1, 0}, 10: {1, 1, 1, 0},
}

type unreadFmCase struct {
	shape  int    // 1〜10
	dm     bool   //
	kind   string // メンションの種類
	writer string // "今のメンバー" "やめた" "キックされた" "自分"
	after  string // "" "消された" "読んだ所以前"
	edit   bool   // メンションを、あとの編集で足す
}

type unreadFmObs struct {
	present            bool
	c                  UnreadConversation
	wantRead, wantLast int64
	rowsMine, rowsAll  int
	wantMine           int // 作ったときに自分の行があるはずか
	wantKind           string
}

func (w *unreadFmW) mention(kind string, writer int64) (string, MentionInput) {
	other := w.b
	others := []int64{w.b}
	if w.dm {
		// DM は、相手（x）の名前だけが宛先になる。3 人目 b は会話にいないので行ができない。
		others = []int64{w.x, w.b}
		other = w.x
	}
	var ids []int64
	ch := false
	switch kind {
	case "ほかの人だけ":
		ids = others
	case "自分だけ":
		ids = []int64{w.me}
	case "自分とほかの人":
		ids = []int64{w.me, other}
	case "@channel":
		ch = true
	case "名前と@channel":
		ids, ch = []int64{w.me}, true
	}
	body := "本文"
	in := MentionInput{Channel: ch}
	for _, id := range ids {
		body += " @" + w.login[id]
		in.IDs = append(in.IDs, w.login[id])
	}
	if ch {
		body += " @channel"
	}
	return body, in
}

func (e unreadFmEnv) build(t *testing.T, k unreadFmCase) unreadFmObs {
	t.Helper()
	ctx := context.Background()
	w := e.world(t, k.dm)
	writer := w.x
	if k.writer == "自分" {
		writer = w.me
	}
	// 親を書く「ほかの人」（チャンネルは b、DM は相手）。
	other := w.b
	if k.dm {
		other = w.x
	}
	var parent, parentAuthor int64
	body, in := w.mention(k.kind, writer)
	sendBody, sendIn := body, in
	if k.edit {
		sendBody, sendIn = "直す前", MentionInput{}
	}
	mkParent := func(author int64) {
		parentAuthor = author
		parent = w.send(author, "親", MentionInput{}).ID
	}
	switch k.shape {
	case 1:
	case 2, 3:
		mkParent(other)
	case 4, 5:
		mkParent(w.me)
	case 6, 7:
		mkParent(other)
		w.reply(w.me, parent, "自分の返信", MentionInput{})
	case 8, 9:
		mkParent(other)
		r := w.reply(w.me, parent, "自分の返信", MentionInput{})
		w.del(w.me, r.ID)
	case 10:
		mkParent(w.me)
		w.reply(w.me, parent, "自分の返信", MentionInput{})
	}
	var target Message
	if k.shape == 1 {
		target = w.send(writer, sendBody, sendIn)
	} else {
		target = w.reply(writer, parent, sendBody, sendIn)
	}
	if k.edit {
		if _, err := w.svc.EditWith(ctx, writer, w.wsID, w.conv, target.ID, body, target.ChangeSeq, in); err != nil {
			t.Fatalf("編集できません: %v", err)
		}
	}
	if k.shape == 3 || k.shape == 5 || k.shape == 7 || k.shape == 9 {
		w.del(parentAuthor, parent)
	}
	obs := unreadFmObs{wantKind: "channel"}
	if k.dm {
		obs.wantKind = "dm"
	}
	named := k.kind == "自分だけ" || k.kind == "自分とほかの人" || k.kind == "名前と@channel"
	byChannel := (k.kind == "@channel" || k.kind == "名前と@channel") && !k.dm && k.shape == 1 && writer != w.me
	if named || byChannel {
		obs.wantMine = 1
	}
	obs.rowsMine = tCount(t, e.pool, `SELECT count(*) FROM mentions WHERE message_id=$1 AND user_id=$2`, target.ID, w.me)
	obs.rowsAll = tCount(t, e.pool, `SELECT count(*) FROM mentions WHERE message_id=$1`, target.ID)
	if k.kind == "@channel" && (k.dm || k.shape != 1) && obs.rowsAll != 0 {
		t.Errorf("返信・DM の @channel なのに、行が %d 個できた（%+v）", obs.rowsAll, k)
	}
	if obs.rowsMine != obs.wantMine {
		t.Errorf("用意：自分の行 = %d、ほしいのは %d（%+v）", obs.rowsMine, obs.wantMine, k)
	}
	switch k.after {
	case "消された":
		w.del(writer, target.ID)
		if n := tCount(t, e.pool, `SELECT count(*) FROM mentions WHERE message_id=$1`, target.ID); n != 0 {
			t.Errorf("消したのに、行が %d 個残った（%+v）", n, k)
		}
	}
	switch k.writer {
	case "やめた":
		if _, err := e.ws.Leave(ctx, w.x, w.wsID, tKey()); err != nil {
			t.Fatalf("やめられません: %v", err)
		}
	case "キックされた":
		if _, err := e.ws.Kick(ctx, w.owner, w.wsID, w.x, tKey()); err != nil {
			t.Fatalf("キックできません: %v", err)
		}
	}
	obs.wantRead = target.Seq - 1
	if k.after == "読んだ所以前・後ろあり" {
		// 会話の最後より手前まで読んだ形にする（後ろの発言は自分のものなので数えない）。
		w.send(w.me, "後ろの自分の発言", MentionInput{})
	}
	if strings.HasPrefix(k.after, "読んだ所以前") {
		obs.wantRead = target.Seq
	}
	w.read(w.me, obs.wantRead)
	obs.wantLast = tLastSeq(t, e.pool, w.conv)
	list := unreadFmList(t, e.svc, w.me)
	if len(list) != 1 || list[0].WorkspaceID != w.wsID {
		t.Fatalf("ワークスペースがちがう: %+v", list)
	}
	obs.c, obs.present = unreadFmFind(list, w.conv)
	for _, c := range list[0].Conversations {
		if c.ConversationID != w.conv {
			t.Errorf("ほかの会話が返った: %+v", c)
		}
	}
	return obs
}

func TestUnreadForms(t *testing.T) {
	e := unreadFmOpen(t)
	for shape := 1; shape <= 13; shape++ {
		for _, dm := range []bool{false, true} {
			conv := map[bool]string{false: "チャンネル", true: "DM"}[dm]
			t.Run(fmt.Sprintf("形%d/%s", shape, conv), func(t *testing.T) {
				t.Parallel()
				unreadFmShape(t, e, shape, dm)
			})
		}
	}
}

// unreadFmShape は、形 1 つ・会話の種類 1 つの、未読とメンションの 2 マス。
func unreadFmShape(t *testing.T, e unreadFmEnv, shape int, dm bool) {
	cache := map[unreadFmCase]unreadFmObs{}
	get := func(t *testing.T, k unreadFmCase) unreadFmObs {
		t.Helper()
		if o, ok := cache[k]; ok {
			return o
		}
		o := e.build(t, k)
		cache[k] = o
		return o
	}
	check := func(t *testing.T, k unreadFmCase, col int, wantUnread, wantMention int) {
		t.Helper()
		o := get(t, k)
		if col == 0 && o.c.Count != wantUnread {
			t.Errorf("未読 = %d、ほしいのは %d（%+v）", o.c.Count, wantUnread, k)
		}
		if col == 1 && o.c.MentionCount != wantMention {
			t.Errorf("メンション = %d、ほしいのは %d（%+v）", o.c.MentionCount, wantMention, k)
		}
		if o.present != (wantUnread > 0 || wantMention > 0) {
			t.Errorf("会話が返る = %v、ほしいのは未読 %d・メンション %d（%+v）", o.present, wantUnread, wantMention, k)
		}
		if o.present && (o.c.Kind != o.wantKind || o.c.ReadSeq != o.wantRead || o.c.LastSeq != o.wantLast) {
			t.Errorf("返事の中身 = %+v、ほしいのは kind %s・read %d・last %d", o.c, o.wantKind, o.wantRead, o.wantLast)
		}
	}
	base := 0
	if dm {
		base = 2
	}
	for col, colName := range []string{"未読", "メンション"} {
		t.Run(colName, func(t *testing.T) {
			if shape <= 10 {
				v := unreadFmTable[shape]
				for _, kind := range unreadFmKinds {
					for _, variant := range []string{"今のメンバー", "やめた", "キックされた", "編集で足す"} {
						k := unreadFmCase{shape: shape, dm: dm, kind: kind, writer: variant}
						if variant == "編集で足す" {
							k.writer, k.edit = "今のメンバー", true
						}
						t.Run(kind+"/"+variant, func(t *testing.T) {
							o := get(t, k)
							mn := 0
							if o.wantMine == 1 {
								mn = v[base+1]
							}
							check(t, k, col, v[base], mn)
						})
					}
				}
				return
			}
			for src := 1; src <= 10; src++ {
				for _, kind := range unreadFmKinds {
					k := unreadFmCase{shape: src, dm: dm, kind: kind, writer: "今のメンバー"}
					switch shape {
					case 11:
						k.writer = "自分"
					case 12:
						k.after = "消された"
					case 13:
						k.after = "読んだ所以前"
					}
					t.Run(fmt.Sprintf("元%d/%s", src, kind), func(t *testing.T) { check(t, k, col, 0, 0) })
					if shape == 13 {
						k2 := k
						k2.after = "読んだ所以前・後ろあり"
						t.Run(fmt.Sprintf("元%d/%s/後ろあり", src, kind), func(t *testing.T) { check(t, k2, col, 0, 0) })
					}
				}
			}
		})
	}
}

// ---------------------------------------------------------------------------
// 表 5
// ---------------------------------------------------------------------------

// bulk は、n 件を続きの通し番号で入れて、id を返す（本文は適当）。parent 0 は本流。
func (w *unreadFmW) bulk(author int64, n int, parent int64) []int64 {
	w.t.Helper()
	rows, err := w.pool.Query(context.Background(), `
		WITH c AS (UPDATE conversations SET last_seq = last_seq + $2::bigint WHERE id = $1 RETURNING last_seq - $2::bigint AS base),
		ins AS (
		  INSERT INTO messages (conversation_id, seq, user_id, parent_id, body, client_key, sent_body_sha256)
		  SELECT $1, c.base + g, $3, NULLIF($4::bigint, 0), 'b', 'ufm-' || gen_random_uuid(), sha256(convert_to('b', 'UTF8'))
		    FROM c, generate_series(1, $2::bigint) g
		  RETURNING id, seq)
		SELECT id FROM ins ORDER BY seq`, w.conv, n, author, parent)
	if err != nil {
		w.t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil || len(ids) != n {
		w.t.Fatalf("入れられません: %d 件 %v", len(ids), err)
	}
	return ids
}

func (w *unreadFmW) exec(sql string, args ...any) {
	w.t.Helper()
	if _, err := w.pool.Exec(context.Background(), sql, args...); err != nil {
		w.t.Fatal(err)
	}
}

func (w *unreadFmW) mentionRows(user int64, ids []int64) {
	w.t.Helper()
	w.exec(`INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
	        SELECT id, $2, true, false, conversation_id, seq FROM messages WHERE id = ANY($1)`, ids, user)
}

func (w *unreadFmW) want(label string, unread, mention int) {
	w.t.Helper()
	c, ok := unreadFmFind(unreadFmList(w.t, w.svc, w.me), w.conv)
	if ok != (unread > 0 || mention > 0) || c.Count != unread || c.MentionCount != mention {
		w.t.Errorf("%s: 返る=%v 未読=%d メンション=%d、ほしいのは 未読=%d メンション=%d", label, ok, c.Count, c.MentionCount, unread, mention)
	}
}

func TestUnreadFormsB(t *testing.T) {
	e := unreadFmOpen(t)
	steps := [][2]int{{0, 0}, {1, 1}, {99, 99}, {100, 100}, {101, 100}, {250, 100}}
	both := []bool{false, true}
	t.Run("B1", func(t *testing.T) {
		for _, dm := range both {
			for _, s := range steps {
				w := e.world(t, dm)
				if s[0] > 0 {
					w.bulk(w.x, s[0], 0)
				}
				w.want(fmt.Sprintf("dm=%v 本流 %d", dm, s[0]), s[1], 0)
				// 関わっているスレッドの返信だけでも同じ。
				w2 := e.world(t, dm)
				p := w2.send(w2.me, "親", MentionInput{})
				w2.read(w2.me, p.Seq)
				if s[0] > 0 {
					w2.bulk(w2.x, s[0], p.ID)
				}
				w2.want(fmt.Sprintf("dm=%v 返信 %d", dm, s[0]), s[1], 0)
			}
		}
	})
	t.Run("B2", func(t *testing.T) {
		for _, dm := range both {
			for _, s := range steps {
				w := e.world(t, dm)
				p := w.send(w.x, "親", MentionInput{})
				w.read(w.me, p.Seq)
				if s[0] > 0 {
					// 1 件は本物の返信、残りはまとめて入れる。
					body, in := w.mention("自分だけ", w.x)
					w.reply(w.x, p.ID, body, in)
					if s[0] > 1 {
						w.mentionRows(w.me, w.bulk(w.x, s[0]-1, p.ID))
					}
				}
				w.want(fmt.Sprintf("dm=%v %d", dm, s[0]), 0, s[1])
			}
		}
	})
	t.Run("B3", func(t *testing.T) {
		for _, dm := range both {
			t.Run(fmt.Sprintf("自分の発言101/dm=%v", dm), func(t *testing.T) {
				w := e.world(t, dm)
				w.bulk(w.me, 101, 0)
				w.send(w.x, "ほか", MentionInput{})
				w.want("自分101", 1, 0)
			})
			t.Run(fmt.Sprintf("消された101/dm=%v", dm), func(t *testing.T) {
				w := e.world(t, dm)
				ids := w.bulk(w.x, 101, 0)
				w.mentionRows(w.me, ids) // 行が残っていても数えない
				w.exec(`UPDATE messages SET body='', deleted_at=now(), sent_body_sha256=NULL WHERE id=ANY($1)`, ids)
				w.send(w.x, "ほか", MentionInput{})
				w.want("消し101", 1, 0)
			})
			t.Run(fmt.Sprintf("関わらない返信101/dm=%v", dm), func(t *testing.T) {
				w := e.world(t, dm)
				p := w.send(w.x, "親", MentionInput{})
				w.read(w.me, p.Seq)
				w.bulk(w.x, 101, p.ID)
				w.send(w.x, "ほか", MentionInput{})
				w.want("返信101", 1, 0)
			})
			t.Run(fmt.Sprintf("数えないメンション101/dm=%v", dm), func(t *testing.T) {
				// 自分の書いた行（自分宛て）101 のあとに、ほかの人の自分宛て 1 件。
				w := e.world(t, dm)
				w.mentionRows(w.me, w.bulk(w.me, 101, 0))
				body, in := w.mention("自分だけ", w.x)
				w.send(w.x, body, in)
				mn := 1
				if dm {
					mn = 0
				}
				w.want("自分宛て", 1, mn)
			})
		}
	})
	t.Run("B4", func(t *testing.T) {
		w := e.world(t, true)
		ids := w.bulk(w.x, 101, 0)
		w.mentionRows(w.me, ids)
		body, in := w.mention("自分だけ", w.x)
		w.reply(w.x, ids[0], body, in)
		w.want("DM", 100, 1)
	})
	t.Run("B5", func(t *testing.T) {
		for _, dm := range both {
			w := e.world(t, dm)
			p := w.send(w.x, "親", MentionInput{})
			w.read(w.me, p.Seq)
			body, in := w.mention("自分だけ", w.x)
			w.reply(w.x, p.ID, body, in)
			w.want(fmt.Sprintf("dm=%v", dm), 0, 1)
		}
	})
	t.Run("B6", func(t *testing.T) {
		for _, dm := range both {
			w := e.world(t, dm)
			w.send(w.x, "1", MentionInput{})
			w.want(fmt.Sprintf("dm=%v", dm), 1, 0)
		}
	})
	t.Run("B7", func(t *testing.T) {
		ctx := context.Background()
		me, x := tNewUser(t, e.pool), tNewUser(t, e.pool)
		var ws [2]int64
		for i := range ws {
			c, err := e.ws.CreateAfter(ctx, x, "並び", tKey(), another)
			if err != nil {
				t.Fatal(err)
			}
			ws[i] = c.Workspace.ID
			tJoinWorkspace(t, e.pool, ws[i], me)
		}
		var convs [2][]int64
		for round := 0; round < 3; round++ {
			for _, i := range []int{1, 0} { // 2 の会話を先に作る
				id := tAddChannel(t, e.pool, ws[i])
				tJoinConversation(t, e.pool, id, me)
				tJoinConversation(t, e.pool, id, x)
				convs[i] = append(convs[i], id)
			}
		}
		for i := 1; i >= 0; i-- {
			for j := 2; j >= 0; j-- {
				if _, err := e.svc.Send(ctx, x, ws[i], convs[i][j], "1", tKey()); err != nil {
					t.Fatal(err)
				}
			}
		}
		got := unreadFmList(t, e.svc, me)
		var shape []string
		for _, g := range got {
			s := fmt.Sprint(g.WorkspaceID, ":")
			for _, c := range g.Conversations {
				s += fmt.Sprint(c.ConversationID, ",")
			}
			shape = append(shape, s)
		}
		want := []string{}
		for i := range ws {
			want = append(want, fmt.Sprintf("%d:%d,%d,%d,", ws[i], convs[i][0], convs[i][1], convs[i][2]))
		}
		if !(ws[0] < ws[1] && convs[1][0] < convs[0][0]) {
			t.Fatalf("用意がちがう")
		}
		if !reflect.DeepEqual(shape, want) {
			t.Errorf("並び = %v、ほしいのは %v", shape, want)
		}
	})
	t.Run("B8", func(t *testing.T) {
		for _, dm := range both {
			w := e.world(t, dm)
			if !dm {
				w.conv = tAddChannel(t, e.pool, w.wsID)
				tJoinConversation(t, e.pool, w.conv, w.me)
			}
			got := unreadFmList(t, e.svc, w.me)
			if len(got) != 1 || got[0].WorkspaceID != w.wsID || len(got[0].Conversations) != 0 {
				t.Errorf("dm=%v 返事 = %+v", dm, got)
			}
		}
	})
	t.Run("B9", func(t *testing.T) {
		for _, dm := range both {
			w := e.world(t, dm)
			for i := 0; i < 5; i++ {
				w.send(w.x, "m", MentionInput{})
			}
			w.want("読んだ所0", 5, 0)
			w.read(w.me, 3)
			w.want("途中", 2, 0)
			w.read(w.me, 4)
			w.want("最後の1つ前", 1, 0)
			w.read(w.me, 5)
			w.want("最後", 0, 0)
		}
	})
	// 対象（表 2・4・5）の外：壊す確かめで落ちなかった分の足し。表 1 の S6・S8。
	t.Run("B91_削除されたチャンネル", func(t *testing.T) {
		w := e.world(t, false)
		w.send(w.x, "1", MentionInput{})
		w.want("消す前", 1, 0)
		if _, err := channel.NewService(e.pool).Delete(context.Background(), w.owner, w.wsID, w.conv); err != nil {
			t.Fatal(err)
		}
		w.want("消した後", 0, 0)
	})
	t.Run("B92_やめたワークスペースのDM", func(t *testing.T) {
		w := e.world(t, true)
		w.send(w.x, "1", MentionInput{})
		w.want("やめる前", 1, 0)
		if _, err := e.ws.Leave(context.Background(), w.me, w.wsID, tKey()); err != nil {
			t.Fatal(err)
		}
		if got := unreadFmList(t, e.svc, w.me); len(got) != 0 {
			t.Errorf("やめた後 = %+v", got)
		}
	})
	// サービスの削除は入っている行とメッセージも消すので、「削除の印だけ」は直接の SQL でしか作れない（絞る条件の見張り）。
	t.Run("B93_削除の印だけのチャンネル_直接のSQL", func(t *testing.T) {
		w := e.world(t, false)
		w.send(w.x, "1", MentionInput{})
		w.exec(`UPDATE conversations SET deleted_at = now() WHERE id = $1`, w.conv)
		w.want("削除の印", 0, 0)
	})
	t.Run("B10", func(t *testing.T) {
		got := unreadFmList(t, e.svc, tNewUser(t, e.pool))
		if got == nil || len(got) != 0 {
			t.Errorf("返事 = %#v、ほしいのは空の並び（nil でない）", got)
		}
	})
}

// ---------------------------------------------------------------------------
// 表 4：失敗・途中で離れる・2 人が同時・境目
// ---------------------------------------------------------------------------

// unreadFmScene は、P2〜P7 の全部が答えに出る人を作る：ワークスペース 3（1 つは未読なし）・100 で止まる会話・DM・返信のメンション。
func unreadFmScene(t *testing.T, e unreadFmEnv) (*unreadFmW, []UnreadWorkspace) {
	t.Helper()
	ctx := context.Background()
	w := e.world(t, false)
	ids := w.bulk(w.x, 105, 0)
	w.mentionRows(w.me, ids)
	for i := 0; i < 6; i++ {
		w.conv = tAddChannel(t, e.pool, w.wsID)
		tJoinConversation(t, e.pool, w.conv, w.me)
		tJoinConversation(t, e.pool, w.conv, w.x)
		p := w.send(w.x, "親", MentionInput{})
		body, in := w.mention("自分だけ", w.x)
		w.reply(w.x, p.ID, body, in)
	}
	if _, err := e.ws.CreateAfter(ctx, w.me, "未読なし", tKey(), another); err != nil {
		t.Fatal(err)
	}
	s, err := e.ws.StartDM(ctx, w.me, w.wsID, w.x)
	if err != nil {
		t.Fatal(err)
	}
	w.conv = s.ConversationID
	w.send(w.x, "DM", MentionInput{})
	got := unreadFmList(t, e.svc, w.me)
	if len(got) != 2 || len(got[0].Conversations) != 8 || len(got[1].Conversations) != 0 {
		t.Fatalf("用意がちがう: %+v", got)
	}
	if c := got[0].Conversations[0]; c.Count != 100 || c.MentionCount != 100 {
		t.Fatalf("用意がちがう: %+v", c)
	}
	return w, got
}

func unreadFmFailed(t *testing.T, where string, got []UnreadWorkspace, err error) {
	t.Helper()
	if err == nil {
		t.Errorf("%s：失敗のはずが、エラーがない（%+v）", where, got)
	}
	if got != nil {
		t.Errorf("%s：失敗したのに中身（空の並びもふくむ）を返した: %#v", where, got)
	}
}

func unreadFmSame(t *testing.T, where string, svc *Service, uid int64, want []UnreadWorkspace) {
	t.Helper()
	if got := unreadFmList(t, svc, uid); !reflect.DeepEqual(got, want) {
		t.Errorf("%s：そのあとの読み = %+v、ほしいのは %+v", where, got, want)
	}
}

func TestUnreadFormsT4Fail(t *testing.T) {
	e := unreadFmOpen(t)
	w, want := unreadFmScene(t, e)
	ctx := context.Background()

	t.Run("C5/失敗/通信が切れる", func(t *testing.T) {
		svc, n := crBrokenService(t)
		unreadFmSame(t, "準備", svc, w.me, want)
		n.ResetRead()
		unreadFmSame(t, "2 回目", svc, w.me, want)
		total := n.BytesRead()
		if total < 200 {
			t.Fatalf("返事が小さい: %d", total)
		}
		cuts := 0
		for at := int64(0); at < total; at += max(7, total/60) {
			unreadFmSame(t, "切る前", svc, w.me, want)
			n.CutAt(at)
			c, cancel := context.WithTimeout(ctx, testwait.GiveUp)
			got, err := svc.Unread(c, w.me)
			cancel()
			unreadFmFailed(t, fmt.Sprintf("%d/%d バイトで切れた", at, total), got, err)
			if err != nil && !errors.Is(err, testconn.ErrCut) {
				t.Errorf("%d バイト: 別のエラー %v", at, err)
			}
			n.Heal()
			cuts++
		}
		unreadFmSame(t, "最後", svc, w.me, want)
		t.Logf("返事 %d バイトを %d か所で切った", total, cuts)
	})
	t.Run("C5/失敗/DBが文を断る", func(t *testing.T) {
		pool := crPool(t, func(cfg *pgxpool.Config) {
			cfg.MaxConns = 1
		})
		svc := NewService(pool)
		unreadFmSame(t, "前", svc, w.me, want)
		if _, err := pool.Exec(ctx, `SET search_path = pg_temp`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `DISCARD PLANS`); err != nil {
			t.Fatal(err)
		}
		got, err := svc.Unread(ctx, w.me)
		unreadFmFailed(t, "表がない", got, err)
		if err != nil && !strings.Contains(err.Error(), "SQLSTATE 42P01") {
			t.Errorf("err = %v", err)
		}
		if _, err := pool.Exec(ctx, `RESET search_path`); err != nil {
			t.Fatal(err)
		}
		unreadFmSame(t, "同じ束で後", svc, w.me, want)
	})

	// DB が打ち切る・実行中に離れる：自分だけの表（スキーマ）で、表に鍵をかけて止める（ほかのテストの表には触らない）。
	asvc, aws, apool := tOpenAlone(t, "unreadfm")
	ae := unreadFmEnv{asvc, aws, apool}
	aw, awant := unreadFmScene(t, ae)
	inSchema := func(extra func(*pgxpool.Config)) *pgxpool.Pool {
		return crPool(t, func(cfg *pgxpool.Config) {
			cfg.MaxConns = 1
			cfg.ConnConfig.RuntimeParams["search_path"] = "alone_unreadfm_test,public"
			if extra != nil {
				extra(cfg)
			}
		})
	}
	lockMentions := func(t *testing.T) func() {
		t.Helper()
		tx, err := apool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `LOCK TABLE alone_unreadfm_test.mentions IN ACCESS EXCLUSIVE MODE`); err != nil {
			t.Fatal(err)
		}
		return func() { _ = tx.Rollback(ctx) }
	}
	waitBlocked := func(t *testing.T, pid int) {
		t.Helper()
		unreadWaitSeen(t, apool, `SELECT count(*) FROM pg_locks WHERE pid=$1 AND NOT granted`, pid)
	}
	pidOf := func(t *testing.T, p *pgxpool.Pool) int {
		t.Helper()
		var pid int
		if err := p.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&pid); err != nil {
			t.Fatal(err)
		}
		return pid
	}
	t.Run("C5/失敗/DBが時間で打ち切る", func(t *testing.T) {
		pool := inSchema(nil)
		svc := NewService(pool)
		unreadFmSame(t, "前", svc, aw.me, awant)
		unlock := lockMentions(t)
		// 上限は、鍵で止めた読みの間だけ付ける（前後のふつうの読みを、遅い PC で打ち切らせない）。接続は 1 本なので、次の読みに効く。
		// 鍵は、この読みが終わるまで放さない。だから上限の長さによらず、かならず打ち切られる
		if _, err := pool.Exec(ctx, `SET statement_timeout = 300`); err != nil {
			t.Fatal(err)
		}
		got, err := svc.Unread(ctx, aw.me)
		unlock()
		if _, err := pool.Exec(ctx, `RESET statement_timeout`); err != nil {
			t.Fatal(err)
		}
		unreadFmFailed(t, "時間で打ち切る", got, err)
		if err != nil && !strings.Contains(err.Error(), "SQLSTATE 57014") {
			t.Errorf("err = %v", err)
		}
		unreadFmSame(t, "後", svc, aw.me, awant)
	})
	for _, how := range []string{"C5/失敗/DBが打ち切る_pg_cancel_backend", "C7/離れる/DBが実行中"} {
		t.Run(how, func(t *testing.T) {
			pool := inSchema(nil)
			svc := NewService(pool)
			unreadFmSame(t, "前", svc, aw.me, awant)
			pid := pidOf(t, pool)
			unlock := lockMentions(t)
			defer unlock()
			c, cancel := context.WithTimeout(ctx, testwait.GiveUp)
			defer cancel()
			var got []UnreadWorkspace
			var err error
			done := make(chan struct{})
			go func() { got, err = svc.Unread(c, aw.me); close(done) }()
			waitBlocked(t, pid)
			if strings.HasPrefix(how, "C7/") {
				cancel()
			} else if _, e := apool.Exec(ctx, `SELECT pg_cancel_backend($1)`, pid); e != nil {
				t.Fatal(e)
			}
			<-done
			unlock()
			unreadFmFailed(t, how, got, err)
			if strings.HasPrefix(how, "C7/") {
				if !errors.Is(err, context.Canceled) {
					t.Errorf("err = %v", err)
				}
			} else if err != nil && !strings.Contains(err.Error(), "SQLSTATE 57014") {
				t.Errorf("err = %v", err)
			}
			unreadFmSame(t, "同じ束で後", svc, aw.me, awant)
		})
	}

	t.Run("C7/離れる/読む前", func(t *testing.T) {
		gone, cancel := context.WithCancel(ctx)
		cancel()
		got, err := e.svc.Unread(gone, w.me)
		unreadFmFailed(t, "読む前", got, err)
		if !errors.Is(err, context.Canceled) {
			t.Errorf("err = %v", err)
		}
		unreadFmSame(t, "後", e.svc, w.me, want)
	})
	t.Run("C7/離れる/接続を待つ間", func(t *testing.T) {
		tr := &crTracer{started: make(chan struct{}, 1)}
		svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr }))
		held, err := svc.pool.Acquire(ctx)
		if err != nil {
			t.Fatal(err)
		}
		released := false
		defer func() {
			if !released {
				held.Release()
			}
		}()
		<-tr.started
		c, cancel := context.WithCancel(ctx)
		defer cancel()
		var got []UnreadWorkspace
		var rerr error
		done := make(chan struct{})
		go func() { got, rerr = svc.Unread(c, w.me); close(done) }()
		select {
		case <-tr.started:
		case <-testwait.After():
			t.Fatal("接続を取りに行かない")
		}
		cancel()
		select {
		case <-done:
		case <-testwait.After():
			t.Fatal("接続を待ちつづけている")
		}
		unreadFmFailed(t, "接続を待つ間", got, rerr)
		if !errors.Is(rerr, context.Canceled) {
			t.Errorf("err = %v", rerr)
		}
		held.Release()
		released = true
		unreadFmSame(t, "同じ束で後", svc, w.me, want)
	})
	t.Run("C7/T10/離れる/答えの途中", func(t *testing.T) {
		svc, n := crBrokenService(t)
		unreadFmSame(t, "準備", svc, w.me, want)
		n.ResetRead()
		unreadFmSame(t, "2 回目", svc, w.me, want)
		total := n.BytesRead()
		for _, at := range []int64{0, 3, 60, 180, total / 2, total - 20} {
			unreadFmSame(t, "前", svc, w.me, want)
			c, cancel := context.WithCancel(ctx)
			n.LeaveAt(at, cancel)
			got, err := svc.Unread(c, w.me)
			cancel()
			if !n.Reached() {
				t.Fatalf("%d バイトまで届かなかった（全部で %d）", at, total)
			}
			unreadFmFailed(t, fmt.Sprintf("%d バイトで離れた", at), got, err)
			if !errors.Is(err, context.Canceled) {
				t.Errorf("err = %v", err)
			}
			n.Heal()
		}
		unreadFmSame(t, "最後", svc, w.me, want)
	})
}

func TestUnreadFormsT4Same(t *testing.T) {
	e := unreadFmOpen(t)
	ctx := context.Background()
	w, want := unreadFmScene(t, e)
	xwant := unreadFmList(t, e.svc, w.x)
	bwant := unreadFmList(t, e.svc, w.b)
	if reflect.DeepEqual(want, xwant) || reflect.DeepEqual(want, bwant) {
		t.Fatal("用意：人ごとの答えがちがわない")
	}
	parallel := func(t *testing.T, svc *Service) {
		t.Helper()
		users := []int64{w.me, w.x, w.b}
		wants := [][]UnreadWorkspace{want, xwant, bwant}
		var wg sync.WaitGroup
		for g := 0; g < 12; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < 20; i++ {
					k := (g + i) % 3
					got, err := svc.Unread(ctx, users[k])
					if err != nil || !reflect.DeepEqual(got, wants[k]) {
						t.Errorf("人 %d: err=%v got=%+v want=%+v", k, err, got, wants[k])
						return
					}
				}
			}()
		}
		wg.Wait()
	}
	// P1・P2・P5・P6・P7：同じ束で、別の人（2 回押し・ほかのタブも）が同時に読んでも混ざらない。
	for _, p := range []string{"P1", "P2", "P5", "P6", "P7"} {
		t.Run("C2/同時/"+p, func(t *testing.T) {
			parallel(t, NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 2 })))
		})
	}
	// P3・P4：書く側が行の鍵を持ったまま・確定していない書きこみがあっても、待たずに前の中身を返す。
	for _, p := range []string{"P3", "P4"} {
		t.Run("C2/同時/"+p, func(t *testing.T) {
			tx, err := e.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			for _, q := range []string{
				`UPDATE conversations SET last_seq = last_seq + 1 WHERE workspace_id = $1`,
				`UPDATE conversation_members cm SET last_read_seq = 1 FROM conversations c WHERE c.id=cm.conversation_id AND c.workspace_id=$1`,
				`UPDATE messages m SET deleted_at=now(), body='', sent_body_sha256=NULL FROM conversations c WHERE c.id=m.conversation_id AND c.workspace_id=$1`,
				`DELETE FROM mentions mn USING conversations c WHERE c.id=mn.conversation_id AND c.workspace_id=$1`,
			} {
				if _, err := tx.Exec(ctx, q, w.wsID); err != nil {
					t.Fatal(err)
				}
			}
			got, err := e.svc.Unread(testwait.Context(t), w.me)
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Errorf("err=%v got=%+v", err, got)
			}
		})
	}
}

// unreadWaitSeen は、数を返す文が 1 以上になるまで見直す（読みが鍵で止まったことを見る）。
func unreadWaitSeen(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	giveUp := testwait.After()
	for tCount(t, pool, sql, args...) == 0 {
		select {
		case <-giveUp:
			t.Fatal("読みが、鍵で止まらない")
		default:
			time.Sleep(5 * time.Millisecond)
		}
	}
}

func TestUnreadFormsT4Edge(t *testing.T) {
	e := unreadFmOpen(t)
	ctx := context.Background()
	t.Run("C8/境目/P1", func(t *testing.T) {
		for _, id := range []int64{0, -1, math.MaxInt64, math.MinInt64} {
			got, err := e.svc.Unread(ctx, id)
			if err != nil || got == nil || len(got) != 0 {
				t.Errorf("%d: %#v %v", id, got, err)
			}
		}
	})
	t.Run("C8/境目/P2", func(t *testing.T) {
		me, x := tNewUser(t, e.pool), tNewUser(t, e.pool)
		check := func(n int) {
			t.Helper()
			got := unreadFmList(t, e.svc, me)
			if len(got) != n {
				t.Fatalf("ワークスペース %d 個のはずが %d", n, len(got))
			}
			for i, g := range got {
				if i > 0 && got[i-1].WorkspaceID >= g.WorkspaceID {
					t.Errorf("並びがちがう")
				}
				if len(g.Conversations) != 1 || g.Conversations[0].Count != 1 {
					t.Errorf("%d 番目: %+v", i, g)
				}
			}
		}
		check(0)
		for i := 1; i <= 60; i++ {
			c, err := e.ws.CreateAfter(ctx, x, "w", tKey(), another)
			if err != nil {
				t.Fatal(err)
			}
			tJoinWorkspace(t, e.pool, c.Workspace.ID, me)
			tJoinConversation(t, e.pool, c.GeneralConversationID, me)
			if _, err := e.svc.Send(ctx, x, c.Workspace.ID, c.GeneralConversationID, "1", tKey()); err != nil {
				t.Fatal(err)
			}
			if i == 1 || i == 60 {
				check(i)
			}
		}
	})
	for col, p := range []string{"C8/境目/P3", "C8/境目/P4"} {
		t.Run(p, func(t *testing.T) {
			for _, n := range []int{0, 1, 99, 100, 101} {
				w := e.world(t, false)
				parent := w.send(w.x, "親", MentionInput{})
				w.read(w.me, parent.Seq)
				if n > 0 {
					par := int64(0)
					if col == 1 {
						par = parent.ID
					}
					ids := w.bulk(w.x, n, par)
					if col == 1 {
						w.mentionRows(w.me, ids)
					}
				}
				if col == 0 {
					w.want(fmt.Sprint(n), min(n, 100), 0)
				} else {
					w.want(fmt.Sprint(n), 0, min(n, 100))
				}
			}
		})
	}
	t.Run("C8/境目/P5", func(t *testing.T) {
		w := e.world(t, false)
		got := unreadFmList(t, e.svc, w.me)
		if len(got) != 1 || got[0].WorkspaceID != w.wsID || got[0].Conversations == nil || len(got[0].Conversations) != 0 {
			t.Errorf("%#v", got)
		}
		// 未読のあるワークスペースと、ないワークスペースが両方残る。
		w.send(w.x, "1", MentionInput{})
		c, err := e.ws.CreateAfter(ctx, w.me, "未読なし", tKey(), another)
		if err != nil {
			t.Fatal(err)
		}
		got = unreadFmList(t, e.svc, w.me)
		if len(got) != 2 || got[1].WorkspaceID != c.Workspace.ID || len(got[1].Conversations) != 0 || len(got[0].Conversations) != 1 {
			t.Errorf("%#v", got)
		}
	})
	t.Run("C8/境目/P6", func(t *testing.T) {
		if UnreadCountLimit != 100 {
			t.Errorf("上限 = %d、Q-158 は 100", UnreadCountLimit)
		}
		w := e.world(t, false)
		ids := w.bulk(w.x, 100, 0)
		w.mentionRows(w.me, ids)
		w.want("100 ちょうど", 100, 100)
		w.mentionRows(w.me, w.bulk(w.x, 1, 0))
		w.want("101", 100, 100)
	})
	t.Run("C8/境目/P7", func(t *testing.T) {
		me := tNewUser(t, e.pool)
		var ids []int64
		for i := 0; i < 2; i++ {
			c, err := e.ws.CreateAfter(ctx, me, "空の行", tKey(), another)
			if err != nil {
				t.Fatal(err)
			}
			ids = append(ids, c.Workspace.ID)
		}
		got := unreadFmList(t, e.svc, me)
		want := []UnreadWorkspace{{ids[0], []UnreadConversation{}}, {ids[1], []UnreadConversation{}}}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%#v", got)
		}
	})
}
