// L-11 の段 5「相手がいない DM の枠」（決まり R6・R3）：相手がいない DM の入力欄の場所の枠に、
// 添付の見本・断られた行・「×」・途中だったファイルの知らせを出す。「もう一度」は出さない（送れないため）。
// 手がかりの文は、添付だけでも出す：「書きかけは、この人がワークスペースに戻ると入力欄に戻ります。」。
// 途中の知らせの文は、選ぶ所がないので「…ファイルは添付していません。」。
// 「×」のあとは、次の「×」→ 前の「×」→「この人はワークスペースにいません」の文へフォーカスを移す。
// 1 マス 1 本。名前の終わりの「/E4/S4」などが表のマス。中身は、文ではなく添付だけを置く（今の枠が出すのは入力欄の文だけ）。
// テストが置いた形（一覧に名前がないもの）：枠は今の .dm-gone、「×」の名前は見本と同じ「{ファイル名} を外す」。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeDraftBody } from './lib/messageDrafts.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { flush, pass, until } from './test/heldClock.ts'
import { json, returnToTab } from './test/helpers.tsx'
import { ch } from './test/editWorld.tsx'
import {
  EDIT,
  NAME,
  POST,
  WS,
  attach,
  button,
  click,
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
  DM_HINT,
  GONE,
  PARTNER,
  answerAndUpload,
  awayAndBack,
  goneBox,
  goneDm,
  goneText,
  hintShown,
  interruptedText,
  partnerLeaves,
  partnerSays,
  pick,
  remove,
  retry,
  rowText,
  theGoneBox,
  type Dm,
} from './test/leftoverHints.tsx'
import {
  TEXT,
  THIN,
  addFailed,
  composer,
  countLogout,
  editBox,
  editRow,
  expire,
  failedThin,
  failUpload,
  finishUpload,
  goTo,
  installLeftoverHooks,
  items,
  loading,
  loginAgain,
  loginScreen,
  mainBox,
  noticeText,
  openPicker,
  recheck,
  reload,
  removeButtons,
  retryButtons,
  shown,
  startEditing,
  tellLogout,
  world,
} from './test/leftoverWorld.tsx'
import { kickHere, noticeBox } from './test/leftoverRead.tsx'
import { passTime, pressClick, pressDown, pressUp, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import { T, mainRowWith, threadColumn } from './test/threadWorld.tsx'

installLeftoverHooks()
afterEach(() => unwatchPresses())
vi.setConfig({ testTimeout: 20_000 })

const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
const posting = () => FakeXHR.instances.length
const respond = async (status: number, body: unknown, up: FakeXHR = FakeXHR.instances.at(-1) as FakeXHR) => {
  up.respond(status, body as never)
  await flush(8)
  await later(600)
}
const done = async (up: FakeXHR, name: string, id = 501) => {
  up.respond(201, { attachment: att(id, name, { size_bytes: 8 }) })
  await flush(8)
}
// 相手がいる間に、本流の欄に添付（終わった物、または途中の物）だけを置く。
const withFile = (ok = true) => goneDm(() => attach(ok, composer()))
// 2 つ目を足す（終わった物）。
const addDone = async (name: string, id: number) => done(await pick(composer(), name), name, id)
// 枠に、その名前の見本があって「×」が押せる。「もう一度」は枠のどこにもない。
function expectSample(name = NAME, scope = theGoneBox()) {
  expect(remove(scope, name), `${name} の「×」がない`).not.toBeNull()
  expect(within(scope).queryAllByRole('button', { name: / をもう一度アップロード$/ })).toEqual([])
}
const expectHint = () => expect(hintShown(DM_HINT), '相手がいない DM の手がかりがない').toBe(true)
const boxNames = () => removeButtons().filter((b) => theGoneBox().contains(b)).map((b) => b.getAttribute('aria-label'))

describe('E1〜E5 添付が入る・終わる・失敗・断り', () => {
  it('窓を開いている間に相手が去って、選ぶ：409 の行になり、理由と「×」が出る /E1/S4', async () => {
    let input: HTMLInputElement | null = null
    await goneDm(async () => {
      input = await openPicker(composer())
    })
    const up = await answerAndUpload(input as unknown as HTMLInputElement, 'late.png')
    await respond(409, PARTNER, up)
    expect(items()).toEqual(['late.png:failed'])
    expectSample('late.png')
    expect(rowText(theGoneBox(), 'late.png')).toContain(PARTNER.message)
    expectHint()
  })
  it('終わると、枠の見本が完了になる。「×」がある /E2/S4', async () => {
    await withFile(false)
    await finishUpload()
    expect(items()).toEqual([`${NAME}:done`])
    expectSample()
    expect(within(theGoneBox()).queryByRole('progressbar')).toBeNull()
  })
  it('通信の失敗：失敗の形で、「もう一度」はなく「×」がある /E3/S4', async () => {
    await withFile(false)
    await failUpload()
    expect(items()).toEqual([`${NAME}:failed`])
    expectSample()
    expect(rowText(theGoneBox(), NAME)).toBe(`${NAME}：アップロードできませんでした。`)
  })
  // Q-1086：「もう一度」のボタンがない枠では、やり直しを勧めない。相手が戻ってボタンが出ると、元の文に戻る。
  it.each([
    ['短い時間に選びすぎた', 429, { code: 'rate_limited', message: '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。' }],
    ['サーバーの中の失敗', 500, { code: 'internal', message: 'x' }],
    ['理由の分からない断り', 400, { code: 'bad_request', message: '送られた内容を読めません' }],
    ['送っていない添付が多すぎる', 409, { code: 'too_many_unsent_attachments', message: '送っていない添付が多すぎます（30 個まで）。送るか外してから、もう一度選んでください。' }],
  ])('%s：「アップロードできませんでした。」だけを出す', async (_, status, body) => {
    const { dm } = await withFile(false)
    await respond(status, body)
    expect(rowText(theGoneBox(), NAME)).toContain('アップロードできませんでした。')
    expect(theGoneBox().textContent).not.toMatch(/もう一度|してから|読めません/)
    await partnerSays(dm, true)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(rowText(composer(), NAME)).toMatch(status === 500 ? /少ししてから、もう一度試してください。/ : new RegExp(body.message.slice(0, 8)))
  })
  it('もう書けない断り：理由つきの行と「×」。「もう一度」はない /E4/S4', async () => {
    await withFile(false)
    await respond(409, PARTNER)
    expectSample()
    expect(rowText(theGoneBox(), NAME)).toContain(PARTNER.message)
  })
  it('ほかの断り：理由つきの断られた行と「×」 /E5/S4', async () => {
    await withFile(false)
    await respond(413, { code: 'attachment_too_large', message: '大きすぎます' })
    expect(items()).toEqual([`${NAME}:refused`])
    expectSample()
    expect(rowText(theGoneBox(), NAME)).toContain('大きすぎます')
  })
})

describe('E6・E7 「×」・枠の「閉じる」', () => {
  it('「×」は次 → 前 →「この人はワークスペースにいません」の順。途中の「閉じる」も同じ文へ /E6/S4', async () => {
    await goneDm(async () => {
      await attach(true, composer())
      await addDone('b.png', 501)
      await addDone('c.png', 502)
      await pick(composer(), 'stopped.png')
    })
    await reload()
    await later(600)
    expect(theGoneBox().textContent).toContain(interruptedText('stopped.png'))
    expect(theGoneBox().textContent).not.toContain('もう一度選んでください')
    await click(within(theGoneBox()).getByRole('button', { name: '閉じる' }))
    expect(goneText()).toHaveFocus()
    expect(theGoneBox().textContent).not.toContain('stopped.png')
    await click(remove(theGoneBox(), 'b.png') as HTMLElement)
    expect(remove(theGoneBox(), 'c.png')).toHaveFocus()
    await click(remove(theGoneBox(), 'c.png') as HTMLElement)
    expect(remove(theGoneBox(), NAME)).toHaveFocus()
    await click(remove(theGoneBox(), NAME) as HTMLElement)
    expect(goneText()).toHaveFocus()
    expect(items()).toEqual([])
    expect(hintShown(DM_HINT)).toBe(false)
  })
  it('別の会話の枠の「閉じる」は、その会話の分だけ /E7/S4', async () => {
    const dm: Dm = { partnerActive: true }
    writeDraftBody(1, 9, '別の会話の書きかけ')
    const x = world({ dm })
    x.w.channels = [...x.w.channels, ch(9, 'other')]
    await start()
    await attach(true, composer())
    await partnerLeaves(dm)
    x.w.removeChannel(9)
    lineBack()
    await later(600)
    await until(() => expect(noticeText('other')).not.toBeNull())
    await click(button(noticeBox('#other は削除されました'), '閉じる'))
    await later(300)
    expect(noticeText('other')).toBeNull()
    expect(items()).toEqual([`${NAME}:done`])
    expectSample()
  })
})

describe('E10 DM の相手の出入り', () => {
  it('相手が去ると、枠に見本と手がかりが出る /E10/S1', async () => {
    await withFile()
    expect(mainBox()).toBeNull()
    expectSample()
    expectHint()
  })
  it('編集の欄を開いている：入力欄の分だけが枠に出て、編集の分は重ねない /E10/S2', async () => {
    await goneDm(async () => {
      await attach(true, composer())
      await startEditing()
      await done(await pick(editRow(), 'e.png'), 'e.png', 502)
    })
    expect(editBox()?.value).toBe(EDIT)
    expect(boxNames()).toEqual([`${NAME} を外す`])
    expect(remove(editRow(), 'e.png')).not.toBeNull()
  })
  it('相手が戻ると欄に戻り、理由は消える /E10/S4', async () => {
    const { dm } = await withFile(false)
    await respond(409, PARTNER)
    expectSample()
    await partnerSays(dm, true)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(goneBox()).toBeNull()
    expect(rowText(composer(), NAME)).not.toContain(PARTNER.message)
    expect(retry(composer(), NAME)).not.toBeNull()
  })
  it('ログインし直した画面で相手が去る：枠に見本 /E10/S18', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await login()
    lineBack()
    await later(300)
    await attach(true, composer())
    await partnerLeaves(dm)
    expectSample()
    expectHint()
  })
  it('ログインの画面の間に相手が去る：入り直すと枠に見本 /E10/S19', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await attach(true, composer())
    await expire(x)
    dm.partnerActive = false
    await loginAgain()
    await later(600)
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expectSample()
  })
  it('欄のない画面の編集を開いたまま相手が戻る：入力欄が出て、編集の欄はそのまま /E10/S20', async () => {
    const { dm } = await withFile()
    await startEditing()
    expectSample()
    await partnerSays(dm, true)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(remove(composer(), NAME)).not.toBeNull()
    expect(editBox()?.value).toBe(EDIT)
  })
  it('ワークスペースの読み込み中に相手が去る：読み終えると枠に見本 /E10/S22', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await attach(true, composer())
    await goTo('/workspaces/new')
    const h = x.hold(WS)
    await goTo('/w/3/c/7')
    await until(() => expect(h.hit).toBe(true))
    await until(() => expect(loading().length).toBeGreaterThan(0))
    dm.partnerActive = false
    await release(() => h.go())
    await later(600)
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expectSample()
  })
  it('確かめ直しの読み込み中に相手が去る：読み終えると枠に見本 /E10/S23', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    countLogout()
    await attach(true, composer())
    const answer = await recheck(x)
    dm.partnerActive = false
    await answer()
    await later(600)
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expectSample()
  })
})

describe('E11・E12 親が消える・外される', () => {
  it('親が消える：返信の欄の見本は、名前が記録へ移る /E11/S4', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await openThread(2)
    await attach(true)
    await partnerLeaves(dm)
    expectSample(NAME, theGoneBox(threadColumn()))
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    await until(() => expect(lost().flatMap((l) => l.files)).toContain(NAME))
    expect(items('7/2')).toEqual([])
    expect(within(threadColumn()).queryByRole('button', { name: `${NAME} を外す` })).toBeNull()
  })
  it('外される：退出の画面に名前 /E12/S4', async () => {
    const { x } = await withFile()
    expectSample()
    await kickHere(x)
    expect(shown()).toContain(NAME)
    expect(retryButtons()).toEqual([])
    expect(removeButtons()).toEqual([])
  })
})

describe('E15〜E18 期限切れ・読み込み直し・タブに戻る・移る', () => {
  it('期限切れ：同じ人が戻ると枠に見本 /E15/S4', async () => {
    const { x } = await withFile()
    await expire(x)
    expect(shown()).not.toContain(NAME)
    await loginAgain()
    await later(600)
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expectSample()
  })
  it('読み込み直し：途中だった知らせ。「もう一度」はなく、終わった見本は「×」つきで戻る /E16/S4', async () => {
    await goneDm(async () => {
      await attach(true, composer())
      await pick(composer(), 'stopped.png')
    })
    await reload()
    await later(600)
    expect(theGoneBox().textContent).toContain(interruptedText('stopped.png'))
    expectSample()
  })
  it('タブに戻っても枠は同じ /E17/S4', async () => {
    await withFile()
    expectSample()
    const was = shown()
    await act(async () => void (await returnToTab()))
    await later(600)
    lineBack()
    await later(600)
    expect(shown()).toBe(was)
  })
  it('移って戻っても同じ見本 /E18/S4', async () => {
    await withFile()
    await awayAndBack()
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expectSample()
  })
})

describe('E19〜E22 送る・覚えに書けない・編集・薄', () => {
  it('前に送った返事が断りで届く：薄は別に出て、残った添付の見本は枠に 1 つ /E19/S4', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await attach(true, composer())
    const h = x.hold(POST)
    await type(composer().querySelector('textarea') as HTMLElement, TEXT)
    await click(button(composer(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    await addDone('second.png', 501)
    await partnerLeaves(dm)
    await release(() => h.go(() => json(409, PARTNER)))
    await later(600)
    await until(() => expect(screen.getByText('送れなかったメッセージがあります。')).toBeTruthy())
    expect(boxNames()).toEqual(['second.png を外す'])
  })
  it('覚えに書けない：控えから同じに枠に出る /E20/S4', async () => {
    let restore = () => {}
    await goneDm(async () => {
      restore = breakStorage('attachment-drafts')
      await attach(true, composer())
    })
    expectSample()
    expect(stored()).not.toContain(NAME)
    restore()
  })
  it('「編集」を開くと欄なし＋編集欄になり、入力欄の見本は枠に残る /E21/S4', async () => {
    await withFile()
    await startEditing()
    expect(editBox()?.value).toBe(EDIT)
    expect(boxNames()).toEqual([`${NAME} を外す`])
  })
  it('薄の「取り消す」は薄だけ。「戻す」はなく、枠の見本はそのまま /E22/S4', async () => {
    await goneDm(async (x) => {
      await attach(true, composer())
      await failedThin(x)
      await addDone('second.png', 501)
    })
    expect(screen.queryByRole('button', { name: '入力欄に戻す' })).toBeNull()
    await click(screen.getByRole('button', { name: '取り消す' }))
    await later(300)
    expect(screen.queryByText(THIN)).toBeNull()
    expect(items()).toEqual(['second.png:done'])
    expectSample('second.png')
  })
})

describe('E24・E25 理由が消える・古い分の返事', () => {
  it('相手が戻ると欄に戻り、理由なし。ひとりでに送らない /E24/S4', async () => {
    const { dm } = await withFile(false)
    await respond(409, PARTNER)
    expectSample()
    const n = posting()
    await partnerSays(dm, true)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(rowText(composer(), NAME)).not.toContain(PARTNER.message)
    expect(posting()).toBe(n)
  })
  it('古い分の返事が届いても、枠の見本は変わらない /E25/S4', async () => {
    const { x } = await goneDm(() => attach(true, composer()), { messages: many() })
    expectSample()
    const h = x.hold(/^GET \/api\/workspaces\/3\/conversations\/7\/messages\?before=/)
    await click(screen.getByRole('button', { name: T.OLDER }))
    await release(() => h.go())
    await later(300)
    expect(() => mainRowWith('本文2')).not.toThrow()
    expectSample()
  })
})

describe('P4 相手がいない DM の見本', () => {
  const press = async (el: HTMLElement, at: { clientX: number; clientY: number }) => {
    pressDown(el, at)
    pressUp(el, at)
    pressClick(el, at)
    await pass(0)
    await flush(4)
  }
  it('「×」を続けて 2 回押しても、隣の見本は消えず、フォーカスは次の「×」 /P4/二重押し', async () => {
    watchPresses()
    await goneDm(async () => {
      await attach(true, composer())
      await addDone('second.png', 501)
    })
    expectSample('second.png')
    const at = { clientX: 10, clientY: 10 }
    passTime(1000)
    await press(remove(theGoneBox(), NAME) as HTMLElement, at)
    expect(remove(theGoneBox(), NAME)).toBeNull()
    expect(remove(theGoneBox(), 'second.png')).toHaveFocus()
    passTime(100)
    await press(remove(theGoneBox(), 'second.png') as HTMLElement, at)
    expect(items()).toEqual(['second.png:done'])
    expectSample('second.png')
  })
  it('別のタブで相手が戻った知らせが着くと、欄に戻って「もう一度」が出る /P4/ほかのタブ', async () => {
    const { dm } = await withFile(false)
    await failUpload()
    expectSample()
    await partnerSays(dm, true)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(retry(composer(), NAME)).not.toBeNull()
    expect(goneBox()).toBeNull()
  })
  it('相手が去るのと同時の送信が断られる：薄の添付は枠に重ねず、残った 1 つだけが出る /P4/同時(2人)', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await attach(true, composer())
    const h = x.hold(POST)
    await click(button(composer(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    await addDone('second.png', 501)
    dm.partnerActive = false
    await release(() => h.go(() => json(409, PARTNER)))
    await later(600)
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expect(boxNames()).toEqual(['second.png を外す'])
  })
  it('つなぎ直しても送り直さず、「もう一度」は出ない /P4/通信のやり直し', async () => {
    await withFile(false)
    await failUpload()
    expectSample()
    const n = posting()
    lineBack()
    await later(600)
    await act(async () => void (await returnToTab()))
    await later(600)
    expect(posting()).toBe(n)
    expectSample()
  })
  it('一覧にある DM には、見回りの知らせの枠を出さない（枠の中だけ） /P4/定期的な処理', async () => {
    await withFile()
    await act(async () => void (await returnToTab()))
    await later(600)
    expect(document.querySelector('.channel-notice')).toBeNull()
    expectSample()
  })
  it('一覧が古い間は欄があり、409 で断られたあと、枠に理由の行が出る /P4/遅れ', async () => {
    const dm: Dm = { partnerActive: true }
    world({ dm })
    await start()
    dm.partnerActive = false
    const up = await pick(composer(), NAME)
    await respond(409, PARTNER, up)
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expectSample()
    expect(rowText(theGoneBox(), NAME)).toContain(PARTNER.message)
  })
  it('失敗の見本は「×」だけで、押すと外れる /P4/失敗', async () => {
    await goneDm(async () => addFailed(composer()))
    expectSample('failed.png')
    await click(remove(theGoneBox(), 'failed.png') as HTMLElement)
    expect(items()).toEqual([])
  })
  it('相手が戻ると、見本は欄に戻る /P4/途中で状態が変わる', async () => {
    const { dm } = await withFile()
    expectSample()
    await partnerSays(dm, true)
    await until(() => expect(mainBox()).not.toBeNull())
    expect(remove(composer(), NAME)).not.toBeNull()
    expect(goneBox()).toBeNull()
  })
  it('移って戻っても残る /P4/途中で離れる', async () => {
    await withFile()
    await awayAndBack()
    expectSample()
  })
  it('添付だけでも手がかりを出し、文の欄は出さない /P4/境目', async () => {
    await withFile()
    expectHint()
    expect(within(theGoneBox()).queryByRole('textbox')).toBeNull()
    expectSample()
  })
  it('読み込み直すと、上げている途中は途中の知らせになる /P4/読み込み直し', async () => {
    await withFile(false)
    await reload()
    await later(600)
    expect(theGoneBox().textContent).toContain(interruptedText(NAME))
    expect(within(theGoneBox()).getByRole('button', { name: '閉じる' })).toBeTruthy()
    expect(retryButtons()).toEqual([])
    expectHint()
  })
  it('ログイン切れはログインの画面になり、入り直すと見本が出る /P4/ログイン切れ', async () => {
    const { x } = await withFile()
    await expire(x)
    expect(removeButtons()).toEqual([])
    await loginAgain()
    await later(600)
    await until(() => expect(screen.getByText(GONE)).toBeTruthy())
    expectSample()
  })
})

// V1：スマホの幅では、この枠の見本の「×」も 44px（入力欄の見本は今のまま 24px）。jsdom は大きさを計れないので、決まりの書き方を見る。
it('スマホの幅では、枠の見本の「×」を 44px にする決まりがある /V1', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
  expect(css).toMatch(/@media \(max-width: 767px\) \{\s*\.dm-gone \.attach-remove\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px/)
})
