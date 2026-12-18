package bench

import "math/rand/v2"

// Scale は、種データの規模（要件定義書の Q-379）。
type Scale interface{ params() Custom }

// Custom は、規模を 1 つずつ決める形（テスト用の小さい形にも使う）。負の数は 0 として扱う。
type Custom struct {
	People           int // 人の数（ワークスペース 1 つに全員が入る）
	BigMessages      int // 大きいチャンネル（全員が入る）のメッセージの数
	SmallChannels    int // 小さいチャンネルの数
	SmallMaxMembers  int // 小さいチャンネルに入る人の数の上限（下限は 2。人の数で止める）
	SmallMaxMessages int // 小さいチャンネルのメッセージの数の上限（下限は 0）
}

func (c Custom) params() Custom { return c }

type normalScale struct{}
type maxScale struct{}

func (normalScale) params() Custom {
	return Custom{People: 50, BigMessages: 10000, SmallChannels: 99, SmallMaxMembers: 20, SmallMaxMessages: 200}
}

func (maxScale) params() Custom {
	return Custom{People: 200, BigMessages: 10000, SmallChannels: 99, SmallMaxMembers: 20, SmallMaxMessages: 200}
}

var (
	// Normal は、ふだんの形（50 人）。
	Normal Scale = normalScale{}
	// Max は、上限の確かめの形（200 人）。
	Max Scale = maxScale{}
)

// ChannelPlan は、チャンネル 1 つの形。
type ChannelPlan struct {
	Members  []int // 入る人（0 から数えた人の順番）。作るのはいつもオーナー（0 番の人）
	Messages int   // 本流のメッセージの数
}

// SeedPlan は、DB に入れる前の種データの形（DB 設計書の 7.3・7.7）。
type SeedPlan struct {
	People int
	// Channels は、先頭（0 番）が大きいチャンネル（全員が入る）、そのあとが小さいチャンネル。
	Channels []ChannelPlan
	// DMs は、DM の組（人の順番の 2 つ）。
	DMs [][2]int
}

// Plan は、種データの形を、DB に触らずに決める。同じ引数なら毎回同じ結果（seed の数で乱数を固定する）。
// 小さいチャンネルの人数は 2〜SmallMaxMembers、メッセージは 0〜SmallMaxMessages（両端もふくむ）。
// 「大きい会話が少し・小さい会話がたくさん」の偏った形にするため、小さいほうは一様ではなく、小さい値が出やすくする。
func Plan(scale Scale, seed int64) SeedPlan {
	p := scale.params()
	people := max(p.People, 0)
	r := rand.New(rand.NewPCG(uint64(seed), 0x5eed))
	all := make([]int, people)
	for i := range all {
		all[i] = i
	}
	plan := SeedPlan{People: people, Channels: []ChannelPlan{{Members: all, Messages: max(p.BigMessages, 0)}}}
	for range max(p.SmallChannels, 0) {
		plan.Channels = append(plan.Channels, ChannelPlan{
			Members:  pickMembers(r, people, skewed(r, 2, max(p.SmallMaxMembers, 2))),
			Messages: skewed(r, 0, max(p.SmallMaxMessages, 0)),
		})
	}
	// DM は、人の 1 割ほどの組（となりどうし。少なくとも 1 組）。人が 2 人より少なければ作らない。
	for i := 0; i+1 < people && len(plan.DMs) < max(people/10, 1); i += 2 {
		plan.DMs = append(plan.DMs, [2]int{i, i + 1})
	}
	return plan
}

// skewed は、lo〜hi（両端をふくむ）から、小さいほうに寄せて 1 つ選ぶ。
// 一様な値を 2 回引いて小さいほうを取る（小さい値が出やすい）。
// ただし、hi も出うるように、8 回に 1 回は一様のまま使う。
func skewed(r *rand.Rand, lo, hi int) int {
	if hi <= lo {
		return lo
	}
	span := hi - lo + 1
	a := r.IntN(span)
	if r.IntN(8) != 0 {
		a = min(a, r.IntN(span))
	}
	return lo + a
}

// pickMembers は、people 人の中から n 人を選ぶ（重ならない）。人が足りなければ、人の数で止める。
func pickMembers(r *rand.Rand, people, n int) []int {
	n = min(n, people)
	if n <= 0 {
		return []int{}
	}
	return r.Perm(people)[:n]
}
