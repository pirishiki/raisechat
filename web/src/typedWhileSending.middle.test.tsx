import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { POST_MSG, goTo, hasParam, mainIds, makeJumpWorld, queryMainRow, settleFor, setupJumpSuite, waitMainRow, waitNoParam } from './test/jumpWorld.tsx'
import { gate } from './test/threadWorld.tsx'
import { renderApp } from './test/helpers.tsx'
import { BACK, CANCEL, RESEND, COPY } from './test/thinStates.ts'
import { answers } from './test/thinWorld.ts'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）の「見えている所 × 出来事」の P8（途中を出している）。
// 送ってから、会話の途中（150 番のまわり）へ移り、そこで返事が来る。見ている場所は動かず、薄いメッセージと入力欄は同じ決まりのまま。

setupJumpSuite()

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージ' })
const thin = () => document.querySelector<HTMLElement>('.msg-pending')
const buttons = () => [...(thin()?.querySelectorAll('.msg-failed button') ?? [])].map((b) => b.textContent)

async function middle() {
  const w = makeJumpWorld({ count: 300 })
  const hold = gate()
  let first = true
  let second: () => Response | Promise<Response> | undefined = () => undefined
  let answer: () => Response | Promise<Response> | undefined = () => undefined
  w.base.on('POST /api/workspaces/3/conversations/7/messages', async (...args) => {
    if (!first) return second() as Response
    first = false
    await hold.handler(...args)
    return answer() as Response
  })
  const user = userEvent.setup()
  renderApp('/w/3/c/7')
  await user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '送った文')
  await user.click(screen.getByRole('button', { name: '送信' }))
  await waitFor(() => expect(w.count(POST_MSG)).toBe(1))
  await user.type(field(), '次の文')
  await goTo('/w/3/c/7?at=150')
  await waitMainRow(150)
  expect(field().value).toBe('次の文')
  const latest = w.latestCount()
  return {
    w,
    user,
    reply: async (a: () => Response | Promise<Response> | undefined) => {
      answer = a
      hold.open()
      await waitFor(() => expect(buttons().length > 0 || document.querySelector('.msg-sent-deleted') !== null).toBe(true))
      await settleFor(100)
    },
    secondly: (a: () => Response | Promise<Response>) => {
      second = a
    },
    still: () => {
      expect(queryMainRow(150)).not.toBeNull()
      expect(hasParam('at')).toBe(true)
      expect(w.latestCount()).toBe(latest)
    },
  }
}

describe('途中を出している（P8）', () => {
  it.each([
    ['届かない /R3/P8', answers.down, [RESEND, CANCEL]],
    ['見つからない /R5/P8', answers.notFound, [RESEND, BACK, CANCEL]],
    ['長すぎる /R6/P8', answers.tooLong, [BACK, CANCEL]],
    ['使えない添付 /R7/P8', answers.unavailable, [BACK, CANCEL]],
  ] as const)('止まっても、場所は動かない。欄の下の文で気づける：%s /E1/P8', async (_n, answer, names) => {
    const m = await middle()
    await m.reply(answer)
    expect(buttons()).toEqual(names)
    m.still()
    expect(field().value).toBe('次の文')
    expect(screen.getByText('送れなかったメッセージがあります。片づけると、次のメッセージを送れます。')).toBeTruthy()
    // 押して止まった時も、場所は動かない。
    await m.user.click(screen.getByRole('button', { name: '送信' }))
    m.still()
  })

  it('届いたあとに削除されていた：理由が出る。閉じても、場所は動かない /R9/P8 /E20/P8', async () => {
    const m = await middle()
    await m.reply(answers.deleted)
    const row = document.querySelector<HTMLElement>('.msg-sent-deleted') as HTMLElement
    expect(row.textContent).toContain('送った文は、届いたあとに削除されました。')
    m.still()
    await m.user.click(within(row).getByRole('button', { name: '閉じる' }))
    expect(document.querySelector('.msg-sent-deleted')).toBeNull()
    m.still()
    expect(field().value).toBe('次の文')
  })

  it('「入力欄に戻す」：戻せて、場所は動かない /E9/P8', async () => {
    const m = await middle()
    await m.reply(answers.tooLong)
    await m.user.click(screen.getByRole('button', { name: BACK }))
    expect(field().value).toBe('送った文\n次の文')
    m.still()
  })

  it('断られた文の「取り消す」：場所は動かない（Q-890） /E8/P8', async () => {
    const m = await middle()
    await m.reply(answers.tooLong)
    await m.user.click(screen.getByRole('button', { name: CANCEL }))
    await settleFor(100)
    expect(thin()).toBeNull()
    m.still()
  })

  it('届いたか分からない文の「取り消す」：最新へ読み直す（Q-240） /E8/P8', async () => {
    const m = await middle()
    await m.reply(answers.down)
    await m.user.click(screen.getByRole('button', { name: CANCEL }))
    await waitNoParam('at')
    await waitFor(() => expect(mainIds().at(-1)).toBe(300))
    expect(field().value).toBe('次の文')
  })

  it('「もう一度送る」が、読めないと断られた：場所は動かない /R4/P8 /E10/P8', async () => {
    const m = await middle()
    await m.reply(answers.down)
    m.secondly(answers.unreadable)
    await m.user.click(screen.getByRole('button', { name: RESEND }))
    await waitFor(() => expect(buttons()).toEqual([RESEND, COPY, CANCEL]))
    await m.user.click(within(thin() as HTMLElement).getByRole('button', { name: COPY }))
    m.still()
    expect(field().value).toBe('次の文')
  })

  it('「もう一度送る」で送れたら、最新へ。欄の文は残る /E7/P8 /R1/P8', async () => {
    const m = await middle()
    await m.reply(answers.down)
    await m.user.click(screen.getByRole('button', { name: RESEND }))
    await waitNoParam('at')
    await waitFor(() => expect(mainIds().at(-1)).toBe(301))
    expect(thin()).toBeNull()
    expect(field().value).toBe('次の文')
  })

  it('読み込み直しても、薄いメッセージと入力欄の文が残る /E12/P8', async () => {
    const m = await middle()
    await m.reply(answers.tooLong)
    cleanup()
    renderApp('/w/3/c/7?at=150')
    await waitMainRow(150)
    expect(buttons()).toEqual([BACK, CANCEL])
    expect(field().value).toBe('次の文')
  })
})
