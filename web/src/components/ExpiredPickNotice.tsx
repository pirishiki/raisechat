import { useSyncExternalStore } from 'react'
import { readExpiredPick, subscribeExpiredPick } from '../lib/signState.ts'

// ログインが切れたあとに、開いたままだった窓でファイルが選ばれた時の知らせ（Q-1020・Q-1091）。
// ログイン前の画面（ログイン・新規登録・招待）が、どれも出す。出す・消すは画面の外（lib/signState.ts）が決める：
// 画面どうしを移っても残し、ログインできたら・ログインの状態が替わったら消す。
// ファイル名は出さない（次に、別の人がこの画面を見るかもしれない）。
export function ExpiredPickNotice() {
  const shown = useSyncExternalStore(subscribeExpiredPick, readExpiredPick)
  if (!shown) {
    return null
  }
  return (
    <p role="alert" className="info-box">
      ログインが切れたため、選んだファイルは添付していません。
    </p>
  )
}
