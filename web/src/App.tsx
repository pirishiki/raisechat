import { useEffect, useState } from 'react'
import { fetchHealth, isAbortError, type Health } from './api/health.ts'

// 画面に出す状態。checking は、まだ答えが返っていないとき。
type Status = 'checking' | Health

const messages: Record<Status, string> = {
  checking: 'サーバーを確かめています…',
  ok: 'サーバーと DB は動いています。',
  db_down: 'サーバーは動いていますが、DB につながりません。DB が起動しているか確かめてください。',
  unreachable: 'サーバーに届きません。サーバーが起動しているか確かめてください。',
}

// 土台のかたまりの画面。サーバーとつながっているかだけを出す。
// 登録・ログインのかたまりで、本物の画面に置きかえる。
function App() {
  const [status, setStatus] = useState<Status>('checking')

  useEffect(() => {
    // 画面が消えたあとに答えが返ってきても、状態を書きかえないようにする。
    const controller = new AbortController()
    fetchHealth(controller.signal)
      .then((health) => {
        // 答えが返ったあとで画面が消えていたら、書きかえない。
        if (controller.signal.aborted) {
          return
        }
        setStatus(health)
      })
      .catch((err: unknown) => {
        // 自分でやめた呼び出しは、何もしない。それ以外は「届かない」として出す。
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setStatus('unreachable')
      })
    return () => controller.abort()
  }, [])

  const isError = status === 'db_down' || status === 'unreachable'

  return (
    <main className="startup">
      <h1>RaiseChat</h1>
      <p className="sub">土台ができました。ここに、これから画面を足していきます。</p>
      <p role={isError ? 'alert' : 'status'} className={isError ? 'error' : undefined}>
        {messages[status]}
      </p>
    </main>
  )
}

export default App
