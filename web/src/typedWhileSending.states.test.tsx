import { act, createEvent, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { NAME, POST, attach, button, click, closeThread, go, installGoneHooks, later, leftNotice, lineBack, lineDown, login, lostTexts, offline, openThread, readonlyTexts, release, setup, start, threadBox, type, type Answer, type X } from './test/goneWorld.ts'
import { FakeXHR, att, previewNames } from './test/attachWorld.tsx'
import { push } from './test/editWorld.tsx'
import { flush, until } from './test/heldClock.ts'
import { LEFT, SENDING, heldNote, heldShape } from './test/heldNotes.ts'
import { json, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { installViewport } from './test/mobileWorld.tsx'
import { BACK, CANCEL, COPY, RESEND, STATES, attachMain, composer, deletedNote, fieldNow, inBox, isThin, press, previews, sendMain, stateOf, thinNow, type Go, type State, type StateId } from './test/thinStates.ts'
import { NEXT, SENT, answers, field, lists, queryField, reload, rereadList, sendBtn, sending, setJoined, stored, thin, thinButtons, thinReasons } from './test/thinWorld.ts'
import { jiroUser, mainItems, mainRowWith, noticeOf, threadColumn, tmk } from './test/threadWorld.tsx'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）の「薄いメッセージの状態 × 出来事」を、1 マス 1 本で当てる。
// 記号は test/thinStates.ts。決まり（どうなるはずか）は、一覧から書いてある。ほかのファイルで細かく見ているマスも、ここでもう一度通す。

installGoneHooks()

const all = (...ids: StateId[]) => (ids.length === 0 ? STATES : ids.map(stateOf))
const rows = (list: State[], event: string) => list.map((s) => [`${s.name} /${event}/${s.id}`, s] as const)
const STOPPED = '送れなかったメッセージがあります。'

// 送れたあと、読み直しで先に片づいた送信を 1 つ作る。戻り値で、その遅れた返事を返す。
async function lateOne(x: X): Promise<Go> {
  const h = await sending(x, '前に送った文')
  const key = stored().pending?.clientKey as string
  x.w.msgs.push(tmk(6, { body: '前に送った文', client_key: key }))
  await rereadList()
  await until(() => expect(thin()).toBeNull())
  return (a) => h.go(a)
}
// 状態を作り、入力欄に次の文を打っておく。
async function begin(s: State, x: X = setup()) {
  await start()
  const answer = await s.make(x)
  await type(field(), NEXT)
  return { x, answer, before: { thin: thinNow(), field: fieldNow() } }
}
const same = (before: { thin: unknown; field: unknown }) => {
  expect(thinNow()).toEqual(before.thin)
  expect(fieldNow()).toEqual(before.field)
}
// ほかのタブでログアウトした → 入り直す。
async function logoutElsewhere(x: X) {
  x.w.me = null
  simulateLogoutInOtherTab(1)
  await until(() => expect(screen.queryByLabelText('ユーザー ID')).not.toBeNull())
}
const logIn = async (x: X) => {
  x.s.gate = null
  await login()
}

describe('入力欄は止まらず、薄いメッセージは変わらない（K1・K5・I11）', () => {
  it.each(rows(all(), 'E1'))('打つ・消す：%s', async (_n, s) => {
    const { before } = await begin(s)
    expect(field().readOnly).toBe(false)
    await type(field(), `${NEXT}の続き`)
    expect(stored().body).toBe(`${NEXT}の続き`)
    await type(field(), '')
    await type(field(), NEXT)
    same(before)
  })

  it.each(rows(all(), 'E2'))('変換の途中の字も覚える：%s', async (_n, s) => {
    const { before } = await begin(s)
    fireEvent.compositionStart(field())
    await type(field(), `${NEXT}にほ`)
    expect(stored().body).toBe(`${NEXT}にほ`)
    await type(field(), `${NEXT}日本`)
    fireEvent.compositionEnd(field())
    await flush(3)
    expect(field().value).toBe(`${NEXT}日本`)
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(rows(all(), 'E3'))('絵文字を入れる：%s', async (_n, s) => {
    const { before } = await begin(s)
    await click(within(composer()).getByRole('button', { name: '絵文字を入れる' }))
    await until(() => expect(document.querySelector('.emoji-cell')).not.toBeNull())
    await click(document.querySelector('.emoji-cell') as HTMLElement)
    expect(field().value.length).toBeGreaterThan(NEXT.length)
    expect(stored().body).toBe(field().value)
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(rows(all(), 'E4'))('文の貼り付け・落とすのを止めない：%s', async (_n, s) => {
    const { before } = await begin(s)
    const data = { types: ['text/plain'], files: [], items: [], getData: () => '貼った文' }
    expect(fireEvent.paste(field(), { clipboardData: data })).toBe(true)
    expect(fireEvent(field(), createEvent.dragOver(field(), { dataTransfer: { ...data, dropEffect: 'copy' } }))).toBe(true)
    expect(fireEvent(field(), createEvent.drop(field(), { dataTransfer: { ...data, dropEffect: 'copy' } }))).toBe(true)
    same(before)
  })

  it.each(rows(all(), 'E5'))('添付を選ぶと、入力欄の見本に足される：%s', async (_n, s) => {
    const { before } = await begin(s)
    await attachMain('done', 'next.png', 501)
    expect(previews()).toEqual(['next.png'])
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(rows(all(), 'E15'))('見本の「×」は、入力欄の添付だけを外す：%s', async (_n, s) => {
    const { before } = await begin(s)
    await attachMain('done', 'next.png', 501)
    await click(composer().querySelector('.attach-remove') as HTMLElement)
    same(before)
  })

  it.each(rows(all(), 'X7'))('アップロードの結果は、入力欄の見本だけを変える：%s', async (_n, s) => {
    const { before } = await begin(s)
    await attachMain('running', 'next.png', 501)
    act(() => FakeXHR.instances.at(-1)?.respond(201, { attachment: att(501, 'next.png', { size_bytes: 8 }) }))
    await flush(6)
    expect(previews()).toEqual(['next.png'])
    expect(thinNow()).toEqual(before.thin)
  })

  it.each(rows(all(), 'E16'))('編集を始めてやめても、変わらない：%s', async (_n, s) => {
    const { before } = await begin(s)
    await click(button(mainRowWith('本文3'), '編集'))
    expect(document.querySelector('.msg-edit textarea')).not.toBeNull()
    same(before)
    await click(button(document.querySelector('.msg-edit') as HTMLElement, 'キャンセル'))
    same(before)
  })

  it.each(rows(all(), 'E17'))('入力欄を離れて戻っても、変わらない：%s', async (_n, s) => {
    const { before } = await begin(s)
    act(() => field().focus())
    act(() => field().blur())
    act(() => field().focus())
    await flush(4)
    same(before)
  })

  it.each(rows(all(), 'X5'))('幅が変わっても、変わらない：%s', async (_n, s) => {
    const view = installViewport(false)
    const { before } = await begin(s)
    await view.setNarrow(true)
    await flush(4)
    same(before)
    await view.setNarrow(false)
    await flush(4)
    same(before)
  })

  it.each(rows(all(), 'X9'))('ほかの人の新着：薄いメッセージは一番下のまま：%s', async (_n, s) => {
    const { x, before } = await begin(s)
    x.w.msgs.push(tmk(6, { user: jiroUser, body: '新着' }))
    x.w.lastChange += 1
    push(noticeOf(x.w))
    lineBack()
    await later(400)
    expect(mainItems().some((li) => li.textContent?.includes('新着'))).toBe(true)
    same(before)
    if (thin() !== null) {
      expect([...document.querySelectorAll('.msg-list > li')].at(-1)).toBe(thin())
    }
  })

  it.each(rows(all(), 'X8'))('線が切れて、つなぎ直す・一覧を読み直す：当てはまらなくなった理由だけが消える：%s', async (_n, s) => {
    const { x, before } = await begin(s)
    lineDown()
    await flush(4)
    same(before)
    x.s.gate = null
    await rereadList()
    await rereadList()
    expect(thinReasons()).toEqual(s.id === 'O4' ? [] : before.thin.reasons)
    expect(thinButtons()).toEqual(s.buttons)
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    expect(fieldNow()).toEqual(before.field)
  })
})

describe('「送信」・Enter（K2・K8）', () => {
  it.each(rows(all(), 'E6'))('%s', async (_n, s) => {
    const { x, before } = await begin(s)
    for (const how of ['press', 'enter']) {
      x.mark()
      if (how === 'press') await sendMain()
      else {
        fireEvent.keyDown(field(), { key: 'Enter' })
        await flush(6)
      }
      if (!isThin(s)) {
        expect(x.count(POST)).toBe(how === 'press' ? 1 : 0)
        expect(field().value).toBe('')
        expect(deletedNote()).toBeNull()
        continue
      }
      await later(100)
      expect(x.count(POST)).toBe(0)
      expect(heldNote()?.textContent).toBe(s.waiting ? SENDING : LEFT)
      expect(heldShape()).toBe(s.waiting ? '浮く' : '目立つ')
      expect(document.activeElement).toBe(field())
      expect(thinNow()).toEqual(before.thin)
      expect(field().value).toBe(NEXT)
    }
  })
})

describe('薄いメッセージのボタンは、種類で決まる（K4）', () => {
  it.each(rows(all(), 'E7'))('「もう一度送る」：%s', async (_n, s) => {
    const { x, before } = await begin(s)
    expect(thinButtons().includes(RESEND)).toBe(s.buttons.includes(RESEND))
    if (!s.buttons.includes(RESEND)) return
    const key = stored().pending?.clientKey
    const h = x.hold(POST)
    await press(RESEND)
    expect(h.hit).toBe(true)
    expect(stored().pending?.clientKey).toBe(key)
    expect(stored().pending?.refused).toBeUndefined()
    expect(thinButtons()).toEqual([])
    await release(() => h.go())
    expect(thin()).toBeNull()
    expect(mainItems().filter((li) => li.textContent?.includes(SENT))).toHaveLength(1)
    expect(fieldNow()).toEqual(before.field)
  })

  it.each(rows(all(), 'E8'))('「取り消す」：%s', async (_n, s) => {
    const { x, before } = await begin(s)
    expect(thinButtons().includes(CANCEL)).toBe(s.buttons.includes(CANCEL))
    if (!s.buttons.includes(CANCEL)) return
    x.s.gate = null
    x.mark()
    await press(CANCEL)
    expect(thin()).toBeNull()
    expect(stored().pending).toBeNull()
    // 断られた文は届いていないので、最新を読み直さない（K15）。
    expect(lists(x) > 0).toBe(s.id === 'O2' || s.id === 'O3')
    expect({ ...fieldNow(), caret: 0 }).toEqual({ ...before.field, caret: 0 })
    expect(document.activeElement).toBe(field())
  })

  it.each(rows(all(), 'E9'))('「入力欄に戻す」：%s', async (_n, s) => {
    await begin(s)
    expect(thinButtons().includes(BACK)).toBe(s.buttons.includes(BACK))
    if (!s.buttons.includes(BACK)) return
    await press(BACK)
    expect(thin()).toBeNull()
    expect(stored().pending).toBeNull()
    expect(field().value).toBe(`${SENT}\n${NEXT}`)
    expect(field().selectionStart).toBe(SENT.length)
    expect(previews()).toEqual(s.id === 'O6' ? [NAME] : [])
    expect(composer().querySelectorAll('.attach-preview-unavailable')).toHaveLength(s.id === 'O6' ? 1 : 0)
  })

  it.each(rows(all(), 'E10'))('「本文をコピー」：入力欄がある画面では、読めないと断られた時だけ：%s', async (_n, s) => {
    const { before } = await begin(s)
    expect(thinButtons().includes(COPY)).toBe(s.buttons.includes(COPY))
    if (!s.buttons.includes(COPY)) return
    const copied: string[] = []
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: async (t: string) => void copied.push(t) } }))
    await press(COPY)
    expect(copied).toEqual([SENT])
    expect(thinButtons()).toEqual(before.thin.buttons)
    expect(fieldNow()).toEqual(before.field)
  })
})

describe('移る・読み込み直す・ログアウトをはさむ（I7）', () => {
  // T1・T2 の理由は覚えない（Q-691）。
  const keptReasons = (s: State, before: { reasons: (string | null)[] }) => (s.id === 'O2' || s.id === 'O3' ? [] : before.reasons)

  it.each(rows(all(), 'E11'))('ほかの会話へ移って戻る：%s', async (_n, s) => {
    const { before } = await begin(s)
    await go(8)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    await later(300)
    expect(field().value).toBe(NEXT)
    // 返事を待っている送信は、このページが受けるので「送っている」のまま。
    expect(thinButtons()).toEqual(s.waiting ? [] : s.kept)
    expect(thin() !== null).toBe(isThin(s))
    expect(thinReasons()).toEqual(keptReasons(s, before.thin))
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    expect(stored().pending).toEqual(before.thin.stored)
  })

  it.each(rows(all(), 'E12'))('読み込み直す：%s', async (_n, s) => {
    const { x, before } = await begin(s)
    x.s.gate = null
    await reload()
    expect(field().value).toBe(NEXT)
    expect(thinButtons()).toEqual(s.kept)
    // 「見つかりません」は、一覧を読めた（入っていると分かった）ので消える（K13）。
    expect(thinReasons()).toEqual(s.id === 'O4' ? [] : keptReasons(s, before.thin))
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    expect(stored().pending?.clientKey).toBe(before.thin.stored?.clientKey)
    // もう一度読み込み直しても同じ。
    await reload()
    expect(thinButtons()).toEqual(s.kept)
    expect(field().value).toBe(NEXT)
  })

  it.each(rows(all(), 'E13'))('ほかのタブでログアウト → 入り直す：薄いメッセージだけが残る：%s', async (_n, s) => {
    const { x } = await begin(s)
    await logoutElsewhere(x)
    expect(stored().body).toBe('')
    await logIn(x)
    expect(field().value).toBe('')
    expect(thin() !== null).toBe(isThin(s))
    expect(thinButtons()).toEqual(s.waiting ? [] : s.kept)
    expect(deletedNote()).toBeNull()
  })

  it.each(rows(all(), 'E22'))('ログアウトの確かめを出して、やめる（ほかの場所に薄いメッセージがあっても出る）：%s', async (_n, s) => {
    const x = setup()
    await start()
    if (!isThin(s)) {
      await openThread()
      await type(threadBox(), '返信')
      x.failOnce(POST, offline)
      await click(button(threadColumn(), '送信'))
      await closeThread()
    }
    await s.make(x)
    await type(field(), NEXT)
    const before = { thin: thinNow(), field: fieldNow() }
    await click(screen.getByRole('button', { name: 'ログアウト' }))
    expect(screen.queryByRole('button', { name: 'ログアウトする' })).not.toBeNull()
    await click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.queryByRole('button', { name: 'ログアウトする' })).toBeNull()
    same(before)
  })

  it.each(rows(all(), 'E20'))('「途中だったファイル」の知らせを閉じても、変わらない：%s', async (_n, s) => {
    const x = setup()
    await start()
    await attachMain('running', 'half.png')
    await reload()
    expect(document.querySelector('.attach-interrupted')).not.toBeNull()
    await s.make(x)
    await type(field(), NEXT)
    const before = { thin: thinNow(), field: fieldNow() }
    const notice = document.querySelector<HTMLElement>('.attach-interrupted')
    if (notice !== null) await click(within(notice).getByRole('button', { name: '閉じる' }))
    expect(document.querySelector('.attach-interrupted')).toBeNull()
    same(before)
    if (s.id === 'O7') {
      await click(within(deletedNote()?.closest('li') as HTMLElement).getByRole('button', { name: '閉じる' }))
      expect(deletedNote()).toBeNull()
      expect(document.activeElement).toBe(field())
      expect(field().value).toBe(NEXT)
    }
  })
})

describe('前の別の送信の、遅れた返事は使わない（K3・I3）', () => {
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
  const cells = replies.flatMap(([r, name, answer]) => rows(all(), r).map(([n, s]) => [`${name}：${n}`, s, answer] as const))
  it.each(cells)('%s', async (_n, s, answer) => {
    const x = setup()
    await start()
    const late = await lateOne(x)
    const { before } = await (async () => {
      await s.make(x)
      await type(field(), NEXT)
      return { before: { thin: thinNow(), field: fieldNow() } }
    })()
    await release(() => late(answer))
    await later(100)
    same(before)
  })

  it.each(rows(all(), 'R12'))('ログアウトをはさんで入り直したあとに届いた時：%s', async (_n, s) => {
    const x = setup()
    await start()
    const late = await lateOne(x)
    await s.make(x)
    await logoutElsewhere(x)
    await logIn(x)
    const before = { thin: thinNow(), field: fieldNow() }
    await release(() => late(answers.tooLong))
    await later(100)
    same(before)
  })

  it.each(rows(all(), 'R13'))('ほかの会話にいる間に届いた時：%s', async (_n, s) => {
    const x = setup()
    await start()
    const late = await lateOne(x)
    await s.make(x)
    await type(field(), NEXT)
    const before = stored()
    await go(8)
    await release(() => late(answers.tooLong))
    expect(stored()).toEqual(before)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    expect(field().value).toBe(NEXT)
    expect(thinButtons()).toEqual(s.waiting ? [] : s.kept)
  })
})

describe('待っていた送信の返事：入力欄は変わらず、薄いメッセージだけが種類どおりに変わる（K3・K4）', () => {
  const delivered = (more = {}): Answer => () => json(403, { code: 'not_joined', message: '断り', delivered: true, ...more })
  const both = all('O1a', 'O1b')
  // [出来事, 名前, 返事, はじめての送信のボタン（null は薄いメッセージが消える）, 送り直しのボタン, 「届いたあとに削除」が出るか]
  const replies: [string, string, Answer | undefined, string[] | null, string[] | null, boolean][] = [
    ['R1', '送れた', undefined, null, null, false],
    ['R2', '断りに「届いている」の印', delivered(), null, null, false],
    ['R3', '届かない', offline, [RESEND, CANCEL], [RESEND, CANCEL], false],
    ['R3', '送りすぎ', answers.limited, [RESEND, CANCEL], [RESEND, CANCEL], false],
    ['R4', '読めない', answers.unreadable, [BACK, CANCEL], [RESEND, COPY, CANCEL], false],
    ['R5', '入っていない', answers.notJoined, [RESEND, BACK, CANCEL], [RESEND, BACK, CANCEL], false],
    ['R5', 'ログイン切れ', answers.expired, [RESEND, BACK, CANCEL], [RESEND, CANCEL], false],
    ['R6', '長すぎる', answers.tooLong, [BACK, CANCEL], [BACK, CANCEL], false],
    ['R7', '使えない添付', answers.unavailable, [BACK, CANCEL], [BACK, CANCEL], false],
    ['R9', '届いたあとに削除', answers.deleted, null, null, true],
    ['R9', '断りに「消された」の印', delivered({ deleted: true }), null, null, true],
  ]
  const cells = replies.flatMap(([r, name, answer, first, second, deleted]) =>
    rows(both, r).map(([n, s]) => [`${name}：${n}`, s, answer, s.id === 'O1a' ? first : second, deleted] as const))
  it.each(cells)('%s', async (_n, s, answer, buttons, deleted) => {
    const { before, answer: reply } = await begin(s)
    await release(() => reply?.(answer))
    await later(100)
    expect(thin() !== null).toBe(buttons !== null)
    expect(thinButtons()).toEqual(buttons ?? [])
    expect(deletedNote() !== null).toBe(deleted)
    expect(fieldNow()).toEqual(before.field)
    expect(field().readOnly).toBe(false)
  })

  it.each(cells.map(([n, ...rest]) => [n.replace(/\/R\d+\//, '/R13/'), ...rest] as const))('ほかの会話にいる間に届き、戻る：%s', async (_n, s, answer, buttons, deleted) => {
    const { answer: reply } = await begin(s)
    await go(8)
    await release(() => reply?.(answer))
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    await later(100)
    // 「読めない」は覚えない（Q-691）。
    expect(thinButtons()).toEqual((buttons ?? []).filter((b) => b !== COPY))
    expect(deletedNote() !== null).toBe(deleted)
    expect(field().value).toBe(NEXT)
  })

  it.each(cells.filter(([n]) => !n.startsWith('使えない')).map(([n, ...rest]) => [n.replace(/\/R\d+\//, '/R12/'), ...rest] as const))('ログアウト → 入り直したあとに届く：断りは、届いたか分からない形で残る：%s', async (_n, s, answer, buttons, deleted) => {
    const { x, answer: reply } = await begin(s)
    await logoutElsewhere(x)
    await logIn(x)
    await release(() => reply?.(answer))
    await later(100)
    expect(thinButtons()).toEqual(buttons === null ? [] : [RESEND, CANCEL])
    expect(deletedNote() !== null).toBe(deleted)
    expect(field().value).toBe('')
  })
})

describe('自分の行が届いた・消えたと分かった：印があっても片づける（K4）', () => {
  it.each(rows(all(), 'R11'))('届いた：%s', async (_n, s) => {
    const { x, before } = await begin(s)
    x.s.gate = null
    const key = stored().pending?.clientKey ?? '別の端末の合言葉'
    x.w.msgs.push(tmk(6, { body: SENT, client_key: key }))
    await rereadList()
    expect(thin()).toBeNull()
    expect(stored().pending).toBeNull()
    expect(mainItems().filter((li) => li.textContent?.includes(SENT) && li !== deletedNote()?.closest('li'))).toHaveLength(1)
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    expect(fieldNow()).toEqual(before.field)
  })

  it.each(rows(all(), 'R10'))('読む前に消されていた：%s', async (_n, s) => {
    const { x, answer, before } = await begin(s)
    x.s.gate = null
    const key = stored().pending?.clientKey ?? '別の端末の合言葉'
    x.w.lastChange += 1
    x.w.msgs.push(tmk(6, { body: SENT, client_key: key, change_seq: x.w.lastChange }))
    x.w.deleteExt(6)
    push(noticeOf(x.w))
    lineBack()
    await later(400)
    expect(thin()).toBeNull()
    expect(stored().pending).toBeNull()
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    expect(fieldNow()).toEqual(before.field)
    // 遅れて来た返事は使わない。
    if (answer !== undefined) {
      await release(() => answer(answers.deleted))
      expect(thin()).toBeNull()
      expect(deletedNote()).toBeNull()
    }
  })
})

describe('スレッドの親が消えた（F-14・Q-836・K6）', () => {
  // スレッドの中で、同じ状態を作る。
  async function inThread(x: X, s: State): Promise<Go | undefined> {
    await openThread()
    if (s.id === 'O0') return undefined
    if (s.id === 'O6') await attach(true)
    await type(threadBox(), SENT)
    const first = x.hold(POST)
    await click(button(threadColumn(), '送信'))
    if (s.id === 'O1a') return (a) => first.go(a)
    const one: Partial<Record<StateId, Answer>> = { O4: answers.notFound, O4b: answers.notFound, O5: answers.tooLong, O6: answers.unavailable }
    if (s.id === 'O4') x.slow(/^GET \/api\/workspaces\/3$/)
    await release(() => first.go(one[s.id] ?? offline))
    if (one[s.id] !== undefined || s.id === 'O2') return undefined
    const second = x.hold(POST)
    await click(button(threadColumn(), RESEND))
    if (s.id === 'O1b') return (a) => second.go(a)
    await release(() => second.go(s.id === 'O3' ? answers.unreadable : answers.deleted))
    return undefined
  }
  const parentGone = async (x: X) => {
    x.w.deleteExt(2)
    push(noticeOf(x.w))
    await later(400)
  }
  it.each(rows(all(), 'X1'))('書いていた文と送った文は、別々の枠へ移る：%s', async (_n, s) => {
    const x = setup()
    await start()
    const answer = await inThread(x, s)
    await type(threadBox(), NEXT)
    x.s.gate = null
    await parentGone(x)
    if (s.waiting) {
      // 送った文は、返事を待ってから移る。
      expect(lostTexts()).toEqual([NEXT])
      await release(() => answer?.(answers.tooLong))
      await later(100)
    }
    expect([...lostTexts()].sort()).toEqual((isThin(s) ? [NEXT, SENT] : [NEXT]).sort())
    if (s.id === 'O7') expect(deletedNote()).not.toBeNull()
  })

  it.each(rows(all(), 'X1'))('送った文と同じ文を打っていても、1 つにまとめない：%s', async (_n, s) => {
    const x = setup()
    await start()
    const answer = await inThread(x, s)
    await type(threadBox(), SENT)
    x.s.gate = null
    await parentGone(x)
    await release(() => answer?.(answers.tooLong))
    await later(100)
    expect(lostTexts()).toEqual(isThin(s) ? [SENT, SENT] : [SENT])
  })

  it.each(rows(all(), 'R8'))('返信先がないと断られた（前の送信の遅れた返事でも）：%s', async (_n, s) => {
    const x = setup()
    await start()
    let answer: Go | undefined
    if (s.waiting) {
      answer = await inThread(x, s)
    } else {
      // 前の送信を、読み直しで先に片づけておく。
      await openThread()
      await type(threadBox(), '前の返信')
      const h = x.hold(POST)
      await click(button(threadColumn(), '送信'))
      x.w.msgs.push(tmk(1, { id: 900, parent_id: 2, body: '前の返信', client_key: JSON.parse(sessionStorage.getItem('raisechat:message-drafts:1') ?? '{}')['7/2']?.pending?.clientKey }))
      lineBack()
      await later(400)
      expect(within(threadColumn()).queryByText(/送信中|送っています/)).toBeNull()
      await closeThread()
      await inThread(x, s)
      answer = h.go
    }
    await type(threadBox(), NEXT)
    x.w.liveReplies(2).forEach((r) => x.w.deleteExt(r.id))
    x.w.deleteExt(2)
    x.s.gate = null
    await release(() => answer?.(answers.parentDeleted))
    await later(400)
    expect([...lostTexts()].sort()).toEqual((isThin(s) ? [NEXT, SENT] : [NEXT]).sort())
  })
})

describe('入れなくなる・入り直す・相手がいなくなる（K9・K13・K14）', () => {
  const withoutField = (s: State, cls: string) => {
    expect(queryField()).toBeNull()
    expect(thinButtons()).toEqual(s.away)
    expect(thin() !== null).toBe(isThin(s))
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    expect(inBox(document.querySelector(cls), STOPPED) !== null).toBe(isThin(s) && !s.waiting)
  }
  const withField = (s: State) => {
    expect(field().value).toBe(NEXT)
    expect(thinButtons()).toEqual(s.buttons)
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    expect(inBox(composer(), LEFT) !== null).toBe(isThin(s) && !s.waiting)
    if (s.id === 'O4' || s.id === 'O4b') expect(thinReasons()).toEqual([])
  }
  const publicOne = () => {
    const x = setup()
    setJoined(x, true)
    return x
  }

  it.each(rows(all(), 'X2'))('外された・抜けた（パブリック）：%s', async (_n, s) => {
    const { x } = await begin(s, publicOne())
    x.s.gate = null
    setJoined(x, false)
    await rereadList()
    withoutField(s, '.join-box')
    expect(stored().body).toBe(NEXT)
  })

  it.each(rows(all(), 'X2'))('外された（プライベート）：残った文は、知らせの枠に全部出る：%s', async (_n, s) => {
    const { x } = await begin(s)
    x.s.gate = null
    x.leave()
    lineBack()
    await later(400)
    expect(leftNotice()).not.toBeNull()
    expect(readonlyTexts()).toContain(NEXT)
    expect(readonlyTexts().includes(SENT)).toBe(isThin(s))
  })

  it.each(rows(all(), 'X3'))('ほかのタブで入り直した：%s', async (_n, s) => {
    const { x } = await begin(s, publicOne())
    x.s.gate = null
    setJoined(x, false)
    await rereadList()
    setJoined(x, true)
    await rereadList()
    withField(s)
  })

  it.each(rows(all(), 'E14'))('「参加する」を押す：%s', async (_n, s) => {
    const x = publicOne()
    x.w.on('POST /api/workspaces/3/conversations/7/join', () => {
      setJoined(x, true)
      return new Response(null, { status: 204 })
    })
    await begin(s, x)
    x.s.gate = null
    setJoined(x, false)
    await rereadList()
    const join = screen.getByRole('button', { name: '参加する' })
    act(() => join.focus())
    await click(join)
    await later(300)
    withField(s)
    expect(document.activeElement).toBe(field())
  })

  it.each(rows(all(), 'X4'))('相手がいなくなり、戻る：%s', async (_n, s) => {
    const dm = { partnerActive: true }
    const { x } = await begin(s, setup(undefined, dm))
    x.s.gate = null
    dm.partnerActive = false
    await rereadList()
    withoutField(s, '.dm-gone')
    // 書きかけの欄は、入力欄の文だけ（送れなかった文は薄いメッセージにある）。
    expect(readonlyTexts()).toBe(NEXT)
    dm.partnerActive = true
    await rereadList()
    withField(s)
  })
})

describe('覚えられないブラウザー・24 時間の片づけ', () => {
  it.each(rows(all(), 'X6').flatMap(([n, s]) => (['drafts', 'attachment-drafts'] as const).map((k) => [`${k === 'drafts' ? '文を' : '添付を'}書けない：${n}`, s, k] as const)))('会話を移って戻っても残る：%s', async (_n, s, broken) => {
    const x = setup()
    await start()
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === window.sessionStorage && (broken === 'drafts' ? k.includes('message-drafts') : k.includes('attachment-drafts'))) {
        throw new Error('いっぱい')
      }
      real.call(this, k, v)
    })
    await s.make(x)
    await type(field(), NEXT)
    await attachMain('done', 'next.png', 501)
    await go(8)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    expect(field().value).toBe(NEXT)
    expect(previews()).toEqual(['next.png'])
    expect(thinButtons()).toEqual(s.waiting ? [] : s.kept)
    expect(deletedNote() !== null).toBe(s.id === 'O7')
    spy.mockRestore()
  })

  it.each(rows(all(), 'X10'))('添付が片づけられていた：送った時に「使えない」と分かり、文は残る：%s', async (_n, s) => {
    const x = setup()
    await start()
    if (s.id === 'O7') {
      await s.make(x)
      x.s.refuseAttachments = true
      expect(deletedNote()).not.toBeNull()
      return
    }
    await attachMain()
    if (s.id === 'O0') {
      await type(field(), SENT)
    } else {
      // O6 は、作る時に自分で選ぶ。
      const answer = await (s.id === 'O6' ? sendUnavailable(x) : s.make(x))
      x.s.refuseAttachments = true
      if (answer !== undefined) await release(() => answer())
      else if (thinButtons().includes(RESEND)) await press(RESEND)
      if (s.id !== 'O5' && s.id !== 'O6') {
        expect(thinButtons()).toEqual([BACK, CANCEL])
      }
      await press(BACK)
      expect(previews()).toEqual([NAME])
      if (s.id !== 'O5') {
        expect(sendBtn().disabled).toBe(true)
        expect(field().value).toBe(SENT)
        return
      }
    }
    x.s.refuseAttachments = true
    await sendMain()
    await flush(6)
    expect(thinButtons()).toEqual([BACK, CANCEL])
    expect(within(thin() as HTMLElement).getByText(SENT)).toBeTruthy()
    expect(previewNames(composer())).toEqual([])
  })
  async function sendUnavailable(x: X) {
    const h = await sending(x)
    await release(() => h.go(answers.unavailable))
    return undefined
  }
})
