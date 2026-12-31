import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { browserBack, browserPush, currentLocation, returnToTab } from './test/helpers.tsx'
import { interruptInput } from './test/interrupt.ts'
import {
  GENERAL,
  RANDOM,
  SEARCH_URL,
  addMeetings,
  convSelect,
  makeSearchWorld,
  openSearch,
  searchButton,
  searchPath,
  selectedLabel,
  setupSearchSuite,
  settle,
  sidebarBox,
  userSelect,
  waitCards,
  wordsBox,
} from './test/searchWorld.tsx'

// 検索の画面の欄（選ぶ欄 2 つ・探す言葉・一覧の列の入口）が、返事と重なっても変わらないこと（L-128）。
// 割りこみは test/interrupt.ts のまね。テストの名前の終わりは、場面の一覧（docs/matrix-keep-input.md）のマスの名前。

setupSearchSuite()

function world() {
  const w = makeSearchWorld({ second: true })
  addMeetings(w, 3, RANDOM, '会議')
  return w
}
const answering = () => interruptInput(() => window.dispatchEvent(new Event('focus')))
const lastSearch = (w: ReturnType<typeof world>) => w.calls.map((c) => `${c.method} ${c.url}`).filter((c) => SEARCH_URL.test(c)).at(-1) ?? ''
const optionOf = (select: HTMLSelectElement, value: number) => [...select.options].find((o) => o.value === String(value))!

describe('検索の画面：返事と重なる', () => {
  it('返事の割りこみと同時に会話を選ぶと、選びが残り、同じ値で探す /W1/K2', async () => {
    const w = world()
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    const cut = answering()
    await userEvent.setup().selectOptions(convSelect(), optionOf(convSelect(), RANDOM))
    await settle()
    expect(cut.count()).toBeGreaterThan(0)
    expect(convSelect().value).toBe(String(RANDOM))
    fireEvent.click(searchButton())
    await waitFor(() => expect(lastSearch(w)).toContain(`conversation=${RANDOM}`))
  })

  it('返事を流しながら矢印キーで会話を選んでも、選びが残る /M1/K2', async () => {
    world()
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    answering()
    const select = convSelect()
    // jsdom の選ぶ欄は矢印キーで動かないので、ブラウザーがする分（次の選びにして input・change を出す）を起こす。
    const arrowDown = () => {
      const next = select.options[select.selectedIndex + 1]!.value
      fireEvent.keyDown(select, { key: 'ArrowDown' })
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, next)
      act(() => {
        select.dispatchEvent(new Event('input', { bubbles: true }))
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      return next
    }
    for (let i = 0; i < 3; i++) {
      const next = arrowDown()
      await returnToTab()
      await settle()
      expect(select.value).toBe(next)
    }
  })

  it('選んだあと別の条件で開き直すと、条件どおりの選びが出る /M9/K2', async () => {
    world()
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    await userEvent.setup().selectOptions(convSelect(), optionOf(convSelect(), RANDOM))
    await browserPush(searchPath({ q: '会議', conversation: GENERAL }))
    await settle()
    expect(convSelect().value).toBe(String(GENERAL))
    expect(selectedLabel(convSelect())).toContain('general')
    expect(selectedLabel(userSelect())).toBe('すべての人')
  })

  it('探す言葉を書き換えて探さずに「戻る」と、前の場所の条件が出る /G5', async () => {
    world()
    await openSearch(searchPath({ q: '会議' }))
    await browserPush(searchPath({ q: '資料' }))
    await settle()
    answering()
    fireEvent.input(wordsBox(), { target: { value: '打ちかけ' } })
    expect(wordsBox().value).toBe('打ちかけ')
    await browserBack()
    await settle()
    expect(wordsBox().value).toBe('会議')
  })

  it('一覧の列の探す欄に入れて Enter：入れた言葉で探し、欄は空になる /G13', async () => {
    const w = world()
    await openSearch('/w/3/search')
    const spy = vi.fn()
    answering()
    const user = userEvent.setup()
    const box = sidebarBox()
    fireEvent.input(box, { target: { value: '会議' } })
    await returnToTab()
    await settle()
    expect(box.value).toBe('会議')
    window.addEventListener('input', spy)
    box.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(currentLocation()).toContain('/search?q='))
    await waitFor(() => expect(lastSearch(w)).toContain(`q=${encodeURIComponent('会議')}`))
    window.removeEventListener('input', spy)
    expect(spy).not.toHaveBeenCalled()
    expect(screen.getByLabelText('メッセージを探す')).toHaveValue('')
  })
})
