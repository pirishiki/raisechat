-- プロフィール（機能定義書の F-03、DB 設計書の users・avatar_uploads、要件定義書の Q-199〜Q-210）。
--
-- アバターは、サーバーが 256×256 に書き出したものだけを置き場に置く（元のファイルは残さない。Q-201）。
-- 保存する前のアバター（ready の行）は avatar_uploads に 1 人 1 行だけ持つ（Q-207）。
-- アップロードは添付と同じ「行を先、ファイルをあと」：ready が false の行を先に確定し、置き場に入れ終わったら true にする。
-- 前の保存前のアバターは、新しいアップロードが ready になるときに消す（失敗・やめたときに前の画像が残るように。Q-230）。

-- +goose Up

-- 版の番号。表示名・アバター・ステータスのどれかが変わる保存のたびに 1 進む。
-- 画面の名簿は、この番号が大きいときだけ書き換える（行き違いの古い返事で、新しい名前を戻さない。Q-208）。
ALTER TABLE users ADD COLUMN profile_version bigint NOT NULL DEFAULT 1 CHECK (profile_version >= 1);
-- アバターの種類（サーバーが書き出した形。Q-209）。avatar_key と、空かどうかをそろえる。
ALTER TABLE users ADD COLUMN avatar_content_type text
    CHECK (avatar_content_type IN ('image/jpeg', 'image/png'));
-- 今のアバターにした保存前のアバターの番号。同じアップロードでの 2 回目の保存を成功として返すのに使う（F-03「2 回押し」）。
-- avatar_uploads の行は保存で消えるので、指す決まり（外部キー）は付けない。
ALTER TABLE users ADD COLUMN avatar_upload_id bigint;
ALTER TABLE users ADD CONSTRAINT users_avatar_pair
    CHECK ((avatar_key IS NULL) = (avatar_content_type IS NULL));
ALTER TABLE users ADD CONSTRAINT users_avatar_key_unique UNIQUE (avatar_key);
-- ステータスの絵文字は、空（なし）か 1〜64 バイト（リアクションの emoji と同じ大きさ。中身はサーバーが一覧で確かめる。Q-205）。
ALTER TABLE users ADD CONSTRAINT users_status_emoji_size
    CHECK (status_emoji IS NULL OR octet_length(status_emoji) BETWEEN 1 AND 64);

CREATE TABLE avatar_uploads (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- ready の行は 1 人 1 行だけ（下の avatar_uploads_one_ready。Q-207）。入れている途中（ready でない）の行は、
    -- 2 つのタブから同時に選んだときなど、いくつかありうる。
    user_id      bigint      NOT NULL REFERENCES users (id),
    -- 置き場での名前。推測できない乱数。
    object_key   text        NOT NULL UNIQUE,
    content_type text        NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
    -- 置き場に入れ終わったか。false の行は保存に使わない。
    ready        boolean     NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- 24 時間の片づけが、古い行を created_at で探す。
CREATE INDEX avatar_uploads_created_idx ON avatar_uploads (created_at);
-- 保存前のアバター（ready）は 1 人 1 つ（Q-207・Q-230）。
CREATE UNIQUE INDEX avatar_uploads_one_ready ON avatar_uploads (user_id) WHERE ready;
-- 本人の行を探す（ready にするとき、ほかの行を消す）。
CREATE INDEX avatar_uploads_user_idx ON avatar_uploads (user_id);

-- avatar_uploads の行が消えたら（次のアップロード・「画像を外す」・片づけ・保存）、置き場のファイルを消す待ち行列に入れる。
-- ただし、保存でアバターになった名前は入れない（保存は users を書き換えてから行を消すので、ここで見ると、もうアバターになっている）。
-- +goose StatementBegin
CREATE FUNCTION avatar_uploads_queue_file_deletion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM users WHERE avatar_key = OLD.object_key) THEN
        INSERT INTO file_deletions (object_key) VALUES (OLD.object_key) ON CONFLICT DO NOTHING;
    END IF;
    RETURN OLD;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER avatar_uploads_queue_file_deletion
    AFTER DELETE ON avatar_uploads
    FOR EACH ROW EXECUTE FUNCTION avatar_uploads_queue_file_deletion();

-- アバターを替えた・外したら、前の画像を待ち行列に入れる（どの道で変えても、入れ忘れが起きない）。
-- +goose StatementBegin
CREATE FUNCTION users_queue_old_avatar() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.avatar_key IS NOT NULL AND OLD.avatar_key IS DISTINCT FROM NEW.avatar_key THEN
        INSERT INTO file_deletions (object_key) VALUES (OLD.avatar_key) ON CONFLICT DO NOTHING;
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER users_queue_old_avatar
    AFTER UPDATE OF avatar_key ON users
    FOR EACH ROW EXECUTE FUNCTION users_queue_old_avatar();

-- +goose Down
DROP TRIGGER users_queue_old_avatar ON users;
DROP FUNCTION users_queue_old_avatar();
DROP TRIGGER avatar_uploads_queue_file_deletion ON avatar_uploads;
DROP FUNCTION avatar_uploads_queue_file_deletion();
DROP TABLE avatar_uploads;
ALTER TABLE users DROP CONSTRAINT users_status_emoji_size;
ALTER TABLE users DROP CONSTRAINT users_avatar_key_unique;
ALTER TABLE users DROP CONSTRAINT users_avatar_pair;
ALTER TABLE users DROP COLUMN avatar_upload_id;
ALTER TABLE users DROP COLUMN avatar_content_type;
ALTER TABLE users DROP COLUMN profile_version;
