import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setExpectedUser } from './api/client.ts'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { UPLOAD_ABANDON_MS, uploadTabIdForTest } from './lib/uploadCancels.ts'
import { FakeXHR, file, makeAttachWorld, previewOf, queryPreview, removeButton, selectFiles, waitUploads } from './test/attachWorld.tsx'
import { findBox } from './test/editWorld.tsx'
import { currentLocation, json, renderApp } from './test/helpers.tsx'

// 設計書：features.md の F-16「送る前」（「×」はサーバーからも消す。Q-189）・「アップロードの失敗」（30 秒）と、
// C-11「開いたままの画面の人と、今ログインしている人が違う」。
// レビューで見つかった、送り終えたあと（返事を待っている間）の「×」・30 秒と、待っている間に人が変わった場面を確かめる。

beforeEach(() => {
  resetAttachmentUploadsForTest()
  sessionStorage.clear()
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  localStorage.clear()
  FakeXHR.instances = []
})

async function open() {
  const aw = makeAttachWorld()
  renderApp('/w/3/c/7')
  await findBox()
  return aw
}

// ファイルを全部送り終えた（返事はまだ）。
function sentAll(x: FakeXHR) {
  act(() => {
    x.upload.emit('load')
  })
}

it('[L1] 送り終えて返事を待っている間に「×」を押し、あとで成功が届いたら、その添付をサーバーから消す（Q-189）', async () => {
  const user = userEvent.setup()
  const aw = await open()
  selectFiles([file('late.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  sentAll(x)

  await user.click(removeButton('late.png'))
  expect(queryPreview('late.png')).toBeNull()
  // 返事は捨てていない（捨てると、サーバーで確定した添付が残る）。
  expect(x.aborted).toBe(false)

  const a = aw.finish(x)

  await waitFor(() => expect(aw.deletes).toContain(a.id))
  expect(queryPreview('late.png')).toBeNull()
})

it('[L2] 送り終えたあと 30 秒返事がなく失敗にしたあとで成功が届いたら、その添付をサーバーから消し、見本は「もう一度」のまま', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const aw = await open()
  selectFiles([file('slow.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  sentAll(x)

  await act(async () => {
    await vi.advanceTimersByTimeAsync(31_000)
  })
  expect(await screen.findByRole('button', { name: 'slow.png をもう一度アップロード' })).toBeInTheDocument()
  expect(x.aborted).toBe(false)

  const a = aw.finish(x)

  await waitFor(() => expect(aw.deletes).toContain(a.id))
  // 失敗の見本に、あとから届いた添付をこっそり付けない（消したので）。
  expect(within(previewOf('slow.png')).getByRole('button', { name: 'slow.png をもう一度アップロード' })).toBeInTheDocument()
})

it('[L3] 送る前の「×」は、今までどおり送るのをやめる（サーバーには届いていない）', async () => {
  const user = userEvent.setup()
  const aw = await open()
  selectFiles([file('early.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR

  await user.click(removeButton('early.png'))

  expect(x.aborted).toBe(true)
  expect(aw.deletes).toEqual([])
})

it('[L4] 待っている間にほかのタブで人が変わったら、待っていたファイルは送らず「もう一度」にする（C-11）', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('q1.png', 'image/png'), file('q2.png', 'image/png'), file('q3.png', 'image/png'), file('q4.png', 'image/png')])
  // 同時に 3 つまで（Q-185）。4 つ目は待っている。
  await waitUploads(3)

  // ほかのタブで、別の人としてログインし直した（この画面はまだ前の人のまま）。
  act(() => {
    setExpectedUser(me + 1000)
  })
  aw.finish(aw.xhrs()[0] as FakeXHR)

  expect(await screen.findByRole('button', { name: 'q4.png をもう一度アップロード' })).toBeInTheDocument()
  // 4 つ目は送っていない（新しい人の札で、前の人のファイルを送らない）。
  expect(aw.xhrs().length).toBe(3)

  // 送っていた 3 つは、選んだ人の番号を付けて送っていた（人が変わっていれば、サーバーが断る）。
  for (const x of aw.xhrs()) {
    expect(x.headers['x-raisechat-user']).toBe(String(me))
  }
  act(() => {
    setExpectedUser(me)
  })
})

// Q-195：サーバーが本文を読まずに断ると、ブラウザは返事を読めず「届かない」になる。そのあと、空の送信で理由を聞き直す。
it('[L5] 届かなかったあと、聞き直しで「ログインしていない」なら、ログインの画面へ移る', async () => {
  const aw = await open()
  selectFiles([file('who.png', 'image/png')])
  await waitUploads(1)
  aw.w.me = null

  ;(aw.xhrs()[0] as FakeXHR).networkError()

  await waitFor(() => expect(currentLocation().startsWith('/login')).toBe(true))
  expect(aw.probes.length).toBe(1)
})

it('[L6] 届かなかったあと、聞き直しで「このチャンネルに入っていません」なら、見本を外して、その理由を並びの下に出す', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  aw.onProbe = () => json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
  selectFiles([file('big.png', 'image/png', 9 * 1_048_576)])
  await waitUploads(1)

  ;(aw.xhrs()[0] as FakeXHR).networkError()

  expect(await screen.findByText('このチャンネルに入っていません')).toBeInTheDocument()
  expect(queryPreview('big.png')).toBeNull()
  // 聞き直しにも、選んだ人の番号を付ける（C-11）。
  expect(aw.probes[0]?.user).toBe(String(me))
})

it('[L7] 届かなかったあと、聞き直しも中身の断り（空なので種類が分からない）なら、本当に通信のせい。「もう一度」のまま', async () => {
  const aw = await open()
  selectFiles([file('net.png', 'image/png')])
  await waitUploads(1)

  ;(aw.xhrs()[0] as FakeXHR).networkError()

  expect(await screen.findByRole('button', { name: 'net.png をもう一度アップロード' })).toBeInTheDocument()
  expect(within(previewOf('net.png')).getByText(/通信を確かめて/)).toBeInTheDocument()
  expect(aw.probes.length).toBe(1)
})

// F-16「アップロードの失敗」（Q-195 の続き）：サーバーは受け取ったのに、返事だけが届かなかったとき。
// 画面はその添付の番号を知らないので、アップロードごとの合言葉（?key=）で取り消しを頼む。
// 見えない添付が「送っていない 30 個」の 1 つを 24 時間ふさがないこと。

it('[L8] 届かなかったら、そのアップロードの合言葉で取り消しを頼む（選んだ人の番号を付けて）', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('lost.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  const key = x.params.get('key') ?? ''
  expect(key).toMatch(/^[A-Za-z0-9_-]{16,64}$/)

  x.networkError()

  await waitFor(() => expect(aw.cancels.map((c) => c.key)).toEqual([key]))
  expect(aw.cancels[0]?.user).toBe(String(me))
  expect(await screen.findByRole('button', { name: 'lost.png をもう一度アップロード' })).toBeInTheDocument()
})

it('[L9] 送り終えたあとの「×」でも取り消しを頼む（成功が届かないままでも、サーバーに残さない）', async () => {
  const user = userEvent.setup()
  const aw = await open()
  selectFiles([file('gone.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  sentAll(x)

  await user.click(removeButton('gone.png'))

  await waitFor(() => expect(aw.cancels.map((c) => c.key)).toEqual([x.params.get('key')]))
})

it('[L10] 成功したとき・サーバーが断ったときは、取り消しを頼まない', async () => {
  const aw = await open()
  selectFiles([file('ok.png', 'image/png'), file('bad.png', 'image/png')])
  await waitUploads(2)
  const [ok, bad] = aw.xhrs() as [FakeXHR, FakeXHR]
  aw.finish(ok)
  bad.respond(422, { code: 'attachment_unsupported', message: 'この種類のファイルは添付できません' })

  expect(await screen.findByText(/この種類のファイルは添付できません/)).toBeInTheDocument()
  expect(aw.cancels).toEqual([])
})

it('[L11] 取り消しも届かなかったら覚えておき、次のアップロードを始める前に送り直す', async () => {
  const user = userEvent.setup()
  const aw = await open()
  aw.failCancels = true
  selectFiles([file('first.png', 'image/png')])
  await waitUploads(1)
  const first = aw.xhrs()[0] as FakeXHR
  const key = first.params.get('key') ?? ''
  first.networkError()
  await waitFor(() => expect(aw.cancels.length).toBe(1))
  expect(await screen.findByRole('button', { name: 'first.png をもう一度アップロード' })).toBeInTheDocument()

  // 通信が戻った。「もう一度」で、次のアップロードを始める。
  aw.failCancels = false
  await user.click(screen.getByRole('button', { name: 'first.png をもう一度アップロード' }))

  await waitUploads(2)
  // 新しいアップロードより先に、覚えていた取り消しを送った。
  expect(aw.cancels.map((c) => c.key)).toEqual([key, key])
  const second = aw.xhrs()[1] as FakeXHR
  // 「もう一度」は別のアップロードなので、合言葉も新しい。
  expect(second.params.get('key')).not.toBe(key)
  // 届いたので、もう覚えていない（3 回目は送らない）。
  aw.finish(second)
  selectFiles([file('third.png', 'image/png')])
  await waitUploads(3)
  expect(aw.cancels.length).toBe(2)
})

// 再レビューで見つかった、取り消しが出ない・失われる道。
const cancelsKey = (uid: number) => `raisechat:upload-cancels:${uid}`
const storedCancels = (uid: number): { key: string; tab?: string }[] =>
  JSON.parse(localStorage.getItem(cancelsKey(uid)) ?? '[]') as { key: string; tab?: string }[]

it('[L12] ブラウザに覚えられなくても（容量いっぱい・使えない）、取り消しはその場で送る', async () => {
  const aw = await open()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('いっぱい', 'QuotaExceededError')
  })
  selectFiles([file('full.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR

  x.networkError()

  await waitFor(() => expect(aw.cancels.map((c) => c.key)).toEqual([x.params.get('key')]))
})

it('[L13] サーバーの中の失敗（500）でも取り消しを頼む（作りかけの行を消すのにも失敗したかもしれない）。断り（4xx）では頼まない', async () => {
  const aw = await open()
  selectFiles([file('five.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR

  x.respond(500, { code: 'internal', message: 'アップロードできませんでした。少ししてから、もう一度試してください。' })

  await waitFor(() => expect(aw.cancels.map((c) => c.key)).toEqual([x.params.get('key')]))
})

it('[L14] 送り始める前に合言葉を覚え、成功したら忘れる', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('mem.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  // 送っている途中：このタブの印つきで覚えている（タブを閉じても、次の読み込みで取り消せる）。
  expect(storedCancels(me)).toEqual([expect.objectContaining({ key: x.params.get('key'), tab: uploadTabIdForTest() })])

  aw.finish(x)

  await waitFor(() => expect(storedCancels(me)).toEqual([]))
  expect(aw.cancels).toEqual([])
})

it('[L15] 前の読み込み（閉じたタブ）で送っている途中だったものは、心拍が止まっていれば、次のアップロードの前に取り消す。ほかのタブが送っている途中のものは取り消さない', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const now = Date.now()
  localStorage.setItem(
    cancelsKey(me),
    JSON.stringify([
      { key: 'closedtab-0123456789abcdef', at: now - 120_000, tab: 'old-page', beat: now - UPLOAD_ABANDON_MS - 5_000 },
      { key: 'livetab-0123456789abcdefgh', at: now - 5_000, tab: 'other-page', beat: now - 2_000 },
    ]),
  )

  selectFiles([file('next.png', 'image/png')])
  await waitUploads(1)

  expect(aw.cancels.map((c) => c.key)).toEqual(['closedtab-0123456789abcdef'])
  expect(storedCancels(me).map((c) => c.key)).toContain('livetab-0123456789abcdefgh')
  expect(storedCancels(me).map((c) => c.key)).not.toContain('closedtab-0123456789abcdef')
})

it('[L16] ページを離れるとき（閉じる・読み込み直す）、送っている途中のものを取り消すものとして書き直す', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('leave.png', 'image/png')])
  await waitUploads(1)
  const key = (aw.xhrs()[0] as FakeXHR).params.get('key')

  act(() => {
    window.dispatchEvent(new Event('pagehide'))
  })

  expect(storedCancels(me)).toEqual([{ key, at: expect.any(Number) as number }])
})

it('[L17] 同時に始めた 3 つのアップロードは、覚えていた取り消しを 1 回だけ送る。届かなければそこでやめる', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const now = Date.now()
  localStorage.setItem(
    cancelsKey(me),
    JSON.stringify([
      { key: 'pending-a-0123456789abcdef', at: now - 1_000 },
      { key: 'pending-b-0123456789abcdef', at: now - 1_000 },
    ]),
  )
  aw.failCancels = true

  selectFiles([file('a.png', 'image/png'), file('b.png', 'image/png'), file('c.png', 'image/png')])
  await waitUploads(3)

  // 1 つ目が届かなかったので、2 つ目は送らずにアップロードを始めた（3 つで共有して 1 回だけ）。
  expect(aw.cancels.map((c) => c.key)).toEqual(['pending-a-0123456789abcdef'])
  expect(storedCancels(me).filter((c) => c.tab === undefined).map((c) => c.key)).toEqual([
    'pending-a-0123456789abcdef',
    'pending-b-0123456789abcdef',
  ])
})
