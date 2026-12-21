// Package lockorder は、鍵の順を決めて流すテストの道具（httpapi の memOrdered・edxHolder、message の edHolder・thrOrdered）が
// 共通に使う部品。テストだけが読みこむ（本番のサーバーは読みこまない）。L-85・Q-556 で作った。
//
// 道具の形：テストが「鍵を持つ tx」（Holder）を開いて行に鍵をかけ、鍵を待つはずの呼び出し（step）を 1 つずつ始め、
// その呼び出しが鍵を待っているのが見えてから次を始め、最後に Holder を確定する。始めた順に鍵を通る、を前提にしている。
//
// # しくみ（PostgreSQL 18 で測って確かめた。要件定義書の L-85）
//
//   - 行に鍵を待つ人がいると、1 人目は、その行の「並びの札」（tuple の鍵）を持って、鍵を持つ tx の確定を待つ。
//     2 人目からは、札がぶつかる鍵の種類なら、札の後ろに並ぶ（＝1 人目に止められる）。
//   - FOR SHARE どうしのように札がぶつからない 2 人は、並ばず、2 人とも鍵を持つ tx だけに止められ、確定で同時に進む。
//     行を入れたときの重なりの確かめで待つ人も、鍵を持つ tx の確定を直接待つ。どちらも、起きる順は決まらない。
//   - 鍵を持つ tx が行を書きかえずに確定すると、1 人目は同じ版の行に鍵をかけてから札を手放し、2 人目は 1 人目の確定を待つ。
//   - 確定した人が行を書きかえた・消したときは、古い版の前で待っていた人は、新しい版をたどり直して鍵を取り合う（並びがない）。
//     古い版の前に 2 人以上いると、順は決まらない（待つ人 3 人で、重いとき 100 回に 1 回入れかわった）。
//   - だから、待つ人が 2 人までで、鍵を持つ tx が書きかえず、2 人目が 1 人目に止められているなら、
//     1 人目が書きかえて確定したときに残るのは 2 人目だけで、取り合いは起きない。
//
// # 決まり（外れたら、この部品がエラーを返し、道具はテストを落とす）
//
//   - (a) 待つ step は 2 つまで（3 つ目を始める前に断る。CanStart）
//   - (b) 鍵を持つ tx が、確定の前に、既にある行を書きかえた・消した（または表ごと消す強い鍵を持った）なら、
//     待つ step は 1 つまで（待つ step が 2 つあるときだけ、Commit の直前に、その tx の中で DB に数を聞く。
//     1 つなら取り合う相手がいないので数えない）
//   - (c) 2 つ目の待つ step は、1 つ目の待つ step に止められている（鍵を持つ tx だけに止められていない。Seen）
//   - (d) 待ちは人数でなく、つなぎ（pid）で数える。待つ step 1 つにつき、鎖に増えるつなぎはちょうど 1 つ（Seen）
//
// 確定は Holder.Commit だけ。Tx の Commit は断り、SQL で先に終えた（COMMIT・ROLLBACK を送った、COMMIT; BEGIN・
// COMMIT AND CHAIN で別の tx に替えた）ときも、Holder.Commit が tx の番号と状態を見て断る。
//
// 3 つ以上の順を決めたい場面は、2 つの重なりと、残りを別の Holder に分けて流す（lock_order_member_test.go の
// TestLkmRejoinAndSend が例）。
package lockorder

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
)

// MaxWaiters は、1 つの Holder で待たせてよい step の数（決まり (a)）。
const MaxWaiters = 2

// ErrCommitThroughHolder は、Holder の tx を、Holder.Commit を通さずに確定しようとした（決まり (b) を飛ばすため断る）。
var ErrCommitThroughHolder = errors.New("鍵を持つ tx は Holder.Commit で確定すること（確定の前の確かめ (b) を飛ばさないため）")

// Tx は、Holder の tx。pgx.Tx の代わりにどこへでも渡せるが、Commit だけは断る（Holder.Commit を使う）。
type Tx struct {
	pgx.Tx
}

// Commit は、いつも断る（Holder.Commit を使う）。
func (Tx) Commit(context.Context) error { return ErrCommitThroughHolder }

// Holder は、鍵を持つ tx と、その tx に止められている待つ step の記録。
type Holder struct {
	// Tx は、鍵をかける・書くのに使う。確定は Holder.Commit で。
	Tx  Tx
	Pid int

	tx      pgx.Tx        // 本当の tx（確定・戻しはこの部品の中だけ）
	own     *pgxpool.Pool // この tx だけのつなぎ（同じつなぎの前の tx の数が混ざらないように）
	obs     *pgxpool.Pool // 待ちを見るためのつなぎ（呼ぶ側のもの）
	waiters []int         // 待つ step の pid（始めた順）
	xid     string        // 開いたときの tx の番号（SQL で別の tx に替えられていないかを、確定の前に見る）
	done    bool
}

// Open は、databaseURL に、この tx だけのつなぎを作り、tx を始める。obs は待ちを見るのに使う（Holder は閉じない）。
// 呼んだ側は、終わりに必ず Close を呼ぶ（t.Cleanup など）。
func Open(ctx context.Context, databaseURL string, obs *pgxpool.Pool) (*Holder, error) {
	own, err := db.Open(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	h := &Holder{own: own, obs: obs}
	tx, err := own.Begin(ctx)
	if err != nil {
		own.Close()
		return nil, err
	}
	h.tx, h.Tx = tx, Tx{tx}
	// 数を数える設定が切れていると、(b) がいつも 0 を見て黙って通るので、始める前に断る。
	var counts string
	if err := tx.QueryRow(ctx, `SHOW track_counts`).Scan(&counts); err != nil {
		h.Close(ctx)
		return nil, err
	}
	if counts != "on" {
		h.Close(ctx)
		return nil, fmt.Errorf("DB の track_counts が %s です（on でないと、確定の前の確かめ (b) ができない）", counts)
	}
	// tx の番号は、ここで振らせて覚える（行に鍵をかけても番号は振られるので、早めても動きは変わらない）。
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid(), pg_current_xact_id()::text`).Scan(&h.Pid, &h.xid); err != nil {
		h.Close(ctx)
		return nil, err
	}
	return h, nil
}

// changed は、この tx が書きかえた・消した行の数（アプリのすべての表の合計。外部キーで消えた子の行も入る）。
// n_tup_hot_upd は n_tup_upd の内数なので足さない。この数には、同じつなぎの、まだ集計に回していない前の tx の分も入るので、
// Holder は毎回この tx だけの新しいつなぎで開く（Open。前の tx がないので、この tx の分だけになる）。
func (h *Holder) changed(ctx context.Context) (int64, error) {
	var n int64
	err := h.tx.QueryRow(ctx,
		`SELECT coalesce(sum(n_tup_upd + n_tup_del), 0)::bigint FROM pg_stat_xact_user_tables`).Scan(&n)
	return n, err
}

// Close は、確定していなければ戻し、この tx だけのつなぎを閉じる。何度呼んでもよい。
// 戻すと、待っている step は鍵を取って進む（道具は、そのあと返事を待ってから落とす）。
func (h *Holder) Close(ctx context.Context) {
	if !h.done {
		h.done = true
		_ = h.tx.Rollback(ctx)
	}
	if h.own != nil {
		h.own.Close()
		h.own = nil
	}
}

// Waiting は、今までに待つのが見えた step の数。
func (h *Holder) Waiting() int { return len(h.waiters) }

// Last は、いちばん最後に待つのが見えた step のつなぎ（pid）。まだなければ 0。
// 道具が、その step が待っている文（会話の行の鍵を取る文か など）を、ほかの step と混ぜずに見るのに使う。
func (h *Holder) Last() int {
	if len(h.waiters) == 0 {
		return 0
	}
	return h.waiters[len(h.waiters)-1]
}

// CanStart は、次の待つ step を始めてよいか（決まり (a)）。
func (h *Holder) CanStart() error {
	if h.done {
		return errors.New("鍵を持つ tx はもう終わっています（確定・戻しのあとに、待つ step は始められない）")
	}
	if len(h.waiters) >= MaxWaiters {
		return fmt.Errorf("決まり (a)：待つ step は %d つまで（3 人以上が同じ行を待つと、前の人が行を書きかえて確定したとき、"+
			"残りの人が新しい版を取り合い、始めた順に通らない。L-85。2 つの重なりと、残りを別の Holder に分けて流す）", MaxWaiters)
	}
	return nil
}

// waiter は、鍵を持つ tx から（直接か、待っている人を経由して）止められているつなぎ 1 つ。
type waiter struct {
	pid      int
	blockers []int
}

// chain は、鍵を持つ tx から、止められている人をたどった全部のつなぎと、それぞれを止めている人。
// DB 全体で数えると、同時に走るほかのテストの鍵待ちを拾うので、鍵を持つ tx からたどれるものだけを見る。
func (h *Holder) chain(ctx context.Context) ([]waiter, error) {
	rows, err := h.obs.Query(ctx, `
		WITH RECURSIVE chain(pid) AS (
			SELECT a.pid FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))
			UNION
			SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
		) SELECT pid, pg_blocking_pids(pid) FROM chain`, h.Pid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []waiter
	for rows.Next() {
		var w waiter
		if err := rows.Scan(&w.pid, &w.blockers); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// Count は、鍵を持つ tx に止められているつなぎの数（待たないはずの呼び出しを見張るときに使う）。
// 終わったあとは断る（鍵を持つ tx がないので、いつも 0 になり、「待たない」が黙って通るため）。
func (h *Holder) Count(ctx context.Context) (int, error) {
	if h.done {
		return 0, errors.New("鍵を持つ tx はもう終わっています（終わったあとは、待ちを数えられない）")
	}
	ws, err := h.chain(ctx)
	return len(ws), err
}

// Seen は、CanStart のあとに始めた待つ step が、鍵を待っているのが見えたか。見えたら、その step の pid を覚える。
// まだ見えなければ false（呼ぶ側は少し待ってくり返す）。決まり (c)(d) に外れたら、エラーを返す。
// 終わったあとは断る（いつも false になり、呼ぶ側が見切りまで待ちつづけるため）。
func (h *Holder) Seen(ctx context.Context) (bool, error) {
	if h.done {
		return false, errors.New("鍵を持つ tx はもう終わっています（終わったあとは、待ちを見られない）")
	}
	ws, err := h.chain(ctx)
	if err != nil {
		return false, err
	}
	known := map[int]bool{}
	for _, p := range h.waiters {
		known[p] = true
	}
	var fresh []waiter
	for _, w := range ws {
		if !known[w.pid] {
			fresh = append(fresh, w)
		}
	}
	switch {
	case len(fresh) == 0:
		return false, nil
	case len(fresh) > 1:
		return false, fmt.Errorf("決まり (d)：待つ step を 1 つ始めたのに、鍵の待ちに新しいつなぎが %d つ見えました（%s）。"+
			"1 つの呼び出しが 2 つのつなぎで待っているか、ほかの処理が同じ行を待っている。どの step の待ちか決められない", len(fresh), pids(fresh))
	}
	w := fresh[0]
	if len(h.waiters) == 1 && !contains(w.blockers, h.waiters[0]) {
		return false, fmt.Errorf("決まり (c)：2 つ目の待つ step（pid %d）が、1 つ目（pid %d）でなく %v に止められています。"+
			"2 人が鍵を持つ tx を直接待つ形（FOR SHARE どうし・行を入れたときの重なりの確かめ など）は、確定で同時に起き、始めた順に通らない（L-85）",
			w.pid, h.waiters[0], w.blockers)
	}
	h.waiters = append(h.waiters, w.pid)
	return true, nil
}

// Commit は、決まり (b) を確かめてから、鍵を持つ tx を確定する。外れたら確定せずにエラーを返す（呼ぶ側が Close で戻す）。
func (h *Holder) Commit(ctx context.Context) error {
	if h.done {
		return errors.New("鍵を持つ tx はもう終わっています")
	}
	// Tx.Exec(ctx, "COMMIT") などで、この部品を通さずに確定・戻しをしたあとは、tx の中ではない（'I'）。
	// そのまま COMMIT を送っても DB は警告だけで通すので、ここで断る（確定の前の確かめ (b) を飛ばさないため）。
	switch st := h.tx.Conn().PgConn().TxStatus(); st {
	case 'T':
	case 'E':
		return errors.New("鍵を持つ tx の中で文が失敗し、tx が中断しています（確定できない）。先に失敗した文を見ること")
	default:
		return fmt.Errorf("鍵を持つ tx が、Holder.Commit を通さずに終わっています（つなぎの状態 %q）。SQL の COMMIT・ROLLBACK を Tx で送らないこと", st)
	}
	// COMMIT; BEGIN・COMMIT AND CHAIN は、確定したあと別の tx を始めるので、状態は 'T' のまま。番号が変わったかで見る
	// （確定した tx の書きかえは (b) で数えられず、鍵もそこで解けている）。
	var xid string
	if err := h.tx.QueryRow(ctx, `SELECT pg_current_xact_id()::text`).Scan(&xid); err != nil {
		return fmt.Errorf("確定の前に、tx の番号を読めません: %w", err)
	}
	if xid != h.xid {
		return fmt.Errorf("鍵を持つ tx が、Holder.Commit を通さずに確定され、別の tx（番号 %s。開いたときは %s）に替わっています。"+
			"SQL の COMMIT を Tx で送らないこと", xid, h.xid)
	}
	if len(h.waiters) >= 2 {
		n, err := h.changed(ctx)
		if err != nil {
			return fmt.Errorf("確定の前の確かめ (b) で、書いた行の数を読めません: %w", err)
		}
		if n > 0 {
			return fmt.Errorf("決まり (b)：鍵を持つ tx が確定の前に行を %d 行書きかえた・消したのに、待つ step が %d つあります。"+
				"行の版が変わると、待っている人が新しい版を取り合い、始めた順に通らない（L-85）。待つ step を 1 つにするか、書かずに確定する", n, len(h.waiters))
		}
		// 表ごと消す（TRUNCATE など）は行の数に出ないので、表の強い鍵を持っていないかも見る。
		var strong int
		if err := h.tx.QueryRow(ctx,
			`SELECT count(*) FROM pg_locks WHERE pid = $1 AND locktype = 'relation' AND mode = 'AccessExclusiveLock' AND granted`,
			h.Pid).Scan(&strong); err != nil {
			return fmt.Errorf("確定の前の確かめ (b) で、表の鍵を読めません: %w", err)
		}
		if strong > 0 {
			return fmt.Errorf("決まり (b)：鍵を持つ tx が表の強い鍵（AccessExclusiveLock。TRUNCATE・表の作り替えなど）を %d つ持っているのに、待つ step が %d つあります", strong, len(h.waiters))
		}
	}
	// 印は確定を頼む前につける。確定が通信切れなどで失敗しても、Close は印を見て
	// Rollback を送らず、つなぎ（自分の pool）を閉じるだけになる。つなぎが閉じると
	// PostgreSQL がその tx を取り消すので、書いた行は残らない（取り消しの送り漏れではない）。
	h.done = true
	return h.tx.Commit(ctx)
}

// Drain は、chans の全部から返事を 1 つずつ受け取るまで待つ。done が閉じたら、残りを待たずに返る。
// 道具が落とす前に、始めた呼び出しが返るのを待つのに使う（呼び出しが t を使うと、テストが終わったあとに
// 動いて panic になるため）。done は閉じる口を渡す（testwait.Context(t).Done() など）。閉じた口は何度でも受け取れるので、
// 1 つ目で見切りに当たっても、2 つ目以降で止まらない。
func Drain[T any](done <-chan struct{}, chans ...<-chan T) {
	for _, ch := range chans {
		select {
		case <-ch:
		case <-done:
			return
		}
	}
}

func contains(xs []int, x int) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

func pids(ws []waiter) string {
	s := make([]string, 0, len(ws))
	for _, w := range ws {
		s = append(s, strconv.Itoa(w.pid))
	}
	sort.Strings(s)
	return strings.Join(s, ", ")
}
