import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { describe, expect, it } from 'vitest'
import { OnceLink } from './OnceLink.tsx'

// OnceLink（PR 前のレビューの直し・2026-12-17）：
// 今と同じ場所を指すリンクは、履歴を増やさず置き換える（増やすと、札〔usePlaceTicket〕が「移った」と数え、
// 返事を待つ操作の結果が、同じ画面にいるのに離れたあとの知らせの枠へ回ってしまう）。ほかの場所なら履歴に 1 つ足す。

function setup(at: string) {
  const router = createMemoryRouter(
    [
      { path: '/', element: <OnceLink to="/">最初の画面へ</OnceLink> },
      { path: '/login', element: <OnceLink to="/">最初の画面へ</OnceLink> },
    ],
    { initialEntries: [at] },
  )
  render(<RouterProvider router={router} />)
  return router
}

describe('OnceLink：同じ場所か、ほかの場所か', () => {
  it('今と同じ場所を指すリンク：置き換える（履歴は増えない。札は替わるが、戻る先は変わらない）', async () => {
    const user = userEvent.setup()
    const router = setup('/')
    await user.click(screen.getByRole('link', { name: '最初の画面へ' }))
    expect(router.state.historyAction).toBe('REPLACE')
    expect(router.state.location.pathname).toBe('/')
  })

  it('ほかの場所を指すリンク：履歴に 1 つ足す', async () => {
    const user = userEvent.setup()
    const router = setup('/login')
    await user.click(screen.getByRole('link', { name: '最初の画面へ' }))
    expect(router.state.historyAction).toBe('PUSH')
    expect(router.state.location.pathname).toBe('/')
  })
})
