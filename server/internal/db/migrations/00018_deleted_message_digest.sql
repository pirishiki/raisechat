-- 消したメッセージの、最初に送った本文の指紋を消す（要件定義書の Q-370・機能定義書の A-20）。
--
-- 指紋（sent_body_sha256）は、同じ送信が 2 回届いたかの見分けに使う（Q-98）。鍵のない SHA-256 なので、
-- 「はい」などの短い本文は、指紋から元の文を当てられる。消したメッセージは本文を消すので、指紋も消す
-- （プライバシーポリシーの「消すと本文を消し、『削除されました』の行と日時だけを残します」のとおりにする）。
-- 消したあとに同じ送信がもう一度届いたときは、指紋を比べずに「消されています」と返す（message/service.go）。

-- +goose Up

ALTER TABLE messages ALTER COLUMN sent_body_sha256 DROP NOT NULL;
-- 前からある、消したメッセージの指紋も消す（この変更の前に消したもの）。
UPDATE messages SET sent_body_sha256 = NULL WHERE deleted_at IS NOT NULL;
-- 指紋があるのは、消していないメッセージだけ（消し忘れ・消していないのに空、のどちらも DB が断る）。
ALTER TABLE messages ADD CONSTRAINT messages_sent_body_sha256_deleted
    CHECK ((deleted_at IS NULL) = (sent_body_sha256 IS NOT NULL));

-- +goose Down

ALTER TABLE messages DROP CONSTRAINT messages_sent_body_sha256_deleted;
-- 消した元の本文はないので、空の本文の指紋で埋める（戻したあと、消したメッセージの送り直しは「違う送信」と断られる）。
UPDATE messages SET sent_body_sha256 = sha256(convert_to('', 'UTF8')) WHERE sent_body_sha256 IS NULL;
ALTER TABLE messages ALTER COLUMN sent_body_sha256 SET NOT NULL;
