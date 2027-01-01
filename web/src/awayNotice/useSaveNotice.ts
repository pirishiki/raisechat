import { useContext, useEffect, useMemo, useRef } from 'react'
import { AwayNoticeContext } from './context.ts'
import { useAwayOperation, type AwayOperation } from './useAwayFailure.ts'
import { reasonOnly } from './useReadOperation.ts'

// プロフィールの保存の結果を、画面（S-08）にいる間に上の枠へ出す（L-203 の段 16・Q-1036・Q-1037。画面設計書の S-08）。
// 画面の中に文を足すと「保存する」が下がるので、画面では持たない。離れたあと・確かめている間の文は、保存の持ち主（lib/profileSave.ts）が出す。
// どちらも鍵は同じで、いつもどちらか片方だけが出る：新しい保存を始めると両方が消え、結果はどちらか 1 つの道だけを通る。

// 鍵。枠の文の id（「fail 鍵」「info 鍵」）が、持ち主の出す物と同じになる。
const KEY = 'profile-save'

const SAVED = 'プロフィールを保存しました。'
export const SAVE_FAILED_HEAD = 'プロフィールを保存できませんでした。'

// 頭の後ろに付ける理由。long は変えた欄がある（「保存する」を押せる）時、short はない時：押せないのに「もう一度」と言わない（Q-928）。
export type SaveReason = { long: string; short: string }

export function useSaveNotice(canRetry: boolean) {
  const beginAway = useAwayOperation()
  const store = useContext(AwayNoticeContext)
  const opRef = useRef<AwayOperation | null>(null)
  // 出している失敗（長い・短いを、替える時に使う）。欄の断りは、ここに入れない（useFieldRefusals が持つ）。
  const shownRef = useRef<{ op: AwayOperation; reason: SaveReason } | null>(null)
  const canRetryRef = useRef(canRetry)

  // 打ち直して「変えた欄」の有無が替わるたびに、出ている文の終わりだけを差しかえる（閉じた文は戻さない。store.ts の revise）。
  useEffect(() => {
    canRetryRef.current = canRetry
    const shown = shownRef.current
    shown?.op.revise(canRetry ? shown.reason.long : shown.reason.short)
  }, [canRetry])
  // 画面を離れた：変えた欄は捨てたので、「もう一度押して」とは言わない。
  useEffect(
    () => () => {
      const shown = shownRef.current
      shown?.op.revise(shown.reason.short)
    },
    [],
  )

  return useMemo(() => {
    // 保存を始めた。前の結果の文を消す。返すのは、欄の断り（useFieldRefusals）に渡す 1 回分。
    const begin = (): AwayOperation => {
      shownRef.current = null
      const op = beginAway(KEY)
      opRef.current = op
      return op
    }
    const current = (): AwayOperation => opRef.current ?? begin()
    return {
      begin,
      current,
      saved: () => {
        const op = current()
        shownRef.current = null
        op.done()
        op.tell(SAVED)
      },
      failed: (reason: SaveReason, head: string = SAVE_FAILED_HEAD) => {
        const op = current()
        shownRef.current = { op, reason }
        op.fail(head, reasonOnly(reason.long))
        // 理由が空の時は、fail がふだんの理由（「少ししてから…」）で埋めるので、いつも差しかえる。
        op.revise(canRetryRef.current ? reason.long : reason.short)
      },
      // 欄・画像を変えた、ほかの画面でプロフィールが変わった：「保存しました。」は、もう今の様子ではない（？9・Q-1084）。
      // 鍵で消すのは、離れて戻ったあとの画面が、前の画面の出した分も消せるように。失敗の文は残す。
      stale: () => store?.dropInfo(KEY),
    }
  }, [beginAway, store])
}
