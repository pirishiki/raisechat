import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, renderApp } from './test/helpers.tsx'
import {
  J,
  back,
  expectIds,
  hasParam,
  highlighted,
  mainButton,
  makeJumpWorld,
  mainRow,
  openAt,
  openPushed,
  pageText,
  param,
  queryThreadButton,
  replyIds,
  replyRow,
  rep,
  settleFor,
  span,
  threadButton,
  setupJumpSuite,
  waitMainRow,
  waitNoParam,
  waitReplyRow,
} from './test/jumpWorld.tsx'
import { closeButton, findReplyBox, noticeOf, queryThreadColumn, sendReply, threadColumn } from './test/threadWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// 「かたまり 16 画面①」のテスト：スレッドの返信へ移る（F）。
// 根拠は features.md の F-19「途中を出している会話の列の細かいところ」（スレッド・Q-243）・F-14 と、約束の形だけ。
//   F スレッドの返信  J70〜J79
// 返信の通し番号は、そのスレッドの中の 1・2・3…。行の data-msg-id は返信のメッセージ番号（1000 + 通し番号）。

const ctx = setupJumpSuite()

const P = 100

// 本流は 1〜130（親は 100）。親 100 に返信が 120 件（通し番号 1〜120）。
// replies：返信の数（既定 120）。
function threadWorld(replies = 120) {
  const w = makeJumpWorld({ count: 130 })
  for (let i = 1; i <= replies; i++) {
    w.base.msgs.push(rep(1000 + i, P))
  }
  return w
}

const R = 60
const around60 = span(35, 84).map((n) => 1000 + n)

describe('F スレッドの返信', () => {
  it('J70 ?thread=P&thread_at=R：本流はふつう（新しい 50 件）。スレッドの列が R のまわり・R を目立たせる・フォーカスは R の行（入力欄ではない）', async () => {
    const w = threadWorld()
    renderApp(`/w/3/c/7?thread=${P}&thread_at=${R}`)
    const row = await waitReplyRow(1060)
    await expectIds(span(81, 130))
    expect(w.queries()).toEqual(['']) // 本流は新しい 50 件（around なし）
    expect(w.replyQueries(P)).toEqual(['around=60'])
    expect(replyIds()).toEqual(around60)
    expect(highlighted(row)).toBe(true)
    expect(ctx.guard.centered(row)).toBe(true)
    expect(row).toHaveFocus()
    expect(within(threadColumn()).getByRole('textbox', { name: '返信' })).not.toHaveFocus()
  })

  it('J71 ?at=N&thread=P&thread_at=R：本流は N のまわり、スレッドは R のまわり。フォーカスは R', async () => {
    const w = threadWorld()
    renderApp(`/w/3/c/7?at=100&thread=${P}&thread_at=${R}`)
    const row = await waitReplyRow(1060)
    await waitMainRow(100)
    await expectIds(span(75, 124))
    expect(w.queries()).toEqual(['around=100'])
    expect(w.replyQueries(P)).toEqual(['around=60'])
    expect(replyIds()).toEqual(around60)
    expect(row).toHaveFocus()
    expect(highlighted(row)).toBe(true)
  })

  it('J72 本流の途中で「返信 〇 件」を押す：?at=N&thread=P。本流は途中のまま。フォーカスは返信の入力欄（ふつう）', async () => {
    const w = threadWorld()
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=100')
    const row = await waitMainRow(100)
    await user.click(within(row).getByRole('button', { name: /^返信 120 件/ }))
    const box = await findReplyBox()
    await waitFor(() => expect(param('thread')).toBe('100'))
    expect(param('at')).toBe('100')
    expect(hasParam('thread_at')).toBe(false)
    await expectIds(span(75, 124))
    expect(w.latestCount()).toBe(0)
    expect(box).toHaveFocus()
  })

  it('J73 スレッドを閉じる：thread と thread_at を外す。at は残り、本流は途中のまま', async () => {
    const w = threadWorld()
    const user = userEvent.setup()
    renderApp(`/w/3/c/7?at=100&thread=${P}&thread_at=${R}`)
    await waitReplyRow(1060)
    await user.click(closeButton())
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    expect(hasParam('thread')).toBe(false)
    expect(hasParam('thread_at')).toBe(false)
    expect(param('at')).toBe('100')
    await expectIds(span(75, 124))
    expect(w.latestCount()).toBe(0)
    expect(mainButton(J.LATEST)).toBeInTheDocument()
  })

  it('J74 スレッドで読み足し・「最新のメッセージへ」：本流と同じ形。「最新のメッセージへ」は返信の入力欄の上', async () => {
    // 返信は 200 件：1 回読み足しても、まだ新しい側にある（届くと、J23 のとおり 2 つのボタンが消える）。
    const w = threadWorld(200)
    const user = userEvent.setup()
    renderApp(`/w/3/c/7?at=100&thread=${P}&thread_at=${R}`)
    await waitReplyRow(1060)
    const col = threadColumn()
    const latest = within(col).getByRole('button', { name: J.LATEST })
    const box = within(col).getByRole('textbox', { name: '返信' })
    expect(latest.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 読み足し：返信の通し番号 84 の次から。
    await user.click(threadButton(J.NEWER))
    await waitFor(() => expect(replyIds()).toEqual(span(35, 134).map((n) => 1000 + n)))
    expect(w.replyQueries(P)).toEqual(['around=60', 'after=84'])
    // 「最新のメッセージへ」：新しい 50 件・thread_at を外す。本流の at は残る。
    await user.click(threadButton(J.LATEST))
    await waitFor(() => expect(replyIds()).toEqual(span(151, 200).map((n) => 1000 + n)))
    // 新しい 50 件を読み（''）、そのあとに待つ間の分を 1 回取り直す（F-19「読み込みの返事を待つ間」）。
    expect(w.replyQueries(P).slice(2, 3)).toEqual([''])
    await waitNoParam('thread_at')
    expect(param('thread')).toBe('100')
    expect(param('at')).toBe('100')
    expect(queryThreadButton(J.LATEST)).toBeNull()
  })

  it('J74 スレッドの途中で返信を送る：最新を読み直し、送った返信を出す・thread_at を外す', async () => {
    const w = threadWorld()
    const user = userEvent.setup()
    renderApp(`/w/3/c/7?thread=${P}&thread_at=${R}`)
    await waitReplyRow(1060)
    await sendReply(user, '途中から返信')
    // 最新を読み直す（''）。そのあとの取り直し（after=）は、あってよい。
    await waitFor(() => expect(w.replyQueries(P)).toContain(''))
    await waitFor(() => expect(threadColumn().textContent).toContain('途中から返信'))
    await waitNoParam('thread_at')
    expect(w.base.posts().at(-1)?.parent_id).toBe(P)
  })

  it('J75 途中の間に返信の知らせ（親が変わった）：返信を足さない。親の行の変わったところは直す', async () => {
    const w = threadWorld()
    renderApp(`/w/3/c/7?at=100&thread=${P}&thread_at=${R}`)
    await waitReplyRow(1060)
    await connect()
    w.base.replyExt(P, '新しい返信')
    push(noticeOf(w.base))
    await waitFor(() => expect(within(mainRow(100)).getByRole('button', { name: /^返信 121 件/ })).toBeInTheDocument())
    await settleFor(80)
    expect(replyIds()).toEqual(around60)
    expect(threadColumn().textContent).not.toContain('新しい返信')
    expect(w.replyQueries(P).filter((q) => q === '').length).toBe(0)
  })

  it('J76 R が消されていた：スレッドの列の上に、見つからないの文と「閉じる」', async () => {
    const w = threadWorld()
    w.base.deleteExt(1060)
    renderApp(`/w/3/c/7?thread=${P}&thread_at=${R}`)
    await waitReplyRow(1061)
    const col = threadColumn()
    expect(within(col).getByText(J.NOT_FOUND)).toBeInTheDocument()
    expect(within(col).getByRole('button', { name: J.CLOSE })).toBeInTheDocument()
    expect(screen.getAllByText(J.NOT_FOUND)).toHaveLength(1)
  })

  it('J77 P がない：thread_at のないときと同じ出し方', async () => {
    threadWorld()
    renderApp('/w/3/c/7?thread=9999')
    await screen.findByRole('heading', { name: 'スレッド' })
    await settleFor(120)
    const plain = pageText()
    // フォーカスの場所も、thread_at のないときと同じ（後回しにしたフォーカスを、どこにもない、にしない）。
    const plainFocus = `${document.activeElement?.tagName}:${document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.slice(0, 20)}`
    cleanup()
    threadWorld()
    renderApp('/w/3/c/7?thread=9999&thread_at=3')
    await screen.findByRole('heading', { name: 'スレッド' })
    await settleFor(120)
    expect(pageText()).toBe(plain)
    expect(`${document.activeElement?.tagName}:${document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.slice(0, 20)}`).toBe(plainFocus)
  })

  it('J77 P が消され返信もない：thread_at のないときと同じ出し方', async () => {
    const a = threadWorld()
    a.base.deleteExt(5)
    renderApp('/w/3/c/7?thread=5')
    await screen.findByRole('heading', { name: 'スレッド' })
    await settleFor(120)
    const plain = pageText()
    // フォーカスの場所も、thread_at のないときと同じ（後回しにしたフォーカスを、どこにもない、にしない）。
    const plainFocus = `${document.activeElement?.tagName}:${document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.slice(0, 20)}`
    cleanup()
    const b = threadWorld()
    b.base.deleteExt(5)
    renderApp('/w/3/c/7?thread=5&thread_at=3')
    await screen.findByRole('heading', { name: 'スレッド' })
    await settleFor(120)
    expect(pageText()).toBe(plain)
    expect(`${document.activeElement?.tagName}:${document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.slice(0, 20)}`).toBe(plainFocus)
  })

  const badThreadAts: [string, string][] = [
    ['数字でない', 'abc'],
    ['0', '0'],
    ['0 で始まる', '060'],
    ['17 けた', '12345678901234567'],
    ['数として正しく扱える大きさを超える（Q-245）', '9007199254740992'],
  ]
  it.each(badThreadAts)('J78 thread_at の形が違う（%s）：thread_at を外し、スレッドはふつうに開く（履歴は増やさない）', async (_name, value) => {
    const w = threadWorld()
    await openPushed('/w/3/c/8', `/w/3/c/7?thread=${P}&thread_at=${value}`)
    await screen.findByRole('heading', { name: 'スレッド' })
    await waitNoParam('thread_at')
    expect(param('thread')).toBe('100')
    expect(w.replyQueries(P)[0]).toBe('')
    await waitFor(() => expect(replyIds().at(-1)).toBe(1120))
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J78 thread がないのに thread_at：thread_at を外す。何も開かない', async () => {
    const w = threadWorld()
    await openPushed('/w/3/c/8', '/w/3/c/7?thread_at=60')
    await expectIds(span(81, 130))
    await waitNoParam('thread_at')
    expect(queryThreadColumn()).toBeNull()
    expect(w.replyQueries(P)).toEqual([])
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J79 狭い画面（スレッドの列が会話の列の代わり）：スレッドの列が出て、R が真ん中あたり', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.split(', ').includes('(max-width: 767px)'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }))
    threadWorld()
    renderApp(`/w/3/c/7?thread=${P}&thread_at=${R}`)
    const row = await waitReplyRow(1060)
    expect(ctx.guard.centered(row)).toBe(true)
    expect(row).toHaveFocus()
    expect(highlighted(row)).toBe(true)
    expect(replyRow(1060)).toBe(row)
  })
})
