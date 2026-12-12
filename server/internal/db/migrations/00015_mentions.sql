-- メンション（機能定義書の F-18・F-42、DB 設計書の mentions、要件定義書の Q-166〜Q-169・Q-175）。
--
-- 1 行は「このメッセージが、この人に届いた」こと。行があれば、その人のメンションの数に入り、通知も出してある。
--   - by_name が「はい」：@ユーザー名で呼ばれた（本文の @ に色をつける）
--   - by_name が「いいえ」：@channel で届いた（送ったとき・編集で @channel を足したときに、チャンネルに入っていた人）
-- @channel で届いた人も行を持つのは、編集で宛先を足したときに「もう届いている人」を正しく分けるため（Q-175）。
-- 行を入れるのは、サーバーが確かめて宛先と決めた人だけ（本文に @その ID があり、そのとき会話に入っている人。Q-168）。
-- 1 つのメッセージに同じ人は 1 行だけ（主キー）。
-- メッセージの行が消えたら（チャンネルの削除）、一緒に消える。メッセージの削除（行を残す）と、
-- 編集で宛先から外れたときは、サーバーが、この表の行を消す（Q-166・L-16）。
-- conversation_id と seq は、メッセージの行の写し（どちらも変わらない）。メンションの数を、
-- 「この人の・この会話の・読んだ所より後の行」として索引だけで数えるために持つ（会話のメッセージを全部読まない）。

-- +goose Up

CREATE TABLE mentions (
    message_id       bigint  NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    user_id          bigint  NOT NULL REFERENCES users (id),
    by_name          boolean NOT NULL,
    conversation_id  bigint  NOT NULL,
    seq              bigint  NOT NULL,
    PRIMARY KEY (message_id, user_id)
);

CREATE INDEX mentions_user_conversation_seq_idx ON mentions (user_id, conversation_id, seq);

-- +goose Down
DROP TABLE mentions;
