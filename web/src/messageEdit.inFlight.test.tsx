import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { readMessageDraft, writeEditDraft } from './lib/messageDrafts.ts'
import { announceLogout, consumeLogoutMark, forgetUserInTab } from './lib/tabMemory.ts'
import { reopenUser } from './lib/tabGuard.ts'
import { beginEditSave, isEditSaving } from './messages/editSaves.ts'
import { FakeXHR, att, file, isInert, removeButton, selectFiles, waitUploads, makeAttachWorld, amk, previewNames } from './test/attachWorld.tsx'
import { acceptReplace, ch, changedNotice, connect, networkDown, push, server500, startEdit, stubNarrowScreen, type Handler, type User } from './test/editWorld.tsx'
import { json } from './test/helpers.tsx'
import { rowAct } from './test/rowAct.ts'
import { goTo, mainRow, makeJumpWorld, openAt, queryMainRow, rep, replyRow, setupJumpSuite, tmk, trange, waitMainRow, waitReplyRow } from './test/jumpWorld.tsx'
import { installViewport } from './test/mobileWorld.tsx'
import { EDIT, gate, queryThreadColumn, readonlyBoxWith, settle, taroUser } from './test/threadWorld.tsx'

// 編集の「保存」で、サーバーの返事を待つ間に起きること（F-13・Q-541）。
// 表は docs/matrix-edit-save.md。番号（2.1・O1 など）は、その表のもの。
//
// 状態の作り方（メッセージ 20 を、途中から開いて編集する）：
//   S1 保存した列のまま／S2 「最新のメッセージへ」で行が外れた／S3 同じ会話の別の途中へ移って戻った列／
//   S3b 別の会話から戻った（20 は新しい 50 件の外）／S4 別の会話にいる
// S2・S3b では、行を探す呼び出し（GET messages/20）を止めておく（止めないと、古い分を読んで行が出てくる）。

setupJumpSuite()

const EDIT_URL = 'POST /api/workspaces/3/conversations/7/messages/20/edit'
const GET_URL = 'GET /api/workspaces/3/conversations/7/messages/20'
const AT = '/w/3/c/7?at=20'
const MINE = '自分の直し'
const EDIT_BOX = 'メッセージを編集'
const LOST = 'このメッセージは削除されました。書きかけがありました。文が要るときは、コピーしてください。'
const CONFLICT = 'ほかの画面で、この文に直されています。このまま保存すると、置き換わります。'
const AWAY = /のメッセージを編集できませんでした。/
const SAVING = '保存中…'

type State = 'S1' | 'S2' | 'S3' | 'S3b' | 'S4'
const STATES: State[] = ['S1', 'S2', 'S3', 'S3b', 'S4']
const box = (row: HTMLElement) => within(row).queryByRole('textbox', { name: EDIT_BOX })
// 欄の中の、断られた・届かなかった理由（「保存」のすぐ上）。読み上げは上の枠がするので、role は付けない。
const reasonIn = (row: HTMLElement) => row.querySelector<HTMLElement>('.msg-edit .field-error')
const composer = () => screen.getByRole('textbox', { name: 'メッセージ' })
const draft = () => readMessageDraft(1, 7)

async function open(path = AT, channels?: ReturnType<typeof ch>[]) {
  const w = makeJumpWorld({ messages: trange(1, 120), channels })
  await openAt(path)
  await waitMainRow(20)
  await connect()
  await settle()
  return w
}

// メッセージ id を直して「保存」を押し、返事を止める。answer は、返事の中身（決めないときは、偽物のサーバーの決まりの答え）。
async function save(user: User, w: ReturnType<typeof makeJumpWorld>, answer?: Handler, row = () => mainRow(20), url = EDIT_URL) {
  const g = gate()
  let first = true
  w.base.on(url, async (body, signal) => {
    if (!first) {
      return undefined
    }
    first = false
    await g.handler(body, signal)
    return answer?.(body, signal)
  })
  const input = await startEdit(user, row())
  fireEvent.change(input, { target: { value: MINE } })
  await user.click(within(row()).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(w.base.count(EDIT)).toBe(1))
  return g.open
}

async function moveTo(state: State, user: User, w: ReturnType<typeof makeJumpWorld>) {
  if (state === 'S2') {
    w.base.on(GET_URL, () => new Promise(() => {}))
    await user.click(screen.getByRole('button', { name: '最新のメッセージへ' }))
    await waitFor(() => expect(queryMainRow(20)).toBeNull())
  } else if (state === 'S3') {
    await goTo('/w/3/c/7?at=22')
    await waitMainRow(20)
    await waitFor(() => expect(within(mainRow(20)).getByRole('button', { name: SAVING })).toBeInTheDocument())
  } else if (state === 'S3b') {
    w.base.on(GET_URL, () => new Promise(() => {}))
    await goTo('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
    await goTo('/w/3/c/7')
    await waitMainRow(120)
    expect(queryMainRow(20)).toBeNull()
  } else if (state === 'S4') {
    await goTo('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
  }
  await settle()
}

// 行が見えない状態のあとは、その行のある所を開いて、続きを確かめる。
async function comeBack(state: State) {
  if (state !== 'S1' && state !== 'S3') {
    await goTo(AT)
    await waitMainRow(21)
    await settle()
  }
}

describe.each(STATES)('2.1 返事 × %s', (state) => {
  it('成功：下書きは消え、直した文が出る。欄は残らない', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w)
    await moveTo(state, user, w)
    release()
    await waitFor(() => expect(draft().edit ?? null).toBeNull())
    await comeBack(state)
    await waitFor(() => expect(mainRow(20)).toHaveTextContent(MINE))
    expect(box(mainRow(20))).toBeNull()
    expect(draft().lostEdits ?? []).toEqual([])
    expect(isEditSaving(1, 20)).toBe(false)
    expect(w.base.count(EDIT)).toBe(1)
  })

  it('ほかで直されていた：書いた文は残り、今の本文が出る。次の保存は新しい版で送る', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w)
    await moveTo(state, user, w)
    w.base.editExt(20, '先に直された文')
    release()
    await waitFor(() => expect(draft().edit?.conflict).toBe('先に直された文'))
    if (state !== 'S1' && state !== 'S2') {
      expect(await screen.findByText(AWAY)).toBeInTheDocument()
    }
    await comeBack(state)
    await waitFor(() => expect(within(mainRow(20)).getByText(CONFLICT)).toBeInTheDocument())
    expect(box(mainRow(20))).toHaveValue(MINE)
    expect(box(mainRow(20))).not.toHaveAttribute('readonly')
    await user.click(within(mainRow(20)).getByRole('button', { name: '保存' }))
    await acceptReplace(user)
    await waitFor(() => expect(w.base.count(EDIT)).toBe(2))
    expect(w.base.callsTo(EDIT)[1]?.body).toMatchObject({ base: 1 })
    await waitFor(() => expect(box(mainRow(20))).toBeNull())
  })

  it('消されていた：書いた文は、知らせの枠に 1 つ出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w)
    await moveTo(state, user, w)
    w.base.deleteExt(20)
    release()
    await waitFor(() => expect(draft().lostEdits?.map((l) => l.body)).toEqual([MINE]))
    expect(draft().edit ?? null).toBeNull()
    await comeBack(state)
    await waitFor(() => expect(screen.getAllByText(LOST)).toHaveLength(1))
    expect(readonlyBoxWith(MINE)).toBeDefined()
    await waitFor(() => expect(queryMainRow(20)).toBeNull())
    expect(screen.queryByText(AWAY)).toBeNull()
  })

  it.each<[string, Handler]>([
    ['添付が使えない', () => json(409, { code: 'attachment_unavailable', message: 'x', attachment_ids: [999] })],
    ['断り', () => json(403, { code: 'not_allowed', message: 'このメッセージは直せません。' })],
    ['サーバーの中の失敗', server500],
    ['届かない', networkDown],
    ['思わぬ失敗（読めない返事）', () => json(200, { nani: 1 })],
  ])('%s：書いた文は残り、理由が出て、また打てて保存できる', async (_name, answer) => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, answer)
    await moveTo(state, user, w)
    release()
    await waitFor(() => expect(isEditSaving(1, 20)).toBe(false))
    await settle()
    // 枠には、いつも出す（L-203 の Q-1068）。書きかけの場所の案内は、その欄が今の画面に出ていない時だけ付ける。
    const tail = screen.getByText(AWAY).textContent?.includes('書きかけは、その会話を開くと残っています。')
    expect(tail).toBe(state !== 'S1')
    await comeBack(state)
    // 理由は、どの状態でも、欄が見えたら「保存」のすぐ上に出ている（下書きと一緒に覚えてある）。
    expect(reasonIn(mainRow(20))).not.toBeEmptyDOMElement()
    const input = box(mainRow(20)) as HTMLElement
    expect(input).toHaveValue(MINE)
    fireEvent.change(input, { target: { value: '打ち直し' } })
    expect(reasonIn(mainRow(20))).toBeNull()
    expect(screen.queryByText(AWAY)).toBeNull()
    await user.click(within(mainRow(20)).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(mainRow(20)).toHaveTextContent('打ち直し'))
    expect(w.base.count(EDIT)).toBe(2)
  })

  it('チャンネルが削除された：書いた文は、画面のどこかに出ている', async () => {
    const user = userEvent.setup()
    // 全員のチャンネルは削除できないので、7 をふつうのチャンネルにする。
    const w = await open(AT, [ch(9, 'general', { general: true }), ch(7, 'dev'), ch(8, 'random')])
    const release = await save(user, w)
    await moveTo(state, user, w)
    w.base.removeChannel(7)
    release()
    await waitFor(() => expect(isEditSaving(1, 20)).toBe(false))
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    if (state !== 'S1' && state !== 'S2') {
      expect(screen.getByText(AWAY)).toHaveTextContent('書きかけは')
    }
    // 会話が読めないという理由は、文と一緒には覚えない（また読めるようになったときには、当てはまらない）。
    expect(draft().edit?.error).toBeUndefined()
    if (state === 'S4') {
      // 書きかけの知らせを「閉じる」で捨てたら、「書きかけは…残っています」も消える（うその案内にしない）。
      const left = readonlyBoxWith(MINE)?.closest('.channel-notice') as HTMLElement
      await user.click(within(left).getByRole('button', { name: '閉じる' }))
      await waitFor(() => expect(screen.queryByText(AWAY)).toBeNull())
    }
  })
})

describe('2.1 返事のあとのフォーカス（R6）', () => {
  it.each((['S1', 'S3'] as const).flatMap((state) => (['ok', 'deleted'] as const).map((kind) => ({ state, kind }))))('$state・$kind：入力欄で打っている間は、成功でも消されていたでも、取り上げない（O4）', async ({ state, kind }) => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w)
    await moveTo(state, user, w)
    await user.click(composer())
    await user.keyboard('次の')
    if (kind === 'deleted') {
      w.base.deleteExt(20)
    }
    release()
    await waitFor(() => expect(draft().edit ?? null).toBeNull())
    await settle()
    expect(composer()).toHaveFocus()
  })

  it.each(['S1', 'S3'] as const)('%s：欄の中にいたら、成功は「編集」へ', async (state) => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w)
    await moveTo(state, user, w)
    ;(box(mainRow(20)) as HTMLElement).focus()
    release()
    await waitFor(() => expect(box(mainRow(20))).toBeNull())
    await waitFor(() => expect(mainRow(20).contains(document.activeElement)).toBe(true))
    expect(document.activeElement).toHaveAttribute('data-action', 'edit')
  })

  it.each(['S1', 'S3'] as const)('%s：欄の中にいて、消されていたら、知らせの枠へ', async (state) => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w)
    await moveTo(state, user, w)
    ;(box(mainRow(20)) as HTMLElement).focus()
    w.base.deleteExt(20)
    release()
    await waitFor(() => expect(screen.getByText(LOST)).toHaveFocus())
  })
})

// 読み込めなかった枠を出す（別の会話から戻り、行を探す呼び出しが失敗する）。
async function openLookupFailed(w: ReturnType<typeof makeJumpWorld>) {
  w.base.on(GET_URL, server500)
  await goTo('/w/3/c/8')
  await screen.findByRole('heading', { name: '# random' })
  await goTo('/w/3/c/7')
  return screen.findByRole('button', { name: 'もう一度試す' })
}

describe('「読み込めませんでした」の枠にいるときの返事（R6）', () => {
  it.each(['ok', 'deleted', 'failed'])('%s：成功なら枠が消え、会話の名前へ。消されていたら知らせの枠へ。失敗なら枠のまま、理由が出る', async (kind) => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, kind === 'failed' ? server500 : undefined)
    const button = await openLookupFailed(w)
    button.focus()
    if (kind === 'deleted') {
      w.base.deleteExt(20)
    }
    release()
    await waitFor(() => expect(isEditSaving(1, 20)).toBe(false))
    await settle()
    if (kind === 'ok') {
      expect(screen.getByRole('heading', { name: '# general' })).toHaveFocus()
    } else if (kind === 'deleted') {
      expect(screen.getByText(LOST)).toHaveFocus()
    } else {
      expect(button).toHaveFocus()
      expect(screen.getByText('保存できませんでした。少ししてから、もう一度試してください。')).toBeInTheDocument()
    }
  })
})

describe('遅れて届いた「このメッセージはまだあるか」の返事', () => {
  it.each(['消された形', '404'])('%s：待つ間に始めた別のメッセージの編集は、閉じない', async (kind) => {
    const user = userEvent.setup()
    const w = await open()
    await save(user, w)
    const g = gate()
    w.base.on(GET_URL, async (body, signal) => {
      await g.handler(body, signal)
      return kind === '404' ? json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' }) : undefined
    })
    await user.click(screen.getByRole('button', { name: '最新のメッセージへ' }))
    await waitFor(() => expect(queryMainRow(20)).toBeNull())
    w.base.deleteExt(20)
    push(changedNotice(1))
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    const input = await startEdit(user, mainRow(119))
    fireEvent.change(input, { target: { value: 'べつの直し' } })
    g.open()
    await settle()
    expect(box(mainRow(119))).toHaveValue('べつの直し')
    expect(draft().edit).toMatchObject({ messageId: 119, body: 'べつの直し' })
  })
})

describe('共通の枠の「書きかけは残っています」は、その編集がなくなったら消える（R3）', () => {
  it('「読み込めませんでした」の枠の「編集をやめる」', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, server500)
    await openLookupFailed(w)
    await goTo('/w/3/c/8')
    release()
    expect(await screen.findByText(AWAY)).toBeInTheDocument()
    await goTo('/w/3/c/7')
    await user.click(await screen.findByRole('button', { name: '編集をやめる' }))
    await waitFor(() => expect(screen.queryByText(AWAY)).toBeNull())
    expect(draft().edit ?? null).toBeNull()
  })

  it.each(['閉じたまま', '開き直した'])('返信の編集が失敗したあと、スレッドは%s、親と返信が消えた：文は知らせの枠へ', async (kind) => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })] })
    await openAt('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    await connect()
    const release = await save(user, w, server500, () => replyRow(1001), EDIT_URL.replace('/20/', '/1001/'))
    await goTo('/w/3/c/7')
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    release()
    expect(await screen.findByText(AWAY)).toBeInTheDocument()
    if (kind === '開き直した') {
      await goTo('/w/3/c/7?thread=2')
      await waitReplyRow(1001)
      expect(box(replyRow(1001))).toHaveValue(MINE)
    }
    w.base.deleteExt(1001)
    w.base.deleteExt(2)
    push(changedNotice(1))
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    await waitFor(() => expect(screen.queryByText(AWAY)).toBeNull())
  })
})

describe('2.2 待つ間の人の操作', () => {
  it.each(['S1', 'S3'] as const)('%s：打てない・もう一度送らない・やめられない。押せない見た目になっている', async (state) => {
    const user = userEvent.setup()
    const w = await open()
    await save(user, w)
    await moveTo(state, user, w)
    const row = mainRow(20)
    const input = box(row) as HTMLElement
    expect(input).toHaveAttribute('readonly')
    fireEvent.change(input, { target: { value: '割りこみ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(isInert(within(row).getByRole('button', { name: SAVING }))).toBe(true)
    expect(isInert(within(row).getByRole('button', { name: 'キャンセル' }))).toBe(true)
    expect(isInert(within(row).getByRole('button', { name: 'ファイルを添付' }))).toBe(true)
    await user.click(within(row).getByRole('button', { name: SAVING }))
    await user.click(within(row).getByRole('button', { name: 'キャンセル' }))
    expect(box(mainRow(20))).toHaveValue(MINE)
    expect(draft().edit?.body).toBe(MINE)
    expect(w.base.count(EDIT)).toBe(1)
    // 別のメッセージの「編集」は、理由を出して、今の欄へ。
    await user.hover(mainRow(21))
    await user.click(within(mainRow(21)).getByRole('button', { name: '編集' }))
    expect(within(mainRow(20)).getByText(/^編集中の文があります。/)).toBeInTheDocument()
    expect(box(mainRow(20))).toHaveFocus()
  })

  it.each(['S2', 'S3b'] as const)('%s：読み込めなかった枠の「編集をやめる」は効かない。「もう一度試す」は探し直す', async (state) => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w)
    if (state === 'S2') {
      w.base.on(GET_URL, server500)
      await user.click(screen.getByRole('button', { name: '最新のメッセージへ' }))
      await waitFor(() => expect(queryMainRow(20)).toBeNull())
    } else {
      await openLookupFailed(w)
    }
    const quit = await screen.findByRole('button', { name: '編集をやめる' })
    expect(isInert(quit)).toBe(true)
    await user.click(quit)
    expect(draft().edit?.body).toBe(MINE)
    w.base.on(GET_URL, () => undefined)
    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))
    await waitFor(() => expect(box(mainRow(20))).toHaveValue(MINE))
    release()
    await waitFor(() => expect(box(mainRow(20))).toBeNull())
  })

  it('保存中でないときの「編集をやめる」は、足しかけた添付も一緒に捨てる', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: Array.from({ length: 60 }, (_, k) => amk(k + 1, [], {})) })
    await openAt('/w/3/c/7')
    const row = await waitMainRow(12)
    await startEdit(user, row)
    selectFiles([file('new.png', 'image/png')], row)
    await waitUploads(1)
    const added = aw.finish(aw.xhrs()[0] as FakeXHR)
    // 離れている間に新しいメッセージが入り、編集の行が、開いたときの 50 件の外へ出た。探しても聞けない。
    await goTo('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
    for (let k = 61; k <= 80; k++) {
      aw.w.msgs.push(amk(k, [], {}))
    }
    aw.w.on('GET /api/workspaces/3/conversations/7/messages/12', server500)
    await goTo('/w/3/c/7')
    await user.click(await screen.findByRole('button', { name: '編集をやめる' }))
    await waitFor(() => expect(aw.deletes).toEqual([added.id]))
    FakeXHR.instances = []
    expect(draft().edit ?? null).toBeNull()
    expect(screen.queryByRole('button', { name: '編集をやめる' })).toBeNull()
  })

  it('元の添付・足した添付の「×」は効かず、成功すると付いたまま出る（O8）', async () => {
    const user = userEvent.setup()
    const a = att(10, 'a.png')
    const aw = makeAttachWorld({ messages: [amk(1, [a], { body: '元の文' })] })
    aw.atts.set(a.id, { ...a, conversation_id: 7, owner: 1, message_id: 1, expired: false })
    const g = gate()
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/messages/1/edit')) {
        await g.handler(undefined)
      }
      return inner(input, init)
    })
    await openAt('/w/3/c/7')
    const row = await waitMainRow(1)
    await startEdit(user, row)
    selectFiles([file('new.png', 'image/png')], row)
    await waitUploads(1)
    aw.finish(aw.xhrs()[0] as FakeXHR)
    await waitFor(() => expect(isInert(within(row).getByRole('button', { name: '保存' }))).toBe(false))
    await user.click(within(row).getByRole('button', { name: '保存' }))
    await within(row).findByRole('button', { name: SAVING })
    for (const name of ['a.png', 'new.png']) {
      expect(isInert(removeButton(name, row))).toBe(true)
      await user.click(removeButton(name, row))
    }
    expect(previewNames(row)).toEqual(['a.png', 'new.png'])
    g.open()
    expect(await within(row).findByRole('button', { name: 'new.png を大きく見る' })).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: 'a.png を大きく見る' })).toBeInTheDocument()
    expect(aw.deletes).toEqual([])
    FakeXHR.instances = []
  })

  it('添付が使えなくて断られたあと：ほかのファイルを足しても（使えない印が残るので）理由は残り、印の付いた添付を「×」で外すと、覚えからも消える', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: [amk(1, [], { body: '元の文' })] })
    await openAt('/w/3/c/7')
    const row = await waitMainRow(1)
    await startEdit(user, row)
    selectFiles([file('new.png', 'image/png')], row)
    await waitUploads(1)
    const added = aw.finish(aw.xhrs()[0] as FakeXHR)
    aw.expire(added.id)
    await waitFor(() => expect(isInert(within(row).getByRole('button', { name: '保存' }))).toBe(false))
    await user.click(within(row).getByRole('button', { name: '保存' }))
    expect(await within(row).findByText(/^送れなかった添付があります。/)).toBeInTheDocument()
    expect(within(row).getByText('使えなくなりました')).toBeInTheDocument()
    expect(draft().edit?.error).toMatch(/^送れなかった添付があります。/)
    selectFiles([file('b.png', 'image/png')], row)
    await settle()
    expect(within(row).getByText(/^送れなかった添付があります。/)).toBeInTheDocument()
    await user.click(removeButton('new.png', row))
    await waitFor(() => expect(within(row).queryByText(/^送れなかった添付があります。/)).toBeNull())
    expect(draft().edit).toBeTruthy()
    expect(draft().edit?.error).toBeUndefined()
    FakeXHR.instances = []
  })

  it('送信が、添付が使えなくて断られたときも同じ：入力欄に戻して、「×」で外すと、入力欄の下の理由は消え、覚えからも消える。文は残る', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: [amk(1, [], {})] })
    await openAt('/w/3/c/7')
    await waitMainRow(1)
    await user.type(composer(), '送る文')
    selectFiles([file('new.png', 'image/png')])
    await waitUploads(1)
    const added = aw.finish(aw.xhrs()[0] as FakeXHR)
    aw.expire(added.id)
    await waitFor(() => expect(isInert(screen.getByRole('button', { name: '送信' }))).toBe(false))
    await user.click(screen.getByRole('button', { name: '送信' }))
    await user.click(await screen.findByRole('button', { name: '入力欄に戻す' }))
    expect(await screen.findByText(/^送れなかった添付があります。/)).toBeInTheDocument()
    await user.click(removeButton('new.png'))
    await waitFor(() => expect(screen.queryByText(/^送れなかった添付があります。/)).toBeNull())
    expect(draft().returnedError).toBeUndefined()
    expect(draft().body).toBe('送る文')
    expect(composer()).toHaveValue('送る文')
    FakeXHR.instances = []
  })

  it('保存していないときの、日本語の変換をやめる Esc では、編集をやめない。スレッドの列も閉じない', async () => {
    const user = userEvent.setup()
    makeJumpWorld({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })] })
    await openAt('/w/3/c/7?thread=2')
    const row = await waitReplyRow(1001)
    const input = await startEdit(user, row)
    fireEvent.change(input, { target: { value: 'へんかん' } })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
    // input は消えても文を持ったままなので、画面にある欄を探し直して見る。
    expect(box(replyRow(1001))).toHaveValue('へんかん')
    expect(queryThreadColumn()).not.toBeNull()
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(box(replyRow(1001))).toBeNull())
    expect(queryThreadColumn()).not.toBeNull()
  })
})

describe('2.3 待つ間のほかの人・ログイン', () => {
  // 返事の 3 つの形（成功・通信の失敗・読めない返事）を、1 つずつのテストにする（まとめると、時間の上限に近づく）。
  const answers: [string, Handler | undefined][] = [['成功', undefined], ['通信の失敗', networkDown], ['読めない返事', () => json(200, { nani: 1 })]]
  it.each((['S1', 'S2', 'S3'] as const).flatMap((state) => answers.map(([name, answer]) => ({ state, name, answer }))))(
    '$state・$name：消されたと知ったら、すぐ知らせの枠へ。別のメッセージの編集を始められ、遅れた返事で消えない（O2）',
    async ({ state, answer }) => {
      const user = userEvent.setup()
      const w = await open()
      const release = await save(user, w, answer)
      await moveTo(state, user, w)
      w.base.deleteExt(20)
      push(changedNotice(1))
      await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
      const other = state === 'S2' ? 119 : 21
      const input = await startEdit(user, mainRow(other))
      fireEvent.change(input, { target: { value: 'べつの直し' } })
      release()
      await settle()
      expect(box(mainRow(other))).toHaveValue('べつの直し')
      expect(within(mainRow(other)).queryByRole('alert')).toBeNull()
      expect(box(mainRow(other))).toHaveFocus()
      expect(draft().edit).toMatchObject({ messageId: other, body: 'べつの直し' })
      expect(screen.getAllByText(LOST)).toHaveLength(1)
      expect(screen.queryByText(AWAY)).toBeNull()
    },
  )

  it.each(['S1', 'S3', 'S3b'] as const)('%s：返信が残っていて「削除されました」に変わったときも、知らせの枠へ（O2b）', async (state) => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: [...trange(1, 120), rep(1001, 20)] })
    await openAt(AT)
    await waitMainRow(20)
    await connect()
    await settle()
    const release = await save(user, w, networkDown)
    if (state === 'S3b') {
      await goTo('/w/3/c/8')
      await screen.findByRole('heading', { name: '# random' })
      w.base.deleteExt(20)
      await goTo(AT)
    } else {
      await moveTo(state, user, w)
      w.base.deleteExt(20)
      push(changedNotice(1))
    }
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    await waitFor(() => expect(mainRow(20)).toHaveTextContent('このメッセージは削除されました'))
    release()
    await settle()
    expect(screen.getAllByText(LOST)).toHaveLength(1)
    expect(draft().edit ?? null).toBeNull()
  })

  it.each(['やめる', '保存中に消される'])('前の保存が失敗して共通の枠に出たあと、%s：「書きかけは残っています」の知らせは消える', async (kind) => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, server500)
    await moveTo('S3', user, w)
    release()
    expect(await screen.findByText(AWAY)).toBeInTheDocument()
    if (kind === 'やめる') {
      await user.click(within(mainRow(20)).getByRole('button', { name: 'キャンセル' }))
    } else {
      const g = gate()
      w.base.on(EDIT_URL, g.handler)
      await user.click(within(mainRow(20)).getByRole('button', { name: '保存' }))
      await waitFor(() => expect(w.base.count(EDIT)).toBe(2))
      // 頼み直した時に、前の失敗の文は消える（Q-1082）。そのあと消されても、戻らない。
      expect(screen.queryByText(AWAY)).toBeNull()
      w.base.deleteExt(20)
      push(changedNotice(1))
      await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    }
    await waitFor(() => expect(screen.queryByText(AWAY)).toBeNull())
  })

  it('待つ間にログインが切れて、同じ人が入り直した：欄は「保存中…」。届かなければ、理由が出てまた打てる', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, networkDown)
    const me = w.base.me
    w.base.me = null
    fireEvent(window, new Event('focus'))
    await goTo('/w/3/c/8')
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    w.base.me = me
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await goTo(AT)
    await waitMainRow(20)
    expect(await within(mainRow(20)).findByRole('button', { name: SAVING })).toBeInTheDocument()
    release()
    await waitFor(() => expect(box(mainRow(20))).not.toHaveAttribute('readonly'))
    expect(reasonIn(mainRow(20))).toHaveTextContent('保存できませんでした。')
    expect(box(mainRow(20))).toHaveValue(MINE)
    // 欄の理由は読み上げないので、上の枠が、届いた時点で読み上げる（Q-1107）。
    const frame = screen.getByRole('region', { name: '離れたあとの知らせ' })
    expect(within(frame).getByRole('alert')).toHaveTextContent('#general のメッセージを編集できませんでした。')
  })

  it('ログインの画面にいる間に保存の失敗が届いた：入り直すと、欄に理由が出て、上の枠が読み上げる（Q-1110）', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, networkDown)
    const me = w.base.me
    w.base.me = null
    fireEvent(window, new Event('focus'))
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    release()
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    w.base.me = me
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await goTo(AT)
    await waitMainRow(20)
    await waitFor(() => expect(box(mainRow(20))).toHaveValue(MINE))
    expect(reasonIn(mainRow(20))).toHaveTextContent('保存できませんでした。')
    const frame = screen.getByRole('region', { name: '離れたあとの知らせ' })
    expect(within(frame).getByRole('alert')).toHaveTextContent('#general のメッセージを編集できませんでした。')
  })

  it('ログインの画面で失敗が届いたあと、その編集の書きかけがなくなった：入り直しても、もうない編集の失敗は出さない', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, networkDown)
    const me = w.base.me
    w.base.me = null
    fireEvent(window, new Event('focus'))
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    release()
    await waitFor(() => expect(draft().edit?.error).toBeDefined())
    writeEditDraft(1, 7, null)
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    w.base.me = me
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await settle()
    expect(screen.queryByRole('region', { name: '離れたあとの知らせ' })).toBeNull()
  })

  it('返事が「ログインが切れている」：文は残り、入り直すと、切れていたため保存できなかった、と出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    const me = w.base.me
    const release = await save(user, w, () => json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    w.base.me = null
    release()
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    w.base.me = me
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await screen.findByRole('navigation', { name: 'チャンネル' })
    await goTo(AT)
    await waitMainRow(20)
    await waitFor(() => expect(box(mainRow(20))).toHaveValue(MINE))
    expect(reasonIn(mainRow(20))).toHaveTextContent('ログインが切れていたため、保存できませんでした。')
  })

  it('ログアウトして入り直したら、前の保存は「保存中」に数えず、遅れた返事も数えない（O5・N7。ほかのタブの知らせを受け損ねたときも）', () => {
    const detail = { from: 'x', userId: 1, conversationId: 7, parentId: null, messageId: 20 }
    const first = beginEditSave(detail)
    expect(isEditSaving(1, 20)).toBe(true)
    expect(first.stillSame()).toBe(true)
    // このタブでログアウト → 入り直す。
    forgetUserInTab(1)
    reopenUser(1)
    expect(isEditSaving(1, 20)).toBe(false)
    expect(first.stillSame()).toBe(false)
    // 入り直したあとの保存は、前の保存の返事では終わらない。
    const second = beginEditSave(detail)
    first.finish()
    expect(isEditSaving(1, 20)).toBe(true)
    // ほかのタブでログアウト（知らせは受け損ねた）→ 確かめ直しで消す。
    announceLogout(1)
    consumeLogoutMark(1)
    expect(isEditSaving(1, 20)).toBe(false)
    expect(second.stillSame()).toBe(false)
  })
})

describe('4 続けて起きる順番（スレッド・2 件）', () => {
  it('O5 保存 → ログアウト → 入り直して、同じメッセージの編集を始め、添付を足す → 古い成功の返事：新しい文と添付はそのまま', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: [amk(1, [], { body: '元の文' })] })
    const g = gate()
    aw.w.on('POST /api/workspaces/3/conversations/7/messages/1/edit', g.handler)
    await openAt('/w/3/c/7')
    fireEvent.change(await startEdit(user, await waitMainRow(1)), { target: { value: MINE } })
    await user.click(within(mainRow(1)).getByRole('button', { name: '保存' }))
    await within(mainRow(1)).findByRole('button', { name: SAVING })
    await goTo('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
    // このタブで消して、同じ人が入り直した（画面のログインの流れは logoutClear.test.tsx が見る）。
    forgetUserInTab(1)
    reopenUser(1)
    await goTo('/w/3/c/7')
    const row = await waitMainRow(1)
    fireEvent.change(await startEdit(user, row), { target: { value: '入り直したあとの文' } })
    selectFiles([file('new.png', 'image/png')], row)
    await waitUploads(1)
    aw.finish(aw.xhrs()[0] as FakeXHR)
    g.open()
    await settle()
    expect(box(mainRow(1))).toHaveValue('入り直したあとの文')
    expect(previewNames(mainRow(1))).toEqual(['new.png'])
    expect(draft().edit?.body).toBe('入り直したあとの文')
    FakeXHR.instances = []
  })

  it('O6 保存 → 途中へ移る → もう一度移る → 失敗 → 打つ → 保存：2 回目が送られ、欄が閉じる', async () => {
    const user = userEvent.setup()
    const w = await open()
    const release = await save(user, w, server500)
    await moveTo('S3', user, w)
    await goTo('/w/3/c/7?at=18')
    await waitMainRow(20)
    release()
    await waitFor(() => expect(box(mainRow(20))).not.toHaveAttribute('readonly'))
    fireEvent.change(box(mainRow(20)) as HTMLElement, { target: { value: '打ち直し' } })
    await user.click(within(mainRow(20)).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(box(mainRow(20))).toBeNull())
    expect(mainRow(20)).toHaveTextContent('打ち直し')
    expect(w.base.count(EDIT)).toBe(2)
  })

  it('返信の編集が失敗して共通の枠に出たあと、返信の送信が「親がもうない」で返った：編集の文は知らせの枠へ移り、「書きかけは残っています」は消える', async () => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })] })
    await openAt('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    const g = gate()
    w.base.on('POST /api/workspaces/3/conversations/7/messages', async (body, signal) => {
      await g.handler(body, signal)
      return json(410, { code: 'parent_deleted', message: '返信先のメッセージは削除されました。' })
    })
    await user.type(screen.getByRole('textbox', { name: '返信' }), '送る返信')
    await user.keyboard('{Enter}')
    const release = await save(user, w, server500, () => replyRow(1001), EDIT_URL.replace('/20/', '/1001/'))
    await goTo('/w/3/c/7')
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    release()
    expect(await screen.findByText(AWAY)).toBeInTheDocument()
    g.open()
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    expect(readonlyBoxWith('送る返信')).toBeDefined()
    await waitFor(() => expect(screen.queryByText(AWAY)).toBeNull())
  })

  it('O10 本流とスレッドで 1 件ずつ保存 → 逆の順に返事：それぞれ、自分の欄だけが片づく', async () => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })] })
    await openAt('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    const gates = [gate(), gate()]
    w.base.on(EDIT_URL.replace('/20/', '/3/'), gates[0].handler)
    w.base.on(EDIT_URL.replace('/20/', '/1001/'), gates[1].handler)
    fireEvent.change(await startEdit(user, mainRow(3)), { target: { value: '本流の直し' } })
    await user.click(within(mainRow(3)).getByRole('button', { name: '保存' }))
    fireEvent.change(await startEdit(user, replyRow(1001)), { target: { value: '返信の直し' } })
    await user.click(within(replyRow(1001)).getByRole('button', { name: '保存' }))
    await within(replyRow(1001)).findByRole('button', { name: SAVING })
    gates[1].open()
    await waitFor(() => expect(box(replyRow(1001))).toBeNull())
    expect(within(mainRow(3)).getByRole('button', { name: SAVING })).toBeInTheDocument()
    expect(box(mainRow(3))).toHaveValue('本流の直し')
    gates[0].open()
    await waitFor(() => expect(box(mainRow(3))).toBeNull())
    expect(mainRow(3)).toHaveTextContent('本流の直し')
    expect(replyRow(1001)).toHaveTextContent('返信の直し')
  })

  it('O11 返信を保存 → 列を閉じる → 消されていた：文は、本流の枠に 1 つ', async () => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser }), rep(1002, 2)] })
    await openAt('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    const release = await save(user, w, undefined, () => replyRow(1001), EDIT_URL.replace('/20/', '/1001/'))
    await goTo('/w/3/c/7')
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    w.base.deleteExt(1001)
    release()
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    expect(screen.getAllByText(LOST)).toHaveLength(1)
  })

  it('返信を保存 → 列を閉じて開き直す → 成功：欄が閉じ、直した文が出る', async () => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })] })
    await openAt('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    const release = await save(user, w, undefined, () => replyRow(1001), EDIT_URL.replace('/20/', '/1001/'))
    await goTo('/w/3/c/7')
    await waitFor(() => expect(queryThreadColumn()).toBeNull())
    await goTo('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    expect(await within(replyRow(1001)).findByRole('button', { name: SAVING })).toBeInTheDocument()
    release()
    await waitFor(() => expect(replyRow(1001)).toHaveTextContent(MINE))
    expect(box(replyRow(1001))).toBeNull()
  })

  it('本流の編集の保存中にスレッドを開いて閉じても、本流の欄は保存中のまま。返信の編集は別にできる', async () => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: [...trange(1, 3), tmk(4), rep(1001, 2, { user: taroUser })] })
    await openAt('/w/3/c/7')
    await waitMainRow(3)
    const release = await save(user, w, undefined, () => mainRow(3), EDIT_URL.replace('/20/', '/3/'))
    await goTo('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    const input = await startEdit(user, replyRow(1001))
    fireEvent.change(input, { target: { value: '返信の直し' } })
    expect(within(mainRow(3)).getByRole('button', { name: SAVING })).toBeInTheDocument()
    release()
    await waitFor(() => expect(box(mainRow(3))).toBeNull())
    expect(box(replyRow(1001))).toHaveValue('返信の直し')
    expect(box(replyRow(1001))).toHaveFocus()
  })
})

describe('スマホの幅で、スレッドの後ろに隠れた本流に、失敗が届いた（Q-543）', () => {
  async function openNarrow(narrow = true) {
    if (narrow) {
      stubNarrowScreen()
    }
    const w = makeJumpWorld({ messages: [...trange(1, 3), tmk(4), rep(1001, 2, { user: taroUser })] })
    await openAt('/w/3/c/7')
    await waitMainRow(3)
    await connect()
    return w
  }
  const openThread = async () => {
    await goTo('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
  }

  it.each(['届かない', 'ほかで直されていた'])('編集の保存（%s）：共通の枠に出る。戻ると欄にも出ていて、保存し直すと枠の知らせは消える', async (kind) => {
    const user = userEvent.setup()
    const w = await openNarrow()
    const release = await save(user, w, kind === '届かない' ? networkDown : undefined, () => mainRow(3), EDIT_URL.replace('/20/', '/3/'))
    await openThread()
    if (kind !== '届かない') {
      w.base.editExt(3, '先に直された文')
    }
    release()
    expect(await screen.findByText(AWAY)).toHaveTextContent('書きかけは')
    await user.click(screen.getByRole('button', { name: '会話へ戻る' }))
    const row = mainRow(3)
    expect(box(row)).toHaveValue(MINE)
    if (kind === '届かない') {
      expect(reasonIn(row)).toHaveTextContent('保存できませんでした。')
    } else {
      expect(within(row).getByText(CONFLICT)).toBeInTheDocument()
    }
    await user.click(within(row).getByRole('button', { name: '保存' }))
    if (kind !== '届かない') {
      await acceptReplace(user)
    }
    await waitFor(() => expect(box(mainRow(3))).toBeNull())
    expect(screen.queryByText(AWAY)).toBeNull()
  })

  it.each(['狭い幅で、戻ってから届いた', '広い幅で、両方の列が見えている'])('編集の保存の失敗（%s）は、欄と共通の枠の両方に出る（L-203 の Q-1068）', async (kind) => {
    const narrow = kind.startsWith('狭い')
    const user = userEvent.setup()
    const w = await openNarrow(narrow)
    const release = await save(user, w, server500, () => mainRow(3), EDIT_URL.replace('/20/', '/3/'))
    await openThread()
    if (narrow) {
      await user.click(screen.getByRole('button', { name: '会話へ戻る' }))
    }
    release()
    await waitFor(() => expect(reasonIn(mainRow(3))).toHaveTextContent('保存できませんでした。'))
    expect(screen.getByText(AWAY)).not.toHaveTextContent('書きかけは')
  })

  it('「参加する」：返事を待つ間に幅が狭くなって本流が隠れたら、共通の枠にも出る', async () => {
    const view = installViewport(false)
    const user = userEvent.setup()
    makeJumpWorld({
      messages: [...trange(1, 3), rep(1001, 2, { user: taroUser })],
      channels: [ch(9, 'general', { general: true }), ch(7, 'dev', { joined: false }), ch(8, 'random')],
    })
    await openAt('/w/3/c/7?thread=2')
    await waitReplyRow(1001)
    const g = gate()
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/conversations/7/join')) {
        await g.handler(undefined)
        return server500(undefined)
      }
      return inner(input, init)
    })
    // 並びは本流が先（スレッドの列にも同じ枠が出る）。
    await user.click(screen.getAllByRole('button', { name: '参加する' })[0])
    await view.setNarrow(true)
    g.open()
    expect(await screen.findByText(/#dev に入れませんでした。/)).toBeInTheDocument()
  })

  it('リアクション：共通の枠に出る。戻っても枠に残り、行の下には出ない（L-203 の Q-938）', async () => {
    const user = userEvent.setup()
    const w = await openNarrow()
    const g = gate()
    w.base.on('POST /api/workspaces/3/conversations/7/messages/3/reactions/add', async (body, signal) => {
      await g.handler(body, signal)
      return server500(body, signal)
    })
    await user.hover(mainRow(3))
    await user.click(await rowAct(user, mainRow(3), 'リアクションを付ける'))
    await user.click(await screen.findByRole('button', { name: 'サムズアップ' }))
    await openThread()
    g.open()
    expect(await screen.findByText(/^#general の 👍 を付けられませんでした。/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '会話へ戻る' }))
    expect(screen.getByText(/^#general の 👍 を付けられませんでした。/)).toBeInTheDocument()
    expect(within(mainRow(3)).queryByRole('alert')).toBeNull()
  })
})

describe('同じ形：削除・リアクションの返事を待つ間に列が作り直された（知らせの線が切れていても直る）', () => {
  it('削除：作り直された列から、消した行がなくなる', async () => {
    const user = userEvent.setup()
    const w = await open()
    const g = gate()
    w.base.on('POST /api/workspaces/3/conversations/7/messages/20/delete', g.handler)
    await user.hover(mainRow(20))
    await user.click(within(mainRow(20)).getByRole('button', { name: '削除' }))
    await user.click(await screen.findByRole('button', { name: '削除する' }))
    await goTo('/w/3/c/7?at=22')
    await waitMainRow(20)
    await settle()
    g.open()
    await waitFor(() => expect(queryMainRow(20)).toBeNull())
  })
})
