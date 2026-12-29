package storage

import (
	"context"
	"io"
	"testing"
	"testing/synctest"
	"time"

	"github.com/minio/minio-go/v7"
)

// justObject は、ちょうど上限の時刻に返る置き場のまね（synctest の中の時計で動く）。
type justObject struct{ place string }

func (j *justObject) Stat() (minio.ObjectInfo, error) {
	if j.place == "S1" {
		time.Sleep(readWait)
	}
	return minio.ObjectInfo{Size: 8}, nil
}
func (j *justObject) Read(p []byte) (int, error) {
	if j.place == "S2" {
		time.Sleep(readWait)
	}
	return copy(p, "data"), nil
}
func (*justObject) Seek(int64, int) (int64, error) { return 0, nil }
func (*justObject) Close() error                   { return nil }

// 返事と上限がちょうど同時に来た時、開けたことにしたあとで、札が切れない（切れるなら、開く時に失敗にする）。
// 時計が切れてから札が切れるまでのすき間を通ると、200 と言ったあとに空で切れるか、記録のない 500 になる。
func TestReadJustInTime(t *testing.T) {
	for _, place := range []string{"S1", "S2"} {
		t.Run("ちょうど同時/E9/"+place, func(t *testing.T) {
			for range 200 {
				synctest.Test(t, func(t *testing.T) {
					o, err := openWaited(t.Context(), readWait, func(context.Context) (rawObject, error) {
						return &justObject{place: place}, nil
					})
					if err != nil {
						if place != "S1" || !isLate(err) {
							t.Fatal(err)
						}
						return
					}
					defer func() { _ = o.Close() }()
					w := o.(*waitedObject)
					if place == "S2" {
						if n, err := o.Read(make([]byte, 8)); n != 4 || err != nil {
							t.Fatal("届いた分を渡していない", n, err)
						}
					}
					before := w.late()
					synctest.Wait() // 時計の流れが、残っていれば動き終わる
					if after := w.late(); before == nil && after != nil {
						t.Fatal("終わったと言ったあとに、札が切れた")
					}
					if _, err := o.Seek(0, io.SeekStart); (err != nil) != (before != nil) {
						t.Fatal(before, err)
					}
				})
			}
		})
	}
}
