# RaiseChat の手元の DB。PostgreSQL の公式イメージに、テスト用の DB を作る SQL を足したもの。
# 日本語の検索の拡張 pg_trgm は、公式イメージに最初から入っている（要件定義書の Q-197。前は pg_bigm をここで組み立てていた）。
FROM postgres:18

# 最初に 1 回だけ動く SQL（テスト用の DB を作る）
COPY init/ /docker-entrypoint-initdb.d/
