package message

// 会話の列を開く読み（9 つ）を 1 つの文に作り直す前の見張り。
// 根拠は docs/db-design.md の 5.5（表 3：重なる出来事 × 読み、段 5 の T1・T8・T10）。
//
// 見方：出来事の前に 9 つの読みを全部読み、表のとおりに「書きかえた前の返事」を期待の値にして、
// 出来事のあとの返事と全部の項目をくらべる。こうすると「変わった項目」だけでなく
// 「ほかの項目が 1 つも変わっていないこと」も同じ 1 回の比べで分かる。

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// ---- 読みと、返事の形 ----

const (
	convEventOpen = iota
	convEventAround
	convEventBefore
	convEventAfter
	convEventTOpen
	convEventTBefore
	convEventTAfter
	convEventTAround
	convEventChanges
	convEventReads
)

var convEventReadNames = [convEventReads]string{
	"開", "ま", "前", "後", "ス開", "ス前", "ス後", "スま", "変",
}

// 表 3 の列。番号の列は、全部の読みの last_seq・last_change を見る。
var convEventCols = []string{"開", "ま", "前", "後", "ス", "変", "番号"}

var convEventColReads = map[string][]int{
	"開": {convEventOpen}, "ま": {convEventAround}, "前": {convEventBefore}, "後": {convEventAfter},
	"ス": {convEventTOpen, convEventTBefore, convEventTAfter, convEventTAround},
	"変": {convEventChanges},
}

// convEventRead は、9 つの読みの返事をそろえた形（Page・ThreadPage・ChangePage の全部の項目）。
type convEventRead struct {
	Err        string
	Parent     Message // スレッドの読みだけ
	Messages   []Message
	HasOlder   bool
	HasNewer   bool // 変わった分では HasMore
	LastChange int64
	LastSeq    int64
	ReadSeq    *int64
	DMPartner  *DMPartner
}

type convEventSnap [convEventReads]convEventRead

// convEventArgs は、番号を指す読みに渡す番号。
type convEventArgs struct {
	name                              string
	before, after, around             int64
	tParent, tBefore, tAfter, tAround int64
	changes                           int64
}

func convEventErr(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrNotFound):
		return "見つからない"
	case errors.Is(err, ErrDeleted):
		return "削除された"
	case errors.Is(err, ErrMessageNotFound):
		return "メッセージが見つからない"
	}
	return "ほかのエラー: " + err.Error()
}

func convEventTake(svc *Service, viewer, ws, conv int64, a convEventArgs) convEventSnap {
	ctx := context.Background()
	var s convEventSnap
	page := func(i int, p Page, err error) {
		s[i] = convEventRead{Err: convEventErr(err), Messages: p.Messages, HasOlder: p.HasOlder, HasNewer: p.HasNewer,
			LastChange: p.LastChange, LastSeq: p.LastSeq, ReadSeq: p.ReadSeq, DMPartner: p.DMPartner}
	}
	thread := func(i int, p ThreadPage, err error) {
		page(i, p.Page, err)
		s[i].Parent = p.Parent
	}
	p, err := svc.Latest(ctx, viewer, ws, conv)
	page(convEventOpen, p, err)
	p, err = svc.Around(ctx, viewer, ws, conv, a.around)
	page(convEventAround, p, err)
	p, err = svc.Before(ctx, viewer, ws, conv, a.before)
	page(convEventBefore, p, err)
	p, err = svc.After(ctx, viewer, ws, conv, a.after)
	page(convEventAfter, p, err)
	tp, err := svc.Thread(ctx, viewer, ws, conv, a.tParent)
	thread(convEventTOpen, tp, err)
	tp, err = svc.ThreadBefore(ctx, viewer, ws, conv, a.tParent, a.tBefore)
	thread(convEventTBefore, tp, err)
	tp, err = svc.ThreadAfter(ctx, viewer, ws, conv, a.tParent, a.tAfter)
	thread(convEventTAfter, tp, err)
	tp, err = svc.ThreadAround(ctx, viewer, ws, conv, a.tParent, a.tAround)
	thread(convEventTAround, tp, err)
	c, err := svc.Changes(ctx, viewer, ws, conv, a.changes)
	convEventSameChangeOrder(c.Messages)
	s[convEventChanges] = convEventRead{Err: convEventErr(err), Messages: c.Messages, HasNewer: c.HasMore,
		LastChange: c.LastChange, LastSeq: c.LastSeq}
	return s
}

// convEventSameChangeOrder は、同じ変わった番号の行だけを、メッセージの番号の順にそろえる。
// 今の読み方は、この 2 行（親と返信）の順が決まっていない（設計書 5.5 の R14・Z7）ため。番号の違う行の順は、そのまま比べる。
// 「親が先」（表 5 の B11）は、ここでは確かめない。
func convEventSameChangeOrder(l []Message) {
	for i := 1; i < len(l); i++ {
		for j := i; j > 0 && l[j].ChangeSeq == l[j-1].ChangeSeq && l[j].ID < l[j-1].ID; j-- {
			l[j], l[j-1] = l[j-1], l[j]
		}
	}
}

// ---- 期待の値を、前の返事から作る道具 ----

type convEventExp struct {
	viewer int64
	args   convEventArgs
	s      *convEventSnap
}

// eachRow は、全部の読みの行と、スレッドの親に f を当てる。
// f は、並び（スライス）を中身の書きかえでなく、作り直して入れること。
func (e convEventExp) eachRow(f func(*Message)) {
	for i := range e.s {
		if e.s[i].Err != "" {
			continue
		}
		for j := range e.s[i].Messages {
			f(&e.s[i].Messages[j])
		}
		if i >= convEventTOpen && i <= convEventTAround {
			f(&e.s[i].Parent)
		}
	}
}

func (e convEventExp) each(id int64, f func(*Message)) {
	e.eachRow(func(m *Message) {
		if m.ID == id {
			f(m)
		}
	})
}

// row は、今の期待の中にある、その番号の行。
func (e convEventExp) row(t *testing.T, id int64) Message {
	t.Helper()
	var got *Message
	e.each(id, func(m *Message) {
		if got == nil {
			c := *m
			got = &c
		}
	})
	if got == nil {
		t.Fatalf("期待を作れない：番号 %d の行が、前の返事のどこにもない", id)
	}
	return *got
}

func (e convEventExp) remove(id int64, reads ...int) {
	for _, i := range reads {
		if e.s[i].Err != "" {
			continue
		}
		e.s[i].Messages = slices.DeleteFunc(e.s[i].Messages, func(m Message) bool { return m.ID == id })
	}
}

func (e convEventExp) removeMain(id int64) {
	e.remove(id, convEventOpen, convEventAround, convEventBefore, convEventAfter)
}

func (e convEventExp) removeThread(id int64) {
	e.remove(id, convEventTOpen, convEventTBefore, convEventTAfter, convEventTAround)
}

// insert は、新しい（一番大きい通し番号の）1 件を、範囲に入る読みの末尾に足す。
// 件数の上限に届かない小さい会話用（上限のある場面は convEventModel を使う）。
func (e convEventExp) insert(m Message) {
	type cond struct {
		i  int
		in bool
	}
	a := e.args
	var list []cond
	if m.ParentID == 0 {
		// まわりは、指した番号の前側・後ろ側のどちらでも、25 件に満たなければ入る。
		list = []cond{{convEventOpen, true}, {convEventAround, true},
			{convEventBefore, m.Seq < a.before}, {convEventAfter, m.Seq > a.after}}
	} else if m.ParentID == a.tParent {
		list = []cond{{convEventTOpen, true}, {convEventTAround, true},
			{convEventTBefore, m.Seq < a.tBefore}, {convEventTAfter, m.Seq > a.tAfter}}
	}
	for _, c := range list {
		if c.in && e.s[c.i].Err == "" {
			e.s[c.i].Messages = append(e.s[c.i].Messages, m)
		}
	}
}

// changed は、変わった分の末尾（一番新しい変わった番号）に行を置き直す。同じ番号の行は、渡した順（親が先）。
func (e convEventExp) changed(rows ...Message) {
	c := &e.s[convEventChanges]
	if c.Err != "" {
		return
	}
	for _, r := range rows {
		c.Messages = slices.DeleteFunc(c.Messages, func(m Message) bool { return m.ID == r.ID })
	}
	for _, r := range rows {
		if r.ChangeSeq > e.args.changes {
			c.Messages = append(c.Messages, r)
		}
	}
}

func (e convEventExp) nums(dSeq, dChange int64) {
	for i := range e.s {
		if e.s[i].Err == "" {
			e.s[i].LastSeq += dSeq
			e.s[i].LastChange += dChange
		}
	}
}

func (e convEventExp) rename(uid int64, name string) {
	e.eachRow(func(m *Message) {
		if m.UserID == uid {
			m.UserDisplayName = name
		}
		rs := slices.Clone(m.Reactions)
		for i := range rs {
			us := slices.Clone(rs[i].Users)
			for j := range us {
				if us[j].ID == uid {
					us[j].DisplayName = name
				}
			}
			rs[i].Users = us
		}
		m.Reactions = rs
		ms := slices.Clone(m.Mentions)
		for i := range ms {
			if ms[i].ID == uid {
				ms[i].DisplayName = name
			}
		}
		m.Mentions = ms
	})
	for i := range e.s {
		if p := e.s[i].DMPartner; p != nil && p.ID == uid {
			c := *p
			c.DisplayName = name
			e.s[i].DMPartner = &c
		}
	}
}

func (e convEventExp) active(uid int64, active bool) {
	e.eachRow(func(m *Message) {
		ms := slices.Clone(m.Mentions)
		for i := range ms {
			if ms[i].ID == uid {
				ms[i].Active = active
			}
		}
		m.Mentions = ms
	})
	for i := range e.s {
		if p := e.s[i].DMPartner; p != nil && p.ID == uid {
			c := *p
			c.Active = active
			e.s[i].DMPartner = &c
		}
	}
}

// convEventPage は、設計書の件数の決まり（50 件・まわりは 25 件ずつ）を、全部の行の並びに当てる。
func convEventPage(all []Message, i int, a convEventArgs) (list []Message, older, newer bool) {
	filter := func(ok func(int64) bool) []Message {
		out := []Message{}
		for _, m := range all {
			if ok(m.Seq) {
				out = append(out, m)
			}
		}
		return out
	}
	last := func(l []Message, n int) ([]Message, bool) {
		if len(l) > n {
			return l[len(l)-n:], true
		}
		return l, false
	}
	first := func(l []Message, n int) ([]Message, bool) {
		if len(l) > n {
			return l[:n], true
		}
		return l, false
	}
	var pivot int64
	switch i {
	case convEventBefore:
		pivot = a.before
	case convEventAfter:
		pivot = a.after
	case convEventAround:
		pivot = a.around
	case convEventTBefore:
		pivot = a.tBefore
	case convEventTAfter:
		pivot = a.tAfter
	case convEventTAround:
		pivot = a.tAround
	}
	switch i {
	case convEventOpen, convEventTOpen:
		list, older = last(all, 50)
	case convEventBefore, convEventTBefore:
		list, older = last(filter(func(s int64) bool { return s < pivot }), 50)
	case convEventAfter, convEventTAfter:
		list, newer = first(filter(func(s int64) bool { return s > pivot }), 50)
	default:
		var lo, hi []Message
		lo, older = last(filter(func(s int64) bool { return s < pivot }), 25)
		hi, newer = first(filter(func(s int64) bool { return s >= pivot }), 25)
		list = append(slices.Clone(lo), hi...)
	}
	return slices.Clone(list), older, newer
}

// model は、本流（thread が false）かスレッドの 4 つの読みの期待を、全部の行の並びから作り直す。
func (e convEventExp) model(all []Message, thread bool) {
	reads := []int{convEventOpen, convEventAround, convEventBefore, convEventAfter}
	if thread {
		reads = []int{convEventTOpen, convEventTBefore, convEventTAfter, convEventTAround}
	}
	for _, i := range reads {
		e.s[i].Messages, e.s[i].HasOlder, e.s[i].HasNewer = convEventPage(all, i, e.args)
	}
}

// ---- 表の 1 行を動かす ----

type convEventRunner struct {
	cells sync.Map // "E1×開" → true
}

type convEventScene struct {
	name    string
	w       *convEventWorld
	viewers []int64
	args    []convEventArgs
	event   func(t *testing.T)
	expect  func(t *testing.T, e convEventExp)
}

func convEventDump(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf("%+v", v)
	}
	return string(b)
}

// convEventDiff は、違う項目だけを出す（全部を出すと長くて読めないため）。
func convEventDiff(want, got convEventRead) string {
	var out []string
	w, g := reflect.ValueOf(want), reflect.ValueOf(got)
	for i := 0; i < w.NumField(); i++ {
		name := w.Type().Field(i).Name
		a, b := w.Field(i).Interface(), g.Field(i).Interface()
		if reflect.DeepEqual(a, b) {
			continue
		}
		if name != "Messages" {
			out = append(out, fmt.Sprintf("%s: 期待 %s / 実際 %s", name, convEventDump(a), convEventDump(b)))
			continue
		}
		am, bm := want.Messages, got.Messages
		if len(am) != len(bm) {
			ids := func(l []Message) (r []int64) {
				for _, m := range l {
					r = append(r, m.Seq)
				}
				return
			}
			out = append(out, fmt.Sprintf("Messages の seq: 期待 %v / 実際 %v（nil か: %v / %v）", ids(am), ids(bm), am == nil, bm == nil))
			continue
		}
		for j := range am {
			if !reflect.DeepEqual(am[j], bm[j]) {
				out = append(out, fmt.Sprintf("Messages[%d]: 期待 %s / 実際 %s", j, convEventDump(am[j]), convEventDump(bm[j])))
				break
			}
		}
		if len(out) == 0 {
			out = append(out, fmt.Sprintf("Messages: nil か空かのちがい（期待 nil=%v / 実際 nil=%v）", am == nil, bm == nil))
		}
	}
	return strings.Join(out, "\n")
}

func (r *convEventRunner) run(t *testing.T, row string, sc convEventScene) {
	t.Helper()
	type key struct{ v, a int }
	before := map[key]*convEventSnap{}
	after := map[key]convEventSnap{}
	take := func(put func(k key, s convEventSnap)) {
		for vi, v := range sc.viewers {
			for ai, a := range sc.args {
				put(key{vi, ai}, convEventTake(sc.w.svc, v, sc.w.wsID, sc.w.convID, a))
			}
		}
	}
	take(func(k key, s convEventSnap) { before[k] = &s })
	sc.event(t)
	take(func(k key, s convEventSnap) { after[k] = s })
	dbSeq, dbChange := sc.w.numbers(t)
	for vi, v := range sc.viewers {
		for ai, a := range sc.args {
			sc.expect(t, convEventExp{viewer: v, args: a, s: before[key{vi, ai}]})
		}
	}
	for _, col := range convEventCols {
		t.Run(fmt.Sprintf("%s×%s（%s）", row, col, sc.name), func(t *testing.T) {
			for vi := range sc.viewers {
				for ai, a := range sc.args {
					want, got := before[key{vi, ai}], after[key{vi, ai}]
					if col == "番号" {
						for i := range want {
							if got[i].Err == "" && (got[i].LastSeq != dbSeq || got[i].LastChange != dbChange) {
								t.Errorf("見る人 %d・引数 %s・%s：番号が DB と違う（%d, %d / DB %d, %d）",
									vi, a.name, convEventReadNames[i], got[i].LastSeq, got[i].LastChange, dbSeq, dbChange)
							}
							if want[i].LastSeq != got[i].LastSeq || want[i].LastChange != got[i].LastChange {
								t.Errorf("見る人 %d・引数 %s・%s：番号（last_seq, last_change）期待 %d, %d / 実際 %d, %d",
									vi, a.name, convEventReadNames[i], want[i].LastSeq, want[i].LastChange, got[i].LastSeq, got[i].LastChange)
							}
						}
						continue
					}
					for _, i := range convEventColReads[col] {
						x, y := want[i], got[i]
						// 番号は「番号」の列で見る。ここで混ぜると、どの列が壊れたか分からなくなる。
						x.LastSeq, x.LastChange, y.LastSeq, y.LastChange = 0, 0, 0, 0
						if !reflect.DeepEqual(x, y) {
							t.Errorf("見る人 %d・引数 %s・%s：\n%s", vi, a.name, convEventReadNames[i], convEventDiff(x, y))
						}
					}
				}
			}
			r.cells.Store(row+"×"+col, true)
		})
	}
}

// ---- 場面の世界（製品の関数で作る） ----

type convEventUser struct {
	id          int64
	login, name string
}

type convEventWorld struct {
	svc    *Service
	ws     *workspace.Service
	ch     *channel.Service
	inv    *invite.Service
	pool   *pgxpool.Pool
	wsID   int64
	convID int64

	owner, me, peek, author, third convEventUser
	token                          string // 招待のリンク（上限があるので、世界で 1 本）

	// 世界のはじめの発言（通し番号 1〜6）。
	m1, p, r1, r2, m3, m4 Message
}

func convEventBase(t *testing.T) *convEventWorld {
	t.Helper()
	svc, ws, pool := tOpen(t)
	store := storage.NewMemory()
	svc.SetStore(store)
	w := &convEventWorld{svc: svc, ws: ws, pool: pool, ch: channel.NewService(pool),
		inv: invite.NewService(pool)}
	w.owner = w.newUser(t, "オーナー")
	created, err := ws.Create(context.Background(), w.owner.id, "出来事のテスト", tKey())
	convEventOK(t, err)
	w.wsID = created.Workspace.ID
	w.me = w.member(t, "わたし")
	w.peek = w.member(t, "のぞき")
	w.author = w.member(t, "書く人")
	w.third = w.member(t, "三人目")
	return w
}

func convEventOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (w *convEventWorld) newUser(t *testing.T, name string) convEventUser {
	t.Helper()
	u := convEventUser{id: tNewUser(t, w.pool), name: name}
	convEventOK(t, w.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, u.id).Scan(&u.login))
	w.setName(t, u.id, name)
	return u
}

func (w *convEventWorld) setName(t *testing.T, uid int64, name string) {
	t.Helper()
	// プロフィールの処理（profile）は message を読みこむので、ここから呼ぶと循環になる。保存と同じ列を直接書きかえる。
	_, err := w.pool.Exec(context.Background(), `UPDATE users SET display_name = $2 WHERE id = $1`, uid, name)
	convEventOK(t, err)
}

func (w *convEventWorld) invite(t *testing.T, uid int64) {
	t.Helper()
	if w.token == "" {
		c, err := w.inv.Create(context.Background(), w.owner.id, w.wsID, tKey())
		convEventOK(t, err)
		w.token = c.Invite.Token
	}
	_, err := w.inv.Join(context.Background(), uid, w.token)
	convEventOK(t, err)
}

func (w *convEventWorld) member(t *testing.T, name string) convEventUser {
	t.Helper()
	u := w.newUser(t, name)
	w.invite(t, u.id)
	return u
}

func (w *convEventWorld) newChannel(t *testing.T, private bool) int64 {
	t.Helper()
	c, err := w.ch.Create(context.Background(), w.owner.id, w.wsID, "c"+tKey()[:12], "", private, tKey())
	convEventOK(t, err)
	return c.Channel.ID
}

func (w *convEventWorld) join(t *testing.T, users ...convEventUser) {
	t.Helper()
	for _, u := range users {
		_, err := w.ch.Join(context.Background(), u.id, w.wsID, w.convID)
		convEventOK(t, err)
	}
}

func (w *convEventWorld) leaveChannel(t *testing.T, u convEventUser) {
	t.Helper()
	_, err := w.ch.Leave(context.Background(), u.id, w.wsID, w.convID)
	convEventOK(t, err)
}

func (w *convEventWorld) kick(t *testing.T, u convEventUser) {
	t.Helper()
	_, err := w.ws.Kick(context.Background(), w.owner.id, w.wsID, u.id, tKey())
	convEventOK(t, err)
	w.token = "" // キックより前のリンクでは入り直せないので、次は作り直す
}

func (w *convEventWorld) leave(t *testing.T, u convEventUser) {
	t.Helper()
	_, err := w.ws.Leave(context.Background(), u.id, w.wsID, tKey())
	convEventOK(t, err)
	w.token = ""
}

func convEventAt(users ...convEventUser) (text string, in MentionInput) {
	for _, u := range users {
		text += " @" + u.login
		in.IDs = append(in.IDs, u.login)
	}
	return text, in
}

// convEventMentions は、宛先の期待の並び（番号の順）。
func convEventMentions(users ...convEventUser) []MentionUser {
	out := []MentionUser{}
	for _, u := range users {
		out = append(out, MentionUser{ID: u.id, LoginID: u.login, DisplayName: u.name, Active: true})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// send は、送って、読みで返るはずの行（添付・リアクション・返信はまだない）を作る。
// 返事の Message をそのまま期待にしないのは、送る側と読む側が同じまちがいをしても気づけるように。
func (w *convEventWorld) send(t *testing.T, u convEventUser, parent int64, body string, mentioned []convEventUser, channelWord bool, att ...Attachment) Message {
	t.Helper()
	at, in := convEventAt(mentioned...)
	body += at
	if channelWord {
		body += " @channel"
		in.Channel = true
	}
	ids := []int64{}
	for _, a := range att {
		ids = append(ids, a.ID)
	}
	key := tKey()
	sent, err := w.svc.SendWithAttachments(context.Background(), u.id, w.wsID, w.convID, parent, body, key, ids, in)
	convEventOK(t, err)
	m := Message{ID: sent.Message.ID, Seq: sent.Message.Seq, UserID: u.id, UserDisplayName: u.name, UserLoginID: u.login,
		Body: body, ClientKey: key, ParentID: parent, Reactions: []Reaction{}, Attachments: append([]Attachment{}, att...),
		Mentions: convEventMentions(mentioned...), MentionsChannel: channelWord}
	convEventOK(t, w.pool.QueryRow(context.Background(), `SELECT created_at FROM messages WHERE id = $1`, m.ID).Scan(&m.CreatedAt))
	return m
}

func (w *convEventWorld) upload(t *testing.T, u convEventUser, name string) Attachment {
	t.Helper()
	a, err := w.svc.Upload(context.Background(), u.id, w.wsID, w.convID,
		UploadInput{FileName: name, Body: bytes.NewReader(atcPNG(3, 2))})
	convEventOK(t, err)
	return a
}

func (w *convEventWorld) react(t *testing.T, u convEventUser, msg int64, emoji string, add bool) {
	t.Helper()
	f := w.svc.AddReaction
	if !add {
		f = w.svc.RemoveReaction
	}
	_, err := f(context.Background(), u.id, w.wsID, w.convID, msg, emoji)
	convEventOK(t, err)
}

func (w *convEventWorld) changeSeq(t *testing.T, msg int64) (n int64) {
	t.Helper()
	convEventOK(t, w.pool.QueryRow(context.Background(), `SELECT change_seq FROM messages WHERE id = $1`, msg).Scan(&n))
	return n
}

// numbers は、DB の会話の番号（削除されたチャンネルは、返事が番号を持たないので使わない）。
func (w *convEventWorld) numbers(t *testing.T) (seq, change int64) {
	t.Helper()
	convEventOK(t, w.pool.QueryRow(context.Background(),
		`SELECT last_seq, last_change FROM conversations WHERE id = $1`, w.convID).Scan(&seq, &change))
	return seq, change
}

func (w *convEventWorld) lastChange(t *testing.T) int64 {
	t.Helper()
	return edLastChange(t, w.pool, w.convID)
}

func (w *convEventWorld) editedAt(t *testing.T, msg int64) *time.Time {
	t.Helper()
	var at *time.Time
	convEventOK(t, w.pool.QueryRow(context.Background(), `SELECT edited_at FROM messages WHERE id = $1`, msg).Scan(&at))
	return at
}

func (w *convEventWorld) edit(t *testing.T, u convEventUser, msg int64, body string, in MentionInput) {
	t.Helper()
	_, err := w.svc.EditWith(context.Background(), u.id, w.wsID, w.convID, msg, body, w.changeSeq(t, msg), in)
	convEventOK(t, err)
}

func (w *convEventWorld) del(t *testing.T, u convEventUser, msg int64) {
	t.Helper()
	_, err := w.svc.Delete(context.Background(), u.id, w.wsID, w.convID, msg)
	convEventOK(t, err)
}

// convEventStandard は、公開チャンネルに 6 件ある世界を作る。
// prep は、のぞく人がまだ入っている間に呼ぶ（のぞく人宛ての発言を足すため）。
func convEventStandard(t *testing.T, prep func(w *convEventWorld)) *convEventWorld {
	t.Helper()
	w := convEventBase(t)
	w.convID = w.newChannel(t, false)
	w.join(t, w.me, w.peek, w.author, w.third)
	w.m1 = w.send(t, w.author, 0, "1 件目", []convEventUser{w.me, w.peek}, false, w.upload(t, w.author, "a.png"))
	// 親の添付は 2 つ。番号の順と逆に付ける（並びは付けた順。表 6 の K14）。
	p1, p2 := w.upload(t, w.author, "p1.png"), w.upload(t, w.author, "p2.png")
	w.p = w.send(t, w.author, 0, "親", []convEventUser{w.me, w.third}, true, p2, p1)
	w.r1 = w.send(t, w.third, w.p.ID, "返信 1", nil, false)
	w.r2 = w.send(t, w.author, w.p.ID, "返信 2", nil, false)
	w.m3 = w.send(t, w.third, 0, "3 件目", nil, false)
	w.m4 = w.send(t, w.author, 0, "4 件目", nil, false)
	w.react(t, w.me, w.m1.ID, "👍", true)
	w.react(t, w.peek, w.m1.ID, "👍", true)
	w.react(t, w.third, w.m1.ID, "🎉", true)
	w.react(t, w.me, w.p.ID, "👍", true)
	w.react(t, w.peek, w.p.ID, "👍", true)
	w.react(t, w.third, w.r1.ID, "🎉", true)
	// 変わった分に、はじめから何行かあるようにする。
	w.edit(t, w.third, w.m3.ID, "3 件目（直した）", MentionInput{})
	if prep != nil {
		prep(w)
	}
	w.leaveChannel(t, w.peek)
	return w
}

func (w *convEventWorld) views() []int64 { return []int64{w.me.id, w.peek.id} }

// argsLowHigh は、指した番号が「新しい 1 件より小さい」組と「大きい（か、ちょうど）」組。
func (w *convEventWorld) argsLowHigh(t *testing.T, tParent int64) []convEventArgs {
	t.Helper()
	last := tLastSeq(t, w.pool, w.convID)
	huge := int64(math.MaxInt64)
	return []convEventArgs{
		{name: "小さい番号", before: last, after: 0, around: w.m3.Seq, tParent: tParent,
			tBefore: w.r2.Seq, tAfter: 0, tAround: w.r1.Seq, changes: 0},
		{name: "大きい番号", before: huge, after: last + 1, around: huge, tParent: tParent,
			tBefore: huge, tAfter: last + 1, tAround: huge, changes: w.lastChange(t)},
	}
}

// 1 つの組だけでよい出来事の引数。
func (w *convEventWorld) argsAll(tParent int64) convEventArgs {
	huge := int64(math.MaxInt64)
	return convEventArgs{name: "全部", before: huge, after: 0, around: w.m3.Seq, tParent: tParent,
		tBefore: huge, tAfter: 0, tAround: w.r1.Seq, changes: 0}
}

// both は、p のスレッドと、別の発言のスレッドの 2 組。
func (w *convEventWorld) argsThreads(parents ...int64) (out []convEventArgs) {
	for _, p := range parents {
		a := w.argsAll(p)
		a.name = fmt.Sprintf("親 %d のスレッド", p)
		out = append(out, a)
	}
	return out
}

// convEventCollect は、本流（parent が 0）かスレッドの、全部の行を読む。
func (w *convEventWorld) collect(t *testing.T, viewer, parent int64) []Message {
	t.Helper()
	all := []Message{}
	after := int64(0)
	for {
		var p Page
		var err error
		if parent == 0 {
			p, err = w.svc.After(context.Background(), viewer, w.wsID, w.convID, after)
		} else {
			var tp ThreadPage
			tp, err = w.svc.ThreadAfter(context.Background(), viewer, w.wsID, w.convID, parent, after)
			p = tp.Page
		}
		convEventOK(t, err)
		all = append(all, p.Messages...)
		if !p.HasNewer {
			return all
		}
		after = p.Messages[len(p.Messages)-1].Seq
	}
}

func convEventWithout(l []Message, id int64) []Message {
	return slices.DeleteFunc(slices.Clone(l), func(m Message) bool { return m.ID == id })
}

// convEventEmpty は、本文を消した行の形（編集の時刻・合言葉・返信の数は残る）。
func convEventDeleted(m *Message, change int64) {
	m.Deleted, m.Body, m.ChangeSeq = true, "", change
	m.Reactions, m.Mentions, m.Attachments = []Reaction{}, []MentionUser{}, []Attachment{}
	m.MentionsChannel = false
}

// ---- 表 3 ----

var convEventRows = []string{"E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E9", "E10", "E11", "E12",
	"E13", "E14", "E15", "E16", "E17", "E18", "E19", "E20", "E21", "E22"}

func TestConvEvent(t *testing.T) {
	r := &convEventRunner{}
	rows := map[string]func(t *testing.T, r *convEventRunner){
		"E1": convEventE1, "E2": convEventE2, "E3": convEventE3, "E4": convEventE4, "E5": convEventE5,
		"E6": convEventE6, "E7": convEventE7, "E8": convEventE8, "E9": convEventE9, "E10": convEventE10,
		"E11": convEventE11, "E12": convEventE12, "E13": convEventE13, "E14": convEventE14, "E15": convEventE15,
		"E16": convEventE16, "E17": convEventE17, "E18": convEventE18, "E19": convEventE19, "E20": convEventE20,
		"E21": convEventE21, "E22": convEventE22,
	}
	t.Run("表3", func(t *testing.T) {
		for _, row := range convEventRows {
			t.Run(row, func(t *testing.T) {
				t.Parallel()
				f := rows[row]
				if f == nil {
					t.Fatalf("%s のテストがありません", row)
				}
				f(t, r)
			})
		}
	})
	t.Run("表の全マス", func(t *testing.T) {
		// -run で行やマスを絞ったときは、数えられない。
		if f := flag.Lookup("test.run"); f != nil && strings.Contains(f.Value.String(), "/") {
			t.Skip("-run で絞っているので、数えません")
		}
		n := 0
		for _, row := range convEventRows {
			for _, col := range convEventCols {
				if _, ok := r.cells.Load(row + "×" + col); !ok {
					t.Errorf("%s×%s のテストが動いていません", row, col)
					continue
				}
				n++
			}
		}
		if want := 22 * 7; n != want {
			t.Errorf("動いたマス %d / %d", n, want)
		}
		t.Logf("表 3 のマス %d", n)
	})
	t.Run("はじめの中身", func(t *testing.T) {
		t.Run("チャンネル", func(t *testing.T) { t.Parallel(); convEventBaseline(t) })
		t.Run("DM", func(t *testing.T) { t.Parallel(); convEventBaselineDM(t) })
	})
	t.Run("段5", func(t *testing.T) {
		t.Run("T1", func(t *testing.T) { t.Parallel(); convEventT1(t) })
		t.Run("T8", func(t *testing.T) { t.Parallel(); convEventT8(t) })
		t.Run("T10", func(t *testing.T) { t.Parallel(); convEventT10(t) })
	})
}

// E1 本流の発言が入る。
func convEventE1(t *testing.T, r *convEventRunner) {
	w := convEventStandard(t, nil)
	var m Message
	r.run(t, "E1", convEventScene{name: "小さい会話", w: w, viewers: w.views(), args: w.argsLowHigh(t, w.p.ID),
		event: func(t *testing.T) { m = w.send(t, w.author, 0, "新しい", []convEventUser{w.me}, false) },
		expect: func(t *testing.T, e convEventExp) {
			e.insert(m)
			e.nums(1, 0)
		}})

	// 件数の上限の境目。
	for _, c := range []struct {
		n      int
		pivots []int64 // まわりで指す番号
	}{{50, []int64{26, 27, math.MaxInt64}}, {25, []int64{1, math.MaxInt64}}} {
		w := convEventBase(t)
		w.convID = w.newChannel(t, false)
		w.join(t, w.me, w.author)
		for i := 0; i < c.n; i++ {
			w.send(t, w.author, 0, "m", nil, false)
		}
		var args []convEventArgs
		for _, p := range c.pivots {
			a := convEventArgs{name: fmt.Sprintf("まわり %d", p), before: math.MaxInt64, after: 0, around: p,
				tParent: w.collect(t, w.me.id, 0)[0].ID, tBefore: math.MaxInt64}
			args = append(args, a)
		}
		// 前：指した番号が新しい発言の番号ちょうど。後：残りが 50 件に満たない。
		args = append(args, convEventArgs{name: "前は新しい番号・後は 1 から", before: int64(c.n + 1), after: 1,
			around: math.MaxInt64, tParent: args[0].tParent, tBefore: math.MaxInt64})
		full := map[int64][]Message{}
		var m Message
		r.run(t, "E1", convEventScene{name: fmt.Sprintf("%d 件", c.n), w: w, viewers: []int64{w.me.id, w.peek.id}, args: args,
			event: func(t *testing.T) {
				for _, v := range []int64{w.me.id, w.peek.id} {
					full[v] = w.collect(t, v, 0)
				}
				m = w.send(t, w.author, 0, "新しい", nil, false)
			},
			expect: func(t *testing.T, e convEventExp) {
				e.model(append(slices.Clone(full[e.viewer]), m), false)
				e.nums(1, 0)
			}})
	}
}

// E2 返信が入る。
func convEventE2(t *testing.T, r *convEventRunner) {
	for _, c := range []struct {
		name    string
		by      func(w *convEventWorld) convEventUser
		to      func(w *convEventWorld) []convEventUser
		viewers func(w *convEventWorld) []int64
		marked  func(w *convEventWorld, viewer int64) bool
	}{
		{"ほかの人が見る人宛て",
			func(w *convEventWorld) convEventUser { return w.third },
			func(w *convEventWorld) []convEventUser { return []convEventUser{w.me} },
			func(w *convEventWorld) []int64 { return w.views() },
			func(w *convEventWorld, v int64) bool { return v == w.me.id }},
		{"自分が書いた返信",
			func(w *convEventWorld) convEventUser { return w.me },
			func(w *convEventWorld) []convEventUser { return []convEventUser{w.me, w.third} },
			func(w *convEventWorld) []int64 { return []int64{w.me.id, w.third.id, w.peek.id} },
			func(w *convEventWorld, v int64) bool { return v == w.third.id }},
		{"宛先なし",
			func(w *convEventWorld) convEventUser { return w.author },
			func(w *convEventWorld) []convEventUser { return nil },
			func(w *convEventWorld) []int64 { return w.views() },
			func(w *convEventWorld, v int64) bool { return false }},
	} {
		w := convEventStandard(t, nil)
		var m Message
		var change int64
		r.run(t, "E2", convEventScene{name: c.name, w: w, viewers: c.viewers(w), args: w.argsLowHigh(t, w.p.ID),
			event: func(t *testing.T) {
				m = w.send(t, c.by(w), w.p.ID, "返信 3", c.to(w), false)
				change = w.lastChange(t)
			},
			expect: func(t *testing.T, e convEventExp) {
				e.each(w.p.ID, func(x *Message) {
					x.ReplyCount++
					at := m.CreatedAt
					x.LastReplyAt = &at
					x.ChangeSeq = change
					x.ReplyMentionsMe = x.ReplyMentionsMe || c.marked(w, e.viewer)
				})
				e.insert(m)
				e.changed(e.row(t, w.p.ID))
				e.nums(1, 1)
			}})
	}

	// 返信がちょうど 50 件のスレッド。
	w := convEventBase(t)
	w.convID = w.newChannel(t, false)
	w.join(t, w.me, w.author)
	p := w.send(t, w.author, 0, "親", nil, false)
	for i := 0; i < 50; i++ {
		w.send(t, w.author, p.ID, "r", nil, false)
	}
	var args []convEventArgs
	// 通し番号 27 は、26 番目の返信（後ろ側がちょうど 25 件）。
	for _, pv := range []int64{27, 28, math.MaxInt64} {
		args = append(args, convEventArgs{name: fmt.Sprintf("まわり %d", pv), before: math.MaxInt64, around: p.Seq,
			tParent: p.ID, tBefore: math.MaxInt64, tAfter: 0, tAround: pv})
	}
	args = append(args, convEventArgs{name: "前は新しい番号・後は 2 から", before: math.MaxInt64, around: p.Seq,
		tParent: p.ID, tBefore: 52, tAfter: 2, tAround: math.MaxInt64})
	full := map[int64][]Message{}
	var m Message
	var change int64
	views := []int64{w.me.id, w.peek.id}
	r.run(t, "E2", convEventScene{name: "返信 50 件", w: w, viewers: views, args: args,
		event: func(t *testing.T) {
			for _, v := range views {
				full[v] = w.collect(t, v, p.ID)
			}
			m = w.send(t, w.author, p.ID, "51 件目", nil, false)
			change = w.lastChange(t)
		},
		expect: func(t *testing.T, e convEventExp) {
			e.each(p.ID, func(x *Message) {
				x.ReplyCount, x.ChangeSeq = 51, change
				at := m.CreatedAt
				x.LastReplyAt = &at
			})
			e.model(append(slices.Clone(full[e.viewer]), m), true)
			e.changed(e.row(t, p.ID))
			e.nums(1, 1)
		}})
}

// E3 本流の編集（本文・宛先・添付）。
func convEventE3(t *testing.T, r *convEventRunner) {
	{
		w := convEventStandard(t, nil)
		var change int64
		r.run(t, "E3", convEventScene{name: "本文", w: w, viewers: w.views(), args: w.argsThreads(w.p.ID, w.m4.ID),
			event: func(t *testing.T) {
				w.edit(t, w.author, w.m4.ID, "4 件目（直した）", MentionInput{})
				change = w.lastChange(t)
			},
			expect: func(t *testing.T, e convEventExp) {
				at := w.editedAt(t, w.m4.ID)
				e.each(w.m4.ID, func(x *Message) { x.Body, x.EditedAt, x.ChangeSeq = "4 件目（直した）", at, change })
				e.changed(e.row(t, w.m4.ID))
				e.nums(0, 1)
			}})
	}
	{
		w := convEventStandard(t, nil)
		var change int64
		var body string
		r.run(t, "E3", convEventScene{name: "親の宛先", w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
			event: func(t *testing.T) {
				at, in := convEventAt(w.author, w.third)
				body = "親（宛先を直した）" + at
				w.edit(t, w.author, w.p.ID, body, in)
				change = w.lastChange(t)
			},
			expect: func(t *testing.T, e convEventExp) {
				at := w.editedAt(t, w.p.ID)
				e.each(w.p.ID, func(x *Message) {
					x.Body, x.EditedAt, x.ChangeSeq = body, at, change
					x.Mentions, x.MentionsChannel = convEventMentions(w.author, w.third), false
				})
				e.changed(e.row(t, w.p.ID))
				e.nums(0, 1)
			}})
	}
	{
		w := convEventStandard(t, nil)
		var change int64
		var att Attachment
		r.run(t, "E3", convEventScene{name: "添付", w: w, viewers: w.views(), args: w.argsThreads(w.m1.ID),
			event: func(t *testing.T) {
				att = w.upload(t, w.author, "b.png")
				at, in := convEventAt(w.me, w.peek)
				_ = at
				_, err := w.svc.EditWithAttachments(context.Background(), w.author.id, w.wsID, w.convID, w.m1.ID, w.m1.Body,
					w.changeSeq(t, w.m1.ID), []int64{att.ID}, in)
				convEventOK(t, err)
				change = w.lastChange(t)
			},
			expect: func(t *testing.T, e convEventExp) {
				at := w.editedAt(t, w.m1.ID)
				e.each(w.m1.ID, func(x *Message) {
					x.Attachments, x.EditedAt, x.ChangeSeq = []Attachment{att}, at, change
					// 宛先は決め直す。のぞく人はもう会話に入っていないので外れる（E17 の後半）。
					x.Mentions = convEventMentions(w.me)
				})
				e.changed(e.row(t, w.m1.ID))
				e.nums(0, 1)
			}})
	}
}

// E4 返信の編集（宛先は同じ）。
func convEventE4(t *testing.T, r *convEventRunner) {
	w := convEventStandard(t, nil)
	var change int64
	r.run(t, "E4", convEventScene{name: "本文", w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
		event: func(t *testing.T) {
			w.edit(t, w.third, w.r1.ID, "返信 1（直した）", MentionInput{})
			change = w.lastChange(t)
		},
		expect: func(t *testing.T, e convEventExp) {
			at := w.editedAt(t, w.r1.ID)
			e.each(w.r1.ID, func(x *Message) { x.Body, x.EditedAt, x.ChangeSeq = "返信 1（直した）", at, change })
			e.changed(e.row(t, w.r1.ID))
			e.nums(0, 1)
		}})
}

// E5 返信の編集（宛先が変わる）。親の「返信の自分宛て」は、場面ごとに表の条件を当てる。
func convEventE5(t *testing.T, r *convEventRunner) {
	type users = []convEventUser
	for _, c := range []struct {
		name string
		// 出来事の前にある、宛先つきの返信（nil なら足さない）。のぞく人が入っている間に送る。
		first, other func(w *convEventWorld) (by convEventUser, to users)
		edited       func(w *convEventWorld) users // first（なければ r1）の新しい宛先
		mark         map[string]bool               // 出来事のあとの印
	}{
		{name: "足す・ほかにない", edited: func(w *convEventWorld) users { return users{w.me} },
			mark: map[string]bool{"me": true}},
		{name: "足す・ほかの返信にもうある", other: func(w *convEventWorld) (convEventUser, users) { return w.author, users{w.me, w.peek} },
			edited: func(w *convEventWorld) users { return users{w.me} }, mark: map[string]bool{"me": true, "peek": true}},
		{name: "外す・ただ 1 つ", first: func(w *convEventWorld) (convEventUser, users) { return w.third, users{w.me, w.peek} },
			edited: func(w *convEventWorld) users { return nil }, mark: map[string]bool{}},
		{name: "外す・ほかの返信に残る", first: func(w *convEventWorld) (convEventUser, users) { return w.third, users{w.me, w.peek} },
			other:  func(w *convEventWorld) (convEventUser, users) { return w.author, users{w.me, w.peek} },
			edited: func(w *convEventWorld) users { return nil }, mark: map[string]bool{"me": true, "peek": true}},
		{name: "自分が書いた返信に足す", first: func(w *convEventWorld) (convEventUser, users) { return w.me, nil },
			edited: func(w *convEventWorld) users { return users{w.me} }, mark: map[string]bool{}},
		{name: "ほかの人を足す", edited: func(w *convEventWorld) users { return users{w.third} }, mark: map[string]bool{}},
	} {
		var target Message
		var writer convEventUser
		w := convEventStandard(t, func(w *convEventWorld) {
			target, writer = w.r1, w.third
			if c.first != nil {
				by, to := c.first(w)
				target, writer = w.send(t, by, w.p.ID, "直す返信", to, false), by
			}
			if c.other != nil {
				by, to := c.other(w)
				w.send(t, by, w.p.ID, "ほかの返信", to, false)
			}
		})
		var change int64
		var body string
		r.run(t, "E5", convEventScene{name: c.name, w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
			event: func(t *testing.T) {
				at, in := convEventAt(c.edited(w)...)
				body = "返信（直した）" + at
				w.edit(t, writer, target.ID, body, in)
				change = w.lastChange(t)
			},
			expect: func(t *testing.T, e convEventExp) {
				at := w.editedAt(t, target.ID)
				e.each(target.ID, func(x *Message) {
					x.Body, x.EditedAt, x.ChangeSeq = body, at, change
					x.Mentions = convEventMentions(c.edited(w)...)
				})
				name := map[int64]string{w.me.id: "me", w.peek.id: "peek"}[e.viewer]
				e.each(w.p.ID, func(x *Message) { x.ChangeSeq, x.ReplyMentionsMe = change, c.mark[name] })
				e.changed(e.row(t, w.p.ID), e.row(t, target.ID))
				e.nums(0, 1)
			}})
	}
}

// convEventBig は、本流が n 件の世界。
func convEventBig(t *testing.T, n int, each func(w *convEventWorld, i int)) (*convEventWorld, []Message) {
	t.Helper()
	w := convEventBase(t)
	w.convID = w.newChannel(t, false)
	w.join(t, w.me, w.author)
	var list []Message
	for i := 1; i <= n; i++ {
		list = append(list, w.send(t, w.author, 0, fmt.Sprintf("m%d", i), nil, false))
		if each != nil {
			each(w, i)
		}
	}
	return w, list
}

func convEventBigArgs(tParent int64, around int64) []convEventArgs {
	return []convEventArgs{
		{name: "前は全部・後は 0 から", before: math.MaxInt64, after: 0, around: around, tParent: tParent, tBefore: math.MaxInt64},
		{name: "後は 1 から", before: math.MaxInt64, after: 1, around: around, tParent: tParent, tBefore: math.MaxInt64},
	}
}

// E6 本流の削除・返信なし。
func convEventE6(t *testing.T, r *convEventRunner) {
	{
		w := convEventStandard(t, nil)
		var change int64
		r.run(t, "E6", convEventScene{name: "消した発言のスレッド", w: w, viewers: w.views(), args: w.argsThreads(w.m1.ID, w.p.ID),
			event: func(t *testing.T) { w.del(t, w.author, w.m1.ID); change = w.lastChange(t) },
			expect: func(t *testing.T, e convEventExp) {
				e.each(w.m1.ID, func(x *Message) { convEventDeleted(x, change) })
				row := e.row(t, w.m1.ID)
				e.removeMain(w.m1.ID)
				e.changed(row)
				e.nums(0, 1)
			}})
	}
	// 1 件くり上がる。まわりは、後ろの側と前の側の両方。
	for _, victim := range []int{40, 10} {
		w, list := convEventBig(t, 52, nil)
		target := list[victim-1]
		full := map[int64][]Message{}
		var change int64
		views := []int64{w.me.id, w.peek.id}
		r.run(t, "E6", convEventScene{name: fmt.Sprintf("52 件の %d 件目", victim), w: w, viewers: views,
			args: convEventBigArgs(list[0].ID, list[26].Seq),
			event: func(t *testing.T) {
				for _, v := range views {
					full[v] = w.collect(t, v, 0)
				}
				w.del(t, w.author, target.ID)
				change = w.lastChange(t)
			},
			expect: func(t *testing.T, e convEventExp) {
				e.model(convEventWithout(full[e.viewer], target.ID), false)
				gone := target
				convEventDeleted(&gone, change)
				e.changed(gone)
				e.nums(0, 1)
			}})
	}
}

// E7 本流の削除・返信あり。
func convEventE7(t *testing.T, r *convEventRunner) {
	var mine Message
	w := convEventStandard(t, func(w *convEventWorld) {
		mine = w.send(t, w.third, w.p.ID, "宛てた返信", []convEventUser{w.me, w.peek}, false)
	})
	_ = mine
	var change int64
	r.run(t, "E7", convEventScene{name: "宛先・リアクション・添付・@channel のある親", w: w, viewers: w.views(),
		args:  w.argsThreads(w.p.ID),
		event: func(t *testing.T) { w.del(t, w.author, w.p.ID); change = w.lastChange(t) },
		expect: func(t *testing.T, e convEventExp) {
			e.each(w.p.ID, func(x *Message) { convEventDeleted(x, change) })
			row := e.row(t, w.p.ID)
			if row.ReplyCount != 3 || !row.ReplyMentionsMe {
				t.Fatalf("準備：親の数 %d・印 %v", row.ReplyCount, row.ReplyMentionsMe)
			}
			e.changed(row)
			e.nums(0, 1)
		}})
}

// convEventReplyDeleted は、返信を消したあとの期待（親は残る行の形を set で直す）。
func convEventReplyDeleted(t *testing.T, e convEventExp, parent, reply, change int64, set func(*Message)) {
	t.Helper()
	e.each(reply, func(x *Message) { convEventDeleted(x, change) })
	row := e.row(t, reply)
	e.removeThread(reply)
	e.each(parent, func(x *Message) {
		x.ChangeSeq = change
		set(x)
	})
	e.changed(e.row(t, parent), row)
	e.nums(0, 1)
}

// E8 返信の削除・まだ返信が残る。
func convEventE8(t *testing.T, r *convEventRunner) {
	type users = []convEventUser
	for _, c := range []struct {
		name    string
		extra   []func(w *convEventWorld) (convEventUser, users) // r1・r2 のあとに足す返信
		victim  int                                              // 消すのは、並び（r1, r2, extra...）の何番目か
		viewers func(w *convEventWorld) []int64
		mark    map[string]bool
	}{
		{name: "ただ 1 つの自分宛て（一番新しい返信）",
			extra:  []func(w *convEventWorld) (convEventUser, users){func(w *convEventWorld) (convEventUser, users) { return w.third, users{w.me, w.peek} }},
			victim: 2, mark: map[string]bool{}},
		{name: "宛先のない返信を消し、自分宛ては残る",
			extra:  []func(w *convEventWorld) (convEventUser, users){func(w *convEventWorld) (convEventUser, users) { return w.third, users{w.me, w.peek} }},
			victim: 0, mark: map[string]bool{"me": true, "peek": true}},
		{name: "自分宛てを 1 つ消しても、もう 1 つある",
			extra: []func(w *convEventWorld) (convEventUser, users){
				func(w *convEventWorld) (convEventUser, users) { return w.third, users{w.me, w.peek} },
				func(w *convEventWorld) (convEventUser, users) { return w.author, users{w.me, w.peek} }},
			victim: 2, mark: map[string]bool{"me": true, "peek": true}},
		{name: "自分が書いた自分宛てを消す",
			extra:  []func(w *convEventWorld) (convEventUser, users){func(w *convEventWorld) (convEventUser, users) { return w.me, users{w.me} }},
			victim: 2, mark: map[string]bool{}},
	} {
		var replies []Message
		var writers []convEventUser
		w := convEventStandard(t, func(w *convEventWorld) {
			replies = []Message{w.r1, w.r2}
			writers = []convEventUser{w.third, w.author}
			for _, f := range c.extra {
				by, to := f(w)
				replies = append(replies, w.send(t, by, w.p.ID, "足した返信", to, false))
				writers = append(writers, by)
			}
		})
		v := replies[c.victim]
		remain := convEventWithout(replies, v.ID)
		var change int64
		r.run(t, "E8", convEventScene{name: c.name, w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
			event: func(t *testing.T) { w.del(t, writers[c.victim], v.ID); change = w.lastChange(t) },
			expect: func(t *testing.T, e convEventExp) {
				name := map[int64]string{w.me.id: "me", w.peek.id: "peek"}[e.viewer]
				convEventReplyDeleted(t, e, w.p.ID, v.ID, change, func(x *Message) {
					x.ReplyCount = len(remain)
					at := remain[len(remain)-1].CreatedAt
					x.LastReplyAt = &at
					x.ReplyMentionsMe = c.mark[name]
				})
			}})
	}

	// 返信 51 件：消すと、範囲の外の 1 件がくり上がる。
	w, list := convEventBig(t, 1, nil)
	p := list[0]
	var replies []Message
	for i := 0; i < 51; i++ {
		replies = append(replies, w.send(t, w.author, p.ID, "r", nil, false))
	}
	v := replies[30]
	full := map[int64][]Message{}
	var change int64
	views := []int64{w.me.id, w.peek.id}
	args := []convEventArgs{
		{name: "返信 51 件", before: math.MaxInt64, around: p.Seq, tParent: p.ID, tBefore: math.MaxInt64, tAfter: 0, tAround: replies[25].Seq},
	}
	r.run(t, "E8", convEventScene{name: "返信 51 件", w: w, viewers: views, args: args,
		event: func(t *testing.T) {
			for _, u := range views {
				full[u] = w.collect(t, u, p.ID)
			}
			w.del(t, w.author, v.ID)
			change = w.lastChange(t)
		},
		expect: func(t *testing.T, e convEventExp) {
			gone := v
			convEventDeleted(&gone, change)
			e.each(p.ID, func(x *Message) { x.ReplyCount, x.ChangeSeq = 50, change })
			e.model(convEventWithout(full[e.viewer], v.ID), true)
			e.changed(e.row(t, p.ID), gone)
			e.nums(0, 1)
		}})
}

// E9 返信の削除・最後の 1 件（親は残っている）。
func convEventE9(t *testing.T, r *convEventRunner) {
	for _, mine := range []bool{true, false} {
		var only Message
		w := convEventStandard(t, func(w *convEventWorld) {
			var to []convEventUser
			if mine {
				to = []convEventUser{w.me, w.peek}
			}
			only = w.send(t, w.third, w.m4.ID, "ただ 1 つの返信", to, false)
		})
		var change int64
		name := map[bool]string{true: "印あり→なし", false: "印はもともとない"}[mine]
		r.run(t, "E9", convEventScene{name: name, w: w, viewers: w.views(), args: w.argsThreads(w.m4.ID),
			event: func(t *testing.T) { w.del(t, w.third, only.ID); change = w.lastChange(t) },
			expect: func(t *testing.T, e convEventExp) {
				convEventReplyDeleted(t, e, w.m4.ID, only.ID, change, func(x *Message) {
					x.ReplyCount, x.LastReplyAt, x.ReplyMentionsMe = 0, nil, false
				})
			}})
	}
}

// E10 返信の削除・最後の 1 件（親は削除済み）。
func convEventE10(t *testing.T, r *convEventRunner) {
	{
		var only Message
		w := convEventStandard(t, func(w *convEventWorld) {
			only = w.send(t, w.third, w.m4.ID, "ただ 1 つの返信", []convEventUser{w.me, w.peek}, false)
		})
		w.del(t, w.author, w.m4.ID)
		var change int64
		r.run(t, "E10", convEventScene{name: "小さい会話", w: w, viewers: w.views(), args: w.argsThreads(w.m4.ID),
			event: func(t *testing.T) { w.del(t, w.third, only.ID); change = w.lastChange(t) },
			expect: func(t *testing.T, e convEventExp) {
				convEventReplyDeleted(t, e, w.m4.ID, only.ID, change, func(x *Message) {
					x.ReplyCount, x.LastReplyAt, x.ReplyMentionsMe = 0, nil, false
				})
				e.removeMain(w.m4.ID)
			}})
	}
	for _, at := range []int{40, 10} {
		var parent, only Message
		w, list := convEventBig(t, 52, func(w *convEventWorld, i int) {
			if i == at {
				// あとで本流の順に入れるので、返信はあとの番号になる。
				parent.Seq = tLastSeq(t, w.pool, w.convID)
			}
		})
		parent = list[at-1]
		only = w.send(t, w.author, parent.ID, "ただ 1 つの返信", nil, false)
		w.del(t, w.author, parent.ID)
		full := map[int64][]Message{}
		var change int64
		views := []int64{w.me.id, w.peek.id}
		r.run(t, "E10", convEventScene{name: fmt.Sprintf("52 件の %d 件目", at), w: w, viewers: views,
			args: convEventBigArgs(parent.ID, list[26].Seq),
			event: func(t *testing.T) {
				for _, u := range views {
					full[u] = w.collect(t, u, 0)
				}
				w.del(t, w.author, only.ID)
				change = w.lastChange(t)
			},
			expect: func(t *testing.T, e convEventExp) {
				convEventReplyDeleted(t, e, parent.ID, only.ID, change, func(x *Message) {
					x.ReplyCount, x.LastReplyAt = 0, nil
				})
				e.model(convEventWithout(full[e.viewer], parent.ID), false)
			}})
	}
}

func (w *convEventWorld) reaction(emoji string, viewer int64, users ...convEventUser) Reaction {
	x := Reaction{Emoji: emoji, Count: len(users)}
	for _, u := range users {
		x.Users = append(x.Users, ReactionUser{ID: u.id, DisplayName: u.name})
		if u.id == viewer {
			x.Mine = true
		}
	}
	return x
}

// convEventReactions は、場面ごとの「出来事のあとのリアクションの並び」。
type convEventReactions struct {
	name  string
	do    func(w *convEventWorld, t *testing.T, target int64)
	after func(w *convEventWorld, v int64) []Reaction
}

// E11 本流にリアクションが付く・取り消される。
func convEventE11(t *testing.T, r *convEventRunner) {
	// m1 のはじめ：👍（わたし・のぞき）→ 🎉（三人目）。p のはじめ：👍（わたし・のぞき）。
	m1 := []convEventReactions{
		{"新しい絵文字", func(w *convEventWorld, t *testing.T, id int64) { w.react(t, w.author, id, "😀", true) },
			func(w *convEventWorld, v int64) []Reaction {
				return []Reaction{w.reaction("👍", v, w.me, w.peek), w.reaction("🎉", v, w.third), w.reaction("😀", v, w.author)}
			}},
		{"自分が足す", func(w *convEventWorld, t *testing.T, id int64) { w.react(t, w.me, id, "🎉", true) },
			func(w *convEventWorld, v int64) []Reaction {
				return []Reaction{w.reaction("👍", v, w.me, w.peek), w.reaction("🎉", v, w.third, w.me)}
			}},
		{"自分が取り消す", func(w *convEventWorld, t *testing.T, id int64) { w.react(t, w.me, id, "👍", false) },
			func(w *convEventWorld, v int64) []Reaction {
				return []Reaction{w.reaction("👍", v, w.peek), w.reaction("🎉", v, w.third)}
			}},
		{"最後の 1 人が取り消す", func(w *convEventWorld, t *testing.T, id int64) { w.react(t, w.third, id, "🎉", false) },
			func(w *convEventWorld, v int64) []Reaction { return []Reaction{w.reaction("👍", v, w.me, w.peek)} }},
	}
	onParent := []convEventReactions{
		{"親に付く", func(w *convEventWorld, t *testing.T, id int64) { w.react(t, w.third, id, "🎉", true) },
			func(w *convEventWorld, v int64) []Reaction {
				return []Reaction{w.reaction("👍", v, w.me, w.peek), w.reaction("🎉", v, w.third)}
			}},
	}
	run := func(list []convEventReactions, target func(w *convEventWorld) int64) {
		for _, c := range list {
			w := convEventStandard(t, nil)
			id := target(w)
			var change int64
			r.run(t, "E11", convEventScene{name: c.name, w: w, viewers: w.views(), args: w.argsThreads(id),
				event: func(t *testing.T) { c.do(w, t, id); change = w.lastChange(t) },
				expect: func(t *testing.T, e convEventExp) {
					e.each(id, func(x *Message) { x.Reactions, x.ChangeSeq = c.after(w, e.viewer), change })
					e.changed(e.row(t, id))
					e.nums(0, 1)
				}})
		}
	}
	run(m1, func(w *convEventWorld) int64 { return w.m1.ID })
	run(onParent, func(w *convEventWorld) int64 { return w.p.ID })
}

// E12 返信にリアクションが付く・取り消される。
func convEventE12(t *testing.T, r *convEventRunner) {
	for _, c := range []convEventReactions{
		{"付く", func(w *convEventWorld, t *testing.T, id int64) { w.react(t, w.me, id, "👍", true) },
			func(w *convEventWorld, v int64) []Reaction {
				return []Reaction{w.reaction("🎉", v, w.third), w.reaction("👍", v, w.me)}
			}},
		{"取り消す", func(w *convEventWorld, t *testing.T, id int64) { w.react(t, w.third, id, "🎉", false) },
			func(w *convEventWorld, v int64) []Reaction { return []Reaction{} }},
	} {
		w := convEventStandard(t, nil)
		var change int64
		r.run(t, "E12", convEventScene{name: c.name, w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
			event: func(t *testing.T) { c.do(w, t, w.r1.ID); change = w.lastChange(t) },
			expect: func(t *testing.T, e convEventExp) {
				e.each(w.r1.ID, func(x *Message) { x.Reactions, x.ChangeSeq = c.after(w, e.viewer), change })
				e.changed(e.row(t, w.r1.ID))
				e.nums(0, 1)
			}})
	}
}

// E13 チャンネルの削除。番号は返さない（返事は全部、空）。
func convEventE13(t *testing.T, r *convEventRunner) {
	w := convEventStandard(t, nil)
	r.run(t, "E13", convEventScene{name: "削除", w: w, viewers: w.views(), args: w.argsThreads(w.p.ID, w.m1.ID),
		event: func(t *testing.T) {
			_, err := w.ch.Delete(context.Background(), w.owner.id, w.wsID, w.convID)
			convEventOK(t, err)
		},
		expect: func(t *testing.T, e convEventExp) {
			for i := range e.s {
				e.s[i] = convEventRead{Err: "削除された"}
			}
		}})
}

// E14 チャンネルが作られる・DM が始まる（まだない番号を読んでいた）。
func convEventE14(t *testing.T, r *convEventRunner) {
	for _, dm := range []bool{false, true} {
		w := convEventBase(t)
		name := map[bool]string{false: "チャンネル", true: "DM"}[dm]
		viewers := []int64{w.owner.id, w.me.id}
		if dm {
			viewers = []int64{w.me.id, w.author.id}
		}
		// 次の会話の番号は、ほかのテストも使うので、当たるまでやり直す。
		done := false
		for try := 0; try < 200 && !done; try++ {
			var guess int64
			convEventOK(t, w.pool.QueryRow(context.Background(),
				`SELECT COALESCE(pg_sequence_last_value(pg_get_serial_sequence('conversations', 'id')::regclass), 0) + 1`).Scan(&guess))
			w.convID = guess
			args := []convEventArgs{{name: "全部", before: math.MaxInt64, around: 1, tParent: 1, tBefore: math.MaxInt64, tAround: 1}}
			var before []convEventSnap
			for _, v := range viewers {
				before = append(before, convEventTake(w.svc, v, w.wsID, guess, args[0]))
			}
			var got int64
			if dm {
				d, err := w.ws.StartDM(context.Background(), w.me.id, w.wsID, w.author.id)
				convEventOK(t, err)
				got = d.ConversationID
			} else {
				got = w.newChannel(t, false)
			}
			if got != guess {
				// DM は 2 人に 1 つなので、次の回のために別の相手にする。
				if dm {
					w.author = w.member(t, "相手")
					viewers[1] = w.author.id
				}
				continue
			}
			done = true
			i := 0
			// run は前を読み直すので、「作る前」の返事は、上で読んだものに差し替える。
			r.run(t, "E14", convEventScene{name: name, w: w, viewers: viewers, args: args,
				event: func(t *testing.T) {},
				expect: func(t *testing.T, e convEventExp) {
					was := before[i]
					i++
					for k, x := range was {
						want := "見つからない"
						if x.Err != want {
							t.Errorf("作る前の %s：期待 %s / 実際 %q", convEventReadNames[k], want, x.Err)
						}
					}
					for k := range e.s {
						x := convEventRead{Messages: []Message{}}
						if k >= convEventTOpen && k <= convEventTAround {
							x = convEventRead{Err: "メッセージが見つからない"}
						}
						joined := dm || e.viewer == w.owner.id
						if (k == convEventOpen || k == convEventAround) && joined {
							x.ReadSeq = new(int64)
						}
						if (k == convEventOpen || k == convEventAround) && dm {
							p := w.author
							if e.viewer == w.author.id {
								p = w.me
							}
							x.DMPartner = &DMPartner{ID: p.id, LoginID: p.login, DisplayName: p.name, Active: true}
						}
						e.s[k] = x
					}
				}})
		}
		if !done {
			t.Fatal("次の会話の番号が当たりませんでした")
		}
	}
}

// convEventDM は、わたしと相手の DM。相手が宛先の行と、相手が書いた行・返信・リアクションがある。
func convEventDM(t *testing.T) (*convEventWorld, []convEventArgs) {
	t.Helper()
	w := convEventBase(t)
	d, err := w.ws.StartDM(context.Background(), w.me.id, w.wsID, w.author.id)
	convEventOK(t, err)
	w.convID = d.ConversationID
	w.m1 = w.send(t, w.author, 0, "相手の発言", []convEventUser{w.me}, false)
	w.p = w.send(t, w.me, 0, "自分の発言", []convEventUser{w.author}, false)
	w.r1 = w.send(t, w.author, w.p.ID, "相手の返信", nil, false)
	w.r2 = w.send(t, w.me, w.p.ID, "自分の返信", []convEventUser{w.author}, false)
	w.m3 = w.send(t, w.author, 0, "相手の 2 つ目", nil, false)
	w.react(t, w.author, w.p.ID, "👍", true)
	w.react(t, w.author, w.r2.ID, "🎉", true)
	w.react(t, w.me, w.m1.ID, "👍", true)
	return w, w.argsThreads(w.p.ID, w.m1.ID)
}

// convEventWantPartner は、「相手を返すのは、開く・まわり（とスレッドの開く・まわり）だけ」を確かめる。
// これがないと、相手がどこにも返らなくても「変わった」の比べが素通りする。
func convEventWantPartner(t *testing.T, e convEventExp) {
	t.Helper()
	for i := range e.s {
		want := i == convEventOpen || i == convEventAround || i == convEventTOpen || i == convEventTAround
		if (e.s[i].DMPartner != nil) != want {
			t.Errorf("%s：DM の相手が返るか 期待 %v / 実際 %v", convEventReadNames[i], want, e.s[i].DMPartner != nil)
		}
	}
}

// E15 DM の相手がやめる・キックされる・入り直す。
func convEventE15(t *testing.T, r *convEventRunner) {
	for _, c := range []struct {
		name   string
		prep   func(w *convEventWorld, t *testing.T)
		event  func(w *convEventWorld, t *testing.T)
		active bool
	}{
		{"やめる", nil, func(w *convEventWorld, t *testing.T) { w.leave(t, w.author) }, false},
		{"キック", nil, func(w *convEventWorld, t *testing.T) { w.kick(t, w.author) }, false},
		{"入り直す", func(w *convEventWorld, t *testing.T) { w.kick(t, w.author) },
			func(w *convEventWorld, t *testing.T) { w.invite(t, w.author.id) }, true},
	} {
		w, args := convEventDM(t)
		if c.prep != nil {
			c.prep(w, t)
		}
		r.run(t, "E15", convEventScene{name: c.name, w: w, viewers: []int64{w.me.id}, args: args,
			event: func(t *testing.T) { c.event(w, t) },
			expect: func(t *testing.T, e convEventExp) {
				convEventWantPartner(t, e)
				e.active(w.author.id, c.active)
			}})
	}
}

// E16 宛先の人がやめる・キックされる・入り直す。
func convEventE16(t *testing.T, r *convEventRunner) {
	for _, c := range []struct {
		name          string
		rejoin, leave bool
	}{{"やめる", false, true}, {"キック", false, false}, {"入り直す", true, false}} {
		w := convEventStandard(t, func(w *convEventWorld) {
			w.send(t, w.author, w.p.ID, "三人目宛ての返信", []convEventUser{w.third}, false)
		})
		if c.rejoin {
			w.kick(t, w.third)
		}
		r.run(t, "E16", convEventScene{name: c.name, w: w, viewers: w.views(), args: w.argsLowHigh(t, w.p.ID),
			event: func(t *testing.T) {
				switch {
				case c.rejoin:
					w.invite(t, w.third.id)
				case c.leave:
					w.leave(t, w.third)
				default:
					w.kick(t, w.third)
				}
			},
			expect: func(t *testing.T, e convEventExp) { e.active(w.third.id, c.rejoin) }})
	}
}

// E17 宛先の人がチャンネルから抜ける（何も変わらない）。
func convEventE17(t *testing.T, r *convEventRunner) {
	w := convEventStandard(t, func(w *convEventWorld) {
		w.send(t, w.author, w.p.ID, "三人目宛ての返信", []convEventUser{w.third}, false)
	})
	r.run(t, "E17", convEventScene{name: "公開チャンネル", w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
		event:  func(t *testing.T) { w.leaveChannel(t, w.third) },
		expect: func(t *testing.T, e convEventExp) {}})
}

// E18 書いた人・リアクションした人がやめる・キックされる・入り直す（何も変わらない）。
func convEventE18(t *testing.T, r *convEventRunner) {
	for _, name := range []string{"やめる", "キック", "入り直す"} {
		// わたし宛ての返信を、いなくなる人が書く（返信の自分宛ての印も残ること）。
		var u convEventUser
		w := convEventStandard(t, func(w *convEventWorld) {
			u = w.member(t, "いなくなる人")
			w.join(t, u)
			m := w.send(t, u, 0, "書いた", nil, false)
			w.send(t, u, w.p.ID, "返信", []convEventUser{w.me, w.peek}, false)
			w.react(t, u, m.ID, "👍", true)
			w.react(t, u, w.p.ID, "🎉", true)
		})
		if name == "入り直す" {
			w.kick(t, u)
		}
		r.run(t, "E18", convEventScene{name: name, w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
			event: func(t *testing.T) {
				switch name {
				case "やめる":
					w.leave(t, u)
				case "キック":
					w.kick(t, u)
				default:
					w.invite(t, u.id)
				}
			},
			expect: func(t *testing.T, e convEventExp) {}})
	}
}

// E19 書いた人・リアクションした人・宛先の人の表示名が変わる。
func convEventE19(t *testing.T, r *convEventRunner) {
	for _, c := range []struct {
		name string
		who  func(w *convEventWorld) convEventUser
	}{
		{"書いた人", func(w *convEventWorld) convEventUser { return w.author }},
		{"書いてリアクションした人", func(w *convEventWorld) convEventUser { return w.third }},
		{"宛先の人（見る人自身）", func(w *convEventWorld) convEventUser { return w.me }},
	} {
		w := convEventStandard(t, nil)
		u := c.who(w)
		r.run(t, "E19", convEventScene{name: c.name, w: w, viewers: w.views(), args: w.argsLowHigh(t, w.p.ID),
			event:  func(t *testing.T) { w.setName(t, u.id, "新しい名前") },
			expect: func(t *testing.T, e convEventExp) { e.rename(u.id, "新しい名前") }})
	}
}

// E20 DM の相手の表示名が変わる。
func convEventE20(t *testing.T, r *convEventRunner) {
	w, args := convEventDM(t)
	r.run(t, "E20", convEventScene{name: "相手", w: w, viewers: []int64{w.me.id}, args: args,
		event: func(t *testing.T) { w.setName(t, w.author.id, "新しい名前") },
		expect: func(t *testing.T, e convEventExp) {
			convEventWantPartner(t, e)
			e.rename(w.author.id, "新しい名前")
		}})
}

// E21 そのほかの人の出入り・ほかの人の既読・状態やアイコン・オーナー（何も変わらない）。
func convEventE21(t *testing.T, r *convEventRunner) {
	ctx := context.Background()
	var other convEventUser
	for _, c := range []struct {
		name  string
		event func(w *convEventWorld, t *testing.T)
	}{
		{"ワークスペースに入る", func(w *convEventWorld, t *testing.T) { w.member(t, "新人") }},
		{"チャンネルに入る", func(w *convEventWorld, t *testing.T) { w.join(t, other) }},
		{"チャンネルから抜ける", func(w *convEventWorld, t *testing.T) { w.leaveChannel(t, w.author) }},
		{"関係ない人のキック", func(w *convEventWorld, t *testing.T) { w.kick(t, other) }},
		{"ほかの人の既読", func(w *convEventWorld, t *testing.T) {
			_, err := w.svc.Read(ctx, w.third.id, w.wsID, w.convID, w.m4.Seq)
			convEventOK(t, err)
		}},
		// 状態とアイコンは、profile の保存が書く列を直接書きかえる（message のテストから profile は呼べない。循環するため）。
		{"状態", func(w *convEventWorld, t *testing.T) {
			_, err := w.pool.Exec(ctx, `UPDATE users SET status_emoji = '😀', status_text = '会議中' WHERE id = $1`, w.author.id)
			convEventOK(t, err)
		}},
		{"アイコン", func(w *convEventWorld, t *testing.T) {
			_, err := w.pool.Exec(ctx, `UPDATE users SET avatar_key = $2, avatar_content_type = 'image/png' WHERE id = $1`, w.author.id, "avatars/"+tKey())
			convEventOK(t, err)
		}},
		{"オーナーが変わる", func(w *convEventWorld, t *testing.T) {
			_, err := w.ws.TransferOwner(ctx, w.owner.id, w.wsID, w.third.id, tKey())
			convEventOK(t, err)
		}},
	} {
		w := convEventStandard(t, nil)
		other = w.member(t, "関係ない人")
		r.run(t, "E21", convEventScene{name: c.name, w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
			event:  func(t *testing.T) { c.event(w, t) },
			expect: func(t *testing.T, e convEventExp) {}})
	}
}

// E22 送る前の添付のアップロード・取り消し・片づけ（何も変わらない）。
func convEventE22(t *testing.T, r *convEventRunner) {
	ctx := context.Background()
	for _, name := range []string{"アップロード", "取り消し", "合言葉で取り消し", "片づけ"} {
		w := convEventStandard(t, nil)
		var att Attachment
		if name == "取り消し" || name == "片づけ" {
			att = w.upload(t, w.author, "u.png")
		}
		r.run(t, "E22", convEventScene{name: name, w: w, viewers: w.views(), args: w.argsThreads(w.p.ID),
			event: func(t *testing.T) {
				switch name {
				case "アップロード":
					w.upload(t, w.author, "u.png")
					w.upload(t, w.me, "v.png")
				case "取り消し":
					convEventOK(t, w.svc.RemoveUnsent(ctx, w.author.id, att.ID))
				case "合言葉で取り消し":
					key := tKey()
					_, err := w.svc.Upload(ctx, w.author.id, w.wsID, w.convID,
						UploadInput{FileName: "k.png", Body: bytes.NewReader(atcPNG(2, 2)), UploadKey: key})
					convEventOK(t, err)
					convEventOK(t, w.svc.CancelUpload(ctx, w.author.id, key))
				case "片づけ":
					atcLockQueue(t, w.pool)
					// この 1 件だけを「100 年前」にして、90 年より古いものを片づける（ほかのテストの添付は消さない）。
					_, err := w.pool.Exec(ctx, `UPDATE attachments SET created_at = created_at - interval '100 years' WHERE id = $1`, att.ID)
					convEventOK(t, err)
					_, err = w.svc.CleanupUnsent(ctx, 90*365*24*time.Hour)
					convEventOK(t, err)
					if n := tCount(t, w.pool, `SELECT count(*) FROM attachments WHERE id = $1`, att.ID); n != 0 {
						t.Fatalf("片づけで消えていません（%d）", n)
					}
				}
			},
			expect: func(t *testing.T, e convEventExp) {}})
	}
}

// ---- はじめの中身 ----

// 表 3 は「前の返事からの変わり方」を見るので、前の返事そのものがずっと同じようにまちがっていると通ってしまう。
// そこで、世界を作った直後の返事の全部の項目を、作った中身とくらべる。
func convEventCheckAll(t *testing.T, w *convEventWorld, viewer int64, a convEventArgs, main, replies, changes []Message,
	readSeq *int64, partner *DMPartner) {
	t.Helper()
	seq, change := w.numbers(t)
	got := convEventTake(w.svc, viewer, w.wsID, w.convID, a)
	for i := range got {
		want := convEventRead{LastSeq: seq, LastChange: change}
		switch {
		case i == convEventChanges:
			want.Messages = changes
		case i >= convEventTOpen:
			want.Messages, want.HasOlder, want.HasNewer = convEventPage(replies, i, a)
			for _, m := range main {
				if m.ID == a.tParent {
					want.Parent = m
				}
			}
		default:
			want.Messages, want.HasOlder, want.HasNewer = convEventPage(main, i, a)
		}
		if i == convEventOpen || i == convEventAround {
			want.ReadSeq = readSeq
		}
		if i == convEventOpen || i == convEventAround || i == convEventTOpen || i == convEventTAround {
			want.DMPartner = partner
		}
		if !reflect.DeepEqual(want, got[i]) {
			t.Errorf("見る人 %d・%s：\n%s", viewer, convEventReadNames[i], convEventDiff(want, got[i]))
		}
	}
}

func convEventBaseline(t *testing.T) {
	w := convEventStandard(t, nil)
	for _, v := range w.views() {
		m1, p, r1, r2, m3, m4 := w.m1, w.p, w.r1, w.r2, w.m3, w.m4
		m1.Reactions = []Reaction{w.reaction("👍", v, w.me, w.peek), w.reaction("🎉", v, w.third)}
		p.Reactions = []Reaction{w.reaction("👍", v, w.me, w.peek)}
		p.ReplyCount, p.ChangeSeq = 2, w.changeSeq(t, p.ID)
		at := r2.CreatedAt
		p.LastReplyAt = &at
		r1.Reactions = []Reaction{w.reaction("🎉", v, w.third)}
		m1.ChangeSeq, r1.ChangeSeq = w.changeSeq(t, m1.ID), w.changeSeq(t, r1.ID)
		m3.Body, m3.EditedAt, m3.ChangeSeq = "3 件目（直した）", w.editedAt(t, m3.ID), w.changeSeq(t, m3.ID)
		changes := []Message{m1, p, r1, m3}
		sort.Slice(changes, func(i, j int) bool { return changes[i].ChangeSeq < changes[j].ChangeSeq })
		var readSeq *int64
		if v == w.me.id {
			readSeq = new(int64)
		}
		convEventCheckAll(t, w, v, w.argsAll(w.p.ID), []Message{m1, p, m3, m4}, []Message{r1, r2}, changes, readSeq, nil)
	}
}

func convEventBaselineDM(t *testing.T) {
	w, _ := convEventDM(t)
	v := w.me.id
	m1, p, r1, r2, m3 := w.m1, w.p, w.r1, w.r2, w.m3
	m1.Reactions = []Reaction{w.reaction("👍", v, w.me)}
	p.Reactions = []Reaction{w.reaction("👍", v, w.author)}
	r2.Reactions = []Reaction{w.reaction("🎉", v, w.author)}
	m1.ChangeSeq, p.ChangeSeq, r2.ChangeSeq = w.changeSeq(t, m1.ID), w.changeSeq(t, p.ID), w.changeSeq(t, r2.ID)
	p.ReplyCount = 2
	at := r2.CreatedAt
	p.LastReplyAt = &at
	changes := []Message{m1, p, r2}
	sort.Slice(changes, func(i, j int) bool { return changes[i].ChangeSeq < changes[j].ChangeSeq })
	var readSeq int64
	convEventOK(t, w.pool.QueryRow(context.Background(),
		`SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.convID, v).Scan(&readSeq))
	convEventCheckAll(t, w, v, w.argsAll(w.p.ID), []Message{m1, p, m3}, []Message{r1, r2}, changes, &readSeq,
		&DMPartner{ID: w.author.id, LoginID: w.author.login, DisplayName: w.author.name, Active: true})
}

// ---- 段 5 ----

// T1 後の分を読む → 本流の発言 → 変わった分を読む。
func convEventT1(t *testing.T) {
	w := convEventStandard(t, nil)
	ctx := context.Background()
	for _, v := range w.views() {
		last, change := tLastSeq(t, w.pool, w.convID), w.lastChange(t)
		a, err := w.svc.After(ctx, v, w.wsID, w.convID, last)
		convEventOK(t, err)
		if len(a.Messages) != 0 || a.LastSeq != last || a.LastChange != change {
			t.Fatalf("後の分：%d 件・番号 %d, %d（期待 0 件・%d, %d）", len(a.Messages), a.LastSeq, a.LastChange, last, change)
		}
		w.send(t, w.author, 0, "間の発言", nil, false)
		c, err := w.svc.Changes(ctx, v, w.wsID, w.convID, change)
		convEventOK(t, err)
		if len(c.Messages) != 0 || c.LastSeq != last+1 || c.LastChange != change || c.HasMore {
			t.Fatalf("変わった分：%d 件・番号 %d, %d・続き %v（期待 0 件・%d, %d・なし）",
				len(c.Messages), c.LastSeq, c.LastChange, c.HasMore, last+1, change)
		}
	}
}

// T8 返信が入る → 親が削除される → 最後の返信が削除される。
func convEventT8(t *testing.T) {
	w := convEventStandard(t, nil)
	ctx := context.Background()
	v := w.me.id
	start := w.lastChange(t)
	find := func(list []Message, id int64) *Message {
		for i := range list {
			if list[i].ID == id {
				return &list[i]
			}
		}
		return nil
	}
	check := func(step string, wantMain, wantDeleted bool, count int, changed ...int64) {
		t.Helper()
		p, err := w.svc.Latest(ctx, v, w.wsID, w.convID)
		convEventOK(t, err)
		m := find(p.Messages, w.m4.ID)
		if (m != nil) != wantMain {
			t.Fatalf("%s：本流に親があるか 期待 %v", step, wantMain)
		}
		if m != nil && (m.Deleted != wantDeleted || m.ReplyCount != count) {
			t.Fatalf("%s：削除 %v・数 %d（期待 %v・%d）", step, m.Deleted, m.ReplyCount, wantDeleted, count)
		}
		c, err := w.svc.Changes(ctx, v, w.wsID, w.convID, start)
		convEventOK(t, err)
		convEventSameChangeOrder(c.Messages)
		var ids []int64
		for _, x := range c.Messages {
			ids = append(ids, x.ID)
			if x.ChangeSeq <= start || x.ChangeSeq > c.LastChange {
				t.Fatalf("%s：変わった番号 %d が範囲の外（%d〜%d）", step, x.ChangeSeq, start, c.LastChange)
			}
		}
		if !slices.Equal(ids, changed) {
			t.Fatalf("%s：変わった分 期待 %v / 実際 %v", step, changed, ids)
		}
		if x := find(c.Messages, w.m4.ID); x.Deleted != wantDeleted || x.ReplyCount != count || x.ChangeSeq != c.LastChange {
			t.Fatalf("%s：変わった分の親 %s", step, convEventDump(x))
		}
	}
	reply := w.send(t, w.third, w.m4.ID, "返信", nil, false)
	check("返信が入る", true, false, 1, w.m4.ID)
	w.del(t, w.author, w.m4.ID)
	check("親が削除される", true, true, 1, w.m4.ID)
	w.del(t, w.third, reply.ID)
	// 親と返信は同じ番号（2 行の順は convEventSameChangeOrder でそろえてから比べる）。
	check("最後の返信が削除される", false, true, 0, w.m4.ID, reply.ID)
}

// convEventHold は、書く側の「確定」を送る直前で止める見張り。
type convEventHold struct {
	armed   atomic.Bool
	held    chan uint32 // 止めた接続の pid
	release chan struct{}
}

func (h *convEventHold) stop(ctx context.Context, conn *pgx.Conn) {
	if h.armed.CompareAndSwap(true, false) {
		h.held <- conn.PgConn().PID()
		select {
		case <-h.release:
		case <-ctx.Done():
		}
	}
}

func (h *convEventHold) TraceQueryStart(ctx context.Context, conn *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if strings.EqualFold(strings.TrimSpace(d.SQL), "commit") {
		h.stop(ctx, conn)
	}
	return ctx
}
func (h *convEventHold) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// T10 書く側の確定の途中（鍵を持っている間）に読むと、待たずに、確定の前の中身を返す。
func convEventT10(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		name  string
		write func(w *convEventWorld, svc *Service) error
	}{
		{"本流の発言", func(w *convEventWorld, svc *Service) error {
			_, err := svc.Send(ctx, w.author.id, w.wsID, w.convID, "止める", tKey())
			return err
		}},
		{"返信", func(w *convEventWorld, svc *Service) error {
			_, err := svc.Reply(ctx, w.author.id, w.wsID, w.convID, w.p.ID, "止める", tKey())
			return err
		}},
		{"編集", func(w *convEventWorld, svc *Service) error {
			_, err := svc.Edit(ctx, w.author.id, w.wsID, w.convID, w.m4.ID, "直す", 0)
			return err
		}},
		{"親の削除", func(w *convEventWorld, svc *Service) error {
			_, err := svc.Delete(ctx, w.author.id, w.wsID, w.convID, w.p.ID)
			return err
		}},
		{"リアクション", func(w *convEventWorld, svc *Service) error {
			_, err := svc.AddReaction(ctx, w.author.id, w.wsID, w.convID, w.p.ID, "😀")
			return err
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := convEventStandard(t, nil)
			hold := &convEventHold{held: make(chan uint32, 1), release: make(chan struct{})}
			cfg, err := pgxpool.ParseConfig(testdb.URL(t))
			convEventOK(t, err)
			cfg.ConnConfig.Tracer = hold
			sqlwatch.Attach(cfg)
			pool, err := pgxpool.NewWithConfig(ctx, cfg)
			convEventOK(t, err)
			t.Cleanup(pool.Close)
			writer := NewService(pool)

			var before []convEventSnap
			take := func() (out []convEventSnap) {
				for _, v := range w.views() {
					for _, a := range w.argsThreads(w.p.ID) {
						out = append(out, convEventTake(w.svc, v, w.wsID, w.convID, a))
					}
				}
				return out
			}
			before = take()

			hold.armed.Store(true)
			wrote := make(chan error, 1)
			go func() { wrote <- c.write(w, writer) }()
			var once sync.Once
			release := func() { once.Do(func() { close(hold.release) }) }
			defer release()
			var pid uint32
			select {
			case pid = <-hold.held:
			case err := <-wrote:
				t.Fatalf("確定の前で止まらずに終わりました: %v", err)
			case <-testwait.After():
				t.Fatal("確定の前で止まりません")
			}
			// 書きこみを済ませて、確定だけが残っていること（何も書く前に止めていたら、確かめにならない）。
			if n := tCount(t, w.pool, `SELECT count(*) FROM pg_stat_activity
				WHERE pid = $1 AND state = 'idle in transaction' AND backend_xid IS NOT NULL`, int32(pid)); n != 1 {
				t.Fatal("止めた接続が、書きこみ済みの確定前ではありません")
			}

			read := make(chan []convEventSnap, 1)
			go func() { read <- take() }()
			tick := time.NewTicker(10 * time.Millisecond)
			defer tick.Stop()
			giveUp := testwait.After()
			var during []convEventSnap
			for during == nil {
				select {
				case during = <-read:
				case <-tick.C:
					if n := tCount(t, w.pool, `SELECT count(*) FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, int32(pid)); n > 0 {
						release()
						<-read
						t.Fatalf("読みが、書く側の鍵を待っています（%d）", n)
					}
				case <-giveUp:
					t.Fatal("読みが終わりません")
				}
			}
			for i := range before {
				for k := range before[i] {
					if !reflect.DeepEqual(before[i][k], during[i][k]) {
						t.Errorf("%s：確定の前なのに変わった\n%s", convEventReadNames[k], convEventDiff(before[i][k], during[i][k]))
					}
				}
			}
			release()
			convEventOK(t, <-wrote)
			if reflect.DeepEqual(before, take()) {
				t.Error("確定のあとも中身が同じ（書きこみが読みに出ていない）")
			}
		})
	}
}
