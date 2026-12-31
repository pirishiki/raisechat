import { fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

// 検5：テストの準備（test/setup.ts）が installKeepInput() を呼んでいる（このファイルは、自分では付けない）。
// 呼ばないと、画面のテストが本物の画面とちがう形で通ってしまう。
it('テストの準備が keepInput を付けている：欄の合図には写しが 1 つ足される', () => {
  const { container } = render(<textarea />)
  const seen = vi.fn()
  window.addEventListener('input', seen)
  fireEvent.input(container.querySelector('textarea')!, { target: { value: 'a' } })
  window.removeEventListener('input', seen)
  expect(seen).toHaveBeenCalledTimes(2)
})
