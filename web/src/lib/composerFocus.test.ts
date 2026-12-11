import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearComposerFocus, requestComposerFocus, showComposerFor, wantsComposerFocus } from './composerFocus.ts'

// DM を開いたあとの「入力欄へフォーカスを置いて」という頼み（画面設計書の S-05「DM を始める」「DM の相手がいなくなった」）。
// 期限の 10 秒は、ほかの場所のフォーカスを奪わないためのもの。どこにもフォーカスがないときは、過ぎても有効にする。

afterEach(() => {
  clearComposerFocus()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('入力欄へのフォーカスの頼み', () => {
  it('10 秒の間は、頼んだ会話だけで有効。ほかの会話では無効', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000)
    requestComposerFocus(5)
    expect(wantsComposerFocus(5)).toBe(true)
    expect(wantsComposerFocus(6)).toBe(false)
  })

  it('10 秒を過ぎたら、フォーカスがほかの所にあるときは無効（奪わない）', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    requestComposerFocus(5)
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    now.mockReturnValue(1_000 + 10_000)
    expect(wantsComposerFocus(5)).toBe(false)
  })

  it('10 秒を過ぎても、フォーカスがどこにもない（画面の地）ときは有効（行き場のないままにしない）', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    requestComposerFocus(5)
    ;(document.activeElement as HTMLElement | null)?.blur()
    now.mockReturnValue(1_000 + 60_000)
    expect(document.activeElement).toBe(document.body)
    expect(wantsComposerFocus(5)).toBe(true)
  })

  it('期限が過ぎて、フォーカスがほかの所にあったら捨てる。あとでフォーカスがどこにもなくなっても、もう無効', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    requestComposerFocus(5)
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    now.mockReturnValue(1_000 + 10_000)
    expect(wantsComposerFocus(5)).toBe(false)
    other.blur()
    expect(document.activeElement).toBe(document.body)
    expect(wantsComposerFocus(5)).toBe(false)
  })

  it('その会話の列が 1 つもなくなったら、少しあとで捨てる。ほかの会話あての頼みは残す', async () => {
    requestComposerFocus(5)
    const stop = showComposerFor(5)
    stop()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(wantsComposerFocus(5)).toBe(false)

    requestComposerFocus(6)
    const stop5 = showComposerFor(5)
    stop5()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(wantsComposerFocus(6)).toBe(true)
  })

  it('同じ会話の列が 2 つ出ていて、片方だけ外したときは、捨てない', async () => {
    requestComposerFocus(5)
    const one = showComposerFor(5)
    const two = showComposerFor(5)
    one()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(wantsComposerFocus(5)).toBe(true)
    two()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(wantsComposerFocus(5)).toBe(false)
  })

  it('外してすぐ付け直した（開発用の画面のお試し・別の部品で付け直し）ときは、捨てない', async () => {
    requestComposerFocus(5)
    const first = showComposerFor(5)
    first()
    const again = showComposerFor(5)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(wantsComposerFocus(5)).toBe(true)
    again()
  })

  it('ほかの会話の列が出たとき、期限の過ぎた頼みは捨てる（頼んだ会話が一度も出ないまま、ほかへ移った）', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    requestComposerFocus(5)
    now.mockReturnValue(1_000 + 10_000)
    const stop = showComposerFor(6)
    expect(wantsComposerFocus(5)).toBe(false)
    stop()
  })

  it('済ませたら、もう無効', () => {
    requestComposerFocus(5)
    clearComposerFocus()
    expect(wantsComposerFocus(5)).toBe(false)
  })
})
