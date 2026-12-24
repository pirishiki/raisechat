package message

// メッセージを、付ける情報（返信の数・リアクション・宛先・返信の自分宛て・添付）つきで読む、ただ 1 つの作り（DB 設計書の 5.8・L-90）。
// 読みは 3 つ：会話の列（convread.go の readConversation）・1 件（edit.go の readOneWith）・番号の並び（readMessages）。
// どの読みも、読む行を page という名前で選び、そのうしろに detailParts をつなぐ。ちがうのは、行の選び方だけ。

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// pageColumns は、page（読むメッセージ）の列。messages の列だけ。
const pageColumns = `m.id, m.seq, m.user_id, m.body, m.created_at, m.client_key, m.edited_at, m.change_seq, m.deleted_at, m.parent_id, m.mentions_channel`

// detailParts は、page のうしろにつなぐ、付ける情報のまとめ。viewer は見ている人、names はリアクションで名前を返す人数の式。
//   - roots：本流で、残っている返信がある行。返信の数（rc）と返信の自分宛て（rm）は、ここにある行だけ調べる
//   - rc・re・me・rm・att：付ける情報を、読んだメッセージの分だけ種類ごとにまとめて、1 メッセージ 1 行の配列にしたもの
//     （同じ段でつなぐと、件数が掛け合わさって行が増える）。1 つの情報の配列は、どれも同じ並びで作る。
//
// MATERIALIZED は、DB がメッセージ 1 行ごとに計算し直さないように（L-92）。
func detailParts(viewer, names string) string {
	const ids, rootIDs = `ARRAY(SELECT id FROM page)`, `ARRAY(SELECT id FROM roots)`
	// roots が 0 件なら、数える所を動かさない。書かないと、返信を持つ親が少ないデータで、DB が 0 件のために messages を全部読む。
	const anyRoot = `EXISTS (SELECT 1 FROM roots)`
	return `roots AS MATERIALIZED (
	   SELECT p.id FROM page p
	    WHERE p.parent_id IS NULL AND ` + hasLiveReplySQL("p.id") + `),
	 rc AS MATERIALIZED (` + replyCountPartSQL(rootIDs, anyRoot) + `),
	 re AS MATERIALIZED (
	   SELECT message_id, array_agg(emoji ORDER BY ` + reactionOrder + `) AS emojis, array_agg(n ORDER BY ` + reactionOrder + `) AS counts,
	          array_agg(mine ORDER BY ` + reactionOrder + `) AS mines, array_agg(user_id ORDER BY ` + reactionOrder + `) AS user_ids,
	          array_agg(display_name ORDER BY ` + reactionOrder + `) AS names
	     FROM (` + reactionPartSQL(ids, viewer, names) + `) q GROUP BY message_id),
	 me AS MATERIALIZED (
	   SELECT message_id, array_agg(user_id ORDER BY ` + mentionOrder + `) AS user_ids, array_agg(login_id ORDER BY ` + mentionOrder + `) AS login_ids,
	          array_agg(display_name ORDER BY ` + mentionOrder + `) AS names, array_agg(active ORDER BY ` + mentionOrder + `) AS actives
	     FROM (` + mentionPartSQL(ids) + `) q GROUP BY message_id),
	 rm AS MATERIALIZED (` + replyMentionsSQL(rootIDs, viewer) + ` AND ` + anyRoot + `),
	 att AS MATERIALIZED (
	   SELECT a.message_id, array_agg(a.id ORDER BY ` + attachmentOrder + `) AS ids, array_agg(a.kind ORDER BY ` + attachmentOrder + `) AS kinds,
	          array_agg(a.content_type ORDER BY ` + attachmentOrder + `) AS types, array_agg(a.size_bytes ORDER BY ` + attachmentOrder + `) AS sizes,
	          array_agg(a.file_name ORDER BY ` + attachmentOrder + `) AS names, array_agg(a.width ORDER BY ` + attachmentOrder + `) AS widths,
	          array_agg(a.height ORDER BY ` + attachmentOrder + `) AS heights
	     FROM (` + attachmentPartSQL(ids) + `) a GROUP BY a.message_id)`
}

// detailColumns は、メッセージ 1 行の列（page を p、書いた人を u とする）。detailRow.dest と同じ並び。
const detailColumns = `p.id, p.seq, p.user_id, u.display_name, u.login_id, p.body, p.created_at, p.client_key,
	        p.edited_at, p.change_seq, p.deleted_at IS NOT NULL, COALESCE(p.parent_id, 0), COALESCE(rc.n, 0), rc.last_at, p.mentions_channel,
	        re.emojis, re.counts, re.mines, re.user_ids, re.names,
	        me.user_ids, me.login_ids, me.names, me.actives,
	        rm.parent_id IS NOT NULL,
	        att.ids, att.kinds, att.types, att.sizes, att.names, att.widths, att.heights`

// detailJoins は、page（p）の 1 行に、書いた人と付ける情報をくっつける。ない所は空。
const detailJoins = `
	   LEFT JOIN users u ON u.id = p.user_id
	   LEFT JOIN rc ON rc.parent_id = p.id
	   LEFT JOIN re ON re.message_id = p.id
	   LEFT JOIN me ON me.message_id = p.id
	   LEFT JOIN rm ON rm.parent_id = p.id
	   LEFT JOIN att ON att.message_id = p.id`

// hasLiveReplySQL は、消されていない返信が残っているか（id は親の番号の式）。1 つ見つかったら止まる（数えない）。
// EXISTS で書かないのは、DB が「返信のある親の一覧」を messages の全部から先に作る計画を選べてしまうため。
// ORDER BY は、どの返信でもよいのに付ける：ないと、DB が親 1 つごとに messages を頭から読む計画を選べてしまう。
func hasLiveReplySQL(id string) string {
	return `(SELECT true FROM messages r WHERE r.parent_id = ` + id + ` AND r.deleted_at IS NULL ORDER BY r.seq LIMIT 1)`
}

// replyCountPartSQL は、消されていない返信の数と、最後の返信の時刻を、親（ids の並び）ごとにまとめて読む（Q-113）。
// 返信のない親の行はない。only は、数える所を動かす条件（偽なら、messages を読まない）。
// 親 1 つずつ数える形を使わないのは、返信を持つ親が少ないデータで、DB が親の数だけ messages を全部読むことがあるため。
func replyCountPartSQL(ids, only string) string {
	return `SELECT r.parent_id, count(*) AS n, max(r.created_at) AS last_at
   FROM messages r
  WHERE r.parent_id = ANY(` + ids + `) AND r.deleted_at IS NULL AND ` + only + `
  GROUP BY r.parent_id`
}

// detailRow は、メッセージ 1 行。会話の列の読みでは、メッセージが 0 件でも会話の行が 1 つ来るので、どの列も空になりうる。
type detailRow struct {
	id, seq, userID             pgtype.Int8
	displayName, loginID        pgtype.Text
	body, clientKey             pgtype.Text
	createdAt                   pgtype.Timestamptz
	editedAt, lastReplyAt       *time.Time
	changeSeq, parentID         pgtype.Int8
	msgDeleted, mentionsChannel pgtype.Bool
	replyCount                  pgtype.Int8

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

// dest は、detailColumns の並びで読み込む先を返す。
func (r *detailRow) dest() []any {
	return []any{&r.id, &r.seq, &r.userID, &r.displayName, &r.loginID, &r.body, &r.createdAt, &r.clientKey,
		&r.editedAt, &r.changeSeq, &r.msgDeleted, &r.parentID, &r.replyCount, &r.lastReplyAt, &r.mentionsChannel,
		&r.reEmojis, &r.reCounts, &r.reMines, &r.reUserIDs, &r.reNames,
		&r.meUserIDs, &r.meLogins, &r.meNames, &r.meActives,
		&r.replyMentions,
		&r.attIDs, &r.attKinds, &r.attTypes, &r.attSizes, &r.attNames, &r.attWidths, &r.attHeights}
}

// message は、1 行をメッセージにする。付ける情報の配列の長さがそろっていなければ、ずれた中身を返さずに失敗にする。
func (r *detailRow) message() (Message, error) {
	m := Message{
		ID: r.id.Int64, Seq: r.seq.Int64, UserID: r.userID.Int64, UserDisplayName: r.displayName.String, UserLoginID: r.loginID.String,
		Body: r.body.String, CreatedAt: r.createdAt.Time, ClientKey: r.clientKey.String, EditedAt: r.editedAt, ChangeSeq: r.changeSeq.Int64,
		Deleted: r.msgDeleted.Bool, ParentID: r.parentID.Int64, ReplyCount: int(r.replyCount.Int64), LastReplyAt: r.lastReplyAt,
		MentionsChannel: r.mentionsChannel.Bool,
		Reactions:       []Reaction{}, Mentions: make([]MentionUser, 0, len(r.meUserIDs)), Attachments: make([]Attachment, 0, len(r.attIDs)),
	}
	// 本流で返信があるものにだけ付ける。
	m.ReplyMentionsMe = r.replyMentions && m.ParentID == 0 && m.ReplyCount > 0

	if !sameLen(len(r.reEmojis), len(r.reCounts), len(r.reMines), len(r.reUserIDs), len(r.reNames)) ||
		!sameLen(len(r.meUserIDs), len(r.meLogins), len(r.meNames), len(r.meActives)) ||
		!sameLen(len(r.attIDs), len(r.attKinds), len(r.attTypes), len(r.attSizes), len(r.attNames), len(r.attWidths), len(r.attHeights)) {
		return Message{}, fmt.Errorf("付ける情報の数がそろっていません（メッセージ %d）", m.ID)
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

// readMessagesSQL は、番号の並び（$1）のメッセージを、並びの順に読む文。$2 は見ている人、$3 は名前を返す人数。
var readMessagesSQL = `WITH page AS MATERIALIZED (
	   SELECT ` + pageColumns + `, want.ord FROM unnest($1::bigint[]) WITH ORDINALITY AS want(id, ord) JOIN messages m ON m.id = want.id),
	 ` + detailParts(`(SELECT $2::bigint)`, `$3`) + `
	 SELECT ` + detailColumns + ` FROM page p` + detailJoins + ` ORDER BY p.ord`

// readMessages は、番号の並びのメッセージを、並びの順に、付ける情報つきで読む（検索・検索の結果の読み直し）。
// 読めるかは確かめない。呼ぶ側が、同じまとまり（同じ瞬間の DB の中身）で、読める会話から選んだ番号だけを渡す。
// 1 件でも足りなければ、短い並びを黙って返さずに失敗にする（同じ瞬間に選んだ番号なので、足りないのは作りの誤り）。
func readMessages(ctx context.Context, tx pgx.Tx, viewerID int64, ids []int64) ([]Message, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := tx.Query(ctx, readMessagesSQL, ids, viewerID, MaxReactionNames)
	if err != nil {
		return nil, fmt.Errorf("メッセージを読めません: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Message, error) {
		var r detailRow
		if err := row.Scan(r.dest()...); err != nil {
			return Message{}, err
		}
		return r.message()
	})
	if err != nil {
		return nil, fmt.Errorf("メッセージを読めません: %w", err)
	}
	if len(list) != len(ids) {
		return nil, fmt.Errorf("メッセージを読めません: %d 件のはずが %d 件", len(ids), len(list))
	}
	return list, nil
}
