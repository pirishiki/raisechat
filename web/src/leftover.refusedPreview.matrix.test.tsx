// 返事で断られたファイルの見本を残す（Q-1109）。見本は赤い枠で同じ場所に残り、「×」は見本だけ。行は名前と理由だけ。
// 選んだ瞬間に断られた物と、読み込み直したあとの物は、絵がないので、行に「×」（R1b・Q-1088）。一覧は stage22 の表 1。
import { act, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { file } from './test/attachWorld.tsx'
import { flush, until } from './test/heldClock.ts'
import {
  EDIT,
  NAME,
  POST,
  button,
  click,
  go,
  later,
  start,
  type,
} from './test/goneWorld.ts'
import {
  addRefused,
  answerFiles,
  answerPicker,
  composer,
  countLogout,
  editBox,
  editItems,
  editRow,
  enter,
  failUpload,
  finishUpload,
  installLeftoverHooks,
  items,
  loginScreen,
  mainBox,
  openPicker,
  reload,
  startEditing,
  tellLogout,
  world,
  xhr,
} from './test/leftoverWorld.tsx'

installLeftoverHooks()

const C7 = '/api/workspaces/3/conversations/7/messages'
const TEXT = '断られても送る文'
const refuse = async (i: number, code = 'attachment_too_large', status = 413) => {
  xhr(i).respond(status, { code, message: 'サーバーの文' })
  await flush(8)
}
const pick = async (scope: HTMLElement, ...names: string[]) => {
  await answerPicker(await openPicker(scope), ...names)
  await until(() => expect(xhr(Math.min(names.length, 3) - 1)).toBeTruthy())
}
const previews = (scope: HTMLElement) => [...scope.querySelectorAll<HTMLElement>('.attach-preview')]
const nameOf = (li: HTMLElement) => li.querySelector('.attach-remove')?.getAttribute('aria-label')?.replace(/ を外す$/, '')
const red = (scope: HTMLElement) => previews(scope).map((li) => li.classList.contains('attach-preview-refused'))
const rows = (scope: HTMLElement) => [...scope.querySelectorAll<HTMLElement>('.attach-reason')]
const removes = (name: string) => screen.queryAllByRole('button', { name: `${name} を外す` })

// 見本があり、行は名前と理由だけ。
function expectKept(scope: HTMLElement, name: string) {
  expect(removes(name), `${name} の「×」は 1 つだけ`).toHaveLength(1)
  expect(removes(name)[0].closest('.attach-preview'), '「×」は見本にある').not.toBeNull()
  const row = rows(scope).find((r) => r.textContent?.includes(name))
  expect(row, '理由の行').toBeTruthy()
  expect(row?.querySelectorAll('button')).toHaveLength(0)
}
// 見本はなく、行に「×」。
function expectRowOnly(scope: HTMLElement, name: string) {
  expect(removes(name)).toHaveLength(1)
  expect(removes(name)[0].closest('.attach-reason'), '「×」は行にある').not.toBeNull()
  expect(previews(scope).map(nameOf)).not.toContain(name)
}

const FIELDS = [
  ['入力欄', composer, () => items()],
  ['編集の欄', editRow, () => editItems(5)],
] as const

describe.each(FIELDS)('返事で断られた見本：%s', (place, scope, list) => {
  const open = async () => {
    const x = world()
    await start()
    if (place === '編集の欄') await startEditing()
    return x
  }
  it.each([
    ['大きさ', 413, 'attachment_too_large'],
    ['種類', 415, 'attachment_unsupported'],
    ['縦横', 400, 'attachment_too_many_pixels'],
    ['30 個', 409, 'too_many_unsent_attachments'],
  ])('断られた（%s）：見本は赤い枠で同じ場所に残り、行は名前と理由だけ', async (_n, status, code) => {
    await open()
    await pick(scope(), 'a.png', 'b.png', 'c.png')
    const before = previews(scope())
    const pic = before[1].querySelector('img')?.getAttribute('src')
    const free = vi.spyOn(URL, 'revokeObjectURL')
    await refuse(1, code, status)
    expect(previews(scope())).toEqual(before)
    expect(red(scope())).toEqual([false, true, false])
    expect(before[1].querySelector('img')?.getAttribute('src')).toBe(pic)
    expect(pic).toBeTruthy()
    expect(free, '出している絵を放さない').not.toHaveBeenCalled()
    expectKept(scope(), 'b.png')
  })
  it('続けて断られる：新しい行が一番上。見本の並びは変わらない', async () => {
    await open()
    await pick(scope(), 'a.png', 'b.png', 'c.png')
    const before = previews(scope())
    await refuse(2)
    await refuse(0)
    await failUpload(1)
    expect(previews(scope())).toEqual(before)
    expect(rows(scope()).map((r) => r.textContent?.match(/[abc]\.png/)?.[0])).toEqual(['b.png', 'a.png', 'c.png'])
  })
  it('動画：動画の印と名前の見本が残る', async () => {
    await open()
    await answerFiles(await openPicker(scope()), [file('v.mp4', 'video/mp4')])
    await later(20_000)
    await until(() => expect(xhr(0)).toBeTruthy())
    await refuse(0)
    expect(previews(scope())[0].textContent).toContain('🎬')
    expectKept(scope(), 'v.mp4')
  })
  it('「×」：見本と行が一緒に消え、フォーカスは次の「×」へ。手元の絵を放す', async () => {
    await open()
    await pick(scope(), 'a.png', 'b.png', 'c.png')
    await refuse(1)
    const src = previews(scope())[1].querySelector('img')?.getAttribute('src')
    expect(src).toBeTruthy()
    const free = vi.spyOn(URL, 'revokeObjectURL')
    await click(removes('b.png')[0])
    expect(previews(scope()).map(nameOf)).toEqual(['a.png', 'c.png'])
    expect(rows(scope())).toEqual([])
    expect(removes('c.png')[0]).toHaveFocus()
    expect(free.mock.calls.map(([u]) => u)).toEqual([src])
  })
  it('進み具合の「×」にフォーカスがある時に断られても、フォーカスは外れない（L-253）', async () => {
    await open()
    await pick(scope(), 'a.png')
    const x = removes('a.png')[0]
    act(() => x.focus())
    await refuse(0)
    expect(x.isConnected).toBe(true)
    expect(x).toHaveFocus()
  })
  it('読み上げは、行の 1 回だけ', async () => {
    await open()
    await pick(scope(), 'a.png', 'b.png')
    await refuse(0)
    expect(within(scope()).getAllByRole('alert').map((e) => e.textContent)).toEqual([expect.stringContaining('a.png')])
  })
  it('会話を移って戻っても、見本と行が残る', async () => {
    await open()
    await pick(scope(), 'a.png')
    await refuse(0)
    await go(8)
    await go(7)
    await until(() => expect(removes('a.png')).toHaveLength(1))
    expectKept(scope(), 'a.png')
  })
  it('読み込み直すと、名前・理由・「×」の行だけになる', async () => {
    await open()
    await pick(scope(), 'a.png')
    await refuse(0)
    await reload()
    await until(() => expect(removes('a.png')).toHaveLength(1))
    expectRowOnly(scope(), 'a.png')
    expect(list()).toEqual(['a.png:refused'])
  })
  it('選んだ瞬間に断られた物は、今までどおり行に「×」', async () => {
    await open()
    await pick(scope(), 'a.png')
    await refuse(0)
    await addRefused(scope())
    expectRowOnly(scope(), 'big.png')
    expectKept(scope(), 'a.png')
  })
  it('10 個に数えない：10 個と断られた見本 1 つが並び、11 個目は断る', async () => {
    await open()
    await pick(scope(), 'z.png')
    await refuse(0)
    await answerFiles(await openPicker(scope()), Array.from({ length: 11 }, (_, i) => file(`f${i}.png`, 'image/png')))
    expect(previews(scope())).toHaveLength(11)
    expectRowOnly(scope(), 'f10.png')
  })
})

describe('送る・保存する', () => {
  const ids = (x: ReturnType<typeof world>) => x.w.calls.filter((c) => c.method === 'POST' && c.path === C7).map((c) => (c.body as { attachment_ids?: number[] }).attachment_ids ?? [])
  it('送信：断られた物は入らず、見本と行が消える。絵も放す', async () => {
    const x = world()
    await start()
    await type(mainBox() as HTMLElement, TEXT)
    await pick(composer(), 'a.png', NAME)
    await refuse(0)
    expect(button(composer(), '送信')).toBeDisabled()
    await finishUpload(1)
    expect(button(composer(), '送信')).toBeEnabled()
    const src = previews(composer())[0].querySelector('img')?.getAttribute('src')
    const free = vi.spyOn(URL, 'revokeObjectURL')
    await click(button(composer(), '送信'))
    await later(600)
    expect(ids(x).at(-1)).toHaveLength(1)
    expect(previews(composer())).toEqual([])
    expect(rows(composer())).toEqual([])
    expect(free.mock.calls.map(([u]) => u)).toContain(src)
  })
  it('断られた見本だけで、文が空：送れない', async () => {
    const x = world()
    await start()
    await pick(composer(), 'a.png')
    await refuse(0)
    expect(button(composer(), '送信')).toBeDisabled()
    expect(x.count(POST)).toBe(0)
  })
  it('保存：断られた物は入らず、欄が閉じる。もう一度編集しても出ない', async () => {
    const x = world()
    await start()
    await startEditing()
    await pick(editRow(), 'a.png')
    await refuse(0)
    expect(button(editRow(), '保存').getAttribute('aria-disabled')).toBeNull()
    await click(button(editRow(), '保存'))
    await later(600)
    expect(editBox()).toBeNull()
    const saved = x.w.calls.filter((c) => /\/messages\/5\/edit$/.test(c.path)).at(-1)?.body as { body: string; attachment_ids?: number[] }
    expect(saved.body).toBe(EDIT)
    expect(saved.attachment_ids ?? []).toEqual([])
    expect(editItems(5)).toEqual([])
  })
  it('キャンセル：見本も行も捨てる', async () => {
    world()
    await start()
    await startEditing()
    await pick(editRow(), 'a.png')
    await refuse(0)
    await click(button(editRow(), 'キャンセル'))
    expect(editItems(5)).toEqual([])
    await startEditing()
    expect(removes('a.png')).toEqual([])
  })
})

describe('消える・別の枠', () => {
  it('ほかのタブでログアウト：見本も名前も消え、絵を放す', async () => {
    const x = world()
    await start()
    await pick(composer(), 'a.png')
    await refuse(0)
    const src = previews(composer())[0].querySelector('img')?.getAttribute('src')
    const free = vi.spyOn(URL, 'revokeObjectURL')
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    expect(items()).toEqual([])
    expect(free.mock.calls.map(([u]) => u)).toContain(src)
  })
  it('相手がいない DM の枠：見本に「×」、行は理由だけ。「×」で両方消える', async () => {
    await enter(4, { done: false })
    await refuse(0)
    const frame = document.querySelector('.dm-gone') as HTMLElement
    expect(frame).not.toBeNull()
    expectKept(frame, NAME)
    await click(removes(NAME)[0])
    expect(removes(NAME)).toEqual([])
    expect(rows(document.body)).toEqual([])
  })
})
