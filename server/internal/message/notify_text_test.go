package message

import (
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/media"
)

// 添付だけのメッセージ（本文が空）の通知の本文が、空にならないこと（F-42「ブラウザの通知」・F-16）。
// DM の相手に画像だけを送ると DM の通知が出るが、本文の始めが空だと、見出しだけの通知になっていた。
func TestNotifyTextAttachmentOnly(t *testing.T) {
	img := Attachment{Kind: media.KindImage}
	vid := Attachment{Kind: media.KindVideo}
	cases := []struct {
		name string
		m    Message
		want string
	}{
		{"画像 1 つ", Message{Attachments: []Attachment{img}}, "（画像 1 件）"},
		{"画像 2 つ", Message{Attachments: []Attachment{img, img}}, "（画像 2 件）"},
		{"動画 1 つ", Message{Attachments: []Attachment{vid}}, "（動画 1 件）"},
		{"画像と動画（動画が先でも画像から書く）", Message{Attachments: []Attachment{vid, img, img}}, "（画像 2 件・動画 1 件）"},
		{"本文が空白だけ", Message{Body: " \n ", Attachments: []Attachment{img}}, "（画像 1 件）"},
		{"本文があれば本文", Message{Body: "見てください", Attachments: []Attachment{img}}, "見てください"},
		{"添付もなければ空のまま", Message{}, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := NotifyText(c.m); got != c.want {
				t.Fatalf("NotifyText = %q, want %q", got, c.want)
			}
		})
	}
}

// 長い本文は 100 文字で切り「…」を付ける。絵文字の途中では切らない（L-27。前からの不具合）。
func TestNotifyTextKeepsEmojiWhole(t *testing.T) {
	head := strings.Repeat("あ", 98)
	cases := []struct{ name, body, want string }{
		{"100 文字ちょうど", head + "いう", head + "いう"},
		{"101 文字", head + "いうえ", head + "いう…"},
		{"肌の色つきが境目をまたぐ", head + "い👍🏽", head + "い…"},
		{"家族の絵文字が境目をまたぐ", head + "👨‍👩‍👧‍👦", head + "…"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := NotifyText(Message{Body: c.body}); got != c.want {
				t.Errorf("NotifyText の終わり = %q、ほしいのは %q", got[len(head):], c.want[len(head):])
			}
		})
	}
}
