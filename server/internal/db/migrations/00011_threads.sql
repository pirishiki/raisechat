-- スレッド（機能定義書の F-14、DB 設計書の messages「親の決まり」「返信の数」、要件定義書の Q-113・Q-115）。
--
-- 1. 「返信への返信は作れない」（親は本流のメッセージだけ）を、DB の決まりで守る（Q-115）。
--    CHECK は、ほかの行（親）を見られないので、外部キーで守る：
--      - is_root        … 本流か（parent_id が空なら true、返信なら false）
--      - parent_is_root … 返信なら true、本流なら空（NULL）
--    返信の行の (conversation_id, parent_id, parent_is_root) = (会話, 親, true) が、
--    親の行の (conversation_id, id, is_root) を指す。親が返信なら is_root が false なので、指す先がなく、入らない。
--    本流の行は parent_id と parent_is_root が空なので、外部キーは当てはまらない（MATCH SIMPLE：空が 1 つでもあれば見ない）。
--    どちらの列も DB が parent_id から自動で入れる（書き込めない）。parent_id は書き換えないので、本流が返信に変わることもない。
-- 2. 返信を親ごとに、通し番号の順で読む・数えるための索引（Q-113：数は親の行に書かず、読むたびに数える）。
-- 3. 本文の版（body_change_seq）。返信が入る・消えると、親の change_seq が進む（Q-114）。編集の「版が違えば断る」（Q-94）を
--    change_seq で比べたままだと、親を編集している人が、本文を誰も直していないのに「ほかの画面で、この文に直されています」と
--    断られる。本文を直したときだけ進むこの列と比べる（Q-123）。今ある行は、編集したことがあれば、そのときの change_seq
--    （かたまり 7 では、change_seq が進むのは編集と削除だけで、消した行は編集できないため、編集した行の change_seq は最後の編集の数）。

-- +goose Up

ALTER TABLE messages ADD COLUMN is_root boolean GENERATED ALWAYS AS (parent_id IS NULL) STORED;
ALTER TABLE messages ADD COLUMN parent_is_root boolean GENERATED ALWAYS AS (CASE WHEN parent_id IS NULL THEN NULL ELSE true END) STORED;

-- 外部キーの指す先に要る、重なり禁止（id は主キーなので、組にしても重ならない）。
ALTER TABLE messages ADD CONSTRAINT messages_conversation_id_id_is_root_key UNIQUE (conversation_id, id, is_root);

-- 新しい決まりで、今までの「同じ会話のメッセージだけ」の決まりも守れる（会話の番号も組に入っている）ので、前の外部キーは外す。
-- 外部キーの名前は、00004 で名前を付けずに作ったので、PostgreSQL が決めた名前（messages_conversation_id_parent_id_fkey）。
ALTER TABLE messages DROP CONSTRAINT messages_conversation_id_parent_id_fkey;
ALTER TABLE messages ADD CONSTRAINT messages_parent_is_root_fkey
    FOREIGN KEY (conversation_id, parent_id, parent_is_root)
    REFERENCES messages (conversation_id, id, is_root) ON DELETE CASCADE;

-- 返信を親ごとに読む・数える（返信の行だけ）。
CREATE INDEX messages_thread_idx ON messages (parent_id, seq) WHERE parent_id IS NOT NULL;

ALTER TABLE messages ADD COLUMN body_change_seq bigint NOT NULL DEFAULT 0 CHECK (body_change_seq >= 0);
UPDATE messages SET body_change_seq = change_seq WHERE edited_at IS NOT NULL;

-- +goose Down
ALTER TABLE messages DROP COLUMN body_change_seq;
DROP INDEX messages_thread_idx;
ALTER TABLE messages DROP CONSTRAINT messages_parent_is_root_fkey;
ALTER TABLE messages ADD CONSTRAINT messages_conversation_id_parent_id_fkey
    FOREIGN KEY (conversation_id, parent_id) REFERENCES messages (conversation_id, id) ON DELETE CASCADE;
ALTER TABLE messages DROP CONSTRAINT messages_conversation_id_id_is_root_key;
ALTER TABLE messages DROP COLUMN parent_is_root;
ALTER TABLE messages DROP COLUMN is_root;
