-- チャンネルを作る・削除する（機能定義書の F-22・F-23・F-33、DB 設計書の conversations）。

-- +goose Up

-- 削除した日時（Q-33）。削除しても行は残し、中身（入っている人・メッセージ）だけを消す。
-- 開いたままの画面の人に、「見つかりません」ではなく「このチャンネルは削除されました」と出すため。
ALTER TABLE conversations ADD COLUMN deleted_at timestamptz;

-- チャンネルを作った人と、作る送信ごとに画面が作る合言葉（C-04）。
-- 全員のチャンネル（ワークスペースと一緒にできる）と DM では、どちらも空。
ALTER TABLE conversations ADD COLUMN created_by bigint REFERENCES users (id);
ALTER TABLE conversations ADD COLUMN client_key text CHECK (client_key ~ '^[A-Za-z0-9_-]{16,64}$');

-- 作った人と合言葉は、両方あるか、両方空か。
ALTER TABLE conversations ADD CONSTRAINT conversations_created_pair_check
    CHECK ((created_by IS NULL) = (client_key IS NULL));

-- 削除できるのは、全員のチャンネルでないチャンネルだけ。
ALTER TABLE conversations ADD CONSTRAINT conversations_deleted_check
    CHECK (deleted_at IS NULL OR (kind = 'channel' AND NOT is_general));

-- 同じ人の同じ合言葉は、1 つだけ（同じ送信が 2 回届いても、1 つしか作らない）。
-- 空どうしは「重なり」に数えないので、全員のチャンネルと DM は、いくつあってもよい。
CREATE UNIQUE INDEX conversations_client_key_key ON conversations (created_by, client_key);

-- 名前の重なり禁止を作り直す。
--   1. 英字の大文字と小文字を、同じと見る（小文字に直したもので比べる。Q-57）。
--   2. 削除されたチャンネルは、比べる相手から外す（同じ名前でまた作れるように。Q-33）。
DROP INDEX conversations_channel_name_key;
CREATE UNIQUE INDEX conversations_channel_name_key ON conversations (workspace_id, lower(name))
    WHERE kind = 'channel' AND deleted_at IS NULL;

-- +goose Down
-- 戻す前に、削除したチャンネルの行を消す（残っていると、元の名前の重なり禁止を作り直せないことがある）。
DELETE FROM conversations WHERE deleted_at IS NOT NULL;
DROP INDEX conversations_channel_name_key;
CREATE UNIQUE INDEX conversations_channel_name_key ON conversations (workspace_id, name) WHERE kind = 'channel';
DROP INDEX conversations_client_key_key;
ALTER TABLE conversations DROP CONSTRAINT conversations_deleted_check;
ALTER TABLE conversations DROP CONSTRAINT conversations_created_pair_check;
ALTER TABLE conversations DROP COLUMN client_key;
ALTER TABLE conversations DROP COLUMN created_by;
ALTER TABLE conversations DROP COLUMN deleted_at;
