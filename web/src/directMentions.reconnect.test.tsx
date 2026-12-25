import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { findRowWith, jiro, makeWorld, me, mk, openConversation, saburo, suggestTexts } from './test/mentionWorld.tsx'
import { findThreadColumn, threadColumn } from './test/threadWorld.tsx'

// つなぎ直したあとの、@ の候補の読み直し（L-93）：メッセージの入力欄のほかの、候補が出る欄。
// 名前の終わりは、場面の一覧（docs/matrix-direct-reads.md）の表の行の番号。
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

const sanae = { id: 8, login_id: 'sanae', display_name: '田中 早苗' }
async function hello() {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => lastSocket().serverHello())
}
// 切れている間に、1 人入った。
function joinedWhileAway(w: ReturnType<typeof makeWorld>) {
  act(() => lastSocket().serverClose(1006))
  w.members[7] = [me, jiro, saburo, sanae]
  act(() => void window.dispatchEvent(new Event('online')))
  act(() => lastSocket().serverHello())
}

describe('@ の候補が出る、ほかの欄', () => {
  it('スレッドの返信の欄で候補を出したまま切れても、つなぎ直すと、入った人が候補に出る/M5', async () => {
    const w = makeWorld({ msgs: { 7: [mk(1, jiro, { body: '親の文' })] } })
    await openConversation('/w/3/c/7?thread=1')
    await hello()
    await findThreadColumn()
    const box = await within(threadColumn()).findByRole('textbox', { name: '返信' })
    await userEvent.type(box, '@sa')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    joinedWhileAway(w)
    await waitFor(() => expect(suggestTexts()).toHaveLength(2))
    expect(box).toHaveValue('@sa')
  })

  it('編集の欄で候補を出したまま切れても、つなぎ直すと、入った人が候補に出る。編集は続く/M6', async () => {
    const w = makeWorld({ msgs: { 7: [mk(1, me, { body: '自分の文' })] } })
    await openConversation()
    await hello()
    const row = await findRowWith('自分の文')
    await userEvent.hover(row)
    await userEvent.click(await within(row).findByRole('button', { name: '編集' }))
    const box = await within(row).findByRole('textbox')
    await userEvent.clear(box)
    await userEvent.type(box, '@sa')
    await waitFor(() => expect(suggestTexts()).toHaveLength(1))
    joinedWhileAway(w)
    await waitFor(() => expect(suggestTexts()).toHaveLength(2))
    expect(screen.getByDisplayValue('@sa')).toBe(box)
  })
})
