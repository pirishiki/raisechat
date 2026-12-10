package workspace

import (
	"context"
	"testing"
)

// 再レビュー 2 回目の指摘：precheck が断る前に、合言葉の記録をもう一度見ること（Q-90）を、順番を決めて確かめる。
//
// 押し直しの 1 本が、precheck で記録を最初に見た（まだない）あと、状態を見る前に、
// 同じ合言葉の 1 本目が確定し、そのあと状態が変わった（オーナーを譲った）。
// このとき押し直しは、「オーナーでない」で断らずに、「済んでいる」（Replayed）を返す。
// 差し込み口（failAt の "precheck_after_find"）で、その間に 1 本目と状態の変化を入れる。

// addMember は、その人を active のメンバーとして入れる。
func addMember(t *testing.T, svc *Service, wid, uid int64) {
	t.Helper()
	if _, err := svc.pool.Exec(context.Background(),
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, wid, uid); err != nil {
		t.Fatal(err)
	}
}

// onceAfterFind は、最初に "precheck_after_find" に来たときだけ、run を呼ぶ。
func onceAfterFind(svc *Service, run func()) {
	done := false
	svc.failAt = func(step string) error {
		if step == "precheck_after_find" && !done {
			done = true
			run()
		}
		return nil
	}
}

func TestPrecheckFindsKeyCommittedAfterFirstLook(t *testing.T) {
	ctx := context.Background()

	t.Run("kick", func(t *testing.T) {
		svc, pool := newTestService(t)
		other := NewService(pool) // 差し込み口のない、もう 1 本（同じ合言葉の 1 本目・ほかの操作）
		a, p, q := newUser(t, pool), newUser(t, pool), newUser(t, pool)
		wid := mustCreate(t, svc, a, "順番のテスト").Workspace.ID
		addMember(t, svc, wid, p)
		addMember(t, svc, wid, q)
		key := newKey(t)

		onceAfterFind(svc, func() {
			// 1 本目が確定し、そのあと a は q にオーナーを譲った。
			if _, err := other.Kick(ctx, a, wid, p, key); err != nil {
				t.Errorf("1 本目のキック: %v", err)
			}
			if _, err := other.TransferOwner(ctx, a, wid, q, newKey(t)); err != nil {
				t.Errorf("譲る: %v", err)
			}
		})
		got, err := svc.Kick(ctx, a, wid, p, key)
		if err != nil {
			t.Fatalf("押し直し: エラー %v、ほしいのは「済んでいる」", err)
		}
		if !got.Replayed {
			t.Errorf("Replayed = false、ほしいのは true")
		}
		if n := count(t, pool, `SELECT count(*) FROM member_actions WHERE user_id = $1 AND client_key = $2`, a, key); n != 1 {
			t.Errorf("記録 = %d 行、ほしいのは 1", n)
		}
	})

	t.Run("transfer", func(t *testing.T) {
		svc, pool := newTestService(t)
		other := NewService(pool)
		a, q, r := newUser(t, pool), newUser(t, pool), newUser(t, pool)
		wid := mustCreate(t, svc, a, "順番のテスト").Workspace.ID
		addMember(t, svc, wid, q)
		addMember(t, svc, wid, r)
		key := newKey(t)

		onceAfterFind(svc, func() {
			// 1 本目（a → q）が確定し、そのあと q が r に譲った（a も q も、もうオーナーでない）。
			if _, err := other.TransferOwner(ctx, a, wid, q, key); err != nil {
				t.Errorf("1 本目の譲る: %v", err)
			}
			if _, err := other.TransferOwner(ctx, q, wid, r, newKey(t)); err != nil {
				t.Errorf("q が譲る: %v", err)
			}
		})
		got, err := svc.TransferOwner(ctx, a, wid, q, key)
		if err != nil {
			t.Fatalf("押し直し: エラー %v、ほしいのは「済んでいる」", err)
		}
		if !got.Replayed {
			t.Errorf("Replayed = false、ほしいのは true")
		}
		var owner int64
		if err := pool.QueryRow(ctx, `SELECT owner_id FROM workspaces WHERE id = $1`, wid).Scan(&owner); err != nil {
			t.Fatal(err)
		}
		if owner != r {
			t.Errorf("オーナー = %d、ほしいのは r（%d）のまま（押し直しで q に戻さない）", owner, r)
		}
	})
}
