import { expect, it } from 'vitest'
import { downloadName } from './attachments.ts'

// Q-194：ダウンロードの名前の拡張子を、中身の種類に合わせる。
// サーバーのテスト（server/internal/media/download_test.go）と同じ表。
it.each([
  ['a.png', 'image/png', 'a.png'],
  ['a.PNG', 'image/png', 'a.PNG'],
  ['a.jpg', 'image/png', 'a.png'],
  ['photo.jpeg', 'image/jpeg', 'photo.jpeg'],
  ['photo.JPG', 'image/jpeg', 'photo.JPG'],
  ['photo.heic', 'image/jpeg', 'photo.jpg'],
  ['photo', 'image/webp', 'photo.webp'],
  ['.hidden', 'image/gif', '.hidden.gif'],
  ['a.', 'image/png', 'a.png'],
  ['my.trip.mov', 'video/mp4', 'my.trip.mp4'],
  ['clip.m4v', 'video/mp4', 'clip.m4v'],
  ['clip.mp4', 'video/webm', 'clip.webm'],
  ['写真.png', 'image/png', '写真.png'],
  ['x.bin', 'application/octet-stream', 'x.bin'],
])('downloadName(%s, %s) は %s', (name, ctype, want) => {
  expect(downloadName(name, ctype)).toBe(want)
})
