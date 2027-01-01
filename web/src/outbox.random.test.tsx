import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { composeSlot, readSlot, resetAttachmentUploadsForTest } from './lib/attachmentUploads.ts'
import { readMessageDraft, resetMessageDraftMemory, type DraftPlace } from './lib/messageDrafts.ts'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { logoutCount } from './lib/tabGuard.ts'
import { PASSING_REASONS, SENT_THEN_DELETED_MESSAGE } from './lib/sendReasons.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { FakeXHR, att, file, fileInput } from './test/attachWorld.tsx'
import { push } from './test/editWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { breakStorage, fillStorage } from './test/fullStorage.ts'
import { POST, WS, click, general, installGoneHooks, later, lineBack, lineDown, offline, release, setup, start, type as change, type Answer } from './test/goneWorld.ts'
import { flush, pass, until } from './test/heldClock.ts'
import { LEFT, SENDING, frames, heldNote, heldShape } from './test/heldNotes.ts'
import { json, routerLocation, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { installViewport } from './test/mobileWorld.tsx'
import { answers } from './test/thinWorld.ts'
import { noticeOf, tmk, trange } from './test/threadWorld.tsx'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）の段 5。打つ・送る・返事の遅れと入れ替わり・外される／入り直す・
// 親が消える・読み込み直す・途中で落ちる・覚えられない、を種から作った順番で混ぜ、1 つ起こすたびに不変条件 I1〜I11 を見る。
//
// 打つ字には、毎回ちがう目印「〔12〕」を入れる。台帳（alive）は「人がまだ手放していない目印の数」。
// 落ちたら、文に「種の番号」と「そこまでの手順」が出る。直す前に、その順番を短くした名前つきのテストを 1 本足す
// （出来事を足すと、同じ番号でも順番が変わるため）。
//
// 同じ種なら、いつでも同じ結果になる。アプリの中の乱数（つなぎ直しの待ちなど）も種から決め、待ちは全部、偽の時計で進める。
//
// 広く探す時：OUTBOX_SEED_FROM=1001 OUTBOX_SEEDS=2000 を付けて流す（順番札を通す）。
// 1〜1000 に広げると、種 116・557・620・625 が落ちる：覚えを書けない間に「合言葉が別の送信のもの」と断られ、読み込み直すと文が消える。
// 前からある形で、L-227 の ① の PR で直す（Q-992）。直したら、この 2 行を消す。

installGoneHooks()

// ふだんの 100 通りは 301〜400（1〜100 と 201〜300 には、下の「見たい状態」に 1 つずつ入らない物がある）。
const SEED_FROM = Number(process.env.OUTBOX_SEED_FROM ?? 301)
const SEEDS = Number(process.env.OUTBOX_SEEDS ?? 100)
const STEPS = 30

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

const LOSSY = /このブラウザでは、書きかけを覚えておけません/
const THREAD = { conversationId: 7, parentId: 2 }
const PLACES = [7, THREAD] as const
type Place = (typeof PLACES)[number]
const nameOf = (p: Place) => (p === 7 ? '本流' : 'スレッド')

// 打つ人のフォーカスは、その欄にある（確かめの「やめる」に置いたまま、欄だけが変わることはない）。
async function type(box: HTMLElement, text: string) {
  act(() => box.focus())
  await change(box, text)
}
const queryThreadColumn = () => document.querySelector<HTMLElement>('.ws-thread')
const mainItems = () => [...document.querySelectorAll<HTMLElement>('ol[aria-label="メッセージの一覧"] > li')]

// 空回りの見張り：どれかが 0 なら、その見方は何も確かめていない。
const looked: Record<string, number> = Object.fromEntries(
  ['T1', 'T2', 'T3', 'T4', '届いたあとに削除', '枠', '待つ間の知らせ', 'K9 の目立ち', 'K9 の目立ち（続けて押す）', '入力欄のない画面', '添付つきの薄いメッセージ', '入力欄に戻す', '確かめで送る', '途中で落ちた（添付つき）', '同じ添付が欄と薄の両方の覚えにある形で落ちた', '覚えを書けない', 'いっぱいに近い', 'いっぱいに近いまま、全部書けている', '覚えられない知らせ', '添付だけが書けていない', '書けないまま読み込み直す', 'いっぱいに近いまま読み込み直して、全部残る', '入れ替わったボタン', '理由が出たまま列が隠れて戻る', '「届いたあとに削除」が出ている時に打つ'].map((k) => [k, 0]),
)
const saw = (k: string) => void ((looked[k] as number) += 1)

type Marks = Map<string, number>
function marksIn(...texts: string[]): Marks {
  const out: Marks = new Map()
  for (const m of texts.join('\n').match(/〔\d+〕/g) ?? []) {
    out.set(m, (out.get(m) ?? 0) + 1)
  }
  return out
}

type Flight = { place: Place; key: string; body: string; ids: number[]; done: boolean; run: () => Promise<Response>; settle: (a: Answer) => void }

async function run(seed: number) {
  const next = random(seed)
  const pick = <V,>(list: readonly V[]): V => list[Math.floor(next() * list.length)] as V
  const isDm = seed % 4 === 3
  const dm = { partnerActive: true }
  const x = isDm ? setup(trange(1, 5), dm) : setup()
  const view = installViewport(false)
  // 押した時に出た理由（送っている間・止まっている間）。当てはまらなくなったら消し、押すまで足さない（ひとりでに出たら I9 で落ちる）。
  const pressed = new Map<Place, '浮く' | '目立つ'>()
  let joined = true
  const setJoined = (v: boolean) => {
    joined = v
    x.w.channels = [general, { ...general, id: 7, name: 'dev', is_general: false, member_count: 6, joined: v }]
  }
  if (!isDm) {
    setJoined(true)
    x.w.on('POST /api/workspaces/3/conversations/7/join', () => {
      setJoined(true)
      return new Response(null, { status: 204 })
    })
  }

  const log: string[] = []
  const where = () => `種 ${seed}：${log.join(' → ')}`

  // ---- 偽のサーバー：送信だけを、ここで待たせる ----
  const flights: Flight[] = []
  const rows = new Map<string, { body: string; ids: number[] }>()
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (!POST.test(`${init?.method ?? 'GET'} ${String(input)}`)) {
      return inner(input, init)
    }
    const b = JSON.parse(String(init?.body)) as { body: string; client_key: string; parent_id?: number | null; attachment_ids?: number[] }
    return new Promise<Response>((resolve, reject) => {
      const f: Flight = {
        place: (b.parent_id ?? null) === null ? 7 : THREAD,
        key: b.client_key,
        body: b.body,
        ids: b.attachment_ids ?? [],
        done: false,
        // サーバーに入れる（同じ合言葉なら、前の行を返す）。
        run: async () => {
          const text = b.body.trim() === '' ? '（添付だけ）' : b.body
          const res = await inner(input, { ...init, signal: undefined, body: JSON.stringify({ ...b, body: text }) })
          if (res.ok && !rows.has(f.key)) {
            rows.set(f.key, { body: b.body, ids: f.ids })
          }
          return res
        },
        settle: (a) => {
          f.done = true
          void Promise.resolve().then(a).then(resolve, reject)
        },
      }
      init?.signal?.addEventListener('abort', () => {
        f.done = true
        reject(new DOMException('やめた', 'AbortError'))
      })
      flights.push(f)
    })
  })
  const waiting = () => flights.filter((f) => !f.done)
  const rowOf = (f: Flight) => x.w.msgs.find((m) => m.client_key === f.key)
  const parentGone = () => x.w.find(2)?.deleted === true
  // いま、サーバーがその送信を受け取れるか。
  const accepts = (f: Flight) => x.w.me !== null && joined && dm.partnerActive && (f.place === 7 || !parentGone() || rowOf(f) !== undefined) && rowOf(f)?.deleted !== true
  // その送信に、いま返りうる返事。
  function answersFor(f: Flight): [string, Answer][] {
    const fail: [string, Answer][] = [['500', answers.down], ['届かない', offline], ['送りすぎ', answers.limited]]
    const row = rowOf(f)
    if (x.w.me === null) {
      return [['ログイン切れ', answers.expired], ...fail]
    }
    if (!joined || !dm.partnerActive) {
      const code = joined ? 'dm_partner_gone' : pick(['not_joined', 'not_found'])
      if (row !== undefined) {
        // もう届いていた送信には、サーバーが「届いている」の印を付ける（Q-690）。相手がいない時は、前の行がそのまま返る。
        return joined
          ? [['届いていた', row.deleted ? answers.deleted : f.run]]
          : [['届いている印つきの断り', () => json(403, { code, message: '断り', delivered: true, ...(row.deleted ? { deleted: true } : {}) })], ...fail]
      }
      return [[code, code === 'not_joined' ? answers.notJoined : code === 'not_found' ? answers.notFound : answers.partnerGone], ...fail]
    }
    if (row?.deleted === true) {
      return [...Array.from({ length: 6 }, () => ['届いたあとに消されていた', answers.deleted] as [string, Answer]), ...fail]
    }
    if (f.place !== 7 && parentGone() && row === undefined) {
      return [['返信先がない', answers.parentDeleted], ...fail]
    }
    const lost: Answer = async () => {
      await f.run()
      throw new TypeError('Failed to fetch')
    }
    return [
      ['送れた', f.run],
      ['送れた', f.run],
      ['入ったが、返事が届かない', lost],
      ['入ったが、返事が届かない', lost],
      ...fail,
      ['読めない', answers.unreadable],
      ['ログイン切れ（もう入り直していた）', answers.expired],
      ['人ちがい（もう戻っていた）', answers.otherUser],
      ...(row === undefined
        ? ([
            ['長すぎる', answers.tooLong],
            ['理由の文がない断り', answers.noReason],
            ['大きすぎる', answers.tooLarge],
            ['合言葉が別の送信のもの', () => {
              // その合言葉の行は、よその送信のもの。あとから一覧に届いても、この文を片づけてはいけない。
              x.w.msgs.push(tmk(Math.max(...x.w.msgs.filter((m) => m.parent_id === null).map((m) => m.seq)) + 1, { body: 'よその文', client_key: f.key }))
              return answers.mismatch()
            }],
            ...(f.ids.length > 0
              ? Array.from({ length: 4 }, () => ['使えない添付', () => json(409, { code: 'attachment_unavailable', message: '断り', attachment_ids: [pick(f.ids)] })] as [string, Answer])
              : []),
          ] as [string, Answer][])
        : []),
    ]
  }

  // ---- 台帳 ----
  let n = 0
  const typed: Marks = new Map()
  const alive: Marks = new Map()
  const files = new Set<number>()
  let doubled = false
  const mark = () => `〔${(n += 1)}〕`
  const add = (m: Marks) => m.forEach((c, k) => {
    typed.set(k, (typed.get(k) ?? 0) + c)
    alive.set(k, (alive.get(k) ?? 0) + c)
  })
  const drop = (...texts: string[]) => marksIn(...texts).forEach((c, k) => alive.set(k, Math.max(0, (alive.get(k) ?? 0) - c)))
  const dropFiles = (ids: readonly number[]) => ids.forEach((id) => files.delete(id))

  const draft = (p: Place) => readMessageDraft(1, p as DraftPlace)
  const slot = (p: Place) => readSlot(1, composeSlot(p as DraftPlace))
  const slotIds = (p: Place) => slot(p).items.flatMap((i) => (i.attachment === null ? [] : [i.attachment.id]))
  const thinIds = (p: Place) => (draft(p).pending?.attachments ?? []).map((a) => a.id)
  const lostOf = (p: Place) => draft(p).lostEdits ?? []
  const everywhere = () => {
    const texts = [...PLACES.flatMap((p) => [draft(p).body, draft(p).pending?.body ?? '', ...lostOf(p).map((l) => l.body)]), ...[...rows.values()].map((r) => r.body)]
    const ids = [...PLACES.flatMap((p) => [...slotIds(p), ...thinIds(p), ...lostOf(p).flatMap((l) => l.attachmentIds ?? [])]), ...[...rows.values()].flatMap((r) => r.ids)]
    return { marks: marksIn(...texts), ids: new Set(ids) }
  }
  // タブの覚えに入っている物（とサーバーの行）だけを、台帳に残す。読み込み直す・落ちる前に呼び、返ってきた関数を、開き直したあとに呼ぶ。
  // 開き直したあとの画面から数え直さない：覚えてあった物まで消えても、見つからなくなるため。
  const forgetUnsaved = () => {
    // 書けない間にほかのタブでログアウトすると、消すはずの古い分が覚えに残る。開き直すと、薄いメッセージのほかは消える（Q-69・Q-70）。
    const old = (entry: object) => ((entry as { n?: number }).n ?? 0) < logoutCount(1)
    const kept = PLACES.map((p) => [storedAt('message-drafts', p), storedAt('attachment-drafts', p)] as [
      { body?: string; pending?: { body: string; clientKey: string; attachments?: { id: number }[] } | null; lostEdits?: { body: string; attachmentIds?: number[] }[] },
      { done?: { id: number }[] },
    ]).map(([d, a]) => [old(d) ? { pending: d.pending } : d, old(a) ? {} : a] as const)
    const marks = marksIn(
      // もう届いている送信の薄いメッセージは、サーバーの行と同じ 1 つの文なので、2 つに数えない。
      ...kept.flatMap(([d]) => [d.body ?? '', rows.has(d.pending?.clientKey ?? '') ? '' : (d.pending?.body ?? ''), ...(d.lostEdits ?? []).map((l) => l.body)]),
      ...[...rows.values()].map((row) => row.body),
    )
    const ids = new Set([
      ...kept.flatMap(([d, a]) => [...(a.done ?? []), ...(d.pending?.attachments ?? [])].map((f) => f.id).concat((d.lostEdits ?? []).flatMap((l) => l.attachmentIds ?? []))),
      ...[...rows.values()].flatMap((row) => row.ids),
    ])
    return () => {
      alive.forEach((c, k) => alive.set(k, Math.min(c, marks.get(k) ?? 0)))
      files.forEach((id) => ids.has(id) || files.delete(id))
    }
  }

  // ---- 画面 ----
  // 1 手ごとに 60 近い「できるか」を見るので、役（role）では探さず、速い探し方にする（役で探すと 1 種 5 秒かかる）。
  const buttonIn = (el: Element | null, name: string) => [...(el?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent === name) ?? null
  const loginForm = () => document.getElementById('login-id')
  const here = () => loginForm() === null && routerLocation().pathname.startsWith('/w/3/c/7')
  const inside = (p: Place, el: Element) => (queryThreadColumn()?.contains(el) === true) === (p !== 7)
  const boxOf = (p: Place): HTMLTextAreaElement | null =>
    here() ? ([...document.querySelectorAll<HTMLTextAreaElement>('.composer textarea')].find((el) => el.closest('.dm-gone') === null && inside(p, el)) ?? null) : null
  const composer = (p: Place) => boxOf(p)?.closest<HTMLElement>('.composer') ?? null
  const thinOf = (p: Place) => (here() ? ([...document.querySelectorAll<HTMLElement>('.msg-pending')].find((el) => inside(p, el)) ?? null) : null)
  const thinButton = (p: Place, name: string) => buttonIn(thinOf(p), name)
  const shownButtons = (p: Place) => [...(thinOf(p)?.querySelectorAll('.msg-failed button') ?? [])].map((b) => b.textContent)
  const shownReasons = (p: Place) => [...(thinOf(p)?.querySelectorAll('.msg-failed [role=alert]') ?? [])].map((el) => el.textContent ?? '').slice(1)
  const sentDeleted = (p: Place) => (here() ? ([...document.querySelectorAll<HTMLElement>('.msg-sent-deleted')].find((el) => inside(p, el)) ?? null) : null)
  const note = (p: Place) => heldNote(composer(p))
  const confirmBox = (p: Place) => {
    const el = composer(p)?.querySelector<HTMLElement>('[role=group][aria-label="全員への通知の確かめ"]') ?? null
    return el === null || el.closest('[hidden]') !== null ? null : el
  }
  const loading = () => document.querySelector('[data-skeleton]') !== null
  const sendButton = (p: Place) => buttonIn(composer(p), '送信') as HTMLButtonElement
  const previews = (p: Place) => [...(composer(p)?.querySelectorAll('.attach-remove') ?? [])].map((b) => b.getAttribute('aria-label'))
  const hasList = () => document.querySelector('ol[aria-label="メッセージの一覧"]') !== null
  // 「コピーしました」などの知らせは、どこかを押すと消える決まりなので、除いて比べる（画面設計書 4.10）。
  const rowTexts = () => (hasList() ? mainItems().map((li) => [...li.querySelectorAll('.msg-copy-note')].reduce((t, el) => t.replace(el.textContent ?? '', ''), li.textContent ?? '')) : [])

  // ---- 覚えを書けない・途中で落ちる ----
  // broken：書けないのをやめる関数。full：いっぱいに近いだけで、小さい書き込みは通る。
  let broken: null | (() => void) = null
  let full = false
  const mend = () => {
    broken?.()
    broken = null
    full = false
  }
  const dump = () => Object.fromEntries(Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i) as string).map((k) => [k, sessionStorage.getItem(k) as string]))
  // 今の中身と、タブの覚えの中身を、場所ごとに見くらべる（製品の「書けていない」の印は使わない）。違えば、読み込み直すと変わる。
  // 書けるようになっても、次に書くまでは、書けなかった分はページの中にしかない（知らせは出たまま）。
  const storedAt = (part: string, p: Place) => {
    const raw = Object.entries(dump()).find(([name]) => name.includes(part))?.[1] ?? '{}'
    return ((JSON.parse(raw) as Record<string, Record<string, unknown> | undefined>)[composeSlot(p as DraftPlace)] ?? {}) as Record<string, unknown>
  }
  const same = (a: unknown, b: unknown): boolean => {
    const flat = (v: unknown): unknown => (Array.isArray(v) ? v.map(flat) : typeof v === 'object' && v !== null ? Object.entries(v).filter(([, x]) => x !== undefined && !(Array.isArray(x) && x.length === 0)).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, flat(x)]) : v)
    return JSON.stringify(flat(a)) === JSON.stringify(flat(b))
  }
  const unsavedText = () => PLACES.some((p) => {
    const [d, s] = [draft(p), storedAt('message-drafts', p)]
    return !same([d.body, d.pending, d.returnedError ?? '', d.edit ?? null, d.lostEdits ?? []], [s.body ?? '', s.pending ?? null, s.returnedError ?? '', s.edit ?? null, s.lostEdits ?? []])
  })
  const unsavedFiles = () => PLACES.some((p) => {
    const [d, s] = [slot(p), storedAt('attachment-drafts', p) as { done?: { id: number }[]; inflight?: string[]; interrupted?: string[] }]
    return !same([slotIds(p), d.items.filter((i) => i.attachment === null).map((i) => i.fileName), d.interrupted.map((f) => f.name)], [(s.done ?? []).map((a) => a.id), s.inflight ?? [], s.interrupted ?? []])
  })
  let slowList: null | (() => void) = null
  // ページを捨てて、開き直す。kept を渡すと、タブの覚えをその時の形にする（途中で落ちた）。
  async function reopen(kept?: Record<string, string>) {
    slowList?.()
    slowList = null
    for (const f of waiting()) {
      // 前のページの返事は、もう受けられない。サーバーに入っていることはある。
      if (accepts(f) && next() < 0.5) {
        await f.run()
      }
      f.done = true
    }
    cleanup()
    resetOutboxInFlight()
    if (kept !== undefined) {
      sessionStorage.clear()
      Object.entries(kept).forEach(([k, v]) => sessionStorage.setItem(k, v))
    }
    resetMessageDraftMemory()
    resetAttachmentUploadsForTest()
    FakeXHR.instances = []
    await start()
  }
  // 覚えの中で、同じ場所の欄の見本と薄いメッセージが、同じ添付を持っているか（開き直した時に、欄から外す形）。
  const inBoth = (kept: Record<string, string>) => {
    const read = (part: string) => JSON.parse(Object.entries(kept).find(([k]) => k.includes(part))?.[1] ?? '{}') as Record<string, { pending?: { attachments?: { id: number }[] } | null; done?: { id: number }[] } | undefined>
    const slots = read('attachment-drafts')
    return Object.entries(read('message-drafts')).some(([slot, d]) => (d?.pending?.attachments ?? []).some((a) => slots[slot]?.done?.some((b) => b.id === a.id)))
  }
  // その操作の、覚えを書く合間のどこかで落ちる。書く所が 1 つだけなら、落ちずに済む。
  async function crashIn(does: () => Promise<void>) {
    const snaps: Record<string, string>[] = []
    const set = Storage.prototype.setItem
    const remove = Storage.prototype.removeItem
    const a = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      set.call(this, k, v)
      if (this === window.sessionStorage && k.includes('drafts')) snaps.push(dump())
    })
    const b = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) {
      remove.call(this, k)
      if (this === window.sessionStorage && k.includes('drafts')) snaps.push(dump())
    })
    const before = flights.length
    // 前に書けなかった分を、まだ書き直していない（知らせは出ている）。書き直す前に落ちたら、なくなってよい。
    const lossy = unsavedText() || unsavedFiles() ? forgetUnsaved() : null
    await does()
    a.mockRestore()
    b.mockRestore()
    if (snaps.length < 2) {
      return
    }
    // 落ちたのは送り出す前なので、その操作の送信はなかったことになる。
    flights.splice(before)
    const kept = snaps[Math.floor(next() * (snaps.length - 1))] as Record<string, string>
    if (inBoth(kept)) saw('同じ添付が欄と薄の両方の覚えにある形で落ちた')
    await reopen(kept)
    if (lossy !== null) {
      doubled = true
      lossy()
    }
  }

  // ---- 手順 ----
  const canWrite = (p: Place) => boxOf(p) !== null
  // I1・I4：タブの覚えに入っていない物（文・送った文・理由・枠・添付）が 1 つでもある間は、出ている入力欄の全部に、知らせがある。
  // 知らせがないのに読み込み直して消える・2 つ入る、を作らない（Q-988）。
  const checkRemembered = () => {
    const [text, some] = [unsavedText(), unsavedFiles()]
    if (full && !text && !some) saw('いっぱいに近いまま、全部書けている')
    if (!text && !some) return
    for (const p of PLACES) {
      if (composer(p) === null) continue
      expect(composer(p)?.textContent, `${where()}：${text ? '文' : '添付'}を覚えられていないのに、知らせがない`).toMatch(LOSSY)
      saw('覚えられない知らせ')
      if (!text) saw('添付だけが書けていない')
    }
  }
  const put = async (p: Place, value: string) => {
    const box = boxOf(p) as HTMLTextAreaElement
    const before = { reasons: shownReasons(p), deleted: sentDeleted(p) !== null, note: note(p) }
    await type(box, value)
    if (before.deleted) saw('「届いたあとに削除」が出ている時に打つ')
    // I11：打っただけでは、薄いメッセージの下の理由・「届いたあとに削除」・待つ間の知らせは消えない。
    expect(shownReasons(p), `${where()}：I11 理由`).toEqual(before.reasons)
    expect(sentDeleted(p) !== null, `${where()}：I11 届いたあとに削除`).toBe(before.deleted)
    if (value.trim() !== '' && before.note !== null) {
      expect(note(p), `${where()}：I11 知らせ`).toBe(before.note)
    }
  }
  const plain = (text: string) => text.replaceAll('\ud83d', '')
  // 「送信」か Enter。押したら、送る・確かめ・知らせ・理由の、どれか 1 つになる（I5）。
  async function trySend(p: Place, how: 'press' | 'enter') {
    const box = boxOf(p) as HTMLTextAreaElement
    const has = box.value.trim() !== '' || previews(p).length > 0
    const d = draft(p)
    const button = sendButton(p)
    const count = flights.length
    const old = note(p)
    const oldShape = heldShape(composer(p))
    const oldFrame = frames(composer(p))[0]
    const lines = rowTexts()
    if (how === 'press') {
      await click(button)
    } else {
      fireEvent.keyDown(box, { key: 'Enter' })
      await flush(6)
    }
    if (!has) {
      expect(flights.length, `${where()}：空なのに送った`).toBe(count)
      return
    }
    if (d.pending !== null) {
      // 薄いメッセージがある間は送らず、知らせを新しく出す（I3・I5）。会話の行は動かない（I8）。
      expect(flights.length, `${where()}：I3 前の送信が片づく前に送った`).toBe(count)
      expect(note(p), `${where()}：I5 知らせが出ない`).not.toBeNull()
      expect(note(p), `${where()}：I5 知らせを作り直していない`).not.toBe(old)
      // 送っている間は浮かぶ知らせ、止まっている間は欄の下の文の目立ち（続けて押すと、枠は 0.1 秒消えて付き直す）。
      const sending = waiting().some((f) => f.key === d.pending?.clientKey)
      expect(heldShape(composer(p)), `${where()}：I5 出方`).toBe(sending ? '浮く' : oldShape === '目立つ' ? '目立つ（枠は付け直し中）' : '目立つ')
      await pass(100)
      expect(heldShape(composer(p)), `${where()}：I5 0.1 秒後の出方`).toBe(sending ? '浮く' : '目立つ')
      expect(note(p)?.textContent, `${where()}：I9 知らせの文`).toBe(sending ? SENDING : LEFT)
      if (!sending) {
        expect(frames(composer(p))[0], `${where()}：I5 枠を付け直していない`).not.toBe(oldFrame)
        saw('K9 の目立ち')
        pressed.set(p, '目立つ')
        if (oldShape === '目立つ') saw('K9 の目立ち（続けて押す）')
      }
      expect(rowTexts(), `${where()}：I8`).toEqual(lines)
      expect(document.activeElement, where()).toBe(boxOf(p))
      if (sending) {
        saw('待つ間の知らせ')
        pressed.set(p, '浮く')
      }
      return
    }
    const why = [...(composer(p)?.querySelectorAll('.field-error, .attach-note, .attach-error, .attach-preview-unavailable') ?? [])].map((el) => el.textContent).join('')
    expect(Number(flights.length > count) + Number(confirmBox(p) !== null) + Number(why !== ''), `${where()}：I5 送れず、理由も出ない`).toBeGreaterThan(0)
  }
  const forEachPlace = <V,>(make: (p: Place) => V[]): V[] => PLACES.flatMap(make)

  type Step = { name: string; can: () => boolean; does: () => Promise<void> | void; weight?: number; human?: boolean }
  const xhr = () => FakeXHR.instances.filter((q) => !q.done)
  let nextFile = 500
  const steps: Step[] = [
    ...forEachPlace((p): Step[] => {
      const at = nameOf(p)
      const thinNow = () => draft(p).pending
      const write = async () => {
        const before = boxOf(p)?.value ?? ''
        const m = mark()
        const kept = before.includes('\ud83d') ? '' : before
        if (kept === '') drop(before)
        add(marksIn(m))
        await put(p, kept + m)
      }
      return [
        { name: `${at}に打つ`, human: true, weight: 5, can: () => canWrite(p), does: write },
        // 「届いたあとに削除」が出ている間は短いので、その間に打つ分を選ばれやすくする（I11）。
        { name: `${at}に打つ（「届いたあとに削除」のまま）`, human: true, weight: 20, can: () => canWrite(p) && sentDeleted(p) !== null, does: write },
        { name: `${at}に、送った文と同じ文を打つ`, human: true, weight: 2, can: () => canWrite(p) && (thinNow()?.body ?? '') !== '' && boxOf(p)?.value !== thinNow()?.body, does: async () => {
          drop(boxOf(p)?.value ?? '')
          const same = thinNow()?.body as string
          add(marksIn(same))
          await put(p, same)
        } },
        { name: `${at}の欄を全部消す`, human: true, can: () => canWrite(p) && boxOf(p)?.value !== '', does: async () => {
          drop(boxOf(p)?.value ?? '')
          await put(p, '')
        } },
        { name: `${at}に使えない文字を打つ`, human: true, can: () => canWrite(p), does: async () => {
          const m = mark()
          add(marksIn(m))
          await put(p, `${boxOf(p)?.value ?? ''}${m}\ud83d`)
        } },
        { name: `${at}に絵文字を入れる`, human: true, can: () => canWrite(p) && document.querySelector('.emoji-picker') === null, does: async () => {
          await click(within(composer(p) as HTMLElement).getByRole('button', { name: '絵文字を入れる' }))
          await until(() => expect(document.querySelector('.emoji-cell')).not.toBeNull())
          const before = plain(boxOf(p)?.value ?? '').length
          await click(document.querySelector('.emoji-cell') as HTMLElement)
          expect(plain(boxOf(p)?.value ?? '').length, `${where()}：絵文字が入らない`).toBeGreaterThan(before)
        } },
        { name: `${at}で「送信」`, human: true, weight: 6, can: () => canWrite(p), does: () => trySend(p, 'press') },
        { name: `${at}で Enter`, human: true, weight: 2, can: () => canWrite(p), does: () => trySend(p, 'enter') },
        { name: `${at}の「もう一度送る」`, human: true, weight: 4, can: () => thinButton(p, 'もう一度送る') !== null, does: async () => {
          await click(thinButton(p, 'もう一度送る') as HTMLElement)
        } },
        { name: `${at}の「取り消す」`, human: true, weight: 1, can: () => thinButton(p, '取り消す') !== null, does: async () => {
          const d = thinNow()
          drop(d?.body ?? '')
          dropFiles(thinIds(p))
          await click(thinButton(p, '取り消す') as HTMLElement)
        } },
        { name: `${at}の「入力欄に戻す」`, human: true, weight: 4, can: () => thinButton(p, '入力欄に戻す') !== null, does: async () => {
          await click(thinButton(p, '入力欄に戻す') as HTMLElement)
          expect(thinOf(p), `${where()}：戻したのに残っている`).toBeNull()
          expect(document.activeElement, where()).toBe(boxOf(p))
          saw('入力欄に戻す')
        } },
        { name: `${at}の「本文をコピー」`, human: true, weight: 2, can: () => thinButton(p, '本文をコピー') !== null, does: () => click(thinButton(p, '本文をコピー') as HTMLElement) },
        { name: `${at}の「届いたあとに削除」を閉じる`, human: true, can: () => sentDeleted(p) !== null, does: async () => {
          await click(within(sentDeleted(p) as HTMLElement).getByRole('button', { name: '閉じる' }))
          expect(sentDeleted(p), where()).toBeNull()
        } },
        { name: `${at}に添付を選ぶ`, human: true, weight: 2, can: () => canWrite(p) && previews(p).length < 9, does: async () => {
          fireEvent.change(fileInput(composer(p) as HTMLElement), { target: { files: [file(`f${nextFile}.png`, 'image/png')] } })
          await flush(6)
          if (next() < 0.75) finishUpload(xhr().at(-1))
        } },
        { name: `${at}の添付を「×」で外す`, human: true, can: () => previews(p).length > 0, does: async () => {
          const before = slotIds(p)
          await click(composer(p)?.querySelector('.attach-remove') as HTMLElement)
          const now = new Set(slotIds(p))
          dropFiles(before.filter((id) => !now.has(id)))
        } },
        { name: `${at}の確かめで「送る」`, human: true, weight: 5, can: () => confirmBox(p) !== null, does: async () => {
          const count = flights.length
          await click(within(confirmBox(p) as HTMLElement).getByRole('button', { name: '送る' }))
          // 確かめを出したまま使えない文字を打った時は、その理由で止まる。
          if (draft(p).body.includes('\ud83d')) {
            expect(composer(p)?.querySelector('.field-error'), `${where()}：確かめで送れず、理由も出ない`).not.toBeNull()
            return
          }
          expect(flights.length, `${where()}：確かめで送れない`).toBe(count + 1)
          saw('確かめで送る')
        } },
        { name: `${at}の確かめで「やめる」`, human: true, can: () => confirmBox(p) !== null, does: () => click(within(confirmBox(p) as HTMLElement).getByRole('button', { name: 'やめる' })) },
        { name: `${at}で「送信」の途中で落ちる`, human: true, weight: 8, can: () => broken === null && canWrite(p) && thinNow() === null && !sendButton(p).disabled && slotIds(p).length > 0, does: async () => {
          await crashIn(async () => void (await click(sendButton(p))))
          saw('途中で落ちた（添付つき）')
        } },
        // 添付つきの時は、1 つ目の書き込みのあとに落ちると、同じ添付が欄と薄の両方の覚えに残る。少ないので、選ばれやすくする。
        ...[true, false].map((withFile): Step => ({ name: `${at}の「入力欄に戻す」の途中で落ちる${withFile ? '（添付つき）' : ''}`, human: true, weight: withFile ? 16 : 3, can: () => broken === null && thinButton(p, '入力欄に戻す') !== null && thinIds(p).length > 0 === withFile, does: async () => {
          await crashIn(() => click(thinButton(p, '入力欄に戻す') as HTMLElement))
          if (withFile) saw('途中で落ちた（添付つき）')
        } })),
      ]
    }),
    { name: '@channel を打つ', human: true, weight: 1, can: () => !isDm && canWrite(7) && draft(7).pending === null, does: async () => {
      drop(boxOf(7)?.value ?? '')
      const m = mark()
      add(marksIn(m))
      await put(7, `@channel ${m}`)
      await trySend(7, 'press')
    } },
    { name: '枠を閉じる', human: true, can: () => here() && document.querySelector('.channel-notice textarea') !== null, does: async () => {
      const frame = document.querySelector('.channel-notice textarea')?.closest('.channel-notice') as HTMLElement
      const before = everywhere()
      await click(within(frame).getByRole('button', { name: '閉じる' }))
      const now = everywhere()
      before.marks.forEach((c, k) => alive.set(k, Math.max(0, (alive.get(k) ?? 0) - (c - (now.marks.get(k) ?? 0)))))
      dropFiles([...before.ids].filter((id) => !now.ids.has(id)))
    } },
    { name: 'アップロードが終わる', weight: 3, can: () => xhr().length > 0, does: async () => {
      finishUpload(xhr()[0])
      await flush(4)
    } },
    { name: 'アップロードが失敗する', can: () => xhr().length > 0, does: async () => {
      act(() => xhr()[0]?.networkError())
      await flush(4)
    } },
    { name: '返事が来る', weight: 14, can: () => waiting().length > 0, does: async () => {
      const f = pick(waiting())
      const [name, answer] = pick(answersFor(f))
      log[log.length - 1] += `（${nameOf(f.place)}：${name}）`
      await release(() => f.settle(answer))
    } },
    { name: 'スレッドを開く', human: true, weight: 4, can: () => here() && queryThreadColumn() === null && threadButton() !== null, does: () => click(threadButton() as HTMLElement) },
    { name: 'スレッドを閉じる', human: true, can: () => here() && queryThreadColumn() !== null, does: () => click(within(queryThreadColumn() as HTMLElement).getByRole('button', { name: 'スレッドを閉じる' })) },
    // 狭い幅では、スレッドの列が本流を隠す。隠れたら本流の理由は消え、戻ってもひとりでに出ない（スレッドの側は変わらない）。
    { name: '本流の列が隠れて戻る', human: true, weight: 3, can: () => here() && composer(7) !== null && composer(THREAD) !== null, does: async () => {
      const before = [heldShape(composer(7)), heldShape(composer(THREAD))]
      await view.setNarrow(true)
      await flush(4)
      expect([heldShape(composer(7)), heldShape(composer(THREAD))], `${where()}：I9 隠れた列`).toEqual(['なし', before[1]])
      await view.setNarrow(false)
      await flush(4)
      expect([heldShape(composer(7)), heldShape(composer(THREAD))], `${where()}：I9 戻った列`).toEqual(['なし', before[1]])
      if (before[0] !== 'なし') saw('理由が出たまま列が隠れて戻る')
    } },
    { name: 'ほかの会話へ', human: true, can: () => here() && link(8) !== undefined, does: () => click(link(8) as HTMLElement) },
    { name: 'この会話へ', human: true, weight: 12, can: () => !here() && loginForm() === null && link(7) !== undefined, does: () => click(link(7) as HTMLElement) },
    { name: '読み込み直す', human: true, weight: 2, can: () => loginForm() === null, does: async () => {
      if (unsavedText() || unsavedFiles()) {
        // 書けなかった分は、なくなってよい。古い覚えが戻るので、2 つ入ることもある（知らせてある。崩れ 1）。
        saw('書けないまま読み込み直す')
        doubled = true
        const forget = forgetUnsaved()
        mend()
        await reopen()
        forget()
        return
      }
      if (full) saw('いっぱいに近いまま読み込み直して、全部残る')
      mend()
      const before = PLACES.map((p) => draft(p))
      const shown = here() && !loading() ? { value: boxOf(7)?.value } : null
      await reopen()
      PLACES.forEach((p, i) => {
        const [a, b] = [before[i] as (typeof before)[number], draft(p)]
        // 親が消えたことを、読み込み直して初めて知った：返信の書きかけは、枠へ移っている。
        const texts = [a.body, a.pending?.body ?? ''].filter((t) => t !== '')
        if (p !== 7 && parentGone() && texts.length > 0 && texts.every((t) => lostOf(p).some((l) => l.body.includes(t)))) return
        // I7：文・種類・理由が同じ。当てはまらなくなった理由だけは、消えてよい。
        const reason = (r: string | undefined) => (r !== undefined && PASSING_REASONS.includes(r) ? undefined : r)
        if (b.pending !== null || !rows.has(a.pending?.clientKey ?? '')) {
          expect([b.body, b.pending?.body, b.pending?.refused?.canResend, b.returnedError === undefined ? undefined : reason(b.returnedError)], `${where()}：I7`).toEqual([
            a.body, a.pending?.body, a.pending?.refused?.canResend, reason(a.returnedError)])
          expect(reason(b.pending?.refused?.reason), `${where()}：I7 理由`).toBe(reason(a.pending?.refused?.reason))
        }
      })
      if (shown?.value !== undefined && boxOf(7) !== null) {
        expect(boxOf(7)?.value, `${where()}：I7 画面`).toBe(shown.value)
      }
    } },
    { name: '「参加する」を押す', human: true, weight: 2, can: () => here() && joinButton() !== null, does: async () => {
      await click(joinButton() as HTMLElement)
      await later(300)
    } },
    { name: '外される', weight: 2, can: () => !isDm && joined, does: async () => {
      setJoined(false)
      if (next() < 0.6 && loginForm() === null) await reconnect()
    } },
    { name: '入り直した（ほかのタブ）', weight: 3, can: () => !isDm && !joined, does: async () => {
      setJoined(true)
      if (next() < 0.8 && loginForm() === null) await reconnect()
    } },
    { name: '相手が去る', weight: 3, can: () => isDm && dm.partnerActive, does: async () => {
      dm.partnerActive = false
      if (next() < 0.7 && loginForm() === null) await reconnect()
    } },
    { name: '相手が戻る', weight: 3, can: () => isDm && !dm.partnerActive, does: async () => {
      dm.partnerActive = true
      if (next() < 0.8 && loginForm() === null) await reconnect()
    } },
    // 届いたか分からない送信の行が消され、送り直すと「届いたあとに削除」になる。選ばれにくいので、別に重くする。
    ...PLACES.flatMap((p): Step[] => {
      const row = (deleted: boolean) => x.w.msgs.find((m) => (m.deleted === true) === deleted && m.client_key === draft(p).pending?.clientKey && rows.has(m.client_key ?? ''))
      return [{ name: `${nameOf(p)}の、届いたか分からない送信の行が消される`, weight: 8, can: () => draft(p).pending !== null && row(false) !== undefined, does: async () => {
        x.w.deleteExt((row(false) as { id: number }).id)
        if (next() < 0.3 && loginForm() === null) await notice()
      } }, { name: `${nameOf(p)}の「もう一度送る」（行はもう消されている）`, human: true, weight: 12, can: () => thinButton(p, 'もう一度送る') !== null && row(true) !== undefined, does: async () => {
        await click(thinButton(p, 'もう一度送る') as HTMLElement)
      } }]
    }),
    { name: '自分の行が消される', weight: 3, can: () => ownRows().length > 0, does: async () => {
      x.w.deleteExt(pick(ownRows()).id)
      if (next() < 0.3 && loginForm() === null) await notice()
    } },
    { name: 'ほかの人の新着', can: () => loginForm() === null, does: async () => {
      x.w.msgs.push(tmk(Math.max(...x.w.msgs.filter((m) => m.parent_id === null).map((m) => m.seq)) + 1, { user: { id: 2, display_name: '鈴木 次郎' }, body: '新着' }))
      await reconnect()
    } },
    { name: '親が消える', can: () => !parentGone() && log.length > 10, does: async () => {
      x.w.liveReplies(2).forEach((r) => x.w.deleteExt(r.id))
      x.w.deleteExt(2)
      if (loginForm() !== null) return
      if (broken === null && next() < 0.4) {
        // 枠へ移す 2 つの書き込みの間で落ちると、文は残るが、添付の名前は消える（前からある。後回しの記録の L-243）。
        const held = slotIds(THREAD)
        await crashIn(notice)
        const now = everywhere()
        dropFiles(held.filter((id) => !now.ids.has(id)))
      }
      else if (next() < 0.7) await notice()
    } },
    { name: '変化の知らせ', can: () => loginForm() === null, does: () => notice() },
    { name: '線が切れる', can: () => loginForm() === null, does: () => lineDown() },
    { name: 'つなぎ直す', weight: 2, can: () => loginForm() === null, does: () => reconnect() },
    { name: '一覧の返事が遅い', weight: 2, can: () => slowList === null && loginForm() === null, does: () => void (slowList = x.slow(WS)) },
    { name: '遅い一覧が届く', weight: 3, can: () => slowList !== null, does: async () => {
      const open = slowList as () => void
      slowList = null
      await release(open)
    } },
    { name: 'ほかのタブでログアウト', weight: 1, can: () => loginForm() === null && log.length > 8, does: async () => {
      // 欄の文・見本・枠は消え、薄いメッセージだけが残る（Q-70）。
      for (const p of PLACES) {
        drop(draft(p).body, ...lostOf(p).map((l) => l.body))
        dropFiles([...slotIds(p), ...lostOf(p).flatMap((l) => l.attachmentIds ?? [])])
      }
      x.w.me = null
      simulateLogoutInOtherTab(1)
      await until(() => expect(loginForm()).not.toBeNull())
    } },
    { name: '入り直す（ログイン）', human: true, weight: 12, can: () => loginForm() !== null, does: () => logIn() },
    { name: '時間がたつ', weight: 3, can: () => true, does: () => later(pick([100, 600, 5_000, 21_000])) },
    { name: '覚えを書けなくなる', can: () => broken === null, does: () => {
      broken = breakStorage()
      saw('覚えを書けない')
    } },
    // 全部が書けないのとはちがい、「文は書けたが、添付は書けない」が起きる。
    { name: '覚えがいっぱいに近い', weight: 3, can: () => broken === null, does: () => {
      const free = pick([5, 40, 150, 400])
      log[log.length - 1] += `（残り ${free}）`
      broken = fillStorage(free)
      full = true
      saw('いっぱいに近い')
    } },
    { name: 'また書けるようになる', weight: 2, can: () => broken !== null, does: () => mend() },
  ]

  function finishUpload(q: FakeXHR | undefined) {
    if (q === undefined || q.done) {
      return
    }
    const id = nextFile
    nextFile += 1
    files.add(id)
    q.respond(201, { attachment: att(id, q.fileName, { size_bytes: 8 }) })
  }
  const link = (cid: number) => document.querySelector<HTMLElement>(`a[href="/w/3/c/${cid}"]`) ?? undefined
  const joinButton = () => buttonIn(document.querySelector('.join-box'), '参加する')
  function threadButton() {
    if (!hasList()) return null
    const row = mainItems().find((li) => li.textContent?.includes('本文2'))
    return [...(row?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => /スレッドで返信/.test(b.getAttribute('aria-label') ?? b.textContent ?? '')) ?? null
  }
  const ownRows = () => x.w.msgs.filter((m) => !m.deleted && rows.has(m.client_key ?? ''))
  async function notice() {
    x.w.lastChange += 1
    act(() => void 0)
    push(noticeOf(x.w))
    await later(400)
  }
  async function reconnect() {
    lineBack()
    await later(300)
  }
  async function logIn() {
    x.w.on('GET /api/workspaces/3/members', () => json(200, { members: [] }))
    fireEvent.change(screen.getByLabelText('ユーザー ID'), { target: { value: 'taro' } })
    fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password-1234' } })
    await click(screen.getByRole('button', { name: 'ログイン' }))
    await until(() => expect(loginForm()).toBeNull())
    await later(300)
  }

  // ---- 1 つ起こすたびに見る物 ----
  const lastThin = new Map<Place, string | null>(PLACES.map((p) => [p, null]))
  let seenFlights = 0
  function check() {
    const w = where()
    checkRemembered()
    const now = everywhere()
    // I1：手放していない文・添付は、欄・薄いメッセージ・枠・サーバーのどれかにある。
    alive.forEach((c, k) => expect(now.marks.get(k) ?? 0, `${w}：I1 ${k} が消えた`).toBeGreaterThanOrEqual(c))
    files.forEach((id) => expect(now.ids.has(id), `${w}：I1 添付 ${id} が消えた`).toBe(true))
    // I4：同じ文が、サーバーに 2 つ入らない。
    if (!doubled) {
      marksIn(...[...rows.values()].map((r) => r.body)).forEach((c, k) => expect(c, `${w}：I4 ${k} が 2 つ入った`).toBeLessThanOrEqual(typed.get(k) ?? 0))
    }
    // I3：前の薄いメッセージが片づく前に、別の合言葉では送らない。
    for (const f of flights.slice(seenFlights)) {
      const prev = lastThin.get(f.place) ?? null
      expect(prev === null || prev === f.key, `${w}：I3 前の送信が残っているのに送った`).toBe(true)
    }
    seenFlights = flights.length
    for (const p of PLACES) {
      const d = draft(p)
      lastThin.set(p, d.pending?.clientKey ?? null)
      const at = `${w}：${nameOf(p)}`
      expect(waiting().filter((f) => f.place === p && f.key === d.pending?.clientKey).length, `${at} I3`).toBeLessThanOrEqual(1)
      // I10：同じ添付が、欄と薄いメッセージの両方に入らない。
      expect(slotIds(p).filter((id) => thinIds(p).includes(id)), `${at} I10`).toEqual([])
      if (lostOf(p).length > 0) saw('枠')
      const box = boxOf(p)
      if (box === null) pressed.delete(p)
      if (box !== null) {
        // 画面の欄と、覚えの文は、いつも同じ。返事を待っていても止まっていない（K1）。
        expect(box.value, `${at} 欄と覚えがちがう`).toBe(d.body)
        expect([box.readOnly, box.disabled], `${at} K1`).toEqual([false, false])
        // I9：浮かぶ知らせは送っている間だけ、目立ちは止まっている間だけ。欄が空・列が見えない時は、どちらもない。
        const shape = heldShape(composer(p))
        const filled = box.value.trim() !== '' || previews(p).length > 0
        const busy = waiting().some((f) => f.key === d.pending?.clientKey)
        const may = d.pending !== null && filled ? (busy ? '浮く' : '目立つ') : 'なし'
        if (pressed.get(p) !== may) pressed.delete(p)
        expect(['なし', pressed.get(p)], `${at} I9 押した時の理由の出方`).toContain(shape)
      }
      if (!here() || loading() || (p !== 7 && queryThreadColumn() === null)) {
        continue
      }
      const el = thinOf(p)
      const gone = p !== 7 && parentGone()
      if (!gone) {
        expect(el !== null, `${at} 薄いメッセージと覚えがちがう`).toBe(d.pending !== null)
      }
      if (el === null || d.pending === null) {
        if (sentDeleted(p) !== null) saw('届いたあとに削除')
        if (!gone && d.returnedError === SENT_THEN_DELETED_MESSAGE) {
          expect(sentDeleted(p), `${at} 「届いたあとに削除」が出ない`).not.toBeNull()
        }
        continue
      }
      if (thinIds(p).length > 0) saw('添付つきの薄いメッセージ')
      const sending = waiting().some((f) => f.key === d.pending?.clientKey)
      const buttons = shownButtons(p)
      if (sending) {
        expect(buttons, `${at} 送っている間のボタン`).toEqual([])
        continue
      }
      // K4・K14：ボタンは、覚えの印と、入力欄があるかだけで決まる。
      const { refused } = d.pending
      const copy = d.pending.body !== '' ? ['本文をコピー'] : []
      if (refused === undefined) {
        expect([['もう一度送る', '取り消す'], ['もう一度送る', ...copy, '取り消す']], `${at} ボタン`).toContainEqual(buttons)
        saw(buttons.includes('本文をコピー') ? 'T2' : 'T1')
      } else {
        expect(buttons, `${at} ボタン`).toEqual([...(refused.canResend ? ['もう一度送る'] : []), ...(box !== null ? ['入力欄に戻す'] : copy), '取り消す'])
        saw(refused.canResend ? 'T3' : 'T4')
      }
      if (box === null) {
        saw('入力欄のない画面')
        expect(document.body.textContent, `${at} K9`).toContain('送れなかったメッセージがあります。')
      } else {
        expect(composer(p)?.textContent, `${at} K9`).toContain('送れなかったメッセージがあります。片づけると、次のメッセージを送れます。')
      }
      // I9：文の中の「 」が指すボタンは、その場に出ている。
      for (const reason of shownReasons(p)) {
        for (const m of reason.matchAll(/「([^」]+)」/g)) {
          expect(buttons, `${at} I9「${m[1]}」を指しているのに、ボタンがない`).toContain(m[1])
        }
      }
    }
  }

  await start()
  let swapWatch: { p: Place; el: Element } | null = null
  for (let i = 0; i < STEPS; i += 1) {
    // はじめの 2 手は、打つ・送る（文がないと、不変条件は何も見ない）。
    const first = i < 2 ? steps.filter((s) => s.name === (i === 0 ? '本流に打つ' : '本流で「送信」')) : steps
    const able = first.filter((s) => s.can()).flatMap((s) => Array.from({ length: s.weight ?? 1 }, () => s))
    expect(able.length, `${where()}：できる手順がない`).toBeGreaterThan(0)
    const step = pick(able)
    log.push(step.name)
    // 人の操作でない出来事の前と後で、欄は変わらない（I2・I6）。
    const boxes = PLACES.map((p) => ({ p, box: boxOf(p), value: boxOf(p)?.value, caret: boxOf(p)?.selectionStart, names: previews(p), marks: marksIn(draft(p).body) }))
    // 入れ替わるボタンにフォーカスを置いておく（Q-889）。
    if (step.human !== true && next() < 0.3) {
      for (const p of PLACES) {
        const b = thinButton(p, '入力欄に戻す') ?? (boxOf(p) === null ? thinButton(p, '本文をコピー') : null)
        if (b !== null) {
          act(() => b.focus())
          swapWatch = { p, el: b }
        }
      }
    }
    await step.does()
    await flush(4)
    if (step.human !== true) {
      for (const b of boxes) {
        marksIn(draft(b.p).body).forEach((c, k) => expect(c, `${where()}：I6 ${k} が、ひとりでに欄に入った`).toBeLessThanOrEqual(b.marks.get(k) ?? 0))
        if (b.box !== null && b.box.isConnected && boxOf(b.p) === b.box) {
          expect(b.box.value, `${where()}：I2 欄の文が変わった`).toBe(b.value)
          expect(b.box.selectionStart, `${where()}：I2 カーソルが動いた`).toBe(b.caret)
          expect(previews(b.p), `${where()}：I2 見本が変わった`).toEqual(b.names)
        }
      }
      if (swapWatch !== null && !swapWatch.el.isConnected && here() && thinOf(swapWatch.p) !== null) {
        expect(document.activeElement, `${where()}：入れ替わったボタンのフォーカスがなくなった`).not.toBe(document.body)
        saw('入れ替わったボタン')
      }
    }
    swapWatch = null
    check()
  }

  // 落ち着かせる：書けるように戻し、待たせた返事を全部返し、入り直して、つなぎ直す。
  log.push('落ち着かせる')
  mend()
  ;(slowList as null | (() => void))?.()
  slowList = null
  if (!isDm) setJoined(true)
  dm.partnerActive = true
  for (let i = 0; i < 4; i += 1) {
    for (const f of waiting()) {
      await release(() => f.settle(answersFor(f)[0]?.[1] as Answer))
    }
    if (loginForm() !== null) await logIn()
  }
  await reconnect()
  await later(31_000)
  if (!here() && link(7) !== undefined) await click(link(7) as HTMLElement)
  await later(500)
  check()
  for (const p of PLACES) {
    const d = draft(p)
    // I9：いまは入っていて、相手もいて、ログインもしているので、当てはまらない理由は残らない。
    expect(PASSING_REASONS, `${where()}：I9 当てはまらない理由が残った`).not.toContain(d.pending?.refused?.reason)
    expect(PASSING_REASONS, `${where()}：I9 当てはまらない理由が残った（欄）`).not.toContain(d.returnedError)
  }
  expect(waiting(), where()).toEqual([])
  // 書けるようになっても、次に書くまでは、覚えられていないので知らせが残る。書けたら消える。
  for (const p of PLACES) {
    if (canWrite(p)) {
      await type(boxOf(p) as HTMLElement, '覚えられる')
      expect(composer(p)?.textContent, `${where()}：書けたのに、覚えられないと出ている`).not.toMatch(LOSSY)
    }
  }
}

describe('段 5 続けて起きる順番', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + SEED_FROM))('種 %i', async (seed) => {
    // React のテストの道具（act）は、ファイルで最初の 1 回だけ乱数を引く。先に引かせて、種の乱数がずれないようにする。
    await act(async () => {})
    const spy = vi.spyOn(Math, 'random').mockImplementation(random(seed + 1_000_000))
    try {
      await run(seed)
    } finally {
      spy.mockRestore()
    }
  }, 40_000)
  // 前は、開き直した時の hello が、機械の速さで、前の閉じた線（何も起きない）か新しい線に届いた。新しい線の時は、読み直しの待ちだけが
  // 本物の時計に残り、種 396・435・722 が落ちた。
  it('台：開き直す間はずらさず、すぐつなぎ直しても、偽の時計だけで一覧を読み直す', async () => {
    const x = setup()
    await start()
    // 開き終えるまで（本物の時計の間）は、前に決めたずらす長さを一度も使わない。使うと、その待ちが本物の時計に残る。
    const asked: string[] = []
    setSpreadForTest((part) => {
      asked.push(part)
      return 199
    })
    cleanup()
    resetOutboxInFlight()
    resetMessageDraftMemory()
    await start()
    expect(asked).toEqual([])
    expect(lastSocket()).toMatchObject({ closedByPage: false, readyState: FakeWebSocket.OPEN })
    x.mark()
    lineBack()
    await later(300)
    expect(x.count(WS)).toBe(1)
  })
  it('どこかの種で、見たい状態に必ず入っている（空回りしていない）', () => {
    expect(Object.entries(looked).filter(([, count]) => count === 0)).toEqual([])
  })
})
