// L-11 の段 4「読むだけの部品を 1 つに」（決まり R1・R2・R3）のうち、会話や場所がなくなる側：
// 列が見つからない（S5）・削除の列（S6）・知らせの枠（S11）・退出の画面（S13）・ほかのワークスペースの知らせ（S14）と、
// 出来事がチャンネルの削除（E8）・外される（E12）の行。1 マス 1 本。名前の終わりの「/E4/S6」などが表のマス。「×」は起きないマス。
// 欄のない画面では、残っている添付の名前と理由を、今の中身を受けて出し（開いたままでも変わる）、「もう一度」「×」は出さない。
// 同じ中身は 2 か所に重ねて出さない（I8。expectRead は、画面の全部の名前と理由を数える）。
import { act, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MSG_UPLOAD_AGAIN } from './lib/attachmentUploads.ts'
import { writeDraftBody } from './lib/messageDrafts.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { ch, push } from './test/editWorld.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { until } from './test/heldClock.ts'
import { json } from './test/helpers.tsx'
import {
  EDIT,
  NAME,
  POST,
  WS,
  button,
  click,
  go,
  later,
  lineBack,
  release,
  start,
  type,
  type X,
} from './test/goneWorld.ts'
import {
  DELETED,
  NOT_FOUND,
  NOT_JOINED,
  answerAndUpload,
  backToTab,
  closeNotice,
  enterRefused,
  enterWith,
  finishLast,
  invited,
  kickAway,
  kickHere,
  listedNames,
  noticeBox,
  pickFile,
  readTexts,
  expectRead,
  refuseTooLarge,
  reloadHere,
  respond,
  sentReply,
  tooLargeLine,
} from './test/leftoverRead.tsx'
import {
  TEXT,
  THIN,
  buttons,
  channelsNotice,
  composer,
  editRow,
  enter,
  expire,
  goTo,
  installLeftoverHooks,
  items,
  loginAgain,
  mainBox,
  noticeText,
  openPicker,
  otherWorkspace,
  shown,
  startEditing,
  toSettings,
  world,
  writeMain,
} from './test/leftoverWorld.tsx'
import { tmk } from './test/threadWorld.tsx'

installLeftoverHooks()

const LATE = 'late.png'
const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
const LEFT = '#secret から抜けました'

// 窓の答えを届ける前に開いておく。
async function withPicker(s: number) {
  let input: HTMLInputElement | null = null
  const e = await enter(s, { before: async () => (input = await openPicker(composer())) })
  return { ...e, input: input as unknown as HTMLInputElement }
}

describe('E1 後からファイルが入る', () => {
  it('列が見つからない：404 の理由の行になり、読むだけの所に名前と理由が出る /E1/S5', async () => {
    const { input } = await withPicker(5)
    await respond(404, NOT_FOUND, await answerAndUpload(input, LATE))
    expectRead([NAME, LATE], [`${LATE}：${NOT_FOUND.message}`])
  })
  it('削除の列：410 の理由の行になり、名前と理由が出る /E1/S6', async () => {
    const { input } = await withPicker(6)
    await respond(410, DELETED, await answerAndUpload(input, LATE))
    expectRead([NAME, LATE], [`${LATE}：${DELETED.message}`])
  })
  it('知らせの枠：今の中身を受けて、名前と理由が出る /E1/S11', async () => {
    const { input } = await withPicker(11)
    expectRead([NAME])
    await respond(410, DELETED, await answerAndUpload(input, LATE))
    expectRead([NAME, LATE], [`${LATE}：${DELETED.message}`])
  })
  it.each([
    [13, '/E1/S13'],
    [14, '/E1/S14'],
  ])('退出のあと：入れずに「添付していません」を知らせる（S%i） %s', async (s) => {
    const { input } = await withPicker(s)
    const n = FakeXHR.instances.length
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['a'], LATE, { type: 'image/png' })] })
    act(() => void input.dispatchEvent(new Event('change', { bubbles: true })))
    await later(600)
    expect(FakeXHR.instances).toHaveLength(n)
    expect(items()).toEqual([`${NAME}:done`])
    expect(shown()).toContain(`選んだファイル（${LATE}）は、「開発チーム」から退出になったため、添付していません。`)
    expectRead([NAME])
  })
})

// アップロード中に状態になって、返事が届く。開いたままの画面が書き直される（記号 v）。
describe('E2〜E5 アップロードの返事（開いたままの画面が変わる）', () => {
  const REFUSAL = { 5: [404, NOT_FOUND], 6: [410, DELETED], 11: [410, DELETED], 13: [403, NOT_JOINED], 14: [403, NOT_JOINED] } as const
  const states = [5, 6, 11, 13, 14] as const
  it.each(states.map((s) => [s, `/E2/S${s}`] as const))('終わる：名前はそのまま 1 回だけ（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    await finishLast()
    expectRead([NAME])
  })
  it.each(states.map((s) => [s, `/E3/S${s}`] as const))('失敗：名前だけで、「もう一度」は出ない（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    await respond(500, { code: 'internal', message: 'x' })
    expectRead([NAME])
  })
  it.each(states.filter((s) => s !== 11).map((s) => [s, `/E4/S${s}`] as const))('もう書けない：あとから理由が足される（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    const [status, body] = REFUSAL[s]
    await respond(status, body)
    expectRead([NAME], [`${NAME}：${body.message}`])
  })
  it.each(states.map((s) => [s, `/E5/S${s}`] as const))('ほかの断り：あとから理由が足される（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    await refuseTooLarge()
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E6 「×」「もう一度」（起きない：読むだけの部品にボタンがない）', () => {
  it.each([5, 6, 11, 13, 14].map((s) => [s, `× /E6/S${s}`] as const))('欄にあった「もう一度」は消え、2 回押しても何も起きない（S%i） %s', async (s) => {
    let held: HTMLElement | null = null
    await enterWith(s, async () => {
      await respond(500, { code: 'internal', message: 'x' })
      held = screen.getByRole('button', { name: `${NAME} をもう一度アップロード` })
    })
    const old = held as unknown as HTMLElement
    const n = FakeXHR.instances.length
    expectRead([NAME])
    expect(old.isConnected).toBe(false)
    await click(old)
    await click(old)
    expect(FakeXHR.instances).toHaveLength(n)
    expect(items()).toEqual([`${NAME}:failed`])
    expectRead([NAME])
  })
})

describe('E7 枠の「閉じる」', () => {
  it('列が見つからない：記録の枠の「閉じる」で、その記録だけがすぐ消える /E7/S5', async () => {
    const x = world()
    await start()
    await startEditing()
    await refuseTooLarge(await pickFile(editRow(), 'lost.png'))
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText(/このメッセージは削除されました。書いていた文がありました/)).toBeTruthy())
    await writeMain()
    x.leave()
    x.slow(WS)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('この会話は見つかりません。')).toBeTruthy())
    expectRead(['lost.png', NAME], [tooLargeLine('lost.png')])
    await closeNotice(noticeBox('このメッセージは削除されました。書いていた文がありました。要るときは、コピーしてください。'))
    expectRead([NAME])
  })
  it('削除の列を後から開く：上の知らせの「閉じる」で、この列の書きかけも消える /E7/S6', async () => {
    const x = world()
    await start()
    await writeMain(false)
    await refuseTooLarge()
    await go(8)
    x.w.removeChannel(7)
    await channelsNotice()
    await goTo('/w/3/c/7')
    await until(() => expect(screen.getByText('このチャンネルは削除されました。')).toBeTruthy())
    expectRead([NAME], [tooLargeLine()])
    await closeNotice(noticeBox('#secret は削除されました'))
    expectRead([])
    expect(items()).toEqual([])
    expect(shown()).not.toContain(TEXT)
  })
  it.each([
    [13, '/E7/S13'],
    [14, '/E7/S14'],
  ])('退出・書きかけの知らせの「閉じる」は隠すだけで、行も理由も消さない（S%i） %s', async (s) => {
    await enterRefused(s)
    expectRead([NAME], [tooLargeLine()])
    await click(button(document.body, '閉じる'))
    await later(300)
    expectRead([])
    expect(items()).toEqual([`${NAME}:refused`])
    expect(stored()).toContain(tooLargeLine())
  })
})

// 知らせの枠に、文・名前・理由が出る。
const removeSecret = async (x: X) => {
  x.w.removeChannel(7)
  await channelsNotice()
}
const expectInNotice = (names: string[], reasons: string[]) => {
  expect(screen.getAllByText('#secret は削除されました')).toHaveLength(1)
  expectRead(names, reasons)
}

describe('E8 チャンネルが削除される', () => {
  it.each([
    [1, '/E8/S1'],
    [2, '/E8/S2'],
    [8, '/E8/S8'],
    [9, '/E8/S9'],
  ])('知らせに、文・名前・理由が出る（S%i） %s', async (s) => {
    const { x } = await enterRefused(s)
    await removeSecret(x)
    expectInNotice([NAME], [tooLargeLine()])
  })
  it('欄のない画面で編集の欄を開いている：両方の欄の分が知らせに出る /E8/S20', async () => {
    const { x } = await enter(20)
    await refuseTooLarge(await pickFile(editRow(), 'e.png'))
    await removeSecret(x)
    expectInNotice([NAME, 'e.png'], [tooLargeLine('e.png')])
  })
  it('列が見つからない：削除の表示になっても、名前と理由は残る /E8/S5', async () => {
    const { x, release: open } = await enterRefused(5)
    x.s.access = 'in'
    x.w.removeChannel(7)
    await open?.()
    await later(900)
    await until(() => expect(screen.getAllByText(/は削除されました/).length).toBeGreaterThan(0))
    expectRead([NAME], [tooLargeLine()])
  })
  it.each([
    [7, '/E8/S7'],
    [10, '/E8/S10'],
  ])('行き場のない文の記録も、知らせに名前と理由つきで出る（S%i） %s', async (s) => {
    const { x } = await enterRefused(s)
    await removeSecret(x)
    expectInNotice([NAME], [tooLargeLine()])
  })
  it('知らせの枠が出ている時にほかのチャンネルが削除される：枠が 1 つ増え、前の枠はそのまま /E8/S11', async () => {
    const { x } = await enterWith(
      11,
      async () => {
        await refuseTooLarge()
        act(() => void writeDraftBody(1, 9, '別の会話の書きかけ'))
      },
      { channels: [ch(9, 'other')] },
    )
    x.w.removeChannel(9)
    x.w.channels = x.w.channels.filter((c) => c.id !== 7)
    await channelsNotice()
    await until(() => expect(noticeText('other')).not.toBeNull())
    expectInNotice([NAME], [tooLargeLine()])
    expect(screen.getAllByText('#other は削除されました')).toHaveLength(1)
  })
  it.each([
    [13, '/E8/S13'],
    [14, '/E8/S14'],
  ])('退出のあと：画面は変わらず、名前と理由が出たまま（S%i） %s', async (s) => {
    const { x } = await enterRefused(s)
    expectRead([NAME], [tooLargeLine()])
    const was = shown()
    x.w.removeChannel(7)
    push({ type: 'channels', workspace_id: 3 })
    await later(600)
    expect(shown()).toBe(was)
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E9 抜ける・戻る', () => {
  it('列が見つからない：招待されると欄に戻り、理由は消える /E9/S5', async () => {
    // 抜けたあとに断らせる（まだ入っている間に断ると、すぐの読み直しで理由が当てはまらなくなる。T1）。
    const { x, release: open } = await enterWith(5)
    await respond(404, NOT_FOUND)
    expectRead([NAME], [`${NAME}：${NOT_FOUND.message}`])
    x.rejoin()
    await open?.()
    await later(900)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(listedNames()).toEqual([])
    const row = screen.getByRole('button', { name: `${NAME} を外す` }).closest('li')
    expect(row?.textContent).toContain(MSG_UPLOAD_AGAIN)
    expect(row?.textContent).not.toContain(NOT_FOUND.message)
  })
  it('「抜けました」の枠：招待されると枠が外れて欄に戻る /E9/S11', async () => {
    const x = world()
    await start()
    await writeMain(false)
    await go(8)
    x.leave()
    await respond(404, NOT_FOUND)
    await channelsNotice()
    await until(() => expect(screen.getByText(LEFT)).toBeTruthy())
    expectRead([NAME], [`${NAME}：${NOT_FOUND.message}`])
    x.rejoin()
    await channelsNotice()
    expect(screen.queryByText(LEFT)).toBeNull()
    expect(listedNames()).toEqual([])
    await go(7)
    await until(() => expect(mainBox()?.value).toBe(TEXT))
    expect(items()).toEqual([`${NAME}:failed`])
  })
})

// 一覧にない DM ではなく、一覧の DM（会話 7）で打って、外されたあとに相手が出入りする。
async function kickedDm(s: number) {
  const dm = { partnerActive: true }
  const x = world({ dm })
  if (s === 14) {
    otherWorkspace(x)
  }
  await start()
  await writeMain(false)
  await refuseTooLarge()
  await (s === 13 ? kickHere(x) : kickAway(x))
  return { x, dm }
}

describe('E10 DM の相手の出入り（退出のあと）', () => {
  it.each([
    [13, '/E10/S13'],
    [14, '/E10/S14'],
  ])('画面は変わらず、名前と理由が出たまま（S%i） %s', async (s) => {
    const { dm } = await kickedDm(s)
    expectRead([NAME], [tooLargeLine()])
    const was = shown()
    for (const active of [false, true]) {
      dm.partnerActive = active
      push({ type: 'members', workspace_id: 3 })
      await later(600)
      expect(shown()).toBe(was)
    }
  })
})

describe('E11 親・相手が消える（知ることができない画面）', () => {
  it.each([
    [5, '/E11/S5'],
    [11, '/E11/S11'],
    [13, '/E11/S13'],
    [14, '/E11/S14'],
  ])('画面は変わらず、名前と理由が出たまま（S%i） %s', async (s) => {
    const { x } = await enterWith(s, async () => {
      await finishLast()
      await startEditing()
      await refuseTooLarge(await pickFile(editRow(), 'e.png'))
    })
    expectRead([NAME, 'e.png'], [tooLargeLine('e.png')])
    const was = shown()
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    expect(shown()).toBe(was)
    expectRead([NAME, 'e.png'], [tooLargeLine('e.png')])
  })
})

describe('E12 外される', () => {
  it.each([
    [1, '/E12/S1'],
    [2, '/E12/S2'],
    [7, '/E12/S7'],
    [8, '/E12/S8'],
    [9, '/E12/S9'],
    [10, '/E12/S10'],
  ])('退出の画面に、文・名前・理由が出る（S%i） %s', async (s) => {
    const { x } = await enterRefused(s)
    await kickHere(x)
    expectRead([NAME], [tooLargeLine()])
  })
  it.each([
    [5, '/E12/S5'],
    [6, '/E12/S6'],
  ])('読めない列のまま外される：退出の画面に名前と理由（S%i） %s', async (s) => {
    const { x, release: open } = await enterRefused(s)
    x.kick()
    await open?.()
    await kickHere(x)
    expectRead([NAME], [tooLargeLine()])
  })
  it('知らせの枠が出ている時に外される：退出の画面に名前と理由 /E12/S11', async () => {
    const { x } = await enterRefused(11)
    await kickHere(x)
    expectRead([NAME], [tooLargeLine()])
  })
  it('欄のない画面の編集の欄：両方の欄の分が退出の画面に出る /E12/S20', async () => {
    const { x } = await enter(20)
    await refuseTooLarge(await pickFile(editRow(), 'e.png'))
    await kickHere(x)
    expectRead([NAME, 'e.png'], [tooLargeLine('e.png')])
  })
  it('ほかのワークスペースの知らせ：招待されると枠が消え、中身はそのワークスペースの欄に出る /E12/S14', async () => {
    const { x } = await enterRefused(14)
    expectRead([NAME], [tooLargeLine()])
    await invited(x)
    expect(screen.queryByText(/には、もう入っていないため/)).toBeNull()
    await goTo('/w/3/c/7')
    await until(() => expect(mainBox()?.value).toBe(TEXT))
    expect(items()).toEqual([`${NAME}:refused`])
  })
  it('ログインし直した画面で外される：退出の画面に名前と理由 /E12/S18', async () => {
    const { x } = await enterRefused(18)
    await kickHere(x)
    expectRead([NAME], [tooLargeLine()])
  })
  it('ログインの画面の間に外される：入ったあと退出の画面に名前と理由 /E12/S19', async () => {
    const { x } = await enterRefused(19)
    x.kick()
    await loginAgain()
    await until(() => expect(screen.getByRole('heading', { name: '「開発チーム」から退出になりました' })).toBeTruthy())
    expectRead([NAME], [tooLargeLine()])
  })
  it.each([
    [22, '/E12/S22'],
    [23, '/E12/S23'],
  ])('読み込み中に外される：読み終えると退出の画面に名前と理由（S%i） %s', async (s) => {
    let world_: X | null = null
    const { x, release: open } = await enterWith(
      s,
      async () => {
        await refuseTooLarge()
        if (s === 23) {
          // 別タブのログアウトより後に一覧を読んでいないと、作り直しで「見たことのあるチャンネル」が消える（今の main の形）。
          const w = (world_ as unknown as X).w
          w.channels = w.channels.map((c) => (c.id === 7 ? { ...c, member_count: c.member_count + 1 } : c))
          await channelsNotice()
        }
      },
      { onWorld: (x) => (world_ = x) },
    )
    x.kick()
    await open?.()
    await later(900)
    await until(() => expect(screen.getByRole('heading', { name: /から退出になりました/ })).toBeTruthy())
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E13 オーナーを譲る・戻る（退出のあと）', () => {
  it.each([
    [13, '/E13/S13'],
    [14, '/E13/S14'],
  ])('画面は変わらず、名前と理由が出たまま（S%i） %s', async (s) => {
    const { x } = await enterRefused(s)
    expectRead([NAME], [tooLargeLine()])
    const was = shown()
    for (const owner of [true, false]) {
      x.w.isOwner = owner
      push({ type: 'members', workspace_id: 3 })
      await later(600)
      expect(shown()).toBe(was)
    }
  })
})

const gone = [5, 6, 11, 13, 14] as const

describe('E15 ログインが切れて入り直す', () => {
  it.each(gone.map((s) => [s, `/E15/S${s}`] as const))('中身は残り、同じ人が入ると名前と理由が 1 回出る（S%i） %s', async (s) => {
    const { x, release: open } = await enterRefused(s)
    await open?.()
    await later(900)
    await expire(x)
    expect(shown()).not.toContain(NAME)
    await loginAgain()
    await later(900)
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E16 読み込み直し', () => {
  it.each(gone.map((s) => [s, `/E16/S${s}`] as const))('覚えから、名前と理由が出る。「もう一度」はない（S%i） %s', async (s) => {
    const { release: open } = await enterRefused(s)
    await open?.()
    await later(900)
    await reloadHere()
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E17 タブに戻る', () => {
  it.each([
    [5, '/E17/S5'],
    [6, '/E17/S6'],
    [11, '/E17/S11'],
  ])('同じ中身が 1 回だけ出る。送り直さない（S%i） %s', async (s) => {
    await enterRefused(s)
    const n = FakeXHR.instances.length
    await backToTab()
    lineBack()
    await later(600)
    expectRead([NAME], [tooLargeLine()])
    expect(FakeXHR.instances).toHaveLength(n)
  })
})

describe('E18 移って戻る', () => {
  it.each([
    [5, ['/w/3/c/8', '/w/3/c/7'], '/E18/S5'],
    [6, ['/w/3/c/8', '/w/3/c/7'], '/E18/S6'],
    [11, ['/w/3/settings', '/w/3/c/8'], '/E18/S11'],
    [13, ['/workspaces/new', '/w/3/c/7'], '/E18/S13'],
    [14, ['/workspaces/new', '/w/4'], '/E18/S14'],
  ] as [number, string[], string][])('作り直されても、同じ中身が 1 回だけ出る（S%i。%j） %s', async (s, paths) => {
    await enterRefused(s)
    expectRead([NAME], [tooLargeLine()])
    for (const path of paths) {
      await goTo(path)
    }
    await later(900)
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E19 送った返事が届く', () => {
  // 文と添付を送り、返事を待たせたまま状態になって、成功の返事を届ける。
  async function sendThen(s: number) {
    let held: ReturnType<X['hold']> | null = null
    let world_: X | null = null
    const e = await enter(s, {
      onWorld: (x) => (world_ = x),
      before: async () => {
        held = (world_ as unknown as X).hold(POST)
        await click(button(composer(), '送信'))
        await until(() => expect(held?.hit).toBe(true))
      },
    })
    const reply = async () => {
      await release(() => (held as unknown as ReturnType<X['hold']>).go(sentReply(TEXT, [att(500, NAME)])))
      await later(900)
    }
    return { ...e, reply }
  }
  it.each([
    [5, '/E19/S5'],
    [6, '/E19/S6'],
  ])('読めない列の薄：返事が届くと消え、名前も残らない（S%i） %s', async (s) => {
    const { reply } = await sendThen(s)
    expect(shown()).toContain(TEXT)
    await reply()
    expect(shown()).not.toContain(TEXT)
    expect(shown()).not.toContain(NAME)
  })
  it.each([
    [13, '/E19/S13'],
    [14, '/E19/S14'],
  ])('退出の画面・知らせ：返事が届くと、文と名前がすぐ消える（S%i） %s', async (s) => {
    const { reply } = await sendThen(s)
    expect(readTexts().join()).toContain(TEXT)
    expectRead([NAME])
    await reply()
    expect(readTexts().join()).not.toContain(TEXT)
    expectRead([])
  })
})

describe('E19 知らせの枠の下の入力欄から送る', () => {
  it('送れても、知らせの枠の名前と理由は変わらない /E19/S11', async () => {
    const { x } = await enterRefused(11)
    x.w.on('POST /api/workspaces/3/conversations/8/messages', () =>
      json(201, { message: { ...tmk(1, { body: '別の文' }), reply_count: 0, last_reply_at: null, attachments: [] } }),
    )
    const sent = /^POST \/api\/workspaces\/3\/conversations\/8\/messages$/
    await type(mainBox() as HTMLElement, '別の文')
    await click(button(composer(), '送信'))
    await later(900)
    expect(x.w.count(sent)).toBe(1)
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E20 覚えに書けない', () => {
  it.each([
    [5, '/E20/S5'],
    [6, '/E20/S6'],
    [11, '/E20/S11'],
    [13, '/E20/S13'],
  ])('ページの中の控えから、名前と理由が同じに出る（S%i） %s', async (s) => {
    let restore = () => {}
    await enterWith(s, async () => {
      restore = breakStorage('drafts')
      await refuseTooLarge()
    })
    try {
      expect(stored()).not.toContain(tooLargeLine())
      expectRead([NAME], [tooLargeLine()])
    } finally {
      restore()
    }
  })
  // 今の main のまま（PR 1-9 で直す。残8）。直した時は、この 1 本の期待が逆になる。
  it('「見たことのあるチャンネル」に書けないと、ほかのワークスペースの知らせに出ない（この PR では直さない） /E20/S14', async () => {
    const x = world()
    otherWorkspace(x)
    await start()
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === window.sessionStorage && k.includes('known-channels')) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
      real.call(this, k, v)
    })
    try {
      x.w.channels = [...x.w.channels, ch(9, 'fresh')]
      await channelsNotice()
      act(() => void writeDraftBody(1, 9, '新しい会話の文'))
      await writeMain()
      await kickAway(x)
      expect(readTexts().join()).toContain(TEXT)
      expect(shown()).not.toContain('新しい会話の文')
    } finally {
      spy.mockRestore()
    }
  })
})

// 編集の相手を読めない枠（S9）のまま、列が読めなくなる。
async function lookupThenGone(s: number) {
  const { x } = await enter(9)
  if (s === 5) {
    x.leave()
  } else {
    x.w.removeChannel(7)
  }
  x.slow(WS)
  lineBack()
  await later(600)
  await until(() => expect(screen.getByText(s === 5 ? 'この会話は見つかりません。' : 'このチャンネルは削除されました。')).toBeTruthy())
  return x
}

describe('E21 「編集をやめる」', () => {
  it.each([
    [5, '/E21/S5'],
    [6, '/E21/S6'],
  ])('読めない枠が残り、「編集をやめる」で名前もすぐ消える（S%i） %s', async (s) => {
    await lookupThenGone(s)
    expect(screen.getByText('編集中の文がありますが、メッセージを読み込めませんでした。')).toBeTruthy()
    expectRead([NAME])
    await click(screen.getByRole('button', { name: '編集をやめる' }))
    await later(300)
    expectRead([])
    expect(shown()).not.toContain(EDIT)
    expect(stored()).not.toContain(NAME)
  })
})

describe('E22 薄の操作（読めない列）', () => {
  it.each([
    [5, '/E22/S5'],
    [6, '/E22/S6'],
  ])('「入力欄に戻す」はなく、「取り消す」で薄とその添付だけが消える（S%i） %s', async (s) => {
    let world_: X | null = null
    await enter(s, {
      onWorld: (x) => (world_ = x),
      before: async () => {
        ;(world_ as unknown as X).failOnce(POST, () => Promise.reject(new TypeError('Failed to fetch')))
        await type(mainBox() as HTMLElement, THIN)
        await click(button(composer(), '送信'))
        await later(300)
        // 薄とは別の、欄の分。
        await refuseTooLarge(await pickFile(composer(), 'keep.png'))
      },
    })
    expect(buttons('入力欄に戻す')).toEqual([])
    expectRead(['keep.png'], [tooLargeLine('keep.png')])
    await click(button(document.body, '取り消す'))
    await later(600)
    expect(shown()).not.toContain(THIN)
    expect(shown()).not.toContain(NAME)
    expectRead(['keep.png'], [tooLargeLine('keep.png')])
  })
})

describe('E23 「チャンネルを作る」の返事が届く', () => {
  it.each([
    [13, '/E23/S13'],
    [14, '/E23/S14'],
  ])('退出の画面・知らせの「作る」の分が読み直される（S%i） %s', async (s) => {
    const x = world({ owner: true })
    if (s === 14) {
      otherWorkspace(x)
    }
    await start()
    await writeMain()
    await toSettings()
    await later(600)
    let created: () => void = () => {}
    x.w.on(
      'POST /api/workspaces/3/channels',
      () => new Promise<Response>((r) => (created = () => r(json(201, { conversation: { ...ch(20, 'planning'), description: '' } })))),
    )
    await type(screen.getByRole('textbox', { name: /^名前/ }), 'planning')
    await click(screen.getByRole('button', { name: '作る' }))
    await goTo('/w/3/c/7')
    await (s === 13 ? kickHere(x) : kickAway(x))
    expect(readTexts().join()).toContain('planning')
    await release(() => created())
    await later(600)
    expect(readTexts().join()).not.toContain('planning')
    expectRead([NAME])
  })
})

describe('E24 理由が当てはまらなくなる', () => {
  it.each([
    [13, '/E24/S13'],
    [14, '/E24/S14'],
  ])('招待で入り直すと、入っている会話の理由が消える（S%i） %s', async (s) => {
    // 外されたあとに断らせる（まだ入っている間に断ると、すぐの読み直しで理由が当てはまらなくなる。T1）。
    const { x } = await enterWith(s)
    await respond(403, NOT_JOINED)
    expectRead([NAME], [`${NAME}：${NOT_JOINED.message}`])
    await invited(x)
    await goTo('/w/3/c/7')
    await until(() => expect(mainBox()?.value).toBe(TEXT))
    const row = screen.getByRole('button', { name: `${NAME} を外す` }).closest('li')
    expect(row?.textContent).not.toContain(NOT_JOINED.message)
    expect(stored()).not.toContain(NOT_JOINED.message)
  })
  // 記号 x11 の「知らせの名前の理由を消す」：替えた文（もう一度試してください）も、もう開けない会話の知らせには出さない。
  it('当てはまらなくなった行が残ったままチャンネルが削除される：知らせには名前だけが出る', async () => {
    const { x } = await enterWith(1, () => respond(403, NOT_JOINED))
    expect(shown()).toContain(MSG_UPLOAD_AGAIN)
    await removeSecret(x)
    expectInNotice([NAME], [])
  })
})
