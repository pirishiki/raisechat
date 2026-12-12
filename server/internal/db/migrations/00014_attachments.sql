-- 画像・動画の添付（機能定義書の F-16、DB 設計書の attachments・file_deletions、要件定義書の Q-181〜Q-188）。
--
-- ファイルの本体は置き場（手元は SeaweedFS、本番は S3 と同じ決まりの置き場）に置き、DB には場所と情報だけを持つ（D-06）。
-- アップロードは「行を先、ファイルをあと」（Q-186）：ready が false の行を先に確定し、置き場に入れ終わったら true にする。
-- 途中でサーバーが止まっても、残るのは行のほうなので、24 時間の片づけで消える（誰も知らないファイルが置き場に残らない）。

-- +goose Up

CREATE TABLE attachments (
    id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- アップロードした会話。付けられるのは、この会話のメッセージだけ（Q-181）。
    conversation_id bigint      NOT NULL REFERENCES conversations (id),
    -- 空なら「アップロードしたが、まだ送っていない」。メッセージの行が消えたら（チャンネルの削除）一緒に消える。
    message_id      bigint      REFERENCES messages (id) ON DELETE CASCADE,
    uploader_id     bigint      NOT NULL REFERENCES users (id),
    kind            text        NOT NULL CHECK (kind IN ('image', 'video')),
    -- 中身で確かめた種類。kind と組が合うものだけ。
    content_type    text        NOT NULL CHECK (
                        (kind = 'image' AND content_type IN ('image/jpeg', 'image/png', 'image/gif', 'image/webp'))
                     OR (kind = 'video' AND content_type IN ('video/mp4', 'video/webm'))),
    -- 大きさ（画像は 10MB、動画は 100MB まで。F-16）。
    size_bytes      bigint      NOT NULL CHECK (
                        size_bytes >= 1
                    AND size_bytes <= CASE kind WHEN 'image' THEN 10 * 1024 * 1024 ELSE 100 * 1024 * 1024 END),
    -- 置き場での名前（推測できない乱数）。
    object_key      text        NOT NULL UNIQUE CHECK (object_key ~ '^[A-Za-z0-9/_-]{16,128}$'),
    -- 元のファイル名（表示用）。
    file_name       text        NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
    -- 縦横（読み込み中に場所を空けておくため。動画は測れなければ空。Q-183・Q-184・Q-190）。
    width           integer     CHECK (width BETWEEN 1 AND 10000),
    height          integer     CHECK (height BETWEEN 1 AND 10000),
    ready           boolean     NOT NULL DEFAULT false,
    -- メッセージの中で何番目か（1〜10。付けた順＝画面で選んだ順。表示・大きく見る画面の順に使う）。
    -- 番号（id）はアップロードが終わった順に振られるので、選んだ順とは限らない。そのため別に持つ。
    position        smallint    CHECK (position BETWEEN 1 AND 10),
    -- アップロードの合言葉（画面がアップロードごとに作る）。返事が届かずに画面があきらめたとき、
    -- この合言葉で「取り消し」を頼み、サーバーに残った行を消す（F-16「アップロードの失敗」。Q-195）。
    upload_key      text        CHECK (upload_key ~ '^[A-Za-z0-9_-]{16,64}$'),
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- 縦横は、両方あるか両方ないか。画像はいつもある（サーバーが測る）。
    CHECK ((width IS NULL) = (height IS NULL)),
    CHECK (kind = 'video' OR width IS NOT NULL),
    -- 送ったもの（メッセージに付いたもの）は、置き場に入れ終わっている。
    CHECK (message_id IS NULL OR ready),
    -- 何番目かは、メッセージに付いているときだけある。
    CHECK ((message_id IS NULL) = (position IS NULL))
);

-- メッセージの添付を読む。
CREATE INDEX attachments_message_idx ON attachments (message_id) WHERE message_id IS NOT NULL;
-- 24 時間の片づけ（送っていない古い行を探す）。
CREATE INDEX attachments_unsent_created_idx ON attachments (created_at) WHERE message_id IS NULL;
-- 送っていない数を数える（1 人 30 個まで。Q-182）。
CREATE INDEX attachments_unsent_uploader_idx ON attachments (uploader_id) WHERE message_id IS NULL;
-- チャンネルの削除で、その会話の添付（送っていないものも）を消す。
CREATE INDEX attachments_conversation_idx ON attachments (conversation_id);
-- 合言葉で取り消す（同じ人の同じ合言葉は 1 つだけ）。
CREATE UNIQUE INDEX attachments_upload_key_idx ON attachments (uploader_id, upload_key) WHERE upload_key IS NOT NULL;

-- 取り消したアップロードの合言葉（F-16「アップロードの失敗」。Q-195）。
-- 取り消しが、元のアップロードより先にサーバーに着くことがある（元のアップロードがまだ置き場に入れている途中など）。
-- そのため行を消すだけでなく、合言葉を覚えておき、あとから着いた元のアップロードを断る。
-- 24 時間の片づけで消す（そのころには、元のアップロードはとうに終わっている）。
CREATE TABLE upload_cancels (
    uploader_id bigint      NOT NULL REFERENCES users (id),
    upload_key  text        NOT NULL CHECK (upload_key ~ '^[A-Za-z0-9_-]{16,64}$'),
    created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (uploader_id, upload_key)
);
CREATE INDEX upload_cancels_created_idx ON upload_cancels (created_at);

-- 置き場から消すファイルの待ち行列。行を消すのと同じまとまりで入れ、1 分ごとの片づけが置き場から消す。
-- locked_until は、片づけが取った行の「処理中の期限」。期限の間は、ほかの片づけは取らない。
-- 置き場から消している間（遅いと 1 つ 30 秒）、行の鍵を持ち続けないための印（空なら、誰も処理していない）。
CREATE TABLE file_deletions (
    object_key   text        PRIMARY KEY,
    created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    locked_until timestamptz
);

-- attachments の行が消えたら、どの道で消えても（メッセージの削除・編集で外す・チャンネルの削除・連れ消し・片づけ・「×」）、
-- 必ず待ち行列に入れる（入れ忘れで、誰も知らないファイルが置き場に残らないように。Q-186）。
-- 同じ名前がもう入っていれば、何もしない。
-- +goose StatementBegin
CREATE FUNCTION attachments_queue_file_deletion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO file_deletions (object_key) VALUES (OLD.object_key) ON CONFLICT DO NOTHING;
    RETURN OLD;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER attachments_queue_file_deletion
    AFTER DELETE ON attachments
    FOR EACH ROW EXECUTE FUNCTION attachments_queue_file_deletion();

-- 送ったときの添付の番号（小さい順）。同じ合言葉の 2 回目の送信は、今の添付ではなく、これと比べる（Q-188）。
ALTER TABLE messages ADD COLUMN sent_attachment_ids bigint[] NOT NULL DEFAULT '{}';

-- +goose Down
ALTER TABLE messages DROP COLUMN sent_attachment_ids;
DROP TRIGGER attachments_queue_file_deletion ON attachments;
DROP FUNCTION attachments_queue_file_deletion();
DROP TABLE upload_cancels;
DROP TABLE file_deletions;
DROP TABLE attachments;
