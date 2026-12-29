import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { push } from './test/editWorld.tsx'
import { until } from './test/heldClock.ts'
import { json } from './test/helpers.tsx'
import { T, noticeOf, queryThreadColumn, rep, taroUser, threadColumn } from './test/threadWorld.tsx'
import { CHANNEL_DELETED, CONV_GONE, EDIT, MAIN, NAME, POST, attach, TEXT, WS, click, closeThread, comeBack, draft, editBoxes, go, inColumn, installGoneHooks, later, leftNotice, lineBack, lost, lostTexts, mainDraft, many, notFound, one, lineDown, offline, openThread, readonlyTexts, release, replies, replyInput, setup, start, threadBox, type, type Answer, type X } from './test/goneWorld.ts'

// L-194 の場面の一覧（docs/matrix-message-gone.md）の、表 2 の本流の列（T0）・表 7・境目（S1〜S10）。1 マス 1 本。

installGoneHooks()

const mainBox = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージ' })
const MAIN_TEXT = '本流の書きかけ'

// 本流に書いて、ほかの会話へ移って戻る。戻った時の読み込みの返事を待たせ、change のあとで返す。
async function mainCheck(x: X, change: () => void) {
  await start()
  await type(mainBox() as HTMLTextAreaElement, MAIN_TEXT)
  await go(8)
  const h = x.hold(MAIN)
  await go(7)
  await until(() => expect(h.hit).toBe(true))
  change()
  x.mark()
  await release(() => h.go())
}

describe('表 2 本流の列（T0）', () => {
  const held = async (change: (x: X) => void) => {
    const x = setup()
    let list = () => {}
    await mainCheck(x, () => {
      change(x)
      list = x.slow(WS)
    })
    expect(screen.queryByText(CONV_GONE)).not.toBeNull()
    return { x, list }
  }
  const back = async (x: X) => {
    await comeBack(x)
    expect(mainBox()?.value).toBe(MAIN_TEXT)
  }

  it('会話が消えた：「抜けました」の枠に文が出て、入り直すと入力欄に戻る /L1/T0', async () => {
    const { x, list } = await held((y) => y.leave())
    await release(list)
    await later(300)
    expect(leftNotice()).not.toBeNull()
    expect(readonlyTexts()).toContain(MAIN_TEXT)
    await back(x)
  })
  it.each([
    ['退出させられた', '「開発チーム」から退出になりました', (x: X): void => x.kick()],
    ['自分でやめた', '「開発チーム」をやめました', (x: X): void => x.quit()],
  ] as const)('%s：退出の画面に文が出て、招待し直されると戻る /L2/T0', async (_name, title, change) => {
    const { x, list } = await held(change)
    await release(list)
    await later(300)
    expect(screen.queryByRole('heading', { name: title })).not.toBeNull()
    expect(readonlyTexts()).toContain(MAIN_TEXT)
    await back(x)
  })
  it('まだ入っている：自分で読み直して、一覧と書きかけが出る /L3/T0', async () => {
    const { x, list } = await held((y) => y.leave())
    x.rejoin()
    await release(list)
    await later(300)
    expect(screen.queryByText(CONV_GONE)).toBeNull()
    expect(screen.queryByText('本文2')).not.toBeNull()
    expect(mainBox()?.value).toBe(MAIN_TEXT)
    expect(x.count(MAIN)).toBe(1)
    expect(x.count(WS)).toBe(1)
  })
  it('届かない：「見つかりません」のまま。一覧が読めた時に、まだ入っていれば戻る /L4/T0', async () => {
    const { x, list } = await held((y) => y.leave())
    x.failOnce(WS)
    x.rejoin()
    await release(list)
    expect(screen.queryByText(CONV_GONE)).not.toBeNull()
    expect(mainDraft().body).toBe(MAIN_TEXT)
    await later(2_100)
    await later(300)
    expect(screen.queryByText(CONV_GONE)).toBeNull()
    expect(mainBox()?.value).toBe(MAIN_TEXT)
  })
})

describe('表 7 送っている途中に列が替わった × 送信の結果', () => {
  const pendingItem = () => within(threadColumn()).queryByLabelText('送信中のメッセージ')
  const failedItem = () => within(threadColumn()).queryByRole('button', { name: 'もう一度送る' })
  // 入力欄のない列で、読める形で出ている文。
  const readable = () => within(threadColumn()).queryAllByRole<HTMLTextAreaElement>('textbox', { name: '書いていた文' }).map((t) => t.value)

  // 送れなかった理由（赤い文）。
  const reasons = () => [...threadColumn().querySelectorAll('.field-error')].map((e) => e.textContent)

  type G = 'G0' | 'G1' | 'G2' | 'G3' | 'G4'
  // 返信を送って返事を待っている間に、列が替わる所まで。一覧の返事は待たせておく。
  async function sending(g: G, again = false) {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    if (again) {
      x.failOnce(POST, offline)
      fireEvent.keyDown(threadBox(), { key: 'Enter' })
      await until(() => expect(failedItem()).not.toBeNull())
    }
    const post = x.hold(POST)
    if (again) {
      await click(failedItem() as HTMLElement)
    } else {
      fireEvent.keyDown(threadBox(), { key: 'Enter' })
    }
    await until(() => expect(post.hit).toBe(true))
    if (g === 'G0' || g === 'G1') x.leave()
    if (g === 'G2') x.vanish(2)
    if (g === 'G3') x.w.deleteExt(2)
    if (g === 'G4') x.w.removeChannel(7)
    let list = x.slow(WS)
    x.mark()
    x.w.lastChange += 1
    if (g === 'G2') {
      // 変わったものの知らせでは、親を読み直さない。つなぎ直しで、返信を読み直す。
      lineDown()
      lineBack()
    } else {
      push(noticeOf(x.w))
    }
    await later(300)
    const shown = { G0: CONV_GONE, G1: CONV_GONE, G2: T.NOT_FOUND, G3: T.PARENT_DELETED_DOT, G4: CHANNEL_DELETED }[g]
    expect(inColumn(shown)).not.toBeNull()
    expect(replyInput()).toBeNull()
    let read = (_a?: Answer): void => {}
    if (g === 'G0') {
      // 入り直していて、一覧を見て聞き直している（読み込み中）。
      x.rejoin()
      const h = x.hold(replies(2))
      await release(list)
      await until(() => expect(h.hit).toBe(true))
      expect(inColumn(CONV_GONE)).toBeNull()
      read = (a) => h.go(a)
      list = () => {}
    }
    return { x, post, list, read }
  }
  const nothingLeft = () => {
    expect(lost()).toEqual([])
    expect(draft(2).pending).toBeNull()
    expect(draft(2).body).toBe('')
  }

  it.each(['G0', 'G1', 'G2', 'G3', 'G4'] as const)('まだ返事がない：「送っています…」が見え、枠には移らない /R0/%s', async (g) => {
    await sending(g)
    expect(pendingItem()).not.toBeNull()
    expect(lost()).toEqual([])
    expect(draft(2).pending?.body).toBe(TEXT)
  })
  it('まだ返事がない間に、メッセージが見つからない：ほかの書きかけ（編集中の文）だけ枠へ移る /R0/G2', async () => {
    const x = setup()
    x.w.msgs.push(rep(2100, 2, { user: taroUser, body: '直す前の返信' }))
    await start()
    await openThread()
    const row = within(threadColumn()).getByText('直す前の返信').closest('li') as HTMLElement
    await click(within(row).getByRole('button', { name: '編集' }))
    await type(threadColumn().querySelector('.msg-edit textarea') as HTMLElement, EDIT)
    await type(threadBox(), TEXT)
    const post = x.hold(POST)
    fireEvent.keyDown(threadBox(), { key: 'Enter' })
    await until(() => expect(post.hit).toBe(true))
    x.vanish(2)
    lineDown()
    lineBack()
    await later(300)
    expect(inColumn(T.NOT_FOUND)).not.toBeNull()
    expect(lostTexts()).toEqual([EDIT])
    expect(pendingItem()).not.toBeNull()
  })

  it.each(['G0', 'G1', 'G4'] as const)('届かなかった：「もう一度送る」が見える /R1/%s', async (g) => {
    const { x, post, list, read } = await sending(g)
    await release(() => post.go(offline))
    expect(failedItem()).not.toBeNull()
    expect(within(threadColumn()).queryByText(TEXT)).not.toBeNull()
    expect(lost()).toEqual([])
    if (g !== 'G4') {
      // 読み直せたあと、そのまま送れる。
      x.rejoin()
      await release(list, () => read())
      await later(300)
      await click(failedItem() as HTMLElement)
      expect(within(threadColumn()).queryAllByText(TEXT)).toHaveLength(1)
      expect(failedItem()).toBeNull()
      nothingLeft()
    }
  })
  it('聞き直しの間に届かなかったあと、メッセージが見つからないと分かった：枠へ移る /R1/G0', async () => {
    const { post, read } = await sending('G0')
    await release(() => post.go(offline))
    await release(() => read(messageGone))
    expect(inColumn(T.NOT_FOUND)).not.toBeNull()
    expect(lostTexts()).toEqual([TEXT])
    expect(failedItem()).toBeNull()
  })
  it.each(['G2', 'G3'] as const)('届かなかった：枠へ移る /R1/%s', async (g) => {
    const { post } = await sending(g)
    await release(() => post.go(offline))
    expect(lostTexts()).toEqual([TEXT])
    expect(failedItem()).toBeNull()
    expect(pendingItem()).toBeNull()
    expect(draft(2).pending).toBeNull()
  })

  const parentMissing: Answer = () =>
    json(404, { code: 'parent_not_found', message: '返信先のメッセージが見つかりません。送れませんでした。' })
  const parentDeleted: Answer = () =>
    json(409, { code: 'parent_deleted', message: '返信先のメッセージは削除されました。送れませんでした。' })
  it.each([
    ['ない', 'G0'], ['消えた', 'G0'],
    ['ない', 'G1'], ['消えた', 'G1'],
    ['ない', 'G2'], ['消えた', 'G2'],
    ['ない', 'G3'], ['消えた', 'G3'],
    ['ない', 'G4'], ['消えた', 'G4'],
  ] as const)('返信先が%s：枠へ移る。列の文は、分かったことに合わせる /R2/%s', async (kind, g) => {
    const { x, post, read } = await sending(g)
    if (g === 'G0' && kind === '消えた') {
      x.w.deleteExt(2)
    }
    if (g === 'G1' && kind === '消えた') {
      // 答えたのは、会話を読めたから（入り直していて、その間に親が消えていた）。
      x.rejoin()
      x.w.deleteExt(2)
    }
    await release(() => post.go(kind === 'ない' ? parentMissing : parentDeleted))
    if (g === 'G0' && kind === '消えた') {
      await release(() => read())
    }
    await later(300)
    expect(lostTexts()).toEqual([TEXT])
    expect(pendingItem()).toBeNull()
    if (g === 'G4') {
      expect(inColumn(CHANNEL_DELETED)).not.toBeNull()
    } else if (g === 'G0' || g === 'G1') {
      expect(inColumn(kind === 'ない' ? T.NOT_FOUND : T.PARENT_DELETED_DOT)).not.toBeNull()
    }
  })

  it.each(['G1', 'G4'] as const)('会話が見つからない・削除された：文と理由が読め、一覧の答えで外側の知らせに出る /R3/%s', async (g) => {
    const { post, list } = await sending(g)
    await release(() => post.go())
    expect(lost()).toEqual([])
    expect(readable()).toEqual([TEXT])
    expect(reasons()).toEqual([g === 'G1' ? 'この会話は見つかりません。送れませんでした。' : 'このチャンネルは削除されました。送れませんでした。'])
    await release(list)
    await later(300)
    expect(queryThreadColumn()).toBeNull()
    expect(readonlyTexts()).toContain(TEXT)
  })
  it('会話が見つからない：入力欄に戻り、読み直しが済んでも残る /R3/G0', async () => {
    const { post, read } = await sending('G0')
    await release(() => post.go(notFound))
    expect(threadBox().value).toBe(TEXT)
    await release(() => read())
    await later(300)
    expect(threadBox().value).toBe(TEXT)
    expect(lost()).toEqual([])
  })
  it.each(['G2', 'G3'] as const)('会話が見つからない：枠へ移り、一覧を読み直す /R3/%s', async (g) => {
    const { x, post } = await sending(g)
    x.mark()
    await release(() => post.go(notFound))
    expect(lostTexts()).toEqual([TEXT])
    expect(x.count(WS)).toBe(2) // 本流とスレッドの列が、1 回ずつ頼む
  })

  const refused: Answer = () => json(422, { code: 'validation', message: '入力を確かめてください', fields: { body: 'ほかの断り' } })
  it.each(['G0', 'G1', 'G4'] as const)('ほかの断り：文と理由が読め、読み直せた時は入力欄に出る /R4/%s', async (g) => {
    const { x, post, list, read } = await sending(g)
    await release(() => post.go(refused))
    expect(lost()).toEqual([])
    expect(g === 'G0' ? [threadBox().value] : readable()).toEqual([TEXT])
    expect(inColumn('ほかの断り')).not.toBeNull()
    if (g === 'G4') {
      return
    }
    x.rejoin()
    await release(list, () => read())
    await later(300)
    expect(threadBox().value).toBe(TEXT)
    expect(inColumn('ほかの断り')).not.toBeNull()
  })
  it.each(['G2', 'G3'] as const)('ほかの断り：枠へ移る /R4/%s', async (g) => {
    const { post } = await sending(g)
    await release(() => post.go(refused))
    expect(lostTexts()).toEqual([TEXT])
    expect(pendingItem()).toBeNull()
  })

  it.each(['G0', 'G1', 'G2', 'G3', 'G4'] as const)('送れていた：薄い文が消え、枠にも書きかけにも残らない /R5/%s', async (g) => {
    const { post } = await sending(g)
    const key = draft(2).pending?.clientKey
    await release(() => post.go(() => json(201, { message: { ...rep(2000, 2, { user: taroUser, body: TEXT }), client_key: key } })))
    await later(300)
    expect(pendingItem()).toBeNull()
    expect(failedItem()).toBeNull()
    nothingLeft()
  })

  it.each(['G0', 'G1', 'G3', 'G4'] as const)('「もう一度送る」の答えが「届いていて、もう消されていた」：文は戻さず、理由だけが出る（親が消えた列では、理由も出さない） /R8/%s', async (g) => {
    const { post } = await sending(g, true)
    await release(() => post.go(() => json(409, { code: 'message_deleted', message: 'このメッセージは削除されました。' })))
    expect(pendingItem()).toBeNull()
    expect(failedItem()).toBeNull()
    // 親が消えた列には、書く場所がもうないので出さない（docs/matrix-late-answers.md の O29）。
    expect(reasons()).toHaveLength(g === 'G3' ? 0 : 1)
    nothingLeft()
  })

  // ---- 送れなかったあとに、押す ----
  it.each(['G0', 'G1', 'G4'] as const)('「もう一度送る」を押して、会話が見つからない・削除された：文が読める。理由は、読めない列の間だけ出る /R6/%s', async (g) => {
    const { x, post } = await sending(g)
    await release(() => post.go(offline))
    if (g === 'G0') {
      x.s.access = 'left'
    }
    await click(failedItem() as HTMLElement)
    expect(failedItem()).toBeNull()
    expect(g === 'G0' ? [threadBox().value] : readable()).toEqual([TEXT])
    expect(lost()).toEqual([])
    // G0 では、一覧が「まだ入っている」と答えたので、「見つかりません」の理由は消える（L-140）。
    expect(reasons()).toHaveLength(g === 'G0' ? 0 : 1)
  })
  it.each(['G0', 'G1', 'G4'] as const)('「取り消す」を押した：文は消え、枠にも残らない /R7/%s', async (g) => {
    const { post } = await sending(g)
    await release(() => post.go(offline))
    await click(within(threadColumn()).getByRole('button', { name: '取り消す' }))
    expect(failedItem()).toBeNull()
    expect(readable()).toEqual([])
    expect(lost()).toEqual([])
    expect(draft(2).pending).toBeNull()
  })
})

const messageGone: Answer = () => json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })

describe('表 9 読めない列 × 残っている書きかけ（U1〜U4）', () => {
  const cannotRead = async (g: 'G1' | 'G4', write: () => Promise<void>, x = setup()) => {
    await start()
    await openThread()
    await write()
    if (g === 'G1') {
      x.leave()
    } else {
      x.w.removeChannel(7)
    }
    const list = x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    expect(inColumn(g === 'G1' ? CONV_GONE : CHANNEL_DELETED)).not.toBeNull()
    expect(replyInput()).toBeNull()
    return { x, list }
  }
  const boxes = () => within(threadColumn()).queryAllByRole<HTMLTextAreaElement>('textbox').map((t) => [t.getAttribute('aria-label'), t.value, t.readOnly])
  const files = () => threadColumn().querySelector('.leftover-files')?.textContent ?? null

  it.each(['G1', 'G4'] as const)('書いていた文：読むだけの形で出る /U1/%s', async (g) => {
    await cannotRead(g, () => type(threadBox(), TEXT))
    expect(boxes()).toEqual([['書いていた文', TEXT, true]])
    expect(files()).toBeNull()
    // 説明の文が、読み上げにも結び付いている。
    expect(within(threadColumn()).getByRole('textbox')).toHaveAccessibleDescription('まだ送っていない書きかけです。要るときは、コピーしてください。')
  })
  it.each(['G1', 'G4'] as const)('選んだ添付だけ：名前が出る /U2/%s', async (g) => {
    await cannotRead(g, () => attach())
    expect(boxes()).toEqual([])
    expect(files()).toBe(`添付していたファイル：${NAME}`)
  })
  it.each(['G1', 'G4'] as const)('アップロードの途中：名前が出る /U3/%s', async (g) => {
    await cannotRead(g, () => attach(false))
    expect(files()).toBe(`添付していたファイル：${NAME}`)
  })
  it.each(['G1', 'G4'] as const)('スレッドの中の編集：読むだけの形で出て、入り直すと編集の欄に戻る /U4/%s', async (g) => {
    const x = setup()
    x.w.msgs.push(rep(2100, 2, { user: taroUser, body: '直す前の返信' }))
    const { list } = await cannotRead(g, async () => {
      const row = within(threadColumn()).getByText('直す前の返信').closest('li') as HTMLElement
      await click(within(row).getByRole('button', { name: '編集' }))
      await type(threadColumn().querySelector('.msg-edit textarea') as HTMLElement, EDIT)
    }, x)
    expect(boxes()).toEqual([['編集中の文', EDIT, true]])
    if (g === 'G1') {
      x.rejoin()
      await release(list)
      await later(300)
      expect(editBoxes()).toEqual([EDIT])
    }
  })
})

describe('表 10 本流の列 × 残っている書きかけ', () => {
  const own = () => screen.getByText('本文2').closest('li') as HTMLElement
  const cannotRead = async (g: 'G1' | 'G4', write: (x: X) => Promise<void>) => {
    const x = setup()
    await start()
    await write(x)
    if (g === 'G1') {
      x.leave()
    } else {
      x.w.removeChannel(7)
    }
    const list = x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    expect(screen.queryByText(g === 'G1' ? CONV_GONE : CHANNEL_DELETED)).not.toBeNull()
    expect(mainBox()).toBeNull()
    return { x, list }
  }
  const box = (name: string) => screen.queryByRole<HTMLTextAreaElement>('textbox', { name })
  const back = async (g: 'G1' | 'G4', x: X, list: () => void) => {
    if (g === 'G4') {
      return false
    }
    x.rejoin()
    await release(list)
    await later(300)
    return true
  }

  it.each(['G1', 'G4'] as const)('書いていた文：読むだけの形で読め、入り直すと入力欄に戻る /M1/%s', async (g) => {
    const { x, list } = await cannotRead(g, () => type(mainBox() as HTMLElement, MAIN_TEXT))
    expect([box('書いていた文')?.value, box('書いていた文')?.readOnly]).toEqual([MAIN_TEXT, true])
    if (await back(g, x, list)) {
      expect(mainBox()?.value).toBe(MAIN_TEXT)
    }
  })
  it.each(['G1', 'G4'] as const)('選んだ添付だけ：名前が読める /M2/%s', async (g) => {
    await cannotRead(g, () => attach(true, document.body))
    expect(document.querySelector('.unsent-box .leftover-files')?.textContent).toBe(`添付していたファイル：${NAME}`)
  })
  it.each(['G1', 'G4'] as const)('編集中の文：読むだけの形で読め、入り直すと編集の欄に戻る /M3/%s', async (g) => {
    const { x, list } = await cannotRead(g, async () => {
      await click(within(own()).getByRole('button', { name: '編集' }))
      await type(document.querySelector('.msg-edit textarea') as HTMLElement, EDIT)
    })
    expect([box('編集中の文')?.value, box('編集中の文')?.readOnly]).toEqual([EDIT, true])
    if (await back(g, x, list)) {
      expect(editBoxes()).toEqual([EDIT])
    }
  })
  it.each(['G1', 'G4'] as const)('送っている途中：薄い文が見え、届かなければ「もう一度送る」が出る /M4/%s', async (g) => {
    let post: ReturnType<X['hold']> | null = null
    await cannotRead(g, async (x) => {
      await type(mainBox() as HTMLElement, MAIN_TEXT)
      post = x.hold(POST)
      fireEvent.keyDown(mainBox() as HTMLElement, { key: 'Enter' })
      await until(() => expect(post?.hit).toBe(true))
    })
    expect(screen.queryByLabelText('送信中のメッセージ')).not.toBeNull()
    await release(() => post?.go(offline))
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).not.toBeNull()
    expect(screen.queryAllByText(MAIN_TEXT)).toHaveLength(1)
  })
})

describe('境目・量', () => {
  it('聞き直しが 500：待ちをやめて「もう一度試す」を出す。次の一覧では聞かず、押すと戻る /W2/F7', async () => {
    const x = setup()
    let list = () => {}
    await mainCheck(x, () => {
      x.leave()
      list = x.slow(WS)
    })
    x.rejoin()
    x.failOnce(MAIN)
    await release(list)
    await later(300)
    const again = screen.getByRole('button', { name: 'もう一度試す' })
    expect(mainDraft().body).toBe(MAIN_TEXT)
    x.mark()
    push({ type: 'channels', workspace_id: 3 })
    await later(300)
    expect(x.count(WS)).toBe(1)
    expect(x.count(MAIN)).toBe(0)
    await click(again)
    await later(300)
    expect(mainBox()?.value).toBe(MAIN_TEXT)
  })

  it.each(['本流', 'スレッド'] as const)('読むだけの書きかけの欄にフォーカスがある時に、一覧を見て読み直した：見出しへ移る（%s） /S15', async (where) => {
    const x = setup()
    await start()
    if (where === 'スレッド') {
      await openThread()
      await type(threadBox(), TEXT)
    } else {
      await type(mainBox() as HTMLTextAreaElement, MAIN_TEXT)
    }
    x.leave()
    const list = x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '書いていた文' })
    act(() => field.focus())
    expect(document.activeElement).toBe(field)
    x.rejoin()
    await release(list)
    await later(300)
    expect(field.isConnected).toBe(false)
    expect(document.activeElement?.tagName).toMatch(/^H[1-3]$/)
  })

  it('ない番号のスレッドで、読み込み中に書いた：その場で枠へ移る /S1', async () => {
    const x = setup()
    const h = x.hold(replies(99))
    await start('/w/3/c/7?thread=99')
    await type(threadBox(), TEXT)
    x.mark()
    await release(() => h.go())
    expect(inColumn(T.NOT_FOUND)).not.toBeNull()
    expect(replyInput()).toBeNull()
    expect(lostTexts()).toEqual([TEXT])
    expect(x.count(WS)).toBe(0)
  })

  it('「見つかりません」にフォーカスがある時に読み直した：見出しへ移る /S2', async () => {
    const x = setup()
    let list = () => {}
    await mainCheck(x, () => {
      x.leave()
      list = x.slow(WS)
    })
    const alert = screen.getByText(CONV_GONE)
    act(() => alert.focus())
    expect(document.activeElement).toBe(alert)
    x.rejoin()
    await release(list)
    await later(300)
    expect(document.activeElement?.tagName).toMatch(/^H[1-6]$/)
  })

  it('閉じたスレッドを聞いている間に、そのスレッドを開いた：移さず、列が自分で見る /S3', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    await closeThread()
    await go(8)
    const check = x.hold(replies(2))
    await go(7)
    await until(() => expect(check.hit).toBe(true))
    await openThread()
    await release(() => check.go(messageGone))
    expect(lost()).toEqual([])
    expect(threadBox().value).toBe(TEXT)
  })

  it('編集の相手を聞いている間に、編集をやめた：遅れた答えで、枠も一覧の読み直しも起こさない /S4', async () => {
    const x = setup(many())
    await start()
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(screen.queryByText('本文2')).not.toBeNull())
    const row = () => screen.getByText('本文2').closest('li') as HTMLElement
    await click(within(row()).getByRole('button', { name: '編集' }))
    await type(row().querySelector('.msg-edit textarea') as HTMLElement, EDIT)
    await go(8)
    const h = x.hold(one(2))
    await go(7)
    await until(() => expect(h.hit).toBe(true))
    // 答えを待つ間に、自分で古い分を読むと行が出てきて、「キャンセル」を押せる。
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(editBoxes()).toEqual([EDIT]))
    await click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(editBoxes()).toEqual([])
    x.mark()
    await release(() => h.go(notFound))
    expect(lost()).toEqual([])
    expect(x.count(WS)).toBe(0)
  })

  it('聞いている間に、別の会話へ移った：書きかけは残り、何も出ない /S5', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    await closeThread()
    await go(8)
    const h = x.hold(replies(2))
    await go(7)
    await until(() => expect(h.hit).toBe(true))
    await go(8)
    x.mark()
    await release(() => h.go(messageGone))
    expect(lost()).toEqual([])
    expect(draft(2).body).toBe(TEXT)
    expect(x.count(WS)).toBe(0)
  })

  it('一覧はいつも「入っている」のに、読むと「見つかりません」が続く：次の一覧が読めるまで止まる /S6', async () => {
    const x = setup()
    const channels = x.w.channels
    await mainCheck(x, () => {
      x.leave()
      x.w.channels = channels
    })
    await later(60_000)
    expect(screen.queryByText(CONV_GONE)).not.toBeNull()
    expect(x.count(WS)).toBe(1)
    expect(x.count(MAIN)).toBe(1) // 最初の 1 回は、数え始める前
    // 新しい一覧が読めたら、また 1 回だけ。
    x.mark()
    lineBack()
    await later(60_000)
    expect(x.count(WS)).toBe(1)
    expect(x.count(MAIN)).toBe(1)
    x.s.access = 'in'
    lineBack()
    await later(300)
    expect(screen.queryByText(CONV_GONE)).toBeNull()
    expect(mainBox()?.value).toBe(MAIN_TEXT)
  })

  it('「見つかりません」のまま、読み込み直した：入っていれば、書きかけごと出る /S7', async () => {
    const x = setup()
    let list = () => {}
    await mainCheck(x, () => {
      x.leave()
      list = x.slow(WS)
    })
    expect(screen.queryByText(CONV_GONE)).not.toBeNull()
    x.rejoin()
    list()
    cleanup()
    await start()
    expect(mainBox()?.value).toBe(MAIN_TEXT)
    expect(screen.queryByText(CONV_GONE)).toBeNull()
  })

  it('スレッドの列と本流が、同時に見つからない：一覧の読み直しは列ごとに 1 回で、両方戻る /S8', async () => {
    const x = setup()
    await start()
    await type(mainBox() as HTMLTextAreaElement, MAIN_TEXT)
    await openThread()
    await type(threadBox(), TEXT)
    x.leave()
    const list = x.slow(WS)
    x.mark()
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    expect(screen.queryAllByText(CONV_GONE)).toHaveLength(2)
    expect(x.count(WS)).toBe(2) // 列ごとに 1 回ずつ
    x.rejoin()
    x.mark()
    await release(list)
    await later(300)
    expect(screen.queryAllByText(CONV_GONE)).toHaveLength(0)
    expect(mainBox()?.value).toBe(MAIN_TEXT)
    expect(threadBox().value).toBe(TEXT)
    expect(x.count(WS)).toBe(0)
  })

  it('入っていないパブリックのスレッドで、ない番号：「このメッセージは見つかりません。」 /S9', async () => {
    const x = setup()
    x.w.channels = x.w.channels.map((c) => (c.id === 7 ? { ...c, is_private: false, joined: false } : c))
    await start('/w/3/c/7?thread=99')
    x.mark()
    await later(300)
    expect(inColumn(T.NOT_FOUND)).not.toBeNull()
    expect(x.count(WS)).toBe(0)
  })

  it('閉じたスレッドで、親ごとに答えがちがう（500 と「見つからない」）：回り続けず、どれも残る /S13', async () => {
    const x = setup()
    await start()
    for (const n of [2, 3]) {
      await openThread(n)
      await type(threadBox(), `${TEXT}${n}`)
      await closeThread()
    }
    await go(8)
    x.mark()
    const real = x.s.fails
    // 親 2 は、いつも 500。親 3 は、いつも「会話が見つからない」（一覧は「入っている」のまま）。
    for (let i = 0; i < 40; i += 1) {
      real.push({ re: replies(2), answer: () => json(500, { code: 'internal', message: 'サーバーの中で失敗しました' }) })
      real.push({ re: replies(3), answer: notFound })
    }
    await go(7)
    await later(60_000)
    expect(x.count(WS)).toBe(1)
    // 2・4・8・16・30 秒の間隔のまま（最初の 1 回・一覧のあとの 1 回・そのあとの 5 回）。
    expect(x.count(replies(2))).toBe(7)
    // 断られた親は、500 の聞き直しに混ぜない（最初の 1 回と、一覧を見たあとの 1 回だけ）。
    expect(x.count(replies(3))).toBe(2)
    expect(lost()).toEqual([])
    expect([draft(2).body, draft(3).body]).toEqual([`${TEXT}2`, `${TEXT}3`])
    // 新しい一覧が出たら、断られた親も 1 回聞く。読めるようになっていれば、終わり。
    real.length = 0
    x.mark()
    lineBack()
    await later(5_000)
    expect(x.count(replies(3))).toBe(1)
    await later(60_000)
    expect(x.count(replies(3))).toBe(1)
  })

  it('閉じたスレッドの確かめに、「見つからない」と 500 が交互に返る：一覧を何度も頼まず、次の一覧まで止まる /S14', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    await closeThread()
    await go(8)
    x.mark()
    for (let i = 0; i < 60; i += 1) {
      x.s.fails.push({ re: replies(2), answer: i % 2 === 0 ? notFound : () => json(500, { code: 'internal', message: 'サーバーの中で失敗しました' }) })
    }
    await go(7)
    await later(60_000)
    // 断られた → 一覧 → 500 → 2 秒後にまた断られた、で止まる。
    expect(x.count(WS)).toBe(1)
    expect(x.count(replies(2))).toBe(3)
    expect(lost()).toEqual([])
    expect(draft(2).body).toBe(TEXT)
    x.s.fails.length = 0
    x.mark()
    lineBack()
    await later(60_000)
    expect(x.count(replies(2))).toBe(1)
  })
})
