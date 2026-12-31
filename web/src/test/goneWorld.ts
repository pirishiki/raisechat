import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, vi } from 'vitest'
import { loadEmojiData } from '../emoji/emojiData.ts'
import { readMessageDraft } from '../lib/messageDrafts.ts'
import { setSpreadForTest } from '../lib/spreadReader.ts'
import { FakeXHR, att, file, fileInput, installBrowserStubs, previewNames } from './attachWorld.tsx'
import { T as ET, ch, connect } from './editWorld.tsx'
import { lastSocket } from './fakeWebSocket.ts'
import { flush, holdClock, pass, until } from './heldClock.ts'
import { json, renderApp } from './helpers.tsx'
import { installReactions } from './reactionWorld.tsx'
import { T, closeButton, jiro, mainItems, mainRowWith, makeThreadWorld, threadColumn, trange, type TMsg } from './threadWorld.tsx'

// L-194：抜けただけなのに「削除されました」になる。場面の一覧（表 1〜5・版の入れ替え）を、1 マス 1 本のテストにしたもの。
// 期待は、一覧（直したあとの姿）から書いてある。名前の終わりの「/A5/T1」などが、表のマス。
//
// 記号：
//   A1 200（ある）／A2 200（消された・返信が残る）／A3 200（消された・返信 0 件）／A4 404 message_not_found／
//   A5 404 not_found（会話が読めない）／A6 410 channel_deleted／A7 401・409（人が替わった）／A8 500・届かない・code のない 404
//   T1 閉じたスレッドの確かめ／T2 編集の相手探し／T3 スレッドの列
//
// 偽のサーバーは、直したあとの本物の答えにする（下の answer）。根拠（server/internal の中）：
//   - 会話が読めない：message の conversationOf・scanTarget（ErrNotFound）→ httpapi/message.go の writeMessageReadError・writeChangeError
//     → httpapi/workspace.go の notFoundResponse の { code:'not_found', message:'見つかりません' }。送信（send）も同じ。
//   - 会話は読めるが、その番号がない・返信の番号を親に指した：message の conversationOf・scanTarget・canRead（ErrMessageNotFound）
//     → httpapi/message.go の writeMessageNotFound の { code:'message_not_found', message:'このメッセージは見つかりません。' }（決まり K1）。
//   - 送信の返信先がない：httpapi/message.go の codeParentNotFound（threadWorld の偽物が同じ形で返す）。
//   - 削除されたチャンネル：httpapi/channel.go の writeChannelDeleted の 410 channel_deleted。
//   - 抜けたプライベート：一覧に入らない（workspace/service.go の会話の一覧の問い合わせ）。
//   - 退出・やめた：GET /workspaces/3 は 404 kicked・left（httpapi/members.go）。会話の呼び出しは not_found
//     （channel/service.go の AccessSQL が、active でない人の行を返さない）。
//   - ログインが切れた：httpapi/auth.go の 401。人が替わった：httpapi/workspace.go の 409 user_changed。
//   - 使えない添付：409 attachment_unavailable。

export const TEXT = '残った返信の書きかけ'
export const EDIT = '直しかけの文'
export const NAME = 'only.png'
export const CONV_GONE = 'この会話は見つかりません。'
export const CHANNEL_DELETED = 'このチャンネルは削除されました。'

// テストの前後の片づけ。使うテストのファイルの先頭で 1 回呼ぶ。
export function installGoneHooks() {
  // 絵文字の表（約 160KB）を、先に読んでおく。最初に窓を開いた時に読むと、heldClock の until が回数で打ち切る
  // （本物の時間では約 40 ミリ秒）ので、混んだ PC では間に合わずに落ちる。
  beforeAll(() => loadEmojiData())
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: () => {} })
  })
  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    localStorage.clear()
    sessionStorage.clear()
    FakeXHR.instances = []
  })
}

// ---- 偽のサーバー ----

export const general = ch(8, 'general', { general: true })
export const secret = { ...ch(7, 'secret'), is_private: true }

export const C7 = '/api/workspaces/3/conversations/7/messages'
export const WS = /^GET \/api\/workspaces\/3$/
export const MAIN = new RegExp(`^GET ${C7}$`)
export const POST = new RegExp(`^POST ${C7}$`)
export const replies = (id: number) => new RegExp(`^GET ${C7}/${id}/replies`)
export const one = (id: number) => new RegExp(`^GET ${C7}/${id}$`)

export type Answer = () => Response | Promise<Response>
export const notFound = () => json(404, { code: 'not_found', message: '見つかりません' })
export const down: Answer = () => json(500, { code: 'internal', message: 'サーバーの中で失敗しました' })
export const offline: Answer = () => Promise.reject(new TypeError('Failed to fetch'))
// あいだの仕組みの返事（code がない）。画面は「届かなかった」と読む（api/client.ts の errorFromResponse）。
export const noCode: Answer = () => new Response('<html>Not Found</html>', { status: 404 })

// dm：会話 7 を、一覧にある DM にする（相手は次郎。partnerActive が false なら、もうワークスペースにいない）。
export function setup(messages: TMsg[] = trange(1, 5), dm?: { partnerActive: boolean }) {
  const w =
    dm === undefined
      ? makeThreadWorld({ messages, channels: [general, secret] })
      : makeThreadWorld({
          messages,
          channels: [general],
          dms: [{ id: 7, partner: { ...jiro, get active() { return dm.partnerActive } } }],
        })
  installReactions(w)
  installBrowserStubs()
  const real = globalThis.fetch
  const s = {
    // この人が、この会話・ワークスペースを読めるか。
    access: 'in' as 'in' | 'left' | 'kicked' | 'quit',
    // 古いサーバー（V2）：メッセージがない時も not_found。
    old: false,
    refuseAttachments: false,
    calls: [] as string[],
    from: 0,
    fails: [] as { re: RegExp; answer: Answer }[],
    holds: [] as { re: RegExp; hit: boolean; go: (answer?: Answer) => void }[],
    gate: null as null | { re: RegExp; open: Promise<void> },
  }

  const answer = async (key: string, input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = (key.split(' ')[1] ?? '').split('?')[0] ?? ''
    if (path !== '/api/me' && path !== '/api/login') {
      if (w.me === null) {
        return json(401, { code: 'unauthenticated', message: 'ログインしてください' })
      }
      const as = new Headers(init?.headers).get('X-RaiseChat-User')
      if (as !== null && as !== String(w.me.id)) {
        return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })
      }
    }
    if (path === '/api/unread') {
      return json(200, { workspaces: [] })
    }
    if (/^\/api\/(attachments\/\d+\/delete|attachment-uploads\/[^/]+\/cancel)$/.test(path)) {
      return new Response(null, { status: 204 })
    }
    if (/^\/api\/workspaces\/3\/conversations\/8\/read$/.test(path)) {
      return new Response(null, { status: 204 })
    }
    if (path.startsWith('/api/workspaces/3/conversations/7/')) {
      if (s.access !== 'in') {
        return notFound()
      }
      if (w.deletedChannels.has(7)) {
        return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
      }
      if (path.endsWith('/read')) {
        return new Response(null, { status: 204 })
      }
      const hit = /\/messages\/(\d+)(\/replies)?/.exec(path)
      if (hit !== null) {
        const target = w.find(Number(hit[1]))
        if (target === undefined || (hit[2] !== undefined && target.parent_id !== null)) {
          return s.old ? notFound() : json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
        }
      }
      if (s.refuseAttachments && POST.test(key)) {
        const ids = (JSON.parse(String(init?.body)) as { attachment_ids: number[] }).attachment_ids
        return json(409, { code: 'attachment_unavailable', message: '使えなくなった添付があります', attachment_ids: ids })
      }
    }
    if (s.access === 'kicked' || s.access === 'quit') {
      if (/^GET \/api\/workspaces\/3(\/members)?$/.test(key)) {
        return s.access === 'kicked'
          ? json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
          : json(404, { code: 'left', message: 'このワークスペースをやめました' })
      }
      if (key === 'GET /api/workspaces') {
        return json(200, { workspaces: [] })
      }
    }
    return real(input, init)
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`
    s.calls.push(key)
    const aborted = (reject: (e: unknown) => void) =>
      init?.signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
    const gate = s.gate
    if (gate !== null && gate.re.test(key)) {
      await new Promise<void>((resolve, reject) => {
        aborted(reject)
        void gate.open.then(resolve)
      })
    }
    const f = s.fails.findIndex((x) => x.re.test(key))
    if (f >= 0) {
      return (s.fails.splice(f, 1)[0] as { answer: Answer }).answer()
    }
    const h = s.holds.find((x) => !x.hit && x.re.test(key))
    if (h !== undefined) {
      h.hit = true
      return new Promise<Response>((resolve, reject) => {
        aborted(reject)
        // 答えは、返す時の様子で決める（待つ間に抜けた、が入る）。
        h.go = (given) => void Promise.resolve().then(given ?? (() => answer(key, input, init))).then(resolve, reject)
      })
    }
    return answer(key, input, init)
  })

  const x = {
    w,
    s,
    // 次の 1 回だけ、返事を待たせる。
    hold(re: RegExp) {
      const h = { re, hit: false, go: (_given?: Answer): void => { throw new Error(`まだ呼ばれていない ${String(re)}`) } }
      s.holds.push(h)
      return h
    },
    // 返事が遅い（頼み直しても遅い）。返す関数で、全部返る。
    slow(re: RegExp) {
      let open = () => {}
      s.gate = { re, open: new Promise<void>((resolve) => { open = resolve }) }
      return () => {
        s.gate = null
        open()
      }
    },
    failOnce: (re: RegExp, answerOnce: Answer = down) => void s.fails.push({ re, answer: answerOnce }),
    // ここから数え直す。
    mark: () => void (s.from = s.calls.length),
    count: (re: RegExp) => s.calls.slice(s.from).filter((k) => re.test(k)).length,

    // ---- 起きること ----
    // 別の端末で、このチャンネルを抜けた（知らせは、まだ届いていない）。
    leave() {
      s.access = 'left'
      w.channels = [general]
    },
    kick: () => void (s.access = 'kicked'),
    quit: () => void (s.access = 'quit'),
    rejoin() {
      s.access = 'in'
      w.channels = [general, secret]
    },
    // その番号のメッセージがない（本物では、手で打った番号だけ。J4）。画面から見ると同じなので、行をなくして起こす。
    vanish(...ids: number[]) {
      w.msgs = w.msgs.filter((m) => !ids.includes(m.id) && !ids.includes(m.parent_id ?? 0))
    },
  }
  return x
}
export type X = ReturnType<typeof setup>

// ---- 画面を触る手伝い（開き終えたら、時計は手で進める） ----

export async function start(path = '/w/3/c/7') {
  vi.useRealTimers()
  // 開き終えるまでは、ずらさずに読む。2 回目に開く時（読み込み直す）は、下で決めた 90 が残っている。そのままだと、つながった合図（hello）の
  // 待ちだけが本物の時計で始まり、下で偽の時計に替えたあとも本物で進む：機械の速さで、読み直しが手順の途中に割りこむ・来ないまま終わる。
  setSpreadForTest(() => 0)
  renderApp(path)
  await connect()
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await act(async () => void (await new Promise((r) => setTimeout(r, 60))))
  holdClock()
  setSpreadForTest(() => 90)
}
// 長い時間は 1 秒ずつ進める（一気に進めると、「返事 → 描き直し → 次の待ち」とつながるくり返しを数え落とす）。
export const later = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1_000) {
    await flush(4)
    await pass(Math.min(left, 1_000))
    await flush(8)
  }
}
export const button = (scope: HTMLElement, name: string | RegExp) => within(scope).getByRole('button', { name })
export const click = async (el: HTMLElement) => {
  fireEvent.click(el)
  await flush(8)
}
export const go = (cid: number) =>
  click(screen.getAllByRole('link').find((a) => a.getAttribute('href') === `/w/3/c/${cid}`) as HTMLElement)
export const replyButton = (n: number) => button(mainRowWith(`本文${n}`), /スレッドで返信/)
export const replyInput = () => within(threadColumn()).queryByRole<HTMLTextAreaElement>('textbox', { name: '返信' })
export const threadBox = () => {
  const box = replyInput()
  if (box === null) {
    throw new Error('返信の入力欄がない')
  }
  return box
}
export async function openThread(n = 2) {
  await click(replyButton(n))
  await until(() => expect(replyInput()).not.toBeNull())
  await flush(4)
}
export async function type(box: HTMLElement, text: string) {
  fireEvent.change(box, { target: { value: text } })
  await flush(3)
}
export const closeThread = () => click(closeButton())
export const lineDown = () => act(() => lastSocket().serverClose(1006))
export function lineBack() {
  lineDown()
  act(() => void window.dispatchEvent(new Event('online')))
  act(() => lastSocket().serverHello())
}
export async function release(...go: (() => void)[]) {
  act(() => go.forEach((f) => f()))
  await flush(12)
}
export async function login() {
  await until(() => expect(screen.getByLabelText('ユーザー ID')).toBeTruthy())
  fireEvent.change(screen.getByLabelText('ユーザー ID'), { target: { value: 'taro' } })
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password-1234' } })
  await click(screen.getByRole('button', { name: 'ログイン' }))
  await until(() => expect(mainItems().length).toBeGreaterThan(0))
  await later(300)
}
// 添付を選ぶ。done でなければ、アップロードは途中のまま。
export async function attach(done = true, scope: HTMLElement = threadColumn()) {
  const n = FakeXHR.instances.length
  fireEvent.change(fileInput(scope), { target: { files: [file(NAME, 'image/png')] } })
  await until(() => expect(FakeXHR.instances).toHaveLength(n + 1))
  if (done) {
    ;(FakeXHR.instances[n] as FakeXHR).respond(201, { attachment: att(500, NAME, { size_bytes: 8 }) })
  }
  await flush(6)
  expect(previewNames(scope)).toEqual([NAME])
}

// ---- 画面に出ているもの ----

// 「このメッセージは削除されました。書いていた文がありました。…」の枠（文と、添付の名前）。
export const lost = () =>
  screen.queryAllByText(T.DELETED_NOTICE).map((p) => {
    const box = p.closest('.channel-notice') as HTMLElement
    return {
      text: box.querySelector('textarea')?.value ?? '',
      files: (box.textContent ?? '').includes(NAME) ? [NAME] : [],
    }
  })
export const lostTexts = () => lost().map((l) => l.text)
export const draft = (parentId: number) => readMessageDraft(1, { conversationId: 7, parentId })
export const mainDraft = () => readMessageDraft(1, 7)
// 知らせ・退出の画面に出ている、書きかけの文（書き換えられない入力）。
export const readonlyTexts = () =>
  [...document.querySelectorAll('textarea')].filter((t) => t.readOnly).map((t) => t.value).join('\n')
// 書き換えられる編集の欄の文。
export const editBoxes = () => [...document.querySelectorAll<HTMLTextAreaElement>('.msg-edit textarea')].filter((t) => !t.readOnly).map((t) => t.value)
export const notLoaded = () => screen.queryByText(ET.NOT_LOADED)
export const leftNotice = () => screen.queryByText('#secret から抜けました')
export const inColumn = (text: string) => within(threadColumn()).queryByText(text)

// もう一度入って（招待されて）、その会話を開く。
export async function comeBack(x: X) {
  x.rejoin()
  lineBack()
  await later(300)
  await later(300)
  await go(7)
  await until(() => expect(mainItems().length).toBeGreaterThan(0))
  await later(300)
  expect(leftNotice()).toBeNull()
}
// 入り直すと、返信の入力欄に戻っている（枠は出ない）。
export async function backInThread(x: X, text = TEXT, n = 2) {
  await comeBack(x)
  expect(lost()).toEqual([])
  await openThread(n)
  expect(threadBox().value).toBe(text)
}
// 入り直すと、本流の編集の欄が、書いていた文で開く。
export async function backInEdit(x: X) {
  await comeBack(x)
  await later(300)
  expect(lost()).toEqual([])
  await until(() => expect(editBoxes()).toEqual([EDIT]))
}

// ---- 確かめる所（T1〜T3）まで進める。change は、返事が来る前に起きること ----

// T1：返信を書いて閉じ、ほかの会話へ移って戻る。戻った時の「親がまだあるか」の返事を待たせておく。
export async function closedCheck(x: X, change: () => void, answer?: Answer) {
  await start()
  await openThread()
  await type(threadBox(), TEXT)
  await closeThread()
  await go(8)
  const h = x.hold(replies(2))
  await go(7)
  await until(() => expect(h.hit).toBe(true))
  change()
  x.mark()
  await release(() => h.go(answer))
}

// T2：古いメッセージを直しかけて、ほかの会話へ移って戻る（新しい 50 件に入っていないので、サーバーに聞く）。
export async function editCheck(x: X, change: () => void, answer?: Answer) {
  await start()
  await click(screen.getByRole('button', { name: T.OLDER }))
  await until(() => expect(mainRowWith('本文2')).toBeTruthy())
  const row = mainRowWith('本文2')
  await click(button(row, '編集'))
  await type(row.querySelector('.msg-edit textarea') as HTMLElement, EDIT)
  await go(8)
  const h = x.hold(one(2))
  await go(7)
  await until(() => expect(h.hit).toBe(true))
  change()
  x.mark()
  await release(() => h.go(answer))
}
export const many = () => trange(1, 60)

// T3：返信を書いて閉じ、同じスレッドをまた開く。その読み込みの返事を待たせておく。
export async function columnCheck(x: X, change: () => void, answer?: Answer) {
  await start()
  await openThread()
  await type(threadBox(), TEXT)
  await closeThread()
  const h = x.hold(replies(2))
  await click(replyButton(2))
  await until(() => expect(h.hit).toBe(true))
  change()
  x.mark()
  await release(() => h.go(answer))
}

// 表 3・4 の「E2」：線が切れている間に change が起きて、スレッドを閉じる。
export async function offlineClose(x: X, change: () => void) {
  lineDown()
  change()
  x.mark()
  await closeThread()
  await flush(8)
}
