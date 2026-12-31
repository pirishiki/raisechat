import { fireEvent, screen, within } from '@testing-library/react'
import { expect } from 'vitest'
import { composeSlot, readSlot } from '../lib/attachmentUploads.ts'
import { SENT_THEN_DELETED_MESSAGE } from '../lib/sendReasons.ts'
import { FakeXHR, att, file, fileInput, previewNames } from './attachWorld.tsx'
import { NAME, POST, WS, click, offline, release, type Answer, type X } from './goneWorld.ts'
import { flush, until } from './heldClock.ts'
import { SENT, answers, queryField, sendBtn, sending, sent, stored, thin, thinButton, thinButtons, thinReasons } from './thinWorld.ts'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）の「薄いメッセージの状態」を作る手伝い。
// O0 なし／O1a 送っている（はじめて）／O1b 送っている（もう一度送る）／O2 届いたか不明で止まった／O3 読めない／O4 後で送れる／
// O4b 後で送れる（理由は消えた）／O5 直す／O6 使えない添付／O7 届いたあとに削除されていた。

export const RESEND = 'もう一度送る'
export const BACK = '入力欄に戻す'
export const COPY = '本文をコピー'
export const CANCEL = '取り消す'

export const composer = () => document.querySelector('.composer') as HTMLElement
export const previews = () => (queryField() === null ? [] : previewNames(composer()))

// 入力欄に添付を選ぶ。
export async function attachMain(end: 'done' | 'running' | 'failed' = 'done', name = NAME, id = 500) {
  const n = FakeXHR.instances.length
  fireEvent.change(fileInput(composer()), { target: { files: [file(name, 'image/png')] } })
  await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
  const q = FakeXHR.instances[n] as FakeXHR
  if (end === 'done') {
    q.respond(201, { attachment: att(id, name, { size_bytes: 8 }) })
  } else if (end === 'failed') {
    q.networkError()
  }
  await flush(6)
}

export type StateId = 'O0' | 'O1a' | 'O1b' | 'O2' | 'O3' | 'O4' | 'O4b' | 'O5' | 'O6' | 'O7'
export type Go = (answer?: Answer) => void
// buttons：入力欄がある画面のボタン。away：入力欄がない画面のボタン。kept：会話を移って戻った・読み込み直したあとのボタン。
export type State = {
  id: StateId
  name: string
  make: (x: X) => Promise<Go | undefined>
  buttons: string[]
  away: string[]
  kept: string[]
  waiting: boolean
}

async function again(x: X, answer: Answer) {
  await sent(x, offline)
  x.failOnce(POST, answer)
  await click(thinButton(RESEND))
  return undefined
}
const nothing = { buttons: [], away: [], kept: [], waiting: false }
export const STATES: State[] = [
  { id: 'O0', name: '薄いメッセージがない', make: async () => undefined, ...nothing },
  {
    id: 'O1a', name: '送っている', waiting: true, buttons: [], away: [], kept: [RESEND, CANCEL],
    make: async (x) => {
      const h = await sending(x)
      return (a) => h.go(a)
    },
  },
  {
    id: 'O1b', name: '「もう一度送る」の返事を待っている', waiting: true, buttons: [], away: [], kept: [RESEND, CANCEL],
    make: async (x) => {
      await sent(x, offline)
      const h = x.hold(POST)
      await click(thinButton(RESEND))
      expect(h.hit).toBe(true)
      return (a) => h.go(a)
    },
  },
  {
    id: 'O2', name: '届いたか不明で止まった', waiting: false, buttons: [RESEND, CANCEL], away: [RESEND, CANCEL], kept: [RESEND, CANCEL],
    make: async (x) => void (await sent(x, offline)),
  },
  {
    id: 'O3', name: '読めないと断られた', waiting: false, buttons: [RESEND, COPY, CANCEL], away: [RESEND, COPY, CANCEL], kept: [RESEND, CANCEL],
    make: (x) => again(x, answers.unreadable),
  },
  {
    id: 'O4', name: '後で送れる', waiting: false, buttons: [RESEND, BACK, CANCEL], away: [RESEND, COPY, CANCEL], kept: [RESEND, BACK, CANCEL],
    // 一覧の読み直しを待たせておくと、「見つかりません」の理由が、まだ当てはまる形で残る。
    make: async (x) => {
      x.slow(WS)
      await sent(x, answers.notFound)
      expect(thinReasons()).toHaveLength(1)
      return undefined
    },
  },
  {
    id: 'O4b', name: '後で送れる（理由は消えた）', waiting: false, buttons: [RESEND, BACK, CANCEL], away: [RESEND, COPY, CANCEL], kept: [RESEND, BACK, CANCEL],
    make: async (x) => {
      const open = x.slow(WS)
      await sent(x, answers.notFound)
      await release(open)
      await until(() => expect(thinReasons()).toEqual([]))
      return undefined
    },
  },
  {
    id: 'O5', name: '直さないと送れない', waiting: false, buttons: [BACK, CANCEL], away: [COPY, CANCEL], kept: [BACK, CANCEL],
    make: async (x) => void (await sent(x, answers.tooLong)),
  },
  {
    id: 'O6', name: '使えない添付', waiting: false, buttons: [BACK, CANCEL], away: [COPY, CANCEL], kept: [BACK, CANCEL],
    make: async (x) => {
      await attachMain()
      await sent(x, answers.unavailable)
      return undefined
    },
  },
  { id: 'O7', name: '届いたあとに削除されていた', make: (x) => again(x, answers.deleted), ...nothing },
]
export const stateOf = (id: StateId) => STATES.find((s) => s.id === id) as State
export const isThin = (s: State) => s.id !== 'O0' && s.id !== 'O7'

export const deletedNote = () => screen.queryByText(SENT_THEN_DELETED_MESSAGE)
// 薄いメッセージと、その覚えと、「届いたあとに削除」の、いまの形。
export const thinNow = () => ({
  text: thin()?.textContent,
  buttons: thinButtons(),
  reasons: thinReasons(),
  stored: stored().pending,
  deleted: deletedNote() !== null,
})
export const fieldNow = () => ({ value: queryField()?.value, caret: queryField()?.selectionStart, previews: previews(), body: stored().body, slot: readSlot(1, composeSlot(7)).items.length })
export const press = (name: string) => click(thinButton(name))
export const sendMain = () => click(sendBtn())
export const inBox = (el: Element | null, text: string) => within(el as HTMLElement).queryByText(text)
export { SENT }
