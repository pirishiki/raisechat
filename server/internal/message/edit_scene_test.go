package message

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/lockorder"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// かたまり 7（メッセージの編集・削除）の場面のテスト。根拠は設計書だけ：
//   機能定義書 F-13・A-01・F-11・2.1、DB 設計書の messages・conversations と「5. 同時に起きたときの決まり」、要件定義書 Q-93〜Q-99。
// 作った側のプログラム（edit.go）は読まずに書いている。
//
// 全マス表（出来事 × 状況 × 対象 → 結果）は、このファイルの各テストの上のコメントに、根拠の設計書の行の名前つきで書いた。
// tOpen・tNewChat・tAddMember・pubNewChannel・pubNewMember などは、既存のテストのものをそのまま使う。
// このファイルで足す名前は、ほかと重ならないよう ed で始める。

// --- 道具 ---

// edOpen は、鍵待ちをたくさん同時に作っても足りるよう、つなぎの数を多めにした束で Service を作る。
func edOpen(t *testing.T) (*Service, *workspace.Service, *pgxpool.Pool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	url := testdb.URL(t)
	if strings.Contains(url, "?") {
		url += "&pool_max_conns=24"
	} else {
		url += "?pool_max_conns=24"
	}
	pool, err := db.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	return NewService(pool), workspace.NewService(pool), pool
}

// edWorld は、オーナーと、ふつうのメンバー 2 人（a・b）が入っている、チャンネル 1 つ。
type edWorld struct {
	tChat        // ownerID・wsID・convID（convID が、メッセージを書く会話）
	a, b   int64 // ふつうのメンバー（ワークスペースにも会話にも入っている）
	public bool
}

// edNewWorld は、public が true ならパブリックチャンネル（全員が入っている）、false ならプライベートチャンネルを作る。
func edNewWorld(t *testing.T, ws *workspace.Service, pool *pgxpool.Pool, public bool) edWorld {
	t.Helper()
	c := tNewChat(t, ws, pool) // 全員のチャンネル（テストの都合でプライベートに変えてある）にオーナーが入っている
	w := edWorld{tChat: c, public: public}
	if public {
		w.convID = pubNewChannel(t, pool, c.wsID)
		tJoinConversation(t, pool, w.convID, c.ownerID)
	}
	for _, p := range []*int64{&w.a, &w.b} {
		u := tNewUser(t, pool)
		tJoinWorkspace(t, pool, c.wsID, u)
		tJoinConversation(t, pool, w.convID, u)
		*p = u
	}
	return w
}

// edSend は、送って、書いた合言葉まで返す。
func edSend(t *testing.T, svc *Service, w edWorld, user int64, body string) (Message, string) {
	t.Helper()
	key := tKey()
	sent, err := svc.Send(context.Background(), user, w.wsID, w.convID, body, key)
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	return sent.Message, key
}

func edEdit(t *testing.T, svc *Service, w edWorld, user, msgID int64, body string, base int64) Edited {
	t.Helper()
	got, err := svc.Edit(context.Background(), user, w.wsID, w.convID, msgID, body, base)
	if err != nil {
		t.Fatalf("編集できません: %v", err)
	}
	return got
}

func edDelete(t *testing.T, svc *Service, w edWorld, user, msgID int64) Deleted {
	t.Helper()
	got, err := svc.Delete(context.Background(), user, w.wsID, w.convID, msgID)
	if err != nil {
		t.Fatalf("削除できません: %v", err)
	}
	return got
}

type edRow struct {
	Body      string
	Edited    bool
	Deleted   bool
	ChangeSeq int64
}

func edGetRow(t *testing.T, pool *pgxpool.Pool, msgID int64) edRow {
	t.Helper()
	var r edRow
	if err := pool.QueryRow(context.Background(),
		`SELECT body, edited_at IS NOT NULL, deleted_at IS NOT NULL, change_seq FROM messages WHERE id = $1`, msgID).
		Scan(&r.Body, &r.Edited, &r.Deleted, &r.ChangeSeq); err != nil {
		t.Fatal(err)
	}
	return r
}

func edLastChange(t *testing.T, pool *pgxpool.Pool, convID int64) int64 {
	t.Helper()
	var n int64
	if err := pool.QueryRow(context.Background(), `SELECT last_change FROM conversations WHERE id = $1`, convID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// edWantUntouched は、そのメッセージも、会話の「変わった回数」も、何も変わっていないことを確かめる。
func edWantUntouched(t *testing.T, pool *pgxpool.Pool, label string, convID, msgID int64, want edRow, wantLast int64) {
	t.Helper()
	if got := edGetRow(t, pool, msgID); got != want {
		t.Errorf("%s: メッセージの行 = %+v、ほしいのは %+v（何も変わらないはず）", label, got, want)
	}
	if got := edLastChange(t, pool, convID); got != wantLast {
		t.Errorf("%s: last_change = %d、ほしいのは %d（断った・変えなかったときは進めない）", label, got, wantLast)
	}
}

func edWantErr(t *testing.T, label string, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Errorf("%s: err = %v、ほしいのは %v", label, err, want)
	}
}

// --- 順番を決める道具（鍵を持つ tx と、それを待つ呼び出し） ---

type edOut struct {
	edited  Edited
	deleted Deleted
	err     error
}

func edGoEdit(svc *Service, user, wsID, convID, msgID int64, body string, base int64) <-chan edOut {
	ch := make(chan edOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		e, err := svc.Edit(ctx, user, wsID, convID, msgID, body, base)
		ch <- edOut{edited: e, err: err}
	}()
	return ch
}

func edGoDelete(svc *Service, user, wsID, convID, msgID int64) <-chan edOut {
	ch := make(chan edOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		d, err := svc.Delete(ctx, user, wsID, convID, msgID)
		ch <- edOut{deleted: d, err: err}
	}()
	return ch
}

func edRecv(t *testing.T, label string, ch <-chan edOut) edOut {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatalf("%s: 見切り（合否ではない）の %v たっても終わりません（鍵の待ち合いで止まっている）", label, testwait.GiveUp)
		return edOut{}
	}
}

// edHolder は、行に鍵をかけたままの tx（lockorder.Holder）。ほかの呼び出しが、この tx のせいで待っているかを、
// PostgreSQL の「誰が誰を待たせているか」（pg_blocking_pids）で見る。
// 見るのは、この tx につながる待ちだけなので、ほかのテスト・ほかのパッケージの鍵待ちとは混ざらない。
// 始めた順に鍵を通るのは、lockorder の決まりを満たすときだけ（本体は internal/lockorder。L-85）。外れたら落とす。
// tx は、鍵をかける・書くのに使う（Commit は断られる。確定は commit で）。
type edHolder struct {
	tx   lockorder.Tx
	lk   *lockorder.Holder
	rets []<-chan struct{} // 見張る呼び出しが返ったら閉じる口（落とす前に、全部が返るのを待つ）
}

// edWatch は、呼び出しの返事の札 in を見張りに足し、同じ返事を受け取れる札を返す（呼ぶ側は、返した札だけを使う）。
// 呼び出しが返ったら閉じる口を別に持つので、落とす前の待ちは、テストが返事をもう受け取ったかどうかに左右されない
// （受け取り済みの札を待って見切りまで止まる・始めた呼び出しを待たずに落とす、の両方を防ぐ。L-85）。
// 型ごとに使えるよう、メソッドでなく関数にする（添付の送信の返事など、edOut でない札もある）。
func edWatch[T any](h *edHolder, in <-chan T) <-chan T {
	out := make(chan T, 1)
	ret := make(chan struct{})
	h.rets = append(h.rets, ret)
	go func() {
		v := <-in
		out <- v
		close(ret)
	}()
	return out
}

func edNewHolder(t *testing.T, pool *pgxpool.Pool, lockSQL string, args ...any) *edHolder {
	t.Helper()
	ctx := context.Background()
	// 鍵を持つ tx は、その tx だけの新しいつなぎで開く（確定の前の確かめ (b) の数に、前の tx の分が混ざらないため）。
	lk, err := lockorder.Open(ctx, pool.Config().ConnString(), pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { lk.Close(context.Background()) })
	h := &edHolder{tx: lk.Tx, lk: lk}
	if _, err := h.tx.Exec(ctx, lockSQL, args...); err != nil {
		h.fail(t, "鍵をかけられません: %v", err)
	}
	return h
}

// fail は、鍵を持つ tx を戻して、start で始めた呼び出しが返るのを待ってから落とす（呼び出しを残さない。L-85）。
func (h *edHolder) fail(t *testing.T, format string, args ...any) {
	t.Helper()
	h.lk.Close(context.Background())
	lockorder.Drain(testwait.Context(t).Done(), h.rets...) // 見切り（合否ではない）まで
	t.Fatalf(format, args...)
}

// start は、呼び出しを始め、それが鍵を待ち始めたことが見えるまで待つ（見えなければ落とす。順番が決まらないため）。
func (h *edHolder) start(t *testing.T, label string, run func() <-chan edOut) <-chan edOut {
	t.Helper()
	h.begin(t, label)
	ch := edWatch(h, run())
	h.waitSeen(t, label, func() (string, bool) {
		select {
		case r := <-ch:
			return fmt.Sprintf("err = %v", r.err), true
		default:
			return "", false
		}
	})
	return ch
}

// begin は、次の待つ step を始めてよいかを確かめる（lockorder の決まり (a)：3 つ目は始めない）。
func (h *edHolder) begin(t *testing.T, label string) {
	t.Helper()
	if err := h.lk.CanStart(); err != nil {
		h.fail(t, "%s: %v", label, err)
	}
}

// waitSeen は、始めた待つ step の待ちが見えるまで、くり返し見る（lockorder の決まり (c)(d) に外れたら落とす）。
// finished は、その step がもう返事を出したか（出たら、その中身の説明）。待たずに終わった＝鍵を取っていない、なので落とす。
func (h *edHolder) waitSeen(t *testing.T, label string, finished func() (string, bool)) {
	t.Helper()
	until := time.Now().Add(testwait.GiveUp) // 見切り（合否ではない）
	for {
		seen, err := h.lk.Seen(context.Background())
		if err != nil {
			h.fail(t, "%s: %v", label, err)
		}
		if seen {
			return
		}
		if what, done := finished(); done {
			h.fail(t, "%s: 鍵を待つはずなのに、待たずに終わった（%s）", label, what)
		}
		if time.Now().After(until) {
			h.fail(t, "%s: 鍵を待つ状態が見切り（合否ではない）の %v たっても見えません", label, testwait.GiveUp)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// noWait は、この tx が鍵を持つ間に走っている呼び出し ch が、鍵を待たずに終わることを確かめて、返事を返す。
// 合否は時間で決めない（Q-268）。終わるまで、この tx に止められているつなぎを見つづけ、見えたらすぐ落とす。
// noWait の呼び出しは、待つ step に数えない（待たないことを確かめるだけ。同じ tx で何回続けてもよい）。
// 落とすときは、鍵を持つ tx を戻し、ch の呼び出しが返るのを待ってから落とす（fail）。
func (h *edHolder) noWait(t *testing.T, label string, ch <-chan edOut) edOut {
	t.Helper()
	ch = edWatch(h, ch)
	giveUp := testwait.After()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case r := <-ch:
			return r
		case <-tick.C:
			n, err := h.lk.Count(context.Background())
			if err != nil {
				h.fail(t, "%s: %v", label, err)
			}
			if n > 0 {
				h.fail(t, "%s: この tx の鍵を待っています（待ち %d）", label, n)
			}
		case <-giveUp:
			h.fail(t, "%s: 見切り（合否ではない）の %v たっても終わりません（鍵の待ちは見えないので、別の理由で止まっている）", label, testwait.GiveUp)
			return edOut{}
		}
	}
}

// commit は、lockorder の決まり (b) を確かめてから確定する（書きかえたのに 2 つ待っていたら、確定せずに落とす）。
func (h *edHolder) commit(t *testing.T) {
	t.Helper()
	if err := h.lk.Commit(context.Background()); err != nil {
		h.fail(t, "鍵を持つ tx を確定できません: %v", err)
	}
}

func (h *edHolder) rollback(t *testing.T) {
	t.Helper()
	h.lk.Close(context.Background())
}

func edLockConv(convID int64) (string, int64) {
	return `SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE`, convID
}
func edLockWorkspace(wsID int64) (string, int64) {
	return `SELECT 1 FROM workspaces WHERE id = $1 FOR NO KEY UPDATE`, wsID
}

// =====================================================================
// 全マス表（A）編集
//
// | 場面                                 | 対象              | 結果                                                              | 根拠 |
// | 普通                                 | 自分              | Changed・Change = last_change・edited_at・change_seq             | F-13「編集のあと」・DB 5・Q-93 |
// | 本文の直し方                         | 自分              | 前後の空白を取る・CRLF→LF                                        | F-13「編集の本文の決まり」・F-11「本文の直し方」 |
// | 本文が不正（空・空白・4001 字・NUL・壊れた文字）| 自分 | ValidationError。何も変えない                                    | F-13「編集の本文の決まり」・F-11「できないとき（入力）」 |
// | 同じ本文（Q-99）                     | 自分              | Changed=false・（編集済み）を付けない・last_change 進めない      | Q-99・F-13「本文が変わらない保存」 |
// | 2 回押し（同じ版・同じ本文）         | 自分              | 2 回目は成功・Changed=false                                      | F-13「編集を始めたあとに…」・C-04 |
// | 版違い                               | 自分              | EditConflictError（Current は今のもの）。何も変えない            | Q-94・F-13 |
// | 版違いでも今の本文と同じ             | 自分              | 成功（Changed=false）                                            | Q-94 |
// | ほかの人・オーナー                   | 他人のメッセージ  | ErrNotAllowed。何も変えない                                      | F-13「編集できる人」 |
// | ない番号・ほかの会話の番号           | -                 | ErrMessageNotFound                                               | 依頼書のエラー一覧 |
// | 消えたメッセージ                     | 自分              | ErrMessageDeleted                                                | F-13「もうないものへの操作」 |
// =====================================================================

// 普通の編集：Change・ChangeSeq・last_change がそろい、2 回目は 1 進む。会話の中の位置（seq）・書いた人・送った時刻は変わらない。
func TestEditSceneEditBasic(t *testing.T) {
	for _, public := range []bool{false, true} {
		name := "プライベート"
		if public {
			name = "パブリック"
		}
		t.Run(name, func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, public)
			m, key := edSend(t, svc, w, w.a, "最初の文")
			if m.ChangeSeq != 0 || m.EditedAt != nil || m.Deleted {
				t.Fatalf("送ったばかりのメッセージ = %+v、一度も変えていないので change_seq は 0・edited_at は空のはず", m)
			}
			lastSeq := tLastSeq(t, pool, w.convID)

			got := edEdit(t, svc, w, w.a, m.ID, "直した文", 0)
			if !got.Changed || got.Change != 1 {
				t.Errorf("1 回目: Changed = %v・Change = %d、ほしいのは true・1", got.Changed, got.Change)
			}
			if got.Message.Body != "直した文" || got.Message.ChangeSeq != 1 || got.Message.EditedAt == nil || got.Message.Deleted {
				t.Errorf("1 回目の返事のメッセージ = %+v", got.Message)
			}
			if got.Message.ID != m.ID || got.Message.Seq != m.Seq || got.Message.UserID != w.a || !got.Message.CreatedAt.Equal(m.CreatedAt) {
				t.Errorf("編集で、番号・通し番号・書いた人・送った時刻が変わった: %+v → %+v", m, got.Message)
			}
			if got.Message.ClientKey != key {
				t.Errorf("書いた本人への返事の合言葉 = %q、ほしいのは %q", got.Message.ClientKey, key)
			}
			if r := edGetRow(t, pool, m.ID); r != (edRow{"直した文", true, false, 1}) {
				t.Errorf("DB の行 = %+v", r)
			}
			if n := edLastChange(t, pool, w.convID); n != 1 {
				t.Errorf("last_change = %d、ほしいのは 1", n)
			}
			if tLastSeq(t, pool, w.convID) != lastSeq {
				t.Errorf("編集で last_seq が動いた")
			}

			second := edEdit(t, svc, w, w.a, m.ID, "もう一度直した文", got.Message.ChangeSeq)
			if !second.Changed || second.Change != 2 || second.Message.ChangeSeq != 2 || second.Message.Body != "もう一度直した文" {
				t.Errorf("2 回目 = %+v", second)
			}
			if n := edLastChange(t, pool, w.convID); n != 2 {
				t.Errorf("last_change = %d、ほしいのは 2", n)
			}

			// 一覧には、直した文・編集の印・版・その時点の last_change が出る。
			page, err := svc.Latest(context.Background(), w.a, w.wsID, w.convID)
			if err != nil {
				t.Fatal(err)
			}
			if len(page.Messages) != 1 || page.Messages[0].Body != "もう一度直した文" || page.Messages[0].EditedAt == nil || page.Messages[0].ChangeSeq != 2 {
				t.Errorf("一覧 = %+v", page.Messages)
			}
			if page.LastChange != 2 {
				t.Errorf("Page.LastChange = %d、ほしいのは 2", page.LastChange)
			}
		})
	}
}

// 編集の本文は、送るときと同じ直し方（前後の空白を取る・CRLF は LF）。
func TestEditSceneEditCleansBody(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "元")
	got := edEdit(t, svc, w, w.a, m.ID, " \r\n 1 行目\r\n2 行目\t \n", 0)
	if got.Message.Body != "1 行目\n2 行目" {
		t.Errorf("本文 = %q、ほしいのは \"1 行目\\n2 行目\"", got.Message.Body)
	}
	if r := edGetRow(t, pool, m.ID); r.Body != "1 行目\n2 行目" {
		t.Errorf("DB の本文 = %q", r.Body)
	}
}

// 不正な本文は ValidationError。何も変わらず、last_change も進まない。
func TestEditSceneEditInvalidBody(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "元の文")
	tests := []struct {
		name string
		body string
		want string
	}{
		{"空", "", wantMsgEmpty},
		{"空白だけ", " \t\r\n ", wantMsgEmpty},
		{"4,001 文字", strings.Repeat("あ", 4001), wantMsgTooLong},
		{"絵文字 4,001 個", strings.Repeat(tChar(0x1F600), 4001), wantMsgTooLong},
		{"壊れた UTF-8", "a\xffb", wantMsgBadChar},
		{"NUL", "a\x00b", wantMsgBadChar},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, tt.body, 0)
			tWantValidation(t, err, tt.want)
			edWantUntouched(t, pool, tt.name, w.convID, m.ID, edRow{"元の文", false, false, 0}, 0)
		})
	}
	// ちょうど 4,000 文字は通る。
	if got := edEdit(t, svc, w, w.a, m.ID, strings.Repeat("あ", 4000), 0); !got.Changed {
		t.Errorf("4,000 文字が通らない")
	}
}

// Q-99：直したあとの本文が今と同じなら、何も変えない（編集済みを付けない・番号を進めない）。
// 前後の空白だけ違う文も、直したあとの本文は同じ。版が古くても、今の本文と同じなら成功（Q-94）。
func TestEditSceneSameBodyChangesNothing(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "そのまま")

	// 一度も編集していないメッセージに、同じ本文を保存する。
	for i, body := range []string{"そのまま", "  そのまま\n", "そのまま\r\n"} {
		got, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, body, 0)
		if err != nil {
			t.Fatalf("%d: 同じ本文の保存が成功にならない: %v", i, err)
		}
		if got.Changed {
			t.Errorf("%d: Changed = true、false のはず", i)
		}
		if got.Message.Body != "そのまま" || got.Message.EditedAt != nil || got.Message.ChangeSeq != 0 {
			t.Errorf("%d: 返事のメッセージ = %+v（編集済みの印・版は付けない）", i, got.Message)
		}
		edWantUntouched(t, pool, "同じ本文", w.convID, m.ID, edRow{"そのまま", false, false, 0}, 0)
	}

	// 編集したあとの、2 回押し（同じ版・同じ本文）と、古い版での同じ本文。
	first := edEdit(t, svc, w, w.a, m.ID, "直した", 0)
	for _, base := range []int64{0, first.Message.ChangeSeq} {
		got, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "直した", base)
		if err != nil {
			t.Fatalf("版 %d での 2 回押し: %v", base, err)
		}
		if got.Changed {
			t.Errorf("版 %d での 2 回押し: Changed = true", base)
		}
		if got.Message.Body != "直した" || got.Message.ChangeSeq != 1 {
			t.Errorf("版 %d での 2 回押し: 返事のメッセージ = %+v", base, got.Message)
		}
		edWantUntouched(t, pool, "2 回押し", w.convID, m.ID, edRow{"直した", true, false, 1}, 1)
	}
}

// Q-94：編集を始めたあとにほかで直されていたら、断る（今のものを返す）。保存しない・番号を進めない。
func TestEditSceneVersionConflict(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "元")

	edEdit(t, svc, w, w.a, m.ID, "別のタブで直した文", 0) // 版が 0 → 1 になる
	for _, base := range []int64{0, 2, 99} {     // 古い版・先の版・でたらめな版
		_, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "こちらで直した文", base)
		var ce *EditConflictError
		if !errors.As(err, &ce) {
			t.Fatalf("版 %d: *EditConflictError ではありません: err = %v", base, err)
		}
		if ce.Current.Body != "別のタブで直した文" || ce.Current.ChangeSeq != 1 || ce.Current.ID != m.ID || ce.Current.EditedAt == nil {
			t.Errorf("版 %d: Current = %+v（今のメッセージのはず）", base, ce.Current)
		}
		edWantUntouched(t, pool, "版違い", w.convID, m.ID, edRow{"別のタブで直した文", true, false, 1}, 1)
	}
	// 断られたあとは、今の版で送れば保存できる。
	got := edEdit(t, svc, w, w.a, m.ID, "こちらで直した文", 1)
	if !got.Changed || got.Change != 2 || got.Message.Body != "こちらで直した文" {
		t.Errorf("今の版での保存 = %+v", got)
	}
}

// F-13「編集できる人」：書いた本人だけ。オーナーも、ほかの人のメッセージは編集できない。
func TestEditSceneEditWhoCan(t *testing.T) {
	for _, public := range []bool{false, true} {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, public)
		m, _ := edSend(t, svc, w, w.a, "a の文")
		for name, u := range map[string]int64{"ほかのメンバー": w.b, "オーナー": w.ownerID} {
			_, err := svc.Edit(context.Background(), u, w.wsID, w.convID, m.ID, "乗っ取り", 0)
			edWantErr(t, name+"の編集（public="+strconv.FormatBool(public)+"）", err, ErrNotAllowed)
			edWantUntouched(t, pool, name, w.convID, m.ID, edRow{"a の文", false, false, 0}, 0)
		}
		// オーナー自身のメッセージは、オーナーが編集できる。
		om, _ := edSend(t, svc, w, w.ownerID, "オーナーの文")
		if got := edEdit(t, svc, w, w.ownerID, om.ID, "オーナーの直した文", 0); !got.Changed {
			t.Errorf("オーナーが自分のメッセージを編集できない")
		}
	}
}

// ない番号・ほかの会話の番号・見えない会話は、ErrMessageNotFound か ErrNotFound（見えない会話は存在を教えない。C-02）。
func TestEditSceneNotFound(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "ある")

	_, err := svc.Edit(ctx, w.a, w.wsID, w.convID, m.ID+1000000, "x", 0)
	edWantErr(t, "ない番号の編集", err, ErrMessageNotFound)
	_, err = svc.Delete(ctx, w.a, w.wsID, w.convID, m.ID+1000000)
	edWantErr(t, "ない番号の削除", err, ErrMessageNotFound)
	_, err = svc.Get(ctx, w.a, w.wsID, w.convID, m.ID+1000000)
	edWantErr(t, "ない番号の Get", err, ErrMessageNotFound)

	// 同じワークスペースの、別の会話（a も入っている）の番号で開く：メッセージはその会話のものではない。
	other := tAddChannel(t, pool, w.wsID)
	tJoinConversation(t, pool, other, w.a)
	_, err = svc.Edit(ctx, w.a, w.wsID, other, m.ID, "x", 0)
	edWantErr(t, "別の会話の番号での編集", err, ErrMessageNotFound)
	_, err = svc.Delete(ctx, w.a, w.wsID, other, m.ID)
	edWantErr(t, "別の会話の番号での削除", err, ErrMessageNotFound)
	_, err = svc.Get(ctx, w.a, w.wsID, other, m.ID)
	edWantErr(t, "別の会話の番号での Get", err, ErrMessageNotFound)
	edWantUntouched(t, pool, "別の会話の番号", w.convID, m.ID, edRow{"ある", false, false, 0}, 0)
	if edLastChange(t, pool, other) != 0 {
		t.Errorf("別の会話の last_change が動いた")
	}

	// ない会話・見えない会話は ErrNotFound（メッセージの有無を教えない）。
	_, err = svc.Edit(ctx, w.a, w.wsID, 0, m.ID, "x", 0)
	edWantErr(t, "ない会話の編集", err, ErrNotFound)
	hidden := tAddChannel(t, pool, w.wsID) // a は入っていないプライベート
	_, err = svc.Edit(ctx, w.a, w.wsID, hidden, m.ID, "x", 0)
	edWantErr(t, "入っていないプライベートでの編集", err, ErrNotFound)
	_, err = svc.Delete(ctx, w.a, w.wsID, hidden, m.ID)
	edWantErr(t, "入っていないプライベートでの削除", err, ErrNotFound)
	_, err = svc.Get(ctx, w.a, w.wsID, hidden, m.ID)
	edWantErr(t, "入っていないプライベートでの Get", err, ErrNotFound)
	_, err = svc.Changes(ctx, w.a, w.wsID, hidden, 0)
	edWantErr(t, "入っていないプライベートでの Changes", err, ErrNotFound)
}

// 全マス表（B）削除
//
// | 場面                       | 対象               | 結果                                                                   | 根拠 |
// | 普通                       | 自分               | Changed・本文空・deleted_at・change_seq。一覧から消える                 | F-13「削除のあと」・DB 5 ⑤ |
// | オーナー                   | ほかの人のチャンネルのメッセージ | 消せる                                              | F-13「削除できる人」・A-01 |
// | ふつうのメンバー           | ほかの人のメッセージ | ErrNotAllowed                                                         | F-13「削除できる人」 |
// | 2 回届いた削除             | 自分               | 2 回目は成功・Changed=false・last_change 進めない                       | F-13「2 回届いた削除」・DB 5 ⑤ |
// | 消えたあとの編集           | -                  | ErrMessageDeleted・last_change 進めない                                 | F-13「もうないものへの操作」・DB 5 |

func TestEditSceneDeleteBasic(t *testing.T) {
	for _, public := range []bool{false, true} {
		svc, ws, pool := edOpen(t)
		ctx := context.Background()
		w := edNewWorld(t, ws, pool, public)
		keep, _ := edSend(t, svc, w, w.b, "のこる")
		m, _ := edSend(t, svc, w, w.a, "消える")
		lastSeq := tLastSeq(t, pool, w.convID)

		got := edDelete(t, svc, w, w.a, m.ID)
		if !got.Changed || got.Change != 1 {
			t.Errorf("Changed = %v・Change = %d、ほしいのは true・1", got.Changed, got.Change)
		}
		if r := edGetRow(t, pool, m.ID); r != (edRow{"", false, true, 1}) {
			t.Errorf("DB の行 = %+v、本文は空・deleted_at あり・change_seq 1 のはず", r)
		}
		if n := edLastChange(t, pool, w.convID); n != 1 {
			t.Errorf("last_change = %d", n)
		}
		if tLastSeq(t, pool, w.convID) != lastSeq {
			t.Errorf("削除で last_seq が動いた（通し番号は詰めない）")
		}

		// 一覧には出ない（のこるほうだけ）。last_change は 1。
		page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Messages) != 1 || page.Messages[0].ID != keep.ID || page.LastChange != 1 {
			t.Errorf("一覧 = %+v・LastChange = %d", page.Messages, page.LastChange)
		}
		// 1 つ読むと、消えたものとして返る（本文は空）。
		one, err := svc.Get(ctx, w.b, w.wsID, w.convID, m.ID)
		if err != nil {
			t.Fatalf("消えたメッセージを Get: %v（エラーにせず Deleted で返す約束）", err)
		}
		if !one.Deleted || one.Body != "" || one.ChangeSeq != 1 || one.ID != m.ID {
			t.Errorf("Get = %+v", one)
		}

		// オーナーが、ほかの人のメッセージを消す。
		m2, _ := edSend(t, svc, w, w.b, "オーナーに消される")
		got = edDelete(t, svc, w, w.ownerID, m2.ID)
		if !got.Changed || got.Change != 2 {
			t.Errorf("オーナーの削除 = %+v", got)
		}
		// ふつうのメンバーは、ほかの人のメッセージを消せない。オーナーのメッセージも。
		m3, _ := edSend(t, svc, w, w.b, "守られる")
		om, _ := edSend(t, svc, w, w.ownerID, "オーナーの文")
		for _, c := range []struct {
			who int64
			id  int64
		}{{w.a, m3.ID}, {w.a, om.ID}, {w.b, om.ID}} {
			_, err := svc.Delete(ctx, c.who, w.wsID, w.convID, c.id)
			edWantErr(t, "ふつうのメンバーの削除", err, ErrNotAllowed)
		}
		edWantUntouched(t, pool, "断られた削除", w.convID, m3.ID, edRow{"守られる", false, false, 0}, 2)
		edWantUntouched(t, pool, "断られた削除", w.convID, om.ID, edRow{"オーナーの文", false, false, 0}, 2)
	}
}

// 2 回届いた削除（C-04）：もう消えていれば、エラーにせず済んだものとして扱う。番号は進めない。
func TestEditSceneDeleteTwice(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "消す")
	if first := edDelete(t, svc, w, w.a, m.ID); !first.Changed {
		t.Fatal("1 回目が Changed でない")
	}
	for _, who := range []int64{w.a, w.ownerID} { // 本人の押し直しも、オーナーの削除も
		second, err := svc.Delete(context.Background(), who, w.wsID, w.convID, m.ID)
		if err != nil {
			t.Fatalf("2 回目の削除（%d）がエラー: %v", who, err)
		}
		if second.Changed {
			t.Errorf("2 回目の削除（%d）: Changed = true、false のはず", who)
		}
		edWantUntouched(t, pool, "2 回目の削除", w.convID, m.ID, edRow{"", false, true, 1}, 1)
	}
}

// 消えたあとの編集は断る（ErrMessageDeleted）。番号も進めない。編集してから消すのは普通にできる。
func TestEditSceneEditDeleted(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "元")
	edEdit(t, svc, w, w.a, m.ID, "直した", 0)
	edDelete(t, svc, w, w.a, m.ID)
	for _, body := range []string{"もう一度", "直した"} { // 本文が違っても、同じでも断る
		_, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, body, 1)
		edWantErr(t, "消えたあとの編集", err, ErrMessageDeleted)
		_, err = svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, body, 2)
		edWantErr(t, "消えたあとの編集（今の版）", err, ErrMessageDeleted)
	}
	edWantUntouched(t, pool, "消えたあとの編集", w.convID, m.ID, edRow{"", true, true, 2}, 2)
	if got, err := svc.Get(context.Background(), w.a, w.wsID, w.convID, m.ID); err != nil || !got.Deleted || got.Body != "" {
		t.Errorf("Get = %+v, %v", got, err)
	}
}

// 変わった回数の番号は、編集と削除で 1 つの数を共有し、1 つずつ進む。変えなかった・断った操作では進まない。
func TestEditSceneChangeNumbersAreShared(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m1, _ := edSend(t, svc, w, w.a, "1")
	m2, _ := edSend(t, svc, w, w.a, "2")
	m3, _ := edSend(t, svc, w, w.b, "3")

	if g := edEdit(t, svc, w, w.a, m1.ID, "1 直", 0); g.Change != 1 {
		t.Errorf("1 つ目の変化 = %d", g.Change)
	}
	if g := edDelete(t, svc, w, w.ownerID, m3.ID); g.Change != 2 {
		t.Errorf("2 つ目の変化 = %d", g.Change)
	}
	// 断られる・変わらない操作を挟んでも、番号は飛ばない。
	_, _ = svc.Edit(context.Background(), w.b, w.wsID, w.convID, m2.ID, "他人", 0) // ErrNotAllowed
	_, _ = svc.Edit(context.Background(), w.a, w.wsID, w.convID, m2.ID, "2", 0)  // 同じ本文
	_, _ = svc.Edit(context.Background(), w.a, w.wsID, w.convID, m3.ID, "x", 0)  // 他人のものを、消えたあとに
	if g := edEdit(t, svc, w, w.a, m2.ID, "2 直", 0); g.Change != 3 {
		t.Errorf("3 つ目の変化 = %d（途中の断り・変えなかった操作で番号が飛んだ）", g.Change)
	}
	if g := edEdit(t, svc, w, w.a, m1.ID, "1 もう一度", 1); g.Change != 4 {
		t.Errorf("4 つ目の変化 = %d", g.Change)
	}
	if n := edLastChange(t, pool, w.convID); n != 4 {
		t.Errorf("last_change = %d、ほしいのは 4", n)
	}
	// 別の会話の番号は、別に進む。
	other := tAddChannel(t, pool, w.wsID)
	if edLastChange(t, pool, other) != 0 {
		t.Errorf("別の会話の last_change が動いた")
	}
}

// =====================================================================
// 全マス表（C）読む：一覧（Latest・Before・After）の LastChange と、Get、Changes
//
// | 出来事         | 状況                         | 結果                                                                  | 根拠 |
// | 一覧           | 編集・削除のあと             | 編集済みの印・版つき・消えたものは出ない・LastChange                  | 2.1 `message_changed`・Q-93 |
// | 一覧           | 消えたものがあるとき         | 50 件は、消えていないものだけで数える・HasOlder は消えていない古いものがあるか | F-11「並び」・F-13 |
// | Changes        | 件数 50 超                   | 50 件ずつ・HasMore・続きは最後の番号から・重ならない・飛ばない         | 2.1 `message_changed` |
// | Changes        | 編集・削除                   | 編集は置き換え用・削除は Deleted で本文なし。変えていないものは出ない  | 2.1 |
// | Get            | 普通・消えた                 | 返す・消えていれば Deleted                                            | 依頼書 |
// | 上のどれも     | 読める人・読めない人         | 読めない人には ErrNotFound（存在を教えない）                          | C-02・F-11「読める人」 |
// =====================================================================

func TestEditSceneListSkipsDeleted(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	ids := map[int64]int64{} // seq → 番号
	for i := 1; i <= 55; i++ {
		m, _ := edSend(t, svc, w, w.a, "m"+strconv.Itoa(i))
		ids[m.Seq] = m.ID
	}
	for _, seq := range []int64{1, 53, 54, 55} {
		edDelete(t, svc, w, w.a, ids[seq])
	}
	// 消えていないのは seq 2〜52 の 51 件。新しい 50 件は 3〜52、さらに古いものが 1 件（2）ある。
	page, err := svc.Latest(ctx, w.a, w.wsID, w.convID)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "Latest", page.Messages, 3, 52)
	if !page.HasOlder {
		t.Errorf("消えていない古いメッセージ（seq 2）があるのに HasOlder が false")
	}
	if page.LastChange != 4 {
		t.Errorf("Latest の LastChange = %d、ほしいのは 4", page.LastChange)
	}
	older, err := svc.Before(ctx, w.a, w.wsID, w.convID, 3)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "Before(3)", older.Messages, 2, 2)
	if older.HasOlder {
		t.Errorf("seq 2 より古いのは消えたものだけなのに HasOlder が true")
	}
	if older.LastChange != 4 {
		t.Errorf("Before の LastChange = %d", older.LastChange)
	}
	after, err := svc.After(ctx, w.a, w.wsID, w.convID, 50)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "After(50)", after.Messages, 51, 52)
	if after.HasNewer {
		t.Errorf("seq 52 より新しいのは消えたものだけなのに HasNewer が true")
	}
	if after.LastChange != 4 {
		t.Errorf("After の LastChange = %d", after.LastChange)
	}
	// もう 1 つ消すと、消えていないのは 50 件になり、HasOlder は false になる。
	edDelete(t, svc, w, w.a, ids[2])
	page, err = svc.Latest(ctx, w.a, w.wsID, w.convID)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "Latest（50 件）", page.Messages, 3, 52)
	if page.HasOlder {
		t.Errorf("消えていないのがちょうど 50 件なのに HasOlder が true")
	}
}

// Changes：50 件ずつ。まだ先があれば HasMore。続きは「最後に受け取った版」から聞けば、重ならず・飛ばさない。
func TestEditSceneChangesPaging(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	const total = 120
	var ids []int64
	for i := 1; i <= total; i++ {
		m, _ := edSend(t, svc, w, w.a, "m"+strconv.Itoa(i))
		ids = append(ids, m.ID)
	}
	// 変えていないものは出ない。120 件のうち、先頭の 10 件は変えない。
	for i := 10; i < total; i++ {
		if i%2 == 0 {
			edEdit(t, svc, w, w.a, ids[i], "直した"+strconv.Itoa(i), 0)
		} else {
			edDelete(t, svc, w, w.a, ids[i])
		}
	}
	changed := total - 10
	want := map[int64]bool{}
	for i := 10; i < total; i++ {
		want[ids[i]] = true
	}

	seen := map[int64]bool{}
	after := int64(0)
	for round := 1; round <= 5; round++ {
		page, err := svc.Changes(ctx, w.a, w.wsID, w.convID, after)
		if err != nil {
			t.Fatal(err)
		}
		if page.LastChange != int64(changed) {
			t.Errorf("%d 回目: LastChange = %d、ほしいのは %d", round, page.LastChange, changed)
		}
		wantLen := 50
		if round == 3 {
			wantLen = changed - 100
		}
		if len(page.Messages) != wantLen {
			t.Fatalf("%d 回目: 件数 = %d、ほしいのは %d", round, len(page.Messages), wantLen)
		}
		if page.HasMore != (round < 3) {
			t.Errorf("%d 回目: HasMore = %v", round, page.HasMore)
		}
		prev := after
		for _, m := range page.Messages {
			if m.ChangeSeq <= prev {
				t.Errorf("%d 回目: change_seq が小さい順になっていない・聞いた番号以下がある: %d（直前 %d）", round, m.ChangeSeq, prev)
			}
			prev = m.ChangeSeq
			if seen[m.ID] {
				t.Errorf("同じメッセージ %d が重ねて返った", m.ID)
			}
			seen[m.ID] = true
			if !want[m.ID] {
				t.Errorf("変えていないメッセージ %d が返った", m.ID)
			}
		}
		if round == 3 {
			break
		}
		after = page.Messages[len(page.Messages)-1].ChangeSeq
	}
	if len(seen) != changed {
		t.Errorf("受け取ったのは %d 件、ほしいのは %d 件", len(seen), changed)
	}
	// 一番最後の番号より後は、空・先なし。LastChange は同じ。
	page, err := svc.Changes(ctx, w.a, w.wsID, w.convID, int64(changed))
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != 0 || page.HasMore || page.LastChange != int64(changed) {
		t.Errorf("最後の番号より後 = %+v", page)
	}
}

// Changes の中身：編集されたものは今の本文と編集の印、消されたものは Deleted で本文なし。
// 同じメッセージを何回直しても 1 件（一番新しい版）。変えていないものは出ない。
func TestEditSceneChangesContent(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	untouched, _ := edSend(t, svc, w, w.a, "そのまま")
	edited, _ := edSend(t, svc, w, w.a, "元")
	deleted, _ := edSend(t, svc, w, w.b, "消す")
	again, _ := edSend(t, svc, w, w.a, "何度も")

	edEdit(t, svc, w, w.a, edited.ID, "直した", 0)   // 版 1
	edDelete(t, svc, w, w.ownerID, deleted.ID)    // 版 2
	edEdit(t, svc, w, w.a, again.ID, "2 回目の前", 0) // 版 3
	edEdit(t, svc, w, w.a, again.ID, "2 回目の後", 3) // 版 4

	// 別の人（b）が読む：合言葉は付かない。
	page, err := svc.Changes(ctx, w.b, w.wsID, w.convID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if page.LastChange != 4 || page.HasMore || len(page.Messages) != 3 {
		t.Fatalf("Changes = %+v", page)
	}
	byID := map[int64]Message{}
	for _, m := range page.Messages {
		byID[m.ID] = m
	}
	if _, ok := byID[untouched.ID]; ok {
		t.Errorf("変えていないメッセージが返った")
	}
	if m := byID[edited.ID]; m.Body != "直した" || m.EditedAt == nil || m.Deleted || m.ChangeSeq != 1 || m.UserID != w.a || m.Seq != edited.Seq {
		t.Errorf("編集されたもの = %+v", m)
	}
	if m := byID[deleted.ID]; !m.Deleted || m.Body != "" || m.ChangeSeq != 2 || m.Seq != deleted.Seq {
		t.Errorf("消されたもの = %+v", m)
	}
	if m := byID[again.ID]; m.Body != "2 回目の後" || m.ChangeSeq != 4 {
		t.Errorf("2 回直したもの = %+v（一番新しい版だけ）", m)
	}
	// 途中の番号から：その番号より後のものだけ。
	page, err = svc.Changes(ctx, w.b, w.wsID, w.convID, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != 1 || page.Messages[0].ID != again.ID {
		t.Errorf("版 2 より後 = %+v", page.Messages)
	}
	// 書いた本人が読むと、自分のメッセージには合言葉が付く（F-11「自分のメッセージの合言葉」）。
	page, err = svc.Changes(ctx, w.a, w.wsID, w.convID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range page.Messages {
		if m.UserID == w.a && m.ClientKey == "" {
			t.Errorf("本人への Changes に自分の合言葉が付いていない: %+v", m)
		}
	}
}

func TestEditSceneGet(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	m, key := edSend(t, svc, w, w.a, "元")
	got, err := svc.Get(ctx, w.b, w.wsID, w.convID, m.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != m.ID || got.Body != "元" || got.Deleted || got.EditedAt != nil || got.ChangeSeq != 0 || got.UserDisplayName != "太郎" {
		// 合言葉を本人にだけ返すのは、受け口（HTTP）の仕事。サービスは、どの読み手にも入れて返す（既存の決まり）。
		t.Errorf("別の人の Get = %+v", got)
	}
	if got, err = svc.Get(ctx, w.a, w.wsID, w.convID, m.ID); err != nil || got.ClientKey != key {
		t.Errorf("本人の Get = %+v, %v（合言葉が付くはず）", got, err)
	}
	edEdit(t, svc, w, w.a, m.ID, "直した", 0)
	if got, err = svc.Get(ctx, w.b, w.wsID, w.convID, m.ID); err != nil || got.Body != "直した" || got.EditedAt == nil || got.ChangeSeq != 1 {
		t.Errorf("編集後の Get = %+v, %v", got, err)
	}
}

// 読める人・読めない人の表（Get・Changes・編集・削除）。
//
// | 人                                   | Get・Changes | 編集・削除                         | 根拠 |
// | 入っているメンバー                   | 読める       | 自分のものは可                     | F-13・F-11「読める人」 |
// | 入っていないパブリックの、ワークスペースのメンバー | 読める | 自分のものは可（Q-96）。他人のものは ErrNotAllowed | Q-96・F-11「読める人」 |
// | 入っていないパブリックの、オーナー   | 読める       | 他人のものを削除できる             | F-13「削除できる人」・A-01 |
// | 入っていないプライベートのメンバー・オーナー | ErrNotFound | ErrNotFound                | C-02・A-01「オーナーが入っていない…読めないので消せない」 |
// | やめた人・キックされた人・よその人   | ErrNotFound  | ErrNotFound                        | F-13「編集できる人」・F-11 |
func TestEditSceneReadPermissions(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	chSvc := channel.NewService(pool)

	// --- パブリック：入っていない人も読める ---
	pubW := edNewWorld(t, ws, pool, true)
	pm, _ := edSend(t, svc, pubW, pubW.a, "パブリックの文")
	edEdit(t, svc, pubW, pubW.a, pm.ID, "パブリックの直した文", 0)
	reader := pubNewMember(t, pool, pubW.wsID) // 会話に入っていないメンバー
	if g, err := svc.Get(ctx, reader, pubW.wsID, pubW.convID, pm.ID); err != nil || g.Body != "パブリックの直した文" {
		t.Errorf("入っていないメンバーの Get = %+v, %v", g, err)
	}
	if p, err := svc.Changes(ctx, reader, pubW.wsID, pubW.convID, 0); err != nil || len(p.Messages) != 1 {
		t.Errorf("入っていないメンバーの Changes = %+v, %v", p, err)
	}
	// 入っていないメンバーは、ほかの人のメッセージを編集・削除できない（読める人だが、書いた人でもオーナーでもない）。
	_, err := svc.Edit(ctx, reader, pubW.wsID, pubW.convID, pm.ID, "x", 1)
	edWantErr(t, "入っていないメンバーの、他人のメッセージの編集", err, ErrNotAllowed)
	_, err = svc.Delete(ctx, reader, pubW.wsID, pubW.convID, pm.ID)
	edWantErr(t, "入っていないメンバーの、他人のメッセージの削除", err, ErrNotAllowed)
	// 入っていないパブリックのオーナーは、ほかの人のメッセージを消せる。
	if _, err := chSvc.Leave(ctx, pubW.ownerID, pubW.wsID, pubW.convID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Get(ctx, pubW.ownerID, pubW.wsID, pubW.convID, pm.ID); err != nil {
		t.Errorf("入っていないオーナーの Get: %v", err)
	}
	if d, err := svc.Delete(ctx, pubW.ownerID, pubW.wsID, pubW.convID, pm.ID); err != nil || !d.Changed {
		t.Errorf("入っていないパブリックのオーナーの削除 = %+v, %v", d, err)
	}

	// --- プライベート：入っていない人は何もできない（オーナーも） ---
	privW := edNewWorld(t, ws, pool, false)
	rm, _ := edSend(t, svc, privW, privW.a, "プライベートの文")
	outsiders := map[string]int64{
		"入っていないメンバー":   pubNewMember(t, pool, privW.wsID),
		"どこにもいない人":     tNewUser(t, pool),
		"ほかのワークスペースの人": tNewChat(t, ws, pool).ownerID,
	}
	left := pubNewMember(t, pool, privW.wsID)
	tJoinConversation(t, pool, privW.convID, left)
	if _, err := ws.Leave(ctx, left, privW.wsID, tKey()); err != nil {
		t.Fatal(err)
	}
	outsiders["やめた人"] = left
	kicked := pubNewMember(t, pool, privW.wsID)
	tJoinConversation(t, pool, privW.convID, kicked)
	if _, err := ws.Kick(ctx, privW.ownerID, privW.wsID, kicked, tKey()); err != nil {
		t.Fatal(err)
	}
	outsiders["キックされた人"] = kicked
	// オーナーが会話から抜けたあと。
	if _, err := chSvc.Leave(ctx, privW.ownerID, privW.wsID, privW.convID); err != nil {
		t.Fatal(err)
	}
	outsiders["会話から抜けたオーナー"] = privW.ownerID

	for name, u := range outsiders {
		_, err := svc.Get(ctx, u, privW.wsID, privW.convID, rm.ID)
		edWantErr(t, name+"の Get", err, ErrNotFound)
		_, err = svc.Changes(ctx, u, privW.wsID, privW.convID, 0)
		edWantErr(t, name+"の Changes", err, ErrNotFound)
		_, err = svc.Edit(ctx, u, privW.wsID, privW.convID, rm.ID, "x", 0)
		edWantErr(t, name+"の編集", err, ErrNotFound)
		_, err = svc.Delete(ctx, u, privW.wsID, privW.convID, rm.ID)
		edWantErr(t, name+"の削除", err, ErrNotFound)
	}
	edWantUntouched(t, pool, "読めない人の操作", privW.convID, rm.ID, edRow{"プライベートの文", false, false, 0}, 0)
}

// =====================================================================
// 全マス表（D）古い画面からの操作（状況 × 出来事）
//
// | 状況                         | 自分のメッセージの編集・削除 | ほかの人のメッセージの削除（元オーナー／新オーナー） | 根拠 |
// | オーナーを譲ったあと         | 可                           | 元オーナー：ErrNotAllowed／新オーナー：可           | F-13「オーナーでなくなった画面からの削除」 |
// | キックされた・やめた         | ErrNotFound                  | -                                                    | F-13「編集できる人」 |
// | プライベートから抜けた       | ErrNotFound                  | -                                                    | F-13「編集できる人」・Q-96 |
// | パブリックから抜けた         | 可（Q-96）                   | -                                                    | Q-96 |
// | チャンネルが削除された       | ErrDeleted（編集・削除・Get・Changes すべて） | ErrDeleted                          | F-11「できないとき（会話）」・F-13 |
// | DM                           | 本人は可・相手は ErrNotAllowed・オーナーは ErrNotFound | -                         | F-12・F-13「削除できる人」 |
// =====================================================================

func TestEditSceneAfterOwnerTransfer(t *testing.T) {
	for _, public := range []bool{false, true} {
		svc, ws, pool := edOpen(t)
		ctx := context.Background()
		w := edNewWorld(t, ws, pool, public)
		mb, _ := edSend(t, svc, w, w.b, "b の文")
		mb2, _ := edSend(t, svc, w, w.b, "b の 2 つ目")
		mo, _ := edSend(t, svc, w, w.ownerID, "元オーナーの文")

		if _, err := ws.TransferOwner(ctx, w.ownerID, w.wsID, w.a, tKey()); err != nil {
			t.Fatal(err)
		}
		// 元オーナー（古い画面）が、ほかの人のメッセージを消そうとする：断る。メッセージは残る。
		_, err := svc.Delete(ctx, w.ownerID, w.wsID, w.convID, mb.ID)
		edWantErr(t, "元オーナーの削除", err, ErrNotAllowed)
		edWantUntouched(t, pool, "元オーナーの削除", w.convID, mb.ID, edRow{"b の文", false, false, 0}, 0)
		// 元オーナーが、自分のメッセージは、編集も削除もできる。
		if g := edEdit(t, svc, w, w.ownerID, mo.ID, "元オーナーが直した", 0); !g.Changed {
			t.Errorf("元オーナーが自分のメッセージを編集できない")
		}
		if d := edDelete(t, svc, w, w.ownerID, mo.ID); !d.Changed {
			t.Errorf("元オーナーが自分のメッセージを削除できない")
		}
		// 新しいオーナーは、ほかの人のメッセージを消せる。
		if d := edDelete(t, svc, w, w.a, mb.ID); !d.Changed {
			t.Errorf("新オーナーの削除 = %+v", d)
		}
		// 新オーナーでない b は、まだほかの人のものを消せない。
		if d := edDelete(t, svc, w, w.b, mb2.ID); !d.Changed {
			t.Errorf("b が自分のメッセージを削除できない")
		}
	}
}

func TestEditSceneAfterKickAndLeaveWorkspace(t *testing.T) {
	for _, how := range []string{"キック", "やめる"} {
		svc, ws, pool := edOpen(t)
		ctx := context.Background()
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "a の文")
		if how == "キック" {
			if _, err := ws.Kick(ctx, w.ownerID, w.wsID, w.a, tKey()); err != nil {
				t.Fatal(err)
			}
		} else {
			if _, err := ws.Leave(ctx, w.a, w.wsID, tKey()); err != nil {
				t.Fatal(err)
			}
		}
		_, err := svc.Edit(ctx, w.a, w.wsID, w.convID, m.ID, "あとから", 0)
		edWantErr(t, how+"のあとの編集", err, ErrNotFound)
		_, err = svc.Delete(ctx, w.a, w.wsID, w.convID, m.ID)
		edWantErr(t, how+"のあとの削除", err, ErrNotFound)
		edWantUntouched(t, pool, how, w.convID, m.ID, edRow{"a の文", false, false, 0}, 0)
		// オーナーは、出ていった人のメッセージも消せる（読める会話のチャンネルのメッセージ）。
		if d := edDelete(t, svc, w, w.ownerID, m.ID); !d.Changed {
			t.Errorf("%sのあと、オーナーが消せない", how)
		}
	}
	// パブリックでも同じ（ワークスペースのメンバーでなくなれば、読めない）。
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, true)
	m, _ := edSend(t, svc, w, w.a, "パブリックの a の文")
	if _, err := ws.Kick(ctx, w.ownerID, w.wsID, w.a, tKey()); err != nil {
		t.Fatal(err)
	}
	_, err := svc.Edit(ctx, w.a, w.wsID, w.convID, m.ID, "あとから", 0)
	edWantErr(t, "パブリックでのキックのあとの編集", err, ErrNotFound)
}

func TestEditSceneAfterLeavingChannel(t *testing.T) {
	ctx := context.Background()
	// プライベートから抜けたら、読めないので、できない。
	{
		svc, ws, pool := edOpen(t)
		chSvc := channel.NewService(pool)
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "プライベートの文")
		if _, err := chSvc.Leave(ctx, w.a, w.wsID, w.convID); err != nil {
			t.Fatal(err)
		}
		_, err := svc.Edit(ctx, w.a, w.wsID, w.convID, m.ID, "x", 0)
		edWantErr(t, "プライベートから抜けたあとの編集", err, ErrNotFound)
		_, err = svc.Delete(ctx, w.a, w.wsID, w.convID, m.ID)
		edWantErr(t, "プライベートから抜けたあとの削除", err, ErrNotFound)
		edWantUntouched(t, pool, "プライベートから抜けた", w.convID, m.ID, edRow{"プライベートの文", false, false, 0}, 0)
	}
	// パブリックから抜けても、読めるので、自分のメッセージは編集・削除できる（Q-96）。
	{
		svc, ws, pool := edOpen(t)
		chSvc := channel.NewService(pool)
		w := edNewWorld(t, ws, pool, true)
		m, _ := edSend(t, svc, w, w.a, "パブリックの文")
		m2, _ := edSend(t, svc, w, w.a, "パブリックの 2 つ目")
		if _, err := chSvc.Leave(ctx, w.a, w.wsID, w.convID); err != nil {
			t.Fatal(err)
		}
		if g, err := svc.Edit(ctx, w.a, w.wsID, w.convID, m.ID, "抜けたあとに直した", 0); err != nil || !g.Changed {
			t.Errorf("パブリックから抜けたあとの編集 = %+v, %v", g, err)
		}
		if d, err := svc.Delete(ctx, w.a, w.wsID, w.convID, m2.ID); err != nil || !d.Changed {
			t.Errorf("パブリックから抜けたあとの削除 = %+v, %v", d, err)
		}
		// 送るのは、入っていないのでできない（編集・削除とは別の決まり）。
		_, err := svc.Send(ctx, w.a, w.wsID, w.convID, "新しい文", tKey())
		edWantErr(t, "抜けたあとの送信", err, ErrNotJoined)
	}
}

func TestEditSceneAfterChannelDeleted(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	chSvc := channel.NewService(pool)
	for _, public := range []bool{false, true} {
		w := edNewWorld(t, ws, pool, public)
		m, _ := edSend(t, svc, w, w.a, "消えるチャンネルの文")
		if _, err := chSvc.Delete(ctx, w.ownerID, w.wsID, w.convID); err != nil {
			t.Fatal(err)
		}
		for name, u := range map[string]int64{"書いた人": w.a, "オーナー": w.ownerID, "ほかのメンバー": w.b} {
			_, err := svc.Edit(ctx, u, w.wsID, w.convID, m.ID, "x", 0)
			edWantErr(t, name+"の編集", err, ErrDeleted)
			_, err = svc.Delete(ctx, u, w.wsID, w.convID, m.ID)
			edWantErr(t, name+"の削除", err, ErrDeleted)
			_, err = svc.Get(ctx, u, w.wsID, w.convID, m.ID)
			edWantErr(t, name+"の Get", err, ErrDeleted)
			_, err = svc.Changes(ctx, u, w.wsID, w.convID, 0)
			edWantErr(t, name+"の Changes", err, ErrDeleted)
		}
		// 送信の 2 回目（合言葉は消えたメッセージごと消えている）も、チャンネルが消えたことで断る。
		_, err := svc.Send(ctx, w.a, w.wsID, w.convID, "あとから", tKey())
		edWantErr(t, "削除のあとの送信", err, ErrDeleted)
		// 削除済みチャンネルへの操作で、「変わった回数」は進めない。
		if n := edLastChange(t, pool, w.convID); n != 0 {
			t.Errorf("削除されたチャンネルの last_change = %d", n)
		}
	}
}

// DM：読めるのは 2 人だけ。本人は自分のものを編集・削除できる。相手・オーナー（入っていなければ）はできない。
func TestEditSceneDM(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	lo, hi := w.a, w.b
	if lo > hi {
		lo, hi = hi, lo
	}
	var dm int64
	if err := pool.QueryRow(ctx,
		`INSERT INTO conversations (workspace_id, kind, name, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', NULL, true, $2, $3) RETURNING id`,
		w.wsID, lo, hi).Scan(&dm); err != nil {
		t.Skipf("DM の会話を作る道具がない（作れない）: %v", err)
	}
	tJoinConversation(t, pool, dm, lo)
	tJoinConversation(t, pool, dm, hi)
	d := edWorld{tChat: tChat{ownerID: w.ownerID, wsID: w.wsID, convID: dm}, a: w.a, b: w.b}

	m, _ := edSend(t, svc, d, w.a, "a から b へ")
	if g := edEdit(t, svc, d, w.a, m.ID, "a が直した", 0); !g.Changed {
		t.Errorf("DM の本人の編集 = %+v", g)
	}
	// 相手は、編集も削除もできない（読めるが、書いた人ではない）。
	_, err := svc.Edit(ctx, w.b, w.wsID, dm, m.ID, "x", 1)
	edWantErr(t, "DM の相手の編集", err, ErrNotAllowed)
	_, err = svc.Delete(ctx, w.b, w.wsID, dm, m.ID)
	edWantErr(t, "DM の相手の削除", err, ErrNotAllowed)
	// DM に入っていないオーナーは、読めない・消せない。
	_, err = svc.Delete(ctx, w.ownerID, w.wsID, dm, m.ID)
	edWantErr(t, "DM に入っていないオーナーの削除", err, ErrNotFound)
	_, err = svc.Get(ctx, w.ownerID, w.wsID, dm, m.ID)
	edWantErr(t, "DM に入っていないオーナーの Get", err, ErrNotFound)
	// DM の 2 人のうちの 1 人がオーナーになっても、相手のメッセージは消せない（「DM は本人だけ」）。
	if _, err := ws.TransferOwner(ctx, w.ownerID, w.wsID, w.b, tKey()); err != nil {
		t.Fatal(err)
	}
	_, err = svc.Delete(ctx, w.b, w.wsID, dm, m.ID)
	edWantErr(t, "DM の相手（オーナー）の削除", err, ErrNotAllowed)
	edWantUntouched(t, pool, "DM", dm, m.ID, edRow{"a が直した", true, false, 1}, 1)
	// 本人は消せる。
	if g := edDelete(t, svc, d, w.a, m.ID); !g.Changed {
		t.Errorf("DM の本人の削除 = %+v", g)
	}
}

// =====================================================================
// 全マス表（E）2 回目の送信（Q-98）
//
// | 状況                                   | 結果                                                         | 根拠 |
// | 編集したあとで、最初の本文のまま 2 回目 | 新しく入れず前のメッセージを返す（今の本文のもの）。Replayed | Q-98・F-11「2 回届いた送信」 |
// | 編集したあとで、今の本文で 2 回目      | 別の送信として断る（ErrClientKeyMismatch）。入れない         | Q-98 |
// | 消えたあとの 2 回目                    | ErrMessageDeleted。入れ直さない                              | Q-98・F-13「送ったときの本文」 |
// | 指紋                                   | 最初の本文の SHA-256。編集で変わらない                       | DB 設計 messages |
// =====================================================================

func TestEditSceneReplayAfterEdit(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	key := tKey()
	first, err := svc.Send(ctx, w.a, w.wsID, w.convID, "  最初の文 \n", key)
	if err != nil {
		t.Fatal(err)
	}
	edEdit(t, svc, w, w.a, first.Message.ID, "直した文", 0)
	seq, rows := tLastSeq(t, pool, w.convID), tMsgCount(t, pool, w.convID)

	// 指紋は、送ったときの（直したあとの）本文のまま。
	var sum []byte
	if err := pool.QueryRow(ctx, `SELECT sent_body_sha256 FROM messages WHERE id = $1`, first.Message.ID).Scan(&sum); err != nil {
		t.Fatal(err)
	}
	if want := sha256.Sum256([]byte("最初の文")); string(sum) != string(want[:]) {
		t.Errorf("sent_body_sha256 が、最初に送った本文の SHA-256 でない（編集で変わった・直す前の本文から作った、など）")
	}

	// 最初の本文のままの 2 回目：前のメッセージ（今は直した文）を返す。
	again, err := svc.Send(ctx, w.a, w.wsID, w.convID, "最初の文", key)
	if err != nil {
		t.Fatalf("最初の本文での 2 回目の送信がエラー: %v（編集したあとでも、同じ送信と分かるはず）", err)
	}
	if !again.Replayed || again.Message.ID != first.Message.ID || again.Message.Body != "直した文" {
		t.Errorf("2 回目の送信 = %+v", again)
	}
	// 今の本文での 2 回目は、別の送信なので断る。
	_, err = svc.Send(ctx, w.a, w.wsID, w.convID, "直した文", key)
	edWantErr(t, "今の本文での 2 回目", err, ErrClientKeyMismatch)
	if tLastSeq(t, pool, w.convID) != seq || tMsgCount(t, pool, w.convID) != rows {
		t.Errorf("2 回目の送信で、行・通し番号が動いた")
	}
	if n := edLastChange(t, pool, w.convID); n != 1 {
		t.Errorf("2 回目の送信で last_change が動いた: %d", n)
	}
	// 別の会話での 2 回目は、今までどおり断る。
	other := tAddChannel(t, pool, w.wsID)
	tJoinConversation(t, pool, other, w.a)
	_, err = svc.Send(ctx, w.a, w.wsID, other, "最初の文", key)
	edWantErr(t, "別の会話での 2 回目", err, ErrClientKeyMismatch)
}

func TestEditSceneReplayAfterDelete(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	key := tKey()
	first, err := svc.Send(ctx, w.a, w.wsID, w.convID, "消される文", key)
	if err != nil {
		t.Fatal(err)
	}
	edDelete(t, svc, w, w.ownerID, first.Message.ID) // オーナーが消す
	seq, rows := tLastSeq(t, pool, w.convID), tMsgCount(t, pool, w.convID)

	_, err = svc.Send(ctx, w.a, w.wsID, w.convID, "消される文", key)
	edWantErr(t, "消えたあとの 2 回目の送信", err, ErrMessageDeleted)
	if tLastSeq(t, pool, w.convID) != seq || tMsgCount(t, pool, w.convID) != rows {
		t.Errorf("消えたあとの 2 回目の送信で、入れ直された（行 %d → %d）", rows, tMsgCount(t, pool, w.convID))
	}
	edWantUntouched(t, pool, "消えたあとの 2 回目", w.convID, first.Message.ID, edRow{"", false, true, 1}, 1)
	// 新しい合言葉なら、普通に送れる。
	if _, err := svc.Send(ctx, w.a, w.wsID, w.convID, "消される文", tKey()); err != nil {
		t.Errorf("新しい合言葉の送信: %v", err)
	}
	// ErrMessageDeleted の文は、画面に出す文の前半と同じ。
	if got := ErrMessageDeleted.Error(); got != "このメッセージは削除されました" {
		t.Errorf("ErrMessageDeleted の文 = %q", got)
	}
}

// =====================================================================
// 全マス表（F）同時（鍵の順番）。鍵を持つ tx で順番を決め、「待っていること」を見てから次へ進む。
//
// | 同時の組                                  | 順                | 結果                                                                       | 根拠 |
// | 編集と削除（同じメッセージ）              | 編集が先／削除が先 | 先に決まったほうが勝つ。削除が先なら編集は ErrMessageDeleted・番号を進めない | F-13「同時」・DB 5 |
// | 編集と編集（同じ版・違う本文）            | -                 | 先の 1 つだけ保存。あとは EditConflictError（Current は先の本文）            | Q-94・DB 5 ⑤ |
// | 編集と編集（同じ版・同じ本文）            | -                 | 先は Changed・あとは成功・Changed=false                                      | Q-94・Q-99 |
// | 削除と削除                                | -                 | 先は Changed・あとは成功・Changed=false。番号は 1 だけ進む                   | F-13「2 回届いた削除」 |
// | 別メッセージの編集 2 つ                   | 始めた順          | 番号は、確定した順（始めた順）に 1・2                                        | DB 5 ③ |
// | オーナーの削除とオーナーを譲る            | 譲るが先／戻す    | 譲るが先なら ErrNotAllowed。譲るが取り消されたら削除は通る。編集は待たない  | DB 5 ① |
// | 編集・削除とキック・やめる                | キックが先／取り消し | キックが先なら ErrNotFound。取り消されれば通る                            | DB 5 ② |
// | 編集・削除とプライベートから抜ける        | 抜けるが先        | 鍵を取ったあとの確かめで ErrNotFound                                         | DB 5 ④ |
// | 編集・削除とチャンネルの削除              | 削除が先          | ErrDeleted                                                                   | DB 5 ③ |
// =====================================================================

func TestEditSceneOrderEditAndDelete(t *testing.T) {
	for _, editFirst := range []bool{true, false} {
		name := "削除が先"
		if editFirst {
			name = "編集が先"
		}
		t.Run(name, func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, false)
			m, _ := edSend(t, svc, w, w.a, "元")
			lock, arg := edLockConv(w.convID)
			h := edNewHolder(t, pool, lock, arg)
			doEdit := func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "同時の編集", 0) }
			doDelete := func() <-chan edOut { return edGoDelete(svc, w.a, w.wsID, w.convID, m.ID) }
			var chE, chD <-chan edOut
			if editFirst {
				chE = h.start(t, "編集", doEdit)
				chD = h.start(t, "削除", doDelete)
			} else {
				chD = h.start(t, "削除", doDelete)
				chE = h.start(t, "編集", doEdit)
			}
			h.commit(t)
			e, d := edRecv(t, "編集", chE), edRecv(t, "削除", chD)
			if d.err != nil || !d.deleted.Changed {
				t.Fatalf("削除 = %+v", d)
			}
			if editFirst {
				if e.err != nil || !e.edited.Changed || e.edited.Change != 1 || d.deleted.Change != 2 {
					t.Errorf("編集が先: 編集 = %+v・削除の Change = %d、ほしいのは 編集が 1・削除が 2", e, d.deleted.Change)
				}
				edWantUntouched(t, pool, "編集が先", w.convID, m.ID, edRow{"", true, true, 2}, 2)
			} else {
				edWantErr(t, "削除が先のときの編集", e.err, ErrMessageDeleted)
				if d.deleted.Change != 1 {
					t.Errorf("削除が先: 削除の Change = %d、ほしいのは 1", d.deleted.Change)
				}
				// 断られた編集は、番号を進めず、編集済みの印も付けない。
				edWantUntouched(t, pool, "削除が先", w.convID, m.ID, edRow{"", false, true, 1}, 1)
			}
		})
	}
}

func TestEditSceneOrderTwoEdits(t *testing.T) {
	// 同じ版・違う本文：先の 1 つだけ。あとは版違いで断られ、Current は先の本文。
	t.Run("違う本文", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "元")
		lock, arg := edLockConv(w.convID)
		h := edNewHolder(t, pool, lock, arg)
		ch1 := h.start(t, "先の編集", func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "先の文", 0) })
		ch2 := h.start(t, "あとの編集", func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "あとの文", 0) })
		h.commit(t)
		r1, r2 := edRecv(t, "先", ch1), edRecv(t, "あと", ch2)
		if r1.err != nil || !r1.edited.Changed || r1.edited.Change != 1 {
			t.Errorf("先の編集 = %+v", r1)
		}
		var ce *EditConflictError
		if !errors.As(r2.err, &ce) || ce.Current.Body != "先の文" || ce.Current.ChangeSeq != 1 {
			t.Errorf("あとの編集 = %+v（版違いで断られ、Current は先の文のはず）", r2)
		}
		edWantUntouched(t, pool, "2 つの編集", w.convID, m.ID, edRow{"先の文", true, false, 1}, 1)
	})
	// 同じ版・同じ本文（2 回押し）：どちらも成功。変わるのは 1 回だけ。
	t.Run("同じ本文", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "元")
		lock, arg := edLockConv(w.convID)
		h := edNewHolder(t, pool, lock, arg)
		ch1 := h.start(t, "先", func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "同じ文", 0) })
		ch2 := h.start(t, "あと", func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "同じ文", 0) })
		h.commit(t)
		r1, r2 := edRecv(t, "先", ch1), edRecv(t, "あと", ch2)
		if r1.err != nil || !r1.edited.Changed {
			t.Errorf("先 = %+v", r1)
		}
		if r2.err != nil || r2.edited.Changed || r2.edited.Message.Body != "同じ文" {
			t.Errorf("あと = %+v（成功で、Changed=false のはず）", r2)
		}
		edWantUntouched(t, pool, "2 回押し", w.convID, m.ID, edRow{"同じ文", true, false, 1}, 1)
	})
}

func TestEditSceneOrderTwoDeletes(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "消す")
	lock, arg := edLockConv(w.convID)
	h := edNewHolder(t, pool, lock, arg)
	ch1 := h.start(t, "本人の削除", func() <-chan edOut { return edGoDelete(svc, w.a, w.wsID, w.convID, m.ID) })
	ch2 := h.start(t, "オーナーの削除", func() <-chan edOut { return edGoDelete(svc, w.ownerID, w.wsID, w.convID, m.ID) })
	h.commit(t)
	r1, r2 := edRecv(t, "本人", ch1), edRecv(t, "オーナー", ch2)
	if r1.err != nil || !r1.deleted.Changed || r1.deleted.Change != 1 {
		t.Errorf("先の削除 = %+v", r1)
	}
	if r2.err != nil || r2.deleted.Changed {
		t.Errorf("あとの削除 = %+v（成功で、Changed=false のはず）", r2)
	}
	edWantUntouched(t, pool, "2 つの削除", w.convID, m.ID, edRow{"", false, true, 1}, 1)
}

// 別々のメッセージの編集 2 つ：番号は、確定した順（鍵を取った順）に 1・2。後の番号が先に確定することはない。
func TestEditSceneOrderChangeNumbersFollowCommitOrder(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m1, _ := edSend(t, svc, w, w.a, "1")
	m2, _ := edSend(t, svc, w, w.b, "2")
	lock, arg := edLockConv(w.convID)
	h := edNewHolder(t, pool, lock, arg)
	// m2 の編集を先に始める。
	ch2 := h.start(t, "m2 の編集", func() <-chan edOut { return edGoEdit(svc, w.b, w.wsID, w.convID, m2.ID, "2 直", 0) })
	ch1 := h.start(t, "m1 の編集", func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m1.ID, "1 直", 0) })
	h.commit(t)
	r2, r1 := edRecv(t, "m2", ch2), edRecv(t, "m1", ch1)
	if r2.err != nil || r1.err != nil {
		t.Fatalf("エラー: %v / %v", r2.err, r1.err)
	}
	if r2.edited.Change != 1 || r1.edited.Change != 2 {
		t.Errorf("番号 = m2:%d・m1:%d、ほしいのは m2:1・m1:2（始めた順＝確定した順）", r2.edited.Change, r1.edited.Change)
	}
}

// 削除とオーナーを譲る（workspaces の行の鍵で順に決まる）。
func TestEditSceneOrderOwnerDeleteAndTransfer(t *testing.T) {
	// 譲るが先に確定：元オーナーの削除は、鍵を取ったあとの確かめで断られる。
	t.Run("譲るが先", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "a の文")
		lock, arg := edLockWorkspace(w.wsID)
		h := edNewHolder(t, pool, lock, arg)
		ch := h.start(t, "オーナーの削除", func() <-chan edOut { return edGoDelete(svc, w.ownerID, w.wsID, w.convID, m.ID) })
		if _, err := h.tx.Exec(context.Background(), `UPDATE workspaces SET owner_id = $1 WHERE id = $2`, w.a, w.wsID); err != nil {
			t.Fatal(err)
		}
		h.commit(t)
		r := edRecv(t, "オーナーの削除", ch)
		edWantErr(t, "譲ったあとに確定した削除", r.err, ErrNotAllowed)
		edWantUntouched(t, pool, "譲るが先", w.convID, m.ID, edRow{"a の文", false, false, 0}, 0)
	})
	// 譲るが取り消された：削除は通る。
	t.Run("譲るを取り消す", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "a の文")
		lock, arg := edLockWorkspace(w.wsID)
		h := edNewHolder(t, pool, lock, arg)
		ch := h.start(t, "オーナーの削除", func() <-chan edOut { return edGoDelete(svc, w.ownerID, w.wsID, w.convID, m.ID) })
		h.rollback(t)
		if r := edRecv(t, "オーナーの削除", ch); r.err != nil || !r.deleted.Changed {
			t.Errorf("取り消されたあとの削除 = %+v", r)
		}
	})
	// 編集は workspaces の鍵を取らない（待たない）。
	t.Run("編集は待たない", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "a の文")
		lock, arg := edLockWorkspace(w.wsID)
		h := edNewHolder(t, pool, lock, arg)
		ch := edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "待たずに直す", 0)
		// 編集は ① を飛ばす決まり：workspaces の行の鍵を待ったら落ちる。
		if r := h.noWait(t, "編集（workspaces の行の鍵）", ch); r.err != nil || !r.edited.Changed {
			t.Errorf("編集 = %+v", r)
		}
		h.rollback(t)
	})
}

// 編集・削除とキック（自分のメンバーの行の鍵で順に決まる）。
func TestEditSceneOrderKick(t *testing.T) {
	for _, op := range []string{"編集", "削除"} {
		run := func(svc *Service, w edWorld, id int64) func() <-chan edOut {
			if op == "編集" {
				return func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, id, "キックと同時", 0) }
			}
			return func() <-chan edOut { return edGoDelete(svc, w.a, w.wsID, w.convID, id) }
		}
		t.Run(op+"・キックが先", func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, false)
			m, _ := edSend(t, svc, w, w.a, "a の文")
			h := edNewHolder(t, pool, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, w.wsID, w.a)
			ch := h.start(t, op, run(svc, w, m.ID))
			h.commit(t)
			r := edRecv(t, op, ch)
			edWantErr(t, "キックが先に確定した"+op, r.err, ErrNotFound)
			edWantUntouched(t, pool, op, w.convID, m.ID, edRow{"a の文", false, false, 0}, 0)
		})
		t.Run(op+"・キックが取り消される", func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, false)
			m, _ := edSend(t, svc, w, w.a, "a の文")
			h := edNewHolder(t, pool, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, w.wsID, w.a)
			ch := h.start(t, op, run(svc, w, m.ID))
			h.rollback(t)
			if r := edRecv(t, op, ch); r.err != nil {
				t.Errorf("取り消されたあとの%s: %v（待ったあとにいつも断る作りの間違い）", op, r.err)
			}
		})
	}
	// 自分のメンバーの行の鍵は「共有」：ほかの人の行を書き換えていても、待たない。
	t.Run("ほかの人の行の鍵では待たない", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		m, _ := edSend(t, svc, w, w.a, "a の文")
		h := edNewHolder(t, pool, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, w.wsID, w.b)
		ch := edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "待たない", 0)
		if r := h.noWait(t, "編集（ほかの人のメンバーの行の鍵）", ch); r.err != nil {
			t.Errorf("編集 = %+v", r)
		}
		h.rollback(t)
	})
}

// 編集・削除と、プライベートから抜ける（会話の行の鍵を待ったあとに、読めるかを確かめ直す）。
func TestEditSceneOrderLeavePrivate(t *testing.T) {
	for _, op := range []string{"編集", "削除"} {
		t.Run(op, func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, false)
			m, _ := edSend(t, svc, w, w.a, "a の文")
			lock, arg := edLockConv(w.convID)
			h := edNewHolder(t, pool, lock, arg)
			var ch <-chan edOut
			if op == "編集" {
				ch = h.start(t, op, func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "抜けと同時", 0) })
			} else {
				ch = h.start(t, op, func() <-chan edOut { return edGoDelete(svc, w.a, w.wsID, w.convID, m.ID) })
			}
			if _, err := h.tx.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.convID, w.a); err != nil {
				t.Fatal(err)
			}
			h.commit(t)
			r := edRecv(t, op, ch)
			edWantErr(t, "抜けたあとに鍵を取れた"+op, r.err, ErrNotFound)
			edWantUntouched(t, pool, op, w.convID, m.ID, edRow{"a の文", false, false, 0}, 0)
		})
	}
}

// 編集・削除と、チャンネルの削除（会話の行の鍵で順に決まる）。削除が先なら ErrDeleted。
func TestEditSceneOrderChannelDelete(t *testing.T) {
	for _, op := range []string{"編集", "削除"} {
		t.Run(op, func(t *testing.T) {
			svc, ws, pool := edOpen(t)
			w := edNewWorld(t, ws, pool, false)
			m, _ := edSend(t, svc, w, w.a, "a の文")
			lock, arg := edLockConv(w.convID)
			h := edNewHolder(t, pool, lock, arg)
			var ch <-chan edOut
			if op == "編集" {
				ch = h.start(t, op, func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "削除と同時", 0) })
			} else {
				ch = h.start(t, op, func() <-chan edOut { return edGoDelete(svc, w.a, w.wsID, w.convID, m.ID) })
			}
			ctx := context.Background()
			// チャンネルの削除と同じ変更（印を付け、入っている行とメッセージを消す。DB 設計書 5「チャンネルを削除する」）。
			for _, q := range []string{
				`UPDATE conversations SET deleted_at = now() WHERE id = $1`,
				`DELETE FROM messages WHERE conversation_id = $1`,
				`DELETE FROM conversation_members WHERE conversation_id = $1`,
			} {
				if _, err := h.tx.Exec(ctx, q, w.convID); err != nil {
					t.Fatal(err)
				}
			}
			h.commit(t)
			edWantErr(t, "削除が先に確定した"+op, edRecv(t, op, ch).err, ErrDeleted)
			if n := edLastChange(t, pool, w.convID); n != 0 {
				t.Errorf("last_change = %d（断ったので進めない）", n)
			}
		})
	}
}

// 本物のチャンネル削除と、編集・削除を同時に走らせる：結果は、成功か ErrDeleted のどちらかだけ。
func TestEditSceneRaceChannelDelete(t *testing.T) {
	svc, ws, pool := edOpen(t)
	chSvc := channel.NewService(pool)
	for round := 0; round < 10; round++ {
		w := edNewWorld(t, ws, pool, round%2 == 0)
		var ids []int64
		for i := 0; i < 6; i++ {
			m, _ := edSend(t, svc, w, w.a, "m"+strconv.Itoa(i))
			ids = append(ids, m.ID)
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, len(ids)+1)
		for i, id := range ids {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
				defer cancel()
				if i%2 == 0 {
					_, errs[i] = svc.Edit(ctx, w.a, w.wsID, w.convID, id, "同時に直す"+strconv.Itoa(i), 0)
				} else {
					_, errs[i] = svc.Delete(ctx, w.a, w.wsID, w.convID, id)
				}
			}()
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, errs[len(ids)] = chSvc.Delete(context.Background(), w.ownerID, w.wsID, w.convID)
		}()
		close(start)
		wg.Wait()
		for i, err := range errs {
			if err != nil && !errors.Is(err, ErrDeleted) {
				t.Errorf("%d 回目・%d 番目: err = %v（成功か ErrDeleted のはず）", round, i, err)
			}
		}
		if errs[len(ids)] != nil {
			t.Errorf("%d 回目: チャンネルの削除が失敗: %v", round, errs[len(ids)])
		}
		// 終わったあと：すべて ErrDeleted。
		_, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, ids[0], "あとから", 0)
		edWantErr(t, "終わったあとの編集", err, ErrDeleted)
	}
}

// 送信と編集を同時に走らせる：通し番号と変わった回数の番号は、それぞれ重ならず・飛ばない（会話の行の鍵で 1 つずつ順に決まる）。
func TestEditSceneRaceSendAndEdit(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	const n = 30
	var ids []int64
	for i := 0; i < n; i++ {
		m, _ := edSend(t, svc, w, w.a, "m"+strconv.Itoa(i))
		ids = append(ids, m.ID)
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	var mu sync.Mutex
	changes := map[int64]int64{} // メッセージ番号 → Change
	fail := func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		t.Errorf(format, args...)
	}
	for i, id := range ids {
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			got, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, id, "直した"+strconv.Itoa(i), 0)
			if err != nil || !got.Changed {
				fail("編集 %d: %+v, %v", i, got, err)
				return
			}
			mu.Lock()
			changes[id] = got.Change
			mu.Unlock()
		}()
		go func() {
			defer wg.Done()
			<-start
			if _, err := svc.Send(context.Background(), w.b, w.wsID, w.convID, "同時の送信"+strconv.Itoa(i), tKey()); err != nil {
				fail("送信 %d: %v", i, err)
			}
		}()
	}
	close(start)
	wg.Wait()

	if got := tLastSeq(t, pool, w.convID); got != 2*n {
		t.Errorf("last_seq = %d、ほしいのは %d", got, 2*n)
	}
	if got := tMsgCount(t, pool, w.convID); got != 2*n {
		t.Errorf("行 = %d", got)
	}
	if got := edLastChange(t, pool, w.convID); got != n {
		t.Errorf("last_change = %d、ほしいのは %d", got, n)
	}
	seen := map[int64]bool{}
	for id, c := range changes {
		if c < 1 || c > n || seen[c] {
			t.Errorf("メッセージ %d の Change = %d（1〜%d で重ならないはず）", id, c, n)
		}
		seen[c] = true
		if r := edGetRow(t, pool, id); r.ChangeSeq != c {
			t.Errorf("メッセージ %d: DB の change_seq = %d、返った Change = %d", id, r.ChangeSeq, c)
		}
	}
	// 通し番号が重なっていない・飛んでいない。
	if d := tCount(t, pool, `SELECT count(DISTINCT seq) FROM messages WHERE conversation_id = $1`, w.convID); d != 2*n {
		t.Errorf("通し番号の種類 = %d", d)
	}
}

// 読む瞬間の整合：一覧・Changes の LastChange は、返ったメッセージの ChangeSeq の最大より小さくならない
// （メッセージと同じ瞬間の DB の中身で読む。Q-93）。直し続ける間、読み続ける。
func TestEditSceneRaceReadSnapshot(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := edNewWorld(t, ws, pool, false)
	var ids []int64
	for i := 0; i < 20; i++ {
		m, _ := edSend(t, svc, w, w.a, "m"+strconv.Itoa(i))
		ids = append(ids, m.ID)
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	// 読む側を何回で終えるかは、時間ではなく回数で決める（Q-268・Q-275。遅い PC でも、読む回数と、その間に
	// 直った回数が同じになり、「直し続ける間に読む」場面が薄くならない）。
	var edits atomic.Int64
	var editorEnded atomic.Bool
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer editorEnded.Store(true)
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			// 版は毎回読み直して送る（編集する人は 1 人なので、断られない）。
			cur, gerr := svc.Get(ctx, w.a, w.wsID, w.convID, ids[i%len(ids)])
			if gerr != nil {
				t.Errorf("Get: %v", gerr)
				return
			}
			if _, err := svc.Edit(ctx, w.a, w.wsID, w.convID, ids[i%len(ids)], "直し"+strconv.Itoa(i), cur.ChangeSeq); err != nil {
				t.Errorf("編集: %v", err)
				return
			}
			edits.Add(1)
		}
	}()
	// 読む回数が足り、かつその間に直された回数も足りたら終える（直す側が失敗で止まったときは、直された回数を待たない）。
	// 見切りは、止まりつづけないためだけ（合否ではない）。
	// 見切りで落とすときも、直す側を止めてから終える（t を使う流れを残したまま、テストを終えない）。
	defer func() {
		close(stop)
		wg.Wait()
	}()
	const readRounds, minEdits = 300, 100
	giveUp := testwait.After()
	for reads := 0; ; reads++ {
		if reads >= readRounds && (edits.Load() >= minEdits || editorEnded.Load()) {
			break
		}
		select {
		case <-giveUp:
			// 黙って終えると、決めた回数を読めていないのに通ってしまう。
			t.Fatalf("見切りまでに、読む %d 回・直す %d 回に届きません（読んだ %d 回・直した %d 回）", readRounds, minEdits, reads, edits.Load())
		default:
		}
		page, err := svc.Latest(ctx, w.b, w.wsID, w.convID)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range page.Messages {
			if m.ChangeSeq > page.LastChange {
				t.Errorf("一覧: メッセージの change_seq %d が LastChange %d より大きい（別々の瞬間に読んでいる）", m.ChangeSeq, page.LastChange)
			}
		}
		cp, err := svc.Changes(ctx, w.b, w.wsID, w.convID, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range cp.Messages {
			if m.ChangeSeq > cp.LastChange {
				t.Errorf("Changes: メッセージの change_seq %d が LastChange %d より大きい", m.ChangeSeq, cp.LastChange)
			}
		}
	}
}

// 編集・削除（本人・オーナー）・オーナーを譲る・キック・やめる・送信・チャンネルから抜けるを、いっせいに走らせる。
// 鍵の取り方の順番が食い違っていると、デッドロック（PostgreSQL が片方を失敗させる）や、止まって時間切れになる。
// 許される結果は、成功・断り（決まった種類）だけ。終わったあと、変わった回数の番号は、成功した変化の数と同じ。
func TestEditSceneRaceMixedNoDeadlock(t *testing.T) {
	svc, ws, pool := edOpen(t)
	chSvc := channel.NewService(pool)
	for round := 0; round < 12; round++ {
		w := edNewWorld(t, ws, pool, round%2 == 0)
		c := pubNewMember(t, pool, w.wsID)
		tJoinConversation(t, pool, w.convID, c)
		var ids []int64
		for i := 0; i < 8; i++ {
			author := []int64{w.a, w.b, c}[i%3]
			m, _ := edSend(t, svc, w, author, "m"+strconv.Itoa(i))
			ids = append(ids, m.ID)
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		var mu sync.Mutex
		changedCount := int64(0)
		allowed := func(err error) bool {
			var ce *EditConflictError
			return err == nil || errors.Is(err, ErrNotAllowed) || errors.Is(err, ErrNotFound) || errors.Is(err, ErrMessageDeleted) ||
				errors.Is(err, ErrNotJoined) || errors.Is(err, ErrDeleted) || errors.As(err, &ce)
		}
		record := func(label string, changed bool, err error) {
			mu.Lock()
			defer mu.Unlock()
			if !allowed(err) {
				t.Errorf("%d 回目・%s: 想定外のエラー: %v", round, label, err)
			}
			if err == nil && changed {
				changedCount++
			}
		}
		spawn := func(label string, f func(ctx context.Context) (bool, error)) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
				defer cancel()
				changed, err := f(ctx)
				record(label, changed, err)
			}()
		}
		for i, id := range ids {
			author := []int64{w.a, w.b, c}[i%3]
			spawn("本人の編集"+strconv.Itoa(i), func(ctx context.Context) (bool, error) {
				g, err := svc.Edit(ctx, author, w.wsID, w.convID, id, "直し"+strconv.Itoa(i), 0)
				return g.Changed, err
			})
			spawn("オーナーの削除"+strconv.Itoa(i), func(ctx context.Context) (bool, error) {
				d, err := svc.Delete(ctx, w.ownerID, w.wsID, w.convID, id)
				return d.Changed, err
			})
			spawn("本人の削除"+strconv.Itoa(i), func(ctx context.Context) (bool, error) {
				d, err := svc.Delete(ctx, author, w.wsID, w.convID, id)
				return d.Changed, err
			})
		}
		spawn("送信", func(ctx context.Context) (bool, error) {
			_, err := svc.Send(ctx, w.a, w.wsID, w.convID, "同時の送信", tKey())
			return false, err
		})
		wg.Add(3)
		for label, f := range map[string]func() error{
			"オーナーを譲る": func() error {
				_, err := ws.TransferOwner(context.Background(), w.ownerID, w.wsID, w.b, tKey())
				return err
			},
			"キック": func() error { _, err := ws.Kick(context.Background(), w.ownerID, w.wsID, c, tKey()); return err },
			"チャンネルから抜ける": func() error {
				_, err := chSvc.Leave(context.Background(), w.a, w.wsID, w.convID)
				return err
			},
		} {
			go func() {
				defer wg.Done()
				<-start
				// 譲ると、キックは「オーナーでない」で断られることがある。ここでは、デッドロック・時間切れでないことだけを見る。
				if err := f(); err != nil && (strings.Contains(err.Error(), "deadlock") || errors.Is(err, context.DeadlineExceeded)) {
					mu.Lock()
					t.Errorf("%d 回目・%s: %v", round, label, err)
					mu.Unlock()
				}
			}()
		}
		close(start)
		done := make(chan struct{})
		go func() { wg.Wait(); close(done) }()
		select {
		case <-done:
		case <-testwait.After(): // 見切り（合否ではない）
			t.Fatalf("%d 回目: 見切り（合否ではない）まで終わらない（鍵の待ち合いで止まっている）", round)
		}
		if got := edLastChange(t, pool, w.convID); got != changedCount {
			t.Errorf("%d 回目: last_change = %d、成功した変化の数 = %d（変えなかった・断った操作で進んだ・進んでいない）", round, got, changedCount)
		}
		if d := tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND change_seq > $2`, w.convID, changedCount); d != 0 {
			t.Errorf("%d 回目: last_change より大きい change_seq がある", round)
		}
	}
}
