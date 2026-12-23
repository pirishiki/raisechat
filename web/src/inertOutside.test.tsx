/* oxlint-disable react/only-export-components */
import { act, cleanup, fireEvent, render as plainRender, screen } from '@testing-library/react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { MemoryRouter } from 'react-router'
import { useInertOutside } from './lib/useInertOutside.ts'
import userEvent from '@testing-library/user-event'
import { allowInertBreak, finishInertWatch, inertLeft, reachableOutside, startInertWatch } from './test/inertWatch.ts'

// 後ろを暗くした窓を開いている間、窓のほかの画面を inert にする部品 useInertOutside のテスト（U-05 ⑥・Q-336）。
// 4 つの窓（削除の窓・メンバーの窓・「DM を始める」の窓・画像を大きく見る幕）の画面のテストは、それぞれのファイルにある。
// ここでは、部品だけで決まること（あとから足された要素・窓の上の窓・閉じたら残さない）を見る。

// 部品は「画面ごと移ったか」を見るので、ルーターの中で出す。
const render = (ui: ReactNode) => plainRender(ui, { wrapper: MemoryRouter })

function Dialog({ name, children }: { name: string; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useInertOutside(ref)
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label={name}>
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
        <div ref={ref} role="dialog" aria-modal="true" aria-label="幕">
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
// 画面（document.body）には付けない入れ物で作る（付けると、テストの間ずっとの見張りが、作りかけの形を決まり破りと見るため）。
describe('reachableOutside（確かめの道具）', () => {
  const build = (html: string) => {
    const root = document.createElement('div')
    root.innerHTML = html
    return { root, dialog: root.querySelector<HTMLElement>('[aria-modal]') as HTMLElement }
  }
  const leaks = (html: string) => {
    const { root, dialog } = build(html)
    return reachableOutside(dialog, root)
  }
  const DIALOG = '<div role="dialog" aria-modal="true">中</div>'

  it('窓の外の文字・押せるもの・名前や役だけのもの・あとで文字が入る枠を、1 つずつ見つける', () => {
    const outside = [
      '<p>外の文</p>',
      '<img alt="外の絵">',
      '<div tabindex="0"></div>',
      '<div role="button"></div>',
      '<div aria-labelledby="x"></div>',
      '<div aria-live="polite"></div>',
      '<label></label>',
      '<select></select>',
      '<canvas></canvas>',
      '<svg></svg>',
      '<iframe></iframe>',
      '<a href="#"></a>',
    ]
    expect(outside.filter((html) => leaks(html + DIALOG).length === 0)).toEqual([])
  })

  it('窓そのもの、または窓へ続く道が inert なら、見つける（窓の中まで押せなくなるため）', () => {
    expect(leaks('<div role="dialog" aria-modal="true" inert>中</div>').length).toBeGreaterThan(0)
    expect(leaks(`<section inert>${DIALOG}</section>`).length).toBeGreaterThan(0)
  })

  it('外が全部 inert の中なら、何も見つけない。窓へ続く道の入れ物（役や名前つき・tabindex -1）は漏れにしない', () => {
    expect(leaks(`<section inert><p>外の文</p><button>外</button></section>${DIALOG}`)).toEqual([])
    expect(leaks(`<main aria-label="会話" tabindex="-1"><section inert><p>外</p></section>${DIALOG}</main>`)).toEqual([])
  })

  it('窓へ続く道の入れ物が Tab で止まる（tabindex 0）なら、見つける', () => {
    expect(leaks(`<section tabindex="0">${DIALOG}</section>`).length).toBe(1)
  })
})

// テストの間ずっとの見張り（test/inertWatch.ts）自身のテスト：見張りが黙ると、決まり破りがどのテストでも通ってしまう。
// 決まり破りをわざと作り、見張りの記録を取り出して確かめる（取り出したら、見張りを始め直す）。
describe('窓の後ろを止める決まりの見張り（test/inertWatch.ts）', () => {
  const takeProblems = () => {
    const found = finishInertWatch()
    startInertWatch()
    return found ?? ''
  }

  it('inert の中へ focus() すると、フォーカスは動かず、記録される', () => {
    render(<Host />)
    act(() => ctl.setOpen(true))
    const inner = screen.getByRole('button', { name: '外の窓の中のボタン' })
    act(() => inner.focus())
    act(() => screen.getByRole('button', { name: 'メッセージ 1' }).focus())
    expect(screen.getByRole('button', { name: 'メッセージ 1' })).not.toHaveFocus()
    expect(inner).toHaveFocus()
    expect(takeProblems()).toContain('inert の中へ focus() した')
  })

  it('inert の中の要素は、押しても届かない', () => {
    let pressed = 0
    render(
      <main>
        <button type="button" onClick={() => (pressed += 1)}>
          後ろ
        </button>
        <Dialog name="窓" />
      </main>,
    )
    fireEvent.click(screen.getByRole('button', { name: '後ろ' }))
    expect(pressed).toBe(0)
  })

  it('inert の中の要素は、user-event で押しても・乗せても・打っても届かない（本物と同じ）', async () => {
    const user = userEvent.setup()
    const got: string[] = []
    render(
      <main>
        <button type="button" onClick={() => got.push('click')} onMouseEnter={() => got.push('enter')} onPointerMove={() => got.push('move')}>
          後ろ
        </button>
        <input aria-label="後ろの欄" onKeyDown={() => got.push('key')} onInput={() => got.push('input')} />
        <Dialog name="窓" />
      </main>,
    )
    await user.click(screen.getByRole('button', { name: '後ろ' }))
    await user.hover(screen.getByRole('button', { name: '後ろ' }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: '後ろの欄' }), { key: 'a' })
    fireEvent.input(screen.getByRole('textbox', { name: '後ろの欄' }), { target: { value: 'a' } })
    expect(got).toEqual([])
  })

  it('窓が 2 つあって、いちばん上の窓（あとに出た窓）が inert なら、記録される', async () => {
    render(
      <main>
        <div role="dialog" aria-modal="true" aria-label="下の窓">
          下
        </div>
      </main>,
    )
    await act(async () => {
      await Promise.resolve()
    })
    // あとから出た窓が、誤って inert になった（下の窓は inert でないので「窓がないのに inert」では見つからない）。
    const top = document.createElement('div')
    top.setAttribute('role', 'dialog')
    top.setAttribute('aria-modal', 'true')
    top.setAttribute('inert', '')
    top.textContent = '上'
    await act(async () => {
      document.body.append(top)
      await Promise.resolve()
    })
    expect(takeProblems()).toContain('いちばん上の窓')
    top.remove()
    cleanup()
  })

  it('わざと外す理由（allowInertBreak）を書いたテストでは、記録があっても落とさない', () => {
    finishInertWatch()
    startInertWatch()
    allowInertBreak('見張りの道を確かめるため')
    render(<main><p inert>残った</p></main>)
    expect(finishInertWatch()).toBeNull()
    startInertWatch()
    cleanup()
  })

  it('窓がないのに inert が残ると、記録される', async () => {
    render(<main><p inert>残った</p></main>)
    await act(async () => {
      await Promise.resolve()
    })
    expect(takeProblems()).toContain('inert が残った')
    cleanup()
  })

  it('窓の後ろに、inert の外のものがあると、記録される', async () => {
    render(
      <main>
        <p>後ろの文</p>
        <div role="dialog" aria-modal="true" aria-label="付け忘れた窓">
          中
        </div>
      </main>,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(takeProblems()).toContain('後ろの文')
    cleanup()
  })
})

// 見張りを外した所（allowInertBreak を呼んだテスト）の表は test/inertBreaks.ts。表と呼び出しの数の突き合わせは rules.test.ts
// （テストのファイルは、自分自身をファイルの一覧に入れられないため）。

describe('窓の後ろを止める決まりの見張り（続き）', () => {
  const takeProblems = () => {
    const found = finishInertWatch()
    startInertWatch()
    return found ?? ''
  }

  it('見張りを外す理由が空なら、落とす', () => {
    expect(() => allowInertBreak('  ')).toThrow('理由')
  })

  it('じかに付けた mouseenter・pointerenter（React を通さない）も、inert の中には届かない', () => {
    const got: string[] = []
    render(
      <main>
        <button type="button">後ろ</button>
        <Dialog name="窓" />
      </main>,
    )
    const back = screen.getByRole('button', { name: '後ろ' })
    back.addEventListener('mouseenter', () => got.push('mouseenter'))
    back.addEventListener('pointerenter', () => got.push('pointerenter'))
    back.dispatchEvent(new MouseEvent('mouseenter'))
    back.dispatchEvent(new MouseEvent('pointerenter'))
    expect(got).toEqual([])
  })

  it('inert の中の入力欄は、change・submit も届かない', () => {
    const got: string[] = []
    render(
      <main>
        <form
          aria-label="後ろの書く所"
          onSubmit={(e) => {
            e.preventDefault()
            got.push('submit')
          }}
        >
          <input aria-label="後ろの欄" onChange={() => got.push('change')} />
        </form>
        <Dialog name="窓" />
      </main>,
    )
    fireEvent.change(screen.getByRole('textbox', { name: '後ろの欄' }), { target: { value: 'a' } })
    fireEvent.submit(screen.getByRole('form', { name: '後ろの書く所' }))
    expect(got).toEqual([])
  })

  it('同じ窓に aria-modal を付け直したら、その窓がいちばん上になる（前の番号を残さない）', async () => {
    render(
      <main>
        <div role="dialog" aria-modal="true" aria-label="窓 1">
          1
        </div>
        <div role="dialog" aria-modal="true" aria-label="窓 2">
          2
        </div>
      </main>,
    )
    await act(async () => {
      await Promise.resolve()
    })
    takeProblems()
    const first = screen.getByRole('dialog', { name: '窓 1' })
    // 窓 1 を閉じて開き直した（同じ要素）。いま上は窓 1 なので、窓 1 が inert なら記録される。
    await act(async () => {
      first.setAttribute('aria-modal', 'false')
      await Promise.resolve()
    })
    await act(async () => {
      first.setAttribute('aria-modal', 'true')
      first.setAttribute('inert', '')
      await Promise.resolve()
    })
    expect(takeProblems()).toContain('いちばん上の窓')
    cleanup()
  })

  it('窓を開いたまま終わるテストは、決まりを守っていれば落とさない（テストの終わりの判定）', () => {
    render(<Host />)
    act(() => ctl.setOpen(true))
    expect(takeProblems()).toBe('')
  })
})
