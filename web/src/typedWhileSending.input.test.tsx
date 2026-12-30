import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { FakeXHR, att, previewNames } from './test/attachWorld.tsx'
import {
  NAME,
  POST,
  attach,
  click,
  general,
  go,
  installGoneHooks,
  later,
  offline,
  release,
  setup,
  start,
  type,
  type Answer,
  type X,
} from './test/goneWorld.ts'
import { flush, pass, until } from './test/heldClock.ts'
import { passTime, pressClick, pressDown, pressUp, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import { NEXT, SENT, answers, field, queryField, reload, rereadList, sendBtn, sending, sent, setJoined, stored, thin, thinButton } from './test/thinWorld.ts'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）のうち、入力欄を止めないこと（K1）と、送れない理由の出し方（K7〜K9）。
// 記号は typedWhileSending.matrix.test.tsx と同じ。

installGoneHooks()
afterEach(unwatchPresses)

const SENDING = '前のメッセージを送っています。届いたら送れます。'
const FAILED = '送れなかったメッセージがあります。片づけると送れます。'
const LEFT = '送れなかったメッセージがあります。片づけると、次のメッセージを送れます。'
const LEFT_NO_FIELD = '送れなかったメッセージがあります。'
const notes = () => [...document.querySelectorAll('.send-held-note')]
const noteText = () => notes().map((el) => el.textContent)
const shown = async () => {
  await pass(100)
  return noteText()
}
const describedText = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .filter((id) => id !== '')
    .map((id) => document.getElementById(id)?.textContent ?? 'ない文を指している')
const enter = async () => {
  fireEvent.keyDown(field(), { key: 'Enter' })
  await flush(6)
}
const attachMain = (done = true) => attach(done, document.body)

// 薄いメッセージが「送っている」「止まった」の、それぞれの形にする。
const states: [string, (x: X) => Promise<unknown>, string][] = [
  ['送っている：/O1a', (x) => sending(x), SENDING],
  ['届かずに止まった：/O2', (x) => sent(x, offline), FAILED],
  ['直さないと送れない：/O5', (x) => sent(x, answers.tooLong), FAILED],
]

describe('返事を待つ間も、入力欄は止まらない（K1）。書いた物は、どの返事でも残る', () => {
  const replies: [string, Answer | undefined][] = [
    ['送れた', undefined],
    ['断られた', answers.tooLong],
    ['届かない', offline],
    ['届いたあとに削除されていた', answers.deleted],
  ]
  it.each(replies)('打った文字：%s：/E1/O1a', async (_name, answer) => {
    const x = setup()
    await start()
    const h = await sending(x)
    expect(field().readOnly).toBe(false)
    await type(field(), NEXT)
    expect(field().value).toBe(NEXT)
    await release(() => h.go(answer))
    expect(field().value).toBe(NEXT)
    expect(stored().body).toBe(NEXT)
    await reload()
    expect(field().value).toBe(NEXT)
  })

  it.each(replies)('添付：%s：見本は残り、送った文の添付にはならない：/E7/O1a', async (_name, answer) => {
    const x = setup()
    await start()
    const h = await sending(x)
    await attachMain()
    expect(previewNames(document.body)).toHaveLength(1)
    await release(() => h.go(answer))
    expect(previewNames(document.body)).toHaveLength(1)
  })

  it('アップロードの途中で返事が来ても、続きが進む：/E7/O1a', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await attachMain(false)
    await release(() => h.go())
    act(() => FakeXHR.instances.at(-1)?.respond(201, { attachment: att(500, NAME, { size_bytes: 8 }) }))
    await until(() => expect(sendBtn().disabled).toBe(false))
    await click(sendBtn())
    await until(() => expect(x.count(POST)).toBe(2))
  })

  it.each(states)('絵文字のボタン・添付のボタンも押せる：%s', async (_name, make) => {
    const x = setup()
    await start()
    await make(x)
    const emoji = screen.getByRole('button', { name: '絵文字を入れる' })
    expect(emoji).not.toHaveAttribute('aria-disabled')
    expect(screen.getByRole('button', { name: 'ファイルを添付' })).not.toHaveAttribute('aria-disabled')
    await click(emoji)
    expect(emoji).toHaveAttribute('aria-expanded', 'true')
  })

  it('打った文は、移って戻っても残る：/R13/O1a', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await go(8)
    await release(() => h.go(answers.tooLong))
    await go(7)
    await until(() => expect(thin()).not.toBeNull())
    expect(field().value).toBe(NEXT)
  })

  it('断られた文を戻すと、待つ間に書いた文の前に付く：/E10/O5', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await release(() => h.go(answers.tooLong))
    await click(thinButton('入力欄に戻す'))
    expect(field().value).toBe(`${SENT}\n${NEXT}`)
    expect(thin()).toBeNull()
  })
})

describe('前のメッセージが片づくまでは送らず、押した時に理由を出す（K7・K8）', () => {
  it.each(states)('「送信」：%s', async (_name, make, text) => {
    const x = setup()
    await start()
    await make(x)
    await type(field(), NEXT)
    x.mark()
    expect(sendBtn().disabled).toBe(false)
    // 押せない印を付けると、入口の見張りが止めた時に何も知らせられない（lib/repeatPress.ts）。
    expect(sendBtn()).not.toHaveAttribute('aria-disabled')
    expect(sendBtn().className).toContain('composer-held')
    expect(describedText(sendBtn())).toEqual([text === SENDING ? SENDING : LEFT])
    await click(sendBtn())
    // 読み上げの箱は、空で先に出る。
    expect(notes()).toHaveLength(1)
    expect(notes()[0]).toHaveAttribute('role', 'status')
    expect(noteText()).toEqual([''])
    expect(document.activeElement).toBe(field())
    expect(await shown()).toEqual([text])
    expect(x.count(POST)).toBe(0)
    expect(field().value).toBe(NEXT)
  })

  it.each(states)('Enter：%s', async (_name, make, text) => {
    const x = setup()
    await start()
    await make(x)
    await type(field(), NEXT)
    x.mark()
    await enter()
    expect(await shown()).toEqual([text])
    expect(x.count(POST)).toBe(0)
  })

  it.each(states)('入力欄が空なら、押せず、Enter でも何も出ない：%s', async (_name, make) => {
    const x = setup()
    await start()
    await make(x)
    await type(field(), '  ')
    expect(sendBtn().disabled).toBe(true)
    await enter()
    expect(notes()).toHaveLength(0)
  })

  it('アップロードの途中でも、先に前のメッセージの理由を出す：/E5/O1a', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await attachMain(false)
    expect(sendBtn().disabled).toBe(false)
    await click(sendBtn())
    expect(await shown()).toEqual([SENDING])
    // 届いたら、アップロードの理由だけになる。
    await release(() => h.go())
    expect(notes()).toHaveLength(0)
    expect(sendBtn().disabled).toBe(true)
    expect(screen.queryByText('アップロードが終わると送信できます。')).not.toBeNull()
  })

  it('続けて押すと作り直し、箱は 1 つのまま：/E5/O1a', async () => {
    const x = setup()
    await start()
    await sending(x)
    await type(field(), NEXT)
    await click(sendBtn())
    const first = notes()[0]
    await pass(60)
    await click(sendBtn())
    expect(notes()).toHaveLength(1)
    expect(notes()[0]).not.toBe(first)
    await pass(60)
    expect(noteText()).toEqual([''])
    await pass(40)
    expect(noteText()).toEqual([SENDING])
  })

  it.each([
    ['文が入る前（0.1 秒より前）', 50],
    ['文が入ったあと', 150],
  ] as const)('返事が来たら消え、ひとりでに次の理由は出ない：%s：/R6/O1a', async (_name, wait) => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await click(sendBtn())
    await pass(wait)
    await release(() => h.go(answers.tooLong))
    expect(notes()).toHaveLength(0)
    await later(500)
    expect(notes()).toHaveLength(0)
    await click(sendBtn())
    expect(await shown()).toEqual([FAILED])
  })

  it('送れたら知らせも説明も消え、次を送れる：/R1/O1a', async () => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    await click(sendBtn())
    expect(await shown()).toEqual([SENDING])
    await release(() => h.go())
    expect(notes()).toHaveLength(0)
    expect(sendBtn()).not.toHaveAttribute('aria-describedby')
    expect(sendBtn().className).not.toContain('composer-held')
    await click(sendBtn())
    await until(() => expect(x.count(POST)).toBe(2))
  })

  it('入力欄を空にすると消える：/E1/O1a', async () => {
    const x = setup()
    await start()
    await sending(x)
    await type(field(), NEXT)
    await click(sendBtn())
    expect(await shown()).toEqual([SENDING])
    await type(field(), '')
    expect(notes()).toHaveLength(0)
  })

  it('止まった文を片づけると、下の文も知らせも消える：/E11/O2', async () => {
    const x = setup()
    await start()
    await sent(x, offline)
    await type(field(), NEXT)
    await click(sendBtn())
    expect(await shown()).toEqual([FAILED])
    await click(thinButton('取り消す'))
    expect(notes()).toHaveLength(0)
    expect(screen.queryByText(LEFT)).toBeNull()
    expect(field().value).toBe(NEXT)
  })

  it.each(states)('6 人以上のチャンネルで @channel を書いていても、確かめは開かない：%s', async (_name, make, text) => {
    const x = setup()
    x.w.channels = [general, { ...general, id: 7, name: 'dev', is_general: false, member_count: 6 }]
    await start()
    await make(x)
    await type(field(), '@channel 集合')
    await click(sendBtn())
    expect(screen.queryByRole('group', { name: '全員への通知の確かめ' })).toBeNull()
    expect(await shown()).toEqual([text])
  })

  it.each(states)('ほかの物を押して 0.5 秒以内に「送信」を押す：入口の見張りか、この知らせの、どちらかが出る：%s', async (_name, make, text) => {
    watchPresses()
    const x = setup()
    await start()
    await make(x)
    await type(field(), NEXT)
    const at = { clientX: 50, clientY: 50 }
    const press = async (el: Element) => {
      pressDown(el, at)
      pressUp(el, at)
      pressClick(el, at)
      await flush(8)
    }
    await press(screen.getByRole('button', { name: '絵文字を入れる' }))
    passTime(100)
    await press(sendBtn())
    await pass(100)
    expect(stoppedPresses().length + notes().length).toBeGreaterThan(0)
    // 間を空けて押せば、いつも理由が出る。
    passTime(1000)
    await press(sendBtn())
    expect(await shown()).toEqual([text])
  })
})

describe('送れなかったメッセージが残っている間の文（K9）', () => {
  it('入力欄の下に出たまま。入力欄と「送信」が、その文を指す：/E1/O5', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    await type(field(), NEXT)
    expect(screen.getByText(LEFT)).toHaveAttribute('role', 'status')
    expect(describedText(field())).toEqual([LEFT])
    expect(describedText(sendBtn())).toEqual([LEFT])
  })

  it('「参加する」の画面では、その枠の中に出る。参加すると、入力欄の下の文に替わる：/X3/O5', async () => {
    const x = setup()
    setJoined(x, true)
    await start()
    await sent(x, answers.tooLong)
    setJoined(x, false)
    await rereadList()
    await until(() => expect(queryField()).toBeNull())
    const boxNow = () => document.querySelector('.join-box') as HTMLElement
    expect(within(boxNow()).getByText(LEFT_NO_FIELD)).toHaveAttribute('role', 'status')
    setJoined(x, true)
    await rereadList()
    await until(() => expect(queryField()).not.toBeNull())
    expect(screen.queryByText(LEFT)).not.toBeNull()
    expect(screen.queryByText(LEFT_NO_FIELD)).toBeNull()
  })

  it('「この人はワークスペースにいません」の画面でも、その枠の中に出る：/X4/O5', async () => {
    const dm = { partnerActive: true }
    const x = setup(undefined, dm)
    await start()
    await sent(x, answers.tooLong)
    dm.partnerActive = false
    await rereadList()
    await until(() => expect(queryField()).toBeNull())
    expect(within(document.querySelector('.dm-gone') as HTMLElement).getByText(LEFT_NO_FIELD)).toHaveAttribute('role', 'status')
  })

  it('送っている間は、どこにも出ない：/E1/O1a', async () => {
    const x = setup()
    await start()
    await sending(x)
    expect(screen.queryByText(LEFT)).toBeNull()
  })
})
