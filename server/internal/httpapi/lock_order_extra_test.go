package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 鍵の順番の、足りなかった場面を足すテスト（lkm・lkw に入っていなかったもの。PR 前のレビューと差分の再レビューで見つけた）。
// 根拠は、DB 設計書「5. 同時に起きたときの決まり」の行と、機能定義書 F-12・F-17・F-19・F-22〜F-24 だけ。
// 作りの中身は見ずに、返事と DB の行で確かめる。
//   - リアクションを取り消す × キック・やめる（TestLkxReactionRemoveAndExit）
//   - 鍵をかけずに読むところ：検索・結果の読み直し × キック（TestLkxSearchAndRefreshWhileKickPending）
//   - 同じ人のキックと、その人の招待リンクでの入り直し（TestLkxRejoinAndKickSamePerson）
//   - 鍵を待っている間の打ち切り：鍵を待つ操作 18 マスの表（TestLkxCancelWhileWaitingOnMemberRow。返事の番号は、
//     後回しの記録 L-47 で直すまでの今の作りを比べる）
//   - 共有の鍵を持つ tx がいても待たない：workspaces の行（TestLkxWorkspaceSharedLockDoesNotWait）と、
//     人の行の残りの組み合わせ（TestLkxSharedLockDoesNotWaitMore）。鍵を強くしすぎる取りちがいを落とす
//
// 順の作り方は lock_order_member_test.go と同じ（memOrdered：待ちが見えてから次を始める）。時間では合否を決めない。
// 待ちは memLockWaiters（pg_blocking_pids でたどれるものだけ）で数える。
// 名前は、ほかと重ならないよう、すべて lkx（テストは TestLkx）で始める。

// lkxCall は、ctx つきで 1 回呼ぶ（打ち切りのテストで、呼び出しに ctx を渡すため）。
func lkxCall(ctx context.Context, h http.Handler, method, path string, body []byte, contentType string, p memP, withHeader bool) *httptest.ResponseRecorder {
	var r io.Reader = http.NoBody
	if body != nil {
		r = bytes.NewReader(body)
	}
	req := httptest.NewRequestWithContext(ctx, method, path, r)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	req.AddCookie(p.c)
	if withHeader {
		for k, v := range expectHeader(p.id) {
			req.Header.Set(k, v)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// =====================================================================
// 場面 X1：リアクションの取り消し × キック・やめる
// =====================================================================

// リアクションを取り消す処理も、付けるときと同じ順で、自分の行に FOR SHARE の鍵をかけて active かを確かめる
// （DB 設計書「リアクションを付ける・取り消す（F-17）」＝編集と同じ順の ②）。
//   - 出ていくが先：取り消しは「見つかりません」（404 not_found）。付いている reactions の行は残る。会話の last_change は進まない。
//   - 取り消しが先：200（changed:true）で消える（行 0 件・last_change が 1 進む）。そのあと、キック・やめるが成功する。
func TestLkxReactionRemoveAndExit(t *testing.T) {
	base := newMemEnv(t)
	for _, ex := range lkmExits {
		for _, ord := range lkmOrders {
			name := ex.name + "・" + ord.name
			t.Run(name, func(t *testing.T) {
				e := base.fresh(t)
				p := e.newPerson(t, "active")
				m := edxSend(t, e, e.ownerP(), e.pub, "取り消されるリアクションの文")
				rxxOK(t, rxxAdd(t, e, p, e.pub, m.ID, rxxThumbs), true)
				if n := rxxRows(t, e, m.ID); n != 1 {
					t.Fatalf("前準備：reactions の行 = %d、ほしいのは 1", n)
				}
				lastBefore := edxLastChange(t, e, e.pub)
				exitRec, rmRec := lkmPair(t, name, e, p, ex, ord.exitFirst, func() *httptest.ResponseRecorder {
					return rxxRemove(t, e, p, e.pub, m.ID, rxxThumbs)
				})
				memWant(t, exitRec, ex.name, http.StatusOK, "", "")
				if ord.exitFirst {
					wsWantError(t, rmRec, http.StatusNotFound, "not_found")
					if n := rxxRows(t, e, m.ID); n != 1 {
						t.Errorf("断られた取り消しなのに、reactions の行が %d 件（ほしいのは 1 件のまま）", n)
					}
					if got := edxLastChange(t, e, e.pub); got != lastBefore {
						t.Errorf("断られたのに last_change が %d → %d に進みました", lastBefore, got)
					}
				} else {
					rxxOK(t, rmRec, true)
					if n := rxxRows(t, e, m.ID); n != 0 {
						t.Errorf("取り消しが先なのに、reactions の行が %d 件残っています", n)
					}
					if got := edxLastChange(t, e, e.pub); got != lastBefore+1 {
						t.Errorf("last_change = %d、ほしいのは %d", got, lastBefore+1)
					}
				}
				lkmWantStatus(t, e, p, ex.final)
				lkmWantNoChannelRows(t, e, p)
			})
		}
	}
}

// =====================================================================
// 場面 X2：検索・結果の読み直し × キック（鍵をかけずに読むところ）
// =====================================================================

// 検索（F-19）と結果の読み直しは、人の行に鍵をかけない（DB 設計書「鍵をかけずに読むところ」⑤：書きかえない読みは、同じ瞬間の中身で読めば足りる）。
//   - キックが確定する前（キックの tx が人の行に鍵を持って止まっている間）：待たずに（待ちが見えたら落とす）、まだメンバーとして結果が返る（200）。
//   - キックが確定したあと：検索も読み直しも、404 not_found（もうメンバーではない）。
func TestLkxSearchAndRefreshWhileKickPending(t *testing.T) {
	base := newMemEnv(t)
	for _, kind := range []string{"検索", "読み直し"} {
		t.Run(kind, func(t *testing.T) {
			e := base.fresh(t)
			p := e.newPerson(t, "active")
			tok := srchTok(t)
			m := edxSend(t, e, e.ownerP(), e.pub, tok+" 検索される文")
			run := func() *httptest.ResponseRecorder {
				if kind == "検索" {
					return srchGetRec(t, e, p, srchQ(tok))
				}
				return srfGet(t, e, p, srfIDs(m.ID))
			}
			wantHit := func(rec *httptest.ResponseRecorder, label string) {
				if rec.Code != http.StatusOK {
					t.Errorf("%s = %d（%s）、ほしいのは 200", label, rec.Code, rec.Body.String())
					return
				}
				var ids []int64
				if kind == "検索" {
					ids = srchDecode(t, rec).ids()
				} else {
					r, _ := srfDecode(t, rec)
					ids = r.ids()
				}
				if len(ids) != 1 || ids[0] != m.ID {
					t.Errorf("%s の中身 = %v、ほしいのは [%d]", label, ids, m.ID)
				}
			}

			// キックの tx が人の行の鍵を持って止まっている間：待たずに結果が返る。
			rec := lkmNoWait(t, "キック確定前の"+kind, lkmMemberLock(e.wid, p.id, "NO KEY UPDATE"), run)
			wantHit(rec, kind+"（キック確定前）")

			// キックが確定したあと：404 not_found。
			memWant(t, e.kick(t, e.ownerP(), p.id), "キック", http.StatusOK, "", "")
			wsWantError(t, run(), http.StatusNotFound, "not_found")
		})
	}
}

// =====================================================================
// 場面 X3：やめた人の入り直し × オーナーのキック（同じ人の行）
// =====================================================================

// やめた人（left）が招待リンクで入り直すのと、オーナーがその人をキックするのが、同時（DB 設計書：どちらも人の行に鍵をかけてから status を読む）。
//   - 入り直しが先：入り直しは成功（200・already_member:false）。そのあと、キックは active になった人を見て成功し、kicked（kicked_at あり）。
//     その人の全部のチャンネルの行（全員のチャンネルも）が残らない。
//   - キックが先：キックは left の人なので「もういません」（409 target_not_member）で断る（kicked_at は入らない）。
//     そのあと、入り直しは成功し、active。全員のチャンネルの行が入る。
func TestLkxRejoinAndKickSamePerson(t *testing.T) {
	base := newMemEnv(t)
	for _, rejoinFirst := range []bool{true, false} {
		name := "キックが先"
		if rejoinFirst {
			name = "入り直しが先"
		}
		t.Run(name, func(t *testing.T) {
			e := base.fresh(t)
			o := e.ownerP()
			link := e.mustInvite(t, o)
			p := e.newPerson(t, "left")
			join := memStep{"入り直し", true, func() *httptest.ResponseRecorder { return e.join(t, p, link) }}
			kick := memStep{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, o, p.id) }}
			steps := []memStep{kick, join}
			if rejoinFirst {
				steps = []memStep{join, kick}
			}
			res := memOrdered(t, name, lkmMemberLock(e.wid, p.id, "NO KEY UPDATE"), steps, nil)
			joinRec, kickRec := res[0], res[1]
			if !rejoinFirst {
				joinRec, kickRec = res[1], res[0]
			}
			r := e.snap(t).Rows[p.id]
			if rejoinFirst {
				lkmAlready(t, joinRec, "入り直し（先）", false)
				memWant(t, kickRec, "キック（入り直しのあと）", http.StatusOK, "", "")
				if r.Status != "kicked" || r.KickedAt == "" {
					t.Errorf("行 = %+v、ほしいのは kicked・kicked_at あり", r)
				}
				lkmWantNoChannelRows(t, e, p) // 全員のチャンネル（general）もふくむ
				if n := e.rows(t, e.cid, p.id); n != 0 {
					t.Errorf("全員のチャンネルの行が %d 件残っています", n)
				}
			} else {
				memWant(t, kickRec, "キック（先。やめた人）", http.StatusConflict, "target_not_member", memMsgNotMember)
				lkmAlready(t, joinRec, "入り直し（キックのあと）", false)
				if r.Status != "active" || r.KickedAt != "" {
					t.Errorf("行 = %+v、ほしいのは active・kicked_at なし", r)
				}
				if n := e.rows(t, e.cid, p.id); n != 1 {
					t.Errorf("全員のチャンネルの行 = %d、ほしいのは 1", n)
				}
			}
		})
	}
}

// =====================================================================
// 場面 X4：鍵を待っている間の打ち切り（鍵を待つ全部の操作）
// =====================================================================

// lkxJSON は、本文を JSON にする。
func lkxJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// lkxWant は、打ち切られた呼び出しの、今の作りの返事。
// errCode が空でなければ、その code のエラー（code と status を比べる）。空なら、本文が空であること（何も書かずに返っている）。
// 後回しの記録 L-47 で、打ち切りを 500 にしない直しをする。そのときこのテストが落ちて気づけるようにするため、
// 今の作りの番号（送信・参加・編集・削除・リアクション・招待・DM・入る・抜ける・チャンネルの削除・リンクの作成と無効は 500 internal、
// 添付のアップロードは何も書かない＝記録は 200 で本文が空）を比べている。直したあとは、ここの番号を、直した返事に変える。
type lkxWant struct {
	code    int
	errCode string
}

// lkxCancelCase は、打ち切りの表の 1 マス（1 つの操作と、それが最初に待つ行）。
type lkxCancelCase struct {
	run   func(ctx context.Context) *httptest.ResponseRecorder // その操作（ctx つき）
	lock  func(ctx context.Context, tx pgx.Tx) error           // holder がかける鍵（その操作が最初に待つ行と、ぶつかるもの）
	state func() string                                        // その操作の表の中身（打ち切りでは変わらず、やり直しでは変わる）
	retry int                                                  // やり直したときの成功の番号
	want  lkxWant                                              // 打ち切られたときの、今の作りの返事
}

// lkxMsgState は、メッセージの中身と、会話の last_change と、リアクションの数をひとまとめにした文字。
func lkxMsgState(t *testing.T, e memEnv, conv, mid int64) string {
	t.Helper()
	var s string
	if err := e.pool.QueryRow(context.Background(), `
		SELECT m.body || '|' || coalesce(m.edited_at::text, '') || '|' || m.change_seq || '|' || (m.deleted_at IS NOT NULL)::text
		       || '|' || c.last_change || '|' || (SELECT count(*) FROM reactions r WHERE r.message_id = m.id)
		FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = $1`, mid).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

// lkxMsgLock は、tx で、メッセージの行に FOR NO KEY UPDATE の鍵をかける（編集・削除の ⑤ が待つ行）。
func lkxMsgLock(mid int64) func(ctx context.Context, tx pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var x int64
		return tx.QueryRow(ctx, `SELECT id FROM messages WHERE id = $1 FOR NO KEY UPDATE`, mid).Scan(&x)
	}
}

// lkxInviteLock は、tx で、招待リンクの行に FOR NO KEY UPDATE の鍵をかける。
func lkxInviteLock(token string) func(ctx context.Context, tx pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var x int64
		return tx.QueryRow(ctx, `SELECT id FROM invites WHERE token = $1 FOR NO KEY UPDATE`, token).Scan(&x)
	}
}

// 人の行に FOR NO KEY UPDATE の鍵を持つ tx、または workspaces・招待の行に鍵を持つ tx を置くと、鍵を待つ操作は、その行の鍵を待つ
// （DB 設計書「5. 同時に起きたときの決まり」の各操作の「最初の鍵」と「鍵をかける順」）。
// 待ちが見えてから ctx を打ち切り、holder を放す。確かめること：
//  1. 返事は、今の作りの番号（lkxWant。L-47 で変わるとき気づくため）。
//  2. DB が何も変わっていない（snap・その操作の表の中身）。
//  3. 同じ操作をやり直すと、成功する（その操作の表の中身が変わる）。
//
// 1 マス 1 本（サブテスト）。表は、人の行 → 「自分の行」「相手の行」、workspaces の行、招待の行 のどれで待たせるかも 1 マスに数える。
func TestLkxCancelWhileWaitingOnMemberRow(t *testing.T) {
	base := newMemEnv(t)
	type op struct {
		name string
		make func(t *testing.T, e memEnv, p, q memP) lkxCancelCase
	}
	own := func(e memEnv, p memP) func(ctx context.Context, tx pgx.Tx) error {
		return lkmMemberLock(e.wid, p.id, "NO KEY UPDATE")
	}
	// 編集・削除・リアクションの付け外しで使う、メッセージ 1 件を作る（p が書く）。
	msgBy := func(t *testing.T, e memEnv, who memP) int64 {
		return edxSend(t, e, who, e.pub, "打ち切られる操作の元の文").ID
	}
	// メッセージの行を指す呼び出し。
	msgCall := func(t *testing.T, e memEnv, mid int64, who memP, action string, body any) func(ctx context.Context) *httptest.ResponseRecorder {
		var b []byte
		if body != nil {
			b = lkxJSON(t, body)
		}
		return func(ctx context.Context) *httptest.ResponseRecorder {
			return lkxCall(ctx, e.h, http.MethodPost, edxPath(e, e.pub, "/"+itoa(mid)+"/"+action), b, "application/json", who, false)
		}
	}
	rxCall := func(t *testing.T, e memEnv, mid int64, who memP, action string) func(ctx context.Context) *httptest.ResponseRecorder {
		b := lkxJSON(t, map[string]string{"emoji": rxxThumbs})
		return func(ctx context.Context) *httptest.ResponseRecorder {
			return lkxCall(ctx, e.h, http.MethodPost, rxxPath(e, e.pub, mid, action), b, "application/json", who, false)
		}
	}
	ops := []op{
		{"送信（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			key := wsKey(t)
			body := lkxJSON(t, map[string]string{"body": "打ち切りの送信", "client_key": key})
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), body, "application/json", p, true)
				},
				lock: own(e, p),
				state: func() string {
					return itoa(int64(wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.cid, p.id)))
				},
				retry: http.StatusCreated, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"チャンネルへの参加（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			pub2 := e.mustCreate(t, "pub2", false).ID
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, e.convPath(pub2, "join"), []byte("null"), "application/json", p, false)
				},
				lock:  own(e, p),
				state: func() string { return itoa(int64(e.rows(t, pub2, p.id))) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"添付のアップロード（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			path := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=" + url.QueryEscape("lkx.png")
			png := atxPNG(4, 4)
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, path, png, "application/octet-stream", p, false)
				},
				lock:  own(e, p),
				state: func() string { return itoa(int64(lkmAttachRows(t, e, e.cid))) },
				retry: http.StatusCreated, want: lkxWant{http.StatusOK, ""},
			}
		}},
		{"編集（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			mid := msgBy(t, e, p)
			return lkxCancelCase{
				run:   msgCall(t, e, mid, p, "edit", map[string]any{"body": "打ち切りの編集", "base": 0}),
				lock:  own(e, p),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"メッセージの削除（workspaces の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			mid := msgBy(t, e, p)
			return lkxCancelCase{
				run:   msgCall(t, e, mid, p, "delete", nil),
				lock:  memLockWorkspace(e.wid),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusNoContent, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"編集（会話の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			// ③ 会話の行の last_change を進めるところで待つ（鍵をかける順：自分の行 → 会話の行 → メッセージの行）。
			mid := msgBy(t, e, p)
			return lkxCancelCase{
				run:   msgCall(t, e, mid, p, "edit", map[string]any{"body": "打ち切りの編集", "base": 0}),
				lock:  memLockConv(e.pub),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"編集（メッセージの行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			// ⑤ メッセージの行で待つ。その前の ③ で進めた last_change も、打ち切りで元に戻る（state に last_change を含む）。
			mid := msgBy(t, e, p)
			return lkxCancelCase{
				run:   msgCall(t, e, mid, p, "edit", map[string]any{"body": "打ち切りの編集", "base": 0}),
				lock:  lkxMsgLock(mid),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"メッセージの削除（会話の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			mid := msgBy(t, e, p)
			return lkxCancelCase{
				run:   msgCall(t, e, mid, p, "delete", nil),
				lock:  memLockConv(e.pub),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusNoContent, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"メッセージの削除（メッセージの行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			mid := msgBy(t, e, p)
			return lkxCancelCase{
				run:   msgCall(t, e, mid, p, "delete", nil),
				lock:  lkxMsgLock(mid),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusNoContent, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"チャンネルを作る（workspaces の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			// 作る処理は、workspaces の行に FOR NO KEY UPDATE をかけてから、オーナーか・合言葉・個数・名前を見る。
			body := lkxJSON(t, map[string]any{"name": "lkx-new", "description": "", "is_private": false, "client_key": wsKey(t)})
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, e.base()+"/channels", body, "application/json", e.ownerP(), false)
				},
				lock: memLockWorkspace(e.wid),
				state: func() string {
					return itoa(int64(wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1`, e.wid)))
				},
				retry: http.StatusCreated, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"DM の送信（相手の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			// DM の送信は、自分の行と相手の行に、人の番号の小さい順で FOR SHARE をかける。相手の行を NO KEY UPDATE で持つ tx に待たされる。
			conv := dmtMustStart(t, e, p, q.id)
			body := lkxJSON(t, map[string]string{"body": "打ち切りの DM", "client_key": wsKey(t)})
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, msgPath(e.wid, conv, ""), body, "application/json", p, true)
				},
				lock: own(e, q),
				state: func() string {
					return itoa(int64(wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, conv)))
				},
				retry: http.StatusCreated, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"メッセージの削除（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			mid := msgBy(t, e, p)
			return lkxCancelCase{
				run:   msgCall(t, e, mid, p, "delete", nil),
				lock:  own(e, p),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusNoContent, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"リアクションを付ける（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			mid := msgBy(t, e, e.ownerP())
			return lkxCancelCase{
				run:   rxCall(t, e, mid, p, "add"),
				lock:  own(e, p),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"リアクションを取り消す（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			mid := msgBy(t, e, e.ownerP())
			rxxOK(t, rxxAdd(t, e, p, e.pub, mid, rxxThumbs), true)
			return lkxCancelCase{
				run:   rxCall(t, e, mid, p, "remove"),
				lock:  own(e, p),
				state: func() string { return lkxMsgState(t, e, e.pub, mid) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"チャンネルへの招待（相手の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			priv2 := e.mustCreate(t, "priv2", true).ID
			body := lkxJSON(t, map[string]any{"user_id": p.id})
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, e.convPath(priv2, "members"), body, "application/json", e.ownerP(), false)
				},
				lock:  own(e, p),
				state: func() string { return itoa(int64(e.rows(t, priv2, p.id))) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"チャンネルへの招待（招待する人の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			priv2 := e.mustCreate(t, "priv2", true).ID
			body := lkxJSON(t, map[string]any{"user_id": p.id})
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, e.convPath(priv2, "members"), body, "application/json", e.ownerP(), false)
				},
				lock:  own(e, e.ownerP()),
				state: func() string { return itoa(int64(e.rows(t, priv2, p.id))) },
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"DM を始める（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			return lkxDMCase(t, e, p, q, own(e, p))
		}},
		{"DM を始める（相手の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			return lkxDMCase(t, e, p, q, own(e, q))
		}},
		{"招待リンクで入る（入り直す人の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			r := e.newPerson(t, "left")
			token := e.mustInvite(t, e.ownerP())
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, "/api/invites/"+token+"/join", nil, "application/json", r, true)
				},
				lock: own(e, r),
				state: func() string {
					var s string
					if err := e.pool.QueryRow(context.Background(), `SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, r.id).Scan(&s); err != nil {
						t.Fatal(err)
					}
					return s
				},
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"招待リンクで入る（招待の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			r := e.newPerson(t, "none")
			token := e.mustInvite(t, e.ownerP())
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, "/api/invites/"+token+"/join", nil, "application/json", r, true)
				},
				lock: lkxInviteLock(token),
				state: func() string {
					return itoa(int64(wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, r.id)))
				},
				retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"チャンネルを抜ける（自分の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, e.convPath(e.pub, "leave"), nil, "application/json", p, false)
				},
				lock:  own(e, p),
				state: func() string { return itoa(int64(e.rows(t, e.pub, p.id))) },
				retry: http.StatusNoContent, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"チャンネルを削除する（workspaces の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, e.convPath(e.pub, "delete"), nil, "application/json", e.ownerP(), false)
				},
				lock: memLockWorkspace(e.wid),
				state: func() string {
					return itoa(int64(wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NULL`, e.pub))) + "|" +
						itoa(int64(wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1`, e.pub)))
				},
				retry: http.StatusNoContent, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"招待リンクを作る（workspaces の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			body := lkxJSON(t, map[string]string{"client_key": wsKey(t)})
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, e.base()+"/invites", body, "application/json", e.ownerP(), true)
				},
				lock:  memLockWorkspace(e.wid),
				state: func() string { return itoa(int64(lkwInviteCount(t, e))) },
				retry: http.StatusCreated, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
		{"招待リンクを無効にする（workspaces の行）", func(t *testing.T, e memEnv, p, q memP) lkxCancelCase {
			iid := lkwInviteID(t, e, e.mustInvite(t, e.ownerP()))
			return lkxCancelCase{
				run: func(ctx context.Context) *httptest.ResponseRecorder {
					return lkxCall(ctx, e.h, http.MethodPost, ivRevokePath(e.wid, iid), nil, "application/json", e.ownerP(), true)
				},
				lock: memLockWorkspace(e.wid),
				state: func() string {
					return itoa(int64(wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NOT NULL`, iid)))
				},
				retry: http.StatusNoContent, want: lkxWant{http.StatusInternalServerError, "internal"},
			}
		}},
	}
	for _, o := range ops {
		t.Run(o.name, func(t *testing.T) {
			e := base.fresh(t)
			p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
			c := o.make(t, e, p, q)
			stateBefore := c.state()
			before := e.snap(t)

			bg := context.Background()
			pool := memLockPool(t)
			tx, err := pool.Begin(bg)
			if err != nil {
				t.Fatal(err)
			}
			released := false
			release := func() {
				if !released {
					released = true
					_ = tx.Rollback(bg)
				}
			}
			t.Cleanup(release) // 途中で落ちても、待っている呼び出しを解く
			var holderPid int
			if err := tx.QueryRow(bg, `SELECT pg_backend_pid()`).Scan(&holderPid); err != nil {
				t.Fatal(err)
			}
			if err := c.lock(bg, tx); err != nil {
				t.Fatalf("鍵をかけられません: %v", err)
			}

			// 期限つきの ctx。期限（見切り）は止まらないためだけで、合否には使わない。待ちが見えたら、自分で打ち切る。
			reqCtx, cancel := context.WithTimeout(bg, testwait.GiveUp)
			defer cancel()
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- c.run(reqCtx) }()

			until := time.Now().Add(testwait.GiveUp)
			for memLockWaiters(t, pool, holderPid) < 1 {
				if time.Now().After(until) {
					t.Fatalf("「%s」が鍵を待つのが見えないまま見切り（%v。合否ではない）に来ました（待たずに終わったか、別の鍵を待っている）", o.name, testwait.GiveUp)
				}
				select {
				case r := <-done:
					t.Fatalf("「%s」は鍵を待つはずなのに、もう返事が出ました（%d）", o.name, r.Code)
				default:
				}
				time.Sleep(10 * time.Millisecond)
			}
			cancel()
			var rec *httptest.ResponseRecorder
			select {
			case rec = <-done:
			case <-testwait.After(): // 見切り（合否ではない）
				t.Fatalf("「%s」が、ctx を打ち切ったのに見切り（%v。合否ではない）まで返りません", o.name, testwait.GiveUp)
			}
			t.Logf("打ち切られた「%s」の返事 = %d（%q）", o.name, rec.Code, rec.Body.String())
			release()

			// 1. 返事は、今の作りの番号（L-47 で、打ち切りを 500 にしない直しをするとき、ここが落ちて気づけるようにする）。
			{
				if rec.Code != c.want.code {
					t.Errorf("打ち切られた「%s」= %d（%s）、今の作りの番号は %d", o.name, rec.Code, rec.Body.String(), c.want.code)
				}
				if c.want.errCode != "" {
					if got := decodeError(t, rec).Code; got != c.want.errCode {
						t.Errorf("打ち切られた「%s」の code = %q、今の作りは %q", o.name, got, c.want.errCode)
					}
				} else if s := bytes.TrimSpace(rec.Body.Bytes()); len(s) != 0 {
					t.Errorf("打ち切られた「%s」の本文 = %q、今の作りは空", o.name, s)
				}
			}
			// 2. DB が変わっていない。
			if got := c.state(); got != stateBefore {
				t.Errorf("「%s」を打ち切ったのに、操作の表の中身が変わっています（%q → %q）", o.name, stateBefore, got)
			}
			if after := e.snap(t); !reflect.DeepEqual(before, after) {
				t.Errorf("「%s」を打ち切ったのに、DB が変わっています\n  前: %+v\n  後: %+v", o.name, before, after)
			}

			// 3. やり直し：同じ操作が成功し、表の中身が変わる。
			retryCtx, cancelRetry := context.WithTimeout(bg, testwait.GiveUp) // 見切り（合否ではない）
			defer cancelRetry()
			retry := c.run(retryCtx)
			if retry.Code != c.retry {
				t.Errorf("やり直した「%s」= %d（%s）、ほしいのは %d", o.name, retry.Code, retry.Body.String(), c.retry)
			}
			if got := c.state(); got == stateBefore {
				t.Errorf("やり直した「%s」のあとも、操作の表の中身が変わっていません（%q）", o.name, got)
			}
		})
	}
}

// lkxDMCase は、p が q へ DM を始める操作の 1 マス。lock は、holder がかける鍵。
func lkxDMCase(t *testing.T, e memEnv, p, q memP, lock func(ctx context.Context, tx pgx.Tx) error) lkxCancelCase {
	body := lkxJSON(t, map[string]any{"user_id": q.id})
	return lkxCancelCase{
		run: func(ctx context.Context) *httptest.ResponseRecorder {
			return lkxCall(ctx, e.h, http.MethodPost, e.base()+"/dms", body, "application/json", p, true)
		},
		lock:  lock,
		state: func() string { return itoa(int64(dmtDMCount(t, e))) },
		retry: http.StatusOK, want: lkxWant{http.StatusInternalServerError, "internal"},
	}
}

// =====================================================================
// 場面 X5：workspaces の行・譲る相手の行の「共有の鍵（FOR SHARE）」は、待たずに通る
// =====================================================================

// 何を：workspaces の行に FOR SHARE の鍵を持つ tx がある間に、次の 5 つを流す。
//
//	チャンネルの削除・招待リンクの無効・オーナーがほかの人のメッセージを消す・キック・ワークスペースをやめる。
//	また、譲る相手の workspace_members の行に FOR SHARE の鍵を持つ tx がある間に、オーナーを譲るを流す。
//
// 何を期待するか：どれも鍵を待たずに終わり（待ちが 1 つも見えない）、返事は成功（削除・無効・メッセージの削除は 204、キック・やめる・譲るは 200）。
// 根拠（DB 設計書「5. 同時に起きたときの決まり」）：
//   - チャンネルを削除する・メッセージの編集・削除の ①・キックする ①・ワークスペースをやめる ①・招待リンクを無効にする：
//     `workspaces` の行に FOR SHARE をかける（「別の人を同時にキックする処理どうしは、同じ鍵を同時に持てるので待たない」）。
//   - オーナーを譲る ②：相手の `workspace_members` の行に FOR SHARE をかける（譲る処理は workspaces の行に FOR NO KEY UPDATE をかけるので、
//     holder は workspaces の行には鍵をかけない）。
//
// 強くしすぎる（FOR SHARE → FOR NO KEY UPDATE）と、共有の鍵を持つ tx と待ち合い、同時にできるはずの操作が 1 つずつになるので、落ちる。
func TestLkxWorkspaceSharedLockDoesNotWait(t *testing.T) {
	// workspaces の行に FOR SHARE をかける（holder）。
	lockWS := func(wid int64) func(ctx context.Context, tx pgx.Tx) error {
		return func(ctx context.Context, tx pgx.Tx) error {
			var x int64
			return tx.QueryRow(ctx, `SELECT id FROM workspaces WHERE id = $1 FOR SHARE`, wid).Scan(&x)
		}
	}
	type lkxCase struct {
		name string
		// setup は、呼び出し・holder の鍵・期待する返事の番号を返す。
		setup func(t *testing.T, e memEnv, p, q memP) (run func() *httptest.ResponseRecorder, lock func(ctx context.Context, tx pgx.Tx) error, want int)
	}
	cases := []lkxCase{
		{"チャンネルの削除", func(t *testing.T, e memEnv, p, q memP) (func() *httptest.ResponseRecorder, func(ctx context.Context, tx pgx.Tx) error, int) {
			return func() *httptest.ResponseRecorder { return e.act(t, e.c, e.pub, "delete", nil) }, lockWS(e.wid), http.StatusNoContent
		}},
		{"招待リンクの無効", func(t *testing.T, e memEnv, p, q memP) (func() *httptest.ResponseRecorder, func(ctx context.Context, tx pgx.Tx) error, int) {
			iid := lkwInviteID(t, e, e.mustInvite(t, e.ownerP()))
			return func() *httptest.ResponseRecorder { return e.lkwRevoke(t, e.ownerP(), iid) }, lockWS(e.wid), http.StatusNoContent
		}},
		{"オーナーがほかの人のメッセージを消す", func(t *testing.T, e memEnv, p, q memP) (func() *httptest.ResponseRecorder, func(ctx context.Context, tx pgx.Tx) error, int) {
			m := edxSend(t, e, p, e.pub, "オーナーに消される文")
			return func() *httptest.ResponseRecorder { return edxDelete(t, e, e.ownerP(), e.pub, m.ID) }, lockWS(e.wid), http.StatusNoContent
		}},
		{"キック", func(t *testing.T, e memEnv, p, q memP) (func() *httptest.ResponseRecorder, func(ctx context.Context, tx pgx.Tx) error, int) {
			return func() *httptest.ResponseRecorder { return e.kick(t, e.ownerP(), p.id) }, lockWS(e.wid), http.StatusOK
		}},
		{"やめる", func(t *testing.T, e memEnv, p, q memP) (func() *httptest.ResponseRecorder, func(ctx context.Context, tx pgx.Tx) error, int) {
			return func() *httptest.ResponseRecorder { return e.leave(t, p) }, lockWS(e.wid), http.StatusOK
		}},
		// 譲る：holder は譲る相手（p）の workspace_members の行に FOR SHARE。workspaces の行には鍵をかけない。
		{"オーナーを譲る（相手の行）", func(t *testing.T, e memEnv, p, q memP) (func() *httptest.ResponseRecorder, func(ctx context.Context, tx pgx.Tx) error, int) {
			return func() *httptest.ResponseRecorder { return e.transferTo(t, e.ownerP(), p.id) }, lkmMemberLock(e.wid, p.id, "SHARE"), http.StatusOK
		}},
	}
	base := newMemEnv(t)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := base.fresh(t)
			p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
			run, lock, want := c.setup(t, e, p, q)
			rec := lkmNoWait(t, c.name, lock, run)
			if rec.Code != want {
				t.Errorf("%s = %d（%s）、ほしいのは %d", c.name, rec.Code, rec.Body.String(), want)
			}
		})
	}
}

// =====================================================================
// 場面 X6：人の行の「共有の鍵（FOR SHARE）」は、待たずに通る（lkm の表に足りなかった行）
// =====================================================================

// lock_order_member_test.go の TestLkmSharedLockDoesNotWait（lkmSharedCases）にない組み合わせだけを足す。
//   - 2 人の行に FOR SHARE をかける操作（DM の送信・DM への添付・チャンネルへの招待）：どちらの行に FOR SHARE を持つ tx があっても待たない。
//     lkm にあるのは、DM の送信・DM を始める・招待の「相手の行」と、DM を始めるの「自分の行」だけ。
//   - リアクションを取り消す：自分の行に FOR SHARE を持つ tx があっても待たない（付けるは lkm にある）。
//
// 期待（DB 設計書「5. 同時に起きたときの決まり」）：どれも鍵を待たずに終わり（待ちが 1 つも見えない）、成功の返事。
// 強くしすぎる（FOR SHARE → FOR NO KEY UPDATE）と、共有の鍵を持つ tx と待ち合うので、待ちが見えた時点で落ちる。
func TestLkxSharedLockDoesNotWaitMore(t *testing.T) {
	type lkxShared struct {
		name  string
		who   func(e memEnv, p, q memP) memP // 鍵を持つ人
		setup func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder
		want  int
	}
	self := func(e memEnv, p, q memP) memP { return p }
	partner := func(e memEnv, p, q memP) memP { return q }
	cases := []lkxShared{
		{"DM の送信（自分の行）", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			conv := dmtMustStart(t, e, p, q.id)
			return func() *httptest.ResponseRecorder { return dmtSend(t, e, p, conv, "共有の鍵の送信", wsKey(t)) }
		}, http.StatusCreated},
		{"DM への添付のアップロード（自分の行）", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			conv := dmtMustStart(t, e, p, q.id)
			return func() *httptest.ResponseRecorder { return lkmUpload(t, e, p, conv) }
		}, http.StatusCreated},
		{"DM への添付のアップロード（相手の行）", partner, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			conv := dmtMustStart(t, e, p, q.id)
			return func() *httptest.ResponseRecorder { return lkmUpload(t, e, p, conv) }
		}, http.StatusCreated},
		{"チャンネルへの招待（招待する人の行）", func(e memEnv, p, q memP) memP { return e.ownerP() }, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			priv2 := e.mustCreate(t, "priv2", true).ID
			return func() *httptest.ResponseRecorder {
				return e.act(t, e.c, priv2, "members", map[string]any{"user_id": p.id})
			}
		}, http.StatusOK},
		{"リアクションを取り消す（自分の行）", self, func(t *testing.T, e memEnv, p, q memP) func() *httptest.ResponseRecorder {
			m := edxSend(t, e, e.ownerP(), e.pub, "リアクションが取り消される文")
			rxxOK(t, rxxAdd(t, e, p, e.pub, m.ID, rxxThumbs), true)
			return func() *httptest.ResponseRecorder { return rxxRemove(t, e, p, e.pub, m.ID, rxxThumbs) }
		}, http.StatusOK},
	}
	base := newMemEnv(t)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := base.fresh(t)
			p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
			run := c.setup(t, e, p, q)
			rec := lkmNoWait(t, c.name, lkmMemberLock(e.wid, c.who(e, p, q).id, "SHARE"), run)
			if rec.Code != c.want {
				t.Errorf("%s = %d（%s）、ほしいのは %d", c.name, rec.Code, rec.Body.String(), c.want)
			}
		})
	}
}
