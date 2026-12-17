package bench

import (
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// TestSeed_NoRenewalAfterHours は、種まきから時間がたったあとでも、札の期限の延長（書きこみ）が起きないかを確かめる
// （PR 前のレビューの指摘 4・DB 設計書の 7.3）。時間では待たず、札の期限を DB で前へずらして「時間がたった」形にする。
func TestSeed_NoRenewalAfterHours(t *testing.T) {
	pool, svc := openSeedPool(t)
	ctx := testwait.Context(t)
	seeded, err := Seed(ctx, pool, Plan(Custom{People: 2, BigMessages: 1, SmallChannels: 0, SmallMaxMembers: 2, SmallMaxMessages: 0}, 3))
	if err != nil {
		t.Fatalf("Seed: %v", err)
	}
	p := seeded.People[0]
	// 種まきから 6 日たった形（期限を 6 日前へずらす）。製品の延長は「いま＋30 日 − 期限 ≥ 1 時間」で起きる。
	if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at = expires_at - interval '6 days' WHERE user_id = $1`, p.ID); err != nil {
		t.Fatal(err)
	}
	if _, renewed, err := svc.Authenticate(ctx, p.Token); err != nil || renewed != nil {
		t.Fatalf("6 日たっても延長は起きないはず（err=%v renewed=%v）", err, renewed)
	}
	// 見本：期限を 30 日ちょうど（製品の長さ）から 2 時間たった形にすると、延長が起きる（検査が効いていることの確かめ）。
	q := seeded.People[1]
	if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at = now() + interval '30 days' - interval '2 hours' WHERE user_id = $1`, q.ID); err != nil {
		t.Fatal(err)
	}
	if _, renewed, err := svc.Authenticate(ctx, q.Token); err != nil || renewed == nil {
		t.Fatalf("30 日ちょうどの札は 2 時間後に延長されるはず（err=%v renewed=%v）", err, renewed)
	}
}
