import { act, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { composeSlot, readSlot } from './lib/attachmentUploads.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { push } from './test/editWorld.tsx'
import { NAME, POST, WS, attach, button, click, go, installGoneHooks, later, lineBack, login, lost, offline, openThread, readonlyTexts, release, setup, start, threadBox, type, type Answer, type X } from './test/goneWorld.ts'
import { flush, until } from './test/heldClock.ts'
import { LEFT, heldNote } from './test/heldNotes.ts'
import { json, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { installViewport } from './test/mobileWorld.tsx'
import { BACK, CANCEL, COPY, RESEND, attachMain, composer, fieldNow, press, previews, sendMain, stateOf, thinNow } from './test/thinStates.ts'
import { SENT, answers, field, fieldReasons, queryField, reload, rereadList, sendBtn, sending, sent, setJoined, stored, thin, thinButtons } from './test/thinWorld.ts'
import { jiroUser, mainItems, mainRowWith, noticeOf, threadColumn, tmk } from './test/threadWorld.tsx'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）の「入力欄の中身 × 出来事」と「境目・量」。
// F0 空／F1 空白だけ／F2 文／F3 送った文と同じ文／F4 変換の途中／F5 添付（終わった）／F6 アップロードの途中・失敗／F7 文と添付／
// F8 使えない印の添付／F9 入力欄の理由が出ている／F10 「途中だったファイル」の知らせだけ。
// 変換は、jsdom では合図（compositionstart など）だけのまね。本物の変換はブラウザーの測りで見る。

installGoneHooks()

const TEXT = '次の文'
type Id = 'F0' | 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'F6b' | 'F7' | 'F10'
type Field = { id: Id; name: string; text: string; files: string[]; fill: () => Promise<void> }
const write = (text: string) => async () => type(field(), text)
const FIELDS: Field[] = [
  { id: 'F0', name: '空', text: '', files: [], fill: async () => {} },
  { id: 'F1', name: '空白だけ', text: '  ', files: [], fill: write('  ') },
  { id: 'F2', name: '文', text: TEXT, files: [], fill: write(TEXT) },
  { id: 'F3', name: '送った文と同じ文', text: SENT, files: [], fill: write(SENT) },
  { id: 'F4', name: '変換の途中', text: 'にほ', files: [], fill: async () => {
    fireEvent.compositionStart(field())
    await type(field(), 'にほ')
  } },
  { id: 'F5', name: '添付だけ', text: '', files: ['a.png'], fill: () => attachMain('done', 'a.png', 501) },
  { id: 'F6', name: 'アップロードの途中', text: '', files: ['a.png'], fill: () => attachMain('running', 'a.png') },
  { id: 'F6b', name: 'アップロードの失敗', text: '', files: ['a.png'], fill: () => attachMain('failed', 'a.png') },
  { id: 'F7', name: '文と添付', text: TEXT, files: ['a.png'], fill: async () => {
    await type(field(), TEXT)
    await attachMain('done', 'a.png', 501)
  } },
  { id: 'F10', name: '「途中だったファイル」の知らせだけ', text: '', files: [], fill: async () => {
    expect(document.querySelector('.attach-interrupted')).not.toBeNull()
  } },
]
const tag = (f: Field) => (f.id === 'F6b' ? 'F6' : f.id)
const cells = (event: string, list = FIELDS) => list.map((f) => [`${f.name}：/${event}/${tag(f)}`, f] as const)
const has = (f: Field) => f.text.trim() !== '' || f.files.length > 0

// 入力欄を f の形にして、薄いメッセージを make の形にする（送ると入力欄は空になるので、送ってから入れる）。
async function begin(f: Field, make: (x: X) => Promise<unknown> = (x) => sent(x, offline), x = setup()) {
  await start()
  if (f.id === 'F10') {
    await attachMain('running', 'half.png')
    await reload()
  }
  const answer = (await make(x)) as { go: (a?: Answer) => void } | undefined
  await f.fill()
  return { x, answer, before: { thin: thinNow(), field: fieldNow() } }
}
const O1b = async (x: X) => {
  const reply = await stateOf('O1b').make(x)
  return { go: (a?: Answer) => reply?.(a) }
}
const same = (before: { thin: unknown; field: unknown }) => {
  expect(thinNow()).toEqual(before.thin)
  expect(fieldNow()).toEqual(before.field)
}
const interrupted = () => document.querySelector('.attach-interrupted') !== null

describe('返事が来ても、入力欄の文・カーソル・見本は変わらない（K3・K6・Q-882）', () => {
  const replies: [string, string, Answer | undefined][] = [
    ['R1', '送れた', undefined],
    ['R2', '届いていた', () => json(403, { code: 'not_joined', message: '断り', delivered: true })],
    ['R3', '届かない', offline],
    ['R4', '読めない', answers.unreadable],
    ['R5', '見つからない', answers.notFound],
    ['R6', '長すぎる', answers.tooLong],
    ['R7', '使えない添付', answers.unavailable],
    ['R9', '届いたあとに削除', answers.deleted],
  ]
  it.each(replies.flatMap(([r, name, answer]) => cells(r).map(([n, f]) => [`${name}：${n}`, f, answer] as const)))('%s', async (_n, f, answer) => {
    const { answer: h, before } = await begin(f, O1b)
    const box = field()
    await release(() => h?.go(answer))
    await later(100)
    expect(fieldNow()).toEqual(before.field)
    expect(field()).toBe(box)
    expect(interrupted()).toBe(f.id === 'F10')
    expect(fieldReasons()).toEqual([])
  })

  it.each(cells('R13'))('ほかの会話にいる間に来た：%s', async (_n, f) => {
    const { answer: h } = await begin(f, O1b)
    await go(8)
    await release(() => h?.go(answers.tooLong))
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    expect([field().value, previews()]).toEqual([f.text, f.files])
    expect(thinButtons()).toEqual([BACK, CANCEL])
  })

  it.each([...cells('R10'), ...cells('R11')])('自分の行が届いた・消えたと分かった：%s', async (n, f) => {
    const { x, before } = await begin(f, O1b)
    x.w.lastChange += 1
    x.w.msgs.push(tmk(6, { body: SENT, client_key: stored().pending?.clientKey ?? '', change_seq: x.w.lastChange }))
    if (n.includes('/R10/')) x.w.deleteExt(6)
    push(noticeOf(x.w))
    lineBack()
    await later(400)
    expect(thin()).toBeNull()
    expect(fieldNow()).toEqual(before.field)
  })

  it.each(cells('R12'))('ログアウトをはさむ：入力欄は空で、戻らない：%s', async (_n, f) => {
    const { x, answer: h } = await begin(f, O1b)
    x.w.me = null
    simulateLogoutInOtherTab(1)
    await until(() => expect(screen.queryByLabelText('ユーザー ID')).not.toBeNull())
    await login()
    await release(() => h?.go(answers.tooLong))
    expect([field().value, previews()]).toEqual(['', []])
    expect(thinButtons()).toEqual([RESEND, CANCEL])
  })
})

describe('薄いメッセージがあっても、入力欄は使える（K1）', () => {
  it.each(cells('E1'))('打つ：%s', async (_n, f) => {
    const { before } = await begin(f)
    await type(field(), `${f.text}あ`)
    expect(stored().body).toBe(`${f.text}あ`)
    expect(previews()).toEqual(f.files)
    expect(interrupted()).toBe(f.id === 'F10')
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(cells('E2'))('変換して決める：%s', async (_n, f) => {
    const { before } = await begin(f)
    if (f.id !== 'F4') fireEvent.compositionStart(field())
    await type(field(), `${f.text}日本`)
    fireEvent.compositionEnd(field())
    await flush(3)
    expect([field().value, stored().body, previews()]).toEqual([`${f.text}日本`, `${f.text}日本`, f.files])
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(cells('E3'))('絵文字を入れる：%s', async (_n, f) => {
    const { before } = await begin(f)
    await click(within(composer()).getByRole('button', { name: '絵文字を入れる' }))
    await until(() => expect(document.querySelector('.emoji-cell')).not.toBeNull())
    await click(document.querySelector('.emoji-cell') as HTMLElement)
    expect(field().value.length).toBeGreaterThan(f.text.length)
    expect(field().value).toContain(f.text)
    expect([stored().body, previews()]).toEqual([field().value, f.files])
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(cells('E4'))('文の貼り付けを止めない：%s', async (_n, f) => {
    const { before } = await begin(f)
    expect(fireEvent.paste(field(), { clipboardData: { types: ['text/plain'], files: [], items: [], getData: () => '貼った文' } })).toBe(true)
    same(before)
  })

  it.each(cells('E5'))('添付を足す：%s', async (_n, f) => {
    const { before } = await begin(f)
    await attachMain('done', 'b.png', 502)
    expect(previews()).toEqual([...f.files, 'b.png'])
    expect(field().value).toBe(f.text)
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(cells('E15'))('見本の「×」：%s', async (_n, f) => {
    const { before } = await begin(f)
    const x = composer().querySelector<HTMLElement>('.attach-remove')
    expect(x !== null).toBe(f.files.length > 0)
    if (x === null) return
    await sendMain()
    expect(heldNote()).not.toBeNull()
    await click(x)
    expect([field().value, previews()]).toEqual([f.text, []])
    // 文もなくなったら、待つ間の知らせは消える（K7）。
    expect(heldNote() !== null).toBe(f.text !== '')
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(cells('X7'))('アップロードが終わる：%s', async (_n, f) => {
    const { before } = await begin(f)
    const running = FakeXHR.instances.filter((q) => !q.done)
    if (f.id === 'F6') {
      act(() => running.at(-1)?.respond(201, { attachment: att(501, 'a.png', { size_bytes: 8 }) }))
      await flush(6)
    }
    expect([field().value, previews()]).toEqual([f.text, f.files])
    expect(thinNow()).toEqual(before.thin)
  })
})

describe('送る・薄いメッセージのボタン', () => {
  it.each(cells('E6'))('「送信」：%s', async (_n, f) => {
    const { x, before } = await begin(f)
    x.mark()
    expect(sendBtn().disabled).toBe(!has(f))
    await sendMain()
    await later(100)
    expect(x.count(POST)).toBe(0)
    expect(heldNote()?.textContent).toBe(has(f) ? LEFT : undefined)
    same(before)
  })

  it.each(cells('E7'))('「もう一度送る」：%s', async (_n, f) => {
    const { x, before } = await begin(f)
    await press(RESEND)
    expect(thin()).toBeNull()
    expect(x.count(POST)).toBe(2)
    expect(fieldNow()).toEqual(before.field)
  })

  it.each(cells('E8'))('「取り消す」：同じ文でも、入力欄の分は残る：%s', async (_n, f) => {
    const { before } = await begin(f)
    await press(CANCEL)
    expect(thin()).toBeNull()
    expect({ ...fieldNow(), caret: 0 }).toEqual({ ...before.field, caret: 0 })
    expect(document.activeElement).toBe(field())
    expect(interrupted()).toBe(f.id === 'F10')
  })

  it.each(cells('E9'))('「入力欄に戻す」：%s', async (_n, f) => {
    const { x } = await begin(f, async (y) => {
      await attachMain('done', NAME, 500)
      await sent(y, answers.unavailable)
    })
    await press(BACK)
    expect(field().value).toBe(f.text.trim() === '' ? SENT : `${SENT}\n${f.text}`)
    expect(stored().body).toBe(field().value)
    expect(previews()).toEqual([NAME, ...f.files])
    expect(document.activeElement).toBe(field())
    expect([field().selectionStart, field().selectionEnd]).toEqual([SENT.length, SENT.length])
    expect(interrupted()).toBe(f.id === 'F10')
    expect(x.count(POST)).toBe(1)
  })

  it.each(cells('E10'))('「本文をコピー」：%s', async (_n, f) => {
    const { before } = await begin(f, (x) => stateOf('O3').make(x))
    await press(COPY)
    expect(thinButtons()).toEqual(before.thin.buttons)
    expect(fieldNow()).toEqual(before.field)
  })
})

describe('移る・離れる・まわりが変わる', () => {
  it.each(cells('E11'))('ほかの会話へ移って戻る：%s', async (_n, f) => {
    await begin(f)
    await go(8)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    expect([field().value, previews()]).toEqual([f.text, f.files])
    expect(interrupted()).toBe(f.id === 'F10')
  })

  it.each([...cells('E12'), ...cells('E19')])('読み込み直す（複製したタブが開く時も、同じ読み方）：%s', async (_n, f) => {
    await begin(f)
    await reload()
    expect(field().value).toBe(f.text)
    // 途中・失敗のファイルは、続きを送れないので「途中だった」の知らせになる（F-16）。
    const half = f.id === 'F6' || f.id === 'F6b'
    expect(previews()).toEqual(half ? [] : f.files)
    expect(interrupted()).toBe(half || f.id === 'F10')
    expect(thinButtons()).toEqual([RESEND, CANCEL])
  })

  it.each(cells('E13'))('ほかのタブでログアウト → 入り直す：入力欄の分だけが消える：%s', async (_n, f) => {
    const { x } = await begin(f)
    x.w.me = null
    simulateLogoutInOtherTab(1)
    await until(() => expect(screen.queryByLabelText('ユーザー ID')).not.toBeNull())
    await login()
    expect([field().value, previews(), interrupted()]).toEqual(['', [], false])
    expect(thinButtons()).toEqual([RESEND, CANCEL])
  })

  it.each(cells('E16'))('編集を始めてやめる：%s', async (_n, f) => {
    const { before } = await begin(f)
    await click(button(mainRowWith('本文3'), '編集'))
    await click(button(document.querySelector('.msg-edit') as HTMLElement, 'キャンセル'))
    same(before)
  })

  it.each(cells('E17'))('離れて戻る：%s', async (_n, f) => {
    const { before } = await begin(f)
    act(() => field().focus())
    act(() => field().blur())
    act(() => field().focus())
    await flush(4)
    same(before)
  })

  it.each(cells('E20'))('「途中だったファイル」の知らせを閉じる：%s', async (_n, f) => {
    const { before } = await begin(f)
    const notice = document.querySelector<HTMLElement>('.attach-interrupted')
    expect(notice !== null).toBe(f.id === 'F10')
    if (notice !== null) await click(within(notice).getByRole('button', { name: '閉じる' }))
    expect(interrupted()).toBe(false)
    same(before)
  })

  it.each(cells('E22'))('ログアウトの確かめを出して、やめる：%s', async (_n, f) => {
    const { before } = await begin(f)
    await click(screen.getByRole('button', { name: 'ログアウト' }))
    await click(screen.getByRole('button', { name: 'キャンセル' }))
    same(before)
  })

  it.each(cells('X5'))('幅が変わる：%s', async (_n, f) => {
    const view = installViewport(false)
    const { before } = await begin(f)
    await view.setNarrow(true)
    await flush(4)
    await view.setNarrow(false)
    await flush(4)
    same(before)
  })

  it.each([...cells('X8'), ...cells('X9')])('つなぎ直し・ほかの人の新着：%s', async (_n, f) => {
    const { x, before } = await begin(f)
    x.w.msgs.push(tmk(6, { user: jiroUser, body: '新着' }))
    await rereadList()
    expect(mainItems().some((li) => li.textContent?.includes('新着'))).toBe(true)
    same(before)
  })

  it.each(cells('X10'))('送れずに残っている間に、添付が片づけられていた：入力欄は変わらない：%s', async (_n, f) => {
    const { x, before } = await begin(f, async (y) => {
      await attachMain('done', NAME, 500)
      await sent(y, offline)
    })
    x.s.refuseAttachments = true
    await press(RESEND)
    expect(thinButtons()).toEqual([BACK, CANCEL])
    expect(fieldNow()).toEqual(before.field)
  })
})

describe('入力欄がなくなる・また出る', () => {
  const publicOne = () => {
    const x = setup()
    setJoined(x, true)
    return x
  }
  it.each([...cells('X2'), ...cells('X3')])('外される → 入り直す：%s', async (_n, f) => {
    const { x } = await begin(f, undefined, publicOne())
    setJoined(x, false)
    await rereadList()
    expect(queryField()).toBeNull()
    expect(stored().body).toBe(f.text)
    // 「参加すると元の欄に戻ります」は、入力欄に文か添付（F10 の「途中だったファイル」もふくむ）がある時だけ（K14。添付を数えるのは L-11 の R7）。
    expect(document.querySelector('.join-box')?.textContent?.includes('書きかけは、参加すると元の欄に戻ります。')).toBe(f.text !== '' || f.files.length > 0 || f.id === 'F10')
    setJoined(x, true)
    await rereadList()
    expect([field().value, previews()]).toEqual([f.text, f.files])
  })

  it.each(cells('E14'))('「参加する」を押す：%s', async (_n, f) => {
    const x = publicOne()
    x.w.on('POST /api/workspaces/3/conversations/7/join', () => {
      setJoined(x, true)
      return new Response(null, { status: 204 })
    })
    await begin(f, undefined, x)
    setJoined(x, false)
    await rereadList()
    await click(screen.getByRole('button', { name: '参加する' }))
    await later(300)
    expect([field().value, previews()]).toEqual([f.text, f.files])
  })

  it.each(cells('X4'))('相手がいなくなる → 戻る：書きかけの欄には、入力欄の文だけ：%s', async (_n, f) => {
    const dm = { partnerActive: true }
    await begin(f, undefined, setup(undefined, dm))
    dm.partnerActive = false
    await rereadList()
    expect(queryField()).toBeNull()
    expect(readonlyTexts().trim()).toBe(f.text.trim())
    dm.partnerActive = true
    await rereadList()
    expect([field().value, previews()]).toEqual([f.text, f.files])
  })

  it.each(['X1', 'R8'].flatMap((e) => cells(e, FIELDS.filter((f) => f.id !== 'F10'))))('スレッドの親が消えた・返信先がないと断られた：%s', async (n, f) => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), SENT)
    const h = x.hold(POST)
    await click(button(threadColumn(), '送信'))
    if (f.id === 'F4') fireEvent.compositionStart(threadBox())
    if (f.text !== '') await type(threadBox(), f.text)
    if (f.files.length > 0) await attach(!f.id.startsWith('F6'))
    x.w.deleteExt(2)
    if (n.includes('/X1/')) {
      push(noticeOf(x.w))
      await later(400)
      await release(() => h.go(answers.tooLong))
    } else {
      await release(() => h.go(answers.parentDeleted))
    }
    await later(400)
    const frames = lost()
    // 添付だけの時：送った文と一緒に移ったなら、その枠に名前が付く。先に移ったなら、添付だけの枠になる。
    const own = f.text.trim() !== '' || (has(f) && n.includes('/X1/'))
    expect(frames.map((l) => l.text).sort()).toEqual((own ? [f.text, SENT] : [SENT]).sort())
    expect(frames.flatMap((l) => l.files)).toEqual(f.files.length > 0 ? [NAME] : [])
  })
})

describe('入力欄の理由が出ている（F9）・使えない印の添付がある（F8）', () => {
  // 断られた文を戻したあとの形。薄いメッセージがある間は、入力欄の理由は残らない。
  const withReason = async (x = setup()) => {
    await start()
    await sent(x, answers.tooLong)
    await press(BACK)
    expect(fieldReasons()).toHaveLength(1)
    return x
  }
  const gone = () => expect(fieldReasons()).toEqual([])
  const kept = () => expect([fieldReasons().length, field().value]).toEqual([1, SENT])

  it('打つと消える /E1/F9', async () => {
    await withReason()
    await type(field(), `${SENT}。`)
    gone()
  })
  it('変換で字が変わると消える /E2/F9', async () => {
    await withReason()
    fireEvent.compositionStart(field())
    await type(field(), `${SENT}に`)
    gone()
  })
  it('絵文字を入れると消える /E3/F9', async () => {
    await withReason()
    await click(within(composer()).getByRole('button', { name: '絵文字を入れる' }))
    await until(() => expect(document.querySelector('.emoji-cell')).not.toBeNull())
    await click(document.querySelector('.emoji-cell') as HTMLElement)
    gone()
  })
  it('送ると消え、送る /E6/F9', async () => {
    const x = await withReason()
    x.hold(POST)
    await sendMain()
    expect(x.count(POST)).toBe(2)
    gone()
  })
  it('使えない文字の理由は、また同じ理由で止まる /E6/F9', async () => {
    const x = setup()
    await start()
    await type(field(), 'a\ud83d')
    await sendMain()
    await sendMain()
    expect(fieldReasons()).toEqual(['メッセージに、使えない文字が入っています'])
    expect(x.count(POST)).toBe(0)
  })
  it('移って戻る・読み込み直しても残る /E11/F9 /E12/F9 /E19/F9', async () => {
    await withReason()
    await go(8)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    kept()
    await reload()
    kept()
  })
  it('ログアウトで消える /E13/F9', async () => {
    const x = await withReason()
    x.w.me = null
    simulateLogoutInOtherTab(1)
    await until(() => expect(screen.queryByLabelText('ユーザー ID')).not.toBeNull())
    await login()
    gone()
    expect(field().value).toBe('')
  })
  it('添付を足しても、編集・離れる・幅・つなぎ直し・新着・アップロードの結果でも残る /E5/F9 /E16/F9 /E17/F9 /X5/F9 /X7/F9 /X8/F9 /X9/F9', async () => {
    const view = installViewport(false)
    const x = await withReason()
    await attachMain('running', 'b.png')
    act(() => FakeXHR.instances.at(-1)?.respond(201, { attachment: att(502, 'b.png', { size_bytes: 8 }) }))
    await flush(6)
    kept()
    await click(button(mainRowWith('本文3'), '編集'))
    await click(button(document.querySelector('.msg-edit') as HTMLElement, 'キャンセル'))
    act(() => field().blur())
    act(() => field().focus())
    await view.setNarrow(true)
    await view.setNarrow(false)
    x.w.msgs.push(tmk(6, { user: jiroUser, body: '新着' }))
    await rereadList()
    kept()
    expect(previews()).toEqual(['b.png'])
  })
  it('見本を外すと消える /E15/F9 /E15/F8', async () => {
    const x = setup()
    await start()
    await attachMain()
    await sent(x, answers.unavailable)
    await press(BACK)
    expect(fieldReasons()).toHaveLength(1)
    expect(composer().querySelectorAll('.attach-preview-unavailable')).toHaveLength(1)
    await click(composer().querySelector('.attach-remove') as HTMLElement)
    gone()
    expect([field().value, previews()]).toEqual([SENT, []])
  })
  it('使えない印は、移って戻る・読み込み直しても残り、打っても残る /E1/F8 /E11/F8 /E12/F8', async () => {
    const x = setup()
    await start()
    await attachMain()
    await sent(x, answers.unavailable)
    await press(BACK)
    await go(8)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    await reload()
    await type(field(), '直した')
    expect(composer().querySelectorAll('.attach-preview-unavailable')).toHaveLength(1)
    expect(sendBtn().disabled).toBe(true)
  })
  it('入っていない・見つからない・相手がいないの理由は、入り直す・相手が戻ると消える /X3/F9 /X4/F9 /E14/F9 /X2/F9', async () => {
    const x = setup()
    await start()
    const open = x.slow(WS)
    await sent(x, answers.notFound)
    await press(BACK)
    expect(fieldReasons()).toHaveLength(1)
    await release(open)
    await until(gone)
    expect(field().value).toBe(SENT)
  })
  it('親が消えると、文だけが枠へ移る /X1/F9 /R8/F9', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), SENT)
    x.failOnce(POST, answers.tooLong)
    await click(button(threadColumn(), '送信'))
    await click(button(threadColumn(), BACK))
    expect(threadBox().value).toBe(SENT)
    x.w.deleteExt(2)
    push(noticeOf(x.w))
    await later(400)
    expect(lost()).toEqual([{ text: SENT, files: [] }])
  })
})

describe('境目・量', () => {
  const max = 4000
  it.each([
    ['上限ちょうど：戻して送れる /Z5', max],
    ['上限＋1：戻せて、送ると断られ、文は残る /Z6', max + 1],
  ])('つないだ文が%s', async (_n, size) => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong)
    const next = 'あ'.repeat(size - SENT.length - 1)
    await type(field(), next)
    await press(BACK)
    expect(field().value).toBe(`${SENT}\n${next}`)
    expect(field().value).toHaveLength(size)
    x.failOnce(POST, size > max ? answers.tooLong : () => json(500, {}))
    await sendMain()
    expect(stored().pending?.body).toHaveLength(size)
    expect(thinButtons()).toEqual(size > max ? [BACK, CANCEL] : [RESEND, CANCEL])
  })

  it('とても長い文も、全部戻る /Z7', async () => {
    const long = 'とても長い文。\n'.repeat(3000).trim()
    const x = setup()
    await start()
    await sent(x, answers.tooLarge, long)
    await press(BACK)
    expect(field().value).toBe(long)
  })

  it('断られた文が空（添付だけ）：改行を足さず、添付だけが戻る /Z8', async () => {
    const x = setup()
    await start()
    await attachMain()
    const h = x.hold(POST)
    await sendMain()
    await release(() => h.go(answers.unavailable))
    await type(field(), TEXT)
    await press(BACK)
    expect([field().value, previews()]).toEqual([TEXT, [NAME]])
    expect(field().selectionStart).toBe(TEXT.length)
  })

  it('絵文字・改行のある文：カーソルは断られた文の終わり /Z9', async () => {
    const text = '👩‍👩‍👧 一行目\n二行目 🍣'
    const x = setup()
    await start()
    await sent(x, answers.tooLong, text)
    await type(field(), TEXT)
    await press(BACK)
    expect(field().value).toBe(`${text}\n${TEXT}`)
    expect(field().selectionStart).toBe(text.length)
  })

  it('前後の空白は、送った時の文のまま戻る /Z10', async () => {
    const x = setup()
    await start()
    await sent(x, answers.tooLong, `  ${SENT}  `)
    const kept = stored().pending?.body as string
    await press(BACK)
    expect(field().value).toBe(kept)
    expect(kept.trim()).toBe(SENT)
  })

  const many = async (n: number, from: number, end: 'done' | 'failed' = 'done') => {
    for (let i = 0; i < n; i += 1) {
      await attachMain(end, `f${from + i}.png`, from + i)
    }
  }
  const OVER = '添付が 10 個をこえるので戻せません。入力欄の添付を減らしてから、もう一度押してください。'
  const over = () => within(thin() as HTMLElement).queryByText(OVER)

  it('添付 10 個を、空の入力欄に戻す /Z11', async () => {
    const x = setup()
    await start()
    await many(10, 600)
    await sent(x, answers.tooLong)
    await press(BACK)
    expect(previews()).toHaveLength(10)
    expect(thin()).toBeNull()
  })

  it('10 個と 1 個：戻さず理由。1 個外すと理由が消え、戻せる /Z12', async () => {
    const x = setup()
    await start()
    await many(10, 600)
    await sent(x, answers.tooLong)
    await many(1, 700)
    await press(BACK)
    expect(over()).not.toBeNull()
    expect(previews()).toHaveLength(1)
    expect(stored().pending?.attachments).toHaveLength(10)
    await click(composer().querySelector('.attach-remove') as HTMLElement)
    expect(over()).toBeNull()
    await press(BACK)
    expect(previews()).toHaveLength(10)
  })

  it('1 個と 10 個（失敗したファイルをふくむ）：戻さず理由 /Z13', async () => {
    const x = setup()
    await start()
    await many(1, 600)
    await sent(x, answers.tooLong)
    await many(9, 700)
    await many(1, 800, 'failed')
    await press(BACK)
    expect(over()).not.toBeNull()
    expect(previews()).toHaveLength(10)
    // 「もう一度送る」のない種類でも、入力欄がなくなれば、押せないボタンを指す文は消える（K12）。
    expect(thinButtons()).toEqual([BACK, CANCEL])
  })

  it('10 個をこえる理由は、入力欄がなくなると消える（K12・C8）', async () => {
    const x = setup()
    setJoined(x, true)
    await start()
    await many(10, 600)
    await sent(x, answers.tooLong)
    await many(1, 700)
    await press(BACK)
    expect(over()).not.toBeNull()
    setJoined(x, false)
    await rereadList()
    expect(over()).toBeNull()
    expect(thinButtons()).toEqual([COPY, CANCEL])
  })

  it('入力欄と薄いメッセージに、同じ添付が入らない（送る途中で落ちた時の覚え） /Z14', async () => {
    const x = setup()
    await start()
    await attachMain()
    const before = sessionStorage.getItem('raisechat:attachment-drafts:1') as string
    await sending(x)
    // 添付の覚えだけが、書かれる前のまま残った。
    sessionStorage.setItem('raisechat:attachment-drafts:1', before)
    await reload()
    expect(previews()).toEqual([])
    expect(readSlot(1, composeSlot(7)).items).toEqual([])
    expect(thinButtons()).toEqual([RESEND, CANCEL])
  })

  it.each([50, 300, 1000, 20_500])('返事の直後の 1 文字目・%i ミリ秒待つ間に打った字は、全部残る /Z1 /Z3', async (wait) => {
    const x = setup()
    await start()
    const h = await sending(x)
    await type(field(), TEXT)
    await later(wait)
    // 20 秒をこえると、画面が打ち切る。
    if (wait < 20_000) await release(() => h.go(answers.tooLong))
    await type(field(), `${field().value}あ`)
    expect(field().value).toBe(`${TEXT}あ`)
    expect(thinButtons()).toEqual(wait < 20_000 ? [BACK, CANCEL] : [RESEND, CANCEL])
  })
})
