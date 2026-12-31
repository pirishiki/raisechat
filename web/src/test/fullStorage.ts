import { vi } from 'vitest'

// タブの覚え（sessionStorage）がいっぱいに近い、のまね。今の大きさから free 文字だけ増やせる。小さくなる書き込みは、いつも通る。
// 全部の書き込みを止めるまねでは、「片方だけ書けた」形（L-204 の Q-988）が見つからない。
export function fillStorage(free: number): () => void {
  const real = Storage.prototype.setItem
  const store = window.sessionStorage
  const size = () => Array.from({ length: store.length }, (_, i) => store.key(i) as string).reduce((n, k) => n + k.length + (store.getItem(k) ?? '').length, 0)
  const max = size() + free
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    if (this === store && k.includes('drafts')) {
      const old = this.getItem(k)
      const after = size() - (old === null ? 0 : k.length + old.length) + k.length + v.length
      if (after > max && v.length > (old ?? '').length) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
    }
    real.call(this, k, v)
  })
  return () => spy.mockRestore()
}

// 書きかけの覚え（文と添付）が、1 つも書けない。only を渡すと、その片方だけが書けない。
export function breakStorage(only: 'drafts' | 'message-drafts' | 'attachment-drafts' = 'drafts'): () => void {
  const real = Storage.prototype.setItem
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    if (this === window.sessionStorage && k.includes(only)) {
      throw new DOMException('いっぱい', 'QuotaExceededError')
    }
    real.call(this, k, v)
  })
  return () => spy.mockRestore()
}
