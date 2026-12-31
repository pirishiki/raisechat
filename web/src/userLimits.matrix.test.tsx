import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasAutoJoin, markAutoJoin } from './lib/invite.ts'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { RECONNECT_STEPS_MS } from './realtime/connection.ts'
import { FakeXHR, file, installBrowserStubs, makeAttachWorld, previewNames, previewOf, isInert, queryPreview, selectFiles, sendButton, waitUploads } from './test/attachWorld.tsx'
import { connect, findBox, findRowWith, messageList, mk, networkDown, settle, startEdit } from './test/editWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { browserPush, json, loggedIn, pending, renderApp, returnToTab, simulateLogoutInOtherTab, stubServer } from './test/helpers.tsx'
import { makeProfileWorld, pick, pickButton, section, waitLoaded } from './test/profileWorld.tsx'
import { findReplyBox, findThreadColumn, makeThreadWorld, tmk, typeReply } from './test/threadWorld.tsx'

// 操作の回数の上限（docs/matrix-user-limits.md）の、画面の側。番号（P1・a1・b1…）は、そこの場面の番号。
// 断りの扱いを変えていない操作は、前からある表に 429 の分を足した：
// P17〜P22・P27・P29〜P33 は awayNotice.matrix.test.tsx の「操作の表：回数の断り（429）」、P21・P22・P35 は createAgain.matrix.test.tsx の r4。

const LIMIT = '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。'
// 参加の失敗には、どのワークスペースの何ができなかったかの頭が付く（docs/matrix-failure-list.md の T5・Z8。L-191）。
const JOIN_LIMIT = `『開発チーム』に参加できませんでした。${LIMIT}`
const SEND_LIMIT = '短い時間に送りすぎています。少し待ってから、「もう一度送る」を押してください。'
const CUT = '接続が切れています。つなぎ直しています…'
const TOO_MANY = '開いているタブが多すぎるため、新しいメッセージがすぐに届きません。使っていないタブを閉じてください。'
const POST = 'POST /api/workspaces/3/conversations/7/messages'
const refused = () => json(429, { code: 'rate_limited', message: LIMIT, retry_after_seconds: 1 })

beforeEach(() => {
  resetAttachmentUploadsForTest()
  resetOutboxInFlight()
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeXHR.instances = []
  localStorage.clear()
  sessionStorage.clear()
})

const again = () => screen.getByRole('button', { name: 'もう一度送る' })
const queryAgain = () => screen.queryByRole('button', { name: 'もう一度送る' })

describe('送信（V1・V2・V3）', () => {
  // 断りが出ている画面（V2）まで進める。
  async function denied(text = 'こんにちは') {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: [mk(1)] })
    aw.w.on(POST, refused)
    renderApp('/w/3/c/7')
    await user.type(await findBox(), `${text}{Enter}`)
    expect(await screen.findByText(SEND_LIMIT)).toBeInTheDocument()
    return { user, aw, w: aw.w, keys: () => aw.w.callsTo(/^POST .*\/messages$/).map((c) => (c.body as { client_key: string }).client_key) }
  }

  it('P1・a1/V1：薄いメッセージと「もう一度送る」「取り消す」が残り、理由が出る。入力欄には戻さない', async () => {
    await denied()
    expect(screen.getByText('送れませんでした')).toBeInTheDocument()
    expect(again()).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取り消す' })).toBeInTheDocument()
    expect(within(messageList()).getByText('こんにちは')).toBeInTheDocument()
    expect(await findBox()).toHaveValue('')
    expect(screen.getAllByText(SEND_LIMIT)).toHaveLength(1)
  })

  it('P2・P4・a3/V2：もう一度も断られたら同じ。通れば、薄いメッセージと理由が消える。合言葉はずっと同じ', async () => {
    const { user, w, keys } = await denied()
    const wait = pending()
    w.on(POST, wait.handler)
    await user.click(again())
    expect(screen.queryByText(SEND_LIMIT)).toBeNull() // 押したら、前の理由は消える
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByText(SEND_LIMIT)).toBeInTheDocument()
    delete w.overrides[POST]
    await user.click(again())
    await waitFor(() => expect(queryAgain()).toBeNull())
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
    expect(w.msgs.filter((m) => m.body === 'こんにちは')).toHaveLength(1)
    expect(new Set(keys()).size).toBe(1)
    expect(keys()).toHaveLength(3)
  })

  it('P3・T2：1 回目が届いて返事だけなくし、次が断られ、その次で通っても、メッセージは 1 つ', async () => {
    const user = userEvent.setup()
    const { w } = makeAttachWorld({ messages: [mk(1)] })
    w.on(POST, (body) => {
      const b = body as { body: string; client_key: string }
      w.msgs.push(mk(2, { body: b.body, client_key: b.client_key }))
      return networkDown(body)
    })
    renderApp('/w/3/c/7')
    await user.type(await findBox(), 'こんにちは{Enter}')
    await screen.findByRole('button', { name: 'もう一度送る' })
    w.on(POST, refused)
    await user.click(again())
    expect(await screen.findByText(SEND_LIMIT)).toBeInTheDocument()
    w.on(POST, () => json(200, { message: w.find(2) }))
    await user.click(again())
    await waitFor(() => expect(queryAgain()).toBeNull())
    expect(within(messageList()).getAllByText('こんにちは')).toHaveLength(1)
  })

  it('P5・a5/V2・a3/V3：ほかの会話へ移って戻ると、薄いメッセージは残り、理由は出ない。もう一度で送れる', async () => {
    const { user, w } = await denied()
    await browserPush('/w/3/c/8')
    await settle()
    await browserPush('/w/3/c/7')
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
    delete w.overrides[POST]
    await user.click(again())
    await waitFor(() => expect(w.msgs.some((m) => m.body === 'こんにちは')).toBe(true))
  })

  it('P6・a4/V3：読み込み直すと P5 と同じ。「取り消す」で消える', async () => {
    const { user } = await denied()
    cleanup()
    resetOutboxInFlight()
    renderApp('/w/3/c/7')
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
    await user.click(screen.getByRole('button', { name: '取り消す' }))
    await waitFor(() => expect(queryAgain()).toBeNull())
  })

  it('P37・a4/V2：「取り消す」で、薄いメッセージと理由が消え、文は戻らない', async () => {
    const { user } = await denied()
    await user.click(screen.getByRole('button', { name: '取り消す' }))
    await waitFor(() => expect(queryAgain()).toBeNull())
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
    expect(await findBox()).toHaveValue('')
  })

  it('P34：「もう一度送る」をすばやく 2 回押しても、送るのは 1 回', async () => {
    const { w, keys } = await denied()
    w.on(POST, pending().handler)
    const button = again()
    act(() => {
      button.click()
      button.click()
    })
    await settle()
    expect(keys()).toHaveLength(2) // はじめの 1 回と、押した 1 回
  })

  it('a2/V2・T3：断りを出している間に、その文が知らせで届くと、本物の行に替わり、理由も消える', async () => {
    const { w, keys } = await denied()
    await connect()
    w.msgs.push(mk(2, { body: 'こんにちは', client_key: keys()[0] }))
    act(() => lastSocket().serverSend({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 2 }))
    await waitFor(() => expect(queryAgain()).toBeNull())
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
    expect(within(messageList()).getAllByText('こんにちは')).toHaveLength(1)
  })

  it('P7：添付つきの送信が断られると、薄いメッセージの中に添付も残る', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: [] })
    aw.sendHook = refused
    renderApp('/w/3/c/7')
    const box = await findBox()
    selectFiles([file('a.png', 'image/png')])
    await waitUploads(1)
    aw.finish(aw.xhrs()[0] as FakeXHR)
    await user.type(box, '写真です{Enter}')
    expect(await screen.findByText(SEND_LIMIT)).toBeInTheDocument()
    aw.sendHook = null
    await user.click(again())
    await waitFor(() => expect(queryAgain()).toBeNull())
    expect(aw.sends.map((s) => s.body.attachment_ids)).toEqual([[100], [100]])
    expect(aw.deletes).toEqual([])
  })

  it('P8：スレッドの返信が断られると、スレッドの列にだけ出る', async () => {
    const user = userEvent.setup()
    const w = makeThreadWorld({ messages: [tmk(1)] })
    w.overrides[POST] = refused
    renderApp('/w/3/c/7?thread=1')
    await findReplyBox()
    await typeReply(user, '返信です{Enter}')
    const column = await findThreadColumn()
    expect(await within(column).findByText(SEND_LIMIT)).toBeInTheDocument()
    expect(within(column).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(screen.getAllByText(SEND_LIMIT)).toHaveLength(1)
  })

  it('P9・a7/V1：断りを待つ間にログアウトすると、消した文は戻らない', async () => {
    const user = userEvent.setup()
    const { w } = makeAttachWorld({ messages: [mk(1)] })
    const wait = pending()
    w.on(POST, wait.handler)
    renderApp('/w/3/c/7')
    await user.type(await findBox(), 'こんにちは{Enter}')
    await screen.findByText('送っています…')
    await user.click(screen.getAllByRole('button', { name: 'ログアウト' })[0] as HTMLElement)
    await user.click(await screen.findByRole('button', { name: 'ログアウトする' }))
    await screen.findByRole('button', { name: 'ログイン' })
    await act(async () => wait.resolve(refused()))
    await settle()
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('こんにちは')
  })

  it('a6/V1：待つ間に、ほかのタブでログアウトして同じ人で入り直すと、「もう一度送る」だけ出る', async () => {
    const user = userEvent.setup()
    const { w } = makeAttachWorld({ messages: [mk(1)] })
    const wait = pending()
    w.on(POST, wait.handler)
    renderApp('/w/3/c/7')
    await user.type(await findBox(), 'こんにちは{Enter}')
    await screen.findByText('送っています…')
    w.me = null
    simulateLogoutInOtherTab(1)
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'password123')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await findBox()
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
  })

  // ---- 残りのマス（V1 待っている・V3 離れて戻った） ----

  // V1：返事を待っている画面。
  async function waiting() {
    const user = userEvent.setup()
    const { w } = makeAttachWorld({ messages: [mk(1)] })
    const wait = pending()
    w.on(POST, wait.handler)
    renderApp('/w/3/c/7')
    await user.type(await findBox(), 'こんにちは{Enter}')
    await screen.findByText('送っています…')
    const key = () => (w.callsTo(/^POST .*\/messages$/)[0]!.body as { client_key: string }).client_key
    return { user, w, wait, key }
  }
  // V3：断りのあと、離れて戻った画面。
  async function deniedAndBack() {
    const d = await denied()
    await browserPush('/w/3/c/8')
    await settle()
    await browserPush('/w/3/c/7')
    await screen.findByRole('button', { name: 'もう一度送る' })
    return d
  }
  const arrive = async (w: Awaited<ReturnType<typeof waiting>>['w'], key: string) => {
    w.msgs.push(mk(2, { body: 'こんにちは', client_key: key }))
    act(() => lastSocket().serverSend({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 2 }))
    await findRowWith('こんにちは')
    await waitFor(() => expect(within(messageList()).getAllByText('こんにちは')).toHaveLength(1))
  }
  // このタブでログアウトする（送れていない文があるので、確かめが出る）。
  async function logoutHere(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getAllByRole('button', { name: 'ログアウト' })[0] as HTMLElement)
    await user.click(await screen.findByRole('button', { name: 'ログアウトする' }))
    await screen.findByRole('button', { name: 'ログイン' })
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('こんにちは')
  }
  // ほかのタブでログアウトし、同じ人で入り直す。
  async function otherTabRelogin(user: ReturnType<typeof userEvent.setup>, w: Awaited<ReturnType<typeof waiting>>['w']) {
    w.me = null
    simulateLogoutInOtherTab(1)
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'password123')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await findBox()
  }

  it('a2/V1：待っている間に、その文が知らせで届くと、本物の行に替わる。あとの断りは何も出さない', async () => {
    const { w, wait, key } = await waiting()
    await connect()
    await arrive(w, key())
    await act(async () => wait.resolve(refused()))
    await settle()
    expect(queryAgain()).toBeNull()
    expect(within(messageList()).getAllByText('こんにちは')).toHaveLength(1)
  })

  it('a2/V3：離れて戻ったあとに、その文が知らせで届くと、本物の行に替わる', async () => {
    const { w, keys } = await deniedAndBack()
    await connect()
    await arrive(w, keys()[0] as string)
    expect(queryAgain()).toBeNull()
  })

  it('a5/V1：待っている間に離れて、返事の前に戻れば待っているまま。断りのあとで戻れば「もう一度送る」だけ', async () => {
    const { wait } = await waiting()
    await browserPush('/w/3/c/8')
    await settle()
    await browserPush('/w/3/c/7')
    expect(await screen.findByText('送っています…')).toBeInTheDocument()
    await browserPush('/w/3/c/8')
    await act(async () => wait.resolve(refused()))
    await settle()
    await browserPush('/w/3/c/7')
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
  })

  it('a5/V3：離れて戻ったあと、もう一度離れて戻っても同じ', async () => {
    await deniedAndBack()
    await browserPush('/w/3/c/8')
    await settle()
    await browserPush('/w/3/c/7')
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
  })

  it.each([
    ['V2', denied],
    ['V3', deniedAndBack],
  ])('a6/%s：ほかのタブでログアウトして同じ人で入り直すと、薄いメッセージが残り、理由は出ない', async (_name, start) => {
    const { user, w } = await start()
    await otherTabRelogin(user, w)
    expect(await screen.findByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(within(messageList()).getByText('こんにちは')).toBeInTheDocument()
    expect(screen.queryByText(SEND_LIMIT)).toBeNull()
  })

  it.each([
    ['V2', denied],
    ['V3', deniedAndBack],
  ])('a7/%s：このタブでログアウトすると、文は消える', async (_name, start) => {
    const { user } = await start()
    await logoutHere(user)
  })

  // T12：断り・成功・届かない・知らせ・もう一度・取り消す・離れるを、乱数で混ぜる。守6（同じ文が 2 つできない）と、
  // 文が消えないこと（取り消した文は、画面とサーバーの数が同じこと）、断りの理由が「断りが最後の返事で、離れていない間」だけ出ることを毎回見る。
  it('T12：順番を混ぜても、同じ文が 2 つできず、文が消えない', async () => {
    const user = userEvent.setup()
    let seed = 20261228
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * n)
    }
    const { w } = makeAttachWorld({ messages: [mk(1)] })
    const arrive = (body: unknown) => {
      const b = body as { body: string; client_key: string }
      const before = w.msgs.find((m) => m.client_key === b.client_key)
      if (before !== undefined) {
        return { made: false, m: before }
      }
      const m = mk(Math.max(...w.msgs.map((x) => x.seq)) + 1, { body: b.body, client_key: b.client_key })
      w.msgs.push(m)
      return { made: true, m }
    }
    let refusedLast = false // 最後の返事が断りで、そのあと離れていない（V2）
    const seen = { cancelled: 0, reason: 0 }
    w.on(POST, (body) => {
      refusedLast = false
      switch (rand(5)) {
        case 0:
          return networkDown(body)
        case 1: // 届いたが、返事をなくした
          arrive(body)
          return networkDown(body)
        case 2: {
          const { made, m } = arrive(body)
          return json(made ? 201 : 200, { message: m })
        }
        default:
          refusedLast = true
          return refused()
      }
    })
    renderApp('/w/3/c/7')
    await connect()
    const notify = () => act(() => lastSocket().serverSend({ type: 'message', workspace_id: 3, conversation_id: 7, seq: w.msgs.at(-1)?.seq }))
    for (let round = 0; round < 20; round++) {
      let cancelled = false
      const text = `混ぜる${round}番`
      const inServer = () => w.msgs.filter((m) => m.body === text).length
      await user.type(await findBox(), `${text}{Enter}`)
      for (let step = 0; step < 12; step++) {
        await settle(15)
        expect(inServer(), `${text} がサーバーに 2 つある`).toBeLessThanOrEqual(1)
        const shown = within(messageList()).queryAllByText(text).length
        expect(shown, `${text} が画面に ${shown} 個`).toBe(1)
        if (queryAgain() === null) {
          break
        }
        expect(screen.queryAllByText(SEND_LIMIT), `${text} の理由`).toHaveLength(refusedLast ? 1 : 0)
        seen.reason += refusedLast ? 1 : 0
        const action = rand(5)
        if (action === 0) {
          refusedLast = false
          await browserPush('/w/3/c/8')
          await settle(15)
          await browserPush('/w/3/c/7')
          await waitFor(() => expect(within(screen.getByRole('list', { name: 'メッセージの一覧' })).queryAllByText(text)).toHaveLength(1))
        } else if (action === 1 && inServer() === 1) {
          notify()
        } else if (action === 2) {
          // 取り消す。じつは届いていた文は、知らせで本物の行として出る（サーバーにあるのに、見えないままにならない）。
          await user.click(screen.getByRole('button', { name: '取り消す' }))
          expect(queryAgain()).toBeNull()
          expect(screen.queryByText(SEND_LIMIT)).toBeNull()
          cancelled = true
          seen.cancelled += 1
          notify()
          await waitFor(() => expect(within(messageList()).queryAllByText(text)).toHaveLength(inServer()))
          break
        } else {
          await user.click(again())
        }
      }
      // 残っていたら、通る返事で終わらせる（待たずに押し続けた人も、いつかは送れる）。
      if (queryAgain() !== null) {
        const mixed = w.overrides[POST]
        w.on(POST, (body) => {
          const { made, m } = arrive(body)
          return json(made ? 201 : 200, { message: m })
        })
        await user.click(again())
        await waitFor(() => expect(queryAgain()).toBeNull())
        w.on(POST, mixed as never)
      }
      if (!cancelled) {
        expect(inServer()).toBe(1)
      }
    }
    // 混ぜたつもりで、1 回も起きていない形を見のがさない。
    expect(seen.cancelled).toBeGreaterThan(0)
    expect(seen.reason).toBeGreaterThan(0)
  }, 60_000)
})

describe('登録の直後の、そのままの参加（P28）', () => {
  it('P28：断られたら「参加しますか？」に戻り、理由。読み込み直しても、もう自動では参加しない', async () => {
    const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
    const server = stubServer({
      'GET /api/me': loggedIn,
      [`GET /api/invites/${TOKEN}`]: () => json(200, { workspace_name: '開発チーム', status: 'joinable' }),
      [`POST /api/invites/${TOKEN}/join`]: refused,
    })
    markAutoJoin(TOKEN, 1)
    renderApp(`/invite/${TOKEN}`)
    expect(await screen.findByText(JOIN_LIMIT)).toBeInTheDocument()
    expect(screen.getByText('『開発チーム』に参加しますか？')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '参加する' })).toBeEnabled()
    expect(hasAutoJoin(TOKEN, 1)).toBe(false)
    cleanup()
    renderApp(`/invite/${TOKEN}`)
    expect(await screen.findByText('『開発チーム』に参加しますか？')).toBeInTheDocument()
    await settle()
    expect(server.count(`POST /api/invites/${TOKEN}/join`)).toBe(1)
  })
})

describe('添付（U1・U2・U3）', () => {
  async function deniedUpload() {
    const aw = makeAttachWorld({ messages: [] })
    renderApp('/w/3/c/7')
    await findBox()
    selectFiles([file('a.png', 'image/png')])
    await waitUploads(1)
    ;(aw.xhrs()[0] as FakeXHR).respond(429, { code: 'rate_limited', message: LIMIT })
    expect(await within(previewOf('a.png')).findByText(LIMIT)).toBeInTheDocument()
    return { aw, retry: () => screen.getByRole('button', { name: 'a.png をもう一度アップロード' }) }
  }

  it('P10・P11・P34・b1/U1・b2/U2・b6：見本が残り、理由と「もう一度」。2 回押しても送るのは 1 回。通れば付く', async () => {
    const { aw, retry } = await deniedUpload()
    expect(previewNames()).toEqual(['a.png'])
    fireEvent.change(await findBox(), { target: { value: '写真です' } })
    expect(isInert(sendButton())).toBe(true) // 失敗した見本があるうちは、送れない（b6）
    const button = retry()
    act(() => {
      button.click()
      button.click()
    })
    await waitUploads(2)
    await settle()
    expect(aw.xhrs()).toHaveLength(2)
    expect((aw.xhrs()[1] as FakeXHR).file.name).toBe('a.png')
    aw.finish(aw.xhrs()[1] as FakeXHR)
    await waitFor(() => expect(screen.queryByText(LIMIT)).toBeNull())
    expect(previewNames()).toEqual(['a.png'])
  })

  it('P38：編集の欄の添付も、見本に理由と「もう一度」', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: [mk(1, { body: '自分の文' })] })
    renderApp('/w/3/c/7')
    const row = await findRowWith('自分の文')
    await startEdit(user, row)
    selectFiles([file('a.png', 'image/png')], row)
    await waitUploads(1)
    ;(aw.xhrs()[0] as FakeXHR).respond(429, { code: 'rate_limited', message: LIMIT })
    expect(await within(previewOf('a.png', row)).findByText(LIMIT)).toBeInTheDocument()
    await user.click(within(row).getByRole('button', { name: 'a.png をもう一度アップロード' }))
    await waitUploads(2)
    aw.finish(aw.xhrs()[1] as FakeXHR)
    await waitFor(() => expect(within(row).queryByText(LIMIT)).toBeNull())
    expect(previewNames(row)).toEqual(['a.png'])
  })

  it('P38：スレッドの返信の添付も、見本に理由と「もう一度」', async () => {
    makeThreadWorld({ messages: [tmk(1)] })
    installBrowserStubs()
    renderApp('/w/3/c/7?thread=1')
    await findReplyBox()
    const col = await findThreadColumn()
    selectFiles([file('a.png', 'image/png')], col)
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    ;(FakeXHR.instances[0] as FakeXHR).respond(429, { code: 'rate_limited', message: LIMIT })
    expect(await within(previewOf('a.png', col)).findByText(LIMIT)).toBeInTheDocument()
    await userEvent.setup().click(within(col).getByRole('button', { name: 'a.png をもう一度アップロード' }))
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(2))
    expect(within(previewOf('a.png', col)).queryByText(LIMIT)).toBeNull()
  })

  it('P12：5 枚のうち、あとの 3 枚が断られると、2 枚は付き、3 枚に理由と「もう一度」', async () => {
    const aw = makeAttachWorld({ messages: [] })
    renderApp('/w/3/c/7')
    await findBox()
    selectFiles([1, 2, 3, 4, 5].map((n) => file(`${n}.png`, 'image/png')))
    for (let i = 0; i < 5; i++) {
      await waitFor(() => expect(aw.xhrs().length).toBeGreaterThan(i))
      const x = aw.xhrs()[i] as FakeXHR
      if (i < 2) {
        aw.finish(x)
      } else {
        x.respond(429, { code: 'rate_limited', message: LIMIT })
      }
    }
    await waitFor(() => expect(screen.getAllByText(LIMIT)).toHaveLength(3))
    expect(previewNames()).toHaveLength(5)
    expect(screen.getAllByRole('button', { name: /をもう一度アップロード$/ })).toHaveLength(3)
  })

  it('P13：届かず、理由の聞き直しが断られると、見本が残り、回数の理由', async () => {
    const aw = makeAttachWorld({ messages: [] })
    aw.onProbe = refused
    renderApp('/w/3/c/7')
    await findBox()
    selectFiles([file('a.png', 'image/png')])
    await waitUploads(1)
    ;(aw.xhrs()[0] as FakeXHR).networkError()
    expect(await within(previewOf('a.png')).findByText(LIMIT)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'a.png をもう一度アップロード' })).toBeInTheDocument()
  })

  it('b3/U2：「×」で消える', async () => {
    const { aw } = await deniedUpload()
    fireEvent.click(screen.getByRole('button', { name: 'a.png を外す' }))
    expect(queryPreview('a.png')).toBeNull()
    expect(aw.xhrs()).toHaveLength(1)
  })

  it('b4・b2/U3：離れて戻っても、見本と理由が残り、「もう一度」で送れる', async () => {
    const { aw, retry } = await deniedUpload()
    await browserPush('/w/3/c/8')
    await settle()
    await browserPush('/w/3/c/7')
    expect(await within(await waitFor(() => previewOf('a.png'))).findByText(LIMIT)).toBeInTheDocument()
    fireEvent.click(retry())
    await waitUploads(2)
    aw.finish(aw.xhrs()[1] as FakeXHR)
    await waitFor(() => expect(screen.queryByText(LIMIT)).toBeNull())
  })

  const leaveAndBack = async () => {
    await browserPush('/w/3/c/8')
    await settle()
    await browserPush('/w/3/c/7')
    await findBox()
  }
  // U1：送っている画面。
  async function uploading() {
    const aw = makeAttachWorld({ messages: [] })
    renderApp('/w/3/c/7')
    await findBox()
    selectFiles([file('a.png', 'image/png')])
    await waitUploads(1)
    return { aw, deny: () => act(() => (aw.xhrs()[0] as FakeXHR).respond(429, { code: 'rate_limited', message: LIMIT })) }
  }

  it('b3/U1：送っている間の「×」で、送るのをやめて消える', async () => {
    const { aw } = await uploading()
    fireEvent.click(screen.getByRole('button', { name: 'a.png を外す' }))
    expect(queryPreview('a.png')).toBeNull()
    expect((aw.xhrs()[0] as FakeXHR).aborted).toBe(true)
  })

  it('b4/U1：送っている間に離れても送り続け、断りは、戻った時の見本に残っている', async () => {
    const { aw, deny } = await uploading()
    await browserPush('/w/3/c/8')
    await settle()
    expect((aw.xhrs()[0] as FakeXHR).aborted).toBe(false)
    deny()
    await browserPush('/w/3/c/7')
    expect(await within(await waitFor(() => previewOf('a.png'))).findByText(LIMIT)).toBeInTheDocument()
  })

  it('b4/U3・b3/U3：もう一度離れて戻っても残り、「×」で消える', async () => {
    await deniedUpload()
    await leaveAndBack()
    await leaveAndBack()
    expect(await within(await waitFor(() => previewOf('a.png'))).findByText(LIMIT)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'a.png を外す' }))
    expect(queryPreview('a.png')).toBeNull()
  })

  // 読み込み直し：画面とページの中の覚えを消して、もう一度出す。
  const reload = () => {
    cleanup()
    resetAttachmentUploadsForTest()
    renderApp('/w/3/c/7')
  }
  it.each([
    ['U1', async () => void (await uploading())],
    ['U2', async () => void (await deniedUpload())],
    [
      'U3',
      async () => {
        await deniedUpload()
        await leaveAndBack()
      },
    ],
  ])('b5/%s：読み込み直すと、知らせにファイルの名前が出る', async (_name, start) => {
    await start()
    reload()
    expect(await screen.findByText(/a\.png/)).toBeInTheDocument()
    expect(queryPreview('a.png')).toBeNull()
  })

  it.each([
    ['U1', async () => void (await uploading())],
    [
      'U3',
      async () => {
        await deniedUpload()
        await leaveAndBack()
      },
    ],
  ])('b6/%s：メッセージは送れない', async (_name, start) => {
    await start()
    fireEvent.change(await findBox(), { target: { value: '写真です' } })
    expect(isInert(sendButton())).toBe(true)
  })

  it('P14：前の取り消しの送り直しが断られても、取り消しは残り、アップロードは進む', async () => {
    const aw = makeAttachWorld({ messages: [] })
    aw.onCancel = refused
    renderApp('/w/3/c/7')
    await findBox()
    selectFiles([file('a.png', 'image/png')])
    await waitUploads(1)
    fireEvent.click(screen.getByRole('button', { name: 'a.png を外す' }))
    await waitFor(() => expect(aw.cancels.length).toBeGreaterThan(0))
    const before = aw.cancels.length
    selectFiles([file('b.png', 'image/png')])
    await waitUploads(2)
    expect(aw.cancels.length).toBeGreaterThan(before)
    aw.finish(aw.xhrs()[1] as FakeXHR)
    await settle()
    expect(previewNames()).toEqual(['b.png'])
    const count = aw.cancels.length
    aw.onCancel = null
    selectFiles([file('c.png', 'image/png')])
    await waitUploads(3)
    expect(aw.cancels.length).toBeGreaterThan(count) // 残っていたので、もう一度送った
  })
})

describe('アバター', () => {
  it('P15・P16：理由と「もう一度」。押すと同じファイルを送り、見本が替わる', async () => {
    const s = makeProfileWorld()
    renderApp('/me')
    await waitLoaded()
    const x = await pick(s)
    s.failUpload(x, 429, 'rate_limited', LIMIT)
    expect(await within(section()).findByText(LIMIT)).toBeInTheDocument()
    fireEvent.click(within(section()).getByRole('button', { name: 'もう一度' }))
    await waitFor(() => expect(FakeXHR.instances).toHaveLength(2))
    expect((FakeXHR.instances[1] as FakeXHR).body).toBe(x.body)
    expect(within(section()).queryByText(LIMIT)).toBeNull()
    expect(pickButton()).toHaveAccessibleName('アップロードをやめる')
  })
})

describe('招待リンクの確かめ（I1・I2・I3）', () => {
  const token = 'A'.repeat(43)
  const KEY = `GET /api/invites/${token}`
  const joinable = () => json(200, { workspace_name: '開発チーム', status: 'joinable' })
  const retryButton = () => screen.getByRole('button', { name: 'もう一度試す' })

  async function deniedInvite(extra: Parameters<typeof stubServer>[0] = {}) {
    let answer: () => Response | Promise<Response> = refused
    const server = stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': () => json(200, { workspaces: [] }), [KEY]: () => answer(), ...extra })
    renderApp(`/invite/${token}`)
    expect(await screen.findByText(LIMIT)).toBeInTheDocument()
    return { server, set: (a: typeof answer) => (answer = a), count: () => server.count(KEY) }
  }

  it('P23・c1/I1：回数の理由と「もう一度試す」。「届きません」「使えません」は出ない', async () => {
    await deniedInvite()
    expect(retryButton()).toBeInTheDocument()
    expect(screen.queryByText(/届きません|使えません/)).toBeNull()
  })

  it('P24・c1/I3・c3：もう一度も断られたら同じ。通れば「参加しますか？」', async () => {
    const s = await deniedInvite()
    const wait = pending()
    s.set(() => wait.handler(undefined))
    const button = retryButton()
    act(() => {
      button.click()
      button.click() // 確かめている間の 2 回目は、何もしない
    })
    expect(s.count()).toBe(2)
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByText(LIMIT)).toBeInTheDocument()
    s.set(joinable)
    fireEvent.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    expect(await screen.findByRole('button', { name: '参加する' })).toBeInTheDocument()
    expect(s.count()).toBe(3)
  })

  it('P24・c2/I3：登録の直後の人は、確かめが通ると、そのまま参加する', async () => {
    markAutoJoin(token, 1)
    const s = await deniedInvite({ [`POST /api/invites/${token}/join`]: refused })
    expect(hasAutoJoin(token, 1)).toBe(true)
    s.set(joinable)
    fireEvent.click(retryButton())
    await waitFor(() => expect(s.server.count(`POST /api/invites/${token}/join`)).toBe(1))
    // P28：そのままの参加も断られると、「参加しますか？」に戻り、理由。もう自動では参加しない。
    expect(await screen.findByRole('button', { name: '参加する' })).toBeInTheDocument()
    expect(screen.getByText(JOIN_LIMIT)).toBeInTheDocument()
    expect(hasAutoJoin(token, 1)).toBe(false)
  })

  it('P25・c4/I2：タブに戻るたびに、1 回だけ確かめ直す', async () => {
    const s = await deniedInvite()
    for (let i = 2; i <= 3; i++) {
      await returnToTab()
      await waitFor(() => expect(s.count()).toBe(i))
      await settle()
      expect(s.count()).toBe(i)
    }
  })

  it('P26・c5/I2：線がつながると、1 回だけ確かめ直す', async () => {
    const s = await deniedInvite()
    s.set(joinable)
    await connect()
    expect(await screen.findByRole('button', { name: '参加する' }, { timeout: 6000 })).toBeInTheDocument()
    expect(s.count()).toBe(2)
  }, 10_000)

  it('c4・c5/I1：確かめている間に合図が来ても、断りが返ったら、もう確かめない', async () => {
    const wait = pending()
    const server = stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': () => json(200, { workspaces: [] }), [KEY]: wait.handler })
    renderApp(`/invite/${token}`)
    await waitFor(() => expect(server.count(KEY)).toBe(1))
    await returnToTab()
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByText(LIMIT)).toBeInTheDocument()
    await settle(300)
    expect(server.count(KEY)).toBe(1)
  })
})

describe('招待リンクの確かめ：残りのマス', () => {
  const token = 'A'.repeat(43)
  const KEY = `GET /api/invites/${token}`
  const joinable = () => json(200, { workspace_name: '開発チーム', status: 'joinable' })

  // I1（はじめの確かめ中）か I3（「もう一度試す」の確かめ中）まで進める。
  async function checking(state: 'I1' | 'I3', extra: Parameters<typeof stubServer>[0] = {}) {
    const wait = pending()
    let first = state === 'I3'
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': () => json(200, { workspaces: [] }),
      [KEY]: () => {
        if (first) {
          first = false
          return refused()
        }
        return wait.handler(undefined)
      },
      ...extra,
    })
    renderApp(`/invite/${token}`)
    if (state === 'I3') {
      fireEvent.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    }
    const n = state === 'I3' ? 2 : 1
    await waitFor(() => expect(server.count(KEY)).toBe(n))
    return { wait, server, n }
  }

  it('c2/I1：はじめの確かめで使えると返ると、「参加しますか？」', async () => {
    const { wait } = await checking('I1')
    await act(async () => wait.resolve(joinable()))
    expect(await screen.findByRole('button', { name: '参加する' })).toBeInTheDocument()
  })

  it.each([
    ['c4', () => returnToTab()],
    ['c5', () => connect()],
  ])('%s/I3：「もう一度試す」の確かめ中に合図が来ても、断りが返ったら、もう確かめない', async (_name, signal) => {
    const { wait, server, n } = await checking('I3')
    await signal()
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByText(LIMIT)).toBeInTheDocument()
    await settle(300)
    expect(server.count(KEY)).toBe(n)
  })

  it('c5/I1：はじめの確かめ中に線がつながっても、断りが返ったら、もう確かめない', async () => {
    const { wait, server, n } = await checking('I1')
    await connect()
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByText(LIMIT)).toBeInTheDocument()
    await settle(300)
    expect(server.count(KEY)).toBe(n)
  })

  // 線が切れて、つながり直す（はじめてつながる c5 とちがい、今の確かめは切れた線の向こうに残されたかもしれない。Q-654）。
  async function reconnect() {
    await connect()
    act(() => lastSocket().serverClose(1006))
    act(() => void window.dispatchEvent(new Event('online')))
    await connect()
  }

  it.each(['I1', 'I3'] as const)('c7/%s：確かめている途中に線がつなぎ直ったら、返事の来ない確かめを捨てて、もう 1 回だけ確かめる', async (state) => {
    const { wait, server, n } = await checking(state)
    await reconnect()
    await waitFor(() => expect(server.count(KEY)).toBe(n + 1), { timeout: 6000 })
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByText(LIMIT)).toBeInTheDocument()
    await settle(300)
    expect(server.count(KEY)).toBe(n + 1)
  }, 15_000)

  it.each(['I1', 'I3'] as const)('c7/%s：つなぎ直ったすぐあとに断りが返ったら、もう確かめない', async (state) => {
    setSpreadForTest(() => 800) // ずらす長さ（ふだんのテストは 0＝すぐ捨てる）。断りが、捨てるより先に返る形にする
    const { wait, server, n } = await checking(state)
    await reconnect()
    await act(async () => wait.resolve(refused()))
    expect(await screen.findByText(LIMIT)).toBeInTheDocument()
    await settle(1200)
    expect(server.count(KEY)).toBe(n)
  })

  it('c7/I2：断りが出ている時に線がつなぎ直ると、1 回だけ確かめ直す', async () => {
    const { wait, server, n } = await checking('I3')
    await act(async () => wait.resolve(refused()))
    await screen.findByText(LIMIT)
    await connect() // はじめのつながり（1 回確かめ直す＝c5）
    await waitFor(() => expect(server.count(KEY)).toBe(n + 1), { timeout: 6000 })
    await screen.findByRole('button', { name: 'もう一度試す' })
    act(() => lastSocket().serverClose(1006))
    act(() => void window.dispatchEvent(new Event('online')))
    await connect()
    await waitFor(() => expect(server.count(KEY)).toBe(n + 2), { timeout: 6000 })
    await settle(300)
    expect(server.count(KEY)).toBe(n + 2)
  }, 20_000)

  it.each(['I1', 'I3'] as const)('c6/%s：確かめている間に離れると、返事を捨てる', async (state) => {
    const { wait } = await checking(state)
    await browserPush('/me')
    await screen.findByRole('heading', { name: '自分の設定' })
    await act(async () => wait.resolve(refused()))
    await settle()
    expect(screen.queryByText(LIMIT)).toBeNull()
  })

  it('c6/I2：断りが出ている時に離れると、理由は残らない', async () => {
    const { wait } = await checking('I1')
    await act(async () => wait.resolve(refused()))
    await screen.findByText(LIMIT)
    await browserPush('/me')
    await screen.findByRole('heading', { name: '自分の設定' })
    expect(screen.queryByText(LIMIT)).toBeNull()
  })
})

describe('線の帯（B0〜B3）', () => {
  const socketsAre = (n: number) => waitFor(() => expect(FakeWebSocket.instances).toHaveLength(n), { timeout: 3000 })

  async function open() {
    const aw = makeAttachWorld({ messages: [mk(1)] })
    renderApp('/w/3/c/7')
    await findRowWith('本文1')
    await socketsAre(1)
    return aw.w
  }
  const close = (code: number) => act(() => lastSocket().serverClose(code))

  it('N1・N2・N6・d1/B0・d2/B3：最初から 4429 なら、タブが多すぎると出る。つながると消え、取り直す。ログインは確かめない', async () => {
    const w = await open()
    const me = w.count(/^GET \/api\/me$/)
    close(4429)
    expect(await screen.findByText(TOO_MANY)).toHaveAttribute('role', 'status')
    expect(screen.queryByText(CUT)).toBeNull()
    await socketsAre(2)
    expect(screen.getByText(TOO_MANY)).toBeInTheDocument() // つなぎ直している間も、帯はそのまま
    expect(w.count(/^GET \/api\/me$/)).toBe(me)
    w.msgs.push(mk(2, { body: '切れている間の文' }))
    act(() => lastSocket().serverHello())
    await waitFor(() => expect(screen.queryByText(TOO_MANY)).toBeNull())
    expect(await screen.findByText('切れている間の文')).toBeInTheDocument()
  })

  it('N3・d1/B2・d3/B3：通信が切れたあとの 4429、4429 のあとの通信切れで、文が替わる', async () => {
    await open()
    close(1006)
    expect(await screen.findByText(CUT)).toBeInTheDocument()
    await socketsAre(2)
    close(4429)
    expect(await screen.findByText(TOO_MANY)).toBeInTheDocument()
    act(() => void window.dispatchEvent(new Event('online'))) // 待たずにつなぐ（N4・d4）
    expect(FakeWebSocket.instances).toHaveLength(3)
    close(4429)
    expect(screen.getByText(TOO_MANY)).toBeInTheDocument() // d1/B3
    act(() => void window.dispatchEvent(new Event('online')))
    close(1006)
    expect(await screen.findByText(CUT)).toBeInTheDocument()
    expect(screen.queryByText(TOO_MANY)).toBeNull()
  })

  it('d5/B3：4429 のあとの 4401 は、ログインを確かめ直す', async () => {
    const w = await open()
    close(4429)
    act(() => void window.dispatchEvent(new Event('online')))
    const me = w.count(/^GET \/api\/me$/)
    close(4401)
    await waitFor(() => expect(w.count(/^GET \/api\/me$/)).toBeGreaterThan(me))
    expect(await screen.findByText(CUT)).toBeInTheDocument()
  })

  it('N7：画面を離れたら、もうつながない', async () => {
    const aw = makeAttachWorld({ messages: [] })
    const view = renderApp('/w/3/c/7')
    await findBox()
    await socketsAre(1)
    close(4429)
    await screen.findByText(TOO_MANY)
    view.unmount()
    await settle((RECONNECT_STEPS_MS[0] as number) + 200)
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(aw.w.calls.length).toBeGreaterThan(0)
  })

  it('N8・N9・d6：4429 の間だけ「見られている」と送らず、つながる・通信が切れると、また送る', async () => {
    const heard: boolean[] = []
    class Channel {
      static all: Channel[] = []
      onmessage: ((e: MessageEvent) => void) | null = null
      constructor() {
        Channel.all.push(this)
      }
      postMessage(data: { watched: boolean }) {
        heard.push(data.watched)
      }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', Channel)
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    await open()
    fireEvent.focus(window)
    expect(heard.at(-1)).toBe(true) // B0
    close(4429)
    await waitFor(() => expect(heard.at(-1)).toBe(false)) // B3
    fireEvent.focus(window)
    expect(heard.at(-1)).toBe(false)
    act(() => void window.dispatchEvent(new Event('online')))
    close(1006)
    await waitFor(() => expect(heard.at(-1)).toBe(true)) // B2
    act(() => void window.dispatchEvent(new Event('online')))
    close(4429)
    await waitFor(() => expect(heard.at(-1)).toBe(false))
    act(() => void window.dispatchEvent(new Event('online')))
    act(() => lastSocket().serverHello())
    await waitFor(() => expect(heard.at(-1)).toBe(true)) // B1
  })

  const online = () => act(() => void window.dispatchEvent(new Event('online')))
  // 状態を作る。B0 最初のつなぎ・B1 つながっている・B2 切れてつなぎ直し中。
  async function openAt(state: string) {
    const w = await open()
    if (state === 'B1') {
      act(() => lastSocket().serverHello())
    }
    if (state === 'B2') {
      close(1006)
      await screen.findByText(CUT)
    }
    return w
  }

  it('d2/B0：最初のつなぎでつながると、帯は出ない', async () => {
    await openAt('B1')
    await settle()
    expect(screen.queryByText(CUT)).toBeNull()
    expect(screen.queryByText(TOO_MANY)).toBeNull()
  })

  it('d2/B2：切れたあとにつながると、帯が消え、切れていた間の分を取り直す', async () => {
    const w = await openAt('B2')
    w.msgs.push(mk(2, { body: '切れている間の文' }))
    online()
    act(() => lastSocket().serverHello())
    expect(await screen.findByText('切れている間の文')).toBeInTheDocument()
    expect(screen.queryByText(CUT)).toBeNull()
  })

  it.each(['B0', 'B1'])('d3/%s：通信が切れると「接続が切れています」', async (state) => {
    await openAt(state)
    close(1006)
    expect(await screen.findByText(CUT)).toBeInTheDocument()
  })

  it('d3/B2：つなぎ直しも切れると、帯はそのまま', async () => {
    await openAt('B2')
    online()
    close(1006)
    expect(screen.getByText(CUT)).toBeInTheDocument()
  })

  it.each(['B0', 'B1'])('d4/%s：タブに戻っても、新しい線は作らない', async (state) => {
    await openAt(state)
    await returnToTab()
    await settle()
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it.each([
    ['d4/B2', 1006],
    ['d4/B3・N4', 4429],
  ])('%s：タブに戻ると、待たずにつなぐ', async (_name, code) => {
    await open()
    vi.spyOn(Math, 'random').mockReturnValue(1) // 待つ長さを、いちばん長くする
    close(code)
    online()
    close(code) // 2 回続けて断られ、次までの待ちが長くなった
    expect(FakeWebSocket.instances).toHaveLength(2)
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    expect(FakeWebSocket.instances).toHaveLength(3)
  })

  it.each(['B0', 'B1', 'B2'])('d5/%s：4401 は、ログインを確かめ直し、「接続が切れています」', async (state) => {
    const w = await openAt(state)
    if (state === 'B2') {
      online()
    }
    const me = w.count(/^GET \/api\/me$/)
    close(4401)
    await waitFor(() => expect(w.count(/^GET \/api\/me$/)).toBeGreaterThan(me))
    expect(await screen.findByText(CUT)).toBeInTheDocument()
  })

  it('N5：4429 が続くと、つなぎ直しまでの間が、いちばん長い段（30 秒）まで延びる', async () => {
    await open()
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const waits: number[] = []
    const real = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      waits.push(ms ?? 0)
      return real(fn, ms, ...(rest as []))
    }) as typeof setTimeout)
    for (let i = 0; i <= RECONNECT_STEPS_MS.length; i++) {
      waits.length = 0
      close(4429)
      const want = RECONNECT_STEPS_MS[Math.min(i, RECONNECT_STEPS_MS.length - 1)] as number
      expect(waits).toContain(want)
      online()
    }
    expect(RECONNECT_STEPS_MS.at(-1)).toBe(30_000)
  })
})
