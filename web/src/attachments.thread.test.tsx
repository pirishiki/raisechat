import { fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { FakeXHR, att, file, fileInput, installBrowserStubs, isInert, previewNames, removeButton } from './test/attachWorld.tsx'
import { renderApp } from './test/helpers.tsx'
import {
  findReplyBox,
  mainItems,
  mainRowWith,
  makeThreadWorld,
  openThread,
  threadColumn,
  trange,
} from './test/threadWorld.tsx'

// 「かたまり 14：添付（画像・動画）」の画面のテスト（その 4：スレッドの返信の入力欄）。
// 設計書（features.md の F-16「付けられる場所」「アップロードできる人」、F-14）だけを根拠に書いている。作った側のプログラムは見ていない。
// 場面の番号（[T1] など）は、報告の「場面の一覧」の表と同じ。

beforeEach(() => {
  resetAttachmentUploadsForTest()
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
  FakeXHR.instances = []
  // 添付の見本の店は、setup.ts が画面を片づけたあとにリセットする（ここで先に消すと、見本の「×」にあったフォーカスが
  // 消えたものとして、フォーカスの迷子の見張りに数えられるため）。
})

async function openThreadOf2() {
  const user = userEvent.setup()
  const w = makeThreadWorld({ messages: trange(1, 3) })
  installBrowserStubs()
  renderApp('/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await openThread(user, mainRowWith('本文2'))
  await findReplyBox()
  return { user, w }
}

describe('スレッドの返信の入力欄に添付する（F-16「付けられる場所」「アップロードできる人」）', () => {
  it('[T1] 返信の入力欄にも「ファイルを添付」があり、選ぶと、親のある会話へのアップロードが始まる。見本が出て、終わるまで「送信」は押せない', async () => {
    await openThreadOf2()
    const col = threadColumn()
    expect(within(col).getByRole('button', { name: 'ファイルを添付' })).toBeInTheDocument()

    fireEvent.change(fileInput(col), { target: { files: [file('reply.png', 'image/png')] } })

    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    const x = FakeXHR.instances[0] as FakeXHR
    expect(x.url.split('?')[0]).toBe('/api/workspaces/3/conversations/7/attachments')
    expect(x.fileName).toBe('reply.png')
    expect(x.headers['x-raisechat-user']).toBe('1')
    expect(previewNames(col)).toEqual(['reply.png'])
    expect(isInert(within(col).getByRole('button', { name: '送信' }))).toBe(true)
    expect(within(col).getByText('アップロードが終わると送信できます。')).toBeInTheDocument()
  })

  it('[T2] 返信は、本文と一緒に attachment_ids と親の番号（parent_id）を送る。本文が空でも、添付があれば送れる', async () => {
    const { user, w } = await openThreadOf2()
    const col = threadColumn()
    fireEvent.change(fileInput(col), { target: { files: [file('reply.png', 'image/png')] } })
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    const a = att(500, 'reply.png', { size_bytes: 8 })
    FakeXHR.instances[0]?.respond(201, { attachment: a })
    await waitFor(() => expect(isInert(within(col).getByRole('button', { name: '送信' }))).toBe(false))

    await user.click(within(col).getByRole('button', { name: '送信' }))

    await waitFor(() => expect(w.posts()).toHaveLength(1))
    expect(w.posts()[0]).toMatchObject({ parent_id: 2 })
    expect((w.posts()[0] as unknown as { attachment_ids: number[] }).attachment_ids).toEqual([500])
  })

  it('[T3] 返信の見本の「×」で外せる。アップロードの途中なら、やめる', async () => {
    const { user } = await openThreadOf2()
    const col = threadColumn()
    fireEvent.change(fileInput(col), { target: { files: [file('reply.png', 'image/png')] } })
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))

    await user.click(removeButton('reply.png', col))

    expect(FakeXHR.instances[0]?.aborted).toBe(true)
    expect(previewNames(col)).toEqual([])
    // 1 つだけの見本を外したので、フォーカスは返信の入力欄へ（F-16「押したものが消えるとき」）。
    await waitFor(() => expect(within(col).getByRole('textbox', { name: '返信' })).toHaveFocus())
  })
})
