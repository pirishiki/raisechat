package message

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/names"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// 検索の決まりの数（機能定義書の F-19「言葉の長さ」「結果」）。
const (
	SearchMaxChars = 100
	SearchMaxBytes = 1024
	SearchMaxWords = 10
	SearchPageSize = 20
)

// ErrSearchTimeout は、探すのに決めた時間をこえて、打ち切ったこと（F-19「時間がかかりすぎたとき」）。
var ErrSearchTimeout = errors.New("検索が時間をこえました")

// SearchProblem は、探す文が決まりに合わない理由。
type SearchProblem int

const (
	SearchOK SearchProblem = iota
	SearchTooLong
	SearchTooLarge
	SearchTooManyWords
)

// isSearchQuote は、言葉を囲む記号か（F-19「言葉の分け方」。日本語の入力で出る形も同じに扱う）。
func isSearchQuote(r rune) bool {
	return r == '"' || r == '＂' || r == '“' || r == '”'
}

// SplitSearchWords は、探す文を言葉に分ける（F-19「言葉の分け方」。Q-212）。
//   - 囲みの外では、空白（全角の空白・タブ・改行も。unicode.IsSpace）で区切る。
//   - 囲みの記号が来たら、そこまでの言葉を区切り、次の囲みの記号まで（空白も含めて）を 1 つの言葉にする。
//     閉じていなければ、最後までを 1 つの言葉にする。
//   - 空の言葉・空白だけの言葉（空の囲み `""` など）は捨てる。同じ言葉は 1 つにまとめる（結果が同じなので）。
//
// 返す言葉は、入れたままの形（小文字に直すのは SQL の側。索引と同じ lower を使うため）。
func SplitSearchWords(q string) []string {
	var words []string
	seen := map[string]bool{}
	var cur strings.Builder
	inQuote := false
	flush := func() {
		w := cur.String()
		cur.Reset()
		// 空白だけの言葉は、何にでも近い当たり方をするので捨てる（空の囲みと同じ扱い）。
		if strings.TrimSpace(w) == "" || seen[w] {
			return
		}
		seen[w] = true
		words = append(words, w)
	}
	for _, r := range q {
		switch {
		case isSearchQuote(r):
			// 囲みの始まりでも終わりでも、そこで言葉を区切る。
			flush()
			inQuote = !inQuote
		case !inQuote && unicode.IsSpace(r):
			flush()
		default:
			cur.WriteRune(r)
		}
	}
	flush()
	return words
}

// CheckSearchQuery は、探す文（前後の空白を取ったあと）が決まりに合うかを確かめ、言葉に分けて返す。
// 壊れた文字・NUL は、呼ぶ側（httpapi）が先に断る。
func CheckSearchQuery(q string) (words []string, problem SearchProblem) {
	q = strings.TrimSpace(q)
	switch {
	case names.CountChars(q) > SearchMaxChars:
		return nil, SearchTooLong
	case len(q) > SearchMaxBytes:
		return nil, SearchTooLarge
	}
	words = SplitSearchWords(q)
	if len(words) > SearchMaxWords {
		return nil, SearchTooManyWords
	}
	return words, SearchOK
}

// SearchCursor は、続きを聞くための印（20 件目の、書いた時刻とメッセージの番号。F-19「続き」）。
type SearchCursor struct {
	CreatedAt time.Time
	ID        int64
}

// String は、印を、返事に入れる文字列にする（「マイクロ秒_番号」）。
func (c SearchCursor) String() string {
	return strconv.FormatInt(c.CreatedAt.UnixMicro(), 10) + "_" + strconv.FormatInt(c.ID, 10)
}

// ParseSearchCursor は、返事に入れた印の文字列を読む。形が違えば false。
// 形の合う印は、書き換えられていても、その位置より前を読むだけ（読める会話の決まりは同じ。F-19「続き」）。
func ParseSearchCursor(s string) (SearchCursor, bool) {
	micro, id, ok := strings.Cut(s, "_")
	if !ok {
		return SearchCursor{}, false
	}
	m, err1 := strconv.ParseInt(micro, 10, 64)
	n, err2 := strconv.ParseInt(id, 10, 64)
	if err1 != nil || err2 != nil || m < 0 || n <= 0 {
		return SearchCursor{}, false
	}
	// 同じ数の別の書き方（「+1」「01」「-0」）は断る（会話の読み方の番号と同じ。1 つの位置に、印が何通りもできないように）。
	if strconv.FormatInt(m, 10) != micro || strconv.FormatInt(n, 10) != id {
		return SearchCursor{}, false
	}
	return SearchCursor{CreatedAt: time.UnixMicro(m).UTC(), ID: n}, true
}

// SearchInput は、検索の条件。
type SearchInput struct {
	// Words は、CheckSearchQuery で分けた言葉。0 個なら、絞り込みだけで探す（Q-216）。
	Words []string
	// ConversationID・AuthorID は、絞り込み（A-03）。0 は「絞り込まない」。
	ConversationID int64
	AuthorID       int64
	// Cursor は、続きを聞くときの印。nil なら最初の 20 件。
	Cursor *SearchCursor
	// Timeout は、探す SQL を打ち切るまでの長さ（F-19「時間がかかりすぎたとき」）。
	Timeout time.Duration
	// PauseForTest は、テストだけで使う（要件定義書の Q-277。本番では nil で、何もしない）。
	PauseForTest SearchPause
	// WindowForTest は、テストだけで使う（要件定義書の Q-550・Q-551。本番では nil で、context.WithTimeout で作る）。
	WindowForTest SearchWindow
}

// SearchWindow は、テストだけで使う口。検索・読み直しの時間の枠（長さ d）を、context.WithTimeout の代わりに作る。
// テストは、ねらった段で枠を切れる置きかえ（testwait.NewWindow）を渡し、本物の時間が過ぎるのを待たずに打ち切りの場面を作る
// （枠を短くすると、遅い PC では、枠の中で成功しないといけない文まで打ち切られるため。L-72）。
type SearchWindow func(ctx context.Context, d time.Duration) (context.Context, context.CancelFunc)

// searchWindow は、時間の枠を作る。口がなければ（本番）、長さ d の context.WithTimeout。
func searchWindow(ctx context.Context, d time.Duration, w SearchWindow) (context.Context, context.CancelFunc) {
	if w == nil {
		return context.WithTimeout(ctx, d)
	}
	return w(ctx, d)
}

// SearchPause は、テストだけで使う口。検索・読み直しの 1 回の中で、探す（読む）SQL の前（step 1）・
// 添付などを読む前（step 2）・読み終えて確定する前（step 3）に、時間の枠の ctx を渡して呼ぶ。テストは、枠の終わりの時刻を記録する・枠が終わるまで止める・
// 呼び出し元を取り消す、などで、打ち切りの場面を時間に頼らずに作る（Q-275）。error を返すと、その段で DB の失敗と同じに扱う。
type SearchPause func(ctx context.Context, step int) error

// pauseForTest は、口があれば呼ぶ。
func pauseForTest(ctx context.Context, p SearchPause, step int) error {
	if p == nil {
		return nil
	}
	return p(ctx, step)
}

// SearchConversation は、結果の会話（F-19「結果」）。
type SearchConversation struct {
	ID   int64
	Kind string
	// Name は、チャンネルの名前か、DM の相手の今の表示名。
	Name      string
	IsPrivate bool
}

// SearchHit は、結果の 1 件。
type SearchHit struct {
	Conversation SearchConversation
	// Message は、会話を開いて読むときと同じ形（Q-217）。
	Message Message
}

// SearchResult は、検索の結果のひとまとまり。
type SearchResult struct {
	Hits []SearchHit
	// Next は、続きがあるときの印（なければ nil）。
	Next *SearchCursor
}

// Search は、ワークスペースの中で、自分が読める会話のメッセージを探す（F-19・A-03）。
//   - ワークスペースのメンバーでない（ない・やめた・キックされた）→ ErrNotFound。
//   - 絞り込みの会話が、ない・読めない・削除された・ほかのワークスペース → ErrNotFound（どれも同じ返事。Q-215）。
//   - 決めた時間をこえた → ErrSearchTimeout。
func (s *Service) Search(ctx context.Context, userID, workspaceID int64, in SearchInput) (SearchResult, error) {
	// 打ち切りは、検索 1 回の全体（読める確かめ・探す SQL・添付などの読み込み）で、in.Timeout まで
	// （F-19「時間がかかりすぎたとき」。Q-221）。1 文ごとの statement_timeout にしないのは、文がいくつもあると、
	// 全体では決めた時間をこえるため。時間の枠（sctx）を作り、DB の読み書きを全部その中で行う。
	sctx, cancel := searchWindow(ctx, in.Timeout, in.WindowForTest)
	defer cancel()
	result, err := s.search(sctx, userID, workspaceID, in)
	// 時間の枠だけが切れた（呼び出し元はまだ待っている）ときだけ、打ち切りとして返す。
	// 呼び出し元が先にやめた（画面を閉じた・つながりが切れた）ときは、打ち切りとは見ない（判定は reqctx.ClientGone。機能定義書 2.5）
	// （「時間がかかりすぎました」を、やめた人に返さない）。「見つかりません」などの断りと、枠が切れたのとは別の失敗（DB の故障）は、
	// 枠が切れていても、そのまま返す（置きかえると、故障が記録に残らない。Q-744）。
	if endedByWindow(sctx, err) {
		// 枠が切れたのと呼び出し元がやめたのが重なったら、やめた人には打ち切りとして返す（Q-278）。検索の枠の時間切れは
		// 故障の印ではない（相手がいても記録しない）ので、時間切れのまま返して Error にせず、打ち切り（Canceled）にそろえる（Q-288）。
		if reqctx.ClientGone(ctx) {
			return SearchResult{}, ctx.Err()
		}
		return SearchResult{}, ErrSearchTimeout
	}
	return result, err
}

// endedByWindow は、検索が、時間の枠（sctx）が切れたせいで終わったかを返す。枠が切れていても、
// err が時間切れ・打ち切りを含まなければ、別の失敗（DB の故障）なので false。
func endedByWindow(sctx context.Context, err error) bool {
	return errors.Is(sctx.Err(), context.DeadlineExceeded) &&
		(errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled))
}

// search は、Search の中身。ctx は、Search が作った時間の枠。
func (s *Service) search(ctx context.Context, userID, workspaceID int64, in SearchInput) (SearchResult, error) {
	// 読める確かめと探す SQL を、同じ瞬間の DB の中身で行う（会話を読むときと同じ）。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return SearchResult{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	active, err := membership.IsActive(ctx, tx, workspaceID, userID, membership.NoLock)
	if err != nil {
		return SearchResult{}, fmt.Errorf("メンバーかを確かめられません: %w", err)
	}
	if !active {
		return SearchResult{}, ErrNotFound
	}
	if in.ConversationID != 0 {
		// 会話を開くときと同じ 1 つの決まりで見る。削除されたチャンネルも、ここでは「見つかりません」（Q-215）。
		access, err := channel.AccessOf(ctx, tx, userID, workspaceID, in.ConversationID)
		if err != nil {
			return SearchResult{}, err
		}
		if access != channel.AccessMember && access != channel.AccessReader {
			return SearchResult{}, ErrNotFound
		}
	}

	// テストだけ：探す SQL の前・添付などを読む前・確定の前の 3 回、口を呼ぶ（1 文ごとの長さでなく、全体で打ち切ることを確かめるため）。
	if err := pauseForTest(ctx, in.PauseForTest, 1); err != nil {
		return SearchResult{}, searchError(err)
	}

	query, args := searchSQL(userID, workspaceID, in)
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return SearchResult{}, searchError(err)
	}
	hits, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (SearchHit, error) {
		var h SearchHit
		err := row.Scan(&h.Message.ID, &h.Message.CreatedAt, &h.Conversation.ID, &h.Conversation.Kind, &h.Conversation.Name, &h.Conversation.IsPrivate)
		return h, err
	})
	if err != nil {
		return SearchResult{}, searchError(err)
	}

	// 1 件多く読めたら、続きがある。多い 1 件は返さない（並びの最後＝一番古い）。
	var result SearchResult
	if len(hits) > SearchPageSize {
		hits = hits[:SearchPageSize]
		last := hits[len(hits)-1].Message
		result.Next = &SearchCursor{CreatedAt: last.CreatedAt, ID: last.ID}
	}

	// 選んだ番号のメッセージを、会話を読むときと同じ部品で、同じ瞬間の DB の中身で読む（Q-217）。
	ids := make([]int64, len(hits))
	for i := range hits {
		ids[i] = hits[i].Message.ID
	}
	if err := pauseForTest(ctx, in.PauseForTest, 2); err != nil {
		return SearchResult{}, searchError(err)
	}
	list, err := readMessages(ctx, tx, userID, ids)
	if err != nil {
		return SearchResult{}, searchError(err)
	}
	for i := range hits {
		hits[i].Message = list[i]
	}
	if err := pauseForTest(ctx, in.PauseForTest, 3); err != nil {
		return SearchResult{}, searchError(err)
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return SearchResult{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	if hits == nil {
		hits = []SearchHit{}
	}
	result.Hits = hits
	return result, nil
}

// searchError は、探す途中の失敗を包む（打ち切りかどうかは、Search が時間の枠で決める）。
func searchError(err error) error {
	return fmt.Errorf("メッセージを探せません: %w", err)
}

// searchSQL は、探す SQL と、その値を返す。
//
// 当たったメッセージの番号を、新しい順に 21 件まで選び（hit）、その 21 件にだけ、会話の名前などを付ける。
// 本文や返信の数などは、このあと readMessages が、返す 20 件にだけ読む（DB 設計書の 5.8）。
func searchSQL(userID, workspaceID int64, in SearchInput) (string, []any) {
	args := []any{workspaceID, userID, SearchPageSize + 1}
	arg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	// 読める会話は、会話を開くとき・知らせを届ける相手と同じ 1 つの部品で決める（channel.ReadableSQL。Q-218）：
	// 削除されていない、このワークスペースの会話で、パブリックチャンネルか、自分が入っているもの。
	// ワークスペースのメンバー（active）であることは、Search の最初に確かめてある。
	var where strings.Builder
	where.WriteString(`m.deleted_at IS NULL
	   AND c.workspace_id = $1 AND ` + channel.ReadableSQL("c", "$2"))
	if in.ConversationID != 0 {
		where.WriteString(` AND m.conversation_id = ` + arg(in.ConversationID))
	}
	if in.AuthorID != 0 {
		where.WriteString(` AND m.user_id = ` + arg(in.AuthorID))
	}
	// 言葉ごとに、同じ形の LIKE を AND でつなぐ（DB 設計書の「検索」）。言葉は穴に入れて送る。
	for _, w := range in.Words {
		where.WriteString(` AND ` + db.LikeContainsSQL("lower(m.body)", arg(w)+"::text"))
	}
	if in.Cursor != nil {
		// 続きは、印より前（古い）だけ。時刻と番号の組で比べる（時刻だけだと、同じ時刻の行が重なる・抜ける）。
		where.WriteString(` AND (m.created_at, m.id) < (` + arg(in.Cursor.CreatedAt) + `::timestamptz, ` + arg(in.Cursor.ID) + `::bigint)`)
	}

	// MATERIALIZED：先に 21 件を決めてから、その 21 件にだけ会話の名前を付ける（DB が条件を混ぜて、当たった全部の行に付けないように）。
	query := `WITH hit AS MATERIALIZED (
	    SELECT m.id
	      FROM messages m
	      JOIN conversations c ON c.id = m.conversation_id
	     WHERE ` + where.String() + `
	     ORDER BY m.created_at DESC, m.id DESC
	     LIMIT $3
	  )
	  SELECT m.id, m.created_at,
	         c.id, c.kind,
	         CASE WHEN c.kind = 'dm'
	              THEN (SELECT p.display_name FROM users p
	                     WHERE p.id = CASE WHEN c.dm_user_a = $2 THEN c.dm_user_b ELSE c.dm_user_a END)
	              ELSE c.name END,
	         c.kind = 'channel' AND c.is_private
	   FROM hit JOIN messages m ON m.id = hit.id
	  JOIN conversations c ON c.id = m.conversation_id
	 ORDER BY m.created_at DESC, m.id DESC`
	return query, args
}
