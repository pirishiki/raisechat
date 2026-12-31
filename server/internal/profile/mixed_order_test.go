package profile

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 順番を混ぜた時の、保存前のアバター（docs/matrix-avatar-keep.md の「守る決まり」の I1・I2・I4〜I6・I8・I9）。
//   - TestAvatarMixedOrder：2 人の出来事を、種から選んだ順に 1 つずつ起こし、毎回、手本（モデル）と DB をくらべる
//   - TestAvatarMixedTogether：保存・「消して」・片づけ・アップロードを同時に回す（待ち合って止まらない。終わりに決まりが守られている）

// mixStore は、止めたいアップロードだけを、置き場に入れる直前で止める、まねの置き場。
type mixStore struct {
	*storage.Memory
	mu    sync.Mutex
	next  *mixGate // 次の 1 本を止める
	fails bool     // 次の 1 本を失敗させる
}

type mixGate struct {
	at    chan string // 止まったら、名前を送る
	going chan struct{}
}

var errMixStore = errors.New("置き場の失敗のまね")

func (m *mixStore) Put(ctx context.Context, key string, r io.Reader, size int64, ct string) error {
	m.mu.Lock()
	gate, fails := m.next, m.fails
	m.next, m.fails = nil, false
	m.mu.Unlock()
	if gate != nil {
		gate.at <- key
		<-gate.going
	}
	if fails {
		return errMixStore
	}
	return m.Memory.Put(ctx, key, r, size, ct)
}

func newMixEnv(t *testing.T) (makingEnv, *mixStore, *message.Service) {
	t.Helper()
	e := newMakingEnv(t)
	close(e.going) // ここでは、作る途中では止めない
	store := &mixStore{Memory: storage.NewMemory()}
	e.s = NewService(e.s.pool, store)
	return e, store, message.NewService(e.s.pool)
}

// named は、置き場のファイルの名前が、全部どれかの表にあるか（だれも知らないファイルが残らない。I6）。
func (e makingEnv) named(t *testing.T, store *mixStore) {
	t.Helper()
	keys := store.Keys()
	var unknown []string
	if err := e.s.pool.QueryRow(t.Context(),
		`SELECT coalesce(array_agg(k), '{}') FROM unnest($1::text[]) AS k
		  WHERE NOT EXISTS (SELECT 1 FROM avatar_uploads WHERE object_key = k)
		    AND NOT EXISTS (SELECT 1 FROM users WHERE avatar_key = k)
		    AND NOT EXISTS (SELECT 1 FROM file_deletions WHERE object_key = k)`, keys).Scan(&unknown); err != nil {
		t.Fatal(err)
	}
	if len(unknown) > 0 {
		t.Fatalf("だれも知らないファイルが残った：%v", unknown)
	}
}

// ---- 1 つずつ起こして、手本とくらべる

type mixPerson struct {
	id     int64
	rows   map[int64]bool // 番号 → 使えるか
	avatar int64          // 今のアバターにした番号（0＝なし）
	known  []int64        // この人の画面が知ったことのある番号（消えたものもふくむ）
	parked *mixParked     // 置き場の直前で止まっている 1 本
}

type mixParked struct {
	id     int64
	gate   *mixGate
	cancel context.CancelFunc
	res    chan makingRes
}

type mixRun struct {
	e      makingEnv
	store  *mixStore
	clean  *message.Service
	people [2]*mixPerson
	log    []string
}

func (r *mixRun) note(format string, args ...any) {
	r.log = append(r.log, fmt.Sprintf(format, args...))
}

func (r *mixRun) upload(t *testing.T, p *mixPerson, fails bool) {
	r.store.mu.Lock()
	r.store.fails = fails
	r.store.mu.Unlock()
	res := <-r.e.upload(t.Context(), p.id)
	if fails {
		r.note("人%d 置き場の失敗", p.id)
		if !errors.Is(res.err, errMixStore) {
			t.Fatalf("失敗のはず：%v", res.err)
		}
		return
	}
	if res.err != nil {
		t.Fatalf("アップロード：%v", res.err)
	}
	r.note("人%d 選ぶ=%d", p.id, res.up.ID)
	p.rows[res.up.ID] = true
	p.known = append(p.known, res.up.ID)
}

// park は、置き場の直前で止まった 1 本を作る（行はある・まだ使えない）。
func (r *mixRun) park(t *testing.T, p *mixPerson) {
	gate := &mixGate{at: make(chan string, 1), going: make(chan struct{})}
	r.store.mu.Lock()
	r.store.next = gate
	r.store.mu.Unlock()
	ctx, cancel := context.WithCancel(t.Context())
	res := r.e.upload(ctx, p.id)
	var key string
	select {
	case key = <-gate.at:
	case <-testwait.After():
		t.Fatal("止まらない")
	}
	var id int64
	if err := r.e.s.pool.QueryRow(t.Context(), `SELECT id FROM avatar_uploads WHERE object_key = $1`, key).Scan(&id); err != nil {
		t.Fatal(err)
	}
	p.parked = &mixParked{id: id, gate: gate, cancel: cancel, res: res}
	p.rows[id] = false
	r.note("人%d 選ぶ途中=%d", p.id, id)
}

func (r *mixRun) finish(t *testing.T, p *mixPerson, leave bool) {
	x := p.parked
	p.parked = nil
	if leave {
		x.cancel()
	}
	close(x.gate.going)
	res := <-x.res
	x.cancel()
	_, had := p.rows[x.id]
	r.note("人%d %d を進める（去った=%v・行=%v）→ %v", p.id, x.id, leave, had, res.err)
	switch {
	case leave:
		if res.err == nil {
			t.Fatal("去ったのに成功")
		}
		delete(p.rows, x.id)
	case !had:
		if !errors.Is(res.err, ErrUploadUnavailable) {
			t.Fatalf("行が消えていたのに：%v", res.err)
		}
	default:
		if res.err != nil || res.up.ID != x.id {
			t.Fatalf("進めた結果：%+v", res)
		}
		p.rows[x.id] = true
		p.known = append(p.known, x.id)
	}
}

func (r *mixRun) save(t *testing.T, p *mixPerson, id int64) {
	_, err := r.e.s.Update(t.Context(), p.id, UpdateInput{Avatar: &AvatarChange{UploadID: id}})
	r.note("人%d 保存=%d → %v", p.id, id, err)
	switch {
	case p.rows[id]:
		if err != nil {
			t.Fatalf("使える画像の保存が断られた：%v", err)
		}
		p.avatar = id
		for other, ready := range p.rows {
			if other == id || (other < id && ready) {
				delete(p.rows, other)
			}
		}
	case p.avatar == id:
		if err != nil {
			t.Fatalf("同じ保存の 2 回目が断られた：%v", err)
		}
	default:
		if !errors.Is(err, ErrUploadUnavailable) {
			t.Fatalf("使えない画像の保存 = %v", err)
		}
	}
}

func (r *mixRun) check(t *testing.T) {
	t.Helper()
	for _, p := range r.people {
		got := map[int64]bool{}
		rows, err := r.e.s.pool.Query(t.Context(), `SELECT id, ready FROM avatar_uploads WHERE user_id = $1`, p.id)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var id int64
			var ready bool
			if err := rows.Scan(&id, &ready); err != nil {
				t.Fatal(err)
			}
			got[id] = ready
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(got) != fmt.Sprint(p.rows) {
			t.Fatalf("人%d の行 = %v、手本は %v", p.id, got, p.rows)
		}
		var avatar int64
		var hasKey bool
		if err := r.e.s.pool.QueryRow(t.Context(), `SELECT coalesce(avatar_upload_id, 0), avatar_key IS NOT NULL FROM users WHERE id = $1`, p.id).Scan(&avatar, &hasKey); err != nil {
			t.Fatal(err)
		}
		if avatar != p.avatar || hasKey != (p.avatar != 0) {
			t.Fatalf("人%d のアバター = %d（画像 %v）、手本は %d", p.id, avatar, hasKey, p.avatar)
		}
		if used, _ := r.e.s.gate.making.Count(p.id); used != 0 {
			t.Fatalf("人%d の作っている数が %d のまま", p.id, used)
		}
	}
	r.e.named(t, r.store)
}

func TestAvatarMixedOrder(t *testing.T) {
	e, store, clean := newMixEnv(t)
	e.lockQueue(t)
	for seed := range uint64(150) {
		rnd := rand.New(rand.NewPCG(seed, 163))
		r := &mixRun{e: e, store: store, clean: clean}
		for i := range r.people {
			r.people[i] = &mixPerson{id: e.person(t), rows: map[int64]bool{}}
		}
		t.Run(fmt.Sprintf("種 %d", seed), func(t *testing.T) {
			// 落ちた時は、そこまでの順を出す（同じ種で、同じ順になる）。
			defer func() {
				if t.Failed() {
					t.Logf("順：\n%s", strings.Join(r.log, "\n"))
				}
			}()
			for range 14 {
				r.step(t, rnd)
				r.check(t)
			}
			for _, p := range r.people {
				if p.parked != nil {
					r.finish(t, p, false)
				}
			}
			r.check(t)
		})
	}
}

func (r *mixRun) step(t *testing.T, rnd *rand.Rand) {
	p, other := r.people[0], r.people[1]
	if rnd.IntN(4) == 0 {
		p, other = other, p
	}
	// 知っている番号（もう消えたもの・途中のものもふくむ）から 1 つ。
	pick := func() int64 {
		ids := slices.Clone(p.known)
		if p.parked != nil {
			ids = append(ids, p.parked.id)
		}
		if len(ids) == 0 {
			return 1
		}
		return ids[rnd.IntN(len(ids))]
	}
	switch rnd.IntN(12) {
	case 0, 1, 2:
		r.upload(t, p, false)
	case 3:
		r.upload(t, p, true)
	case 4, 5:
		if p.parked == nil {
			r.park(t, p)
		} else {
			r.finish(t, p, rnd.IntN(3) == 0)
		}
	case 6, 7:
		r.save(t, p, pick())
	case 8: // 「消して」。ときどき、ほかの人が頼む（何も起きない）。
		id, by := pick(), p
		if rnd.IntN(3) == 0 {
			by = other
		}
		if err := r.e.s.RemoveUpload(t.Context(), by.id, id); err != nil {
			t.Fatal(err)
		}
		r.note("人%d が %d を消して", by.id, id)
		if by == p {
			delete(p.rows, id)
		}
	case 9: // 画像を外す・名前だけの保存は、行を変えない。
		in := UpdateInput{StatusText: new(string)}
		if rnd.IntN(2) == 0 {
			in = UpdateInput{Avatar: &AvatarChange{Remove: true}}
			p.avatar = 0
		}
		if _, err := r.e.s.Update(t.Context(), p.id, in); err != nil {
			t.Fatal(err)
		}
		r.note("人%d 画像なしの保存（外す=%v）", p.id, in.Avatar != nil)
	case 10: // 24 時間たって、片づけが来る。
		id := pick()
		if _, err := r.e.s.pool.Exec(t.Context(), `UPDATE avatar_uploads SET created_at = now() - interval '25 hours' WHERE id = $1 AND user_id = $2`, id, p.id); err != nil {
			t.Fatal(err)
		}
		if _, err := r.clean.CleanupAvatarUploads(t.Context(), message.UnsentLifetime); err != nil {
			t.Fatal(err)
		}
		r.note("%d を片づけ", id)
		delete(p.rows, id)
	case 11: // 見本：使える行か、今のアバターなら読める。ほかの人には「ない」。
		id := pick()
		img, err := r.e.s.OpenUpload(t.Context(), p.id, id)
		if err == nil {
			_ = img.Object.Close()
		}
		if want := p.rows[id] || (p.avatar == id && id != 1); (err == nil) != want {
			t.Fatalf("見本 %d = %v、読めるはず＝%v", id, err, want)
		}
		if img, err := r.e.s.OpenUpload(t.Context(), other.id, id); err == nil {
			_ = img.Object.Close()
			t.Fatalf("ほかの人が %d を読めた", id)
		}
	}
}

// ---- 同時に回す

func TestAvatarMixedTogether(t *testing.T) {
	e, store, clean := newMixEnv(t)
	e.lockQueue(t)
	const rounds = 40
	for round := range 4 {
		uid := e.person(t)
		var mu sync.Mutex
		var ids []int64
		saved := map[int64]bool{}
		// 始める前に 1 枚入れて保存しておく（保存が 1 度も通らない回でも、アバターの決まりを見られるように）。
		first := <-e.upload(t.Context(), uid)
		if first.err != nil {
			t.Fatal(first.err)
		}
		ids = append(ids, first.up.ID)
		if _, err := e.s.Update(t.Context(), uid, UpdateInput{Avatar: &AvatarChange{UploadID: first.up.ID}}); err != nil {
			t.Fatal(err)
		}
		saved[first.up.ID] = true
		pick := func(rnd *rand.Rand) int64 {
			mu.Lock()
			defer mu.Unlock()
			return ids[len(ids)-1-rnd.IntN(min(len(ids), 6))]
		}
		var wg sync.WaitGroup
		fail := func(what string, err error) { t.Errorf("%d 回め %s：%v", round, what, err) }
		work := func(n int, f func(rnd *rand.Rand)) {
			for i := range n {
				wg.Go(func() {
					rnd := rand.New(rand.NewPCG(uint64(round), uint64(i)))
					for range rounds {
						f(rnd)
					}
				})
			}
		}
		// アップロードは 3 本まで（1 人が並べられる数）。
		work(3, func(*rand.Rand) {
			res := <-e.upload(t.Context(), uid)
			if res.err != nil && !errors.Is(res.err, ErrUploadUnavailable) {
				fail("アップロード", res.err)
				return
			}
			if res.err == nil {
				mu.Lock()
				ids = append(ids, res.up.ID)
				mu.Unlock()
			}
		})
		work(2, func(rnd *rand.Rand) {
			id := pick(rnd)
			_, err := e.s.Update(t.Context(), uid, UpdateInput{Avatar: &AvatarChange{UploadID: id}})
			switch {
			case err == nil:
				mu.Lock()
				saved[id] = true
				mu.Unlock()
			case !errors.Is(err, ErrUploadUnavailable):
				fail("保存", err)
			}
		})
		work(1, func(rnd *rand.Rand) {
			if err := e.s.RemoveUpload(t.Context(), uid, pick(rnd)); err != nil {
				fail("消して", err)
			}
		})
		work(2, func(rnd *rand.Rand) {
			if _, err := e.s.pool.Exec(t.Context(), `UPDATE avatar_uploads SET created_at = now() - interval '25 hours' WHERE id = $1`, pick(rnd)); err != nil {
				fail("古くする", err)
			}
			if _, err := clean.CleanupAvatarUploads(t.Context(), message.UnsentLifetime); err != nil {
				fail("片づけ", err)
			}
		})
		wg.Wait()
		if t.Failed() {
			return
		}
		var avatar int64
		var smaller int
		if err := e.s.pool.QueryRow(t.Context(), `SELECT coalesce(avatar_upload_id, 0) FROM users WHERE id = $1`, uid).Scan(&avatar); err != nil {
			t.Fatal(err)
		}
		if !saved[avatar] {
			t.Errorf("アバター %d は、保存に成功した番号ではない（成功は %d 個）", avatar, len(saved))
		}
		// いま、いちばん新しい番号を保存すると、それより小さい使える行は残らない（I9）。
		res := <-e.upload(t.Context(), uid)
		if res.err != nil {
			t.Fatal(res.err)
		}
		if _, err := e.s.Update(t.Context(), uid, UpdateInput{Avatar: &AvatarChange{UploadID: res.up.ID}}); err != nil {
			t.Fatal(err)
		}
		if err := e.s.pool.QueryRow(t.Context(), `SELECT count(*) FROM avatar_uploads WHERE user_id = $1`, uid).Scan(&smaller); err != nil {
			t.Fatal(err)
		}
		if smaller != 0 {
			t.Errorf("保存のあとに、行が %d 残った", smaller)
		}
		if used, _ := e.s.gate.making.Count(uid); used != 0 || e.peak.Load() != 1 {
			t.Errorf("作っている数 = %d、同時に作った最大 = %d", used, e.peak.Load())
		}
		e.named(t, store)
	}
}
