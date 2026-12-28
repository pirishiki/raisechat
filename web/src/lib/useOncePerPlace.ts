import { useCallback, useEffect, useMemo, useRef, type MouseEvent } from 'react'
import { useLocation } from 'react-router'

// 「その場所で 1 回だけ」の見張り（画面の動きの決まり U-01「続けて 2 回押しても動くのは 1 回だけ」・Q-300）。
// 移るボタン・リンクを続けて 2 回押すと、1 回目の移り先へ向かっている途中に 2 回目が来て、
// 履歴を 2 つ戻る（アプリの外へ出る）・2 つ積む（「戻る」で同じ画面に戻る）ことがある。
// そこで、押した場所の札（location.key）を覚え、同じ札のまま来た 2 回目は何もしない。
// 場所が変わったら忘れる（進む・戻るで同じ場所に戻ってきたら、また押せる）。
//
// claim()：今の場所で、まだ押していなければ true を返して覚える。もう押していれば false（何もしない）。
// release()：移るのが取りやめになった（確かめで「残る」を押した、など）とき、覚えを消して、また押せるようにする。
// releaseAllPlaceClaims()：画面のどの部品が押した覚えでも、全部消す。移る前の確かめ（useBlocker）で「残る」を押したときに呼ぶ
//   （止めた移動を、どの部品が始めたかは確かめの側では分からない。1 つでも消し忘れると、その部品は次に押しても黙って何もしない）。
//
// 2 回押しの見張りは、この部品だけで書く（機械の検査 rules.test.ts の Q-300 が、ほかの場所に書いていないかを見る）。
// 全部を消した回数。覚えに、覚えた時の回数を添え、回数が変わっていたら、覚えはないものとみなす。
let releaseGeneration = 0

export function releaseAllPlaceClaims(): void {
  releaseGeneration += 1
}

export function useOncePerPlace() {
  const location = useLocation()
  const claimedRef = useRef<{ key: string; generation: number } | null>(null)
  useEffect(() => {
    claimedRef.current = null
  }, [location.key])
  const claim = useCallback(() => {
    const claimed = claimedRef.current
    if (claimed !== null && claimed.key === location.key && claimed.generation === releaseGeneration) {
      return false
    }
    claimedRef.current = { key: location.key, generation: releaseGeneration }
    return true
  }, [location.key])
  const release = useCallback(() => {
    claimedRef.current = null
  }, [])
  // 場所が変わらない間は同じ入れ物を返す（使う側の useCallback が、描くたびに作り直されないように）。
  return useMemo(() => ({ claim, release }), [claim, release])
}

// ふつうの左クリック（新しいタブ・新しいウィンドウで開く押し方ではない）か。
// Ctrl・⌘・Shift・Alt を押しながら・中ボタンで押したリンクは、ブラウザが別のタブなどで開き、この画面は移らない。
// そのときに「押した」と覚えると、この画面で次に押したときに黙って何もしなくなるので、覚えない。
export function isPlainLeftClick(event: MouseEvent<HTMLElement>) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

// ダブルクリックの 2 回目か（ブラウザが数える、続けて押した回数。キーボードの Enter は 0）。
// 1 回目で移った先が、同じ場所に同じ部品（リンク）を出すと、2 回目は新しい場所での 1 回目に見え、claim() では止まらない
// （ポリシーのページの目次・もう片方のページのリンク。S-09・S-10）。そういう部品は、2 回目を何もしないで捨てる。
export function isRepeatedClick(event: MouseEvent<HTMLElement>) {
  return event.detail > 1
}

// 押した物が消えて、下の部品が同じ場所へ上がってくるとき（確かめの「やめる」など）に、続けて押した 2 回目を捨てる。
// 押した場所から REPEAT_PX 以内を、REPEAT_MS より前に押したものを、1 回だけ捨てる。ほかの場所の押し・キーボードは受ける。
// 上の isRepeatedClick だけにしないのは、指の 2 回目は、回数を数えないブラウザがあるため。
// 場所のない押し（キーボード・読み上げる道具は、場所を 0,0 で送る）は、2 回目かどうかを場所で決められないので、見ない。
const REPEAT_MS = 500
const REPEAT_PX = 24

// いま捨てようとしている 2 回目の見分け方（ふつうは 0 か 1 つ）。
const watching = new Set<(e: globalThis.MouseEvent) => boolean>()

// この押し始めは、続けて押した 2 回目として捨てるものか。外を押すと閉じる部品（lib/outsidePress.ts）が聞く：
// 1 回目で開いた部品（絵文字を選ぶ部品など）が、2 回目を「外の押し」と見て閉じないように。
export function isPressToIgnore(e: globalThis.MouseEvent): boolean {
  return [...watching].some((is) => is(e))
}

export function ignoreRepeatedPressAt(event: { clientX: number; clientY: number; detail: number }): void {
  const { clientX: x, clientY: y } = event
  if (event.detail === 0 || (x === 0 && y === 0)) {
    return
  }
  const isRepeat = (e: globalThis.MouseEvent) =>
    e.detail !== 0 && Math.abs(e.clientX - x) <= REPEAT_PX && Math.abs(e.clientY - y) <= REPEAT_PX
  // 2 回目を押し始めたか。見張りを始めた押しの click が、あとから来ることがある（窓の後ろの幕は、押した瞬間に閉じる）ので、数えない。
  let pressed = false
  // 0.5 秒を過ぎたか。過ぎてから押し始めたものは、2 回目ではない。
  let late = false
  const onDown = (e: globalThis.MouseEvent) => {
    if (late || !isRepeat(e)) {
      stop()
      return
    }
    pressed = true
    // 押した瞬間に、下の部品へフォーカスが移らない・下のボタンが動かないように。
    e.preventDefault()
    e.stopPropagation()
  }
  const onClick = (e: globalThis.MouseEvent) => {
    // 場所のない click（キーボード・読み上げる道具）は、2 回目を押している間にはさまっても、受けて、見張りは続ける。
    if (!pressed || e.detail === 0) {
      return
    }
    stop()
    if (isRepeat(e)) {
      e.preventDefault()
      e.stopPropagation()
    }
  }
  // pointerdown の detail は 0 なので、場所だけで見る。
  const willIgnore = (e: globalThis.MouseEvent) => !late && Math.abs(e.clientX - x) <= REPEAT_PX && Math.abs(e.clientY - y) <= REPEAT_PX
  watching.add(willIgnore)
  const stop = () => {
    watching.delete(willIgnore)
    clearTimeout(timer)
    window.removeEventListener('mousedown', onDown, true)
    window.removeEventListener('click', onClick, true)
  }
  const timer = setTimeout(() => {
    late = true
    // 2 回目をもう押し始めていたら、離す（click）まで待つ。ここで終えると、その click が下の部品に当たる。
    // 外へずらして離し、click が来なかったときは、次の押し始め（onDown）で終わる。
    if (!pressed) {
      stop()
    }
  }, REPEAT_MS)
  // 外を押して閉じる処理ではない：続けて押した 2 回目を、1 回だけ捨てるため。
  window.addEventListener('mousedown', onDown, true)
  // 外を押して閉じる処理ではない：続けて押した 2 回目を、1 回だけ捨てるため。
  window.addEventListener('click', onClick, true)
}
