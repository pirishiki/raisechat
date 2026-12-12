package media

import "testing"

// Q-194：ダウンロードの名前の拡張子を、中身の種類に合わせる。
// 同じ表を、画面のテスト（web/src/api/downloadName.test.ts）にも置いている。
func TestDownloadName(t *testing.T) {
	cases := []struct{ name, ctype, want string }{
		{"a.png", "image/png", "a.png"},
		{"a.PNG", "image/png", "a.PNG"},
		{"a.jpg", "image/png", "a.png"},
		{"photo.jpeg", "image/jpeg", "photo.jpeg"},
		{"photo.JPG", "image/jpeg", "photo.JPG"},
		{"photo.heic", "image/jpeg", "photo.jpg"},
		{"photo", "image/webp", "photo.webp"},
		{".hidden", "image/gif", ".hidden.gif"},
		{"a.", "image/png", "a.png"},
		{"my.trip.mov", "video/mp4", "my.trip.mp4"},
		{"clip.m4v", "video/mp4", "clip.m4v"},
		{"clip.mp4", "video/webm", "clip.webm"},
		{"写真.png", "image/png", "写真.png"},
		{"x.bin", "application/octet-stream", "x.bin"},
	}
	for _, c := range cases {
		if got := DownloadName(c.name, c.ctype); got != c.want {
			t.Errorf("DownloadName(%q, %q) = %q、want %q", c.name, c.ctype, got, c.want)
		}
	}
}
