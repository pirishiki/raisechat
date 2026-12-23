package message

// 会話の列を開く読みを 1 つの文にしたこと（DB 設計書の 5.5・Q-593）の、作りの側の確かめ。
//   - 分けて読んでいたとき（convread_apart_test.go）と、いつも同じ答えになる（Z7。出来事を混ぜた順で）
//   - 書く側と同時に動かしても、番号とメッセージが同じ瞬間のもの（Z7・M1）
//   - DB へ送る文は 1 つだけで、読むだけ。断る人には、DB がメッセージを返さない（Z1・Z2・M2）
//   - 読めるかの答えが、AccessOf・入り口の確かめ・この読みで同じ（Z4）
//   - 引数の値を見ない計画でも、見る計画でも同じ（Z6）
//   - 通信がどこで切れても・離れても・DB が断っても、「見つかりません」や途中までの一覧にならず、接続も残らない（表 7）
// 場面の表は conv_viewer_test.go・conv_event_test.go・conv_shape_test.go にある。

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// crAsk は、読み 1 回の頼み方。
type crAsk struct {
	op                      convShapeOp
	user, ws, conv, par, at int64
}

func (a crAsk) String() string {
	return fmt.Sprintf("%s（人 %d・会話 %d・親 %d・番号 %d）", convShapeOpNames[a.op], a.user, a.conv, a.par, a.at)
}

// crRead は、製品の読み方で読む。
func crRead(ctx context.Context, svc *Service, a crAsk) (any, error) {
	switch a.op {
	case convShapeLatest:
		return svc.Latest(ctx, a.user, a.ws, a.conv)
	case convShapeAround:
		return svc.Around(ctx, a.user, a.ws, a.conv, a.at)
	case convShapeBefore:
		return svc.Before(ctx, a.user, a.ws, a.conv, a.at)
	case convShapeAfter:
		return svc.After(ctx, a.user, a.ws, a.conv, a.at)
	case convShapeThread:
		return svc.Thread(ctx, a.user, a.ws, a.conv, a.par)
	case convShapeThreadAround:
		return svc.ThreadAround(ctx, a.user, a.ws, a.conv, a.par, a.at)
	case convShapeThreadBefore:
		return svc.ThreadBefore(ctx, a.user, a.ws, a.conv, a.par, a.at)
	case convShapeThreadAfter:
		return svc.ThreadAfter(ctx, a.user, a.ws, a.conv, a.par, a.at)
	default:
		return svc.Changes(ctx, a.user, a.ws, a.conv, a.at)
	}
}

// crApart は、手本（分けて読む）で読む。
func crApart(ctx context.Context, pool *pgxpool.Pool, a crAsk) (any, error) {
	kinds := map[convShapeOp]readKind{convShapeLatest: readLatest, convShapeAround: readAround, convShapeBefore: readBefore, convShapeAfter: readAfter,
		convShapeThread: readLatest, convShapeThreadAround: readAround, convShapeThreadBefore: readBefore, convShapeThreadAfter: readAfter}
	switch {
	case a.op == convShapeChanges:
		return apartChanges(ctx, pool, a.user, a.ws, a.conv, a.at)
	case a.op.thread():
		return apartReadThread(ctx, pool, a.user, a.ws, a.conv, a.par, kinds[a.op], a.at)
	default:
		return apartReadIn(ctx, pool, a.user, a.ws, a.conv, 0, kinds[a.op], a.at, nil)
	}
}

// crKinds は、答えにどんなものが入っていたか（混ぜた順の確かめが、本当にいろいろな答えをくらべたことを見るため）。
func crKinds(got any, err error) []string {
	if err != nil {
		return []string{"断り：" + err.Error()}
	}
	var out []string
	add := func(yes bool, name string) {
		if yes {
			out = append(out, name)
		}
	}
	var msgs []Message
	switch p := got.(type) {
	case Page:
		msgs = p.Messages
		add(p.HasOlder, "古い分がある")
		add(p.HasNewer, "新しい分がある")
		add(p.ReadSeq != nil, "どこまで読んだか")
		add(p.DMPartner != nil && p.DMPartner.Active, "DM の相手（今のメンバー）")
		add(p.DMPartner != nil && !p.DMPartner.Active, "DM の相手（いなくなった）")
	case ThreadPage:
		msgs = append([]Message{p.Parent}, p.Messages...)
		add(p.HasOlder, "スレッドの古い分がある")
		add(p.HasNewer, "スレッドの新しい分がある")
		add(p.Parent.Deleted, "削除済みの親")
	case ChangePage:
		msgs = p.Messages
		add(p.HasMore, "変わった分の続き")
		for i := 1; i < len(msgs); i++ {
			add(msgs[i].ChangeSeq == msgs[i-1].ChangeSeq, "同じ番号の 2 行")
		}
	}
	for _, m := range msgs {
		add(len(m.Reactions) > 1, "リアクション 2 種")
		add(len(m.Mentions) > 1, "宛先 2 人")
		add(slices.ContainsFunc(m.Mentions, func(u MentionUser) bool { return !u.Active }), "いなくなった宛先")
		add(m.ReplyMentionsMe, "返信の自分宛て")
		add(len(m.Attachments) > 1, "添付 2 つ")
		add(m.MentionsChannel, "@channel")
	}
	return out
}

var crAllKinds = []string{
	"断り：" + ErrNotFound.Error(), "断り：" + ErrDeleted.Error(), "断り：" + ErrMessageNotFound.Error(),
	"古い分がある", "新しい分がある", "どこまで読んだか", "DM の相手（今のメンバー）", "DM の相手（いなくなった）",
	"スレッドの古い分がある", "スレッドの新しい分がある", "削除済みの親", "変わった分の続き", "同じ番号の 2 行",
	"リアクション 2 種", "宛先 2 人", "いなくなった宛先", "返信の自分宛て", "添付 2 つ", "@channel",
}

// Z7：出来事を混ぜた順で起こし、1 つごとに、いろいろな人・読み方で、手本と同じ答えかを見る。
// 種を決めた 4 本では、合わせて、どの出来事・どの種類の答えも本当に起きたことまで見る。
// 毎回ちがう種の 1 本は、新しい順番を探すため（種は記録に出る）。
func TestConvReadAgreesWithReadingApart(t *testing.T) {
	var mu sync.Mutex
	total := map[string]int{}
	t.Run("歩く", func(t *testing.T) {
		for _, seed := range []uint64{1, 2, 3, 4} {
			t.Run(fmt.Sprintf("種%d", seed), func(t *testing.T) {
				t.Parallel()
				counts := crWalk(t, seed)
				mu.Lock()
				defer mu.Unlock()
				for k, n := range counts {
					total[k] += n
				}
			})
		}
		t.Run("毎回ちがう種", func(t *testing.T) {
			t.Parallel()
			crWalk(t, rand.Uint64())
		})
	})
	if t.Failed() {
		return
	}
	for _, k := range crAllKinds {
		total[k] += 0 // 1 回も出なかった答えも、下で見つける
	}
	for k, n := range total {
		if n == 0 {
			t.Errorf("「%s」が 1 回も起きなかった（確かめになっていない）: %v", k, total)
		}
	}
}

// crWalk は、種で決まる順に出来事を 120 回起こし、1 つごとにくらべる。返すのは、出来事の成功の数と、答えの種類の数。
func crWalk(t *testing.T, seed uint64) map[string]int {
	e := convShapeOpen(t)
	ctx := context.Background()
	t.Logf("種 %d", seed)
	rnd := rand.New(rand.NewPCG(seed, 0))
	chs, inv := channel.NewService(e.pool), invite.NewService(e.pool)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}

	// 人は、オーナー 1・メンバー 4・まだ入っていない 1。会話は、全員のチャンネル・パブリック・プライベート・DM 2 つ。
	owner := tNewUser(t, e.pool)
	made, err := e.ws.Create(ctx, owner, "混ぜる", tKey())
	must(err)
	wsID := made.Workspace.ID
	people := []int64{owner}
	for range 5 {
		people = append(people, tNewUser(t, e.pool))
	}
	for _, p := range people[1:5] {
		tJoinWorkspace(t, e.pool, wsID, p)
		tJoinConversation(t, e.pool, made.GeneralConversationID, p)
	}
	var logins []string
	for _, p := range people {
		var s string
		must(e.pool.QueryRow(ctx, `SELECT login_id FROM users WHERE id = $1`, p).Scan(&s))
		logins = append(logins, s)
	}
	convs := []int64{made.GeneralConversationID}
	for _, private := range []bool{false, true} {
		c, err := chs.Create(ctx, owner, wsID, fmt.Sprintf("ch%v", private), "", private, tKey())
		must(err)
		tJoinConversation(t, e.pool, c.Channel.ID, people[1])
		tJoinConversation(t, e.pool, c.Channel.ID, people[2])
		convs = append(convs, c.Channel.ID)
	}
	for _, p := range [][2]int{{0, 1}, {2, 3}} {
		d, err := e.ws.StartDM(ctx, people[p[0]], wsID, people[p[1]])
		must(err)
		convs = append(convs, d.ConversationID)
	}
	// 区切り（50 件）をまたぐように、はじめから多めに入れておく：会話ごとに発言 45〜60 件、1 つのスレッドに返信 55 件、変わった番号も 48 個。
	// 会話ごとの「決まったスレッドの親」は、よく選ばれるように覚えておく。
	hot := map[int64]int64{}
	for i, c := range convs {
		w := &convShapeW{convShapeEnv: e, t: t, wsID: wsID, conv: c, owner: owner, ex: map[int64]*convShapeExtra{}}
		author := people[[]int{1, 1, 1, 1, 2}[i]]
		ids := w.bulk(author, 45+i*4, 0)
		hot[c] = ids[len(ids)-3]
		w.bulk(author, 55, hot[c])
		w.bumpEach(ids[:44]...)
	}

	pickIDs := func(sql string, args ...any) []int64 {
		rows, err := e.pool.Query(ctx, sql, args...)
		must(err)
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		must(err)
		return ids
	}
	one := func(ids []int64) int64 {
		if len(ids) == 0 {
			return 0
		}
		return ids[rnd.IntN(len(ids))]
	}
	// recent は、会話の新しめのメッセージ 1 つ（読みの範囲に入りやすいように）。cond は、コードに書いた条件だけ。
	recent := func(conv int64, cond string) int64 {
		return one(pickIDs(`SELECT id FROM messages WHERE conversation_id = $1 AND `+cond+` ORDER BY id DESC LIMIT 12`, conv))
	}
	root := func(conv int64) int64 {
		if rnd.IntN(2) == 0 {
			return hot[conv]
		}
		return recent(conv, `parent_id IS NULL`)
	}
	mentions := func() (string, MentionInput) {
		var in MentionInput
		body := "宛先"
		for range rnd.IntN(4) {
			l := logins[rnd.IntN(len(logins))]
			if !slices.Contains(in.IDs, l) {
				in.IDs, body = append(in.IDs, l), body+" @"+l
			}
		}
		if rnd.IntN(5) == 0 {
			in.Channel, body = true, body+" @channel"
		}
		return body, in
	}
	author := func(id int64) (user, version int64) {
		must(e.pool.QueryRow(ctx, `SELECT COALESCE(max(user_id), 0), COALESCE(max(change_seq), 0) FROM messages WHERE id = $1`, id).Scan(&user, &version))
		return user, version
	}
	in := func(conv int64) int64 {
		return one(pickIDs(`SELECT user_id FROM conversation_members WHERE conversation_id = $1 ORDER BY user_id`, conv))
	}
	exec := func(sql string, args ...any) error {
		tag, err := e.pool.Exec(ctx, sql, args...)
		if err == nil && tag.RowsAffected() == 0 {
			return errors.New("何も変わらなかった")
		}
		return err
	}
	emojis := []string{"👍", "🎉", "😀", "😁"}
	// 出来事。conv は、その回に選んだ会話。断られるもの（やめた人の送信など）もそのまま試す。
	ops := []struct {
		name   string
		weight int
		run    func(conv int64) error
	}{
		{"発言する", 4, func(c int64) error {
			body, m := mentions()
			_, err := e.svc.SendWith(ctx, in(c), wsID, c, body, tKey(), m)
			return err
		}},
		{"返信する", 5, func(c int64) error {
			body, m := mentions()
			_, err := e.svc.ReplyWith(ctx, in(c), wsID, c, root(c), body, tKey(), m)
			return err
		}},
		{"添付を送る", 2, func(c int64) error {
			u := in(c)
			var ids []int64
			for range 1 + rnd.IntN(3) {
				a, err := e.svc.Upload(ctx, u, wsID, c, UploadInput{FileName: "p.png", Body: strings.NewReader(string(atcPNG(4, 3)))})
				if err != nil {
					return err
				}
				ids = append(ids, a.ID)
			}
			slices.Reverse(ids)
			parent := int64(0)
			if rnd.IntN(2) == 0 {
				parent = root(c)
			}
			_, err := e.svc.SendWithAttachments(ctx, u, wsID, c, parent, "", tKey(), ids, MentionInput{})
			return err
		}},
		{"編集する", 4, func(c int64) error {
			id := recent(c, `deleted_at IS NULL`)
			u, v := author(id)
			body, m := mentions()
			_, err := e.svc.EditWith(ctx, u, wsID, c, id, fmt.Sprintf("%s %d", body, rnd.IntN(1000)), v, m)
			return err
		}},
		{"発言を削除する", 2, func(c int64) error {
			id := recent(c, `parent_id IS NULL AND deleted_at IS NULL`)
			u, _ := author(id)
			_, err := e.svc.Delete(ctx, u, wsID, c, id)
			return err
		}},
		{"返信を削除する", 4, func(c int64) error {
			id := recent(c, `parent_id IS NOT NULL AND deleted_at IS NULL`)
			u, _ := author(id)
			_, err := e.svc.Delete(ctx, u, wsID, c, id)
			return err
		}},
		{"リアクションする", 6, func(c int64) error {
			_, err := e.svc.AddReaction(ctx, in(c), wsID, c, recent(c, `deleted_at IS NULL`), emojis[rnd.IntN(len(emojis))])
			return err
		}},
		{"リアクションを取り消す", 2, func(c int64) error {
			var id, u int64
			var em string
			if err := e.pool.QueryRow(ctx, `SELECT r.message_id, r.user_id, r.emoji FROM reactions r JOIN messages m ON m.id = r.message_id
			      WHERE m.conversation_id = $1 ORDER BY r.message_id, r.user_id, r.emoji OFFSET $2 LIMIT 1`, c, rnd.IntN(4)).Scan(&id, &u, &em); err != nil {
				return err
			}
			_, err := e.svc.RemoveReaction(ctx, u, wsID, c, id, em)
			return err
		}},
		// 同じ時刻のリアクション（ふつうの操作だけでは作れないので、時刻を直す）。
		{"リアクションの時刻をそろえる", 1, func(c int64) error {
			return exec(`UPDATE reactions SET created_at = '2026-01-01' WHERE created_at <> '2026-01-01' AND message_id IN (SELECT id FROM messages WHERE conversation_id = $1)`, c)
		}},
		{"最後の返信の時刻を逆にする", 1, func(c int64) error {
			return exec(`UPDATE messages SET created_at = created_at - interval '1 hour' WHERE id = $1`, recent(c, `parent_id IS NOT NULL`))
		}},
		{"既読にする", 2, func(c int64) error {
			_, err := e.svc.Read(ctx, in(c), wsID, c, one(pickIDs(`SELECT seq FROM messages WHERE conversation_id = $1 ORDER BY seq`, c)))
			return err
		}},
		{"チャンネルに入る", 2, func(c int64) error { _, err := chs.Join(ctx, people[rnd.IntN(6)], wsID, c); return err }},
		{"チャンネルから抜ける", 2, func(c int64) error { _, err := chs.Leave(ctx, in(c), wsID, c); return err }},
		{"キックする", 1, func(int64) error {
			_, err := e.ws.Kick(ctx, owner, wsID, people[1+rnd.IntN(5)], tKey())
			return err
		}},
		{"やめる", 1, func(int64) error { _, err := e.ws.Leave(ctx, people[1+rnd.IntN(5)], wsID, tKey()); return err }},
		{"リンクで入る・入り直す", 3, func(int64) error {
			c, err := inv.Create(ctx, owner, wsID, tKey())
			must(err)
			away := pickIDs(`SELECT id FROM users u WHERE id = ANY($2) AND NOT EXISTS (SELECT 1 FROM workspace_members m
				WHERE m.workspace_id = $1 AND m.user_id = u.id AND m.status = 'active') ORDER BY id`, wsID, people)
			joinErr := errors.New("みんな入っている")
			if len(away) > 0 {
				_, joinErr = inv.Join(ctx, one(away), c.Invite.Token)
			}
			must(inv.Revoke(ctx, owner, wsID, c.Invite.ID))
			return joinErr
		}},
		{"表示名を変える", 1, func(int64) error {
			return exec(`UPDATE users SET display_name = $2 WHERE id = $1`, people[rnd.IntN(6)], fmt.Sprintf("名前%d", rnd.IntN(9)))
		}},
	}
	seen := map[string]int{"チャンネルを削除する": 0}
	var bag []int
	for i, op := range ops {
		seen[op.name] = 0
		for range op.weight {
			bag = append(bag, i)
		}
	}
	const steps = 120
	for step := range steps {
		conv := convs[rnd.IntN(len(convs))]
		name := "チャンネルを削除する"
		if step == steps-20 { // 削除は、終わりのほうで 1 回だけ（早いと、そのあとの出来事が起きない）
			conv = convs[1]
			_, err := chs.Delete(ctx, owner, wsID, conv)
			must(err)
			seen[name]++
		} else {
			op := ops[bag[rnd.IntN(len(bag))]]
			name = op.name
			if op.run(conv) == nil {
				seen[name]++
			}
		}

		// 12 個の頼み方を選ぶ（先に全部決める。乱数は 1 本の流れでだけ使う）。半分は、いま変わった会話。
		asks := make([]crAsk, 12)
		for i := range asks {
			a := crAsk{op: convShapeOp(rnd.IntN(int(convShapeChanges) + 1)), user: people[rnd.IntN(6)], ws: wsID, conv: conv}
			if i%2 == 1 {
				a.conv = convs[rnd.IntN(len(convs))]
			}
			switch rnd.IntN(8) {
			case 0:
				a.par = recent(convs[rnd.IntN(len(convs))], `true`) // ほかの会話のもの・返信のこともある
			case 1:
				a.par = int64(rnd.IntN(3)) - 1 // 0 以下・ない番号
			default:
				a.par = root(a.conv)
			}
			switch rnd.IntN(6) {
			case 0:
				a.at = int64(rnd.IntN(3)) // 0・1・2
			case 1:
				a.at = convViewerNoID // 最後より大きい
			default:
				if a.op == convShapeChanges {
					a.at = one(pickIDs(`SELECT change_seq FROM messages WHERE conversation_id = $1 ORDER BY id`, a.conv))
				} else {
					a.at = one(pickIDs(`SELECT seq FROM messages WHERE conversation_id = $1 ORDER BY id`, a.conv))
				}
			}
			asks[i] = a
		}
		type answer struct {
			want, got       any
			wantErr, gotErr error
		}
		answers := make([]answer, len(asks))
		var wg sync.WaitGroup
		slots := make(chan struct{}, 3) // 同時に読むのは 3 本まで（5 つの種が並んで動くので、DB の接続を使いすぎない）
		for i, a := range asks {
			wg.Go(func() {
				slots <- struct{}{}
				defer func() { <-slots }()
				answers[i].want, answers[i].wantErr = crApart(ctx, e.pool, a)
				answers[i].got, answers[i].gotErr = crRead(ctx, e.svc, a)
			})
		}
		wg.Wait()
		for i, r := range answers {
			if !errors.Is(r.gotErr, r.wantErr) || !reflect.DeepEqual(r.got, r.want) {
				t.Fatalf("%d 回目「%s」のあと、%s の答えがちがう（種 %d）\n1 つの文: %+v, %v\n分けて読む: %+v, %v",
					step, name, asks[i], seed, r.got, r.gotErr, r.want, r.wantErr)
			}
			if r.gotErr != nil && !reflect.ValueOf(r.got).IsZero() {
				t.Fatalf("断ったのに中身を返した（M2）: %+v", r.got)
			}
			for _, k := range crKinds(r.got, r.gotErr) {
				seen[k]++
			}
		}
	}
	return seen
}

// Z7・M1：書く側と同時に読んでも、番号とメッセージが同じ瞬間のもの。
// 書く側は、発言・返信・編集だけを続ける（どれも、会話の番号を 1 つずつ進める）。だから、1 つの瞬間なら、次がいつも成り立つ：
//   - 本流の「開く」と「後」：一番新しい発言か返信の番号＝last_seq。スレッドの「開く」：親の返信の数＝返信の番号から分かる数
//   - 変わった分：続きがなければ、最後の行の変わった番号＝last_change
func TestConvReadIsOneMoment(t *testing.T) {
	e := convShapeOpen(t)
	w := e.channel(t)
	ctx := context.Background()
	// 会話 a は発言だけ、会話 b は返信だけ、会話 c は編集だけ（番号と中身を、そのままくらべられるように分ける）。
	rootsOnly := w.conv
	repliesOnly, editsOnly := tAddChannel(t, e.pool, w.wsID), tAddChannel(t, e.pool, w.wsID)
	for _, c := range []int64{repliesOnly, editsOnly} {
		tJoinConversation(t, e.pool, c, w.owner)
	}
	send := func(conv, parent int64) Message {
		s, err := w.svc.Reply(ctx, w.owner, w.wsID, conv, parent, "b", tKey())
		if parent == 0 {
			s, err = w.svc.Send(ctx, w.owner, w.wsID, conv, "b", tKey())
		}
		if err != nil {
			t.Error(err)
		}
		return s.Message
	}
	send(rootsOnly, 0)
	parent, target := send(repliesOnly, 0), send(editsOnly, 0)

	stop := make(chan struct{})
	var writers, readers sync.WaitGroup
	var writes [3]atomic.Int64
	write := func(i int, f func(n int64)) {
		writers.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
					f(writes[i].Add(1))
				}
			}
		})
	}
	write(0, func(int64) { send(rootsOnly, 0) })
	write(1, func(int64) { send(repliesOnly, parent.ID) })
	version := target.ChangeSeq
	write(2, func(n int64) {
		ed, err := w.svc.Edit(ctx, w.owner, w.wsID, editsOnly, target.ID, fmt.Sprintf("e%d", n), version)
		if err != nil {
			t.Error(err)
			return
		}
		version = ed.Message.ChangeSeq
	})

	const reads, wantWrites = 250, 20
	// 読む側は、250 回読み、かつ、書く側がどれも 20 回進むまで続ける（回数だけで止めると、書きこみの遅い PC で、重なりの確かめにならない）。
	enough := func() bool {
		return !slices.ContainsFunc([]int{0, 1, 2}, func(i int) bool { return writes[i].Load() <= wantWrites })
	}
	giveUp := testwait.Context(t)
	last := func(l []Message) Message {
		if len(l) == 0 {
			return Message{}
		}
		return l[len(l)-1]
	}
	read := func(f func() string) {
		readers.Go(func() {
			for i := 0; i < reads || !enough(); i++ {
				if giveUp.Err() != nil {
					t.Error("書く側が進まない")
					return
				}
				if bad := f(); bad != "" {
					t.Error(bad)
					return
				}
			}
		})
	}
	read(func() string {
		p, err := w.svc.Latest(ctx, w.owner, w.wsID, rootsOnly)
		if err != nil || last(p.Messages).Seq != p.LastSeq {
			return fmt.Sprintf("開く：最後の発言 %d・last_seq %d・%v", last(p.Messages).Seq, p.LastSeq, err)
		}
		q, err := w.svc.After(ctx, w.owner, w.wsID, rootsOnly, p.LastSeq-1)
		if err != nil || (!q.HasNewer && last(q.Messages).Seq != q.LastSeq) {
			return fmt.Sprintf("後：最後の発言 %d・last_seq %d・%v", last(q.Messages).Seq, q.LastSeq, err)
		}
		return ""
	})
	read(func() string {
		p, err := w.svc.Thread(ctx, w.owner, w.wsID, repliesOnly, parent.ID)
		// 親が 1 番、返信が 2 番から続く。返信が入ると、親の変わった番号も同じまとまりで進む。
		if err != nil || int64(p.Parent.ReplyCount) != p.LastSeq-1 || (p.LastSeq > 1 && last(p.Messages).Seq != p.LastSeq) ||
			p.Parent.ChangeSeq != p.LastChange {
			return fmt.Sprintf("スレッド：返信の数 %d・最後の返信 %d・last_seq %d・親の番号 %d・last_change %d・%v",
				p.Parent.ReplyCount, last(p.Messages).Seq, p.LastSeq, p.Parent.ChangeSeq, p.LastChange, err)
		}
		return ""
	})
	read(func() string {
		c, err := w.svc.Changes(ctx, w.owner, w.wsID, editsOnly, 0)
		if err != nil || last(c.Messages).ChangeSeq != c.LastChange {
			return fmt.Sprintf("変わった分：最後の行 %d・last_change %d・%v", last(c.Messages).ChangeSeq, c.LastChange, err)
		}
		return ""
	})
	readers.Wait()
	close(stop)
	writers.Wait()
	t.Logf("書いた数 %d・%d・%d、読んだ数 %d 以上ずつ", writes[0].Load(), writes[1].Load(), writes[2].Load(), reads)
}

// crTracer は、DB へ送った文を覚える（1 つずつの文と、まとめて送る Batch の両方）。
type crTracer struct {
	mu   sync.Mutex
	sqls []string
	args []any // 最後の文に渡した値
	rows int64 // 最後の文で、DB が返した行の数

	started chan struct{} // 接続を取りに行くたびに知らせる（nil なら知らせない）
}

func (tr *crTracer) reset() {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.sqls = nil
}

func (tr *crTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.sqls, tr.args = append(tr.sqls, data.SQL), data.Args
	return ctx
}
func (tr *crTracer) TraceQueryEnd(_ context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.rows = data.CommandTag.RowsAffected()
}
func (tr *crTracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchStartData) context.Context {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.sqls = append(tr.sqls, "BATCH")
	return ctx
}
func (tr *crTracer) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}
func (tr *crTracer) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData)     {}
func (tr *crTracer) TraceAcquireStart(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireStartData) context.Context {
	select {
	case tr.started <- struct{}{}:
	default:
	}
	return ctx
}
func (tr *crTracer) TraceAcquireEnd(context.Context, *pgxpool.Pool, pgxpool.TraceAcquireEndData) {}

// crPool は、設定を変えた別の束を作る（製品と同じ見張りも付ける）。
func crPool(t *testing.T, change func(*pgxpool.Config)) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	change(cfg)
	// 空いていた接続の確かめ（ping）をしない（通信を切る・離れるテストの数え方に混ざる）。
	cfg.ShouldPing = func(context.Context, pgxpool.ShouldPingParams) bool { return false }
	sqlwatch.Attach(cfg)
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// crScene は、全部の付ける情報がある会話と、いろいろな立場の人。
type crScene struct {
	w                                         *convShapeW
	parent                                    int64
	member, reader, outsider, never, left     int64
	public, private, deleted, dm, otherDM, no int64
}

func crNewScene(t *testing.T, e *convShapeEnv) crScene {
	t.Helper()
	ctx := context.Background()
	w := e.channel(t)
	s := crScene{w: w, member: w.owner, reader: w.wsMember("のぞく人"), outsider: w.wsMember("外の人"), never: tNewUser(t, e.pool), no: convViewerNoID}
	s.left = w.member("やめた人")
	s.public = w.conv
	w.exec(`UPDATE conversations SET is_private = false WHERE id = $1`, w.conv)
	root := w.send(w.owner, "発言")
	s.parent = root
	w.sendAtt(w.other, root, "返信", []Attachment{w.upload(w.other, atcPNG(4, 3), "a.png"), w.upload(w.other, atcPNG(5, 3), "b.png")})
	w.mention(w.reply(w.other, root, "宛先つき"), false, w.owner, w.other)
	for _, em := range []string{"👍", "🎉"} {
		w.react(root, w.other, em)
		w.react(root, s.left, em)
	}
	w.mention(root, true, w.owner, w.other)
	w.edit(w.send(w.owner, "次の発言"), "編集した")
	w.gone(s.left, "left")

	s.private, s.deleted = tAddChannel(t, e.pool, w.wsID), tAddChannel(t, e.pool, w.wsID)
	for _, c := range []int64{s.private, s.deleted} {
		tJoinConversation(t, e.pool, c, w.owner)
		crTalk(t, w, w.owner, c)
	}
	w.exec(`UPDATE conversations SET deleted_at = now() WHERE id = $1`, s.deleted)
	for _, p := range []struct {
		id   *int64
		a, b int64
	}{{&s.dm, w.owner, w.other}, {&s.otherDM, w.other, s.reader}} {
		d, err := e.ws.StartDM(ctx, p.a, w.wsID, p.b)
		if err != nil {
			t.Fatal(err)
		}
		crTalk(t, w, p.a, d.ConversationID)
		*p.id = d.ConversationID
	}
	return s
}

// crTalk は、発言 3 つと、1 つ目への返信 2 つを入れ、1 つ目を編集する。
// 断る会話でも、どの読みにも 2 行以上あるようにする（1 行だと、DB が中身を返してしまっても、会話の 1 行だけのときと数が同じになる）。
func crTalk(t *testing.T, w *convShapeW, user, conv int64) {
	t.Helper()
	ctx := context.Background()
	var ids []int64
	for i := range 5 {
		parent := int64(0)
		if i == 1 || i == 2 { // 番号 5 より前にも、発言と返信が 2 つずつ入るように
			parent = ids[0]
		}
		var sent Sent
		var err error
		if parent == 0 {
			sent, err = w.svc.Send(ctx, user, w.wsID, conv, "中身", tKey())
		} else {
			sent, err = w.svc.Reply(ctx, user, w.wsID, conv, parent, "返信", tKey())
		}
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, sent.Message.ID)
	}
	for _, i := range []int{0, 3} {
		var version int64
		if err := w.pool.QueryRow(ctx, `SELECT change_seq FROM messages WHERE id = $1`, ids[i]).Scan(&version); err != nil {
			t.Fatal(err)
		}
		if _, err := w.svc.Edit(ctx, user, w.wsID, conv, ids[i], "直した", version); err != nil {
			t.Fatal(err)
		}
	}
}

// asks は、9 つの読みの頼み方（親は、その会話の一番古い本流）。
func (s crScene) asks(user, conv int64) []crAsk {
	s.w.t.Helper()
	parent := s.w.one(`SELECT COALESCE(min(id), 1) FROM messages WHERE conversation_id = $1 AND parent_id IS NULL`, conv)
	var out []crAsk
	for op := convShapeLatest; op <= convShapeChanges; op++ {
		a := crAsk{op: op, user: user, ws: s.w.wsID, conv: conv, par: parent}
		if op == convShapeAround || op == convShapeBefore || op == convShapeThreadAround || op == convShapeThreadBefore {
			a.at = 5
		}
		out = append(out, a)
	}
	return out
}

// Z1・Z2・M2：どの読み・どの立場の人でも、DB へ送るのは 1 つの文だけで、読むだけ。
// 読めない人には、DB がメッセージの行を返さない（会話の 1 行だけか、0 行）。返しても Go の側が断るので、
// 答えだけを見ていると崩れに気づけない。だから、返った行の数を見る。
func TestConvReadSendsOneStatement(t *testing.T) {
	e := convShapeOpen(t)
	s := crNewScene(t, e)
	tr := &crTracer{}
	svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.Tracer = tr }))
	ctx := context.Background()
	for _, c := range []struct {
		name       string
		user, conv int64
		want       error
		rows       int64 // 断るとき、DB が返す行の数
	}{
		{"入っている人", s.member, s.public, nil, 0},
		{"のぞいている人", s.reader, s.public, nil, 0},
		{"DM の人", s.member, s.dm, nil, 0},
		{"入っていないプライベート", s.outsider, s.private, ErrNotFound, 1},
		{"ほかの 2 人の DM", s.member, s.otherDM, ErrNotFound, 1},
		{"削除されたチャンネル", s.member, s.deleted, ErrDeleted, 1},
		{"やめた人", s.left, s.public, ErrNotFound, 0},
		{"入ったことがない人", s.never, s.public, ErrNotFound, 0},
		{"ない会話", s.member, s.no, ErrNotFound, 0},
	} {
		for _, a := range s.asks(c.user, c.conv) {
			t.Run(c.name+"/"+convShapeOpNames[a.op], func(t *testing.T) {
				tr.reset()
				if _, err := crRead(ctx, svc, a); !errors.Is(err, c.want) {
					t.Fatalf("err = %v、ほしいのは %v", err, c.want)
				}
				tr.mu.Lock()
				defer tr.mu.Unlock()
				if c.want != nil && tr.rows != c.rows {
					t.Errorf("断るのに、DB が %d 行返した、ほしいのは %d 行", tr.rows, c.rows)
				}
				if len(tr.sqls) != 1 {
					t.Fatalf("DB へ %d 回送った、ほしいのは 1 回:\n%s", len(tr.sqls), strings.Join(tr.sqls, "\n---\n"))
				}
				tx, err := e.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = tx.Rollback(ctx) }()
				if _, err := tx.Exec(ctx, tr.sqls[0], tr.args...); err != nil {
					t.Errorf("読むだけのまとまりで送れない文になった: %v", err)
				}
			})
		}
	}
}

// Z4：読めるかの答えが、AccessOf・入り口の確かめ（entryCheck）・会話の列の読みで同じ。
func TestConvReadAccessAgrees(t *testing.T) {
	e := convShapeOpen(t)
	s := crNewScene(t, e)
	ctx := context.Background()
	seen := map[channel.Access]int{}
	for _, user := range []int64{s.member, s.w.other, s.reader, s.outsider, s.never, s.left} {
		for _, conv := range []int64{s.public, s.private, s.deleted, s.dm, s.otherDM, s.no} {
			access, err := channel.AccessOf(ctx, e.pool, user, s.w.wsID, conv)
			if err != nil {
				t.Fatal(err)
			}
			seen[access]++
			st, err := entryCheck(ctx, e.pool, user, s.w.wsID, conv, s.parent, "👍")
			if err != nil || st.access != access {
				t.Errorf("人 %d・会話 %d：entryCheck = %v, %v、AccessOf = %v", user, conv, st.access, err, access)
			}
			want := accessWriteErr(access)
			if access == channel.AccessReader {
				want = nil
			}
			for _, a := range s.asks(user, conv) {
				if _, err := crRead(ctx, e.svc, a); !errors.Is(err, want) {
					t.Errorf("%s：%v、AccessOf からのほしい答えは %v", a, err, want)
				}
			}
		}
	}
	for _, a := range []channel.Access{channel.AccessNone, channel.AccessReader, channel.AccessMember, channel.AccessDeleted} {
		if seen[a] == 0 {
			t.Errorf("答え %v が 1 回も出なかった: %v", a, seen)
		}
	}
}

// Z10：DM の相手・宛先の人が、ほかのワークスペースにもいる。発言は 1 回、相手と宛先も 1 人だけ返り、
// 「今のメンバーか」は、この会話のワークスペースで決まる（席を引く条件からワークスペースを落とすと、行が 2 つになるか、印がちがう）。
func TestConvReadPeopleInOtherWorkspaces(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	for _, dm := range []bool{false, true} {
		for _, here := range []string{"active", "left", "kicked"} {
			for _, there := range []string{"active", "left", "kicked"} {
				t.Run(fmt.Sprintf("DM %v・ここでは %s・ほかでは %s", dm, here, there), func(t *testing.T) {
					w := e.channel(t)
					if dm {
						w = e.dmWorld(t)
					}
					made, err := e.ws.Create(ctx, w.owner, "二つ目", tKey())
					if err != nil {
						t.Fatal(err)
					}
					tJoinWorkspace(t, e.pool, made.Workspace.ID, w.other)
					parent := w.send(w.owner, "親")
					reply := w.reply(w.owner, parent, "返信")
					w.mention(parent, false, w.other)
					w.mention(reply, false, w.other)
					w.bump(parent, reply)
					set := func(ws int64, status string) {
						w.exec(`UPDATE workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2`, ws, w.other, status)
					}
					set(w.wsID, here)
					set(made.Workspace.ID, there)

					for op := convShapeLatest; op <= convShapeChanges; op++ {
						a := crAsk{op: op, user: w.owner, ws: w.wsID, conv: w.conv, par: parent}
						want := []int64{parent}
						switch {
						case op == convShapeBefore || op == convShapeThreadBefore:
							a.at = convViewerNoID
						case op == convShapeAround || op == convShapeThreadAround:
							a.at = w.seqOf(parent)
						}
						if op.thread() || op == convShapeChanges {
							want = []int64{parent, reply}
						}
						got, err := crRead(ctx, e.svc, a)
						if err != nil {
							t.Fatalf("%s：%v", a, err)
						}
						var list []Message
						var partner *DMPartner
						switch p := got.(type) {
						case Page:
							list, partner = p.Messages, p.DMPartner
						case ThreadPage:
							list = append([]Message{p.Parent}, p.Messages...)
						case ChangePage:
							list = p.Messages
						}
						ids := []int64{}
						for _, m := range list {
							ids = append(ids, m.ID)
							if len(m.Mentions) != 1 || m.Mentions[0].ID != w.other || m.Mentions[0].Active != (here == "active") {
								t.Errorf("%s：発言 %d の宛先 = %+v、ほしいのは人 %d の 1 人だけで、メンバーか = %v", a, m.ID, m.Mentions, w.other, here == "active")
							}
						}
						if !slices.Equal(ids, want) {
							t.Errorf("%s：発言 = %v、ほしいのは %v", a, ids, want)
						}
						if dm && (op == convShapeLatest || op == convShapeAround) &&
							(partner == nil || partner.ID != w.other || partner.Active != (here == "active")) {
							t.Errorf("%s：相手 = %+v、ほしいのは人 %d で、メンバーか = %v", a, partner, w.other, here == "active")
						}
					}
				})
			}
		}
	}
}

// Z6：引数の値を見ない計画でも、見る計画でも、答えが同じ。同じ接続（束は 1 本）で、値を変えて何回も読む。
func TestConvReadPlans(t *testing.T) {
	e := convShapeOpen(t)
	s := crNewScene(t, e)
	ctx := context.Background()
	for _, mode := range []string{"force_generic_plan", "force_custom_plan"} {
		t.Run(mode, func(t *testing.T) {
			svc := NewService(crPool(t, func(cfg *pgxpool.Config) {
				cfg.MaxConns = 1
				cfg.ConnConfig.RuntimeParams["plan_cache_mode"] = mode
			}))
			var got string
			if err := svc.pool.QueryRow(ctx, `SHOW plan_cache_mode`).Scan(&got); err != nil || got != mode {
				t.Fatalf("計画の設定が %q（%v）、ほしいのは %q", got, err, mode)
			}
			for round := range 3 {
				for _, user := range []int64{s.member, s.reader, s.outsider, s.left} {
					for _, conv := range []int64{s.public, s.private, s.deleted, s.dm} {
						for _, a := range s.asks(user, conv) {
							a.at += int64(round) // 回ごとに、番号を変える
							want, wantErr := crApart(ctx, e.pool, a)
							got, err := crRead(ctx, svc, a)
							if !errors.Is(err, wantErr) || !reflect.DeepEqual(got, want) {
								t.Fatalf("%s：%+v, %v\n分けて読む: %+v, %v", a, got, err, want, wantErr)
							}
						}
					}
				}
			}
		})
	}
}

// crNet は、テストで壊す通信。left は、あと何バイト読めるか（負なら壊さない）。
// 0 になったら、hang なら相手が離れて（leave）、pgx が通信を打ち切るまで待ってから続きを読む（打ち切りより先に答えが
// 届ききることをなくすため）。hang でなければ、通信が切れる。
type crNet struct {
	left, read atomic.Int64
	mu         sync.Mutex
	leave      func()
	halted     chan struct{}
}

var errCRCut = errors.New("テスト：通信が切れた")

type crConn struct {
	net.Conn
	n *crNet
}

func (n *crNet) hang(at int64, leave func()) {
	n.mu.Lock()
	n.leave, n.halted = leave, make(chan struct{})
	n.mu.Unlock()
	n.left.Store(at)
}

func (n *crNet) heal() {
	n.mu.Lock()
	n.leave, n.halted = nil, nil
	n.mu.Unlock()
	n.left.Store(-1)
}

func (c *crConn) SetDeadline(at time.Time) error {
	err := c.Conn.SetDeadline(at)
	c.n.mu.Lock()
	defer c.n.mu.Unlock()
	if c.n.left.Load() == 0 && c.n.halted != nil {
		close(c.n.halted)
		c.n.halted = nil
	}
	return err
}

func (c *crConn) Read(b []byte) (int, error) {
	left := c.n.left.Load()
	if left == 0 {
		c.n.mu.Lock()
		leave, halted := c.n.leave, c.n.halted
		c.n.mu.Unlock()
		if leave == nil {
			_ = c.Close()
			return 0, errCRCut
		}
		if halted != nil {
			leave()
			select {
			case <-halted:
			case <-testwait.After():
				return 0, errors.New("テスト：離れたのに、通信が打ち切られない")
			}
		}
	}
	if left > 0 && int64(len(b)) > left {
		b = b[:left]
	}
	n, err := c.Conn.Read(b)
	c.n.read.Add(int64(n))
	if left > 0 {
		c.n.left.Add(-int64(n))
	}
	return n, err
}

// crBrokenService は、通信を壊せる、接続 1 本だけの束を使う Service（つかんだ接続が残れば、次の読みが進まない）。
func crBrokenService(t *testing.T) (*Service, *crNet) {
	n := &crNet{}
	n.left.Store(-1)
	return NewService(crPool(t, func(cfg *pgxpool.Config) {
		cfg.MaxConns = 1
		// 暗号化を試してから、なしでつなぎ直す動きを止める（1 回の作り直しで接続を 2 つ使うため）。
		cfg.ConnConfig.TLSConfig, cfg.ConnConfig.Fallbacks = nil, nil
		dial := cfg.ConnConfig.DialFunc
		cfg.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := dial(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &crConn{Conn: c, n: n}, nil
		}
	})), n
}

// crFailed は、失敗が「見つかりません」などに化けず、中身も返していないことを見る。
func crFailed(t *testing.T, where string, got any, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("%s：err = %v、ほしいのは %v", where, err, want)
	}
	if errors.Is(err, ErrNotFound) || errors.Is(err, ErrDeleted) || errors.Is(err, ErrMessageNotFound) {
		t.Fatalf("%s：失敗が「%v」に化けた", where, err)
	}
	if !reflect.ValueOf(got).IsZero() {
		t.Fatalf("%s：失敗したのに、中身を返した: %+v", where, got)
	}
}

// 表 7（失敗：途中）：返事のどこで通信が切れても、エラーになる。切れたあとも、つかんだままの接続は残らない。
func TestConvReadCutAnywhere(t *testing.T) {
	e := convShapeOpen(t)
	s := crNewScene(t, e)
	ctx := context.Background()
	for _, a := range s.asks(s.member, s.public) {
		t.Run(convShapeOpNames[a.op], func(t *testing.T) {
			t.Parallel()
			svc, n := crBrokenService(t)
			// 切れない読み。接続を作り、文の準備も済ませておく（切るのは、答えの行だけになるように）。
			read := func() any {
				t.Helper()
				n.heal()
				ctx, cancel := context.WithTimeout(ctx, testwait.GiveUp)
				defer cancel()
				got, err := crRead(ctx, svc, a)
				if err != nil {
					t.Fatalf("切れていないのに読めない: %v", err)
				}
				return got
			}
			read()
			n.read.Store(0)
			want := read()
			total := n.read.Load()
			if total < 200 {
				t.Fatalf("用意がちがう：返事が %d バイトしかない", total)
			}
			cuts := 0
			for at := int64(0); at < total; at += max(7, total/30) { // 行の中でも境目でも切れるように進める（切るたびに接続を作り直すので、増やしすぎると PC の接続の番号を使い切る）
				read()
				n.left.Store(at)
				got, err := crRead(ctx, svc, a)
				crFailed(t, fmt.Sprintf("%d バイトで切れた", at), got, err, errCRCut)
				cuts++
			}
			if !reflect.DeepEqual(read(), want) {
				t.Error("切れたあとの読み直しが、前と同じでない")
			}
			t.Logf("返事 %d バイトを %d か所で切った", total, cuts)
		})
	}
}

// 表 7（途中で離れる）：読む前・接続を待つ間・答えを読む途中のどこで離れても、打ち切りだと分かるエラーを返す。そのあとの読みも進む。
func TestConvReadCanceled(t *testing.T) {
	e := convShapeOpen(t)
	s := crNewScene(t, e)
	for _, a := range s.asks(s.member, s.public) {
		t.Run(convShapeOpNames[a.op], func(t *testing.T) {
			open := func(svc *Service) {
				t.Helper()
				ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
				defer cancel()
				if _, err := crRead(ctx, svc, a); err != nil {
					t.Fatalf("離れたあとの読みが進まない: %v", err)
				}
			}
			gone, cancel := context.WithCancel(context.Background())
			cancel()
			got, err := crRead(gone, e.svc, a)
			crFailed(t, "読む前", got, err, context.Canceled)

			// 接続を待つ間：1 本しかない接続をここが持っているので、もらえないまま離れることになる。
			tr := &crTracer{started: make(chan struct{}, 1)}
			svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr }))
			held, err := svc.pool.Acquire(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			defer held.Release()
			<-tr.started // 上の Acquire の分
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			type answer struct {
				got any
				err error
			}
			done := make(chan answer, 1)
			go func() {
				got, err := crRead(ctx, svc, a)
				done <- answer{got, err}
			}()
			select {
			case <-tr.started:
			case <-testwait.After():
				t.Fatal("接続を取りに行かない")
			}
			cancel()
			select {
			case r := <-done:
				crFailed(t, "接続を待つ間", r.got, r.err, context.Canceled)
			case <-testwait.After():
				t.Fatal("離れたのに、接続を待ちつづけている")
			}
			held.Release()
			open(svc)

			svc, n := crBrokenService(t)
			for _, at := range []int64{0, 3, 60, 180} { // 答えが来る前・行の頭・行の途中
				open(svc)
				ctx, cancel := context.WithCancel(context.Background())
				n.hang(at, cancel)
				got, err := crRead(ctx, svc, a)
				cancel()
				if n.left.Load() != 0 {
					t.Fatalf("%d バイトまで届かず、離れる場面にならなかった", at)
				}
				crFailed(t, fmt.Sprintf("%d バイト読んだところで離れた", at), got, err, context.Canceled)
				n.heal()
			}
			open(svc)
		})
	}
}

// 表 7（DB が打ち切る・断る）：DB のエラーも、そのまま失敗になる（「見つかりません」にしない）。
// DB が文を断る場面は、表の見えない場所（search_path）につないで起こす。
func TestConvReadDBError(t *testing.T) {
	e := convShapeOpen(t)
	s := crNewScene(t, e)
	svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.RuntimeParams["search_path"] = "pg_temp" }))
	for _, a := range s.asks(s.member, s.public) {
		got, err := crRead(context.Background(), svc, a)
		if err == nil || !strings.Contains(err.Error(), "SQLSTATE 42P01") {
			t.Fatalf("%s：err = %v、ほしいのは DB のエラー（表がない）", a, err)
		}
		crFailed(t, a.String(), got, err, err)
	}
}

// 行の組み立て（R10・R12・R13・M2）：DB が返した行が、決まりとちがう形でも、まちがった中身を返さない。
func TestConversationOf(t *testing.T) {
	num := func(n int64) pgtype.Int8 { return pgtype.Int8{Int64: n, Valid: true} }
	head := conversationRow{joined: true, lastChange: 3, lastSeq: 8}
	with := func(id, parent int64, isParent bool) conversationRow {
		r := head
		r.id, r.seq, r.parentID, r.isParent = num(id), num(id), num(parent), pgtype.Bool{Bool: isParent, Valid: true}
		return r
	}

	got, err := conversationOf([]conversationRow{head}, false)
	if err != nil || got.messages == nil || len(got.messages) != 0 || got.lastChange != 3 || got.lastSeq != 8 {
		t.Errorf("0 件のとき = %+v, %v、ほしいのは空の並びと番号", got, err)
	}

	// 読めない人の行に、SQL が絞り忘れて中身が付いてきても、返さない。
	for name, c := range map[string]struct {
		deleted, public, joined bool
		want                    error
	}{
		"削除された（入っている）": {true, false, true, ErrDeleted},
		"削除された（パブリック）": {true, true, false, ErrDeleted},
		"入っていないプライベート": {false, false, false, ErrNotFound},
	} {
		r := with(5, 0, true)
		r.deleted, r.public, r.joined = c.deleted, c.public, c.joined
		for _, thread := range []bool{false, true} {
			if got, err := conversationOf([]conversationRow{r}, thread); !errors.Is(err, c.want) || !reflect.ValueOf(got).IsZero() {
				t.Errorf("%s = %+v, %v、ほしいのは空と %v", name, got, err, c.want)
			}
		}
	}

	// スレッドの親：ない・返信 → 見つからない。ある → 並びには入らない。
	for name, list := range map[string][]conversationRow{"親がない": {head}, "返信を指した": {with(5, 2, true)}} {
		if got, err := conversationOf(list, true); !errors.Is(err, ErrMessageNotFound) || !reflect.ValueOf(got).IsZero() {
			t.Errorf("%s = %+v, %v、ほしいのは空と %v", name, got, err, ErrMessageNotFound)
		}
	}
	if got, err := conversationOf([]conversationRow{with(5, 0, true), with(6, 5, false)}, true); err != nil || got.parent == nil ||
		got.parent.ID != 5 || len(got.messages) != 1 || got.messages[0].ID != 6 {
		t.Errorf("親と返信 = %+v, %v", got, err)
	}

	// 配列の長さがそろっていない → 失敗（ずれた中身を返さない）。どの配列が短くても見つける。
	full := with(5, 0, false)
	full.reEmojis, full.reCounts, full.reMines, full.reUserIDs, full.reNames = []string{"👍"}, []int64{1}, []bool{true}, []int64{1}, []string{"あ"}
	full.meUserIDs, full.meLogins, full.meNames, full.meActives = []int64{1}, []string{"a"}, []string{"あ"}, []bool{true}
	full.attIDs, full.attKinds, full.attTypes, full.attSizes, full.attNames = []int64{1}, []string{"image"}, []string{"image/png"}, []int64{1}, []string{"a"}
	full.attWidths, full.attHeights = []*int{nil}, []*int{nil}
	if got, err := conversationOf([]conversationRow{full}, false); err != nil || len(got.messages) != 1 {
		t.Fatalf("そろっているとき = %+v, %v", got, err)
	}
	for name, cut := range map[string]func(r *conversationRow){
		"絵文字": func(r *conversationRow) { r.reEmojis = nil }, "人数": func(r *conversationRow) { r.reCounts = nil },
		"自分が付けた": func(r *conversationRow) { r.reMines = nil }, "付けた人": func(r *conversationRow) { r.reUserIDs = nil },
		"付けた人の名前": func(r *conversationRow) { r.reNames = nil },
		"宛先":      func(r *conversationRow) { r.meUserIDs = nil }, "宛先の ID": func(r *conversationRow) { r.meLogins = nil },
		"宛先の名前": func(r *conversationRow) { r.meNames = nil }, "今のメンバー": func(r *conversationRow) { r.meActives = nil },
		"添付": func(r *conversationRow) { r.attIDs = nil }, "添付の種類": func(r *conversationRow) { r.attKinds = nil },
		"添付の型": func(r *conversationRow) { r.attTypes = nil }, "添付の大きさ": func(r *conversationRow) { r.attSizes = nil },
		"添付の名前": func(r *conversationRow) { r.attNames = nil }, "幅": func(r *conversationRow) { r.attWidths = nil },
		"高さ": func(r *conversationRow) { r.attHeights = nil },
	} {
		r := full
		cut(&r)
		if got, err := conversationOf([]conversationRow{r}, false); err == nil || !reflect.ValueOf(got).IsZero() {
			t.Errorf("「%s」の配列が短いのに、%+v, %v", name, got, err)
		}
	}
}

// 計画（R16・R19・Z9）：データにかたよりがあっても、DB は計画を使い回し、索引で読む。
// 引数の値を見た見積もりだけが安くなる書き方（件数を引数にする・番号や見る人をそのまま比べる）に戻すと、毎回立て直して、
// 1 回の読みに計画の時間（読むこと自体より長い）が足される。索引のための条件を消すと、会話の全部を読む。
// どちらも答えは同じなので、ほかのテストでは気づけない。
//
// 計画は表の統計で決まる。共有のテスト用の DB の統計は、ほかのテストで変わるので使わず、この接続だけに見える一時表に、
// 決まったデータを作る（本物の表と同じ名前なので、製品の文がそのまま一時表を読む）。
func TestConvReadPlansWithSkewedData(t *testing.T) {
	for _, c := range []struct {
		name    string
		replies int    // 1 つのスレッドに集まる返信の数
		short   int    // ほかの、返信が 2 件のスレッドの数
		mention string // 宛先の人（g は宛先の通し番号）
	}{
		{"かたよりなし", 2, 390, `1 + g % 100`},
		{"呼ばれやすい人と、300 倍の長さのスレッド", 600, 390, `2 + floor(98 * power((g % 1000) / 1000.0, 3))::int`},
		{"呼ばれるのは 1 人だけ・返信はほとんど 1 つのスレッド", 4000, 10, `2`},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			crSkew(t, c.replies, c.short, c.mention)
		})
	}
}

func crSkew(t *testing.T, replies, short int, mention string) {
	ctx := context.Background()
	tr := &crTracer{}
	pool := crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr })
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
	}
	tables := []string{"users", "workspaces", "workspace_members", "conversations", "conversation_members", "messages", "reactions", "mentions", "attachments"}
	for _, name := range tables {
		exec(`CREATE TEMP TABLE ` + name + ` (LIKE public.` + name + ` INCLUDING ALL)`)
	}
	// 人 100・会話 51。発言 2 万件を、50 の会話に順に配る。会話 1 の、50 番の発言に返信が集まり、100・150… 番の発言には 2 件ずつ。
	exec(`INSERT INTO users (id, login_id, password_hash, display_name) OVERRIDING SYSTEM VALUE SELECT g, 'user' || g, 'x', 'n' || g FROM generate_series(1, 100) g`)
	exec(`INSERT INTO workspace_members (workspace_id, user_id, status) SELECT 1, g, 'active' FROM generate_series(1, 100) g`)
	exec(`INSERT INTO conversations (id, workspace_id, kind, name, description, is_private, is_general, last_seq, last_change)
	      OVERRIDING SYSTEM VALUE SELECT g, 1, 'channel', 'c' || g, '', false, false, 300000, 5 FROM generate_series(1, 51) g`)
	exec(`INSERT INTO conversation_members (conversation_id, user_id) SELECT c, u FROM generate_series(1, 51) c, generate_series(1, 100) u`)
	const insert = `INSERT INTO messages (id, conversation_id, seq, user_id, parent_id, body, client_key, sent_body_sha256, change_seq) OVERRIDING SYSTEM VALUE `
	exec(insert + `SELECT g, 1 + g % 50, g, 1 + g % 100, NULL, 'b', 'keykeykeykeykeykey' || g, sha256('b'), g % 3 FROM generate_series(1, 20000) g`)
	exec(insert+`SELECT 100000 + g, 1, 100000 + g, 1 + g % 100, 50, 'b', 'keykeykeykeykeykey' || (100000 + g), sha256('b'), 0 FROM generate_series(1, $1::int) g`, replies)
	exec(insert+`SELECT 200000 + g, 1, 200000 + g, 1 + g % 100, 100 + 50 * (g % $1::int), 'b', 'keykeykeykeykeykey' || (200000 + g), sha256('b'), 0
	      FROM generate_series(1, 2 * $1::int) g`, short)
	// 会話 51 は、発言 3 件だけの小さい会話（ほかは 400 件ずつ）。
	exec(insert + `SELECT 300000 + g, 51, g, 1, NULL, 'b', 'keykeykeykeykeykey' || (300000 + g), sha256('b'), g FROM generate_series(1, 3) g`)
	exec(`INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
	      SELECT id, ` + mention + `, true, false, conversation_id, seq FROM (SELECT *, row_number() OVER (ORDER BY id) AS g FROM messages WHERE id % 2 = 0) m`)
	exec(`INSERT INTO reactions (message_id, user_id, emoji) SELECT id, 1 + id % 7, '👍' FROM messages WHERE id % 5 = 0`)
	for _, name := range tables {
		exec(`ANALYZE ` + name)
	}

	// 読むメッセージを、索引のどの条件で選ぶか（計画の「Index Cond」の行）。
	index := map[convShapeOp]string{
		convShapeLatest: `conversation_id = `, convShapeAround: `seq >= `, convShapeBefore: `seq < `, convShapeAfter: `seq > `,
		convShapeThread: `parent_id = `, convShapeThreadAround: `parent_id = `, convShapeThreadBefore: `parent_id = `, convShapeThreadAfter: `parent_id = `,
		convShapeChanges: `change_seq > `,
	}
	svc := NewService(pool)
	for _, c := range []struct {
		name            string
		user, conv, par int64
	}{
		{"短いスレッド・呼ばれない人", 1, 1, 100}, {"長いスレッド・呼ばれない人", 1, 1, 50}, {"返信のない発言", 1, 1, 5000}, {"短いスレッド・よく呼ばれる人", 2, 1, 100}, {"小さい会話", 1, 51, 300001},
	} {
		for op := convShapeLatest; op <= convShapeChanges; op++ {
			for _, at := range []int64{0, 100005, convViewerNoID} { // 全部より前・途中・全部より後
				if (op == convShapeLatest || op == convShapeThread) && at != 0 {
					continue
				}
				a := crAsk{op: op, user: c.user, ws: 1, conv: c.conv, par: c.par, at: at}
				where := c.name + "・" + a.String()
				conn, err := pool.Acquire(ctx)
				if err != nil {
					t.Fatal(err)
				}
				err = conn.Conn().DeallocateAll(ctx) // 前の読みの計画を忘れさせる
				conn.Release()
				if err != nil {
					t.Fatal(err)
				}
				for range 12 { // DB は、はじめの 5 回は必ず立て直し、そのあと見積もりをくらべて決める
					if _, err := crRead(ctx, svc, a); err != nil {
						t.Fatalf("%s：%v", where, err)
					}
				}
				tr.mu.Lock()
				sql, args := tr.sqls[len(tr.sqls)-1], tr.args
				tr.mu.Unlock()
				var name string
				var reused, rebuilt int
				if err := pool.QueryRow(ctx, `SELECT name, generic_plans, custom_plans FROM pg_prepared_statements WHERE statement = $1`, sql).
					Scan(&name, &reused, &rebuilt); err != nil {
					t.Fatal(err)
				}
				if reused != 7 || rebuilt != 5 {
					t.Errorf("%s：使い回し %d 回・立て直し %d 回、ほしいのは 7 回と 5 回", where, reused, rebuilt)
				}
				// 同じ準備した文の計画（使い回しているもの）を見る。値は、送ったものをそのまま並べる（どれも整数）。
				values := strings.Trim(strings.ReplaceAll(fmt.Sprint(args), " ", ","), "[]")
				rows, err := pool.Query(ctx, fmt.Sprintf(`EXPLAIN (COSTS OFF) EXECUTE %s (%s)`, pgx.Identifier{name}.Sanitize(), values), pgx.QueryExecModeSimpleProtocol)
				if err != nil {
					t.Fatal(err)
				}
				lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
				if err != nil {
					t.Fatal(err)
				}
				if !slices.ContainsFunc(lines, func(l string) bool { return strings.Contains(l, "Index Cond") && strings.Contains(l, index[op]) }) {
					t.Errorf("%s：メッセージを「%s」の索引の条件で選んでいない\n%s", where, index[op], strings.Join(lines, "\n"))
				}
			}
		}
	}
}
