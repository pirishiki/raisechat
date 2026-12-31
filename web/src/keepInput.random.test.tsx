import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { installKeepInput, removeKeepInputForTest } from './lib/keepInput.ts'
import { readMessageDraft, resetMessageDraftMemory, type DraftPlace } from './lib/messageDrafts.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { push } from './test/editWorld.tsx'
import { FakeWebSocket, lastSocket, lineAlive } from './test/fakeWebSocket.ts'
import { json, renderApp, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { interruptInput } from './test/interrupt.ts'
import { makeThreadWorld, rep, tmk } from './test/threadWorld.tsx'

// L-128 の場面の一覧（docs/matrix-keep-input.md）の段 5。打つ・変換・送る・返事の遅れと入れ替わり・読み直し・
// 親が消える・読み込み直し・ログイン切れ・ほかのタブの知らせ（線の知らせ・ログアウト）を、種から作った順番で混ぜ、1 手ごとに V1・V2 を見る。
// V1：打った目印「〔12〕」が、どこか（欄・知らせの枠・薄いメッセージ・覚え・サーバー）にあり、入力欄は欄・React・書きかけが同じ。
// V2：1 回の入力で、書きかけを書くのは 1 回。
// 入力のたびに、test/interrupt.ts が「React が受け取る前の描き直し」をまねて、待たせてある返事を渡す。
// 落ちたら、文に「種の番号」と「そこまでの手順」が出る。
//
// ふだんは 100 通り。広く流す時：KEEP_SEEDS=600 を付ける（順番札を通す）。
const SEED_FROM = Number(process.env.KEEP_SEED_FROM ?? 1)
const SEEDS = Number(process.env.KEEP_SEEDS ?? 100)
const STEPS = 14

beforeEach(() => {
  window.localStorage.clear()
})

// 種から同じ順番を作る乱数（mulberry32）。
function random(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const POST = /^POST \/api\/workspaces\/3\/conversations\/7\/messages$/
const THREAD: DraftPlace = { conversationId: 7, parentId: 2 }
const URL_PATH = '/w/3/c/7?thread=2'

const tick = () =>
  act(async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
  })

// どの手順を何回通ったか（0 の手順があれば、その見方は何も確かめていない）。
const looked: Record<string, number> = {}
const saw = (k: string) => void (looked[k] = (looked[k] ?? 0) + 1)

type Flight = { body: string; done: boolean; stored: boolean; run: () => Promise<Response>; settle: (r: () => Promise<Response>) => void }

async function run(seed: number) {
  window.sessionStorage.clear()
  window.localStorage.clear()
  resetMessageDraftMemory()
  resetOutboxInFlight()
  // 前の種の終わりの vi.unstubAllGlobals で、線の偽物（setup.ts）も外れるので、入れ直す。
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  const next = random(seed)
  const pick = <V,>(list: readonly V[]): V => list[Math.floor(next() * list.length)] as V
  const w = makeThreadWorld({ messages: [tmk(1, { body: '一つ目' }), tmk(2, { body: '親の文' }), rep(1001, 2, { seq: 1, body: '前の返信', change_seq: 0 })] })
  const me = w.me
  const log: string[] = []
  const where = () => `種 ${seed}：${log.join(' → ')}`

  // ---- 偽のサーバー：送信だけを待たせる。ログインが切れている間は 401 ----
  const flights: Flight[] = []
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`
    if (w.me === null && !/\/api\/(me|login)$/.test(key)) {
      return Promise.resolve(json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    }
    if (!POST.test(key)) {
      return inner(input, init)
    }
    const body = (JSON.parse(String(init?.body)) as { body: string }).body
    return new Promise<Response>((resolve, reject) => {
      const f: Flight = {
        body,
        done: false,
        stored: false,
        run: async () => {
          const res = await inner(input, { ...init, signal: undefined })
          f.stored ||= res.ok
          return res
        },
        settle: (r) => {
          f.done = true
          void r().then(resolve, reject)
        },
      }
      init?.signal?.addEventListener('abort', () => {
        f.done = true
        reject(new DOMException('やめた', 'AbortError'))
      })
      flights.push(f)
    })
  })

  const answer = (status: number, code: string) => () => Promise.resolve(json(status, { code, message: '断り', fields: { body: 'だめな文です' } }))
  // 待たせてある送信の 1 つに、返事を渡す（どれを選ぶかも種から。届く順は入れ替わる）。
  function reply() {
    const open = flights.filter((f) => !f.done)
    if (open.length === 0) {
      return
    }
    const f = pick(open)
    const kind = pick(['成功', '成功', '通信の失敗', '中の失敗', '断り', '消されていた', '届いたが返事なし'])
    log.push(`返事（${kind}）`)
    saw(`返事：${kind}`)
    const lost = async () => {
      await f.run()
      throw new TypeError('Failed to fetch')
    }
    if (kind === '消されていた') {
      // 届いたあとに消された文は、決まりどおり手放す。
      for (const m of f.body.match(/〔\d+〕/g) ?? []) {
        alive.delete(m)
      }
    }
    f.settle(
      kind === '成功' ? f.run : kind === '通信の失敗' ? () => Promise.reject(new TypeError('Failed to fetch')) : kind === '中の失敗' ? answer(500, 'internal') : kind === '断り' ? answer(422, 'validation') : kind === '消されていた' ? answer(410, 'message_deleted') : lost,
    )
  }

  // ---- 画面 ----
  const boxes = () => [...document.querySelectorAll<HTMLTextAreaElement>('.composer textarea')].filter((t) => !t.readOnly && !t.disabled)
  const placeOf = (box: Element): DraftPlace => (box.closest('.ws-thread') === null ? 7 : THREAD)
  const reactValue = (el: Element) => {
    const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!
    return (el as unknown as Record<string, { value?: unknown }>)[key].value
  }
  const loggedOut = () => document.getElementById('login-id') !== null
  async function open() {
    renderApp(URL_PATH)
    await tick()
    await act(async () => void (await new Promise((r) => setTimeout(r, 15))))
  }
  // 画面の知らせの線をつなぐ（作り直した画面・ログインし直した画面は、新しい線になる）。
  async function hello() {
    if (lineAlive() && lastSocket().readyState === 0) {
      act(() => lastSocket().serverHello())
      await tick()
    }
  }
  // 自分でログアウトすると、書きかけは決まりどおり消える（Q-67）。送れていないメッセージは残る（Q-70）。
  // 消える物（書きかけ・知らせの枠の文）にある目印を、手放してよい物にする。
  function forgetByLogout() {
    for (const place of [7, THREAD]) {
      const d = readMessageDraft(1, place)
      const gone = [d.body, d.edit?.body ?? '', ...(d.lostEdits ?? []).map((l) => l.body)].join('\n')
      for (const m of gone.match(/〔\d+〕/g) ?? []) {
        alive.delete(m)
      }
    }
  }

  // ---- 台帳：打った目印のうち、まだ手放していないもの ----
  const alive = new Set<string>()
  let n = 0

  function check() {
    const screenText = [...document.querySelectorAll('textarea')].map((t) => t.value).join('\n') + document.body.textContent
    const stored = Array.from({ length: window.sessionStorage.length }, (_, i) => window.sessionStorage.getItem(window.sessionStorage.key(i) as string)).join('\n')
    const all = screenText + stored + w.msgs.map((m) => m.body).join('\n') + flights.filter((f) => !f.done).map((f) => f.body).join('\n')
    for (const m of alive) {
      expect(all.includes(m), `${where()}：打った ${m} がどこにもない`).toBe(true)
    }
    for (const box of boxes()) {
      const d = readMessageDraft(1, placeOf(box)).body
      expect({ 欄: box.value, React: reactValue(box), 書きかけ: d }, where()).toEqual({ 欄: box.value, React: box.value, 書きかけ: box.value })
    }
  }

  // 1 回の入力（割りこみつき）。書きかけを書いた回数を数える。
  async function type(box: HTMLTextAreaElement, composing: boolean) {
    const mark = `〔${(n += 1)}〕`
    const releases = next() < 0.6
    const cut = interruptInput(() => {
      if (releases) {
        reply()
      }
    })
    const set = vi.spyOn(Storage.prototype, 'setItem')
    act(() => box.focus())
    if (composing) {
      fireEvent.compositionStart(box)
    }
    fireEvent.input(box, { target: { value: box.value + mark }, isComposing: composing })
    const writes = set.mock.calls.filter(([k]) => String(k).includes('message-drafts')).length
    set.mockRestore()
    cut.stop()
    alive.add(mark)
    if (composing) {
      fireEvent.compositionEnd(box)
    }
    expect(cut.count(), `${where()}：割りこみの回数`).toBe(1)
    expect(writes, `${where()}：V2 書きかけを書いた回数`).toBe(1)
  }

  await open()
  for (let step = 0; step < STEPS; step++) {
    await hello()
    if (loggedOut()) {
      log.push('ログインし直す')
      saw('ログインし直す')
      w.me = me
      fireEvent.change(screen.getByLabelText('ユーザー ID'), { target: { value: 'taro' } })
      fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password-1234' } })
      fireEvent.click(screen.getByRole('button', { name: 'ログイン' }))
      await tick()
      await tick()
      check()
      continue
    }
    const box = boxes().length === 0 ? null : pick(boxes())
    const what = pick(['打つ', '打つ', '打つ', '打つ', '変換', '送る', '送る', '送る', '返事', '返事', '読み直し', '親が消える', '読み込み直し', 'ログイン切れ', '線の知らせ', '線の知らせ', 'ほかのタブのログアウト'])
    const col = box === null ? '' : placeOf(box) === 7 ? '（本流）' : '（返信）'
    if ((what === '打つ' || what === '変換') && box !== null) {
      log.push(what + col)
      saw(what + col)
      await type(box, what === '変換')
    } else if (what === '送る' && box !== null && box.value.trim() !== '') {
      log.push(what + col)
      saw(what + col)
      fireEvent.keyDown(box, { key: 'Enter' })
    } else if (what === '返事') {
      reply()
    } else if (what === '読み直し') {
      log.push(what)
      saw(what)
      // ほかの人の発言が増える。待たせてある送信がサーバーに先に入ることもある（返事より先に一覧へ届く）。
      const f = flights.find((x) => !x.done && !x.stored)
      if (f !== undefined && next() < 0.5) {
        log.push('先に届く')
        saw('先に届く')
        await f.run()
      }
      w.replyExt(2, 'ほかの人の返信')
      act(() => void window.dispatchEvent(new Event('focus')))
    } else if (what === '親が消える' && w.find(2)?.deleted !== true && next() < 0.5) {
      log.push(what)
      saw(what)
      for (const r of w.liveReplies(2)) {
        // 別の人が消した文は、手放してよい。
        for (const m of r.body.match(/〔\d+〕/g) ?? []) {
          alive.delete(m)
        }
        w.deleteExt(r.id)
      }
      w.deleteExt(2)
      act(() => void window.dispatchEvent(new Event('focus')))
    } else if (what === '読み込み直し') {
      log.push(what)
      saw(what)
      // 前のページの返事は受けられない。
      for (const f of flights) {
        f.done = true
      }
      cleanup()
      resetOutboxInFlight()
      resetMessageDraftMemory()
      await open()
    } else if (what === 'ログイン切れ' && next() < 0.5) {
      log.push(what)
      saw(what)
      w.me = null
      act(() => void window.dispatchEvent(new Event('focus')))
      await tick()
    } else if (what === '線の知らせ' && lineAlive() && lastSocket().readyState === 1) {
      log.push(what)
      saw(what)
      // ほかの人の発言が、線の知らせで届く。
      w.replyExt(2, '知らせの返信')
      push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: w.lastChange })
    } else if (what === 'ほかのタブのログアウト' && next() < 0.3) {
      log.push(what)
      saw(what)
      forgetByLogout()
      w.me = null
      simulateLogoutInOtherTab(1)
      await tick()
    }
    await tick()
    check()
  }
  cleanup()
  vi.unstubAllGlobals()
}

describe('順番を混ぜる（段 5）', () => {
  it(`打った文は消えず、書きかけと同じ（${SEEDS} 通り） /J1 /J2 /J3 /J4 /J5 /J6`, async () => {
    for (let seed = SEED_FROM; seed < SEED_FROM + SEEDS; seed++) {
      await run(seed)
      cleanup()
    }
    if (process.env.KEEP_SHOW) {
      process.stdout.write(`${JSON.stringify(looked)}\n`)
    }
    // 空回りの見張り。
    for (const k of ['打つ（本流）', '打つ（返信）', '変換（本流）', '送る（本流）', '送る（返信）', '読み直し', '先に届く', '親が消える', '読み込み直し', 'ログイン切れ', 'ログインし直す', '線の知らせ', 'ほかのタブのログアウト', '返事：成功', '返事：通信の失敗', '返事：中の失敗', '返事：断り', '返事：消されていた', '返事：届いたが返事なし']) {
      expect(looked[k] ?? 0, k).toBeGreaterThan(0)
    }
  }, 3_600_000)

  it('道具が効くかの確かめ：keepInput を外すと、打った字が消えて落ちる', async () => {
    removeKeepInputForTest()
    try {
      await expect(run(1)).rejects.toThrow(/がどこにもない|V2/)
    } finally {
      installKeepInput()
    }
  })
})
