package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 保存前のアバター（docs/matrix-avatar-keep.md）の、途中で切れる・去る・ほかのタブと重なる場面。

// avCutEnv は、見張りつきの受け口を、アバターのテストの道具（prfEnv）でも使えるようにしたもの。
func avCutEnv(t *testing.T) (cxEnv, prfEnv) {
	t.Helper()
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	return e, prfEnv{h: e.h, pool: e.pool, store: e.store, hub: e.hub}
}

// 「変えたアバターを保存する」1 回。小さい番号の画像（消える）と、保存する画像の 2 つを持つ。
type avSave struct {
	c          cxCase
	p          prfP
	small, pic int64
}

func newAvSave(t *testing.T, e cxEnv, pe prfEnv) avSave {
	t.Helper()
	m := e.newPerson(t, "active")
	p := prfP(m)
	small := pe.mustUpload(t, p, prfPNG(8, 8)).ID
	pic := pe.mustUpload(t, p, prfPNG(9, 9)).ID
	return avSave{p: p, small: small, pic: pic, c: cxCase{
		method: http.MethodPost, path: "/api/me/profile", ctype: "application/json", who: m, expectUser: true,
		body: cxJSON(t, map[string]any{"base_version": pe.row(t, m.id).Version, "avatar": map[string]any{"upload_id": pic}}), okCode: http.StatusOK,
	}}
}

// want は、「全部前のまま」か「全部できた」かのどちらかであること（半端がない。I2・I9）。できていれば true。
func (a avSave) want(t *testing.T, pe prfEnv, label string) bool {
	t.Helper()
	rows, now := pe.upRows(t, a.p.id), pe.row(t, a.p.id).UploadID
	switch {
	case now == 0 && len(rows) == 2 && rows[0].Ready && rows[1].Ready:
		return false
	case now == a.pic && len(rows) == 0:
		return true
	}
	t.Errorf("%s：半端な形（アバター %d・残った行 %+v）", label, now, rows)
	return false
}

// 表ケ j1・j2、表カ x7/u3・x9/u3・x11/u3：アバターの保存のどの文で、DB の線が切れても・相手が去っても、半端にならない。
// もう一度保存すれば、必ずできる（確定の結果が分からなかった時もふくむ）。
func TestAvatarSaveCut(t *testing.T) {
	e, pe := avCutEnv(t)
	dry := newAvSave(t, e, pe)
	sh := e.dry(t, dry.c)
	if !sh.hasTx() || !dry.want(t, pe, "何もしない時") {
		t.Fatalf("保存の文の並びが想定とちがう: %v", sh.seq)
	}
	again := func(t *testing.T, a avSave, label string) {
		t.Helper()
		pe.mustSave(t, a.p, map[string]any{"avatar": map[string]any{"upload_id": a.pic}})
		if !a.want(t, pe, label+"・もう一度の保存") {
			t.Errorf("%s：もう一度保存しても、できていない", label)
		}
		pe.wantNoOrphans(t, label)
	}
	for i := sh.begin + 1; i <= sh.commits[0]; i++ {
		name := itoa(int64(i)) + " " + strings.Join(strings.Fields(sh.seq[i])[:min(3, len(strings.Fields(sh.seq[i])))], " ")
		t.Run("線が切れた／"+name, func(t *testing.T) {
			a := newAvSave(t, e, pe)
			res := e.exec(t, a.c, false, e.killAtStart(t, i))
			if res.rec.Code != http.StatusInternalServerError || a.want(t, pe, name) {
				t.Errorf("返事 = %d（%s）、ほしいのは 500 で、何も変わらないこと", res.rec.Code, res.rec.Body.String())
			}
			e.wantError(t, name)
			again(t, a, name)
		})
		t.Run("去った／"+name, func(t *testing.T) {
			a := newAvSave(t, e, pe)
			res := e.exec(t, a.c, false, cxCancelAtStart(i))
			if done := a.want(t, pe, name); done != (res.rec.Code == http.StatusOK) {
				t.Errorf("返事 = %d なのに、保存できたか = %v", res.rec.Code, done)
			}
			again(t, a, name)
		})
	}
}

// 「文は DB で効いたが、返事が届かなかった」のまね：idx 番目の文を送る瞬間に、別の線で同じ文を同じ引数で流してから、その線を切る。
// rest が true なら、そのあとの文（後始末）も全部切る。
func (e cxEnv) lostAnswer(t *testing.T, idx int, rest bool) cxPlan {
	return func(p *cxProbe) {
		p.onStart = func(i int, sql string, _ context.Context, conn *pgx.Conn) {
			if i == idx {
				if _, err := e.admin.Exec(context.Background(), sql, p.args...); err != nil {
					t.Error(err)
				}
			}
			if i == idx || (rest && i > idx) {
				e.terminate(t, conn)
			}
		}
	}
}

// 表ウ w7/r6・r8：アップロードの文の結果が分からない。使える行が残るなら、ファイルも残る（I6）。
func TestAvatarUploadUnknown(t *testing.T) {
	e, pe := avCutEnv(t)
	up := cxAvatarUp()
	sh := cxUpShape(t, e, up)
	want500 := func(t *testing.T, res cxResult) {
		t.Helper()
		if res.rec.Code != http.StatusInternalServerError {
			t.Errorf("返事 = %d（%s）、ほしいのは 500", res.rec.Code, res.rec.Body.String())
		}
	}
	t.Run("r8 使えるようにする文は効いた・後始末もできない：使える行とファイルが、両方残る", func(t *testing.T) {
		c, p, _ := up.mk(t, e)
		want500(t, e.exec(t, c, false, e.lostAnswer(t, up.readyLast(sh), true)))
		row := pe.upRow(t, p.id)
		if !row.Ready {
			t.Fatalf("行 = %+v、ほしいのは、使える行が残ること", row)
		}
		if rec := pe.preview(t, prfP(p), row.ID, ""); rec.Code != http.StatusOK {
			t.Errorf("使える行があるのに、見本 = %d（ファイルが消えた）", rec.Code)
		}
	})
	t.Run("r8 使えるようにする文は効いた・後始末はできる：行もファイルも残らない", func(t *testing.T) {
		c, p, _ := up.mk(t, e)
		want500(t, e.exec(t, c, false, e.lostAnswer(t, up.readyLast(sh), false)))
		if rows := pe.upRows(t, p.id); len(rows) != 0 {
			t.Errorf("残った行 = %+v", rows)
		}
		pe.wantNoOrphans(t, "r8")
	})
	t.Run("r6 行を入れる文は効いた：入れかけの行が残り、24 時間の片づけが消す", func(t *testing.T) {
		c, p, _ := up.mk(t, e)
		want500(t, e.exec(t, c, false, e.lostAnswer(t, up.insertStart(sh), false)))
		row := pe.upRow(t, p.id)
		if !row.Found || row.Ready {
			t.Fatalf("行 = %+v、ほしいのは、入れかけの行", row)
		}
		pe.exec(t, `UPDATE avatar_uploads SET created_at = now() - interval '25 hours' WHERE user_id = $1`, p.id)
		if err := prfCleanup(context.Background(), pe); err != nil {
			t.Fatal(err)
		}
		if pe.upRow(t, p.id).Found || !pe.queued(t, row.Key) {
			t.Error("入れかけの行が、片づけで消えていない")
		}
	})
	t.Run("w6 線が切れた（文は効いていない）：行は残らず、ファイルは消えるか消す待ち行列", func(t *testing.T) {
		for _, at := range []int{up.insertStart(sh), up.readyLast(sh)} {
			c, p, _ := up.mk(t, e)
			want500(t, e.exec(t, c, false, e.killAtStart(t, at)))
			if rows := pe.upRows(t, p.id); len(rows) != 0 {
				t.Errorf("%d 番目の文：残った行 = %+v", at, rows)
			}
			pe.wantNoOrphans(t, "w6")
		}
	})
}

// countBody は、読まれた数を数える本文。
type countBody struct {
	r io.Reader
	n int
}

func (b *countBody) Read(p []byte) (int, error) {
	n, err := b.r.Read(p)
	b.n += n
	return n, err
}
func (b *countBody) Close() error { return nil }

// 表ウ w6/r2：番号を取れない時も、本文を読み捨ててから返す（読み残すと、つなぎが切れて「もう一度」の文が届かない）。
func TestAvatarNumberFailsReadsBody(t *testing.T) {
	e, _ := avCutEnv(t)
	up := cxAvatarUp()
	sh := cxUpShape(t, e, up)
	c, _, _ := up.mk(t, e)
	c.body = make([]byte, 3<<20)
	body := &countBody{r: strings.NewReader(string(c.body))}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := &cxProbe{cancel: cancel}
	e.killAtStart(t, sh.last-2)(p)
	req := c.request(context.WithValue(ctx, cxProbeKey{}, p))
	req.Body = body
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError || body.n != len(c.body) {
		t.Errorf("返事 = %d・読んだ数 = %d、ほしいのは 500 で、全部（%d）読むこと", rec.Code, body.n, len(c.body))
	}
}

// 表カ x8/u5（K13）：見本を読んでいる間に、その画像が保存されても、見本は出る（2 つの文に分けて読むと、間で見失う）。
func TestAvatarPreviewWhileSaving(t *testing.T) {
	e, pe := avCutEnv(t)
	get := func(a avSave) cxCase {
		return cxCase{method: http.MethodGet, path: "/api/me/avatar-uploads/" + itoa(a.pic), who: a.c.who, okCode: http.StatusOK}
	}
	dry := newAvSave(t, e, pe)
	sh := e.dry(t, get(dry))
	for i := range sh.seq {
		for _, end := range []bool{false, true} {
			a := newAvSave(t, e, pe)
			saved := false
			save := func(at int) {
				if at == i {
					saved = true
					pe.mustSave(t, a.p, map[string]any{"avatar": map[string]any{"upload_id": a.pic}})
				}
			}
			res := e.exec(t, get(a), false, func(p *cxProbe) {
				if end {
					p.onEnd = func(at int, _ string) { save(at) }
				} else {
					p.onStart = func(at int, _ string, _ context.Context, _ *pgx.Conn) { save(at) }
				}
			})
			if !saved || res.rec.Code != http.StatusOK {
				t.Errorf("%d 番目の文（終わり=%v）で保存した時の見本 = %d（保存した=%v）", i, end, res.rec.Code, saved)
			}
		}
	}
}

// 表ウ w4/r9・r10：アップロードの終わりぎわに、ほかのタブが、あとから選んだ画像を保存した。
func TestAvatarUploadLaterSaved(t *testing.T) {
	e, pe := avCutEnv(t)
	up := cxAvatarUp()
	sh := cxUpShape(t, e, up)
	t.Run("r9 確定のあと、返事の前：201 は届くが、見本は 404・保存は断る", func(t *testing.T) {
		c, m, _ := up.mk(t, e)
		p := prfP(m)
		var later int64
		res := e.exec(t, c, false, func(pr *cxProbe) {
			pr.onEnd = func(i int, _ string) {
				if i == up.readyLast(sh) {
					later = pe.mustUpload(t, p, prfPNG(9, 9)).ID
					pe.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": later}})
				}
			}
		})
		if res.rec.Code != http.StatusCreated {
			t.Fatalf("返事 = %d（%s）", res.rec.Code, res.rec.Body.String())
		}
		var id int64
		if err := pe.pool.QueryRow(t.Context(), `SELECT avatar_upload_id FROM users WHERE id = $1`, p.id).Scan(&id); err != nil || id != later {
			t.Errorf("アバター = %d（%v）、ほしいのは %d", id, err, later)
		}
		var got prfUp
		if err := json.Unmarshal(res.rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		mine := got.ID
		if mine >= later {
			t.Fatalf("番号 %d が、あとの %d より小さくない", mine, later)
		}
		if rec := pe.preview(t, p, mine, ""); rec.Code != http.StatusNotFound {
			t.Errorf("見本 = %d、ほしいのは 404", rec.Code)
		}
		prfWantErr(t, "前の画像の保存", pe.save(t, p, map[string]any{"avatar": map[string]any{"upload_id": mine}}),
			http.StatusConflict, "avatar_upload_unavailable", prfMsgUnavailable)
	})
	t.Run("r10 去ったあとの後始末の間：行もファイルも残らず、あとの画像はそのまま", func(t *testing.T) {
		c, m, _ := up.mk(t, e)
		p := prfP(m)
		var later int64
		res := e.exec(t, c, false, func(pr *cxProbe) {
			pr.onEnd = func(i int, _ string) {
				if i == up.readyLast(sh) {
					pr.cancel()
				}
			}
			pr.onStart = func(i int, _ string, _ context.Context, _ *pgx.Conn) {
				if i == up.readyLast(sh)+1 {
					later = pe.mustUpload(t, p, prfPNG(9, 9)).ID
					pe.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": later}})
				}
			}
		})
		if later == 0 || res.rec.Code != 499 {
			t.Fatalf("返事 = %d・後始末の間を通ったか = %v", res.rec.Code, later != 0)
		}
		if rows := pe.upRows(t, p.id); len(rows) != 0 || pe.row(t, p.id).UploadID != later {
			t.Errorf("残った行 = %+v・アバター = %d（%d のはず）", rows, pe.row(t, p.id).UploadID, later)
		}
		pe.wantNoOrphans(t, "r10")
		if n := len(e.log.Find(slog.LevelError, "")); n != 0 {
			t.Errorf("エラーの記録が %d 個", n)
		}
	})
}

// 表ケ i5・t5、表エ k10/d4、表カ x5/u5・x10/u5：ない番号・おかしい番号・消したあと・片づけたあとの見本は 404。
func TestAvatarUploadPaths(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool)
	p := e.person(t)
	for _, id := range []string{"0", "-1", "abc", "1.5", "9223372036854775807", "9223372036854775808", "%20"} {
		get := call(t, e.h, http.MethodGet, "/api/me/avatar-uploads/"+id, nil, p.c, nil)
		del := call(t, e.h, http.MethodPost, "/api/me/avatar-uploads/"+id+"/delete", nil, p.c, expectHeader(p.id))
		if get.Code != http.StatusNotFound || (del.Code != http.StatusNotFound && del.Code != http.StatusNoContent) {
			t.Errorf("番号 %s：見本 = %d・消して = %d", id, get.Code, del.Code)
		}
	}
	gone := func(what string, id int64) {
		t.Helper()
		if rec := e.preview(t, p, id, ""); rec.Code != http.StatusNotFound {
			t.Errorf("%s見本 = %d、ほしいのは 404", what, rec.Code)
		}
	}
	a, b := e.mustUpload(t, p, prfPNG(8, 8)).ID, e.mustUpload(t, p, prfPNG(9, 9)).ID
	if rec := e.deleteUpload(t, p, a); rec.Code != http.StatusNoContent {
		t.Errorf("消して = %d", rec.Code)
	}
	gone("消したあとの", a)
	e.exec(t, `UPDATE avatar_uploads SET created_at = now() - interval '25 hours' WHERE id = $1`, b)
	if err := prfCleanup(t.Context(), e); err != nil {
		t.Fatal(err)
	}
	gone("片づけたあとの", b)
}

// 表カ x5/u3：片づけは、保存が鍵を持っている行を待たずにとばし、ほかの行を消す。
func TestAvatarCleanupSkipsHeld(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool)
	p, q := e.person(t), e.person(t)
	// 1 回に消すのは古い順に 500 個までなので、DB にほかの残りがあっても、必ず入るくらい古くする。
	held, _ := e.insertUpload(t, p, true, "20 years")
	e.insertUpload(t, q, true, "20 years")
	tx, err := e.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(t.Context(), `SELECT 1 FROM avatar_uploads WHERE id = $1 FOR UPDATE`, held); err != nil {
		t.Fatal(err)
	}
	if _, err := message.NewService(e.pool).CleanupAvatarUploads(testwait.Context(t), message.UnsentLifetime); err != nil {
		t.Fatalf("鍵を持った行を待っている: %v", err)
	}
	if !e.upRow(t, p.id).Found || e.upRow(t, q.id).Found {
		t.Error("持っている行を残し、ほかの行を消す、になっていない")
	}
}

// 表オ o1/f6・o2/f9・o4/f9、表カ x1/u5・x4/u5：ログインしていない人の大きい本文は、返事を届けるための少し（256KB）しか読まない。やめた人も、自分の見本を何回でも見て、消せる。
func TestAvatarUploadByWho(t *testing.T) {
	e := newPrfEnv(t)
	body := &countBody{r: strings.NewReader(string(make([]byte, 3<<20)))}
	req := httptest.NewRequest(http.MethodPost, "/api/me/avatar-uploads", body)
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized || body.n > 256<<10 {
		t.Errorf("ログインなし = %d・読んだ数 = %d、ほしいのは 401 と、256KB 以下", rec.Code, body.n)
	}
	owner, gone, kicked := e.person(t), e.person(t), e.person(t)
	wid, cid := e.workspace(t, owner)
	e.join(t, wid, cid, gone)
	e.join(t, wid, cid, kicked)
	e.leave(t, wid, gone)
	e.kick(t, wid, owner, kicked)
	for _, p := range []prfP{gone, kicked} {
		id := e.mustUpload(t, p, prfPNG(8, 8)).ID
		first := e.preview(t, p, id, "")
		for range 3 {
			if again := e.preview(t, p, id, ""); again.Code != http.StatusOK || again.Body.String() != first.Body.String() {
				t.Errorf("見本 = %d（前と同じ中身のはず）", again.Code)
			}
		}
		if len(e.upRows(t, p.id)) != 1 {
			t.Error("見本を読んだだけで、行が変わった")
		}
		if rec := e.deleteUpload(t, p, id); rec.Code != http.StatusNoContent || len(e.upRows(t, p.id)) != 0 {
			t.Errorf("消して = %d・残った行 %d", rec.Code, len(e.upRows(t, p.id)))
		}
	}
}

// 表ウ w1/r1・r2：番号を取る文の所で去った。何も残らない。
func TestAvatarGoneAtNumber(t *testing.T) {
	e, pe := avCutEnv(t)
	up := cxAvatarUp()
	sh := cxUpShape(t, e, up)
	for name, plan := range map[string]cxPlan{"送る瞬間": cxCancelAtStart(sh.last - 2), "終わった瞬間": cxCancelAtEnd(sh.last - 2)} {
		c, p, _ := up.mk(t, e)
		res := e.exec(t, c, false, plan)
		if res.rec.Code != 499 || len(pe.upRows(t, p.id)) != 0 {
			t.Errorf("%s：返事 = %d・残った行 %d、ほしいのは 499 と 0", name, res.rec.Code, len(pe.upRows(t, p.id)))
		}
		e.wantGone(t, name)
		pe.wantNoOrphans(t, name)
	}
}
