// L-203 の表⑪（編集の欄。Q-1059〜1063・1068・1071・1074）。名前は [⑪状態 列]。1 マス 1 本。
// 置き場の決まり：返事で出る物（ぶつかりの案内・見本・失敗の理由）はボタンの列より上、押した瞬間の断りと「編集中の文があります」は下。
// 会話の一覧は、一番下を見ている時は下から積むので、上に足しても「保存」は動かない。上を読んでいる時は keepView の holdPart が保つ（keepView.test.ts）。
// ここに書かないマスと理由：
//   - 「大きさ」の列・「2 行を超える文を開いた」・高さや幅：jsdom は測れない（try/l203-edit.mjs）。
//   - 「×」のマス（表に理由がある）：送っていない状態の 成功・失敗 など。
//   - 読み込み直しの前からの動き（書きかけが覚えに残る・「途中だった」を出す）：messageEdit・attachments.edit・leftover の各テスト。
import { act, createEvent, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installRepeatPress, removeRepeatPressForTest, setWorldForTest } from '../lib/repeatPress.ts'
import { FakeXHR } from '../test/attachWorld.tsx'
import { EDIT, NAME, button, click, down, go, later, lineBack, release, type, type Answer, type X } from '../test/goneWorld.ts'
import { ARM_MS, setArmMsForTest } from '../lib/useArmed.ts'
import { until } from '../test/heldClock.ts'
import { browserPush, json } from '../test/helpers.tsx'
import {
  addFailed,
  answerPicker,
  editItems,
  editRow,
  failUpload,
  finishUpload,
  installLeftoverHooks,
  openPicker,
  reload,
  startEditing,
  world,
  xhr,
} from '../test/leftoverWorld.tsx'
import { start } from '../test/goneWorld.ts'
import { mainRowWith } from '../test/threadWorld.tsx'
import { readMessageDraft } from '../lib/messageDrafts.ts'

// 「保存」の列を見ている所として覚える呼び出し（keepView の holdPart）を書きとめる。jsdom は高さを測れないので、
// ここでは「中身が変わる前に・ボタンの列で呼んだか」だけを見る（動かないことは keepView.test.ts と try/l203-edit.mjs）。
const held = vi.hoisted(() => ({ calls: [] as { bar: boolean; text: string }[] }))
vi.mock('./keepView.ts', async (original) => {
  const real = await original<typeof import('./keepView.ts')>()
  return {
    ...real,
    createKeepView: (...args: Parameters<typeof real.createKeepView>) => {
      const kv = real.createKeepView(...args)
      return {
        ...kv,
        holdPart: (el: HTMLElement | null) => {
          held.calls.push({ bar: el?.matches('.msg-edit-buttons') === true, text: el?.closest('.msg-edit')?.textContent ?? '' })
          kv.holdPart(el)
        },
      }
    },
  }
})
beforeEach(() => void held.calls.splice(0))

installLeftoverHooks()
afterEach(async () => {
  removeRepeatPressForTest()
  for (let i = 0; i < FakeXHR.instances.length; i++) {
    if (!xhr(i).done) {
      await failUpload(i)
    }
  }
})

const PUT = /^POST \/api\/workspaces\/3\/conversations\/7\/messages\/5\/edit$/
const NOW = 'ほかの画面で直した文'
const ASK = 'ほかの画面の文を置き換えますか？'
const CONFLICT = /ほかの画面で、この文に直されています/
const WAIT = 'アップロードが終わると保存できます。'
const LEAD = /のメッセージを編集できませんでした/
const limited: Answer = () => json(429, { code: 'rate_limited', message: '断り', retry_after_seconds: 5 })

// 保存の返事を待つ間は readonly になるので、読み上げの名前で探す。
const editBox = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージを編集' })
const box = () => document.querySelector('.msg-edit') as HTMLElement
const bar = () => box().querySelector('.msg-edit-buttons') as HTMLElement
const saveBtn = () => bar().querySelector('button.primary') as HTMLButtonElement
const cancelBtn = () => button(bar(), 'キャンセル')
const reason = () => box().querySelector<HTMLElement>('.msg-edit-buttons')?.previousElementSibling?.closest('.field-error')?.textContent ?? null
const below = () => box().querySelector('.msg-edit-buttons ~ .field-error')?.textContent ?? null
const frame = () => document.querySelector('.away-notices')?.textContent ?? ''
const dialog = () => screen.queryByRole('alertdialog', { name: ASK })
const act_ = () => within(dialog() as HTMLElement).getByRole('button', { name: '置き換える' })
const puts = (x: X) => x.count(PUT)
const ahead = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
const stored = () => readMessageDraft(1, 7).edit ?? null

// 「編集」を押して直しかけの文を打った所から始める。
async function editing(opts: { channel?: boolean; text?: string } = {}) {
  const x = world()
  if (opts.channel === true) {
    x.w.channels = x.w.channels.map((c) => ({ ...c, member_count: 6 }))
  }
  await start()
  await startEditing(5, opts.text ?? EDIT)
  return x
}
const save = () => click(saveBtn())
// 保存の返事を待っている所まで。
async function saving(x: X) {
  const h = x.hold(PUT)
  await save()
  await until(() => expect(h.hit).toBe(true))
  return h
}
// 失敗が出ている所まで。
async function failed(x: X, answer: Answer = down) {
  const h = await saving(x)
  await release(() => h.go(answer))
}
// ぶつかりの案内が出ている所まで。
async function conflicted(x: X, text = NOW) {
  x.w.editExt(5, text)
  await save()
  await until(() => expect(screen.queryByText(CONFLICT)).not.toBeNull())
}
async function asking(x: X) {
  await conflicted(x)
  await save()
  expect(dialog()).not.toBeNull()
}

describe('⑪ふつう', () => {
  it('[保存] 「保存中…」になり、ボタンの大きさを決める文はどちらも置いたまま。フォーカスは残る', async () => {
    const x = await editing()
    act(() => saveBtn().focus())
    await saving(x)
    expect(saveBtn()).toHaveAccessibleName('保存中…')
    expect(saveBtn()).toHaveAttribute('aria-disabled', 'true')
    expect(saveBtn().querySelector('.steady')?.childElementCount).toBe(2)
    expect(saveBtn()).toHaveFocus()
  })
  it('[もう一度] 2 回押しても 1 つ', async () => {
    const x = await editing()
    await saving(x)
    await save()
    expect(puts(x)).toBe(1)
  })
  it('[キャンセル] 閉じる', async () => {
    await editing()
    await click(cancelBtn())
    expect(editBox()).toBeNull()
  })
  it('[さらに直す] 次の保存は 409 になり、案内が出る', async () => {
    const x = await editing()
    await conflicted(x)
    expect(editBox()?.value).toBe(EDIT)
  })
  it('[消す] 欄がなくなり、書いた文は別の枠へ', async () => {
    const x = await editing()
    x.w.deleteExt(5)
    lineBack()
    await later(300)
    expect(editBox()).toBeNull()
    expect([...document.querySelectorAll('textarea')].map((t) => t.value)).toContain(EDIT)
  })
  it('[移る・読み込み直す] 書きかけは戻る', async () => {
    await editing()
    await go(8)
    await go(7)
    await later(300)
    expect(editBox()?.value).toBe(EDIT)
    await reload()
    await later(300)
    expect(editBox()?.value).toBe(EDIT)
  })
})

describe('⑪アップロード中', () => {
  const uploading = async () => {
    const x = await editing()
    await answerPicker(await openPicker(editRow()), NAME)
    await until(() => expect(xhr(0)).toBeTruthy())
    return x
  }
  const band = () => box().querySelector('.attach-tray .attach-band')
  it('[保存・もう一度] 押しても送らない。理由の帯は見本に重ねて 1 本', async () => {
    const x = await uploading()
    await save()
    await save()
    expect(puts(x)).toBe(0)
    expect(band()?.textContent).toBe(WAIT)
    expect(band()).toHaveAttribute('role', 'status')
    expect(ahead(band() as Element, bar())).toBe(true)
    expect(box().querySelector('.msg-edit-buttons ~ *')).toBeNull()
  })
  it('[ぶつかりと重なる] 窓は開かない（Q-1059）', async () => {
    const x = await editing()
    await conflicted(x)
    await answerPicker(await openPicker(editRow()), NAME)
    await until(() => expect(xhr(0)).toBeTruthy())
    await save()
    expect(dialog()).toBeNull()
    expect(puts(x)).toBe(1)
  })
  it('[キャンセル] 閉じて、途中のファイルもやめる', async () => {
    await uploading()
    await click(cancelBtn())
    expect(editBox()).toBeNull()
    expect(editItems(5)).toEqual([])
  })
  it('[移る] 途中のまま戻る。[終わる] 帯が消え、ボタンの列の下には何も増えない', async () => {
    await uploading()
    await go(8)
    await go(7)
    await later(300)
    expect(band()).not.toBeNull()
    await finishUpload(0)
    expect(band()).toBeNull()
    expect(box().querySelector('.msg-edit-buttons ~ *')).toBeNull()
  })
})

describe('⑪見本の失敗', () => {
  it('[出る] 理由と「もう一度」は見本の並びの上。見本は絵と「×」だけ（Q-1099）', async () => {
    await editing()
    await addFailed(editRow())
    const previews = box().querySelector('.attach-previews') as HTMLElement
    expect(ahead(screen.getByRole('button', { name: 'failed.png をもう一度アップロード' }), previews)).toBe(true)
    expect([...previews.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['failed.png を外す'])
    expect(previews.querySelector('.attach-error')).toBeNull()
  })
  it('[保存・もう一度] 押しても送らない。理由はボタンの列の上', async () => {
    const x = await editing()
    await addFailed(editRow())
    await save()
    await save()
    expect(puts(x)).toBe(0)
    expect(ahead(screen.getByRole('button', { name: 'failed.png をもう一度アップロード' }), bar())).toBe(true)
  })
  it('[キャンセル] 閉じる', async () => {
    await editing()
    await addFailed(editRow())
    await click(cancelBtn())
    expect(editBox()).toBeNull()
  })
})

describe('⑪押した瞬間の断り', () => {
  const BAD = 'メッセージに、使えない文字が入っています'
  it('[保存・もう一度] 送らず、ボタンの列の下に出る。枠には出さない', async () => {
    const x = await editing({ text: 'だめ\uD83D' })
    await save()
    await save()
    expect(puts(x)).toBe(0)
    expect(below()).toBe(BAD)
    expect(reason()).toBeNull()
    expect(frame()).not.toMatch(LEAD)
  })
  it('[ぶつかりと重なる] 窓を開かず、その場で断る', async () => {
    const x = await editing()
    await conflicted(x)
    await type(editBox() as HTMLElement, 'だめ\uD83D')
    await save()
    expect(dialog()).toBeNull()
    expect(below()).toBe(BAD)
  })
  it('[移る] 覚えない', async () => {
    await editing({ text: 'だめ\uD83D' })
    await save()
    await go(8)
    await go(7)
    await later(300)
    expect(below()).toBeNull()
  })
})

describe('⑪返事の失敗が出ている', () => {
  it('[失敗] 欄（ボタンの列のすぐ上）と、上の枠の両方に出る。ボタンの列の下には何も足さない（Q-1068）', async () => {
    const x = await editing()
    await failed(x)
    expect(reason()).toMatch(/保存できませんでした/)
    expect(below()).toBeNull()
    expect(frame()).toMatch(LEAD)
    // もう開いているので、「その会話を開くと」とは言わない。
    expect(frame()).not.toContain('その会話を開くと')
    expect(editBox()?.getAttribute('aria-describedby')?.split(' ').map((id) => document.getElementById(id)?.textContent)).toContain(reason())
  })
  it('[保存] 頼み直すと、欄の理由も枠の文も消える', async () => {
    const x = await editing()
    await failed(x)
    await saving(x)
    expect(reason()).toBeNull()
    expect(frame()).not.toMatch(LEAD)
  })
  it('[もう一度失敗] 差しかえて 1 つだけ', async () => {
    const x = await editing()
    await failed(x)
    const before = reason()
    await failed(x, limited)
    expect(reason()).not.toBe(before)
    expect(frame().match(/のメッセージを編集できませんでした/g)).toHaveLength(1)
  })
  it('[キャンセル] 枠の文も消える', async () => {
    const x = await editing()
    await failed(x)
    await click(cancelBtn())
    expect(frame()).not.toMatch(LEAD)
  })
  it('[成功] 枠の文も消える', async () => {
    const x = await editing()
    await failed(x)
    await save()
    await later(300)
    expect(editBox()).toBeNull()
    expect(frame()).not.toMatch(LEAD)
  })
  it('[さらに直す] 409 なら案内へ。理由と枠の文は消える', async () => {
    const x = await editing()
    await failed(x)
    await conflicted(x)
    expect(reason()).toBeNull()
    expect(frame()).not.toMatch(LEAD)
  })
  it('[消す] 欄も枠の文も消え、書いた文は残る', async () => {
    const x = await editing()
    await failed(x)
    x.w.deleteExt(5)
    lineBack()
    await later(300)
    expect(editBox()).toBeNull()
    expect(frame()).not.toMatch(LEAD)
  })
  it('[移る] 枠に残る。[読み込み直す] 欄にまた出て、枠は消える', async () => {
    const x = await editing()
    await failed(x)
    await go(8)
    expect(frame()).toMatch(LEAD)
    await go(7)
    await later(300)
    expect(reason()).toMatch(/保存できませんでした/)
    await reload()
    await later(300)
    expect(reason()).toMatch(/保存できませんでした/)
    expect(frame()).not.toMatch(LEAD)
  })
})

describe('⑪打ち直して断りを消す（Q-1062）', () => {
  it('[打つ] 欄の理由も枠の文も消え、フォーカスは欄のまま', async () => {
    const x = await editing()
    await failed(x)
    act(() => editBox()?.focus())
    await type(editBox() as HTMLElement, `${EDIT}！`)
    expect(reason()).toBeNull()
    expect(frame()).not.toMatch(LEAD)
    expect(editBox()).toHaveFocus()
    expect(stored()?.error).toBeUndefined()
  })
  it('[添付を外す] 同じく両方消える', async () => {
    const x = await editing()
    await answerPicker(await openPicker(editRow()), NAME)
    await finishUpload(0)
    await failed(x)
    await click(screen.getByRole('button', { name: `${NAME} を外す` }))
    expect(reason()).toBeNull()
    expect(frame()).not.toMatch(LEAD)
  })
  it('[保存] 送れる', async () => {
    const x = await editing()
    await failed(x)
    await type(editBox() as HTMLElement, `${EDIT}！`)
    await save()
    await later(300)
    expect(editBox()).toBeNull()
  })
})

describe('⑪ぶつかりの案内', () => {
  it('[出る] 案内はボタンの列の上。枠には出さない', async () => {
    const x = await editing()
    await conflicted(x)
    expect(ahead(screen.getByText(CONFLICT), bar())).toBe(true)
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '今の本文' }).value).toBe(NOW)
    expect(frame()).not.toMatch(LEAD)
  })
  it('[保存] 送らずに、確かめの窓。相手の文が読める', async () => {
    const x = await editing()
    await asking(x)
    expect(puts(x)).toBe(1)
    expect(dialog()?.textContent).toContain(NOW)
  })
  it('[Enter] でも窓を通る', async () => {
    const x = await editing()
    await conflicted(x)
    fireEvent.keyDown(editBox() as HTMLElement, { key: 'Enter' })
    await later(50)
    expect(dialog()).not.toBeNull()
    expect(puts(x)).toBe(1)
  })
  it('[もう一度] 窓が出て 0.5 秒は「置き換える」を受けない', async () => {
    setArmMsForTest(ARM_MS)
    const x = await editing()
    await asking(x)
    await click(act_())
    expect(puts(x)).toBe(1)
    expect(dialog()).not.toBeNull()
  })
  it('[キャンセル] 閉じて、案内も消える', async () => {
    const x = await editing()
    await conflicted(x)
    await click(cancelBtn())
    expect(screen.queryByText(CONFLICT)).toBeNull()
  })
  it('[消す] 欄がなくなる', async () => {
    const x = await editing()
    await conflicted(x)
    x.w.deleteExt(5)
    lineBack()
    await later(300)
    expect(editBox()).toBeNull()
  })
  it('[移る・読み込み直す] 案内がまた出る', async () => {
    const x = await editing()
    await conflicted(x)
    await go(8)
    await go(7)
    await later(300)
    expect(screen.queryByText(CONFLICT)).not.toBeNull()
    await reload()
    await later(300)
    expect(screen.queryByText(CONFLICT)).not.toBeNull()
  })
})

describe('⑪確かめの窓（ぶつかり）', () => {
  it('[置き換える] 窓を閉じて 1 回だけ保存する。欄が閉じる', async () => {
    const x = await editing()
    await asking(x)
    await later(600)
    const h = x.hold(PUT)
    const go_ = act_()
    await click(go_)
    await click(go_)
    await until(() => expect(h.hit).toBe(true))
    expect(dialog()).toBeNull()
    expect(saveBtn()).toHaveAccessibleName('保存中…')
    expect(editBox()).toHaveFocus()
    await release(() => h.go())
    expect(editBox()).toBeNull()
    expect(puts(x)).toBe(2)
    expect(x.w.find(5)?.body).toBe(EDIT)
  })
  it('[やめる・Esc] 欄へ戻る。下書きも案内も残る', async () => {
    const x = await editing()
    await asking(x)
    await click(within(dialog() as HTMLElement).getByRole('button', { name: 'やめる' }))
    expect(dialog()).toBeNull()
    expect(editBox()).toHaveFocus()
    expect(editBox()?.value).toBe(EDIT)
    await save()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    await later(50)
    expect(dialog()).toBeNull()
    expect(editBox()).toHaveFocus()
    expect(screen.queryByText(CONFLICT)).not.toBeNull()
    expect(puts(x)).toBe(1)
  })
  it('[失敗] 窓は閉じたまま。欄と枠に出る', async () => {
    const x = await editing()
    await asking(x)
    await later(600)
    x.failOnce(PUT)
    await click(act_())
    await later(100)
    expect(dialog()).toBeNull()
    expect(frame()).toMatch(LEAD)
    expect(reason()).toMatch(/保存できませんでした/)
  })
  it('[さらに直す] 409 なら案内に戻り、次の「保存」でまた新しい文の窓（Q-1074）', async () => {
    const x = await editing()
    await asking(x)
    await later(600)
    x.w.editExt(5, 'もっと新しい文')
    await click(act_())
    await later(100)
    expect(dialog()).toBeNull()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '今の本文' }).value).toBe('もっと新しい文')
    await save()
    expect(dialog()?.textContent).toContain('もっと新しい文')
  })
  it('[消す] 窓を閉じ、書いた文は枠へ。フォーカスは行き場のなくなった文へ', async () => {
    const x = await editing()
    await asking(x)
    x.w.deleteExt(5)
    lineBack()
    await later(300)
    expect(dialog()).toBeNull()
    expect(editBox()).toBeNull()
    const lost = [...document.querySelectorAll('textarea')].find((t) => t.value === EDIT)
    expect(lost).toBeDefined()
    expect(document.activeElement).not.toBe(document.body)
  })
  it('[移る] 閉じる。戻ると案内だけ。[読み込み直す] も同じ', async () => {
    const x = await editing()
    await asking(x)
    // 窓の後ろは押せないので、通知などで移る形（人が一覧のリンクを押すのではなく、場所が変わる）。
    await browserPush('/w/3/c/8')
    expect(dialog()).toBeNull()
    await go(7)
    await later(300)
    expect(dialog()).toBeNull()
    expect(screen.queryByText(CONFLICT)).not.toBeNull()
    await save()
    await reload()
    await later(300)
    expect(dialog()).toBeNull()
    expect(screen.queryByText(CONFLICT)).not.toBeNull()
  })
})

describe('⑪保存中', () => {
  it('[キャンセル] 効かない', async () => {
    const x = await editing()
    await saving(x)
    await click(cancelBtn())
    expect(editBox()).not.toBeNull()
  })
  it('[消す] 欄は消え、書いた文は残る。返事が来ても戻らない', async () => {
    const x = await editing()
    const h = await saving(x)
    x.w.deleteExt(5)
    await release(() => h.go())
    await later(300)
    expect(editBox()).toBeNull()
    expect([...document.querySelectorAll('textarea')].map((t) => t.value)).toContain(EDIT)
  })
  it('[移る] 失敗は枠に出る。「その会話を開くと残っています」も付く', async () => {
    const x = await editing()
    const h = await saving(x)
    await go(8)
    await release(() => h.go(down))
    expect(frame()).toMatch(LEAD)
    expect(frame()).toContain('書きかけは、その会話を開くと残っています。')
  })
  it('[移って 409] 枠に出て、戻ると案内', async () => {
    const x = await editing()
    x.w.editExt(5, NOW)
    const h = await saving(x)
    await go(8)
    await release(() => h.go())
    expect(frame()).toMatch(LEAD)
    await go(7)
    await later(300)
    expect(screen.queryByText(CONFLICT)).not.toBeNull()
  })
})

describe('⑪成功の直後（Q-1061）', () => {
  // 欄が閉じると、「保存」のあった所に、次の物が上がってくる。押した「保存」から 0.5 秒を、閉じた時から数え直す。
  // 場所の見張りは画面の四角で決めるので、ここでは、Enter で保存したあとの「編集」ボタンへの Enter（場所に関係なく止める）で見る。
  // マウス・指の押しは try/l203-edit.mjs。
  it('[もう一度] Enter で保存して閉じたすぐあとの Enter は、移った先の「編集」を押さない。0.5 秒たてば押せる', async () => {
    // 見張りの時計と、キーの出来事の時刻を、手で進める。
    let clock = 10_000
    installRepeatPress(() => {})
    setWorldForTest({ now: () => clock })
    const x = await editing()
    const h = x.hold(PUT)
    const enter = (el: Element) => {
      const at = (e: Event) => Object.defineProperty(e, 'timeStamp', { value: clock })
      const passed = fireEvent(el, at(createEvent.keyDown(el, { key: 'Enter' })))
      fireEvent(el, at(createEvent.keyUp(el, { key: 'Enter' })))
      return passed
    }
    act(() => editBox()?.focus())
    enter(editBox() as Element)
    await until(() => expect(h.hit).toBe(true))
    // 見張りは、1 回目の終わりをあとで覚える。時計を進める前に、それを済ませる（済ませないと、数え直さなくても通ってしまう）。
    await later(10)
    clock += 2_000
    await release(() => h.go())
    expect(editBox()).toBeNull()
    const next = document.activeElement as Element
    expect(next).toHaveAccessibleName('編集')
    clock += 400
    expect(enter(next)).toBe(false)
    clock += 200
    expect(enter(next)).toBe(true)
  })
})

describe('⑪別の「編集」を押した知らせ', () => {
  const busy = async () => {
    const x = await editing()
    await click(button(mainRowWith('本文4'), '編集'))
    return x
  }
  it('[出る] ボタンの列の下（押した結果）', async () => {
    await busy()
    expect(box().querySelector('.msg-edit-buttons ~ .info-box')?.textContent).toMatch(/編集中の文があります/)
  })
  it('[保存] 効いて、知らせは消える', async () => {
    const x = await busy()
    await failed(x)
    expect(box().querySelector('.msg-edit-buttons ~ .info-box')).toBeNull()
  })
})

describe('⑪@channel の確かめ', () => {
  const CHANNEL = /人全員に通知します。送りますか？/
  const sendBtn = () => within(box()).getByRole('button', { name: '送る' })
  it('[ぶつかりと重なる] 置き換えの窓 → @channel の確かめ の順に、両方通す（Q-1071）', async () => {
    const x = await editing({ channel: true })
    await conflicted(x)
    await type(editBox() as HTMLElement, '@channel 直した')
    await save()
    expect(dialog()).not.toBeNull()
    expect(screen.queryByText(CHANNEL)).toBeNull()
    await later(600)
    await click(act_())
    expect(dialog()).toBeNull()
    expect(screen.queryByText(CHANNEL)).not.toBeNull()
    expect(puts(x)).toBe(1)
    await later(600)
    await click(sendBtn())
    await later(300)
    expect(puts(x)).toBe(2)
    expect(editBox()).toBeNull()
  })
  it('[やめる] 欄へ。次の「保存」は、また置き換えの窓から', async () => {
    const x = await editing({ channel: true })
    await conflicted(x)
    await type(editBox() as HTMLElement, '@channel 直した')
    await save()
    await later(600)
    await click(act_())
    await click(within(box()).getByRole('button', { name: 'やめる' }))
    expect(editBox()).toHaveFocus()
    await save()
    expect(dialog()).not.toBeNull()
    expect(puts(x)).toBe(1)
  })
  it('[失敗] 欄と枠に出る', async () => {
    const x = await editing({ channel: true, text: '@channel 直した' })
    await save()
    expect(screen.queryByText(CHANNEL)).not.toBeNull()
    await later(600)
    x.failOnce(PUT)
    await click(sendBtn())
    await later(100)
    expect(reason()).toMatch(/保存できませんでした/)
    expect(frame()).toMatch(LEAD)
  })
})

describe('⑪返事で中身が増える直前に、ボタンの列を覚える（上を読んでいる時も「保存」を動かさない）', () => {
  it('[失敗] 理由が出る前に呼ぶ', async () => {
    const x = await editing()
    const h = await saving(x)
    held.calls.splice(0)
    await release(() => h.go(down))
    expect(reason()).not.toBeNull()
    expect(held.calls[0]).toMatchObject({ bar: true })
    expect(held.calls[0].text).not.toContain(reason() as string)
  })
  it('[ぶつかり] 案内が出る前に呼ぶ', async () => {
    const x = await editing()
    x.w.editExt(5, NOW)
    const h = await saving(x)
    held.calls.splice(0)
    await release(() => h.go())
    expect(screen.queryByText(CONFLICT)).not.toBeNull()
    expect(held.calls[0]).toMatchObject({ bar: true })
    expect(held.calls[0].text).not.toMatch(CONFLICT)
  })
  it('[移って戻ってから失敗] 作り直された列でも、理由が出る前に呼ぶ', async () => {
    const x = await editing()
    const h = await saving(x)
    await go(8)
    await go(7)
    await later(300)
    held.calls.splice(0)
    await release(() => h.go(down))
    expect(reason()).not.toBeNull()
    expect(held.calls[0]).toMatchObject({ bar: true })
    expect(held.calls[0].text).not.toContain(reason() as string)
  })
  it('[添付が失敗] 見本に理由が出る前に呼ぶ', async () => {
    await editing()
    await answerPicker(await openPicker(editRow()), NAME)
    await until(() => expect(xhr(0)).toBeTruthy())
    held.calls.splice(0)
    await failUpload(0)
    expect(held.calls[0]).toMatchObject({ bar: true })
    expect(held.calls[0].text).not.toContain('もう一度')
  })
})
