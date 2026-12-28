package message

// 件数で切ってから、返信の数などを付ける読み（L-92。DB 設計書の 5.7）の、返す中身の確かめ。
// 書き方が変わったのは、①本流に出す行の選び方（削除済みの親）②スレッドの親の決め方 ③返信の数の付け方。
// 正解は、製品の SQL を使わず、会話の行を 1 件ずつ Go で選んで作る（ccWorld）。計画の確かめは convread_cut_plan_test.go。

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/testconn"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// ccRow は、会話の 1 行のうち、どの読みに出るかを決めるもの。
type ccRow struct {
	id, seq, parent, change int64
	dead                    bool
}

// ccRows は、会話の全部の行を、通し番号の順に読む。
func ccRows(w *convShapeW) []ccRow {
	w.t.Helper()
	rows, err := w.pool.Query(context.Background(),
		`SELECT id, seq, COALESCE(parent_id, 0), change_seq, deleted_at IS NOT NULL FROM messages WHERE conversation_id = $1 ORDER BY seq`, w.conv)
	if err != nil {
		w.t.Fatal(err)
	}
	defer rows.Close()
	var out []ccRow
	for rows.Next() {
		var r ccRow
		if err := rows.Scan(&r.id, &r.seq, &r.parent, &r.change, &r.dead); err != nil {
			w.t.Fatal(err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		w.t.Fatal(err)
	}
	return out
}

// ccShown は、本流（parent が 0）か、そのスレッドに出る行（決まりを、そのまま 1 件ずつ当てる）。
func ccShown(all []ccRow, parent int64) []ccRow {
	live := map[int64]int{}
	for _, r := range all {
		if r.parent != 0 && !r.dead {
			live[r.parent]++
		}
	}
	var out []ccRow
	for _, r := range all {
		if r.parent == parent && (!r.dead || parent == 0 && live[r.id] > 0) {
			out = append(out, r)
		}
	}
	return out
}

func ccIDs(l []ccRow) []int64 {
	out := []int64{}
	for _, r := range l {
		out = append(out, r.id)
	}
	return out
}

// ccWant は、1 つの読みが返すはずの行の番号と印。
func ccWant(all []ccRow, op convShapeOp, parent, at int64) ([]int64, convShapeFlags) {
	if op == convShapeChanges {
		var l []ccRow
		for _, r := range all {
			if r.change > at {
				l = append(l, r)
			}
		}
		slices.SortFunc(l, func(a, b ccRow) int {
			if a.change != b.change {
				return int(a.change - b.change)
			}
			return int(a.id - b.id)
		})
		if len(l) <= ChangePageSize {
			return ccIDs(l), convShapeNone
		}
		n := ChangePageSize
		if l[n-1].change == l[n].change { // 同じ番号の 2 行は、分けない（Q-114）
			n--
		}
		return ccIDs(l[:n]), convShapeMore
	}
	if !op.thread() {
		parent = 0
	}
	l := ccShown(all, parent)
	i := slices.IndexFunc(l, func(r ccRow) bool { return r.seq >= at })
	if i < 0 {
		i = len(l)
	}
	from, to, size := 0, len(l), PageSize
	switch op {
	case convShapeBefore, convShapeThreadBefore:
		to = i
	case convShapeAfter, convShapeThreadAfter:
		for from = i; from < len(l) && l[from].seq == at; from++ {
		}
		return ccIDs(l[from:min(from+size, len(l))]), convShapeFlags{newer: len(l)-from > size}
	case convShapeAround, convShapeThreadAround:
		return ccIDs(l[max(0, i-AroundHalf):min(len(l), i+AroundHalf)]), convShapeFlags{older: i > AroundHalf, newer: len(l)-i > AroundHalf}
	}
	return ccIDs(l[max(0, to-size):to]), convShapeFlags{older: to > size}
}

// ccAll は、9 つの読みを、番号 ats（0 と、一番大きい数はいつも）で読み、全部の項目を正解とくらべる。
func ccAll(w *convShapeW, label string, viewers, parents []int64, ats ...int64) {
	w.t.Helper()
	all := ccRows(w)
	ats = append(ats, 0, convViewerNoID)
	slices.Sort(ats)
	ats = slices.Compact(ats)
	for _, viewer := range viewers {
		for op := convShapeLatest; op <= convShapeChanges; op++ {
			ps := parents
			if !op.thread() {
				ps = []int64{0}
			}
			for _, p := range ps {
				for _, at := range ats {
					if (op == convShapeLatest || op == convShapeThread) && at != ats[0] {
						continue
					}
					ids, f := ccWant(all, op, p, at)
					w.check(fmt.Sprintf("%s・人 %d・親 %d", label, viewer, p), op, viewer, p, at, ids, f)
				}
			}
		}
	}
}

// ---- 表 2：本流の行の状態 × 出来事 ----

// ccState は、本流の 1 行の状態を作る。n は残っている返信の数。
type ccState struct {
	name string
	dead bool
	live int
	gone int // 削除済みの返信の数
}

var ccStates = []ccState{
	{name: "S1"}, {name: "S2", live: 1}, {name: "S3", gone: 2}, {name: "S4", dead: true}, {name: "S5", dead: true, live: 1},
	{name: "S6", dead: true, live: 2, gone: 1}, {name: "S7", dead: true, gone: 2}, {name: "S8", live: 1, gone: 1}, {name: "S9", dead: true, live: 1, gone: 60},
}

func (s ccState) make(w *convShapeW) (id int64, live []int64) {
	id = w.send(w.other, "親")
	if s.gone > 2 {
		w.markDeleted(w.bulk(w.owner, s.gone, id)...)
	} else {
		for range s.gone {
			w.del(w.reply(w.owner, id, "消す返信"))
		}
	}
	for i := range s.live {
		live = append(live, w.reply(w.owner, id, fmt.Sprint("返信", i)))
	}
	if s.dead {
		w.del(id)
	}
	return id, live
}

func TestConvReadCutStates(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	for _, s := range ccStates {
		t.Run(s.name, func(t *testing.T) {
			for ev := 0; ev <= 8; ev++ {
				t.Run(fmt.Sprintf("E%d", ev), func(t *testing.T) {
					t.Parallel()
					w := e.channel(t)
					peek := w.member("ほかの見る人")
					before := w.send(w.owner, "前の発言")
					id, live := s.make(w)
					after := w.send(w.owner, "後の発言")
					viewers := []int64{w.owner, peek}
					ats := []int64{w.seqOf(id), w.seqOf(after)}
					ccAll(w, "出来事の前", viewers, []int64{id, before}, ats...)

					dead, n := s.dead, s.live
					switch ev {
					case 1: // 返信が入る
						_, err := w.svc.Reply(ctx, w.other, w.wsID, w.conv, id, "新しい返信", tKey())
						if s.dead && s.live == 0 {
							if !errors.Is(err, ErrParentDeleted) {
								t.Fatalf("返信できないはずが %v", err)
							}
						} else if err != nil {
							t.Fatal(err)
						} else {
							n++
						}
					case 2, 5, 7: // 残っている返信に：消す・編集・リアクション
						if len(live) == 0 {
							// 残っている返信がない。削除済みの返信があれば、それへの操作が何も変えないことを見る。
							gone := w.ids(`SELECT id FROM messages WHERE parent_id = $1 ORDER BY seq LIMIT 1`, id)
							if len(gone) == 0 {
								return // 返信が 1 つもないので、操作する相手がない（出来事の前と同じ）
							}
							ccDeadOp(t, w, ev, gone[0])
							break
						}
						switch ev {
						case 2:
							w.del(live[0])
							n--
						case 5:
							w.mention(live[0], false, peek)
						case 7:
							w.react(live[0], w.other, "👍")
						}
					case 3: // その行を消す（もう消えていれば、何も変わらない）
						w.del(id)
						dead = true
					case 4, 6: // その行に：編集・リアクション
						if s.dead {
							ccDeadOp(t, w, ev, id)
						} else if ev == 4 {
							w.edit(id, "直した")
						} else {
							w.react(id, peek, "🎉")
						}
					case 8:
						w.send(w.other, "新しい発言")
					}

					// 決まりから言える答え（出るか・返信の数）を、先に確かめる。
					page, err := w.svc.Latest(ctx, w.owner, w.wsID, w.conv)
					if err != nil {
						t.Fatal(err)
					}
					i := slices.IndexFunc(page.Messages, func(m Message) bool { return m.ID == id })
					if (i >= 0) != (!dead || n > 0) {
						t.Fatalf("本流に出る = %v（削除済み %v・残っている返信 %d）", i >= 0, dead, n)
					}
					if i >= 0 && (page.Messages[i].ReplyCount != n || page.Messages[i].Deleted != dead) {
						t.Errorf("返信の数 %d・削除済み %v、ほしいのは %d・%v", page.Messages[i].ReplyCount, page.Messages[i].Deleted, n, dead)
					}
					ccAll(w, "出来事のあと", viewers, []int64{id, before}, ats...)
				})
			}
		})
	}
}

// ccDeadOp は、削除済みの行への操作（2 消す・4 と 5 編集・6 と 7 リアクション）。消すのは何も変えずに済み、ほかは断られる。
func ccDeadOp(t *testing.T, w *convShapeW, ev int, id int64) {
	t.Helper()
	ctx := context.Background()
	var err error
	switch ev {
	case 2:
		w.del(id)
		return
	case 4, 5:
		_, err = w.svc.Edit(ctx, w.author(id), w.wsID, w.conv, id, "直す", w.version(id))
	case 6, 7:
		_, err = w.svc.AddReaction(ctx, w.owner, w.wsID, w.conv, id, "👍")
	}
	if !errors.Is(err, ErrMessageDeleted) {
		t.Fatalf("削除済みの行への操作が %v（断られるはず）", err)
	}
}

// ---- 表 3：見る人 × 親の指し方 ----

func TestConvReadCutParents(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	tr := &crTracer{}
	svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr }))

	// ccTalk は、会話に、いろいろな親を作る。
	talk := func(w *convShapeW, conv, author int64) map[string]int64 {
		c := *w
		c.conv = conv
		p := map[string]int64{}
		p["P1"] = c.send(author, "返信のある親")
		live := c.reply(author, p["P1"], "返信")
		p["P9"] = c.reply(author, p["P1"], "消す返信")
		c.reply(author, p["P1"], "返信 2")
		c.del(p["P9"])
		p["P5"] = live
		p["P2"] = c.send(author, "返信のない親")
		p["P3"] = c.send(author, "消す親")
		c.reply(author, p["P3"], "残る返信")
		c.del(p["P3"])
		p["P4"] = c.send(author, "返信のない、消す親")
		c.del(p["P4"])
		p["P11"] = c.send(author, "返信が全部消える親")
		c.del(c.reply(author, p["P11"], "消す返信"))
		p["P7"], p["P8"] = convViewerNoID, 0
		return p
	}
	type viewer struct {
		w              *convShapeW
		user, ws, conv int64
		also           int64 // V5 の、もう 1 人（やめた人と、キックされた人）
		parents        map[string]int64
		err            error
	}
	viewers := map[string]viewer{}
	for _, name := range []string{"V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8"} {
		w := e.channel(t)
		v := viewer{w: w, user: w.owner, ws: w.wsID, conv: w.conv}
		author := w.owner
		switch name {
		case "V2":
			v.user = w.wsMember("のぞく人")
			w.exec(`UPDATE conversations SET is_private = false WHERE id = $1`, w.conv)
		case "V3":
			v.user, v.err = w.wsMember("入っていない人"), ErrNotFound
			w.exec(`UPDATE conversations SET is_private = true WHERE id = $1`, w.conv)
		case "V4":
			v.err = ErrDeleted
		case "V5":
			v.user, v.also, v.err = w.member("やめる人"), w.member("キックされる人"), ErrNotFound
		case "V6":
			other := e.channel(t)
			v.user, v.ws, v.err = other.owner, other.wsID, ErrNotFound // 自分のワークスペースの番号に、よその会話の番号を組み合わせる
		case "V7", "V8":
			partner := w.other
			if name == "V8" {
				author, v.err = w.wsMember("ほかの 1 人目"), ErrNotFound // 見る人は、オーナー
			}
			dm, err := e.ws.StartDM(ctx, author, w.wsID, partner)
			if err != nil {
				t.Fatal(err)
			}
			v.conv = dm.ConversationID
		}
		v.parents = talk(w, v.conv, author)
		// ほかの会話の親：見る人が読める会話（P6）と、読めない会話（P10）。
		reader := v.user
		open, shut := tAddChannel(t, e.pool, w.wsID), tAddChannel(t, e.pool, w.wsID)
		w.exec(`UPDATE conversations SET is_private = false WHERE id = $1`, open)
		for _, c := range []int64{open, shut} {
			tJoinConversation(t, e.pool, c, w.other)
		}
		if name != "V5" && name != "V6" {
			tJoinConversation(t, e.pool, open, reader)
		}
		v.parents["P6"], v.parents["P10"] = talk(w, open, w.other)["P1"], talk(w, shut, w.other)["P1"]
		switch name {
		case "V4":
			w.exec(`UPDATE conversations SET deleted_at = now() WHERE id = $1`, w.conv)
		case "V5":
			w.gone(v.user, "left")
			w.gone(v.also, "kicked")
		}
		viewers[name] = v
	}

	// よそのワークスペースの親（P10 の 2 つ目の値）。
	far := e.channel(t)
	farParent := talk(far, far.conv, far.owner)["P1"]

	for _, name := range []string{"V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8"} {
		t.Run(name, func(t *testing.T) {
			v := viewers[name]
			w := *v.w
			w.conv, w.t = v.conv, t
			all := ccRows(&w)
			for i := 1; i <= 11; i++ {
				p := fmt.Sprintf("P%d", i)
				t.Run(p, func(t *testing.T) {
					parent := v.parents[p]
					want := v.err
					switch p {
					case "P8":
						want = ErrMessageNotFound // 番号の形は、読めるかより先に断る
					case "P5", "P6", "P7", "P9", "P10":
						if want == nil {
							want = ErrMessageNotFound
						}
					}
					// 1 つのマスに、値が 2 つあるもの：V5 はやめた人とキックされた人、P8 は 0 と負の数、P10 は同じワークスペースとよそ。
					type ask struct{ user, parent int64 }
					who := []ask{{v.user, parent}}
					switch p {
					case "P8":
						who = append(who, ask{v.user, -1})
					case "P10":
						who = append(who, ask{v.user, farParent})
					}
					if v.also != 0 {
						who = append(who, ask{v.also, parent})
					}
					for i := range len(who) * 12 {
						op := convShapeThread + convShapeOp(i/3%4)
						at := []int64{0, 3, convViewerNoID}[i%3]
						parent := who[i/12].parent
						{
							a := crAsk{op: op, user: who[i/12].user, ws: v.ws, conv: v.conv, par: parent, at: at}
							tr.mu.Lock()
							tr.sqls, tr.rows = nil, 0
							tr.mu.Unlock()
							got, err := crRead(ctx, svc, a)
							apart, apartErr := crApart(ctx, e.pool, a)
							if !errors.Is(err, want) || !errors.Is(apartErr, want) {
								t.Fatalf("%s：%v（分けて読むと %v）、ほしいのは %v", a, err, apartErr, want)
							}
							if !reflect.DeepEqual(got, apart) {
								t.Errorf("%s：分けて読んだものとちがう\n%+v\n%+v", a, got, apart)
							}
							tr.mu.Lock()
							rows := tr.rows
							tr.mu.Unlock()
							if want != nil && rows > 1 {
								t.Errorf("%s：断るのに、DB が %d 行返した（会話の 1 行まで）", a, rows)
							}
							if want != nil {
								continue
							}
							ids, _ := ccWant(all, op, parent, at)
							page := got.(ThreadPage)
							if !slices.Equal(convShapeMsgIDs(page.Messages), ids) || page.Parent.ID != parent {
								t.Errorf("%s：返信 %v・親 %d、ほしいのは %v・%d", a, convShapeMsgIDs(page.Messages), page.Parent.ID, ids, parent)
							}
							if n := len(ccShown(all, parent)); page.Parent.ReplyCount != n {
								t.Errorf("%s：親の返信の数 %d、ほしいのは %d", a, page.Parent.ReplyCount, n)
							}
						}
					}
				})
			}
		})
	}
}

// ---- 表 4：境目・量 ----

func TestConvReadCutEdges(t *testing.T) {
	e := convShapeOpen(t)
	run := func(name string, f func(t *testing.T, w *convShapeW)) {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f(t, e.channel(t))
		})
	}
	mid := func(w *convShapeW, ids []int64) int64 { return w.seqOf(ids[len(ids)/2]) }
	run("B1", func(t *testing.T, w *convShapeW) {
		for _, n := range []int{50, 51, 200} {
			first := w.bulk(w.other, 60, 0)
			gone := w.bulk(w.other, n, 0)
			w.markDeleted(gone...)
			last := w.bulk(w.owner, 3, 0)
			ccAll(w, fmt.Sprint("削除済みが続く ", n), []int64{w.owner}, []int64{first[0]}, mid(w, gone), w.seqOf(last[0]), w.seqOf(first[59]), w.seqOf(gone[0]))
		}
	})
	run("B2", func(t *testing.T, w *convShapeW) {
		ids := w.bulk(w.other, 50, 0)
		ccAll(w, "本流 50 件", []int64{w.owner}, ids[:1], w.seqOf(ids[0]), w.seqOf(ids[49]))
		ids = append(ids, w.send(w.owner, "51 件目"))
		ccAll(w, "本流 51 件", []int64{w.owner}, ids[:1], w.seqOf(ids[0]), w.seqOf(ids[50]))
	})
	run("B3", func(t *testing.T, w *convShapeW) {
		root := w.send(w.owner, "親")
		ccAll(w, "返信 0 件", []int64{w.owner}, []int64{root})
		ids := w.bulk(w.other, 50, root)
		ccAll(w, "返信 50 件", []int64{w.owner}, []int64{root}, w.seqOf(ids[0]), w.seqOf(ids[49]), mid(w, ids))
		ids = append(ids, w.reply(w.other, root, "51 件目"))
		ccAll(w, "返信 51 件", []int64{w.owner}, []int64{root}, w.seqOf(ids[0]), w.seqOf(ids[50]), mid(w, ids))
	})
	run("B4", func(t *testing.T, w *convShapeW) {
		// 切り落とす側の 51 件目：①削除済みの親（返信が見る人宛て）②付ける情報が全部ある行。両側に置く。
		var edge []int64
		for range 2 {
			edge = append(edge, w.send(w.other, "消す親"))
			w.mention(w.reply(w.other, edge[len(edge)-1], "宛先つき"), false, w.owner)
			w.del(edge[len(edge)-1])
			full := w.send(w.other, "全部ある行")
			w.decorate(full)
			edge = append(edge, full)
			w.bulk(w.owner, 49, 0)
		}
		for _, id := range edge {
			edge = append(edge, w.seqOf(id))
		}
		seqs := []int64{}
		for _, r := range ccRows(w) {
			seqs = append(seqs, r.seq)
		}
		ccAll(w, "切り落とす 1 件", []int64{w.owner, w.other}, edge[:1], seqs...)
	})
	run("B5", func(t *testing.T, w *convShapeW) {
		left := w.bulk(w.other, 30, 0)
		center := w.send(w.owner, "まん中")
		right := w.bulk(w.other, 30, 0)
		w.markDeleted(left...)
		ccAll(w, "古い側が全部削除済み", []int64{w.owner}, []int64{center}, w.seqOf(center))
		w.markDeleted(right...)
		ccAll(w, "両側が全部削除済み", []int64{w.owner}, []int64{center}, w.seqOf(center))
	})
	run("B6", func(t *testing.T, w *convShapeW) {
		ids := w.bulk(w.other, 52, 0)
		root := w.send(w.owner, "親")
		rs := w.bulk(w.other, 52, root)
		ccAll(w, "片側 25・26 件", []int64{w.owner}, []int64{root}, w.seqOf(ids[25]), w.seqOf(ids[26]), w.seqOf(ids[27]), w.seqOf(ids[28]), w.seqOf(rs[25]), w.seqOf(rs[26]), w.seqOf(rs[27]))
	})
	run("B7", func(t *testing.T, w *convShapeW) {
		w.changed(49)
		pair := w.pair()
		ccAll(w, "50 件目と 51 件目が同じ番号", []int64{w.owner}, pair[:1])
		w.changed(5)
		ccAll(w, "続きがある", []int64{w.owner}, pair[:1], 1, 2, 49, 50)
	})
	run("B8", func(t *testing.T, w *convShapeW) {
		ccAll(w, "空の会話", []int64{w.owner}, nil)
		id := w.send(w.owner, "消す")
		w.del(id)
		ccAll(w, "全部削除済み", []int64{w.owner}, []int64{id}, 1)
	})
	run("B9", func(t *testing.T, w *convShapeW) {
		ids := w.bulk(w.other, 120, 0)
		for i, id := range ids {
			if i%3 != 0 {
				w.bulk(w.owner, i%3, id) // 1 件か 2 件の返信
			}
		}
		w.markDeleted(ids...)
		seqs := w.seqs(ids)
		ccAll(w, "返信のある削除済みと、ない削除済みが交互", []int64{w.owner}, ids[:3], seqs...)
	})
	run("B10", func(t *testing.T, w *convShapeW) {
		// 返信の多さがちがう親が並ぶ：数と最後の時刻が、隣の行と混ざらない。
		var ids []int64
		for i := range 12 {
			id := w.send(w.other, "親")
			if i > 0 {
				w.markDeleted(w.bulk(w.owner, i, id)...)
				w.bulk(w.owner, i*7, id)
				w.markDeleted(w.bulk(w.owner, 1, id)...) // 一番新しい返信は、削除済み
			}
			ids = append(ids, id)
		}
		got, err := w.svc.Latest(context.Background(), w.owner, w.wsID, w.conv)
		if err != nil || len(got.Messages) != len(ids) {
			t.Fatalf("%d 件（%v）", len(got.Messages), err)
		}
		for i, m := range got.Messages {
			var last *time.Time
			if err := e.pool.QueryRow(context.Background(), `SELECT created_at FROM messages WHERE parent_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`, m.ID).Scan(&last); i > 0 && err != nil {
				t.Fatal(err)
			}
			if m.ReplyCount != i*7 || (last == nil) != (m.LastReplyAt == nil) || last != nil && !last.Equal(*m.LastReplyAt) {
				t.Errorf("%d 件目：返信 %d 件・最後は %v、ほしいのは %d 件・%v", i, m.ReplyCount, m.LastReplyAt, i*7, last)
			}
		}
		ccAll(w, "返信の多さがちがう", []int64{w.owner}, ids, w.seqOf(ids[6]))
	})
}

// ---- 表 5：部品 × 観点 ----

func TestConvReadCutAspects(t *testing.T) {
	e := convShapeOpen(t)
	s := crNewScene(t, e)
	ctx := context.Background()
	asks := s.asks(s.member, s.public)
	w := s.w
	gone := w.send(w.other, "消す親")
	w.reply(w.other, gone, "残る返信")
	w.del(gone)
	want := func(t *testing.T, a crAsk) any {
		t.Helper()
		v, err := crApart(ctx, e.pool, a)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	same := func(t *testing.T, label string, svc *Service, a crAsk) {
		t.Helper()
		got, err := crRead(ctx, svc, a)
		if err != nil || !reflect.DeepEqual(got, want(t, a)) {
			t.Errorf("%s・%s：%v\n%+v", label, a, err, got)
		}
	}
	for _, c := range []struct {
		name string
		run  func(t *testing.T)
	}{
		{"C1", func(t *testing.T) { // 2 回押し：同じ人が、同じ読みを同時に 2 回
			for _, a := range asks {
				var wg sync.WaitGroup
				for range 2 {
					wg.Go(func() { same(t, "2 回押し", e.svc, a) })
				}
				wg.Wait()
			}
		}},
		{"C2", func(t *testing.T) { // ほかのタブ・2 人が同時：それぞれの「自分が」が混ざらない
			var wg sync.WaitGroup
			for _, u := range []int64{s.member, s.reader, w.other, s.member} {
				for _, a := range s.asks(u, s.public) {
					wg.Go(func() { same(t, "2 人が同時", e.svc, a) })
				}
			}
			wg.Wait()
		}},
		{"C3", func(t *testing.T) { // 定期的な処理：送る前の添付の片づけが、行を消している途中（まだ確定していない）に読む
			atcLockQueue(t, e.pool)
			// 自分の 20 件だけを「100 年前」にして、90 年より古いものを片づける（ほかのテストの添付は消さない）。
			prefix := "a/cut-" + tKey() + "-"
			w.exec(`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready, created_at)
			        SELECT $1, $2, 'image', 'image/png', 10, $3 || g, 'p.png', 6, 4, true, now() - interval '100 years' FROM generate_series(1, 20) g`, s.public, s.member, prefix)
			// 消した添付の名前は、同じ文の中で待ち行列に入る。その 1 つを先に入れて確定しないでおくと、片づけは文の途中で待つ。
			hold, err := e.pool.Begin(ctx)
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
				_, err := e.svc.CleanupUnsent(ctx, 90*365*24*time.Hour)
				cleaned <- err
			}()
			unreadWaitSeen(t, e.pool, `SELECT count(*) FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))`, holder)
			for _, a := range asks {
				same(t, "片づけの途中", e.svc, a)
			}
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
			if left := w.one(`SELECT count(*) FROM attachments WHERE starts_with(object_key, $1)`, prefix); left != 0 {
				t.Errorf("片づけたはずの添付が %d 個残っている", left)
			}
			for _, a := range asks {
				same(t, "片づけのあと", e.svc, a)
			}
		}},
		{"C4", func(t *testing.T) { // 遅れ：接続が空くのを待ってから読む
			tr := &crTracer{started: make(chan struct{}, 1)}
			svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr }))
			held, err := svc.pool.Acquire(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer held.Release()
			<-tr.started // 上の Acquire の分
			done := make(chan struct{})
			go func() {
				defer close(done)
				for _, a := range asks {
					same(t, "待ったあと", svc, a)
				}
			}()
			select {
			case <-tr.started: // 読みが、接続をもらいに行った（ただ 1 本の接続は、まだこちらが持っている）
			case <-testwait.After():
				t.Fatal("接続を取りに行かない")
			}
			held.Release()
			select {
			case <-done:
			case <-testwait.After():
				t.Fatal("接続が空いたのに、読みが進まない")
			}
		}},
		{"C5", func(t *testing.T) { // 失敗：DB が断る・途中で通信が切れる
			bad := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.RuntimeParams["search_path"] = "pg_temp" }))
			cut, n := crBrokenService(t)
			for _, a := range asks {
				got, err := crRead(ctx, bad, a)
				if err == nil || !strings.Contains(err.Error(), "SQLSTATE 42P01") {
					t.Fatalf("%s：%v", a, err)
				}
				crFailed(t, "DB が断る", got, err, err)
				same(t, "切れる前", cut, a)
				n.CutAt(150)
				got, err = crRead(ctx, cut, a)
				crFailed(t, "途中で切れる", got, err, testconn.ErrCut)
				n.Heal()
				same(t, "つなぎ直し", cut, a)
				n.ResetRead()
				same(t, "返事の長さを測る", cut, a)
				n.CutAt(n.BytesRead() * 2 / 3) // 行をいくつか読めたあと
				got, err = crRead(ctx, cut, a)
				crFailed(t, "行を読めたあとに切れる", got, err, testconn.ErrCut)
				n.Heal()
			}
		}},
		{"C6", func(t *testing.T) { // 途中で状態が変わる：まだ確定していない削除は見えない。待たない。確定すると見える
			w := e.channel(t)
			id := w.send(w.other, "親")
			r := w.reply(w.owner, id, "返信")
			w.send(w.owner, "後")
			tx, err := e.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			for _, m := range []int64{id, r} {
				if _, err := tx.Exec(ctx, `UPDATE messages SET body = '', deleted_at = now(), sent_body_sha256 = NULL WHERE id = $1`, m); err != nil {
					t.Fatal(err)
				}
			}
			ccAll(w, "確定の前", []int64{w.owner}, []int64{id})
			if got, err := w.svc.Latest(ctx, w.owner, w.wsID, w.conv); err != nil || len(got.Messages) != 2 || got.Messages[0].ReplyCount != 1 {
				t.Errorf("確定の前なのに変わった: %v %+v", err, got.Messages)
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			ccAll(w, "確定のあと", []int64{w.owner}, []int64{id})
			if got, err := w.svc.Latest(ctx, w.owner, w.wsID, w.conv); err != nil || len(got.Messages) != 1 {
				t.Errorf("確定したのに残っている: %v %+v", err, got.Messages)
			}
		}},
		{"C7", func(t *testing.T) { // 途中で離れる：打ち切りになり、次の読みは進む
			svc, n := crBrokenService(t)
			for _, a := range asks {
				same(t, "離れる前", svc, a)
				ctx, cancel := context.WithCancel(ctx)
				n.LeaveAt(60, cancel)
				got, err := crRead(ctx, svc, a)
				cancel()
				crFailed(t, "離れた", got, err, context.Canceled)
				n.Heal()
				same(t, "離れたあと", svc, a)
			}
		}},
		{"C8", func(t *testing.T) { // 境目：0 行・返信のない行・付ける情報のない行
			w := e.channel(t)
			ccAll(w, "0 件", []int64{w.owner}, nil)
			id := w.send(w.owner, "何も付いていない")
			ccAll(w, "1 件", []int64{w.owner}, []int64{id}, 1, 2)
		}},
		{"C9", func(t *testing.T) { // 読み込み直し：新しい接続で読んでも同じ
			for _, a := range asks {
				same(t, "新しい接続", NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1 })), a)
			}
		}},
		{"C11", func(t *testing.T) { // 通信のやり直し：切れたあと、同じ読みをもう一度
			svc, n := crBrokenService(t)
			for _, a := range asks {
				same(t, "切れる前", svc, a)
				n.CutAt(3)
				if _, err := crRead(ctx, svc, a); !errors.Is(err, testconn.ErrCut) {
					t.Fatalf("切れていない: %v", err)
				}
				n.Heal()
				same(t, "やり直し", svc, a)
			}
		}},
		{"C12", func(t *testing.T) { // DB の設定がちがう所（公開先）でも同じ
			for name, set := range map[string]map[string]string{
				"値を見ない計画": {"plan_cache_mode": "force_generic_plan"}, "値を見る計画": {"plan_cache_mode": "force_custom_plan"},
				"JIT": {"jit": "on", "jit_above_cost": "0", "jit_optimize_above_cost": "0", "jit_inline_above_cost": "0"}, "小さい作業の場所": {"work_mem": "64kB"},
				"並列":     {"parallel_setup_cost": "0", "parallel_tuple_cost": "0", "min_parallel_table_scan_size": "0", "min_parallel_index_scan_size": "0"},
				"並べかえなし": {"enable_sort": "off"}, "索引なし": {"enable_indexscan": "off", "enable_bitmapscan": "off", "enable_indexonlyscan": "off"},
			} {
				svc := NewService(crPool(t, func(cfg *pgxpool.Config) {
					cfg.MaxConns = 1
					for k, v := range set {
						cfg.ConnConfig.RuntimeParams[k] = v
					}
				}))
				for _, a := range asks {
					same(t, name, svc, a)
				}
			}
		}},
	} {
		t.Run(c.name, c.run)
	}
}

// ---- 続けて起きる順番（段 5） ----

func TestConvReadCutTimeline(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	run := func(name string, f func(t *testing.T, w *convShapeW)) {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f(t, e.channel(t))
		})
	}
	run("T1", func(t *testing.T, w *convShapeW) { // 返信 2 件 → 親を消す → 返信を 1 件ずつ消す → 本流から消える
		id := w.send(w.other, "親")
		r1, r2 := w.reply(w.owner, id, "1"), w.reply(w.owner, id, "2")
		w.send(w.owner, "後")
		for i, step := range []int64{id, r2, r1} {
			w.del(step)
			ccAll(w, fmt.Sprint("消した ", i+1), []int64{w.owner, w.other}, []int64{id}, w.seqOf(id))
			got, err := w.svc.Latest(ctx, w.owner, w.wsID, w.conv)
			if err != nil || len(got.Messages) != []int{2, 2, 1}[i] {
				t.Fatalf("%d 回目のあと、本流が %d 件（%v）", i+1, len(got.Messages), err)
			}
		}
	})
	run("T2", func(t *testing.T, w *convShapeW) { // 消えた親のスレッドを続ける：新しい返信 → 元の返信を消す → まだ残る
		id := w.send(w.other, "親")
		r := w.reply(w.owner, id, "元の返信")
		w.del(id)
		w.reply(w.other, id, "続き")
		w.del(r)
		ccAll(w, "続きだけ残る", []int64{w.owner}, []int64{id}, w.seqOf(r))
		got, err := w.svc.Latest(ctx, w.owner, w.wsID, w.conv)
		if err != nil || len(got.Messages) != 1 || got.Messages[0].ReplyCount != 1 {
			t.Fatalf("%v %+v", err, got.Messages)
		}
	})
	run("T3", func(t *testing.T, w *convShapeW) { // 端まで続けて読む：間に削除済みが続いても、全部を 1 回ずつ
		for i := range 6 {
			ids := w.bulk(w.other, 47, 0)
			if i%2 == 1 {
				w.markDeleted(ids...)
				w.bulk(w.owner, 1, ids[20]) // 1 件だけは、返信が残る
			}
		}
		root := w.send(w.owner, "親")
		rs := w.bulk(w.other, 130, root)
		w.markDeleted(rs[30:95]...)
		all := ccRows(w)
		for _, c := range []struct {
			op  convShapeOp
			par int64
		}{{convShapeBefore, 0}, {convShapeAfter, 0}, {convShapeThreadBefore, root}, {convShapeThreadAfter, root}} {
			at, back := int64(0), c.op == convShapeBefore || c.op == convShapeThreadBefore
			if back {
				at = convViewerNoID
			}
			var seen []int64
			for range 20 {
				got, err := w.read(c.op, w.owner, c.par, at)
				if err != nil {
					t.Fatal(err)
				}
				ids := convShapeMsgIDs(got.Messages)
				if back {
					seen = append(ids, seen...)
				} else {
					seen = append(seen, ids...)
				}
				if !got.HasOlder && !got.HasNewer {
					break
				}
				if back {
					at = got.Messages[0].Seq
				} else {
					at = got.Messages[len(got.Messages)-1].Seq
				}
			}
			if want := ccIDs(ccShown(all, c.par)); !slices.Equal(seen, want) {
				t.Errorf("%s：続けて読むと %d 件、ほしいのは %d 件", convShapeOpNames[c.op], len(seen), len(want))
			}
		}
	})
	run("T4", func(t *testing.T, w *convShapeW) { // 続きを読む間に、親が消える・返信が消える・新しい発言が入る
		ids := w.bulk(w.other, 120, 0)
		r := w.bulk(w.owner, 1, ids[60])[0]
		first, err := w.read(convShapeAfter, w.owner, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		at := first.Messages[len(first.Messages)-1].Seq
		w.markDeleted(ids[55:70]...)
		ccAll(w, "親が消えた（1 つは返信が残る）", []int64{w.owner}, []int64{ids[60]}, at)
		w.del(r)
		w.send(w.owner, "新しい発言")
		ccAll(w, "返信も消えた", []int64{w.owner}, []int64{ids[60]}, at)
	})
	run("T5", func(t *testing.T, w *convShapeW) { // 同じ接続で、人・会話・親を変えて読み、途中で統計を取り直す
		s := crNewScene(t, e)
		svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1 }))
		for round := range 9 {
			if round == 7 {
				if _, err := e.pool.Exec(ctx, `ANALYZE messages`); err != nil {
					t.Fatal(err)
				}
			}
			for _, u := range []int64{s.member, s.reader, s.left, s.outsider} {
				for _, conv := range []int64{s.public, s.private, s.deleted} {
					for _, a := range s.asks(u, conv) {
						want, wantErr := crApart(ctx, e.pool, a)
						got, err := crRead(ctx, svc, a)
						if !errors.Is(err, wantErr) || !reflect.DeepEqual(got, want) {
							t.Fatalf("%d 回目・%s：%+v, %v", round, a, got, err)
						}
					}
				}
			}
		}
	})
	run("T6", func(t *testing.T, w *convShapeW) { // 読んでいる横で、親と返信が増えて消える：出る削除済みの行には、いつも返信が 1 件以上ある
		ctx, cancel := context.WithCancel(ctx)
		var wg sync.WaitGroup
		defer func() { cancel(); wg.Wait() }() // 途中で落ちても、書く側が終わってから抜ける
		read := make(chan struct{})            // 1 回読み終わるたびの合図（書く側が待っているときだけ渡る）
		seen := 0
		wg.Go(func() {
			defer cancel()
			for range 40 {
				id := w.send(w.other, "親")
				r := w.reply(w.owner, id, "返信")
				w.del(id)
				for range 2 { // この状態を、読む側が必ず見る（1 回目は、消す前に始まった読みかもしれない）
					select {
					case <-read:
					case <-ctx.Done():
						return
					}
				}
				w.del(r)
			}
		})
		for ctx.Err() == nil {
			got, err := w.svc.Latest(context.Background(), w.owner, w.wsID, w.conv)
			if err != nil {
				t.Fatal(err)
			}
			for _, m := range got.Messages {
				if m.Deleted {
					seen++
				}
				if m.Deleted && m.ReplyCount == 0 {
					t.Fatalf("返信のない削除済みの行が出た: %+v", m)
				}
			}
			select {
			case read <- struct{}{}:
			default:
			}
		}
		wg.Wait()
		if seen < 40 {
			t.Fatalf("返信の残る削除済みの親を、%d 回しか見ていない（40 組作った）", seen)
		}
		ccAll(w, "静かになったあと", []int64{w.owner}, nil)
	})
}
