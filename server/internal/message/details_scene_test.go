package message

// メッセージを読む道（1 件・検索・読み直し・再送・会話の列）が、どれも同じ中身を返すか（DB 設計書の 5.8・L-90）。
// 表のマス（行/列）を、1 マス 1 本のテストにする。期待する中身は、テストの記録と DB の行から組み立てる（convShapeW.want。製品の読みは使わない）。

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// dsPaths は、メッセージを返す道（表の列）。
var dsPaths = []string{"取得", "編集", "同文", "版違", "付ける", "取消", "二度", "再送", "検索", "読直", "開く"}

// dsW は、送ったときの中身（再送に使う）も覚えている世界。
type dsW struct {
	*convShapeW
	sent map[int64]dsSent
}

type dsSent struct {
	author, parent int64
	body, key      string
	atts           []int64
}

func dsWorld(t *testing.T, e *convShapeEnv, dm bool) *dsW {
	t.Helper()
	w := &dsW{sent: map[int64]dsSent{}}
	own := *e // 自分だけの写し（svc を差しかえるテストが、ほかのテストに影響しないように）
	e = &own
	if dm {
		w.convShapeW = e.dmWorld(t)
	} else {
		w.convShapeW = e.channel(t)
	}
	return w
}

// put は、メッセージを送る（再送できるように覚える）。
func (w *dsW) put(author, parent int64, body string, atts ...Attachment) int64 {
	w.t.Helper()
	s := dsSent{author: author, parent: parent, body: body, key: tKey(), atts: atcIDs(atts)}
	got, err := w.svc.SendWithAttachments(context.Background(), author, w.wsID, w.conv, parent, body, s.key, s.atts, MentionInput{})
	if err != nil {
		w.t.Fatalf("送れません: %v", err)
	}
	w.sent[got.Message.ID] = s
	if len(atts) > 0 {
		w.extra(got.Message.ID).atts = slices.Clone(atts)
	}
	return got.Message.ID
}

// dsFind・dsAgain は、検索・検索の結果の読み直しに渡す値。時間の枠は、テストの間に切れない長さ。
func dsFind(conv int64) SearchInput {
	return SearchInput{ConversationID: conv, Timeout: testwait.GiveUp}
}
func dsAgain(ids ...int64) SearchRefreshInput {
	return SearchRefreshInput{IDs: ids, Timeout: testwait.GiveUp}
}

// dsPausedFind・dsPausedAgain は、段ごとに pause を呼ばせる形。
func dsPausedFind(pause func(context.Context, int) error, conv int64) SearchInput {
	in := dsFind(conv)
	in.PauseForTest = pause
	return in
}
func dsPausedAgain(pause func(context.Context, int) error, ids ...int64) SearchRefreshInput {
	in := dsAgain(ids...)
	in.PauseForTest = pause
	return in
}

var errDsAbsent = errors.New("出ない")

// through は、道 path で、見る人 v がメッセージ id を読む。何回か読む道は、最後の答えの前に、途中の答えも確かめる。
func (w *dsW) through(path string, v, id int64) (Message, error) {
	w.t.Helper()
	ctx := context.Background()
	mentionIn := func(body string) (string, MentionInput) {
		ex := w.ex[id]
		if ex == nil {
			return body, MentionInput{}
		}
		in := MentionInput{IDs: w.logins(ex.mention), Channel: ex.channel}
		for _, l := range in.IDs {
			body += " @" + l
		}
		if in.Channel {
			body += " @channel"
		}
		return body, in
	}
	has := func(emoji string, user int64) bool {
		ex := w.ex[id]
		return ex != nil && slices.ContainsFunc(ex.reacts, func(r convShapeReact) bool { return r.emoji == emoji && (user == 0 || r.user == user) })
	}
	// 見る人がまだ付けていない絵文字（もう 20 種類あるときは、その中から）。
	free := func() string {
		kinds := map[string]bool{}
		if ex := w.ex[id]; ex != nil {
			for _, r := range ex.reacts {
				kinds[r.emoji] = true
			}
		}
		for _, em := range convShapeEmojis(40) {
			if !has(em, v) && (len(kinds) < MaxReactionKinds || kinds[em]) {
				return em
			}
		}
		w.t.Fatal("付けられる絵文字がない")
		return ""
	}
	note := func(emoji string) {
		w.rank += 1_000_000 // 直接入れたリアクションより、必ず後
		w.extra(id).reacts = append(w.extra(id).reacts, convShapeReact{emoji, v, w.rank})
	}
	forget := func(emoji string) {
		ex := w.extra(id)
		ex.reacts = slices.DeleteFunc(ex.reacts, func(r convShapeReact) bool { return r.user == v && r.emoji == emoji })
	}
	version := int64(1)
	if v := w.ids(`SELECT change_seq FROM messages WHERE id = $1`, id); len(v) == 1 {
		version = v[0]
	}
	switch path {
	case "取得":
		return w.svc.Get(ctx, v, w.wsID, w.conv, id)
	case "編集":
		body, in := mentionIn("直した文 " + tKey())
		ed, err := w.svc.EditWith(ctx, v, w.wsID, w.conv, id, body, version, in)
		if err == nil && !ed.Changed {
			w.t.Error("編集なのに変わっていない")
		}
		if ex := w.ex[id]; err == nil && ex != nil { // 宛先は、今のメンバーだけに決め直される（Q-168）
			ex.mention = slices.DeleteFunc(ex.mention, func(u int64) bool { _, _, active := w.userName(u); return !active })
		}
		return ed.Message, err
	case "同文":
		var body string
		if err := w.pool.QueryRow(ctx, `SELECT COALESCE((SELECT body FROM messages WHERE id = $1 AND deleted_at IS NULL), '')`, id).Scan(&body); err != nil {
			return Message{}, err
		}
		if len(w.ids(`SELECT 1::bigint FROM messages WHERE id = $1 AND deleted_at IS NULL`, id)) == 0 {
			body = "消えた文"
		}
		_, in := mentionIn("")
		ed, err := w.svc.EditWith(ctx, v, w.wsID, w.conv, id, body, version, in)
		if err == nil && ed.Changed {
			w.t.Error("同じ文なのに変わった")
		}
		return ed.Message, err
	case "版違":
		_, err := w.svc.Edit(ctx, v, w.wsID, w.conv, id, "ありえない版で直す", version+1000)
		var c *EditConflictError
		if errors.As(err, &c) {
			return c.Current, nil
		}
		if err == nil {
			w.t.Error("版がちがうのに通った")
		}
		return Message{}, err
	case "付ける":
		em := free()
		r, err := w.svc.AddReaction(ctx, v, w.wsID, w.conv, id, em)
		if err == nil {
			note(em)
		}
		return r.Message, err
	case "取消":
		em := free()
		if _, err := w.svc.AddReaction(ctx, v, w.wsID, w.conv, id, em); err != nil {
			// 付けられない人は、取り消しも同じ理由で断る。
			_, err2 := w.svc.RemoveReaction(ctx, v, w.wsID, w.conv, id, em)
			if !errors.Is(err2, err) {
				w.t.Errorf("取り消しの断り方 %v、付けるほうは %v", err2, err)
			}
			return Message{}, err2
		}
		note(em)
		r, err := w.svc.RemoveReaction(ctx, v, w.wsID, w.conv, id, em)
		if err == nil {
			forget(em)
		}
		return r.Message, err
	case "二度":
		em := free()
		none, err := w.svc.RemoveReaction(ctx, v, w.wsID, w.conv, id, em) // 付いていないものを取り消す
		if err != nil {
			return Message{}, err
		}
		if none.Changed {
			w.t.Error("付いていないものを取り消して、変わった")
		}
		convShapeSame(w.t, "付いていないものを取り消す", []Message{none.Message}, w.want(v, id))
		if _, err := w.svc.AddReaction(ctx, v, w.wsID, w.conv, id, em); err != nil {
			return Message{}, err
		}
		note(em)
		again, err := w.svc.AddReaction(ctx, v, w.wsID, w.conv, id, em)
		if err == nil && again.Changed {
			w.t.Error("2 回目に付けて、変わった")
		}
		return again.Message, err
	case "再送":
		s := w.sent[id]
		got, err := w.svc.SendWithAttachments(ctx, v, w.wsID, w.conv, s.parent, s.body, s.key, s.atts, MentionInput{})
		if err == nil && got.Replayed != (v == s.author) {
			w.t.Errorf("Replayed = %v", got.Replayed)
		}
		return got.Message, err
	case "検索":
		in := dsFind(w.conv)
		for {
			res, err := w.svc.Search(ctx, v, w.wsID, in)
			if err != nil {
				return Message{}, err
			}
			for _, h := range res.Hits {
				if h.Message.ID == id {
					if h.Conversation.ID != w.conv {
						w.t.Errorf("会話の番号 %d", h.Conversation.ID)
					}
					return h.Message, nil
				}
			}
			if res.Next == nil {
				return Message{}, errDsAbsent
			}
			in.Cursor = res.Next
		}
	case "読直":
		hits, err := w.svc.RefreshSearch(ctx, v, w.wsID, dsAgain(id))
		if err != nil {
			return Message{}, err
		}
		if hits == nil {
			w.t.Error("並びが nil")
		}
		if len(hits) == 0 {
			return Message{}, errDsAbsent
		}
		return hits[0].Message, nil
	case "開く":
		parent := w.sent[id].parent
		op := convShapeLatest
		if parent != 0 {
			op = convShapeThread
		}
		got, err := w.read(op, v, parent, 0)
		if err != nil {
			return Message{}, err
		}
		if parent != 0 {
			convShapeSame(w.t, "スレッドの親", []Message{*got.Parent}, w.want(v, parent))
		}
		for _, m := range got.Messages {
			if m.ID == id {
				return m, nil
			}
		}
		return Message{}, errDsAbsent
	}
	panic(path)
}

// check は、道 path の答えが、期待する中身（wantErr が nil のとき）か、期待する断り方かを確かめる。
func (w *dsW) check(path string, v, id int64, wantErr error) {
	w.t.Helper()
	m, err := w.through(path, v, id)
	if wantErr != nil {
		if !errors.Is(err, wantErr) {
			w.t.Errorf("%s：%v、ほしいのは %v", path, err, wantErr)
		}
		return
	}
	if err != nil {
		w.t.Errorf("%s：%v", path, err)
		return
	}
	convShapeSame(w.t, path, []Message{m}, w.want(v, id))
}

// ---- 表 1：メッセージの形 × 道（見る人は、書いた人）

type dsForm struct {
	name string
	dm   bool
	make func(w *dsW) int64
}

var dsForms = []dsForm{
	{"F1", false, func(w *dsW) int64 { return w.put(w.owner, 0, "飾りなし") }},
	{"F2", false, func(w *dsW) int64 { // 全部付き
		id := w.put(w.owner, 0, "全部", w.upload(w.owner, atcPNG(6, 4), "p.png"), w.upload(w.owner, atcMP4(10), "v.mp4"))
		w.mention(id, true, w.other)
		w.react(id, w.other, "👍")
		w.react(id, w.owner, "👍")
		w.react(id, w.other, "🎉")
		w.replyMention(id, w.other, w.owner)
		return id
	}},
	{"F3", false, func(w *dsW) int64 { id, _ := dsReplies(w, 2); return id }},
	{"F4", false, func(w *dsW) int64 { id, r := dsReplies(w, 3); w.del(r[2]); return id }},
	{"F5", false, func(w *dsW) int64 { id, r := dsReplies(w, 2); w.del(r[0]); w.del(r[1]); return id }},
	{"F6", false, func(w *dsW) int64 { // 返信そのもの
		id := w.put(w.owner, w.put(w.other, 0, "親"), "返信", w.upload(w.owner, atcPNG(6, 4), "p.png"))
		w.mention(id, false, w.other)
		w.react(id, w.other, "👍")
		return id
	}},
	{"F7", false, func(w *dsW) int64 { id := w.put(w.owner, 0, "親"); w.replyMention(id, w.other, w.owner); return id }},
	{"F8", false, func(w *dsW) int64 {
		id := w.put(w.owner, 0, "親")
		w.reply(w.other, id, "残る返信")
		w.del(w.replyMention(id, w.other, w.owner))
		// 削除のときに消すはずの宛先の行が残っていても、数えない（消された返信かどうかで決める）。
		w.markDeleted(w.replyMention(id, w.other, w.owner))
		return id
	}},
	{"F9", false, func(w *dsW) int64 { id := w.put(w.owner, 0, "親"); w.replyMention(id, w.owner, w.owner); return id }},
	{"F10", false, func(w *dsW) int64 { id := w.put(w.owner, 0, "親"); w.replyMention(id, w.other, w.other); return id }},
	{"F11", false, func(w *dsW) int64 { id := w.put(w.owner, 0, "全員"); w.mention(id, true); return id }},
	{"F12", true, func(w *dsW) int64 { // DM
		id := w.put(w.owner, 0, "DM")
		w.mention(id, false, w.other)
		w.react(id, w.other, "👍")
		w.replyMention(id, w.other, w.owner)
		return id
	}},
	{"F13", false, func(w *dsW) int64 { // 名前を返す人数より多い人。見る人は最後に付ける
		id := w.put(w.owner, 0, "多い人")
		for i, u := range append(w.members(MaxReactionNames), w.owner) {
			w.rawReact(id, u, "👍", i+1)
		}
		return id
	}},
	{"F14", false, func(w *dsW) int64 { // 20 種類
		id := w.put(w.owner, 0, "多い種類")
		for i, em := range convShapeEmojis(MaxReactionKinds) {
			w.rawReact(id, w.other, em, MaxReactionKinds-i)
		}
		return id
	}},
	{"F15", false, func(w *dsW) int64 { // 添付 10 個を、あとから並べかえた
		var as []Attachment
		for i := range MaxAttachmentsPerMessage {
			as = append(as, w.upload(w.owner, atcPNG(i+1, 2), fmt.Sprintf("p%d.png", i)))
		}
		id := w.put(w.owner, 0, "添付", as[1:]...)
		slices.Reverse(as) // 1 つ足して、逆の順にする（順だけを変える編集は「何も変えない」になる。F-13）
		w.attach(id, as)
		return id
	}},
	{"F16", false, func(w *dsW) int64 { id, _ := dsReplies(w, 2); w.del(id); return id }},
	{"F17", false, func(w *dsW) int64 { id := w.put(w.owner, 0, "消す"); w.del(id); return id }},
	{"F18", false, func(w *dsW) int64 { // 宛先の人がやめた
		u := w.member("やめる人")
		id := w.put(w.owner, 0, "親")
		w.mention(id, false, u, w.other)
		w.replyMention(id, u, w.owner)
		w.gone(u, "left")
		return id
	}},
	{"F19", false, func(w *dsW) int64 { id := w.put(w.owner, 0, "両方"); w.mention(id, true, w.other); return id }},
	{"F20", false, func(w *dsW) int64 { // 返信の @channel は、だれの宛先にもならない
		id := w.put(w.owner, 0, "親")
		w.mention(w.reply(w.other, id, "返信"), true)
		return id
	}},
	{"F21", false, func(w *dsW) int64 {
		id := w.put(w.owner, 0, "親")
		w.replyMention(id, w.other, w.owner)
		w.replyMention(id, w.other, w.owner)
		return id
	}},
	{"F22", false, func(w *dsW) int64 { id := w.put(w.owner, 0, "前"); w.edit(id, "後"); return id }},
	{"F23", false, func(w *dsW) int64 { return w.put(w.owner, 0, "", w.upload(w.owner, atcPNG(6, 4), "p.png")) }},
	{"F24", false, func(w *dsW) int64 { // 削除済みの返信が続いたあとに、残る 1 件
		id := w.put(w.owner, 0, "親")
		w.markDeleted(w.bulk(w.other, 60, id)...)
		w.replyMention(id, w.other, w.owner)
		return id
	}},
	{"F25", false, func(w *dsW) int64 { // 宛先の人・付けた人が、ほかのワークスペースにもいる
		c := tNewChat(w.t, w.ws, w.pool)
		tJoinWorkspace(w.t, w.pool, c.wsID, w.other)
		tJoinWorkspace(w.t, w.pool, c.wsID, w.owner)
		id := w.put(w.owner, 0, "親")
		w.mention(id, false, w.other)
		w.react(id, w.other, "👍")
		w.replyMention(id, w.other, w.owner)
		return id
	}},
	{"F26", false, func(w *dsW) int64 {
		id := w.put(w.owner, 0, "古い絵文字")
		w.rawReact(id, w.other, "zz-old", 1)
		return id
	}},
}

func dsReplies(w *dsW, n int) (int64, []int64) {
	id := w.put(w.owner, 0, "親")
	var r []int64
	for i := range n {
		r = append(r, w.reply(w.other, id, fmt.Sprintf("返信 %d", i)))
	}
	return id, r
}

func TestDetailsForms(t *testing.T) {
	e := convShapeOpen(t)
	for _, f := range dsForms {
		t.Run(f.name, func(t *testing.T) {
			t.Parallel()
			for _, path := range dsPaths {
				t.Run(path, func(t *testing.T) {
					w := dsWorld(t, e, f.dm)
					id := f.make(w)
					var want error
					deleted := f.name == "F16" || f.name == "F17"
					switch {
					case deleted && slices.Contains([]string{"編集", "同文", "版違", "付ける", "取消", "二度", "再送"}, path):
						want = ErrMessageDeleted
					case deleted && path == "検索", f.name == "F17" && path == "開く":
						want = errDsAbsent
					}
					w.check(path, w.owner, id, want)
				})
			}
		})
	}
}

// ---- 表 2：見る人 × 道

func TestDetailsViewers(t *testing.T) {
	e := convShapeOpen(t)
	ch := channel.NewService(e.pool)
	ctx := context.Background()
	errs := map[string]error{"○": nil, "人": ErrNotAllowed, "外": ErrNotJoined, "無": ErrNotFound, "消": ErrDeleted, "空": errDsAbsent}
	public := func(w *dsW) { w.exec(`UPDATE conversations SET is_private = false WHERE id = $1`, w.conv) }
	leave := func(w *dsW, u int64) {
		w.exec(`DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.conv, u)
	}
	for _, r := range []struct {
		name string
		dm   bool
		want string // 道の順（dsPaths）。「新」は、同じ合言葉でも別の人なので、新しい送信になる
		who  func(w *dsW) (viewer, author int64)
	}{
		{"V1", false, "○ ○ ○ ○ ○ ○ ○ ○ ○ ○ ○", func(w *dsW) (int64, int64) { return w.other, w.other }},
		{"V2", false, "○ 人 人 人 ○ ○ ○ 新 ○ ○ ○", func(w *dsW) (int64, int64) { return w.other, w.member("書いた人") }},
		{"V3", false, "○ 人 人 人 ○ ○ ○ 新 ○ ○ ○", func(w *dsW) (int64, int64) { return w.owner, w.other }},
		{"V4", false, "○ 人 人 人 外 外 外 外 ○ ○ ○", func(w *dsW) (int64, int64) { public(w); return w.wsMember("入っていない人"), w.other }},
		{"V5", false, "無 無 無 無 無 無 無 無 無 空 無", func(w *dsW) (int64, int64) { return w.wsMember("外の人"), w.other }},
		{"V6", false, "無 無 無 無 無 無 無 無 無 無 無", func(w *dsW) (int64, int64) { return tNewChat(w.t, w.ws, w.pool).ownerID, w.other }},
		{"V7", false, "無 無 無 無 無 無 無 無 無 無 無", func(w *dsW) (int64, int64) { return -1, w.other }},
		{"V8", false, "無 無 無 無 無 無 無 無 無 無 無", func(w *dsW) (int64, int64) { return -2, w.other }},
		{"V9", false, "消 消 消 消 消 消 消 消 無 空 消", func(w *dsW) (int64, int64) { return -3, w.other }},
		{"V10", true, "無 無 無 無 無 無 無 無 無 空 無", func(w *dsW) (int64, int64) { return w.wsMember("DM の外の人"), w.other }},
		{"V11", false, "○ ○ ○ ○ 外 外 外 外 ○ ○ ○", func(w *dsW) (int64, int64) { public(w); return -4, w.other }},
		{"V12", false, "無 無 無 無 無 無 無 無 無 空 無", func(w *dsW) (int64, int64) { return -5, w.other }},
		{"V13", false, "○ 人 人 人 ○ ○ ○ 新 ○ ○ ○", func(w *dsW) (int64, int64) { return -6, w.member("やめた書き手") }},
		{"V14", false, "○ 人 人 人 ○ ○ ○ 新 ○ ○ ○", func(w *dsW) (int64, int64) { return -7, w.member("キックされた書き手") }},
	} {
		t.Run(r.name, func(t *testing.T) {
			t.Parallel()
			for i, path := range dsPaths {
				t.Run(path, func(t *testing.T) {
					w := dsWorld(t, e, r.dm)
					viewer, author := r.who(w)
					id := w.put(author, 0, "見る人の表", w.upload(author, atcPNG(6, 4), "p.png"))
					w.react(id, author, "👍")
					// 見る人にとって「自分が付けた」「自分宛て」が真になるデータにする（呼ぶのは別の人）。
					see, caller := viewer, author
					if viewer <= 0 {
						see = author
					}
					if caller == see {
						caller = w.member("呼ぶ人")
					}
					if see != author {
						w.rawReact(id, see, "👍", 0)
					}
					if joined := len(w.ids(`SELECT 1::bigint FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.conv, see)) > 0; joined {
						w.replyMention(id, caller, see)
					} else {
						r := w.reply(caller, id, "呼ぶ返信")
						w.exec(`INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
						        SELECT id, $2, true, false, conversation_id, seq FROM messages WHERE id = $1`, r, see) // 抜ける前に呼ばれていた形
						w.extra(r).mention = []int64{see}
					}
					switch viewer { // 書いたあとに、立場が変わる人
					case -1:
						w.gone(author, "left")
					case -2:
						w.gone(author, "kicked")
					case -3:
						if _, err := ch.Delete(ctx, w.owner, w.wsID, w.conv); err != nil {
							t.Fatal(err)
						}
					case -6, -7: // 書いた人がいなくなり、ほかのメンバーが読む
						w.gone(author, map[int64]string{-6: "left", -7: "kicked"}[viewer])
						viewer = w.owner
					case -4:
						leave(w, author)
					case -5: // 自分が書いた人のまま、別のワークスペースの口に、この会話とメッセージの番号を混ぜる
						c := tNewChat(t, w.ws, w.pool)
						tJoinWorkspace(t, w.pool, c.wsID, author)
						w.wsID = c.wsID
					}
					if viewer < 0 {
						viewer = author
					}
					cell := strings.Fields(r.want)[i]
					if cell == "新" {
						m, err := w.through(path, viewer, id) // 添付は、もうほかの人が使っているので断る
						if !errors.As(err, new(*AttachmentsUnavailableError)) {
							t.Errorf("別の人の同じ合言葉：%v・番号 %d", err, m.ID)
						}
						return
					}
					want, ok := errs[cell]
					if !ok {
						t.Fatal(cell)
					}
					w.check(path, viewer, id, want)
				})
			}
		})
	}
}

// ---- 表 3：出来事 × 道（出来事の前に読んで、起こして、もう一度読む）

func TestDetailsEvents(t *testing.T) {
	e := convShapeOpen(t)
	paths := []string{"取得", "同文", "付ける", "再送", "検索", "読直", "開く"}
	type scene struct {
		id, reply, named int64
		atts             []Attachment
		path             string
	}
	for _, ev := range []struct {
		name string
		do   func(w *dsW, s *scene)
		want map[string]error // 出来事のあとの断り方（書いていない道は、読める）
	}{
		{"E1", func(w *dsW, s *scene) { w.replyMention(s.id, w.other, w.owner) }, nil},
		{"E2", func(w *dsW, s *scene) { w.del(s.reply) }, nil},
		{"E3", func(w *dsW, s *scene) { w.mention(s.reply, false) }, nil},
		{"E4", func(w *dsW, s *scene) { w.react(s.id, w.other, "🎉"); w.unreact(s.id, w.other, "👍") }, nil},
		{"E5", func(w *dsW, s *scene) { w.attach(s.id, s.atts[1:]); w.mention(s.id, false) }, nil},
		{"E6", func(w *dsW, s *scene) {
			w.exec(`UPDATE users SET display_name = '新しい名前 ' || id WHERE id = ANY($1)`, []int64{w.owner, w.other, s.named})
		}, nil},
		{"E7", func(w *dsW, s *scene) { w.gone(s.named, "kicked") }, nil},
		{"E8", func(w *dsW, s *scene) {
			w.gone(s.named, "left")
			w.check(s.path, w.owner, s.id, nil) // いない間は「今はいない」の印
			w.exec(`UPDATE workspace_members SET status = 'active' WHERE workspace_id = $1 AND user_id = $2`, w.wsID, s.named)
		}, nil},
		{"E9", func(w *dsW, s *scene) { w.del(s.id) },
			map[string]error{"同文": ErrMessageDeleted, "付ける": ErrMessageDeleted, "再送": ErrMessageDeleted, "検索": errDsAbsent}},
		{"E10", func(w *dsW, s *scene) { w.del(s.reply); w.del(s.id) },
			map[string]error{"同文": ErrMessageDeleted, "付ける": ErrMessageDeleted, "再送": ErrMessageDeleted, "検索": errDsAbsent, "開く": errDsAbsent}},
		{"E11", func(w *dsW, s *scene) {
			w.exec(`DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.conv, w.owner)
		}, map[string]error{"取得": ErrNotFound, "同文": ErrNotFound, "付ける": ErrNotFound, "再送": ErrNotFound, "検索": ErrNotFound, "読直": errDsAbsent, "開く": ErrNotFound}},
		{"E12", func(w *dsW, s *scene) { // 抜けて、入り直す
			w.exec(`DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.conv, w.owner)
			tJoinConversation(w.t, w.pool, w.conv, w.owner)
		}, nil},
		{"E13", func(w *dsW, s *scene) { w.put(w.other, 0, "新しい発言") }, nil},
		{"E14", func(w *dsW, s *scene) {
			if _, err := channel.NewService(e.pool).Delete(context.Background(), w.owner, w.wsID, w.conv); err != nil {
				w.t.Fatal(err)
			}
		},
			map[string]error{"取得": ErrDeleted, "同文": ErrDeleted, "付ける": ErrDeleted, "再送": ErrDeleted, "検索": ErrNotFound, "読直": errDsAbsent, "開く": ErrDeleted}},
	} {
		t.Run(ev.name, func(t *testing.T) {
			t.Parallel()
			for _, path := range paths {
				t.Run(path, func(t *testing.T) {
					w := dsWorld(t, e, false)
					s := &scene{path: path, named: w.member("呼ばれる人")}
					s.atts = []Attachment{w.upload(w.owner, atcPNG(6, 4), "a.png"), w.upload(w.owner, atcPNG(7, 4), "b.png")}
					s.id = w.put(w.owner, 0, "親", s.atts...)
					w.mention(s.id, false, s.named, w.other)
					w.react(s.id, w.other, "👍")
					s.reply = w.replyMention(s.id, w.other, w.owner)
					if ev.name == "E1" { // はじめの返信は、だれも呼ばない（新しい返信で「自分宛て」に変わるのを見る）
						w.mention(s.reply, false)
					}
					w.check(path, w.owner, s.id, nil)
					ev.do(w, s)
					w.check(path, w.owner, s.id, ev.want[path])
				})
			}
		})
	}
}

// ---- 表 5・表 6・順番で使う道具

// refresh は、番号の並びを読み直す。
func (w *dsW) refresh(t *testing.T, v int64, ids ...int64) []Message {
	t.Helper()
	hits, err := w.svc.RefreshSearch(context.Background(), v, w.wsID, dsAgain(ids...))
	if err != nil {
		t.Fatal(err)
	}
	if hits == nil {
		t.Error("並びが nil")
	}
	out := []Message{}
	for _, h := range hits {
		out = append(out, h.Message)
	}
	return out
}

// everything は、読むだけの道の全部が、期待する中身を返すことを確かめる。
func (w *dsW) everything(t *testing.T, label string, v int64, ids ...int64) {
	t.Helper()
	want := w.want(v, ids...)
	convShapeSame(t, label+"・読み直し", w.refresh(t, v, ids...), want)
	for i, id := range ids {
		m, err := w.svc.Get(context.Background(), v, w.wsID, w.conv, id)
		if err != nil {
			t.Errorf("%s・取得：%v", label, err)
			continue
		}
		convShapeSame(t, label+"・取得", []Message{m}, want[i:i+1])
	}
	res, err := w.svc.Search(context.Background(), v, w.wsID, dsFind(w.conv))
	if err != nil {
		t.Errorf("%s・検索：%v", label, err)
	}
	found := []int64{}
	for _, h := range res.Hits {
		found = append(found, h.Message.ID)
	}
	// 検索に出るのは、消えていないメッセージ（返信もふくむ）の新しい順。
	if ids := w.ids(`SELECT id FROM messages WHERE conversation_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT $2`, w.conv, SearchPageSize); !slices.Equal(found, ids) {
		t.Errorf("%s・検索：出た番号 %v、ほしいのは %v", label, found, ids)
	}
	for _, h := range res.Hits {
		convShapeSame(t, label+"・検索", []Message{h.Message}, w.want(v, h.Message.ID))
	}
	lat, err := w.read(convShapeLatest, v, 0, 0)
	if err != nil {
		t.Errorf("%s・開く：%v", label, err)
	}
	// 本流に出るのは、消えていないものと、返信が残る削除済みの、新しい 1 ページ。
	if ids := w.ids(`SELECT id FROM (SELECT id, seq FROM messages m WHERE conversation_id = $1 AND parent_id IS NULL
		AND (deleted_at IS NULL OR EXISTS (SELECT 1 FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL))
		ORDER BY seq DESC LIMIT $2) x ORDER BY seq`, w.conv, PageSize); !slices.Equal(dsIDs(lat.Messages), ids) {
		t.Errorf("%s・開く：出た番号 %v、ほしいのは %v", label, dsIDs(lat.Messages), ids)
	}
	convShapeSame(t, label+"・開く", lat.Messages, w.want(v, dsIDs(lat.Messages)...))
}

func dsIDs(l []Message) []int64 {
	out := []int64{}
	for _, m := range l {
		out = append(out, m.ID)
	}
	return out
}

// dsBreak は、付ける情報を読む文を送る直前に、cut を 1 回だけ呼ぶ（その文だけを失敗させる）。
type dsBreak struct {
	mu  sync.Mutex
	cut func()
}

func (b *dsBreak) hit(sql string) {
	// メッセージの中身を読む文は、どの道でも client_key を読む（書く文は INSERT INTO か、合言葉で探す文）。
	if !strings.Contains(sql, "client_key") || strings.Contains(sql, "INSERT INTO") || strings.Contains(sql, "sent_body_sha256") {
		return
	}
	b.mu.Lock()
	cut := b.cut
	b.cut = nil
	b.mu.Unlock()
	if cut != nil {
		cut()
	}
}
func (b *dsBreak) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	b.hit(d.SQL)
	return ctx
}
func (b *dsBreak) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}
func (b *dsBreak) TraceBatchStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceBatchStartData) context.Context {
	for _, q := range d.Batch.QueuedQueries {
		b.hit(q.SQL)
	}
	return ctx
}
func (b *dsBreak) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}
func (b *dsBreak) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData)     {}

// ---- 表 5：部品 × 観点（行ごと）

func TestDetailsAspects(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	run := func(name string, f func(t *testing.T, w *dsW, id int64)) {
		t.Run(name, func(t *testing.T) { // 1 つずつ動かす：鍵を持って待つものを同時に動かすと、接続の束が足りなくなる
			w := dsWorld(t, e, false)
			id := w.put(w.owner, 0, "親", w.upload(w.owner, atcPNG(6, 4), "p.png"))
			w.mention(id, false, w.other)
			w.react(id, w.other, "👍")
			w.replyMention(id, w.other, w.owner)
			f(t, w, id)
		})
	}
	same := func(t *testing.T, w *dsW, label string, v int64, m Message, err error) {
		t.Helper()
		if err != nil {
			t.Errorf("%s：%v", label, err)
			return
		}
		convShapeSame(t, label, []Message{m}, w.want(v, m.ID))
	}

	run("C1", func(t *testing.T, w *dsW, id int64) { // 2 回押し：付ける・削除を同時に 2 回
		var wg sync.WaitGroup
		var mu sync.Mutex
		changed := 0
		for range 2 {
			wg.Go(func() {
				r, err := w.svc.AddReaction(ctx, w.owner, w.wsID, w.conv, id, "🎉")
				mu.Lock()
				defer mu.Unlock()
				if err != nil || len(r.Message.Reactions) != 2 || !r.Message.Reactions[1].Mine || r.Message.Reactions[1].Count != 1 {
					t.Errorf("%v %+v", err, r.Message.Reactions)
				}
				if r.Changed {
					changed++
				}
			})
		}
		wg.Wait()
		if changed != 1 {
			t.Errorf("変わったのが %d 回", changed)
		}
		for i := range 2 {
			d, err := w.svc.Delete(ctx, w.owner, w.wsID, w.conv, id)
			if err != nil || d.Changed != (i == 0) {
				t.Errorf("削除 %d 回目：%v %+v", i+1, err, d)
			}
		}
	})
	run("C2", func(t *testing.T, w *dsW, id int64) { // ほかのタブ・ほかの人が同時に読む：それぞれの「自分が」が混ざらない
		want := map[int64][]Message{w.owner: w.want(w.owner, id), w.other: w.want(w.other, id)}
		var wg sync.WaitGroup
		for i := range 16 {
			v := []int64{w.owner, w.other}[i%2]
			wg.Go(func() {
				m, err := w.svc.Get(ctx, v, w.wsID, w.conv, id)
				if err != nil {
					t.Error(err)
					return
				}
				convShapeSame(t, "取得", []Message{m}, want[v])
				h, err := w.svc.RefreshSearch(ctx, v, w.wsID, dsAgain(id))
				if err != nil || len(h) != 1 {
					t.Error(err, len(h))
					return
				}
				convShapeSame(t, "読み直し", []Message{h[0].Message}, want[v])
			})
		}
		wg.Wait()
	})
	run("C3", func(t *testing.T, w *dsW, id int64) { // 2 人（2 つのタブ）が同時に書く：待っている間に、同じ文が保存された・リアクションが付いた
		h := l65LockConv(t, w.pool, w.conv)
		if _, err := h.tx.Exec(ctx, `UPDATE messages SET body = '同じ文', body_change_seq = change_seq WHERE id = $1`, id); err != nil {
			t.Fatal(err)
		}
		if _, err := h.tx.Exec(ctx, `DELETE FROM mentions WHERE message_id = $1`, id); err != nil {
			t.Fatal(err)
		}
		out := h.start(t, "編集", func() <-chan edOut {
			ch := make(chan edOut, 1)
			go func() {
				ed, err := w.svc.Edit(ctx, w.owner, w.wsID, w.conv, id, "同じ文", 0)
				ch <- edOut{edited: ed, err: err}
			}()
			return ch
		})
		h.commit(t)
		got := <-out
		w.extra(id).mention = nil
		same(t, w, "鍵の中の同じ文", w.owner, got.edited.Message, got.err)
		if got.edited.Changed {
			t.Error("同じ文なのに変わった")
		}
	})
	run("C4", func(t *testing.T, w *dsW, id int64) { // 通信のやり直し：再送を 3 回。間に編集・リアクション
		for i := range 3 {
			w.check("再送", w.owner, id, nil)
			w.check("編集", w.owner, id, nil)
			w.react(id, w.other, convShapeEmojis(20)[i+5])
		}
		s := w.sent[id]
		if _, err := w.svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, 0, "ちがう文", s.key, s.atts, MentionInput{}); !errors.Is(err, ErrClientKeyMismatch) {
			t.Errorf("本文がちがう：%v", err)
		}
		if _, err := w.svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, 0, s.body, s.key, nil, MentionInput{}); !errors.Is(err, ErrClientKeyMismatch) {
			t.Errorf("添付がちがう：%v", err)
		}
		// 会話・返信先がちがうのが先、削除済みはそのあと。
		w.del(id)
		if _, err := w.svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, w.put(w.other, 0, "別の親"), s.body, s.key, s.atts, MentionInput{}); !errors.Is(err, ErrClientKeyMismatch) {
			t.Errorf("返信先がちがう：%v", err)
		}
		if _, err := w.svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, 0, "ちがう文", s.key, nil, MentionInput{}); !errors.Is(err, ErrMessageDeleted) {
			t.Errorf("削除済み：%v", err)
		}
	})
	run("C5", func(t *testing.T, w *dsW, id int64) { // 定期的な処理：送る前の添付の片づけが、行を消している途中（まだ確定していない）に読む
		atcLockQueue(t, e.pool)
		prefix := "a/details-" + tKey() + "-"
		// 「100 年前」の 20 件だけを片づける（ほかのテストの添付は消さない）。
		w.exec(`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready, created_at)
		        SELECT $1, $2, 'image', 'image/png', 10, $3 || g, 'p.png', 6, 4, true, now() - interval '100 years' FROM generate_series(1, 20) g`, w.conv, w.owner, prefix)
		// 消した添付の名前は、同じ文の中で待ち行列に入る。その 1 つを先に入れて確定しないでおくと、片づけは文の途中で待つ（5.7 の C3 と同じ）。
		hold, err := w.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = hold.Rollback(ctx) }()
		if _, err := hold.Exec(ctx, `INSERT INTO file_deletions (object_key, locked_until) VALUES ($1, NULL)`, prefix+"10"); err != nil {
			t.Fatal(err)
		}
		var holder int32
		if err := hold.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holder); err != nil {
			t.Fatal(err)
		}
		cleaned := make(chan error, 1)
		go func() {
			_, err := w.svc.CleanupUnsent(ctx, 90*365*24*time.Hour)
			cleaned <- err
		}()
		unreadWaitSeen(t, w.pool, `SELECT count(*) FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))`, holder)
		w.everything(t, "片づけの途中", w.owner, id)
		select {
		case err := <-cleaned:
			t.Errorf("読んでいる間に、片づけが終わっていた: %v", err)
		default:
		}
		if err := hold.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-cleaned:
			if err != nil {
				t.Fatal(err)
			}
		case <-testwait.After():
			t.Fatal("待つ相手がいなくなったのに、片づけが終わらない")
		}
		w.everything(t, "片づけのあと", w.owner, id)
		if n := w.one(`SELECT count(*) FROM attachments WHERE conversation_id = $1 AND message_id IS NULL`, w.conv); n != 0 {
			t.Errorf("片づけるはずの添付が %d 個残っている", n)
		}
	})
	run("C6", func(t *testing.T, w *dsW, id int64) { // 遅れ：ほかの人が会話の鍵を持ったまま。読むだけの道は待たず、確定の前の中身
		h := l65LockConv(t, w.pool, w.conv)
		if _, err := h.tx.Exec(ctx, `UPDATE messages SET body = 'まだ確定していない' WHERE id = $1`, id); err != nil {
			t.Fatal(err)
		}
		w.everything(t, "鍵の間", w.owner, id)
		w.check("同文", w.owner, id, nil)
		// 再送は、送信と同じ鍵を先に取るので待つ。鍵が離れたら、同じ中身を返す。
		sent := w.sent[id]
		out := h.start(t, "再送", func() <-chan edOut {
			ch := make(chan edOut, 1)
			go func() {
				got, err := w.svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, sent.parent, sent.body, sent.key, sent.atts, MentionInput{})
				ch <- edOut{edited: Edited{Message: got.Message}, err: err}
			}()
			return ch
		})
		h.rollback(t)
		got := <-out
		same(t, w, "待ったあとの再送", w.owner, got.edited.Message, got.err)
	})
	run("C7", func(t *testing.T, w *dsW, id int64) { // 失敗：付ける情報を読む文だけが失敗する。書いたものもまとまりごと取り消す
		before := w.want(w.owner, id)
		br := &dsBreak{}
		pool := crPool(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.Tracer = br })
		svc := NewService(pool)
		for _, op := range []struct {
			name string
			do   func(ctx context.Context) error
		}{
			{"編集", func(ctx context.Context) error {
				_, err := svc.Edit(ctx, w.owner, w.wsID, w.conv, id, "残らない文", w.version(id))
				return err
			}},
			{"付ける", func(ctx context.Context) error {
				_, err := svc.AddReaction(ctx, w.owner, w.wsID, w.conv, id, "🎉")
				return err
			}},
			{"取得", func(ctx context.Context) error { _, err := svc.Get(ctx, w.owner, w.wsID, w.conv, id); return err }},
			{"読直", func(ctx context.Context) error {
				_, err := svc.RefreshSearch(ctx, w.owner, w.wsID, dsAgain(id))
				return err
			}},
			{"検索", func(ctx context.Context) error {
				_, err := svc.Search(ctx, w.owner, w.wsID, dsFind(w.conv))
				return err
			}},
		} {
			cctx, cancel := context.WithCancel(ctx)
			br.mu.Lock()
			br.cut = cancel
			br.mu.Unlock()
			err := op.do(cctx)
			cancel()
			if err == nil || errors.Is(err, ErrMessageNotFound) || errors.Is(err, ErrNotFound) {
				t.Errorf("%s：失敗なのに %v", op.name, err)
			}
			w.everything(t, op.name+"の失敗のあと", w.owner, id)
			convShapeSame(t, op.name+"の失敗のあと", w.want(w.owner, id), before)
		}
		// 書いたあとの、読む文だけを DB に断らせる：その接続にだけ、列のちがう同じ名前の一時表を置く（ほかのテストは待たせない）。
		s := w.sent[id]
		for _, op := range []struct {
			name, hide string
			do         func(svc *Service, i int) error
		}{
			{"付ける", "mentions", func(svc *Service, i int) error {
				_, err := svc.AddReaction(ctx, w.owner, w.wsID, w.conv, id, []string{"🎉", "👀"}[i])
				return err
			}},
			{"取消", "mentions", func(svc *Service, i int) error {
				_, err := svc.RemoveReaction(ctx, w.other, w.wsID, w.conv, id, []string{"🎉", "👍"}[i])
				return err
			}},
			{"再送", "reactions", func(svc *Service, _ int) error {
				_, err := svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, 0, s.body, s.key, s.atts, MentionInput{})
				return err
			}},
		} {
			pool := crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1 })
			svc := NewService(pool)
			if op.name == "取消" {
				w.react(id, w.other, "🎉")
			}
			if err := op.do(svc, 0); err != nil { // 1 回通して、文の準備を済ませる（準備で断られると、書く前に終わる）。
				// 編集は、書く文が別の往復なので、上の「送る直前に切る」で、書いたあとの失敗になっている
				t.Fatal(op.name, err)
			}
			switch op.name { // 通した分を、期待する中身にも入れる
			case "付ける":
				w.rank += 1_000_000
				w.extra(id).reacts = append(w.extra(id).reacts, convShapeReact{"🎉", w.owner, w.rank})
			case "取消":
				w.extra(id).reacts = slices.DeleteFunc(w.extra(id).reacts, func(r convShapeReact) bool { return r.user == w.other && r.emoji == "🎉" })
			}
			now := w.want(w.owner, id)
			if _, err := pool.Exec(ctx, "CREATE TEMP TABLE "+op.hide+" (x int)"); err != nil {
				t.Fatal(err)
			}
			if err := op.do(svc, 1); err == nil || errors.Is(err, ErrMessageNotFound) || errors.Is(err, ErrNotFound) || !strings.Contains(err.Error(), "読めません") {
				t.Errorf("%s：読む文を DB が断ったのに %v", op.name, err)
			}
			w.everything(t, op.name+"の、書いたあとの失敗のあと", w.owner, id)
			convShapeSame(t, op.name+"の、書いたあとの失敗のあと", w.want(w.owner, id), now)
		}
	})
	run("C8", func(t *testing.T, w *dsW, id int64) { // 途中で状態が変わる：番号を選んだあと、付ける情報を読む前に、消える・返信が増える
		before := w.want(w.owner, id)
		pause := func(_ context.Context, step int) error {
			if step == 2 {
				w.reply(w.other, id, "割りこみ")
				w.del(id)
			}
			return nil
		}
		hits, err := w.svc.RefreshSearch(ctx, w.owner, w.wsID, dsPausedAgain(pause, id))
		if err != nil || len(hits) != 1 {
			t.Fatal(err, len(hits))
		}
		convShapeSame(t, "読み直しは、始めの瞬間の中身", []Message{hits[0].Message}, before)
		convShapeSame(t, "次の読み直しは、消えた形", w.refresh(t, w.owner, id), w.want(w.owner, id))

		two := w.put(w.owner, 0, "2 つ目")
		want := w.want(w.owner, two)
		res, err := w.svc.Search(ctx, w.owner, w.wsID, dsPausedFind(func(_ context.Context, step int) error {
			if step == 2 {
				w.del(two)
			}
			return nil
		}, w.conv))
		if err != nil {
			t.Fatal(err)
		}
		i := slices.IndexFunc(res.Hits, func(h SearchHit) bool { return h.Message.ID == two })
		if i < 0 {
			t.Fatal("始めの瞬間にあったものが出ない")
		}
		convShapeSame(t, "検索も、始めの瞬間の中身", []Message{res.Hits[i].Message}, want)

		// 取得・同文・再送も、1 つのまとまりの中の 2〜3 文。はじめの文（読めるか・くらべる）のあと、中身を読む文の直前に割りこむ。
		br := &dsBreak{}
		svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.Tracer = br }))
		for _, op := range []struct {
			name string
			do   func(id int64, s dsSent) (Message, error)
		}{
			{"取得", func(id int64, _ dsSent) (Message, error) { return svc.Get(ctx, w.owner, w.wsID, w.conv, id) }},
			{"同文", func(id int64, s dsSent) (Message, error) {
				r, err := svc.Edit(ctx, w.owner, w.wsID, w.conv, id, s.body, 0)
				return r.Message, err
			}},
			{"再送", func(_ int64, s dsSent) (Message, error) {
				r, err := svc.SendWithAttachments(ctx, w.owner, w.wsID, w.conv, 0, s.body, s.key, s.atts, MentionInput{})
				return r.Message, err
			}},
		} {
			three := w.put(w.owner, 0, op.name+"の前の文")
			w.reply(w.other, three, "はじめの返信")
			want, sent := w.want(w.owner, three), w.sent[three]
			br.mu.Lock()
			br.cut = func() {
				w.reply(w.other, three, "割りこみ")
				w.del(three)
			}
			br.mu.Unlock()
			got, err := op.do(three, sent)
			if err != nil {
				t.Errorf("%s：%v", op.name, err)
				continue
			}
			if br.cut != nil {
				t.Errorf("%s：割りこめていない", op.name)
			}
			convShapeSame(t, op.name+"は、始めの瞬間の中身", []Message{got}, want)
			w.everything(t, op.name+"のあと", w.owner, three)
		}
	})
	run("C9", func(t *testing.T, w *dsW, id int64) { // 途中で離れる・時間切れ
		for step := 1; step <= 3; step++ {
			cctx, cancel := context.WithCancel(ctx)
			_, err := w.svc.RefreshSearch(cctx, w.owner, w.wsID, dsPausedAgain(func(_ context.Context, s int) error {
				if s == step {
					cancel()
				}
				return nil
			}, id))
			cancel()
			if !errors.Is(err, context.Canceled) {
				t.Errorf("段 %d で離れた：%v", step, err)
			}
		}
		for step := 1; step <= 3; step++ {
			cctx, cancel := context.WithCancel(ctx)
			_, err := w.svc.Search(cctx, w.owner, w.wsID, dsPausedFind(func(_ context.Context, s int) error {
				if s == step {
					cancel()
				}
				return nil
			}, w.conv))
			cancel()
			if !errors.Is(err, context.Canceled) {
				t.Errorf("検索の段 %d で離れた：%v", step, err)
			}
		}
		if _, err := w.svc.Search(ctx, w.owner, w.wsID, SearchInput{ConversationID: w.conv, Timeout: time.Nanosecond}); !errors.Is(err, ErrSearchTimeout) {
			t.Errorf("検索の時間切れ：%v", err)
		}
		if _, err := w.svc.RefreshSearch(ctx, w.owner, w.wsID, SearchRefreshInput{IDs: []int64{id}, Timeout: time.Nanosecond}); !errors.Is(err, ErrSearchTimeout) {
			t.Errorf("読み直しの時間切れ：%v", err)
		}
		// 中身を読む文を送る直前に離れる。
		br := &dsBreak{}
		broken := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.Tracer = br }))
		cctx, cancel := context.WithCancel(ctx)
		br.cut = cancel
		if _, err := broken.Get(cctx, w.owner, w.wsID, w.conv, id); !errors.Is(err, context.Canceled) || br.cut != nil {
			t.Errorf("読む文の所で離れた取得：%v", err)
		}
		if _, err := w.svc.Get(cctx, w.owner, w.wsID, w.conv, id); !errors.Is(err, context.Canceled) {
			t.Errorf("離れた取得：%v", err)
		}
		w.everything(t, "そのあと", w.owner, id)
	})
	run("C10", func(t *testing.T, w *dsW, id int64) { // 境目：同じ接続で、1・20・100 と数を変えながら読む
		pool := crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1 })
		ids := append([]int64{id}, w.bulk(w.other, 99, 0)...)
		w.svc = NewService(pool)
		for i := range 21 {
			n := []int{1, 20, 100}[i%3]
			convShapeSame(t, fmt.Sprintf("%d 件", n), w.refresh(t, w.owner, ids[:n]...), w.want(w.owner, ids[:n]...))
			w.check("取得", w.owner, ids[i], nil)
		}
	})
	run("C11", func(t *testing.T, w *dsW, id int64) { // 読み込み直し：同じ接続で 12 回（計画の使い回しに変わっても同じ）
		w.svc = NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1 }))
		for i := range 12 {
			w.everything(t, fmt.Sprintf("%d 回目", i+1), []int64{w.owner, w.other}[i%2], id)
		}
	})
	run("C12", func(t *testing.T, w *dsW, id int64) { // DB の設定：機械語にする・並列・計画を使い回さない・名前を付けずに送る
		for _, set := range []map[string]string{
			{"jit": "on", "jit_above_cost": "0", "jit_inline_above_cost": "0", "jit_optimize_above_cost": "0"},
			{"debug_parallel_query": "on", "parallel_setup_cost": "0", "min_parallel_table_scan_size": "0"},
			{"plan_cache_mode": "force_custom_plan"},
			{"plan_cache_mode": "force_generic_plan"},
			{},
		} {
			w.svc = NewService(crPool(t, func(cfg *pgxpool.Config) {
				for k, v := range set {
					cfg.ConnConfig.RuntimeParams[k] = v
				}
				if len(set) == 0 {
					cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
				}
			}))
			w.everything(t, fmt.Sprint(set), w.owner, id)
			w.check("再送", w.owner, id, nil)
			w.check("付ける", w.other, id, nil)
			w.unreact(id, w.other, w.ex[id].reacts[len(w.ex[id].reacts)-1].emoji)
		}
	})
	run("C13", func(t *testing.T, w *dsW, id int64) { // DB へ送る回数（N5）
		svc, tr, _ := l65TracedService(t)
		reads := func() (n int) {
			for _, s := range tr.snapshot() {
				if strings.Contains(s, "client_key") || strings.Contains(s, "FROM reactions") || strings.Contains(s, "FROM mentions") || strings.Contains(s, "FROM attachments") {
					n++
				}
			}
			return n
		}
		for _, op := range []struct {
			name string
			max  int // 中身を読む往復
			do   func() error
		}{
			{"取得", 1, func() error { _, err := svc.Get(ctx, w.owner, w.wsID, w.conv, id); return err }},
			{"読直", 1, func() error {
				_, err := svc.RefreshSearch(ctx, w.owner, w.wsID, dsAgain(id))
				return err
			}},
			{"開く", 1, func() error { _, err := svc.Latest(ctx, w.owner, w.wsID, w.conv); return err }},
			{"検索", 1, func() error {
				_, err := svc.Search(ctx, w.owner, w.wsID, dsFind(w.conv))
				return err
			}},
		} {
			tr.reset()
			if err := op.do(); err != nil {
				t.Fatal(err)
			}
			if n := reads(); n > op.max {
				t.Errorf("%s：中身を読む往復が %d 回、%d 回のはず。%s", op.name, n, op.max, l65Show(tr.snapshot()))
			}
		}
	})
}

// ---- 表 6：境目・量

func TestDetailsEdges(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	search := func(t *testing.T, w *dsW, cur *SearchCursor) SearchResult {
		t.Helper()
		in := dsFind(w.conv)
		in.Cursor = cur
		res, err := w.svc.Search(ctx, w.owner, w.wsID, in)
		if err != nil {
			t.Fatal(err)
		}
		if res.Hits == nil {
			t.Error("並びが nil")
		}
		return res
	}
	hitIDs := func(r SearchResult) []int64 {
		out := []int64{}
		for _, h := range r.Hits {
			out = append(out, h.Message.ID)
		}
		return out
	}
	for _, c := range []struct {
		name string
		run  func(t *testing.T, w *dsW)
	}{
		{"B1", func(t *testing.T, w *dsW) { w.everything(t, "1 件", w.owner, w.put(w.owner, 0, "1 件")) }},
		{"B2", func(t *testing.T, w *dsW) { // 100 件・ばらばらの順・削除済み・返信つき・飾りつき
			ids := w.bulk(w.other, 100, 0)
			for i, id := range ids {
				if i%7 == 0 {
					w.bulk(w.other, 2, id)
				}
				if i%5 == 0 {
					w.decorate(id)
				}
				if i%9 == 4 {
					w.exec(`DELETE FROM mentions WHERE message_id = $1`, id)
					w.exec(`DELETE FROM reactions WHERE message_id = $1`, id)
					w.exec(`DELETE FROM attachments WHERE message_id = $1`, id)
					w.markDeleted(id)
				}
			}
			rand.New(rand.NewPCG(1, 2)).Shuffle(len(ids), func(i, j int) { ids[i], ids[j] = ids[j], ids[i] })
			convShapeSame(t, "100 件", w.refresh(t, w.owner, ids...), w.want(w.owner, ids...))
		}},
		{"B3", func(t *testing.T, w *dsW) { // ない番号・読めない会話の番号が混ざる
			a, b := w.put(w.owner, 0, "a"), w.put(w.owner, 0, "b")
			c := tNewChat(t, w.ws, w.pool)
			s, err := w.svc.Send(ctx, c.ownerID, c.wsID, c.convID, "よそ", tKey())
			if err != nil {
				t.Fatal(err)
			}
			convShapeSame(t, "混ざる", w.refresh(t, w.owner, b, convViewerNoID, s.Message.ID, a), w.want(w.owner, b, a))
			if got := w.refresh(t, w.owner, s.Message.ID, convViewerNoID); len(got) != 0 {
				t.Errorf("読めないものが %d 件", len(got))
			}
			// 自分が読める会話の口に、よその会話のメッセージの番号・ない番号を混ぜる（1 件の道は、どれも「見つからない」）。
			// 同じワークスペースの、自分の入っていない DM の番号も。
			x, y := w.wsMember("DM の 1 人"), w.wsMember("DM のもう 1 人")
			dm, err := w.ws.StartDM(ctx, x, w.wsID, y)
			if err != nil {
				t.Fatal(err)
			}
			hidden, err := w.svc.Send(ctx, x, w.wsID, dm.ConversationID, "2 人だけの文", tKey())
			if err != nil {
				t.Fatal(err)
			}
			convShapeSame(t, "DM が混ざる", w.refresh(t, w.owner, hidden.Message.ID, a), w.want(w.owner, a))
			for _, id := range []int64{s.Message.ID, hidden.Message.ID, convViewerNoID} {
				for name, do := range map[string]func() (Message, error){
					"取得": func() (Message, error) { return w.svc.Get(ctx, w.owner, w.wsID, w.conv, id) },
					"編集": func() (Message, error) {
						r, err := w.svc.Edit(ctx, w.owner, w.wsID, w.conv, id, "よその文", 1)
						return r.Message, err
					},
					"付ける": func() (Message, error) {
						r, err := w.svc.AddReaction(ctx, w.owner, w.wsID, w.conv, id, "👍")
						return r.Message, err
					},
					"取消": func() (Message, error) {
						r, err := w.svc.RemoveReaction(ctx, w.owner, w.wsID, w.conv, id, "👍")
						return r.Message, err
					},
				} {
					if m, err := do(); !errors.Is(err, ErrMessageNotFound) || m.ID != 0 {
						t.Errorf("%s：よその番号 %d：%v %+v", name, id, err, m)
					}
				}
			}
		}},
		{"B4", func(t *testing.T, w *dsW) {
			if r := search(t, w, nil); len(r.Hits) != 0 || r.Next != nil {
				t.Errorf("0 件のはず：%+v", r)
			}
		}},
		{"B5", func(t *testing.T, w *dsW) {
			ids := w.bulk(w.other, SearchPageSize, 0)
			slices.Reverse(ids)
			if r := search(t, w, nil); r.Next != nil || !slices.Equal(hitIDs(r), ids) {
				t.Errorf("20 件ちょうど：%v %v", r.Next, hitIDs(r))
			}
		}},
		{"B6", func(t *testing.T, w *dsW) { // 21 件・2 ページ目・同じ時刻（bulk は、全部が同じ時刻になる）
			ids := w.bulk(w.other, SearchPageSize+1, 0)
			slices.Reverse(ids)
			r := search(t, w, nil)
			if r.Next == nil || !slices.Equal(hitIDs(r), ids[:SearchPageSize]) {
				t.Fatalf("21 件：%v %v", r.Next, hitIDs(r))
			}
			r = search(t, w, r.Next)
			if r.Next != nil || !slices.Equal(hitIDs(r), ids[SearchPageSize:]) {
				t.Errorf("2 ページ目：%v %v", r.Next, hitIDs(r))
			}
		}},
		{"B7", func(t *testing.T, w *dsW) { // 1 つの並びに、親とその返信・ちがう会話・DM。会話の名前も、その行のもの
			p := w.put(w.owner, 0, "親")
			r := w.replyMention(p, w.other, w.owner)
			dm, err := w.ws.StartDM(ctx, w.owner, w.wsID, w.other)
			if err != nil {
				t.Fatal(err)
			}
			s, err := w.svc.Send(ctx, w.other, w.wsID, dm.ConversationID, "DM の文", tKey())
			if err != nil {
				t.Fatal(err)
			}
			ids := []int64{r, s.Message.ID, p}
			convShapeSame(t, "混ざる", w.refresh(t, w.owner, ids...), w.want(w.owner, ids...))
			hits, err := w.svc.RefreshSearch(ctx, w.owner, w.wsID, dsAgain(ids...))
			if err != nil || len(hits) != 3 {
				t.Fatal(err, len(hits))
			}
			for i, want := range []SearchConversation{{ID: w.conv, Kind: "channel"}, {ID: dm.ConversationID, Kind: "dm", Name: "ほかの人"}, {ID: w.conv, Kind: "channel"}} {
				got := hits[i].Conversation
				if got.ID != want.ID || got.Kind != want.Kind || (want.Name != "" && got.Name != want.Name) || got.IsPrivate != (want.Kind == "channel") {
					t.Errorf("%d 件目の会話：%+v", i, got)
				}
			}
			all, err := w.svc.Search(ctx, w.owner, w.wsID, dsFind(0))
			if err != nil || !slices.Equal(hitIDs(all), []int64{s.Message.ID, r, p}) {
				t.Errorf("検索：%v %v", err, hitIDs(all))
			} else if h := all.Hits[0].Conversation; h.ID != dm.ConversationID || h.Kind != "dm" || h.Name != "ほかの人" || all.Hits[1].Conversation.ID != w.conv {
				t.Errorf("検索の会話の名前：%+v", h)
			}
		}},
		{"B8", func(t *testing.T, w *dsW) { // 長い本文・特別な文字
			for _, body := range []string{convShapeOddBody, strings.Repeat("あ", 4000), "👨‍👩‍👧‍👦"} {
				id := w.put(w.owner, 0, body)
				w.everything(t, "本文", w.owner, id)
				w.check("再送", w.owner, id, nil)
			}
		}},
		{"B9", func(t *testing.T, w *dsW) { // 名前を返す人数ちょうど・＋1
			id := w.put(w.owner, 0, "人数")
			for i, u := range w.members(MaxReactionNames) {
				w.rawReact(id, u, "👍", i+1)
			}
			w.everything(t, "ちょうど", w.owner, id)
			w.check("付ける", w.owner, id, nil)
			w.rawReact(id, w.other, "👍", 5) // 同じ時刻に付いた人は、番号の順
			w.everything(t, "＋1", w.owner, id)
		}},
		{"B10", func(t *testing.T, w *dsW) { // 返信 1,000 件
			id := w.put(w.owner, 0, "親")
			w.bulk(w.other, 1000, id)
			w.everything(t, "多い返信", w.owner, id)
			w.check("付ける", w.owner, id, nil)
		}},
		{"B11", func(t *testing.T, w *dsW) { // 返信だけの並び（返信を数える相手が 0 件）
			p := w.put(w.other, 0, "親")
			a, b := w.replyMention(p, w.other, w.owner), w.reply(w.owner, p, "返信")
			convShapeSame(t, "返信だけ", w.refresh(t, w.owner, b, a), w.want(w.owner, b, a))
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			w := dsWorld(t, e, false)
			c.run(t, w)
		})
	}
}

// ---- 続けて起きる順番

func TestDetailsTimeline(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	t.Run("T1", func(t *testing.T) { // 返信が 2 件 → 親を消す → 返信を 1 つずつ消す
		t.Parallel()
		w := dsWorld(t, e, false)
		id, r := dsReplies(w, 2)
		w.everything(t, "はじめ", w.owner, id)
		w.del(id)
		w.everything(t, "親が消えた", w.owner, id)
		w.del(r[1])
		w.everything(t, "返信 1 件", w.owner, id)
		w.del(r[0])
		w.everything(t, "返信 0 件", w.owner, id)
	})
	t.Run("T2", func(t *testing.T) { // 混ぜた順：出来事を 1 つ起こすたびに、全部の道をくらべる
		for seed := range uint64(6) {
			t.Run(fmt.Sprint(seed), func(t *testing.T) {
				t.Parallel()
				w := dsWorld(t, e, seed%3 == 2)
				rng := rand.New(rand.NewPCG(seed, 90))
				var roots, all []int64
				alive := map[int64]bool{}
				people := []int64{w.owner, w.other}
				outsider := w.wsMember("外の人")
				pick := func(l []int64) int64 { return l[rng.IntN(len(l))] }
				live := func() []int64 {
					return slices.DeleteFunc(slices.Clone(all), func(id int64) bool { return !alive[id] })
				}
				for i := range 45 {
					op := rng.IntN(8)
					if len(live()) < 2 {
						op = 0
					}
					switch op {
					case 0, 1:
						id := w.put(pick(people), 0, fmt.Sprintf("本流 %d", i))
						roots, all, alive[id] = append(roots, id), append(all, id), true
					case 2, 3:
						p := pick(roots)
						if !alive[p] && w.one(`SELECT count(*) FROM messages WHERE parent_id = $1 AND deleted_at IS NULL`, p) == 0 {
							continue
						}
						id := w.put(pick(people), p, fmt.Sprintf("返信 %d", i))
						all, alive[id] = append(all, id), true
					case 4:
						w.mention(pick(live()), rng.IntN(2) == 0, people[rng.IntN(2):]...)
					case 5:
						w.check([]string{"付ける", "取消", "二度"}[rng.IntN(3)], pick(people), pick(live()), nil)
					case 6:
						id := pick(live())
						w.check([]string{"編集", "同文", "版違", "再送"}[rng.IntN(4)], w.author(id), id, nil)
					case 7:
						id := pick(live())
						w.del(id)
						alive[id] = false
					}
					look := []int64{pick(all)}
					if x := pick(all); x != look[0] {
						look = append(look, x)
					}
					if got := w.refresh(t, outsider, all...); len(got) != 0 {
						t.Errorf("外の人に %d 件返した", len(got))
					}
					w.check("取得", outsider, look[0], ErrNotFound)
					w.everything(t, fmt.Sprintf("種 %d・%d 回目（出来事 %d）", seed, i, op), pick(people), look...)
				}
			})
		}
	})
	t.Run("T3", func(t *testing.T) { // 読んでいる横で、返信が増えて消える：返信の数は、いつも 1 つの瞬間のもの
		t.Parallel()
		w := dsWorld(t, e, false)
		id := w.put(w.owner, 0, "親")
		// 返信を 2 つずつ、1 つのまとまりで増やす・減らす。だから、どの瞬間も数は偶数で、最後の返信の時刻は、0 件のときだけ空。
		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Go(func() { // 別の流れなので、w の道具（失敗すると t.Fatal）は使わず、t.Error で知らせて終わる
			for {
				select {
				case <-stop:
					return
				default:
				}
				for _, sql := range []string{convShapeBulkSQL, `UPDATE messages SET body = '', deleted_at = now(), sent_body_sha256 = NULL
					WHERE conversation_id = $1 AND user_id = $3 AND parent_id = $4 AND deleted_at IS NULL AND $2::bigint > 0`} {
					if _, err := w.pool.Exec(ctx, sql, w.conv, 2, w.other, id); err != nil {
						t.Errorf("横で書けません: %v", err)
						return
					}
				}
			}
		})
		halt := sync.OnceFunc(func() { close(stop); wg.Wait() })
		defer halt() // 途中で落ちても、書く側を止めてから終わる
		seen := map[int]bool{}
		bad := func(label string, m Message, err error) {
			seen[m.ReplyCount] = true
			if err != nil || m.ReplyCount%2 != 0 || (m.ReplyCount == 0) != (m.LastReplyAt == nil) {
				t.Errorf("%s：%v 数 %d 時刻 %v", label, err, m.ReplyCount, m.LastReplyAt)
			}
		}
		for i := 0; i < 150 || len(seen) < 2 && i < 5000; i++ {
			m, err := w.svc.Get(ctx, w.owner, w.wsID, w.conv, id)
			bad("取得", m, err)
			r, err := w.svc.AddReaction(ctx, w.owner, w.wsID, w.conv, id, "👍")
			bad("二度", r.Message, err)
			bad("読直", w.refresh(t, w.owner, id)[0], nil)
			if t.Failed() {
				break
			}
		}
		halt()
		if len(seen) < 2 {
			t.Error("数が変わるところを 1 度も見ていない")
		}
	})
	t.Run("T4", func(t *testing.T) { // 編集が鍵を持っている間に、リアクションが待つ → 返事には、両方が入っている
		w := dsWorld(t, e, false)
		id := w.put(w.owner, 0, "前の文")
		h := l65LockConv(t, w.pool, w.conv)
		if _, err := h.tx.Exec(ctx, `UPDATE messages SET body = '後の文', edited_at = now() WHERE id = $1`, id); err != nil {
			t.Fatal(err)
		}
		var got Reacted
		out := h.start(t, "リアクション", func() <-chan edOut {
			ch := make(chan edOut, 1)
			go func() {
				var err error
				got, err = w.svc.AddReaction(ctx, w.other, w.wsID, w.conv, id, "👍")
				ch <- edOut{err: err}
			}()
			return ch
		})
		h.commit(t)
		if o := <-out; o.err != nil {
			t.Fatal(o.err)
		}
		w.extra(id).reacts = []convShapeReact{{"👍", w.other, 1}}
		if got.Message.Body != "後の文" {
			t.Errorf("本文 %q", got.Message.Body)
		}
		convShapeSame(t, "返事", []Message{got.Message}, w.want(w.other, id))
	})
}

// ---- あとから足した 2 つの場面（Q-652）

func TestDetailsFound(t *testing.T) {
	e := convShapeOpen(t)
	for _, x := range []struct {
		name string
		make func(w *dsW) int64
	}{
		{"X1", func(w *dsW) int64 { // やめた人・キックされた人が付けたリアクション（人数に残り、今の名前で出る。Q-146）
			a, b := w.member("やめる人"), w.member("キックされる人")
			id := w.put(w.owner, 0, "親")
			w.react(id, a, "👍")
			w.react(id, b, "👍")
			w.react(id, w.other, "👍")
			w.gone(a, "left")
			w.gone(b, "kicked")
			w.exec(`UPDATE users SET display_name = 'やめたあとの名前' WHERE id = $1`, a)
			return id
		}},
		{"X2", func(w *dsW) int64 { // 宛先の人が、ここではやめて、ほかのワークスペースではメンバー（「今はいない」のまま）
			u := w.member("やめる人")
			id := w.put(w.owner, 0, "親")
			w.mention(id, false, u, w.other)
			c := tNewChat(w.t, w.ws, w.pool)
			tJoinWorkspace(w.t, w.pool, c.wsID, u)
			w.gone(u, "left")
			return id
		}},
	} {
		t.Run(x.name, func(t *testing.T) {
			t.Parallel()
			for _, path := range dsPaths {
				t.Run(path, func(t *testing.T) {
					w := dsWorld(t, e, false)
					w.check(path, w.owner, x.make(w), nil)
				})
			}
		})
	}
}
