import { Link } from 'react-router'
import { loadFailureMessage, type LoadFailure } from '../lib/messages.ts'

// 画面の中身の代わりに出す、短い知らせの画面。
// data-page は、どの知らせの画面かの印。URL が変わらないまま、ページごとこの画面に替わることがあるので、
// テストのフォーカスの見張り（test/focusWatch.ts）が、ページが変わったことを、これで見分ける。

// サーバーに聞いている間の表示。
export function Loading() {
  return (
    <main className="auth-page" data-page="loading">
      <h1>RaiseChat</h1>
      <p role="status" className="sub">
        読み込んでいます…
      </p>
    </main>
  )
}

// サーバーに聞けなかったときの表示。
// 聞けなかっただけなので、「ログインしていない」「見つからない」「0 個」のどれとも決めつけず、もう一度試せるようにする。
// failure は、読めなかった理由。人が変わっている（C-11）・ログインが切れているときは、通信のせいにしない文を出す。
export function Unreachable({ onRetry, failure }: { onRetry: () => void; failure?: LoadFailure }) {
  return (
    <main className="auth-page" data-page="unreachable">
      <h1>RaiseChat</h1>
      <p role="alert" className="alert-box">
        {loadFailureMessage(failure)}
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
    <main className="auth-page" data-page="not-found">
      <h1>RaiseChat</h1>
      <p>見つかりません。</p>
      <p>
        <Link to="/">最初の画面へ</Link>
      </p>
    </main>
  )
}
