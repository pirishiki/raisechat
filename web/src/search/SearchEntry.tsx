import { useState, type FormEvent, type KeyboardEvent } from 'react'
import { useNavigate } from 'react-router'
import { searchQuery } from '../api/search.ts'
import { isComposingKey } from '../lib/composing.ts'
import type { SearchLocationState } from './SearchPane.tsx'

// 一覧の列の検索の入力（画面設計書 S-06「場所と入り口」・Q-223・Q-249）。入り口だけで、言葉を直すのは S-06 の上でする。
// fromList：スマホの幅の一覧の画面から探すとき true。結果の画面の「←」が履歴を 1 つ戻るように、印を付ける（画面設計書 4.2）。
export function SearchEntry({ workspaceId, fromList = false }: { workspaceId: number; fromList?: boolean }) {
  const navigate = useNavigate()
  const [text, setText] = useState('')

  const submit = (event: FormEvent) => {
    event.preventDefault()
    // 空・空白だけ：条件なしの S-06 を開き、「探す言葉」へフォーカス（探さない）。
    const blank = /^\p{White_Space}*$/u.test(text)
    const query = blank ? '' : searchQuery({ q: text, conversation: null, user: null })
    const state: SearchLocationState = blank ? { searchFocus: 'input' } : { searchFrom: 'list' }
    navigate(`/w/${workspaceId}/search${query === '' ? '' : `?${query}`}`, { state: fromList ? { ...state, fromList: true } : state })
    setText('')
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // 日本語の変換を確定する Enter では探さない（G2）。
    if (event.key === 'Enter' && isComposingKey(event)) {
      event.preventDefault()
    }
  }

  return (
    <form role="search" className="ws-search" onSubmit={submit}>
      <input
        type="text"
        aria-label="メッセージを探す"
        placeholder="メッセージを探す"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
    </form>
  )
}
