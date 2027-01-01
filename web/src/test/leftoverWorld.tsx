// L-11（残っているのに出す場所がない・後から入った分を見ない）のテストの土台。一覧は docs/matrix-leftover.md（段 15 で足す）。
// 新しい偽のサーバーは作らない：goneWorld（削除・抜ける・退出・親が消える）に、添付の偽の XHR（attachWorld）を合わせて使う。
// ここで足すのは 3 つ：一覧にない DM（相手の出入り）・窓を「開く」と「答える」を分けた操作・
// 別タブのログアウトの「回数が増える」と「知らせが届く」を分けた操作。
//
// 時計は goneWorld の start() のあと偽物になる（setTimeout だけ）。waitFor・findBy は使わず、until・flush で待つ。
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, expect } from 'vitest'
import { editSlot, readSlot, resetAttachmentUploadsForTest } from '../lib/attachmentUploads.ts'
import { readMessageDraft } from '../lib/messageDrafts.ts'
import { reopenUser } from '../lib/tabGuard.ts'
import { resetOutboxInFlight } from '../messages/outbox.ts'
import { FakeXHR, MB, att, file, fileInput } from './attachWorld.tsx'
import { ch, push } from './editWorld.tsx'
import { flush, until } from './heldClock.ts'
import { browserPush, json, returnToTab, simulateLogoutWhileAway } from './helpers.tsx'
import {
  EDIT,
  MAIN,
  NAME,
  POST,
  WS,
  attach,
  button,
  click,
  down,
  general,
  go,
  installGoneHooks,
  later,
  lineBack,
  login,
  many,
  one,
  openThread,
  release,
  secret,
  setup,
  start,
  threadBox,
  type,
  type X,
} from './goneWorld.ts'
import { T, jiro, mainRowWith, team, trange } from './threadWorld.tsx'

export const TEXT = '残った本流の書きかけ'
export const OTHER = '別の会話の書きかけ'
export const THIN = '送れなかった文'
export const OTHER_NAME = 'その他'

export function installLeftoverHooks() {
  installGoneHooks()
  beforeEach(() => reopenUser(1))
}

// ---- 世界 ----

export function world(opts: { messages?: Parameters<typeof setup>[0]; dm?: { partnerActive: boolean }; owner?: boolean } = {}) {
  const x = setup(opts.messages ?? trange(1, 5), opts.dm)
  x.w.isOwner = opts.owner ?? false
  if (opts.dm === undefined) {
    x.w.channels = [general, secret]
  }
  // 設定の画面が開いた時に読むもの。
  x.w.on('GET /api/workspaces/3/invites', () => json(200, { invites: [] }))
  x.w.on('GET /api/workspaces/3/members', () => json(200, { members: [] }))
  return x
}

// ---- 画面に出ているもの ----

// 画面の文・欄の中身・見本の名前（ボタンの aria-label と画像の alt）をまとめたもの。
export const shown = () =>
  (document.body.textContent ?? '') +
  [...document.querySelectorAll('textarea,input')].map((e) => (e as HTMLInputElement).value).join('|') +
  [...document.querySelectorAll('[aria-label],img[alt]')].map((e) => `${e.getAttribute('aria-label') ?? ''}|${e.getAttribute('alt') ?? ''}`).join('|')
export const mainBox = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージ' })
export const composer = () => {
  const box = mainBox()
  if (box === null) {
    throw new Error('本流の入力欄がない')
  }
  return box.closest('form') as HTMLElement
}
export const editRow = () => {
  const box = document.querySelector<HTMLTextAreaElement>('.msg-edit textarea:not([readonly])')
  if (box === null) {
    throw new Error('編集の欄がない')
  }
  return box.closest('li') as HTMLElement
}
export const editBox = () => document.querySelector<HTMLTextAreaElement>('.msg-edit textarea:not([readonly])')
export const items = (slot = '7') => readSlot(1, slot).items.map((i) => `${i.fileName}:${i.status}`)
export const editItems = (id: number) => items(editSlot(7, id))
export const draftOf = (cid: number) => readMessageDraft(1, cid)
export const buttons = (name: RegExp | string) => screen.queryAllByRole('button', { name })
export const removeButtons = () => buttons(/ を外す$/)
export const retryButtons = () => buttons(/ をもう一度アップロード$/)
export const loginScreen = () => screen.queryByRole('heading', { name: 'ログイン' })
export const loading = () => screen.queryAllByText('読み込んでいます…')
export const noticeText = (name = 'secret') => screen.queryByText(`#${name} は削除されました`)

// ---- 土台に足した操作（1）：窓を開く と 答える を分ける ----

// 📎を押して、その窓の input を返す。答えは answerPicker で、あとから（画面が変わったあとでも）届けられる。
export async function openPicker(scope: HTMLElement): Promise<HTMLInputElement> {
  const input = fileInput(scope)
  await click(within(scope).getByRole('button', { name: 'ファイルを添付' }))
  return input
}
export async function answerPicker(input: HTMLInputElement, ...names: string[]) {
  await answerFiles(input, names.map((n) => file(n, 'image/png')))
}
// 種類・大きさを決めたファイルで答える。
export async function answerFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, 'files', { configurable: true, value: files })
  act(() => void fireEvent.change(input))
  await flush(8)
}

// 手元で断られる大きさの画像（中身は小さいまま、大きさだけ 10MB＋1 に見せる）。
export const tooBig = (name: string) => file(name, 'image/png', 10 * MB + 1)
// 📎で大きすぎる画像を選ぶ（断られる）。
export async function addRefused(scope: HTMLElement, name = 'big.png') {
  await answerFiles(await openPicker(scope), [tooBig(name)])
}
// 読み込み直す：ページの中の覚えを忘れて、画面を開き直す（sessionStorage は残る）。
export async function reload() {
  cleanup()
  resetOutboxInFlight()
  resetAttachmentUploadsForTest()
  FakeXHR.instances = []
  await start()
}

// ---- 土台に足した操作（2）：別タブのログアウトの「回数が増える」と「知らせが届く」 ----

export const countLogout = () => simulateLogoutWhileAway(1)
export async function tellLogout() {
  const key = 'raisechat:logged-out:1'
  act(() => void window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key), storageArea: localStorage })))
  await later(300)
}

// ---- 土台に足した操作（3）：一覧にない DM（相手が始めた空の DM）と、相手の出入り ----

// 会話 7 を、一覧に入れずに URL で開ける DM にする。返す関数で、相手の出入りを起こす。
export function unlistedDm(x: X) {
  const s = { active: true }
  x.w.channels = [general]
  x.w.on('GET /api/workspaces/3', () => json(200, { workspace: team, conversations: x.w.channels, is_owner: x.w.isOwner, dms: [] }))
  x.w.on('GET /api/workspaces/3/conversations/7/messages', () =>
    json(200, { messages: [], has_older: false, has_newer: false, last_change: 0, dm_partner: { ...jiro, active: s.active } }),
  )
  return {
    async partner(active: boolean) {
      s.active = active
      push({ type: 'members', workspace_id: 3 })
      await later(300)
    },
  }
}

// ---- ログイン ----

// ログインの期限が切れて、ログインの画面に替わる。
export async function expire(x: X) {
  x.w.me = null
  await act(async () => void (await returnToTab()))
  await flush(10)
  await until(() => expect(loginScreen()).not.toBeNull())
}
// goneWorld の login は本流の行が出るまで待つので、戻り先がメッセージのない会話・設定の画面だと使えない。
export async function loginAgain() {
  fireEvent.change(screen.getByLabelText('ユーザー ID'), { target: { value: 'taro' } })
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password-1234' } })
  await click(screen.getByRole('button', { name: 'ログイン' }))
  await later(600)
  await until(() => expect(loginScreen()).toBeNull())
}
// 別の人（次郎）がログインする。画面が出るのを待つ（本流の 1 件で）。
export async function loginOther() {
  fireEvent.change(screen.getByLabelText('ユーザー ID'), { target: { value: 'jiro' } })
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password-1234' } })
  await click(screen.getByRole('button', { name: 'ログイン' }))
  await later(600)
  await until(() => expect(loginScreen()).toBeNull())
}

// ---- 移る ----

export async function goTo(path: string) {
  await browserPush(path)
  await flush(10)
  await later(300)
}
export const toSettings = async () => {
  await goTo('/w/3/settings')
  await until(() => expect(screen.getByRole('heading', { name: '開発チーム の設定' })).toBeTruthy())
}
export async function backToChannel(cid = 7) {
  await goTo(`/w/3/c/${cid}`)
  await until(() => expect(mainBox() ?? loading()[0]).toBeTruthy())
  await later(300)
}
export const channelsNotice = async () => {
  push({ type: 'channels', workspace_id: 3 })
  await later(600)
}

// ---- 中身を作る ----

// 本流の入力欄に、文と添付（done なら終わったもの）を置く。
export async function writeMain(done = true, text = TEXT) {
  await type(composer().querySelector('textarea') as HTMLElement, text)
  await attach(done, composer())
}
// 失敗の見本（もう一度・×）を 1 つ足す。
export async function addFailed(scope: HTMLElement, name = 'failed.png') {
  const n = FakeXHR.instances.length
  const input = await openPicker(scope)
  await answerPicker(input, name)
  await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
  ;(FakeXHR.instances[n] as FakeXHR).respond(500, { code: 'internal', message: 'x' })
  await flush(6)
}
export const xhr = (i = 0) => FakeXHR.instances[i] as FakeXHR
export const finishUpload = async (i = 0, name = NAME) => {
  xhr(i).respond(201, { attachment: att(500 + i, name, { size_bytes: 8 }) })
  await flush(8)
}
export const failUpload = async (i = 0) => {
  xhr(i).respond(500, { code: 'internal', message: 'x' })
  await flush(8)
}
// 自分のメッセージ n の「編集」を押して、直しかけの文を打つ。
export async function startEditing(n = 5, text = EDIT) {
  const row = mainRowWith(`本文${n}`)
  await click(button(row, '編集'))
  await type(row.querySelector('.msg-edit textarea') as HTMLElement, text)
  return row
}
// 送れなかった薄いメッセージを 1 つ作る（届かない）。
export async function failedThin(x: X, text = THIN) {
  x.failOnce(POST, () => Promise.reject(new TypeError('Failed to fetch')))
  await type(mainBox() as HTMLElement, text)
  await click(button(composer(), '送信'))
  await later(300)
}

// ---- 状態（S1〜S23）まで進む ----
// before は、書きかけができて、その欄がまだ出ている時に呼ぶ（「×」のボタンを先に持っておく、などに使う）。

export type StateId = number
export type Entered = {
  x: X
  // S22・S23・S21：待たせている返事を届ける。
  release?: () => Promise<void>
}
type Opts = {
  done?: boolean
  before?: () => unknown
  owner?: boolean
  messages?: Parameters<typeof setup>[0]
  // 世界ができた時（画面を出す前）に呼ぶ。
  onWorld?: (x: X) => void
  // 一覧に足すチャンネル。
  channels?: ReturnType<typeof ch>[]
}

// 確かめ直しで「ほかのタブでログアウトして入り直した」と分かり、作り直しの読み込み中になる（S23・E27）。返す関数で、読み込みの返事が届く。
export async function recheck(x: X) {
  let n = 0
  let answer: () => void = () => {}
  x.w.on('GET /api/me', () => {
    n += 1
    // 1 回目は確かめ直し。2 回目（作り直しの読み込み）を待たせる。
    return n === 2
      ? new Promise<Response>((r) => (answer = () => r(x.w.me === null ? json(401, { code: 'unauthenticated', message: 'ログインしてください' }) : json(200, { user: x.w.me }))))
      : undefined
  })
  await act(async () => void (await returnToTab()))
  await until(() => expect(n).toBe(2))
  await until(() => expect(loading().length).toBeGreaterThan(0))
  return async () => release(() => answer())
}

export async function enter(s: StateId, opts: Opts = {}): Promise<Entered> {
  const done = opts.done ?? true
  const before = opts.before ?? (() => {})
  if (s === 4 || s === 11 || s === 9 || s === 21) {
    return enterSpecial(s, opts)
  }
  const x = world({ owner: opts.owner ?? s === 15, messages: opts.messages })
  x.w.channels = [...x.w.channels, ...(opts.channels ?? [])]
  opts.onWorld?.(x)
  if (s === 23) {
    await start()
    // このタブが知らないうちに、回数が増える。そのあとに書いた分は残る。
    countLogout()
    await writeMain(done)
    await before()
    return { x, release: await recheck(x) }
  }
  await start()
  if (s === 1) {
    await writeMain(done)
    await before()
  } else if (s === 2) {
    const row = await startEditing()
    await attach(done, row)
    await before()
  } else if (s === 3 || s === 20) {
    await writeMain(done)
    await before()
    if (s === 20) {
      await startEditing()
    }
    x.w.channels = [general, { ...secret, is_private: false, joined: false }]
    await channelsNotice()
    await until(() => expect(screen.getByRole('button', { name: '参加する' })).toBeTruthy())
  } else if (s === 5) {
    await writeMain(done)
    await before()
    x.leave()
    const open = x.slow(WS)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('この会話は見つかりません。')).toBeTruthy())
    return { x, release: async () => release(open) }
  } else if (s === 6) {
    await writeMain(done)
    await before()
    x.w.removeChannel(7)
    const open = x.slow(WS)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText('このチャンネルは削除されました。')).toBeTruthy())
    return { x, release: async () => release(open) }
  } else if (s === 7) {
    await openThread(2)
    await type(threadBox(), TEXT)
    await before()
    x.w.deleteExt(2)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText(/このメッセージは削除されました。書いていた文がありました/)).toBeTruthy())
  } else if (s === 8) {
    await startEditing()
    await before()
    await go(8)
    x.failOnce(MAIN, down)
    await go(7)
    await later(600)
    await until(() => expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeTruthy())
  } else if (s === 10) {
    await startEditing()
    await before()
    x.w.deleteExt(5)
    lineBack()
    await later(600)
    await until(() => expect(screen.getByText(/このメッセージは削除されました。書いていた文がありました/)).toBeTruthy())
  } else if (s === 12) {
    await writeMain(done)
    await before()
    await go(8)
    await later(300)
  } else if (s === 13 || s === 17) {
    await writeMain(done)
    await before()
    x.kick()
    await channelsNotice()
    await until(() => expect(screen.getByRole('heading', { name: '「開発チーム」から退出になりました' })).toBeTruthy())
    if (s === 17) {
      await click(screen.getByRole('button', { name: '閉じる' }))
      await until(() => expect(screen.queryByText(/書きかけの文がありました/)).toBeNull())
    }
  } else if (s === 14) {
    otherWorkspace(x)
    await writeMain(done)
    await before()
    await goTo('/w/4')
    x.w.on('GET /api/workspaces', () => json(200, { workspaces: [OTHER_WS] }))
    x.w.on('GET /api/workspaces/3', () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' }))
    await act(async () => void (await returnToTab()))
    await later(600)
    await until(() => expect(screen.getByText(/には、もう入っていないため、書きかけの文を送れません/)).toBeTruthy())
  } else if (s === 15) {
    await writeMain(done)
    await before()
    await toSettings()
  } else if (s === 18) {
    countLogout()
    x.w.me = null
    await tellLogout()
    await until(() => expect(loginScreen()).not.toBeNull())
    await login()
    // ログインし直したあとの線をつなぐ（つながないと、サーバーからの知らせが届かない）。
    lineBack()
    await later(300)
    await writeMain(done)
    await before()
  } else if (s === 19) {
    await writeMain(done)
    await before()
    await expire(x)
  } else if (s === 22) {
    await writeMain(done)
    await before()
    await goTo('/workspaces/new')
    const h = x.hold(WS)
    await browserPush('/w/3/c/7')
    await flush(10)
    await until(() => expect(h.hit).toBe(true))
    await until(() => expect(loading().length).toBeGreaterThan(0))
    return { x, release: async () => release(() => h.go()) }
  } else {
    throw new Error(`状態 S${s} の入り方がない`)
  }
  return { x }
}

export const OTHER_WS = { id: 4, name: OTHER_NAME, is_owner: false }
export function otherWorkspace(x: X) {
  x.w.on('GET /api/workspaces', () => json(200, { workspaces: [{ ...team, is_owner: false }, OTHER_WS] }))
  x.w.on('GET /api/workspaces/4', () => json(200, { workspace: { id: 4, name: OTHER_NAME }, conversations: [ch(40, 'design', { general: true })], is_owner: false }))
  x.w.on('GET /api/workspaces/4/members', () => json(200, { members: [] }))
  x.w.on('GET /api/workspaces/4/conversations/40/messages', () => json(200, { messages: [], has_older: false, has_newer: false, last_change: 0 }))
  x.w.on('POST /api/workspaces/4/conversations/40/read', () => new Response(null, { status: 204 }))
}

// S4・S9・S11・S21 は、世界の作り方か、開き方がちがう。
async function enterSpecial(s: number, opts: Opts): Promise<Entered> {
  const done = opts.done ?? true
  const before = opts.before ?? (() => {})
  if (s === 4) {
    const dm = { partnerActive: true }
    const x = world({ dm, owner: opts.owner })
    opts.onWorld?.(x)
    await start()
    await writeMain(done)
    await before()
    dm.partnerActive = false
    push({ type: 'members', workspace_id: 3 })
    await later(600)
    await until(() => expect(screen.getByText('この人はワークスペースにいません')).toBeTruthy())
    return { x }
  }
  if (s === 11) {
    const x = world({ owner: opts.owner, messages: opts.messages })
    x.w.channels = [...x.w.channels, ...(opts.channels ?? [])]
    opts.onWorld?.(x)
    await start()
    await writeMain(done)
    await before()
    await go(8)
    x.w.removeChannel(7)
    await channelsNotice()
    await until(() => expect(noticeText()).not.toBeNull())
    return { x }
  }
  // S9・S21：古いメッセージを直しかけて、ほかの会話へ移って戻る。
  const x = world({ messages: many() })
  x.w.channels = [...x.w.channels, ...(opts.channels ?? [])]
  opts.onWorld?.(x)
  await start()
  await click(screen.getByRole('button', { name: T.OLDER }))
  await until(() => expect(mainRowWith('本文2')).toBeTruthy())
  const row = await startEditing(2)
  await attach(done, row)
  await before()
  await go(8)
  const h = x.hold(one(2))
  await go(7)
  await until(() => expect(h.hit).toBe(true))
  if (s === 9) {
    await release(() => h.go(down))
    await until(() => expect(screen.getByText('編集中の文がありますが、メッセージを読み込めませんでした。')).toBeTruthy())
    return { x }
  }
  return { x, release: async () => release(() => h.go()) }
}
