-- 消すことになったファイルの名前は、どれも 10 分たってから置き場から消す（要件定義書の L-169・Q-763。DB 設計書の file_deletions）。
--
-- 行が消えたすぐあとに片づけが名前を外すと、送っている途中のファイルや、部品がやり直す前の 1 回目の送信が、
-- そのあとで置き場にできることがある。その時は、行にも待ち行列にも名前がなく、だれも知らないファイルが残り続ける。
-- 送る処理の上限は 30 秒（server/internal/storage の putLimit）なので、10 分あれば、消しに行く時には、あとからできない。
-- 列の既定値にするので、名前を入れる所（トリガー 3 つと、サーバーの入れ直し）がどれでも、待ち忘れない。

-- +goose Up

ALTER TABLE file_deletions ALTER COLUMN locked_until SET DEFAULT (clock_timestamp() + interval '10 minutes');

-- もう待っている名前も、版を入れ替える時に送っている途中かもしれないので、同じだけ待たせる。
UPDATE file_deletions SET locked_until = DEFAULT WHERE locked_until IS NULL;

-- +goose Down

ALTER TABLE file_deletions ALTER COLUMN locked_until DROP DEFAULT;
