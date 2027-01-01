import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setExpectedUser } from './api/client.ts'
import { UPLOAD_STALL_MS } from './api/attachments.ts'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { freezeWhen } from './test/frozenOpen.ts'
import { FakeXHR, file, makeAttachWorld, reasonRowOf, queryPreview, removeButton, selectFiles, waitUploads } from './test/attachWorld.tsx'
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
  // 送り終えた瞬間に、製品が「30 秒進まない」の待ちを置き直す（rearm）。その瞬間に印をつけ、30 秒のちょうど前後で見る
  // （画面設計書 5・L-73・Q-563。送り始めの待ちは印の前に置かれているので、見張りに入らない）。
  const clock = await freezeWhen(async () => {
    sentAll(x)
  }, { timer: UPLOAD_STALL_MS, site: 'attachments.ts' })

  await act(async () => {
    await vi.advanceTimersByTimeAsync(clock.left(UPLOAD_STALL_MS) - 1)
  })
  // 30 秒の 1ms 前は、まだ失敗にしない（30 秒より早く切れる作りを見逃さない）。
  expect(screen.queryByRole('button', { name: 'slow.png をもう一度アップロード' })).toBeNull()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
  // 30 秒ちょうどで失敗にする（時計を戻す前に見る）。返事は捨てない。
  expect(screen.getByRole('button', { name: 'slow.png をもう一度アップロード' })).toBeInTheDocument()
  expect(x.aborted).toBe(false)
  clock.resume()

  const a = aw.finish(x)

  await waitFor(() => expect(aw.deletes).toContain(a.id))
  // 失敗の見本に、あとから届いた添付をこっそり付けない（消したので）。
  expect(within(reasonRowOf('slow.png') as HTMLElement).getByRole('button', { name: 'slow.png をもう一度アップロード' })).toBeInTheDocument()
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

it('[L6] 届かなかったあと、聞き直しで「このチャンネルは削除されました」なら、見本を残して、その理由と「もう一度」を出す（L-11 の R5。前は見本を外した）', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  // 410 で確かめる：403（入っていません）は、断りのあとすぐ読み直した一覧で「参加している」と分かり、理由が替わる（leftover.reason の /E24/S1）。
  aw.onProbe = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
  selectFiles([file('big.png', 'image/png', 9 * 1_048_576)])
  await waitUploads(1)

  ;(aw.xhrs()[0] as FakeXHR).networkError()

  expect(await screen.findByText('このチャンネルは削除されました')).toBeInTheDocument()
  expect(queryPreview('big.png')).not.toBeNull()
  expect(reasonRowOf('big.png')).toHaveTextContent('このチャンネルは削除されました')
  expect(screen.getByRole('button', { name: 'big.png をもう一度アップロード' })).toBeInTheDocument()
  // 聞き直しにも、選んだ人の番号を付ける（C-11）。
  expect(aw.probes[0]?.user).toBe(String(me))
})

it('[L7] 届かなかったあと、聞き直しも中身の断り（空なので種類が分からない）なら、本当に通信のせい。「もう一度」のまま', async () => {
  const aw = await open()
  selectFiles([file('net.png', 'image/png')])
  await waitUploads(1)

  ;(aw.xhrs()[0] as FakeXHR).networkError()

  expect(await screen.findByRole('button', { name: 'net.png をもう一度アップロード' })).toBeInTheDocument()
  expect(reasonRowOf('net.png')).toHaveTextContent(/通信を確かめて/)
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

// 再レビューで見つかった、取り消しが出ない・失われる道と、生きているアップロードを取り消してしまう道。
const entryName = (uid: number, key: string) => `raisechat:upload-cancels:${uid}:${key}`
const storedKeys = (uid: number): string[] =>
  Object.keys(localStorage)
    .filter((n) => n.startsWith(`raisechat:upload-cancels:${uid}:`))
    .map((n) => n.slice(`raisechat:upload-cancels:${uid}:`.length))
    .sort()
const storedEntry = (uid: number, key: string) =>
  JSON.parse(localStorage.getItem(entryName(uid, key)) ?? 'null') as { inflight: boolean; done?: boolean } | null

// Web Locks（タブどうしの札）の偽物。held にある名前は、ほかのタブ（か、このタブ）が持っている。
function installFakeLocks() {
  const held = new Set<string>()
  const locks = {
    request: async (name: string, a: unknown, b?: unknown) => {
      const opts = (typeof a === 'function' ? {} : a) as { ifAvailable?: boolean }
      const cb = (typeof a === 'function' ? a : b) as (lock: unknown) => unknown
      if (held.has(name)) {
        if (opts.ifAvailable === true) {
          return cb(null)
        }
        throw new Error('テストの偽物は、待つ札を扱わない')
      }
      held.add(name)
      try {
        return await cb({ name })
      } finally {
        held.delete(name)
      }
    },
  }
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
  return held
}
afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks')
})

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

it('[L13] サーバーの中の失敗（500）でも取り消しを頼む（作りかけの行を消すのにも失敗したかもしれない）', async () => {
  const aw = await open()
  selectFiles([file('five.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR

  x.respond(500, { code: 'internal', message: 'アップロードできませんでした。少ししてから、もう一度試してください。' })

  await waitFor(() => expect(aw.cancels.map((c) => c.key)).toEqual([x.params.get('key')]))
})

it('[L14] 札を取ってから「送っている途中」として覚えて送り、成功したら印を消してから札を返す', async () => {
  const held = installFakeLocks()
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('mem.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  const key = x.params.get('key') ?? ''
  expect(held.has(`raisechat-upload-${key}`)).toBe(true)
  expect(storedEntry(me, key)?.inflight).toBe(true)

  aw.finish(x)

  await waitFor(() => expect(held.size).toBe(0))
  expect(storedKeys(me)).toEqual([])
  expect(aw.cancels).toEqual([])
})

it('[L15] 「送っている途中」の印は、札が取れれば（持ち主のタブが閉じた）取り消し、取れなければ（ほかのタブが送っている）触らない', async () => {
  const held = installFakeLocks()
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const now = Date.now()
  const closed = 'closedtab-0123456789abcdef'
  const live = 'livetab-0123456789abcdefgh'
  localStorage.setItem(entryName(me, closed), JSON.stringify({ at: now - 600_000, inflight: true }))
  // ほかのタブが、裏に回って長く時計が止まっていても、札を持っている間は生きている。
  localStorage.setItem(entryName(me, live), JSON.stringify({ at: now - 600_000, inflight: true }))
  held.add(`raisechat-upload-${live}`)

  selectFiles([file('next.png', 'image/png')])
  await waitUploads(1)

  expect(aw.cancels.map((c) => c.key)).toEqual([closed])
  expect(storedKeys(me)).toContain(live)
  expect(storedKeys(me)).not.toContain(closed)
})

it('[L16] 札を使えないブラウザでは、ほかのタブの「送っている途中」は触らない（生きているアップロードを消さない）', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const key = 'nolocks-0123456789abcdefgh'
  localStorage.setItem(entryName(me, key), JSON.stringify({ at: Date.now() - 600_000, inflight: true }))

  selectFiles([file('n.png', 'image/png')])
  await waitUploads(1)

  expect(aw.cancels).toEqual([])
  expect(storedKeys(me)).toContain(key)
})

it('[L17] ページを離れるとき（閉じる・読み込み直す）は何もしない（ページが続いたとき、生きているアップロードを取り消さない）', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const beacons: string[] = []
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string) => {
      beacons.push(url)
      return true
    },
  })
  selectFiles([file('leave.png', 'image/png')])
  await waitUploads(1)
  const key = (aw.xhrs()[0] as FakeXHR).params.get('key') ?? ''

  for (const persisted of [true, false]) {
    const ev = new Event('pagehide') as Event & { persisted: boolean }
    Object.defineProperty(ev, 'persisted', { value: persisted })
    act(() => {
      window.dispatchEvent(ev)
    })
  }

  expect(beacons).toEqual([])
  expect(aw.cancels).toEqual([])
  expect(storedEntry(me, key)?.inflight).toBe(true)
  Reflect.deleteProperty(navigator, 'sendBeacon')
})

it('[L18] 同時に始めた 3 つのアップロードは、覚えていた取り消しを 1 回だけ送る。届かなければそこでやめる', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const now = Date.now()
  localStorage.setItem(entryName(me, 'pending-a-0123456789abcdef'), JSON.stringify({ at: now - 1_000, inflight: false }))
  localStorage.setItem(entryName(me, 'pending-b-0123456789abcdef'), JSON.stringify({ at: now - 1_000, inflight: false }))
  aw.failCancels = true

  selectFiles([file('a.png', 'image/png'), file('b.png', 'image/png'), file('c.png', 'image/png')])
  await waitUploads(3)

  // 1 つ目が届かなかったので、2 つ目は送らずにアップロードを始めた（3 つで共有して 1 回だけ）。
  expect(aw.cancels.map((c) => c.key)).toHaveLength(1)
  expect(storedKeys(me).filter((k) => k.startsWith('pending-'))).toEqual(['pending-a-0123456789abcdef', 'pending-b-0123456789abcdef'])
})

it('[L19] 送り始めでブラウザが断った（例外）ら、届かなかったものとして終え、取り消しも頼む', async () => {
  const aw = await open()
  vi.spyOn(FakeXHR.prototype, 'send').mockImplementation(() => {
    throw new DOMException('送れません', 'InvalidStateError')
  })
  selectFiles([file('throw.png', 'image/png')])

  expect(await screen.findByRole('button', { name: 'throw.png をもう一度アップロード' })).toBeInTheDocument()
  await waitFor(() => expect(aw.cancels).toHaveLength(1))
})

it('[L20] 札を待っている間に「×」で外したら、送らずに終え、札と印も残さない', async () => {
  const user = userEvent.setup()
  const held = installFakeLocks()
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  // 札がなかなか取れない（ほかのタブの順番待ちなど）。
  let grant: () => void = () => {}
  const gate = new Promise<void>((r) => {
    grant = r
  })
  const real = (navigator.locks as unknown as { request: (...a: unknown[]) => Promise<unknown> }).request
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: async (...a: unknown[]) => (await gate, real(...a)) },
  })
  selectFiles([file('wait.png', 'image/png')])
  await screen.findByRole('button', { name: 'wait.png を外す' })

  await user.click(removeButton('wait.png'))
  act(() => {
    grant()
  })

  await waitFor(() => expect(held.size).toBe(0))
  expect(aw.xhrs()).toEqual([])
  expect(storedKeys(me)).toEqual([])
  expect(aw.cancels).toEqual([])
})

// 3 回目のレビューで見つかった道。
it('[L21] 送り直しの途中でほかのタブのアップロードが成功したら（印が消え、札が返った）、それは取り消さない（先に読んだ一覧のまま送らない）', async () => {
  const held = installFakeLocks()
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const now = Date.now()
  const closed = 'closedtab-0123456789abcdef'
  const live = 'livetab-0123456789abcdefgh'
  localStorage.setItem(entryName(me, closed), JSON.stringify({ at: now - 600_000, inflight: true }))
  localStorage.setItem(entryName(me, live), JSON.stringify({ at: now - 600_000, inflight: true }))
  held.add(`raisechat-upload-${live}`)
  // 閉じたタブの分の取り消しが届いたとき、ほかのタブのアップロードが成功した（印を消してから札を返す）。
  aw.onCancel = (key) => {
    if (key === closed) {
      localStorage.removeItem(entryName(me, live))
      held.delete(`raisechat-upload-${live}`)
    }
    return undefined
  }

  selectFiles([file('next.png', 'image/png')])
  await waitUploads(1)

  expect(aw.cancels.map((c) => c.key)).toEqual([closed])
})

it('[L22] 成功したのに印を消せなかったら「成功した」の印に書き換え、送り直しは取り消さずに片づける', async () => {
  const held = installFakeLocks()
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('ok.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  const key = x.params.get('key') ?? ''
  const realRemove = Storage.prototype.removeItem
  const spy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, name: string) {
    if (name.startsWith('raisechat:upload-cancels:')) {
      throw new DOMException('使えません', 'SecurityError')
    }
    realRemove.call(this, name)
  })

  aw.finish(x)
  await waitFor(() => expect(held.size).toBe(0))
  expect(storedEntry(me, key)).toMatchObject({ inflight: false, done: true })
  spy.mockRestore()

  selectFiles([file('next.png', 'image/png')])
  await waitUploads(2)

  expect(aw.cancels).toEqual([])
  expect(storedKeys(me)).not.toContain(key)
})

it('[L23] 形が違うと断られた（400）取り消しは済みにする。ほかの断り（見つからない など）は残して、うしろを続けて送る。サーバーの中の失敗なら、そこでやめて残す', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const now = Date.now()
  const pa = 'pending-a-0123456789abcdef'
  const pb = 'pending-b-0123456789abcdef'
  const pc = 'pending-c-0123456789abcdef'
  localStorage.setItem(entryName(me, pa), JSON.stringify({ at: now - 3_000, inflight: false }))
  localStorage.setItem(entryName(me, pb), JSON.stringify({ at: now - 2_000, inflight: false }))
  localStorage.setItem(entryName(me, pc), JSON.stringify({ at: now - 1_000, inflight: false }))
  aw.onCancel = (key) =>
    key === pa
      ? json(400, { code: 'validation', message: '形が違います' })
      : key === pb
        ? json(404, { code: 'not_found', message: '見つかりません' })
        : undefined
  const pending = () => storedKeys(me).filter((k) => k.startsWith('pending-'))

  selectFiles([file('one.png', 'image/png')])
  await waitUploads(1)

  expect(aw.cancels.map((c) => c.key)).toEqual([pa, pb, pc])
  // 400 は済み・404 は残す（黙って落とさない）・通ったものは済み。
  expect(pending()).toEqual([pb])

  // サーバーの中の失敗は、どれを送っても同じなので、そこでやめて残す。
  const pd = 'pending-d-0123456789abcdef'
  localStorage.setItem(entryName(me, pd), JSON.stringify({ at: now - 500, inflight: false }))
  aw.onCancel = () => json(500, { code: 'internal', message: '失敗しました' })
  selectFiles([file('two.png', 'image/png')])
  await waitUploads(2)

  // 残した pb は 10 分空けるので飛ばす。pd が 500 で、そこでやめる。
  expect(aw.cancels.map((x) => x.key)).toEqual([pa, pb, pc, pd])
  expect(pending()).toEqual([pb, pd])
})

it.each([
  [401, 'unauthenticated'],
  [409, 'user_changed'],
  [429, 'rate_limited'],
] as const)('[L25] ログインが切れた・人が変わった・多すぎる（%i）は、そこでやめて残す', async (status, code) => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const pa = 'pending-a-0123456789abcdef'
  const pb = 'pending-b-0123456789abcdef'
  localStorage.setItem(entryName(me, pa), JSON.stringify({ at: Date.now() - 2_000, inflight: false }))
  localStorage.setItem(entryName(me, pb), JSON.stringify({ at: Date.now() - 1_000, inflight: false }))
  aw.onCancel = () => json(status, { code, message: 'だめです' })

  selectFiles([file('s.png', 'image/png')])
  await waitUploads(1)

  expect(aw.cancels.map((c) => c.key)).toEqual([pa])
  expect(storedKeys(me).filter((k) => k.startsWith('pending-'))).toEqual([pa, pb])
})

it('[L26] 成功したのに印を消すのも書き換えるのも失敗したら、札を返さずに持ち続け、このタブの送り直しも取り消さない', async () => {
  const held = installFakeLocks()
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('stuck.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR
  const key = x.params.get('key') ?? ''
  const realRemove = Storage.prototype.removeItem
  const realSet = Storage.prototype.setItem
  const isEntry = (name: string) => name.startsWith('raisechat:upload-cancels:')
  const rm = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, name: string) {
    if (isEntry(name)) {
      throw new DOMException('使えません', 'SecurityError')
    }
    realRemove.call(this, name)
  })
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) {
    if (isEntry(name)) {
      throw new DOMException('使えません', 'SecurityError')
    }
    realSet.call(this, name, value)
  })

  aw.finish(x)
  await act(async () => {
    await Promise.resolve()
  })

  // 「送っている途中」の印が残ったまま。札を持ち続けるので、ほかのタブは取り消さない。
  expect(storedEntry(me, key)?.inflight).toBe(true)
  expect(held.has(`raisechat-upload-${key}`)).toBe(true)
  rm.mockRestore()
  set.mockRestore()

  // このタブの次のアップロードの前の送り直しも、取り消さない。
  selectFiles([file('next.png', 'image/png')])
  await waitUploads(2)
  expect(aw.cancels).toEqual([])
})

it('[L24] 札を頼む処理がその場で例外を出しても、アップロードは始まり、成功したら何も残さない', async () => {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: () => {
        throw new DOMException('使えません', 'SecurityError')
      },
    },
  })
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  selectFiles([file('sync.png', 'image/png')])
  await waitUploads(1)
  const x = aw.xhrs()[0] as FakeXHR

  aw.finish(x)

  expect(await screen.findByRole('button', { name: 'sync.png を外す' })).toBeInTheDocument()
  expect(storedKeys(me)).toEqual([])
  expect(aw.cancels).toEqual([])
})

it('[L27] 「残す」断りだった印は 10 分空けて飛ばすので、それが 10 件たまっても、うしろの取り消しが送られる', async () => {
  const aw = await open()
  const me = aw.w.me?.id ?? 0
  const now = Date.now()
  const kept = Array.from({ length: 10 }, (_, i) => `kept-${String(i).padStart(2, '0')}-0123456789abcdef`)
  kept.forEach((k, i) => localStorage.setItem(entryName(me, k), JSON.stringify({ at: now - 20_000 + i, inflight: false })))
  const last = 'later-0123456789abcdefghij'
  localStorage.setItem(entryName(me, last), JSON.stringify({ at: now - 1_000, inflight: false }))
  aw.onCancel = (key) => (key.startsWith('kept-') ? json(403, { code: 'forbidden', message: '断りました' }) : undefined)

  selectFiles([file('one.png', 'image/png')])
  await waitUploads(1)
  // 1 回目：10 件で送る数を使い切る。「残す」になった印には、次に送る時刻が付く。
  expect(aw.cancels.map((c) => c.key)).toEqual(kept)
  const first = JSON.parse(localStorage.getItem(entryName(me, kept[0] ?? '')) ?? 'null') as { retryAt?: number } | null
  expect(first?.retryAt).toBeGreaterThan(now)

  selectFiles([file('two.png', 'image/png')])
  await waitUploads(2)
  // 2 回目：残した 10 件は飛ばし、うしろの取り消しを送る。
  expect(aw.cancels.map((c) => c.key)).toEqual([...kept, last])
  expect(storedKeys(me)).not.toContain(last)
  expect(storedKeys(me).filter((k) => k.startsWith('kept-'))).toEqual(kept)
})
