-- ワークスペースと会話（機能定義書の F-21・A-07、DB 設計書の workspaces・workspace_members・conversations・conversation_members）。
-- 表の形は DB 設計書どおりに全部作る。このかたまりで使うのは、ワークスペースと全員のチャンネルだけ。

-- +goose Up

-- ワークスペース。
CREATE TABLE workspaces (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name       text NOT NULL CHECK (name <> ''),
    -- オーナー。メンバーの表の印ではなく、この 1 つの列で持つ（オーナーが 0 人・2 人の形を作れないように。A-02）。
    owner_id   bigint NOT NULL REFERENCES users (id),
    -- 作った人。オーナーをゆずっても変えない。
    created_by bigint NOT NULL REFERENCES users (id),
    -- 作る送信ごとに画面が作る合言葉。同じ送信が 2 回届いても、1 つしか作らないために使う（C-04・Q-25）。
    client_key text NOT NULL CHECK (client_key ~ '^[A-Za-z0-9_-]{16,64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    -- 重なりを見る相手は、オーナーではなく作った人。
    -- オーナーをゆずったときに、ゆずられた人の合言葉と重なって失敗することがないようにするため。
    UNIQUE (created_by, client_key)
);

-- オーナーからワークスペースをたどるときに使う（外部キーの相手側）。
CREATE INDEX workspaces_owner_id_idx ON workspaces (owner_id);

-- だれがどのワークスペースに入っているか。
-- やめた・キックされたときは、行を消さずに status を変える（過去のメッセージに名前を出し続けるため）。
CREATE TABLE workspace_members (
    workspace_id bigint NOT NULL REFERENCES workspaces (id),
    user_id      bigint NOT NULL REFERENCES users (id),
    status       text NOT NULL CHECK (status IN ('active', 'left', 'kicked')),
    joined_at    timestamptz NOT NULL DEFAULT now(),
    kicked_at    timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    -- 同じ人が二重に入れない。
    PRIMARY KEY (workspace_id, user_id)
);

-- 人から、入っているワークスペースをたどるときに使う（入った順に並べる）。
CREATE INDEX workspace_members_user_idx ON workspace_members (user_id, joined_at);

-- 会話（チャンネルと DM を同じ表で持つ。D-01）。
CREATE TABLE conversations (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace_id bigint NOT NULL REFERENCES workspaces (id),
    kind         text NOT NULL CHECK (kind IN ('channel', 'dm')),
    name         text,
    description  text NOT NULL DEFAULT '',
    is_private   boolean NOT NULL,
    is_general   boolean NOT NULL DEFAULT false,
    dm_user_a    bigint REFERENCES users (id),
    dm_user_b    bigint REFERENCES users (id),
    -- この会話でいちばん新しいメッセージの通し番号（D-04）。
    last_seq     bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    created_at   timestamptz NOT NULL DEFAULT now(),
    -- チャンネルなら名前があり DM の 2 人は空、DM ならその逆、という形だけを受けつける。
    -- DM はいつもプライベート。2 人は、番号の小さいほうを a に入れる（同じ組が、逆の順で 2 つできないように）。
    CHECK (
        (kind = 'channel' AND name IS NOT NULL AND name <> '' AND dm_user_a IS NULL AND dm_user_b IS NULL)
        OR
        (kind = 'dm' AND name IS NULL AND dm_user_a IS NOT NULL AND dm_user_b IS NOT NULL
            AND dm_user_a < dm_user_b AND is_private)
    ),
    -- 全員のチャンネルは、パブリックのチャンネルだけ。
    CHECK (NOT is_general OR (kind = 'channel' AND NOT is_private))
);

-- 同じワークスペースの中で、チャンネルの名前は重なり禁止（F-22・F-23）。
CREATE UNIQUE INDEX conversations_channel_name_key ON conversations (workspace_id, name) WHERE kind = 'channel';
-- 同じワークスペースの中で、DM の 2 人の組は重なり禁止（F-12）。
CREATE UNIQUE INDEX conversations_dm_pair_key ON conversations (workspace_id, dm_user_a, dm_user_b) WHERE kind = 'dm';
-- 同じワークスペースの中で、全員のチャンネルは 1 つだけ（A-07）。
CREATE UNIQUE INDEX conversations_general_key ON conversations (workspace_id) WHERE is_general;

-- だれがどの会話に入っているか・どこまで読んだか。
CREATE TABLE conversation_members (
    -- 会話が消されたら、一緒に消える（F-33）。
    conversation_id bigint NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    user_id         bigint NOT NULL REFERENCES users (id),
    -- どこまで読んだか（会話の通し番号）。
    last_read_seq   bigint NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
    created_at      timestamptz NOT NULL DEFAULT now(),
    -- 二重に入れない。
    PRIMARY KEY (conversation_id, user_id)
);

-- 人から、入っている会話をたどるときに使う。
CREATE INDEX conversation_members_user_idx ON conversation_members (user_id);

-- +goose Down
DROP TABLE conversation_members;
DROP TABLE conversations;
DROP TABLE workspace_members;
DROP TABLE workspaces;
