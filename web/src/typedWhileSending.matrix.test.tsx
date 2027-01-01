import { act, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { previewNames } from './test/attachWorld.tsx'
import {
  NAME,
  POST,
  WS,
  attach,
  button,
  click,
  closeThread,
  go,
  installGoneHooks,
  later,
  lineBack,
  login,
  lostTexts,
  offline,
  openThread,
  readonlyTexts,
  release,
  setup,
  start,
  threadBox,
  type,
  type Answer,
  type X,
} from './test/goneWorld.ts'
import { push } from './test/editWorld.tsx'
import { readMessageDraft } from './lib/messageDrafts.ts'
import { until } from './test/heldClock.ts'
import { NEXT, SENT, answers, field, fieldReasons, lists, queryField, reload, sendBtn, sending, sent, setJoined, stored, thin, thinButton, thinButtons, thinReasons } from './test/thinWorld.ts'
import { jiroUser, mainItems, noticeOf, threadColumn, tmk } from './test/threadWorld.tsx'
import { DM_PARTNER_GONE_MESSAGE, LOGIN_EXPIRED_MESSAGE, NOT_FOUND_MESSAGE, NOT_JOINED_MESSAGE, SENT_THEN_DELETED_MESSAGE } from './lib/sendReasons.ts'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）。1 マス 1 本。名前の終わりの「/R6/O1a」などが、表のマス。
// 記号：O1a 送っている／O2 届いたか不明で止まった／O3 読めない／O4 後で送れる／O5 直す／O6 使えない添付／O7 届いたあとに削除されていた。

installGoneHooks()

const RESEND = 'もう一度送る'
const BACK = '入力欄に戻す'
const COPY = '本文をコピー'
const CANCEL = '取り消す'
const LONG = 'メッセージは 4,000 文字までにしてください'
const messageRows = () => mainItems().map((el) => el.textContent)
const box = (label: string) => screen.queryByText(label)

// 一覧の読み直しを待たせておくと、「入っていない」などの理由が、まだ当てはまる形で見える（読めると、入っているので消える）。
const holdList = (x: X) => x.slow(WS)

describe('断られた・届かなかった文は、種類どおりに薄いメッセージに残る（K4）。入力欄には触らない', () => {
  const rows: [string, Answer, string[], string[]][] = [
    ['届かない /R3/O1a', offline, [RESEND, CANCEL], []],
    ['500 /R3/O1a', answers.down, [RESEND, CANCEL], []],
    // 届いたか分からないので、断られた印は付けない（L-222。api/client.ts の isServerSuccess）。
    ['あいだの仕組みの 200（HTML） /R3/O1a', () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), [RESEND, CANCEL], []],
    ['送りすぎ /R3/O1a', answers.limited, [RESEND, CANCEL], ['短い時間に送りすぎています。少し待ってから、「もう一度送る」を押してください。']],
    ['入っていない /R5/O1a', answers.notJoined, [RESEND, BACK, CANCEL], [NOT_JOINED_MESSAGE]],
    ['見つからない /R5/O1a', answers.notFound, [RESEND, BACK, CANCEL], ['この会話は見つかりません。送れませんでした。']],
    ['相手がいない /R5/O1a', answers.partnerGone, [RESEND, BACK, CANCEL], [DM_PARTNER_GONE_MESSAGE]],
    ['長すぎる /R6/O1a', answers.tooLong, [BACK, CANCEL], [LONG]],
    ['添付が多すぎる /R6/O1a', answers.tooMany, [BACK, CANCEL], ['添付は 1 つのメッセージに 10 個までです。']],
    ['大きすぎる /R6/O1a', answers.tooLarge, [BACK, CANCEL], ['メッセージのデータが大きすぎます。「入力欄に戻す」を押して、絵文字や記号を減らしてください。']],
    ['理由の文がない /R6/O1a', answers.noReason, [BACK, CANCEL], ['「入力欄に戻す」を押して、もう一度送ってください。']],
    ['合言葉が別の送信のもの /R6/O1a', answers.mismatch, [BACK, CANCEL], ['「入力欄に戻す」を押して、もう一度送ってください。']],
    ['返信への返信 /R6/O1a', answers.reply, [BACK, CANCEL], ['このメッセージには返信できません。送れませんでした。']],
    ['読めない（1 回目） /R6/O1a', answers.unreadable, [BACK, CANCEL], ['送れませんでした。送られた内容を読めません']],
    ['使えない添付 /R7/O1a', answers.unavailable, [BACK, CANCEL], ['送れなかった添付があります。「入力欄に戻す」を押して、印の付いた添付を外してください。']],
  ]
  it.each(rows)('%s', async (_name, answer, buttons, reasons) => {
    const x = setup()
    await start()
    holdList(x)
    await sent(x, answer)
    expect(thinButtons()).toEqual(buttons)
    expect(thinReasons()).toEqual(reasons)
    expect(within(thin() as HTMLElement).getByText(SENT)).toBeTruthy()
    expect(field().value).toBe('')
    expect(fieldReasons()).toEqual([])
    expect(field().getAttribute('aria-invalid')).toBe('false')
  })

  it.each([
    ['入っていない /E12/O4', answers.notJoined, [RESEND, BACK, CANCEL]],
    ['長すぎる /E12/O5', answers.tooLong, [BACK, CANCEL]],
    ['合言葉が別の送信のもの /E12/O5', answers.mismatch, [BACK, CANCEL]],
    ['届かない /E12/O2', offline, [RESEND, CANCEL]],
  ] as [string, Answer, string[]][])('読み込み直しても、同じ種類で残る（I7）：%s', async (_name, answer, buttons) => {
    const x = setup()
    await start()
    const open = holdList(x)
    await sent(x, answer)
    const before = thinReasons()
    await release(open)
    await reload()
    expect(thinButtons()).toEqual(buttons)
    // 「入っていない」は、一覧を読めた（入っていると分かった）ので、当てはまらなくなって消える。
    expect(thinReasons()).toEqual(answer === answers.notJoined ? [] : before)
    expect(field().value).toBe('')
  })

  it('ほかの会話にいる間に断られ、戻ると、理由とボタンつきで出る /R13/O5', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await go(8)
    await release(() => h.go(answers.tooLong))
    await go(7)
    await until(() => expect(thin()).not.toBeNull())
    expect(thinButtons()).toEqual([BACK, CANCEL])
    expect(thinReasons()).toEqual([LONG])
    expect(field().value).toBe('')
  })
})

describe('もう一度送る（K5）', () => {
  it('印を外してから、同じ合言葉で送る。返事が来ないまま読み込み直すと、「入力欄に戻す」は出ない /E7/O4', async () => {
    const x = setup()
    await start()
    holdList(x)
    await sent(x, answers.notJoined)
    const key = stored().pending?.clientKey
    const h = x.hold(POST)
    await click(thinButton(RESEND))
    expect(h.hit).toBe(true)
    expect(thinButtons()).toEqual([])
    expect(stored().pending).toEqual({ body: SENT, clientKey: key })
    x.s.gate = null
    await reload()
    expect(thinButtons()).toEqual([RESEND, CANCEL])
  })

  it.each([
    ['読めない /R4/O1b', answers.unreadable, [RESEND, COPY, CANCEL], ['送れませんでした。送られた内容を読めません。続くときは、「本文をコピー」を押してから「取り消す」を押してください。']],
    ['送りすぎ /R3/O1b', answers.limited, [RESEND, CANCEL], ['短い時間に送りすぎています。少し待ってから、「もう一度送る」を押してください。']],
    ['長すぎる /R6/O1b', answers.tooLong, [BACK, CANCEL], [LONG]],
  ] as [string, Answer, string[], string[]][])('2 回目の返事で、種類が決まる：%s', async (_name, answer, buttons, reasons) => {
    const x = setup()
    await start()
    await sent(x, offline)
    x.failOnce(POST, answer)
    await click(thinButton(RESEND))
    expect(thinButtons()).toEqual(buttons)
    expect(thinReasons()).toEqual(reasons)
    expect(field().getAttribute('aria-invalid')).toBe('false')
  })

  it('覚えられないブラウザーで印を外せない時は、「2 つできることがあります」を出す /X6/O4', async () => {
    const x = setup()
    await start()
    holdList(x)
    await sent(x, answers.notJoined)
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('いっぱい')
    })
    x.hold(POST)
    await click(thinButton(RESEND))
    spy.mockRestore()
    expect(screen.queryByText(/このブラウザでは、書きかけを覚えておけません/)).not.toBeNull()
  })
})

describe('入力欄に戻す（K12）', () => {
  it('文と理由が入力欄に移り、薄いメッセージは消える。カーソルは文の終わり、フォーカスは入力欄 /E9/O5', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await click(thinButton(BACK))
    expect(thin()).toBeNull()
    expect(field().value).toBe(SENT)
    expect(fieldReasons()).toEqual([LONG])
    expect(document.activeElement).toBe(field())
    expect([field().selectionStart, field().selectionEnd]).toEqual([SENT.length, SENT.length])
    expect(stored()).toEqual({ body: SENT, pending: null, returnedError: LONG })
    // 打つと、入力欄の理由は消える（今と同じ）。
    await type(field(), `${SENT}。`)
    expect(fieldReasons()).toEqual([])
  })

  it('使えなかった添付には、印が付いて戻る。文は前の文のまま入力欄の下に出る /E9/O6', async () => {
    const x = setup()
    await start()
    await attach(true, document.body)
    await sent(x, answers.unavailable)
    expect(previewNames(document.querySelector('.composer') as HTMLElement)).toEqual([])
    await click(thinButton(BACK))
    expect(previewNames(document.querySelector('.composer') as HTMLElement)).toEqual([NAME])
    expect(screen.queryByText(/使えなくなりました/)).not.toBeNull()
    expect(fieldReasons()).toEqual(['送れなかった添付があります。印の付いた添付を外して、もう一度選んでください。'])
    expect(sendBtn().disabled).toBe(true)
  })

  it('合言葉を新しくする断りでは、前の合言葉の行が届いても、文は残る /R11/O5', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    const key = stored().pending?.clientKey as string
    await release(() => h.go(answers.mismatch))
    expect(stored().pending?.clientKey).not.toBe(key)
    x.w.msgs.push(tmk(6, { body: '別の文', client_key: key }))
    lineBack()
    await later(300)
    expect(messageRows().some((t) => t?.includes('別の文'))).toBe(true)
    expect(thinButtons()).toEqual([BACK, CANCEL])
    await reload()
    expect(thinButtons()).toEqual([BACK, CANCEL])
  })
})

describe('届いた・消えたと分かれば、印があっても片づける（K4）', () => {
  it.each([
    ['届いた /R11/O4', false],
    ['消された /R10/O4', true],
  ])('%s', async (_name, deleted) => {
    const x = setup()
    await start()
    const h = await sending(x)
    const key = stored().pending?.clientKey as string
    const open = holdList(x)
    await release(() => h.go(answers.notJoined))
    expect(thin()).not.toBeNull()
    x.w.lastChange += 1
    x.w.msgs.push(tmk(6, { body: SENT, client_key: key, change_seq: x.w.lastChange }))
    if (deleted) {
      x.w.deleteExt(6)
    }
    await release(open)
    push(noticeOf(x.w))
    lineBack()
    await later(400)
    expect(thin()).toBeNull()
    expect(stored().pending).toBeNull()
  })
})

describe('取り消す（K15）', () => {
  it.each([
    ['断られた文：最新を読み直さない /E8/O5', answers.tooLong, false],
    ['届いたか分からない文：読み直す /E8/O2', offline, true],
  ])('%s', async (_name, answer, reads) => {
    const x = setup()
    await start()
    await sent(x, answer)
    x.mark()
    await click(thinButton(CANCEL))
    expect(thin()).toBeNull()
    expect(stored()).toEqual({ body: '', pending: null })
    expect(lists(x) > 0).toBe(reads)
    expect(document.activeElement).toBe(field())
  })

  it('断られた文を、ほかの会話から戻ってすぐ取り消しても、読み直さない /E8/O5', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await go(8)
    await go(7)
    await until(() => expect(thin()).not.toBeNull())
    await later(300)
    x.mark()
    await click(thinButton(CANCEL))
    expect(lists(x)).toBe(0)
  })
})

describe('入力欄がない画面（K14）', () => {
  it('「参加する」：「入力欄に戻す」の代わりに「本文をコピー」が出て、結果の文が残る。参加すると元に戻る /E10/P4', async () => {
    const x = setup()
    setJoined(x, true)
    await start()
    const copied: string[] = []
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: async (t: string) => void copied.push(t) } }))
    const h = await sending(x)
    setJoined(x, false)
    await release(() => h.go(answers.notJoined))
    await later(300)
    expect(queryField()).toBeNull()
    expect(thinButtons()).toEqual([RESEND, COPY, CANCEL])
    expect(thinReasons()).toEqual([NOT_JOINED_MESSAGE])
    // 送れなかった文は、参加しても入力欄に戻らないので、「戻ります」とは書かない。
    expect(document.querySelector('.join-box')?.textContent).not.toContain('参加すると元の欄に戻ります。')
    await click(thinButton(COPY))
    expect(copied).toEqual([SENT])
    // 札の文は、読み上げのため 0.1 秒あとに入る（K12）。
    await later(200)
    expect(box('本文をコピーしました。')).not.toBeNull()
    setJoined(x, true)
    lineBack()
    await later(300)
    expect(thinButtons()).toEqual([RESEND, BACK, CANCEL])
    expect(field().value).toBe('')
  })

  it('添付だけの文：コピーするものがないので「本文をコピー」は出さない /E10/P4', async () => {
    const x = setup()
    setJoined(x, true)
    await start()
    await attach(true, document.body)
    const h = x.hold(POST)
    await click(sendBtn())
    setJoined(x, false)
    await release(() => h.go(answers.unavailable))
    lineBack()
    await later(300)
    expect(queryField()).toBeNull()
    expect(thinButtons()).toEqual([CANCEL])
    // ないボタンを指さない（文 2）。
    expect(thinReasons()).toEqual(['送れなかった添付があります。'])
  })

  it('相手がいない：書きかけの欄には、入力欄の文だけを出す /R5/P5', async () => {
    const dm = { partnerActive: true }
    const x = setup(undefined, dm)
    await start()
    const h = await sending(x)
    dm.partnerActive = false
    await release(() => h.go(answers.partnerGone))
    await later(300)
    expect(box('この人はワークスペースにいません')).not.toBeNull()
    expect(thinButtons()).toEqual([RESEND, COPY, CANCEL])
    expect(thinReasons()).toEqual([DM_PARTNER_GONE_MESSAGE])
    expect(readonlyTexts()).toBe('')
    dm.partnerActive = true
    lineBack()
    await later(300)
    expect(thinButtons()).toEqual([RESEND, BACK, CANCEL])
  })
})

describe('届いたあとに削除されていた（K16）', () => {
  async function gone(x: X) {
    await sent(x, offline)
    x.failOnce(POST, answers.deleted)
    await click(thinButton(RESEND))
    expect(thin()).toBeNull()
  }
  const note = () => screen.queryByText(SENT_THEN_DELETED_MESSAGE)
  const close = () => button(note()?.closest('li') as HTMLElement, '閉じる')

  it('理由は入力欄の下ではなく一覧の一番下に出る。打っても消えない。「閉じる」で消え、フォーカスは入力欄へ /E1/O7', async () => {
    const x = setup()
    await start()
    await gone(x)
    expect(note()?.closest('.msg-list')).not.toBeNull()
    expect(fieldReasons()).toEqual([])
    await type(field(), NEXT)
    expect(note()).not.toBeNull()
    await reload()
    expect(note()).not.toBeNull()
    expect(field().value).toBe(NEXT)
    await click(close())
    expect(note()).toBeNull()
    expect(document.activeElement).toBe(field())
    expect(stored()).toEqual({ body: NEXT, pending: null })
  })

  it('使えない文字の理由とは別に出て、互いに消さない。次に送ると消える /E6/O7', async () => {
    const x = setup()
    await start()
    await gone(x)
    await type(field(), 'a\ud83d')
    await click(sendBtn())
    expect(fieldReasons()).toEqual(['メッセージに、使えない文字が入っています'])
    expect(note()).not.toBeNull()
    await type(field(), NEXT)
    expect(fieldReasons()).toEqual([])
    expect(note()).not.toBeNull()
    await click(sendBtn())
    expect(note()).toBeNull()
    expect(messageRows().some((t) => t?.includes(NEXT))).toBe(true)
  })

  it('0 件の会話でも出る。ほかの人の新着が来ても、「閉じる」のフォーカスは残る /X9/O7', async () => {
    const x = setup([])
    x.w.msgs.push(tmk(1, { user: jiroUser }))
    await start()
    await sent(x, offline)
    x.w.deleteExt(1)
    push(noticeOf(x.w))
    await later(300)
    x.failOnce(POST, answers.deleted)
    await click(thinButton(RESEND))
    expect(screen.queryByText(/まだメッセージがありません/)).not.toBeNull()
    const el = close()
    act(() => el.focus())
    x.w.msgs.push(tmk(2, { user: jiroUser, body: '新着' }))
    lineBack()
    await later(300)
    expect(messageRows().some((t) => t?.includes('新着'))).toBe(true)
    expect(document.activeElement).toBe(el)
  })
})

it('スレッド：断られた返信も薄いメッセージに残る。親が消えると、枠へ移る /X1/O5', async () => {
  const x = setup()
  await start()
  await openThread()
  await type(threadBox(), SENT)
  x.failOnce(POST, answers.tooLong)
  await click(button(threadColumn(), '送信'))
  expect(threadBox().value).toBe('')
  expect(within(threadColumn()).queryByText(LONG)?.closest('.msg-failed')).not.toBeNull()
  x.w.deleteExt(2)
  push(noticeOf(x.w))
  await later(300)
  expect(lostTexts()).toEqual([SENT])
})

it('閉じたスレッドで断られ、親が消えていたら、枠へ移る /R6/P3', async () => {
  const x = setup()
  await start()
  await openThread()
  await type(threadBox(), SENT)
  const h = x.hold(POST)
  await click(button(threadColumn(), '送信'))
  await closeThread()
  x.w.deleteExt(2)
  await release(() => h.go(answers.tooLong))
  await later(300)
  expect(lostTexts()).toEqual([SENT])
})

describe('当てはまらなくなった理由は、薄いメッセージの下からも、入力欄の下からも、その場で消える（K13）。種類とボタンは残る', () => {
  it.each([
    ['入っていない', answers.notJoined, NOT_JOINED_MESSAGE],
    ['見つからない', answers.notFound, NOT_FOUND_MESSAGE],
  ] as const)('%s：一覧を読めたら入っていると分かる /X3/O4', async (_name, answer, reason) => {
    const x = setup()
    await start()
    const open = holdList(x)
    await sent(x, answer)
    expect(thinReasons()).toEqual([reason])
    await release(open)
    await until(() => expect(thinReasons()).toEqual([]))
    expect(thinButtons()).toEqual([RESEND, BACK, CANCEL])
    expect(stored().pending?.refused).toEqual({ canResend: true })
  })

  it('相手がいない：いない間は理由が残り、戻ると理由だけが消える /X4/O4', async () => {
    const dm = { partnerActive: true }
    const x = setup(undefined, dm)
    await start()
    dm.partnerActive = false
    await sent(x, answers.partnerGone)
    await until(() => expect(queryField()).toBeNull())
    expect(thinReasons()).toEqual([DM_PARTNER_GONE_MESSAGE])
    expect(thinButtons()).toEqual([RESEND, COPY, CANCEL])
    dm.partnerActive = true
    lineBack()
    await later(300)
    await until(() => expect(queryField()).not.toBeNull())
    expect(thinReasons()).toEqual([])
    expect(thinButtons()).toEqual([RESEND, BACK, CANCEL])
  })

  it('入力欄に戻したあとも、入力欄の下の理由が消える。書いた文は残る /X3/F9', async () => {
    const x = setup()
    await start()
    const open = holdList(x)
    await sent(x, answers.notJoined)
    await click(thinButton(BACK))
    expect(fieldReasons()).toEqual([NOT_JOINED_MESSAGE])
    await release(open)
    await until(() => expect(fieldReasons()).toEqual([]))
    expect(field().value).toBe(SENT)
    expect(stored().returnedError).toBeUndefined()
  })

  it('閉じたスレッドで断られた分も、一覧を読めたら覚えから消える /X3/P7', async () => {
    const x = setup()
    await start()
    const open = holdList(x)
    await openThread()
    await type(threadBox(), SENT)
    const h = x.hold(POST)
    await click(button(threadColumn(), '送信'))
    await closeThread()
    await release(() => h.go(answers.notJoined))
    const kept = () => readMessageDraft(1, { conversationId: 7, parentId: 2 }).pending?.refused
    expect(kept()?.reason).toBe(NOT_JOINED_MESSAGE)
    await release(open)
    await until(() => expect(kept()).toEqual({ canResend: true }))
  })

  it('ログイン切れ：入り直すと理由だけが消え、もう一度送れる /R12/O4', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    x.w.me = null
    await release(() => h.go())
    await until(() => expect(screen.queryByLabelText('ユーザー ID')).not.toBeNull())
    expect(stored().pending?.refused).toEqual({ canResend: true, reason: LOGIN_EXPIRED_MESSAGE })
    await login()
    expect(thinReasons()).toEqual([])
    expect(thinButtons()).toEqual([RESEND, BACK, CANCEL])
    await click(thinButton(RESEND))
    await until(() => expect(thin()).toBeNull())
    expect(messageRows().filter((t) => t?.includes(SENT))).toHaveLength(1)
  })

  it.each([
    ['ログイン切れ', answers.expired],
    ['人ちがい', answers.otherUser],
  ] as const)('%s：もう入り直していた（確かめ直しで分かる）と、理由はその場で消える。文とボタンは残る /R12/O4', async (_name, answer) => {
    const x = setup()
    await start()
    await sent(x, answer)
    await until(() => expect(thinReasons()).toEqual([]))
    expect(thinButtons()).toEqual([RESEND, BACK, CANCEL])
    expect(within(thin() as HTMLElement).getByText(SENT)).toBeTruthy()
  })
})
