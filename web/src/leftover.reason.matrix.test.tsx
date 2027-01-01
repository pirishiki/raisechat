// L-11 の段 3「『もう書けない』行と理由」（決まり R5・R13）の 94 マス。1 マス 1 本。名前の終わりの「/E4/S1」「/P3/二重押し」「/B11」が表のマス。
// 「×」の付く本は起きないマスで、一覧に書いた順番を当てて「変わらない」を見る。そのあとの 2 本（T1・T12）は段 5 の時系列（マスの数には入れない）。
// 行の決まり：404・410・403・409（DM の相手がいない）で断られた添付は、見本に失敗の形で残し、理由を持つ。理由は覚える。
// 当てはまらなくなった理由は「アップロードできませんでした。もう一度試してください。」に替える。行き場のない記録へ移す時は理由も持つ。
// テストが置いた形（一覧に文がないもの）：理由の文はサーバーの返事の文。行はその添付の「×」と同じ li、記録は同じ枠の中に、名前と理由が出る。
import { reasonRowOf } from './test/attachWorld.tsx'
import { act, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MSG_NETWORK, MSG_SERVER, MSG_TOO_MANY } from './lib/attachmentUploads.ts'
import { writeDraftBody } from './lib/messageDrafts.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { push } from './test/editWorld.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { flush, until } from './test/heldClock.ts'
import { browserPush, returnToTab } from './test/helpers.tsx'
import {
  C7,
  EDIT,
  NAME,
  WS,
  button,
  click,
  closeThread,
  general,
  go,
  later,
  lineBack,
  many,
  offline,
  openThread,
  release,
  secret,
  start,
  threadBox,
  type,
  type X,
} from './test/goneWorld.ts'
import {
  TEXT,
  THIN,
  answerPicker,
  backToChannel,
  channelsNotice,
  composer,
  countLogout,
  draftOf,
  editBox,
  editItems,
  editRow,
  enter,
  expire,
  failedThin,
  goTo,
  installLeftoverHooks,
  items,
  loading,
  loginAgain,
  loginScreen,
  mainBox,
  openPicker,
  reload,
  retryButtons,
  shown,
  startEditing,
  tellLogout,
  world,
  xhr,
  type Entered,
} from './test/leftoverWorld.tsx'
import { T, threadColumn } from './test/threadWorld.tsx'

installLeftoverHooks()

// ---- 断り（サーバーの返事。文は server/internal/httpapi と同じ） ----

type Refusal = { status: number; code: string; message: string }
const DELETED: Refusal = { status: 410, code: 'channel_deleted', message: 'このチャンネルは削除されました' }
const NOT_JOINED: Refusal = { status: 403, code: 'not_joined', message: 'このチャンネルに入っていません' }
const PARTNER: Refusal = { status: 409, code: 'dm_partner_gone', message: 'この人はワークスペースにいません。送れませんでした。' }
const RETRY_TEXT = 'アップロードできませんでした。もう一度試してください。'
// 「もう一度」のボタンがない行・枠に出す文（Q-1086）。
const FAILED_ONLY = 'アップロードできませんでした。'

// ---- 手伝い ----

const PUB_OUT = [general, { ...secret, is_private: false, joined: false }]
const PUB_IN = [general, { ...secret, is_private: false, joined: true }]
const leavePublic = async (x: X) => {
  x.w.channels = PUB_OUT
  await channelsNotice()
}
const joinPublic = async (x: X) => {
  x.w.channels = PUB_IN
  await channelsNotice()
}

// 📎で 1 つ選び、そのアップロードを返す。
async function pick(scope: HTMLElement, name = NAME): Promise<FakeXHR> {
  const n = FakeXHR.instances.length
  await answerPicker(await openPicker(scope), name)
  await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
  return FakeXHR.instances[n] as FakeXHR
}
async function refuse(up: FakeXHR, r: Refusal) {
  up.respond(r.status, { code: r.code, message: r.message })
  await flush(8)
  await later(600)
}
const finish = async (up: FakeXHR, id = 500, name = NAME) => {
  up.respond(201, { attachment: att(id, name, { size_bytes: 8 }) })
  await flush(8)
}

const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
const storedSlots = () => sessionStorage.getItem('raisechat:attachment-drafts:1') ?? ''
const removeButton = (name = NAME) => screen.queryByRole('button', { name: `${name} を外す` })
const retryButton = (name = NAME) => screen.queryByRole('button', { name: `${name} をもう一度アップロード` })
const rowText = (name = NAME) => {
  expect(removeButton(name), `${name} の見本がない`).toBeTruthy()
  return reasonRowOf(name)?.textContent ?? ''
}
const sendDisabled = () => button(composer(), '送信').hasAttribute('disabled')
const saveDisabled = () => button(editRow(), '保存').getAttribute('aria-disabled')

// 理由と「もう一度」「×」のある行。
function expectReasonRow(r: Refusal, name = NAME) {
  expect(rowText(name)).toContain(r.message)
  expect(retryButton(name)).not.toBeNull()
}
// 理由が当てはまらなくなった行。
function expectReplaced(r: Refusal, name = NAME) {
  expect(rowText(name)).toContain(RETRY_TEXT)
  expect(rowText(name)).not.toContain(r.message)
  expect(retryButton(name)).not.toBeNull()
}
// 読み込み直したあとの行：名前・理由・「×」だけ。
function expectReloadedRow(r: Refusal, name = NAME) {
  expect(rowText(name)).toContain(name)
  expect(rowText(name)).toContain(r.message)
  expect(retryButton(name)).toBeNull()
}

// 「行き場のなくなった文」の枠。
const frames = () => screen.queryAllByText(T.DELETED_NOTICE).map((p) => p.closest('.channel-notice') as HTMLElement)
const frameText = (f: HTMLElement) => (f.textContent ?? '') + [...f.querySelectorAll('textarea')].map((t) => t.value).join('|')
function expectLost(r: Refusal, name = NAME) {
  expect(frames()).toHaveLength(1)
  const text = frameText(frames()[0] as HTMLElement)
  expect(text).toContain(name)
  expect(text).toContain(r.message)
}
function expectLostWithoutReason(r: Refusal, name = NAME) {
  expect(frames()).toHaveLength(1)
  const text = frameText(frames()[0] as HTMLElement)
  expect(text).toContain(name)
  expect(text).not.toContain(r.message)
}

// 返信の欄に断られた行を作り、親が消えて記録へ移る。
async function lostThread(r: Refusal = DELETED, x: X = world()) {
  await start()
  await openThread(2)
  await type(threadBox(), TEXT)
  await refuse(await pick(threadColumn()), r)
  expect(rowText()).toContain(r.message)
  x.w.deleteExt(2)
  lineBack()
  await later(600)
  await until(() => expect(frames()).toHaveLength(1))
  return x
}
// 編集の欄に断られた行を作り、そのメッセージが消えて記録へ移る。
async function addLostEdit(x: X, n: number, r: Refusal = DELETED, name = NAME) {
  const had = frames().length
  await startEditing(n)
  await refuse(await pick(editRow(), name), r)
  expect(rowText(name)).toContain(r.message)
  x.w.deleteExt(n)
  lineBack()
  await later(600)
  await until(() => expect(frames()).toHaveLength(had + 1))
}
async function lostEdit(r: Refusal = DELETED, x: X = world(), n = 5) {
  await start()
  await addLostEdit(x, n, r)
  return x
}
// 参加していない公開で開いた編集の欄（S20）に、断られた行を作る。
async function outEdit(r: Refusal = NOT_JOINED) {
  const e = await enter(20)
  await refuse(await pick(editRow(), 'e.png'), r)
  expectReasonRow(r, 'e.png')
  return e.x
}
// 添付だけを置いて、返事の前にほかの会話へ移り、公開から抜けた形にして断る。
async function awayRefused(x: X, up: FakeXHR) {
  await go(8)
  await leavePublic(x)
  await refuse(up, NOT_JOINED)
  expect(storedSlots()).toContain(NOT_JOINED.message)
}

// 古いメッセージの編集の欄を出す（もう出ていれば何もしない。まだなら古い分を読む）。
async function showOldEdit() {
  await later(600)
  const older = screen.queryByRole('button', { name: T.OLDER })
  if (editBox() === null && older !== null) {
    await click(older)
  }
  await until(() => expect(editBox()).not.toBeNull())
}

// DM の相手が去る・戻る。
const partner = async (dm: { partnerActive: boolean }, active: boolean) => {
  dm.partnerActive = active
  push({ type: 'members', workspace_id: 3 })
  await later(600)
}

describe('E2・E3・E5：欄のない画面で開いた編集の欄', () => {
  it('完了の見本になる /E2/S20', async () => {
    await enter(20)
    const up = await pick(editRow(), 'e.png')
    await finish(up, 501, 'e.png')
    expect(editItems(5)).toEqual(['e.png:done'])
    expect(removeButton('e.png')).not.toBeNull()
    expect(retryButton('e.png')).toBeNull()
  })
  it('失敗の見本と「もう一度」が出て、保存できない /E3/S20', async () => {
    await enter(20)
    const up = await pick(editRow(), 'e.png')
    up.respond(500, { code: 'internal', message: 'x' })
    await flush(8)
    expect(rowText('e.png')).toContain(MSG_SERVER)
    expect(retryButton('e.png')).not.toBeNull()
    expect(saveDisabled()).toBe('true')
  })
  it('大きさなどの断りは、断られた行になる /E5/S20', async () => {
    await enter(20)
    const up = await pick(editRow(), 'e.png')
    up.respond(413, { code: 'attachment_too_large', message: '大きすぎます' })
    await flush(8)
    expect(editItems(5)).toEqual(['e.png:refused'])
    expect(rowText('e.png')).toContain('大きすぎます')
    expect(retryButton('e.png')).toBeNull()
    expect(saveDisabled()).toBeNull()
  })
})

describe('E4 もう書けない', () => {
  it('入力欄：見本を残し、理由・「もう一度」・「×」。送れず、理由を覚える /E4/S1', async () => {
    world()
    await start()
    await type(mainBox() as HTMLElement, TEXT)
    await refuse(await pick(composer()), DELETED)
    expectReasonRow(DELETED)
    expect(sendDisabled()).toBe(true)
    expect(storedSlots()).toContain(DELETED.message)
    await click(removeButton() as HTMLElement)
    expect(sendDisabled()).toBe(false)
    expect(storedSlots()).not.toContain(DELETED.message)
  })
  it('編集の欄：見本を残し、理由・「もう一度」・「×」。保存できず、理由を覚える /E4/S2', async () => {
    world()
    await start()
    await startEditing()
    await refuse(await pick(editRow()), DELETED)
    expectReasonRow(DELETED)
    expect(saveDisabled()).toBe('true')
    expect(storedSlots()).toContain(DELETED.message)
  })
  it('欄のない画面の編集の欄：403 の理由の行が残り、理由を覚える /E4/S20', async () => {
    await outEdit(NOT_JOINED)
    expect(saveDisabled()).toBe('true')
    expect(storedSlots()).toContain(NOT_JOINED.message)
  })

  const comeToField = async (s: number, e: Entered) => {
    if (s === 19) {
      await loginAgain()
      await backToChannel()
    } else if (s === 22 || s === 23) {
      await e.release?.()
      await later(600)
    } else {
      await backToChannel()
    }
    await until(() => expect(mainBox()).not.toBeNull())
    await later(300)
  }
  it.each([
    ['S12', 12],
    ['S15', 15],
    ['S19', 19],
    ['S22', 22],
    ['S23', 23],
  ] as const)('今の画面は変わらず、理由を覚え、欄へ戻ると理由の行 /E4/%s', async (_n, s) => {
    const e = await enter(s, { done: false })
    const was = shown()
    // S22：断られると、止めてある途中の読みを捨てて一覧を読み直す（R5）。画面を読み込み中のままにするため、読み直しも止める。
    const again = s === 22 ? e.x.hold(WS) : null
    await refuse(xhr(), DELETED)
    expect(shown()).toBe(was)
    expect(storedSlots()).toContain(DELETED.message)
    if (again !== null) {
      expect(again.hit, '断りのあとに一覧を読み直していない').toBe(true)
      await release(() => again.go())
    }
    await comeToField(s, e)
    expectReasonRow(DELETED)
  })
  it('知らせより先に断りが着いても、行の名前と理由は残さない /E4/S18', async () => {
    const x = world()
    await start()
    await type(mainBox() as HTMLElement, TEXT)
    const up = await pick(composer())
    countLogout()
    await refuse(up, DELETED)
    expectReasonRow(DELETED)
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await loginAgain()
    await backToChannel()
    expect(removeButton()).toBeNull()
    expect(stored()).not.toContain(NAME)
    expect(stored()).not.toContain(DELETED.message)
  })
})

describe('E6 「×」「もう一度」', () => {
  // 「もう一度」は進み具合になって 1 本だけ送り直し、また断られたら理由の行。「×」で行と覚えた理由が消える。
  const pressBoth = async (r: Refusal, name: string) => {
    expectReasonRow(r, name)
    const n = FakeXHR.instances.length
    await click(retryButton(name) as HTMLElement)
    await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
    expect(rowText(name)).not.toContain(r.message)
    expect(retryButton(name)).toBeNull()
    await refuse(FakeXHR.instances[n] as FakeXHR, r)
    expectReasonRow(r, name)
    await click(removeButton(name) as HTMLElement)
    expect(removeButton(name)).toBeNull()
    expect(storedSlots()).not.toContain(r.message)
    expect(storedSlots()).not.toContain(name)
  }
  it('入力欄 /E6/S1', async () => {
    world()
    await start()
    await refuse(await pick(composer()), DELETED)
    await pressBoth(DELETED, NAME)
  })
  it('編集の欄 /E6/S2', async () => {
    world()
    await start()
    await startEditing()
    await refuse(await pick(editRow()), DELETED)
    await pressBoth(DELETED, NAME)
  })
  it('ログインし直した画面の入力欄 /E6/S18', async () => {
    await enter(18, { done: false })
    await refuse(xhr(), DELETED)
    await pressBoth(DELETED, NAME)
  })
  it('欄のない画面の編集の欄 /E6/S20', async () => {
    await outEdit(NOT_JOINED)
    await pressBoth(NOT_JOINED, 'e.png')
  })
})

describe('E7 枠の「閉じる」', () => {
  const closeFrame = async () => {
    await click(button(frames()[0] as HTMLElement, '閉じる'))
    await later(300)
    expect(frames()).toHaveLength(0)
    expect(shown()).not.toContain(DELETED.message)
    expect(stored()).not.toContain(DELETED.message)
    expect(stored()).not.toContain(NAME)
  }
  it('親が消えた記録の「閉じる」で、理由の行も消える /E7/S7', async () => {
    await lostThread()
    expectLost(DELETED)
    await closeFrame()
  })
  it('消されたメッセージの記録の「閉じる」で、理由の行も消える /E7/S10', async () => {
    await lostEdit()
    expectLost(DELETED)
    await closeFrame()
  })
  it('別の会話の知らせの「閉じる」は、この編集の欄の理由の行を変えない /E7/S20', async () => {
    const x = await outEdit(NOT_JOINED)
    x.w.channels = [...PUB_OUT, { ...secret, id: 9, name: 'other' }]
    await channelsNotice()
    // 9 番の書きかけを覚えてから消すと、「#other は削除されました」の枠が出る。
    act(() => void writeDraftBody(1, 9, '別の会話の書きかけ'))
    await channelsNotice()
    x.w.removeChannel(9)
    x.w.channels = PUB_OUT
    await channelsNotice()
    await until(() => expect(screen.getByText('#other は削除されました')).toBeTruthy())
    await click(button(screen.getByText('#other は削除されました').closest('.channel-notice') as HTMLElement, '閉じる'))
    await later(300)
    expect(screen.queryByText('#other は削除されました')).toBeNull()
    expectReasonRow(NOT_JOINED, 'e.png')
    expect(storedSlots()).toContain(NOT_JOINED.message)
  })
})

describe('E9 抜ける・戻る', () => {
  it('編集中に公開から抜ける：欄は開いたままで、「もう一度」は 403 の理由の行になり、理由を覚える /E9/S2', async () => {
    const x = world()
    await start()
    await startEditing()
    const up = await pick(editRow())
    up.respond(500, { code: 'internal', message: 'x' })
    await flush(8)
    await leavePublic(x)
    expect(editBox()?.value).toBe(EDIT)
    const n = FakeXHR.instances.length
    await click(retryButton() as HTMLElement)
    await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
    await refuse(FakeXHR.instances[n] as FakeXHR, NOT_JOINED)
    expectReasonRow(NOT_JOINED)
    expect(saveDisabled()).toBe('true')
    expect(storedSlots()).toContain(NOT_JOINED.message)
  })
  it('親が消えた記録は、抜けて戻っても名前と理由が残る /E9/S7', async () => {
    const x = await lostThread()
    await leavePublic(x)
    await joinPublic(x)
    expectLost(DELETED)
  })
  it('消されたメッセージの記録は、抜けて戻っても名前と理由が残る /E9/S10', async () => {
    const x = await lostEdit()
    await leavePublic(x)
    await joinPublic(x)
    expectLost(DELETED)
  })
})

describe('E10 DM の相手の出入り', () => {
  it('返信の記録の理由は、相手が戻ると消える。名前は残る /E10/S7', async () => {
    const dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await openThread(2)
    await type(threadBox(), TEXT)
    const up = await pick(threadColumn())
    await partner(dm, false)
    await refuse(up, PARTNER)
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    await until(() => expect(frames()).toHaveLength(1))
    expectLost(PARTNER)
    await partner(dm, true)
    expectLostWithoutReason(PARTNER)
  })
  it('読めない枠の編集の行の理由は、相手が戻ると消える。名前は残る /E10/S9', async () => {
    const dm = { partnerActive: true }
    const x = world({ dm, messages: many() })
    await start()
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(screen.getByText('本文2')).toBeTruthy())
    await startEditing(2)
    const up = await pick(editRow())
    await partner(dm, false)
    await refuse(up, PARTNER)
    await go(8)
    x.failOnce(new RegExp(`^GET ${C7}/2$`))
    await go(7)
    await until(() => expect(screen.getByText('編集中の文がありますが、メッセージを読み込めませんでした。')).toBeTruthy())
    expect(storedSlots()).toContain(PARTNER.message)
    await partner(dm, true)
    expect(storedSlots()).not.toContain(PARTNER.message)
    expect(storedSlots()).toContain(NAME)
  })
  it('消されたメッセージの記録の理由は、相手が戻ると消える。名前は残る /E10/S10', async () => {
    const dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await startEditing(5)
    const up = await pick(editRow())
    await partner(dm, false)
    await refuse(up, PARTNER)
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    await until(() => expect(frames()).toHaveLength(1))
    expectLost(PARTNER)
    await partner(dm, true)
    expectLostWithoutReason(PARTNER)
  })
})

describe('E11 親・相手が消える', () => {
  it('親が消える：返信の欄の行は、名前と理由が記録へ移る /E11/S1', async () => {
    await lostThread()
    expectLost(DELETED)
    expect(items('7/2')).toEqual([])
  })
  it('記録の枠を出したまま次の編集が消される：理由つきの記録が足される /E11/S10', async () => {
    const x = await lostEdit()
    await addLostEdit(x, 4, DELETED, 'b.png')
    const all = frames().map(frameText)
    expect(all.filter((t) => t.includes(NAME) && t.includes(DELETED.message))).toHaveLength(1)
    expect(all.filter((t) => t.includes('b.png') && t.includes(DELETED.message))).toHaveLength(1)
  })
})

describe('E15 ログインが切れて入り直す', () => {
  const again = async (x: X) => {
    await expire(x)
    expect(shown()).not.toContain(DELETED.message)
    await loginAgain()
    await backToChannel()
    await later(600)
  }
  it('親が消えた記録の名前と理由が残る /E15/S7', async () => {
    const x = await lostThread()
    await again(x)
    expectLost(DELETED)
  })
  it('消されたメッセージの記録の名前と理由が残る /E15/S10', async () => {
    const x = await lostEdit()
    await again(x)
    expectLost(DELETED)
  })
  it('欄のない画面の編集の行の理由が残る /E15/S20', async () => {
    const x = await outEdit(NOT_JOINED)
    await expire(x)
    await loginAgain()
    await goTo('/w/3/c/7')
    await until(() => expect(editBox()).not.toBeNull())
    expectReasonRow(NOT_JOINED, 'e.png')
  })
})

describe('E16 読み込み直し', () => {
  it('入力欄：名前・理由・「×」だけで、送信を止めない /E16/S1', async () => {
    world()
    await start()
    await type(mainBox() as HTMLElement, TEXT)
    await refuse(await pick(composer()), DELETED)
    await reload()
    expectReloadedRow(DELETED)
    expect(sendDisabled()).toBe(false)
  })
  it('編集の欄：名前・理由・「×」だけで、保存を止めない /E16/S2', async () => {
    world()
    await start()
    await startEditing()
    await refuse(await pick(editRow()), DELETED)
    await reload()
    await until(() => expect(editBox()).not.toBeNull())
    expectReloadedRow(DELETED)
    expect(saveDisabled()).toBeNull()
  })
  it('親が消えた記録の名前と理由が残る /E16/S7', async () => {
    await lostThread()
    await reload()
    expectLost(DELETED)
  })
  it('読めない枠の編集の行は、読み込み直すと名前・理由・「×」 /E16/S9', async () => {
    await enter(9, { done: false, before: () => refuse(xhr(), DELETED) })
    await reload()
    await showOldEdit()
    expectReloadedRow(DELETED)
  })
  it('消されたメッセージの記録の名前と理由が残る /E16/S10', async () => {
    await lostEdit()
    await reload()
    expectLost(DELETED)
  })

  // 返事の前に状態になって断られ、読み込み直して欄を開く。
  it.each([
    ['S12', 12],
    ['S15', 15],
    ['S18', 18],
    ['S19', 19],
    ['S22', 22],
    ['S23', 23],
  ] as const)('出ていない間に断られた行は、読み込み直すと名前・理由・「×」 /E16/%s', async (_n, s) => {
    let me: X['w']['me'] = null
    const e = await enter(s, { done: false, onWorld: (x) => (me = x.w.me) })
    await refuse(xhr(), DELETED)
    await e.release?.()
    // S19：ほかのタブで入り直したあとの読み込み直し。
    e.x.w.me = me
    await reload()
    expectReloadedRow(DELETED)
    expect(sendDisabled()).toBe(false)
  })
  it('欄のない画面の編集の行は、読み込み直すと名前・理由・「×」 /E16/S20', async () => {
    await outEdit(NOT_JOINED)
    await reload()
    await until(() => expect(editBox()).not.toBeNull())
    expectReloadedRow(NOT_JOINED, 'e.png')
  })
})

describe('E17 タブに戻る・読み直し', () => {
  const comeBackToTab = async () => {
    await act(async () => void (await returnToTab()))
    lineBack()
    await later(600)
  }
  it('親が消えた記録は、名前と理由のまま /E17/S7', async () => {
    await lostThread()
    await comeBackToTab()
    expectLost(DELETED)
  })
  it('消されたメッセージの記録は、名前と理由のまま /E17/S10', async () => {
    await lostEdit()
    await comeBackToTab()
    expectLost(DELETED)
  })
  it('欄のない画面の編集の行は、理由のまま（入っていないままなので消さない） /E17/S20', async () => {
    await outEdit(NOT_JOINED)
    await comeBackToTab()
    expectReasonRow(NOT_JOINED, 'e.png')
  })
})

describe('E18 移る', () => {
  it('スレッドを閉じても、記録は本流の枠に名前と理由で出る /E18/S7', async () => {
    await lostThread()
    await closeThread()
    await later(300)
    expectLost(DELETED)
  })
  it('消されたメッセージの記録は、移って戻っても名前と理由 /E18/S10', async () => {
    await lostEdit()
    await go(8)
    await go(7)
    await later(300)
    expectLost(DELETED)
  })
  it('欄のない画面の編集の行は、移って戻っても理由の行 /E18/S20', async () => {
    await outEdit(NOT_JOINED)
    await go(8)
    await go(7)
    await until(() => expect(editBox()).not.toBeNull())
    expectReasonRow(NOT_JOINED, 'e.png')
  })
})

describe('E19 送信・保存', () => {
  it('返事待ちの返信が親なしで断られる：文も、欄の行の名前と理由も記録へ /E19/S7', async () => {
    const x = world()
    await start()
    await openThread(2)
    await type(threadBox(), TEXT)
    const h = x.hold(new RegExp(`^POST ${C7}(/2/replies)?$`))
    await click(button(threadColumn(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    await refuse(await pick(threadColumn()), DELETED)
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    await release(() => h.go())
    await later(600)
    const all = frames().map(frameText)
    expect(all.some((t) => t.includes(TEXT)), '送った返信の文が記録にない').toBe(true)
    expect(all.some((t) => t.includes(NAME) && t.includes(DELETED.message)), `記録に名前と理由がない：${all.join(' / ')}`).toBe(true)
  })
  it('入力欄から送っても、消されたメッセージの記録の名前と理由は変わらない /E19/S10', async () => {
    const x = await lostEdit()
    await type(mainBox() as HTMLElement, THIN)
    await click(button(composer(), '送信'))
    await later(600)
    expect(x.w.calls.some((c) => c.method === 'POST' && c.path === C7)).toBe(true)
    expectLost(DELETED)
  })
})

describe('E20 覚えに書けない', () => {
  it('欄のない画面の編集の行は、ページの中の控えから理由の行が出る /E20/S20', async () => {
    await enter(20)
    breakStorage('attachment-drafts')
    await refuse(await pick(editRow(), 'e.png'), NOT_JOINED)
    expectReasonRow(NOT_JOINED, 'e.png')
    expect(shown()).toContain('書きかけを覚えておけません')
    await go(8)
    await go(7)
    await until(() => expect(editBox()).not.toBeNull())
    expectReasonRow(NOT_JOINED, 'e.png')
  })
})

describe('E21 編集を始める・やめる', () => {
  it('別の「編集」を始めても、記録の名前と理由は変わらない /E21/S10', async () => {
    await lostEdit()
    await startEditing(4)
    expect(editBox()).not.toBeNull()
    expectLost(DELETED)
  })
  it('「キャンセル」で、理由の行と覚えた理由が消える /E21/S20', async () => {
    await outEdit(NOT_JOINED)
    await click(button(editRow(), 'キャンセル'))
    await later(300)
    expect(removeButton('e.png')).toBeNull()
    expect(editItems(5)).toEqual([])
    expect(storedSlots()).not.toContain(NOT_JOINED.message)
    expect(storedSlots()).not.toContain('e.png')
  })
})

describe('E22 薄いメッセージの操作', () => {
  it('薄を「取り消す」しても、記録の名前と理由は変わらない /E22/S10', async () => {
    const x = world()
    await start()
    await failedThin(x)
    await addLostEdit(x, 5)
    await click(button(document.body, '取り消す'))
    await later(300)
    expect(draftOf(7).pending ?? null).toBeNull()
    expectLost(DELETED)
  })
  it('欄のない画面で薄を「取り消す」しても、編集の理由の行は変わらない /E22/S20', async () => {
    let x0: X | null = null
    await enter(20, { onWorld: (x) => (x0 = x), before: () => failedThin(x0 as unknown as X) })
    await refuse(await pick(editRow(), 'e.png'), NOT_JOINED)
    await click(button(document.body, '取り消す'))
    await later(300)
    expect(draftOf(7).pending ?? null).toBeNull()
    expectReasonRow(NOT_JOINED, 'e.png')
  })
})

describe('E24 理由が当てはまらなくなる', () => {
  // 入っていないと断られたが、一覧を読むと入っている（断られてから入り直した）。
  it('入力欄：理由を「もう一度試してください。」に替え、ひとりでに送らない /E24/S1', async () => {
    world()
    await start()
    const up = await pick(composer())
    const n = FakeXHR.instances.length
    await refuse(up, NOT_JOINED)
    expectReplaced(NOT_JOINED)
    expect(removeButton()).not.toBeNull()
    expect(FakeXHR.instances).toHaveLength(n)
  })
  it('編集の欄：理由を替える /E24/S2', async () => {
    world()
    await start()
    await startEditing()
    await refuse(await pick(editRow()), NOT_JOINED)
    expectReplaced(NOT_JOINED)
  })
  it('返信の記録の理由の行は、入り直すと消える。名前と枠は残る /E24/S7', async () => {
    const x = world()
    await start()
    await openThread(2)
    await type(threadBox(), TEXT)
    const up = await pick(threadColumn())
    await leavePublic(x)
    await refuse(up, NOT_JOINED)
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    await until(() => expect(frames()).toHaveLength(1))
    expectLost(NOT_JOINED)
    await joinPublic(x)
    expectLostWithoutReason(NOT_JOINED)
  })
  it('読めない枠の編集の行は、入り直すと理由を替え、欄に戻ると「もう一度」 /E24/S9', async () => {
    let x0: X | null = null
    await enter(9, {
      done: false,
      onWorld: (x) => (x0 = x),
      before: async () => {
        await leavePublic(x0 as unknown as X)
        await refuse(xhr(), NOT_JOINED)
      },
    })
    expect(storedSlots()).toContain(NOT_JOINED.message)
    await joinPublic(x0 as unknown as X)
    expect(storedSlots()).not.toContain(NOT_JOINED.message)
    // 枠の中は読むだけなので、替えた文だけを出し、「もう一度」は出さない（段 4）。
    expect([...document.querySelectorAll('.leftover-reason')].map((p) => p.textContent)).toEqual([`${NAME}：${FAILED_ONLY}`])
    expect(retryButton()).toBeNull()
    await click(screen.getByRole('button', { name: 'もう一度試す' }))
    await showOldEdit()
    expectReplaced(NOT_JOINED)
  })
  it('消されたメッセージの記録の理由の行は、入り直すと消える /E24/S10', async () => {
    const x = world()
    await start()
    await startEditing(5)
    const up = await pick(editRow())
    await leavePublic(x)
    await refuse(up, NOT_JOINED)
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    await until(() => expect(frames()).toHaveLength(1))
    expectLost(NOT_JOINED)
    const close = button(frames()[0] as HTMLElement, '閉じる')
    await joinPublic(x)
    expectLostWithoutReason(NOT_JOINED)
    // 枠は作り直さない（押そうとしているボタンが替わらない。R13）。
    expect(button(frames()[0] as HTMLElement, '閉じる')).toBe(close)
  })
  it('出ていない会話の添付だけの行も、入り直した一覧で理由を替える /E24/S12', async () => {
    const x = world()
    await start()
    await awayRefused(x, await pick(composer()))
    await joinPublic(x)
    expect(storedSlots()).not.toContain(NOT_JOINED.message)
    await go(7)
    expectReplaced(NOT_JOINED)
  })
  it('ログインし直した画面でも、出ていない会話の行の理由を替える /E24/S18', async () => {
    const { x } = await enter(18, { done: false })
    await awayRefused(x, xhr())
    await joinPublic(x)
    expect(storedSlots()).not.toContain(NOT_JOINED.message)
    await go(7)
    expectReplaced(NOT_JOINED)
  })
  it('ログインの画面の間に入り直した：ログインして一覧を読むと理由を替える /E24/S19', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    await awayRefused(x, up)
    await expire(x)
    x.w.channels = PUB_IN
    await loginAgain()
    await backToChannel()
    expect(storedSlots()).not.toContain(NOT_JOINED.message)
    expectReplaced(NOT_JOINED)
  })
  it('欄のない画面の編集の行は、参加すると理由を替える /E24/S20', async () => {
    const x = await outEdit(NOT_JOINED)
    await joinPublic(x)
    await later(300)
    expectReplaced(NOT_JOINED, 'e.png')
  })
  it('ワークスペースを読んでいる間に入り直した：読めたら理由を替える /E24/S22', async () => {
    const x = world()
    await start()
    await awayRefused(x, await pick(composer()))
    await goTo('/workspaces/new')
    x.w.channels = PUB_IN
    const h = x.hold(WS)
    await browserPush('/w/3/c/7')
    await flush(10)
    await until(() => expect(h.hit).toBe(true))
    await until(() => expect(loading().length).toBeGreaterThan(0))
    await release(() => h.go())
    await later(600)
    expect(storedSlots()).not.toContain(NOT_JOINED.message)
    expectReplaced(NOT_JOINED)
  })
  it('確かめ直しの読み込みの間に入り直した：読めたら理由を替える /E24/S23', async () => {
    let x0: X | null = null
    const e = await enter(23, {
      done: false,
      onWorld: (x) => (x0 = x),
      before: async () => {
        await leavePublic(x0 as unknown as X)
        await refuse(xhr(), NOT_JOINED)
        expect(storedSlots()).toContain(NOT_JOINED.message)
      },
    })
    e.x.w.channels = PUB_IN
    await e.release?.()
    await later(600)
    await until(() => expect(mainBox()).not.toBeNull())
    await later(300)
    expectReplaced(NOT_JOINED)
  })
})

describe('E25 古い分の読み込みの返事', () => {
  it('記録を出したまま古い分を読んでも、名前と理由は変わらない /E25/S10', async () => {
    await lostEdit(DELETED, world({ messages: many() }), 58)
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(screen.getByText('本文2')).toBeTruthy())
    await later(300)
    expectLost(DELETED)
  })
  it('欄のない画面の編集中に古い分を読んでも、理由の行は変わらない /E25/S20', async () => {
    const x = world({ messages: many() })
    await start()
    await startEditing(58)
    await leavePublic(x)
    await refuse(await pick(editRow(), 'e.png'), NOT_JOINED)
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(screen.getByText('本文2')).toBeTruthy())
    await later(300)
    expectReasonRow(NOT_JOINED, 'e.png')
  })
})

describe('P3 もう書けない行', () => {
  const row = async (r: Refusal = DELETED) => {
    const x = world()
    await start()
    await refuse(await pick(composer()), r)
    expectReasonRow(r)
    return x
  }
  it('「もう一度」を 2 回押しても、送り直しは 1 本 /P3/二重押し', async () => {
    await row()
    const n = FakeXHR.instances.length
    const b = retryButton() as HTMLElement
    await click(b)
    await click(b)
    await later(300)
    expect(FakeXHR.instances).toHaveLength(n + 1)
  })
  it('ほかのタブで参加した：一覧の知らせで理由を替える /P3/ほかのタブ', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    await leavePublic(x)
    await refuse(up, NOT_JOINED)
    expect(storedSlots()).toContain(NOT_JOINED.message)
    await joinPublic(x)
    expect(storedSlots()).not.toContain(NOT_JOINED.message)
    expectReplaced(NOT_JOINED)
  })
  it('オーナーの削除と同時：410 の理由を覚える /P3/同時(2人)', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    x.w.removeChannel(7)
    await refuse(up, DELETED)
    expect(items()).toEqual([`${NAME}:failed`])
    expect(storedSlots()).toContain(DELETED.message)
  })
  it('「もう一度」は 1 本だけ送り、通れば完了の見本 /P3/通信のやり直し', async () => {
    await row()
    const n = FakeXHR.instances.length
    await click(retryButton() as HTMLElement)
    await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
    await finish(FakeXHR.instances[n] as FakeXHR)
    await later(600)
    expect(FakeXHR.instances).toHaveLength(n + 1)
    expect(items()).toEqual([`${NAME}:done`])
    expect(storedSlots()).not.toContain(DELETED.message)
  })
  it('時間がたっても行と理由は残る /P3/定期的な処理', async () => {
    const x = await row()
    await later(60_000)
    expectReasonRow(DELETED)
    expect(storedSlots()).toContain(DELETED.message)
    expect(x.s.calls.filter((k) => /\/attachments\/\d+\/delete/.test(k))).toEqual([])
  })
  it('断りが着いたら一覧をすぐ読み直し、入り直していれば理由を替える /P3/遅れ', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    const h = x.hold(WS)
    await refuse(up, NOT_JOINED)
    expect(h.hit, '断りのあとに一覧を読み直していない').toBe(true)
    expectReasonRow(NOT_JOINED)
    await release(() => h.go())
    await later(600)
    expectReplaced(NOT_JOINED)
  })
  it('理由の聞き直しも届かない：通信の失敗の見本 /P3/失敗', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    x.failOnce(/attachments\?name=probe/, offline)
    up.networkError()
    await flush(8)
    await later(600)
    expect(rowText()).toContain(MSG_NETWORK)
    expect(retryButton()).not.toBeNull()
  })
  it('DM の相手が戻ると理由を替え、「もう一度」「×」。ひとりでに送らない /P3/途中で状態が変わる', async () => {
    const dm = { partnerActive: true }
    world({ dm })
    await start()
    await startEditing(5)
    const up = await pick(editRow())
    await partner(dm, false)
    await refuse(up, PARTNER)
    expectReasonRow(PARTNER)
    const n = FakeXHR.instances.length
    await partner(dm, true)
    expectReplaced(PARTNER)
    expect(removeButton()).not.toBeNull()
    expect(FakeXHR.instances).toHaveLength(n)
  })
  it('移って戻っても理由の行 /P3/途中で離れる', async () => {
    await row()
    await go(8)
    await go(7)
    expectReasonRow(DELETED)
  })
  it('10 個に数える（9 個＋もう書けない行の次は、11 個目の断り） /P3/境目', async () => {
    world()
    await start()
    const names = Array.from({ length: 9 }, (_, i) => `d${i}.png`)
    await answerPicker(await openPicker(composer()), ...names)
    for (let i = 0; i < 9; i += 1) {
      await until(() => expect(xhr(i)).toBeDefined())
      await finish(xhr(i), 600 + i, names[i])
    }
    await refuse(await pick(composer()), DELETED)
    await answerPicker(await openPicker(composer()), 'over.png')
    expect(items()).toContain('over.png:refused')
    expect(rowText('over.png')).toContain(MSG_TOO_MANY)
  })
  it('読み込み直すと名前・理由・「×」で、送信を止めず、送ると消える /P3/読み込み直し', async () => {
    await row()
    await reload()
    expectReloadedRow(DELETED)
    await type(mainBox() as HTMLElement, TEXT)
    expect(sendDisabled()).toBe(false)
    await click(button(composer(), '送信'))
    await later(600)
    expect(removeButton()).toBeNull()
    expect(storedSlots()).not.toContain(NAME)
  })
  it('401 は通信の失敗の形（理由の行にしない） /P3/ログイン切れ', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    x.w.me = null
    up.respond(401, { code: 'unauthenticated', message: 'ログインしてください' })
    await flush(8)
    await later(600)
    await until(() => expect(loginScreen()).not.toBeNull())
    await loginAgain()
    await backToChannel()
    expect(rowText()).toContain(MSG_SERVER)
    expect(retryButton()).not.toBeNull()
  })
})

describe('P8 記録の理由', () => {
  it('「閉じる」を続けて 2 回押しても、隣の記録の名前と理由は残る /P8/二重押し', async () => {
    const x = await lostEdit()
    await addLostEdit(x, 4, DELETED, 'b.png')
    const first = frames().find((f) => frameText(f).includes(NAME)) as HTMLElement
    const close = button(first, '閉じる')
    await click(close)
    await click(close)
    await later(300)
    expectLost(DELETED, 'b.png')
  })
  it('記録の理由はタブごとに覚える（localStorage には書かない） /P8/ほかのタブ', async () => {
    await lostEdit()
    expect(stored()).toContain(DELETED.message)
    expect(Object.keys(localStorage).map((k) => localStorage.getItem(k) ?? '').join('\n')).not.toContain(DELETED.message)
  })
  it('起きない：ほかの人の操作は、自分の記録の理由に触れない × /P8/同時(2人)', async () => {
    const x = await lostEdit()
    x.w.editExt(2, '別の人が直した')
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('別の人が直した')).toBeTruthy())
    expectLost(DELETED)
  })
  it('起きない：記録はサーバーに送らないので、つなぎ直しで送り直さない × /P8/通信のやり直し', async () => {
    await lostEdit()
    const n = FakeXHR.instances.length
    await act(async () => void (await returnToTab()))
    lineBack()
    await later(600)
    expect(FakeXHR.instances).toHaveLength(n)
    expect(retryButtons()).toEqual([])
    expectLost(DELETED)
  })
  it('起きない：定期の処理は記録の理由に触れない × /P8/定期的な処理', async () => {
    await lostEdit()
    await later(60_000)
    expectLost(DELETED)
  })
  it('移す前に着いた断りは理由ごと移り、移したあとの返事は名前だけ /P8/遅れ', async () => {
    const x = await lostEdit()
    expectLost(DELETED)
    await startEditing(4)
    const up = await pick(editRow(), 'late.png')
    x.w.deleteExt(4)
    lineBack()
    await later(600)
    await until(() => expect(frames()).toHaveLength(2))
    await refuse(up, DELETED)
    const late = frames().map(frameText).find((t) => t.includes('late.png')) as string
    expect(late).not.toContain(DELETED.message)
  })
  it('覚えに書けなくても、控えから名前と理由が出る /P8/失敗', async () => {
    const x = world()
    await start()
    await startEditing(5)
    await refuse(await pick(editRow()), DELETED)
    breakStorage('message-drafts')
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    await until(() => expect(frames()).toHaveLength(1))
    expectLost(DELETED)
    await go(8)
    await go(7)
    await later(300)
    expectLost(DELETED)
  })
  it('条件が変わると理由の行だけ消える（ほかの会話を開いている間に入り直した） /P8/途中で状態が変わる', async () => {
    const x = world()
    await start()
    await startEditing(5)
    const up = await pick(editRow())
    await leavePublic(x)
    await refuse(up, NOT_JOINED)
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    await until(() => expect(frames()).toHaveLength(1))
    expectLost(NOT_JOINED)
    await go(8)
    await joinPublic(x)
    await go(7)
    await later(300)
    expectLostWithoutReason(NOT_JOINED)
  })
  it('移って戻っても名前と理由が残る /P8/途中で離れる', async () => {
    await lostEdit()
    await go(8)
    expect(frames()).toHaveLength(0)
    await go(7)
    await later(300)
    expectLost(DELETED)
  })
  it('理由のない前の形の記録も読めて、「閉じる」で消える /P8/境目', async () => {
    world()
    sessionStorage.setItem(
      'raisechat:message-drafts:1',
      JSON.stringify({ '7': { body: '', pending: null, lostEdits: [{ messageId: 90, body: '前の形の文', fileNames: ['old.png'] }], n: 0 } }),
    )
    await start()
    expect(frames().map(frameText).join()).toContain('前の形の文')
    expect(frames().map(frameText).join()).toContain('old.png')
    await click(button(frames()[0] as HTMLElement, '閉じる'))
    await later(300)
    expect(frames()).toHaveLength(0)
  })
  it('読み込み直しても名前と理由が残る /P8/読み込み直し', async () => {
    await lostThread()
    await closeThread()
    await reload()
    expectLost(DELETED)
  })
  it('ログインが切れて入り直しても名前と理由が残る /P8/ログイン切れ', async () => {
    const x = await lostThread()
    await closeThread()
    await expire(x)
    await loginAgain()
    await backToChannel()
    await later(600)
    expectLost(DELETED)
  })
})

describe('境目', () => {
  it('理由の欄がない前の形の覚え（添付・記録）は、理由なしで読む /B11', async () => {
    world()
    sessionStorage.setItem(
      'raisechat:attachment-drafts:1',
      JSON.stringify({ '7': { done: [], unavailable: [], inflight: ['old-up.png'], interrupted: ['old-cut.png'], n: 0 } }),
    )
    sessionStorage.setItem(
      'raisechat:message-drafts:1',
      JSON.stringify({ '7': { body: '', pending: null, lostEdits: [{ messageId: 90, body: '', fileNames: ['old-lost.png'] }], n: 0 } }),
    )
    await start()
    expect(shown()).toContain('old-up.png')
    expect(shown()).toContain('old-cut.png')
    expect(frames().map(frameText).join()).toContain('old-lost.png')
    expect(shown()).not.toContain('undefined')
    expect(retryButtons()).toEqual([])
  })
  it('記録へ移した直後に読み込み直す：名前と理由は記録に 1 つだけ、入れ物には残らない /B12', async () => {
    await lostEdit()
    await reload()
    expectLost(DELETED)
    expect(editItems(5)).toEqual([])
    expect(removeButton()).toBeNull()
  })
})

describe('時系列（段 5）', () => {
  it('入り直したあとに古い 403 が着く：理由が付き、すぐの読み直しで替わる。読み直しが届かなくても「もう一度」は押せる /T1', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    await leavePublic(x)
    await joinPublic(x)
    x.mark()
    await refuse(up, NOT_JOINED)
    expect(x.count(/^GET \/api\/workspaces\/3$/)).toBeGreaterThan(0)
    expectReplaced(NOT_JOINED)
    const next = await pick(composer(), 'b.png')
    x.failOnce(WS)
    await refuse(next, NOT_JOINED)
    expectReasonRow(NOT_JOINED, 'b.png')
  })
  it('もう書けない行→読み込み直し→名前・理由・「×」→入り直すと「アップロードできませんでした。」だけ→「×」 /T12', async () => {
    const x = world()
    await start()
    const up = await pick(composer())
    await leavePublic(x)
    await refuse(up, NOT_JOINED)
    await reload()
    expect(storedSlots()).toContain(NOT_JOINED.message)
    await joinPublic(x)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(rowText()).toBe(`${NAME}：${FAILED_ONLY}×`)
    expect(retryButton()).toBeNull()
    await click(removeButton() as HTMLElement)
    expect(removeButton()).toBeNull()
    expect(storedSlots()).not.toContain(NAME)
  })
})

// マスの数には入れない。上の表の本では、片方の画面（公開）・見た目だけを見ているので、残りを足す。
describe('表のほか（段 3 で足した見せ方）', () => {
  // /E4/S20 は参加中に「編集」を押してから抜ける順。こちらは、参加していないまま「編集」を押す順。
  it('参加していない公開で「編集」を押して📎：欄の見本に断りの理由が出る', async () => {
    const x = world()
    x.w.channels = PUB_OUT
    await start()
    await until(() => expect(screen.getByRole('button', { name: '参加する' })).toBeTruthy())
    expect(mainBox()).toBeNull()
    await startEditing(5)
    await refuse(await pick(editRow(), 'e.png'), NOT_JOINED)
    expect(editItems(5)).toEqual(['e.png:failed'])
    expectReasonRow(NOT_JOINED, 'e.png')
    expect(saveDisabled()).toBe('true')
  })
  it('相手がいない DM で開いた編集の欄も、覚えに書けないと知らせが 1 つ出る。編集をやめると消える', async () => {
    const dm = { partnerActive: true }
    world({ dm })
    await start()
    await startEditing(5)
    await partner(dm, false)
    breakStorage('attachment-drafts')
    await refuse(await pick(editRow()), PARTNER)
    expectReasonRow(PARTNER)
    expect(screen.getAllByText(/書きかけを覚えておけません/)).toHaveLength(1)
    await click(button(editRow(), 'キャンセル'))
    await later(300)
    expect(screen.queryByText(/書きかけを覚えておけません/)).toBeNull()
  })
  it('「もう書けない」理由は、断られるたびに 1 回だけ読み上げる。移って戻った時は読まない', async () => {
    const alerts = () => screen.queryAllByRole('alert').map((e) => e.textContent)
    world()
    await start()
    await refuse(await pick(composer()), DELETED)
    expect(alerts()).toEqual([`only.png：${DELETED.message}`])
    const n = FakeXHR.instances.length
    await click(retryButton() as HTMLElement)
    await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
    expect(alerts()).toEqual([])
    await refuse(FakeXHR.instances[n] as FakeXHR, DELETED)
    expect(alerts()).toEqual([`only.png：${DELETED.message}`])
    await go(8)
    await go(7)
    expectReasonRow(DELETED)
    expect(alerts()).toEqual([])
  })
})
