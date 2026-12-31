// 欄に入った文を、画面の描き直しで消さない（L-128・L-210）。入口の 1 か所で守る。
//
// Safari は、サーバーの返事を読み終えた続きの処理を、欄に文が入ったあとの合図（input）の聞き手と聞き手の間で動かすことがある。
// その続きが画面を描き直すと、React はまだ新しい文を受け取っていないので、欄を古い文に書き戻し、入れた文が黙って消える。
// 続きが動けるのは、ブラウザーが出した合図の聞き手が 1 つ終わった時。だから、いちばん最初の聞き手の中で、React に新しい文を渡し終える：
// 同じ欄へ合図の写しを 1 つ送る。聞き手の中から送った合図は、全部の聞き手が続けて動き、間に続きが入らない。
// もとの合図は止めない。React は、欄の文が前と同じなら何もしないので、2 回目の処理は起きない。
//
// 気をつけること：
// - 写しで 2 回動くものがある：選ぶ欄（select）の onChange（写しの change と、ブラウザーの change）、React の onInput、
//   欄に直接付けた input の聞き手。どれも、同じ値を入れるだけの処理にする（「押すたびに足す」を書くと、2 回足される）。
//   onInput と、欄に直接付けた input の聞き手は、今のアプリ（テストを除く）には 0 件。
// - ラジオは React が click で受けるので、ここでは守れない。onChange と同じ処理を onClick にも付ける（test/radio.rules.test.ts）。

let sending = false

const onInput = (e: Event) => {
  const el = e.target
  if (sending || !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) {
    return
  }
  // 選ぶ欄は、React が change で受け取る。
  const type = el instanceof HTMLSelectElement ? 'change' : 'input'
  sending = true
  try {
    el.dispatchEvent(new Event(type, { bubbles: true }))
  } finally {
    sending = false
  }
}

// 画面を作る前に、ほかのどの input の聞き手より先に付ける（main.tsx の最初の文。あとに付けると効かない）。
// 2 回呼んでも、同じ関数なので 1 つしか付かない。
export function installKeepInput(): void {
  window.addEventListener('input', onInput, true)
}

export function removeKeepInputForTest(): void {
  window.removeEventListener('input', onInput, true)
}
