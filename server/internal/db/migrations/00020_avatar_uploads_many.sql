-- 保存前のアバターを、1 人がいくつも持てるようにする（要件定義書の L-163・Q-908。DB 設計書の avatar_uploads）。
--
-- 今までは「使える行（ready）は 1 人 1 つ」だったので、次のアップロードが、前の画像を消していた。
-- どちらが先に選んだものかをサーバーが当てることになり、遅れて着いた古いアップロードが、あとから選んだ画像を消していた。
-- これからは、アップロードはほかの行に触らない。消すのは、画面が手放した時・保存した時・24 時間の片づけの 3 つだけ。

-- +goose Up

DROP INDEX avatar_uploads_one_ready;

-- +goose Down

-- 先に表への書きこみを止める：サーバーが動いたまま戻すと、減らす文と索引を作る文の間に新しい行が入り、索引を作れない。
-- 保存は、行に鍵（FOR UPDATE）をかけてから消す。それも待たせる強さ（EXCLUSIVE）にする：弱いと、途中の保存と互いに待ち合って
-- 止まる（deadlock）。読むだけの文（見本）は待たない。
LOCK TABLE avatar_uploads IN EXCLUSIVE MODE;
-- 1 人 1 つに減らす：番号のいちばん大きい（あとから選んだ）使える行だけを残す。消した行の名前は、トリガーが消す待ち行列に入れる。
DELETE FROM avatar_uploads old
 WHERE old.ready
   AND EXISTS (SELECT 1 FROM avatar_uploads newer
                WHERE newer.user_id = old.user_id AND newer.ready AND newer.id > old.id);
CREATE UNIQUE INDEX avatar_uploads_one_ready ON avatar_uploads (user_id) WHERE ready;
