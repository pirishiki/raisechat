import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { failWith, FRAME_NAME, fullMsg, noticeTexts, open, REASON_A, REASON_B, rowWith, type S } from './test/awayOps.tsx'
import { json, pending } from './test/helpers.tsx'
import { connect, jiro, mk, push, pushTo, setupMobileSuite, settleFor } from './test/mobileWorld.tsx'

// リアクションの失敗と、入っていない会話の断りを、上の枠だけに出す（L-203 の K8・K23・K24・Q-938・Q-1030。表③）。
// 名前の [③b 失敗] などが表③のマス。ほかのマス：送る数・数の変わり方は reactions.test.tsx、続けて頼む・離れるは
// failureList.matrix.test.tsx の L6 と awayNotice.matrix.test.tsx。あとに回した「付ける」（③g）も awayNotice.matrix.test.tsx。
// 書かないマス：③b・③c の「本流とスレッドの 2 回目」は、次の PR（2-7。Q-1069）で直す。
setupMobileSuite()

const X = (emoji = '👍', reason = REASON_A) => `#random の ${emoji} を外せませんでした。${reason}`
const users = [{ id: 1, display_name: '山田 太郎' }]
const two = [{ emoji: '👍', count: 1, mine: true, users }, { emoji: '🎉', count: 1, mine: true, users }]
const removeKey = 'POST /api/workspaces/3/conversations/8/messages/5/reactions/remove'
const frames = (expected: string[]) => waitFor(() => expect(noticeTexts()).toEqual(expected))
const pressOn = async (s: S, text: string, emoji: string) => s.user.click(within(await rowWith(text)).getByRole('button', { name: `${emoji} 1 人` }))
const closeAt = async (s: S, i: number) => s.user.click(within(screen.getByRole('region', { name: FRAME_NAME })).getAllByRole('button', { name: '閉じる' })[i] as HTMLElement)
const quietRow = async (text = 'リアクション付き') => expect((await rowWith(text)).querySelectorAll('[role="alert"], .failure-list, [data-failure]')).toHaveLength(0)
function world(path = '/w/3/c/8') {
  const s = open(path, { prepare: (mw) => void Object.assign((mw.w.msgs[8] ?? []).find((m) => m.id === 5) as object, { reactions: two }) })
  connect()
  return s
}
// 続けて頼み、返事を手で出す。
async function ask(s: S, emoji: string) {
  const p = pending()
  s.on(removeKey, p.handler)
  const n = s.count(removeKey)
  await pressOn(s, 'リアクション付き', emoji)
  await waitFor(() => expect(s.count(removeKey)).toBe(n + 1))
  return async (res: Response) => { await act(async () => { p.resolve(res) }); await settleFor(40) }
}
const removed = (reactions: unknown[]) => json(200, { message: fullMsg({ id: 5, seq: 5, body: 'リアクション付き', reactions }), changed: true })

describe('表③：頼んで失敗した文', () => {
  it('[③b 失敗・③d 閉じる] 待つ間も失敗のあとも、行には見える文を足さず、枠に出る。「閉じる」のあとは見出しへ', async () => {
    const s = world()
    const reply = await ask(s, '👍')
    const row = await rowWith('リアクション付き')
    const waiting = within(row).getByText('返事を待っています…')
    expect(waiting).toHaveClass('visually-hidden')
    const button = within(row).getByRole('button', { name: '👍 1 人' })
    expect(button.getAttribute('aria-describedby')?.split(' ')).toContain(waiting.id)
    await reply(failWith(REASON_A))
    await frames([X()])
    await quietRow()
    await closeAt(s, 0)
    await frames([])
    expect(screen.getByRole('heading', { level: 2, name: /random/ })).toHaveFocus()
  })

  it('[③d 押す・③e 押す・閉じる] 頼み直した絵文字の文だけ消え、ほかの文は残る', async () => {
    const s = world()
    await (await ask(s, '👍'))(failWith(REASON_A))
    await (await ask(s, '🎉'))(failWith(REASON_B))
    await frames([X(), X('🎉', REASON_B)])
    const again = await ask(s, '👍')
    await frames([X('🎉', REASON_B)])
    await again(failWith(REASON_A))
    await frames([X('🎉', REASON_B), X()])
    await closeAt(s, 0)
    await frames([X()])
  })

  it('[③f] 片方を待つ間に、もう片方の失敗を閉じても、待ちは続く。待ちの失敗は枠に足される', async () => {
    const s = world()
    const waiting = await ask(s, '👍')
    await (await ask(s, '🎉'))(failWith(REASON_B))
    await frames([X('🎉', REASON_B)])
    await closeAt(s, 0)
    expect(within(await rowWith('リアクション付き')).getByRole('button', { name: '👍 1 人' })).toHaveAttribute('aria-disabled', 'true')
    await waiting(failWith(REASON_A))
    await frames([X()])
  })

  it('[③f] 2 つの失敗が、描き直しをはさまずに続けて着いても、2 つとも枠に出て、待ちは両方終わる', async () => {
    const s = world()
    const ps = [pending(), pending()]
    for (const [i, emoji] of ['👍', '🎉'].entries()) {
      s.on(removeKey, (ps[i] as (typeof ps)[number]).handler)
      await pressOn(s, 'リアクション付き', emoji)
      await waitFor(() => expect(s.count(removeKey)).toBe(i + 1))
    }
    await act(async () => { ps.forEach((p, i) => p.resolve(failWith(i === 0 ? REASON_A : REASON_B))) })
    await frames([X(), X('🎉', REASON_B)])
    expect((await rowWith('リアクション付き')).querySelectorAll('.reaction[aria-disabled="true"]')).toHaveLength(0)
  })

  it('[③f 成功] 片方の成功で、もう片方の失敗は消えない', async () => {
    const s = world()
    const waiting = await ask(s, '👍')
    await (await ask(s, '🎉'))(failWith(REASON_B))
    await waiting(removed([two[1]]))
    await frames([X('🎉', REASON_B)])
    expect(within(await rowWith('リアクション付き')).queryByRole('button', { name: '👍 1 人' })).toBeNull()
  })

  it('[③d 移る・③a 失敗・③b 閉じる] 列を移って戻る：文は枠のまま。前の列の頼みの失敗も枠に出て、閉じても新しい待ちは続く', async () => {
    const s = world()
    const first = await ask(s, '👍')
    await pushTo('/w/3/c/7')
    await pushTo('/w/3/c/8')
    const second = await ask(s, '👍')
    await first(failWith(REASON_A))
    await frames([X()])
    await quietRow()
    await closeAt(s, 0)
    await frames([])
    expect(within(await rowWith('リアクション付き')).getByRole('button', { name: '👍 1 人' })).toHaveAttribute('aria-disabled', 'true')
    await second(failWith(REASON_B))
    await frames([X('👍', REASON_B)])
    await pushTo('/w/3/c/7')
    await settleFor(40)
    await frames([X('👍', REASON_B)])
  })

  it('[③d 削除] メッセージが消されても、文は残る（「どこの」で分かる）', async () => {
    const s = world()
    await (await ask(s, '👍'))(failWith(REASON_A))
    await vanish(s, 8, 5, 'リアクション付き')
    await frames([X()])
  })

  it('[③c] 並びにない絵文字の返事を待つ間は、絵文字の名前を入れて読み上げ、行は変わらない。失敗は枠', async () => {
    const s = world()
    const p = pending()
    s.on('POST /api/workspaces/3/conversations/8/messages/4/reactions/add', p.handler)
    const row = await rowWith('自分の本文')
    const before = row.querySelectorAll('*').length
    await s.user.click(await within(row).findByRole('button', { name: 'リアクションを付ける' }))
    const picker = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    await within(picker).findByRole('group', { name: 'スマイリーと感情' })
    await s.user.type(within(picker).getByLabelText('絵文字を探す'), 'いいね')
    await s.user.click(await within(picker).findByRole('button', { name: 'サムズアップ' }))
    const told = await screen.findByText('👍 のリアクションの返事を待っています…')
    expect(told).toHaveAttribute('role', 'status')
    expect(told).toHaveClass('visually-hidden')
    await quietRow('自分の本文')
    expect(row.querySelectorAll('.reactions-box')).toHaveLength(0)
    await act(async () => { p.resolve(failWith(REASON_A)) })
    await frames([`#random の 👍 を付けられませんでした。${REASON_A}`])
    expect(told).toHaveTextContent('')
    expect((await rowWith('自分の本文')).querySelectorAll('*').length).toBe(before)
  })
})

// ほかの人が消したメッセージが、会話の列から外れる。
async function vanish(s: S, conv: number, id: number, text: string): Promise<void> {
  // last_seq は本当の最後の番号にする（持っている分より大きいと、足りない分をいつまでも読みに行く）。
  const lastSeq = Math.max(...(s.mw.w.msgs[conv] ?? []).map((m) => m.seq))
  const gone = { ...(s.mw.w.msgs[conv] ?? []).find((m) => m.id === id), deleted: true, body: '', reactions: [], change_seq: 1, parent_id: null, reply_count: 0 }
  for (const u of [0, 1]) s.on(`GET /api/workspaces/3/conversations/${conv}/messages?changed_after=${u}`, () => json(200, { messages: [gone], has_more: false, last_change: 1, last_seq: lastSeq }))
  act(() => push({ type: 'message_changed', workspace_id: 3, conversation_id: conv, change: 1 }))
  await waitFor(() => expect(screen.queryByText(text)).toBeNull())
}

describe('表③i：入っていない会話の断り', () => {
  const NOT = '#lounge のメッセージにリアクションを付けられませんでした。このチャンネルに入っていません'
  const reactions = two.map((r) => ({ ...r, mine: false }))
  function lounge() {
    const s = open('/w/3/c/10', {
      prepare: (mw) => { mw.w.msgs[10] = [{ ...mk(1, jiro), body: '一つ目', reactions } as never, { ...mk(2, jiro), body: '二つ目', reactions } as never] },
    })
    connect()
    return s
  }
  // 一覧で「入っている」と分かる（ほかのタブで参加した）。
  const joinElsewhere = async (s: S) => {
    Object.assign(s.mw.w.channels.find((c) => c.id === 10) as object, { joined: true })
    act(() => push({ type: 'channels', workspace_id: 3 }))
    await settleFor(300)
  }
  const sent = (s: S) => s.count(/\/conversations\/10\/messages\/\d+\/reactions\//)

  it('[押す・もう一度・別の絵文字] サーバーに頼まず、1 つのメッセージに 1 件だけ、枠に出す。行は変わらない', async () => {
    const s = lounge()
    await pressOn(s, '一つ目', '👍')
    await frames([NOT])
    const box = document.querySelector('.away-notices .away-notice')
    await pressOn(s, '一つ目', '👍')
    await pressOn(s, '一つ目', '🎉')
    await frames([NOT])
    // 同じ箱のまま（文だけは、もう一度読み上げるために作り直す。T7）。
    expect(document.querySelector('.away-notices .away-notice')).toBe(box)
    await pressOn(s, '二つ目', '👍')
    await frames([NOT, NOT])
    await quietRow('一つ目')
    expect(sent(s)).toBe(0)
  })

  it('[閉じる] 消えて、見出しへ', async () => {
    const s = lounge()
    await pressOn(s, '一つ目', '👍')
    await frames([NOT])
    await closeAt(s, 0)
    await frames([])
    expect(screen.getByRole('heading', { level: 2, name: /lounge/ })).toHaveFocus()
  })

  it('[参加・残19] この画面で「参加する」が成功したら、全部のメッセージの断りが消える', async () => {
    const s = lounge()
    await pressOn(s, '一つ目', '👍')
    await pressOn(s, '二つ目', '👍')
    await frames([NOT, NOT])
    s.on('POST /api/workspaces/3/conversations/10/join', () => {
      Object.assign(s.mw.w.channels.find((c) => c.id === 10) as object, { joined: true })
      return json(200, {})
    })
    await s.user.click(screen.getByRole('button', { name: '参加する' }))
    await frames([])
  })

  it('[参加] 「参加する」が失敗した時は、断りは残る', async () => {
    const s = lounge()
    await pressOn(s, '一つ目', '👍')
    s.on('POST /api/workspaces/3/conversations/10/join', () => failWith(REASON_A))
    await s.user.click(screen.getByRole('button', { name: '参加する' }))
    await settleFor(60)
    // 参加の失敗も、同じ枠に足される（L-203 の段 12）。
    await frames([NOT, `#lounge に入れませんでした。${REASON_A}`])
  })

  it('[移る・参加] 会話を離れても断りは残り、離れている間にほかのタブで参加すると消える', async () => {
    const s = lounge()
    await pressOn(s, '一つ目', '👍')
    await pushTo('/w/3/c/7')
    await settleFor(40)
    await frames([NOT])
    await joinElsewhere(s)
    await frames([])
  })

  it('[削除・ほかの人] メッセージが消されても、断りは残る', async () => {
    const s = lounge()
    await pressOn(s, '一つ目', '👍')
    await vanish(s, 10, 1, '一つ目')
    await frames([NOT])
  })

  it('[失敗] 抜ける前に頼んだ分の失敗と、抜けたあとの断りは、別の文として並ぶ（差しかわらない）。入り直すと断りだけ消える', async () => {
    const s = world()
    const old = await ask(s, '👍')
    Object.assign(s.mw.w.channels.find((c) => c.id === 8) as object, { joined: false })
    act(() => push({ type: 'channels', workspace_id: 3 }))
    await screen.findByRole('button', { name: '参加する' })
    await pressOn(s, 'リアクション付き', '🎉')
    const not = '#random のメッセージにリアクションを付けられませんでした。このチャンネルに入っていません'
    await frames([not])
    await old(json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' }))
    await frames([not, '#random の 👍 を外せませんでした。このチャンネルに入っていません'])
    Object.assign(s.mw.w.channels.find((c) => c.id === 8) as object, { joined: true })
    act(() => push({ type: 'channels', workspace_id: 3 }))
    await frames(['#random の 👍 を外せませんでした。このチャンネルに入っていません'])
  })

  it('[成功] 抜ける前に頼んだ分の成功では、断りは消えない', async () => {
    const s = world()
    const old = await ask(s, '👍')
    Object.assign(s.mw.w.channels.find((c) => c.id === 8) as object, { joined: false })
    act(() => push({ type: 'channels', workspace_id: 3 }))
    await screen.findByRole('button', { name: '参加する' })
    await pressOn(s, 'リアクション付き', '🎉')
    await old(removed([two[1]]))
    await frames(['#random のメッセージにリアクションを付けられませんでした。このチャンネルに入っていません'])
  })
})
