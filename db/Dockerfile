# RaiseChat の DB。PostgreSQL に、日本語の部分一致を速くする拡張 pg_bigm を足したもの。
# pg_bigm は PostgreSQL の公式イメージに入っていないので、ここで組み立てる。
FROM postgres:18

# AWS の RDS（PostgreSQL 18 の新しい版）に入っているものと同じ版にそろえる（2026-12-09 に AWS の資料で確かめた）
ARG PG_BIGM_VERSION=1.2-20250903
# 上の版の配布ファイルの指紋（2026-12-08 に取った）。版を上げるときは、これも取り直す
ARG PG_BIGM_SHA256=4d4fb48161e3f9e99207851299379c83b3e5d1d3c1a07c35f6a3153d577b3142

RUN apt-get update \
 # libicu-dev は、PostgreSQL の部品（pg_locale.h）が読みこむ文字の扱いの部品。ないと組み立てが止まる
 && apt-get install -y --no-install-recommends build-essential postgresql-server-dev-18 libicu-dev curl ca-certificates \
 && curl -fsSL "https://github.com/pgbigm/pg_bigm/archive/refs/tags/v${PG_BIGM_VERSION}.tar.gz" -o /tmp/pg_bigm.tar.gz \
 # 落としたファイルが、確かめた日のものと同じかを指紋（sha256）で比べる。ちがえば組み立てを止める
 && echo "${PG_BIGM_SHA256}  /tmp/pg_bigm.tar.gz" | sha256sum -c - \
 && mkdir /tmp/pg_bigm \
 && tar -xzf /tmp/pg_bigm.tar.gz -C /tmp/pg_bigm --strip-components=1 \
 && make -C /tmp/pg_bigm USE_PGXS=1 \
 && make -C /tmp/pg_bigm USE_PGXS=1 install \
 # 組み立てに使った道具は、できあがりを小さくするために消す
 && apt-get purge -y build-essential postgresql-server-dev-18 libicu-dev curl \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* /tmp/pg_bigm /tmp/pg_bigm.tar.gz

# 最初に 1 回だけ動く SQL（テスト用の DB を作る）
COPY init/ /docker-entrypoint-initdb.d/
