import { waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { FakeXHR, file, makeAttachWorld, selectFiles, waitUploads } from './test/attachWorld.tsx'
import { findBox } from './test/editWorld.tsx'
import { currentLocation, renderApp } from './test/helpers.tsx'

// 設計書：features.md の C-11「開いたままの画面の人と、今ログインしている人が違う」。

beforeEach(() => {
  resetAttachmentUploadsForTest()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  FakeXHR.instances = []
  // 添付の見本の店は、setup.ts が画面を片づけたあとにリセットする（ここで先に消すと、見本の「×」にあったフォーカスが
  // 消えたものとして、フォーカスの迷子の見張りに数えられるため）。
})

it('[X1] アップロードが「ログインしている人が変わっています」（409 user_changed）で断られ、ログインもしていなければ、確かめ直して、ログインの画面へ移る（C-11）', async () => {
  const aw = makeAttachWorld()
  renderApp('/w/3/c/7')
  await findBox()
  selectFiles([file('who.png', 'image/png')])
  await waitUploads(1)
  aw.w.me = null

  ;(aw.xhrs()[0] as FakeXHR).respond(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })

  await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
})
