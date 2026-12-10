import { useEffect } from 'react'

// 「読めなかった」のまま止まっている画面を、このタブに戻ってきたときに、自分から読み直す。
// 通信が戻ったのに、「もう一度試す」を押すまで、古い失敗を出したままにしない。
// active が true の間だけ動く（読めているときは、何もしない）。
// retry は、呼ぶたびに作り直されないもの（useCallback で作ったもの）を渡す。
export function useRetryOnReturn(active: boolean, retry: () => void): void {
  useEffect(() => {
    if (!active) {
      return
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        retry()
      }
    }
    window.addEventListener('focus', retry)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', retry)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active, retry])
}
