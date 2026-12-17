package reqctx

import (
	"net/http"
	"strings"
)

// 記録に書く道から、合言葉を伏せる（機能定義書の A-20「記録の中の合言葉」・Q-367）。
//
// 道の中の変わる値（server.go の呼び出しの {…}）は、全部ここに「伏せる」「伏せない（理由）」を書く。
// 一覧にない値を server.go に足すと、テスト（logpath_test.go）が落ちる。伏せ忘れを防ぐため。

// PathParam は、道の中の変わる値 1 つの決まり。
type PathParam struct {
	Mask   bool   // 記録で *** に伏せるか
	Reason string // なぜそう決めたか（空にしない）
}

// PathParams は、道の中の変わる値の名前ごとの決まり。
var PathParams = map[string]PathParam{
	"token":          {Mask: true, Reason: "招待リンクの合言葉。それだけでワークスペースに入れるので、記録を読める人に渡さない"},
	"uploadKey":      {Mask: false, Reason: "アップロードの合言葉だが、ログインした本人の呼び出しでしか効かない（ほかの人が知っても使えない）"},
	"uploadID":       {Mask: false, Reason: "保存前のアバターの番号。本人にしか効かない"},
	"userID":         {Mask: false, Reason: "人の番号。番号だけでは何もできない"},
	"id":             {Mask: false, Reason: "ワークスペースの番号。メンバーでなければ何もできない"},
	"conversationID": {Mask: false, Reason: "会話の番号。読める人でなければ何もできない"},
	"messageID":      {Mask: false, Reason: "メッセージの番号。読める人でなければ何もできない"},
	"attachmentID":   {Mask: false, Reason: "添付の番号。読める人でなければ開けない"},
	"inviteID":       {Mask: false, Reason: "招待リンクの番号（合言葉ではない）。オーナーでなければ何もできない"},
}

// maskedSegment は、伏せた値の代わりに書く文字。
const maskedSegment = "***"

// LogPath は、記録に書く道を返す。呼び出しの形（r.Pattern。行き先の表が入れる）を見て、
// 伏せる値の所を *** にする。
//
// 形が分からないとき（ほかのサイトからの呼び出しとして断った・行き先がない、など。行き先の表が形を入れない）は、
// どの値が合言葉か分からないので、安全な側に倒し、頭の段（/api/ で始まる道は「/api/〇〇」の 2 段、ほかの道は 1 段）より先の、
// 数字だけでない段を全部伏せる（画面の道 /invite/合言葉 がこのサーバーに届いたときも、合言葉を残さない）
// （数字だけで 19 けたまでの段は番号（int64 に入る長さ）で、合言葉ではない。調べるときの手がかりに残す。
// 招待の合言葉は 43 文字なので、たまたま数字だけになっても残らない）。
// 形と道の段の数が合わないとき（値の中に / が入っていた、など）も同じ。
func LogPath(r *http.Request) string {
	path := r.URL.Path
	pattern := patternPath(r.Pattern)
	if pattern == "" {
		return maskAfter(path, keepWithoutPattern(path))
	}
	pSegs := strings.Split(pattern, "/")
	segs := strings.Split(path, "/")
	if len(pSegs) != len(segs) {
		return maskAfter(path, keepWithoutPattern(path))
	}
	for i, p := range pSegs {
		if !strings.HasPrefix(p, "{") || !strings.HasSuffix(p, "}") {
			continue
		}
		name := strings.TrimSuffix(strings.TrimSuffix(strings.TrimPrefix(p, "{"), "}"), "...")
		rule, ok := PathParams[name]
		// 一覧にない値は伏せる（テストが一覧への書き足しを求めるが、それまでの間も漏らさない）。
		if !ok || rule.Mask {
			segs[i] = maskedSegment
		}
	}
	return strings.Join(segs, "/")
}

// patternPath は、呼び出しの形（「GET /api/invites/{token}」）から、道の部分だけを返す。
func patternPath(pattern string) string {
	if pattern == "" {
		return ""
	}
	if i := strings.Index(pattern, " "); i >= 0 {
		pattern = strings.TrimSpace(pattern[i+1:])
	}
	// 「example.com/path」のような、場所の名前つきの形は使っていない。念のため、最初の / から読む。
	i := strings.Index(pattern, "/")
	if i < 0 {
		return ""
	}
	return pattern[i:]
}

// maskAfter は、道の頭から keep 段（空の先頭をのぞく）を残し、その先の、数字だけでない段を *** にする。
func maskAfter(path string, keep int) string {
	segs := strings.Split(path, "/")
	// segs[0] は先頭の / の前の空の文字。
	for i := keep + 1; i < len(segs); i++ {
		if segs[i] != "" && !looksLikeID(segs[i]) {
			segs[i] = maskedSegment
		}
	}
	return strings.Join(segs, "/")
}

// looksLikeID は、番号の形（数字だけで 19 けたまで）か。
func looksLikeID(s string) bool {
	if len(s) > 19 {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// keepWithoutPattern は、形が分からない道で、伏せずに残す頭の段の数（/api/〇〇 は 2 段、ほかは 1 段）。
func keepWithoutPattern(path string) int {
	if strings.HasPrefix(path, "/api/") {
		return 2
	}
	return 1
}
