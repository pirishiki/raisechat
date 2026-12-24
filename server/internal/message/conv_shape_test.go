package message

// DB 設計書「5.5 会話の列を開く読みを 1 つの文にする」の表を、1 マス 1 本のテストにしたもの。
// 根拠は設計書（と機能定義書）だけで、読み方の作り（readIn・readWindow・readSQL・readThread・Changes の中身）は読まずに書いている。
// 作りに合わせて答えを直さないこと。担当は表 2・表 5・表 6・Z5・段 5 の T2〜T5・M4・M5・M7・M9。
//
// 期待する中身は、「messages の行を素直に読んだ値」と「テストが自分でした操作の記録（リアクション・宛先・添付）」から組み立て、
// 返事の全部の項目とくらべる（製品の別の読み方の返事を、答えには使わない）。
// 足す名前は、ほかと重ならないよう convShape／TestConvShape で始める。

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// convShapeSameChangeOrdered は、変わった分の「同じ番号の 2 行」の順（番号の小さい親が先。B11）まで見るか。
// 1 つの文にする前は、この 2 行の順が決まっていなかったので false にして流した（R14）。
const convShapeSameChangeOrdered = true

// ---------------------------------------------------------------------------
// 道具：世界と、操作の記録
// ---------------------------------------------------------------------------

type convShapeEnv struct {
	svc  *Service
	ws   *workspace.Service
	pool *pgxpool.Pool
}

func convShapeOpen(t *testing.T) *convShapeEnv {
	t.Helper()
	svc, ws, pool := tOpen(t)
	svc.SetStore(storage.NewMemory())
	return &convShapeEnv{svc: svc, ws: ws, pool: pool}
}

// convShapeReact は、リアクション 1 つの記録。rank は付けた時刻の順（同じ rank は同じ時刻）。
type convShapeReact struct {
	emoji string
	user  int64
	rank  int
}

// convShapeExtra は、メッセージ 1 つに、テストが付けた情報の記録。
type convShapeExtra struct {
	reacts  []convShapeReact
	mention []int64
	channel bool
	atts    []Attachment
}

type convShapeW struct {
	*convShapeEnv
	t     *testing.T
	wsID  int64
	conv  int64
	owner int64 // 見る人（自分）
	other int64 // ほかのメンバー（DM では相手）
	dm    bool
	rank  int
	ex    map[int64]*convShapeExtra
}

func (e *convShapeEnv) channel(t *testing.T) *convShapeW {
	t.Helper()
	c := tNewChat(t, e.ws, e.pool)
	w := &convShapeW{convShapeEnv: e, t: t, wsID: c.wsID, conv: c.convID, owner: c.ownerID, ex: map[int64]*convShapeExtra{}}
	w.other = w.member("ほかの人")
	return w
}

func (e *convShapeEnv) dmWorld(t *testing.T) *convShapeW {
	t.Helper()
	c := tNewChat(t, e.ws, e.pool)
	w := &convShapeW{convShapeEnv: e, t: t, wsID: c.wsID, conv: c.convID, owner: c.ownerID, ex: map[int64]*convShapeExtra{}, dm: true}
	w.other = w.wsMember("相手")
	started, err := e.ws.StartDM(context.Background(), w.owner, w.wsID, w.other)
	if err != nil {
		t.Fatalf("DM を始められません: %v", err)
	}
	w.conv = started.ConversationID
	return w
}

func (w *convShapeW) exec(sql string, args ...any) {
	w.t.Helper()
	if _, err := w.pool.Exec(context.Background(), sql, args...); err != nil {
		w.t.Fatalf("テストのデータを作れません: %v\n%s", err, sql)
	}
}

func (w *convShapeW) ids(sql string, args ...any) []int64 {
	w.t.Helper()
	rows, err := w.pool.Query(context.Background(), sql, args...)
	if err != nil {
		w.t.Fatal(err)
	}
	defer rows.Close()
	out := []int64{}
	for rows.Next() {
		var v int64
		if err := rows.Scan(&v); err != nil {
			w.t.Fatal(err)
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		w.t.Fatal(err)
	}
	return out
}

func (w *convShapeW) one(sql string, args ...any) int64 {
	w.t.Helper()
	v := w.ids(sql, args...)
	if len(v) != 1 {
		w.t.Fatalf("1 行のはずが %d 行: %s", len(v), sql)
	}
	return v[0]
}

func (w *convShapeW) wsMember(name string) int64 {
	w.t.Helper()
	u := tNewUser(w.t, w.pool)
	w.exec(`UPDATE users SET display_name = $2 WHERE id = $1`, u, name)
	tJoinWorkspace(w.t, w.pool, w.wsID, u)
	return u
}

func (w *convShapeW) member(name string) int64 {
	w.t.Helper()
	u := w.wsMember(name)
	tJoinConversation(w.t, w.pool, w.conv, u)
	return u
}

func (w *convShapeW) members(n int) []int64 {
	out := make([]int64, n)
	for i := range out {
		out[i] = w.member(fmt.Sprintf("人%02d", i))
	}
	return out
}

// gone は、その人をやめた（left）・キックされた（kicked）人にする（製品の関数で）。
func (w *convShapeW) gone(u int64, state string) {
	w.t.Helper()
	var err error
	if state == "left" {
		_, err = w.ws.Leave(context.Background(), u, w.wsID, tKey())
	} else {
		_, err = w.ws.Kick(context.Background(), w.owner, w.wsID, u, tKey())
	}
	if err != nil {
		w.t.Fatalf("%s にできません: %v", state, err)
	}
}

func (w *convShapeW) extra(id int64) *convShapeExtra {
	e := w.ex[id]
	if e == nil {
		e = &convShapeExtra{}
		w.ex[id] = e
	}
	return e
}

func (w *convShapeW) seqOf(id int64) int64 {
	return w.one(`SELECT seq FROM messages WHERE id = $1`, id)
}

func (w *convShapeW) seqs(ids []int64) []int64 {
	out := make([]int64, len(ids))
	for i, id := range ids {
		out[i] = w.seqOf(id)
	}
	return out
}

// --- 製品の関数での操作（した内容を記録する） ---

func (w *convShapeW) send(author int64, body string) int64 {
	w.t.Helper()
	sent, err := w.svc.Send(context.Background(), author, w.wsID, w.conv, body, tKey())
	if err != nil {
		w.t.Fatalf("送れません: %v", err)
	}
	return sent.Message.ID
}

func (w *convShapeW) reply(author, parent int64, body string) int64 {
	w.t.Helper()
	sent, err := w.svc.Reply(context.Background(), author, w.wsID, w.conv, parent, body, tKey())
	if err != nil {
		w.t.Fatalf("返信できません: %v", err)
	}
	return sent.Message.ID
}

func (w *convShapeW) author(id int64) int64 {
	return w.one(`SELECT user_id FROM messages WHERE id = $1`, id)
}

func (w *convShapeW) version(id int64) int64 {
	return w.one(`SELECT change_seq FROM messages WHERE id = $1`, id)
}

func (w *convShapeW) logins(users []int64) []string {
	w.t.Helper()
	out := []string{}
	for _, u := range users {
		var s string
		if err := w.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, u).Scan(&s); err != nil {
			w.t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

// mention は、宛先を付けて編集する（本文は、head ＋ 呼ぶ人の @ID）。
func (w *convShapeW) mention(id int64, atChannel bool, users ...int64) {
	w.t.Helper()
	logins := w.logins(users)
	body := "宛先"
	for _, l := range logins {
		body += " @" + l
	}
	if atChannel {
		body += " @channel"
	}
	in := MentionInput{IDs: logins, Channel: atChannel}
	ex := w.extra(id)
	var err error
	if len(ex.atts) > 0 {
		_, err = w.svc.EditWithAttachments(context.Background(), w.author(id), w.wsID, w.conv, id, body, w.version(id), atcIDs(ex.atts), in)
	} else {
		_, err = w.svc.EditWith(context.Background(), w.author(id), w.wsID, w.conv, id, body, w.version(id), in)
	}
	if err != nil {
		w.t.Fatalf("宛先を付けられません: %v", err)
	}
	ex.mention = slices.Clone(users)
	slices.Sort(ex.mention)
	// @channel の印は、チャンネルの本流だけに付く（K10）。
	isReply := w.one(`SELECT COALESCE(parent_id, 0) FROM messages WHERE id = $1`, id) != 0
	ex.channel = atChannel && !isReply && !w.dm
}

func (w *convShapeW) react(id, user int64, emoji string) {
	w.t.Helper()
	if _, err := w.svc.AddReaction(context.Background(), user, w.wsID, w.conv, id, emoji); err != nil {
		w.t.Fatalf("リアクションを付けられません: %v", err)
	}
	w.rank++
	w.extra(id).reacts = append(w.extra(id).reacts, convShapeReact{emoji, user, w.rank})
}

func (w *convShapeW) unreact(id, user int64, emoji string) {
	w.t.Helper()
	if _, err := w.svc.RemoveReaction(context.Background(), user, w.wsID, w.conv, id, emoji); err != nil {
		w.t.Fatalf("リアクションを取り消せません: %v", err)
	}
	ex := w.extra(id)
	ex.reacts = slices.DeleteFunc(ex.reacts, func(r convShapeReact) bool { return r.user == user && r.emoji == emoji })
}

func (w *convShapeW) upload(author int64, data []byte, name string) Attachment {
	w.t.Helper()
	a, err := w.svc.Upload(context.Background(), author, w.wsID, w.conv, UploadInput{FileName: name, Body: bytes.NewReader(data)})
	if err != nil {
		w.t.Fatalf("アップロードできません: %v", err)
	}
	return a
}

// sendAtt は、添付の付いたメッセージ（parent が 0 でなければ返信）を、atts の順で送る。
func (w *convShapeW) sendAtt(author, parent int64, body string, atts []Attachment) int64 {
	w.t.Helper()
	sent, err := w.svc.SendWithAttachments(context.Background(), author, w.wsID, w.conv, parent, body, tKey(), atcIDs(atts), MentionInput{})
	if err != nil {
		w.t.Fatalf("添付を送れません: %v", err)
	}
	w.extra(sent.Message.ID).atts = slices.Clone(atts)
	return sent.Message.ID
}

// attach は、もうあるメッセージの添付の組を、atts にする（並べ直し・足す）。
func (w *convShapeW) attach(id int64, atts []Attachment) {
	w.t.Helper()
	var body string
	if err := w.pool.QueryRow(context.Background(), `SELECT body FROM messages WHERE id = $1`, id).Scan(&body); err != nil {
		w.t.Fatal(err)
	}
	ex := w.extra(id)
	if _, err := w.svc.EditWithAttachments(context.Background(), w.author(id), w.wsID, w.conv, id, body, w.version(id),
		atcIDs(atts), MentionInput{IDs: w.logins(ex.mention), Channel: ex.channel}); err != nil {
		w.t.Fatalf("添付を付けられません: %v", err)
	}
	ex.atts = slices.Clone(atts)
}

func (w *convShapeW) edit(id int64, body string) {
	w.t.Helper()
	if _, err := w.svc.Edit(context.Background(), w.author(id), w.wsID, w.conv, id, body, w.version(id)); err != nil {
		w.t.Fatalf("編集できません: %v", err)
	}
}

func (w *convShapeW) del(id int64) {
	w.t.Helper()
	if _, err := w.svc.Delete(context.Background(), w.author(id), w.wsID, w.conv, id); err != nil {
		w.t.Fatalf("削除できません: %v", err)
	}
	delete(w.ex, id) // E7：削除すると、リアクション・宛先・添付は空になる
}

// --- まとめて DB に入れる道具（件数が多いとき・時刻を決めたいとき） ---

// bulk は、n 件を続きの通し番号で入れて、番号順の id を返す。parent が 0 なら本流。
func (w *convShapeW) bulk(author int64, n int, parent int64) []int64 {
	w.t.Helper()
	return w.ids(convShapeBulkSQL, w.conv, n, author, parent)
}

const convShapeBulkSQL = `
		WITH c AS (UPDATE conversations SET last_seq = last_seq + $2::bigint WHERE id = $1 RETURNING last_seq - $2::bigint AS base),
		ins AS (
		  INSERT INTO messages (conversation_id, seq, user_id, parent_id, body, client_key, sent_body_sha256)
		  SELECT $1, c.base + g, $3, NULLIF($4::bigint, 0), 'b' || g, 'csh-' || gen_random_uuid(), sha256(convert_to('b' || g, 'UTF8'))
		    FROM c, generate_series(1, $2::bigint) g
		  RETURNING id, seq)
		SELECT id FROM ins ORDER BY seq`

// markDeleted は、行を「削除済み」の形にする（本文は空・指紋も消す）。版は進める。
func (w *convShapeW) markDeleted(ids ...int64) {
	w.t.Helper()
	w.exec(`UPDATE messages SET body = '', deleted_at = now(), sent_body_sha256 = NULL WHERE id = ANY($1)`, ids)
	for _, id := range ids {
		delete(w.ex, id)
	}
	w.bumpEach(ids...)
}

// bump は、ids の全部に、同じ 1 つの新しい版を付ける（返信の削除のように 2 行が同じ番号になる形）。
func (w *convShapeW) bump(ids ...int64) {
	w.t.Helper()
	w.exec(`
		WITH c AS (UPDATE conversations SET last_change = last_change + 1 WHERE id = $1 RETURNING last_change)
		UPDATE messages m SET change_seq = c.last_change FROM c WHERE m.id = ANY($2)`, w.conv, ids)
}

// bumpEach は、ids の順に、1 つずつ新しい版を付ける。
func (w *convShapeW) bumpEach(ids ...int64) {
	w.t.Helper()
	w.exec(`
		WITH c AS (UPDATE conversations SET last_change = last_change + $3::bigint WHERE id = $1
		           RETURNING last_change - $3::bigint AS base)
		UPDATE messages m SET change_seq = c.base + array_position($2::bigint[], m.id) FROM c WHERE m.id = ANY($2)`,
		w.conv, ids, len(ids))
}

// rawReact は、時刻（基準からの rank ミリ秒）を決めてリアクションを入れる。
func (w *convShapeW) rawReact(id, user int64, emoji string, rank int) {
	w.t.Helper()
	w.exec(`INSERT INTO reactions (message_id, user_id, emoji, created_at)
	        VALUES ($1, $2, $3, timestamptz '2026-01-02 03:00:00+00' + $4::int * interval '1 millisecond')`, id, user, emoji, rank)
	w.extra(id).reacts = append(w.extra(id).reacts, convShapeReact{emoji, user, rank})
}

// decorate は、リアクション・宛先（other）・添付の 3 つを直接入れる（切り落とす行に付けるため）。
func (w *convShapeW) decorate(id int64) {
	w.t.Helper()
	w.rank++
	w.rawReact(id, w.other, "👍", w.rank)
	w.exec(`INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
	        SELECT id, $2, true, false, conversation_id, seq FROM messages WHERE id = $1`, id, w.other)
	ex := w.extra(id)
	ex.mention = []int64{w.other}
	a := Attachment{Kind: "image", ContentType: "image/png", SizeBytes: 10, FileName: "p.png"}
	wd, ht := 6, 4
	a.Width, a.Height = &wd, &ht
	a.ID = w.one(`INSERT INTO attachments (conversation_id, message_id, uploader_id, kind, content_type, size_bytes,
	                object_key, file_name, width, height, ready, position)
	              VALUES ($1, $2, $3, 'image', 'image/png', 10, 'a/' || replace(gen_random_uuid()::text, '-', ''), 'p.png', 6, 4, true, 1)
	              RETURNING id`, w.conv, id, w.other)
	ex.atts = []Attachment{a}
}

// ---------------------------------------------------------------------------
// 期待する中身の組み立て
// ---------------------------------------------------------------------------

func (w *convShapeW) userName(u int64) (name, login string, active bool) {
	w.t.Helper()
	if err := w.pool.QueryRow(context.Background(),
		`SELECT u.display_name, u.login_id, COALESCE(wm.status = 'active', false)
		   FROM users u LEFT JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = $2
		  WHERE u.id = $1`, u, w.wsID).Scan(&name, &login, &active); err != nil {
		w.t.Fatal(err)
	}
	return
}

// want は、見る人 viewer が読むはずのメッセージを、ids の順で返す。
func (w *convShapeW) want(viewer int64, ids ...int64) []Message {
	w.t.Helper()
	out := make([]Message, 0, len(ids))
	if len(ids) == 0 {
		return out
	}
	rows, err := w.pool.Query(context.Background(),
		`SELECT m.id, m.seq, m.user_id, u.display_name, u.login_id, m.body, m.created_at, m.client_key,
		        m.edited_at, m.change_seq, m.deleted_at IS NOT NULL, COALESCE(m.parent_id, 0),
		        (SELECT count(*) FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL),
		        (SELECT max(r.created_at) FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL),
		        ARRAY(SELECT r.id FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL)
		   FROM unnest($1::bigint[]) WITH ORDINALITY AS x(id, ord)
		   JOIN messages m ON m.id = x.id
		   JOIN users u ON u.id = m.user_id
		  ORDER BY x.ord`, ids)
	if err != nil {
		w.t.Fatal(err)
	}
	replies := [][]int64{}
	for rows.Next() {
		var m Message
		var r []int64
		if err := rows.Scan(&m.ID, &m.Seq, &m.UserID, &m.UserDisplayName, &m.UserLoginID, &m.Body, &m.CreatedAt, &m.ClientKey,
			&m.EditedAt, &m.ChangeSeq, &m.Deleted, &m.ParentID, &m.ReplyCount, &m.LastReplyAt, &r); err != nil {
			w.t.Fatal(err)
		}
		out = append(out, m)
		replies = append(replies, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		w.t.Fatal(err)
	}
	if len(out) != len(ids) {
		w.t.Fatalf("テストの道具：期待の行が %d 件（頼んだのは %d 件）", len(out), len(ids))
	}
	names := map[int64][2]string{}
	active := map[int64]bool{}
	person := func(u int64) (string, string, bool) {
		if n, ok := names[u]; ok {
			return n[0], n[1], active[u]
		}
		n, l, a := w.userName(u)
		names[u], active[u] = [2]string{n, l}, a
		return n, l, a
	}
	for i := range out {
		m := &out[i]
		m.Reactions, m.Attachments, m.Mentions = []Reaction{}, []Attachment{}, []MentionUser{}
		if ex := w.ex[m.ID]; ex != nil {
			// 絵文字は一番早い時刻の順（同じなら文字の順）、人は付けた順（同じなら番号の順）。
			list := slices.Clone(ex.reacts)
			first := map[string]int{}
			for _, r := range list {
				if v, ok := first[r.emoji]; !ok || r.rank < v {
					first[r.emoji] = r.rank
				}
			}
			sort.SliceStable(list, func(a, b int) bool {
				x, y := list[a], list[b]
				if first[x.emoji] != first[y.emoji] {
					return first[x.emoji] < first[y.emoji]
				}
				if x.emoji != y.emoji {
					return x.emoji < y.emoji
				}
				if x.rank != y.rank {
					return x.rank < y.rank
				}
				return x.user < y.user
			})
			for _, r := range list {
				n := len(m.Reactions)
				if n == 0 || m.Reactions[n-1].Emoji != r.emoji {
					m.Reactions = append(m.Reactions, Reaction{Emoji: r.emoji, Users: []ReactionUser{}})
					n++
				}
				cur := &m.Reactions[n-1]
				cur.Count++
				cur.Mine = cur.Mine || r.user == viewer
				if len(cur.Users) < MaxReactionNames {
					name, _, _ := person(r.user)
					cur.Users = append(cur.Users, ReactionUser{ID: r.user, DisplayName: name})
				}
			}
			for _, u := range ex.mention {
				name, login, act := person(u)
				m.Mentions = append(m.Mentions, MentionUser{ID: u, LoginID: login, DisplayName: name, Active: act})
			}
			m.MentionsChannel = ex.channel
			m.Attachments = append(m.Attachments, ex.atts...)
		}
		// 返信の自分宛て（本流だけ）：消されていない、ほかの人が書いた返信に、見る人が名前で呼ばれている。
		if m.ParentID == 0 {
			for _, r := range replies[i] {
				if ex := w.ex[r]; ex != nil && slices.Contains(ex.mention, viewer) && w.author(r) != viewer {
					m.ReplyMentionsMe = true
				}
			}
		}
		// @channel の印は、直接入れていない行（削除済みなど）では、DB の値のまま（設計書に決まりがないため）。
		if m.Deleted {
			m.MentionsChannel = w.one(`SELECT mentions_channel::int::bigint FROM messages WHERE id = $1`, m.ID) == 1
		}
	}
	return out
}

// ---------------------------------------------------------------------------
// 読みと、返事の確かめ
// ---------------------------------------------------------------------------

type convShapeOp int

const (
	convShapeLatest convShapeOp = iota
	convShapeAround
	convShapeBefore
	convShapeAfter
	convShapeThread
	convShapeThreadAround
	convShapeThreadBefore
	convShapeThreadAfter
	convShapeChanges
)

var convShapeOpNames = [...]string{"開", "ま", "前", "後", "ス開", "スま", "ス前", "ス後", "変"}

func (o convShapeOp) thread() bool { return o >= convShapeThread && o <= convShapeThreadAfter }

type convShapeGot struct {
	Parent                   *Message
	Messages                 []Message
	HasOlder, HasNewer, More bool
	LastChange, LastSeq      int64
	ReadSeq                  *int64
	DMPartner                *DMPartner
}

// read は、読み 1 回。seq は、前・後・まわりでは通し番号、変では版の番号。
func (w *convShapeW) read(op convShapeOp, viewer, parent, seq int64) (convShapeGot, error) {
	ctx := context.Background()
	var p Page
	var tp ThreadPage
	var err error
	switch op {
	case convShapeLatest:
		p, err = w.svc.Latest(ctx, viewer, w.wsID, w.conv)
	case convShapeAround:
		p, err = w.svc.Around(ctx, viewer, w.wsID, w.conv, seq)
	case convShapeBefore:
		p, err = w.svc.Before(ctx, viewer, w.wsID, w.conv, seq)
	case convShapeAfter:
		p, err = w.svc.After(ctx, viewer, w.wsID, w.conv, seq)
	case convShapeThread:
		tp, err = w.svc.Thread(ctx, viewer, w.wsID, w.conv, parent)
	case convShapeThreadAround:
		tp, err = w.svc.ThreadAround(ctx, viewer, w.wsID, w.conv, parent, seq)
	case convShapeThreadBefore:
		tp, err = w.svc.ThreadBefore(ctx, viewer, w.wsID, w.conv, parent, seq)
	case convShapeThreadAfter:
		tp, err = w.svc.ThreadAfter(ctx, viewer, w.wsID, w.conv, parent, seq)
	case convShapeChanges:
		c, cerr := w.svc.Changes(ctx, viewer, w.wsID, w.conv, seq)
		return convShapeGot{Messages: c.Messages, More: c.HasMore, LastChange: c.LastChange, LastSeq: c.LastSeq}, cerr
	}
	var parentMsg *Message
	if op.thread() {
		p = tp.Page
		parentMsg = &tp.Parent
	}
	return convShapeGot{Parent: parentMsg, Messages: p.Messages, HasOlder: p.HasOlder, HasNewer: p.HasNewer,
		LastChange: p.LastChange, LastSeq: p.LastSeq, ReadSeq: p.ReadSeq, DMPartner: p.DMPartner}, err
}

// convShapeNorm は、時刻の時間帯の表し方だけをそろえる（ほかは、nil と空の違いもそのまま比べる）。
func convShapeNorm(m Message) Message {
	m.CreatedAt = m.CreatedAt.UTC()
	for _, p := range []**time.Time{&m.EditedAt, &m.LastReplyAt} {
		if *p != nil {
			v := (**p).UTC()
			*p = &v
		}
	}
	return m
}

func convShapeDiff(got, want Message) string {
	g, x := reflect.ValueOf(convShapeNorm(got)), reflect.ValueOf(convShapeNorm(want))
	var out []string
	for i := 0; i < g.NumField(); i++ {
		a, b := g.Field(i).Interface(), x.Field(i).Interface()
		if !reflect.DeepEqual(a, b) {
			s := fmt.Sprintf("  %s: 実際 %+v / 設計書 %+v", g.Type().Field(i).Name, a, b)
			if len(s) > 400 {
				s = s[:400] + "…"
			}
			out = append(out, s)
		}
	}
	return strings.Join(out, "\n")
}

func convShapeSame(t *testing.T, label string, got, want []Message) {
	t.Helper()
	brief := func(l []Message) []int64 {
		s := []int64{}
		for _, m := range l {
			s = append(s, m.Seq)
		}
		return s
	}
	if got == nil {
		t.Errorf("%s: 並びが nil（M7）", label)
		return
	}
	if len(got) != len(want) {
		t.Errorf("%s: %d 件（設計書は %d 件）\n  実際の seq %v\n  設計書の seq %v", label, len(got), len(want), brief(got), brief(want))
		return
	}
	for i := range got {
		if d := convShapeDiff(got[i], want[i]); d != "" {
			t.Errorf("%s: %d 行目（seq %d）が違う\n%s", label, i+1, want[i].Seq, d)
			return
		}
	}
}

// convShapeByChange は、版の小さい順（同じ版はメッセージの番号順）に並べた写し。
func convShapeByChange(l []Message) []Message {
	out := slices.Clone(l)
	sort.SliceStable(out, func(a, b int) bool {
		if out[a].ChangeSeq != out[b].ChangeSeq {
			return out[a].ChangeSeq < out[b].ChangeSeq
		}
		return out[a].ID < out[b].ID
	})
	return out
}

// meta は、並びのほかの項目の期待（会話の番号・どこまで読んだか・DM の相手）を DB から作る。
func (w *convShapeW) meta(op convShapeOp, viewer int64) convShapeGot {
	w.t.Helper()
	var g convShapeGot
	var a, b *int64
	if err := w.pool.QueryRow(context.Background(),
		`SELECT last_change, last_seq, dm_user_a, dm_user_b FROM conversations WHERE id = $1`, w.conv).
		Scan(&g.LastChange, &g.LastSeq, &a, &b); err != nil {
		w.t.Fatal(err)
	}
	if op == convShapeLatest || op == convShapeAround {
		if v := w.ids(`SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.conv, viewer); len(v) == 1 {
			g.ReadSeq = &v[0]
		}
	}
	// DM の相手：開く・まわり（スレッドでも、内側の処理は読む）。
	if a != nil && (op == convShapeLatest || op == convShapeAround || op == convShapeThread || op == convShapeThreadAround) {
		partner := *a
		if partner == viewer {
			partner = *b
		}
		name, login, act := w.userName(partner)
		g.DMPartner = &DMPartner{ID: partner, LoginID: login, DisplayName: name, Active: act}
	}
	return g
}

type convShapeFlags struct{ older, newer, more bool }

var (
	convShapeNone  = convShapeFlags{}
	convShapeOlder = convShapeFlags{older: true}
	convShapeNewer = convShapeFlags{newer: true}
	convShapeBoth  = convShapeFlags{older: true, newer: true}
	convShapeMore  = convShapeFlags{more: true}
)

// check は、読み 1 回の返事の全部の項目を確かめる。ids は、返るはずの行（変では順不同でよい）。
func (w *convShapeW) check(label string, op convShapeOp, viewer, parent, seq int64, ids []int64, f convShapeFlags) {
	t := w.t
	t.Helper()
	label = fmt.Sprintf("%s [%s seq=%d]", label, convShapeOpNames[op], seq)
	got, err := w.read(op, viewer, parent, seq)
	if err != nil {
		t.Errorf("%s: 読めるはずが %v", label, err)
		return
	}
	want := w.want(viewer, ids...)
	msgs := got.Messages
	if op == convShapeChanges {
		want = convShapeByChange(want)
		for i := 1; i < len(msgs); i++ {
			if msgs[i-1].ChangeSeq > msgs[i].ChangeSeq {
				t.Errorf("%s: 版の順でない（M4）", label)
			}
		}
		if !convShapeSameChangeOrdered && msgs != nil {
			msgs = convShapeByChange(msgs)
			if msgs == nil {
				msgs = []Message{}
			}
		}
	} else {
		for i := 1; i < len(msgs); i++ {
			if msgs[i-1].Seq >= msgs[i].Seq {
				t.Errorf("%s: 通し番号の順でない（M4）", label)
			}
		}
	}
	convShapeSame(t, label, msgs, want)
	meta := w.meta(op, viewer)
	if got.HasOlder != f.older || got.HasNewer != f.newer || got.More != f.more {
		t.Errorf("%s: 印 older=%v newer=%v more=%v（設計書 %v %v %v）", label, got.HasOlder, got.HasNewer, got.More, f.older, f.newer, f.more)
	}
	if got.LastChange != meta.LastChange || got.LastSeq != meta.LastSeq {
		t.Errorf("%s: 会話の番号 change=%d seq=%d（DB は %d %d）", label, got.LastChange, got.LastSeq, meta.LastChange, meta.LastSeq)
	}
	if !reflect.DeepEqual(got.ReadSeq, meta.ReadSeq) {
		t.Errorf("%s: ReadSeq が違う（実際 %v・設計書 %v）", label, convShapeInt(got.ReadSeq), convShapeInt(meta.ReadSeq))
	}
	if !reflect.DeepEqual(got.DMPartner, meta.DMPartner) {
		t.Errorf("%s: DM の相手が違う（実際 %+v・設計書 %+v）", label, got.DMPartner, meta.DMPartner)
	}
	if op.thread() {
		if d := convShapeDiff(*got.Parent, w.want(viewer, parent)[0]); d != "" {
			t.Errorf("%s: 親が違う\n%s", label, d)
		}
	}
}

func convShapeInt(p *int64) string {
	if p == nil {
		return "nil"
	}
	return fmt.Sprint(*p)
}

func (w *convShapeW) live(parent int64) []int64 {
	return w.ids(`SELECT id FROM messages WHERE parent_id = $1 AND deleted_at IS NULL ORDER BY seq`, parent)
}

// threadAll は、返信が 50 件以下のスレッドを 4 つの読みで読み、どれも全部の返信が返ることを確かめる。
func (w *convShapeW) threadAll(label string, parent int64) {
	w.t.Helper()
	ids := w.live(parent)
	around := int64(1)
	if len(ids) > 0 {
		around = w.seqOf(ids[0])
	}
	// まわりは片側 25 件までなので、26 件をこえるときは真ん中を指す。
	if len(ids) > AroundHalf {
		around = w.seqOf(ids[len(ids)/2])
	}
	w.check(label, convShapeThread, w.owner, parent, 0, ids, convShapeNone)
	w.check(label, convShapeThreadBefore, w.owner, parent, math.MaxInt64, ids, convShapeNone)
	w.check(label, convShapeThreadAfter, w.owner, parent, 0, ids, convShapeNone)
	w.check(label, convShapeThreadAround, w.owner, parent, around, ids, convShapeNone)
}

// threadErr は、スレッドの 4 つの読みが、どれも want で断られることを確かめる。
func (w *convShapeW) threadErr(label string, viewer, parent int64, want error) {
	w.t.Helper()
	for op := convShapeThread; op <= convShapeThreadAfter; op++ {
		if _, err := w.read(op, viewer, parent, 1); !errors.Is(err, want) {
			w.t.Errorf("%s [%s]: err = %v（設計書は %v）", label, convShapeOpNames[op], err, want)
		}
	}
}

// ---------------------------------------------------------------------------
// 表の形（全マスに、テストか理由のどちらかがある）
// ---------------------------------------------------------------------------

type convShapeCell struct {
	run  func(t *testing.T, e *convShapeEnv)
	skip string // 「起きない」理由
}

type convShapeRow struct {
	name  string
	cells []convShapeCell
}

type convShapeTable struct {
	name string
	cols []string
	rows []convShapeRow
}

func convShapeRun(f func(t *testing.T, e *convShapeEnv)) convShapeCell { return convShapeCell{run: f} }
func convShapeNA(why string) convShapeCell                             { return convShapeCell{skip: why} }

func convShapeRunTable(t *testing.T, tb convShapeTable) {
	e := convShapeOpen(t)
	for _, r := range tb.rows {
		for i, c := range r.cells {
			t.Run(tb.name+"/"+r.name+"/"+tb.cols[i], func(t *testing.T) {
				if c.run == nil {
					t.Log("起きない: " + c.skip)
					return
				}
				t.Parallel()
				c.run(t, e)
			})
		}
	}
}

func TestConvShapeAllCells(t *testing.T) {
	want := map[string][2]int{"表2": {6, 7}, "表5": {13, 6}, "表6": {17, 4}}
	total, tests, na := 0, 0, 0
	for _, tb := range []convShapeTable{convShapeTable2(), convShapeTable5(), convShapeTable6()} {
		if len(tb.rows) != want[tb.name][0] || len(tb.cols) != want[tb.name][1] {
			t.Errorf("%s: 行 %d・列 %d（設計書は %v）", tb.name, len(tb.rows), len(tb.cols), want[tb.name])
		}
		seen := map[string]bool{}
		for _, r := range tb.rows {
			if seen[r.name] || len(r.cells) != len(tb.cols) {
				t.Errorf("%s/%s: 行が重複か、マスが %d 個", tb.name, r.name, len(r.cells))
			}
			seen[r.name] = true
			for i, c := range r.cells {
				total++
				if (c.run == nil) == (c.skip == "") {
					t.Errorf("%s/%s/%d 列目: テストか理由の、ちょうど片方が要る", tb.name, r.name, i)
				}
				if c.run != nil {
					tests++
				} else {
					na++
				}
			}
		}
	}
	t.Logf("全 %d マス：テスト %d・起きない %d", total, tests, na)
}

// ---------------------------------------------------------------------------
// 表 2：メッセージの形 × 読み
// ---------------------------------------------------------------------------

type convShapeForms struct {
	*convShapeW
	f1, f2, f3, f4, f5, f6 []int64
	never                  []int64 // 一度も変わっていない行（版 0）
	parentOf               map[int64]int64
}

func convShapeForm(t *testing.T, e *convShapeEnv, dm bool) convShapeForms {
	t.Helper()
	var w *convShapeW
	var leaver, kicked int64
	if dm {
		w = e.dmWorld(t)
		leaver, kicked = w.other, w.other
	} else {
		w = e.channel(t)
		leaver, kicked = w.member("やめる人"), w.member("キックされる人")
	}
	f := convShapeForms{convShapeW: w, parentOf: map[int64]int64{}}
	rep := func(author, parent int64) int64 {
		id := w.reply(author, parent, "返信")
		f.parentOf[id] = parent
		return id
	}
	m1a := w.send(w.owner, "編集する返信なし")
	w.edit(m1a, "編集した返信なし")
	m1b := w.send(w.other, "返信が全部削除済み")
	m1c := w.send(kicked, "一度も変わらない")
	m2 := w.send(w.other, "返信あり")
	m3a := w.send(w.owner, "削除する返信なし")
	m3b := w.send(w.other, "返信も親も削除する")
	m4 := w.send(leaver, "削除するが返信あり")

	x1 := rep(w.owner, m1b)
	w.del(x1)
	r5 := rep(w.owner, m2)
	w.edit(r5, "編集した返信")
	r5n := rep(leaver, m2)
	x2 := rep(w.other, m2)
	w.del(x2)
	x3 := rep(w.owner, m3b)
	w.del(x3)
	w.del(m3a)
	w.del(m3b)
	r4 := rep(kicked, m4)
	w.edit(r4, "削除済みの親の返信")
	x4 := rep(w.owner, m4)
	w.del(x4)
	w.del(m4)

	w.gone(leaver, "left")
	if !dm {
		w.gone(kicked, "kicked")
	}
	f.f1, f.f2 = []int64{m1a, m1b, m1c}, []int64{m2}
	f.f3, f.f4 = []int64{m3a, m3b}, []int64{m4}
	f.f5, f.f6 = []int64{r5, r5n, r4}, []int64{x1, x2, x3, x4}
	f.never = []int64{m1c, r5n}
	return f
}

// main は、本流に出るはずの行（M9：消されていないものと、返信が残っている削除済みの親）。
func (f convShapeForms) main() []int64 {
	out := append(append(append([]int64{}, f.f1...), f.f2...), f.f4...)
	slices.Sort(out) // id は入れた順＝通し番号の順
	return out
}

// only は、返事のうち of の行だけが、設計書どおり（出る・出ない・中身）かを確かめる。
func (f convShapeForms) only(label string, op convShapeOp, seq int64, of []int64, shown bool) {
	t := f.t
	t.Helper()
	got, err := f.read(op, f.owner, 0, seq)
	if err != nil {
		t.Errorf("%s [%s]: %v", label, convShapeOpNames[op], err)
		return
	}
	want := []Message{}
	if shown {
		want = f.want(f.owner, of...)
	}
	picked := []Message{}
	for _, m := range got.Messages {
		if slices.Contains(of, m.ID) {
			picked = append(picked, m)
		}
	}
	if op == convShapeChanges {
		want, picked = convShapeByChange(want), convShapeByChange(picked)
		if picked == nil {
			picked = []Message{}
		}
	}
	convShapeSame(t, fmt.Sprintf("%s [%s seq=%d]", label, convShapeOpNames[op], seq), picked, want)
}

func convShapeKinds(fn func(t *testing.T, f convShapeForms)) convShapeCell {
	return convShapeRun(func(t *testing.T, e *convShapeEnv) {
		for _, k := range []struct {
			name string
			dm   bool
		}{{"チャンネル", false}, {"DM", true}} {
			t.Run(k.name, func(t *testing.T) { fn(t, convShapeForm(t, e, k.dm)) })
		}
	})
}

func convShapeTable2() convShapeTable {
	pick := func(f convShapeForms, n int) []int64 { return [][]int64{f.f1, f.f2, f.f3, f.f4, f.f5, f.f6}[n] }
	// mainCell は、本流の 4 つの読み（開・ま・前・後）のマス。
	mainCell := func(n int, op convShapeOp, shown bool) convShapeCell {
		return convShapeKinds(func(t *testing.T, f convShapeForms) {
			of := pick(f, n)
			switch op {
			case convShapeLatest:
				f.only("開", op, 0, of, shown)
			case convShapeAround:
				for _, id := range of {
					f.only("ま", op, f.seqOf(id), of, shown)
				}
			case convShapeBefore:
				f.only("前", op, math.MaxInt64, of, shown)
			case convShapeAfter:
				f.only("後", op, 0, of, shown)
			}
		})
	}
	// parentCell は「ス：親として」。ok なら 4 つの読みが成功し、親と返信が全部そろう。
	parentCell := func(n int, ok bool) convShapeCell {
		return convShapeKinds(func(t *testing.T, f convShapeForms) {
			for _, id := range pick(f, n) {
				if ok {
					f.threadAll("ス親", id)
				} else {
					f.threadErr("ス親", f.owner, id, ErrMessageNotFound)
				}
			}
		})
	}
	// replyCell は「ス：返信として」。出る返信（live にある）と出ない返信を、親のスレッドで見る。
	replyCell := func(n int) convShapeCell {
		return convShapeKinds(func(t *testing.T, f convShapeForms) {
			for _, id := range pick(f, n) {
				p := f.parentOf[id]
				live := f.live(p)
				if slices.Contains(live, id) != (n == 4) {
					t.Fatalf("テストの道具：返信 %d の形が違う", id)
				}
				f.threadAll("ス返信", p)
			}
		})
	}
	changesCell := func(n int) convShapeCell {
		return convShapeKinds(func(t *testing.T, f convShapeForms) {
			of := pick(f, n)
			// 版が 0 の行は、どの形でも出ない。
			changed := []int64{}
			for _, id := range of {
				if slices.Contains(f.never, id) {
					if f.version(id) != 0 {
						t.Fatalf("テストの道具：版 0 のはずの行 %d の版が 0 でない", id)
					}
					continue
				}
				if f.version(id) == 0 {
					t.Fatalf("テストの道具：版が 1 以上のはずの行 %d が 0", id)
				}
				changed = append(changed, id)
			}
			f.only("変", convShapeChanges, 0, changed, true)
			got, err := f.read(convShapeChanges, f.owner, 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			for _, m := range got.Messages {
				if slices.Contains(f.never, m.ID) {
					t.Errorf("版 0 の行 %d が変わった分に出た", m.ID)
				}
			}
		})
	}
	notReply := "親がないので、返信ではない"
	row := func(name string, n int, shown bool) convShapeRow {
		var reply convShapeCell
		if n >= 4 {
			reply = replyCell(n)
		} else {
			reply = convShapeNA(notReply)
		}
		return convShapeRow{name, []convShapeCell{
			mainCell(n, convShapeLatest, shown), mainCell(n, convShapeAround, shown),
			mainCell(n, convShapeBefore, shown), mainCell(n, convShapeAfter, shown),
			parentCell(n, n < 4), reply, changesCell(n),
		}}
	}
	return convShapeTable{"表2", []string{"開", "ま", "前", "後", "ス親", "ス返信", "変"}, []convShapeRow{
		row("形1", 0, true), row("形2", 1, true), row("形3", 2, false), row("形4", 3, true),
		row("形5", 4, false), row("形6", 5, false),
	}}
}

func TestConvShapeTable2(t *testing.T) { convShapeRunTable(t, convShapeTable2()) }

// TestConvShapeM9 は、返る行の全体（M9）を、形の混ざった会話の 9 つの読みで確かめる。
func TestConvShapeM9(t *testing.T) {
	e := convShapeOpen(t)
	for _, dm := range []bool{false, true} {
		t.Run(fmt.Sprintf("dm=%v", dm), func(t *testing.T) {
			t.Parallel()
			f := convShapeForm(t, e, dm)
			f.check("M9", convShapeLatest, f.owner, 0, 0, f.main(), convShapeNone)
			f.check("M9", convShapeAround, f.owner, 0, f.seqOf(f.f2[0]), f.main(), convShapeNone)
			f.check("M9", convShapeBefore, f.owner, 0, math.MaxInt64, f.main(), convShapeNone)
			f.check("M9", convShapeAfter, f.owner, 0, 0, f.main(), convShapeNone)
			f.threadAll("M9", f.f2[0])
			f.threadAll("M9", f.f4[0])
			f.check("M9", convShapeChanges, f.owner, 0, 0,
				f.ids(`SELECT id FROM messages WHERE conversation_id = $1 AND change_seq > 0`, f.conv), convShapeNone)
		})
	}
}

// ---------------------------------------------------------------------------
// 表 5：境目 × 読み
// ---------------------------------------------------------------------------

// flat は、本流に n 件だけある会話。
func (e *convShapeEnv) flat(t *testing.T, n int) (*convShapeW, []int64) {
	t.Helper()
	w := e.channel(t)
	if n == 0 {
		return w, []int64{}
	}
	return w, w.bulk(w.other, n, 0)
}

// thread は、返信が n 件ある親を 1 つ持つ会話。
func (e *convShapeEnv) thread(t *testing.T, n int) (*convShapeW, int64, []int64) {
	t.Helper()
	w := e.channel(t)
	p := w.bulk(w.owner, 1, 0)[0]
	if n == 0 {
		return w, p, []int64{}
	}
	return w, p, w.bulk(w.other, n, p)
}

// convShapeSpan は、ids の [from, to)。
func convShapeSpan(ids []int64, from, to int) []int64 { return append([]int64{}, ids[from:to]...) }

// convShapeList は、本流とスレッドで同じ形の読み（開・前・後・まわり）を、同じコードで扱う。
type convShapeList struct {
	w                             *convShapeW
	parent                        int64
	ids                           []int64
	latest, around, before, after convShapeOp
}

func (e *convShapeEnv) list(t *testing.T, thread bool, n int) convShapeList {
	t.Helper()
	if thread {
		w, p, ids := e.thread(t, n)
		return convShapeList{w, p, ids, convShapeThread, convShapeThreadAround, convShapeThreadBefore, convShapeThreadAfter}
	}
	w, ids := e.flat(t, n)
	return convShapeList{w, 0, ids, convShapeLatest, convShapeAround, convShapeBefore, convShapeAfter}
}

func (l convShapeList) seq(i int) int64 { return l.w.seqOf(l.ids[i]) }

// chk は、ids の [from, to) が返ることを確かめる。
func (l convShapeList) chk(label string, op convShapeOp, seq int64, from, to int, f convShapeFlags) {
	l.w.t.Helper()
	l.w.check(label, op, l.w.owner, l.parent, seq, convShapeSpan(l.ids, from, to), f)
}

// convShapeBoundary は、境目 1 つの、列ごとの確かめ。
func convShapeBoundary(row string, col convShapeOp, thread bool) func(t *testing.T, e *convShapeEnv) {
	return func(t *testing.T, e *convShapeEnv) {
		t.Helper()
		mk := func(n int) convShapeList { return e.list(t, thread, n) }
		maxq := int64(math.MaxInt64)
		switch row + "/" + convShapeOpNames[col] {
		case "B1/開":
			l := mk(0)
			l.chk(row, l.latest, 0, 0, 0, convShapeNone)
		case "B1/ま":
			l := mk(0)
			l.chk(row, l.around, 1, 0, 0, convShapeNone)
		case "B1/前":
			l := mk(3)
			l.chk(row, l.before, l.seq(0), 0, 0, convShapeNone)
		case "B1/後":
			l := mk(3)
			l.chk(row, l.after, l.seq(2), 0, 0, convShapeNone)

		case "B2/開":
			l := mk(50)
			l.chk(row, l.latest, 0, 0, 50, convShapeNone)
		case "B2/ま":
			l := mk(50)
			l.chk(row, l.around, l.seq(25), 0, 50, convShapeNone)
		case "B2/前":
			l := mk(60) // 新しい側にも行があるが、前の読みの「新しい分」の印は付かない
			l.chk(row, l.before, l.seq(50), 0, 50, convShapeNone)
		case "B2/後":
			l := mk(60) // 古い側にも行があるが、後の読みの「古い分」の印は付かない
			l.chk(row, l.after, l.seq(9), 10, 60, convShapeNone)

		case "B3/開":
			l := mk(51)
			l.chk(row, l.latest, 0, 1, 51, convShapeOlder)
		case "B3/ま":
			l := mk(51)
			l.chk(row+" 古い側 26", l.around, l.seq(26), 1, 51, convShapeOlder)
			l.chk(row+" 新しい側 26", l.around, l.seq(25), 0, 50, convShapeNewer)
			l = mk(52)
			l.chk(row+" 両側 26", l.around, l.seq(26), 1, 51, convShapeBoth)
		case "B3/前":
			l := mk(51)
			l.chk(row, l.before, maxq, 1, 51, convShapeOlder)
			l = mk(60)
			l.chk(row+" 新しい側あり", l.before, l.seq(51), 1, 51, convShapeOlder)
		case "B3/後":
			l := mk(51)
			l.chk(row, l.after, 0, 0, 50, convShapeNewer)
			l = mk(60)
			l.chk(row+" 古い側あり", l.after, l.seq(8), 9, 59, convShapeNewer)

		case "B4/ま":
			l := mk(60)
			l.chk(row+" 古い側 0", l.around, l.seq(0), 0, 25, convShapeNewer)
			l.chk(row+" 新しい側 0", l.around, l.seq(59)+1, 35, 60, convShapeOlder)
			l = mk(50)
			l.chk(row+" 古い側が足りない", l.around, l.seq(10), 0, 35, convShapeNewer)
			l.chk(row+" 新しい側が足りない", l.around, l.seq(40), 15, 50, convShapeOlder)
			l = mk(20)
			l.chk(row+" 両側が足りない", l.around, l.seq(10), 0, 20, convShapeNone)

		case "B7/ま", "B7/前", "B7/後":
			l := mk(60)
			for _, q := range []int64{l.seq(59) + 5, maxq} {
				switch col {
				case convShapeAround:
					l.chk(row, l.around, q, 35, 60, convShapeOlder)
				case convShapeBefore:
					l.chk(row, l.before, q, 10, 60, convShapeOlder)
				default:
					l.chk(row, l.after, q, 0, 0, convShapeNone)
				}
			}

		case "B8/ま":
			l := mk(60)
			// 指す番号 1 は、本流では一番古い行、スレッドでは親の番号（返信より古い）。
			l.chk(row, l.around, 1, 0, 25, convShapeNewer)
		case "B8/前":
			l := mk(60)
			l.chk(row, l.before, 1, 0, 0, convShapeNone)
		case "B8/後":
			l := mk(60)
			l.chk(row, l.after, 0, 0, 50, convShapeNewer)

		case "B8b/ま":
			l := mk(60)
			l.chk(row+" 一番古い", l.around, l.seq(0), 0, 25, convShapeNewer)
			l.chk(row+" 一番新しい", l.around, l.seq(59), 34, 60, convShapeOlder)
		case "B8b/前":
			l := mk(60)
			l.chk(row+" 一番古い", l.before, l.seq(0), 0, 0, convShapeNone)
			l.chk(row+" 一番新しい", l.before, l.seq(59), 9, 59, convShapeOlder)
		case "B8b/後":
			l := mk(60)
			l.chk(row+" 一番古い", l.after, l.seq(0), 1, 51, convShapeNewer)
			l.chk(row+" 一番新しい", l.after, l.seq(59), 0, 0, convShapeNone)
			l = mk(51)
			l.chk(row+" ちょうど 50 件", l.after, l.seq(0), 1, 51, convShapeNone)

		case "B9/開":
			l := mk(51)
			l.w.decorate(l.ids[0])
			l.chk(row, l.latest, 0, 1, 51, convShapeOlder)
		case "B9/ま":
			l := mk(52)
			l.w.decorate(l.ids[0])
			l.w.decorate(l.ids[51])
			l.chk(row, l.around, l.seq(26), 1, 51, convShapeBoth)
		case "B9/前":
			l := mk(51)
			l.w.decorate(l.ids[0])
			l.chk(row, l.before, maxq, 1, 51, convShapeOlder)
		case "B9/後":
			l := mk(51)
			l.w.decorate(l.ids[50])
			l.chk(row, l.after, 0, 0, 50, convShapeNewer)
		default:
			t.Fatalf("テストの道具：%s のマスがありません", row+"/"+convShapeOpNames[col])
		}
	}
}

// gap は、B5・B6：出さない行が間にある並び。shown は出る行（番号順）、hidden は出ない行。
func (e *convShapeEnv) gap(t *testing.T, thread bool, nShown int) (l convShapeList) {
	t.Helper()
	w := e.channel(t)
	if thread {
		p := w.bulk(w.owner, 1, 0)[0]
		q := w.bulk(w.owner, 1, 0)[0] // ほかの親
		var ids []int64
		for i := 0; i < nShown; i++ {
			ids = append(ids, w.bulk(w.other, 1, p)[0])
			w.markDeleted(w.bulk(w.other, 1, p)...)
			w.bulk(w.other, 1, q)
		}
		return convShapeList{w, p, ids, convShapeThread, convShapeThreadAround, convShapeThreadBefore, convShapeThreadAfter}
	}
	// 先頭は、返信を持つ本流の行。そのあと「返信・削除済み（返信なし）・出る行」をくり返す。
	ids := w.bulk(w.other, 1, 0)
	root := ids[0]
	for i := 1; i < nShown; i++ {
		w.bulk(w.owner, 1, root)
		w.markDeleted(w.bulk(w.other, 1, 0)...)
		ids = append(ids, w.bulk(w.other, 1, 0)[0])
	}
	return convShapeList{w, 0, ids, convShapeLatest, convShapeAround, convShapeBefore, convShapeAfter}
}

func convShapeB5(col convShapeOp, thread bool) func(t *testing.T, e *convShapeEnv) {
	return func(t *testing.T, e *convShapeEnv) {
		switch col {
		case convShapeLatest:
			l := e.gap(t, thread, 50)
			l.chk("B5 ちょうど 50", l.latest, 0, 0, 50, convShapeNone)
			l = e.gap(t, thread, 51)
			l.chk("B5 51", l.latest, 0, 1, 51, convShapeOlder)
		case convShapeAround:
			l := e.gap(t, thread, 50)
			l.chk("B5", l.around, l.seq(25), 0, 50, convShapeNone)
		case convShapeBefore:
			l := e.gap(t, thread, 60)
			l.chk("B5", l.before, l.seq(50), 0, 50, convShapeNone)
		case convShapeAfter:
			l := e.gap(t, thread, 60)
			l.chk("B5", l.after, l.seq(9), 10, 60, convShapeNone)
		}
	}
}

// B6：指した番号の行が、返信・削除済みで出ない。
func convShapeB6(col convShapeOp, thread bool) func(t *testing.T, e *convShapeEnv) {
	return func(t *testing.T, e *convShapeEnv) {
		kinds := []string{"削除済み", "返信"}
		if thread {
			kinds = []string{"削除済みの返信", "本流の行の番号"}
		}
		for _, kind := range kinds {
			l := e.list(t, thread, 30)
			w := l.w
			var x int64
			switch kind {
			case "削除済み":
				x = w.bulk(w.other, 1, 0)[0]
				w.markDeleted(x)
			case "返信":
				x = w.bulk(w.other, 1, l.ids[0])[0]
			case "削除済みの返信":
				x = w.bulk(w.other, 1, l.parent)[0]
				w.markDeleted(x)
			case "本流の行の番号":
				x = w.bulk(w.other, 1, 0)[0]
			}
			l.ids = append(l.ids, w.bulk(w.other, 30, l.parent)...)
			q := w.seqOf(x)
			switch col {
			case convShapeAround:
				l.chk("B6 "+kind, l.around, q, 5, 55, convShapeBoth)
			case convShapeBefore:
				l.chk("B6 "+kind, l.before, q, 0, 30, convShapeNone)
			case convShapeAfter:
				l.chk("B6 "+kind, l.after, q, 30, 60, convShapeNone)
			}
		}
	}
}

// changed は、n 件の本流を 1 つずつ版を付けて作る。
func (w *convShapeW) changed(n int) []int64 {
	ids := w.bulk(w.other, n, 0)
	w.bumpEach(ids...)
	return ids
}

// pair は、親と返信を作り、同じ 1 つの版を付ける（返信の削除の形）。
func (w *convShapeW) pair() []int64 {
	p := w.bulk(w.owner, 1, 0)[0]
	r := w.bulk(w.other, 1, p)[0]
	w.markDeleted(r)
	w.bump(p, r)
	return []int64{p, r}
}

func convShapeChangesBoundary(row string) func(t *testing.T, e *convShapeEnv) {
	return func(t *testing.T, e *convShapeEnv) {
		w := e.channel(t)
		ck := func(label string, after int64, ids []int64, f convShapeFlags) {
			t.Helper()
			w.check(row+" "+label, convShapeChanges, w.owner, 0, after, ids, f)
		}
		switch row {
		case "B1":
			ck("空の会話", 0, []int64{}, convShapeNone)
			ids := w.changed(3)
			ck("残り 0", w.version(ids[2]), []int64{}, convShapeNone)
		case "B2":
			ids := w.changed(50)
			ck("ちょうど 50", 0, ids, convShapeNone)
			ids = append(ids, w.changed(10)...)
			ck("途中から 50", w.version(ids[9]), ids[10:], convShapeNone)
		case "B3":
			ids := w.changed(51)
			ck("51", 0, ids[:50], convShapeMore)
		case "B5":
			// 返信・削除済みも数える：本流 17・返信 17・削除済み 17 の 51 行。
			roots := w.bulk(w.other, 17, 0)
			replies := w.bulk(w.other, 17, roots[0])
			dels := w.bulk(w.other, 17, 0)
			w.markDeleted(dels...)
			w.bumpEach(replies...)
			w.bumpEach(roots...)
			ids := append(append(append([]int64{}, dels...), replies...), roots...)
			ck("返信と削除済みも数える", 0, ids[:50], convShapeMore)
		case "B7":
			ids := w.changed(3)
			ck("最後より大きい", w.version(ids[2])+100, []int64{}, convShapeNone)
			ck("一番大きい数", math.MaxInt64, []int64{}, convShapeNone)
		case "B8":
			ids := w.changed(60)
			ck("版 0 から", 0, ids[:50], convShapeMore)
		case "B8b":
			pr := w.pair()
			ids := w.changed(3)
			ck("一番小さい版（2 行）", w.version(pr[0]), ids, convShapeNone)
			ck("最後の版", w.version(ids[2]), []int64{}, convShapeNone)
		case "B9":
			ids := w.changed(51)
			w.decorate(ids[50])
			ck("51 件目に付ける情報", 0, ids[:50], convShapeMore)
		case "B10":
			ids := w.changed(49)
			pr := w.pair()
			ck("49 で切る", 0, ids, convShapeMore)
			ck("続き", w.version(ids[48]), pr, convShapeNone)
			w2 := e.channel(t)
			a := w2.changed(48)
			b := w2.pair()
			c := w2.changed(1)
			w2.check("B10 2 行が 49・50 件目", convShapeChanges, w2.owner, 0, 0, append(append([]int64{}, a...), b...), convShapeMore)
			w2.check("B10 続き", convShapeChanges, w2.owner, 0, w2.version(b[0]), c, convShapeNone)
		case "B11":
			a := w.changed(2)
			b := w.pair()
			c := w.changed(2)
			ids := append(append(append([]int64{}, a...), b...), c...)
			ck("2 行とも出る", 0, ids, convShapeNone)
			if convShapeSameChangeOrdered {
				got, err := w.read(convShapeChanges, w.owner, 0, 0)
				if err != nil || len(got.Messages) != 6 || got.Messages[2].ID != b[0] || got.Messages[3].ID != b[1] {
					t.Errorf("B11: 親が先のはず（err=%v）", err)
				}
			}
		}
	}
}

// B12：返信の番号の順と、時刻の順が逆。
func convShapeB12(col convShapeOp) func(t *testing.T, e *convShapeEnv) {
	return func(t *testing.T, e *convShapeEnv) {
		w, p, rs := e.thread(t, 4)
		base := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
		for i, id := range rs {
			w.exec(`UPDATE messages SET created_at = $2 WHERE id = $1`, id, base.Add(time.Duration(-i)*time.Hour))
		}
		// 削除済みの返信は、時刻が一番新しくても数えない。
		w.exec(`UPDATE messages SET created_at = $2 WHERE id = $1`, rs[3], base.Add(24*time.Hour))
		w.markDeleted(rs[3])
		w.bump(p)
		parentTime := func(m Message) {
			t.Helper()
			if m.ReplyCount != 3 || m.LastReplyAt == nil || !m.LastReplyAt.Equal(base) {
				t.Errorf("親の返信 %d 件・時刻 %v（設計書は 3 件・%v）", m.ReplyCount, m.LastReplyAt, base)
			}
		}
		switch {
		case col == convShapeThread:
			w.threadAll("B12", p)
			got, err := w.read(convShapeThread, w.owner, p, 0)
			if err != nil {
				t.Fatal(err)
			}
			parentTime(*got.Parent)
		default:
			q := map[convShapeOp]int64{convShapeAround: w.seqOf(p), convShapeBefore: math.MaxInt64}[col]
			ids := []int64{p}
			if col == convShapeChanges {
				ids = []int64{rs[3], p}
			}
			w.check("B12", col, w.owner, 0, q, ids, convShapeNone)
			got, err := w.read(col, w.owner, 0, q)
			if err != nil {
				t.Fatal(err)
			}
			for _, m := range got.Messages {
				if m.ID == p {
					parentTime(m)
				}
			}
		}
	}
}

func convShapeTable5() convShapeTable {
	noSeq := "番号を指さない"
	sideOnly := "片側はまわりだけ"
	samePair := "通し番号は会話で 1 つずつ"
	boundary := func(row string) func(convShapeOp, bool) func(*testing.T, *convShapeEnv) {
		return func(col convShapeOp, thread bool) func(*testing.T, *convShapeEnv) {
			return convShapeBoundary(row, col, thread)
		}
	}
	main := func(fn func(convShapeOp, bool) func(*testing.T, *convShapeEnv), col convShapeOp) convShapeCell {
		return convShapeRun(fn(col, false))
	}
	// thread は「ス」の列：cols に並べた読みを、全部スレッドで行う。
	thread := func(fn func(convShapeOp, bool) func(*testing.T, *convShapeEnv), cols ...convShapeOp) convShapeCell {
		return convShapeRun(func(t *testing.T, e *convShapeEnv) {
			for _, c := range cols {
				t.Run(convShapeOpNames[c+4], func(t *testing.T) { fn(c, true)(t, e) })
			}
		})
	}
	all := []convShapeOp{convShapeLatest, convShapeAround, convShapeBefore, convShapeAfter}
	paged := []convShapeOp{convShapeAround, convShapeBefore, convShapeAfter}
	changes := func(row string) convShapeCell { return convShapeRun(convShapeChangesBoundary(row)) }
	full := func(row string, th convShapeCell) convShapeRow {
		f := boundary(row)
		return convShapeRow{row, []convShapeCell{
			main(f, convShapeLatest), main(f, convShapeAround), main(f, convShapeBefore), main(f, convShapeAfter), th, changes(row)}}
	}
	// noLatest は、「開」が起きない行。
	noLatest := func(row string, fn func(convShapeOp, bool) func(*testing.T, *convShapeEnv), ch convShapeCell) convShapeRow {
		return convShapeRow{row, []convShapeCell{convShapeNA(noSeq),
			main(fn, convShapeAround), main(fn, convShapeBefore), main(fn, convShapeAfter), thread(fn, paged...), ch}}
	}
	b1thread := convShapeRun(func(t *testing.T, e *convShapeEnv) {
		w, p, _ := e.thread(t, 0)
		w.check("B1 ス", convShapeThread, w.owner, p, 0, []int64{}, convShapeNone)
		w.check("B1 ス", convShapeThreadAround, w.owner, p, w.seqOf(p)+1, []int64{}, convShapeNone)
		w.check("B1 ス", convShapeThreadBefore, w.owner, p, 100, []int64{}, convShapeNone)
		w.check("B1 ス", convShapeThreadAfter, w.owner, p, 0, []int64{}, convShapeNone)
	})
	onlySame := func(row string) convShapeRow {
		return convShapeRow{row, []convShapeCell{convShapeNA(samePair), convShapeNA(samePair), convShapeNA(samePair),
			convShapeNA(samePair), convShapeNA(samePair), changes(row)}}
	}
	b12 := func(c convShapeOp) convShapeCell { return convShapeRun(convShapeB12(c)) }

	return convShapeTable{"表5", []string{"開", "ま", "前", "後", "ス", "変"}, []convShapeRow{
		full("B1", b1thread),
		full("B2", thread(boundary("B2"), all...)),
		full("B3", thread(boundary("B3"), all...)),
		{"B4", []convShapeCell{convShapeNA(sideOnly), main(boundary("B4"), convShapeAround), convShapeNA(sideOnly),
			convShapeNA(sideOnly), thread(boundary("B4"), convShapeAround), convShapeNA(sideOnly)}},
		{"B5", []convShapeCell{main(convShapeB5, convShapeLatest), main(convShapeB5, convShapeAround),
			main(convShapeB5, convShapeBefore), main(convShapeB5, convShapeAfter), thread(convShapeB5, all...), changes("B5")}},
		noLatest("B6", convShapeB6, convShapeNA("指すのは変わった番号で、行を指さない")),
		noLatest("B7", boundary("B7"), changes("B7")),
		noLatest("B8", boundary("B8"), changes("B8")),
		noLatest("B8b", boundary("B8b"), changes("B8b")),
		full("B9", thread(boundary("B9"), all...)),
		onlySame("B10"),
		onlySame("B11"),
		{"B12", []convShapeCell{b12(convShapeLatest), b12(convShapeAround), b12(convShapeBefore), b12(convShapeAfter),
			b12(convShapeThread), b12(convShapeChanges)}},
	}}
}

func TestConvShapeTable5(t *testing.T) { convShapeRunTable(t, convShapeTable5()) }

// 表 5 の下の「スレッドの親の場面」（スの 4 つとも）。
func TestConvShapeTable5Parents(t *testing.T) {
	e := convShapeOpen(t)
	t.Run("表5/親の番号が0以下/ス", func(t *testing.T) {
		w := e.channel(t)
		stranger := tNewUser(t, w.pool)
		for _, p := range []int64{0, -1, math.MinInt64} {
			w.threadErr("自分", w.owner, p, ErrMessageNotFound)
			// 読めるかより先に断る（R10①）。
			w.threadErr("読めない人", stranger, p, ErrMessageNotFound)
		}
	})
	t.Run("表5/親がない/ス", func(t *testing.T) {
		w := e.channel(t)
		w.send(w.owner, "x")
		w.threadErr("ない番号", w.owner, math.MaxInt64, ErrMessageNotFound)
	})
	t.Run("表5/親がほかの会話/ス", func(t *testing.T) {
		w, x := e.channel(t), e.channel(t)
		p := x.send(x.owner, "ほかの会話")
		x.reply(x.owner, p, "r")
		w.threadErr("ほかの会話", w.owner, p, ErrMessageNotFound)
	})
	t.Run("表5/親が返信/ス", func(t *testing.T) {
		w := e.channel(t)
		p := w.send(w.owner, "p")
		r := w.reply(w.owner, p, "r")
		w.threadErr("返信", w.owner, r, ErrMessageNotFound)
	})
	t.Run("表5/親が削除済みで返信0件/ス", func(t *testing.T) {
		w := e.channel(t)
		p := w.send(w.owner, "p")
		r := w.reply(w.other, p, "r")
		w.del(p)
		w.del(r)
		w.threadAll("削除済み・返信 0 件", p)
	})
	t.Run("表5/親に全部付いて返信0件/ス", func(t *testing.T) {
		w := e.channel(t)
		p := w.sendAtt(w.other, 0, "全部", []Attachment{w.upload(w.other, atcPNG(6, 4), "p.png")})
		w.mention(p, true, w.owner)
		w.react(p, w.owner, "👍")
		r := w.reply(w.other, p, "消す返信")
		w.mention(r, false, w.owner)
		w.del(r)
		w.threadAll("返信 0 件", p)
		if m := w.want(w.owner, p)[0]; m.ReplyMentionsMe {
			t.Error("返信がないのに返信の自分宛て")
		}
	})
}

// ---------------------------------------------------------------------------
// 表 6：付ける情報の値 × どの行に付いたか
// ---------------------------------------------------------------------------

// convShapeDeco は、対象の行 id と、隣の行 nb に情報を付ける。
type convShapeDeco func(w *convShapeW, id, nb int64)

type convShapePlace int

const (
	convShapeAtMain convShapePlace = iota
	convShapeAtReply
	convShapeAtParent
	convShapeAtChange
)

// convShapeAt は、deco を付けて、place の行として読んで確かめる。after は、付けたあとの中身をさらに確かめる（nil でよい）。
func convShapeAt(t *testing.T, w *convShapeW, place convShapePlace, deco convShapeDeco, after func(m Message, isReply bool)) {
	t.Helper()
	// see は、設計書の値そのもの（文字・件数）を、実際の返事でも確かめる。
	see := func(op convShapeOp, parent, id int64, isReply bool) {
		t.Helper()
		if after == nil {
			return
		}
		got, err := w.read(op, w.owner, parent, 0)
		if err != nil {
			t.Fatal(err)
		}
		if got.Parent != nil && got.Parent.ID == id {
			after(*got.Parent, isReply)
			return
		}
		for _, m := range got.Messages {
			if m.ID == id {
				after(m, isReply)
				return
			}
		}
		t.Errorf("行 %d が %s にない", id, convShapeOpNames[op])
	}
	roots := func() []int64 {
		return w.ids(`SELECT id FROM messages m WHERE conversation_id = $1 AND parent_id IS NULL AND (deleted_at IS NULL
		   OR EXISTS (SELECT 1 FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL)) ORDER BY seq`, w.conv)
	}
	switch place {
	case convShapeAtMain:
		m, n := w.send(w.other, "対象"), w.send(w.other, "隣")
		deco(w, m, n)
		ids := roots()
		w.check("本流", convShapeLatest, w.owner, 0, 0, ids, convShapeNone)
		w.check("本流", convShapeAround, w.owner, 0, w.seqOf(n), ids, convShapeNone)
		w.check("本流", convShapeBefore, w.owner, 0, math.MaxInt64, ids, convShapeNone)
		w.check("本流", convShapeAfter, w.owner, 0, 0, ids, convShapeNone)
		see(convShapeLatest, 0, m, false)
	case convShapeAtReply:
		p := w.send(w.owner, "親")
		r, n := w.reply(w.other, p, "対象"), w.reply(w.other, p, "隣")
		deco(w, r, n)
		w.threadAll("返信", p)
		if slices.Contains(w.live(p), r) {
			see(convShapeThread, p, r, true)
		} else {
			see(convShapeChanges, 0, r, true)
			w.check("返信（削除済みは変だけ）", convShapeChanges, w.owner, 0, 0,
				w.ids(`SELECT id FROM messages WHERE conversation_id = $1 AND change_seq > 0`, w.conv), convShapeNone)
		}
	case convShapeAtParent:
		m, n := w.send(w.other, "対象の親"), w.send(w.other, "隣")
		w.reply(w.owner, m, "返信")
		deco(w, m, n)
		w.threadAll("親", m)
		see(convShapeThread, m, m, false)
	case convShapeAtChange:
		m, n := w.send(w.other, "対象"), w.send(w.other, "隣")
		p := w.send(w.owner, "親")
		r, n2 := w.reply(w.other, p, "対象の返信"), w.reply(w.other, p, "隣の返信")
		deco(w, m, n)
		deco(w, r, n2)
		for _, id := range []int64{m, n, r, n2} {
			if w.version(id) == 0 {
				w.bump(id)
			}
		}
		w.check("変", convShapeChanges, w.owner, 0, 0,
			w.ids(`SELECT id FROM messages WHERE conversation_id = $1 AND change_seq > 0`, w.conv), convShapeNone)
		see(convShapeChanges, 0, m, false)
		see(convShapeChanges, 0, r, true)
	}
}

// convShapeEmojis は、一覧にある絵文字の先頭から n 個。
func convShapeEmojis(n int) []string { return strings.Fields(emojiList)[:n] }

func (w *convShapeW) isReply(id int64) bool {
	return w.one(`SELECT COALESCE(parent_id, 0) FROM messages WHERE id = $1`, id) != 0
}

// replyMention は、本流の行 root に、author が返信して users を呼ぶ。
func (w *convShapeW) replyMention(root, author int64, users ...int64) int64 {
	r := w.reply(author, root, "呼ぶ返信")
	w.mention(r, false, users...)
	return r
}

type convShapeK struct {
	name  string
	deco  convShapeDeco
	after func(t *testing.T, m Message, isReply bool)
	dm    bool // DM でも確かめる
}

func convShapeKList() []convShapeK {
	full := func(w *convShapeW, id int64) {
		w.attach(id, []Attachment{w.upload(w.other, atcPNG(6, 4), "p.png")})
		w.mention(id, true, w.owner)
		w.react(id, w.owner, "👍")
		if !w.isReply(id) {
			w.replyMention(id, w.other, w.owner)
		}
	}
	return []convShapeK{
		{name: "K1", deco: func(w *convShapeW, id, nb int64) { full(w, id) },
			after: func(t *testing.T, m Message, isReply bool) {
				if len(m.Reactions) != 1 || len(m.Mentions) != 1 || len(m.Attachments) != 1 || m.ReplyMentionsMe == isReply {
					t.Errorf("K1: 全部ある行になっていない: %+v", m)
				}
			}},
		{name: "K2", deco: func(w *convShapeW, id, nb int64) {
			us := w.members(10)
			for _, u := range us {
				w.react(id, u, "👍")
				w.react(nb, u, "👍")
			}
			w.react(id, w.owner, "👍")
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Reactions) != 1 || m.Reactions[0].Count != 11 || len(m.Reactions[0].Users) != 10 || !m.Reactions[0].Mine {
				t.Errorf("K2: %+v", m.Reactions)
			}
		}},
		{name: "K3", deco: func(w *convShapeW, id, nb int64) {
			us := w.members(3)
			for i, e := range convShapeEmojis(20) {
				for _, u := range us[:i%3+1] {
					w.react(id, u, e)
				}
			}
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Reactions) != 20 {
				t.Errorf("K3: %d 種", len(m.Reactions))
			}
		}},
		{name: "K4", deco: func(w *convShapeW, id, nb int64) {
			us := w.members(3) // 番号の小さい順
			w.react(id, us[2], "😁")
			w.react(id, us[1], "😁")
			w.react(id, us[2], "😀")
			w.react(id, us[0], "😁")
			w.react(id, us[0], "😀")
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Reactions) != 2 || m.Reactions[0].Emoji != "😁" || m.Reactions[0].Users[0].ID < m.Reactions[0].Users[2].ID {
				t.Errorf("K4: %+v", m.Reactions)
			}
		}},
		{name: "K5", deco: func(w *convShapeW, id, nb int64) {
			us := w.members(3)
			w.react(id, us[0], "😀")
			w.react(id, us[1], "😁")
			w.react(id, us[2], "😀")
			w.unreact(id, us[0], "😀")
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Reactions) != 2 || m.Reactions[0].Emoji != "😁" || m.Reactions[1].Count != 1 {
				t.Errorf("K5: %+v", m.Reactions)
			}
		}},
		{name: "K6", deco: func(w *convShapeW, id, nb int64) {
			us := w.members(3)
			// 同じ時刻。番号の大きい人・文字の大きい絵文字から先に入れる。
			for _, e := range []string{"😁", "😀"} {
				for i := 2; i >= 0; i-- {
					w.rawReact(id, us[i], e, 7)
				}
			}
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Reactions) != 2 || m.Reactions[0].Emoji != "😀" || len(m.Reactions[0].Users) != 3 ||
				m.Reactions[0].Users[0].ID > m.Reactions[0].Users[2].ID {
				t.Errorf("K6: %+v", m.Reactions)
			}
		}},
		{name: "K7", deco: func(w *convShapeW, id, nb int64) {
			us := w.members(2)
			w.react(id, us[0], "👍")
			w.react(nb, us[1], "👍")
			w.react(nb, w.owner, "👍")
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Reactions) != 1 || m.Reactions[0].Count != 1 || m.Reactions[0].Mine {
				t.Errorf("K7: %+v", m.Reactions)
			}
		}},
		{name: "K8", deco: func(w *convShapeW, id, nb int64) {
			a, b := w.member("やめる"), w.member("キック")
			w.react(id, a, "👍")
			w.react(id, b, "👍")
			// 書いた人（other）も、やめた人にする。場面ごとに 1 回だけ。
			w.gone(a, "left")
			w.gone(b, "kicked")
			if _, _, act := w.userName(w.author(id)); act {
				w.gone(w.author(id), "left")
			}
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Reactions) != 1 || m.Reactions[0].Count != 2 || len(m.Reactions[0].Users) != 2 || m.UserDisplayName == "" {
				t.Errorf("K8: %+v", m)
			}
		}},
		{name: "K9/1人と自分", deco: func(w *convShapeW, id, nb int64) {
			w.mention(id, false, w.owner)
			w.mention(nb, false, w.author(nb))
		}},
		{name: "K9/50人", deco: func(w *convShapeW, id, nb int64) {
			us := w.members(MentionLimit)
			slices.Reverse(us)
			w.mention(id, false, us...)
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Mentions) != 50 {
				t.Errorf("K9: %d 人", len(m.Mentions))
			}
		}},
		{name: "K9/やめた人とキックされた人", deco: func(w *convShapeW, id, nb int64) {
			a, b := w.member("やめる"), w.member("キック")
			w.mention(id, false, b, w.owner, a, w.author(id))
			w.gone(a, "left")
			w.gone(b, "kicked")
		}, after: func(t *testing.T, m Message, _ bool) {
			n := 0
			for _, u := range m.Mentions {
				if !u.Active {
					n++
				}
			}
			if len(m.Mentions) != 4 || n != 2 {
				t.Errorf("K9: %+v", m.Mentions)
			}
		}},
		{name: "K10", dm: true, deco: func(w *convShapeW, id, nb int64) {
			w.mention(id, true)          // @channel だけ
			w.mention(nb, true, w.owner) // 名前と両方
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Mentions) != 0 {
				t.Errorf("K10: @channel だけなのに並びが %+v", m.Mentions)
			}
		}},
		{name: "K11", deco: func(w *convShapeW, id, nb int64) {
			if w.isReply(id) {
				// 返信の行には付かない：返信自身が自分を呼んでいても印なし。
				w.mention(id, false, w.owner)
				w.mention(nb, false, w.owner)
				return
			}
			w.replyMention(id, w.other, w.owner) // 1 件
			w.replyMention(nb, w.other, w.owner) // 2 件
			w.replyMention(nb, w.other, w.owner)
		}, after: func(t *testing.T, m Message, isReply bool) {
			if m.ReplyMentionsMe == isReply {
				t.Errorf("K11: 返信の自分宛て = %v（返信の行 %v）", m.ReplyMentionsMe, isReply)
			}
		}},
		{name: "K12", deco: func(w *convShapeW, id, nb int64) {
			c := w.member("ほか2")
			if w.isReply(id) {
				w.mention(id, false, w.owner)
				w.mention(nb, false, c)
				return
			}
			w.replyMention(id, w.owner, w.owner) // 自分が書いた返信だけ
			w.del(w.replyMention(id, w.other, w.owner))
			w.replyMention(id, w.other, c) // ほかの人宛てだけ
			w.replyMention(nb, c, w.other)
		}, after: func(t *testing.T, m Message, _ bool) {
			if m.ReplyMentionsMe {
				t.Error("K12: 印が付いている")
			}
		}},
		{name: "K13/1個と10個", deco: func(w *convShapeW, id, nb int64) {
			w.attach(id, []Attachment{w.upload(w.author(id), atcPNG(6, 4), "1.png")})
			var ten []Attachment
			for i := 0; i < 10; i++ {
				ten = append(ten, w.upload(w.author(nb), atcPNG(3+i, 4), fmt.Sprintf("%d.png", i)))
			}
			w.attach(nb, ten)
		}},
		{name: "K13/画像と大きさのない動画", deco: func(w *convShapeW, id, nb int64) {
			u := w.author(id)
			w.attach(id, []Attachment{w.upload(u, atcPNG(6, 4), "a.png"), w.upload(u, atcMP4(10), "b.mp4"),
				w.upload(u, atcPNG(5, 5), "c.png")})
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Attachments) != 3 || m.Attachments[1].Width != nil || m.Attachments[1].Height != nil ||
				m.Attachments[0].Width == nil || m.Attachments[2].Width == nil {
				t.Errorf("K13: %+v", m.Attachments)
			}
		}},
		{name: "K14", deco: func(w *convShapeW, id, nb int64) {
			u := w.author(id)
			a := []Attachment{w.upload(u, atcPNG(3, 4), "1.png"), w.upload(u, atcPNG(4, 4), "2.png"), w.upload(u, atcPNG(5, 4), "3.png")}
			w.attach(id, []Attachment{a[2], a[0], a[1]}) // 番号の順と違う順
			// 編集で足す：番号の小さい添付（先にアップロードした分）が、残した添付のあとに並ぶ。
			// （保存したあとの並び＝残した元の添付のあとに足した分。F-16「表示」）
			x, y := w.upload(u, atcPNG(3, 4), "先.png"), w.upload(u, atcPNG(4, 4), "後.png")
			w.attach(nb, []Attachment{y})
			w.attach(nb, []Attachment{y, x})
		}, after: func(t *testing.T, m Message, _ bool) {
			if len(m.Attachments) != 3 || m.Attachments[0].FileName != "3.png" || m.Attachments[1].FileName != "1.png" {
				t.Errorf("K14: %+v", m.Attachments)
			}
		}},
		{name: "K15/添付だけ", deco: func(w *convShapeW, id, nb int64) {
			w.attach(id, []Attachment{w.upload(w.author(id), atcPNG(6, 4), "p.png")})
			w.edit(id, "")
		}, after: func(t *testing.T, m Message, _ bool) {
			if m.Body != "" || len(m.Attachments) != 1 {
				t.Errorf("K15: %q %d", m.Body, len(m.Attachments))
			}
		}},
		{name: "K15/4000文字の絵文字", deco: func(w *convShapeW, id, nb int64) { w.edit(id, strings.Repeat("😀", 4000)) },
			after: func(t *testing.T, m Message, _ bool) {
				if m.Body != strings.Repeat("😀", 4000) {
					t.Error("K15: 本文が違う")
				}
			}},
		{name: "K15/改行と引用符と逆斜線", deco: func(w *convShapeW, id, nb int64) { w.edit(id, convShapeOddBody) },
			after: func(t *testing.T, m Message, _ bool) {
				if m.Body != convShapeOddBody {
					t.Errorf("K15: %q", m.Body)
				}
			}},
		{name: "K16", deco: func(w *convShapeW, id, nb int64) {
			if !w.isReply(id) && len(w.live(id)) == 0 {
				w.reply(w.owner, id, "残る返信") // 返信がないと本流に出ない
			}
			w.edit(id, "編集した")
			w.del(id)
		}, after: func(t *testing.T, m Message, _ bool) {
			if !m.Deleted || m.EditedAt == nil || m.Body != "" {
				t.Errorf("K16: %+v", m)
			}
		}},
	}
}

const convShapeOddBody = "1 行目\n2 行目 \"二重\" '一重' {a,b} NULL \\ \\\\ \\n end"

// convShapeK17 は、20 種 × 10 人を 50 件に、返信 1,000 件の親を作る（まとめて入れる）。
func convShapeK17(t *testing.T, e *convShapeEnv, place convShapePlace) {
	w := e.channel(t)
	us := append([]int64{w.owner}, w.members(9)...)
	emojis := convShapeEmojis(20)
	load := func(ids []int64) {
		t.Helper()
		var mids, uids []int64
		var es []string
		var ranks []int32
		for _, id := range ids {
			for i, em := range emojis {
				for j, u := range us {
					rank := i*10 + j
					mids, uids, es, ranks = append(mids, id), append(uids, u), append(es, em), append(ranks, int32(rank))
					w.extra(id).reacts = append(w.extra(id).reacts, convShapeReact{em, u, rank})
				}
			}
		}
		w.exec(`INSERT INTO reactions (message_id, user_id, emoji, created_at)
		        SELECT m, u, e, timestamptz '2026-01-02 03:00:00+00' + r * interval '1 millisecond'
		          FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::int[]) AS x(m, u, e, r)`, mids, uids, es, ranks)
	}
	switch place {
	case convShapeAtMain:
		ids := w.bulk(w.other, 50, 0)
		load(ids)
		w.check("K17 本流", convShapeLatest, w.owner, 0, 0, ids, convShapeNone)
		w.check("K17 本流", convShapeAround, w.owner, 0, w.seqOf(ids[25]), ids, convShapeNone)
		w.check("K17 本流", convShapeBefore, w.owner, 0, math.MaxInt64, ids, convShapeNone)
		w.check("K17 本流", convShapeAfter, w.owner, 0, 0, ids, convShapeNone)
	case convShapeAtReply:
		p := w.bulk(w.owner, 1, 0)[0]
		ids := w.bulk(w.other, 50, p)
		load(ids)
		w.threadAll("K17 返信", p)
	case convShapeAtParent:
		p := w.bulk(w.owner, 1, 0)[0]
		load([]int64{p})
		ids := w.bulk(w.other, 1000, p)
		if m := w.want(w.owner, p)[0]; m.ReplyCount != 1000 || len(m.Reactions) != 20 {
			t.Fatalf("テストの道具：親の数 %d・%d 種", m.ReplyCount, len(m.Reactions))
		}
		w.check("K17 親", convShapeThread, w.owner, p, 0, ids[950:], convShapeOlder)
		w.check("K17 親", convShapeThreadBefore, w.owner, p, math.MaxInt64, ids[950:], convShapeOlder)
		w.check("K17 親", convShapeThreadAfter, w.owner, p, 0, ids[:50], convShapeNewer)
		w.check("K17 親", convShapeThreadAround, w.owner, p, w.seqOf(ids[500]), ids[475:525], convShapeBoth)
	case convShapeAtChange:
		ids := w.changed(50)
		load(ids)
		w.check("K17 変", convShapeChanges, w.owner, 0, 0, ids, convShapeNone)
	}
}

func convShapeTable6() convShapeTable {
	// K9・K13・K15 は値がいくつもあるので、1 行の中で場面を分けて回す（行の数は設計書どおり 17）。
	groups := map[string][]convShapeK{}
	order := []string{}
	for _, k := range convShapeKList() {
		name, _, _ := strings.Cut(k.name, "/")
		if groups[name] == nil {
			order = append(order, name)
		}
		groups[name] = append(groups[name], k)
	}
	tb := convShapeTable{name: "表6", cols: []string{"本流の行", "返信の行", "スレッドの親", "変わった分の行"}}
	for _, name := range order {
		ks := groups[name]
		row := convShapeRow{name: name}
		for place := convShapeAtMain; place <= convShapeAtChange; place++ {
			row.cells = append(row.cells, convShapeRun(func(t *testing.T, e *convShapeEnv) {
				for _, k := range ks {
					run := func(t *testing.T, w *convShapeW) {
						var after func(Message, bool)
						if k.after != nil {
							after = func(m Message, r bool) { t.Helper(); k.after(t, m, r) }
						}
						convShapeAt(t, w, place, k.deco, after)
					}
					t.Run(k.name, func(t *testing.T) { run(t, e.channel(t)) })
					if k.dm {
						t.Run(k.name+"/DM", func(t *testing.T) { run(t, e.dmWorld(t)) })
					}
				}
			}))
		}
		tb.rows = append(tb.rows, row)
	}
	k17 := convShapeRow{name: "K17"}
	for place := convShapeAtMain; place <= convShapeAtChange; place++ {
		k17.cells = append(k17.cells, convShapeRun(func(t *testing.T, e *convShapeEnv) { convShapeK17(t, e, place) }))
	}
	tb.rows = append(tb.rows, k17)
	return tb
}

func TestConvShapeTable6(t *testing.T) { convShapeRunTable(t, convShapeTable6()) }

// ---------------------------------------------------------------------------
// Z5（M8）：同じメッセージを、ほかの道で読む
// ---------------------------------------------------------------------------

// row は、会話の列の読み（本流なら開く、返信ならスレッドを開く）の、そのメッセージの行。
func (w *convShapeW) row(viewer, id int64) Message {
	w.t.Helper()
	var got convShapeGot
	var err error
	if p := w.one(`SELECT COALESCE(parent_id, 0) FROM messages WHERE id = $1`, id); p != 0 {
		got, err = w.read(convShapeThread, viewer, p, 0)
	} else {
		got, err = w.read(convShapeLatest, viewer, 0, 0)
	}
	if err != nil {
		w.t.Fatal(err)
	}
	for _, m := range got.Messages {
		if m.ID == id {
			return m
		}
	}
	w.t.Fatalf("会話の列に行 %d がない", id)
	return Message{}
}

// same は、ほかの道の返事 other が、会話の列の行と全部の項目で同じことを確かめる。
func (w *convShapeW) same(path string, viewer int64, other Message, err error) {
	w.t.Helper()
	if err != nil {
		w.t.Errorf("Z5 %s: %v", path, err)
		return
	}
	row := w.row(viewer, other.ID)
	if d := convShapeDiff(other, row); d != "" {
		w.t.Errorf("Z5 %s: 会話の列の読みと違う（実際＝%s／設計書＝会話の列の行）\n%s", path, path, d)
	}
}

func TestConvShapeZ5(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	for _, k := range []struct {
		name           string
		dm, reply, two bool
	}{{"チャンネル/本流", false, false, false}, {"チャンネル/返信", false, true, false}, {"DM/本流", true, false, false}, {"DM/返信", true, true, false}} {
		t.Run(k.name, func(t *testing.T) {
			t.Parallel()
			var w *convShapeW
			if k.dm {
				w = e.dmWorld(t)
			} else {
				w = e.channel(t)
			}
			var parent int64
			if k.reply {
				parent = w.send(w.other, "親")
			}
			// 送信と 2 回目の送信（宛先・添付つき）。書いた人は自分。
			att := []Attachment{w.upload(w.owner, atcPNG(6, 4), "p.png"), w.upload(w.owner, atcMP4(10), "v.mp4")}
			login := w.logins([]int64{w.other})[0]
			body, key := "送る @"+login+" @channel", tKey()
			in := MentionInput{IDs: []string{login}, Channel: true}
			send := func() (Sent, error) {
				return w.svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, parent, body, key, atcIDs(att), in)
			}
			sent, err := send()
			w.same("送信", w.owner, sent.Message, err)
			if err != nil {
				return
			}
			id := sent.Message.ID
			again, err := send()
			w.same("2 回目の送信（すぐ）", w.owner, again.Message, err)
			if !again.Replayed {
				t.Error("Replayed が false")
			}

			// リアクションの返事（付ける・何も変えない・取り消す・何も変えない）。
			for _, step := range []struct {
				name string
				user int64
				add  bool
			}{{"付ける", w.other, true}, {"自分も付ける", w.owner, true}, {"2 回目の付ける", w.owner, true},
				{"取り消す", w.owner, false}, {"2 回目の取り消し", w.owner, false}} {
				fn := w.svc.AddReaction
				if !step.add {
					fn = w.svc.RemoveReaction
				}
				r, err := fn(ctx, step.user, w.wsID, w.conv, id, "👍")
				w.same("リアクション："+step.name, step.user, r.Message, err)
			}

			// 返信を付ける（本流のとき）：返信の数と、返信の自分宛てが入る。
			if !k.reply {
				w.replyMention(id, w.other, w.owner)
				if !w.row(w.owner, id).ReplyMentionsMe {
					t.Error("返信の自分宛てがない")
				}
			}
			again, err = send()
			w.same("2 回目の送信（リアクション・返信のあと）", w.owner, again.Message, err)

			// 編集の返事（本文を変える・何も変えない・版がぶつかる）。
			ed, err := w.svc.EditWithAttachments(ctx, w.owner, w.wsID, w.conv, id, "直した @"+login, w.version(id), atcIDs(att), in)
			w.same("編集（添付つき）", w.owner, ed.Message, err)
			ed, err = w.svc.EditWith(ctx, w.owner, w.wsID, w.conv, id, "もう一度直した @"+login, w.version(id), in)
			w.same("編集", w.owner, ed.Message, err)
			ed, err = w.svc.EditWith(ctx, w.owner, w.wsID, w.conv, id, "もう一度直した @"+login, w.version(id), in)
			w.same("何も変えない編集", w.owner, ed.Message, err)
			_, err = w.svc.Edit(ctx, w.owner, w.wsID, w.conv, id, "古い版で直す", 0)
			var conflict *EditConflictError
			if !errors.As(err, &conflict) {
				t.Fatalf("ぶつかるはず: %v", err)
			}
			w.same("EditConflictError.Current", w.owner, conflict.Current, nil)

			// 読む道は、ほかの人の目でも。
			for _, v := range []int64{w.owner, w.other} {
				m, err := w.svc.Get(ctx, v, w.wsID, w.conv, id)
				w.same("Get", v, m, err)
				res, err := w.svc.Search(ctx, v, w.wsID, SearchInput{ConversationID: w.conv, Timeout: testwait.GiveUp})
				if err != nil {
					t.Fatalf("Search: %v", err)
				}
				found := false
				for _, h := range res.Hits {
					if h.Message.ID == id {
						found = true
						w.same("Search", v, h.Message, nil)
					}
				}
				if !found {
					t.Error("Z5: Search に出ない")
				}
				hits, err := w.svc.RefreshSearch(ctx, v, w.wsID, SearchRefreshInput{IDs: []int64{id}, Timeout: testwait.GiveUp})
				if err != nil || len(hits) != 1 {
					t.Fatalf("RefreshSearch: %v %d", err, len(hits))
				}
				w.same("RefreshSearch", v, hits[0].Message, nil)
			}
		})
	}
	// 削除済みは、会話の列では「削除済みの親」か変わった分に出る。1 件の読み・読み直しと同じかを見る。
	t.Run("削除済み", func(t *testing.T) {
		t.Parallel()
		w := e.channel(t)
		id := w.send(w.owner, "親 @channel")
		w.reply(w.other, id, "残る返信")
		w.edit(id, "直した")
		w.del(id)
		m, err := w.svc.Get(ctx, w.owner, w.wsID, w.conv, id)
		w.same("削除済みの Get", w.owner, m, err)
		hits, err := w.svc.RefreshSearch(ctx, w.owner, w.wsID, SearchRefreshInput{IDs: []int64{id}, Timeout: testwait.GiveUp})
		if err != nil || len(hits) != 1 {
			t.Fatalf("RefreshSearch: %v %d", err, len(hits))
		}
		w.same("削除済みの RefreshSearch", w.owner, hits[0].Message, nil)
	})
}

// ---------------------------------------------------------------------------
// 段 5：続けて起きる順番
// ---------------------------------------------------------------------------

func convShapeMsgIDs(l []Message) []int64 {
	out := []int64{}
	for _, m := range l {
		out = append(out, m.ID)
	}
	return out
}

// T2：変わった分が 51 件 → 1 回目 → 返した行がまた変わる → 続き。
func TestConvShapeT2(t *testing.T) {
	w := convShapeOpen(t).channel(t)
	ids := w.changed(51)
	w.check("T2 1 回目", convShapeChanges, w.owner, 0, 0, ids[:50], convShapeMore)
	first, err := w.read(convShapeChanges, w.owner, 0, 0)
	if err != nil || len(first.Messages) != 50 {
		t.Fatalf("1 回目: %v %d", err, len(first.Messages))
	}
	next := first.Messages[49].ChangeSeq
	w.react(ids[3], w.owner, "👍")
	w.check("T2 続き", convShapeChanges, w.owner, 0, next, []int64{ids[50], ids[3]}, convShapeNone)
}

// T3：区切りで 2 行を次に回す → 続き。
func TestConvShapeT3(t *testing.T) {
	w := convShapeOpen(t).channel(t)
	ids := w.changed(49)
	p := w.send(w.owner, "親")
	r := w.reply(w.other, p, "返信")
	w.del(r) // 返信と親が同じ版になる
	if w.version(p) != w.version(r) {
		t.Fatal("テストの道具：版が同じでない")
	}
	first, err := w.read(convShapeChanges, w.owner, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	w.check("T3 1 回目", convShapeChanges, w.owner, 0, 0, ids, convShapeMore)
	if len(first.Messages) == 0 {
		t.Fatal("1 回目が空")
	}
	next := first.Messages[len(first.Messages)-1].ChangeSeq
	w.check("T3 続き", convShapeChanges, w.owner, 0, next, []int64{p, r}, convShapeNone)
}

// T4：後の分が 51 件をこえる → 1 回目 → 途中の行が削除される → 続き。
func TestConvShapeT4(t *testing.T) {
	w := convShapeOpen(t).channel(t)
	ids := w.bulk(w.owner, 90, 0)
	first, err := w.read(convShapeAfter, w.owner, 0, 0)
	if err != nil || len(first.Messages) != 50 {
		t.Fatalf("1 回目: %v %d", err, len(first.Messages))
	}
	w.check("T4 1 回目", convShapeAfter, w.owner, 0, 0, ids[:50], convShapeNewer)
	next := first.Messages[49].Seq
	before := w.meta(convShapeChanges, w.owner).LastChange
	w.del(ids[10]) // もう返した行
	w.del(ids[60]) // まだ読んでいない行
	rest := append(append([]int64{}, ids[50:60]...), ids[61:]...)
	w.check("T4 続き", convShapeAfter, w.owner, 0, next, rest, convShapeNone)
	w.check("T4 削除は変わった分で届く", convShapeChanges, w.owner, 0, before, []int64{ids[10], ids[60]}, convShapeNone)
}

// T5：前の分を読む → 間の行が消える → もう 1 回前の分。
func TestConvShapeT5(t *testing.T) {
	e := convShapeOpen(t)
	w := e.channel(t)
	ids := w.bulk(w.owner, 130, 0)
	first, err := w.read(convShapeBefore, w.owner, 0, w.seqOf(ids[129])+1)
	if err != nil || len(first.Messages) != 50 {
		t.Fatalf("1 回目: %v %d", err, len(first.Messages))
	}
	w.check("T5 1 回目", convShapeBefore, w.owner, 0, w.seqOf(ids[129])+1, ids[80:], convShapeOlder)
	next := first.Messages[0].Seq
	w.del(ids[100]) // もう返した行
	w.del(ids[79])  // 次の回の一番新しい行
	w.del(ids[50])  // 次の回の途中
	// 次の 50 件は、ids[29..78] から ids[50] を抜き、1 件くり下がる。
	want := append(append([]int64{}, ids[28:50]...), ids[51:79]...)
	w.check("T5 もう 1 回", convShapeBefore, w.owner, 0, next, want, convShapeOlder)
	if got := convShapeMsgIDs(first.Messages); !slices.Equal(got, ids[80:]) {
		t.Errorf("1 回目の行が違う: %v", got)
	}
}

// ---------------------------------------------------------------------------
// M4・M5・M7
// ---------------------------------------------------------------------------

// M4：並びと印（読む向きの側だけ）。通し番号の飛びがある会話で、真ん中から読む。
func TestConvShapeM4(t *testing.T) {
	e := convShapeOpen(t)
	for _, th := range []bool{false, true} {
		l := e.gap(t, th, 120)
		l.chk("M4 開", l.latest, 0, 70, 120, convShapeOlder)
		l.chk("M4 前は新しい側の印なし", l.before, l.seq(60), 10, 60, convShapeOlder)
		l.chk("M4 後は古い側の印なし", l.after, l.seq(59), 60, 110, convShapeNewer)
		l.chk("M4 まわりは両方", l.around, l.seq(60), 35, 85, convShapeBoth)
	}
}

// M5：区切りが、同じ版の 2 行の間に来ない（続けて読んで全部そろい、どの回も版が分かれない）。
func TestConvShapeM5(t *testing.T) {
	w := convShapeOpen(t).channel(t)
	var all []int64
	for i := 0; i < 70; i++ {
		all = append(all, w.pair()...)
		if i%7 == 0 {
			all = append(all, w.changed(1)...)
		}
	}
	after, seen, lastVersion := int64(0), []int64{}, int64(0)
	for round := 0; round < 10; round++ {
		got, err := w.read(convShapeChanges, w.owner, 0, after)
		if err != nil || len(got.Messages) == 0 {
			t.Fatalf("読み %d: %v %d 件", round, err, len(got.Messages))
		}
		if len(got.Messages) > ChangePageSize {
			t.Fatalf("%d 件", len(got.Messages))
		}
		if got.Messages[0].ChangeSeq <= lastVersion {
			t.Errorf("M5: 版 %d が 2 回の読みに分かれた", lastVersion)
		}
		seen = append(seen, convShapeMsgIDs(got.Messages)...)
		lastVersion = got.Messages[len(got.Messages)-1].ChangeSeq
		after = lastVersion
		if !got.More {
			break
		}
	}
	slices.Sort(seen)
	slices.Sort(all)
	if !slices.Equal(seen, all) {
		t.Errorf("M5: 続けて読んだ行が %d 件（全部で %d 件）", len(seen), len(all))
	}
}

// M7：0 件でも並びは null にならない。入っていない人の ReadSeq はなし、入ったばかりは 0。
func TestConvShapeM7(t *testing.T) {
	e := convShapeOpen(t)
	w := e.channel(t)
	for op := convShapeLatest; op <= convShapeAfter; op++ {
		got, err := w.read(op, w.owner, 0, 1)
		if err != nil || got.Messages == nil || len(got.Messages) != 0 {
			t.Errorf("M7 [%s]: err=%v nil=%v", convShapeOpNames[op], err, got.Messages == nil)
		}
	}
	got, err := w.read(convShapeChanges, w.owner, 0, 0)
	if err != nil || got.Messages == nil {
		t.Errorf("M7 [変]: err=%v nil=%v", err, got.Messages == nil)
	}
	p := w.send(w.owner, "親")
	w.threadAll("M7 返信 0 件", p)
	// 中身の並び（リアクション・宛先・添付）も、何も付いていなければ空の並び。
	w.check("M7", convShapeLatest, w.owner, 0, 0, []int64{p}, convShapeNone)

	// パブリックを、入っていない人がのぞくと、ReadSeq はなし。
	w.exec(`UPDATE conversations SET is_private = false WHERE id = $1`, w.conv)
	peek := w.wsMember("のぞく人")
	w.check("M7 のぞく", convShapeLatest, peek, 0, 0, []int64{p}, convShapeNone)
	w.check("M7 のぞく", convShapeAround, peek, 0, 1, []int64{p}, convShapeNone)
	if g, err := w.read(convShapeLatest, peek, 0, 0); err != nil || g.ReadSeq != nil {
		t.Errorf("M7: のぞく人の ReadSeq = %s err=%v", convShapeInt(g.ReadSeq), err)
	}
}
