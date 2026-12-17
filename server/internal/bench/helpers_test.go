package bench

// 速さの測り方（DB 設計書 7.7）のテストが共通で使う手伝い。
//
// テストの決まり（要件定義書 Q-276・testwait/timing_rules_test.go）：
//   - 時間で待たない（Sleep・After・Timer・WithTimeout などを使わない）。
//   - 時刻は「ゼロ時点からの ns」を引数で渡して作る（time.Time の Add・Sub・Unix 系のメソッドは使わない）。
//   - 長さの変換（time.Duration(…)）も使わない。長さは下の単位の定数のかけ算だけで作る。

import (
	"context"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 長さの単位。time.Duration(…) の変換を避けるため、定数のかけ算だけで長さを作る。
const (
	ms  = time.Millisecond
	sec = time.Second
)

// at は、ゼロ時点から ns ナノ秒後の時刻を作る（Add を使わない）。
func at(ns int64) time.Time { return time.Unix(0, ns) }

// 期待した返事（ここでは 200 と 201）。
const (
	okStatus      = 200
	createdStatus = 201
)

// fieldOf は、構造体の項目を名前の候補から探す。見つからないときは、あった項目の名前を出して止める
// （設計書 7.7 に SeedPlan の項目名が書かれていないため、候補の名前で探す）。
func fieldOf(t *testing.T, v reflect.Value, names ...string) reflect.Value {
	t.Helper()
	for v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface {
		v = v.Elem()
	}
	if v.Kind() != reflect.Struct {
		t.Fatalf("構造体ではありません: %v", v.Type())
	}
	for _, n := range names {
		if f := v.FieldByName(n); f.IsValid() {
			return f
		}
	}
	var have []string
	for i := 0; i < v.NumField(); i++ {
		have = append(have, v.Type().Field(i).Name)
	}
	t.Fatalf("%v に項目 %v がありません（ある項目: %s）。設計書に項目名がないので、名前を合わせてください", v.Type(), names, strings.Join(have, ", "))
	return reflect.Value{}
}

// countOf は、数（整数）か並び（スライス・マップ）の「個数」を返す。
func countOf(t *testing.T, v reflect.Value) int {
	t.Helper()
	switch v.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return int(v.Int())
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return int(v.Uint())
	case reflect.Slice, reflect.Map, reflect.Array:
		return v.Len()
	}
	t.Fatalf("数でも並びでもありません: %v", v.Type())
	return 0
}

// cancelledContext は、取り消せる ctx を返す（見切りつき。待ちには使わない）。
func cancelledContext(t *testing.T) (context.Context, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(testwait.Context(t))
	t.Cleanup(cancel)
	return ctx, cancel
}
