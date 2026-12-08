-- 登録・ログイン（機能定義書の F-01・F-02、DB 設計書の users・sessions・login_failures）。

-- +goose Up

-- ユーザー（アカウントとプロフィール）。
CREATE TABLE users (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- ユーザー ID。小文字に直して入れる。プログラムの確かめをすり抜けても、DB が形と重なりを止める（D-03）。
    login_id      text NOT NULL UNIQUE CHECK (login_id ~ '^[a-z0-9_]{3,20}$'),
    -- パスワードを元に戻せない形に変えたもの（Argon2id）。元の文字は置かない（D-05）。
    password_hash text NOT NULL,
    display_name  text NOT NULL CHECK (display_name <> ''),
    -- プロフィールの列は、プロフィールのかたまり（F-03）で使う。
    avatar_key    text,
    status_emoji  text,
    status_text   text NOT NULL DEFAULT '',
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- ログインの札。ブラウザに渡した札そのものではなく、元に戻せない形に変えたものを持つ（D-05）。
CREATE TABLE sessions (
    token_hash text PRIMARY KEY,
    user_id    bigint NOT NULL REFERENCES users (id),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- 期限が切れた札を片づけるときに使う。
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);
-- ユーザーから札をたどるときに使う（外部キーの相手側）。
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

-- ログインをまちがえた回数。登録されていない ID でも記録する（ID があるかどうかを教えないため）。
CREATE TABLE login_failures (
    login_id       text PRIMARY KEY CHECK (login_id ~ '^[a-z0-9_]{3,20}$'),
    fail_count     integer NOT NULL CHECK (fail_count >= 0),
    locked_until   timestamptz,
    last_failed_at timestamptz NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE login_failures;
DROP TABLE sessions;
DROP TABLE users;
