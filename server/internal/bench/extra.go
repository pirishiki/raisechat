package bench

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/invite"
)

// extraPeople は、S3 の書く操作（キック・やめる・譲る・参加など）で使い捨てにする人を n 人作る。
// 人と札は種まきと同じく SQL で直に入れる。ワークスペースに入れるなら joinWS に番号を渡す（入れないなら 0）。
// 入れるときは、製品の部品（招待リンク → 参加）を通す。
func extraPeople(ctx context.Context, pool *pgxpool.Pool, n int, joinWS, ownerID int64) ([]SeededPerson, error) {
	if n <= 0 {
		return nil, nil
	}
	plan := SeedPlan{People: n}
	head, err := randomHead()
	if err != nil {
		return nil, err
	}
	hash, err := passwordHash(Password)
	if err != nil {
		return nil, err
	}
	people, err := insertPeople(ctx, pool, plan.People, head, hash)
	if err != nil {
		return nil, err
	}
	if joinWS != 0 {
		svc := invite.NewService(pool)
		inv, err := svc.CreateAfter(ctx, ownerID, joinWS, key(head, "xinv", 0), another)
		if err != nil {
			return nil, fmt.Errorf("招待リンクを作れません: %w", err)
		}
		for _, p := range people {
			if _, err := svc.Join(ctx, p.ID, inv.Invite.Token); err != nil {
				return nil, fmt.Errorf("参加できません: %w", err)
			}
		}
		// 使い終わった招待リンクは無効にする（使えるリンクは 1 つのワークスペースに 10 個まで。ほかの用意で足りなくならないように）。
		if err := svc.Revoke(ctx, ownerID, joinWS, inv.Invite.ID); err != nil {
			return nil, fmt.Errorf("招待リンクを無効にできません: %w", err)
		}
	}
	return people, nil
}

// smallPNG は、アップロードに使う小さい PNG（縦横 64・色つき）。
func smallPNG(seed int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for y := range 64 {
		for x := range 64 {
			img.Set(x, y, color.RGBA{uint8(x * 4), uint8(y * 4), uint8(seed), 255})
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}
