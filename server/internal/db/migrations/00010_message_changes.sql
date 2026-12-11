-- メッセージの編集・削除（機能定義書の F-13、要件定義書の Q-93・Q-98）。
--
-- 編集・削除を、ほかの画面に取りこぼさずに届けるため、会話ごとに「変わった回数」の通し番号を持つ。
-- 編集・削除のたびに conversations.last_change を 1 進め、その数を、変わったメッセージの change_seq に入れる。
-- 画面は、覚えた番号より後に変わったメッセージだけを聞く（新しいメッセージの seq と同じ考え方）。

-- +goose Up

ALTER TABLE conversations ADD COLUMN last_change bigint NOT NULL DEFAULT 0 CHECK (last_change >= 0);

-- 一度も変えていなければ 0。編集を始めたときのこの数を「版」として、保存のときに比べる（Q-94）。
ALTER TABLE messages ADD COLUMN change_seq bigint NOT NULL DEFAULT 0 CHECK (change_seq >= 0);

-- 送ったときの本文の指紋（SHA-256。32 バイト）。同じ合言葉の 2 回目の送信は、今の本文ではなく、これと比べる
-- （編集したあとでも、最初の送信と同じかが分かるように。Q-98）。
-- 今ある行は、今の本文から作る（このかたまりより前は、編集できなかったので、今の本文が送ったときの本文）。
-- 消した行は本文が空なので、空の指紋になる（消したメッセージは、2 回目の送信でも送れたことにしないので、使わない）。
ALTER TABLE messages ADD COLUMN sent_body_sha256 bytea;
UPDATE messages SET sent_body_sha256 = sha256(convert_to(body, 'UTF8'));
ALTER TABLE messages ALTER COLUMN sent_body_sha256 SET NOT NULL;
ALTER TABLE messages ADD CONSTRAINT messages_sent_body_sha256_len CHECK (octet_length(sent_body_sha256) = 32);

-- 「この番号より後に変わったもの」を聞くための索引。一度も変えていない行（0）は入れない。
CREATE INDEX messages_change_idx ON messages (conversation_id, change_seq) WHERE change_seq > 0;

-- +goose Down
DROP INDEX messages_change_idx;
ALTER TABLE messages DROP CONSTRAINT messages_sent_body_sha256_len;
ALTER TABLE messages DROP COLUMN sent_body_sha256;
ALTER TABLE messages DROP COLUMN change_seq;
ALTER TABLE conversations DROP COLUMN last_change;
