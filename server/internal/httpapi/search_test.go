package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// メッセージ検索（かたまり 16。F-19・A-03）の受け口のテスト。
// 根拠は設計書だけ：機能定義書 F-19・F-11・F-12・F-14・2.2、要件定義書 Q-212〜Q-217・L-38・L-39、
// DB 設計書の「検索（F-19）」と V-01、呼び出しの形の約束（search16-contract.md）。
// 作った側のプログラム（message パッケージの検索）は読まずに書いている。作りに合わせて直さないこと。
//
// テストの決まり：表を空にせず、テストごとに重ならないワークスペース・ユーザー（newMemEnv）を作る。
// 見えない文字・NUL・壊れた文字は、ソースに直接書かず、エスケープ（\u200D や %00 など）で書く。
// 場面の番号（S01 など）は、テストの依頼で決めた番号。S の次の数字が、場面の一覧の番号。
//
// newMemEnv・memP・newPerson・addMember・kick・leave・act・mustCreate・edxSend・edxEditBase・edxOK・edxDelete・edxNoContent・
// thxMustReply・thxRead・dmtMustStart・mnSend・mnLogin・rxxAdd・wsExec・wsNoStore・wsCount・call・decodeError・memWant は、
// 同じパッケージの既存のテストのものをそのまま使う。
// このファイルと search_around_test.go で足す名前は、ほかと重ならないよう srch で始める。

// 画面に出す文（機能定義書 2.2・F-19）。
const (
	srchMsgValidation = "入力を確かめてください"
	srchMsgNotFound   = "見つかりません"
	srchMsgBadChar    = "送られた内容に、読めない文字が入っています"
	srchMsgBadRequest = "送られた内容を読めません"
	srchMsgTooLong    = "探す言葉は 100 文字までにしてください"
	srchMsgTooBig     = "探す言葉のデータが大きすぎます。絵文字や記号を減らしてください"
	srchMsgTooMany    = "探す言葉は 10 個までにしてください"
	srchMsgNoInput    = "探す言葉か、絞り込みを入れてください"
	srchMsgTimeout    = "時間がかかりすぎました。言葉を長くするか、絞り込んでください。"
)

// --- 返事の形（約束どおり） ---

type srchConvJSON struct {
	ID        int64  `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	IsPrivate bool   `json:"is_private"`
}

type srchMsg struct {
	ID       int64   `json:"id"`
	Seq      int64   `json:"seq"`
	Body     string  `json:"body"`
	ParentID *int64  `json:"parent_id"`
	EditedAt *string `json:"edited_at"`
	User     struct {
		ID int64 `json:"id"`
	} `json:"user"`
}

type srchHit struct {
	Conversation srchConvJSON `json:"conversation"`
	Message      srchMsg      `json:"message"`
}

type srchResp struct {
	Results []srchHit `json:"results"`
	HasMore bool      `json:"has_more"`
	Cursor  string    `json:"cursor"`
}

func (r srchResp) ids() []int64 {
	out := make([]int64, 0, len(r.Results))
	for _, h := range r.Results {
		out = append(out, h.Message.ID)
	}
	return out
}

// --- 呼び出し ---

// srchQuery は、名前と値の組を、クエリの文字列にする（値は URL 用に直す。同じ名前を 2 つ付けることもできる）。
func srchQuery(kv ...string) string {
	parts := make([]string, 0, len(kv)/2)
	for i := 0; i+1 < len(kv); i += 2 {
		parts = append(parts, url.QueryEscape(kv[i])+"="+url.QueryEscape(kv[i+1]))
	}
	return strings.Join(parts, "&")
}

// srchQ は、q（探す文）に、ほかの名前と値の組を足したクエリ。
func srchQ(q string, kv ...string) string {
	return srchQuery(append([]string{"q", q}, kv...)...)
}

func srchPath(e memEnv, query string) string {
	p := e.base() + "/search"
	if query != "" {
		p += "?" + query
	}
	return p
}

func srchGetRec(t *testing.T, e memEnv, p memP, query string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, srchPath(e, query), nil, p.c, nil)
}

// srchDecode は、200 の返事を読む。results が null でなく []、has_more・cursor のキーがあることも確かめる。
func srchDecode(t *testing.T, rec *httptest.ResponseRecorder) srchResp {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("検索のステータス = %d、ほしいのは 200（中身: %s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "検索の返事")
	body := rec.Body.String()
	for _, key := range []string{`"results":[`, `"has_more":`, `"cursor":`} {
		if !strings.Contains(body, key) {
			t.Fatalf("検索の返事に %s がありません: %s", key, body)
		}
	}
	var r srchResp
	if err := json.Unmarshal(rec.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func srchDo(t *testing.T, e memEnv, p memP, query string) srchResp {
	t.Helper()
	return srchDecode(t, srchGetRec(t, e, p, query))
}

// srchWantIDs は、結果のメッセージの番号が、want と同じ並び（新しい順）かを確かめる。
func srchWantIDs(t *testing.T, label string, got srchResp, want ...int64) {
	t.Helper()
	g := got.ids()
	if len(g) != len(want) {
		t.Errorf("%s: 結果 = %v、ほしいのは %v", label, g, want)
		return
	}
	for i := range g {
		if g[i] != want[i] {
			t.Errorf("%s: 結果 = %v、ほしいのは %v", label, g, want)
			return
		}
	}
}

// srchWantSet は、並びを問わず、同じ番号の集まりかを確かめる。
func srchWantSet(t *testing.T, label string, got srchResp, want ...int64) {
	t.Helper()
	g := append([]int64{}, got.ids()...)
	w := append([]int64{}, want...)
	sort.Slice(g, func(i, j int) bool { return g[i] < g[j] })
	sort.Slice(w, func(i, j int) bool { return w[i] < w[j] })
	if fmt.Sprint(g) != fmt.Sprint(w) {
		t.Errorf("%s: 結果の集まり = %v、ほしいのは %v", label, g, w)
	}
}

func srchRev(ids []int64) []int64 {
	out := make([]int64, len(ids))
	for i, id := range ids {
		out[len(ids)-1-i] = id
	}
	return out
}

// srchWantQField は、fields.q が決まりの文かを確かめる。
func srchWantQField(t *testing.T, rec *httptest.ResponseRecorder, label, want string) {
	t.Helper()
	if got := decodeError(t, rec).Fields["q"]; got != want {
		t.Errorf("%s: fields.q = %q、ほしいのは %q", label, got, want)
	}
}

// srchWantValidation は、422 validation（「入力を確かめてください」）と fields.q を確かめる。
func srchWantValidation(t *testing.T, rec *httptest.ResponseRecorder, label, fieldQ string) {
	t.Helper()
	if memWant(t, rec, label, http.StatusUnprocessableEntity, "validation", srchMsgValidation) {
		srchWantQField(t, rec, label, fieldQ)
	}
}

// srchMust2xx は、やめる・キックなどの手順が成功した（2xx）ことを確かめる。
func srchMust2xx(t *testing.T, rec *httptest.ResponseRecorder, label string) {
	t.Helper()
	if rec.Code < 200 || rec.Code >= 300 {
		t.Fatalf("%s のステータス = %d（中身: %s）", label, rec.Code, rec.Body.String())
	}
}

// srchMember は、ワークスペースと全員のチャンネルだけに入っている人（pub・priv には入っていない）。
func srchMember(t *testing.T, e memEnv) memP {
	t.Helper()
	c, id := e.addMember(t)
	return memP{c: c, id: id}
}

// srchTok は、ほかのテストと重ならない、英小文字と数字だけの探す言葉（3 文字以上）。
func srchTok(t *testing.T) string { return newID(t) }

// srchSendN は、n 個を送って（本文は tok を含む）、送った順（古い順）のメッセージの番号を返す。
func srchSendN(t *testing.T, e memEnv, p memP, conv int64, tok string, n int) []int64 {
	t.Helper()
	ids := make([]int64, 0, n)
	for i := 1; i <= n; i++ {
		ids = append(ids, edxSend(t, e, p, conv, fmt.Sprintf("%s 番号%d", tok, i)).ID)
	}
	return ids
}

// srchSetBody は、DB の本文を直接書き換える（添付だけのメッセージを作るためだけに使う）。
func srchSetBody(t *testing.T, e memEnv, mid int64, body string) {
	t.Helper()
	wsExec(t, e.chnEnv, `UPDATE messages SET body = $1 WHERE id = $2`, body, mid)
}

// srchAttach は、送ったメッセージに、添付の行を DB へ直接入れる。
// 理由：添付のアップロードの道具（atxEnv）は、別のサーバーと置き場を作る重いもので、この環境と混ぜられないため。
// 検索が見るのは messages.body だけ（添付のファイル名は探さない）なので、行の形だけが合っていればよい。
func srchAttach(t *testing.T, e memEnv, conv, mid, uploader int64, fileName string) {
	t.Helper()
	wsExec(t, e.chnEnv, `INSERT INTO attachments (conversation_id, message_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready, position)
		VALUES ($1, $2, $3, 'image', 'image/png', 10, $4, $5, 1, 1, true, 1)`,
		conv, mid, uploader, "srch/"+newID(t)+newID(t), fileName)
}

// =====================================================================
// 探す言葉（S01〜S09）
// =====================================================================

// S01：3 文字以上の言葉で、その言葉を含むものが出る（部分一致）。
func TestSearchS01ThreeCharsOrMore(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	hit := edxSend(t, e, o, e.pub, "来週のプロジェクト会議の資料")
	edxSend(t, e, o, e.pub, "関係のない話")
	srchWantIDs(t, "3 文字以上の言葉", srchDo(t, e, o, srchQ("プロジェクト")), hit.ID)
	srchWantIDs(t, "言葉の途中", srchDo(t, e, o, srchQ("ロジェク")), hit.ID)
	srchWantIDs(t, "ちょうど 3 文字", srchDo(t, e, o, srchQ("会議の")), hit.ID)
	srchWantIDs(t, "含まない言葉", srchDo(t, e, o, srchQ("ありません言葉")))
}

// S02：1〜2 文字の言葉でも出る（索引は使えないが、結果は同じ。V-01）。
func TestSearchS02ShortWords(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	m1 := edxSend(t, e, o, e.pub, "会議の準備")
	edxSend(t, e, o, e.pub, "ひとりごと")
	m3 := edxSend(t, e, o, e.pub, "議事録")
	m4 := edxSend(t, e, o, e.pub, "xabx")
	srchWantIDs(t, "2 文字", srchDo(t, e, o, srchQ("会議")), m1.ID)
	srchWantIDs(t, "1 文字", srchDo(t, e, o, srchQ("議")), m3.ID, m1.ID)
	srchWantIDs(t, "2 文字の英字", srchDo(t, e, o, srchQ("ab")), m4.ID)
	srchWantIDs(t, "1 文字の英字", srchDo(t, e, o, srchQ("b")), m4.ID)
}

// S03：英字の大文字と小文字は区別しない（全角と半角・ひらがなとカタカナは別の文字。Q-213・L-38）。
func TestSearchS03CaseInsensitive(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	m1 := edxSend(t, e, o, e.pub, "Hello World")
	m2 := edxSend(t, e, o, e.pub, "hello world")
	m3 := edxSend(t, e, o, e.pub, "HELLO WORLD")
	edxSend(t, e, o, e.pub, "こんにちは")
	srchWantIDs(t, "混ぜた大文字小文字", srchDo(t, e, o, srchQ("HeLLo")), m3.ID, m2.ID, m1.ID)
	srchWantIDs(t, "大文字の言葉", srchDo(t, e, o, srchQ("WORLD")), m3.ID, m2.ID, m1.ID)
	srchWantIDs(t, "1 文字", srchDo(t, e, o, srchQ("w")), m3.ID, m2.ID, m1.ID)
}

// Q-213：全角と半角、ひらがなとカタカナは別の文字（そろえない）。
func TestSearchQ213DistinctForms(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	full := edxSend(t, e, o, e.pub, "\uFF21\uFF22\uFF23 です")
	half := edxSend(t, e, o, e.pub, "ABC です")
	hira := edxSend(t, e, o, e.pub, "かたかな です")
	kata := edxSend(t, e, o, e.pub, "カタカナ です")
	srchWantIDs(t, "半角の ABC", srchDo(t, e, o, srchQ("ABC")), half.ID)
	srchWantIDs(t, "全角の ABC", srchDo(t, e, o, srchQ("\uFF21\uFF22\uFF23")), full.ID)
	srchWantIDs(t, "カタカナ", srchDo(t, e, o, srchQ("カタカナ")), kata.ID)
	srchWantIDs(t, "ひらがな", srchDo(t, e, o, srchQ("かたかな")), hira.ID)
}

// S04：言葉の中の % _ \ は、ただの文字として探す。
func TestSearchS04LikeCharsAreLiteral(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	pct := edxSend(t, e, o, e.pub, "100%の達成です")
	yen := edxSend(t, e, o, e.pub, "100円のお買い物です")
	under := edxSend(t, e, o, e.pub, "a_cのテストです")
	abc := edxSend(t, e, o, e.pub, "abcのテストです")
	bs := edxSend(t, e, o, e.pub, `場所は C:\temp\file です`)
	noBS := edxSend(t, e, o, e.pub, `場所は C:xtempxfile です`)
	bsPct := edxSend(t, e, o, e.pub, `記号 x\%y です`)

	srchWantIDs(t, "100%（円は出ない）", srchDo(t, e, o, srchQ("100%")), pct.ID)
	srchWantIDs(t, "% だけ（1 文字）", srchDo(t, e, o, srchQ("%")), bsPct.ID, pct.ID)
	srchWantIDs(t, "a_c（abc は出ない）", srchDo(t, e, o, srchQ("a_c")), under.ID)
	srchWantIDs(t, "_ だけ（1 文字）", srchDo(t, e, o, srchQ("_")), under.ID)
	srchWantIDs(t, `C:\temp（逆斜線を含む）`, srchDo(t, e, o, srchQ(`C:\temp`)), bs.ID)
	srchWantIDs(t, `\ だけ（1 文字）`, srchDo(t, e, o, srchQ(`\`)), bsPct.ID, bs.ID)
	srchWantIDs(t, `\%（逆斜線と % の並び）`, srchDo(t, e, o, srchQ(`\%`)), bsPct.ID)
	srchWantIDs(t, `x\%y`, srchDo(t, e, o, srchQ(`x\%y`)), bsPct.ID)
	_, _, _ = yen, abc, noBS
	_ = noBS
}

// S05：前後の空白は取る。空白だけ・空・言葉 0 個で絞り込みもない → 断る。
func TestSearchS05TrimAndEmpty(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	m := edxSend(t, e, o, e.pub, "これは "+tok+" です")
	srchWantIDs(t, "前後の空白", srchDo(t, e, o, srchQ("  "+tok+"\t\n\u3000")), m.ID)

	cases := []struct{ name, query string }{
		{"q を付けない", ""},
		{"q が空", srchQ("")},
		{"半角の空白だけ", srchQ("   ")},
		{"タブ・改行・全角の空白だけ", srchQ("\t\n\u3000 ")},
		{"空の囲みだけ", srchQ(`""`)},
		{"空の囲みと空白", srchQ(` "" "" `)},
		{"全角の空の囲みだけ", srchQ("\uFF02\uFF02")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srchWantValidation(t, srchGetRec(t, e, o, tc.query), tc.name, srchMsgNoInput)
		})
	}
}

// S06：長さ。100 文字は通り、101 文字は断る。1,024 バイトは通り、こえたら断る。壊れた文字・NUL は断る。
func TestSearchS06Length(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	rep100 := strings.Repeat("あ", 100)
	m := edxSend(t, e, o, e.pub, rep100)
	srchWantIDs(t, "100 文字", srchDo(t, e, o, srchQ(rep100)), m.ID)
	srchWantIDs(t, "100 文字と前後の空白", srchDo(t, e, o, srchQ("  "+rep100+"\t ")), m.ID)
	srchWantValidation(t, srchGetRec(t, e, o, srchQ(strings.Repeat("あ", 101))), "101 文字", srchMsgTooLong)
	srchWantValidation(t, srchGetRec(t, e, o, srchQ(strings.Repeat("a", 101)+" ")), "101 文字（前後の空白は数えない）", srchMsgTooLong)

	// 1,024 バイト：家族の絵文字（1 つで 25 バイト）40 個＝ 1,000 バイト＋英字 24 個＝ちょうど 1,024 バイト（64 文字）。
	family := "\U0001F468\u200D\U0001F469\u200D\U0001F467\u200D\U0001F466"
	exact := strings.Repeat(family, 40) + strings.Repeat("a", 24)
	if len(exact) != 1024 {
		t.Fatalf("テストの用意が違う: %d バイト", len(exact))
	}
	srchWantIDs(t, "ちょうど 1,024 バイト", srchDo(t, e, o, srchQ(exact)))
	srchWantIDs(t, "1,024 バイトと前後の空白", srchDo(t, e, o, srchQ(" "+exact+"\n")))
	srchWantValidation(t, srchGetRec(t, e, o, srchQ(exact+"a")), "1,025 バイト", srchMsgTooBig)

	// 壊れた文字（UTF-8 でない）・NUL。
	srchBadChar := func(label, rawQuery string) {
		memWant(t, srchGetRec(t, e, o, rawQuery), label, http.StatusBadRequest, "bad_request", srchMsgBadChar)
	}
	srchBadChar("壊れた文字", "q=%FF%FE")
	srchBadChar("壊れた文字（言葉の途中）", "q=abc%C3")
	srchBadChar("NUL", "q=a%00b")
	srchBadChar("NUL だけ", "q=%00")
}

// S38：文字の数え方は表示名と同じ（見た目の 1 文字を 1 と数える。つながった文字も 1）。
func TestSearchS38GraphemeCount(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	// e＋結合のアクセント記号は、見た目 1 文字（符号の数は 2）。
	accent := "e\u0301"
	srchDo(t, e, o, srchQ(strings.Repeat(accent, 100)))
	srchWantValidation(t, srchGetRec(t, e, o, srchQ(strings.Repeat(accent, 101))), "見た目 101 文字（アクセント）", srchMsgTooLong)

	// 家族の絵文字は、符号が 7 つでも見た目 1 文字。
	family := "\U0001F468\u200D\U0001F469\u200D\U0001F467\u200D\U0001F466"
	srchDo(t, e, o, srchQ(family+strings.Repeat("a", 99)))
	srchWantValidation(t, srchGetRec(t, e, o, srchQ(family+strings.Repeat("a", 100))), "見た目 101 文字（家族の絵文字）", srchMsgTooLong)
	srchDo(t, e, o, srchQ(strings.Repeat(family, 4)+strings.Repeat("a", 60)))
}

// S07：編集したメッセージは、今の本文で探す（前の本文では出ない）。
func TestSearchS07EditedBody(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	oldTok, newTok := srchTok(t), srchTok(t)
	m := edxSend(t, e, o, e.pub, "前の本文 "+oldTok)
	srchWantIDs(t, "編集の前", srchDo(t, e, o, srchQ(oldTok)), m.ID)
	edxOK(t, edxEditBase(t, e, o, e.pub, m.ID, "今の本文 "+newTok, 0), true)
	srchWantIDs(t, "今の本文", srchDo(t, e, o, srchQ(newTok)), m.ID)
	srchWantIDs(t, "前の本文では出ない", srchDo(t, e, o, srchQ(oldTok)))
	got := srchDo(t, e, o, srchQ(newTok))
	if len(got.Results) == 1 && got.Results[0].Message.EditedAt == nil {
		t.Errorf("編集したメッセージの edited_at が null です")
	}
}

// S08：添付だけのメッセージ・添付のファイル名では出ない。
func TestSearchS08AttachmentsAreNotSearched(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	// 本文が空で、ファイル名に tok がある添付だけのメッセージ。
	only := edxSend(t, e, o, e.pub, "仮の本文")
	srchSetBody(t, e, only.ID, "")
	srchAttach(t, e, e.pub, only.ID, o.id, tok+"-photo.png")
	// 本文があり、添付のファイル名にも tok があるメッセージ（本文の言葉では出る）。
	with := edxSend(t, e, o, e.pub, "写真です "+tok+"body")
	srchAttach(t, e, e.pub, with.ID, o.id, tok+"-file.png")

	srchWantIDs(t, "ファイル名の言葉（本文にだけ当たる）", srchDo(t, e, o, srchQ(tok+"-photo")))
	srchWantIDs(t, "ファイル名の言葉 2", srchDo(t, e, o, srchQ(tok+"-file")))
	srchWantIDs(t, "本文の言葉", srchDo(t, e, o, srchQ(tok+"body")), with.ID)
	srchWantIDs(t, "ファイルの拡張子", srchDo(t, e, o, srchQ(".png")))
}

// S09：マークダウンの記号も、本文に書いたとおりに探す。
func TestSearchS09MarkdownIsLiteral(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	m := edxSend(t, e, o, e.pub, "これは **太字** です")
	plain := edxSend(t, e, o, e.pub, "これは太字です")
	srchWantIDs(t, "記号なしの言葉", srchDo(t, e, o, srchQ("太字")), plain.ID, m.ID)
	srchWantIDs(t, "記号つきの言葉", srchDo(t, e, o, srchQ("**太字**")), m.ID)
}

// =====================================================================
// 言葉の分け方（S31〜S37。Q-212）
// =====================================================================

// S31：全角の空白・タブ・改行・半角の空白も区切り。区切ると並びが逆でも出る。
func TestSearchS31Separators(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	both := edxSend(t, e, o, e.pub, "資料は会議のあとに配ります")
	edxSend(t, e, o, e.pub, "会議だけ")
	edxSend(t, e, o, e.pub, "資料だけ")
	for _, sep := range []struct{ name, s string }{
		{"半角の空白", " "}, {"全角の空白", "\u3000"}, {"タブ", "\t"}, {"改行", "\n"}, {"CRLF", "\r\n"}, {"空白の連続", " \t\u3000\n "},
	} {
		srchWantIDs(t, "区切り："+sep.name, srchDo(t, e, o, srchQ("会議"+sep.s+"資料")), both.ID)
		srchWantIDs(t, "区切り（逆の並び）："+sep.name, srchDo(t, e, o, srchQ("資料"+sep.s+"会議")), both.ID)
	}
}

// S32：囲む記号は、半角の " ・全角の ＂ ・ “ ・ ” を、どれも同じに扱う。囲むと並びどおりだけ。
func TestSearchS32QuoteForms(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	inOrder := edxSend(t, e, o, e.pub, "会議 資料のまとめです")
	edxSend(t, e, o, e.pub, "資料の会議です")
	edxSend(t, e, o, e.pub, "会議の資料です")
	quotes := []struct{ name, open, close string }{
		{"半角", `"`, `"`},
		{"全角", "\uFF02", "\uFF02"},
		{"左右の引用符", "\u201C", "\u201D"},
		{"右の引用符だけ", "\u201D", "\u201D"},
		{"左の引用符だけ", "\u201C", "\u201C"},
		{"半角と全角", `"`, "\uFF02"},
		{"半角と引用符", `"`, "\u201D"},
	}
	for _, q := range quotes {
		srchWantIDs(t, "囲み："+q.name, srchDo(t, e, o, srchQ(q.open+"会議 資料"+q.close)), inOrder.ID)
	}
	// 囲まなければ、並びは問わない。
	if got := srchDo(t, e, o, srchQ("会議 資料")); len(got.Results) != 3 {
		t.Errorf("囲まない 2 つの言葉の結果 = %v、3 件のはず", got.ids())
	}
}

// S33：閉じていない " は最後まで 1 つの言葉。空の "" は無視する。
func TestSearchS33UnclosedAndEmptyQuote(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	inOrder := edxSend(t, e, o, e.pub, "来週の会議 資料です")
	edxSend(t, e, o, e.pub, "来週の資料と会議です")
	srchWantIDs(t, "閉じていない囲み", srchDo(t, e, o, srchQ(`"会議 資料`)), inOrder.ID)
	srchWantIDs(t, "閉じていない囲み（全角）", srchDo(t, e, o, srchQ("\uFF02会議 資料")), inOrder.ID)
	srchWantIDs(t, "ふつうの言葉と、閉じていない囲み", srchDo(t, e, o, srchQ(`来週 "会議 資料`)), inOrder.ID)
	// 空の囲みは無視：「"" 会議」は「会議」と同じ。
	same := srchDo(t, e, o, srchQ("会議"))
	srchWantIDs(t, "空の囲みと言葉", srchDo(t, e, o, srchQ(`"" 会議`)), same.ids()...)
	srchWantIDs(t, "空の囲み（全角）と言葉", srchDo(t, e, o, srchQ("\uFF02\uFF02会議")), same.ids()...)
	if len(same.Results) != 2 {
		t.Errorf("「会議」の結果 = %v、2 件のはず", same.ids())
	}
}

// S34：囲みとふつうの言葉の混ぜ書き。全部を含むものが出る。
func TestSearchS34MixedQuotedAndPlain(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	hit := edxSend(t, e, o, e.pub, "来週の会議 資料です")
	edxSend(t, e, o, e.pub, "来週の資料 会議です")
	edxSend(t, e, o, e.pub, "会議 資料だけ")
	srchWantIDs(t, "囲みと言葉", srchDo(t, e, o, srchQ(`"会議 資料" 来週`)), hit.ID)
	srchWantIDs(t, "言葉と囲み", srchDo(t, e, o, srchQ(`来週 "会議 資料"`)), hit.ID)
	srchWantIDs(t, "囲みを 2 つ", srchDo(t, e, o, srchQ(`"来週の" "会議 資料"`)), hit.ID)
}

// S35：同じ言葉・含まれる言葉の重なりは、1 つと同じ結果。
func TestSearchS35OverlappingTerms(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	edxSend(t, e, o, e.pub, "会議の資料")
	edxSend(t, e, o, e.pub, "議事の資料")
	edxSend(t, e, o, e.pub, "関係なし")
	base := srchDo(t, e, o, srchQ("会議"))
	if len(base.Results) != 1 {
		t.Fatalf("「会議」の結果 = %v、1 件のはず", base.ids())
	}
	srchWantIDs(t, "同じ言葉 2 回", srchDo(t, e, o, srchQ("会議 会議")), base.ids()...)
	// 大文字小文字だけ違う言葉（英字）：結果は 1 つのときと同じ（数の上では 2 個と数える。Q-220）。
	en := edxSend(t, e, o, e.pub, "Meeting notes")
	edxSend(t, e, o, e.pub, "other notes")
	srchWantIDs(t, "大文字小文字だけ違う同じ言葉", srchDo(t, e, o, srchQ("MEETING meeting")), en.ID)
	srchWantIDs(t, "大文字小文字だけ違う同じ言葉（1 つ）", srchDo(t, e, o, srchQ("meeting")), en.ID)
	srchWantIDs(t, "含まれる言葉（議）", srchDo(t, e, o, srchQ("会議 議")), base.ids()...)
	srchWantIDs(t, "含まれる言葉（会議の資料）", srchDo(t, e, o, srchQ("会議 会議の資料")), base.ids()...)
	srchWantIDs(t, "囲みと同じ言葉", srchDo(t, e, o, srchQ(`会議 "会議"`)), base.ids()...)
}

// S36：言葉 10 個は通り、11 個は断る（囲みは 1 つと数える）。
func TestSearchS36TermLimit(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	// 本文には「a b」（空白つき）と a〜k の全部が入っている。
	m := edxSend(t, e, o, e.pub, "a bcdefghijk lm")
	ten := "a b c d e f g h i j"
	srchWantIDs(t, "10 個", srchDo(t, e, o, srchQ(ten)), m.ID)
	srchWantValidation(t, srchGetRec(t, e, o, srchQ(ten+" k")), "11 個", srchMsgTooMany)
	// 「a b」の囲みは 1 個。c〜k の 9 個と合わせて 10 個。
	srchWantIDs(t, "囲みを含む 10 個", srchDo(t, e, o, srchQ(`"a b" c d e f g h i j k`)), m.ID)
	srchWantValidation(t, srchGetRec(t, e, o, srchQ(`"a b" c d e f g h i j k l`)), "囲みを含む 11 個", srchMsgTooMany)
	srchWantValidation(t, srchGetRec(t, e, o, srchQ("a\tb\u3000c\nd e f g h i j k")), "いろいろな区切りの 11 個", srchMsgTooMany)
	// 空の囲みは数えない。
	srchWantIDs(t, "空の囲みは数えない", srchDo(t, e, o, srchQ(ten+` ""`)), m.ID)
}

// S36b：言葉の数は、同じ言葉を 1 つにまとめたあとで数える（F-19「言葉の長さ」）。同じ言葉を 11 回書いても 1 個なので通る。
func TestSearchS36DuplicatesCountedInLimit(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	m := edxSend(t, e, o, e.pub, "会議の資料")
	srchWantIDs(t, "同じ言葉 11 回", srchDo(t, e, o, srchQ("会議 会議 会議 会議 会議 会議 会議 会議 会議 会議 会議")), m.ID)
	// まとめたあとで 11 個になれば断る（違う言葉 10 個＋同じ言葉の重ね）。
	srchWantValidation(t, srchGetRec(t, e, o, srchQ("a b c d e f g h i j j j k")), "まとめたあと 11 個", srchMsgTooMany)
	// 大文字小文字だけ違う言葉は、別の言葉として数える（Q-220）：「a」〜「j」の 10 個と「A」で 11 個。
	srchWantValidation(t, srchGetRec(t, e, o, srchQ("a b c d e f g h i j A")), "大文字小文字だけ違う言葉も数える", srchMsgTooMany)
}

// S37：3 文字以上の言葉と、1〜2 文字の言葉が混ざっても、結果は正しい。
func TestSearchS37MixedLengthTerms(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	hit := edxSend(t, e, o, e.pub, "プロジェクト会議です")
	edxSend(t, e, o, e.pub, "プロジェクトだけです")
	edxSend(t, e, o, e.pub, "会議だけです")
	srchWantIDs(t, "3 文字以上と 1 文字", srchDo(t, e, o, srchQ("プロジェクト 会")), hit.ID)
	srchWantIDs(t, "1 文字と 3 文字以上", srchDo(t, e, o, srchQ("会 プロジェクト")), hit.ID)
	srchWantIDs(t, "3 文字以上と 2 文字", srchDo(t, e, o, srchQ("ジェクト 会議")), hit.ID)
	srchWantIDs(t, "当たらない 1 文字との組", srchDo(t, e, o, srchQ("プロジェクト 犬")))
	srchWantIDs(t, "1 文字と 2 文字だけ", srchDo(t, e, o, srchQ("会 議で")), hit.ID)
}

// S39：メンションは本文に @ユーザーID の形で入っているので、@ユーザーID で探せる（表示名では探せない。L-39）。
func TestSearchS39MentionByLoginID(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	a := e.newPerson(t, "active")
	login := mnLogin(t, e, a)
	m := mnSend(t, e, o, e.pub, "お願いします @"+login+" さん", []string{login}, false)
	other := edxSend(t, e, o, e.pub, "メンションのない発言です")
	_ = other
	srchWantIDs(t, "@ユーザーID", srchDo(t, e, o, srchQ("@"+login)), m.ID)
	srchWantIDs(t, "ユーザーID", srchDo(t, e, o, srchQ(login)), m.ID)
	// 表示名（登録で付く名前は「太郎」）では、メンションの入った発言は当たらない。
	srchWantIDs(t, "表示名では探せない", srchDo(t, e, o, srchQ("太郎")))
}

// =====================================================================
// 出る範囲（S10〜S18・S40〜S43）
// =====================================================================

// S10：今のワークスペースだけ。ほかのワークスペースの同じ言葉は出ない。
func TestSearchS10WorkspaceBoundary(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	// 同じ人が、2 つ目のワークスペースも作る。
	second := wsMustCreate(t, e.h, e.c, "もう 1 つ")
	e2 := e
	e2.wid, e2.cid = second.Workspace.ID, second.GeneralConversationID
	m1 := edxSend(t, e, o, e.cid, tok+" 1 つ目")
	m2 := edxSend(t, e2, o, e2.cid, tok+" 2 つ目")
	srchWantIDs(t, "1 つ目のワークスペース", srchDo(t, e, o, srchQ(tok)), m1.ID)
	srchWantIDs(t, "2 つ目のワークスペース", srchDo(t, e2, o, srchQ(tok)), m2.ID)
	// 絞り込みなしでも（言葉なし）、今のワークスペースの分だけ。
	srchWantIDs(t, "人で絞る（1 つ目）", srchDo(t, e, o, srchQuery("user", itoa(o.id))), m1.ID)
	srchWantIDs(t, "人で絞る（2 つ目）", srchDo(t, e2, o, srchQuery("user", itoa(o.id))), m2.ID)
}

type srchVisCase struct {
	name  string
	setup func(t *testing.T, e memEnv, tok string) (viewer memP, want []int64)
}

// S11〜S17・S40〜S43：読める会話・読めない会話の全部のマス。
// 会話の種類 × 見る人の状態（入っている・入っていない・抜けた・あとから入った）× メッセージの状態（ふつう・削除・返信・消えた親の返信）。
func TestSearchVisibilityMatrix(t *testing.T) {
	cases := []srchVisCase{
		{"S11 入っているチャンネル", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			m := edxSend(t, e, e.ownerP(), e.pub, tok)
			return v, []int64{m.ID}
		}},
		{"S12 入っていないパブリック", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := srchMember(t, e)
			m := edxSend(t, e, e.ownerP(), e.pub, tok)
			return v, []int64{m.ID}
		}},
		{"S40 抜けたパブリック（抜ける前の発言）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			m1 := edxSend(t, e, e.ownerP(), e.pub, tok+" 前")
			e.wantNoContent(t, e.act(t, v.c, e.pub, "leave", nil), "抜ける")
			m2 := edxSend(t, e, e.ownerP(), e.pub, tok+" 後")
			return v, []int64{m2.ID, m1.ID}
		}},
		{"S13 入っているプライベート", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			m := edxSend(t, e, e.ownerP(), e.priv, tok)
			return v, []int64{m.ID}
		}},
		{"S13 入っていないプライベート", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := srchMember(t, e)
			edxSend(t, e, e.ownerP(), e.priv, tok)
			return v, nil
		}},
		{"S13 入っていないプライベート（入っていないオーナーも）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			// オーナーが入っていないプライベート：オーナーも読めない（F-23）。
			a := e.newPerson(t, "active")
			edxSend(t, e, a, e.priv, tok)
			e.wantNoContent(t, e.act(t, e.c, e.priv, "leave", nil), "オーナーが抜ける")
			return e.ownerP(), nil
		}},
		{"S40 抜けたプライベート", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			edxSend(t, e, e.ownerP(), e.priv, tok+" 前")
			e.wantNoContent(t, e.act(t, v.c, e.priv, "leave", nil), "抜ける")
			edxSend(t, e, e.ownerP(), e.priv, tok+" 後")
			return v, nil
		}},
		{"S41 あとから入ったプライベート（入る前の発言）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := srchMember(t, e)
			m1 := edxSend(t, e, e.ownerP(), e.priv, tok+" 入る前")
			rec := e.act(t, e.c, e.priv, "members", map[string]any{"user_id": v.id})
			if rec.Code != http.StatusOK {
				t.Fatalf("招待のステータス = %d（%s）", rec.Code, rec.Body.String())
			}
			m2 := edxSend(t, e, e.ownerP(), e.priv, tok+" 入った後")
			return v, []int64{m2.ID, m1.ID}
		}},
		{"S14 自分の DM", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			dm := dmtMustStart(t, e, a, b.id)
			m1 := edxSend(t, e, b, dm, tok+" 相手から")
			m2 := edxSend(t, e, a, dm, tok+" 自分から")
			return a, []int64{m2.ID, m1.ID}
		}},
		{"S14 他人どうしの DM", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			dm := dmtMustStart(t, e, a, b.id)
			edxSend(t, e, a, dm, tok)
			edxSend(t, e, b, dm, tok)
			return e.ownerP(), nil
		}},
		{"S14 他人どうしの DM（オーナー以外の人から）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			a, b, c := e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active")
			dm := dmtMustStart(t, e, a, b.id)
			edxSend(t, e, a, dm, tok)
			return c, nil
		}},
		{"S42 DM の相手がやめた", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			dm := dmtMustStart(t, e, a, b.id)
			m1 := edxSend(t, e, b, dm, tok+" 相手")
			m2 := edxSend(t, e, a, dm, tok+" 自分")
			srchMust2xx(t, e.leave(t, b), "相手がやめる")
			return a, []int64{m2.ID, m1.ID}
		}},
		{"S42 DM の相手がキックされた", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			dm := dmtMustStart(t, e, a, b.id)
			m1 := edxSend(t, e, b, dm, tok+" 相手")
			srchMust2xx(t, e.kick(t, e.ownerP(), b.id), "相手のキック")
			return a, []int64{m1.ID}
		}},
		{"S15 削除されたメッセージ", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			m1 := edxSend(t, e, e.ownerP(), e.pub, tok+" 消す")
			m2 := edxSend(t, e, e.ownerP(), e.pub, tok+" 残す")
			edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, m1.ID), "削除")
			return v, []int64{m2.ID}
		}},
		{"S15 削除されたチャンネル（パブリック）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			ch := e.mustCreate(t, "gone1", false)
			edxSend(t, e, e.ownerP(), ch.ID, tok)
			e.wantNoContent(t, e.act(t, e.c, ch.ID, "delete", nil), "チャンネルの削除")
			return v, nil
		}},
		{"S15 削除されたチャンネル（プライベート・入っていた人）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			ch := e.mustCreate(t, "gone2", true)
			if rec := e.act(t, e.c, ch.ID, "members", map[string]any{"user_id": v.id}); rec.Code != http.StatusOK {
				t.Fatalf("招待 = %d（%s）", rec.Code, rec.Body.String())
			}
			edxSend(t, e, v, ch.ID, tok)
			e.wantNoContent(t, e.act(t, e.c, ch.ID, "delete", nil), "チャンネルの削除")
			return v, nil
		}},
		{"S16 スレッドの返信（親は生きている）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			parent := edxSend(t, e, e.ownerP(), e.pub, "親の発言です")
			r := thxMustReply(t, e, e.ownerP(), e.pub, parent.ID, tok+" 返信")
			return v, []int64{r.ID}
		}},
		{"S16 親が消えて返信が残る（親も同じ言葉）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			parent := edxSend(t, e, e.ownerP(), e.pub, tok+" 親")
			r := thxMustReply(t, e, e.ownerP(), e.pub, parent.ID, tok+" 返信")
			edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, parent.ID), "親の削除")
			return v, []int64{r.ID}
		}},
		{"S43 返信が全部消された親（親も消えている：返信を先に消す）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			parent := edxSend(t, e, e.ownerP(), e.pub, tok+" 親")
			r := thxMustReply(t, e, e.ownerP(), e.pub, parent.ID, tok+" 返信")
			edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, r.ID), "返信の削除")
			edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, parent.ID), "親の削除")
			return v, nil
		}},
		{"S43 返信が全部消された親（親を先に消す）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			v := e.newPerson(t, "active")
			parent := edxSend(t, e, e.ownerP(), e.pub, tok+" 親")
			r1 := thxMustReply(t, e, e.ownerP(), e.pub, parent.ID, tok+" 返信 1")
			r2 := thxMustReply(t, e, e.ownerP(), e.pub, parent.ID, tok+" 返信 2")
			edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, parent.ID), "親の削除")
			edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, r1.ID), "返信 1 の削除")
			edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, r2.ID), "返信 2 の削除")
			return v, nil
		}},
		{"S17 やめた人の昔の発言", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			a := e.newPerson(t, "active")
			m := edxSend(t, e, a, e.pub, tok)
			srchMust2xx(t, e.leave(t, a), "やめる")
			return e.ownerP(), []int64{m.ID}
		}},
		{"S17 キックされた人の昔の発言（プライベートも）", func(t *testing.T, e memEnv, tok string) (memP, []int64) {
			a := e.newPerson(t, "active")
			m1 := edxSend(t, e, a, e.pub, tok+" パブリック")
			m2 := edxSend(t, e, a, e.priv, tok+" プライベート")
			srchMust2xx(t, e.kick(t, e.ownerP(), a.id), "キック")
			return e.ownerP(), []int64{m2.ID, m1.ID}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newMemEnv(t)
			tok := srchTok(t)
			viewer, want := tc.setup(t, e, tok)
			got := srchDo(t, e, viewer, srchQ(tok))
			srchWantIDs(t, tc.name, got, want...)
			// 言葉なしで、会話の絞り込みもない場合（人で絞る）は、読める会話の中だけ。
			if len(want) == 0 && len(got.Results) != 0 {
				t.Errorf("出てはいけないものが出ています: %v", got.ids())
			}
			srchCrossCheck(t, e, viewer, got)
		})
	}
}

// srchCrossCheck は、「読める会話」の決まりが、会話を開くとき・知らせを届ける相手・検索で同じかを突き合わせる
// （DB 設計書の「検索」・Q-218）。ワークスペースの全部の会話（削除されたものも）について、
//   - 会話を開ける（GET …/messages が 200）
//   - 部品の SQL（channel.ReadableSQL）が「読める」と言う（ワークスペースのメンバーであることも合わせて）
//   - 知らせを届ける相手（message の Readers）に、見る人が入っている
//
// の 3 つがそろうこと、検索の結果に出た会話は、どれも開ける会話であることを確かめる。
func srchCrossCheck(t *testing.T, e memEnv, viewer memP, got srchResp) {
	t.Helper()
	ctx := context.Background()
	rows, err := e.pool.Query(ctx, `SELECT id FROM conversations WHERE workspace_id = $1 ORDER BY id`, e.wid)
	if err != nil {
		t.Fatal(err)
	}
	convs, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		t.Fatal(err)
	}
	svc := message.NewService(e.pool)
	open := map[int64]bool{}
	for _, cid := range convs {
		rec := call(t, e.h, http.MethodGet, msgPath(e.wid, cid, ""), nil, viewer.c, nil)
		open[cid] = rec.Code == http.StatusOK
		var readable bool
		if err := e.pool.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM conversations c
			                  JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.status = 'active'
			                 WHERE c.id = $1 AND `+channel.ReadableSQL("c", "$2")+`)`,
			cid, viewer.id).Scan(&readable); err != nil {
			t.Fatal(err)
		}
		readers, err := svc.Readers(ctx, cid)
		if err != nil {
			t.Fatal(err)
		}
		reader := slices.Contains(readers, viewer.id)
		if open[cid] != readable || open[cid] != reader {
			t.Errorf("会話 %d：開ける = %v・部品の SQL = %v・知らせの相手 = %v（3 つがそろうはず）", cid, open[cid], readable, reader)
		}
	}
	for _, r := range got.Results {
		if !open[r.Conversation.ID] {
			t.Errorf("検索に、開けない会話 %d のメッセージ %d が出ています", r.Conversation.ID, r.Message.ID)
		}
	}
}

// S18：自分がキックされた・やめたワークスペース → 404、ない番号 → 404、ログインしていない → 401。
func TestSearchS18Access(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	edxSend(t, e, o, e.pub, tok)

	for _, state := range []string{"left", "kicked", "none", "other"} {
		p := e.newPerson(t, state)
		memWant(t, srchGetRec(t, e, p, srchQ(tok)), "状態 "+state, http.StatusNotFound, "not_found", srchMsgNotFound)
		memWant(t, srchGetRec(t, e, p, srchQuery("user", itoa(o.id))), "状態 "+state+"（言葉なし）", http.StatusNotFound, "not_found", srchMsgNotFound)
	}
	// 本当にやめた人・キックされた人（さっきまで読めた人）。
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	srchDo(t, e, a, srchQ(tok))
	srchDo(t, e, b, srchQ(tok))
	srchMust2xx(t, e.leave(t, a), "やめる")
	srchMust2xx(t, e.kick(t, o, b.id), "キック")
	memWant(t, srchGetRec(t, e, a, srchQ(tok)), "やめた人", http.StatusNotFound, "not_found", srchMsgNotFound)
	memWant(t, srchGetRec(t, e, b, srchQ(tok)), "キックされた人", http.StatusNotFound, "not_found", srchMsgNotFound)

	// ない番号。
	rec := call(t, e.h, http.MethodGet, "/api/workspaces/999999999/search?"+srchQ(tok), nil, o.c, nil)
	memWant(t, rec, "ない番号のワークスペース", http.StatusNotFound, "not_found", srchMsgNotFound)

	// ログインしていない：ほかの呼び出しと同じ文。
	ref := call(t, e.h, http.MethodGet, e.base()+"/members", nil, nil, nil)
	memWant(t, ref, "（比べる相手）ログインしていない", http.StatusUnauthorized, "unauthenticated", "")
	rec = call(t, e.h, http.MethodGet, srchPath(e, srchQ(tok)), nil, nil, nil)
	memWant(t, rec, "ログインしていない", http.StatusUnauthorized, "unauthenticated", decodeError(t, ref).Message)
}

// =====================================================================
// 絞り込み（S19〜S21・S44・S45・Q-216）
// =====================================================================

// srchSent は、送ったメッセージ 1 つ（オーナーから見えるか）。
type srchSent struct {
	id, conv, user int64
	visible        bool
}

type srchWorld struct {
	e          memEnv
	o, a, b    memP
	tok        string
	general    int64
	pub, priv  int64
	dmAO, dmAB int64
	sent       []srchSent
}

// srchBuildWorld は、人 3 人（オーナー O・A・B）と会話を作り、tok を含む発言を入れる。
//
//	general・pub：全員。priv：O と A（B は入っていない）。dmAO：A と O。dmAB：A と B（O は読めない）。
func srchBuildWorld(t *testing.T) *srchWorld {
	t.Helper()
	e := newMemEnv(t)
	w := &srchWorld{e: e, o: e.ownerP(), a: e.newPerson(t, "active"), tok: srchTok(t)}
	w.b = e.newPerson(t, "active")
	// B は priv から抜ける（O と A だけが入っている形にする）。
	e.wantNoContent(t, e.act(t, w.b.c, e.priv, "leave", nil), "B が priv から抜ける")
	w.general, w.pub, w.priv = e.cid, e.pub, e.priv
	w.dmAO = dmtMustStart(t, e, w.a, w.o.id)
	w.dmAB = dmtMustStart(t, e, w.a, w.b.id)
	say := func(p memP, conv int64, visibleToO bool, label string) {
		m := edxSend(t, e, p, conv, w.tok+" "+label)
		w.sent = append(w.sent, srchSent{id: m.ID, conv: conv, user: p.id, visible: visibleToO})
	}
	say(w.o, w.pub, true, "O の pub")
	say(w.a, w.pub, true, "A の pub")
	say(w.b, w.pub, true, "B の pub")
	say(w.a, w.priv, true, "A の priv")
	say(w.o, w.priv, true, "O の priv")
	say(w.a, w.dmAO, true, "A の DM（O と）")
	say(w.o, w.dmAO, true, "O の DM（A と）")
	say(w.a, w.dmAB, false, "A の DM（B と）")
	say(w.b, w.dmAB, false, "B の DM（A と）")
	say(w.a, w.general, true, "A の general")
	say(w.b, w.general, true, "B の general")
	return w
}

// want は、O から見える発言のうち、条件に合うものの番号（新しい順）。
func (w *srchWorld) want(conv, user int64) []int64 {
	var out []int64
	for i := len(w.sent) - 1; i >= 0; i-- {
		s := w.sent[i]
		if !s.visible || (conv != 0 && s.conv != conv) || (user != 0 && s.user != user) {
			continue
		}
		out = append(out, s.id)
	}
	return out
}

// S19・S20・S45・Q-216：会話で絞る（DM も）・人で絞る・両方・自分で絞る・言葉なしで絞り込みだけ。
func TestSearchFilters(t *testing.T) {
	w := srchBuildWorld(t)
	e, o := w.e, w.o
	cases := []struct {
		name       string
		conv, user int64
	}{
		{"S19 絞り込みなし（読める会話の全部）", 0, 0},
		{"S19 パブリックで絞る", w.pub, 0},
		{"S19 プライベートで絞る", w.priv, 0},
		{"S19 全員のチャンネルで絞る", w.general, 0},
		{"S19 DM で絞る", w.dmAO, 0},
		{"S20 人で絞る（A）", 0, w.a.id},
		{"S20 人で絞る（B。A との DM は読めないので出ない）", 0, w.b.id},
		{"S45 自分で絞る", 0, w.o.id},
		{"S20 会話と人（pub と A）", w.pub, w.a.id},
		{"S20 会話と人（priv と A）", w.priv, w.a.id},
		{"S20 会話と人（DM と A）", w.dmAO, w.a.id},
		{"S20 会話と人（DM と O）", w.dmAO, w.o.id},
		{"S20 会話と人（priv と B：発言がない）", w.priv, w.b.id},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var kv []string
			if tc.conv != 0 {
				kv = append(kv, "conversation", itoa(tc.conv))
			}
			if tc.user != 0 {
				kv = append(kv, "user", itoa(tc.user))
			}
			want := w.want(tc.conv, tc.user)
			// 言葉つき。
			srchWantIDs(t, "言葉つき", srchDo(t, e, o, srchQ(w.tok, kv...)), want...)
			// 言葉なし（Q-216）：絞り込みが 1 つ以上あるときは、その範囲の全部を新しい順に。
			if len(kv) > 0 {
				srchWantIDs(t, "言葉なし", srchDo(t, e, o, srchQuery(kv...)), want...)
				srchWantIDs(t, "言葉が空の囲みだけ", srchDo(t, e, o, srchQ(`""`, kv...)), want...)
			}
		})
	}
	// 言葉の一部だけ当たる発言を絞る：言葉が当たらなければ、絞り込みの中でも 0 件。
	srchWantIDs(t, "当たらない言葉", srchDo(t, e, o, srchQ("ありえない言葉xyz", "conversation", itoa(w.pub))))
}

// S19 の結果に、会話の中身（名前・種類）が合っていること。DM も。
func TestSearchFilterResultConversation(t *testing.T) {
	w := srchBuildWorld(t)
	got := srchDo(t, w.e, w.o, srchQ(w.tok, "conversation", itoa(w.dmAO)))
	if len(got.Results) != 2 {
		t.Fatalf("DM の結果 = %v", got.ids())
	}
	for _, h := range got.Results {
		if h.Conversation.ID != w.dmAO || h.Conversation.Kind != "dm" {
			t.Errorf("DM の結果の会話 = %+v", h.Conversation)
		}
	}
}

// S21・S51：絞り込みの会話が、ない・入っていないプライベート・削除された・ほかのワークスペース → 404「見つかりません」で、
// どれも全く同じ返事（ステータス・code・message・本文）。入っていないパブリックは絞れる。
func TestSearchS21S51ConversationNotFoundIsUniform(t *testing.T) {
	w := srchBuildWorld(t)
	e := w.e
	tok := w.tok
	// B：priv には入っていない。dmAO は A と O の DM。
	deleted := e.mustCreate(t, "gone3", false)
	edxSend(t, e, w.o, deleted.ID, tok+" 消える前")
	e.wantNoContent(t, e.act(t, e.c, deleted.ID, "delete", nil), "チャンネルの削除")
	other := e.fresh(t) // ほかのワークスペース（別のオーナー）。
	otherPrivate := other.priv

	targets := []struct {
		name string
		conv int64
	}{
		{"ない番号", 999999999},
		{"入っていないプライベート", w.priv},
		{"他人の DM", w.dmAO},
		{"削除されたチャンネル", deleted.ID},
		{"ほかのワークスペースのチャンネル", other.pub},
		{"ほかのワークスペースのプライベート", otherPrivate},
		{"ほかのワークスペースの全員のチャンネル", other.cid},
	}
	for _, withQ := range []bool{true, false} {
		var first *httptest.ResponseRecorder
		for i, tg := range targets {
			kv := []string{"conversation", itoa(tg.conv)}
			var query string
			if withQ {
				query = srchQ(tok, kv...)
			} else {
				query = srchQuery(kv...)
			}
			rec := srchGetRec(t, e, w.b, query)
			label := fmt.Sprintf("%s（言葉あり=%v）", tg.name, withQ)
			if !memWant(t, rec, label, http.StatusNotFound, "not_found", srchMsgNotFound) {
				continue
			}
			if i == 0 {
				first = rec
			} else if first != nil && rec.Body.String() != first.Body.String() {
				t.Errorf("%s: 中身が違う: %s / %s", label, rec.Body.String(), first.Body.String())
			}
		}
	}
	// 入っていないパブリックは絞れる（B は pub に入っていないので、入れたうえで抜けた形ではなく、最初から入っていない人 X を使う）。
	x := srchMember(t, e)
	got := srchDo(t, e, x, srchQ(tok, "conversation", itoa(w.pub)))
	srchWantIDs(t, "入っていないパブリックで絞る", got, w.want(w.pub, 0)...)
}

// S21：同じクエリの名前を 2 つ・番号の形が違う → 400（bad_request「送られた内容を読めません」）。
func TestSearchQueryShapeErrors(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	edxSend(t, e, o, e.pub, tok)
	cases := []struct{ name, query string }{
		{"q を 2 つ", srchQuery("q", tok, "q", tok)},
		{"conversation を 2 つ", srchQ(tok, "conversation", itoa(e.pub), "conversation", itoa(e.pub))},
		{"user を 2 つ", srchQ(tok, "user", itoa(o.id), "user", itoa(o.id))},
		{"cursor を 2 つ", srchQ(tok, "cursor", "abc", "cursor", "abc")},
		{"conversation が数でない", srchQ(tok, "conversation", "abc")},
		{"conversation が 0", srchQ(tok, "conversation", "0")},
		{"conversation が負", srchQ(tok, "conversation", "-1")},
		{"conversation が小数", srchQ(tok, "conversation", "1.5")},
		{"conversation が空", srchQ(tok, "conversation", "")},
		{"conversation が桁あふれ", srchQ(tok, "conversation", "99999999999999999999")},
		{"conversation の前後が空白", srchQ(tok, "conversation", " "+itoa(e.pub))},
		{"user が数でない", srchQ(tok, "user", "abc")},
		{"user が 0", srchQ(tok, "user", "0")},
		{"user が負", srchQ(tok, "user", "-5")},
		{"user が小数", srchQ(tok, "user", "2.0")},
		{"user が空", srchQ(tok, "user", "")},
		{"user が桁あふれ", srchQ(tok, "user", "99999999999999999999")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			memWant(t, srchGetRec(t, e, o, tc.query), tc.name, http.StatusBadRequest, "bad_request", srchMsgBadRequest)
		})
	}
}

// S44：一度もワークスペースにいなかった人で絞る → 0 件。やめた・キックされた人で絞る → その人の昔の発言が出る。
func TestSearchS44UserFilterGoneUsers(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	left, kicked := e.newPerson(t, "active"), e.newPerson(t, "active")
	ml := edxSend(t, e, left, e.pub, tok+" やめる人")
	mk := edxSend(t, e, kicked, e.pub, tok+" キックされる人")
	mkPriv := edxSend(t, e, kicked, e.priv, tok+" キックされる人のプライベート")
	srchMust2xx(t, e.leave(t, left), "やめる")
	srchMust2xx(t, e.kick(t, o, kicked.id), "キック")

	srchWantIDs(t, "やめた人（言葉つき）", srchDo(t, e, o, srchQ(tok, "user", itoa(left.id))), ml.ID)
	srchWantIDs(t, "やめた人（言葉なし）", srchDo(t, e, o, srchQuery("user", itoa(left.id))), ml.ID)
	srchWantIDs(t, "キックされた人", srchDo(t, e, o, srchQ(tok, "user", itoa(kicked.id))), mkPriv.ID, mk.ID)

	// 一度もこのワークスペースにいなかった人（ほかのワークスペースの人・どこにもいない人・ない番号）。
	never := e.newPerson(t, "other")
	none := e.newPerson(t, "none")
	for name, id := range map[string]int64{"ほかのワークスペースの人": never.id, "どこにもいない人": none.id, "ない番号": 999999999} {
		srchWantIDs(t, name+"（言葉つき）", srchDo(t, e, o, srchQ(tok, "user", itoa(id))))
		srchWantIDs(t, name+"（言葉なし）", srchDo(t, e, o, srchQuery("user", itoa(id))))
	}
}

// =====================================================================
// 並びと続き（S23〜S26・S46〜S48）
// =====================================================================

// S23：新しい順に 20 件。21 件以上なら has_more と cursor。cursor で続き。最後は has_more false・cursor 空。
func TestSearchS23Paging(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	ids := srchSendN(t, e, o, e.pub, tok, 45)
	rev := srchRev(ids)

	p1 := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "1 ページ目", p1, rev[0:20]...)
	if !p1.HasMore || p1.Cursor == "" {
		t.Fatalf("1 ページ目の has_more = %v・cursor = %q、true と空でない文字列のはず", p1.HasMore, p1.Cursor)
	}
	p2 := srchDo(t, e, o, srchQ(tok, "cursor", p1.Cursor))
	srchWantIDs(t, "2 ページ目", p2, rev[20:40]...)
	if !p2.HasMore || p2.Cursor == "" {
		t.Fatalf("2 ページ目の has_more = %v・cursor = %q", p2.HasMore, p2.Cursor)
	}
	p3 := srchDo(t, e, o, srchQ(tok, "cursor", p2.Cursor))
	srchWantIDs(t, "3 ページ目（最後）", p3, rev[40:45]...)
	if p3.HasMore || p3.Cursor != "" {
		t.Errorf("最後のページの has_more = %v・cursor = %q、false と空のはず", p3.HasMore, p3.Cursor)
	}
	// 言葉なし（人で絞る）の続きも同じ。
	q1 := srchDo(t, e, o, srchQuery("user", itoa(o.id)))
	srchWantIDs(t, "言葉なしの 1 ページ目", q1, rev[0:20]...)
	q2 := srchDo(t, e, o, srchQuery("user", itoa(o.id), "cursor", q1.Cursor))
	srchWantIDs(t, "言葉なしの 2 ページ目", q2, rev[20:40]...)
	// 絞り込みを変えて同じ cursor を使っても、読める会話の外は出ない（別の人の発言で絞ると、その人の分だけ）。
	other := e.newPerson(t, "active")
	srchWantIDs(t, "別の人で絞って同じ cursor", srchDo(t, e, o, srchQuery("user", itoa(other.id), "cursor", q1.Cursor)))
}

// S23：ちょうど 20 件なら続きなし、21 件なら続きあり（21 件目があるときだけ has_more）。
func TestSearchS23PageBoundary(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	ids := srchSendN(t, e, o, e.pub, tok, 20)
	got := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "ちょうど 20 件", got, srchRev(ids)...)
	if got.HasMore || got.Cursor != "" {
		t.Errorf("ちょうど 20 件の has_more = %v・cursor = %q、false と空のはず", got.HasMore, got.Cursor)
	}
	more := edxSend(t, e, o, e.pub, tok+" 21 個目")
	all := append(ids, more.ID)
	p1 := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "21 件の 1 ページ目", p1, srchRev(all)[0:20]...)
	if !p1.HasMore || p1.Cursor == "" {
		t.Fatalf("21 件の has_more = %v・cursor = %q", p1.HasMore, p1.Cursor)
	}
	p2 := srchDo(t, e, o, srchQ(tok, "cursor", p1.Cursor))
	srchWantIDs(t, "21 件の 2 ページ目", p2, srchRev(all)[20])
	if p2.HasMore || p2.Cursor != "" {
		t.Errorf("21 件の最後のページの has_more = %v・cursor = %q", p2.HasMore, p2.Cursor)
	}
}

// S24：続きを聞く前に新しい発言が来ても、続きに重なり・抜けがない。
func TestSearchS24NewMessagesDuringPaging(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	ids := srchSendN(t, e, o, e.pub, tok, 45)
	rev := srchRev(ids)
	p1 := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "1 ページ目", p1, rev[0:20]...)
	fresh := srchSendN(t, e, o, e.pub, tok, 3)
	p2 := srchDo(t, e, o, srchQ(tok, "cursor", p1.Cursor))
	srchWantIDs(t, "新しい発言のあとの 2 ページ目（重なり・抜けなし）", p2, rev[20:40]...)
	p3 := srchDo(t, e, o, srchQ(tok, "cursor", p2.Cursor))
	srchWantIDs(t, "3 ページ目", p3, rev[40:45]...)
	// 最初から読み直せば、新しい 3 件が先頭に出る。
	again := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "読み直し", again, append(srchRev(fresh), rev[0:17]...)...)
}

// S25：1 ページ目と続きの間に消されたものは、続きに出ない。
func TestSearchS25DeletedBetweenPages(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	ids := srchSendN(t, e, o, e.pub, tok, 45)
	p1 := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "1 ページ目", p1, srchRev(ids)[0:20]...)
	edxNoContent(t, edxDelete(t, e, o, e.pub, ids[24]), "削除 1")
	edxNoContent(t, edxDelete(t, e, o, e.pub, ids[23]), "削除 2")
	// 1 ページ目にあったものを消しても、続きは変わらない。
	edxNoContent(t, edxDelete(t, e, o, e.pub, ids[40]), "1 ページ目の削除")
	p2 := srchDo(t, e, o, srchQ(tok, "cursor", p1.Cursor))
	// 消された 2 件（ids[24]・ids[23]）は出ず、そのぶん古いほうから補われる。
	want := []int64{}
	for i := 22; i >= 3; i-- {
		want = append(want, ids[i])
	}
	srchWantIDs(t, "消されたあとの 2 ページ目", p2, want...)
}

// S48：間に編集で当たらなくなったものは、続きに出ない。
func TestSearchS48EditedBetweenPages(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	ids := srchSendN(t, e, o, e.pub, tok, 45)
	p1 := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "1 ページ目", p1, srchRev(ids)[0:20]...)
	edxOK(t, edxEditBase(t, e, o, e.pub, ids[24], "まったく別の文です", 0), true)
	p2 := srchDo(t, e, o, srchQ(tok, "cursor", p1.Cursor))
	want := []int64{}
	for i := 23; i >= 4; i-- {
		want = append(want, ids[i])
	}
	srchWantIDs(t, "編集のあとの 2 ページ目", p2, want...)
}

// S46：同じ created_at の行が並ぶとき → id の大きい順。続きで重なり・抜けなし。
func TestSearchS46SameCreatedAt(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	ids := srchSendN(t, e, o, e.pub, tok, 29)
	older, tied, newer := ids[0:2], ids[2:27], ids[27:29]
	set := func(at string, group []int64) {
		wsExec(t, e.chnEnv, `UPDATE messages SET created_at = $1::timestamptz WHERE id = ANY($2)`, at, group)
	}
	set("2028-01-01T00:00:00Z", older)
	set("2029-01-01T00:00:00Z", tied)
	set("2030-01-01T00:00:00Z", newer)

	// 新しい順：newer（id の大きい順）→ tied（id の大きい順）→ older（id の大きい順）。
	want := append(append(srchRev(newer), srchRev(tied)...), srchRev(older)...)
	p1 := srchDo(t, e, o, srchQ(tok))
	srchWantIDs(t, "1 ページ目（同じ時刻の途中で切れる）", p1, want[0:20]...)
	if !p1.HasMore {
		t.Fatalf("1 ページ目の has_more = false")
	}
	p2 := srchDo(t, e, o, srchQ(tok, "cursor", p1.Cursor))
	srchWantIDs(t, "2 ページ目", p2, want[20:29]...)
	if p2.HasMore || p2.Cursor != "" {
		t.Errorf("最後のページの has_more = %v・cursor = %q", p2.HasMore, p2.Cursor)
	}

	// 同じ時刻の行が、1 ページ（20 件）より多く並ぶ場合も、重なり・抜けなし。
	e2 := newMemEnv(t)
	o2 := e2.ownerP()
	tok2 := srchTok(t)
	ids2 := srchSendN(t, e2, o2, e2.pub, tok2, 45)
	wsExec(t, e2.chnEnv, `UPDATE messages SET created_at = '2029-01-01T00:00:00Z'::timestamptz WHERE id = ANY($1)`, ids2)
	rev := srchRev(ids2)
	var got []int64
	cursor := ""
	for page := 1; page <= 4; page++ {
		q := srchQ(tok2)
		if cursor != "" {
			q = srchQ(tok2, "cursor", cursor)
		}
		r := srchDo(t, e2, o2, q)
		got = append(got, r.ids()...)
		if !r.HasMore {
			break
		}
		cursor = r.Cursor
	}
	if fmt.Sprint(got) != fmt.Sprint(rev) {
		t.Errorf("45 件が同じ時刻のときの全ページ = %v、ほしいのは %v", got, rev)
	}
}

// S47：cursor の形が壊れている → 400。
func TestSearchS47BadCursor(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	srchSendN(t, e, o, e.pub, tok, 3)
	// 形の壊れた印・同じ数の別の書き方（会話の読み方の番号と同じく、ふつうの書き方だけを受け付ける）は 400。
	bad := []string{"abc", "!!!!", "あいう", "0", "-1", "{}", "null", strings.Repeat("A", 5000), "AAAA.AAAA", "a b",
		"", "+1_1", "1_+1", "01_1", "1_01", "-0_1", "1_", "_1", "-1_1", "1_0", "1_-1", "1_1_1", "9223372036854775808_1"}
	for _, c := range bad {
		t.Run("「"+c[:min(len(c), 12)]+"」", func(t *testing.T) {
			memWant(t, srchGetRec(t, e, o, srchQ(tok, "cursor", c)), "壊れた cursor", http.StatusBadRequest, "bad_request", srchMsgBadRequest)
		})
	}
	// 形の合う印は、書き換えられていても通る（その位置より前を読むだけ。F-19「続き」）。
	for _, c := range []string{"0_1", "9223372036854775807_9223372036854775807"} {
		if rec := srchGetRec(t, e, o, srchQ(tok, "cursor", c)); rec.Code != http.StatusOK {
			t.Errorf("形の合う cursor %q = %d（%s）、200 のはず", c, rec.Code, rec.Body.String())
		}
	}
	// cursor だけで q・絞り込みがない場合も、壊れた印は、印の形で断る（400 bad_request）。
	memWant(t, srchGetRec(t, e, o, srchQuery("cursor", "abc")), "言葉も絞り込みもなく cursor が壊れている", http.StatusBadRequest, "bad_request", srchMsgBadRequest)
}

// S26：0 件 → 空の一覧（results は null でなく []）。
func TestSearchS26Empty(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	rec := srchGetRec(t, e, o, srchQ("だれも書いていない言葉"+srchTok(t)))
	got := srchDecode(t, rec)
	if !strings.Contains(rec.Body.String(), `"results":[]`) {
		t.Errorf("0 件の中身 = %s、\"results\":[] のはず", rec.Body.String())
	}
	if len(got.Results) != 0 || got.HasMore || got.Cursor != "" {
		t.Errorf("0 件の返事 = %+v", got)
	}
	// 言葉なしで、メッセージのない会話を絞った場合も同じ。
	rec = srchGetRec(t, e, o, srchQuery("conversation", itoa(e.priv)))
	srchDecode(t, rec)
	if !strings.Contains(rec.Body.String(), `"results":[]`) {
		t.Errorf("0 件（言葉なし）の中身 = %s", rec.Body.String())
	}
}

// =====================================================================
// 重さと守り（S49）
// =====================================================================

// srchPause は、検索・読み直しのテスト用の口（Options.searchPauseForTest）に付ける見張り。
// 打ち切りの場面を、DB を決まった時間だけ待たせる形ではなく、出来事で作る（要件定義書の Q-275・Q-277）。
//   - holdAt：この段で、時間の枠（ctx）が終わるまで止める（0 なら止めない）。
//   - passAfterHold：止めたあと、打ち切りを返さずに先へ進める（そのあとの SQL が、時間の枠の ctx を受け取って
//     打ち切られるかを見るため。外の ctx を渡すまちがった作りなら、SQL は通ってしまう）。
//   - onStep：段の手前で呼ぶ（呼び出し元を取り消す、など）。
//   - tickAfter：この段で、時計が進むまで待つ（Windows は時計の刻みが粗く、段ごとに枠を作り直すまちがいでも
//     2 つの段の枠の終わりが同じ時刻に見えることがあるため。時計が進むのを見るだけで、合否には使わない）。
//   - expireAt：この段で、試しの枠（testwait.NewWindow。srchWindowOpts で付ける）を切る（0 なら切らない）。本物の時間が
//     過ぎるのを待たないので、遅い PC でも、この段より前の文は枠の中で成功する（Q-550・L-72）。枠が試しの枠でなければ、
//     打ち切りではない失敗を返す（口の付け忘れを、本物の時間を待って黙って通さない）。
//   - 段ごとの時間の枠の終わり（deadlines）と、呼ばれた段（steps）を記録する。
type srchPause struct {
	holdAt        int
	expireAt      int
	passAfterHold bool
	tickAfter     int
	onStep        func(step int)

	mu        sync.Mutex
	steps     []int
	deadlines map[int]time.Time
	// testWindow は、どれかの段の ctx が試しの枠（testwait.Window）だったか（口なしの本番の形を確かめるため）。
	testWindow bool
	// slowBeforeStep1 は、遅い PC のまねで、段 1 より前に遅らせた文の数（呼び出しごと）。
	slowBeforeStep1 []int64
}

// wantRealWindow は、枠が本物の枠（試しの枠ではない）だったことを確かめる（口がない本番の形。Q-550 の I4）。
func (p *srchPause) wantRealWindow(t *testing.T, label string) {
	t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.testWindow {
		t.Errorf("%s: 枠の作り方の口を付けていないのに、試しの枠で動いています", label)
	}
}

func (p *srchPause) pause(ctx context.Context, step int) error {
	p.mu.Lock()
	p.steps = append(p.steps, step)
	if _, ok := ctx.(*testwait.Window); ok {
		p.testWindow = true
	}
	// 遅い PC のまね：段 1 に来るまでに遅らせた文の数を、呼び出しごとに記録する。
	if n, ok := ctx.Value(srchSlowKey{}).(*atomic.Int64); ok && step == 1 {
		p.slowBeforeStep1 = append(p.slowBeforeStep1, n.Load())
	}
	if dl, ok := ctx.Deadline(); ok {
		if p.deadlines == nil {
			p.deadlines = map[int]time.Time{}
		}
		p.deadlines[step] = dl
	}
	p.mu.Unlock()
	if p.onStep != nil {
		p.onStep(step)
	}
	if step == p.tickAfter {
		start := time.Now()
		giveUp := testwait.After()
		for !time.Now().After(start) {
			select {
			case <-giveUp:
				return errors.New("時計が進みません")
			default:
			}
			time.Sleep(time.Millisecond) // 時計を進める（眠りは短くならないので、必ず進む。合否には使わない）
		}
	}
	if step == p.expireAt {
		if err := testwait.ExpireWindow(ctx); err != nil {
			return err
		}
	}
	if step == p.holdAt {
		select {
		case <-ctx.Done():
			if p.passAfterHold {
				return nil
			}
			return ctx.Err()
		case <-testwait.After(): // 見切り（合否ではない）
			return errors.New("時間の枠が見切りまでに終わりません")
		}
	}
	return nil
}

// srchWindowOpts は、検索・読み直しを試しの枠（testwait.NewWindow）で動かす設定（Q-550）。
// 枠の長さは見切りにする（本物の時間では切れない。切るのは口の expireAt）。
func srchWindowOpts(pause func(ctx context.Context, step int) error) Options {
	return Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: pause, searchWindowForTest: testwait.NewWindow}
}

// stepsSeen は、呼ばれた段を返す。
func (p *srchPause) stepsSeen() []int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]int(nil), p.steps...)
}

// wantOneWindow は、3 つの段が同じ 1 つの時間の枠の中で動いた（枠の終わりが同じ）ことを確かめる（Q-221）。
func (p *srchPause) wantOneWindow(t *testing.T, label string) {
	t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	d1, ok1 := p.deadlines[1]
	d2, ok2 := p.deadlines[2]
	d3, ok3 := p.deadlines[3]
	if !ok1 || !ok2 || !ok3 {
		t.Fatalf("%s: 3 つの段の時間の枠を見られません（段 1：%v、段 2：%v、段 3：%v、呼ばれた段：%v）", label, ok1, ok2, ok3, p.steps)
	}
	if !d1.Equal(d2) || !d1.Equal(d3) {
		t.Errorf("%s: 段ごとに時間の枠が違います（段 1 の終わり %v、段 2 の終わり %v、段 3 の終わり %v）。打ち切りは 1 回の全体で数えるはず", label, d1, d2, d3)
	}
}

// S49：打ち切り → 503 search_timeout と決まりの文。ふつうの検索は、打ち切りの設定が長ければ通る。
// 打ち切りは、探す SQL の前で試しの枠を切って作る（本物の時間を待たないので、どれだけ遅い PC でも、その前の文は成功する。Q-550）。
func TestSearchS49Timeout(t *testing.T) {
	hold := &srchPause{holdAt: 1, expireAt: 1}
	e := memEnv{chnEnv: chnEnv{newRTEnv(t, srchWindowOpts(hold.pause))}}.fresh(t)
	o := e.ownerP()
	tok := srchTok(t)
	edxSend(t, e, o, e.pub, tok)

	for _, query := range []string{srchQ(tok), srchQ("a"), srchQuery("user", itoa(o.id)), srchQ(tok, "conversation", itoa(e.pub))} {
		rec := srchGetRec(t, e, o, query)
		memWant(t, rec, "打ち切り "+query, http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
	}
	// 打ち切りのあとも、ほかの呼び出しは動く（詰まらない）。
	if rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, o.c, nil); rec.Code != http.StatusOK {
		t.Errorf("打ち切りのあとの読む = %d", rec.Code)
	}
	// 打ち切りの設定が長ければ、3 つの段を通っても終わる（段が呼ばれたことも見る＝口の道を通った）。
	pass := &srchPause{}
	e2 := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: pass.pause})}}.fresh(t)
	m := edxSend(t, e2, e2.ownerP(), e2.pub, tok)
	srchWantIDs(t, "打ち切りの前に終わる検索", srchDo(t, e2, e2.ownerP(), srchQ(tok)), m.ID)
	if got := pass.stepsSeen(); len(got) != 3 {
		t.Errorf("呼ばれた段 = %v、ほしいのは [1 2 3]", got)
	}
}

// S49（段ごと）：打ち切りは、探す SQL の前（段 1）でも、添付などを読む前（段 2）でも、確定の前（段 3）でも、503・search_timeout になる。
// 「段は通す」形では、口は打ち切りを返さずに先へ進めるので、そのあとの SQL が時間の枠の ctx で打ち切られるかを見る
// （外の ctx で SQL を動かすまちがいなら、SQL が通って 200 になる。コードを読むだけでなく、テストで確かめる）。
func TestSearchS49TimeoutEachStep(t *testing.T) {
	for _, step := range []int{1, 2, 3} {
		for _, pass := range []bool{false, true} {
			name := fmt.Sprintf("段 %d・口が打ち切りを返す", step)
			if pass {
				name = fmt.Sprintf("段 %d・口は通し SQL が打ち切られる", step)
			}
			t.Run(name, func(t *testing.T) {
				hold := &srchPause{holdAt: step, expireAt: step, passAfterHold: pass}
				e := memEnv{chnEnv: chnEnv{newRTEnv(t, srchWindowOpts(hold.pause))}}.fresh(t)
				o := e.ownerP()
				tok := srchTok(t)
				edxSend(t, e, o, e.pub, tok)
				rec := srchGetRec(t, e, o, srchQ(tok))
				memWant(t, rec, name, http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
				if got := hold.stepsSeen(); len(got) == 0 || got[len(got)-1] != step {
					t.Errorf("呼ばれた段 = %v、ほしいのは段 %d で止まる", got, step)
				}
			})
		}
	}
}

// srchSlowKey は、遅い PC のまねをする検索の枠の印（枠の ctx の値に入れる。ほかの呼び出し・前準備の SQL は遅らせない）。
// 値は、その枠の中で遅らせた文の数（遅らせたことを、テストの中で確かめるため。L-72 の再レビュー）。
type srchSlowKey struct{}

// srchSlowTracer は、印のある枠の中の文を、送る前に srchSlowStep だけ遅らせる pgx の QueryTracer（遅い PC のまね）。
type srchSlowTracer struct{}

func (srchSlowTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	if n, ok := ctx.Value(srchSlowKey{}).(*atomic.Int64); ok {
		n.Add(1)
		srchSlowStep()
	}
	return ctx
}

func (srchSlowTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// srchSlowStep は、遅い PC のまねの 1 文ぶんの遅れ。長さは合否に使わない（遅らせても同じ結果になることを見る）。
// 前の作り（枠を 100 ミリ秒に縮める）なら、段 1 より前の文（まとまりを始める・メンバーの確かめ・絞り込みの会話の確かめ。
// 検索は 3 文、読み直しは 2 文）だけで枠をこえる長さにしてある。
func srchSlowStep() { time.Sleep(60 * time.Millisecond) }

// srchSlowWindow は、遅い PC のまねの印（遅らせた文の数）を付けた試しの枠を作る（枠の作り方の口に渡す）。
func srchSlowWindow(parent context.Context, d time.Duration) (context.Context, context.CancelFunc) {
	return testwait.NewWindow(context.WithValue(parent, srchSlowKey{}, new(atomic.Int64)), d)
}

// S49・R09（遅い PC。Q-550 の I1・DB 設計書 5.1「検索の枠のテストの作り方」の G）：枠の中の文を全部遅らせても、
// 段 1 より前の文は成功し、ねらった段まで届いて 503・search_timeout になる（合否は PC の速さで変わらない）。
func TestSearchTimeoutSlowMachine(t *testing.T) {
	for _, step := range []int{1, 2, 3} {
		t.Run(fmt.Sprintf("段 %d", step), func(t *testing.T) {
			hold := &srchPause{holdAt: step, expireAt: step}
			opts := srchWindowOpts(hold.pause)
			opts.searchWindowForTest = srchSlowWindow
			e := memEnv{chnEnv: chnEnv{newRTEnvWith(t, testServerConfig{opts: opts, tracer: srchSlowTracer{}})}}.fresh(t)
			o := e.ownerP()
			tok := srchTok(t)
			m := edxSend(t, e, o, e.pub, tok)
			memWant(t, srchGetRec(t, e, o, srchQ(tok, "conversation", itoa(e.pub))), "検索（遅い PC・絞り込みあり）", http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
			memWant(t, srfGet(t, e, o, srfIDs(m.ID)), "読み直し（遅い PC）", http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
			// ねらった段まで届いた（段の手前で、本物の時間で切れていない）。
			got := hold.stepsSeen()
			want := 2 * step
			if len(got) != want || got[step-1] != step || got[len(got)-1] != step {
				t.Errorf("呼ばれた段 = %v、ほしいのは 2 回とも段 %d まで", got, step)
			}
			// 本当に遅らせた（印が枠に届き、遅らせる道具が付いている）。段 1 より前の文は、検索（絞り込みあり）が
			// まとまりを始める・メンバーの確かめ・会話の確かめの 3 文、読み直しがまとまりを始める・メンバーの確かめの 2 文。
			hold.mu.Lock()
			slow := slices.Clone(hold.slowBeforeStep1)
			hold.mu.Unlock()
			if !slices.Equal(slow, []int64{3, 2}) {
				t.Errorf("段 1 より前に遅らせた文の数 = %v、ほしいのは [3 2]（検索・読み直し）", slow)
			}
		})
	}
}

// S49・R09（0 件の段 2）：結果が 0 件だと、添付などを読む文は出ない（attachDetails は 0 件なら DB へ行かない）。
// 段 2 で枠を切り、口は通しても、そのあとの確定が枠の ctx で打ち切られ、503・search_timeout になる（0 件で 200 を返さない）。
func TestSearchTimeoutStep2NoHits(t *testing.T) {
	hold := &srchPause{holdAt: 2, expireAt: 2, passAfterHold: true}
	e := memEnv{chnEnv: chnEnv{newRTEnv(t, srchWindowOpts(hold.pause))}}.fresh(t)
	o := e.ownerP()
	memWant(t, srchGetRec(t, e, o, srchQ(srchTok(t))), "検索（0 件）", http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
	memWant(t, srfGet(t, e, o, srfIDs(99999999)), "読み直し（0 件）", http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
	if got := hold.stepsSeen(); len(got) != 6 {
		t.Errorf("呼ばれた段 = %v、ほしいのは 2 回とも 1・2・3", got)
	}
}

// 道具の確かめ（Q-550 の I8）：試しの枠を付け忘れたまま段で切ろうとしたら、黙って本物の時間を待たず、打ち切りでない失敗（500）になる
// （503 search_timeout にならない。打ち切りのテストが、口の付け忘れのまま通らないこと）。
func TestSearchExpireNeedsTestWindow(t *testing.T) {
	p := &srchPause{holdAt: 1, expireAt: 1}
	e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: p.pause})}}.fresh(t)
	o := e.ownerP()
	tok := srchTok(t)
	edxSend(t, e, o, e.pub, tok)
	if rec := srchGetRec(t, e, o, srchQ(tok)); rec.Code != http.StatusInternalServerError {
		t.Errorf("試しの枠なしで切ろうとした検索 = %d（%s）、ほしいのは 500", rec.Code, rec.Body.String())
	}
	if rec := srfGet(t, e, o, srfIDs(1)); rec.Code != http.StatusInternalServerError {
		t.Errorf("試しの枠なしで切ろうとした読み直し = %d（%s）、ほしいのは 500", rec.Code, rec.Body.String())
	}
}

// S49（全体の時間。Q-221）：打ち切りは、1 文ごとではなく検索 1 回の全体で数える。
// 時間で確かめない：3 つの段（探す SQL の前・添付などを読む前・確定の前）が、同じ 1 つの時間の枠（枠の終わりが同じ）で動くことを見る。
// 段 1 で時計が進むのを待つので、段ごとに枠を作り直す作りなら、枠の終わりは必ずずれる。
func TestSearchS49WholeTimeout(t *testing.T) {
	p := &srchPause{tickAfter: 1}
	e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: p.pause})}}.fresh(t)
	o := e.ownerP()
	tok := srchTok(t)
	edxSend(t, e, o, e.pub, tok)
	srchDo(t, e, o, srchQ(tok))
	p.wantOneWindow(t, "検索")
	p.wantRealWindow(t, "検索")
}

// srchCaller は、テストが好きなときに終わらせられる呼び出し元の ctx。
// 終わったときの理由（Err）を決めて作る：取り消し（Canceled）か、期限切れ（DeadlineExceeded）か。
// 期限切れは、本物の期限（WithDeadline）だと時計しだいで切れる時が決まらないので、この形で作る（要件定義書の Q-278）。
// 呼び出し元の期限切れを作るのは、時間の枠（子）の Err も DeadlineExceeded になり、「枠が切れた」と見分けがつかない
// ので、製品が呼び出し元の様子（ctx.Err()）も見ているかを確かめられるため（取り消しだけでは、それを見なくても通る）。
type srchCaller struct {
	context.Context
	done chan struct{}
	once sync.Once
	why  error
}

func newSrchCaller(why error) *srchCaller {
	return &srchCaller{Context: context.Background(), done: make(chan struct{}), why: why}
}

func (c *srchCaller) Done() <-chan struct{} { return c.done }

func (c *srchCaller) Err() error {
	select {
	case <-c.done:
		return c.why
	default:
		return nil
	}
}

// end は、呼び出し元を終わらせる（何回呼んでもよい）。
func (c *srchCaller) end() { c.once.Do(func() { close(c.done) }) }

// srchCallerEnds は、やめた人の場面の 2 通り（取り消し・期限切れ）。
var srchCallerEnds = []struct {
	name string
	why  error
}{
	{"取り消し", context.Canceled},
	{"呼び出し元の期限切れ", context.DeadlineExceeded},
}

// S49（やめた人）：呼び出し元が先にやめたときは、「時間がかかりすぎました」（503・search_timeout）を返さない。
// 探す SQL の前で呼び出し元を終わらせ、そのまま止める（時間で切れる ctx だと、遅い PC では検索の前に切れて場面にならない）。
// 終わり方は、取り消しと、呼び出し元の期限切れの 2 通り（Q-278）。終わらせる所は、段 1（探す SQL の前）と
// 段 2（添付などを読む前）・段 3（確定の前）の 3 か所（どちらでも、やめた人に打ち切りを返さない）。
func TestSearchS49CanceledCaller(t *testing.T) {
	for _, end := range srchCallerEnds {
		for _, at := range []int{1, 2, 3} {
			t.Run(fmt.Sprintf("%s・段 %d", end.name, at), func(t *testing.T) {
				testSearchS49CanceledCallerAt(t, end.why, at)
			})
		}
	}
}

// testSearchS49CanceledCallerAt は、段 at の手前で呼び出し元を終わらせ（終わり方は why）、そのまま止める。
func testSearchS49CanceledCallerAt(t *testing.T, why error, at int) {
	caller := newSrchCaller(why)
	defer caller.end()
	p := &srchPause{holdAt: at, onStep: func(step int) {
		if step == at {
			caller.end()
		}
	}}
	e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: testwait.GiveUp, searchPauseForTest: p.pause})}}.fresh(t)
	o := e.ownerP()
	tok := srchTok(t)
	edxSend(t, e, o, e.pub, tok)
	req := httptest.NewRequest(http.MethodGet, "/api/workspaces/"+itoa(e.wid)+"/search?"+srchQ(tok), nil).WithContext(caller)
	req.AddCookie(o.c)
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code == http.StatusServiceUnavailable || strings.Contains(rec.Body.String(), "search_timeout") {
		t.Errorf("やめた人に打ち切りを返しています：%d %s", rec.Code, rec.Body.String())
	}
	// 機能定義書 2.5・DB 設計書 5.1 の D5（5 秒と去ったのが同時 → 499・Info）：やめた人には 499 を返す。
	if rec.Code != reqctx.StatusClientClosed {
		t.Errorf("やめた人への返事 = %d、ほしいのは %d", rec.Code, reqctx.StatusClientClosed)
	}
	if got := p.stepsSeen(); len(got) != at || got[len(got)-1] != at {
		t.Fatalf("呼ばれた段 = %v、ほしいのは段 %d で終わる（その段の手前で終わらせられていない）", got, at)
	}
	// ここからはふつうの検索（止めない・終わらせない）。呼び出しは 1 つずつ終わってから次を始めるので、書きかえてよい。
	p.holdAt, p.onStep = 0, nil
	// やめた呼び出しのあとも、同じサーバー・同じ DB のつなぎの集まりで、ふつうに探せる（取り消しが残らない）。
	for i := range 3 {
		got := srchDo(t, e, o, srchQ(tok))
		if len(got.Results) != 1 {
			t.Errorf("やめた呼び出しのあと %d 回目：結果 = %v", i+1, got.ids())
		}
	}
}

// =====================================================================
// 結果の中身（S27・S52）
// =====================================================================

// S27：conversation の id・kind・name・is_private。DM の name は相手の今の表示名で、is_private は false。
func TestSearchS27ConversationShape(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	a := e.newPerson(t, "active")
	setName := func(p memP, name string) {
		wsExec(t, e.chnEnv, `UPDATE users SET display_name = $1 WHERE id = $2`, name, p.id)
	}
	setName(o, "花子")
	setName(a, "次郎")
	tok := srchTok(t)
	mGeneral := edxSend(t, e, o, e.cid, tok+" general")
	mPub := edxSend(t, e, o, e.pub, tok+" pub")
	mPriv := edxSend(t, e, o, e.priv, tok+" priv")
	dm := dmtMustStart(t, e, o, a.id)
	mDM := edxSend(t, e, a, dm, tok+" dm")

	byMsg := func(r srchResp) map[int64]srchConvJSON {
		out := map[int64]srchConvJSON{}
		for _, h := range r.Results {
			out[h.Message.ID] = h.Conversation
		}
		return out
	}
	want := func(got map[int64]srchConvJSON, mid int64, conv srchConvJSON) {
		t.Helper()
		if g, ok := got[mid]; !ok {
			t.Errorf("メッセージ %d が結果にありません", mid)
		} else if g != conv {
			t.Errorf("メッセージ %d の会話 = %+v、ほしいのは %+v", mid, g, conv)
		}
	}
	got := byMsg(srchDo(t, e, o, srchQ(tok)))
	want(got, mGeneral.ID, srchConvJSON{ID: e.cid, Kind: "channel", Name: "general", IsPrivate: false})
	want(got, mPub.ID, srchConvJSON{ID: e.pub, Kind: "channel", Name: "pub", IsPrivate: false})
	want(got, mPriv.ID, srchConvJSON{ID: e.priv, Kind: "channel", Name: "priv", IsPrivate: true})
	want(got, mDM.ID, srchConvJSON{ID: dm, Kind: "dm", Name: "次郎", IsPrivate: false})
	// 相手から見た DM の名前は、オーナーの今の表示名。
	gotA := byMsg(srchDo(t, e, a, srchQ(tok)))
	want(gotA, mDM.ID, srchConvJSON{ID: dm, Kind: "dm", Name: "花子", IsPrivate: false})
	// 表示名を変えたら、新しい名前になる（今の表示名）。
	setName(a, "三郎")
	want(byMsg(srchDo(t, e, o, srchQ(tok))), mDM.ID, srchConvJSON{ID: dm, Kind: "dm", Name: "三郎", IsPrivate: false})
	// 相手がやめても、DM の名前は相手の今の表示名で出る。
	srchMust2xx(t, e.leave(t, a), "相手がやめる")
	want(byMsg(srchDo(t, e, o, srchQ(tok))), mDM.ID, srchConvJSON{ID: dm, Kind: "dm", Name: "三郎", IsPrivate: false})
}

// srchRawHits は、検索の返事の message を、キーの有無まで分かる形（map）で読む。
func srchRawHits(t *testing.T, rec *httptest.ResponseRecorder) []map[string]json.RawMessage {
	t.Helper()
	var r struct {
		Results []struct {
			Message map[string]json.RawMessage `json:"message"`
		} `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	out := make([]map[string]json.RawMessage, 0, len(r.Results))
	for _, h := range r.Results {
		out = append(out, h.Message)
	}
	return out
}

func srchCompact(raw json.RawMessage) string {
	var b bytes.Buffer
	if err := json.Compact(&b, raw); err != nil {
		return string(raw)
	}
	return b.String()
}

// S27・S52：message が、会話の一覧（GET .../messages）や、スレッドの一覧と同じ形。
// id・seq・user・body・edited_at・parent_id・mentions・mentions_channel・reactions・attachments が同じ。
func TestSearchS52MessageShapeMatchesList(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	a := e.newPerson(t, "active")
	tok := srchTok(t)
	login := mnLogin(t, e, a)

	plain := edxSend(t, e, o, e.pub, tok+" ふつう")
	edited := edxSend(t, e, o, e.pub, tok+" 直す前")
	edxOK(t, edxEditBase(t, e, o, e.pub, edited.ID, tok+" 直した（編集済み）", 0), true)
	mention := mnSend(t, e, o, e.pub, tok+" @"+login+" へ", []string{login}, false)
	channel := mnSend(t, e, o, e.pub, tok+" @channel へ", nil, true)
	reacted := edxSend(t, e, a, e.pub, tok+" リアクションつき")
	rxxOK(t, rxxAdd(t, e, o, e.pub, reacted.ID, rxxThumbs), true)
	rxxOK(t, rxxAdd(t, e, a, e.pub, reacted.ID, rxxThumbs), true)
	attached := edxSend(t, e, o, e.pub, tok+" 添付つき")
	srchAttach(t, e, e.pub, attached.ID, o.id, "photo.png")
	reply := thxMustReply(t, e, a, e.pub, plain.ID, tok+" 返信")
	replyMention := thxMustReply(t, e, o, e.pub, plain.ID, tok+" 返信 @"+login)
	_ = replyMention

	rec := srchGetRec(t, e, o, srchQ(tok))
	got := srchDecode(t, rec)
	raws := srchRawHits(t, rec)
	if len(got.Results) != 8 {
		t.Fatalf("結果 = %v、8 件のはず（本流 6・返信 2）", got.ids())
	}

	// 比べる相手：本流の一覧（返信は入らない）と、スレッドの一覧。
	listed := map[int64]map[string]json.RawMessage{}
	main := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, o.c, nil)
	thread := thxRead(t, e, o, e.pub, plain.ID, "")
	for _, rec := range []*httptest.ResponseRecorder{main, thread} {
		if rec.Code != http.StatusOK {
			t.Fatalf("会話の一覧のステータス = %d（%s）", rec.Code, rec.Body.String())
		}
		for _, m := range rawMessages(t, rec.Body.Bytes()) {
			var id int64
			if err := json.Unmarshal(m["id"], &id); err != nil {
				t.Fatal(err)
			}
			listed[id] = m
		}
	}
	checked := map[int64]bool{}
	for i, h := range got.Results {
		list, ok := listed[h.Message.ID]
		if !ok {
			continue // 本流にも、plain のスレッドにもない（返信 replyMention など）。形のキーだけ確かめる。
		}
		checked[h.Message.ID] = true
		// 比べるキーは、検索と会話の一覧の、どちらかにあるもの全部（Q-217「同じ形」を、キーを決め打ちせずに守る）。
		keySet := map[string]bool{}
		for k := range raws[i] {
			keySet[k] = true
		}
		for k := range list {
			keySet[k] = true
		}
		keys := make([]string, 0, len(keySet))
		for k := range keySet {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			sv, sok := raws[i][k]
			lv, lok := list[k]
			if !sok {
				t.Errorf("メッセージ %d: 検索の message に %q がありません", h.Message.ID, k)
				continue
			}
			if !lok {
				t.Errorf("メッセージ %d: 会話の一覧に %q がありません（検索にはある）", h.Message.ID, k)
				continue
			}
			if srchCompact(sv) != srchCompact(lv) {
				t.Errorf("メッセージ %d の %q が違う: 検索 = %s、一覧 = %s", h.Message.ID, k, srchCompact(sv), srchCompact(lv))
			}
		}
	}
	for _, m := range []int64{plain.ID, edited.ID, mention.ID, channel.ID, reacted.ID, attached.ID, reply.ID} {
		if !checked[m] {
			t.Errorf("メッセージ %d は、結果にも一覧にも出ているはず", m)
		}
	}
	// 返信は parent_id が親の番号、本流は null。編集済みは edited_at が入る。
	for _, h := range got.Results {
		switch h.Message.ID {
		case reply.ID:
			if h.Message.ParentID == nil || *h.Message.ParentID != plain.ID {
				t.Errorf("返信の parent_id = %v、ほしいのは %d", h.Message.ParentID, plain.ID)
			}
		case plain.ID, edited.ID:
			if h.Message.ParentID != nil {
				t.Errorf("本流の parent_id = %v、null のはず", h.Message.ParentID)
			}
		}
		if h.Message.ID == edited.ID && h.Message.EditedAt == nil {
			t.Errorf("編集済みの edited_at が null です")
		}
		if h.Message.ID == plain.ID && h.Message.EditedAt != nil {
			t.Errorf("編集していないメッセージの edited_at = %v、null のはず", *h.Message.EditedAt)
		}
	}
}

var _ = context.Background

// S15（言葉なし）：消したメッセージは本文が空になるので、言葉では当たらない。言葉なしで絞り込みだけ（Q-216）のときも、
// 消したメッセージ・返信が残っている消された親は出さない（F-19「出さないもの」）。
func TestSearchS15DeletedHiddenWithoutWords(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	conv := e.mustCreate(t, "kesu16", false).ID
	keep := edxSend(t, e, o, conv, "残すもの")
	gone := edxSend(t, e, o, conv, "消すもの")
	parent := edxSend(t, e, o, conv, "返信のある親")
	reply := thxMustReply(t, e, o, conv, parent.ID, "残る返信")
	edxNoContent(t, edxDelete(t, e, o, conv, gone.ID), "消す")
	edxNoContent(t, edxDelete(t, e, o, conv, parent.ID), "親を消す")
	srchWantIDs(t, "会話で絞る（言葉なし）", srchDo(t, e, o, srchQuery("conversation", itoa(conv))), reply.ID, keep.ID)
	srchWantIDs(t, "人と会話で絞る（言葉なし）", srchDo(t, e, o, srchQuery("conversation", itoa(conv), "user", itoa(o.id))), reply.ID, keep.ID)
}
