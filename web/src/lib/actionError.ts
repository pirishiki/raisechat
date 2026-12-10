import type { ApiError } from '../api/client.ts'
import { LOGGED_OUT_MESSAGE, USER_CHANGED_MESSAGE } from './messages.ts'

// ボタンを押して送った呼び出し（作る・削除する・参加する・抜ける・招待する…）の失敗を、画面に出す文に直す。
// fallback は、サーバーが理由の文を返さなかったときの文。
export function actionErrorMessage(error: ApiError, fallback: string): string {
  if (error.kind === 'network') {
    return '送れませんでした。通信を確かめて、もう一度押してください。'
  }
  if (error.code === 'unauthenticated') {
    // ほかのタブでログアウトしていた。このあと、外側がログインの画面に移す。
    return LOGGED_OUT_MESSAGE
  }
  if (error.code === 'user_changed') {
    // ほかのタブで、別の人がログインしていた（C-11）。サーバーは何もしていない。
    return USER_CHANGED_MESSAGE
  }
  return error.message !== '' ? error.message : fallback
}
