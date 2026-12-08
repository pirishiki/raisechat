import type { InputHTMLAttributes, Ref } from 'react'

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'id'> & {
  id: string
  ref?: Ref<HTMLInputElement>
  // 入れた文字を見せているかどうか。持ち主は画面のほう（パスワードを空にするときに、画面がかくす側に戻すため）。
  visible: boolean
  onVisibleChange: (visible: boolean) => void
}

// パスワードの入力と、「表示／かくす」の切りかえ（A-09）。
// 入れた文字を目で確かめられるようにする。最初はかくしておく。
export function PasswordInput({ id, ref, visible, onVisibleChange, ...inputProps }: Props) {
  return (
    <div className="password-row">
      <input
        {...inputProps}
        id={id}
        ref={ref}
        // 見せている間は、ふつうの文字の入力になる。そのときブラウザが、
        // 先頭を大文字にする・自動で直す・つづりの確かめに外へ送る、をしないように止める
        // （黙ってパスワードが変わる・外にもれるのを防ぐ）。
        type={visible ? 'text' : 'password'}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
      />
      <button
        // type を書かないと「送る」ボタンになり、押すたびにフォームが送られてしまう。
        type="button"
        className="toggle"
        aria-label={visible ? 'パスワードをかくす' : 'パスワードを表示する'}
        aria-controls={id}
        onClick={() => onVisibleChange(!visible)}
      >
        {visible ? 'かくす' : '表示'}
      </button>
    </div>
  )
}
