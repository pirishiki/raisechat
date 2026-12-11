-- 絵文字リアクション（機能定義書の F-17、DB 設計書の reactions、要件定義書の Q-140・Q-145）。
--
-- 1 人が同じメッセージに同じ絵文字を付けられるのは 1 回だけ（主キー）。
-- メッセージの行が消えたら（チャンネルの削除）、一緒に消える。メッセージの削除（行を残す。D-02）では、
-- サーバーが、このメッセージの行を消す。
-- 使える絵文字か（一覧にあるか）は、サーバーが確かめる（一覧は画面のデータと同じものから作る。Q-140）。
-- DB では、空でないこと・大きすぎないこと（64 バイトまで。一覧で一番長い絵文字は 28 バイト）だけを守る。

-- +goose Up

CREATE TABLE reactions (
    message_id  bigint      NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    user_id     bigint      NOT NULL REFERENCES users (id),
    emoji       text        NOT NULL CHECK (octet_length(emoji) BETWEEN 1 AND 64),
    -- 付けた時刻。並び（絵文字ごとに一番早い時刻の順）と、札の名前の順に使う（Q-145）。
    created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (message_id, user_id, emoji)
);

-- +goose Down
DROP TABLE reactions;
