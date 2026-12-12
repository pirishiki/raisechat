import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { FakeXHR, file, installBrowserStubs, selectFiles, waitUploads } from './test/attachWorld.tsx'
import { composer, makeWorld, openConversation, settle } from './test/mentionWorld.tsx'

// かたまり 13（メンション・@channel の確かめ）と 14（添付）をつないだ所のテスト。
// 設計書：features.md の F-16「送る前」（アップロードが終わるまで送れない）・A-10（@channel の確かめ）・Q-171。

const GROUP = '全員への通知の確かめ'

beforeEach(() => {
  resetAttachmentUploadsForTest()
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  FakeXHR.instances = []
})

// 6 人のチャンネルを開き、ファイルを 1 つ選んで、アップロードを始めたところまで。
async function openWithUpload() {
  const w = makeWorld({ memberCount: 6 })
  // makeWorld が fetch を差し替えたあとに、アップロードの偽物（XHR など）を置く。
  installBrowserStubs()
  await openConversation()
  selectFiles([file('pic.png', 'image/png')])
  await waitUploads(1)
  return { w, x: FakeXHR.instances[0] as FakeXHR }
}

it('[AM1] アップロードの途中は、@channel を含む文で Enter を押しても、確かめを出さない（送れないので。送りもしない）', async () => {
  const user = userEvent.setup()
  const { w } = await openWithUpload()
  composer().focus()
  await user.keyboard('@channel 見て')
  await user.keyboard('{Escape}')
  await user.keyboard('{Enter}')

  await settle(40)
  expect(screen.queryByRole('group', { name: GROUP })).not.toBeInTheDocument()
  expect(w.posts()).toHaveLength(0)
})

it('[AM2] アップロードが終わったら、@channel を含む文の「送信」で確かめが出て、「送る」で添付とメンションを一緒に送る', async () => {
  const user = userEvent.setup()
  const { w, x } = await openWithUpload()
  x.respond(201, {
    attachment: { id: 900, kind: 'image', content_type: 'image/png', size_bytes: 10, file_name: 'pic.png', width: 4, height: 4 },
  })
  composer().focus()
  await user.keyboard('@channel 見て')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.getByRole('button', { name: '送信' })).toBeEnabled())

  await user.click(screen.getByRole('button', { name: '送信' }))
  const group = await screen.findByRole('group', { name: GROUP })
  await user.click(within(group).getByRole('button', { name: '送る' }))

  await waitFor(() => expect(w.posts()).toHaveLength(1))
  const sent = w.posts()[0] as unknown as Record<string, unknown>
  expect(sent.attachment_ids).toEqual([900])
  expect(sent.mention_channel).toBe(true)
})
