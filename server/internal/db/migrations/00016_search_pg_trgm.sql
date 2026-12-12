-- 日本語の検索の拡張を、pg_bigm から pg_trgm に入れ替える（要件定義書の Q-197・DB 設計書の V-01）。
-- 公開先の DB（Neon）に pg_bigm がないため。
--
-- 00001・00004 は、もう pg_trgm で作る形に書き換えてある。なので、まっさらな DB では、ここは何も変えない
-- （どの文も「あれば」「なければ」つき）。前の形（pg_bigm）が当たっている DB だけが、ここで入れ替わる。
-- 入れ替えたあとの形は、まっさらな DB とまったく同じになる（索引の名前・中身とも）。

-- +goose Up
-- 先に古い索引を消す（索引が pg_bigm の部品を使っているので、残したままでは拡張を消せない）。
DROP INDEX IF EXISTS messages_body_bigm_idx;
-- 手元の DB の入れ物を pg_bigm なしに作り直したあとでも、ここは通る（拡張のファイルがなくても、登録だけを消せる）。
DROP EXTENSION IF EXISTS pg_bigm;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS messages_body_trgm_idx ON messages USING gin (lower(body) gin_trgm_ops);

-- +goose Down
-- 戻しても、何も変えない。00001・00004 が pg_trgm で作るので、この前の形も pg_trgm だから
-- （pg_bigm に戻すことはしない。公開先にも、作り直した手元の入れ物にも、pg_bigm はない）。
SELECT 1;
