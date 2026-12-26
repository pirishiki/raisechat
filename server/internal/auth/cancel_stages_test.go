package auth

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-47：DB 設計書 5.1 の D3（ログイン）の「Redis の頼み」の段階 × 起きたこと（a 去った・b 本当の失敗・f Redis 5 秒・d 止める）を、
// 台本（EVAL・EVALSHA）の何番目かで段階を決めて、1 マス 1 本で確かめる。作りの中身は見ない（段階の名前は台本の順番で決める）。
//
// 返ってくるエラーの見方（根拠：D3 の表の「499・Info」「503・Warn」の元になる区別）：
//   - a：errors.Is(err, context.Canceled)（499 にできる。ErrLoginUnavailable も一緒に包んでいてもよい：どちらを優先するかは受け口の決まり）。
//   - b・f：ErrLoginUnavailable で、context.Canceled ではない（503 にできる。相手は去っていない）。
//   - d：続く。ログインが成功する。

// stageHook は、台本の頼みを数えて、n 番目（0 から）の頼みの直前に act を呼ぶ redis.Hook。
// act がエラーを返したら、その頼みは Redis に届かずにそのエラーで失敗する。
//
// 台本は script.Run で呼ばれる：まず EVALSHA（短い名前）で頼み、Redis がその台本をまだ覚えていない
// （NOSCRIPT で断られた）ときだけ、EVAL（中身ごと）で頼み直す。まっさらな Redis（CI）では初めての台本が
// 2 回の頼みになるので、頼み直しの EVAL は同じ段階として数えず、act も呼ばない（Redis の覚え具合で段階がずれないように）。
// 裏で別の台本が同時に来ても取りちがえないよう、断られた台本を名前（sha）ごとに数えて覚える（evalRetries）。
type stageHook struct {
	mu      sync.Mutex
	n       int
	retries evalRetries
	act     func(i int) error
	onRead  func() // 記録を読んだ（HGETALL が成功した）直後
}

// evalRetries は、NOSCRIPT で断られた台本の名前（sha）ごとの、まだ来ていない頼み直しの数。
// 同じ台本が 2 つの流れで同時に断られることもあるので、旗ではなく数で持つ。呼ぶ側が mu を持って使う。
type evalRetries map[string]int

// isRetry は、この頼みが NOSCRIPT のあとの頼み直しの EVAL なら、覚えた数を 1 つ減らして true を返す。
func (r *evalRetries) isRetry(cmd redis.Cmder) bool {
	args := cmd.Args()
	if cmd.Name() != "eval" || len(args) < 2 || *r == nil {
		return false
	}
	body, _ := args[1].(string)
	sum := sha1.Sum([]byte(body))
	sha := hex.EncodeToString(sum[:])
	if (*r)[sha] == 0 {
		return false
	}
	(*r)[sha]--
	return true
}

// noteNoScript は、EVALSHA が NOSCRIPT で断られたら、その台本の頼み直しが 1 つ来ると覚える。
func (r *evalRetries) noteNoScript(cmd redis.Cmder, err error) {
	args := cmd.Args()
	if cmd.Name() != "evalsha" || len(args) < 2 || !redis.HasErrorPrefix(err, "NOSCRIPT") {
		return
	}
	sha, _ := args[1].(string)
	if *r == nil {
		*r = evalRetries{}
	}
	(*r)[strings.ToLower(sha)]++
}

func (h *stageHook) DialHook(next redis.DialHook) redis.DialHook { return next }

func (h *stageHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		name := cmd.Name()
		if name == "eval" || name == "evalsha" {
			h.mu.Lock()
			if h.retries.isRetry(cmd) {
				// NOSCRIPT のあとの頼み直し：同じ段階なので数えない。
				h.mu.Unlock()
			} else {
				i := h.n
				h.n++
				act := h.act
				h.mu.Unlock()
				if act != nil {
					if err := act(i); err != nil {
						return err
					}
				}
			}
		}
		err := next(ctx, cmd)
		if name == "evalsha" {
			h.mu.Lock()
			h.retries.noteNoScript(cmd, err)
			h.mu.Unlock()
		}
		if err == nil && name == "hgetall" && h.onRead != nil {
			h.onRead()
		}
		return err
	}
}

func (h *stageHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}

func (h *stageHook) count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.n
}

// newStageService は、頼みを数える部品を付けた Service。
func newStageService(t *testing.T) (*Service, *stageHook, *pgxpool.Pool) {
	t.Helper()
	svc, _, pool := newTestService(t)
	h := &stageHook{}
	svc.failures.rdb.AddHook(h)
	return svc, h, pool
}

// 段階の名前。台本の順番：札を取る（記録を読む）→ 札をのばす（renew。パスワードの計算の前）→ 間違いを書く・記録を消す（計算のあと）。
// 札を返す頼みは、この数え方には入らない（台本の頼みとして数えられていない）。
var stageNames = []string{"札を取る・記録を読む（begin）", "札をのばす（renew）", "間違いを書く・記録を消す"}

// stageSetup は、人を 1 人作り、正しい・間違ったパスワードのどちらで試すかを選べる呼び出しを返す。
func stageLogin(svc *Service, id string, correct bool) func(ctx context.Context) error {
	pw := "chigau-aikotoba"
	if correct {
		pw = goodPassword
	}
	return func(ctx context.Context) error {
		_, _, err := svc.Login(ctx, id, pw, "")
		return err
	}
}

// TestLoginStagesShape は、台本の頼みの数を数えて、段階の数が表（札を取る・のばす・書く／消す・返す）と合うことを確かめる。
// これが落ちたら、下の段階のテストの「何番目がどの段階か」の前提が崩れている。
func TestLoginStagesShape(t *testing.T) {
	for _, correct := range []bool{true, false} {
		name := map[bool]string{true: "正しいパスワード", false: "間違ったパスワード"}[correct]
		t.Run(name, func(t *testing.T) {
			svc, h, _ := newStageService(t)
			id := newID(t)
			mustSignup(t, svc, id)
			base := h.count()
			err := stageLogin(svc, id, correct)(context.Background())
			if correct && err != nil {
				t.Fatalf("ログインできません: %v", err)
			}
			if !correct {
				wantInvalid(t, err)
			}
			if got := h.count() - base; got != len(stageNames) {
				t.Fatalf("台本の頼みが %d 回。「%s」の %d 回のはず", got, strings.Join(stageNames, "」「"), len(stageNames))
			}
		})
	}
}

// TestLoginStageA は、D3 の a（去った）：各段階の台本の頼みの瞬間に相手が去ったら、Canceled を返す（503 にしない）。
// 札は返す。パスワードの計算は、札をのばす前までに 1 回済んでいる（計算中は打ち切りを見ない）。
func TestLoginStageA(t *testing.T) {
	for i, stage := range stageNames {
		for _, correct := range []bool{true, false} {
			name := stage + "・" + map[bool]string{true: "正しい", false: "間違い"}[correct]
			t.Run(name, func(t *testing.T) {
				svc, h, pool := newStageService(t)
				id := newID(t)
				mustSignup(t, svc, id)
				sessions := sessionCount(t, pool, id)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				base := h.count()
				h.act = func(n int) error {
					if n == base+i {
						cancel()
						return ctx.Err() // 去ったあとの頼みは、札が切れたことで失敗する
					}
					return nil
				}
				err := stageLogin(svc, id, correct)(ctx)
				if !errors.Is(err, context.Canceled) {
					t.Errorf("err = %v、ほしいのは取り消し（context.Canceled）", err)
				}
				if turnExists(t, svc, id) {
					t.Error("順番の札を返していません")
				}
				if got := sessionCount(t, pool, id); got != sessions {
					t.Errorf("取り消されたのに、ログインの札ができました: %d → %d", sessions, got)
				}
				// 計算の前に去ったら、計算しない。計算のあと（間違いを書く・記録を消す）に去ったら、計算は済んでいる（計算中は打ち切りを見ない）。
				switch {
				case i <= 1 && svc.verifyCount.Load() != 0:
					t.Errorf("計算の前に去ったのに、パスワードの計算をしました: %d 回", svc.verifyCount.Load())
				case i == 2 && svc.verifyCount.Load() != 1:
					t.Errorf("計算は済んでいるはずが、%d 回", svc.verifyCount.Load())
				}
			})
		}
	}
}

// TestLoginStageBF は、D3 の b（Redis・DB の本当の失敗）と f（Redis 5 秒）：各段階の頼みが失敗したら、ErrLoginUnavailable（503）。
// 相手は去っていないので Canceled は含めない。ログインの札は作らない。
// f は、Redis の 1 回の頼みの期限（5 秒）が切れた形（context.DeadlineExceeded）を、頼みの失敗として入れる
// （頼みに 5 秒の期限が付いていることは、failures_scene_test.go の場面 15 が確かめている）。
func TestLoginStageBF(t *testing.T) {
	kinds := []struct {
		name string
		err  error
	}{
		{"b 本当の失敗", errors.New("擬似的な Redis の失敗")},
		{"f 5 秒の期限", context.DeadlineExceeded},
	}
	for i, stage := range stageNames {
		for _, k := range kinds {
			for _, correct := range []bool{true, false} {
				name := stage + "・" + k.name + "・" + map[bool]string{true: "正しい", false: "間違い"}[correct]
				t.Run(name, func(t *testing.T) {
					svc, h, pool := newStageService(t)
					id := newID(t)
					mustSignup(t, svc, id)
					sessions := sessionCount(t, pool, id)
					base := h.count()
					h.act = func(n int) error {
						if n == base+i {
							return k.err
						}
						return nil
					}
					err := stageLogin(svc, id, correct)(context.Background())
					wantUnavailable(t, err)
					if errors.Is(err, context.Canceled) {
						t.Errorf("相手は去っていないのに、取り消しを含んでいます: %v", err)
					}
					if turnExists(t, svc, id) {
						t.Error("順番の札を返していません")
					}
					if got := sessionCount(t, pool, id); got != sessions {
						t.Errorf("503 のはずが、ログインの札ができました: %d → %d", sessions, got)
					}
				})
			}
		}
	}
}

// TestLoginStageD は、D3 の d（止める）：止める合図（StopWaiting）は、
//   - 札を取る頼みの 1 回目・札をのばす・書く／消す では、続く（ログインが成功する）。
//   - パスワードの計算の順番待ちでは、見ない（続く）。
//
// 断られて待っている間（waitRetry）は TestTurnA8StopWaitingEndsTurnWait が確かめている（待つのをやめて 503）。
func TestLoginStageD(t *testing.T) {
	for i, stage := range stageNames {
		t.Run(stage, func(t *testing.T) {
			svc, h, _ := newStageService(t)
			id := newID(t)
			mustSignup(t, svc, id)
			base := h.count()
			h.act = func(n int) error {
				if n == base+i {
					svc.failures.StopWaiting()
				}
				return nil
			}
			if err := stageLogin(svc, id, true)(context.Background()); err != nil {
				t.Errorf("止め始めても続くはずが、err = %v", err)
			}
		})
	}

	t.Run("パスワードの計算の順番を待っている間", func(t *testing.T) {
		svc, h, _ := newStageService(t)
		id := newID(t)
		mustSignup(t, svc, id)
		free := fillSlots(svc)
		defer free()
		read := make(chan struct{})
		var once sync.Once
		h.onRead = func() { once.Do(func() { close(read) }) }
		done := make(chan error, 1)
		go func() { done <- stageLogin(svc, id, true)(context.Background()) }()
		select {
		case <-read:
		case err := <-done:
			t.Fatalf("記録を読む前に Login が終わりました: err = %v", err)
		case <-testwait.After(): // 見切り（合否ではない）
			t.Fatal("Login が記録を読みません")
		}
		svc.failures.StopWaiting()
		free() // 順番が空く。止める合図を見ないので、ここから先に進んで成功する。
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("止め始めても続くはずが、err = %v", err)
			}
		case <-testwait.After(): // 見切り（合否ではない）
			t.Fatal("Login が終わりません")
		}
	})
}

// TestLoginHoldLimitAndCancelTogether は、D3 の最後の決まり：札を持って待てる上限（サーバーの期限 turnHold）に当たったのと、
// 相手がいなくなったのが同時のとき、取り消し（context.Canceled。受け口で 499・Info）にする（503・Warn にしない）。
// 相手がいて上限だけに当たったとき（ErrLoginUnavailable。503・Warn）は TestLoginGivesUpAfterHoldLimit が確かめている。
// 選ぶ順番が運で決まらないよう、何回か繰り返す。
func TestLoginHoldLimitAndCancelTogether(t *testing.T) {
	svc, h, _ := newStageService(t)
	id := newID(t)
	mustSignup(t, svc, id)
	svc.failures.turnHold = time.Nanosecond // 上限は、待ち始める前にもう過ぎている
	free := fillSlots(svc)
	defer free()
	const rounds = 50
	for i := range rounds {
		ctx, cancel := context.WithCancel(context.Background())
		// 記録を読んだ（計算の順番待ちへ進む）直前に、相手が去る。
		h.onRead = cancel
		done := make(chan error, 1)
		go func() { done <- stageLogin(svc, id, true)(ctx) }()
		var err error
		select {
		case err = <-done:
		case <-testwait.After(): // 見切り（合否ではない）
			cancel()
			t.Fatalf("%d 回目：Login が終わりません", i+1)
		}
		cancel()
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("%d 回目：err = %v、ほしいのは取り消し（context.Canceled）", i+1, err)
		}
	}
	h.onRead = nil
}
