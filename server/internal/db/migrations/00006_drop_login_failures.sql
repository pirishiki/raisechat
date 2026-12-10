-- ログインを間違えた回数を、DB の表から Redis に移した（要件定義書の Q-47・Q-52、DB 設計書の「3.1 Redis に置くもの」）。
-- 数える場所を 1 つにするため、表をなくす。入っていた回数は引きつがない（長くても 15 分の記録のため）。

-- +goose Up
DROP TABLE login_failures;

-- +goose Down
-- 戻すときは、00002 と同じ形で空の表を作る（Redis にある回数は戻らない）。
CREATE TABLE login_failures (
    login_id       text PRIMARY KEY CHECK (login_id ~ '^[a-z0-9_]{3,20}$'),
    fail_count     integer NOT NULL CHECK (fail_count >= 0),
    locked_until   timestamptz,
    last_failed_at timestamptz NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now()
);
