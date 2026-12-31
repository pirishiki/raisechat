package workspace

// ワークスペースを開く読み（Service.Get）の振る舞いのテスト（L-88・Q-593）。
//
// 根拠は設計書だけ：DB 設計書の「5.4」（場面 P1〜P21・不変条件 N1〜N5・「見る人の状態 × 重なる出来事」の表）と、
// 機能定義書の F-12・F-22・F-23・F-32。Get の中の SQL には合わせていない（DB との往復の形を作り替えても、
// そのまま通るようにするため。答えだけを見る）。
//
// このファイルで足す名前は、ほかと重ならないよう open／TestOpen で始める。

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/profile"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 見る人の状態（表の列）。
const (
	openColMember = iota
	openColOwner
	openColLeft
	openColKicked
	openColNever
	openCols
)

var openColNames = [openCols]string{"メンバー", "オーナー", "やめた人", "キックされた人", "入ったことがない人"}

// openW は、表と場面のテストの舞台。
//
// チャンネル（名前の順）：general・aa-pubin（パブリック。見る人が入っている）・bb-pubout（パブリック。入っていない）・
// cc-privin（プライベート。入っている）・dd-privout（プライベート。入っていない）。
// DM：carol が始めた空の DM（見る人の一覧には出ない）→ 見る人と alice の DM（発言 1 つ）→ 見る人が始めた bob との空の DM、
// の順に作る。alice と bob の DM は、ほかの 2 人の DM。
type openW struct {
	dmw
	ch   *channel.Service
	prof *profile.Service

	col    int
	viewer int64

	alice, bob, carol, dave, eve int64

	pubIn, pubOut, privIn, privOut int64
	dmAlice, dmBob, dmCarol, dmAB  int64
	msgMine, msgAB                 message.Sent
}

// openNewW は、見る人の状態が col の舞台を作る。
func openNewW(t *testing.T, col int) *openW {
	t.Helper()
	w := &openW{dmw: newDMW(t), col: col}
	w.ch = channel.NewService(w.pool)
	w.prof = profile.NewService(w.pool, storage.NewMemory())
	w.alice = w.member(t, "alice")
	w.bob = w.member(t, "bob")
	w.carol = w.member(t, "carol")
	w.dave = w.member(t, "dave")
	w.eve = w.member(t, "eve")
	switch col {
	case openColOwner:
		w.viewer = w.owner
	case openColNever:
		w.viewer = w.named(t, "nv", "vvv")
	default:
		w.viewer = w.member(t, "vvv")
	}
	joins := col == openColMember || col == openColLeft || col == openColKicked

	// オーナーは、bb-pubout と dd-privout からは抜けておく（オーナーが見る人のとき「入っていない」になるように）。
	w.pubIn = w.openCreate(t, w.owner, "aa-pubin", "入っている公開", false)
	w.pubOut = w.openCreate(t, w.owner, "bb-pubout", "入っていない公開", false)
	w.privIn = w.openCreate(t, w.owner, "cc-privin", "入っている非公開", true)
	w.privOut = w.openCreate(t, w.owner, "dd-privout", "", true)
	w.openJoin(t, w.alice, w.pubIn)
	w.openJoin(t, w.alice, w.pubOut)
	w.openInvite(t, w.owner, w.privIn, w.alice)
	w.openInvite(t, w.owner, w.privOut, w.alice)
	w.openChLeave(t, w.owner, w.pubOut)
	w.openChLeave(t, w.owner, w.privOut)
	if joins {
		w.openJoin(t, w.viewer, w.pubIn)
		w.openInvite(t, w.owner, w.privIn, w.viewer)
	}

	if col != openColNever {
		w.dmCarol = w.startDM(t, w.carol, w.viewer)
		w.dmAlice = w.startDM(t, w.viewer, w.alice)
		w.msgMine = w.send(t, w.dmAlice, w.viewer, "わたしの発言")
		w.dmBob = w.startDM(t, w.viewer, w.bob)
	}
	w.dmAB = w.startDM(t, w.alice, w.bob)
	w.msgAB = w.send(t, w.dmAB, w.alice, "2 人だけの話")

	switch col {
	case openColLeft:
		w.leave(t, w.viewer)
	case openColKicked:
		w.kick(t, w.viewer)
	}
	return w
}

func (w *openW) openCreate(t *testing.T, by int64, name, desc string, private bool) int64 {
	t.Helper()
	c, err := w.ch.Create(context.Background(), by, w.wid, name, desc, private, newKey(t))
	if err != nil {
		t.Fatalf("チャンネル %q を作れません: %v", name, err)
	}
	return c.Channel.ID
}

func (w *openW) openJoin(t *testing.T, uid, conv int64) {
	t.Helper()
	if _, err := w.ch.Join(context.Background(), uid, w.wid, conv); err != nil {
		t.Fatalf("参加できません: %v", err)
	}
}

func (w *openW) openInvite(t *testing.T, by, conv, target int64) {
	t.Helper()
	if _, err := w.ch.Invite(context.Background(), by, w.wid, conv, target); err != nil {
		t.Fatalf("招待できません: %v", err)
	}
}

func (w *openW) openChLeave(t *testing.T, uid, conv int64) {
	t.Helper()
	left, err := w.ch.Leave(context.Background(), uid, w.wid, conv)
	if err != nil || !left {
		t.Fatalf("抜けられません: left=%v err=%v", left, err)
	}
}

func (w *openW) openDelete(t *testing.T, conv int64) {
	t.Helper()
	if _, err := w.ch.Delete(context.Background(), w.owner, w.wid, conv); err != nil {
		t.Fatalf("削除できません: %v", err)
	}
}

func (w *openW) openTransfer(t *testing.T, from, to int64) {
	t.Helper()
	if _, err := w.svc.TransferOwner(context.Background(), from, w.wid, to, newKey(t)); err != nil {
		t.Fatalf("譲れません: %v", err)
	}
}

// openLink は、招待リンクを作って uid が使い、そのリンクは無効にする（使えるリンクの上限に当たらないように）。
func (w *openW) openLink(t *testing.T, uid int64) (alreadyMember bool) {
	t.Helper()
	ctx := context.Background()
	c, err := w.inv.CreateAfter(ctx, w.openOwnerNow(t), w.wid, newKey(t), another)
	if err != nil {
		t.Fatalf("リンクを作れません: %v", err)
	}
	j, err := w.inv.Join(ctx, uid, c.Invite.Token)
	if err != nil {
		t.Fatalf("入れません: %v", err)
	}
	if err := w.inv.Revoke(ctx, w.openOwnerNow(t), w.wid, c.Invite.ID); err != nil {
		t.Fatalf("リンクを無効にできません: %v", err)
	}
	return j.AlreadyMember
}

// openOwnerNow は、今のオーナー（譲ったあとは変わる）。
func (w *openW) openOwnerNow(t *testing.T) int64 {
	t.Helper()
	var id int64
	if err := w.pool.QueryRow(context.Background(), `SELECT owner_id FROM workspaces WHERE id = $1`, w.wid).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// openLogin は、その人のユーザー ID（文字の方）。
func (w *openW) openLogin(t *testing.T, uid int64) string {
	t.Helper()
	var s string
	if err := w.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, uid).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

func (w *openW) openPartner(t *testing.T, conv, uid int64, display string, active bool) DM {
	t.Helper()
	return DM{ID: conv, Partner: DMPartner{ID: uid, LoginID: w.openLogin(t, uid), DisplayName: display, Active: active}}
}

// openWant は、舞台を作った直後の、見る人への答えを、設計書の決まり（P1・P2・F-12・F-22・F-23・Q-59）から組み立てる。
func (w *openW) openWant(t *testing.T) (Detail, error) {
	t.Helper()
	switch w.col {
	case openColLeft:
		return Detail{}, ErrLeft
	case openColKicked:
		return Detail{}, ErrKicked
	case openColNever:
		return Detail{}, ErrNotFound
	}
	owner := w.col == openColOwner
	members := 7 // オーナー・alice・bob・carol・dave・eve・vvv
	pubIn, privIn := 3, 3
	if owner {
		members, pubIn, privIn = 6, 2, 2
	}
	d := Detail{
		Workspace: Workspace{ID: w.wid, Name: "DM のテスト"},
		IsOwner:   owner,
		Conversations: []Conversation{
			{ID: w.general, Kind: "channel", Name: "general", IsGeneral: true, Joined: true, MemberCount: members},
			{ID: w.pubIn, Kind: "channel", Name: "aa-pubin", Description: "入っている公開", Joined: true, MemberCount: pubIn},
			{ID: w.pubOut, Kind: "channel", Name: "bb-pubout", Description: "入っていない公開", MemberCount: 1},
			{ID: w.privIn, Kind: "channel", Name: "cc-privin", Description: "入っている非公開", IsPrivate: true, Joined: true, MemberCount: privIn},
		},
		DMs: []DM{
			w.openPartner(t, w.dmBob, w.bob, "bob", true),
			w.openPartner(t, w.dmAlice, w.alice, "alice", true),
		},
	}
	if owner {
		d.Conversations = append(d.Conversations, w.openPrivOut())
		d.ChannelCount = 5
	}
	return d, nil
}

// openPrivOut は、入っていないプライベートチャンネルの、オーナーから見た形。
func (w *openW) openPrivOut() Conversation {
	return Conversation{ID: w.privOut, Kind: "channel", Name: "dd-privout", IsPrivate: true, MemberCount: 1}
}

// openRejoined は、やめた・キックされた見る人が入り直したあとの答え（F-32「全員のチャンネルだけに入った状態から」、DM は前の続き）。
func (w *openW) openRejoined(t *testing.T) Detail {
	t.Helper()
	return Detail{
		Workspace: Workspace{ID: w.wid, Name: "DM のテスト"},
		Conversations: []Conversation{
			{ID: w.general, Kind: "channel", Name: "general", IsGeneral: true, Joined: true, MemberCount: 7},
			{ID: w.pubIn, Kind: "channel", Name: "aa-pubin", Description: "入っている公開", MemberCount: 2},
			{ID: w.pubOut, Kind: "channel", Name: "bb-pubout", Description: "入っていない公開", MemberCount: 1},
		},
		DMs: []DM{
			w.openPartner(t, w.dmBob, w.bob, "bob", true),
			w.openPartner(t, w.dmAlice, w.alice, "alice", true),
		},
	}
}

// --- 答えの比べと書きかえ ---

// openNorm は、空の並びの nil と長さ 0 の違いをそろえる（期待の値と比べるときだけ使う）。
func openNorm(d Detail) Detail {
	if len(d.Conversations) == 0 {
		d.Conversations = nil
	}
	if len(d.DMs) == 0 {
		d.DMs = nil
	}
	return d
}

func openShow(d Detail) string {
	var b strings.Builder
	fmt.Fprintf(&b, "WS=%+v IsOwner=%v ChannelCount=%d", d.Workspace, d.IsOwner, d.ChannelCount)
	for _, c := range d.Conversations {
		fmt.Fprintf(&b, "\n  ch %+v", c)
	}
	for _, m := range d.DMs {
		fmt.Fprintf(&b, "\n  dm %+v", m)
	}
	return b.String()
}

// openCheck は、uid への答えが、期待（want か wantErr）のとおりかを確かめる。
func (w *openW) openCheck(t *testing.T, label string, uid int64, want Detail, wantErr error) {
	t.Helper()
	got, err := w.svc.Get(context.Background(), uid, w.wid)
	if wantErr != nil {
		if !errors.Is(err, wantErr) {
			t.Errorf("%s: エラー = %v、ほしいのは %v", label, err, wantErr)
		}
		// N2：断るときは、何も返さない。
		if !reflect.DeepEqual(got, Detail{}) {
			t.Errorf("%s: 断ったのに中身があります：%s", label, openShow(got))
		}
		return
	}
	if err != nil {
		t.Errorf("%s: エラー %v", label, err)
		return
	}
	if !reflect.DeepEqual(openNorm(got), openNorm(want)) {
		t.Errorf("%s: 答えがちがいます\n得た：%s\nほしい：%s", label, openShow(got), openShow(want))
	}
}

// openSame は、「変わらない」「起きない」マスの形：出来事の前が期待のとおりで、後の答え全体が前と同じ。
func (w *openW) openSame(t *testing.T, event func()) {
	t.Helper()
	want, wantErr := w.openWant(t)
	w.openCheck(t, "前", w.viewer, want, wantErr)
	before, beforeErr := w.svc.Get(context.Background(), w.viewer, w.wid)
	event()
	after, afterErr := w.svc.Get(context.Background(), w.viewer, w.wid)
	if !reflect.DeepEqual(before, after) {
		t.Errorf("答えが変わりました\n前：%s\n後：%s", openShow(before), openShow(after))
	}
	if wantErr != nil {
		if !errors.Is(afterErr, wantErr) || !errors.Is(beforeErr, wantErr) {
			t.Errorf("エラー 前 = %v・後 = %v、ほしいのはどちらも %v", beforeErr, afterErr, wantErr)
		}
		if !reflect.DeepEqual(after, Detail{}) {
			t.Errorf("断ったのに中身があります：%s", openShow(after))
		}
	} else if beforeErr != nil || afterErr != nil {
		t.Errorf("エラー 前 = %v・後 = %v", beforeErr, afterErr)
	}
}

// openStart は、「変わる」マスの始め：前の答えを確かめて、期待の値を返す。以後は、期待を書きかえながら openNow で確かめる。
func (w *openW) openStart(t *testing.T) Detail {
	t.Helper()
	want, wantErr := w.openWant(t)
	w.openCheck(t, "前", w.viewer, want, wantErr)
	return want
}

func (w *openW) openNow(t *testing.T, label string, want Detail) {
	t.Helper()
	w.openCheck(t, label, w.viewer, want, nil)
}

// openConv は、期待の中の、その番号のチャンネル。
func openConv(t *testing.T, d *Detail, id int64) *Conversation {
	t.Helper()
	for i := range d.Conversations {
		if d.Conversations[i].ID == id {
			return &d.Conversations[i]
		}
	}
	t.Fatalf("テストの期待にないチャンネル %d", id)
	return nil
}

func openRemove(t *testing.T, d *Detail, id int64) {
	t.Helper()
	openConv(t, d, id)
	d.Conversations = slices.DeleteFunc(d.Conversations, func(c Conversation) bool { return c.ID == id })
}

// openInsert は、N5 の順（全員のチャンネル → 名前）に足す。このテストで足す名前は、小文字の英字と - だけ。
func openInsert(d *Detail, c Conversation) {
	d.Conversations = append(d.Conversations, c)
	sort.SliceStable(d.Conversations, func(i, j int) bool {
		a, b := d.Conversations[i], d.Conversations[j]
		if a.IsGeneral != b.IsGeneral {
			return a.IsGeneral
		}
		return a.Name < b.Name
	})
}

// openTopDM は、その DM を先頭へ動かす（なければ先頭に足す）。
func openTopDM(d *Detail, dm DM) {
	d.DMs = slices.DeleteFunc(d.DMs, func(x DM) bool { return x.ID == dm.ID })
	d.DMs = append([]DM{dm}, d.DMs...)
}

func openDMOf(t *testing.T, d *Detail, id int64) *DM {
	t.Helper()
	for i := range d.DMs {
		if d.DMs[i].ID == id {
			return &d.DMs[i]
		}
	}
	t.Fatalf("テストの期待にない DM %d", id)
	return nil
}

func openWantErr(t *testing.T, label string, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Errorf("%s: エラー = %v、ほしいのは %v", label, err, want)
	}
}

func openMust(t *testing.T, label string, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", label, err)
	}
}

// openSaveProfile は、今の版を付けて保存する。
func (w *openW) openSaveProfile(t *testing.T, uid int64, in profile.UpdateInput) (profile.Updated, error) {
	t.Helper()
	now, err := w.prof.Get(context.Background(), uid)
	openMust(t, "プロフィールを読む", err)
	in.BaseVersion = now.Version
	return w.prof.Update(context.Background(), uid, in)
}

// openUpdateProfile は、表示名と状態を変える（本物の保存）。
func (w *openW) openUpdateProfile(t *testing.T, uid int64, name, status string) {
	t.Helper()
	emoji := "😀"
	_, err := w.openSaveProfile(t, uid, profile.UpdateInput{DisplayName: &name, StatusEmoji: &emoji, StatusText: &status})
	openMust(t, "プロフィールの保存", err)
}

// openSetAvatar は、アバターを付ける（本物のアップロードと保存）。
func (w *openW) openSetAvatar(t *testing.T, uid int64) {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	img.Set(1, 1, color.RGBA{R: 255, A: 255})
	var buf bytes.Buffer
	openMust(t, "画像を作る", png.Encode(&buf, img))
	up, err := w.prof.Upload(context.Background(), uid, &buf)
	openMust(t, "アバターのアップロード", err)
	_, err = w.openSaveProfile(t, uid, profile.UpdateInput{Avatar: &profile.AvatarChange{UploadID: up.ID}})
	openMust(t, "アバターの保存", err)
}

// --- 表（見る人の状態 × 重なる出来事） ---

type openRow struct {
	event string
	cells [openCols]func(t *testing.T, w *openW)
}

func openRows() []openRow {
	ctx := context.Background()

	// --- 1. 自分がキックされる ---
	kickSelf := openRow{event: "自分がキックされる", cells: [openCols]func(*testing.T, *openW){
		openColMember: func(t *testing.T, w *openW) {
			w.openStart(t)
			w.kick(t, w.viewer)
			w.openCheck(t, "後", w.viewer, Detail{}, ErrKicked)
		},
		openColOwner: func(t *testing.T, w *openW) {
			// 起きない：オーナーはキックできない。自分で自分を、ほかのメンバーがオーナーを、のどちらも断られる。
			w.openSame(t, func() {
				_, err := w.svc.Kick(ctx, w.owner, w.wid, w.owner, newKey(t))
				openWantErr(t, "自分をキック", err, ErrCannotKickSelf)
				_, err = w.svc.Kick(ctx, w.alice, w.wid, w.owner, newKey(t))
				openWantErr(t, "メンバーがオーナーをキック", err, ErrNotOwner)
			})
		},
		openColLeft: func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.Kick(ctx, w.owner, w.wid, w.viewer, newKey(t))
				openWantErr(t, "やめた人をキック", err, ErrTargetNotMember)
			})
		},
		openColKicked: func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				got, err := w.svc.Kick(ctx, w.owner, w.wid, w.viewer, newKey(t))
				openMust(t, "もう一度キック", err)
				if !got.Replayed {
					t.Errorf("もう済んだキックが Replayed ではありません")
				}
			})
		},
		openColNever: func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.Kick(ctx, w.owner, w.wid, w.viewer, newKey(t))
				openWantErr(t, "入ったことがない人をキック", err, ErrTargetNotMember)
			})
		},
	}}

	// --- 2. 自分がやめる ---
	leaveSelf := openRow{event: "自分がやめる", cells: [openCols]func(*testing.T, *openW){
		openColMember: func(t *testing.T, w *openW) {
			w.openStart(t)
			w.leave(t, w.viewer)
			w.openCheck(t, "後", w.viewer, Detail{}, ErrLeft)
		},
		openColOwner: func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.Leave(ctx, w.viewer, w.wid, newKey(t))
				openWantErr(t, "オーナーがやめる", err, ErrOwnerCannotLeave)
			})
		},
		openColLeft: func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				got, err := w.svc.Leave(ctx, w.viewer, w.wid, newKey(t))
				openMust(t, "もう一度やめる", err)
				if !got.Replayed {
					t.Errorf("もうやめたあとの「やめる」が Replayed ではありません")
				}
			})
		},
		openColKicked: func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.Leave(ctx, w.viewer, w.wid, newKey(t))
				openWantErr(t, "キックされた人がやめる", err, ErrKicked)
			})
		},
		openColNever: func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.Leave(ctx, w.viewer, w.wid, newKey(t))
				openWantErr(t, "入ったことがない人がやめる", err, ErrNotFound)
			})
		},
	}}

	// --- 3. 自分が入る・入り直す ---
	already := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			if !w.openLink(t, w.viewer) {
				t.Errorf("入っている人の参加が AlreadyMember ではありません")
			}
		})
	}
	rejoin := func(t *testing.T, w *openW) {
		// P7。キックのときは、キックのあとに作ったリンクで入る。
		w.openStart(t)
		if w.openLink(t, w.viewer) {
			t.Errorf("入り直しが AlreadyMember になりました")
		}
		w.openNow(t, "後", w.openRejoined(t))
	}
	join := openRow{event: "自分が入る・入り直す", cells: [openCols]func(*testing.T, *openW){
		openColMember: already,
		openColOwner:  already,
		openColLeft:   rejoin,
		openColKicked: rejoin,
		openColNever: func(t *testing.T, w *openW) {
			// P1。
			w.openStart(t)
			w.openLink(t, w.viewer)
			w.openNow(t, "後", Detail{
				Workspace: Workspace{ID: w.wid, Name: "DM のテスト"},
				Conversations: []Conversation{
					{ID: w.general, Kind: "channel", Name: "general", IsGeneral: true, Joined: true, MemberCount: 7},
					{ID: w.pubIn, Kind: "channel", Name: "aa-pubin", Description: "入っている公開", MemberCount: 2},
					{ID: w.pubOut, Kind: "channel", Name: "bb-pubout", Description: "入っていない公開", MemberCount: 1},
				},
			})
		},
	}}

	// --- 4. オーナーが自分に譲られる ---
	notTarget := func(t *testing.T, w *openW) {
		// 起きない：譲る相手は、今のメンバーだけ。
		w.openSame(t, func() {
			_, err := w.svc.TransferOwner(ctx, w.owner, w.wid, w.viewer, newKey(t))
			openWantErr(t, "今のメンバーでない人へ譲る", err, ErrTargetNotMember)
		})
	}
	toMe := openRow{event: "オーナーが自分に譲られる", cells: [openCols]func(*testing.T, *openW){
		openColMember: func(t *testing.T, w *openW) {
			// P2。
			want := w.openStart(t)
			w.openTransfer(t, w.owner, w.viewer)
			want.IsOwner, want.ChannelCount = true, 5
			openInsert(&want, w.openPrivOut())
			w.openNow(t, "後", want)
		},
		openColOwner: func(t *testing.T, w *openW) {
			// もうオーナー。自分へは譲れず、ほかのメンバーが「オーナーへ譲る」のも断られる。
			w.openSame(t, func() {
				_, err := w.svc.TransferOwner(ctx, w.viewer, w.wid, w.viewer, newKey(t))
				openWantErr(t, "自分へ譲る", err, ErrBadTarget)
				got, err := w.svc.TransferOwner(ctx, w.alice, w.wid, w.viewer, newKey(t))
				openMust(t, "もうオーナーの人へ譲る", err)
				if !got.Replayed {
					t.Errorf("もうオーナーの人へ譲ったのに Replayed ではありません")
				}
			})
		},
		openColLeft:   notTarget,
		openColKicked: notTarget,
		openColNever:  notTarget,
	}}

	// --- 5. 自分がほかの人へ譲る ---
	giveErr := func(want error) func(*testing.T, *openW) {
		return func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.TransferOwner(ctx, w.viewer, w.wid, w.alice, newKey(t))
				openWantErr(t, "オーナーでない人が譲る", err, want)
			})
		}
	}
	fromMe := openRow{event: "自分がほかの人へ譲る", cells: [openCols]func(*testing.T, *openW){
		openColMember: giveErr(ErrNotOwner),
		openColOwner: func(t *testing.T, w *openW) {
			// P1：数と、入っていないプライベートが消える。
			want := w.openStart(t)
			w.openTransfer(t, w.viewer, w.alice)
			want.IsOwner, want.ChannelCount = false, 0
			openRemove(t, &want, w.privOut)
			w.openNow(t, "後", want)
		},
		openColLeft:   giveErr(ErrLeft),
		openColKicked: giveErr(ErrKicked),
		openColNever:  giveErr(ErrNotFound),
	}}

	// --- 6. チャンネルが作られる ---
	makeBoth := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			w.openCreate(t, w.owner, "bc-new", "新しい公開", false)
			w.openCreate(t, w.owner, "be-new", "新しい非公開", true)
		})
	}
	created := openRow{event: "チャンネルが作られる", cells: [openCols]func(*testing.T, *openW){
		openColMember: func(t *testing.T, w *openW) {
			want := w.openStart(t)
			id := w.openCreate(t, w.owner, "bc-new", "新しい公開", false)
			openInsert(&want, Conversation{ID: id, Kind: "channel", Name: "bc-new", Description: "新しい公開", MemberCount: 1})
			w.openNow(t, "公開を作ったあと", want)
			w.openCreate(t, w.owner, "be-new", "新しい非公開", true)
			w.openNow(t, "非公開を作ったあと（見えない）", want)
		},
		openColOwner: func(t *testing.T, w *openW) {
			want := w.openStart(t)
			id := w.openCreate(t, w.owner, "bc-new", "新しい公開", false)
			openInsert(&want, Conversation{ID: id, Kind: "channel", Name: "bc-new", Description: "新しい公開", Joined: true, MemberCount: 1})
			want.ChannelCount = 6
			w.openNow(t, "公開を作ったあと", want)
			id = w.openCreate(t, w.owner, "be-new", "新しい非公開", true)
			openInsert(&want, Conversation{ID: id, Kind: "channel", Name: "be-new", Description: "新しい非公開", IsPrivate: true, Joined: true, MemberCount: 1})
			want.ChannelCount = 7
			w.openNow(t, "非公開を作ったあと", want)
		},
		openColLeft:   makeBoth,
		openColKicked: makeBoth,
		openColNever:  makeBoth,
	}}

	// --- 7. チャンネルが削除される ---
	delGone := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			w.openDelete(t, w.pubOut)
			w.openDelete(t, w.privIn)
		})
	}
	deleted := openRow{event: "チャンネルが削除される", cells: [openCols]func(*testing.T, *openW){
		openColMember: func(t *testing.T, w *openW) {
			want := w.openStart(t)
			w.openDelete(t, w.pubOut)
			openRemove(t, &want, w.pubOut)
			w.openNow(t, "入っていない公開を削除", want)
			w.openDelete(t, w.privIn)
			openRemove(t, &want, w.privIn)
			w.openNow(t, "入っている非公開を削除", want)
			w.openDelete(t, w.privOut)
			w.openNow(t, "見えない非公開を削除（変わらない）", want)
		},
		openColOwner: func(t *testing.T, w *openW) {
			want := w.openStart(t)
			w.openDelete(t, w.privOut)
			openRemove(t, &want, w.privOut)
			want.ChannelCount = 4
			w.openNow(t, "入っていない非公開を削除", want)
			w.openDelete(t, w.pubIn)
			openRemove(t, &want, w.pubIn)
			want.ChannelCount = 3
			w.openNow(t, "入っている公開を削除", want)
		},
		openColLeft:   delGone,
		openColKicked: delGone,
		openColNever:  delGone,
	}}

	// --- 8. 自分がチャンネルに入る・招待される ---
	enter := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		w.openJoin(t, w.viewer, w.pubOut)
		c := openConv(t, &want, w.pubOut)
		c.Joined, c.MemberCount = true, 2
		w.openNow(t, "参加したあと", want)
		w.openInvite(t, w.alice, w.privOut, w.viewer)
		if w.col == openColOwner {
			c = openConv(t, &want, w.privOut)
			c.Joined, c.MemberCount = true, 2
		} else {
			openInsert(&want, Conversation{ID: w.privOut, Kind: "channel", Name: "dd-privout", IsPrivate: true, Joined: true, MemberCount: 2})
		}
		w.openNow(t, "招待されたあと", want)
	}
	cannotEnter := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			_, err := w.ch.Join(ctx, w.viewer, w.wid, w.pubOut)
			openWantErr(t, "参加", err, channel.ErrNotFound)
			_, err = w.ch.Invite(ctx, w.alice, w.wid, w.privOut, w.viewer)
			openWantErr(t, "招待", err, channel.ErrTargetNotMember)
		})
	}
	chIn := openRow{event: "自分がチャンネルに入る・招待される", cells: [openCols]func(*testing.T, *openW){
		openColMember: enter,
		openColOwner:  enter,
		openColLeft:   cannotEnter,
		openColKicked: cannotEnter,
		openColNever:  cannotEnter,
	}}

	// --- 9. 自分がチャンネルから抜ける・外される ---
	// 「外される」だけの操作（ほかの人をチャンネルから外す）は、ない。外されるのは、キック・削除のときだけで、別の行で見る。
	exit := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		w.openChLeave(t, w.viewer, w.pubIn)
		c := openConv(t, &want, w.pubIn)
		c.Joined = false
		c.MemberCount--
		w.openNow(t, "公開から抜けたあと", want)
		w.openChLeave(t, w.viewer, w.privIn)
		if w.col == openColOwner {
			c = openConv(t, &want, w.privIn)
			c.Joined = false
			c.MemberCount--
		} else {
			openRemove(t, &want, w.privIn)
		}
		w.openNow(t, "非公開から抜けたあと", want)
	}
	cannotExit := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			for _, conv := range []int64{w.pubIn, w.privIn} {
				_, err := w.ch.Leave(ctx, w.viewer, w.wid, conv)
				openWantErr(t, "抜ける", err, channel.ErrNotFound)
			}
		})
	}
	chOut := openRow{event: "自分がチャンネルから抜ける・外される", cells: [openCols]func(*testing.T, *openW){
		openColMember: exit,
		openColOwner:  exit,
		openColLeft:   cannotExit,
		openColKicked: cannotExit,
		openColNever:  cannotExit,
	}}

	// --- 10. ほかの人の出入り ---
	// dave は、見る人との DM がない人（DM の相手の印が変わる話は、別の行）。
	others := func(t *testing.T, w *openW, step func(label string, change func(*Detail))) {
		add := func(id int64, n int) func(*Detail) {
			return func(d *Detail) { openConv(t, d, id).MemberCount += n }
		}
		// privOut は、オーナーの答えにだけある。
		privOut := func(n int) func(*Detail) {
			return func(d *Detail) {
				if w.col == openColOwner {
					openConv(t, d, w.privOut).MemberCount += n
				}
			}
		}
		w.openJoin(t, w.dave, w.pubOut)
		step("ほかの人が参加", add(w.pubOut, 1))
		w.openInvite(t, w.owner, w.privIn, w.dave)
		step("ほかの人が招待される", add(w.privIn, 1))
		w.openChLeave(t, w.dave, w.pubOut)
		step("ほかの人が抜ける", add(w.pubOut, -1))
		w.openInvite(t, w.alice, w.privOut, w.dave)
		step("見えない非公開に招待される", privOut(1))
		erin := w.named(t, "er", "erin")
		w.openLink(t, erin)
		step("ほかの人がワークスペースに入る", add(w.general, 1))
		w.kick(t, w.dave)
		step("ほかの人がキックされる", func(d *Detail) {
			openConv(t, d, w.general).MemberCount--
			openConv(t, d, w.privIn).MemberCount--
			privOut(-1)(d)
		})
		w.leave(t, erin)
		step("ほかの人がやめる", add(w.general, -1))
	}
	othersChange := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		others(t, w, func(label string, change func(*Detail)) {
			change(&want)
			w.openNow(t, label, want)
		})
	}
	othersSame := func(t *testing.T, w *openW) {
		w.openSame(t, func() { others(t, w, func(string, func(*Detail)) {}) })
	}
	other := openRow{event: "ほかの人がチャンネルやワークスペースに出入りする", cells: [openCols]func(*testing.T, *openW){
		openColMember: othersChange,
		openColOwner:  othersChange,
		openColLeft:   othersSame,
		openColKicked: othersSame,
		openColNever:  othersSame,
	}}

	// --- 11. 自分の DM が始まる・最初の発言が入る ---
	dmBegin := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		// 自分で始める：空でも、自分の一覧に出る（P12）。
		mine := w.startDM(t, w.viewer, w.dave)
		openTopDM(&want, w.openPartner(t, mine, w.dave, "dave", true))
		w.openNow(t, "自分が始めた", want)
		// 相手が始める：最初の発言が入るまでは出ない（Q-127）。
		theirs := w.startDM(t, w.eve, w.viewer)
		w.openNow(t, "相手が始めただけ", want)
		w.send(t, theirs, w.eve, "はじめまして")
		openTopDM(&want, w.openPartner(t, theirs, w.eve, "eve", true))
		w.openNow(t, "相手の最初の発言", want)
	}
	dmNone := func(want error) func(*testing.T, *openW) {
		return func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.StartDM(ctx, w.viewer, w.wid, w.dave)
				openWantErr(t, "自分が始める", err, want)
				_, err = w.svc.StartDM(ctx, w.eve, w.wid, w.viewer)
				openWantErr(t, "相手が始める", err, ErrTargetNotMember)
				if w.col != openColNever {
					// 前からある DM への、最初の発言（carol の空の DM）。
					_, err = w.msg.Send(ctx, w.carol, w.wid, w.dmCarol, "届かない", newKey(t))
					openWantErr(t, "相手が送る", err, message.ErrPartnerGone)
				}
			})
		}
	}
	dmStart := openRow{event: "自分のDMが始まる・最初の発言が入る", cells: [openCols]func(*testing.T, *openW){
		openColMember: dmBegin,
		openColOwner:  dmBegin,
		openColLeft:   dmNone(ErrLeft),
		openColKicked: dmNone(ErrKicked),
		openColNever:  dmNone(ErrNotFound),
	}}

	// --- 12. 相手が始めた空の DM を、自分も始める ---
	dmAlso := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		if got := w.startDM(t, w.viewer, w.carol); got != w.dmCarol {
			t.Errorf("前の DM ではなく別の DM ができました：%d、ほしいのは %d", got, w.dmCarol)
		}
		// carol の DM は一番先に作ったので、並びは一番下（始めた時刻で比べる。Q-129）。
		want.DMs = append(want.DMs, w.openPartner(t, w.dmCarol, w.carol, "carol", true))
		w.openNow(t, "後", want)
	}
	dmAlsoNone := func(want error) func(*testing.T, *openW) {
		return func(t *testing.T, w *openW) {
			w.openSame(t, func() {
				_, err := w.svc.StartDM(ctx, w.viewer, w.wid, w.carol)
				openWantErr(t, "自分も始める", err, want)
			})
		}
	}
	dmBoth := openRow{event: "相手が始めた空のDMを自分も始める", cells: [openCols]func(*testing.T, *openW){
		openColMember: dmAlso,
		openColOwner:  dmAlso,
		openColLeft:   dmAlsoNone(ErrLeft),
		openColKicked: dmAlsoNone(ErrKicked),
		openColNever:  dmAlsoNone(ErrNotFound),
	}}

	// --- 13. DM に新しい発言（スレッドの返信もふくむ）が入る ---
	dmNew := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		alice := w.openPartner(t, w.dmAlice, w.alice, "alice", true)
		bob := w.openPartner(t, w.dmBob, w.bob, "bob", true)
		w.send(t, w.dmAlice, w.alice, "返事")
		openTopDM(&want, alice)
		w.openNow(t, "alice の発言", want)
		w.send(t, w.dmBob, w.bob, "こんにちは")
		openTopDM(&want, bob)
		w.openNow(t, "bob の発言", want)
		_, err := w.msg.Reply(ctx, w.viewer, w.wid, w.dmAlice, w.msgMine.Message.ID, "スレッドの返信", newKey(t))
		openMust(t, "返信", err)
		openTopDM(&want, alice)
		w.openNow(t, "スレッドの返信", want)
	}
	dmNoSend := func(t *testing.T, w *openW) {
		// 起きない：自分も相手も送れない。相手の打ち直し（同じ合言葉）は、前のものを返すだけ。
		conv := w.dmAlice
		var prevID int64
		var prevKey string
		if w.col == openColNever {
			conv = w.dmAB // 見る人には DM がないので、近い形として、ほかの 2 人の DM に送ろうとする。
		} else {
			prevID, prevKey = w.openSeedGoneMessage(t)
		}
		w.openSame(t, func() {
			_, err := w.msg.Send(ctx, w.viewer, w.wid, conv, "送れない", newKey(t))
			openWantErr(t, "見る人が送る", err, message.ErrNotFound)
			if w.col == openColNever {
				return
			}
			_, err = w.msg.Send(ctx, w.alice, w.wid, conv, "送れない", newKey(t))
			openWantErr(t, "相手が送る", err, message.ErrPartnerGone)
			got, err := w.msg.Send(ctx, w.alice, w.wid, conv, "前に送った発言", prevKey)
			openMust(t, "相手の打ち直し", err)
			if !got.Replayed || got.Message.ID != prevID {
				t.Errorf("打ち直しが前の発言になりません：Replayed=%v id=%d、ほしいのは %d", got.Replayed, got.Message.ID, prevID)
			}
		})
	}
	dmMsg := openRow{event: "DMに新しい発言が入る", cells: [openCols]func(*testing.T, *openW){
		openColMember: dmNew,
		openColOwner:  dmNew,
		openColLeft:   dmNoSend,
		openColKicked: dmNoSend,
		openColNever:  dmNoSend,
	}}

	// --- 14. DM の発言が削除される ---
	dmDelActive := func(t *testing.T, w *openW) {
		// alice の DM を一番上にする発言を入れてから、それを消す。消しても並びは変わらない（P11）。
		sent := w.send(t, w.dmAlice, w.alice, "あとで消す")
		want, _ := w.openWant(t)
		openTopDM(&want, w.openPartner(t, w.dmAlice, w.alice, "alice", true))
		w.openNow(t, "前", want)
		got, err := w.msg.Delete(ctx, w.alice, w.wid, w.dmAlice, sent.Message.ID)
		openMust(t, "削除", err)
		if !got.Changed {
			t.Errorf("削除できていません")
		}
		w.openNow(t, "後", want)
	}
	dmDelGone := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			_, err := w.msg.Delete(ctx, w.viewer, w.wid, w.dmAlice, w.msgMine.Message.ID)
			openWantErr(t, "見る人が消す", err, message.ErrNotFound)
		})
		// 残った相手は、自分の発言を消せる（F-12）。それでも見る人の答えは変わらない。
		sent, _ := w.openSeedGoneMessage(t)
		w.openSame(t, func() {
			_, err := w.msg.Delete(ctx, w.alice, w.wid, w.dmAlice, sent)
			openMust(t, "相手が消す", err)
		})
	}
	dmDel := openRow{event: "DMの発言が削除される", cells: [openCols]func(*testing.T, *openW){
		openColMember: dmDelActive,
		openColOwner:  dmDelActive,
		openColLeft:   dmDelGone,
		openColKicked: dmDelGone,
		openColNever: func(t *testing.T, w *openW) {
			// 起きない：見る人には DM がない。近い形として、ほかの 2 人の DM を消そうとし、本人が消すのも見る。
			w.openSame(t, func() {
				_, err := w.msg.Delete(ctx, w.viewer, w.wid, w.dmAB, w.msgAB.Message.ID)
				openWantErr(t, "見る人が消す", err, message.ErrNotFound)
				_, err = w.msg.Delete(ctx, w.alice, w.wid, w.dmAB, w.msgAB.Message.ID)
				openMust(t, "本人が消す", err)
			})
		},
	}}

	// --- 15. 発言の編集・リアクション ---
	touch := func(t *testing.T, w *openW, by, conv, msgID int64, own bool) {
		if own {
			got, err := w.msg.Edit(ctx, by, w.wid, conv, msgID, "直した本文", 0)
			openMust(t, "編集", err)
			if !got.Changed {
				t.Errorf("編集で何も変わっていません")
			}
		}
		got, err := w.msg.AddReaction(ctx, by, w.wid, conv, msgID, "👍")
		openMust(t, "リアクション", err)
		if !got.Changed {
			t.Errorf("リアクションが付いていません")
		}
	}
	editActive := func(t *testing.T, w *openW) {
		// DM の発言と、チャンネルの発言の両方。
		inChannel := w.send(t, w.general, w.alice, "全体の発言")
		w.openSame(t, func() {
			touch(t, w, w.viewer, w.dmAlice, w.msgMine.Message.ID, true)
			touch(t, w, w.alice, w.dmAlice, w.msgMine.Message.ID, false)
			touch(t, w, w.alice, w.general, inChannel.Message.ID, true)
		})
	}
	editGone := func(t *testing.T, w *openW) {
		inChannel := w.send(t, w.general, w.alice, "全体の発言")
		w.openSame(t, func() {
			if w.col != openColNever {
				_, err := w.msg.Edit(ctx, w.viewer, w.wid, w.dmAlice, w.msgMine.Message.ID, "直せない", 0)
				openWantErr(t, "見る人が直す", err, message.ErrNotFound)
				touch(t, w, w.alice, w.dmAlice, w.msgMine.Message.ID, false)
			} else {
				touch(t, w, w.alice, w.dmAB, w.msgAB.Message.ID, true)
			}
			_, err := w.msg.AddReaction(ctx, w.viewer, w.wid, w.general, inChannel.Message.ID, "👍")
			openWantErr(t, "見る人のリアクション", err, message.ErrNotFound)
			touch(t, w, w.alice, w.general, inChannel.Message.ID, true)
		})
	}
	edit := openRow{event: "発言の編集・リアクション", cells: [openCols]func(*testing.T, *openW){
		openColMember: editActive,
		openColOwner:  editActive,
		openColLeft:   editGone,
		openColKicked: editGone,
		openColNever:  editGone,
	}}

	// --- 16. チャンネルに新しい発言が入る ---
	post := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			w.send(t, w.general, w.alice, "全体へ")
			w.send(t, w.pubIn, w.alice, "公開へ")
			w.send(t, w.privOut, w.alice, "非公開へ")
		})
	}
	chMsg := openRow{event: "チャンネルに新しい発言が入る", cells: [openCols]func(*testing.T, *openW){
		post, post, post, post, post,
	}}

	// --- 17. だれかの既読が進む ---
	readGo := func(viewerErr error) func(*testing.T, *openW) {
		return func(t *testing.T, w *openW) {
			sent := w.send(t, w.general, w.bob, "読まれる発言")
			w.openSame(t, func() {
				_, err := w.msg.Read(ctx, w.alice, w.wid, w.general, sent.Message.Seq)
				openMust(t, "alice の既読", err)
				_, err = w.msg.Read(ctx, w.viewer, w.wid, w.general, sent.Message.Seq)
				if viewerErr == nil {
					openMust(t, "見る人の既読", err)
				} else {
					openWantErr(t, "見る人の既読", err, viewerErr)
				}
			})
		}
	}
	read := openRow{event: "だれかの既読が進む", cells: [openCols]func(*testing.T, *openW){
		openColMember: readGo(nil),
		openColOwner:  readGo(nil),
		openColLeft:   readGo(message.ErrNotFound),
		openColKicked: readGo(message.ErrNotFound),
		openColNever:  readGo(message.ErrNotFound),
	}}

	// --- 18. DM の相手がやめる・キックされる・入り直す ---
	partnerMoves := func(t *testing.T, w *openW, step func(label string, change func(*Detail))) {
		general := func(d *Detail, n int) { openConv(t, d, w.general).MemberCount += n }
		w.leave(t, w.alice)
		step("alice がやめる", func(d *Detail) {
			openDMOf(t, d, w.dmAlice).Partner.Active = false
			general(d, -1)
			// alice が入っていたチャンネルからも外れる。
			for _, id := range []int64{w.pubIn, w.pubOut, w.privIn} {
				openConv(t, d, id).MemberCount--
			}
			if w.col == openColOwner {
				openConv(t, d, w.privOut).MemberCount-- // 0 人になっても、オーナーには出る（P19）。
			}
		})
		w.openLink(t, w.alice)
		step("alice が入り直す", func(d *Detail) {
			openDMOf(t, d, w.dmAlice).Partner.Active = true
			general(d, 1)
		})
		w.kick(t, w.bob)
		step("bob がキックされる", func(d *Detail) {
			openDMOf(t, d, w.dmBob).Partner.Active = false
			general(d, -1)
		})
		w.openLink(t, w.bob)
		step("bob が入り直す", func(d *Detail) {
			openDMOf(t, d, w.dmBob).Partner.Active = true
			general(d, 1)
		})
	}
	partnerChange := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		partnerMoves(t, w, func(label string, change func(*Detail)) {
			change(&want)
			w.openNow(t, label, want)
		})
	}
	partnerSame := func(t *testing.T, w *openW) {
		// 入ったことがない人には DM がないので「起きない」。相手の出入りそのものは起こして、答えが変わらないことを見る。
		w.openSame(t, func() { partnerMoves(t, w, func(string, func(*Detail)) {}) })
	}
	partner := openRow{event: "DMの相手がやめる・キックされる・入り直す", cells: [openCols]func(*testing.T, *openW){
		openColMember: partnerChange,
		openColOwner:  partnerChange,
		openColLeft:   partnerSame,
		openColKicked: partnerSame,
		openColNever:  partnerSame,
	}}

	// --- 19. DM の相手が表示名を変える ---
	renameChange := func(t *testing.T, w *openW) {
		want := w.openStart(t)
		w.openUpdateProfile(t, w.alice, "alice-new", "勤務中")
		openDMOf(t, &want, w.dmAlice).Partner.DisplayName = "alice-new"
		w.openNow(t, "後", want)
	}
	renameSame := func(t *testing.T, w *openW) {
		w.openSame(t, func() { w.openUpdateProfile(t, w.alice, "alice-new", "勤務中") })
	}
	rename := openRow{event: "DMの相手が表示名を変える", cells: [openCols]func(*testing.T, *openW){
		openColMember: renameChange,
		openColOwner:  renameChange,
		openColLeft:   renameSame,
		openColKicked: renameSame,
		openColNever:  renameSame, // 起きない（DM がない）。相手の改名は起こして、変わらないことを見る。
	}}

	// --- 20. 自分の表示名・だれかのアイコンや状態が変わる ---
	looks := func(t *testing.T, w *openW) {
		w.openSame(t, func() {
			w.openUpdateProfile(t, w.viewer, "vvv-new", "休憩中")
			w.openSetAvatar(t, w.viewer)
			w.openSetAvatar(t, w.alice)
			emoji, text := "🍵", "お茶"
			_, err := w.openSaveProfile(t, w.bob, profile.UpdateInput{StatusEmoji: &emoji, StatusText: &text})
			openMust(t, "bob の状態", err)
		})
	}
	look := openRow{event: "自分の表示名・だれかのアイコンや状態が変わる", cells: [openCols]func(*testing.T, *openW){
		looks, looks, looks, looks, looks,
	}}

	// --- 21. ほかの 2 人の DM が始まる・発言が入る・相手がやめる ---
	// 見る人には関係のない DM。始まっても、発言が入っても、相手がやめても、見る人（オーナーでも）の DM の一覧には出ない。
	theirDM := func(t *testing.T, w *openW) {
		want, wantErr := w.openWant(t)
		step := func(label string) {
			t.Helper()
			w.openCheck(t, label, w.viewer, want, wantErr)
		}
		step("前")
		dm := w.startDM(t, w.dave, w.eve)
		step("ほかの 2 人の DM が始まる")
		w.send(t, dm, w.dave, "2 人だけの話")
		w.send(t, w.dmAB, w.bob, "2 人だけの返事")
		step("ほかの 2 人の DM に発言が入る")
		// 本人の一覧には出ている（出来事が本当に起きた）。
		mine, err := w.svc.Get(ctx, w.dave, w.wid)
		openMust(t, "dave が開く", err)
		openDMOf(t, &mine, dm)
		w.leave(t, w.eve)
		if wantErr == nil {
			openConv(t, &want, w.general).MemberCount-- // 変わるのは、全員のチャンネルの人数だけ
		}
		step("ほかの 2 人の、片方がやめる")
	}
	othersDM := openRow{event: "ほかの2人のDMが始まる・発言が入る・相手がやめる", cells: [openCols]func(*testing.T, *openW){
		theirDM, theirDM, theirDM, theirDM, theirDM,
	}}

	return []openRow{kickSelf, leaveSelf, join, toMe, fromMe, created, deleted, chIn, chOut, other,
		dmStart, dmBoth, dmMsg, dmDel, edit, chMsg, read, partner, rename, look, othersDM}
}

// openSeedGoneMessage は、見る人がいなくなったあとの DM に、相手の発言を 1 つ用意し、番号と合言葉を返す。
// 相手がいないと送れない（F-12）ので、本物の操作で「入り直す → 相手が送る → もう一度いなくなる」の順に作る。
func (w *openW) openSeedGoneMessage(t *testing.T) (id int64, key string) {
	t.Helper()
	state := "left"
	if w.col == openColKicked {
		state = "kicked"
	}
	w.openLink(t, w.viewer)
	key = newKey(t)
	sent, err := w.msg.Send(context.Background(), w.alice, w.wid, w.dmAlice, "前に送った発言", key)
	openMust(t, "相手が送る", err)
	w.gone(t, w.viewer, state)
	return sent.Message.ID, key
}

func TestOpenMatrix(t *testing.T) {
	rows := openRows()
	defined := map[string]bool{}
	for _, row := range rows {
		for col, cell := range row.cells {
			if cell != nil {
				defined[row.event+"/"+openColNames[col]] = true
			}
		}
	}
	ran := 0
	for _, row := range rows {
		for col, cell := range row.cells {
			if cell == nil {
				continue
			}
			t.Run(row.event+"/"+openColNames[col], func(t *testing.T) {
				ran++
				cell(t, openNewW(t, col))
			})
		}
	}
	// 21 の出来事 × 5 つの状態。空きのマスや、同じ名前のマスがあれば、ここで分かる。
	if len(rows) != 21 || len(defined) != 105 {
		t.Errorf("マス = %d（出来事 %d）、ほしいのは 105（出来事 21）", len(defined), len(rows))
	}
	// -run で 1 マスに絞ったとき（名前に / がある）は、動かした数は数えない。
	if !strings.Contains(flag.Lookup("test.run").Value.String(), "/") && ran != 105 {
		t.Errorf("動かしたマス = %d、ほしいのは 105", ran)
	}
}

// --- 場面 P1〜P21（P8 は受け口の話なので除く） ---

func TestOpenScenes(t *testing.T) {
	ctx := context.Background()

	t.Run("P1_メンバーが開く", func(t *testing.T) {
		w := openNewW(t, openColMember)
		w.openStart(t) // 入っているチャンネルと、入っていないパブリック（印なし）。dd-privout は出ない。
	})

	t.Run("P2_オーナーが開く", func(t *testing.T) {
		w := openNewW(t, openColOwner)
		w.openStart(t)
	})

	t.Run("P3_やめた人", func(t *testing.T) {
		w := openNewW(t, openColLeft)
		w.openCheck(t, "やめた人", w.viewer, Detail{}, ErrLeft)
	})

	t.Run("P4_キックされた人", func(t *testing.T) {
		w := openNewW(t, openColKicked)
		w.openCheck(t, "キックされた人", w.viewer, Detail{}, ErrKicked)
	})

	t.Run("P5_入ったことがない人", func(t *testing.T) {
		w := openNewW(t, openColNever)
		w.openCheck(t, "入ったことがない人", w.viewer, Detail{}, ErrNotFound)
	})

	t.Run("P6_ないワークスペース", func(t *testing.T) {
		w := openNewW(t, openColMember)
		for _, uid := range []int64{w.viewer, w.owner} {
			got, err := w.svc.Get(ctx, uid, 1<<62)
			openWantErr(t, "ないワークスペース", err, ErrNotFound)
			if !reflect.DeepEqual(got, Detail{}) {
				t.Errorf("中身があります：%s", openShow(got))
			}
		}
	})

	t.Run("P7_入り直した人", func(t *testing.T) {
		for _, col := range []int{openColLeft, openColKicked} {
			w := openNewW(t, col)
			w.openLink(t, w.viewer)
			w.openNow(t, openColNames[col]+"が入り直す", w.openRejoined(t))
		}
	})

	t.Run("P9_削除されたチャンネル", func(t *testing.T) {
		for _, col := range []int{openColOwner, openColMember} {
			w := openNewW(t, col)
			want := w.openStart(t)
			w.openDelete(t, w.pubIn)
			openRemove(t, &want, w.pubIn)
			if col == openColOwner {
				want.ChannelCount = 4
			}
			w.openNow(t, "削除", want)
			// 同じ名前で作り直す：新しい 1 つだけが出る。
			id := w.openCreate(t, w.owner, "aa-pubin", "作り直し", false)
			openInsert(&want, Conversation{ID: id, Kind: "channel", Name: "aa-pubin", Description: "作り直し",
				Joined: col == openColOwner, MemberCount: 1})
			if col == openColOwner {
				want.ChannelCount = 5
			}
			w.openNow(t, "作り直し", want)
		}
	})

	t.Run("P10_DMが0件", func(t *testing.T) {
		w := newDMW(t)
		uid := w.member(t, "vvv")
		got := w.detail(t, uid)
		if len(got.DMs) != 0 {
			t.Errorf("DM = %v、ほしいのは空", got.DMs)
		}
		if len(got.Conversations) != 1 || got.Conversations[0].ID != w.general {
			t.Errorf("チャンネル = %+v", got.Conversations)
		}
	})

	t.Run("P11_DMの並び", openSceneOrder)

	t.Run("P12_始めただけのDMとほかの2人のDM", func(t *testing.T) {
		w := newDMW(t)
		a, b, c := w.member(t, "a"), w.member(t, "b"), w.member(t, "c")
		empty := w.startDM(t, a, b)
		other := w.startDM(t, b, c)
		w.send(t, other, b, "2 人の話")
		w.wantDMs(t, "始めた人", a, empty)
		w.wantDMs(t, "相手（自分で始めていない空の DM は出ない）", b, other)
		w.wantDMs(t, "ほかの 2 人の DM の相手", c, other)
		w.wantDMs(t, "オーナーにも、ほかの 2 人の DM は出ない", w.owner)
	})

	t.Run("P13_相手がいなくなったDM", func(t *testing.T) {
		w := openNewW(t, openColMember)
		w.leave(t, w.alice)
		w.kick(t, w.bob)
		got := w.detail(t, w.viewer)
		want := []DM{
			w.openPartner(t, w.dmBob, w.bob, "bob", false),
			w.openPartner(t, w.dmAlice, w.alice, "alice", false),
		}
		if !reflect.DeepEqual(got.DMs, want) {
			t.Errorf("DM = %+v、ほしいのは %+v", got.DMs, want)
		}
	})

	t.Run("P14_チャンネル100個", openSceneHundred)

	t.Run("P15_kicked_atや作った人の印に引きずられない", func(t *testing.T) {
		// キック → 入り直し → 自分でやめた人（kicked_at が残る）。
		w := openNewW(t, openColKicked)
		w.openLink(t, w.viewer)
		w.leave(t, w.viewer)
		w.openCheck(t, "キックのあとにやめた人", w.viewer, Detail{}, ErrLeft)
		// オーナーを譲ってからやめた人（作った人のまま）。
		w.openTransfer(t, w.owner, w.alice)
		_, err := w.svc.Leave(ctx, w.owner, w.wid, newKey(t))
		openMust(t, "前のオーナーがやめる", err)
		w.openCheck(t, "作った人がやめた", w.owner, Detail{}, ErrLeft)
	})

	t.Run("P16_2つのワークスペース", openSceneTwo)

	t.Run("P17_相手の番号が小さい・大きい", func(t *testing.T) {
		w := newDMW(t)
		small := w.member(t, "small")
		me := w.member(t, "me")
		large := w.member(t, "large")
		if !(small < me && me < large) {
			t.Fatalf("番号の順が想定とちがいます：%d %d %d", small, me, large)
		}
		x := w.startDM(t, me, small)
		y := w.startDM(t, me, large)
		o := &openW{dmw: w}
		want := []DM{
			o.openPartner(t, y, large, "large", true),
			o.openPartner(t, x, small, "small", true),
		}
		if got := w.detail(t, me).DMs; !reflect.DeepEqual(got, want) {
			t.Errorf("DM = %+v、ほしいのは %+v", got, want)
		}
	})

	t.Run("P18_表示名が同じ2人", func(t *testing.T) {
		w := newDMW(t)
		me := w.member(t, "me")
		p, q := w.member(t, "同じ名前"), w.member(t, "同じ名前")
		x := w.startDM(t, me, p)
		y := w.startDM(t, me, q)
		w.send(t, x, me, "p へ")
		o := &openW{dmw: w}
		want := []DM{o.openPartner(t, x, p, "同じ名前", true), o.openPartner(t, y, q, "同じ名前", true)}
		if got := w.detail(t, me).DMs; !reflect.DeepEqual(got, want) {
			t.Errorf("DM = %+v、ほしいのは %+v", got, want)
		}
	})

	t.Run("P19_0人のプライベート", func(t *testing.T) {
		w := openNewW(t, openColOwner)
		id := w.openCreate(t, w.owner, "ee-empty", "", true)
		w.openChLeave(t, w.owner, id)
		want, _ := w.openWant(t)
		openInsert(&want, Conversation{ID: id, Kind: "channel", Name: "ee-empty", IsPrivate: true, MemberCount: 0})
		want.ChannelCount = 6
		w.openNow(t, "0 人", want)
	})

	t.Run("P20_ほかの人だけのパブリック", func(t *testing.T) {
		w := openNewW(t, openColMember)
		w.openJoin(t, w.bob, w.pubOut)
		want, _ := w.openWant(t)
		openConv(t, &want, w.pubOut).MemberCount = 2 // Joined は false のまま。
		w.openNow(t, "ほかの人だけ", want)
	})

	t.Run("P21_全部の項目がちがうデータ", openSceneAllFields)
}

// openSceneOrder は、P11：DM の並びは、番号（seq）が一番大きいメッセージの時刻（なければ始めた時刻）の新しい順、同じなら番号の大きい順。
func openSceneOrder(t *testing.T) {
	ctx := context.Background()
	w := newDMW(t)
	me := w.member(t, "me")
	o := &openW{dmw: w}
	type one struct {
		conv, partner int64
		name          string
	}
	make1 := func(name string) one {
		p := w.member(t, name)
		return one{conv: w.startDM(t, me, p), partner: p, name: name}
	}
	a, b, c, d, e, f, g := make1("pa"), make1("pb"), make1("pc"), make1("pd"), make1("pe"), make1("pf"), make1("pg")

	// 時刻は SQL で直す（本物の操作では、番号の順と時刻の順を逆にしたり、同じ時刻にしたりできないため）。
	at := func(minute int) string { return fmt.Sprintf("2020-01-01 00:%02d:00+00", minute) }
	setMsg := func(id int64, minute int) {
		_, err := w.pool.Exec(ctx, `UPDATE messages SET created_at = $2 WHERE id = $1`, id, at(minute))
		openMust(t, "発言の時刻", err)
	}
	setConv := func(id int64, minute int) {
		_, err := w.pool.Exec(ctx, `UPDATE conversations SET created_at = $2 WHERE id = $1`, id, at(minute))
		openMust(t, "会話の時刻", err)
	}
	// 発言のある DM の「始めた時刻」は、ずっと先にする（発言があるのに始めた時刻を使うと、並びが崩れて分かる）。
	for _, x := range []one{a, b, d, e, f} {
		setConv(x.conv, 50)
	}
	// a：番号の順と時刻の順が逆（先に始まった送信が、あとの番号を取った形）。比べるのは番号が大きい方の 5 分。
	a1 := w.send(t, a.conv, me, "1")
	a2 := w.send(t, a.conv, me, "2")
	setMsg(a1.Message.ID, 10)
	setMsg(a2.Message.ID, 5)
	setMsg(w.send(t, b.conv, me, "1").Message.ID, 7)
	// c：発言なし。始めた時刻の 6 分。
	setConv(c.conv, 6)
	// d：最後の発言が削除済み。消しても、その発言の 8 分。
	d1 := w.send(t, d.conv, me, "残る")
	d2 := w.send(t, d.conv, me, "消す")
	setMsg(d1.Message.ID, 1)
	setMsg(d2.Message.ID, 8)
	_, err := w.msg.Delete(ctx, me, w.wid, d.conv, d2.Message.ID)
	openMust(t, "削除", err)
	// e：最後がスレッドの返信の 9 分。
	e1 := w.send(t, e.conv, me, "親")
	r, err := w.msg.Reply(ctx, me, w.wid, e.conv, e1.Message.ID, "返信", newKey(t))
	openMust(t, "返信", err)
	setMsg(e1.Message.ID, 2)
	setMsg(r.Message.ID, 9)
	// f（発言あり）と g（発言なし）は同じ 3 分 → 番号の大きい g が先。
	setMsg(w.send(t, f.conv, me, "1").Message.ID, 3)
	setConv(g.conv, 3)

	var want []DM
	for _, x := range []one{e, d, b, c, a, g, f} {
		want = append(want, o.openPartner(t, x.conv, x.partner, x.name, true))
	}
	if got := w.detail(t, me).DMs; !reflect.DeepEqual(got, want) {
		t.Errorf("DM の並びがちがいます\n得た %+v\nほしい %+v", got, want)
	}
}

// openSceneHundred は、P14：チャンネルが 100 個（上限）。名前が絵文字・かな・漢字・記号入りでも、N5 の順で全部出る。
func openSceneHundred(t *testing.T) {
	ctx := context.Background()
	w := &openW{dmw: newDMW(t)}
	w.ch = channel.NewService(w.pool)
	me := w.member(t, "vvv")

	names := []string{"Zulu", "alpha", "Bravo", "charlie", "😀絵文字", "🍣", "ひらがな", "カタカナ", "漢字の部屋", "亜",
		"-dash", "_under", "!bang", "#hash", "123", "9zzz", "a b", "a-b", "a_b", "ab", "AC", "ａｂ全角", "Éclair", "zz~"}
	for i := len(names); i < 99; i++ {
		names = append(names, fmt.Sprintf("ch-%02d", i))
	}
	ids := map[string]int64{}
	private := map[string]bool{}
	for i, n := range names {
		private[n] = i%7 == 3
		ids[n] = w.openCreate(t, w.owner, n, "", private[n])
	}

	// 期待の並びは、DB の lower と並びの決まりに、名前の一覧だけを並べさせて作る。
	rows, err := w.pool.Query(ctx, `SELECT x FROM unnest($1::text[]) AS t(x) ORDER BY lower(x), x`, names)
	openMust(t, "名前の並び", err)
	var sorted []string
	for rows.Next() {
		var s string
		openMust(t, "読み取り", rows.Scan(&s))
		sorted = append(sorted, s)
	}
	openMust(t, "読み取り", rows.Err())
	if len(sorted) != 99 {
		t.Fatalf("名前の数 = %d", len(sorted))
	}

	ownerWant := []Conversation{{ID: w.general, Kind: "channel", Name: "general", IsGeneral: true, Joined: true, MemberCount: 2}}
	memberWant := []Conversation{ownerWant[0]}
	for _, n := range sorted {
		ownerWant = append(ownerWant, Conversation{ID: ids[n], Kind: "channel", Name: n, IsPrivate: private[n], Joined: true, MemberCount: 1})
		if !private[n] {
			memberWant = append(memberWant, Conversation{ID: ids[n], Kind: "channel", Name: n, MemberCount: 1})
		}
	}
	od := w.detail(t, w.owner)
	if od.ChannelCount != 100 || !od.IsOwner {
		t.Errorf("オーナー：ChannelCount = %d・IsOwner = %v", od.ChannelCount, od.IsOwner)
	}
	if !reflect.DeepEqual(od.Conversations, ownerWant) {
		t.Errorf("オーナーの一覧がちがいます\n得た %+v\nほしい %+v", od.Conversations, ownerWant)
	}
	md := w.detail(t, me)
	if md.ChannelCount != 0 || md.IsOwner {
		t.Errorf("メンバー：ChannelCount = %d・IsOwner = %v", md.ChannelCount, md.IsOwner)
	}
	if !reflect.DeepEqual(md.Conversations, memberWant) {
		t.Errorf("メンバーの一覧がちがいます\n得た %+v\nほしい %+v", md.Conversations, memberWant)
	}
}

// openSceneTwo は、P16：2 つのワークスペースで、同じ相手と両方に DM がある。開いたほうの状態・チャンネル・DM だけが出る。
func openSceneTwo(t *testing.T) {
	for _, who := range []string{"見る人がキック済み", "相手がキック済み"} {
		t.Run(who, func(t *testing.T) {
			w1 := &openW{dmw: newDMW(t)}
			me := w1.member(t, "me")
			pal := w1.member(t, "pal")
			c := mustCreate(t, w1.svc, w1.owner, "2 つ目")
			w2 := &openW{dmw: w1.dmw}
			w2.wid, w2.general = c.Workspace.ID, c.GeneralConversationID
			w2.ch = channel.NewService(w2.pool)
			w2.openLink(t, me)
			w2.openLink(t, pal)
			x := w1.startDM(t, me, pal)
			y := w2.startDM(t, me, pal)
			only2 := w2.openCreate(t, w2.owner, "only-second", "", false)

			want1 := Detail{
				Workspace:     Workspace{ID: w1.wid, Name: "DM のテスト"},
				Conversations: []Conversation{{ID: w1.general, Kind: "channel", Name: "general", IsGeneral: true, Joined: true, MemberCount: 3}},
				DMs:           []DM{w1.openPartner(t, x, pal, "pal", true)},
			}
			want2 := Detail{
				Workspace: Workspace{ID: w2.wid, Name: "2 つ目"},
				Conversations: []Conversation{
					{ID: w2.general, Kind: "channel", Name: "general", IsGeneral: true, Joined: true, MemberCount: 3},
					{ID: only2, Kind: "channel", Name: "only-second", MemberCount: 1},
				},
				DMs: []DM{w2.openPartner(t, y, pal, "pal", true)},
			}
			w1.openCheck(t, "1 つ目（前）", me, want1, nil)
			w2.openCheck(t, "2 つ目（前）", me, want2, nil)
			if who == "見る人がキック済み" {
				w2.kick(t, me)
				w1.openCheck(t, "1 つ目", me, want1, nil)
				w2.openCheck(t, "2 つ目", me, Detail{}, ErrKicked)
			} else {
				w2.kick(t, pal)
				want2.Conversations[0].MemberCount = 2
				want2.DMs[0].Partner.Active = false
				w1.openCheck(t, "1 つ目", me, want1, nil)
				w2.openCheck(t, "2 つ目", me, want2, nil)
			}
		})
	}
}

// openSceneAllFields は、P21：チャンネルと DM の、どの項目も入れちがわない（値を全部ちがえる）。
func openSceneAllFields(t *testing.T) {
	w := &openW{dmw: newDMW(t)}
	w.ch = channel.NewService(w.pool)
	me := w.member(t, "me-name")
	p1 := w.member(t, "partner-one")
	p2 := w.member(t, "partner-two")
	p3 := w.member(t, "third")
	p4 := w.member(t, "fourth") // 全員のチャンネルは 6 人
	// 人数：aa 2・bb 3・cc 4
	aa := w.openCreate(t, w.owner, "aa-name", "aa の説明", false) // 入っている
	w.openJoin(t, me, aa)
	bb := w.openCreate(t, w.owner, "bb-name", "bb の説明", true) // 入っている非公開
	w.openInvite(t, w.owner, bb, me)
	w.openInvite(t, w.owner, bb, p1)
	cc := w.openCreate(t, w.owner, "cc-name", "cc の説明", false) // 入っていない
	for _, u := range []int64{p1, p2, p3} {
		w.openJoin(t, u, cc)
	}
	d1 := w.startDM(t, me, p1)
	d2 := w.startDM(t, me, p2)
	w.send(t, d1, p1, "hi")
	w.kick(t, p2)
	// p2 がキックされたので、全員のチャンネルは 5 人、cc は 3 人。cc を 4 人に戻す。
	w.openJoin(t, p4, cc)

	want := Detail{
		Workspace: Workspace{ID: w.wid, Name: "DM のテスト"},
		Conversations: []Conversation{
			{ID: w.general, Kind: "channel", Name: "general", IsGeneral: true, Joined: true, MemberCount: 5},
			{ID: aa, Kind: "channel", Name: "aa-name", Description: "aa の説明", Joined: true, MemberCount: 2},
			{ID: bb, Kind: "channel", Name: "bb-name", Description: "bb の説明", IsPrivate: true, Joined: true, MemberCount: 3},
			{ID: cc, Kind: "channel", Name: "cc-name", Description: "cc の説明", MemberCount: 4},
		},
		DMs: []DM{
			w.openPartner(t, d1, p1, "partner-one", true),
			w.openPartner(t, d2, p2, "partner-two", false),
		},
	}
	w.openCheck(t, "メンバー", me, want, nil)
}

// --- N1：1 つの瞬間 ---

// openRace は、読み手が Get を続けて呼んでいる間に、change を rounds 回くり返し、どの答えも states のどれかであることを確かめる。
// change の 1 回は、「状態を変える手順」の並び。手順のあとに、それより後に始まった読みが終わるまで待つ
// （どの状態も、必ず 1 回は読まれるように。時間では待たない）。
func openRace(t *testing.T, w *openW, rounds int, states []openAnswer, normalize func(*Detail), steps []func()) {
	t.Helper()
	const readers = 4
	ctx := testwait.Context(t)

	var mu sync.Mutex
	reads := 0
	next := make(chan struct{}) // 1 回読むたびに閉じて、作り直す。
	seen := make([]int, len(states))
	var bad []string

	stop := make(chan struct{})
	var wg sync.WaitGroup
	for range readers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				d, err := w.svc.Get(ctx, w.viewer, w.wid)
				if err == nil && normalize != nil {
					normalize(&d)
				}
				i := slices.IndexFunc(states, func(s openAnswer) bool { return s.openMatches(d, err) })
				mu.Lock()
				reads++
				if i >= 0 {
					seen[i]++
				} else if len(bad) < 3 {
					bad = append(bad, fmt.Sprintf("エラー=%v %s", err, openShow(d)))
				}
				close(next)
				next = make(chan struct{})
				mu.Unlock()
				if ctx.Err() != nil {
					return
				}
			}
		}()
	}
	defer func() {
		close(stop)
		wg.Wait()
		if len(bad) > 0 {
			t.Errorf("「前」でも「後」でもない答えがありました（N1）：\n%s", strings.Join(bad, "\n---\n"))
		}
		for i, n := range seen {
			if n == 0 {
				t.Errorf("状態 %d の答えが 1 回も読まれていません（重なりを確かめられていない）", i)
			}
		}
		t.Logf("読んだ回数 %d、状態ごと %v", reads, seen)
	}()

	giveUp := testwait.After()
	// 今から readers+1 回読み終わるまで待つ（そのうち少なくとも 1 回は、今より後に始まった読み）。
	wait := func() {
		mu.Lock()
		target := reads + readers + 1
		for reads < target {
			ch := next
			mu.Unlock()
			select {
			case <-ch:
			case <-giveUp:
				t.Fatal("読みが進みません")
			}
			mu.Lock()
		}
		mu.Unlock()
	}
	for range rounds {
		for _, step := range steps {
			step()
			wait()
		}
	}
}

// openAnswer は、ありえる答え 1 つ。
type openAnswer struct {
	d   Detail
	err error
}

func (a openAnswer) openMatches(d Detail, err error) bool {
	if a.err != nil {
		return errors.Is(err, a.err) && reflect.DeepEqual(d, Detail{})
	}
	return err == nil && reflect.DeepEqual(openNorm(d), openNorm(a.d))
}

func TestOpenOneMoment(t *testing.T) {
	const rounds = 25

	t.Run("キックと入り直し", func(t *testing.T) {
		w := openNewW(t, openColMember)
		// 1 回目のあとは、入り直した形がずっと同じになる（チャンネルは全員のチャンネルだけに入る）。
		w.kick(t, w.viewer)
		w.openLink(t, w.viewer)
		rejoined := w.openRejoined(t)
		w.openNow(t, "始め", rejoined)
		openRace(t, w, rounds, []openAnswer{{d: rejoined}, {err: ErrKicked}}, nil, []func(){
			func() { w.kick(t, w.viewer) },
			func() { w.openLink(t, w.viewer) },
		})
	})

	t.Run("プライベートを作って削除", func(t *testing.T) {
		w := openNewW(t, openColOwner)
		base := w.openStart(t)
		with := base
		with.Conversations = slices.Clone(base.Conversations)
		openInsert(&with, Conversation{Kind: "channel", Name: "zz-temp", IsPrivate: true, Joined: true, MemberCount: 1})
		with.ChannelCount = 6
		// 作るたびに番号が変わるので、そのチャンネルの番号だけ 0 にそろえて比べる。
		normalize := func(d *Detail) {
			for i := range d.Conversations {
				if d.Conversations[i].Name == "zz-temp" {
					d.Conversations[i].ID = 0
				}
			}
		}
		var id int64
		openRace(t, w, rounds, []openAnswer{{d: base}, {d: with}}, normalize, []func(){
			func() { id = w.openCreate(t, w.owner, "zz-temp", "", true) },
			func() { w.openDelete(t, id) },
		})
	})

	t.Run("オーナーを譲って戻す", func(t *testing.T) {
		w := openNewW(t, openColMember)
		member := w.openStart(t)
		owner := member
		owner.Conversations = slices.Clone(member.Conversations)
		owner.IsOwner, owner.ChannelCount = true, 5
		openInsert(&owner, w.openPrivOut())
		openRace(t, w, rounds, []openAnswer{{d: member}, {d: owner}}, nil, []func(){
			func() { w.openTransfer(t, w.owner, w.viewer) },
			func() { w.openTransfer(t, w.viewer, w.owner) },
		})
	})
}
