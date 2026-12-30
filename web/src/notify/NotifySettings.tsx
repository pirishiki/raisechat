// S-08 自分の設定の「ブラウザの通知」のまとまり（F-42「許可」「オフにする」。Q-174）。
import { useEffect, useRef, useState } from 'react'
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
const unsavedText = 'この設定を覚えられませんでした。ブラウザの設定で、このサイトのデータの保存を許可してください。'

export function NotifySettings({ userId }: { userId: number }) {
  const [state, setState] = useState<NotifyState>(() => readNotifyState(userId))
  // 状態の文に足す一言（聞く窓を閉じた・覚えられなかった）。
  const [note, setNote] = useState<string | null>(null)
  // 許可を聞いている間（2 回押しで、2 回聞かない）。
  const askingRef = useRef(false)
  const statusRef = useRef<HTMLParagraphElement | null>(null)
  // ボタンがなくなった（断られた）ときに、フォーカスを文へ移す印。
  const focusStatusRef = useRef(false)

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

  useEffect(() => {
    if (focusStatusRef.current && state === 'denied') {
      focusStatusRef.current = false
      statusRef.current?.focus()
    }
  }, [state])

  async function handleOn() {
    if (askingRef.current || state === 'unsupported') {
      return
    }
    askingRef.current = true
    setNote(null)
    try {
      const result = await turnNotifyOn(userId)
      if (result === 'denied' && document.activeElement?.closest('[data-notify-button]')) {
        // ボタンがなくなるので、フォーカスを文へ移す（フォーカスが行き場をなくさないように）。
        focusStatusRef.current = true
      }
      setNote(result === 'dismissed' ? dismissedText : result === 'unsaved' ? unsavedText : null)
      setState(readNotifyState(userId))
    } finally {
      askingRef.current = false
    }
  }

  function handleOff() {
    setNote(writeNotifyPref(userId, false) ? null : unsavedText)
    setState(readNotifyState(userId))
  }

  return (
    <section className="settings-section" aria-labelledby="me-notify-heading">
      <h2 id="me-notify-heading">ブラウザの通知</h2>
      <p ref={statusRef} tabIndex={-1} role="status">
        {stateText[state]}
        {note !== null && (
          <>
            {' '}
            {note}
          </>
        )}
      </p>
      {state !== 'denied' && (
        <div>
          {/* ボタンは 1 つだけにし、文字を替える（押したあとも、フォーカスがボタンに残る）。 */}
          <button
            type="button"
            className="secondary"
            data-notify-button
            // 同じボタンのまま役が替わる。続けて押した 2 回目が、替わった役を動かさないための印（lib/repeatPress.ts。Q-815）。
            data-press={state === 'on' ? 'off' : 'on'}
            aria-disabled={state === 'unsupported' ? true : undefined}
            onClick={() => (state === 'on' ? handleOff() : void handleOn())}
          >
            {state === 'on' ? '通知をオフにする' : '通知をオンにする'}
          </button>
        </div>
      )}
    </section>
  )
}
