// S-08 自分の設定の「ブラウザの通知」のまとまり（F-42「許可」「オフにする」。Q-174）。
import { useEffect, useId, useRef, useState } from 'react'
import { reasonOnly, useReadOperation } from '../awayNotice/useReadOperation.ts'
import { SteadyText } from '../components/SteadyText.tsx'
import { readNotifyState, turnNotifyOn, writeNotifyPref, type NotifyState } from './browserNotify.ts'

// 状態ごとの文（画面設計書 S-08 の表）。
const stateText: Record<NotifyState, string> = {
  unsupported: 'このブラウザは通知に対応していません。届いたものは、アプリの中の数で分かります。',
  off: '通知はオフです。',
  on: '通知はオンです。このアプリを見ていないときに、自分宛てのメンションと DM を知らせます。',
  denied:
    'ブラウザで、このサイトの通知が止められています。オンにするには、ブラウザのサイトの設定で通知を許可してください。',
}

const dismissedText = '許可されませんでした。もう一度押すと、もう一度聞きます。'
// 覚えられなかった時は、上の知らせの枠に出す（状態の文に足さない。L-203 の K24・残22）。
const UNSAVED = ['ブラウザの通知の設定を覚えられませんでした。', reasonOnly('ブラウザの設定で、このサイトのデータの保存を許可してください。')] as const

// 一言は、押せる状態の時だけ足す（止められている時に「もう一度押すと」と書かない）。
const textOf = (state: NotifyState, note: string | null) => (note === null || (state !== 'on' && state !== 'off') ? stateText[state] : `${stateText[state]} ${note}`)
// この画面で出うる文の全部（一言は、オフ・オンのどちらにも足されることがある）。
const ALL_TEXTS = [...Object.values(stateText), ...(['off', 'on'] as const).map((state) => textOf(state, dismissedText))]

export function NotifySettings({ userId }: { userId: number }) {
  const [state, setState] = useState<NotifyState>(() => readNotifyState(userId))
  // 状態の文に足す一言（聞く窓を閉じた）。
  const [note, setNote] = useState<string | null>(null)
  // 許可を聞いている間（2 回押しで、2 回聞かない）。
  const askingRef = useRef(false)
  const statusId = useId()
  const beginRead = useReadOperation()

  // この画面を開いたとき・タブに戻ったとき・ほかのタブで変えたときに、今の状態を読み直す
  // （ブラウザの設定で変えて戻ってきたとき、古い文のままにしない）。
  useEffect(() => {
    const reread = () => setState(readNotifyState(userId))
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        reread()
      }
    }
    reread()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', reread)
    window.addEventListener('storage', reread)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', reread)
      window.removeEventListener('storage', reread)
    }
  }, [userId])

  // 押しても何も起きない（対応していない・ブラウザで止められている）。ボタンは薄くして残し、理由（状態の文）を結び付ける。
  // 止められた時にボタンを消すと、下の物が上がり、押した人のフォーカスもなくなるため（L-203）。
  const blocked = state === 'unsupported' || state === 'denied'

  async function handleOn() {
    if (askingRef.current || blocked) {
      return
    }
    askingRef.current = true
    setNote(null)
    const op = beginRead('notify-pref')
    try {
      const result = await turnNotifyOn(userId)
      setNote(result === 'dismissed' ? dismissedText : null)
      if (result === 'unsaved') {
        op.fail(...UNSAVED)
      } else {
        op.ok()
      }
      setState(readNotifyState(userId))
    } finally {
      askingRef.current = false
    }
  }

  function handleOff() {
    setNote(null)
    const op = beginRead('notify-pref')
    if (writeNotifyPref(userId, false)) {
      op.ok()
    } else {
      op.fail(...UNSAVED)
    }
    setState(readNotifyState(userId))
  }

  return (
    <section className="settings-section" aria-labelledby="me-notify-heading">
      <h2 id="me-notify-heading">ブラウザの通知</h2>
      {/* いちばん長い文の高さを先に取る（文が替わっても、下のボタンが動かない。L-203 の K9）。 */}
      <p id={statusId} role="status">
        <SteadyText block now={textOf(state, note)} all={ALL_TEXTS} />
      </p>
      <div>
        {/* ボタンは 1 つだけにし、文字を替える（押したあとも、フォーカスがボタンに残る）。 */}
        <button
          type="button"
          className="secondary"
          data-notify-button
          // 同じボタンのまま役が替わる。続けて押した 2 回目が、替わった役を動かさないための印（lib/repeatPress.ts。Q-815）。
          data-press={state === 'on' ? 'off' : 'on'}
          aria-disabled={blocked ? true : undefined}
          aria-describedby={blocked ? statusId : undefined}
          onClick={() => (state === 'on' ? handleOff() : void handleOn())}
        >
          <SteadyText now={state === 'on' ? '通知をオフにする' : '通知をオンにする'} all={['通知をオンにする', '通知をオフにする']} />
        </button>
      </div>
    </section>
  )
}
