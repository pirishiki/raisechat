// いくつもの画面で出す、同じ文。1 か所に置いて、画面ごとに食い違わないようにする。

// サーバーが「ログインしている人が変わっている」と断ったあと、画面を新しい人に切り替えられなかったときの文（C-11）。
// 普通は、この文が見える前に、新しい人の画面に作り直される。
export const USER_CHANGED_MESSAGE =
  'ログインしている人が変わっています。画面が切り替わらないときは、読み込み直してください。'

// ログインが切れていたとき（ほかのタブでログアウトした・札の期限が切れた）の文。
// 普通は、この文が見える前に、ログインの画面に移る。
export const LOGGED_OUT_MESSAGE = 'ログインが切れています。ログインし直してください。'

// サーバーに届かなかったときの文。
export const UNREACHABLE_MESSAGE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'

// 読み込みが失敗した理由。理由の違う失敗を、同じ文にまとめない
// （ログインが切れただけの人に「通信を確かめて」と出すと、直しようのないことを確かめさせてしまう）。
//   network：届かない・サーバーの中の失敗
//   userChanged：ログインしている人が変わっている（C-11）
//   loggedOut：ログインが切れている
export type LoadFailure = 'network' | 'userChanged' | 'loggedOut'

// サーバーの返事の失敗から、理由を決める。code は、http の失敗のときの種類（届かなかったときは undefined）。
export function loadFailureOf(code: string | undefined): LoadFailure {
  if (code === 'user_changed') {
    return 'userChanged'
  }
  if (code === 'unauthenticated') {
    return 'loggedOut'
  }
  return 'network'
}

// 理由に合った文。
export function loadFailureMessage(failure: LoadFailure | undefined): string {
  switch (failure) {
    case 'userChanged':
      return USER_CHANGED_MESSAGE
    case 'loggedOut':
      return LOGGED_OUT_MESSAGE
    default:
      return UNREACHABLE_MESSAGE
  }
}
