import { Component, type ErrorInfo, type ReactNode } from 'react'

type Props = { children: ReactNode }
type State = { failed: boolean }

// 画面のプログラムが思わぬところで失敗したときの受け止め役。
// これがないと、どこか 1 か所の失敗で画面全体が真っ白になり、何が起きたのかも、どうすればよいかも分からない。
// 受け止める仕組みは、React では関数の形の部品では書けないので、ここだけクラスの形で書く。
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false }

  static getDerivedStateFromError(): State {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 調べるときのために、ブラウザの記録に残す。
    console.error('画面の表示に失敗しました', error, info.componentStack)
  }

  render() {
    if (!this.state.failed) {
      return this.props.children
    }
    return (
      <main className="auth-page">
        <h1>RaiseChat</h1>
        <p role="alert" className="alert-box">
          画面の表示に失敗しました。最初の画面から開き直してください。
        </p>
        {/* 同じ場所を読み込み直すと、同じ失敗を繰り返すことがある（URL が原因のとき）ので、最初の画面へ移す。 */}
        <a href="/">最初の画面を開く</a>
      </main>
    )
  }
}
