package message

// 未読の読み（DB 設計書 5.6）の、混ぜるテスト：出来事を混ぜた順で起こし、1 つごとに、全員の未読を、素直に数えた答えとくらべる（N1）。
// 同時に、1 人がずっと読みつづけ、読みの始めから終わりまでの、どれか 1 つの瞬間の答えになっているかを見る（N2）。

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/invite"
)

func TestUnreadWalk(t *testing.T) {
	var mu sync.Mutex
	total := map[string]int{}
	t.Run("C6/歩く", func(t *testing.T) {
		for _, seed := range []uint64{1, 2, 3, rand.Uint64()} {
			t.Run(fmt.Sprintf("種%d", seed), func(t *testing.T) {
				t.Parallel()
				seen := uwWalk(t, seed)
				mu.Lock()
				defer mu.Unlock()
				for k, n := range seen {
					total[k] += n
				}
			})
		}
	})
	t.Logf("起きた回数 %v", total)
	for k, n := range total {
		if n == 0 && !t.Failed() {
			t.Errorf("「%s」が 1 回も起きなかった（確かめになっていない）", k)
		}
	}
}

func uwWalk(t *testing.T, seed uint64) map[string]int {
	e := convViewerOpen(t)
	ctx := context.Background()
	rnd := rand.New(rand.NewPCG(seed, 0))
	chs, inv := channel.NewService(e.pool), invite.NewService(e.pool)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	// ワークスペース 2 つ。オーナーは別の人で、4 人は両方、1 人は片方だけ、1 人はまだ入っていない。
	A, B := convViewerNewWS(t, e), convViewerNewWS(t, e)
	spaces := []*convViewerWS{A, B}
	var people []int64
	for range 6 {
		people = append(people, tNewUser(t, e.pool))
	}
	for i, p := range people[:5] {
		A.enter(t, p)
		if i < 4 {
			B.enter(t, p)
		}
	}
	type place struct {
		w    *convViewerWS
		conv int64
	}
	var convs []place
	for _, w := range spaces {
		convs = append(convs, place{w, w.general})
		for _, private := range []bool{false, true} {
			c := w.channel(t, private)
			for _, p := range people[:3] {
				if private {
					w.add(t, c, p)
				} else {
					w.join(t, p, c)
				}
			}
			convs = append(convs, place{w, c})
		}
		convs = append(convs, place{w, w.dm(t, people[0], people[1])}, place{w, w.dm(t, people[2], people[3])})
	}
	var logins []string
	for _, p := range people {
		logins = append(logins, convViewerLogin(t, e, p))
	}
	ids := func(sql string, args ...any) []int64 {
		rows, err := e.pool.Query(ctx, sql, args...)
		must(err)
		l, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		must(err)
		return l
	}
	one := func(l []int64) int64 {
		if len(l) == 0 {
			return 0
		}
		return l[rnd.IntN(len(l))]
	}
	recent := func(c place, cond string) int64 {
		return one(ids(`SELECT id FROM messages WHERE conversation_id = $1 AND `+cond+` ORDER BY id DESC LIMIT 8`, c.conv))
	}
	in := func(c place) int64 {
		return one(ids(`SELECT user_id FROM conversation_members WHERE conversation_id = $1 ORDER BY user_id`, c.conv))
	}
	author := func(id int64) (u, v int64) {
		must(e.pool.QueryRow(ctx, `SELECT COALESCE(max(user_id), 0), COALESCE(max(change_seq), 0) FROM messages WHERE id = $1`, id).Scan(&u, &v))
		return u, v
	}
	words := func() (string, MentionInput) {
		var m MentionInput
		body := "文"
		for range rnd.IntN(3) {
			l := logins[rnd.IntN(len(logins))]
			if !slices.Contains(m.IDs, l) {
				m.IDs, body = append(m.IDs, l), body+" @"+l
			}
		}
		if rnd.IntN(5) == 0 {
			m.Channel, body = true, body+" @channel"
		}
		return body, m
	}
	who := func() int64 { return people[rnd.IntN(len(people))] }
	ops := []struct {
		name   string
		weight int
		run    func(c place) error
	}{
		{"発言", 6, func(c place) error {
			b, m := words()
			_, err := e.svc.SendWith(ctx, in(c), c.w.id, c.conv, b, tKey(), m)
			return err
		}},
		{"返信", 8, func(c place) error {
			b, m := words()
			_, err := e.svc.ReplyWith(ctx, in(c), c.w.id, c.conv, recent(c, `parent_id IS NULL`), b, tKey(), m)
			return err
		}},
		{"編集", 4, func(c place) error {
			id := recent(c, `deleted_at IS NULL`)
			u, v := author(id)
			b, m := words()
			_, err := e.svc.EditWith(ctx, u, c.w.id, c.conv, id, fmt.Sprintf("%s %d", b, rnd.IntN(1000)), v, m)
			return err
		}},
		{"本流の削除", 2, func(c place) error {
			id := recent(c, `parent_id IS NULL AND deleted_at IS NULL`)
			u, _ := author(id)
			_, err := e.svc.Delete(ctx, u, c.w.id, c.conv, id)
			return err
		}},
		{"返信の削除", 3, func(c place) error {
			id := recent(c, `parent_id IS NOT NULL AND deleted_at IS NULL`)
			u, _ := author(id)
			_, err := e.svc.Delete(ctx, u, c.w.id, c.conv, id)
			return err
		}},
		{"既読", 3, func(c place) error {
			_, err := e.svc.Read(ctx, in(c), c.w.id, c.conv, one(ids(`SELECT seq FROM messages WHERE conversation_id = $1 ORDER BY seq`, c.conv)))
			return err
		}},
		{"入る", 2, func(c place) error { _, err := chs.Join(ctx, who(), c.w.id, c.conv); return err }},
		{"抜ける", 1, func(c place) error { _, err := chs.Leave(ctx, in(c), c.w.id, c.conv); return err }},
		{"リアクション", 1, func(c place) error {
			_, err := e.svc.AddReaction(ctx, in(c), c.w.id, c.conv, recent(c, `deleted_at IS NULL`), "👍")
			return err
		}},
		{"キック", 1, func(c place) error { _, err := e.ws.Kick(ctx, c.w.owner, c.w.id, who(), tKey()); return err }},
		{"やめる", 1, func(c place) error { _, err := e.ws.Leave(ctx, who(), c.w.id, tKey()); return err }},
		{"入り直す", 5, func(c place) error {
			away := ids(`SELECT id FROM users u WHERE id = ANY ($2) AND NOT EXISTS (SELECT 1 FROM workspace_members m
			  WHERE m.workspace_id = $1 AND m.user_id = u.id AND m.status = 'active') ORDER BY id`, c.w.id, people)
			if len(away) == 0 {
				return errors.New("みんな入っている")
			}
			made, err := inv.CreateAfter(ctx, c.w.owner, c.w.id, tKey(), another)
			must(err)
			_, joinErr := inv.Join(ctx, one(away), made.Invite.Token)
			must(inv.Revoke(ctx, c.w.owner, c.w.id, made.Invite.ID))
			return joinErr
		}},
	}
	seen, bag := map[string]int{"チャンネルの削除": 0}, []int{}
	for i, op := range ops {
		seen[op.name] = 0
		for range op.weight {
			bag = append(bag, i)
		}
	}

	// 読みつづける人（people[0]）。states[i] は、i 個目の出来事のあとの、素直に数えた答え。
	const steps = 130
	watched := people[0]
	states := make([][]UnreadWorkspace, steps+1)
	naive := func() func(int64) []UnreadWorkspace { return upNaive(t, e.pool, []int64{A.id, B.id}) }
	states[0] = naive()(watched)
	type seenRead struct {
		from, to int
		got      []UnreadWorkspace
	}
	var done atomic.Int64
	var reads []seenRead
	// 出来事 1 つの始まりごとに、合図 1 つ。合図のあと 8 回だけ読む（休みなく読むと、並んで動くほかのテストから DB の時間を取る）。
	turn, stopped := make(chan struct{}), make(chan error, 1)
	go func() {
		left := 0
		for {
			if left == 0 {
				if _, ok := <-turn; !ok {
					stopped <- nil
					return
				}
				left = 8
			}
			left--
			from := int(done.Load())
			got, err := e.svc.Unread(ctx, watched)
			if err != nil {
				stopped <- err
				for range turn { // 書く側を待たせない
				}
				return
			}
			reads = append(reads, seenRead{from, min(int(done.Load())+1, steps), got})
		}
	}()
	for i := 1; i <= steps; i++ {
		c := convs[rnd.IntN(len(convs))]
		turn <- struct{}{} // 前の 8 回が終わるのを待って、次の 8 回と、この出来事を同時に始める
		name := "チャンネルの削除"
		if i == steps-20 {
			_, err := chs.Delete(ctx, A.owner, A.id, convs[1].conv)
			must(err)
			seen[name]++
		} else {
			op := ops[bag[rnd.IntN(len(bag))]]
			name = op.name
			if op.run(c) == nil {
				seen[name]++
			}
		}
		done.Store(int64(i))
		count := naive()
		states[i] = count(watched)
		for _, p := range append([]int64{A.owner, B.owner}, people...) {
			got, err := e.svc.Unread(ctx, p)
			must(err)
			if want := count(p); !reflect.DeepEqual(got, want) {
				t.Fatalf("種 %d・%d 回目「%s」のあと、人 %d の答えがちがう\n 答え %+v\n ほしい %+v", seed, i, name, p, got, want)
			}
		}
	}
	close(turn)
	must(<-stopped)
	moved := 0
	for _, r := range reads {
		if !slices.ContainsFunc(states[r.from:r.to+1], func(s []UnreadWorkspace) bool { return reflect.DeepEqual(s, r.got) }) {
			t.Fatalf("種 %d：%d〜%d 回目の間の読みが、どの瞬間の答えでもない\n%+v", seed, r.from, r.to, r.got)
		}
		if r.to > r.from+1 {
			moved++
		}
	}
	seen["同時の読み"], seen["書く途中に重なった読み"] = len(reads), moved
	return seen
}

// 表 4 の、ほかのテストにない行：C1 もう一度読む・C3 定期的な処理のあと・C4 接続を待ってから読む。
func TestUnreadRows(t *testing.T) {
	e := convViewerOpen(t)
	ctx := context.Background()
	w := convViewerNewWS(t, e)
	me := w.member(t)
	w.say(t, w.owner, w.general, "1")
	w.say(t, w.owner, w.general, "2")
	want := upNaive(t, e.pool, []int64{w.id})(me)
	if len(want) != 1 || len(want[0].Conversations) != 1 || want[0].Conversations[0].Count != 2 {
		t.Fatalf("用意がちがう %+v", want)
	}
	read := func(t *testing.T, svc *Service) {
		t.Helper()
		if got, err := svc.Unread(ctx, me); err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("答え %+v %v、ほしいのは %+v", got, err, want)
		}
	}
	// P1〜P7 の全部が答えに出る人（ワークスペース 2・100 で止まる会話・返信のメンション・DM・未読なし）で見る。
	full, answer := unreadFmScene(t, unreadFmOpen(t))
	same := func(t *testing.T) {
		t.Helper()
		if got, err := e.svc.Unread(ctx, full.me); err != nil || !reflect.DeepEqual(got, answer) {
			t.Errorf("答え %+v %v、ほしいのは %+v", got, err, answer)
		}
	}
	t.Run("C1", func(t *testing.T) { // 続けて 2 回・ほとんど同時に 2 回・1 回目をやめて、すぐもう 1 回
		for range 5 {
			same(t)
			same(t)
			var wg sync.WaitGroup
			wg.Go(func() { same(t) })
			wg.Go(func() { same(t) })
			wg.Wait()
			gone, cancel := context.WithCancel(ctx)
			go cancel()
			if got, err := e.svc.Unread(gone, full.me); err != nil && got != nil {
				t.Errorf("やめた読みが中身を返した %+v", got)
			}
			same(t)
		}
	})
	t.Run("C3", func(t *testing.T) { // 片づけと同時に読む（重なる瞬間までは決めない）。片づけが消したことは、残りの数で見る
		login, err := auth.NewService(e.pool, nil, auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}, time.Now)
		convViewerMust(t, "ログインの片づけの用意", err)
		for range 6 {
			var old []int64
			for range 20 {
				a, err := e.svc.Upload(ctx, full.x, full.wsID, full.conv, UploadInput{FileName: "p.png", Body: strings.NewReader(string(atcPNG(3, 2)))})
				convViewerMust(t, "添付", err)
				old = append(old, a.ID)
			}
			_, err = e.pool.Exec(ctx, `UPDATE attachments SET created_at = now() - interval '9 years' WHERE id = ANY ($1)`, old)
			convViewerMust(t, "古くする", err)
			_, err = e.pool.Exec(ctx, `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() - interval '9 years')`, tKey(), full.me)
			convViewerMust(t, "期限切れの札", err)
			var wg sync.WaitGroup
			wg.Go(func() {
				if _, err := e.svc.CleanupUnsent(ctx, 8*365*24*time.Hour); err != nil {
					t.Errorf("添付の片づけ: %v", err)
				}
			})
			wg.Go(func() {
				if err := login.Cleanup(ctx); err != nil {
					t.Errorf("札の片づけ: %v", err)
				}
			})
			for range 6 {
				wg.Go(func() { same(t) })
			}
			wg.Wait()
			var left int
			convViewerMust(t, "残り", e.pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM attachments WHERE id = ANY ($1)) + (SELECT count(*) FROM sessions WHERE user_id = $2 AND expires_at < now())`, old, full.me).Scan(&left))
			if left != 0 {
				t.Errorf("片づけが %d 件残した", left)
			}
		}
	})
	t.Run("C4", func(t *testing.T) {
		tr := &crTracer{started: make(chan struct{}, 1)}
		svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr }))
		held, err := svc.pool.Acquire(ctx)
		if err != nil {
			t.Fatal(err)
		}
		<-tr.started
		done := make(chan struct{})
		go func() { defer close(done); read(t, svc) }()
		<-tr.started // 読みが、接続をもらいに行った（ただ 1 本の接続は、まだこちらが持っている）
		select {
		case <-done:
			t.Error("接続がないのに、答えた")
		default:
		}
		held.Release()
		<-done
	})
}
