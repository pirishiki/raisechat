// L-11 の段 8「窓の答え」のうち、編集の窓（決まり R16）の 19 マス。1 マス 1 本。名前の終わりの「/E1/S2」「/P14/二重押し」が表のマス。「×」は起きないマス。
// そのあとは、段 5 の時系列（T5〜T8・T27）と、R16 の「閉じる」の例外（マスの数には入れない）。
// 決まり：📎を押した時の編集が終わっていた（保存できた・キャンセル・編集をやめる・片づけで消えた）か、保存の返事を待っている時は、
// 選んだファイルを入れずに、名前と「添付していません」を共通の枠に知らせる。移っただけなら入れる。消えたと知ったあとは記録へ（こちらが先）。
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { FakeXHR } from './test/attachWorld.tsx'
import { until } from './test/heldClock.ts'
import { returnToTab } from './test/helpers.tsx'
import { EDIT, button, click, down, go, later, lineBack, lost, one, release, start, type, many } from './test/goneWorld.ts'
import { NOT_JOINED, noticeBox, closeNotice, respond } from './test/leftoverRead.tsx'
import {
  addRefused,
  channelsNotice,
  countLogout,
  editBox,
  editRow,
  enter,
  expire,
  finishUpload,
  goTo,
  installLeftoverHooks,
  loginAgain,
  openPicker,
  recheck,
  reload,
  startEditing,
  world,
} from './test/leftoverWorld.tsx'
import {
  EXPIRED,
  answerSave,
  cancelEdit,
  deletedByOther,
  editAgain,
  edited,
  editWindow,
  expectNotAttached,
  expectTold,
  expiredCount,
  holdRecheck,
  holdSave,
  moveAway,
  moveBack,
  pick,
  pressSave,
  reopenWindow,
  saveOk,
  toldKeys,
  toldRows,
} from './test/leftoverTold.tsx'
import { T, mainRowWith } from './test/threadWorld.tsx'

installLeftoverHooks()

const LATE = 'late.png'

describe('状態 × 出来事', () => {
  it('編集の欄：出ている間の答えは欄に足し、キャンセルで閉じたあとの答えは入れずに知らせる /E1/S2', async () => {
    const { input } = await editWindow()
    await pick(input, 'now.png')
    await until(() => expect(FakeXHR.instances).toHaveLength(1))
    expect(edited()).toEqual(['now.png'])
    expect(toldKeys()).toEqual([])
    await finishUpload(0, 'now.png')
    const again = await reopenWindow()
    await cancelEdit()
    await pick(again, LATE)
    expectNotAttached([LATE], 1)
  })

  it('参加していない公開の編集：欄には足して 403 の行になり、キャンセルのあとは入れずに知らせる /E1/S20', async () => {
    await enter(20)
    const input = await openPicker(editRow())
    await pick(input, 'now.png')
    await until(() => expect(FakeXHR.instances).toHaveLength(2))
    await respond(403, NOT_JOINED)
    expect(edited()).toEqual(['now.png'])
    const again = await reopenWindow()
    await cancelEdit()
    await pick(again, LATE)
    expectNotAttached([LATE], 2)
  })

  it('別の（作り直した）列の保存で欄が閉じたあとの答えは、入れずに知らせる /E11/S2', async () => {
    const { input } = await editWindow()
    await moveAway()
    await moveBack()
    await saveOk()
    await pick(input, LATE)
    expectNotAttached([LATE])
  })

  it('参加していない公開の編集：別の列の保存で欄が閉じたあとの答えは、入れずに知らせる /E11/S20', async () => {
    await enter(20)
    const input = await openPicker(editRow())
    await moveAway()
    // 参加していないチャンネルは一覧のリンクがないので、場所で戻る。
    await goTo('/w/3/c/7')
    await until(() => expect(editBox()).not.toBeNull())
    await saveOk()
    await pick(input, LATE)
    // 1 本は、enter が本流の入力欄に置いた分。
    expectNotAttached([LATE], 1)
  })

  it('相手を探している間に消された：記録へ名前が足され、「添付していません」は出さない /E11/S21', async () => {
    const x = world({ messages: many() })
    await start()
    await click(screen.getByRole('button', { name: T.OLDER }))
    await until(() => expect(mainRowWith('本文2')).toBeTruthy())
    await startEditing(2)
    const input = await openPicker(editRow())
    await go(8)
    const h = x.hold(one(2))
    await go(7)
    await until(() => expect(h.hit).toBe(true))
    x.w.deleteExt(2)
    await release(() => h.go())
    await later(600)
    await pick(input, LATE)
    expect(FakeXHR.instances).toHaveLength(0)
    expect(document.body.textContent).toContain(LATE)
    expect(toldKeys()).toEqual([])
    expect(toldRows()).toEqual([])
  })

  it('保存の返事待ちの間も、保存できたあとも、答えは入れずに知らせる /E19/S2', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await pick(input, 'wait.png')
    expectNotAttached(['wait.png'])
    // 2 つ目は、返事待ちの間は📎が押せないので、編集し直して開いた窓を、保存のあとに答える。
    await answerSave(h)
    await until(() => expect(editBox()).toBeNull())
    await editAgain(EDIT)
    const second = await reopenWindow()
    await type(editRow().querySelector('textarea') as HTMLElement, 'もう一度直す')
    await saveOk()
    await pick(second, 'done.png')
    expect(edited()).toEqual([])
    expect(FakeXHR.instances).toHaveLength(0)
    expectTold(['wait.png'], ['done.png'])
  })

  it('参加していない公開の編集：保存できたあとの答えは、断られた行もなく、知らせる /E19/S20', async () => {
    await enter(20)
    await addRefused(editRow())
    const input = await openPicker(editRow())
    await saveOk()
    await pick(input, LATE)
    expectNotAttached([LATE], 1)
  })
})

describe('P14 編集の窓の見分け（R16）', () => {
  it('「保存」を 2 回押しても頼みは 1 回で、窓の答えは 1 件の知らせ /P14/二重押し', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    x.mark()
    const save = button(editRow(), '保存')
    await click(save)
    await click(save)
    expect(x.count(/^POST .*\/messages\/5\/edit$/)).toBe(1)
    await pick(input, LATE)
    await answerSave(h)
    expectNotAttached([LATE])
  })

  it('別タブで消された：記録へ名前が足され、「添付していません」は出さない /P14/ほかのタブ', async () => {
    const { x, input } = await editWindow()
    await deletedByOther(x)
    await until(() => expect(lost().length).toBe(1))
    await pick(input, LATE)
    expect(document.body.textContent).toContain(LATE)
    expect(FakeXHR.instances).toHaveLength(0)
    expect(toldKeys()).toEqual([])
  })

  it('保存の返事待ちの間に、ほかの人が消したと知ったあとの答えは、記録へ /P14/同時', async () => {
    const { x, input } = await editWindow()
    holdSave(x)
    await pressSave()
    await deletedByOther(x)
    await until(() => expect(lost().length).toBe(1))
    await pick(input, LATE)
    expect(document.body.textContent).toContain(LATE)
    expect(FakeXHR.instances).toHaveLength(0)
    expect(toldKeys()).toEqual([])
  })

  it('入れずに知らせたあと、つなぎ直しても送らない /P14/通信のやり直し ×', async () => {
    const { input } = await editWindow()
    await cancelEdit()
    await pick(input, LATE)
    lineBack()
    await returnToTab()
    await later(600)
    expectNotAttached([LATE])
  })

  it('入れずに知らせたあと、時間がたっても変わらない /P14/定期的な処理 ×', async () => {
    const { input } = await editWindow()
    await cancelEdit()
    await pick(input, LATE)
    await later(60_000)
    expectNotAttached([LATE])
  })

  it('保存の返事のあとに届く答えは、知らせる /P14/遅れ', async () => {
    const { input } = await editWindow()
    await saveOk()
    await later(60_000)
    await pick(input, LATE)
    expectNotAttached([LATE])
  })

  it('保存が失敗：欄は残り、知らせたファイルは選び直せる /P14/失敗', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await pick(input, LATE)
    await answerSave(h, down)
    expectNotAttached([LATE])
    expect(editBox()?.value).toBe(EDIT)
    await pick(await reopenWindow(), LATE)
    expect(edited()).toEqual([LATE])
  })

  it('やめてすぐ編集し直す：前の窓の答えは、新しい編集に入れずに知らせる /P14/途中で状態が変わる', async () => {
    const { input } = await editWindow()
    await cancelEdit()
    await editAgain()
    await pick(input, LATE)
    expectNotAttached([LATE])
  })

  it('移っただけなら入れ、保存の返事待ちに移った時は知らせる /P14/途中で離れる', async () => {
    const { x, input } = await editWindow()
    await moveAway()
    await pick(input, 'moved.png')
    expect(edited()).toEqual(['moved.png'])
    expect(toldKeys()).toEqual([])
    await finishUpload(0, 'moved.png')
    await moveBack()
    const again = await reopenWindow()
    const h = holdSave(x)
    await pressSave()
    await until(() => expect(h.hit).toBe(true))
    await moveAway()
    await pick(again, LATE)
    expect(edited()).toEqual(['moved.png'])
    expectTold([LATE])
  })

  it('1 回の窓の名前は全部 1 つの知らせに並べ、2 回起きたら 2 つ残る /P14/境目', async () => {
    const { input } = await editWindow()
    await cancelEdit()
    await pick(input, 'a.png', 'b.png', 'c.png')
    expectTold(['a.png', 'b.png', 'c.png'])
    await editAgain()
    const again = await reopenWindow()
    await cancelEdit()
    await pick(again, 'd.png')
    expectTold(['a.png', 'b.png', 'c.png'], ['d.png'])
    expect(toldKeys()).toHaveLength(2)
  })

  it('読み込み直して覚えから戻った編集は、そのまま使える（移ってから答えても入る） /P14/読み込み直し', async () => {
    world()
    await start()
    await startEditing()
    await reload()
    await until(() => expect(editBox()).not.toBeNull())
    const input = await openPicker(editRow())
    await moveAway()
    await pick(input, LATE)
    expect(edited()).toEqual([LATE])
    expect(toldKeys()).toEqual([])
  })

  it('ログインが切れていれば、R16 より先に R14 の知らせだけを出す /P14/ログイン切れ', async () => {
    const { x, input } = await editWindow()
    await cancelEdit()
    await expire(x)
    await pick(input, LATE)
    expect(expiredCount()).toBe(1)
    expect(document.body.textContent).toContain(EXPIRED)
    await loginAgain()
    expect(edited()).toEqual([])
    expect(toldKeys()).toEqual([])
  })
})

describe('段 5 の時系列（マスの数に入れない）', () => {
  it('保存中に移ってから選ぶ：返事のあとも入っていず、知らせが残る /T5', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await until(() => expect(h.hit).toBe(true))
    await moveAway()
    await pick(input, LATE)
    expectNotAttached([LATE])
    await answerSave(h)
    expectNotAttached([LATE])
  })

  it('やめてすぐ編集し直したあと、前の窓の答えのほかに、新しい窓の答えは入る /T6', async () => {
    const { input } = await editWindow()
    await cancelEdit()
    await editAgain()
    await pick(input, LATE)
    await pick(await reopenWindow(), 'new.png')
    expect(edited()).toEqual(['new.png'])
    expectTold([LATE])
  })

  it('保存中に選ぶ→保存が失敗→選び直して保存できる /T7', async () => {
    const { x, input } = await editWindow()
    const h = holdSave(x)
    await pressSave()
    await pick(input, LATE)
    await answerSave(h, down)
    await pick(await reopenWindow(), LATE)
    await finishUpload(0, LATE)
    await saveOk()
    expectTold([LATE])
    expect(toldKeys()).toHaveLength(1)
  })

  it('保存中に先に選ぶ→そのあと消される：知らせが残り、記録には文だけ /T8', async () => {
    const { x, input } = await editWindow()
    holdSave(x)
    await pressSave()
    await pick(input, LATE)
    expectNotAttached([LATE])
    await deletedByOther(x)
    await until(() => expect(lost().length).toBe(1))
    expect(lost()[0]?.text).toBe(EDIT)
    expect(document.querySelector('.leftover-files')).toBeNull()
    expectTold([LATE])
  })

  it('別タブでログアウト→入り直し→戻る→片づけで編集が消える→選ぶ：知らせる /T27(ア)', async () => {
    const { input } = await editWindow()
    countLogout()
    await returnToTab()
    await later(900)
    await pick(input, LATE)
    expectNotAttached([LATE])
  })

  it('確かめの答えが着く前に📎→片づけで編集が消える→選ぶ：知らせる /T27(ウ)', async () => {
    const x = world()
    await start()
    await startEditing()
    countLogout()
    const answer = await holdRecheck(x)
    const input = await openPicker(editRow())
    await answer()
    await later(900)
    await pick(input, LATE)
    expectNotAttached([LATE])
  })

  it('片づけで編集が残る（知る前に打った）：続いている編集なので入れる /T27(エ)', async () => {
    world()
    await start()
    await startEditing()
    countLogout()
    await type(editRow().querySelector('textarea') as HTMLElement, '知る前に打った文')
    const input = await openPicker(editRow())
    await returnToTab()
    await later(900)
    await pick(input, LATE)
    expect(edited()).toEqual([LATE])
    expect(toldKeys()).toEqual([])
  })

  it('「削除されました」の「閉じる」で編集がなくなった時は、終わったに数えない（入れ物へ） /R16の例外', async () => {
    const { x, input } = await editWindow()
    x.w.removeChannel(7)
    await channelsNotice()
    await closeNotice(noticeBox('#secret は削除されました'))
    await pick(input, LATE)
    expect(edited()).toEqual([LATE])
    expect(toldKeys()).toEqual([])
  })

  it('別タブのログアウトで作り直し中に編集の窓が答える：知らせる /R16 作り直し中', async () => {
    const x = world()
    await start()
    await startEditing()
    countLogout()
    const input = await openPicker(editRow())
    const done = await recheck(x)
    await pick(input, LATE)
    await done()
    await later(900)
    expectNotAttached([LATE])
  })
})
