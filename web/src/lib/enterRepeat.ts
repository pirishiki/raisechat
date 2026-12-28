// 押し続けの Enter・Space（event.repeat）で、ボタンやフォームを動かさない。入口の 1 か所で止める（Q-542 と同じ形の残り）。
//
// ブラウザは、Enter を押し続けると、フォーカスのあるボタンを何度も押したことにする。押した結果でフォーカスが動くと、
// 押したままの Enter が、移った先のボタン・入力欄に届く（例：絵文字を Enter で選ぶ → 「+」へ戻る → 窓がまた開く。
// リアクションの札では、付ける・取り消すが交互に送られる）。ボタンを 1 つずつ直すのではなく、届く前に捨てる。
//
// 何行も書ける欄（textarea）で押し始めたときだけは、その欄に通す：押し続けると改行が続くのが、ふつうの動きのため。
// ほかで押し始めた Enter は、移った先の欄にも届けない（スマホの幅では Enter が改行なので、空の行が並んでしまう）。
// 送信・保存に使う欄は、欄の側で repeat を見て止める（MessagePane・MessageEditParts）。

// いちばん新しい「最初の 1 回」を押した相手（変換中の Enter は別の名前のキーで届くので、キーの名前では絞らない）。
let origin: EventTarget | null = null

const onKeyDown = (e: KeyboardEvent) => {
  if (!e.repeat) {
    origin = e.target
    return
  }
  // Space は、押し始めた所にいる間は止めない（欄では空白が続くのがふつうの動き。ボタンは、離した時に 1 回だけ動く）。
  // 「…」のメニューの項目は、Space を押した瞬間に動いてフォーカスが移るので、移った先（編集の欄・「閉じる」・「…」）には届けない。
  if (e.key === ' ' ? e.target === origin : e.key !== 'Enter' || (e.target instanceof HTMLTextAreaElement && e.target === origin)) {
    return
  }
  // preventDefault でブラウザの「押した」を、stopPropagation で画面の側のキーの処理（候補を選ぶなど）を止める。
  e.preventDefault()
  e.stopPropagation()
}

// 2 回呼んでも、同じ関数なので 1 つしか付かない。
export function installEnterRepeatGuard(): void {
  window.addEventListener('keydown', onKeyDown, true)
}

export function removeEnterRepeatGuardForTest(): void {
  window.removeEventListener('keydown', onKeyDown, true)
  origin = null
}
