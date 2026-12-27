package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/lockorder"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// メンバーの受け口（かたまり 17：キック・やめる・オーナーを譲る・メンバーの一覧・ワークスペースの状態）のテスト。
// 根拠は、機能定義書の 2.1・A-05・F-32・A-02、要件定義書の Q-80〜Q-89・Q-34・Q-48、
// DB 設計書の workspace_members・conversation_members と「5. 同時に起きたときの決まり」、依頼書の「HTTP の約束」だけ。
//
// 進め方：まず「出来事 × 送った人の状態 × 相手の状態 × 結果」の全部のマスを表にし（下の memKickWant・memLeaveWant・memTransferWant）、
// テーブル駆動で 1 マスずつ確かめる。1 マスごとに新しいワークスペースを作るので、マスどうしは重ならない。
// 結果は、HTTP の状態と code・message だけでなく、DB（workspace_members・workspaces.owner_id・conversation_members・メッセージの数）が
// 「期待どおりに変わった／何も変わらなかった」ことまで、変わる前と変わったあとの写し（memSnap）を比べて確かめる。
//
// 状態の呼び方（送った人・相手）：
//   owner＝オーナー／active＝オーナーでない入っている人／left＝自分でやめた人／kicked＝キックされた人／
//   none＝このワークスペースに行がない人／other＝ほかのワークスペースにいる人（ここには行がない）／self＝送った人自身。
//
// wsKey・wsCount・wsUserID・wsMustCreate・itoa・newID・signup・call・msgPath・expectHeader・newRTEnv・connect・next は、
// 同じパッケージの既存のテストのものをそのまま使う。このファイルで足す名前は、ほかと重ならないよう mem で始める。

// 画面に出す文（依頼書の「HTTP の約束」）。
const (
	memMsgNotOwner   = "オーナーではないため、できません。"
	memMsgKickSelf   = "自分は退出させられません。"
	memMsgOwnerLeave = "オーナーはやめられません。先にオーナーを譲ってください。"
	memMsgKicked     = "このワークスペースから退出になりました"
	memMsgLeft       = "このワークスペースをやめました"
	// 先頭が ^ の文は「この文で始まっていればよい」の意味（約束の文の終わりの「。」が、機能定義書と依頼書で食い違っているため）。
	memMsgNotMember = "^この人は、もうワークスペースにいません"
)

// 同時のテストを繰り返す回数。
const memRounds = 8

// memP は、画面の人 1 人（札と、人の番号）。
type memP struct {
	c  *http.Cookie
	id int64
}

// memEnv は、1 つのワークスペース（オーナーのログイン済み）と、その中の 2 つのチャンネル（パブリック pub・プライベート priv）。
// fresh で、同じサーバー・同じ DB の上に、新しいワークスペースを何度でも作れる。
type memEnv struct {
	chnEnv
	pub, priv int64
	people    *[]int64 // このワークスペースの用意で作った人の番号（DB の写しで、ほかのワークスペースの行も見るため）
}

func newMemEnv(t *testing.T) memEnv {
	t.Helper()
	return memEnv{chnEnv: newChnEnv(t)}.fresh(t)
}

// newMemEnvNoLimits は、人ごとの回数の上限を外した newMemEnv（1 人で上限より多く打つテストだけが使う）。
func newMemEnvNoLimits(t *testing.T) memEnv {
	t.Helper()
	return memEnv{chnEnv: chnEnv{newRTEnv(t, Options{UserLimitsOff: true})}}.fresh(t)
}

// fresh は、新しいオーナーと新しいワークスペースを作る（サーバー・DB・Hub はそのまま使う）。
func (e memEnv) fresh(t *testing.T) memEnv {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	created := wsMustCreate(t, e.h, c, "キックのテスト")
	n := e
	n.c = c
	n.uid = wsUserID(t, e.pool, id)
	n.wid = created.Workspace.ID
	n.cid = created.GeneralConversationID
	n.loginID = id
	people := []int64{n.uid}
	n.people = &people
	n.pub = n.mustCreate(t, "pub", false).ID
	n.priv = n.mustCreate(t, "priv", true).ID
	return n
}

func (e memEnv) ownerP() memP { return memP{c: e.c, id: e.uid} }

// enrol は、入っている人を、パブリック pub に参加させ、プライベート priv に招待する（全員のチャンネルには、もう入っている）。
func (e memEnv) enrol(t *testing.T, p memP) {
	t.Helper()
	if rec := e.act(t, p.c, e.pub, "join", nil); rec.Code != http.StatusOK {
		t.Fatalf("pub への参加 = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := e.act(t, e.c, e.priv, "members", map[string]any{"user_id": p.id}); rec.Code != http.StatusOK {
		t.Fatalf("priv への招待 = %d（%s）", rec.Code, rec.Body.String())
	}
}

// newPerson は、指定の状態の人を、新しく 1 人作る（送った人と相手が同じ状態でも、別の人になる）。
func (e memEnv) newPerson(t *testing.T, state string) memP {
	t.Helper()
	var p memP
	switch state {
	case "owner":
		return e.ownerP()
	case "active":
		c, id := e.addMember(t)
		p = memP{c, id}
		e.enrol(t, p)
	case "left":
		c, id := e.addWithStatus(t, "left")
		p = memP{c, id}
	case "kicked":
		c, id := e.addWithStatus(t, "kicked")
		wsExec(t, e.chnEnv, `UPDATE workspace_members SET kicked_at = now() - interval '1 day' WHERE workspace_id = $1 AND user_id = $2`, e.wid, id)
		p = memP{c, id}
	case "none":
		c, id := e.outsider(t)
		p = memP{c, id}
	case "other":
		c, id := e.outsider(t)
		wsMustCreate(t, e.h, c, "ほかのワークスペース")
		p = memP{c, id}
	default:
		t.Fatalf("知らない状態 %q", state)
	}
	*e.people = append(*e.people, p.id)
	return p
}

// --- 呼び出し（どれも、画面の人の番号のヘッダー（C-11）を付ける） ---

func (e memEnv) kickRaw(t *testing.T, p memP, rawID string) *httptest.ResponseRecorder {
	t.Helper()
	// 押すごとに新しい合言葉（Q-90）。同じ合言葉の押し直しは、memKickKey で確かめる。
	return e.kickKey(t, p, rawID, wsKey(t))
}

func (e memEnv) kickKey(t *testing.T, p memP, rawID, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.base()+"/members/"+rawID+"/kick", map[string]string{"client_key": key}, p.c, expectHeader(p.id))
}

func (e memEnv) kick(t *testing.T, p memP, target int64) *httptest.ResponseRecorder {
	t.Helper()
	return e.kickRaw(t, p, itoa(target))
}

func (e memEnv) leave(t *testing.T, p memP) *httptest.ResponseRecorder {
	t.Helper()
	return e.leaveKey(t, p, wsKey(t))
}

func (e memEnv) leaveKey(t *testing.T, p memP, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.base()+"/leave", map[string]string{"client_key": key}, p.c, expectHeader(p.id))
}

func (e memEnv) transfer(t *testing.T, p memP, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.base()+"/owner", body, p.c, expectHeader(p.id))
}

func (e memEnv) transferTo(t *testing.T, p memP, target int64) *httptest.ResponseRecorder {
	t.Helper()
	return e.transfer(t, p, map[string]any{"user_id": target, "client_key": wsKey(t)})
}

func (e memEnv) members(t *testing.T, p memP) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, e.base()+"/members", nil, p.c, expectHeader(p.id))
}

func (e memEnv) getWS(t *testing.T, p memP) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, e.base(), nil, p.c, expectHeader(p.id))
}

func (e memEnv) newInvite(t *testing.T, p memP) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.base()+"/invites", map[string]any{"client_key": wsKey(t), "after_id": wsAnother}, p.c, expectHeader(p.id))
}

// mustInvite は、リンクを作り（201）、リンクの文字を返す。
func (e memEnv) mustInvite(t *testing.T, p memP) string {
	t.Helper()
	rec := e.newInvite(t, p)
	if rec.Code != http.StatusCreated {
		t.Fatalf("リンクを作るのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Invite struct {
			Token string `json:"token"`
		} `json:"invite"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.Invite.Token == "" {
		t.Fatalf("リンクの返事 = %s, %v", rec.Body.String(), err)
	}
	return b.Invite.Token
}

func (e memEnv) join(t *testing.T, p memP, token string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, "/api/invites/"+token+"/join", nil, p.c, expectHeader(p.id))
}

// --- 返事の確かめ ---

// memWant は、ステータス・code・message を確かめる。code が空なら成功で、本文は {} のはず。ok は、全部合ったか。
func memWant(t *testing.T, rec *httptest.ResponseRecorder, label string, status int, code, msg string) bool {
	t.Helper()
	ok := true
	if rec.Code != status {
		t.Errorf("%s: ステータス = %d、ほしいのは %d（中身: %s）", label, rec.Code, status, rec.Body.String())
		return false
	}
	if code == "" {
		if strings.TrimSpace(rec.Body.String()) != "{}" {
			t.Errorf("%s: 成功の本文 = %s、ほしいのは {}", label, rec.Body.String())
			ok = false
		}
		return ok
	}
	er := decodeError(t, rec)
	if er.Code != code {
		t.Errorf("%s: code = %q、ほしいのは %q", label, er.Code, code)
		ok = false
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("%s: エラーの返事の Cache-Control = %q、ほしいのは no-store", label, got)
		ok = false
	}
	if msg != "" {
		if strings.HasPrefix(msg, "^") {
			if !strings.HasPrefix(er.Message, msg[1:]) {
				t.Errorf("%s: message = %q、ほしいのは %q で始まる文", label, er.Message, msg[1:])
				ok = false
			}
		} else if er.Message != msg {
			t.Errorf("%s: message = %q、ほしいのは %q", label, er.Message, msg)
			ok = false
		}
	}
	return ok
}

// memWantClientErr は、4xx で断られたこと（5xx でも 2xx でもない）を確かめる。
func memWantClientErr(t *testing.T, rec *httptest.ResponseRecorder, label string) {
	t.Helper()
	if rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("%s: ステータス = %d、ほしいのは 4xx の断り（中身: %s）", label, rec.Code, rec.Body.String())
	}
}

// --- DB の写し ---

type memRow struct {
	Status   string
	KickedAt string // 空なら NULL
	JoinedAt string
}

type memConvKey struct{ WS, Conv, User int64 }

// memSnap は、あるワークスペースの、DB の今の様子（変わる前と変わったあとを比べるため）。
type memSnap struct {
	Owner     int64
	CreatedBy int64
	Rows      map[int64]memRow    // workspace_members（人の番号 → 行）
	Conv      map[memConvKey]bool // conversation_members（このワークスペースの会話の行と、用意した人の全部のワークスペースの行）
	Msgs      int                 // このワークスペースのメッセージの数
}

func (s memSnap) clone() memSnap {
	n := memSnap{Owner: s.Owner, CreatedBy: s.CreatedBy, Msgs: s.Msgs, Rows: map[int64]memRow{}, Conv: map[memConvKey]bool{}}
	for k, v := range s.Rows {
		n.Rows[k] = v
	}
	for k, v := range s.Conv {
		n.Conv[k] = v
	}
	return n
}

func (e memEnv) snap(t *testing.T) memSnap {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp) // 見切り（合否ではない）
	defer cancel()
	s := memSnap{Rows: map[int64]memRow{}, Conv: map[memConvKey]bool{}}
	if err := e.pool.QueryRow(ctx, `SELECT owner_id, created_by FROM workspaces WHERE id = $1`, e.wid).Scan(&s.Owner, &s.CreatedBy); err != nil {
		t.Fatal(err)
	}
	rows, err := e.pool.Query(ctx, `SELECT user_id, status, coalesce(kicked_at::text, ''), joined_at::text FROM workspace_members WHERE workspace_id = $1`, e.wid)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var uid int64
		var r memRow
		if err := rows.Scan(&uid, &r.Status, &r.KickedAt, &r.JoinedAt); err != nil {
			t.Fatal(err)
		}
		s.Rows[uid] = r
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	crows, err := e.pool.Query(ctx, `SELECT c.workspace_id, cm.conversation_id, cm.user_id
		FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id
		WHERE c.workspace_id = $1 OR cm.user_id = ANY($2)`, e.wid, *e.people)
	if err != nil {
		t.Fatal(err)
	}
	for crows.Next() {
		var k memConvKey
		if err := crows.Scan(&k.WS, &k.Conv, &k.User); err != nil {
			t.Fatal(err)
		}
		s.Conv[k] = true
	}
	crows.Close()
	if err := crows.Err(); err != nil {
		t.Fatal(err)
	}
	s.Msgs = wsCount(t, e.pool, `SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.workspace_id = $1`, e.wid)
	return s
}

// dropConv は、そのワークスペースのチャンネルの、その人の行を全部消した写しにする。
func (s memSnap) dropConv(ws, user int64) {
	for k := range s.Conv {
		if k.WS == ws && k.User == user {
			delete(s.Conv, k)
		}
	}
}

// wantEffect は、「出来事の結果、DB がこう変わった」を確かめる。effect が空なら、何も変わっていないはず。
//
//	kick＝相手が kicked・kicked_at が入る・そのワークスペースのチャンネルの行が消える
//	leave＝送った人が left・kicked_at は変わらない・そのワークスペースのチャンネルの行が消える
//	transfer＝owner_id が相手になる（created_by は変わらない）
func (e memEnv) wantEffect(t *testing.T, label string, before, after memSnap, effect string, sender, target memP) {
	t.Helper()
	exp := before.clone()
	switch effect {
	case "kick":
		got, ok := after.Rows[target.id]
		if !ok || got.Status != "kicked" || got.KickedAt == "" {
			t.Errorf("%s: キックのあとの相手の行 = %+v、ほしいのは status = kicked・kicked_at あり", label, got)
			return
		}
		if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND kicked_at > now() - interval '1 minute' AND kicked_at <= now()`, e.wid, target.id); n != 1 {
			t.Errorf("%s: kicked_at が、今（DB の時計）に近い日時になっていません", label)
		}
		r := exp.Rows[target.id]
		r.Status, r.KickedAt = "kicked", got.KickedAt
		exp.Rows[target.id] = r
		exp.dropConv(e.wid, target.id)
	case "leave":
		r := exp.Rows[sender.id]
		r.Status = "left"
		exp.Rows[sender.id] = r
		exp.dropConv(e.wid, sender.id)
	case "transfer":
		exp.Owner = target.id
	}
	if !reflect.DeepEqual(exp, after) {
		t.Errorf("%s: DB の変わり方が違います\n  ほしい: %+v\n  実際:   %+v", label, exp, after)
	}
}

// --- 全部のマスの表 ---

// memKickWant は、キックのマス。sender は送った人の状態、target は相手の状態。
// 並べる順：送った人の確かめ（メンバーでない → 404、オーナーでない → 403）→ 相手の確かめ（自分 → 409、相手の状態）。
func memKickWant(sender, target string) (status int, code, msg, effect string) {
	switch sender {
	case "left":
		return http.StatusNotFound, "left", memMsgLeft, ""
	case "kicked":
		return http.StatusNotFound, "kicked", memMsgKicked, ""
	case "none":
		return http.StatusNotFound, "not_found", "", ""
	case "active":
		return http.StatusForbidden, "not_owner", memMsgNotOwner, ""
	}
	// ここからは、送った人がオーナー。
	switch target {
	case "self":
		return http.StatusConflict, "cannot_kick_self", memMsgKickSelf, ""
	case "active":
		return http.StatusOK, "", "", "kick"
	case "kicked":
		return http.StatusOK, "", "", "" // 2 回押し：何も変えない
	default: // left・none・other
		return http.StatusConflict, "target_not_member", memMsgNotMember, ""
	}
}

// memLeaveWant は、やめるのマス（相手は自分だけ）。
func memLeaveWant(sender string) (status int, code, msg, effect string) {
	switch sender {
	case "owner":
		return http.StatusConflict, "owner_cannot_leave", memMsgOwnerLeave, ""
	case "active":
		return http.StatusOK, "", "", "leave"
	case "left":
		return http.StatusOK, "", "", "" // 2 回押し
	case "kicked":
		return http.StatusNotFound, "kicked", memMsgKicked, ""
	default: // none
		return http.StatusNotFound, "not_found", "", ""
	}
}

// memTransferWant は、オーナーを譲るのマス。
// 並べる順：本文（自分 → 400）→ 送った人の確かめ（メンバーでない → 404）→ 今のオーナーがもう相手（200）→ オーナーでない（403）→ 相手が active でない（409）。
func memTransferWant(sender, target string) (status int, code, msg, effect string) {
	if target == "self" {
		return http.StatusBadRequest, "bad_request", "", ""
	}
	switch sender {
	case "left":
		return http.StatusNotFound, "left", memMsgLeft, ""
	case "kicked":
		return http.StatusNotFound, "kicked", memMsgKicked, ""
	case "none":
		return http.StatusNotFound, "not_found", "", ""
	case "active":
		if target == "owner" {
			return http.StatusOK, "", "", "" // 相手がもうオーナー：2 回押し。何も変えない
		}
		return http.StatusForbidden, "not_owner", memMsgNotOwner, ""
	}
	// 送った人がオーナー（相手が owner のマスは、自分と同じなので self のほうに入れてある）。
	if target == "active" {
		return http.StatusOK, "", "", "transfer"
	}
	return http.StatusConflict, "target_not_member", memMsgNotMember, "" // left・kicked・none・other
}

type memCell struct{ kind, sender, target string }

// memCells は、全部のマスを作る。
//
//	キック：送った人 5 種類 ×（オーナーなら相手 6 種類、そのほかは相手 7 種類）
//	やめる：送った人 5 種類
//	譲る：オーナーは相手 6 種類、active は 7 種類（自分・オーナー・active・left・kicked・none・other）、
//	      left・kicked・none は 6 種類（自分を除く。自分に譲るのは、メンバーでない人の場合、どの断りが先かが設計書にないため）
func memCells() []memCell {
	var cells []memCell
	senders := []string{"owner", "active", "left", "kicked", "none"}
	for _, s := range senders {
		targets := []string{"self", "owner", "active", "left", "kicked", "none", "other"}
		if s == "owner" {
			targets = []string{"self", "active", "left", "kicked", "none", "other"}
		}
		for _, tg := range targets {
			cells = append(cells, memCell{"kick", s, tg})
		}
	}
	for _, s := range senders {
		cells = append(cells, memCell{"leave", s, "self"})
	}
	for _, s := range senders {
		var targets []string
		switch s {
		case "owner":
			targets = []string{"self", "active", "left", "kicked", "none", "other"}
		case "active":
			targets = []string{"self", "owner", "active", "left", "kicked", "none", "other"}
		default:
			targets = []string{"owner", "active", "left", "kicked", "none", "other"}
		}
		for _, tg := range targets {
			cells = append(cells, memCell{"transfer", s, tg})
		}
	}
	return cells
}

// 全部のマス：1 マスごとに、HTTP の返事と DB の変わり方を確かめる。
func TestMembersMatrix(t *testing.T) {
	base := newMemEnv(t)
	cells := memCells()
	t.Logf("マスの数 = %d", len(cells))
	for _, cell := range cells {
		t.Run(cell.kind+"/送った人="+cell.sender+"/相手="+cell.target, func(t *testing.T) {
			e := base.fresh(t)
			sender := e.newPerson(t, cell.sender)
			var target memP
			switch cell.target {
			case "self":
				target = sender
			case "owner":
				target = e.ownerP()
			default:
				target = e.newPerson(t, cell.target)
			}
			before := e.snap(t)

			var rec *httptest.ResponseRecorder
			var status int
			var code, msg, effect string
			switch cell.kind {
			case "kick":
				status, code, msg, effect = memKickWant(cell.sender, cell.target)
				rec = e.kick(t, sender, target.id)
			case "leave":
				status, code, msg, effect = memLeaveWant(cell.sender)
				rec = e.leave(t, sender)
			default:
				status, code, msg, effect = memTransferWant(cell.sender, cell.target)
				rec = e.transferTo(t, sender, target.id)
			}
			memWant(t, rec, "返事", status, code, msg)
			e.wantEffect(t, "DB", before, e.snap(t), effect, sender, target)
		})
	}
}

// メンバーの一覧と、ワークスペースを開く：送った人の状態 5 種類のマス（出来事 members）。
func TestMembersListAndOpenByState(t *testing.T) {
	base := newMemEnv(t)
	for _, state := range []string{"owner", "active", "left", "kicked", "none"} {
		t.Run("送った人="+state, func(t *testing.T) {
			e := base.fresh(t)
			p := e.newPerson(t, state)
			before := e.snap(t)

			// 一覧：オーナーだけ 200。
			rec := e.members(t, p)
			switch state {
			case "owner":
				if rec.Code != http.StatusOK {
					t.Errorf("オーナーの一覧 = %d（%s）", rec.Code, rec.Body.String())
				}
			case "active":
				memWant(t, rec, "メンバーの一覧", http.StatusForbidden, "not_owner", memMsgNotOwner)
			case "left":
				memWant(t, rec, "メンバーの一覧", http.StatusNotFound, "left", memMsgLeft)
			case "kicked":
				memWant(t, rec, "メンバーの一覧", http.StatusNotFound, "kicked", memMsgKicked)
			default:
				memWant(t, rec, "メンバーの一覧", http.StatusNotFound, "not_found", "")
			}
			if state != "owner" && strings.Contains(rec.Body.String(), "login_id") {
				t.Errorf("断った返事に、メンバーの情報が入っています: %s", rec.Body.String())
			}

			// ワークスペースを開く：active（オーナー含む）は 200。kicked・left は分けて返す。行がなければ not_found。
			rec = e.getWS(t, p)
			switch state {
			case "owner", "active":
				if rec.Code != http.StatusOK {
					t.Errorf("開く = %d（%s）", rec.Code, rec.Body.String())
				}
			case "left":
				memWant(t, rec, "開く", http.StatusNotFound, "left", memMsgLeft)
			case "kicked":
				memWant(t, rec, "開く", http.StatusNotFound, "kicked", memMsgKicked)
			default:
				memWant(t, rec, "開く", http.StatusNotFound, "not_found", "")
			}
			// 読むだけなので、DB は変わらない。
			e.wantEffect(t, "DB", before, e.snap(t), "", p, p)
		})
	}
}

// メンバーの一覧の中身：active の人だけ。並びはオーナーが先、あとは表示名の順、同じならユーザー ID の順。
func TestMembersListContents(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	b1 := e.newPerson(t, "active")
	b2 := e.newPerson(t, "active")
	a := e.newPerson(t, "active")
	left := e.newPerson(t, "left")
	kicked := e.newPerson(t, "kicked")
	none := e.newPerson(t, "none")
	names := map[int64]string{owner.id: "zzz-owner", b1.id: "bbb", b2.id: "bbb", a.id: "aaa", left.id: "aaa-left", kicked.id: "aaa-kicked", none.id: "aaa-none"}
	for id, name := range names {
		wsExec(t, e.chnEnv, `UPDATE users SET display_name = $1 WHERE id = $2`, name, id)
	}
	loginOf := func(p memP) string {
		var s string
		if err := e.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, p.id).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	// ほしい並び：オーナー → aaa → bbb（ユーザー ID の順に 2 人）。
	bs := []memP{b1, b2}
	sort.Slice(bs, func(i, j int) bool { return loginOf(bs[i]) < loginOf(bs[j]) })
	wantOrder := []memP{owner, a, bs[0], bs[1]}

	rec := e.members(t, owner)
	if rec.Code != http.StatusOK {
		t.Fatalf("一覧 = %d（%s）", rec.Code, rec.Body.String())
	}
	var body struct {
		Members []struct {
			ID          int64  `json:"id"`
			LoginID     string `json:"login_id"`
			DisplayName string `json:"display_name"`
			IsOwner     *bool  `json:"is_owner"`
		} `json:"members"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Members) != len(wantOrder) {
		t.Fatalf("一覧の人数 = %d、ほしいのは %d（active の人だけ）: %s", len(body.Members), len(wantOrder), rec.Body.String())
	}
	for i, w := range wantOrder {
		m := body.Members[i]
		if m.ID != w.id || m.LoginID != loginOf(w) || m.DisplayName != names[w.id] {
			t.Errorf("%d 番目 = %+v、ほしいのは id = %d・login_id = %s・display_name = %s", i, m, w.id, loginOf(w), names[w.id])
		}
		if m.IsOwner == nil || *m.IsOwner != (i == 0) {
			t.Errorf("%d 番目の is_owner = %v、ほしいのは %v", i, m.IsOwner, i == 0)
		}
	}
	for _, k := range []string{`"members":`, `"id":`, `"login_id":`, `"display_name":`, `"is_owner":`} {
		if !strings.Contains(rec.Body.String(), k) {
			t.Errorf("返事に %s がありません: %s", k, rec.Body.String())
		}
	}

	// キック・やめる・譲るのあとの一覧：消えた人は出ず、オーナーが変われば先頭も変わる。
	if rec := e.kick(t, owner, a.id); rec.Code != http.StatusOK {
		t.Fatalf("キック = %d", rec.Code)
	}
	if rec := e.leave(t, b2); rec.Code != http.StatusOK {
		t.Fatalf("やめる = %d", rec.Code)
	}
	if rec := e.transferTo(t, owner, b1.id); rec.Code != http.StatusOK {
		t.Fatalf("譲る = %d", rec.Code)
	}
	rec = e.members(t, b1)
	if rec.Code != http.StatusOK {
		t.Fatalf("新しいオーナーの一覧 = %d（%s）", rec.Code, rec.Body.String())
	}
	body.Members = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Members) != 2 || body.Members[0].ID != b1.id || body.Members[1].ID != owner.id {
		t.Errorf("譲ったあとの一覧 = %s、ほしいのは 新しいオーナー（b1）→ 前のオーナーの 2 人", rec.Body.String())
	}
	memWant(t, e.members(t, owner), "前のオーナーの一覧", http.StatusForbidden, "not_owner", memMsgNotOwner)
}

// GET /api/workspaces：各行に is_owner（はい／いいえ）が付く。譲ったあとは入れ替わる。
func TestMembersWorkspaceListIsOwner(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	p := e.newPerson(t, "active")
	own := wsMustCreate(t, e.h, p.c, "p のワークスペース")

	type listBody struct {
		Workspaces []struct {
			ID      int64  `json:"id"`
			Name    string `json:"name"`
			IsOwner *bool  `json:"is_owner"`
		} `json:"workspaces"`
	}
	isOwnerOf := func(who memP, wid int64) bool {
		t.Helper()
		rec := call(t, e.h, http.MethodGet, "/api/workspaces", nil, who.c, expectHeader(who.id))
		if rec.Code != http.StatusOK {
			t.Fatalf("一覧 = %d（%s）", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"is_owner":`) {
			t.Fatalf("一覧に is_owner がありません: %s", rec.Body.String())
		}
		var b listBody
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
			t.Fatal(err)
		}
		for _, w := range b.Workspaces {
			if w.ID == wid {
				if w.IsOwner == nil {
					t.Fatalf("ワークスペース %d の行に is_owner がありません: %s", wid, rec.Body.String())
				}
				return *w.IsOwner
			}
		}
		t.Fatalf("ワークスペース %d が一覧にありません: %s", wid, rec.Body.String())
		return false
	}

	if !isOwnerOf(owner, e.wid) {
		t.Errorf("オーナーの is_owner = false")
	}
	if isOwnerOf(p, e.wid) {
		t.Errorf("メンバーの is_owner = true")
	}
	if !isOwnerOf(p, own.Workspace.ID) {
		t.Errorf("自分で作ったワークスペースの is_owner = false")
	}
	if rec := e.transferTo(t, owner, p.id); rec.Code != http.StatusOK {
		t.Fatalf("譲る = %d", rec.Code)
	}
	if isOwnerOf(owner, e.wid) || !isOwnerOf(p, e.wid) {
		t.Errorf("譲ったあとの is_owner が入れ替わっていません")
	}
}

// userID の形が壊れている（0・-1・abc・03）→ 404 not_found。何も変えない。
func TestMembersKickBrokenUserID(t *testing.T) {
	e := newMemEnv(t)
	e.newPerson(t, "active")
	for _, raw := range []string{"0", "-1", "abc", "03", "1.5", "99999999999999999999"} {
		before := e.snap(t)
		memWant(t, e.kickRaw(t, e.ownerP(), raw), "userID = "+raw, http.StatusNotFound, "not_found", "")
		e.wantEffect(t, "userID = "+raw+" の DB", before, e.snap(t), "", e.ownerP(), e.ownerP())
	}
}

// 譲る：本文が読めない・user_id がない・形が違うときは 400 bad_request。何も変えない。
func TestMembersTransferBadBody(t *testing.T) {
	e := newMemEnv(t)
	e.newPerson(t, "active")
	bodies := []string{
		"{壊れた", "", "{}", "[1]", "null",
		`{"user_id":"abc"}`, `{"user_id":"5"}`, `{"user_id":0}`, `{"user_id":-1}`, `{"user_id":1.5}`, `{"user_id":null}`,
		`{"user_id":99999999999999999999}`,
	}
	for _, b := range bodies {
		before := e.snap(t)
		memWant(t, e.transfer(t, e.ownerP(), b), "本文 "+b, http.StatusBadRequest, "bad_request", "")
		e.wantEffect(t, "本文 "+b+" の DB", before, e.snap(t), "", e.ownerP(), e.ownerP())
	}
}

// C-11：画面の人の番号が札の人と違えば、409 user_changed で、何も変えない。ログインなしは 401。
func TestMembersUserChangedAndUnauthenticated(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	m := e.newPerson(t, "active")
	t2 := e.newPerson(t, "active")
	stale := expectHeader(m.id) // 画面は m のつもりだが、札はオーナーのもの
	before := e.snap(t)

	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/members/"+itoa(t2.id)+"/kick", nil, owner.c, stale), "キック", http.StatusConflict, "user_changed", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/leave", nil, m.c, expectHeader(owner.id)), "やめる", http.StatusConflict, "user_changed", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/owner", map[string]any{"user_id": t2.id}, owner.c, stale), "譲る", http.StatusConflict, "user_changed", "")
	e.wantEffect(t, "断ったあとの DB", before, e.snap(t), "", owner, m)

	// ログインなし。
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/members/"+itoa(t2.id)+"/kick", nil, nil, nil), "キック（ログインなし）", http.StatusUnauthorized, "unauthenticated", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/leave", nil, nil, nil), "やめる（ログインなし）", http.StatusUnauthorized, "unauthenticated", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/owner", map[string]any{"user_id": t2.id}, nil, nil), "譲る（ログインなし）", http.StatusUnauthorized, "unauthenticated", "")
	memWant(t, call(t, e.h, http.MethodGet, e.base()+"/members", nil, nil, nil), "一覧（ログインなし）", http.StatusUnauthorized, "unauthenticated", "")
	e.wantEffect(t, "ログインなしのあとの DB", before, e.snap(t), "", owner, m)
}

// 2 回押し：kick・leave・owner をそれぞれ 2 回送って、2 回とも 200。DB は 1 回分（kicked_at も変わらない）。
func TestMembersDoublePress(t *testing.T) {
	base := newMemEnv(t)
	t.Run("kick", func(t *testing.T) {
		e := base.fresh(t)
		target := e.newPerson(t, "active")
		memWant(t, e.kick(t, e.ownerP(), target.id), "1 回目", http.StatusOK, "", "")
		first := e.snap(t)
		time.Sleep(20 * time.Millisecond) // 2 回目が kicked_at を書き換えていれば、日時が変わって見つかるように
		memWant(t, e.kick(t, e.ownerP(), target.id), "2 回目", http.StatusOK, "", "")
		e.wantEffect(t, "2 回目の DB", first, e.snap(t), "", e.ownerP(), target)
		if first.Rows[target.id].Status != "kicked" || first.Rows[target.id].KickedAt == "" {
			t.Errorf("1 回目で kicked になっていません: %+v", first.Rows[target.id])
		}
	})
	t.Run("leave", func(t *testing.T) {
		e := base.fresh(t)
		p := e.newPerson(t, "active")
		memWant(t, e.leave(t, p), "1 回目", http.StatusOK, "", "")
		first := e.snap(t)
		if r := first.Rows[p.id]; r.Status != "left" || r.KickedAt != "" {
			t.Errorf("1 回目のあとの行 = %+v、ほしいのは left・kicked_at なし", r)
		}
		memWant(t, e.leave(t, p), "2 回目", http.StatusOK, "", "")
		e.wantEffect(t, "2 回目の DB", first, e.snap(t), "", p, p)
	})
	t.Run("owner", func(t *testing.T) {
		e := base.fresh(t)
		owner := e.ownerP()
		p := e.newPerson(t, "active")
		memWant(t, e.transferTo(t, owner, p.id), "1 回目", http.StatusOK, "", "")
		first := e.snap(t)
		if first.Owner != p.id {
			t.Errorf("1 回目のあとの owner_id = %d、ほしいのは %d", first.Owner, p.id)
		}
		// 2 回目：送った人（前のオーナー）は、もうオーナーではないが、相手がもうオーナーなので、成功として扱う。
		memWant(t, e.transferTo(t, owner, p.id), "2 回目", http.StatusOK, "", "")
		e.wantEffect(t, "2 回目の DB", first, e.snap(t), "", owner, p)
	})
}

// キック・やめるのあと：チャンネルの行が全部消える（パブリック・プライベート・全員のチャンネル）。ほかのワークスペースの行は残る。
// メッセージは残る。その人がチャンネルを開く・送る・参加する・招待されるは断られる。
func TestMembersAfterGone(t *testing.T) {
	base := newMemEnv(t)
	for _, how := range []string{"kick", "leave"} {
		t.Run(how, func(t *testing.T) {
			e := base.fresh(t)
			owner := e.ownerP()
			p := e.newPerson(t, "active") // 全員・pub・priv に入っている
			other := wsMustCreate(t, e.h, p.c, "p のほかのワークスペース")
			pub2 := e.mustCreate(t, "pub2", false).ID // p が入っていないパブリック

			for _, conv := range []int64{e.cid, e.pub, e.priv} {
				if rec := e.send(t, p.c, conv, "残るメッセージ"); rec.Code != http.StatusCreated {
					t.Fatalf("事前の送信 = %d（%s）", rec.Code, rec.Body.String())
				}
			}
			msgsOf := func() int {
				return wsCount(t, e.pool, `SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.workspace_id = $1 AND m.user_id = $2 AND m.body = '残るメッセージ'`, e.wid, p.id)
			}
			if n := msgsOf(); n != 3 {
				t.Fatalf("事前のメッセージの数 = %d", n)
			}
			for _, conv := range []int64{e.cid, e.pub, e.priv} {
				if e.rows(t, conv, p.id) != 1 {
					t.Fatalf("事前に会話 %d に入っていません", conv)
				}
			}

			if how == "kick" {
				memWant(t, e.kick(t, owner, p.id), "キック", http.StatusOK, "", "")
			} else {
				memWant(t, e.leave(t, p), "やめる", http.StatusOK, "", "")
			}

			for name, conv := range map[string]int64{"全員のチャンネル": e.cid, "パブリック": e.pub, "プライベート": e.priv} {
				if n := e.rows(t, conv, p.id); n != 0 {
					t.Errorf("%s に、まだ入っている行が %d 件あります", name, n)
				}
			}
			if n := e.rows(t, other.GeneralConversationID, p.id); n != 1 {
				t.Errorf("ほかのワークスペースの全員のチャンネルの行 = %d、ほしいのは 1（残る）", n)
			}
			if n := msgsOf(); n != 3 {
				t.Errorf("メッセージの数 = %d、ほしいのは 3（残る）", n)
			}
			// ワークスペースの行：kick なら kicked・kicked_at あり、leave なら left・kicked_at なし。
			r := e.snap(t).Rows[p.id]
			if how == "kick" && (r.Status != "kicked" || r.KickedAt == "") || how == "leave" && (r.Status != "left" || r.KickedAt != "") {
				t.Errorf("ワークスペースの行 = %+v", r)
			}

			// 開く・送る・参加する・招待される。
			if how == "kick" {
				memWant(t, e.getWS(t, p), "開く", http.StatusNotFound, "kicked", memMsgKicked)
			} else {
				memWant(t, e.getWS(t, p), "開く", http.StatusNotFound, "left", memMsgLeft)
			}
			for name, conv := range map[string]int64{"全員のチャンネル": e.cid, "パブリック": e.pub, "プライベート": e.priv} {
				memWantClientErr(t, e.read(t, p.c, conv), name+"を開く")
				memWantClientErr(t, e.send(t, p.c, conv, "もう送れない"), name+"へ送る")
			}
			memWantClientErr(t, e.act(t, p.c, pub2, "join", nil), "パブリックへ参加する")
			memWantClientErr(t, e.act(t, owner.c, e.priv, "members", map[string]any{"user_id": p.id}), "オーナーが priv へ招待する")
			for _, conv := range []int64{e.cid, e.pub, e.priv, pub2} {
				if n := e.rows(t, conv, p.id); n != 0 {
					t.Errorf("断られたあと、会話 %d に行が %d 件できています", conv, n)
				}
			}
			if n := wsCount(t, e.pool, `SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.workspace_id = $1 AND m.body = 'もう送れない'`, e.wid); n != 0 {
				t.Errorf("断られた送信が、メッセージとして入っています")
			}
			// ほかの人から見たチャンネルの人数：pub・priv は、オーナーだけの 1 人。
			e.wantVisible(t, "pub の人数", owner.c, e.pub, true, 1)
			e.wantVisible(t, "priv の人数", owner.c, e.priv, true, 1)
		})
	}
}

// キックと招待リンク（Q-07・Q-48）：キックより前に作ったリンクでは入れず、あとで作ったリンクで入れる。入り直したら全員のチャンネルだけ。
// やめた人は、前からあるリンクで入れる。キックのあとに入り直して、自分でやめた人も、前からあるリンクで入れる。
func TestMembersInviteAfterKickAndLeave(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	oldLink := e.mustInvite(t, owner)

	newJoiner := func() memP {
		c, id := e.outsider(t)
		p := memP{c, id}
		*e.people = append(*e.people, id)
		rec := e.join(t, p, oldLink)
		if rec.Code != http.StatusOK {
			t.Fatalf("リンクで参加 = %d（%s）", rec.Code, rec.Body.String())
		}
		return p
	}
	alreadyMember := func(rec *httptest.ResponseRecorder) bool {
		t.Helper()
		var b struct {
			AlreadyMember bool `json:"already_member"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &b) != nil {
			t.Fatalf("参加 = %d（%s）", rec.Code, rec.Body.String())
		}
		return b.AlreadyMember
	}
	generalOnly := func(label string, p memP) {
		t.Helper()
		for name, conv := range map[string]int64{"pub": e.pub, "priv": e.priv} {
			if n := e.rows(t, conv, p.id); n != 0 {
				t.Errorf("%s: %s に行が %d 件あります（全員のチャンネルだけのはず）", label, name, n)
			}
		}
		if n := e.rows(t, e.cid, p.id); n != 1 {
			t.Errorf("%s: 全員のチャンネルの行 = %d、ほしいのは 1", label, n)
		}
	}

	// キック：前のリンクは使えない。あとで作ったリンクで入れる。
	k := newJoiner()
	e.enrol(t, k)
	memWant(t, e.kick(t, owner, k.id), "キック", http.StatusOK, "", "")
	kickedAt := e.snap(t).Rows[k.id].KickedAt
	memWant(t, e.join(t, k, oldLink), "キックの前のリンク", http.StatusNotFound, "invite_unusable", ivMsgUnusable)
	if r := e.snap(t).Rows[k.id]; r.Status != "kicked" {
		t.Errorf("断られたのに status = %s になっています", r.Status)
	}
	time.Sleep(20 * time.Millisecond) // あとで作るリンクの日時が、キックの日時より確実にあとになるように
	newLink := e.mustInvite(t, owner)
	if alreadyMember(e.join(t, k, newLink)) {
		t.Errorf("キックされた人の入り直しが already_member になっている")
	}
	r := e.snap(t).Rows[k.id]
	if r.Status != "active" || r.KickedAt != kickedAt {
		t.Errorf("入り直したあとの行 = %+v、ほしいのは active・kicked_at はそのまま（%s）", r, kickedAt)
	}
	generalOnly("キックのあとの入り直し", k)

	// キックのあとに入り直して、自分でやめた人は、前からあるリンクで入れる（Q-48）。
	memWant(t, e.leave(t, k), "入り直したあとのやめる", http.StatusOK, "", "")
	if alreadyMember(e.join(t, k, oldLink)) {
		t.Errorf("やめた人の入り直しが already_member になっている")
	}
	if r := e.snap(t).Rows[k.id]; r.Status != "active" {
		t.Errorf("やめたあとの入り直しの行 = %+v、ほしいのは active", r)
	}
	generalOnly("やめたあとの入り直し", k)

	// やめた人（キックされたことがない）は、前からあるリンクで入れる。
	l := newJoiner()
	e.enrol(t, l)
	memWant(t, e.leave(t, l), "やめる", http.StatusOK, "", "")
	if alreadyMember(e.join(t, l, oldLink)) {
		t.Errorf("やめた人の入り直しが already_member になっている")
	}
	if r := e.snap(t).Rows[l.id]; r.Status != "active" || r.KickedAt != "" {
		t.Errorf("やめた人の入り直しの行 = %+v、ほしいのは active・kicked_at なし", r)
	}
	generalOnly("やめた人の入り直し", l)
}

// 譲ったあと：前のオーナーは、キック・招待リンクを作る・チャンネルの削除ができない。新しいオーナーはできる。
// 前のオーナーは、やめられる。workspaces.created_by は変わらない。
func TestMembersAfterTransfer(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	b := e.newPerson(t, "active")
	x := e.newPerson(t, "active")
	y := e.newPerson(t, "active")
	createdBy := e.snap(t).CreatedBy

	memWant(t, e.transferTo(t, a, b.id), "譲る", http.StatusOK, "", "")
	if s := e.snap(t); s.Owner != b.id || s.CreatedBy != createdBy || s.CreatedBy != a.id {
		t.Errorf("譲ったあと owner_id = %d・created_by = %d、ほしいのは owner_id = %d・created_by = %d（変わらない）", s.Owner, s.CreatedBy, b.id, a.id)
	}

	// 前のオーナー（a）：できない。
	before := e.snap(t)
	memWant(t, e.kick(t, a, x.id), "前のオーナーのキック", http.StatusForbidden, "not_owner", memMsgNotOwner)
	invitesBefore := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid)
	memWantClientErr(t, e.newInvite(t, a), "前のオーナーが招待リンクを作る")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); n != invitesBefore {
		t.Errorf("断られたのに招待リンクが増えています: %d → %d", invitesBefore, n)
	}
	memWantClientErr(t, call(t, e.h, http.MethodPost, e.convPath(e.pub, "delete"), nil, a.c, expectHeader(a.id)), "前のオーナーがチャンネルを削除する")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NULL`, e.pub); n != 1 {
		t.Errorf("断られたのにチャンネルが削除されています")
	}
	e.wantEffect(t, "前のオーナーの断りのあとの DB", before, e.snap(t), "", a, x)
	memWant(t, e.members(t, a), "前のオーナーのメンバーの一覧", http.StatusForbidden, "not_owner", memMsgNotOwner)

	// 新しいオーナー（b）：できる。
	memWant(t, e.kick(t, b, x.id), "新しいオーナーのキック", http.StatusOK, "", "")
	if r := e.snap(t).Rows[x.id]; r.Status != "kicked" {
		t.Errorf("新しいオーナーのキックのあとの行 = %+v", r)
	}
	tok := e.mustInvite(t, b)
	if tok == "" {
		t.Errorf("新しいオーナーのリンクの文字が空")
	}
	if rec := call(t, e.h, http.MethodPost, e.convPath(e.pub, "delete"), nil, b.c, expectHeader(b.id)); rec.Code != http.StatusNoContent {
		t.Errorf("新しいオーナーのチャンネルの削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	// 新しいオーナーは、やめられない。
	memWant(t, e.leave(t, b), "新しいオーナーのやめる", http.StatusConflict, "owner_cannot_leave", memMsgOwnerLeave)

	// 前のオーナーは、やめられる。
	memWant(t, e.leave(t, a), "前のオーナーのやめる", http.StatusOK, "", "")
	if r := e.snap(t).Rows[a.id]; r.Status != "left" {
		t.Errorf("前のオーナーのやめたあとの行 = %+v", r)
	}
	for _, conv := range []int64{e.cid, e.priv} {
		if n := e.rows(t, conv, a.id); n != 0 {
			t.Errorf("前のオーナーがやめたあと、会話 %d に行が残っています", conv)
		}
	}
	// y は何も影響を受けない。
	if r := e.snap(t).Rows[y.id]; r.Status != "active" {
		t.Errorf("関係のない人の行 = %+v", r)
	}
	if s := e.snap(t); s.CreatedBy != a.id {
		t.Errorf("created_by = %d、ほしいのは %d のまま", s.CreatedBy, a.id)
	}
}

// --- members の知らせ（WebSocket。2.1・Q-84） ---

// memSettle は、いくつかの線で、それまでの操作の知らせ（ping 以外）を集める。線が閉じられていたら、最後に closed を入れる。
// 時間の窓で集めない（要件定義書の Q-275）：目印を全員の線に配り、各線で目印が届くまでに来たものを集める。
// 目印は Hub につながっている全員（メンバーでない人・やめた人・オーナーも）に届くので、「来ない」をどの立場でも確かめられる。
// 閉じた線を除き、どの線にも目印が届いたことを確かめる（届かなければ見切りで落とす）。
func memSettle(t *testing.T, clients []*rtClient) [][]rtEvent {
	t.Helper()
	out := make([][]rtEvent, len(clients))
	if len(clients) == 0 {
		return out
	}
	hub := clients[0].hub
	for i, c := range clients {
		if c.hub != hub {
			t.Fatalf("線 %d が、ほかの線と違う Hub につながっています（目印が届きません）", i)
		}
	}
	marker := rtBroadcastMarker(hub)
	for i, c := range clients {
		got, closed := c.untilMarker(t, marker, "線 "+itoa(int64(i)))
		out[i] = got
		if closed {
			out[i] = append(out[i], rtEvent{Type: "closed"})
		}
	}
	return out
}

// memWaitMembers は、その線に members の知らせ（ワークスペースの番号つき）が 1 つ届くまで待つ（ping・channels は読み飛ばす）。
func memWaitMembers(t *testing.T, c *rtClient, label string, wid int64) {
	t.Helper()
	until := rtGiveUp()
	for {
		ev, kind := c.poll(until)
		switch kind {
		case rtTimeout:
			t.Errorf("%s: members の知らせが届きません", label)
			return
		case rtClosed:
			t.Errorf("%s: 待っている間に線が閉じられました（%v）", label, c.err)
			return
		}
		switch ev.Type {
		case "members":
			if ev.WorkspaceID != wid {
				t.Errorf("%s: workspace_id = %d、ほしいのは %d", label, ev.WorkspaceID, wid)
			}
			return
		case "resync":
			t.Errorf("%s: members ではなく resync が届きました（相手を調べられなかったときの知らせ）", label)
			return
		}
	}
}

type memListener struct {
	name string
	c    *rtClient
}

// wantMembers は、want の線には members が 1 つずつ届き、そのあと目印までに、どの線にも余分な members・resync が届かない（none の線には 1 つも）ことを確かめる（memSettle）。
func wantMembers(t *testing.T, label string, wid int64, want []memListener, none []memListener) {
	t.Helper()
	for _, l := range want {
		memWaitMembers(t, l.c, label+"："+l.name, wid)
	}
	all := append(append([]memListener{}, want...), none...)
	clients := make([]*rtClient, len(all))
	for i, l := range all {
		clients[i] = l.c
	}
	for i, evs := range memSettle(t, clients) {
		for _, ev := range evs {
			switch ev.Type {
			case "members", "resync", "closed":
				t.Errorf("%s：%s に、余分な知らせ %+v が届きました", label, all[i].name, ev)
			}
		}
	}
}

// memCast は、知らせのテストの顔ぶれ（人ごとに、つないだ線）。
type memCast struct {
	e                memEnv
	owner            []memListener // オーナーのタブ 2 つ
	m1, m2           []memListener
	target           []memListener // 相手（キックされる・やめる・譲られる人）のタブ 2 つ
	third, leftOne   []memListener // ほかのワークスペースの人・このワークスペースをやめている人
	ownerP, m1P, m2P memP
	targetP          memP
}

func (e memEnv) newCast(t *testing.T) memCast {
	t.Helper()
	n := e.fresh(t)
	cast := memCast{e: n, ownerP: n.ownerP()}
	tabs := func(name string, p memP, count int) []memListener {
		var out []memListener
		for i := 0; i < count; i++ {
			out = append(out, memListener{name: name, c: n.connect(t, p.c, "")})
		}
		return out
	}
	cast.m1P = n.newPerson(t, "active")
	cast.m2P = n.newPerson(t, "active")
	cast.targetP = n.newPerson(t, "active")
	third := n.newPerson(t, "other")
	leftP := n.newPerson(t, "left")
	cast.owner = tabs("オーナー", cast.ownerP, 2)
	cast.m1 = tabs("m1", cast.m1P, 1)
	cast.m2 = tabs("m2", cast.m2P, 1)
	cast.target = tabs("相手", cast.targetP, 2)
	cast.third = tabs("ほかのワークスペースの人", third, 1)
	cast.leftOne = tabs("やめている人", leftP, 1)
	return cast
}

func memJoin(lists ...[]memListener) []memListener {
	var out []memListener
	for _, l := range lists {
		out = append(out, l...)
	}
	return out
}

// 知らせ：キックが成功したら（2 回押しの成功でも）、変わったあとの active の全員と、キックされた人のタブ全部に届く。第三者には届かない。
func TestMembersNotifyKick(t *testing.T) {
	cast := newMemEnv(t).newCast(t)
	e := cast.e
	want := memJoin(cast.owner, cast.m1, cast.m2, cast.target)
	none := memJoin(cast.third, cast.leftOne)

	memWant(t, e.kick(t, cast.ownerP, cast.targetP.id), "キック", http.StatusOK, "", "")
	wantMembers(t, "キック", e.wid, want, none)
	memWant(t, e.kick(t, cast.ownerP, cast.targetP.id), "キック（2 回押し）", http.StatusOK, "", "")
	wantMembers(t, "キックの 2 回押し", e.wid, want, none)
}

// 知らせ：やめるが成功したら（2 回押しの成功でも）、変わったあとの active の全員と、やめた人のタブ全部に届く。
func TestMembersNotifyLeave(t *testing.T) {
	cast := newMemEnv(t).newCast(t)
	e := cast.e
	want := memJoin(cast.owner, cast.m1, cast.m2, cast.target)
	none := memJoin(cast.third, cast.leftOne)

	memWant(t, e.leave(t, cast.targetP), "やめる", http.StatusOK, "", "")
	wantMembers(t, "やめる", e.wid, want, none)
	memWant(t, e.leave(t, cast.targetP), "やめる（2 回押し）", http.StatusOK, "", "")
	wantMembers(t, "やめるの 2 回押し", e.wid, want, none)
}

// 知らせ：譲るが成功したら（2 回押しの成功でも）、変わったあとの active の全員（前のオーナーも新しいオーナーも）に届く。
func TestMembersNotifyTransfer(t *testing.T) {
	cast := newMemEnv(t).newCast(t)
	e := cast.e
	want := memJoin(cast.owner, cast.m1, cast.m2, cast.target)
	none := memJoin(cast.third, cast.leftOne)

	memWant(t, e.transferTo(t, cast.ownerP, cast.targetP.id), "譲る", http.StatusOK, "", "")
	wantMembers(t, "譲る", e.wid, want, none)
	memWant(t, e.transferTo(t, cast.ownerP, cast.targetP.id), "譲る（2 回押し）", http.StatusOK, "", "")
	wantMembers(t, "譲るの 2 回押し", e.wid, want, none)
}

// 知らせ：断られたときは、誰にも届かない。
func TestMembersNotifyNoneWhenRejected(t *testing.T) {
	cast := newMemEnv(t).newCast(t)
	e := cast.e
	left := e.newPerson(t, "left")
	none := e.newPerson(t, "none")
	other := e.newPerson(t, "other")
	kicked := e.newPerson(t, "kicked")
	all := memJoin(cast.owner, cast.m1, cast.m2, cast.target, cast.third, cast.leftOne)

	rejected := map[string]*httptest.ResponseRecorder{
		"オーナーでない人のキック":     e.kick(t, cast.m1P, cast.m2P.id),
		"自分のキック":           e.kick(t, cast.ownerP, cast.ownerP.id),
		"やめている人のキック":       e.kick(t, cast.ownerP, left.id),
		"ほかのワークスペースの人のキック": e.kick(t, cast.ownerP, other.id),
		"行のない人のキック":        e.kick(t, cast.ownerP, none.id),
		"形の壊れた番号のキック":      e.kickRaw(t, cast.ownerP, "abc"),
		"オーナーのやめる":         e.leave(t, cast.ownerP),
		"キックされた人のやめる":      e.leave(t, kicked),
		"オーナーでない人が譲る":      e.transferTo(t, cast.m1P, cast.m2P.id),
		"メンバーでない人へ譲る":      e.transferTo(t, cast.ownerP, left.id),
		"壊れた本文で譲る":         e.transfer(t, cast.ownerP, "{壊れた"),
		"人が違うキック": call(t, e.h, http.MethodPost, e.base()+"/members/"+itoa(cast.m1P.id)+"/kick", nil, cast.ownerP.c,
			expectHeader(cast.m2P.id)),
	}
	for name, rec := range rejected {
		if rec.Code < 400 || rec.Code >= 500 {
			t.Errorf("%s: ステータス = %d、ほしいのは 4xx（%s）", name, rec.Code, rec.Body.String())
		}
	}
	wantMembers(t, "断られたあと", e.wid, nil, all)
}

// --- 同時（C-08。DB 設計書の「5. 同時に起きたときの決まり」） ---

// memRace は、いくつかの呼び出しを、同時に（そろえて）送り、全部が 10 秒以内に終わることを確かめて、返事を返す。
func memRace(t *testing.T, label string, fns ...func() *httptest.ResponseRecorder) []*httptest.ResponseRecorder {
	t.Helper()
	res := make([]*httptest.ResponseRecorder, len(fns))
	start := make(chan struct{})
	done := make(chan struct{})
	var wg sync.WaitGroup
	for i, f := range fns {
		wg.Add(1)
		go func(i int, f func() *httptest.ResponseRecorder) {
			defer wg.Done()
			<-start
			res[i] = f()
		}(i, f)
	}
	go func() {
		wg.Wait()
		close(done)
	}()
	close(start)
	select {
	case <-done:
	case <-testwait.After(): // 見切り（合否ではない。止まりつづけないためだけ）
		t.Fatalf("%s: 見切り（%v。合否ではない）まで終わりません（鍵の待ち合いで止まっている）", label, testwait.GiveUp)
	}
	for i, r := range res {
		if r.Code >= 500 {
			t.Errorf("%s: %d 番目の返事が %d（サーバーの失敗）: %s", label, i, r.Code, r.Body.String())
		}
	}
	return res
}

// キックと、相手の送信：どちらの順でも、メッセージが入ったのに断られた・断られたのに入った、にならない。
// 送信が 200（201）ならキックより前、キックが先なら送信は断られる。終わったあと、相手は kicked で、もう送れない。
func TestMembersRaceKickAndSend(t *testing.T) {
	base := newMemEnv(t)
	sendFirst, kickFirst := 0, 0
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		owner := e.ownerP()
		p := e.newPerson(t, "active")
		key := wsKey(t)
		res := memRace(t, "キックと送信", func() *httptest.ResponseRecorder {
			return e.kick(t, owner, p.id)
		}, func() *httptest.ResponseRecorder {
			return call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "同時の送信", "client_key": key}, p.c, expectHeader(p.id))
		})
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.cid, p.id)
		switch {
		case res[1].Code == http.StatusCreated:
			sendFirst++
			if n != 1 {
				t.Errorf("送信が 201 なのに、メッセージの行が %d 件", n)
			}
		case res[1].Code >= 400 && res[1].Code < 500:
			kickFirst++
			if n != 0 {
				t.Errorf("送信が %d で断られたのに、メッセージの行が %d 件入っています（キックのあとに入った）", res[1].Code, n)
			}
		default:
			t.Errorf("送信のステータス = %d（%s）、ほしいのは 201 か 4xx", res[1].Code, res[1].Body.String())
		}
		if r := e.snap(t).Rows[p.id]; r.Status != "kicked" {
			t.Errorf("終わったあとの行 = %+v、ほしいのは kicked", r)
		}
		for _, conv := range []int64{e.cid, e.pub, e.priv} {
			if c := e.rows(t, conv, p.id); c != 0 {
				t.Errorf("終わったあと、会話 %d に行が %d 件残っています", conv, c)
			}
		}
		memWantClientErr(t, e.send(t, p.c, e.cid, "終わったあとの送信"), "終わったあとの送信")
	}
	t.Logf("送信が先 = %d 回・キックが先 = %d 回", sendFirst, kickFirst)
}

// キックと、相手のプライベートチャンネルへの招待：終わったあと、kicked の人の conversation_members が残らない。
func TestMembersRaceKickAndInviteToPrivate(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		owner := e.ownerP()
		p := e.newPerson(t, "active")
		// p は pub・priv に入っていない状態にして、招待を同時に送る（priv から、まず抜けさせる）。
		wsExec(t, e.chnEnv, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.priv, p.id)
		res := memRace(t, "キックと招待", func() *httptest.ResponseRecorder {
			return e.kick(t, owner, p.id)
		}, func() *httptest.ResponseRecorder {
			return e.act(t, owner.c, e.priv, "members", map[string]any{"user_id": p.id})
		})
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		if res[1].Code != http.StatusOK {
			memWant(t, res[1], "招待", http.StatusConflict, "target_not_member", memMsgNotMember)
		}
		wantNoRowsAfterKick(t, e, p)
	}
}

// キックと、相手のパブリックチャンネルへの参加：終わったあと、kicked の人の conversation_members が残らない。
func TestMembersRaceKickAndJoinPublic(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		owner := e.ownerP()
		p := e.newPerson(t, "active")
		pub2 := e.mustCreate(t, "pub2", false).ID
		res := memRace(t, "キックと参加", func() *httptest.ResponseRecorder {
			return e.kick(t, owner, p.id)
		}, func() *httptest.ResponseRecorder {
			return e.act(t, p.c, pub2, "join", nil)
		})
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		if res[1].Code != http.StatusOK {
			memWantClientErr(t, res[1], "参加")
		}
		wantNoRowsAfterKick(t, e, p)
		if n := e.rows(t, pub2, p.id); n != 0 {
			t.Errorf("終わったあと、pub2 に行が %d 件残っています", n)
		}
	}
}

// wantNoRowsAfterKick は、kicked の人のチャンネルの行が、このワークスペースに 1 つもないことを確かめる。
func wantNoRowsAfterKick(t *testing.T, e memEnv, p memP) {
	t.Helper()
	if r := e.snap(t).Rows[p.id]; r.Status != "kicked" {
		t.Errorf("終わったあとの行 = %+v、ほしいのは kicked", r)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id WHERE c.workspace_id = $1 AND cm.user_id = $2 AND c.kind = 'channel'`, e.wid, p.id); n != 0 {
		t.Errorf("終わったあと、kicked の人のチャンネルの行が %d 件残っています", n)
	}
}

// 譲ると、相手のやめる：どちらか 1 つだけ成功し、終わったあと、owner_id の人は必ず active。
func TestMembersRaceTransferAndLeave(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		a := e.ownerP()
		b := e.newPerson(t, "active")
		res := memRace(t, "譲ると、相手のやめる", func() *httptest.ResponseRecorder {
			return e.transferTo(t, a, b.id)
		}, func() *httptest.ResponseRecorder {
			return e.leave(t, b)
		})
		switch {
		case res[0].Code == http.StatusOK:
			// 譲りが先：相手はオーナーなので、やめるは断られる。
			memWant(t, res[1], "やめる（譲りが先）", http.StatusConflict, "owner_cannot_leave", memMsgOwnerLeave)
		default:
			// やめるが先：譲りは、相手がもういないので断られる。
			memWant(t, res[1], "やめる（やめるが先）", http.StatusOK, "", "")
			memWant(t, res[0], "譲る（やめるが先）", http.StatusConflict, "target_not_member", memMsgNotMember)
		}
		wantOwnerActive(t, e)
	}
}

// 譲ると、相手のキック（前のオーナーが、譲る相手をキックする）：どちらか 1 つだけ成功し、owner_id の人は必ず active。
func TestMembersRaceTransferAndKickTarget(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		a := e.ownerP()
		b := e.newPerson(t, "active")
		res := memRace(t, "譲ると、相手のキック", func() *httptest.ResponseRecorder {
			return e.transferTo(t, a, b.id)
		}, func() *httptest.ResponseRecorder {
			return e.kick(t, a, b.id)
		})
		if res[0].Code == http.StatusOK {
			// 譲りが先：前のオーナーはもうキックできない。
			memWant(t, res[1], "キック（譲りが先）", http.StatusForbidden, "not_owner", memMsgNotOwner)
		} else {
			// キックが先：譲る相手がもういないので、譲りは断られる。
			memWant(t, res[1], "キック（キックが先）", http.StatusOK, "", "")
			memWant(t, res[0], "譲る（キックが先）", http.StatusConflict, "target_not_member", memMsgNotMember)
		}
		wantOwnerActive(t, e)
	}
}

// 譲ると、前のオーナーによる別の人のキック：譲りは必ず成功する。キックは、譲りが先なら断られ、キックが先なら成功する。
func TestMembersRaceTransferAndKickOther(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		a := e.ownerP()
		b := e.newPerson(t, "active")
		x := e.newPerson(t, "active")
		res := memRace(t, "譲ると、別の人のキック", func() *httptest.ResponseRecorder {
			return e.transferTo(t, a, b.id)
		}, func() *httptest.ResponseRecorder {
			return e.kick(t, a, x.id)
		})
		memWant(t, res[0], "譲る", http.StatusOK, "", "")
		st := e.snap(t).Rows[x.id].Status
		if res[1].Code == http.StatusOK {
			if st != "kicked" {
				t.Errorf("キックが 200 なのに、相手の status = %s", st)
			}
		} else {
			memWant(t, res[1], "キック（譲りが先）", http.StatusForbidden, "not_owner", memMsgNotOwner)
			if st != "active" {
				t.Errorf("キックが断られたのに、相手の status = %s", st)
			}
		}
		wantOwnerActive(t, e)
	}
}

// wantOwnerActive は、workspaces.owner_id の人が、いつも active であることを確かめる。
func wantOwnerActive(t *testing.T, e memEnv) {
	t.Helper()
	if n := wsCount(t, e.pool, `SELECT count(*) FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = w.owner_id AND m.status = 'active' WHERE w.id = $1`, e.wid); n != 1 {
		t.Errorf("owner_id の人が active ではありません（オーナーがいない・やめた・キックされたオーナー）")
	}
}

// 2 つのリクエストで、別々の 2 人を同時にキック：両方 200、2 人とも kicked。
func TestMembersRaceKickTwoPeople(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		owner := e.ownerP()
		p1 := e.newPerson(t, "active")
		p2 := e.newPerson(t, "active")
		res := memRace(t, "別々の 2 人のキック", func() *httptest.ResponseRecorder {
			return e.kick(t, owner, p1.id)
		}, func() *httptest.ResponseRecorder {
			return e.kick(t, owner, p2.id)
		})
		memWant(t, res[0], "1 人目のキック", http.StatusOK, "", "")
		memWant(t, res[1], "2 人目のキック", http.StatusOK, "", "")
		wantNoRowsAfterKick(t, e, p1)
		wantNoRowsAfterKick(t, e, p2)
	}
}

// 同じ人を同時に 2 回キック：両方 200、kicked_at は 1 つ（あとから届いたキックが、書き換えない）。
func TestMembersRaceKickSamePerson(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		owner := e.ownerP()
		p := e.newPerson(t, "active")
		res := memRace(t, "同じ人の 2 回のキック", func() *httptest.ResponseRecorder {
			return e.kick(t, owner, p.id)
		}, func() *httptest.ResponseRecorder {
			return e.kick(t, owner, p.id)
		})
		memWant(t, res[0], "1 回目のキック", http.StatusOK, "", "")
		memWant(t, res[1], "2 回目のキック", http.StatusOK, "", "")
		wantNoRowsAfterKick(t, e, p)
		first := e.snap(t)
		if first.Rows[p.id].KickedAt == "" {
			t.Fatalf("kicked_at が入っていません")
		}
		time.Sleep(10 * time.Millisecond)
		memWant(t, e.kick(t, owner, p.id), "3 回目のキック", http.StatusOK, "", "")
		e.wantEffect(t, "3 回目のあとの DB", first, e.snap(t), "", owner, p)
	}
}

// 同じ人が同時に 2 回やめる：両方 200、left は 1 つ（kicked_at は入らない）。
func TestMembersRaceLeaveTwice(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		p := e.newPerson(t, "active")
		res := memRace(t, "同時の 2 回のやめる", func() *httptest.ResponseRecorder {
			return e.leave(t, p)
		}, func() *httptest.ResponseRecorder {
			return e.leave(t, p)
		})
		memWant(t, res[0], "1 回目", http.StatusOK, "", "")
		memWant(t, res[1], "2 回目", http.StatusOK, "", "")
		if r := e.snap(t).Rows[p.id]; r.Status != "left" || r.KickedAt != "" {
			t.Errorf("終わったあとの行 = %+v、ほしいのは left・kicked_at なし", r)
		}
		if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id WHERE c.workspace_id = $1 AND cm.user_id = $2`, e.wid, p.id); n != 0 {
			t.Errorf("終わったあと、チャンネルの行が %d 件残っています", n)
		}
	}
}

// --- 合言葉（Q-90）：キック・やめる・譲るの押し直し ---

// memActionRows は、押した人の合言葉の記録の数。
func memActionRows(t *testing.T, e memEnv, user int64, key string) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM member_actions WHERE user_id = $1 AND client_key = $2`, user, key)
}

// memRejoin は、キックされた・やめた人が、あとで作ったリンクで入り直す（200）。
func (e memEnv) memRejoin(t *testing.T, p memP) {
	t.Helper()
	time.Sleep(20 * time.Millisecond) // リンクの日時が、キックの日時より確実にあとになるように
	if rec := e.join(t, p, e.mustInvite(t, e.ownerP())); rec.Code != http.StatusOK {
		t.Fatalf("入り直し = %d（%s）", rec.Code, rec.Body.String())
	}
}

// A1：キック K → 200。相手が入り直しても、同じ K のキックは、何も変えずに 200（知らせは送り直す）。
func TestMembersKeyKickReplayAfterRejoin(t *testing.T) {
	cast := newMemEnv(t).newCast(t)
	e := cast.e
	want := memJoin(cast.owner, cast.m1, cast.m2, cast.target)
	none := memJoin(cast.third, cast.leftOne)
	key := wsKey(t)

	memWant(t, e.kickKey(t, cast.ownerP, itoa(cast.targetP.id), key), "キック K", http.StatusOK, "", "")
	wantMembers(t, "キック K", e.wid, want, none)
	e.memRejoin(t, cast.targetP)
	memSettle(t, append(append([]*rtClient{}, listenerClients(want)...), listenerClients(none)...)) // 入り直しの知らせがあれば捨てる
	before := e.snap(t)
	if before.Rows[cast.targetP.id].Status != "active" {
		t.Fatalf("入り直したあとの行 = %+v、ほしいのは active", before.Rows[cast.targetP.id])
	}

	memWant(t, e.kickKey(t, cast.ownerP, itoa(cast.targetP.id), key), "キック K（2 回目）", http.StatusOK, "", "")
	e.wantEffect(t, "2 回目の DB", before, e.snap(t), "", cast.ownerP, cast.targetP)
	if rec := e.getWS(t, cast.targetP); rec.Code != http.StatusOK {
		t.Errorf("入り直した人のワークスペースの取得 = %d、ほしいのは 200（もう一度キックされている）", rec.Code)
	}
	wantMembers(t, "キック K（2 回目）", e.wid, want, none)
	if n := memActionRows(t, e, cast.ownerP.id, key); n != 1 {
		t.Errorf("合言葉の記録 = %d 行、ほしいのは 1", n)
	}
}

func listenerClients(ls []memListener) []*rtClient {
	out := make([]*rtClient, len(ls))
	for i, l := range ls {
		out[i] = l.c
	}
	return out
}

// A2：やめる K → 200。入り直しても、同じ K のやめるは、何も変えずに 200。
func TestMembersKeyLeaveReplayAfterRejoin(t *testing.T) {
	e := newMemEnv(t)
	p := e.newPerson(t, "active")
	key := wsKey(t)
	memWant(t, e.leaveKey(t, p, key), "やめる K", http.StatusOK, "", "")
	e.memRejoin(t, p)
	before := e.snap(t)
	if before.Rows[p.id].Status != "active" {
		t.Fatalf("入り直したあとの行 = %+v、ほしいのは active", before.Rows[p.id])
	}
	memWant(t, e.leaveKey(t, p, key), "やめる K（2 回目）", http.StatusOK, "", "")
	e.wantEffect(t, "2 回目の DB", before, e.snap(t), "", p, p)
	if rec := e.getWS(t, p); rec.Code != http.StatusOK {
		t.Errorf("入り直した人のワークスペースの取得 = %d、ほしいのは 200", rec.Code)
	}
	if n := memActionRows(t, e, p.id, key); n != 1 {
		t.Errorf("合言葉の記録 = %d 行、ほしいのは 1", n)
	}
}

// A3：A が B に譲る K → 200。B が A に譲り返しても、A の同じ K の譲るは、何も変えずに 200（オーナーは A のまま）。
func TestMembersKeyTransferReplayAfterBack(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	b := e.newPerson(t, "active")
	key := wsKey(t)
	memWant(t, e.transfer(t, a, map[string]any{"user_id": b.id, "client_key": key}), "譲る K", http.StatusOK, "", "")
	memWant(t, e.transferTo(t, b, a.id), "譲り返し", http.StatusOK, "", "")
	before := e.snap(t)
	if before.Owner != a.id {
		t.Fatalf("譲り返したあとの owner_id = %d、ほしいのは %d", before.Owner, a.id)
	}
	memWant(t, e.transfer(t, a, map[string]any{"user_id": b.id, "client_key": key}), "譲る K（2 回目）", http.StatusOK, "", "")
	e.wantEffect(t, "2 回目の DB", before, e.snap(t), "", a, b)
	if n := memActionRows(t, e, a.id, key); n != 1 {
		t.Errorf("合言葉の記録 = %d 行、ほしいのは 1", n)
	}
}

// A4：キック K のあと、オーナーを譲った（送った人はもうオーナーでない）。同じ K のキックは、済んでいる 200。
func TestMembersKeyKickReplayAfterLosingOwner(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	target := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	key := wsKey(t)
	memWant(t, e.kickKey(t, a, itoa(target.id), key), "キック K", http.StatusOK, "", "")
	memWant(t, e.transferTo(t, a, b.id), "譲る", http.StatusOK, "", "")
	before := e.snap(t)
	memWant(t, e.kickKey(t, a, itoa(target.id), key), "キック K（譲ったあと）", http.StatusOK, "", "")
	e.wantEffect(t, "2 回目の DB", before, e.snap(t), "", a, target)
	// 対照：新しい合言葉なら、もうオーナーでないので断られる。
	memWant(t, e.kick(t, a, b.id), "新しい合言葉のキック", http.StatusForbidden, "not_owner", memMsgNotOwner)
}

// A5：同じ K を、別の相手・別の種類・別のワークスペースに使うと、409 client_key_mismatch で、何も変わらない。
func TestMembersKeyMismatch(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	t1 := e.newPerson(t, "active")
	t2 := e.newPerson(t, "active")
	m := e.newPerson(t, "active")
	n := e.newPerson(t, "active")
	e2 := wsMustCreate(t, e.h, a.c, "別のワークスペース").Workspace.ID
	const msg = "操作を確かめられませんでした。画面を読み込み直してから、もう一度押してください。"

	// 別の操作の本体（呼び出しの形）。
	kickIn := func(p memP, ws int64, target int64, key string) *httptest.ResponseRecorder {
		return call(t, e.h, http.MethodPost, "/api/workspaces/"+itoa(ws)+"/members/"+itoa(target)+"/kick", map[string]string{"client_key": key}, p.c, expectHeader(p.id))
	}
	leaveIn := func(p memP, ws int64, key string) *httptest.ResponseRecorder {
		return call(t, e.h, http.MethodPost, "/api/workspaces/"+itoa(ws)+"/leave", map[string]string{"client_key": key}, p.c, expectHeader(p.id))
	}
	transferIn := func(p memP, ws int64, target int64, key string) *httptest.ResponseRecorder {
		return call(t, e.h, http.MethodPost, "/api/workspaces/"+itoa(ws)+"/owner", map[string]any{"user_id": target, "client_key": key}, p.c, expectHeader(p.id))
	}

	// K1 = a が t1 をキック。
	k1 := wsKey(t)
	memWant(t, kickIn(a, e.wid, t1.id, k1), "K1 のキック", http.StatusOK, "", "")
	// K2 = m がやめる。
	k2 := wsKey(t)
	memWant(t, leaveIn(m, e.wid, k2), "K2 のやめる", http.StatusOK, "", "")
	// K3 = a が n に譲る。
	k3 := wsKey(t)
	memWant(t, transferIn(a, e.wid, n.id, k3), "K3 の譲る", http.StatusOK, "", "")
	// ここから先、a はオーナーでない（n がオーナー）。合言葉の食い違いは、オーナーかどうかより先に見る。
	before := e.snap(t)

	type try struct {
		name string
		rec  *httptest.ResponseRecorder
	}
	tries := []try{
		{"K1 を別の相手のキックに", kickIn(a, e.wid, t2.id, k1)},
		{"K1 をやめるに", leaveIn(a, e.wid, k1)},
		{"K1 を譲るに", transferIn(a, e.wid, t2.id, k1)},
		{"K1 を別のワークスペースのキックに", kickIn(a, e2, t1.id, k1)},
		{"K2 を別の種類（キック）に", kickIn(m, e.wid, t2.id, k2)},
		{"K2 を譲るに", transferIn(m, e.wid, t2.id, k2)},
		{"K2 を別のワークスペースのやめるに", leaveIn(m, e2, k2)},
		{"K3 を別の相手への譲るに", transferIn(a, e.wid, t2.id, k3)},
		{"K3 をキックに", kickIn(a, e.wid, n.id, k3)},
		{"K3 をやめるに", leaveIn(a, e.wid, k3)},
		{"K3 を別のワークスペースの譲るに", transferIn(a, e2, n.id, k3)},
	}
	for _, tr := range tries {
		memWant(t, tr.rec, tr.name, http.StatusConflict, "client_key_mismatch", msg)
	}
	e.wantEffect(t, "食い違いのあとの DB", before, e.snap(t), "", a, t2)
	for _, k := range []struct {
		u   int64
		key string
	}{{a.id, k1}, {m.id, k2}, {a.id, k3}} {
		if c := memActionRows(t, e, k.u, k.key); c != 1 {
			t.Errorf("合言葉 %s の記録 = %d 行、ほしいのは 1（上書き・追加されていない）", k.key, c)
		}
	}
	// 別のワークスペース側にも、何も起きていない。
	if c := wsCount(t, e.pool, `SELECT count(*) FROM member_actions WHERE workspace_id = $1`, e2); c != 0 {
		t.Errorf("別のワークスペースに合言葉の記録が %d 行できています", c)
	}
}

// A6：合言葉がない・短い・長い・使えない文字 → 400 bad_request で、何も変わらない（3 つとも）。
func TestMembersKeyBad(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	p := e.newPerson(t, "active")
	q := e.newPerson(t, "active")
	bad := map[string]any{
		"空":     "",
		"15 文字": strings.Repeat("a", 15),
		"65 文字": strings.Repeat("a", 65),
		"空白":    strings.Repeat("a", 16) + " ",
		"記号":    strings.Repeat("a", 15) + "!",
		"日本語":   strings.Repeat("あ", 20),
		"数値":    12345,
		"null":  nil,
		"ピリオド":  strings.Repeat("a", 15) + ".",
	}
	before := e.snap(t)
	for name, key := range bad {
		kb := map[string]any{"client_key": key}
		memWant(t, call(t, e.h, http.MethodPost, e.base()+"/members/"+itoa(p.id)+"/kick", kb, a.c, expectHeader(a.id)), "キック："+name, http.StatusBadRequest, "bad_request", "")
		memWant(t, call(t, e.h, http.MethodPost, e.base()+"/leave", kb, q.c, expectHeader(q.id)), "やめる："+name, http.StatusBadRequest, "bad_request", "")
		tb := map[string]any{"user_id": p.id, "client_key": key}
		memWant(t, call(t, e.h, http.MethodPost, e.base()+"/owner", tb, a.c, expectHeader(a.id)), "譲る："+name, http.StatusBadRequest, "bad_request", "")
	}
	// キーがない・本文がない。
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/members/"+itoa(p.id)+"/kick", map[string]any{}, a.c, expectHeader(a.id)), "キック：キーなし", http.StatusBadRequest, "bad_request", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/members/"+itoa(p.id)+"/kick", nil, a.c, expectHeader(a.id)), "キック：本文なし", http.StatusBadRequest, "bad_request", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/leave", map[string]any{}, q.c, expectHeader(q.id)), "やめる：キーなし", http.StatusBadRequest, "bad_request", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/leave", nil, q.c, expectHeader(q.id)), "やめる：本文なし", http.StatusBadRequest, "bad_request", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/owner", map[string]any{"user_id": p.id}, a.c, expectHeader(a.id)), "譲る：キーなし", http.StatusBadRequest, "bad_request", "")
	e.wantEffect(t, "断ったあとの DB", before, e.snap(t), "", a, p)
	if c := wsCount(t, e.pool, `SELECT count(*) FROM member_actions WHERE workspace_id = $1`, e.wid); c != 0 {
		t.Errorf("断ったのに、合言葉の記録が %d 行できています", c)
	}
}

// A7：同じ K の 2 本が同時に届く → 両方 200、記録は 1 行（キック・やめる・譲るの 3 つとも）。
func TestMembersRaceSameKey(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		t.Run("kick", func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			p := e.newPerson(t, "active")
			key := wsKey(t)
			res := memRace(t, "同じ K のキック", func() *httptest.ResponseRecorder {
				return e.kickKey(t, a, itoa(p.id), key)
			}, func() *httptest.ResponseRecorder {
				return e.kickKey(t, a, itoa(p.id), key)
			})
			memWant(t, res[0], "1 本目", http.StatusOK, "", "")
			memWant(t, res[1], "2 本目", http.StatusOK, "", "")
			wantNoRowsAfterKick(t, e, p)
			if c := memActionRows(t, e, a.id, key); c != 1 {
				t.Errorf("記録 = %d 行、ほしいのは 1", c)
			}
		})
		t.Run("leave", func(t *testing.T) {
			e := base.fresh(t)
			p := e.newPerson(t, "active")
			key := wsKey(t)
			res := memRace(t, "同じ K のやめる", func() *httptest.ResponseRecorder {
				return e.leaveKey(t, p, key)
			}, func() *httptest.ResponseRecorder {
				return e.leaveKey(t, p, key)
			})
			memWant(t, res[0], "1 本目", http.StatusOK, "", "")
			memWant(t, res[1], "2 本目", http.StatusOK, "", "")
			if r := e.snap(t).Rows[p.id]; r.Status != "left" {
				t.Errorf("終わったあとの行 = %+v、ほしいのは left", r)
			}
			if c := memActionRows(t, e, p.id, key); c != 1 {
				t.Errorf("記録 = %d 行、ほしいのは 1", c)
			}
		})
		t.Run("transfer", func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			b := e.newPerson(t, "active")
			key := wsKey(t)
			body := map[string]any{"user_id": b.id, "client_key": key}
			res := memRace(t, "同じ K の譲る", func() *httptest.ResponseRecorder {
				return e.transfer(t, a, body)
			}, func() *httptest.ResponseRecorder {
				return e.transfer(t, a, body)
			})
			memWant(t, res[0], "1 本目", http.StatusOK, "", "")
			memWant(t, res[1], "2 本目", http.StatusOK, "", "")
			if s := e.snap(t); s.Owner != b.id {
				t.Errorf("owner_id = %d、ほしいのは %d", s.Owner, b.id)
			}
			if c := memActionRows(t, e, a.id, key); c != 1 {
				t.Errorf("記録 = %d 行、ほしいのは 1", c)
			}
		})
	}
}

// A8：別の人の同じ K は、別の記録（ぶつからない）。
func TestMembersKeyOtherPeopleSameKey(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	target := e.newPerson(t, "active")
	m1 := e.newPerson(t, "active")
	m2 := e.newPerson(t, "active")
	key := wsKey(t)
	memWant(t, e.kickKey(t, a, itoa(target.id), key), "a のキック K", http.StatusOK, "", "")
	memWant(t, e.leaveKey(t, m1, key), "m1 のやめる K", http.StatusOK, "", "")
	memWant(t, e.leaveKey(t, m2, key), "m2 のやめる K", http.StatusOK, "", "")
	if c := wsCount(t, e.pool, `SELECT count(*) FROM member_actions WHERE client_key = $1`, key); c != 3 {
		t.Errorf("同じ K の記録 = %d 行、ほしいのは 3（人ごとに別）", c)
	}
	s := e.snap(t)
	for name, p := range map[string]memP{"m1": m1, "m2": m2} {
		if s.Rows[p.id].Status != "left" {
			t.Errorf("%s の行 = %+v、ほしいのは left", name, s.Rows[p.id])
		}
	}
	if s.Rows[target.id].Status != "kicked" {
		t.Errorf("target の行 = %+v、ほしいのは kicked", s.Rows[target.id])
	}
}

// A9（再レビューの指摘）：同じ K の 1 本が、鍵を待っている間に先に確定した → 待っていた 1 本は、状態を見て書き換えたあと、
// 合言葉の記録を書けない（ON CONFLICT で 0 行）ので、確定せずに戻し、「済んでいる」（200）を返す。書き換えた分は残らない。
// A7 は同時に送るだけで、この枝を通るかは運まかせなので、順番を決めて必ず通す。
func TestMembersOrderedSameKeyCommittedWhileWaiting(t *testing.T) {
	memberRow := func(wid, uid int64) func(ctx context.Context, tx pgx.Tx) error {
		return func(ctx context.Context, tx pgx.Tx) error {
			var x string
			return tx.QueryRow(ctx,
				`SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR NO KEY UPDATE`,
				wid, uid).Scan(&x)
		}
	}
	record := func(e memEnv, user int64, key, action string, target int64) func(ctx context.Context, tx pgx.Tx) error {
		return func(ctx context.Context, tx pgx.Tx) error {
			_, err := tx.Exec(ctx,
				`INSERT INTO member_actions (user_id, client_key, workspace_id, action, target_id) VALUES ($1, $2, $3, $4, $5)`,
				user, key, e.wid, action, target)
			return err
		}
	}

	t.Run("kick", func(t *testing.T) {
		e := newMemEnv(t)
		a := e.ownerP()
		p := e.newPerson(t, "active")
		key := wsKey(t)
		// 先の 1 本は「キックして、相手はそのあと入り直した」。ここでは、相手を active のまま、記録だけを先に確定させる。
		res := memOrdered(t, "同じ K のキックが待っている間に、先の 1 本が確定", memberRow(e.wid, p.id),
			[]memStep{{"キック K", true, func() *httptest.ResponseRecorder { return e.kickKey(t, a, itoa(p.id), key) }}},
			record(e, a.id, key, "kick", p.id))
		memWant(t, res[0], "キック K", http.StatusOK, "", "")
		if r := e.snap(t).Rows[p.id]; r.Status != "active" {
			t.Errorf("相手の行 = %+v、ほしいのは active のまま（済んでいる押し直しは、何も変えない）", r)
		}
		if c := memActionRows(t, e, a.id, key); c != 1 {
			t.Errorf("記録 = %d 行、ほしいのは 1", c)
		}
	})

	t.Run("leave", func(t *testing.T) {
		e := newMemEnv(t)
		p := e.newPerson(t, "active")
		key := wsKey(t)
		res := memOrdered(t, "同じ K のやめるが待っている間に、先の 1 本が確定", memberRow(e.wid, p.id),
			[]memStep{{"やめる K", true, func() *httptest.ResponseRecorder { return e.leaveKey(t, p, key) }}},
			record(e, p.id, key, "leave", p.id))
		memWant(t, res[0], "やめる K", http.StatusOK, "", "")
		if r := e.snap(t).Rows[p.id]; r.Status != "active" {
			t.Errorf("自分の行 = %+v、ほしいのは active のまま", r)
		}
		if c := memActionRows(t, e, p.id, key); c != 1 {
			t.Errorf("記録 = %d 行、ほしいのは 1", c)
		}
	})

	t.Run("kick-mismatch", func(t *testing.T) {
		// 先に確定した同じ K が、別の相手のキックだった → 取り違えとして 409、書き換えた分は残らない。
		e := newMemEnv(t)
		a := e.ownerP()
		p := e.newPerson(t, "active")
		q := e.newPerson(t, "active")
		key := wsKey(t)
		res := memOrdered(t, "同じ K の別の相手が先に確定", memberRow(e.wid, p.id),
			[]memStep{{"キック K（p）", true, func() *httptest.ResponseRecorder { return e.kickKey(t, a, itoa(p.id), key) }}},
			record(e, a.id, key, "kick", q.id))
		memWant(t, res[0], "キック K（p）", http.StatusConflict, "client_key_mismatch", "")
		if r := e.snap(t).Rows[p.id]; r.Status != "active" {
			t.Errorf("p の行 = %+v、ほしいのは active のまま", r)
		}
	})
}

// --- 順番を決めた同時のテスト（C-08）---
//
// memRace は、同時に送るだけで、どちらが先に鍵を取るかは運まかせ（t.Logf で見るだけでは、重なりが 0 回でも通ってしまう）。
// ここでは、テストの DB に直接つないだまとまり（tx）で、決めた行に鍵をかけたまま、HTTP の呼び出しを 1 つずつ始め、
// 「その呼び出しの DB のつなぎが鍵を待っている」ことを pg_blocking_pids で確かめてから、tx を確定する。
// 待ちが見切り（testwait）まで見えなければ、テストを落とす（重なりが 0 回なら合格にしない）。
// 始めた順に鍵を通るのは、lockorder の決まり（待つ step は 2 つまで・鍵を持つ tx が書きかえるなら 1 つまで・
// 2 つ目は 1 つ目に止められている）を満たすときだけ。決まりとそのしくみの本体は internal/lockorder（L-85）。
// 外れた呼び出しは、memOrdered が理由つきで落とす。

// memLockPool は、待ちの確認に使う、テスト専用のつなぎ先の束（サーバーの束とは別。サーバー側のつなぎを食わないため）。
// 鍵を持つ tx は、lockorder.Open が、その tx だけの新しいつなぎで開く。
func memLockPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return newTestPool(t)
}

// memLockWaiters は、holderPid の tx がかけた鍵に、つながって待っているつなぎの数（待たないこと・待ちが 1 つ見えることを
// 確かめる所が使う。順には頼らない。順を決めて流すのは memOrdered と internal/lockorder）。
// DB 全体で数えると、同時に走るほかのパッケージのテストの鍵待ちを拾って揺れるため、pg_blocking_pids でたどれるものだけを数える。
func memLockWaiters(t *testing.T, pool *pgxpool.Pool, holderPid int) int {
	t.Helper()
	return wsCount(t, pool, `
		WITH RECURSIVE chain(pid) AS (
			SELECT a.pid FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))
			UNION
			SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
		) SELECT count(*) FROM chain`, holderPid)
}

// memStep は、順番を決めたい呼び出し 1 つ。waits が true なら、tx の鍵のせいで待つはずの呼び出し（待ちが見えるまで、次を始めない）。
// false なら、鍵に関係なく、すぐ終わるはずの呼び出し。
type memStep struct {
	name  string
	waits bool
	run   func() *httptest.ResponseRecorder
}

// memOrdered は、lock で tx に鍵をかけさせ、steps を上から順に始め、waits のものは待ちが見えてから次へ進み、
// beforeCommit（なくてもよい）で tx から書き込んでから確定し、全部の返事を、steps と同じ並びで返す。
// lockorder の決まりに外れたら、落とす（3 つ目の待つ step は始めない。書きかえたのに 2 つ待っていたら確定しない）。
func memOrdered(t *testing.T, label string, lock func(ctx context.Context, tx pgx.Tx) error, steps []memStep, beforeCommit func(ctx context.Context, tx pgx.Tx) error) []*httptest.ResponseRecorder {
	t.Helper()
	ctx := context.Background()
	pool := memLockPool(t)
	h, err := lockorder.Open(ctx, testdb.URL(t), pool)
	if err != nil {
		t.Fatal(err)
	}
	// 途中で落ちても、待っている呼び出しを解いて、テストが止まらないようにする。
	t.Cleanup(func() { h.Close(context.Background()) })

	res := make([]*httptest.ResponseRecorder, len(steps))
	chans := make([]chan *httptest.ResponseRecorder, len(steps))
	// fail は、鍵を持つ tx を戻して、始めた呼び出しが全部返るのを待ってから落とす。
	// 呼び出しは t を使うので、返る前に落とすと、テストが終わったあとに t を使って panic になる（L-85）。
	fail := func(format string, args ...any) {
		t.Helper()
		h.Close(ctx)
		var left []<-chan *httptest.ResponseRecorder
		for _, ch := range chans {
			if ch != nil {
				left = append(left, ch)
			}
		}
		lockorder.Drain(testwait.Context(t).Done(), left...) // 見切り（合否ではない）まで
		t.Fatalf(format, args...)
	}
	if err := lock(ctx, h.Tx); err != nil {
		fail("%s: 鍵をかけられません: %v", label, err)
	}

	for i, s := range steps {
		if s.waits {
			// 決まり (a)：3 つ目の待つ step は、始める前に断る。
			if err := h.CanStart(); err != nil {
				fail("%s: 「%s」: %v", label, s.name, err)
			}
		}
		ch := make(chan *httptest.ResponseRecorder, 1)
		chans[i] = ch
		go func(run func() *httptest.ResponseRecorder) { ch <- run() }(s.run)
		if s.waits {
			// 合否は時間で決めない（Q-268）。待ちが見えるまでくり返し見る。見切りは止まりつづけないためだけ。
			until := time.Now().Add(testwait.GiveUp)
			for {
				// 決まり (c)(d)：見えた待ちが、この step のつなぎ 1 つで、2 つ目なら 1 つ目に止められているか。
				seen, err := h.Seen(ctx)
				if err != nil {
					fail("%s: 「%s」: %v", label, s.name, err)
				}
				if seen {
					break
				}
				if time.Now().After(until) {
					fail("%s: 「%s」が鍵を待つのが見えないまま見切り（%v。合否ではない）に来ました（重なりが起きていない）", label, s.name, testwait.GiveUp)
				}
				// 呼び出しが先に終わった＝待たずに終わった（鍵を取っていない）。待ちが見えるのを待たず、すぐ落とす。
				select {
				case r := <-ch:
					chans[i] = nil
					fail("%s: 「%s」は鍵を待つはずなのに、待ちが見える前にもう返事が出ました（%d）", label, s.name, r.Code)
				default:
				}
				time.Sleep(10 * time.Millisecond)
			}
			select {
			case r := <-ch:
				chans[i] = nil
				fail("%s: 「%s」は鍵を待つはずなのに、もう返事が出ました（%d）", label, s.name, r.Code)
			default:
			}
			continue
		}
		select {
		case res[i] = <-ch:
			chans[i] = nil
		case <-testwait.After(): // 見切り（合否ではない）
			fail("%s: 「%s」は鍵に関係なく終わるはずなのに、見切り（%v。合否ではない）まで終わりません", label, s.name, testwait.GiveUp)
		}
	}
	if beforeCommit != nil {
		if err := beforeCommit(ctx, h.Tx); err != nil {
			fail("%s: tx の書き込みに失敗: %v", label, err)
		}
	}
	// 決まり (b)：書きかえたのに 2 つ待っていたら、確定しない。
	if err := h.Commit(ctx); err != nil {
		fail("%s: tx を確定できません: %v", label, err)
	}
	for i, ch := range chans {
		if ch == nil {
			continue
		}
		select {
		case res[i] = <-ch:
			chans[i] = nil
		case <-testwait.After(): // 見切り（合否ではない）
			// 残りの呼び出しも、返るのを待ってから落とす（fail）。
			fail("%s: 「%s」が、鍵を渡したあとも見切り（%v。合否ではない）まで終わりません", label, steps[i].name, testwait.GiveUp)
		}
		if res[i].Code >= 500 {
			t.Errorf("%s: 「%s」の返事が %d（サーバーの失敗）: %s", label, steps[i].name, res[i].Code, res[i].Body.String())
		}
	}
	return res
}

// memLockWorkspace・memLockConv は、tx で、その行に FOR NO KEY UPDATE の鍵をかける。
func memLockWorkspace(wid int64) func(ctx context.Context, tx pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var x int64
		return tx.QueryRow(ctx, `SELECT id FROM workspaces WHERE id = $1 FOR NO KEY UPDATE`, wid).Scan(&x)
	}
}

func memLockConv(conv int64) func(ctx context.Context, tx pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var x int64
		return tx.QueryRow(ctx, `SELECT id FROM conversations WHERE id = $1 FOR NO KEY UPDATE`, conv).Scan(&x)
	}
}

// B1（Q-07 の理由そのもの）：キックが workspaces の鍵を待っている間に、リンクが作られて先に確定する。
// キックの日時は、鍵を取ったあとの時刻なので、そのリンクは「キックより前」になり、キックされた人は、そのリンクで入れない。
func TestMembersOrderedKickWaitsWhileInviteCreated(t *testing.T) {
	e := newMemEnv(t)
	a := e.ownerP()
	p := e.newPerson(t, "active")
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		t.Fatal(err)
	}
	token := base64.RawURLEncoding.EncodeToString(buf) // 43 文字

	res := memOrdered(t, "キックとリンクの作成", memLockWorkspace(e.wid),
		[]memStep{{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, p.id) }}},
		func(ctx context.Context, tx pgx.Tx) error {
			// invite の作成（invite\service.go の INSERT と同じ形。created_at は clock_timestamp()）。
			_, err := tx.Exec(ctx,
				`INSERT INTO invites (workspace_id, token, created_by, created_at, expires_at, client_key)
				 VALUES ($1, $2, $3, clock_timestamp(), clock_timestamp() + interval '7 days', $4)`,
				e.wid, token, a.id, wsKey(t))
			return err
		})
	memWant(t, res[0], "キック", http.StatusOK, "", "")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites i JOIN workspace_members m ON m.workspace_id = i.workspace_id AND m.user_id = $2 WHERE i.token = $1 AND i.created_at < m.kicked_at`, token, p.id); n != 1 {
		t.Fatalf("リンクの作成日時がキックの日時より前になっていません（キックの日時が、鍵を待つ前の時刻になっている）")
	}
	memWant(t, e.join(t, p, token), "キックより前に確定したリンクで入る", http.StatusNotFound, "invite_unusable", ivMsgUnusable)
	wantNoRowsAfterKick(t, e, p)
}

// B2：キックとチャンネルの削除。tx で会話の行を持たせ、始める順で、どちらが先に鍵を取るかを決める。
// どちらの順でも、キックされた人は、どのチャンネルにも残らず、500 にならない。
func TestMembersOrderedKickAndChannelDelete(t *testing.T) {
	base := newMemEnv(t)
	for _, kind := range []string{"pub", "priv"} {
		for _, kickFirst := range []bool{true, false} {
			name := kind + "・削除が先"
			if kickFirst {
				name = kind + "・キックが先"
			}
			t.Run(name, func(t *testing.T) {
				e := base.fresh(t)
				a := e.ownerP()
				p := e.newPerson(t, "active") // 全員・pub・priv に入っている
				victim := e.pub
				if kind == "priv" {
					victim = e.priv
				}
				kick := memStep{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, p.id) }}
				del := memStep{"削除", true, func() *httptest.ResponseRecorder { return e.act(t, a.c, victim, "delete", nil) }}
				steps := []memStep{kick, del}
				if !kickFirst {
					steps = []memStep{del, kick}
				}
				res := memOrdered(t, name, memLockConv(victim), steps, nil)
				for i, s := range steps {
					if s.name == "キック" {
						memWant(t, res[i], "キック", http.StatusOK, "", "")
					} else {
						e.wantNoContent(t, res[i], "削除")
					}
				}
				wantNoRowsAfterKick(t, e, p)
				if n := e.rows(t, victim, p.id); n != 0 {
					t.Errorf("消したチャンネルに、キックされた人の行が %d 件あります", n)
				}
				if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NOT NULL`, victim); n != 1 {
					t.Errorf("チャンネルに削除の印がありません")
				}
			})
		}
	}
}

// B3：キックとチャンネルを作る。両方 workspaces の行の鍵を待ち、始める順で鍵を取る。
// どちらの順でも、作ったチャンネルに、キックされた人は入らず、参加もできない。
func TestMembersOrderedKickAndChannelCreate(t *testing.T) {
	base := newMemEnv(t)
	for _, kickFirst := range []bool{true, false} {
		name := "作るが先"
		if kickFirst {
			name = "キックが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			a := e.ownerP()
			p := e.newPerson(t, "active")
			kick := memStep{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, p.id) }}
			create := memStep{"作る", true, func() *httptest.ResponseRecorder { return e.create(t, a.c, "ordered", "", false, wsKey(t)) }}
			steps := []memStep{kick, create}
			if !kickFirst {
				steps = []memStep{create, kick}
			}
			res := memOrdered(t, name, memLockWorkspace(e.wid), steps, nil)
			var chID int64
			for i, s := range steps {
				if s.name == "キック" {
					memWant(t, res[i], "キック", http.StatusOK, "", "")
					continue
				}
				if res[i].Code != http.StatusCreated {
					t.Fatalf("作る = %d（%s）", res[i].Code, res[i].Body.String())
				}
				var b chnCreateBody
				if err := json.Unmarshal(res[i].Body.Bytes(), &b); err != nil {
					t.Fatal(err)
				}
				chID = b.Conversation.ID
			}
			wantNoRowsAfterKick(t, e, p)
			if n := e.rows(t, chID, p.id); n != 0 {
				t.Errorf("作ったチャンネルに、キックされた人の行が %d 件あります", n)
			}
			memWantClientErr(t, e.act(t, p.c, chID, "join", nil), "キックされた人の参加")
			if n := e.rows(t, chID, p.id); n != 0 {
				t.Errorf("参加を断られたのに、行が %d 件できています", n)
			}
		})
	}
}

// B4：キックと、キックされる人が、キックより前のリンクで入り直そうとする。
//   - 参加が先：もう入っている（already_member）。そのあとキックが効いて、kicked になる。
//   - キックが先：キックが行の鍵を持っている間に参加が待ち、キックが確定したあとは、リンクが使えない。
func TestMembersOrderedKickAndRejoin(t *testing.T) {
	base := newMemEnv(t)
	t.Run("参加が先", func(t *testing.T) {
		e := base.fresh(t)
		a := e.ownerP()
		oldLink := e.mustInvite(t, a)
		p := e.newPerson(t, "active")
		res := memOrdered(t, "参加が先", memLockWorkspace(e.wid), []memStep{
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, p.id) }},
			{"参加", false, func() *httptest.ResponseRecorder { return e.join(t, p, oldLink) }},
		}, nil)
		var jb struct {
			AlreadyMember bool `json:"already_member"`
		}
		if res[1].Code != http.StatusOK || json.Unmarshal(res[1].Body.Bytes(), &jb) != nil || !jb.AlreadyMember {
			t.Errorf("参加（先）= %d（%s）、ほしいのは 200 の already_member", res[1].Code, res[1].Body.String())
		}
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		wantNoRowsAfterKick(t, e, p)
	})
	t.Run("キックが先", func(t *testing.T) {
		e := base.fresh(t)
		a := e.ownerP()
		oldLink := e.mustInvite(t, a)
		p := e.newPerson(t, "active") // pub にも入っているので、キックはそこで会話の行の鍵を待つ
		res := memOrdered(t, "キックが先", memLockConv(e.pub), []memStep{
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, p.id) }},
			{"参加", true, func() *httptest.ResponseRecorder { return e.join(t, p, oldLink) }},
		}, nil)
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		memWant(t, res[1], "参加（キックのあと）", http.StatusNotFound, "invite_unusable", ivMsgUnusable)
		wantNoRowsAfterKick(t, e, p)
	})
}

// B5：キックと、相手の送信（TestMembersRaceKickAndSend の、順番を決めた版）。
//   - 送信が先：201 でメッセージが入る。そのあとキックが効く。
//   - キックが先：キックが相手の行の鍵を持って会話の行を待つ間に、送信が待つ。キック確定のあと、送信は断られ、メッセージは入らない。
func TestMembersOrderedKickAndSend(t *testing.T) {
	base := newMemEnv(t)
	t.Run("送信が先", func(t *testing.T) {
		e := base.fresh(t)
		a := e.ownerP()
		p := e.newPerson(t, "active")
		res := memOrdered(t, "送信が先", memLockWorkspace(e.wid), []memStep{
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, p.id) }},
			{"送信", false, func() *httptest.ResponseRecorder { return memSend(t, e, p, wsKey(t)) }},
		}, nil)
		if res[1].Code != http.StatusCreated {
			t.Errorf("送信（先）= %d（%s）、ほしいのは 201", res[1].Code, res[1].Body.String())
		}
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.cid, p.id); n != 1 {
			t.Errorf("メッセージ = %d 件、ほしいのは 1", n)
		}
		wantNoRowsAfterKick(t, e, p)
	})
	t.Run("キックが先", func(t *testing.T) {
		e := base.fresh(t)
		a := e.ownerP()
		p := e.newPerson(t, "active")
		res := memOrdered(t, "キックが先", memLockConv(e.cid), []memStep{
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, a, p.id) }},
			{"送信", true, func() *httptest.ResponseRecorder { return memSend(t, e, p, wsKey(t)) }},
		}, nil)
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		memWantClientErr(t, res[1], "送信（キックのあと）")
		if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.cid, p.id); n != 0 {
			t.Errorf("キックのあとなのに、メッセージが %d 件入っています", n)
		}
		wantNoRowsAfterKick(t, e, p)
	})
}

func memSend(t *testing.T, e memEnv, p memP, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "順番を決めた送信", "client_key": key}, p.c, expectHeader(p.id))
}
