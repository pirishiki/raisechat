import { fireEvent, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { readMessageDraft } from './lib/messageDrafts.ts'
import { FakeXHR, file, makeAttachWorld, previewNames, removeButton, selectFiles, waitUploads } from './test/attachWorld.tsx'
import { findBox, settle } from './test/editWorld.tsx'
import { renderApp, returnToTab } from './test/helpers.tsx'
import { interruptInput } from './test/interrupt.ts'

// 添付を付ける道（貼りつける・落とす・選ぶ）と、添付の進みが、返事や入力と重なる場面（L-128）。
// テストの名前の終わりは、場面の一覧（docs/matrix-keep-input.md）のマスの名前。

beforeEach(() => {
  resetAttachmentUploadsForTest()
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
})

async function open() {
  const aw = makeAttachWorld()
  renderApp('/w/3/c/7')
  const box = (await findBox()) as HTMLTextAreaElement
  fireEvent.input(box, { target: { value: '添える文' } })
  await settle()
  return { aw, box }
}

// 返事（窓に戻った読み直し）が着いたあと、添付の頼みは 1 回で、欄と書きかけの文は変わらない。
async function onlyOneAttached(box: HTMLTextAreaElement, name: string) {
  await returnToTab()
  await waitUploads(1)
  await settle()
  expect(FakeXHR.instances).toHaveLength(1)
  expect(previewNames()).toEqual([name])
  expect(box.value).toBe('添える文')
  expect(readMessageDraft(1, 7).body).toBe('添える文')
}

describe('添付：返事と重なる', () => {
  it('画像を貼りつけて返事が着いても、添付は 1 つで、欄の文は変わらない /M4/K4', async () => {
    const { box } = await open()
    const f = file('pasted.png', 'image/png')
    box.focus()
    fireEvent.paste(box, { clipboardData: { files: [f], types: ['Files'], items: [{ kind: 'file', type: f.type, getAsFile: () => f }], getData: () => '' } })
    await onlyOneAttached(box, 'pasted.png')
  })

  it('ファイルを落として返事が着いても、添付は 1 つで、欄の文は変わらない /M5/K4', async () => {
    const { box } = await open()
    const f = file('drop.png', 'image/png')
    const dataTransfer = { files: [f], types: ['Files'], items: [{ kind: 'file', type: f.type, getAsFile: () => f }], dropEffect: 'copy', effectAllowed: 'all' }
    fireEvent.dragEnter(box, { dataTransfer })
    fireEvent.dragOver(box, { dataTransfer })
    fireEvent.drop(box, { dataTransfer })
    await onlyOneAttached(box, 'drop.png')
  })

  it('ファイルを選んで返事が着いても、添付の頼みは 1 回 /W1/K4', async () => {
    const { box } = await open()
    selectFiles([file('pick.png', 'image/png')])
    await onlyOneAttached(box, 'pick.png')
  })

  it('1 つ目の添付を取り消し、2 つ目の進みが変わるのと同時に入れた文は残る /W3/K1', async () => {
    const { box } = await open()
    selectFiles([file('a.png', 'image/png'), file('b.png', 'image/png')])
    await waitUploads(1)
    const cut = interruptInput(() => {
      const second = FakeXHR.instances[1]
      second?.progress(1, 2)
    })
    fireEvent.click(removeButton('a.png'))
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(2))
    fireEvent.input(box, { target: { value: '添える文と続き' } })
    await settle()
    expect(cut.count()).toBeGreaterThanOrEqual(1)
    expect(previewNames()).toEqual(['b.png'])
    expect(box.value).toBe('添える文と続き')
    expect(readMessageDraft(1, 7).body).toBe('添える文と続き')
  })
})
