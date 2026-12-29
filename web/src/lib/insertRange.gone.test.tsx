import { act, render, screen } from '@testing-library/react'
import { StrictMode, useRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { noteFieldFocused, noteFieldLeft } from './insertRange.ts'
import { useMentionSuggest } from '../messages/MentionSuggest.tsx'

// 入力欄に入ると、少し待ってから @ の候補を調べる。その前に部品が消えても、エラー・読み直し・残った聞き手がないこと（L-180）。
for (const key of [false, true]) it(`欄に入ってすぐ部品が消える（消えたあとに${key ? 'キー' : 'タイマー'}）：エラーも、読み直しも、残りもない`, async () => {
  const errors = vi.spyOn(console, 'error'), opened = vi.fn(), add = vi.spyOn(window, 'addEventListener'), remove = vi.spyOn(window, 'removeEventListener')
  let then = 0
  function Field() {
    const [body, setBody] = useState('@ji'), ref = useRef<HTMLTextAreaElement>(null)
    const s = useMentionSuggest({ inputRef: ref, body, onInsert: setBody, people: [], loading: true, allowChannel: false, onOpen: opened })
    return <div>{s.list}<textarea ref={ref} aria-label="欄" value={body} readOnly onFocus={(e) => noteFieldFocused(e.currentTarget, () => { then++; s.onEnter() })} onBlur={(e) => { noteFieldLeft(e.currentTarget); s.close() }} /></div>
  }
  const view = render(<StrictMode><Field /></StrictMode>)
  const count = (spy: typeof add | typeof remove) => spy.mock.calls.filter(([t]) => t === 'keydown' || t === 'keyup').length
  const a = count(add), r = count(remove)
  act(() => { screen.getByRole('textbox').focus() })
  view.unmount()
  if (key) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  await new Promise((ok) => setTimeout(ok, 30))
  expect(then).toBe(1); expect(errors).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled()
  expect(count(remove) - r).toBeGreaterThanOrEqual(count(add) - a)
})
