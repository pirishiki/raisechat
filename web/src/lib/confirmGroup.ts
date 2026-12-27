import { createContext, useContext } from 'react'

// 同じ画面の確かめ（ConfirmBox）どうしの合図（L-105。決まりの本体は、機能定義書 U-05 の「もう 1 つ作りますか？」）。
//
// 「もう 1 つ作りますか？」は、返事が届いた時に開く。人がほかの確かめを開いた・元に戻せない操作を送っている、
// の最中に開くと、確かめが 2 つ並んだり、送った操作の結果が隠れたりする。それを防ぐために、ほかの確かめの様子を知る。
// この入れ物を置いた画面（ワークスペースを作る・ワークスペースの設定）だけで効く。置いていない画面の確かめは、今までどおり。

export type ConfirmEntry = {
  // 返事を待っているか（送っている途中のものは、閉じない）。
  isBusy: () => boolean
  // フォーカスを動かさずに閉じる。
  close: () => void
}

export class ConfirmGroup {
  private readonly entries = new Set<ConfirmEntry>()
  private readonly watchers = new Set<() => void>()

  // ほかの確かめが開いた。閉じたら、返した関数を呼ぶ。
  join(entry: ConfirmEntry): () => void {
    this.entries.add(entry)
    for (const watcher of this.watchers) {
      watcher()
    }
    return () => {
      this.entries.delete(entry)
    }
  }

  // ほかの確かめが開いた時に呼んでもらう。
  watch(watcher: () => void): () => void {
    this.watchers.add(watcher)
    return () => {
      this.watchers.delete(watcher)
    }
  }

  anyOpen(): boolean {
    return this.entries.size > 0
  }

  // まだ送っていないものだけを閉じる。
  closeIdle(): void {
    for (const entry of [...this.entries]) {
      if (!entry.isBusy()) {
        entry.close()
      }
    }
  }
}

export const ConfirmGroupContext = createContext<ConfirmGroup | null>(null)

export function useConfirmGroup(): ConfirmGroup | null {
  return useContext(ConfirmGroupContext)
}
