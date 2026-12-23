package message

// 会話の列を開く読み（9 つ）の場面のテスト。根拠は DB 設計書「5.5」の場面の表だけで、読みの作り（SQL・組み立て）は見ていない。
// 読みを 1 つの文に作り直す前と後で、同じテストが通ることを見るためのもの。
//
//   - 表 1（見る人 × 読み。10 行 × 6 列）      … TestConvViewerTable1
//   - 表 4（V1〜V9 × 見る人 7 列）             … TestConvViewerTable4
//   - 表の全マスに、テストか理由があること      … TestConvViewerEveryCell
//   - 「スレッドの親の場面」× スレッドの 4 つ   … TestConvViewerThreadParent
//   - 断る順 R10                               … TestConvViewerRefuseOrder
//   - M7（入る読み・入らない読み、0 となし）    … TestConvViewerFields
//   - 段 5 の T6・T7                           … TestConvViewerT6・TestConvViewerT7
//   - M2（断るときは何も返さない）は、断る確かめ全部が通る convViewerCheck で見る。
//
// 状態と出来事は、製品の Service で作る（参加の行を DB に直接書かない）。利用者の行だけは、既存の tNewUser を使う
// （新規登録は、パスワードの計算と Redis が要り、この表の対象でないため）。
// 表示名の変更も users を直接書く（convViewerRename の説明）。

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// convViewerNoID は、どの表にもない大きい番号（ない会話・ないメッセージ・「最後より大きい番号」に使う）。
const convViewerNoID = int64(1) << 62

// --- 世界を作る道具 ---

type convViewerEnv struct {
	svc  *Service
	ws   *workspace.Service
	ch   *channel.Service
	inv  *invite.Service
	pool *pgxpool.Pool
}

func convViewerOpen(t *testing.T) *convViewerEnv {
	t.Helper()
	svc, ws, pool := tOpen(t)
	store := storage.NewMemory()
	svc.SetStore(store)
	return &convViewerEnv{svc: svc, ws: ws, ch: channel.NewService(pool), inv: invite.NewService(pool), pool: pool}
}

type convViewerWS struct {
	*convViewerEnv
	owner, id, general int64
	link               invite.Invite // 今の招待リンク
}

func convViewerNewWS(t *testing.T, e *convViewerEnv) *convViewerWS {
	t.Helper()
	owner := tNewUser(t, e.pool)
	c, err := e.ws.Create(context.Background(), owner, "読みの場面", tKey())
	convViewerMust(t, "ワークスペースを作る", err)
	return &convViewerWS{convViewerEnv: e, owner: owner, id: c.Workspace.ID, general: c.GeneralConversationID}
}

func convViewerMust(t *testing.T, what string, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", what, err)
	}
}

// enter は、招待リンクで参加する（入り直しも同じ道）。
// キックされた人は、キックより後に作ったリンクでしか入れない（Q-07）。使えるリンクには数の上限があるので、
// 断られたときだけ、前のリンクを無効にして作り直す。
func (w *convViewerWS) enter(t *testing.T, uid int64) invite.Joined {
	t.Helper()
	ctx := context.Background()
	got, err := w.inv.Join(ctx, uid, w.link.Token)
	if w.link.Token == "" || errors.Is(err, invite.ErrUnusable) {
		if w.link.ID != 0 {
			convViewerMust(t, "招待を無効にする", w.inv.Revoke(ctx, w.owner, w.id, w.link.ID))
		}
		in, cerr := w.inv.Create(ctx, w.owner, w.id, tKey())
		convViewerMust(t, "招待を作る", cerr)
		w.link = in.Invite
		got, err = w.inv.Join(ctx, uid, w.link.Token)
	}
	convViewerMust(t, "招待で参加する", err)
	return got
}

func (w *convViewerWS) member(t *testing.T) int64 {
	t.Helper()
	u := tNewUser(t, w.pool)
	w.enter(t, u)
	return u
}

func (w *convViewerWS) channel(t *testing.T, private bool) int64 {
	t.Helper()
	got, err := w.ch.Create(context.Background(), w.owner, w.id, "c"+tKey()[:12], "", private, tKey())
	convViewerMust(t, "チャンネルを作る", err)
	return got.Channel.ID
}

func (w *convViewerWS) dm(t *testing.T, from, to int64) int64 {
	t.Helper()
	got, err := w.ws.StartDM(context.Background(), from, w.id, to)
	convViewerMust(t, "DM を始める", err)
	return got.ConversationID
}

func (w *convViewerWS) join(t *testing.T, uid, conv int64) {
	t.Helper()
	_, err := w.ch.Join(context.Background(), uid, w.id, conv)
	convViewerMust(t, "チャンネルに入る", err)
}

func (w *convViewerWS) add(t *testing.T, conv, uid int64) {
	t.Helper()
	_, err := w.ch.Invite(context.Background(), w.owner, w.id, conv, uid)
	convViewerMust(t, "チャンネルに招待する", err)
}

func (w *convViewerWS) leaveChannel(t *testing.T, uid, conv int64) {
	t.Helper()
	left, err := w.ch.Leave(context.Background(), uid, w.id, conv)
	convViewerMust(t, "チャンネルから抜ける", err)
	if !left {
		t.Fatal("チャンネルから抜けられていません")
	}
}

// gone は、ワークスペースからいなくなる（how は "キック" か "やめる"）。
func (w *convViewerWS) gone(t *testing.T, uid int64, how string) {
	t.Helper()
	var err error
	if how == "キック" {
		_, err = w.ws.Kick(context.Background(), w.owner, w.id, uid, tKey())
	} else {
		_, err = w.ws.Leave(context.Background(), uid, w.id, tKey())
	}
	convViewerMust(t, how, err)
}

func (w *convViewerWS) deleteChannel(t *testing.T, conv int64) {
	t.Helper()
	_, err := w.ch.Delete(context.Background(), w.owner, w.id, conv)
	convViewerMust(t, "チャンネルを削除する", err)
}

func (w *convViewerWS) say(t *testing.T, uid, conv int64, body string) Message {
	t.Helper()
	got, err := w.svc.Send(context.Background(), uid, w.id, conv, body, tKey())
	convViewerMust(t, "送る", err)
	return got.Message
}

func (w *convViewerWS) reply(t *testing.T, uid, conv, parent int64, body string) Message {
	t.Helper()
	got, err := w.svc.Reply(context.Background(), uid, w.id, conv, parent, body, tKey())
	convViewerMust(t, "返信する", err)
	return got.Message
}

func (w *convViewerWS) react(t *testing.T, uid, conv, msg int64) {
	t.Helper()
	_, err := w.svc.AddReaction(context.Background(), uid, w.id, conv, msg, "👍")
	convViewerMust(t, "リアクションを付ける", err)
}

func (w *convViewerWS) read(t *testing.T, uid, conv, seq int64) {
	t.Helper()
	_, err := w.svc.Read(context.Background(), uid, w.id, conv, seq)
	convViewerMust(t, "既読にする", err)
}

// convViewerFix は、読める中身が分かっている会話。
// 本流 3 件（2 件目が親で返信 2 件）・1 件目にリアクション。通し番号は 1〜5、変わった回数は 3。
type convViewerFix struct {
	conv                   int64
	main, replies, changed []int64 // 返るはずのメッセージの番号（順番どおり）
	parent                 int64
	aroundSeq, threadSeq   int64
	lastSeq, lastChange    int64
}

func (w *convViewerWS) fill(t *testing.T, conv, author int64) convViewerFix {
	t.Helper()
	m1 := w.say(t, author, conv, "1 件目")
	m2 := w.say(t, author, conv, "親")
	r1 := w.reply(t, author, conv, m2.ID, "返信 1")
	r2 := w.reply(t, author, conv, m2.ID, "返信 2")
	m3 := w.say(t, author, conv, "3 件目")
	w.react(t, author, conv, m1.ID)
	// 変わった分は「変わった番号」の順：返信で親（番号 2）、そのあとのリアクションで 1 件目（番号 3）。返信は版が 0 で出ない。
	return convViewerFix{conv: conv, main: []int64{m1.ID, m2.ID, m3.ID}, replies: []int64{r1.ID, r2.ID}, changed: []int64{m2.ID, m1.ID},
		parent: m2.ID, aroundSeq: m2.Seq, threadSeq: r1.Seq, lastSeq: 5, lastChange: 3}
}

// convViewerEmpty は、メッセージが 1 つもない会話。
func convViewerEmpty(conv int64) convViewerFix {
	return convViewerFix{conv: conv, parent: convViewerNoID, aroundSeq: 1, threadSeq: 1}
}

// --- 9 つの読み ---

// 読みの名前は、表の列の名前（開・ま・前・後・ス・変）で始める。
var convViewerReads = []string{"開", "ま", "前", "後", "ス開", "スま", "ス前", "ス後", "変"}
var convViewerThreadReads = []string{"ス開", "スま", "ス前", "ス後"}

type convViewerGot struct {
	raw                 any // 返ってきた値そのもの（M2：断るときは、全部が空）
	err                 error
	msgs                []Message
	parent              *Message
	readSeq             *int64
	partner             *DMPartner
	lastSeq, lastChange int64
	older, newer        bool
}

// convViewerTg は、「だれが・どのワークスペースの番号で・どの会話を」読むか。
type convViewerTg struct {
	user, ws int64
	fix      convViewerFix
}

func (e *convViewerEnv) call(read string, g convViewerTg) convViewerGot {
	ctx := context.Background()
	f := g.fix
	page := func(p Page, err error) convViewerGot {
		return convViewerGot{raw: p, err: err, msgs: p.Messages, readSeq: p.ReadSeq, partner: p.DMPartner,
			lastSeq: p.LastSeq, lastChange: p.LastChange, older: p.HasOlder, newer: p.HasNewer}
	}
	thread := func(p ThreadPage, err error) convViewerGot {
		got := page(p.Page, err)
		got.raw, got.parent = p, &p.Parent
		return got
	}
	u, ws, c := g.user, g.ws, f.conv
	switch read {
	case "開":
		return page(e.svc.Latest(ctx, u, ws, c))
	case "ま":
		return page(e.svc.Around(ctx, u, ws, c, f.aroundSeq))
	case "前":
		return page(e.svc.Before(ctx, u, ws, c, convViewerNoID))
	case "後":
		return page(e.svc.After(ctx, u, ws, c, 0))
	case "ス開":
		return thread(e.svc.Thread(ctx, u, ws, c, f.parent))
	case "スま":
		return thread(e.svc.ThreadAround(ctx, u, ws, c, f.parent, f.threadSeq))
	case "ス前":
		return thread(e.svc.ThreadBefore(ctx, u, ws, c, f.parent, convViewerNoID))
	case "ス後":
		return thread(e.svc.ThreadAfter(ctx, u, ws, c, f.parent, 0))
	case "変":
		p, err := e.svc.Changes(ctx, u, ws, c, 0)
		return convViewerGot{raw: p, err: err, msgs: p.Messages, lastSeq: p.LastSeq, lastChange: p.LastChange, newer: p.HasMore}
	}
	panic("知らない読み " + read)
}

// convViewerWant は、表の 1 マスの答え。err が nil なら読める。readSeq・partner は「入る読み」に入るはずの値。
type convViewerWant struct {
	err     error
	readSeq *int64 // nil は「なし」（0 とは別）
	partner int64  // DM の相手。0 は「なし」
}

var (
	convViewerNotFound = convViewerWant{err: ErrNotFound}
	convViewerDeleted  = convViewerWant{err: ErrDeleted}
)

func convViewerMember(seq int64) convViewerWant { return convViewerWant{readSeq: &seq} }
func convViewerDM(seq, partner int64) convViewerWant {
	return convViewerWant{readSeq: &seq, partner: partner}
}

func convViewerIDs(msgs []Message) []int64 {
	ids := []int64{}
	for _, m := range msgs {
		ids = append(ids, m.ID)
	}
	return ids
}

func convViewerSeq(p *int64) string {
	if p == nil {
		return "なし"
	}
	return fmt.Sprint(*p)
}

// convViewerEmptyOnErr は M2：断るときは、メッセージ・番号・相手を 1 つも返さない。
func convViewerEmptyOnErr(t *testing.T, label string, got convViewerGot) {
	t.Helper()
	if !reflect.ValueOf(got.raw).IsZero() {
		t.Errorf("%s: M2：断ったのに、返事が空ではありません: %+v", label, got.raw)
	}
}

// convViewerArrays は M7：並びは 0 件でも nil にしない。ない時刻は nil。
func convViewerArrays(t *testing.T, label string, m Message) {
	t.Helper()
	if m.Reactions == nil || m.Attachments == nil || m.Mentions == nil {
		t.Errorf("%s: M7：並びが nil（メッセージ %d：リアクション %t・添付 %t・宛先 %t）",
			label, m.ID, m.Reactions == nil, m.Attachments == nil, m.Mentions == nil)
	}
}

// check は、1 つの読みを打って、答えと比べる。
func (e *convViewerEnv) check(t *testing.T, label, read string, g convViewerTg, want convViewerWant) {
	t.Helper()
	label = label + "/" + read
	f := g.fix
	isThread := strings.HasPrefix(read, "ス")
	wantErr := want.err
	// 読める人でも、親がない会話（空）のスレッドは「メッセージが見つからない」。
	if wantErr == nil && isThread && len(f.main) == 0 {
		wantErr = ErrMessageNotFound
	}
	got := e.call(read, g)
	if wantErr != nil {
		if !errors.Is(got.err, wantErr) {
			t.Errorf("%s: err = %v、ほしいのは %v", label, got.err, wantErr)
		}
		convViewerEmptyOnErr(t, label, got)
		return
	}
	if got.err != nil {
		t.Errorf("%s: 読めるはずが err = %v", label, got.err)
		return
	}
	ids := f.main
	switch {
	case isThread:
		ids = f.replies
	case read == "変":
		ids = f.changed
	}
	if !slices.Equal(convViewerIDs(got.msgs), ids) {
		t.Errorf("%s: メッセージ = %v、ほしいのは %v", label, convViewerIDs(got.msgs), ids)
	}
	if got.msgs == nil {
		t.Errorf("%s: M7：メッセージの並びが nil", label)
	}
	for _, m := range got.msgs {
		convViewerArrays(t, label, m)
	}
	if isThread {
		if got.parent.ID != f.parent {
			t.Errorf("%s: 親 = %d、ほしいのは %d", label, got.parent.ID, f.parent)
		}
		convViewerArrays(t, label, *got.parent)
	}
	if got.lastSeq != f.lastSeq || got.lastChange != f.lastChange {
		t.Errorf("%s: last_seq・last_change = %d・%d、ほしいのは %d・%d", label, got.lastSeq, got.lastChange, f.lastSeq, f.lastChange)
	}
	if got.older || got.newer {
		t.Errorf("%s: 先がある印 = %t・%t、ほしいのはどちらも false", label, got.older, got.newer)
	}
	// どこまで読んだかは、本流の開く・まわりだけ。
	var wantRead *int64
	if read == "開" || read == "ま" {
		wantRead = want.readSeq
	}
	if (got.readSeq == nil) != (wantRead == nil) || (wantRead != nil && *got.readSeq != *wantRead) {
		t.Errorf("%s: どこまで読んだか = %s、ほしいのは %s", label, convViewerSeq(got.readSeq), convViewerSeq(wantRead))
	}
	// DM の相手は、開く・まわりだけ（スレッドの開く・まわりは、内側の処理が読む。表 3 の E15）。
	var wantPartner, gotPartner int64
	if read == "開" || read == "ま" || read == "ス開" || read == "スま" {
		wantPartner = want.partner
	}
	if got.partner != nil {
		gotPartner = got.partner.ID
	}
	if gotPartner != wantPartner {
		t.Errorf("%s: DM の相手 = %d、ほしいのは %d", label, gotPartner, wantPartner)
	}
}

// checkAll は、9 つの読みが、どれも同じ答えになることを見る（表 4「答えは、どの読みも同じ」）。
func (e *convViewerEnv) checkAll(t *testing.T, label string, g convViewerTg, want convViewerWant) {
	t.Helper()
	for _, r := range convViewerReads {
		e.check(t, label, r, g, want)
	}
}

// --- 表 1：見る人 × 読み ---

var convViewerT1Cols = []string{"開", "ま", "前", "後", "ス", "変"}

// マスの言葉は、設計書の表 1 の言葉のまま。「開と同じ」は開の言葉を入れる。
const (
	cvRead    = "読める"
	cvMark    = "読める・どこまで読んだか"
	cvMarkDM  = "読める・どこまで読んだか・相手"
	cvNoMark  = "読める・どこまで読んだかはなし"
	cvMissing = "見つからない"
	cvGone    = "削除された"
)

func convViewerRow(open, rest string) []string {
	return []string{open, open, rest, rest, rest, rest}
}

var convViewerT1 = []struct {
	row   string
	cells []string
}{
	{"人1a", convViewerRow(cvMark, cvRead)},
	{"人1b", convViewerRow(cvMarkDM, cvRead)},
	{"人2", convViewerRow(cvNoMark, cvRead)},
	{"人3", convViewerRow(cvMissing, cvMissing)},
	{"人4a", convViewerRow(cvGone, cvGone)},
	{"人4b", convViewerRow(cvGone, cvGone)},
	{"人4c", convViewerRow(cvGone, cvGone)},
	{"人5a", convViewerRow(cvMissing, cvMissing)},
	{"人5b", convViewerRow(cvMissing, cvMissing)},
	{"人6", convViewerRow(cvMissing, cvMissing)},
}

// convViewerScene は、表 1 の 1 行に当たる、具体的な人と会話。
type convViewerScene struct {
	name    string
	tg      convViewerTg
	readSeq int64 // 読めて入っている人の「どこまで読んだか」
	partner int64
}

func convViewerT1Scenes(t *testing.T, e *convViewerEnv) map[string][]convViewerScene {
	t.Helper()
	w := convViewerNewWS(t, e)
	out := map[string][]convViewerScene{}
	put := func(row, name string, user int64, fix convViewerFix, readSeq, partner int64) {
		out[row] = append(out[row], convViewerScene{name: name, tg: convViewerTg{user: user, ws: w.id, fix: fix}, readSeq: readSeq, partner: partner})
	}

	// 人1a：入ったあと何も読んでいない（0）・途中・最後。
	zero, mid, last := w.member(t), w.member(t), w.member(t)
	peek := w.member(t) // のぞくだけの人
	pub := w.channel(t, false)
	priv := w.channel(t, true)
	for _, u := range []int64{zero, mid, last} {
		w.join(t, u, pub)
		w.add(t, priv, u)
	}
	// 痕跡のある人：入って、リアクションを付け、自分宛てに呼ばれてから抜ける。
	traced := w.member(t)
	w.join(t, traced, pub)
	pubFix := w.fill(t, pub, w.owner)
	w.react(t, traced, pub, pubFix.main[0])
	// 痕跡のリアクションで版が 1 つ進む（1 件目が、番号 4 で変わった分の後ろへ）。
	pubFix.lastChange = 4
	login := convViewerLogin(t, e, traced)
	_, err := e.svc.EditWith(context.Background(), w.owner, w.id, pub, pubFix.main[2], "@"+login+" 見て", 0, MentionInput{IDs: []string{login}})
	convViewerMust(t, "自分宛てを足す", err)
	pubFix.changed = []int64{pubFix.main[1], pubFix.main[0], pubFix.main[2]}
	pubFix.lastChange = 5
	w.leaveChannel(t, traced, pub)
	privFix := w.fill(t, priv, w.owner)
	w.read(t, mid, pub, 2)
	w.read(t, last, pub, pubFix.lastSeq)
	put("人1a", "パブリック・0", zero, pubFix, 0, 0)
	put("人1a", "パブリック・途中", mid, pubFix, 2, 0)
	put("人1a", "パブリック・最後", last, pubFix, pubFix.lastSeq, 0)
	put("人1a", "プライベート・0", zero, privFix, 0, 0)

	// 人1a：全員のチャンネルに入り直した人（どこまで読んだか＝入り直したときの最後の番号）。
	back := w.member(t)
	genFix := w.fill(t, w.general, w.owner)
	w.gone(t, back, "キック")
	w.enter(t, back)
	put("人1a", "全員のチャンネルに入り直し", back, genFix, genFix.lastSeq, 0)

	// 人1b：自分が始めた DM・相手が始めた空の DM・入り直した DM。
	a, b := w.member(t), w.member(t)
	dmFix := w.fill(t, w.dm(t, a, b), a)
	put("人1b", "自分が始めた", a, dmFix, 0, b)
	put("人1b", "相手の側", b, dmFix, 0, a)
	c, d := w.member(t), w.member(t)
	put("人1b", "相手が始めた空の DM", d, convViewerEmpty(w.dm(t, c, d)), 0, c)
	r := w.member(t)
	rFix := w.fill(t, w.dm(t, w.owner, r), w.owner)
	w.read(t, r, rFix.conv, 2)
	w.gone(t, r, "やめる")
	w.enter(t, r)
	put("人1b", "入り直し", r, rFix, 2, w.owner)

	// 人2：のぞいているだけ・痕跡あり・入り直したがまだ入っていない。
	rejoined := w.member(t)
	w.join(t, rejoined, pub)
	w.gone(t, rejoined, "キック")
	w.enter(t, rejoined)
	put("人2", "はじめてのぞく", peek, pubFix, 0, 0)
	put("人2", "痕跡あり", traced, pubFix, 0, 0)
	put("人2", "入り直して未参加", rejoined, pubFix, 0, 0)

	// 人3：入っていないプライベート・ほかの 2 人の DM（オーナーもふくむ。オーナーは作ったチャンネルから抜けてから読む）。
	left := w.channel(t, true)
	keeper := w.member(t)
	w.add(t, left, keeper)
	leftFix := w.fill(t, left, w.owner)
	w.leaveChannel(t, w.owner, left)
	put("人3", "メンバー・プライベート", peek, privFix, 0, 0)
	put("人3", "オーナー・プライベート", w.owner, leftFix, 0, 0)
	put("人3", "メンバー・ほかの 2 人の DM", peek, dmFix, 0, 0)
	put("人3", "オーナー・ほかの 2 人の DM", w.owner, dmFix, 0, 0)

	// 人4：削除されたチャンネル（今のメンバー）。4a 入っていた・4b 入っていなかったプライベート・4c 入っていなかったパブリック。
	delPub, delPriv := w.channel(t, false), w.channel(t, true)
	inUser := w.member(t)
	w.join(t, inUser, delPub)
	w.add(t, delPriv, inUser)
	exitKick, exitQuit := w.member(t), w.member(t)
	delPubFix := w.fill(t, delPub, w.owner)
	delPrivFix := w.fill(t, delPriv, w.owner)
	for _, u := range []int64{exitKick, exitQuit} {
		w.join(t, u, delPub)
		w.add(t, delPriv, u)
	}
	w.deleteChannel(t, delPub)
	w.deleteChannel(t, delPriv)
	put("人4a", "パブリック", inUser, delPubFix, 0, 0)
	put("人4a", "プライベート", inUser, delPrivFix, 0, 0)
	put("人4a", "オーナー", w.owner, delPrivFix, 0, 0)
	put("人4b", "入っていなかったプライベート", peek, delPrivFix, 0, 0)
	put("人4c", "入っていなかったパブリック", peek, delPubFix, 0, 0)

	// 人5：やめた・キックされた（5a は今あるチャンネルと DM、5b は削除されたチャンネル）。
	outKick, outQuit := w.member(t), w.member(t)
	for _, u := range []int64{outKick, outQuit} {
		w.join(t, u, pub)
		w.add(t, priv, u)
	}
	outDM := w.fill(t, w.dm(t, w.owner, outKick), w.owner)
	w.gone(t, outKick, "キック")
	w.gone(t, outQuit, "やめる")
	w.gone(t, exitKick, "キック")
	w.gone(t, exitQuit, "やめる")
	for name, u := range map[string]int64{"キック": outKick, "やめる": outQuit} {
		put("人5a", name+"・パブリック", u, pubFix, 0, 0)
		put("人5a", name+"・プライベート", u, privFix, 0, 0)
	}
	put("人5a", "キック・DM", outKick, outDM, 0, 0)
	for name, u := range map[string]int64{"キック": exitKick, "やめる": exitQuit} {
		put("人5b", name+"・パブリック", u, delPubFix, 0, 0)
		put("人5b", name+"・プライベート", u, delPrivFix, 0, 0)
	}

	// 人6：入ったことがない・会話がない・ほかのワークスペースの番号を組み合わせた。
	never := tNewUser(t, e.pool)
	other := convViewerNewWS(t, e)
	otherFix := other.fill(t, other.general, other.owner)
	put("人6", "入ったことがない", never, pubFix, 0, 0)
	noConv := pubFix
	noConv.conv = convViewerNoID
	put("人6", "会話がない", mid, noConv, 0, 0)
	put("人6", "ほかのワークスペースの会話", mid, otherFix, 0, 0)
	out["人6"] = append(out["人6"], convViewerScene{name: "ほかのワークスペースの番号", tg: convViewerTg{user: mid, ws: other.id, fix: pubFix}})
	return out
}

func convViewerLogin(t *testing.T, e *convViewerEnv, uid int64) string {
	t.Helper()
	var login string
	convViewerMust(t, "ログインの ID を読む", e.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, uid).Scan(&login))
	return login
}

func TestConvViewerTable1(t *testing.T) {
	e := convViewerOpen(t)
	scenes := convViewerT1Scenes(t, e) // 読むだけなので、全部のマスで 1 つの世界を使う
	for _, row := range convViewerT1 {
		for i, col := range convViewerT1Cols {
			cell := row.cells[i]
			t.Run("表1/"+row.row+"/"+col, func(t *testing.T) {
				t.Parallel()
				if len(scenes[row.row]) == 0 {
					t.Fatal("場面がありません")
				}
				reads := []string{col}
				if col == "ス" {
					reads = convViewerThreadReads
				}
				for _, s := range scenes[row.row] {
					var want convViewerWant
					switch cell {
					case cvMissing:
						want = convViewerNotFound
					case cvGone:
						want = convViewerDeleted
					case cvMark:
						want = convViewerMember(s.readSeq)
					case cvMarkDM:
						want = convViewerDM(s.readSeq, s.partner)
					case cvRead:
						want = convViewerWant{partner: s.partner}
					case cvNoMark:
					default:
						t.Fatalf("知らないマスの言葉 %q", cell)
					}
					for _, r := range reads {
						e.check(t, s.name, r, s.tg, want)
					}
				}
			})
		}
	}
}

// --- 表 4：見る人自身に起きる出来事 × 見る人 ---

var convViewerT4Cols = []string{"人1a", "人1b", "人2", "人3", "人4", "人5", "人6"}
var convViewerT4Rows = []string{"V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9"}

// convViewerCell は、表 4 の 1 マス。run（テスト）か why（テストにできない理由）の、どちらか一方を持つ。
type convViewerCell struct {
	run func(t *testing.T, e *convViewerEnv)
	why string
	// serial は、DB の行に鍵をかけて順番を作るマス。ほかと並べない。
	serial bool
}

// convViewerState は、表 4 の 1 列の状態を、新しい世界で作ったもの。
type convViewerState struct {
	w    *convViewerWS
	user int64
	tg   convViewerTg
	conv int64
	now  convViewerWant // 出来事の前の答え
}

func convViewerNewState(t *testing.T, w *convViewerWS, user int64, fix convViewerFix, now convViewerWant) convViewerState {
	return convViewerState{w: w, user: user, conv: fix.conv, tg: convViewerTg{user: user, ws: w.id, fix: fix}, now: now}
}

// convViewerStates は、列の状態を作る。人3 は「プライベート」と「ほかの 2 人の DM」の 2 つ。
func convViewerStates(t *testing.T, e *convViewerEnv, col string) []convViewerState {
	t.Helper()
	w := convViewerNewWS(t, e)
	var user int64
	if col == "人6" {
		user = tNewUser(t, e.pool)
	} else {
		user = w.member(t)
	}
	one := func(fix convViewerFix, now convViewerWant) []convViewerState {
		return []convViewerState{convViewerNewState(t, w, user, fix, now)}
	}
	switch col {
	case "人1a":
		c := w.channel(t, false)
		w.join(t, user, c)
		return one(w.fill(t, c, w.owner), convViewerMember(0))
	case "人1b":
		return one(w.fill(t, w.dm(t, w.owner, user), w.owner), convViewerDM(0, w.owner))
	case "人2":
		return one(w.fill(t, w.channel(t, false), w.owner), convViewerWant{})
	case "人3":
		p := w.fill(t, w.channel(t, true), w.owner)
		x := w.member(t)
		d := w.fill(t, w.dm(t, w.owner, x), w.owner)
		return []convViewerState{
			convViewerNewState(t, w, user, p, convViewerNotFound),
			convViewerNewState(t, w, user, d, convViewerNotFound),
		}
	case "人4":
		c := w.channel(t, true)
		w.add(t, c, user)
		fix := w.fill(t, c, w.owner)
		w.deleteChannel(t, c)
		return one(fix, convViewerDeleted)
	case "人5":
		c := w.channel(t, false)
		w.join(t, user, c)
		fix := w.fill(t, c, w.owner)
		w.gone(t, user, "キック")
		return one(fix, convViewerNotFound)
	case "人6":
		return one(w.fill(t, w.channel(t, false), w.owner), convViewerNotFound)
	}
	t.Fatalf("知らない列 %s", col)
	return nil
}

// convViewerEach は、列の状態ごとに「前の答え → 出来事 → あとの答え」を確かめる。
func convViewerEach(col string, event func(t *testing.T, s *convViewerState) convViewerWant) convViewerCell {
	return convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		for i, s := range convViewerStates(t, e, col) {
			label := fmt.Sprintf("%s の %d つ目", col, i+1)
			e.checkAll(t, label+"・前", s.tg, s.now)
			after := event(t, &s)
			e.checkAll(t, label+"・後", s.tg, after)
		}
	}}
}

// convViewerRefused は、「起きない・断られて変わらない」マス。op は、その操作を打つ。
func convViewerRefused(col string, op func(s *convViewerState) error) convViewerCell {
	return convViewerEach(col, func(t *testing.T, s *convViewerState) convViewerWant {
		t.Helper()
		if err := op(s); err == nil {
			t.Error("断られるはずの操作が通りました")
		}
		return s.now
	})
}

func convViewerJoinOp(s *convViewerState) error {
	_, err := s.w.ch.Join(context.Background(), s.user, s.w.id, s.conv)
	return err
}

func convViewerInviteOp(s *convViewerState) error {
	_, err := s.w.ch.Invite(context.Background(), s.w.owner, s.w.id, s.conv, s.user)
	return err
}

func convViewerLeaveOp(s *convViewerState) error {
	_, err := s.w.ch.Leave(context.Background(), s.user, s.w.id, s.conv)
	return err
}

func convViewerReadOp(s *convViewerState) error {
	_, err := s.w.svc.Read(context.Background(), s.user, s.w.id, s.conv, s.tg.fix.lastSeq)
	return err
}

func convViewerTransferOp(s *convViewerState) error {
	_, err := s.w.ws.TransferOwner(context.Background(), s.w.owner, s.w.id, s.user, tKey())
	return err
}

func convViewerGrid() map[string]map[string]convViewerCell {
	g := map[string]map[string]convViewerCell{}
	for _, r := range convViewerT4Rows {
		g[r] = map[string]convViewerCell{}
	}

	// V1：チャンネルに入る・招待される
	g["V1"]["人1a"] = convViewerEach("人1a", func(t *testing.T, s *convViewerState) convViewerWant {
		already, err := s.w.ch.Join(context.Background(), s.user, s.w.id, s.conv)
		convViewerMust(t, "もう一度入る", err)
		if !already {
			t.Error("already = false")
		}
		return s.now
	})
	g["V1"]["人1b"] = convViewerEach("人1b", func(t *testing.T, s *convViewerState) convViewerWant {
		if convViewerJoinOp(s) == nil || convViewerInviteOp(s) == nil {
			t.Error("DM に入る・招待する操作が通りました")
		}
		return s.now
	})
	g["V1"]["人2"] = convViewerEach("人2", func(t *testing.T, s *convViewerState) convViewerWant {
		s.w.join(t, s.user, s.conv)
		return convViewerMember(s.tg.fix.lastSeq)
	})
	g["V1"]["人3"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		states := convViewerStates(t, e, "人3")
		p, d := states[0], states[1]
		p.w.add(t, p.conv, p.user)
		e.checkAll(t, "プライベートに招待", p.tg, convViewerMember(p.tg.fix.lastSeq))
		if convViewerInviteOp(&d) == nil || convViewerJoinOp(&d) == nil {
			t.Error("ほかの 2 人の DM への招待・参加が通りました")
		}
		e.checkAll(t, "ほかの 2 人の DM", d.tg, convViewerNotFound)
	}}
	g["V1"]["人4"] = convViewerEach("人4", func(t *testing.T, s *convViewerState) convViewerWant {
		if convViewerJoinOp(s) == nil || convViewerInviteOp(s) == nil {
			t.Error("削除されたチャンネルに入れました")
		}
		return s.now
	})
	g["V1"]["人5"] = convViewerRefused("人5", convViewerJoinOp)
	g["V1"]["人6"] = convViewerRefused("人6", convViewerJoinOp)

	// V2：チャンネルから抜ける
	g["V2"]["人1a"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		w := convViewerNewWS(t, e)
		u := w.member(t)
		tg := func(f convViewerFix) convViewerTg { return convViewerTg{user: u, ws: w.id, fix: f} }
		gen := w.fill(t, w.general, w.owner)
		pub, priv := w.channel(t, false), w.channel(t, true)
		w.join(t, u, pub)
		w.add(t, priv, u)
		pubFix, privFix := w.fill(t, pub, w.owner), w.fill(t, priv, w.owner)
		if _, err := w.ch.Leave(context.Background(), u, w.id, w.general); !errors.Is(err, channel.ErrGeneral) {
			t.Errorf("全員のチャンネルから抜ける: err = %v", err)
		}
		e.checkAll(t, "全員のチャンネル", tg(gen), convViewerMember(0))
		w.leaveChannel(t, u, pub)
		e.checkAll(t, "パブリック", tg(pubFix), convViewerWant{})
		w.leaveChannel(t, u, priv)
		e.checkAll(t, "プライベート", tg(privFix), convViewerNotFound)
	}}
	unchanged := func(col string) convViewerCell {
		return convViewerEach(col, func(t *testing.T, s *convViewerState) convViewerWant {
			// 抜けるものがないので（DM は抜けられない）、断られても「何もしない」でもよい。抜けた、にはならないことだけを見る。
			if left, _ := s.w.ch.Leave(context.Background(), s.user, s.w.id, s.conv); left {
				t.Error("入っていないのに left = true")
			}
			return s.now
		})
	}
	for _, col := range []string{"人1b", "人2", "人3", "人4", "人5", "人6"} {
		g["V2"][col] = unchanged(col)
	}

	// V3：ワークスペースをやめる・キックされる
	leaves := func(col string) convViewerCell {
		return convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
			for _, how := range []string{"キック", "やめる"} {
				for i, s := range convViewerStates(t, e, col) {
					label := fmt.Sprintf("%s・%d つ目", how, i+1)
					e.checkAll(t, label+"・前", s.tg, s.now)
					s.w.gone(t, s.user, how)
					e.checkAll(t, label+"・後", s.tg, convViewerNotFound)
				}
			}
		}}
	}
	for _, col := range []string{"人1b", "人2", "人3", "人4"} {
		g["V3"][col] = leaves(col)
	}
	g["V3"]["人1a"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		leaves("人1a").run(t, e)
		// オーナーは、先に譲ってからやめる。
		w := convViewerNewWS(t, e)
		next := w.member(t)
		c := w.channel(t, false)
		tg := convViewerTg{user: w.owner, ws: w.id, fix: w.fill(t, c, w.owner)}
		if _, err := w.ws.Leave(context.Background(), w.owner, w.id, tKey()); !errors.Is(err, workspace.ErrOwnerCannotLeave) {
			t.Errorf("オーナーがやめる: err = %v", err)
		}
		e.checkAll(t, "オーナー・譲る前", tg, convViewerMember(0))
		_, err := w.ws.TransferOwner(context.Background(), w.owner, w.id, next, tKey())
		convViewerMust(t, "オーナーを譲る", err)
		w.gone(t, w.owner, "やめる")
		e.checkAll(t, "元オーナー", tg, convViewerNotFound)
	}}
	g["V3"]["人5"] = convViewerEach("人5", func(t *testing.T, s *convViewerState) convViewerWant {
		// もうキックされた人へのキックは、何も変えずに成功することがある（2 回押し）。答えが変わらないことを見る。
		_, _ = s.w.ws.Kick(context.Background(), s.w.owner, s.w.id, s.user, tKey())
		if _, err := s.w.ws.Leave(context.Background(), s.user, s.w.id, tKey()); err == nil {
			t.Error("キックされた人の「やめる」が通りました")
		}
		return s.now
	})
	g["V3"]["人6"] = convViewerEach("人6", func(t *testing.T, s *convViewerState) convViewerWant {
		_, kickErr := s.w.ws.Kick(context.Background(), s.w.owner, s.w.id, s.user, tKey())
		_, leaveErr := s.w.ws.Leave(context.Background(), s.user, s.w.id, tKey())
		if kickErr == nil || leaveErr == nil {
			t.Errorf("いない人のキック・やめるが通りました: %v・%v", kickErr, leaveErr)
		}
		return s.now
	})

	// V4：ワークスペースに入る・入り直す
	again := func(col string) convViewerCell {
		return convViewerEach(col, func(t *testing.T, s *convViewerState) convViewerWant {
			if got := s.w.enter(t, s.user); !got.AlreadyMember {
				t.Error("AlreadyMember = false")
			}
			return s.now
		})
	}
	for _, col := range []string{"人1a", "人1b", "人2", "人3", "人4"} {
		g["V4"][col] = again(col)
	}
	// 入り直し（人5）と、はじめての参加（人6）。行き先ごとの答えを、同じ世界で見る。
	arrive := func(rejoin bool, how string) func(t *testing.T, e *convViewerEnv) {
		return func(t *testing.T, e *convViewerEnv) {
			w := convViewerNewWS(t, e)
			var u int64
			if rejoin {
				u = w.member(t)
			} else {
				u = tNewUser(t, e.pool)
			}
			tg := func(f convViewerFix) convViewerTg { return convViewerTg{user: u, ws: w.id, fix: f} }
			pub, priv, del := w.channel(t, false), w.channel(t, true), w.channel(t, false)
			if rejoin {
				w.join(t, u, pub)
				w.add(t, priv, u)
				w.join(t, u, del)
			}
			gen, pubFix, privFix, delFix := w.fill(t, w.general, w.owner), w.fill(t, pub, w.owner), w.fill(t, priv, w.owner), w.fill(t, del, w.owner)
			x := w.member(t)
			others := w.fill(t, w.dm(t, w.owner, x), w.owner)
			var dmFix convViewerFix
			if rejoin {
				dmFix = w.fill(t, w.dm(t, w.owner, u), w.owner)
				w.read(t, u, dmFix.conv, 2)
				w.gone(t, u, how)
			}
			w.deleteChannel(t, del)
			// いない間の発言も、入り直した人の「どこまで読んだか」にふくまれる。
			m := w.say(t, w.owner, w.general, "いない間")
			gen.main, gen.lastSeq = append(gen.main, m.ID), gen.lastSeq+1
			e.checkAll(t, "参加の前", tg(gen), convViewerNotFound)
			w.enter(t, u)
			e.checkAll(t, "全員のチャンネル", tg(gen), convViewerMember(gen.lastSeq))
			e.checkAll(t, "パブリック", tg(pubFix), convViewerWant{})
			e.checkAll(t, "プライベート", tg(privFix), convViewerNotFound)
			e.checkAll(t, "削除されたチャンネル", tg(delFix), convViewerDeleted)
			e.checkAll(t, "ほかの 2 人の DM", tg(others), convViewerNotFound)
			if rejoin {
				e.checkAll(t, "前の DM", tg(dmFix), convViewerDM(2, w.owner))
			}
		}
	}
	g["V4"]["人5"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		arrive(true, "キック")(t, e)
		arrive(true, "やめる")(t, e)
	}}
	g["V4"]["人6"] = convViewerCell{run: arrive(false, "")}

	// V5：自分の既読が進む
	g["V5"]["人1a"] = convViewerEach("人1a", func(t *testing.T, s *convViewerState) convViewerWant {
		s.w.read(t, s.user, s.conv, 3)
		return convViewerMember(3)
	})
	g["V5"]["人1b"] = convViewerEach("人1b", func(t *testing.T, s *convViewerState) convViewerWant {
		s.w.read(t, s.user, s.conv, 3)
		return convViewerDM(3, s.w.owner)
	})
	g["V5"]["人2"] = convViewerEach("人2", func(t *testing.T, s *convViewerState) convViewerWant {
		got, err := s.w.svc.Read(context.Background(), s.user, s.w.id, s.conv, 3)
		convViewerMust(t, "のぞいている人の既読", err)
		if got.Joined || got.Changed {
			t.Errorf("何か変わりました: %+v", got)
		}
		return s.now
	})
	for _, col := range []string{"人3", "人4", "人6"} {
		g["V5"][col] = convViewerRefused(col, convViewerReadOp)
	}
	g["V5"]["人5"] = convViewerCell{serial: true, run: func(t *testing.T, e *convViewerEnv) {
		convViewerRefused("人5", convViewerReadOp).run(t, e)
		convViewerReadRacesKick(t, e)
	}}

	// V6：オーナーを譲られる・譲る
	for _, col := range []string{"人1a", "人1b", "人2", "人3", "人4"} {
		g["V6"][col] = convViewerEach(col, func(t *testing.T, s *convViewerState) convViewerWant {
			convViewerMust(t, "オーナーを譲られる", convViewerTransferOp(s))
			e := s.w.convViewerEnv
			e.checkAll(t, "譲られたあと", s.tg, s.now)
			// 譲り返す（見る人が「譲る」側）。
			_, err := s.w.ws.TransferOwner(context.Background(), s.user, s.w.id, s.w.owner, tKey())
			convViewerMust(t, "オーナーを譲る", err)
			return s.now
		})
	}
	g["V6"]["人5"] = convViewerRefused("人5", convViewerTransferOp)
	g["V6"]["人6"] = convViewerRefused("人6", convViewerTransferOp)

	// V7：自分の表示名が変わる
	g["V7"]["人1a"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) { convViewerRenamed(t, e, "人1a") }}
	g["V7"]["人1b"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) { convViewerRenamed(t, e, "人1b") }}
	g["V7"]["人2"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) { convViewerRenamed(t, e, "人2") }}
	for _, col := range []string{"人3", "人4", "人5", "人6"} {
		g["V7"][col] = convViewerEach(col, func(t *testing.T, s *convViewerState) convViewerWant {
			convViewerRename(t, s.w.convViewerEnv, s.user, "新しい名前")
			return s.now
		})
	}

	// V8：そのチャンネルが削除される
	deleteOp := func(s *convViewerState) (channel.Deleted, error) {
		return s.w.ch.Delete(context.Background(), s.w.owner, s.w.id, s.conv)
	}
	g["V8"]["人1a"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		s := convViewerStates(t, e, "人1a")[0]
		gen := convViewerTg{user: s.user, ws: s.w.id, fix: s.w.fill(t, s.w.general, s.w.owner)}
		if _, err := s.w.ch.Delete(context.Background(), s.w.owner, s.w.id, s.w.general); !errors.Is(err, channel.ErrGeneral) {
			t.Errorf("全員のチャンネルの削除: err = %v", err)
		}
		e.checkAll(t, "全員のチャンネル", gen, convViewerMember(0))
		s.w.deleteChannel(t, s.conv)
		e.checkAll(t, "削除のあと", s.tg, convViewerDeleted)
	}}
	g["V8"]["人1b"] = convViewerRefused("人1b", func(s *convViewerState) error { _, err := deleteOp(s); return err })
	g["V8"]["人2"] = convViewerEach("人2", func(t *testing.T, s *convViewerState) convViewerWant {
		s.w.deleteChannel(t, s.conv)
		return convViewerDeleted
	})
	g["V8"]["人3"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		states := convViewerStates(t, e, "人3")
		p, d := states[0], states[1]
		e.checkAll(t, "プライベート・前", p.tg, convViewerNotFound)
		p.w.deleteChannel(t, p.conv)
		e.checkAll(t, "プライベート・後", p.tg, convViewerDeleted)
		if _, err := deleteOp(&d); err == nil {
			t.Error("ほかの 2 人の DM を削除できました")
		}
		e.checkAll(t, "ほかの 2 人の DM", d.tg, convViewerNotFound)
	}}
	g["V8"]["人4"] = convViewerEach("人4", func(t *testing.T, s *convViewerState) convViewerWant {
		got, err := deleteOp(s)
		convViewerMust(t, "もう一度削除する", err)
		if !got.Already {
			t.Error("Already = false")
		}
		return s.now
	})
	for _, col := range []string{"人5", "人6"} {
		g["V8"][col] = convViewerEach(col, func(t *testing.T, s *convViewerState) convViewerWant {
			s.w.deleteChannel(t, s.conv)
			return convViewerNotFound
		})
	}

	// V9：まだない番号を読んでいて、ほかの人がその番号の会話を作る
	g["V9"]["人1a"] = convViewerCell{why: "起きない：会話がまだないので、その会話に入っている状態を作れない（入る操作は、会話の番号があって初めて打てる）"}
	g["V9"]["人1b"] = convViewerCell{why: "起きない：会話がまだないので、DM の本人という状態を作れない"}
	g["V9"]["人2"] = convViewerCell{why: "起きない：のぞく相手の会話がまだない。パブリックができたあとに読めることは、表 3 の E14 の場面"}
	g["V9"]["人4"] = convViewerCell{why: "起きない：できたばかりの会話は削除されていない。削除は作ったあとの別の出来事（V8）"}
	g["V9"]["人3"] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
		w := convViewerNewWS(t, e)
		u, x := w.member(t), w.member(t)
		convViewerBorn(t, e, "プライベート", u, w.id, func() int64 { return w.channel(t, true) })
		// DM は同じ 2 人だと前のものが返るので、毎回新しい相手と始める。
		convViewerBorn(t, e, "ほかの 2 人の DM", u, w.id, func() int64 { return w.dm(t, x, w.member(t)) })
	}}
	for _, col := range []string{"人5", "人6"} {
		g["V9"][col] = convViewerCell{run: func(t *testing.T, e *convViewerEnv) {
			w := convViewerNewWS(t, e)
			var u int64
			if col == "人5" {
				u = w.member(t)
				w.gone(t, u, "キック")
			} else {
				u = tNewUser(t, e.pool)
			}
			convViewerBorn(t, e, "パブリック", u, w.id, func() int64 { return w.channel(t, false) })
		}}
	}
	return g
}

// convViewerBorn は、まだない番号を読んでから、その番号の会話ができるようにして、もう一度読む。
// 番号は選べないので、次に使われそうな番号を先にまとめて読み、作った会話がその中に入るまでくり返す
// （ほかのテストが同じ時に会話を作ると、番号が先へ進むため）。
func convViewerBorn(t *testing.T, e *convViewerEnv, label string, user, wsID int64, create func() int64) {
	t.Helper()
	const ahead = 20
	ctx := testwait.Context(t)
	for ctx.Err() == nil {
		var last int64
		convViewerMust(t, "今の番号", e.pool.QueryRow(ctx,
			`SELECT COALESCE(pg_sequence_last_value(pg_get_serial_sequence('conversations', 'id')::regclass), 0)`).Scan(&last))
		for id := last + 1; id <= last+ahead; id++ {
			e.check(t, label+"・できる前", "開", convViewerTg{user: user, ws: wsID, fix: convViewerEmpty(id)}, convViewerNotFound)
		}
		id := create()
		if id > last && id <= last+ahead {
			e.checkAll(t, label+"・できたあと", convViewerTg{user: user, ws: wsID, fix: convViewerEmpty(id)}, convViewerNotFound)
			return
		}
	}
	t.Fatal("読んだ番号の範囲に、会話を作れませんでした")
}

// convViewerReadRacesKick は、V5 の例外：DM の既読が確かめを通ったあとにキックが確定すると、行が残るので進むことがある。
// 自分の行に鍵をかけて、既読をそこで待たせ、その間にキックする。
func convViewerReadRacesKick(t *testing.T, e *convViewerEnv) {
	t.Helper()
	w := convViewerNewWS(t, e)
	u := w.member(t)
	fix := w.fill(t, w.dm(t, w.owner, u), w.owner)
	tg := convViewerTg{user: u, ws: w.id, fix: fix}
	h := edNewHolder(t, e.pool, `SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE`, fix.conv, u)
	h.begin(t, "既読")
	done := make(chan error, 1)
	go func() {
		_, err := e.svc.Read(context.Background(), u, w.id, fix.conv, 3)
		done <- err
	}()
	ch := edWatch(h, done)
	h.waitSeen(t, "既読", func() (string, bool) {
		select {
		case err := <-ch:
			return fmt.Sprint(err), true
		default:
			return "", false
		}
	})
	w.gone(t, u, "キック")
	h.rollback(t)
	convViewerMust(t, "確かめを通ったあとの既読", <-ch)
	e.checkAll(t, "キックのあと", tg, convViewerNotFound)
	w.enter(t, u)
	e.checkAll(t, "入り直したあと", tg, convViewerDM(3, w.owner))
}

// 表示名の変更は users の行を直接書く（profile は message を取り込むので、このパッケージのテストからは呼べない）。
func convViewerRename(t *testing.T, e *convViewerEnv, uid int64, name string) {
	t.Helper()
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET display_name = $2 WHERE id = $1`, uid, name)
	convViewerMust(t, "表示名を変える", err)
}

// convViewerRenamed は V7 の読める列：自分の行・自分のリアクション・宛先に出る自分の名前が、どの読みでも新しくなる。
func convViewerRenamed(t *testing.T, e *convViewerEnv, col string) {
	t.Helper()
	ctx := context.Background()
	w := convViewerNewWS(t, e)
	u := w.member(t)
	login := convViewerLogin(t, e, u)
	var conv int64
	if col == "人1b" {
		conv = w.dm(t, w.owner, u)
	} else {
		conv = w.channel(t, false)
		w.join(t, u, conv)
	}
	call := func(body string) (string, MentionInput) {
		return "@" + login + " " + body, MentionInput{IDs: []string{login}}
	}
	mine := w.say(t, u, conv, "自分の発言")
	body, m := call("本流で呼ぶ")
	parent, err := e.svc.SendWith(ctx, w.owner, w.id, conv, body, tKey(), m)
	convViewerMust(t, "呼んで送る", err)
	body, m = call("返信で呼ぶ")
	_, err = e.svc.ReplyWith(ctx, w.owner, w.id, conv, parent.Message.ID, body, tKey(), m)
	convViewerMust(t, "呼んで返信する", err)
	w.reply(t, u, conv, parent.Message.ID, "自分の返信")
	w.react(t, u, conv, parent.Message.ID)
	w.react(t, w.owner, conv, mine.ID)
	if col == "人2" {
		w.leaveChannel(t, u, conv)
	}
	const name = "新しい名前"
	convViewerRename(t, e, u, name)
	tg := convViewerTg{user: u, ws: w.id, fix: convViewerFix{conv: conv, parent: parent.Message.ID, aroundSeq: parent.Message.Seq, threadSeq: 1}}
	for _, r := range convViewerReads {
		got := e.call(r, tg)
		if got.err != nil {
			t.Errorf("%s: err = %v", r, got.err)
			continue
		}
		msgs := got.msgs
		if got.parent != nil {
			msgs = append([]Message{*got.parent}, msgs...)
		}
		authors, reactors, mentions := 0, 0, 0
		see := func(where, got string, n *int) {
			*n++
			if got != name {
				t.Errorf("%s: %s の名前 = %q、ほしいのは %q", r, where, got, name)
			}
		}
		for _, msg := range msgs {
			if msg.UserID == u {
				see("書いた人", msg.UserDisplayName, &authors)
			}
			for _, re := range msg.Reactions {
				for _, p := range re.Users {
					if p.ID == u {
						see("リアクション", p.DisplayName, &reactors)
					}
				}
			}
			for _, p := range msg.Mentions {
				if p.ID == u {
					see("宛先", p.DisplayName, &mentions)
				}
			}
		}
		// その読みに出るはずの場所が、本当に出ているか（出ていなければ、名前を確かめたことにならない）。
		if reactors == 0 || mentions == 0 || authors == 0 {
			t.Errorf("%s: 自分の出る所が足りません（書いた人 %d・リアクション %d・宛先 %d）", r, authors, reactors, mentions)
		}
	}
}

func TestConvViewerTable4(t *testing.T) {
	e := convViewerOpen(t)
	grid := convViewerGrid()
	for _, row := range convViewerT4Rows {
		for _, col := range convViewerT4Cols {
			cell := grid[row][col]
			t.Run("表4/"+row+"/"+col, func(t *testing.T) {
				if cell.run == nil {
					t.Skip(cell.why)
				}
				if !cell.serial {
					t.Parallel()
				}
				cell.run(t, e)
			})
		}
	}
}

// TestConvViewerEveryCell は、表 1（60 マス）と表 4（63 マス）の全部に、テストか理由があることを数える。DB は使わない。
func TestConvViewerEveryCell(t *testing.T) {
	n := 0
	for _, row := range convViewerT1 {
		if len(row.cells) != len(convViewerT1Cols) {
			t.Errorf("表1/%s: マスが %d 個", row.row, len(row.cells))
		}
		for i, c := range row.cells {
			if c == "" {
				t.Errorf("表1/%s/%s: 空", row.row, convViewerT1Cols[i])
			}
			n++
		}
	}
	if n != 60 {
		t.Errorf("表1 のマス = %d、ほしいのは 60", n)
	}
	grid := convViewerGrid()
	run, why := 0, 0
	for _, row := range convViewerT4Rows {
		if len(grid[row]) != len(convViewerT4Cols) {
			t.Errorf("表4/%s: マスが %d 個", row, len(grid[row]))
		}
		for _, col := range convViewerT4Cols {
			c := grid[row][col]
			switch {
			case (c.run == nil) == (c.why == ""):
				t.Errorf("表4/%s/%s: テストか理由の、どちらか一方にする", row, col)
			case c.run != nil:
				run++
			default:
				why++
			}
		}
	}
	if run+why != 63 {
		t.Errorf("表4 のマス = %d（テスト %d・理由 %d）、ほしいのは 63", run+why, run, why)
	}
	t.Logf("表1 %d マス・表4 テスト %d・理由 %d", n, run, why)
}

// --- スレッドの親の場面 ---

// convViewerParentCase は、同じ会話の親の番号だけを変えた target。
func convViewerWithParent(g convViewerTg, parent int64) convViewerTg {
	g.fix.parent = parent
	return g
}

func TestConvViewerThreadParent(t *testing.T) {
	e := convViewerOpen(t)
	ctx := context.Background()
	w := convViewerNewWS(t, e)
	u := w.member(t)
	conv := w.channel(t, false)
	w.join(t, u, conv)
	fix := w.fill(t, conv, w.owner)
	other := w.channel(t, false)
	otherFix := w.fill(t, other, w.owner)
	tg := convViewerTg{user: u, ws: w.id, fix: fix}

	never := w.say(t, w.owner, conv, "返信なしで消す")
	_, err := e.svc.Delete(ctx, w.owner, w.id, conv, never.ID)
	convViewerMust(t, "消す", err)
	// 返信が付いてから、親と返信の両方を消した親。
	emptied := w.say(t, w.owner, conv, "返信も消す")
	r := w.reply(t, w.owner, conv, emptied.ID, "消す返信")
	for _, id := range []int64{emptied.ID, r.ID} {
		_, err := e.svc.Delete(ctx, w.owner, w.id, conv, id)
		convViewerMust(t, "消す", err)
	}

	// 付ける情報が全部ある親（返信 0 件）。編集・リアクション・名前の宛先・@channel・添付。
	att, err := e.svc.Upload(ctx, w.owner, w.id, conv, UploadInput{FileName: "p.png", Body: bytes.NewReader(atcPNG(6, 4))})
	convViewerMust(t, "アップロード", err)
	login := convViewerLogin(t, e, u)
	sent, err := e.svc.SendWithAttachments(ctx, w.owner, w.id, conv, 0, "@"+login+" @channel 全部", tKey(), []int64{att.ID},
		MentionInput{IDs: []string{login}, Channel: true})
	convViewerMust(t, "全部付けて送る", err)
	full := sent.Message
	_, err = e.svc.EditWith(ctx, w.owner, w.id, conv, full.ID, "@"+login+" @channel 直した", full.ChangeSeq,
		MentionInput{IDs: []string{login}, Channel: true})
	convViewerMust(t, "直す", err)
	w.react(t, u, conv, full.ID)

	for _, read := range convViewerThreadReads {
		refused := func(name string, parent int64, user int64) {
			t.Run("親/"+name+"/"+read, func(t *testing.T) {
				g := convViewerWithParent(tg, parent)
				g.user = user
				e.check(t, name, read, g, convViewerWant{err: ErrMessageNotFound})
			})
		}
		refused("番号が0", 0, u)
		refused("番号が負", -1, u)
		refused("ない", convViewerNoID, u)
		refused("ほかの会話", otherFix.parent, u)
		refused("返信", fix.replies[0], u)

		for name, parent := range map[string]int64{"削除済みで返信0件・はじめから": never.ID, "削除済みで返信0件・返信も削除": emptied.ID} {
			t.Run("親/"+name+"/"+read, func(t *testing.T) {
				got := e.call(read, convViewerWithParent(tg, parent))
				if got.err != nil {
					t.Fatalf("err = %v（成功のはず）", got.err)
				}
				p := got.parent
				if p.ID != parent || !p.Deleted || p.Body != "" || p.ReplyCount != 0 || p.LastReplyAt != nil || p.ReplyMentionsMe {
					t.Errorf("親 = %+v", *p)
				}
				convViewerArrays(t, "親", *p)
				if got.msgs == nil || len(got.msgs) != 0 || got.older || got.newer {
					t.Errorf("返信の並び = %#v・印 %t %t", got.msgs, got.older, got.newer)
				}
			})
		}

		t.Run("親/情報が全部あり返信0件/"+read, func(t *testing.T) {
			got := e.call(read, convViewerWithParent(tg, full.ID))
			if got.err != nil {
				t.Fatalf("err = %v", got.err)
			}
			p := got.parent
			if p.EditedAt == nil || p.Body != "@"+login+" @channel 直した" || !p.MentionsChannel {
				t.Errorf("編集・本文・@channel = %v・%q・%t", p.EditedAt, p.Body, p.MentionsChannel)
			}
			if len(p.Reactions) != 1 || !p.Reactions[0].Mine || p.Reactions[0].Count != 1 || len(p.Reactions[0].Users) != 1 {
				t.Errorf("リアクション = %+v", p.Reactions)
			}
			if len(p.Mentions) != 1 || p.Mentions[0].ID != u {
				t.Errorf("宛先 = %+v", p.Mentions)
			}
			if len(p.Attachments) != 1 || p.Attachments[0].ID != att.ID {
				t.Errorf("添付 = %+v", p.Attachments)
			}
			if p.ReplyMentionsMe || p.ReplyCount != 0 || p.LastReplyAt != nil {
				t.Errorf("返信の分 = %t・%d・%v（返信がないので、ないはず）", p.ReplyMentionsMe, p.ReplyCount, p.LastReplyAt)
			}
			if got.msgs == nil || len(got.msgs) != 0 {
				t.Errorf("返信の並び = %#v", got.msgs)
			}
		})
	}
}

// --- 断る順 R10 ---

func TestConvViewerRefuseOrder(t *testing.T) {
	e := convViewerOpen(t)
	w := convViewerNewWS(t, e)
	u := w.member(t)
	pub, priv, del := w.channel(t, false), w.channel(t, true), w.channel(t, false)
	pubFix, privFix, delFix := w.fill(t, pub, w.owner), w.fill(t, priv, w.owner), w.fill(t, del, w.owner)
	w.deleteChannel(t, del)
	gone := w.member(t)
	w.gone(t, gone, "キック")
	outsider := tNewUser(t, e.pool)
	noConv := pubFix
	noConv.conv = convViewerNoID

	for _, c := range []struct {
		name string
		user int64
		fix  convViewerFix
		want error
	}{
		// ② が ③⑤ より先
		{"②今のメンバーでない・削除されたチャンネル", gone, delFix, ErrNotFound},
		{"②入ったことがない・削除されたチャンネル", outsider, delFix, ErrNotFound},
		{"②会話がない", u, noConv, ErrNotFound},
		// ③ が ④⑤ より先
		{"③削除されたチャンネル（入っていない）", u, delFix, ErrDeleted},
		// ④ が ⑤ より先
		{"④入っていないプライベート", u, privFix, ErrNotFound},
	} {
		for parentName, parent := range map[string]int64{"親がある": c.fix.parent, "親がない": convViewerNoID, "親が返信": c.fix.replies[0], "親がほかの会話": pubFix.parent} {
			for _, read := range convViewerThreadReads {
				t.Run("R10/"+c.name+"/"+parentName+"/"+read, func(t *testing.T) {
					t.Parallel()
					g := convViewerWithParent(convViewerTg{user: c.user, ws: w.id, fix: c.fix}, parent)
					e.check(t, c.name, read, g, convViewerWant{err: c.want})
				})
			}
		}
		// ① 親の番号が 0 以下は、読めるかより先に「メッセージが見つからない」。
		for _, parent := range []int64{0, -1} {
			for _, read := range convViewerThreadReads {
				t.Run(fmt.Sprintf("R10/①親の番号%d/%s/%s", parent, c.name, read), func(t *testing.T) {
					t.Parallel()
					g := convViewerWithParent(convViewerTg{user: c.user, ws: w.id, fix: c.fix}, parent)
					e.check(t, c.name, read, g, convViewerWant{err: ErrMessageNotFound})
				})
			}
		}
	}
}

// --- M7：項目が入る読み・入らない読み ---

// ここでは、表 1 にない組み合わせだけを見る（表 1 の全マスは、どこまで読んだか・相手・並びを check で見ている）。
func TestConvViewerFields(t *testing.T) {
	e := convViewerOpen(t)
	ctx := context.Background()
	w := convViewerNewWS(t, e)
	u, partner := w.member(t), w.member(t)

	// メッセージが 0 件の会話。入っている人の「どこまで読んだか」は 0（なしではない）。並びは nil にしない。
	empty := w.channel(t, false)
	w.join(t, u, empty)
	peeker := w.member(t)
	t.Run("M7/0件/入っている人は0", func(t *testing.T) {
		e.checkAll(t, "0 件", convViewerTg{user: u, ws: w.id, fix: convViewerEmpty(empty)}, convViewerMember(0))
	})
	t.Run("M7/0件/のぞいている人はなし", func(t *testing.T) {
		e.checkAll(t, "0 件", convViewerTg{user: peeker, ws: w.id, fix: convViewerEmpty(empty)}, convViewerWant{})
	})

	// DM の相手の中身と、いなくなった相手の印。
	dm := w.fill(t, w.dm(t, u, partner), u)
	tg := convViewerTg{user: u, ws: w.id, fix: dm}
	wantPartner := func(t *testing.T, active bool) {
		t.Helper()
		login := convViewerLogin(t, e, partner)
		for _, read := range []string{"開", "ま", "ス開", "スま"} {
			got := e.call(read, tg)
			if got.err != nil || got.partner == nil {
				t.Errorf("%s: err = %v・相手 = %v", read, got.err, got.partner)
				continue
			}
			if p := *got.partner; p.ID != partner || p.LoginID != login || p.DisplayName != "太郎" || p.Active != active {
				t.Errorf("%s: 相手 = %+v、ほしいのは番号 %d・今のメンバー %t", read, p, partner, active)
			}
		}
	}
	t.Run("M7/DMの相手/今のメンバー", func(t *testing.T) { wantPartner(t, true) })
	w.gone(t, partner, "キック")
	t.Run("M7/DMの相手/キックされた", func(t *testing.T) { wantPartner(t, false) })

	// 編集の時刻・最後の返信の時刻は、なければ nil、あれば入る。
	t.Run("M7/時刻はなければnil", func(t *testing.T) {
		pub := w.channel(t, false)
		w.join(t, u, pub)
		plain := w.say(t, u, pub, "そのまま")
		other := w.say(t, u, pub, "直して返信を付ける")
		_, err := e.svc.Edit(ctx, u, w.id, pub, other.ID, "直した", 0)
		convViewerMust(t, "直す", err)
		w.reply(t, u, pub, other.ID, "返信")
		for _, read := range []string{"開", "ま", "前", "後", "変"} {
			got := e.call(read, convViewerTg{user: u, ws: w.id, fix: convViewerFix{conv: pub, aroundSeq: other.Seq}})
			convViewerMust(t, read, got.err)
			for _, m := range got.msgs {
				switch m.ID {
				case plain.ID:
					if m.EditedAt != nil || m.LastReplyAt != nil {
						t.Errorf("%s: 何もしていないのに時刻がある: %v・%v", read, m.EditedAt, m.LastReplyAt)
					}
				case other.ID:
					if m.EditedAt == nil || m.LastReplyAt == nil {
						t.Errorf("%s: 時刻がない: %v・%v", read, m.EditedAt, m.LastReplyAt)
					}
				}
			}
			if len(got.msgs) == 0 {
				t.Errorf("%s: 0 件", read)
			}
		}
	})
}

// --- 段 5 の T6・T7 ---

// T6：開く → 抜ける → 後の分（プライベート）。開いた分は抜ける前の中身。抜けたあとの発言は 1 つも返らない。
func TestConvViewerT6(t *testing.T) {
	e := convViewerOpen(t)
	ctx := context.Background()
	w := convViewerNewWS(t, e)
	u := w.member(t)
	conv := w.channel(t, true)
	w.add(t, conv, u)
	fix := w.fill(t, conv, w.owner)
	tg := convViewerTg{user: u, ws: w.id, fix: fix}

	opened, err := e.svc.Latest(ctx, u, w.id, conv)
	convViewerMust(t, "開く", err)
	if !slices.Equal(convViewerIDs(opened.Messages), fix.main) || opened.LastSeq != fix.lastSeq {
		t.Fatalf("開いた中身 = %v・%d", convViewerIDs(opened.Messages), opened.LastSeq)
	}
	w.leaveChannel(t, u, conv)
	w.say(t, w.owner, conv, "抜けたあと")
	w.reply(t, w.owner, conv, fix.parent, "抜けたあとの返信")

	got, err := e.svc.After(ctx, u, w.id, conv, opened.LastSeq)
	if !errors.Is(err, ErrNotFound) || !reflect.ValueOf(got).IsZero() {
		t.Errorf("T6/後の分: err = %v・返事 = %+v", err, got)
	}
	e.checkAll(t, "T6", tg, convViewerNotFound)
}

// T7：開く → キック → 入り直し → 変わった分（パブリック）。いない間の変化が、番号で全部届く。
func TestConvViewerT7(t *testing.T) {
	e := convViewerOpen(t)
	ctx := context.Background()
	w := convViewerNewWS(t, e)
	u := w.member(t)
	conv := w.channel(t, false)
	w.join(t, u, conv)
	fix := w.fill(t, conv, w.owner)

	opened, err := e.svc.Latest(ctx, u, w.id, conv)
	convViewerMust(t, "開く", err)
	w.gone(t, u, "キック")
	// いない間：1 件目を直す → 3 件目を消す → 親に返信 → 1 件目にもう一度リアクション（別の人）。
	_, err = e.svc.Edit(ctx, w.owner, w.id, conv, fix.main[0], "直した", 3)
	convViewerMust(t, "直す", err)
	_, err = e.svc.Delete(ctx, w.owner, w.id, conv, fix.main[2])
	convViewerMust(t, "消す", err)
	w.reply(t, w.owner, conv, fix.parent, "いない間の返信")
	w.enter(t, u)

	got, err := e.svc.Changes(ctx, u, w.id, conv, opened.LastChange)
	convViewerMust(t, "T7/変わった分", err)
	want := []int64{fix.main[0], fix.main[2], fix.parent}
	if !slices.Equal(convViewerIDs(got.Messages), want) {
		t.Fatalf("T7: 変わった分 = %v、ほしいのは %v", convViewerIDs(got.Messages), want)
	}
	m1, m3, parent := got.Messages[0], got.Messages[1], got.Messages[2]
	if m1.Body != "直した" || m1.EditedAt == nil || !m3.Deleted || m3.Body != "" || parent.ReplyCount != 3 {
		t.Errorf("T7: 中身 = %q・削除 %t・返信の数 %d", m1.Body, m3.Deleted, parent.ReplyCount)
	}
	if got.HasMore || got.LastChange != opened.LastChange+3 || got.LastSeq != opened.LastSeq+1 {
		t.Errorf("T7: 続き %t・last_change %d・last_seq %d（開いたとき %d・%d）",
			got.HasMore, got.LastChange, got.LastSeq, opened.LastChange, opened.LastSeq)
	}
}
