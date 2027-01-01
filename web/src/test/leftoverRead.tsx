// L-11 の段 4「読むだけの部品を 1 つに」（決まり R1・R2・R3）のテストの手伝い。leftover.readonly・leftover.gone の 2 つが使う。
// テストが置いた形（一覧に文がないもの）：読むだけの部品は、名前を「添付していたファイル：a、b」（.leftover-files）、
// 断りの理由を 1 つにつき 1 行（.leftover-reason。名前の入らない文は「名前：文」）で出す。今の components/LeftoverFiles.tsx の形。
import { act, cleanup, screen, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { msgTooLarge, resetAttachmentUploadsForTest } from '../lib/attachmentUploads.ts'
import { setSpreadForTest } from '../lib/spreadReader.ts'
import { resetOutboxInFlight } from '../messages/outbox.ts'
import { FakeXHR, att } from './attachWorld.tsx'
import { connect } from './editWorld.tsx'
import { flush, holdClock, until } from './heldClock.ts'
import { currentLocation, json, renderApp, returnToTab } from './helpers.tsx'
import { NAME, attach, click, later, type X } from './goneWorld.ts'
import {
  OTHER_WS,
  answerPicker,
  editRow,
  enter,
  goTo,
  openPicker,
  removeButtons,
  retryButtons,
  type Entered,
  type StateId,
} from './leftoverWorld.tsx'
import { threadColumn, tmk } from './threadWorld.tsx'

// ---- 読むだけの部品に出ている物 ----

// 名前の並び（同じ中身が 2 か所に出ていれば、2 回数える。I8）。
export const listedNames = () =>
  [...document.querySelectorAll('.leftover-files')].flatMap((p) => (p.textContent ?? '').replace('添付していたファイル：', '').split('、')).sort()
export const reasonLines = () => [...document.querySelectorAll('.leftover-reason')].map((p) => p.textContent ?? '').sort()

// 欄のない画面の出方：名前と理由がちょうどこれだけで、どの行にも「もう一度」「×」がない（R3）。
export function expectRead(names: string[], reasons: string[] = []) {
  expect({ names: listedNames(), reasons: reasonLines() }).toEqual({ names: [...names].sort(), reasons: [...reasons].sort() })
  expect(retryButtons()).toEqual([])
  expect(removeButtons()).toEqual([])
}

// 読むだけの欄（選んでコピーする文）の中身。
export const readTexts = () => [...document.querySelectorAll<HTMLTextAreaElement>('.leftover textarea')].map((t) => t.value)

// ---- 断り ----

export const tooLargeLine = (name = NAME) => msgTooLarge(name)
export const lastXhr = () => FakeXHR.instances.at(-1) as FakeXHR

export async function respond(status: number, body: unknown, up: FakeXHR = lastXhr()) {
  up.respond(status, body as never)
  await flush(8)
  await later(600)
}
// いちばん新しいアップロードを、大きさの断り（断られた行。理由の文は画面が作る）で返す。
export const refuseTooLarge = (up: FakeXHR = lastXhr()) => respond(400, { code: 'attachment_too_large', message: 'x' }, up)
export const NOT_JOINED = { code: 'not_joined', message: 'このチャンネルに入っていません' }
export const DELETED = { code: 'channel_deleted', message: 'このチャンネルは削除されました' }
export const NOT_FOUND = { code: 'not_found', message: '見つかりません' }
export const PARTNER = { code: 'dm_partner_gone', message: 'この人はワークスペースにいません。送れませんでした。' }
export const finishLast = async (name = NAME) => respond(201, { attachment: att(500, name, { size_bytes: 8 }) })

// 📎で 1 つ選び、そのアップロードを返す。
export async function pickFile(scope: HTMLElement, name = NAME): Promise<FakeXHR> {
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

// その状態の「中身を置く欄」。
const scopeOf = (s: StateId) => (s === 7 ? threadColumn() : editRow())

// 状態 s まで進む。中身の添付は、アップロードの途中のまま置き、欄がまだ出ている間に then を呼ぶ。
export async function enterWith(s: StateId, then: (x: X) => Promise<unknown> | unknown = () => {}, opts: Parameters<typeof enter>[1] = {}): Promise<Entered> {
  let world: X | null = null
  return enter(s, {
    done: false,
    ...opts,
    onWorld: (x) => {
      world = x
      opts.onWorld?.(x)
    },
    before: async () => {
      // S7・S8・S10 の enter は添付を置かないので、ここで置く。
      if (s === 7 || s === 8 || s === 10) {
        await attach(false, scopeOf(s))
      }
      await then(world as unknown as X)
    },
  })
}
// 断られた行（大きさ）を置いて、状態 s まで進む。
export const enterRefused = (s: StateId, opts: Parameters<typeof enter>[1] = {}) => enterWith(s, () => refuseTooLarge(), opts)

// ---- 起こすこと ----

// 退出の画面。
export async function kickHere(x: X) {
  x.kick()
  act(() => void window.dispatchEvent(new Event('online')))
  await returnToTab()
  await later(600)
  await until(() => expect(screen.getByRole('heading', { name: '「開発チーム」から退出になりました' })).toBeTruthy())
}
// ほかのワークスペースを開いている間に外される（先に otherWorkspace(x) を呼んでおく）。
export async function kickAway(x: X) {
  await goTo('/w/4')
  x.w.on('GET /api/workspaces', () => json(200, { workspaces: [OTHER_WS] }))
  x.w.on('GET /api/workspaces/3', () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' }))
  await act(async () => void (await returnToTab()))
  await later(600)
  await until(() => expect(screen.getByText(/には、もう入っていないため、書きかけの文を送れません/)).toBeTruthy())
}
// 招待されて入り直す（S14 で足した差し替えも戻す）。
export async function invited(x: X) {
  x.s.access = 'in'
  delete x.w.overrides['GET /api/workspaces']
  delete x.w.overrides['GET /api/workspaces/3']
  await act(async () => void (await returnToTab()))
  await later(600)
}
export async function backToTab() {
  await act(async () => void (await returnToTab()))
  await later(600)
}
export const noticeBox = (text: string) => screen.getByText(text).closest('.channel-notice') as HTMLElement
export const closeNotice = async (box: HTMLElement) => {
  await click(within(box).getByRole('button', { name: '閉じる' }))
  await later(300)
}

// 今の場所で読み込み直す（メッセージの行がない画面でも使える。leftoverWorld の reload は本流の行を待つ）。
export async function reloadHere() {
  const path = currentLocation()
  cleanup()
  resetOutboxInFlight()
  resetAttachmentUploadsForTest()
  FakeXHR.instances = []
  vi.useRealTimers()
  setSpreadForTest(() => 0)
  renderApp(path)
  await connect()
  await act(async () => void (await new Promise((r) => setTimeout(r, 60))))
  holdClock()
  setSpreadForTest(() => 90)
  await later(900)
}

// 送った返事（成功）。
export const sentReply = (body: string, attachments: unknown[]) => () =>
  json(201, { message: { ...tmk(6, { body }), reply_count: 0, last_reply_at: null, attachments } })
