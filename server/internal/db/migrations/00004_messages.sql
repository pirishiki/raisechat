-- メッセージ（機能定義書の F-11、DB 設計書の messages）。
-- 表の形は DB 設計書どおりに作る。このかたまりで使うのは、本流のメッセージを送る・読むところだけ
-- （parent_id・mentions_channel・edited_at・deleted_at は、あとのかたまりで使う）。

-- +goose Up

CREATE TABLE messages (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- 会話が消されたら、一緒に消える（F-33）。
    conversation_id  bigint NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    -- 会話の中の通し番号（D-04）。入れるときに conversations.last_seq を 1 増やし、その数を入れる。
    seq              bigint NOT NULL CHECK (seq > 0),
    -- 書いた人。
    user_id          bigint NOT NULL REFERENCES users (id),
    -- スレッドの親。空なら本流のメッセージ。
    parent_id        bigint,
    body             text NOT NULL,
    -- @channel を含むか（A-04）。
    mentions_channel boolean NOT NULL DEFAULT false,
    -- 送信ごとに画面が作る合言葉。同じ送信が 2 回届いても、1 つしか入れないために使う（C-04）。
    client_key       text NOT NULL CHECK (client_key ~ '^[A-Za-z0-9_-]{16,64}$'),
    created_at       timestamptz NOT NULL DEFAULT now(),
    edited_at        timestamptz,
    deleted_at       timestamptz,
    -- 会話ごとに、通し番号は重なり禁止。読むとき（新しい 50 件・さらに古い 50 件）の索引も兼ねる。
    UNIQUE (conversation_id, seq),
    -- 書いた人ごとに、合言葉は重なり禁止。
    UNIQUE (user_id, client_key),
    -- 下の「親は同じ会話のメッセージだけ」という決まりの、相手側に要る。
    UNIQUE (conversation_id, id),
    -- 親は、同じ会話のメッセージだけを指せる（別の会話のメッセージに返信を付けられない）。
    -- 「本流のメッセージだけ」という決まりは、スレッドを作るかたまり 8 で足す。
    FOREIGN KEY (conversation_id, parent_id) REFERENCES messages (conversation_id, id) ON DELETE CASCADE
);

-- 日本語の部分一致の検索（F-19）を速くする索引（pg_trgm。DB 設計書の V-01）。
-- 本文を小文字に直したものに付け、探す言葉も小文字に直して LIKE で比べる（DB 設計書の「検索」）。
-- はじめは pg_bigm の索引だったが、公開先の DB にないので pg_trgm に替えた（要件定義書の Q-197）。
-- 前の形の索引がもう当たっている DB は、00016 で入れ替える。
CREATE INDEX messages_body_trgm_idx ON messages USING gin (lower(body) gin_trgm_ops);

-- +goose Down
DROP TABLE messages;
