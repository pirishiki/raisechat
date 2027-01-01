// L-11 の段 5「相手がいない DM の枠・参加の手がかり」（決まり R6・R7）のテストの手伝い。leftover.dmbox・leftover.joinhint の 2 つが使う。
// 手がかりの文は、一覧（list-1-1.md の段 2 の 2 回目）にある文。途中の知らせの文は、一覧の b4（「ファイルは添付していません。」）。
import { reasonRowOf } from './attachWorld.tsx'
import { screen, within } from '@testing-library/react'
import { expect } from 'vitest'
import { FakeXHR } from './attachWorld.tsx'
import { until } from './heldClock.ts'
import { json } from './helpers.tsx'
import { push } from './editWorld.tsx'
import { general, go, later, secret, start, type X } from './goneWorld.ts'
import { answerPicker, channelsNotice, composer, openPicker, world } from './leftoverWorld.tsx'

export const JOIN_HINT = '書きかけは、参加すると元の欄に戻ります。'
export const DM_HINT = '書きかけは、この人がワークスペースに戻ると入力欄に戻ります。'
export const GONE = 'この人はワークスペースにいません'
export const interruptedText = (names: string) => `アップロードの途中だったファイルがあります：${names}。ファイルは添付していません。`

// 断りの文は server/internal/httpapi と同じ（channel.go・dm.go）。
export const NOT_JOINED = { code: 'not_joined', message: 'このチャンネルに入っていません' }
export const PARTNER = { code: 'dm_partner_gone', message: 'この人はワークスペースにいません。送れませんでした。' }

export const PUB_OUT = [general, { ...secret, is_private: false, joined: false }]
export const PUB_IN = [general, { ...secret, is_private: false, joined: true }]
export const JOIN_PATH = 'POST /api/workspaces/3/conversations/7/join'

// ---- 画面に出ているもの ----

// 本流・スレッドの「参加する」の枠（スレッドの列にも 1 つ出る）。scope を渡すと、その列の中だけを見る。
export const joinBox = (scope: ParentNode = document) => scope.querySelector<HTMLElement>('.join-box:not(.dm-gone)')
export const goneBox = (scope: ParentNode = document) => scope.querySelector<HTMLElement>('.dm-gone')
export const theGoneBox = (scope: ParentNode = document) => {
  const box = goneBox(scope)
  expect(box, '相手がいない DM の枠がない').not.toBeNull()
  return box as HTMLElement
}
export const hintShown = (hint: string, scope: ParentNode = document) =>
  (scope === document ? [...document.querySelectorAll<HTMLElement>('.join-box')] : [...scope.querySelectorAll<HTMLElement>('.join-box')]).some((b) =>
    (b.textContent ?? '').includes(hint),
  )
export const remove = (scope: HTMLElement, name: string) => within(scope).queryByRole('button', { name: `${name} を外す` })
export const retry = (scope: HTMLElement, name: string) => within(scope).queryByRole('button', { name: `${name} をもう一度アップロード` })
export const rowText = (scope: HTMLElement, name: string) => {
  expect(remove(scope, name), `${name} の見本がない`).toBeTruthy()
  return reasonRowOf(name, scope)?.textContent ?? ''
}
export const goneText = () => screen.getByText(GONE)

// ---- アップロード ----

// 📎で 1 つ選び、そのアップロードを返す。
export async function pick(scope: HTMLElement, name: string): Promise<FakeXHR> {
  const n = FakeXHR.instances.length
  await answerPicker(await openPicker(scope), name)
  await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
  return FakeXHR.instances[n] as FakeXHR
}
// 開いておいた窓の答え。アップロードが始まるまで待つ。
export async function answerAndUpload(input: HTMLInputElement, name: string): Promise<FakeXHR> {
  const n = FakeXHR.instances.length
  await answerPicker(input, name)
  await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
  return FakeXHR.instances[n] as FakeXHR
}

// ---- 状態まで進む ----

// 参加していない公開（S3）。before は、入っている間（欄がある間）に呼ぶ。本流の欄には、before で置いた物だけがある。
export async function unjoined(before: (x: X) => unknown = () => {}, opts: Parameters<typeof world>[0] = {}): Promise<X> {
  const x = world(opts)
  x.w.on(JOIN_PATH, () => {
    x.w.channels = PUB_IN
    return new Response(null, { status: 204 })
  })
  await start()
  await before(x)
  await leavePublic(x)
  return x
}
export async function leavePublic(x: X) {
  x.w.channels = PUB_OUT
  await channelsNotice()
  await until(() => expect(joinBox()).not.toBeNull())
}
export async function joinedElsewhere(x: X) {
  x.w.channels = PUB_IN
  await channelsNotice()
  await until(() => expect(composer()).toBeTruthy())
}
export const failJoin = (x: X) => x.w.on(JOIN_PATH, () => json(500, { code: 'internal', message: 'x' }))

export type Dm = { partnerActive: boolean }
export const partnerSays = async (dm: Dm, active: boolean) => {
  dm.partnerActive = active
  push({ type: 'members', workspace_id: 3 })
  await later(600)
}
export async function partnerLeaves(dm: Dm) {
  await partnerSays(dm, false)
  // スレッドの列を開いていると、枠は 2 つになる。
  await until(() => expect(screen.queryAllByText(GONE).length).toBeGreaterThan(0))
}
// 相手がいない DM（S4）。before は、相手がいる間に呼ぶ。
export async function goneDm(before: (x: X) => unknown = () => {}, opts: Parameters<typeof world>[0] = {}): Promise<{ x: X; dm: Dm }> {
  const dm: Dm = { partnerActive: true }
  const x = world({ ...opts, dm })
  await start()
  await before(x)
  await partnerLeaves(dm)
  return { x, dm }
}
// ほかの会話へ移って戻る。
export async function awayAndBack() {
  await go(8)
  await later(300)
  await go(7)
  await later(600)
}
