package db

// LikeContainsSQL は、「本文（target）に、探す言葉（word）がそのまま入っているか」を確かめる SQL の式を作る
// （DB 設計書の「検索」。機能定義書の F-19）。
// 探す言葉は小文字に直し、\ % _ をただの文字にして、前後に % を付ける。
// 逃がす順番が大事：先に \ を \\ にしてから % と _ を逃がす（逆にすると、足した \ をもう一度逃がしてしまう）。
// 逃がしの文字（ESCAPE '\'）をはっきり書き、ほかの条件（AND など）と並べてもくずれないよう全体を括弧で包む。
//
// target には、索引（messages_body_trgm_idx）と同じ形の `lower(m.body)` を渡す（形が違うと索引が使われない）。
// target と word には、SQL の穴（$1 など）か列の名前だけを渡す。入力した言葉そのものを渡さない（SQL として読まれてしまう）。
// 言葉は、穴に入れて別に送る。
//
// 検索（message の Search）と DB のテストが、この 1 つを使う（同じ決まりを 2 か所に書いて、ずれないようにするため）。
func LikeContainsSQL(target, word string) string {
	return `(` + target + ` LIKE '%' || replace(replace(replace(lower(` + word + `), '\', '\\'), '%', '\%'), '_', '\_') || '%' ESCAPE '\')`
}
