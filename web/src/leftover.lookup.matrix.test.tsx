// L-11 の段 7「読めない枠」（決まり R12）の 34 マス。1 マス 1 本。名前の終わりの「/E25/S21」「/P12/遅れ」が表のマス。
// R12：編集の相手を探すのが止まった時（古い分の読み込みが失敗した時もふくむ）は、読むだけの枠を出す。
// 枠の「もう一度試す」は、古い分の読み込みもやり直す。読み込み中は出さない。
// S21（相手を探し中）は、相手の 1 件の読みは返り、古い分の読み込みを待っている形で作る。
import { act, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MSG_UPLOAD_FAILED } from './lib/attachmentUploads.ts'
import { writeDraftBody } from './lib/messageDrafts.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { ch, push } from './test/editWorld.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { until } from './test/heldClock.ts'
import { json } from './test/helpers.tsx'
import {
  C7,
  EDIT,
  NAME,
  WS,
  attach,
  button,
  click,
  down,
  go,
  later,
  lineBack,
  many,
  one,
  release,
  start,
  type,
  type X,
} from './test/goneWorld.ts'
import {
  NOT_JOINED,
  PARTNER,
  backToTab,
  closeNotice,
  kickHere,
  noticeBox,
  pickFile,
  readTexts,
  expectRead,
  refuseTooLarge,
  reloadHere,
  respond,
  tooLargeLine,
} from './test/leftoverRead.tsx'
import {
  THIN,
  answerPicker,
  channelsNotice,
  composer,
  editBox,
  editItems,
  editRow,
  enter,
  expire,
  failedThin,
  goTo,
  installLeftoverHooks,
  items,
  loginAgain,
  loginScreen,
  noticeText,
  openPicker,
  shown,
  startEditing,
  world,
} from './test/leftoverWorld.tsx'
import { T, mainRowWith, tmk, trange } from './test/threadWorld.tsx'

installLeftoverHooks()

const NOT_LOADED = '編集中の文がありますが、メッセージを読み込めませんでした。'
const OLDER = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?before=\d+$/
const LATE = 'late.png'
const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')

// ---- 読めない枠 ----

const frameBox = () => screen.queryByText(NOT_LOADED)?.closest<HTMLElement>('.channel-notice') ?? null
// 枠が出ていて、編集中の文・名前・理由が出ている。枠に「×」「もう一度（アップロード）」はない（R3）。
function expectFrame(names: string[], reasons: string[] = []) {
  const box = frameBox()
  expect(box, '読めない枠がない').not.toBeNull()
  const b = box as HTMLElement
  expect({
    texts: [...b.querySelectorAll('textarea')].map((t) => t.value),
    names: [...b.querySelectorAll('.leftover-files')].flatMap((p) => (p.textContent ?? '').replace('添付していたファイル：', '').split('、')).sort(),
    reasons: [...b.querySelectorAll('.leftover-reason')].map((p) => p.textContent ?? ''),
  }).toEqual({ texts: [EDIT], names: [...names].sort(), reasons })
  expect([...b.querySelectorAll('button')].map((e) => e.textContent)).toEqual(['もう一度試す', '編集をやめる'])
  expect(editBox()).toBeNull()
}
const frameRetry = () => button(frameBox() as HTMLElement, 'もう一度試す')
// 一覧の上の、古い分の読み込みのボタン（失敗のあとは「もう一度試す」）。
const olderRetry = () =>
  screen.getAllByRole('button', { name: 'もう一度試す' }).find((b) => frameBox()?.contains(b) !== true) as HTMLElement
const untilField = async () => {
  await later(900)
  await until(() => expect(editBox()?.value).toBe(EDIT))
  expect(screen.queryByText(NOT_LOADED)).toBeNull()
}

// ---- 状態まで進む ----

// 待っている古い分の読み込みを持つ形（S21）。failOlder で失敗させる。
async function holdOlder(x: X, answerOne: () => Promise<void>) {
  const older = x.hold(OLDER)
  await answerOne()
  await until(() => expect(older.hit).toBe(true))
  const failOlder = async () => {
    await release(() => older.go(down))
    await later(600)
  }
  return { older, failOlder }
}
async function searching(opts: Parameters<typeof enter>[1] = {}) {
  const e = await enter(21, opts)
  const h = await holdOlder(e.x, e.release as () => Promise<void>)
  return { x: e.x, ...h }
}
// 断られた行（大きさ）を編集の欄に置いてから、探し中へ。
const searchingRefused = (opts: Parameters<typeof enter>[1] = {}) => searching({ done: false, before: () => refuseTooLarge(), ...opts })
// 古い分の読み込みが失敗して、読めない枠が出ている（S9）。
async function olderFailed(opts: Parameters<typeof enter>[1] = {}) {
  const s = await searching(opts)
  await s.failOlder()
  expectFrame([NAME])
  return s
}
// 相手がいる DM で、探し中へ。
async function searchingDm() {
  const dm = { partnerActive: true }
  const x = world({ dm, messages: many() })
  await start()
  await click(screen.getByRole('button', { name: T.OLDER }))
  await until(() => expect(mainRowWith('本文2')).toBeTruthy())
  await attach(false, await startEditing(2))
  await go(8)
  const h = x.hold(one(2))
  await go(7)
  await until(() => expect(h.hit).toBe(true))
  const o = await holdOlder(x, () => release(() => h.go()))
  return { x, dm, ...o }
}

describe('E1〜E5 探している間に、ファイルと返事が来る', () => {
  it('窓の答え：編集の入れ物へ入り、読み込みが失敗した時の枠に名前が出る /E1/S21', async () => {
    let input: HTMLInputElement | null = null
    const { failOlder } = await searching({ before: async () => (input = await openPicker(editRow())) })
    await answerPicker(input as unknown as HTMLInputElement, LATE)
    await until(() => expect(editItems(2).join()).toContain(LATE))
    await failOlder()
    expectFrame([NAME, LATE])
  })
  it.each([
    ['/E2/S21', 201, { attachment: att(500, NAME) }, [] as string[]],
    ['/E3/S21', 500, { code: 'internal', message: 'x' }, [] as string[]],
    ['/E5/S21', 413, { code: 'attachment_too_large', message: '大きすぎます' }, [tooLargeLine()]],
  ] as [string, number, unknown, string[]][])('返事が来ても画面は変わらず、枠が出る時に今の中身が出る %s', async (_cell, status, body, reasons) => {
    const { failOlder } = await searching({ done: false })
    const was = shown()
    await respond(status, body)
    expect(shown()).toBe(was)
    expect(frameBox()).toBeNull()
    await failOlder()
    expectFrame([NAME], reasons)
  })
  it('もう書けない断り：画面は変わらず、枠が出る時に理由つきで出る /E4/S21', async () => {
    const { x, failOlder } = await searching({ done: false })
    // 断りのあとの一覧の読み直しは待たせる（届くと「入っている」と分かり、理由が当てはまらなくなる）。
    x.hold(WS)
    const was = shown()
    await respond(403, NOT_JOINED)
    expect(shown()).toBe(was)
    await failOlder()
    expectFrame([NAME], [`${NAME}：${NOT_JOINED.message}`])
  })
})

describe('E7〜E12 探している間の、枠の操作と、ほかの人の操作', () => {
  it('別の会話の知らせを「閉じる」：この会話の分は残り、枠に出る /E7/S21', async () => {
    const { x, failOlder } = await searching({
      channels: [ch(9, 'other')],
      before: () => act(() => void writeDraftBody(1, 9, '別の会話の書きかけ')),
    })
    x.w.removeChannel(9)
    await channelsNotice()
    await until(() => expect(noticeText('other')).not.toBeNull())
    await closeNotice(noticeBox('#other は削除されました'))
    await failOlder()
    expectFrame([NAME])
  })
  it('チャンネルが削除される：知らせに、文・名前・理由が出る /E8/S21', async () => {
    const { x, failOlder } = await searchingRefused()
    x.w.removeChannel(7)
    await channelsNotice()
    await failOlder()
    await until(() => expect(noticeText()).not.toBeNull())
    expect(readTexts()).toContain(EDIT)
    expectRead([NAME], [tooLargeLine()])
  })
  it('抜ける：非公開の知らせに、文・名前・理由が出る /E9/S21', async () => {
    const { x, failOlder } = await searchingRefused()
    x.leave()
    await channelsNotice()
    await failOlder()
    await until(() => expect(screen.getByText('#secret から抜けました')).toBeTruthy())
    expect(readTexts()).toContain(EDIT)
    expectRead([NAME], [tooLargeLine()])
  })
  it('DM の相手が去る・戻る：枠と記録はそのまま。戻ると理由が消える /E10/S21', async () => {
    const { dm, failOlder } = await searchingDm()
    dm.partnerActive = false
    push({ type: 'members', workspace_id: 3 })
    await later(600)
    await respond(409, PARTNER)
    await failOlder()
    expectFrame([NAME], [`${NAME}：${PARTNER.message}`])
    dm.partnerActive = true
    push({ type: 'members', workspace_id: 3 })
    await later(600)
    expectFrame([NAME], [`${NAME}：${MSG_UPLOAD_FAILED}`])
  })
  it('外される：退出の画面に、文・名前・理由が出る /E12/S21', async () => {
    const { x } = await searchingRefused()
    await kickHere(x)
    expect(readTexts()).toContain(EDIT)
    expectRead([NAME], [tooLargeLine()])
  })
})

describe('E15〜E18 探している間の、画面の出入り', () => {
  it('ログインが切れて入り直す：探し直して、読み込めなければ枠に出る /E15/S21', async () => {
    const { x } = await searchingRefused()
    await expire(x)
    expect(shown()).not.toContain(NAME)
    x.failOnce(OLDER, down)
    await loginAgain()
    await later(900)
    expect(x.s.fails).toEqual([])
    expectFrame([NAME], [tooLargeLine()])
  })
  it('読み込み直す：覚えから、断られた行の名前と理由が枠に出る /E16/S21', async () => {
    const { x } = await searchingRefused()
    x.failOnce(OLDER, down)
    await reloadHere()
    expect(x.s.fails).toEqual([])
    expectFrame([NAME], [tooLargeLine()])
  })
  it('タブに戻る：2 つにならず、送り直さない /E17/S21', async () => {
    const { failOlder } = await searchingRefused()
    const n = FakeXHR.instances.length
    await backToTab()
    await failOlder()
    expectFrame([NAME], [tooLargeLine()])
    expect(screen.getAllByText(NOT_LOADED)).toHaveLength(1)
    expect(FakeXHR.instances).toHaveLength(n)
  })
  it('移って戻る：相手を聞き直し、読み込めなければ枠が出る /E18/S21', async () => {
    const { x } = await searchingRefused()
    await go(8)
    x.failOnce(OLDER, down)
    x.mark()
    await go(7)
    await later(900)
    expect(x.s.fails).toEqual([])
    expect(x.count(one(2))).toBe(1)
    expectFrame([NAME], [tooLargeLine()])
  })
  it('読めない枠のまま移って戻る：聞き直して、また枠が出る /E18/S9', async () => {
    const { x } = await olderFailed()
    await go(8)
    x.failOnce(OLDER, down)
    x.mark()
    await go(7)
    await later(900)
    expect(x.s.fails).toEqual([])
    expect(x.count(one(2))).toBe(1)
    expectFrame([NAME])
  })
})

describe('E19〜E25 探している間の、送信・覚え・ほかの操作', () => {
  it('下の入力欄から送る：入力欄の分は消え、編集の分は変わらない /E19/S21', async () => {
    const { x, failOlder } = await searching({
      before: async () => {
        await type(composer().querySelector('textarea') as HTMLElement, '本流の文')
        const up = await pickFile(composer(), 'main.png')
        await respond(201, { attachment: att(501, 'main.png') }, up)
      },
    })
    await click(button(composer(), '送信'))
    await later(900)
    expect(x.w.posts().map((p) => p.body)).toEqual(['本流の文'])
    expect(items()).toEqual([])
    await failOlder()
    expectFrame([NAME])
  })
  it('覚えに書けない：ページの中の控えから、枠に同じに出る /E20/S21', async () => {
    const { failOlder } = await searching({ done: false })
    const restore = breakStorage('drafts')
    try {
      await refuseTooLarge()
      await failOlder()
      expect(stored()).not.toContain(tooLargeLine())
      expectFrame([NAME], [tooLargeLine()])
    } finally {
      restore()
    }
  })
  it('別の「編集」は止まり、何も消さない /E21/S21', async () => {
    const { failOlder } = await searching()
    await click(button(mainRowWith('本文60'), '編集'))
    expect(screen.getByText(/^編集中の文があります。/)).toBeTruthy()
    expect(editItems(2)).toEqual([`${NAME}:done`])
    await failOlder()
    expectFrame([NAME])
  })
  it('薄いメッセージを「取り消す」：薄だけが消え、編集の分は枠に出る /E22/S21', async () => {
    let world_: X | null = null
    const { failOlder } = await searching({
      onWorld: (x) => (world_ = x),
      before: () => failedThin(world_ as unknown as X),
    })
    await click(button(document.body, '取り消す'))
    await later(600)
    expect(shown()).not.toContain(THIN)
    await failOlder()
    expectFrame([NAME])
  })
  it('理由が当てはまらなくなる：枠の理由が「アップロードできませんでした。」だけに替わる /E24/S21', async () => {
    const { x, failOlder } = await searching({ done: false })
    const list = x.hold(WS)
    await respond(403, NOT_JOINED)
    await failOlder()
    expectFrame([NAME], [`${NAME}：${NOT_JOINED.message}`])
    expect(list.hit).toBe(true)
    await release(() => list.go())
    await later(600)
    expectFrame([NAME], [`${NAME}：${MSG_UPLOAD_FAILED}`])
  })
  it('古い分の読み込みが失敗する：文と名前の読めない枠が出る /E25/S21', async () => {
    const { failOlder } = await searching()
    expect(frameBox()).toBeNull()
    await failOlder()
    expectFrame([NAME])
  })
  it('読めない枠の「もう一度試す」：古い分も読み直して、編集の欄に替わる /E25/S9', async () => {
    const { x } = await olderFailed()
    x.mark()
    await click(frameRetry())
    await untilField()
    expect(x.count(OLDER)).toBe(1)
  })
})

describe('P12 読めない枠の条件（R12）', () => {
  it('「もう一度試す」の 2 回押し：読み直しは 1 回 /P12/二重押し', async () => {
    const { x } = await olderFailed()
    const old = frameRetry()
    x.mark()
    await click(old)
    await click(old)
    await untilField()
    expect(x.count(one(2))).toBe(1)
    expect(x.count(OLDER)).toBe(1)
  })
  it('ほかの画面で消された：「もう一度試す」の答えで、記録の枠へ移る /P12/ほかのタブ', async () => {
    const { x } = await olderFailed()
    x.w.deleteExt(2)
    await click(frameRetry())
    await later(900)
    expect(frameBox()).toBeNull()
    expectRead([NAME])
    expect(readTexts()).toEqual([EDIT])
  })
  it('聞き直しと削除が同時：記録の枠が 1 つだけできる /P12/同時', async () => {
    const { x } = await olderFailed()
    const h = x.hold(one(2))
    await click(frameRetry())
    await until(() => expect(h.hit).toBe(true))
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    await release(() => h.go())
    await later(900)
    expect(frameBox()).toBeNull()
    expectRead([NAME])
    expect(readTexts()).toEqual([EDIT])
  })
  it('やり直しがまた失敗しても、もう一度やり直せる /P12/通信のやり直し', async () => {
    const { x } = await olderFailed()
    x.mark()
    x.failOnce(OLDER, down)
    await click(frameRetry())
    await later(900)
    expectFrame([NAME])
    await click(frameRetry())
    await untilField()
    expect(x.count(OLDER)).toBe(2)
  })
  it('一覧の読み直しでは、枠は変わらず、古い分を読み直さない /P12/定期的な処理', async () => {
    const { x } = await olderFailed()
    x.mark()
    await channelsNotice()
    await later(30_000)
    expectFrame([NAME])
    expect(x.count(OLDER)).toBe(0)
  })
  it('読み込み中は、時間がたっても出さない。失敗したら出る /P12/遅れ', async () => {
    const { failOlder } = await searching()
    // 20 秒たつと、読み込みは時間切れの失敗になる（api/client.ts の REQUEST_TIMEOUT_MS）ので、その手前まで待つ。
    await later(15_000)
    expect(frameBox()).toBeNull()
    await failOlder()
    expectFrame([NAME])
  })
  it('古い分が失敗の形の時に出る：一覧の上の「もう一度試す」と、枠の「もう一度試す」 /P12/失敗', async () => {
    await olderFailed()
    expect(olderRetry()).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'もう一度試す' })).toHaveLength(2)
  })
  it('枠が出ている間に古い分が読めた：欄に替わり、枠にあったフォーカスは欄へ /P12/途中で状態が変わる', async () => {
    await olderFailed()
    act(() => frameRetry().focus())
    await click(olderRetry())
    await untilField()
    expect(document.activeElement).toBe(editBox())
  })
  it('枠から離れて戻る：相手を聞き直して、欄が出る /P12/途中で離れる', async () => {
    const { x } = await olderFailed()
    await go(8)
    x.mark()
    await go(7)
    await untilField()
    expect(x.count(one(2))).toBe(1)
  })
  it('相手が古い分のどこにもない：端まで読んでから枠が出る /P12/境目', async () => {
    const x = world({ messages: trange(1, 120) })
    await start()
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(mainRowWith('本文21')).toBeTruthy())
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(mainRowWith('本文2')).toBeTruthy())
    await startEditing(2)
    await go(8)
    // 一覧には出ないのに、1 件の読みは「ある」と答える。
    x.w.msgs = x.w.msgs.filter((m) => m.id !== 2)
    const h = x.hold(one(2))
    const first = x.hold(OLDER)
    const second = x.hold(OLDER)
    await go(7)
    await until(() => expect(h.hit).toBe(true))
    await release(() => h.go(() => json(200, { message: tmk(2) })))
    await until(() => expect(first.hit).toBe(true))
    expect(frameBox()).toBeNull()
    await release(() => first.go())
    await until(() => expect(second.hit).toBe(true))
    expect(frameBox()).toBeNull()
    await release(() => second.go())
    await later(900)
    expectFrame([])
  })
  it('読み込み直すと最初から聞き、聞いている間は出さない /P12/読み込み直し', async () => {
    const { x } = await olderFailed()
    const h = x.hold(one(2))
    x.failOnce(OLDER, down)
    await reloadHere()
    await until(() => expect(h.hit).toBe(true))
    expect(frameBox()).toBeNull()
    await release(() => h.go())
    await later(900)
    expectFrame([NAME])
  })
  it('ログインが切れると、枠も中身も画面から消える /P12/ログイン切れ', async () => {
    const { x } = await olderFailed()
    await expire(x)
    expect(loginScreen()).not.toBeNull()
    expect(frameBox()).toBeNull()
    expect(shown()).not.toContain(EDIT)
    expect(shown()).not.toContain(NAME)
    expect(stored()).toContain(NAME)
  })
})

// マスの数には入れない。
describe('表のほか', () => {
  it('途中を開いた形で相手が窓の外：古い分を端まで読んでから、読めない枠が出る（R12・P12）', async () => {
    const x = world({ messages: trange(1, 120) })
    // 偽のサーバーは around= を知らないので、足す：40 番のまわり（15〜64）。古い側にも新しい側にも続きがある。
    x.w.on(`GET ${C7}?around=40`, async () => {
      const page = (await (await fetch(`${C7}?after=14`)).json()) as object
      return json(200, { ...page, has_older: true, has_newer: true })
    })
    await start()
    await attach(true, await startEditing(100))
    await go(8)
    const older = x.hold(OLDER)
    await goTo('/w/3/c/7?at=40')
    await until(() => expect(older.hit).toBe(true))
    // 途中を開いている：窓の中の行はあり、編集の相手（100 番）はない。読んでいる間は枠を出さない。
    expect(mainRowWith('本文40')).toBeTruthy()
    expect(screen.queryByText('本文100')).toBeNull()
    expect(frameBox()).toBeNull()
    await release(() => older.go())
    await later(900)
    expect(x.count(one(100))).toBe(1)
    expect(x.count(OLDER)).toBe(1)
    expect(screen.getByText('本文1')).toBeTruthy()
    expect(screen.queryByText('本文100')).toBeNull()
    expectFrame([NAME])
  })
})
