package message

// L-91 の場面の一覧 v2 の「表 1（状態 9 × 出来事 27）」と「段 5 の T1〜T8」を動かす。
// ほしい値は表と設計書から手で決めた（unread.go の SQL は写さない）。

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

type unreadEvEnt struct {
	kind   string
	un, mn int
	read   int64
}

type unreadEvSt struct {
	s8ok      bool // 相手がやめた DM で、残った相手の操作が通るはずか
	name, how string
	e         *convViewerEnv
	A, B      *convViewerWS
	v, p, q   int64
	T         int64 // 対象の会話
	dmPQ      int64 // S5 の「他人の DM」
	isDM      bool

	// 見る人の答えの期待：入っているワークスペース → 入っている会話
	want map[int64]map[int64]*unreadEvEnt
	last map[int64]int64 // 会話の一番新しい番号（送った回数）
	// 前の準備で送ったメッセージ
	m     map[string]Message
	who   map[string]int64 // そのメッセージを書いた人
	saved *unreadEvEnt     // S8：やめる前の DM の期待
	fail  []string
}

func (s *unreadEvSt) login(t *testing.T, uid int64) string {
	t.Helper()
	var l string
	convViewerMust(t, "ユーザー ID", s.e.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id=$1`, uid).Scan(&l))
	return l
}

func (s *unreadEvSt) at(t *testing.T, uid int64) (string, MentionInput) {
	l := s.login(t, uid)
	return " @" + l, MentionInput{IDs: []string{l}}
}

func (s *unreadEvSt) trySend(ws *convViewerWS, conv, uid, parent int64, body string, in MentionInput) (Message, error) {
	var sent Sent
	var err error
	if parent == 0 {
		sent, err = s.e.svc.SendWith(context.Background(), uid, ws.id, conv, body, tKey(), in)
	} else {
		sent, err = s.e.svc.ReplyWith(context.Background(), uid, ws.id, conv, parent, body, tKey(), in)
	}
	if err == nil {
		s.last[conv]++
	}
	return sent.Message, err
}

func (s *unreadEvSt) post(t *testing.T, conv, uid, parent int64, body string, in MentionInput) Message {
	t.Helper()
	m, err := s.trySend(s.A, conv, uid, parent, body, in)
	convViewerMust(t, "送る "+body, err)
	return m
}

// add は、見る人がその会話に入っているときだけ、期待の数を足す。
func (s *unreadEvSt) add(ws, conv int64, un, mn int) {
	if w, ok := s.want[ws]; ok {
		if e, ok := w[conv]; ok {
			e.un += un
			e.mn += mn
		}
	}
}

func (s *unreadEvSt) adds(un, mn int) { s.add(s.A.id, s.T, un, mn) }

func unreadEvCap(n int) int {
	if n > 100 {
		return 100
	}
	return n
}

func (s *unreadEvSt) expected() string {
	var wss []int64
	for k := range s.want {
		wss = append(wss, k)
	}
	sort.Slice(wss, func(i, j int) bool { return wss[i] < wss[j] })
	var b strings.Builder
	for _, w := range wss {
		fmt.Fprintf(&b, "ws%d[", w)
		var cs []int64
		for c := range s.want[w] {
			cs = append(cs, c)
		}
		sort.Slice(cs, func(i, j int) bool { return cs[i] < cs[j] })
		for _, c := range cs {
			e := s.want[w][c]
			if e.un <= 0 && e.mn <= 0 {
				continue
			}
			fmt.Fprintf(&b, "{c%d %s un=%d mn=%d read=%d last=%d}", c, e.kind, unreadEvCap(e.un), unreadEvCap(e.mn), e.read, s.last[c])
		}
		b.WriteString("]")
	}
	return b.String()
}

func unreadEvString(l []UnreadWorkspace) string {
	var b strings.Builder
	for _, w := range l {
		fmt.Fprintf(&b, "ws%d[", w.WorkspaceID)
		for _, c := range w.Conversations {
			fmt.Fprintf(&b, "{c%d %s un=%d mn=%d read=%d last=%d}", c.ConversationID, c.Kind, c.Count, c.MentionCount, c.ReadSeq, c.LastSeq)
		}
		b.WriteString("]")
	}
	return b.String()
}

func (s *unreadEvSt) checkWith(t *testing.T, svc *Service, label string) {
	t.Helper()
	got, err := svc.Unread(context.Background(), s.v)
	if err != nil {
		t.Errorf("%s: 読めません %v", label, err)
		return
	}
	if g, w := unreadEvString(got), s.expected(); g != w {
		t.Errorf("%s (T=c%d):\n   本当 %s\n   表   %s", label, s.T, g, w)
	}
}

func (s *unreadEvSt) check(t *testing.T, label string) {
	t.Helper()
	s.checkWith(t, s.e.svc, label)
}

// refused は、断られること（allowed のどれか）を確かめる。
func (s *unreadEvSt) refused(t *testing.T, label string, err error, allowed ...error) {
	t.Helper()
	if err == nil {
		t.Errorf("%s: 断られるはずが成功した", label)
	} else {
		ok := len(allowed) == 0
		for _, a := range allowed {
			if errors.Is(err, a) {
				ok = true
			}
		}
		if !ok {
			t.Errorf("%s: 思っていないエラー %v", label, err)
		} else {
			t.Logf("%s: 断られた（%v）", label, err)
		}
	}
	s.check(t, label+" のあと")
}

var unreadEvGone = []error{ErrNotFound, ErrDeleted, workspace.ErrNotFound, workspace.ErrLeft, workspace.ErrKicked}

func (s *unreadEvSt) edit(ws *convViewerWS, conv, uid, msg int64, body string, in MentionInput) error {
	var base int64
	err := s.e.pool.QueryRow(context.Background(), `SELECT change_seq FROM messages WHERE id=$1`, msg).Scan(&base)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	_, err = s.e.svc.EditWith(context.Background(), uid, ws.id, conv, msg, body, base, in)
	return err
}

func (s *unreadEvSt) del(conv, uid, msg int64) error {
	_, err := s.e.svc.Delete(context.Background(), uid, s.A.id, conv, msg)
	return err
}

// content は、対象の会話（V と P と Q がいる、または V と P の DM）に中身を入れる。
func (s *unreadEvSt) content(t *testing.T, unread bool) {
	t.Helper()
	T := s.T
	other := s.q
	if s.isDM {
		other = s.p
	}
	put := func(name string, uid, parent int64, body string, in MentionInput) {
		s.m[name] = s.post(t, T, uid, parent, body, in)
		s.who[name] = uid
	}
	none := MentionInput{}
	av, iv := s.at(t, s.v)
	put("m1", s.p, 0, "親（関わらない）", none)
	put("m1r", other, s.m["m1"].ID, "前の返信", none)
	put("m2", s.p, 0, "親（関わる）", none)
	put("own", s.v, s.m["m2"].ID, "自分の返信", none)
	put("m3", s.p, 0, "素の本流", none)
	put("m4", s.p, 0, "名指し"+av, iv)
	if w, ok := s.want[s.A.id]; ok {
		if e, ok := w[T]; ok {
			s.A.read(t, s.v, T, s.last[T])
			e.read, e.un, e.mn = s.last[T], 0, 0
		}
	}
	if !unread {
		return
	}
	put("a", s.p, 0, "x1", none)
	put("b", s.p, 0, "名指し2"+av, iv)
	put("c", other, s.m["m1"].ID, "関わらない返信", none)
	put("d", other, s.m["m1"].ID, "関わらない返信で名指し"+av, iv)
	put("e", other, s.m["m2"].ID, "関わる返信で名指し"+av, iv)
	put("f", s.p, 0, "全員 @channel", MentionInput{Channel: true})
	put("g", s.p, 0, "x2", none)
	if s.isDM {
		s.adds(5, 1) // 未読 a b e f g ／ メンション d
	} else {
		s.adds(5, 4) // 未読 a b e f g ／ メンション b d e f
	}
}

func unreadEvNew(t *testing.T, e *convViewerEnv, name, how string) *unreadEvSt {
	t.Helper()
	s := &unreadEvSt{name: name, how: how, e: e, want: map[int64]map[int64]*unreadEvEnt{}, last: map[int64]int64{}, m: map[string]Message{}, who: map[string]int64{}}
	s.A = convViewerNewWS(t, e)
	s.p = s.A.member(t)
	s.q = s.A.member(t)
	s.B = convViewerNewWS(t, e)
	s.v = tNewUser(t, e.pool)
	if name != "S9" {
		s.A.enter(t, s.v)
		s.want[s.A.id] = map[int64]*unreadEvEnt{s.A.general: {kind: "channel"}}
	}
	// 比べ用のワークスペース B：未読 1 がいつもある
	s.B.enter(t, s.v)
	s.B.say(t, s.B.owner, s.B.general, "B の 1")
	s.last[s.B.general] = 1
	s.want[s.B.id] = map[int64]*unreadEvEnt{s.B.general: {kind: "channel", un: 1}}

	mk := func(private bool) {
		s.T = s.A.channel(t, private)
		s.A.join0(t, s.p, s.T)
		s.A.join0(t, s.q, s.T)
	}
	enterV := func(private bool) {
		s.A.join0(t, s.v, s.T)
	}
	member := func(kind string) {
		s.want[s.A.id][s.T] = &unreadEvEnt{kind: kind}
	}
	switch name {
	case "S1", "S2":
		mk(false)
		enterV(false)
		member("channel")
		s.content(t, name == "S2")
	case "S3":
		s.isDM = true
		s.T = s.A.dm(t, s.v, s.p)
		member("dm")
		s.content(t, true)
	case "S4", "S5":
		mk(name == "S5")
		enterV(name == "S5")
		member("channel")
		s.content(t, true)
		s.A.leaveChannel(t, s.v, s.T)
		delete(s.want[s.A.id], s.T)
		av, iv := s.at(t, s.v)
		s.post(t, s.T, s.p, 0, "抜けたあと"+av, iv)
		if name == "S5" {
			s.dmPQ = s.A.dm(t, s.p, s.q)
			s.m["pq"] = s.post(t, s.dmPQ, s.p, 0, "他人の DM"+av, iv)
		}
	case "S6":
		mk(false)
		enterV(false)
		member("channel")
		s.content(t, true)
		s.A.deleteChannel(t, s.T)
		delete(s.want[s.A.id], s.T)
	case "S7":
		mk(true)
		enterV(true)
		member("channel")
		s.content(t, true)
		s.A.gone(t, s.v, how)
		delete(s.want, s.A.id)
	case "S8":
		s.isDM = true
		s.T = s.A.dm(t, s.v, s.p)
		member("dm")
		s.content(t, true)
		c := *s.want[s.A.id][s.T]
		s.saved = &c
		s.A.gone(t, s.v, how)
		delete(s.want, s.A.id)
	case "S9":
		mk(false)
		av, iv := s.at(t, s.v)
		put := func(n string, uid, parent int64, body string) {
			s.m[n] = s.post(t, s.T, uid, parent, body+av, iv)
			s.who[n] = uid
		}
		put("m1", s.p, 0, "親")
		put("m1r", s.q, s.m["m1"].ID, "返信")
		put("m2", s.p, 0, "親2")
		put("own", s.q, s.m["m2"].ID, "返信2")
		put("m3", s.p, 0, "本流")
		put("m4", s.p, 0, "本流2")
		put("a", s.p, 0, "a")
		put("b", s.p, 0, "b")
		put("c", s.q, s.m["m1"].ID, "c")
		put("d", s.q, s.m["m1"].ID, "d")
		put("e", s.q, s.m["m2"].ID, "e")
		s.dmPQ = s.A.dm(t, s.p, s.q)
		s.m["pq"] = s.post(t, s.dmPQ, s.p, 0, "他人の DM", MentionInput{})
	}
	return s
}

// join0 は、本物のサービスで会話に入れる（プライベートは招待、パブリックは参加）。
func (w *convViewerWS) join0(t *testing.T, uid, conv int64) {
	t.Helper()
	var private bool
	convViewerMust(t, "種類", w.pool.QueryRow(context.Background(), `SELECT is_private FROM conversations WHERE id=$1`, conv).Scan(&private))
	if private {
		w.add(t, conv, uid)
	} else {
		w.join(t, uid, conv)
	}
}

var unreadEvStates = []string{"S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9"}

func (s *unreadEvSt) has(names ...string) bool {
	for _, n := range names {
		if n == s.name {
			return true
		}
	}
	return false
}

// sender は、対象の会話に発言する「ほかの人」。DM では P だけ。
func (s *unreadEvSt) sender() int64 {
	if s.isDM {
		return s.p
	}
	return s.q
}

// others は、ほかの人の出来事を 1 回やる。S6（削除）と S8（相手がいない DM）は断られる。
func (s *unreadEvSt) others(t *testing.T, label string, op func() error, un, mn int) {
	t.Helper()
	err := op()
	switch s.name {
	case "S6":
		s.refused(t, label, err, ErrNotFound, ErrDeleted, ErrMessageNotFound, ErrParentNotFound, ErrParentDeleted)
	case "S8":
		if s.s8ok { // 残った相手が自分のメッセージを直す・消すのは、できる
			convViewerMust(t, label, err)
			s.check(t, label)
			return
		}
		s.refused(t, label+"（相手がやめた DM）", err, ErrPartnerGone)
	default:
		convViewerMust(t, label, err)
		s.adds(un, mn)
		s.check(t, label)
	}
}

func (s *unreadEvSt) sendOp(uid int64, parent int64, body string, in MentionInput) func() error {
	return func() error { _, err := s.trySend(s.A, s.T, uid, parent, body, in); return err }
}

// vRefused：見る人が入っていない状態で、書く操作を試す。
func (s *unreadEvSt) vCannot(t *testing.T, label string, err error) {
	t.Helper()
	s.refused(t, label, err, ErrNotFound, ErrNotJoined, ErrDeleted, ErrMessageNotFound, ErrNotAllowed, ErrParentNotFound, ErrPartnerGone)
}

type unreadEvEvent struct {
	name string
	run  func(t *testing.T, s *unreadEvSt)
}

func unreadEvEvents() []unreadEvEvent {
	none := MentionInput{}
	return []unreadEvEvent{
		{"E1a", func(t *testing.T, s *unreadEvSt) {
			un := 0
			if s.has("S1", "S2", "S3") {
				un = 1
			}
			s.others(t, "発言", s.sendOp(s.p, 0, "新", none), un, 0)
			if s.name == "S5" {
				s.post(t, s.dmPQ, s.q, 0, "他人の DM に発言", none)
				s.check(t, "他人の DM に発言")
			}
			if s.has("S2", "S3") { // 100 で止まる
				for i := 0; i < 93; i++ {
					s.post(t, s.T, s.p, 0, "多", none)
				}
				s.adds(93, 0)
				s.check(t, "99 件")
				for i := 0; i < 3; i++ {
					s.post(t, s.T, s.p, 0, "多", none)
					s.adds(1, 0)
					s.check(t, fmt.Sprintf("上限の前後 %d", i))
				}
			}
		}},
		{"E1b", func(t *testing.T, s *unreadEvSt) {
			av, iv := s.at(t, s.v)
			both := iv
			both.Channel = true
			for _, k := range []struct {
				n, body string
				in      MentionInput
			}{{"名前", "n" + av, iv}, {"@channel", "@channel", MentionInput{Channel: true}}, {"両方", "@channel" + av, both}} {
				mn := 1
				if s.isDM {
					mn = 0
				}
				s.others(t, k.n, s.sendOp(s.p, 0, k.body, k.in), 1, mn)
				if s.name == "S5" {
					s.post(t, s.dmPQ, s.q, 0, k.body, k.in)
					s.check(t, "他人の DM "+k.n)
				}
			}
		}},
		{"E1c", func(t *testing.T, s *unreadEvSt) {
			aq, iq := s.at(t, s.q)
			s.others(t, "別の人宛て", s.sendOp(s.p, 0, "q"+aq, iq), 1, 0)
			if s.name == "S5" {
				s.post(t, s.dmPQ, s.p, 0, "q"+aq, iq)
				s.check(t, "他人の DM")
			}
		}},
		{"E1d", func(t *testing.T, s *unreadEvSt) {
			err := s.sendOp(s.v, 0, "自分の発言", none)()
			if s.has("S1", "S2", "S3") {
				convViewerMust(t, "自分の発言", err)
				s.check(t, "自分の発言")
				return
			}
			s.vCannot(t, "自分の発言", err)
			if s.name == "S5" {
				_, err := s.trySend(s.A, s.dmPQ, s.v, 0, "x", none)
				s.vCannot(t, "他人の DM へ", err)
			}
		}},
		{"E2a", func(t *testing.T, s *unreadEvSt) {
			s.others(t, "関わらない返信", s.sendOp(s.sender(), s.m["m1"].ID, "r", none), 0, 0)
			if s.name == "S5" {
				s.post(t, s.dmPQ, s.q, s.m["pq"].ID, "r", none)
				s.check(t, "他人の DM の返信")
			}
		}},
		{"E2b", func(t *testing.T, s *unreadEvSt) {
			av, iv := s.at(t, s.v)
			s.others(t, "関わらない返信で名指し", s.sendOp(s.sender(), s.m["m1"].ID, "r"+av, iv), 0, 1)
			if s.name == "S5" {
				s.post(t, s.dmPQ, s.q, s.m["pq"].ID, "r"+av, iv)
				s.check(t, "他人の DM の返信")
			}
		}},
		{"E2c", func(t *testing.T, s *unreadEvSt) {
			av, iv := s.at(t, s.v)
			s.others(t, "関わる返信", s.sendOp(s.sender(), s.m["m2"].ID, "r", none), 1, 0)
			mn := 1
			if s.isDM {
				mn = 0
			}
			s.others(t, "関わる返信で名指し", s.sendOp(s.sender(), s.m["m2"].ID, "r"+av, iv), 1, mn)
			if s.name == "S5" {
				s.post(t, s.dmPQ, s.q, s.m["pq"].ID, "r"+av, iv)
				s.check(t, "他人の DM の返信")
			}
		}},
		{"E3a", func(t *testing.T, s *unreadEvSt) {
			s.s8ok = true
			av, iv := s.at(t, s.v)
			ed := func(n string) func() error {
				return func() error {
					return s.edit(s.A, s.T, s.who[n], s.m[n].ID, "足した "+n+av, iv)
				}
			}
			switch s.name {
			case "S1":
				s.others(t, "読んだ本流に足す", ed("m3"), 0, 0)
				s.others(t, "読んだ返信に足す", ed("m1r"), 0, 0)
			case "S2":
				s.others(t, "読んだ本流に足す", ed("m3"), 0, 0)
				s.others(t, "未読の本流に足す", ed("a"), 0, 1)
				s.others(t, "未読の返信に足す", ed("c"), 0, 1)
			case "S3":
				s.others(t, "読んだ本流に足す", ed("m3"), 0, 0)
				s.others(t, "未読の本流に足す", ed("a"), 0, 0)
				s.others(t, "関わらない返信に足す", ed("c"), 0, 1)
			default:
				s.others(t, "編集で足す（本流）", ed("a"), 0, 0)
				if s.name != "S6" {
					s.others(t, "編集で足す（返信）", ed("c"), 0, 0)
				}
			}
			if s.name == "S5" {
				convViewerMust(t, "他人の DM の編集", s.edit(s.A, s.dmPQ, s.p, s.m["pq"].ID, "直し"+av, iv))
				s.check(t, "他人の DM の編集")
			}
		}},
		{"E3b", func(t *testing.T, s *unreadEvSt) {
			s.s8ok = true
			ed := func(n string) func() error {
				return func() error { return s.edit(s.A, s.T, s.who[n], s.m[n].ID, "外した "+n, none) }
			}
			switch s.name {
			case "S1":
				s.others(t, "読んだ名指しを外す", ed("m4"), 0, 0)
			case "S2":
				s.others(t, "読んだ名指しを外す", ed("m4"), 0, 0)
				s.others(t, "未読の本流から外す", ed("b"), 0, -1)
				s.others(t, "未読の返信から外す", ed("d"), 0, -1)
			case "S3":
				s.others(t, "読んだ名指しを外す", ed("m4"), 0, 0)
				s.others(t, "未読の本流から外す", ed("b"), 0, 0)
				s.others(t, "関わらない返信から外す", ed("d"), 0, -1)
			default:
				s.others(t, "編集で外す（本流）", ed("b"), 0, 0)
				if s.name != "S6" {
					s.others(t, "編集で外す（返信）", ed("d"), 0, 0)
				}
			}
			if s.name == "S5" {
				convViewerMust(t, "他人の DM の編集", s.edit(s.A, s.dmPQ, s.p, s.m["pq"].ID, "外した", none))
				s.check(t, "他人の DM の編集")
			}
		}},
		{"E3c", func(t *testing.T, s *unreadEvSt) {
			s.s8ok = true
			n := "m3"
			if !s.has("S1") {
				n = "a"
			}
			av, iv := s.at(t, s.v)
			_ = av
			_ = iv
			// 本文だけ（宛先はそのまま：a と m3 にはない）
			s.others(t, "本文だけの編集", func() error { return s.edit(s.A, s.T, s.who[n], s.m[n].ID, "本文だけ直す", none) }, 0, 0)
			att := func() error {
				a, err := s.e.svc.Upload(context.Background(), s.who[n], s.A.id, s.T, UploadInput{FileName: "p.png", Body: bytes.NewReader(atcPNG(3, 2))})
				if err != nil {
					return err
				}
				var base int64
				if err := s.e.pool.QueryRow(context.Background(), `SELECT change_seq FROM messages WHERE id=$1`, s.m[n].ID).Scan(&base); err != nil {
					return err
				}
				_, err = s.e.svc.EditWithAttachments(context.Background(), s.who[n], s.A.id, s.T, s.m[n].ID, "本文だけ直す", base, []int64{a.ID}, none)
				return err
			}
			s.s8ok = false // 添付を足すのは、相手がいない DM では断られる
			s.others(t, "添付だけの編集", att, 0, 0)
			if s.name == "S5" {
				convViewerMust(t, "他人の DM の編集", s.edit(s.A, s.dmPQ, s.p, s.m["pq"].ID, "本文だけ", none))
				s.check(t, "他人の DM の編集")
			}
		}},
		{"E4", func(t *testing.T, s *unreadEvSt) {
			s.s8ok = true
			dl := func(n string) func() error { return func() error { return s.del(s.T, s.who[n], s.m[n].ID) } }
			switch s.name {
			case "S1":
				for _, n := range []string{"m3", "m4", "m2", "m1"} {
					s.others(t, "読んだ本流を消す "+n, dl(n), 0, 0)
				}
			case "S2":
				s.others(t, "未読の本流を消す", dl("a"), -1, 0)
				s.others(t, "未読の名指しを消す", dl("b"), -1, -1)
				s.others(t, "関わる親を消す", dl("m2"), 0, 0)
				s.others(t, "関わらない親を消す", dl("m1"), 0, 0)
			case "S3":
				s.others(t, "未読の本流を消す", dl("a"), -1, 0)
				s.others(t, "未読の名指しを消す", dl("b"), -1, 0)
				s.others(t, "関わる親を消す", dl("m2"), 0, 0)
				s.others(t, "関わらない親を消す", dl("m1"), 0, 0)
			default:
				s.others(t, "本流を消す", dl("a"), 0, 0)
			}
			if s.name == "S5" {
				convViewerMust(t, "他人の DM の削除", s.del(s.dmPQ, s.p, s.m["pq"].ID))
				s.check(t, "他人の DM の削除")
			}
		}},
		{"E5a", func(t *testing.T, s *unreadEvSt) {
			s.s8ok = true
			dl := func(n string) func() error { return func() error { return s.del(s.T, s.who[n], s.m[n].ID) } }
			switch s.name {
			case "S1":
				s.others(t, "読んだ返信を消す", dl("m1r"), 0, 0)
			case "S2":
				s.others(t, "数えない返信を消す", dl("c"), 0, 0)
				s.others(t, "メンションだけの返信を消す", dl("d"), 0, -1)
				s.others(t, "両方の返信を消す", dl("e"), -1, -1)
			case "S3":
				s.others(t, "数えない返信を消す", dl("c"), 0, 0)
				s.others(t, "メンションだけの返信を消す", dl("d"), 0, -1)
				s.others(t, "未読の返信を消す", dl("e"), -1, 0)
			default:
				s.others(t, "返信を消す", dl("c"), 0, 0)
			}
			if s.name == "S5" {
				r := s.post(t, s.dmPQ, s.q, s.m["pq"].ID, "r", none)
				convViewerMust(t, "他人の DM の返信の削除", s.del(s.dmPQ, s.q, r.ID))
				s.check(t, "他人の DM の返信の削除")
			}
		}},
		{"E5b", func(t *testing.T, s *unreadEvSt) {
			switch s.name {
			case "S1", "S2", "S3":
				convViewerMust(t, "自分の返信を消す", s.del(s.T, s.v, s.m["own"].ID))
				s.check(t, "自分の最後の返信を消す")
				s.post(t, s.T, s.sender(), s.m["m2"].ID, "消したあとの返信", none)
				s.adds(1, 0)
				s.check(t, "消したあとも関わったまま")
			case "S4":
				convViewerMust(t, "抜けたパブリックの自分の返信を消す", s.del(s.T, s.v, s.m["own"].ID))
				s.check(t, "抜けたパブリックの自分の返信を消す")
			case "S9":
				s.vCannot(t, "（自分の返信はない）ほかの人の返信を消す", s.del(s.T, s.v, s.m["own"].ID))
			default:
				s.vCannot(t, "自分の返信を消す", s.del(s.T, s.v, s.m["own"].ID))
				if s.name == "S5" {
					s.vCannot(t, "他人の DM を消す", s.del(s.dmPQ, s.v, s.m["pq"].ID))
				}
			}
		}},
		{"E6", func(t *testing.T, s *unreadEvSt) {
			read := func(conv, seq int64) (ReadResult, error) {
				return s.e.svc.Read(context.Background(), s.v, s.A.id, conv, seq)
			}
			switch s.name {
			case "S1":
				_, err := read(s.T, s.last[s.T])
				convViewerMust(t, "既読", err)
				s.check(t, "既読（変わらない）")
			case "S2", "S3":
				e := s.want[s.A.id][s.T]
				_, err := read(s.T, s.m["a"].Seq)
				convViewerMust(t, "途中まで既読", err)
				e.read, e.un = s.m["a"].Seq, 4
				s.check(t, "a まで既読")
				_, err = read(s.T, s.m["d"].Seq)
				convViewerMust(t, "途中まで既読", err)
				e.read, e.un = s.m["d"].Seq, 3 // e f g
				if s.isDM {
					e.mn = 0
				} else {
					e.mn = 2 // e f
				}
				s.check(t, "d まで既読")
				_, err = read(s.T, s.last[s.T])
				convViewerMust(t, "全部既読", err)
				e.read, e.un, e.mn = s.last[s.T], 0, 0
				s.check(t, "全部既読")
			case "S4":
				r, err := read(s.T, s.last[s.T])
				convViewerMust(t, "のぞきの既読", err)
				if r.Joined {
					t.Errorf("Joined = true")
				}
				s.check(t, "のぞきの既読")
			default:
				_, err := read(s.T, s.last[s.T])
				s.refused(t, "既読", err, unreadEvGone...)
				if s.name == "S5" {
					_, err := read(s.dmPQ, 1)
					s.refused(t, "他人の DM の既読", err, unreadEvGone...)
				}
			}
		}},
		{"E7", func(t *testing.T, s *unreadEvSt) {
			_, err := s.e.svc.Read(context.Background(), s.p, s.A.id, s.T, s.last[s.T])
			if s.name == "S6" {
				s.refused(t, "削除されたチャンネルをほかの人が既読", err, unreadEvGone...)
				return
			}
			convViewerMust(t, "ほかの人の既読", err)
			s.check(t, "ほかの人の既読")
			if s.name == "S5" {
				s.A.read(t, s.q, s.dmPQ, s.last[s.dmPQ])
				s.check(t, "他人の DM の既読")
			}
		}},
		{"E8", func(t *testing.T, s *unreadEvSt) {
			ctx := context.Background()
			join := func(c int64) (bool, error) { return s.e.ch.Join(ctx, s.v, s.A.id, c) }
			inv := func(c int64) (bool, error) { return s.e.ch.Invite(ctx, s.A.owner, s.A.id, c, s.v) }
			after := func() {
				s.post(t, s.T, s.p, 0, "入ったあと", none)
				s.adds(1, 0)
				s.check(t, "入ったあとの発言")
			}
			switch s.name {
			case "S1", "S2":
				already, err := join(s.T)
				convViewerMust(t, "もう一度参加", err)
				if !already {
					t.Errorf("already = false")
				}
				s.check(t, "もう一度参加")
				_, err = inv(s.T)
				s.refused(t, "パブリックに招待", err, channel.ErrNotFound)
			case "S4":
				_, err := join(s.T)
				convViewerMust(t, "参加", err)
				s.want[s.A.id][s.T] = &unreadEvEnt{kind: "channel", read: s.last[s.T]}
				s.check(t, "参加した直後は未読 0")
				after()
			case "S5":
				_, err := join(s.T)
				s.refused(t, "プライベートに参加", err, channel.ErrNotFound)
				_, err = inv(s.T)
				convViewerMust(t, "招待", err)
				s.want[s.A.id][s.T] = &unreadEvEnt{kind: "channel", read: s.last[s.T]}
				s.check(t, "招待された直後は未読 0")
				after()
				_, err = join(s.dmPQ)
				s.refused(t, "他人の DM に参加", err, channel.ErrNotFound)
				_, err = inv(s.dmPQ)
				s.refused(t, "他人の DM に招待", err, channel.ErrNotFound)
			default: // S3 S6 S7 S8 S9
				_, err := join(s.T)
				s.refused(t, "参加", err, channel.ErrNotFound, channel.ErrDeleted)
				_, err = inv(s.T)
				s.refused(t, "招待", err, channel.ErrNotFound, channel.ErrDeleted, channel.ErrTargetNotMember)
			}
		}},
		{"E9", func(t *testing.T, s *unreadEvSt) {
			ctx := context.Background()
			leave := func(c int64) (bool, error) { return s.e.ch.Leave(ctx, s.v, s.A.id, c) }
			noop := func(c int64, label string) {
				left, err := leave(c)
				convViewerMust(t, label, err)
				if left {
					t.Errorf("%s: left = true", label)
				}
				s.check(t, label)
			}
			switch s.name {
			case "S1", "S2":
				_, err := leave(s.A.general)
				s.refused(t, "全員のチャンネルから抜ける", err, channel.ErrGeneral)
				left, err := leave(s.T)
				convViewerMust(t, "抜ける", err)
				if !left {
					t.Errorf("left = false")
				}
				delete(s.want[s.A.id], s.T)
				s.check(t, "抜ける")
				s.post(t, s.T, s.p, 0, "抜けたあと", none)
				s.check(t, "抜けたあとの発言")
			case "S3":
				noop(s.T, "DM から抜ける")
			case "S4":
				noop(s.T, "入っていないのに抜ける")
			case "S5":
				noop(s.T, "入っていないのに抜ける")
				noop(s.dmPQ, "他人の DM から抜ける")
			case "S6":
				_, err := leave(s.T)
				s.refused(t, "削除されたのを抜ける", err, channel.ErrDeleted)
			default:
				_, err := leave(s.T)
				s.refused(t, "抜ける", err, channel.ErrNotFound)
			}
		}},
		{"E10", func(t *testing.T, s *unreadEvSt) {
			ctx := context.Background()
			del := func(who, c int64) (channel.Deleted, error) { return s.e.ch.Delete(ctx, who, s.A.id, c) }
			switch s.name {
			case "S1", "S2", "S4", "S5", "S7", "S9":
				_, err := del(s.A.owner, s.A.general)
				s.refused(t, "全員のチャンネルの削除", err, channel.ErrGeneral)
				_, err = del(s.A.owner, s.T)
				convViewerMust(t, "削除", err)
				if w, ok := s.want[s.A.id]; ok {
					delete(w, s.T)
				}
				s.check(t, "削除")
				if s.name == "S5" {
					_, err = del(s.A.owner, s.dmPQ)
					s.refused(t, "他人の DM の削除", err, channel.ErrNotFound)
				}
			case "S3":
				_, err := del(s.A.owner, s.T)
				s.refused(t, "DM の削除", err, channel.ErrNotFound)
			case "S6":
				d, err := del(s.A.owner, s.T)
				convViewerMust(t, "2 回目の削除", err)
				if !d.Already {
					t.Errorf("2 回目の削除が Already でない")
				}
				s.check(t, "2 回目の削除")
			case "S8":
				_, err := del(s.v, s.T)
				s.refused(t, "DM の削除（自分）", err, channel.ErrNotFound)
				_, err = del(s.A.owner, s.T)
				s.refused(t, "DM の削除（オーナー）", err, channel.ErrNotFound)
			}
		}},
		{"E11", func(t *testing.T, s *unreadEvSt) {
			ctx := context.Background()
			switch s.name {
			case "S7", "S8":
				_, e1 := s.e.ws.Leave(ctx, s.v, s.A.id, tKey())
				s.check(t, fmt.Sprintf("もう一度やめる（%v）", e1))
				_, e2 := s.e.ws.Kick(ctx, s.A.owner, s.A.id, s.v, tKey())
				s.check(t, fmt.Sprintf("いない人をキック（%v）", e2))
			case "S9":
				_, e1 := s.e.ws.Leave(ctx, s.v, s.A.id, tKey())
				s.refused(t, "入っていないのにやめる", e1, workspace.ErrNotFound)
				_, e2 := s.e.ws.Kick(ctx, s.A.owner, s.A.id, s.v, tKey())
				s.refused(t, "入っていない人をキック", e2, workspace.ErrTargetNotMember)
			default:
				s.A.gone(t, s.v, s.how)
				delete(s.want, s.A.id)
				s.check(t, s.how)
			}
		}},
		{"E12", func(t *testing.T, s *unreadEvSt) {
			switch s.name {
			case "S7", "S8":
				s.A.enter(t, s.v)
				s.want[s.A.id] = map[int64]*unreadEvEnt{s.A.general: {kind: "channel", read: s.last[s.A.general]}}
				if s.name == "S8" {
					s.want[s.A.id][s.T] = s.saved
				}
				s.check(t, "入り直した直後")
				s.post(t, s.T, s.p, 0, "入り直したあと", none)
				s.adds(1, 0) // S8 は DM に足す。S7 は入っていないので何もしない
				s.check(t, "対象への発言")
				s.post(t, s.A.general, s.p, 0, "全員", none)
				s.add(s.A.id, s.A.general, 1, 0)
				s.check(t, "全員のチャンネルへの発言")
			case "S9":
				var n int
				convViewerMust(t, "行", s.e.pool.QueryRow(context.Background(), `SELECT count(*) FROM workspace_members WHERE workspace_id=$1 AND user_id=$2`, s.A.id, s.v).Scan(&n))
				if n != 0 {
					t.Errorf("行がある %d", n)
				}
				t.Skip("動かせない：一度も入っていない人には「入り直し」という操作がない（招待で入るのは E15）")
			default:
				j := s.A.enter(t, s.v)
				if !j.AlreadyMember {
					t.Errorf("AlreadyMember = false")
				}
				s.check(t, "もうメンバーが招待リンク")
			}
		}},
		{"E13", func(t *testing.T, s *unreadEvSt) {
			for _, how := range []string{"キック", "やめる"} {
				s.A.gone(t, s.p, how)
				s.check(t, "P "+how)
				if s.name != "S9" && s.name != "S7" && s.name != "S8" {
					s.A.gone(t, s.q, how)
					s.check(t, "Q "+how)
					s.A.enter(t, s.q)
					s.check(t, "Q 入り直し")
				}
				s.A.enter(t, s.p)
				s.check(t, "P 入り直し")
			}
		}},
		{"E14", func(t *testing.T, s *unreadEvSt) {
			ctx := context.Background()
			start := func(a, b int64) (workspace.StartedDM, error) { return s.e.ws.StartDM(ctx, a, s.A.id, b) }
			fresh := func(peer int64) {
				d, err := start(s.v, peer)
				convViewerMust(t, "DM を始める", err)
				s.want[s.A.id][d.ConversationID] = &unreadEvEnt{kind: "dm"}
				s.check(t, "DM を始めた直後")
				s.post(t, d.ConversationID, peer, 0, "DM の 1", none)
				s.add(s.A.id, d.ConversationID, 1, 0)
				s.check(t, "新しい DM の 1 通")
			}
			switch s.name {
			case "S1", "S2", "S4", "S6":
				fresh(s.q)
			case "S3":
				for _, pair := range [][2]int64{{s.v, s.p}, {s.p, s.v}} {
					d, err := start(pair[0], pair[1])
					convViewerMust(t, "DM を始める", err)
					if d.ConversationID != s.T {
						t.Errorf("別の会話 %d", d.ConversationID)
					}
					s.check(t, "同じ DM をもう一度")
				}
			case "S5":
				fresh(s.p)
			default:
				_, err := start(s.v, s.p)
				s.refused(t, "DM を始める", err, workspace.ErrNotFound, workspace.ErrLeft, workspace.ErrKicked)
				if s.name != "S9" {
					_, err = start(s.p, s.v)
					s.refused(t, "相手がいない人に DM", err, workspace.ErrTargetNotMember, channel.ErrTargetNotMember)
				} else {
					_, err = start(s.p, s.v)
					s.refused(t, "入っていない人に DM", err, workspace.ErrTargetNotMember, channel.ErrTargetNotMember)
				}
			}
		}},
		{"E15", func(t *testing.T, s *unreadEvSt) {
			c, err := s.e.ws.Create(context.Background(), s.v, "自分の新しいもの", tKey())
			convViewerMust(t, "作る", err)
			s.want[c.Workspace.ID] = map[int64]*unreadEvEnt{}
			s.check(t, "ワークスペースを作る")
			C := convViewerNewWS(t, s.e)
			C.say(t, C.owner, C.general, "入る前")
			s.last[C.general] = 1
			C.enter(t, s.v)
			s.want[C.id] = map[int64]*unreadEvEnt{C.general: {kind: "channel", read: 1}}
			s.check(t, "初めて入る")
			C.say(t, C.owner, C.general, "入ったあと")
			s.last[C.general] = 2
			s.add(C.id, C.general, 1, 0)
			s.check(t, "入ったあとの発言")
			if s.name == "S9" {
				s.post(t, s.A.general, s.p, 0, "入る前の A", none)
				s.A.enter(t, s.v)
				s.want[s.A.id] = map[int64]*unreadEvEnt{s.A.general: {kind: "channel", read: s.last[s.A.general]}}
				s.check(t, "A に初めて入る")
				s.post(t, s.A.general, s.p, 0, "入ったあとの A", none)
				s.add(s.A.id, s.A.general, 1, 0)
				s.check(t, "A の発言")
			}
		}},
		{"E16", func(t *testing.T, s *unreadEvSt) {
			ctx := context.Background()
			n := "a"
			if s.name == "S1" {
				n = "m3"
			}
			users := []int64{s.p}
			if s.has("S1", "S2", "S3") {
				users = []int64{s.p, s.v}
			}
			for _, u := range users {
				_, err := s.e.svc.AddReaction(ctx, u, s.A.id, s.T, s.m[n].ID, "👍")
				if s.name == "S6" {
					s.refused(t, "リアクション", err, ErrNotFound, ErrDeleted, ErrMessageNotFound, ErrPartnerGone)
					continue
				}
				convViewerMust(t, "付ける", err)
				s.check(t, "付ける")
				_, err = s.e.svc.RemoveReaction(ctx, u, s.A.id, s.T, s.m[n].ID, "👍")
				convViewerMust(t, "外す", err)
				s.check(t, "外す")
			}
		}},
		{"E17", func(t *testing.T, s *unreadEvSt) {
			ctx := context.Background()
			tr := func(from, to int64) {
				_, err := s.e.ws.TransferOwner(ctx, from, s.A.id, to, tKey())
				convViewerMust(t, "譲る", err)
				s.check(t, "譲る")
			}
			tr(s.A.owner, s.q)
			tr(s.q, s.A.owner)
			if !s.has("S7", "S8", "S9") {
				tr(s.A.owner, s.v)
				tr(s.v, s.A.owner)
			}
		}},
		{"E18", func(t *testing.T, s *unreadEvSt) {
			err := s.sendOp(s.v, s.m["m1"].ID, "初めての返信", none)()
			switch s.name {
			case "S1":
				convViewerMust(t, "返信", err)
				s.check(t, "初めて返信")
			case "S2":
				convViewerMust(t, "返信", err)
				s.adds(2, 0)
				s.check(t, "初めて返信")
			case "S3":
				convViewerMust(t, "返信", err)
				s.adds(2, -1)
				s.check(t, "初めて返信")
			default:
				s.vCannot(t, "返信", err)
				if s.name == "S5" {
					_, err := s.trySend(s.A, s.dmPQ, s.v, s.m["pq"].ID, "r", none)
					s.vCannot(t, "他人の DM に返信", err)
				}
			}
		}},
		{"E19", func(t *testing.T, s *unreadEvSt) {
			u, err := url.Parse(unreadEvURL)
			convViewerMust(t, "URL", err)
			q := u.Query()
			q.Set("pool_max_conns", "1")
			u.RawQuery = q.Encode()
			pool, err := db.Open(context.Background(), u.String())
			convViewerMust(t, "1 本の束", err)
			defer pool.Close()
			svc := NewService(pool)
			for i := 0; i < 7; i++ {
				s.checkWith(t, svc, fmt.Sprintf("%d 回目", i+1))
			}
			for _, tb := range []string{"messages", "conversations", "conversation_members", "mentions", "workspace_members"} {
				_, err := pool.Exec(context.Background(), "ANALYZE "+tb)
				convViewerMust(t, "ANALYZE", err)
			}
			for i := 0; i < 7; i++ {
				s.checkWith(t, svc, fmt.Sprintf("ANALYZE のあと %d 回目", i+1))
			}
		}},
	}
}

var unreadEvURL string

func TestUnreadEvents(t *testing.T) {
	e := convViewerOpen(t)
	unreadEvURL = e.pool.Config().ConnString()
	events := unreadEvEvents()
	if len(events) != 27 {
		t.Fatalf("出来事の数 %d", len(events))
	}
	for _, ev := range events {
		for _, sn := range unreadEvStates {
			t.Run(ev.name+"/"+sn, func(t *testing.T) {
				t.Parallel()
				hows := []string{"やめる"}
				if sn == "S7" || sn == "S8" || ev.name == "E11" {
					hows = []string{"やめる", "キック"}
				}
				for _, how := range hows {
					s := unreadEvNew(t, e, sn, how)
					s.check(t, "出来事の前（"+how+"）")
					ev.run(t, s)
				}
			})
		}
	}
}

// 表 1 のほかの形：削除されたチャンネルに行が残った形（サービスでは作れない）
// チャンネルの削除は、入っている行もメッセージも消すので、「削除の印だけがある」形はサービスでは作れない。
// F-41 の「削除されたチャンネルは数えない」を単独で確かめるため、印だけを直接の SQL で付ける。
func TestUnreadEventsExtraDeletedMark(t *testing.T) {
	e := convViewerOpen(t)
	s := unreadEvNew(t, e, "S2", "やめる")
	s.check(t, "前")
	_, err := e.pool.Exec(context.Background(), `UPDATE conversations SET deleted_at = now() WHERE id=$1`, s.T)
	convViewerMust(t, "印", err)
	delete(s.want[s.A.id], s.T)
	s.check(t, "削除の印だけ")
}

// 表 1 のほかの形：自分宛てのメンションを、自分で書く
func TestUnreadEventsExtraSelf(t *testing.T) {
	e := convViewerOpen(t)
	s := unreadEvNew(t, e, "S2", "やめる")
	av, iv := s.at(t, s.v)
	s.post(t, s.T, s.v, 0, "自分で自分"+av, iv)
	s.check(t, "自分宛ての自分の発言")
	s.post(t, s.T, s.v, s.m["m1"].ID, "自分で自分の返信"+av, iv)
	s.adds(2, 0) // 初めての返信で c d が未読に
	s.check(t, "自分宛ての自分の返信")
}

// ---- 段 5 ----
func TestUnreadEventsT(t *testing.T) {
	e := convViewerOpen(t)
	none := MentionInput{}
	setup := func(t *testing.T) (s *unreadEvSt, ch, dm int64) {
		s = unreadEvNew(t, e, "S9", "やめる")
		// S9 の世界に V を入れて、空のチャンネルと DM を作る
		s.A.enter(t, s.v)
		s.want[s.A.id] = map[int64]*unreadEvEnt{s.A.general: {kind: "channel", read: s.last[s.A.general]}}
		ch = s.A.channel(t, false)
		s.A.join(t, s.p, ch)
		s.A.join(t, s.v, ch)
		s.want[s.A.id][ch] = &unreadEvEnt{kind: "channel"}
		dm = s.A.dm(t, s.v, s.p)
		s.want[s.A.id][dm] = &unreadEvEnt{kind: "dm"}
		return
	}
	readAll := func(t *testing.T, s *unreadEvSt, c int64) {
		s.A.read(t, s.v, c, s.last[c])
		x := s.want[s.A.id][c]
		x.read, x.un, x.mn = s.last[c], 0, 0
	}
	// T1・T2
	for _, kind := range []string{"チャンネル", "DM"} {
		t.Run("T1/T2/"+kind, func(t *testing.T) {
			s, ch, dm := setup(t)
			c := ch
			if kind == "DM" {
				c = dm
			}
			av, iv := s.at(t, s.v)
			parent := s.post(t, c, s.p, 0, "親", none)
			readAll(t, s, c)
			for i := 0; i < 3; i++ {
				s.post(t, c, s.p, parent.ID, "r"+av, iv)
				s.add(s.A.id, c, 0, 1)
				s.check(t, fmt.Sprintf("関わらない返信 %d", i+1))
			}
			own := s.post(t, c, s.v, parent.ID, "自分の返信", none)
			x := s.want[s.A.id][c]
			x.un = 3
			if kind == "DM" {
				x.mn = 0
			}
			s.check(t, "T1 自分が返信")
			convViewerMust(t, "自分の返信を消す", s.del(c, s.v, own.ID))
			s.check(t, "T2 自分の返信を消す")
			convViewerMust(t, "親を消す", s.del(c, s.p, parent.ID))
			s.check(t, "T2 親を消す")
			s.post(t, c, s.p, parent.ID, "新しい返信", none)
			s.add(s.A.id, c, 1, 0)
			s.check(t, "T2 新しい返信（未読 4）")
			if x.un != 4 {
				t.Errorf("テストの期待がずれた %d", x.un)
			}
		})
	}
	for _, kind := range []string{"チャンネル", "DM"} {
		t.Run("T3/"+kind, func(t *testing.T) {
			s, ch, dm := setup(t)
			c := ch
			if kind == "DM" {
				c = dm
			}
			var ms []Message
			for i := 0; i < 5; i++ {
				ms = append(ms, s.post(t, c, s.p, 0, "m", none))
			}
			s.add(s.A.id, c, 5, 0)
			s.check(t, "未読 5")
			x := s.want[s.A.id][c]
			s.A.read(t, s.v, c, ms[2].Seq)
			x.read, x.un = ms[2].Seq, 2
			s.check(t, "3 通目まで既読")
			s.A.read(t, s.v, c, ms[0].Seq)
			s.check(t, "遅れて届いた古い既読")
			s.A.read(t, s.v, c, 0)
			s.check(t, "0 の既読")
		})
	}
	for _, how := range []string{"やめる", "キック"} {
		t.Run("T4/"+how, func(t *testing.T) {
			s, _, dm := setup(t)
			s.post(t, dm, s.p, 0, "1", none)
			s.post(t, dm, s.p, 0, "2", none)
			s.add(s.A.id, dm, 2, 0)
			s.check(t, "DM 未読 2")
			saved := s.want[s.A.id]
			s.A.gone(t, s.v, how)
			delete(s.want, s.A.id)
			s.check(t, "いなくなって読む")
			s.A.enter(t, s.v)
			// チャンネルは消える。全員のチャンネルと DM が残る
			s.want[s.A.id] = map[int64]*unreadEvEnt{dm: saved[dm], s.A.general: {kind: "channel", read: s.last[s.A.general]}}
			s.check(t, "入り直して読む")
		})
	}
	t.Run("T5", func(t *testing.T) {
		s, ch, _ := setup(t)
		s.post(t, ch, s.p, 0, "1", none)
		s.post(t, ch, s.p, 0, "2", none)
		s.add(s.A.id, ch, 2, 0)
		s.check(t, "未読 2")
		s.A.leaveChannel(t, s.v, ch)
		delete(s.want[s.A.id], ch)
		s.check(t, "抜ける")
		for i := 0; i < 3; i++ {
			av, iv := s.at(t, s.v)
			s.post(t, ch, s.p, 0, "いない間"+av, iv)
			s.check(t, "いない間の発言")
		}
		s.A.join(t, s.v, ch)
		s.want[s.A.id][ch] = &unreadEvEnt{kind: "channel", read: s.last[ch]}
		s.check(t, "入り直し")
		s.post(t, ch, s.p, 0, "後", none)
		s.add(s.A.id, ch, 1, 0)
		s.check(t, "未読 1")
	})
	t.Run("T6", func(t *testing.T) {
		s, ch, dm := setup(t)
		s.post(t, ch, s.p, 0, "c", none)
		s.add(s.A.id, ch, 1, 0)
		s.post(t, dm, s.p, 0, "d", none)
		s.add(s.A.id, dm, 1, 0)
		s.check(t, "2 つに未読")
		s.A.gone(t, s.v, "キック")
		delete(s.want, s.A.id)
		s.check(t, "A でキック（B は変わらない）")
	})
	for _, kind := range []string{"チャンネル", "DM"} {
		t.Run("T7/"+kind, func(t *testing.T) {
			s, ch, dm := setup(t)
			c := ch
			if kind == "DM" {
				c = dm
			}
			av, iv := s.at(t, s.v)
			m := s.post(t, c, s.p, 0, "1", none)
			s.add(s.A.id, c, 1, 0)
			s.check(t, "発言 0")
			// 表の T7 は DM を分けていない。DM の本流のメンションは数えない（F-42）
			n := 1
			if kind == "DM" {
				n = 0
			}
			convViewerMust(t, "足す", s.edit(s.A, c, s.p, m.ID, "1"+av, iv))
			s.add(s.A.id, c, 0, n)
			s.check(t, "足す 1")
			convViewerMust(t, "外す", s.edit(s.A, c, s.p, m.ID, "1", none))
			s.add(s.A.id, c, 0, -n)
			s.check(t, "外す 0")
			convViewerMust(t, "また足す", s.edit(s.A, c, s.p, m.ID, "1"+av+" また", iv))
			s.add(s.A.id, c, 0, n)
			s.check(t, "また足す 1")
			convViewerMust(t, "消す", s.del(c, s.p, m.ID))
			s.add(s.A.id, c, -1, -n)
			s.check(t, "消す 0")
		})
	}
	t.Run("T8", unreadEvT8)
	t.Run("T11", unreadEvT11)
	t.Run("T12", unreadEvT12)
}

// T8：読みの途中で止める。自分だけの schema で、conversation_members を「止まる関数」つきのビューに替える。
// 止まるのは application_name が unreadev-hold の接続だけ（unread.go の文は変えない）。
func unreadEvT8(t *testing.T) {
	ctx := context.Background()
	svc, ws, pool := tOpenAlone(t, "unreadev"+os.Getenv("UNREADEV_SUF"))
	e := convViewerEnvOf(svc, ws, pool)
	s := unreadEvNew(t, e, "S2", "やめる")
	key := int64(918273645)
	if suf := os.Getenv("UNREADEV_SUF"); suf != "" {
		key += int64(suf[0])
	}
	for _, q := range []string{
		`CREATE FUNCTION unreadev_wait() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $f$
		 BEGIN IF current_setting('application_name') = 'unreadev-hold' THEN PERFORM pg_advisory_xact_lock_shared(` + strconv.FormatInt(key, 10) + `); END IF; RETURN true; END $f$`,
		`ALTER TABLE conversation_members RENAME TO conversation_members_real`,
		`CREATE VIEW conversation_members AS SELECT * FROM conversation_members_real WHERE unreadev_wait()`,
	} {
		_, err := pool.Exec(ctx, q)
		convViewerMust(t, "準備", err)
	}
	u, err := url.Parse(pool.Config().ConnString())
	convViewerMust(t, "URL", err)
	q := u.Query()
	q.Set("application_name", "unreadev-hold")
	u.RawQuery = q.Encode()
	rp, err := db.Open(ctx, u.String())
	convViewerMust(t, "読む束", err)
	defer rp.Close()
	reader := NewService(rp)

	holder, err := pool.Begin(ctx)
	convViewerMust(t, "始める", err)
	defer func() { _ = holder.Rollback(ctx) }()
	_, err = holder.Exec(ctx, `SELECT pg_advisory_xact_lock($1::bigint)`, key)
	convViewerMust(t, "鍵", err)

	type out struct {
		l   []UnreadWorkspace
		err error
	}
	ch := make(chan out, 1)
	go func() {
		l, err := reader.Unread(ctx, s.v)
		ch <- out{l, err}
	}()
	waiting := false
	for i := 0; i < 500 && !waiting; i++ {
		convViewerMust(t, "待ちを見る", pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1::oid AND NOT granted)`, int64(key)).Scan(&waiting))
		time.Sleep(10 * time.Millisecond)
	}
	if !waiting {
		t.Fatal("読みが途中で止まっていない")
	}
	before := s.expected()
	av, iv := s.at(t, s.v)
	s.post(t, s.T, s.p, 0, "途中で"+av, iv)
	s.adds(1, 1)
	convViewerMust(t, "放す", holder.Commit(ctx))
	got := <-ch
	convViewerMust(t, "読み", got.err)
	if g := unreadEvString(got.l); g != before {
		t.Errorf("途中の発言のあと:\n   本当 %s\n   前   %s", g, before)
	}
	s.checkWith(t, reader, "次の読みは後の中身")
}

// 表 1 のほかの形：S8 で「起きない」と書かれた編集・削除が実際に起きるので、入り直したあとの数まで確かめる
func unreadEvT12(t *testing.T) {
	e := convViewerOpen(t)
	for _, how := range []string{"やめる", "キック"} {
		s := unreadEvNew(t, e, "S8", how)
		av, iv := s.at(t, s.v)
		for _, n := range []string{"a", "b", "e", "d"} {
			convViewerMust(t, "相手がいない DM の削除 "+n, s.del(s.T, s.p, s.m[n].ID))
		}
		convViewerMust(t, "相手がいない DM の編集", s.edit(s.A, s.T, s.p, s.m["c"].ID, "足す"+av, iv))
		s.check(t, "いない間（返さない）")
		s.A.enter(t, s.v)
		x := s.saved
		x.un, x.mn = 2, 0 // 未読 f g。いない人への @ は宛先にならない（今のメンバーだけ）ので、c を足してもメンションは 0
		s.want[s.A.id] = map[int64]*unreadEvEnt{s.A.general: {kind: "channel", read: s.last[s.A.general]}, s.T: x}
		s.check(t, "入り直したあと（"+how+"）")
	}
}

// 表 1 のほかの形：E11 の「オーナーは譲ってから」
func TestUnreadEventsExtraOwnerLeaves(t *testing.T) {
	e := convViewerOpen(t)
	for _, sn := range []string{"S1", "S2", "S3", "S4", "S5", "S6"} {
		s := unreadEvNew(t, e, sn, "やめる")
		ctx := context.Background()
		_, err := s.e.ws.TransferOwner(ctx, s.A.owner, s.A.id, s.v, tKey())
		convViewerMust(t, "譲る", err)
		_, err = s.e.ws.Leave(ctx, s.v, s.A.id, tKey())
		s.refused(t, sn+" オーナーはやめられない", err, workspace.ErrOwnerCannotLeave)
		_, err = s.e.ws.TransferOwner(ctx, s.v, s.A.id, s.A.owner, tKey())
		convViewerMust(t, "譲り返す", err)
		s.A.gone(t, s.v, "やめる")
		delete(s.want, s.A.id)
		s.check(t, sn+" 譲ってからやめる")
	}
}

// 表 1 のほかの形：親を自分が書いただけのスレッド（表2 の形4・形5）
func unreadEvT11(t *testing.T) {
	e := convViewerOpen(t)
	for _, sn := range []string{"S2", "S3"} {
		s := unreadEvNew(t, e, sn, "やめる")
		av, iv := s.at(t, s.v)
		mine := s.post(t, s.T, s.v, 0, "自分の親", MentionInput{})
		s.A.read(t, s.v, s.T, s.last[s.T])
		x := s.want[s.A.id][s.T]
		x.read, x.un, x.mn = s.last[s.T], 0, 0
		s.check(t, sn+" 全部読んだ")
		s.post(t, s.T, s.p, mine.ID, "返信", MentionInput{})
		s.adds(1, 0)
		s.check(t, sn+" 形4")
		s.post(t, s.T, s.p, mine.ID, "返信で名指し"+av, iv)
		n := 1
		if s.isDM {
			n = 0
		}
		s.adds(1, n)
		s.check(t, sn+" 形4 名指し")
		convViewerMust(t, "親を消す", s.del(s.T, s.v, mine.ID))
		s.check(t, sn+" 形5")
		s.post(t, s.T, s.p, mine.ID, "親が消えたあとの返信", MentionInput{})
		s.adds(1, 0)
		s.check(t, sn+" 形5 新しい返信")
	}
}

// 表 1 のほかの形：消した印だけが付いて宛先の行が残った形（サービスでは作れない：削除は宛先の行も一緒に消す）。直接の SQL
func TestUnreadEventsExtraDeletedMessageMark(t *testing.T) {
	e := convViewerOpen(t)
	s := unreadEvNew(t, e, "S2", "やめる")
	_, err := e.pool.Exec(context.Background(), `UPDATE messages SET deleted_at = now(), sent_body_sha256 = NULL WHERE id=$1`, s.m["b"].ID)
	convViewerMust(t, "印", err)
	s.adds(-1, -1)
	s.check(t, "消した印だけ")
}

// 表 1 のほかの形：メンションの上限（表5 の B2：99・100・101）
func TestUnreadEventsExtraMentionCap(t *testing.T) {
	e := convViewerOpen(t)
	s := unreadEvNew(t, e, "S2", "やめる")
	av, iv := s.at(t, s.v)
	for i := 4; i < 101; i++ { // もう 4 件ある
		s.post(t, s.T, s.q, s.m["m1"].ID, "多"+av, iv)
		s.adds(0, 1)
		if i >= 97 {
			s.check(t, fmt.Sprintf("メンション %d 件", i+1))
		}
	}
}
