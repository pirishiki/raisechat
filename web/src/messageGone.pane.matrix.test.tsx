import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { push } from './test/editWorld.tsx'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { readMessageDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { previewNames } from './test/attachWorld.tsx'
import { until } from './test/heldClock.ts'
import { json } from './test/helpers.tsx'
import { passTime, pressClick, pressDown, pressUp, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import { T, noticeOf, queryThreadColumn, rep, taroUser, threadColumn, trange } from './test/threadWorld.tsx'
import { CHANNEL_DELETED, CONV_GONE, EDIT, MAIN, NAME, POST, attach, TEXT, WS, click, closeThread, comeBack, down, draft, editBoxes, editCheck, general, go, inColumn, installGoneHooks, later, leftNotice, lineBack, lost, lostTexts, mainDraft, many, notFound, notLoaded, one, lineDown, offline, openThread, readonlyTexts, release, replies, replyButton, replyInput, secret, setup, start, threadBox, type, type Answer, type X } from './test/goneWorld.ts'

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
  const parentMissing: Answer = () =>
    json(404, { code: 'parent_not_found', message: '返信先のメッセージが見つかりません。送れませんでした。' })
  const parentDeleted: Answer = () =>
    json(409, { code: 'parent_deleted', message: '返信先のメッセージは削除されました。送れませんでした。' })
  const pendingItem = () => within(threadColumn()).queryByLabelText('送信中のメッセージ')
  const failedItem = () => within(threadColumn()).queryByRole('button', { name: 'もう一度送る' })
  // 入力欄のない列で、読める形で出ている文。
  const readable = () => within(threadColumn()).queryAllByRole<HTMLTextAreaElement>('textbox', { name: '書いていた文' }).map((t) => t.value)
  // 断られた・届かなかった、薄いメッセージの本文とボタン（L-204）。
  const thin = () => within(threadColumn()).queryByRole('listitem', { name: '送れなかったメッセージ' })
  const thinButtons = () => [...(thin()?.querySelectorAll('.msg-failed button') ?? [])].map((b) => b.textContent)
  const expectThin = (...buttons: string[]) => {
    expect(within(thin() as HTMLElement).queryAllByText(TEXT)).toHaveLength(1)
    expect(thinButtons()).toEqual(buttons)
  }

  // 送れなかった理由（赤い文。いつも出る「送れませんでした」は除く）。
  const reasons = () => [...threadColumn().querySelectorAll('.field-error')].map((e) => e.textContent).filter((t) => t !== '送れませんでした')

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

  const change = async (x: X, g: 'G2' | 'G3') => {
    if (g === 'G2') {
      x.vanish(2)
      lineDown()
      lineBack()
    } else {
      x.w.deleteExt(2)
      x.w.lastChange += 1
      push(noticeOf(x.w))
    }
    await later(300)
    expect(inColumn(g === 'G2' ? T.NOT_FOUND : T.PARENT_DELETED_DOT)).not.toBeNull()
  }
  it.each(['G2', 'G3'] as const)('先に届かず「もう一度送る」が出ていて、そのあと列が替わった：その時に枠へ移る /R1/%s', async (g) => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    x.failOnce(POST, offline)
    fireEvent.keyDown(threadBox(), { key: 'Enter' })
    await until(() => expect(failedItem()).not.toBeNull())
    await change(x, g)
    expect(lostTexts()).toEqual([TEXT])
    expect(failedItem()).toBeNull()
    expect(draft(2).pending).toBeNull()
  })
  it.each(['G2', 'G3'] as const)('「もう一度送る」の返事を待つ間に列が替わり、また届かなかった：枠へ移る /R1/%s', async (g) => {
    const { post } = await sending(g, true)
    await release(() => post.go(offline))
    expect(lostTexts()).toEqual([TEXT])
    expect(failedItem()).toBeNull()
    expect(pendingItem()).toBeNull()
    expect(draft(2).pending).toBeNull()
  })

  // 読みの答えと送信の断りが、画面を描き直す間もなく、続けて届く。一覧の答えは、まだ来ない。
  const together = async (read: Answer, sent: Answer, order: '読みが先' | '送信が先', change: (x: X) => void) => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    const post = x.hold(POST)
    fireEvent.keyDown(threadBox(), { key: 'Enter' })
    await until(() => expect(post.hit).toBe(true))
    const h = x.hold(replies(2))
    x.slow(WS)
    lineDown()
    lineBack()
    await later(300)
    expect(h.hit).toBe(true)
    change(x)
    const both = [() => h.go(read), () => post.go(sent)]
    await act(async () => {
      for (const go_ of order === '読みが先' ? both : both.reverse()) {
        go_()
        for (let i = 0; i < 40; i += 1) await Promise.resolve()
      }
    })
    await later(300)
    expect(lostTexts()).toEqual([TEXT])
    expect(pendingItem()).toBeNull()
    return x
  }
  it.each(['読みが先', '送信が先'] as const)('「会話が見つからない」と「返信先は消えた」が続けて届いた（%s）：一覧を待たずに読み直して「削除されました」 /R2/G1', async (order) => {
    await together(notFound, parentDeleted, order, (x) => x.w.deleteExt(2))
    expect(inColumn(T.PARENT_DELETED_DOT)).not.toBeNull()
    expect(inColumn(CONV_GONE)).toBeNull()
  })
  it.each(['読みが先', '送信が先'] as const)('「チャンネルが削除された」と「返信先がない」が続けて届いた（%s）：「削除されました」のまま /R2/G4', async (order) => {
    const deleted: Answer = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
    await together(deleted, parentMissing, order, () => {})
    expect(inColumn(CHANNEL_DELETED)).not.toBeNull()
    expect(inColumn(T.NOT_FOUND)).toBeNull()
  })
  it('「返信先がない」と断られたあとに、前の読みの「会話が見つからない」が届いた：その文に替わり、一覧を頼む。文は枠に 1 つのまま', async () => {
    const x = setup()
    const h = x.hold(replies(99))
    await start('/w/3/c/7?thread=99')
    await type(threadBox(), TEXT)
    x.failOnce(POST, parentMissing)
    fireEvent.keyDown(threadBox(), { key: 'Enter' })
    await until(() => expect(inColumn(T.NOT_FOUND)).not.toBeNull())
    x.slow(WS)
    x.mark()
    await release(() => h.go(notFound))
    expect(inColumn(CONV_GONE)).not.toBeNull()
    expect(x.count(WS)).toBe(1)
    expect(lostTexts()).toEqual([TEXT])
  })

  // 「メッセージがない」の答えと送信の結果が、画面を描き直す間もなく、続けて届く。どちらが先でも同じ。
  it.each([
    ['届かなかった', 'R1', '読みが先', offline],
    ['届かなかった', 'R1', '送信が先', offline],
    ['ほかの断り', 'R4', '読みが先', () => json(422, { code: 'validation', message: '入力を確かめてください', fields: { body: 'ほかの断り' } })],
    ['ほかの断り', 'R4', '送信が先', () => json(422, { code: 'validation', message: '入力を確かめてください', fields: { body: 'ほかの断り' } })],
  ] as [string, string, string, Answer][])('%s（%s）：「メッセージがない」と続けて届いた（%s）でも、枠へ移る', async (_name, _r, order, answer) => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    const post = x.hold(POST)
    fireEvent.keyDown(threadBox(), { key: 'Enter' })
    await until(() => expect(post.hit).toBe(true))
    x.vanish(2)
    const read = x.hold(replies(2))
    lineDown()
    lineBack()
    await later(300)
    expect(read.hit).toBe(true)
    const tick = async () => {
      for (let i = 0; i < 40; i += 1) await Promise.resolve()
    }
    const both = [() => read.go(messageGone), () => post.go(answer)]
    await act(async () => {
      for (const one of order === '読みが先' ? both : both.reverse()) {
        one()
        await tick()
      }
    })
    await later(300)
    expect(inColumn(T.NOT_FOUND)).not.toBeNull()
    expect(lostTexts()).toEqual([TEXT])
    expect(failedItem()).toBeNull()
    expect(pendingItem()).toBeNull()
    expect(draft(2).body).toBe('')
  })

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
    expect(readable()).toEqual([])
    expectThin(...(g === 'G1' ? ['もう一度送る', '本文をコピー', '取り消す'] : ['本文をコピー', '取り消す']))
    expect(reasons()).toEqual([g === 'G1' ? 'この会話は見つかりません。送れませんでした。' : 'このチャンネルは削除されました。送れませんでした。'])
    await release(list)
    await later(300)
    expect(queryThreadColumn()).toBeNull()
    expect(readonlyTexts()).toContain(TEXT)
  })
  it('会話が見つからない：薄いメッセージに残り、読み直しが済んでも残る /R3/G0', async () => {
    const { post, read } = await sending('G0')
    await release(() => post.go(notFound))
    expectThin('もう一度送る', '入力欄に戻す', '取り消す')
    await release(() => read())
    await later(300)
    expectThin('もう一度送る', '入力欄に戻す', '取り消す')
    expect(threadBox().value).toBe('')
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
  it.each(['G0', 'G1', 'G4'] as const)('ほかの断り：文と理由が読め、読み直せた時は入力欄に戻せる /R4/%s', async (g) => {
    const { x, post, list, read } = await sending(g)
    await release(() => post.go(refused))
    expect(lost()).toEqual([])
    expectThin(g === 'G0' ? '入力欄に戻す' : '本文をコピー', '取り消す')
    expect(inColumn('ほかの断り')).not.toBeNull()
    if (g === 'G4') {
      return
    }
    x.rejoin()
    await release(list, () => read())
    await later(300)
    await click(within(threadColumn()).getByRole('button', { name: '入力欄に戻す' }))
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

  it.each(['G0', 'G1', 'G3', 'G4'] as const)('「もう一度送る」の答えが「届いていて、もう消されていた」：文は戻さず、理由だけが出る（親が消えた列でも。L-204 の K16） /R8/%s', async (g) => {
    const { post } = await sending(g, true)
    await release(() => post.go(() => json(409, { code: 'message_deleted', message: 'このメッセージは削除されました。' })))
    expect(pendingItem()).toBeNull()
    expect(failedItem()).toBeNull()
    expect(reasons()).toHaveLength(1)
    nothingLeft()
  })

  // ---- 送れなかったあとに、押す ----
  it.each(['G0', 'G1', 'G4'] as const)('「もう一度送る」を押して、会話が見つからない・削除された：断られた文として残る。理由は、読めない列の間だけ出る /R6/%s', async (g) => {
    const { x, post } = await sending(g)
    await release(() => post.go(offline))
    if (g === 'G0') {
      x.s.access = 'left'
    }
    await click(failedItem() as HTMLElement)
    expectThin(...(g === 'G4' ? [] : ['もう一度送る']), g === 'G0' ? '入力欄に戻す' : '本文をコピー', '取り消す')
    expect(readable()).toEqual([])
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
    nothingLeft()
    if (g === 'G0') {
      expect(threadBox().value).toBe('')
    }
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

describe('読めない列 × 編集の欄の添付・途中で切れた添付（表 9・10 の U・M と同じ決まり。K9）', () => {
  const block = async (x: X, g: 'G1' | 'G4') => {
    if (g === 'G1') {
      x.leave()
    } else {
      x.w.removeChannel(7)
    }
    const list = x.slow(WS)
    // つなぎ直しで読み直す（読み込み直したあとでも、必ず聞く）。
    lineDown()
    lineBack()
    await later(300)
    expect(screen.queryAllByText(g === 'G1' ? CONV_GONE : CHANNEL_DELETED).length).toBeGreaterThan(0)
    return list
  }
  it.each([
    ['スレッド', 'G1'], ['スレッド', 'G4'], ['本流', 'G1'], ['本流', 'G4'],
  ] as const)('編集の欄に足した添付：名前が読め、入り直すと編集の欄に戻る（%s・%s）', async (where, g) => {
    const x = setup()
    x.w.msgs.push(rep(2100, 2, { user: taroUser, body: '直す前の返信' }))
    await start()
    if (where === 'スレッド') {
      await openThread()
    }
    const column = () => (where === 'スレッド' ? threadColumn() : document.body)
    const row = within(column()).getByText(where === 'スレッド' ? '直す前の返信' : '本文2').closest('li') as HTMLElement
    await click(within(row).getByRole('button', { name: '編集' }))
    await attach(true, row)
    const list = await block(x, g)
    expect(column().querySelector('.unsent-box .leftover-files')?.textContent).toBe(`添付していたファイル：${NAME}`)
    if (g === 'G1') {
      x.rejoin()
      await release(list)
      await later(300)
      expect(document.querySelector('.unsent-box')).toBeNull()
      expect(previewNames(column().querySelector('.msg-edit') as HTMLElement)).toEqual([NAME])
    }
  })
  it.each(['G1', 'G4'] as const)('アップロードの途中で読み込み直し、名前だけが残った添付：名前が読める（%s）', async (g) => {
    const x = setup()
    await start()
    await openThread()
    await attach(false)
    cleanup()
    resetAttachmentUploadsForTest()
    await start()
    await openThread()
    expect(threadColumn().textContent).toContain(`アップロードの途中だったファイルがあります：${NAME}`)
    await block(x, g)
    expect(threadColumn().querySelector('.unsent-box .leftover-files')?.textContent).toBe(`添付していたファイル：${NAME}`)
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
    // 理由の文は、スクロールする枠の外（低い画面で書きかけが長くても、隠れない・ボタンに重ならない）。
    const note = screen.getByText(g === 'G1' ? CONV_GONE : CHANNEL_DELETED)
    expect(note.closest('.ws-messages')).toBeNull()
    expect(note.nextElementSibling?.className).toBe('ws-messages')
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
  it.each(['G1', 'G4'] as const)('編集の相手を読み込めず、枠に文が出ている時に列が替わった：文は 2 つ並ばない /M3/%s', async (g) => {
    const x = setup(many())
    await editCheck(x, () => {}, down)
    expect(notLoaded()).not.toBeNull()
    expect(readonlyTexts()).toBe(EDIT)
    if (g === 'G1') {
      x.leave()
    } else {
      x.w.removeChannel(7)
    }
    x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    expect(screen.queryByText(g === 'G1' ? CONV_GONE : CHANNEL_DELETED)).not.toBeNull()
    expect(notLoaded()).not.toBeNull()
    expect(readonlyTexts()).toBe(EDIT)
    expect(mainDraft().edit?.body).toBe(EDIT)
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
  it.each([
    ['会話が見つからない・削除された', 'G1', undefined, 'この会話は見つかりません。送れませんでした。'],
    ['会話が見つからない・削除された', 'G4', undefined, 'このチャンネルは削除されました。送れませんでした。'],
    ['ほかの断り', 'G1', (() => json(422, { code: 'validation', message: '入力を確かめてください', fields: { body: 'ほかの断り' } })) as Answer, 'ほかの断り'],
    ['ほかの断り', 'G4', (() => json(422, { code: 'validation', message: '入力を確かめてください', fields: { body: 'ほかの断り' } })) as Answer, 'ほかの断り'],
  ] as const)('送っている途中に列が替わり、断られた（%s）：文と理由が読める /M4/%s', async (_name, g, answer, reason) => {
    let post: ReturnType<X['hold']> | null = null
    await cannotRead(g, async (x) => {
      await type(mainBox() as HTMLElement, MAIN_TEXT)
      post = x.hold(POST)
      fireEvent.keyDown(mainBox() as HTMLElement, { key: 'Enter' })
      await until(() => expect(post?.hit).toBe(true))
    })
    await release(() => post?.go(answer))
    expect(screen.queryByLabelText('送信中のメッセージ')).toBeNull()
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    expect(within(thin).getByText(MAIN_TEXT)).toBeInTheDocument()
    expect(within(thin).getByRole('button', { name: '本文をコピー' })).toBeInTheDocument()
    expect([...document.querySelectorAll('.field-error')].map((e) => e.textContent)).toEqual(['送れませんでした', reason])
    expect(mainDraft().body).toBe('')
    expect(mainDraft().pending?.body).toBe(MAIN_TEXT)
  })
})

describe('「もう一度試す」の画面 × 編集中の書きかけ（段 6。Q-841）', () => {
  // 編集の欄を開いて書き（添付も足し）、読み直しを失敗させる。失敗は、会話が見つからない → 入り直して聞き直し、の順で起こす。
  const failed = async (where: '本流' | 'スレッド', write: (row: HTMLElement, x: X) => Promise<void>) => {
    const x = setup()
    x.w.msgs.push(rep(2100, 2, { user: taroUser, body: '直す前の返信' }))
    await start()
    if (where === 'スレッド') {
      await openThread()
    }
    const column = () => (where === 'スレッド' ? threadColumn() : (document.querySelector('.ws-main') as HTMLElement))
    const row = within(column()).getByText(where === 'スレッド' ? '直す前の返信' : '本文2').closest('li') as HTMLElement
    await click(within(row).getByRole('button', { name: '編集' }))
    await write(row, x)
    x.leave()
    const list = x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    x.rejoin()
    x.failOnce(where === 'スレッド' ? replies(2) : MAIN)
    await release(list)
    await later(100)
    return { x, column, retry: () => within(column()).getByRole('button', { name: 'もう一度試す' }) }
  }
  const typeEdit = (row: HTMLElement) => type(row.querySelector('.msg-edit textarea') as HTMLElement, EDIT)
  const mainOrThreadError = (where: '本流' | 'スレッド') => (where === 'スレッド' ? draft(2) : mainDraft()).edit?.error
  const readonly = (column: HTMLElement) => within(column).queryByRole<HTMLTextAreaElement>('textbox', { name: '編集中の文' })

  it.each(['本流', 'スレッド'] as const)('編集中の文：読むだけの形で読め、押して読めたら編集の欄に戻る（%s）', async (where) => {
    const { column, retry } = await failed(where, typeEdit)
    expect([readonly(column())?.value, readonly(column())?.readOnly]).toEqual([EDIT, true])
    // 「もう一度試す」は枠の外（上。L-244）。編集中の文は枠の中で、上の端から見せる（見え方は本物のブラウザーで測った）。
    expect(retry().closest('.ws-messages')).toBeNull()
    expect(readonly(column())?.closest('.ws-messages')?.classList.contains('from-top')).toBe(true)
    expect(retry().compareDocumentPosition(readonly(column()) as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await click(retry())
    await later(300)
    expect(column().querySelector('.unsent-box')).toBeNull()
    expect(column().querySelector('.ws-messages.from-top')).toBeNull()
    expect(editBoxes()).toEqual([EDIT])
  })
  it.each(['本流', 'スレッド'] as const)('編集の欄に足した添付：名前が読め、押して読めたら編集の欄に戻る（%s）', async (where) => {
    const { column, retry } = await failed(where, (row) => attach(true, row))
    expect(column().querySelector('.unsent-box .leftover-files')?.textContent).toBe(`添付していたファイル：${NAME}`)
    await click(retry())
    await later(300)
    expect(column().querySelector('.unsent-box')).toBeNull()
    expect(previewNames(column().querySelector('.msg-edit') as HTMLElement)).toEqual([NAME])
  })
  it('入力欄の文は、入力欄に出たまま。読むだけの欄には重ねない', async () => {
    const { column } = await failed('スレッド', async (row) => {
      await type(threadBox(), TEXT)
      await typeEdit(row)
    })
    expect(threadBox().value).toBe(TEXT)
    expect([...column().querySelectorAll<HTMLTextAreaElement>('.unsent-box textarea')].map((t) => t.value)).toEqual([EDIT])
  })
  it('編集していない時は、何も出ない', async () => {
    const { column } = await failed('本流', async (row) => {
      await click(within(row).getByRole('button', { name: 'キャンセル' }))
    })
    expect(column().querySelector('.unsent-box')).toBeNull()
  })
  it.each(['本流', 'スレッド'] as const)('編集の相手を読み込めなかった枠が出ている時：文は 2 つ並ばない（%s）', async (where) => {
    const x = setup(many())
    if (where === '本流') {
      await editCheck(x, () => {}, down)
    } else {
      // 古い返信を直しかけて、スレッドを閉じて開き直す（新しい 50 件に入っていないので、サーバーに聞く）。
      for (let i = 1; i <= 60; i += 1) {
        x.w.msgs.push(rep(3000 + i, 60, { user: taroUser, body: `返信${i}番` }))
      }
      await start()
      await openThread(60)
      await click(within(threadColumn()).getByRole('button', { name: T.OLDER }))
      await later(300)
      const row = within(threadColumn()).getByText('返信2番').closest('li') as HTMLElement
      await click(within(row).getByRole('button', { name: '編集' }))
      await typeEdit(row)
      await closeThread()
      x.failOnce(one(3002))
      await openThread(60)
      await later(100)
    }
    expect(notLoaded()).not.toBeNull()
    x.leave()
    const list = x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    x.rejoin()
    x.failOnce(where === '本流' ? MAIN : replies(60))
    await release(list)
    await later(100)
    expect(screen.queryAllByRole('button', { name: 'もう一度試す' })).toHaveLength(2) // 知らせの枠と、読めなかった列
    expect(readonlyTexts()).toBe(EDIT)
  })
  it.each(['本流', 'スレッド'] as const)('読むだけの欄にフォーカスがある時に、つなぎ直しで読めた：入力欄へ移る（%s）', async (where) => {
    const { column } = await failed(where, typeEdit)
    const box = readonly(column()) as HTMLElement
    act(() => box.focus())
    expect(document.activeElement).toBe(box)
    lineDown()
    lineBack()
    await later(300)
    expect(editBoxes()).toEqual([EDIT])
    expect(document.activeElement).toBe(where === 'スレッド' ? threadBox() : mainBox())
  })
  it.each(['本流', 'スレッド'] as const)('送れなかった文も出ている時に、読むだけの欄にフォーカスがあるまま読めた：「もう一度試す」と同じく入力欄へ移る（%s）', async (where) => {
    const { x, column } = await failed(where, async (row, w) => {
      await typeEdit(row)
      const input = where === 'スレッド' ? threadBox() : (mainBox() as HTMLElement)
      await type(input, TEXT)
      w.failOnce(POST, offline)
      fireEvent.keyDown(input, { key: 'Enter' })
      await later(100)
    })
    expect(within(column()).queryByRole('button', { name: 'もう一度送る' })).not.toBeNull()
    act(() => (readonly(column()) as HTMLElement).focus())
    const read = x.hold(where === 'スレッド' ? replies(2) : MAIN)
    lineDown()
    lineBack()
    await later(300)
    expect(read.hit).toBe(true)
    expect(document.activeElement).toBe(where === 'スレッド' ? threadBox() : mainBox())
    await release(() => read.go())
    await later(300)
    expect(editBoxes()).toEqual([EDIT])
    expect(document.activeElement).toBe(where === 'スレッド' ? threadBox() : mainBox())
  })
  it.each(['本流', 'スレッド'] as const)('この画面で送って、届かなかった：送った文は書きかけの下に出て、枠は下の端から見せる（%s）', async (where) => {
    const { x, column } = await failed(where, typeEdit)
    const input = where === 'スレッド' ? threadBox() : (mainBox() as HTMLElement)
    await type(input, TEXT)
    const post = x.hold(POST)
    fireEvent.keyDown(input, { key: 'Enter' })
    await until(() => expect(post.hit).toBe(true))
    // 押した時に、一番下（送っている文）が見える向きへ戻る（F-11「送っている間」）。
    expect(column().querySelector('.ws-messages.from-top')).toBeNull()
    await release(() => post.go(offline))
    expect(column().querySelector('.ws-messages.from-top')).toBeNull()
    const again = within(column()).getByRole('button', { name: 'もう一度送る' })
    expect((readonly(column()) as HTMLElement).compareDocumentPosition(again) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it.each([
    ['本流', '500'], ['スレッド', '500'], ['本流', '会話が見つからない'], ['スレッド', '会話が見つからない'],
  ] as const)('編集の保存を送っている途中に読めなくなり、保存が断られた：文と理由が読める（%s・%s）', async (where, how) => {
    const x = setup()
    x.w.msgs.push(rep(2100, 2, { user: taroUser, body: '直す前の返信' }))
    await start()
    if (where === 'スレッド') {
      await openThread()
    }
    const column = () => (where === 'スレッド' ? threadColumn() : (document.querySelector('.ws-main') as HTMLElement))
    const row = within(column()).getByText(where === 'スレッド' ? '直す前の返信' : '本文2').closest('li') as HTMLElement
    await click(within(row).getByRole('button', { name: '編集' }))
    await typeEdit(row)
    const save = x.hold(/^(?!GET ).*\/messages\/(2|2100)(\/|$)/)
    await click(within(row).getByRole('button', { name: '保存' }))
    await until(() => expect(save.hit).toBe(true))
    x.leave()
    const list = x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    if (how === '500') {
      x.rejoin()
      x.failOnce(where === 'スレッド' ? replies(2) : MAIN)
      await release(list)
      await later(100)
    }
    expect(column().querySelector('.field-error')).toBeNull()
    await release(() => save.go(down))
    expect(readonly(column())?.value).toBe(EDIT)
    expect([...column().querySelectorAll('.field-error')].map((e) => e.textContent)).toEqual([mainOrThreadError(where)])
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

  it.each(['W1', 'W3'] as const)('一覧を待っている間に、列を開いた時の読みが 500：待ちをやめて「もう一度試す」に任せる /%s/F7', async (s) => {
    const x = setup()
    let list = () => {}
    await mainCheck(x, () => {
      x.leave()
      list = x.slow(WS)
    })
    if (s === 'W3') {
      // 一覧は「入っている」のに、聞き直しも断られた。次の一覧は、まだ来ない。
      x.w.channels = [general, secret]
      await release(list)
      await later(300)
      expect(screen.queryByText(CONV_GONE)).not.toBeNull()
      list = x.slow(WS)
    }
    // ほかの会話へ行って戻る（新しく開いた時の読み）。それが 500。
    await go(8)
    x.rejoin()
    x.failOnce(MAIN)
    await go(7)
    await later(300)
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).not.toBeNull()
    x.mark()
    await release(list)
    push({ type: 'channels', workspace_id: 3 })
    await later(300)
    expect(x.count(WS)).toBeGreaterThan(0)
    expect(x.count(MAIN)).toBe(0) // 新しい一覧が出ても、自分からは聞かない
    await click(screen.getByRole('button', { name: 'もう一度試す' }))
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
    expect((where === 'スレッド' ? threadBox() : mainBox())?.value).toBe(where === 'スレッド' ? TEXT : MAIN_TEXT)
  })
  it('読むだけの書きかけの欄にフォーカスがある時に読み直したが、また断られた：見出しへ移り、文は同じ欄に出る /S15', async () => {
    const x = setup()
    await start()
    await type(mainBox() as HTMLTextAreaElement, MAIN_TEXT)
    x.leave()
    x.w.channels = [general, secret] // 一覧は「入っている」のまま
    const list = x.slow(WS)
    x.w.lastChange += 1
    push(noticeOf(x.w))
    await later(300)
    act(() => screen.getByRole('textbox', { name: '書いていた文' }).focus())
    x.mark()
    await release(list)
    await later(300)
    expect(x.count(MAIN)).toBe(1)
    expect(screen.queryByText(CONV_GONE)).not.toBeNull()
    expect(document.activeElement?.tagName).toMatch(/^H[1-3]$/)
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '書いていた文' }).value).toBe(MAIN_TEXT)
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

  it.each([
    ['会話が見つからない', notFound],
    ['メッセージが見つからない', () => messageGone()],
  ] as [string, Answer][])('編集の相手を聞いている間に、編集をやめた：遅れた答え（%s）で、枠も一覧の読み直しも起こさない /S4', async (_name, late) => {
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
    await release(() => h.go(late))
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

  it.each([
    ['本流の列', '会話が見つからない', notFound],
    ['スレッドの列', '会話が見つからない', notFound],
    ['スレッドの列', 'メッセージが見つからない', () => messageGone()],
    ['編集の相手探し', '会話が見つからない', notFound],
    ['編集の相手探し', 'メッセージが見つからない', () => messageGone()],
  ] as [string, string, Answer][])('%sを読んでいる間に、別の会話へ移った：遅れた答え（%s）で、何も起こさない /S5', async (where, _name, late) => {
    const x = setup(where === '編集の相手探し' ? many() : trange(1, 5))
    await start()
    let h: ReturnType<X['hold']>
    if (where === '本流の列') {
      await type(mainBox() as HTMLTextAreaElement, MAIN_TEXT)
      await go(8)
      h = x.hold(MAIN)
      await go(7)
    } else if (where === 'スレッドの列') {
      await openThread()
      await type(threadBox(), TEXT)
      await closeThread()
      h = x.hold(replies(2))
      await click(replyButton(2))
    } else {
      await click(screen.getByRole('button', { name: T.OLDER }))
      await until(() => expect(screen.queryByText('本文2')).not.toBeNull())
      const row = screen.getByText('本文2').closest('li') as HTMLElement
      await click(within(row).getByRole('button', { name: '編集' }))
      await type(row.querySelector('.msg-edit textarea') as HTMLElement, EDIT)
      await go(8)
      h = x.hold(one(2))
      await go(7)
    }
    await until(() => expect(h.hit).toBe(true))
    await go(8)
    x.mark()
    await release(() => h.go(late))
    await later(300)
    expect(lost()).toEqual([])
    expect(x.count(WS)).toBe(0)
    expect(where === '本流の列' ? mainDraft().body : where === 'スレッドの列' ? draft(2).body : mainDraft().edit?.body).toBe(
      where === '本流の列' ? MAIN_TEXT : where === 'スレッドの列' ? TEXT : EDIT,
    )
  })

  it('DM のスレッドで、相手がワークスペースをやめたあとに確かめた：書きかけは残る /S10', async () => {
    const dm = { partnerActive: true }
    const x = setup(trange(1, 5), dm)
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    dm.partnerActive = false
    push({ type: 'channels', workspace_id: 3 })
    await later(300)
    expect(screen.queryAllByText(/この人はワークスペースにいません/).length).toBeGreaterThan(0)
    x.mark()
    await closeThread()
    await later(300)
    expect(x.count(replies(2))).toBe(1)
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

  it('閉じたスレッドで、断られた親が残る間に、ほかの親が読めた：待ちは変わらず、次の一覧で断られた親を 1 回聞く /W3/F5', async () => {
    const x = setup()
    await start()
    for (const n of [2, 3]) {
      await openThread(n)
      await type(threadBox(), `${TEXT}${n}`)
      await closeThread()
    }
    await go(8)
    x.mark()
    // 親 3 は、最初と、一覧のあとの 2 回とも 500（そのあとは読める）。親 2 は、いつも「会話が見つからない」。
    for (let i = 0; i < 20; i += 1) {
      x.s.fails.push({ re: replies(2), answer: notFound })
    }
    x.failOnce(replies(3))
    x.failOnce(replies(3))
    await go(7)
    await later(60_000)
    expect(x.count(replies(3))).toBe(3)
    expect(x.count(replies(2))).toBe(2)
    expect(x.count(WS)).toBe(1)
    // 次の一覧：親 2 を 1 回だけ聞く。また断られても、一覧は頼まない。
    x.mark()
    push({ type: 'channels', workspace_id: 3 })
    await later(60_000)
    expect(x.count(replies(2))).toBe(1)
    expect(x.count(replies(3))).toBe(0)
    expect(x.count(WS)).toBe(1)
    // 読めるようになって、断られた親がなくなったら、待ちは終わり。
    x.s.fails.length = 0
    push({ type: 'channels', workspace_id: 3 })
    await later(300)
    x.mark()
    push({ type: 'channels', workspace_id: 3 })
    await later(60_000)
    expect(x.count(replies(2))).toBe(0)
    expect([draft(2).body, draft(3).body]).toEqual([`${TEXT}2`, `${TEXT}3`])
  })
  it('断られた親を次の一覧まで待っている間に、そのスレッドを開いて閉じた：新しい確かめなので、すぐ聞く（段 6）', async () => {
    const x = setup()
    await start()
    await openThread()
    await type(threadBox(), TEXT)
    await closeThread()
    await go(8)
    x.failOnce(replies(2), notFound)
    const list = x.slow(WS)
    await go(7)
    await later(300)
    await openThread()
    x.mark()
    await closeThread()
    await later(300)
    expect(x.count(replies(2))).toBe(1)
    await release(list)
    await later(300)
    expect(lost()).toEqual([])
    expect(draft(2).body).toBe(TEXT)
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

  // 続けて押した 2 回目の見張り（docs/matrix-double-press.md の K10）と、ここの「枠へ移す」道が重なった時。
  it('閉じたスレッドの親が見つからず、書いていた文と編集中の文が枠 2 つになった：上の「閉じる」を続けて 2 回押しても、消えるのは 1 つだけ', async () => {
    const x = setup()
    const place = { conversationId: 7, parentId: 2 }
    watchPresses()
    try {
      await start()
      await openThread()
      await type(threadBox(), TEXT)
      await closeThread()
      await go(8)
      const kept = readMessageDraft(1, place)
      writeMessageDraft(1, place, { ...kept, edit: { messageId: 1001, body: EDIT, base: 1 } })
      x.s.fails.push({ re: replies(2), answer: messageGone })
      await go(7)
      await until(() => expect(lostTexts()).toEqual([TEXT, EDIT]))
      const closeLost = () => within(screen.getAllByText(T.DELETED_NOTICE)[0]!.closest<HTMLElement>('.channel-notice')!).getByRole('button', { name: '閉じる' })
      const press = async () => {
        const at = { clientX: 80, clientY: 120 }, el = closeLost()
        pressDown(el, at)
        pressUp(el, at)
        pressClick(el, at)
        await later(10) // 時計は止めてあるので、押しの処理の終わりまで手で進める
      }
      await press()
      expect(lostTexts()).toEqual([EDIT])
      passTime(100)
      await press()
      expect(lostTexts()).toEqual([EDIT])
      expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
      passTime(501)
      await press()
      expect(lostTexts()).toEqual([])
    } finally {
      unwatchPresses()
    }
  })
})
