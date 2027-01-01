import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { focusNoScroll, showWhole } from '../lib/focusFrame.ts'
import { withPeriod } from './context.ts'
import type { AwayOperation, FailureHead } from './useAwayFailure.ts'
import { reasonOnly } from './useReadOperation.ts'

// サーバーの返事で出る、欄の断り（「名前は 1〜50 文字にしてください」など。L-203 の K24・Q-1051・Q-1062・Q-1073）。
//   - 文は、欄の下ではなく、上の知らせの枠に出す（返事のあとに、欄の下の物が動かないように）。1 回の頼みの断りは、1 件にまとめる。
//   - フォーカスは直す欄へ移し、その欄が枠に隠れない所まで画面を送る（？3）。
//   - その欄を打ち直したら、その欄の分を消す。全部の欄の分がなくなったら、文ごと消す。
//   - ただし、出てから 0.5 秒たつ前に打った分では消さない：断りが届く前から打っていた続きの字で、読む前に消えるため。
// 送る前に分かる断り（押した瞬間に出る物）には使わない。

// 断りを枠に描き終えてから、直す欄へフォーカスを移し、枠に隠れない所まで送る：枠の高さが決まらないと、欄が枠の下に入ったままになる。
// inCommit：React が画面を書き換えている途中（useLayoutEffect の中）から呼ばれたか。その中では flushSync が効かないので、書き換えが済んだすぐあとに移す。
export function focusAfterRefusal(put: () => void, focus: HTMLElement | null | undefined, inCommit = false): void {
  const move = () => {
    if (focus !== undefined && focus !== null && focus.isConnected) {
      focusNoScroll(focus)
      showWhole(focus)
    }
  }
  if (inCommit) {
    put()
    queueMicrotask(move)
  } else {
    flushSync(put)
    move()
  }
}

// この間に打った分では消さない（ちょうど 0.5 秒からは消す）。
export const REFUSAL_KEEP_MS = 500

// fields のどれか 1 つでも打ち直したら、text は当てはまらなくなる（「ユーザー ID かパスワードが違います」は、どちらを直しても消える）。
// fields が空の物は、打ち直しでは消えない（待つ間に書き換えた欄の、前の値の断り。次の保存か「閉じる」で消える）。
export type FieldRefusal<F> = { fields: readonly F[]; text: string }

type Operation = Pick<AwayOperation, 'fail' | 'revise'>
type Shown<F> = { op: Operation; left: readonly FieldRefusal<F>[]; at: number }

const reasonOf = (left: readonly FieldRefusal<unknown>[]) => (left.length === 1 ? left[0].text : left.map((r) => withPeriod(r.text)).join(''))

export function useFieldRefusals<F extends string>() {
  const shownRef = useRef<Shown<F> | null>(null)
  // 断られたままの欄（aria-invalid。「閉じる」で文を消しても、打ち直すまでは「間違い」のまま）。
  const [invalid, setInvalid] = useState<readonly F[]>([])

  const put = (shown: Shown<F> | null) => {
    shownRef.current = shown
    setInvalid(shown === null ? [] : [...new Set(shown.left.flatMap((r) => r.fields))])
  }

  return {
    // 欄の aria-invalid に渡す。
    invalid: (field: F) => invalid.includes(field),

    // 断りを出す。refusals は、画面の上の欄から順に。focus は、フォーカスを移す欄（離れたあとの返事では渡さない）。
    refuse(op: Operation, head: FailureHead, refusals: readonly FieldRefusal<F>[], focus?: HTMLElement | null, tail?: Parameters<AwayOperation['fail']>[2], inCommit = false) {
      focusAfterRefusal(
        () => {
          op.fail(head, reasonOnly(reasonOf(refusals)), tail)
          put({ op, left: refusals, at: performance.now() })
        },
        focus,
        inCommit,
      )
    },

    // 欄を打ち直した（選び直した）。打てた時にだけ呼ぶ。
    typed(field: F) {
      const shown = shownRef.current
      if (shown === null || performance.now() - shown.at < REFUSAL_KEEP_MS) {
        return
      }
      const left = shown.left.filter((r) => !r.fields.includes(field))
      if (left.length === shown.left.length) {
        return
      }
      // 閉じた・頼み直したあとなら、revise は何もしない（消えた文を戻さない）。
      shown.op.revise(left.length === 0 ? null : reasonOf(left))
      put(left.length === 0 ? null : { ...shown, left })
    },

    // 頼み直した・もう当てはまらない（文は、頼み直しの begin が消す）。
    forget: () => {
      if (shownRef.current !== null) {
        put(null)
      }
    },
  }
}
