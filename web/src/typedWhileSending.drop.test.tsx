import { createEvent, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installDropGuard } from './lib/dropGuard.ts'
import { previewNames } from './test/attachWorld.tsx'
import { NAME, POST, attach, button, click, installGoneHooks, later, login, mainDraft, offline, openThread, release, setup, start, threadBox, type, type X } from './test/goneWorld.ts'
import { flush, until } from './test/heldClock.ts'
import { NEXT, answers, field, queryField, rereadList, sending, sent, setJoined, thin } from './test/thinWorld.ts'
import { mainRowWith, threadColumn } from './test/threadWorld.tsx'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）のうち、画面に落とした物（K10・Q-864）。
// 見張りだけの決まりは lib/dropGuard.test.ts。ここでは、本物の画面の部品と合わせて見る。
// ブラウザーが画面から離れるのは、dragover と drop のどちらも止められなかった時。

installGoneHooks()
let uninstall = () => {}
beforeEach(() => {
  uninstall = installDropGuard()
})
afterEach(() => uninstall())

const file = () => new File(['12345678'], NAME, { type: 'image/png' })
async function drop(node: Element, types = ['Files']) {
  const data = () => ({ types, files: types.includes('Files') ? [file()] : [], dropEffect: 'copy' })
  const over = data()
  const stopped = !fireEvent(node, createEvent.dragOver(node, { dataTransfer: over })) && !fireEvent(node, createEvent.drop(node, { dataTransfer: data() }))
  await flush(6)
  return { stopped, mark: over.dropEffect }
}
const nowhere = { stopped: true, mark: 'none' }
const taken = { stopped: true, mark: 'copy' }
const q = (sel: string) => {
  const el = document.querySelector(sel)
  if (el === null) throw new Error(`ない：${sel}`)
  return el
}

const states: [string, (x: X) => Promise<unknown>][] = [
  ['薄いメッセージがない：/E5/O0 /E18/O0', async () => {}],
  ['送っている：/E5/O1a /E18/O1a', (x) => sending(x)],
  ['届かずに止まった：/E5/O2 /E18/O2', (x) => sent(x, offline)],
  ['後で送れる：/E5/O4 /E18/O4', (x) => sent(x, answers.notFound)],
  ['直さないと送れない：/E5/O5 /E18/O5', (x) => sent(x, answers.tooLong)],
]

describe.each(states)('%s', (_name, make) => {
  it('送信の欄に落とすと、見本に足される', async () => {
    const x = setup()
    await start()
    await make(x)
    expect(await drop(field())).toEqual(taken)
    expect(previewNames(q('.composer') as HTMLElement)).toEqual([NAME])
  })

  it('一覧・左の一覧・見出し・何もない所に落としても、離れない。欄の文と薄いメッセージは残る', async () => {
    const x = setup()
    await start()
    await make(x)
    await type(field(), NEXT)
    const before = thin()?.textContent
    for (const node of [q('.ws-messages'), mainRowWith('本文3'), screen.getAllByRole('navigation')[0] as Element, q('h1, h2'), document.body, ...(thin() === null ? [] : [thin() as Element])]) {
      expect(await drop(node)).toEqual(nowhere)
      expect(await drop(node, ['text/uri-list', 'text/plain'])).toEqual(nowhere)
    }
    expect(previewNames(document.body)).toEqual([])
    expect(field().value).toBe(NEXT)
    expect(mainDraft().body).toBe(NEXT)
    expect(thin()?.textContent).toBe(before)
  })
})

it('リンクを入力欄に落とすのは止めない（文字として入る） /E4/O1a', async () => {
  const x = setup()
  await start()
  await sending(x)
  expect(await drop(field(), ['text/uri-list', 'text/plain'])).toEqual({ stopped: false, mark: 'copy' })
})

it('スレッド：返信の欄は返事を待つ間も受ける。返信の一覧では離れない /E5/O1a', async () => {
  const x = setup()
  await start()
  await openThread()
  await type(threadBox(), '返信')
  x.hold(POST)
  await click(button(threadColumn(), '送信'))
  expect(await drop(threadColumn().querySelector('.ws-messages') as Element)).toEqual(nowhere)
  expect(await drop(threadBox())).toEqual(taken)
  expect(previewNames(threadColumn())).toEqual([NAME])
})

it('編集の欄は受ける。保存の返事を待つ間は「置けません」 /E18/W4', async () => {
  const x = setup()
  await start()
  await click(button(mainRowWith('本文3'), '編集'))
  const box = () => q('.msg-edit textarea')
  expect(await drop(box())).toEqual(taken)
  await click(button(q('.msg-edit') as HTMLElement, /を外す$/))
  await type(box() as HTMLElement, '直した')
  x.hold(/^(POST|PATCH|PUT) \/api\/workspaces\/3\/conversations\/7\/messages\/3/)
  await click(button(q('.msg-edit') as HTMLElement, '保存'))
  expect(await drop(box())).toEqual(nowhere)
})

it('「参加する」の画面：足さない。離れない /E5/P4 /E18/P4', async () => {
  const x = setup()
  setJoined(x, true)
  await start()
  setJoined(x, false)
  await rereadList()
  expect(queryField()).toBeNull()
  expect(await drop(screen.getByRole('button', { name: '参加する' }))).toEqual(nowhere)
  expect(await drop(q('.ws-messages'))).toEqual(nowhere)
  expect(previewNames(document.body)).toEqual([])
})

it('相手がいない画面：読むだけの書きかけの欄でも、離れない /E18/P5', async () => {
  const dm = { partnerActive: true }
  const x = setup(undefined, dm)
  await start()
  await type(field(), NEXT)
  dm.partnerActive = false
  await rereadList()
  expect(x.w).toBeTruthy()
  const box = [...document.querySelectorAll('textarea')].find((t) => t.readOnly) as Element
  expect(await drop(box)).toEqual(nowhere)
  expect(await drop(box, ['text/uri-list'])).toEqual(nowhere)
})

it('ログインの画面でも離れない。入り直すと、送れなかった文は残っている /E18/P10 /E5/P10', async () => {
  const x = setup()
  await start()
  const h = await sending(x)
  x.w.me = null
  await release(() => h.go())
  await until(() => expect(screen.queryByLabelText('ユーザー ID')).not.toBeNull())
  expect(await drop(document.body)).toEqual(nowhere)
  expect(await drop(screen.getByLabelText('ユーザー ID'))).toEqual(nowhere)
  await login()
  await later(100)
  expect(thin()).not.toBeNull()
})

it('アップロードの途中に外へ落としても、続きが進む /E18/F6', async () => {
  setup()
  await start()
  await attach(false, document.body)
  expect(await drop(q('.ws-messages'))).toEqual(nowhere)
  expect(previewNames(document.body)).toEqual([NAME])
})
