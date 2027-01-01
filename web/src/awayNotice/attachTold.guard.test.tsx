// 「添付していません」が 2 件並んでも、「閉じる」の 0.5 秒の待ち（L-203）が終わって押せる。
// 2 件が同じ鍵だと、待ちの仕組みが「別の知らせに替わった」と数え続けて、いつまでも閉じられない。
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tellNotAttached } from '../lib/attachTold.ts'
import { setArmMsForTest } from '../lib/useArmed.ts'
import { AwayNoticeFrame } from './AwayNoticeProvider.tsx'

const USER = 1

describe('「添付していません」が 2 件の時の「閉じる」', () => {
  beforeEach(() => {
    sessionStorage.clear()
    setArmMsForTest(50)
  })
  afterEach(() => setArmMsForTest(0))

  it('待ちが終わったら、2 件とも閉じられる', async () => {
    tellNotAttached(USER, ['a.png'], '#general')
    tellNotAttached(USER, ['b.png'], '#general')
    // 閉じたあとのフォーカスの行き先（画面の見出し）も置く。
    render(
      <main>
        <h1 tabIndex={-1}>画面の見出し</h1>
        <AwayNoticeFrame userId={USER} />
      </main>,
    )
    const user = userEvent.setup()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await user.click(screen.getAllByRole('button', { name: '閉じる' })[0])
    expect(screen.queryByText(/a\.png/)).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText(/b\.png/)).toBeNull()
  })
})
