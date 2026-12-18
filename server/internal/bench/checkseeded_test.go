package bench

import (
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// TestCheckSeeded は、seed.json の種がいまの DB にそろっているかの確かめ（7.3。再レビューの指摘 10：札も見る）。
func TestCheckSeeded(t *testing.T) {
	pool, _ := openSeedPool(t)
	ctx := testwait.Context(t)
	seeded, err := Seed(ctx, pool, Plan(Custom{People: 2, BigMessages: 1, SmallChannels: 0, SmallMaxMembers: 2, SmallMaxMessages: 0}, 5))
	if err != nil {
		t.Fatalf("Seed: %v", err)
	}
	if err := CheckSeeded(ctx, pool, seeded); err != nil {
		t.Fatalf("まいた種がそろっていないと言われた: %v", err)
	}
	cases := map[string]func(s *Seeded){
		"ない会話":       func(s *Seeded) { s.Channels = []int64{-1} },
		"ちがうワークスペース": func(s *Seeded) { s.WorkspaceID = -1 },
		"ない人":        func(s *Seeded) { s.People[0].ID = -1 },
		"ちがう札":       func(s *Seeded) { s.People[1].Token = "not-a-token" },
		"人がいない":      func(s *Seeded) { s.People = nil },
		"会話がない":      func(s *Seeded) { s.Channels = nil },
	}
	for why, f := range cases {
		s := seeded
		s.People = append([]SeededPerson(nil), seeded.People...)
		s.Channels = append([]int64(nil), seeded.Channels...)
		f(&s)
		if err := CheckSeeded(ctx, pool, s); err == nil {
			t.Errorf("%s：エラーのはずが nil", why)
		}
	}
	// 札の期限が切れた形（再レビュー 2 回目の B-5）。DB の札を過去にすると、同じ seed.json でも断る。
	if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at = now() - interval '1 hour' WHERE user_id = $1`, seeded.People[1].ID); err != nil {
		t.Fatal(err)
	}
	if err := CheckSeeded(ctx, pool, seeded); err == nil {
		t.Error("期限切れの札：エラーのはずが nil")
	}
}
