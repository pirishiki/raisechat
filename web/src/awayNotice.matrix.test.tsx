import { chooseLeave, findChannelDots, queryChannelDots } from './test/channelMenu.ts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import { FakeXHR, file, makeAttachWorld, removeButton, selectFiles, waitUploads } from './test/attachWorld.tsx'
import { findBox } from './test/editWorld.tsx'
import { findThreadColumn } from './test/threadWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { IN_DIALOG, OWN_TEXT } from './test/awayOps.tsx'
import {
  browserPush,
  currentLocation,
  json,
  pending,
  renderApp,
  returnToTab,
  simulateLogoutInOtherTab,
  taro,
  type Handler,
} from './test/helpers.tsx'
import {
  begin,
  connect,
  jiro,
  listLink,
  mk,
  openDmDialog,
  pressNotification,
  pushTo,
  reloadWith,
  nowEntry,
  setupMobileSuite,
  settleFor,
  watch,
  type Entry,
  type MobileOptions,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'
import { makeProfileWorld, pick as pickAvatar, section, waitLoaded } from './test/profileWorld.tsx'
import { uc, uws, type ApiMsg } from './test/unreadWorld.tsx'

// 「離れたあとの知らせの枠」（画面設計書 4.8。U-02・Q-333・Q-334・Q-338〜Q-343）の組み合わせのテスト。
// 根拠は、画面設計書 4.8「離れたあとの知らせの枠」の節（枠の決まり・共通の枠の表・返事の結果ごとの決まり・操作の表・
// わざと捨てるもの・S-03 の外側の表・「この枠が見えるかは、画面ごとに 1 本ずつ」）と、4.4・S-01〜S-04、機能定義書 U-02・U-03、
// 要件定義書 Q-333・Q-334・Q-337〜Q-343 だけ。作り（pages/・components/・channels/ など）は読んでいない。
// 画面の出し方・偽物のサーバー・API の URL と返事の形だけは、test/ の手伝いと api/*.ts と今あるテストから借りた。
// テストの名前は「表の名前：行 × 列」。表の 1 マスにつき 1 本。
// 作りはまだない。今は「枠が見つからない」などで落ちるのが正しい（設計書のとおりに書いて落ちたものは、直さず残す）。
//
// ---- 起きないマスの一覧（テストにしない。設計書の「（起きない：…）」をそのまま写した）----
// 【共通の枠の表】
//   失敗が届く（同じ鍵）× 空：（起きない：鍵がまだない）
//   「閉じる」を押す × 空：（起きない：ボタンがない）
//   「閉じる」をすばやく 2 回押す × 空：（起きない）
// 【返事の結果ごとの決まり】
//   別の人に替わって、外側が作り直された × 画面がまだその場所にある：（起きない：替わると部品ごと作り直される）
// 【S-03 の外側の表】
//   ほかのタブでログイン × 確かめ中：（起きない：確かめが終わってから決める）
//   ほかのタブでログアウト × 確かめ中：（起きない：同上）／ × ログインしていない：（起きない：もうログインしていない）
//   ログイン切れ × 確かめ中：（起きない：同上）／ × ログインしていない：（起きない）
//   線が切れた × 確かめ中：（起きない：つないでいない）／ × ログインしていない：（起きない：つないでいない）
//   通知を押した × 確かめ中：（起きない：つないでいない）／ × ログインしていない：（起きない：つないでいない）
//   参加できた × 確かめ中：（起きない：参加を押せない）／ × ログインしていない：（起きない：参加を押せない）
//   ワークスペースの一覧・未読・名簿の読み込みが失敗した × 確かめ中／ログインしていない：（起きない：読みこまない）
//   離れたあとの知らせがあるまま、アプリの中で移ってきた × 確かめ中：（起きない：アプリの中で移るときは、ログインの状態はもう分かっている）
// 【2026-12-17 に足した行】画面設計書 4.8 の 7 つ（Q-344）は、このファイルの終わりにまとめた。表とテストの突き合わせは rules.test.ts の機械の検査。
// 【操作の表・わざと捨てるもの・画面ごとの枠】「起きない」と書かれたマスはない。
// ---- DM の言いかえを書かなかった行 ----
//   「#名前」が会話の名前になる操作のうち、DM に出ないもの（抜ける・入る・招待・チャンネルの作成と削除）は、DM の言いかえがない。
//   DM があるのは、メッセージの削除・編集・リアクション（付ける）の 3 つ。
// ---- 操作の表で、②（離れたあとに成功が届いたとき画面を動かさない）を書かなかった行 ----
//   ログアウト・ログイン・登録：成功は「ログアウトする」「ログインしている人の画面へ移る（Q-341）」で、画面を動かさない決まりの対象ではない。
//   メッセージを送る・添付のアップロード：枠には出さない行（対象外）。失敗が枠に出ないことを 1 本ずつ書いた（わざと捨てるものの describe に添付の分がある）。
// ---- 道具の都合で確かめられないもの ----
//   枠の高さが「見えている高さの 30%」であること：jsdom は CSS ファイルを読まないので、index.css の文字で確かめる。

setupMobileSuite()

// ---- 場所・文・定数 ----

const E0 = '/w/3/c/7'
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const REASON_A = 'いまは操作できません。'
const REASON_B = 'もう少し待ってください。'
const GENERIC = '少ししてから、もう一度試してください。'
// 届かない・20 秒返事がないときの理由（L-191 の T6。前は GENERIC と同じ文だった）。
const NETWORK = '通信を確かめて、もう一度試してください。'
const LOGIN_LOST = 'ログインの状態を確かめられませんでした。画面が切り替わらないときは、読み込み直してください。'
const USER_CHANGED = 'ログインしている人が変わっています。画面が切り替わらないときは、読み込み直してください。'
const FRAME_NAME = '離れたあとの知らせ'

const CHANNEL_NAME: Record<number, string> = { 8: 'random', 9: 'dev', 11: 'ideas', 12: 'plans', 10: 'lounge', 13: 'secret' }
const leaveText = (conv: number, reason: string) => `#${CHANNEL_NAME[conv]} から抜けられませんでした。${reason}`

const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const hangUntilAbort: Handler = (_body, signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('やめました', 'AbortError'))
    })
  })
const failWith = (reason: string, status = 403, code = 'not_allowed'): Response => json(status, { code, message: reason })
const server500 = (): Response => json(500, { code: 'internal', message: '' })
const noContent = (): Response => new Response(null, { status: 204 })

// ---- 偽物のサーバーの上に、呼び出しごとの返事を差しこむ層 ----

type Pending = ReturnType<typeof pending>

type S = Scene & {
  // 「METHOD URL」（またはクエリを除いた URL）ごとに、返事を決める（あとからも差しかえられる）。
  on: (key: string, handler: Handler) => void
  calls: string[]
  count: (key: string | RegExp) => number
}

type OpenOpts = {
  narrow?: boolean
  world?: MobileOptions
  handlers?: Record<string, Handler>
  prepare?: (mw: MobileWorld) => void
  index?: number
}

const person = (id: number, login: string, name: string) => ({ id, login_id: login, display_name: name })
const extraChannel = (id: number, name: string, isPrivate = false) => ({
  id,
  kind: 'channel' as const,
  name,
  is_private: isPrivate,
  is_general: false,
  joined: true,
  member_count: 3,
})

// 画面を出す（既定は PC の幅）。チャンネル 11・12・13（プライベート）と、会話 20（DM）の自分のメッセージ、会話 8 の自分のリアクション付きメッセージを足す。
function open(path: Entry | Entry[], o: OpenOpts = {}): S {
  const hs: Record<string, Handler> = { ...o.handlers }
  const calls: string[] = []
  const s = begin(path, {
    narrow: o.narrow ?? false,
    world: o.world,
    index: o.index,
    prepare: (mw) => {
      mw.w.channels.push(extraChannel(11, 'ideas'), extraChannel(12, 'plans'), extraChannel(13, 'secret', true))
      mw.w.msgs[11] = [mk(1, jiro)]
      mw.w.msgs[12] = [mk(1, jiro)]
      mw.w.msgs[13] = [mk(1, jiro)]
      mw.w.msgs[20] = [mk(1, jiro), { ...mk(4, taro), body: '自分の本文' } as ApiMsg]
      const withReaction = {
        ...mk(5, taro),
        body: 'リアクション付き',
        reactions: [{ emoji: '👍', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }],
      } as unknown as ApiMsg
      mw.w.msgs[8] = [...(mw.w.msgs[8] ?? []), withReaction]
      o.prepare?.(mw)
      const inner = globalThis.fetch
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method ?? 'GET'
          const url = String(input)
          calls.push(`${method} ${url}`)
          const h = hs[`${method} ${url}`] ?? hs[`${method} ${url.split('?')[0]}`]
          if (h !== undefined) {
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
            return h(body, init?.signal)
          }
          return inner(input, init)
        }),
      )
    },
  })
  return Object.assign(s, {
    on: (key: string, handler: Handler) => {
      hs[key] = handler
    },
    calls,
    count: (key: string | RegExp) => calls.filter((c) => (typeof key === 'string' ? c === key : key.test(c))).length,
  })
}

// ---- 枠を見る ----

const frameOf = () => screen.queryByRole('region', { name: FRAME_NAME })

function mustFrame(): HTMLElement {
  const f = frameOf()
  if (f === null) {
    throw new Error('枠（名前が「離れたあとの知らせ」の region）が見つからない')
  }
  return f
}

// 枠の中の文（role=alert）。「閉じる」の字は除く。上から順。
function noticeTexts(): string[] {
  const f = frameOf()
  if (f === null) {
    return []
  }
  return within(f)
    .queryAllByRole('alert')
    .map((a) => (a.textContent ?? '').replace('閉じる', '').trim())
}

// 「閉じる」は、ほかの部品にもあるので、必ず枠の中に絞って探す。
const closeButtons = () => {
  const f = frameOf()
  return f === null ? [] : within(f).queryAllByRole('button', { name: '閉じる' })
}

async function expectTexts(expected: string[]): Promise<void> {
  // 失敗したとき、出ている文が読めるように、改行でつないだ文字で比べる。
  await waitFor(() => expect(noticeTexts().join('\n')).toBe(expected.join('\n')))
  expect(closeButtons()).toHaveLength(expected.length)
}

async function expectNoFrame(): Promise<void> {
  await settleFor(40)
  expect(frameOf()).toBeNull()
}

// 今出ている画面の見出し（S-05 の会話 7）。フォーカスの行き先。
const generalHeading = () => screen.getByRole('heading', { name: '# general' })

// ---- 返事を待つ失敗を作る（チャンネルから抜ける） ----

async function startLeave(s: S, conv: number): Promise<Pending> {
  if (currentLocation() !== `/w/3/c/${conv}`) {
    await pushTo(`/w/3/c/${conv}`)
  }
  const key = `POST /api/workspaces/3/conversations/${conv}/leave`
  const before = s.count(key)
  const p = pending()
  s.on(key, p.handler)
  const { user } = s
  await chooseLeave(user)
  await waitFor(() => expect(s.count(key)).toBe(before + 1))
  return p
}

async function resolveFail(p: Pending, reason: string): Promise<void> {
  await act(async () => {
    p.resolve(failWith(reason))
  })
}

// 会話 conv で抜ける → 全員のチャンネルへ移る → 失敗が届く。
async function failLeave(s: S, conv: number, reason: string): Promise<void> {
  const p = await startLeave(s, conv)
  await pushTo(E0)
  await resolveFail(p, reason)
}

const NOTICE_CONVS = [8, 9, 11, 12]

// 枠に n 件（新しい鍵 n 個）を作る。出ている文を返す。
async function makeNotices(s: S, n: number): Promise<string[]> {
  const texts: string[] = []
  for (let i = 0; i < n; i++) {
    const conv = NOTICE_CONVS[i] as number
    await failLeave(s, conv, REASON_A)
    texts.push(leaveText(conv, REASON_A))
  }
  if (n > 0) {
    await expectTexts(texts)
  } else {
    await expectNoFrame()
  }
  return texts
}

// 枠の中が縦に動かされたかを見るための見張り（jsdom は高さを持たない）。
function spyScroll(frame: HTMLElement): { moved: () => boolean } {
  const tops: number[] = []
  const intoView: Element[] = []
  const proto = Element.prototype as unknown as { scrollIntoView: () => void }
  proto.scrollIntoView = function (this: Element) {
    intoView.push(this)
  }
  for (const el of [frame, ...Array.from(frame.querySelectorAll<HTMLElement>('*'))]) {
    let top = 0
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 100 })
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v
        tops.push(v)
      },
    })
    ;(el as unknown as { scrollTo: (a: unknown) => void }).scrollTo = (a: unknown) => {
      const v = typeof a === 'number' ? a : ((a as { top?: number } | undefined)?.top ?? 0)
      top = v
      tops.push(v)
    }
  }
  return {
    moved: () => tops.some((v) => v >= 900) || intoView.some((el) => frame.contains(el)),
  }
}

// ---- 共通の枠の表（いまの枠 × 起きたこと）----

describe('共通の枠の表：失敗が届く（新しい鍵）', () => {
  it('共通の枠の表：失敗が届く（新しい鍵） × 空：枠を出して 1 件。フォーカスは動かさない', async () => {
    const s = open(E0)
    await expectNoFrame()
    const p = await startLeave(s, 8)
    await pushTo(E0)
    const focused = document.activeElement
    await resolveFail(p, REASON_A)
    await expectTexts([leaveText(8, REASON_A)])
    expect(screen.getByRole('region', { name: FRAME_NAME })).toBeInTheDocument()
    expect(document.activeElement).toBe(focused)
  })

  it('共通の枠の表：失敗が届く（新しい鍵） × 1 件：下に足す（並びは届いた順）', async () => {
    const s = open(E0)
    const first = await makeNotices(s, 1)
    await failLeave(s, 9, REASON_B)
    await expectTexts([...first, leaveText(9, REASON_B)])
  })

  it('共通の枠の表：失敗が届く（新しい鍵） × 2 件以上：下に足す（上限なし）。高さの上限を越えたら、枠の中だけいちばん下へ動かす。フォーカスは動かさない', async () => {
    const s = open(E0)
    const three = await makeNotices(s, 3)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    const spy = spyScroll(mustFrame())
    const focused = document.activeElement
    await resolveFail(p, REASON_B)
    await expectTexts([...three, leaveText(12, REASON_B)])
    expect(spy.moved()).toBe(true)
    expect(document.activeElement).toBe(focused)
  })
})

// 画面の CSS（文字のまま読む。高さの決まりを確かめるため）。
const indexCss = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

describe('枠の決まり：高さ', () => {
  // jsdom は CSS ファイルを読まないので、枠に付く名前（class）と、その名前の CSS の決まりを、ファイルの文字で確かめる。
  // 見えている高さは、ほかの画面と同じく --app-height（スマホのキーボードで縮む高さ。なければ 100vh）で決める。
  it('枠の決まり：枠の高さは、見えている高さの 30% までにして、越えたら枠の中を縦に動かせる', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    const frame = mustFrame()
    expect(frame.classList.contains('away-notices')).toBe(true)
    const rule = /\.away-notices\s*\{([^}]*)\}/.exec(indexCss)?.[1] ?? ''
    expect(rule).toMatch(/max-height:\s*calc\(var\(--app-height,\s*100vh\)\s*\*\s*0\.3\)/)
    expect(rule).toMatch(/overflow-y:\s*(auto|scroll)/)
  })
})

// 枠の決まりの箇条書き（表のマスではないが、設計書に書いてあるもの）。
describe('枠の決まり（箇条書き）', () => {
  const isAfter = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

  it('枠の決まり：置き場は「接続が切れています」の帯の下、画面の中身の上', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    await connect()
    act(() => {
      lastSocket().serverClose(1006)
    })
    const banner = await screen.findByText(/接続が切れています/)
    expect(isAfter(banner, mustFrame())).toBe(true)
    expect(isAfter(mustFrame(), generalHeading())).toBe(true)
  })

  it('枠の決まり：知らせは自動では消さない（閉じるまで残す）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = open(E0)
    await makeNotices(s, 1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * 60_000)
    })
    expect(noticeTexts()).toHaveLength(1)
  })

  it('枠の決まり：チャンネル名・サーバーの理由は、文字のまま出す（HTML にしない）。長い文・絵文字は切らない', async () => {
    const s = open(E0)
    const reason = `<b>太字</b><img src=x onerror=alert(1)> 😀${'とても長い理由。'.repeat(40)}`
    await failLeave(s, 8, reason)
    await expectTexts([leaveText(8, reason)])
    expect(within(mustFrame()).queryByText('太字', { selector: 'b' })).toBeNull()
    expect(mustFrame().querySelector('b, img')).toBeNull()
  })

  it('枠の決まり：失敗のあとの後始末（理由に合わせた一覧の読み直し）は、画面ごと移ったあとでも必ず動かす（Q-343）', async () => {
    const { s, p } = await pressLeave8()
    await pushTo(E0)
    await settleFor(40)
    const before = s.count('GET /api/workspaces/3')
    s.mw.deleteChannel(8)
    await reply(p, json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' }))
    await waitFor(() => expect(s.count('GET /api/workspaces/3')).toBeGreaterThan(before))
  })
})

describe('共通の枠の表：失敗が届く（同じ鍵）', () => {
  it('共通の枠の表：失敗が届く（同じ鍵） × 1 件：頼み直した時に前の文を消し、新しい文を出す（L-191 の T3。前は、文だけ差しかえていた）', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    const p = await startLeave(s, 8)
    await pushTo(E0)
    await expectNoFrame()
    const focused = document.activeElement
    await resolveFail(p, REASON_B)
    await expectTexts([leaveText(8, REASON_B)])
    expect(document.activeElement).toBe(focused)
  })

  it('共通の枠の表：失敗が届く（同じ鍵） × 2 件以上：前の文を消し、新しい文を終わりに足す。ほかの文とフォーカスは変えない（L-191 の T3）', async () => {
    const s = open(E0)
    const two = await makeNotices(s, 2)
    const p = await startLeave(s, 8)
    await pushTo(E0)
    await expectTexts([two[1] as string])
    const button = closeButtons()[0] as HTMLElement
    act(() => {
      button.focus()
    })
    await resolveFail(p, REASON_B)
    await expectTexts([two[1] as string, leaveText(8, REASON_B)])
    expect(document.activeElement).toBe(button)
  })
})

describe('共通の枠の表：「閉じる」を押す', () => {
  it('共通の枠の表：「閉じる」を押す × 1 件：消して、枠ごとなくす。フォーカスは見出しへ', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    await s.user.click(closeButtons()[0] as HTMLElement)
    await waitFor(() => expect(frameOf()).toBeNull())
    await waitFor(() => expect(generalHeading()).toHaveFocus())
  })

  it('共通の枠の表：「閉じる」を押す × 2 件以上：その 1 件だけ消す。フォーカスは見出しへ', async () => {
    const s = open(E0)
    const two = await makeNotices(s, 2)
    await s.user.click(closeButtons()[0] as HTMLElement)
    await expectTexts([two[1] as string])
    await waitFor(() => expect(generalHeading()).toHaveFocus())
  })
})

describe('共通の枠の表：「閉じる」をすばやく 2 回押す', () => {
  it('共通の枠の表：「閉じる」をすばやく 2 回押す × 1 件：1 回目で消える。2 回目は押せない（ボタンがもうない）', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    const button = closeButtons()[0] as HTMLElement
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(frameOf()).toBeNull())
    expect(button.isConnected).toBe(false)
  })

  it('共通の枠の表：「閉じる」をすばやく 2 回押す × 2 件以上：同左（次の 1 件は消さない）', async () => {
    const s = open(E0)
    const two = await makeNotices(s, 2)
    const button = closeButtons()[0] as HTMLElement
    fireEvent.click(button)
    fireEvent.click(button)
    await expectTexts([two[1] as string])
  })
})

// 同じ人のまま画面ごと移る：行き先ごとに 1 行（画面設計書 4.8 の共通の枠の表。2026-12-17 に行き先を 1 行ずつに分けた）。
// 移った先の画面が本当に出たか（目印）も見る。目印がないと、移れずに元の画面のまま「残った」と見まちがえる。
type Move = { path: string; landmark: () => Promise<unknown>; prepare?: (s: S) => void }
const MOVE_TO: Record<string, Move> = {
  // 失敗した相手（会話 8・9・11・12）でない会話へ移る。相手の会話へ戻ると、そのボタンのそばに出る（L-191 の T9。failureList.matrix の表 2・3）。
  sameWorkspace: { path: '/w/3/c/10', landmark: () => screen.findByRole('heading', { name: '# lounge' }) },
  otherWorkspace: { path: '/w/4/c/30', landmark: () => waitFor(() => expect(currentLocation()).toBe('/w/4/c/30')) },
  newWorkspace: { path: '/workspaces/new', landmark: () => screen.findByRole('button', { name: '作る' }) },
  settings: { path: '/w/3/settings', landmark: () => screen.findByRole('heading', { name: '開発チーム の設定' }) },
  me: { path: '/me', landmark: () => screen.findByRole('heading', { name: '自分の設定' }) },
  home: { path: '/', landmark: () => waitFor(() => expect(currentLocation()).not.toBe('/')) },
  notFound: { path: '/w/3/c/xyz', landmark: () => screen.findByText('見つかりません。') },
  invite: {
    path: `/invite/${TOKEN}`,
    landmark: () => screen.findByText('『開発チーム』に参加しますか？'),
    prepare: (s) => s.on(`GET /api/invites/${TOKEN}`, () => json(200, { workspace_name: '開発チーム', status: 'joinable' })),
  },
}

async function moveKeeps(name: keyof typeof MOVE_TO, n: number): Promise<void> {
  const move = MOVE_TO[name] as Move
  const s = open(E0, { world: { owner: true } })
  const texts = await makeNotices(s, n)
  move.prepare?.(s)
  await pushTo(move.path)
  await move.landmark()
  await settleFor(40)
  if (n === 0) {
    expect(frameOf(), `${move.path} で枠が出てしまった`).toBeNull()
  } else {
    expect(noticeTexts(), `${move.path} で知らせが変わった`).toEqual(texts)
  }
}

describe('共通の枠の表：同じ人のまま、画面ごと移る（行き先ごと）', () => {
  it('共通の枠の表：同じ人のまま、同じワークスペースの別の会話へ移る × 空：何もしない', () => moveKeeps('sameWorkspace', 0))
  it('共通の枠の表：同じ人のまま、同じワークスペースの別の会話へ移る × 1 件：残す', () => moveKeeps('sameWorkspace', 1))
  it('共通の枠の表：同じ人のまま、同じワークスペースの別の会話へ移る × 2 件以上：残す', () => moveKeeps('sameWorkspace', 2))
  it('共通の枠の表：同じ人のまま、別のワークスペースへ移る × 空：何もしない', () => moveKeeps('otherWorkspace', 0))
  it('共通の枠の表：同じ人のまま、別のワークスペースへ移る × 1 件：残す', () => moveKeeps('otherWorkspace', 1))
  it('共通の枠の表：同じ人のまま、別のワークスペースへ移る × 2 件以上：残す', () => moveKeeps('otherWorkspace', 2))
  it('共通の枠の表：同じ人のまま、ワークスペースを作る画面へ移る × 空：何もしない', () => moveKeeps('newWorkspace', 0))
  it('共通の枠の表：同じ人のまま、ワークスペースを作る画面へ移る × 1 件：残す', () => moveKeeps('newWorkspace', 1))
  it('共通の枠の表：同じ人のまま、ワークスペースを作る画面へ移る × 2 件以上：残す', () => moveKeeps('newWorkspace', 2))
  it('共通の枠の表：同じ人のまま、設定の画面へ移る × 空：何もしない', () => moveKeeps('settings', 0))
  it('共通の枠の表：同じ人のまま、設定の画面へ移る × 1 件：残す', () => moveKeeps('settings', 1))
  it('共通の枠の表：同じ人のまま、設定の画面へ移る × 2 件以上：残す', () => moveKeeps('settings', 2))
  it('共通の枠の表：同じ人のまま、自分の画面へ移る × 空：何もしない', () => moveKeeps('me', 0))
  it('共通の枠の表：同じ人のまま、自分の画面へ移る × 1 件：残す', () => moveKeeps('me', 1))
  it('共通の枠の表：同じ人のまま、自分の画面へ移る × 2 件以上：残す', () => moveKeeps('me', 2))
  it('共通の枠の表：同じ人のまま、最初の画面へ移る × 空：何もしない', () => moveKeeps('home', 0))
  it('共通の枠の表：同じ人のまま、最初の画面へ移る × 1 件：残す', () => moveKeeps('home', 1))
  it('共通の枠の表：同じ人のまま、最初の画面へ移る × 2 件以上：残す', () => moveKeeps('home', 2))
  it('共通の枠の表：同じ人のまま、「見つかりません」へ移る × 空：何もしない', () => moveKeeps('notFound', 0))
  it('共通の枠の表：同じ人のまま、「見つかりません」へ移る × 1 件：残す', () => moveKeeps('notFound', 1))
  it('共通の枠の表：同じ人のまま、「見つかりません」へ移る × 2 件以上：残す', () => moveKeeps('notFound', 2))
  it('共通の枠の表：同じ人のまま、招待リンクの画面へ移る × 空：何もしない', () => moveKeeps('invite', 0))
  it('共通の枠の表：同じ人のまま、招待リンクの画面へ移る × 1 件：残す', () => moveKeeps('invite', 1))
  it('共通の枠の表：同じ人のまま、招待リンクの画面へ移る × 2 件以上：残す', () => moveKeeps('invite', 2))
})

describe('共通の枠の表：幅が変わる', () => {
  async function widths(s: S, expected: string[]): Promise<void> {
    await s.vp.setNarrow(true)
    await settleFor(40)
    if (expected.length === 0) {
      expect(frameOf()).toBeNull()
    } else {
      expect(noticeTexts()).toEqual(expected)
    }
    await s.vp.setNarrow(false)
    await settleFor(40)
    if (expected.length === 0) {
      expect(frameOf()).toBeNull()
    } else {
      expect(noticeTexts()).toEqual(expected)
    }
  }

  it('共通の枠の表：幅が変わる × 空：何もしない', async () => {
    const s = open(E0)
    await widths(s, [])
  })

  it('共通の枠の表：幅が変わる × 1 件：残す（中身・順番を変えない）', async () => {
    const s = open(E0)
    await widths(s, await makeNotices(s, 1))
  })

  it('共通の枠の表：幅が変わる × 2 件以上：残す（中身・順番を変えない）', async () => {
    const s = open(E0)
    await widths(s, await makeNotices(s, 2))
  })
})

describe('共通の枠の表：つながり直し・定期的な読み直し', () => {
  // 線が切れて、つながり直す（hello が来る）・このタブに戻る・「channels」の知らせによる一覧の読み直し。
  async function reconnect(expected: string[]): Promise<void> {
    await connect()
    act(() => {
      lastSocket().serverClose()
    })
    await settleFor(40)
    // つなぎ直しの待ちを飛ばして、新しい線を作らせる。
    act(() => void window.dispatchEvent(new Event('online')))
    await act(async () => {
      lastSocket().serverHello()
    })
    await returnToTab()
    act(() => {
      lastSocket().serverSend({ type: 'channels', workspace_id: 3 })
    })
    await settleFor(60)
    if (expected.length === 0) {
      expect(frameOf()).toBeNull()
    } else {
      expect(noticeTexts()).toEqual(expected)
    }
  }

  it('共通の枠の表：つながり直し・定期的な読み直し × 空：何もしない', async () => {
    open(E0)
    await reconnect([])
  })

  it('共通の枠の表：つながり直し・定期的な読み直し × 1 件：残す', async () => {
    const s = open(E0)
    await reconnect(await makeNotices(s, 1))
  })

  it('共通の枠の表：つながり直し・定期的な読み直し × 2 件以上：残す', async () => {
    const s = open(E0)
    await reconnect(await makeNotices(s, 2))
  })
})

describe('共通の枠の表：自分のプロフィールを変えた（人の番号は同じ）', () => {
  const PROFILE = { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 }

  // 自分の設定でプロフィールを変えて保存する（成功）。外側は作り直されない。
  async function saveProfile(s: S, expected: string[]): Promise<void> {
    let name = '山田 太郎'
    s.on('GET /api/me', () => json(200, { user: { ...taro, display_name: name } }))
    s.on('GET /api/me/profile', () => json(200, { ...PROFILE, display_name: name }))
    s.on('POST /api/me/profile', (body) => {
      name = (body as { display_name?: string }).display_name ?? name
      return json(200, { ...PROFILE, display_name: name, version: 2 })
    })
    await pushTo('/me')
    const heading = await screen.findByRole('heading', { name: 'プロフィール' })
    const section = heading.closest('section') as HTMLElement
    const box = await within(section).findByRole('textbox', { name: '表示名' })
    await s.user.clear(box)
    await s.user.type(box, '山田 新太郎')
    await s.user.click(within(section).getByRole('button', { name: /^保存(する|しています…)$/ }))
    await waitFor(() => expect(s.count('POST /api/me/profile')).toBe(1))
    await settleFor(60)
    // 保存の結果が終わりに足されるだけで、前からある物は、並びも中身も変わらない。
    expect(noticeTexts()).toEqual([...expected, 'プロフィールを保存しました。'])
  }

  it('共通の枠の表：自分のプロフィールを変えた × 空：保存の結果だけ', async () => {
    const s = open(E0)
    await saveProfile(s, [])
  })

  it('共通の枠の表：自分のプロフィールを変えた × 1 件：残す（外側を作り直さない）', async () => {
    const s = open(E0)
    await saveProfile(s, await makeNotices(s, 1))
  })

  it('共通の枠の表：自分のプロフィールを変えた × 2 件以上：同左', async () => {
    const s = open(E0)
    await saveProfile(s, await makeNotices(s, 2))
  })
})

describe('共通の枠の表：読み込み直す', () => {
  it('共通の枠の表：読み込み直す × 空：何もしない', async () => {
    open(E0)
    reloadWith([nowEntry()])
    await screen.findByRole('heading', { name: '# general' })
    await expectNoFrame()
  })

  it('共通の枠の表：読み込み直す × 1 件：消える', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    reloadWith([nowEntry()])
    await screen.findByRole('heading', { name: '# general' })
    await expectNoFrame()
  })

  it('共通の枠の表：読み込み直す × 2 件以上：消える', async () => {
    const s = open(E0)
    await makeNotices(s, 2)
    reloadWith([nowEntry()])
    await screen.findByRole('heading', { name: '# general' })
    await expectNoFrame()
  })
})

// ---- ログアウト・ログイン切れ・別の人 ----

async function fillLogin(s: S, id = 'taro'): Promise<void> {
  await s.user.type(await screen.findByLabelText('ユーザー ID'), id)
  await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
}

function logoutLayer(s: S): void {
  s.on('POST /api/logout', () => {
    s.mw.expireLogin()
    return noContent()
  })
}

describe('共通の枠の表：自分でログアウト（このタブ・ほかのタブ）', () => {
  async function logoutHere(s: S): Promise<void> {
    logoutLayer(s)
    await pushTo('/me')
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  }

  async function logoutElsewhere(s: S): Promise<void> {
    await settleFor(40)
    s.mw.expireLogin()
    simulateLogoutInOtherTab(1)
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  }

  it.each([
    ['このタブ', logoutHere],
    ['ほかのタブ', logoutElsewhere],
  ])('共通の枠の表：自分でログアウト × 空（%s）：何もしない', async (_name, how) => {
    const s = open(E0)
    await how(s)
    await expectNoFrame()
  })

  it.each([
    ['このタブ', logoutHere],
    ['ほかのタブ', logoutElsewhere],
  ])('共通の枠の表：自分でログアウト × 1 件（%s）：消える（Q-67）', async (_name, how) => {
    const s = open(E0)
    await makeNotices(s, 1)
    await how(s)
    await expectNoFrame()
  })

  it.each([
    ['このタブ', logoutHere],
    ['ほかのタブ', logoutElsewhere],
  ])('共通の枠の表：自分でログアウト × 2 件以上（%s）：消える（Q-67）', async (_name, how) => {
    const s = open(E0)
    await makeNotices(s, 2)
    await how(s)
    await expectNoFrame()
  })
})

describe('共通の枠の表：ログインが切れて、ログインの画面へ移った', () => {
  async function expire(s: S): Promise<void> {
    s.mw.expireLogin()
    await returnToTab()
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await expectNoFrame()
    // 同じ人がログインし直しても、戻さない。
    await fillLogin(s)
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await expectNoFrame()
  }

  it('共通の枠の表：ログインが切れて、ログインの画面へ移った × 空：何もしない', async () => {
    const s = open(E0)
    await expire(s)
  })

  it('共通の枠の表：ログインが切れて、ログインの画面へ移った × 1 件：消える。同じ人がログインし直しても戻さない', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    await expire(s)
  })

  it('共通の枠の表：ログインが切れて、ログインの画面へ移った × 2 件以上：消える。同じ人がログインし直しても戻さない', async () => {
    const s = open(E0)
    await makeNotices(s, 2)
    await expire(s)
  })
})

// 別の人に替わる：GET /api/me の答えを次郎にして、このタブに戻ったときに確かめ直させる。
async function switchPerson(s: S): Promise<void> {
  s.on('GET /api/me', () => json(200, { user: jiro }))
  await returnToTab()
  await screen.findByRole('link', { name: '自分の設定（鈴木 次郎）' })
}

describe('共通の枠の表：ほかのタブで別の人がログインし、画面が作り直された', () => {
  it('共通の枠の表：ほかのタブで別の人がログインし、画面が作り直された × 空：何もしない', async () => {
    const s = open(E0)
    await switchPerson(s)
    await expectNoFrame()
  })

  it('共通の枠の表：ほかのタブで別の人がログインし、画面が作り直された × 1 件：捨てる（Q-340）', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    await switchPerson(s)
    await expectNoFrame()
  })

  it('共通の枠の表：ほかのタブで別の人がログインし、画面が作り直された × 2 件以上：捨てる（Q-340）', async () => {
    const s = open(E0)
    await makeNotices(s, 2)
    await switchPerson(s)
    await expectNoFrame()
  })
})

describe('共通の枠の表：前の人の返事が、別の人に替わったあとに届く', () => {
  async function lateReply(s: S, before: number): Promise<void> {
    await makeNotices(s, before)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await switchPerson(s)
    await resolveFail(p, REASON_B)
    await expectNoFrame()
  }

  it('共通の枠の表：前の人の返事が、別の人に替わったあとに届く × 空：出さない（Q-340）', async () => {
    await lateReply(open(E0), 0)
  })

  it('共通の枠の表：前の人の返事が、別の人に替わったあとに届く × 1 件：出さない（Q-340）', async () => {
    await lateReply(open(E0), 1)
  })

  it('共通の枠の表：前の人の返事が、別の人に替わったあとに届く × 2 件以上：出さない（Q-340）', async () => {
    await lateReply(open(E0), 2)
  })
})

// 返事を待つ間にログインが切れて、同じ人がログインし直す（Q-1107）。
async function expireAndBack(s: S): Promise<void> {
  s.mw.expireLogin()
  await returnToTab()
  await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  await fillLogin(s)
  await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
  await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
}

describe('共通の枠の表：切れる前に頼んだ分の返事が、同じ人がログインし直したあとに届く（Q-1107）', () => {
  const noticeAlerts = () => within(mustFrame()).getAllByRole('alert').map((e) => e.textContent)

  it('共通の枠の表：切れる前に頼んだ分の失敗が、同じ人がログインし直したあとに届く（Q-1107。どの操作でも同じ） × 空：失敗は、届いた時に枠に出して読み上げる', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireAndBack(s)
    await expectNoFrame()
    await resolveFail(p, REASON_A)
    await expectTexts([leaveText(12, REASON_A)])
    expect(noticeAlerts()).toHaveLength(1)
  })

  it('切れる前に 1 件出ていた：前の文は戻さず、いま届いた失敗だけを出す', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireAndBack(s)
    await resolveFail(p, REASON_B)
    await expectTexts([leaveText(12, REASON_B)])
  })

  const lateAfterBack = async (n: number) => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireAndBack(s)
    const texts = await makeNotices(s, n)
    await resolveFail(p, REASON_B)
    await expectTexts([...texts, leaveText(12, REASON_B)])
  }
  it('共通の枠の表：切れる前に頼んだ分の失敗が、同じ人がログインし直したあとに届く（Q-1107。どの操作でも同じ） × 1 件：終わりに足す', () => lateAfterBack(1))
  it('共通の枠の表：切れる前に頼んだ分の失敗が、同じ人がログインし直したあとに届く（Q-1107。どの操作でも同じ） × 2 件以上：終わりに足す', () => lateAfterBack(2))

  it('2 回切れて 2 回入り直しても、出す', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireAndBack(s)
    await expireAndBack(s)
    await resolveFail(p, REASON_A)
    await expectTexts([leaveText(12, REASON_A)])
  })

  it('成功：何も出さない', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireAndBack(s)
    await act(async () => p.resolve(noContent()))
    await settleFor(60)
    await expectNoFrame()
  })

  it('返事が「ログインが切れている」（切れていた間の返事が遅れた）：出して、確かめ直した理由に替わる', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireAndBack(s)
    await act(async () => p.resolve(json(401, { code: 'unauthenticated', message: 'ログインしてください' })))
    await expectTexts([leaveText(12, LOGIN_LOST)])
  })

  const lateAfterLogout = async (n: number) => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    logoutLayer(s)
    await pushTo('/me')
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await fillLogin(s)
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    // ログアウトのあとは最初の画面に入り、そこから前に見ていた会話へ移る。移り終わる前に次へ進むと、その移動に上書きされる。
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/\d+$/))
    const texts = await makeNotices(s, n)
    await resolveFail(p, REASON_A)
    await settleFor(60)
    if (n === 0) await expectNoFrame()
    else await expectTexts(texts)
  }
  it('共通の枠の表：切れる前に頼んだ分の失敗が、間に自分でログアウトして入り直したあとに届く × 空：出さない（Q-67）', () => lateAfterLogout(0))
  it('共通の枠の表：切れる前に頼んだ分の失敗が、間に自分でログアウトして入り直したあとに届く × 1 件：出さない（Q-67）', () => lateAfterLogout(1))
  it('共通の枠の表：切れる前に頼んだ分の失敗が、間に自分でログアウトして入り直したあとに届く × 2 件以上：出さない（Q-67）', () => lateAfterLogout(2))

  it('間に別の人が入っていた：その人には出さず、戻った同じ人には、あとから届いた分を出す（Q-340）', async () => {
    const s = open(E0)
    const [p, q] = [await startLeave(s, 12), await startLeave(s, 8)]
    await pushTo(E0)
    await switchPerson(s)
    await resolveFail(p, REASON_A)
    await expectNoFrame()
    s.on('GET /api/me', () => json(200, { user: taro }))
    await returnToTab()
    await screen.findByRole('link', { name: '自分の設定（山田 太郎）' })
    await expectNoFrame()
    await resolveFail(q, REASON_B)
    await expectTexts([leaveText(8, REASON_B)])
  })
})

describe('共通の枠の表：ログインの画面にいる間に、切れる前に頼んだ分の返事が届く（Q-1110）', () => {
  const noticeAlerts = () => within(mustFrame()).getAllByRole('alert').map((e) => e.textContent)
  // ログインが切れて、ログインの画面にいる。
  const expireNow = async (s: S) => {
    s.mw.expireLogin()
    await returnToTab()
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  }
  const comeBack = async (s: S, id = 'taro') => {
    await fillLogin(s, id)
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
  }
  const failAtLogin = async (n: number) => {
    const s = open(E0)
    await makeNotices(s, n)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireNow(s)
    await resolveFail(p, REASON_B)
    // ログインの画面には出さない。
    await expectNoFrame()
    await comeBack(s)
    await expectTexts([leaveText(12, REASON_B)])
    expect(noticeAlerts()).toHaveLength(1)
  }
  it('共通の枠の表：ログインの画面にいる間に、切れる前に頼んだ分の失敗が届き、同じ人がログインし直した（Q-1110。どの操作でも同じ） × 空：入り直した時に枠に出して読み上げる', () => failAtLogin(0))
  it('共通の枠の表：ログインの画面にいる間に、切れる前に頼んだ分の失敗が届き、同じ人がログインし直した（Q-1110。どの操作でも同じ） × 1 件：前の文は戻さず、届いた分だけを出す', () => failAtLogin(1))
  it('共通の枠の表：ログインの画面にいる間に、切れる前に頼んだ分の失敗が届き、同じ人がログインし直した（Q-1110。どの操作でも同じ） × 2 件以上：前の文は戻さず、届いた分だけを出す', () => failAtLogin(2))

  it('2 件届いたら、届いた順に並ぶ。入り直したあとに届いた分は、その下に足す', async () => {
    const s = open(E0)
    const ps = [await startLeave(s, 12), await startLeave(s, 8), await startLeave(s, 9)]
    await pushTo(E0)
    await expireNow(s)
    await resolveFail(ps[1] as Pending, REASON_A)
    await resolveFail(ps[0] as Pending, REASON_B)
    await comeBack(s)
    await expectTexts([leaveText(8, REASON_A), leaveText(12, REASON_B)])
    await resolveFail(ps[2] as Pending, REASON_A)
    await expectTexts([leaveText(8, REASON_A), leaveText(12, REASON_B), leaveText(9, REASON_A)])
  })

  it('出した文は「閉じる」で消え、もう一度切れて入り直しても戻らない', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireNow(s)
    await resolveFail(p, REASON_A)
    await comeBack(s)
    await expectTexts([leaveText(12, REASON_A)])
    await settleFor(600)
    await s.user.click(closeButtons()[0] as HTMLElement)
    await expectNoFrame()
    await expireNow(s)
    await comeBack(s)
    await expectNoFrame()
  })

  it('2 回目に切れたログインの画面で届いても、出す', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireAndBack(s)
    await expireNow(s)
    await resolveFail(p, REASON_A)
    await comeBack(s)
    await expectTexts([leaveText(12, REASON_A)])
  })

  it('成功が届いた：何も出さない', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireNow(s)
    await act(async () => p.resolve(noContent()))
    await comeBack(s)
    await expectNoFrame()
  })

  it('返事が「ログインが切れている」：入り直した人に「ログインし直してください」とは言わず、確かめられなかった、と出す（Q-1111 と同じ文）', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireNow(s)
    await act(async () => p.resolve(json(401, { code: 'unauthenticated', message: 'ログインしてください' })))
    await settleFor(60)
    await comeBack(s)
    await expectTexts([leaveText(12, LOGIN_LOST)])
  })

  it('自分でログアウトした画面にいる間に届いた：入り直しても出さない（Q-67）', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    logoutLayer(s)
    await pushTo('/me')
    await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await resolveFail(p, REASON_A)
    await comeBack(s)
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/\d+$/))
    await expectNoFrame()
  })

  it('ログインの画面にいる間に、ほかのタブでログアウトした：入り直しても出さない（Q-67）', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireNow(s)
    await resolveFail(p, REASON_A)
    simulateLogoutInOtherTab(1)
    await comeBack(s)
    await settleFor(60)
    await expectNoFrame()
  })

  it('別の人が入った：その人にも、あとで戻った元の人にも出さない（Q-340）', async () => {
    const s = open(E0)
    const p = await startLeave(s, 12)
    await pushTo(E0)
    await expireNow(s)
    await resolveFail(p, REASON_A)
    s.on('POST /api/login', () => {
      s.mw.loggedIn = true
      return json(200, { user: jiro })
    })
    s.on('GET /api/me', () => json(200, { user: jiro }))
    await comeBack(s, 'jiro')
    await screen.findByRole('link', { name: '自分の設定（鈴木 次郎）' })
    await expectNoFrame()
    s.on('GET /api/me', () => json(200, { user: taro }))
    await returnToTab()
    await screen.findByRole('link', { name: '自分の設定（山田 太郎）' })
    await expectNoFrame()
  })
})

describe('共通の枠の表：ログイン前の画面の枠に知らせがあるまま、ログインできた', () => {
  // ログインの返事を待つ間に「登録」の画面へ移り、失敗が届く → 登録の返事を待つ間に「ログイン」の画面へ移り、失敗が届く。
  async function loggedOutWithNotices(n: number): Promise<S> {
    const s = open('/login', { world: { loggedIn: false } })
    const texts: string[] = []
    if (n >= 1) {
      const p = pending()
      s.on('POST /api/login', p.handler)
      await fillLogin(s)
      await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
      await waitFor(() => expect(s.count('POST /api/login')).toBe(1))
      await pushTo('/signup')
      await act(async () => {
        p.resolve(failWith(REASON_A))
      })
      texts.push(`ログインできませんでした。${REASON_A}`)
      await expectTexts(texts)
    }
    if (n >= 2) {
      const q = pending()
      s.on('POST /api/signup', q.handler)
      await s.user.type(await screen.findByLabelText('ユーザー ID'), 'hanako')
      await s.user.type(screen.getByLabelText('表示名'), '花子')
      await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
      await s.user.click(screen.getByRole('button', { name: '登録する' }))
      await waitFor(() => expect(s.count('POST /api/signup')).toBe(1))
      await pushTo('/login')
      await act(async () => {
        q.resolve(failWith(REASON_B))
      })
      texts.push(`登録できませんでした。${REASON_B}`)
      await expectTexts(texts)
    }
    return s
  }

  async function loginOk(s: S): Promise<void> {
    s.on('POST /api/login', () => {
      s.mw.loggedIn = true
      return json(200, { user: taro })
    })
    await waitFor(() => expect(currentLocation()).toMatch(/^\/(login|signup)/))
    if (currentLocation().startsWith('/signup')) {
      await pushTo('/login')
    }
    const id = screen.queryByLabelText('ユーザー ID') as HTMLInputElement | null
    if (id !== null && id.value === '') {
      await fillLogin(s)
    } else if (id === null) {
      await fillLogin(s)
    }
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/(login|signup)/))
    await expectNoFrame()
  }

  it('共通の枠の表：ログイン前の画面の枠に知らせがあるまま、ログインできた × 空：何もしない', async () => {
    await loginOk(await loggedOutWithNotices(0))
  })

  it('共通の枠の表：ログイン前の画面の枠に知らせがあるまま、ログインできた × 1 件：捨てる（Q-340 と同じ考え）', async () => {
    await loginOk(await loggedOutWithNotices(1))
  })

  it('共通の枠の表：ログイン前の画面の枠に知らせがあるまま、ログインできた × 2 件以上：捨てる', async () => {
    await loginOk(await loggedOutWithNotices(2))
  })
})

describe('共通の枠の表：窓の形の確かめを開いている', () => {
  // 会話 20（DM）の自分のメッセージの「削除」の確かめ（alertdialog）を開く。
  // 失敗した相手の会話（8・9）では、文が枠ではなくボタンのそばに出るので（L-191 の T9）、ほかの会話で開く。
  async function openConfirm(s: S): Promise<HTMLElement> {
    await pushTo('/w/3/c/20')
    const row = (await screen.findAllByRole('listitem')).find((li) => (li.textContent ?? '').includes('自分の本文')) as HTMLElement
    await s.user.hover(row)
    await s.user.click(await within(row).findByRole('button', { name: '削除' }))
    return screen.findByRole('alertdialog')
  }

  it('共通の枠の表：窓の形の確かめを開いている × 空：何もしない', async () => {
    const s = open(E0)
    await openConfirm(s)
    expect(frameOf()).toBeNull()
    await s.user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'やめる' }))
    await expectNoFrame()
  })

  it('共通の枠の表：窓の形の確かめを開いている × 1 件：枠は窓の後ろで inert。閉じたら押せる', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    const dialog = await openConfirm(s)
    expect(mustFrame().closest('[inert]')).not.toBeNull()
    await s.user.click(within(dialog).getByRole('button', { name: 'やめる' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mustFrame().closest('[inert]')).toBeNull()
    await s.user.click(closeButtons()[0] as HTMLElement)
    await waitFor(() => expect(frameOf()).toBeNull())
  })

  it('共通の枠の表：窓の形の確かめを開いている × 2 件以上：枠は窓の後ろで inert。閉じたら押せる', async () => {
    const s = open(E0)
    await makeNotices(s, 2)
    const dialog = await openConfirm(s)
    expect(mustFrame().closest('[inert]')).not.toBeNull()
    await s.user.click(within(dialog).getByRole('button', { name: 'やめる' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mustFrame().closest('[inert]')).toBeNull()
    await s.user.click(closeButtons()[0] as HTMLElement)
    await waitFor(() => expect(noticeTexts()).toHaveLength(1))
  })
})

// ---- 返事の結果ごとの決まり ----
// 代表の操作は「チャンネルから抜ける」（会話 8）。画面がまだその場所にある＝会話 8 のまま。移ったあと＝全員のチャンネル（会話 7）へ移った。

const LEAVE_8 = 'POST /api/workspaces/3/conversations/8/leave'

type Stage = { s: S; p: Pending }

// 会話 8 で「抜ける」を押して、返事を待たせる。
async function pressLeave8(opts: OpenOpts = {}): Promise<Stage> {
  const s = open('/w/3/c/8', opts)
  const p = pending()
  s.on(LEAVE_8, p.handler)
  await chooseLeave(s.user)
  await waitFor(() => expect(s.count(LEAVE_8)).toBe(1))
  return { s, p }
}

async function reply(p: Pending, res: Response): Promise<void> {
  await act(async () => {
    p.resolve(res)
  })
}

describe('返事の結果ごとの決まり：成功', () => {
  it('返事の結果ごとの決まり：成功 × 画面がまだその場所にある：今までどおり（画面の中で結果を出す）', async () => {
    const { s, p } = await pressLeave8()
    // 本物のサーバーと同じく、抜けたあとはチャンネルに入っていない人になる（一覧を読み直すと「入っていない」と返る）。
    s.mw.w.channels = s.mw.w.channels.map((c) => (c.id === 8 ? { ...c, joined: false } : c))
    await reply(p, json(200, {}))
    expect(await screen.findByRole('button', { name: '参加する' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(frameOf()).toBeNull()
    expect(s.count(LEAVE_8)).toBe(1)
  })

  it('返事の結果ごとの決まり：成功 × 画面ごと移ったあと：画面もフォーカスも動かさない。一覧の表示だけ直す', async () => {
    const { p } = await pressLeave8()
    await pushTo(E0)
    const focused = document.activeElement
    await reply(p, json(200, {}))
    await settleFor(60)
    await waitFor(() => expect(currentLocation()).toBe(E0))
    expect(document.activeElement).toBe(focused)
    expect(frameOf()).toBeNull()
  })
})

describe('返事の結果ごとの決まり：失敗（サーバーの理由あり）', () => {
  it('返事の結果ごとの決まり：失敗（サーバーの理由あり） × 画面がまだその場所にある：抜けるの失敗は、いつも枠に出す（Q-1036）', async () => {
    const { p } = await pressLeave8()
    await reply(p, failWith(REASON_A))
    await expectTexts([leaveText(8, REASON_A)])
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('返事の結果ごとの決まり：失敗（サーバーの理由あり） × 画面ごと移ったあと：共通の枠に、操作の表の文で出す。後ろはサーバーの理由', async () => {
    const { p } = await pressLeave8()
    await pushTo(E0)
    await reply(p, failWith(REASON_A))
    await expectTexts([leaveText(8, REASON_A)])
  })
})

describe('返事の結果ごとの決まり：届かない・20 秒返事がない・サーバーの中の失敗', () => {
  const cases: [string, Handler, string][] = [
    ['届かない', networkDown, NETWORK],
    ['サーバーの中の失敗', () => server500(), GENERIC],
  ]

  it.each(cases)('返事の結果ごとの決まり：%s × 画面がまだその場所にある：枠に出す（Q-1036）', async (_name, handler, reason) => {
    const s = open('/w/3/c/8')
    s.on(LEAVE_8, handler)
    await chooseLeave(s.user)
    await waitFor(() => expect(s.count(LEAVE_8)).toBe(1))
    await expectTexts([leaveText(8, reason)])
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(queryChannelDots()).toBeInTheDocument()
  })

  it.each(cases)('返事の結果ごとの決まり：%s × 画面ごと移ったあと：共通の枠に出す。後ろは理由ごとの文（L-191 の T6。自動では送り直さない）', async (_name, handler, reason) => {
    const s = open('/w/3/c/8')
    // 離れたあとで失敗が届く形にするため、合図があるまで待ってから、決めた失敗で答える。
    let fire: () => void = () => {}
    const gateOpen = new Promise<void>((resolve) => {
      fire = resolve
    })
    s.on(LEAVE_8, async (body, signal) => {
      await gateOpen
      return handler(body, signal)
    })
    await chooseLeave(s.user)
    await waitFor(() => expect(s.count(LEAVE_8)).toBe(1))
    await pushTo(E0)
    await act(async () => {
      fire()
    })
    await expectTexts([leaveText(8, reason)])
    await settleFor(40)
    expect(s.count(LEAVE_8)).toBe(1)
  })

  it('返事の結果ごとの決まり：20 秒返事がない × 画面がまだその場所にある：枠に出す（Q-1036）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = open('/w/3/c/8')
    // 抜ける頼みを受けた瞬間（＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
    // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
    s.on(LEAVE_8, freezing(hangUntilAbort))
    await findChannelDots()
    const clock = await freezeWhen(async () => {
      await chooseLeave(s.user)
      await waitFor(() => expect(s.count(LEAVE_8)).toBe(1))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    // 20 秒の 1ms 前は、まだ返事待ち（「抜けています…」）のまま（20 秒より早く切れる作りを見逃さない）。
    expect(queryChannelDots()).toHaveClass('is-leaving')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで切れて、「…」が元に戻る（時計を戻す前に見る）。
    expect(queryChannelDots()).not.toHaveClass('is-leaving')
    clock.resume()
    await expectTexts([leaveText(8, NETWORK)])
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(queryChannelDots()).toBeInTheDocument()
  })

  it('返事の結果ごとの決まり：20 秒返事がない × 画面ごと移ったあと：共通の枠に出す。後ろは「通信を確かめて、もう一度試してください。」（L-191 の T6）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const s = open('/w/3/c/8')
    // 上と同じ形で、頼みを受けた瞬間に印をつける。
    s.on(LEAVE_8, freezing(hangUntilAbort))
    await findChannelDots()
    const clock = await freezeWhen(async () => {
      await chooseLeave(s.user)
      await waitFor(() => expect(s.count(LEAVE_8)).toBe(1))
      await pushTo(E0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    // 20 秒の 1ms 前は、まだ何も出ない。
    expect(frameOf()).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで、共通の枠に出る（時計を戻す前に見る）。
    expect(noticeTexts()).toEqual([leaveText(8, NETWORK)])
    clock.resume()
    await expectTexts([leaveText(8, NETWORK)])
  })
})

describe('返事の結果ごとの決まり：ログイン切れ（確かめ直して、ログインの画面へ移った）', () => {
  const expired = (): Response => json(401, { code: 'unauthenticated', message: 'ログインしてください' })

  it('返事の結果ごとの決まり：ログイン切れ（ログインの画面へ） × 画面がまだその場所にある：今までどおり（ログインの画面へ）', async () => {
    const { s, p } = await pressLeave8()
    s.mw.expireLogin()
    await reply(p, expired())
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    expect(frameOf()).toBeNull()
  })

  it('返事の結果ごとの決まり：ログイン切れ（ログインの画面へ） × 画面ごと移ったあと：枠には出さない。ログインし直したあとも出さない', async () => {
    const { s, p } = await pressLeave8()
    await pushTo(E0)
    s.mw.expireLogin()
    await reply(p, expired())
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await expectNoFrame()
    await fillLogin(s)
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await expectNoFrame()
  })
})

describe('返事の結果ごとの決まり：ログイン切れ・別の人（確かめ直しても状態が変わらなかった）', () => {
  // 確かめ直し（GET /api/me）が届かない＝ログイン切れの返事。確かめ直しは同じ人のまま＝別の人の返事（409 user_changed）。
  const lost = { name: 'ログイン切れ', make: () => json(401, { code: 'unauthenticated', message: 'ログインしてください' }), reason: LOGIN_LOST }
  const changed = { name: '別の人', make: () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' }), reason: USER_CHANGED }

  for (const c of [lost, changed]) {
    it(`返事の結果ごとの決まり：ログイン切れ・別の人（変わらず）（${c.name}） × 画面がまだその場所にある：決めた文を枠に出す（Q-1036）`, async () => {
      const { s, p } = await pressLeave8()
      if (c.name === 'ログイン切れ') {
        s.on('GET /api/me', networkDown)
      }
      await reply(p, c.make())
      await expectTexts([leaveText(8, c.reason)])
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    })

    it(`返事の結果ごとの決まり：ログイン切れ・別の人（変わらず）（${c.name}） × 画面ごと移ったあと：共通の枠に出す。後ろは決めた文（確かめ直しの結果を待ってから決める）`, async () => {
      const { s, p } = await pressLeave8()
      await pushTo(E0)
      if (c.name === 'ログイン切れ') {
        s.on('GET /api/me', networkDown)
      }
      await reply(p, c.make())
      await expectTexts([leaveText(8, c.reason)])
    })
  }
})

describe('返事の結果ごとの決まり：別の人に替わって、外側が作り直された', () => {
  // 画面がまだその場所にある側は、設計書が（起きない：替わると部品ごと作り直される）と書いた。起きないマスの一覧を見る。
  it('返事の結果ごとの決まり：別の人に替わって、外側が作り直された × 画面ごと移ったあと：捨てる（Q-340）', async () => {
    const { s, p } = await pressLeave8()
    await pushTo(E0)
    await switchPerson(s)
    await reply(p, failWith(REASON_A))
    await expectNoFrame()
  })
})

// ---- 操作の表 ----

type Run = {
  s: S
  // 返事を待たせる呼び出し（METHOD URL）と、待たせた返事。
  key: string
  p: Pending
  // 操作を始める（返事を待つところまで）。
  start: () => Promise<void>
  // 画面ごと移る。
  leave: () => Promise<void>
  // 成功の返事。
  ok: () => Response
  // 枠に出る文（〇〇は理由）。
  text: (reason: string) => string
}

type Op = {
  name: string
  // DM があるときの言いかえ（会話が DM のとき、「#名前」を「〇〇さんとの DM」に替える）。
  hasDm?: boolean
  // 成功の行が設計書にないとき（②を書かない）。
  noSuccess?: boolean
  make: (dm: boolean) => Promise<Run>
}

const DM_NAME = '鈴木 次郎さんとの DM'

const fullMsg = (over: Record<string, unknown> = {}) => ({
  ...mk(4, taro),
  body: '自分の本文',
  change_seq: 1,
  parent_id: null,
  reply_count: 0,
  last_reply_at: null,
  reactions: [],
  attachments: [],
  mentions: [],
  mentions_channel: false,
  reply_mentions_me: false,
  ...over,
})

async function rowWith(text: string): Promise<HTMLElement> {
  return waitFor(() => {
    const hit = screen.getAllByRole('listitem').find((li) => (li.textContent ?? '').includes(text) && li.querySelector('time') !== null)
    if (hit === undefined) {
      throw new Error(`「${text}」の行がない`)
    }
    return hit
  })
}

// 会話の自分のメッセージ（会話 8 の 4 番・DM 20 の 4 番）を持つ画面を出す。
function conversationScene(dm: boolean, o: OpenOpts = {}): { s: S; conv: number; name: string; base: string } {
  const conv = dm ? 20 : 8
  const s = open(`/w/3/c/${conv}`, o)
  return { s, conv, name: dm ? DM_NAME : '#random', base: `/api/workspaces/3/conversations/${conv}` }
}

// 操作の部品を組み立てる手伝い。
function run(s: S, key: string, p: Pending, start: () => Promise<void>, ok: () => Response, text: (r: string) => string, leave?: () => Promise<void>): Run {
  s.on(key, p.handler)
  return { s, key, p, start, leave: leave ?? (() => pushTo(E0)), ok, text }
}

// 設定の画面（S-07）の手伝い。
const OWNER = { owner: true } satisfies MobileOptions
const memberList = [
  { id: 1, login_id: 'taro', display_name: '山田 太郎', is_owner: true },
  { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false },
  { id: 5, login_id: 'saburo', display_name: '佐藤 三郎', is_owner: false },
]
const inviteRow = { id: 1, token: TOKEN, expires_at: '2027-01-01T00:00:00.000Z', remaining_seconds: 604800 }

function innermostRow(name: string | RegExp, extra?: RegExp): HTMLElement {
  const re = typeof name === 'string' ? new RegExp(name) : name
  const rows = screen
    .getAllByRole('listitem')
    .filter((li) => re.test(li.textContent ?? '') && (extra === undefined || extra.test(li.textContent ?? '')))
    .filter((li) => within(li).queryAllByRole('listitem').length === 0)
  if (rows.length === 0) {
    throw new Error(`「${String(name)}」の行が見つかりません`)
  }
  return rows[0] as HTMLElement
}

// 確かめの文から、決める側のボタン（取り消す側「やめる」のすぐ前）を探して押す。
async function pressConfirmOk(s: S, text: string | RegExp, cancelLabel = 'やめる'): Promise<void> {
  const textNode = await screen.findByText(text)
  let node: HTMLElement | null = textNode
  while (node !== null) {
    const buttons = Array.from(node.querySelectorAll('button'))
    const cancel = buttons.findIndex((b) => b.textContent === cancelLabel)
    if (cancel > 0) {
      await s.user.click(buttons[cancel - 1] as HTMLElement)
      return
    }
    node = node.parentElement
  }
  throw new Error('確かめの行が見つかりません')
}

const SETTINGS_HANDLERS = (): Record<string, Handler> => ({
  'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
  'GET /api/workspaces/3/members': () => json(200, { members: memberList }),
})

const OPS: Op[] = [
  {
    name: 'チャンネルから抜ける',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        LEAVE_8,
        pending(),
        async () => {
          await chooseLeave(s.user)
        },
        () => json(200, {}),
        (r) => leaveText(8, r),
      )
    },
  },
  {
    name: 'メッセージの削除',
    hasDm: true,
    make: async (dm) => {
      const { s, name, base } = conversationScene(dm)
      return run(
        s,
        `POST ${base}/messages/4/delete`,
        pending(),
        async () => {
          const row = await rowWith('自分の本文')
          await s.user.hover(row)
          await s.user.click(await within(row).findByRole('button', { name: '削除' }))
          const dialog = await screen.findByRole('alertdialog')
          await s.user.click(within(dialog).getByRole('button', { name: '削除する' }))
        },
        noContent,
        (r) => `${name} のメッセージを削除できませんでした。${r}`,
      )
    },
  },
  {
    name: 'メッセージの編集',
    hasDm: true,
    make: async (dm) => {
      const { s, name, base } = conversationScene(dm)
      return run(
        s,
        `POST ${base}/messages/4/edit`,
        pending(),
        async () => {
          const row = await rowWith('自分の本文')
          await s.user.hover(row)
          await s.user.click(await within(row).findByRole('button', { name: '編集' }))
          const box = await within(row).findByRole('textbox')
          await s.user.clear(box)
          await s.user.type(box, '直した文')
          await s.user.click(within(row).getByRole('button', { name: '保存' }))
        },
        () => json(200, { message: fullMsg({ body: '直した文', edited_at: new Date().toISOString() }), changed: true }),
        (r) => `${name} のメッセージを編集できませんでした。${r} 書きかけは、その会話を開くと残っています。`,
      )
    },
  },
  {
    name: 'リアクション（付ける）',
    hasDm: true,
    make: async (dm) => {
      const { s, name, base } = conversationScene(dm)
      return run(
        s,
        `POST ${base}/messages/4/reactions/add`,
        pending(),
        async () => {
          const row = await rowWith('自分の本文')
          await s.user.hover(row)
          await s.user.click(await within(row).findByRole('button', { name: 'リアクションを付ける' }))
          const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
          const group = await within(dialog).findByRole('group', { name: 'スマイリーと感情' })
          await s.user.click(group.querySelector('button') as HTMLElement)
        },
        () => json(200, { message: fullMsg({ reactions: [{ emoji: '😀', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }] }), changed: true }),
        (r) => `${name} の 😀 を付けられませんでした。${r}`,
      )
    },
  },
  {
    name: 'リアクション（外す）',
    make: async () => {
      const s = open('/w/3/c/8')
      return run(
        s,
        'POST /api/workspaces/3/conversations/8/messages/5/reactions/remove',
        pending(),
        async () => {
          const row = await rowWith('リアクション付き')
          await s.user.click(within(within(row).getByLabelText('リアクション')).getByRole('button', { name: '👍 1 人' }))
        },
        () => json(200, { message: fullMsg({ id: 5, seq: 5, body: 'リアクション付き', reactions: [] }), changed: true }),
        (r) => `#random の 👍 を外せませんでした。${r}`,
      )
    },
  },
  {
    name: 'チャンネルに入る',
    make: async () => {
      const s = open('/w/3/c/10')
      return run(
        s,
        'POST /api/workspaces/3/conversations/10/join',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: '参加する' }))
        },
        noContent,
        (r) => `#lounge に入れませんでした。${r}`,
      )
    },
  },
  {
    name: 'チャンネルに招待',
    make: async () => {
      const s = open('/w/3/c/13', {
        handlers: {
          'GET /api/workspaces/3/conversations/13/members': () =>
            json(200, {
              members: [person(1, 'taro', '山田 太郎'), person(2, 'jiro', '鈴木 次郎')],
              candidates: [person(5, 'saburo', '佐藤 三郎')],
            }),
        },
      })
      return run(
        s,
        'POST /api/workspaces/3/conversations/13/members',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: /^メンバー\s*\d+\s*人/ }))
          const dialog = await screen.findByRole('dialog')
          // やり直す時は、前の失敗の文にも名前が入っている（L-191 の T5）ので、行のほうを待つ。
          await within(dialog).findByText('佐藤 三郎')
          await s.user.click(within(dialog).getByRole('button', { name: '招待する' }))
        },
        noContent,
        (r) => `#secret に 佐藤 三郎（@saburo）さん を招待できませんでした。${r}`,
      )
    },
  },
  {
    name: 'DM を始める',
    make: async () => {
      const s = open(E0)
      return run(
        s,
        'POST /api/workspaces/3/dms',
        pending(),
        async () => {
          const dialog = await openDmDialog(s)
          await s.user.click(await within(dialog).findByRole('button', { name: /佐藤 三郎/ }))
        },
        () => json(200, { conversation_id: 21 }),
        (r) => `佐藤 三郎（@saburo）さんとの DM を始められませんでした。${r}`,
      )
    },
  },
  {
    name: 'チャンネルを作る',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/channels',
        pending(),
        async () => {
          await screen.findByRole('heading', { name: '開発チーム の設定' })
          await s.user.type(await screen.findByRole('textbox', { name: /^名前/ }), 'planning')
          await s.user.click(screen.getByRole('button', { name: '作る' }))
        },
        () => json(201, { conversation: { ...extraChannel(20, 'planning'), description: '', member_count: 1 } }),
        (r) => `『開発チーム』に #planning を作れませんでした。${r} 入力は、作る画面を開くと残っています。`,
      )
    },
  },
  {
    name: 'チャンネルの削除',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/conversations/8/delete',
        pending(),
        async () => {
          await screen.findByRole('heading', { name: '開発チーム の設定' })
          const row = await waitFor(() => innermostRow(/(^|[^A-Za-z0-9_-])random($|[^A-Za-z0-9_-])/, /パブリック|プライベート/))
          await s.user.click(within(row).getByRole('button', { name: '削除' }))
          await pressConfirmOk(s, /を削除しますか？/)
        },
        noContent,
        (r) => `『開発チーム』の #random を削除できませんでした。${r}`,
      )
    },
  },
  {
    name: '招待リンクを作る',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/invites',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: '新しいリンクを作る' }))
        },
        () => json(201, { invite: inviteRow }),
        (r) => `『開発チーム』の招待リンクを作れませんでした。${r}`,
      )
    },
  },
  {
    name: '招待リンクを無効にする',
    make: async () => {
      const s = open('/w/3/settings', {
        world: OWNER,
        handlers: { ...SETTINGS_HANDLERS(), 'GET /api/workspaces/3/invites': () => json(200, { invites: [inviteRow] }) },
      })
      return run(
        s,
        'POST /api/workspaces/3/invites/1/revoke',
        pending(),
        async () => {
          await s.user.click((await screen.findAllByRole('button', { name: '無効にする' }))[0] as HTMLElement)
          await pressConfirmOk(s, 'このリンクを無効にしますか？ 渡した相手は入れなくなります。')
        },
        noContent,
        (r) => `『開発チーム』の招待リンク（…bCdE）を無効にできませんでした。${r}`,
      )
    },
  },
  {
    name: '退出させる',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/members/2/kick',
        pending(),
        async () => {
          await screen.findByText(/（\s*3 人\s*）/)
          await s.user.click(within(innermostRow('鈴木 次郎')).getAllByRole('button', { name: '退出させる' })[0] as HTMLElement)
          await pressConfirmOk(s, '鈴木 次郎さんを退出させますか？')
        },
        () => json(200, {}),
        (r) => `『開発チーム』から 鈴木 次郎（@jiro）さん を退出させられませんでした。${r}`,
      )
    },
  },
  {
    name: 'オーナーを譲る',
    make: async () => {
      const s = open('/w/3/settings', { world: OWNER, handlers: SETTINGS_HANDLERS() })
      return run(
        s,
        'POST /api/workspaces/3/owner',
        pending(),
        async () => {
          await screen.findByText(/（\s*3 人\s*）/)
          await s.user.click(within(innermostRow('鈴木 次郎')).getByRole('button', { name: 'オーナーを譲る' }))
          await pressConfirmOk(s, '鈴木 次郎さんにオーナーを譲りますか？ あなたはオーナーではなくなります')
        },
        () => json(200, {}),
        (r) => `『開発チーム』のオーナーを 鈴木 次郎（@jiro）さん に譲れませんでした。${r}`,
      )
    },
  },
  {
    name: 'ワークスペースをやめる',
    make: async () => {
      const s = open('/me')
      return run(
        s,
        'POST /api/workspaces/4/leave',
        pending(),
        async () => {
          await screen.findByRole('heading', { name: '自分の設定' })
          await waitFor(() => expect(screen.queryByText('読み込んでいます…')).toBeNull())
          await s.user.click(within(innermostRow('デザイン')).getByRole('button', { name: 'やめる' }))
          // 決める側の「やめる」と取り消す側の「キャンセル」（members.test.tsx と同じ並び）。
          await pressConfirmOk(s, 'デザイン をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。', 'キャンセル')
        },
        () => json(200, {}),
        (r) => `『デザイン』をやめられませんでした。${r}`,
      )
    },
  },
  {
    name: 'ワークスペースを作る',
    make: async () => {
      const s = open('/workspaces/new')
      return run(
        s,
        'POST /api/workspaces',
        pending(),
        async () => {
          await s.user.type(await screen.findByLabelText('ワークスペースの名前'), 'テスト工房')
          await s.user.click(screen.getByRole('button', { name: '作る' }))
        },
        () => json(201, { workspace: { id: 5, name: 'テスト工房' }, general_conversation_id: 50 }),
        (r) => `『テスト工房』を作れませんでした。${r}`,
      )
    },
  },
  {
    name: '招待から参加',
    make: async () => {
      const s = open(`/invite/${TOKEN}`, {
        handlers: { [`GET /api/invites/${TOKEN}`]: () => json(200, { workspace_name: '開発チーム', status: 'joinable' }) },
      })
      return run(
        s,
        `POST /api/invites/${TOKEN}/join`,
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: '参加する' }))
        },
        () => json(200, { workspace: { id: 3, name: '開発チーム' }, general_conversation_id: 7, already_member: false }),
        (r) => `『開発チーム』に参加できませんでした。${r}`,
      )
    },
  },
  {
    // 保存を待つ間のアプリの中の移動は、保存が終わるまで待つ（useBlocker）。部品が消えるのは、ログイン切れ・別の人のときだけ（操作の表）。
    // そこで「離れた」は、ログイン切れでログインの画面へ移ったこと。成功の返事は、ログインの画面を動かさない。
    name: 'プロフィールの保存',
    make: async () => {
      const profile = { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 }
      const s = open('/me', { handlers: { 'GET /api/me/profile': () => json(200, profile) } })
      return run(
        s,
        'POST /api/me/profile',
        pending(),
        async () => {
          const heading = await screen.findByRole('heading', { name: 'プロフィール' })
          const section = heading.closest('section') as HTMLElement
          const box = await within(section).findByRole('textbox', { name: '表示名' })
          await s.user.clear(box)
          await s.user.type(box, '山田 新太郎')
          await s.user.click(within(section).getByRole('button', { name: /^保存(する|しています…)$/ }))
        },
        () => json(200, { ...profile, display_name: '山田 新太郎', version: 2 }),
        (r) => `プロフィールを保存できませんでした。${r}`,
        async () => {
          s.mw.expireLogin()
          await returnToTab()
          await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
        },
      )
    },
  },
  {
    name: 'ログアウト',
    noSuccess: true,
    make: async () => {
      const s = open('/me')
      const r = run(
        s,
        'POST /api/logout',
        pending(),
        async () => {
          await s.user.click(await screen.findByRole('button', { name: 'ログアウト' }))
        },
        noContent,
        (reason) => `ログアウトできませんでした。${reason}`,
      )
      return r
    },
  },
  {
    name: 'ログイン',
    noSuccess: true,
    make: async () => {
      const s = open('/login', { world: { loggedIn: false } })
      return run(
        s,
        'POST /api/login',
        pending(),
        async () => {
          await fillLogin(s)
          await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
        },
        () => json(200, { user: taro }),
        (r) => `ログインできませんでした。${r}`,
        () => pushTo('/signup'),
      )
    },
  },
  {
    name: '登録',
    noSuccess: true,
    make: async () => {
      const s = open('/signup', { world: { loggedIn: false } })
      return run(
        s,
        'POST /api/signup',
        pending(),
        async () => {
          await s.user.type(await screen.findByLabelText('ユーザー ID'), 'hanako')
          await s.user.type(screen.getByLabelText('表示名'), '花子')
          await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
          await s.user.click(screen.getByRole('button', { name: '登録する' }))
        },
        () => json(201, { user: person(9, 'hanako', '花子') }),
        (r) => `登録できませんでした。${r}`,
        () => pushTo('/login'),
      )
    },
  },
]

// 操作を始め、返事を待たせたまま離れる。
async function startAndLeave(r: Run): Promise<void> {
  await r.start()
  await waitFor(() => expect(r.s.count(r.key)).toBe(1))
  await r.leave()
}

describe('操作の表：離れたあとに失敗が届いたとき、枠に出る文', () => {
  for (const op of OPS) {
    if (op.name === 'プロフィールの保存') {
      // プロフィールの保存の部品が消えるのは、ログイン切れ・別の人のときだけ（操作の表）。そのときは、ログインしている人の枠は
      // 消え、前の人の部品からの知らせは出さない（共通の枠の表「ログインが切れて、ログインの画面へ移った」「前の人の返事が、
      // 別の人に替わったあとに届く」。Q-340）。2026-12-17 に、表どうしに合わせて直した（前は、ログイン前の枠に出る、と推しはかっていた）。
      it(`操作の表：${op.name}：ログイン切れで離れたあとに失敗が届いても、ログイン前の画面の枠には出さない（Q-340）`, async () => {
        const r = await op.make(false)
        await startAndLeave(r)
        await reply(r.p, failWith(REASON_A))
        await settleFor(80)
        expect(frameOf()).toBeNull()
      })
      continue
    }
    it(`操作の表：${op.name}：離れたあとに失敗（サーバーの理由あり）が届くと、枠に「操作の文＋理由」が出る`, async () => {
      const r = await op.make(false)
      await startAndLeave(r)
      await reply(r.p, failWith(REASON_A))
      await expectTexts([r.text(REASON_A)])
    })

    if (op.hasDm === true) {
      it(`操作の表：${op.name}（DM）：会話が DM のときは「#名前」が「〇〇さんとの DM」に替わる`, async () => {
        const r = await op.make(true)
        await startAndLeave(r)
        await reply(r.p, failWith(REASON_A))
        await expectTexts([r.text(REASON_A)])
      })
    }
  }
})

// どの操作でも同じ：置き場の決まりなので、操作ごとの作りは要らない（Q-1107）。ログイン前の画面の操作は、入り直しと重ならない。
describe('操作の表：離れたあとにログインが切れ、同じ人が入り直してから失敗が届くと、枠に出る（Q-1107）', () => {
  for (const op of OPS.filter((o) => !['プロフィールの保存', 'ログイン', '登録'].includes(o.name))) {
    it(op.name, async () => {
      const r = await op.make(false)
      await startAndLeave(r)
      await expireAndBack(r.s)
      await reply(r.p, failWith(REASON_A))
      await expectTexts([r.text(REASON_A)])
    })
  }
})

describe('操作の表：離れたあとに成功が届いたとき、画面を動かさない（U-02）', () => {
  for (const op of OPS.filter((o) => o.noSuccess !== true)) {
    const body = async (dm: boolean) => {
      const r = await op.make(dm)
      await startAndLeave(r)
      await settleFor(40)
      const where = currentLocation()
      const focused = document.activeElement
      await reply(r.p, r.ok())
      await settleFor(60)
      await waitFor(() => expect(currentLocation()).toBe(where))
      expect(document.activeElement).toBe(focused)
      expect(frameOf()).toBeNull()
    }
    it(`操作の表：${op.name}：離れたあとに成功が届いても、画面もフォーカスも動かさず、枠にも出さない`, () => body(false))
    if (op.hasDm === true) {
      it(`操作の表：${op.name}（DM）：離れたあとに成功が届いても、画面もフォーカスも動かさず、枠にも出さない`, () => body(true))
    }
  }
})

describe('操作の表：共通とちがうこと（行ごとの決まり）', () => {
  it('操作の表：チャンネルに入る：「削除されました」（410）も、枠に理由を出す（L-191 の問 8。前は、一覧を直すだけだった）', async () => {
    const r = await (OPS.find((o) => o.name === 'チャンネルに入る') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' }))
    await expectTexts([r.text('このチャンネルは削除されました')])
  })

  it('操作の表：チャンネルに入る：「見つかりません」（404）も、枠に理由を出す（L-191 の問 8）', async () => {
    const r = await (OPS.find((o) => o.name === 'チャンネルに入る') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, json(404, { code: 'not_found', message: '見つかりません' }))
    await expectTexts([r.text('見つかりません')])
  })

  it('操作の表：DM を始める：成功なら一覧に足すだけで、DM へは移さない', async () => {
    const r = await (OPS.find((o) => o.name === 'DM を始める') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, json(200, { conversation_id: 21 }))
    await settleFor(60)
    await waitFor(() => expect(currentLocation()).toBe(E0))
  })

  it('操作の表：ワークスペースを作る：成功なら左の一覧に足すだけで、移さない（U-02）', async () => {
    const r = await (OPS.find((o) => o.name === 'ワークスペースを作る') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, r.ok())
    await settleFor(60)
    await waitFor(() => expect(currentLocation()).toBe(E0))
    expect(await screen.findByRole('link', { name: /テスト工房/ })).toBeInTheDocument()
  })

  it('操作の表：招待から参加：成功なら一覧に足すだけで、移さない（Q-306）', async () => {
    const r = await (OPS.find((o) => o.name === '招待から参加') as Op).make(false)
    await startAndLeave(r)
    // 本物のサーバーと同じく、参加できたあとは、入っているワークスペースの一覧にも出る。
    r.s.mw.w.workspaces.push({ id: 6, name: '新しい工房', is_owner: false })
    await reply(r.p, json(200, { workspace: { id: 6, name: '新しい工房' }, general_conversation_id: 60, already_member: false }))
    await settleFor(60)
    await waitFor(() => expect(currentLocation()).toBe(E0))
    expect(await screen.findByRole('link', { name: /新しい工房/ })).toBeInTheDocument()
  })

  it('操作の表：オーナーを譲る：成功のとき、設定の画面がもうなければ、一覧の「オーナー」の印だけ直す（画面は動かさない）', async () => {
    const r = await (OPS.find((o) => o.name === 'オーナーを譲る') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, r.ok())
    await settleFor(60)
    await waitFor(() => expect(currentLocation()).toBe(E0))
    expect(frameOf()).toBeNull()
  })

  it('操作の表：ログアウト：失敗ならログインしたままなので、移った先の画面の枠に出る（L-203。ボタンのそばには出さない）', async () => {
    const r = await (OPS.find((o) => o.name === 'ログアウト') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, failWith(REASON_A))
    await expectTexts([r.text(REASON_A)])
    await waitFor(() => expect(currentLocation()).toBe(E0))
  })

  it('操作の表：ログイン：ログイン前の画面の枠に出す。パスワードは文に入れない（Q-341）', async () => {
    const r = await (OPS.find((o) => o.name === 'ログイン') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, failWith(REASON_A, 401, 'invalid_credentials'))
    await waitFor(() => expect(noticeTexts()).toHaveLength(1))
    expect(noticeTexts().join('')).not.toContain('nagai-aikotoba-1')
  })

  it('操作の表：メッセージを送る（対象外）：離れたあとに失敗が届いても、枠には出さない。その会話を開くと下書きが戻る', async () => {
    const s = open('/w/3/c/8')
    const key = 'POST /api/workspaces/3/conversations/8/messages'
    const p = pending()
    s.on(key, p.handler)
    await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '送る文')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(s.count(key)).toBe(1))
    await pushTo(E0)
    await reply(p, failWith(REASON_A))
    await settleFor(60)
    expect(frameOf()).toBeNull()
    await pushTo('/w/3/c/8')
    await waitFor(() => expect(document.body.textContent ?? '').toContain('送る文'))
  })
})

// ---- わざと捨てるもの（枠に出さない）----

describe('わざと捨てるもの：枠に出ない', () => {
  it('わざと捨てるもの：既読を送る × 失敗しても、離れたあとに枠には出ない（画面に出さない自動の処理）', async () => {
    const READ = 'POST /api/workspaces/3/conversations/8/read'
    const p = pending()
    const s = open('/w/3/c/8', { world: { unread: [uws(3, uc('channel', 8, 2))] }, handlers: { [READ]: () => json(500, { code: 'internal', message: '' }) } })
    s.on(READ, p.handler)
    await waitFor(() => expect(s.count(READ)).toBeGreaterThan(0))
    await pushTo(E0)
    await reply(p, server500())
    await settleFor(80)
    expect(frameOf()).toBeNull()
  })
})

describe('わざと捨てるもの：枠に出ない（添付・アバター）', () => {
  afterEach(() => {
    FakeXHR.instances = []
  })

  it('わざと捨てるもの：添付のアップロードの取り消し（送ったあとの片づけ） × 届かなくても、離れたあとに枠には出ない', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld()
    renderApp('/w/3/c/7')
    await findBox()
    selectFiles([file('gone.png', 'image/png')])
    await waitUploads(1)
    const x = aw.xhrs()[0] as FakeXHR
    act(() => {
      x.upload.emit('load')
    })
    aw.failCancels = true
    await user.click(removeButton('gone.png'))
    await waitFor(() => expect(aw.cancels.length).toBe(1))
    await browserPush('/w/3/c/8')
    await settleFor(80)
    expect(frameOf()).toBeNull()
  })

  it('操作の表：添付のアップロード（対象外）：離れたあとに失敗が届いても、枠には出さない（結果は下書きの保存場所に書く）', async () => {
    const aw = makeAttachWorld()
    renderApp('/w/3/c/7')
    await findBox()
    selectFiles([file('late.png', 'image/png')])
    await waitUploads(1)
    const x = aw.xhrs()[0] as FakeXHR
    await browserPush('/w/3/c/8')
    act(() => {
      x.respond(500, { code: 'internal', message: '' })
    })
    await settleFor(80)
    expect(frameOf()).toBeNull()
  })

  async function enterProfile(user: ReturnType<typeof userEvent.setup>) {
    const s = makeProfileWorld()
    renderApp('/w/3/c/7')
    await user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await waitLoaded()
    return s
  }

  it('わざと捨てるもの：アバターの片づけ（ページを閉じるときもふくむ） × 消す呼び出しが届かなくても、離れたあとに枠には出ない', async () => {
    const user = userEvent.setup()
    const s = await enterProfile(user)
    s.finishUpload(await pickAvatar(s))
    await within(section()).findByText('画像を選びました。保存すると使われます。')
    s.w.on('POST /api/me/avatar-uploads/7/delete', () => Promise.reject(new TypeError('Failed to fetch')))
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await user.click(await screen.findByRole('button', { name: '移る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await settleFor(80)
    expect(frameOf()).toBeNull()
  })

  it('わざと捨てるもの：画面を離れたあとに届いた、アバターのアップロードの返事 × 失敗が届いても、枠には出ない', async () => {
    const user = userEvent.setup()
    const s = await enterProfile(user)
    const x = await pickAvatar(s)
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await user.click(await screen.findByRole('button', { name: '移る' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    s.failUpload(x, 500, 'internal', '')
    await settleFor(80)
    expect(frameOf()).toBeNull()
  })
})

// ---- S-03 の外側の表（ログインの状態 × 起きたこと。Q-337）----

const INVITE = `/invite/${TOKEN}`
const GET_INVITE = `GET /api/invites/${TOKEN}`
const joinable: Handler = () => json(200, { workspace_name: '開発チーム', status: 'joinable' })
const unusable: Handler = () => json(404, { code: 'invite_unusable', message: 'この招待リンクは使えません。オーナーに新しいリンクをもらってください' })
const ASK = '『開発チーム』に参加しますか？'
const UNUSABLE = 'この招待リンクは使えません。オーナーに新しいリンクをもらってください。'

async function cutLine(): Promise<number> {
  await connect()
  act(() => {
    lastSocket().serverClose(1006)
  })
  await screen.findByText(/接続が切れています/)
  return FakeWebSocket.instances.length
}

async function restoreLine(before: number): Promise<void> {
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(before))
  act(() => {
    lastSocket().serverHello()
  })
  await waitFor(() => expect(screen.queryByText(/接続が切れています/)).toBeNull())
}

describe('S-03 の外側の表：開いた', () => {
  it('S-03 の外側の表：開いた × 確かめ中（読み込んでいます）：外側なし。線もない', async () => {
    const p = pending()
    open(INVITE, { handlers: { 'GET /api/me': p.handler, [GET_INVITE]: joinable } })
    expect(await screen.findByText('読み込んでいます…')).toBeInTheDocument()
    await settleFor(60)
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(frameOf()).toBeNull()
  })

  it('S-03 の外側の表：開いた × ログインしていない：外側なし。線もなし（今のまま）', async () => {
    open(INVITE, { world: { loggedIn: false }, handlers: { [GET_INVITE]: unusable } })
    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    await settleFor(60)
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(frameOf()).toBeNull()
  })

  it('S-03 の外側の表：開いた × ログインしている：外側を付けて線をつなぐ', async () => {
    open(INVITE, { handlers: { [GET_INVITE]: joinable } })
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    // 線が切れたら、ほかの画面と同じ「接続が切れています」の帯が出る（外側が付いている）。
    await cutLine()
  })
})

describe('S-03 の外側の表：ほかのタブでログイン', () => {
  it('S-03 の外側の表：ほかのタブでログイン × ログインしていない：確かめ直して、外側を付ける。中の画面は作り直す', async () => {
    const s = open(INVITE, { world: { loggedIn: false } })
    s.on(GET_INVITE, () => (s.mw.loggedIn ? joinable(undefined) : unusable(undefined)))
    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    expect(FakeWebSocket.instances).toHaveLength(0)
    s.mw.loggedIn = true
    await returnToTab()
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  })

  it('S-03 の外側の表：ほかのタブでログイン × ログインしている（別の人）：外側ごと作り直す。前の人の枠は捨てる（Q-340）', async () => {
    const s = open(E0, { handlers: { [GET_INVITE]: joinable } })
    await makeNotices(s, 1)
    await pushTo(INVITE)
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    expect(noticeTexts()).toHaveLength(1)
    s.on('GET /api/me', () => json(200, { user: jiro }))
    await returnToTab()
    // 「鈴木 次郎（@jiro）さんとして参加します。」は、名前とユーザー ID が別の要素に分かれて出るので、名前だけを探す。
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    expect(screen.queryByText('山田 太郎')).toBeNull()
    await expectNoFrame()
  })
})

describe('S-03 の外側の表：ほかのタブでログアウト', () => {
  it('S-03 の外側の表：ほかのタブでログアウト × ログインしている：線を切り、外側を外して、ログインしていない人の S-03 に（リンクを確かめて S-01 へ。Q-307）', async () => {
    const s = open(INVITE, { handlers: { [GET_INVITE]: joinable } })
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    await connect()
    s.mw.expireLogin()
    simulateLogoutInOtherTab(1)
    await waitFor(() => expect(currentLocation()).toMatch(/^\/signup/))
    expect(FakeWebSocket.instances.every((i) => i.closedByPage || i.readyState === 3)).toBe(true)
  })
})

describe('S-03 の外側の表：ログイン切れ', () => {
  it('S-03 の外側の表：ログイン切れ × ログインしている：「ログインが切れています。…」と「ログイン」のリンク。戻り先は招待リンク（Q-327）', async () => {
    // リンクを確かめたら、ログインが切れていた（確かめ直しの GET /api/me は、まだログインしていると答える）。
    open(INVITE, { handlers: { [GET_INVITE]: () => json(401, { code: 'unauthenticated', message: 'ログインしてください' }) } })
    expect(await screen.findByText(/ログインが切れています。/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'ログイン' })).toBeInTheDocument()
  })
})

describe('S-03 の外側の表：線が切れた', () => {
  it('S-03 の外側の表：線が切れた × ログインしている：「接続が切れています」。つながり直しで招待は聞き直さない（Q-313）', async () => {
    const s = open(INVITE, { handlers: { [GET_INVITE]: joinable } })
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    const before = await cutLine()
    const asked = s.count(`GET ${'/api/invites/' + TOKEN}`)
    await restoreLine(before)
    await settleFor(60)
    expect(s.count(`GET ${'/api/invites/' + TOKEN}`)).toBe(asked)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })

  it('S-03 の外側の表：線が切れた × ログインしている：「サーバーに届きません」のときだけ、つながり直しで聞き直す（Q-309）', async () => {
    const s = open(INVITE, { handlers: { [GET_INVITE]: networkDown } })
    expect(await screen.findByText(/サーバーに届きません/)).toBeInTheDocument()
    s.on(GET_INVITE, joinable)
    const asked = s.count(`GET /api/invites/${TOKEN}`)
    const before = await cutLine()
    await restoreLine(before)
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    expect(s.count(`GET /api/invites/${TOKEN}`)).toBeGreaterThan(asked)
  })
})

describe('S-03 の外側の表：通信・参加・読み込み', () => {
  it('S-03 の外側の表：通知を押した × ログインしている：その会話へ移る。参加の返事があとから届いても、画面を動かさない（Q-306）', async () => {
    const s = open(INVITE, { handlers: { [GET_INVITE]: joinable } })
    const join = pending()
    s.on(`POST /api/invites/${TOKEN}/join`, join.handler)
    await s.user.click(await screen.findByRole('button', { name: '参加する' }))
    await waitFor(() => expect(s.count(`POST /api/invites/${TOKEN}/join`)).toBe(1))
    await connect()
    await pressNotification({ conversation_id: 9, conversation_name: 'dev' })
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
    await reply(join, json(200, { workspace: { id: 3, name: '開発チーム' }, general_conversation_id: 7, already_member: false }))
    await settleFor(80)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
  })

  it('S-03 の外側の表：参加できた × ログインしている：外側のワークスペースの一覧に足してから、S-05 へ移す', async () => {
    const s = open(INVITE, {
      handlers: {
        [GET_INVITE]: joinable,
        [`POST /api/invites/${TOKEN}/join`]: () => json(200, { workspace: { id: 6, name: '新しい工房' }, general_conversation_id: 60, already_member: false }),
        'GET /api/workspaces/6': () =>
          json(200, { workspace: { id: 6, name: '新しい工房' }, conversations: [{ ...extraChannel(60, 'general'), is_general: true }], is_owner: false, dms: [] }),
        'GET /api/workspaces/6/conversations/60/messages': () => json(200, { messages: [], has_older: false, has_newer: false }),
      },
    })
    // 本物のサーバーと同じく、参加できたあとは、入っているワークスペースの一覧にも出る。
    s.on(`POST /api/invites/${TOKEN}/join`, () => {
      s.mw.w.workspaces.push({ id: 6, name: '新しい工房', is_owner: false })
      return json(200, { workspace: { id: 6, name: '新しい工房' }, general_conversation_id: 60, already_member: false })
    })
    await s.user.click(await screen.findByRole('button', { name: '参加する' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/6/c/60'))
    expect(await screen.findByRole('link', { name: /新しい工房/ })).toBeInTheDocument()
  })

  it('S-03 の外側の表：ワークスペースの一覧・未読・名簿の読み込みが失敗した × ログインしている：S-03 の表示は変えない', async () => {
    open(INVITE, {
      handlers: {
        [GET_INVITE]: joinable,
        'GET /api/unread': () => json(500, { code: 'internal', message: '' }),
        'GET /api/workspaces': () => json(500, { code: 'internal', message: '' }),
        'GET /api/users/profiles': () => json(500, { code: 'internal', message: '' }),
      },
    })
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    await settleFor(80)
    expect(screen.getByText(ASK)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '参加する' })).toBeInTheDocument()
    expect(frameOf()).toBeNull()
  })

  it('S-03 の外側の表：ワークスペースの一覧・未読・名簿の読み込みが失敗した × ログインしている：タブの名前には、ほかの画面と同じく未読の数を付ける', async () => {
    // タブの名前の数は、DM の未読とメンションの合計（機能定義書 F-41）。見ていない状態（フォーカスなし）で数える。
    watch.focus = false
    open(INVITE, { world: { unread: [uws(3, uc('dm', 20, 3))] }, handlers: { [GET_INVITE]: joinable } })
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    await waitFor(() => expect(document.title).toBe('(3) RaiseChat'))
  })
})

describe('S-03 の外側の表：読み込み直し', () => {
  it('S-03 の外側の表：読み込み直し × 確かめ中：そのまま確かめ直す', async () => {
    const p = pending()
    const s = open(INVITE, { handlers: { 'GET /api/me': p.handler, [GET_INVITE]: joinable } })
    expect(await screen.findByText('読み込んでいます…')).toBeInTheDocument()
    reloadWith([nowEntry()])
    expect(await screen.findByText('読み込んでいます…')).toBeInTheDocument()
    expect(s.count('GET /api/me')).toBeGreaterThanOrEqual(2)
  })

  it('S-03 の外側の表：読み込み直し × ログインしていない：今のまま', async () => {
    open(INVITE, { world: { loggedIn: false }, handlers: { [GET_INVITE]: unusable } })
    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    reloadWith([nowEntry()])
    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it('S-03 の外側の表：読み込み直し × ログインしている：外側を付けたまま、リンクを確かめ直す', async () => {
    const s = open(INVITE, { handlers: { [GET_INVITE]: joinable } })
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    const asked = s.count(GET_INVITE)
    const sockets = FakeWebSocket.instances.length
    reloadWith([nowEntry()])
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    expect(s.count(GET_INVITE)).toBeGreaterThan(asked)
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(sockets))
  })
})

// ---- この枠が見えるかは、画面ごとに 1 本ずつ ----

describe('この枠が見えるか：画面ごとに 1 本ずつ', () => {
  // ログインしている人の画面：知らせを 1 件作ってから、その画面へ移って、枠に同じ知らせが出ているかを見る。
  async function seenOn(path: string, o: OpenOpts = {}): Promise<void> {
    const s = open(E0, { ...o, handlers: { ...SETTINGS_HANDLERS(), [GET_INVITE]: joinable, ...o.handlers } })
    const texts = await makeNotices(s, 1)
    await pushTo(path)
    await settleFor(40)
    expect(frameOf(), `${path} に枠がない`).not.toBeNull()
    expect(noticeTexts()).toEqual(texts)
    expect(closeButtons()).toHaveLength(1)
  }

  it('この枠が見えるか：/（最初の画面）', async () => {
    const s = open(E0)
    const texts = await makeNotices(s, 1)
    await pushTo('/')
    // 行き先が決まる前でも、決まったあとでも、外側の枠に知らせが出ている。
    expect(noticeTexts()).toEqual(texts)
    await settleFor(60)
    expect(noticeTexts()).toEqual(texts)
  })

  it('この枠が見えるか：S-04（ワークスペースを作る）', () => seenOn('/workspaces/new'))
  it('この枠が見えるか：S-05（メインの画面）', () => seenOn('/w/3/c/9'))
  it('この枠が見えるか：S-07（ワークスペースの設定）', () => seenOn('/w/3/settings', { world: OWNER }))
  it('この枠が見えるか：S-08（自分の設定）', () => seenOn('/me'))
  it('この枠が見えるか：「見つかりません」の画面', async () => {
    await seenOn('/w/3/c/999')
    expect(screen.getByText('見つかりません。')).toBeInTheDocument()
  })
  it('この枠が見えるか：ログインしている人の S-03（招待リンク）', () => seenOn(INVITE))

  // ログイン前の画面：ログイン（または登録）の返事を待つ間に別の画面へ移り、失敗が届く。
  async function loggedOutNotice(kind: 'login' | 'signup', to: string, handlers: Record<string, Handler> = {}): Promise<string> {
    const s = open(kind === 'login' ? '/login' : '/signup', { world: { loggedIn: false }, handlers })
    const p = pending()
    if (kind === 'login') {
      s.on('POST /api/login', p.handler)
      await fillLogin(s)
      await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
      await waitFor(() => expect(s.count('POST /api/login')).toBe(1))
    } else {
      s.on('POST /api/signup', p.handler)
      await s.user.type(await screen.findByLabelText('ユーザー ID'), 'hanako')
      await s.user.type(screen.getByLabelText('表示名'), '花子')
      await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
      await s.user.click(screen.getByRole('button', { name: '登録する' }))
      await waitFor(() => expect(s.count('POST /api/signup')).toBe(1))
    }
    await pushTo(to)
    await act(async () => {
      p.resolve(failWith(REASON_A))
    })
    return kind === 'login' ? `ログインできませんでした。${REASON_A}` : `登録できませんでした。${REASON_A}`
  }

  it('この枠が見えるか：S-01（新規登録）', async () => {
    const text = await loggedOutNotice('login', '/signup')
    await expectTexts([text])
    expect(screen.getByRole('button', { name: '登録する' })).toBeInTheDocument()
  })

  it('この枠が見えるか：S-02（ログイン）', async () => {
    const text = await loggedOutNotice('signup', '/login')
    await expectTexts([text])
    expect(screen.getByRole('button', { name: 'ログイン' })).toBeInTheDocument()
  })

  it('この枠が見えるか：ログインしていない人の S-03（招待リンク）', async () => {
    const text = await loggedOutNotice('login', INVITE, { [GET_INVITE]: unusable })
    await expectTexts([text])
    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
  })
})

// ---- 2026-12-17 に足した行（「表に足りない行はないか」で見つかった 7 つ。画面設計書 4.8）----

describe('共通の枠の表：失敗が届く（閉じたあとの同じ鍵）', () => {
  // 会話 8 の「抜ける」の知らせを閉じたあとに、同じ会話の「抜ける」がまた失敗した。
  async function closeThenAgain(others: number): Promise<void> {
    const s = open(E0)
    const texts = await makeNotices(s, others + 1)
    // いちばん上（会話 8）の知らせを閉じる。
    await s.user.click(closeButtons()[0] as HTMLElement)
    const rest = texts.slice(1)
    if (rest.length === 0) {
      await expectNoFrame()
    } else {
      await expectTexts(rest)
    }
    await failLeave(s, 8, REASON_B)
    await expectTexts([...rest, leaveText(8, REASON_B)])
  }

  it('共通の枠の表：失敗が届く（閉じたあとの同じ鍵） × 空：枠を出して 1 件（新しい鍵と同じ）', () => closeThenAgain(0))
  it('共通の枠の表：失敗が届く（閉じたあとの同じ鍵） × 1 件：下に足す（閉じる前の場所には戻さない）', () => closeThenAgain(1))
  it('共通の枠の表：失敗が届く（閉じたあとの同じ鍵） × 2 件以上：下に足す（閉じる前の場所には戻さない）', () => closeThenAgain(2))
})

describe('共通の枠の表：ほかのタブで押した操作が失敗した', () => {
  // ほかのタブで、メッセージの編集が失敗した。そのタブは下書きと「消されたメッセージの知らせ」をタブの記憶に書き、
  // このタブには、書きこみの知らせ（storage）だけが届く。知らせの枠はタブの記憶に書かないので、このタブの枠は変わらない。
  function otherTabFailed(): void {
    act(() => {
      for (const key of ['raisechat:message-drafts:1', 'raisechat:channel-notices:1:3']) {
        window.dispatchEvent(new StorageEvent('storage', { key, oldValue: null, newValue: '{}', storageArea: localStorage }))
      }
    })
  }

  async function check(n: number): Promise<void> {
    const s = open(E0)
    const texts = await makeNotices(s, n)
    // 知らせの文は、タブの記憶（localStorage・sessionStorage）に書かない（書くと、ほかのタブへ届く道ができる）。
    for (const area of [localStorage, sessionStorage]) {
      for (let i = 0; i < area.length; i++) {
        const value = area.getItem(area.key(i) ?? '') ?? ''
        expect(value, `${area.key(i) ?? ''} に知らせの文が書かれている`).not.toContain('抜けられませんでした')
      }
    }
    otherTabFailed()
    await settleFor(60)
    if (n === 0) {
      expect(frameOf()).toBeNull()
    } else {
      expect(noticeTexts()).toEqual(texts)
    }
    expect(document.body.textContent ?? '').not.toContain('編集できませんでした')
  }

  it('共通の枠の表：ほかのタブで押した操作が失敗した × 空：何もしない（枠はタブごと）', () => check(0))
  it('共通の枠の表：ほかのタブで押した操作が失敗した × 1 件：このタブの枠は変えない', () => check(1))
  it('共通の枠の表：ほかのタブで押した操作が失敗した × 2 件以上：このタブの枠は変えない', () => check(2))
})

// 会話 8 のスレッド（親は 2 番）に、自分の返信（1003 番）を足した画面を出す。
const REPLY_BASE = '/api/workspaces/3/conversations/8/messages/1003'
function threadScene(): S {
  return open(
    { pathname: '/w/3/c/8', search: '?thread=2' },
    {
      prepare: (mw) => {
        const t = mw.w.thread
        if (t !== null) {
          t.replies.push({ ...mk(3, taro), id: 1003, parent_id: 2, body: '自分の返信' } as ApiMsg)
          t.lastSeq = 3
        }
      },
    },
  )
}
const fullReply = (over: Record<string, unknown> = {}) => fullMsg({ id: 1003, seq: 3, parent_id: 2, body: '自分の返信', ...over })

// 返信の行（スレッドの列の中）で、操作を始める手伝い。
async function replyRow(): Promise<HTMLElement> {
  const col = await findThreadColumn()
  return waitFor(() => {
    const hit = within(col)
      .getAllByRole('listitem')
      .find((li) => (li.textContent ?? '').includes('自分の返信') && li.querySelector('time') !== null)
    if (hit === undefined) {
      throw new Error('「自分の返信」の行がない')
    }
    return hit
  })
}

async function startEdit(s: S, row: HTMLElement, text: string): Promise<void> {
  await s.user.hover(row)
  await s.user.click(await within(row).findByRole('button', { name: '編集' }))
  const box = await within(row).findByRole('textbox')
  await s.user.clear(box)
  await s.user.type(box, text)
  await s.user.click(within(row).getByRole('button', { name: '保存' }))
}

async function startDelete(s: S, row: HTMLElement): Promise<void> {
  await s.user.hover(row)
  await s.user.click(await within(row).findByRole('button', { name: '削除' }))
  const dialog = await screen.findByRole('alertdialog')
  await s.user.click(within(dialog).getByRole('button', { name: '削除する' }))
}

async function startReact(s: S, row: HTMLElement): Promise<void> {
  await s.user.hover(row)
  await s.user.click(await within(row).findByRole('button', { name: 'リアクションを付ける' }))
  const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
  const group = await within(dialog).findByRole('group', { name: 'スマイリーと感情' })
  await s.user.click(group.querySelector('button') as HTMLElement)
}

const EDIT_TEXT = (r: string) => `#random のメッセージを編集できませんでした。${r} 書きかけは、その会話を開くと残っています。`
const DELETE_TEXT = (r: string) => `#random のメッセージを削除できませんでした。${r}`
const REACT_TEXT = (r: string, emoji = '😀') => `#random の ${emoji} を付けられませんでした。${r}`

const THREAD_OPS: { name: string; make: () => Promise<Run> }[] = [
  {
    name: 'スレッドの返信の編集',
    make: async () => {
      const s = threadScene()
      return run(s, `POST ${REPLY_BASE}/edit`, pending(), async () => startEdit(s, await replyRow(), '直した返信'), () => json(200, { message: fullReply({ body: '直した返信', edited_at: new Date().toISOString() }), changed: true }), EDIT_TEXT)
    },
  },
  {
    name: 'スレッドの返信の削除',
    make: async () => {
      const s = threadScene()
      return run(s, `POST ${REPLY_BASE}/delete`, pending(), async () => startDelete(s, await replyRow()), noContent, DELETE_TEXT)
    },
  },
  {
    name: 'スレッドの返信のリアクション（付ける）',
    make: async () => {
      const s = threadScene()
      return run(
        s,
        `POST ${REPLY_BASE}/reactions/add`,
        pending(),
        async () => startReact(s, await replyRow()),
        () => json(200, { message: fullReply({ reactions: [{ emoji: '😀', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }] }), changed: true }),
        REACT_TEXT,
      )
    },
  },
]

describe('操作の表：スレッドの返信の編集・削除・リアクション（メッセージと同じ文）', () => {
  for (const op of THREAD_OPS) {
    it(`操作の表：${op.name}：離れたあとに失敗（サーバーの理由あり）が届くと、枠に「メッセージと同じ文＋理由」が出る`, async () => {
      const r = await op.make()
      await startAndLeave(r)
      await reply(r.p, failWith(REASON_A))
      await expectTexts([r.text(REASON_A)])
    })

    it(`操作の表：${op.name}：離れたあとに成功が届いても、画面もフォーカスも動かさず、枠にも出さない`, async () => {
      const r = await op.make()
      await startAndLeave(r)
      await settleFor(40)
      const where = currentLocation()
      const focused = document.activeElement
      await reply(r.p, r.ok())
      await settleFor(60)
      await waitFor(() => expect(currentLocation()).toBe(where))
      expect(document.activeElement).toBe(focused)
      expect(frameOf()).toBeNull()
    })
  }

  it('操作の表：スレッドの返信を送る（対象外）：離れたあとに失敗が届いても、枠には出さない。そのスレッドを開くと下書きが戻る', async () => {
    const s = threadScene()
    const key = 'POST /api/workspaces/3/conversations/8/messages'
    const p = pending()
    s.on(key, p.handler)
    const col = await findThreadColumn()
    await s.user.type(within(col).getByRole('textbox', { name: '返信' }), '送る返信')
    await s.user.click(within(col).getByRole('button', { name: '送信' }))
    await waitFor(() => expect(s.count(key)).toBe(1))
    await pushTo(E0)
    await reply(p, failWith(REASON_A))
    await settleFor(60)
    expect(frameOf()).toBeNull()
    await pushTo('/w/3/c/8?thread=2')
    const again = await findThreadColumn()
    await waitFor(() => expect(again.textContent ?? '').toContain('送る返信'))
  })
})

// 列だけ作り直されたときの表（操作 × 起こり方）。
// スレッドの列を閉じた：返信の操作の返事を待つ間に ?thread を外す。検索の結果で同じ会話の途中へ移った：本流の操作の返事を待つ間に ?at= を付ける。
async function mainRow(): Promise<HTMLElement> {
  return rowWith('自分の本文')
}
const CLOSE_THREAD = () => pushTo('/w/3/c/8')
const JUMP_INSIDE = () => pushTo('/w/3/c/8?at=1')

// 自分の 👍 が付いた行で「外す」を押し（queued のときは、返事を待つ間に部品で 👍 を選んであとに回し）、列を作り直してから失敗させる。
// 本流はメッセージ 5（リアクション付き）、スレッドの列は返信 1003 に 👍 を付けておく。
async function rebuiltUnreact(how: 'thread' | 'search', queued: boolean): Promise<void> {
  const mine = [{ emoji: '👍', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }]
  const s =
    how === 'thread'
      ? open(
          { pathname: '/w/3/c/8', search: '?thread=2' },
          {
            prepare: (mw) => {
              const t = mw.w.thread
              if (t !== null) {
                t.replies.push({ ...mk(3, taro), id: 1003, parent_id: 2, body: '自分の返信', reactions: mine } as unknown as ApiMsg)
                t.lastSeq = 3
              }
            },
          },
        )
      : open('/w/3/c/8')
  const base = how === 'thread' ? REPLY_BASE : '/api/workspaces/3/conversations/8/messages/5'
  const REMOVE = `POST ${base}/reactions/remove`
  const ADD = `POST ${base}/reactions/add`
  const removing = pending()
  const adding = pending()
  s.on(REMOVE, removing.handler)
  s.on(ADD, adding.handler)
  const row = how === 'thread' ? await replyRow() : await rowWith('リアクション付き')
  const bar = within(row).getByLabelText('リアクション')
  await s.user.click(within(bar).getByRole('button', { name: '👍 1 人' }))
  await waitFor(() => expect(s.count(REMOVE)).toBe(1))
  if (queued) {
    await s.user.click(within(bar).getByRole('button', { name: 'リアクションを付ける' }))
    const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    await within(dialog).findByRole('group', { name: 'スマイリーと感情' })
    await s.user.type(within(dialog).getByLabelText('絵文字を探す'), 'いいね')
    await s.user.click(await within(dialog).findByRole('button', { name: 'サムズアップ' }))
  }
  await (how === 'thread' ? CLOSE_THREAD() : JUMP_INSIDE())
  await settleFor(40)
  const focused = document.activeElement
  if (queued) {
    expect(s.count(ADD)).toBe(0)
    const id = how === 'thread' ? 1003 : 5
    await reply(removing, json(200, { message: fullMsg({ id, seq: id === 5 ? 5 : 3, body: 'x', reactions: [] }), changed: true }))
    await waitFor(() => expect(s.count(ADD)).toBe(1))
    await reply(adding, failWith(REASON_A))
    // 行がまた見えていても、枠に出す（リアクションの失敗は、いつも枠。L-203 の K23・Q-938）。
    await expectTexts([REACT_TEXT(REASON_A, '👍')])
  } else {
    await reply(removing, failWith(REASON_A))
    await expectTexts([`#random の 👍 を外せませんでした。${REASON_A}`])
  }
  expect(document.activeElement).toBe(focused)
}

async function rebuilt(kind: 'edit' | 'delete' | 'react', how: 'thread' | 'search'): Promise<void> {
  const s = how === 'thread' ? threadScene() : open('/w/3/c/8')
  const base = how === 'thread' ? REPLY_BASE : '/api/workspaces/3/conversations/8/messages/4'
  const path = kind === 'edit' ? 'edit' : kind === 'delete' ? 'delete' : 'reactions/add'
  const key = `POST ${base}/${path}`
  const p = pending()
  s.on(key, p.handler)
  const row = how === 'thread' ? await replyRow() : await mainRow()
  if (kind === 'edit') {
    await startEdit(s, row, '直した文')
  } else if (kind === 'delete') {
    await startDelete(s, row)
  } else {
    await startReact(s, row)
  }
  await waitFor(() => expect(s.count(key)).toBe(1))
  await (how === 'thread' ? CLOSE_THREAD() : JUMP_INSIDE())
  await settleFor(40)
  const focused = document.activeElement
  await reply(p, failWith(REASON_A))
  const text = kind === 'edit' ? EDIT_TEXT(REASON_A) : kind === 'delete' ? DELETE_TEXT(REASON_A) : REACT_TEXT(REASON_A)
  await expectTexts([text])
  // 移った先から、フォーカスを取り上げない。
  expect(document.activeElement).toBe(focused)
}

describe('列だけ作り直されたときの表', () => {
  it('列だけ作り直されたときの表：メッセージの編集 × スレッドの列を閉じた：失敗は共通の枠に、操作の表の文で出す', () => rebuilt('edit', 'thread'))
  it('列だけ作り直されたときの表：メッセージの編集 × 検索の結果で同じ会話の途中へ移った：同左', () => rebuilt('edit', 'search'))
  it('列だけ作り直されたときの表：メッセージの削除 × スレッドの列を閉じた：失敗は共通の枠に、操作の表の文で出す', () => rebuilt('delete', 'thread'))
  it('列だけ作り直されたときの表：メッセージの削除 × 検索の結果で同じ会話の途中へ移った：同左', () => rebuilt('delete', 'search'))
  it('列だけ作り直されたときの表：リアクション（付ける） × スレッドの列を閉じた：失敗は共通の枠に、操作の表の文で出す', () => rebuilt('react', 'thread'))
  it('列だけ作り直されたときの表：リアクション（付ける） × 検索の結果で同じ会話の途中へ移った：同左', () => rebuilt('react', 'search'))
  it('列だけ作り直されたときの表：リアクション（外す） × スレッドの列を閉じた：失敗は共通の枠に、操作の表の文で出す', () => rebuiltUnreact('thread', false))
  it('列だけ作り直されたときの表：リアクション（外す） × 検索の結果で同じ会話の途中へ移った：同左', () => rebuiltUnreact('search', false))
  it('列だけ作り直されたときの表：リアクション（「外す」の返事を待つ間に選び、あとに回した「付ける」） × スレッドの列を閉じた：「外す」の返事のあとに送り、失敗は共通の枠に出す', () => rebuiltUnreact('thread', true))
  it('列だけ作り直されたときの表：リアクション（「外す」の返事を待つ間に選び、あとに回した「付ける」） × 検索の結果で同じ会話の途中へ移った：同左', () => rebuiltUnreact('search', true))
  it('列だけ作り直されたときの表：チャンネルに入る × スレッドの列を閉じた：共通の枠に出す（本流の「参加する」が見えていても。L-203）', async () => {
    const JOIN = 'POST /api/workspaces/3/conversations/10/join'
    const s = open(
      { pathname: '/w/3/c/10', search: '?thread=2' },
      {
        prepare: (mw) => {
          mw.w.msgs[10] = [{ ...(mw.w.msgs[8] ?? [])[1], id: 2, seq: 2 } as ApiMsg]
        },
      },
    )
    const p = pending()
    s.on(JOIN, p.handler)
    const column = await findThreadColumn()
    await s.user.click(await within(column).findByRole('button', { name: '参加する' }))
    await waitFor(() => expect(s.count(JOIN)).toBe(1))
    await pushTo('/w/3/c/10')
    await settleFor(40)
    await reply(p, failWith(REASON_A))
    const text = `#lounge に入れませんでした。${REASON_A}`
    await expectTexts([text])
    // 狭い幅で一覧へ戻っても、枠のまま。
    await s.vp.setNarrow(true)
    await pushTo('/w/3')
    await expectTexts([text])
  })
  it('列だけ作り直されたときの表：チャンネルに入る × 検索の結果で同じ会話の途中へ移った：同左', async () => {
    const r = await (OPS.find((o) => o.name === 'チャンネルに入る') as Op).make(false)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    await pushTo('/w/3/c/10?at=1')
    await settleFor(40)
    await reply(r.p, failWith(REASON_A))
    await expectTexts([r.text(REASON_A)])
  })
})

describe('共通の枠の表：同じ会話のまま、列だけ作り直された', () => {
  // 外側（枠）が作り直されないことは、列を作り直す前と後で、知らせの要素が同じもの（同じ DOM）かで確かめる
  // （作り直されると、文が同じでも別の要素になる）。
  async function check(n: number, how: 'thread' | 'search'): Promise<void> {
    const s = open(E0)
    const texts = await makeNotices(s, n)
    if (how === 'thread') {
      await pushTo(`${E0}?thread=2`)
      await findThreadColumn()
    }
    await settleFor(40)
    const before = n === 0 ? [] : within(mustFrame()).getAllByRole('alert')
    await (how === 'thread' ? pushTo(E0) : pushTo(`${E0}?at=1`))
    await settleFor(40)
    if (n === 0) {
      expect(frameOf()).toBeNull()
    } else {
      expect(noticeTexts()).toEqual(texts)
      const after = within(mustFrame()).getAllByRole('alert')
      expect(after.every((el, i) => el === before[i])).toBe(true)
    }
  }

  it('共通の枠の表：同じ会話のまま、列だけ作り直された × 空：何もしない', async () => {
    await check(0, 'thread')
  })
  it('共通の枠の表：同じ会話のまま、列だけ作り直された × 1 件：残す（外側は作り直さない。スレッドの列を閉じた）', () => check(1, 'thread'))
  it('共通の枠の表：同じ会話のまま、列だけ作り直された × 2 件以上：同左（検索の結果で同じ会話の途中へ移った）', () => check(2, 'search'))
})

// ログイン前の画面に、知らせを n 件作る（ログインの失敗・登録の失敗）。今いる画面は /login。
async function loggedOutNotices(n: number): Promise<{ s: S; texts: string[] }> {
  const s = open('/login', { world: { loggedIn: false }, handlers: { [GET_INVITE]: unusable } })
  const texts: string[] = []
  if (n >= 1) {
    const p = pending()
    s.on('POST /api/login', p.handler)
    await fillLogin(s)
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(s.count('POST /api/login')).toBe(1))
    await pushTo('/signup')
    await act(async () => {
      p.resolve(failWith(REASON_A))
    })
    texts.push(`ログインできませんでした。${REASON_A}`)
  }
  if (n >= 2) {
    const q = pending()
    s.on('POST /api/signup', q.handler)
    await s.user.type(await screen.findByLabelText('ユーザー ID'), 'hanako')
    await s.user.type(screen.getByLabelText('表示名'), '花子')
    await s.user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await s.user.click(screen.getByRole('button', { name: '登録する' }))
    await waitFor(() => expect(s.count('POST /api/signup')).toBe(1))
    await pushTo('/login')
    await act(async () => {
      q.resolve(failWith(REASON_B))
    })
    texts.push(`登録できませんでした。${REASON_B}`)
  }
  if (n > 0) {
    await expectTexts(texts)
  }
  if (currentLocation() !== '/login') {
    await pushTo('/login')
  }
  return { s, texts }
}

describe('共通の枠の表：ログイン前の画面どうしを移る', () => {
  async function walk(n: number): Promise<void> {
    const { texts } = await loggedOutNotices(n)
    for (const [path, landmark] of [
      ['/signup', () => screen.findByRole('button', { name: '登録する' })],
      [INVITE, () => screen.findByText(UNUSABLE)],
      ['/login', () => screen.findByRole('button', { name: 'ログイン' })],
    ] as const) {
      await pushTo(path)
      await landmark()
      await settleFor(40)
      if (n === 0) {
        expect(frameOf(), `${path} で枠が出てしまった`).toBeNull()
      } else {
        expect(noticeTexts(), `${path} で知らせが変わった`).toEqual(texts)
      }
    }
  }

  it('共通の枠の表：ログイン前の画面どうしを移る × 空：何もしない', () => walk(0))
  it('共通の枠の表：ログイン前の画面どうしを移る × 1 件：残す', () => walk(1))
  it('共通の枠の表：ログイン前の画面どうしを移る × 2 件以上：残す', () => walk(2))
})

describe('枠の決まり：ログイン前の画面の置き場', () => {
  const isAfter = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

  it('枠の決まり：ログイン前の画面には帯がないので、枠は画面のいちばん上（画面の中身の上）', async () => {
    await loggedOutNotices(1)
    const frame = mustFrame()
    expect(screen.queryByText(/接続が切れています/)).toBeNull()
    // 画面の中身（見出し・入力欄・ボタン）は、どれも枠より後ろ。
    for (const el of [screen.getByRole('heading', { level: 1 }), screen.getByLabelText('ユーザー ID'), screen.getByRole('button', { name: 'ログイン' })]) {
      expect(isAfter(frame, el)).toBe(true)
    }
    // 枠より前に、文字の出るものがない（いちばん上）。
    const before = Array.from(document.body.querySelectorAll('*')).filter((el) => isAfter(el, frame) && !el.contains(frame))
    expect(before.map((el) => (el.textContent ?? '').trim()).filter((t) => t !== '')).toEqual([])
  })
})

describe('S-03 の外側の表：離れたあとの知らせがあるまま、アプリの中で移ってきた', () => {
  it('S-03 の外側の表：離れたあとの知らせがあるまま、アプリの中で移ってきた × ログインしていない：ログイン前の枠に、そのまま出す', async () => {
    const { texts } = await loggedOutNotices(1)
    await pushTo(INVITE)
    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    await expectTexts(texts)
  })

  it('S-03 の外側の表：離れたあとの知らせがあるまま、アプリの中で移ってきた × ログインしている：ログインしている人の枠に、そのまま出す', async () => {
    const s = open(E0)
    const texts = await makeNotices(s, 1)
    s.on(GET_INVITE, joinable)
    await pushTo(INVITE)
    expect(await screen.findByText(ASK)).toBeInTheDocument()
    await expectTexts(texts)
  })
})

// ---- PR 前のレビューの直し（Q-345・2026-12-17）----

describe('共通の枠の表：「閉じる」を押す（見出しのない状態）', () => {
  // フォーカスが body に落ちていないこと（見えている h1、なければ main）。
  function expectScreenTop(): void {
    const active = document.activeElement as HTMLElement | null
    expect(active).not.toBeNull()
    expect(active).not.toBe(document.body)
    expect(['H1', 'MAIN']).toContain(active?.tagName)
  }

  it('共通の枠の表：「閉じる」を押す（見出しのない状態：ワークスペースの中の「見つかりません」・退出の画面） × 1 件：消して、枠ごとなくす。フォーカスは、見えている h1、なければ main へ（ワークスペースの中の「見つかりません」）', async () => {
    const s = open(E0)
    await makeNotices(s, 1)
    await pushTo('/w/3/c/xyz')
    await screen.findByText('見つかりません。')
    await s.user.click(closeButtons()[0] as HTMLElement)
    await expectNoFrame()
    expectScreenTop()
  })

  it('共通の枠の表：「閉じる」を押す（見出しのない状態：ワークスペースの中の「見つかりません」・退出の画面） × 2 件以上：その 1 件だけ消す。フォーカスは同左（同じ「見つかりません」）', async () => {
    const s = open(E0)
    const texts = await makeNotices(s, 2)
    await pushTo('/w/3/c/xyz')
    await screen.findByText('見つかりません。')
    await s.user.click(closeButtons()[0] as HTMLElement)
    await expectTexts(texts.slice(1))
    expectScreenTop()
  })
})

describe('共通の枠の表：あとに頼んだ同じ鍵の操作が成功した', () => {
  // 会話 8 の「抜ける」を、もう一度押して成功させる（鍵は leave:8）。
  async function leave8Again(s: S): Promise<void> {
    const p = await startLeave(s, 8)
    await reply(p, json(200, {}))
  }

  it('共通の枠の表：あとに頼んだ同じ鍵の操作が成功した × 空：何もしない', async () => {
    const s = open(E0)
    await leave8Again(s)
    await expectNoFrame()
  })

  it('共通の枠の表：あとに頼んだ同じ鍵の操作が成功した × 1 件：その知らせを消す。フォーカスがその知らせの「閉じる」にあったら、見出しへ', async () => {
    const s = open(E0)
    // 頼み直すと前の文は消える（L-191 の T3）ので、2 つ頼んでから、先のほうの失敗を届ける。
    // 抜けるは、返事を待つ間は 2 回目を送れない（Q-1069）ので、同じ鍵を 2 つ送れる「参加する」で見る。
    const JOIN = 'POST /api/workspaces/3/conversations/10/join'
    const startJoin = async (): Promise<Pending> => {
      const p = pending()
      s.on(JOIN, p.handler)
      const before = s.count(JOIN)
      await pushTo('/w/3/c/10')
      await userEvent.click(await screen.findByRole('button', { name: '参加する' }))
      await waitFor(() => expect(s.count(JOIN)).toBe(before + 1))
      return p
    }
    const first = await startJoin()
    await pushTo(E0)
    const p = await startJoin()
    await pushTo(E0)
    await resolveFail(first, REASON_A)
    await expectTexts([`#lounge に入れませんでした。${REASON_A}`])
    // 返事を待つ間に、枠の「閉じる」へフォーカスを移しておく（押してはいない）。
    act(() => {
      ;(closeButtons()[0] as HTMLElement).focus()
    })
    await reply(p, json(200, {}))
    await expectNoFrame()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('共通の枠の表：あとに頼んだ同じ鍵の操作が成功した × 2 件以上：その 1 件だけ消す。ほかは残す', async () => {
    const s = open(E0)
    const texts = await makeNotices(s, 2)
    await leave8Again(s)
    await expectTexts(texts.slice(1))
  })
})

describe('返事の結果ごとの決まり：ログイン切れ（確かめ直しが、別の確かめ直しに打ち切られた）', () => {
  it('返事の結果ごとの決まり：確かめ直しが打ち切られても、状態が変わらなければ、2 つとも「ログインの状態を確かめられませんでした。…」で枠に出す', async () => {
    const s = open(E0)
    const p8 = await startLeave(s, 8)
    const p9 = await startLeave(s, 9)
    await pushTo(E0)
    // 確かめ直し（GET /api/me）を待たせる。2 つ目の 401 で、1 つ目の確かめ直しは打ち切られる。
    const me = pending()
    s.on('GET /api/me', me.handler)
    await reply(p8, json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    await reply(p9, json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    await act(async () => {
      me.resolve(json(200, { user: taro }))
    })
    // 届く順は、打ち切られた方（会話 8。確かめ直しの答えを待たずに出る）が先。
    await expectTexts([leaveText(8, LOGIN_LOST), leaveText(9, LOGIN_LOST)])
  })
})

describe('操作の表：理由ごとの文の続き・鍵・無効にする（Q-345）', () => {
  it('操作の表：メッセージの編集：会話が見つからない（not_found）ときは、「 書きかけは…」を付けない（開けない場所を案内しない）', async () => {
    const r = await (OPS.find((o) => o.name === 'メッセージの編集') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, json(404, { code: 'not_found', message: 'この会話は見つかりません。' }))
    await expectTexts(['#random のメッセージを編集できませんでした。この会話は見つかりません。'])
  })

  it('操作の表：メッセージの編集：削除された（channel_deleted）ときは、その場所を開くと書きかけが出るので、続きを付ける', async () => {
    const r = await (OPS.find((o) => o.name === 'メッセージの編集') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました。' }))
    await expectTexts([r.text('このチャンネルは削除されました。')])
  })

  it('操作の表：チャンネルを作る：ワークスペースが見つからない（not_found）ときは、「 入力は…」を付けない', async () => {
    const r = await (OPS.find((o) => o.name === 'チャンネルを作る') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, json(404, { code: 'not_found', message: '見つかりません。' }))
    await expectTexts(['『開発チーム』に #planning を作れませんでした。見つかりません。'])
  })

  it('操作の表：チャンネルを作る：鍵は名前ごと（別の名前の失敗で、前の名前の知らせを差しかえない）', async () => {
    const r = await (OPS.find((o) => o.name === 'チャンネルを作る') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, failWith(REASON_A))
    await expectTexts([r.text(REASON_A)])
    // 設定の画面へ戻り、別の名前で作る → また離れて失敗。
    const q = pending()
    r.s.on('POST /api/workspaces/3/channels', q.handler)
    await pushTo('/w/3/settings')
    await screen.findByRole('heading', { name: '開発チーム の設定' })
    const box = await screen.findByRole('textbox', { name: /^名前/ })
    await r.s.user.clear(box)
    await r.s.user.type(box, 'design')
    await r.s.user.click(screen.getByRole('button', { name: '作る' }))
    await waitFor(() => expect(r.s.count('POST /api/workspaces/3/channels')).toBe(2))
    await pushTo(E0)
    await reply(q, failWith(REASON_B))
    await expectTexts([r.text(REASON_A), `『開発チーム』に #design を作れませんでした。${REASON_B} 入力は、作る画面を開くと残っています。`])
  })

  it('操作の表：招待リンクを無効にする：離れたあとの「見つかりません」も枠に出す（黙らない）', async () => {
    const r = await (OPS.find((o) => o.name === '招待リンクを無効にする') as Op).make(false)
    await startAndLeave(r)
    await reply(r.p, json(404, { code: 'not_found', message: '見つかりません。' }))
    await expectTexts([r.text('見つかりません。')])
  })

  it('操作の表：メッセージの削除：列が作り直されたあとの「見つかりません」でも、外側の一覧を読み直す（後始末。Q-343）', async () => {
    const r = await (OPS.find((o) => o.name === 'メッセージの削除') as Op).make(false)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    // 同じワークスペースの中で列を作り直す（同じ会話の途中へ）。
    await pushTo('/w/3/c/8?at=1')
    await settleFor(40)
    const before = r.s.count('GET /api/workspaces/3')
    await reply(r.p, json(404, { code: 'not_found', message: 'この会話は見つかりません。' }))
    await waitFor(() => expect(r.s.count('GET /api/workspaces/3')).toBeGreaterThan(before))
  })
})

describe('操作の表：ワークスペースを作る（離れたあとの成功）', () => {
  it('操作の表：ワークスペースを作る：外側ごと離れて（S-03）戻ってきたあとに成功が届いたら、今の外側の一覧を読み直す（左の印に出す。U-02）', async () => {
    const s = open('/workspaces/new', {
      handlers: { [`GET /api/invites/${TOKEN}`]: () => json(200, { workspace_name: '開発チーム', status: 'joinable' }) },
    })
    const p = pending()
    s.on('POST /api/workspaces', p.handler)
    await s.user.type(await screen.findByLabelText('ワークスペースの名前'), 'テスト工房')
    await s.user.click(screen.getByRole('button', { name: '作る' }))
    await waitFor(() => expect(s.count('POST /api/workspaces')).toBe(1))
    // 外側のちがう画面（ログインしている人の S-03）へ移り、また中へ戻る（外側は作り直される）。
    await pushTo(`/invite/${TOKEN}`)
    await screen.findByRole('button', { name: '参加する' })
    await pushTo(E0)
    await settleFor(60)
    const before = s.count('GET /api/workspaces')
    await reply(p, json(201, { workspace: { id: 5, name: 'テスト工房' }, general_conversation_id: 50 }))
    await waitFor(() => expect(s.count('GET /api/workspaces')).toBeGreaterThan(before))
    // 成功なので、枠には何も出さない。移りもしない。
    await expectNoFrame()
    await waitFor(() => expect(currentLocation()).toBe(E0))
  })
})

// 同じ操作をもう一度。編集・作るは、書きかけ・入力が残っている（離れたあとの知らせの文のとおり）ので、残ったまま送る。
async function retry(name: string, r: Run): Promise<void> {
  if (name === 'メッセージの編集' || name === 'スレッドの返信の編集') {
    await r.s.user.click(await screen.findByRole('button', { name: '保存' }))
    return
  }
  if (name === 'チャンネルを作る' || name === 'ワークスペースを作る') {
    await r.s.user.click(await screen.findByRole('button', { name: '作る' }))
    return
  }
  await r.start()
}

describe('操作の表：同じ操作をあとでやり直して成功したら、前の失敗の知らせを消す（Q-345 の 4）', () => {
  // 操作ごとに、鍵が失敗と成功で同じかを確かめる（1 つの操作の鍵がずれると、その操作のテストだけが落ちる）。
  // 外すもの（理由）：
  //   ・プロフィールの保存：離れるのはログイン切れ・別の人のときだけで、その人の枠は残らない（同じ人の枠に失敗が出る場面がない）
  //   ・ログアウト・ログイン・登録：成功すると人が替わる（枠ごと替わる。rules.test.ts の NO_DONE）
  const SKIP = new Set(['プロフィールの保存', 'ログアウト', 'ログイン', '登録'])
  const all: { name: string; make: () => Promise<Run> }[] = [
    ...OPS.filter((o) => !SKIP.has(o.name)).map((o) => ({ name: o.name, make: () => o.make(false) })),
    ...THREAD_OPS,
  ]
  for (const op of all) {
    it(`操作の表：${op.name}：離れたあとの失敗の知らせは、同じ操作をやり直して成功すると消える`, async () => {
      const r = await op.make()
      const home = currentLocation()
      await startAndLeave(r)
      await reply(r.p, failWith(REASON_A))
      await expectTexts([r.text(REASON_A)])
      // 元の画面へ戻り、同じ操作をもう一度（今度はすぐ成功する）。
      r.s.on(r.key, () => Promise.resolve(r.ok()))
      await pushTo(home)
      await settleFor(60)
      await retry(op.name, r)
      await waitFor(() => expect(r.s.count(r.key)).toBe(2))
      // 作れたリンクの場所の知らせは、失敗の文に差しかわって枠に出る（L-203 の段 15）。
      if (op.name === '招待リンクを作る') await expectTexts(['新しいリンクは一覧の下に足しました。'])
      else await expectNoFrame()
    })
  }
})

describe('共通の枠の表：前の人の成功が、別の人に替わったあとに届く', () => {
  // 前の人（太郎）が会話 12 の「抜ける」を押して返事を待つ間に、ほかのタブで別の人（次郎）に替わる。
  // 次郎の枠に n 件（n ≥ 1 のときは、最後の 1 件が同じ鍵 leave:12）を作ってから、太郎の成功が届く。
  async function lateSuccess(n: number): Promise<void> {
    const s = open(E0)
    const old = await startLeave(s, 12)
    await pushTo(E0)
    await switchPerson(s)
    // 作り直しで、前の人の画面の見出しにあったフォーカスは、新しい画面の見出しへ移る（Q-347）。それを待ってから操作する。
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    const texts: string[] = []
    // 新しい人の画面では、人と同じく一覧のリンクを押して会話を開く。
    const openByLink = async (conv: number) => {
      await s.user.click(await waitFor(() => listLink(CHANNEL_NAME[conv] as string)))
      await waitFor(() => expect(currentLocation()).toBe(`/w/3/c/${conv}`))
    }
    if (n >= 2) {
      await openByLink(8)
      await failLeave(s, 8, REASON_A)
      texts.push(leaveText(8, REASON_A))
    }
    if (n >= 1) {
      await openByLink(12)
      await failLeave(s, 12, REASON_B)
      texts.push(leaveText(12, REASON_B))
    }
    if (n === 0) {
      await expectNoFrame()
    } else {
      await expectTexts(texts)
    }
    await act(async () => {
      old.resolve(json(200, {}))
    })
    await settleFor(60)
    if (n === 0) {
      await expectNoFrame()
    } else {
      // 前の人の成功では、新しい人の同じ鍵の知らせを消さない（Q-340・Q-345 の 4）。
      await expectTexts(texts)
    }
  }

  it('共通の枠の表：前の人の成功が、別の人に替わったあとに届く × 空：何もしない', () => lateSuccess(0))
  it('共通の枠の表：前の人の成功が、別の人に替わったあとに届く × 1 件：消さない（同じ鍵でも、新しい人の知らせ。Q-340）', () => lateSuccess(1))
  it('共通の枠の表：前の人の成功が、別の人に替わったあとに届く × 2 件以上：消さない（同左）', () => lateSuccess(2))
})

describe('操作の表：理由ごとの文の続き（Q-345 の 1・Q-346 の 1）', () => {
  const opNamed = (name: string) => OPS.find((o) => o.name === name) as Op
  for (const code of ['kicked', 'left', 'not_joined'] as const) {
    it(`操作の表：メッセージの編集：${code} のときは、「 書きかけは…」を付けない（その会話をもう開けない）`, async () => {
      const r = await opNamed('メッセージの編集').make(false)
      await startAndLeave(r)
      await reply(r.p, json(403, { code, message: REASON_A }))
      await expectTexts([`#random のメッセージを編集できませんでした。${REASON_A}`])
    })
  }
  for (const code of ['kicked', 'left'] as const) {
    it(`操作の表：チャンネルを作る：${code} のときは、「 入力は…」を付ける（設定の画面を開くと退出の画面になり、入力した文はそこに出る。Q-346 の 1）`, async () => {
      const r = await opNamed('チャンネルを作る').make(false)
      await startAndLeave(r)
      await reply(r.p, json(403, { code, message: REASON_A }))
      await expectTexts([r.text(REASON_A)])
    })
  }
})

describe('操作の表：メッセージの編集：やり直した編集が「消された」で失敗したとき（Q-346 の 3）', () => {
  it('操作の表：メッセージの編集：前の失敗の知らせは、やり直しが「消された」で失敗し、書きかけを F-13 の知らせへ移したら消える', async () => {
    const r = await (OPS.find((o) => o.name === 'メッセージの編集') as Op).make(false)
    const home = currentLocation()
    await startAndLeave(r)
    await reply(r.p, failWith(REASON_A))
    await expectTexts([r.text(REASON_A)])
    // 戻ってやり直し、また離れる。今度は「もう消されていた」。
    const p2 = pending()
    r.s.on(r.key, p2.handler)
    await pushTo(home)
    await settleFor(60)
    await retry('メッセージの編集', r)
    await waitFor(() => expect(r.s.count(r.key)).toBe(2))
    await r.leave()
    await reply(p2, json(410, { code: 'message_deleted', message: 'このメッセージは削除されました。' }))
    await expectNoFrame()
  })
})

describe('ほかのタブで別の人がログインし、画面が作り直されたときのフォーカス（U-06）', () => {
  it('フォーカスのあった所（前の人の画面の見出し）が作り直しで消えたら、新しい画面の見出しへ移す（迷子にしない）', async () => {
    const s = open('/w/3/c/8')
    // 一覧のリンクで会話を移ると、フォーカスがある状態になる。
    await s.user.click(await waitFor(() => listLink('general')))
    await waitFor(() => expect(currentLocation()).toBe(E0))
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    await switchPerson(s)
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    expect((document.activeElement as HTMLElement).isConnected).toBe(true)
  })

  it('何も選んでいなかったときは、作り直しても動かさない', async () => {
    const s = open(E0)
    await settleFor(40)
    ;(document.activeElement as HTMLElement | null)?.blur()
    await switchPerson(s)
    await settleFor(60)
    expect(document.activeElement).toBe(document.body)
  })
})

describe('プロフィールの覚えの表', () => {
  const DRAFT = 'raisechat:profile-draft:1'
  const profileOp = () => OPS.find((o) => o.name === 'プロフィールの保存') as Op

  it('プロフィールの覚えの表：成功 × 覚え＝送ったもの：消す（保存済みの値を、ログインし直したときに「保存していない」として戻さない）', async () => {
    const r = await profileOp().make(false)
    await startAndLeave(r)
    expect(JSON.parse(sessionStorage.getItem(DRAFT) ?? 'null')).toEqual({ displayName: '山田 新太郎' })
    await reply(r.p, r.ok())
    await waitFor(() => expect(sessionStorage.getItem(DRAFT)).toBeNull())
  })

  it('プロフィールの覚えの表：成功 × 送ったあとに、さらに変えた欄がある：残す（保存していない変更）', async () => {
    const r = await profileOp().make(false)
    await r.start()
    await waitFor(() => expect(r.s.count(r.key)).toBe(1))
    // 返事を待つ間に、さらに変えた（入力欄は保存中も書ける）。
    const box = await screen.findByRole('textbox', { name: '表示名' })
    await r.s.user.type(box, '二')
    await waitFor(() => expect(JSON.parse(sessionStorage.getItem(DRAFT) ?? 'null')).toEqual({ displayName: '山田 新太郎二' }))
    await r.leave()
    await reply(r.p, r.ok())
    await settleFor(80)
    expect(JSON.parse(sessionStorage.getItem(DRAFT) ?? 'null')).toEqual({ displayName: '山田 新太郎二' })
  })

  it('プロフィールの覚えの表：成功 × 覚えがない：何もしない', async () => {
    const r = await profileOp().make(false)
    await startAndLeave(r)
    sessionStorage.removeItem(DRAFT)
    await reply(r.p, r.ok())
    await settleFor(80)
    expect(sessionStorage.getItem(DRAFT)).toBeNull()
    expect(frameOf()).toBeNull()
  })
})

describe('あとに回した「付ける」の表', () => {
  const MINE = [{ emoji: '👍', count: 1, mine: true, users: [{ id: 1, display_name: '山田 太郎' }] }]
  const REMOVE5 = 'POST /api/workspaces/3/conversations/8/messages/5/reactions/remove'
  const ADD5 = 'POST /api/workspaces/3/conversations/8/messages/5/reactions/add'
  const cleared5 = () => json(200, { message: fullMsg({ id: 5, seq: 5, body: 'リアクション付き', reactions: [] }), changed: true })

  // 本流のメッセージ 5（自分の 👍）で「外す」を押して返事を待たせ、部品で 👍 を選んで「付ける」をあとに回す。
  async function queueOn5(s: S): Promise<{ removing: ReturnType<typeof pending>; bar: HTMLElement }> {
    const removing = pending()
    s.on(REMOVE5, removing.handler)
    const row = await rowWith('リアクション付き')
    const bar = within(row).getByLabelText('リアクション')
    await s.user.click(within(bar).getByRole('button', { name: '👍 1 人' }))
    await waitFor(() => expect(s.count(REMOVE5)).toBe(1))
    await pickThumbsUp(s, bar)
    return { removing, bar }
  }
  async function pickThumbsUp(s: S, bar: HTMLElement): Promise<void> {
    await s.user.click(within(bar).getByRole('button', { name: 'リアクションを付ける' }))
    const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
    await within(dialog).findByRole('group', { name: 'スマイリーと感情' })
    await s.user.type(within(dialog).getByLabelText('絵文字を探す'), 'いいね')
    await s.user.click(await within(dialog).findByRole('button', { name: 'サムズアップ' }))
  }

  it('あとに回した「付ける」の表：「付ける」が 1 つ × 何も押さずに「外す」の返事が来た：送る', async () => {
    const s = open('/w/3/c/8')
    s.on(ADD5, () => Promise.resolve(cleared5()))
    const { removing } = await queueOn5(s)
    await settleFor(40)
    expect(s.count(ADD5)).toBe(0)
    await reply(removing, cleared5())
    await waitFor(() => expect(s.count(ADD5)).toBe(1))
  })

  it('あとに回した「付ける」の表：「付ける」が 1 つ × 「外す」が失敗した：送る（付けたいという操作は別）', async () => {
    const s = open('/w/3/c/8')
    s.on(ADD5, () => Promise.resolve(cleared5()))
    const { removing } = await queueOn5(s)
    await reply(removing, failWith(REASON_A))
    await waitFor(() => expect(s.count(ADD5)).toBe(1))
  })

  it('あとに回した「付ける」の表：「付ける」が 1 つ × 列が作り直された（押していない）：送る。失敗は枠へ（Q-938）', () => rebuiltUnreact('search', true))

  it('あとに回した「付ける」の表：「付ける」が 1 つ × 作り直した列で同じ組を押した：送らない（最後に押したものに合わせる）', async () => {
    const s = open('/w/3/c/8')
    s.on(ADD5, () => Promise.resolve(cleared5()))
    const { removing } = await queueOn5(s)
    await pushTo('/w/3/c/8?at=1')
    const removing2 = pending()
    s.on(REMOVE5, removing2.handler)
    const newRow = await rowWith('リアクション付き')
    await s.user.click(within(within(newRow).getByLabelText('リアクション')).getByRole('button', { name: '👍 1 人' }))
    await waitFor(() => expect(s.count(REMOVE5)).toBe(2))
    await reply(removing, cleared5())
    await reply(removing2, json(200, { message: fullMsg({ id: 5, seq: 5, body: 'リアクション付き', reactions: [] }), changed: false }))
    await settleFor(80)
    expect(s.count(ADD5)).toBe(0)
  })

  it('あとに回した「付ける」の表：「付ける」が 1 つ × 本流とスレッドのもう片方の列で同じ組を押した：送らない（同左）', async () => {
    // 親（メッセージ 2）は、本流とスレッドの列の両方に出ている。両方とも自分の 👍 付き。
    const s = open(
      { pathname: '/w/3/c/8', search: '?thread=2' },
      {
        prepare: (mw) => {
          mw.w.msgs[8] = (mw.w.msgs[8] ?? []).map((m) => (m.id === 2 ? ({ ...m, reactions: MINE } as unknown as ApiMsg) : m))
          if (mw.w.thread !== null) {
            mw.w.thread.parent = { ...mw.w.thread.parent, reactions: MINE } as unknown as ApiMsg
          }
        },
      },
    )
    const REMOVE2 = 'POST /api/workspaces/3/conversations/8/messages/2/reactions/remove'
    const ADD2 = 'POST /api/workspaces/3/conversations/8/messages/2/reactions/add'
    const cleared2 = () => json(200, { message: fullMsg({ id: 2, seq: 2, body: '本文2', reply_count: 2, reactions: [] }), changed: true })
    const removing = pending()
    s.on(REMOVE2, removing.handler)
    s.on(ADD2, () => Promise.resolve(cleared2()))
    const col = await findThreadColumn()
    // 本流の親の行（スレッドの列の外）。
    const mainRow = await waitFor(() => {
      const hit = screen
        .getAllByRole('listitem')
        .find((li) => !col.contains(li) && (li.textContent ?? '').includes('本文2') && li.querySelector('time') !== null)
      if (hit === undefined) {
        throw new Error('本流の親の行がない')
      }
      return hit
    })
    const mainBar = within(mainRow).getByLabelText('リアクション')
    await s.user.click(within(mainBar).getByRole('button', { name: '👍 1 人' }))
    await waitFor(() => expect(s.count(REMOVE2)).toBe(1))
    await pickThumbsUp(s, mainBar)
    // スレッドの列の親で、同じ 👍 を押す（そちらはまだ自分が付けている形）。
    const removing2 = pending()
    s.on(REMOVE2, removing2.handler)
    const threadBar = within(col).getAllByLabelText('リアクション')[0] as HTMLElement
    await s.user.click(within(threadBar).getByRole('button', { name: '👍 1 人' }))
    await waitFor(() => expect(s.count(REMOVE2)).toBe(2))
    await reply(removing, cleared2())
    await reply(removing2, json(200, { message: fullMsg({ id: 2, seq: 2, body: '本文2', reply_count: 2, reactions: [] }), changed: false }))
    await settleFor(80)
    expect(s.count(ADD2)).toBe(0)
  })

  it('あとに回した「付ける」の表：「付ける」が 1 つ × 別の絵文字・別のメッセージを押した：送る（ちがう組）', async () => {
    const s = open('/w/3/c/8')
    s.on(ADD5, () => Promise.resolve(cleared5()))
    s.on('POST /api/workspaces/3/conversations/8/messages/4/reactions/add', () => Promise.resolve(json(200, { message: fullMsg(), changed: true })))
    const { removing } = await queueOn5(s)
    // 別のメッセージ（自分の本文）に、部品から付ける。
    await startReact(s, await mainRow())
    await waitFor(() => expect(s.count('POST /api/workspaces/3/conversations/8/messages/4/reactions/add')).toBe(1))
    await reply(removing, cleared5())
    await waitFor(() => expect(s.count(ADD5)).toBe(1))
  })
})

// ---- 操作の回数の上限（docs/matrix-user-limits.md の P17〜P22・P27・P29〜P33）----
// 断り（429）の扱いを変えていない操作も、全部、理由が出て、もう一度押せて、同じ合言葉で送る。操作の表（OPS）をそのまま使う。

describe('操作の表：回数の断り（429）', () => {
  const LIMIT = '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。'
  const refused = () => json(429, { code: 'rate_limited', message: LIMIT, retry_after_seconds: 1 })
  const press = (name: string | RegExp) => async (r: Run) => r.s.user.click(await screen.findByRole('button', { name }))
  // 断りのあと、入力や窓が残っている操作は、ボタンだけをもう一度押す。ほかは最初から押し直す。
  const AGAIN: Record<string, (r: Run) => Promise<void>> = {
    メッセージの編集: press('保存'),
    チャンネルに招待: press('招待する'),
    'DM を始める': async (r) => r.s.user.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: /佐藤 三郎/ })),
    チャンネルを作る: press('作る'),
    ワークスペースを作る: press('作る'),
    プロフィールの保存: press('保存する'),
    // 確かめの行は、断られても開いたまま残る。決めるほうを、もう一度押す。
    チャンネルの削除: (r) => pressConfirmOk(r.s, /を削除しますか？/),
    招待リンクを無効にする: (r) => pressConfirmOk(r.s, 'このリンクを無効にしますか？ 渡した相手は入れなくなります。'),
    退出させる: (r) => pressConfirmOk(r.s, '鈴木 次郎さんを退出させますか？'),
    オーナーを譲る: (r) => pressConfirmOk(r.s, '鈴木 次郎さんにオーナーを譲りますか？ あなたはオーナーではなくなります'),
    ワークスペースをやめる: (r) => pressConfirmOk(r.s, 'デザイン をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。', 'キャンセル'),
  }
  // 断りのあとも残る入力。
  const KEPT: Record<string, string[]> = {
    メッセージの編集: ['直した文'],
    チャンネルを作る: ['planning'],
    ワークスペースを作る: ['テスト工房'],
    プロフィールの保存: ['山田 新太郎'],
  }
  // ログイン・登録・ログアウトは、人ごとの上限で数えない。招待リンクの無効も数えないが、ほかと同じ扱いになることを一緒に見る。
  const counted = OPS.filter((o) => !['ログイン', '登録', 'ログアウト'].includes(o.name))

  it('429 を当てる操作は 18 個（表がやせたら気づく）', () => expect(counted).toHaveLength(18))

  for (const op of counted) {
    it(`回数の断り：${op.name}：理由が出て、入力が残り、もう一度押すと同じ合言葉で送る`, async () => {
      const r = await op.make(false)
      const keys: unknown[] = []
      let limited = true
      r.s.on(r.key, (body) => {
        keys.push((body as { client_key?: string } | undefined)?.client_key)
        return limited ? refused() : r.ok()
      })
      await r.start()
      const own = OWN_TEXT.includes(op.name)
      expect((await screen.findAllByText(new RegExp(LIMIT))).length).toBe(own ? 2 : 1)
      // 画面にいても枠に出す（L-203 の K24）。窓の中の操作だけは、画面の中。編集は、欄にも枠にも出す（Q-1068。欄が見えているので「その会話を開くと」は付けない）。
      if (own) await expectTexts([r.text(LIMIT).replace(' 書きかけは、その会話を開くと残っています。', '')])
      else if (!IN_DIALOG.includes(op.name)) await expectTexts([r.text(LIMIT)])
      else expect(frameOf()).toBeNull()
      for (const text of KEPT[op.name] ?? []) {
        expect(screen.getByDisplayValue(text)).toBeInTheDocument()
      }
      limited = false
      await (AGAIN[op.name] ?? (() => r.start()))(r)
      await waitFor(() => expect(r.s.count(r.key)).toBe(2))
      expect(keys[1]).toBe(keys[0])
      await waitFor(() => expect(screen.queryByText(new RegExp(LIMIT))).toBeNull())
    })

    if (op.name !== 'プロフィールの保存') {
      it(`回数の断り：${op.name}：待つ間に離れたら、枠に「操作の文＋理由」`, async () => {
        const r = await op.make(false)
        await startAndLeave(r)
        await reply(r.p, refused())
        await expectTexts([r.text(LIMIT)])
      })
    }
  }
})
