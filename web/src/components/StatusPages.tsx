import type { ReactNode } from 'react'
import { OnceLink } from './OnceLink.tsx'
import { loadFailureMessage, type LoadFailure } from '../lib/messages.ts'
import { SteadyText } from './SteadyText.tsx'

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
// retrying は、「もう一度試す」で確かめている途中か。途中は、同じボタンのまま名前を「読み込んでいます…」に変え、
// 押せない見た目にする（フォーカスはボタンに残す。2 回押しても 1 回だけ確かめる。S-03・Q-305）。
// 渡さない画面は、今までどおり（押すと、使う側が「読み込んでいます」の画面に替える）。
// notice は、理由の文の下に足す知らせ（ログインしていない人の S-03 だけが渡す）。
export function Unreachable({
  onRetry,
  failure,
  retrying = false,
  notice,
}: {
  onRetry: () => void
  failure?: LoadFailure
  retrying?: boolean
  notice?: ReactNode
}) {
  return (
    <main className="auth-page" data-page="unreachable">
      <h1>RaiseChat</h1>
      <p role="alert" className="alert-box">
        {loadFailureMessage(failure)}
      </p>
      {notice}
      <button
        type="button"
        className="secondary"
        aria-disabled={retrying}
        onClick={() => {
          if (!retrying) {
            onRetry()
          }
        }}
      >
        <SteadyText now={retrying ? '読み込んでいます…' : 'もう一度試す'} all={['もう一度試す', '読み込んでいます…']} />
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
        <OnceLink to="/">最初の画面へ</OnceLink>
      </p>
    </main>
  )
}
