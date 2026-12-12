-- 日本語の部分一致の検索を速くする拡張（DB 設計書の V-01・機能定義書の F-19）。
-- 表は、機能を作るかたまりごとに、次の番号のファイルで足していく。
--
-- はじめは pg_bigm を入れていたが、公開先の DB（Neon）にないので、pg_trgm に替えた（要件定義書の Q-197）。
-- このファイルを書き換えたのは、まっさらな DB（公開先など）で pg_bigm を入れようとして起動が止まらないようにするため。
-- 前の形（pg_bigm）がもう当たっている DB は、00016 で pg_trgm に入れ替える。

-- +goose Up
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- +goose Down
DROP EXTENSION IF EXISTS pg_trgm;
