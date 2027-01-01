// L-11 の段 2「断られた行」（決まり R1b・R15）の 37 マス。1 マス 1 本。名前の終わりの「/E5/S1」「/P2/二重押し」「/B4」が表のマス。
// そのあとの 2 本（T11・T14）は、段 5 の時系列（マスの数には入れない）。
// 断られた行の形（一覧の決まり）：名前・理由・「×」。「もう一度」なし／送信を止めない／10 個に数えない／次に選んでも消えない／
// 覚える／「×」か送信で消える（編集の欄は保存できた時）。
// テストが置いた形（一覧に名前がないもの）：行の「×」の名前は見本と同じ「{ファイル名} を外す」。名前と理由は、その「×」と同じ li の中。
import { act, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MSG_TOO_MANY, MSG_UNSUPPORTED } from './lib/attachmentUploads.ts'
import { file, MB, att } from './test/attachWorld.tsx'
import { flush, pass, until } from './test/heldClock.ts'
import { json, returnToTab } from './test/helpers.tsx'
import { breakStorage } from './test/fullStorage.ts'
import { passTime, pressClick, pressDown, pressUp, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import {
  C7,
  EDIT,
  NAME,
  POST,
  button,
  click,
  go,
  later,
  lineBack,
  login,
  many,
  release,
  start,
  type,
  MAIN,
  type X,
} from './test/goneWorld.ts'
import {
  TEXT,
  THIN,
  addRefused,
  answerFiles,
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
  finishUpload,
  installLeftoverHooks,
  items,
  loading,
  loginAgain,
  loginScreen,
  mainBox,
  noticeText,
  openPicker,
  reload,
  retryButtons,
  shown,
  startEditing,
  tellLogout,
  tooBig,
  world,
  writeMain,
  xhr,
  type Entered,
} from './test/leftoverWorld.tsx'
import { mainRowWith } from './test/threadWorld.tsx'

installLeftoverHooks()
afterEach(() => unwatchPresses())

const BIG = 'big.png'
const TOO_LARGE = '大きすぎます（画像は 10MB、動画は 100MB まで）'
const stored = () => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n')
const sendDisabled = () => button(composer(), '送信').hasAttribute('disabled')
const saveDisabled = () => button(editRow(), '保存').getAttribute('aria-disabled')
const removeButton = (name: string) => screen.queryByRole('button', { name: `${name} を外す` })
// 理由の行。「×」は、返事で断られた物では見本に、ほかは行にある（Q-1109）ので、同じファイルの番号で探す。
const rowOf = (name: string) => {
  const id = removeButton(name)?.closest('li')?.dataset.upload
  return [...document.querySelectorAll<HTMLElement>('.attach-reason')].find((r) => r.dataset.upload === id) ?? null
}
const posted = (x: X) => x.w.calls.filter((c) => c.method === 'POST' && c.path === C7).map((c) => c.body as { attachment_ids?: number[] })
const refuseUpload = async (status: number, code: string, message: string, i = 0) => {
  xhr(i).respond(status, { code, message })
  await flush(8)
}
const tooLarge = (i = 0) => refuseUpload(413, 'attachment_too_large', '大きすぎます', i)

// 断られた行が 1 つ出ている：名前・理由・「×」があり、「もう一度」はない。
function expectRefused(name: string, reason = TOO_LARGE) {
  const row = rowOf(name)
  expect(row, `${name} の行がない`).not.toBeNull()
  expect(row?.textContent).toContain(name)
  expect(row?.textContent).toContain(reason)
  expect(screen.queryByRole('button', { name: `${name} をもう一度アップロード` })).toBeNull()
}

describe('E5 ほかの断り', () => {
  it('入力欄：断られた行は、送信を止めず、次に選んでも消えず、覚える /E5/S1', async () => {
    world()
    await start()
    await writeMain()
    await addRefused(composer())
    expectRefused(BIG)
    expect(items()).toEqual([`${NAME}:done`, `${BIG}:refused`])
    expect(sendDisabled()).toBe(false)
    await answerFiles(await openPicker(composer()), [file('doc.txt', 'text/plain')])
    expectRefused(BIG)
    expectRefused('doc.txt', MSG_UNSUPPORTED)
    expect(stored()).toContain(BIG)
  })
  it('編集の欄：断られた行が出て、保存を止めない /E5/S2', async () => {
    world()
    await start()
    await startEditing()
    await addRefused(editRow())
    expectRefused(BIG)
    expect(editItems(5)).toEqual([`${BIG}:refused`])
    expect(saveDisabled()).toBeNull()
  })

  // 上げている途中で状態になり、サーバーが断る。今の画面は変わらず、欄へ戻ると行がある。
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
  ] as const)('今の画面は変わらず、欄へ戻ると断られた行 /E5/%s', async (_n, s) => {
    const e = await enter(s, { done: false })
    const was = shown()
    await tooLarge()
    expect(shown()).toBe(was)
    expect(items()).toEqual([`${NAME}:refused`])
    await comeToField(s, e)
    expectRefused(NAME)
    expect(retryButtons()).toEqual([])
    expect(sendDisabled()).toBe(false)
  })
  it('知らせより先に断りが着いても、断られた行の名前は残さない /E5/S18', async () => {
    const x = world()
    await start()
    await writeMain(false)
    countLogout()
    await tooLarge()
    // 断られた行は、知らせの前は欄にある（残す作りになっていること）。
    expectRefused(NAME)
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await login()
    await backToChannel()
    expect(mainBox()?.value).toBe('')
    expect(removeButton(NAME)).toBeNull()
    expect(shown()).not.toContain(NAME)
    expect(stored()).not.toContain(NAME)
  })
})

describe('E19 送信', () => {
  it('断られた行は「送信」を押した時に消え、届かなくても戻らない。文は薄いメッセージに残る /E19/S1', async () => {
    const x = world()
    await start()
    await writeMain()
    await addRefused(composer())
    expectRefused(BIG)
    const h = x.hold(POST)
    await click(button(composer(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    expect(removeButton(BIG)).toBeNull()
    await release(() => h.go(() => Promise.reject(new TypeError('Failed to fetch'))))
    await later(300)
    expect(removeButton(BIG)).toBeNull()
    expect(items()).toEqual([])
    expect(draftOf(7).pending?.body).toBe(TEXT)
    expect(stored()).not.toContain(BIG)
  })
  // q1：この画面の入力欄から送れる。送る添付に断られた物は付かない。
  const sendsFromHere = async (x: X) => {
    expectRefused(BIG)
    expect(sendDisabled()).toBe(false)
    await click(button(composer(), '送信'))
    await later(600)
    expect(removeButton(BIG)).toBeNull()
    expect(items()).toEqual([])
    expect(posted(x).at(-1)?.attachment_ids).toEqual([500])
    expect(stored()).not.toContain(BIG)
  }
  it('ログインし直した画面の入力欄から送れて、行は消える /E19/S18', async () => {
    const { x } = await enter(18)
    await addRefused(composer())
    await sendsFromHere(x)
  })
  it('列の読み込み中の入力欄から送れて、行は消える /E19/S22', async () => {
    const x = world()
    await start()
    await writeMain()
    await addRefused(composer())
    await go(8)
    x.slow(MAIN)
    await go(7)
    await later(300)
    expect(loading().length).toBeGreaterThan(0)
    await sendsFromHere(x)
  })
})

describe('E20 覚えに書けない', () => {
  it('入力欄：ページの中の控えから同じに出て、「覚えておけません」。読み込み直すと消える /E20/S1', async () => {
    world()
    await start()
    await writeMain()
    breakStorage('attachment-drafts')
    await addRefused(composer())
    expectRefused(BIG)
    expect(shown()).toContain('書きかけを覚えておけません')
    await go(8)
    await go(7)
    expectRefused(BIG)
    await reload()
    expect(removeButton(BIG)).toBeNull()
  })
  it('編集の欄：ページの中の控えから同じに出て、「覚えておけません」 /E20/S2', async () => {
    world()
    await start()
    await startEditing()
    breakStorage('attachment-drafts')
    await addRefused(editRow())
    expectRefused(BIG)
    expect(shown()).toContain('書きかけを覚えておけません')
    await go(8)
    await go(7)
    await until(() => expect(editBox()).not.toBeNull())
    expectRefused(BIG)
  })
})

describe('E21 編集をやめる', () => {
  it('「キャンセル」で、編集の見本と断られた行が消える /E21/S2', async () => {
    world()
    await start()
    await startEditing()
    await addRefused(editRow())
    expectRefused(BIG)
    await click(button(editRow(), 'キャンセル'))
    expect(editItems(5)).toEqual([])
    expect(stored()).not.toContain(BIG)
    await startEditing()
    expect(removeButton(BIG)).toBeNull()
  })
  it('読めない枠の「編集をやめる」で、断られた行も捨てる /E21/S9', async () => {
    await enter(9, { before: () => addRefused(editRow()) })
    expect(editItems(2)).toEqual([`${NAME}:done`, `${BIG}:refused`])
    await click(screen.getByRole('button', { name: '編集をやめる' }))
    await later(300)
    expect(editItems(2)).toEqual([])
    expect(stored()).not.toContain(BIG)
  })
})

describe('E22 薄いメッセージの操作は、欄の断られた行に触れない', () => {
  const discardThin = async () => {
    await click(button(document.body, '取り消す'))
    await later(300)
    expect(draftOf(7).pending ?? null).toBeNull()
  }
  it('「もう一度送る」「取り消す」で、入力欄の行は変わらない /E22/S1', async () => {
    const x = world()
    await start()
    await failedThin(x)
    await type(mainBox() as HTMLElement, TEXT)
    await addRefused(composer())
    x.failOnce(POST, () => Promise.reject(new TypeError('Failed to fetch')))
    await click(button(document.body, 'もう一度送る'))
    await later(600)
    expectRefused(BIG)
    await discardThin()
    expectRefused(BIG)
    expect(items()).toEqual([`${BIG}:refused`])
  })
  it('薄を取り消しても、編集の欄の行は変わらない /E22/S2', async () => {
    const x = world()
    await start()
    await failedThin(x)
    await startEditing()
    await addRefused(editRow())
    await discardThin()
    expectRefused(BIG)
    expect(editItems(5)).toEqual([`${BIG}:refused`])
  })
  it('読めない枠の時に薄を取り消しても、編集の行と入力欄の行は変わらない /E22/S9', async () => {
    let x0: X | null = null
    await enter(9, {
      messages: many(),
      onWorld: (x) => (x0 = x),
      before: async () => {
        await addRefused(editRow(), 'edit-big.png')
        await failedThin(x0 as unknown as X)
      },
    })
    await addRefused(composer())
    await discardThin()
    expectRefused(BIG)
    expect(items()).toEqual([`${BIG}:refused`])
    expect(editItems(2)).toEqual([`${NAME}:done`, 'edit-big.png:refused'])
  })
  it('ログインし直した画面で薄を取り消しても、入力欄の行は変わらない /E22/S18', async () => {
    const { x } = await enter(18)
    await failedThin(x)
    await addRefused(composer())
    await discardThin()
    expectRefused(BIG)
    expect(items()).toEqual([`${BIG}:refused`])
  })
})

describe('P2 断られた行', () => {
  const setupRow = async () => {
    const x = world()
    await start()
    await writeMain()
    await addRefused(composer())
    expectRefused(BIG)
    return x
  }
  // 1 回の押し。pressWatch の pressOn は本物の時計を待つので、時計を止めたこのテストでは終わらない。
  const press = async (el: HTMLElement, at: { clientX: number; clientY: number }) => {
    pressDown(el, at)
    pressUp(el, at)
    pressClick(el, at)
    await pass(0)
    await flush(4)
  }
  it('「×」を続けて 2 回押しても、隣の行は消えない /P2/二重押し', async () => {
    watchPresses()
    world()
    await start()
    await answerFiles(await openPicker(composer()), [tooBig('big1.png'), tooBig('big2.png')])
    expectRefused('big1.png')
    expectRefused('big2.png')
    const at = { clientX: 10, clientY: 10 }
    passTime(1000)
    await press(removeButton('big1.png') as HTMLElement, at)
    expect(removeButton('big1.png')).toBeNull()
    passTime(100)
    // 2 つ目の行が、同じ場所に上がってくる。
    await press(removeButton('big2.png') as HTMLElement, at)
    expectRefused('big2.png')
    expect(items()).toEqual(['big2.png:refused'])
  })
  it('覚えはタブごと（localStorage には書かない） /P2/ほかのタブ', async () => {
    await setupRow()
    expect(stored()).toContain(BIG)
    expect(Object.keys(localStorage).map((k) => localStorage.getItem(k) ?? '').join('\n')).not.toContain(BIG)
  })
  it('ほかの人の操作で読み直しても、自分の行は変わらない /P2/同時(2人)', async () => {
    const x = await setupRow()
    x.w.editExt(2, '別の人が直した')
    lineBack()
    await later(600)
    await until(() => expect(mainRowWith('別の人が直した')).toBeTruthy())
    expectRefused(BIG)
    expect(items()).toEqual([`${NAME}:done`, `${BIG}:refused`])
  })
  it('戻る・つなぎ直しで、送り直さない（「もう一度」もない） /P2/通信のやり直し', async () => {
    const x = await setupRow()
    const before = x.s.calls.filter((k) => /\/attachments/.test(k)).length
    const uploads = () => (globalThis.XMLHttpRequest as unknown as { instances: unknown[] }).instances.length
    const n = uploads()
    await act(async () => void (await returnToTab()))
    lineBack()
    await later(600)
    expect(uploads()).toBe(n)
    expect(x.s.calls.filter((k) => /\/attachments/.test(k)).length).toBe(before)
    expect(retryButtons()).toEqual([])
    expectRefused(BIG)
  })
  it('サーバーに物がないので、時間がたっても残り、「×」でサーバーに何も送らない /P2/定期的な処理', async () => {
    const x = await setupRow()
    await later(60_000)
    expectRefused(BIG)
    await click(removeButton(BIG) as HTMLElement)
    expect(removeButton(BIG)).toBeNull()
    expect(items()).toEqual([`${NAME}:done`])
    expect(x.s.calls.filter((k) => /\/attachments\/\d+\/delete|\/attachment-uploads\//.test(k))).toEqual([])
  })
  it('窓の答えが、ほかの会話へ移ったあとに届いても行になる /P2/遅れ', async () => {
    world()
    await start()
    const input = await openPicker(composer())
    await go(8)
    await answerFiles(input, [tooBig(BIG)])
    await go(7)
    expectRefused(BIG)
  })
  it('覚えに書けなくても、移って戻ると控えから出る /P2/失敗', async () => {
    world()
    await start()
    breakStorage('attachment-drafts')
    await addRefused(composer())
    await go(8)
    await go(7)
    expectRefused(BIG)
    expect(items()).toEqual([`${BIG}:refused`])
  })
  it('編集の欄の行は、保存に失敗したら残り、保存できた時に消える /P2/途中で状態が変わる', async () => {
    const x = world()
    await start()
    await startEditing()
    await addRefused(editRow())
    const patch = /^POST .*\/messages\/5\/edit$/
    x.failOnce(patch)
    await click(button(editRow(), '保存'))
    await later(600)
    // 失敗したので、欄は開いたまま。
    expect(editBox()).not.toBeNull()
    expectRefused(BIG)
    await click(button(editRow(), '保存'))
    await later(600)
    expect(editBox()).toBeNull()
    expect(editItems(5)).toEqual([])
    expect(stored()).not.toContain(BIG)
  })
  it('ほかの会話へ移って戻っても残る /P2/途中で離れる', async () => {
    await setupRow()
    await go(8)
    expect(removeButton(BIG)).toBeNull()
    await go(7)
    expectRefused(BIG)
  })
  it('11 個目は、断られた行 1 つになる /P2/境目', async () => {
    world()
    await start()
    const names = Array.from({ length: 11 }, (_, i) => `f${i}.png`)
    await answerFiles(await openPicker(composer()), names.map((n) => file(n, 'image/png')))
    expect(items().filter((i) => i.endsWith(':refused'))).toEqual(['f10.png:refused'])
    expectRefused('f10.png', MSG_TOO_MANY)
  })
  it('読み込み直しても、名前・理由・「×」が残り、送信を止めない /P2/読み込み直し', async () => {
    await setupRow()
    await reload()
    expectRefused(BIG)
    expect(items()).toEqual([`${NAME}:done`, `${BIG}:refused`])
    expect(sendDisabled()).toBe(false)
    await click(removeButton(BIG) as HTMLElement)
    expect(removeButton(BIG)).toBeNull()
  })
  it('ログインが切れて入り直しても残る /P2/ログイン切れ', async () => {
    const x = await setupRow()
    await expire(x)
    expect(shown()).not.toContain(BIG)
    await loginAgain()
    await backToChannel()
    expectRefused(BIG)
  })
})

describe('境目', () => {
  it('断られた行だけ：送信は押せず、削除の知らせに名前が出て、「閉じる」で消える /B3', async () => {
    const x = world()
    await start()
    await addRefused(composer())
    expectRefused(BIG)
    expect(sendDisabled()).toBe(true)
    await go(8)
    x.w.removeChannel(7)
    await channelsNotice()
    await until(() => expect(noticeText()).not.toBeNull())
    const box = noticeText()?.closest('.channel-notice') as HTMLElement
    expect(box.textContent).toContain(BIG)
    await click(button(box, '閉じる'))
    await later(300)
    expect(noticeText()).toBeNull()
    expect(items()).toEqual([])
    expect(stored()).not.toContain(BIG)
  })

  // done の添付を n 個、入力欄に置く（番号は 500 から）。
  const addDone = async (n: number) => {
    const names = Array.from({ length: n }, (_, i) => `d${i}.png`)
    await answerFiles(await openPicker(composer()), names.map((f) => file(f, 'image/png')))
    for (let i = 0; i < n; i += 1) {
      await until(() => expect(xhr(i)).toBeDefined())
      await finishUpload(i, names[i])
    }
  }
  it('10 個ちょうど＋断られた行：送れて、「入力欄に戻す」も断られた行を数えない /B4', async () => {
    const x = world()
    await start()
    await type(mainBox() as HTMLElement, THIN)
    await addDone(10)
    await addRefused(composer())
    expectRefused(BIG)
    expect(sendDisabled()).toBe(false)
    x.s.refuseAttachments = true
    await click(button(composer(), '送信'))
    await later(600)
    x.s.refuseAttachments = false
    expect(draftOf(7).pending?.attachments).toHaveLength(10)
    // 戻す先には、断られた行が 1 つある。合わせて 10 個なので戻せる。
    await addRefused(composer(), 'big2.png')
    await click(button(document.body, '入力欄に戻す'))
    await later(300)
    expect(draftOf(7).pending ?? null).toBeNull()
    expect(items()).toHaveLength(11)
    expectRefused('big2.png')
  })
  it('100 個：10 個が並び、残りの 90 個は 1 個につき 1 行 /B5', async () => {
    world()
    await start()
    const names = Array.from({ length: 100 }, (_, i) => `f${i}.png`)
    await answerFiles(await openPicker(composer()), names.map((n) => file(n, 'image/png')))
    const refused = items().filter((i) => i.endsWith(':refused'))
    expect(items()).toHaveLength(100)
    expect(refused).toHaveLength(90)
    expectRefused('f10.png', MSG_TOO_MANY)
    expectRefused('f99.png', MSG_TOO_MANY)
  })
  it('サーバーの 31 個目：サーバーの文の行で、「もう一度」はない /B6', async () => {
    const msg = '送っていない添付が多すぎます（30 個まで）。送るか外してから、もう一度選んでください。'
    world()
    await start()
    await writeMain(false)
    await refuseUpload(409, 'too_many_unsent_attachments', msg)
    expectRefused(NAME, msg)
    expect(items()).toEqual([`${NAME}:refused`])
    expect(sendDisabled()).toBe(false)
  })
  it('画像 10MB・動画 100MB ちょうどは通り、1 バイト多いと断られた行 /B7', async () => {
    world()
    await start()
    await answerFiles(await openPicker(composer()), [
      file('a.png', 'image/png', 10 * MB),
      file('b.png', 'image/png', 10 * MB + 1),
      file('c.mp4', 'video/mp4', 100 * MB),
      file('d.mp4', 'video/mp4', 100 * MB + 1),
    ])
    expectRefused('b.png')
    expectRefused('d.mp4')
    expect(items()).toEqual(['a.png:uploading', 'b.png:refused', 'c.mp4:uploading', 'd.mp4:refused'])
  })
  it('名前が空のファイルは「file」の行になる /B10', async () => {
    world()
    await start()
    await addRefused(composer(), '')
    expect(items()).toEqual(['file:refused'])
    expect(rowOf('file')?.textContent).toContain('大きすぎます')
  })
})

describe('時系列（段 5）', () => {
  it('送信を押した時に行が消え、返事の前に選んだ行は次の分として残り、断られた送信の薄は文だけ /T11', async () => {
    const x = world()
    await start()
    await type(mainBox() as HTMLElement, TEXT)
    await addRefused(composer())
    expectRefused(BIG)
    const h = x.hold(POST)
    await click(button(composer(), '送信'))
    await until(() => expect(h.hit).toBe(true))
    expect(removeButton(BIG)).toBeNull()
    await addRefused(composer(), 'next.png')
    await release(() => h.go(() => json(500, { code: 'internal', message: 'x' })))
    await later(600)
    expectRefused('next.png')
    expect(removeButton(BIG)).toBeNull()
    expect(items()).toEqual(['next.png:refused'])
    expect(draftOf(7).pending?.body).toBe(TEXT)
    expect(draftOf(7).pending?.attachments ?? []).toEqual([])
  })
  it('別タブのログアウトで入れ物が消えたあとの返事は、何も書かない /T14', async () => {
    const x = world()
    await start()
    await writeMain(false)
    const upload = xhr()
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    upload.respond(201, { attachment: att(500, NAME) })
    upload.respond(413, { code: 'attachment_too_large', message: '大きすぎます' })
    await flush(8)
    expect(items()).toEqual([])
    expect(stored()).not.toContain(NAME)
  })
})

describe('R21：ほかのタブのログアウトを知る前に、断られた行の「×」を押す（続く書きかけの書き直しでも、回数を変えない）', () => {
  const learn = async (x: X) => {
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
  }
  it('入力欄：前に書いた文と添付は、知った時に片づく', async () => {
    const x = world()
    await start()
    await writeMain()
    await addRefused(composer())
    countLogout()
    await click(removeButton(BIG) as HTMLElement)
    expect(draftOf(7).body).toBe(TEXT)
    await learn(x)
    expect(draftOf(7).body).toBe('')
    expect(items()).toEqual([])
    expect(stored()).not.toContain(TEXT)
    expect(stored()).not.toContain(NAME)
  })
  it('編集の欄：前に書いた編集の文は、知った時に片づく', async () => {
    const x = world()
    await start()
    await startEditing()
    await addRefused(editRow())
    countLogout()
    await click(removeButton(BIG) as HTMLElement)
    expect(draftOf(7).edit?.body).toBe(EDIT)
    await learn(x)
    expect(draftOf(7).edit ?? null).toBeNull()
    expect(stored()).not.toContain(EDIT)
  })
})
