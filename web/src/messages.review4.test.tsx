import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readMessageDraft, returnPendingToDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { json, loggedIn, pending, renderApp, stubServer, type Handler, type Handlers } from './test/helpers.tsx'

// かたまり 4 の PR 前レビューで見つかった問題の、直したあとの動きを確かめるテスト。
//   1. 会話を開いていない間に「直さないと送れない」と断られたら、戻ったときに理由も出る（F-11「直さないと送れない断り」）
//   2. 押したボタンが消える・押せなくなるとき、フォーカスが行き場を失わない
//   3. 「取り消す」のあと、すぐ取り直す（じつは届いていた分が、すぐ一覧に出る。Q-39）
//   4. 一覧を読めなかったままのところへ「つながった」の知らせが来たら、自分で読み直す

const LIST = 'GET /api/workspaces/3/conversations/7/messages'
const POST = 'POST /api/workspaces/3/conversations/7/messages'
const afterKey = (seq: number) => `${LIST}?after=${seq}`
const beforeKey = (seq: number) => `${LIST}?before=${seq}`

const NOT_FOUND_ALERT = 'この会話は見つかりません。送れませんでした。'
const LOAD_FAILED = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const KEY_A = 'aaaaaaaaaaaaaaaaaaaaaa'

const team = { id: 3, name: '開発チーム' }
const conversations = [
  { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 },
  { id: 8, kind: 'channel', name: 'random', is_private: false, is_general: false, joined: true, member_count: 1 },
]
const taroUser = { id: 1, display_name: '山田 太郎' }
const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()

const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))

function msg(seq: number, body?: string, clientKey?: string) {
  return {
    id: seq,
    seq,
    user: taroUser,
    body: body ?? `本文${seq}`,
    created_at: new Date(BASE_TIME + seq * 60_000).toISOString(),
    ...(clientKey === undefined ? {} : { client_key: clientKey }),
  }
}

function page(messages: ReturnType<typeof msg>[], hasOlder = false): Handler {
  return () => json(200, { messages, has_older: hasOlder, has_newer: false })
}

function base(extra: Handlers = {}): Handlers {
  return {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [team] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations }),
    [LIST]: page([]),
    [afterKey(0)]: page([]),
    'GET /api/workspaces/3/conversations/8/messages': page([]),
    ...extra,
  }
}

async function findBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

function sendButton() {
  return screen.getByRole('button', { name: '送信' })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

describe('会話を開いていない間に断られた文は、理由と一緒に残る', () => {
  it('返事を待っている間に別の会話へ移り、その間に断られた → 戻ると、薄いメッセージに理由が出ている。入力欄に戻して書き換えると、理由は消える', async () => {
    const user = userEvent.setup()
    const slow = pending()
    // 断られたあとの一覧は読めない（読めて、まだ入っていると分かれば、この理由は消える。L-140）。
    let refused = false
    const workspace = () => (refused ? json(500, { code: 'internal', message: 'x' }) : json(200, { workspace: team, conversations }))
    stubServer(base({ [POST]: slow.handler, 'GET /api/workspaces/3': workspace }))
    renderApp('/w/3/c/7')

    await user.type(await findBox(), '消えた会話への文')
    await user.click(sendButton())
    await screen.findByText('送っています…')

    await user.click(await screen.findByRole('link', { name: /random/ }))
    await screen.findByRole('heading', { name: '# random' })
    refused = true
    await act(async () => {
      slow.resolve(json(404, { code: 'not_found', message: '見つかりません' }))
      await new Promise((resolve) => setTimeout(resolve, 30))
    })

    await user.click(screen.getByRole('link', { name: /general/ }))
    const box = await findBox()
    expect(box).toHaveValue('')
    expect(await screen.findByText(NOT_FOUND_ALERT)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '入力欄に戻す' }))
    expect(box).toHaveValue('消えた会話への文')
    expect(screen.getByText(NOT_FOUND_ALERT)).toBeInTheDocument()
    expect(box).not.toHaveAttribute('readonly')

    await user.type(box, 'あ')
    expect(screen.queryByText(NOT_FOUND_ALERT)).not.toBeInTheDocument()
    expect(readMessageDraft(1, 7).returnedError).toBeUndefined()
  })

  it('覚える場所：理由は文と一緒に残り、書きかけを書き換えると消える', () => {
    writeMessageDraft(1, 7, { body: '', pending: { body: '長すぎる文', clientKey: KEY_A } })

    const returned = returnPendingToDraft(1, 7, KEY_A, '長すぎます')
    expect(returned).toEqual({ body: '長すぎる文', pending: null, returnedError: '長すぎます' })
    // 読み込み直したあと（sessionStorage から読む）でも、理由が残っている。
    expect(readMessageDraft(1, 7)).toEqual({ body: '長すぎる文', pending: null, returnedError: '長すぎます' })

    writeMessageDraft(1, 7, { body: '直した文', pending: null })
    expect(readMessageDraft(1, 7)).toEqual({ body: '直した文', pending: null })
  })

  it('覚える場所：sessionStorage に書けないときも、理由はページの中に覚える', () => {
    writeMessageDraft(1, 7, { body: '', pending: { body: '文', clientKey: KEY_A } })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱいです', 'QuotaExceededError')
    })

    returnPendingToDraft(1, 7, KEY_A, '理由です')

    expect(readMessageDraft(1, 7)).toEqual({ body: '文', pending: null, returnedError: '理由です' })
  })
})

describe('押したボタンが消える・押せなくなるとき、フォーカスが行き場を失わない', () => {
  it('「送信」ボタンを押して送ると、フォーカスは入力欄に移る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ [POST]: slow.handler }))
    renderApp('/w/3/c/7')

    const box = await findBox()
    await user.type(box, 'こんにちは')
    await user.click(sendButton())

    await screen.findByText('送っています…')
    expect(box).toHaveFocus()
  })

  it('「もう一度送る」を押すと、ボタンは消えて、フォーカスは入力欄に移る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    let n = 0
    const post: Handler = (body, signal) => {
      n += 1
      return n === 1 ? networkDown(body, signal) : slow.handler(body, signal)
    }
    stubServer(base({ [POST]: post }))
    renderApp('/w/3/c/7')

    const box = await findBox()
    await user.type(box, 'こんにちは')
    await user.click(sendButton())
    const resend = await screen.findByRole('button', { name: 'もう一度送る' })
    // 送れなかったあとの名前。
    expect(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).toBeInTheDocument()

    await user.click(resend)

    await screen.findByText('送っています…')
    expect(screen.getByRole('listitem', { name: '送信中のメッセージ' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).not.toBeInTheDocument()
    expect(box).toHaveFocus()
  })

  it('古い分を全部読み終えてボタンが消えると、フォーカスはメッセージの枠に移る。読み込み中も、ボタンは同じもののまま', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ [LIST]: page([msg(11), msg(12)], true), [afterKey(12)]: page([]), [beforeKey(11)]: slow.handler }))
    renderApp('/w/3/c/7')

    const button = await screen.findByRole('button', { name: 'さらに古いメッセージを読み込む' })
    await user.click(button)
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
    // 読み込み中も、押した人のフォーカスはボタンに残っている。
    expect(button).toHaveFocus()

    await act(async () => {
      slow.resolve(json(200, { messages: [msg(9), msg(10)], has_older: false, has_newer: false }))
      await new Promise((resolve) => setTimeout(resolve, 30))
    })

    await waitFor(() => expect(button).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('region', { name: '会話のメッセージ' })).toHaveFocus())
  })

  it('古い分の読み込みに失敗しても、同じボタンが「もう一度試す」に変わるだけで、フォーカスは残る', async () => {
    const user = userEvent.setup()
    stubServer(base({ [LIST]: page([msg(11), msg(12)], true), [afterKey(12)]: page([]), [beforeKey(11)]: networkDown }))
    renderApp('/w/3/c/7')

    const button = await screen.findByRole('button', { name: 'さらに古いメッセージを読み込む' })
    await user.click(button)

    await screen.findByText('古いメッセージを読み込めませんでした。')
    expect(button).toHaveTextContent('もう一度試す')
    expect(button).toHaveFocus()
  })

  it('一覧を読めなかったときの「もう一度試す」を押すと、ボタンは消えて、フォーカスは入力欄に移る', async () => {
    const user = userEvent.setup()
    let n = 0
    const list: Handler = (body, signal) => {
      n += 1
      return n === 1 ? networkDown(body, signal) : page([msg(1)])(body, signal)
    }
    stubServer(base({ [LIST]: list, [afterKey(1)]: page([]) }))
    renderApp('/w/3/c/7')

    await screen.findByText(LOAD_FAILED)
    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    await screen.findByText('本文1')
    expect(await findBox()).toHaveFocus()
  })
})

describe('読み直したら会話が見つからず、入力欄ごと消えた', () => {
  it('「もう一度試す」を押して入力欄に移ったフォーカスは、「この会話は見つかりません。」の文へ移る', async () => {
    const user = userEvent.setup()
    let n = 0
    const list: Handler = (body, signal) => {
      n += 1
      return n === 1 ? networkDown(body, signal) : json(404, { code: 'not_found', message: '見つかりません' })
    }
    // 断られたあとの一覧の読み直しは、返さない（返すと、聞き直しが始まって文が一度消える。L-194）。
    let reads = 0
    const workspace: Handler = () => {
      reads += 1
      return reads === 1 ? json(200, { workspace: team, conversations }) : new Promise<Response>(() => {})
    }
    stubServer(base({ [LIST]: list, 'GET /api/workspaces/3': workspace }))
    renderApp('/w/3/c/7')

    await screen.findByText(LOAD_FAILED)
    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    const notice = await screen.findByText('この会話は見つかりません。')
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()
    expect(notice).toHaveFocus()
  })
})

describe('「取り消す」のあと、すぐ取り直す（Q-39）', () => {
  it('送れなかったと出たが、じつは届いていた → 「取り消す」を押すと、すぐ一覧に出る', async () => {
    const user = userEvent.setup()
    const stored: ReturnType<typeof msg>[] = []
    // 送信は「届かない」と見えるが、サーバーには入っている。
    const post: Handler = (body) => {
      const { body: text, client_key: key } = body as { body: string; client_key: string }
      stored.push(msg(1, text, key))
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    // 取り消す前の取り直し（タブに戻った、など）では出さず、取り消したあとの取り直しで出す。
    let cancelled = false
    const after0: Handler = () => json(200, { messages: cancelled ? stored : [], has_older: false, has_newer: false })
    stubServer(base({ [POST]: post, [afterKey(0)]: after0, [afterKey(1)]: page([]) }))
    renderApp('/w/3/c/7')

    await user.type(await findBox(), 'じつは届いた文')
    await user.click(sendButton())
    const cancel = await screen.findByRole('button', { name: '取り消す' })

    cancelled = true
    await user.click(cancel)
    // 押した「取り消す」は消えるので、フォーカスは入力欄へ（F-11「押したものが消えるとき」。focusScenes.test.tsx の表）。
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())

    const list = await screen.findByRole('list', { name: 'メッセージの一覧' })
    await waitFor(() => expect(within(list).getByText('じつは届いた文')).toBeInTheDocument())
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
  })
})

describe('一覧を読めなかったままのところへ、「つながった」の知らせが来た', () => {
  it('「もう一度試す」を押さなくても、自分で読み直して、メッセージを出す', async () => {
    let n = 0
    const list: Handler = (body, signal) => {
      n += 1
      return n === 1 ? networkDown(body, signal) : page([msg(1)])(body, signal)
    }
    stubServer(base({ [LIST]: list, [afterKey(1)]: page([]) }))
    renderApp('/w/3/c/7')
    await screen.findByText(LOAD_FAILED)

    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    act(() => {
      lastSocket().serverHello()
    })

    expect(await screen.findByText('本文1')).toBeInTheDocument()
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument()
  })
})
