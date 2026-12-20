package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-47・Q-282・Q-283・Q-284：呼び出しを通したテスト（DB 設計書 5.1「段階 × 起きたこと」の D1-1・D1-2・D1-3・D2・D3・D4・D5）。
// 道具は cancel_commit_harness_test.go。ここは、操作（cxOp）と、表のマスごとのテスト。
//
// 表のマスとテストの対応（段階 ⓪〜⑥ × 起きたこと a・a'・b・c・d・e・f）：
//   D1-1（メッセージの送信・チャンネルへの参加・チャンネルを作る・リアクションを付ける）
//     ⓪a・①a・②a・③a・④a・⑤a  → TestCancelD11StageA（操作 × 段階のサブテスト。起きたことの a に、e のやり直しも含む）
//     ⓪b                       → TestCancelD1ZeroB
//     ①b・②b・③b               → TestCancelD1KillBeforeCommit（②b と ③b は、切る瞬間が「確定を送る直前」で同じ）
//     ④b                       → TestCancelD1KillAtLookup
//     ③c（相手が生きている・同時に去った）・④c → TestCancelD1Window（D1-1 の 10 操作。遅い PC のまねは TestCancelD1WindowSlowMachine）
//     D1-2・D1-3・D2 の ③c（「D1-1 と同じ」）も TestCancelD1Window（26 操作の全部）。④c は D1-1 だけ（ほかは起きない：表のとおり）
//     道具の決まり（DB 設計書 5.1「期限切れのテストの作り方」の表）→ TestCxProbeWindow・TestCxExecNoWindowWithoutExpire
//     ⓪d・①d・②d・③d・④d・⑤d・⑥d → TestCancelD1Shutdown（止める：確定の瞬間と相手を調べる瞬間に Shutdown を始めても、続く）
//     ⑥a                       → TestCancelD1ResponseWriteFails
//     ⓪c・①c・②c・⑤c・⑥c      → 起きない：確定の前・確定のあと（DB にふれない）は、確定の期限が関係しない（表のとおり）
//     ⑤b・⑥b                   → 起きない：DB にふれない（表のとおり）
//     e（2 回押し）             → 各段階のあとの「やり直し」（TestCancelD11StageA の中）。鍵の順番の e は 5 章のテストがそのまま
//   D1-2（キック・DM を始める・チャンネルの削除）→ TestCancelD12StageA。④b・④c は起きない：相手は確定の中で読んである（表のとおり）。
//   D1-3（招待リンクを作る・ワークスペースを作る）→ TestCancelD13StageA。④ は続く動きがないので、④a・⑤a は ③a と同じ結果。
//   D2（ログアウト・ログイン・登録）→ TestCancelD2StageA（a・e）・TestCancelD2Kill（b）・TestCancelD2Logout（線を閉じる・2 回目も 204）
//   D3（ログイン：Redis と DB）→ TestCancelD3*（DB を読む段・パスワードの計算中・止まった Redis と同時の打ち切り）
//     waitRetry・順番待ち・renew・間違いを書く・記録を消す の各行は、auth の内部の Redis の頼みを個別に止める必要があり、
//     呼び出しの外からは段階を作れない。auth パッケージのテストの担当（報告の「テストのないマス」）。
//   D4（添付のアップロード）→ TestCancelD4*
//   D5（読むだけ）→ TestCancelD5*
//   D6・D7・D8・D9 → TestCancelWebSocketBeforeUpgrade・TestCancelHealth・TestCancelAttachmentFileBeforeWrite

// ---------------------------------------------------------------------------------------------
// 操作
// ---------------------------------------------------------------------------------------------

// cxOp は、操作 1 つ。make は、新しい前準備（人・チャンネル）で、同じ形の呼び出しを作る。
type cxOp struct {
	name string
	make func(t *testing.T, e cxEnv) cxCase
}

func cxJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// 状態が変わったかを、1 つの文字で見る小さな道具。
func cxCount(t *testing.T, e cxEnv, sql string, args ...any) func() string {
	return func() string { return itoa(int64(wsCount(t, e.pool, sql, args...))) }
}

// D1-1：確定のあとで知らせる相手を調べる操作。
var cxOpsD11 = []cxOp{
	{"メッセージの送信", func(t *testing.T, e cxEnv) cxCase {
		p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
		key := wsKey(t)
		return cxCase{
			method: http.MethodPost, path: msgPath(e.wid, e.pub, ""), ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]string{"body": "打ち切りの送信", "client_key": key}),
			okCode: http.StatusCreated,
			state:  cxCount(t, e, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, e.pub, p.id),
			others: []memP{q, e.ownerP()}, ownTab: true,
		}
	}},
	{"チャンネルへの参加", func(t *testing.T, e cxEnv) cxCase {
		pub2 := e.mustCreate(t, "pub2", false).ID
		p := e.newPerson(t, "active")
		return cxCase{
			method: http.MethodPost, path: e.convPath(pub2, "join"), ctype: "application/json", who: p, expectUser: true,
			body:   []byte("null"),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, pub2, p.id),
			others: []memP{e.ownerP()}, ownTab: true,
		}
	}},
	{"チャンネルを作る", func(t *testing.T, e cxEnv) cxCase {
		q := e.newPerson(t, "active")
		key := wsKey(t)
		name := "cx-" + key[1:7]
		return cxCase{
			method: http.MethodPost, path: e.base() + "/channels", ctype: "application/json", who: e.ownerP(), expectUser: true,
			body:   cxJSON(t, map[string]any{"name": name, "description": "", "is_private": false, "client_key": key}),
			okCode: http.StatusCreated,
			state:  cxCount(t, e, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND name = $2`, e.wid, name),
			others: []memP{q}, ownTab: true,
		}
	}},
	{"リアクションを付ける", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		m := edxSend(t, e.memEnv, p, e.pub, "リアクションの元")
		return cxCase{
			method: http.MethodPost, path: rxxPath(e.memEnv, e.pub, m.ID, "add"), ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]string{"emoji": rxxThumbs}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM reactions WHERE message_id = $1`, m.ID),
			others: []memP{e.ownerP()}, ownTab: true,
		}
	}},
}

// D1-2：確定と同じまとまりで相手を調べ済みの操作。
var cxOpsD12 = []cxOp{
	{"キック", func(t *testing.T, e cxEnv) cxCase {
		p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
		return cxCase{
			method: http.MethodPost, path: e.base() + "/members/" + itoa(p.id) + "/kick", ctype: "application/json", who: e.ownerP(), expectUser: true,
			body:   cxJSON(t, map[string]string{"client_key": wsKey(t)}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, e.wid, p.id),
			others: []memP{q}, ownTab: true,
		}
	}},
	{"DM を始める", func(t *testing.T, e cxEnv) cxCase {
		p, q := e.newPerson(t, "active"), e.newPerson(t, "active")
		return cxCase{
			method: http.MethodPost, path: e.base() + "/dms", ctype: "application/json", who: p, expectUser: true,
			body:   cxJSON(t, map[string]any{"user_id": q.id}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'dm'`, e.wid),
			// DM を始めるのは、始めた人にだけ出る（Q-127）：知らせは本人のほかのタブにだけ届く（相手には届かない。TestCancelDMStartOnlyOwnTab）。
			ownTab: true,
		}
	}},
	{"チャンネルの削除", func(t *testing.T, e cxEnv) cxCase {
		ch := e.mustCreate(t, "cx-del", false).ID
		p := e.newPerson(t, "active")
		if rec := e.act(t, p.c, ch, "join", nil); rec.Code != http.StatusOK {
			t.Fatalf("前準備の参加 = %d", rec.Code)
		}
		return cxCase{
			method: http.MethodPost, path: e.convPath(ch, "delete"), ctype: "application/json", who: e.ownerP(), expectUser: true,
			okCode: http.StatusNoContent,
			state:  cxCount(t, e, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NOT NULL`, ch),
			others: []memP{p}, ownTab: true,
		}
	}},
}

// D1-3：知らせなしの操作。
var cxOpsD13 = []cxOp{
	{"招待リンクを作る", func(t *testing.T, e cxEnv) cxCase {
		return cxCase{
			method: http.MethodPost, path: e.base() + "/invites", ctype: "application/json", who: e.ownerP(), expectUser: true,
			body:   cxJSON(t, map[string]string{"client_key": wsKey(t)}),
			okCode: http.StatusCreated,
			state:  cxCount(t, e, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid),
		}
	}},
	{"ワークスペースを作る", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "none")
		name := "cx-ws-" + wsKey(t)[1:7]
		return cxCase{
			method: http.MethodPost, path: "/api/workspaces", ctype: "application/json", who: p,
			body:   cxJSON(t, map[string]string{"name": name, "client_key": wsKey(t)}),
			okCode: http.StatusCreated,
			state:  cxCount(t, e, `SELECT count(*) FROM workspaces WHERE name = $1`, name),
		}
	}},
}

// D2：札の操作。
var cxOpsD2 = []cxOp{
	{"ログアウト", func(t *testing.T, e cxEnv) cxCase {
		p := e.newPerson(t, "active")
		return cxCase{
			method: http.MethodPost, path: "/api/logout", who: p,
			okCode:  http.StatusNoContent,
			state:   func() string { return itoa(int64(call(t, e.h, http.MethodGet, "/api/me", nil, p.c, nil).Code)) },
			lineKey: sessionKey(p.c.Value),
			// 2 回目は「もうない札」でも 204（表の e）。
			retryOK: func(_ bool, code int) bool { return code == http.StatusNoContent },
		}
	}},
	{"ログイン", func(t *testing.T, e cxEnv) cxCase {
		id := newID(t)
		signup(t, e.h, id)
		uid := wsUserID(t, e.pool, id)
		return cxCase{
			method: http.MethodPost, path: "/api/login", ctype: "application/json",
			body:   cxJSON(t, loginRequest{LoginID: id, Password: goodPassword}),
			okCode: http.StatusOK,
			state:  cxCount(t, e, `SELECT count(*) FROM sessions WHERE user_id = $1`, uid),
			// ログインは、何回やっても成功する（札が増える）。2 回目は札が 1 つ増えてよい。
			retryOK: func(_ bool, code int) bool { return code == http.StatusOK },
		}
	}},
	{"登録", func(t *testing.T, e cxEnv) cxCase {
		id := newID(t)
		return cxCase{
			method: http.MethodPost, path: "/api/signup", ctype: "application/json",
			body:   cxJSON(t, signupRequest{LoginID: id, Password: goodPassword, DisplayName: "太郎"}),
			okCode: http.StatusCreated,
			state:  cxCount(t, e, `SELECT count(*) FROM users WHERE login_id = $1`, id),
			// 登録できていたら、2 回目は「ID がもう使われている」（422 validation の fields.login_id。機能定義書 F-01）。できていなければ 201。
			retryOK: func(committed bool, code int) bool {
				if committed {
					return code == http.StatusUnprocessableEntity
				}
				return code == http.StatusCreated
			},
		}
	}},
}

// ---------------------------------------------------------------------------------------------
// 段階
// ---------------------------------------------------------------------------------------------

// cxStage は、段階 1 つ。plan は、文の並びの形から、見張りに入れる動きを作る（形に当てはまらなければ ok=false）。
type cxStage struct {
	name      string
	pre       bool
	committed bool
	plan      func(sh cxShape) (cxPlan, bool)
	skipWhy   string // plan が ok=false のときの、飛ばす理由（「起きない」の理由）
}

var cxStagesA = []cxStage{
	{name: "⓪a 呼び出しの前に去った", pre: true, committed: false,
		plan: func(cxShape) (cxPlan, bool) { return nil, true }},
	{name: "①a 確定の前の最初の SQL", committed: false,
		plan: func(sh cxShape) (cxPlan, bool) {
			if sh.hasTx() {
				// begin のすぐあとの文を送る瞬間に打ち切る（その文が打ち切りで失敗して巻き戻る）。
				if sh.begin+1 < sh.commits[0] {
					return cxCancelAtStart(sh.begin + 1), true
				}
				return nil, false
			}
			// tx がない 1 文の書きこみ：前の文が終わった瞬間に打ち切る（送る前に打ち切られていたら送らない）。
			if sh.write() >= 1 {
				return cxCancelAtEnd(sh.write() - 1), true
			}
			return nil, false
		},
		skipWhy: "確定の前の文がない"},
	{name: "①a 確定の前の最後の SQL", committed: false,
		plan: func(sh cxShape) (cxPlan, bool) {
			if sh.hasTx() && sh.commits[0]-1 > sh.begin+1 {
				return cxCancelAtStart(sh.commits[0] - 1), true
			}
			return nil, false
		},
		skipWhy: "確定の前の文が 1 つだけ（最初の SQL と同じ）、または tx がない"},
	{name: "②a 最後の SQL のあと・確定の前", committed: true,
		plan: func(sh cxShape) (cxPlan, bool) {
			if sh.hasTx() {
				return cxCancelAtEnd(sh.commits[0] - 1), true
			}
			return nil, false
		},
		skipWhy: "tx がない 1 文の書きこみ（①a と同じ瞬間）"},
	{name: "③a 確定を送っている間", committed: true,
		plan: func(sh cxShape) (cxPlan, bool) { return cxCancelAtStart(sh.write()), true }},
	{name: "④a 確定が終わった瞬間", committed: true,
		plan: func(sh cxShape) (cxPlan, bool) { return cxCancelAtEnd(sh.write()), true }},
	{name: "④a 知らせる相手を調べる SQL の前", committed: true,
		plan: func(sh cxShape) (cxPlan, bool) {
			if sh.write()+1 <= sh.last {
				return cxCancelAtStart(sh.write() + 1), true
			}
			return nil, false
		},
		skipWhy: "確定のあとに続く SQL がない（相手の調べが SQL でない・または確定の中で済んでいる）"},
	{name: "⑤a 続く動きのあと・返事の前", committed: true,
		plan: func(sh cxShape) (cxPlan, bool) { return cxCancelAtEnd(sh.last), true }},
}

// cxNotifies が true のとき、確定した段階では、見張りの全員（ほかの人・本人のほかのタブ）に知らせが届くことを求める。
func (e cxEnv) runStagesA(t *testing.T, ops []cxOp, notifies bool) {
	t.Helper()
	for _, op := range ops {
		t.Run(op.name, func(t *testing.T) {
			// 何もせずに 1 回動かして、文の並びの形を知る（別の前準備で）。
			sh := e.shapeOf(t, op)
			if sh.write() < 0 {
				t.Fatal("文が 1 つも送られていません（見張りが働いていない）")
			}
			for _, st := range cxStagesA {
				t.Run(st.name, func(t *testing.T) {
					plan, ok := st.plan(sh)
					if !ok {
						t.Skip("起きない：" + st.skipWhy)
					}
					en := e.fresh(t)
					c := op.make(t, en)
					before := c.state()
					res := en.exec(t, c, st.pre, plan)
					after := c.state()
					label := op.name + "・" + st.name

					if st.committed {
						// 確定まで来た書きこみは、最後までやる：確定する。本人の番号は成功のまま。知らせが届く。
						if res.rec.Code != c.okCode {
							t.Errorf("%s：返事 = %d（%s）、成功の番号 %d のはず", label, res.rec.Code, res.rec.Body.String(), c.okCode)
						}
						if after == before {
							t.Errorf("%s：確定するはずが、結果が変わっていません（%s）", label, before)
						}
						if notifies {
							for name, evs := range res.events {
								if len(evs) == 0 {
									t.Errorf("%s：「%s」に知らせが届いていません", label, name)
								}
							}
						}
						en.wantNoFailure(t, label)
					} else {
						// 確定の前：何も変わらない・知らせなし・499（中身なし）・Info が 1 つ。
						if res.rec.Code != 499 || res.rec.Body.Len() != 0 {
							t.Errorf("%s：返事 = %d %q、499（中身なし）のはず", label, res.rec.Code, res.rec.Body.String())
						}
						if after != before {
							t.Errorf("%s：確定していないのに、結果が変わりました（%s → %s）", label, before, after)
						}
						for name, evs := range res.events {
							if len(evs) != 0 {
								t.Errorf("%s：何も変わっていないのに、「%s」に知らせが届きました: %v", label, name, evs)
							}
						}
						en.wantGone(t, label)
					}
					if line, ok := res.lines["line"]; ok {
						cxWantLine(t, label, line, st.committed)
					}

					// e：同じ呼び出しがもう 1 つ（2 回押し）。確定していれば「もう済んでいる」、していなければ、ふつうに成功する。
					retry := c.serve(en.h, context.Background())
					okRetry := func(committed bool, code int) bool { return code >= 200 && code < 300 }
					if c.retryOK != nil {
						okRetry = c.retryOK
					}
					if !okRetry(st.committed, retry.Code) {
						t.Errorf("%s：やり直しの返事 = %d（%s）", label, retry.Code, retry.Body.String())
					}
					final := c.state()
					switch {
					case st.committed && c.retryOK == nil && final != after:
						t.Errorf("%s：確定済みなのに、やり直しで結果が変わりました（%s → %s。二重にしない）", label, after, final)
					case !st.committed && final == before && c.retryOK == nil:
						t.Errorf("%s：確定していなかったのに、やり直しても結果が変わりません", label)
					}
				})
			}
		})
	}
}

// cxWantLine は、札の線（ログアウトで閉じるもの）が、確定した段階では閉じ（理由はログアウト）、確定していなければ開いたままであること。
func cxWantLine(t *testing.T, label string, s *realtime.Subscriber, committed bool) {
	t.Helper()
	select {
	case <-s.Done():
		if !committed {
			// 見張りの後片づけで登録を外した（ReasonUnsubscribed）のは、ログアウトで閉じたのではない。
			// ログアウトで閉じたときだけを「閉じた」と見る。
			if s.Reason() == realtime.ReasonLoggedOut {
				t.Errorf("%s：確定していないのに、ログアウトで札の線が閉じました", label)
			}
		} else if s.Reason() != realtime.ReasonLoggedOut {
			t.Errorf("%s：線を閉じた理由 = %v、ほしいのはログアウト", label, s.Reason())
		}
	default:
		if committed {
			t.Errorf("%s：確定したのに、札の線が閉じていません", label)
		}
	}
}

func TestCancelD11StageA(t *testing.T) {
	newCxEnv(t).runStagesA(t, cxOpsD11, true)
}

func TestCancelD12StageA(t *testing.T) {
	// ④b・④c は起きない：相手はもう確定の中で読んである（表のとおり）。④a の「相手を調べる SQL」の段は、続く SQL がなければ飛ばされる。
	newCxEnv(t).runStagesA(t, cxOpsD12, true)
}

func TestCancelD13StageA(t *testing.T) {
	// 知らせなし：確定した段階の「本人の番号は成功のまま」だけを確かめる（知らせの見張りがそもそもない）。
	newCxEnv(t).runStagesA(t, cxOpsD13, false)
}

func TestCancelD2StageA(t *testing.T) {
	e := newCxEnv(t)
	// 札の操作は、確定のあとに「線を閉じる・Cookie を書く」が続くだけ（知らせはない）。
	e.runStagesA(t, cxOpsD2, false)
}

// ---------------------------------------------------------------------------------------------
// b：DB の本当の失敗
// ---------------------------------------------------------------------------------------------

// TestCancelD1ZeroB は、D1-1 の ⓪b：DB が使えない（つなぎを閉じた）。500。何も変わらない。Error が書かれる。
func TestCancelD1ZeroB(t *testing.T) {
	for _, op := range cxOpsD11 {
		t.Run(op.name, func(t *testing.T) {
			e := newCxEnv(t)
			c := op.make(t, e)
			e.pool.Close()
			res := e.exec(t, c, false, nil)
			if res.rec.Code != http.StatusInternalServerError {
				t.Errorf("DB が使えないときの返事 = %d、ほしいのは 500", res.rec.Code)
			}
			e.wantError(t, op.name)
			if got := e.log.Find(slog.LevelInfo, cxMsgCancelled); len(got) != 0 {
				t.Errorf("相手は去っていないのに、打ち切りの Info が出ています")
			}
			for name, evs := range res.events {
				if len(evs) != 0 {
					t.Errorf("「%s」に知らせが届きました: %v", name, evs)
				}
			}
		})
	}
}

// cxKillOps は、b のテストが回す操作：D1-1・D1-2・D1-3・D2 の全部。
func cxKillOps() []cxOp {
	var all []cxOp
	all = append(all, cxOpsD11...)
	all = append(all, cxOpsD12...)
	all = append(all, cxOpsD13...)
	all = append(all, cxOpsD2...)
	return all
}

// TestCancelD1KillBeforeCommit は、①b（確定の前の SQL で DB のつなぎが切れた）と、②b・③b（確定を送る瞬間に切れた）。
// ①b：500・何も変わらない・知らせなし・Error。②b・③b：切る瞬間は「確定の文を送る直前」で同じ。500・Error。確定したかは分からない（L-49）。
func TestCancelD1KillBeforeCommit(t *testing.T) {
	for _, op := range cxKillOps() {
		t.Run(op.name, func(t *testing.T) {
			e := newCxEnv(t)
			sh := e.shapeOf(t, op)
			t.Run("①b 確定の前の SQL", func(t *testing.T) {
				if !sh.hasTx() || sh.begin+1 >= sh.commits[0] {
					t.Skip("起きない：確定の前に tx の中の SQL がない")
				}
				en := e.fresh(t)
				c := op.make(t, en)
				before := c.state()
				res := en.exec(t, c, false, en.killAtStart(t, sh.begin+1))
				if res.rec.Code != http.StatusInternalServerError {
					t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
				}
				if after := c.state(); after != before {
					t.Errorf("失敗したのに結果が変わりました（%s → %s）", before, after)
				}
				for name, evs := range res.events {
					if len(evs) != 0 {
						t.Errorf("「%s」に知らせが届きました: %v", name, evs)
					}
				}
				en.wantError(t, "①b")
				if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
					t.Error("相手は去っていないのに、打ち切りの Info が出ています")
				}
			})
			t.Run("②b・③b 確定を送る瞬間", func(t *testing.T) {
				en := e.fresh(t)
				c := op.make(t, en)
				res := en.exec(t, c, false, en.killAtStart(t, sh.write()))
				if res.rec.Code != http.StatusInternalServerError {
					t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
				}
				en.wantError(t, "②b・③b")
				if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
					t.Error("相手は去っていないのに、打ち切りの Info が出ています")
				}
			})
		})
	}
}

// TestCancelD1KillAtLookup は、④b：確定したあと、知らせる相手を調べる SQL で DB のつなぎが切れた。
// 相手を調べられないので、つながっている全員に「取り直して」（resync）を送る（機能定義書 2.1）。確定は残る。Error が書かれる。
// 本人の番号は、表に書いていない（報告の「あいまいな所」）ので、確かめない。
func TestCancelD1KillAtLookup(t *testing.T) {
	for _, op := range cxOpsD11 {
		t.Run(op.name, func(t *testing.T) {
			e := newCxEnv(t)
			sh := e.shapeOf(t, op)
			if sh.write()+1 > sh.last {
				t.Skip("起きない：確定のあとに続く SQL がない")
			}
			en := e.fresh(t)
			c := op.make(t, en)
			before := c.state()
			res := en.exec(t, c, false, en.killAtStart(t, sh.write()+1))
			// 本人の番号は、確定しているので成功のまま（DB 設計書 5.1 D1-1 の ⑤ の行）。
			if res.rec.Code != c.okCode {
				t.Errorf("④b：返事 = %d（%s）、成功の番号 %d のはず", res.rec.Code, res.rec.Body.String(), c.okCode)
			}
			if after := c.state(); after == before {
				t.Errorf("確定は残るはずが、結果が変わっていません")
			}
			for name, evs := range res.events {
				got := false
				for _, ev := range evs {
					if ev.Type == realtime.TypeResync {
						got = true
					}
				}
				if !got {
					t.Errorf("「%s」に「取り直して」（resync）が届いていません: %v", name, evs)
				}
			}
			en.wantError(t, "④b")
		})
	}
}

// TestCancelD2Kill は、D2 の b：DB が失敗したら 500・Error（ログアウト・ログイン・登録）。確定の前は、何も変わらない。
func TestCancelD2Kill(t *testing.T) {
	for _, op := range cxOpsD2 {
		t.Run(op.name, func(t *testing.T) {
			e := newCxEnv(t)
			sh := e.shapeOf(t, op)
			en := e.fresh(t)
			c := op.make(t, en)
			res := en.exec(t, c, false, en.killAtStart(t, sh.write()))
			if res.rec.Code != http.StatusInternalServerError {
				t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
			}
			en.wantError(t, op.name)
			if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
				t.Error("相手は去っていないのに、打ち切りの Info が出ています")
			}
		})
	}
}

// TestCancelD2Logout は、D2 のログアウトの細かい決まり。
//   - ① ログアウトは 1 文を送る前に打ち切られたら、札は消えない・ほかのタブ（札の線）は使えるまま（押していないのと同じ）。
//   - ②③ 札が消え、その札の線を閉じる。
//   - e ログアウトの 2 回目は、もうない札でも 204。
//   - 同じ人の別の札（別の端末）の線は閉じない。
func TestCancelD2Logout(t *testing.T) {
	e := newCxEnv(t)
	t.Run("2 回目は、もうない札でも 204", func(t *testing.T) {
		en := e.fresh(t)
		p := en.newPerson(t, "active")
		for i := range 2 {
			if code := call(t, en.h, http.MethodPost, "/api/logout", nil, p.c, nil).Code; code != http.StatusNoContent {
				t.Errorf("%d 回目のログアウト = %d、ほしいのは 204", i+1, code)
			}
		}
	})
	t.Run("同じ人の別の札の線は閉じない", func(t *testing.T) {
		en := e.fresh(t)
		p := en.newPerson(t, "active")
		other := en.hub.Subscribe(p.id, "cx-other-device")
		defer en.hub.Unsubscribe(other)
		c := cxCase{method: http.MethodPost, path: "/api/logout", who: p, okCode: http.StatusNoContent, lineKey: sessionKey(p.c.Value)}
		sh := en.dry(t, cxCase{method: http.MethodPost, path: "/api/logout", who: en.newPerson(t, "active"), okCode: http.StatusNoContent})
		res := en.exec(t, c, false, cxCancelAtStart(sh.write()))
		if res.rec.Code != http.StatusNoContent {
			t.Fatalf("ログアウト = %d", res.rec.Code)
		}
		cxWantLine(t, "ログアウト", res.lines["line"], true)
		select {
		case <-other.Done():
			t.Error("同じ人の別の札の線まで閉じました")
		default:
		}
	})
}

// ---------------------------------------------------------------------------------------------
// c：確定の期限 15 秒
// ---------------------------------------------------------------------------------------------

// TestCancelD1Window は、③c（確定が期限に終わらない）と ④c（相手を調べる SQL が期限に終わらない）。
// 本物の時間は待たない：ねらった文から先の札だけを、作った時からもう切れている札にする（cxExpireFrom。DB 設計書 5.1「期限切れのテストの作り方」）。
// それより前の文は本物の 15 秒で動くので、PC の速さで結果が変わらない（L-71）。
//   - ③c 相手が生きている：500・Error（L-49）。
//   - ③c 同時に相手も去った：499 と Error（確定の失敗は打ち切りが原因ではないので、Error を書く）。Info も 1 つ。
//   - ④c：期限が切れて相手を調べられない → ④b と同じ（全員に resync）。確定は残る。
func TestCancelD1Window(t *testing.T) {
	for _, g := range cxWindowOps() {
		for _, op := range g.ops {
			cxWindowOp(t, op, g.lookup, false)
		}
	}
}

// TestCancelD1WindowSlowMachine は、遅い PC のまね（全部の文を 40 ミリ秒ずつ遅らせる）をしても、③c・④c の結果が同じであること（L-71）。
// 短い本物の期限を呼び出し全体にかける作りに戻ると、成功しないといけない確定が期限切れになり、ここが必ず落ちる。
// 操作の形ごとに 1 つずつ動かす：まとまり＋確定のあとの調べ・まとまりだけ・1 文だけ。
func TestCancelD1WindowSlowMachine(t *testing.T) {
	cxWindowOp(t, cxOpsD11[0], true, true)  // メッセージの送信（まとまり＋確定のあとの調べ）
	cxWindowOp(t, cxOpsD12[0], false, true) // キック（まとまりだけ）
	cxWindowOp(t, cxOpsD2[0], false, true)  // ログアウト（1 文だけ）
}

// TestCxProbeWindow は、道具（cxProbe.window）の決まり：DB 設計書 5.1「期限切れのテストの作り方」の表の 1 マス 1 本。
func TestCxProbeWindow(t *testing.T) {
	type step struct {
		sent      int           // ここまでに見張りに出た文の数
		want      time.Duration // window() が返す長さ
		cancelled int           // ここまでに打ち切った回数
	}
	cases := []struct {
		name  string
		from  int
		gone  bool
		steps []step
	}{
		{"ねらいより前は 15 秒・ねらいから先は 0（相手は生きている）", 2, false,
			[]step{{0, db.CommitWindow, 0}, {1, db.CommitWindow, 0}, {2, 0, 0}, {2, 0, 0}, {3, 0, 0}}},
		{"同時に去った：切れた札を最初に作る瞬間に 1 回だけ打ち切る", 2, true,
			[]step{{1, db.CommitWindow, 0}, {2, 0, 1}, {2, 0, 1}, {5, 0, 1}}},
		{"ねらいが 0 番目：最初の札から切れている", 0, true,
			[]step{{0, 0, 1}, {0, 0, 1}}},
		{"ねらいを飛びこえて札を作った（文が続けて出たあと）：切れている", 2, false,
			[]step{{1, db.CommitWindow, 0}, {4, 0, 0}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			n := 0
			p := &cxProbe{cancel: func() { n++ }}
			cxExpireFrom(tc.from, tc.gone)(p)
			if !p.expire {
				t.Fatal("cxExpireFrom が、期限の差しこみ（expire）を立てていません")
			}
			for i, s := range tc.steps {
				for len(p.stmts) < s.sent {
					p.stmts = append(p.stmts, "x")
				}
				if got := p.window(); got != s.want {
					t.Errorf("%d 回目（文 %d 個）：window() = %v、ほしいのは %v", i+1, s.sent, got, s.want)
				}
				if n != s.cancelled {
					t.Errorf("%d 回目（文 %d 個）：打ち切った回数 = %d、ほしいのは %d", i+1, s.sent, n, s.cancelled)
				}
				if got, want := p.didExpire(), s.want == 0; got != want {
					t.Errorf("%d 回目（文 %d 個）：didExpire() = %v、ほしいのは %v", i+1, s.sent, got, want)
				}
			}
		})
	}
}

// TestCxExecNoWindowWithoutExpire は、cxExpireFrom を使わない呼び出しには、期限の差しこみをしない（本番と同じ道を通る）。
// 差しこんでいれば、切れた札を作った印（expired）が付くか、返事が成功でなくなる。
func TestCxExecNoWindowWithoutExpire(t *testing.T) {
	e := newCxEnv(t)
	c := cxOpsD11[0].make(t, e)
	res := e.exec(t, c, false, func(p *cxProbe) { p.expireFrom = 0 }) // expire は立てない
	if res.rec.Code != c.okCode || res.expired {
		t.Errorf("返事 = %d・切れた札 = %v、ほしいのは %d・false", res.rec.Code, res.expired, c.okCode)
	}
}

// TestCxTracerCounts は、道具（cxTracer）の数え方：見張りの入った札の文だけを数え、Batch は 1 つに数える
// （DB 設計書 5.1「期限切れのテストの作り方」の道具の表）。数え方がずれると、ねらった文とちがう所で札が切れる。
func TestCxTracerCounts(t *testing.T) {
	e := newCxEnv(t)
	p := &cxProbe{}
	watched := context.WithValue(context.Background(), cxProbeKey{}, p)
	if _, err := e.pool.Exec(watched, "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	// 見張りのない札の文（ほかの呼び出し・前準備）は数えない。
	if _, err := e.pool.Exec(context.Background(), "SELECT 2"); err != nil {
		t.Fatal(err)
	}
	b := &pgx.Batch{}
	b.Queue("SELECT 3")
	b.Queue("SELECT 4")
	if err := e.pool.SendBatch(watched, b).Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(watched, "SELECT 5"); err != nil {
		t.Fatal(err)
	}
	got := p.seq()
	want := []string{"SELECT 1", "BATCH(2): SELECT 3", "SELECT 5"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("数えた文 = %q、ほしいのは %q", got, want)
	}
}

// cxWindowOps は、c の列を回す操作：D1-1・D1-2・D1-3・D2 の 26 個全部（DB 設計書 5.1 の表の見出しの操作）。
// lookup は、④c があるか（確定のあとで知らせる相手を調べるのは D1-1 だけ）。
func cxWindowOps() []struct {
	ops    []cxOp
	lookup bool
} {
	return []struct {
		ops    []cxOp
		lookup bool
	}{
		{cxOpsD11, true}, {cxOpsD11More, true},
		{cxOpsD12, false}, {cxOpsD12More, false},
		{cxOpsD13, false}, {cxOpsD13More, false},
		{cxOpsD2, false},
	}
}

// cxWindowOp は、op の ③c（2 つ）と ④c を確かめる。slow が true なら、遅い PC のまねを付ける。
func cxWindowOp(t *testing.T, op cxOp, lookup, slow bool) {
	t.Run(op.name, func(t *testing.T) {
		e := newCxEnv(t)
		sh := e.shapeOf(t, op)
		pl := func(plan cxPlan) cxPlan {
			if slow {
				return cxSlow(plan)
			}
			return plan
		}
		// reached は、前提：呼び出しが、ねらった所（切れた札を作る所）まで進んだこと。それより前の文は、本物の期限で成功している。
		reached := func(t *testing.T, res cxResult) {
			t.Helper()
			if !res.expired {
				t.Fatalf("前提：切れた札を作る所まで進んでいません（送った文 %d 個、書きこみを確定させる文は %d 番目）:\n  %s", len(res.stmts), sh.write(), strings.Join(res.stmts, "\n  "))
			}
		}
		// notWritten は、切れた札の確定・1 文は送られないので、何も変わらず、知らせも出ないこと（このテストの作り方では、結果は「分からない」ではなく
		// 「書かれていない」に決まる。本物の「確定を送っている間に期限が切れた」＝結果が分からない（L-49）は、本物の時間が要るので、ここでは見ない）。
		notWritten := func(t *testing.T, c cxCase, before string, res cxResult) {
			t.Helper()
			if after := c.state(); after != before {
				t.Errorf("切れた札なのに、結果が変わりました（%s → %s）", before, after)
			}
			for name, evs := range res.events {
				if len(evs) != 0 {
					t.Errorf("何も変わっていないのに、「%s」に知らせが届きました: %v", name, evs)
				}
			}
		}
		// withWitness は、見届け役の線を足して plan を動かす。知らせを受ける人のいない操作（プロフィールの保存・ログイン など）でも、
		// 知らせが「出た・出ない」を見られるようにする（見届け役は操作した本人の線。全員への resync も、本人への知らせも届く）。
		withWitness := func(t *testing.T, en cxEnv, c cxCase, plan cxPlan) cxResult {
			t.Helper()
			witness := en.hub.Subscribe(c.who.id, "cx-window-witness")
			defer en.hub.Unsubscribe(witness)
			res := en.exec(t, c, false, pl(plan))
			if res.events == nil {
				res.events = map[string][]realtime.Event{}
			}
			res.events["見届け役"] = cxDrain(witness)
			return res
		}
		t.Run("③c 相手が生きている", func(t *testing.T) {
			en := e.fresh(t)
			c := op.make(t, en)
			before := c.state()
			res := withWitness(t, en, c, cxExpireFrom(sh.write(), false))
			reached(t, res)
			notWritten(t, c, before, res)
			if res.rec.Code != http.StatusInternalServerError {
				t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
			}
			en.wantError(t, "③c")
			if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
				t.Error("相手は去っていないのに、打ち切りの Info が出ています")
			}
		})
		t.Run("③c 同時に相手も去った", func(t *testing.T) {
			en := e.fresh(t)
			c := op.make(t, en)
			before := c.state()
			res := withWitness(t, en, c, cxExpireFrom(sh.write(), true))
			reached(t, res)
			notWritten(t, c, before, res)
			if res.rec.Code != 499 {
				t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
			}
			en.wantError(t, "③c・去った")
			if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 1 {
				t.Errorf("Info が 1 件ほしい\n%s", en.log.Dump())
			}
		})
		t.Run("④c 相手を調べる SQL が期限に終わらない", func(t *testing.T) {
			if !lookup {
				t.Skip("起きない：相手は確定の中で読んである（D1-2）か、確定のあとに続く動きがない（D1-3・D2）")
			}
			if sh.write()+1 > sh.last {
				t.Skip("起きない：確定のあとに続く SQL がない")
			}
			en := e.fresh(t)
			c := op.make(t, en)
			before := c.state()
			// 見届け役：知らせを受ける人のいない操作（プロフィールの保存）でも、「取り直して」が全員に出たことを見る。
			res := withWitness(t, en, c, cxExpireFrom(sh.write()+1, false))
			reached(t, res)
			// 本人の番号は、確定しているので成功のまま（④b と同じ。D1-1 の ⑤ の行）。
			if res.rec.Code != c.okCode {
				t.Errorf("④c：返事 = %d（%s）、成功の番号 %d のはず", res.rec.Code, res.rec.Body.String(), c.okCode)
			}
			if after := c.state(); after == before {
				t.Error("確定は残るはずが、結果が変わっていません")
			}
			en.wantError(t, "④c")
			for name, evs := range res.events {
				got := false
				for _, ev := range evs {
					if ev.Type == realtime.TypeResync {
						got = true
					}
				}
				if !got {
					t.Errorf("「%s」に resync が届いていません: %v", name, evs)
				}
			}
		})
	})
}

// ---------------------------------------------------------------------------------------------
// d：サーバーを止め始めた
// ---------------------------------------------------------------------------------------------

// TestCancelD1Shutdown は、D1-1 の d：確定を送る瞬間・相手を調べる瞬間に、サーバーを止め始める（http.Server の Shutdown）。
// 呼び出しの札は打ち切られないので、続く：確定し、知らせが届き、返事は成功。Shutdown は、呼び出しが終わってから返る。
func TestCancelD1Shutdown(t *testing.T) {
	op := cxOpsD11[0] // メッセージの送信
	e := newCxEnv(t)
	sh := e.shapeOf(t, op)
	points := []struct {
		name string
		idx  int
		ok   bool
	}{
		{"③d 確定を送る瞬間", sh.write(), true},
		{"④d 知らせる相手を調べる瞬間", sh.write() + 1, sh.write()+1 <= sh.last},
	}
	for _, pt := range points {
		t.Run(pt.name, func(t *testing.T) {
			if !pt.ok {
				t.Skip("起きない：確定のあとに続く SQL がない")
			}
			en := e.fresh(t)
			c := op.make(t, en)
			before := c.state()

			// 見張りを入れる本物のサーバー（要求ごとに、見張りを札に入れる）。
			ctx0, cancel := context.WithCancel(context.Background())
			defer cancel()
			p := &cxProbe{cancel: cancel}
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				en.h.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), cxProbeKey{}, p)))
			}))
			started := make(chan struct{})
			srv.Config.RegisterOnShutdown(func() { close(started) })
			srv.Start()
			defer srv.Close()
			shutdownDone := make(chan error, 1)
			shutCtx := testwait.Context(t) // 見切り（合否ではない）
			p.onStart = func(i int, _ string, _ context.Context, _ *pgx.Conn) {
				if i != pt.idx {
					return
				}
				go func() { shutdownDone <- srv.Config.Shutdown(shutCtx) }()
				select {
				case <-started: // 止め始めたことが見えてから、続ける
				case <-testwait.After(): // 見切り（合否ではない）
				}
			}
			sub := en.hub.Subscribe(c.others[0].id, "cx-shutdown")
			defer en.hub.Unsubscribe(sub)

			req, err := http.NewRequestWithContext(ctx0, c.method, srv.URL+c.path, strings.NewReader(string(c.body)))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", c.ctype)
			req.AddCookie(c.who.c)
			for k, v := range expectHeader(c.who.id) {
				req.Header.Set(k, v)
			}
			// 札を使わない別の ctx で送る（ctx0 は見張りの打ち切りの口で、クライアントの打ち切りではない）。
			resp, err := http.DefaultClient.Do(req.WithContext(context.Background()))
			if err != nil {
				t.Fatalf("止め始めたあとの呼び出しが失敗しました: %v", err)
			}
			resp.Body.Close()
			if resp.StatusCode != c.okCode {
				t.Errorf("返事 = %d、ほしいのは %d", resp.StatusCode, c.okCode)
			}
			select {
			case err := <-shutdownDone:
				if err != nil {
					t.Errorf("Shutdown = %v", err)
				}
			case <-testwait.After(): // 見切り（合否ではない）
				t.Error("Shutdown が見切りまで返りません")
			}
			if after := c.state(); after == before {
				t.Error("確定するはずが、結果が変わっていません")
			}
			if len(cxDrain(sub)) == 0 {
				t.Error("止め始めたあとの確定の知らせが届いていません")
			}
			en.wantNoFailure(t, pt.name)
		})
	}
}

// ---------------------------------------------------------------------------------------------
// ⑥：返事を書いている途中
// ---------------------------------------------------------------------------------------------

// cxBrokenWriter は、本文を書こうとすると失敗する返事（ネットワークが切れた相手）。
type cxBrokenWriter struct{ http.ResponseWriter }

func (cxBrokenWriter) Write([]byte) (int, error) { return 0, errors.New("write: broken pipe") }

// TestCancelD1ResponseWriteFails は、⑥a：返事を書けない（相手が去った）。記録は Info。確定は済んでいて、成功の番号のまま。
func TestCancelD1ResponseWriteFails(t *testing.T) {
	for _, op := range cxOpsD11 {
		t.Run(op.name, func(t *testing.T) {
			e := newCxEnv(t)
			en := e.fresh(t)
			c := op.make(t, en)
			before := c.state()
			en.log.Reset()
			rec := httptest.NewRecorder()
			en.h.ServeHTTP(cxBrokenWriter{rec}, c.request(context.Background()))
			if rec.Code != c.okCode {
				t.Errorf("番号 = %d、成功の番号 %d のはず（確定は済んでいる）", rec.Code, c.okCode)
			}
			if c.state() == before {
				t.Error("確定していません")
			}
			if len(en.log.Find(slog.LevelInfo, "返事を書き終える前に相手がいなくなりました")) < 1 {
				t.Errorf("Info がありません\n%s", en.log.Dump())
			}
			en.wantNoFailure(t, "⑥a")
		})
	}
}

// ---------------------------------------------------------------------------------------------
// D3：ログイン
// ---------------------------------------------------------------------------------------------

// cxLoginCase は、ログイン 1 回（札なし）。
func cxLoginCase(t *testing.T, e cxEnv) cxCase {
	id := newID(t)
	signup(t, e.h, id)
	return cxCase{
		method: http.MethodPost, path: "/api/login", ctype: "application/json",
		body:   cxJSON(t, loginRequest{LoginID: id, Password: goodPassword}),
		okCode: http.StatusOK,
		state:  func() string { return "" },
	}
}

// TestCancelD3LoginCancelled は、D3 の a：ログインの途中で去ったら、どの段階でも 499・Info（503・Warn にも 500・Error にもしない）。
//   - 札を取る・記録を読む（begin）：呼び出しの前に去った
//   - ユーザーを DB から読む：その SQL を送る瞬間に去った
//   - パスワードの計算中：ユーザーを読み終えた瞬間に去った（計算は打ち切りを見ない。次に札を使う所で気づいて 499）
func TestCancelD3LoginCancelled(t *testing.T) {
	e := newCxEnv(t)
	cases := []struct {
		name string
		pre  bool
		plan cxPlan
	}{
		{"札を取る・記録を読む（呼び出しの前に去った）", true, nil},
		{"ユーザーを DB から読む", false, cxCancelAtStart(0)},
		{"パスワードの計算中", false, cxCancelAtEnd(0)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			en := e.fresh(t)
			c := cxLoginCase(t, en)
			res := en.exec(t, c, tc.pre, tc.plan)
			if res.rec.Code != 499 {
				t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
			}
			en.wantGone(t, tc.name)
			if sessionCookie(res.rec) != nil {
				t.Error("打ち切られたのに、ログインの札を渡しています")
			}
		})
	}
}

// TestCancelD3LoginDBFails は、D3 の「ユーザーを DB から読む」の b：500・Error。
func TestCancelD3LoginDBFails(t *testing.T) {
	e := newCxEnv(t)
	en := e.fresh(t)
	c := cxLoginCase(t, en)
	res := en.exec(t, c, false, en.killAtStart(t, 0))
	if res.rec.Code != http.StatusInternalServerError {
		t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
	}
	en.wantError(t, "ユーザーを読む b")
	if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
		t.Error("相手は去っていないのに、打ち切りの Info が出ています")
	}
}

// TestCancelD3RedisDown は、D3 の「Redis が本当に止まっている」：
//   - 相手がいる → 503・Warn（login_unavailable）。Info なし。
//   - 同時に相手も去った → 499・Info（打ち切りが先に原因として見える）。Warn は書かない。
func TestCancelD3RedisDown(t *testing.T) {
	rdb, err := redisconn.Open("redis://127.0.0.1:1/1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rdb.Close() })
	e := newCxEnvCfg(t, testServerConfig{failures: auth.NewFailureStore(rdb, "test:dead:cx:")})
	t.Run("相手がいる：503・Warn", func(t *testing.T) {
		en := e.fresh(t)
		c := cxLoginCase(t, en)
		res := en.exec(t, c, false, nil)
		if res.rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("返事 = %d（%s）、ほしいのは 503", res.rec.Code, res.rec.Body.String())
		}
		if len(en.log.AtLevel(slog.LevelWarn)) == 0 {
			t.Errorf("Warn がありません\n%s", en.log.Dump())
		}
		if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
			t.Error("相手は去っていないのに、打ち切りの Info が出ています")
		}
	})
	t.Run("同時に相手も去った：499・Info", func(t *testing.T) {
		en := e.fresh(t)
		c := cxLoginCase(t, en)
		res := en.exec(t, c, true, nil)
		if res.rec.Code != 499 {
			t.Fatalf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
		}
		en.wantGone(t, "Redis が止まっていて、同時に相手も去った")
	})
}

// ---------------------------------------------------------------------------------------------
// D4：アップロード（添付）
// ---------------------------------------------------------------------------------------------

// cxUploadCase は、p が general に添付を 1 つ上げる呼び出し（合言葉つき）。
func cxUploadCase(t *testing.T, e cxEnv) (cxCase, string, memP) {
	p := e.newPerson(t, "active")
	key := "h1-" + wsKey(t)
	path := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=cx.png&key=" + key
	return cxCase{
		method: http.MethodPost, path: path, ctype: "application/octet-stream", who: p,
		body:   atxPNG(4, 4),
		okCode: http.StatusCreated,
		state:  cxCount(t, e, `SELECT count(*) FROM attachments WHERE uploader_id = $1`, p.id),
	}, key, p
}

// 添付の行の数（送っていない添付も含む）。
func (e cxEnv) attachRows(t *testing.T, uid int64) int {
	return wsCount(t, e.pool, `SELECT count(*) FROM attachments WHERE uploader_id = $1`, uid)
}

// TestCancelD4Upload は、D4 の添付の各段階（a）。
//   - ⓪ 本文を読んでいる途中で去った：499。何も残らない。
//   - 行を入れる確定の瞬間に去った：最後までやる（行ができる）→ 次の置き場への書きこみが打ち切りで失敗して、行を消す → 499。
//   - 置き場に入れる途中（行を入れる確定のあと）に去った：行を消す → 499。置き場にファイルを残さない。
//   - ready にする 1 文を送る瞬間に去った：やめてよい → 送らない。行を消す → 499。
//   - 「ready にする」が終わった直後の打ち切り：表に番号がない（報告の「あいまいな所」）。
//
// 前提：最初の確定が「行を入れる確定」、最後の文が「ready にする 1 文」。
func TestCancelD4Upload(t *testing.T) {
	e := newCxEnv(t)
	// 消す待ち行列を見るので、ほかのパッケージの片づけと重ならないよう、テストを 1 つずつにする（attachment_test.go と同じ）。
	lockDeletionQueue(t, e.pool)
	en0 := e.fresh(t)
	c0, _, _ := cxUploadCase(t, en0)
	sh := en0.dry(t, c0)
	t.Logf("添付のアップロードが送った文の並び（begin=%d・commit=%v・最後=%d）:\n  %s", sh.begin, sh.commits, sh.last, strings.Join(sh.seq, "\n  "))
	if len(sh.commits) < 1 || sh.last <= sh.commits[0] {
		t.Fatalf("添付のアップロードの文の並びが、「行を入れる確定のあとに ready にする 1 文」の形ではありません（あいまいな所として報告）")
	}
	// 行を入れる確定（commit）と、そのあとの「ready にする 1 文」（最後の文。やめてよい 1 文）。置き場への書きこみは、そのあいだ（SQL ではない）。
	insertCommit, readyStmt := sh.commits[0], sh.last

	type stage struct {
		name string
		pre  bool
		plan cxPlan
		// 行を入れる確定が、打ち切りのあとでも最後までやられたか（確定の終わった瞬間に、行が見えたか）を確かめるか
		rowCommitted bool
	}
	stages := []stage{
		{name: "⓪a 呼び出しの前に去った", pre: true},
		{name: "行を入れる確定を送る瞬間に去った", plan: cxCancelAtStart(insertCommit), rowCommitted: true},
		{name: "置き場に入れる途中（行を入れる確定のあと）に去った", plan: cxCancelAtEnd(insertCommit)},
		{name: "ready にする 1 文を送る瞬間に去った（やめてよい）", plan: cxCancelAtStart(readyStmt)},
	}
	for _, st := range stages {
		t.Run(st.name, func(t *testing.T) {
			en := e.fresh(t)
			c, _, p := cxUploadCase(t, en)
			keysBefore := en.store.Keys() // 前準備（形を知るための 1 回）で入ったファイルは数えない
			plan := st.plan
			sawRow := -1
			if st.rowCommitted {
				// 行を入れる確定の終わりに、別のつなぎで行を数える（最後までやられていれば 1 行見える）。
				inner := plan
				plan = func(pr *cxProbe) {
					inner(pr)
					prev := pr.onEnd
					pr.onEnd = func(i int, sql string) {
						if prev != nil {
							prev(i, sql)
						}
						if i == insertCommit {
							sawRow = wsCount(t, en.admin, `SELECT count(*) FROM attachments WHERE uploader_id = $1`, p.id)
						}
					}
				}
			}
			res := en.exec(t, c, st.pre, plan)
			if res.rec.Code != 499 {
				t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
			}
			if n := en.attachRows(t, p.id); n != 0 {
				t.Errorf("添付の行が %d 残っています（消すはず）", n)
			}
			if st.rowCommitted && sawRow != 1 {
				t.Errorf("行を入れる確定の終わりに見えた行 = %d、ほしいのは 1（最後までやる）", sawRow)
			}
			// 置き場にファイルが残っていてもよいが、その名前は、消す待ち行列（file_deletions）に入っていること（誰も知らないファイルを残さない。DB 設計書 5.1）。
			for _, k := range cxNewKeys(keysBefore, en.store.Keys()) {
				if n := wsCount(t, en.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, k); n != 1 {
					t.Errorf("置き場に残ったファイル %s が、消す待ち行列にありません", k)
				}
			}
			en.wantGone(t, st.name)
		})
	}

	// ⓪ 本文を読んでいる途中で去った：読み取りの中で打ち切る。
	t.Run("⓪a 本文を読んでいる途中で去った", func(t *testing.T) {
		en := e.fresh(t)
		c, _, p := cxUploadCase(t, en)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		req := c.request(ctx)
		req.Body = newCancelReader(func() { cancel() })
		req.ContentLength = -1
		en.log.Reset()
		rec := httptest.NewRecorder()
		en.h.ServeHTTP(rec, req)
		if rec.Code != 499 {
			t.Errorf("返事 = %d（%s）、ほしいのは 499", rec.Code, rec.Body.String())
		}
		if n := en.attachRows(t, p.id); n != 0 {
			t.Errorf("添付の行が %d 残っています", n)
		}
		en.wantGone(t, "本文を読んでいる途中")
	})

	// a'（画面の「×」）：取り消しを送ってから、去る。499。行を消す。取り消しの記録を残すので、あとから届いた同じ合言葉のアップロードも断る。
	t.Run("a' 「×」を押した（取り消しを送ってから去った）", func(t *testing.T) {
		en := e.fresh(t)
		c, key, p := cxUploadCase(t, en)
		plan := func(pr *cxProbe) {
			pr.onStart = func(i int, _ string, _ context.Context, _ *pgx.Conn) {
				if i == readyStmt {
					rec := call(t, en.h, http.MethodPost, "/api/attachment-uploads/"+key+"/cancel", nil, p.c, nil)
					if rec.Code != http.StatusNoContent {
						t.Errorf("取り消し = %d", rec.Code)
					}
					pr.cancel()
				}
			}
		}
		res := en.exec(t, c, false, plan)
		if res.rec.Code != 499 {
			t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
		}
		if n := en.attachRows(t, p.id); n != 0 {
			t.Errorf("添付の行が %d 残っています", n)
		}
		// 同じ合言葉のアップロードがあとから届いても、断る（404）。
		again := c.serve(en.h, context.Background())
		atxWantCode(t, "取り消したあとの同じ合言葉", again, http.StatusNotFound, codeNotFound)
	})

	// b：行を入れる確定の瞬間に DB のつなぎが切れた：500・Error。
	t.Run("b 行を入れる確定で DB のつなぎが切れた", func(t *testing.T) {
		en := e.fresh(t)
		c, _, _ := cxUploadCase(t, en)
		res := en.exec(t, c, false, en.killAtStart(t, insertCommit))
		if res.rec.Code != http.StatusInternalServerError {
			t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
		}
		en.wantError(t, "添付の行を入れる確定")
	})
}

// cxNewKeys は、after のうち、before にないもの。
func cxNewKeys(before, after []string) []string {
	seen := map[string]bool{}
	for _, k := range before {
		seen[k] = true
	}
	var out []string
	for _, k := range after {
		if !seen[k] {
			out = append(out, k)
		}
	}
	return out
}

// newCancelReader は、最初の読み取りで onRead を呼び（相手が去る）、そのあと読み取りに失敗する本文。
type cxReadCloser struct{ onRead func() }

func newCancelReader(onRead func()) *cxReadCloser { return &cxReadCloser{onRead: onRead} }

func (r *cxReadCloser) Read([]byte) (int, error) {
	r.onRead()
	return 0, fmt.Errorf("unexpected EOF")
}
func (r *cxReadCloser) Close() error { return nil }

// ---------------------------------------------------------------------------------------------
// D5：読むだけ
// ---------------------------------------------------------------------------------------------

// TestCancelD5Reads は、D5 の a・b：読んでいる途中で去ったら 499・Info、DB が失敗したら 500・Error。
// 確定（やめてよい）の瞬間に去ったときも 499・Info（確定が打ち切りで失敗しても、読むだけなので何も変わらない）。
func TestCancelD5Reads(t *testing.T) {
	e := newCxEnv(t)
	reads := []struct {
		name, path string
	}{
		{"メッセージの一覧", ""},
		{"ワークスペースの一覧", "/api/workspaces"},
		{"メンバーの一覧", ""},
	}
	reads[0].path = msgPath(e.wid, e.cid, "")
	reads[2].path = e.base() + "/members"
	for _, rd := range reads {
		t.Run(rd.name, func(t *testing.T) {
			mk := func(en cxEnv) cxCase {
				path := rd.path
				if rd.name == "メッセージの一覧" {
					path = msgPath(en.wid, en.cid, "")
				}
				if rd.name == "メンバーの一覧" {
					path = en.base() + "/members"
				}
				return cxCase{method: http.MethodGet, path: path, who: en.ownerP(), okCode: http.StatusOK}
			}
			en0 := e.fresh(t)
			sh := en0.dry(t, mk(en0))
			if sh.last < 0 {
				t.Fatal("文が 1 つも送られていません")
			}
			t.Run("⓪a 呼び出しの前に去った", func(t *testing.T) {
				en := e.fresh(t)
				res := en.exec(t, mk(en), true, nil)
				if res.rec.Code != 499 {
					t.Errorf("返事 = %d、ほしいのは 499", res.rec.Code)
				}
				en.wantGone(t, "⓪a")
			})
			t.Run("読んでいる途中 a・最後の SQL を送る瞬間に去った", func(t *testing.T) {
				en := e.fresh(t)
				res := en.exec(t, mk(en), false, cxCancelAtStart(sh.last))
				if res.rec.Code != 499 {
					t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
				}
				en.wantGone(t, "読んでいる途中")
			})
			t.Run("確定（やめてよい）の瞬間に去った", func(t *testing.T) {
				if !sh.hasTx() {
					t.Skip("起きない：この読み取りは tx を使わない（確定がない）")
				}
				en := e.fresh(t)
				res := en.exec(t, mk(en), false, cxCancelAtStart(sh.commits[0]))
				if res.rec.Code != 499 {
					t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
				}
				en.wantGone(t, "確定（やめてよい）")
			})
			t.Run("b DB の失敗：500・Error", func(t *testing.T) {
				en := e.fresh(t)
				res := en.exec(t, mk(en), false, en.killAtStart(t, sh.last))
				if res.rec.Code != http.StatusInternalServerError {
					t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
				}
				en.wantError(t, "b")
				if len(en.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
					t.Error("相手は去っていないのに、打ち切りの Info が出ています")
				}
			})
		})
	}
}

// ---------------------------------------------------------------------------------------------
// D6・D7・D8
// ---------------------------------------------------------------------------------------------

// TestCancelWebSocketBeforeUpgrade は、D7：/ws は、札を確かめてから乗っ取る。乗っ取る前に去った → 499・Info。
func TestCancelWebSocketBeforeUpgrade(t *testing.T) {
	e := newCxEnv(t)
	c := cxCase{method: http.MethodGet, path: "/ws", who: e.ownerP()}
	res := e.exec(t, c, true, nil)
	if res.rec.Code != 499 {
		t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
	}
	e.wantGone(t, "/ws")
}

// TestCancelHealth は、D8：DB の確かめ（/api/health）。入り口の仕組みが待ちきれずに去った → 499・Info。DB が本当に落ちている → 503・Error。
func TestCancelHealth(t *testing.T) {
	t.Run("去った：499・Info", func(t *testing.T) {
		e := newCxEnv(t)
		res := e.exec(t, cxCase{method: http.MethodGet, path: "/api/health"}, true, nil)
		if res.rec.Code != 499 {
			t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
		}
		e.wantGone(t, "/api/health")
	})
	t.Run("DB が落ちている：503・Error", func(t *testing.T) {
		e := newCxEnv(t)
		e.pool.Close()
		res := e.exec(t, cxCase{method: http.MethodGet, path: "/api/health"}, false, nil)
		if res.rec.Code != http.StatusServiceUnavailable {
			t.Errorf("返事 = %d（%s）、ほしいのは 503", res.rec.Code, res.rec.Body.String())
		}
		e.wantError(t, "/api/health")
		if len(e.log.Find(slog.LevelInfo, cxMsgCancelled)) != 0 {
			t.Error("相手は去っていないのに、打ち切りの Info が出ています")
		}
	})
}

// TestCancelAttachmentFileBeforeWrite は、D6：流す返事。書く前に去ったら、断りは 499（札を確かめる読み取りが打ち切りで失敗）。
func TestCancelAttachmentFileBeforeWrite(t *testing.T) {
	e := newCxEnv(t)
	c, _, p := cxUploadCase(t, e.fresh(t))
	rec := c.serve(e.h, context.Background())
	if rec.Code != http.StatusCreated {
		t.Fatalf("前準備のアップロード = %d（%s）", rec.Code, rec.Body.String())
	}
	a := atxDecodeAtt(t, rec)
	res := e.exec(t, cxCase{method: http.MethodGet, path: "/api/attachments/" + itoa(a.ID), who: p}, true, nil)
	if res.rec.Code != 499 {
		t.Errorf("返事 = %d、ほしいのは 499", res.rec.Code)
	}
	e.wantGone(t, "添付を開く")
}
