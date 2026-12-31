package bench

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// endpointRate・endpointCalls は、S3 の打ち方（1 秒に 5 回・10 秒＝50 回。7.4）。
const (
	endpointInterval = 200 * time.Millisecond
	endpointCalls    = 50
)

// call は、受け口を 1 回打つ処理（i は 0〜n-1。用意したものの何番目を使うか）。
type call func(ctx context.Context, i int) (status int, err error)

// route は、受け口 1 つの測り方。prepare は、n 回分の使い捨ての相手を用意して、打つ処理を返す。
type route struct {
	name    string
	prepare func(ctx context.Context, n int) (call, error)
}

// S3 は、50 の受け口を 1 つずつ測る（7.4）。最初の 5 秒は温まり（GET /api/me を打つだけで数えない）。
// only が空でなければ、名前にその文字を含む受け口だけを測る。
func S3(ctx context.Context, env Env, only string) (Result, error) {
	r := &s3{env: env, owner: env.Seed.People[0], member: env.Seed.People[1], ws: env.Seed.WorkspaceID, big: env.Seed.Channels[0]}
	// 温まり：接続を作り、DB の中身をメモリーに載せる（数えない）。
	fireAll(ctx, Schedule(time.Now(), 100*time.Millisecond, int(warmup/(100*time.Millisecond))), func(c context.Context, _ time.Time, _ int) {
		_, _, _ = env.Client.Do(c, http.MethodGet, "/api/me", r.member.Token, nil, "")
	})
	routes := r.routes()
	if len(routes) != 50 {
		return Result{}, fmt.Errorf("受け口の表が %d 個です（50 のはず。server.go の受け口を足した・消したなら、表も直す）", len(routes))
	}
	if err := checkOnly(routes, only); err != nil {
		return Result{}, err
	}
	res := Result{Name: "S3 受け口（1 秒に 5 回・10 秒）"}
	for _, rt := range routes {
		if only != "" && !strings.Contains(rt.name, only) {
			continue
		}
		if ctx.Err() != nil {
			res.Partial = true
			break
		}
		fire, err := rt.prepare(ctx, endpointCalls)
		if err != nil {
			res.Lines = append(res.Lines, Line{Name: rt.name, Note: "用意できません: " + err.Error()})
			continue
		}
		start := time.Now().Add(100 * time.Millisecond)
		t := NewTally(start, 0, okStatuses...)
		if fireAll(ctx, Schedule(start, endpointInterval, endpointCalls), func(c context.Context, planned time.Time, i int) {
			st, err := fire(c, i)
			t.Add(planned, time.Now(), st, err)
		}) {
			res.Partial = true
		}
		res.Lines = append(res.Lines, Line{Name: rt.name, Summary: t.Summary()})
	}
	// 遅い順（95%）に並べる。
	sort.SliceStable(res.Lines, func(a, b int) bool { return res.Lines[a].Summary.P95 > res.Lines[b].Summary.P95 })
	return res, nil
}

type s3 struct {
	env           Env
	owner, member SeededPerson
	ws, big       int64
}

func (r *s3) get(ctx context.Context, path, token string) (int, error) {
	st, _, err := r.env.Client.Do(ctx, http.MethodGet, path, token, nil, "")
	return st, err
}

func (r *s3) post(ctx context.Context, path, token string, body any) (int, []byte, error) {
	if body == nil {
		return r.env.Client.Do(ctx, http.MethodPost, path, token, nil, "")
	}
	return r.env.Client.JSON(ctx, http.MethodPost, path, token, body)
}

func (r *s3) wsPath(rest string) string { return fmt.Sprintf("/api/workspaces/%d%s", r.ws, rest) }

func (r *s3) convPath(conv int64, rest string) string {
	return fmt.Sprintf("/api/workspaces/%d/conversations/%d%s", r.ws, conv, rest)
}

// same は、毎回同じ所を GET する受け口。
func (r *s3) same(name, path, token string) route {
	return route{name: name, prepare: func(context.Context, int) (call, error) {
		return func(c context.Context, _ int) (int, error) { return r.get(c, path, token) }, nil
	}}
}

// sendHTTP は、メッセージを送り、番号と版を返す（用意に使う）。
func (r *s3) sendHTTP(ctx context.Context, token string, conv int64, body string, extra map[string]any) (id, seq, change int64, err error) {
	m := map[string]any{"body": body, "client_key": newKey("prep")}
	for k, v := range extra {
		m[k] = v
	}
	st, b, err := r.post(ctx, r.convPath(conv, "/messages"), token, m)
	if err != nil {
		return 0, 0, 0, err
	}
	if st/100 != 2 {
		return 0, 0, 0, fmt.Errorf("送信が %d: %s", st, b)
	}
	id, seq, change = sentSeq(b)
	return id, seq, change, nil
}

// messages は、member が大きいチャンネルに n 件送って、番号と版を返す（用意）。
func (r *s3) messages(ctx context.Context, n int) (ids, changes []int64, err error) {
	for i := range n {
		id, _, ch, err := r.sendHTTP(ctx, r.member.Token, r.big, "用意 "+strconv.Itoa(i), nil)
		if err != nil {
			return nil, nil, err
		}
		ids = append(ids, id)
		changes = append(changes, ch)
	}
	return ids, changes, nil
}

// fresh は、オーナーが新しいワークスペースを作り、member も入れて、番号を返す（用意。製品の部品）。
// 種のワークスペースは、チャンネルが上限（100 個。Q-59）まであり、使える招待リンクも 10 個までなので、
// チャンネル・招待を増やす受け口は、新しいワークスペースで測る。
func (r *s3) fresh(ctx context.Context) (int64, error) {
	k := newKey("fws")
	created, err := workspace.NewService(r.env.Pool).CreateAfter(ctx, r.owner.ID, "測る用意 "+k[len(k)-8:], k, another)
	if err != nil {
		return 0, fmt.Errorf("ワークスペースを作れません: %w", err)
	}
	ws := created.Workspace.ID
	svc := invite.NewService(r.env.Pool)
	inv, err := svc.CreateAfter(ctx, r.owner.ID, ws, newKey("finv"), another)
	if err != nil {
		return 0, fmt.Errorf("招待リンクを作れません: %w", err)
	}
	if _, err := svc.Join(ctx, r.member.ID, inv.Invite.Token); err != nil {
		return 0, fmt.Errorf("参加できません: %w", err)
	}
	return ws, nil
}

// inviteRoom は、新しいワークスペース 1 つで作る招待リンクの数（使えるリンクは 10 個まで。fresh で 1 つ使った残り）。
const inviteRoom = 9

// freshMany は、新しいワークスペースを k 個作る。
func (r *s3) freshMany(ctx context.Context, k int) ([]int64, error) {
	out := make([]int64, 0, k)
	for range k {
		ws, err := r.fresh(ctx)
		if err != nil {
			return nil, err
		}
		out = append(out, ws)
	}
	return out, nil
}

// channels は、新しいワークスペースで、オーナーが n 個のパブリックチャンネルを作る（用意。製品の部品）。
func (r *s3) channels(ctx context.Context, n int, private bool) (int64, []int64, error) {
	ws, err := r.fresh(ctx)
	if err != nil {
		return 0, nil, err
	}
	svc := channel.NewService(r.env.Pool)
	out := make([]int64, 0, n)
	for range n {
		k := newKey("pch")
		c, err := svc.Create(ctx, r.owner.ID, ws, "p-"+k[len(k)-12:], "", private, k)
		if err != nil {
			return 0, nil, err
		}
		out = append(out, c.Channel.ID)
	}
	return ws, out, nil
}

// convIn は、ワークスペース ws の会話の道。
func convIn(ws, conv int64, rest string) string {
	return fmt.Sprintf("/api/workspaces/%d/conversations/%d%s", ws, conv, rest)
}

// upload は、token の人が会話に小さい PNG をアップロードし、添付の番号を返す。
func (r *s3) upload(ctx context.Context, token string, conv int64, i int) (int, int64, error) {
	q := url.Values{"name": {fmt.Sprintf("bench-%d.png", i)}}
	st, b, err := r.env.Client.Do(ctx, http.MethodPost, r.convPath(conv, "/attachments?"+q.Encode()), token, smallPNG(i), "application/octet-stream")
	if err != nil || st/100 != 2 {
		return st, 0, err
	}
	var a struct {
		Attachment struct {
			ID int64 `json:"id"`
		} `json:"attachment"`
	}
	_ = json.Unmarshal(b, &a)
	if a.Attachment.ID == 0 {
		return st, 0, fmt.Errorf("アップロードの返事から番号を読めません: %s", b)
	}
	return st, a.Attachment.ID, nil
}

// avatarUpload は、token の人が保存前のアバターをアップロードし、番号を返す。
func (r *s3) avatarUpload(ctx context.Context, token string, i int) (int, int64, error) {
	st, b, err := r.env.Client.Do(ctx, http.MethodPost, "/api/me/avatar-uploads", token, smallPNG(i), "image/png")
	if err != nil || st/100 != 2 {
		return st, 0, err
	}
	var a struct {
		ID int64 `json:"id"`
	}
	_ = json.Unmarshal(b, &a)
	return st, a.ID, nil
}

// profileVersion は、token の人のプロフィールの、今の版を読む（保存に付ける。用意に使う）。
func (r *s3) profileVersion(ctx context.Context, token string) (int64, error) {
	st, b, err := r.env.Client.Do(ctx, http.MethodGet, "/api/me/profile", token, nil, "")
	if err != nil || st/100 != 2 {
		return 0, fmt.Errorf("プロフィールの読み込みが %d: %v", st, err)
	}
	var p struct {
		Version int64 `json:"version"`
	}
	return p.Version, json.Unmarshal(b, &p)
}

func ids(ns []int64) string {
	s := make([]string, len(ns))
	for i, n := range ns {
		s[i] = strconv.FormatInt(n, 10)
	}
	return strings.Join(s, ",")
}

// CheckOnly は、S3 の -only が、どれかの受け口の名前に当たるかを確かめる。
// 種まき・S1 などを全部測ったあとの S3 で初めて気づくと、それまでの時間が無駄になるので、測る前に呼ぶ。
// 表の名前だけを使う（用意の処理は動かさない）ので、種も DB もいらない。
func CheckOnly(only string) error {
	return checkOnly((&s3{}).routes(), only)
}

func checkOnly(routes []route, only string) error {
	if only == "" {
		return nil
	}
	for _, rt := range routes {
		if strings.Contains(rt.name, only) {
			return nil
		}
	}
	return fmt.Errorf("-only %q に当たる受け口がありません（名前の一部を、結果の表の書き方で）", only)
}

// routes は、50 の受け口の表（server.go の HandleFunc と同じ数）。
func (r *s3) routes() []route {
	env := r.env
	m := r.member
	o := r.owner
	return []route{
		// ---- 読むだけ（GET 21） ----
		r.same("GET /api/health", "/api/health", ""),
		r.same("GET /api/me", "/api/me", m.Token),
		r.same("GET /api/me/profile", "/api/me/profile", m.Token),
		r.same("GET /api/unread", "/api/unread", m.Token),
		r.same("GET /api/workspaces", "/api/workspaces", m.Token),
		r.same("GET /api/workspaces/{id}", r.wsPath(""), m.Token),
		r.same("GET …/conversations/{c}/members", r.convPath(r.big, "/members"), m.Token),
		r.same("GET …/conversations/{c}/messages（新しい 50 件）", r.convPath(r.big, "/messages"), m.Token),
		r.same("GET /api/workspaces/{id}/members", r.wsPath("/members"), o.Token), // メンバーの一覧はオーナーだけ
		r.same("GET /api/workspaces/{id}/people", r.wsPath("/people"), m.Token),
		r.same("GET /api/workspaces/{id}/invites", r.wsPath("/invites"), o.Token),
		r.same("GET /api/workspaces/{id}/search（3 文字以上）", r.wsPath("/search?q="+url.QueryEscape("メッセージ")), m.Token),
		{name: "GET /api/users/profiles", prepare: func(context.Context, int) (call, error) {
			var ps []int64
			for _, p := range env.Seed.People[:min(10, len(env.Seed.People))] {
				ps = append(ps, p.ID)
			}
			path := "/api/users/profiles?ids=" + ids(ps)
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, m.Token) }, nil
		}},
		{name: "GET …/messages/{m}", prepare: func(ctx context.Context, _ int) (call, error) {
			ms, _, err := r.messages(ctx, 1)
			if err != nil {
				return nil, err
			}
			path := r.convPath(r.big, fmt.Sprintf("/messages/%d", ms[0]))
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, m.Token) }, nil
		}},
		{name: "GET …/messages/{m}/replies", prepare: func(ctx context.Context, _ int) (call, error) {
			ms, _, err := r.messages(ctx, 1)
			if err != nil {
				return nil, err
			}
			for i := range 3 {
				if _, _, _, err := r.sendHTTP(ctx, o.Token, r.big, "返信 "+strconv.Itoa(i), map[string]any{"parent_id": ms[0]}); err != nil {
					return nil, err
				}
			}
			path := r.convPath(r.big, fmt.Sprintf("/messages/%d/replies", ms[0]))
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, m.Token) }, nil
		}},
		{name: "GET /api/workspaces/{id}/messages（検索の読み直し）", prepare: func(ctx context.Context, _ int) (call, error) {
			ms, _, err := r.messages(ctx, 5)
			if err != nil {
				return nil, err
			}
			path := r.wsPath("/messages?ids=" + ids(ms))
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, m.Token) }, nil
		}},
		{name: "GET /api/invites/{token}", prepare: func(ctx context.Context, _ int) (call, error) {
			inv, err := invite.NewService(env.Pool).CreateAfter(ctx, o.ID, r.ws, newKey("pinv"), another)
			if err != nil {
				return nil, err
			}
			path := "/api/invites/" + inv.Invite.Token
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, m.Token) }, nil
		}},
		{name: "GET /api/attachments/{id}", prepare: func(ctx context.Context, _ int) (call, error) {
			st, aid, err := r.upload(ctx, m.Token, r.big, 0)
			if err != nil || st/100 != 2 {
				return nil, fmt.Errorf("アップロードが %d: %v", st, err)
			}
			if _, _, _, err := r.sendHTTP(ctx, m.Token, r.big, "添付つき", map[string]any{"attachment_ids": []int64{aid}}); err != nil {
				return nil, err
			}
			path := fmt.Sprintf("/api/attachments/%d", aid)
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, o.Token) }, nil
		}},
		{name: "GET /api/me/avatar-uploads/{id}", prepare: func(ctx context.Context, _ int) (call, error) {
			st, id, err := r.avatarUpload(ctx, o.Token, 1)
			if err != nil || st/100 != 2 {
				return nil, fmt.Errorf("アバターのアップロードが %d: %v", st, err)
			}
			path := fmt.Sprintf("/api/me/avatar-uploads/%d", id)
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, o.Token) }, nil
		}},
		{name: "GET /api/users/{id}/avatar", prepare: func(ctx context.Context, _ int) (call, error) {
			st, id, err := r.avatarUpload(ctx, m.Token, 2)
			if err != nil || st/100 != 2 {
				return nil, fmt.Errorf("アバターのアップロードが %d: %v", st, err)
			}
			v, err := r.profileVersion(ctx, m.Token)
			if err != nil {
				return nil, err
			}
			st, b, err := r.post(ctx, "/api/me/profile", m.Token, map[string]any{"base_version": v, "avatar": map[string]any{"upload_id": id}})
			if err != nil || st/100 != 2 {
				return nil, fmt.Errorf("アバターの保存が %d: %v %s", st, err, b)
			}
			path := fmt.Sprintf("/api/users/%d/avatar", m.ID)
			return func(c context.Context, _ int) (int, error) { return r.get(c, path, o.Token) }, nil
		}},
		{name: "GET /ws（つなぐまで）", prepare: func(context.Context, int) (call, error) {
			return func(c context.Context, _ int) (int, error) {
				w, err := env.Client.DialWS(c, m.Token, func(WSEvent) {})
				if err != nil {
					return 0, err
				}
				w.Close()
				return http.StatusOK, nil
			}, nil
		}},

		// ---- 札（POST 3） ----
		{name: "POST /api/signup（パスワードの計算をふくむ）", prepare: func(context.Context, int) (call, error) {
			head, err := randomHead()
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/signup", "", map[string]any{
					"login_id": fmt.Sprintf("s%s_%05d", head, i), "password": Password, "display_name": "登録 " + strconv.Itoa(i)})
				return st, err
			}, nil
		}},
		{name: "POST /api/login（パスワードの計算をふくむ）", prepare: func(context.Context, int) (call, error) {
			ps := env.Seed.People
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/login", "", map[string]any{"login_id": ps[i%len(ps)].LoginID, "password": Password})
				return st, err
			}, nil
		}},
		{name: "POST /api/logout", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, 0, 0)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/logout", xs[i].Token, nil)
				return st, err
			}, nil
		}},

		// ---- メッセージ（POST 7） ----
		{name: "POST …/messages（送信）", prepare: func(context.Context, int) (call, error) {
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, r.convPath(r.big, "/messages"), m.Token, map[string]any{"body": "S3 送信 " + strconv.Itoa(i), "client_key": newKey("s3")})
				return st, err
			}, nil
		}},
		{name: "POST …/messages/{m}/edit", prepare: func(ctx context.Context, n int) (call, error) {
			ms, chs, err := r.messages(ctx, n)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, r.convPath(r.big, fmt.Sprintf("/messages/%d/edit", ms[i])), m.Token, map[string]any{"body": "直した " + strconv.Itoa(i), "base": chs[i]})
				return st, err
			}, nil
		}},
		{name: "POST …/messages/{m}/delete", prepare: func(ctx context.Context, n int) (call, error) {
			ms, _, err := r.messages(ctx, n)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, r.convPath(r.big, fmt.Sprintf("/messages/%d/delete", ms[i])), m.Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST …/reactions/add", prepare: func(ctx context.Context, n int) (call, error) {
			ms, _, err := r.messages(ctx, n)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, r.convPath(r.big, fmt.Sprintf("/messages/%d/reactions/add", ms[i])), o.Token, map[string]any{"emoji": "👍"})
				return st, err
			}, nil
		}},
		{name: "POST …/reactions/remove", prepare: func(ctx context.Context, n int) (call, error) {
			ms, _, err := r.messages(ctx, n)
			if err != nil {
				return nil, err
			}
			for _, id := range ms {
				if st, b, err := r.post(ctx, r.convPath(r.big, fmt.Sprintf("/messages/%d/reactions/add", id)), o.Token, map[string]any{"emoji": "👍"}); err != nil || st/100 != 2 {
					return nil, fmt.Errorf("リアクションの用意が %d: %v %s", st, err, b)
				}
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, r.convPath(r.big, fmt.Sprintf("/messages/%d/reactions/remove", ms[i])), o.Token, map[string]any{"emoji": "👍"})
				return st, err
			}, nil
		}},
		{name: "POST …/read（既読）", prepare: func(context.Context, int) (call, error) {
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, r.convPath(r.big, "/read"), m.Token, map[string]any{"seq": int64(i + 1)})
				return st, err
			}, nil
		}},
		{name: "POST …/attachments（アップロード）", prepare: func(ctx context.Context, n int) (call, error) {
			// 送っていない添付は 1 人 30 個まで（Q-182）なので、1 回ごとに別の人にする。
			xs, err := extraPeople(ctx, env.Pool, n, r.ws, o.ID)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.upload(c, xs[i].Token, r.big, i)
				return st, err
			}, nil
		}},

		// ---- 添付・アバター（POST 5） ----
		{name: "POST /api/attachments/{id}/delete", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, r.ws, o.ID)
			if err != nil {
				return nil, err
			}
			aids := make([]int64, n)
			for i := range n {
				st, aid, err := r.upload(ctx, xs[i].Token, r.big, i)
				if err != nil || st/100 != 2 {
					return nil, fmt.Errorf("アップロードが %d: %v", st, err)
				}
				aids[i] = aid
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, fmt.Sprintf("/api/attachments/%d/delete", aids[i]), xs[i].Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST /api/attachment-uploads/{key}/cancel", prepare: func(context.Context, int) (call, error) {
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/attachment-uploads/"+newKey("cancel")+"/cancel", m.Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST /api/me/avatar-uploads", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, 0, 0)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.avatarUpload(c, xs[i].Token, i)
				return st, err
			}, nil
		}},
		{name: "POST /api/me/avatar-uploads/{id}/delete", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, 0, 0)
			if err != nil {
				return nil, err
			}
			ups := make([]int64, n)
			for i := range n {
				st, id, err := r.avatarUpload(ctx, xs[i].Token, i)
				if err != nil || st/100 != 2 {
					return nil, fmt.Errorf("アバターのアップロードが %d: %v", st, err)
				}
				ups[i] = id
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, fmt.Sprintf("/api/me/avatar-uploads/%d/delete", ups[i]), xs[i].Token, nil)
				return st, err
			}, nil
		}},
		// 版は 1 回しか使えないので、同じ人で続けて打つと断られる。1 回ごとに別の人で打つ（作ったばかりの人の版は 1）。
		{name: "POST /api/me/profile", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, 0, 0)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/me/profile", xs[i].Token, map[string]any{"base_version": 1, "status_text": "測る " + strconv.Itoa(i)})
				return st, err
			}, nil
		}},
		{name: "POST /api/me/profile/settle", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, 0, 0)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/me/profile/settle", xs[i].Token, map[string]any{"base_version": 1, "status_text": "測る " + strconv.Itoa(i)})
				return st, err
			}, nil
		}},

		// ---- ワークスペース・チャンネル・DM（POST 6） ----
		{name: "POST /api/workspaces（作る）", prepare: func(context.Context, int) (call, error) {
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/workspaces", m.Token, map[string]any{"name": "測る作成 " + strconv.Itoa(i), "client_key": newKey("ws"), "after_id": another})
				return st, err
			}, nil
		}},
		{name: "POST /api/workspaces/{id}/channels（作る）", prepare: func(ctx context.Context, _ int) (call, error) {
			ws, err := r.fresh(ctx)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				k := newKey("ch")
				st, _, err := r.post(c, fmt.Sprintf("/api/workspaces/%d/channels", ws), o.Token, map[string]any{"name": "c-" + k[len(k)-12:], "description": "", "is_private": false, "client_key": k})
				return st, err
			}, nil
		}},
		{name: "POST …/conversations/{c}/delete", prepare: func(ctx context.Context, n int) (call, error) {
			ws, cs, err := r.channels(ctx, n, false)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, convIn(ws, cs[i], "/delete"), o.Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST …/conversations/{c}/join", prepare: func(ctx context.Context, n int) (call, error) {
			ws, cs, err := r.channels(ctx, n, false)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, convIn(ws, cs[i], "/join"), m.Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST …/conversations/{c}/leave", prepare: func(ctx context.Context, n int) (call, error) {
			ws, cs, err := r.channels(ctx, n, false)
			if err != nil {
				return nil, err
			}
			svc := channel.NewService(env.Pool)
			for _, cv := range cs {
				if _, err := svc.Join(ctx, m.ID, ws, cv); err != nil {
					return nil, err
				}
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, convIn(ws, cs[i], "/leave"), m.Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST …/conversations/{c}/members（チャンネルに招待）", prepare: func(ctx context.Context, n int) (call, error) {
			ws, cs, err := r.channels(ctx, n, true)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, convIn(ws, cs[i], "/members"), o.Token, map[string]any{"user_id": m.ID})
				return st, err
			}, nil
		}},
		{name: "POST /api/workspaces/{id}/dms（DM を始める）", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, r.ws, o.ID)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, r.wsPath("/dms"), m.Token, map[string]any{"user_id": xs[i].ID})
				return st, err
			}, nil
		}},

		// ---- 招待・メンバー（POST 7）。使える招待リンクは 1 つのワークスペースに 10 個までなので、新しいワークスペースで測る ----
		{name: "POST /api/workspaces/{id}/invites（作る）", prepare: func(ctx context.Context, n int) (call, error) {
			wss, err := r.freshMany(ctx, (n+inviteRoom-1)/inviteRoom)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, fmt.Sprintf("/api/workspaces/%d/invites", wss[i/inviteRoom]), o.Token, map[string]any{"client_key": newKey("inv"), "after_id": another})
				return st, err
			}, nil
		}},
		{name: "POST …/invites/{i}/revoke", prepare: func(ctx context.Context, n int) (call, error) {
			wss, err := r.freshMany(ctx, (n+inviteRoom-1)/inviteRoom)
			if err != nil {
				return nil, err
			}
			svc := invite.NewService(env.Pool)
			invs := make([]int64, n)
			for i := range n {
				inv, err := svc.CreateAfter(ctx, o.ID, wss[i/inviteRoom], newKey("rinv"), another)
				if err != nil {
					return nil, err
				}
				invs[i] = inv.Invite.ID
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, fmt.Sprintf("/api/workspaces/%d/invites/%d/revoke", wss[i/inviteRoom], invs[i]), o.Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST /api/invites/{token}/join", prepare: func(ctx context.Context, n int) (call, error) {
			xs, err := extraPeople(ctx, env.Pool, n, 0, 0)
			if err != nil {
				return nil, err
			}
			ws, err := r.fresh(ctx)
			if err != nil {
				return nil, err
			}
			inv, err := invite.NewService(env.Pool).CreateAfter(ctx, o.ID, ws, newKey("jinv"), another)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, "/api/invites/"+inv.Invite.Token+"/join", xs[i].Token, nil)
				return st, err
			}, nil
		}},
		{name: "POST /api/workspaces/{id}/leave（やめる）", prepare: func(ctx context.Context, n int) (call, error) {
			ws, err := r.fresh(ctx)
			if err != nil {
				return nil, err
			}
			xs, err := extraPeople(ctx, env.Pool, n, ws, o.ID)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, fmt.Sprintf("/api/workspaces/%d/leave", ws), xs[i].Token, map[string]any{"client_key": newKey("leave")})
				return st, err
			}, nil
		}},
		{name: "POST …/members/{u}/kick", prepare: func(ctx context.Context, n int) (call, error) {
			ws, err := r.fresh(ctx)
			if err != nil {
				return nil, err
			}
			xs, err := extraPeople(ctx, env.Pool, n, ws, o.ID)
			if err != nil {
				return nil, err
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, fmt.Sprintf("/api/workspaces/%d/members/%d/kick", ws, xs[i].ID), o.Token, map[string]any{"client_key": newKey("kick")})
				return st, err
			}, nil
		}},
		{name: "POST /api/workspaces/{id}/owner（譲る）", prepare: func(ctx context.Context, n int) (call, error) {
			// 譲るは 1 つのワークスペースで続けると順番が決まってしまうので、2 人ずつの別のワークスペースを n 個作る。
			froms, err := extraPeople(ctx, env.Pool, n, 0, 0)
			if err != nil {
				return nil, err
			}
			type pair struct{ ws, to int64 }
			pairs := make([]pair, n)
			for i, f := range froms {
				st, b, err := r.post(ctx, "/api/workspaces", f.Token, map[string]any{"name": "譲る " + strconv.Itoa(i), "client_key": newKey("ows")})
				if err != nil || st/100 != 2 {
					return nil, fmt.Errorf("ワークスペースの用意が %d: %v %s", st, err, b)
				}
				var cr struct {
					Workspace struct {
						ID int64 `json:"id"`
					} `json:"workspace"`
				}
				_ = json.Unmarshal(b, &cr)
				tos, err := extraPeople(ctx, env.Pool, 1, cr.Workspace.ID, f.ID)
				if err != nil {
					return nil, err
				}
				pairs[i] = pair{cr.Workspace.ID, tos[0].ID}
			}
			return func(c context.Context, i int) (int, error) {
				st, _, err := r.post(c, fmt.Sprintf("/api/workspaces/%d/owner", pairs[i].ws), froms[i].Token,
					map[string]any{"user_id": pairs[i].to, "client_key": newKey("own")})
				return st, err
			}, nil
		}},
	}
}
