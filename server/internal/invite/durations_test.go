package invite_test

import (
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/invite"
)

// 招待の期限（7 日）を、数として確かめる（要件定義書の Q-274。ほかのテストは進められる時計で境目を見るので、
// 長さそのものが黙って変わっても落ちない）。
func TestInviteDurations(t *testing.T) {
	if invite.TTL != 7*24*time.Hour {
		t.Errorf("招待の期限 = %v、ほしいのは 7 日", invite.TTL)
	}
}
