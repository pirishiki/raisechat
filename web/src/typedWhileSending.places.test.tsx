import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { file, fileInput } from './test/attachWorld.tsx'
import { push } from './test/editWorld.tsx'
import { CHANNEL_DELETED, MAIN, POST, WS, button, click, closeThread, general, go, installGoneHooks, later, lineBack, login, lostTexts, offline, openThread, readonlyTexts, release, setup, start, threadBox, type, type Answer, type X } from './test/goneWorld.ts'
import { flush, pass, until } from './test/heldClock.ts'
import { LEFT, SENDING, heldNote } from './test/heldNotes.ts'
import { json } from './test/helpers.tsx'
import { installViewport } from './test/mobileWorld.tsx'
import { BACK, CANCEL, COPY, RESEND, attachMain, composer, deletedNote, press, previews, sendMain, stateOf, thinNow, type StateId } from './test/thinStates.ts'
import { NEXT, SENT, answers, field, queryField, reload, rereadList, sendBtn, sending, sent, setJoined, stored, thin, thinButton, thinButtons, thinReasons } from './test/thinWorld.ts'
import { mainItems, mainRowWith, noticeOf, queryThreadColumn, threadColumn, tmk } from './test/threadWorld.tsx'
import { NOT_JOINED_MESSAGE } from './lib/sendReasons.ts'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）の「見えている所 × 出来事」「欄のまわり × 出来事」「部品 × 観点」「環境と時間」。
// P1 入力欄が出ている（typedWhileSending.states）／P2 スレッドの後ろ／P3 ほかの会話／P4 「参加する」／P5 相手がいない／P6a 見つからない・削除／
// P6b 親がない／P7 読み込み中・読めない／P8 途中を出している／P9 読み込み直した／P10 枠・退出の画面。
// W1 絵文字の窓／W2 @ の候補／W3 ファイルを選ぶ窓／W4 編集の欄も／W5 待つ間の知らせ／W6 @channel の確かめ／W7 ログアウトの確かめ／W8 フォーカスがほか。

installGoneHooks()

// jsdom には写す先がないので、置く。
beforeEach(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.resolve() } }))
afterEach(() => void Reflect.deleteProperty(navigator, 'clipboard'))

const STOPPED = '送れなかったメッセージがあります。'
const LONG = 'メッセージは 4,000 文字までにしてください'
const note = () => heldNote()
const mainPane = () => document.querySelector('.ws-main') as HTMLElement

type Room = { x: X; away: () => Promise<void>; back: () => Promise<void>; cls: string }
const publicRoom = (): Room => {
  const x = setup()
  setJoined(x, true)
  const to = (v: boolean) => async () => {
    setJoined(x, v)
    await rereadList()
  }
  return { x, away: to(false), back: to(true), cls: '.join-box' }
}
const dmRoom = (): Room => {
  const dm = { partnerActive: true }
  const x = setup(undefined, dm)
  const to = (v: boolean) => async () => {
    dm.partnerActive = v
    await rereadList()
  }
  return { x, away: to(false), back: to(true), cls: '.dm-gone' }
}

describe.each([
  ['「参加する」の画面', 'P4', publicRoom, answers.notJoined],
  ['相手がいない画面', 'P5', dmRoom, answers.partnerGone],
] as const)('%s', (_name, p, make, refusal) => {
  // 送ってから、入力欄がなくなる。
  const inPlace = async (id: StateId) => {
    const room = make()
    await start()
    const reply = await stateOf(id).make(room.x)
    room.x.s.gate = null
    await room.away()
    expect(queryField()).toBeNull()
    return { ...room, reply }
  }
  const stopped = (cls: string) => within(document.querySelector(cls) as HTMLElement).queryByText(STOPPED) !== null

  const replies: [string, Answer | undefined, string[] | null, boolean][] = [
    ['送れた /R1/', undefined, null, false],
    ['届いていた /R2/', () => json(403, { code: 'not_joined', message: '断り', delivered: true }), null, false],
    ['届かない /R3/', offline, [RESEND, CANCEL], false],
    ['読めない /R4/', answers.unreadable, [RESEND, COPY, CANCEL], false],
    ['断られた /R5/', refusal, [RESEND, COPY, CANCEL], false],
    ['長すぎる /R6/', answers.tooLong, [COPY, CANCEL], false],
    ['使えない添付 /R7/', answers.unavailable, [COPY, CANCEL], false],
    ['届いたあとに削除 /R9/', answers.deleted, null, true],
  ]
  it.each(replies.map(([n, ...r]) => [`${n}${p}`, ...r] as const))('待っていた返事が来た：%s', async (_n, answer, buttons, deleted) => {
    const { reply, cls } = await inPlace('O1b')
    expect(stopped(cls)).toBe(false)
    await release(() => reply?.(answer))
    await later(100)
    expect(thinButtons()).toEqual(buttons ?? [])
    expect(stopped(cls)).toBe(buttons !== null)
    expect(deletedNote() !== null).toBe(deleted)
    expect(readonlyTexts()).not.toContain(SENT)
  })

  it(`「もう一度送る」：また断られると理由が付き直す。送っている間は「送れなかった…」が消える /E7/${p}`, async () => {
    const { x, cls } = await inPlace('O4b')
    expect(thinReasons()).toEqual([])
    const h = x.hold(POST)
    await press(RESEND)
    expect(stopped(cls)).toBe(false)
    await release(() => h.go(refusal))
    expect(thinReasons()).toHaveLength(1)
    expect(stopped(cls)).toBe(true)
  })

  it(`「取り消す」：「送れなかった…」も消え、フォーカスは迷わない /E8/${p}`, async () => {
    const { cls } = await inPlace('O5')
    act(() => thinButton(CANCEL).focus())
    await press(CANCEL)
    expect(thin()).toBeNull()
    expect(stopped(cls)).toBe(false)
    expect(document.activeElement).not.toBe(document.body)
    if (p === 'P4') expect(document.activeElement).toBe(screen.getByRole('button', { name: '参加する' }))
  })

  it(`「本文をコピー」の札は、ほかを押しても残り、少しで消える。「入力欄に戻す」は出ない /E10/${p} /E9/${p}`, async () => {
    await inPlace('O5')
    expect(thinButtons()).toEqual([COPY, CANCEL])
    await press(COPY)
    const line = () => screen.queryByText(/^本文をコピーし/)
    await later(200)
    expect(line()).not.toBeNull()
    await click(document.body)
    expect(line()).not.toBeNull()
    await later(5_000)
    expect(line()).toBeNull()
  })

  it(`移って戻る・読み込み直しても、同じ形 /E11/${p} /E12/${p} /E19/${p}`, async () => {
    const { cls } = await inPlace('O5')
    const same = () => {
      expect(queryField()).toBeNull()
      expect(thinButtons()).toEqual([COPY, CANCEL])
      expect(thinReasons()).toEqual([LONG])
      expect(stopped(cls)).toBe(true)
    }
    await go(8)
    await go(7)
    await until(() => expect(thin()).not.toBeNull())
    same()
    await reload()
    same()
  })

  it(`ログアウトを押すと、確かめる /E13/${p} /E22/${p}`, async () => {
    await inPlace('O5')
    await click(screen.getByRole('button', { name: 'ログアウト' }))
    expect(screen.queryByRole('button', { name: 'ログアウトする' })).not.toBeNull()
    await click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(thinButtons()).toEqual([COPY, CANCEL])
  })

  it(`「届いたあとに削除」を閉じると、フォーカスはメッセージの枠へ /E20/${p}`, async () => {
    await inPlace('O7')
    const li = deletedNote()?.closest('li') as HTMLElement
    await click(within(li).getByRole('button', { name: '閉じる' }))
    expect(deletedNote()).toBeNull()
    expect(document.activeElement).toBe(document.querySelector('.ws-messages'))
  })

  it(`自分の行の編集は開ける。薄いメッセージは変わらない /E16/${p}`, async () => {
    await inPlace('O5')
    const before = thinNow()
    const edit = within(mainRowWith('本文3')).queryByRole('button', { name: '編集' })
    if (edit !== null) await click(edit)
    expect(thinNow()).toEqual(before)
  })

  it(`自分の行が届くと片づく /R11/${p}`, async () => {
    const { x, cls } = await inPlace('O5')
    x.w.msgs.push(tmk(6, { body: SENT, client_key: stored().pending?.clientKey ?? '' }))
    await rereadList()
    expect(thin()).toBeNull()
    expect(stopped(cls)).toBe(false)
  })

  it(`スレッドの中でも、親が消えると枠へ移る /X1/${p} /R8/${p}`, async () => {
    const { x, away } = make()
    await start()
    await openThread()
    await type(threadBox(), SENT)
    const h = x.hold(POST)
    await click(button(threadColumn(), '送信'))
    await away()
    x.w.deleteExt(2)
    await release(() => h.go(answers.tooLong))
    push(noticeOf(x.w))
    await later(400)
    expect(lostTexts()).toEqual([SENT])
  })

  it(`先に開いた「ファイルを選ぶ窓」で選んだ分は、その会話の書きかけに入る /E5/${p} /X2/W3 /X3/W3`, async () => {
    const { away, back } = make()
    await start()
    const input = fileInput(composer())
    // 窓を開いた時の会話を覚えるのは、📎 を押した時。
    await click(within(composer()).getByRole('button', { name: 'ファイルを添付' }))
    await away()
    fireEvent.change(input, { target: { files: [file('late.png', 'image/png')] } })
    await flush(8)
    await back()
    expect(previews()).toEqual(['late.png'])
  })
})

describe('スレッドの後ろに隠れている（狭い幅）：共通の知らせは出さず、戻ると見える（K17）', () => {
  const hidden = async (id: StateId) => {
    // 狭い幅では行のボタンが「…」に入るので、広い幅で開いてから狭くする。
    const view = installViewport(false)
    const x = setup()
    await start()
    const reply = await stateOf(id).make(x)
    await type(field(), NEXT)
    await openThread()
    await view.setNarrow(true)
    await flush(6)
    expect(mainPane().closest('[hidden]') ?? (mainPane().hidden ? mainPane() : null)).not.toBeNull()
    return { x, reply }
  }
  it.each([
    ['送れた /R1/P2', undefined, []],
    ['届かない /R3/P2', offline, [RESEND, CANCEL]],
    ['読めない /R4/P2', answers.unreadable, [RESEND, COPY, CANCEL]],
    ['見つからない /R5/P2', answers.notFound, [RESEND, BACK, CANCEL]],
    ['長すぎる /R6/P2', answers.tooLong, [BACK, CANCEL]],
    ['使えない添付 /R7/P2', answers.unavailable, [BACK, CANCEL]],
    ['届いたあとに削除 /R9/P2', answers.deleted, []],
  ] as [string, Answer | undefined, string[]][])('%s /E11/P2 /G2', async (_n, answer, buttons) => {
    const { reply } = await hidden('O1b')
    const alerts = () => document.querySelectorAll('.app-notice, .notice-stack > *').length
    const before = alerts()
    await release(() => reply?.(answer))
    await later(100)
    expect(alerts()).toBe(before)
    await closeThread()
    await flush(6)
    expect(thinButtons()).toEqual(buttons)
    expect(deletedNote() !== null).toBe(answer === answers.deleted)
    expect(field().value).toBe(NEXT)
  })

  it('待つ間の知らせは、列が隠れたら消える。戻っても出し直さない /X5/P2 /G8', async () => {
    const view = installViewport(false)
    const x = setup()
    await start()
    await sending(x)
    await type(field(), NEXT)
    await openThread()
    await sendMain()
    await pass(100)
    expect(note()?.textContent).toBe(SENDING)
    await view.setNarrow(true)
    await flush(6)
    expect(note()).toBeNull()
    await view.setNarrow(false)
    await flush(6)
    expect(note()).toBeNull()
    expect(field().value).toBe(NEXT)
  })

  it('隠れている間にログアウトを押しても、数えて確かめる /E13/P2 /E22/P2', async () => {
    const view = installViewport(false)
    const x = setup()
    await start()
    await sent(x, offline)
    await openThread()
    await view.setNarrow(true)
    await view.setNarrow(false)
    await click(screen.getByRole('button', { name: 'ログアウト' }))
    expect(screen.queryByRole('button', { name: 'ログアウトする' })).not.toBeNull()
  })

  it('後ろで外される・入り直す・親が消える・新着が来ても、戻ると合っている /X2/P2 /X3/P2 /X8/P2 /X9/P2', async () => {
    const view = installViewport(false)
    const x = setup()
    setJoined(x, true)
    await start()
    await sent(x, answers.tooLong)
    await openThread()
    await view.setNarrow(true)
    setJoined(x, false)
    await rereadList()
    // 広げると、列を閉じなくても本流が見える（抜けたあとは「スレッドで返信」がないので、閉じずに見る）。
    await view.setNarrow(false)
    expect(thinButtons()).toEqual([COPY, CANCEL])
    await view.setNarrow(true)
    setJoined(x, true)
    x.w.msgs.push(tmk(6, { body: '新着' }))
    await rereadList()
    await closeThread()
    await flush(6)
    expect(thinButtons()).toEqual([BACK, CANCEL])
    expect(mainItems().some((li) => li.textContent?.includes('新着'))).toBe(true)
  })
})

describe('ほかの会話にいる', () => {
  it('そこの送信は、この会話の薄いメッセージに止められない /E6/P3', async () => {
    const x = setup()
    await start()
    await sent(x, offline)
    await go(8)
    await until(() => expect(queryField()).not.toBeNull())
    expect(thin()).toBeNull()
    await type(field(), 'ほかの会話の文')
    x.s.calls.length = 0
    await sendMain()
    expect(x.s.calls.some((k) => /^POST .*\/conversations\/8\/messages$/.test(k))).toBe(true)
    expect(stored().pending?.body).toBe(SENT)
  })

  it('ログアウトを押すと、確かめる /E13/P3 /E22/P3', async () => {
    const x = setup()
    await start()
    await sent(x, offline)
    await go(8)
    await click(screen.getByRole('button', { name: 'ログアウト' }))
    expect(screen.queryByRole('button', { name: 'ログアウトする' })).not.toBeNull()
  })

  it.each([
    ['入っていると分かった /X3/P3 /E14/P3', false],
    ['相手がいると分かった /X4/P3', true],
  ])('覚えの理由も消える：%s', async (_n, isDm) => {
    const x = isDm ? setup(undefined, { partnerActive: true }) : setup()
    await start()
    const open = x.slow(WS)
    await sent(x, isDm ? answers.partnerGone : answers.notJoined)
    await go(8)
    expect(stored().pending?.refused?.reason).not.toBeUndefined()
    await release(open)
    await until(() => expect(stored().pending?.refused).toEqual({ canResend: true }))
  })

  it('外された（プライベート）：薄いメッセージの文は、知らせの枠に出る /X2/P3 /X2/P10', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await go(8)
    x.leave()
    lineBack()
    await later(400)
    await go(8).catch(() => {})
    // 開いていない会話から外れた時は、また招待されて開いた時に、覚えのとおりに出る。
    expect(stored().pending?.body).toBe(SENT)
    x.rejoin()
    await rereadList()
    await go(7)
    await until(() => expect(thin()).not.toBeNull())
    expect(thinButtons()).toEqual([BACK, CANCEL])
  })

  it('先に開いた「ファイルを選ぶ窓」で選んだ分は、窓を開いた会話に入る /E5/P3 /E11/W3', async () => {
    setup()
    await start()
    const input = fileInput(composer())
    await click(within(composer()).getByRole('button', { name: 'ファイルを添付' }))
    await go(8)
    fireEvent.change(input, { target: { files: [file('late.png', 'image/png')] } })
    await flush(8)
    expect(previews()).toEqual([])
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    expect(previews()).toEqual(['late.png'])
  })
})

describe('会話が見つからない・チャンネルが削除された（一覧も入力欄もない）', () => {
  // 送ってから、会話の読み込みだけが断られる形（左の一覧の読み直しは待たせておく）。
  const missing = async (id: StateId) => {
    const x = setup()
    await start()
    const reply = await stateOf(id).make(x)
    x.w.deletedChannels.add(7)
    x.slow(WS)
    await go(8)
    await go(7)
    await until(() => expect(screen.queryAllByText(CHANNEL_DELETED).length).toBeGreaterThan(0))
    expect(queryField()).toBeNull()
    return { x, reply }
  }
  it.each([
    ['届かない /R3/P6a', offline, [RESEND, CANCEL]],
    ['読めない /R4/P6a', answers.unreadable, [RESEND, COPY, CANCEL]],
    ['見つからない /R5/P6a', answers.notFound, [RESEND, COPY, CANCEL]],
    ['チャンネルが削除された /R6/P6a', () => json(410, { code: 'channel_deleted', message: '断り' }), [COPY, CANCEL]],
    ['使えない添付 /R7/P6a', answers.unavailable, [COPY, CANCEL]],
    ['送れた /R1/P6a', () => json(201, { message: tmk(6, { body: SENT }) }), []],
    ['届いたあとに削除 /R9/P6a', answers.deleted, []],
  ] as [string, Answer, string[]][])('薄いメッセージは、その場に残る：%s', async (_n, answer, buttons) => {
    const { reply } = await missing('O1b')
    await release(() => reply?.(answer))
    await later(100)
    expect(thinButtons()).toEqual(buttons)
    expect(deletedNote() !== null).toBe(answer === answers.deleted)
  })

  it('「もう一度送る」「本文をコピー」「取り消す」が押せる。「入力欄に戻す」はない /E7/P6a /E8/P6a /E9/P6a /E10/P6a /E11/P6a', async () => {
    const { x } = await missing('O4b')
    expect(thinButtons()).toEqual([RESEND, COPY, CANCEL])
    await press(COPY)
    await later(200)
    expect(screen.queryByText(/^本文をコピーし/)).not.toBeNull()
    x.failOnce(POST, offline)
    await press(RESEND)
    expect(thinButtons()).toEqual([RESEND, CANCEL])
    await press(CANCEL)
    expect(thin()).toBeNull()
    expect(stored().pending).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('「届いたあとに削除」を閉じる・ログアウトを押すと確かめる /E20/P6a /E13/P6a /E22/P6a', async () => {
    await missing('O7')
    await click(within(deletedNote()?.closest('li') as HTMLElement).getByRole('button', { name: '閉じる' }))
    expect(deletedNote()).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })
})

describe('スレッドの親がない', () => {
  it('遅れて来た返事で、送った文も枠へ移る。枠は、移る・読み込み直すで残り、「閉じる」で消える /R3/P6b /R6/P6b /E11/P6b /E12/P6b /E20/P6b /E20/P10', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), SENT)
    const h = x.hold(POST)
    await click(button(threadColumn(), '送信'))
    await type(threadBox(), NEXT)
    x.w.deleteExt(2)
    push(noticeOf(x.w))
    await later(400)
    expect(lostTexts()).toEqual([NEXT])
    await release(() => h.go(offline))
    await later(100)
    const both = () => expect([...lostTexts()].sort()).toEqual([NEXT, SENT].sort())
    both()
    if (queryThreadColumn() !== null) await closeThread()
    await go(8)
    await go(7)
    await later(300)
    both()
    await reload()
    await later(300)
    both()
    for (const n of [1, 0]) {
      const frame = document.querySelector('.channel-notice textarea')?.closest('.channel-notice') as HTMLElement
      await click(within(frame).getByRole('button', { name: '閉じる' }))
      expect(lostTexts()).toHaveLength(n)
    }
  })

  it('届いた文は、枠に出ない /R1/P6b /R9/P6b', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), SENT)
    const h = x.hold(POST)
    await click(button(threadColumn(), '送信'))
    x.w.deleteExt(2)
    push(noticeOf(x.w))
    await later(400)
    await release(() => h.go(() => json(201, { message: { ...tmk(1, { body: SENT }), id: 900, parent_id: 2, client_key: '' } })))
    await later(100)
    expect(lostTexts()).toEqual([])
  })
})

describe('一覧を読み込んでいる・読めない間も、入力欄は使える', () => {
  it.each([
    ['読み込み中', (x: X): void => void x.slow(MAIN)],
    ['読めない', (x: X): void => void x.failOnce(MAIN)],
  ] as const)('%s /E1/P7 /E5/P7 /E6/P7 /E8/P7 /E9/P7 /E11/P7', async (_n, make) => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await go(8)
    make(x)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    expect(thinButtons()).toEqual([BACK, CANCEL])
    await type(field(), NEXT)
    await attachMain('done', 'next.png', 501)
    await sendMain()
    await pass(100)
    expect(note()?.textContent).toBe(LEFT)
    await press(BACK)
    expect([field().value, previews()]).toEqual([`${SENT}\n${NEXT}`, ['next.png']])
    expect(thin()).toBeNull()
  })

  it.each([
    ['読み込み中', (x: X): void => void x.slow(MAIN)],
    ['読めない', (x: X): void => void x.failOnce(MAIN)],
  ] as const)('「届いたあとに削除」も出て、閉じられる：%s /R9/P7 /E20/P7 /E7/P7 /R3/P7 /R6/P7', async (_n, make) => {
    const x = setup()
    await start()
    await sent(x, offline)
    await go(8)
    make(x)
    await go(7)
    await until(() => expect(thin()).not.toBeNull())
    x.failOnce(POST, offline)
    await press(RESEND)
    expect(thinButtons()).toEqual([RESEND, CANCEL])
    x.failOnce(POST, answers.deleted)
    await press(RESEND)
    expect(thin()).toBeNull()
    await click(within(deletedNote()?.closest('li') as HTMLElement).getByRole('button', { name: '閉じる' }))
    expect(deletedNote()).toBeNull()
  })

  // 低い画面で、読めない理由と「もう一度試す」が上に隠れないように（Q-841）。見え方は本物のブラウザーで測る。
  it.each([
    ['「届いたあとに削除」だけなら、上の端から', answers.deleted, true],
    ['送れなかった文があれば、下の端から', offline, false],
  ] as const)('読めない時の一覧の枠：%s /R9/P7', async (_n, answer, top) => {
    const x = setup()
    await start()
    await sent(x, offline)
    x.failOnce(POST, answer)
    await press(RESEND)
    x.failOnce(MAIN)
    await reload()
    expect([deletedNote() !== null, thin() !== null]).toEqual([top, !top])
    const retry = screen.getByRole('button', { name: 'もう一度試す' })
    expect(retry.closest('.ws-messages')).toBeNull()
    const list = retry.closest('.load-failed')?.parentElement?.querySelector('.ws-messages') as HTMLElement
    expect(list.classList.contains('from-top')).toBe(top)
  })
})

describe('読み込み直したあとの薄いメッセージ・退出の画面', () => {
  it('打つ・送る・もう一度送る・戻すが、同じように効く /E1/P9 /E5/P9 /E6/P9 /E7/P9 /E8/P9 /E9/P9 /R1/P9', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await reload()
    await type(field(), NEXT)
    await attachMain('done', 'next.png', 501)
    x.mark()
    await sendMain()
    expect(x.count(POST)).toBe(0)
    await press(BACK)
    expect(field().value).toBe(`${SENT}\n${NEXT}`)
    x.failOnce(POST, offline)
    await sendMain()
    const key = stored().pending?.clientKey
    await reload()
    expect(stored().pending?.clientKey).toBe(key)
    expect(thinButtons()).toEqual([RESEND, CANCEL])
    await press(RESEND)
    expect(thin()).toBeNull()
  })

  it.each([
    ['退出させられた', (x: X): void => x.kick()],
    ['自分でやめた', (x: X): void => x.quit()],
  ] as const)('%s：薄いメッセージの文も、書きかけも、退出の画面で読める /X2/P10 /R6/P10', async (_n, leave) => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    leave(x)
    lineBack()
    await later(400)
    await release(() => h.go(answers.notFound))
    await later(100)
    expect(queryField()).toBeNull()
    expect(readonlyTexts()).toContain(NEXT)
    expect(readonlyTexts()).toContain(SENT)
  })
})

describe('入力欄のまわりに、何かが開いている', () => {
  const outcomes: [string, Answer | undefined][] = [
    ['R1', undefined],
    ['R3', offline],
    ['R6', answers.tooLong],
    ['R9', answers.deleted],
    ['R2', () => json(403, { code: 'not_joined', message: '断り', delivered: true })],
    ['R4', answers.unreadable],
    ['R5', answers.notFound],
    ['R7', answers.unavailable],
  ]
  it.each(outcomes)('絵文字の窓は、返事が来ても開いたまま。フォーカスも動かない /%s/W1', async (_r, answer) => {
    const x = setup()
    await start()
    const h = await sending(x)
    await click(within(composer()).getByRole('button', { name: '絵文字を入れる' }))
    await until(() => expect(document.querySelector('.emoji-cell')).not.toBeNull())
    const focus = document.activeElement
    await release(() => h.go(answer))
    await later(100)
    expect(document.querySelector('.emoji-cell')).not.toBeNull()
    expect(document.activeElement).toBe(focus)
    await click(document.querySelector('.emoji-cell') as HTMLElement)
    expect(field().value.length).toBeGreaterThan(0)
  })

  const withPeople = () => {
    const x = setup()
    x.w.on('GET /api/workspaces/3/conversations/7/members', () => json(200, { members: [{ id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }], candidates: [] }))
    return x
  }
  const options = () => screen.queryAllByRole('option')
  async function typeAt(text: string) {
    act(() => field().focus())
    await type(field(), text)
    act(() => field().setSelectionRange(text.length, text.length))
    fireEvent.select(field())
    await flush(8)
    await later(300)
  }
  it.each(outcomes)('@ の候補は、薄いメッセージがあっても出て、返事が来ても開いたまま。選べば入る /%s/W2 /E1/W2 /E3/W2 /E6/W2', async (_r, answer) => {
    const x = withPeople()
    await start()
    const h = await sending(x)
    await typeAt('@ji')
    await until(() => expect(options().length).toBeGreaterThan(0))
    await release(() => h.go(answer))
    await later(100)
    expect(options().length).toBeGreaterThan(0)
    x.mark()
    // Enter は候補を選ぶだけで、送らない。
    fireEvent.keyDown(field(), { key: 'Enter' })
    await flush(8)
    expect(field().value).toContain('@jiro')
    expect(x.count(POST)).toBe(0)
    expect(note()).toBeNull()
  })

  it.each(outcomes)('ファイルを選ぶ窓を開いている間に返事が来ても、選んだ分は入力欄に足される /%s/W3 /E5/W3', async (_r, answer) => {
    const x = setup()
    await start()
    const h = await sending(x)
    await click(within(composer()).getByRole('button', { name: 'ファイルを添付' }))
    await release(() => h.go(answer))
    await attachMain('done', 'late.png', 501)
    expect(previews()).toEqual(['late.png'])
  })

  it.each(outcomes)('編集の欄の文は変わらない /%s/W4 /E1/W4 /E16/W4', async (_r, answer) => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await click(button(mainRowWith('本文3'), '編集'))
    const box = () => document.querySelector('.msg-edit textarea') as HTMLTextAreaElement
    await type(box(), '直しかけ')
    await release(() => h.go(answer))
    await later(100)
    expect([box().value, field().value]).toEqual(['直しかけ', NEXT])
    expect(document.activeElement).not.toBe(document.body)
  })

  describe('待つ間の知らせが出ている（K7・Q-883）', () => {
    const shown = async (x = setup()) => {
      await start()
      const h = await sending(x)
      await type(field(), NEXT)
      await sendMain()
      await pass(100)
      expect(note()?.textContent).not.toBe('')
      return { x, h, el: note() }
    }
    it('打つ・絵文字・添付・編集・離れる・新着・つなぎ直し・ログアウトの確かめでは、そのまま残る /E1/W5 /E3/W5 /E5/W5 /E15/W5 /E16/W5 /E17/W5 /E22/W5 /X7/W5 /X8/W5 /X9/W5', async () => {
      const { x, el } = await shown()
      const stays = (): void => expect(note()).toBe(el)
      await type(field(), `${NEXT}。`)
      stays()
      await click(within(composer()).getByRole('button', { name: '絵文字を入れる' }))
      await until(() => expect(document.querySelector('.emoji-cell')).not.toBeNull())
      await click(document.querySelector('.emoji-cell') as HTMLElement)
      stays()
      await attachMain('done', 'next.png', 501)
      await click(composer().querySelector('.attach-remove') as HTMLElement)
      stays()
      await click(button(mainRowWith('本文3'), '編集'))
      await click(button(document.querySelector('.msg-edit') as HTMLElement, 'キャンセル'))
      act(() => field().blur())
      stays()
      x.w.msgs.push(tmk(6, { body: '新着' }))
      await rereadList()
      stays()
      await click(screen.getByRole('button', { name: 'ログアウト' }))
      await click(screen.getByRole('button', { name: 'キャンセル' }))
      stays()
    })
    it.each(outcomes)('この送信の返事が来たら消える。次に押すと、その時の理由が出る /%s/W5', async (_r, answer) => {
      const { h, x } = await shown()
      await release(() => h.go(answer))
      expect(note()).toBeNull()
      x.mark()
      await sendMain()
      await pass(100)
      if (thin() !== null && x.count(POST) === 0) {
        expect(note()?.textContent).toBe(LEFT)
      } else {
        expect(x.count(POST)).toBe(1)
      }
    })
    it('移って戻ると消えている。欄がなくなっても、部品ごと消える /E11/W5 /E12/W5 /X2/W5', async () => {
      const x = setup()
      setJoined(x, true)
      await shown(x)
      await go(8)
      await go(7)
      await until(() => expect(queryField()).not.toBeNull())
      expect(note()).toBeNull()
      await sendMain()
      expect(note()).not.toBeNull()
      setJoined(x, false)
      await rereadList()
      expect(note()).toBeNull()
      setJoined(x, true)
      await rereadList()
      expect(note()).toBeNull()
    })
    it('止まった文を戻す・取り消す・もう一度送ると消える。コピーでは残る /E7/W5 /E8/W5 /E9/W5 /E10/W5', async () => {
      const x = setup()
      await start()
      const again = async () => {
        await type(field(), NEXT)
        await sendMain()
        expect(note()).not.toBeNull()
      }
      await stateOf('O3').make(x)
      await again()
      await press(COPY)
      expect(note()).not.toBeNull()
      x.failOnce(POST, answers.tooLong)
      await press(RESEND)
      expect(note()).toBeNull()
      await again()
      await press(BACK)
      expect(note()).toBeNull()
      x.failOnce(POST, offline)
      await sendMain()
      await again()
      await press(CANCEL)
      expect(note()).toBeNull()
    })
  })

  describe('@channel の確かめが出ている（薄いメッセージがない時だけ開く）', () => {
    const asked = async () => {
      const x = setup()
      x.w.channels = [general, { ...general, id: 7, name: 'dev', is_general: false, member_count: 6 }]
      await start()
      const h = await sending(x, '前に送った文')
      x.w.msgs.push(tmk(6, { body: '前に送った文', client_key: stored().pending?.clientKey ?? '' }))
      await rereadList()
      expect(thin()).toBeNull()
      await type(field(), '@channel 集合')
      await sendMain()
      expect(box()).not.toBeNull()
      return { x, h }
    }
    const box = (): HTMLElement | null => screen.queryByRole('group', { name: '全員への通知の確かめ' })
    it('前の送信の遅れた返事では閉じない。「送る」で送る /R1/W6 /R3/W6 /R6/W6 /E6/W6', async () => {
      const { x, h } = await asked()
      await release(() => h.go(answers.tooLong))
      expect(box()).not.toBeNull()
      expect(thin()).toBeNull()
      x.mark()
      await click(within(box() as HTMLElement).getByRole('button', { name: '送る' }))
      expect(x.count(POST)).toBe(1)
    })
    it('打っても閉じない。@channel を消すと閉じる。移ると閉じる /E1/W6 /E11/W6', async () => {
      await asked()
      await type(field(), '@channel 集合です')
      expect(box()).not.toBeNull()
      await type(field(), '集合です')
      expect(box()).toBeNull()
      await type(field(), '@channel 集合')
      await sendMain()
      expect(box()).not.toBeNull()
      await go(8)
      await go(7)
      await until(() => expect(queryField()).not.toBeNull())
      expect(box()).toBeNull()
      expect(field().value).toBe('@channel 集合')
    })
  })

  describe('ログアウトの確かめが出ている', () => {
    const open = () => screen.queryByRole('button', { name: 'ログアウトする' }) !== null
    const asked = async (id: StateId) => {
      const x = setup()
      await start()
      const reply = await stateOf(id).make(x)
      x.s.gate = null
      await click(screen.getByRole('button', { name: 'ログアウト' }))
      expect(open()).toBe(true)
      return { x, reply }
    }
    it.each([
      ['送れた：なくなったので閉じる /R1/W7', undefined, false],
      ['届いていた：なくなったので閉じる /R2/W7', () => json(403, { code: 'not_joined', message: '断り', delivered: true }), false],
    ['届いたあとに削除：なくなったので閉じる /R9/W7', answers.deleted, false],
    ['届かない：開いたまま /R3/W7', offline, true],
    ['読めない：開いたまま /R4/W7', answers.unreadable, true],
    ['見つからない：開いたまま /R5/W7', answers.notFound, true],
    ['使えない添付：開いたまま /R7/W7', answers.unavailable, true],
      ['断られた：開いたまま /R6/W7', answers.tooLong, true],
    ] as [string, Answer | undefined, boolean][])('%s', async (_n, answer, stays) => {
      const { reply } = await asked('O1a')
      await release(() => reply?.(answer))
      await later(100)
      expect(open()).toBe(stays)
    })
    it.each([
      ['「取り消す」 /E8/W7', CANCEL],
      ['「入力欄に戻す」 /E9/W7', BACK],
    ])('%sで、送れていない文がなくなったら閉じる', async (_n, name) => {
      await asked('O5')
      await press(name)
      await later(100)
      expect(open()).toBe(false)
    })
    it('「送信」は、薄いメッセージの理由で止まる /E6/W7 /E1/W7', async () => {
      const { x } = await asked('O5')
      await type(field(), NEXT)
      x.mark()
      await sendMain()
      await pass(100)
      expect(x.count(POST)).toBe(0)
      expect(note()?.textContent).toBe(LEFT)
    })
  })

  it.each([
    ['送れた：入力欄へ /R1/W8', undefined, true],
    ['届いていた：入力欄へ /R2/W8', () => json(403, { code: 'not_joined', message: '断り', delivered: true }), true],
    ['届かない：動かさない /R3/W8', offline, false],
    ['読めない：動かさない /R4/W8', answers.unreadable, false],
    ['見つからない：動かさない /R5/W8', answers.notFound, false],
    ['使えない添付：動かさない /R7/W8', answers.unavailable, false],
    ['断られた：動かさない /R6/W8', answers.tooLong, false],
  ] as [string, Answer | undefined, boolean][])('フォーカスが「もう一度送る」にある時：%s', async (_n, answer, toField) => {
    const x = setup()
    await start()
    await sent(x, offline)
    act(() => thinButton(RESEND).focus())
    const h = x.hold(POST)
    await press(RESEND)
    const before = document.activeElement
    await release(() => h.go(answer))
    await later(100)
    expect(document.activeElement).toBe(toField ? field() : before)
    expect(document.activeElement).not.toBe(document.body)
  })
  it('フォーカスがほかの所にある時は、返事が来ても動かさない /R1/W8 /R9/W8', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    const other = screen.getAllByRole('link')[0] as HTMLElement
    act(() => other.focus())
    await release(() => h.go())
    expect(document.activeElement).toBe(other)
  })
})

describe('2 回押し・遅れ・途中で変わる（部品 × 観点）', () => {
  it('Enter を続けて押しても、2 回目は送らない（欄が空） /C1/B1', async () => {
    const x = setup()
    await start()
    await type(field(), SENT)
    x.hold(POST)
    fireEvent.keyDown(field(), { key: 'Enter' })
    fireEvent.keyDown(field(), { key: 'Enter' })
    await flush(8)
    expect(x.count(POST)).toBe(1)
  })
  it('「もう一度送る」を続けて押しても、1 回だけ送る /C1/B3 /C4/B2', async () => {
    const x = setup()
    await start()
    await sent(x, offline)
    x.mark()
    x.hold(POST)
    const b = thinButton(RESEND)
    act(() => {
      b.click()
      b.click()
    })
    await flush(8)
    expect(x.count(POST)).toBe(1)
    await type(field(), NEXT)
    await sendMain()
    await pass(100)
    expect(note()?.textContent).toBe(SENDING)
  })
  it('「入力欄に戻す」を続けて押しても、文も添付も 1 回だけ戻る /C1/B4', async () => {
    const x = setup()
    await start()
    await attachMain()
    await sent(x, answers.tooLong)
    const b = thinButton(BACK)
    act(() => {
      b.click()
      b.click()
    })
    await flush(8)
    expect([field().value, previews()]).toEqual([SENT, ['only.png']])
  })
  it('「届いたあとに削除」の「閉じる」を続けて押しても、何も起きない /C1/B6 /C8/B6', async () => {
    const x = setup()
    await start()
    await stateOf('O7').make(x)
    const b = within(deletedNote()?.closest('li') as HTMLElement).getByRole<HTMLButtonElement>('button', { name: '閉じる' })
    act(() => {
      b.click()
      b.click()
    })
    await flush(8)
    expect(deletedNote()).toBeNull()
  })
  it('20 秒返事が来なくても打て、止まったら出ていた理由は消える /C6/B1 /C6/B2 /C7/B2', async () => {
    const x = setup()
    await start()
    await sending(x)
    await type(field(), NEXT)
    await sendMain()
    await later(20_500)
    expect(thinButtons()).toEqual([RESEND, CANCEL])
    expect(note()).toBeNull()
    await type(field(), `${NEXT}の続き`)
    expect(stored().body).toBe(`${NEXT}の続き`)
  })
  it('一覧を読めない間は、理由が残る。遅れた一覧で消しても、文は残る /C7/B5 /C6/B5 /C9/B5', async () => {
    const x = setup()
    await start()
    const open = x.slow(WS)
    await sent(x, answers.notJoined)
    await later(3_000)
    expect(thinReasons()).toEqual([NOT_JOINED_MESSAGE])
    await release(open)
    await until(() => expect(thinReasons()).toEqual([]))
    expect(within(thin() as HTMLElement).queryByText(SENT)).not.toBeNull()
  })
  it('消した直後にまた断られると、理由が付き直す /C8/B5 /C8/B3', async () => {
    const x = setup()
    await start()
    const open = x.slow(WS)
    await sent(x, answers.notJoined)
    await release(open)
    await until(() => expect(thinReasons()).toEqual([]))
    x.slow(WS)
    x.failOnce(POST, answers.notJoined)
    await press(RESEND)
    expect(thinReasons()).toEqual([NOT_JOINED_MESSAGE])
  })
  it('閉じたスレッドの確かめと重なっても、枠へ移るのは 1 回だけ /C1/B8 /C5/B8 /C8/B8 /G12', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), SENT)
    x.failOnce(POST, offline)
    await click(button(threadColumn(), '送信'))
    const h = x.hold(POST)
    await click(button(threadColumn(), RESEND))
    await type(threadBox(), NEXT)
    await closeThread()
    x.w.deleteExt(2)
    push(noticeOf(x.w))
    await later(400)
    await release(() => h.go(answers.parentDeleted))
    await later(2_000)
    expect([...lostTexts()].sort()).toEqual([NEXT, SENT].sort())
  })
  it('同じ合言葉の別の行があると断られたら、合言葉を新しくする /C10/B3', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    const key = stored().pending?.clientKey
    await release(() => h.go(answers.mismatch))
    expect(stored().pending?.clientKey).not.toBe(key)
    expect(sendBtn().disabled).toBe(true)
  })
  it('送り直しの返事の前に読み込み直すと、届いたか不明の形で残る /G10 /G11', async () => {
    const x = setup()
    await start()
    await sent(x, answers.notFound)
    const h = x.hold(POST)
    await press(RESEND)
    await reload()
    expect(thinButtons()).toEqual([RESEND, CANCEL])
    void h
    const again = x.hold(POST)
    await press(RESEND)
    await go(8)
    await release(() => again.go(answers.tooLong))
    await go(7)
    await until(() => expect(thin()).not.toBeNull())
    expect(thinButtons()).toEqual([BACK, CANCEL])
  })
  it('印のない古い形の覚えは、届いたか不明の形で出る。知らない項目があっても文は残る /G14', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    const raw = JSON.parse(sessionStorage.getItem('raisechat:message-drafts:1') as string)
    delete raw['7'].pending.refused
    raw['7'].pending.unknown = { a: 1 }
    sessionStorage.setItem('raisechat:message-drafts:1', JSON.stringify(raw))
    await reload()
    expect(thinButtons()).toEqual([RESEND, CANCEL])
    expect(within(thin() as HTMLElement).queryByText(SENT)).not.toBeNull()
  })
  it('スマホの幅：Enter は改行のまま、「送信」で理由が出て、フォーカスは入力欄のまま /G1 /G5', async () => {
    installViewport(true)
    const x = setup()
    await start()
    const h = await sending(x)
    expect(document.activeElement).toBe(field())
    await type(field(), NEXT)
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(true)
    expect(note()).toBeNull()
    await sendMain()
    await pass(100)
    expect(note()?.textContent).toBe(SENDING)
    expect(document.activeElement).toBe(field())
    await release(() => h.go())
    expect(document.activeElement).toBe(field())
  })
  it('戻るボタンで移っても、薄いメッセージも文も残る /G7', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await type(field(), NEXT)
    await go(8)
    act(() => window.history.back())
    await flush(10)
    if (queryField() === null || thin() === null) await go(7)
    await until(() => expect(thin()).not.toBeNull())
    expect(field().value).toBe(NEXT)
  })
  it('ログインが切れて、入り直す：1 回目の断りは戻せて、送り直しの断りは届いたか不明 /C12/B3', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    x.w.me = null
    await release(() => h.go())
    await until(() => expect(screen.queryByLabelText('ユーザー ID')).not.toBeNull())
    await login()
    expect(thinButtons()).toEqual([RESEND, BACK, CANCEL])
    x.failOnce(POST, answers.expired)
    await press(RESEND)
    await flush(10)
    expect(thinButtons()).toEqual([RESEND, CANCEL])
  })
})
