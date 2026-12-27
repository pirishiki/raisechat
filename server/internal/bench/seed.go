package bench

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/argon2"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// Password は、種まきで作った全員のパスワード（S3 のログインで使う）。測る専用の DB にしか入れない。
const Password = "bench-password-1"

// sessionLife は、種まきの札の期限。製品の札の長さ（30 日）より 7 日長くする（7.3）。
// 製品は「いま＋30 日」と今の期限の差が 1 時間以上で延長を書くので、30 日ちょうどだと種まきの 1 時間後から
// 測る間に延長の書きこみが混ざる。7 日長くすれば、種まきから 7 日と 1 時間は延長が起きない。
const sessionLife = auth.SessionLifetime + 7*24*time.Hour

// SeededPerson は、種まきで作った人 1 人。
type SeededPerson struct {
	ID      int64
	LoginID string
	Token   string // この札で GET /api/me が通る（Cookie の raisechat_session に入れる）
}

// Seeded は、種まきの結果（DB 設計書の 7.7）。測る回が seed.json から読む。
type Seeded struct {
	WorkspaceID int64
	People      []SeededPerson
	// Channels は、SeedPlan.Channels と同じ順の会話の番号（0 番が大きいチャンネル＝general）。
	Channels []int64
	// DMs は、SeedPlan.DMs と同じ順の会話の番号。
	DMs []int64
}

// Seed は、plan のとおりに DB に入れる（DB 設計書の 7.3）。表を空にしない（足すだけ）。
// 人と札は SQL で直に入れる。ワークスペース・招待・参加・チャンネル・メッセージは製品の部品で作る
// （メンバーの行の見張り Q-273 を通る・通し番号や既読の決まりを崩さない）。最後に ANALYZE する。
// 同じ plan で 2 回呼んでもよい（ユーザー ID に毎回ちがう頭を付けるので、重ならない）。
func Seed(ctx context.Context, pool *pgxpool.Pool, plan SeedPlan) (Seeded, error) {
	var out Seeded
	if plan.People <= 0 {
		return out, fmt.Errorf("人が 0 人では種まきできません")
	}
	head, err := randomHead()
	if err != nil {
		return out, err
	}
	hash, err := passwordHash(Password)
	if err != nil {
		return out, err
	}

	// ① 人と札（SQL で直に。パスワードの計算は上の 1 回だけ）。
	people, err := insertPeople(ctx, pool, plan.People, head, hash)
	if err != nil {
		return out, err
	}
	userIDs := make([]int64, plan.People)
	logins := make([]string, plan.People)
	for i, p := range people {
		userIDs[i] = p.ID
		logins[i] = p.LoginID
	}
	out.People = people

	// ② ワークスペースと参加（製品の部品）。general が大きいチャンネル（全員が入る）。
	wsSvc := workspace.NewService(pool)
	created, err := wsSvc.CreateAfter(ctx, userIDs[0], "測る場所 "+head, key(head, "ws", 0), another)
	if err != nil {
		return out, fmt.Errorf("ワークスペースを作れません: %w", err)
	}
	wsID := created.Workspace.ID
	out.WorkspaceID = wsID
	invSvc := invite.NewService(pool)
	inv, err := invSvc.CreateAfter(ctx, userIDs[0], wsID, key(head, "inv", 0), another)
	if err != nil {
		return out, fmt.Errorf("招待リンクを作れません: %w", err)
	}
	for _, uid := range userIDs[1:] {
		if _, err := invSvc.Join(ctx, uid, inv.Invite.Token); err != nil {
			return out, fmt.Errorf("参加できません: %w", err)
		}
	}
	// 使い終わった招待リンクは無効にする（使えるリンクは 10 個まで。S3 の用意で足りなくならないように）。
	if err := invSvc.Revoke(ctx, userIDs[0], wsID, inv.Invite.ID); err != nil {
		return out, fmt.Errorf("招待リンクを無効にできません: %w", err)
	}

	// ③ チャンネル。0 番は general。そのあとは、オーナー（0 番の人）が作り（チャンネルを作れるのはオーナーだけ）、
	// 決めた人が参加する。オーナーが決めた人に入っていなければ、作ったあとに抜ける（入る人を plan のとおりにする）。
	chSvc := channel.NewService(pool)
	out.Channels = make([]int64, len(plan.Channels))
	for i, cp := range plan.Channels {
		if i == 0 {
			out.Channels[0] = created.GeneralConversationID
			continue
		}
		c, err := chSvc.Create(ctx, userIDs[0], wsID, fmt.Sprintf("ch-%s-%03d", head, i), "", false, key(head, "ch", i))
		if err != nil {
			return out, fmt.Errorf("チャンネルを作れません: %w", err)
		}
		out.Channels[i] = c.Channel.ID
		ownerIn := false
		for _, m := range cp.Members {
			if m == 0 {
				ownerIn = true
				continue
			}
			if _, err := chSvc.Join(ctx, userIDs[m], wsID, c.Channel.ID); err != nil {
				return out, fmt.Errorf("チャンネルに参加できません: %w", err)
			}
		}
		if !ownerIn {
			if _, err := chSvc.Leave(ctx, userIDs[0], wsID, c.Channel.ID); err != nil {
				return out, fmt.Errorf("作ったチャンネルから抜けられません: %w", err)
			}
		}
	}

	// ④ DM（製品の部品）。
	for _, pair := range plan.DMs {
		dm, err := wsSvc.StartDM(ctx, userIDs[pair[0]], wsID, userIDs[pair[1]])
		if err != nil {
			return out, fmt.Errorf("DM を始められません: %w", err)
		}
		out.DMs = append(out.DMs, dm.ConversationID)
	}

	// ⑤ メッセージ（製品の部品）。会話どうしは同時に入れてよい（会話の行の鍵は会話ごと）。
	// 同じ会話の中は 1 本ずつ（番号の順をそろえ、鍵の取り合いで種まきが遅くならないように）。
	msgSvc := message.NewService(pool)
	g := newGroup(ctx, 4)
	var counter sync.Mutex
	n := 0
	nextKey := func() string {
		counter.Lock()
		defer counter.Unlock()
		n++
		return key(head, "m", n)
	}
	for i, cp := range plan.Channels {
		conv := out.Channels[i]
		members := cp.Members
		total := cp.Messages
		g.Go(func() error {
			return fillConversation(g.ctx, msgSvc, wsID, conv, members, userIDs, logins, total, nextKey)
		})
	}
	if err := g.Wait(); err != nil {
		return out, err
	}

	// ⑥ 既読：偶数番の人は、入っている会話を終わりの 5 件前まで読んだことにする（未読の数を 0 と 100 の間にばらす）。
	for i, cp := range plan.Channels {
		for _, m := range cp.Members {
			if m%2 != 0 {
				continue
			}
			var last int64
			if err := pool.QueryRow(ctx, `SELECT last_seq FROM conversations WHERE id = $1`, out.Channels[i]).Scan(&last); err != nil {
				return out, fmt.Errorf("通し番号を読めません: %w", err)
			}
			if last-5 <= 0 {
				continue
			}
			if _, err := msgSvc.Read(ctx, userIDs[m], wsID, out.Channels[i], last-5); err != nil {
				return out, fmt.Errorf("既読にできません: %w", err)
			}
		}
	}

	// ⑦ 入れた直後の古い統計で、DB の読み方が本番と変わらないように（7.3）。
	if _, err := pool.Exec(ctx, `ANALYZE`); err != nil {
		return out, fmt.Errorf("ANALYZE できません: %w", err)
	}
	return out, nil
}

// fillConversation は、会話 1 つに total 件の本流のメッセージを入れる。
// 書く人は入っている人を順に回す。50 件に 1 件は前のメッセージへの返信を、20 件に 1 件はメンションを混ぜる。
func fillConversation(ctx context.Context, svc *message.Service, wsID, conv int64, members []int, userIDs []int64, logins []string,
	total int, nextKey func() string) error {
	if len(members) == 0 {
		return nil
	}
	var lastParent int64
	for j := range total {
		author := userIDs[members[j%len(members)]]
		body := fmt.Sprintf("測るためのメッセージ %d", j)
		var mentions message.MentionInput
		if j%20 == 19 && len(members) > 1 {
			to := logins[members[(j+1)%len(members)]]
			body = "@" + to + " " + body
			mentions.IDs = []string{to}
		}
		sent, err := svc.SendWith(ctx, author, wsID, conv, body, nextKey(), mentions)
		if err != nil {
			return fmt.Errorf("メッセージを送れません（会話 %d・%d 件目）: %w", conv, j, err)
		}
		if j%50 == 49 && lastParent != 0 {
			if _, err := svc.Reply(ctx, author, wsID, conv, lastParent, "返信 "+body, nextKey()); err != nil {
				return fmt.Errorf("返信を送れません（会話 %d）: %w", conv, err)
			}
		}
		if j%50 == 0 {
			lastParent = sent.Message.ID
		}
	}
	return nil
}

// key は、2 回押しの合言葉（16〜64 文字の英数字・_・-）。種まきの頭と種類と番号から作る。
func key(head, kind string, i int) string {
	return fmt.Sprintf("bench-%s-%s-%08d", head, kind, i)
}

// randomHead は、種まきごとにちがう 5 文字の頭（英小文字と数字）。ユーザー ID を重ねないため。
func randomHead() (string, error) {
	const letters = "abcdefghijklmnopqrstuvwxyz0123456789"
	b := make([]byte, 5)
	for i := range b {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(letters))))
		if err != nil {
			return "", fmt.Errorf("乱数を作れません: %w", err)
		}
		b[i] = letters[n.Int64()]
	}
	return string(b), nil
}

// randomToken は、札の文字（32 バイトのでたらめを 16 進で）。
func randomToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("乱数を作れません: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// passwordHash は、製品（auth の hashPassword）と同じ形のパスワードの形を作る。
// 製品の関数は外から呼べないので、同じ形をここで作る。形が変わったら S3 のログインが 401 になって気づける
// （期待しない返事として結果に出る）。
func passwordHash(password string) (string, error) {
	p := auth.DefaultHashParams
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("塩を作れません: %w", err)
	}
	k := argon2.IDKey([]byte(password), salt, p.Time, p.MemoryKiB, p.Threads, 32)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, p.MemoryKiB, p.Time, p.Threads,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(k)), nil
}

// sha256Hex は、札を DB に置く形（auth の hashToken と同じ：SHA-256 の 16 進）。
func sha256Hex(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// group は、同時に動かす数に上限のある仕事の集まり。最初の失敗で ctx を止め、その失敗を返す。
type group struct {
	parent context.Context
	ctx    context.Context
	cancel context.CancelFunc
	sem    chan struct{}
	wg     sync.WaitGroup
	once   sync.Once
	err    error
}

func newGroup(ctx context.Context, limit int) *group {
	c, cancel := context.WithCancel(ctx)
	return &group{parent: ctx, ctx: c, cancel: cancel, sem: make(chan struct{}, limit)}
}

// Go は、空きを待ってから f を動かす（止まったあとは動かさない）。
func (g *group) Go(f func() error) {
	select {
	case g.sem <- struct{}{}:
	case <-g.ctx.Done():
		return
	}
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		defer func() { <-g.sem }()
		if err := f(); err != nil {
			g.once.Do(func() { g.err = err; g.cancel() })
		}
	}()
}

// Wait は、全部が終わるのを待ち、最初の失敗を返す。外の ctx が終わっていれば、そのエラーを返す。
func (g *group) Wait() error {
	g.wg.Wait()
	g.cancel()
	if g.err != nil {
		return g.err
	}
	return g.parent.Err()
}

// insertPeople は、n 人と、その札を SQL で直に入れる（ユーザー ID は「b＋頭＋_＋番号」）。
// パスワードの形（hash）は全員同じものを使う（人数分の重い計算をしないため）。
func insertPeople(ctx context.Context, pool *pgxpool.Pool, n int, head, hash string) ([]SeededPerson, error) {
	people := make([]SeededPerson, n)
	tokenHashes := make([]string, n)
	logins := make([]string, n)
	names := make([]string, n)
	for i := range people {
		tok, err := randomToken()
		if err != nil {
			return nil, err
		}
		people[i].Token = tok
		people[i].LoginID = fmt.Sprintf("b%s_%05d", head, i)
		logins[i] = people[i].LoginID
		names[i] = fmt.Sprintf("測る人 %s %d", head, i)
		tokenHashes[i] = sha256Hex(tok)
	}
	rows, err := pool.Query(ctx,
		`INSERT INTO users (login_id, password_hash, display_name)
		 SELECT l, $2, n FROM unnest($1::text[], $3::text[]) AS x(l, n)
		 RETURNING id, login_id`, logins, hash, names)
	if err != nil {
		return nil, fmt.Errorf("人を入れられません: %w", err)
	}
	ids := map[string]int64{}
	for rows.Next() {
		var id int64
		var login string
		if err := rows.Scan(&id, &login); err != nil {
			rows.Close()
			return nil, err
		}
		ids[login] = id
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("人を入れられません: %w", err)
	}
	userIDs := make([]int64, n)
	for i := range people {
		people[i].ID = ids[people[i].LoginID]
		userIDs[i] = people[i].ID
	}
	if _, err := pool.Exec(ctx,
		`INSERT INTO sessions (token_hash, user_id, expires_at)
		 SELECT h, u, now() + $3::interval FROM unnest($1::text[], $2::bigint[]) AS x(h, u)`,
		tokenHashes, userIDs, fmt.Sprintf("%d seconds", int64(sessionLife.Seconds()))); err != nil {
		return nil, fmt.Errorf("札を入れられません: %w", err)
	}
	return people, nil
}

// CheckSeeded は、seed.json の種（大きいチャンネル・人・札）が、いまの DB にそろっているかを確かめる。
// 種まきが途中で止まった・別の seed.json をコピーした、で、ない人の札を打たないため（7.3）。
// ワークスペースの表は membership の部品の外で読まない決まり（Q-273）なので、会話の表で見る。
func CheckSeeded(ctx context.Context, pool *pgxpool.Pool, s Seeded) error {
	if len(s.People) == 0 || len(s.Channels) == 0 {
		return errors.New("seed.json に人か会話がありません（-do seed でまき直す）")
	}
	ids := make([]int64, 0, len(s.People))
	hashes := make([]string, 0, len(s.People))
	for _, p := range s.People {
		ids = append(ids, p.ID)
		hashes = append(hashes, sha256Hex(p.Token))
	}
	var conv, people, sessions int
	if err := pool.QueryRow(ctx,
		`SELECT (SELECT count(*) FROM conversations WHERE id = $1 AND workspace_id = $2),
		        (SELECT count(*) FROM users WHERE id = ANY($3)),
		        (SELECT count(*) FROM sessions WHERE token_hash = ANY($4) AND expires_at > now())`,
		s.Channels[0], s.WorkspaceID, ids, hashes).Scan(&conv, &people, &sessions); err != nil {
		return err
	}
	if conv != 1 || people != len(ids) || sessions != len(hashes) {
		return fmt.Errorf("seed.json が、いまの測る DB の種と合いません（会話 %d/1・人 %d/%d・札 %d/%d。種まきが途中で止まったなど。-do seed でまき直す）",
			conv, people, len(ids), sessions, len(hashes))
	}
	return nil
}
