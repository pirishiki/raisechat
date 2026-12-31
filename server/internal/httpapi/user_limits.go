package httpapi

import (
	"fmt"
	"io"
	"math"
	"net/http"
	"time"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/userlimit"
)

// ログインした人ごとの、操作の回数の上限（機能定義書の「2.6 操作の回数と、同時に進める数の上限」。L-06・L-07・L-10・L-12・L-35・L-37）。
//
// 数える所は、人の確かめの出口（requireUser）と、ログインなしでも呼べる招待リンクの確かめ（preview）の 2 つだけ。
// 受け口ごとには書かない：書くと、受け口を足したときに書き忘れる道ができる。
// 何かを変える受け口は、下の 2 つの表のどちらかに必ず入れる（TestUserLimitTablesCoverRoutes が確かめる）。

// codeRateLimited は、返事に入れるエラーの種類（操作が多すぎる）。
const codeRateLimited = "rate_limited"

// 数える操作の種類。
const (
	limitSend         = "send"          // 送信・返信
	limitChange       = "change"        // 編集・削除・リアクション
	limitNewWorkspace = "new_workspace" // ワークスペースを作る
	limitNewInvite    = "new_invite"    // 招待リンクを作る
	limitUseInvite    = "use_invite"    // 招待リンクを確かめる・参加する
	limitAttachment   = "attachment"    // 添付のアップロード
	limitUploadCancel = "upload_cancel" // アップロードの取り消し
	limitProfile      = "profile"       // プロフィールの保存
	limitSettle       = "settle"        // 返事の来なかったプロフィールの保存を確かめる
	limitAvatar       = "avatar"        // アバターのアップロード
	limitMembership   = "membership"    // チャンネルとメンバーの操作
)

// userLimitRules は、種類ごとの上限（数は、ユーザーが 2026-12-28 に決めた）。
var userLimitRules = map[string]userlimit.Rule{
	limitSend:         {Limit: 60, Period: time.Minute},
	limitChange:       {Limit: 120, Period: time.Minute},
	limitNewWorkspace: {Limit: 10, Period: time.Hour},
	limitNewInvite:    {Limit: 30, Period: time.Hour},
	limitUseInvite:    {Limit: 30, Period: time.Minute},
	limitAttachment:   {Limit: 200, Period: time.Hour},
	limitUploadCancel: {Limit: 60, Period: time.Minute},
	limitProfile:      {Limit: 60, Period: time.Hour},
	limitSettle:       {Limit: 30, Period: time.Minute}, // 保存とは別（保存を使い切った人も、結果を確かめられるように。Q-1002）
	limitAvatar:       {Limit: 30, Period: time.Hour},
	limitMembership:   {Limit: 60, Period: time.Minute},
}

// countedRoutes は、数える受け口と、その種類。名前は server.go に登録した形（r.Pattern）。
var countedRoutes = map[string]string{
	"POST /api/workspaces/{id}/conversations/{conversationID}/messages":                              limitSend,
	"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/edit":             limitChange,
	"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/delete":           limitChange,
	"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/reactions/add":    limitChange,
	"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/reactions/remove": limitChange,
	"POST /api/workspaces":                                                 limitNewWorkspace,
	"POST /api/workspaces/{id}/invites":                                    limitNewInvite,
	"GET /api/invites/{token}":                                             limitUseInvite,
	"POST /api/invites/{token}/join":                                       limitUseInvite,
	"POST /api/workspaces/{id}/conversations/{conversationID}/attachments": limitAttachment,
	"POST /api/attachment-uploads/{uploadKey}/cancel":                      limitUploadCancel,
	"POST /api/me/profile":                                                 limitProfile,
	"POST /api/me/profile/settle":                                          limitSettle,
	"POST /api/me/avatar-uploads":                                          limitAvatar,
	"POST /api/workspaces/{id}/channels":                                   limitMembership,
	"POST /api/workspaces/{id}/conversations/{conversationID}/delete":      limitMembership,
	"POST /api/workspaces/{id}/conversations/{conversationID}/join":        limitMembership,
	"POST /api/workspaces/{id}/conversations/{conversationID}/leave":       limitMembership,
	"POST /api/workspaces/{id}/conversations/{conversationID}/members":     limitMembership,
	"POST /api/workspaces/{id}/dms":                                        limitMembership,
	"POST /api/workspaces/{id}/members/{userID}/kick":                      limitMembership,
	"POST /api/workspaces/{id}/leave":                                      limitMembership,
	"POST /api/workspaces/{id}/owner":                                      limitMembership,
}

// uncountedRoutes は、何かを変えるのに数えない受け口と、その理由。
var uncountedRoutes = map[string]string{
	"POST /api/signup": "人が分かる前（接続元ごとの制限で決める）",
	"POST /api/login":  "人が分かる前（間違えた回数は、別に Redis で数える）",
	"POST /api/logout": "ログアウトは断らない",
	"POST /api/workspaces/{id}/conversations/{conversationID}/read": "番号を 1 つ進めるだけ。断ると未読の印がまちがったまま残る",
	"POST /api/attachments/{attachmentID}/delete":                   "消すだけ。消せる数は、アップロードの上限で決まる",
	"POST /api/me/avatar-uploads/{uploadID}/delete":                 "消すだけ。消せる数は、アップロードの上限で決まる",
	"POST /api/workspaces/{id}/invites/{inviteID}/revoke":           "消すだけ。消せる数は、作る上限で決まる",
}

// drainLimits は、断る前に読み捨てる本文の上限。書いていない種類は drainDefault。
var drainLimits = map[string]int64{
	limitAttachment: media.MaxVideoBytes + 1,
	limitAvatar:     media.MaxAvatarBytes + 1,
}

const drainDefault = 1 << 20

// takeTurn は、この呼び出しを 1 回と数える。上限をこえていたら、返事（429）を書いて false を返す。
// 数えるのは結果より前なので、そのあとの断り・失敗も 1 回になる（失敗を続ける人も止めるため）。
func (a *authHandlers) takeTurn(w http.ResponseWriter, r *http.Request, user auth.User) bool {
	kind, counted := countedRoutes[r.Pattern]
	if !counted || a.limits == nil {
		return true
	}
	wait, ok := a.limits.Take(user.ID, kind)
	if ok {
		return true
	}
	drainBody(r, kind)
	// 秒は切り上げる。切り捨てると、書いたとおりに待った人が、また断られる。
	seconds := int(math.Ceil(wait.Seconds()))
	writeError(w, http.StatusTooManyRequests, errorResponse{
		Code: codeRateLimited, Message: rateLimitedMessage(seconds), RetryAfterSeconds: seconds,
	})
	return false
}

// drainBody は、断る前に、送られてくる残りの本文を読み捨てる（Q-195 と同じ）。読み切らずに返すと、ブラウザが返事を受け取れず
// 「通信の失敗」に見えることがある。受け口が付ける上限より前に断るので、ここで上限を付ける（終わりのない本文を読み続けない）。
// 上限まで読んでもまだ多く残っていれば、読み残しの始末（limitBodyWait）が、読まずにつなぎを切る。
func drainBody(r *http.Request, kind string) {
	limit, ok := drainLimits[kind]
	if !ok {
		limit = drainDefault
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, limit))
}

// rateLimitedMessage は、画面に出す文（機能定義書の 2.6）。待つ長さが 1 分をこえるときだけ、分で書く。
func rateLimitedMessage(seconds int) string {
	if seconds <= 60 {
		return "短い時間に操作が多すぎます。少し待ってから、もう一度試してください。"
	}
	return fmt.Sprintf("短い時間に操作が多すぎます。%d 分ほど待ってから、もう一度試してください。", (seconds+59)/60)
}
