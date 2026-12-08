-- 日本語の部分一致の検索を速くする拡張（DB 設計書の V-01・機能定義書の F-19）。
-- 表は、機能を作るかたまりごとに、次の番号のファイルで足していく。

-- +goose Up
CREATE EXTENSION IF NOT EXISTS pg_bigm;

-- +goose Down
DROP EXTENSION IF EXISTS pg_bigm;
