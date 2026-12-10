-- キック・やめる・オーナーを譲るの合言葉の記録（機能定義書の F-32・A-05・A-02、要件定義書の Q-90）。
--
-- 返事が届かずに押し直したとき、その間に相手が入り直した・譲り返したら、状態だけを見る確かめでは
-- 「まだ済んでいない」に見えて、もう一度キック・やめる・譲るが起きてしまう。
-- 押すごとに画面が作る合言葉を記録して、同じ合言葉の 2 回目は、何も変えない（C-04）。

-- +goose Up
CREATE TABLE member_actions (
    -- 押した人と、その人が作った合言葉。同じ人の同じ合言葉は 1 つだけ。
    user_id      bigint NOT NULL REFERENCES users (id),
    client_key   text   NOT NULL CHECK (client_key ~ '^[A-Za-z0-9_-]{16,64}$'),
    -- 何をしたか。合言葉が同じでも中身が違えば、別の操作として断る（取り違えを黙って通さない）。
    workspace_id bigint NOT NULL REFERENCES workspaces (id),
    action       text   NOT NULL CHECK (action IN ('kick', 'leave', 'transfer')),
    -- 相手（キックされた人・譲られた人。やめるは自分）。
    target_id    bigint NOT NULL REFERENCES users (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, client_key),
    CHECK (action <> 'leave' OR target_id = user_id),
    CHECK (action = 'leave' OR target_id <> user_id)
);

-- +goose Down
DROP TABLE member_actions;
