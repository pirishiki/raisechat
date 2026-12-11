-- DM を自分で始めたか（機能定義書の F-12「相手の一覧に出るとき」、要件定義書の Q-127）。
--
-- DM は、最初のメッセージが入ったときに、相手の一覧に出る。それまで（開いただけの空の DM）は、
-- 始めた人の一覧にだけ出す。そのために、入っている行ごとに「自分で始めたか」を持つ。
-- チャンネルの行では使わない（いつも false）。

-- +goose Up
ALTER TABLE conversation_members ADD COLUMN opened_dm boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE conversation_members DROP COLUMN opened_dm;
