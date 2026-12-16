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

// 画像を大きく見る幕のまね：部品は残ったまま、出すものがなくなる（画像が外された）と何も描かない。
let shownCtl: (v: boolean) => void
function Shown() {
  const [shown, setShown] = useState(true)
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    shownCtl = setShown
  }, [])
  useInertOutside(ref, shown)
  return (
    <main>
      <button type="button">後ろのボタン</button>
      {shown && (
        <div ref={ref} role="dialog" aria-label="幕">
          中
        </div>
      )}
    </main>
  )
}

describe('useInertOutside の enabled', () => {
  it('部品が残ったまま窓を描かなくなったら（enabled が false）、すぐ inert を外す（窓がないのに後ろが押せない、を残さない）', () => {
    render(<Shown />)
    expect(screen.getByRole('button', { name: '後ろのボタン' }).closest('[inert]')).not.toBeNull()
    act(() => shownCtl(false))
    expect(inertLeft()).toBe(0)
  })
})

// 確かめの道具（reachableOutside）自身のテスト：見落とすと、上のテストが何も確かめずに通ってしまう。
describe('reachableOutside（確かめの道具）', () => {
  const build = (html: string) => {
    document.body.innerHTML = html
    return document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement
  }

  it('窓の外の文字・押せるもの・名前つきの画像を見つける', () => {
    const dialog = build('<p>外の文</p><img alt="外の絵"><div tabindex="0"></div><div role="dialog">中</div>')
    expect(reachableOutside(dialog).length).toBe(3)
  })

  it('窓そのもの、または窓へ続く道が inert なら、見つける（窓の中まで押せなくなるため）', () => {
    expect(reachableOutside(build('<div role="dialog" inert>中</div>')).length).toBeGreaterThan(0)
    expect(reachableOutside(build('<section inert><div role="dialog">中</div></section>')).length).toBeGreaterThan(0)
  })

  it('外が全部 inert の中なら、何も見つけない', () => {
    const dialog = build('<section inert><p>外の文</p><button>外</button></section><div role="dialog">中</div>')
    expect(reachableOutside(dialog)).toEqual([])
    document.body.innerHTML = ''
  })
})
