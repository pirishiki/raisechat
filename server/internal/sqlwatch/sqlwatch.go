// Package sqlwatch は、メンバーの行・オーナーを、部品 membership を通さずに読み書きする SQL を見張る（Q-273）。
//
// 2 つの見張りが、ここにある同じ語・同じ一覧を使う：
//   - ① ファイルを読む検査（membership/no_direct_sql_test.go）：書いてある文字列で見つける。テストが通らない処理も見る。
//   - ② 動いた SQL の見張り（Tracer）：テストのあいだ DB に送った SQL を見て、呼び出し元の関数で確かめる。
//     文字列をどう組み立てても（つなぎ・定数・Sprintf・実行中に作る）、送った SQL そのものを見るので見つかる。
//
// どちらもすり抜けられるのは「わざと組み立てた SQL で、しかもテストが一度も通らない処理」と、
// 「一覧で許した関数が、わざと組み立てた別の SQL を送る」もの（② は関数ごとに許すため）だけ。
// そこは決まり（表・列の名前を文字列の中で分けて書かない）と、PR 前のレビューで守る（Q-273）。
// DB の権限で止める作り（アプリの利用者から表を読む権限を外す）は、一覧・宛先なども全部作り直しになるので採らない。
package sqlwatch

import (
	"context"
	"fmt"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/multitracer"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/membership"
)

// words は、見張る語。workspaces は、URL の道（/api/workspaces）の形を除いて、どこにあっても当てる
// （SQL の書き方を見ないので、引用符・スキーマ名・コメント・USING・TRUNCATE などの書き方によらない）。
var words = []string{"workspace_members", "owner_id"}

// reWorkspaces は、workspaces という語（前に / がないもの。workspace_members の一部は \b で当たらない）。
var reWorkspaces = regexp.MustCompile(`(?i)(^|[^/\w])workspaces\b`)

// Count は、s の中の見張りに当たる所の数（大文字・小文字は区別しない）。
func Count(s string) int {
	low := strings.ToLower(s)
	n := 0
	for _, w := range words {
		n += strings.Count(low, w)
	}
	return n + len(reWorkspaces.FindAllStringIndex(s, -1))
}

// Allow は、一覧の 1 行。
//   - N：その関数・定数の中で、見張りに当たる文字列の数（① が数える。読み込みを足したら気づくため）
//   - Why：部品を通さない訳
//   - Via：定数のとき、その定数を SQL に入れて DB に送ってよい関数（② は、DB に送った関数で確かめるため）
//   - Helpers：この関数が組み立てた SQL を、代わりに DB に送る・答えを読む手伝いの関数。
//     持ち主の関数から呼ばれたとき（呼び出しの積み重ねの外側に、その関数があるとき）だけ許す（ほかの関数が手伝いを使っても通さない）。
//     答えを読むだけの関数も要るのは、Batch の文が、答えを読む所で見張りに届くため（TraceBatchQuery）
type Allow struct {
	N       int
	Why     string
	Via     []string
	Helpers []string
}

// Allowed は、見張りに当たってよい関数・定数（"internal からのファイル:名前"。メソッドは "ファイル:型.名前"）と、その理由。
// 理由は「部品を通さない訳」を書く。部品で済むものは、ここに足さずに membership を使う。
// SQL でない文字列（英語の文・JSON のキーなど）が当たったときも、理由を書いてここに足す。
var Allowed = map[string]Allow{
	// ---- 書きかえ（部品は読むだけ。行を作る・変えるのは、それぞれの処理の本体） ----
	"invite/service.go:Service.Join":             {4, "招待リンクでの参加の本体（行を作る・入り直す）。招待とワークスペースの名前を一緒に読む JOIN、入り直したあと DM の相手を選ぶ JOIN（相手の全員を並べる一覧）もある。読む確かめは membership.Read・Status", nil, nil},
	"workspace/members.go:Service.Kick":          {1, "キックの本体（status を kicked に書きかえる）。読む確かめは membership を使う", nil, nil},
	"workspace/members.go:Service.Leave":         {1, "やめるの本体（status を left に書きかえる）。読む確かめは membership を使う", nil, nil},
	"workspace/members.go:Service.TransferOwner": {1, "オーナーを譲る本体（owner_id を書きかえる）。読む確かめは membership を使う", nil, nil},
	"workspace/service.go:Service.CreateAfter":   {3, "ワークスペースを作る本体（owner_id を入れ、作った人の行を作る。あと 1 つは、自分が同じ合言葉で前に作ったかだけを見る。メンバーかの判定はしない。L-105）", nil, nil},

	// ---- 1 つのワークスペース（会話）の全員を並べる一覧。1 人分の門番ではないので、部品の範囲外（Q-270） ----
	"channel/service.go:Service.Members":   {2, "チャンネルのメンバーと、招待できる人の一覧（ワークスペースの今のメンバー全員から選ぶ）。SQL は手伝いの queryPeople が送る", nil, []string{"channel/service.go:queryPeople"}},
	"workspace/dm.go:Service.People":       {1, "DM を始める相手の一覧（ワークスペースの今のメンバー全員）。鍵なしの理由は DB 設計書の 5「鍵をかけずに読むところ」", nil, nil},
	"workspace/dm.go:dmListSQL":            {1, "DM の一覧で、相手が今のメンバーかの印を、会話ごとにまとめて付ける（何件もの会話を 1 回で並べる）。ワークスペースを開く 1 つの文に入れて使うので定数にした（Q-593）。見る人の席は membership.SeatSQL で読む", []string{"workspace/service.go:Service.Get"}, nil},
	"workspace/members.go:Service.Members": {1, "ワークスペースのメンバーの一覧（今のメンバー全員）", nil, nil},
	"message/convread.go:dmPartnerSQL":     {1, "会話の列を開いたとき、DM の相手が今のメンバーかを、相手の名前と一緒に付ける表示の印（門番ではない。鍵なしの理由は DB 設計書の 5）。会話の列の 1 つの文に入れて使う（Q-593）", []string{"message/convread.go:Service.readConversation"}, nil},

	// ---- 知らせ・メンションの宛先（全員から選ぶ。鍵なしの理由は DB 設計書の 5「鍵をかけずに読むところ」） ----
	"channel/service.go:audienceOf":       {1, "チャンネルの変化を知らせる相手（ワークスペースの今のメンバーのうち、そのチャンネルを見られる全員。プライベートはオーナーも入れるので owner_id を読む）", nil, nil},
	"workspace/members.go:activeMembers":  {1, "メンバーの変化を知らせる相手（ワークスペースの今のメンバー全員）", nil, nil},
	"message/service.go:Service.Readers":  {1, "新しいメッセージを知らせる相手（会話を読める今のメンバー全員）", nil, nil},
	"message/mention.go:resolveMentions":  {1, "@名前 を、会話に入っている今のメンバーの中から選ぶ（何人かの名前を 1 回で引く。宛先の選び方は F-42）", nil, nil},
	"message/mention.go:channelMemberIDs": {1, "@channel の宛先（会話に入っている今のメンバー全員）", nil, nil},
	"message/mention.go:mentionPartSQL":   {1, "メッセージに付けて返すメンションの表示（名前で付けたメンションごとに、相手が今のメンバーかの印）。組み立てるのは detailParts だけで、送るのは 3 つの読み：1 件（readOneWith。リアクションも使う）・番号の並び（readMessages）・会話の列（readConversation）（Q-593・Q-595）", []string{"message/edit.go:readOneWith", "message/details.go:readMessages", "message/convread.go:Service.readConversation"}, nil},

	// ---- ワークスペースをまたいで、その人のものを選んで並べる読み込み（範囲外。Q-270・DB 設計書の 5） ----
	"profile/profile.go:visibleSQL":     {1, "プロフィールを見られるか＝同じワークスペースに今いる人か（Q-206）。ほかの問い合わせの WHERE に入れる条件なので、部品の関数には分けられない", []string{"profile/profile.go:Service.List", "profile/profile.go:Service.OpenAvatar"}, nil},
	"profile/profile.go:audienceOf":     {1, "プロフィールの変化を知らせる相手（その人が入っている・入っていた、全部のワークスペースの今のメンバー）", nil, nil},
	"message/unread.go:Service.Unread":  {1, "入っている全部のワークスペースの未読を、同じ瞬間の中身で数える（分けると、ワークスペースの印・一覧が食いちがう。Q-155）。1 つの文の中で、入っているワークスペースの一覧（ws）と、それを使って入っている会話だけを数える条件の 2 か所（1 つの文なので、会話・メッセージと同じ瞬間に読む。L-65 の ②）", nil, nil},
	"workspace/service.go:Service.List": {1, "入っているワークスペースを、入った順に並べる一覧（オーナーかの印も一緒に読む。F-02）", nil, nil},

	// ---- 1 人分を、ほかの表と同じ瞬間に 1 つの問い合わせで決めるもの（部品に分けると、その良さが崩れる） ----
	"channel/service.go:AccessSQL":        {1, "会話を読めるかの決まりの本体（削除・パブリック・入っているか・今のメンバーかを 1 つの文で決める）。AccessOf のほか、メッセージも同じ瞬間に読む 2 つが、この文に列を足して使う：編集・削除・リアクションの入り口の確かめ（entryCheck。分けると往復が増え、読めるかとメッセージが別の瞬間になる。Q-391・L-65）と、会話の列を開く読み（readConversation。Q-593）", []string{"channel/service.go:AccessOf", "message/lockfree.go:entryCheck", "message/convread.go:Service.readConversation"}, nil},
	"invite/service.go:Service.Preview":   {1, "招待リンクとメンバーの状態とワークスペースの名前を、1 つの問い合わせで同じ瞬間に読んで判定する（鍵は要らない。書きかえないため）", nil, nil},
	"workspace/service.go:findRecentSame": {1, "少し前に作った、同じ名前のワークスペースを探す（作った人が今もメンバーのものだけを、名前・時刻・general と一緒に 1 回で選ぶ。1 つに決まったワークスペースの門番ではない。L-105）", nil, nil},
	"workspace/service.go:Service.replay": {1, "同じ作成を 2 回送ったときに、前に作ったワークスペースを返す（作った人が今もメンバーかを、ワークスペース・general と一緒に 1 回で読む。D-03）", nil, nil},
}

// ignored は、② で呼び出し元として確かめないファイルか（SQL を送った関数がここにあれば、見ない）。
//   - membership：部品の本体
//   - db/db.go：マイグレーション（表を作る・直す）
func ignored(file string) bool {
	return strings.HasPrefix(file, "membership/") || file == "db/db.go"
}

// passThrough は、② で呼び出し元を探すとき、飛ばして外側を見るファイルか（頼まれた SQL を代わりに送るだけの所）。
//   - sqlwatch：この見張り自身。中の関数が何段あっても、送った関数が先頭になる
//     （前は runtime.Callers の飛ばす段の数で決めていて、check を分けて 1 段ふえたとき、見張りが黙って全部を通していた）
//   - db の、db.go のほか：確定の入り口（db.ExecToEnd・ScanToEnd・ExecOrStop など）。飛ばさないと、ここを通した SQL が全部すり抜ける
func passThrough(file string) bool {
	return strings.HasPrefix(file, "sqlwatch/") || (strings.HasPrefix(file, "db/") && !ignored(file))
}

// modulePrefix は、このアプリの関数の名前の頭。
const modulePrefix = "github.com/pirishiki/raisechat/server/"

// CallerKey は、呼び出しの積み重ね（frames。内側から外側の順）から、SQL を送ったアプリの関数を
// "internal からのファイル:名前" の形で返す。確かめないもの（テストのファイル・部品・マイグレーション・アプリの外だけ）は ok=false。
func CallerKey(frames []runtime.Frame) (key string, ok bool) {
	keys, ok := CallerKeys(frames)
	if !ok {
		return "", false
	}
	return keys[0], true
}

// CallerKeys は、呼び出しの積み重ねの中のアプリの関数を、内側から順に、テストのファイルに出るまで返す
// （先頭が SQL を送った関数。手伝いの関数を、どの関数から呼んだかを見るため）。
// 先頭が確かめないもの（テストのファイル・部品・マイグレーション）か、アプリの関数がないときは ok=false。
func CallerKeys(frames []runtime.Frame) (keys []string, ok bool) {
	for _, f := range frames {
		// cmd の下のプログラムの関数は、名前が "main." で始まる。
		if !strings.HasPrefix(f.Function, modulePrefix) && !strings.HasPrefix(f.Function, "main.") {
			continue // pgx・標準の関数は飛ばす
		}
		if strings.HasSuffix(f.File, "_test.go") {
			break // テストのファイルから外は見ない（先頭なら、テストが自分で読む SQL なので見ない）
		}
		file := filepath(f.File)
		if passThrough(file) {
			continue
		}
		if len(keys) == 0 && ignored(file) {
			return nil, false
		}
		keys = append(keys, file+":"+funcName(f.Function))
	}
	return keys, len(keys) > 0
}

// Permitted は、② で、呼び出しの積み重ね keys（CallerKeys の形）から送った SQL を許すかを返す。
//   - 先頭（送った関数）が、一覧の関数か、定数の Via なら許す
//   - 先頭が、一覧のある関数 E の Helpers なら、外側に E があるときだけ許す
func Permitted(keys []string) bool {
	if len(keys) == 0 {
		return false
	}
	callersOnce.Do(func() { callers = allowedCallers() })
	if callers[keys[0]] {
		return true
	}
	for key, a := range Allowed {
		if slices.Contains(a.Helpers, keys[0]) && slices.Contains(keys[1:], key) {
			return true
		}
	}
	return false
}

// filepath は、ファイルの絶対の道から、internal からの道を返す。cmd の下なら "cmd/…"、
// どちらでもなければ道をそのまま返す（一覧にないので、② が止める。黙って通さない）。
func filepath(full string) string {
	full = strings.ReplaceAll(full, "\\", "/")
	if i := strings.LastIndex(full, "/internal/"); i >= 0 {
		return full[i+len("/internal/"):]
	}
	if i := strings.LastIndex(full, "/cmd/"); i >= 0 {
		return full[i+1:]
	}
	return full
}

// reClosure は、関数の中の無名関数の印（.func1・.func2.3・.1 など）。
var reClosure = regexp.MustCompile(`(\.func\d+|\.\d+)+$`)

// funcName は、"github.com/.../channel.(*Service).Members.func1" を "Service.Members" にする。
func funcName(full string) string {
	name := full[strings.LastIndex(full, "/")+1:] // "channel.(*Service).Members.func1"
	name = name[strings.Index(name, ".")+1:]      // "(*Service).Members.func1"
	name = reClosure.ReplaceAllString(name, "")
	name = strings.NewReplacer("(*", "", ")", "").Replace(name)
	return name
}

// allowedCallers は、② で、送った関数そのものとして許すもの（一覧の関数と、定数の Via。手伝いの関数は入れない）。
func allowedCallers() map[string]bool {
	out := map[string]bool{}
	for key, a := range Allowed {
		out[key] = true
		for _, v := range a.Via {
			out[v] = true
		}
	}
	return out
}

// Tracer は、② の見張り。pgx のつなぎに付けると、送る SQL ごとに呼ばれる。
// 見張りに当たる SQL を、一覧にない関数が送ったら、すぐにテストのプログラムを止める（どのテストからでも気づくように）。
// 環境変数 RAISECHAT_SQLWATCH_LOG があれば、止めずに、そのファイルに書き足す（一覧を作り直すときの洗い出し用）。
type Tracer struct{}

var (
	callersOnce sync.Once
	callers     map[string]bool
	logMu       sync.Mutex
)

// TraceQueryStart は、SQL を送る前に呼ばれる。
func (Tracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	check(data.SQL)
	return ctx
}

// 見張りが Batch の文も見ることを、組み立ての時点で確かめる（BatchTracer でなくなると、Batch の SQL が黙ってすり抜けるため）。
var _ pgx.BatchTracer = Tracer{}

// TraceBatchStart は、何もしない（Batch の中の文は、TraceBatchQuery で 1 つずつ見る）。
func (Tracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchStartData) context.Context {
	return ctx
}

// TraceBatchQuery は、Batch（いくつかの文を 1 回で送る。L-65）の中の文ごとに、結果を読むときに呼ばれる。
// 1 文ずつ送る SQL と同じ決まりで見る（Batch にすると見張りをすり抜ける、をなくす）。
// 呼ばれるのは、Batch の結果を読む関数の中（その関数が、送った関数として確かめられる）。
func (Tracer) TraceBatchQuery(_ context.Context, _ *pgx.Conn, data pgx.TraceBatchQueryData) {
	check(data.SQL)
}

// TraceBatchEnd は、何もしない。
func (Tracer) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData) {}

// 先に準備した文（Prepare）と、まとめて入れる COPY（CopyFrom）も見る。準備した文は、送るときに名前しか届かないので、準備のときに見る。
var (
	_ pgx.PrepareTracer  = Tracer{}
	_ pgx.CopyFromTracer = Tracer{}
)

// TracePrepareStart は、文を準備する前に呼ばれる（pgx がふつうの文を自分で準備するときも）。
func (Tracer) TracePrepareStart(ctx context.Context, _ *pgx.Conn, data pgx.TracePrepareStartData) context.Context {
	check(data.SQL)
	return ctx
}

// TracePrepareEnd は、何もしない。
func (Tracer) TracePrepareEnd(context.Context, *pgx.Conn, pgx.TracePrepareEndData) {}

// TraceCopyFromStart は、COPY で入れる前に呼ばれる。SQL の代わりに、表と列の名前で見る。
func (Tracer) TraceCopyFromStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceCopyFromStartData) context.Context {
	check("COPY " + strings.Join(data.TableName, ".") + " (" + strings.Join(data.ColumnNames, ", ") + ")")
	return ctx
}

// TraceCopyFromEnd は、何もしない。
func (Tracer) TraceCopyFromEnd(context.Context, *pgx.Conn, pgx.TraceCopyFromEndData) {}

// seatPart は、部品の SQL を正しく使った形（WITH 名前 AS (部品) だけ）。うしろに条件や鍵を足した形・別の所に入れた形は、これに当たらない。
const seatPart = "AS (" + membership.SeatSQL + ")"

// check は、送る SQL が見張りに当たるなら、送った関数が一覧にあるかを確かめる。
// 部品の SQL（membership.SeatSQL）を seatPart の形で入れた所は、部品を使ったものなので、除いてから数える。
func check(sql string) {
	if Count(strings.ReplaceAll(sql, seatPart, "AS ()")) == 0 {
		return
	}
	pcs := make([]uintptr, 64)
	n := runtime.Callers(1, pcs)
	it := runtime.CallersFrames(pcs[:n])
	var frames []runtime.Frame
	for {
		f, more := it.Next()
		frames = append(frames, f)
		if !more {
			break
		}
	}
	keys, ok := CallerKeys(frames)
	if !ok || Permitted(keys) {
		return
	}
	msg := fmt.Sprintf("sqlwatch: %s が、一覧（sqlwatch.Allowed）にないのに、workspace_members・owner_id・workspaces を使う SQL を送りました（membership を使うか、理由を一覧に書くこと。Q-273）。呼び出し: %s\n%s\n", keys[0], strings.Join(keys, " ← "), sql)
	if path := os.Getenv("RAISECHAT_SQLWATCH_LOG"); path != "" {
		logMu.Lock()
		defer logMu.Unlock()
		if f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
			_, werr := f.WriteString(msg)
			if cerr := f.Close(); werr == nil && cerr == nil {
				return
			}
		}
		// 書けなかったら、黙って通さずに、下で止める。
	}
	// t を持たない所で呼ばれるので、テストのプログラムごと止める（go test はそのパッケージを FAIL にする）。
	_, _ = fmt.Fprint(os.Stderr, msg)
	os.Exit(97)
}

// TraceQueryEnd は、何もしない。
func (Tracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// ForTests は、テストのプログラムの中なら Tracer を、本番なら nil を返す（本番では何もしない）。
func ForTests() pgx.QueryTracer {
	if testing.Testing() {
		return Tracer{}
	}
	return nil
}

// Attach は、つなぎの設定に ② の見張りを付ける（本番では何も付けない）。
// DB へのつなぎを作る所（db.Open と、テストが自分で作るつなぎ）は、必ずこれを呼ぶ
// （呼ばずにつなぎを作る関数は、① の検査が落とす）。
func Attach(cfg *pgxpool.Config) {
	tr := ForTests()
	if tr == nil {
		return
	}
	switch old := cfg.ConnConfig.Tracer.(type) {
	case nil:
		cfg.ConnConfig.Tracer = tr
	case Tracer:
		// もう付いている（2 回呼んだ）。二重にしない
	default:
		// ほかの見張り（ログ・計測など）がもう付いているときは、上書きして黙って消さずに、両方を動かす
		cfg.ConnConfig.Tracer = multitracer.New(old, tr)
	}
}
