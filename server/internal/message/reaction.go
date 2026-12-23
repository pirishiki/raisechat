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

// 付ける情報（リアクション・宛先・返信の自分宛て・添付）の SQL は、どれも「メッセージの番号の並びの式」を受け取る関数にする。
// 1 つずつ読む道（attachDetails・readOneWith）と、会話の列を 1 つの文で読む道（convread.go）が、同じ決まりを使うため。
// 渡すのはコードに書いた式だけ（"$1"・"ARRAY(SELECT id FROM page)" など）。外から来た値は、引数で送る。

// reactionPartSQL は、メッセージ（ids の並び）のリアクションを、順を決めずに読む。viewer は見ている人、names は名前を返す人数（Q-144）。
// 数（n）・一番早い時刻（first_at）・見ている人が付けたか（mine）は、名前を返さない人の分も入れて数える。
// 並びは reactionOrder（メッセージごと）。rn は絵文字ごとの人の順なので、順は必ず 1 つに決まる。
func reactionPartSQL(ids, viewer, names string) string {
	return `SELECT message_id, emoji, n, mine, user_id, display_name, first_at, rn
   FROM (
     SELECT r.message_id, r.emoji, r.user_id, u.display_name, r.created_at,
            count(*) OVER w AS n,
            min(r.created_at) OVER w AS first_at,
            bool_or(r.user_id = ` + viewer + `) OVER w AS mine,
            row_number() OVER (PARTITION BY r.message_id, r.emoji ORDER BY r.created_at, r.user_id) AS rn
       FROM reactions r
       JOIN users u ON u.id = r.user_id
      WHERE r.message_id = ANY(` + ids + `)
     WINDOW w AS (PARTITION BY r.message_id, r.emoji)
   ) x
  WHERE rn <= ` + names
}

// reactionOrder は、1 つのメッセージの中のリアクションの並び：絵文字は一番早い時刻の順（同じなら文字の順）、人は付けた順。
const reactionOrder = `first_at, emoji, rn`

// reactionRowsSQL は、リアクションを 1 行ずつ、並びの順に読む文。
func reactionRowsSQL(ids, viewer, names string) string {
	return `SELECT message_id, emoji, n, mine, user_id, display_name FROM (` + reactionPartSQL(ids, viewer, names) + `) q
  ORDER BY message_id, ` + reactionOrder
}

// prepareReactions は、リアクションを付ける前に、並びの全部を空の並びにし（返事では null ではなく []）、
// 番号の並びと、番号 → 並びの位置の地図を返す。
func prepareReactions(msgs []Message) (ids []int64, index map[int64]int) {
	ids = make([]int64, 0, len(msgs))
	index = make(map[int64]int, len(msgs))
	for i := range msgs {
		ids = append(ids, msgs[i].ID)
		index[msgs[i].ID] = i
		msgs[i].Reactions = []Reaction{}
	}
	return ids, index
}

// applyReactionRows は、reactionRowsSQL の答えを並びに入れる。
func applyReactionRows(rows pgx.Rows, msgs []Message, index map[int64]int) error {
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
		addReaction(&msgs[index[messageID]], emoji, n, mine, user)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("リアクションを読めません: %w", err)
	}
	return nil
}

// addReaction は、並びの順に届くリアクションの 1 人分を、メッセージに足す。
// 絵文字の順に並んでいるので、前と同じ絵文字なら、その人を足すだけ。
func addReaction(m *Message, emoji string, n int, mine bool, user ReactionUser) {
	last := len(m.Reactions) - 1
	if last < 0 || m.Reactions[last].Emoji != emoji {
		m.Reactions = append(m.Reactions, Reaction{Emoji: emoji, Count: n, Mine: mine})
		last++
	}
	m.Reactions[last].Users = append(m.Reactions[last].Users, user)
}

// attachReactions は、メッセージの並びに、リアクションを付ける。viewerID は、見ている人（Mine を決める）。
// メッセージを読んだのと同じまとまり（同じ瞬間の DB の中身）で呼ぶ。
func attachReactions(ctx context.Context, q rowsQuerier, viewerID int64, msgs []Message) error {
	if len(msgs) == 0 {
		return nil
	}
	ids, index := prepareReactions(msgs)
	rows, err := q.Query(ctx, reactionRowsSQL("$1", "$2", "$3"), ids, viewerID, MaxReactionNames)
	if err != nil {
		return fmt.Errorf("リアクションを読めません: %w", err)
	}
	return applyReactionRows(rows, msgs, index)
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
	// 入り口の確かめ（鍵なし・1 つの文）。書けない人の呼び出しで、会話の行に鍵をかけない。正しい確かめは、鍵のあと。
	// 同じ文で、メッセージの状態と「もう付けているか」も読む（Q-391）。
	st, err := entryCheck(ctx, s.pool, userID, workspaceID, conversationID, messageID, emoji)
	if err != nil {
		return Reacted{}, err
	}
	if err := st.writeErr(); err != nil {
		return Reacted{}, err
	}
	// 何も変えない（付いているものを付ける・付いていないものを取り消す）と見えたら、鍵を取らずに済ませる。
	// 同じ瞬間の中身でもう一度確かめて、まだ何も変えないときだけ（間に変わっていたら、鍵の道に進む）。
	if st.reactIsNoop(add) {
		m, ok, err := s.readIfStillNoop(ctx, userID, workspaceID, conversationID, messageID, emoji,
			func(st entryState) bool { return st.reactIsNoop(add) })
		if err != nil {
			return Reacted{}, err
		}
		if ok {
			return Reacted{Message: m}, nil
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Reacted{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// ② メンバーの行 → ③ 会話の行の変わった回数 → ④ 読めるか ＋ ⑤ メッセージの行、の順に鍵を取る。
	t, err := lockConversation(ctx, tx, userID, workspaceID, conversationID)
	if err != nil {
		return Reacted{}, err
	}

	// 会話の行の鍵を持っている間の往復を減らすため（L-65・Q-397）、鍵のあとの文を、pgx の Batch で 1 回で送る：
	//   1. ④・⑤ 鍵のあとの確かめとメッセージの行の鍵（targetSQL。lockTarget と同じ文）
	//   2. 付ける・取り消すと、メッセージの版を進める（1 つの文。Q-391）
	//   3. （付けるときだけ）自分がもう付けているか（入らなかったときに「何もしない」か「20 種類」かを分ける）
	//   4. 読み込み（readOne と同じ 5 つの文。readOneWith が 1〜3 のあとに続けて送る）
	// 文は送った順に 1 つずつ始まるので、1 は ③ の鍵のあとに始まり、2〜4 は 1 の行の鍵のあとに始まる（前と同じ順）。
	// 1 で断るとき（読めない・メッセージがない・入っていない・消されている）は、2 が何かを変えていてもまとまりごと取り消す。
	// それでも、2 の文には「入っている・消されていない」を条件に入れて、断る場面では何も変えないようにしてある（取り消し頼みにしない）。
	changed := true
	m, err := readOneWith(ctx, tx, userID, conversationID, messageID,
		func(b *pgx.Batch) {
			b.Queue(targetSQL, messageID, conversationID, userID)
			if add {
				b.Queue(insertReactionSQL, messageID, userID, emoji, t.change, MaxReactionKinds, conversationID)
				b.Queue(mineReactionSQL, messageID, userID, emoji)
			} else {
				b.Queue(deleteReactionSQL, messageID, userID, emoji, t.change, conversationID)
			}
		},
		func(br pgx.BatchResults) error {
			// 1. 確かめ。断る順は前と同じ（読めない → ない → 入っていない → 消されている）。
			if err := scanTarget(br.QueryRow(), &t); err != nil {
				return err
			}
			// 読めるだけでなく、会話に入っているか（入っていないパブリックは、見えるが付けられない。Q-148）。
			// 読めない会話は scanTarget が断っているので、ここで入っていないのは、入っていないパブリックだけ（canWrite の ErrNotJoined と同じ）。
			if !t.joined {
				return ErrNotJoined
			}
			if t.deleted {
				return ErrMessageDeleted
			}

			// 2. 変えたか。1 行返れば変えた。返らなければ何も変えていない。
			var one int
			if err := br.QueryRow().Scan(&one); errors.Is(err, pgx.ErrNoRows) {
				changed = false
			} else if err != nil {
				if add {
					return fmt.Errorf("リアクションを付けられません: %w", err)
				}
				return fmt.Errorf("リアクションを取り消せません: %w", err)
			}

			// 3. 付けるのに入らなかったとき：もう付けている（何もしない）か、20 種類で新しい種類か。前と同じく、もう付けているかを先に見る。
			// どちらでもない（同じ種類がある・種類が 20 より少ないのに入らなかった）ときは、「21 種類目」と嘘の理由で断らずに、
			// 原因つきのエラーにする。今は鍵があるので起きない（DB 設計書 5.3 の RX-06）が、鍵の決まりがくずれたときに、
			// 付けたつもりの絵文字が、まちがった理由で黙って捨てられたように見せないため（差分の再レビューで見つかった）。
			if add {
				var mine, kindExists bool
				var kinds int
				if err := br.QueryRow().Scan(&mine, &kindExists, &kinds); err != nil {
					return fmt.Errorf("リアクションを数えられません: %w", err)
				}
				if !changed && !mine {
					if !kindExists && kinds >= MaxReactionKinds {
						return ErrTooManyReactions
					}
					return fmt.Errorf("リアクションを付けられませんでした（付けていない・同じ種類あり %v・種類 %d）", kindExists, kinds)
				}
			}
			return nil
		})
	// 4. 読み込み（readOneWith が、上の文のあとに続けて送った 5 つの文を読んだもの）。
	if err != nil {
		return Reacted{}, err
	}

	if !changed {
		// 何も変わらない（2 回押し）。まとまりは確定せずに閉じる（進めた変わった回数を残さない・知らせない）。
		return Reacted{Message: m}, nil
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Reacted{}, fmt.Errorf("リアクションを確定できません: %w", err)
	}
	return Reacted{Message: m, Changed: true, Change: t.change}, nil
}

// reactionGuard は、付ける・取り消すの文に入れる条件：メッセージがその会話にあって消されておらず、人 $2 が会話に入っている。
// $1 はメッセージ、$2 は人、conv は会話の番号の引数（$6 など）。鍵のあとの確かめ（targetSQL）で断る場面では、何も変えないためのもの（react の 1 を見る）。
func reactionGuard(conv string) string {
	return `EXISTS (SELECT 1 FROM messages gm WHERE gm.id = $1 AND gm.conversation_id = ` + conv + ` AND gm.deleted_at IS NULL)
     AND EXISTS (SELECT 1 FROM conversation_members gcm WHERE gcm.conversation_id = ` + conv + ` AND gcm.user_id = $2)`
}

// insertReactionSQL は、会話の行とメッセージの行の鍵の中で、絵文字を 1 つ入れ、入れたらメッセージの版を $4 にする。入れたら 1 行返る。
// 入れるのは「同じ種類がもうある」か「種類が $5（20）より少ない」ときだけ。鍵の中で数えるので、21 種類目が同時に 2 つ届いても、
// あとのほうは、先のものが入ったあとの数を見る（Q-151）。主キーでも二重を止める（ON CONFLICT DO NOTHING）。
// 入ったときだけ、同じ文の中でメッセージの版を進める（入った行が ins に返ったときだけ UPDATE が当たる）。
// 変わったメッセージの版を進めるのは、変わったものの読み込みで、ほかの画面へ届けるため（Q-141）。
// 本文の版（body_change_seq）は進めない（編集中の保存を断らない。Q-123）。
var insertReactionSQL = `WITH ins AS (
   INSERT INTO reactions (message_id, user_id, emoji)
   SELECT $1, $2, $3
    WHERE (EXISTS (SELECT 1 FROM reactions WHERE message_id = $1 AND emoji = $3)
           OR (SELECT count(DISTINCT emoji) FROM reactions WHERE message_id = $1) < $5)
      AND ` + reactionGuard("$6") + `
   ON CONFLICT DO NOTHING
   RETURNING 1
 )
 UPDATE messages SET change_seq = $4 WHERE id = $1 AND EXISTS (SELECT 1 FROM ins)
 RETURNING 1`

// mineReactionSQL は、人 $2 がメッセージ $1 に絵文字 $3 を付けているか・その絵文字を誰かが付けているか・付いている種類の数。
const mineReactionSQL = `SELECT EXISTS (SELECT 1 FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3),
        EXISTS (SELECT 1 FROM reactions WHERE message_id = $1 AND emoji = $3),
        (SELECT count(DISTINCT emoji) FROM reactions WHERE message_id = $1)`

// deleteReactionSQL は、会話の行とメッセージの行の鍵の中で、自分の絵文字を 1 つ取り消し、取り消したらメッセージの版を $4 にする。
// 取り消したら 1 行返る。付けていなければ何も返らない（何もしない）。$5 は会話。
var deleteReactionSQL = `WITH del AS (
   DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3
      AND ` + reactionGuard("$5") + `
   RETURNING 1
 )
 UPDATE messages SET change_seq = $4 WHERE id = $1 AND EXISTS (SELECT 1 FROM del)
 RETURNING 1`
