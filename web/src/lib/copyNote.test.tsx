import { act, cleanup, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCopyNote } from './copyNote.ts'

// コピーできた時の小さい札（lib/copyNote.ts。L-203 の段 17・Q-1048）。final.md の表④「C12 コピーの小さい札」のマス。
// 本文・招待リンクの画面の中での動きは、rowMenu.matrix・inviteSettings のテストで見る。

const notes = () => [...document.querySelectorAll<HTMLElement>('.copy-note')]
const texts = () => notes().map((n) => n.textContent)
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

type Copied = ReturnType<ReturnType<typeof useCopyNote>>
let begin: () => Copied = () => () => {}
function Screen({ rows = ['a', 'b'] }: { rows?: string[] }) {
  const beginNote = useCopyNote()
  return (
    <ul ref={() => void (begin = beginNote)}>
      {rows.map((id) => (
        <li key={id} data-row={id} />
      ))}
    </ul>
  )
}
const row = (id: string) => () => document.querySelector<HTMLElement>(`[data-row="${id}"]`)
const press = () => {
  let copied: Copied = () => {}
  act(() => void (copied = begin()))
  return (id: string, text = `${id} をコピーしました`) => act(() => copied(text, row(id)))
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  document.body.replaceChildren()
})

describe('コピーの小さい札', () => {
  it('できたら 1 つ出て、少しでひとりでに消える。読み上げの欄を先に置き、あとから文を入れる', async () => {
    render(<StrictMode><Screen /></StrictMode>)
    press()('a')
    expect(texts()).toEqual([''])
    expect(notes()[0]).toHaveAttribute('role', 'status')
    await later(100)
    expect(texts()).toEqual(['a をコピーしました'])
    await later(1900)
    expect(notes()).toHaveLength(1)
    await later(100)
    expect(notes()).toEqual([])
  })
  it('画面の中身には足さない（下の物が動かない）', async () => {
    const { container } = render(<Screen />)
    const before = container.innerHTML
    press()('a')
    await later(100)
    expect(container.innerHTML).toBe(before)
  })
  it('次のコピーを押すと前の札は消え、できたら差しかわる（2 回目も、作り直して読み上げる）', async () => {
    render(<Screen />)
    press()('a')
    await later(1500)
    const first = notes()[0]
    const second = press()
    expect(notes()).toEqual([])
    second('a')
    await later(100)
    expect(texts()).toEqual(['a をコピーしました'])
    expect(notes()[0]).not.toBe(first)
    // 前の札の時計で、新しい札を早く消さない。
    await later(1500)
    expect(notes()).toHaveLength(1)
  })
  it('返事が前後した：あとから押した方の札を、前に押した方で差しかえない', async () => {
    render(<Screen />)
    const [a, b] = [press(), press()]
    b('b')
    a('a')
    await later(100)
    expect(texts()).toEqual(['b をコピーしました'])
  })
  it('あとから押した方が失敗した：前に押した方ができたら、その札を出す', async () => {
    render(<Screen />)
    const [a] = [press(), press()]
    a('a')
    await later(100)
    expect(texts()).toEqual(['a をコピーしました'])
  })
  it('ほかの所を押しても、消えない・出なくならない', async () => {
    render(<Screen />)
    const waiting = press()
    act(() => document.body.click())
    waiting('a')
    await later(100)
    act(() => document.body.click())
    expect(texts()).toEqual(['a をコピーしました'])
  })

  const leaves: [string, (view: ReturnType<typeof render>) => void][] = [
    ['画面を移る（部品が外れる）', (v) => v.unmount()],
    ['同じ画面のまま「戻る」「進む」で場所が変わる', () => act(() => void window.dispatchEvent(new PopStateEvent('popstate')))],
    ['相手の行がなくなる', (v) => v.rerender(<Screen rows={['b']} />)],
  ]
  it.each(leaves)('%s と、消える', async (_, leave) => {
    const view = render(<Screen />)
    press()('a')
    await later(100)
    leave(view)
    expect(notes()).toEqual([])
  })
  it.each(leaves)('返事を待つ間に、%s と、あとから出さない（H3）', async (_, leave) => {
    const view = render(<Screen />)
    const waiting = press()
    leave(view)
    waiting('a')
    await later(200)
    expect(notes()).toEqual([])
  })
  it('ほかの画面の部品が外れても、いま出ている札は消さない', async () => {
    const other = render(<Screen />)
    render(<Screen rows={['c']} />)
    press()('c')
    await later(100)
    other.unmount()
    expect(texts()).toEqual(['c をコピーしました'])
  })
  it('後ろを暗くした窓が開いていれば、窓の中に出す（窓の外は読み上げに届かない）', async () => {
    render(<Screen />)
    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    press()('a')
    await later(100)
    expect(dialog.querySelector('.copy-note')).toHaveTextContent('a をコピーしました')
  })
  it('場所の計算ができなくても、札は出る', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<Screen />)
    const copied = press()
    copied('a')
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => { throw new Error('x') })
    await later(100)
    expect(texts()).toEqual(['a をコピーしました'])
    vi.restoreAllMocks()
  })
})
