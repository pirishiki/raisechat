package bench

import (
	"strings"
	"testing"
)

// パスワードの記号をそのまま書いて、一部が場所や DB の名前として読まれる形でも、断る文に出さない（要件定義書の L-175）。
func TestGuardKeepsSecretsOut(t *testing.T) {
	const redisURL = "redis://127.0.0.1:" + BenchRedisPort + "/0"
	for name, err := range map[string]error{
		"名前（/ をそのまま）": CheckName("postgres://u:12/QQQ@127.0.0.1:5435/x_bench"),
		"場所（@ をそのまま）": CheckContainers("postgres://u:p@QQQ:5435/x_bench@127.0.0.1", redisURL),
		"場所（@ が 2 つ）": CheckContainers("postgres://u:p@QQQ@127.0.0.1:5435/x_bench", redisURL),
	} {
		if err == nil || !strings.Contains(err.Error(), "読めません") || strings.Contains(strings.ToUpper(err.Error()), "QQQ") {
			t.Errorf("%s：失敗 = %v、ほしいのは、中身を出さない断り", name, err)
		}
	}
}
