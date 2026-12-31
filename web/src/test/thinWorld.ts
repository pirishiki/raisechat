import { cleanup, screen, within } from '@testing-library/react'
import { expect } from 'vitest'
import { resetAttachmentUploadsForTest } from '../lib/attachmentUploads.ts'
import { readMessageDraft, resetMessageDraftMemory } from '../lib/messageDrafts.ts'
import { resetOutboxInFlight } from '../messages/outbox.ts'
import { MAIN, POST, type Answer, type X, click, down, general, later, lineBack, release, start, type } from './goneWorld.ts'
import { until } from './heldClock.ts'
import { json } from './helpers.tsx'
import { THIN_NAME, queryThreadColumn } from './threadWorld.tsx'

// L-204：送っている・送れなかったメッセージがある間の画面のテストで使う手伝い（docs/matrix-typed-while-sending.md）。
// 偽のサーバーは goneWorld.ts。送信の返事だけを、ここの answers から選ぶ（形は server/internal/httpapi の message.go・auth.go・workspace.go）。

export const SENT = '送った文'
export const NEXT = '次の文'

const refuse =
  (status: number, code: string, more: Record<string, unknown> = {}): Answer =>
  () =>
    json(status, { code, message: '断り', ...more })

export const answers = {
  notJoined: refuse(403, 'not_joined'),
  notFound: refuse(404, 'not_found'),
  partnerGone: refuse(409, 'dm_partner_gone'),
  tooLong: refuse(422, 'validation', { fields: { body: 'メッセージは 4,000 文字までにしてください' } }),
  noReason: refuse(422, 'validation', { message: '' }),
  tooLarge: refuse(413, 'bad_request'),
  tooMany: refuse(422, 'too_many_attachments'),
  unavailable: refuse(409, 'attachment_unavailable', { attachment_ids: [500] }),
  mismatch: refuse(409, 'client_key_mismatch'),
  reply: refuse(422, 'parent_is_reply'),
  unreadable: refuse(400, 'bad_request', { message: '送られた内容を読めません' }),
  limited: refuse(429, 'too_many_requests'),
  expired: refuse(401, 'unauthenticated'),
  otherUser: refuse(409, 'user_changed'),
  deleted: refuse(409, 'message_deleted'),
  parentDeleted: refuse(409, 'parent_deleted'),
  down,
} satisfies Record<string, Answer>

// 本流の欄（スレッドの列が開いていても、本流のほう）。
export const queryField = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージ' })
export function field(): HTMLTextAreaElement {
  const el = queryField()
  if (el === null) {
    throw new Error('入力欄がない')
  }
  return el
}
const mainScope = () => queryThreadColumn()
// 本流の薄いメッセージ。
export const thin = () => screen.queryAllByRole('listitem', { name: THIN_NAME }).find((el) => mainScope()?.contains(el) !== true) ?? null
export const thinButtons = () => [...(thin()?.querySelectorAll('.msg-failed button') ?? [])].map((b) => b.textContent)
// 薄いメッセージの下の理由（「送れませんでした」の行は除く）。
export const thinReasons = () => [...(thin()?.querySelectorAll('.msg-failed [role=alert]') ?? [])].map((p) => p.textContent).slice(1)
export const thinButton = (name: string) => within(thin() as HTMLElement).getByRole('button', { name })
export const sendBtn = () => screen.getAllByRole<HTMLButtonElement>('button', { name: '送信' })[0] as HTMLButtonElement
// 入力欄の下に出ている理由。
export const fieldReasons = () => [...document.querySelectorAll('.composer > .field-error')].map((p) => p.textContent)
export const lists = (x: X) => x.count(new RegExp(MAIN.source.replace('$', '')))

// 本流で送って、返事を待たせる。戻り値の go(返事) で返る。
export async function sending(x: X, text = SENT) {
  await type(field(), text)
  const h = x.hold(POST)
  await click(sendBtn())
  await until(() => expect(h.hit).toBe(true))
  expect(thin()).not.toBeNull()
  return h
}
// 送って、すぐ answer で断られた・届かなかった。
export async function sent(x: X, answer: Answer, text = SENT) {
  const h = await sending(x, text)
  await release(() => h.go(answer))
}
// 読み込み直す（ページの中の覚えは全部消え、タブの覚えだけが残る）。
export async function reload() {
  cleanup()
  resetOutboxInFlight()
  resetMessageDraftMemory()
  resetAttachmentUploadsForTest()
  await start()
}
export const stored = () => readMessageDraft(1, 7)
// 一覧を読み直させる（抜けた・入り直した・相手が去った、が画面に届く）。
export async function rereadList() {
  lineBack()
  await later(300)
}
// このチャンネルを、入っていないパブリックにする（「参加する」の画面）・入り直す。
export function setJoined(x: X, joined: boolean) {
  x.w.channels = [general, { ...general, id: 7, name: 'dev', is_general: false, joined }]
}
