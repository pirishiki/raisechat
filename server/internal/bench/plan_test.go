package bench

// 確かめる決まり：DB 設計書 7.3 種データ・7.7「Plan」の行。
//   - Normal は 50 人・Max は 200 人。ワークスペース 1 つ
//   - 大きいチャンネルは 1 つで全員が入る（1 万件）。小さいチャンネルは 99（入る人 2〜20 人・メッセージ 0〜200 件）
//   - 同じ引数なら毎回同じ結果（種が違えば違う形）。DB に触らない
//   - 小さいチャンネルの人数は 2〜SmallMaxMembers、メッセージは 0〜SmallMaxMessages（両端も出うる）
//   - 人の数がチャンネルの人数より少ないときは、人の数で止める
//
// SeedPlan の項目名は設計書にないので、reflect で候補の名前から探す（helpers_test.go の fieldOf）。
// 候補：People／Users（人）・Channels／Conversations（会話の並び）・Members／Users（会話の人）・Messages（会話の件数）。

import (
	"reflect"
	"testing"
)

type planShape struct {
	people   int
	channels []chanShape
}

type chanShape struct{ members, messages int }

// shapeOf は、SeedPlan から人の数と会話ごとの（人数・件数）を取り出す。
func shapeOf(t *testing.T, p SeedPlan) planShape {
	t.Helper()
	v := reflect.ValueOf(p)
	s := planShape{people: countOf(t, fieldOf(t, v, "People", "Users", "Persons"))}
	chs := fieldOf(t, v, "Channels", "Conversations")
	for i := 0; i < chs.Len(); i++ {
		c := chs.Index(i)
		s.channels = append(s.channels, chanShape{
			members:  countOf(t, fieldOf(t, c, "Members", "MemberCount", "Users")),
			messages: countOf(t, fieldOf(t, c, "Messages", "MessageCount")),
		})
	}
	return s
}

// 大きいチャンネル（全員が入る）の数と、小さい（それ以外）のものを分ける。
func splitBig(s planShape) (big, small []chanShape) {
	for _, c := range s.channels {
		if c.members == s.people {
			big = append(big, c)
		} else {
			small = append(small, c)
		}
	}
	return
}

func TestPlan_Normal_And_Max_Shapes(t *testing.T) {
	cases := []struct {
		name   string
		scale  Scale
		people int
	}{
		{"Normal", Normal, 50},
		{"Max", Max, 200},
	}
	for _, c := range cases {
		s := shapeOf(t, Plan(c.scale, 1))
		if s.people != c.people {
			t.Fatalf("%s: 人数 %d, 期待 %d", c.name, s.people, c.people)
		}
		big, small := splitBig(s)
		if len(big) != 1 {
			t.Fatalf("%s: 全員が入る大きいチャンネルは 1 つのはず: %d 個", c.name, len(big))
		}
		if big[0].messages != 10000 {
			t.Fatalf("%s: 大きいチャンネルは 1 万件のはず: %d", c.name, big[0].messages)
		}
		if len(small) != 99 {
			t.Fatalf("%s: 小さいチャンネルは 99 のはず: %d", c.name, len(small))
		}
		for i, sc := range small {
			if sc.members < 2 || sc.members > 20 {
				t.Fatalf("%s: 小さいチャンネル %d の人数 %d は 2〜20 の外", c.name, i, sc.members)
			}
			if sc.messages < 0 || sc.messages > 200 {
				t.Fatalf("%s: 小さいチャンネル %d の件数 %d は 0〜200 の外", c.name, i, sc.messages)
			}
		}
	}
}

// 同じ引数なら毎回同じ。種がちがえばちがう。
func TestPlan_Deterministic(t *testing.T) {
	sc := Custom{People: 20, BigMessages: 30, SmallChannels: 30, SmallMaxMembers: 8, SmallMaxMessages: 10}
	a, b := Plan(sc, 7), Plan(sc, 7)
	if !reflect.DeepEqual(a, b) {
		t.Fatal("同じ引数なのに結果がちがう")
	}
	c := Plan(sc, 8)
	if reflect.DeepEqual(a, c) {
		t.Fatal("種がちがうのに結果が同じ（種が効いていない）")
	}
	// Normal も毎回同じ（番号から決まった形）。
	if !reflect.DeepEqual(Plan(Normal, 1), Plan(Normal, 1)) {
		t.Fatal("Normal が毎回ちがう")
	}
}

// 両端も出うる：人数 2〜Max・件数 0〜Max の両端が、小さいチャンネルをたくさん作ると出る。範囲の外は出ない。
func TestPlan_Custom_RangesInclusiveBothEnds(t *testing.T) {
	sc := Custom{People: 10, BigMessages: 5, SmallChannels: 400, SmallMaxMembers: 4, SmallMaxMessages: 3}
	s := shapeOf(t, Plan(sc, 1))
	_, small := splitBig(s)
	if len(small) != 400 {
		t.Fatalf("小さいチャンネルの数 %d", len(small))
	}
	minM, maxM, minN, maxN := 1<<30, -1, 1<<30, -1
	for _, c := range small {
		minM, maxM = min(minM, c.members), max(maxM, c.members)
		minN, maxN = min(minN, c.messages), max(maxN, c.messages)
	}
	if minM != 2 || maxM != 4 {
		t.Errorf("人数の範囲 %d〜%d, 期待 2〜4（両端が出る）", minM, maxM)
	}
	if minN != 0 || maxN != 3 {
		t.Errorf("件数の範囲 %d〜%d, 期待 0〜3（両端が出る）", minN, maxN)
	}
}

// SmallMaxMembers が 2（人数の幅が 1 つ）：小さいチャンネルは全部ちょうど 2 人。
func TestPlan_Custom_SmallMaxMembersTwo(t *testing.T) {
	sc := Custom{People: 10, BigMessages: 1, SmallChannels: 50, SmallMaxMembers: 2, SmallMaxMessages: 1}
	_, small := splitBig(shapeOf(t, Plan(sc, 3)))
	for i, c := range small {
		if c.members != 2 {
			t.Fatalf("小さいチャンネル %d: 人数 %d, 期待 2", i, c.members)
		}
	}
}

// SmallMaxMessages が 0：小さいチャンネルは全部 0 件。
func TestPlan_Custom_SmallMaxMessagesZero(t *testing.T) {
	sc := Custom{People: 10, BigMessages: 4, SmallChannels: 30, SmallMaxMembers: 5, SmallMaxMessages: 0}
	_, small := splitBig(shapeOf(t, Plan(sc, 3)))
	for i, c := range small {
		if c.messages != 0 {
			t.Fatalf("小さいチャンネル %d: 件数 %d, 期待 0", i, c.messages)
		}
	}
}

// 小さいチャンネルが 0 個：大きいチャンネルだけ。大きいチャンネルが 0 件：件数 0 の大きいチャンネルが 1 つ。
func TestPlan_Custom_ZeroSmallChannels_And_ZeroBigMessages(t *testing.T) {
	s := shapeOf(t, Plan(Custom{People: 5, BigMessages: 0, SmallChannels: 0, SmallMaxMembers: 5, SmallMaxMessages: 5}, 1))
	big, small := splitBig(s)
	if len(small) != 0 || len(big) != 1 || big[0].messages != 0 || big[0].members != 5 {
		t.Fatalf("大きい 1 つ（0 件・5 人）だけのはず: 大 %v 小 %v", big, small)
	}
}

// 人の数がチャンネルの人数より少ないとき：人の数で止める（SmallMaxMembers が People より大きくても、あふれない）。
func TestPlan_Custom_MembersCappedByPeople(t *testing.T) {
	sc := Custom{People: 3, BigMessages: 2, SmallChannels: 100, SmallMaxMembers: 50, SmallMaxMessages: 2}
	s := shapeOf(t, Plan(sc, 5))
	if s.people != 3 {
		t.Fatalf("人数 %d", s.people)
	}
	for i, c := range s.channels {
		if c.members > 3 || c.members < 2 {
			t.Fatalf("チャンネル %d の人数 %d は 2〜3 のはず", i, c.members)
		}
	}
}

// 人が 2 人：小さいチャンネルも全員（2 人）になる。
func TestPlan_Custom_TwoPeople(t *testing.T) {
	s := shapeOf(t, Plan(Custom{People: 2, BigMessages: 1, SmallChannels: 10, SmallMaxMembers: 20, SmallMaxMessages: 1}, 5))
	for i, c := range s.channels {
		if c.members != 2 {
			t.Fatalf("チャンネル %d の人数 %d, 期待 2", i, c.members)
		}
	}
}

// 小さいチャンネルの人は、いない人（人の数の外）を指さない：Members が番号の並びのとき、番号が範囲の中・重ならない。
func TestPlan_Custom_MemberIndexesValidAndUnique(t *testing.T) {
	sc := Custom{People: 12, BigMessages: 1, SmallChannels: 60, SmallMaxMembers: 6, SmallMaxMessages: 1}
	v := reflect.ValueOf(Plan(sc, 2))
	chs := fieldOf(t, v, "Channels", "Conversations")
	for i := 0; i < chs.Len(); i++ {
		m := fieldOf(t, chs.Index(i), "Members", "MemberCount", "Users")
		if m.Kind() != reflect.Slice {
			t.Skip("Members が並びではなく数なので、番号の確かめは飛ばす")
		}
		seen := map[int64]bool{}
		for j := 0; j < m.Len(); j++ {
			e := m.Index(j)
			if e.CanInt() {
				id := e.Int()
				if id < 0 || id >= 12 {
					// 1 始まりの番号も許す（0〜11 か 1〜12）。
					if id < 1 || id > 12 {
						t.Fatalf("チャンネル %d の人の番号 %d が範囲の外", i, id)
					}
				}
				if seen[id] {
					t.Fatalf("チャンネル %d に同じ人 %d が 2 回", i, id)
				}
				seen[id] = true
			}
		}
	}
}
