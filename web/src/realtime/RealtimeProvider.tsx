import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { startRealtime, type RealtimeStatus } from './connection.ts'
import { RealtimeContext, useRealtime, type RealtimeContextValue, type RealtimeListener } from './context.ts'

// つなぎっぱなしの線を 1 本張り、中の画面に、線の状態と知らせを配る（機能定義書の「2.1 すぐ届く仕組み」）。
// 呼ぶ側は、key に人の番号を渡す。別の人の画面に切り替わったら、前の人の線を閉じて、新しい人の線を張り直す。
export function RealtimeProvider({ userId, children }: { userId: number; children: ReactNode }) {
  const [status, setStatus] = useState<RealtimeStatus>('connecting')
  // 知らせを受け取りたい部品の集まり。増えても減っても、画面を描き直す必要はないので、状態にしない。
  const listenersRef = useRef(new Set<RealtimeListener>())

  useEffect(() => {
    const stop = startRealtime(userId, {
      onStatus: setStatus,
      onEvent: (event) => {
        // 配っている途中で、受け取るのをやめる部品があってもよいように、写しを回す。
        for (const listener of [...listenersRef.current]) {
          listener(event)
        }
      },
    })
    return stop
  }, [userId])

  const subscribe = useCallback((listener: RealtimeListener) => {
    const listeners = listenersRef.current
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])

  const value = useMemo<RealtimeContextValue>(() => ({ status, subscribe }), [status, subscribe])
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>
}

// 線が切れている間、画面の上に出す帯（C-06）。つながったら消える。
// 帯が出ている間も、出ているメッセージは読め、送信もできる（送信は、線とは別の呼び出し）。
export function ConnectionBanner() {
  const { status } = useRealtime()
  if (status !== 'reconnecting') {
    return null
  }
  return (
    <p role="status" className="connection-banner">
      接続が切れています。つなぎ直しています…
    </p>
  )
}
