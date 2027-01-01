// L-11 の場面の一覧（状態 × 出来事）のうち、「今のまま」で通るマス（143 マス。起きる 70・起きない 73）。1 マス 1 本。
// 名前の終わりの「/E1/S1」が表のマス。「×」は起きないマスで、一覧に書いた崩す順番を当てて「出ない・変わらない」を見る。
// 状態の入り方・出来事の起こし方は、test/leftoverWorld.tsx の enter。表は docs/matrix-leftover.md（段 15 で足す）。
import { act, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { flush, until } from './test/heldClock.ts'
import { currentLocation, json, returnToTab } from './test/helpers.tsx'
import { ch } from './test/editWorld.tsx'
import {
  EDIT,
  MAIN,
  NAME,
  POST,
  WS,
  button,
  click,
  general,
  go,
  later,
  lineBack,
  login,
  lost,
  many,
  one,
  openThread,
  release,
  secret,
  start,
  threadBox,
  type,
} from './test/goneWorld.ts'
import {
  OTHER,
  TEXT,
  THIN,
  addFailed,
  answerPicker,
  backToChannel,
  buttons,
  channelsNotice,
  composer,
  countLogout,
  draftOf,
  editBox,
  editItems,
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
  loginOther,
  loginScreen,
  mainBox,
  noticeText,
  openPicker,
  recheck,
  removeButtons,
  retryButtons,
  shown,
  startEditing,
  tellLogout,
  toSettings,
  world,
  writeMain,
  type Entered,
} from './test/leftoverWorld.tsx'
import { writeDraftBody } from './lib/messageDrafts.ts'
import { T, mainRowWith, threadColumn } from './test/threadWorld.tsx'

installLeftoverHooks()

const sendDisabled = () => button(composer(), '送信').hasAttribute('disabled')
const saveDisabled = () => button(editRow(), '保存').getAttribute('aria-disabled')
const older = () => screen.queryByRole('button', { name: T.OLDER })
const editButtons = () => [...buttons('編集'), ...buttons('キャンセル'), ...buttons('編集をやめる')]
const thinButtons = () => [...buttons('もう一度送る'), ...buttons('取り消す'), ...buttons('入力欄に戻す')]
const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
const userField = () => screen.queryByLabelText('ユーザー ID')
const releaseOf = async (e: Entered) => {
  if (e.release === undefined) {
    throw new Error('待たせている返事がない')
  }
  await e.release()
  await later(600)
}
// チャンネル 9（#other）の書きかけを先に覚えておき、あとで消すと「#other は削除されました」の枠が出る。
const OTHER_CH = ch(9, 'other')
const closeOther = async () => {
  const box = noticeText('other')?.closest('.channel-notice') as HTMLElement
  await click(button(box, '閉じる'))
  await later(300)
}

describe('E1 後からファイルが入る', () => {
  it('欄の見本に足してアップロードする /E1/S1', async () => {
    world()
    await start()
    const input = await openPicker(composer())
    await answerPicker(input, 'a.png')
    expect(items()).toEqual(['a.png:uploading'])
    expect(button(composer(), 'a.png を外す')).toBeTruthy()
    await finishUpload(0, 'a.png')
    expect(items()).toEqual(['a.png:done'])
  })
})

describe('E2 アップロードが終わる・E3 失敗する', () => {
  it('完了の見本になる /E2/S1', async () => {
    await enter(1, { done: false })
    expect(sendDisabled()).toBe(true)
    await finishUpload()
    expect(items()).toEqual([`${NAME}:done`])
    expect(retryButtons()).toEqual([])
    expect(sendDisabled()).toBe(false)
  })
  it('完了の見本になる（編集の欄） /E2/S2', async () => {
    await enter(2, { done: false })
    expect(saveDisabled()).toBe('true')
    await finishUpload()
    expect(editItems(5)).toEqual([`${NAME}:done`])
    expect(saveDisabled()).toBeNull()
  })
  it('失敗の見本・文・「もう一度」「×」で、送れない /E3/S1', async () => {
    await enter(1, { done: false })
    await failUpload()
    expect(items()).toEqual([`${NAME}:failed`])
    expect(shown()).toContain('アップロードできませんでした。')
    expect(button(composer(), `${NAME} をもう一度アップロード`)).toBeTruthy()
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
    expect(sendDisabled()).toBe(true)
  })
  it('失敗の見本・文・「もう一度」「×」で、保存できない /E3/S2', async () => {
    await enter(2, { done: false })
    await failUpload()
    expect(editItems(5)).toEqual([`${NAME}:failed`])
    expect(shown()).toContain('アップロードできませんでした。')
    expect(button(editRow(), `${NAME} をもう一度アップロード`)).toBeTruthy()
    expect(button(editRow(), `${NAME} を外す`)).toBeTruthy()
    expect(saveDisabled()).toBe('true')
  })

  // 覚え・入れ物だけが変わり、今の画面は変わらない。出る所へ行くと、今の中身が出る。
  const AWAY = [
    ['S12', 12],
    ['S15', 15],
    ['S19', 19],
    ['S22', 22],
    ['S23', 23],
  ] as const
  const comeToField = async (s: number, e: Entered) => {
    if (s === 19) {
      await loginAgain()
      await backToChannel()
    } else if (s === 22 || s === 23) {
      await releaseOf(e)
    } else {
      await backToChannel()
    }
    await until(() => expect(mainBox()).not.toBeNull())
    await later(300)
  }
  it.each(AWAY)('今の画面は変わらず、欄へ戻ると完了の見本 /E2/%s', async (_n, s) => {
    const e = await enter(s, { done: false })
    const was = shown()
    await finishUpload()
    expect(shown()).toBe(was)
    expect(items()).toEqual([`${NAME}:done`])
    await comeToField(s, e)
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
    expect(retryButtons()).toEqual([])
  })
  it.each(AWAY)('今の画面は変わらず、欄へ戻ると失敗の見本 /E3/%s', async (_n, s) => {
    const e = await enter(s, { done: false })
    const was = shown()
    await failUpload()
    expect(shown()).toBe(was)
    expect(items()).toEqual([`${NAME}:failed`])
    await comeToField(s, e)
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
    expect(button(composer(), `${NAME} をもう一度アップロード`)).toBeTruthy()
  })

  // 今の main のまま：知らせより先に返事が着くと、入れ物が今の回数になり、古い名前が残る（直すのは PR 1-10）。
  const lateLogout = async (answerFirst: () => Promise<void>) => {
    const x = world()
    await start()
    await writeMain(false)
    countLogout()
    await answerFirst()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await login()
    await backToChannel()
    // 文は消えている（片づけは走った）。
    expect(mainBox()?.value).toBe('')
  }
  it('知らせより先に 201 が着くと、名前が残る /E2/S18', async () => {
    await lateLogout(() => finishUpload())
    expect(items()).toEqual([`${NAME}:done`])
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
  })
  it('知らせより先に失敗が着くと、名前が残る /E3/S18', async () => {
    await lateLogout(() => failUpload())
    expect(items()).toEqual([`${NAME}:failed`])
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
  })
})

describe('E6 「×」「もう一度」（起きない：見本が描かれていない）', () => {
  it.each([
    ['S12', 12],
    ['S15', 15],
    ['S17', 17],
    ['S19', 19],
    ['S21', 21],
    ['S22', 22],
    ['S23', 23],
  ] as const)('× /E6/%s', async (_n, s) => {
    let had: HTMLElement[] = []
    await enter(s, {
      before: async () => {
        await addFailed(s === 21 ? editRow() : composer())
        had = [...removeButtons(), ...retryButtons()]
      },
    })
    const slot = s === 21 ? () => editItems(2) : () => items()
    const was = slot()
    // 欄がある間は、押す物があった。
    expect(had).toHaveLength(3)
    expect(was).toEqual([`${NAME}:done`, 'failed.png:failed'])
    expect(removeButtons()).toEqual([])
    expect(retryButtons()).toEqual([])
    expect(screen.queryByText(/アップロードの途中だったファイル/)).toBeNull()
    // 押しかけの 2 回目が、前の画面のボタンに当たった形。
    for (const b of had) {
      await click(b)
    }
    expect(slot()).toEqual(was)
  })
})

describe('E7 枠の「閉じる」', () => {
  it.each([
    ['S1', 1],
    ['S2', 2],
    ['S9', 9],
    ['S12', 12],
    ['S18', 18],
  ] as const)('別の会話の枠の「閉じる」は、その会話の分だけ /E7/%s', async (_n, s) => {
    // S18 はログインし直しで前の分が消えるので、入ったあとに書く。
    if (s !== 18) {
      writeDraftBody(1, 9, OTHER)
    }
    const { x } = await enter(s, {
      channels: [OTHER_CH],
      before: () => (s === 18 ? writeDraftBody(1, 9, OTHER) : undefined),
    })
    x.w.removeChannel(9)
    await channelsNotice()
    await until(() => expect(noticeText('other')).not.toBeNull())
    const slot = s === 9 ? () => editItems(2) : s === 2 ? () => editItems(5) : () => items()
    const was = slot()
    expect(was).toEqual([`${NAME}:done`])
    await closeOther()
    expect(noticeText('other')).toBeNull()
    expect(draftOf(9).body).toBe('')
    expect(slot()).toEqual(was)
    if (s === 2) {
      expect(editBox()?.value).toBe(EDIT)
    } else if (s === 9) {
      expect(draftOf(7).edit?.body).toBe(EDIT)
      expect(screen.getByText('編集中の文がありますが、メッセージを読み込めませんでした。')).toBeTruthy()
    } else {
      expect(draftOf(7).body).toBe(TEXT)
    }
  })

  // 削除の知らせの枠（本流の書きかけと添付つき）を出す。
  const withNotice = async (afterCount = false) => {
    const x = world()
    await start()
    if (afterCount) {
      countLogout()
    }
    await writeMain()
    await go(8)
    x.w.removeChannel(7)
    await channelsNotice()
    await until(() => expect(noticeText()).not.toBeNull())
    return x
  }
  it.each([
    ['S19', 19],
    ['S23', 23],
  ] as const)('起きない：この画面に枠の「閉じる」がない × /E7/%s', async (_n, s) => {
    const x = await withNotice(s === 23)
    const had = button(noticeText()?.closest('.channel-notice') as HTMLElement, '閉じる')
    if (s === 19) {
      await expire(x)
    } else {
      await recheck(x)
    }
    expect(buttons('閉じる')).toEqual([])
    await click(had)
    expect(draftOf(7).body).toBe(TEXT)
    expect(items()).toEqual([`${NAME}:done`])
  })
  it('検索の場所で一覧を読み込み中でも、「閉じる」で書きかけと添付を捨てる /E7/S22', async () => {
    const x = await withNotice()
    await goTo('/workspaces/new')
    const h = x.hold(WS)
    await goTo('/w/3/search?q=a')
    await until(() => expect(h.hit).toBe(true))
    await until(() => expect(noticeText()).not.toBeNull())
    expect(loading().length).toBeGreaterThan(0)
    await click(button(noticeText()?.closest('.channel-notice') as HTMLElement, '閉じる'))
    await later(300)
    expect(noticeText()).toBeNull()
    expect(draftOf(7).body).toBe('')
    expect(items()).toEqual([])
  })
})

describe('E8 削除・E9 抜ける・E10 相手の出入り', () => {
  it('起きない：DM は削除できない × /E8/S4', async () => {
    const { x } = await enter(4, { owner: true })
    expect(buttons(/チャンネルを削除|削除する/)).toEqual([])
    x.w.channels = [general, OTHER_CH]
    await toSettings()
    await later(600)
    // 消せる物の行はある（チャンネル）が、DM の行はない。
    expect(buttons('削除').length).toBeGreaterThan(0)
    expect(screen.queryByText('鈴木 次郎', { selector: 'li *' })).toBeNull()
    expect(items()).toEqual([`${NAME}:done`])
  })

  it('起きない：消したチャンネルは、もう一度の知らせでも増えない × /E8/S6', async () => {
    const e = await enter(6)
    await releaseOf(e)
    await channelsNotice()
    await channelsNotice()
    expect(screen.queryAllByText('#secret は削除されました')).toHaveLength(1)
  })
  it('起きない：消したチャンネルには、参加し直せない × /E9/S6', async () => {
    const e = await enter(6)
    expect(buttons('参加する')).toEqual([])
    await releaseOf(e)
    await goTo('/w/3/c/7')
    expect(buttons('参加する')).toEqual([])
    expect(mainBox() === null || mainBox()?.value === '').toBe(true)
    expect(shown()).toContain(TEXT)
  })
  it('起きない：消したチャンネルは戻らないので、断りの理由も変わらない × /E24/S6', async () => {
    const e = await enter(6)
    const was = draftOf(7)
    await releaseOf(e)
    await channelsNotice()
    await goTo('/w/3/c/7')
    expect(screen.getByText('このチャンネルは削除されました。')).toBeTruthy()
    expect(draftOf(7)).toEqual(was)
    expect(items()).toEqual([`${NAME}:done`])
  })
  it('起きない：DM に「抜ける」「参加する」はない × /E9/S4', async () => {
    await enter(4)
    expect(screen.getByText('この人はワークスペースにいません')).toBeTruthy()
    expect(buttons(/抜ける|参加する/)).toEqual([])
  })
  it.each([
    ['S13', 13],
    ['S14', 14],
  ] as const)('起きない：入っていないワークスペースでは、参加も抜けるもできない × /E9/%s', async (_n, s) => {
    await enter(s)
    expect(shown()).toContain(TEXT)
    expect(buttons('参加する')).toEqual([])
    expect(buttons('チャンネルから抜ける')).toEqual([])
  })
  it.each([
    ['S3', 3],
    ['S5', 5],
    ['S6', 6],
  ] as const)('起きない：DM でない会話には、相手の出入りがない × /E10/%s', async (_n, s) => {
    await enter(s)
    const was = shown()
    lineBack()
    await later(600)
    expect(screen.queryByText('この人はワークスペースにいません')).toBeNull()
    expect(shown()).toBe(was)
    expect(items()).toEqual([`${NAME}:done`])
  })

  // 設定の画面にいる間の出来事：覚えだけが変わる。戻ると出る。
  it('削除：戻ると知らせに文と名前 /E8/S15', async () => {
    const { x } = await enter(15)
    x.w.removeChannel(7)
    await channelsNotice()
    expect(shown()).not.toContain(TEXT)
    expect(items()).toEqual([`${NAME}:done`])
    await goTo('/w/3/c/8')
    await until(() => expect(noticeText()).not.toBeNull())
    expect(shown()).toContain(TEXT)
    expect(shown()).toContain(`添付していたファイル：${NAME}`)
  })
  it('抜ける：戻ると知らせに文と名前 /E9/S15', async () => {
    const { x } = await enter(15)
    x.leave()
    await channelsNotice()
    expect(shown()).not.toContain(TEXT)
    expect(items()).toEqual([`${NAME}:done`])
    await goTo('/w/3/c/8')
    await until(() => expect(screen.getByText('#secret から抜けました')).toBeTruthy())
    expect(shown()).toContain(TEXT)
    expect(shown()).toContain(`添付していたファイル：${NAME}`)
  })
  it('DM の相手が去る：DM を開くと相手なしの枠に文 /E10/S15', async () => {
    const dm = { partnerActive: true }
    world({ dm, owner: true })
    await start()
    await writeMain()
    await toSettings()
    dm.partnerActive = false
    lineBack()
    await later(600)
    expect(shown()).not.toContain(TEXT)
    await goTo('/w/3/c/7')
    await until(() => expect(screen.getByText('この人はワークスペースにいません')).toBeTruthy())
    expect(shown()).toContain(TEXT)
    // 添付の名前は入れ物に残っている（DM の枠に見本を出すのは、この先の段）。
    expect(items()).toEqual([`${NAME}:done`])
  })
  it('理由が当てはまらなくなる：戻ると理由が消える /E24/S15', async () => {
    const x = world({ owner: true })
    await start()
    x.w.on('POST /api/workspaces/3/conversations/7/messages', () => {
      x.w.channels = [general, { ...secret, is_private: false, joined: false }]
      return json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
    })
    await type(mainBox() as HTMLElement, THIN)
    await click(button(composer(), '送信'))
    await later(600)
    expect(draftOf(7).pending?.refused?.reason).toContain('このチャンネルに入っていません')
    await toSettings()
    x.w.channels = [general, secret]
    await channelsNotice()
    expect(shown()).not.toContain(THIN)
    await backToChannel()
    expect(draftOf(7).pending?.refused?.reason).toBeUndefined()
    expect(shown()).toContain(THIN)
    expect(shown()).not.toContain('このチャンネルに入っていません')
  })
})

describe('E11 親・相手が消える', () => {
  it('起きない：チャンネルごと消えたあとの親の削除 × /E11/S6', async () => {
    const { x } = await enter(6)
    const was = shown()
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    expect(screen.queryByText(T.DELETED_NOTICE)).toBeNull()
    expect(shown()).toBe(was)
  })
  it('起きない：同じ親の削除が 2 回来ても、枠は 1 つ × /E11/S7', async () => {
    await enter(7)
    const frames = () => screen.queryAllByText(/このメッセージは削除されました。書いていた文がありました/)
    expect(frames()).toHaveLength(1)
    lineBack()
    await later(600)
    lineBack()
    await later(600)
    expect(frames()).toHaveLength(1)
  })
  it('「もう一度試す」の答えが「消えた」なら、記録へ移る /E11/S9', async () => {
    const { x } = await enter(9)
    x.vanish(2)
    await click(screen.getByRole('button', { name: 'もう一度試す' }))
    await later(600)
    await until(() => expect(lost()).toEqual([{ text: EDIT, files: [NAME] }]))
    expect(editItems(2)).toEqual([])
  })
})

describe('E13 オーナーを失う・譲る／戻る（覚えだけ）', () => {
  it.each([
    ['S18', 18],
    ['S19', 19],
    ['S22', 22],
    ['S23', 23],
  ] as const)('画面の書きかけは変わらない /E13/%s', async (_n, s) => {
    const e = await enter(s)
    const was = shown()
    e.x.w.isOwner = true
    if (s === 18) {
      lineBack()
      await later(600)
      expect(mainBox()?.value).toBe(TEXT)
    } else {
      await flush(8)
      expect(shown()).toBe(was)
    }
    expect(draftOf(7).body).toBe(TEXT)
    expect(items()).toEqual([`${NAME}:done`])
    if (s === 19) {
      await loginAgain()
      await backToChannel()
    } else if (s !== 18) {
      await releaseOf(e)
    }
    expect(mainBox()?.value).toBe(TEXT)
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
  })
})

describe('E14 ログアウト・E15 期限切れ・別の人', () => {
  it('期限切れの画面のまま、別タブでログアウトすると、古い分が消える /E14/S19', async () => {
    await enter(19)
    expect(stored()).toContain(TEXT)
    countLogout()
    await tellLogout()
    expect(stored()).not.toContain(TEXT)
    expect(stored()).not.toContain(NAME)
    await loginAgain()
    await backToChannel()
    expect(mainBox()?.value).toBe('')
    expect(removeButtons()).toEqual([])
  })

  it.each([
    ['S1', 1],
    ['S2', 2],
    ['S9', 9],
    ['S12', 12],
    ['S15', 15],
    ['S18', 18],
    ['S22', 22],
    ['S23', 23],
  ] as const)('中身は残り、同じ人が戻れば出る /E15/%s', async (_n, s) => {
    const e = await enter(s)
    const { x } = e
    if (s === 22 || s === 23) {
      x.w.me = null
      await releaseOf(e)
      await until(() => expect(loginScreen()).not.toBeNull())
    } else {
      await expire(x)
    }
    expect(shown()).not.toContain(TEXT)
    expect(shown()).not.toContain(EDIT)
    expect(shown()).not.toContain(NAME)
    await loginAgain()
    await backToChannel()
    if (s === 2 || s === 9) {
      const id = s === 2 ? 5 : 2
      await until(() => expect(draftOf(7).edit?.body).toBe(EDIT))
      await until(() => expect(shown()).toContain(EDIT))
      expect(editItems(id)).toEqual([`${NAME}:done`])
    } else {
      expect(mainBox()?.value).toBe(TEXT)
      expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
    }
  })
  it('期限切れの画面で別の人が入っても、何も出ない /E15/S19', async () => {
    await enter(19)
    await loginOther()
    await backToChannel()
    expect(mainBox()?.value).toBe('')
    expect(shown()).not.toContain(TEXT)
    expect(shown()).not.toContain(NAME)
  })
})

describe('E17 タブに戻る・つなぎ直し・読み直し', () => {
  const back = async () => {
    await act(async () => void (await returnToTab()))
    await later(600)
  }
  it.each([
    ['S1', 1],
    ['S2', 2],
    ['S12', 12],
    ['S18', 18],
    ['S22', 22],
    ['S23', 23],
  ] as const)('今の覚えと入れ物から描き直すだけ /E17/%s', async (_n, s) => {
    const e = await enter(s)
    const was = shown()
    await back()
    // 読み込み中（S22・S23）は、戻った時の読み直しで先に読めることがあるので、画面の文はくらべない。
    if (s !== 22 && s !== 23) {
      lineBack()
      await later(600)
      expect(shown()).toBe(was)
    }
    if (s === 22 || s === 23) {
      await releaseOf(e)
    } else if (s === 12) {
      await backToChannel()
    }
    if (s === 2) {
      expect(editBox()?.value).toBe(EDIT)
      expect(editItems(5)).toEqual([`${NAME}:done`])
    } else {
      expect(mainBox()?.value).toBe(TEXT)
      expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
    }
  })
  it('読めない枠は「もう一度試す」までそのまま /E17/S9', async () => {
    await enter(9)
    await back()
    lineBack()
    await later(600)
    expect(screen.getByText('編集中の文がありますが、メッセージを読み込めませんでした。')).toBeTruthy()
    expect(editBox()).toBeNull()
    expect(draftOf(7).edit?.body).toBe(EDIT)
    expect(editItems(2)).toEqual([`${NAME}:done`])
  })
  it('ログインの画面：入っていなければそのまま、別タブで同じ人が入っていればふだんの画面 /E17/S19', async () => {
    const { x } = await enter(19)
    await back()
    expect(loginScreen()).not.toBeNull()
    x.w.me = { id: 1, login_id: 'taro', display_name: '山田 太郎' }
    await back()
    expect(loginScreen()).toBeNull()
    await backToChannel()
    expect(mainBox()?.value).toBe(TEXT)
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
  })
})

describe('E18 移る（作り直されても同じ中身）', () => {
  it.each([
    ['S1', 1],
    ['S2', 2],
    ['S12', 12],
    ['S15', 15],
    ['S18', 18],
    ['S22', 22],
    ['S23', 23],
  ] as const)('移って戻る /E18/%s', async (_n, s) => {
    const e = await enter(s)
    await goTo('/workspaces/new')
    if (s === 22 || s === 23) {
      await releaseOf(e)
    }
    await backToChannel(8)
    await backToChannel()
    if (s === 2) {
      await until(() => expect(editBox()?.value).toBe(EDIT))
      expect(editItems(5)).toEqual([`${NAME}:done`])
      expect(button(editRow(), `${NAME} を外す`)).toBeTruthy()
    } else {
      expect(mainBox()?.value).toBe(TEXT)
      expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
    }
  })
  it('ログインの画面で移っても、覚えは変わらず、入ると出る /E18/S19', async () => {
    await enter(19)
    const was = stored()
    await goTo('/w/3/c/8')
    expect(loginScreen()).not.toBeNull()
    expect(draftOf(7).body).toBe(TEXT)
    expect(items()).toEqual([`${NAME}:done`])
    expect(was).toContain(TEXT)
    await loginAgain()
    await backToChannel()
    expect(mainBox()?.value).toBe(TEXT)
    expect(button(composer(), `${NAME} を外す`)).toBeTruthy()
  })
})

describe('E21 編集を始める・キャンセル・やめる', () => {
  it('編集を始めると編集の欄が出て、入力欄の行はそのまま /E21/S1', async () => {
    await enter(1)
    await startEditing()
    expect(editBox()?.value).toBe(EDIT)
    expect(items()).toEqual([`${NAME}:done`])
    expect(editItems(5)).toEqual([])
  })
  it('起きない：親が消えたスレッドに「編集」も「編集をやめる」もない × /E21/S7', async () => {
    await enter(7)
    const col = threadColumn()
    expect(within(col).queryByRole('button', { name: '編集' })).toBeNull()
    expect(within(col).queryByRole('button', { name: '編集をやめる' })).toBeNull()
    expect(() => mainRowWith('本文2')).toThrow()
  })
  it.each([
    ['S11', 11],
    ['S12', 12],
    ['S13', 13],
    ['S14', 14],
    ['S15', 15],
    ['S17', 17],
    ['S19', 19],
    ['S23', 23],
  ] as const)('起きない：この画面に「編集」「キャンセル」はない × /E21/%s', async (_n, s) => {
    await enter(s)
    expect(editButtons()).toEqual([])
  })
  it('ログインし直した画面でも、編集を始めると編集の欄が出て、入力欄の行はそのまま /E21/S18', async () => {
    await enter(18)
    await startEditing()
    expect(editBox()?.value).toBe(EDIT)
    expect(items()).toEqual([`${NAME}:done`])
    expect(editItems(5)).toEqual([])
  })
  it('列が削除に変わっても読めない枠が残り、「編集をやめる」で捨てる /E21/S22', async () => {
    const { x } = await enter(9)
    x.w.removeChannel(7)
    x.slow(WS)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('このチャンネルは削除されました。')).toBeTruthy())
    await click(screen.getByRole('button', { name: '編集をやめる' }))
    await later(300)
    expect(draftOf(7).edit).toBeUndefined()
    expect(editItems(2)).toEqual([])
  })
})

describe('E22 薄いメッセージの操作', () => {
  it.each([
    ['S11', 11],
    ['S12', 12],
    ['S13', 13],
    ['S14', 14],
    ['S15', 15],
    ['S17', 17],
    ['S19', 19],
    ['S23', 23],
  ] as const)('起きない：この画面に薄の行はない × /E22/%s', async (_n, s) => {
    let had: string[] = []
    let x0: Parameters<typeof failedThin>[0] | null = null
    await enter(s, {
      onWorld: (x) => (x0 = x),
      before: async () => {
        await failedThin(x0 as Parameters<typeof failedThin>[0])
        had = thinButtons().map((b) => b.textContent ?? '')
      },
    })
    expect(had).toContain('もう一度送る')
    expect(thinButtons()).toEqual([])
    expect(draftOf(7).pending?.body).toBe(THIN)
  })
  it('起きない：返事待ちの薄に「取り消す」はなく、断られたら記録へ × /E22/S7', async () => {
    const x = world()
    await start()
    await openThread(2)
    const h = x.hold(POST)
    await type(threadBox(), TEXT)
    await click(button(threadColumn(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    expect(buttons('取り消す')).toEqual([])
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    expect(buttons('取り消す')).toEqual([])
    await release(() => h.go())
    await later(600)
    expect(buttons('取り消す')).toEqual([])
    await until(() => expect(lost().map((l) => l.text)).toContain(TEXT))
  })
  it('読み込み中の列でも「取り消す」が押せ、薄だけが消える /E22/S22', async () => {
    const x = world()
    await start()
    await failedThin(x)
    await go(8)
    x.slow(MAIN)
    await go(7)
    await later(300)
    expect(loading().length).toBeGreaterThan(0)
    expect(button(document.body, 'もう一度送る')).toBeTruthy()
    expect(buttons('入力欄に戻す')).toEqual([])
    await click(button(document.body, '取り消す'))
    await later(300)
    expect(draftOf(7).pending ?? null).toBeNull()
    expect(buttons('取り消す')).toEqual([])
  })
})

describe('E23 「チャンネルを作る」の返事が届く', () => {
  const DRAFT = 'raisechat:new-channel-draft:1:3'
  const nameBox = () => screen.getByRole<HTMLInputElement>('textbox', { name: /^名前/ })
  // 「作る」を押して、返事を待たせる。返す関数で、作れたことにする。
  const createHeld = async (afterCount = false) => {
    const x = world({ owner: true })
    await start()
    if (afterCount) {
      countLogout()
    }
    await toSettings()
    await later(600)
    let created: () => void = () => {}
    x.w.on(
      'POST /api/workspaces/3/channels',
      () =>
        new Promise<Response>(
          (r) => (created = () => r(json(201, { conversation: { ...ch(20, 'planning'), description: '' } }))),
        ),
    )
    await type(nameBox(), 'planning')
    await click(screen.getByRole('button', { name: '作る' }))
    expect(sessionStorage.getItem(DRAFT)).toContain('planning')
    return { x, created: async () => release(() => created()) }
  }
  it('設定の画面の今の動きのまま：作れたら作りかけを消して、そのチャンネルへ移る /E23/S15', async () => {
    const { created } = await createHeld()
    await created()
    await later(600)
    await until(() => expect(currentLocation()).toBe('/w/3/c/20'))
    expect(sessionStorage.getItem(DRAFT) ?? '').not.toContain('planning')
  })
  it('ログインの画面：覚えだけが変わり、画面は変わらない /E23/S19', async () => {
    const { x, created } = await createHeld()
    await expire(x)
    const was = shown()
    await created()
    await later(600)
    expect(shown()).toBe(was)
    expect(sessionStorage.getItem(DRAFT) ?? '').not.toContain('planning')
  })
  it('ワークスペースの読み込み中：覚えだけが変わり、画面は変わらない /E23/S22', async () => {
    const { x, created } = await createHeld()
    await goTo('/workspaces/new')
    const h = x.hold(WS)
    await goTo('/w/3/c/7')
    await until(() => expect(h.hit).toBe(true))
    const was = shown()
    await created()
    await later(600)
    expect(shown()).toBe(was)
    expect(sessionStorage.getItem(DRAFT) ?? '').not.toContain('planning')
  })
  it('作り直しの読み込み中：覚えだけが変わり、画面は変わらない /E23/S23', async () => {
    const { x, created } = await createHeld(true)
    await recheck(x)
    const was = shown()
    await created()
    await later(600)
    expect(shown()).toBe(was)
    expect(sessionStorage.getItem(DRAFT) ?? '').not.toContain('planning')
  })
  it('起きない：ログアウトのあとに返事が来ても、何も書かない × /E23/S18', async () => {
    const { x, created } = await createHeld()
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await login()
    await later(300)
    expect(sessionStorage.getItem(DRAFT)).toBeNull()
    await created()
    await later(600)
    expect(sessionStorage.getItem(DRAFT)).toBeNull()
    expect(stored()).not.toContain('planning')
  })
  it('N29 を崩す順番：入り直して設定へ行っても、前の返事が着くまで打てず、2 回目の「作る」は送られない。会話へ戻ったあとに着いても、何も書かない', async () => {
    const { x, created } = await createHeld()
    const posts = () => x.w.calls.filter((c) => c.method === 'POST' && c.path === '/api/workspaces/3/channels').length
    expect(posts()).toBe(1)
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await loginAgain()
    await toSettings()
    await later(600)
    // 前の「作る」の返事を待っている間（lib/sending.ts は、ログアウトしても忘れない。Q-549）。
    await type(nameBox(), 'planning2')
    await click(screen.getByRole('button', { name: /^(作る|作っています…)$/ }))
    expect(posts()).toBe(1)
    expect(stored()).not.toContain('planning2')
    await backToChannel()
    const was = shown()
    await created()
    await later(600)
    expect(shown()).toBe(was)
    await until(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(sessionStorage.getItem(DRAFT)).toBeNull()
  })
})

describe('E25 古い分の読み込み・編集の相手の確かめの返事', () => {
  const OLDER_GET = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?before=/
  it('古い分が読めても、入力欄の文と見本は変わらない /E25/S1', async () => {
    const { x } = await enter(1, { messages: many() })
    const h = x.hold(OLDER_GET)
    await click(older() as HTMLElement)
    await release(() => h.go())
    await later(300)
    expect(() => mainRowWith('本文2')).not.toThrow()
    expect(mainBox()?.value).toBe(TEXT)
    expect(items()).toEqual([`${NAME}:done`])
  })
  it('古い分が読めても、編集の欄の文と見本は変わらない /E25/S2', async () => {
    const x = world({ messages: many() })
    await start()
    const row = await startEditing(55)
    expect(items()).toEqual([])
    const input = await openPicker(row)
    await answerPicker(input, NAME)
    await finishUpload()
    const h = x.hold(OLDER_GET)
    await click(older() as HTMLElement)
    await release(() => h.go())
    await later(300)
    expect(() => mainRowWith('本文2')).not.toThrow()
    expect(editBox()?.value).toBe(EDIT)
    expect(editItems(55)).toEqual([`${NAME}:done`])
  })
  it('ログインし直した画面でも、古い分が読めて、入力欄の文と見本は変わらない /E25/S18', async () => {
    const { x } = await enter(18, { messages: many() })
    const h = x.hold(OLDER_GET)
    await click(older() as HTMLElement)
    await release(() => h.go())
    await later(300)
    expect(() => mainRowWith('本文2')).not.toThrow()
    expect(mainBox()?.value).toBe(TEXT)
    expect(items()).toEqual([`${NAME}:done`])
  })
  it.each([
    ['S5', 5],
    ['S6', 6],
    ['S7', 7],
  ] as const)('起きない：読めない列は、古い分も相手も聞かない × /E25/%s', async (_n, s) => {
    const { x } = await enter(s, { messages: s === 7 ? undefined : many() })
    if (s === 7) {
      expect(within(threadColumn()).queryByRole('button', { name: /古い/ })).toBeNull()
    } else {
      expect(older()).toBeNull()
    }
    x.mark()
    lineBack()
    await later(600)
    expect(x.count(OLDER_GET)).toBe(0)
    expect(x.count(/\/messages\/2\/replies\?before=/)).toBe(0)
    expect(x.count(one(2))).toBe(0)
  })
  it.each([
    ['S11', 11],
    ['S12', 12],
    ['S13', 13],
    ['S14', 14],
    ['S15', 15],
    ['S17', 17],
    ['S19', 19],
    ['S22', 22],
    ['S23', 23],
  ] as const)('起きない：この画面は会話の本文を持たない × /E25/%s', async (_n, s) => {
    let had = false
    let h: { go: () => void } | null = null
    let x0: Entered['x'] | null = null
    await enter(s, {
      messages: many(),
      onWorld: (x) => (x0 = x),
      // 古い分を読みかけたまま、この画面へ移る。
      before: async () => {
        had = older() !== null
        h = (x0 as unknown as Entered['x']).hold(OLDER_GET)
        await click(older() as HTMLElement)
      },
    })
    expect(had).toBe(true)
    expect(older()).toBeNull()
    const was = shown()
    await release(() => (h as unknown as { go: () => void }).go())
    await later(300)
    expect(shown()).toBe(was)
    expect(() => mainRowWith('本文2')).toThrow()
  })
})

describe('E26 ログインの画面で入り直す（起きない：ログインの画面が出ていない）', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 18, 20, 21, 22, 23])(
    'ログインの URL を直に開いても移され、ログインできない × /E26/S%i',
    async (s) => {
      const e = await enter(s)
      expect(userField()).toBeNull()
      await goTo('/login')
      if (s === 22 || s === 23) {
        await releaseOf(e)
      }
      await later(600)
      expect(userField()).toBeNull()
      expect(loginScreen()).toBeNull()
    },
  )
})

describe('E27 読み込みからやり直し', () => {
  it('期限切れの画面：別タブでログアウトして入り直していると、読み込みへ /E27/S19', async () => {
    const { x } = await enter(19)
    countLogout()
    x.w.me = { id: 1, login_id: 'taro', display_name: '山田 太郎' }
    const answer = await recheck(x)
    expect(loginScreen()).toBeNull()
    expect(loading().length).toBeGreaterThan(0)
    await answer()
    await later(600)
    await backToChannel()
    // ログアウトより前の分は消えている。
    expect(mainBox()?.value).toBe('')
    expect(removeButtons()).toEqual([])
  })
})
