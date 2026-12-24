package message

// 番号の並びの読みと、行をメッセージにする処理だけの確かめ（R5・N9）。

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// 足りない番号があれば、短い並びを返さず失敗にする。0 件なら、DB へ送らない。
func TestReadMessagesMissing(t *testing.T) {
	e := convShapeOpen(t)
	ctx := context.Background()
	w := dsWorld(t, e, false)
	id := w.put(w.owner, 0, "ある")
	tx, err := w.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	for _, ids := range [][]int64{{convViewerNoID}, {id, convViewerNoID}, {convViewerNoID, id}} {
		if list, err := readMessages(ctx, tx, w.owner, ids); err == nil || list != nil || !strings.Contains(err.Error(), "件のはずが") {
			t.Errorf("%v：%v %v", ids, list, err)
		}
	}
	if list, err := readMessages(ctx, nil, w.owner, nil); err != nil || list != nil {
		t.Errorf("0 件：%v %v", list, err)
	}
}

// 付ける情報の配列の長さがそろわない行は、どの列が足りなくても失敗にする（ずれた中身を返さない）。
func TestDetailRowUneven(t *testing.T) {
	full := func() *detailRow {
		return &detailRow{
			reEmojis: []string{"👍"}, reCounts: []int64{1}, reMines: []bool{true}, reUserIDs: []int64{1}, reNames: []string{"n"},
			meUserIDs: []int64{1}, meLogins: []string{"l"}, meNames: []string{"n"}, meActives: []bool{true},
			attIDs: []int64{1}, attKinds: []string{"image"}, attTypes: []string{"image/png"}, attSizes: []int64{1}, attNames: []string{"p"},
			attWidths: []*int{nil}, attHeights: []*int{nil},
		}
	}
	if _, err := full().message(); err != nil {
		t.Fatalf("そろっているのに失敗：%v", err)
	}
	for name, cut := range map[string]func(r *detailRow){
		"reEmojis": func(r *detailRow) { r.reEmojis = nil }, "reCounts": func(r *detailRow) { r.reCounts = nil }, "reMines": func(r *detailRow) { r.reMines = nil },
		"reUserIDs": func(r *detailRow) { r.reUserIDs = nil }, "reNames": func(r *detailRow) { r.reNames = nil },
		"meUserIDs": func(r *detailRow) { r.meUserIDs = nil }, "meLogins": func(r *detailRow) { r.meLogins = nil }, "meNames": func(r *detailRow) { r.meNames = nil },
		"meActives": func(r *detailRow) { r.meActives = nil },
		"attIDs":    func(r *detailRow) { r.attIDs = nil }, "attKinds": func(r *detailRow) { r.attKinds = nil }, "attTypes": func(r *detailRow) { r.attTypes = nil },
		"attSizes": func(r *detailRow) { r.attSizes = nil }, "attNames": func(r *detailRow) { r.attNames = nil }, "attWidths": func(r *detailRow) { r.attWidths = nil },
		"attHeights": func(r *detailRow) { r.attHeights = nil },
	} {
		r := full()
		cut(r)
		if m, err := r.message(); err == nil || m.Reactions != nil {
			t.Errorf("%s が足りないのに通った：%+v", name, m)
		}
	}
}
