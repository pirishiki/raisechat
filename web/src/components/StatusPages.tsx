import { Link } from 'react-router'
import { USER_CHANGED_MESSAGE } from '../lib/messages.ts'

// 画面の中身の代わりに出す、短い知らせの画面。

// サーバーに聞いている間の表示。
export function Loading() {
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p role="status" className="sub">
        読みこんでいます…
      </p>
    </main>
  )
}

// サーバーに聞けなかったときの表示。
// 聞けなかっただけなので、「ログインしていない」「見つからない」「0 個」のどれとも決めつけず、もう一度試せるようにする。
// userChanged は、サーバーが「ログインしている人が変わっている」と断ったとき（C-11）。通信のせいにしない文を出す。
export function Unreachable({ onRetry, userChanged = false }: { onRetry: () => void; userChanged?: boolean }) {
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p role="alert" className="alert-box">
        {userChanged ? USER_CHANGED_MESSAGE : 'サーバーに届きません。通信を確かめて、もう一度試してください。'}
      </p>
      <button type="button" className="secondary" onClick={onRetry}>
        もう一度試す
      </button>
    </main>
  )
}

// ない場所・開けない場所（C-02）。あるかどうかは教えない。
export function NotFound() {
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p>見つかりません。</p>
      <p>
        <Link to="/">最初の画面へ</Link>
      </p>
    </main>
  )
}
