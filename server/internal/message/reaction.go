package message

import (
	"bufio"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/db"
)

// 絵文字リアクション（機能定義書の F-17、要件定義書の Q-139〜Q-151）。

// MaxReactionKinds は、1 つのメッセージに付けられる絵文字の種類の数（F-17「上限」）。
const MaxReactionKinds = 20

// MaxReactionNames は、絵文字ごとに返す「付けた人」の数（Q-144。それより多い分は、人数だけ）。
const MaxReactionNames = 10

// maxEmojiBytes は、取り消しで受ける絵文字の大きさの上限（DB の決まりと同じ 64 バイト）。
const maxEmojiBytes = 64

// ErrBadEmoji は、使える絵文字の一覧にない文字を付けようとしたとき（Q-140）。
var ErrBadEmoji = errors.New("この絵文字は使えません")

// ErrTooManyReactions は、もう 20 種類付いているメッセージに、新しい種類を付けようとしたとき（F-17「上限」）。
var ErrTooManyReactions = errors.New("これ以上の種類の絵文字を付けられません")

// emojiList は、使える絵文字の一覧（1 行に 1 つ）。画面のデータ（web/src/emoji/emojiData.json）と同じ元から、
// web/scripts/gen-emoji.mjs が作る（Q-140）。2 つが同じかは、画面のテストが確かめる。
//
//go:embed emojis.txt
var emojiList string

// emojiSet は、emojiList を、調べやすい形にしたもの。
var emojiSet = func() map[string]struct{} {
	set := map[string]struct{}{}
	sc := bufio.NewScanner(strings.NewReader(emojiList))
	for sc.Scan() {
		if line := sc.Text(); line != "" {
			set[line] = struct{}{}
		}
	}
	return set
}()

// IsReactionEmoji は、リアクションに使える絵文字か（一覧にあるか）を返す。
func IsReactionEmoji(s string) bool {
	_, ok := emojiSet[s]
	return ok
}

// Reaction は、メッセージに付いた絵文字 1 種類（F-17）。
type Reaction struct {
	Emoji string
	// Count は、この絵文字を付けた人数。
	Count int
	// Mine は、見ている人が付けているか。
	Mine bool
	// Users は、付けた人（付けた順に、最初の MaxReactionNames 人まで。Q-144）。
	Users []ReactionUser
}

// ReactionUser は、絵文字を付けた人。DisplayName は今の表示名（やめた・キックされた人も、そのまま。Q-146）。
type ReactionUser struct {
	ID          int64
	DisplayName string
}

// Reacted は、付ける・取り消すの結果。
type Reacted struct {
	// Message は、そのあとの（何も変えなかったときは、今の）メッセージ（リアクションつき）。
	Message Message
	// Changed は、本当に変えたか。付いているものを付けた・付いていないものを取り消したときは false（知らせない）。
	Changed bool
	// Change は、変えたときの、会話の「変わった回数」の番号（知らせに付ける。Q-141）。
	Change int64
}

// rowsQuerier は、何行も読める DB の相手（まとまりの中でも、つなぎの集まりでも）。
type rowsQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// attachReactions は、メッセージの並びに、リアクションを付ける。viewerID は、見ている人（Mine を決める）。
// メッセージを読んだのと同じまとまり（同じ瞬間の DB の中身）で呼ぶ。
func attachReactions(ctx context.Context, q rowsQuerier, viewerID int64, msgs []Message) error {
	if len(msgs) == 0 {
		return nil
	}
	ids := make([]int64, 0, len(msgs))
	index := make(map[int64]int, len(msgs))
	for i := range msgs {
		ids = append(ids, msgs[i].ID)
		index[msgs[i].ID] = i
		// リアクションがないメッセージも、空の並びにしておく（返事では null ではなく []）。
		msgs[i].Reactions = []Reaction{}
	}
	// 絵文字ごとに「人数・一番早い時刻・自分が付けているか」と、付けた順の番号を出し、
	// 番号が MaxReactionNames までの人だけを返す（Q-144）。並びは、絵文字ごとの一番早い時刻の順（Q-145）。
	// 同じ時刻の絵文字・人は、文字と人の番号で順を決める（読むたびに並びが入れ替わらないように）。
	rows, err := q.Query(ctx,
		`SELECT message_id, emoji, n, mine, user_id, display_name
		   FROM (
		     SELECT r.message_id, r.emoji, r.user_id, u.display_name, r.created_at,
		            count(*) OVER w AS n,
		            min(r.created_at) OVER w AS first_at,
		            bool_or(r.user_id = $2) OVER w AS mine,
		            row_number() OVER (PARTITION BY r.message_id, r.emoji ORDER BY r.created_at, r.user_id) AS rn
		       FROM reactions r
		       JOIN users u ON u.id = r.user_id
		      WHERE r.message_id = ANY($1)
		     WINDOW w AS (PARTITION BY r.message_id, r.emoji)
		   ) x
		  WHERE rn <= $3
		  ORDER BY message_id, first_at, emoji, rn`,
		ids, viewerID, MaxReactionNames)
	if err != nil {
		return fmt.Errorf("リアクションを読めません: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var (
			messageID int64
			emoji     string
			n         int
			mine      bool
			user      ReactionUser
		)
		if err := rows.Scan(&messageID, &emoji, &n, &mine, &user.ID, &user.DisplayName); err != nil {
			return fmt.Errorf("リアクションを読めません: %w", err)
		}
		m := &msgs[index[messageID]]
		last := len(m.Reactions) - 1
		// 行は、メッセージ → 絵文字の順に並んでいるので、前の行と同じ絵文字なら、その人を足すだけ。
		if last < 0 || m.Reactions[last].Emoji != emoji {
			m.Reactions = append(m.Reactions, Reaction{Emoji: emoji, Count: n, Mine: mine})
			last++
		}
		m.Reactions[last].Users = append(m.Reactions[last].Users, user)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("リアクションを読めません: %w", err)
	}
	return nil
}

// AddReaction は、メッセージに絵文字を付ける（F-17）。もう付けていれば、何も変えずに成功を返す（C-04。Q-142）。
func (s *Service) AddReaction(ctx context.Context, userID, workspaceID, conversationID, messageID int64, emoji string) (Reacted, error) {
	if !IsReactionEmoji(emoji) {
		return Reacted{}, ErrBadEmoji
	}
	return s.react(ctx, userID, workspaceID, conversationID, messageID, emoji, true)
}

// RemoveReaction は、自分が付けた絵文字を取り消す（F-17）。付けていなければ、何も変えずに成功を返す（C-04。Q-142）。
// 取り消しは、一覧にあるかを確かめない（データの版を上げて一覧から消えた絵文字も、取り消せるように）。
// 空・大きすぎる・文字として壊れているものは、付いているはずがないので断る。
func (s *Service) RemoveReaction(ctx context.Context, userID, workspaceID, conversationID, messageID int64, emoji string) (Reacted, error) {
	if emoji == "" || len(emoji) > maxEmojiBytes || !utf8.ValidString(emoji) {
		return Reacted{}, ErrBadEmoji
	}
	return s.react(ctx, userID, workspaceID, conversationID, messageID, emoji, false)
}

// react は、付ける（add が true）・取り消すの共通の処理。鍵の順は、編集・削除と同じ（DB 設計書。Q-151）。
func (s *Service) react(ctx context.Context, userID, workspaceID, conversationID, messageID int64, emoji string, add bool) (Reacted, error) {
	// 入り口の軽い確かめ（鍵なし）。書けない人の呼び出しで、会話の行に鍵をかけない。正しい確かめは、鍵のあと。
	if err := canWrite(ctx, s.pool, userID, workspaceID, conversationID); err != nil {
		return Reacted{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Reacted{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// ② メンバーの行 → ③ 会話の行の変わった回数 → ④ 読めるか → ⑤ メッセージの行、の順に鍵を取る。
	t, err := lockTarget(ctx, tx, userID, workspaceID, conversationID, messageID)
	if err != nil {
		return Reacted{}, err
	}
	// 読めるだけでなく、会話に入っているか（入っていないパブリックは、見えるが付けられない。Q-148）。
	if err := canWrite(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return Reacted{}, err
	}
	if t.deleted {
		return Reacted{}, ErrMessageDeleted
	}

	var changed bool
	if add {
		changed, err = insertReaction(ctx, tx, messageID, userID, emoji)
		if err != nil {
			return Reacted{}, err
		}
	} else {
		tag, err := tx.Exec(ctx, `DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`, messageID, userID, emoji)
		if err != nil {
			return Reacted{}, fmt.Errorf("リアクションを取り消せません: %w", err)
		}
		changed = tag.RowsAffected() > 0
	}

	if !changed {
		// 何も変わらない（2 回押し）。まとまりは確定せずに閉じる（進めた変わった回数を残さない・知らせない）。
		current, err := s.readOne(ctx, tx, userID, conversationID, messageID)
		if err != nil {
			return Reacted{}, err
		}
		return Reacted{Message: current}, nil
	}

	// 変わったメッセージの版を進める（変わったものの読み込みで、ほかの画面へ届ける。Q-141）。
	// 本文の版（body_change_seq）は進めない（編集中の保存を断らない。Q-123）。
	if _, err := tx.Exec(ctx, `UPDATE messages SET change_seq = $2 WHERE id = $1`, messageID, t.change); err != nil {
		return Reacted{}, fmt.Errorf("メッセージの版を進められません: %w", err)
	}
	after, err := s.readOne(ctx, tx, userID, conversationID, messageID)
	if err != nil {
		return Reacted{}, err
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Reacted{}, fmt.Errorf("リアクションを確定できません: %w", err)
	}
	return Reacted{Message: after, Changed: true, Change: t.change}, nil
}

// insertReaction は、会話の行とメッセージの行の鍵の中で、絵文字を 1 つ入れる。入れたら true。
// もう付けていれば false（何もしない）。新しい種類で、もう 20 種類付いていれば ErrTooManyReactions。
func insertReaction(ctx context.Context, tx pgx.Tx, messageID, userID int64, emoji string) (bool, error) {
	var mineExists, kindExists bool
	var kinds int
	// 鍵の中で数えるので、21 種類目が同時に 2 つ届いても、あとのほうは、先のものが入ったあとの数を見る（Q-151）。
	err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3),
		        EXISTS (SELECT 1 FROM reactions WHERE message_id = $1 AND emoji = $3),
		        (SELECT count(DISTINCT emoji) FROM reactions WHERE message_id = $1)::int`,
		messageID, userID, emoji).Scan(&mineExists, &kindExists, &kinds)
	if err != nil {
		return false, fmt.Errorf("リアクションを数えられません: %w", err)
	}
	if mineExists {
		return false, nil
	}
	if !kindExists && kinds >= MaxReactionKinds {
		return false, ErrTooManyReactions
	}
	// 主キーでも二重を止める（鍵の外から入る道はないが、守りを DB にも置く）。
	tag, err := tx.Exec(ctx,
		`INSERT INTO reactions (message_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
		messageID, userID, emoji)
	if err != nil {
		return false, fmt.Errorf("リアクションを付けられません: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}
