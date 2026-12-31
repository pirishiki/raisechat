package profile

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 版をくらべる保存と、締め（L-245。docs/matrix-late-profile-save.md の表エ・表キ・順番）。
// 「保存できませんでした」と出たあとで届いた古い保存が、あとから効かないことを見る。

func sp(s string) *string { return &s }

func up(id int64) *AvatarChange { return &AvatarChange{UploadID: id} }

func (e makingEnv) one(t *testing.T, uid int64) int64 {
	t.Helper()
	r := <-e.upload(t.Context(), uid)
	if r.err != nil {
		t.Fatal(r.err)
	}
	return r.up.ID
}

// state は、保存で変わる値を 1 つの文字にする。
func (e makingEnv) state(t *testing.T, uid int64) (s string) {
	t.Helper()
	if err := e.s.pool.QueryRow(t.Context(), `SELECT concat_ws('/', display_name, coalesce(status_emoji, ''), status_text, coalesce(avatar_upload_id, 0))
		FROM users WHERE id = $1`, uid).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

func (e makingEnv) version(t *testing.T, uid int64) int64 {
	t.Helper()
	p, err := e.s.Get(t.Context(), uid)
	if err != nil {
		t.Fatal(err)
	}
	return p.Version
}

// saveNow は、今の版を付けて保存する。版が古いと断られたら、画面と同じに、新しい版で送り直す（同時に回すテストからも呼ぶ）。
func (e makingEnv) saveNow(t *testing.T, uid int64, in UpdateInput) (Updated, error) {
	t.Helper()
	now, err := e.s.Get(t.Context(), uid)
	if err != nil {
		return Updated{}, err
	}
	in.BaseVersion = now.Version
	for {
		out, err := e.s.Update(t.Context(), uid, in)
		var stale *StaleError
		if !errors.As(err, &stale) {
			return out, err
		}
		in.BaseVersion = stale.Profile.Version
	}
}

func newOpenEnv(t *testing.T) makingEnv {
	t.Helper()
	e := newMakingEnv(t)
	close(e.going) // 画像を作る所で止めない
	return e
}

// 表エ：サーバーの状態 s × 着いた物（r1 保存・r2 締め・r3 返事がなくなったあとの 2 本目の締め）。
// 続けて、版が進んだか（+1・+0）、値が変わったか。知らせを送るのは、値が変わった保存だけ。
func TestSettleTable(t *testing.T) {
	name := func(s string) UpdateInput { return UpdateInput{DisplayName: sp(s)} }
	type person struct {
		e   makingEnv
		uid int64
	}
	set := func(t *testing.T, p person, in UpdateInput) {
		t.Helper()
		if _, err := p.e.saveNow(t, p.uid, in); err != nil {
			t.Fatal(err)
		}
	}
	states := []struct {
		id string
		// make は、画面が版を見たあとで、サーバーをその状態にし、送る保存を返す。
		make func(t *testing.T, p person) UpdateInput
		want [3]string
	}{
		{"s1 版が同じ・値がちがう", func(*testing.T, person) UpdateInput { return name("N") },
			[3]string{"成功 +1 変わる 知らせる", "not_saved +1 同じ", "unknown +0 同じ"}},
		{"s2 版が同じ・値も同じ（まだ着いていない）", func(*testing.T, person) UpdateInput { return name("x ") },
			[3]string{"成功 +1 同じ", "not_saved +1 同じ", "saved +0 同じ"}},
		{"s3 版が進んだ・値が全部同じ", func(t *testing.T, p person) UpdateInput { set(t, p, name("N")); return name("N") },
			[3]string{"成功 +0 同じ", "saved +0 同じ", "saved +0 同じ"}},
		{"s4 版が進んだ・値がちがう", func(t *testing.T, p person) UpdateInput { set(t, p, name("M")); return name("N") },
			[3]string{"古い +0 同じ", "unknown +0 同じ", "unknown +0 同じ"}},
		{"s5 版が進んだ・一部だけ同じ", func(t *testing.T, p person) UpdateInput {
			set(t, p, name("N"))
			return UpdateInput{DisplayName: sp("N"), StatusText: sp("T")}
		}, [3]string{"古い +0 同じ", "unknown +0 同じ", "unknown +0 同じ"}},
		{"s6 入ったあと、ほかで変わった", func(t *testing.T, p person) UpdateInput {
			set(t, p, name("N"))
			set(t, p, name("M"))
			return name("N")
		}, [3]string{"古い +0 同じ", "unknown +0 同じ", "unknown +0 同じ"}},
		{"s7 ほかの保存が鍵を持って途中", nil,
			[3]string{"古い +1 変わる", "unknown +1 変わる", "unknown +0 同じ"}},
		{"s8 画像の行がない", func(t *testing.T, p person) UpdateInput {
			id := p.e.one(t, p.uid)
			if err := p.e.s.RemoveUpload(t.Context(), p.uid, id); err != nil {
				t.Fatal(err)
			}
			return UpdateInput{DisplayName: sp("N"), Avatar: up(id)}
		}, [3]string{"画像がない +0 同じ", "not_saved +1 同じ", "unknown +0 同じ"}},
		{"s9 サーバーの版のほうが小さい", func(*testing.T, person) UpdateInput { return name("N") },
			[3]string{"古い +0 同じ", "unknown +0 同じ", "unknown +0 同じ"}},
		{"s10 自分の行がない", func(*testing.T, person) UpdateInput { return name("N") },
			[3]string{"行がない", "行がない", "行がない"}},
	}
	for _, st := range states {
		for i, r := range []string{"r1 保存", "r2 締め", "r3 2 本目の締め"} {
			t.Run(st.id+"/"+r, func(t *testing.T) {
				p := person{e: newOpenEnv(t)}
				p.uid = p.e.person(t)
				seen := p.e.version(t, p.uid)
				key, _, _ := strings.Cut(st.id, " ")
				in, open := name("N"), func() {}
				if key == "s7" {
					open = p.e.holdName(t, p.uid, "M")
				} else {
					in = st.make(t, p)
				}
				in.BaseVersion = seen
				if key == "s9" {
					in.BaseVersion += 5
				}
				uid := p.uid
				if key == "s10" {
					uid = -1
				}
				if i == 2 {
					if key == "s7" {
						open()
						open = func() {}
					}
					_, _ = p.e.s.Settle(t.Context(), uid, in)
				}
				before, bv := p.e.state(t, p.uid), p.e.version(t, p.uid)
				open()

				got, told, now := "", false, int64(0)
				if i == 0 {
					out, err := p.e.s.Update(t.Context(), uid, in)
					var stale *StaleError
					switch {
					case errors.As(err, &stale):
						got, now = "古い", stale.Profile.Version
					case errors.Is(err, ErrUploadUnavailable):
						got = "画像がない"
					case errors.Is(err, ErrNotFound):
						got = "行がない"
					case err != nil:
						t.Fatal(err)
					default:
						got, told, now = "成功", out.Changed, out.Profile.Version
					}
				} else {
					out, err := p.e.s.Settle(t.Context(), uid, in)
					switch {
					case errors.Is(err, ErrNotFound):
						got = "行がない"
					case err != nil:
						t.Fatal(err)
					default:
						got, now = string(out.Answer), out.Profile.Version
					}
				}
				after := p.e.version(t, p.uid)
				if now != 0 && now != after {
					t.Errorf("返したプロフィールの版 %d、DB は %d", now, after)
				}
				if got != "行がない" {
					got += fmt.Sprintf(" +%d", after-bv)
					if p.e.state(t, p.uid) == before {
						got += " 同じ"
					} else {
						got += " 変わる"
					}
				}
				if told {
					got += " 知らせる"
				}
				if got != st.want[i] {
					t.Errorf("結果 %q、ほしいのは %q", got, st.want[i])
				}
			})
		}
	}
}

// holdName は、名前を変えて版を進める保存を、確定の手前で止める。返す関数を呼ぶと、
// あとから来た頼みがその鍵を待ち始めてから、確定する（待つ頼みがなければ、すぐ確定する。2 本目の締めの時だけ）。
func (e makingEnv) holdName(t *testing.T, uid int64, name string) func() {
	t.Helper()
	ctx := testwait.Context(t)
	tx, err := e.s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var pid int32
	if err := tx.QueryRow(ctx, `UPDATE users SET display_name = $2, profile_version = profile_version + 1 WHERE id = $1 RETURNING pg_backend_pid()`, uid, name).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	return func() {
		done := make(chan error, 1)
		t.Cleanup(func() {
			if err := <-done; err != nil {
				t.Error(err)
			}
		})
		go func() {
			var waiter int32
			for e.s.pool.QueryRow(ctx, `SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) LIMIT 1`, pid).Scan(&waiter) != nil {
				if ctx.Err() != nil {
					done <- ctx.Err()
					return
				}
			}
			done <- tx.Commit(ctx)
		}()
	}
}

// 遅れて着いた古い保存が、あとの保存のあとに動いても、何も変えない（q1〜q3・q12。直す前は、どれも古い値に戻った）。
func TestLateSaveRefused(t *testing.T) {
	now := func(t *testing.T, e makingEnv, uid int64, in UpdateInput) {
		t.Helper()
		if _, err := e.saveNow(t, uid, in); err != nil {
			t.Fatal(err)
		}
	}
	scenes := []struct {
		name string
		make func(t *testing.T, e makingEnv, uid int64) (late, next UpdateInput)
	}{
		{"名前", func(*testing.T, makingEnv, int64) (UpdateInput, UpdateInput) {
			return UpdateInput{DisplayName: sp("old")}, UpdateInput{DisplayName: sp("new")}
		}},
		{"「外す」が、あとの画像を外す", func(t *testing.T, e makingEnv, uid int64) (UpdateInput, UpdateInput) {
			now(t, e, uid, UpdateInput{Avatar: up(e.one(t, uid))})
			return UpdateInput{Avatar: &AvatarChange{Remove: true}}, UpdateInput{Avatar: up(e.one(t, uid))}
		}},
		{"同じ画像の 1 回目が、名前だけ戻す", func(t *testing.T, e makingEnv, uid int64) (UpdateInput, UpdateInput) {
			a := e.one(t, uid)
			return UpdateInput{Avatar: up(a), DisplayName: sp("old")}, UpdateInput{Avatar: up(a), DisplayName: sp("new")}
		}},
		{"外したあと、画像に戻る", func(t *testing.T, e makingEnv, uid int64) (UpdateInput, UpdateInput) {
			now(t, e, uid, UpdateInput{Avatar: up(e.one(t, uid))})
			return UpdateInput{Avatar: up(e.one(t, uid))}, UpdateInput{Avatar: &AvatarChange{Remove: true}}
		}},
		{"値の変わらない保存（空白だけ）のあと", func(*testing.T, makingEnv, int64) (UpdateInput, UpdateInput) {
			return UpdateInput{DisplayName: sp("old")}, UpdateInput{DisplayName: sp("x ")}
		}},
	}
	for _, sc := range scenes {
		for _, settle := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s（先に着くのが締め=%v）", sc.name, settle), func(t *testing.T) {
				e := newOpenEnv(t)
				uid := e.person(t)
				late, next := sc.make(t, e, uid)
				late.BaseVersion = e.version(t, uid)
				next.BaseVersion = late.BaseVersion
				if settle { // ほかの保存がなくても、失敗と出た保存は、もう入らない
					out, err := e.s.Settle(t.Context(), uid, late)
					if err != nil || out.Answer != AnswerNotSaved {
						t.Fatalf("締め = %+v %v", out, err)
					}
				} else if _, err := e.s.Update(t.Context(), uid, next); err != nil {
					t.Fatal(err)
				}
				want := e.state(t, uid)
				_, err := e.s.Update(t.Context(), uid, late)
				if got := e.state(t, uid); got != want {
					t.Errorf("あとから効いた：%s → %s（%v）", want, got, err)
				}
			})
		}
	}
}

// q2：保存 X が確定の手前で止まっている間に、X の締めが着く。鍵を待ち、X の確定を見てから「入っている」と答える。
func TestSettleWaitsForItsOwnSave(t *testing.T) {
	e := newOpenEnv(t)
	uid := e.person(t)
	in := UpdateInput{BaseVersion: e.version(t, uid), DisplayName: sp("X")}
	commit := e.holdName(t, uid, "X")
	commit()
	out, err := e.s.Settle(t.Context(), uid, in)
	if err != nil || out.Answer != AnswerSaved || out.Profile.DisplayName != "X" || out.Profile.Version != in.BaseVersion+1 {
		t.Errorf("締め = %+v %v、ほしいのは「入っている」で、版は 1 つだけ進む", out, err)
	}
}

// q12・J4：締めの返事がなくなり、サーバーが起動し直し、もう一度締める（「分からない」）。そのあと X が着いても、入らない。
func TestSettleTwiceThenLateSave(t *testing.T) {
	e := newOpenEnv(t)
	uid := e.person(t)
	x := UpdateInput{BaseVersion: e.version(t, uid), DisplayName: sp("X")}
	if out, err := e.s.Settle(t.Context(), uid, x); err != nil || out.Answer != AnswerNotSaved {
		t.Fatalf("1 本目 = %+v %v", out, err)
	}
	want := e.state(t, uid)
	e.s = NewService(e.s.pool, storage.NewMemory()) // 起動し直した：メモリーの物は、何も残っていない
	if out, err := e.s.Settle(t.Context(), uid, x); err != nil || out.Answer != AnswerUnknown {
		t.Fatalf("2 本目 = %+v %v", out, err)
	}
	var stale *StaleError
	if _, err := e.s.Update(t.Context(), uid, x); !errors.As(err, &stale) || e.state(t, uid) != want {
		t.Errorf("遅れた保存 = %v、値 %s → %s", err, want, e.state(t, uid))
	}
}

// Z3：前からある行にも、1 以上の版が必ず入る（列が空を許さず、はじめの値が 1）。
func TestProfileVersionAlwaysSet(t *testing.T) {
	e := newOpenEnv(t)
	var nullable, first string
	if err := e.s.pool.QueryRow(t.Context(), `SELECT is_nullable, column_default FROM information_schema.columns
		WHERE table_name = 'users' AND column_name = 'profile_version'`).Scan(&nullable, &first); err != nil {
		t.Fatal(err)
	}
	if nullable != "NO" || first != "1" || e.version(t, e.person(t)) != 1 {
		t.Errorf("空を許す=%s・はじめの値=%s", nullable, first)
	}
}

// Y1〜Y3・Y7：くらべ方は、保存と同じ直し方をする。保存して、同じ中身で締めると「入っている」。1 つだけちがえば「分からない」。
func TestSettleSameWords(t *testing.T) {
	cases := []struct {
		id  string
		in  UpdateInput
		now string // 保存したあとの名前（空なら見ない）
	}{
		{"前後の空白", UpdateInput{DisplayName: sp("  名前 ")}, "名前"},
		{"U+0085 が前後", UpdateInput{DisplayName: sp("\u0085名前\u0085")}, "名前"},
		{"濁点が別の字", UpdateInput{DisplayName: sp("か\u3099")}, "\u304c"},
		{"空のステータス", UpdateInput{StatusText: sp("")}, ""},
		{"空白だけのステータス", UpdateInput{StatusText: sp("  ")}, ""},
		{"絵文字なし", UpdateInput{StatusEmoji: sp("")}, ""},
		{"30 文字", UpdateInput{DisplayName: sp(strings.Repeat("あ", 30))}, strings.Repeat("あ", 30)},
		{"画像を外す", UpdateInput{Avatar: &AvatarChange{Remove: true}}, ""},
		{"4 つ全部", UpdateInput{DisplayName: sp(" 名前 "), StatusEmoji: sp("😀"), StatusText: sp("文 ")}, "名前"},
	}
	for _, c := range cases {
		t.Run(c.id, func(t *testing.T) {
			e := newOpenEnv(t)
			uid := e.person(t)
			// 前もって別の値を入れる（空にする保存も、値が変わるように）。
			if _, err := e.saveNow(t, uid, UpdateInput{StatusEmoji: sp("👍"), StatusText: sp("前"), Avatar: up(e.one(t, uid))}); err != nil {
				t.Fatal(err)
			}
			in := c.in
			if c.id == "4 つ全部" {
				in.Avatar = up(e.one(t, uid))
			}
			in.BaseVersion = e.version(t, uid)
			got, err := e.s.Update(t.Context(), uid, in)
			if err != nil || !got.Changed {
				t.Fatalf("保存 = %+v %v", got, err)
			}
			if c.now != "" && got.Profile.DisplayName != c.now {
				t.Errorf("名前 %q、ほしいのは %q", got.Profile.DisplayName, c.now)
			}
			answer := func(what string, in UpdateInput, want Answer) {
				t.Helper()
				if out, err := e.s.Settle(t.Context(), uid, in); err != nil || out.Answer != want {
					t.Errorf("%s：締め = %+v %v、ほしいのは %s", what, out, err, want)
				}
			}
			answer("同じ中身", in, AnswerSaved)
			if out, err := e.s.Update(t.Context(), uid, in); err != nil || out.Changed {
				t.Errorf("同じ保存の 2 回目 = %+v %v", out, err)
			}
			other := in
			other.DisplayName = sp("ちがう名前")
			answer("名前だけちがう", other, AnswerUnknown)
			other = in
			other.StatusText = sp("ちがう文")
			answer("ステータスだけちがう", other, AnswerUnknown)
			other = in
			other.StatusEmoji = sp("🎉")
			answer("絵文字だけちがう", other, AnswerUnknown)
			other = in
			other.Avatar = up(1 << 50)
			answer("画像だけちがう", other, AnswerUnknown)
		})
	}
}

// Y4・Y6：入力の決まりに断られる保存も、締めれば「入っていない」（K26）。断られた保存は、版も進めない。
func TestSettleRefusedInput(t *testing.T) {
	for id, in := range map[string]UpdateInput{
		"U+FEFF":        {DisplayName: sp("\uFEFF名前")},
		"U+200B":        {DisplayName: sp("名\u200b前")},
		"31 文字":         {DisplayName: sp(strings.Repeat("あ", 31))},
		"空の名前":          {DisplayName: sp("")},
		"51 文字のステータス":   {StatusText: sp(strings.Repeat("あ", 51))},
		"使えない絵文字":       {StatusEmoji: sp("x")},
		"名前の中に NUL の文字": {DisplayName: sp("a\x00b")},
	} {
		t.Run(id, func(t *testing.T) {
			e := newOpenEnv(t)
			uid := e.person(t)
			before, v := e.state(t, uid), e.version(t, uid)
			in.BaseVersion = v
			var fields FieldErrors
			if _, err := e.s.Update(t.Context(), uid, in); !errors.As(err, &fields) || e.version(t, uid) != v {
				t.Fatalf("保存 = %v・版 %d（前は %d）", err, e.version(t, uid), v)
			}
			if out, err := e.s.Settle(t.Context(), uid, in); err != nil || out.Answer != AnswerNotSaved || out.Profile.Version != v+1 {
				t.Errorf("締め = %+v %v", out, err)
			}
			if e.state(t, uid) != before {
				t.Error("値が変わった")
			}
		})
	}
}

// Y5・K14：版がない・変える欄がない保存と締めは、何もしない。
func TestSettleBadShape(t *testing.T) {
	e := newOpenEnv(t)
	uid := e.person(t)
	v := e.version(t, uid)
	for _, c := range []struct {
		name string
		in   UpdateInput
		want error
	}{
		{"版がない", UpdateInput{DisplayName: sp("N")}, ErrNoVersion},
		{"版が負", UpdateInput{BaseVersion: -1, DisplayName: sp("N")}, ErrNoVersion},
		{"欄がない", UpdateInput{BaseVersion: v}, ErrNothingToSave},
		{"画像の番号と「外す」の両方", UpdateInput{BaseVersion: v, Avatar: &AvatarChange{UploadID: 1, Remove: true}}, ErrNothingToSave},
	} {
		if _, err := e.s.Update(t.Context(), uid, c.in); !errors.Is(err, c.want) {
			t.Errorf("%s：保存 = %v", c.name, err)
		}
		if _, err := e.s.Settle(t.Context(), uid, c.in); !errors.Is(err, c.want) {
			t.Errorf("%s：締め = %v", c.name, err)
		}
	}
	if got := e.version(t, uid); got != v {
		t.Errorf("版が進んだ：%d → %d", v, got)
	}
}

// I8：締め・保存・アップロード・「消して」が同時でも、500 や止まり合いにならない。
func TestSettleTogether(t *testing.T) {
	e := newOpenEnv(t)
	uid := e.person(t)
	done := make(chan error)
	for i := range 40 {
		id := e.one(t, uid)
		in := UpdateInput{BaseVersion: e.version(t, uid), DisplayName: sp(fmt.Sprint("n", i)), Avatar: up(id)}
		jobs := []func() error{
			func() error { _, err := e.s.Update(t.Context(), uid, in); return err },
			func() error { _, err := e.s.Settle(t.Context(), uid, in); return err },
			func() error { _, err := e.s.Settle(t.Context(), uid, in); return err },
			func() error { return e.s.RemoveUpload(t.Context(), uid, id) },
			func() error { r := <-e.upload(t.Context(), uid); return r.err },
		}
		for _, job := range jobs {
			go func() { done <- job() }()
		}
		for range jobs {
			var stale *StaleError
			if err := <-done; err != nil && !errors.As(err, &stale) && !errors.Is(err, ErrUploadUnavailable) {
				t.Errorf("%d 回目：%v", i, err)
			}
		}
	}
}

// 順番を混ぜる：2 つのタブが保存し、どれかを止め、締め、止まっていた物をあとで通す。
// 守ること（I1）：締めた保存は、あとから通しても、値も版も変えない。
func TestSettleMixed(t *testing.T) {
	e := newOpenEnv(t)
	resent, late := 0, 0
	for seed := range 60 {
		r := rand.New(rand.NewPCG(uint64(seed), 245))
		uid := e.person(t)
		base := [2]int64{1, 1} // タブごとの、見ている版
		var sealed []UpdateInput
		var log []string
		for i := range 40 {
			tab := r.IntN(2)
			in := UpdateInput{BaseVersion: base[tab]}
			switch r.IntN(3) {
			case 0:
				in.DisplayName = sp(fmt.Sprint("n", i%5))
			case 1:
				in.StatusText = sp(fmt.Sprint("s", i%5))
			case 2:
				in.Avatar = &AvatarChange{Remove: true}
				if r.IntN(3) > 0 {
					in.Avatar = up(e.one(t, uid))
				}
			}
			switch op := r.IntN(4); {
			case op < 2: // ふつうに届く。古ければ、返事の版で送り直す
				out, err := e.s.Update(t.Context(), uid, in)
				var stale *StaleError
				if errors.As(err, &stale) {
					resent++
					in.BaseVersion = stale.Profile.Version
					out, err = e.s.Update(t.Context(), uid, in)
				}
				log = append(log, fmt.Sprintf("タブ%d 保存 版%d → %v", tab, in.BaseVersion, err))
				if errors.Is(err, ErrUploadUnavailable) {
					continue
				}
				if err != nil {
					t.Fatalf("種 %d：%v\n%s", seed, err, strings.Join(log, "\n"))
				}
				base[tab] = out.Profile.Version
			case op == 2: // 止まる → 締める
				out, err := e.s.Settle(t.Context(), uid, in)
				if err != nil {
					t.Fatalf("種 %d：%v", seed, err)
				}
				log = append(log, fmt.Sprintf("タブ%d 締め 版%d → %s", tab, in.BaseVersion, out.Answer))
				base[tab] = out.Profile.Version
				sealed = append(sealed, in)
			case len(sealed) > 0: // 止まっていた物が、いま着く
				before, v := e.state(t, uid), e.version(t, uid)
				x := sealed[r.IntN(len(sealed))]
				_, _ = e.s.Update(t.Context(), uid, x)
				late++
				if got := e.state(t, uid); got != before || e.version(t, uid) != v {
					t.Fatalf("種 %d：締めた保存（版 %d）が効いた：%s → %s\n%s", seed, x.BaseVersion, before, got, strings.Join(log, "\n"))
				}
			}
		}
	}
	if resent == 0 || late == 0 {
		t.Errorf("送り直し %d 回・締めたあとに着いた %d 回（どちらも起きていないと、確かめになっていない）", resent, late)
	}
}
