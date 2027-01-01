/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { profileSave } from '../lib/profileSave.ts'
import { FakeXHR } from './attachWorld.tsx'
import { flush, holdClock, pass } from './heldClock.ts'
import { browserPush, currentLocation, json, renderApp } from './helpers.tsx'
import { T, connect, imageFile, makeProfileWorld, nameBox, pickButton, profile, push, removeImageButton, sampleImg, saveButton, section, statusBox, waitLoaded, chooseFile } from './profileWorld.tsx'

// 結果の分からないプロフィールの保存（docs/matrix-late-profile-save.md。L-245）のテストの共通の道具。
//   - 時計は手でしか進まない（heldClock.ts）。20 秒の時間切れと、聞き直しの 2〜30 秒を、待たずに確かめる。
//   - 保存と締めの返事は、手で返す（reply）。'real' は、返した時に偽サーバーが本物と同じ決まりで答える（＝その時に着いた）。
//   - jsdom には鍵のしくみ（Web Locks）がないので、本物と同じ並び方の偽物を入れる。もう 1 つのタブは、鍵を持つ人として表す。

export const O = '山田 太郎'
export const N = '新しい名前'
export const OUT = '/w/3/c/7'
export const X = {
  ...T,
  SHORT: 'プロフィールを保存できませんでした。',
  SHORT_NETWORK: 'プロフィールを保存できませんでした。通信を確かめてください。',
  CHECKING: 'プロフィールを保存できたか、まだ確かめられません。通信がつながったら確かめます。',
  WAIT_CHECK: '前の保存を確かめています。',
  WAIT_LOGOUT: 'ログアウトの返事を待っています。',
  UNKNOWN: 'プロフィールを保存できたか分かりません。今の内容を確かめてください。',
  LEAVE_CHECKING: '前の保存を確かめている途中です。移ると、保存できていなかった変更は消えます。',
  F_SAVED: 'プロフィールは保存されていました。',
  F_UNKNOWN: 'プロフィールを保存できたか分かりません。今の内容を確かめてください。',
  F_FAILED: 'プロフィールを保存できませんでした。',
  F_NETWORK: 'プロフィールを保存できませんでした。通信を確かめて、もう一度試してください。',
  F_SERVER: 'プロフィールを保存できませんでした。少ししてから、もう一度試してください。',
  F_ELSEWHERE: 'プロフィールの保存の結果は、もう 1 つのタブに出ます。',
} as const

// ---- 鍵（Web Locks）の偽物 ----
// 同じ名前の鍵は 1 人だけが持ち、頼んだ順に回ってくる。待っている間だけ、合図（signal）でやめられる。
type Waiter = { run: () => void }
export class FakeLocks {
  private queues = new Map<string, Waiter[]>()
  asked: string[] = []
  request = (name: string, options: { signal?: AbortSignal }, callback: () => unknown): Promise<unknown> => {
    this.asked.push(name)
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(name) ?? []
      this.queues.set(name, queue)
      const next = () => {
        queue.shift()
        queue[0]?.run()
      }
      let started = false
      const waiter: Waiter = {
        run: () => {
          started = true
          void Promise.resolve()
            .then(callback)
            .then(resolve, reject)
            .finally(next)
        },
      }
      options.signal?.addEventListener('abort', () => {
        if (!started) {
          queue.splice(queue.indexOf(waiter), 1)
          reject(new DOMException('やめました', 'AbortError'))
        }
      })
      queue.push(waiter)
      if (queue.length === 1) {
        waiter.run()
      }
    })
  }
  // もう 1 つのタブが持つ。返す関数で放す。
  holdByOtherTab(name: string): () => void {
    let release: () => void = () => {}
    void this.request(name, {}, () => new Promise<void>((resolve) => (release = resolve)))
    return () => release()
  }
  // その鍵を持っている・待っている数。
  count = (name: string) => this.queues.get(name)?.length ?? 0
}
export function installLocks(locks: unknown): void {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
}

// ---- 覚え ----
export const KEEP = 'raisechat:profile-save:1'
export const DRAFT = 'raisechat:profile-draft:1'
export type Kept = { id: string; version: number; told: boolean; cause: string; sent: Record<string, unknown>; outcome: { kind: string; reason: string } | null }
export const kept = (): Kept | null => {
  const raw = sessionStorage.getItem(KEEP)
  return raw === null ? null : (JSON.parse(raw) as Kept)
}
export const lockName = (id = kept()?.id ?? '') => `raisechat:profile-save:${id}`

// ---- 世界 ----
export type Reply = 'real' | 'lost' | 'applied-lost' | Response
type Waiting = { body: Record<string, unknown>; done: (r: Response | undefined) => void; fail: () => void }

const lost = () => new TypeError('Failed to fetch')
export const html = () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
export const failed500 = () => json(500, { code: 'internal', message: 'x' })
export const unauth = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
export const many = () => json(429, { code: 'too_many_requests', message: '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。' })
export const wrongUser = () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })
export const badName = () => json(400, { code: 'validation', message: '入力を確かめてください', fields: { display_name: T.NAME_LONG } })
export const noImage = () => json(409, { code: 'avatar_upload_unavailable', message: T.UNAVAILABLE })
export const withAvatar = () => profile(1, 'taro', O, { avatar_url: '/api/users/1/avatar?v=1' })
export const plain = () => profile(1, 'taro', O)

export type World = Awaited<ReturnType<typeof open>>

// S-08 を開く。locks に null を渡すと、鍵のしくみがないブラウザーになる。
export async function open({ me = plain(), path = '/me', locks = new FakeLocks() as FakeLocks | null } = {}) {
  installLocks(locks ?? undefined)
  const s = makeProfileWorld({ me })
  const hold = (call: string) => {
    const waiting: Waiting[] = []
    s.w.on(call, (body, signal) => new Promise<Response | undefined>((resolve, reject) => {
      const one: Waiting = { body: body as Record<string, unknown>, done: resolve, fail: () => reject(lost()) }
      waiting.push(one)
      // 時間切れ・ページの作り直しで切れた頼みは、待ちから外す。
      signal?.addEventListener('abort', () => {
        const at = waiting.indexOf(one)
        if (at >= 0) {
          waiting.splice(at, 1)
        }
        reject(new DOMException('やめました', 'AbortError'))
      })
    }))
    return waiting
  }
  const saves = hold('POST /api/me/profile')
  const settles = hold('POST /api/me/profile/settle')
  let view = renderApp(path)
  if (path === '/me') {
    await waitLoaded()
  } else {
    await waitFor(() => expect(currentLocation()).toBe(path))
  }
  await connect()
  await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
  holdClock()
  // sent：頼んだ数（止めている物もふくむ）。
  const count = (p: string) => s.w.calls.filter((c) => c.method === 'POST' && c.path === p).length
  const o = {
    s, locks, saves, settles,
    saveCount: () => count('/api/me/profile'),
    settleCount: () => count('/api/me/profile/settle'),
    reply: async (which: 'save' | 'settle', r: Reply) => {
      const one = (which === 'save' ? saves : settles).shift()
      if (one === undefined) {
        throw new Error(`返事を待っている${which === 'save' ? '保存' : '締め'}がない`)
      }
      if (r === 'applied-lost') {
        const res = which === 'save' ? s.applySave(one.body) : s.applySettle(one.body)
        expect(res.status).toBe(200)
      }
      if (r === 'lost' || r === 'applied-lost') {
        one.fail()
      } else {
        one.done(r === 'real' ? undefined : r)
      }
      await flush()
      return one.body
    },
    // 読み込み直す：前のページの頼み・時計・鍵は消え、タブの覚えだけが残る。
    leavePage: async () => {
      act(() => void window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })))
      // 本物の読み込み直しでは、部品の片づけは動かない。タブの覚えを、片づける前の形に戻す。
      const kept = Object.entries(sessionStorage)
      cleanup()
      profileSave.reset()
      sessionStorage.clear()
      for (const [name, value] of kept) sessionStorage.setItem(name, value)
      saves.splice(0)
      settles.splice(0)
      await flush()
    },
    // 部品だけを作り直す（このページの置き場は続いている）。
    remount: async (to = path) => {
      cleanup()
      act(() => profileSave.setPerson(null))
      view = renderApp(to)
      await flush()
    },
    show: async (to = path) => {
      view = renderApp(to)
      await flush()
    },
    view: () => view,
  }
  return o
}

// ---- 操作 ----
export const type = async (value: string) => { act(() => void fireEvent.change(nameBox(), { target: { value } })); await flush(2) }
export const typeStatus = async (value: string) => { act(() => void fireEvent.change(statusBox(), { target: { value } })); await flush(2) }
export const press = async (el: HTMLElement | null) => {
  expect(el).not.toBeNull()
  fireEvent.click(el as HTMLElement)
  await flush()
}
export const pressSave = () => press(saveButton())
export const goTo = async (path: string) => { await browserPush(path); await flush() }
export const goButton = () => screen.queryByRole('button', { name: '移る' })
export const stayButton = () => screen.queryByRole('button', { name: '残る' })
export const leave = async (path = OUT) => {
  await goTo(path)
  if (goButton() !== null) {
    await press(goButton())
  }
  expect(currentLocation()).toBe(path)
}
// 画像を選び、送り終える。番号を返す。
export const startPick = async (o: World, name = 'a.png') => {
  const before = o.s.xhrs().length
  act(() => chooseFile(imageFile(name, 'image/png')))
  await flush()
  return o.s.xhrs()[before] as FakeXHR
}
export const pickDone = async (o: World, name = 'a.png') => {
  const id = o.s.finishUpload(await startPick(o, name))
  await flush()
  return id
}
// 自分のプロフィールが変わった知らせで、読み直す。
export const reread = async () => { push({ type: 'profile', user_id: 1 }); await flush() }
export const online = async () => { act(() => void window.dispatchEvent(new Event('online'))); await flush() }
export const back = async () => { act(() => void document.dispatchEvent(new Event('visibilitychange'))); await flush() }
export const pageHide = async (persisted: boolean) => { act(() => void window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }))); await flush() }
export const pageShow = async () => { act(() => void window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))); await flush() }
// 離れる前の、ブラウザーの確かめが出るか。
export const asksBeforeUnload = () => {
  const e = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(e)
  return e.defaultPrevented
}

// ---- 人 ----
export const expire = async (o: World) => {
  o.s.w.me = null
  act(() => void window.dispatchEvent(new Event('focus')))
  await flush()
  expect(currentLocation()).toMatch(/^\/login/)
}
export const comeBack = async (o: World) => {
  o.s.w.me = { id: 1, login_id: 'taro', display_name: o.s.profileOf(1).display_name }
  act(() => void window.dispatchEvent(new Event('focus')))
  await flush()
  expect(currentLocation()).not.toMatch(/^\/login/)
}
export const otherPerson = async (o: World) => {
  o.s.w.me = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
  o.s.myId = 2
  act(() => void window.dispatchEvent(new Event('focus')))
  await flush()
}
// 「ログアウト」を押す。返す物で、返事を決める。
export const pressLogout = async (o: World) => {
  let answer: (r: Response | null) => void = () => {}
  o.s.w.on('POST /api/logout', () => new Promise<Response>((resolve, reject) => {
    answer = (r) => (r === null ? reject(lost()) : resolve(r))
  }))
  await press(screen.getByRole('button', { name: 'ログアウト' }))
  return {
    ok: async () => { o.s.w.me = null; act(() => answer(new Response(null, { status: 204 }))); await flush() },
    fail: async () => { act(() => answer(failed500())); await flush() },
  }
}

// ---- 画面の様子 ----
// 上の枠には、離れたあとの結果（保存の持ち主が出す）と、画面にいる間の結果（画面が置き場へ入れる。L-203 の段 16）の両方が出る。
// どちらの道で出たかを見分ける：frame() は離れたあとの結果とほかの知らせ、look() の 文・赤 は、画面にいる間の結果と「まだ確かめられません」。
type Line = { text: string; info: boolean; here: boolean }
const lines = (): Line[] => {
  const region = screen.queryByRole('region', { name: '離れたあとの知らせ' })
  const own = profileSave.notice()
  const ownText = own === null || own.head === X.CHECKING ? null : own.head + own.reason
  return [...(region?.querySelectorAll('.away-notice') ?? [])].map((e) => {
    const text = (e.textContent ?? '').replace('閉じる', '').trim()
    return { text, info: e.classList.contains('info-box'), here: text !== ownText && /^プロフィール(?:画像：|を)/.test(text) }
  })
}
const onForm = () => screen.queryByRole('heading', { name: 'プロフィール' }) !== null
export const frame = () => lines().filter((l) => !(l.here && onForm())).map((l) => l.text)
// 枠に出ている物の全部。
export const wholeFrame = () => lines().map((l) => l.text)
export const closeFrame = () => press(within(screen.getByRole('region', { name: '離れたあとの知らせ' })).getByRole('button', { name: /閉じる/ }))
export type Look = { 名前: string; 文: string[]; 赤: string[]; ボタン: string; 押せる: boolean; 理由: string }
export function look(): Look {
  const texts = (selector: string) => [...section().querySelectorAll(selector)].map((e) => e.textContent ?? '').filter((t) => t !== '')
  const button = saveButton()
  const reason = button.getAttribute('aria-describedby')
  return {
    名前: nameBox().value,
    文: [...texts('[role=status]'), ...lines().filter((l) => l.here && l.info).map((l) => l.text)],
    // 画像の知らせ（「どこの」を外す）、保存の失敗の順。
    赤: [...texts('[role=alert]'), ...lines().filter((l) => l.here && !l.info).map((l) => l.text.replace('プロフィール画像：', '')).toSorted((a, b) => Number(a.startsWith('プロフィールを')) - Number(b.startsWith('プロフィールを')))],
    ボタン: button.textContent ?? '',
    押せる: button.getAttribute('aria-disabled') !== 'true',
    理由: reason === null ? '' : (document.getElementById(reason)?.textContent ?? ''),
  }
}
// 見本：元＝保存ずみの画像、外＝なし、数＝保存前の画像の番号。
export const picture = (): '元' | '外' | number => {
  const src = sampleImg()?.getAttribute('src')
  const id = /avatar-uploads\/(\d+)/.exec(src ?? '')
  return src === undefined || src === null ? '外' : id === null ? '元' : Number(id[1])
}

// ---- 保存の進み（P）に入る ----
export type P = 'P0' | 'P1' | 'P2' | 'P3' | 'P4' | 'P5'
export const PS: P[] = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']
// 名前を変えて「保存する」（またはその前の変え方）から、その進みまで進める。applied：保存は入ったが、返事がなくなった。
// P5 は、確かめ中に移り、「分からない」と出た形（上の枠に知らせがある）。
export async function enter(p: P, o: World, { applied = false, change = () => type(N) }: { applied?: boolean; change?: () => Promise<void> } = {}) {
  if (p === 'P0') {
    return
  }
  await change()
  await pressSave()
  expect(o.saves).toHaveLength(1)
  if (p === 'P1') {
    return
  }
  await o.reply('save', applied ? 'applied-lost' : 'lost')
  expect(o.settles).toHaveLength(1)
  if (p === 'P2') {
    return
  }
  await o.reply('settle', 'lost')
  expect(o.settles).toHaveLength(0)
  if (p === 'P3') {
    return
  }
  if (p === 'P4') {
    await pass(2_000)
    await flush()
    expect(o.settles).toHaveLength(1)
    return
  }
  await leave()
  await pass(2_000)
  await flush()
  await o.reply('settle', json(400, { code: 'bad_request', message: 'x' }))
  expect(frame()).toEqual([X.F_UNKNOWN])
}

// 各ファイルの beforeEach・afterEach で呼ぶ。
export function startLateSave(): void {
  localStorage.clear()
  sessionStorage.clear()
}
export function endLateSave(): void {
  cleanup()
  profileSave.reset()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'locks')
  FakeXHR.instances = []
}
export { flush, pass, json, pickButton, removeImageButton, saveButton, nameBox, section }
