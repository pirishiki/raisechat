// L-11 の段 4「読むだけの部品を 1 つに」（決まり R1・R2・R3）のうち、読むだけの部品が列の中に出る側：
// 読み込み失敗の列の編集分（S8）・編集を読めない枠（S9）と、部品 P1・境目 B1・B8・B9、
// ほかの状態の行（読むだけの部品に関わる出来事）。1 マス 1 本。名前の終わりの「/E4/S8」などが表のマス。「×」は起きないマス。
// 欄のない画面では、残っている添付の名前と理由を、今の中身を受けて出し（開いたままでも変わる）、「もう一度」「×」は出さない。
// 同じ中身は 2 か所に重ねて出さない（I8。expectRead は、画面の全部の名前と理由を数える）。
import { reasonRowOf } from './test/attachWorld.tsx'
import { screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MSG_UPLOAD_FAILED } from './lib/attachmentUploads.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { push } from './test/editWorld.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { until } from './test/heldClock.ts'
import { json } from './test/helpers.tsx'
import {
  EDIT,
  MAIN,
  NAME,
  POST,
  WS,
  button,
  click,
  down,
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
  PARTNER,
  backToTab,
  closeNotice,
  enterRefused,
  enterWith,
  expectRead,
  finishLast,
  listedNames,
  noticeBox,
  pickFile,
  readTexts,
  reasonLines,
  refuseTooLarge,
  reloadHere,
  respond,
  sentReply,
  tooLargeLine,
} from './test/leftoverRead.tsx'
import {
  TEXT,
  THIN,
  answerPicker,
  channelsNotice,
  composer,
  countLogout,
  editItems,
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
  removeButtons,
  retryButtons,
  shown,
  startEditing,
  tellLogout,
  world,
  writeMain,
} from './test/leftoverWorld.tsx'
import { tmk } from './test/threadWorld.tsx'

installLeftoverHooks()

const LOOKUP = '編集中の文がありますが、メッセージを読み込めませんでした。'
const LOST = 'このメッセージは削除されました。書きかけがありました。文が要るときは、コピーしてください。'
const NF = { code: 'internal', message: 'x' }
const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
const editNumbers = [8, 9] as const
// 本流の読み込みを失敗させ続ける（1 回だけだと、次の読み直しで列が直って、読むだけの部品が消える）。
const keepFailing = (x: X) => {
  for (let i = 0; i < 30; i += 1) {
    x.failOnce(MAIN, down)
  }
}

describe('E1 後からファイルが入る', () => {
  it.each([
    [8, '/E1/S8'],
    [9, '/E1/S9'],
  ])('編集の欄の窓の答え：読むだけの部品に名前が出る（S%i） %s', async (s) => {
    let input: HTMLInputElement | null = null
    await enter(s, {
      before: async () => {
        input = await openPicker(editRow())
      },
    })
    await answerPicker(input as unknown as HTMLInputElement, 'late.png')
    await until(() => expect(editItems(s === 8 ? 5 : 2).join()).toContain('late.png'))
    await later(600)
    // S9 は、探す前からの 1 件（only.png）もある。S8 は late.png だけ。
    expectRead(s === 9 ? [NAME, 'late.png'] : ['late.png'])
  })
})

describe('E2〜E5 アップロードの返事（開いたままの画面が変わる）', () => {
  it.each(editNumbers.map((s) => [s, `/E2/S${s}`] as const))('終わる：名前はそのまま 1 回だけ（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    await finishLast()
    expectRead([NAME])
  })
  it.each(editNumbers.map((s) => [s, `/E3/S${s}`] as const))('失敗：名前だけで、「もう一度」は出ない（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    await respond(500, NF)
    expectRead([NAME])
  })
  it.each(editNumbers.map((s) => [s, `/E4/S${s}`] as const))('もう書けない：あとから理由が足される（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    // 削除の断り（一覧がまだ古い間）。403 だと、すぐの読み直しで「入っている」と分かり、理由が当てはまらなくなる（T1）。
    await respond(410, DELETED)
    expectRead([NAME], [`${NAME}：${DELETED.message}`])
  })
  it.each(editNumbers.map((s) => [s, `/E5/S${s}`] as const))('ほかの断り：あとから理由が足される（S%i） %s', async (s) => {
    await enterWith(s)
    expectRead([NAME])
    await refuseTooLarge()
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E6 「×」「もう一度」（起きない：読むだけの部品にボタンがない）', () => {
  it.each([7, 8, 9, 10].map((s) => [s, `× /E6/S${s}`] as const))('欄にあった「もう一度」は消え、2 回押しても何も起きない（S%i） %s', async (s) => {
    let held: HTMLElement | null = null
    await enterWith(s, async () => {
      await respond(500, NF)
      held = screen.getByRole('button', { name: `${NAME} をもう一度アップロード` })
    })
    const old = held as unknown as HTMLElement
    const n = FakeXHR.instances.length
    expectRead([NAME])
    expect(old.isConnected).toBe(false)
    await click(old)
    await click(old)
    expect(FakeXHR.instances).toHaveLength(n)
    expectRead([NAME])
  })
})

// 編集中にそのメッセージが消えて、記録（lost.png）ができたあと。
async function withLost() {
  const x = world()
  await start()
  await startEditing()
  await refuseTooLarge(await pickFile(editRow(), 'lost.png'))
  x.w.deleteExt(5)
  lineBack()
  await later(600)
  await until(() => expect(screen.getByText(LOST)).toBeTruthy())
  return x
}

describe('E7 枠の「閉じる」', () => {
  it('読み込み失敗の列：記録の枠の「閉じる」で、その記録だけがすぐ消える /E7/S8', async () => {
    const x = await withLost()
    await startEditing(4)
    await refuseTooLarge(await pickFile(editRow(), 'e.png'))
    await go(8)
    keepFailing(x)
    await go(7)
    await later(600)
    await until(() => expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeTruthy())
    expectRead(['e.png', 'lost.png'], [tooLargeLine('e.png'), tooLargeLine('lost.png')])
    await closeNotice(noticeBox(LOST))
    expectRead(['e.png'], [tooLargeLine('e.png')])
  })
})

// DM：相手がいない間に断られた編集の行（409）を置いて、読み込み失敗の列へ。
async function dmEditFailed() {
  const dm = { partnerActive: true }
  const x = world({ dm })
  await start()
  await startEditing()
  dm.partnerActive = false
  push({ type: 'members', workspace_id: 3 })
  await later(600)
  await pickFile(editRow())
  await respond(409, PARTNER)
  await go(8)
  keepFailing(x)
  await go(7)
  await later(600)
  await until(() => expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeTruthy())
  const partner = async (active: boolean) => {
    dm.partnerActive = active
    push({ type: 'members', workspace_id: 3 })
    await later(600)
  }
  return { x, partner }
}

describe('E8〜E11 DM の相手・親が消える', () => {
  it('読み込み失敗の列：相手が戻ると断りの文が消え、また去っても名前は残る /E10/S8', async () => {
    const { partner } = await dmEditFailed()
    expectRead([NAME], [`${NAME}：${PARTNER.message}`])
    for (const active of [true, false]) {
      await partner(active)
      expect(listedNames()).toEqual([NAME])
      expect(reasonLines().join()).not.toContain(PARTNER.message)
      expect(retryButtons()).toEqual([])
    }
  })
  it('読み込み失敗の列で消される：「もう一度試す」で記録へ移り、名前と理由は 1 回だけ /E11/S8', async () => {
    const { x } = await enterRefused(8)
    x.w.deleteExt(5)
    await click(screen.getByRole('button', { name: 'もう一度試す' }))
    await later(900)
    await until(() => expect(screen.getByText(LOST)).toBeTruthy())
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E15〜E18 入り直す・読み込み直す・戻る・移る（読み込み失敗の列）', () => {
  it('ログインが切れて入り直すと、名前と理由が 1 回出る /E15/S8', async () => {
    const { x } = await enterRefused(8)
    await expire(x)
    expect(shown()).not.toContain(NAME)
    keepFailing(x)
    await loginAgain()
    await later(900)
    expectRead([NAME], [tooLargeLine()])
  })
  it('読み込み直しても、覚えから名前と理由が出る /E16/S8', async () => {
    const { x } = await enterRefused(8)
    keepFailing(x)
    await reloadHere()
    expectRead([NAME], [tooLargeLine()])
  })
  it('タブに戻っても、同じ中身が 1 回だけ出る /E17/S8', async () => {
    const { x } = await enterRefused(8)
    keepFailing(x)
    await backToTab()
    lineBack()
    await later(600)
    expectRead([NAME], [tooLargeLine()])
  })
  it('移って戻っても、同じ中身が 1 回だけ出る /E18/S8', async () => {
    const { x } = await enterRefused(8)
    await go(8)
    keepFailing(x)
    await go(7)
    await later(600)
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E19 送信・保存', () => {
  it('読み込み失敗の列：下の入力欄から送っても、読むだけの部品の分は変わらない /E19/S8', async () => {
    const { x } = await enterRefused(8)
    keepFailing(x)
    await type(mainBox() as HTMLElement, '別の文')
    await click(button(composer(), '送信'))
    await later(900)
    expectRead([NAME], [tooLargeLine()])
    expect(readTexts()).toContain('直しかけの文')
  })
  it('保存の返事が、読めない枠になったあとで届く：枠と名前がすぐ消える /E19/S9', async () => {
    let held: ReturnType<X['hold']> | null = null
    let x_: X | null = null
    await enter(9, {
      onWorld: (x) => (x_ = x),
      before: async () => {
        held = (x_ as unknown as X).hold(/^POST .*\/messages\/2\/edit/)
        await click(button(editRow(), '保存'))
        await until(() => expect(held?.hit).toBe(true))
      },
    })
    expectRead([NAME])
    await release(() =>
      (held as unknown as ReturnType<X['hold']>).go(() =>
        json(200, { message: { ...tmk(2, { body: EDIT }), reply_count: 0, last_reply_at: null, attachments: [att(500, NAME)] }, changed: true }),
      ),
    )
    await later(900)
    expect(screen.queryByText(LOOKUP)).toBeNull()
    expectRead([])
  })
})

// 文と添付を送り、返事を待たせたまま状態になる。
async function sendThen(s: number) {
  let held: ReturnType<X['hold']> | null = null
  let x_: X | null = null
  const e = await enter(s, {
    onWorld: (x) => (x_ = x),
    before: async () => {
      held = (x_ as unknown as X).hold(POST)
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

describe('E19 送った返事が届く（欄のない・隠れた画面）', () => {
  it('ほかの会話を見ている：画面は変わらず、戻っても残らない /E19/S12', async () => {
    const { reply } = await sendThen(12)
    const was = shown()
    await reply()
    expect(shown()).toBe(was)
    await go(7)
    await later(600)
    expect(mainBox()?.value).toBe('')
    expectRead([])
  })
  it('設定の画面：画面は変わらず、戻っても残らない /E19/S15', async () => {
    const { reply } = await sendThen(15)
    const was = shown()
    await reply()
    expect(shown()).toBe(was)
    await goTo('/w/3/c/7')
    await later(600)
    expect(mainBox()?.value).toBe('')
    expectRead([])
  })
  it('ログインの画面：画面は変わらず、入ると残っていない /E19/S19', async () => {
    const { reply } = await sendThen(19)
    const was = shown()
    await reply()
    expect(shown()).toBe(was)
    await loginAgain()
    await later(900)
    expect(mainBox()?.value).toBe('')
    expectRead([])
  })
  it('作り直しの読み込み中：読み終えると残っていない /E19/S23', async () => {
    const { reply, release: open } = await sendThen(23)
    await reply()
    await open?.()
    await later(900)
    expect(mainBox()?.value).toBe('')
    expectRead([])
  })
})

// 覚えに書けなくして、添付を断らせてから、状態になる。
async function brokenRefused(s: number, opts: Parameters<typeof enter>[1] = {}) {
  let restore = () => {}
  const e = await enterWith(
    s,
    async () => {
      restore = breakStorage('drafts')
      await refuseTooLarge()
    },
    opts,
  )
  expect(stored()).not.toContain(tooLargeLine())
  return { ...e, restore: () => restore() }
}
// 欄のある画面の行に、理由が出ている。
const rowHasReason = () => {
  const row = reasonRowOf(NAME)
  expect(row?.textContent).toContain(tooLargeLine())
}

describe('E20 覚えに書けない（ページの中の控えから同じに出る）', () => {
  it.each([
    [7, '/E20/S7'],
    [8, '/E20/S8'],
    [9, '/E20/S9'],
    [10, '/E20/S10'],
  ])('読むだけの部品に、名前と理由が出る（S%i） %s', async (s) => {
    const e = await brokenRefused(s)
    try {
      expectRead([NAME], [tooLargeLine()])
    } finally {
      e.restore()
    }
  })
  it('ほかの会話を見てから戻ると、欄の行に理由が出る /E20/S12', async () => {
    const e = await brokenRefused(12)
    try {
      await go(7)
      await later(600)
      rowHasReason()
    } finally {
      e.restore()
    }
  })
  it('設定の画面から戻ると、欄の行に理由が出る /E20/S15', async () => {
    const e = await brokenRefused(15)
    try {
      await goTo('/w/3/c/7')
      await later(600)
      rowHasReason()
    } finally {
      e.restore()
    }
  })
  it('ログインし直した画面の欄の行に理由が出る /E20/S18', async () => {
    const e = await brokenRefused(18)
    try {
      rowHasReason()
    } finally {
      e.restore()
    }
  })
  it('ログインの画面から入ると、欄の行に理由が出る /E20/S19', async () => {
    const e = await brokenRefused(19)
    try {
      await loginAgain()
      await later(900)
      rowHasReason()
    } finally {
      e.restore()
    }
  })
  it.each([
    [22, '/E20/S22'],
    [23, '/E20/S23'],
  ])('読み込み中から出たあと、欄の行に理由が出る（S%i） %s', async (s) => {
    const e = await brokenRefused(s)
    try {
      await e.release?.()
      await later(900)
      rowHasReason()
    } finally {
      e.restore()
    }
  })
})

describe('E21 「編集をやめる」（読み込み失敗の列）', () => {
  it('読めない枠は列が読み込み失敗になっても残り、「編集をやめる」で名前もすぐ消える /E21/S8', async () => {
    const { x } = await enter(9)
    x.leave()
    const open = x.slow(WS)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('この会話は見つかりません。')).toBeTruthy())
    x.rejoin()
    keepFailing(x)
    await release(open)
    await later(900)
    // 列の分と、読めない枠の分の 2 つ。
    await until(() => expect(screen.getAllByRole('button', { name: 'もう一度試す' })).toHaveLength(2))
    expect(screen.getByText(LOOKUP)).toBeTruthy()
    expectRead([NAME])
    await click(screen.getByRole('button', { name: '編集をやめる' }))
    await later(300)
    expectRead([])
    expect(stored()).not.toContain(NAME)
  })
})

describe('E22 薄の操作（読み込み失敗の列）', () => {
  it('薄の「取り消す」は、下の入力欄の断られた行に触れない /E22/S8', async () => {
    const x = world()
    await start()
    x.failOnce(POST, () => Promise.reject(new TypeError('Failed to fetch')))
    await type(mainBox() as HTMLElement, THIN)
    await click(button(composer(), '送信'))
    await later(300)
    await refuseTooLarge(await pickFile(composer()))
    await startEditing()
    await refuseTooLarge(await pickFile(editRow(), 'e.png'))
    await go(8)
    keepFailing(x)
    await go(7)
    await later(600)
    // この列には入力欄もあり、その断られた行には「×」がある（S1 の分）。読むだけの部品には、編集の分だけが出て、ボタンはない。
    const expectBoth = () => {
      expect({ names: listedNames(), reasons: reasonLines() }).toEqual({ names: ['e.png'], reasons: [tooLargeLine('e.png')] })
      expect(retryButtons()).toEqual([])
      expect(removeButtons()).toEqual([within(composer()).getByRole('button', { name: `${NAME} を外す` })])
    }
    expectBoth()
    await click(button(document.body, '取り消す'))
    await later(600)
    expect(shown()).not.toContain(THIN)
    expect(items()).toEqual([`${NAME}:refused`])
    expectBoth()
  })
})

describe('E24 理由が当てはまらなくなる', () => {
  it('読み込み失敗の列：相手が戻ると、理由を「アップロードできませんでした。」だけに替える。「もう一度」は出さない /E24/S8', async () => {
    const { partner } = await dmEditFailed()
    expectRead([NAME], [`${NAME}：${PARTNER.message}`])
    await partner(true)
    expectRead([NAME], [`${NAME}：${MSG_UPLOAD_FAILED}`])
  })
})

describe('E25 相手の確かめの返事（読み込み失敗の列）', () => {
  it('探している間に列が読み込み失敗になっても、返事で記録へ移り、名前が出る /E25/S8', async () => {
    const { x, release: answer } = await enter(21)
    x.leave()
    const open = x.slow(WS)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('この会話は見つかりません。')).toBeTruthy())
    x.rejoin()
    keepFailing(x)
    await release(open)
    await later(900)
    await until(() => expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeTruthy())
    x.w.deleteExt(2)
    await answer?.()
    await later(900)
    await until(() => expect(screen.getByText(LOST)).toBeTruthy())
    expectRead([NAME])
    expect(readTexts()).toContain(EDIT)
  })
})

// ---- 部品 P1：読むだけの部品（知らせの枠と、列の中の枠） ----

// #secret が削除されて、全員のチャンネルの上に知らせが出ている。
async function inNotice(then: () => Promise<unknown> = () => refuseTooLarge()) {
  return enterWith(11, then)
}

describe('部品 P1 読むだけの部品', () => {
  it('押す物がない：欄に、ボタンはない /P1/二重押し', async () => {
    await enterRefused(9)
    expectRead([NAME], [tooLargeLine()])
    const boxes = [...document.querySelectorAll<HTMLElement>('.leftover-files, .leftover-reason')].map((p) => p.closest('.leftover') as HTMLElement)
    expect(boxes.length).toBeGreaterThan(0)
    for (const box of boxes) {
      expect(within(box).queryAllByRole('button')).toEqual([])
    }
  })
  it('ほかのタブでログアウトすると、出ていた名前と理由は消える /P1/ほかのタブ', async () => {
    await inNotice()
    expectRead([NAME], [tooLargeLine()])
    countLogout()
    await tellLogout()
    await later(900)
    expect(shown()).not.toContain(NAME)
    expect(shown()).not.toContain(tooLargeLine())
  })
  it('返事と、ほかのチャンネルの削除が同時に起きる：それぞれの枠が書き直される /P1/同時(2人)', async () => {
    const { x } = await enterWith(11, () => {}, { channels: [{ id: 9, kind: 'channel', name: 'other', is_private: false, is_general: false, joined: true, member_count: 2 }] })
    expectRead([NAME])
    x.w.removeChannel(9)
    const done = refuseTooLarge()
    push({ type: 'channels', workspace_id: 3 })
    await done
    await later(600)
    expect(noticeText('secret')).not.toBeNull()
    expectRead([NAME], [tooLargeLine()])
  })
  it('つなぎ直しても送り直さない（「もう一度」はない） /P1/通信のやり直し', async () => {
    await inNotice(() => respond(500, NF))
    const n = FakeXHR.instances.length
    lineBack()
    await later(900)
    expect(FakeXHR.instances).toHaveLength(n)
    expectRead([NAME])
  })
  it('1 日より後に開いても、名前は残る /P1/定期的な処理', async () => {
    await inNotice(() => finishLast())
    const later_ = Date.now() + 25 * 60 * 60 * 1000
    const spy = vi.spyOn(Date, 'now').mockReturnValue(later_)
    try {
      await backToTab()
      lineBack()
      await later(900)
      expectRead([NAME])
    } finally {
      spy.mockRestore()
    }
  })
  it('返事が遅く着いても、開いたままの枠に理由が出る /P1/遅れ', async () => {
    await inNotice(() => Promise.resolve())
    // 30 秒進まないと失敗になるので、その手前まで待つ。
    await later(20_000)
    expectRead([NAME])
    await refuseTooLarge()
    expectRead([NAME], [tooLargeLine()])
  })
  it('失敗は名前だけ、断りは理由も出る /P1/失敗', async () => {
    const x = world()
    await start()
    await writeMain(false)
    await respond(500, NF)
    await refuseTooLarge(await pickFile(composer(), 'big.png'))
    await go(8)
    x.w.removeChannel(7)
    await channelsNotice()
    expectRead([NAME, 'big.png'], [tooLargeLine('big.png')])
  })
  it('状態が変わっても（見つからない → 削除）中身は保たれて書き直される /P1/途中で状態が変わる', async () => {
    const { x, release: open } = await enterRefused(5)
    expectRead([NAME], [tooLargeLine()])
    x.s.access = 'in'
    x.w.removeChannel(7)
    await open?.()
    await later(900)
    expectRead([NAME], [tooLargeLine()])
  })
  it('離れて戻ると、同じ中身が出る /P1/途中で離れる', async () => {
    await inNotice()
    await goTo('/workspaces/new')
    await goTo('/w/3/c/8')
    await later(900)
    expectRead([NAME], [tooLargeLine()])
  })
  it('名前が 0 件なら「添付していたファイル」の行を出さない /P1/境目', async () => {
    await writeOnlyText()
    expect(noticeText('secret')).not.toBeNull()
    expect(readTexts()).toEqual([TEXT])
    expect(document.querySelectorAll('.leftover-files, .leftover-reason')).toHaveLength(0)
    expect(shown()).not.toContain('添付していたファイル')
  })
  it('読み込み直しても、覚えから名前と理由が出る /P1/読み込み直し', async () => {
    await inNotice()
    await reloadHere()
    expectRead([NAME], [tooLargeLine()])
  })
  it('ログインが切れると画面ごと消え、入り直すと出る /P1/ログイン切れ', async () => {
    const { x } = await inNotice()
    await expire(x)
    expect(shown()).not.toContain(NAME)
    await loginAgain()
    await later(900)
    expectRead([NAME], [tooLargeLine()])
  })
})

// 文だけの書きかけを置いて、チャンネルを削除する。
async function writeOnlyText() {
  const x = world()
  await start()
  await type(mainBox() as HTMLElement, TEXT)
  await go(8)
  x.w.removeChannel(7)
  await channelsNotice()
  await until(() => expect(noticeText('secret')).not.toBeNull())
}

describe('境目・量', () => {
  it('添付 0 件・文だけ：読むだけの欄に文だけが出る /B1', async () => {
    const x = world()
    await start()
    await type(mainBox() as HTMLElement, TEXT)
    x.leave()
    x.slow(WS)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('この会話は見つかりません。')).toBeTruthy())
    expect(readTexts()).toEqual([TEXT])
    expect(document.querySelectorAll('.leftover-files, .leftover-reason')).toHaveLength(0)
  })
  it('同じ名前の別のファイルは、2 つとも名前と理由が出る /B8', async () => {
    const x = world()
    await start()
    await writeMain(false)
    await refuseTooLarge()
    await refuseTooLarge(await pickFile(composer(), NAME))
    await go(8)
    x.w.removeChannel(7)
    await channelsNotice()
    expectRead([NAME, NAME], [tooLargeLine(), tooLargeLine()])
  })
  it('長い名前・絵文字の名前は、そのまま出て、行が折り返せる /B9', async () => {
    const long = `${'とても長い名前'.repeat(20)}🎉👨‍👩‍👧.png`
    const x = world()
    await start()
    await refuseTooLarge(await pickFile(composer(), long))
    await go(8)
    x.w.removeChannel(7)
    await channelsNotice()
    expectRead([long], [tooLargeLine(long)])
    // 区切りのない長い名前が横にはみ出さない指定（テストが置いた形：.leftover-files を選び方にふくむ決まり）。
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
    expect(css).toMatch(/\.leftover-files[^{}]*\{[^}]*overflow-wrap:\s*anywhere/)
  })
})
