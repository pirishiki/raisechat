// L-11 の段 8「窓の答え」（決まり R16・R22・R14）のテストの手伝い。leftover.picker・leftover.told・leftover.expired の 3 つが使う。
//
// 「添付していません」の知らせは、置く部品と文の全体が一覧で決まっていない。テストが見るのは次の 3 つだけ：
//   - 共通の枠（名前「離れたあとの知らせ」）の中に、ファイル名と「添付していません」を持つ 1 件があり、「閉じる」が付く
//   - 覚えは sessionStorage の raisechat:attach-told:人の番号:通し番号（R22）。1 件に鍵 1 つで、中身にファイル名がある
//   - ログインの画面の知らせは、R14 の文そのまま
import { act, fireEvent, screen, within } from '@testing-library/react'
import { expect } from 'vitest'
import { editSlot } from '../lib/attachmentUploads.ts'
import { FakeXHR } from './attachWorld.tsx'
import { until } from './heldClock.ts'
import { button, click, go, later, lineBack, release, start, type X } from './goneWorld.ts'
import { answerPicker, editBox, editRow, items, loginScreen, openPicker, startEditing, world } from './leftoverWorld.tsx'
import { mainRowWith } from './threadWorld.tsx'

export const EXPIRED = 'ログインが切れたため、選んだファイルは添付していません。'
const NOT_ATTACHED = '添付していません'
const FRAME = '[aria-label="離れたあとの知らせ"]'

export const frameEl = () => document.querySelector<HTMLElement>(FRAME)
// 枠の中の「添付していません」の知らせ（1 件ずつの部品。並びの順）。
export function toldRows(): HTMLElement[] {
  const frame = frameEl()
  if (frame === null) {
    return []
  }
  const rows = within(frame)
    .queryAllByRole('button', { name: '閉じる' })
    .flatMap((b) => {
      let el = b.parentElement
      while (el !== null && el !== frame && !(el.textContent ?? '').includes(NOT_ATTACHED)) {
        el = el.parentElement
      }
      // 枠まで上がった時は、その「閉じる」は別の知らせの物。ただし 1 件だけで枠に直に並べた形は数える。
      if (el === null) {
        return []
      }
      if (el === frame) {
        return frame.querySelectorAll('button').length === 1 && (frame.textContent ?? '').includes(NOT_ATTACHED) ? [frame] : []
      }
      return [el]
    })
  return [...new Set(rows)]
}
// 知らせがちょうどこの件数で、それぞれに、その回の名前が全部ある。
export function expectTold(...want: string[][]) {
  const rows = toldRows().map((r) => r.textContent ?? '')
  expect(rows).toHaveLength(want.length)
  want.forEach((names, i) => {
    expect(rows[i]).toContain(NOT_ATTACHED)
    for (const name of names) {
      expect(rows[i]).toContain(name)
    }
  })
}
export const closeTold = (i = 0) => click(within(toldRows()[i] as HTMLElement).getByRole('button', { name: '閉じる' }))
export const toldKeys = (user = 1) => Object.keys(sessionStorage).filter((k) => k.startsWith(`raisechat:attach-told:${user}:`))
export const toldStored = (user = 1) => toldKeys(user).map((k) => sessionStorage.getItem(k) ?? '').join('\n')

// ログインの画面の知らせが出ている数。
export const expiredCount = () => (document.body.textContent ?? '').split(EXPIRED).length - 1

// ---- 窓の答え ----

export async function pick(input: HTMLInputElement, ...names: string[]) {
  await answerPicker(input, ...names)
  await later(600)
}

// ---- 編集の欄（メッセージ 5） ----

export const EDIT_SLOT = editSlot(7, 5)
export const edited = () => items(EDIT_SLOT).map((s) => s.split(':')[0])

export async function editWindow() {
  const x = world()
  await start()
  await startEditing()
  const input = await openPicker(editRow())
  return { x, input }
}
export const reopenWindow = () => openPicker(editRow())
export async function cancelEdit() {
  await click(button(editRow(), 'キャンセル'))
  await later(300)
}
// text は、その行に今出ている本文（保存したあとは、直した文）。
export async function editAgain(text = '本文5') {
  await click(button(mainRowWith(text), '編集'))
  await until(() => expect(editBox()).not.toBeNull())
}
export const holdSave = (x: X) => x.hold(/^POST .*\/messages\/5\/edit$/)
export const pressSave = () => click(button(editRow(), '保存'))
export async function answerSave(h: ReturnType<typeof holdSave>, answer?: Parameters<ReturnType<typeof holdSave>['go']>[0]) {
  await until(() => expect(h.hit).toBe(true))
  await release(() => h.go(answer))
  await later(600)
}
export async function saveOk() {
  await pressSave()
  await until(() => expect(editBox()).toBeNull())
  await later(300)
}
export async function moveAway() {
  await go(8)
  await later(300)
}
export async function moveBack() {
  await go(7)
  await later(600)
  await until(() => expect(editBox()).not.toBeNull())
}
// ほかの人がそのメッセージを消して、このタブが知る。
export async function deletedByOther(x: X) {
  x.w.deleteExt(5)
  lineBack()
  await later(600)
}

// 入れずに知らせた：入れ物にない・アップロードを始めていない・知らせが 1 件。
export function expectNotAttached(names: string[], sent = 0) {
  expect(edited()).toEqual([])
  expect(FakeXHR.instances).toHaveLength(sent)
  expectTold(names)
}

// ---- ログアウト ----

export async function logoutHere() {
  await click(screen.getByRole('button', { name: 'ログアウト' }))
  await later(600)
  await until(() => expect(loginScreen()).not.toBeNull())
}
export async function submitLogin(id = 'taro') {
  fireEvent.change(screen.getByLabelText('ユーザー ID'), { target: { value: id } })
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password-1234' } })
  await click(screen.getByRole('button', { name: 'ログイン' }))
  await later(600)
}
// 確かめ直しの 1 回目の GET /api/me を待たせる。返す関数で届く。
export async function holdRecheck(x: X) {
  let n = 0
  let answer: () => void = () => {}
  x.w.on('GET /api/me', () => {
    n += 1
    return n === 1
      ? new Promise<Response>((r) => (answer = () => r(new Response(JSON.stringify({ user: x.w.me }), { status: 200, headers: { 'Content-Type': 'application/json' } }))))
      : undefined
  })
  await act(async () => {})
  act(() => void window.dispatchEvent(new Event('focus')))
  await until(() => expect(n).toBe(1))
  return async () => {
    await release(() => answer())
    await later(600)
  }
}
