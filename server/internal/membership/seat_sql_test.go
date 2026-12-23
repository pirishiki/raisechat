package membership_test

import (
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/membership"
)

// SeatSQL（1 つの文に入れて使う形）が、どの状態の人でも Status・IsActive・IsOwner と同じ答えになること
// （DB 設計書 5.4 の V3。決まりが 2 つに分かれて、片方だけ直されるのを防ぐ）。
func TestSeatSQLAgreesWithFunctions(t *testing.T) {
	pool, ws, owner := setup(t)
	addMember(t, pool, ws, owner, "active", nil)
	now := time.Now()
	add := func(status string, kickedAt *time.Time) int64 {
		id := newUser(t, pool)
		addMember(t, pool, ws, id, status, kickedAt)
		return id
	}
	// 別のワークスペースでは今のメンバーでオーナー。ここでの答えに混ざらないこと。
	elsewhere := newUser(t, pool)
	other := newWorkspace(t, pool, elsewhere)
	addMember(t, pool, other, elsewhere, "active", nil)

	cases := []struct {
		name     string
		ws, user int64
		found    bool
	}{
		{"オーナー", ws, owner, true},
		{"今のメンバー", ws, add("active", nil), true},
		{"キックのあと入り直した人", ws, add("active", &now), true},
		{"やめた人", ws, add("left", nil), true},
		{"キックのあと入り直して、やめた人", ws, add("left", &now), true},
		{"キックされた人", ws, add("kicked", &now), true},
		{"行のない人", ws, newUser(t, pool), false},
		{"別のワークスペースのオーナー", ws, elsewhere, false},
		{"ないワークスペース", 1 << 60, owner, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var status, name string
			var active, isOwner bool
			var id int64
			err := pool.QueryRow(ctx, membership.SeatSQL("$1", "$2"), c.ws, c.user).Scan(&status, &active, &isOwner, &id, &name)
			if !c.found {
				if !errors.Is(err, pgx.ErrNoRows) {
					t.Fatalf("err = %v、1 行も返らないはず", err)
				}
				// 関数のほうも「行がない」であること。
				if got, err := membership.Status(ctx, pool, c.ws, c.user, membership.NoLock); err != nil || got != "" {
					t.Fatalf("Status = %q, %v、空のはず", got, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			wantStatus, err := membership.Status(ctx, pool, c.ws, c.user, membership.NoLock)
			if err != nil {
				t.Fatal(err)
			}
			wantActive, err := membership.IsActive(ctx, pool, c.ws, c.user, membership.NoLock)
			if err != nil {
				t.Fatal(err)
			}
			wantOwner, err := membership.IsOwner(ctx, pool, c.ws, c.user, membership.NoLock)
			if err != nil {
				t.Fatal(err)
			}
			if status != wantStatus || active != wantActive || isOwner != wantOwner {
				t.Errorf("SeatSQL = %q・%v・%v、関数は %q・%v・%v", status, active, isOwner, wantStatus, wantActive, wantOwner)
			}
			if id != c.ws || name != "テスト" {
				t.Errorf("ワークスペース = %d %q、ほしいのは %d テスト", id, name, c.ws)
			}
		})
	}
}
