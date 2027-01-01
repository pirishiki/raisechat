import { useEffect, useRef } from 'react'

// 「今出ている画面の見出し」へフォーカスを移す、全部の画面で 1 つの共通の関数（画面設計書 4.8「離れたあとの知らせの枠」）。
// 押したボタンが消えたとき（知らせの「閉じる」など）の行き先に使う。
// 画面が自分で行き先を持っているとき（ワークスペースの画面は、幅・開いている列で見出しが変わる）は、その画面が登録する。
// 登録がない画面では、見えている h1、なければ画面の中身（main）へ。

// keepScroll：画面を送らずに、フォーカスだけを移す（知らせの枠の「閉じる」。読んでいる所を動かさない。L-203 の K14）。
let registered: ((keepScroll: boolean) => void) | null = null

// 画面が、自分の見出しへの移し方を登録する。画面が消えたら外す（あとから出た画面の登録を消さない）。
// focus は描くたびに作り直されてよい（いつも最後に描いたものを使う）。
export function useScreenTopFocus(focus: (keepScroll: boolean) => void): void {
  const latest = useRef(focus)
  useEffect(() => {
    latest.current = focus
  })
  useEffect(() => {
    const entry = (keepScroll: boolean) => latest.current(keepScroll)
    registered = entry
    return () => {
      if (registered === entry) {
        registered = null
      }
    }
  }, [])
}

// フォーカスが「どこにもない」か（body・画面から外れた物・隠れた列の中。docs/matrix-failure-list.md の「言葉」）。
export function focusIsNowhere(): boolean {
  const active = document.activeElement
  return active === null || active === document.body || !active.isConnected || active.closest('[hidden]') !== null
}

// 見えているか（隠れた列・閉じた部分の中にないか）。jsdom では大きさを測れないので、hidden の祖先で見分ける。
function shown(el: HTMLElement): boolean {
  return el.isConnected && el.closest('[hidden]') === null
}

// 画面ごと作り直すとき（App.tsx の BeforeRebuild）に、フォーカスを迷子にしないための見張り（U-06・Q-347）。
// 作り直しは「読み込んでいます…」（data-page="loading"）をはさむので、その間は待ち、次の画面が出たら、その見出しへ移す。
// 誰か（次の画面・人の操作）がフォーカスを置いたら、何もせずにやめる。見出しへ移せたらやめる。いつまでも待たない（10 秒まで）。
// テストの後片づけで付いた見張りは、test/setup.ts が止める（次のテストへ持ちこさない）。
const RESCUE_LIMIT_MS = 10_000
const RESCUE_STEP_MS = 50
let rescueTimer: number | null = null

function focusIsLost(): boolean {
  const active = document.activeElement
  return active === null || active === document.body || !(active as HTMLElement).isConnected
}

// 画面の中身を片づける直前（App.tsx の BeforeRebuild）に呼ぶ。フォーカスが画面の中にあったときだけ、見張りを付ける
// （何も選んでいなかったときは動かさない。画面設計書 4.8「フォーカスの見張りの表」）。
export function noteScreenTeardown(): void {
  const active = document.activeElement
  if (active !== null && active !== document.body) {
    armScreenTopRescue()
  }
}

// 待つ間に人が押した（キー・ポインター）ら、見張りをやめる（人が自分で動いたので、横から移さない。Q-348 の 2）。
let stopRescue: (() => void) | null = null

export function armScreenTopRescue(): void {
  stopRescue?.()
  const until = Date.now() + RESCUE_LIMIT_MS
  const onPress = () => stopRescue?.()
  const stop = () => {
    if (rescueTimer !== null) {
      window.clearTimeout(rescueTimer)
      rescueTimer = null
    }
    window.removeEventListener('pointerdown', onPress, true)
    window.removeEventListener('keydown', onPress, true)
    if (stopRescue === stop) {
      stopRescue = null
    }
  }
  stopRescue = stop
  // 外を押して閉じる処理ではない：フォーカスの立て直しを、人が押したら止めるだけ（閉じる部品はない）
  window.addEventListener('pointerdown', onPress, true)
  window.addEventListener('keydown', onPress, true)
  const step = () => {
    rescueTimer = null
    if (Date.now() > until || !focusIsLost()) {
      stop()
      return
    }
    if (document.querySelector('[data-page="loading"]') !== null) {
      // まだ「読み込んでいます…」。次の画面が出るまで待つ。
      rescueTimer = window.setTimeout(step, RESCUE_STEP_MS)
      return
    }
    // 次の画面が出た。見出しへ移す。移せたら見張りをやめる（あとで、ほかの操作がフォーカスを一瞬外したときに、横から移さない）。
    // 次の画面の見出しがまだ描かれていない（中の読み込みの途中）ときは、少し待ってもう一度。
    focusScreenTop()
    if (focusIsLost()) {
      rescueTimer = window.setTimeout(step, RESCUE_STEP_MS)
    } else {
      stop()
    }
  }
  rescueTimer = window.setTimeout(step, 0)
}

// テストの後片づけ用：画面を全部片づけたときに付いた見張りを、次のテストに持ちこさない。
export function cancelScreenTopRescueForTest(): void {
  stopRescue?.()
}

export function focusScreenTop(keepScroll = false): void {
  if (registered !== null) {
    registered(keepScroll)
    return
  }
  focusDefaultScreenTop(keepScroll)
}

// 登録がない画面の決め方（見えている h1、なければ main）。登録した画面が、自分の行き先を持たない状態
// （ワークスペースの中の「見つかりません」・退出の画面など）のときにも使う（フォーカスを body に落とさない）。
export function focusDefaultScreenTop(keepScroll = false): void {
  const heading = Array.from(document.querySelectorAll<HTMLElement>('h1')).find(shown)
  const target = heading ?? Array.from(document.querySelectorAll<HTMLElement>('main')).find(shown)
  if (target === undefined) {
    return
  }
  // 見出し・main は Tab の止まり場所ではないので、プログラムからだけ移せるようにする。
  if (!target.hasAttribute('tabindex')) {
    target.setAttribute('tabindex', '-1')
  }
  target.focus({ preventScroll: keepScroll })
}
