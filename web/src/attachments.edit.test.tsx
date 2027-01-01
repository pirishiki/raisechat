import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import {
  FakeXHR,
  T,
  amk,
  att,
  file,
  isInert,
  makeAttachWorld,
  previewNames,
  queryPreview,
  queryTray,
  removeButton,
  selectFiles,
  waitUploads,
  type AMsg,
} from './test/attachWorld.tsx'
import { EDIT, T as ET, changedNotice, connect, editBoxOf, findBox, push, replaceText, rows, saveButton, settle, startEdit, acceptReplace } from './test/editWorld.tsx'
import { renderApp } from './test/helpers.tsx'

// 「かたまり 14：添付（画像・動画）」の画面のテスト（その 3：編集の欄の添付・書きかけを出す知らせの「添付していたファイル：…」）。
// 設計書（features.md の F-13「編集できるもの」「編集をやめたとき」「外した添付」「添付の編集の送り方」「編集中の文」、
// F-16「送る前」「外したとき」「もう送れない書きかけの添付」、requirements.md の Q-186・Q-187・Q-189）と、
// サーバーの返事の形だけを根拠に書いている。作った側のプログラムは見ていない。場面の番号（[K1] など）は、報告の表と同じ。

beforeEach(() => {
  resetAttachmentUploadsForTest()
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
  FakeXHR.instances = []
  // 添付の見本の店は、setup.ts が画面を片づけたあとにリセットする（ここで先に消すと、見本の「×」にあったフォーカスが
  // 消えたものとして、フォーカスの迷子の見張りに数えられるため）。
})

type U = ReturnType<typeof userEvent.setup>

const A = att(10, 'a.png')
const B = att(11, 'b.png')

async function open(messages: AMsg[], o: { cid?: number; path?: string } = {}) {
  const aw = makeAttachWorld({ messages, cid: o.cid })
  renderApp(o.path ?? '/w/3/c/7')
  await waitFor(() => expect(rows().length).toBeGreaterThan(0))
  return aw
}

function row(i = 0): HTMLElement {
  return rows()[i] as HTMLElement
}

// サーバーの置き場に、もうあることにする添付（元のメッセージに付いているもの）。
function register(aw: ReturnType<typeof makeAttachWorld>, atts: ReturnType<typeof att>[], messageId: number) {
  for (const a of atts) {
    aw.atts.set(a.id, { ...a, conversation_id: aw.w.cid, owner: 1, message_id: messageId, expired: false })
  }
}

async function startEditing(user: U, i = 0) {
  return startEdit(user, row(i))
}

// 編集の欄に、新しいファイルを足して、アップロードを終わらせる。
async function addInEdit(aw: ReturnType<typeof makeAttachWorld>, name: string, scope: HTMLElement) {
  const before = aw.xhrs().length
  selectFiles([file(name, 'image/png')], scope)
  await waitUploads(before + 1)
  return aw.finish(aw.xhrs()[before] as FakeXHR)
}

// ======================================================================
// K. 編集の欄の添付
// ======================================================================

describe('編集の欄の添付（F-13「編集できるもの」・F-16）', () => {
  it('[K1] 編集を始めると、元の添付が見本（「×」つき）で出る。ファイルを選ぶ入力もある', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B], 1)

    await startEditing(user)

    expect(previewNames(row())).toEqual(['a.png', 'b.png'])
    expect(row().querySelector('input[type="file"]')).not.toBeNull()
    expect(within(row()).getByRole('button', { name: 'ファイルを添付' })).toBeInTheDocument()
  })

  it('[K2] 元の添付を外して「保存」すると、保存したあとの添付の組（attachment_ids）を送る。外した添付は、画面からは消さない（サーバーが保存のときに消す）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B], 1)
    await startEditing(user)

    await user.click(removeButton('a.png', row()))
    await user.click(saveButton(row()))

    await waitFor(() => expect(aw.edits).toHaveLength(1))
    expect(aw.edits[0]?.body).toMatchObject({ body: '元の文', attachment_ids: [11] })
    // 外した添付の「消す」は、保存のときにサーバーが行う。保存の前も後も、画面は消さない。
    await settle()
    expect(aw.deletes).toEqual([])
    await waitFor(() => expect(within(row()).queryByRole('button', { name: 'a.png を大きく見る' })).not.toBeInTheDocument())
    expect(within(row()).getByRole('button', { name: 'b.png を大きく見る' })).toBeInTheDocument()
  })

  it('[K3] 新しいファイルを足して「保存」すると、元の添付と足した添付の合計を送る。保存できたら、メッセージに出る', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    register(aw, [A], 1)
    await startEditing(user)

    const added = await addInEdit(aw, 'new.png', row())
    await user.click(saveButton(row()))

    await waitFor(() => expect(aw.edits).toHaveLength(1))
    expect(aw.edits[0]?.body.attachment_ids).toEqual([10, added.id])
    await waitFor(() => expect(within(row()).getByRole('button', { name: 'new.png を大きく見る' })).toBeInTheDocument())
    expect(within(row()).getByText(ET.EDITED)).toBeInTheDocument()
  })

  it('[K4] アップロード中は「保存」が押せず、「アップロードが終わると保存できます。」が出る。終わると保存できる', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    register(aw, [A], 1)
    await startEditing(user)
    selectFiles([file('slow.png', 'image/png')], row())
    await waitUploads(1)

    expect(isInert(saveButton(row()))).toBe(true)
    expect(within(row()).getByText(T.WAIT_SAVE)).toBeInTheDocument()
    await user.click(saveButton(row()))
    expect(aw.edits).toHaveLength(0)

    aw.finish(aw.xhrs()[0] as FakeXHR)
    await waitFor(() => expect(isInert(saveButton(row()))).toBe(false))
    expect(within(row()).queryByText(T.WAIT_SAVE)).not.toBeInTheDocument()
  })

  it('[K5] 添付の組を変えず、本文だけ直したときは、attachment_ids を送らない（添付は今のまま）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    register(aw, [A], 1)
    const box = await startEditing(user)

    await replaceText(user, box, '直した文')
    await user.click(saveButton(row()))

    await waitFor(() => expect(aw.w.count(EDIT)).toBe(1))
    const call = aw.w.callsTo(EDIT)[0]
    expect(call?.body).toMatchObject({ body: '直した文' })
    expect(call?.body).not.toHaveProperty('attachment_ids')
    expect(aw.edits).toHaveLength(0)
    expect(await within(row()).findByRole('button', { name: 'a.png を大きく見る' })).toBeInTheDocument()
  })

  it('[K6] 「キャンセル」を押すと元のまま。足しかけたファイルは、待たずにサーバーから消す。外しかけたファイルは残る（サーバーに消しは頼まない）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B], 1)
    await startEditing(user)
    await user.click(removeButton('a.png', row()))
    const added = await addInEdit(aw, 'draftadd.png', row())

    await user.click(within(row()).getByRole('button', { name: 'キャンセル' }))

    await waitFor(() => expect(aw.deletes).toEqual([added.id]))
    expect(within(row()).getByRole('button', { name: 'a.png を大きく見る' })).toBeInTheDocument()
    expect(within(row()).getByRole('button', { name: 'b.png を大きく見る' })).toBeInTheDocument()
    expect(within(row()).queryByRole('button', { name: 'draftadd.png を大きく見る' })).not.toBeInTheDocument()
    expect(aw.edits).toHaveLength(0)
    // 編集の欄は閉じて、「編集」へフォーカスが戻る。
    expect(editBoxOf(row())).toBeUndefined()
  })

  it('[K7] 足している途中のアップロードがあるときの「キャンセル」は、そのアップロードをやめる', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    register(aw, [A], 1)
    await startEditing(user)
    selectFiles([file('mid.png', 'image/png')], row())
    await waitUploads(1)

    await user.click(within(row()).getByRole('button', { name: 'キャンセル' }))

    expect((aw.xhrs()[0] as FakeXHR).aborted).toBe(true)
    expect(aw.edits).toHaveLength(0)
  })

  it('[K8] 全部の添付を外して、本文も空にすると、「保存」は押せない。本文があれば、添付なしで保存できる（attachment_ids は空）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    register(aw, [A], 1)
    const box = await startEditing(user)

    await user.click(removeButton('a.png', row()))
    await user.clear(box)
    expect(isInert(saveButton(row()))).toBe(true)

    await replaceText(user, box, '添付なしの文')
    expect(isInert(saveButton(row()))).toBe(false)
    await user.click(saveButton(row()))
    await waitFor(() => expect(aw.edits).toHaveLength(1))
    expect(aw.edits[0]?.body).toMatchObject({ body: '添付なしの文', attachment_ids: [] })
  })

  it('[K9] 本文が空の添付だけのメッセージは、本文が空のままでも保存できる（添付があれば本文は空でもよい）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '' })])
    register(aw, [A, B], 1)
    await startEditing(user)

    await user.click(removeButton('b.png', row()))

    expect(isInert(saveButton(row()))).toBe(false)
    await user.click(saveButton(row()))
    await waitFor(() => expect(aw.edits).toHaveLength(1))
    expect(aw.edits[0]?.body).toMatchObject({ body: '', attachment_ids: [10] })
  })

  it('[K10] 添付が合計 10 個をこえるようには足せない（「添付は 1 つのメッセージに 10 個までです。」）', async () => {
    const user = userEvent.setup()
    const nine = Array.from({ length: 9 }, (_, i) => att(20 + i, `o${i}.png`))
    const aw = await open([amk(1, nine, { body: '九つ' })])
    register(aw, nine, 1)
    await startEditing(user)

    selectFiles([file('x1.png', 'image/png'), file('x2.png', 'image/png')], row())

    expect((await screen.findAllByText(T.TOO_MANY)).length).toBeGreaterThan(0)
    await waitUploads(1)
    expect(aw.xhrs()).toHaveLength(1)
    // こえた 1 つは、断られた行になる（10 個には数えない）。
    expect(previewNames(row())).toHaveLength(11)
    expect(queryPreview('x2.png', row())).toHaveTextContent(T.TOO_MANY)
  })

  it('[K11] 編集の欄の「×」で外したら、次の見本の「×」へ。最後なら、前の見本の「×」へ。1 つも残らなければ、入力欄へ', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B], 1)
    await startEditing(user)

    await user.click(removeButton('a.png', row()))
    await waitFor(() => expect(removeButton('b.png', row())).toHaveFocus())

    await user.click(removeButton('b.png', row()))
    await waitFor(() => expect(editBoxOf(row())).toHaveFocus())
  })

  it('[K12] 元の添付がほかの画面で外されていた（使えなくなった）ときは、「保存」を断られ、使えなかった見本に「使えなくなりました」が出る。入力した文は残る', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B], 1)
    const box = await startEditing(user)
    await replaceText(user, box, '直した文')
    await user.click(removeButton('b.png', row()))
    // 足した添付が、保存の前に、24 時間の片づけなどで使えなくなった。
    const added = await addInEdit(aw, 'late.png', row())
    aw.expire(added.id)

    await user.click(saveButton(row()))

    await waitFor(() => expect(aw.edits).toHaveLength(1))
    expect(await within(row()).findByText(T.GONE)).toBeInTheDocument()
    expect(editBoxOf(row())).toHaveValue('直した文')
    expect(aw.w.find(1)?.body).toBe('元の文')
  })
})

describe('編集中の文の添付の覚え（F-13「編集中の文」・Q-95・Q-186）', () => {
  it('[K13] 足しかけたアップロード済みの添付も、編集中の文と一緒に覚える：ほかの会話へ移って戻っても、読み込み直しても、編集の欄が同じ添付のまま開く', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    register(aw, [A], 1)
    const box = await startEditing(user)
    await replaceText(user, box, '書きかけの直し')
    await addInEdit(aw, 'adding.png', row())

    await user.click(await screen.findByRole('link', { name: /random/ }))
    await screen.findByRole('heading', { name: '# random' })
    await user.click(screen.getByRole('link', { name: /general/ }))
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))

    await waitFor(() => expect(editBoxOf(row())).toHaveValue('書きかけの直し'))
    expect(previewNames(row())).toEqual(['a.png', 'adding.png'])
  })
})

// ======================================================================
// L. もう送れない書きかけの知らせ（F-16「もう送れない書きかけの添付」）
// ======================================================================

describe('もう送れない書きかけの知らせ：「添付していたファイル：〇〇、〇〇」（F-16・Q-65・F-13）', () => {
  async function openRandom() {
    const aw = makeAttachWorld({ cid: 8, messages: [] })
    renderApp('/w/3/c/8')
    await findBox()
    await connect()
    return aw
  }
  async function deleteChannel(aw: ReturnType<typeof makeAttachWorld>) {
    aw.w.removeChannel(8)
    push({ type: 'channels', workspace_id: 3 })
    await screen.findByText('#random は削除されました')
  }

  it('[L1] チャンネルが削除されたとき、書きかけの文と一緒に「添付していたファイル：〇〇、〇〇」と名前を出す。「閉じる」を押すと、その添付もサーバーから消す（Q-189）', async () => {
    const user = userEvent.setup()
    const aw = await openRandom()
    await user.type(await findBox(), '送れなくなる文')
    selectFiles([file('one.png', 'image/png'), file('two.png', 'image/png')])
    await waitUploads(2)
    const a = aw.finish(aw.xhrs()[0] as FakeXHR)
    const b = aw.finish(aw.xhrs()[1] as FakeXHR)

    await deleteChannel(aw)

    expect(await screen.findByText('書きかけがありました。文が要るときは、コピーしてください。')).toBeInTheDocument()
    expect(await screen.findByText(T.files('one.png、two.png'))).toBeInTheDocument()
    expect(aw.deletes).toEqual([])

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    await waitFor(() => expect(aw.deletes.sort()).toEqual([a.id, b.id].sort()))
    expect(screen.queryByText(T.files('one.png、two.png'))).not.toBeInTheDocument()
  })

  it('[L2] 添付だけで文がない書きかけでも、同じ知らせを出す', async () => {
    const aw = await openRandom()
    selectFiles([file('solo.png', 'image/png')])
    await waitUploads(1)
    aw.finish(aw.xhrs()[0] as FakeXHR)

    await deleteChannel(aw)

    expect(await screen.findByText(T.files('solo.png'))).toBeInTheDocument()
    expect(screen.getByText('書きかけがありました。文が要るときは、コピーしてください。')).toBeInTheDocument()
  })

  it('[L3] 添付がないときは、「添付していたファイル：」は出さない', async () => {
    const user = userEvent.setup()
    const aw = await openRandom()
    await user.type(await findBox(), '文だけ')

    await deleteChannel(aw)

    expect(await screen.findByText('書きかけがありました。文が要るときは、コピーしてください。')).toBeInTheDocument()
    expect(screen.queryByText(/添付していたファイル/)).not.toBeInTheDocument()
  })

  it('[L4] 編集中のメッセージがほかで消されたとき：知らせの枠に、足しかけた添付の名前も出す。「閉じる」で、その添付をサーバーから消す', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' }), amk(2, [], { body: '二つ目' })])
    register(aw, [A], 1)
    await connect()
    const box = await startEditing(user)
    await replaceText(user, box, '書いていた直し')
    const added = await addInEdit(aw, 'adding.png', row())

    aw.w.deleteExt(1)
    push(changedNotice(aw.w.lastChange))

    expect(await screen.findByText(ET.DELETED_NOTICE)).toBeInTheDocument()
    expect(await screen.findByText(/添付していたファイル：.*adding\.png/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '閉じる' }))
    await waitFor(() => expect(aw.deletes).toContain(added.id))
  })
})

// ======================================================================
// M. ログアウトで添付の書きかけも消える（編集中の分）
// ======================================================================

describe('ログアウト（F-02「ログアウトで、ブラウザに覚えたものを消す」）', () => {
  it('[M1] 編集中の文の添付も、自分で「ログアウト」を押して、ログインし直すと消えている（編集の欄は開かない）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A], { body: '元の文' })])
    register(aw, [A], 1)
    const box = await startEditing(user)
    await replaceText(user, box, '書きかけの直し')
    await addInEdit(aw, 'draft.png', row())

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    const confirm = screen.queryByRole('button', { name: 'ログアウトする' })
    if (confirm !== null) {
      await user.click(confirm)
    }
    await screen.findByRole('heading', { name: 'ログイン' })
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    await settle()

    expect(editBoxOf(row())).toBeUndefined()
    expect(queryTray(row())).toBeNull()
    expect(screen.queryByText('draft.png')).not.toBeInTheDocument()
  })
})

// ======================================================================
// Q-193：編集中に、ほかの画面で添付が変えられていて、保存を断られたとき
// ======================================================================

describe('ほかの画面で添付が変えられていたとき（Q-94・Q-193）', () => {
  const C = att(12, 'c.png')

  it('[K14] 残す添付を今の組に合わせ直す：ほかで足された添付は残り、自分で外した添付は外したまま。知らせが出て、次の保存は合わせ直した組で送る', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B, C], 1)
    await startEditing(user)
    await user.click(removeButton('a.png', row()))
    // ほかの画面で、c.png が足された（知らせはまだ届いていない）。
    aw.changeAttachmentsExt(1, [A, B, C])

    await user.click(saveButton(row()))

    expect(await within(row()).findByText(/添付も変えられていたため、残す添付を今の添付に合わせました/)).toBeInTheDocument()
    expect(previewNames(row())).toEqual(['b.png', 'c.png'])

    await user.click(saveButton(row()))
    await acceptReplace(user)
    await waitFor(() => expect(aw.edits).toHaveLength(2))
    expect(aw.edits[1]?.body).toMatchObject({ attachment_ids: [11, 12] })
  })

  it('[K15] ほかで外された添付は、残す添付から消える。知らせは、読み込み直しても出る（保存するまで）', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B], 1)
    const box = await startEditing(user)
    await replaceText(user, box, '直した文')
    aw.changeAttachmentsExt(1, [A])

    await user.click(saveButton(row()))

    expect(await within(row()).findByText(/添付も変えられていたため/)).toBeInTheDocument()
    expect(previewNames(row())).toEqual(['a.png'])
    // 覚えてある編集中の文にも、合わせ直した組と知らせの印が入っている。
    const stored = JSON.stringify(Object.fromEntries(Object.entries(sessionStorage)))
    expect(stored).toContain('attachmentsChanged')
  })

  it('[K16] 本文だけが直されていて、添付は同じなら、「添付も変えられていた」は出さない', async () => {
    const user = userEvent.setup()
    const aw = await open([amk(1, [A, B], { body: '元の文' })])
    register(aw, [A, B], 1)
    const box = await startEditing(user)
    await replaceText(user, box, '私の文')
    // ほかの画面で、本文だけが直された。
    aw.changeAttachmentsExt(1, [A, B])
    const m = aw.w.find(1) as AMsg
    m.body = 'ほかの文'

    await user.click(saveButton(row()))

    expect(await within(row()).findByText(ET.CONFLICT)).toBeInTheDocument()
    expect(within(row()).queryByText(/添付も変えられていたため/)).not.toBeInTheDocument()
    expect(previewNames(row())).toEqual(['a.png', 'b.png'])
  })
})
