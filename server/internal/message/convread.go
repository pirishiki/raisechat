package message

// 会話の列を開く読み（本流・スレッドの 開く・前・後・まわりと、変わった分）を、1 つの SQL の文で行う（DB 設計書の 5.5・Q-593）。
//   - DB との往復が 1 回で済む（分けて読むと、まとまりの始めと確定も入れて 8〜12 回になる）。
//   - 1 つの文は、DB の 1 つの瞬間の中身を読む。だから「番号だけ新しくて、その発言は入っていない」ような組み合わせを返さない。
//     文を分ける・行に鍵をかける・DB の関数に入れると、これが崩れる。

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/pirishiki/raisechat/server/internal/channel"
)

// dmPartnerSQL は、会話 h が DM のときの、見ている人（$1）の相手。DM でなければ 0 行。自分が入っていない DM の相手は返さない。
const dmPartnerSQL = `SELECT u.id, u.login_id, u.display_name, COALESCE(wm.status = 'active', false) AS active
   FROM users u
   LEFT JOIN workspace_members wm ON wm.workspace_id = h.workspace_id AND wm.user_id = u.id
  WHERE h.kind = 'dm' AND $1 IN (h.dm_user_a, h.dm_user_b)
    AND u.id = CASE WHEN h.dm_user_a = $1 THEN h.dm_user_b ELSE h.dm_user_a END`

// pageColumns は、文の中の「読んだメッセージ」（page）の列。messages の列だけで、最後に「スレッドの親か」（is_parent）を足す。
const pageColumns = `m.id, m.seq, m.user_id, m.body, m.created_at, m.client_key, m.edited_at, m.change_seq, m.deleted_at, m.parent_id, m.mentions_channel`

// replyCountPartSQL は、消されていない返信の数と、最後の返信の時刻を、親（ids の並び）ごとにまとめて読む（Q-113）。
// 返信のない親の行はない。数え方は messageFrom の rc と同じ（同じメッセージが、ほかの読みと同じになることをテストで見る。M8）。
// 親 1 つずつ数える形（rc）を使わないのは、返信を持つ親が少ないデータで、DB が親の数だけ messages を全部読むことがあるため。
func replyCountPartSQL(ids string) string {
	return `SELECT r.parent_id, count(*) AS n, max(r.created_at) AS last_at
   FROM messages r
  WHERE r.parent_id = ANY(` + ids + `) AND r.deleted_at IS NULL
  GROUP BY r.parent_id`
}

// conversationRead は、readConversation が読んだもの。messages は、読んだ順（通し番号の順。変わった分は変わった番号の順）で、
// 「まだ先があるか」を知るために多く読んだ 1 件も入ったまま。
type conversationRead struct {
	lastChange, lastSeq int64
	readSeq             *int64
	partner             *DMPartner
	parent              *Message
	messages            []Message
}

// pageSelect は、読むメッセージを選ぶ SQL を返す（文の page の中身）。
//   - 本流（thread が false）：消されていないもの。消されていても、消されていない返信が残っていれば入れる
//     （「このメッセージは削除されました」と出して、返信を残す。F-14「親が削除済み」）。返信は入らない。
//   - スレッド：その親の返信のうち、消されていないもの。それに、親を 1 行足す（親は、消されていても・返信でも返す。断るのは Go の側）。
//   - 変わった分：返信も、消されたものも入る。
//
// どの読みも、messages だけで行を選んで件数で切る。書いた人と返信の数は、切った行にだけ、あとで付ける（L-92）。
// 付けてから切ると、DB が「小さい会話」と見積もって並べかえを選んだとき、会話やスレッドの全部の行で返信を数える。
//
// 引数は、$5 が番号（readLatest では使わない）、親は最後の番号。
// 読み方ごとに文を分ける（「$5 = 0 OR …」で 1 本にすると、索引を使えなくなる）。
//
// 件数と番号の書き方は、DB に計画を使い回させるため（計画を立てるのに 2〜3ms かかり、読むこと自体より長い）。
// 引数の値を見た見積もりが、見ない見積もりよりずっと安いと、DB は毎回計画を立て直す。だから、値を見ても見なくても同じ見積もりにする：
//   - 件数（limit）は、引数にせず、文に数を書く（コードの定数だけが来る）
//   - 番号・スレッドの親は「(SELECT $5)」の形、会話は「(SELECT id FROM head …)」にして、見積もりに使わせない（索引は、このままでも使える）。
//     見る人も、付ける情報を選ぶ所では同じ形にする（readConversation の me）。そのまま書くと、返信の数や宛先の多さに
//     かたよりがあるとき（大きいスレッドが 1 つある・いつも呼ばれる人がいる）、少ないほうの読みだけが、毎回立て直しになる。
func pageSelect(kind readKind, thread bool, limit int) string {
	const at = `(SELECT $5::bigint)`
	top := fmt.Sprintf(` LIMIT %d`, limit)
	parentArg := `(SELECT $6::bigint)`
	if kind == readLatest {
		parentArg = `(SELECT $5::bigint)`
	}
	// 読めない人には、ここで 1 件も選ばない（会話の番号が空になる）。読めるかの式は head にある（channel.ReadableSQL）。
	const inHead = `conversation_id = (SELECT id FROM head WHERE readable)`
	// cut は、条件に合う行を並べて件数で切る。返す件数より 1 多く読んで、「まだ先があるか」を知る。
	cut := func(where, order string) string {
		return `(SELECT ` + pageColumns + `, false AS is_parent FROM messages m WHERE ` + where + ` ORDER BY ` + order + top + `)`
	}
	if kind == readChanges {
		// 「change_seq > 0」は、結果を変えない（番号は 0 以上）。部分索引 messages_change_idx（WHERE change_seq > 0）を
		// 使えるようにするための条件。番号の値を見ない計画では、番号からは索引の条件を証明できないため。
		return cut(`m.`+inHead+` AND m.change_seq > `+at+` AND m.change_seq > 0`, `m.change_seq, m.id`)
	}
	// 本流：消された行は、残っている返信が 1 つ見つかれば入れる（数えない）。
	// EXISTS で書かないのは、DB が「返信のある親の一覧」を messages の全部から先に作る計画を選べてしまうため。
	// ORDER BY は、どの返信でもよいのに付ける：ないと、DB が親 1 つごとに messages を頭から読む計画を選べてしまう。
	where := `m.` + inHead + ` AND m.parent_id IS NULL AND (m.deleted_at IS NULL
	      OR (SELECT true FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL ORDER BY r.seq LIMIT 1))`
	if thread {
		// 読める会話にある親を 1 つ決めて、返信はその親だけで選ぶ（返信が親と同じ会話にあることは、外部キーが守る）。
		// 返信のほうにも会話の条件を書くと、DB が会話の全部の索引を読む計画を選ぶことがある。
		where = `m.parent_id = (SELECT p.id FROM messages p WHERE p.` + inHead + ` AND p.id = ` + parentArg + `) AND m.deleted_at IS NULL`
	}
	var list string
	switch kind {
	case readLatest:
		list = cut(where, `m.seq DESC`)
	case readBefore:
		list = cut(where+` AND m.seq < `+at, `m.seq DESC`)
	case readAfter:
		list = cut(where+` AND m.seq > `+at, `m.seq`)
	case readAround:
		// 片側が足りなくても、もう片側を増やさない（Q-214）。
		list = cut(where+` AND m.seq < `+at, `m.seq DESC`) + ` UNION ALL ` + cut(where+` AND m.seq >= `+at, `m.seq`)
	}
	if thread {
		list += ` UNION ALL (SELECT ` + pageColumns + `, true FROM messages m WHERE m.` + inHead + ` AND m.id = ` + parentArg + `)`
	}
	return list
}

// readConversation は、会話の列の 1 回分を、1 つの文で読む。parentID が 0 なら本流、そうでなければそのスレッド。
// 読めない人には、メッセージを 1 件も返さずに断る（会話がない・読めない → ErrNotFound、削除されたチャンネル → ErrDeleted、
// スレッドの親がない・返信を指した → ErrMessageNotFound）。
func (s *Service) readConversation(ctx context.Context, userID, workspaceID, conversationID, parentID int64, kind readKind, seq int64) (conversationRead, error) {
	thread := parentID != 0
	limit := PageSize + 1
	switch kind {
	case readAround:
		limit = AroundHalf + 1
	case readChanges:
		limit = ChangePageSize + 1
	}
	args := []any{userID, workspaceID, conversationID, MaxReactionNames}
	if kind != readLatest {
		args = append(args, seq)
	}
	if thread {
		args = append(args, parentID)
	}

	// 「どこまで読んだか」は、本流を開いたとき（検索から移ったときのまわりも、開くのと同じ。Q-214）だけ（「ここから未読」の線。Q-159）。
	// 行がない（入っていないパブリックチャンネル）ときは空（未読を数えない会話なので、線を引かない）。
	// DM の相手は、開いたときだけ読む。
	opening := kind == readLatest || kind == readAround
	readSeq, partner := `NULL::bigint`, ` LEFT JOIN (SELECT NULL::bigint, NULL::text, NULL::text, NULL::boolean) dp (id, login_id, display_name, active) ON true`
	if opening {
		partner = ` LEFT JOIN LATERAL (` + dmPartnerSQL + `) dp ON true`
		if !thread {
			readSeq = `(SELECT cr.last_read_seq FROM conversation_members cr WHERE cr.conversation_id = h.id AND cr.user_id = $1)`
		}
	}
	order := `p.seq`
	if kind == readChanges {
		order = `p.change_seq, p.id` // 返信と親の 2 行が同じ番号になる（Q-114）ので、番号の小さいほう（親）を先に決める
	}

	// head：読めるかの材料と、会話の番号。今のメンバーで会話があれば、メッセージが 0 件でも・断る人でも 1 行ある。
	// page：読むメッセージ。
	// rc・re・me・rm・att：付ける情報を、読んだメッセージの分だけ種類ごとにまとめて、1 メッセージ 1 行の配列にしたもの
	//   （同じ段でつなぐと、件数が掛け合わさって行が増える）。1 つの情報の配列は、どれも同じ並びで作る。
	//   MATERIALIZED は、DB がメッセージ 1 行ごとに計算し直さないように（L-92）。
	// 最後に、head の 1 行にメッセージを、メッセージに付ける情報を、左外部結合でくっつける（ない所は空）。
	const ids, me = `ARRAY(SELECT id FROM page)`, `(SELECT $1::bigint)`
	rows, err := s.pool.Query(ctx,
		`WITH head AS MATERIALIZED (`+channel.AccessSQL(`, c.id, c.workspace_id, c.kind, c.dm_user_a, c.dm_user_b,
		        c.last_change, c.last_seq, `+channel.ReadableSQL("c", "$1")+` AS readable`, "")+`),
		 page AS MATERIALIZED (`+pageSelect(kind, thread, limit)+`),
		 rc AS MATERIALIZED (`+replyCountPartSQL(ids)+`),
		 re AS MATERIALIZED (
		   SELECT message_id, array_agg(emoji ORDER BY `+reactionOrder+`) AS emojis, array_agg(n ORDER BY `+reactionOrder+`) AS counts,
		          array_agg(mine ORDER BY `+reactionOrder+`) AS mines, array_agg(user_id ORDER BY `+reactionOrder+`) AS user_ids,
		          array_agg(display_name ORDER BY `+reactionOrder+`) AS names
		     FROM (`+reactionPartSQL(ids, me, "$4")+`) q GROUP BY message_id),
		 me AS MATERIALIZED (
		   SELECT message_id, array_agg(user_id ORDER BY `+mentionOrder+`) AS user_ids, array_agg(login_id ORDER BY `+mentionOrder+`) AS login_ids,
		          array_agg(display_name ORDER BY `+mentionOrder+`) AS names, array_agg(active ORDER BY `+mentionOrder+`) AS actives
		     FROM (`+mentionPartSQL(ids)+`) q GROUP BY message_id),
		 rm AS MATERIALIZED (`+replyMentionsSQL(ids, me)+`),
		 att AS MATERIALIZED (
		   SELECT a.message_id, array_agg(a.id ORDER BY `+attachmentOrder+`) AS ids, array_agg(a.kind ORDER BY `+attachmentOrder+`) AS kinds,
		          array_agg(a.content_type ORDER BY `+attachmentOrder+`) AS types, array_agg(a.size_bytes ORDER BY `+attachmentOrder+`) AS sizes,
		          array_agg(a.file_name ORDER BY `+attachmentOrder+`) AS names, array_agg(a.width ORDER BY `+attachmentOrder+`) AS widths,
		          array_agg(a.height ORDER BY `+attachmentOrder+`) AS heights
		     FROM (`+attachmentPartSQL(ids)+`) a GROUP BY a.message_id)
		 SELECT h.access_deleted, h.access_public, h.access_joined, h.last_change, h.last_seq,
		        `+readSeq+`, dp.id, dp.login_id, dp.display_name, dp.active,
		        p.id, p.seq, p.user_id, u.display_name, u.login_id, p.body, p.created_at, p.client_key,
		        p.edited_at, p.change_seq, p.deleted_at IS NOT NULL, COALESCE(p.parent_id, 0), COALESCE(rc.n, 0), rc.last_at,
		        p.mentions_channel, p.is_parent,
		        re.emojis, re.counts, re.mines, re.user_ids, re.names,
		        me.user_ids, me.login_ids, me.names, me.actives,
		        rm.parent_id IS NOT NULL,
		        att.ids, att.kinds, att.types, att.sizes, att.names, att.widths, att.heights
		   FROM head h`+partner+`
		   LEFT JOIN page p ON true
		   LEFT JOIN users u ON u.id = p.user_id
		   LEFT JOIN rc ON rc.parent_id = p.id
		   LEFT JOIN re ON re.message_id = p.id
		   LEFT JOIN me ON me.message_id = p.id
		   LEFT JOIN rm ON rm.parent_id = p.id
		   LEFT JOIN att ON att.message_id = p.id
		  ORDER BY `+order, args...)
	if err != nil {
		return conversationRead{}, fmt.Errorf("%sを読めません: %w", kind.what(thread), err)
	}
	list, err := pgx.CollectRows(rows, scanConversationRow) // 途中で失敗したら、読めた分も捨ててエラーになる
	if err != nil {
		return conversationRead{}, fmt.Errorf("%sを読めません: %w", kind.what(thread), err)
	}
	// 0 行は、失敗がないと分かったあと（上）で見る。逆の順だと、DB が切れただけで「見つかりません」になる。
	if len(list) == 0 {
		return conversationRead{}, ErrNotFound
	}
	return conversationOf(list, thread)
}

// what は、失敗の記録に書く、読んだものの名前（どの読みの失敗かを、記録から見分けるため）。
func (k readKind) what(thread bool) string {
	name := map[readKind]string{readLatest: "開いたとき", readBefore: "古い分", readAfter: "新しい分", readAround: "まわり", readChanges: "変わった分"}[k]
	if thread {
		return "スレッドの返信（" + name + "）"
	}
	return "メッセージ（" + name + "）"
}

// conversationRow は、readConversation の文が返す 1 行。前の 2 つの組（会話・相手）は、どの行にも同じものが入る。
// メッセージより後ろの列は、メッセージが 0 件のとき空（NULL）になるので、空を受けられる型で読む。
type conversationRow struct {
	deleted, public, joined bool
	lastChange, lastSeq     int64
	readSeq                 *int64

	partnerID                   pgtype.Int8
	partnerLogin, partnerName   pgtype.Text
	partnerActive               pgtype.Bool
	id, seq, userID             pgtype.Int8
	displayName, loginID        pgtype.Text
	body, clientKey             pgtype.Text
	createdAt                   pgtype.Timestamptz
	editedAt, lastReplyAt       *time.Time
	changeSeq, parentID         pgtype.Int8
	msgDeleted, mentionsChannel pgtype.Bool
	replyCount                  pgtype.Int8
	isParent                    pgtype.Bool

	// 付ける情報。1 つの情報の配列は、同じ場所のものが同じ 1 つを表す。0 件のときは nil。
	reEmojis, reNames            []string
	reCounts, reUserIDs          []int64
	reMines                      []bool
	meUserIDs                    []int64
	meLogins, meNames            []string
	meActives                    []bool
	replyMentions                bool
	attIDs, attSizes             []int64
	attKinds, attTypes, attNames []string
	attWidths, attHeights        []*int // 動画は、大きさがない（空）ことがある
}

func scanConversationRow(row pgx.CollectableRow) (conversationRow, error) {
	var r conversationRow
	err := row.Scan(&r.deleted, &r.public, &r.joined, &r.lastChange, &r.lastSeq,
		&r.readSeq, &r.partnerID, &r.partnerLogin, &r.partnerName, &r.partnerActive,
		&r.id, &r.seq, &r.userID, &r.displayName, &r.loginID, &r.body, &r.createdAt, &r.clientKey,
		&r.editedAt, &r.changeSeq, &r.msgDeleted, &r.parentID, &r.replyCount, &r.lastReplyAt, &r.mentionsChannel, &r.isParent,
		&r.reEmojis, &r.reCounts, &r.reMines, &r.reUserIDs, &r.reNames,
		&r.meUserIDs, &r.meLogins, &r.meNames, &r.meActives,
		&r.replyMentions,
		&r.attIDs, &r.attKinds, &r.attTypes, &r.attSizes, &r.attNames, &r.attWidths, &r.attHeights)
	return r, err
}

// conversationOf は、文の答え（1 行以上）を組み立てる。並びは、SQL が決めたまま変えない。
func conversationOf(list []conversationRow, thread bool) (conversationRead, error) {
	// まず、読めるかを見る。断るときは、ほかの列を何も使わない（文は、断る人にも会話の行を返すため）。
	head := list[0]
	access := channel.AccessFrom(head.deleted, head.public, head.joined)
	if access != channel.AccessMember && access != channel.AccessReader {
		return conversationRead{}, accessWriteErr(access)
	}
	got := conversationRead{lastChange: head.lastChange, lastSeq: head.lastSeq, readSeq: head.readSeq, messages: make([]Message, 0, len(list))}
	if head.partnerID.Valid {
		got.partner = &DMPartner{ID: head.partnerID.Int64, LoginID: head.partnerLogin.String,
			DisplayName: head.partnerName.String, Active: head.partnerActive.Bool}
	}
	for i := range list {
		if !list[i].id.Valid {
			continue // メッセージが 0 件のときの、会話だけの行
		}
		m, err := list[i].message()
		if err != nil {
			return conversationRead{}, err
		}
		if list[i].isParent.Bool {
			got.parent = &m
			continue
		}
		got.messages = append(got.messages, m)
	}
	// 親がない・ほかの会話のもの・返信を指した（返信を親にしたスレッドはない。F-14「返信先が見つからない」）。
	// 消されて返信が 0 件の親は、断らない（Q-116）。
	if thread && (got.parent == nil || got.parent.ParentID != 0) {
		return conversationRead{}, ErrMessageNotFound
	}
	return got, nil
}

// message は、1 行をメッセージにする。付ける情報の配列の長さがそろっていなければ、ずれた中身を返さずに失敗にする。
func (r *conversationRow) message() (Message, error) {
	m := Message{
		ID: r.id.Int64, Seq: r.seq.Int64, UserID: r.userID.Int64, UserDisplayName: r.displayName.String, UserLoginID: r.loginID.String,
		Body: r.body.String, CreatedAt: r.createdAt.Time, ClientKey: r.clientKey.String, EditedAt: r.editedAt, ChangeSeq: r.changeSeq.Int64,
		Deleted: r.msgDeleted.Bool, ParentID: r.parentID.Int64, ReplyCount: int(r.replyCount.Int64), LastReplyAt: r.lastReplyAt,
		MentionsChannel: r.mentionsChannel.Bool,
		Reactions:       []Reaction{}, Mentions: make([]MentionUser, 0, len(r.meUserIDs)), Attachments: make([]Attachment, 0, len(r.attIDs)),
	}
	// 本流で返信があるものにだけ付ける（prepareMentions と同じ決まり）。
	m.ReplyMentionsMe = r.replyMentions && m.ParentID == 0 && m.ReplyCount > 0

	if !sameLen(len(r.reEmojis), len(r.reCounts), len(r.reMines), len(r.reUserIDs), len(r.reNames)) ||
		!sameLen(len(r.meUserIDs), len(r.meLogins), len(r.meNames), len(r.meActives)) ||
		!sameLen(len(r.attIDs), len(r.attKinds), len(r.attTypes), len(r.attSizes), len(r.attNames), len(r.attWidths), len(r.attHeights)) {
		return Message{}, fmt.Errorf("メッセージを読めません: 付ける情報の数がそろっていません（メッセージ %d）", m.ID)
	}
	for i, emoji := range r.reEmojis {
		addReaction(&m, emoji, int(r.reCounts[i]), r.reMines[i], ReactionUser{ID: r.reUserIDs[i], DisplayName: r.reNames[i]})
	}
	for i, id := range r.meUserIDs {
		m.Mentions = append(m.Mentions, MentionUser{ID: id, LoginID: r.meLogins[i], DisplayName: r.meNames[i], Active: r.meActives[i]})
	}
	for i, id := range r.attIDs {
		m.Attachments = append(m.Attachments, Attachment{ID: id, Kind: r.attKinds[i], ContentType: r.attTypes[i],
			SizeBytes: r.attSizes[i], FileName: r.attNames[i], Width: r.attWidths[i], Height: r.attHeights[i]})
	}
	return m, nil
}

// sameLen は、長さが全部同じか。
func sameLen(first int, rest ...int) bool {
	return !slices.ContainsFunc(rest, func(n int) bool { return n != first })
}

// page は、多く読んだ 1 件を外して、返す形にする。多い 1 件があれば、その側に「まだ先がある」の印を付ける
// （印は、読む向きの側だけが意味を持つ。反対側はいつも false）。
func (c conversationRead) page(kind readKind, seq int64) Page {
	p := Page{Messages: c.messages, LastChange: c.lastChange, LastSeq: c.lastSeq, ReadSeq: c.readSeq, DMPartner: c.partner}
	// 並びは古い順。古い側に多い 1 件は先頭、新しい側に多い 1 件は最後にある。
	older, newer := len(p.Messages), 0 // seq より古い側・新しい側の件数
	limit := PageSize
	switch kind {
	case readAfter:
		older, newer = 0, len(p.Messages)
	case readAround:
		limit = AroundHalf
		if i := slices.IndexFunc(p.Messages, func(m Message) bool { return m.Seq >= seq }); i >= 0 {
			older, newer = i, len(p.Messages)-i
		}
	}
	if newer > limit {
		p.Messages, p.HasNewer = p.Messages[:len(p.Messages)-1], true
	}
	if older > limit {
		p.Messages, p.HasOlder = p.Messages[1:], true
	}
	return p
}
