import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { useClosesOnOutside } from '../lib/outsidePress.ts'
import { useFloatBeside } from '../lib/floatBeside.ts'
import { useCover } from '../lib/cover.ts'
import { recountFrom } from '../lib/repeatPress.ts'
import { startDm } from '../api/dms.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import { Avatar } from '../components/Avatar.tsx'
import { usePerson } from '../lib/roster.tsx'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { FailureText } from '../awayNotice/FailureText.tsx'
import type { Failure } from '../awayNotice/context.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'

// メッセージの表示名を押すと出る、小さい札（画面設計書の S-05「メンバーの名前を押したとき」。F-12・Q-126）。
// アバター・表示名・「@〇〇」と、自分でなければ「メッセージを送る」。ステータスは、かたまり 15 で足す。

const START_FAILED = 'DM を始められませんでした。少ししてから、もう一度試してください。'

export type CardPerson = {
  id: number
  displayName: string
  // ユーザー ID。届かないとき（古い形の返事）は空で、そのときは「@〇〇」を出さない。
  loginId: string
}

export function MemberCard({
  workspaceId,
  selfId,
  person,
  anchorRef,
  onClose,
  onMoved,
  onStarted,
  onWorkspaceStale,
}: {
  workspaceId: number
  selfId: number
  person: CardPerson
  // 札を開いた表示名のボタン。ここを押したときは「札の外」と見ない（押したボタンの側で閉じる。閉じた直後に開き直さないように）。
  anchorRef: RefObject<HTMLElement | null>
  // 閉じる。理由なし（Esc）は、呼ぶ側がフォーカスを表示名へ戻す。外を押したときは 'outside'（戻すフォーカスで画面を動かさない）、
  // Tab で外へ出たときは 'blur'（戻さない。移った先をそのまま使う）。
  onClose: (reason?: 'outside' | 'blur') => void
  // 画面ごと移った（U-05 ④）。呼ぶ側が札を閉じる。表示名へはフォーカスを戻さない（移った先から取り上げない）。
  onMoved: () => void
  // DM を開けた。person は相手（この札の人）。呼ぶ側が、札を閉じて、その DM へ移る。
  onStarted: (conversationId: number, person: CardPerson) => void
  // 自分がワークスペースにいないと分かった。呼ぶ側が、ワークスペースを読み直す（退出の画面になる）。
  onWorkspaceStale: () => void
}) {
  const self = person.id === selfId
  const [starting, setStarting] = useState(false)
  const startingRef = useRef(false)
  // 「メッセージを送る」を押したか。押したあとに札が（人が閉じたのでなく）消える時、続けて押した 2 回目の 0.5 秒を、消えた時から数え直す（L-189 の K9）。
  const sentRef = useRef(false)
  const [error, setError] = useState<Failure | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const sendRef = useRef<HTMLButtonElement>(null)
  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったか（札は閉じる）を見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」）。
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()
  // 名前・アバター・ステータスは名簿から（札を開いている間に変わっても、新しいものになる。F-03「反映」）。
  const shown = usePerson(person.id, { displayName: person.displayName, loginId: person.loginId })

  // 開いたら、「メッセージを送る」へ（自分の札では、札そのものへ）フォーカスを移す。
  useEffect(() => {
    // 一覧は動かさない：場所が決まる前なので、見せようとすると仮の場所へ動く。札はいつも一覧の枠の中に出る。
    ;(sendRef.current ?? cardRef.current)?.focus({ preventScroll: true })
  }, [])

  // 札が画面から消える時（消え方が何通りあっても、ここ 1 か所）。返事は 0.5 秒より遅いことがあるので、押した時からでは足りない。
  // 描いたのと同じ瞬間（useLayoutEffect）に呼ぶ：useEffect の片づけは、消えたのが見えたあとになることがある。
  useLayoutEffect(() => {
    const button = sendRef.current
    return () => {
      if (sentRef.current) {
        recountFrom(button)
      }
    }
  }, [])
  // 「戻る」「進む」で札が消える時も、人の操作なので数え直さない。画面の外（ブラウザー）の操作で、押し・キーとしては届かないことがあるため、ここで見る。
  useEffect(() => {
    const byHand = () => {
      sentRef.current = false
    }
    window.addEventListener('popstate', byHand, true)
    return () => window.removeEventListener('popstate', byHand, true)
  }, [])
  // 人が自分で閉じる（外を押した・Esc・Tab）。その操作が新しい 1 回目なので、前の「メッセージを送る」からは数え直さない。
  const closeByHand = (reason?: 'outside' | 'blur') => {
    sentRef.current = false
    onClose(reason)
  }

  // 画面ごと移ったら閉じる（U-05 ④）。残すと、札の「メッセージを送る」が前の画面の操作になる。
  useCloseOnMove(onMoved)

  // 札の外を押したら閉じる（共通の部品。lib/outsidePress.ts。指・ペン・マウスのどれでも閉じる。前は mousedown で閉じていて、
  // 指で長く押した時（mousedown が来ない）は閉じなかった）。開いた名前のボタンは「中」に入れる。
  // 札は重ねて出すので、外に置いた瞬間に閉じる（閉じても行は動かない。Q-753）。
  // 開いている間だけ描かれる：MessagePane は札を開いた行（cardFor）にだけ描く。
  useClosesOnOutside(true, () => [cardRef.current, anchorRef.current], () => closeByHand('outside'))
  const onCloseRef = useRef(closeByHand)
  useLayoutEffect(() => {
    onCloseRef.current = closeByHand
  })
  // 札か表示名の上のキー：Esc は札だけを閉じる（外側のスレッドを閉じない）。Tab で外へ出たら閉じる（札の下に隠れた物へ行かない）。
  // フォーカスの動きだけでは閉じない：押したボタンにフォーカスを入れないブラウザー（Safari）で、表示名の 2 回目の押しが開き直しになるため。
  useEffect(() => {
    let tabbing = false
    const inside = (t: EventTarget | null) => t instanceof Node && (cardRef.current?.contains(t) === true || anchorRef.current?.contains(t) === true)
    const onKey = (e: KeyboardEvent) => {
      tabbing = e.key === 'Tab' && inside(e.target)
      if (e.key === 'Escape' && inside(e.target)) {
        e.stopPropagation()
        // 返事を待っている間は効かない（U-05 ①）。
        if (!startingRef.current) {
          onCloseRef.current()
        }
      }
    }
    const onFocusIn = (e: FocusEvent) => {
      if (tabbing && !inside(e.target)) {
        onCloseRef.current('blur')
      }
      tabbing = false
    }
    // フォーカスが動くのは、キーを離すまで（時間では切らない：Firefox は keydown のあとの別の合図で動かすため）。
    // Tab で窓の外へ出ると、離した合図は届かないので、窓を離れた時にも印を捨てる。
    const forget = () => {
      tabbing = false
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('keyup', forget, true)
    window.addEventListener('blur', forget)
    // 外を押して閉じる処理ではない：Tab で出た時だけ
    document.addEventListener('focusin', onFocusIn, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('keyup', forget, true)
      window.removeEventListener('blur', forget)
      document.removeEventListener('focusin', onFocusIn, true)
    }
  }, [anchorRef])
  const { setBox, style } = useFloatBeside(true, () => anchorRef.current, true)
  const boxRef = useCallback(
    (node: HTMLDivElement | null) => {
      cardRef.current = node
      setBox(node)
    },
    [setBox],
  )
  // 札の下に隠れた新着を、既読にしない（F-41）。
  useCover()

  async function handleSend() {
    if (startingRef.current) {
      return
    }
    startingRef.current = true
    sentRef.current = true
    setStarting(true)
    setError(null)
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 文の名前は、押したときの名簿の名前（F-12）。
    const awayOp = beginAway(`start-dm:${workspaceId}:${person.id}`)
    const awayLead = `${shown.displayName}さんとの DM を始められませんでした。`
    try {
      const result = await startDm(workspaceId, person.id)
      if (result.ok) {
        awayOp.done()
        if (away()) {
          // 離れたあとに始められた：移さず、一覧に足すだけ（ワークスペースを読み直す。U-02・4.8 操作の表）。
          onWorkspaceStale()
          return
        }
        // 札が開いたままでも、ほかの欄で文を打っている（読み上げの道具で移った・窓を狭めて札の列が隠れた、など）：
        // 移すと、続きの文が相手の DM に入る。離れたあとと同じに、一覧に足すだけ。
        if (document.activeElement?.matches('textarea, input') === true) {
          onWorkspaceStale()
          onMoved()
          return
        }
        onStarted(result.data, person)
        return
      }
      const err = result.error
      // not_found：自分が、このワークスペースのメンバーでない（相手がいないときは target_not_member。Q-136）。
      // 読み直し（後始末）は、離れたあとでも必ず動かす。
      if (err.kind === 'http' && (err.code === 'kicked' || err.code === 'left' || err.code === 'not_found')) {
        onWorkspaceStale()
        if (away()) {
          awayOp.fail(awayLead, err)
        }
        return
      }
      if (away()) {
        awayOp.fail(awayLead, err)
        return
      }
      setError(awayOp.here(actionErrorMessage(err, START_FAILED)))
    } catch {
      if (away()) {
        awayOp.fail(awayLead, null)
      } else {
        setError(awayOp.here(START_FAILED))
      }
    } finally {
      startingRef.current = false
      if (aliveRef.current) {
        setStarting(false)
      }
    }
  }

  return (
    <div
      className="member-card float-box"
      style={style}
      ref={boxRef}
      role="group"
      aria-label={`${shown.displayName}さんの札`}
      tabIndex={-1}
    >
      <div className="member-card-head">
        <Avatar userId={shown.id} displayName={shown.displayName} avatarUrl={shown.avatarUrl} size={36} />
        <span>
          <strong>{shown.displayName}</strong>
          {shown.loginId !== '' && <span className="sub"> @{shown.loginId}</span>}
        </span>
      </div>
      {(shown.statusEmoji !== '' || shown.statusText !== '') && (
        // ステータス（あれば）。絵文字がなく文だけのときは、文だけ（代わりの絵文字を出さない。Q-205）。
        <p className="member-card-status">
          {shown.statusEmoji !== '' && <span className="status-emoji">{shown.statusEmoji}</span>}
          {shown.statusText !== '' && <span>{shown.statusText}</span>}
        </p>
      )}
      <FailureText failure={error} className="field-error" />
      {!self && (
        // 待っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。
        <button
          type="button"
          className="primary"
          ref={sendRef}
          aria-disabled={starting}
          onClick={() => void handleSend()}
        >
          {starting ? '開いています…' : 'メッセージを送る'}
        </button>
      )}
    </div>
  )
}
