import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readMessageDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { reopenUser } from './lib/tabGuard.ts'
import { announceLogout, receiveLogout } from './lib/tabMemory.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { NOT_JOINED_MESSAGE, SENT_THEN_DELETED_MESSAGE } from './lib/sendReasons.ts'
import { ch, connect, push, type Handler } from './test/editWorld.tsx'
import { browserPush, json, renderApp } from './test/helpers.tsx'
import { J, down, makeJumpWorld, mainIds, notFound404, queryMainButton, queryThreadButton, replyIds } from './test/jumpWorld.tsx'
import { THIN_NAME, closeButton, findMainBox, findReplyBox, jiroUser, noticeOf, rep, settle, taroUser, threadColumn, tmk, trange, type TMsg } from './test/threadWorld.tsx'

// 1 本に 2 秒ほどかかる。PC が混むと、ふつうの上限（5 秒）を超える。1 本が打ち切られると、続きが裏で動いて次のテストと重なり、
// 残り全部（250 本）が落ちた（2026-12-29）。
vi.setConfig({ testTimeout: 20000 })

// 送信の返事が遅れた時（L-138）・届いていた文の送り直しが断られた時（L-139）・入り直したのに理由が残る時（L-140）。
// 表は docs/matrix-late-answers.md。テストの名前の終わり（m-D/C3 など）は、その表のマス。
// m＝会話の本流、t＝スレッドの列。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

type Place = 'm' | 't'
const POST = 'POST /api/workspaces/3/conversations/7/messages'
const WS = /^GET \/api\/workspaces\/3$/
const TEXT = '送った文'
const EDITED = '直した文'
const HOME = { m: '/w/3/c/7', t: '/w/3/c/7?thread=1' }
const MIDDLE = { m: '/w/3/c/7?at=20', t: '/w/3/c/7?thread=1&thread_at=20' }
const LIST = {
  m: /^GET \/api\/workspaces\/3\/conversations\/7\/messages$/,
  t: /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/1\/replies$/,
}
const AFTER = {
  m: /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?after=/,
  t: /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/1\/replies\?after=/,
}

const box = (place: Place) => (place === 'm' ? findMainBox() : findReplyBox())
const scope = (place: Place) => (place === 'm' ? within(document.body) : within(threadColumn()))
const draftPlace = (place: Place) => (place === 'm' ? 7 : { conversationId: 7, parentId: 1 })
const idsOf = (place: Place) => (place === 'm' ? mainIds() : replyIds())

// 自分の文の前に、読み終えられる分が 60 件ある会話。通し番号は、本物と同じく会話で 1 つ（スレッドは、親が 1、返信が 2〜61）。
function world(place: Place, count = 60, oneSeq = true) {
  const messages =
    place === 'm'
      ? trange(1, count).map((m) => ({ ...m, user: jiroUser }))
      : [tmk(1, { user: jiroUser }), ...Array.from({ length: count }, (_, i) => rep(1002 + i, 1, { seq: i + 2 }))]
  const w = makeJumpWorld({ messages, oneSeq, channels: [ch(9, 'general', { general: true }), ch(7, 'dev'), ch(8, 'random')] })
  const own = { id: place === 'm' ? count + 1 : 1002 + count, seq: place === 'm' ? count + 1 : count + 2 }
  const waits: ((r: () => Response | Promise<Response>) => void)[] = []
  const row = () => w.base.find(own.id) as TMsg
  // 次の番号は、返事に番号を付けない設定（oneSeq が false）でも、会話の全部の行から決める。
  const topSeq = () => Math.max(0, ...w.base.msgs.map((m) => m.seq))
  const bump = (m: TMsg) => {
    w.base.lastChange += 1
    m.change_seq = w.base.lastChange
  }
  // ほかの人の文を、最後に n 件足す。
  const addOthers = (n: number) => {
    for (let i = 0; i < n; i++) {
      const seq = topSeq() + 1
      if (place === 'm') {
        w.base.msgs.push(tmk(seq, { user: jiroUser }))
      } else {
        const r = rep(1000 + seq, 1, { seq })
        bump(r)
        w.base.msgs.push(r)
        ;(w.base.find(1) as TMsg).change_seq = w.base.lastChange
      }
    }
  }
  let first: unknown = null
  const store = (body: unknown) => {
    const b = body as { body: string; client_key: string }
    if (w.base.msgs.some((m) => m.client_key === b.client_key)) {
      return
    }
    // 送る前に、ほかの人の文が入っていたら、その次の番号になる。
    const seq = topSeq() + 1
    Object.assign(own, { id: place === 'm' ? seq : 1000 + seq, seq })
    const m =
      place === 'm'
        ? tmk(own.seq, { body: b.body, user: taroUser, client_key: b.client_key })
        : rep(own.id, 1, { body: b.body, user: taroUser, client_key: b.client_key, seq: own.seq })
    if (place === 't') {
      bump(m)
      ;(w.base.find(1) as TMsg).change_seq = w.base.lastChange
    }
    w.base.msgs.push(m)
    first = { ...m, reactions: [], reply_count: 0, last_reply_at: null }
  }
  return {
    w,
    own,
    row,
    bump,
    addOthers,
    store,
    user: userEvent.setup(),
    tries: () => waits.length,
    // 送信を受けて、文を入れ、返事だけ止める。
    holdPost: () => {
      const on: Handler = (body) => {
        store(body)
        return new Promise<Response>((resolve) => waits.push((r) => resolve(r())))
      }
      w.base.on(POST, on)
    },
    // 止めてある返事を、文を入れた瞬間の形で返す。
    answer: async () => {
      waits.at(-1)?.(() => json(201, { message: first as object }))
      await settle(250)
    },
    release: async (r: () => Response) => {
      waits.at(-1)?.(r)
      await settle(300)
    },
    posts: () => w.base.posts(),
    // 変わった・新しく入った、の知らせ。
    notify: async () => {
      push(noticeOf(w.base))
      push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: w.topSeq() })
      await settle(300)
    },
  }
}
type World = ReturnType<typeof world>

async function open(place: Place, path = HOME[place]) {
  renderApp(path)
  await box(place)
  await connect()
  await settle()
}

async function send(place: Place, user: World['user'], text = TEXT) {
  fireEvent.change(await box(place), { target: { value: text } })
  await user.click(scope(place).getByRole('button', { name: '送信' }))
  await settle(150)
}

async function leave() {
  await browserPush('/w/3/c/8')
  await settle()
}

async function back(place: Place, path = HOME[place]) {
  await browserPush(path)
  await box(place)
  await settle(200)
}

// 上にある「古い分を読む」を、なくなるまで押す。
async function loadAll(place: Place, user: World['user']) {
  for (let i = 0; i < 6; i++) {
    const b = place === 'm' ? queryMainButton(J.OLDER) : queryThreadButton(J.OLDER)
    if (b === null) {
      return
    }
    await user.click(b)
    await settle(150)
  }
}

// 画面が、サーバーの今と同じか（守1・守2）。古い分も全部読んだあとに、行の番号と、自分の文の形をくらべる。
async function expectSameAsServer(s: World, place: Place) {
  await loadAll(place, s.user)
  const parentId = place === 'm' ? null : 1
  const live = s.w.base.msgs.filter((m) => m.parent_id === parentId && (!m.deleted || s.w.base.liveReplies(m.id).length > 0))
  const tomb = live.filter((m) => m.deleted).map((m) => m.id)
  expect(idsOf(place).filter((id) => !tomb.includes(id))).toEqual(live.map((m) => m.id).filter((id) => !tomb.includes(id)).sort((a, b) => a - b))
  const mine = s.row()
  const col = scope(place)
  expect(col.queryAllByText(TEXT)).toHaveLength(!mine.deleted && mine.body === TEXT ? 1 : 0)
  if (!mine.deleted) {
    expect(col.queryAllByRole('button', { name: '👍 1 人' })).toHaveLength(((mine as { reactions?: unknown[] }).reactions ?? []).length)
    if (place === 'm') {
      expect(col.queryAllByRole('button', { name: /[0-9] 件/ })).toHaveLength(s.w.base.liveReplies(mine.id).length > 0 ? 1 : 0)
    }
  }
  expect(col.queryAllByText(EDITED)).toHaveLength(!mine.deleted && mine.body === EDITED ? 1 : 0)
  // 薄い文も理由も残らず、次の文を書ける。
  expect(col.queryByRole('listitem', { name: THIN_NAME })).toBeNull()
  expect(col.queryByText(/送れませんでした/)).toBeNull()
  expect(await box(place)).toHaveValue('')
  expect(await box(place)).not.toHaveAttribute('readonly')
  expect(readMessageDraft(1, draftPlace(place)).pending).toBeNull()
}

// ---- 表 A：遅れて届いた「送れた」の返事 ----

type Change = 'N' | 'D' | 'U' | 'R' | 'F' | 'T' | 'E'
type When = 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C6' | 'C7'
const CHANGES: Record<Place, Change[]> = { m: ['N', 'D', 'U', 'R', 'F', 'T', 'E'], t: ['N', 'D', 'U', 'R', 'F'] }
const WHENS: When[] = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7']
// 直す前のコードで落ちたマス。
const A_FIX = new Set(['m-D/C3', 'm-U/C3', 'm-R/C3', 'm-F/C3', 'm-T/C3', 'm-E/C3', 't-D/C3', 't-U/C3', 't-R/C3', 't-F/C3'])

function react(s: World) {
  s.bump(s.row())
  Object.assign(s.row(), { reactions: [{ emoji: '👍', count: 1, mine: false, users: [jiroUser] }] })
}

function applyChange(s: World, change: Change) {
  const m = s.row()
  if (change === 'D') {
    s.w.base.deleteExt(m.id)
  } else if (change === 'U') {
    s.w.base.editExt(m.id, EDITED)
  } else if (change === 'R') {
    react(s)
  } else if (change === 'F') {
    s.addOthers(51)
  } else if (change === 'E') {
    s.w.base.replyExt(m.id, '付いた返信')
    ;(s.w.base.msgs.at(-1) as TMsg).seq = s.own.seq + 1
  } else if (change === 'T') {
    s.w.base.replyExt(m.id, '残る返信')
    ;(s.w.base.msgs.at(-1) as TMsg).seq = s.own.seq + 1
    s.w.base.deleteExt(m.id)
  }
}

async function runA(place: Place, change: Change, when: When) {
  const s = world(place)
  s.holdPost()
  await open(place)
  await send(place, s.user)
  expect(s.tries()).toBe(1)
  if (when === 'C6' || when === 'C7') {
    applyChange(s, change)
    if (when === 'C6') {
      await s.notify()
      await s.answer()
    } else {
      await s.answer()
      await s.notify()
    }
  } else {
    await leave()
    applyChange(s, change)
    if (when === 'C1') {
      await s.answer()
      await back(place)
    } else if (when === 'C2') {
      const held = s.w.hold(LIST[place])
      await browserPush(HOME[place])
      await waitFor(() => expect(held.held.count).toBe(1))
      await s.answer()
      held.open()
      await settle(250)
    } else if (when === 'C5') {
      s.w.when(LIST[place], down, 1)
      await browserPush(HOME[place])
      expect(await scope(place).findByRole('button', { name: J.RETRY })).toBeInTheDocument()
      await s.answer()
    } else {
      await back(place, when === 'C4' ? MIDDLE[place] : HOME[place])
      await s.answer()
    }
  }
  await settle(200)
  if (change === 'R') {
    expect(scope(place).getByRole('button', { name: '👍 1 人' })).toBeInTheDocument()
  }
  if (change === 'E') {
    expect(screen.getByRole('button', { name: /1 件/ })).toBeInTheDocument()
  }
  if (change === 'T') {
    expect(screen.getByText('このメッセージは削除されました')).toBeInTheDocument()
  }
  await expectSameAsServer(s, place)
}

// ---- 表 B：送信が断られた ----

type Refusal = 'B1' | 'B2' | 'B3' | 'B4' | 'B5'
type Try = 'P1' | 'P2' | 'P3' | 'P4' | 'P5'
// 結果：片づく（文も理由も残らない）・理由（文は戻らず、「届いたあとに削除されました」を覚える）・印（断られた印と理由が付いて、薄い文が残る。「入力欄に戻す」で戻せる。L-204）・残す（印なしで、薄い文と合言葉が残る）。
type Left = '片づく' | '理由' | '印' | '残す'
const REFUSALS: Record<Refusal, { status: number; code: string }> = {
  B1: { status: 403, code: 'not_joined' },
  B2: { status: 404, code: 'not_found' },
  B3: { status: 410, code: 'channel_deleted' },
  B4: { status: 401, code: 'unauthenticated' },
  B5: { status: 409, code: 'user_changed' },
}
const TABLE_B: Record<Refusal, Record<Try, Left>> = {
  B1: { P1: '片づく', P2: '印', P3: '理由', P4: '印', P5: '片づく' },
  B2: { P1: '片づく', P2: '印', P3: '理由', P4: '印', P5: '片づく' },
  B3: { P1: '印', P2: '印', P3: '印', P4: '印', P5: '印' },
  // P5：戻って開いた一覧に、届いた文が出るので、薄い文と入れかわる。
  B4: { P1: '残す', P2: '残す', P3: '残す', P4: '印', P5: '片づく' },
  // P5：戻って開いた一覧に、届いた文が出るので、薄い文と入れかわる。
  B5: { P1: '残す', P2: '残す', P3: '残す', P4: '印', P5: '片づく' },
}

const NOT_FOUND = 'この会話は見つかりません。送れませんでした。'
const resendButton = (place: Place) => scope(place).findByRole('button', { name: 'もう一度送る' })
// 断られた文を、「入力欄に戻す」で戻す（L-204）。
async function putBack(place: Place, user: World['user']) {
  await user.click(await scope(place).findByRole('button', { name: '入力欄に戻す' }))
  await settle(50)
  expect(await box(place)).toHaveValue(TEXT)
}

// サーバーの断り。届いた送信なら、入っていない・見つからないの断りに「届いている」「消されている」の印が付く（K2）。
// out：本当に出て行ったあとの一覧にする（決めないときは、断りのあとすぐ入り直していて、一覧では入っている）。
function refuse(s: World, kind: Refusal, opts: { mark?: boolean; out?: boolean } = {}) {
  const { status, code } = REFUSALS[kind]
  const arrived = s.w.base.find(s.own.id)
  const mark = opts.mark !== false && arrived !== undefined && (kind === 'B1' || kind === 'B2')
  if (opts.out === true) {
    if (kind === 'B1') {
      Object.assign(s.w.base.channels.find((c) => c.id === 7) as object, { joined: false })
    } else if (kind === 'B2') {
      s.w.base.channels = s.w.base.channels.filter((c) => c.id !== 7)
      s.w.when(/^GET \/api\/workspaces\/3\/conversations\/7\/messages/, () => (s.w.base.channels.some((c) => c.id === 7) ? (undefined as unknown as Response) : (notFound404(undefined) as Response)))
    } else if (kind === 'B3') {
      s.w.base.removeChannel(7)
    }
  }
  return json(status, { code, message: 'x', ...(mark ? { delivered: true, ...(arrived.deleted === true ? { deleted: true } : {}) } : {}) })
}

// 送った文が、画面のどこか（行・薄い文・入力欄・知らせの枠）にいくつ出ているか。
const shownAnywhere = () =>
  screen.queryAllByText(TEXT, { ignore: 'textarea' }).length + [...document.querySelectorAll('textarea')].filter((t) => t.value.includes(TEXT)).length

async function runB(place: Place, kind: Refusal, tryKind: Try) {
  const s = world(place)
  if (kind === 'B2') {
    // 一覧から消えるのは、非公開のチャンネル。
    Object.assign(s.w.base.channels.find((c) => c.id === 7) as object, { is_private: true })
  }
  const no = () => refuse(s, kind, { out: true })
  if (tryKind !== 'P4') {
    const lose: Handler = (body) => {
      if (tryKind !== 'P2') {
        s.store(body)
      }
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    s.w.base.on(POST, lose)
  } else {
    s.w.base.on(POST, no)
  }
  await open(place)
  await send(place, s.user)
  if (tryKind !== 'P4') {
    await resendButton(place)
    if (tryKind === 'P3') {
      s.w.base.deleteExt(s.own.id)
    }
    if (tryKind === 'P5') {
      s.holdPost()
      await s.user.click(await resendButton(place))
      await waitFor(() => expect(s.tries()).toBe(1))
      await leave()
      await s.release(no)
      if (kind !== 'B2' && kind !== 'B3') {
        await browserPush(HOME[place])
      }
    } else {
      s.w.base.on(POST, no)
      await s.user.click(await resendButton(place))
    }
  }
  await settle(400)
  const draft = readMessageDraft(1, draftPlace(place))
  const got: Left =
    draft.pending !== null ? (draft.pending.refused === undefined ? '残す' : '印') : draft.returnedError === SENT_THEN_DELETED_MESSAGE ? '理由' : '片づく'
  expect(got).toBe(TABLE_B[kind][tryKind])
  // 覚えだけでなく、画面もそうなっているか。
  const thin = within(document.body).queryByRole('listitem', { name: THIN_NAME })
  if (got === '残す') {
    expect(draft.pending?.clientKey).toBe(s.posts()[0]?.client_key)
    expect(thin).not.toBeNull()
    expect(await resendButton(place)).toBeInTheDocument()
    expect(await box(place)).toHaveValue('')
    return
  }
  if (got === '印') {
    expect(draft.body).toBe('')
    if (kind === 'B1') {
      // 入っていない間は入力欄がない。入り直すと、「入力欄に戻す」が押せる。
      expect(draft.pending?.refused?.reason).toBe(NOT_JOINED_MESSAGE)
      expect(screen.getAllByRole('button', { name: J.JOIN }).length).toBeGreaterThan(0)
      Object.assign(s.w.base.channels.find((c) => c.id === 7) as object, { joined: true })
      push({ type: 'channels', workspace_id: 3 })
      await settle(400)
    }
    if (kind === 'B2' || kind === 'B3') {
      // 会話ごと見えなくなった。文は知らせの枠に出る。
      expect(shownAnywhere()).toBe(1)
    } else {
      // ログイン切れ・人ちがいも、同じ人がログインしていると確かめ直した時に、理由は消えている（Q-884）。
      expect(thin).not.toBeNull()
      expect(scope(place).queryAllByText(/送れませんでした./)).toHaveLength(0)
      expect(await resendButton(place)).toBeInTheDocument()
      await putBack(place, s.user)
    }
    return
  }
  expect(thin).toBeNull()
  if (got === '理由') {
    expect(shownAnywhere()).toBe(0)
    if (kind === 'B2') {
      expect(screen.queryAllByRole('link', { name: /dev/ })).toHaveLength(0)
    }
    // 入り直して開くと、理由が画面に出る（黙って消さない）。
    s.w.base.channels = [...s.w.base.channels.filter((c) => c.id !== 7), { ...ch(7, 'dev'), is_private: kind === 'B2' }]
    push({ type: 'channels', workspace_id: 3 })
    await settle(300)
    await browserPush(HOME[place])
    await settle(300)
    expect(scope(place).getByText(SENT_THEN_DELETED_MESSAGE)).toBeInTheDocument()
    expect(await box(place)).toHaveValue('')
    return
  }
  // 片づく：文は、入力欄にも枠にも出ない。読める会話なら、行が 1 つ出る。
  expect(draft.body).toBe('')
  expect(draft.returnedError ?? '').toBe('')
  expect(shownAnywhere()).toBe(kind === 'B2' ? 0 : 1)
  if (kind === 'B2') {
    // 一覧を読み直して、外された会話が消えている。
    expect(screen.queryAllByRole('link', { name: /dev/ })).toHaveLength(0)
  }
  if (kind === 'B1') {
    expect(screen.getAllByRole('button', { name: J.JOIN }).length).toBeGreaterThan(0)
  }
}

describe('表 A：遅れて届いた「送れた」の返事', () => {
  for (const place of ['m', 't'] as const) {
    for (const change of CHANGES[place]) {
      for (const when of WHENS) {
        const id = `${place}-${change}/${when}`
        it(`${A_FIX.has(id) ? '直す' : '前から'}：/${id}`, () => runA(place, change, when))
      }
    }
  }
})

describe('表 B：送信が断られた', () => {
  for (const place of ['m', 't'] as const) {
    for (const kind of Object.keys(TABLE_B) as Refusal[]) {
      for (const tryKind of Object.keys(TABLE_B[kind]) as Try[]) {
        it(`${TABLE_B[kind][tryKind]}：/${place}-${kind}/${tryKind}`, () => runB(place, kind, tryKind))
      }
    }
  }
})

describe('行ごとの場面', () => {
  // 新しい分を 2 回に分けて読む途中（1 回目が一覧に入り、2 回目を待っている）に、返事が届く。
  it.each([
    ['m', '直された', 'G1'],
    ['t', '直された', 'G2'],
    ['m', '消された', 'G3'],
    ['t', '消された', 'G4'],
  ] as const)('%s：新しい分を読んでいる途中に、%s文の古い返事が届く：/%s', async (place, how, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    if (how === '直された') {
      s.w.base.editExt(s.own.id, EDITED)
    } else {
      s.w.base.deleteExt(s.own.id)
    }
    s.addOthers(60)
    let cut = true
    // スレッドは、変わった分を読めないと新しい分を読まないので、本流だけ止める。
    if (place === 'm') {
      s.w.when(/changed_after=/, () => (cut ? Promise.reject(new TypeError('Failed to fetch')) : (undefined as unknown as Response)))
    }
    let n = 0
    let openSecond: () => void = () => {}
    s.w.when(AFTER[place], async () => {
      if (n++ === 1) {
        await new Promise<void>((resolve) => (openSecond = resolve))
      }
      return undefined as unknown as Response
    })
    await s.notify()
    await waitFor(() => expect(n).toBe(2))
    await s.answer()
    expect(scope(place).queryByText(TEXT)).toBeNull()
    cut = false
    openSecond()
    await settle(400)
    await s.notify()
    await expectSameAsServer(s, place)
  })

  it.each([
    ['N', 'Q1'],
    ['D', 'Q2'],
    ['U', 'Q3'],
    ['F', 'Q4'],
  ] as const)('同じ会話でスレッドだけを閉じている間に、返事が届く（%s）：開き直すと今の形：/%s', async (change, _row) => {
    const s = world('t')
    s.holdPost()
    await open('t')
    await send('t', s.user)
    await s.user.click(closeButton())
    await settle()
    applyChange(s, change)
    await s.answer()
    await back('t')
    await expectSameAsServer(s, 't')
  })

  it('途中から最新を読み直している間に、消された文の返事が届く：消えたまま：/Q5', async () => {
    const s = world('m')
    s.holdPost()
    await open('m')
    await send('m', s.user)
    await leave()
    s.w.base.deleteExt(s.own.id)
    await back('m', MIDDLE.m)
    const held = s.w.hold(LIST.m)
    await s.user.click(queryMainButton(J.LATEST) as HTMLElement)
    await waitFor(() => expect(held.held.count).toBe(1))
    await s.answer()
    held.open()
    await settle(400)
    await expectSameAsServer(s, 'm')
  })

  it.each([
    ['m', 'Q6'],
    ['t', 'Q7'],
  ] as const)('%s：自分の文しかない所で消され、0 件になったあとに返事が届く：0 件のまま：/%s', async (place, _row) => {
    const s = world(place, 0)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    await leave()
    s.w.base.deleteExt(s.own.id)
    await back(place)
    await s.answer()
    await expectSameAsServer(s, place)
  })

  const relogin = () => {
    announceLogout(1)
    receiveLogout(1)
    reopenUser(1)
  }
  it.each([
    ['m', 'Q8'],
    ['t', 'Q9'],
  ] as const)('%s：返事を待つ間に、ほかのタブでログアウトして同じ人が入り直した。消された文の返事が届く：消えたまま：/%s', async (place, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    await leave()
    s.w.base.deleteExt(s.own.id)
    await back(place)
    relogin()
    await s.answer()
    await expectSameAsServer(s, place)
  })

  // 届いたが返事がなく、「もう一度送る」の返事を待っている。
  const resending = async (place: Place) => {
    const s = world(place)
    s.w.base.on(POST, (body) => {
      s.store(body)
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await open(place)
    await send(place, s.user)
    await resendButton(place)
    s.holdPost()
    await s.user.click(await resendButton(place))
    await waitFor(() => expect(s.tries()).toBe(1))
    return s
  }

  it.each([
    ['m', 'O3'],
    ['t', 'O33'],
  ] as const)('%s：「もう一度送る」の間に、ほかのタブでログアウトして入り直した。「届いている」の断りが返る：片づく：/%s', async (place, _row) => {
    const s = await resending(place)
    relogin()
    await s.release(() => refuse(s, 'B1'))
    await expectSameAsServer(s, place)
    expect(readMessageDraft(1, draftPlace(place)).body).toBe('')
  })

  it('スレッドを閉じている間に「届いている」の断りが返る：開き直すと片づいている：/O4', async () => {
    const s = await resending('t')
    await s.user.click(closeButton())
    await settle()
    await s.release(() => refuse(s, 'B1'))
    expect(readMessageDraft(1, draftPlace('t'))).toMatchObject({ body: '', pending: null })
    await back('t')
    await expectSameAsServer(s, 't')
  })

  it.each([
    ['m', 'O5'],
    ['t', 'O34'],
  ] as const)('%s：添付つきの送り直しに「届いている」の断りが返る：文も添付も入力欄に戻さず、サーバーの添付も消さない：/%s', async (place, _row) => {
    const s = world(place)
    const key = 'k'.repeat(20)
    s.store({ body: TEXT, client_key: key })
    // 一覧の読みでは、まだ出てこない（届いたと分かる前に押す）。
    const kept = s.w.base.msgs.pop() as TMsg
    const attachments = [{ id: 9, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: 'a.png', width: 10, height: 10 }]
    writeMessageDraft(1, draftPlace(place), { body: '', pending: { body: TEXT, clientKey: key, attachments: attachments as never } })
    await open(place)
    s.w.base.msgs.push(kept)
    s.w.base.on(POST, () => refuse(s, 'B1'))
    await s.user.click(await resendButton(place))
    await settle(400)
    expect(screen.queryByText('a.png')).toBeNull()
    expect(s.w.count(/attachments\/9\/delete/)).toBe(0)
    await expectSameAsServer(s, place)
  })

  it.each([
    ['B4', 'm', 'O6'],
    ['B4', 't', 'O7'],
    ['B5', 'm', 'O8'],
    ['B5', 't', 'O9'],
  ] as const)('%s・%s：届いていた文の送り直しが断られたあと、読み込み直す：合言葉が残っていて、届いた文と結び付き、1 つだけ出る：/%s', async (kind, place, _row) => {
    const s = world(place)
    s.w.base.on(POST, (body) => {
      s.store(body)
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await open(place)
    await send(place, s.user)
    s.w.base.on(POST, () => refuse(s, kind))
    await s.user.click(await resendButton(place))
    await settle(300)
    // 届いた文が一覧に出る前（知らせも読み直しもない）に、ログインし直して開く形。一覧の読みは、古い中身を返す。
    cleanup()
    resetOutboxInFlight()
    const held = s.w.hold(LIST[place])
    renderApp(HOME[place])
    await waitFor(() => expect(held.held.count).toBe(1))
    const pending = readMessageDraft(1, draftPlace(place)).pending
    expect(pending?.clientKey).toBe(s.posts()[0]?.client_key)
    held.open()
    await settle(400)
    await expectSameAsServer(s, place)
  })

  it.each([
    ['B4', 'm', 'O10'],
    ['B5', 'm', 'O11'],
    ['B4', 't', 'O35'],
    ['B5', 't', 'O36'],
  ] as const)('%s・%s：届いていない文の送り直しが断られ、入り直してまた押す：同じ合言葉で送り、1 つだけ入る：/%s', async (kind, place, _row) => {
    const s = world(place)
    s.w.base.on(POST, () => Promise.reject(new TypeError('Failed to fetch')))
    await open(place)
    await send(place, s.user)
    s.w.base.on(POST, () => refuse(s, kind))
    await s.user.click(await resendButton(place))
    await settle(300)
    relogin()
    await settle()
    s.holdPost()
    await s.user.click(await resendButton(place))
    await waitFor(() => expect(s.tries()).toBe(1))
    await s.answer()
    const keys = s.posts().map((b) => b.client_key)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1)
    await expectSameAsServer(s, place)
  })

  it('断りに「届いている」の印がない（前の版のサーバー）：断られた文として残し、理由を出す：/O1', async () => {
    const s = world('m')
    s.w.base.on(POST, (body) => {
      s.store(body)
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await open('m')
    await send('m', s.user)
    s.w.base.on(POST, () => refuse(s, 'B1', { mark: false, out: true }))
    await s.user.click(await resendButton('m'))
    await settle(300)
    expect(readMessageDraft(1, 7)).toMatchObject({ body: '', pending: { body: TEXT, refused: { canResend: true, reason: NOT_JOINED_MESSAGE } } })
  })

  it.each([
    ['m', 'O2'],
    ['t', 'O32'],
  ] as const)('%s：途中を出している間に「届いている」の断りが返る：最新を読み直して、届いた文を見せる：/%s', async (place, _row) => {
    const s = world(place)
    await open(place, MIDDLE[place])
    s.w.base.on(POST, (body) => {
      s.store(body)
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await send(place, s.user)
    s.w.base.on(POST, () => refuse(s, 'B1'))
    await s.user.click(await resendButton(place))
    await settle(400)
    await expectSameAsServer(s, place)
  })

  // ---- L-140：理由が残る ----
  const joinedWorld = (place: Place) => {
    const s = world(place)
    s.w.base.on(POST, () => refuse(s, 'B1'))
    return s
  }
  const channel = (s: World) => s.w.base.channels.find((c) => c.id === 7) as { joined: boolean }
  // 覚えてある理由（入力欄のものか、薄い文の印のもの）。
  const reasonOf = (place: Place) => {
    const draft = readMessageDraft(1, draftPlace(place))
    return draft.returnedError ?? draft.pending?.refused?.reason
  }

  it.each([
    ['m', 'J1'],
    ['t', 'J2'],
  ] as const)('%s：断られ、読み直した一覧では、もう入っている：理由を消し、文は残す：/%s', async (place, _row) => {
    const s = joinedWorld(place)
    await open(place)
    await send(place, s.user)
    await settle(400)
    expect(scope(place).queryByText(NOT_JOINED_MESSAGE)).toBeNull()
    expect(reasonOf(place)).toBeUndefined()
    await putBack(place, s.user)
  })

  it('断られたあと、読み直した一覧でも入っていない：理由は残る：/J3', async () => {
    const s = joinedWorld('m')
    await open('m')
    channel(s).joined = false
    await send('m', s.user)
    await settle(400)
    expect(reasonOf('m')).toBe(NOT_JOINED_MESSAGE)
    expect(screen.getByText(NOT_JOINED_MESSAGE)).toBeInTheDocument()
    // そのあと、別のタブで入り直した。
    channel(s).joined = true
    push({ type: 'channels', workspace_id: 3 })
    await settle(400)
    expect(screen.queryByText(NOT_JOINED_MESSAGE)).toBeNull()
    expect(reasonOf('m')).toBeUndefined()
    await putBack('m', s.user)
  })

  it.each([
    ['m', 'B1', 'J4'],
    ['t', 'B1', 'J18'],
    ['m', 'B2', 'J19'],
    ['t', 'B2', 'J20'],
  ] as const)('%s・%s：断りより前に頼んだ一覧の返事が、断りのあとに届く：その古い一覧では理由を消さない：/%s', async (place, kind, _row) => {
    const s = world(place)
    s.w.base.on(POST, () => refuse(s, kind))
    const reason = kind === 'B1' ? NOT_JOINED_MESSAGE : NOT_FOUND
    await open(place)
    // 抜ける前の一覧（入っている）を、返事だけ止める。
    const old = s.w.hold(WS)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(old.held.count).toBe(1))
    channel(s).joined = false
    // 断りのあとの読み直しも止める。
    const next = s.w.hold(WS)
    await send(place, s.user)
    old.open()
    await settle(300)
    expect(scope(place).getByText(reason)).toBeInTheDocument()
    expect(reasonOf(place)).toBe(reason)
    next.open()
    await settle(300)
    expect(reasonOf(place)).toBe(reason)
  })

  it('別の会話にいる間に断られ、一覧ではもう入っている：戻ると文だけが残る：/J5', async () => {
    const s = world('m')
    s.holdPost()
    await open('m')
    await send('m', s.user)
    await leave()
    s.w.base.msgs.pop()
    await s.release(() => refuse(s, 'B1'))
    await back('m')
    expect(screen.queryByText(NOT_JOINED_MESSAGE)).toBeNull()
    await putBack('m', s.user)
  })

  it('一覧の読み直しが 1 回失敗し、次に読めた：読めた時に理由を消す：/J6', async () => {
    const s = joinedWorld('m')
    await open('m')
    let cut = true
    s.w.when(WS, () => (cut ? Promise.reject(new TypeError('Failed to fetch')) : (undefined as unknown as Response)))
    await send('m', s.user)
    await settle(200)
    expect(screen.getByText(NOT_JOINED_MESSAGE)).toBeInTheDocument()
    cut = false
    push({ type: 'channels', workspace_id: 3 })
    await settle(400)
    expect(screen.queryByText(NOT_JOINED_MESSAGE)).toBeNull()
    await putBack('m', s.user)
  })

  it('入っていないチャンネルの理由・ほかの理由は、一覧を読めても消さない：/J7', async () => {
    const s = world('m')
    ;(s.w.base.channels.find((c) => c.id === 8) as { joined: boolean }).joined = false
    writeMessageDraft(1, 8, { body: 'a', pending: null, returnedError: NOT_JOINED_MESSAGE })
    writeMessageDraft(1, { conversationId: 8, parentId: 1 }, { body: 'a', pending: null, returnedError: NOT_FOUND })
    writeMessageDraft(1, 7, { body: 'b', pending: null, returnedError: 'ほかの理由' })
    writeMessageDraft(1, { conversationId: 7, parentId: 1 }, { body: 'b', pending: null, returnedError: SENT_THEN_DELETED_MESSAGE })
    await open('m')
    const reads = s.w.count(WS)
    push({ type: 'channels', workspace_id: 3 })
    await settle(300)
    expect(s.w.count(WS)).toBeGreaterThan(reads)
    expect(readMessageDraft(1, 8).returnedError).toBe(NOT_JOINED_MESSAGE)
    expect(readMessageDraft(1, { conversationId: 8, parentId: 1 }).returnedError).toBe(NOT_FOUND)
    expect(readMessageDraft(1, { conversationId: 7, parentId: 1 }).returnedError).toBe(SENT_THEN_DELETED_MESSAGE)
    expect(reasonOf('m')).toBe('ほかの理由')
  })

  it('理由が出ているまま「参加する」で入り直した：理由を消し、文は残す：/J8', async () => {
    const s = joinedWorld('m')
    await open('m')
    channel(s).joined = false
    await send('m', s.user)
    await settle(400)
    await s.user.click(await screen.findByRole('button', { name: J.JOIN }))
    await settle(400)
    expect(screen.queryByText(NOT_JOINED_MESSAGE)).toBeNull()
    expect(reasonOf('m')).toBeUndefined()
    await putBack('m', s.user)
  })

  // 非公開チャンネルを外された・ワークスペースをやめたときの理由も、同じ形で残る。
  it.each([
    ['m', 'J9'],
    ['t', 'J10'],
  ] as const)('%s：「この会話は見つかりません」と断られ、読み直した一覧では、もう入っている：理由を消し、文は残す：/%s', async (place, _row) => {
    const s = world(place)
    s.w.base.on(POST, () => refuse(s, 'B2'))
    await open(place)
    await send(place, s.user)
    await settle(400)
    expect(scope(place).queryByText(NOT_FOUND)).toBeNull()
    expect(reasonOf(place)).toBeUndefined()
    await putBack(place, s.user)
  })

  // 届いたが返事がなく、「送れませんでした」が出ている。
  const lost = async (place: Place, count = 60) => {
    const s = world(place, count)
    s.w.base.on(POST, (body) => {
      s.store(body)
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await open(place)
    await send(place, s.user)
    await resendButton(place)
    return s
  }

  it.each([
    ['B4', 'm', 'O12'],
    ['B4', 't', 'O13'],
    ['B5', 'm', 'O14'],
    ['B5', 't', 'O15'],
  ] as const)('%s・%s：送り直しが断られ、画面がそのまま残っている：薄い文を残したまま理由を出し、次に送れたら消す：/%s', async (kind, place, _row) => {
    const s = await lost(place)
    s.w.base.on(POST, () => refuse(s, kind))
    await s.user.click(await resendButton(place))
    await settle(300)
    const reason = kind === 'B4' ? /ログインが切れていたため、送れませんでした/ : /別の人がログインしていたため、送れませんでした/
    expect(scope(place).getByText(reason)).toBeInTheDocument()
    expect(await box(place)).toHaveValue('')
    s.holdPost()
    await s.user.click(await resendButton(place))
    await waitFor(() => expect(s.tries()).toBe(1))
    expect(scope(place).queryByText(reason)).toBeNull()
    await s.answer()
    await expectSameAsServer(s, place)
  })

  it.each([
    ['m', 'O16'],
    ['t', 'O17'],
  ] as const)('%s：送り直しの中身が途中で切れ、「読めません」と断られる：薄い文と合言葉を残す：/%s', async (place, _row) => {
    const s = await lost(place)
    s.w.base.on(POST, () => json(400, { code: 'bad_request', message: '送られた内容を読めません' }))
    await s.user.click(await resendButton(place))
    await settle(300)
    expect(readMessageDraft(1, draftPlace(place)).pending?.clientKey).toBe(s.posts()[0]?.client_key)
    expect(scope(place).getByRole('listitem', { name: THIN_NAME })).toBeInTheDocument()
    expect(await resendButton(place)).toBeInTheDocument()
    expect(await box(place)).toHaveValue('')
    // 何度押しても断られる時に、文をなくさない方法も伝える（Q-693）。
    expect(scope(place).getByText('送れませんでした。送られた内容を読めません。続くときは、「本文をコピー」を押してから「取り消す」を押してください。')).toBeInTheDocument()
  })

  it.each([
    ['m', 'O18'],
    ['t', 'O19'],
  ] as const)('%s：届いていた文が古い分へ流れたあと、「もう一度送る」が成功する：間を残さない：/%s', async (place, _row) => {
    const s = await lost(place)
    await leave()
    s.addOthers(51)
    await back(place)
    s.holdPost()
    await s.user.click(await resendButton(place))
    await waitFor(() => expect(s.tries()).toBe(1))
    await s.answer()
    await expectSameAsServer(s, place)
  })

  it.each([
    ['m', 'O20'],
    ['t', 'O21'],
  ] as const)('%s：一覧を読めなかった画面で、「届いている」の断りが返る：一覧を読み直して、届いた文を見せる：/%s', async (place, _row) => {
    const s = await lost(place)
    await leave()
    s.w.when(LIST[place], down, 1)
    await browserPush(HOME[place])
    expect(await scope(place).findByRole('button', { name: J.RETRY })).toBeInTheDocument()
    s.w.base.on(POST, () => refuse(s, 'B1'))
    await s.user.click(await resendButton(place))
    await settle(500)
    await expectSameAsServer(s, place)
  })

  it.each([
    ['m', 'O22'],
    ['t', 'O37'],
  ] as const)('%s：一覧を読んでいる間に、「届いている」の断りが返る：届いた文が 1 つ出る：/%s', async (place, _row) => {
    const s = await lost(place)
    await leave()
    const held = s.w.hold(LIST[place])
    await browserPush(HOME[place])
    await waitFor(() => expect(held.held.count).toBe(1))
    s.w.base.on(POST, () => refuse(s, 'B1'))
    await s.user.click(await resendButton(place))
    await settle(200)
    held.open()
    await settle(400)
    await expectSameAsServer(s, place)
  })

  // 返信を待つ間に、返信も親も消えた（スレッドは空になり、親ごとなくなる）。
  // 知らせの枠（書きかえられない欄）に出ている数。
  const inFrame = () => [...document.querySelectorAll('textarea')].filter((t) => t.readOnly && t.value.includes(TEXT)).length
  const parentGone = (s: World) => {
    s.w.base.deleteExt(s.own.id)
    s.w.base.deleteExt(1)
  }

  it('スレッドを閉じて送り直しを待つ間に、返信も親も消え、ログイン切れで断られる：文は知らせの枠に残る：/O23', async () => {
    const s = world('t', 0)
    s.w.base.on(POST, () => Promise.reject(new TypeError('Failed to fetch')))
    await open('t')
    await send('t', s.user)
    const hold: ((r: Response) => void)[] = []
    s.w.base.on(POST, () => new Promise<Response>((resolve) => hold.push(resolve)))
    await s.user.click(await resendButton('t'))
    await waitFor(() => expect(hold).toHaveLength(1))
    await s.user.click(closeButton())
    await settle()
    s.w.base.deleteExt(1)
    push(noticeOf(s.w.base))
    await settle(300)
    hold[0]?.(refuse(s, 'B4'))
    await settle(400)
    await browserPush(HOME.t)
    await settle(300)
    expect(shownAnywhere()).toBe(1)
    expect(inFrame()).toBe(1)
  })

  it('返信も親も消えたあとに、「届いている」の断りが返る：文はどこにも残らない：/O24', async () => {
    const s = world('t', 0)
    s.w.base.on(POST, (body) => {
      s.store(body)
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await open('t')
    await send('t', s.user)
    s.holdPost()
    await s.user.click(await resendButton('t'))
    await waitFor(() => expect(s.tries()).toBe(1))
    await leave()
    parentGone(s)
    await s.release(() => refuse(s, 'B1'))
    await browserPush(HOME.t)
    await settle(300)
    expect(shownAnywhere()).toBe(0)
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
  })

  it.each([
    ['「送れた」の返事', 'O25'],
    ['「届いている・消された」の断り', 'O29'],
  ] as const)('返信も親も消えたと分かったあとに、%sが遅れて届く：行にも枠にも出さない：/%s', async (what, _row) => {
    const s = world('t', 0)
    if (what === '「送れた」の返事') {
      s.holdPost()
      await open('t')
      await send('t', s.user)
    } else {
      s.w.base.on(POST, (body) => {
        s.store(body)
        return Promise.reject(new TypeError('Failed to fetch'))
      })
      await open('t')
      await send('t', s.user)
      s.holdPost()
      await s.user.click(await resendButton('t'))
      await waitFor(() => expect(s.tries()).toBe(1))
    }
    await leave()
    parentGone(s)
    await browserPush(HOME.t)
    await settle(300)
    if (what === '「送れた」の返事') {
      await s.answer()
    } else {
      await s.release(() => refuse(s, 'B1'))
    }
    await settle(300)
    expect(inFrame()).toBe(0)
    expect(replyIds()).toEqual([])
    // 画面に出ていないだけで、覚えに文が残っていてもいけない。
    expect(readMessageDraft(1, draftPlace('t'))).toMatchObject({ body: '', pending: null })
    expect(shownAnywhere()).toBe(0)
    expect(screen.queryByText(/送れませんでした/)).toBeNull()
    // 書く場所がもうなくても、文がどうなったかは「閉じる」つきで出す（L-204 の K16）。
    expect(screen.queryAllByText(SENT_THEN_DELETED_MESSAGE)).toHaveLength(what === '「送れた」の返事' ? 0 : 1)
  })

  it.each([
    ['m', 'O30'],
    ['t', 'O31'],
  ] as const)('%s：途中を出している間に、「届いている・消された」の断りが返る：理由を出し、読んでいる途中のまま：/%s', async (place, _row) => {
    const s = await lost(place)
    await leave()
    s.w.base.deleteExt(s.own.id)
    await back(place, MIDDLE[place])
    const before = idsOf(place)
    s.w.base.on(POST, () => refuse(s, 'B1'))
    await s.user.click(await resendButton(place))
    await settle(400)
    expect(idsOf(place)).toEqual(before)
    expect(scope(place).getByText(SENT_THEN_DELETED_MESSAGE)).toBeInTheDocument()
    expect(scope(place).queryByRole('listitem', { name: THIN_NAME })).toBeNull()
    expect(await box(place)).toHaveValue('')
  })

  // DM：キックされて「見つかりません」と断られ、また招待されて入り直した。覚えた理由が残っている。
  it.each([
    ['本流', 'J11', false],
    ['スレッド', 'J12', false],
    ['一覧に出ない空の DM', 'J13', true],
  ] as const)('DM（%s）：入り直したあとに開く：「見つかりません」の理由を出さず、文は残す：/%s', async (where, _row, hidden) => {
    const thread = where === 'スレッド'
    makeJumpWorld({ messages: thread ? [tmk(1, { user: jiroUser }), rep(1002, 1, { user: jiroUser })] : [], cid: 20, dm: { hidden } })
    const place: Place = thread ? 't' : 'm'
    const at = thread ? { conversationId: 20, parentId: 1 } : 20
    writeMessageDraft(1, at, { body: '戻った文', pending: null, returnedError: NOT_FOUND })
    await open(place, `/w/3/c/20${thread ? '?thread=1' : ''}`)
    await settle(300)
    expect(await box(place)).toHaveValue('戻った文')
    expect(scope(place).queryByText(NOT_FOUND)).toBeNull()
    expect(readMessageDraft(1, at).returnedError).toBeUndefined()
  })

  it.each([
    ['一覧にある', 'J14', 20, {}],
    ['一覧にない', 'J15', 20, { hidden: true }],
    ['相手がいなくて、一覧にある', 'J16', 20, { active: false }],
    ['スレッドの文で、一覧にある', 'J17', { conversationId: 20, parentId: 1 }, {}],
  ] as const)('%s DM を開かずに、一覧だけ読めた：一覧にある時だけ「見つかりません」の理由を消す：/%s', async (_where, _row, at, dm) => {
    makeJumpWorld({ messages: [], cid: 20, dm })
    writeMessageDraft(1, at, { body: '戻った文', pending: null, returnedError: NOT_FOUND })
    renderApp('/w/3/c/7')
    await findMainBox()
    await settle(300)
    expect(readMessageDraft(1, at)).toMatchObject({ body: '戻った文' })
    expect(readMessageDraft(1, at).returnedError).toBe('hidden' in dm ? NOT_FOUND : undefined)
  })

  it.each([
    ['m', 'O27'],
    ['t', 'O28'],
  ] as const)('%s：送り直しがサーバーの中の失敗（500。届いたかの確かめに失敗した時もこれ）：薄い文と合言葉を残す：/%s', async (place, _row) => {
    const s = await lost(place)
    s.w.base.on(POST, () => json(500, { code: 'internal', message: 'x' }))
    await s.user.click(await resendButton(place))
    await settle(300)
    expect(readMessageDraft(1, draftPlace(place)).pending?.clientKey).toBe(s.posts()[0]?.client_key)
    expect(await resendButton(place)).toBeInTheDocument()
    expect(await box(place)).toHaveValue('')
  })

  it.each([
    ['m', 'O26'],
    ['t', 'O38'],
  ] as const)('%s：添付つきの送り直しがログイン切れで断られる：薄い文に添付ごと残し、入力欄には戻さない：/%s', async (place, _row) => {
    const s = world(place)
    const attachments = [{ id: 9, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: 'a.png', width: 10, height: 10 }]
    writeMessageDraft(1, draftPlace(place), { body: '', pending: { body: TEXT, clientKey: 'k'.repeat(20), attachments: attachments as never } })
    await open(place)
    s.w.base.on(POST, () => refuse(s, 'B4'))
    await s.user.click(await resendButton(place))
    await settle(400)
    expect(readMessageDraft(1, draftPlace(place))).toMatchObject({ body: '', pending: { clientKey: 'k'.repeat(20), attachments: [{ id: 9 }] } })
    expect(shownAnywhere()).toBe(1)
    expect(screen.queryByRole('button', { name: /a\.png.*(外す|取り消す|消す)/ })).toBeNull()
    expect(s.w.count(/attachments\/9\/delete/)).toBe(0)
  })

  it.each([
    ['m', 'O39'],
    ['t', 'O40'],
  ] as const)('%s：届いていない文の送り直しが「データが大きすぎる」（413）と断られる：直せるように、入力欄へ戻せる：/%s', async (place, _row) => {
    const s = world(place)
    s.w.base.on(POST, () => Promise.reject(new TypeError('Failed to fetch')))
    await open(place)
    await send(place, s.user)
    // 本物のサーバーは、413 にも 400 と同じ種類（bad_request）を付ける。
    s.w.base.on(POST, () => json(413, { code: 'bad_request', message: '入力が長すぎます' }))
    await s.user.click(await resendButton(place))
    await settle(300)
    expect(scope(place).queryByRole('button', { name: 'もう一度送る' })).toBeNull()
    await putBack(place, s.user)
    expect(scope(place).getByText(/メッセージのデータが大きすぎます/)).toBeInTheDocument()
    expect(scope(place).queryByRole('listitem', { name: THIN_NAME })).toBeNull()
    expect(readMessageDraft(1, draftPlace(place)).pending).toBeNull()
  })

  it.each([
    ['m', 'O41'],
    ['t', 'O42'],
  ] as const)('%s：「参加する」の画面で、送り直しがログイン切れで断られる：薄い文を残し、理由も出す：/%s', async (place, _row) => {
    const s = await lost(place)
    Object.assign(s.w.base.channels.find((c) => c.id === 7) as object, { joined: false })
    push({ type: 'channels', workspace_id: 3 })
    await settle(400)
    expect(scope(place).getAllByRole('button', { name: J.JOIN }).length).toBeGreaterThan(0)
    s.w.base.on(POST, () => refuse(s, 'B4'))
    await s.user.click(await resendButton(place))
    await settle(300)
    expect(readMessageDraft(1, draftPlace(place)).pending).not.toBeNull()
    expect(await resendButton(place)).toBeInTheDocument()
    expect(scope(place).getByText(/ログインが切れていたため、送れませんでした/)).toBeInTheDocument()
  })

  it.each([
    ['m', 'O43'],
    ['t', 'O44'],
  ] as const)('%s：相手がいない DM で、送り直しの中身を読めない（400）と断られる：薄い文を残し、理由も出す：/%s', async (place, _row) => {
    const w = makeJumpWorld({ messages: place === 't' ? [tmk(1, { user: jiroUser }), rep(1002, 1, { user: jiroUser })] : [], cid: 20, dm: { active: false } })
    w.base.on('POST /api/workspaces/3/conversations/20/messages', () => json(400, { code: 'bad_request', message: '送られた内容を読めません' }))
    const at = place === 't' ? { conversationId: 20, parentId: 1 } : 20
    writeMessageDraft(1, at, { body: '', pending: { body: TEXT, clientKey: 'k'.repeat(20) } })
    renderApp(`/w/3/c/20${place === 't' ? '?thread=1' : ''}`)
    await settle(400)
    expect(scope(place).getByText(/この人はワークスペースにいません/)).toBeInTheDocument()
    await userEvent.setup().click(await resendButton(place))
    await settle(300)
    expect(readMessageDraft(1, at).pending).not.toBeNull()
    expect(scope(place).getByText(/送られた内容を読めません/)).toBeInTheDocument()
  })

  it('スレッドの送り直しに、印つきの断りが返る：知らせが来なくても、本流の「返信 〇 件」が増える：/O45', async () => {
    const s = world('t', 0)
    s.w.base.on(POST, (body) => {
      s.store(body)
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    await open('t')
    await send('t', s.user)
    s.w.base.on(POST, () => refuse(s, 'B1'))
    expect(screen.queryByRole('button', { name: /1 件/ })).toBeNull()
    await s.user.click(await resendButton('t'))
    await settle(400)
    expect(screen.getByRole('button', { name: /1 件/ })).toBeInTheDocument()
  })

  // ---- 「読めない」と断られて残った薄い文の「本文をコピー」（Q-693） ----
  const COPY = '本文をコピー'
  const thinRow = (place: Place) => within(scope(place).getByRole('listitem', { name: THIN_NAME }))
  const FILE = [{ id: 9, kind: 'image', contentType: 'image/png', sizeBytes: 10, fileName: 'a.png', width: 10, height: 10 }]
  // 送り直しが 400 で断られ、薄い文が残った所まで進める。コピーの偽物は、userEvent.setup のあとに置く。
  async function unreadable(place: Place, { body = TEXT, files = false, deny = false } = {}) {
    const s = world(place)
    const pending = { body, clientKey: 'k'.repeat(20), ...(files ? { attachments: FILE as never } : {}) }
    writeMessageDraft(1, draftPlace(place), { body: '', pending })
    await open(place)
    s.w.base.on(POST, () => json(400, { code: 'bad_request', message: '送られた内容を読めません' }))
    await s.user.click(await resendButton(place))
    await settle(300)
    const copied: string[] = []
    const writeText = (text: string) => {
      copied.push(text)
      return deny ? Promise.reject(new Error('denied')) : Promise.resolve()
    }
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    return { s, copied }
  }

  it.each([
    ['m', 'O46'],
    ['t', 'O47'],
  ] as const)('%s：「読めない」で残った薄い文：「本文をコピー」で、書いたとおりの文をコピーできる：/%s', async (place, _row) => {
    const body = '1 行目\n  2 行目 😀'
    const { s, copied } = await unreadable(place, { body })
    await s.user.click(thinRow(place).getByRole('button', { name: COPY }))
    await settle(100)
    expect(copied).toEqual([body])
    expect(document.querySelector('.copy-note')).toHaveTextContent('本文をコピーしました。')
  })

  it('送っている間・ログイン切れで残った薄い文には、「本文をコピー」を出さない：/O48', async () => {
    const s = await lost('m')
    s.w.base.on(POST, () => refuse(s, 'B4'))
    await s.user.click(await resendButton('m'))
    await settle(300)
    expect(thinRow('m').queryByRole('button', { name: COPY })).toBeNull()
    s.w.base.on(POST, () => json(400, { code: 'bad_request', message: 'x' }))
    await s.user.click(await resendButton('m'))
    await settle(300)
    expect(thinRow('m').getByRole('button', { name: COPY })).toBeInTheDocument()
    s.holdPost()
    await s.user.click(await resendButton('m'))
    await waitFor(() => expect(s.tries()).toBe(1))
    expect(within(screen.getByRole('listitem', { name: '送信中のメッセージ' })).queryByRole('button', { name: COPY })).toBeNull()
    await s.answer()
  })

  it('添付もある文が「読めない」で残る：添付は付け直すことも伝える：/O49', async () => {
    await unreadable('m', { files: true })
    expect(thinRow('m').getByRole('button', { name: COPY })).toBeInTheDocument()
    expect(
      screen.getByText('送れませんでした。送られた内容を読めません。続くときは、「本文をコピー」を押してから「取り消す」を押してください。添付は、付け直してください。'),
    ).toBeInTheDocument()
  })

  it('添付だけの送信が「読めない」で残る：コピーのボタンは出さず、添付を付け直すことだけを伝える：/O50', async () => {
    await unreadable('m', { body: '', files: true })
    expect(thinRow('m').queryByRole('button', { name: COPY })).toBeNull()
    expect(screen.getByText('送れませんでした。送られた内容を読めません。続くときは、「取り消す」を押して、添付を付け直してください。')).toBeInTheDocument()
  })

  it('「本文をコピー」がブラウザに断られる：上の枠に「本文をコピーできませんでした。…」と出し、薄い文は残す：/O51', async () => {
    const { s } = await unreadable('m', { deny: true })
    await s.user.click(thinRow('m').getByRole('button', { name: COPY }))
    await settle(100)
    expect(screen.getByText('本文をコピーできませんでした。本文の文字を選んで、コピーしてください。')).toBeInTheDocument()
    expect(thinRow('m').getByText(TEXT)).toBeInTheDocument()
    expect(await resendButton('m')).toBeInTheDocument()
  })

  it('「本文をコピー」のあとに「もう一度送る」が成功する：1 つだけ届き、コピーの知らせも消える：/O52', async () => {
    const { s } = await unreadable('m')
    await s.user.click(thinRow('m').getByRole('button', { name: COPY }))
    await settle(100)
    expect(screen.getByText('本文をコピーしました。')).toBeInTheDocument()
    s.holdPost()
    await s.user.click(await resendButton('m'))
    await waitFor(() => expect(s.tries()).toBe(1))
    await s.answer()
    expect(screen.queryByText('本文をコピーしました。')).toBeNull()
    await expectSameAsServer(s, 'm')
  })

  // ---- 読み終えた番号の数え方（K1） ----
  const lose: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
  const message = (s: World) => push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: s.w.topSeq() })

  it.each([
    ['m', 'H1'],
    ['t', 'H2'],
  ] as const)('%s：新しい分をまだ読めないうちに返事が届く：待たずに自分の行を出す：/%s', async (place, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    const held = s.w.hold(AFTER[place], 9)
    await s.answer()
    expect(idsOf(place)).toContain(s.own.id)
    held.open()
    await settle(300)
    await expectSameAsServer(s, place)
  })

  it.each([
    ['m', 'H3'],
    ['t', 'H4'],
  ] as const)('%s：変わった分だけ読めて、新しい分は読めていない時に返事が届く：自分の行を出す：/%s', async (place, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    let cut = true
    s.w.when(AFTER[place], () => (cut ? lose(undefined) : (undefined as unknown as Response)))
    // ほかの行が変わったので、変わった分の読みに、一番新しい番号が付いてくる。
    s.bump(s.w.base.msgs[0] as TMsg)
    const changes = s.w.count(/changed_after=/)
    push(noticeOf(s.w.base))
    await settle(300)
    expect(s.w.count(/changed_after=/)).toBeGreaterThan(changes)
    await s.answer()
    expect(idsOf(place)).toContain(s.own.id)
    cut = false
    await s.notify()
    await expectSameAsServer(s, place)
  })

  it.each([
    ['m', 'H5'],
    ['t', 'H6'],
  ] as const)('%s：新しい分の 1 回目だけ読めて、続きを待っている時に返事が届く：自分の行を出す：/%s', async (place, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    s.addOthers(60)
    await send(place, s.user)
    let n = 0
    let openSecond: () => void = () => {}
    s.w.when(AFTER[place], async () => {
      if (n++ === 1) {
        await new Promise<void>((resolve) => (openSecond = resolve))
      }
      return undefined as unknown as Response
    })
    if (place === 'm') {
      message(s)
    } else {
      await s.notify()
    }
    await waitFor(() => expect(n).toBe(2))
    await s.answer()
    expect(idsOf(place)).toContain(s.own.id)
    openSecond()
    await settle(400)
    await expectSameAsServer(s, place)
  })

  it.each([
    ['m', '下へ読み足して端まで', 'H7'],
    ['t', '下へ読み足して端まで', 'H8'],
    ['m', '「最新へ」で', 'H9'],
    ['t', '「最新へ」で', 'H10'],
  ] as const)('%s：途中から%s読み終えたあとに、消された文の返事が届く：消えたまま：/%s', async (place, how, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    await leave()
    s.w.base.deleteExt(s.own.id)
    await back(place, MIDDLE[place])
    const query = place === 'm' ? queryMainButton : queryThreadButton
    const name = how === '「最新へ」で' ? J.LATEST : J.NEWER
    expect(query(name)).not.toBeNull()
    for (let i = 0; i < 4 && query(name) !== null; i++) {
      await s.user.click(query(name) as HTMLElement)
      await settle(250)
    }
    expect(query(name)).toBeNull()
    await s.answer()
    await expectSameAsServer(s, place)
  })

  it.each([
    ['m', 'H11'],
    ['t', 'H12'],
  ] as const)('%s：開いたまま、新しい分は「もうない」と読めたが、消えたことはまだ届いていない時に、消された文の返事が届く：出ない：/%s', async (place, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    let cut = true
    s.w.when(/changed_after=/, () => (cut ? lose(undefined) : (undefined as unknown as Response)))
    s.w.base.deleteExt(s.own.id)
    const after = s.w.count(AFTER[place])
    push({ type: 'resync' })
    await settle(300)
    expect(s.w.count(AFTER[place])).toBeGreaterThan(after)
    await s.answer()
    expect(idsOf(place)).not.toContain(s.own.id)
    cut = false
    await s.notify()
    await expectSameAsServer(s, place)
  })

  it('スレッド：番号を返さない前の版のサーバーで、51 件入ったあとに返事が届く：間を残さない：/H13', async () => {
    const s = world('t', 60, false)
    s.holdPost()
    await open('t')
    await send('t', s.user)
    await leave()
    s.addOthers(51)
    await back('t')
    await s.answer()
    await expectSameAsServer(s, 't')
  })

  it.each([
    ['m', 'H14'],
    ['t', 'H15'],
  ] as const)('%s：ほかの人の文が先に入り、その知らせが来ないまま返事が届く：自分の行だけでなく、間の文も出す：/%s', async (place, _row) => {
    const s = world(place)
    s.holdPost()
    await open(place)
    s.addOthers(3)
    await send(place, s.user)
    await s.answer()
    await settle(300)
    await expectSameAsServer(s, place)
  })

  // 出来事の順番を混ぜて、最後に画面がサーバーの今と同じか（守1・守2）を見る。乱数の種は決めてあるので、いつも同じ順番になる。
  it.each(Array.from({ length: 16 }, (_, i) => i + 1))('順番を混ぜる（種 %i）：最後は、画面がサーバーの今と同じ：/Z1', { timeout: 40000 }, async (seed) => {
    let n = seed * 7919
    const pick = <T,>(xs: T[]): T => {
      n = (n * 1103515245 + 12345) % 2147483648
      return xs[Math.floor((n / 2147483648) * xs.length)] as T
    }
    const place: Place = seed % 2 === 0 ? 'm' : 't'
    const s = world(place)
    s.holdPost()
    await open(place)
    await send(place, s.user)
    let away = false
    let answered = false
    const log: string[] = []
    const same = async () => {
      try {
        await expectSameAsServer(s, place)
      } catch (err) {
        throw new Error(`順番：${log.join('→')}\n${String(err)}`, { cause: err })
      }
    }
    for (let i = 0; i < 8; i++) {
      // 半分の種は「移る → 何か起きる → 戻る」から始める（遅れた返事が、開き直した一覧に届く形を必ず通る）。
      const start = seed <= 8 ? [['移る'], ['直す', '消す', 'たくさん', 'リアクション'], ['移る'], ['返事']][i] : undefined
      const can = start ?? ['知らせ', '移る', 'たくさん', 'リアクション', ...(answered ? [] : ['返事'])]
      if (start === undefined && !s.row().deleted) {
        can.push('直す', '消す')
      }
      const ev = pick(can)
      log.push(ev)
      if (ev === '知らせ') {
        await s.notify()
        if (answered && !away) {
          await same()
        }
      } else if (ev === '移る') {
        await (away ? back(place) : leave())
        away = !away
        if (answered && !away) {
          await same()
        }
      } else if (ev === 'たくさん') {
        s.addOthers(30)
      } else if (ev === 'リアクション') {
        react(s)
      } else if (ev === '返事') {
        answered = true
        await s.answer()
        if (start !== undefined) {
          // あとの出来事で直る前に見る。
          await same()
        }
      } else if (ev === '直す') {
        s.w.base.editExt(s.own.id, EDITED)
      } else {
        s.w.base.deleteExt(s.own.id)
      }
    }
    if (away) {
      await back(place)
    }
    if (!answered) {
      await s.answer()
    }
    await s.notify()
    await settle(300)
    await same()
  })
})
