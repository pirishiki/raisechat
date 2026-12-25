import type { ComponentProps } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { isPlainLeftClick, useOncePerPlace } from '../lib/useOncePerPlace.ts'

// swap：履歴に足さず、今の場所を置き換える（「ログイン」と「新規登録」の行き来だけ。入ったあとに使えない画面を履歴に残さない。Q-675）。
type Props = Omit<ComponentProps<typeof Link>, 'to' | 'onClick' | 'replace'> & { to: string; swap?: boolean }

// ほかの場所へ進むふつうのリンク（「最初の画面へ」「ログイン」「〇〇へ移る」など）。履歴に 1 つ足す（今と同じ場所なら置き換える）。
// 続けて 2 回押しても、移るのは 1 回だけ（U-01・Q-305・Q-316。2 回押しの見張りは共通の部品 useOncePerPlace）。
// リンクの形のまま（新しいタブで開く・リンクを写す、もできる）。新しいタブで開く押し方は、この画面が移らないので数えない。
export function OnceLink({ to, state, swap = false, ...rest }: Props) {
  const navigate = useNavigate()
  const location = useLocation()
  const once = useOncePerPlace()
  return (
    <Link
      {...rest}
      to={to}
      state={state}
      onClick={(event) => {
        if (!isPlainLeftClick(event)) {
          return
        }
        event.preventDefault()
        if (!once.claim()) {
          return
        }
        // 今と同じ場所を指すリンクは、ふつうのリンクと同じく置き換える（履歴を増やさない。増やすと、札〔usePlaceTicket〕が
        // 「移った」と数え、返事を待つ操作の結果が、同じ画面にいるのに枠へ回ってしまう）。
        const here = `${location.pathname}${location.search}${location.hash}`
        void navigate(to, { state, replace: swap || to === here })
      }}
    />
  )
}
