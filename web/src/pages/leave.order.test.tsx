import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { isCovered } from '../lib/cover.ts'
import { FakeWebSocket, lastSocket } from '../test/fakeWebSocket.ts'
import { chooseLeave, findChannelDots, openChannelMenu, queryChannelDots } from '../test/channelMenu.ts'
import { browserPush, json, loggedIn, pending, renderApp, stubServer, type Handlers } from '../test/helpers.tsx'

// L-203 の段 10：会話の見出しの「…」とメンバーの印（画面設計書 S-05・final.md の表⑧）。
// テストの名前の頭は、表⑧の行（状態）。×のマス（起こりえない）は、下の「起こりえないマス」にまとめて理由を書く。
//
// 起こりえないマス：
//   全員のチャンネル・入っていないパブリック・DM・抜けたあと：「…」がないので、「…」を押す・もう一度・抜ける・外／Esc は起きない
//   （抜けられない）。「…」閉じたまま：「抜ける」を選ぶ・外／Esc は、開いていないので起きない。

type Ch = { id: number; kind: 'channel'; name: string; is_private: boolean; is_general: boolean; description: string; joined: boolean; member_count: number }

const ch = (id: number, name: string, o: Partial<Ch> = {}): Ch => ({
  id, kind: 'channel', name, is_private: false, is_general: false, description: '', joined: true, member_count: 2, ...o,
})
const team = { id: 3, name: '開発チーム' }
const LEAVE = (id: number) => `POST /api/workspaces/3/conversations/${id}/leave`
const QUESTION = '#design から抜けますか？ また入るには、入っている人からの招待が要ります。'

function world() {
  const w = {
    channels: [
      ch(7, 'general', { is_general: true, member_count: 4 }),
      ch(8, 'random'),
      ch(9, 'design', { is_private: true }),
      ch(10, 'lounge', { joined: false, member_count: 1 }),
    ],
    leave: (id: number) => {
      const c = w.channels.find((x) => x.id === id)
      if (c?.joined) {
        c.joined = false
        c.member_count -= 1
        if (c.is_private) {
          w.channels = w.channels.filter((x) => x.id !== id)
        }
      }
      return new Response(null, { status: 204 })
    },
    handlers: (over: Handlers): Handlers => {
      const h: Handlers = {
        'GET /api/me': loggedIn,
        'GET /api/workspaces': () => json(200, { workspaces: [{ ...team, is_owner: false }] }),
        'GET /api/workspaces/3': () => json(200, { workspace: team, conversations: w.channels, is_owner: false }),
      }
      for (const id of [7, 8, 9, 10]) {
        const messages = () =>
          w.channels.some((c) => c.id === id)
            ? json(200, { messages: [], has_older: false, has_newer: false })
            : json(404, { code: 'not_found', message: '見つかりません' })
        h[`GET /api/workspaces/3/conversations/${id}/messages`] = messages
        h[`GET /api/workspaces/3/conversations/${id}/messages?after=0`] = messages
        h[LEAVE(id)] = () => w.leave(id)
      }
      return { ...h, ...over }
    },
  }
  return w
}

async function open(path: string, over: Handlers = {}) {
  const w = world()
  const server = stubServer(w.handlers(over))
  const user = userEvent.setup()
  renderApp(path)
  await waitFor(() => expect(document.querySelector('.ws-main-header h2')).not.toBeNull())
  await screen.findByRole('textbox', { name: 'メッセージ' }).catch(() => undefined)
  return { w, server, user }
}

const later = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
const heading = () => document.querySelector('.ws-main-header h2') as HTMLElement
const header = () => heading().closest('header') as HTMLElement
const menu = () => screen.queryByRole('menu')
const frameTexts = () => [...document.querySelectorAll('.away-notice')].map((e) => e.textContent ?? '')
const backdrop = () => document.querySelector('.row-menu-back') as HTMLElement
const push = async () => {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => lastSocket().serverHello())
  await later(30)
}
const channelsChanged = () => act(() => lastSocket().serverSend({ type: 'channels', workspace_id: 3 }))

describe('⑧ 見出しの形（K19）', () => {
  it('⑧全員のチャンネル：「…」はない。人の印＋数字で、「メンバー 4 人」を読み上げる（公開なので押せない形）', async () => {
    await open('/w/3/c/7')
    expect(queryChannelDots()).toBeNull()
    expect(within(header()).queryByRole('button', { name: /メンバー/ })).toBeNull()
    expect(within(header()).getByText('メンバー 4 人')).toHaveClass('visually-hidden')
    expect(header().querySelector('.ws-members-count [aria-hidden="true"]:last-child')?.textContent).toBe('4')
    expect(header().querySelector('.ws-members-count svg')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('⑧パブリック・入っていない／⑧抜けた後：「…」はない。メンバーは押せない形', async () => {
    await open('/w/3/c/10')
    expect(queryChannelDots()).toBeNull()
    expect(within(header()).getByText('メンバー 1 人')).toHaveClass('visually-hidden')
  })

  it('⑧プライベート：メンバーは押せるボタン（読み上げの名前は「メンバー 2 人」）。「…」の読み上げの名前は「#design の操作」', async () => {
    await open('/w/3/c/9')
    expect(within(header()).getByRole('button', { name: 'メンバー 2 人' }).textContent).toBe('2')
    expect((await findChannelDots()).getAttribute('aria-label')).toBe('#design の操作')
    // 見出しに、ボタンのままの「抜ける」は置かない（Q-987）。
    expect(screen.queryByRole('button', { name: 'チャンネルから抜ける' })).toBeNull()
  })
})

describe('⑧「…」を開く・閉じる（K20）', () => {
  it('閉→開く。中は赤い「チャンネルから抜ける」だけ。開いている間は会話を「見ていない」', async () => {
    const { user } = await open('/w/3/c/8')
    expect(isCovered()).toBe(false)
    await openChannelMenu(user)
    const items = screen.getAllByRole('menuitem')
    expect(items.map((i) => [i.textContent, i.getAttribute('data-menu')])).toEqual([['チャンネルから抜ける', 'leave']])
    expect(isCovered()).toBe(true)
  })

  it('開いてから 0.5 秒の内の 2 回目では閉じない。後は閉じて「…」へ', async () => {
    const { user, server } = await open('/w/3/c/8')
    await openChannelMenu(user)
    await user.click(backdrop())
    expect(menu()).not.toBeNull()
    await later(520)
    await user.click(backdrop())
    await waitFor(() => expect(menu()).toBeNull())
    await waitFor(async () => expect(await findChannelDots()).toHaveFocus())
    expect(server.count(LEAVE(8))).toBe(0)
    expect(isCovered()).toBe(false)
  })

  it('Esc で閉じて「…」へ', async () => {
    const { user } = await open('/w/3/c/8')
    await openChannelMenu(user)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(menu()).toBeNull())
    await waitFor(async () => expect(await findChannelDots()).toHaveFocus())
  })

  it('画面を移ると閉じる', async () => {
    const { user } = await open('/w/3/c/8')
    await openChannelMenu(user)
    await act(() => browserPush('/w/3/c/7'))
    await waitFor(() => expect(menu()).toBeNull())
    expect(isCovered()).toBe(false)
  })

  it('開いたまま、ほかのタブで抜けたら、閉じて、フォーカスは会話の名前へ（K21）', async () => {
    const { user, w } = await open('/w/3/c/8')
    await push()
    await openChannelMenu(user)
    w.leave(8)
    channelsChanged()
    await screen.findByRole('button', { name: '参加する' })
    await waitFor(() => expect(menu()).toBeNull())
    expect(queryChannelDots()).toBeNull()
    await waitFor(() => expect(heading()).toHaveFocus())
    expect(isCovered()).toBe(false)
  })

  it('閉じている「…」にフォーカスがあるまま、ほかのタブで抜けたら、会話の名前へ', async () => {
    const { w } = await open('/w/3/c/8')
    await push()
    const dots = await findChannelDots()
    act(() => dots.focus())
    w.leave(8)
    channelsChanged()
    await screen.findByRole('button', { name: '参加する' })
    await waitFor(() => expect(heading()).toHaveFocus())
  })

  it('開いたまま、名前と人数が変わっても開いたまま。読み上げの名前は新しくなる', async () => {
    const { user, w } = await open('/w/3/c/8')
    await push()
    await openChannelMenu(user)
    Object.assign(w.channels[1], { name: 'zatsudan', member_count: 5 })
    channelsChanged()
    await waitFor(() => expect(document.querySelector('[data-channel-dots]')?.getAttribute('aria-label')).toBe('#zatsudan の操作'))
    expect(menu()).not.toBeNull()
  })
})

describe('⑧返事を待つ間（Q-1033・I3）', () => {
  it('パブリックはすぐ送る。「…」は薄くなり、「抜けています…」を読み上げる（画面には出さない）。見出しに文は足さない', async () => {
    const reply = pending()
    const { user, server } = await open('/w/3/c/8', { [LEAVE(8)]: reply.handler })
    await chooseLeave(user)
    await waitFor(() => expect(server.count(LEAVE(8))).toBe(1))
    const dots = await findChannelDots()
    await waitFor(() => expect(dots).toHaveFocus())
    expect(dots).toHaveClass('is-leaving')
    const status = within(header()).getByText('抜けています…')
    expect(status).toHaveClass('visually-hidden')
    expect(status).toHaveAttribute('aria-live', 'polite')
    // 開ける。中は「抜けています…」で、押しても送らない。
    await openChannelMenu(user)
    const item = screen.getByRole('menuitem', { name: '抜けています…' })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    await user.click(item)
    expect(server.count(LEAVE(8))).toBe(1)
  })

  it('成功：「…」が消え、「参加する」に。「チャンネルから抜けました。」は読み上げだけ。フォーカスは名前', async () => {
    const { user, server } = await open('/w/3/c/8')
    await chooseLeave(user)
    await screen.findByRole('button', { name: '参加する' })
    expect(server.count(LEAVE(8))).toBe(1)
    expect(queryChannelDots()).toBeNull()
    expect(within(header()).getByText('チャンネルから抜けました。')).toHaveClass('visually-hidden')
    await waitFor(() => expect(heading()).toHaveFocus())
  })

  it('失敗：「…」が戻る。文は上の知らせの枠だけ（見出しには出さない。Q-1036）。頼み直すと前の文は消える', async () => {
    let fail = true
    const { user, w, server } = await open('/w/3/c/8', {
      [LEAVE(8)]: () => (fail ? json(500, { code: 'internal', message: '' }) : w.leave(8)),
    })
    await chooseLeave(user)
    const text = '#random から抜けられませんでした。少ししてから、もう一度試してください。'
    await waitFor(() => expect(frameTexts().join()).toContain(text))
    expect(header().querySelector('.failure-list, .alert-box, .ws-main-alert')).toBeNull()
    expect(await findChannelDots()).not.toHaveClass('is-leaving')
    await waitFor(async () => expect(await findChannelDots()).toHaveFocus())
    fail = false
    await later(520)
    await chooseLeave(user)
    await screen.findByRole('button', { name: '参加する' })
    expect(server.count(LEAVE(8))).toBe(2)
    expect(frameTexts()).toEqual([])
  })

  it('待つ間に別の会話へ移って戻ると、「…」は薄いままで「抜けています…」。2 回は送らない。返事で外れる（Q-1069）', async () => {
    const reply = pending()
    const { user, server, w } = await open('/w/3/c/8', { [LEAVE(8)]: reply.handler })
    await chooseLeave(user)
    await waitFor(() => expect(server.count(LEAVE(8))).toBe(1))
    await act(() => browserPush('/w/3/c/7'))
    await waitFor(() => expect(heading().textContent).toContain('general'))
    await act(() => browserPush('/w/3/c/8'))
    await waitFor(() => expect(heading().textContent).toContain('random'))
    expect(await findChannelDots()).toHaveClass('is-leaving')
    await openChannelMenu(user)
    await user.click(screen.getByRole('menuitem', { name: '抜けています…' }))
    expect(server.count(LEAVE(8))).toBe(1)
    await act(async () => reply.resolve(w.leave(8)))
    await screen.findByRole('button', { name: '参加する' })
    await waitFor(() => expect(menu()).toBeNull())
    expect(queryChannelDots()).toBeNull()
  })

  it('戻ったあとの失敗：「…」が戻り、文は枠', async () => {
    const reply = pending()
    const { user, server } = await open('/w/3/c/8', { [LEAVE(8)]: reply.handler })
    await chooseLeave(user)
    await waitFor(() => expect(server.count(LEAVE(8))).toBe(1))
    await act(() => browserPush('/w/3/c/7'))
    await waitFor(() => expect(heading().textContent).toContain('general'))
    await act(() => browserPush('/w/3/c/8'))
    await waitFor(() => expect(heading().textContent).toContain('random'))
    await act(async () => reply.resolve(json(500, { code: 'internal', message: '' })))
    await waitFor(() => expect(frameTexts().join()).toContain('#random から抜けられませんでした。'))
    expect(await findChannelDots()).not.toHaveClass('is-leaving')
    await openChannelMenu(user)
    expect(screen.getByRole('menuitem').textContent).toBe('チャンネルから抜ける')
  })
})

describe('⑧プライベートの確かめ（Q-58・K21・M10）', () => {
  it('「抜ける」を選ぶと確かめが開き、問いにフォーカス（「…」へ戻して奪わない）。「…」は置いたまま', async () => {
    const { user, server } = await open('/w/3/c/9')
    await chooseLeave(user)
    const question = await screen.findByText(QUESTION)
    await later(50)
    expect(question).toHaveFocus()
    expect(menu()).toBeNull()
    expect(queryChannelDots()).not.toBeNull()
    expect(server.count(LEAVE(9))).toBe(0)
  })

  it.each([
    ['「やめる」', async (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: 'やめる' }))],
    ['Esc', async (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
  ])('確かめを%sで閉じたら「…」へ', async (_name, close) => {
    const { user } = await open('/w/3/c/9')
    await chooseLeave(user)
    await screen.findByText(QUESTION)
    await close(user)
    expect(screen.queryByText(QUESTION)).toBeNull()
    await waitFor(async () => expect(await findChannelDots()).toHaveFocus())
  })

  it('確かめが出ている間に、もう一度「抜ける」を選んでも、同じ確かめ 1 つのまま', async () => {
    const { user } = await open('/w/3/c/9')
    await chooseLeave(user)
    await screen.findByText(QUESTION)
    await later(520)
    await chooseLeave(user)
    await later(50)
    expect(screen.getAllByText(QUESTION)).toHaveLength(1)
  })

  it('返事待ち：「…」の中は押せない。失敗したら確かめは開いたまま、文は枠', async () => {
    const reply = pending()
    const { user, server } = await open('/w/3/c/9', { [LEAVE(9)]: reply.handler })
    await chooseLeave(user)
    await later(520)
    await user.click(screen.getByRole('button', { name: '抜ける' }))
    await waitFor(() => expect(server.count(LEAVE(9))).toBe(1))
    expect(await findChannelDots()).toHaveClass('is-leaving')
    await openChannelMenu(user)
    await user.click(screen.getByRole('menuitem', { name: '抜けています…' }))
    expect(server.count(LEAVE(9))).toBe(1)
    await act(async () => reply.resolve(json(500, { code: 'internal', message: '' })))
    await waitFor(() => expect(frameTexts().join()).toContain('#design から抜けられませんでした。'))
    expect(screen.getByText(QUESTION)).toBeInTheDocument()
  })

  it('確かめが出ている間に、ほかのタブで抜けたら、確かめも「…」も消える', async () => {
    const { user, w } = await open('/w/3/c/9')
    await push()
    await chooseLeave(user)
    await screen.findByText(QUESTION)
    w.leave(9)
    channelsChanged()
    await waitFor(() => expect(screen.queryByText(QUESTION)).toBeNull())
    await later(100)
    expect(document.activeElement).not.toBe(document.body)
    expect(queryChannelDots()).toBeNull()
  })

  it('DM の見出しには「…」もメンバーもない（DmHeader は変えない）', async () => {
    cleanup()
    const dm = { id: 20, partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: true } }
    await open('/w/3/c/20', {
      'GET /api/workspaces/3': () => json(200, { workspace: team, conversations: [ch(7, 'general', { is_general: true })], dms: [dm], is_owner: false }),
      'GET /api/workspaces/3/conversations/20/messages': () => json(200, { messages: [], has_older: false, has_newer: false }),
      'GET /api/workspaces/3/conversations/20/messages?after=0': () => json(200, { messages: [], has_older: false, has_newer: false }),
    })
    await waitFor(() => expect(heading().textContent).toContain('鈴木 次郎'))
    expect(queryChannelDots()).toBeNull()
    expect(within(header()).queryByText(/メンバー/)).toBeNull()
  })
})
