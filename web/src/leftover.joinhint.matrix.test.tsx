// L-11 の段 5「参加の手がかり」（決まり R7）：参加していない公開の列の「参加する」の枠に、
// 参加すれば欄に戻る物がある時だけ「書きかけは、参加すると元の欄に戻ります。」を出す。1 マス 1 本。名前の終わりの「/E4/S3」などが表のマス。「×」は起きないマス。
// 数える：本流と返信の入力欄の文・編集中の文・入力欄と編集の欄の添付（途中だったファイル・断られた行もふくむ）。
// 数えない：今開いている編集の欄の分・薄いメッセージ・行き場のなくなった文。
// 中身は、文ではなく添付だけを置く（今の枠は入力欄の文しか数えないため、添付だけの形で確かめる）。
import { act, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { discardSlot } from './lib/attachmentUploads.ts'
import { readMessageDraft, writeDraftBody, writeMessageDraft } from './lib/messageDrafts.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { flush, until } from './test/heldClock.ts'
import { json, returnToTab } from './test/helpers.tsx'
import { ch } from './test/editWorld.tsx'
import {
  EDIT,
  MAIN,
  NAME,
  POST,
  WS,
  attach,
  button,
  click,
  down,
  go,
  later,
  lineBack,
  login,
  lost,
  many,
  openThread,
  release,
  start,
  type,
} from './test/goneWorld.ts'
import {
  JOIN_HINT,
  JOIN_PATH,
  PUB_IN,
  NOT_JOINED,
  PUB_OUT,
  answerAndUpload,
  awayAndBack,
  failJoin,
  goneBox,
  goneDm,
  hintShown,
  joinBox,
  joinedElsewhere,
  leavePublic,
  pick,
  DM_HINT,
  remove,
  retry,
  rowText,
  unjoined,
} from './test/leftoverHints.tsx'
import {
  TEXT,
  THIN,
  answerPicker,
  answerFiles,
  channelsNotice,
  composer,
  countLogout,
  editBox,
  editRow,
  enter,
  expire,
  failUpload,
  failedThin,
  finishUpload,
  goTo,
  installLeftoverHooks,
  items,
  loading,
  loginAgain,
  loginScreen,
  openPicker,
  recheck,
  reload,
  removeButtons,
  retryButtons,
  shown,
  startEditing,
  tellLogout,
  tooBig,
  world,
} from './test/leftoverWorld.tsx'
import { invited, kickHere, noticeBox, reloadHere } from './test/leftoverRead.tsx'
import { T, mainRowWith, threadColumn } from './test/threadWorld.tsx'

installLeftoverHooks()
vi.setConfig({ testTimeout: 20_000 })

const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
const posting = () => FakeXHR.instances.length
const expectHint = () => expect(hintShown(JOIN_HINT), '参加の手がかりがない').toBe(true)
const expectNoHint = () => expect(hintShown(JOIN_HINT), '参加の手がかりが出ている').toBe(false)
// 欄のない画面には、見本の「×」も「もう一度」も出ない。
const expectNoPress = () => {
  expect(removeButtons()).toEqual([])
  expect(retryButtons()).toEqual([])
}
// 欄に戻っている：本流の欄に見本がある。
const expectInField = (name = NAME) => expect(remove(composer(), name)).not.toBeNull()
// 添付（終わった物、または途中の物）だけを本流の欄に置いて、参加していない形になる。
const withFile = (done = true) => unjoined(() => attach(done, composer()))
const respond = async (status: number, body: unknown, up: FakeXHR) => {
  up.respond(status, body as never)
  await flush(8)
  await later(600)
}
const join = async () => {
  await click(screen.getByRole('button', { name: '参加する' }))
  await later(600)
  await until(() => expect(joinBox()).toBeNull())
}

describe('E1〜E5 添付が入る・終わる・失敗・断り', () => {
  it('窓を開いている間に抜けて、選ぶ：入れ物へ入り、403 の行になっても手がかりの 1 文 /E1/S3', async () => {
    let input: HTMLInputElement | null = null
    await unjoined(async () => {
      input = await openPicker(composer())
    })
    expectNoHint()
    const up = await answerAndUpload(input as unknown as HTMLInputElement, 'late.png')
    expectHint()
    await respond(403, NOT_JOINED, up)
    expect(items()).toEqual(['late.png:failed'])
    expect(stored()).toContain(NOT_JOINED.message)
    expectHint()
    expectNoPress()
  })
  it('終わっても画面は変わらず、参加すると完了の見本 /E2/S3', async () => {
    await withFile(false)
    expectHint()
    const was = shown()
    await finishUpload()
    expect(shown()).toBe(was)
    await join()
    expect(items()).toEqual([`${NAME}:done`])
    expectInField()
    expect(retry(composer(), NAME)).toBeNull()
  })
  it('失敗しても画面は変わらず、参加すると「もう一度」つきの見本 /E3/S3', async () => {
    await withFile(false)
    expectHint()
    const was = shown()
    await failUpload()
    expect(shown()).toBe(was)
    await join()
    expect(retry(composer(), NAME)).not.toBeNull()
    expectInField()
  })
  it('もう書けない断り：行を覚えて、手がかりの 1 文 /E4/S3', async () => {
    await withFile(false)
    await respond(403, NOT_JOINED, FakeXHR.instances[0] as FakeXHR)
    expect(items()).toEqual([`${NAME}:failed`])
    expect(stored()).toContain(NOT_JOINED.message)
    expectHint()
    expectNoPress()
  })
  it('ほかの断り：断られた行も数えて、手がかりの 1 文 /E5/S3', async () => {
    await withFile(false)
    await respond(413, { code: 'attachment_too_large', message: '大きすぎます' }, FakeXHR.instances[0] as FakeXHR)
    expect(items()).toEqual([`${NAME}:refused`])
    expectHint()
    expectNoPress()
    await join()
    expect(remove(composer(), NAME)).not.toBeNull()
  })
})

describe('E6・E7・E8 「×」・枠の「閉じる」・削除', () => {
  it('起きない：参加していない画面に「×」「もう一度」はない × /E6/S3', async () => {
    let had: HTMLElement[] = []
    await unjoined(async () => {
      await attach(true, composer())
      const up = await pick(composer(), 'failed.png')
      up.respond(500, { code: 'internal', message: 'x' })
      await flush(8)
      had = [...removeButtons(), ...retryButtons()]
    })
    const was = items()
    expect(had).toHaveLength(3)
    expect(was).toEqual([`${NAME}:done`, 'failed.png:failed'])
    expectNoPress()
    for (const b of had) {
      await click(b)
    }
    expect(items()).toEqual(was)
  })
  it('別の会話の枠の「閉じる」は、その会話の分だけ。手がかりはそのまま /E7/S3', async () => {
    writeDraftBody(1, 9, '別の会話の書きかけ')
    const x = world()
    x.w.channels = [...x.w.channels, ch(9, 'other')]
    await start()
    await attach(true, composer())
    x.w.channels = [...PUB_OUT, ch(9, 'other')]
    await channelsNotice()
    x.w.removeChannel(9)
    await channelsNotice()
    await until(() => expect(screen.getByText('#other は削除されました')).toBeTruthy())
    await click(button(noticeBox('#other は削除されました'), '閉じる'))
    await later(300)
    expect(screen.queryByText('#other は削除されました')).toBeNull()
    expect(items()).toEqual([`${NAME}:done`])
    expectHint()
  })
  it('削除されると手がかりは消え、知らせに名前と理由 /E8/S3', async () => {
    const x = await withFile(false)
    await respond(403, NOT_JOINED, FakeXHR.instances[0] as FakeXHR)
    expectHint()
    x.w.removeChannel(7)
    await channelsNotice()
    await until(() => expect(screen.getByText('#secret は削除されました')).toBeTruthy())
    expect(noticeBox('#secret は削除されました').textContent).toContain(NAME)
    expect(noticeBox('#secret は削除されました').textContent).toContain(NOT_JOINED.message)
    expectNoHint()
  })
})

describe('E9 抜ける・戻る', () => {
  it('本流の欄の添付：抜けると参加していない形で、手がかりの 1 文 /E9/S1', async () => {
    await withFile()
    expectHint()
    expectNoPress()
    expect(items()).toEqual([`${NAME}:done`])
  })
  it('「参加する」を押すと欄に戻り、「入っていない」の理由は消える /E9/S3', async () => {
    await withFile(false)
    await respond(403, NOT_JOINED, FakeXHR.instances[0] as FakeXHR)
    expectHint()
    await join()
    expectInField()
    expect(rowText(composer(), NAME)).not.toContain(NOT_JOINED.message)
  })
  it('読み込み失敗の列の編集の添付：抜けると手がかりの 1 文 /E9/S8', async () => {
    const x = world()
    await start()
    await startEditing()
    await attach(true, editRow())
    await go(8)
    x.failOnce(MAIN, down)
    await go(7)
    await later(600)
    await until(() => expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeTruthy())
    x.failOnce(MAIN, down)
    x.w.channels = PUB_OUT
    await channelsNotice()
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
  })
  it('編集を読めない枠の添付：抜けると手がかりの 1 文 /E9/S9', async () => {
    const { x } = await enter(9)
    await leavePublic(x)
    expectHint()
    expect(editBox()).toBeNull()
  })
  it('出ていない会話から抜ける：開くと手がかりの 1 文 /E9/S12', async () => {
    const x = world()
    await start()
    await attach(true, composer())
    await go(8)
    x.w.channels = PUB_OUT
    await channelsNotice()
    expect(screen.queryByText('#secret から抜けました')).toBeNull()
    await go(7)
    await later(600)
    expectHint()
  })
  it('ログインし直した画面で抜ける：手がかりの 1 文 /E9/S18', async () => {
    const x = world()
    await start()
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await login()
    lineBack()
    await later(300)
    await attach(true, composer())
    await leavePublic(x)
    expectHint()
  })
  it('ログインの画面の間に抜ける：ログインのあとに手がかりの 1 文 /E9/S19', async () => {
    const x = world()
    await start()
    await attach(true, composer())
    await expire(x)
    x.w.channels = PUB_OUT
    await loginAgain()
    await later(600)
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
  })
  it('欄のない画面で編集を開いている：参加すると入力欄が出て、編集の欄はそのまま /E9/S20', async () => {
    const x = world()
    await start()
    await attach(true, composer())
    await startEditing()
    await leavePublic(x)
    x.w.on(JOIN_PATH, () => {
      x.w.channels = PUB_IN
      return new Response(null, { status: 204 })
    })
    expectHint()
    expect(editBox()?.value).toBe(EDIT)
    await join()
    expectInField()
    expect(editBox()?.value).toBe(EDIT)
  })
  it('ワークスペースの読み込み中に抜ける：読み終えると手がかりの 1 文 /E9/S22', async () => {
    const x = world()
    await start()
    await attach(true, composer())
    await goTo('/workspaces/new')
    const h = x.hold(WS)
    await goTo('/w/3/c/7')
    await until(() => expect(h.hit).toBe(true))
    await until(() => expect(loading().length).toBeGreaterThan(0))
    x.w.channels = PUB_OUT
    await release(() => h.go())
    await later(600)
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
  })
  it('確かめ直しの読み込み中に抜ける：読み終えると手がかりの 1 文 /E9/S23', async () => {
    const x = world()
    await start()
    countLogout()
    await attach(true, composer())
    const answer = await recheck(x)
    x.w.channels = PUB_OUT
    await answer()
    await later(600)
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
  })
})

describe('E11・E12 親が消える・外される・入り直す', () => {
  it('返信の欄の添付だけ：親が消えると記録へ移り、記録は数えないので手がかりは消える /E11/S3', async () => {
    const x = world()
    await start()
    await openThread(2)
    await attach(true)
    await leavePublic(x)
    expect(hintShown(JOIN_HINT, threadColumn()), '返信の列の手がかりがない').toBe(true)
    expectHint()
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    await until(() => expect(lost().flatMap((l) => l.files)).toContain(NAME))
    expectNoHint()
  })
  it('外される：退出の画面に名前と理由。「もう一度」はない /E12/S3', async () => {
    const x = await withFile(false)
    await respond(403, NOT_JOINED, FakeXHR.instances[0] as FakeXHR)
    expectHint()
    await kickHere(x)
    expect(shown()).toContain(NAME)
    expect(shown()).toContain(NOT_JOINED.message)
    expectNoPress()
  })
  it('入り直す：入っていない公開は手がかりの 1 文で、理由は覚えに残る /E12/S13', async () => {
    const x = await withFile(false)
    await respond(403, NOT_JOINED, FakeXHR.instances[0] as FakeXHR)
    await kickHere(x)
    await invited(x)
    x.w.channels = PUB_OUT
    await channelsNotice()
    await goTo('/w/3/c/7')
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
    expect(stored()).toContain(NOT_JOINED.message)
  })
})

describe('E15〜E18 期限切れ・読み込み直し・タブに戻る・移る', () => {
  it('期限切れ：同じ人が戻ると手がかりの 1 文 /E15/S3', async () => {
    const x = await withFile()
    await expire(x)
    expectNoHint()
    await loginAgain()
    await later(600)
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
  })
  it('読み込み直し：途中だった名前も数える。「もう一度」はない /E16/S3', async () => {
    await withFile(false)
    await reload()
    await later(600)
    expectHint()
    expectNoPress()
    expect(stored()).toContain(NAME)
  })
  it('タブに戻っても画面は同じ /E17/S3', async () => {
    await withFile()
    expectHint()
    const was = shown()
    await act(async () => void (await returnToTab()))
    await later(600)
    lineBack()
    await later(600)
    expect(shown()).toBe(was)
  })
  it('移って戻っても、手がかりの 1 文 /E18/S3', async () => {
    await withFile()
    await awayAndBack()
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
  })
})

describe('E19〜E22 送る・覚えに書けない・編集・薄', () => {
  it('前に送った返事が断りで届く：薄は数えず、残った添付の手がかりの 1 文 /E19/S3', async () => {
    const x = world()
    await start()
    await attach(true, composer())
    const h = x.hold(POST)
    await type(composer().querySelector('textarea') as HTMLElement, TEXT)
    await click(button(composer(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    const up = await pick(composer(), 'second.png')
    up.respond(201, { attachment: att(501, 'second.png', { size_bytes: 8 }) })
    await flush(8)
    await leavePublic(x)
    await release(() => h.go(() => json(403, NOT_JOINED)))
    await later(600)
    await until(() => expect(screen.getByText('送れなかったメッセージがあります。')).toBeTruthy())
    expectHint()
    expectNoPress()
  })
  it('覚えに書けない：控えから同じに手がかりの 1 文 /E20/S3', async () => {
    let restore = () => {}
    await unjoined(async () => {
      restore = breakStorage('attachment-drafts')
      await attach(true, composer())
    })
    expectHint()
    expect(stored()).not.toContain(NAME)
    restore()
  })
  it('「編集」を開いても手がかりはそのまま。開いている欄の文は数えない /E21/S3', async () => {
    await withFile()
    await startEditing()
    expect(editBox()?.value).toBe(EDIT)
    expectHint()
    // 本流の添付がなくなると、開いている編集の欄の文だけになる。欄に見えているので、数えない。
    await act(async () => discardSlot(1, '7', false))
    await flush(6)
    expect(editBox()?.value).toBe(EDIT)
    expectNoHint()
  })
  it('薄の「取り消す」は薄と薄の添付だけ。「戻す」はなく、残った添付の手がかりはそのまま /E22/S3', async () => {
    const x = world()
    await start()
    await attach(true, composer())
    await failedThin(x)
    const up = await pick(composer(), 'second.png')
    up.respond(201, { attachment: att(501, 'second.png', { size_bytes: 8 }) })
    await flush(8)
    await leavePublic(x)
    expect(screen.queryByRole('button', { name: '入力欄に戻す' })).toBeNull()
    await click(screen.getByRole('button', { name: '取り消す' }))
    await later(300)
    expect(screen.queryByText(THIN)).toBeNull()
    expect(items()).toEqual(['second.png:done'])
    expectHint()
  })
})

describe('E24・E25 理由が消える・古い分の返事', () => {
  it('参加すると欄に戻り、理由なし /E24/S3', async () => {
    const x = await withFile(false)
    await respond(403, NOT_JOINED, FakeXHR.instances[0] as FakeXHR)
    expectHint()
    await joinedElsewhere(x)
    expectInField()
    expect(rowText(composer(), NAME)).not.toContain(NOT_JOINED.message)
    expectNoHint()
  })
  it('見つからない列のあと招待されると欄に戻り、理由なし /E24/S5', async () => {
    const e = await enter(5, { done: false })
    await respond(404, { code: 'not_found', message: '見つかりません' }, FakeXHR.instances[0] as FakeXHR)
    e.x.rejoin()
    await e.release?.()
    lineBack()
    await later(600)
    await until(() => expect(composer()).toBeTruthy())
    expectInField()
    expect(rowText(composer(), NAME)).not.toContain('見つかりません')
  })
  it('古い分の返事が届いても、手がかりは変わらない /E25/S3', async () => {
    const x = await unjoined(() => attach(true, composer()), { messages: many() })
    expectHint()
    const h = x.hold(/^GET \/api\/workspaces\/3\/conversations\/7\/messages\?before=/)
    await click(screen.getByRole('button', { name: T.OLDER }))
    await release(() => h.go())
    await later(300)
    expect(() => mainRowWith('本文2')).not.toThrow()
    expectHint()
  })
})

describe('P5 参加の手がかり', () => {
  it('押す物は「参加する」だけ（手がかりに押す物はない） /P5/二重押し', async () => {
    await withFile()
    expectHint()
    expect(within(joinBox() as HTMLElement).getAllByRole('button').map((b) => b.textContent)).toEqual(['参加する'])
  })
  it('別のタブで参加すると、欄へ戻る /P5/ほかのタブ', async () => {
    const x = await withFile()
    expectHint()
    await joinedElsewhere(x)
    expectInField()
    expectNoHint()
  })
  it('「参加する」の返事を待つ間に添付が終わっても、参加すると完了の見本 /P5/同時(2人)', async () => {
    const x = await withFile(false)
    const h = x.hold(/^POST \/api\/workspaces\/3\/conversations\/7\/join$/)
    expectHint()
    await click(screen.getByRole('button', { name: '参加する' }))
    await finishUpload()
    await release(() => h.go())
    await later(600)
    await until(() => expect(joinBox()).toBeNull())
    expectInField()
    expect(retry(composer(), NAME)).toBeNull()
    expect(items()).toEqual([`${NAME}:done`])
  })
  it('つなぎ直しても手がかりは同じで、送り直しはしない /P5/通信のやり直し', async () => {
    await withFile()
    expectHint()
    const n = posting()
    lineBack()
    await later(600)
    expectHint()
    expect(posting()).toBe(n)
  })
  it('タブに戻る読み直しでも手がかりは同じ /P5/定期的な処理', async () => {
    await withFile()
    expectHint()
    const n = posting()
    await act(async () => void (await returnToTab()))
    await later(600)
    expectHint()
    expect(posting()).toBe(n)
  })
  it('何もない画面で、あとから窓の答えが着くと、その場で手がかりが出る /P5/遅れ', async () => {
    let input: HTMLInputElement | null = null
    await unjoined(async () => {
      input = await openPicker(composer())
    })
    expectNoHint()
    await answerPicker(input as unknown as HTMLInputElement, 'late.png')
    await later(300)
    expectHint()
  })
  it('参加の失敗では、手がかりは残る /P5/失敗', async () => {
    const x = await withFile()
    failJoin(x)
    await click(screen.getByRole('button', { name: '参加する' }))
    await later(600)
    expect(joinBox()).not.toBeNull()
    // 失敗の文は、参加の箱ではなく、上の知らせの枠に出る（L-203）。
    expect(document.querySelector('.away-notices')?.textContent).toContain('に入れませんでした。')
    expectHint()
  })
  it('中身が 0 になれば、手がかりは消える /P5/途中で状態が変わる', async () => {
    await withFile()
    expectHint()
    await act(async () => discardSlot(1, '7', false))
    await flush(6)
    expectNoHint()
  })
  it('移って戻っても同じ /P5/途中で離れる', async () => {
    await withFile()
    await awayAndBack()
    expectHint()
  })
  it('薄・行き場のなくなった文は数えず、断り 1 件だけでも出す /P5/境目', async () => {
    const x = world()
    await start()
    await failedThin(x)
    writeMessageDraft(1, 7, { ...readMessageDraft(1, 7), lostEdits: [{ messageId: 99, body: '消えた文' }] })
    const input = await openPicker(composer())
    await leavePublic(x)
    expectNoHint()
    await answerFiles(input, [tooBig('big.png')])
    await later(300)
    expect(items()).toEqual(['big.png:refused'])
    expectHint()
  })
  it('読み込み直しても、覚えから手がかりが出る /P5/読み込み直し', async () => {
    await withFile(false)
    await reloadHere()
    expectHint()
    expectNoPress()
  })
  it('ログイン切れの画面には出ず、入り直すと出る /P5/ログイン切れ', async () => {
    const x = await withFile()
    await expire(x)
    expect(document.querySelector('.join-box')).toBeNull()
    await loginAgain()
    await later(600)
    await until(() => expect(joinBox()).not.toBeNull())
    expectHint()
  })
})

describe('境目', () => {
  it('本流で開いている編集の欄の文は、スレッドの列の手がかりにも数えない', async () => {
    const x = world()
    await start()
    await openThread(2)
    await startEditing()
    await leavePublic(x)
    expect(editBox()?.value).toBe(EDIT)
    expect(document.querySelectorAll('.join-box')).toHaveLength(2)
    expectNoHint()
    // 返信の文が残っていれば、どちらの列にも出る。
    await act(async () => void writeDraftBody(1, { conversationId: 7, parentId: 2 }, '返信の書きかけ'))
    expect([...document.querySelectorAll('.join-box')].filter((b) => b.textContent?.includes(JOIN_HINT))).toHaveLength(2)
  })
  // 1 マスを 2 本に分ける（1 本の中で世界を 2 回作れないため）。
  it('文なし・添付だけでも、参加していない公開の手がかりを出す /B2', async () => {
    await withFile()
    expectHint()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
  })
  it('文なし・添付だけでも、相手がいない DM の手がかりを出す /B2', async () => {
    await goneDm(() => attach(true, composer()))
    expect(hintShown(DM_HINT), '相手がいない DM の手がかりがない').toBe(true)
    expect(goneBox()).not.toBeNull()
  })
})
