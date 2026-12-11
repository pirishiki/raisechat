import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

// 読み取りの部品（react-markdown の既定の出口）が、ある本文のときだけ例外を投げるようにする。
// ほかのテストに mock が効かないよう、別ファイルにしている。
vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>()
  const Real = actual.default as unknown as (props: { children?: string }) => unknown
  return {
    ...actual,
    default: (props: { children?: string }) => {
      if (typeof props.children === 'string' && props.children.includes('爆発')) {
        throw new Error('読み取りの失敗（テスト用）')
      }
      return Real(props)
    },
  }
})

import { MessageBody } from './MessageBody.tsx'

describe('F. 失敗の受け止め役（Q-106・M5）', () => {
  it('F-1 読み取りが失敗した 1 件だけ、書いたとおりの文字で出て、隣は普通に出る', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { container } = render(
      <div>
        <MessageBody body={'**爆発** です'} />
        <MessageBody body={'**ふつう**'} />
      </div>,
    )
    spy.mockRestore()
    const bodies = container.querySelectorAll('.msg-body')
    expect(bodies).toHaveLength(2)
    // 失敗した本文：書いたとおり（** も残る）で、強調はできていない。
    expect(bodies[0].textContent).toBe('**爆発** です')
    expect(bodies[0].querySelector('strong')).toBeNull()
    // 隣：太字つきで普通に出る。
    expect(bodies[1].querySelector('strong')?.textContent).toBe('ふつう')
  })
})
