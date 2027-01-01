import { act, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { editSlot, readSlot } from './lib/attachmentUploads.ts'
import { moveEditToLost, readMessageDraft } from './lib/messageDrafts.ts'
import { until } from './test/heldClock.ts'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { returnToTab } from './test/helpers.tsx'
import { NAME, click, later, start, type X } from './test/goneWorld.ts'
import {
  TEXT,
  addRefused,
  buttons,
  composer,
  countLogout,
  draftOf,
  editRow,
  installLeftoverHooks,
  items,
  loginAgain,
  loginScreen,
  mainBox,
  reload,
  removeButtons,
  startEditing,
  tellLogout,
  world,
  writeMain,
} from './test/leftoverWorld.tsx'
import { partnerLeaves, pick as pickUpload, remove, theGoneBox, type Dm } from './test/leftoverHints.tsx'
import { EDIT_SLOT, editWindow, expectTold, holdSave, pick, pressSave, toldKeys } from './test/leftoverTold.tsx'

// L-11（PR 1-1）の段 14：一覧の「R21 を当てる書き込み」の表の、前半（段 1〜8）の行。1 行 1 本。
// ほかの段のテストがもう見ている行は、ここに書かない：
//   行を残す（R1b・R5）＝lib/attachmentUploads.rowCount.test.ts「(a) 行の回数」
//   終わった入れ物の分を記録へ（R4）＝同「(b) 終わった入れ物」
//   閉じたスレッドの確かめ（R11③）＝leftover.ended.matrix「/R21/R11③」
//   添付と記録の理由を消す（R5・R13）／断りのあとの一覧の読み直し＝rowCount「(b) 「もう書けない」行の理由」
//   入力欄・編集の欄の断られた行の「×」＝leftover.refused.matrix「R21：」
//   「もう一度」＝rowCount「(c)(d) 押した操作と、その続き」／作り直し中に届いた物（R14）＝leftover.expired.matrix「/R21(b)」「/R21(d)」
// ここに書くのは、残りの 4 行（記録へ移す時の編集の分・DM の枠の「×」・DM の枠の途中だった知らせの「閉じる」・
// 「添付していません」は止めない）。後半の行（R17・見回り・R18・R9・R8・DM の枠の「閉じる」）は後半の PR で足す。

installLeftoverHooks()

const stored = () => Object.values({ ...sessionStorage }).join('\n')
async function learn(x: X) {
  x.w.me = null
  await tellLogout()
  await until(() => expect(loginScreen()).not.toBeNull())
}

describe('R21（前半の残りの行）', () => {
  it('知る前に、編集の相手が消えて記録へ移す時、ログアウトより前の断られた行は移さない /R21(a) R13', async () => {
    const x = world()
    await start()
    await startEditing()
    await addRefused(editRow(), 'before.png')
    countLogout()
    await addRefused(editRow(), 'after.png')
    moveEditToLost(1, 7, 5)
    const names = (readMessageDraft(1, 7).lostEdits ?? []).flatMap((l) => l.fileNames ?? [])
    expect(names).toEqual(['after.png'])
    expect(readSlot(1, editSlot(7, 5)).items).toEqual([])
    await learn(x)
    expect(stored()).not.toContain('before.png')
  })

  // 相手がいない DM の枠（本流）に、書いた文と、終わった添付を置いて、知らないログアウトを起こす。
  async function dmWithFile() {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await writeMain()
    const up = await pickUpload(composer(), 'second.png')
    up.respond(201, { attachment: att(501, 'second.png', { size_bytes: 8 }) })
    await later(600)
    return { x, dm }
  }

  it('DM の枠の「×」は、知る前に押しても、残りの添付と書きかけの文が、知った時に片づく /R21(c)', async () => {
    const { x, dm } = await dmWithFile()
    await partnerLeaves(dm)
    countLogout()
    await click(remove(theGoneBox(), 'second.png') as HTMLElement)
    expect(items()).toEqual([`${NAME}:done`])
    await learn(x)
    expect(items()).toEqual([])
    expect(draftOf(7).body).toBe('')
    expect(stored()).not.toContain(TEXT)
    expect(stored()).not.toContain(NAME)
  })

  it('DM の枠の、途中だった知らせの「閉じる」も、知った時に残りが片づく /R21(c)', async () => {
    const dm: Dm = { partnerActive: true }
    const x = world({ dm })
    await start()
    await writeMain()
    // 途中のままのアップロードを 1 つ足して、読み込み直す（途中だった知らせになる）。
    await pickUpload(composer(), 'pending.png')
    await reload()
    await partnerLeaves(dm)
    expect(theGoneBox().textContent).toContain('アップロードの途中だった')
    countLogout()
    await click(buttons('閉じる')[0] as HTMLElement)
    expect(readSlot(1, '7').interrupted).toEqual([])
    await learn(x)
    expect(items()).toEqual([])
    expect(stored()).not.toContain(NAME)
    expect(stored()).not.toContain('pending.png')
    expect(stored()).not.toContain(TEXT)
  })

  it('知る前の「添付していません」は書かれ、片づけのあとも残る（ログアウトより前の知らせとは別） /R21 R22', async () => {
    const { x, input } = await editWindow()
    holdSave(x)
    // 知らないログアウトのあとに押した保存だけが「保存中」に数えられる（messages/editSaves.ts は、押した時の回数で覚える）。
    // 保存 → 回数 → 答え の順は、R16 の「知る前に着いた答えは今の main のまま」（PR 1-10）。
    countLogout()
    await pressSave()
    await pick(input, 'told.png')
    expect(toldKeys()).toHaveLength(1)
    expect(readSlot(1, EDIT_SLOT).items).toEqual([])
    expectTold(['told.png'])
    await learn(x)
    expect(toldKeys()).toHaveLength(1)
    expect(stored()).toContain('told.png')
    expect(screen.queryByText(/told\.png/)).toBeNull()
  })

  // Q-1090：知った時に生き延びた見本は、そのあと断られても、窓を見て戻っただけでは消えない・欄も作り直さない。
  it('アップロード中→別のタブでログアウト→進み具合が先に届く→入り直す→断られる→タブに戻る：行が残る /Q-1090', async () => {
    const x = world()
    await start()
    const up = await pickUpload(composer(), 'live.png')
    countLogout()
    act(() => up.progress(1, 2))
    await learn(x)
    await loginAgain()
    act(() => (FakeXHR.instances[0] as FakeXHR).respond(413, { code: 'attachment_too_large', message: 'x' }))
    await later(600)
    expect(items()).toEqual(['live.png:refused'])
    const box = mainBox()
    await act(async () => void (await returnToTab()))
    await later(900)
    expect(items()).toEqual(['live.png:refused'])
    expect(removeButtons()).toHaveLength(1)
    expect(mainBox()).toBe(box)
  })
})
