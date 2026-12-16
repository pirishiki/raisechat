/* oxlint-disable react/only-export-components */
import { act, render, screen } from '@testing-library/react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { useInertOutside } from './lib/useInertOutside.ts'
import { inertLeft, reachableOutside } from './test/helpers.tsx'

// 後ろを暗くした窓を開いている間、窓のほかの画面を inert にする部品 useInertOutside のテスト（U-05 ⑥・Q-336）。
// 4 つの窓（削除の窓・メンバーの窓・「DM を始める」の窓・画像を大きく見る幕）の画面のテストは、それぞれのファイルにある。
// ここでは、部品だけで決まること（あとから足された要素・窓の上の窓・閉じたら残さない）を見る。

function Dialog({ name, children }: { name: string; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useInertOutside(ref)
  return (
    <div ref={ref} role="dialog" aria-label={name}>
      <button type="button">{name}の中のボタン</button>
      {children}
    </div>
  )
}

// 使う側のまね：窓の外に、いくつかの段（見出し・一覧・入力欄）があり、窓は段の奥にある。
let ctl: { setOpen: (v: boolean) => void; setInner: (v: boolean) => void; setExtra: (n: number) => void }

function Host() {
  const [open, setOpen] = useState(false)
  const [inner, setInner] = useState(false)
  const [extra, setExtra] = useState(0)
  // 画面を変える手をテストの側に渡す（setState の手は変わらないので、出したときに 1 回だけ）。
  useLayoutEffect(() => {
    ctl = { setOpen, setInner, setExtra }
  }, [])
  return (
    <main>
      <h1>会話の名前</h1>
      <section>
        <ul>
          <li>
            <button type="button">メッセージ 1</button>
          </li>
        </ul>
        <div className="layer">
          {open && (
            <Dialog name="外の窓">
              {inner && <Dialog name="中の窓" />}
              <p>外の窓の文</p>
            </Dialog>
          )}
        </div>
        {/* 窓を開いている間に、窓へ続く道の段に、あとから足される要素 */}
        {Array.from({ length: extra }, (_, i) => (
          <p key={i}>あとから足された文 {i + 1}</p>
        ))}
      </section>
      <textarea aria-label="入力欄" />
    </main>
  )
}

describe('useInertOutside（U-05 ⑥・Q-336）', () => {
  it('開いている間、窓の外の文字と押せるものは、全部 inert の中。閉じたら inert は残らない', () => {
    render(<Host />)
    act(() => ctl.setOpen(true))
    expect(reachableOutside(screen.getByRole('dialog', { name: '外の窓' }))).toEqual([])

    act(() => ctl.setOpen(false))
    expect(inertLeft()).toBe(0)
  })

  it('開いている間に、窓へ続く道の段へあとから足された要素も、inert になる', async () => {
    render(<Host />)
    act(() => ctl.setOpen(true))
    act(() => ctl.setExtra(2))
    // 足されたことの知らせ（MutationObserver）は、書き直しのあとに届く。
    await act(async () => {
      await Promise.resolve()
    })
    expect(reachableOutside(screen.getByRole('dialog', { name: '外の窓' }))).toEqual([])
    expect(screen.getByText('あとから足された文 2').closest('[inert]')).not.toBeNull()

    act(() => ctl.setOpen(false))
    expect(inertLeft()).toBe(0)
  })

  it('窓の上に窓を開くと、下の窓も inert。上の窓を閉じたら、下の窓だけが戻り、後ろの画面は inert のまま', () => {
    render(<Host />)
    act(() => ctl.setOpen(true))
    act(() => ctl.setInner(true))
    const inner = screen.getByRole('dialog', { name: '中の窓' })
    expect(reachableOutside(inner)).toEqual([])
    expect(screen.getByText('外の窓の文').closest('[inert]')).not.toBeNull()

    act(() => ctl.setInner(false))
    const outer = screen.getByRole('dialog', { name: '外の窓' })
    expect(screen.getByText('外の窓の文').closest('[inert]')).toBeNull()
    expect(reachableOutside(outer)).toEqual([])

    act(() => ctl.setOpen(false))
    expect(inertLeft()).toBe(0)
  })
})
