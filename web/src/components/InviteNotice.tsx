import { useEffect, useState } from 'react'
import { isAbortError } from '../api/client.ts'
import { fetchInvitePreview } from '../api/invites.ts'
import { nameFromHint } from '../lib/invite.ts'

// 招待リンクから来た人に、登録・ログインの画面の上で出す知らせ（S-01・S-02）。
// action は、この画面ですること（「登録」か「ログイン」）。
//
// ワークスペースの名前は、サーバーに聞く。
//   - 聞いている間：何も出さない（すぐ別の文に変わって、ちらつかないように）
//   - 読めた：「『〇〇』に招待されています。…」
//   - 読めなかった（届かない）：名前なしの文
//   - リンクが使えなくなっていた：何も出さない（登録・ログインはでき、そのあと招待の画面が「使えません」と出す）
type NoticeState = { status: 'loading' } | { status: 'named'; name: string } | { status: 'unnamed' } | { status: 'none' }

export function InviteNotice({
  token,
  action,
  hint,
}: {
  token: string
  action: '登録' | 'ログイン'
  // 移ってきたときの覚え書き（useLocation().state）。
  hint?: unknown
}) {
  const [state, setState] = useState<NoticeState>(() => {
    const name = nameFromHint(hint, token)
    return name === null ? { status: 'loading' } : { status: 'named', name }
  })
  // 名前を、移ってきたときにもらえていたか。もらえていれば、サーバーには聞かない。
  const [hinted] = useState(() => nameFromHint(hint, token) !== null)

  useEffect(() => {
    if (hinted) {
      return
    }
    const controller = new AbortController()
    fetchInvitePreview(token, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok) {
          setState({ status: 'named', name: result.data.workspaceName })
        } else if (result.error.kind === 'http' && result.error.code === 'invite_unusable') {
          setState({ status: 'none' })
        } else {
          setState({ status: 'unnamed' })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setState({ status: 'unnamed' })
      })
    return () => controller.abort()
  }, [token, hinted])

  if (state.status === 'loading' || state.status === 'none') {
    return null
  }
  return (
    <p className="info-box">
      {state.status === 'named' ? `『${state.name}』に招待されています。` : '招待リンクから来ています。'}
      {action}すると、そのまま参加します。
    </p>
  )
}
