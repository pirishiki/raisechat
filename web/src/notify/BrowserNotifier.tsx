// 本人宛てのメンション・DM が届いたら、ブラウザの通知を出す（F-42「ブラウザの通知」）。画面には何も出さない。
//
// 出すのは、線で `notify` の知らせが届いたときだけ。だから、画面を開く前のもの・線が切れていた間のものは出ない
// （開いたときに古い分をまとめて出さない。F-42「出さないとき」）。
// RealtimeProvider の中に置く。人が変わる（ログアウト・別の人でログインし直す）と作り直され、
// このタブが出した前の人の通知も閉じる。
import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { forgetPresses } from '../lib/repeatPress.ts'
import { useRealtime } from '../realtime/context.ts'
import { readNotifyState, showNotifyOnce } from './browserNotify.ts'
import { anyTabWatched } from './tabWatch.ts'

export function BrowserNotifier({ userId }: { userId: number }) {
  const { subscribe } = useRealtime()
  const navigate = useNavigate()
  // navigate は、場所が変わるたびに作り直されることがある。そのたびに下を作り直すと、出した通知まで閉じてしまうので、
  // 最新のものを箱に入れて使う。
  const navigateRef = useRef(navigate)
  useEffect(() => {
    navigateRef.current = navigate
  })

  useEffect(() => {
    let stopped = false
    // このタブが出した通知（人が変わったら閉じる）。
    const shown = new Set<Notification>()

    // 出してよいか：この人がオンにしていて、このアプリのどのタブも見られていないとき。
    const shouldShow = () => !stopped && readNotifyState(userId) === 'on' && !anyTabWatched()

    const unsubscribe = subscribe((event) => {
      if (event.type !== 'notify' || !shouldShow()) {
        return
      }
      const { workspaceId, conversationId, notify } = event
      void showNotifyOnce(userId, notify, shouldShow).then((n) => {
        if (n === null) {
          return
        }
        if (stopped) {
          // 出している間に人が変わった。前の人の通知は残さない。
          n.close()
          return
        }
        shown.add(n)
        n.onclose = () => shown.delete(n)
        // 押したら、このタブを前に出して、その会話を開く（返信なら、スレッドも開く）。
        // 外を押して閉じる処理ではない：ブラウザの通知（OS の知らせ）を押したときの処理
        n.onclick = (e) => {
          e.preventDefault()
          n.close()
          if (stopped) {
            return
          }
          window.focus()
          forgetPresses() // 人が移る操作なので、前の画面で押したものの「続けて押した 2 回目」とは見ない（L-189 の K9）
          const base = `/w/${workspaceId}/c/${conversationId}`
          navigateRef.current(notify.parentId !== null ? `${base}?thread=${notify.parentId}` : base)
        }
      })
    })

    return () => {
      stopped = true
      unsubscribe()
      for (const n of shown) {
        n.close()
      }
      shown.clear()
    }
  }, [subscribe, userId])

  return null
}
