// 窓の形と、窓の中の失敗の置き場（画面設計書 4.8「窓の形と、窓の中の失敗の置き場」。L-203 の K3〜K5・K16・K25・残52）。
// 本当の大きさ・送りは jsdom で測れないので、try/l203-dialog.mjs がブラウザーで見る。ここは、並び・受けない間・Tab・縮めない、の決まり。
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmBox } from '../components/ConfirmBox.tsx'
import { realArmTime } from '../test/armTime.ts'
import { AwayNoticeContext } from './context.ts'
import { FailureTray } from './FailureTray.tsx'
import { NoticeStore } from './store.ts'

const text = (reason: string) => ({ place: '#甲 の', head: 'メッセージを削除できませんでした。', reason, tail: null })

function open() {
  const store = new NoticeStore()
  render(
    <MemoryRouter>
    <AwayNoticeContext.Provider value={store}>
      <ConfirmBox
        open
        form="dialog"
        question="消しますか？"
        actLabel="削除する"
        onAct={() => {}}
        onClose={() => {}}
        onMoveFocusLost={() => {}}
        returnFocus={() => null}
        below={<FailureTray match="delete:" focusAfter={() => screen.getByRole('button', { name: '削除する' }).focus()} />}
      />
    </AwayNoticeContext.Provider>
    </MemoryRouter>,
  )
  const tray = document.querySelector('.dialog-tray') as HTMLElement
  const fail = (key: string, reason: string) => {
    const op = store.begin(key, '', false)
    act(() => store.fail(op, text(reason)))
    return op
  }
  const closes = () => within(tray).queryAllByRole('button', { name: '閉じる' })
  return { store, tray, fail, closes }
}

// 置き場の高さの偽物（中身の高さ・見えている高さ）。
let full = 0
let seen = 0
beforeEach(() => {
  full = seen = 0
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('.dialog-tray') ? full : 0
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('.dialog-tray') ? seen : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('.dialog-tray') ? seen : 0
  })
})

describe('確かめの窓の、失敗の置き場', () => {
  it('ボタンより下に出る（上に足すと、ボタンが下がる。K25）', () => {
    const w = open()
    w.fail('delete:1', '理由1')
    const act1 = screen.getByRole('button', { name: '削除する' })
    expect(act1.compareDocumentPosition(screen.getByRole('alert')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 窓の中には「どこの」を付けない。
    expect(screen.getByRole('alert')).toHaveTextContent('メッセージを削除できませんでした。理由1')
    expect(screen.getByRole('alert')).not.toHaveTextContent('#甲')
  })

  it('新しい文が足されたら終わりまで送る。「閉じる」で減った時・理由だけ替わった時は、送らない', () => {
    const w = open()
    full = 300
    seen = 100
    w.fail('delete:1', '理由1')
    expect(w.tray.scrollTop).toBe(300)
    w.tray.scrollTop = 20
    full = 400
    const op = w.fail('delete:2', '理由2')
    expect(w.tray.scrollTop).toBe(400)
    w.tray.scrollTop = 20
    act(() => w.store.revise(op, '直した理由'))
    fireEvent.click(w.closes()[0])
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(w.tray.scrollTop).toBe(20)
  })

  it('一度広がったら、縮めない（文を閉じても・頼み直しても、下の物が動かない。Q-1036）', () => {
    const w = open()
    expect(w.tray.style.getPropertyValue('--tray-kept')).toBe('')
    seen = 90
    w.fail('delete:1', '理由1')
    expect(w.tray.style.getPropertyValue('--tray-kept')).toBe('90px')
    seen = 40
    act(() => void w.store.begin('delete:1', '', false))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(w.tray.style.getPropertyValue('--tray-kept')).toBe('90px')
  })

  it('送れる時だけ Tab で止まり、名前が付く。折り返しは、最後の物から最初へ・最初から最後へ（K16）', async () => {
    const user = userEvent.setup()
    const w = open()
    seen = full = 50
    w.fail('delete:1', '理由1')
    expect(screen.queryByRole('region', { name: '失敗の知らせ' })).toBeNull()
    expect(w.tray).toHaveAttribute('tabindex', '-1')
    full = 300
    w.fail('delete:2', '理由2')
    const region = screen.getByRole('region', { name: '失敗の知らせ' })
    const first = screen.getByRole('button', { name: '削除する' })
    act(() => first.focus())
    await user.tab()
    expect(screen.getByRole('button', { name: 'やめる' })).toHaveFocus()
    await user.tab()
    expect(region).toHaveFocus()
    await user.tab()
    await user.tab()
    expect(w.closes()[1]).toHaveFocus()
    await user.tab()
    expect(first).toHaveFocus()
    await user.tab({ shift: true })
    expect(w.closes()[1]).toHaveFocus()
  })
})

describe('置き場の「閉じる」を受けない 0.5 秒', () => {
  realArmTime()
  const tap = (el: HTMLElement) => fireEvent.click(el, { detail: 1 })
  const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
  beforeEach(() => void vi.useFakeTimers())

  it('出てすぐは受けない。下へも通さない（窓の下の端の「閉じる」に届いて、窓ごと閉じないように）', () => {
    const w = open()
    w.fail('delete:1', '理由1')
    expect(w.closes()[0].parentElement).toHaveClass('away-notice-held')
    expect(w.closes()[0].parentElement).not.toHaveClass('away-notice-fresh')
    pass(499)
    tap(w.closes()[0])
    expect(w.closes()).toHaveLength(1)
    pass(1)
    tap(w.closes()[0])
    expect(w.closes()).toHaveLength(0)
    vi.useRealTimers()
  })

  it('残52：ログインの確かめ直しで理由が差しかわって「閉じる」が動いたら、数え直す', () => {
    const w = open()
    const op = w.fail('delete:1', 'ログインが切れています。')
    pass(600)
    // 理由が長くなって、「閉じる」が下がった。
    const real = Element.prototype.getBoundingClientRect
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.matches('.dialog-tray .away-notice button') ? new DOMRect(0, 140, 60, 30) : real.call(this)
    })
    act(() => w.store.revise(op, 'ログインの状態を確かめられませんでした。画面が切り替わらないときは、読み込み直してください。'))
    tap(w.closes()[0])
    expect(w.closes()).toHaveLength(1)
    pass(500)
    tap(w.closes()[0])
    expect(w.closes()).toHaveLength(0)
    vi.useRealTimers()
  })
})

describe('窓の形（CSS）', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const bodyOf = (selector: string) =>
    Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      .filter((m) => m[1].trim() === selector)
      .map((m) => m[2])
      .join(';')

  it('幕は上の端に寄せる（Q-1035）。窓は、余白と枠線も入れて見えている高さに収める（K5）', () => {
    expect(bodyOf('.dialog-backdrop')).toMatch(/align-items:\s*flex-start/)
    expect(bodyOf('.dialog')).toMatch(/box-sizing:\s*border-box/)
    expect(bodyOf('.dialog')).toMatch(/max-height:[^;]*--app-height/)
  })
  it('送るのは一覧だけ（最低 2 行分）。置き場は縮まず、上限は 3 割（K3）', () => {
    expect(bodyOf('.dialog-list')).toMatch(/flex:\s*0 1 auto/)
    expect(bodyOf('.dialog-list:has(li + li)')).toMatch(/min-height:\s*6rem/)
    expect(bodyOf('.dialog-tray')).toMatch(/flex:\s*none/)
    expect(bodyOf('.dialog-tray')).toMatch(/max-height:\s*calc\(var\(--app-height, 100vh\) \* 0\.3\)/)
    expect(bodyOf('.dialog-tray')).toMatch(/min-height:[^;]*--tray-kept/)
  })
})
