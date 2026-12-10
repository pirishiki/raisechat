-- 招待リンク（機能定義書の F-24・F-31、DB 設計書の invites）。

-- +goose Up

CREATE TABLE invites (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace_id bigint NOT NULL REFERENCES workspaces (id),
    -- リンクの文字。推測できない乱数（32 バイトを、URL に使える 43 文字にしたもの）。
    -- オーナーが一覧で見てコピーできるように、そのまま持つ（D-05 の例外）。
    token        text NOT NULL UNIQUE CHECK (token ~ '^[A-Za-z0-9_-]{43}$'),
    -- 作ったオーナー。
    created_by   bigint NOT NULL REFERENCES users (id),
    -- 期限（作ってから 7 日）。
    expires_at   timestamptz NOT NULL,
    -- 無効にした日時。空なら、無効にしていない。
    revoked_at   timestamptz,
    -- 作る送信ごとに画面が作る合言葉。同じ送信が 2 回届いても、1 つしか作らないために使う（C-04）。
    client_key   text NOT NULL CHECK (client_key ~ '^[A-Za-z0-9_-]{16,64}$'),
    created_at   timestamptz NOT NULL DEFAULT now(),
    -- 作った人ごとに、合言葉は重なり禁止。
    UNIQUE (created_by, client_key)
);

-- ワークスペースごとの一覧と、使えるリンクを数えるときに使う。
CREATE INDEX invites_workspace_idx ON invites (workspace_id, created_at DESC);

-- +goose Down
DROP TABLE invites;
