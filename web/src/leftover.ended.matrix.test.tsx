// L-11 の段 6「終わった入れ物」（決まり R4・R11③）の 28 マス。1 マス 1 本。名前の終わりの「/E1/S7」「/P7/境目」が表のマス。「×」は起きないマス。
// そのあとの 3 本（T9・T10・受け口の登録）は、段 5 の時系列と、作り方で気をつける所の 1（マスの数には入れない）。
// 終わった入れ物（親が消えたスレッド・消されたメッセージの編集）にあとから入ったファイルは、送らずに、
// 「行き場のなくなった文」の記録へ、新しい枠として足す（今ある枠は書きかえない）。開いたままの画面の枠にも、その場で出る。
import { act, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { editSlot, resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { consumeLogoutMark } from './lib/tabMemory.ts'
import { FakeXHR, att, file } from './test/attachWorld.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { flush, until } from './test/heldClock.ts'
import { browserPush, returnToTab } from './test/helpers.tsx'
import {
  EDIT,
  NAME,
  POST,
  WS,
  attach,
  button,
  click,
  closeThread,
  down,
  go,
  later,
  lineBack,
  login,
  openThread,
  release,
  replies,
  replyInput,
  start,
  threadBox,
  type,
  type X,
} from './test/goneWorld.ts'
import { tooLargeLine } from './test/leftoverRead.tsx'
import {
  TEXT,
  addRefused,
  answerFiles,
  answerPicker,
  backToChannel,
  channelsNotice,
  countLogout,
  editRow,
  expire,
  goTo,
  installLeftoverHooks,
  items,
  loginAgain,
  loginScreen,
  mainBox,
  openPicker,
  recheck,
  reload,
  shown,
  startEditing,
  tellLogout,
  tooBig,
  toSettings,
  world,
  xhr,
} from './test/leftoverWorld.tsx'
import { threadColumn } from './test/threadWorld.tsx'

installLeftoverHooks()

const LOST = 'このメッセージは削除されました。書いていた文がありました。要るときは、コピーしてください。'
const LATE = 'late.png'
const BIG = 'big.png'
const SENT = '送る返信'
const THREAD = '7/2'

// ---- 記録の枠 ----

// 今出ている「行き場のなくなった文」の枠の中身（枠ごと）。
const frames = () =>
  screen
    .queryAllByText(LOST)
    .map((p) => {
      const box = p.closest('.channel-notice') as HTMLElement
      const names = box.querySelector('.leftover-files')?.textContent?.replace('添付していたファイル：', '')
      return {
        text: box.querySelector('textarea')?.value ?? '',
        files: names === undefined ? [] : names.split('、').sort(),
        reasons: [...box.querySelectorAll('.leftover-reason')].map((r) => r.textContent ?? ''),
      }
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
type Frame = ReturnType<typeof frames>[number]
const frame = (text: string, files: string[] = [], reasons: string[] = []): Frame => ({ text, files: [...files].sort(), reasons })
const expectFrames = (...want: Frame[]) => expect(frames()).toEqual([...want].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
// 送っていない・入れ物にもない。
const expectNotSent = (slot: string, sent = 0) => {
  expect(FakeXHR.instances).toHaveLength(sent)
  expect(items(slot)).toEqual([])
}

// ---- 入れ物が終わるまで進む ----

async function deleteParent(x: X, id = 2) {
  x.w.deleteExt(id)
  lineBack()
  await later(600)
}
// スレッド（親 2）で 📎 の窓を開いたまま、親が消える。窓の input を返す。
async function endedThread(text = TEXT) {
  const x = world()
  await start()
  await openThread(2)
  if (text !== '') {
    await type(threadBox(), text)
  }
  const input = await openPicker(threadColumn())
  await deleteParent(x)
  await until(() => expect(replyInput()).toBeNull())
  if (text !== '') {
    await until(() => expect(screen.getByText(LOST)).toBeTruthy())
  }
  return { x, input }
}
// 本流の編集の欄（メッセージ 5）で窓を開いたまま、そのメッセージが消える。
async function endedEdit() {
  const x = world()
  await start()
  await startEditing()
  const input = await openPicker(editRow())
  await deleteParent(x, 5)
  await until(() => expect(screen.getByText(LOST)).toBeTruthy())
  return { x, input }
}

describe('E1 後からファイルが入る', () => {
  it('親が消えたスレッド：送らずに、名前と手元の断りの理由が新しい枠に出る /E1/S7', async () => {
    const { input } = await endedThread()
    await answerFiles(input, [file(LATE, 'image/png'), tooBig(BIG)])
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE, BIG], [tooLargeLine(BIG)]))
  })
  it('消されたメッセージの編集：送らずに、名前が新しい枠に出る /E1/S10', async () => {
    const { input } = await endedEdit()
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(editSlot(7, 5))
    expectFrames(frame(EDIT), frame('', [LATE]))
  })
})

// 起きない：記録へ移す時に入れ物を空にして通信を止める。崩す順番（送り終える前に移る・動画を測っている間に移る・順番待ち）を
// 1 本の中で全部作る：a.png と c.png は送っている途中、b.mp4 は縦横を測っている途中（枠は 3 つ）、d.png は順番待ち。
describe('E2〜E5 移したあとに返事が着く（起きない）', () => {
  const ANSWERS: Record<string, [number, unknown]> = {
    E2: [201, { attachment: att(500, 'a.png') }],
    E3: [500, { code: 'internal', message: 'x' }],
    E4: [410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' }],
    E5: [413, { code: 'attachment_too_large', message: '大きすぎます' }],
  }
  const FOUR = () => [file('a.png', 'image/png'), file('b.mp4', 'video/mp4'), file('c.png', 'image/png'), file('d.png', 'image/png')]
  const NAMES = ['a.png', 'b.mp4', 'c.png', 'd.png']

  it.each(
    (['E2', 'E3', 'E4', 'E5'] as const).flatMap((e) => [
      [e, 7, `× /${e}/S7`] as const,
      [e, 10, `× /${e}/S10`] as const,
    ]),
  )('返事が着いても、枠は変わらず、あとの物は送り始めない（%s S%i） %s', async (e, s, _cell) => {
    // 前のテストでやめたアップロードの後始末は、片づけのあとに届いて、同時に送っている数を 1 ずつ減らす。順番待ちを作るために、数え直す。
    resetAttachmentUploadsForTest()
    const x = world()
    await start()
    let scope: HTMLElement
    if (s === 7) {
      await openThread(2)
      await type(threadBox(), TEXT)
      scope = threadColumn()
    } else {
      scope = await startEditing()
    }
    await answerFiles(await openPicker(scope), FOUR())
    await until(() => expect(FakeXHR.instances.map((u) => u.fileName)).toEqual(['a.png', 'c.png']))
    await deleteParent(x, s === 7 ? 2 : 5)
    await until(() => expect(screen.getByText(LOST)).toBeTruthy())
    const want = frame(s === 7 ? TEXT : EDIT, NAMES)
    expectFrames(want)
    const was = shown()
    const [status, body] = ANSWERS[e] as [number, unknown]
    xhr(0).respond(status, body as never)
    xhr(1).respond(status, body as never)
    await later(6_000)
    expect(shown()).toBe(was)
    expectFrames(want)
    expectNotSent(s === 7 ? THREAD : editSlot(7, 5), 2)
  })
})

// スレッドに文・終わった添付・断られた行を置いて、列を閉じる。
async function closedDraft() {
  await openThread(2)
  await type(threadBox(), TEXT)
  await attach(true, threadColumn())
  await addRefused(threadColumn(), BIG)
  await closeThread()
  await flush(8)
}
const movedAll = () => expectFrames(frame(TEXT, [NAME, BIG], [tooLargeLine(BIG)]))
const untilMoved = async () => {
  await later(900)
  await until(() => expect(screen.getByText(LOST)).toBeTruthy())
}

describe('E11 閉じたスレッドの親が消える（知った時に移す）', () => {
  it('ほかの会話にいる間：会話を開くと、文・名前・理由が枠に出る /E11/S12', async () => {
    const x = world()
    await start()
    await closedDraft()
    await go(8)
    x.w.deleteExt(2)
    await go(7)
    await untilMoved()
    movedAll()
  })
  it('設定の画面にいる間 /E11/S15', async () => {
    const x = world({ owner: true })
    await start()
    await closedDraft()
    await toSettings()
    await deleteParent(x)
    await backToChannel(7)
    await untilMoved()
    movedAll()
  })
  it('ほかのタブのログアウトのあと、入り直した画面で書いた分 /E11/S18', async () => {
    const x = world()
    await start()
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await login()
    lineBack()
    await later(300)
    await closedDraft()
    await go(8)
    x.w.deleteExt(2)
    await go(7)
    await untilMoved()
    movedAll()
  })
  it('ログインが切れている間：同じ人が入って会話を開くと出る /E11/S19', async () => {
    const x = world()
    await start()
    await closedDraft()
    await expire(x)
    x.w.deleteExt(2)
    await loginAgain()
    await until(() => expect(mainBox()).not.toBeNull())
    await untilMoved()
    movedAll()
  })
  it('ワークスペースの読み込み中 /E11/S22', async () => {
    const x = world()
    await start()
    await closedDraft()
    await goTo('/workspaces/new')
    const h = x.hold(WS)
    await browserPush('/w/3/c/7')
    await flush(10)
    await until(() => expect(h.hit).toBe(true))
    x.w.deleteExt(2)
    await release(() => h.go())
    await untilMoved()
    movedAll()
  })
  it('確かめ直しの作り直しの読み込み中 /E11/S23', async () => {
    const x = world()
    await start()
    // このタブが知らないうちに回数が増える。そのあとに書いた分は、片づけのあとも残る。
    countLogout()
    await closedDraft()
    const done = await recheck(x)
    x.w.deleteExt(2)
    await done()
    await untilMoved()
    movedAll()
  })
})

describe('P7 終わった印と記録への足し（R4）', () => {
  it('📎の 2 回押しで窓は 1 つ。その答えは 1 回だけ足される /P7/二重押し', async () => {
    const x = world()
    await start()
    await openThread(2)
    const clicked = vi.spyOn(HTMLInputElement.prototype, 'click')
    try {
      const input = await openPicker(threadColumn())
      await openPicker(threadColumn())
      expect(clicked).toHaveBeenCalledTimes(1)
      await deleteParent(x)
      await until(() => expect(replyInput()).toBeNull())
      await answerPicker(input, LATE)
      await later(600)
      expectNotSent(THREAD)
      expectFrames(frame('', [LATE]))
    } finally {
      clicked.mockRestore()
    }
  })
  it('印はページの中だけ：移す物が 0 件の時、ブラウザーの覚えは何も増えない /P7/ほかのタブ', async () => {
    const x = world()
    await start()
    await openThread(2)
    const input = await openPicker(threadColumn())
    const shared = () => JSON.stringify({ ...localStorage })
    const before = shared()
    await deleteParent(x)
    await until(() => expect(replyInput()).toBeNull())
    expect(shared()).toBe(before)
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame('', [LATE]))
    expect(shared()).toBe(before)
  })
  it('親が消えた知らせが 2 回来ても、足される記録は 1 つ /P7/同時', async () => {
    const { x, input } = await endedThread()
    await deleteParent(x)
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE]))
  })
  it('記録へ足すのに通信はない：つなぎ直しても送り直さず、2 つにならない（起きない） × /P7/通信のやり直し', async () => {
    const { x, input } = await endedThread()
    x.mark()
    await answerPicker(input, LATE)
    await later(600)
    expect(x.count(/^POST .*attachments/)).toBe(0)
    lineBack()
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE]))
  })
  it('タブに戻る・一覧の読み直し・時間がたっても、記録は 1 つのまま（起きない） × /P7/定期的な処理', async () => {
    const { input } = await endedThread()
    await answerPicker(input, LATE)
    await act(async () => void (await returnToTab()))
    await channelsNotice()
    await later(30_000)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE]))
  })
  it('窓の答えが 1 分たって届いても、記録に足される /P7/遅れ', async () => {
    const { input } = await endedThread()
    await later(60_000)
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE]))
  })
  it('覚えに書けなくても、ページの中の控えから枠に出る /P7/失敗', async () => {
    const { input } = await endedThread()
    const restore = breakStorage('drafts')
    try {
      await answerPicker(input, LATE)
      await later(600)
      expect(stored()).not.toContain(LATE)
      expectNotSent(THREAD)
      expectFrames(frame(TEXT), frame('', [LATE]))
    } finally {
      restore()
    }
  })
  it('抜けて招待され直しても、印は外れない /P7/途中で状態が変わる', async () => {
    const { x, input } = await endedThread()
    x.leave()
    await channelsNotice()
    x.rejoin()
    await channelsNotice()
    await go(7)
    await until(() => expect(mainBox()).not.toBeNull())
    await later(600)
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE]))
  })
  it('ほかの会話へ移ったあとの答えも、記録に足され、戻ると出る /P7/途中で離れる', async () => {
    const { input } = await endedThread()
    await go(8)
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    await go(7)
    await later(600)
    expectFrames(frame(TEXT), frame('', [LATE]))
  })
  it('前の枠を閉じたあとの答えは、新しい枠になる /P7/境目', async () => {
    const { input } = await endedThread()
    await click(button(screen.getByText(LOST).closest('.channel-notice') as HTMLElement, '閉じる'))
    await later(300)
    expectFrames()
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame('', [LATE]))
  })
  it('読み込み直すと、印はなくなるが、記録は残り、2 つにならない /P7/読み込み直し', async () => {
    const { input } = await endedThread()
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE]))
    await reload()
    await later(900)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame('', [LATE]))
  })
  it('ログインが切れたあとの答えは、記録にも足さず、送らない /P7/ログイン切れ', async () => {
    const { x, input } = await endedThread()
    await expire(x)
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expect(stored()).not.toContain(LATE)
  })
})

describe('段 5 の時系列と、受け口の登録', () => {
  it('返信の返事待ちで親が消える：欄の文と、断られた送信の文が記録になり、そのあとの答えはもう 1 つの記録 /T9', async () => {
    const x = world()
    await start()
    await openThread(2)
    await type(threadBox(), SENT)
    const h = x.hold(POST)
    await click(button(threadColumn(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    await type(threadBox(), TEXT)
    const input = await openPicker(threadColumn())
    await deleteParent(x)
    await until(() => expect(screen.getByText(LOST)).toBeTruthy())
    await release(() => h.go())
    await later(900)
    await answerPicker(input, LATE)
    await later(600)
    expectNotSent(THREAD)
    expectFrames(frame(TEXT), frame(SENT), frame('', [LATE]))
  })
  it('画面が知らないうちに親が消える：選ぶ→残りのある親が増える→確かめが失敗→聞き直し→記録へ /T10', async () => {
    const x = world()
    await start()
    await openThread(2)
    const input = await openPicker(threadColumn())
    await closeThread()
    await flush(8)
    // 知らせは届かない。
    x.w.deleteExt(2)
    x.failOnce(replies(2), down)
    x.mark()
    await answerPicker(input, LATE)
    await later(15_000)
    expect(x.count(replies(2))).toBeGreaterThanOrEqual(2)
    await until(() => expect(screen.getByText(LOST)).toBeTruthy())
    expectFrames(frame('', [LATE]))
    expect(items(THREAD)).toEqual([])
    expect(FakeXHR.instances.every((u) => u.aborted)).toBe(true)
  })
  it('知らないログアウトがある間は、増えたことで始めた確かめでは移さず、知ったあとに移す /R21/R11③', async () => {
    const x = world()
    await start()
    await openThread(2)
    const input = await openPicker(threadColumn())
    await closeThread()
    await flush(8)
    x.w.deleteExt(2)
    countLogout()
    x.mark()
    await answerPicker(input, LATE)
    await later(5_000)
    expect(x.count(replies(2))).toBeGreaterThanOrEqual(1)
    expectFrames()
    expect(items(THREAD).join()).toContain(LATE)
    act(() => void consumeLogoutMark(1))
    await later(60_000)
    expectFrames(frame('', [LATE]))
    expect(items(THREAD)).toEqual([])
  })
  // 画面の部品を読み込まず、覚えと添付の入れ物だけで確かめる。messageDrafts の側が受け口に登録していなければ、
  // ファイルは入れ物に入ったままになり、記録は増えない。
  it('受け口の登録：終わった入れ物に足したファイルは、画面がなくても記録へ行く', async () => {
    vi.resetModules()
    const drafts = await import('./lib/messageDrafts.ts')
    const uploads = await import('./lib/attachmentUploads.ts')
    const place = { conversationId: 7, parentId: 2 }
    drafts.moveThreadDraftToLost(1, place, 2)
    uploads.addFiles({ userId: 1, workspaceId: 3, conversationId: 7 }, THREAD, [file(LATE, 'image/png')])
    expect(uploads.readSlot(1, THREAD).items.map((i) => i.fileName)).toEqual([])
    expect(drafts.readMessageDraft(1, place).lostEdits?.map((l) => [l.messageId, l.body, l.fileNames])).toEqual([[2, '', [LATE]]])
  })
})
