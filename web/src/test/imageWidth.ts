// jsdom は画像を読まないので、naturalWidth（絵の幅）がいつも 0 になる。
// 画像の部品（components/WholeImage.tsx）は「幅が 0 の onLoad」を読めなかったとみなすので、
// ふだんは 100（絵が出ている）と答える。幅が 0 の場面は、テストが、その img に自分で defineProperty して決める。

const saved = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth')

export function installImageWidth(): void {
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 100 })
}

export function removeImageWidth(): void {
  if (saved !== undefined) {
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', saved)
  }
}
