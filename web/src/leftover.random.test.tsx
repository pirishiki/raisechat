import { act, fireEvent } from '@testing-library/react'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { composeSlot, editSlot, readSlot, subscribeUploads } from './lib/attachmentUploads.ts'
import { readMessageDraft, type DraftPlace } from './lib/messageDrafts.ts'
import { consumeLogoutMark } from './lib/tabMemory.ts'
import { hasUnknownLogout, logoutCount, resetTabGuard } from './lib/tabGuard.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { FakeXHR, att, file, fileInput } from './test/attachWorld.tsx'
import { flush } from './test/heldClock.ts'
import { json, returnToTab } from './test/helpers.tsx'
import { general, later, lineBack, secret, setup, start, type X } from './test/goneWorld.ts'
import { channelsNotice, countLogout, goTo, installLeftoverHooks, loginAgain, loginScreen, tellLogout, tooBig, world } from './test/leftoverWorld.tsx'
import { reloadHere } from './test/leftoverRead.tsx'
import { trange } from './test/threadWorld.tsx'

// L-11（PR 1-1）の段 14「混ぜるテスト」の前半（段 1〜8 の出来事）。docs/matrix-leftover.md の守る決まりを、
// 種から作った順番で出来事を混ぜ、1 つ起きるたびに見る。後半（段 9〜13：見回り・閉じた知らせの出し直し・
// 一覧にない DM・チャンネルを作る・別タブのログアウトで残す名前）の出来事は、後半の PR で足す。
//
// テストの側の表：選んだファイル（名前 f1.png …）と打った字（目印〔1〕…）ごとに「まだ残っているはず」を持つ。
// 置き場は、入れ物（送れる・断られた・途中だった）・薄いメッセージ・行き場のなくなった文の記録だけを読む。
// 消えてよいのは、その出来事で本人が消した物（×・閉じる・キャンセル・編集をやめる・取り消す・送れた・保存できた・
// ほかのタブのログアウト）だけ。落ちたら、文に「種の番号」と「そこまでの手順」が出る。
//
// 見ること（一覧の①〜⑨のうち、前半で起こせる物）：
//   ① どの名前も、置き場のちょうど 1 つにある（消えない・2 度出ない）。消した物は戻らない。字も消えない
//   ③ 欄がない画面に「もう一度」がない
//   ④ 送る頼みに入る添付は、201 で返した物だけ（断られた物は付かない）
//   ⑤ 入り直して一覧が新しければ、「入っていません」の理由が残らない
//   ⑥ 「添付していません」の名前は、アップロードの頼みが 1 本も出ていない。終わった編集・保存中の編集の窓は、必ずそうなる
//   ⑨ 「添付していません」は、画面が出ていれば、閉じるまで 1 回だけ出る
//   ② 最後に全部の返事を届けたあと、入れ物と記録の名前が、画面のどこかに出る
// （⑦ 見回りの頼み・⑧ 一覧にない DM は段 9・11 の物）
//
// 広く探す時：LEFTOVER_SEED_FROM=1000 LEFTOVER_SEEDS=100（GitHub の try/ の枝で流す）。

installLeftoverHooks()
vi.setConfig({ testTimeout: 120_000 })

const SEED_FROM = Number(process.env.LEFTOVER_SEED_FROM ?? 1)
const SEEDS = Number(process.env.LEFTOVER_SEEDS ?? 10)
const STEPS = 45

function random(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---- 見たい状態に入った回数（0 なら、その見方は何も確かめていない） ----
const looked: Record<string, number> = Object.fromEntries(
  ['返信の欄', '編集の欄', '窓の答えで入れた', '欄が消えたあとの窓の答え', '添付していません', '終わった編集の窓', '保存中の窓', 'ログインの画面で選んだ', '断られた行', 'もう書けない行', '行き場の記録に名前', '途中だった', '知らないログアウト', 'ログアウトを知った', '入れない所で名前が残る', '送信の返事待ち', '保存の返事待ち', '読み込み直し', '最後に名前が画面に出た'].map((k) => [k, 0]),
)
const saw = (k: string) => void ((looked[k] as number) += 1)

const USER = 1
const THREADS = [2, 3] as const
// 乱数は、送って増えたメッセージの返信の欄・編集の欄も開く。番号を決め打ちにすると、そこに打った字と選んだ
// ファイルを「どこにもない」と数えまちがえるので、出うる番号を全部読む。
const IDS = Array.from({ length: 25 }, (_, i) => i + 1)
const CONVS = [7, 8] as const
const PLACES: DraftPlace[] = CONVS.flatMap((c) => [c, ...IDS.map((parentId) => ({ conversationId: c, parentId }))])
const SLOTS = [...PLACES.map((p) => composeSlot(p)), ...CONVS.flatMap((c) => IDS.map((id) => editSlot(c, id)))]
const isEditPlace = (place: string) => / edit:\d+:\d+/.test(place)
// その置き場が、会話 7 の物か（会話 7 の知らせの「閉じる」で捨てる物だけを数える）。
const inConv8 = (place: string) => / (edit:)?8[/:（]| 8$|"conversationId":8| 8）/.test(place)
// 編集の欄の入れ物にある物（見本と「途中だった」）。本人の「キャンセル」「編集をやめる」と、保存できた時に一緒に消える。
const inEdit = (place: string | undefined, slot: string) => place === `途中だった ${slot}` || (place?.startsWith(`入れ物 ${slot}（`) ?? false)
const GONE_TEXT = 'このチャンネルに入っていません'

const marksIn = (...texts: string[]) => new Set(texts.join('\n').match(/〔\d+〕/g) ?? [])
const namesIn = (text: string) => new Set(text.match(/f\d+\.png/g) ?? [])

type Flight = { kind: 'send' | 'save'; ids: number[]; editId: number | null; run: () => Promise<Response>; done: (r: Promise<Response>) => void; dead: boolean }
type Win = { input: HTMLInputElement; slot: string; editId: number | null; ends: number; where: string }

async function run(seed: number) {
  const next = random(seed)
  const pick = <V,>(list: readonly V[]): V => list[Math.floor(next() * list.length)] as V
  const isDm = seed % 4 === 3
  const isPublic = seed % 4 === 2
  const dm = { partnerActive: true }
  const x: X = isDm ? setup(trange(1, 5), dm) : world()
  x.w.on('GET /api/workspaces/3/invites', () => json(200, { invites: [] }))
  x.w.on('GET /api/workspaces/3/members', () => json(200, { members: [] }))
  let joined = true
  let deleted = false
  const setJoined = (v: boolean) => {
    joined = v
    x.w.channels = [general, { ...secret, is_private: false, joined: v }]
  }
  if (isPublic) {
    setJoined(true)
    x.w.on('POST /api/workspaces/3/conversations/7/join', () => {
      setJoined(true)
      return new Response(null, { status: 204 })
    })
  }

  const log: string[] = []
  const where = (what: string) => `種 ${seed}：${what}\n  手順：${log.join(' → ')}`

  // この会話に書けない理由（サーバーの答え）。書けるなら null。
  const closed = (): [number, { code: string; message: string }] | null => {
    if (x.w.me === null) {
      return [401, { code: 'unauthenticated', message: 'ログインしてください' }]
    }
    if (deleted) {
      return [410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' }]
    }
    if (x.s.access !== 'in') {
      return [404, { code: 'not_found', message: '見つかりません' }]
    }
    if (!joined) {
      return [403, { code: 'not_joined', message: GONE_TEXT }]
    }
    if (isDm && !dm.partnerActive) {
      return [409, { code: 'dm_partner_gone', message: 'この人はワークスペースにいません。送れませんでした。' }]
    }
    return null
  }

  // ---- 偽のサーバー：送信と保存は、返事を手元で止める ----
  const flights: Flight[] = []
  const doneIds = new Set<number>()
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    // 届かなかったアップロードの、理由の聞き直し。
    if (method === 'POST' && url.includes('/attachments?name=probe')) {
      const c = closed()
      return Promise.resolve(c === null ? json(200, {}) : json(c[0], c[1]))
    }
    const edit = /\/conversations\/7\/messages\/(\d+)\/edit$/.exec(url)
    const send = /\/conversations\/7\/messages$/.test(url)
    if (method !== 'POST' || (edit === null && !send)) {
      return inner(input, init)
    }
    const ids = (JSON.parse(String(init?.body)) as { attachment_ids?: number[] }).attachment_ids ?? []
    for (const id of ids) {
      expect(doneIds.has(id), where(`④ 201 で返していない添付 ${id} が、送る頼みに入った`)).toBe(true)
    }
    return new Promise<Response>((resolve, reject) => {
      const f: Flight = {
        kind: edit === null ? 'send' : 'save',
        ids,
        editId: edit === null ? null : Number(edit[1]),
        dead: false,
        run: () => inner(input, { ...init, signal: undefined }),
        done: (r) => void r.then(resolve, reject),
      }
      init?.signal?.addEventListener('abort', () => {
        f.dead = true
        reject(new DOMException('やめた', 'AbortError'))
      })
      flights.push(f)
    })
  })
  const waiting = () => flights.filter((f) => !f.dead)

  // ---- 置き場を読む ----
  type Where = { kept: Map<string, string[]>; marks: Set<string>; rows: Map<string, string> }
  const look = (): Where => {
    const kept = new Map<string, string[]>()
    const rows = new Map<string, string>()
    const at = (name: string, place: string) => kept.set(name, [...(kept.get(name) ?? []), place])
    const texts: string[] = []
    for (const slot of SLOTS) {
      const s = readSlot(USER, slot)
      for (const i of s.items) {
        at(i.fileName, `入れ物 ${slot}（${i.status}）`)
        rows.set(i.fileName, i.status)
      }
      for (const f of s.interrupted) {
        at(f.name, `途中だった ${slot}`)
      }
    }
    for (const p of PLACES) {
      const d = readMessageDraft(USER, p)
      for (const a of d.pending?.attachments ?? []) {
        at(a.fileName, `薄いメッセージ ${JSON.stringify(p)}`)
      }
      for (const l of d.lostEdits ?? []) {
        for (const n of l.fileNames ?? []) {
          at(n, `記録 ${JSON.stringify(p)}`)
        }
        texts.push(l.body)
      }
      texts.push(d.body, d.pending?.body ?? '', d.edit?.body ?? '')
    }
    return { kept, marks: marksIn(...texts, ...x.w.msgs.map((m) => m.body)), rows }
  }

  // ---- 表 ----
  let nName = 0
  let nMark = 0
  // まだ残っているはずの名前（値：選んだ時の、ログアウトの回数）と、字の目印。
  const alive = new Map<string, number>()
  const marks = new Set<string>()
  const told = new Set<string>()
  const uploadedNames = new Set<string>()
  // 編集が終わった回数（メッセージごと。テストが数える）。
  const ends = new Map<number, number>()
  const endEdit = (id: number) => ends.set(id, (ends.get(id) ?? 0) + 1)
  const parentDeleted = new Set<number>()
  const msgDeleted = (id: number) => x.w.find(id)?.deleted === true
  // 知らないログアウト：counted は、数えてからまだ知らせていない。
  let counted = false
  let logouts = 0
  // 数えた時に、断られた行だった名前（R21 (a)：知ったあとに残らない）。
  let oldRefused: string[] = []
  // 知らせるまでの間に、ほかの出来事がなかった時は、その前の名前は 1 つも残らない（I6）。
  let quiet = false
  const afterCount = new Set<string>()

  const onLogin = () => loginScreen() !== null
  const signedIn = () => !onLogin() && x.w.me !== null

  const rawStored = () => Object.values({ ...sessionStorage }).join('\n')
  const toldKeys = () => Object.keys(sessionStorage).filter((k) => k.startsWith(`raisechat:attach-told:${USER}:`))
  const toldNames = () => namesIn(toldKeys().map((k) => sessionStorage.getItem(k) ?? '').join('\n'))

  // このタブがログアウトを知った（知らせ・タブに戻る・読み込み直し、のどれでも）。before は、知る出来事の前の置き場。
  function learned(before: Where, wasQuiet: boolean) {
    const stored = rawStored()
    for (const name of oldRefused) {
      expect(stored.includes(`"${name}"`), where(`R21 ログアウトより前に断られた ${name} が残った`)).toBe(false)
    }
    if (wasQuiet) {
      for (const name of before.kept.keys()) {
        expect(stored.includes(`"${name}"`), where(`I6 ログアウトより前の ${name} が残った`)).toBe(false)
      }
    }
    // 数えたあとに選んで入った物は、残る（Q-73）。編集の欄の分は、片づけで編集が消えると出ないので、ここでは見ない。
    for (const name of afterCount) {
      if (alive.has(name) && !isEditPlace(before.kept.get(name)?.[0] ?? '')) {
        expect(stored.includes(`"${name}"`), where(`Q-73 ログアウトのあとに選んだ ${name} が消えた`)).toBe(true)
      }
    }
    counted = false
    logouts += 1
    saw('ログアウトを知った')
    // 知ったあとは、残っている物だけを持つ（消えてよいのは、ログアウトより前の物）。
    for (const name of [...alive.keys()]) {
      if (!stored.includes(`"${name}"`)) {
        alive.delete(name)
      }
    }
    for (const mark of [...marks]) {
      if (!stored.includes(mark) && !x.w.msgs.some((m) => m.body.includes(mark))) {
        marks.delete(mark)
      }
    }
    oldRefused = []
    afterCount.clear()
    savingNames.clear()
    savingMarks.clear()
    IDS.forEach(endEdit)
  }

  // ログアウトより前に選んだ行が、ログアウトのあとに断られると、行は選んだ時の回数を持ち、次の片づけで消える
  // （R21 (a)。今の main は、断られた時に名前が消える）。そう消えてよいのは、行に古い回数が付いたのを見た物で、
  // しかも、テストの側でも「知ったログアウトより前に選んだ」と数えている物だけ。
  const oldRows = new Set<string>()
  onTestFinished(
    subscribeUploads(() => {
      for (const slot of SLOTS) {
        for (const i of readSlot(USER, slot).items) {
          if (i.n !== undefined && i.n < logoutCount(USER)) {
            oldRows.add(i.fileName)
          }
        }
      }
    }),
  )
  const oldGone = (name: string) => oldRows.has(name) && (alive.get(name) ?? logouts) < logouts

  // 1 つ起きたあとの確かめ。mayGo は、この出来事で本人が消してよい名前と字。
  function check(mayGo: Set<string>) {
    if (onLogin()) {
      return
    }
    const now = look()
    const inFlight = new Set(waiting().flatMap((f) => f.ids))
    for (const [name, places] of now.kept) {
      // 送った添付は、届いて返事を待つ間、薄いメッセージと重なる。
      expect(places.length, where(`① ${name} が ${places.join('と')} の 2 か所にある`)).toBe(1)
      expect(alive.has(name), where(`① 消えたはずの ${name} が ${places.join()} に戻った`)).toBe(true)
      expect(toldNames().has(name), where(`⑥ 「添付していません」の ${name} が ${places.join()} にもある`)).toBe(false)
    }
    for (const name of [...alive.keys()]) {
      if (now.kept.has(name)) {
        continue
      }
      const sending = name.startsWith('f') && inFlight.has(idOf.get(name) ?? -1)
      if (mayGo.has(name) || oldGone(name)) {
        alive.delete(name)
      } else if (!sending && !savingNames.has(name)) {
        expect.fail(where(`① ${name} がどこにもない`))
      }
    }
    for (const mark of [...marks]) {
      if (now.marks.has(mark)) {
        continue
      }
      if (mayGo.has(mark)) {
        marks.delete(mark)
      } else if (![...savingMarks].includes(mark)) {
        expect.fail(where(`① 打った字 ${mark} がどこにもない`))
      }
    }
    // ③ 欄がない画面に「もう一度」がない。
    for (const b of document.querySelectorAll<HTMLElement>('.attach-retry')) {
      expect(b.closest('.dm-gone') === null && (b.closest('.composer') ?? b.closest('.msg-edit')) !== null, where(`③ 欄でない所に「もう一度」（${b.getAttribute('aria-label')}）`)).toBe(true)
    }
    // ⑥⑨
    for (const name of toldNames()) {
      expect(uploadedNames.has(name), where(`⑥ 添付していないはずの ${name} のアップロードが出た`)).toBe(false)
    }
    const frame = document.querySelector('[aria-label="離れたあとの知らせ"]')
    if (signedIn() && toldKeys().length > 0 && document.querySelector('[data-skeleton]') === null && document.querySelector('.app-header, header') !== null) {
      for (const name of toldNames()) {
        const count = (frame?.textContent ?? '').split(name).length - 1
        expect(count, where(`⑨ 「添付していません」の ${name} が ${count} 回出ている`)).toBe(1)
      }
    }
    for (const [name, status] of now.rows) {
      if (status === 'refused') {
        saw('断られた行')
      }
      void name
    }
    if ([...now.kept.values()].some((p) => p[0]?.startsWith('記録'))) {
      saw('行き場の記録に名前')
    }
    if ([...now.kept.values()].some((p) => p[0]?.startsWith('途中'))) {
      saw('途中だった')
    }
    if (closed() !== null && now.kept.size > 0) {
      saw('入れない所で名前が残る')
    }
  }

  const idOf = new Map<string, number>()
  // 保存の返事を待つ間、入れ物から取り出してある名前と字（失敗すれば戻る）。
  const savingNames = new Set<string>()
  const savingMarks = new Set<string>()

  // ---- 画面の部品 ----
  const q = <E extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<E>(sel)
  const all = <E extends HTMLElement = HTMLElement>(sel: string) => [...document.querySelectorAll<E>(sel)]
  const buttonIn = (el: ParentNode, name: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === name && b.closest('[hidden]') === null)
  const mainComposer = () => all('.composer:not(.join-box)').find((c) => c.closest('.ws-thread') === null && c.querySelector('textarea') !== null) ?? null
  const threadComposer = () => all('.ws-thread .composer:not(.join-box)').find((c) => c.querySelector('textarea') !== null) ?? null
  const editBox = () => q<HTMLTextAreaElement>('.msg-edit textarea:not([readonly])')
  const editRowEl = () => editBox()?.closest<HTMLElement>('li') ?? null
  // 直している行は、覚えの編集で分かる。会話 8 の編集の欄もあるので、欄の字が同じ方の会話を選ぶ。
  const editNow = () => {
    const box = editBox()
    if (box === null) {
      return null
    }
    const found = CONVS.map((conv) => ({ conv, edit: readMessageDraft(USER, conv).edit })).find((e) => e.edit?.body === box.value)
    return found?.edit ? { conv: found.conv, id: found.edit.messageId } : null
  }
  const editIdNow = () => editNow()?.id ?? null

  async function press(b: HTMLElement) {
    act(() => void fireEvent.click(b))
    await flush(8)
  }
  async function typeIn(box: HTMLTextAreaElement) {
    nMark += 1
    const mark = `〔${nMark}〕`
    const gone = marksIn(box.value)
    act(() => box.focus())
    act(() => void fireEvent.change(box, { target: { value: `字${mark}` } }))
    await flush(4)
    marks.add(mark)
    return gone
  }

  const windows: Win[] = []
  const none = new Set<string>()

  async function answer(w: Win) {
    const mode = next()
    const files: File[] = []
    const count = mode < 0.06 ? 11 : mode < 0.2 ? 2 : 1
    for (let i = 0; i < count; i += 1) {
      nName += 1
      const name = `f${nName}.png`
      files.push(mode > 0.8 && i === 0 ? tooBig(name) : file(name, 'image/png'))
    }
    const names = files.map((f) => f.name)
    const detached = !w.input.isConnected
    const signed = signedIn()
    const ended = w.editId !== null && (ends.get(w.editId) ?? 0) !== w.ends
    const saving = w.editId !== null && waiting().some((f) => f.editId === w.editId)
    const gone = w.editId !== null ? msgDeleted(w.editId) : false
    Object.defineProperty(w.input, 'files', { configurable: true, value: files })
    act(() => void fireEvent.change(w.input))
    await flush(10)
    await later(300)
    if (detached) {
      saw('欄が消えたあとの窓の答え')
    }
    const stored = rawStored()
    const nowTold = toldNames()
    const after = signed && !onLogin() ? look() : null
    for (const name of names) {
      if (nowTold.has(name)) {
        told.add(name)
        saw('添付していません')
        expect(w.editId, where(`⑥ 編集でない窓の ${name} が「添付していません」になった`)).not.toBeNull()
        continue
      }
      const kept = after === null ? stored.includes(name) : after.kept.has(name)
      if (!signed) {
        saw('ログインの画面で選んだ')
        expect(kept, where(`R14 ログインの画面で選んだ ${name} が入った`)).toBe(false)
        continue
      }
      // 終わった編集・保存中の編集の窓は、必ず「添付していません」（相手が消えた時は、記録へ）。
      if (!gone && !counted && logouts === 0) {
        expect(ended || saving, where(`⑥ ${ended ? '終わった' : '保存中の'}編集の窓の ${name} が、知らせにならず入った`)).toBe(false)
      }
      if (kept) {
        if (counted) {
          afterCount.add(name)
        }
        // まだ知らないログアウトのあとに選んだ物は、そのログアウトより後の物。
        alive.set(name, logouts + (counted ? 1 : 0))
        saw('窓の答えで入れた')
      } else if (!(counted && detached)) {
        // 作り直し中に知らないログアウトがある時（R21 (b)）のほかは、黙って消えない。
        const shown = document.body.textContent ?? ''
        expect(shown.includes(name), where(`① 選んだ ${name} が、入れ物にも知らせにもない`)).toBe(true)
      }
    }
    if (ended) {
      saw('終わった編集の窓')
    }
    if (saving) {
      saw('保存中の窓')
    }
  }

  async function respondUpload(u: FakeXHR) {
    const name = new URL(u.url, 'http://x').searchParams.get('name') ?? ''
    const c = closed()
    const r = next()
    if (r < 0.1) {
      u.networkError()
      log.push(`アップロード ${name}：届かない`)
    } else if (c !== null) {
      u.respond(c[0], c[1])
      log.push(`アップロード ${name}：${c[1].code}`)
      if (c[0] !== 401) {
        saw('もう書けない行')
      }
    } else if (r < 0.2) {
      u.progress(1, 2)
      log.push(`アップロード ${name}：進み`)
    } else if (r < 0.3) {
      u.respond(413, { code: 'attachment_too_large', message: '大きすぎます' })
      log.push(`アップロード ${name}：413`)
    } else if (r < 0.36) {
      u.respond(429, { code: 'rate_limited', message: '操作が多すぎます' })
      log.push(`アップロード ${name}：429`)
    } else if (r < 0.42) {
      u.respond(500, { code: 'internal', message: 'x' })
      log.push(`アップロード ${name}：500`)
    } else {
      const id = 500 + doneIds.size
      doneIds.add(id)
      idOf.set(name, id)
      u.respond(201, { attachment: att(id, name, { size_bytes: 8 }) })
      log.push(`アップロード ${name}：201`)
    }
    await flush(8)
    await later(300)
  }

  // 本人の「×」「閉じる」などで消えてよい物。消す前の置き場にあって、その部品に出ている物。
  const conv7 = (now: Where) => {
    const set = new Set<string>()
    for (const [name, places] of now.kept) {
      if (!inConv8(places[0] ?? '')) {
        set.add(name)
      }
    }
    now.marks.forEach((m) => set.add(m))
    return set
  }

  type Act = [string, number, () => Promise<Set<string>>]
  function actions(): Act[] {
    const out: Act[] = []
    const add = (label: string, weight: number, fn: () => Promise<Set<string> | void>) => out.push([label, weight, async () => (await fn()) ?? none])
    const uploads = FakeXHR.instances.filter((u) => !u.done && !u.aborted)
    if (uploads.length > 0) {
      add('返事', 10, async () => respondUpload(pick(uploads)))
    }
    if (windows.length > 0) {
      // 保存の返事を待つ間の窓は、返事より先に答える形が出やすいように、くじを増やす。
      add('窓の答え', windows.some((w) => waiting().some((f) => f.editId !== null && f.editId === w.editId)) ? 30 : 9, async () => {
        const w = windows.splice(Math.floor(next() * windows.length), 1)[0] as Win
        log.push(`窓の答え（${w.where}）`)
        await answer(w)
      })
    }
    for (const f of waiting()) {
      add(`${f.kind}の返事`, 5, async () => {
        saw(f.kind === 'send' ? '送信の返事待ち' : '保存の返事待ち')
        flights.splice(flights.indexOf(f), 1)
        const c = closed()
        const r = next()
        const before = look()
        let ok = false
        if (c !== null) {
          f.done(Promise.resolve(json(c[0], c[1])))
        } else if (r < 0.25) {
          f.done(Promise.resolve(json(500, { code: 'internal', message: 'x' })))
        } else if (r < 0.35) {
          f.done(Promise.reject(new TypeError('Failed to fetch')))
        } else {
          const res = await f.run()
          ok = res.ok
          f.done(Promise.resolve(res))
        }
        await flush(10)
        await later(600)
        const gone = new Set<string>()
        if (f.kind === 'save') {
          const taken = [...savingNames]
          savingNames.clear()
          const savedMarks = [...savingMarks]
          savingMarks.clear()
          if (ok) {
            // 保存できた：送った添付と、その編集の欄に残っていた断られた行は消える。
            endEdit(f.editId as number)
            taken.forEach((n) => gone.add(n))
            savedMarks.forEach((m) => gone.add(m))
            before.kept.forEach((places, name) => inEdit(places[0], editSlot(7, f.editId as number)) && gone.add(name))
            before.marks.forEach((m) => gone.add(m))
            log.push('保存できた')
          } else {
            log.push('保存の失敗')
          }
        } else if (ok) {
          for (const [name, id] of idOf) {
            if (f.ids.includes(id)) {
              gone.add(name)
            }
          }
          before.marks.forEach((m) => x.w.msgs.some((msg) => msg.body.includes(m)) && gone.add(m))
          log.push('送れた')
        } else {
          log.push('送信の失敗')
        }
        return gone
      })
    }
    if (onLogin()) {
      add('入り直す', 6, async () => {
        x.w.me = { id: 1, display_name: '山田 太郎', login_id: 'taro' } as never
        resetOutboxInFlight()
        await loginAgain()
        lineBack()
        await later(600)
        log.push('入り直した')
      })
      return out
    }

    // ---- 打つ・選ぶ ----
    const boxes: [string, HTMLElement, string, number | null][] = []
    const main = mainComposer()
    if (main !== null) {
      boxes.push(['本流', main, composeSlot(7), null])
    }
    const thread = threadComposer()
    const threadTitle = q('.ws-thread')
    if (thread !== null && threadTitle !== null) {
      boxes.push(['返信', thread, '返信', null])
    }
    const er = editRowEl()
    const eid = editIdNow()
    if (er !== null && eid !== null) {
      boxes.push(['編集', er, editSlot((editNow() as { conv: number }).conv, eid), eid])
    }
    for (const [label] of boxes) {
      if (label !== '本流') {
        saw(`${label}の欄`)
      }
    }
    for (const [label, el, slot, editId] of boxes) {
      const box = el.querySelector('textarea') as HTMLTextAreaElement
      add(`打つ（${label}）`, 2, async () => {
        const gone = await typeIn(box)
        log.push(`打つ（${label}）`)
        return gone
      })
      if (windows.length < 2) {
        const clip = el.querySelector<HTMLElement>('[aria-label="ファイルを添付"]')
        if (clip !== null && clip.getAttribute('aria-disabled') !== 'true') {
          add(`📎（${label}）`, label === '本流' ? 4 : 7, async () => {
            const input = fileInput(el)
            await press(clip)
            windows.push({ input, slot, editId, ends: editId === null ? 0 : (ends.get(editId) ?? 0), where: label })
            log.push(`📎（${label}）`)
          })
        }
      }
      if (label === '編集') {
        const save = buttonIn(el, '保存')[0]
        if (save !== undefined && save.getAttribute('aria-disabled') !== 'true' && !waiting().some((f) => f.editId === editId)) {
          add('保存', windows.some((w) => w.editId !== null) ? 12 : 4, async () => {
            const before = look()
            const n = waiting().length
            await press(save)
            log.push('保存')
            if (waiting().length > n) {
              const ids = (waiting().at(-1) as Flight).ids
              before.kept.forEach((places, name) => {
                if (places[0]?.startsWith(`入れ物 ${slot}`) && ids.includes(idOf.get(name) ?? -1)) {
                  savingNames.add(name)
                }
              })
              marksIn(box.value).forEach((m) => savingMarks.add(m))
            } else if (editBox() === null) {
              // 変わりがない保存は、そのまま閉じる。
              endEdit(editId as number)
              return new Set([...conv7(before)])
            }
          })
        }
        const cancel = buttonIn(el, 'キャンセル')[0]
        if (cancel !== undefined && cancel.getAttribute('aria-disabled') !== 'true') {
          add('キャンセル', windows.some((w) => w.editId !== null) ? 10 : 2, async () => {
            const before = look()
            const gone = new Set<string>(marksIn(box.value))
            before.kept.forEach((places, name) => inEdit(places[0], slot) && gone.add(name))
            await press(cancel)
            await later(300)
            endEdit(editId as number)
            log.push('キャンセル')
            return gone
          })
        }
      } else {
        const send = buttonIn(el, '送信')[0]
        if (send !== undefined && send.getAttribute('aria-disabled') !== 'true') {
          add(`送信（${label}）`, 2, async () => {
            const before = look()
            await press(send)
            await later(300)
            log.push(`送信（${label}）`)
            // 送信は、断られた行を押した時に消す。
            const gone = new Set<string>()
            if (box.value === '') {
              before.rows.forEach((status, name) => status === 'refused' && gone.add(name))
              marksIn(box.value).forEach((m) => gone.add(m))
            }
            return gone
          })
        }
      }
    }

    // ---- 行の操作 ----
    for (const b of all('.attach-remove')) {
      const name = (b.getAttribute('aria-label') ?? '').replace(' を外す', '')
      add('×', 0.6, async () => {
        await press(b)
        await later(300)
        log.push(`× ${name}`)
        return new Set([name])
      })
    }
    for (const b of all('.attach-retry')) {
      add('もう一度', 2, async () => {
        await press(b)
        log.push('もう一度')
      })
    }
    for (const b of all('.attach-interrupted button')) {
      add('途中だったの閉じる', 1, async () => {
        const gone = namesIn(b.closest('.attach-interrupted')?.textContent ?? '')
        await press(b)
        log.push('途中だったの閉じる')
        return gone
      })
    }
    for (const label of ['もう一度送る', '入力欄に戻す', '取り消す']) {
      for (const b of all('.msg-pending button').filter((e) => e.textContent === label)) {
        add(label, 1.5, async () => {
          const pending = b.closest('.msg-pending') as HTMLElement
          const gone = new Set<string>()
          if (label === '取り消す') {
            // 会話 8 の画面でも押せるので、押した行に出ている字（字がなければ名前の全部）で、置き場を選ぶ。
            for (const place of PLACES) {
              const p = readMessageDraft(USER, place).pending
              if (p === undefined || p === null) {
                continue
              }
              const shown = pending.innerHTML
              if (p.body !== '' ? shown.includes(p.body) : (p.attachments ?? []).every((a) => shown.includes(a.fileName))) {
                ;(p.attachments ?? []).forEach((a) => gone.add(a.fileName))
                marksIn(p.body).forEach((m) => gone.add(m))
              }
            }
          }
          await press(b)
          await later(300)
          log.push(label)
          return gone
        })
      }
    }
    for (const b of all('button').filter((e) => e.textContent === '編集をやめる')) {
      add('編集をやめる', 2, async () => {
        const id = readMessageDraft(USER, 7).edit?.messageId
        const before = look()
        const gone = new Set<string>(marksIn(readMessageDraft(USER, 7).edit?.body ?? ''))
        if (id !== undefined) {
          before.kept.forEach((places, name) => inEdit(places[0], editSlot(7, id)) && gone.add(name))
        }
        await press(b)
        await later(300)
        if (id !== undefined) {
          endEdit(id)
        }
        log.push('編集をやめる')
        return gone
      })
    }
    for (const b of all('button').filter((e) => e.textContent === '閉じる' && e.closest('.attach-interrupted') === null)) {
      const box = b.closest<HTMLElement>('.channel-notice, .leftover, [role=status], li, [role=alert]') ?? (b.parentElement as HTMLElement)
      add('枠の閉じる', 1.5, async () => {
        const text = (box.textContent ?? '') + [...box.querySelectorAll('textarea')].map((t) => t.value).join()
        const told7 = box.closest('[aria-label="離れたあとの知らせ"]') !== null
        const before = look()
        const gone = new Set<string>([...namesIn(text), ...marksIn(text)])
        // 「削除されました」「抜けました」などの会話の知らせの「閉じる」は、その会話の書きかけを捨てる。
        if (/削除され|抜け|入れな|見つから/.test(text) && !told7) {
          conv7(before).forEach((n) => gone.add(n))
        }
        await press(b)
        await later(600)
        log.push(`閉じる（${text.slice(0, 20)}）`)
        return gone
      })
    }

    // ---- 移る ----
    add('移る：8', 2, async () => {
      await goTo('/w/3/c/8')
      log.push('移る：8')
    })
    add('移る：7', 5, async () => {
      await goTo('/w/3/c/7')
      log.push('移る：7')
    })
    add('設定', 0.5, async () => {
      await goTo('/w/3/settings')
      log.push('設定')
    })
    if (q('.ws-thread') === null) {
      const replies = all('button').filter((e) => /スレッドで返信|件の返信/.test(e.getAttribute('aria-label') ?? e.textContent ?? ''))
      if (replies.length > 0) {
        add('スレッドを開く', 3, async () => {
          const b = pick(replies.slice(1, 3).length > 0 ? replies.slice(1, 3) : replies)
          await press(b)
          await later(300)
          log.push('スレッドを開く')
        })
      }
    } else {
      const close = q<HTMLElement>('.ws-thread [aria-label*="閉じる"]')
      if (close !== null) {
        add('スレッドを閉じる', 2, async () => {
          await press(close)
          await later(300)
          log.push('スレッドを閉じる')
        })
      }
    }
    if (er === null) {
      const edits = all('ol[aria-label="メッセージの一覧"] > li').filter((li) => li.closest('.ws-thread') === null && /本文[45]|字/.test(li.textContent ?? ''))
      const targets = edits.flatMap((li) => buttonIn(li, '編集').concat([...li.querySelectorAll<HTMLButtonElement>('button[aria-label="編集"]')]))
      if (targets.length > 0) {
        add('編集を始める', 5, async () => {
          const before = readMessageDraft(USER, 7).edit
          await press(pick(targets.slice(-2)))
          await later(300)
          const now = readMessageDraft(USER, 7).edit
          if (before && now && before.messageId !== now.messageId) {
            endEdit(before.messageId)
          }
          log.push(`編集（${now?.messageId ?? '?'}）`)
        })
      }
    }

    // ---- ほかの人・サーバー ----
    const notify = async () => {
      if (next() < 0.7) {
        lineBack()
        await later(900)
      }
    }
    if (!isDm && !deleted && joined && x.s.access === 'in') {
      add('抜ける', 1, async () => {
        if (isPublic) {
          setJoined(false)
          await channelsNotice()
        } else {
          x.leave()
          await notify()
        }
        log.push('抜ける')
      })
      add('削除', 0.3, async () => {
        deleted = true
        x.w.removeChannel(7)
        await notify()
        log.push('削除')
      })
    }
    if (!isDm && !deleted && (!joined || x.s.access !== 'in')) {
      add('入り直す（招待）', 3, async () => {
        if (isPublic) {
          setJoined(true)
        } else {
          x.rejoin()
        }
        lineBack()
        await later(900)
        log.push('招待されて入り直す')
      })
    }
    if (isDm) {
      add(dm.partnerActive ? '相手が去る' : '相手が戻る', dm.partnerActive ? 1.5 : 3, async () => {
        dm.partnerActive = !dm.partnerActive
        lineBack()
        await later(900)
        log.push(dm.partnerActive ? '相手が戻る' : '相手が去る')
      })
    }
    for (const id of [2, 5]) {
      if (!msgDeleted(id) && !deleted && x.s.access === 'in') {
        // 返信の列・編集の欄を開いている時は、消える形（行き場の記録）が出やすいようにする。
        add(`ほかの人が ${id} を消す`, (id === 2 ? readSlot(USER, composeSlot({ conversationId: 7, parentId: 2 })).items.length > 0 : editIdNow() === 5) ? 6 : 0.4, async () => {
          // 送って届いた字は、ほかの人がそのメッセージを消せば、なくなる（Q-687）。
          const sent = marksIn(x.w.find(id)?.body ?? '')
          x.w.deleteExt(id)
          parentDeleted.add(id)
          await notify()
          log.push(`ほかの人が ${id} を消す`)
          return sent
        })
      }
    }
    add('一覧を読み直す', 2, async () => {
      await act(async () => void (await returnToTab()))
      await later(900)
      log.push('タブに戻る')
    })
    add('読み込み直し', 0.8, async () => {
      flights.splice(0).forEach((f) => (f.dead = true))
      savingNames.clear()
      savingMarks.clear()
      windows.splice(0)
      await reloadHere()
      saw('読み込み直し')
      log.push('読み込み直し')
    })
    add('ログインが切れる', 0.35, async () => {
      x.w.me = null
      await act(async () => void (await returnToTab()))
      await flush(10)
      await later(600)
      flights.splice(0).forEach((f) => (f.dead = true))
      savingNames.clear()
      savingMarks.clear()
      log.push('ログインが切れる')
    })
    if (!counted) {
      add('ほかのタブでログアウト（数える）', 0.8, async () => {
        countLogout()
        counted = true
        quiet = true
        oldRefused = [...look().rows].filter(([, s]) => s === 'refused').map(([n]) => n)
        saw('知らないログアウト')
        log.push('ほかのタブでログアウト（まだ知らない）')
      })
    } else {
      add('ログアウトを知る', 2, async () => {
        x.w.me = null
        flights.splice(0).forEach((f) => (f.dead = true))
        savingNames.clear()
        savingMarks.clear()
        await tellLogout()
        await flush(10)
        await later(600)
        log.push('ログアウトを知る')
      })
    }
    return out
  }

  await start()
  for (let step = 0; step < STEPS; step += 1) {
    const list = actions()
    const total = list.reduce((sum, [, w]) => sum + w, 0)
    let r = next() * total
    const chosen = list.find(([, w]) => (r -= w) < 0) ?? (list[list.length - 1] as Act)
    if (!['ほかのタブでログアウト（数える）', 'ログアウトを知る'].includes(chosen[0])) {
      quiet = false
    }
    const before = counted ? look() : null
    const wasQuiet = quiet
    const gone = await chosen[2]()
    await flush(6)
    if (counted && !hasUnknownLogout(USER)) {
      learned(before as Where, wasQuiet)
      // 知った出来事で消えた物は、上で表から外した。
    }
    check(gone)
  }

  // ---- 最後：全部の返事を届け、つなぎ直して、全部の名前が出ることを見る（②） ----
  if (onLogin()) {
    x.w.me = { id: 1, display_name: '山田 太郎', login_id: 'taro' } as never
    await loginAgain()
    log.push('入り直した')
  }
  if (counted) {
    const before = look()
    act(() => void consumeLogoutMark(USER))
    await later(600)
    learned(before, false)
    if (onLogin()) {
      return
    }
  }
  for (const f of flights.splice(0)) {
    f.done(Promise.resolve(json(500, { code: 'internal', message: 'x' })))
  }
  savingNames.clear()
  savingMarks.clear()
  for (let i = 0; i < 40; i += 1) {
    const u = FakeXHR.instances.find((v) => !v.done && !v.aborted)
    if (u === undefined) {
      break
    }
    const c = closed()
    if (c === null) {
      u.respond(500, { code: 'internal', message: 'x' })
    } else {
      u.respond(c[0], c[1])
    }
    await flush(8)
  }
  lineBack()
  await later(1200)
  await act(async () => void (await returnToTab()))
  await later(1200)
  log.push('最後の届け')
  check(none)
  // ⑤ 書ける会話に、「入っていません」の理由が残っていない。
  if (closed() === null) {
    await goTo('/w/3/c/7')
    await later(900)
    expect([...document.querySelectorAll('.composer')].map((c) => c.textContent).join(), where('⑤ 入っているのに理由が残っている')).not.toContain(GONE_TEXT)
  }
  await seen()

  async function seen() {
    const shownNow = () => (document.body.textContent ?? '') + [...document.querySelectorAll('[aria-label],img[alt]')].map((e) => `${e.getAttribute('aria-label') ?? ''}|${e.getAttribute('alt') ?? ''}`).join('|')
    const found = new Set<string>()
    const collect = () => [...alive.keys()].forEach((n) => shownNow().includes(n) && found.add(n))
    await goTo('/w/3/c/8')
    await later(900)
    collect()
    await goTo('/w/3/c/7')
    await later(900)
    collect()
    // 返信の欄に物が残っているスレッドは、全部開いて見る（送って増えたメッセージのスレッドもある）。
    const parents = [...look().kept.values()].flatMap((p) => /(?:入れ物|途中だった) 7\/(\d+)|"conversationId":7,"parentId":(\d+)/.exec(p[0] ?? '')?.slice(1).filter(Boolean).map(Number) ?? [])
    for (const id of new Set([...THREADS, ...parents])) {
      await goTo(`/w/3/c/7?thread=${id}`)
      await later(900)
      const b = [...document.querySelectorAll<HTMLElement>('ol[aria-label="メッセージの一覧"] > li')].find((li) => (x.w.find(id)?.body ?? '') !== '' && (li.textContent ?? '').includes(x.w.find(id)?.body ?? ''))
      const reply = b === undefined ? undefined : [...b.querySelectorAll<HTMLElement>('button')].find((e) => /返信/.test(e.getAttribute('aria-label') ?? e.textContent ?? ''))
      if (reply !== undefined && document.querySelector('.ws-thread') === null) {
        await press(reply)
        await later(900)
      }
      collect()
    }
    // 参加していない公開は、手がかりの 1 文だけ（I1 の例外）。抜けた知らせを閉じた分は、後半（R17）。
    if (isPublic && !joined) {
      return
    }
    const missing = [...alive.keys()].filter((n) => !found.has(n))
    const at = look()
    // 見回り（段 9）がない間は、開けない会話の名前は、知らせが出ていなくてもよい。書ける会話では、必ず出る。
    if (closed() === null) {
      const lostSight = missing.filter((n) => {
        const place = at.kept.get(n)?.[0] ?? ''
        // 編集の欄は、その編集が続いている時だけ開く。別のメッセージの編集に替わった入れ物は、次に編集した時に出る。
        return !isEditPlace(place)
      })
      expect(lostSight, where(`② 画面のどこにも出ない：${lostSight.map((n) => `${n}（${at.kept.get(n)?.join()}）`).join('、')}`)).toEqual([])
      if (found.size > 0) {
        saw('最後に名前が画面に出た')
      }
    }
  }
}

describe('混ぜるテスト（L-11 の前半）', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => SEED_FROM + i))('種 %i', async (seed) => {
    resetTabGuard()
    await run(seed)
  })
  afterAll(() => {
    process.stdout.write(`混ぜるテストが入った状態の回数 ${JSON.stringify(looked)}\n`)
  })
  it('見たい状態に、1 回は入っている', () => {
    expect(Object.entries(looked).filter(([, n]) => n === 0).map(([k]) => k)).toEqual([])
  })
})
