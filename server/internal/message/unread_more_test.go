package message

// 未読の読み（L-91）の、表 1〜表 4 のほかの場面（X2〜X12）と、「起きない」を崩そうとする時系列。

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"
)

type umScene struct {
	*testing.T
	e *convViewerEnv
	w *convViewerWS
}

func umNew(t *testing.T) umScene {
	e := convViewerOpen(t)
	return umScene{t, e, convViewerNewWS(t, e)}
}

// want は、会話 1 つの未読・メンション（-1 なら、会話が返らない）と、全体が素直に数えた答えと同じことを見る。
func (s umScene) want(label string, user, conv int64, un, mn int) {
	s.Helper()
	got, err := s.e.svc.Unread(context.Background(), user)
	convViewerMust(s.T, label, err)
	if all := upNaive(s.T, s.e.pool, []int64{s.w.id})(user); !reflect.DeepEqual(got, all) {
		s.Errorf("%s：全体がちがう\n%+v\n%+v", label, got, all)
	}
	for _, w := range got {
		for _, c := range w.Conversations {
			if c.ConversationID == conv {
				if c.Count != un || c.MentionCount != mn {
					s.Errorf("%s：未読 %d・メンション %d、ほしいのは %d・%d", label, c.Count, c.MentionCount, un, mn)
				}
				return
			}
		}
	}
	if un != -1 {
		s.Errorf("%s：会話が返らない、ほしいのは %d・%d", label, un, mn)
	}
}

func TestUnreadOutside(t *testing.T) {
	ctx := context.Background()
	t.Run("X5/自分がチャンネルを作る", func(t *testing.T) {
		s := umNew(t)
		me, x := s.w.owner, s.w.member(t) // 作れるのはオーナーだけ
		c, err := s.e.ch.Create(ctx, me, s.w.id, "mine", "", false, tKey())
		convViewerMust(t, "作る", err)
		s.want("作った直後", me, c.Channel.ID, -1, 0)
		s.w.join(t, x, c.Channel.ID)
		s.w.say(t, x, c.Channel.ID, "1")
		s.want("ほかの人が発言", me, c.Channel.ID, 1, 0)
	})
	t.Run("X6/X12/相手がDMを始める・一覧に出していないDM", func(t *testing.T) {
		s := umNew(t)
		me, x := s.w.member(t), s.w.member(t)
		d := s.w.dm(t, x, me) // 相手が始めた。自分の一覧には、まだ出ていない
		s.want("始めただけ", me, d, -1, 0)
		s.w.say(t, x, d, "1")
		s.want("相手が発言", me, d, 1, 0)
		s.w.say(t, me, d, "返事")
		s.want("自分が発言しても、相手の分は残る", me, d, 1, 0)
		s.want("相手から見て", x, d, 1, 0)
	})
	t.Run("X7/ほかの人が入る・招待される・抜ける・キックされる", func(t *testing.T) {
		s := umNew(t)
		me, x, y := s.w.member(t), s.w.member(t), s.w.member(t)
		c := s.w.channel(t, true)
		s.w.add(t, c, me)
		s.w.add(t, c, x)
		s.w.say(t, x, c, "1")
		s.want("未読 1", me, c, 1, 0)
		s.w.add(t, c, y)
		s.want("ほかの人が招待された", me, c, 1, 0)
		open := s.w.channel(t, false)
		s.w.join(t, me, open)
		s.w.join(t, x, open)
		s.w.say(t, x, open, "1")
		s.w.join(t, y, open)
		s.want("ほかの人がパブリックに入った", me, open, 1, 0)
		s.w.leaveChannel(t, x, c)
		s.want("書いた人が抜けた", me, c, 1, 0)
		s.w.gone(t, x, "キック")
		s.want("書いた人がキックされた", me, c, 1, 0)
	})
	t.Run("X8/自分の編集・自分の本流の削除", func(t *testing.T) {
		s := umNew(t)
		me, x := s.w.member(t), s.w.member(t)
		c := s.w.channel(t, false)
		s.w.join(t, me, c)
		s.w.join(t, x, c)
		root := s.w.say(t, me, c, "自分の親")
		s.w.reply(t, x, c, root.ID, "返信")
		s.want("返信 1", me, c, 1, 0)
		_, err := s.e.svc.Edit(ctx, me, s.w.id, c, root.ID, "直した", 0)
		convViewerMust(t, "編集", err)
		s.want("自分の親を編集", me, c, 1, 0)
		_, err = s.e.svc.Delete(ctx, me, s.w.id, c, root.ID)
		convViewerMust(t, "削除", err)
		s.want("自分の親を削除", me, c, 1, 0)
	})
	t.Run("X10/オーナーが見る人", func(t *testing.T) {
		s := umNew(t)
		x, y := s.w.member(t), s.w.member(t)
		priv, pub := s.w.channel(t, true), s.w.channel(t, false)
		s.w.add(t, priv, x)
		s.w.join(t, x, pub)
		s.w.say(t, x, priv, "入っている間")
		s.want("オーナーも、入っていれば数える", s.w.owner, priv, 1, 0)
		s.w.leaveChannel(t, s.w.owner, priv)
		s.w.leaveChannel(t, s.w.owner, pub)
		d := s.w.dm(t, x, y)
		for _, c := range []int64{priv, pub, d} {
			s.w.say(t, x, c, "見えない所")
			s.want("オーナーでも、入っていない会話は返さない", s.w.owner, c, -1, 0)
		}
	})
	t.Run("X11/キックのあとに入り直して、パブリックにも入り直す", func(t *testing.T) {
		s := umNew(t)
		me, x := s.w.member(t), s.w.member(t)
		c := s.w.channel(t, false)
		s.w.join(t, me, c)
		s.w.join(t, x, c)
		s.w.say(t, x, c, "1")
		s.w.gone(t, me, "キック")
		s.want("キックされている間", me, c, -1, 0)
		s.w.say(t, x, c, "2")
		s.w.enter(t, me)
		s.want("入り直しただけ", me, c, -1, 0)
		s.w.join(t, me, c)
		s.want("入り直した直後は 0", me, c, -1, 0)
		s.w.say(t, x, c, "3")
		s.want("そのあとの 1 件だけ", me, c, 1, 0)
	})
	t.Run("X9/休みなく読みつづける人がいても、答えは同じ", func(t *testing.T) {
		s := umNew(t)
		me := s.w.member(t)
		s.w.say(t, s.w.owner, s.w.general, "1")
		var wg sync.WaitGroup
		for range 20 {
			wg.Go(func() {
				for range 20 {
					got, err := s.e.svc.Unread(ctx, me)
					if err != nil || len(got) != 1 || len(got[0].Conversations) != 1 || got[0].Conversations[0].Count != 1 {
						t.Errorf("%+v %v", got, err)
						return
					}
				}
			})
		}
		wg.Wait()
	})
}

// 「起きない」を崩そうとする：①同時に起きる ②状態が変わったあとに、古い画面から同じ操作がもう一度届く（同じ合言葉のやり直し）。
// どちらが先に確定しても、未読は、いま残っている中身を素直に数えた答えと同じでなければならない。
func TestUnreadCannotRaces(t *testing.T) {
	ctx := context.Background()
	type act = func() error
	for name, make := range map[string]func(s umScene, me, x int64) (conv int64, change, op act, always bool){ // always：①で間に合っていても、②のやり直しはかならず断られる
		"削除されたチャンネル（S6）": func(s umScene, me, x int64) (int64, act, act, bool) {
			c := s.w.channel(s.T, false)
			s.w.join(s.T, me, c)
			s.w.join(s.T, x, c)
			s.w.say(s.T, x, c, "前")
			key := tKey()
			return c, func() error { _, err := s.e.ch.Delete(ctx, s.w.owner, s.w.id, c); return err },
				func() error { _, err := s.e.svc.Send(ctx, x, s.w.id, c, "割りこみ", key); return err }, false
		},
		"相手がやめる DM（S8）": func(s umScene, me, x int64) (int64, act, act, bool) {
			c, leave, send := s.w.dm(s.T, me, x), tKey(), tKey()
			s.w.say(s.T, x, c, "前")
			return c, func() error { _, err := s.e.ws.Leave(ctx, me, s.w.id, leave); return err },
				func() error { _, err := s.e.svc.Send(ctx, x, s.w.id, c, "割りこみ", send); return err }, false
		},
		"自分が抜けたあとの発言（S4・S5）": func(s umScene, me, x int64) (int64, act, act, bool) {
			c, send := s.w.channel(s.T, false), tKey()
			s.w.join(s.T, me, c)
			s.w.join(s.T, x, c)
			s.w.say(s.T, x, c, "前")
			return c, func() error { _, err := s.e.ch.Leave(ctx, me, s.w.id, c); return err },
				func() error { _, err := s.e.svc.Send(ctx, me, s.w.id, c, "割りこみ", send); return err }, false
		},
		"キックされたあとの既読（S7・S9）": func(s umScene, me, x int64) (int64, act, act, bool) {
			c, kick := s.w.dm(s.T, me, x), tKey()
			m := s.w.say(s.T, x, c, "前")
			return c, func() error { _, err := s.e.ws.Kick(ctx, s.w.owner, s.w.id, me, kick); return err },
				func() error { _, err := s.e.svc.Read(ctx, me, s.w.id, c, m.Seq); return err }, true
		},
		"DM に、チャンネルの操作（S3・S8）": func(s umScene, me, x int64) (int64, act, act, bool) {
			c := s.w.dm(s.T, me, x)
			s.w.say(s.T, x, c, "前")
			return c, func() error {
				// DM では何もせず、「入っていないチャンネル」と同じ返事（left が false）にする決まり
				left, err := s.e.ch.Leave(ctx, me, s.w.id, c)
				if left {
					return errors.New("DM から抜けられた")
				}
				return err
			}, func() error { _, err := s.e.ch.Delete(ctx, s.w.owner, s.w.id, c); return err }, true
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := umNew(t)
			before, refused := 0, 0
			for i := range 12 {
				me, x := s.w.member(t), s.w.member(t)
				conv, change, op, always := make(s, me, x)
				var wg sync.WaitGroup
				var opErr error
				// 3 回に 1 回ずつ、どちらかの始めを少しずらす（ずれの向きによらず、答えは同じはず）
				late := func(turn int) {
					if i%3 == turn {
						time.Sleep(time.Duration(i) * 200 * time.Microsecond)
					}
				}
				wg.Go(func() {
					late(1)
					if err := change(); err != nil { // t.Fatal は、テストの本体の外（ここ）では使えない
						t.Errorf("状態を変える: %v", err)
					}
				})
				wg.Go(func() {
					late(2)
					opErr = op()
				})
				wg.Wait()
				if opErr == nil {
					before++
				} else {
					refused++
				}
				check := func(when string) {
					all := upNaive(t, s.e.pool, []int64{s.w.id})
					for _, u := range []int64{me, x} {
						got, err := s.e.svc.Unread(ctx, u)
						convViewerMust(t, when, err)
						if want := all(u); !reflect.DeepEqual(got, want) {
							t.Errorf("%s（会話 %d）：\n%+v\n%+v", when, conv, got, want)
						}
					}
				}
				check("同時")
				// 古い画面から、同じ合言葉でもう一度。①で断られた操作は、ここでも断られる
				if err := op(); err == nil && (always || opErr != nil) {
					t.Error("変わったあとなのに、できた")
				}
				check("変わったあとの、やり直し")
			}
			t.Logf("間に合った %d・断られた %d", before, refused)
		})
	}
}

var umDatas = []upData{
	{"大きい表・統計なし", 24000, upDatas[2].conv, upDatas[2].mention, 4000, 4000, false, false, false, ""},
	{"空のときの古い統計", 24000, upDatas[2].conv, upDatas[2].mention, 4000, 4000, false, false, true, ""},
}

func TestUnreadPlansMore(t *testing.T) {
	for _, d := range umDatas {
		t.Run("X2/"+d.name, func(t *testing.T) {
			t.Parallel()
			w := upOpen(t, d)
			naive := w.naive(t)
			for _, p := range upPeople {
				t.Run(p.name, func(t *testing.T) { w.person(t, p.name, p.id, naive(p.id)) })
			}
		})
	}
	// 1 つのワークスペースに会話が 3,000 ある人。X13 は、どの会話にも未読が少しずつ。X14 は、1 つの会話だけに未読が大量
	t.Run("会話が3000", func(t *testing.T) {
		t.Parallel()
		w := upOpen(t, upDatas[0])
		const many, writer, few, one = 3000, 14, 1001, 1002 // few：X13 の人・one：X14 の人（大量の会話の手前まで読んである）
		w.exec(t, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES (5, $1, 'active'), (5, $2, 'active')`, few, one)
		w.exec(t, `INSERT INTO conversations (id, workspace_id, kind, name, is_private) OVERRIDING SYSTEM VALUE
		  SELECT 10000 + g, 5, 'channel', 'z' || g, false FROM generate_series(1, $1::int) g`, many)
		w.exec(t, `INSERT INTO conversation_members (conversation_id, user_id)
		  SELECT 10000 + g, u FROM generate_series(1, $1::int) g, unnest(ARRAY[$2::bigint, $3::bigint]) u`, many, few, one)
		// 番号 from の次から n 件を、conv（g の式）の会話に足す
		add := func(from, n int, conv string) {
			t.Helper()
			w.exec(t, `INSERT INTO messages (id, conversation_id, seq, user_id, body, client_key, sent_body_sha256) OVERRIDING SYSTEM VALUE
			  SELECT g, `+conv+`, g, $1, 'b', 'manymanymanymany' || g, sha256('b') FROM generate_series($2::int + 1, $2::int + $3::int) g`, writer, from, n)
			w.exec(t, `UPDATE conversations c SET last_seq = m.top FROM (SELECT conversation_id, max(seq) AS top FROM messages GROUP BY 1) m WHERE m.conversation_id = c.id AND c.id > 10000`)
		}
		add(1000000, 8*many, `10001 + g % 3000`)
		w.exec(t, `UPDATE conversation_members cm SET last_read_seq = c.last_seq FROM conversations c WHERE c.id = cm.conversation_id AND cm.user_id = $1`, one)
		add(2000000, 20000, `10001`)
		w.analyze(t)
		naive := w.naive(t)
		t.Run("X13", func(t *testing.T) { w.person(t, "会話が 3,000 ある人", few, naive(few)) })
		t.Run("X14", func(t *testing.T) {
			want := naive(one)
			if len(want) != 1 || len(want[0].Conversations) != 1 || want[0].Conversations[0].Count != UnreadCountLimit {
				t.Fatalf("用意がちがう %+v", want)
			}
			w.person(t, "1 つの会話だけ大量", one, want)
			// 計画を使い回しているところへ、別の会話に大量に届く（統計は取り直さない）
			add(3000000, 20000, `10002`)
			w.read(t, "あとから大量に届いた", one, w.naive(t)(one))
		})
	})
	// 設定がちがう DB：毎回 JIT がかかる・作業の場所がとても小さい・並列の計画になる
	t.Run("X3/設定", func(t *testing.T) {
		d := upDatas[2]
		d.schema = "alone_unreadset_test"
		w := upOpen(t, d)
		naive := w.naive(t)
		for _, set := range [][]string{{"jit_above_cost=0", "jit_inline_above_cost=0", "jit_optimize_above_cost=0"}, {"work_mem='64kB'"},
			{"debug_parallel_query=on", "parallel_setup_cost=0", "parallel_tuple_cost=0", "min_parallel_table_scan_size=0", "min_parallel_index_scan_size=0"}, {"random_page_cost=1.1"}} {
			for _, p := range upPeople {
				conn, err := w.pool.Acquire(context.Background())
				convViewerMust(t, "接続", err)
				err = nil
				for _, s := range set {
					if _, e := conn.Exec(context.Background(), "SET "+s); e != nil {
						err = fmt.Errorf("%s：%w", s, e)
					}
				}
				conn.Release()
				convViewerMust(t, "設定", err)
				w.read(t, set[0]+"・"+p.name, p.id, naive(p.id)) // いちばん新しく返した接続が、次に使われる
			}
			w.pool.Reset()
		}
	})
}
